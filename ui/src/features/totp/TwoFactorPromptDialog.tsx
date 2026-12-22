//! M3 B3（M3a）交互式 2FA / `keyboard-interactive` 对话框。
//!
//! 对齐 `HostKeyDialog.tsx` 安全交互模式：
//! - `role="alertdialog"`、`aria-modal="true"`、`aria-labelledby`、`useAlertDialogFocusTrap`；
//! - 层叠 z-index=45+栈序（高于普通弹层 z=40，让出 `UpdateDialog` z=55 与更高 `[role="alertdialog"]`）；
//! - 背板点击不关闭（防误触）；Escape = 取消；
//! - Enter 提交并防 IME `isComposing` / `keyCode === 229` / 按键重复误提交；
//! - 纯文本渲染（绝无 `dangerouslySetInnerHTML`）；
//! - `pressTokenRef` / `keyGestureTokenRef` 防止队列推进后的跨提示误触与防重入；
//! - 倒计时基于 `timeoutSecs`；`autoAttemptFailed` 提示手动输入；
//! - 允许的 OTP 槽位提供「使用已保存 TOTP」快捷按钮（该槽位传 `""`，由后端现算）。

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { useAlertDialogFocusTrap } from '../../components/useAlertDialogFocusTrap'
import { isUpdatePromptOpen } from '../../components/updatePromptGuard'
import type { TwoFactorPromptPayload } from './types'

export interface TwoFactorPromptDialogProps {
  open: boolean
  payload: TwoFactorPromptPayload | null
  onSubmit: (responses: string[], useSavedTotpIndex: number | null) => void
  onCancel: () => void
}

export default function TwoFactorPromptDialog({
  open,
  payload,
  onSubmit,
  onCancel,
}: TwoFactorPromptDialogProps) {
  const { t } = useTranslation()
  const titleId = useId()
  const inputIdPrefix = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const firstInputRef = useRef<HTMLInputElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const { isTop, zIndex } = useAlertDialogFocusTrap({ open: open && payload !== null, panelRef })

  const onCancelRef = useRef(onCancel)
  useEffect(() => {
    onCancelRef.current = onCancel
  }, [onCancel])

  const promptIdentity =
    open && payload !== null ? `${payload.token}|${payload.challengeId}` : 'closed'

  const [identity, setIdentity] = useState(promptIdentity)
  const [responses, setResponses] = useState<string[]>(() =>
    payload !== null ? payload.prompts.map(() => '') : [],
  )
  const [remainingSecs, setRemainingSecs] = useState<number>(payload?.timeoutSecs ?? 120)
  const [submitting, setSubmitting] = useState(false)

  if (identity !== promptIdentity) {
    setIdentity(promptIdentity)
    setResponses(payload !== null ? payload.prompts.map(() => '') : [])
    setRemainingSecs(payload?.timeoutSecs ?? 120)
    setSubmitting(false)
  }

  const submittedRef = useRef(false)
  const composingRef = useRef(false)
  const pressIdentityRef = useRef<string | null>(null)
  const keyGestureIdentityRef = useRef<string | null>(null)

  useEffect(() => {
    submittedRef.current = false
    pressIdentityRef.current = null
    composingRef.current = false
  }, [promptIdentity])

  useEffect(() => {
    if (!open || payload === null) {
      keyGestureIdentityRef.current = null
      return
    }
    const reset = (): void => {
      keyGestureIdentityRef.current = null
    }
    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.key === 'Enter' || e.key === ' ') reset()
    }
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', reset)
    return () => {
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', reset)
      keyGestureIdentityRef.current = null
    }
  }, [open, payload])

  // 倒计时（仅本地展示，不轮询后端）
  useEffect(() => {
    if (!open || payload === null) return
    const timer = window.setInterval(() => {
      setRemainingSecs((prev) => (prev > 0 ? prev - 1 : 0))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [open, payload, promptIdentity])

  // 初始焦点 + Escape 取消（让出 UpdateDialog 与上层 alertdialog）
  useEffect(() => {
    if (!open || payload === null || !isTop) return
    if (!isUpdatePromptOpen()) {
      if (firstInputRef.current !== null) {
        firstInputRef.current.focus()
      } else {
        cancelRef.current?.focus()
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.repeat) return
      if (isUpdatePromptOpen()) return
      if (submittedRef.current) return
      submittedRef.current = true
      setSubmitting(true)
      onCancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, payload, promptIdentity, isTop])

  if (!open || payload === null) return null

  const allowAction = (e: ReactMouseEvent<HTMLButtonElement>): boolean => {
    if (e.detail > 1) return false
    if (e.detail > 0) return pressIdentityRef.current === promptIdentity
    return (
      keyGestureIdentityRef.current === null || keyGestureIdentityRef.current === promptIdentity
    )
  }
  const recordPress = (): void => {
    pressIdentityRef.current = promptIdentity
  }

  const expired = remainingSecs === 0
  const controlsDisabled = submitting || expired

  const doCancel = (): void => {
    if (submittedRef.current) return
    submittedRef.current = true
    setSubmitting(true)
    onCancel()
  }

  const doSubmit = (nextResponses: string[], useSavedTotpIndex: number | null): void => {
    if (submittedRef.current || expired) return
    submittedRef.current = true
    setSubmitting(true)
    onSubmit(nextResponses, useSavedTotpIndex)
  }

  const handleFormSubmit = (e: FormEvent): void => {
    e.preventDefault()
    if (!isTop || isUpdatePromptOpen() || composingRef.current || expired) return
    doSubmit(responses, null)
  }

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (
      e.key === 'Enter' &&
      (e.nativeEvent.isComposing || e.keyCode === 229 || composingRef.current || e.repeat)
    ) {
      e.preventDefault()
      e.stopPropagation()
    }
  }

  const hasServerText = payload.name.length > 0 || payload.instructions.length > 0

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault()
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="overlay-panel confirm-dialog twofactor-dialog"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (!isTop) {
            if (e.key === 'Enter' || e.key === ' ') e.preventDefault()
            if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) e.stopPropagation()
            return
          }
          if (e.key === 'Enter' && e.repeat) {
            e.preventDefault()
            e.stopPropagation()
            return
          }
          if (e.key === 'Enter' || e.key === ' ') {
            keyGestureIdentityRef.current = promptIdentity
          }
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) e.stopPropagation()
        }}
        onKeyUp={(e) => {
          if (e.key === 'Enter' || e.key === ' ') keyGestureIdentityRef.current = null
        }}
      >
        <h2 id={titleId} className="overlay-title">
          {t('twoFactor.title')}
        </h2>

        <div className="twofactor-header-meta">
          <div className="twofactor-target">{`${payload.host}:${payload.port}`}</div>
          <div className={`twofactor-countdown${remainingSecs === 0 ? ' expired' : ''}`}>
            {remainingSecs > 0
              ? t('twoFactor.countdown', { seconds: remainingSecs })
              : t('twoFactor.countdownExpired')}
          </div>
        </div>

        {payload.autoAttemptFailed && (
          <div className="form-warning" role="note">
            {t('twoFactor.autoAttemptFailed')}
          </div>
        )}

        {hasServerText && (
          <div className="twofactor-server-text">
            {payload.name.length > 0 && (
              <div className="twofactor-server-name">{payload.name}</div>
            )}
            {payload.instructions.length > 0 && <div>{payload.instructions}</div>}
          </div>
        )}

        <form className="twofactor-prompts" onSubmit={handleFormSubmit} noValidate>
          {payload.prompts.map((item, idx) => {
            const inputId = `${inputIdPrefix}-p-${item.index}`
            const canUseSaved =
              payload.hasSavedTotp && payload.allowSavedTotpSlots.includes(item.index)
            return (
              <div key={item.index} className="twofactor-prompt-row">
                <label className="field-label" htmlFor={inputId}>
                  {item.prompt}
                </label>
                <input
                  ref={idx === 0 ? firstInputRef : undefined}
                  id={inputId}
                  className="input"
                  type={item.echo ? 'text' : 'password'}
                  autoComplete={item.kind === 'otp' ? 'one-time-code' : 'off'}
                  spellCheck={false}
                  disabled={controlsDisabled}
                  placeholder={t('twoFactor.inputPlaceholder')}
                  value={responses[idx] ?? ''}
                  onCompositionStart={() => {
                    composingRef.current = true
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false
                  }}
                  onKeyDown={handleInputKeyDown}
                  onChange={(e) => {
                    const nextVal = e.target.value
                    setResponses((prev) => prev.map((v, i) => (i === idx ? nextVal : v)))
                  }}
                />
                {canUseSaved && (
                  <button
                    type="button"
                    className="btn twofactor-saved-btn"
                    disabled={controlsDisabled}
                    onMouseDown={recordPress}
                    onClick={(e) => {
                      if (!allowAction(e)) return
                      const nextResponses = responses.map((v, i) => (i === idx ? '' : v))
                      doSubmit(nextResponses, item.index)
                    }}
                  >
                    {t('twoFactor.useSavedTotp')}
                  </button>
                )}
              </div>
            )
          })}

          <div className="overlay-actions">
            <button
              ref={cancelRef}
              type="button"
              className="btn"
              disabled={submitting}
              onMouseDown={recordPress}
              onClick={(e) => {
                if (allowAction(e)) doCancel()
              }}
            >
              {t('twoFactor.cancel')}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={controlsDisabled}
              onMouseDown={recordPress}
              onClick={(e) => {
                if (!allowAction(e)) e.preventDefault()
              }}
            >
              {submitting ? t('twoFactor.submitting') : t('twoFactor.submit')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
