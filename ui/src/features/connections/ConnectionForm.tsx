//! 书签表单（覆盖层，design-spec §9 台账表单走覆盖层）：zod 必填校验
//! （host/username/name）+ 认证四选（暂不配置 / 选择已有共享凭证 / 口令认证 /
//! 密钥认证）。H2：口令/密钥秘密随主机保存——新建时创建 host-owned 凭证
//! （owner=当前书签，名称自动取主机名，界面不输入名称），秘密仍在加密凭证库，
//! 书签只保存 credential_id；host-owned 不出现在“选择已有凭证”下拉。
//!
//! - 新建书签 id 在打开表单时生成一次（不在提交内生成）；
//! - 编辑 host-owned：默认按当前类型直接更新同一 credential_id，留空保留；
//!   类型切换必须新材料；
//! - 编辑共享凭证：显示当前共享凭证与 N 台；改口令/密钥默认新建 host-owned
//!   并仅绑定本主机；显式“更新共享凭证”须经危险确认（沿用 S1 语义）。

import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import { z } from 'zod'
import ConfirmDialog from '../../components/ConfirmDialog'
import OverlayBackdrop from '../../components/OverlayBackdrop'
import { useFormKeyboard } from './useFormKeyboard'
import { bindingErrorI18nKey } from '../terminal/session'
import type { Bookmark, CredentialInputKind, CredentialSummary, Group, TunnelRule } from './store'
import {
  classifyLatency,
  formatLatencyMs,
  useLatencyStore,
} from '../../stores/latencyStore'
import TotpEditorSection from '../totp/TotpEditorSection'
import { formatTotpBadge, totpErrorMessageKey, validateTotpInput } from '../totp/api'
import type { TotpInput } from '../totp/types'
import TunnelRulesEditor from '../tunnels/TunnelRulesEditor'
import {
  normalizeTunnelRulesForSave,
  validateTunnelRules,
  type TunnelRuleErrors,
} from '../tunnels/validation'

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
  twoFactorRequired?: boolean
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
  /** 更新目标凭证 id；null/缺省 = 新建 host-owned 凭证（owner=当前书签）。 */
  targetCredentialId?: string | null
  /** 仅密钥凭证更新：清除既有密钥口令。 */
  clearKeyPassphrase?: boolean
  /** 端口转发规则（M2b）：保存时仅在下次连接/重连生效。 */
  tunnels?: TunnelRule[]
  /** M3 B3（M3a）：可选 TOTP 变更（仅新建/编辑本机 host-owned 时生效）。 */
  totp?: TotpInput
}

/** 凭证表单上行载荷（CredentialForm 消费；kind 缺省=保留原秘密）。 */
export interface CredentialFormInput {
  name: string
  kind?: CredentialInputKind
  /** 编辑既有凭证时非空；新建时缺省。 */
  credentialId?: string
  clearKeyPassphrase?: boolean
  /** M3 B3（M3a）：可选 TOTP 变更（`keep` 缺省省略）。 */
  totp?: TotpInput
}

export interface ConnectionFormProps {
  /** null = 新建；否则编辑回填。 */
  bookmark: Bookmark | null
  groups: Group[]
  /** 全量凭证 summary（含 host-owned，用于当前绑定识别）；下拉只列共享。 */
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
  // host-owned 只作为当前绑定显示；下拉与“选择已有凭证”仅共享（旧数据无
  // scope 视为共享）。
  const sharedCredentials = useMemo(
    () => credentials.filter((credential) => credential.scope !== 'host'),
    [credentials],
  )
  const hasSharedCredentials = sharedCredentials.length > 0

  // 打开表单时生成一次新书签 id；提交路径不再生成（防重复提交产生两本书签）。
  const [bookmarkId] = useState(() => bookmark?.id ?? crypto.randomUUID())
  // 新建时的初始分组只接受真实存在的分组 id：目录/台账可能把虚拟过滤
  // 哨兵（__ungrouped__/__favorites__）或已删除分组传给表单，直接上行会
  // 让后端 UUID 反序列化失败；非法值回落未分组（null），表单内可重选。
  const safeInitialGroupId =
    initialGroupId !== null && groups.some((group) => group.id === initialGroupId)
      ? initialGroupId
      : null
  const [name, setName] = useState(bookmark?.name ?? '')
  const [host, setHost] = useState(bookmark?.host ?? '')
  const [port, setPort] = useState(String(bookmark?.port ?? 22))
  const [username, setUsername] = useState(bookmark?.username ?? '')
  const [groupId, setGroupId] = useState(bookmark?.group_id ?? safeInitialGroupId ?? '')

  const boundCredential = useMemo(() => {
    const found = credentials.find((c) => c.id === bookmark?.credential_id) ?? null
    // 指向其他主机的 host-owned 凭证视为悬空（后端禁止该引用；防御性兜底）。
    if (
      found !== null &&
      found.scope === 'host' &&
      found.owner_bookmark_id != null &&
      found.owner_bookmark_id !== bookmark?.id
    ) {
      return null
    }
    return found
  }, [bookmark?.credential_id, bookmark?.id, credentials])
  const dangling = bookmark?.credential_id != null && boundCredential === null
  const boundIsHost = boundCredential !== null && boundCredential.scope === 'host'
  const boundIsShared = boundCredential !== null && !boundIsHost
  const boundUsage = boundCredential === null ? 0 : (credentialUsage[boundCredential.id] ?? 1)
  // SEC-1 §11.1：绑定状态判定（fail closed：缺 binding_state 或 confirmed 缺 bound_target 按未确认处理）。
  const bindingState = useMemo<'shared' | 'confirmed' | 'legacy_unconfirmed' | 'missing' | null>(() => {
    if (boundCredential === null) return null
    if (!boundIsHost) return 'shared'
    if (boundCredential.binding_state === 'missing') return 'missing'
    if (
      boundCredential.binding_state === 'confirmed' &&
      boundCredential.bound_target != null
    ) {
      return 'confirmed'
    }
    return 'legacy_unconfirmed'
  }, [boundCredential, boundIsHost])

  const [authMode, setAuthMode] = useState<AuthMode>(() => {
    if (boundCredential === null) return 'none'
    return boundCredential.scope === 'host' ? boundCredential.kind : 'existing'
  })
  const [credentialId, setCredentialId] = useState(() => {
    const boundId = bookmark?.credential_id
    if (boundId != null && sharedCredentials.some((c) => c.id === boundId)) return boundId
    return sharedCredentials[0]?.id ?? ''
  })
  // 材料区的更新目标：null = 新建 host-owned（仅绑定本机），字符串 =
  // credentials_update（本机 host-owned 或用户显式确认后的共享凭证）。
  const [targetCredentialId, setTargetCredentialId] = useState<string | null>(() =>
    boundIsHost ? boundCredential.id : null,
  )
  const [secret, setSecret] = useState('')
  const [pem, setPem] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [clearPassphrase, setClearPassphrase] = useState(false)
  const [totpInput, setTotpInput] = useState<TotpInput>({ mode: 'keep' })
  const [totpError, setTotpError] = useState<string | null>(null)
  const [totpExpandRequestId, setTotpExpandRequestId] = useState(0)
  const [tunnels, setTunnels] = useState<TunnelRule[]>(() => bookmark?.tunnels ?? [])
  const [tunnelValidation, setTunnelValidation] = useState<{
    formError: string | null
    byRuleId: Record<string, TunnelRuleErrors>
    hasErrors: boolean
  }>({ formError: null, byRuleId: {}, hasErrors: false })
  const [tunnelSubmittedOnce, setTunnelSubmittedOnce] = useState(false)
  const [tunnelExpandRequestId, setTunnelExpandRequestId] = useState(0)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  // 显式更新共享凭证前暂存已校验载荷（危险确认通过后才执行）。
  const [pendingSharedSave, setPendingSharedSave] = useState<BookmarkFormInput | null>(null)
  // S7（评审轮次 1）：窗口级 Esc（保存中/共享确认未决不关闭、不外传）+ 单行
  // Enter 提交 + 卸载恢复打开前焦点。
  const { formRef, onKeyDown: handleFormKeyDown } = useFormKeyboard({
    savingRef,
    blocked: () => pendingSharedSave !== null,
    onCancel,
  })
  // 测试连接（Round 4/S0）：表单当前输入一次性上行，不落库；内联结果行按
  // 主机指纹观测状态（matched/unrecorded/changed）与无凭证探测渲染。
  const [testState, setTestState] = useState<{
    status: 'idle' | 'running' | 'ok' | 'fail'
    message?: string
    elapsedMs?: number
    hostKey?: ConnectionTestHostKey
    twoFactorRequired?: boolean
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
  /** 显式更新共享凭证（材料目标指向共享绑定）。 */
  const explicitSharedUpdate = boundIsShared && targetIsBound
  /** SEC-1 §11.1：当前编辑目标与已确认绑定目标不一致（精确比较，不 trim/大小写归一）。 */
  const targetChanged = useMemo(() => {
    if (!boundIsHost || !targetIsBound || bindingState !== 'confirmed') return false
    const bound = boundCredential?.bound_target
    if (bound == null) return false
    return host !== bound.host || Number(port) !== bound.port || username !== bound.username
  }, [bindingState, boundCredential?.bound_target, boundIsHost, host, port, targetIsBound, username])
  /** 保存时需走原生目标确认（遗留未确认或改目标；含 D5 新秘密改目标）。 */
  const needsTargetConfirm =
    boundIsHost &&
    targetIsBound &&
    (authMode === 'password' || authMode === 'key') &&
    (bindingState === 'legacy_unconfirmed' || targetChanged)

  const formatBindingError = useCallback(
    (raw: string): string => {
      const key = bindingErrorI18nKey(raw)
      return key === null ? raw : t(key)
    },
    [t],
  )

  const beginMaterial = useCallback(
    (mode: 'password' | 'key', targetId: string | null): void => {
      setAuthMode(mode)
      setTargetCredentialId(targetId)
      setSecret('')
      setPem('')
      setPassphrase('')
      setClearPassphrase(false)
      setTotpInput({ mode: 'keep' })
      setTotpError(null)
      setSaveError(null)
      setErrors({})
    },
    [],
  )

  const handleAuthModeChange = (mode: AuthMode): void => {
    setSaveError(null)
    if (mode === 'none' || mode === 'existing') {
      setAuthMode(mode)
      setTargetCredentialId(null)
      setClearPassphrase(false)
      setTotpInput({ mode: 'keep' })
      setTotpError(null)
      if (mode === 'existing' && !sharedCredentials.some((c) => c.id === credentialId)) {
        setCredentialId(sharedCredentials[0]?.id ?? '')
      }
      return
    }
    // 编辑：host-owned 绑定默认更新同一凭证；共享绑定默认新建 host-owned。
    beginMaterial(mode, boundIsHost ? boundCredential.id : null)
  }

  /** 表单当前认证材料 → connection_test 载荷（serde tag=type，camelCase 变体名）。
   * 凭证 id 路径必须携带当前编辑书签 id（新建主机省略）：后端据此校验
   * host-owned 凭证 owner，跨主机引用在取秘密前被拒绝（H2b-1）。 */
  const authPayload = (): Record<string, unknown> => {
    const credentialAuth = (id: string | null): Record<string, unknown> => ({
      type: 'credential',
      id,
      ...(bookmark !== null ? { bookmarkId: bookmark.id } : {}),
    })
    if (authMode === 'password') {
      // “留空保留”编辑语义：测试用已绑定凭证 id（秘密不出后端）。
      if (secret.length === 0 && targetIsBound) {
        return credentialAuth(targetCredentialId)
      }
      return { type: 'password', secret }
    }
    if (authMode === 'key') {
      // 与保存路径同一口径：空白 PEM 视为“留空保留”，测试用已绑定凭证 id。
      if (pem.trim().length === 0 && targetIsBound) {
        return credentialAuth(targetCredentialId)
      }
      return passphrase.length > 0 ? { type: 'key', pem, passphrase } : { type: 'key', pem }
    }
    if (authMode === 'existing') return credentialAuth(credentialId)
    return { type: 'none' }
  }

  /** 当前材料无法被“测试连接”如实代表时的说明（保存/测试必须同一口径）：
   * - 新建但秘密未填（保存本身会被校验拦截）；
   * - 编辑既有密钥、留空 PEM 却只改口令/清除口令——测试只能使用旧绑定材料，
   *   不代表最终保存结果，禁用测试而不是给出误导性结论。 */
  const testUnavailableNote = useMemo(() => {
    if (targetIsBound && totpInput.mode !== 'keep') {
      return t('form.testUnavailableTotp')
    }
    if (authMode === 'password') {
      return requiresNewSecret && secret.length === 0 ? t('form.testUnavailable') : null
    }
    if (authMode === 'key') {
      if (pem.trim().length === 0) {
        if (requiresNewPem) return t('form.testUnavailable')
        if (targetIsBound && (passphrase.length > 0 || clearPassphrase)) {
          return t('form.testUnavailable')
        }
      }
    }
    return null
  }, [
    authMode,
    clearPassphrase,
    passphrase,
    pem,
    requiresNewPem,
    requiresNewSecret,
    secret,
    t,
    targetIsBound,
    totpInput.mode,
  ])

  const runConnectionTest = (): void => {
    if (savingRef.current || testState.status === 'running' || testUnavailableNote !== null) return
    setTestState({ status: 'running' })
    // 探测态与测试目标随本次请求固化（结果返回前切换认证方式或改地址不应污染样本）。
    const noAuth = authMode === 'none'
    const testedHost = host.trim()
    const testedPort = Number(port)
    void invoke<ConnectionTestResult>('connection_test', {
      host,
      port: testedPort,
      username,
      auth: authPayload(),
    })
      .then((result) => {
        if (result.ok) {
          setTestState({ status: 'ok', elapsedMs: result.elapsed_ms, hostKey: result.hostKey, noAuth })
          // I-5：仅当测试目标 host/port 与已保存主机完全一致时写入 latencyStore；
          // 编辑期改了未保存的新地址测试仅在表单内联展示，不污染原主机样本。
          if (
            bookmark !== null &&
            testedHost === bookmark.host &&
            testedPort === bookmark.port &&
            typeof result.elapsed_ms === 'number'
          ) {
            useLatencyStore.getState().recordLatency(bookmark.id, result.elapsed_ms, 'test')
          }
        } else {
          setTestState({
            status: 'fail',
            message: result.error ?? 'unknown error',
            hostKey: result.hostKey,
            twoFactorRequired: result.twoFactorRequired === true,
            noAuth,
          })
        }
      })
      .catch((error: unknown) => {
        setTestState({
          status: 'fail',
          message: describeError(error),
          noAuth,
        })
      })
  }

  const fieldError = (field: string): string | null => {
    const key = errors[field]
    return key === undefined ? null : t(`form.${key}`)
  }

  /** 执行实际保存（共享确认通过后复用）；防重入与错误行集中在此。 */
  const performSave = async (payload: BookmarkFormInput): Promise<void> => {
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
    // 防重入：state 更新前的双击也由 ref 拦截。
    if (savingRef.current || testState.status === 'running' || pendingSharedSave !== null) return
    const parsed = schema.safeParse({ name, host, port, username })
    const nextErrors: Record<string, string> = parsed.success ? {} : collectErrors(parsed.error)
    if (authMode === 'existing') {
      if (credentialId.length === 0) {
        nextErrors.credential = 'credentialRequired'
      } else if (!sharedCredentials.some((credential) => credential.id === credentialId)) {
        // R1 C2：表单打开期间凭证被删除（运行期悬空）——提交必须重新选择，
        // 不得沿用旧 id；host-owned 不允许通过“选择已有凭证”绑定。
        nextErrors.credential = 'credentialDeleted'
      }
    }
    if (requiresNewSecret && secret.length === 0) {
      nextErrors.secret = 'passwordRequired'
    }
    if (requiresNewPem && pem.trim().length === 0) {
      nextErrors.pem = 'keyPemRequired'
    }
    const canEditTotp = (authMode === 'password' || authMode === 'key') && !explicitSharedUpdate
    const nextTotpErrKey = canEditTotp ? validateTotpInput(totpInput) : null
    setTotpError(nextTotpErrKey === null ? null : t(nextTotpErrKey))
    if (nextTotpErrKey !== null) {
      setTotpExpandRequestId((prev) => prev + 1)
    }
    const nextTunnelValidation = validateTunnelRules(tunnels)
    setTunnelValidation(nextTunnelValidation)
    if (nextTunnelValidation.hasErrors) {
      setTunnelSubmittedOnce(true)
      setTunnelExpandRequestId((prev) => prev + 1)
    }
    setErrors(nextErrors)
    setSaveError(null)
    if (
      Object.keys(nextErrors).length > 0 ||
      nextTunnelValidation.hasErrors ||
      nextTotpErrKey !== null
    ) {
      return
    }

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
      tunnels: normalizeTunnelRulesForSave(tunnels),
      ...(authMode === 'password' || authMode === 'key'
        ? {
            targetCredentialId,
            ...(authMode === 'key' && canClearPassphrase && clearPassphrase
              ? { clearKeyPassphrase: true }
              : {}),
            ...(canEditTotp && totpInput.mode !== 'keep' ? { totp: totpInput } : {}),
          }
        : {}),
    }

    // 显式更新共享凭证：先 danger 确认（影响 N 台，旧材料不可回退）。
    if (explicitSharedUpdate) {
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
  const canEditTotp = materialOpen && !explicitSharedUpdate
  const selectedSharedCredential =
    authMode === 'existing'
      ? (sharedCredentials.find((c) => c.id === credentialId) ?? null)
      : null
  const readonlySharedTotpCred =
    authMode === 'existing'
      ? selectedSharedCredential
      : explicitSharedUpdate
        ? boundCredential
        : null

  return (
    <>
      {/* 背板经 OverlayBackdrop（polish #6）：mousedown 与 mouseup 均落在层外
       * 才关闭——框内全选/文本选择拖拽划出面板外不再误关。 */}
      <OverlayBackdrop onCancel={onCancel}>
        {/* noValidate：校验统一由 zod 承载（min/max 仅作输入辅助），避免原生校验拦截 submit */}
        <form ref={formRef} noValidate className="overlay-panel" role="form" aria-label={t(bookmark === null ? 'form.newTitle' : 'form.editTitle')} onSubmit={handleSubmit} onKeyDown={handleFormKeyDown}>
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
              {hasSharedCredentials && (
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
                {boundIsHost
                  ? t('form.currentHostCredential', { kind: kindLabel(boundCredential.kind) })
                  : t('form.currentSharedCredential', {
                      name: boundCredential.name,
                      kind: kindLabel(boundCredential.kind),
                      count: boundUsage,
                    })}
              </div>
              {bindingState === 'confirmed' && boundCredential.bound_target != null && (
                <div className="form-note">
                  {t('form.bindingConfirmed', {
                    host: boundCredential.bound_target.host,
                    port: boundCredential.bound_target.port,
                    username: boundCredential.bound_target.username,
                  })}
                </div>
              )}
              {bindingState === 'legacy_unconfirmed' && (
                <div className="form-warning" data-testid="binding-recovery-guide">
                  <div>
                    <strong>{t('form.bindingLegacy')}</strong>
                    {' · '}
                    {t('form.bindingLegacyHint')}
                  </div>
                  <div className="cred-target-compare">
                    <div className="cred-target-line">
                      {t('form.targetCurrentLabel', {
                        target: `${host}:${port} / ${username}`,
                      })}
                    </div>
                    <div>{t('form.bindingLegacyRecoveryGuide')}</div>
                  </div>
                </div>
              )}
              {bindingState === 'missing' && (
                <div className="form-error" role="alert">
                  <strong>{t('form.bindingMissing')}</strong>
                  {' · '}
                  {t('form.bindingMissingHint')}
                </div>
              )}
              {bindingState === 'shared' && (
                <div className="form-note">{t('form.bindingShared')}</div>
              )}
              {targetChanged && boundCredential.bound_target != null && (
                <div className="form-warning" role="status" data-testid="binding-recovery-guide">
                  <div>{t('form.targetChangedWarning')}</div>
                  <div className="cred-target-compare">
                    <div className="cred-target-line">
                      {t('form.targetCurrentLabel', {
                        target: `${host}:${port} / ${username}`,
                      })}
                    </div>
                    <div className="cred-target-line">
                      {t('form.targetBoundLabel', {
                        target: `${boundCredential.bound_target.host}:${boundCredential.bound_target.port} / ${boundCredential.bound_target.username}`,
                      })}
                    </div>
                    <div>{t('form.targetMismatchRecoveryGuide')}</div>
                  </div>
                </div>
              )}
              {boundIsShared && (
                <div className={explicitSharedUpdate ? 'form-warning' : 'form-note'}>
                  {explicitSharedUpdate
                    ? t('form.sharedWarning', { count: boundUsage })
                    : t('form.sharedMaterialNote')}
                </div>
              )}
              <div className="inline-actions">
                {hasSharedCredentials && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => handleAuthModeChange('existing')}
                  >
                    {t('form.changeCredential')}
                  </button>
                )}
                {boundIsShared && (
                  <>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => beginMaterial(boundCredential.kind, null)}
                    >
                      {t('form.saveHostOwned')}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => beginMaterial(boundCredential.kind, boundCredential.id)}
                    >
                      {t('form.updateShared')}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {authMode === 'existing' &&
            renderField(
              'credential',
              labeled('form-credential', t('form.credential'), (
                <>
                  <select id="form-credential" className="input" value={credentialId} onChange={(e) => setCredentialId(e.target.value)}>
                    {sharedCredentials.map((c) => (
                      <option key={c.id} value={c.id}>
                        {t('form.credentialOption', {
                          name: c.name,
                          kind: kindLabel(c.kind),
                          count: credentialUsage[c.id] ?? 0,
                        })}
                      </option>
                    ))}
                  </select>
                  <span className="form-note">{t('form.sharedOnlyNote')}</span>
                  {readonlySharedTotpCred?.has_totp === true && (
                    <div className="totp-readonly-row">
                      <span className="totp-badge">{formatTotpBadge(readonlySharedTotpCred)}</span>
                      {readonlySharedTotpCred.totp_weak_secret === true && (
                        <span className="totp-badge totp-badge-weak">{t('totp.weakSecretBadge')}</span>
                      )}
                      <span className="form-note">{t('form.sharedTotpReadonlyNote')}</span>
                    </div>
                  )}
                </>
              )),
            )}

          {materialOpen && (
            <>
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
              <div className="form-note">{t('form.secretHostNote')}</div>
              {canEditTotp ? (
                <TotpEditorSection
                  value={totpInput}
                  onChange={(next) => {
                    setTotpInput(next)
                    if (totpError !== null) {
                      const errKey = validateTotpInput(next)
                      setTotpError(errKey === null ? null : t(errKey))
                    }
                  }}
                  credential={targetIsBound && boundIsHost ? boundCredential : null}
                  bindingState={targetIsBound && boundIsHost ? bindingState : null}
                  error={totpError}
                  expandRequestId={totpExpandRequestId}
                />
              ) : (
                readonlySharedTotpCred?.has_totp === true && (
                  <div className="totp-readonly-row">
                    <span className="totp-badge">{formatTotpBadge(readonlySharedTotpCred)}</span>
                    {readonlySharedTotpCred.totp_weak_secret === true && (
                      <span className="totp-badge totp-badge-weak">{t('totp.weakSecretBadge')}</span>
                    )}
                    <span className="form-note">{t('form.sharedTotpReadonlyNote')}</span>
                  </div>
                )
              )}
            </>
          )}

          <TunnelRulesEditor
            rules={tunnels}
            onChange={(nextRules) => {
              setTunnels(nextRules)
              if (tunnelSubmittedOnce) {
                setTunnelValidation(validateTunnelRules(nextRules))
              }
            }}
            errorsByRuleId={tunnelValidation.byRuleId}
            formError={tunnelValidation.formError}
            expandRequestId={tunnelExpandRequestId}
          />

          {testUnavailableNote !== null && (
            <div className="form-note">{testUnavailableNote}</div>
          )}

          {saveError !== null && (() => {
            const totpErrKey = totpErrorMessageKey(saveError)
            const isTotpErr = totpErrKey !== 'totp.errGeneric'
            return (
              <div
                className="form-error"
                role="alert"
                title={isTotpErr ? undefined : saveError}
              >
                {bindingErrorI18nKey(saveError) !== null
                  ? formatBindingError(saveError)
                  : isTotpErr
                    ? t(totpErrKey)
                    : t('form.saveFailed', { reason: saveError })}
              </div>
            )
          })()}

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
              {testState.status === 'ok' && testState.elapsedMs !== undefined && (() => {
                const tier = classifyLatency(testState.elapsedMs)
                const msText = formatLatencyMs(testState.elapsedMs)
                return (
                  <span
                    className={`latency-badge latency-${tier}`}
                    data-testid="form-test-latency"
                    title={t('latency.tooltipTest', { ms: msText })}
                  >
                    {tier === 'warn' && <span className="latency-dot" aria-hidden="true" />}
                    {msText}
                  </span>
                )
              })()}
              {testState.status === 'ok' && testState.hostKey?.state === 'unrecorded' && !testState.noAuth && (
                <span className="hostkey-note form-warning" role="note">
                  {t('form.testUnrecordedRisk')}
                </span>
              )}
              {testState.status === 'fail' && (
                <span className="reason" title={testState.message}>
                  {t('form.testFailPrefix')}{' '}
                  {testState.twoFactorRequired
                    ? t('form.testTwoFactorRequired')
                    : testState.message !== undefined
                      ? formatBindingError(testState.message)
                      : ''}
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
              {testState.status === 'fail' && testState.hostKey?.state === 'unrecorded' && !testState.noAuth && (
                <span className="hostkey-note form-warning" role="note">
                  {t('form.testUnrecordedRisk')}
                </span>
              )}
            </div>
          )}

          <div className="overlay-actions">
            <button
              type="button"
              className="btn test-spacer"
              disabled={
                testState.status === 'running' || saving || testUnavailableNote !== null
              }
              title={testUnavailableNote ?? undefined}
              onClick={runConnectionTest}
            >
              {testState.status === 'running' ? t('form.testing') : t('form.testConnection')}
            </button>
            <button type="button" className="btn" onClick={onCancel}>
              {t('form.cancel')}
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving || testState.status === 'running'}>
              {saving ? t('form.saving') : needsTargetConfirm ? t('form.saveAndConfirmTarget') : t('form.save')}
            </button>
          </div>
        </form>
      </OverlayBackdrop>
      {/* 显式更新共享凭证：danger 确认（受影响主机数在正文，初始焦点=取消）。 */}
      <ConfirmDialog
        open={pendingSharedSave !== null}
        title={t('credentials.sharedConfirmTitle')}
        message={
          boundCredential !== null
            ? t('credentials.sharedConfirmMessage', {
                name: boundCredential.name,
                count: boundUsage,
              })
            : ''
        }
        danger
        confirmLabel={t('credentials.sharedConfirmAction', { count: boundUsage })}
        onConfirm={confirmSharedSave}
        onCancel={() => setPendingSharedSave(null)}
      />
    </>
  )
}