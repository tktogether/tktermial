//! 凭证表单（覆盖层）：凭证名称 + 类型切换（口令 / 密钥）渲染对应字段；
//! 秘密以 type=password 输入不回显，仅本次保存上行（credentials_add 一次性
//! 写入加密库），列表侧永不回传。zod 校验名称与秘密必填。

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import OverlayBackdrop from '../../components/OverlayBackdrop'
import type { CredentialFormInput } from './ConnectionForm'

export type { CredentialFormInput }

export interface CredentialFormProps {
  onSave: (input: CredentialFormInput) => void | Promise<void>
  onCancel: () => void
}

type KindMode = 'password' | 'key'

const schema = z.object({
  name: z.string().trim().min(1, 'nameRequired'),
})

export default function CredentialForm({ onSave, onCancel }: CredentialFormProps) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [mode, setMode] = useState<KindMode>('password')
  const [secret, setSecret] = useState('')
  const [pem, setPem] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})

  const fieldError = (field: string): string | null => {
    const key = errors[field]
    return key === undefined ? null : t(`credentials.${key}`)
  }

  const handleSubmit = (e: React.FormEvent): void => {
    e.preventDefault()
    const parsed = schema.safeParse({ name })
    const nextErrors: Record<string, string> = parsed.success ? {} : collectErrors(parsed.error)
    if (mode === 'password' && secret.length === 0) nextErrors.secret = 'secretRequired'
    if (mode === 'key' && pem.trim().length === 0) nextErrors.pem = 'pemRequired'
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return

    const kind =
      mode === 'password'
        ? { Password: { secret } }
        : { Key: { pem, ...(passphrase.length > 0 ? { passphrase } : {}) } }
    void onSave({ name: parsed.success ? parsed.data.name : name, kind })
  }

  const labeled = (id: string, label: string, node: React.ReactNode): React.ReactNode => (
    <>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {node}
    </>
  )

  const renderField = (field: string, node: React.ReactNode): React.ReactNode => (
    <div className="field">
      {node}
      {fieldError(field) !== null && <span className="field-error">{fieldError(field)}</span>}
    </div>
  )

  return (
    // 背板经 OverlayBackdrop（polish #6）：mousedown 与 mouseup 均落在层外
    // 才关闭——框内文本选择/拖拽划出面板外不再误关。
    <OverlayBackdrop onCancel={onCancel}>
      {/* noValidate：校验统一由 zod 承载，避免原生校验拦截 submit */}
      <form
        noValidate
        className="overlay-panel"
        role="form"
        aria-label={t('credentials.title')}
        onSubmit={handleSubmit}
      >
        <h2 className="overlay-title">{t('credentials.title')}</h2>

        {renderField(
          'name',
          labeled('cred-name', t('credentials.name'), (
            <input id="cred-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
          )),
        )}

        <div className="field">
          <span className="field-label">{t('credentials.kindCol')}</span>
          <div className="radio-row" role="radiogroup" aria-label={t('credentials.kindCol')}>
            <label className="radio-item">
              <input type="radio" name="cred-kind" checked={mode === 'password'} onChange={() => setMode('password')} />
              {t('credentials.kindPassword')}
            </label>
            <label className="radio-item">
              <input type="radio" name="cred-kind" checked={mode === 'key'} onChange={() => setMode('key')} />
              {t('credentials.kindKey')}
            </label>
          </div>
        </div>

        {mode === 'password' &&
          renderField(
            'secret',
            labeled('cred-secret', t('credentials.secret'), (
              <input
                id="cred-secret"
                className="input"
                type="password"
                autoComplete="new-password"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            )),
          )}
        {mode === 'key' && (
          <>
            {renderField(
              'pem',
              labeled('cred-pem', t('credentials.pem'), (
                <textarea
                  id="cred-pem"
                  className="input"
                  rows={5}
                  value={pem}
                  onChange={(e) => setPem(e.target.value)}
                  style={{ paddingTop: 10, paddingBottom: 10, minHeight: 0, resize: 'vertical' }}
                />
              )),
            )}
            <div className="field">
              <label className="field-label" htmlFor="cred-passphrase">
                {t('credentials.passphrase')}
              </label>
              <input
                id="cred-passphrase"
                className="input"
                type="password"
                autoComplete="new-password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
              />
            </div>
          </>
        )}

        <div className="overlay-actions">
          <button type="button" className="btn" onClick={onCancel}>
            {t('credentials.cancel')}
          </button>
          <button type="submit" className="btn btn-primary">
            {t('credentials.save')}
          </button>
        </div>
      </form>
    </OverlayBackdrop>
  )
}

/** 把 zod issues 规整为 字段 → i18n key 尾段（credentials.<key>）。 */
function collectErrors(error: z.ZodError): Record<string, string> {
  const errors: Record<string, string> = {}
  for (const issue of error.issues) {
    const field = issue.path[0]
    if (typeof field === 'string' && !(field in errors)) {
      errors[field] = issue.message
    }
  }
  return errors
}
