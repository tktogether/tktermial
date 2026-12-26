//! Phase 2a 设置页「云端同步副本（WebDAV）」面板组件（嵌入 `SyncAndBackupSection`）。
//!
//! 关键安全与交互约束：
//! - 脱敏展示：`displayName`、`endpointUrl`、`pathPrefix`、`authMode`、`hasCredentials`、
//!   `fingerprint`、`lastSyncAtUnixMs`、`lastErrorCode`、启用开关（`settings-switch-input`），永不回显密码；
//! - 添加/编辑表单：`authMode=none` 隐藏/禁用账号密码并提示清除已保存凭据；编辑留空保持凭据不变；
//!   半填单边字段即时校验；显式 `.checkbox-item` 开关控制回环明文 HTTP；
//! - 锁屏 / 退出 / 保存 / 取消 / 卸载立即清空内存密码草稿与输入节点；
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
          : t('syncBackup.replicaCapImmutableOnly')}
      </span>
      {caps.supports_etag && (
        <span className="sync-badge">{t('syncBackup.replicaCapEtag')}</span>
      )}
      {caps.supports_directory_listing && (
        <span className="sync-badge">{t('syncBackup.replicaCapDirListing')}</span>
      )}
      {caps.auth_schemes.map((scheme) => (
        <span key={scheme} className="sync-badge sync-mono">
          {scheme.toUpperCase()}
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
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingEnabled, setEditingEnabled] = useState(true)
  const [editingOrigin, setEditingOrigin] = useState<string | null>(null)
  const [editingHasCreds, setEditingHasCreds] = useState(false)
  const [displayName, setDisplayName] = useState('')
  const [endpointUrl, setEndpointUrl] = useState('')
  const [pathPrefix, setPathPrefix] = useState('')
  const [authMode, setAuthMode] = useState<ReplicaAuthMode>('auto')
  const [allowLoopback, setAllowLoopback] = useState(false)
  const [usernameDraft, setUsernameDraft] = useState('')
  const [passwordDraft, setPasswordDraft] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const [formTesting, setFormTesting] = useState(false)
  const [formProbe, setFormProbe] = useState<SyncReplicaProbeDto | null>(null)

  const passwordInputRef = useRef<HTMLInputElement>(null)
  const usernameInputRef = useRef<HTMLInputElement>(null)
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
    if (usernameInputRef.current !== null) usernameInputRef.current.value = ''
    if (passwordInputRef.current !== null) passwordInputRef.current.value = ''
  }, [])

  const resetAndCloseForm = useCallback((): void => {
    wipeSensitiveInputs()
    setFormOpen(false)
    setEditingId(null)
    setEditingEnabled(true)
    setEditingOrigin(null)
    setEditingHasCreds(false)
    setDisplayName('')
    setEndpointUrl('')
    setPathPrefix('')
    setAuthMode('auto')
    setAllowLoopback(false)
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

  // 表单关闭 / 切换为无认证 / 组件卸载时，在 layout cleanup 中清空已捕获的 DOM 输入节点值
  useLayoutEffect(() => {
    const userEl = usernameInputRef.current
    const pwEl = passwordInputRef.current
    return () => {
      if (userEl !== null) userEl.value = ''
      if (pwEl !== null) pwEl.value = ''
    }
  }, [formOpen, authMode])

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

  const openAddForm = (): void => {
    if (!canMutateReplicas || panelBusy || isRunning) return
    wipeSensitiveInputs()
    setEditingId(null)
    setEditingEnabled(true)
    setEditingOrigin(null)
    setEditingHasCreds(false)
    setDisplayName('')
    setEndpointUrl('')
    setPathPrefix('')
    setAuthMode('auto')
    setAllowLoopback(false)
    setFormError(null)
    setFormProbe(null)
    setFormOpen(true)
  }

  const openEditForm = (replica: SyncReplicaDto): void => {
    if (!canMutateReplicas || panelBusy || isRunning) return
    wipeSensitiveInputs()
    setEditingId(replica.id)
    setEditingEnabled(replica.enabled)
    setEditingOrigin(normalizeEndpointOrigin(replica.endpointUrl))
    setEditingHasCreds(replica.hasCredentials)
    setDisplayName(replica.displayName)
    setEndpointUrl(replica.endpointUrl)
    setPathPrefix(replica.pathPrefix)
    setAuthMode(replica.authMode)
    setAllowLoopback(replica.allowInsecureHttpLoopback)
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

  const validateEndpointInput = (): string | null => {
    const trimmed = endpointUrl.trim()
    if (trimmed.length === 0) return t('syncBackup.replicaValEndpointRequired')
    if (trimmed.startsWith('https://')) return null
    if (trimmed.startsWith('http://') && allowLoopback && isLoopbackHttpUrl(trimmed)) {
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
    const credErr = validateCredentialsInput(true)
    if (credErr !== null) {
      setFormError(credErr)
      return
    }

    const u = authMode === 'none' ? '' : usernameDraft.trim()
    const p = authMode === 'none' ? '' : passwordDraft
    const startEpoch = useSyncStore.getState().lockEpoch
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
    const credErr = validateCredentialsInput(false)
    if (credErr !== null) {
      setFormError(credErr)
      return
    }

    const u = authMode === 'none' ? '' : usernameDraft.trim()
    const p = authMode === 'none' ? '' : passwordDraft
    const startEpoch = useSyncStore.getState().lockEpoch
    setFormTesting(true)
    try {
      const res = await syncReplicaTestConnection({
        replicaId: editingId,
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
                      {replica.pathPrefix.length > 0 && (
                        <div>
                          <dt>{t('syncBackup.replicaPrefixLabel')}</dt>
                          <dd className="sync-mono">{replica.pathPrefix}</dd>
                        </div>
                      )}
                      <div>
                        <dt>{t('syncBackup.replicaAuthLabel')}</dt>
                        <dd>{t(authModeLabelKey(replica.authMode))}</dd>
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
                        disabled={panelBusy || isRunning}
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
                <div className="field">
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
              </div>

              <div className="field">
                <label className="field-label" htmlFor={`${idSeed}-rep-url`}>
                  {t('syncBackup.replicaEndpointLabel')}
                </label>
                <input
                  id={`${idSeed}-rep-url`}
                  className="input sync-mono"
                  type="url"
                  value={endpointUrl}
                  placeholder={t('syncBackup.replicaEndpointPlaceholder')}
                  data-testid="sync-replica-endpoint-input"
                  onChange={(e) => {
                    setEndpointUrl(e.target.value)
                    setFormError(null)
                  }}
                />
              </div>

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

              <label className="checkbox-item sync-check-row">
                <input
                  type="checkbox"
                  checked={allowLoopback}
                  data-testid="sync-replica-loopback-checkbox"
                  onChange={(e) => {
                    setAllowLoopback(e.target.checked)
                    setFormError(null)
                  }}
                />
                <span>{t('syncBackup.replicaAllowLoopbackLabel')}</span>
              </label>
              <p className="settings-description">
                {t('syncBackup.replicaAllowLoopbackHint')}
              </p>

              {authMode === 'none' ? (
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
