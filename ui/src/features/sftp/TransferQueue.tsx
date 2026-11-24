//! 传输队列抽屉（M2a Task 10；F2 Task 2 活动/历史分层）。
//!
//! - 聚合头：running/queued 计数（“传输中 n / 排队 m”，只计活动行），点击
//!   展开/收起；
//! - 展开后分“活动/历史”两个 tab（tablist/tab，方向键/Home/End 可切换）：
//!   - 活动视图严格只渲染 queued/running/paused/restore-pending；done/failed
//!     不进入活动视图，也不参与聚合计数；
//!   - 历史视图 = 当前主机作用域的已完成历史记录（`useTransferHistoryStore`
//!     的 records，按 historyKey 渲染/删除）+ 当前主机的 failed 实时行
//!     （沿用 TransferRow 的重试/取消门禁）。done 的 store 行不会重复渲染；
//! - 历史筛选：结果（全部/已完成/失败）与方向（全部/上传/下载）组合；
//!   历史记录按 hostId 过滤，hostId=null 的旧记录以 sessionId 回退匹配；
//! - 历史管理：单条删除仅 done（historyKey，应用内 ConfirmDialog）；“清空
//!   已完成”只清 done 历史；保留天数/条数默认 30/200，UI 限制 1–3650 /
//!   1–5000，非法输入行内提示，保存后 history store 立即裁剪并持久化；
//! - 只读历史（popout）：隐藏删除/清空/设置并显示只读说明；不触发任何
//!   历史写操作（`tk-transfer-history` 由主窗口独占）；
//! - 行：方向图标 + 文件名（basename 兼容 `/` 与 `\`，ellipsis + title
//!   完整路径）+ 大小/结果/完成时间；failed 显示错误摘要（首行、超长
//!   截断），title 保存原文；缺失完成时间显示 `—`；
//! - 操作按状态分派：queued/running→暂停/取消，paused→恢复/取消，
//!   failed→重试/取消，restore-pending→恢复（仅 `canRestore(id)` 为真
//!   可用，否则禁用并以 title 说明）/取消，done→仅历史删除；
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
//! - 全局总览模式（F3 Task 2）：`mode="overview"` 时始终展开、不渲染抽屉
//!   开关；`hostFilter`（undefined=全部、具体 hostId、'unknown'=hostId=null）
//!   进一步筛选活动/历史；`hostLabel(hostId, sessionId)` 为活动、失败与
//!   已完成行提供主机标签（总览按 bookmarks 映射，未知主机显示会话号）。
//!   overview 历史工具栏的“清空所有主机已完成”调用 history.clear()（确认
//!   文案明确所有主机），failed/paused/restore-pending 与 `tk-transfers`
//!   不受影响；抽屉内仍保持当前主机 clearScoped。逐项动作与冲突门控不变，
//!   不提供跨主机批量操作。

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import { formatBytes, formatFinishedAt, formatSpeed } from './format'
import type { ConflictHandler, TransferDirection } from './transferApi'
import {
  useTransferHistoryStore,
  type TransferHistoryRecord,
} from './transferHistory'
import { useTransferStore, type TransferItemView } from './transferStore'

/** failed 错误摘要最大字符数（title 始终保留完整原文）。 */
const ERROR_SUMMARY_LIMIT = 80

/** 活动视图允许出现的状态（F2 Task 2）：done/failed 不进入活动列表。 */
const ACTIVE_STATES: ReadonlySet<TransferItemView['state']> = new Set([
  'queued',
  'running',
  'paused',
  'restore-pending',
])

/** 保留设置 UI 上限（store 只校验正整数，上限由本组件负责）。 */
const RETENTION_DAYS_MIN = 1
const RETENTION_DAYS_MAX = 3650
const RETENTION_COUNT_MIN = 1
const RETENTION_COUNT_MAX = 5000

const STATE_KEYS = {
  queued: 'transfer.stateQueued',
  running: 'transfer.stateRunning',
  paused: 'transfer.statePaused',
  finished: 'transfer.stateDone',
  failed: 'transfer.stateFailed',
  restorePending: 'transfer.stateRestorePending',
} as const

type QueueView = 'activity' | 'history'
type HistoryResultFilter = 'all' | 'done' | 'failed'
type HistoryDirectionFilter = 'all' | TransferDirection

/** 队列渲染模式：抽屉（默认，可收起）与全局总览（始终展开）。 */
export type TransferQueueMode = 'drawer' | 'overview'

/** 总览主机筛选：undefined/null=全部、具体 hostId、'unknown'=hostId=null。 */
export type TransferQueueHostFilter = string | null | 'unknown'

interface ResultFilterOption {
  value: HistoryResultFilter
  labelKey: string
  testId: string
}

const RESULT_FILTERS: readonly ResultFilterOption[] = [
  { value: 'all', labelKey: 'transfer.filterAll', testId: 'history-filter-result-all' },
  { value: 'done', labelKey: 'transfer.stateDone', testId: 'history-filter-result-done' },
  { value: 'failed', labelKey: 'transfer.stateFailed', testId: 'history-filter-result-failed' },
]

interface DirectionFilterOption {
  value: HistoryDirectionFilter
  labelKey: string
  testId: string
}

const DIRECTION_FILTERS: readonly DirectionFilterOption[] = [
  { value: 'all', labelKey: 'transfer.filterAll', testId: 'history-filter-direction-all' },
  {
    value: 'upload',
    labelKey: 'transfer.directionUpload',
    testId: 'history-filter-direction-upload',
  },
  {
    value: 'download',
    labelKey: 'transfer.directionDownload',
    testId: 'history-filter-direction-download',
  },
]

interface DoneHistoryEntry {
  kind: 'done'
  key: string
  finishedAt: number
  record: TransferHistoryRecord
}

interface FailedHistoryEntry {
  kind: 'failed'
  key: string
  finishedAt: number | null
  item: TransferItemView
}

type HistoryEntry = DoneHistoryEntry | FailedHistoryEntry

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

/** 历史记录的目标路径（同一规则）。 */
function historyTargetPath(record: TransferHistoryRecord): string {
  return record.direction === 'upload' ? record.remotePath : record.localPath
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

/** 历史记录的主机作用域过滤（done 记录 hostId=null 时按 sessionId 回退）。 */
function scopedHistoryRecords(
  records: TransferHistoryRecord[],
  hostId: string | null | undefined,
  sessionId: number | null | undefined,
): TransferHistoryRecord[] {
  if (hostId === undefined) return records
  if (hostId === null || hostId === '') return []
  return records.filter(
    (record) =>
      record.hostId === hostId ||
      (record.hostId === null &&
        sessionId !== undefined &&
        sessionId !== null &&
        record.sessionId === sessionId),
  )
}

/**
 * 总览主机筛选（F3 Task 2）：undefined/null=全部；'unknown'=无法归属
 * （hostId=null）；其余字符串按 hostId 精确匹配。与 `hostId` 作用域叠加时
 * 取交集（实际调用只使用其一）。
 */
function matchesHostFilter(
  hostId: string | null,
  filter: TransferQueueHostFilter | undefined,
): boolean {
  if (filter === undefined || filter === null) return true
  if (filter === 'unknown') return hostId === null
  return hostId === filter
}

function filterItemsByHost(
  items: TransferItemView[],
  filter: TransferQueueHostFilter | undefined,
): TransferItemView[] {
  if (filter === undefined || filter === null) return items
  return items.filter((item) => matchesHostFilter(item.hostId, filter))
}

function filterRecordsByHost(
  records: TransferHistoryRecord[],
  filter: TransferQueueHostFilter | undefined,
): TransferHistoryRecord[] {
  if (filter === undefined || filter === null) return records
  return records.filter((record) => matchesHostFilter(record.hostId, filter))
}

/** 完成时间排序键（缺失/0 视为未知，排到最后）。 */
function finishedSortKey(value: number | null): number {
  return value !== null && Number.isFinite(value) && value > 0 ? value : -1
}

/**
 * 历史条目合并：done 历史 + 当前 host 的 failed 实时行，按完成时间倒序
 * （同时刻按后端 id 倒序），再应用结果/方向筛选。
 */
function buildHistoryEntries(
  records: TransferHistoryRecord[],
  failedItems: TransferItemView[],
  resultFilter: HistoryResultFilter,
  directionFilter: HistoryDirectionFilter,
): HistoryEntry[] {
  const entries: HistoryEntry[] = []
  if (resultFilter !== 'failed') {
    for (const record of records) {
      if (directionFilter !== 'all' && record.direction !== directionFilter) continue
      entries.push({
        kind: 'done',
        key: record.historyKey,
        finishedAt: record.finishedAt,
        record,
      })
    }
  }
  if (resultFilter !== 'done') {
    for (const item of failedItems) {
      if (directionFilter !== 'all' && item.direction !== directionFilter) continue
      entries.push({
        kind: 'failed',
        key: `failed-${item.id}`,
        finishedAt: item.finishedAt ?? null,
        item,
      })
    }
  }
  return entries.sort((left, right) => {
    const timeDelta =
      finishedSortKey(right.finishedAt) - finishedSortKey(left.finishedAt)
    if (timeDelta !== 0) return timeDelta
    const leftId = left.kind === 'done' ? left.record.id : left.item.id
    const rightId = right.kind === 'done' ? right.record.id : right.item.id
    if (leftId !== rightId) return rightId - leftId
    return left.key.localeCompare(right.key)
  })
}

/** 保留设置输入校验：纯数字且落在 [min, max]；非法返回 null。 */
function parseRetentionInput(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

type TransferAction = (id: number) => Promise<boolean | number | null>

interface TransferRowProps {
  item: TransferItemView
  /** 总览行主机标签（抽屉不传，不占位）。 */
  hostLabel?: string
  onPause: () => void
  onResume: () => void
  onCancel: () => void
  onRetry: () => void
  onRestore: () => void
}

function TransferRow({
  item,
  hostLabel,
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
        {hostLabel !== undefined && (
          <span
            className="transfer-host"
            data-testid={`transfer-host-${item.id}`}
            title={hostLabel}
          >
            {hostLabel}
          </span>
        )}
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
        {item.state === 'failed' && (
          <span
            className="transfer-history-time"
            data-testid={`transfer-finished-${item.id}`}
            title={formatFinishedAt(item.finishedAt)}
          >
            {formatFinishedAt(item.finishedAt)}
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

interface HistoryRowProps {
  record: TransferHistoryRecord
  readOnly: boolean
  /** 总览行主机标签（抽屉不传，不占位）。 */
  hostLabel?: string
  onDelete: () => void
}

/** 已完成历史行：方向/文件名/大小/结果/完成时间；路径 title。 */
function HistoryRow({ record, readOnly, hostLabel, onDelete }: HistoryRowProps) {
  const { t } = useTranslation()
  const directionLabel =
    record.direction === 'upload'
      ? t('transfer.directionUpload')
      : t('transfer.directionDownload')
  const time = formatFinishedAt(record.finishedAt)
  return (
    <div
      className="transfer-row transfer-history-row"
      data-testid={`transfer-history-row-${record.historyKey}`}
      data-state="done"
      data-direction={record.direction}
    >
      <div className="transfer-row-main">
        <span className="transfer-direction" role="img" aria-label={directionLabel}>
          {record.direction === 'upload' ? (
            <ArrowUp size={14} strokeWidth={1.5} />
          ) : (
            <ArrowDown size={14} strokeWidth={1.5} />
          )}
        </span>
        <span
          className="transfer-name"
          data-testid={`history-name-${record.historyKey}`}
          title={`${record.localPath} → ${record.remotePath}`}
        >
          {basename(historyTargetPath(record))}
        </span>
        {hostLabel !== undefined && (
          <span
            className="transfer-host"
            data-testid={`history-host-${record.historyKey}`}
            title={hostLabel}
          >
            {hostLabel}
          </span>
        )}
        {!readOnly && (
          <div className="transfer-actions">
            <button
              type="button"
              className="transfer-action"
              data-testid={`history-delete-${record.historyKey}`}
              onClick={onDelete}
            >
              {t('transfer.historyDelete')}
            </button>
          </div>
        )}
      </div>
      <div className="transfer-row-meta">
        <span
          className="transfer-history-size"
          data-testid={`history-size-${record.historyKey}`}
        >
          {formatBytes(record.size)}
        </span>
        <span
          className="transfer-state"
          data-testid={`history-result-${record.historyKey}`}
          data-state="done"
        >
          {t('transfer.stateDone')}
        </span>
        <span
          className="transfer-history-time"
          data-testid={`history-time-${record.historyKey}`}
          title={time}
        >
          {time}
        </span>
      </div>
    </div>
  )
}

export interface TransferQueueProps {
  /** 渲染模式：drawer（默认，可收起）或 overview（全局总览，始终展开）。 */
  mode?: TransferQueueMode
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
  /** 总览主机筛选：undefined/null=全部；'unknown'=hostId=null；其余按
   * hostId 精确匹配（F3 Task 2）。仅在 hostId 未传的全局视图使用。 */
  hostFilter?: TransferQueueHostFilter
  /** 总览行主机标签（hostId 与 sessionId → 展示文本）；抽屉不传。 */
  hostLabel?: (hostId: string | null, sessionId: number) => string
  /** 只读历史（F2 Task 2）：popout 内历史可查看，但隐藏单条删除/清空/
   * 保留设置，且不写 `tk-transfer-history`。 */
  readOnlyHistory?: boolean
}

export default function TransferQueue({
  mode = 'drawer',
  onConflict,
  onRestoreConflict,
  hostId,
  sessionId,
  hostFilter,
  hostLabel,
  readOnlyHistory = false,
}: TransferQueueProps = {}) {
  const { t } = useTranslation()
  const allItems = useTransferStore((state) => state.items)
  const pause = useTransferStore((state) => state.pause)
  const resume = useTransferStore((state) => state.resume)
  const cancel = useTransferStore((state) => state.cancel)
  const retry = useTransferStore((state) => state.retry)
  const restore = useTransferStore((state) => state.restore)
  const historyRecords = useTransferHistoryStore((state) => state.records)
  const historySettings = useTransferHistoryStore((state) => state.settings)
  const conflictHandler = onConflict ?? onRestoreConflict
  const overview = mode === 'overview'
  const [expanded, setExpanded] = useState(false)
  const [view, setView] = useState<QueueView>('activity')
  const [resultFilter, setResultFilter] = useState<HistoryResultFilter>('all')
  const [directionFilter, setDirectionFilter] =
    useState<HistoryDirectionFilter>('all')
  const [actionError, setActionError] = useState<{
    message: string
    detail?: string
  } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [daysInput, setDaysInput] = useState('')
  const [countInput, setCountInput] = useState('')
  const [settingsErrors, setSettingsErrors] = useState<{
    days?: string
    count?: string
  }>({})
  const [confirmTarget, setConfirmTarget] = useState<
    | { kind: 'delete'; record: TransferHistoryRecord }
    | { kind: 'clear'; hostId: string; sessionId: number | null }
    | { kind: 'clearAll' }
    | null
  >(null)
  const idSeed = useId()
  const bodyId = `${idSeed}-body`
  const activityTabId = `${idSeed}-tab-activity`
  const historyTabId = `${idSeed}-tab-history`
  const activityPanelId = `${idSeed}-panel-activity`
  const historyPanelId = `${idSeed}-panel-history`
  const settingsId = `${idSeed}-retention`
  const activityTabRef = useRef<HTMLButtonElement>(null)
  const historyTabRef = useRef<HTMLButtonElement>(null)
  const daysInputRef = useRef<HTMLInputElement>(null)
  const countInputRef = useRef<HTMLInputElement>(null)

  // 过滤只影响本组件渲染与汇总；store/动作/对账仍针对全部行。
  const items = filterItemsByHost(
    scopedItems(allItems, hostId, sessionId),
    hostFilter,
  )
  const scoped = hostId !== undefined
  const activeItems = items.filter((item) => ACTIVE_STATES.has(item.state))
  const failedItems = items.filter((item) => item.state === 'failed')
  const running = activeItems.filter((item) => item.state === 'running').length
  const queued = activeItems.filter((item) => item.state === 'queued').length
  const scopedRecords = filterRecordsByHost(
    scopedHistoryRecords(historyRecords, hostId, sessionId),
    hostFilter,
  )
  const historyEntries = buildHistoryEntries(
    scopedRecords,
    failedItems,
    resultFilter,
    directionFilter,
  )
  const historyTotal = scopedRecords.length + failedItems.length
  const hasHistorySource = historyTotal > 0
  // 清空只作用于当前主机：无可见 done 记录（或没有明确 host 作用域）时
  // 禁用，避免从当前主机视图触发跨主机删除。
  const canClearScoped =
    !readOnlyHistory &&
    typeof hostId === 'string' &&
    hostId !== '' &&
    scopedRecords.length > 0
  // 总览全局清空：删除全部主机的 done 历史（确认文案明确所有主机），
  // 与筛选无关；failed/paused/restore-pending 不参与。overview 仍传入
  // 明确 hostId（非总览用法）时保持作用域清空，避免误删其他主机。
  const globalOverview = overview && hostId === undefined
  const canClearAll =
    !readOnlyHistory && globalOverview && historyRecords.length > 0
  const canClear = overview ? canClearAll : canClearScoped
  const clearTitle = globalOverview
    ? t('transfer.clearAllDoneTitle')
    : t('transfer.clearDoneTitle')
  const clearLabel = globalOverview
    ? t('transfer.clearAllDone')
    : t('transfer.clearDone')
  const historyEmptyKey = hasHistorySource
    ? 'transfer.historyFilteredEmpty'
    : scoped
      ? 'transfer.historyEmptyHost'
      : hostFilter !== undefined && hostFilter !== null
        ? 'transfer.historyEmptyHostFilter'
        : 'transfer.historyEmpty'
  // 总览主机筛选下不显示全局空态（M3）：明确“该主机暂无…”。
  const activityEmptyKey = scoped
    ? 'transfer.queueEmptyHost'
    : hostFilter !== undefined && hostFilter !== null
      ? 'transfer.queueEmptyHostFilter'
      : 'transfer.queueEmpty'
  const confirmRecord =
    confirmTarget?.kind === 'delete' ? confirmTarget.record : null
  const confirmName =
    confirmRecord === null ? '' : basename(historyTargetPath(confirmRecord))

  // 作用域/主机筛选切换（面板活动 pane / 弹窗上下文 / 总览筛选）：真正
  // 清空上一作用域的动作错误（不仅隐藏——切回旧上下文时也不得复现）。
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- 作用域变化需清空本地错误状态
    setActionError(null)
  }, [hostFilter, hostId, sessionId])

  // 展开时对账后端快照（捕获 partPath/终态；失败静默由 store 处理）。
  // overview 模式始终展开，挂载即对账（总览打开时只挂载一次，不重复订阅）。
  useEffect(() => {
    if (!overview && !expanded) return
    void useTransferStore.getState().reconcile()
  }, [expanded, overview])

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

  /** 切换视图并让焦点跟随（tablist 键盘语义）。 */
  const selectView = (next: QueueView): void => {
    setView(next)
    const target = next === 'activity' ? activityTabRef : historyTabRef
    target.current?.focus()
  }

  const onViewKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Home') {
      event.preventDefault()
      selectView('activity')
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      selectView('history')
      return
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    selectView(view === 'activity' ? 'history' : 'activity')
  }

  /** 展开保留设置时以 store 当前值初始化输入。 */
  const toggleSettings = (): void => {
    setSettingsErrors({})
    if (!settingsOpen) {
      setDaysInput(String(historySettings.retentionDays))
      setCountInput(String(historySettings.retentionCount))
    }
    setSettingsOpen((previous) => !previous)
  }

  /** 校验并保存保留设置；合法时 store 立即裁剪并持久化。 */
  const saveSettings = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const days = parseRetentionInput(
      daysInput,
      RETENTION_DAYS_MIN,
      RETENTION_DAYS_MAX,
    )
    const count = parseRetentionInput(
      countInput,
      RETENTION_COUNT_MIN,
      RETENTION_COUNT_MAX,
    )
    const errors: { days?: string; count?: string } = {}
    if (days === null) errors.days = t('transfer.retentionDaysInvalid')
    if (count === null) errors.count = t('transfer.retentionCountInvalid')
    setSettingsErrors(errors)
    // 首错聚焦（M4）：先聚焦天数，其次条数；错误提示同时以 role=alert 播报。
    if (days === null) {
      daysInputRef.current?.focus()
    } else if (count === null) {
      countInputRef.current?.focus()
    }
    if (days === null || count === null) return
    useTransferHistoryStore.getState().setSettings({
      retentionDays: days,
      retentionCount: count,
    })
  }

  /** 修改天数输入即清除该字段的旧错误（另一字段错误保留）。 */
  const handleDaysChange = (value: string): void => {
    setDaysInput(value)
    setSettingsErrors((previous) =>
      previous.days === undefined ? previous : { ...previous, days: undefined },
    )
  }

  /** 修改条数输入即清除该字段的旧错误（另一字段错误保留）。 */
  const handleCountChange = (value: string): void => {
    setCountInput(value)
    setSettingsErrors((previous) =>
      previous.count === undefined ? previous : { ...previous, count: undefined },
    )
  }

  /** 确认删除单条 done 历史（按 historyKey，不使用后端 id）。 */
  const confirmHistoryAction = useCallback((): void => {
    if (confirmTarget === null) return
    const target = confirmTarget
    setConfirmTarget(null)
    if (target.kind === 'delete') {
      useTransferHistoryStore.getState().remove(target.record.historyKey)
    } else if (target.kind === 'clearAll') {
      // 总览全局清空：删除全部主机的 done 历史并写清空线；items 中的
      // failed/paused/restore-pending 与 tk-transfers 不受影响。
      useTransferHistoryStore.getState().clear()
    } else {
      // 只清确认时主机作用域的 done 历史；其他主机与 failed 行不受影响。
      useTransferHistoryStore
        .getState()
        .clearScoped(target.hostId, target.sessionId)
    }
  }, [confirmTarget])

  /** 对话框取消回调保持稳定：10Hz 进度重渲染不得反复抢焦点。 */
  const closeConfirm = useCallback((): void => setConfirmTarget(null), [])

  return (
    <section
      className="transfer-queue"
      data-testid="transfer-queue"
      data-mode={mode}
      data-open={overview || expanded ? '1' : '0'}
    >
      {!overview && (
        <button
          type="button"
          className="transfer-queue-toggle"
          data-testid="transfer-queue-toggle"
          aria-expanded={expanded}
          aria-controls={bodyId}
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
      )}
      {(overview || expanded) && (
        <div
          className="transfer-queue-body"
          data-testid="transfer-queue-body"
          data-settings-open={settingsOpen && !readOnlyHistory ? '1' : undefined}
          id={bodyId}
        >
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
          <div
            className="transfer-queue-tabs"
            role="tablist"
            aria-label={t('transfer.queueViews')}
            onKeyDown={onViewKeyDown}
          >
            <button
              ref={activityTabRef}
              type="button"
              role="tab"
              className="transfer-view-tab"
              id={activityTabId}
              data-testid="transfer-view-tab-activity"
              aria-selected={view === 'activity'}
              aria-controls={activityPanelId}
              tabIndex={view === 'activity' ? 0 : -1}
              onClick={() => selectView('activity')}
            >
              {t('transfer.tabActivity')}
              <span
                className="transfer-tab-count"
                data-testid="transfer-tab-activity-count"
              >
                {activeItems.length}
              </span>
            </button>
            <button
              ref={historyTabRef}
              type="button"
              role="tab"
              className="transfer-view-tab"
              id={historyTabId}
              data-testid="transfer-view-tab-history"
              aria-selected={view === 'history'}
              aria-controls={historyPanelId}
              tabIndex={view === 'history' ? 0 : -1}
              onClick={() => selectView('history')}
            >
              {t('transfer.tabHistory')}
              <span
                className="transfer-tab-count"
                data-testid="transfer-tab-history-count"
              >
                {historyTotal}
              </span>
              {failedItems.length > 0 && (
                <span
                  className="transfer-tab-danger"
                  data-testid="transfer-tab-history-failed"
                  title={t('transfer.historyFailedCount', {
                    count: failedItems.length,
                  })}
                  aria-label={t('transfer.historyFailedCount', {
                    count: failedItems.length,
                  })}
                >
                  <span className="transfer-tab-danger-dot" aria-hidden="true" />
                  {failedItems.length}
                </span>
              )}
            </button>
          </div>
          {view === 'activity' ? (
            <div
              className="transfer-queue-list"
              data-testid="transfer-queue-list"
              id={activityPanelId}
              role="tabpanel"
              aria-labelledby={activityTabId}
            >
              {activeItems.length === 0 ? (
                <div
                  className="transfer-queue-empty"
                  data-testid="transfer-queue-empty"
                >
                  {t(activityEmptyKey)}
                </div>
              ) : (
                activeItems.map((item) => (
                  <TransferRow
                    key={item.id}
                    item={item}
                    hostLabel={
                      hostLabel === undefined
                        ? undefined
                        : hostLabel(item.hostId, item.sessionId)
                    }
                    onPause={() => perform(pause, item.id)}
                    onResume={() => performResume(item.id)}
                    onCancel={() => performCancel(item.id)}
                    onRetry={() => performRetry(item.id)}
                    onRestore={() => performRestore(item.id)}
                  />
                ))
              )}
            </div>
          ) : (
            <div
              className="transfer-queue-history"
              id={historyPanelId}
              role="tabpanel"
              aria-labelledby={historyTabId}
              data-testid="transfer-history-panel"
            >
              <div className="transfer-history-toolbar">
                <div
                  className="transfer-filter-group"
                  role="group"
                  aria-label={t('transfer.filterResult')}
                >
                  <span className="transfer-filter-label" aria-hidden="true">
                    {t('transfer.filterResultLabel')}
                  </span>
                  {RESULT_FILTERS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className="transfer-filter-button"
                      data-testid={option.testId}
                      aria-pressed={resultFilter === option.value}
                      onClick={() => setResultFilter(option.value)}
                    >
                      {t(option.labelKey)}
                    </button>
                  ))}
                </div>
                <div
                  className="transfer-filter-group"
                  role="group"
                  aria-label={t('transfer.filterDirection')}
                >
                  <span className="transfer-filter-label" aria-hidden="true">
                    {t('transfer.filterDirectionLabel')}
                  </span>
                  {DIRECTION_FILTERS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className="transfer-filter-button"
                      data-testid={option.testId}
                      aria-pressed={directionFilter === option.value}
                      onClick={() => setDirectionFilter(option.value)}
                    >
                      {t(option.labelKey)}
                    </button>
                  ))}
                </div>
                {!readOnlyHistory && (
                  <div className="transfer-history-actions">
                    <button
                      type="button"
                      className="transfer-history-command danger"
                      data-testid="history-clear"
                      disabled={!canClear}
                      title={clearTitle}
                      onClick={() => {
                        if (overview) {
                          if (!canClearAll) return
                          setConfirmTarget({ kind: 'clearAll' })
                          return
                        }
                        if (typeof hostId !== 'string' || hostId === '') return
                        setConfirmTarget({
                          kind: 'clear',
                          hostId,
                          sessionId: sessionId ?? null,
                        })
                      }}
                    >
                      {clearLabel}
                    </button>
                    <button
                      type="button"
                      className="transfer-history-command"
                      data-testid="history-settings-toggle"
                      aria-expanded={settingsOpen}
                      aria-controls={settingsId}
                      onClick={toggleSettings}
                    >
                      {t('transfer.retentionSettings')}
                    </button>
                  </div>
                )}
              </div>
              {readOnlyHistory && (
                <p className="transfer-history-readonly" data-testid="history-readonly">
                  {t('transfer.historyReadOnly')}
                </p>
              )}
              {/* 保留设置固定在滚动区外（M3）：滚动历史列表不会带走表单。 */}
              {!readOnlyHistory && settingsOpen && (
                <form
                  className="transfer-history-settings"
                  id={settingsId}
                  data-testid="history-settings"
                  noValidate
                  onSubmit={saveSettings}
                >
                  <div className="transfer-history-field">
                    <label htmlFor={`${settingsId}-days`}>
                      {t('transfer.retentionDays')}
                    </label>
                    <input
                      ref={daysInputRef}
                      id={`${settingsId}-days`}
                      className="transfer-history-input"
                      data-testid="history-days"
                      type="number"
                      min={RETENTION_DAYS_MIN}
                      max={RETENTION_DAYS_MAX}
                      step={1}
                      inputMode="numeric"
                      value={daysInput}
                      aria-invalid={settingsErrors.days !== undefined}
                      aria-describedby={
                        settingsErrors.days === undefined
                          ? undefined
                          : `${settingsId}-days-error`
                      }
                      onChange={(event) => handleDaysChange(event.target.value)}
                    />
                    {settingsErrors.days !== undefined && (
                      <span
                        className="transfer-history-field-error"
                        data-testid="history-days-error"
                        id={`${settingsId}-days-error`}
                        role="alert"
                      >
                        {settingsErrors.days}
                      </span>
                    )}
                  </div>
                  <div className="transfer-history-field">
                    <label htmlFor={`${settingsId}-count`}>
                      {t('transfer.retentionCount')}
                    </label>
                    <input
                      ref={countInputRef}
                      id={`${settingsId}-count`}
                      className="transfer-history-input"
                      data-testid="history-count"
                      type="number"
                      min={RETENTION_COUNT_MIN}
                      max={RETENTION_COUNT_MAX}
                      step={1}
                      inputMode="numeric"
                      value={countInput}
                      aria-invalid={settingsErrors.count !== undefined}
                      aria-describedby={
                        settingsErrors.count === undefined
                          ? undefined
                          : `${settingsId}-count-error`
                      }
                      onChange={(event) => handleCountChange(event.target.value)}
                    />
                    {settingsErrors.count !== undefined && (
                      <span
                        className="transfer-history-field-error"
                        data-testid="history-count-error"
                        id={`${settingsId}-count-error`}
                        role="alert"
                      >
                        {settingsErrors.count}
                      </span>
                    )}
                  </div>
                  <button
                    type="submit"
                    className="transfer-history-command transfer-history-settings-save"
                    data-testid="history-settings-save"
                  >
                    {t('transfer.retentionSave')}
                  </button>
                </form>
              )}
              <div
                className="transfer-queue-scroll"
                data-testid="transfer-history-scroll"
              >
                <div
                  className="transfer-history-list"
                  data-testid="transfer-history-list"
                >
                  {historyEntries.length === 0 ? (
                    <div
                      className="transfer-queue-empty"
                      data-testid="transfer-history-empty"
                    >
                      {t(historyEmptyKey)}
                    </div>
                  ) : (
                    historyEntries.map((entry) =>
                      entry.kind === 'done' ? (
                        <HistoryRow
                          key={entry.key}
                          record={entry.record}
                          readOnly={readOnlyHistory}
                          hostLabel={
                            hostLabel === undefined
                              ? undefined
                              : hostLabel(
                                  entry.record.hostId,
                                  entry.record.sessionId,
                                )
                          }
                          onDelete={() =>
                            setConfirmTarget({ kind: 'delete', record: entry.record })
                          }
                        />
                      ) : (
                        <TransferRow
                          key={entry.key}
                          item={entry.item}
                          hostLabel={
                            hostLabel === undefined
                              ? undefined
                              : hostLabel(entry.item.hostId, entry.item.sessionId)
                          }
                          onPause={() => perform(pause, entry.item.id)}
                          onResume={() => performResume(entry.item.id)}
                          onCancel={() => performCancel(entry.item.id)}
                          onRetry={() => performRetry(entry.item.id)}
                          onRestore={() => performRestore(entry.item.id)}
                        />
                      ),
                    )
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirmTarget !== null}
        title={
          confirmTarget?.kind === 'clearAll'
            ? t('transfer.clearAllDoneTitle')
            : confirmTarget?.kind === 'clear'
              ? t('transfer.clearDoneTitle')
              : t('transfer.historyDeleteTitle')
        }
        message={
          confirmTarget?.kind === 'clearAll'
            ? t('transfer.clearAllDoneMessage')
            : confirmTarget?.kind === 'clear'
              ? t('transfer.clearDoneMessage')
              : t('transfer.historyDeleteMessage', { name: confirmName })
        }
        confirmLabel={
          confirmTarget?.kind === 'clearAll'
            ? t('transfer.clearAllDoneConfirm')
            : confirmTarget?.kind === 'clear'
              ? t('transfer.clearDoneConfirm')
              : t('transfer.historyDelete')
        }
        onConfirm={confirmHistoryAction}
        onCancel={closeConfirm}
      />
    </section>
  )
}