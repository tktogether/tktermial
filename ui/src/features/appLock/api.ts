//! M3 B4（M3b-1）前端本地应用锁 IPC 封装、输入校验与脱敏错误映射。
//!
//! 约束：
//! - 参数名与 `src-tauri/src/commands.rs` 中 12 个 `app_lock_*` 命令的 camelCase
//!   序列严格一致；
//! - 绝不将后端原始错误文本或口令回显给用户；全部错误码映射为 `appLock.err*` 文案键；
//! - 口令按原始字符校验（6..=128，拒控制字符与全空白），不做静默 trim / Unicode 归一化。

import { invoke } from '@tauri-apps/api/core'

export const APP_LOCK_CHANGED_EVENT = 'app-lock://changed'
export const APP_LOCK_UI_CLOSE_EVENT = 'app-lock-ui-close'

export const ALLOWED_IDLE_TIMEOUTS = [0, 5, 15, 30, 60] as const
export type IdleTimeoutMinutes = (typeof ALLOWED_IDLE_TIMEOUTS)[number]

export const APP_LOCK_DEFAULT_IDLE_TIMEOUT_MINUTES: IdleTimeoutMinutes = 15
export const APP_LOCK_MIN_PASSPHRASE_CHARS = 6
export const APP_LOCK_MAX_PASSPHRASE_CHARS = 128

/** 后端 `AppLockStatusDto`（camelCase；零秘密、零主机名、零用户名、零路径）。 */
export interface AppLockStatusDto {
  enabled: boolean
  locked: boolean
  idleTimeoutMinutes: number
  lockOnStartup: boolean
  lockVaultOnLock: boolean
  failedAttempts: number
  retryAfterSecs: number
  hasVaultMaster: boolean
  vaultState: string
  vaultCorrupt: boolean
  recoveryMode: string
  corrupt: boolean
  reason?: string
}

/** 后端 `AppLockErrorCode` 全部 12 个枚举值（snake_case）。 */
export type AppLockErrorCode =
  | 'locked'
  | 'bad_passphrase'
  | 'weak_passphrase'
  | 'throttled'
  | 'busy'
  | 'corrupt'
  | 'invalid_state'
  | 'vault_locked'
  | 'vault_corrupt'
  | 'bad_vault_master'
  | 'confirm_mismatch'
  | 'io'

const APP_LOCK_ERROR_CODES: ReadonlySet<string> = new Set<AppLockErrorCode>([
  'locked',
  'bad_passphrase',
  'weak_passphrase',
  'throttled',
  'busy',
  'corrupt',
  'invalid_state',
  'vault_locked',
  'vault_corrupt',
  'bad_vault_master',
  'confirm_mismatch',
  'io',
])

/** 后端 `AppLockError` 结构化错误。 */
export interface AppLockError {
  code: AppLockErrorCode
  retryAfterSecs?: number
  failedAttempts?: number
}

export function createUnlockedFallbackStatus(): AppLockStatusDto {
  return {
    enabled: false,
    locked: false,
    idleTimeoutMinutes: 0,
    lockOnStartup: false,
    lockVaultOnLock: false,
    failedAttempts: 0,
    retryAfterSecs: 0,
    hasVaultMaster: false,
    vaultState: 'unlocked',
    vaultCorrupt: false,
    recoveryMode: 'destructive',
    corrupt: false,
  }
}

export function isAppLockStatusDto(value: unknown): value is AppLockStatusDto {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.enabled === 'boolean' && typeof v.locked === 'boolean'
}

/** 解析后端错误为结构化 `AppLockError`（绝不透传原始 message/秘密）。 */
export function parseAppLockError(error: unknown): AppLockError {
  if (typeof error === 'object' && error !== null) {
    const obj = error as Record<string, unknown>
    const rawCode = obj.code
    if (typeof rawCode === 'string' && APP_LOCK_ERROR_CODES.has(rawCode)) {
      const retryAfterSecs =
        typeof obj.retryAfterSecs === 'number' && Number.isFinite(obj.retryAfterSecs)
          ? Math.max(0, Math.ceil(obj.retryAfterSecs))
          : undefined
      const failedAttempts =
        typeof obj.failedAttempts === 'number' && Number.isFinite(obj.failedAttempts)
          ? Math.max(0, Math.floor(obj.failedAttempts))
          : undefined
      return {
        code: rawCode as AppLockErrorCode,
        ...(retryAfterSecs !== undefined ? { retryAfterSecs } : {}),
        ...(failedAttempts !== undefined ? { failedAttempts } : {}),
      }
    }
    const rawMessage = obj.message
    if (typeof rawMessage === 'string' && rawMessage.toLowerCase().includes('app_locked')) {
      return { code: 'locked' }
    }
  }
  if (typeof error === 'string') {
    const lower = error.toLowerCase()
    if (lower.includes('app_locked') || lower === 'locked') {
      return { code: 'locked' }
    }
  }
  if (error instanceof Error && error.message.toLowerCase().includes('app_locked')) {
    return { code: 'locked' }
  }
  return { code: 'io' }
}

/** 判断任意 IPC 错误是否为锁屏门禁触发的 `app_locked` / `locked`。 */
export function isAppLockedError(error: unknown): boolean {
  if (typeof error === 'string') {
    const lower = error.toLowerCase()
    return lower.includes('app_locked') || lower === 'locked'
  }
  if (error instanceof Error) {
    return error.message.toLowerCase().includes('app_locked')
  }
  if (typeof error === 'object' && error !== null) {
    const obj = error as Record<string, unknown>
    if (obj.code === 'app_locked' || obj.code === 'locked') return true
    if (typeof obj.message === 'string' && obj.message.toLowerCase().includes('app_locked')) {
      return true
    }
  }
  return false
}

/** 全部 12 个错误码到 `zh-CN.json` 本地化文案键的完整映射。 */
export function appLockErrorMessageKey(code: AppLockErrorCode): string {
  switch (code) {
    case 'locked':
      return 'appLock.errLocked'
    case 'bad_passphrase':
      return 'appLock.errBadPassphrase'
    case 'weak_passphrase':
      return 'appLock.errWeakPassphrase'
    case 'throttled':
      return 'appLock.errThrottled'
    case 'busy':
      return 'appLock.errBusy'
    case 'corrupt':
      return 'appLock.errCorrupt'
    case 'invalid_state':
      return 'appLock.errInvalidState'
    case 'vault_locked':
      return 'appLock.errVaultLocked'
    case 'vault_corrupt':
      return 'appLock.errVaultCorrupt'
    case 'bad_vault_master':
      return 'appLock.errBadVaultMaster'
    case 'confirm_mismatch':
      return 'appLock.errConfirmMismatch'
    case 'io':
      return 'appLock.errIo'
  }
}

export type PassphraseValidationIssue =
  | 'empty'
  | 'tooShort'
  | 'tooLong'
  | 'controlChar'
  | 'blank'
  | null

/**
 * 与 `core/src/app_lock.rs` 对齐的锁屏口令前端校验（按 Unicode 标量字符数计，
 * 拒绝控制字符与全空白串，不做 trim / Unicode 归一化）。
 */
export function validatePassphraseInput(pass: string): PassphraseValidationIssue {
  if (pass.length === 0) return 'empty'
  const chars = Array.from(pass)
  if (chars.length < APP_LOCK_MIN_PASSPHRASE_CHARS) return 'tooShort'
  if (chars.length > APP_LOCK_MAX_PASSPHRASE_CHARS) return 'tooLong'
  for (const ch of chars) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return 'controlChar'
    }
  }
  if (/^\s+$/u.test(pass)) return 'blank'
  return null
}

/** 校验模式 B 破坏性重置确认词（仅接受 `RESET` 或 `重置`）。 */
export function isDestructiveConfirmTextValid(input: string): boolean {
  const trimmed = input.trim()
  return trimmed === 'RESET' || trimmed === '重置'
}

export interface AppLockPolicyValues {
  idleTimeoutMinutes: number
  lockOnStartup: boolean
  lockVaultOnLock: boolean
}

/**
 * 判定策略调整是否属于放宽安全边界（严格镜像后端 `settings_change_requires_passphrase`）：
 * - 关闭空闲超时（`old !== 0 && new === 0`）；
 * - 增大空闲超时（`old !== 0 && new > old`）；
 * - 关闭启动时锁定（`old === true && new === false`）；
 * - 关闭锁定时同时锁定凭证库（`old === true && new === false`，Task 2 I-3）。
 */
export function settingsChangeRequiresPassphrase(
  prev: AppLockPolicyValues,
  next: AppLockPolicyValues,
): boolean {
  const relaxedIdle =
    prev.idleTimeoutMinutes !== 0 &&
    (next.idleTimeoutMinutes === 0 || next.idleTimeoutMinutes > prev.idleTimeoutMinutes)
  const disabledStartupLock = prev.lockOnStartup && !next.lockOnStartup
  const disabledVaultLock = prev.lockVaultOnLock && !next.lockVaultOnLock
  return relaxedIdle || disabledStartupLock || disabledVaultLock
}

/** 广播 UI 收起事件（右键菜单等覆盖层监听后立即收起）。 */
export function dispatchAppLockUiClose(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(APP_LOCK_UI_CLOSE_EVENT))
}

// —— 12 个 `app_lock_*` typed invoke 封装 ——

export function fetchAppLockStatus(): Promise<AppLockStatusDto> {
  return invoke<AppLockStatusDto>('app_lock_status')
}

export function enableAppLock(params: {
  passphrase: string
  idleTimeoutMinutes?: number
  lockOnStartup?: boolean
  lockVaultOnLock?: boolean
}): Promise<AppLockStatusDto> {
  return invoke<AppLockStatusDto>('app_lock_enable', {
    passphrase: params.passphrase,
    ...(params.idleTimeoutMinutes !== undefined
      ? { idleTimeoutMinutes: params.idleTimeoutMinutes }
      : {}),
    ...(params.lockOnStartup !== undefined
      ? { lockOnStartup: params.lockOnStartup }
      : {}),
    ...(params.lockVaultOnLock !== undefined
      ? { lockVaultOnLock: params.lockVaultOnLock }
      : {}),
  })
}

export function unlockAppLock(passphrase: string): Promise<AppLockStatusDto> {
  return invoke<AppLockStatusDto>('app_lock_unlock', { passphrase })
}

export function lockApp(): Promise<AppLockStatusDto> {
  return invoke<AppLockStatusDto>('app_lock_lock')
}

export function reportAppLockActivity(): Promise<void> {
  return invoke<void>('app_lock_activity')
}

export function changeAppLockPassphrase(
  currentPassphrase: string,
  newPassphrase: string,
): Promise<AppLockStatusDto> {
  return invoke<AppLockStatusDto>('app_lock_change_passphrase', {
    currentPassphrase,
    newPassphrase,
  })
}

export function disableAppLock(currentPassphrase: string): Promise<AppLockStatusDto> {
  return invoke<AppLockStatusDto>('app_lock_disable', { currentPassphrase })
}

export function updateAppLockSettings(params: {
  idleTimeoutMinutes: number
  lockOnStartup: boolean
  lockVaultOnLock: boolean
  currentPassphrase?: string
}): Promise<AppLockStatusDto> {
  return invoke<AppLockStatusDto>('app_lock_update_settings', {
    idleTimeoutMinutes: params.idleTimeoutMinutes,
    lockOnStartup: params.lockOnStartup,
    lockVaultOnLock: params.lockVaultOnLock,
    ...(params.currentPassphrase !== undefined
      ? { currentPassphrase: params.currentPassphrase }
      : {}),
  })
}

export function resetAppLockWithVaultMaster(
  masterPassword: string,
  newPassphrase?: string | null,
): Promise<AppLockStatusDto> {
  return invoke<AppLockStatusDto>('app_lock_reset_with_vault_master', {
    masterPassword,
    newPassphrase: newPassphrase ?? null,
  })
}

export function resetAppLockDestructive(confirmText: string): Promise<AppLockStatusDto> {
  return invoke<AppLockStatusDto>('app_lock_reset_destructive', { confirmText })
}

export function focusMainWindowForUnlock(): Promise<void> {
  return invoke<void>('app_lock_focus_main')
}

export function setAppLockUpdateBusy(busy: boolean): Promise<void> {
  return invoke<void>('app_lock_set_update_busy', { busy })
}
