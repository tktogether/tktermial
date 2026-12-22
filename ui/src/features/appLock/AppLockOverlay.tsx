//! M3 B4（M3b-1）本地应用锁全屏遮蔽组件。
//!
//! 关键契约：
//! - 根节点必须使用 `role="dialog" aria-modal="true"`（严禁 `role="alertdialog"`，
//!   防止阻断 `App.tsx` 的 `CloseAskDialog`，评审 I5）；
//! - `z-index: 70` 全不透明工程网格背景（仅用 `tokens.css` 变量，零 `backdrop-filter`）；
//! - 零主机名、零用户名、零页签数、零文件路径泄露；
//! - 忘记口令分流：模式 A（主口令无损重置 + 显式降级到模式 B 入口）、
//!   模式 B / `VaultSlot::Missing` / 双损坏降级（勾选 + 输入 `重置`/`RESET`）；
//! - 损坏态（`corrupt: true`）显式提示配置异常已 fail-closed 锁定且原文件保留待隔离备份；
//! - `variant="popout"`：精简态，自带不含主机名的最小化/关闭控制与「前往主窗口解锁」。

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Eye, EyeOff, Lock, Minus, X } from 'lucide-react'
import brandMark from '../../assets/brand-mark.svg'
import { closeWindow, minimizeWindow } from '../../platform/windowControls'
import {
  appLockErrorMessageKey,
  focusMainWindowForUnlock,
  isDestructiveConfirmTextValid,
  parseAppLockError,
  resetAppLockDestructive,
  resetAppLockWithVaultMaster,
  unlockAppLock,
  validatePassphraseInput,
  type AppLockStatusDto,
} from './api'
import { useAppLockStore } from './appLockStore'

export interface AppLockOverlayProps {
  variant?: 'main' | 'popout'
  /** 解锁/重置完成回调（主窗可用于刷新状态/对账；可选）。 */
  onUnlocked?: (status: AppLockStatusDto) => void
}

type OverlayView = 'unlock' | 'recoverMaster' | 'recoverDestructive'

function canUseMasterRecovery(status: AppLockStatusDto | null): boolean {
  return status !== null && status.hasVaultMaster && !status.vaultCorrupt && status.vaultState !== 'missing'
}

export default function AppLockOverlay({
  variant = 'main',
  onUnlocked,
}: AppLockOverlayProps) {
  const { t } = useTranslation()
  const titleId = useId()
  const status = useAppLockStore((s) => s.status)
  const retryAfterSecs = useAppLockStore((s) => s.retryAfterSecs)
  const applyStatus = useAppLockStore((s) => s.applyStatus)
  const applyThrottle = useAppLockStore((s) => s.applyThrottle)

  const masterRecoveryAvailable = canUseMasterRecovery(status)
  const isCorrupt = status?.corrupt === true

  const defaultView: OverlayView = isCorrupt
    ? masterRecoveryAvailable
      ? 'recoverMaster'
      : 'recoverDestructive'
    : 'unlock'

  const [view, setView] = useState<OverlayView>(defaultView)
  // —— 解锁表单状态 ——
  const [passphrase, setPassphrase] = useState('')
  const [showPass, setShowPass] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [showFallbackToDestructive, setShowFallbackToDestructive] = useState(false)
  const passInputRef = useRef<HTMLInputElement>(null)

  // —— 模式 A：主口令重置状态 ——
  const [masterPassword, setMasterPassword] = useState('')
  const [showMaster, setShowMaster] = useState(false)
  const [newPin, setNewPin] = useState('')
  const [newPinConfirm, setNewPinConfirm] = useState('')
  const [showNewPin, setShowNewPin] = useState(false)
  const masterInputRef = useRef<HTMLInputElement>(null)
  const newPinInputRef = useRef<HTMLInputElement>(null)

  // —— 模式 B：破坏性重置状态 ——
  const [resetAck, setResetAck] = useState(false)
  const [resetConfirmText, setResetConfirmText] = useState('')

  const clearTransientInputs = (): void => {
    setPassphrase('')
    setShowPass(false)
    setMasterPassword('')
    setShowMaster(false)
    setNewPin('')
    setNewPinConfirm('')
    setShowNewPin(false)
    setResetAck(false)
    setResetConfirmText('')
    setErrorText(null)
    setShowFallbackToDestructive(false)
  }

  const [prevCorrupt, setPrevCorrupt] = useState(isCorrupt)
  if (isCorrupt !== prevCorrupt) {
    setPrevCorrupt(isCorrupt)
    if (isCorrupt && view === 'unlock') {
      // I-6：corrupt 跃迁至恢复视图时同步清空暂态口令、显隐与错误文案。
      clearTransientInputs()
      setView(masterRecoveryAvailable ? 'recoverMaster' : 'recoverDestructive')
    }
  }

  const cooldownActive = retryAfterSecs > 0

  useEffect(() => {
    if (variant === 'popout') return
    if (view === 'unlock') {
      passInputRef.current?.focus()
    } else if (view === 'recoverMaster') {
      masterInputRef.current?.focus()
    }
  }, [variant, view])

  const switchView = (next: OverlayView): void => {
    if (busy) return
    clearTransientInputs()
    setView(next)
  }

  const stopOverlayKeyLeak = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    // 阻止背景页签/终端快捷键在锁定覆盖层内响应。
    if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
      event.stopPropagation()
    }
  }

  const guardImeEnter = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing && event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  const handleUnlockSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busy || cooldownActive) return
    if (passphrase.length === 0) {
      setErrorText(t('appLock.validationEmpty'))
      passInputRef.current?.focus()
      return
    }
    setBusy(true)
    setErrorText(null)
    try {
      const next = await unlockAppLock(passphrase)
      setPassphrase('')
      applyStatus(next)
      onUnlocked?.(next)
    } catch (error) {
      const parsed = parseAppLockError(error)
      if (parsed.code === 'throttled') {
        applyThrottle(parsed.retryAfterSecs ?? 15, parsed.failedAttempts)
        setErrorText(t('appLock.errThrottled', { seconds: parsed.retryAfterSecs ?? 15 }))
      } else {
        setErrorText(t(appLockErrorMessageKey(parsed.code)))
      }
      setPassphrase('')
      passInputRef.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  const handleMasterResetSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busy || cooldownActive) return
    if (masterPassword.length === 0) {
      setErrorText(t('appLock.masterRequired'))
      masterInputRef.current?.focus()
      return
    }
    let nextPinPayload: string | null = null
    if (newPin.length > 0 || newPinConfirm.length > 0) {
      const issue = validatePassphraseInput(newPin)
      if (issue !== null) {
        setErrorText(t(`appLock.validation${issue[0].toUpperCase()}${issue.slice(1)}`))
        return
      }
      if (newPin !== newPinConfirm) {
        setErrorText(t('appLock.validationMismatch'))
        return
      }
      nextPinPayload = newPin
    }
    setBusy(true)
    setErrorText(null)
    try {
      const next = await resetAppLockWithVaultMaster(masterPassword, nextPinPayload)
      clearTransientInputs()
      applyStatus(next)
      onUnlocked?.(next)
    } catch (error) {
      const parsed = parseAppLockError(error)
      if (parsed.code === 'throttled') {
        applyThrottle(parsed.retryAfterSecs ?? 15, parsed.failedAttempts)
        setErrorText(t('appLock.errThrottled', { seconds: parsed.retryAfterSecs ?? 15 }))
        setMasterPassword('')
        masterInputRef.current?.focus()
      } else if (parsed.code === 'bad_vault_master') {
        setErrorText(t(appLockErrorMessageKey(parsed.code)))
        setMasterPassword('')
        masterInputRef.current?.focus()
      } else if (parsed.code === 'vault_corrupt' || parsed.code === 'invalid_state') {
        setErrorText(t(appLockErrorMessageKey(parsed.code)))
        setShowFallbackToDestructive(true)
      } else {
        setErrorText(t(appLockErrorMessageKey(parsed.code)))
      }
    } finally {
      setBusy(false)
    }
  }

  const destructiveConfirmReady = resetAck && isDestructiveConfirmTextValid(resetConfirmText)

  const handleDestructiveResetSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault()
    if (busy || !destructiveConfirmReady) return
    setBusy(true)
    setErrorText(null)
    try {
      const next = await resetAppLockDestructive(resetConfirmText.trim())
      clearTransientInputs()
      applyStatus(next)
      onUnlocked?.(next)
    } catch (error) {
      const parsed = parseAppLockError(error)
      setErrorText(t(appLockErrorMessageKey(parsed.code)))
    } finally {
      setBusy(false)
    }
  }

  // —— 副窗精简遮蔽态（C2：零主机名 + 最小化/关闭 + 前往主窗口解锁） ——
  if (variant === 'popout') {
    return (
      <div
        className="app-lock-overlay is-popout"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="app-lock-overlay"
        onKeyDown={stopOverlayKeyLeak}
      >
        <span className="vault-drag-strip" data-tauri-drag-region aria-hidden="true" />
        <div className="vault-window-controls">
          <button
            type="button"
            className="icon-btn app-lock-win-btn"
            data-testid="app-lock-popout-minimize"
            aria-label={t('app.windowMinimize')}
            title={t('app.windowMinimize')}
            onClick={() => void minimizeWindow()}
          >
            <Minus size={16} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="icon-btn app-lock-win-btn"
            data-testid="app-lock-popout-close"
            aria-label={t('app.windowClose')}
            title={t('app.windowClose')}
            onClick={() => void closeWindow()}
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </div>

        <div className="app-lock-card is-popout">
          <div className="app-lock-icon-badge" aria-hidden="true">
            <Lock size={22} strokeWidth={1.6} />
          </div>
          <h2 id={titleId} className="app-lock-title">
            {t('appLock.popoutTitle')}
          </h2>
          <p className="app-lock-subtitle">{t('appLock.popoutHint')}</p>
          {isCorrupt && (
            <div className="app-lock-corrupt-banner" role="alert" data-testid="app-lock-corrupt-banner">
              <AlertTriangle size={16} strokeWidth={1.6} aria-hidden="true" />
              <span>{t('appLock.corruptNotice')}</span>
            </div>
          )}
          <button
            type="button"
            className="btn btn-primary app-lock-submit"
            data-testid="app-lock-focus-main"
            onClick={() => {
              void focusMainWindowForUnlock().catch(() => {})
            }}
          >
            {t('appLock.focusMain')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div
      className="app-lock-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="app-lock-overlay"
      onKeyDown={stopOverlayKeyLeak}
    >
      <span className="vault-drag-strip" data-tauri-drag-region aria-hidden="true" />
      <div className="vault-window-controls">
        <button
          type="button"
          className="icon-btn app-lock-win-btn"
          aria-label={t('vault.minimize')}
          title={t('vault.minimize')}
          onClick={() => void minimizeWindow()}
        >
          <Minus size={16} strokeWidth={1.5} />
        </button>
        <button
          type="button"
          className="icon-btn app-lock-win-btn"
          aria-label={t('vault.exit')}
          title={t('vault.exit')}
          onClick={() => void closeWindow()}
        >
          <X size={16} strokeWidth={1.5} />
        </button>
      </div>

      <div className="app-lock-brand" aria-hidden="true">
        <img
          src={brandMark}
          alt=""
          className="brand-mark brand-mark-28"
          width={28}
          height={28}
        />
        <span className="app-lock-brand-name">{t('app.product')}</span>
      </div>

      <div className="app-lock-card">
        <div className="app-lock-header">
          <div className="app-lock-icon-badge" aria-hidden="true">
            <Lock size={20} strokeWidth={1.6} />
          </div>
          <div>
            <h2 id={titleId} className="app-lock-title">
              {view === 'unlock'
                ? t('appLock.overlayTitle')
                : view === 'recoverMaster'
                  ? t('appLock.recoverMasterTitle')
                  : t('appLock.recoverDestructiveTitle')}
            </h2>
            <p className="app-lock-subtitle">
              {view === 'unlock'
                ? t('appLock.overlaySubtitle')
                : view === 'recoverMaster'
                  ? t('appLock.recoverMasterHint')
                  : t('appLock.recoverDestructiveHint')}
            </p>
          </div>
        </div>

        {isCorrupt && (
          <div className="app-lock-corrupt-banner" role="alert" data-testid="app-lock-corrupt-banner">
            <AlertTriangle size={16} strokeWidth={1.6} aria-hidden="true" />
            <span>{t('appLock.corruptNotice')}</span>
          </div>
        )}

        {cooldownActive && (
          <div
            className="app-lock-cooldown"
            role="status"
            aria-live="polite"
            data-testid="app-lock-cooldown"
          >
            {t('appLock.cooldownNotice', { seconds: retryAfterSecs })}
          </div>
        )}

        {view === 'unlock' && (
          <form className="app-lock-form" onSubmit={(e) => void handleUnlockSubmit(e)} noValidate>
            <label className="field-label" htmlFor="app-lock-passphrase-input">
              {t('appLock.passphraseLabel')}
            </label>
            <div className="app-lock-input-row">
              <input
                ref={passInputRef}
                id="app-lock-passphrase-input"
                data-testid="app-lock-passphrase-input"
                type={showPass ? 'text' : 'password'}
                className="input app-lock-input"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                onKeyDown={guardImeEnter}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                aria-invalid={errorText !== null}
                placeholder={t('appLock.passphrasePlaceholder')}
              />
              <button
                type="button"
                className="icon-btn app-lock-vis-btn"
                data-testid="app-lock-toggle-visibility"
                aria-label={showPass ? t('appLock.hidePassphrase') : t('appLock.showPassphrase')}
                title={showPass ? t('appLock.hidePassphrase') : t('appLock.showPassphrase')}
                aria-pressed={showPass}
                onClick={() => {
                  setShowPass((prev) => !prev)
                  passInputRef.current?.focus()
                }}
              >
                {showPass ? <EyeOff size={16} strokeWidth={1.5} /> : <Eye size={16} strokeWidth={1.5} />}
              </button>
            </div>

            {errorText !== null && (
              <p className="app-lock-error" role="alert" data-testid="app-lock-error">
                {errorText}
              </p>
            )}

            <button
              type="submit"
              className="btn btn-primary app-lock-submit"
              data-testid="app-lock-unlock-submit"
              disabled={busy || cooldownActive}
            >
              {busy ? t('appLock.verifying') : t('appLock.unlockAction')}
            </button>

            <div className="app-lock-footer-links">
              <button
                type="button"
                className="app-lock-link-btn"
                data-testid="app-lock-forgot-btn"
                disabled={busy}
                onClick={() =>
                  switchView(masterRecoveryAvailable ? 'recoverMaster' : 'recoverDestructive')
                }
              >
                {t('appLock.forgotAction')}
              </button>
            </div>
          </form>
        )}

        {view === 'recoverMaster' && (
          <form
            className="app-lock-form"
            onSubmit={(e) => void handleMasterResetSubmit(e)}
            noValidate
          >
            <label className="field-label" htmlFor="app-lock-master-input">
              {t('appLock.masterLabel')}
            </label>
            <div className="app-lock-input-row">
              <input
                ref={masterInputRef}
                id="app-lock-master-input"
                data-testid="app-lock-master-input"
                type={showMaster ? 'text' : 'password'}
                className="input app-lock-input"
                value={masterPassword}
                onChange={(e) => setMasterPassword(e.target.value)}
                onKeyDown={guardImeEnter}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                placeholder={t('appLock.masterPlaceholder')}
              />
              <button
                type="button"
                className="icon-btn app-lock-vis-btn"
                aria-label={showMaster ? t('appLock.hidePassphrase') : t('appLock.showPassphrase')}
                aria-pressed={showMaster}
                onClick={() => {
                  setShowMaster((prev) => !prev)
                  masterInputRef.current?.focus()
                }}
              >
                {showMaster ? <EyeOff size={16} strokeWidth={1.5} /> : <Eye size={16} strokeWidth={1.5} />}
              </button>
            </div>

            <label className="field-label" htmlFor="app-lock-new-pin-input">
              {t('appLock.newPinOptionalLabel')}
            </label>
            <div className="app-lock-input-row">
              <input
                ref={newPinInputRef}
                id="app-lock-new-pin-input"
                data-testid="app-lock-new-pin-input"
                type={showNewPin ? 'text' : 'password'}
                className="input app-lock-input"
                value={newPin}
                onChange={(e) => setNewPin(e.target.value)}
                onKeyDown={guardImeEnter}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                placeholder={t('appLock.newPinOptionalPlaceholder')}
              />
              <button
                type="button"
                className="icon-btn app-lock-vis-btn"
                data-testid="app-lock-toggle-new-pin-visibility"
                aria-label={showNewPin ? t('appLock.hidePassphrase') : t('appLock.showPassphrase')}
                aria-pressed={showNewPin}
                onClick={() => {
                  setShowNewPin((prev) => !prev)
                  newPinInputRef.current?.focus()
                }}
              >
                {showNewPin ? <EyeOff size={16} strokeWidth={1.5} /> : <Eye size={16} strokeWidth={1.5} />}
              </button>
            </div>

            {(newPin.length > 0 || newPinConfirm.length > 0) && (
              <>
                <label className="field-label" htmlFor="app-lock-new-pin-confirm">
                  {t('appLock.confirmPassphraseLabel')}
                </label>
                <input
                  id="app-lock-new-pin-confirm"
                  data-testid="app-lock-new-pin-confirm"
                  type={showNewPin ? 'text' : 'password'}
                  className="input app-lock-input"
                  value={newPinConfirm}
                  onChange={(e) => setNewPinConfirm(e.target.value)}
                  onKeyDown={guardImeEnter}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  placeholder={t('appLock.confirmPassphrasePlaceholder')}
                />
              </>
            )}

            {errorText !== null && (
              <p className="app-lock-error" role="alert" data-testid="app-lock-error">
                {errorText}
              </p>
            )}

            <button
              type="submit"
              className="btn btn-primary app-lock-submit"
              data-testid="app-lock-master-submit"
              disabled={busy || cooldownActive}
            >
              {busy ? t('appLock.verifying') : t('appLock.recoverMasterSubmit')}
            </button>

            <div className="app-lock-footer-links">
              {!isCorrupt && (
                <button
                  type="button"
                  className="app-lock-link-btn"
                  disabled={busy}
                  onClick={() => switchView('unlock')}
                >
                  {t('appLock.backToUnlock')}
                </button>
              )}
              <button
                type="button"
                className={`app-lock-link-btn${showFallbackToDestructive ? ' is-danger' : ''}`}
                data-testid="app-lock-fallback-destructive"
                disabled={busy}
                onClick={() => switchView('recoverDestructive')}
              >
                {t('appLock.fallbackToDestructive')}
              </button>
            </div>
          </form>
        )}

        {view === 'recoverDestructive' && (
          <form
            className="app-lock-form"
            onSubmit={(e) => void handleDestructiveResetSubmit(e)}
            noValidate
          >
            <div className="app-lock-danger-box">
              <p className="app-lock-danger-title">{t('appLock.destructiveImpactTitle')}</p>
              <ul className="app-lock-danger-list">
                <li>{t('appLock.destructiveImpactSessions')}</li>
                <li>{t('appLock.destructiveImpactVault')}</li>
                <li>{t('appLock.destructiveImpactKeepData')}</li>
              </ul>
              <p className="app-lock-danger-note">
                {status?.vaultState === 'missing'
                  ? t('appLock.destructiveAfterMissing')
                  : t('appLock.destructiveAfterMachine')}
              </p>
            </div>

            <label className="checkbox-item app-lock-ack-row">
              <input
                type="checkbox"
                data-testid="app-lock-reset-ack"
                checked={resetAck}
                onChange={(e) => setResetAck(e.target.checked)}
                disabled={busy}
              />
              <span>{t('appLock.destructiveAck')}</span>
            </label>

            <label className="field-label" htmlFor="app-lock-reset-confirm">
              {t('appLock.destructiveConfirmLabel')}
            </label>
            <input
              id="app-lock-reset-confirm"
              data-testid="app-lock-reset-confirm"
              type="text"
              className="input app-lock-input"
              value={resetConfirmText}
              onChange={(e) => setResetConfirmText(e.target.value)}
              onKeyDown={guardImeEnter}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              placeholder={t('appLock.destructiveConfirmPlaceholder')}
            />

            {errorText !== null && (
              <p className="app-lock-error" role="alert" data-testid="app-lock-error">
                {errorText}
              </p>
            )}

            <button
              type="submit"
              className="btn btn-danger app-lock-submit"
              data-testid="app-lock-destructive-submit"
              disabled={busy || !destructiveConfirmReady}
            >
              {busy ? t('appLock.resetting') : t('appLock.destructiveSubmit')}
            </button>

            <div className="app-lock-footer-links">
              {!isCorrupt && (
                <button
                  type="button"
                  className="app-lock-link-btn"
                  disabled={busy}
                  onClick={() => switchView('unlock')}
                >
                  {t('appLock.backToUnlock')}
                </button>
              )}
              {masterRecoveryAvailable && (
                <button
                  type="button"
                  className="app-lock-link-btn"
                  disabled={busy}
                  onClick={() => switchView('recoverMaster')}
                >
                  {t('appLock.backToMasterRecovery')}
                </button>
              )}
            </div>
          </form>
        )}
      </div>
    </div>
  )
}
