//! Phase 3 局域网自动发现与 6 位配对码直连同步 IPC 封装（10 个命令）。
//!
//! 约束：
//! - 与 `src-tauri/src/lan_sync_commands.rs`（`camelCase` DTO、`snake_case` 枚举）逐字段一致；
//! - 零 `localStorage` / `sessionStorage` 写入，零配对码/SAS/私钥日志或回显；
//! - `lan_sync_status` 绝不回显 `pairingCode`，仅 `lanPairingStart` 一次性返回；
//! - 透传 `isAppLockedError`，完整映射设计规范 §7.3 全部 14 个新错误码与既有复用错误码。

import { invoke } from '@tauri-apps/api/core'
import { isAppLockedError } from '../appLock/api'
import { isMainWindowSyncAllowed } from './api'

export const LAN_DEFAULT_LISTEN_PORT = 47890
export const MAX_LAN_PEERS_COUNT = 64
export const LAN_PAIR_PIN_LENGTH = 6
export const LAN_PEERS_NEAR_LIMIT_THRESHOLD = 56

export type LanPeersLoadState =
  | 'ok'
  | 'missing'
  | 'corrupt'
  | 'unsupported_version'
  | 'payload_too_large'
  | 'reparse_point'
  | 'io'

export type LanPairingStage = 'idle' | 'waiting_peer' | 'awaiting_confirm'

export type LanPairingRole = 'initiator' | 'responder'

export type LanSyncRunStatus =
  | 'success'
  | 'partial_success'
  | 'vault_locked'
  | 'aborted'
  | 'failed'

export type LanSyncErrorCode =
  // 14 个新增局域网错误码（§7.3）
  | 'pairing_invalid_code'
  | 'pairing_exhausted'
  | 'pairing_expired'
  | 'pairing_busy'
  | 'pairing_sas_mismatch'
  | 'space_mismatch'
  | 'self_pairing_forbidden'
  | 'pubkey_mismatch'
  | 'peers_limit_reached'
  | 'lan_unreachable'
  | 'lan_port_in_use'
  | 'lan_disabled'
  | 'peer_revoked'
  | 'peer_busy'
  // 复用既有错误码
  | 'app_locked'
  | 'busy'
  | 'not_initialized'
  | 'vault_locked'
  | 'key_epoch_upgrade_required'
  | 'epoch_rollback'
  | 'corrupt'
  | 'unsupported_version'
  | 'confirmation_mismatch'
  | 'network'
  | 'aborted'
  | 'io'
  // 运行期校验与并发冲突
  | 'conflict'
  | 'invalid_input'
  | 'reparse_point'
  | 'payload_too_large'
  | 'internal'

const LAN_SYNC_ERROR_CODES: ReadonlySet<string> = new Set<LanSyncErrorCode>([
  'pairing_invalid_code',
  'pairing_exhausted',
  'pairing_expired',
  'pairing_busy',
  'pairing_sas_mismatch',
  'space_mismatch',
  'self_pairing_forbidden',
  'pubkey_mismatch',
  'peers_limit_reached',
  'lan_unreachable',
  'lan_port_in_use',
  'lan_disabled',
  'peer_revoked',
  'peer_busy',
  'app_locked',
  'busy',
  'not_initialized',
  'vault_locked',
  'key_epoch_upgrade_required',
  'epoch_rollback',
  'corrupt',
  'unsupported_version',
  'confirmation_mismatch',
  'network',
  'aborted',
  'io',
  'conflict',
  'invalid_input',
  'reparse_point',
  'payload_too_large',
  'internal',
])

export interface LanSyncError {
  code: LanSyncErrorCode
  backupSuffix?: string
}

// —— DTO（严格对齐 src-tauri/src/lan_sync_commands.rs camelCase 序列化） ——

export interface LanConfigDto {
  enabled: boolean
  autoSync: boolean
  listenPort: number
  allowLoopbackTest: boolean
}

export interface LanPeerDto {
  deviceId: string
  spaceId: string
  displayName: string
  pairedAtUnixMs: number
  lastSyncAtUnixMs: number | null
  lastKnownAddr: string | null
  lastErrorCode: string | null
  revoked: boolean
  revokedAtUnixMs: number | null
}

export interface LanDiscoveredPeerDto {
  addr: string
  sourceIp: string
  tcpPort: number
  pairingOpen: boolean
  syncReady: boolean
  lastSeenUnixMs: number
}

export interface LanPairingStatusSummaryDto {
  stage: LanPairingStage
  sessionId: string | null
  role: LanPairingRole | null
  expiresAtUnixMs: number | null
  failedPinAttempts: number
  sasCode: string | null
  sasWords: [string, string, string, string] | null
  peerDisplayName: string | null
  peerDeviceId: string | null
}

export interface LanSyncStatusDto {
  loadState: LanPeersLoadState
  unsupportedVersion: string | null
  lanConfigEpoch: number
  config: LanConfigDto
  tcpListening: boolean
  udpListening: boolean
  listenAddrs: string[]
  syncRunning: boolean
  globalPaused: boolean
  discoveredPeers: LanDiscoveredPeerDto[]
  peers: LanPeerDto[]
  pairing: LanPairingStatusSummaryDto
  lastErrorCode: string | null
}

export interface LanPairingStartResultDto {
  sessionId: string
  pairingCode: string
  expiresAtUnixMs: number
  listenAddrs: string[]
}

export interface LanPairingJoinResultDto {
  sessionId: string
  sasCode: string
  sasWords: [string, string, string, string]
  peerDisplayName: string
  peerDeviceId: string
}

export interface LanPairingConfirmResultDto {
  peer: LanPeerDto
  lanConfigEpoch: number
}

export interface LanPeerRevokeResultDto {
  deviceId: string
  revokedAtUnixMs: number
  lanConfigEpoch: number
  disconnectedActiveSession: boolean
}

export interface LanPeersResetResultDto {
  backupSuffix: string
  lanConfigEpoch: number
}

export interface LanPeersPruneResultDto {
  prunedCount: number
  lanConfigEpoch: number
}

export interface LanSyncPeerResultDto {
  peerDeviceId: string
  status: LanSyncRunStatus
  pushedCount: number
  pulledCount: number
  conflictCount: number
  failedCount: number
  missingOrCorruptCount: number
  vaultLockedSkippedCredentials: boolean
  errorCode: string | null
}

export interface LanSyncRunResultDto {
  status: LanSyncRunStatus
  peerResults: LanSyncPeerResultDto[]
  pushedCount: number
  pulledCount: number
  conflictCount: number
  failedCount: number
  vaultLockedSkippedCredentials: boolean
  errorCode: string | null
}

// —— 守卫与格式化工具 ——

export function isLanSyncStatusDto(value: unknown): value is LanSyncStatusDto {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.loadState === 'string' &&
    typeof v.config === 'object' &&
    v.config !== null &&
    Array.isArray(v.discoveredPeers) &&
    Array.isArray(v.peers) &&
    typeof v.pairing === 'object' &&
    v.pairing !== null
  )
}

export function isValidLanPortInput(port: number, allowLoopbackTest: boolean): boolean {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false
  if (allowLoopbackTest) return true
  return port >= 1024
}

export function isValidLanAddrPort(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || /\s/.test(trimmed)) return false
  let host = ''
  let portStr = ''
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx <= 1 || trimmed[closeIdx + 1] !== ':') return false
    host = trimmed.slice(1, closeIdx)
    portStr = trimmed.slice(closeIdx + 2)
    if (
      !host.includes(':') ||
      host.includes('[') ||
      host.includes(']') ||
      host.includes('/') ||
      host.includes('\\')
    ) {
      return false
    }
  } else {
    const colonIdx = trimmed.lastIndexOf(':')
    if (colonIdx <= 0 || trimmed.indexOf(':') !== colonIdx) return false
    host = trimmed.slice(0, colonIdx)
    portStr = trimmed.slice(colonIdx + 1)
    if (/[/\\]/.test(host)) return false
  }
  if (!/^[0-9]{1,5}$/.test(portStr)) return false
  const port = Number(portStr)
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function normalizePairingPin(raw: string): string {
  return raw.replace(/\s+/g, '')
}

export function isValidPairingPin(raw: string): boolean {
  return /^[0-9]{6}$/.test(normalizePairingPin(raw))
}

export function formatSixDigitCode(raw: string): string {
  const digits = normalizePairingPin(raw)
  if (digits.length === 6 && /^[0-9]{6}$/.test(digits)) {
    return `${digits.slice(0, 3)} ${digits.slice(3, 6)}`
  }
  return digits
}

export function shortDeviceId(deviceId: string): string {
  if (deviceId.length <= 16) return deviceId
  return `${deviceId.slice(0, 8)}…${deviceId.slice(-4)}`
}

export function formatCountdownMs(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000))
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0')
  const ss = String(totalSec % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export function parseLanSyncError(error: unknown): LanSyncError {
  if (isAppLockedError(error)) {
    return { code: 'app_locked' }
  }
  if (typeof error === 'object' && error !== null) {
    const obj = error as Record<string, unknown>
    const rawCode = obj.code
    if (typeof rawCode === 'string' && LAN_SYNC_ERROR_CODES.has(rawCode)) {
      const backupSuffix =
        typeof obj.backupSuffix === 'string' && obj.backupSuffix.length > 0
          ? obj.backupSuffix
          : undefined
      return {
        code: rawCode as LanSyncErrorCode,
        ...(backupSuffix !== undefined ? { backupSuffix } : {}),
      }
    }
  }
  if (typeof error === 'string') {
    const lower = error.toLowerCase()
    if (LAN_SYNC_ERROR_CODES.has(lower)) {
      return { code: lower as LanSyncErrorCode }
    }
  }
  return { code: 'internal' }
}

/** 将全部 14 个局域网新错误码与既有复用错误码映射至 `lanSync.err.*` i18n 键。 */
export function lanSyncErrorMessageKey(code: LanSyncErrorCode | string): string {
  switch (code) {
    case 'pairing_invalid_code':
      return 'lanSync.err.pairingInvalidCode'
    case 'pairing_exhausted':
      return 'lanSync.err.pairingExhausted'
    case 'pairing_expired':
      return 'lanSync.err.pairingExpired'
    case 'pairing_busy':
      return 'lanSync.err.pairingBusy'
    case 'pairing_sas_mismatch':
      return 'lanSync.err.pairingSasMismatch'
    case 'space_mismatch':
      return 'lanSync.err.spaceMismatch'
    case 'self_pairing_forbidden':
      return 'lanSync.err.selfPairingForbidden'
    case 'pubkey_mismatch':
      return 'lanSync.err.pubkeyMismatch'
    case 'peers_limit_reached':
      return 'lanSync.err.peersLimitReached'
    case 'lan_unreachable':
      return 'lanSync.err.lanUnreachable'
    case 'lan_port_in_use':
      return 'lanSync.err.lanPortInUse'
    case 'lan_disabled':
      return 'lanSync.err.lanDisabled'
    case 'peer_revoked':
      return 'lanSync.err.peerRevoked'
    case 'peer_busy':
      return 'lanSync.err.peerBusy'
    case 'app_locked':
      return 'lanSync.err.appLocked'
    case 'busy':
      return 'lanSync.err.busy'
    case 'not_initialized':
      return 'lanSync.err.notInitialized'
    case 'vault_locked':
      return 'lanSync.err.vaultLocked'
    case 'key_epoch_upgrade_required':
      return 'lanSync.err.keyEpochUpgradeRequired'
    case 'epoch_rollback':
      return 'lanSync.err.epochRollback'
    case 'corrupt':
      return 'lanSync.err.corrupt'
    case 'unsupported_version':
      return 'lanSync.err.unsupportedVersion'
    case 'confirmation_mismatch':
      return 'lanSync.err.confirmationMismatch'
    case 'network':
      return 'lanSync.err.network'
    case 'aborted':
      return 'lanSync.err.aborted'
    case 'io':
      return 'lanSync.err.io'
    case 'conflict':
      return 'lanSync.err.conflict'
    case 'invalid_input':
      return 'lanSync.err.invalidInput'
    case 'reparse_point':
      return 'lanSync.err.reparsePoint'
    case 'payload_too_large':
      return 'lanSync.err.payloadTooLarge'
    default:
      return 'lanSync.err.internal'
  }
}

export { isAppLockedError, isMainWindowSyncAllowed }

// —— 全部 10 个 Tauri IPC 强类型封装 ——

export function lanSyncStatus(): Promise<LanSyncStatusDto> {
  return invoke<LanSyncStatusDto>('lan_sync_status')
}

export function lanSyncSetConfig(params: {
  enabled: boolean
  autoSync: boolean
  listenPort: number
  allowLoopbackTest: boolean
}): Promise<LanSyncStatusDto> {
  return invoke<LanSyncStatusDto>('lan_sync_set_config', {
    enabled: params.enabled,
    autoSync: params.autoSync,
    listenPort: params.listenPort,
    allowLoopbackTest: params.allowLoopbackTest,
  })
}

export function lanPairingStart(): Promise<LanPairingStartResultDto> {
  return invoke<LanPairingStartResultDto>('lan_pairing_start')
}

export function lanPairingJoin(params: {
  addr: string
  pairingCode: string
}): Promise<LanPairingJoinResultDto> {
  return invoke<LanPairingJoinResultDto>('lan_pairing_join', {
    addr: params.addr,
    pairingCode: params.pairingCode,
  })
}

export function lanPairingConfirm(sessionId: string): Promise<LanPairingConfirmResultDto> {
  return invoke<LanPairingConfirmResultDto>('lan_pairing_confirm', {
    sessionId,
  })
}

export function lanPairingCancel(sessionId?: string | null): Promise<void> {
  return invoke<void>('lan_pairing_cancel', {
    sessionId: sessionId ?? null,
  })
}

export function lanPeerRevoke(deviceId: string): Promise<LanPeerRevokeResultDto> {
  return invoke<LanPeerRevokeResultDto>('lan_peer_revoke', {
    deviceId,
  })
}

export function lanSyncNow(peerDeviceId?: string | null): Promise<LanSyncRunResultDto> {
  return invoke<LanSyncRunResultDto>('lan_sync_now', {
    peerDeviceId: peerDeviceId ?? null,
  })
}

export function lanPeersResetCorrupt(
  confirmation: string,
): Promise<LanPeersResetResultDto> {
  return invoke<LanPeersResetResultDto>('lan_peers_reset_corrupt', {
    confirmation,
  })
}

export function lanPeersPruneRevoked(): Promise<LanPeersPruneResultDto> {
  return invoke<LanPeersPruneResultDto>('lan_peers_prune_revoked')
}
