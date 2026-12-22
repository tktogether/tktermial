//! 凭证表单（覆盖层）：名称 + 类型切换（口令 / 密钥）渲染对应字段。
//!
//! - 新建：秘密必填，仅本次保存上行（credentials_add 一次性写入加密库），
//!   列表侧永不回传。
//! - 编辑（S1）：名称预填；同类型秘密留空 = 保留（`kind` 缺省）；类型切换
//!   必须新材料；密钥凭证 `has_passphrase` 时提供“清除密钥口令”；共享凭证
//!   （N>1）显示影响范围警告（危险操作的整体确认留待 S2/S6）。

import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import ConfirmDialog from '../../components/ConfirmDialog'
import OverlayBackdrop from '../../components/OverlayBackdrop'
import { useFormKeyboard } from './useFormKeyboard'
import type { CredentialSummary } from './store'
import type { CredentialFormInput } from './ConnectionForm'
import TotpEditorSection from '../totp/TotpEditorSection'
import { totpErrorMessageKey, validateTotpInput } from '../totp/api'
import type { TotpInput } from '../totp/types'

export type { CredentialFormInput }

export interface CredentialFormProps {
  /** null/缺省 = 新建；否则编辑回填。 */
  credential?: CredentialSummary | null
  /** 该凭证被多少台主机引用（共享警告用；缺省 0/1 不警告）。 */
  usageCount?: number
  onSave: (input: CredentialFormInput) => void | Promise<void>
  onCancel: () => void
}

type KindMode = 'password' | 'key'

const schema = z.object({
  name: z.string().trim().min(1, 'nameRequired'),
})

function describeError(error: unknown): string {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
}

export default function CredentialForm({
  credential = null,
  usageCount = 0,
  onSave,
  onCancel,
}: CredentialFormProps) {
  const { t } = useTranslation()
  const editing = credential !== null
  const [name, setName] = useState(credential?.name ?? '')
  const [mode, setMode] = useState<KindMode>(credential?.kind ?? 'password')
  const [secret, setSecret] = useState('')
  const [pem, setPem] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [clearPassphrase, setClearPassphrase] = useState(false)
  const [totpInput, setTotpInput] = useState<TotpInput>({ mode: 'keep' })
  const [totpError, setTotpError] = useState<string | null>(null)
  const [totpExpandRequestId, setTotpExpandRequestId] = useState(0)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  // 共享凭证（N>1）整体更新前必须经 danger 确认；确认前暂存已校验载荷。
  const [pendingSharedSave, setPendingSharedSave] = useState<CredentialFormInput | null>(null)
  // S7（评审轮次 1）：窗口级 Esc（保存中/共享确认未决不关闭、不外传）+
  // 单行 Enter 提交 + 卸载恢复打开前焦点。
  const { formRef, onKeyDown: handleFormKeyDown } = useFormKeyboard({
    savingRef,
    blocked: () => pendingSharedSave !== null,
    onCancel,
  })

  /** 同类型编辑时秘密留空=保留；类型切换或新建必须新材料。 */
  const sameKind = editing && credential.kind === mode
  const requiresSecret = mode === 'password' && !sameKind
  const requiresPem = mode === 'key' && !sameKind
  const canClearPassphrase =
    editing && credential.kind === 'key' && mode === 'key' && credential.has_passphrase === true

  const fieldError = (field: string): string | null => {
    const key = errors[field]
    return key === undefined ? null : t(`credentials.${key}`)
  }

  /** 执行实际保存（共享确认通过后复用）；防重入与错误行集中在此。 */
  const performSave = async (payload: CredentialFormInput): Promise<void> => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      await onSave(payload)
    } catch (error) {
      const msg = describeError(error)
      if (totpErrorMessageKey(msg) !== 'totp.errGeneric') {
        setTotpExpandRequestId((prev) => prev + 1)
      }
      setSaveError(msg)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (savingRef.current || pendingSharedSave !== null) return
    const parsed = schema.safeParse({ name })
    const nextErrors: Record<string, string> = parsed.success ? {} : collectErrors(parsed.error)
    if (requiresSecret && secret.length === 0) nextErrors.secret = 'secretRequired'
    if (requiresPem && pem.trim().length === 0) nextErrors.pem = 'pemRequired'
    const nextTotpErrKey = validateTotpInput(totpInput)
    setTotpError(nextTotpErrKey === null ? null : t(nextTotpErrKey))
    if (nextTotpErrKey !== null) {
      setTotpExpandRequestId((prev) => prev + 1)
    }
    setErrors(nextErrors)
    setSaveError(null)
    if (Object.keys(nextErrors).length > 0 || nextTotpErrKey !== null) return

    let kind: CredentialFormInput['kind']
    if (mode === 'password') {
      kind = secret.length > 0 ? { Password: { secret } } : undefined
    } else if (pem.trim().length > 0) {
      kind = {
        Key: {
          pem,
          ...(passphrase.length > 0 ? { passphrase } : {}),
        },
      }
    } else if (passphrase.length > 0) {
      // 空/空白 PEM = 保留原私钥；仅更新密钥口令。
      kind = { Key: { pem: '', passphrase } }
    }
    if (!editing && kind === undefined) {
      // 表单校验已保证新建必填；此处兜底避免空材料上行。
      return
    }

    const payload: CredentialFormInput = {
      name: parsed.success ? parsed.data.name : name,
      kind,
      ...(editing
        ? {
            credentialId: credential.id,
            clearKeyPassphrase: canClearPassphrase && clearPassphrase,
          }
        : {}),
      ...(totpInput.mode !== 'keep' ? { totp: totpInput } : {}),
    }

    // 共享凭证（N>1）：整体更新影响全部主机且旧材料不可回退，先走 danger 确认。
    if (editing && usageCount > 1) {
      setPendingSharedSave(payload)
      return
    }
    await performSave(payload)
  }

  const confirmSharedSave = (): void => {
    const payload = pendingSharedSave
    setPendingSharedSave(null)
    if (payload !== null) void performSave(payload)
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
    <>
      {/* 背板经 OverlayBackdrop（polish #6）：mousedown 与 mouseup 均落在层外
       * 才关闭——框内文本选择/拖拽划出面板外不再误关。 */}
      <OverlayBackdrop onCancel={onCancel}>
      {/* noValidate：校验统一由 zod 承载，避免原生校验拦截 submit */}
      <form
        ref={formRef}
        noValidate
        className="overlay-panel"
        role="form"
        aria-label={t(editing ? 'credentials.editTitle' : 'credentials.newTitle')}
        onSubmit={handleSubmit}
        onKeyDown={handleFormKeyDown}
      >
        <h2 className="overlay-title">
          {t(editing ? 'credentials.editTitle' : 'credentials.newTitle')}
        </h2>

        {renderField(
          'name',
          labeled('cred-name', t('credentials.name'), (
            <input id="cred-name" className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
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

        {editing && usageCount > 1 && (
          <div className="form-warning">
            {t('credentials.sharedWarning', { count: usageCount })}
          </div>
        )}

        {mode === 'password' &&
          renderField(
            'secret',
            labeled('cred-secret', t('credentials.secret'), (
              <input
                id="cred-secret"
                className="input"
                type="password"
                autoComplete="new-password"
                placeholder={editing && !requiresSecret ? t('credentials.secretKeepPlaceholder') : undefined}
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
                  placeholder={editing && !requiresPem ? t('credentials.secretKeepPlaceholder') : undefined}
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
                placeholder={editing && !requiresPem ? t('credentials.secretKeepPlaceholder') : undefined}
                disabled={canClearPassphrase && clearPassphrase}
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
              />
              {canClearPassphrase && (
                <span className="form-note">{t('credentials.passphraseSet')}</span>
              )}
            </div>
            {canClearPassphrase && (
              <label className="checkbox-item">
                <input
                  type="checkbox"
                  checked={clearPassphrase}
                  onChange={(e) => setClearPassphrase(e.target.checked)}
                />
                {t('credentials.clearPassphrase')}
              </label>
            )}
          </>
        )}

        {editing && !sameKind && (
          <div className="form-note">{t('credentials.typeSwitchNote')}</div>
        )}
        <div className="form-note">
          {t(editing ? 'credentials.editSecretNote' : 'credentials.secretVaultNote')}
        </div>

        <TotpEditorSection
          value={totpInput}
          onChange={(next) => {
            setTotpInput(next)
            if (totpError !== null) {
              const errKey = validateTotpInput(next)
              setTotpError(errKey === null ? null : t(errKey))
            }
          }}
          credential={credential}
          error={totpError}
          expandRequestId={totpExpandRequestId}
        />

        {saveError !== null && (() => {
          const totpErrKey = totpErrorMessageKey(saveError)
          const isTotpErr = totpErrKey !== 'totp.errGeneric'
          return (
            <div className="form-error" role="alert">
              {isTotpErr ? t(totpErrKey) : t('credentials.saveFailed', { reason: saveError })}
            </div>
          )
        })()}

        <div className="overlay-actions">
          <button type="button" className="btn" onClick={onCancel}>
            {t('credentials.cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? t('credentials.saving') : t('credentials.save')}
          </button>
        </div>
      </form>
      </OverlayBackdrop>
      {/* 共享凭证整体更新：danger 确认（受影响主机数在正文，初始焦点=取消）。 */}
      <ConfirmDialog
        open={pendingSharedSave !== null}
        title={t('credentials.sharedConfirmTitle')}
        message={
          editing
            ? t('credentials.sharedConfirmMessage', {
                name: credential.name,
                count: usageCount,
              })
            : ''
        }
        danger
        confirmLabel={t('credentials.sharedConfirmAction', { count: usageCount })}
        onConfirm={confirmSharedSave}
        onCancel={() => setPendingSharedSave(null)}
      />
    </>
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
