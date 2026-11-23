//! 书签表单（覆盖层，design-spec §9 台账表单走覆盖层）：zod 必填校验
//! （host/username/name）+ 认证四选（暂不配置 / 选择已有 / 口令认证 / 密钥认证
//! = 显式保存到凭证库）。凭证库是长期秘密唯一真相：新建/更新材料都在此显式
//! 命名，秘密仅本次保存上行；书签只保存 credential_id。
//!
//! - 新建书签 id 在打开表单时生成一次（不在提交内生成）；
//! - 编辑已绑定凭证（N=1）显示当前绑定，可“更新凭证材料”（留空保留）；
//! - 共享凭证（N>1）显示影响范围警告，默认“另存为新凭证并仅绑定本主机”
//!   （危险的整体更新路径留待 S2/S6 的确认流程）。

import { useCallback, useMemo, useRef, useState } from 'react'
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

/** 表单上行载荷：认证段由 App 层展开为凭证创建/更新 + 书签 upsert。 */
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
  /** auth=password/key 时存储的凭证名称（显式命名，非空）。 */
  credentialName?: string
  /** 更新目标凭证 id；null = 为当前主机新建凭证（共享凭证默认另存）。 */
  targetCredentialId?: string | null
  /** 仅密钥凭证更新：清除既有密钥口令。 */
  clearKeyPassphrase?: boolean
}

/** 凭证表单上行载荷（CredentialForm 消费；kind 缺省=保留原秘密）。 */
export interface CredentialFormInput {
  name: string
  kind?: CredentialInputKind
  /** 编辑既有凭证时非空；新建时缺省。 */
  credentialId?: string
  clearKeyPassphrase?: boolean
}

export interface ConnectionFormProps {
  /** null = 新建；否则编辑回填。 */
  bookmark: Bookmark | null
  groups: Group[]
  credentials: CredentialSummary[]
  /** 凭证引用计数（id → 主机台数；共享凭证判定与“N 台主机”展示用）。 */
  credentialUsage?: Record<string, number>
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

function describeError(error: unknown): string {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
}

/** 单行文本类输入（Enter = 提交表单）；textarea 不在其列，保持换行。 */
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number'])

function isTextInput(element: EventTarget | null): element is HTMLInputElement {
  return element instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(element.type)
}

export default function ConnectionForm({
  bookmark,
  groups,
  credentials,
  credentialUsage = {},
  initialGroupId = null,
  onSave,
  onCancel,
}: ConnectionFormProps) {
  const { t } = useTranslation()
  const hasCredentials = credentials.length > 0
  // 打开表单时生成一次新书签 id；提交路径不再生成（防重复提交产生两本书签）。
  const [bookmarkId] = useState(() => bookmark?.id ?? crypto.randomUUID())
  const [name, setName] = useState(bookmark?.name ?? '')
  const [host, setHost] = useState(bookmark?.host ?? '')
  const [port, setPort] = useState(String(bookmark?.port ?? 22))
  const [username, setUsername] = useState(bookmark?.username ?? '')
  const [groupId, setGroupId] = useState(bookmark?.group_id ?? initialGroupId ?? '')

  const boundCredential = useMemo(
    () => credentials.find((c) => c.id === bookmark?.credential_id) ?? null,
    [bookmark?.credential_id, credentials],
  )
  const dangling = bookmark?.credential_id != null && boundCredential === null
  const boundUsage = boundCredential === null ? 0 : (credentialUsage[boundCredential.id] ?? 1)

  const [authMode, setAuthMode] = useState<AuthMode>(
    bookmark?.credential_id != null && boundCredential !== null ? 'existing' : 'none',
  )
  const [credentialId, setCredentialId] = useState(() => {
    const boundId = bookmark?.credential_id
    if (boundId != null && credentials.some((c) => c.id === boundId)) return boundId
    return hasCredentials ? credentials[0].id : ''
  })
  // 材料区的更新目标：null = 新建（共享凭证默认另存），字符串 = credentials_update。
  const [targetCredentialId, setTargetCredentialId] = useState<string | null>(null)
  const [credentialName, setCredentialName] = useState('')
  const [secret, setSecret] = useState('')
  const [pem, setPem] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [clearPassphrase, setClearPassphrase] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  // 测试连接（Round 4/S0）：表单当前输入一次性上行，不落库；内联结果行按
  // 主机指纹观测状态（matched/unrecorded/changed）与无凭证探测渲染。
  const [testState, setTestState] = useState<{
    status: 'idle' | 'running' | 'ok' | 'fail'
    message?: string
    elapsedMs?: number
    hostKey?: ConnectionTestHostKey
    noAuth?: boolean
  }>({ status: 'idle' })

  /** 材料区“保留既有秘密”判定（目标=当前绑定且类型未切换）。 */
  const targetIsBound = targetCredentialId !== null && boundCredential?.id === targetCredentialId
  const requiresNewSecret =
    authMode === 'password' && !(targetIsBound && boundCredential?.kind === 'password')
  const requiresNewPem =
    authMode === 'key' && !(targetIsBound && boundCredential?.kind === 'key')
  const canClearPassphrase =
    authMode === 'key' && targetIsBound && boundCredential?.kind === 'key' &&
    boundCredential.has_passphrase === true

  /** 新建凭证的默认名称：<主机名> 凭证（名称优先，其次地址）。 */
  const suggestedCredentialName = useCallback((): string => {
    const label = name.trim() || host.trim()
    return label === '' ? '' : `${label} ${t('credentials.autoSuffix')}`
  }, [host, name, t])

  const beginMaterial = useCallback(
    (mode: 'password' | 'key', targetId: string | null): void => {
      setAuthMode(mode)
      setTargetCredentialId(targetId)
      setCredentialName(
        targetId !== null
          ? credentials.find((c) => c.id === targetId)?.name ?? ''
          : suggestedCredentialName(),
      )
      setSecret('')
      setPem('')
      setPassphrase('')
      setClearPassphrase(false)
      setSaveError(null)
      setErrors({})
    },
    [credentials, suggestedCredentialName],
  )

  const handleAuthModeChange = (mode: AuthMode): void => {
    setSaveError(null)
    if (mode === 'none' || mode === 'existing') {
      setAuthMode(mode)
      setTargetCredentialId(null)
      setClearPassphrase(false)
      return
    }
    // 编辑态选择口令/密钥：N=1 默认更新既有材料；共享/未绑定 = 新建。
    const target =
      boundCredential !== null && boundUsage <= 1 ? boundCredential.id : null
    beginMaterial(mode, target)
  }

  /** 表单当前认证材料 → connection_test 载荷（serde tag=type，camelCase 变体名）。 */
  const authPayload = (): Record<string, unknown> => {
    if (authMode === 'password') {
      // “留空保留”编辑语义：测试用已绑定凭证 id（秘密不出后端）。
      if (secret.length === 0 && targetIsBound) {
        return { type: 'credential', id: targetCredentialId }
      }
      return { type: 'password', secret }
    }
    if (authMode === 'key') {
      // 与保存路径同一口径：空白 PEM 视为“留空保留”，测试用已绑定凭证 id。
      if (pem.trim().length === 0 && targetIsBound) {
        return { type: 'credential', id: targetCredentialId }
      }
      return passphrase.length > 0 ? { type: 'key', pem, passphrase } : { type: 'key', pem }
    }
    if (authMode === 'existing') return { type: 'credential', id: credentialId }
    return { type: 'none' }
  }

  const runConnectionTest = (): void => {
    if (savingRef.current || testState.status === 'running') return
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
          message: describeError(error),
        })
      })
  }

  const fieldError = (field: string): string | null => {
    const key = errors[field]
    return key === undefined ? null : t(`form.${key}`)
  }

  /** 表单层键盘（S7）：Esc 关闭当前层；单行输入 Enter 走既有提交路径。 */
  const handleFormKeyDown = (e: React.KeyboardEvent<HTMLFormElement>): void => {
    if (e.key === 'Escape') {
      // 顶层确认/指纹对话框打开时 Esc 归对话框（本层不拦截、不关闭）。
      if (document.querySelector('[role="alertdialog"]') !== null) return
      // 保存中 Esc 不关闭、不提交，也不外传给全局键位。
      if (savingRef.current) {
        e.stopPropagation()
        return
      }
      if (e.repeat) return
      e.preventDefault()
      e.stopPropagation()
      onCancel()
      return
    }
    if (
      e.key === 'Enter' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.nativeEvent.isComposing &&
      isTextInput(e.target)
    ) {
      // 显式提交（部分环境不派发隐式提交）；textarea 保持默认换行。
      e.preventDefault()
      e.currentTarget.requestSubmit()
    }
  }

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    // 防重入：state 更新前的双击也由 ref 拦截。
    if (savingRef.current || testState.status === 'running') return
    const parsed = schema.safeParse({ name, host, port, username })
    const nextErrors: Record<string, string> = parsed.success ? {} : collectErrors(parsed.error)
    if (authMode === 'existing') {
      if (credentialId.length === 0) {
        nextErrors.credential = 'credentialRequired'
      } else if (!credentials.some((credential) => credential.id === credentialId)) {
        // R1 C2：表单打开期间凭证被删除（运行期悬空）——提交必须重新选择，
        // 不得沿用旧 id。
        nextErrors.credential = 'credentialDeleted'
      }
    }
    if (authMode === 'password' || authMode === 'key') {
      if (credentialName.trim().length === 0) nextErrors.credentialName = 'credentialNameRequired'
    }
    if (requiresNewSecret && secret.length === 0) {
      nextErrors.secret = 'passwordRequired'
    }
    if (requiresNewPem && pem.trim().length === 0) {
      nextErrors.pem = 'keyPemRequired'
    }
    setErrors(nextErrors)
    setSaveError(null)
    if (Object.keys(nextErrors).length > 0) return

    const auth: BookmarkAuthInput =
      authMode === 'none'
        ? { type: 'none' }
        : authMode === 'existing'
          ? { type: 'existing', credentialId }
          : authMode === 'password'
            ? { type: 'password', secret }
            : { type: 'key', pem, ...(passphrase.length > 0 ? { passphrase } : {}) }

    const payload: BookmarkFormInput = {
      id: bookmarkId,
      name: parsed.success ? parsed.data.name : name,
      host: parsed.success ? parsed.data.host : host,
      port: parsed.success ? parsed.data.port : Number(port),
      username: parsed.success ? parsed.data.username : username,
      groupId: groupId === '' ? null : groupId,
      auth,
      ...(authMode === 'password' || authMode === 'key'
        ? {
            credentialName: credentialName.trim(),
            targetCredentialId,
            ...(authMode === 'key' && canClearPassphrase && clearPassphrase
              ? { clearKeyPassphrase: true }
              : {}),
          }
        : {}),
    }

    savingRef.current = true
    setSaving(true)
    try {
      await onSave(payload)
    } catch (error) {
      setSaveError(describeError(error))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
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

  const kindLabel = (kind: 'password' | 'key'): string =>
    t(kind === 'password' ? 'credentials.kindPassword' : 'credentials.kindKey')

  const materialOpen = authMode === 'password' || authMode === 'key'

  return (
    // 背板经 OverlayBackdrop（polish #6）：mousedown 与 mouseup 均落在层外
    // 才关闭——框内全选/文本选择拖拽划出面板外不再误关。
    <OverlayBackdrop onCancel={onCancel}>
      {/* noValidate：校验统一由 zod 承载（min/max 仅作输入辅助），避免原生校验拦截 submit */}
      <form noValidate className="overlay-panel" role="form" aria-label={t(bookmark === null ? 'form.newTitle' : 'form.editTitle')} onSubmit={handleSubmit} onKeyDown={handleFormKeyDown}>
        <h2 className="overlay-title">{t(bookmark === null ? 'form.newTitle' : 'form.editTitle')}</h2>

        {renderField(
          'name',
          labeled('form-name', t('form.name'), (
            <input id="form-name" className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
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
                onChange={() => handleAuthModeChange('none')}
              />
              {t('form.authNone')}
            </label>
            {hasCredentials && (
              <label className="radio-item">
                <input
                  type="radio"
                  name="auth-mode"
                  checked={authMode === 'existing'}
                  onChange={() => handleAuthModeChange('existing')}
                />
                {t('form.authExisting')}
              </label>
            )}
            <label className="radio-item">
              <input
                type="radio"
                name="auth-mode"
                checked={authMode === 'password'}
                onChange={() => handleAuthModeChange('password')}
              />
              {t('form.authPassword')}
            </label>
            <label className="radio-item">
              <input
                type="radio"
                name="auth-mode"
                checked={authMode === 'key'}
                onChange={() => handleAuthModeChange('key')}
              />
              {t('form.authKey')}
            </label>
          </div>
          {dangling && <span className="field-error">{t('form.credentialDeleted')}</span>}
        </div>

        {boundCredential !== null && (
          <div className="cred-bound">
            <div className="cred-bound-line">
              {t('form.currentCredential', {
                name: boundCredential.name,
                kind: kindLabel(boundCredential.kind),
                count: boundUsage,
              })}
            </div>
            {boundUsage > 1 && (
              <div className="form-warning">
                {t('form.sharedWarning', { count: boundUsage })}
              </div>
            )}
            <div className="inline-actions">
              <button
                type="button"
                className="btn"
                onClick={() => handleAuthModeChange('existing')}
              >
                {t('form.changeCredential')}
              </button>
              {boundUsage > 1 ? (
                // 共享凭证默认安全路径：另存新凭证并只改本主机绑定；整体更新
                // （影响 N 台）的危险确认留待 S2/S6。
                <button
                  type="button"
                  className="btn"
                  onClick={() => beginMaterial(boundCredential.kind, null)}
                >
                  {t('form.saveAsNew')}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn"
                  onClick={() => beginMaterial(boundCredential.kind, boundCredential.id)}
                >
                  {t('form.updateMaterial')}
                </button>
              )}
            </div>
          </div>
        )}

        {authMode === 'existing' &&
          renderField(
            'credential',
            labeled('form-credential', t('form.credential'), (
              <select id="form-credential" className="input" value={credentialId} onChange={(e) => setCredentialId(e.target.value)}>
                {credentials.map((c) => (
                  <option key={c.id} value={c.id}>
                    {t('form.credentialOption', {
                      name: c.name,
                      kind: kindLabel(c.kind),
                      count: credentialUsage[c.id] ?? 0,
                    })}
                  </option>
                ))}
              </select>
            )),
          )}

        {materialOpen && (
          <>
            {renderField(
              'credentialName',
              labeled('form-credential-name', t('form.credentialName'), (
                <input
                  id="form-credential-name"
                  className="input"
                  value={credentialName}
                  onChange={(e) => setCredentialName(e.target.value)}
                />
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
                    placeholder={!requiresNewSecret ? t('form.secretKeepPlaceholder') : undefined}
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
                      placeholder={!requiresNewPem ? t('form.secretKeepPlaceholder') : undefined}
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
                    placeholder={!requiresNewPem ? t('form.secretKeepPlaceholder') : undefined}
                    disabled={canClearPassphrase && clearPassphrase}
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                  />
                  {canClearPassphrase && boundCredential?.has_passphrase === true && (
                    <span className="form-note">{t('form.passphraseSet')}</span>
                  )}
                </div>
                {canClearPassphrase && (
                  <label className="checkbox-item">
                    <input
                      type="checkbox"
                      checked={clearPassphrase}
                      onChange={(e) => setClearPassphrase(e.target.checked)}
                    />
                    {t('form.clearPassphrase')}
                  </label>
                )}
              </>
            )}
            <div className="form-note">{t('form.secretVaultNote')}</div>
          </>
        )}

        {saveError !== null && (
          <div className="form-error" role="alert">
            {t('form.saveFailed', { reason: saveError })}
          </div>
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
            disabled={testState.status === 'running' || saving}
            onClick={runConnectionTest}
          >
            {testState.status === 'running' ? t('form.testing') : t('form.testConnection')}
          </button>
          <button type="button" className="btn" onClick={onCancel}>
            {t('form.cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving || testState.status === 'running'}>
            {saving ? t('form.saving') : t('form.save')}
          </button>
        </div>
      </form>
    </OverlayBackdrop>
  )
}
