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

import { useCallback, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react'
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
  /**
   * 目标已变为不可递归删除的类型（真实文件/符号链接；仅在父目录读取成功
   * 且目标确为非目录/链接时为 true）。父目录或子项读取失败时为 false。
   */
  typeChanged: boolean
  /** 目标仍存在且可递归删除（仍为目录且不是链接）。 */
  retryable: boolean
  /** 目标目录的子项是否读取成功；false 时不得展示/声称“已无剩余项”。 */
  remainingKnown: boolean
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

/** 可聚焦控件（排除 disabled 与面板自身 tabindex=-1）。 */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), [href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function focusableElements(panel: HTMLElement | null): HTMLElement[] {
  if (panel === null) return []
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
}

export default function DeleteReconcileDialog({
  state,
  onRetry,
  onClose,
}: DeleteReconcileDialogProps) {
  const { t } = useTranslation()
  const { isTop, zIndex } = useAlertDialogLayer(state !== null)
  const panelRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const open = state !== null
  const phase = state?.phase
  // 只有重试阶段禁止关闭；reconciling 可关闭（父层 seq 作废晚到结果）。
  const retrying = phase === 'retrying'

  /** 初始/阶段变化焦点：优先首个可用控件（关闭优先），无可用控件时焦点落面板。 */
  const focusFirstAvailable = useCallback((): void => {
    const panel = panelRef.current
    if (panel === null) return
    const items = focusableElements(panel)
    if (items.length > 0) {
      items[0].focus()
      return
    }
    panel.focus()
  }, [])

  // 打开与阶段变化（reconciling → ready/retrying）都把焦点放进对话框：
  // 不能只依赖 [open,isTop]（打开时关闭按钮可能因阶段禁用/后续阶段无焦点）。
  useEffect(() => {
    if (!open || !isTop) return
    focusFirstAvailable()
  }, [open, isTop, phase, focusFirstAvailable])

  useEffect(() => {
    if (!open || !isTop) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      // 只有重试进行中不关闭；reconciling 关闭由父层作废晚到结果。
      if (retrying) return
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, isTop, onClose, retrying])

  if (state === null) return null

  const statusText =
    state.phase === 'reconciling'
      ? t('sftp.deleteReconciling')
      : state.phase === 'retrying'
        ? t('sftp.deleteRetrying')
        : null
  const retryLabel =
    state.phase === 'retrying'
      ? t('sftp.deleteRetrying')
      : state.phase === 'reconciling'
        ? t('sftp.deleteReconciling')
        : t('sftp.deleteRetry')
  const retryDisabled =
    state.phase !== 'ready' || state.targetExists === false || state.typeChanged
  const targetExistsAttr =
    state.targetExists === null ? 'unknown' : state.targetExists ? '1' : '0'

  /** Tab 在对话框内循环；无可聚焦控件时焦点留在面板。 */
  const trapFocus = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    const focusables = focusableElements(panel)
    if (focusables.length === 0) {
      event.preventDefault()
      panel?.focus()
      return
    }
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const active = document.activeElement
    if (active === panel || active === null || !panel?.contains(active)) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
    } else if (event.shiftKey && active === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      onMouseDown={(event) => event.preventDefault()}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={t('sftp.deleteIncompleteTitle')}
        aria-busy={state.phase !== 'ready'}
        tabIndex={-1}
        className="overlay-panel confirm-dialog delete-reconcile-dialog"
        data-testid="remote-delete-reconcile"
        data-phase={state.phase}
        data-target-exists={targetExistsAttr}
        data-type-changed={state.typeChanged ? '1' : '0'}
        data-remaining-known={state.remainingKnown ? '1' : '0'}
        onKeyDown={(event) => {
          trapFocus(event)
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

        {state.typeChanged && (
          <p className="overlay-error" data-testid="delete-reconcile-changed">
            {t('sftp.deleteTypeChanged', { path: state.path })}
          </p>
        )}

        {state.listingError !== null && (
          <p className="overlay-error" data-testid="delete-reconcile-list-error">
            {t('sftp.deleteRemainingFailed', { reason: state.listingError })}
          </p>
        )}

        {state.targetExists === true &&
          state.retryable &&
          state.remainingKnown && (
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
            disabled={retrying}
            data-testid="delete-reconcile-close"
          >
            {t('sftp.deleteClose')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={onRetry}
            disabled={retryDisabled}
            data-testid="delete-reconcile-retry"
          >
            {retryLabel}
          </button>
        </div>
      </div>
    </div>
  )
}