//! Phase 1a 数据收口纯内存 Zustand store（绝不新增任何 `localStorage` 键）。
//!
//! 持有：
//! - 规范化 6 项可同步设置（`theme` / `cursorHighlight` / `terminalCursorBlink` /
//!   `transferVerifySha256` / `transferHistoryRetentionDays` / `transferHistoryRetentionCount`）；
//! - `bookmarksStoreStatus`（`schemaVersion` / `readOnly` / `unsupportedVersion` / `upgradeBackupFile`）；
//! - 三份规范存储加载状态（含异常/损坏/只读提示与错误码）；
//! - 命令历史瞬态配置与列表（锁屏立即清零）；
//! - `lockEpoch` 单调递增纪元，丢弃锁屏前发起的过期异步写回。

import { create } from 'zustand'
import type {
  BookmarksStoreStatusDto,
  CommandHistoryConfigDto,
  CommandHistoryConfigResultDto,
  CommandHistoryEntryDto,
  DataStoreErrorCode,
  DataStoreLoadState,
  SettingsFileDto,
  TransferHistoryFileDto,
} from './api'

export const DEFAULT_COMMAND_HISTORY_CONFIG: CommandHistoryConfigDto = {
  enabled: false,
  syncEnabled: false,
  retentionDays: 30,
  maxEntries: 500,
}

export interface DataConsolidationState {
  /** 单调递增锁屏纪元：防止锁屏前在途异步请求在解锁后回写旧状态。 */
  lockEpoch: number
  hydrated: boolean
  migrating: boolean
  /** 每次由 Rust 规范存储成功水合后递增，供 ThemeProvider 与 App 同步权威值。 */
  settingsHydratedRevision: number
  /** 单调递增本地设置修改修订号：防止迁移回包旧快照覆盖用户并发修改（F2）。 */
  localSettingsDirtyRev: number
  /** 单调递增本地传输历史修改修订号：防止迁移回包旧快照覆盖并发终态/删除（F2）。 */
  localTransferHistoryDirtyRev: number

  bookmarksStoreStatus: BookmarksStoreStatusDto | null
  bookmarksStoreError: DataStoreErrorCode | null

  settingsState: DataStoreLoadState
  settings: SettingsFileDto | null
  settingsUnsupportedVersion: string | null
  settingsError: DataStoreErrorCode | null

  transferHistoryState: DataStoreLoadState
  transferHistoryLegacyMigrated: boolean
  transferHistoryClearedAtUnixMs: number | null
  transferHistoryRecordCount: number
  transferHistoryTombstoneCount: number
  transferHistoryUnsupportedVersion: string | null
  transferHistoryError: DataStoreErrorCode | null

  commandHistoryState: DataStoreLoadState
  commandHistoryConfig: CommandHistoryConfigDto
  commandHistoryClearedAtUnixMs: number | null
  commandHistoryEntryCount: number
  commandHistoryUnsupportedVersion: string | null
  commandHistoryEntries: CommandHistoryEntryDto[]
  commandHistoryTotalCount: number
  commandHistoryError: DataStoreErrorCode | null

  // —— 写入动作（仅内存） ——
  beginMigration(): number
  endMigration(epoch: number): void
  bumpLocalSettingsDirty(): void
  bumpLocalTransferHistoryDirty(): void
  setSettingsError(error: DataStoreErrorCode | null): void
  setTransferHistoryError(error: DataStoreErrorCode | null): void
  setBookmarksStoreStatus(
    status: BookmarksStoreStatusDto | null,
    error?: DataStoreErrorCode | null,
  ): void
  applySettingsResult(
    state: DataStoreLoadState,
    file: SettingsFileDto | null,
    unsupportedVersion?: string | null,
    error?: DataStoreErrorCode | null,
  ): void
  applySettingsFile(file: SettingsFileDto, markHydrated?: boolean): void
  applyTransferHistoryResult(
    state: DataStoreLoadState,
    file: TransferHistoryFileDto | null,
    unsupportedVersion?: string | null,
    error?: DataStoreErrorCode | null,
  ): void
  applyTransferHistoryFile(file: TransferHistoryFileDto): void
  applyCommandHistoryConfigResult(
    result: CommandHistoryConfigResultDto,
    error?: DataStoreErrorCode | null,
  ): void
  applyCommandHistoryError(error: DataStoreErrorCode): void
  applyCommandHistoryList(
    entries: CommandHistoryEntryDto[],
    totalCount: number,
    clearedAtUnixMs: number | null,
  ): void
  /** 锁屏瞬态清理：递增 `lockEpoch` 并清零命令历史/书签只读缓存等瞬态状态。 */
  clearTransientOnLock(): void
  /** 测试复位。 */
  resetForTest(): void
}

function initialSnapshot() {
  return {
    lockEpoch: 0,
    hydrated: false,
    migrating: false,
    settingsHydratedRevision: 0,
    localSettingsDirtyRev: 0,
    localTransferHistoryDirtyRev: 0,
    bookmarksStoreStatus: null as BookmarksStoreStatusDto | null,
    bookmarksStoreError: null as DataStoreErrorCode | null,
    settingsState: 'missing' as DataStoreLoadState,
    settings: null as SettingsFileDto | null,
    settingsUnsupportedVersion: null as string | null,
    settingsError: null as DataStoreErrorCode | null,
    transferHistoryState: 'missing' as DataStoreLoadState,
    transferHistoryLegacyMigrated: false,
    transferHistoryClearedAtUnixMs: null as number | null,
    transferHistoryRecordCount: 0,
    transferHistoryTombstoneCount: 0,
    transferHistoryUnsupportedVersion: null as string | null,
    transferHistoryError: null as DataStoreErrorCode | null,
    commandHistoryState: 'missing' as DataStoreLoadState,
    commandHistoryConfig: { ...DEFAULT_COMMAND_HISTORY_CONFIG },
    commandHistoryClearedAtUnixMs: null as number | null,
    commandHistoryEntryCount: 0,
    commandHistoryUnsupportedVersion: null as string | null,
    commandHistoryEntries: [] as CommandHistoryEntryDto[],
    commandHistoryTotalCount: 0,
    commandHistoryError: null as DataStoreErrorCode | null,
  }
}

export const useDataConsolidationStore = create<DataConsolidationState>()((set, get) => ({
  ...initialSnapshot(),

  beginMigration() {
    const nextEpoch = get().lockEpoch
    set({ migrating: true })
    return nextEpoch
  },

  endMigration(epoch) {
    if (get().lockEpoch !== epoch) return
    set({ migrating: false, hydrated: true })
  },

  bumpLocalSettingsDirty() {
    set((prev) => ({ localSettingsDirtyRev: prev.localSettingsDirtyRev + 1 }))
  },

  bumpLocalTransferHistoryDirty() {
    set((prev) => ({
      localTransferHistoryDirtyRev: prev.localTransferHistoryDirtyRev + 1,
    }))
  },

  setSettingsError(error) {
    set({ settingsError: error })
  },

  setTransferHistoryError(error) {
    set({ transferHistoryError: error })
  },

  setBookmarksStoreStatus(status, error = null) {
    set({
      bookmarksStoreStatus: status,
      bookmarksStoreError: error,
    })
  },

  applySettingsResult(state, file, unsupportedVersion = null, error = null) {
    set((prev) => ({
      settingsState: state,
      settings: file,
      settingsUnsupportedVersion: unsupportedVersion,
      settingsError: error,
      settingsHydratedRevision:
        state === 'ok' && file !== null
          ? prev.settingsHydratedRevision + 1
          : prev.settingsHydratedRevision,
    }))
  },

  applySettingsFile(file, markHydrated = false) {
    set((prev) => ({
      settingsState: 'ok',
      settings: file,
      settingsUnsupportedVersion: null,
      settingsError: null,
      settingsHydratedRevision: markHydrated
        ? prev.settingsHydratedRevision + 1
        : prev.settingsHydratedRevision,
    }))
  },

  applyTransferHistoryResult(state, file, unsupportedVersion = null, error = null) {
    set({
      transferHistoryState: state,
      transferHistoryLegacyMigrated: file?.legacyMigrated ?? false,
      transferHistoryClearedAtUnixMs: file?.clearedAtUnixMs ?? null,
      transferHistoryRecordCount: file?.records.length ?? 0,
      transferHistoryTombstoneCount: file?.tombstones.length ?? 0,
      transferHistoryUnsupportedVersion: unsupportedVersion,
      transferHistoryError: error,
    })
  },

  applyTransferHistoryFile(file) {
    set({
      transferHistoryState: 'ok',
      transferHistoryLegacyMigrated: file.legacyMigrated,
      transferHistoryClearedAtUnixMs: file.clearedAtUnixMs,
      transferHistoryRecordCount: file.records.length,
      transferHistoryTombstoneCount: file.tombstones.length,
      transferHistoryUnsupportedVersion: null,
      transferHistoryError: null,
    })
  },

  applyCommandHistoryConfigResult(result, error = null) {
    set({
      commandHistoryState: result.state,
      commandHistoryConfig: { ...result.config },
      commandHistoryClearedAtUnixMs: result.clearedAtUnixMs,
      commandHistoryEntryCount: result.entryCount,
      commandHistoryUnsupportedVersion: result.unsupportedVersion,
      commandHistoryError: error,
    })
  },

  applyCommandHistoryError(error) {
    set({ commandHistoryError: error })
  },

  applyCommandHistoryList(entries, totalCount, clearedAtUnixMs) {
    set({
      commandHistoryEntries: entries,
      commandHistoryTotalCount: totalCount,
      commandHistoryClearedAtUnixMs: clearedAtUnixMs,
    })
  },

  clearTransientOnLock() {
    set((prev) => ({
      lockEpoch: prev.lockEpoch + 1,
      migrating: false,
      hydrated: false,
      commandHistoryEntries: [],
      commandHistoryTotalCount: 0,
      commandHistoryError: null,
      settingsError: null,
      transferHistoryError: null,
      bookmarksStoreError: null,
    }))
  },

  resetForTest() {
    set(initialSnapshot())
  },
}))
