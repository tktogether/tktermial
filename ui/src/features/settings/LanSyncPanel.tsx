//! Phase 3 设置页「局域网直连同步」面板组件（嵌入 `SyncAndBackupSection`）。
//!
//! 硬性安全与交互约束：
//! - 复用 `tokens.css` CSS 变量与既有 `.sync-*` / `.settings-switch-input` / `.checkbox-item` 样式；
//!   零硬编码 hex 色值、零 `backdrop-filter`、零原生弹窗（`alert`/`confirm`/`prompt`）；
//! - 严禁将配对码、SAS、`IP:port` 草稿写入 `localStorage` / `sessionStorage`；
//! - `lan_sync_status` 绝不回显 `pairingCode`，发起方一次性配对码仅在 `lanPairingStart` 返回时存于 React state，
//!   并在进入核验阶段、确认、取消、过期、锁屏或卸载时立即清空；
//! - 配对弹窗使用 `role="alertdialog"`、`aria-modal="true"`、`useAlertDialogFocusTrap` 焦点陷阱与 Esc 关闭；
//! - 销毁/损坏重置复用 `SyncTypedConfirmDialog`；吊销二次确认复用应用内 `ConfirmDialog`；
//! - 监听 `APP_LOCK_UI_CLOSE_EVENT` 与 `useAppLockStore` 锁屏切换，立即关闭弹窗并清空全部敏感草稿；
//! - 术语严格使用「主机」，严禁出现禁用词。

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  Lock,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  WifiOff,
} from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import { useAlertDialogFocusTrap } from '../../components/useAlertDialogFocusTrap'
import { isUpdatePromptOpen } from '../../components/updatePromptGuard'
import { APP_LOCK_UI_CLOSE_EVENT, isAppLockedError } from '../appLock/api'
import { useAppLockStore } from '../appLock/appLockStore'
import {
  dataStoreErrorMessageKey,
  dataStoreRevealTarget,
  parseDataStoreErrorCode,
} from '../dataConsolidation/api'
import { isResetConfirmValid } from '../sync/api'
import {
  LAN_DEFAULT_LISTEN_PORT,
  LAN_PEERS_NEAR_LIMIT_THRESHOLD,
  MAX_LAN_PEERS_COUNT,
  formatCountdownMs,
  formatSixDigitCode,
  isLanSyncStatusDto,
  isMainWindowSyncAllowed,
  isValidLanAddrPort,
  isValidLanPortInput,
  isValidPairingPin,
  lanPairingCancel,
  lanPairingConfirm,
  lanPairingJoin,
  lanPairingStart,
  lanPeerRevoke,
  lanPeersPruneRevoked,
  lanPeersResetCorrupt,
  lanSyncErrorMessageKey,
  lanSyncNow,
  lanSyncSetConfig,
  lanSyncStatus,
  normalizePairingPin,
  parseLanSyncError,
  shortDeviceId,
  type LanDiscoveredPeerDto,
  type LanPeerDto,
  type LanSyncRunResultDto,
  type LanSyncRunStatus,
  type LanSyncStatusDto,
} from '../sync/lanApi'
import { useSyncStore } from '../sync/syncStore'
import { SyncTypedConfirmDialog } from './SyncTypedConfirmDialog'

function isGuardValid(startEpoch: number): boolean {
  return (
    useAppLockStore.getState().status?.locked !== true &&
    useSyncStore.getState().lockEpoch === startEpoch
  )
}

function formatTimestamp(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return null
  }
}

function dedupeDiscoveredPeers(
  peers: readonly LanDiscoveredPeerDto[],
): LanDiscoveredPeerDto[] {
  const map = new Map<string, LanDiscoveredPeerDto>()
  for (const peer of peers) {
    const key = `${peer.sourceIp}:${peer.tcpPort}`
    const prev = map.get(key)
    if (!prev || peer.lastSeenUnixMs >= prev.lastSeenUnixMs) {
      map.set(key, peer)
    }
  }
  return Array.from(map.values())
}

function syncRunStatusMeta(status: LanSyncRunStatus): {
  labelKey: string
  className: string
} {
  switch (status) {
    case 'success':
      return { labelKey: 'lanSync.syncStatusSuccess', className: 'is-ok' }
    case 'partial_success':
      return { labelKey: 'lanSync.syncStatusPartialSuccess', className: 'is-warn' }
    case 'vault_locked':
      return { labelKey: 'lanSync.syncStatusVaultLocked', className: 'is-warn' }
    case 'aborted':
      return { labelKey: 'lanSync.syncStatusAborted', className: 'is-muted' }
    case 'failed':
      return { labelKey: 'lanSync.syncStatusFailed', className: 'is-danger' }
  }
}

type PairingModalMode = 'closed' | 'start' | 'join'

interface SasViewState {
  sessionId: string
  sasCode: string
  sasWords: [string, string, string, string]
  peerDisplayName: string
  peerDeviceId: string
}

interface LanPairingDialogProps {
  open: boolean
  mode: PairingModalMode
  busy: boolean
  errorText: string | null
  // Initiator state
  pairingCode: string
  listenAddrs: string[]
  expiresAtUnixMs: number | null
  terminated: boolean
  failedPinAttempts: number
  nowMs: number
  // Join state
  joinAddr: string
  joinPin: string
  onJoinAddrChange: (val: string) => void
  onJoinPinChange: (val: string) => void
  joinAddrInputRef: React.RefObject<HTMLInputElement | null>
  joinPinInputRef: React.RefObject<HTMLInputElement | null>
  onJoinSubmit: () => void
  // SAS confirmation state
  sas: SasViewState | null
  onConfirmSas: () => void
  onCancel: () => void
}

function LanPairingDialog({
  open,
  mode,
  busy,
  errorText,
  pairingCode,
  listenAddrs,
  expiresAtUnixMs,
  terminated,
  failedPinAttempts,
  nowMs,
  joinAddr,
  joinPin,
  onJoinAddrChange,
  onJoinPinChange,
  joinAddrInputRef,
  joinPinInputRef,
  onJoinSubmit,
  sas,
  onConfirmSas,
  onCancel,
}: LanPairingDialogProps) {
  const { t } = useTranslation()
  const idSeed = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const cancelBtnRef = useRef<HTMLButtonElement>(null)
  const { isTop, zIndex } = useAlertDialogFocusTrap({ open, panelRef })
  const cancelRef = useRef(onCancel)

  useEffect(() => {
    cancelRef.current = onCancel
  })

  useEffect(() => {
    if (!open || !isTop) return
    if (!isUpdatePromptOpen()) {
      if (sas === null && mode === 'join') {
        joinAddrInputRef.current?.focus()
      } else {
        cancelBtnRef.current?.focus()
      }
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (isUpdatePromptOpen()) return
      cancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, isTop, mode, sas, joinAddrInputRef])

  if (!open || mode === 'closed') return null

  const title =
    sas !== null
      ? t('lanSync.pairDialogTitleSas')
      : mode === 'start'
        ? t('lanSync.pairDialogTitleStart')
        : t('lanSync.pairDialogTitleJoin')

  const remainingMs =
    expiresAtUnixMs !== null ? Math.max(0, expiresAtUnixMs - nowMs) : 0
  const isExpired = expiresAtUnixMs !== null && remainingMs <= 0
  const isStartEnded = isExpired || terminated

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault()
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="overlay-panel confirm-dialog lan-pairing-dialog"
        data-testid="lan-pairing-dialog"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (!isTop) {
            if (e.key === 'Enter' || e.key === ' ') e.preventDefault()
            if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) {
              e.stopPropagation()
            }
            return
          }
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) {
            e.stopPropagation()
          }
        }}
      >
        <h2 className="overlay-title">{title}</h2>

        {errorText !== null && (
          <div
            className="sync-banner is-danger"
            role="alert"
            data-testid="lan-pairing-dialog-error"
          >
            <p className="sync-banner-text">{errorText}</p>
          </div>
        )}

        {/* SAS 显式确认阶段（发起方与加入方共用） */}
        {sas !== null ? (
          <div className="sync-stack" data-testid="lan-sas-panel">
            <div className="sync-banner" role="alert">
              <p className="sync-banner-text">
                {t('lanSync.pairSasStrongWarning')}
              </p>
            </div>
            <div className="lan-sas-box">
              <span className="settings-description">
                {t('lanSync.pairSasCodeLabel')}
              </span>
              <div
                className="lan-pin-display"
                data-testid="lan-sas-code"
              >
                {formatSixDigitCode(sas.sasCode)}
              </div>
              <span className="settings-description">
                {t('lanSync.pairSasWordsLabel')}
              </span>
              <div className="lan-sas-words" data-testid="lan-sas-words">
                {sas.sasWords.map((word, idx) => (
                  <span
                    key={`${idx}-${word}`}
                    className="lan-sas-word"
                    data-testid={`lan-sas-word-${idx}`}
                  >
                    {word}
                  </span>
                ))}
              </div>
            </div>
            <dl className="sync-meta-grid">
              <div>
                <dt>{t('lanSync.pairSasPeerLabel')}</dt>
                <dd data-testid="lan-sas-peer-name">{sas.peerDisplayName}</dd>
              </div>
              <div>
                <dt>{t('lanSync.pairSasDeviceIdLabel')}</dt>
                <dd
                  className="sync-mono"
                  title={sas.peerDeviceId}
                  data-testid="lan-sas-peer-id"
                >
                  {shortDeviceId(sas.peerDeviceId)}
                </dd>
              </div>
            </dl>
            {busy && (
              <p
                className="settings-description"
                role="status"
                data-testid="lan-sas-waiting-peer"
              >
                {t('lanSync.pairSasWaitingPeer')}
              </p>
            )}
            <div className="overlay-actions">
              <button
                ref={cancelBtnRef}
                type="button"
                className="btn"
                data-testid="lan-pairing-cancel-btn"
                onClick={onCancel}
              >
                {t('lanSync.pairCancelBtn')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                aria-disabled={busy || undefined}
                data-testid="lan-sas-confirm-btn"
                onClick={() => {
                  if (busy) return
                  onConfirmSas()
                }}
              >
                {t('lanSync.pairSasConfirmBtn')}
              </button>
            </div>
          </div>
        ) : mode === 'start' ? (
          /* 发起模式：显示一次性 6 位配对码与 5 分钟倒计时 */
          <div className="sync-stack" data-testid="lan-pairing-start-panel">
            {isExpired ? (
              <p className="sync-danger-text" role="alert" data-testid="lan-pairing-expired">
                {t('lanSync.pairExpiredHint')}
              </p>
            ) : (
              <>
                <span className="settings-description">
                  {t('lanSync.pairPinLabel')}
                </span>
                <div className="lan-pin-display" data-testid="lan-pairing-code">
                  {pairingCode.length > 0 ? formatSixDigitCode(pairingCode) : '—'}
                </div>
                {!isStartEnded && expiresAtUnixMs !== null && (
                  <p
                    className="settings-description"
                    data-testid="lan-pairing-countdown"
                  >
                    {t('lanSync.pairCountdownLabel', {
                      time: formatCountdownMs(remainingMs),
                    })}
                  </p>
                )}
              </>
            )}

            <p className="sync-warning-text" data-testid="lan-pairing-attempts-warning">
              {t('lanSync.pairAttemptsWarning')}
            </p>
            {failedPinAttempts > 0 && (
              <p className="sync-danger-text" data-testid="lan-pairing-attempts-count">
                {t('lanSync.pairAttemptsCount', { count: failedPinAttempts })}
              </p>
            )}

            {listenAddrs.length > 0 && (
              <div className="sync-stack">
                <span className="settings-description">
                  {t('lanSync.listenAddrsLabel')}
                </span>
                <div className="sync-replica-tags" data-testid="lan-pairing-listen-addrs">
                  {listenAddrs.map((addr) => (
                    <span key={addr} className="sync-badge sync-mono">
                      {addr}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {!isStartEnded && (
              <p
                className="settings-description"
                data-testid="lan-pairing-waiting-hint"
              >
                {t('lanSync.pairWaitingPeerHint')}
              </p>
            )}

            <div className="overlay-actions">
              <button
                ref={cancelBtnRef}
                type="button"
                className="btn"
                data-testid="lan-pairing-cancel-btn"
                onClick={onCancel}
              >
                {isStartEnded ? t('lanSync.pairCloseBtn') : t('lanSync.pairCancelBtn')}
              </button>
            </div>
          </div>
        ) : (
          /* 加入模式：输入 IP:port 与 6 位配对码 */
          <form
            className="sync-form"
            noValidate
            data-testid="lan-pairing-join-form"
            onSubmit={(e) => {
              e.preventDefault()
              if (!busy) onJoinSubmit()
            }}
          >
            <div className="field">
              <label className="field-label" htmlFor={`${idSeed}-join-addr`}>
                {t('lanSync.pairJoinAddrLabel')}
              </label>
              <input
                ref={joinAddrInputRef}
                id={`${idSeed}-join-addr`}
                className="input"
                type="text"
                autoComplete="off"
                placeholder={t('lanSync.manualAddrPlaceholder')}
                value={joinAddr}
                disabled={busy}
                data-testid="lan-join-addr-input"
                onChange={(e) => onJoinAddrChange(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`${idSeed}-join-pin`}>
                {t('lanSync.pairJoinPinLabel')}
              </label>
              <input
                ref={joinPinInputRef}
                id={`${idSeed}-join-pin`}
                className="input sync-mono"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                maxLength={7}
                placeholder={t('lanSync.pairJoinPinPlaceholder')}
                value={joinPin}
                disabled={busy}
                data-testid="lan-join-pin-input"
                onChange={(e) => onJoinPinChange(e.target.value)}
              />
            </div>
            <div className="overlay-actions">
              <button
                ref={cancelBtnRef}
                type="button"
                className="btn"
                data-testid="lan-pairing-cancel-btn"
                onClick={onCancel}
              >
                {t('lanSync.pairCancelBtn')}
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                aria-disabled={busy || undefined}
                data-testid="lan-join-submit-btn"
                onClick={(e) => {
                  if (busy) e.preventDefault()
                }}
              >
                {t('lanSync.pairJoinSubmitBtn')}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

export interface LanSyncPanelProps {
  spaceInitialized: boolean
  globalPaused?: boolean
  onAfterSyncRun?: () => void
}

export default function LanSyncPanel({
  spaceInitialized,
  globalPaused = false,
  onAfterSyncRun,
}: LanSyncPanelProps) {
  const { t } = useTranslation()
  const idSeed = useId()

  const [status, setStatus] = useState<LanSyncStatusDto | null>(null)
  const [busy, setBusy] = useState(false)
  const [pairBusy, setPairBusy] = useState(false)
  const [panelError, setPanelError] = useState<string | null>(null)
  const [panelNotice, setPanelNotice] = useState<string | null>(null)
  const [lastResetBackupFile, setLastResetBackupFile] = useState<string | null>(null)
  const [syncResult, setSyncResult] = useState<LanSyncRunResultDto | null>(null)

  // —— 配置表单草稿 ——
  const [cfgEnabled, setCfgEnabled] = useState(false)
  const [cfgAutoSync, setCfgAutoSync] = useState(true)
  const [cfgPortText, setCfgPortText] = useState(String(LAN_DEFAULT_LISTEN_PORT))
  const [cfgAllowLoopback, setCfgAllowLoopback] = useState(false)
  const configSyncedOnceRef = useRef(false)

  // —— 手动 IP:port 与配对弹窗敏感瞬态（严禁持久化，关闭/过期/锁屏即清空） ——
  const [manualAddr, setManualAddr] = useState('')
  const [pairMode, setPairMode] = useState<PairingModalMode>('closed')
  const [pairingSessionId, setPairingSessionId] = useState<string | null>(null)
  const [pairingCode, setPairingCode] = useState('')
  const [pairingListenAddrs, setPairingListenAddrs] = useState<string[]>([])
  const [pairingExpiresAt, setPairingExpiresAt] = useState<number | null>(null)
  const [pairTerminated, setPairTerminated] = useState(false)
  const [pairingFailedAttempts, setPairingFailedAttempts] = useState(0)
  const [pairingNowMs, setPairingNowMs] = useState(() => Date.now())
  const [joinAddr, setJoinAddr] = useState('')
  const [joinPin, setJoinPin] = useState('')
  const [sasState, setSasState] = useState<SasViewState | null>(null)
  const [pairError, setPairError] = useState<string | null>(null)

  // —— 吊销 / 损坏重置确认 ——
  const [revokingPeer, setRevokingPeer] = useState<LanPeerDto | null>(null)
  const [resetDialogOpen, setResetDialogOpen] = useState(false)

  const manualAddrInputRef = useRef<HTMLInputElement>(null)
  const joinAddrInputRef = useRef<HTMLInputElement>(null)
  const joinPinInputRef = useRef<HTMLInputElement>(null)
  const mountedRef = useRef(true)
  const pairingGenRef = useRef(0)

  const wipePairingMemory = useCallback((): void => {
    pairingGenRef.current += 1
    setPairBusy(false)
    setPairMode('closed')
    setPairingSessionId(null)
    setPairingCode('')
    setPairingListenAddrs([])
    setPairingExpiresAt(null)
    setPairTerminated(false)
    setPairingFailedAttempts(0)
    setJoinAddr('')
    setJoinPin('')
    setSasState(null)
    setPairError(null)
    if (joinAddrInputRef.current !== null) joinAddrInputRef.current.value = ''
    if (joinPinInputRef.current !== null) joinPinInputRef.current.value = ''
  }, [])

  const clearAllSensitiveOnLock = useCallback((): void => {
    wipePairingMemory()
    setManualAddr('')
    if (manualAddrInputRef.current !== null) manualAddrInputRef.current.value = ''
    setRevokingPeer(null)
    setResetDialogOpen(false)
    setPanelError(null)
    setPanelNotice(null)
    setLastResetBackupFile(null)
    setSyncResult(null)
    setStatus(null)
    configSyncedOnceRef.current = false
  }, [wipePairingMemory])

  // 订阅锁屏状态与 APP_LOCK_UI_CLOSE_EVENT，立即关弹窗并清空全部敏感草稿
  useEffect(() => {
    let prevLocked = useAppLockStore.getState().status?.locked === true
    const unsub = useAppLockStore.subscribe((state) => {
      const nextLocked = state.status?.locked === true
      if (nextLocked && !prevLocked) {
        clearAllSensitiveOnLock()
      }
      prevLocked = nextLocked
    })
    const onLockClose = (): void => {
      clearAllSensitiveOnLock()
    }
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
    return () => {
      unsub()
      window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
    }
  }, [clearAllSensitiveOnLock])

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 关闭弹窗或卸载时清空 DOM 输入节点
  useLayoutEffect(() => {
    const addrEl = joinAddrInputRef.current
    const pinEl = joinPinInputRef.current
    return () => {
      if (addrEl !== null) addrEl.value = ''
      if (pinEl !== null) pinEl.value = ''
    }
  }, [pairMode])

  const applyStatus = useCallback((next: LanSyncStatusDto, syncForm: boolean): void => {
    setStatus(next)
    if (syncForm || !configSyncedOnceRef.current) {
      configSyncedOnceRef.current = true
      setCfgEnabled(next.config.enabled)
      setCfgAutoSync(next.config.autoSync)
      setCfgPortText(String(next.config.listenPort))
      setCfgAllowLoopback(next.config.allowLoopbackTest)
    }
  }, [])

  const refreshStatus = useCallback(
    async (syncForm = false): Promise<LanSyncStatusDto | null> => {
      if (!isMainWindowSyncAllowed()) return null
      const startEpoch = useSyncStore.getState().lockEpoch
      try {
        const next = await lanSyncStatus()
        if (!isGuardValid(startEpoch) || !mountedRef.current || !isLanSyncStatusDto(next)) {
          return null
        }
        applyStatus(next, syncForm)
        return next
      } catch (error) {
        if (!isGuardValid(startEpoch) || !mountedRef.current) return null
        if (!isAppLockedError(error)) {
          setPanelError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
        }
        return null
      }
    },
    [applyStatus, t],
  )

  // 初次挂载拉取状态
  useEffect(() => {
    let active = true
    void Promise.resolve().then(() => {
      if (!active) return
      void refreshStatus(true)
    })
    return () => {
      active = false
    }
  }, [refreshStatus])

  // 发起方等待对端时：每秒更新倒计时并轮询 lanSyncStatus（绝不从 status 读取 pairingCode！）
  useEffect(() => {
    if (
      pairMode !== 'start' ||
      sasState !== null ||
      pairingSessionId === null ||
      pairTerminated
    ) {
      return
    }
    const myGen = pairingGenRef.current
    const startEpoch = useSyncStore.getState().lockEpoch
    let inFlight = false
    let stopped = false

    const stopTimer = (): void => {
      stopped = true
      window.clearInterval(timer)
    }

    const timer = window.setInterval(() => {
      if (stopped || pairingGenRef.current !== myGen) {
        stopTimer()
        return
      }
      const now = Date.now()
      setPairingNowMs(now)
      if (pairingExpiresAt !== null && now >= pairingExpiresAt) {
        stopTimer()
        setPairingCode('')
        setPairingExpiresAt(null)
        setPairTerminated(true)
        setPairError(t('lanSync.pairExpiredHint'))
        return
      }
      if (inFlight || !isMainWindowSyncAllowed()) return
      inFlight = true
      void (async () => {
        try {
          const next = await lanSyncStatus()
          if (
            stopped ||
            !mountedRef.current ||
            !isGuardValid(startEpoch) ||
            pairingGenRef.current !== myGen ||
            !isLanSyncStatusDto(next)
          ) {
            return
          }
          applyStatus(next, false)
          const p = next.pairing
          if (p.stage === 'awaiting_confirm' && p.sessionId && p.sasCode && p.sasWords) {
            // 进入 SAS 确认阶段立刻停止轮询并清除一次性配对码
            stopTimer()
            setPairingCode('')
            setPairError(null)
            setSasState({
              sessionId: p.sessionId,
              sasCode: p.sasCode,
              sasWords: p.sasWords,
              peerDisplayName: p.peerDisplayName ?? '',
              peerDeviceId: p.peerDeviceId ?? '',
            })
            return
          }
          if (p.stage === 'idle') {
            stopTimer()
            setPairingCode('')
            setPairingExpiresAt(null)
            setPairTerminated(true)
            setPairError(
              t(lanSyncErrorMessageKey(next.lastErrorCode ?? 'pairing_expired')),
            )
            return
          }
          if (p.stage === 'waiting_peer') {
            setPairingFailedAttempts(p.failedPinAttempts)
            if (p.expiresAtUnixMs !== null) {
              setPairingExpiresAt(p.expiresAtUnixMs)
            }
          }
        } catch (error) {
          if (
            stopped ||
            !mountedRef.current ||
            !isGuardValid(startEpoch) ||
            pairingGenRef.current !== myGen
          ) {
            return
          }
          if (!isAppLockedError(error)) {
            setPairError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
          }
        } finally {
          inFlight = false
        }
      })()
    }, 1000)
    return () => {
      stopTimer()
    }
  }, [applyStatus, pairMode, pairTerminated, pairingExpiresAt, pairingSessionId, sasState, t])

  // —— 推导状态 ——
  const loadState = status?.loadState ?? 'missing'
  const isCorrupt = loadState === 'corrupt'
  const isUnsupportedVersion = loadState === 'unsupported_version'
  const isReadOnlyAbnormal =
    isUnsupportedVersion ||
    loadState === 'payload_too_large' ||
    loadState === 'reparse_point' ||
    loadState === 'io'
  const canMutateConfig = spaceInitialized && !isCorrupt && !isReadOnlyAbnormal
  const lanEnabledSaved = status?.config.enabled === true
  const canPairOrSync = canMutateConfig && lanEnabledSaved
  const hasUnsavedConfig =
    status !== null &&
    (cfgEnabled !== status.config.enabled ||
      cfgAutoSync !== status.config.autoSync ||
      cfgPortText.trim() !== String(status.config.listenPort) ||
      cfgAllowLoopback !== status.config.allowLoopbackTest)
  const effectiveGlobalPaused = globalPaused || status?.globalPaused === true
  const peers = status?.peers ?? []
  const discovered = dedupeDiscoveredPeers(status?.discoveredPeers ?? [])
  const revokedCount = peers.filter((p) => p.revoked).length
  const isPeersNearLimit = peers.length >= LAN_PEERS_NEAR_LIMIT_THRESHOLD
  const isPeersFull = peers.length >= MAX_LAN_PEERS_COUNT

  // —— 1. 保存配置 ——
  const handleSaveConfig = async (): Promise<void> => {
    if (busy || !canMutateConfig || !isMainWindowSyncAllowed()) return
    setPanelError(null)
    setPanelNotice(null)
    const parsedPort = Number(cfgPortText.trim())
    if (!isValidLanPortInput(parsedPort, cfgAllowLoopback)) {
      setPanelError(t('lanSync.listenPortInvalid'))
      return
    }
    const startEpoch = useSyncStore.getState().lockEpoch
    setBusy(true)
    try {
      const next = await lanSyncSetConfig({
        enabled: cfgEnabled,
        autoSync: cfgAutoSync,
        listenPort: parsedPort,
        allowLoopbackTest: cfgAllowLoopback,
      })
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      applyStatus(next, true)
      setPanelNotice(t('lanSync.configSavedNotice'))
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) setBusy(false)
    }
  }

  // —— 2. 发起配对（获取一次性 6 位配对码） ——
  const handleStartPairing = async (): Promise<void> => {
    if (busy || pairBusy || !canPairOrSync || !isMainWindowSyncAllowed()) return
    setPanelError(null)
    setPanelNotice(null)
    setPairError(null)
    pairingGenRef.current += 1
    const myGen = pairingGenRef.current
    const startEpoch = useSyncStore.getState().lockEpoch
    setPairBusy(true)
    try {
      const res = await lanPairingStart()
      if (
        !isGuardValid(startEpoch) ||
        !mountedRef.current ||
        pairingGenRef.current !== myGen
      ) {
        return
      }
      setPairingSessionId(res.sessionId)
      setPairingCode(res.pairingCode)
      setPairingListenAddrs(res.listenAddrs)
      setPairingExpiresAt(res.expiresAtUnixMs)
      setPairTerminated(false)
      setPairingFailedAttempts(0)
      setPairingNowMs(Date.now())
      setSasState(null)
      setPairMode('start')
    } catch (error) {
      if (
        !isGuardValid(startEpoch) ||
        !mountedRef.current ||
        pairingGenRef.current !== myGen
      ) {
        return
      }
      if (!isAppLockedError(error)) {
        setPanelError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
      }
    } finally {
      if (
        isGuardValid(startEpoch) &&
        mountedRef.current &&
        pairingGenRef.current === myGen
      ) {
        setPairBusy(false)
      }
    }
  }

  // —— 3. 打开加入配对弹窗 ——
  const openJoinDialog = (prefillAddr?: string): void => {
    if (!canPairOrSync) return
    pairingGenRef.current += 1
    setPairBusy(false)
    setPanelError(null)
    setPanelNotice(null)
    setPairError(null)
    setPairingCode('')
    setSasState(null)
    setPairingSessionId(null)
    setJoinAddr((prefillAddr ?? manualAddr).trim())
    setJoinPin('')
    setPairMode('join')
  }

  const handleJoinSubmit = async (): Promise<void> => {
    if (pairBusy || !isMainWindowSyncAllowed()) return
    const addr = joinAddr.trim()
    const cleanPin = normalizePairingPin(joinPin)
    if (!isValidLanAddrPort(addr)) {
      setPairError(t('lanSync.pairJoinAddrInvalid'))
      return
    }
    if (!isValidPairingPin(cleanPin)) {
      setPairError(t('lanSync.pairJoinPinInvalid'))
      return
    }
    setPairError(null)
    const myGen = pairingGenRef.current
    const startEpoch = useSyncStore.getState().lockEpoch
    setPairBusy(true)
    try {
      const res = await lanPairingJoin({
        addr,
        pairingCode: cleanPin,
      })
      if (
        !isGuardValid(startEpoch) ||
        !mountedRef.current ||
        pairingGenRef.current !== myGen
      ) {
        return
      }
      // 立即清空输入配对码
      setJoinPin('')
      if (joinPinInputRef.current !== null) joinPinInputRef.current.value = ''
      setPairingSessionId(res.sessionId)
      setSasState({
        sessionId: res.sessionId,
        sasCode: res.sasCode,
        sasWords: res.sasWords,
        peerDisplayName: res.peerDisplayName,
        peerDeviceId: res.peerDeviceId,
      })
    } catch (error) {
      if (
        !isGuardValid(startEpoch) ||
        !mountedRef.current ||
        pairingGenRef.current !== myGen
      ) {
        return
      }
      if (!isAppLockedError(error)) {
        setPairError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
      }
    } finally {
      if (
        isGuardValid(startEpoch) &&
        mountedRef.current &&
        pairingGenRef.current === myGen
      ) {
        setPairBusy(false)
      }
    }
  }

  // —— 4. SAS 确认 / 取消 ——
  const handleConfirmSas = async (): Promise<void> => {
    if (pairBusy || sasState === null || !isMainWindowSyncAllowed()) return
    const sid = sasState.sessionId
    const fallbackName = sasState.peerDisplayName
    setPairError(null)
    const myGen = pairingGenRef.current
    const startEpoch = useSyncStore.getState().lockEpoch
    setPairBusy(true)
    try {
      const res = await lanPairingConfirm(sid)
      if (
        !isGuardValid(startEpoch) ||
        !mountedRef.current ||
        pairingGenRef.current !== myGen
      ) {
        return
      }
      const peerName = res?.peer?.displayName || fallbackName
      wipePairingMemory()
      setPanelNotice(t('lanSync.pairSasConfirmedNotice', { name: peerName }))
      await refreshStatus(false)
    } catch (error) {
      if (
        !isGuardValid(startEpoch) ||
        !mountedRef.current ||
        pairingGenRef.current !== myGen
      ) {
        return
      }
      if (!isAppLockedError(error)) {
        setPairError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
      }
    } finally {
      if (
        isGuardValid(startEpoch) &&
        mountedRef.current &&
        pairingGenRef.current === myGen
      ) {
        setPairBusy(false)
      }
    }
  }

  const handleCancelPairing = async (): Promise<void> => {
    const sid = sasState?.sessionId ?? pairingSessionId
    wipePairingMemory()
    // [I-2] 若尚无 sessionId（如 lanPairingJoin 尚未返回），严禁调用 lanPairingCancel(null) 误取消其他会话；
    // 仅递增 pairingGenRef、关闭弹窗清空草稿并丢弃晚到结果。
    if (sid === null || !isMainWindowSyncAllowed()) return
    const startEpoch = useSyncStore.getState().lockEpoch
    try {
      await lanPairingCancel(sid)
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      await refreshStatus(false)
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
      }
    }
  }

  // —— 5. 同步 ——
  const handleSyncNow = async (peerDeviceId: string | null): Promise<void> => {
    if (busy || !canPairOrSync || !isMainWindowSyncAllowed()) return
    setPanelError(null)
    setPanelNotice(null)
    setSyncResult(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    setBusy(true)
    try {
      const res = await lanSyncNow(peerDeviceId)
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      setSyncResult(res)
      if (res.errorCode !== null) {
        setPanelError(t(lanSyncErrorMessageKey(res.errorCode)))
      }
      await refreshStatus(false)
      onAfterSyncRun?.()
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) setBusy(false)
    }
  }

  // —— 6. 吊销设备 ——
  const handleConfirmRevoke = async (): Promise<void> => {
    const target = revokingPeer
    setRevokingPeer(null)
    if (target === null || busy || !isMainWindowSyncAllowed()) return
    setPanelError(null)
    setPanelNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    setBusy(true)
    try {
      await lanPeerRevoke(target.deviceId)
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      setPanelNotice(t('lanSync.revokeSuccessNotice'))
      await refreshStatus(false)
      onAfterSyncRun?.()
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) setBusy(false)
    }
  }

  // —— 7. 清理已确认吊销记录 ——
  const handlePruneRevoked = async (): Promise<void> => {
    if (busy || !canMutateConfig || !isMainWindowSyncAllowed()) return
    setPanelError(null)
    setPanelNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    setBusy(true)
    try {
      const res = await lanPeersPruneRevoked()
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      setPanelNotice(t('lanSync.pruneRevokedSuccess', { count: res.prunedCount }))
      await refreshStatus(false)
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) setBusy(false)
    }
  }

  // —— 8. 损坏备份重置 & 打开数据目录 ——
  const handleConfirmResetCorrupt = async (confirmation: string): Promise<void> => {
    if (busy || !isCorrupt || !isMainWindowSyncAllowed()) return
    setResetDialogOpen(false)
    setPanelError(null)
    setPanelNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    setBusy(true)
    try {
      const res = await lanPeersResetCorrupt(confirmation)
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      setLastResetBackupFile(res.backupSuffix)
      setPanelNotice(t('lanSync.corruptResetSuccess', { file: res.backupSuffix }))
      await refreshStatus(true)
    } catch (error) {
      if (!isGuardValid(startEpoch) || !mountedRef.current) return
      if (!isAppLockedError(error)) {
        setPanelError(t(lanSyncErrorMessageKey(parseLanSyncError(error).code)))
      }
    } finally {
      if (isGuardValid(startEpoch) && mountedRef.current) setBusy(false)
    }
  }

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

  const tcpListening = status?.tcpListening === true
  const udpListening = status?.udpListening === true
  const lanSyncRunning = status?.syncRunning === true

  return (
    <div className="sync-card" data-testid="lan-sync-panel">
      <div className="sync-card-head">
        <span className="settings-row-label">{t('lanSync.title')}</span>
        <div className="lan-status-badges">
          <span
            className={`sync-status-badge ${tcpListening ? 'is-ok' : 'is-muted'}`}
            data-testid="lan-tcp-status-badge"
          >
            {tcpListening ? (
              <CheckCircle2 size={13} strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <WifiOff size={13} strokeWidth={1.5} aria-hidden="true" />
            )}
            <span>
              {tcpListening
                ? t('lanSync.statusTcpListening')
                : t('lanSync.statusTcpStopped')}
            </span>
          </span>
          <span
            className={`sync-status-badge ${udpListening ? 'is-ok' : 'is-muted'}`}
            data-testid="lan-udp-status-badge"
          >
            <span>
              {udpListening
                ? t('lanSync.statusUdpListening')
                : t('lanSync.statusUdpStopped')}
            </span>
          </span>
          {lanSyncRunning && (
            <span className="sync-status-badge is-syncing" data-testid="lan-sync-running-badge">
              <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>{t('lanSync.statusSyncing')}</span>
            </span>
          )}
          <button
            type="button"
            className="btn"
            disabled={busy}
            data-testid="lan-refresh-btn"
            onClick={() => {
              void refreshStatus(false)
            }}
          >
            <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>{t('lanSync.refreshBtn')}</span>
          </button>
        </div>
      </div>

      <p className="settings-description">{t('lanSync.description')}</p>

      {/* 未初始化同步空间引导 */}
      {!spaceInitialized && (
        <div className="sync-banner" role="status" data-testid="lan-need-init-banner">
          <p className="sync-banner-text">{t('lanSync.needInitHint')}</p>
        </div>
      )}

      {/* 全局暂停联动提示 */}
      {effectiveGlobalPaused && (
        <div className="sync-banner" role="status" data-testid="lan-global-paused-banner">
          <p className="sync-banner-text">{t('lanSync.globalPausedHint')}</p>
        </div>
      )}

      {/* 损坏保护横幅 */}
      {isCorrupt && (
        <div className="sync-banner is-danger" role="alert" data-testid="lan-corrupt-banner">
          <ShieldAlert size={14} strokeWidth={1.5} aria-hidden="true" />
          <p className="sync-banner-text">{t('lanSync.corruptBanner')}</p>
          <button
            type="button"
            className="btn sync-danger-btn"
            disabled={busy}
            data-testid="lan-corrupt-reset-btn"
            onClick={() => setResetDialogOpen(true)}
          >
            {t('lanSync.corruptResetBtn')}
          </button>
        </div>
      )}

      {/* 版本不兼容 / 其他只读异常保护横幅（硬禁重置与保存） */}
      {isReadOnlyAbnormal && (
        <div className="sync-banner is-danger" role="alert" data-testid="lan-readonly-banner">
          <AlertTriangle size={14} strokeWidth={1.5} aria-hidden="true" />
          <p className="sync-banner-text">
            {isUnsupportedVersion
              ? t('lanSync.unsupportedVersionBanner', {
                  version: status?.unsupportedVersion ?? '—',
                })
              : t('lanSync.abnormalReadOnlyBanner', { state: loadState })}
          </p>
        </div>
      )}

      {/* 全局错误与提示横幅 */}
      {panelError !== null && (
        <div className="sync-banner is-danger" role="alert" data-testid="lan-panel-error">
          <p className="sync-banner-text">{panelError}</p>
        </div>
      )}
      {status?.lastErrorCode !== null &&
        status?.lastErrorCode !== undefined &&
        panelError === null && (
          <div className="sync-banner is-danger" role="alert" data-testid="lan-status-last-error">
            <p className="sync-banner-text">
              {t(lanSyncErrorMessageKey(status.lastErrorCode))}
            </p>
          </div>
        )}
      {panelNotice !== null && (
        <div className="sync-banner is-ok" role="status" data-testid="lan-panel-notice">
          <p className="sync-banner-text">{panelNotice}</p>
        </div>
      )}
      {lastResetBackupFile !== null && (
        <div className="sync-action-row" data-testid="lan-reset-backup-row">
          <span className="settings-description sync-mono">{lastResetBackupFile}</span>
          <button
            type="button"
            className="btn"
            data-testid="lan-open-data-dir-btn"
            onClick={() => {
              void handleRevealDataDir()
            }}
          >
            <FolderOpen size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{t('syncBackup.openDataDir')}</span>
          </button>
        </div>
      )}

      {/* 防火墙与多网卡诚实提示 */}
      <div className="sync-subpanel">
        <p className="settings-description" data-testid="lan-firewall-hint">
          {t('lanSync.firewallHint')}
        </p>
        <p className="settings-description" data-testid="lan-multinic-hint">
          {t('lanSync.multiNicHint')}
        </p>
      </div>

      {/* 主控开关与端口配置 */}
      <div className="sync-subpanel" data-testid="lan-config-section">
        <div className="settings-row">
          <div className="settings-row-text">
            <label className="settings-row-label" htmlFor={`${idSeed}-enabled`}>
              {t('lanSync.enabledToggle')}
            </label>
          </div>
          <label className="settings-switch">
            <input
              id={`${idSeed}-enabled`}
              type="checkbox"
              role="switch"
              className="settings-switch-input"
              checked={cfgEnabled}
              disabled={busy || !canMutateConfig}
              data-testid="lan-enabled-toggle"
              onChange={(e) => setCfgEnabled(e.target.checked)}
            />
            <span className="settings-switch-track" aria-hidden="true" />
          </label>
        </div>

        <div className="settings-row">
          <div className="settings-row-text">
            <label className="settings-row-label" htmlFor={`${idSeed}-auto-sync`}>
              {t('lanSync.autoSyncToggle')}
            </label>
          </div>
          <label className="settings-switch">
            <input
              id={`${idSeed}-auto-sync`}
              type="checkbox"
              role="switch"
              className="settings-switch-input"
              checked={cfgAutoSync}
              disabled={busy || !canMutateConfig}
              data-testid="lan-auto-sync-toggle"
              onChange={(e) => setCfgAutoSync(e.target.checked)}
            />
            <span className="settings-switch-track" aria-hidden="true" />
          </label>
        </div>

        <div className="sync-action-row">
          <div className="field">
            <label className="field-label" htmlFor={`${idSeed}-listen-port`}>
              {t('lanSync.listenPortLabel')}
            </label>
            <input
              id={`${idSeed}-listen-port`}
              className="input lan-port-input sync-mono"
              type="number"
              min={cfgAllowLoopback ? 1 : 1024}
              max={65535}
              value={cfgPortText}
              disabled={busy || !canMutateConfig}
              data-testid="lan-listen-port-input"
              onChange={(e) => setCfgPortText(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !canMutateConfig}
            data-testid="lan-save-config-btn"
            onClick={() => {
              void handleSaveConfig()
            }}
          >
            {t('lanSync.saveConfigBtn')}
          </button>
        </div>

        {hasUnsavedConfig && canMutateConfig && (
          <p className="sync-warning-text" role="status" data-testid="lan-unsaved-config-hint">
            {t('lanSync.unsavedConfigHint')}
          </p>
        )}
        {!lanEnabledSaved && canMutateConfig && !hasUnsavedConfig && (
          <p className="settings-description" data-testid="lan-enable-first-hint">
            {t('lanSync.enableFirstHint')}
          </p>
        )}

        {status !== null && status.listenAddrs.length > 0 && (
          <div className="sync-replica-tags" data-testid="lan-listen-addrs">
            <span className="settings-description">{t('lanSync.listenAddrsLabel')}:</span>
            {status.listenAddrs.map((addr) => (
              <span key={addr} className="sync-badge sync-mono">
                {addr}
              </span>
            ))}
          </div>
        )}

        <details className="lan-advanced-details" data-testid="lan-advanced-details">
          <summary className="lan-advanced-summary">
            {t('lanSync.advancedSummary')}
          </summary>
          <div className="lan-advanced-body">
            <label className="checkbox-item sync-check-row">
              <input
                type="checkbox"
                checked={cfgAllowLoopback}
                disabled={busy || !canMutateConfig}
                data-testid="lan-allow-loopback-checkbox"
                onChange={(e) => setCfgAllowLoopback(e.target.checked)}
              />
              <span>{t('lanSync.allowLoopbackLabel')}</span>
            </label>
            <p className="sync-warning-text" data-testid="lan-allow-loopback-warning">
              <Lock size={12} strokeWidth={1.5} aria-hidden="true" />{' '}
              {t('lanSync.allowLoopbackWarning')}
            </p>
          </div>
        </details>
      </div>

      {/* 已发现设备与手动 IP:port 配对入口 */}
      <div className="sync-subpanel" data-testid="lan-discovery-section">
        <strong className="sync-subhead">
          {t('lanSync.discoveredTitle', { count: discovered.length })}
        </strong>
        {discovered.length === 0 ? (
          <p className="settings-description" data-testid="lan-discovered-empty">
            {t('lanSync.discoveredEmpty')}
          </p>
        ) : (
          <ul className="sync-replica-list" data-testid="lan-discovered-list">
            {discovered.map((peer) => {
              const key = `${peer.sourceIp}:${peer.tcpPort}`
              const seenStr = formatTimestamp(peer.lastSeenUnixMs)
              return (
                <li
                  key={key}
                  className="lan-peer-row"
                  data-testid={`lan-discovered-item-${key}`}
                >
                  <div className="lan-peer-info">
                    <div className="sync-replica-title-group">
                      <span className="sync-mono">{key}</span>
                      {peer.pairingOpen && (
                        <span className="sync-badge is-ok">
                          {t('lanSync.discoveredPairingOpen')}
                        </span>
                      )}
                      {peer.syncReady && (
                        <span className="sync-badge">
                          {t('lanSync.discoveredSyncReady')}
                        </span>
                      )}
                    </div>
                    {seenStr !== null && (
                      <span className="settings-description">
                        {t('lanSync.discoveredLastSeen', { time: seenStr })}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy || !canPairOrSync || isPeersFull}
                    data-testid={`lan-discovered-pair-${key}`}
                    onClick={() => openJoinDialog(key)}
                  >
                    {t('lanSync.discoveredUseAddrBtn')}
                  </button>
                </li>
              )
            })}
          </ul>
        )}

        <strong className="sync-subhead">{t('lanSync.manualPairTitle')}</strong>
        <div className="sync-path-row">
          <input
            ref={manualAddrInputRef}
            className="input sync-path-input sync-mono"
            type="text"
            autoComplete="off"
            aria-label={t('lanSync.manualAddrLabel')}
            placeholder={t('lanSync.manualAddrPlaceholder')}
            value={manualAddr}
            disabled={busy || !canMutateConfig}
            data-testid="lan-manual-addr-input"
            onChange={(e) => setManualAddr(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || pairBusy || !canPairOrSync || isPeersFull}
            data-testid="lan-start-pairing-btn"
            onClick={() => {
              void handleStartPairing()
            }}
          >
            <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{t('lanSync.startPairingBtn')}</span>
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy || pairBusy || !canPairOrSync || isPeersFull}
            data-testid="lan-open-join-btn"
            onClick={() => openJoinDialog()}
          >
            {t('lanSync.joinPairingBtn')}
          </button>
        </div>
      </div>

      {/* 同步结果摘要 */}
      {syncResult !== null && (
        <div className="sync-summary-bar" role="status" data-testid="lan-sync-result">
          <div className="sync-replica-title-group">
            <span
              className={`sync-status-badge ${syncRunStatusMeta(syncResult.status).className}`}
            >
              {t(syncRunStatusMeta(syncResult.status).labelKey)}
            </span>
            <span>
              {t('lanSync.syncRunSummary', {
                status: t(syncRunStatusMeta(syncResult.status).labelKey),
                pushed: syncResult.pushedCount,
                pulled: syncResult.pulledCount,
                conflicts: syncResult.conflictCount,
                failed: syncResult.failedCount,
              })}
            </span>
          </div>
          {syncResult.vaultLockedSkippedCredentials && (
            <p className="sync-warning-text" data-testid="lan-sync-vault-skipped">
              {t('lanSync.syncVaultLockedSkipped')}
            </p>
          )}
        </div>
      )}

      {/* 已配对设备列表 */}
      <div className="sync-subpanel" data-testid="lan-peers-section">
        <div className="sync-card-head">
          <strong className="sync-subhead">
            {t('lanSync.peersTitle', {
              count: peers.length,
              max: MAX_LAN_PEERS_COUNT,
            })}
          </strong>
          <div className="sync-action-row">
            {revokedCount > 0 && (
              <button
                type="button"
                className="btn"
                disabled={busy || !canMutateConfig}
                data-testid="lan-prune-revoked-btn"
                onClick={() => {
                  void handlePruneRevoked()
                }}
              >
                <Trash2 size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>{t('lanSync.pruneRevokedBtn')}</span>
              </button>
            )}
            <button
              type="button"
              className="btn"
              disabled={busy || !canPairOrSync || peers.every((p) => p.revoked)}
              data-testid="lan-sync-all-btn"
              onClick={() => {
                void handleSyncNow(null)
              }}
            >
              <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>{t('lanSync.syncAllBtn')}</span>
            </button>
          </div>
        </div>

        {revokedCount > 0 && (
          <p className="settings-description" data-testid="lan-prune-revoked-hint">
            {t('lanSync.pruneRevokedHint')}
          </p>
        )}

        {isPeersFull ? (
          <div className="sync-banner is-danger" role="alert" data-testid="lan-peers-full-banner">
            <p className="sync-banner-text">
              {t('lanSync.peersLimitFullWarning', {
                count: peers.length,
                max: MAX_LAN_PEERS_COUNT,
              })}
            </p>
          </div>
        ) : isPeersNearLimit ? (
          <div className="sync-banner" role="status" data-testid="lan-peers-near-limit-banner">
            <p className="sync-banner-text">
              {t('lanSync.peersLimitWarning', {
                count: peers.length,
                max: MAX_LAN_PEERS_COUNT,
              })}
            </p>
          </div>
        ) : null}

        {peers.length === 0 ? (
          <p className="settings-description" data-testid="lan-peers-empty">
            {t('lanSync.peersEmpty')}
          </p>
        ) : (
          <ul className="sync-replica-list" data-testid="lan-peers-list">
            {peers.map((peer) => {
              const lastSyncStr = formatTimestamp(peer.lastSyncAtUnixMs)
              return (
                <li
                  key={peer.deviceId}
                  className="sync-replica-item"
                  data-testid={`lan-peer-item-${peer.deviceId}`}
                >
                  <div className="sync-replica-head">
                    <div className="sync-replica-title-group">
                      <span className="sync-replica-name">{peer.displayName}</span>
                      <span
                        className={`sync-badge ${peer.revoked ? 'is-danger' : 'is-ok'}`}
                        data-testid={`lan-peer-status-${peer.deviceId}`}
                      >
                        {peer.revoked
                          ? t('lanSync.peerStatusRevoked')
                          : t('lanSync.peerStatusActive')}
                      </span>
                    </div>
                    {!peer.revoked && (
                      <div className="sync-action-row">
                        <button
                          type="button"
                          className="btn"
                          disabled={busy || !canPairOrSync}
                          data-testid={`lan-peer-sync-${peer.deviceId}`}
                          onClick={() => {
                            void handleSyncNow(peer.deviceId)
                          }}
                        >
                          {t('lanSync.syncPeerBtn')}
                        </button>
                        <button
                          type="button"
                          className="btn sync-danger-btn"
                          disabled={busy || !canMutateConfig}
                          data-testid={`lan-peer-revoke-${peer.deviceId}`}
                          onClick={() => setRevokingPeer(peer)}
                        >
                          {t('lanSync.revokePeerBtn')}
                        </button>
                      </div>
                    )}
                  </div>
                  <dl className="sync-replica-meta">
                    <div>
                      <dt>{t('lanSync.peerDeviceIdLabel')}</dt>
                      <dd className="sync-mono" title={peer.deviceId}>
                        {shortDeviceId(peer.deviceId)}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('lanSync.peerLastSyncLabel')}</dt>
                      <dd>{lastSyncStr ?? t('lanSync.peerNeverSynced')}</dd>
                    </div>
                    {peer.lastKnownAddr !== null && (
                      <div>
                        <dt>{t('lanSync.peerLastAddrLabel')}</dt>
                        <dd className="sync-mono">{peer.lastKnownAddr}</dd>
                      </div>
                    )}
                    {peer.lastErrorCode !== null && (
                      <div>
                        <dt>{t('lanSync.peerLastErrorLabel')}</dt>
                        <dd className="sync-danger-text">
                          {t(lanSyncErrorMessageKey(peer.lastErrorCode))}
                        </dd>
                      </div>
                    )}
                  </dl>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {/* 双屏配对向导弹窗 */}
      <LanPairingDialog
        open={pairMode !== 'closed'}
        mode={pairMode}
        busy={pairBusy}
        errorText={pairError}
        pairingCode={pairingCode}
        listenAddrs={pairingListenAddrs}
        expiresAtUnixMs={pairingExpiresAt}
        terminated={pairTerminated}
        failedPinAttempts={pairingFailedAttempts}
        nowMs={pairingNowMs}
        joinAddr={joinAddr}
        joinPin={joinPin}
        onJoinAddrChange={setJoinAddr}
        onJoinPinChange={setJoinPin}
        joinAddrInputRef={joinAddrInputRef}
        joinPinInputRef={joinPinInputRef}
        onJoinSubmit={() => {
          void handleJoinSubmit()
        }}
        sas={sasState}
        onConfirmSas={() => {
          void handleConfirmSas()
        }}
        onCancel={() => {
          void handleCancelPairing()
        }}
      />

      {/* 吊销二次确认弹窗（非原生弹窗） */}
      <ConfirmDialog
        open={revokingPeer !== null}
        title={t('lanSync.revokeDialogTitle')}
        message={t('lanSync.revokeDialogMessage', {
          name: revokingPeer?.displayName ?? '',
        })}
        confirmLabel={t('lanSync.revokeDialogConfirm')}
        danger
        onCancel={() => setRevokingPeer(null)}
        onConfirm={() => {
          void handleConfirmRevoke()
        }}
      />

      {/* 损坏 lan_peers.json 备份并重置确认弹窗（复用 SyncTypedConfirmDialog） */}
      {resetDialogOpen && (
        <SyncTypedConfirmDialog
          open
          title={t('lanSync.corruptResetDialogTitle')}
          message={t('lanSync.corruptResetDialogMessage')}
          placeholder={t('lanSync.corruptResetConfirmPlaceholder')}
          confirmLabel={t('lanSync.corruptResetConfirmAction')}
          isValid={isResetConfirmValid}
          busy={busy}
          inputTestId="lan-reset-confirm-input"
          confirmTestId="lan-reset-confirm-submit"
          onCancel={() => setResetDialogOpen(false)}
          onConfirm={(val) => {
            void handleConfirmResetCorrupt(val)
          }}
        />
      )}
    </div>
  )
}
