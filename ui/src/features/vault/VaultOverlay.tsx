//! 凭证库口令覆盖层（全屏，应用其余部分在解锁前不渲染）：
//! - mode=create（vault 不存在）：两次输入 + 一致性确认 → vault_create；
//! - mode=unlock（vault 已存在）：单次输入，口令错误提示后重试 → vault_unlock。
//! 口令仅存于本组件表单状态；提交上行后不保留。

import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isBadPasswordError } from './vault'

export interface VaultOverlayProps {
  mode: 'create' | 'unlock'
  /** 提交（IPC 由上层执行）；拒绝时抛出后端错误文案。 */
  onSubmit: (password: string) => Promise<void>
}

export default function VaultOverlay({ mode, onSubmit }: VaultOverlayProps) {
  const { t } = useTranslation()
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const passwordRef = useRef<HTMLInputElement>(null)

  const handleSubmit = (e: React.FormEvent): void => {
    e.preventDefault()
    if (busy) return
    if (password.length === 0) {
      setError(t('vault.passwordEmpty'))
      return
    }
    if (mode === 'create' && password !== confirm) {
      setError(t('vault.confirmMismatch'))
      return
    }
    setBusy(true)
    setError(null)
    void onSubmit(password)
      .then(() => {
        // 成功后随上层切换卸载；口令状态随组件丢弃。
      })
      .catch((err: unknown) => {
        setError(isBadPasswordError(err) ? t('vault.badPassword') : String(err))
        setBusy(false)
        setPassword('')
        setConfirm('')
        passwordRef.current?.focus()
      })
  }

  const today = new Date().toLocaleDateString('zh-CN')
  return (
    <div className="vault-overlay">
      {/* 品牌区（Round 8）：等宽字标 + 副行，与文件头语法呼应。 */}
      <div className="vault-brand" aria-hidden="true">
        <span className="vault-brand-mark">TKTERMINAL</span>
        <span className="vault-brand-meta">
          {t('app.workspace')} · {today}
        </span>
      </div>
      <form
        className="vault-card"
        role="form"
        aria-label={t(mode === 'create' ? 'vault.createTitle' : 'vault.unlockTitle')}
        // 原生校验关闭：口令/确认口令的必填与一致性统一由应用内校验反馈。
        noValidate
        onSubmit={handleSubmit}
      >
        {/* 图签角标记（Round 8）：四角 8px tick 线 + 顶部标注行。 */}
        <span className="vault-tick tl" aria-hidden="true" />
        <span className="vault-tick tr" aria-hidden="true" />
        <span className="vault-tick bl" aria-hidden="true" />
        <span className="vault-tick br" aria-hidden="true" />
        <div className="vault-annot" aria-hidden="true">
          <span>{t('app.product')}</span>
          <span>{today}</span>
        </div>
        <h1 className="overlay-title">{t(mode === 'create' ? 'vault.createTitle' : 'vault.unlockTitle')}</h1>
        <p className="overlay-hint">{t(mode === 'create' ? 'vault.createHint' : 'vault.unlockHint')}</p>
        <div className="field">
          <label className="field-label" htmlFor="vault-password">
            {t('vault.password')}
          </label>
          <input
            id="vault-password"
            ref={passwordRef}
            className="input"
            type="password"
            autoComplete={mode === 'create' ? 'new-password' : 'current-password'}
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        {mode === 'create' && (
          <div className="field">
            <label className="field-label" htmlFor="vault-confirm">
              {t('vault.confirm')}
            </label>
            <input
              id="vault-confirm"
              className="input"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </div>
        )}
        {error !== null && (
          <p className="overlay-error" role="alert">
            {error}
          </p>
        )}
        <div className="overlay-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {t(mode === 'create' ? 'vault.create' : 'vault.unlock')}
          </button>
        </div>
      </form>
    </div>
  )
}
