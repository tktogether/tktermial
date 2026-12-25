//! M3 B7（M3b-4）会话恢复前端 IPC 契约封装。
//!
//! 约束：
//! - 全部 7 个命令均属 M3 B4 应用锁门禁命令；
//! - 字段名与 `src-tauri/src/session_restore.rs` `camelCase` DTO 完全一致；
//! - 错误码统一映射为 `sessionRestore.err*` i18n key，零路径/正文/秘密回显。

import { invoke } from '@tauri-apps/api/core'
import { isAppLockedError } from '../appLock/api'

export { isAppLockedError }

export type SessionRestoreKind = 'ssh' | 'local'

export type SessionRestoreConfigLoadState =
  | 'ok'
  | 'missing'
  | 'corrupt'
  | 'unsupported_version'
  | 'io'

export type SessionRestoreErrorCode =
  | 'app_locked'
  | 'disabled'
  | 'invalid_id'
  | 'invalid_payload'
  | 'payload_too_large'
  | 'config_corrupt'
  | 'not_found'
  | 'corrupt'
  | 'reparse_point'
  | 'io'

export interface SessionRestoreMetaDto {
  id: string
  kind: SessionRestoreKind
  bookmarkId: string | null
  label: string
  cols: number
  rows: number
  savedAtUnixMs: number
  scrollOffsetFromBottom: number
  lineCount: number
  truncated: boolean
}

export interface SessionRestoreSnapshotDto extends SessionRestoreMetaDto {
  contentAnsi: string
}

export interface SessionRestoreConfigDto {
  persistEnabled: boolean
  configState: SessionRestoreConfigLoadState
  snapshots: SessionRestoreMetaDto[]
  skippedCorruptCount: number
  dirPath: string
}

export interface SessionRestoreResetResultDto {
  backupPath: string | null
  config: SessionRestoreConfigDto
}

export interface SaveSessionRestoreInput {
  kind: SessionRestoreKind
  bookmarkId: string | null
  label: string
  cols: number
  rows: number
  scrollOffsetFromBottom: number
  contentAnsi: string
}

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<SessionRestoreErrorCode>([
  'app_locked',
  'disabled',
  'invalid_id',
  'invalid_payload',
  'payload_too_large',
  'config_corrupt',
  'not_found',
  'corrupt',
  'reparse_point',
  'io',
])

export function parseSessionRestoreErrorCode(error: unknown): SessionRestoreErrorCode {
  if (typeof error === 'object' && error !== null) {
    const code = (error as Record<string, unknown>).code
    if (typeof code === 'string' && KNOWN_ERROR_CODES.has(code)) {
      return code as SessionRestoreErrorCode
    }
  }
  if (typeof error === 'string') {
    const lower = error.toLowerCase()
    if (lower.includes('app_locked')) return 'app_locked'
    if (KNOWN_ERROR_CODES.has(lower)) return lower as SessionRestoreErrorCode
  }
  return 'io'
}

export function sessionRestoreErrorMessageKey(code: SessionRestoreErrorCode): string {
  switch (code) {
    case 'app_locked':
      return 'sessionRestore.errAppLocked'
    case 'disabled':
      return 'sessionRestore.errDisabled'
    case 'invalid_id':
      return 'sessionRestore.errInvalidId'
    case 'invalid_payload':
      return 'sessionRestore.errInvalidPayload'
    case 'payload_too_large':
      return 'sessionRestore.errPayloadTooLarge'
    case 'config_corrupt':
      return 'sessionRestore.errConfigCorrupt'
    case 'not_found':
      return 'sessionRestore.errNotFound'
    case 'corrupt':
      return 'sessionRestore.errCorrupt'
    case 'reparse_point':
      return 'sessionRestore.errReparsePoint'
    case 'io':
    default:
      return 'sessionRestore.errIo'
  }
}

export function isSessionRestoreBlockedConfigState(
  state: SessionRestoreConfigLoadState | null,
): boolean {
  return state === 'corrupt' || state === 'unsupported_version' || state === 'io'
}

export async function getSessionRestoreConfig(): Promise<SessionRestoreConfigDto> {
  return invoke<SessionRestoreConfigDto>('session_restore_get_config')
}

export async function setSessionRestoreEnabled(
  enabled: boolean,
): Promise<SessionRestoreConfigDto> {
  return invoke<SessionRestoreConfigDto>('session_restore_set_enabled', { enabled })
}

export async function resetSessionRestoreConfig(): Promise<SessionRestoreResetResultDto> {
  return invoke<SessionRestoreResetResultDto>('session_restore_reset_config')
}

export async function saveSessionRestoreSnapshot(
  input: SaveSessionRestoreInput,
): Promise<SessionRestoreMetaDto> {
  return invoke<SessionRestoreMetaDto>('session_restore_save', { input })
}

export async function loadSessionRestoreSnapshot(
  id: string,
): Promise<SessionRestoreSnapshotDto> {
  return invoke<SessionRestoreSnapshotDto>('session_restore_load', { id })
}

export async function deleteSessionRestoreSnapshot(id: string): Promise<void> {
  await invoke<void>('session_restore_delete', { id })
}

export async function clearAllSessionRestoreSnapshots(): Promise<number> {
  return invoke<number>('session_restore_clear_all')
}
