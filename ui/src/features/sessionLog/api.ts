//! M3 B6（M3b-3）会话日志前端 IPC 契约封装。
//!
//! - 全部 6 个新命令均为 M3 B4 应用锁门禁命令；
//! - `session-log://status` 事件受后端 `locked_flag` 门控；
//! - 错误码统一映射为 `sessionLog.err*` i18n key，绝不回显原始路径/OS 原文。

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

export const SESSION_LOG_STATUS_EVENT = 'session-log://status'

export type SessionLogFormat = 'plain' | 'raw'

export type SessionLogState =
  | 'idle'
  | 'active'
  | 'stopped'
  | 'stopped_cap_reached'
  | 'stopped_error'

export type SessionLogErrorCode =
  | 'app_locked'
  | 'already_active'
  | 'invalid_path'
  | 'already_exists'
  | 'not_found'
  | 'in_use'
  | 'reparse_point'
  | 'backpressure_overflow'
  | 'io'
  | 'unavailable'

export interface SessionLogStatusDto {
  sessionId: number
  state: SessionLogState
  format?: SessionLogFormat
  fileName?: string
  path?: string
  bytesWritten: number
  maxBytes: number
  error?: SessionLogErrorCode
}

export interface SessionLogFileDto {
  fileName: string
  path: string
  sizeBytes: number
  modifiedAtMs: number
  active: boolean
}

export interface SessionLogListDto {
  dirPath: string
  files: SessionLogFileDto[]
}

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<SessionLogErrorCode>([
  'app_locked',
  'already_active',
  'invalid_path',
  'already_exists',
  'not_found',
  'in_use',
  'reparse_point',
  'backpressure_overflow',
  'io',
  'unavailable',
])

export function parseSessionLogErrorCode(error: unknown): SessionLogErrorCode {
  if (typeof error === 'object' && error !== null) {
    const code = (error as Record<string, unknown>).code
    if (typeof code === 'string' && KNOWN_ERROR_CODES.has(code)) {
      return code as SessionLogErrorCode
    }
  }
  if (typeof error === 'string') {
    const lower = error.toLowerCase()
    if (lower.includes('app_locked')) return 'app_locked'
    if (KNOWN_ERROR_CODES.has(lower)) return lower as SessionLogErrorCode
  }
  return 'io'
}

export function sessionLogErrorMessageKey(code: SessionLogErrorCode): string {
  switch (code) {
    case 'app_locked':
      return 'sessionLog.errAppLocked'
    case 'already_active':
      return 'sessionLog.errAlreadyActive'
    case 'invalid_path':
      return 'sessionLog.errInvalidPath'
    case 'already_exists':
      return 'sessionLog.errAlreadyExists'
    case 'not_found':
      return 'sessionLog.errNotFound'
    case 'in_use':
      return 'sessionLog.errInUse'
    case 'reparse_point':
      return 'sessionLog.errReparsePoint'
    case 'backpressure_overflow':
      return 'sessionLog.errBackpressureOverflow'
    case 'unavailable':
      return 'sessionLog.errUnavailable'
    case 'io':
    default:
      return 'sessionLog.errIo'
  }
}

export async function sessionLogStart(params: {
  sessionId: number
  label?: string | null
  format: SessionLogFormat
  customPath?: string | null
}): Promise<SessionLogStatusDto> {
  return invoke<SessionLogStatusDto>('session_log_start', {
    sessionId: params.sessionId,
    label: params.label ?? null,
    format: params.format,
    customPath: params.customPath ?? null,
  })
}

export async function sessionLogStop(sessionId: number): Promise<SessionLogStatusDto> {
  return invoke<SessionLogStatusDto>('session_log_stop', { sessionId })
}

export async function sessionLogStatus(sessionId: number): Promise<SessionLogStatusDto> {
  return invoke<SessionLogStatusDto>('session_log_status', { sessionId })
}

export async function sessionLogList(): Promise<SessionLogListDto> {
  return invoke<SessionLogListDto>('session_log_list')
}

export async function sessionLogDelete(fileName: string): Promise<void> {
  await invoke<void>('session_log_delete', { fileName })
}

export async function sessionLogPickPath(
  suggestedName?: string | null,
): Promise<string | null> {
  return invoke<string | null>('session_log_pick_path', {
    suggestedName: suggestedName ?? null,
  })
}

export async function revealLocalPath(path: string): Promise<void> {
  await invoke<void>('local_reveal_path', { path })
}

export function isSessionLogStatusDto(value: unknown): value is SessionLogStatusDto {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.sessionId === 'number' &&
    typeof v.state === 'string' &&
    typeof v.bytesWritten === 'number' &&
    typeof v.maxBytes === 'number'
  )
}

export async function listenSessionLogStatus(
  handler: (dto: SessionLogStatusDto) => void,
): Promise<UnlistenFn> {
  return listen<SessionLogStatusDto>(SESSION_LOG_STATUS_EVENT, (event) => {
    if (isSessionLogStatusDto(event.payload)) {
      handler(event.payload)
    }
  })
}

export function formatLogBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}
