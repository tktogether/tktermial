//! M3 B4（M3b-1）设置页「应用锁」分区（独立组件，嵌入 `SettingsDialog`）。
//!
//! 覆盖：
//! - `status === null` 尚未水合时显示简洁加载态，严禁误显「未启用」表单（评审 I-4）；
//! - 未启用态：创建锁屏口令（二次确认，6..=128，拒控制字符/全空白，诚实说明原始字符校验）、
//!   空闲超时（0/5/15/30/60 分钟）、启动时锁定、锁定时同时锁定凭证库与断开会话（默认 false）；
//! - 已启用态：立即锁定、调整策略（仅在策略标量变化且未脏编辑时同步草稿，放宽含
//!   `lock_vault_on_lock: true -> false` 需验旧；收紧即时生效）、改密（验旧）、
//!   关闭应用锁（验旧 + 内联确认，无 `window.confirm`）；
//! - 切换/关闭子表单及 `policyNeedsPassphrase` 归零时立即清空全部临时口令（评审 I-4）；
//! - `policyPass` / `disableCurrent` / `changeCurrent` / `enablePass` 均提供一致的 `44×44` 显隐按钮（M-3）。

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Eye, EyeOff, Lock } from 'lucide-react'
import {
  ALLOWED_IDLE_TIMEOUTS,
  APP_LOCK_DEFAULT_IDLE_TIMEOUT_MINUTES,
  appLockErrorMessageKey,
  changeAppLockPassphrase,
  disableAppLock,
  enableAppLock,
  lockApp,
  parseAppLockError,
  settingsChangeRequiresPassphrase,
  updateAppLockSettings,
  validatePassphraseInput,
} from './api'
import { useAppLockStore } from './appLockStore'

function validationKey(issue: NonNullable<ReturnType<typeof validatePassphraseInput>>): string {
  switch (issue) {
    case 'empty':
      return 'appLock.validationEmpty'
    case 'tooShort':
      return 'appLock.validationTooShort'
    case 'tooLong':
      return 'appLock.validationTooLong'
    case 'controlChar':
      return 'appLock.validationControlChar'
    case 'blank':
      return 'appLock.validationBlank'
  }
}

export default function AppLockSettingsSection() {
  const { t } = useTranslation()
  const titleId = 'settings-section-app-lock-title'
  const idSeed = useId()

  const status = useAppLockStore((s) => s.status)
  const retryAfterSecs = useAppLockStore((s) => s.retryAfterSecs)
  const applyStatus = useAppLockStore((s) => s.applyStatus)
  const applyThrottle = useAppLockStore((s) => s.applyThrottle)
  const refreshStatus = useAppLockStore((s) => s.refreshStatus)

  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)

  // —— 启用表单 ——
  const [enablePass, setEnablePass] = useState('')
  const [enableConfirm, setEnableConfirm] = useState('')
  const [showEnablePass, setShowEnablePass] = useState(false)
  const [enableTimeout, setEnableTimeout] = useState<number>(APP_LOCK_DEFAULT_IDLE_TIMEOUT_MINUTES)
  const [enableLockOnStartup, setEnableLockOnStartup] = useState(true)
  const [enableLockVault, setEnableLockVault] = useState(false)

  // —— 策略调整表单（按标量值 + dirty 同步，绝不因新对象引用静默丢弃用户草稿，I-4） ——
  const [draftTimeout, setDraftTimeout] = useState<number>(
    status?.idleTimeoutMinutes ?? APP_LOCK_DEFAULT_IDLE_TIMEOUT_MINUTES,
  )
  const [draftLockOnStartup, setDraftLockOnStartup] = useState<boolean>(
    status?.lockOnStartup ?? true,
  )
  const [draftLockVault, setDraftLockVault] = useState<boolean>(
    status?.lockVaultOnLock ?? false,
  )
  const [policyDirty, setPolicyDirty] = useState(false)
  const [policyPass, setPolicyPass] = useState('')
  const [showPolicyPass, setShowPolicyPass] = useState(false)
  const policyPassRef = useRef<HTMLInputElement>(null)

  const serverPolicyKey =
    status !== null && status.enabled
      ? `${status.idleTimeoutMinutes}:${status.lockOnStartup ? 1 : 0}:${status.lockVaultOnLock ? 1 : 0}`
      : 'none'
  const [lastServerPolicyKey, setLastServerPolicyKey] = useState(serverPolicyKey)
  if (serverPolicyKey !== lastServerPolicyKey) {
    setLastServerPolicyKey(serverPolicyKey)
    if (status !== null && status.enabled && !policyDirty) {
      setDraftTimeout(status.idleTimeoutMinutes)
      setDraftLockOnStartup(status.lockOnStartup)
      setDraftLockVault(status.lockVaultOnLock)
    } else if (status === null || !status.enabled) {
      setPolicyDirty(false)
      setPolicyPass('')
      setShowPolicyPass(false)
    }
  }

  // —— 改密表单 ——
  const [changeOpen, setChangeOpen] = useState(false)
  const [changeCurrent, setChangeCurrent] = useState('')
  const [changeNext, setChangeNext] = useState('')
  const [changeConfirm, setChangeConfirm] = useState('')
  const [showChangePass, setShowChangePass] = useState(false)
  const changeCurrentRef = useRef<HTMLInputElement>(null)

  // —— 关闭应用锁内联确认 ——
  const [disableOpen, setDisableOpen] = useState(false)
  const [disableCurrent, setDisableCurrent] = useState('')
  const [showDisablePass, setShowDisablePass] = useState(false)
  const disableCurrentRef = useRef<HTMLInputElement>(null)

  const clearChangePassphrases = (): void => {
    setChangeCurrent('')
    setChangeNext('')
    setChangeConfirm('')
    setShowChangePass(false)
  }

  const clearDisablePassphrases = (): void => {
    setDisableCurrent('')
    setShowDisablePass(false)
  }

  const clearPolicyPassphrase = (): void => {
    setPolicyPass('')
    setShowPolicyPass(false)
  }

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  const cooldownActive = retryAfterSecs > 0
  const enabled = status?.enabled === true
  const corrupt = status?.corrupt === true

  const policyChanged =
    status !== null &&
    enabled &&
    (draftTimeout !== status.idleTimeoutMinutes ||
      draftLockOnStartup !== status.lockOnStartup ||
      draftLockVault !== status.lockVaultOnLock)

  const policyNeedsPassphrase =
    status !== null &&
    enabled &&
    settingsChangeRequiresPassphrase(
      {
        idleTimeoutMinutes: status.idleTimeoutMinutes,
        lockOnStartup: status.lockOnStartup,
        lockVaultOnLock: status.lockVaultOnLock,
      },
      {
        idleTimeoutMinutes: draftTimeout,
        lockOnStartup: draftLockOnStartup,
        lockVaultOnLock: draftLockVault,
      },
    )

  // I-4：policyNeedsPassphrase 从 true 归零为 false 时立即清空已键入的校验口令。
  const [prevNeedsPass, setPrevNeedsPass] = useState(policyNeedsPassphrase)
  if (policyNeedsPassphrase !== prevNeedsPass) {
    setPrevNeedsPass(policyNeedsPassphrase)
    if (!policyNeedsPassphrase) {
      setPolicyPass('')
      setShowPolicyPass(false)
    }
  }

  const handleAuthError = (
    error: unknown,
    clearInput?: () => void,
    refocus?: () => void,
  ): void => {
    const parsed = parseAppLockError(error)
    if (parsed.code === 'throttled') {
      const secs = parsed.retryAfterSecs ?? 15
      applyThrottle(secs, parsed.failedAttempts)
      setErrorText(t('appLock.errThrottled', { seconds: secs }))
      clearInput?.()
      refocus?.()
      return
    }
    setErrorText(t(appLockErrorMessageKey(parsed.code)))
    if (parsed.code === 'bad_passphrase') {
      clearInput?.()
      refocus?.()
    }
  }

  const handleEnableSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busy) return
    setNotice(null)
    setErrorText(null)
    const issue = validatePassphraseInput(enablePass)
    if (issue !== null) {
      setErrorText(t(validationKey(issue)))
      return
    }
    if (enablePass !== enableConfirm) {
      setErrorText(t('appLock.validationMismatch'))
      return
    }
    setBusy(true)
    try {
      const next = await enableAppLock({
        passphrase: enablePass,
        idleTimeoutMinutes: enableTimeout,
        lockOnStartup: enableLockOnStartup,
        lockVaultOnLock: enableLockVault,
      })
      setEnablePass('')
      setEnableConfirm('')
      setShowEnablePass(false)
      setPolicyDirty(false)
      setDraftTimeout(next.idleTimeoutMinutes)
      setDraftLockOnStartup(next.lockOnStartup)
      setDraftLockVault(next.lockVaultOnLock)
      applyStatus(next)
      setNotice(t('appLock.settingsEnabledSuccess'))
    } catch (error) {
      handleAuthError(error)
    } finally {
      setBusy(false)
    }
  }

  const handleLockNow = async (): Promise<void> => {
    if (busy || !enabled) return
    setBusy(true)
    setNotice(null)
    setErrorText(null)
    try {
      const next = await lockApp()
      clearChangePassphrases()
      clearDisablePassphrases()
      clearPolicyPassphrase()
      applyStatus(next)
    } catch (error) {
      handleAuthError(error)
    } finally {
      setBusy(false)
    }
  }

  const handlePolicySubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busy || !policyChanged || (policyNeedsPassphrase && cooldownActive)) return
    setNotice(null)
    setErrorText(null)
    if (policyNeedsPassphrase && policyPass.length === 0) {
      setErrorText(t('appLock.currentPassphraseRequired'))
      policyPassRef.current?.focus()
      return
    }
    setBusy(true)
    try {
      const next = await updateAppLockSettings({
        idleTimeoutMinutes: draftTimeout,
        lockOnStartup: draftLockOnStartup,
        lockVaultOnLock: draftLockVault,
        ...(policyNeedsPassphrase ? { currentPassphrase: policyPass } : {}),
      })
      clearPolicyPassphrase()
      setPolicyDirty(false)
      setDraftTimeout(next.idleTimeoutMinutes)
      setDraftLockOnStartup(next.lockOnStartup)
      setDraftLockVault(next.lockVaultOnLock)
      applyStatus(next)
      setNotice(t('appLock.settingsSaved'))
    } catch (error) {
      handleAuthError(
        error,
        () => clearPolicyPassphrase(),
        () => policyPassRef.current?.focus(),
      )
    } finally {
      setBusy(false)
    }
  }

  const handleChangePassphraseSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault()
    if (busy || cooldownActive) return
    setNotice(null)
    setErrorText(null)
    if (changeCurrent.length === 0) {
      setErrorText(t('appLock.currentPassphraseRequired'))
      changeCurrentRef.current?.focus()
      return
    }
    const issue = validatePassphraseInput(changeNext)
    if (issue !== null) {
      setErrorText(t(validationKey(issue)))
      return
    }
    if (changeNext !== changeConfirm) {
      setErrorText(t('appLock.validationMismatch'))
      return
    }
    setBusy(true)
    try {
      const next = await changeAppLockPassphrase(changeCurrent, changeNext)
      clearChangePassphrases()
      setChangeOpen(false)
      applyStatus(next)
      setNotice(t('appLock.settingsPassphraseChanged'))
    } catch (error) {
      handleAuthError(
        error,
        () => setChangeCurrent(''),
        () => changeCurrentRef.current?.focus(),
      )
    } finally {
      setBusy(false)
    }
  }

  const handleDisableSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busy || cooldownActive) return
    setNotice(null)
    setErrorText(null)
    if (disableCurrent.length === 0) {
      setErrorText(t('appLock.currentPassphraseRequired'))
      disableCurrentRef.current?.focus()
      return
    }
    setBusy(true)
    try {
      const next = await disableAppLock(disableCurrent)
      clearDisablePassphrases()
      clearChangePassphrases()
      clearPolicyPassphrase()
      setDisableOpen(false)
      setChangeOpen(false)
      setPolicyDirty(false)
      applyStatus(next)
      setNotice(t('appLock.settingsDisabledSuccess'))
    } catch (error) {
      handleAuthError(
        error,
        () => setDisableCurrent(''),
        () => disableCurrentRef.current?.focus(),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className="settings-section"
      data-testid="settings-section-app-lock"
      aria-labelledby={titleId}
    >
      <div className="settings-section-head">
        <h3 className="settings-section-title" id={titleId}>
          {t('appLock.settingsTitle')}
        </h3>
        <span className="settings-section-effect" aria-live="polite">
          {status === null
            ? t('vault.loading')
            : enabled
              ? t('appLock.settingsStateEnabled')
              : t('appLock.settingsStateDisabled')}
        </span>
      </div>

      <p className="settings-description">{t('appLock.settingsScopeNote')}</p>

      {status === null && (
        <p
          className="settings-description"
          role="status"
          aria-live="polite"
          data-testid="settings-app-lock-loading"
        >
          {t('vault.loading')}
        </p>
      )}

      {status !== null && cooldownActive && (
        <div
          className="app-lock-cooldown"
          role="status"
          aria-live="polite"
          data-testid="settings-app-lock-cooldown"
        >
          {t('appLock.cooldownNotice', { seconds: retryAfterSecs })}
        </div>
      )}

      {status !== null && corrupt && (
        <p className="settings-field-error" role="alert" data-testid="settings-app-lock-corrupt">
          {t('appLock.corruptNotice')}
        </p>
      )}

      {status !== null && !enabled && (
        <form
          className="app-lock-settings-form"
          data-testid="settings-app-lock-enable-form"
          onSubmit={(e) => void handleEnableSubmit(e)}
          noValidate
        >
          <p className="settings-description">{t('appLock.settingsPassphraseRuleNote')}</p>

          <div className="app-lock-settings-field">
            <label className="field-label" htmlFor={`${idSeed}-enable-pass`}>
              {t('appLock.newPassphraseLabel')}
            </label>
            <div className="app-lock-input-row">
              <input
                id={`${idSeed}-enable-pass`}
                data-testid="settings-app-lock-enable-pass"
                type={showEnablePass ? 'text' : 'password'}
                className="input app-lock-input"
                value={enablePass}
                onChange={(e) => setEnablePass(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                placeholder={t('appLock.passphrasePlaceholder')}
              />
              <button
                type="button"
                className="icon-btn app-lock-vis-btn"
                aria-label={
                  showEnablePass ? t('appLock.hidePassphrase') : t('appLock.showPassphrase')
                }
                aria-pressed={showEnablePass}
                onClick={() => setShowEnablePass((v) => !v)}
              >
                {showEnablePass ? (
                  <EyeOff size={16} strokeWidth={1.5} />
                ) : (
                  <Eye size={16} strokeWidth={1.5} />
                )}
              </button>
            </div>
          </div>

          <div className="app-lock-settings-field">
            <label className="field-label" htmlFor={`${idSeed}-enable-confirm`}>
              {t('appLock.confirmPassphraseLabel')}
            </label>
            <input
              id={`${idSeed}-enable-confirm`}
              data-testid="settings-app-lock-enable-confirm"
              type={showEnablePass ? 'text' : 'password'}
              className="input app-lock-input"
              value={enableConfirm}
              onChange={(e) => setEnableConfirm(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              placeholder={t('appLock.confirmPassphrasePlaceholder')}
            />
          </div>

          <div className="settings-row">
            <div className="settings-row-text">
              <label className="settings-label" htmlFor={`${idSeed}-enable-timeout`}>
                {t('appLock.idleTimeoutLabel')}
              </label>
              <p className="settings-description">{t('appLock.idleTimeoutHint')}</p>
            </div>
            <select
              id={`${idSeed}-enable-timeout`}
              data-testid="settings-app-lock-enable-timeout"
              className="input app-lock-select"
              value={enableTimeout}
              onChange={(e) => setEnableTimeout(Number(e.target.value))}
              disabled={busy}
            >
              {ALLOWED_IDLE_TIMEOUTS.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes === 0
                    ? t('appLock.idleTimeoutOff')
                    : t('appLock.idleTimeoutMinutes', { count: minutes })}
                </option>
              ))}
            </select>
          </div>

          <label className="checkbox-item app-lock-checkbox-row">
            <input
              type="checkbox"
              data-testid="settings-app-lock-enable-startup"
              checked={enableLockOnStartup}
              onChange={(e) => setEnableLockOnStartup(e.target.checked)}
              disabled={busy}
            />
            <span>{t('appLock.lockOnStartupLabel')}</span>
          </label>

          <label className="checkbox-item app-lock-checkbox-row">
            <input
              type="checkbox"
              data-testid="settings-app-lock-enable-vault"
              checked={enableLockVault}
              onChange={(e) => setEnableLockVault(e.target.checked)}
              disabled={busy}
            />
            <span>{t('appLock.lockVaultOnLockLabel')}</span>
          </label>
          <p className="settings-description">{t('appLock.lockVaultOnLockHint')}</p>

          <div>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="settings-app-lock-enable-submit"
              disabled={busy}
            >
              {busy ? t('appLock.saving') : t('appLock.enableAction')}
            </button>
          </div>
        </form>
      )}

      {status !== null && enabled && (
        <div className="app-lock-settings-enabled">
          <div className="settings-row">
            <div className="settings-row-text">
              <span className="settings-label">{t('appLock.lockNowLabel')}</span>
              <p className="settings-description">{t('appLock.lockNowHint')}</p>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="settings-app-lock-lock-now"
              disabled={busy}
              onClick={() => void handleLockNow()}
            >
              <Lock size={14} strokeWidth={1.5} aria-hidden="true" />
              {t('appLock.lockNowAction')}
            </button>
          </div>

          <form
            className="app-lock-settings-form"
            data-testid="settings-app-lock-policy-form"
            onSubmit={(e) => void handlePolicySubmit(e)}
            noValidate
          >
            <div className="settings-row">
              <div className="settings-row-text">
                <label className="settings-label" htmlFor={`${idSeed}-policy-timeout`}>
                  {t('appLock.idleTimeoutLabel')}
                </label>
                <p className="settings-description">{t('appLock.idleTimeoutHint')}</p>
              </div>
              <select
                id={`${idSeed}-policy-timeout`}
                data-testid="settings-app-lock-timeout"
                className="input app-lock-select"
                value={draftTimeout}
                onChange={(e) => {
                  setPolicyDirty(true)
                  setDraftTimeout(Number(e.target.value))
                }}
                disabled={busy}
              >
                {ALLOWED_IDLE_TIMEOUTS.map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {minutes === 0
                      ? t('appLock.idleTimeoutOff')
                      : t('appLock.idleTimeoutMinutes', { count: minutes })}
                  </option>
                ))}
              </select>
            </div>

            <label className="checkbox-item app-lock-checkbox-row">
              <input
                type="checkbox"
                data-testid="settings-app-lock-startup"
                checked={draftLockOnStartup}
                onChange={(e) => {
                  setPolicyDirty(true)
                  setDraftLockOnStartup(e.target.checked)
                }}
                disabled={busy}
              />
              <span>{t('appLock.lockOnStartupLabel')}</span>
            </label>

            <label className="checkbox-item app-lock-checkbox-row">
              <input
                type="checkbox"
                data-testid="settings-app-lock-vault"
                checked={draftLockVault}
                onChange={(e) => {
                  setPolicyDirty(true)
                  setDraftLockVault(e.target.checked)
                }}
                disabled={busy}
              />
              <span>{t('appLock.lockVaultOnLockLabel')}</span>
            </label>
            <p className="settings-description">{t('appLock.lockVaultOnLockHint')}</p>
            {draftLockVault && !status.lockVaultOnLock && (
              <p className="app-lock-warning-note">{t('appLock.lockVaultEnableWarning')}</p>
            )}

            {policyNeedsPassphrase && (
              <div
                className="app-lock-settings-field"
                data-testid="settings-app-lock-policy-pass-block"
              >
                <label className="field-label" htmlFor={`${idSeed}-policy-pass`}>
                  {t('appLock.relaxVerifyLabel')}
                </label>
                <p className="settings-description">{t('appLock.relaxVerifyHint')}</p>
                <div className="app-lock-input-row">
                  <input
                    ref={policyPassRef}
                    id={`${idSeed}-policy-pass`}
                    data-testid="settings-app-lock-policy-pass"
                    type={showPolicyPass ? 'text' : 'password'}
                    className="input app-lock-input"
                    value={policyPass}
                    onChange={(e) => setPolicyPass(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    placeholder={t('appLock.currentPassphrasePlaceholder')}
                  />
                  <button
                    type="button"
                    className="icon-btn app-lock-vis-btn"
                    data-testid="settings-app-lock-policy-pass-toggle"
                    aria-label={
                      showPolicyPass ? t('appLock.hidePassphrase') : t('appLock.showPassphrase')
                    }
                    aria-pressed={showPolicyPass}
                    onClick={() => {
                      setShowPolicyPass((v) => !v)
                      policyPassRef.current?.focus()
                    }}
                  >
                    {showPolicyPass ? (
                      <EyeOff size={16} strokeWidth={1.5} />
                    ) : (
                      <Eye size={16} strokeWidth={1.5} />
                    )}
                  </button>
                </div>
              </div>
            )}

            <div>
              <button
                type="submit"
                className="btn"
                data-testid="settings-app-lock-policy-save"
                disabled={busy || !policyChanged || (policyNeedsPassphrase && cooldownActive)}
              >
                {busy ? t('appLock.saving') : t('appLock.savePolicyAction')}
              </button>
            </div>
          </form>

          <div className="app-lock-settings-actions">
            <button
              type="button"
              className="btn"
              data-testid="settings-app-lock-change-toggle"
              disabled={busy}
              onClick={() => {
                setErrorText(null)
                setNotice(null)
                clearDisablePassphrases()
                setDisableOpen(false)
                setChangeOpen((v) => {
                  if (v) clearChangePassphrases()
                  return !v
                })
              }}
            >
              {t('appLock.changePassphraseAction')}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              data-testid="settings-app-lock-disable-toggle"
              disabled={busy}
              onClick={() => {
                setErrorText(null)
                setNotice(null)
                clearChangePassphrases()
                setChangeOpen(false)
                setDisableOpen((v) => {
                  if (v) clearDisablePassphrases()
                  return !v
                })
              }}
            >
              {t('appLock.disableAction')}
            </button>
          </div>

          {changeOpen && (
            <form
              className="app-lock-settings-subform"
              data-testid="settings-app-lock-change-form"
              onSubmit={(e) => void handleChangePassphraseSubmit(e)}
              noValidate
            >
              <div className="app-lock-settings-field">
                <label className="field-label" htmlFor={`${idSeed}-change-current`}>
                  {t('appLock.currentPassphraseLabel')}
                </label>
                <div className="app-lock-input-row">
                  <input
                    ref={changeCurrentRef}
                    id={`${idSeed}-change-current`}
                    data-testid="settings-app-lock-change-current"
                    type={showChangePass ? 'text' : 'password'}
                    className="input app-lock-input"
                    value={changeCurrent}
                    onChange={(e) => setChangeCurrent(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="icon-btn app-lock-vis-btn"
                    aria-label={
                      showChangePass ? t('appLock.hidePassphrase') : t('appLock.showPassphrase')
                    }
                    aria-pressed={showChangePass}
                    onClick={() => {
                      setShowChangePass((v) => !v)
                      changeCurrentRef.current?.focus()
                    }}
                  >
                    {showChangePass ? (
                      <EyeOff size={16} strokeWidth={1.5} />
                    ) : (
                      <Eye size={16} strokeWidth={1.5} />
                    )}
                  </button>
                </div>
              </div>
              <div className="app-lock-settings-field">
                <label className="field-label" htmlFor={`${idSeed}-change-next`}>
                  {t('appLock.newPassphraseLabel')}
                </label>
                <input
                  id={`${idSeed}-change-next`}
                  data-testid="settings-app-lock-change-next"
                  type={showChangePass ? 'text' : 'password'}
                  className="input app-lock-input"
                  value={changeNext}
                  onChange={(e) => setChangeNext(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
              </div>
              <div className="app-lock-settings-field">
                <label className="field-label" htmlFor={`${idSeed}-change-confirm`}>
                  {t('appLock.confirmPassphraseLabel')}
                </label>
                <input
                  id={`${idSeed}-change-confirm`}
                  data-testid="settings-app-lock-change-confirm"
                  type={showChangePass ? 'text' : 'password'}
                  className="input app-lock-input"
                  value={changeConfirm}
                  onChange={(e) => setChangeConfirm(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
              </div>
              <div className="app-lock-settings-actions">
                <button
                  type="submit"
                  className="btn btn-primary"
                  data-testid="settings-app-lock-change-submit"
                  disabled={busy || cooldownActive}
                >
                  {busy ? t('appLock.saving') : t('appLock.changePassphraseSubmit')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    clearChangePassphrases()
                    setChangeOpen(false)
                  }}
                >
                  {t('appLock.cancelAction')}
                </button>
              </div>
            </form>
          )}

          {disableOpen && (
            <form
              className="app-lock-settings-subform is-danger"
              data-testid="settings-app-lock-disable-form"
              onSubmit={(e) => void handleDisableSubmit(e)}
              noValidate
            >
              <p className="settings-description">{t('appLock.disableConfirmHint')}</p>
              <div className="app-lock-settings-field">
                <label className="field-label" htmlFor={`${idSeed}-disable-current`}>
                  {t('appLock.currentPassphraseLabel')}
                </label>
                <div className="app-lock-input-row">
                  <input
                    ref={disableCurrentRef}
                    id={`${idSeed}-disable-current`}
                    data-testid="settings-app-lock-disable-current"
                    type={showDisablePass ? 'text' : 'password'}
                    className="input app-lock-input"
                    value={disableCurrent}
                    onChange={(e) => setDisableCurrent(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="icon-btn app-lock-vis-btn"
                    data-testid="settings-app-lock-disable-pass-toggle"
                    aria-label={
                      showDisablePass ? t('appLock.hidePassphrase') : t('appLock.showPassphrase')
                    }
                    aria-pressed={showDisablePass}
                    onClick={() => {
                      setShowDisablePass((v) => !v)
                      disableCurrentRef.current?.focus()
                    }}
                  >
                    {showDisablePass ? (
                      <EyeOff size={16} strokeWidth={1.5} />
                    ) : (
                      <Eye size={16} strokeWidth={1.5} />
                    )}
                  </button>
                </div>
              </div>
              <div className="app-lock-settings-actions">
                <button
                  type="submit"
                  className="btn btn-danger"
                  data-testid="settings-app-lock-disable-submit"
                  disabled={busy || cooldownActive}
                >
                  {busy ? t('appLock.saving') : t('appLock.disableConfirmSubmit')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    clearDisablePassphrases()
                    setDisableOpen(false)
                  }}
                >
                  {t('appLock.cancelAction')}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {errorText !== null && (
        <p
          className="settings-field-error"
          role="alert"
          data-testid="settings-app-lock-error"
        >
          {errorText}
        </p>
      )}
      {notice !== null && (
        <p
          className="settings-action-status"
          role="status"
          aria-live="polite"
          data-testid="settings-app-lock-notice"
        >
          {notice}
        </p>
      )}
    </section>
  )
}
