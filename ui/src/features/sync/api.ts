//! Phase 1b / 2a / 2b / 2c 同步空间、`.tkman` 清单、`.tksnap` 加密快照、冲突中心与云端同步副本（WebDAV / S3 / Gist）IPC 封装（24 个命令）。
//!
//! 约束：
//! - 与 `src-tauri/src/sync_commands.rs`（`camelCase` DTO）和
//!   `core/src/sync/snapshot.rs`（`SnapshotPreview`/`SnapshotConflict`/`SnapshotDecision` 为 `snake_case`）
//!   以及 `core/src/sync/scheduler.rs`（`ReplicaCapabilities` 为 `snake_case`、`ReplicaKind` 为 `web_dav` 等）逐字段一致；
//! - 零 `localStorage` / `sessionStorage` 写入，零口令/密码/恢复码/密钥日志或错误回显；
//! - 透传 `isAppLockedError` 与全部固定错误码（含可选 `backupSuffix`）。

import { invoke } from '@tauri-apps/api/core'
import { isAppLockedError } from '../appLock/api'
import { useAppLockStore } from '../appLock/appLockStore'
import { readPopoutBootstrap } from '../sftp/popoutQuery'

export const MIN_SYNC_PASSPHRASE_CHARS = 12
export const MAX_SYNC_PASSPHRASE_BYTES = 4096

export type LocalSyncIndexLoadState =
  | 'ok'
  | 'missing'
  | 'corrupt'
  | 'unsupported_version'
  | 'payload_too_large'
  | 'reparse_point'
  | 'io'

export type RecordKind =
  | 'bookmark'
  | 'group'
  | 'credential'
  | 'setting'
  | 'connection_event'
  | 'command_event'
  | 'transfer_event'

export type ConflictResolution = 'keep_local' | 'keep_remote' | 'keep_both'

export type SnapshotScope = 'config' | 'credentials' | 'history'

export type SyncAuthMode = 'passphrase' | 'recovery_code'

export type ReplicaKind = 'web_dav' | 's3' | 'gist' | 'lan'

export type ReplicaAuthMode = 'auto' | 'basic' | 'digest' | 'none'

export type SyncReplicasLoadState =
  | 'ok'
  | 'missing'
  | 'corrupt'
  | 'unsupported_version'
  | 'payload_too_large'
  | 'reparse_point'
  | 'io'

export type SyncSchedulerStatus =
  | 'idle'
  | 'syncing'
  | 'partial_success'
  | 'failed'
  | 'waiting_network'
  | 'vault_locked'
  | 'paused'

export type ReplicaOverlapStatus =
  | 'ok'
  | 'gist_delayed_only'
  | 'no_common_auto_replica'

export type RemoteSpaceManifestIssue =
  | 'none'
  | 'corrupt_or_wrong_key'
  | 'unsupported_version'
  | 'epoch_rollback'
  | 'key_epoch_upgrade_required'

export type SyncRunOutcomeStatus =
  | 'success'
  | 'partial_success'
  | 'vault_locked'
  | 'aborted'
  | 'failed'

export type SyncIpcErrorCode =
  | 'app_locked'
  | 'busy'
  | 'throttled'
  | 'invalid_input'
  | 'passphrase_too_short'
  | 'passphrase_mismatch'
  | 'bad_credentials'
  | 'invalid_recovery_code'
  | 'space_already_exists'
  | 'not_initialized'
  | 'corrupt'
  | 'unsupported_version'
  | 'vault_locked'
  | 'already_exists'
  | 'unsafe_path'
  | 'file_not_found'
  | 'payload_too_large'
  | 'reparse_point'
  | 'decrypt_failed'
  | 'integrity_failed'
  | 'scope_violation'
  | 'preview_stale'
  | 'invalid_decisions'
  | 'host_owned_keep_both_forbidden'
  | 'conflict_not_found'
  | 'conflict'
  | 'unsupported_conflict_apply'
  | 'invalid_totp'
  | 'confirmation_mismatch'
  | 'key_protector_unavailable'
  | 'key_protector_failed'
  | 'backup_failed'
  | 'rollback_incomplete'
  | 'network'
  | 'auth'
  | 'permission'
  | 'rate_limited'
  | 'tls'
  | 'unsupported'
  | 'clock_skew'
  | 'key_epoch_upgrade_required'
  | 'epoch_rollback'
  | 'device_revoked'
  | 'replica_not_found'
  | 'replica_kind_unsupported'
  | 'missing_credentials'
  | 'public_gist_rejected'
  | 'aborted'
  | 'io'
  | 'internal'

const SYNC_IPC_ERROR_CODES: ReadonlySet<string> = new Set<SyncIpcErrorCode>([
  'app_locked',
  'busy',
  'throttled',
  'invalid_input',
  'passphrase_too_short',
  'passphrase_mismatch',
  'bad_credentials',
  'invalid_recovery_code',
  'space_already_exists',
  'not_initialized',
  'corrupt',
  'unsupported_version',
  'vault_locked',
  'already_exists',
  'unsafe_path',
  'file_not_found',
  'payload_too_large',
  'reparse_point',
  'decrypt_failed',
  'integrity_failed',
  'scope_violation',
  'preview_stale',
  'invalid_decisions',
  'host_owned_keep_both_forbidden',
  'conflict_not_found',
  'conflict',
  'unsupported_conflict_apply',
  'invalid_totp',
  'confirmation_mismatch',
  'key_protector_unavailable',
  'key_protector_failed',
  'backup_failed',
  'rollback_incomplete',
  'network',
  'auth',
  'permission',
  'rate_limited',
  'tls',
  'unsupported',
  'clock_skew',
  'key_epoch_upgrade_required',
  'epoch_rollback',
  'device_revoked',
  'replica_not_found',
  'replica_kind_unsupported',
  'missing_credentials',
  'public_gist_rejected',
  'aborted',
  'io',
  'internal',
])

export interface SyncIpcError {
  code: SyncIpcErrorCode
  backupSuffix?: string
}

// —— DTOs（严格匹配 Rust 序列化命名） ——

export interface SyncStatusDto {
  initialized: boolean
  loadState: LocalSyncIndexLoadState
  unsupportedVersion: string | null
  spaceId: string | null
  deviceId: string | null
  deviceDisplayName: string | null
  keyEpoch: number | null
  previousEpochCount: number
  credentialSyncEnabled: boolean
  pendingPushCount: number
  conflictCount: number
  lamportClock: number
  lastSyncError: string | null
}

export interface SyncCreateSpaceResultDto {
  status: SyncStatusDto
  recoveryCode: string
}

export type SyncRotateRequestDto =
  | {
      mode: 'changePassphrase'
      authMode: SyncAuthMode
      currentSecret: string
      newPassphrase: string
      newPassphraseConfirm: string
    }
  | {
      mode: 'rotateRootKey'
      authMode: SyncAuthMode
      currentSecret: string
      newPassphrase: string
      newPassphraseConfirm: string
    }

export interface SyncRotateResultDto {
  status: SyncStatusDto
  newRecoveryCode?: string
}

export interface SyncBackupActionResultDto {
  backupFile: string
}

export interface SyncExportResultDto {
  bytesWritten: number
}

export interface SnapshotExportRequestDto {
  path: string
  overwrite?: boolean
  passphrase: string
  passphraseConfirm: string
  scopes: SnapshotScope[]
  includeCommandHistory?: boolean
  confirmIncludeCredentials?: boolean
}

/** 对应 `core/src/sync/snapshot.rs` 的 `SnapshotConflict`（`snake_case`）。 */
export interface SnapshotConflictDto {
  record_id: string
  kind: RecordKind
  is_host_owned: boolean
  allowed_resolutions: ConflictResolution[]
  has_totp: boolean
  remote_target_hint: string | null
  invalid_reason: string | null
}

/** 对应 `core/src/sync/snapshot.rs` 的 `SnapshotDecision`（`snake_case`）。 */
export interface SnapshotDecisionDto {
  record_id: string
  resolution: ConflictResolution
}

/** 对应 `core/src/sync/snapshot.rs` 的 `SnapshotPreview`（`snake_case`）。 */
export interface SnapshotPreviewDto {
  preview_token: string
  created_at_unix_ms: number
  scopes: SnapshotScope[]
  added: string[]
  modified: string[]
  unchanged_count: number
  conflicts: SnapshotConflictDto[]
  invalid_records: string[]
}

export interface SnapshotApplyResultDto {
  addedCount: number
  updatedCount: number
  skippedCount: number
  invalidCount: number
  backupSuffix: string | null
  syncDirtyEnqueued: number
  syncIndexUpdateFailed: boolean
}

export interface SyncConflictDto {
  recordId: string
  kind: RecordKind
  isHostOwned: boolean
  allowedResolutions: ConflictResolution[]
  hasTotp: boolean
  remoteTargetHint: string | null
  invalidReason: string | null
  remoteDeleted: boolean
  localDeleted: boolean
  localRevisionCounter: number
  remoteRevisionCounter: number
  detectedAtUnixMs: number
}

// —— Phase 2a / 2b / 2c 云端同步副本（WebDAV / S3 / Gist）与手动同步 DTO ——

/** 对应 `core/src/sync/scheduler.rs` 的 `ReplicaCapabilities`（`snake_case`）。 */
export interface ReplicaCapabilitiesDto {
  supports_conditional_write: boolean
  supports_etag: boolean
  supports_pagination: boolean
  supports_rate_limit_hint: boolean
  supports_directory_listing: boolean
  binary_safe: boolean
  auth_schemes: string[]
}

export interface SyncReplicaDto {
  id: string
  displayName: string
  kind: ReplicaKind
  enabled: boolean
  endpointUrl: string
  pathPrefix: string
  authMode: ReplicaAuthMode
  allowInsecureHttpLoopback: boolean
  hasCredentials: boolean
  region: string | null
  bucket: string | null
  pathStyle: boolean
  hasSessionToken: boolean
  bucketContainsDot: boolean
  gistId?: string | null
  fingerprint: string
  lastSyncAtUnixMs: number | null
  lastErrorCode: string | null
  lastCapabilities: ReplicaCapabilitiesDto | null
  createdAtUnixMs: number
  updatedAtUnixMs: number
}

export interface SyncReplicasListDto {
  loadState: SyncReplicasLoadState
  unsupportedVersion: string | null
  paused: boolean
  syncRunning: boolean
  schedulerStatus: SyncSchedulerStatus
  replicaConfigEpoch: number
  overlapStatus: ReplicaOverlapStatus
  remoteSpaceIssue: RemoteSpaceManifestIssue
  lastRunAtUnixMs: number | null
  lastErrorCode: string | null
  lastRedactedSummary: string | null
  lastPushedCount: number
  lastPulledCount: number
  lastFailedCount: number
  lastUncommittedUploadedCount: number
  vaultLockedSkippedCredentials: boolean
  credentialSyncRemoteOverride: boolean
  replicas: SyncReplicaDto[]
}

export interface SyncReplicaUpsertRequestDto {
  id?: string | null
  displayName: string
  kind: ReplicaKind
  enabled: boolean
  endpointUrl: string
  pathPrefix: string
  authMode: ReplicaAuthMode
  allowInsecureHttpLoopback: boolean
  username?: string | null
  password?: string | null
  region?: string | null
  bucket?: string | null
  pathStyle?: boolean | null
  accessKeyId?: string | null
  secretAccessKey?: string | null
  sessionToken?: string | null
  clearSessionToken?: boolean
  gistId?: string | null
  accessToken?: string | null
}

export interface SyncReplicaTestRequestDto {
  replicaId?: string | null
  kind?: ReplicaKind | null
  endpointUrl?: string | null
  pathPrefix?: string | null
  authMode?: ReplicaAuthMode | null
  allowInsecureHttpLoopback?: boolean | null
  username?: string | null
  password?: string | null
  region?: string | null
  bucket?: string | null
  pathStyle?: boolean | null
  accessKeyId?: string | null
  secretAccessKey?: string | null
  sessionToken?: string | null
  clearSessionToken?: boolean
  gistId?: string | null
  accessToken?: string | null
}

export interface SyncReplicaProbeDto {
  reachable: boolean
  hasSpaceManifest: boolean
  capabilities: ReplicaCapabilitiesDto | null
  errorCode: string | null
}

export interface SyncReplicaRunSummaryDto {
  replicaId: string
  kind: ReplicaKind
  status: SyncRunOutcomeStatus
  pushedCount: number
  pulledCount: number
  failedCount: number
  missingOrCorruptCount: number
  missingDeviceCount: number
  uncommittedUploadedCount: number
  manifestUploaded: boolean
  errorCode: string | null
  remoteSpaceIssue: RemoteSpaceManifestIssue
  redactedSummary: string
}

export interface SyncRunResultDto {
  status: SyncSchedulerStatus
  replicaResults: SyncReplicaRunSummaryDto[]
  pushedCount: number
  pulledCount: number
  conflictCount: number
  failedCount: number
  missingOrCorruptCount: number
  missingDeviceCount: number
  uncommittedUploadedCount: number
  vaultLockedSkippedCredentials: boolean
  credentialSyncRemoteOverride: boolean
  overlapStatus: ReplicaOverlapStatus
  remoteSpaceIssue: RemoteSpaceManifestIssue
  errorCode: string | null
  redactedSummary: string
}

// —— 守卫与校验工具 ——

export function hasTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export function isSyncStatusDto(value: unknown): value is SyncStatusDto {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.initialized === 'boolean' && typeof v.loadState === 'string'
}

export function isSyncReplicasListDto(value: unknown): value is SyncReplicasListDto {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.loadState === 'string' &&
    typeof v.paused === 'boolean' &&
    typeof v.schedulerStatus === 'string' &&
    Array.isArray(v.replicas)
  )
}

export function isMainWindowSyncAllowed(): boolean {
  if (typeof window === 'undefined') return false
  if (!hasTauriRuntime()) return false
  if (readPopoutBootstrap().kind !== 'main') return false
  return useAppLockStore.getState().status?.locked !== true
}

export function countCodePoints(value: string): number {
  return Array.from(value).length
}

export function isValidSyncPassphrase(value: string): boolean {
  return countCodePoints(value) >= MIN_SYNC_PASSPHRASE_CHARS
}

export function isLeaveConfirmValid(input: string): boolean {
  const trimmed = input.trim()
  return trimmed.toUpperCase() === 'LEAVE' || trimmed === '退出'
}

export function isResetConfirmValid(input: string): boolean {
  const trimmed = input.trim()
  return trimmed.toUpperCase() === 'RESET' || trimmed === '重置'
}

/**
 * 防御性过滤允许的冲突裁决：
 * - `host-owned` 凭证、`transfer_event`、`setting` 与墓碑冲突（远端/本地已删除）严格禁止 `keep_both`。
 */
export function filterAllowedResolutions(
  kind: RecordKind,
  isHostOwned: boolean,
  allowedFromBackend: readonly ConflictResolution[],
  isTombstone = false,
): ConflictResolution[] {
  const forbidKeepBoth =
    isTombstone ||
    (kind === 'credential' && isHostOwned) ||
    kind === 'transfer_event' ||
    kind === 'setting'
  return allowedFromBackend.filter((r) => !(forbidKeepBoth && r === 'keep_both'))
}

export function parseSyncIpcError(error: unknown): SyncIpcError {
  if (isAppLockedError(error)) {
    return { code: 'app_locked' }
  }
  if (typeof error === 'object' && error !== null) {
    const obj = error as Record<string, unknown>
    const rawCode = obj.code
    if (typeof rawCode === 'string' && SYNC_IPC_ERROR_CODES.has(rawCode)) {
      const backupSuffix =
        typeof obj.backupSuffix === 'string' && obj.backupSuffix.length > 0
          ? obj.backupSuffix
          : undefined
      return {
        code: rawCode as SyncIpcErrorCode,
        ...(backupSuffix !== undefined ? { backupSuffix } : {}),
      }
    }
  }
  if (typeof error === 'string') {
    const lower = error.toLowerCase()
    if (SYNC_IPC_ERROR_CODES.has(lower)) {
      return { code: lower as SyncIpcErrorCode }
    }
  }
  return { code: 'internal' }
}

export function syncErrorMessageKey(code: SyncIpcErrorCode): string {
  switch (code) {
    case 'app_locked':
      return 'syncBackup.errAppLocked'
    case 'busy':
      return 'syncBackup.errBusy'
    case 'throttled':
      return 'syncBackup.errThrottled'
    case 'invalid_input':
      return 'syncBackup.errInvalidInput'
    case 'passphrase_too_short':
      return 'syncBackup.errPassphraseTooShort'
    case 'passphrase_mismatch':
      return 'syncBackup.errPassphraseMismatch'
    case 'bad_credentials':
      return 'syncBackup.errBadCredentials'
    case 'invalid_recovery_code':
      return 'syncBackup.errInvalidRecoveryCode'
    case 'space_already_exists':
      return 'syncBackup.errSpaceAlreadyExists'
    case 'not_initialized':
      return 'syncBackup.errNotInitialized'
    case 'corrupt':
      return 'syncBackup.errCorrupt'
    case 'unsupported_version':
      return 'syncBackup.errUnsupportedVersion'
    case 'vault_locked':
      return 'syncBackup.errVaultLocked'
    case 'already_exists':
      return 'syncBackup.errAlreadyExists'
    case 'unsafe_path':
      return 'syncBackup.errUnsafePath'
    case 'file_not_found':
      return 'syncBackup.errFileNotFound'
    case 'payload_too_large':
      return 'syncBackup.errPayloadTooLarge'
    case 'reparse_point':
      return 'syncBackup.errReparsePoint'
    case 'decrypt_failed':
      return 'syncBackup.errDecryptFailed'
    case 'integrity_failed':
      return 'syncBackup.errIntegrityFailed'
    case 'scope_violation':
      return 'syncBackup.errScopeViolation'
    case 'preview_stale':
      return 'syncBackup.errPreviewStale'
    case 'invalid_decisions':
      return 'syncBackup.errInvalidDecisions'
    case 'host_owned_keep_both_forbidden':
      return 'syncBackup.errHostOwnedKeepBothForbidden'
    case 'conflict_not_found':
      return 'syncBackup.errConflictNotFound'
    case 'conflict':
      return 'syncBackup.errConflict'
    case 'unsupported_conflict_apply':
      return 'syncBackup.errUnsupportedConflictApply'
    case 'invalid_totp':
      return 'syncBackup.errInvalidTotp'
    case 'confirmation_mismatch':
      return 'syncBackup.errConfirmationMismatch'
    case 'key_protector_unavailable':
      return 'syncBackup.errKeyProtectorUnavailable'
    case 'key_protector_failed':
      return 'syncBackup.errKeyProtectorFailed'
    case 'backup_failed':
      return 'syncBackup.errBackupFailed'
    case 'rollback_incomplete':
      return 'syncBackup.errRollbackIncomplete'
    case 'network':
      return 'syncBackup.errNetwork'
    case 'auth':
      return 'syncBackup.errAuth'
    case 'permission':
      return 'syncBackup.errPermission'
    case 'rate_limited':
      return 'syncBackup.errRateLimited'
    case 'tls':
      return 'syncBackup.errTls'
    case 'unsupported':
      return 'syncBackup.errUnsupported'
    case 'clock_skew':
      return 'syncBackup.errClockSkew'
    case 'key_epoch_upgrade_required':
      return 'syncBackup.errKeyEpochUpgradeRequired'
    case 'epoch_rollback':
      return 'syncBackup.errEpochRollback'
    case 'device_revoked':
      return 'syncBackup.errDeviceRevoked'
    case 'replica_not_found':
      return 'syncBackup.errReplicaNotFound'
    case 'replica_kind_unsupported':
      return 'syncBackup.errReplicaKindUnsupported'
    case 'missing_credentials':
      return 'syncBackup.errMissingCredentials'
    case 'public_gist_rejected':
      return 'syncBackup.errPublicGistRejected'
    case 'aborted':
      return 'syncBackup.errAborted'
    case 'io':
      return 'syncBackup.errIo'
    case 'internal':
      return 'syncBackup.errInternal'
  }
}

/** 将适配器/同步运行返回的固定脱敏错误码映射为 i18n 文案键（永不回显原始文本）。 */
export function syncAdapterErrorMessageKey(code: string): string {
  switch (code) {
    case 'network':
      return 'syncBackup.errNetwork'
    case 'auth':
      return 'syncBackup.errAuth'
    case 'permission':
      return 'syncBackup.errPermission'
    case 'rate_limited':
      return 'syncBackup.errRateLimited'
    case 'conflict':
      return 'syncBackup.errConflict'
    case 'not_found':
      return 'syncBackup.errReplicaRemoteNotFound'
    case 'corrupt':
      return 'syncBackup.errCorrupt'
    case 'payload_too_large':
      return 'syncBackup.errPayloadTooLarge'
    case 'public_gist_rejected':
      return 'syncBackup.errPublicGistRejected'
    case 'tls':
      return 'syncBackup.errTls'
    case 'unsupported':
      return 'syncBackup.errUnsupported'
    case 'clock_skew':
      return 'syncBackup.errClockSkew'
    case 'unsupported_version':
      return 'syncBackup.errUnsupportedVersion'
    case 'key_epoch_upgrade_required':
      return 'syncBackup.errKeyEpochUpgradeRequired'
    case 'epoch_rollback':
      return 'syncBackup.errEpochRollback'
    case 'device_revoked':
      return 'syncBackup.errDeviceRevoked'
    case 'vault_locked':
      return 'syncBackup.errVaultLocked'
    case 'aborted':
      return 'syncBackup.errAborted'
    case 'missing_credentials':
      return 'syncBackup.errMissingCredentials'
    case 'app_locked':
      return 'syncBackup.errAppLocked'
    case 'busy':
      return 'syncBackup.errBusy'
    case 'missing_device':
      return 'syncBackup.errMissingDevice'
    case 'unknown_device':
      return 'syncBackup.errUnknownDevice'
    case 'replay_or_fork':
      return 'syncBackup.errReplayOrFork'
    case 'missing_record':
      return 'syncBackup.errMissingRecord'
    case 'epoch_mismatch':
      return 'syncBackup.errEpochMismatch'
    case 'failed':
      return 'syncBackup.errSyncFailed'
    case 'partial_success':
      return 'syncBackup.replicaStatusPartialSuccess'
    default:
      return 'syncBackup.errInternal'
  }
}

export { isAppLockedError }

// —— 全部 16 个 IPC 强类型封装 ——

export function syncStatus(): Promise<SyncStatusDto> {
  return invoke<SyncStatusDto>('sync_status')
}

export function syncCreateSpace(params: {
  passphrase: string
  passphraseConfirm: string
  deviceDisplayName?: string | null
}): Promise<SyncCreateSpaceResultDto> {
  return invoke<SyncCreateSpaceResultDto>('sync_create_space', {
    passphrase: params.passphrase,
    passphraseConfirm: params.passphraseConfirm,
    deviceDisplayName: params.deviceDisplayName ?? null,
  })
}

export function syncJoinSpace(params: {
  manifestPath?: string | null
  manifestB64?: string | null
  authMode: SyncAuthMode
  secret: string
  deviceDisplayName?: string | null
}): Promise<SyncStatusDto> {
  return invoke<SyncStatusDto>('sync_join_space', {
    manifestPath: params.manifestPath ?? null,
    manifestB64: params.manifestB64 ?? null,
    authMode: params.authMode,
    secret: params.secret,
    deviceDisplayName: params.deviceDisplayName ?? null,
  })
}

export function syncSetCredentialSync(enabled: boolean): Promise<SyncStatusDto> {
  return invoke<SyncStatusDto>('sync_set_credential_sync', { enabled })
}

export function syncRotatePassphraseOrKey(
  request: SyncRotateRequestDto,
): Promise<SyncRotateResultDto> {
  return invoke<SyncRotateResultDto>('sync_rotate_passphrase_or_key', { request })
}

export function syncLeaveLocalSpace(
  confirmation: string,
): Promise<SyncBackupActionResultDto> {
  return invoke<SyncBackupActionResultDto>('sync_leave_local_space', {
    confirmation,
  })
}

export function syncResetCorruptIndex(
  confirmation: string,
): Promise<SyncBackupActionResultDto> {
  return invoke<SyncBackupActionResultDto>('sync_reset_corrupt_index', {
    confirmation,
  })
}

export function syncPickManifestPath(
  mode: 'export' | 'import',
  suggestedName?: string | null,
): Promise<string | null> {
  return invoke<string | null>('sync_pick_manifest_path', {
    mode,
    suggestedName: suggestedName ?? null,
  })
}

export function syncExportManifest(
  path: string,
  overwrite = false,
): Promise<SyncExportResultDto> {
  return invoke<SyncExportResultDto>('sync_export_manifest', { path, overwrite })
}

export function syncPickSnapshotExportPath(
  suggestedName?: string | null,
): Promise<string | null> {
  return invoke<string | null>('sync_pick_snapshot_export_path', {
    suggestedName: suggestedName ?? null,
  })
}

export function syncPickSnapshotImportPath(): Promise<string | null> {
  return invoke<string | null>('sync_pick_snapshot_import_path')
}

export function syncSnapshotExport(
  request: SnapshotExportRequestDto,
): Promise<SyncExportResultDto> {
  return invoke<SyncExportResultDto>('sync_snapshot_export', { request })
}

export function syncSnapshotPreview(
  path: string,
  passphrase: string,
): Promise<SnapshotPreviewDto> {
  return invoke<SnapshotPreviewDto>('sync_snapshot_preview', { path, passphrase })
}

export function syncSnapshotApply(
  previewToken: string,
  decisions: SnapshotDecisionDto[],
): Promise<SnapshotApplyResultDto> {
  return invoke<SnapshotApplyResultDto>('sync_snapshot_apply', {
    previewToken,
    decisions,
  })
}

export function syncConflictsList(): Promise<SyncConflictDto[]> {
  return invoke<SyncConflictDto[]>('sync_conflicts_list')
}

export function syncConflictResolve(
  recordId: string,
  resolution: ConflictResolution,
): Promise<SyncStatusDto> {
  return invoke<SyncStatusDto>('sync_conflict_resolve', { recordId, resolution })
}

// —— Phase 2a / 2b / 2c：8 条云端同步副本（WebDAV / S3 / Gist）与手动推拉 IPC 封装 ——

export function syncReplicasList(): Promise<SyncReplicasListDto> {
  return invoke<SyncReplicasListDto>('sync_replicas_list')
}

export function syncReplicaUpsert(
  request: SyncReplicaUpsertRequestDto,
): Promise<SyncReplicaDto> {
  return invoke<SyncReplicaDto>('sync_replica_upsert', { request })
}

export function syncReplicaSetEnabled(
  replicaId: string,
  enabled: boolean,
): Promise<SyncReplicasListDto> {
  return invoke<SyncReplicasListDto>('sync_replica_set_enabled', {
    replicaId,
    enabled,
  })
}

export function syncReplicaDelete(
  replicaId: string,
): Promise<SyncReplicasListDto> {
  return invoke<SyncReplicasListDto>('sync_replica_delete', { replicaId })
}

export function syncReplicaTestConnection(
  request: SyncReplicaTestRequestDto,
): Promise<SyncReplicaProbeDto> {
  return invoke<SyncReplicaProbeDto>('sync_replica_test_connection', { request })
}

export function syncRunNow(
  replicaId?: string | null,
): Promise<SyncRunResultDto> {
  return invoke<SyncRunResultDto>('sync_run_now', {
    replicaId: replicaId ?? null,
  })
}

export function syncSetPaused(paused: boolean): Promise<SyncReplicasListDto> {
  return invoke<SyncReplicasListDto>('sync_set_paused', { paused })
}

export function syncReplicasResetCorrupt(
  confirmation: string,
): Promise<SyncBackupActionResultDto> {
  return invoke<SyncBackupActionResultDto>('sync_replicas_reset_corrupt', {
    confirmation,
  })
}
