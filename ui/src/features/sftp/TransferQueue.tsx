//! 传输队列抽屉（M2a Task 10）：SftpPanel 底部、默认收起。
//!
//! - 聚合头：running/queued 计数（“传输中 n / 排队 m”），点击展开/收起；
//! - 行：方向图标 + 文件名（basename 兼容 `/` 与 `\`，ellipsis + title
//!   完整路径）+ 进度条百分比（size=0 不除零）+ 运行中速度 + 状态；
//!   failed 显示错误摘要（首行、超长截断），title 保存原文；
//! - 操作按状态分派：queued/running→暂停/取消，paused→恢复/取消，
//!   failed→重试/取消，restore-pending→恢复（仅 `canRestore(id)` 为真
//!   可用，否则禁用并以 title 说明）/取消，done→无操作；
//!   paused/failed 行的动作门控（Task 13）：原 session 活跃或该 host 有
//!   活跃新会话即可用（跨会话重绑），都没有时禁用并提示“打开主机后…”；
//! - 数据只消费 `useTransferStore` 的 items/actions；展开时调用
//!   `reconcile()` 对账后端快照（进度/完成事件订阅由 App 的
//!   `useTransferEvents` 承接）；restore/retry/resume 的恢复目标冲突经
//!   `onConflict`（SftpPanel 的 ConflictDialog 队列）选择策略。
//! - 当前主机作用域（F1 Task 1）：传入 `hostId` 时只显示该主机任务与
//!   hostId 缺失但 sessionId 匹配的过渡行；hostId 为 ''/null 时不显示
//!   无法归属的行；不传时保持全局视图（后续总览复用）。过滤只影响本组件
//!   渲染与汇总计数，不改变 store、动作门控、事件订阅与对账语义。

import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp } from 'lucide-react'
import { formatBytes, formatSpeed } from './format'
import type { ConflictHandler } from './transferApi'
import { useTransferStore, type TransferItemView } from './transferStore'

/** failed 错误摘要最大字符数（title 始终保留完整原文）。 */
const ERROR_SUMMARY_LIMIT = 80

const STATE_KEYS = {
  queued: 'transfer.stateQueued',
  running: 'transfer.stateRunning',
  paused: 'transfer.statePaused',
  finished: 'transfer.stateDone',
  failed: 'transfer.stateFailed',
  restorePending: 'transfer.stateRestorePending',
} as const

/** 状态 → i18n key（restore-pending 只存在于前端视图）。 */
function stateKey(state: TransferItemView['state']): string {
  if (state === 'done') return STATE_KEYS.finished
  if (state === 'restore-pending') return STATE_KEYS.restorePending
  return STATE_KEYS[state]
}

/** 文件名：目标路径的末段（上传取远端目标、下载取本地目标）。 */
function targetPath(item: TransferItemView): string {
  return item.direction === 'upload' ? item.remotePath : item.localPath
}

/** basename（同时兼容 `/` 与 `\`；空/尾分隔符回退为原路径）。 */
function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (index < 0) return path
  const name = trimmed.slice(index + 1)
  return name === '' ? path : name
}

/** 进度百分比 0-100（size=0 不除零；done 的空文件视为 100%）。 */
function progressPercent(item: TransferItemView): number {
  if (!Number.isFinite(item.size) || item.size <= 0) {
    return item.state === 'done' ? 100 : 0
  }
  const ratio = item.bytesDone / item.size
  if (!Number.isFinite(ratio)) return 0
  return Math.min(100, Math.max(0, Math.round(ratio * 100)))
}

/** failed 错误摘要：首行、去空白、超长截断（完整原文放 title）。 */
function errorSummary(error: string): string {
  const firstLine = error.split(/\r?\n/)[0]?.trim() ?? ''
  const text = firstLine === '' ? error.trim() : firstLine
  return text.length > ERROR_SUMMARY_LIMIT
    ? `${text.slice(0, ERROR_SUMMARY_LIMIT)}…`
    : text
}

/** IPC 错误 → 文本（Tauri 拒绝值为字符串，前端 Error 取 message）。 */
function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/**
 * 当前主机作用域过滤（F1 Task 1）：
 * - 未传 `hostId`（undefined）→ 全局视图，保持既有行为；
 * - `hostId` 为空（''/null）→ 当前上下文无可归属主机，不显示任何行
 *   （未知归属行只在后续全局总览显示）；
 * - 传入 `hostId` → 该主机行，以及 hostId 缺失但 sessionId 匹配的过渡行。
 */
function scopedItems(
  items: TransferItemView[],
  hostId: string | null | undefined,
  sessionId: number | null | undefined,
): TransferItemView[] {
  if (hostId === undefined) return items
  if (hostId === null || hostId === '') return []
  return items.filter(
    (item) =>
      item.hostId === hostId ||
      (item.hostId === null &&
        sessionId !== undefined &&
        sessionId !== null &&
        item.sessionId === sessionId),
  )
}

type TransferAction = (id: number) => Promise<boolean | number | null>

interface TransferRowProps {
  item: TransferItemView
  onPause: () => void
  onResume: () => void
  onCancel: () => void
  onRetry: () => void
  onRestore: () => void
}

function TransferRow({
  item,
  onPause,
  onResume,
  onCancel,
  onRetry,
  onRestore,
}: TransferRowProps) {
  const { t } = useTranslation()
  // 订阅 canRestore(id)：主机活跃会话登记变化会触发按钮可用性重算。
  const restoreAvailable = useTransferStore((state) => state.canRestore(item.id))
  // paused/failed 动作门控（Task 13）：原 session 活跃，或旧会话已关闭但
  // 该 host 有活跃新会话（跨会话重绑）。
  const resumeAvailable = useTransferStore((state) => state.canResume(item.id))
  const retryAvailable = useTransferStore((state) => state.canRetry(item.id))
  // 同行 retry/resume/restore 在途时禁用取消（避免旧 `.part` 清理与新任务竞态）。
  const actionBusy = useTransferStore((state) => state.isActionInFlight(item.id))
  const percent = progressPercent(item)
  const directionLabel =
    item.direction === 'upload'
      ? t('transfer.directionUpload')
      : t('transfer.directionDownload')
  const stateLabel = t(stateKey(item.state))

  return (
    <div
      className="transfer-row"
      data-testid={`transfer-row-${item.id}`}
      data-state={item.state}
      data-direction={item.direction}
    >
      <div className="transfer-row-main">
        <span className="transfer-direction" role="img" aria-label={directionLabel}>
          {item.direction === 'upload' ? (
            <ArrowUp size={14} strokeWidth={1.5} />
          ) : (
            <ArrowDown size={14} strokeWidth={1.5} />
          )}
        </span>
        <span
          className="transfer-name"
          data-testid={`transfer-name-${item.id}`}
          title={`${item.localPath} → ${item.remotePath}`}
        >
          {basename(targetPath(item))}
        </span>
        <div className="transfer-actions">
          {(item.state === 'queued' || item.state === 'running') && (
            <button type="button" className="transfer-action" onClick={onPause}>
              {t('transfer.actionPause')}
            </button>
          )}
          {item.state === 'paused' && (
            <button
              type="button"
              className="transfer-action"
              onClick={onResume}
              disabled={!resumeAvailable}
              title={resumeAvailable ? undefined : t('transfer.resumeSessionClosed')}
            >
              {t('transfer.actionResume')}
            </button>
          )}
          {item.state === 'failed' && (
            <button
              type="button"
              className="transfer-action"
              onClick={onRetry}
              disabled={!retryAvailable}
              title={retryAvailable ? undefined : t('transfer.retrySessionClosed')}
            >
              {t('transfer.actionRetry')}
            </button>
          )}
          {item.state === 'restore-pending' && (
            <button
              type="button"
              className="transfer-action"
              onClick={onRestore}
              disabled={!restoreAvailable}
              title={restoreAvailable ? undefined : t('transfer.restoreHint')}
            >
              {t('transfer.actionRestore')}
            </button>
          )}
          {item.state !== 'done' && (
            <button
              type="button"
              className="transfer-action"
              onClick={onCancel}
              disabled={actionBusy}
              title={actionBusy ? t('transfer.cancelBusy') : undefined}
            >
              {t('transfer.actionCancel')}
            </button>
          )}
        </div>
      </div>
      <div className="transfer-row-meta">
        <div
          className="transfer-progress"
          data-testid={`transfer-progress-${item.id}`}
          role="progressbar"
          aria-label={t('transfer.queueProgress')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={`${formatBytes(item.bytesDone)} / ${formatBytes(item.size)}`}
        >
          <div className="transfer-progress-fill" style={{ width: `${percent}%` }} />
        </div>
        <span className="transfer-percent" data-testid={`transfer-percent-${item.id}`}>
          {percent}%
        </span>
        <span
          className="transfer-state"
          data-testid={`transfer-state-${item.id}`}
          data-state={item.state}
        >
          {stateLabel}
        </span>
        {item.state === 'running' && (
          <span className="transfer-speed" data-testid={`transfer-speed-${item.id}`}>
            {formatSpeed(item.speedBps)}
          </span>
        )}
      </div>
      {item.state === 'failed' && item.error !== undefined && (
        <p
          className="transfer-error"
          data-testid={`transfer-error-${item.id}`}
          title={item.error}
        >
          {errorSummary(item.error)}
        </p>
      )}
    </div>
  )
}

export interface TransferQueueProps {
  /** 目标冲突处理器（restore/retry/resume 共用）：SftpPanel 注入其
   * ConflictDialog 队列处理器；缺省时目标冲突保持原状态并由提示条说明。 */
  onConflict?: ConflictHandler
  /** Task 11 兼容名（等价 `onConflict`）。 */
  onRestoreConflict?: ConflictHandler
  /** 当前主机（书签 uuid）作用域：缺省（undefined）时显示全局队列（后续
   * 总览复用）；传入 ''/null 时不显示无法归属的行。 */
  hostId?: string | null
  /** 当前会话 id：显示 hostId 缺失但 sessionId 匹配的过渡行。 */
  sessionId?: number | null
}

export default function TransferQueue({
  onConflict,
  onRestoreConflict,
  hostId,
  sessionId,
}: TransferQueueProps = {}) {
  const { t } = useTranslation()
  const allItems = useTransferStore((state) => state.items)
  const pause = useTransferStore((state) => state.pause)
  const resume = useTransferStore((state) => state.resume)
  const cancel = useTransferStore((state) => state.cancel)
  const retry = useTransferStore((state) => state.retry)
  const restore = useTransferStore((state) => state.restore)
  const conflictHandler = onConflict ?? onRestoreConflict
  const [expanded, setExpanded] = useState(false)
  const [actionError, setActionError] = useState<{
    message: string
    detail?: string
  } | null>(null)
  const listId = useId()

  // 过滤只影响本组件渲染与汇总；store/动作/对账仍针对全部行。
  const items = scopedItems(allItems, hostId, sessionId)
  const scoped = hostId !== undefined
  const running = items.filter((item) => item.state === 'running').length
  const queued = items.filter((item) => item.state === 'queued').length

  // 作用域切换（面板活动 pane / 弹窗上下文）：真正清空上一主机/会话的
  // 动作错误（不仅隐藏——切回旧上下文时也不得复现）。
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- 作用域变化需清空本地错误状态
    setActionError(null)
  }, [hostId, sessionId])

  // 展开时对账后端快照（捕获 partPath/终态；失败静默由 store 处理）。
  useEffect(() => {
    if (!expanded) return
    void useTransferStore.getState().reconcile()
  }, [expanded])

  /** 动作拒绝：错误条展示 i18n 文案，title 保存原始错误。 */
  const reportFailure = (reason: unknown): void => {
    const detail = errorText(reason)
    setActionError({
      message: t('transfer.actionFailed', { reason: detail }),
      detail,
    })
  }

  /** 执行队列动作：失败以可恢复提示条展示（不阻断其余行操作）。 */
  const perform = (action: TransferAction, id: number): void => {
    setActionError(null)
    void Promise.resolve(action(id)).catch(reportFailure)
  }

  /**
   * 恢复动作：目标冲突时经 `onConflict`（SftpPanel 的 ConflictDialog 队列）
   * 选择 overwrite/skip/rename；skip 保持 restore-pending 并提示；缺指纹
   * 从头开始（restarted）给出提示；其余不可恢复（null）显示可操作提示。
   */
  const performRestore = (id: number): void => {
    setActionError(null)
    const pending =
      conflictHandler === undefined ? restore(id) : restore(id, conflictHandler)
    void Promise.resolve(pending).then((result) => {
      if (result === 'restarted') {
        setActionError({ message: t('transfer.rebindRestarted') })
      } else if (result === 'skipped') {
        setActionError({ message: t('transfer.restoreSkipped') })
      } else if (result === null) {
        setActionError({ message: t('transfer.restoreConflict') })
      }
    }, reportFailure)
  }

  /** 重试动作：同一主机新会话时跨会话重绑；skip/冲突未处理/会话断开
   * 按明确结果给出提示（行保持失败）。 */
  const performRetry = (id: number): void => {
    setActionError(null)
    const pending =
      conflictHandler === undefined ? retry(id) : retry(id, conflictHandler)
    void Promise.resolve(pending).then((result) => {
      if (result === 'skipped') {
        setActionError({ message: t('transfer.retrySkipped') })
      } else if (result === 'restarted') {
        setActionError({ message: t('transfer.rebindRestarted') })
      } else if (result === 'conflict-unhandled') {
        setActionError({ message: t('transfer.retryConflict') })
      } else if (result === 'session-closed') {
        setActionError({ message: t('transfer.retrySessionClosed') })
      }
    }, reportFailure)
  }

  /** 恢复暂停行：原会话活跃走 transfer_resume；旧会话关闭但主机有新会话
   * 时跨会话重绑，冲突/跳过/断开提示与 retry 同构。 */
  const performResume = (id: number): void => {
    setActionError(null)
    const pending =
      conflictHandler === undefined ? resume(id) : resume(id, conflictHandler)
    void Promise.resolve(pending).then((result) => {
      if (result === 'skipped') {
        setActionError({ message: t('transfer.resumeSkipped') })
      } else if (result === 'restarted') {
        setActionError({ message: t('transfer.rebindRestarted') })
      } else if (result === 'conflict-unhandled') {
        setActionError({ message: t('transfer.resumeConflict') })
      } else if (result === 'unavailable') {
        setActionError({ message: t('transfer.restoreConflict') })
      } else if (result === 'session-closed') {
        setActionError({ message: t('transfer.resumeSessionClosed') })
      }
    }, reportFailure)
  }

  /** 取消动作：在途竞态下显示忙碌提示（正常情况下按钮已禁用）。 */
  const performCancel = (id: number): void => {
    setActionError(null)
    void Promise.resolve(cancel(id)).then((result) => {
      if (result === 'in-flight') {
        setActionError({ message: t('transfer.cancelBusy') })
      }
    }, reportFailure)
  }

  return (
    <section
      className="transfer-queue"
      data-testid="transfer-queue"
      data-open={expanded ? '1' : '0'}
    >
      <button
        type="button"
        className="transfer-queue-toggle"
        data-testid="transfer-queue-toggle"
        aria-expanded={expanded}
        aria-controls={listId}
        title={expanded ? t('transfer.queueCollapse') : t('transfer.queueExpand')}
        onClick={() => setExpanded((previous) => !previous)}
      >
        <span className="transfer-queue-summary">
          {t('transfer.summary', { running, queued })}
        </span>
        {expanded ? (
          <ChevronDown size={12} strokeWidth={1.5} />
        ) : (
          <ChevronUp size={12} strokeWidth={1.5} />
        )}
      </button>
      {expanded && (
        <div className="transfer-queue-body" data-testid="transfer-queue-list" id={listId}>
          {actionError !== null && (
            <div
              className="transfer-queue-error"
              data-testid="transfer-queue-error"
              role="alert"
              title={actionError.detail}
            >
              {actionError.message}
            </div>
          )}
          {items.length === 0 ? (
            <div className="transfer-queue-empty" data-testid="transfer-queue-empty">
              {t(scoped ? 'transfer.queueEmptyHost' : 'transfer.queueEmpty')}
            </div>
          ) : (
            items.map((item) => (
              <TransferRow
                key={item.id}
                item={item}
                onPause={() => perform(pause, item.id)}
                onResume={() => performResume(item.id)}
                onCancel={() => performCancel(item.id)}
                onRetry={() => performRetry(item.id)}
                onRestore={() => performRestore(item.id)}
              />
            ))
          )}
        </div>
      )}
    </section>
  )
}
