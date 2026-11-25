//! 远端递归删除失败对账对话框（F5 Task 4）。
//!
//! 递归删除可能在删除部分内容后失败（权限、连接中断、服务器拒绝）。该
//! 对话框不把结果表示为成功，而是：
//! - 保留原始错误摘要；
//! - 由父组件重新读取父目录并列出目标路径下仍存在的条目（目标消失则明确
//!   “目标已不存在”）；
//! - 提供“重试删除”（重新确认目标类型后再删除）与“关闭”；
//! - 目标已不是目录/被替换为链接时拒绝重试并以明确文案说明（不跟随链接）。
//!
//! 复用 ConfirmDialog 的面板语法；重试为危险动作，初始焦点在关闭按钮。

import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useAlertDialogLayer } from '../../components/alertDialogStack'

export type DeleteReconcilePhase = 'reconciling' | 'ready' | 'retrying'

export interface DeleteReconcileState {
  /** 删除目标完整路径。 */
  path: string
  /** 最近一次删除失败的原始错误。 */
  error: string
  phase: DeleteReconcilePhase
  /** 目标是否仍存在；null 表示核对中或父目录读取失败。 */
  targetExists: boolean | null
  /** 目标仍存在且可递归删除（仍为目录且不是链接）。 */
  retryable: boolean
  /** 目标目录下仍存在的条目（完整路径；只列直接子项）。 */
  remaining: string[]
  /** 剩余项是否被截断（超过展示上限）。 */
  truncated: boolean
  /** 父目录/目标目录读取失败原因；非空时不声称“已无剩余项”。 */
  listingError: string | null
}

export interface DeleteReconcileDialogProps {
  state: DeleteReconcileState | null
  onRetry: () => void
  onClose: () => void
}

export default function DeleteReconcileDialog({
  state,
  onRetry,
  onClose,
}: DeleteReconcileDialogProps) {
  const { t } = useTranslation()
  const { isTop, zIndex } = useAlertDialogLayer(state !== null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const busy = state !== null && state.phase !== 'ready'

  useEffect(() => {
    if (state === null || !isTop) return
    closeRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [state, isTop, onClose])

  if (state === null) return null

  const statusText =
    state.phase === 'reconciling'
      ? t('sftp.deleteReconciling')
      : state.phase === 'retrying'
        ? t('sftp.deleteRetrying')
        : null

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      onMouseDown={(event) => event.preventDefault()}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={t('sftp.deleteIncompleteTitle')}
        aria-busy={busy}
        className="overlay-panel confirm-dialog delete-reconcile-dialog"
        data-testid="remote-delete-reconcile"
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
            event.stopPropagation()
          }
        }}
      >
        <h2 className="overlay-title">{t('sftp.deleteIncompleteTitle')}</h2>
        <p className="overlay-hint" data-testid="delete-reconcile-error">
          {t('sftp.deleteIncompleteMessage', { path: state.path, reason: state.error })}
        </p>

        {statusText !== null && (
          <p className="overlay-hint" role="status" aria-live="polite">
            {statusText}
          </p>
        )}

        {state.targetExists === false && (
          <p
            className="delete-reconcile-status"
            data-testid="delete-reconcile-absent"
            role="status"
          >
            {t('sftp.deleteTargetAbsent')}
          </p>
        )}

        {state.targetExists === true && !state.retryable && (
          <p className="overlay-error" data-testid="delete-reconcile-changed">
            {t('sftp.deleteTypeChanged', { path: state.path })}
          </p>
        )}

        {state.listingError !== null && (
          <p className="overlay-error" data-testid="delete-reconcile-list-error">
            {t('sftp.deleteRemainingFailed', { reason: state.listingError })}
          </p>
        )}

        {state.targetExists === true && state.retryable && (
          <div className="delete-reconcile-remaining">
            <h3 className="delete-reconcile-subtitle">
              {t('sftp.deleteRemainingTitle', { count: state.remaining.length })}
            </h3>
            {state.remaining.length === 0 ? (
              <p className="overlay-hint" data-testid="delete-reconcile-empty">
                {t('sftp.deleteRemainingEmpty')}
              </p>
            ) : (
              <ul className="delete-reconcile-list" data-testid="delete-reconcile-list">
                {state.remaining.map((path) => (
                  <li key={path} className="delete-reconcile-item">
                    {path}
                  </li>
                ))}
              </ul>
            )}
            {state.truncated && (
              <p className="overlay-hint" data-testid="delete-reconcile-truncated">
                {t('sftp.deleteRemainingTruncated')}
              </p>
            )}
          </div>
        )}

        <div className="overlay-actions">
          <button
            ref={closeRef}
            type="button"
            className="btn"
            onClick={onClose}
            data-testid="delete-reconcile-close"
          >
            {t('sftp.deleteClose')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={onRetry}
            disabled={busy}
            data-testid="delete-reconcile-retry"
          >
            {busy ? t('sftp.deleteRetrying') : t('sftp.deleteRetry')}
          </button>
        </div>
      </div>
    </div>
  )
}