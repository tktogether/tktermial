//! 书签表单（覆盖层，design-spec §9 台账表单走覆盖层）：zod 必填校验
//! （host/username/name）+ 认证方式切换（不使用凭证 / 已有凭证 / 口令 / 密钥）
//! 渲染对应字段。秘密仅本次保存上行；凭证创建与书签落库由上层（App）经
//! store 命令完成。

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import { z } from 'zod'
import OverlayBackdrop from '../../components/OverlayBackdrop'
import type { Bookmark, CredentialInputKind, CredentialSummary, Group } from './store'

/** connection_test 观测到的主机指纹状态（与后端 ConnectionTestHostKey 对应）。 */
interface ConnectionTestHostKey {
  state: 'matched' | 'unrecorded' | 'changed'
  stored?: string
  presented?: string
}

/** connection_test 返回载荷（与后端 ConnectionTestResult 对应）。 */
interface ConnectionTestResult {
  ok: boolean
  elapsed_ms: number
  error: string | null
  hostKey?: ConnectionTestHostKey
}

/** 表单上行载荷：认证段由 App 层展开为凭证创建 + 书签 upsert。 */
export type BookmarkAuthInput =
  | { type: 'none' }
  | { type: 'existing'; credentialId: string }
  | { type: 'password'; secret: string }
  | { type: 'key'; pem: string; passphrase?: string }

export interface BookmarkFormInput {
  id: string
  name: string
  host: string
  port: number
  username: string
  groupId: string | null
  auth: BookmarkAuthInput
}

/** 凭证表单上行载荷（CredentialForm 消费；kind 与 credentials_add 载荷一致）。 */
export interface CredentialFormInput {
  name: string
  kind: CredentialInputKind
}

export interface ConnectionFormProps {
  /** null = 新建；否则编辑回填。 */
  bookmark: Bookmark | null
  groups: Group[]
  credentials: CredentialSummary[]
  /** 新建时的初始分组（目录内新建传入）。 */
  initialGroupId?: string | null
  onSave: (input: BookmarkFormInput) => void | Promise<void>
  onCancel: () => void
}

type AuthMode = 'none' | 'existing' | 'password' | 'key'

/** 必填与数值校验；message 即 i18n key 尾段（form.<key>）。 */
const schema = z.object({
  name: z.string().trim().min(1, 'nameRequired'),
  host: z.string().trim().min(1, 'hostRequired'),
  port: z.coerce.number().int('portInvalid').min(1, 'portInvalid').max(65535, 'portInvalid'),
  username: z.string().trim().min(1, 'usernameRequired'),
})

/** 把 zod issues 规整为 字段 → i18n key。 */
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

export default function ConnectionForm({
  bookmark,
  groups,
  credentials,
  initialGroupId = null,
  onSave,
  onCancel,
}: ConnectionFormProps) {
  const { t } = useTranslation()
  const hasCredentials = credentials.length > 0
  const [name, setName] = useState(bookmark?.name ?? '')
  const [host, setHost] = useState(bookmark?.host ?? '')
  const [port, setPort] = useState(String(bookmark?.port ?? 22))
  const [username, setUsername] = useState(bookmark?.username ?? '')
  const [groupId, setGroupId] = useState(bookmark?.group_id ?? initialGroupId ?? '')
  const [authMode, setAuthMode] = useState<AuthMode>(bookmark?.credential_id != null ? 'existing' : 'none')
  const [credentialId, setCredentialId] = useState(bookmark?.credential_id ?? (hasCredentials ? credentials[0].id : ''))
  const [secret, setSecret] = useState('')
  const [pem, setPem] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})
  // 测试连接（Round 4/S0）：表单当前输入一次性上行，不落库；内联结果行按
  // 主机指纹观测状态（matched/unrecorded/changed）与无凭证探测渲染。
  const [testState, setTestState] = useState<{
    status: 'idle' | 'running' | 'ok' | 'fail'
    message?: string
    elapsedMs?: number
    hostKey?: ConnectionTestHostKey
    noAuth?: boolean
  }>({ status: 'idle' })

  /** 表单当前认证材料 → connection_test 载荷（serde tag=type，camelCase 变体名）。 */
  const authPayload = (): Record<string, unknown> => {
    if (authMode === 'password') return { type: 'password', secret }
    if (authMode === 'key')
      return passphrase.length > 0 ? { type: 'key', pem, passphrase } : { type: 'key', pem }
    if (authMode === 'existing') return { type: 'credential', id: credentialId }
    return { type: 'none' }
  }

  const runConnectionTest = (): void => {
    setTestState({ status: 'running' })
    // 探测态随本次请求固化（结果返回前切换认证方式不应改变结果语义）。
    const noAuth = authMode === 'none'
    void invoke<ConnectionTestResult>('connection_test', {
      host,
      port: Number(port),
      username,
      auth: authPayload(),
    })
      .then((result) => {
        if (result.ok) {
          setTestState({ status: 'ok', elapsedMs: result.elapsed_ms, hostKey: result.hostKey, noAuth })
        } else {
          setTestState({
            status: 'fail',
            message: result.error ?? 'unknown error',
            hostKey: result.hostKey,
          })
        }
      })
      .catch((error: unknown) => {
        setTestState({
          status: 'fail',
          message: typeof error === 'string' ? error : error instanceof Error ? error.message : String(error),
        })
      })
  }

  const fieldError = (field: string): string | null => {
    const key = errors[field]
    return key === undefined ? null : t(`form.${key}`)
  }

  const handleSubmit = (e: React.FormEvent): void => {
    e.preventDefault()
    const parsed = schema.safeParse({ name, host, port, username })
    const nextErrors: Record<string, string> = parsed.success ? {} : collectErrors(parsed.error)
    if (authMode === 'password' && secret.length === 0) nextErrors.secret = 'passwordRequired'
    if (authMode === 'key' && pem.trim().length === 0) nextErrors.pem = 'keyPemRequired'
    if (authMode === 'existing' && credentialId.length === 0) nextErrors.credential = 'credentialRequired'
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return

    const auth: BookmarkAuthInput =
      authMode === 'none'
        ? { type: 'none' }
        : authMode === 'existing'
          ? { type: 'existing', credentialId }
          : authMode === 'password'
            ? { type: 'password', secret }
            : { type: 'key', pem, ...(passphrase.length > 0 ? { passphrase } : {}) }
    void onSave({
      id: bookmark?.id ?? crypto.randomUUID(),
      name: parsed.success ? parsed.data.name : name,
      host: parsed.success ? parsed.data.host : host,
      port: parsed.success ? parsed.data.port : Number(port),
      username: parsed.success ? parsed.data.username : username,
      groupId: groupId === '' ? null : groupId,
      auth,
    })
  }

  const renderField = (field: string, node: React.ReactNode): React.ReactNode => (
    <div className="field">
      {node}
      {fieldError(field) !== null && <span className="field-error">{fieldError(field)}</span>}
    </div>
  )

  const labeled = (id: string, label: string, node: React.ReactNode): React.ReactNode => (
    <>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {node}
    </>
  )

  return (
    // 背板经 OverlayBackdrop（polish #6）：mousedown 与 mouseup 均落在层外
    // 才关闭——框内全选/文本选择拖拽划出面板外不再误关。
    <OverlayBackdrop onCancel={onCancel}>
      {/* noValidate：校验统一由 zod 承载（min/max 仅作输入辅助），避免原生校验拦截 submit */}
      <form noValidate className="overlay-panel" role="form" aria-label={t(bookmark === null ? 'form.newTitle' : 'form.editTitle')} onSubmit={handleSubmit}>
        <h2 className="overlay-title">{t(bookmark === null ? 'form.newTitle' : 'form.editTitle')}</h2>

        {renderField(
          'name',
          labeled('form-name', t('form.name'), (
            <input id="form-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
          )),
        )}
        {renderField(
          'host',
          labeled('form-host', t('form.host'), (
            <input id="form-host" className="input" value={host} onChange={(e) => setHost(e.target.value)} />
          )),
        )}
        {renderField(
          'port',
          labeled('form-port', t('form.port'), (
            <input id="form-port" className="input" type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
          )),
        )}
        {renderField(
          'username',
          labeled('form-username', t('form.username'), (
            <input id="form-username" className="input" value={username} onChange={(e) => setUsername(e.target.value)} />
          )),
        )}
        <div className="field">
          <label className="field-label" htmlFor="form-group">
            {t('form.group')}
          </label>
          <select id="form-group" className="input" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
            <option value="">{t('form.groupNone')}</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <span className="field-label">{t('form.auth')}</span>
          <div className="radio-row" role="radiogroup" aria-label={t('form.auth')}>
            <label className="radio-item">
              <input
                type="radio"
                name="auth-mode"
                checked={authMode === 'none'}
                onChange={() => setAuthMode('none')}
              />
              {t('form.authNone')}
            </label>
            {hasCredentials && (
              <label className="radio-item">
                <input
                  type="radio"
                  name="auth-mode"
                  checked={authMode === 'existing'}
                  onChange={() => setAuthMode('existing')}
                />
                {t('form.authExisting')}
              </label>
            )}
            <label className="radio-item">
              <input
                type="radio"
                name="auth-mode"
                checked={authMode === 'password'}
                onChange={() => setAuthMode('password')}
              />
              {t('form.authPassword')}
            </label>
            <label className="radio-item">
              <input
                type="radio"
                name="auth-mode"
                checked={authMode === 'key'}
                onChange={() => setAuthMode('key')}
              />
              {t('form.authKey')}
            </label>
          </div>
        </div>

        {authMode === 'existing' &&
          renderField(
            'credential',
            labeled('form-credential', t('form.credential'), (
              <select id="form-credential" className="input" value={credentialId} onChange={(e) => setCredentialId(e.target.value)}>
                {credentials.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            )),
          )}
        {authMode === 'password' &&
          renderField(
            'secret',
            labeled('form-secret', t('form.loginPassword'), (
              <input
                id="form-secret"
                className="input"
                type="password"
                autoComplete="new-password"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            )),
          )}
        {authMode === 'key' && (
          <>
            {renderField(
              'pem',
              labeled('form-pem', t('form.keyPem'), (
                <textarea
                  id="form-pem"
                  className="input"
                  rows={5}
                  value={pem}
                  onChange={(e) => setPem(e.target.value)}
                  style={{ paddingTop: 10, paddingBottom: 10, minHeight: 0, resize: 'vertical' }}
                />
              )),
            )}
            <div className="field">
              <label className="field-label" htmlFor="form-passphrase">
                {t('form.keyPassphrase')}
              </label>
              <input
                id="form-passphrase"
                className="input"
                type="password"
                autoComplete="new-password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
              />
            </div>
          </>
        )}

        {/* 测试连接（Round 4）：内联结果行——成功绿"已接通 · N.Ns"、失败红
         * 原因原文；测试中按钮禁用显示"测试中…"。材料来自当前输入。 */}
        {testState.status !== 'idle' && (
          <div
            className={`test-result${testState.status === 'ok' ? ' ok' : testState.status === 'fail' ? ' fail' : ''}`}
            role="status"
          >
            {testState.status === 'running' && t('form.testing')}
            {testState.status === 'ok' &&
              (testState.noAuth
                ? t('form.testProbeOk')
                : testState.hostKey?.state === 'unrecorded'
                  ? t('form.testOkUnrecorded', { seconds: ((testState.elapsedMs ?? 0) / 1000).toFixed(1) })
                  : t('form.testOk', { seconds: ((testState.elapsedMs ?? 0) / 1000).toFixed(1) }))}
            {testState.status === 'fail' && (
              <span className="reason" title={testState.message}>
                {t('form.testFailPrefix')} {testState.message}
              </span>
            )}
            {testState.status === 'fail' && testState.hostKey?.state === 'changed' && (
              <span className="hostkey-note">
                {t('form.testHostKeyChanged', {
                  stored: testState.hostKey.stored ?? '—',
                  presented: testState.hostKey.presented ?? '—',
                })}
              </span>
            )}
          </div>
        )}

        <div className="overlay-actions">
          <button
            type="button"
            className="btn test-spacer"
            disabled={testState.status === 'running'}
            onClick={runConnectionTest}
          >
            {testState.status === 'running' ? t('form.testing') : t('form.testConnection')}
          </button>
          <button type="button" className="btn" onClick={onCancel}>
            {t('form.cancel')}
          </button>
          <button type="submit" className="btn btn-primary">
            {t('form.save')}
          </button>
        </div>
      </form>
    </OverlayBackdrop>
  )
}
