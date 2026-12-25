//! Phase 1b 同步空间、`.tkman` 清单、`.tksnap` 加密快照与冲突中心 IPC 封装（16 个命令）。
//!
//! 约束：
//! - 与 `src-tauri/src/sync_commands.rs`（`camelCase` DTO）和
//!   `core/src/sync/snapshot.rs`（`SnapshotPreview`/`SnapshotConflict`/`SnapshotDecision` 为 `snake_case`）逐字段一致；
//! - 零 `localStorage` / `sessionStorage` 写入，零口令/恢复码/密钥日志或错误回显；
//! - 透传 `isAppLockedError` 与全部 35 个固定错误码（含可选 `backupSuffix`）。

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
  localRevisionCounter: number
  remoteRevisionCounter: number
  detectedAtUnixMs: number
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
 * - `host-owned` 凭证、`transfer_event` 与 `setting` 严格禁止 `keep_both`。
 */
export function filterAllowedResolutions(
  kind: RecordKind,
  isHostOwned: boolean,
  allowedFromBackend: readonly ConflictResolution[],
): ConflictResolution[] {
  const forbidKeepBoth =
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
    case 'io':
      return 'syncBackup.errIo'
    case 'internal':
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
