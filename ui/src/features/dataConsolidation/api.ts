//! Phase 1a 数据收口 IPC 封装（20 个 Tauri 命令、严格 `camelCase` DTO 与固定错误码映射）。
//!
//! 约束：
//! - 与 `src-tauri/src/data_consolidation.rs`（19 命令）和
//!   `src-tauri/src/store_commands.rs`（`bookmarks_store_status`）逐字段严格一致；
//! - 零路径、零命令正文、零秘密回显；全部错误码映射为 `dataStore.err*` 文案键；
//! - 写 IPC 统一经 `isMainWindowDataConsolidationAllowed()` 门控：
//!   仅主窗口（非 `sftp-popout` / 非非法弹窗）且 `!appLocked` 且存在 Tauri 运行时时允许写。

import { invoke } from '@tauri-apps/api/core'
import { isAppLockedError } from '../appLock/api'
import { useAppLockStore } from '../appLock/appLockStore'
import { readPopoutBootstrap } from '../sftp/popoutQuery'

// —— 加载状态与错误码（严格匹配 Rust `snake_case`） ——

export type DataStoreLoadState =
  | 'ok'
  | 'missing'
  | 'corrupt'
  | 'unsupported_version'
  | 'payload_too_large'
  | 'reparse_point'
  | 'io'

export type DataStoreErrorCode =
  | 'app_locked'
  | 'invalid_value'
  | 'invalid_payload'
  | 'corrupt'
  | 'unsupported_version'
  | 'payload_too_large'
  | 'reparse_point'
  | 'io'

const DATA_STORE_ERROR_CODES: ReadonlySet<string> = new Set<DataStoreErrorCode>([
  'app_locked',
  'invalid_value',
  'invalid_payload',
  'corrupt',
  'unsupported_version',
  'payload_too_large',
  'reparse_point',
  'io',
])

export interface DataStoreErrorDto {
  code: DataStoreErrorCode
  message: string
}

export type ThemeSetting = 'dark' | 'light'
export type TransferHistoryDirection = 'upload' | 'download'
export type CommandSourceKind = 'ssh' | 'local' | 'quick_command'
export type DataStoreRevealTarget =
  | 'data_dir'
  | 'bookmarks'
  | 'settings'
  | 'transfer_history'
  | 'command_history'

// —— 1. 书签存储状态 DTO ——

export interface BookmarksStoreStatusDto {
  schemaVersion: number
  readOnly: boolean
  unsupportedVersion: string | null
  upgradeBackupFile: string | null
}

// —— 2. 设置 DTO ——

export interface SettingsFileDto {
  schemaVersion: number
  legacyMigrated: boolean
  legacyMigratedAtUnixMs: number | null
  theme: ThemeSetting
  cursorHighlight: boolean
  terminalCursorBlink: boolean
  transferVerifySha256: boolean
  transferHistoryRetentionDays: number
  transferHistoryRetentionCount: number
  fieldUpdatedAtUnixMs: Record<string, number>
}

export interface SettingsLoadResultDto {
  state: DataStoreLoadState
  file: SettingsFileDto
  unsupportedVersion: string | null
}

export interface SettingsPatchDto {
  theme?: ThemeSetting
  cursorHighlight?: boolean
  terminalCursorBlink?: boolean
  transferVerifySha256?: boolean
  transferHistoryRetentionDays?: number
  transferHistoryRetentionCount?: number
}

export interface SettingsLegacyInputDto {
  theme?: unknown
  cursorHighlight?: unknown
  terminalCursorBlink?: unknown
  transferVerifySha256?: unknown
  transferHistoryRetentionDays?: unknown
  transferHistoryRetentionCount?: unknown
}

export interface SettingsMigrationReportDto {
  migrated: boolean
  appliedFields: number
  skippedInvalidFields: number
  file: SettingsFileDto
}

export interface SettingsResetResultDto {
  backupFile: string | null
  file: SettingsFileDto
}

// —— 3. 传输历史 DTO（严格匹配 Rust `deny_unknown_fields`） ——

export interface TransferHistoryRecordDto {
  historyKey: string
  id: number
  sessionId: number
  hostId: string | null
  direction: TransferHistoryDirection
  localPath: string
  remotePath: string
  size: number
  result: string
  finishedAtUnixMs: number
}

export interface TransferHistoryTombstoneDto {
  historyKey: string
  id: number
  finishedAtUnixMs: number
}

export interface TransferHistoryFileDto {
  schemaVersion: number
  legacyMigrated: boolean
  legacyMigratedAtUnixMs: number | null
  clearedAtUnixMs: number | null
  records: TransferHistoryRecordDto[]
  tombstones: TransferHistoryTombstoneDto[]
}

export interface TransferHistoryLoadResultDto {
  state: DataStoreLoadState
  file: TransferHistoryFileDto
  unsupportedVersion: string | null
}

export interface TransferHistoryLegacyInputDto {
  records: Array<TransferHistoryRecordDto | null>
  tombstones: Array<TransferHistoryTombstoneDto | null>
  clearedAtUnixMs: number | null
}

export interface TransferHistoryMigrationReportDto {
  migrated: boolean
  imported: number
  deduplicated: number
  skippedCorrupt: number
  pruned: number
  file: TransferHistoryFileDto
}

export interface TransferHistoryResetResultDto {
  backupFile: string | null
  file: TransferHistoryFileDto
}

// —— 4. 命令历史 DTO ——

export interface CommandHistoryConfigDto {
  enabled: boolean
  syncEnabled: boolean
  retentionDays: number
  maxEntries: number
}

export interface CommandHistoryEntryDto {
  id: string
  bookmarkId: string | null
  command: string
  createdAtUnixMs: number
  sourceKind: CommandSourceKind
}

export interface CommandHistoryConfigResultDto {
  state: DataStoreLoadState
  config: CommandHistoryConfigDto
  clearedAtUnixMs: number | null
  entryCount: number
  unsupportedVersion: string | null
}

export interface CommandHistoryListResultDto {
  state: DataStoreLoadState
  entries: CommandHistoryEntryDto[]
  totalCount: number
  clearedAtUnixMs: number | null
  unsupportedVersion: string | null
}

export interface CommandHistoryAppendInputDto {
  bookmarkId: string | null
  command: string
  sourceKind: CommandSourceKind
  isSensitive?: boolean
}

export type CommandHistoryAppendOutcome =
  | 'recorded'
  | 'disabled'
  | 'skipped_sensitive'
  | 'skipped_redacted'
  | 'skipped_before_clear'
  | 'invalid'

export type CommandHistoryAppendResultDto =
  | { outcome: 'recorded'; entry: CommandHistoryEntryDto }
  | { outcome: Exclude<CommandHistoryAppendOutcome, 'recorded'> }

export interface CommandHistoryResetResultDto {
  backupFile: string | null
  config: CommandHistoryConfigResultDto
}

// —— 5. 资源管理器安全定位 DTO ——

export interface DataStoreRevealResultDto {
  target: DataStoreRevealTarget
  fellBackToDataDir: boolean
}

// —— 运行时环境与写门控 ——

export function hasTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export function isPopoutWindow(): boolean {
  if (typeof window === 'undefined') return false
  return readPopoutBootstrap().kind !== 'main'
}

export function isAppLockedNow(): boolean {
  return useAppLockStore.getState().status?.locked === true
}

/**
 * 仅主窗口 + 非锁屏 + 存在 Tauri 运行时，才允许发出数据收口写 IPC。
 * `SftpPopout` / 非法弹窗严格返回 `false`（0 写 IPC）。
 */
export function isMainWindowDataConsolidationAllowed(): boolean {
  return hasTauriRuntime() && !isPopoutWindow() && !isAppLockedNow()
}

/** 是否为异常阻塞态（只读/损坏/超限/重解析点/IO）。 */
export function isBlockedLoadState(state: DataStoreLoadState): boolean {
  return state !== 'ok' && state !== 'missing'
}

/** 是否为只读不受支持版本态。 */
export function isReadOnlyUnsupportedVersion(state: DataStoreLoadState): boolean {
  return state === 'unsupported_version'
}

// —— 错误解析与文案键 ——

export function parseDataStoreErrorCode(error: unknown): DataStoreErrorCode {
  if (isAppLockedError(error)) return 'app_locked'
  if (typeof error === 'object' && error !== null) {
    const code = (error as Record<string, unknown>).code
    if (typeof code === 'string' && DATA_STORE_ERROR_CODES.has(code)) {
      return code as DataStoreErrorCode
    }
  }
  if (typeof error === 'string') {
    const lower = error.toLowerCase()
    if (DATA_STORE_ERROR_CODES.has(lower)) return lower as DataStoreErrorCode
    if (lower.includes('read_only') || lower.includes('unsupported_version')) {
      return 'unsupported_version'
    }
    if (lower.includes('payload_too_large')) return 'payload_too_large'
    if (lower.includes('reparse_point')) return 'reparse_point'
    if (lower.includes('corrupt')) return 'corrupt'
  }
  return 'io'
}

export function dataStoreErrorMessageKey(code: DataStoreErrorCode): string {
  switch (code) {
    case 'app_locked':
      return 'dataStore.errAppLocked'
    case 'invalid_value':
      return 'dataStore.errInvalidValue'
    case 'invalid_payload':
      return 'dataStore.errInvalidPayload'
    case 'corrupt':
      return 'dataStore.errCorrupt'
    case 'unsupported_version':
      return 'dataStore.errUnsupportedVersion'
    case 'payload_too_large':
      return 'dataStore.errPayloadTooLarge'
    case 'reparse_point':
      return 'dataStore.errReparsePoint'
    case 'io':
      return 'dataStore.errIo'
  }
}

export function dataStoreLoadStateLabelKey(state: DataStoreLoadState): string {
  switch (state) {
    case 'ok':
      return 'dataStore.stateOk'
    case 'missing':
      return 'dataStore.stateMissing'
    case 'corrupt':
      return 'dataStore.stateCorrupt'
    case 'unsupported_version':
      return 'dataStore.stateUnsupportedVersion'
    case 'payload_too_large':
      return 'dataStore.statePayloadTooLarge'
    case 'reparse_point':
      return 'dataStore.stateReparsePoint'
    case 'io':
      return 'dataStore.stateIo'
  }
}

export { isAppLockedError }

// —— 全部 20 个 IPC 强类型封装 ——

// 1. 书签存储状态 (1)
export function bookmarksStoreStatus(): Promise<BookmarksStoreStatusDto> {
  return invoke<BookmarksStoreStatusDto>('bookmarks_store_status')
}

// 2. 设置 (4)
export function settingsGet(): Promise<SettingsLoadResultDto> {
  return invoke<SettingsLoadResultDto>('settings_get')
}

export function settingsPatch(patch: SettingsPatchDto): Promise<SettingsFileDto> {
  return invoke<SettingsFileDto>('settings_patch', { patch })
}

export function settingsResetCorrupt(): Promise<SettingsResetResultDto> {
  return invoke<SettingsResetResultDto>('settings_reset_corrupt')
}

export function settingsMigrateFromLegacy(
  legacy: SettingsLegacyInputDto,
): Promise<SettingsMigrationReportDto> {
  return invoke<SettingsMigrationReportDto>('settings_migrate_from_legacy', {
    legacy,
  })
}

// 3. 传输历史 (7)
export function transferHistoryGet(): Promise<TransferHistoryLoadResultDto> {
  return invoke<TransferHistoryLoadResultDto>('transfer_history_get')
}

export function transferHistoryRecordDone(
  record: TransferHistoryRecordDto,
): Promise<TransferHistoryFileDto> {
  return invoke<TransferHistoryFileDto>('transfer_history_record_done', {
    record,
  })
}

export function transferHistoryRemove(
  historyKey: string,
): Promise<TransferHistoryFileDto> {
  return invoke<TransferHistoryFileDto>('transfer_history_remove', {
    historyKey,
  })
}

export function transferHistoryClearScoped(
  hostId: string | null,
  sessionId: number,
): Promise<TransferHistoryFileDto> {
  return invoke<TransferHistoryFileDto>('transfer_history_clear_scoped', {
    hostId,
    sessionId,
  })
}

export function transferHistoryClearAll(): Promise<TransferHistoryFileDto> {
  return invoke<TransferHistoryFileDto>('transfer_history_clear_all')
}

export function transferHistoryResetCorrupt(): Promise<TransferHistoryResetResultDto> {
  return invoke<TransferHistoryResetResultDto>('transfer_history_reset_corrupt')
}

export function transferHistoryMigrateFromLegacy(
  input: TransferHistoryLegacyInputDto,
): Promise<TransferHistoryMigrationReportDto> {
  return invoke<TransferHistoryMigrationReportDto>(
    'transfer_history_migrate_from_legacy',
    { input },
  )
}

// 4. 命令历史 (7)
export function commandHistoryGetConfig(): Promise<CommandHistoryConfigResultDto> {
  return invoke<CommandHistoryConfigResultDto>('command_history_get_config')
}

export function commandHistorySetConfig(
  config: CommandHistoryConfigDto,
): Promise<CommandHistoryConfigResultDto> {
  return invoke<CommandHistoryConfigResultDto>('command_history_set_config', {
    config,
  })
}

export function commandHistoryList(options?: {
  bookmarkId?: string | null
  limit?: number | null
}): Promise<CommandHistoryListResultDto> {
  return invoke<CommandHistoryListResultDto>('command_history_list', {
    bookmarkId: options?.bookmarkId ?? null,
    limit: options?.limit ?? null,
  })
}

export function commandHistoryAppend(
  input: CommandHistoryAppendInputDto,
): Promise<CommandHistoryAppendResultDto> {
  return invoke<CommandHistoryAppendResultDto>('command_history_append', {
    input,
  })
}

export function commandHistoryRemove(
  id: string,
): Promise<CommandHistoryConfigResultDto> {
  return invoke<CommandHistoryConfigResultDto>('command_history_remove', { id })
}

export function commandHistoryClear(
  bookmarkId?: string | null,
): Promise<CommandHistoryConfigResultDto> {
  return invoke<CommandHistoryConfigResultDto>('command_history_clear', {
    bookmarkId: bookmarkId ?? null,
  })
}

export function commandHistoryResetCorrupt(): Promise<CommandHistoryResetResultDto> {
  return invoke<CommandHistoryResetResultDto>('command_history_reset_corrupt')
}

// 5. 安全目录定位 (1)
export function dataStoreRevealTarget(
  target: DataStoreRevealTarget,
): Promise<DataStoreRevealResultDto> {
  return invoke<DataStoreRevealResultDto>('data_store_reveal_target', {
    target,
  })
}
