//! Phase 2a / 2b / 2c 设置页「云端同步副本（WebDAV / S3 / Gist）」面板组件（嵌入 `SyncAndBackupSection`）。
//!
//! 关键安全与交互约束：
//! - 脱敏展示：`kind` 徽章、`displayName`、`endpointUrl`、`pathPrefix`、`bucket`/`region`/`pathStyle`、`gistId`、
//!   `authMode`（S3 显示 `SigV4`，Gist 显示 `Bearer PAT` 绝不误显「无认证」）、`hasCredentials`/`hasSessionToken`、
//!   `fingerprint`、`lastSyncAtUnixMs`、`lastErrorCode`、启用开关（`settings-switch-input`），永不回显密码/AK/SK/Session Token/PAT；
//! - 添加/编辑表单：新增支持切换 `WebDAV` / `S3 兼容` / `GitHub 私密 Gist`（编辑态锁定类型）；WebDAV `authMode=none` 隐藏/禁用账号密码并提示清除；
//!   S3 支持回环 HTTP 自动强制 `pathStyle=true`、含 `.` bucket TLS 通配证书提示、`clearSessionToken` 互斥清空、
//!   四要素（origin / bucket / region / pathStyle）变更留空 AK/SK 阻断保存与探测；
//!   Gist 支持默认 `https://api.github.com`、`gistId` 格式校验 `[a-zA-Z0-9]{1,64}`、三要素（origin / gistId / allowLoopback）变更留空 PAT 阻断保存与探测；
//! - 锁屏 / 退出 / 保存 / 取消 / 切换类型 / 勾选清除 token / 卸载立即清空内存敏感草稿与 DOM 输入节点；
//! - 只读探测「测试连接」、应用内删除确认（明确提示仅删本机配置不删云端密文）、零原生弹窗；
//! - 7 态调度徽章（`partial_success` 绝不显示「已同步」）、摘要计数、显式告警横幅；
//! - `sync_replicas.json` 损坏态 `RESET`/`重置` 备份重置并展示 `backupFile` + 打开数据目录按钮；
//!   `unsupported_version` 及其他异常态只读保护禁重置。

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  WifiOff,
  XCircle,
} from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import { APP_LOCK_UI_CLOSE_EVENT, isAppLockedError } from '../appLock/api'
import { useAppLockStore } from '../appLock/appLockStore'
import {
  dataStoreErrorMessageKey,
  dataStoreRevealTarget,
  parseDataStoreErrorCode,
} from '../dataConsolidation/api'
import {
  isMainWindowSyncAllowed,
  isResetConfirmValid,
  isSyncReplicasListDto,
  parseSyncIpcError,
  syncAdapterErrorMessageKey,
  syncErrorMessageKey,
  syncReplicaDelete,
  syncReplicaSetEnabled,
  syncReplicaTestConnection,
  syncReplicaUpsert,
  syncReplicasList,
  syncReplicasResetCorrupt,
  syncRunNow,
  syncSetPaused,
  type ReplicaAuthMode,
  type ReplicaCapabilitiesDto,
  type ReplicaKind,
  type SyncReplicaDto,
  type SyncReplicaProbeDto,
  type SyncSchedulerStatus,
} from '../sync/api'
import { useSyncStore } from '../sync/syncStore'
import { SyncTypedConfirmDialog } from './SyncTypedConfirmDialog'

function isGuardValid(startEpoch: number): boolean {
  return (
    useAppLockStore.getState().status?.locked !== true &&
    useSyncStore.getState().lockEpoch === startEpoch
  )
}

function schedulerStatusMeta(status: SyncSchedulerStatus): {
  labelKey: string
  className: string
  kind: 'idle' | 'syncing' | 'warn' | 'danger' | 'network' | 'lock' | 'paused'
} {
  switch (status) {
    case 'idle':
      return { labelKey: 'syncBackup.replicaStatusIdle', className: 'is-muted', kind: 'idle' }
    case 'syncing':
      return {
        labelKey: 'syncBackup.replicaStatusSyncing',
        className: 'is-syncing',
        kind: 'syncing',
      }
    case 'partial_success':
      return {
        labelKey: 'syncBackup.replicaStatusPartialSuccess',
        className: 'is-warn',
        kind: 'warn',
      }
    case 'failed':
      return {
        labelKey: 'syncBackup.replicaStatusFailed',
        className: 'is-danger',
        kind: 'danger',
      }
    case 'waiting_network':
      return {
        labelKey: 'syncBackup.replicaStatusWaitingNetwork',
        className: 'is-warn',
        kind: 'network',
      }
    case 'vault_locked':
      return {
        labelKey: 'syncBackup.replicaStatusVaultLocked',
        className: 'is-warn',
        kind: 'lock',
      }
    case 'paused':
      return {
        labelKey: 'syncBackup.replicaStatusPaused',
        className: 'is-muted',
        kind: 'paused',
      }
  }
}

function StatusIcon({ kind }: { kind: ReturnType<typeof schedulerStatusMeta>['kind'] }) {
  switch (kind) {
    case 'idle':
      return <CheckCircle2 size={13} strokeWidth={1.5} aria-hidden="true" />
    case 'syncing':
      return <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />
    case 'warn':
      return <AlertTriangle size={13} strokeWidth={1.5} aria-hidden="true" />
    case 'danger':
      return <XCircle size={13} strokeWidth={1.5} aria-hidden="true" />
    case 'network':
      return <WifiOff size={13} strokeWidth={1.5} aria-hidden="true" />
    case 'lock':
      return <Lock size={13} strokeWidth={1.5} aria-hidden="true" />
    case 'paused':
      return <Pause size={13} strokeWidth={1.5} aria-hidden="true" />
  }
}

function authModeLabelKey(mode: ReplicaAuthMode): string {
  switch (mode) {
    case 'auto':
      return 'syncBackup.replicaAuthAuto'
    case 'basic':
      return 'syncBackup.replicaAuthBasic'
    case 'digest':
      return 'syncBackup.replicaAuthDigest'
    case 'none':
      return 'syncBackup.replicaAuthNone'
  }
}

function formatTimestamp(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return null
  }
}

function replicaKindLabelKey(kind: ReplicaKind): string {
  switch (kind) {
    case 'web_dav':
      return 'syncBackup.replicaKindWebDav'
    case 's3':
      return 'syncBackup.replicaKindS3'
    case 'gist':
      return 'syncBackup.replicaKindGist'
    case 'lan':
      return 'syncBackup.replicaKindLan'
  }
}

function normalizeEndpointOrigin(raw: string): string | null {
  try {
    const u = new URL(raw.trim())
    const scheme = u.protocol.toLowerCase()
    if (scheme !== 'http:' && scheme !== 'https:') return null
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
    if (host.length === 0) return null
    const port =
      u.port.length > 0 ? u.port : scheme === 'https:' ? '443' : '80'
    return `${scheme}//${host}:${port}`
  } catch {
    return null
  }
}

function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:') return false
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
    return host === '127.0.0.1' || host === '::1' || host === 'localhost'
  } catch {
    return false
  }
}

function isIpLiteralHost(raw: string): boolean {
  try {
    const u = new URL(raw)
    const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
    if (host.includes(':')) return true
    return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
  } catch {
    return false
  }
}

function hasNonRootPath(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.pathname.length > 0 && u.pathname !== '/'
  } catch {
    return false
  }
}

function isValidS3Region(raw: string): boolean {
  if (raw.length === 0 || raw.length > 64) return false
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,62}[a-zA-Z0-9])?$/.test(raw)
}

function isValidS3Bucket(raw: string, pathStyle: boolean): boolean {
  if (raw.length < 3 || raw.length > 63) return false
  if (/[\\/%?# :]/.test(raw) || raw.includes('..')) return false
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(raw)) return false
  if (pathStyle) {
    return /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/.test(raw)
  }
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(raw)) return false
  if (raw.includes('-.') || raw.includes('.-')) return false
  for (const label of raw.split('.')) {
    if (label.length === 0 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) {
      return false
    }
  }
  return true
}

const DEFAULT_GITHUB_GIST_API_BASE_URL = 'https://api.github.com'
const GIST_ID_PATTERN = /^[a-zA-Z0-9]{1,64}$/

function effectiveGistApiBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : DEFAULT_GITHUB_GIST_API_BASE_URL
}

function isValidGistId(raw: string): boolean {
  return GIST_ID_PATTERN.test(raw.trim())
}

function formatAuthSchemeLabel(scheme: string): string {
  if (scheme.toLowerCase() === 'sigv4') return 'SigV4'
  return scheme.toUpperCase()
}

function CapabilityTags({
  caps,
  testIdPrefix,
}: {
  caps: ReplicaCapabilitiesDto
  testIdPrefix: string
}) {
  const { t } = useTranslation()
  return (
    <div className="sync-replica-tags" data-testid={`${testIdPrefix}-caps`}>
      <span
        className={`sync-badge ${caps.supports_conditional_write ? 'is-ok' : 'is-warn'}`}
      >
        {caps.supports_conditional_write
          ? t('syncBackup.replicaCapConditionalWrite')
          : !caps.binary_safe
            ? t('syncBackup.replicaCapNoConditionalWrite')
            : t('syncBackup.replicaCapImmutableOnly')}
      </span>
      {!caps.binary_safe && (
        <span className="sync-badge is-warn">{t('syncBackup.replicaCapBase64')}</span>
      )}
      {caps.supports_rate_limit_hint && (
        <span className="sync-badge">{t('syncBackup.replicaCapRateLimitHint')}</span>
      )}
      {caps.supports_etag && (
        <span className="sync-badge">{t('syncBackup.replicaCapEtag')}</span>
      )}
      {caps.supports_pagination && (
        <span className="sync-badge">{t('syncBackup.replicaCapPagination')}</span>
      )}
      {caps.supports_directory_listing && (
        <span className="sync-badge">{t('syncBackup.replicaCapDirListing')}</span>
      )}
      {caps.auth_schemes.map((scheme) => (
        <span key={scheme} className="sync-badge sync-mono">
          {formatAuthSchemeLabel(scheme)}
        </span>
      ))}
    </div>
  )
}

function ProbeResultBox({
  probe,
  testId,
}: {
  probe: SyncReplicaProbeDto
  testId: string
}) {
  const { t } = useTranslation()
  if (!probe.reachable) {
    return (
      <div className="sync-probe-result is-danger" role="alert" data-testid={testId}>
        <span>
          {t('syncBackup.replicaProbeFailed', {
            error: t(syncAdapterErrorMessageKey(probe.errorCode ?? 'network')),
          })}
        </span>
      </div>
    )
  }
  return (
    <div className="sync-probe-result is-ok" role="status" data-testid={testId}>
      <span>{t('syncBackup.replicaProbeOk')}</span>
      <span className="settings-description">
        {probe.hasSpaceManifest
          ? t('syncBackup.replicaProbeSpacePresent')
          : t('syncBackup.replicaProbeSpaceMissing')}
      </span>
      {probe.capabilities !== null && (
        <CapabilityTags caps={probe.capabilities} testIdPrefix={testId} />
      )}
    </div>
  )
}

export interface WebDavReplicasPanelProps {
  onAfterSyncRun?: () => void
}

export default function WebDavReplicasPanel({
  onAfterSyncRun,
}: WebDavReplicasPanelProps) {
  const { t } = useTranslation()
  const idSeed = useId()

  const snapshot = useSyncStore((s) => s.replicasSnapshot)
  const syncRunning = useSyncStore((s) => s.syncRunning)

  const [panelBusy, setPanelBusy] = useState(false)
  const [panelError, setPanelError] = useState<string | null>(null)
  const [panelNotice, setPanelNotice] = useState<string | null>(null)
  const [lastResetBackupFile, setLastResetBackupFile] = useState<string | null>(null)

  // —— 添加 / 编辑表单草稿（敏感草稿严禁持久化，锁屏/保存/取消/卸载即清零） ——
  const [formOpen, setFormOpen] = useState(false)
  const [formKind, setFormKind] = useState<'web_dav' | 's3' | 'gist'>('web_dav')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingEnabled, setEditingEnabled] = useState(true)
  const [editingOrigin, setEditingOrigin] = useState<string | null>(null)
  const [editingBucket, setEditingBucket] = useState('')
  const [editingRegion, setEditingRegion] = useState('')
  const [editingPathStyle, setEditingPathStyle] = useState(false)
  const [editingGistId, setEditingGistId] = useState('')
  const [editingAllowLoopback, setEditingAllowLoopback] = useState(false)
  const [editingHasCreds, setEditingHasCreds] = useState(false)
  const [editingHasSessionToken, setEditingHasSessionToken] = useState(false)
  const [displayName, setDisplayName] = useState('')
  const [endpointUrl, setEndpointUrl] = useState('')
  const [pathPrefix, setPathPrefix] = useState('')
  const [authMode, setAuthMode] = useState<ReplicaAuthMode>('auto')
  const [allowLoopback, setAllowLoopback] = useState(false)
  const [region, setRegion] = useState('')
  const [bucket, setBucket] = useState('')
  const [pathStyle, setPathStyle] = useState(false)
  const [gistId, setGistId] = useState('')
  const [usernameDraft, setUsernameDraft] = useState('')
  const [passwordDraft, setPasswordDraft] = useState('')
  const [accessKeyIdDraft, setAccessKeyIdDraft] = useState('')
  const [secretAccessKeyDraft, setSecretAccessKeyDraft] = useState('')
  const [sessionTokenDraft, setSessionTokenDraft] = useState('')
  const [accessTokenDraft, setAccessTokenDraft] = useState('')
  const [clearSessionToken, setClearSessionToken] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [formTesting, setFormTesting] = useState(false)
  const [formProbe, setFormProbe] = useState<SyncReplicaProbeDto | null>(null)

  const passwordInputRef = useRef<HTMLInputElement>(null)
  const usernameInputRef = useRef<HTMLInputElement>(null)
  const accessKeyIdInputRef = useRef<HTMLInputElement>(null)
  const secretAccessKeyInputRef = useRef<HTMLInputElement>(null)
  const sessionTokenInputRef = useRef<HTMLInputElement>(null)
  const accessTokenInputRef = useRef<HTMLInputElement>(null)
  const mountedRef = useRef(true)

  // —— 列表中单副本探测结果 ——
  const [testingReplicaId, setTestingReplicaId] = useState<string | null>(null)
  const [replicaProbes, setReplicaProbes] = useState<Record<string, SyncReplicaProbeDto>>(
    {},
  )

  // —— 删除 / 损坏配置重置对话框 ——
  const [deletingReplica, setDeletingReplica] = useState<SyncReplicaDto | null>(null)
  const [resetDialogOpen, setResetDialogOpen] = useState(false)

  const wipeSensitiveInputs = useCallback((): void => {
    setUsernameDraft('')
    setPasswordDraft('')
    setAccessKeyIdDraft('')
    setSecretAccessKeyDraft('')
    setSessionTokenDraft('')
    setAccessTokenDraft('')
    if (usernameInputRef.current !== null) usernameInputRef.current.value = ''
    if (passwordInputRef.current !== null) passwordInputRef.current.value = ''
    if (accessKeyIdInputRef.current !== null) accessKeyIdInputRef.current.value = ''
    if (secretAccessKeyInputRef.current !== null) secretAccessKeyInputRef.current.value = ''
    if (sessionTokenInputRef.current !== null) sessionTokenInputRef.current.value = ''
    if (accessTokenInputRef.current !== null) accessTokenInputRef.current.value = ''
  }, [])

  const resetAndCloseForm = useCallback((): void => {
    wipeSensitiveInputs()
    setFormOpen(false)
    setFormKind('web_dav')
    setEditingId(null)
    setEditingEnabled(true)
    setEditingOrigin(null)
    setEditingBucket('')
    setEditingRegion('')
    setEditingPathStyle(false)
    setEditingGistId('')
    setEditingAllowLoopback(false)
    setEditingHasCreds(false)
    setEditingHasSessionToken(false)
    setDisplayName('')
    setEndpointUrl('')
    setPathPrefix('')
    setAuthMode('auto')
    setAllowLoopback(false)
    setRegion('')
    setBucket('')
    setPathStyle(false)
    setGistId('')
    setClearSessionToken(false)
    setFormError(null)
    setFormTesting(false)
    setFormProbe(null)
  }, [wipeSensitiveInputs])

  const clearAllTransient = useCallback((): void => {
    resetAndCloseForm()
    setDeletingReplica(null)
    setResetDialogOpen(false)
    setTestingReplicaId(null)
    setReplicaProbes({})
    setPanelError(null)
    setPanelNotice(null)
    setLastResetBackupFile(null)
  }, [resetAndCloseForm])

  // 锁屏立即清空全部密码草稿与瞬态
  useEffect(() => {
    let prevLocked = useAppLockStore.getState().status?.locked === true
    const unsub = useAppLockStore.subscribe((state) => {
      const nextLocked = state.status?.locked === true
      if (nextLocked && !prevLocked) {
        clearAllTransient()
      }
      prevLocked = nextLocked
    })
    const onLockClose = (): void => {
      clearAllTransient()
    }
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
    return () => {
      unsub()
      window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
    }
  }, [clearAllTransient])

  // 卸载时标记 mountedRef=false
  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Effect 1：仅在表单关闭 / 切换类型 / 组件卸载时，在 layout cleanup 中清空已捕获的全部 6 个 DOM 输入节点值
  useLayoutEffect(() => {
    const userEl = usernameInputRef.current
    const pwEl = passwordInputRef.current
    const akEl = accessKeyIdInputRef.current
    const skEl = secretAccessKeyInputRef.current
    const tokEl = sessionTokenInputRef.current
    const gistTokEl = accessTokenInputRef.current
    return () => {
      if (userEl !== null) userEl.value = ''
      if (pwEl !== null) pwEl.value = ''
      if (akEl !== null) akEl.value = ''
      if (skEl !== null) skEl.value = ''
      if (tokEl !== null) tokEl.value = ''
      if (gistTokEl !== null) gistTokEl.value = ''
    }
  }, [formOpen, formKind])

  // Effect 2：仅在勾选「清除临时 Session Token」时清空 sessionToken DOM，绝不误清 AK/SK
  useLayoutEffect(() => {
    const tokEl = sessionTokenInputRef.current
    if (clearSessionToken && tokEl !== null) {
      tokEl.value = ''
    }
  }, [clearSessionToken])

  // Effect 3：仅在 authMode 切换为 none 时清空用户名/密码 DOM，绝不误清 auto/basic/digest 间切换时的输入
  useLayoutEffect(() => {
    const userEl = usernameInputRef.current
    const pwEl = passwordInputRef.current
    if (authMode === 'none') {
      if (userEl !== null) userEl.value = ''
      if (pwEl !== null) pwEl.value = ''
    }
  }, [authMode])

  const refreshReplicas = useCallback(async (): Promise<void> => {
    if (!isMainWindowSyncAllowed()) return
    const startEpoch = useSyncStore.getState().lockEpoch
    try {
      const next = await syncReplicasList()
      if (!isGuardValid(startEpoch) || !isSyncReplicasListDto(next)) return
      useSyncStore.getState().setReplicasSnapshot(next)
      useSyncStore.getState().setSyncRunning(next.syncRunning)
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
      }
    }
  }, [t])

  useEffect(() => {
    let active = true
    void Promise.resolve().then(() => {
      if (!active) return
      void refreshReplicas()
    })
    return () => {
      active = false
    }
  }, [refreshReplicas])

  const loadState = snapshot?.loadState ?? 'missing'
  const replicas = snapshot?.replicas ?? []
  const paused = snapshot?.paused ?? false
  const isRunning = syncRunning || (snapshot?.syncRunning ?? false)
  const effectiveStatus: SyncSchedulerStatus = isRunning
    ? 'syncing'
    : (snapshot?.schedulerStatus ?? (paused ? 'paused' : 'idle'))
  const statusMeta = schedulerStatusMeta(effectiveStatus)
  const isReadOnlyAbnormal =
    loadState === 'unsupported_version' ||
    loadState === 'payload_too_large' ||
    loadState === 'reparse_point' ||
    loadState === 'io'
  const isCorrupt = loadState === 'corrupt'
  const canMutateReplicas = !isCorrupt && !isReadOnlyAbnormal

  const handleRevealDataDir = async (): Promise<void> => {
    if (!isMainWindowSyncAllowed()) return
    const startEpoch = useSyncStore.getState().lockEpoch
    try {
      await dataStoreRevealTarget('data_dir')
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(dataStoreErrorMessageKey(parseDataStoreErrorCode(error))))
      }
    }
  }

  const forcePathStyle = formKind === 's3' && allowLoopback
  const effectivePathStyle = forcePathStyle ? true : pathStyle
  const nextFormOrigin = normalizeEndpointOrigin(endpointUrl)
  const isS3ScopeChanged =
    editingId !== null &&
    formKind === 's3' &&
    (editingOrigin === null ||
      nextFormOrigin === null ||
      nextFormOrigin !== editingOrigin ||
      bucket.trim() !== editingBucket ||
      region.trim().toLowerCase() !== editingRegion.toLowerCase() ||
      effectivePathStyle !== editingPathStyle)
  const showS3ScopeChangedHint =
    editingId !== null &&
    formKind === 's3' &&
    editingHasCreds &&
    isS3ScopeChanged &&
    accessKeyIdDraft.trim().length === 0 &&
    secretAccessKeyDraft.trim().length === 0
  const showFormBucketDotWarning =
    formKind === 's3' && !effectivePathStyle && bucket.trim().includes('.')
  const nextGistOrigin =
    formKind === 'gist' ? normalizeEndpointOrigin(effectiveGistApiBaseUrl(endpointUrl)) : null
  const isGistScopeChanged =
    editingId !== null &&
    formKind === 'gist' &&
    (editingOrigin === null ||
      nextGistOrigin === null ||
      nextGistOrigin !== editingOrigin ||
      gistId.trim().toLowerCase() !== editingGistId.toLowerCase() ||
      allowLoopback !== editingAllowLoopback)
  const showGistScopeChangedHint =
    editingId !== null &&
    formKind === 'gist' &&
    editingHasCreds &&
    isGistScopeChanged &&
    accessTokenDraft.trim().length === 0

  const openAddForm = (): void => {
    if (!canMutateReplicas || panelBusy || isRunning) return
    wipeSensitiveInputs()
    setFormKind('web_dav')
    setEditingId(null)
    setEditingEnabled(true)
    setEditingOrigin(null)
    setEditingBucket('')
    setEditingRegion('')
    setEditingPathStyle(false)
    setEditingGistId('')
    setEditingAllowLoopback(false)
    setEditingHasCreds(false)
    setEditingHasSessionToken(false)
    setDisplayName('')
    setEndpointUrl('')
    setPathPrefix('')
    setAuthMode('auto')
    setAllowLoopback(false)
    setRegion('')
    setBucket('')
    setPathStyle(false)
    setGistId('')
    setClearSessionToken(false)
    setFormError(null)
    setFormProbe(null)
    setFormOpen(true)
  }

  const openEditForm = (replica: SyncReplicaDto): void => {
    if (!canMutateReplicas || panelBusy || isRunning) return
    if (replica.kind !== 'web_dav' && replica.kind !== 's3' && replica.kind !== 'gist') return
    wipeSensitiveInputs()
    const normalizedEndpoint =
      replica.kind === 'gist'
        ? effectiveGistApiBaseUrl(replica.endpointUrl)
        : replica.endpointUrl
    setFormKind(replica.kind)
    setEditingId(replica.id)
    setEditingEnabled(replica.enabled)
    setEditingOrigin(normalizeEndpointOrigin(normalizedEndpoint))
    setEditingBucket(replica.bucket ?? '')
    setEditingRegion((replica.region ?? '').toLowerCase())
    setEditingPathStyle(replica.pathStyle)
    setEditingGistId((replica.gistId ?? '').trim().toLowerCase())
    setEditingAllowLoopback(replica.allowInsecureHttpLoopback)
    setEditingHasCreds(replica.hasCredentials)
    setEditingHasSessionToken(replica.hasSessionToken)
    setDisplayName(replica.displayName)
    setEndpointUrl(normalizedEndpoint)
    setPathPrefix(replica.kind === 'gist' ? '' : replica.pathPrefix)
    setAuthMode(replica.authMode)
    setAllowLoopback(replica.allowInsecureHttpLoopback)
    setRegion(replica.region ?? '')
    setBucket(replica.bucket ?? '')
    setPathStyle(replica.pathStyle)
    setGistId(replica.gistId ?? '')
    setClearSessionToken(false)
    setFormError(null)
    setFormProbe(null)
    setFormOpen(true)
  }

  const validateCredentialsInput = (requireForBasicDigest: boolean): string | null => {
    if (authMode === 'none') return null
    const u = usernameDraft.trim()
    const p = passwordDraft
    if ((u.length > 0) !== (p.length > 0)) {
      return t('syncBackup.replicaValHalfCredentials')
    }
    if (editingId !== null && editingHasCreds && u.length === 0 && p.length === 0) {
      const nextOrigin = normalizeEndpointOrigin(endpointUrl)
      if (editingOrigin === null || nextOrigin === null || nextOrigin !== editingOrigin) {
        return t('syncBackup.replicaValOriginChangedCreds')
      }
    }
    const willHaveCreds = (u.length > 0 && p.length > 0) || (editingId !== null && editingHasCreds)
    if (
      requireForBasicDigest &&
      (authMode === 'basic' || authMode === 'digest') &&
      !willHaveCreds
    ) {
      return t('syncBackup.replicaValCredsRequired')
    }
    return null
  }

  const validateS3ConfigAndCreds = (requireFullForNew: boolean): string | null => {
    const trimmedEp = endpointUrl.trim()
    if (trimmedEp.startsWith('http://') && allowLoopback && isLoopbackHttpUrl(trimmedEp)) {
      if (!effectivePathStyle) {
        return t('syncBackup.replicaS3ValLoopbackPathStyle')
      }
    }
    if (!effectivePathStyle) {
      if (isIpLiteralHost(trimmedEp)) {
        return t('syncBackup.replicaS3ValVirtualHostIp')
      }
      if (hasNonRootPath(trimmedEp)) {
        return t('syncBackup.replicaS3ValVirtualHostBasePath')
      }
    }
    const trimmedRegion = region.trim()
    if (trimmedRegion.length === 0) {
      return t('syncBackup.replicaS3ValRegionRequired')
    }
    if (!isValidS3Region(trimmedRegion)) {
      return t('syncBackup.replicaS3ValRegionInvalid')
    }
    const trimmedBucket = bucket.trim()
    if (trimmedBucket.length === 0) {
      return t('syncBackup.replicaS3ValBucketRequired')
    }
    if (!isValidS3Bucket(trimmedBucket, effectivePathStyle)) {
      return t('syncBackup.replicaS3ValBucketInvalid')
    }
    const ak = accessKeyIdDraft.trim()
    const sk = secretAccessKeyDraft.trim()
    const tok = sessionTokenDraft.trim()
    if (clearSessionToken && tok.length > 0) {
      return t('syncBackup.replicaS3ValTokenClearConflict')
    }
    if ((ak.length > 0) !== (sk.length > 0)) {
      return t('syncBackup.replicaS3ValHalfCredentials')
    }
    if (editingId !== null && editingHasCreds && ak.length === 0 && sk.length === 0) {
      if (isS3ScopeChanged) {
        return t('syncBackup.replicaS3ValScopeChangedCreds')
      }
    }
    const willHaveCreds =
      (ak.length > 0 && sk.length > 0) || (editingId !== null && editingHasCreds)
    if (requireFullForNew && !willHaveCreds) {
      return t('syncBackup.replicaS3ValCredsRequired')
    }
    return null
  }

  const validateGistConfigAndCreds = (requireFullForNew: boolean): string | null => {
    const trimmedGistId = gistId.trim()
    if (trimmedGistId.length === 0) {
      return t('syncBackup.replicaGistValIdRequired')
    }
    if (!isValidGistId(trimmedGistId)) {
      return t('syncBackup.replicaGistValIdInvalid')
    }
    const hasPat = accessTokenDraft.trim().length > 0
    if (editingId !== null && editingHasCreds && !hasPat && isGistScopeChanged) {
      return t('syncBackup.replicaGistValScopeChangedCreds')
    }
    const willHaveCreds = hasPat || (editingId !== null && editingHasCreds)
    if (requireFullForNew && !willHaveCreds) {
      return t('syncBackup.replicaGistValPatRequired')
    }
    return null
  }

  const validateEndpointInput = (): string | null => {
    const trimmed =
      formKind === 'gist' ? effectiveGistApiBaseUrl(endpointUrl) : endpointUrl.trim()
    if (trimmed.length === 0) return t('syncBackup.replicaValEndpointRequired')
    const lower = trimmed.toLowerCase()
    if (lower.startsWith('https://')) return null
    if (lower.startsWith('http://') && allowLoopback && isLoopbackHttpUrl(trimmed)) {
      return null
    }
    return t('syncBackup.replicaValEndpointScheme')
  }

  const handleSaveForm = async (): Promise<void> => {
    if (panelBusy || isRunning || !canMutateReplicas || !isMainWindowSyncAllowed()) return
    setFormError(null)
    setPanelError(null)
    setPanelNotice(null)

    if (displayName.trim().length === 0) {
      setFormError(t('syncBackup.replicaValNameRequired'))
      return
    }
    const epErr = validateEndpointInput()
    if (epErr !== null) {
      setFormError(epErr)
      return
    }

    const startEpoch = useSyncStore.getState().lockEpoch
    if (formKind === 'gist') {
      const gistErr = validateGistConfigAndCreds(true)
      if (gistErr !== null) {
        setFormError(gistErr)
        return
      }
      const hasPat = accessTokenDraft.trim().length > 0
      const normalizedEndpoint = effectiveGistApiBaseUrl(endpointUrl)
      setPanelBusy(true)
      try {
        await syncReplicaUpsert({
          id: editingId,
          displayName: displayName.trim(),
          kind: 'gist',
          enabled: editingId === null ? true : editingEnabled,
          endpointUrl: normalizedEndpoint,
          pathPrefix: '',
          authMode: 'none',
          allowInsecureHttpLoopback: allowLoopback,
          gistId: gistId.trim(),
          accessToken: hasPat ? accessTokenDraft : null,
        })
        if (!isGuardValid(startEpoch) || !mountedRef.current) return
        resetAndCloseForm()
        setPanelNotice(t('syncBackup.replicaSavedNotice'))
        await refreshReplicas()
      } catch (error) {
        if (!isGuardValid(startEpoch) || !mountedRef.current) return
        if (!isAppLockedError(error)) {
          setFormError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
        }
      } finally {
        if (isGuardValid(startEpoch) && mountedRef.current) {
          setPanelBusy(false)
        }
      }
      return
    }

    if (formKind === 's3') {
      const s3Err = validateS3ConfigAndCreds(true)
      if (s3Err !== null) {
        setFormError(s3Err)
        return
      }
      const ak = accessKeyIdDraft.trim()
      const sk = secretAccessKeyDraft.trim()
      const tok = sessionTokenDraft.trim()
      const shouldClearToken = editingId !== null && editingHasSessionToken && clearSessionToken
      setPanelBusy(true)
      try {
        await syncReplicaUpsert({
          id: editingId,
          displayName: displayName.trim(),
          kind: 's3',
          enabled: editingId === null ? true : editingEnabled,
          endpointUrl: endpointUrl.trim(),
          pathPrefix: pathPrefix.trim(),
          authMode: 'auto',
          allowInsecureHttpLoopback: allowLoopback,
          region: region.trim().toLowerCase(),
          bucket: bucket.trim(),
          pathStyle: effectivePathStyle,
          accessKeyId: ak.length > 0 ? ak : null,
          secretAccessKey: sk.length > 0 ? sk : null,
          sessionToken: shouldClearToken ? null : tok.length > 0 ? tok : null,
          clearSessionToken: shouldClearToken,
        })
        if (!isGuardValid(startEpoch) || !mountedRef.current) return
        resetAndCloseForm()
        setPanelNotice(t('syncBackup.replicaSavedNotice'))
        await refreshReplicas()
      } catch (error) {
        if (!isGuardValid(startEpoch) || !mountedRef.current) return
        if (!isAppLockedError(error)) {
          setFormError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
        }
      } finally {
        if (isGuardValid(startEpoch) && mountedRef.current) {
          setPanelBusy(false)
        }
      }
      return
    }

    const credErr = validateCredentialsInput(true)
    if (credErr !== null) {
      setFormError(credErr)
      return
    }

    const u = authMode === 'none' ? '' : usernameDraft.trim()
    const p = authMode === 'none' ? '' : passwordDraft
    setPanelBusy(true)
    try {
      await syncReplicaUpsert({
        id: editingId,
        displayName: displayName.trim(),
        kind: 'web_dav',
        enabled: editingId === null ? true : editingEnabled,
        endpointUrl: endpointUrl.trim(),
        pathPrefix: pathPrefix.trim(),
        authMode,
        allowInsecureHttpLoopback: allowLoopback,
        username: u.length > 0 ? u : null,
        password: p.length > 0 ? p : null,
      })
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      resetAndCloseForm()
      setPanelNotice(t('syncBackup.replicaSavedNotice'))
      await refreshReplicas()
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setFormError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) {
        setPanelBusy(false)
      }
    }
  }

  const handleFormTestConnection = async (): Promise<void> => {
    if (formTesting || panelBusy || !isMainWindowSyncAllowed()) return
    setFormError(null)
    setFormProbe(null)
    const epErr = validateEndpointInput()
    if (epErr !== null) {
      setFormError(epErr)
      return
    }

    const startEpoch = useSyncStore.getState().lockEpoch
    if (formKind === 'gist') {
      const gistErr = validateGistConfigAndCreds(true)
      if (gistErr !== null) {
        setFormError(gistErr)
        return
      }
      const hasPat = accessTokenDraft.trim().length > 0
      const normalizedEndpoint = effectiveGistApiBaseUrl(endpointUrl)
      setFormTesting(true)
      try {
        const res = await syncReplicaTestConnection({
          replicaId: editingId,
          kind: 'gist',
          endpointUrl: normalizedEndpoint,
          pathPrefix: '',
          allowInsecureHttpLoopback: allowLoopback,
          gistId: gistId.trim(),
          accessToken: hasPat ? accessTokenDraft : null,
        })
        if (!isGuardValid(startEpoch) || !mountedRef.current) return
        setFormProbe(res)
      } catch (error) {
        if (!isGuardValid(startEpoch) || !mountedRef.current) return
        if (!isAppLockedError(error)) {
          setFormError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
        }
      } finally {
        if (isGuardValid(startEpoch) && mountedRef.current) {
          setFormTesting(false)
        }
      }
      return
    }

    if (formKind === 's3') {
      const s3Err = validateS3ConfigAndCreds(true)
      if (s3Err !== null) {
        setFormError(s3Err)
        return
      }
      const ak = accessKeyIdDraft.trim()
      const sk = secretAccessKeyDraft.trim()
      const tok = sessionTokenDraft.trim()
      const shouldClearToken = editingId !== null && editingHasSessionToken && clearSessionToken
      setFormTesting(true)
      try {
        const res = await syncReplicaTestConnection({
          replicaId: editingId,
          kind: 's3',
          endpointUrl: endpointUrl.trim(),
          pathPrefix: pathPrefix.trim(),
          allowInsecureHttpLoopback: allowLoopback,
          region: region.trim().toLowerCase(),
          bucket: bucket.trim(),
          pathStyle: effectivePathStyle,
          accessKeyId: ak.length > 0 ? ak : null,
          secretAccessKey: sk.length > 0 ? sk : null,
          sessionToken: shouldClearToken ? null : tok.length > 0 ? tok : null,
          clearSessionToken: shouldClearToken,
        })
        if (!isGuardValid(startEpoch) || !mountedRef.current) return
        setFormProbe(res)
      } catch (error) {
        if (!isGuardValid(startEpoch) || !mountedRef.current) return
        if (!isAppLockedError(error)) {
          setFormError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
        }
      } finally {
        if (isGuardValid(startEpoch) && mountedRef.current) {
          setFormTesting(false)
        }
      }
      return
    }

    const credErr = validateCredentialsInput(false)
    if (credErr !== null) {
      setFormError(credErr)
      return
    }

    const u = authMode === 'none' ? '' : usernameDraft.trim()
    const p = authMode === 'none' ? '' : passwordDraft
    setFormTesting(true)
    try {
      const res = await syncReplicaTestConnection({
        replicaId: editingId,
        kind: 'web_dav',
        endpointUrl: endpointUrl.trim(),
        pathPrefix: pathPrefix.trim(),
        authMode,
        allowInsecureHttpLoopback: allowLoopback,
        username: u.length > 0 ? u : null,
        password: p.length > 0 ? p : null,
      })
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      setFormProbe(res)
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setFormError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) {
        setFormTesting(false)
      }
    }
  }

  const handleReplicaTestConnection = async (replicaId: string): Promise<void> => {
    if (testingReplicaId !== null || panelBusy || !isMainWindowSyncAllowed()) return
    setPanelError(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    setTestingReplicaId(replicaId)
    try {
      const res = await syncReplicaTestConnection({ replicaId })
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      setReplicaProbes((prev) => ({ ...prev, [replicaId]: res }))
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) {
        setTestingReplicaId(null)
      }
    }
  }

  const handleToggleEnabled = async (
    replicaId: string,
    enabled: boolean,
  ): Promise<void> => {
    if (panelBusy || isRunning || !canMutateReplicas || !isMainWindowSyncAllowed()) return
    setPanelError(null)
    setPanelNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    setPanelBusy(true)
    try {
      const next = await syncReplicaSetEnabled(replicaId, enabled)
      if (!isGuardValid(startEpoch)) return
      if (isSyncReplicasListDto(next)) {
        useSyncStore.getState().setReplicasSnapshot(next)
      }
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) {
        setPanelBusy(false)
      }
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    const target = deletingReplica
    if (target === null || panelBusy || isRunning || !isMainWindowSyncAllowed()) return
    setDeletingReplica(null)
    setPanelError(null)
    setPanelNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    setPanelBusy(true)
    try {
      const next = await syncReplicaDelete(target.id)
      if (!isGuardValid(startEpoch)) return
      if (isSyncReplicasListDto(next)) {
        useSyncStore.getState().setReplicasSnapshot(next)
      }
      if (!mountedRef.current) return
      if (editingId === target.id) {
        resetAndCloseForm()
      }
      setReplicaProbes((prev) => {
        const copy = { ...prev }
        delete copy[target.id]
        return copy
      })
      setPanelNotice(t('syncBackup.replicaDeletedNotice'))
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) {
        setPanelBusy(false)
      }
    }
  }

  const handleRunNow = async (): Promise<void> => {
    if (
      panelBusy ||
      isRunning ||
      paused ||
      !canMutateReplicas ||
      replicas.length === 0 ||
      !isMainWindowSyncAllowed()
    ) {
      return
    }
    setPanelError(null)
    setPanelNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setSyncRunning(true)
    try {
      const result = await syncRunNow(null)
      if (!isGuardValid(startEpoch)) return
      if (mountedRef.current && result.errorCode !== null) {
        setPanelError(t(syncAdapterErrorMessageKey(result.errorCode)))
      }
      await refreshReplicas()
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      onAfterSyncRun?.()
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setSyncRunning(false)
      }
    }
  }

  const handleTogglePaused = async (): Promise<void> => {
    if (panelBusy || !canMutateReplicas || !isMainWindowSyncAllowed()) return
    setPanelError(null)
    setPanelNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    setPanelBusy(true)
    try {
      const next = await syncSetPaused(!paused)
      if (!isGuardValid(startEpoch)) return
      if (isSyncReplicasListDto(next)) {
        useSyncStore.getState().setReplicasSnapshot(next)
      }
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) {
        setPanelBusy(false)
      }
    }
  }

  const handleConfirmResetReplicasCorrupt = async (confirmation: string): Promise<void> => {
    if (panelBusy || isRunning || !isMainWindowSyncAllowed()) return
    setResetDialogOpen(false)
    setPanelError(null)
    setPanelNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    setPanelBusy(true)
    try {
      const res = await syncReplicasResetCorrupt(confirmation)
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      setLastResetBackupFile(res.backupFile)
      setPanelNotice(t('syncBackup.replicasResetSuccess', { file: res.backupFile }))
      await refreshReplicas()
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(syncErrorMessageKey(parseSyncIpcError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) {
        setPanelBusy(false)
      }
    }
  }

  const hasSummary =
    snapshot !== null &&
    (snapshot.lastRunAtUnixMs !== null ||
      snapshot.lastPushedCount > 0 ||
      snapshot.lastPulledCount > 0 ||
      snapshot.lastFailedCount > 0 ||
      snapshot.lastUncommittedUploadedCount > 0 ||
      snapshot.lastRedactedSummary !== null ||
      snapshot.lastErrorCode !== null)

  const lastRunFormatted = formatTimestamp(snapshot?.lastRunAtUnixMs ?? null)

  return (
    <div className="sync-card" data-testid="sync-replicas-card">
      <div className="sync-card-head">
        <div className="sync-replica-title-group">
          <span className="settings-row-label">{t('syncBackup.replicasTitle')}</span>
          <span
            className={`sync-status-badge ${statusMeta.className}`}
            data-testid="sync-replicas-status-badge"
            data-status={effectiveStatus}
          >
            <StatusIcon kind={statusMeta.kind} />
            <span>{t(statusMeta.labelKey)}</span>
          </span>
        </div>
        <div className="sync-action-row">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="sync-run-now-btn"
            disabled={panelBusy || isRunning || paused || !canMutateReplicas || replicas.length === 0}
            onClick={() => {
              void handleRunNow()
            }}
          >
            <RefreshCw size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>
              {isRunning ? t('syncBackup.replicaRunning') : t('syncBackup.replicaRunNow')}
            </span>
          </button>
          <button
            type="button"
            className="btn"
            data-testid="sync-pause-toggle-btn"
            disabled={panelBusy || !canMutateReplicas}
            onClick={() => {
              void handleTogglePaused()
            }}
          >
            {paused ? (
              <Play size={14} strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <Pause size={14} strokeWidth={1.5} aria-hidden="true" />
            )}
            <span>
              {paused ? t('syncBackup.replicaResume') : t('syncBackup.replicaPause')}
            </span>
          </button>
          <button
            type="button"
            className="btn"
            data-testid="sync-replicas-refresh-btn"
            disabled={panelBusy || isRunning}
            onClick={() => {
              void refreshReplicas()
            }}
          >
            <span>{t('syncBackup.refresh')}</span>
          </button>
        </div>
      </div>

      <p className="settings-description">{t('syncBackup.replicasSubtitle')}</p>

      {panelError !== null && (
        <p className="settings-field-error" role="alert" data-testid="sync-replicas-error">
          {panelError}
        </p>
      )}
      {panelNotice !== null && (
        <p className="settings-status-line" data-testid="sync-replicas-notice">
          {panelNotice}
        </p>
      )}

      {/* 重置损坏副本配置成功后展示 backupFile 与打开数据目录按钮 */}
      {lastResetBackupFile !== null && (
        <div
          className="sync-banner is-ok"
          role="status"
          data-testid="sync-replicas-reset-result"
        >
          <p className="sync-banner-text">
            {t('syncBackup.replicasResetSuccess', { file: lastResetBackupFile })}
          </p>
          <button
            type="button"
            className="btn"
            data-testid="sync-replicas-reset-open-dir"
            onClick={() => {
              void handleRevealDataDir()
            }}
          >
            <FolderOpen size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{t('syncBackup.openDataDir')}</span>
          </button>
        </div>
      )}

      {/* sync_replicas.json 未来版本：只读保护，禁用/隐藏重置按钮 */}
      {loadState === 'unsupported_version' && (
        <div
          className="sync-banner is-danger"
          role="alert"
          data-testid="sync-replicas-unsupported-banner"
        >
          <ShieldAlert size={16} strokeWidth={1.5} aria-hidden="true" />
          <p className="sync-banner-text">
            {t('syncBackup.replicasUnsupportedVersionBanner', {
              version: snapshot?.unsupportedVersion ?? '—',
            })}
          </p>
          <button
            type="button"
            className="btn"
            data-testid="sync-replicas-unsupported-open-dir"
            onClick={() => {
              void handleRevealDataDir()
            }}
          >
            <FolderOpen size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{t('syncBackup.openDataDir')}</span>
          </button>
        </div>
      )}

      {/* sync_replicas.json 损坏：确认词 RESET / 重置 备份并重置 */}
      {isCorrupt && (
        <div
          className="sync-banner is-danger"
          role="alert"
          data-testid="sync-replicas-corrupt-banner"
        >
          <AlertTriangle size={16} strokeWidth={1.5} aria-hidden="true" />
          <p className="sync-banner-text">{t('syncBackup.replicasCorruptBanner')}</p>
          <div className="sync-action-row">
            <button
              type="button"
              className="btn"
              data-testid="sync-replicas-corrupt-open-dir"
              onClick={() => {
                void handleRevealDataDir()
              }}
            >
              <FolderOpen size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>{t('syncBackup.openDataDir')}</span>
            </button>
            <button
              type="button"
              className="btn sync-danger-btn"
              data-testid="sync-replicas-reset-corrupt-btn"
              disabled={panelBusy || isRunning}
              onClick={() => setResetDialogOpen(true)}
            >
              {t('syncBackup.replicasResetCorruptAction')}
            </button>
          </div>
        </div>
      )}

      {/* 其他异常态：payload_too_large / reparse_point / io，只读保护禁重置 */}
      {(loadState === 'payload_too_large' ||
        loadState === 'reparse_point' ||
        loadState === 'io') && (
        <div
          className="sync-banner is-danger"
          role="alert"
          data-testid="sync-replicas-abnormal-banner"
        >
          <ShieldAlert size={16} strokeWidth={1.5} aria-hidden="true" />
          <p className="sync-banner-text">
            {t('syncBackup.replicasAbnormalBanner', { state: loadState })}
          </p>
          <button
            type="button"
            className="btn"
            data-testid="sync-replicas-abnormal-open-dir"
            onClick={() => {
              void handleRevealDataDir()
            }}
          >
            <FolderOpen size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{t('syncBackup.openDataDir')}</span>
          </button>
        </div>
      )}

      {/* 显式告警横幅 */}
      {snapshot?.vaultLockedSkippedCredentials && (
        <div
          className="sync-banner"
          role="alert"
          data-testid="sync-alert-vault-locked-skipped"
        >
          <Lock size={16} strokeWidth={1.5} aria-hidden="true" />
          <p className="sync-banner-text">
            {t('syncBackup.replicaAlertVaultLockedSkipped')}
          </p>
        </div>
      )}

      {snapshot?.credentialSyncRemoteOverride && (
        <div
          className="sync-banner"
          role="alert"
          data-testid="sync-alert-cred-sync-override"
        >
          <AlertTriangle size={16} strokeWidth={1.5} aria-hidden="true" />
          <p className="sync-banner-text">
            {t('syncBackup.replicaAlertCredSyncRemoteOverride')}
          </p>
        </div>
      )}

      {snapshot?.overlapStatus === 'gist_delayed_only' && (
        <div
          className="sync-banner"
          role="alert"
          data-testid="sync-alert-overlap-gist-delayed"
        >
          <AlertTriangle size={16} strokeWidth={1.5} aria-hidden="true" />
          <p className="sync-banner-text">
            {t('syncBackup.replicaAlertOverlapGistDelayed')}
          </p>
        </div>
      )}

      {snapshot?.overlapStatus === 'no_common_auto_replica' && (
        <div
          className="sync-banner is-danger"
          role="alert"
          data-testid="sync-alert-overlap-no-common"
        >
          <AlertTriangle size={16} strokeWidth={1.5} aria-hidden="true" />
          <p className="sync-banner-text">
            {t('syncBackup.replicaAlertOverlapNoCommon')}
          </p>
        </div>
      )}

      {snapshot !== null && snapshot.remoteSpaceIssue !== 'none' && (
        <div
          className="sync-banner is-danger"
          role="alert"
          data-testid={`sync-alert-remote-space-${snapshot.remoteSpaceIssue}`}
        >
          <ShieldAlert size={16} strokeWidth={1.5} aria-hidden="true" />
          <p className="sync-banner-text">
            {snapshot.remoteSpaceIssue === 'corrupt_or_wrong_key' &&
              t('syncBackup.replicaAlertSpaceCorrupt')}
            {snapshot.remoteSpaceIssue === 'unsupported_version' &&
              t('syncBackup.replicaAlertSpaceUnsupported')}
            {snapshot.remoteSpaceIssue === 'epoch_rollback' &&
              t('syncBackup.replicaAlertSpaceEpochRollback')}
            {snapshot.remoteSpaceIssue === 'key_epoch_upgrade_required' &&
              t('syncBackup.replicaAlertSpaceEpochUpgrade')}
          </p>
        </div>
      )}

      {/* 最近同步摘要计数 */}
      {hasSummary && snapshot !== null && (
        <div className="sync-summary-bar" data-testid="sync-replicas-summary">
          <div className="sync-action-row">
            <span data-testid="sync-replicas-summary-counts">
              {t('syncBackup.replicaSummaryCounts', {
                pushed: snapshot.lastPushedCount,
                pulled: snapshot.lastPulledCount,
                failed: snapshot.lastFailedCount,
                uncommitted: snapshot.lastUncommittedUploadedCount,
              })}
            </span>
            <span className="settings-description">
              {lastRunFormatted !== null
                ? t('syncBackup.replicaLastRunAt', { time: lastRunFormatted })
                : t('syncBackup.replicaNeverSynced')}
            </span>
          </div>
          {snapshot.lastErrorCode !== null && (
            <p className="sync-danger-text" data-testid="sync-replicas-last-error">
              {t('syncBackup.replicaLastError', {
                error: t(syncAdapterErrorMessageKey(snapshot.lastErrorCode)),
              })}
            </p>
          )}
          {snapshot.lastRedactedSummary !== null && (
            <p
              className="settings-description sync-mono"
              data-testid="sync-replicas-redacted-summary"
            >
              {t('syncBackup.replicaSummaryLine', {
                summary: snapshot.lastRedactedSummary,
              })}
              {snapshot.lastErrorCode === 'app_locked'
                ? ` ${t('syncBackup.replicaSummaryPreviousCompleted')}`
                : ''}
            </p>
          )}
        </div>
      )}

      {/* 副本列表 */}
      {canMutateReplicas && (
        <>
          {replicas.length === 0 ? (
            <p className="settings-description" data-testid="sync-replicas-empty">
              {t('syncBackup.replicasEmpty')}
            </p>
          ) : (
            <ul className="sync-replica-list" data-testid="sync-replicas-list">
              {replicas.map((replica) => {
                const syncTime = formatTimestamp(replica.lastSyncAtUnixMs)
                const probe = replicaProbes[replica.id]
                return (
                  <li
                    key={replica.id}
                    className="sync-replica-item"
                    data-testid={`sync-replica-item-${replica.id}`}
                  >
                    <div className="sync-replica-head">
                      <div className="sync-replica-title-group">
                        <span className="sync-replica-name">{replica.displayName}</span>
                        <span className="sync-badge" data-testid={`sync-replica-kind-${replica.id}`}>
                          {t(replicaKindLabelKey(replica.kind))}
                        </span>
                        <span
                          className={`sync-badge ${replica.hasCredentials ? 'is-ok' : 'is-muted'}`}
                          data-testid={`sync-replica-creds-${replica.id}`}
                        >
                          {replica.hasCredentials
                            ? t('syncBackup.replicaHasCredentials')
                            : t('syncBackup.replicaNoCredentials')}
                        </span>
                        {replica.kind === 'gist' && (
                          <span
                            className="sync-badge is-warn"
                            data-testid={`sync-replica-delayed-${replica.id}`}
                          >
                            {t('syncBackup.replicaDelayedBadge')}
                          </span>
                        )}
                        {replica.kind === 's3' && (
                          <span
                            className="sync-badge"
                            data-testid={`sync-replica-path-style-${replica.id}`}
                          >
                            {replica.pathStyle
                              ? t('syncBackup.replicaS3PathStyleBadge')
                              : t('syncBackup.replicaS3VirtualHostBadge')}
                          </span>
                        )}
                        {replica.kind === 's3' && replica.hasSessionToken && (
                          <span
                            className="sync-badge is-warn"
                            data-testid={`sync-replica-session-token-${replica.id}`}
                          >
                            {t('syncBackup.replicaS3HasSessionToken')}
                          </span>
                        )}
                      </div>
                      <label className="settings-switch">
                        <input
                          type="checkbox"
                          role="switch"
                          className="settings-switch-input"
                          checked={replica.enabled}
                          disabled={panelBusy || isRunning}
                          aria-label={t('syncBackup.replicaEnableToggleLabel', {
                            name: replica.displayName,
                          })}
                          data-testid={`sync-replica-toggle-${replica.id}`}
                          onChange={(e) => {
                            void handleToggleEnabled(replica.id, e.target.checked)
                          }}
                        />
                        <span className="settings-switch-track" aria-hidden="true" />
                      </label>
                    </div>

                    <dl className="sync-replica-meta">
                      <div>
                        <dt>{t('syncBackup.replicaEndpointLabel')}</dt>
                        <dd className="sync-mono">{replica.endpointUrl}</dd>
                      </div>
                      {replica.kind === 's3' && replica.bucket !== null && (
                        <div>
                          <dt>{t('syncBackup.replicaS3BucketLabel')}</dt>
                          <dd className="sync-mono" data-testid={`sync-replica-bucket-${replica.id}`}>
                            {replica.bucket}
                          </dd>
                        </div>
                      )}
                      {replica.kind === 's3' && replica.region !== null && (
                        <div>
                          <dt>{t('syncBackup.replicaS3RegionLabel')}</dt>
                          <dd className="sync-mono" data-testid={`sync-replica-region-${replica.id}`}>
                            {replica.region}
                          </dd>
                        </div>
                      )}
                      {replica.kind === 'gist' &&
                        replica.gistId != null &&
                        replica.gistId.length > 0 && (
                          <div>
                            <dt>{t('syncBackup.replicaGistIdLabel')}</dt>
                            <dd className="sync-mono" data-testid={`sync-replica-gist-id-${replica.id}`}>
                              {replica.gistId}
                            </dd>
                          </div>
                        )}
                      {replica.kind !== 'gist' && replica.pathPrefix.length > 0 && (
                        <div>
                          <dt>{t('syncBackup.replicaPrefixLabel')}</dt>
                          <dd className="sync-mono">{replica.pathPrefix}</dd>
                        </div>
                      )}
                      <div>
                        <dt>{t('syncBackup.replicaAuthLabel')}</dt>
                        <dd data-testid={`sync-replica-auth-${replica.id}`}>
                          {replica.kind === 's3'
                            ? t('syncBackup.replicaAuthSigV4')
                            : replica.kind === 'gist'
                              ? t('syncBackup.replicaAuthBearerPat')
                              : t(authModeLabelKey(replica.authMode))}
                        </dd>
                      </div>
                      <div>
                        <dt>{t('syncBackup.replicaFingerprintLabel')}</dt>
                        <dd className="sync-mono">{replica.fingerprint}</dd>
                      </div>
                      <div>
                        <dt>{t('syncBackup.replicaLastSyncLabel')}</dt>
                        <dd>{syncTime ?? t('syncBackup.replicaNeverSynced')}</dd>
                      </div>
                    </dl>

                    {replica.kind === 's3' &&
                      !replica.pathStyle &&
                      (replica.bucketContainsDot || (replica.bucket?.includes('.') ?? false)) && (
                        <p
                          className="sync-warning-text"
                          data-testid={`sync-replica-bucket-dot-${replica.id}`}
                        >
                          {t('syncBackup.replicaS3BucketDotWarning')}
                        </p>
                      )}

                    {replica.lastCapabilities !== null && (
                      <CapabilityTags
                        caps={replica.lastCapabilities}
                        testIdPrefix={`sync-replica-${replica.id}`}
                      />
                    )}

                    {replica.lastErrorCode !== null && (
                      <p
                        className="sync-danger-text"
                        data-testid={`sync-replica-error-${replica.id}`}
                      >
                        {t('syncBackup.replicaLastError', {
                          error: t(syncAdapterErrorMessageKey(replica.lastErrorCode)),
                        })}
                      </p>
                    )}

                    {probe !== undefined && (
                      <ProbeResultBox
                        probe={probe}
                        testId={`sync-replica-probe-${replica.id}`}
                      />
                    )}

                    <div className="sync-action-row">
                      <button
                        type="button"
                        className="btn"
                        data-testid={`sync-replica-test-${replica.id}`}
                        disabled={testingReplicaId !== null || panelBusy}
                        onClick={() => {
                          void handleReplicaTestConnection(replica.id)
                        }}
                      >
                        {testingReplicaId === replica.id
                          ? t('syncBackup.replicaTesting')
                          : t('syncBackup.replicaTestButton')}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        data-testid={`sync-replica-edit-${replica.id}`}
                        disabled={
                          panelBusy ||
                          isRunning ||
                          (replica.kind !== 'web_dav' &&
                            replica.kind !== 's3' &&
                            replica.kind !== 'gist')
                        }
                        onClick={() => openEditForm(replica)}
                      >
                        {t('syncBackup.replicaEditButton')}
                      </button>
                      <button
                        type="button"
                        className="btn sync-danger-btn"
                        data-testid={`sync-replica-delete-${replica.id}`}
                        disabled={panelBusy || isRunning}
                        onClick={() => setDeletingReplica(replica)}
                      >
                        {t('syncBackup.replicaDeleteButton')}
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}

          {/* 添加按钮 */}
          {!formOpen && (
            <div className="sync-action-row">
              <button
                type="button"
                className="btn"
                data-testid="sync-replica-add-btn"
                disabled={panelBusy || isRunning}
                onClick={openAddForm}
              >
                <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
                <span>{t('syncBackup.replicasAddButton')}</span>
              </button>
            </div>
          )}

          {/* 添加 / 编辑表单 */}
          {formOpen && (
            <div className="sync-subpanel" data-testid="sync-replica-form">
              <strong className="sync-subhead">
                {editingId === null
                  ? t('syncBackup.replicaFormAddTitle')
                  : t('syncBackup.replicaFormEditTitle')}
              </strong>

              {formError !== null && (
                <p
                  className="settings-field-error"
                  role="alert"
                  data-testid="sync-replica-form-error"
                >
                  {formError}
                </p>
              )}

              <div className="sync-inline-fields">
                <div className="field sync-field-full">
                  <label className="field-label" htmlFor={`${idSeed}-rep-kind`}>
                    {t('syncBackup.replicaKindLabel')}
                  </label>
                  <select
                    id={`${idSeed}-rep-kind`}
                    className="input sync-select"
                    value={formKind}
                    disabled={editingId !== null}
                    data-testid="sync-replica-kind-select"
                    onChange={(e) => {
                      const nextKind = e.target.value as 'web_dav' | 's3' | 'gist'
                      wipeSensitiveInputs()
                      setFormKind(nextKind)
                      setClearSessionToken(false)
                      setFormError(null)
                      setFormProbe(null)
                    }}
                  >
                    <option value="web_dav">{t('syncBackup.replicaKindWebDav')}</option>
                    <option value="s3">{t('syncBackup.replicaKindS3Option')}</option>
                    <option value="gist">{t('syncBackup.replicaKindGistOption')}</option>
                  </select>
                </div>
                <div className="field sync-field-full">
                  <label className="field-label" htmlFor={`${idSeed}-rep-name`}>
                    {t('syncBackup.replicaDisplayNameLabel')}
                  </label>
                  <input
                    id={`${idSeed}-rep-name`}
                    className="input"
                    type="text"
                    value={displayName}
                    placeholder={t('syncBackup.replicaDisplayNamePlaceholder')}
                    data-testid="sync-replica-name-input"
                    onChange={(e) => setDisplayName(e.target.value)}
                  />
                </div>
              </div>
              {editingId !== null && (
                <p className="settings-description" data-testid="sync-replica-kind-locked-hint">
                  {t('syncBackup.replicaKindLockedHint')}
                </p>
              )}

              {formKind === 'web_dav' && (
                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-rep-auth`}>
                    {t('syncBackup.replicaAuthLabel')}
                  </label>
                  <select
                    id={`${idSeed}-rep-auth`}
                    className="input sync-select"
                    value={authMode}
                    data-testid="sync-replica-auth-select"
                    onChange={(e) => {
                      const nextMode = e.target.value as ReplicaAuthMode
                      setAuthMode(nextMode)
                      setFormError(null)
                      if (nextMode === 'none') {
                        wipeSensitiveInputs()
                      }
                    }}
                  >
                    <option value="auto">{t('syncBackup.replicaAuthAuto')}</option>
                    <option value="basic">{t('syncBackup.replicaAuthBasic')}</option>
                    <option value="digest">{t('syncBackup.replicaAuthDigest')}</option>
                    <option value="none">{t('syncBackup.replicaAuthNone')}</option>
                  </select>
                </div>
              )}

              <div className="field">
                <label className="field-label" htmlFor={`${idSeed}-rep-url`}>
                  {formKind === 'gist'
                    ? t('syncBackup.replicaGistApiBaseUrlLabel')
                    : t('syncBackup.replicaEndpointLabel')}
                </label>
                <input
                  id={`${idSeed}-rep-url`}
                  className="input sync-mono"
                  type="url"
                  value={endpointUrl}
                  placeholder={
                    formKind === 's3'
                      ? t('syncBackup.replicaS3EndpointPlaceholder')
                      : formKind === 'gist'
                        ? t('syncBackup.replicaGistApiBaseUrlPlaceholder')
                        : t('syncBackup.replicaEndpointPlaceholder')
                  }
                  data-testid="sync-replica-endpoint-input"
                  onChange={(e) => {
                    setEndpointUrl(e.target.value)
                    setFormError(null)
                  }}
                />
              </div>

              {formKind === 'gist' && (
                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-rep-gist-id`}>
                    {t('syncBackup.replicaGistIdLabel')}
                  </label>
                  <input
                    id={`${idSeed}-rep-gist-id`}
                    className="input sync-mono"
                    type="text"
                    autoComplete="off"
                    value={gistId}
                    placeholder={t('syncBackup.replicaGistIdPlaceholder')}
                    data-testid="sync-replica-gist-id-input"
                    onChange={(e) => {
                      setGistId(e.target.value)
                      setFormError(null)
                    }}
                  />
                </div>
              )}

              {formKind === 's3' && (
                <div className="sync-inline-fields">
                  <div className="field">
                    <label className="field-label" htmlFor={`${idSeed}-rep-bucket`}>
                      {t('syncBackup.replicaS3BucketLabel')}
                    </label>
                    <input
                      id={`${idSeed}-rep-bucket`}
                      className="input sync-mono"
                      type="text"
                      value={bucket}
                      placeholder={t('syncBackup.replicaS3BucketPlaceholder')}
                      data-testid="sync-replica-bucket-input"
                      onChange={(e) => {
                        setBucket(e.target.value)
                        setFormError(null)
                      }}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor={`${idSeed}-rep-region`}>
                      {t('syncBackup.replicaS3RegionLabel')}
                    </label>
                    <input
                      id={`${idSeed}-rep-region`}
                      className="input sync-mono"
                      type="text"
                      value={region}
                      placeholder={t('syncBackup.replicaS3RegionPlaceholder')}
                      data-testid="sync-replica-region-input"
                      onChange={(e) => {
                        setRegion(e.target.value)
                        setFormError(null)
                      }}
                    />
                  </div>
                </div>
              )}

              {formKind !== 'gist' && (
                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-rep-prefix`}>
                    {t('syncBackup.replicaPathPrefixLabel')}
                  </label>
                  <input
                    id={`${idSeed}-rep-prefix`}
                    className="input sync-mono"
                    type="text"
                    value={pathPrefix}
                    placeholder={t('syncBackup.replicaPathPrefixPlaceholder')}
                    data-testid="sync-replica-prefix-input"
                    onChange={(e) => setPathPrefix(e.target.value)}
                  />
                </div>
              )}

              {formKind === 's3' && (
                <>
                  <label className="checkbox-item sync-check-row">
                    <input
                      type="checkbox"
                      checked={effectivePathStyle}
                      disabled={forcePathStyle}
                      data-testid="sync-replica-path-style-checkbox"
                      onChange={(e) => {
                        setPathStyle(e.target.checked)
                        setFormError(null)
                      }}
                    />
                    <span>{t('syncBackup.replicaS3PathStyleLabel')}</span>
                  </label>
                  {forcePathStyle && (
                    <p
                      className="settings-description"
                      data-testid="sync-replica-path-style-forced-hint"
                    >
                      {t('syncBackup.replicaS3PathStyleForcedHint')}
                    </p>
                  )}
                  {showFormBucketDotWarning && (
                    <p
                      className="sync-warning-text"
                      role="note"
                      data-testid="sync-replica-s3-bucket-dot-warning"
                    >
                      {t('syncBackup.replicaS3BucketDotWarning')}
                    </p>
                  )}
                </>
              )}

              <label className="checkbox-item sync-check-row">
                <input
                  type="checkbox"
                  checked={allowLoopback}
                  data-testid="sync-replica-loopback-checkbox"
                  onChange={(e) => {
                    const checked = e.target.checked
                    setAllowLoopback(checked)
                    setFormError(null)
                  }}
                />
                <span>{t('syncBackup.replicaAllowLoopbackLabel')}</span>
              </label>
              <p className="settings-description">
                {t('syncBackup.replicaAllowLoopbackHint')}
              </p>

              {formKind === 's3' ? (
                <>
                  <p className="settings-description">
                    {t('syncBackup.replicaS3AuthSchemeHint')}
                  </p>
                  {editingId !== null && (
                    <p className="settings-description" data-testid="sync-replica-creds-hint">
                      {t('syncBackup.replicaS3CredentialsEditHint')}
                    </p>
                  )}
                  {showS3ScopeChangedHint && (
                    <p
                      className="sync-warning-text"
                      role="alert"
                      data-testid="sync-replica-s3-scope-changed-hint"
                    >
                      {t('syncBackup.replicaS3ValScopeChangedCreds')}
                    </p>
                  )}
                  <div className="sync-inline-fields">
                    <div className="field">
                      <label className="field-label" htmlFor={`${idSeed}-rep-ak`}>
                        {t('syncBackup.replicaS3AccessKeyIdLabel')}
                      </label>
                      <input
                        ref={accessKeyIdInputRef}
                        id={`${idSeed}-rep-ak`}
                        className="input sync-mono"
                        type="text"
                        autoComplete="off"
                        value={accessKeyIdDraft}
                        placeholder={
                          editingId !== null && editingHasCreds
                            ? t('syncBackup.replicaS3AccessKeyIdPlaceholderKeep')
                            : t('syncBackup.replicaS3AccessKeyIdPlaceholderNew')
                        }
                        data-testid="sync-replica-access-key-input"
                        onChange={(e) => {
                          setAccessKeyIdDraft(e.target.value)
                          setFormError(null)
                        }}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor={`${idSeed}-rep-sk`}>
                        {t('syncBackup.replicaS3SecretAccessKeyLabel')}
                      </label>
                      <input
                        ref={secretAccessKeyInputRef}
                        id={`${idSeed}-rep-sk`}
                        className="input sync-mono"
                        type="password"
                        autoComplete="new-password"
                        value={secretAccessKeyDraft}
                        placeholder={
                          editingId !== null && editingHasCreds
                            ? t('syncBackup.replicaS3SecretAccessKeyPlaceholderKeep')
                            : t('syncBackup.replicaS3SecretAccessKeyPlaceholderNew')
                        }
                        data-testid="sync-replica-secret-key-input"
                        onChange={(e) => {
                          setSecretAccessKeyDraft(e.target.value)
                          setFormError(null)
                        }}
                      />
                    </div>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor={`${idSeed}-rep-tok`}>
                      {t('syncBackup.replicaS3SessionTokenLabel')}
                    </label>
                    <input
                      ref={sessionTokenInputRef}
                      id={`${idSeed}-rep-tok`}
                      className="input sync-mono"
                      type="password"
                      autoComplete="new-password"
                      disabled={clearSessionToken}
                      value={sessionTokenDraft}
                      placeholder={
                        editingId !== null && editingHasSessionToken
                          ? t('syncBackup.replicaS3SessionTokenPlaceholderKeep')
                          : t('syncBackup.replicaS3SessionTokenPlaceholderNew')
                      }
                      data-testid="sync-replica-session-token-input"
                      onChange={(e) => {
                        setSessionTokenDraft(e.target.value)
                        setFormError(null)
                      }}
                    />
                  </div>
                  {editingId !== null && editingHasCreds && editingHasSessionToken && (
                    <>
                      <label className="checkbox-item sync-check-row">
                        <input
                          type="checkbox"
                          checked={clearSessionToken}
                          data-testid="sync-replica-clear-session-token-checkbox"
                          onChange={(e) => {
                            const checked = e.target.checked
                            setClearSessionToken(checked)
                            if (checked) {
                              setSessionTokenDraft('')
                              if (sessionTokenInputRef.current !== null) {
                                sessionTokenInputRef.current.value = ''
                              }
                            }
                            setFormError(null)
                          }}
                        />
                        <span>{t('syncBackup.replicaS3ClearSessionTokenLabel')}</span>
                      </label>
                      <p className="settings-description">
                        {t('syncBackup.replicaS3ClearSessionTokenHint')}
                      </p>
                    </>
                  )}
                </>
              ) : formKind === 'gist' ? (
                <>
                  <p className="settings-description">
                    {t('syncBackup.replicaGistAuthSchemeHint')}
                  </p>
                  <p className="settings-description" data-testid="sync-replica-gist-delayed-hint">
                    {t('syncBackup.replicaGistDelayedHint')}
                  </p>
                  {editingId !== null && (
                    <p className="settings-description" data-testid="sync-replica-creds-hint">
                      {t('syncBackup.replicaGistCredentialsEditHint')}
                    </p>
                  )}
                  {showGistScopeChangedHint && (
                    <p
                      className="sync-warning-text"
                      role="alert"
                      data-testid="sync-replica-gist-scope-changed-hint"
                    >
                      {t('syncBackup.replicaGistValScopeChangedCreds')}
                    </p>
                  )}
                  <div className="field">
                    <label className="field-label" htmlFor={`${idSeed}-rep-pat`}>
                      {t('syncBackup.replicaGistPatLabel')}
                    </label>
                    <input
                      ref={accessTokenInputRef}
                      id={`${idSeed}-rep-pat`}
                      className="input sync-mono"
                      type="password"
                      autoComplete="new-password"
                      value={accessTokenDraft}
                      placeholder={
                        editingId !== null && editingHasCreds
                          ? t('syncBackup.replicaGistPatPlaceholderKeep')
                          : t('syncBackup.replicaGistPatPlaceholderNew')
                      }
                      data-testid="sync-replica-access-token-input"
                      onChange={(e) => {
                        setAccessTokenDraft(e.target.value)
                        setFormError(null)
                      }}
                    />
                  </div>
                </>
              ) : authMode === 'none' ? (
                <p className="sync-warning-text" data-testid="sync-replica-auth-none-hint">
                  {t('syncBackup.replicaAuthNoneHint')}
                </p>
              ) : (
                <>
                  {editingId !== null && (
                    <p className="settings-description" data-testid="sync-replica-creds-hint">
                      {t('syncBackup.replicaCredentialsEditHint')}
                    </p>
                  )}
                  <div className="sync-inline-fields">
                    <div className="field">
                      <label className="field-label" htmlFor={`${idSeed}-rep-user`}>
                        {t('syncBackup.replicaUsernameLabel')}
                      </label>
                      <input
                        ref={usernameInputRef}
                        id={`${idSeed}-rep-user`}
                        className="input"
                        type="text"
                        autoComplete="off"
                        value={usernameDraft}
                        data-testid="sync-replica-username-input"
                        onChange={(e) => {
                          setUsernameDraft(e.target.value)
                          setFormError(null)
                        }}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor={`${idSeed}-rep-pass`}>
                        {t('syncBackup.replicaPasswordLabel')}
                      </label>
                      <input
                        ref={passwordInputRef}
                        id={`${idSeed}-rep-pass`}
                        className="input"
                        type="password"
                        autoComplete="new-password"
                        value={passwordDraft}
                        placeholder={
                          editingId !== null && editingHasCreds
                            ? t('syncBackup.replicaPasswordPlaceholderKeep')
                            : t('syncBackup.replicaPasswordPlaceholderNew')
                        }
                        data-testid="sync-replica-password-input"
                        onChange={(e) => {
                          setPasswordDraft(e.target.value)
                          setFormError(null)
                        }}
                      />
                    </div>
                  </div>
                </>
              )}

              {formProbe !== null && (
                <ProbeResultBox probe={formProbe} testId="sync-replica-form-probe" />
              )}

              <div className="sync-action-row">
                <button
                  type="button"
                  className="btn"
                  data-testid="sync-replica-form-test-btn"
                  disabled={formTesting || panelBusy}
                  onClick={() => {
                    void handleFormTestConnection()
                  }}
                >
                  {formTesting
                    ? t('syncBackup.replicaTesting')
                    : t('syncBackup.replicaTestButton')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="sync-replica-save-btn"
                  disabled={panelBusy || isRunning}
                  onClick={() => {
                    void handleSaveForm()
                  }}
                >
                  {t('syncBackup.replicaSaveButton')}
                </button>
                <button
                  type="button"
                  className="btn"
                  data-testid="sync-replica-cancel-btn"
                  disabled={panelBusy}
                  onClick={resetAndCloseForm}
                >
                  {t('confirm.cancel')}
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* 应用内删除确认（明示仅删本机配置，不删云端密文） */}
      <ConfirmDialog
        open={deletingReplica !== null}
        title={t('syncBackup.replicaDeleteDialogTitle')}
        message={t('syncBackup.replicaDeleteDialogMessage', {
          name: deletingReplica?.displayName ?? '',
        })}
        confirmLabel={t('syncBackup.replicaDeleteDialogConfirm')}
        danger
        onCancel={() => setDeletingReplica(null)}
        onConfirm={() => {
          void handleConfirmDelete()
        }}
      />

      {/* 损坏副本配置备份重置确认（RESET / 重置） */}
      {resetDialogOpen && (
        <SyncTypedConfirmDialog
          open
          title={t('syncBackup.replicasResetDialogTitle')}
          message={t('syncBackup.replicasResetDialogMessage')}
          placeholder={t('syncBackup.resetConfirmPlaceholder')}
          confirmLabel={t('syncBackup.replicasResetCorruptAction')}
          isValid={isResetConfirmValid}
          busy={panelBusy}
          inputTestId="sync-replicas-reset-confirm-input"
          confirmTestId="sync-replicas-reset-confirm-submit"
          onCancel={() => setResetDialogOpen(false)}
          onConfirm={(val) => {
            void handleConfirmResetReplicasCorrupt(val)
          }}
        />
      )}
    </div>
  )
}
