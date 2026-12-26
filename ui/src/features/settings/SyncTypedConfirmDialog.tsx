//! 带确认词门禁的应用内对话框（复用 `alertdialog` 栈与焦点陷阱，零原生弹窗）。

import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAlertDialogFocusTrap } from '../../components/useAlertDialogFocusTrap'
import { isUpdatePromptOpen } from '../../components/updatePromptGuard'

export interface SyncTypedConfirmDialogProps {
  open: boolean
  title: string
  message: string
  warning?: string
  placeholder: string
  confirmLabel: string
  isValid: (input: string) => boolean
  busy: boolean
  onConfirm: (value: string) => void
  onCancel: () => void
  inputTestId: string
  confirmTestId: string
}

export function SyncTypedConfirmDialog({
  open,
  title,
  message,
  warning,
  placeholder,
  confirmLabel,
  isValid,
  busy,
  onConfirm,
  onCancel,
  inputTestId,
  confirmTestId,
}: SyncTypedConfirmDialogProps) {
  const { t } = useTranslation()
  const panelRef = useRef<HTMLFormElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const { isTop, zIndex } = useAlertDialogFocusTrap({ open, panelRef })
  const [text, setText] = useState('')
  const inputId = useId()
  const cancelRef = useRef(onCancel)
  useEffect(() => {
    cancelRef.current = onCancel
  })

  useEffect(() => {
    if (!open || !isTop) return
    if (!isUpdatePromptOpen()) inputRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (isUpdatePromptOpen()) return
      cancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, isTop])

  if (!open) return null
  const canConfirm = isValid(text) && !busy

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault()
      }}
    >
      <form
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="overlay-panel confirm-dialog"
        noValidate
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault()
          if (!canConfirm) return
          onConfirm(text)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) {
            e.stopPropagation()
          }
        }}
      >
        <h2 className="overlay-title">{title}</h2>
        <p className="overlay-hint">{message}</p>
        {warning !== undefined && (
          <p className="sync-warning-text">{warning}</p>
        )}
        <div className="field">
          <label className="field-label" htmlFor={inputId}>
            {placeholder}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            className="input"
            type="text"
            value={text}
            data-testid={inputTestId}
            autoComplete="off"
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <div className="overlay-actions">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={onCancel}
          >
            {t('confirm.cancel')}
          </button>
          <button
            type="submit"
            className="btn btn-danger"
            data-testid={confirmTestId}
            disabled={!canConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </form>
    </div>
  )
}
