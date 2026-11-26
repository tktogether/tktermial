//! 临时文件（.part）清理对话框（F2b Task 2）。
//!
//! - 打开即扫描当前目录（本地/远端各一组命令）；候选只含后端返回的应用
//!   `.part`（保护项已由后端排除）；候选默认全选（超过单批 2000 时只选
//!   前 2000 并提示上限），可全选/取消全选/逐项取消；显示路径、格式化
//!   大小、已选数量与合计大小；
//! - 确认只删除勾选项；取消关闭且不改动；删除在途锁定所有选择控件并
//!   固定展示已提交数量；删除部分失败保留失败项并展示 `名称 + 原因`，
//!   全部成功回调 `onDeleted` 后关闭；删除应答先做运行时形状校验，异常
//!   返回显示行内错误并复位删除中状态；
//! - 应用内对话框（复用 .overlay-backdrop/.overlay-panel）：role=dialog、
//!   aria-modal、标题关联；初始焦点在取消按钮、Esc 关闭、Tab 可达；
//!   无原生 confirm/alert；
//! - 列表区独立滚动（面板本身 overflow hidden），窄视口宽度受
//!   `min(560px, calc(100vw - 32px))` 约束；失败文本使用 --danger-text。

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAlertDialogLayer } from '../../components/alertDialogStack'
import { isUpdatePromptOpen } from '../update/updateStore'
import { formatBytes } from './format'
import {
  deleteLocalParts,
  deleteRemoteParts,
  PART_DELETE_BATCH_LIMIT,
  scanLocalParts,
  scanRemoteParts,
  type PartCleanupSide,
  type PartDeleteFailure,
  type PartDeleteReport,
  type PartFile,
} from './partCleanup'

export interface PartCleanupDialogProps {
  /** 清理目标侧：本地目录或远端会话目录。 */
  side: PartCleanupSide
  /** 打开时快照的当前目录（不递归；仅直接子项）。 */
  dir: string
  /** 远端会话号；本地模式缺省。 */
  sessionId?: number | null
  /** 打开时快照的传输保护路径；作为参数传给后端复核。 */
  protectedPaths: string[]
  open: boolean
  onClose: () => void
  /** 每次删除请求完成后回调（已删除数量 + 失败项），供所属浏览器刷新。 */
  onDeleted: (deletedCount: number, failed: PartDeleteFailure[]) => void
}

type CleanupBodyProps = Omit<PartCleanupDialogProps, 'open'>

/** IPC 错误 → 文本（Tauri 拒绝值为字符串，前端 Error 取 message）。 */
function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 删除应答运行时校验（M7）：对象且 `deleted`/`failed` 均为合法数组，
 * 失败项为 `{name:string,error:string}`；异常返回 null，由对话框显示
 * 行内错误且不误当作成功/部分成功处理。
 */
function parseDeleteReport(value: unknown): PartDeleteReport | null {
  if (!isRecord(value)) return null
  const deletedValue = value.deleted
  const failedValue = value.failed
  if (!Array.isArray(deletedValue) || !Array.isArray(failedValue)) return null
  if (!deletedValue.every((name) => typeof name === 'string')) return null
  const failed: PartDeleteFailure[] = []
  for (const failure of failedValue) {
    if (!isRecord(failure)) return null
    if (typeof failure.name !== 'string' || typeof failure.error !== 'string') {
      return null
    }
    failed.push({ name: failure.name, error: failure.error })
  }
  return { deleted: deletedValue as string[], failed }
}

/** 默认选择：候选按后端顺序，最多选中单批上限内的前 N 项。 */
function defaultSelection(files: PartFile[]): Set<string> {
  return new Set(
    files.slice(0, PART_DELETE_BATCH_LIMIT).map((file) => file.name),
  )
}

/** 关闭即卸载正文：每次打开都重新扫描并回到默认全选状态。 */
export default function PartCleanupDialog(props: PartCleanupDialogProps) {
  if (!props.open) return null
  return <CleanupBody {...props} />
}

function CleanupBody({
  side,
  dir,
  sessionId,
  protectedPaths,
  onClose,
  onDeleted,
}: CleanupBodyProps) {
  const { t } = useTranslation()
  const { isTop, zIndex } = useAlertDialogLayer(true)
  const titleId = useId()
  const hintId = useId()
  const warningId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  // 打开时的目录/会话/保护路径快照：对话框打开期间父组件重渲染不改变目标。
  // 用 state 初始化器保存（每次打开都是全新挂载），避免渲染期读取 ref。
  const [target] = useState(() => ({ side, dir, sessionId, protectedPaths }))
  const protectedSnapshot = target.protectedPaths

  const [loading, setLoading] = useState(true)
  const [scanError, setScanError] = useState<string | null>(null)
  const [files, setFiles] = useState<PartFile[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [deleting, setDeleting] = useState(false)
  // 本次已提交的条数（删除在途期间固定展示，不随改选/重渲染变化）。
  const [submittedCount, setSubmittedCount] = useState<number | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [failures, setFailures] = useState<PartDeleteFailure[]>([])
  const [reloadToken, setReloadToken] = useState(0)

  // 远端会话号有效：本地侧恒为 true；远端侧要求正安全整数。
  const sessionValid =
    target.side !== 'remote' ||
    (typeof target.sessionId === 'number' &&
      Number.isSafeInteger(target.sessionId) &&
      target.sessionId > 0)

  const closeRef = useRef(onClose)
  useEffect(() => {
    closeRef.current = onClose
  })
  // 删除在途时忽略 Esc/取消，避免隐藏仍在执行的请求。
  const deletingRef = useRef(deleting)
  useEffect(() => {
    deletingRef.current = deleting
  }, [deleting])

  // 打开扫描：每次重试（reloadToken）重新拉取；晚到结果按 active 丢弃。
  // 无有效远端会话时不发 IPC；错误文案在渲染期派生（不在 effect 内同步
  // setState）。
  useEffect(() => {
    if (!sessionValid) return
    let active = true
    const request =
      target.side === 'remote'
        ? scanRemoteParts(target.sessionId as number, target.dir, protectedSnapshot)
        : scanLocalParts(target.dir, protectedSnapshot)
    request.then(
      (list) => {
        if (!active) return
        if (!Array.isArray(list)) {
          setFiles([])
          setSelected(new Set())
          setScanError(t('sftp.invalidResponse'))
          setLoading(false)
          return
        }
        setFiles(list)
        setSelected(defaultSelection(list))
        setLoading(false)
      },
      (reason: unknown) => {
        if (!active) return
        setFiles([])
        setSelected(new Set())
        setScanError(
          t('sftp.partCleanupScanError', { reason: errorText(reason) }),
        )
        setLoading(false)
      },
    )
    return () => {
      active = false
    }
  }, [sessionValid, target, protectedSnapshot, reloadToken, t])

  /** 扫描重试：先回到 loading 并清空旧错误/失败，再由 effect 重新拉取。 */
  const retryScan = (): void => {
    setLoading(true)
    setScanError(null)
    setDeleteError(null)
    setFailures([])
    setSubmittedCount(null)
    setReloadToken((token) => token + 1)
  }

  // 顶层期间：初始焦点落取消按钮（破坏性动作默认安全侧），Esc 关闭。
  useEffect(() => {
    if (!isTop) return
    cancelRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // 系统级更新提示优先：不关闭清理对话框、不丢勾选与错误上下文。
      if (isUpdatePromptOpen()) return
      if (!deletingRef.current) closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isTop])

  const selectedFiles = useMemo(
    () => files.filter((file) => selected.has(file.name)),
    [files, selected],
  )
  const selectedSize = selectedFiles.reduce((sum, file) => sum + file.size, 0)
  const selectableCount = Math.min(files.length, PART_DELETE_BATCH_LIMIT)
  const allSelected = selectableCount > 0 && selectedFiles.length >= selectableCount
  const limitReached = selectedFiles.length >= PART_DELETE_BATCH_LIMIT
  const batchLimited = files.length > PART_DELETE_BATCH_LIMIT
  // 无有效远端会话：不发扫描 IPC，直接以错误态呈现原因（防御性；入口按钮
  // 在会话无效时已禁用）。
  const scanFailure = sessionValid
    ? scanError
    : t('sftp.partCleanupRemoteUnavailable')

  const toggleFile = (name: string, checked: boolean): void => {
    if (
      checked &&
      selectedFiles.length >= PART_DELETE_BATCH_LIMIT &&
      !selected.has(name)
    ) {
      return
    }
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(name)
      else next.delete(name)
      return next
    })
  }

  /** 确认删除：只提交勾选项；部分失败保留失败项与原因。 */
  const confirmDelete = (): void => {
    if (!sessionValid || deleting || selectedFiles.length === 0) return
    const names = selectedFiles.map((file) => file.name)
    if (names.length > PART_DELETE_BATCH_LIMIT) {
      setDeleteError(
        t('sftp.partCleanupBatchLimitError', { limit: PART_DELETE_BATCH_LIMIT }),
      )
      return
    }
    setDeleting(true)
    setSubmittedCount(names.length)
    setDeleteError(null)
    setFailures([])
    const request =
      target.side === 'remote'
        ? deleteRemoteParts(
            target.sessionId as number,
            target.dir,
            names,
            protectedSnapshot,
          )
        : deleteLocalParts(target.dir, names, protectedSnapshot)
    void (async () => {
      let report: PartDeleteReport | null = null
      try {
        const raw: unknown = await request
        report = parseDeleteReport(raw)
      } catch (reason) {
        setDeleteError(
          t('sftp.partCleanupDeleteError', { reason: errorText(reason) }),
        )
        return
      } finally {
        // 无论成功/失败/异常返回都退出删除中状态，避免控件永久锁定。
        setDeleting(false)
        setSubmittedCount(null)
      }
      if (report === null) {
        setDeleteError(t('sftp.partCleanupDeleteInvalid'))
        return
      }
      const deletedNames = new Set(report.deleted)
      // 已删除项移出候选；失败项保留并保持选中，便于直接重试。
      setFiles((current) => current.filter((file) => !deletedNames.has(file.name)))
      setSelected(new Set(report.failed.map((failure) => failure.name)))
      setFailures(report.failed)
      onDeleted(report.deleted.length, report.failed)
      if (report.failed.length === 0) onClose()
    })()
  }

  const requestClose = (): void => {
    if (!deleting) onClose()
  }

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      // 仅点击背板自身时阻止焦点转移；子元素（文本/按钮/复选框）的
      // mousedown 保持默认，允许选择与焦点行为。点背板不关闭。
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={`${hintId} ${warningId}`}
        aria-busy={deleting || (sessionValid && loading)}
        className="overlay-panel part-cleanup-dialog"
        onKeyDown={(e) => {
          // 非顶层不参与键盘动作：阻断 Enter/Space 的原生激活与全局快捷键。
          if (!isTop) {
            if (e.key === 'Enter' || e.key === ' ') e.preventDefault()
            if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) {
              e.stopPropagation()
            }
            return
          }
          // 阻断全局快捷键冒泡（App Enter/Ctrl+N 等）；Enter 交给聚焦控件
          // 原生激活，Space 保留复选框/按钮的默认行为。
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) {
            e.stopPropagation()
          }
        }}
      >
        <h2 id={titleId} className="overlay-title">
          {t('sftp.partCleanupTitle')}
        </h2>
        <p id={hintId} className="overlay-hint part-cleanup-hint">
          {t('sftp.partCleanupHint', { dir: target.dir })}
        </p>
        <p id={warningId} className="part-cleanup-warning">
          {t('sftp.partCleanupWarning')}
        </p>

        {batchLimited && (
          <p
            className="part-cleanup-limit"
            data-testid="part-cleanup-batch-limit"
            role="status"
          >
            {t('sftp.partCleanupBatchNotice', {
              total: files.length,
              limit: PART_DELETE_BATCH_LIMIT,
            })}
          </p>
        )}

        <div className="part-cleanup-body">
          {sessionValid && loading ? (
            <div className="part-cleanup-state" data-testid="part-cleanup-loading">
              {t('sftp.partCleanupScanning')}
            </div>
          ) : scanFailure !== null ? (
            <div className="part-cleanup-state" data-testid="part-cleanup-scan-error">
              <span className="part-cleanup-error" role="alert" title={scanFailure}>
                {scanFailure}
              </span>
              {sessionValid && (
                <button
                  type="button"
                  className="btn part-cleanup-retry"
                  onClick={retryScan}
                >
                  {t('sftp.retry')}
                </button>
              )}
            </div>
          ) : files.length === 0 ? (
            <div className="part-cleanup-state" data-testid="part-cleanup-empty">
              {t('sftp.partCleanupEmpty')}
            </div>
          ) : (
            <>
              <div className="part-cleanup-toolbar">
                <button
                  type="button"
                  className="part-cleanup-select"
                  disabled={deleting || allSelected}
                  onClick={() => setSelected(defaultSelection(files))}
                >
                  {t('sftp.partCleanupSelectAll')}
                </button>
                <button
                  type="button"
                  className="part-cleanup-select"
                  disabled={deleting || selected.size === 0}
                  onClick={() => setSelected(new Set())}
                >
                  {t('sftp.partCleanupDeselectAll')}
                </button>
                <span className="part-cleanup-summary" data-testid="part-cleanup-summary">
                  {deleting && submittedCount !== null
                    ? t('sftp.partCleanupDeletingCount', {
                        count: submittedCount,
                      })
                    : t('sftp.partCleanupSummary', {
                        selected: selectedFiles.length,
                        total: files.length,
                        size: formatBytes(selectedSize),
                      })}
                </span>
              </div>
              <div className="part-cleanup-list" data-testid="part-cleanup-list">
                {files.map((file) => (
                  <label
                    key={file.name}
                    className="part-cleanup-item"
                    title={file.path}
                  >
                    <input
                      type="checkbox"
                      checked={selected.has(file.name)}
                      disabled={
                        deleting || (!selected.has(file.name) && limitReached)
                      }
                      aria-label={file.path}
                      onChange={(e) => toggleFile(file.name, e.target.checked)}
                    />
                    <span className="part-cleanup-path">{file.path}</span>
                    <span className="part-cleanup-size">{formatBytes(file.size)}</span>
                  </label>
                ))}
              </div>
            </>
          )}

          {deleteError !== null && (
            <p
              className="part-cleanup-error"
              data-testid="part-cleanup-delete-error"
              role="alert"
              title={deleteError}
            >
              {deleteError}
            </p>
          )}

          {failures.length > 0 && (
            <div
              className="part-cleanup-failures"
              data-testid="part-cleanup-failures"
              role="alert"
            >
              <p className="part-cleanup-failure-title">
                {t('sftp.partCleanupPartial')}
              </p>
              <ul className="part-cleanup-failure-list">
                {failures.map((failure) => (
                  <li key={failure.name} className="part-cleanup-failure">
                    <span className="part-cleanup-failure-name">{failure.name}</span>
                    <span className="part-cleanup-failure-reason">
                      {failure.error}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div className="overlay-actions">
          <button
            ref={cancelRef}
            type="button"
            className="btn"
            disabled={deleting}
            onClick={requestClose}
          >
            {t('confirm.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={
              !sessionValid ||
              deleting ||
              loading ||
              scanFailure !== null ||
              selectedFiles.length === 0
            }
            onClick={confirmDelete}
          >
            {deleting
              ? t('sftp.partCleanupDeleting')
              : t('sftp.partCleanupConfirm', {
                  count: selectedFiles.length,
                })}
          </button>
        </div>
      </div>
    </div>
  )
}