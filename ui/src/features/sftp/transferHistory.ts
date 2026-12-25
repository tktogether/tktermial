//! 传输历史 store（F2 Task 1 + 评审轮次 1）：已完成（done）传输的无秘密
//! 元数据归档、保留策略与 localStorage 持久化。
//!
//! 纪律：
//! - 只归档 done 行；failed/paused/restore-pending 仍由 `tk-transfers` 的
//!   items 承载（重试/恢复语义不变），历史保留策略绝不删除这些行；
//! - 记录只含 historyKey/id/sessionId/hostId/方向/源/目标/大小/结果/完成
//!   时间，不含 error、凭证、指纹、partPath 等秘密或临时元数据；
//! - `historyKey` 是稳定记录键：同进程同后端 id 复用同一 key（避免重复
//!   归档）；进程重启后 key 缓存清空，同 id 新任务生成新 key，与旧历史
//!   共存；后端 id 不再作为 upsert/删除身份；
//! - 键：
//!   - `tk-transfer-history`：记录数组（旧记录缺 historyKey 时迁移生成）；
//!   - `tk-transfer-history-settings`：`{retentionDays, retentionCount}`；
//!   - `tk-transfer-history-tombstones`：单条删除墓碑
//!     `{historyKey,id,finishedAt}[]`；
//!   - `tk-transfer-history-cleared-at`：清空时间线（Unix ms 数字）。
//!   坏 JSON/非法条目逐条丢弃，写失败静默（内存状态仍生效）；
//! - 删除/清空写墓碑/清空线：`remove` 写单条墓碑；`clearScoped` 只删当前
//!   主机（host 匹配，或 hostId=null 且 sessionId 匹配）并为每条被删记录
//!   写墓碑，不写全局清空线；`clear` 清空全部并写清空线（F3 全局总览）。
//!   墓碑/清空线抑制 `recordDone`：被删除记录与清空前完成的任务不会在
//!   reconcile 时复活；清空线只抑制 `finishedAt <= clearedAt` 的旧完成，
//!   晚于清空线的新完成正常归档；
//! - 写入前裁剪：先按 retentionDays（默认 30 天，边界保留），再按
//!   retentionCount（默认 200 条，取最近 N 条）；设置变更立即裁剪；
//!   `load()` 裁剪/迁移后回写一次历史键；
//! - `persistenceEnabled=false`（popout 单写者）：只改内存，不写 localStorage。

import { create } from 'zustand'
import type { TransferDirection } from './transferApi'
import type { TransferItemView } from './transferStore'
import {
  isAppLockedError,
  isBlockedLoadState,
  isMainWindowDataConsolidationAllowed,
  parseDataStoreErrorCode,
  settingsPatch,
  transferHistoryClearAll,
  transferHistoryClearScoped,
  transferHistoryRecordDone,
  transferHistoryRemove,
  type DataStoreErrorCode,
  type DataStoreLoadState,
  type TransferHistoryFileDto,
} from '../dataConsolidation/api'
import { useDataConsolidationStore } from '../dataConsolidation/settingsStore'

/** 历史记录持久化键（brief 固定）。 */
export const TRANSFER_HISTORY_STORAGE_KEY = 'tk-transfer-history'

/** 历史保留设置持久化键（brief 固定）。 */
export const TRANSFER_HISTORY_SETTINGS_KEY = 'tk-transfer-history-settings'

/** 单条删除墓碑持久化键（评审轮次 1）：抑制 reconcile 复活已删除记录。 */
export const TRANSFER_HISTORY_TOMBSTONES_KEY = 'tk-transfer-history-tombstones'

/** 清空时间线持久化键（评审轮次 1）：抑制清空前完成的记录复活。 */
export const TRANSFER_HISTORY_CLEARED_AT_KEY = 'tk-transfer-history-cleared-at'

/** 已完成传输的历史记录（无秘密；historyKey 为稳定记录身份）。 */
export interface TransferHistoryRecord {
  /** 稳定记录键（UUID）：同进程同后端 id 复用；重启后新任务重新生成。 */
  historyKey: string
  id: number
  sessionId: number
  hostId: string | null
  direction: TransferDirection
  localPath: string
  remotePath: string
  size: number
  result: 'done'
  /** 完成时间（Unix 毫秒）。 */
  finishedAt: number
}

/** 单条删除墓碑：抑制同一记录在 reconcile 时被重新归档。 */
export interface TransferHistoryTombstone {
  historyKey: string
  id: number
  finishedAt: number
}

/** 历史保留策略。 */
export interface TransferHistorySettings {
  /** 保留天数（正整数；`finishedAt >= now - retentionDays` 才保留）。 */
  retentionDays: number
  /** 保留条数（正整数；按 finishedAt 倒序取最近 N 条）。 */
  retentionCount: number
}

/** 默认保留策略（brief 固定）：30 天 / 200 条。 */
export const DEFAULT_TRANSFER_HISTORY_SETTINGS: TransferHistorySettings = {
  retentionDays: 30,
  retentionCount: 200,
}

const DAY_MS = 86_400_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isValidHistoryKey(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/** 生成稳定记录键；安全上下文外退化为时间戳+随机串（仍保证唯一性）。 */
function createHistoryKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    // 继续走退化路径。
  }
  return `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 持久化历史的严格形态校验。旧记录缺 `historyKey` 时迁移生成新 key；
 * 其余损坏/旧版条目返回 null（逐条丢弃）。
 */
function parseHistoryRecord(value: unknown): TransferHistoryRecord | null {
  if (!isRecord(value)) return null
  const {
    historyKey,
    id,
    sessionId,
    hostId,
    direction,
    localPath,
    remotePath,
    size,
    result,
    finishedAt,
  } = value
  if (historyKey !== undefined && !isValidHistoryKey(historyKey)) return null
  if (!isPositiveInteger(id)) return null
  if (!isPositiveInteger(sessionId)) return null
  if (hostId !== null && typeof hostId !== 'string') return null
  if (direction !== 'upload' && direction !== 'download') return null
  if (typeof localPath !== 'string' || localPath === '') return null
  if (typeof remotePath !== 'string' || remotePath === '') return null
  if (!isNonNegativeInteger(size)) return null
  if (result !== 'done') return null
  if (!isNonNegativeInteger(finishedAt)) return null
  return {
    historyKey: historyKey ?? createHistoryKey(),
    id,
    sessionId,
    hostId,
    direction,
    localPath,
    remotePath,
    size,
    result: 'done',
    finishedAt,
  }
}

/** 墓碑严格校验（坏条目返回 null，逐条丢弃）。 */
function parseTombstone(value: unknown): TransferHistoryTombstone | null {
  if (!isRecord(value)) return null
  const { historyKey, id, finishedAt } = value
  if (!isValidHistoryKey(historyKey)) return null
  if (!isPositiveInteger(id)) return null
  if (!isNonNegativeInteger(finishedAt)) return null
  return { historyKey, id, finishedAt }
}

/** 保留设置严格校验；任一字段非法即整体回退默认（调用方决定降级）。 */
function parseSettings(value: unknown): TransferHistorySettings | null {
  if (!isRecord(value)) return null
  const { retentionDays, retentionCount } = value
  if (!isPositiveInteger(retentionDays)) return null
  if (!isPositiveInteger(retentionCount)) return null
  return { retentionDays, retentionCount }
}

/** 按 historyKey 去重（同一记录重复写入时后者覆盖前者）。 */
function dedupeRecords(values: unknown[]): TransferHistoryRecord[] {
  const byKey = new Map<string, TransferHistoryRecord>()
  for (const value of values) {
    const record = parseHistoryRecord(value)
    if (record !== null) byKey.set(record.historyKey, record)
  }
  return [...byKey.values()]
}

/** 按 historyKey 去重墓碑；同 key 保留较晚的 finishedAt。 */
function dedupeTombstones(values: unknown[]): TransferHistoryTombstone[] {
  const byKey = new Map<string, TransferHistoryTombstone>()
  for (const value of values) {
    const tombstone = parseTombstone(value)
    if (tombstone === null) continue
    const existing = byKey.get(tombstone.historyKey)
    if (existing === undefined || tombstone.finishedAt > existing.finishedAt) {
      byKey.set(tombstone.historyKey, tombstone)
    }
  }
  return [...byKey.values()]
}

/** 裁剪：先按保留天数过滤（边界保留），再按 finishedAt 倒序取最近 N 条。 */
function pruneRecords(
  records: TransferHistoryRecord[],
  settings: TransferHistorySettings,
): TransferHistoryRecord[] {
  const cutoff = Date.now() - settings.retentionDays * DAY_MS
  return [...records]
    .filter((record) => record.finishedAt >= cutoff)
    .sort(
      (left, right) =>
        right.finishedAt - left.finishedAt ||
        right.id - left.id ||
        left.historyKey.localeCompare(right.historyKey),
    )
    .slice(0, settings.retentionCount)
}

/** 删除墓碑/清空线是否覆盖该记录：被删除或清空前完成的 done 不再归档。 */
function isSuppressed(
  record: TransferHistoryRecord,
  tombstones: TransferHistoryTombstone[],
  clearedAt: number | null,
): boolean {
  if (clearedAt !== null && record.finishedAt <= clearedAt) return true
  return tombstones.some(
    (tombstone) =>
      tombstone.historyKey === record.historyKey &&
      record.finishedAt <= tombstone.finishedAt,
  )
}

/** 字段完全一致（含 historyKey/finishedAt）时无需重复写盘。 */
function sameRecord(left: TransferHistoryRecord, right: TransferHistoryRecord): boolean {
  return (
    left.historyKey === right.historyKey &&
    left.id === right.id &&
    left.sessionId === right.sessionId &&
    left.hostId === right.hostId &&
    left.direction === right.direction &&
    left.localPath === right.localPath &&
    left.remotePath === right.remotePath &&
    left.size === right.size &&
    left.finishedAt === right.finishedAt
  )
}

/** 读取保留设置（读失败/坏 JSON/非法形态 → 默认值）。 */
function readSettings(): TransferHistorySettings {
  try {
    const raw = window.localStorage.getItem(TRANSFER_HISTORY_SETTINGS_KEY)
    if (raw === null || raw.trim() === '') return { ...DEFAULT_TRANSFER_HISTORY_SETTINGS }
    const parsed: unknown = JSON.parse(raw)
    return parseSettings(parsed) ?? { ...DEFAULT_TRANSFER_HISTORY_SETTINGS }
  } catch {
    return { ...DEFAULT_TRANSFER_HISTORY_SETTINGS }
  }
}

/** 读取历史记录并保留原文（供 load 判断是否需要回写迁移/裁剪结果）。 */
function readRecords(): { raw: string | null; records: TransferHistoryRecord[] } {
  try {
    const raw = window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return { raw, records: [] }
    const parsed: unknown = JSON.parse(raw)
    return { raw, records: Array.isArray(parsed) ? dedupeRecords(parsed) : [] }
  } catch {
    return { raw: null, records: [] }
  }
}

/** 读取墓碑（读失败/坏 JSON/非数组 → 空；非法条目逐条丢弃）。 */
function readTombstones(): TransferHistoryTombstone[] {
  try {
    const raw = window.localStorage.getItem(TRANSFER_HISTORY_TOMBSTONES_KEY)
    if (raw === null || raw.trim() === '') return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? dedupeTombstones(parsed) : []
  } catch {
    return []
  }
}

/** 读取清空时间线（读失败/坏 JSON/非法值 → null）。 */
function readClearedAt(): number | null {
  try {
    const raw = window.localStorage.getItem(TRANSFER_HISTORY_CLEARED_AT_KEY)
    if (raw === null || raw.trim() === '') return null
    const parsed: unknown = JSON.parse(raw)
    return isNonNegativeInteger(parsed) ? parsed : null
  } catch {
    return null
  }
}

function recordFromDto(dto: TransferHistoryFileDto['records'][number]): TransferHistoryRecord {
  return {
    historyKey: dto.historyKey,
    id: dto.id,
    sessionId: dto.sessionId,
    hostId: dto.hostId,
    direction: dto.direction,
    localPath: dto.localPath,
    remotePath: dto.remotePath,
    size: dto.size,
    result: 'done',
    finishedAt: dto.finishedAtUnixMs,
  }
}

function tombstoneFromDto(
  dto: TransferHistoryFileDto['tombstones'][number],
): TransferHistoryTombstone {
  return {
    historyKey: dto.historyKey,
    id: dto.id,
    finishedAt: dto.finishedAtUnixMs,
  }
}

function canWriteRustHistory(): boolean {
  return (
    useTransferHistoryStore.getState().persistenceEnabled &&
    isMainWindowDataConsolidationAllowed()
  )
}

function loadStateToErrorCode(state: DataStoreLoadState): DataStoreErrorCode {
  if (state === 'corrupt') return 'corrupt'
  if (state === 'unsupported_version') return 'unsupported_version'
  if (state === 'payload_too_large') return 'payload_too_large'
  if (state === 'reparse_point') return 'reparse_point'
  return 'io'
}

export interface TransferHistoryStoreState {
  records: TransferHistoryRecord[]
  settings: TransferHistorySettings
  /** 单条删除墓碑（进程内 + Rust 规范存储）：阻止已删除记录被 reconcile 复活。 */
  tombstones: TransferHistoryTombstone[]
  /** 清空时间线（Unix ms）：清空前完成的 done 不再归档。 */
  clearedAt: number | null
  /** 进程内后端 id → historyKey（不持久化；重启后清空，同 id 新任务生成
   * 新 key，与旧历史共存）。 */
  processKeys: Record<number, string>
  /** 持久化开关（F1 Task 2 评审 I1 单写者）：默认 true（主窗口）；
   * 弹出窗口挂载时置 false，严格禁止任何写 IPC 与 localStorage 写入。 */
  persistenceEnabled: boolean
  /** 切换本窗口的历史持久化开关（弹窗挂载时关闭；测试可显式复位）。 */
  setPersistenceEnabled(enabled: boolean): void
  /** 启动只读兜底加载旧 `localStorage` 历史（不反写、不删原键）。 */
  load(): void
  /** 用 Rust `transfer_history.json` 权威快照水合内存状态（不发写 IPC、不写 localStorage）。 */
  hydrateFromRust(file: TransferHistoryFileDto): void
  /** 用 Rust `settings.json` 保留策略水合内存状态（不发写 IPC、不写 localStorage）。 */
  hydrateRetentionSettings(settings: TransferHistorySettings): void
  /** 归档一条 done 行（按稳定 historyKey upsert；墓碑/清空线覆盖时跳过）。 */
  recordDone(
    item: TransferItemView,
    finishedAt: number,
    options?: { allowPersist?: boolean },
  ): void
  /** 按 historyKey 删除单条历史并写墓碑（主窗调 `transfer_history_remove`）。 */
  remove(historyKey: string): void
  /** 按主机作用域清空已完成历史（主窗调 `transfer_history_clear_scoped`）。 */
  clearScoped(
    hostId: string | null | undefined,
    sessionId: number | null | undefined,
  ): void
  /** 清空全部历史并写清空线（主窗调 `transfer_history_clear_all`）。 */
  clear(): void
  /** 合并保留设置；非法字段保留当前值，变更后立即裁剪并经 `settings_patch` 持久化。
   * 返回是否持久化成功（非 Tauri / popout 模式返回 true；失败或阻塞态返回 false 并记录错误）。 */
  setSettings(partial: Partial<TransferHistorySettings>): Promise<boolean>
}

export const useTransferHistoryStore = create<TransferHistoryStoreState>()((set, get) => ({
  records: [],
  settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
  tombstones: [],
  clearedAt: null,
  processKeys: {},
  persistenceEnabled: true,

  setPersistenceEnabled(enabled) {
    set({ persistenceEnabled: enabled })
  },

  load() {
    // Phase 1a：启动兜底仅只读解析旧 localStorage 键，不反写、不删原键。
    const settings = readSettings()
    const { records: parsed } = readRecords()
    const records = pruneRecords(parsed, settings)
    set({
      settings,
      records,
      tombstones: readTombstones(),
      clearedAt: readClearedAt(),
    })
  },

  hydrateFromRust(file) {
    const settings = get().settings
    const records = pruneRecords(file.records.map(recordFromDto), settings)
    const tombstones = file.tombstones.map(tombstoneFromDto)
    set({
      records,
      tombstones,
      clearedAt: file.clearedAtUnixMs,
    })
  },

  hydrateRetentionSettings(settings) {
    const current = get().settings
    const next: TransferHistorySettings = {
      retentionDays: isPositiveInteger(settings.retentionDays)
        ? settings.retentionDays
        : current.retentionDays,
      retentionCount: isPositiveInteger(settings.retentionCount)
        ? settings.retentionCount
        : current.retentionCount,
    }
    const records = pruneRecords(get().records, next)
    set({ settings: next, records })
  },

  recordDone(item, finishedAt, options) {
    // 只处理 done 行：failed/paused/restore-pending 由 tk-transfers 承载。
    if (item.state !== 'done') return
    if (!isPositiveInteger(item.id) || !isPositiveInteger(item.sessionId)) return
    const at = isNonNegativeInteger(finishedAt) ? finishedAt : Date.now()
    const shouldPersist = options?.allowPersist !== false && canWriteRustHistory()
    if (shouldPersist) {
      const hState = useDataConsolidationStore.getState().transferHistoryState
      if (isBlockedLoadState(hState)) {
        useDataConsolidationStore
          .getState()
          .setTransferHistoryError(loadStateToErrorCode(hState))
        return
      }
    }
    const state = get()
    const prevRecords = state.records
    const prevProcessKeys = state.processKeys
    let historyKey = state.processKeys[item.id]
    if (historyKey === undefined) {
      historyKey = createHistoryKey()
      set({ processKeys: { ...state.processKeys, [item.id]: historyKey } })
    }
    const record: TransferHistoryRecord = {
      historyKey,
      id: item.id,
      sessionId: item.sessionId,
      hostId: item.hostId,
      direction: item.direction,
      localPath: item.localPath,
      remotePath: item.remotePath,
      size: item.size,
      result: 'done',
      finishedAt: at,
    }
    // 已删除/已清空的完成记录不再复活（墓碑仅按 historyKey + 清空线）。
    if (isSuppressed(record, state.tombstones, state.clearedAt)) return
    const existing = state.records.find((entry) => entry.historyKey === historyKey)
    if (existing !== undefined && sameRecord(existing, record)) return
    const records = pruneRecords(
      [record, ...state.records.filter((entry) => entry.historyKey !== historyKey)],
      state.settings,
    )
    useDataConsolidationStore.getState().bumpLocalTransferHistoryDirty()
    const myDirtyRev = useDataConsolidationStore.getState().localTransferHistoryDirtyRev
    set({ records })
    if (!shouldPersist) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    void Promise.resolve(
      transferHistoryRecordDone({
        historyKey: record.historyKey,
        id: record.id,
        sessionId: record.sessionId,
        hostId: record.hostId,
        direction: record.direction,
        localPath: record.localPath,
        remotePath: record.remotePath,
        size: record.size,
        result: record.result,
        finishedAtUnixMs: record.finishedAt,
      }),
    )
      .then((file) => {
        if (!file || typeof file !== 'object' || !Array.isArray(file.records)) return
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
        useDataConsolidationStore.getState().applyTransferHistoryFile(file)
        if (
          useDataConsolidationStore.getState().localTransferHistoryDirtyRev === myDirtyRev
        ) {
          get().hydrateFromRust(file)
        }
      })
      .catch((error) => {
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
        if (
          useDataConsolidationStore.getState().localTransferHistoryDirtyRev === myDirtyRev
        ) {
          set({ records: prevRecords, processKeys: prevProcessKeys })
        }
        if (!isAppLockedError(error)) {
          useDataConsolidationStore
            .getState()
            .setTransferHistoryError(parseDataStoreErrorCode(error))
        }
      })
  },

  remove(historyKey) {
    const shouldPersist = canWriteRustHistory()
    if (shouldPersist) {
      const hState = useDataConsolidationStore.getState().transferHistoryState
      if (isBlockedLoadState(hState)) {
        useDataConsolidationStore
          .getState()
          .setTransferHistoryError(loadStateToErrorCode(hState))
        return
      }
    }
    const state = get()
    const record = state.records.find((entry) => entry.historyKey === historyKey)
    if (record === undefined) return
    const prevRecords = state.records
    const prevTombstones = state.tombstones
    const records = state.records.filter((entry) => entry.historyKey !== historyKey)
    const tombstone: TransferHistoryTombstone = {
      historyKey,
      id: record.id,
      finishedAt: record.finishedAt,
    }
    const existingIndex = state.tombstones.findIndex(
      (entry) => entry.historyKey === historyKey,
    )
    const tombstones =
      existingIndex === -1
        ? [...state.tombstones, tombstone]
        : state.tombstones.map((entry, index) =>
            index === existingIndex && tombstone.finishedAt > entry.finishedAt
              ? tombstone
              : entry,
          )
    useDataConsolidationStore.getState().bumpLocalTransferHistoryDirty()
    const myDirtyRev = useDataConsolidationStore.getState().localTransferHistoryDirtyRev
    set({ records, tombstones })
    if (!shouldPersist) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    void Promise.resolve(transferHistoryRemove(historyKey))
      .then((file) => {
        if (!file || typeof file !== 'object' || !Array.isArray(file.records)) return
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
        useDataConsolidationStore.getState().applyTransferHistoryFile(file)
        if (
          useDataConsolidationStore.getState().localTransferHistoryDirtyRev === myDirtyRev
        ) {
          get().hydrateFromRust(file)
        }
      })
      .catch((error) => {
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
        if (
          useDataConsolidationStore.getState().localTransferHistoryDirtyRev === myDirtyRev
        ) {
          set({ records: prevRecords, tombstones: prevTombstones })
        }
        if (!isAppLockedError(error)) {
          useDataConsolidationStore
            .getState()
            .setTransferHistoryError(parseDataStoreErrorCode(error))
        }
      })
  },

  clearScoped(hostId, sessionId) {
    // 只有明确的当前主机才能做作用域清空；全局总览使用 clear()。
    if (hostId === undefined || hostId === null || hostId === '') return
    const shouldPersist = canWriteRustHistory()
    if (shouldPersist) {
      const hState = useDataConsolidationStore.getState().transferHistoryState
      if (isBlockedLoadState(hState)) {
        useDataConsolidationStore
          .getState()
          .setTransferHistoryError(loadStateToErrorCode(hState))
        return
      }
    }
    const state = get()
    const removed = state.records.filter(
      (record) =>
        record.hostId === hostId ||
        (record.hostId === null &&
          sessionId !== undefined &&
          sessionId !== null &&
          record.sessionId === sessionId),
    )
    if (removed.length === 0) return
    const prevRecords = state.records
    const prevTombstones = state.tombstones
    const removedKeys = new Set(removed.map((record) => record.historyKey))
    const records = state.records.filter(
      (record) => !removedKeys.has(record.historyKey),
    )
    const byKey = new Map(
      state.tombstones.map((tombstone) => [tombstone.historyKey, tombstone]),
    )
    for (const record of removed) {
      const tombstone: TransferHistoryTombstone = {
        historyKey: record.historyKey,
        id: record.id,
        finishedAt: record.finishedAt,
      }
      const existing = byKey.get(record.historyKey)
      if (existing === undefined || tombstone.finishedAt > existing.finishedAt) {
        byKey.set(record.historyKey, tombstone)
      }
    }
    const tombstones = [...byKey.values()]
    useDataConsolidationStore.getState().bumpLocalTransferHistoryDirty()
    const myDirtyRev = useDataConsolidationStore.getState().localTransferHistoryDirtyRev
    set({ records, tombstones })
    if (!shouldPersist) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    void Promise.resolve(transferHistoryClearScoped(hostId, sessionId ?? 0))
      .then((file) => {
        if (!file || typeof file !== 'object' || !Array.isArray(file.records)) return
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
        useDataConsolidationStore.getState().applyTransferHistoryFile(file)
        if (
          useDataConsolidationStore.getState().localTransferHistoryDirtyRev === myDirtyRev
        ) {
          get().hydrateFromRust(file)
        }
      })
      .catch((error) => {
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
        if (
          useDataConsolidationStore.getState().localTransferHistoryDirtyRev === myDirtyRev
        ) {
          set({ records: prevRecords, tombstones: prevTombstones })
        }
        if (!isAppLockedError(error)) {
          useDataConsolidationStore
            .getState()
            .setTransferHistoryError(parseDataStoreErrorCode(error))
        }
      })
  },

  clear() {
    const shouldPersist = canWriteRustHistory()
    if (shouldPersist) {
      const hState = useDataConsolidationStore.getState().transferHistoryState
      if (isBlockedLoadState(hState)) {
        useDataConsolidationStore
          .getState()
          .setTransferHistoryError(loadStateToErrorCode(hState))
        return
      }
    }
    const state = get()
    const prevRecords = state.records
    const prevTombstones = state.tombstones
    const prevClearedAt = state.clearedAt
    const clearedAt = Date.now()
    const records: TransferHistoryRecord[] = []
    const tombstones: TransferHistoryTombstone[] = []
    useDataConsolidationStore.getState().bumpLocalTransferHistoryDirty()
    const myDirtyRev = useDataConsolidationStore.getState().localTransferHistoryDirtyRev
    set({ records, tombstones, clearedAt })
    if (!shouldPersist) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    void Promise.resolve(transferHistoryClearAll())
      .then((file) => {
        if (!file || typeof file !== 'object' || !Array.isArray(file.records)) return
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
        useDataConsolidationStore.getState().applyTransferHistoryFile(file)
        if (
          useDataConsolidationStore.getState().localTransferHistoryDirtyRev === myDirtyRev
        ) {
          get().hydrateFromRust(file)
        }
      })
      .catch((error) => {
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
        if (
          useDataConsolidationStore.getState().localTransferHistoryDirtyRev === myDirtyRev
        ) {
          set({
            records: prevRecords,
            tombstones: prevTombstones,
            clearedAt: prevClearedAt,
          })
        }
        if (!isAppLockedError(error)) {
          useDataConsolidationStore
            .getState()
            .setTransferHistoryError(parseDataStoreErrorCode(error))
        }
      })
  },

  setSettings(partial) {
    const shouldPersist = canWriteRustHistory()
    if (shouldPersist) {
      const sState = useDataConsolidationStore.getState().settingsState
      if (isBlockedLoadState(sState)) {
        useDataConsolidationStore
          .getState()
          .setSettingsError(loadStateToErrorCode(sState))
        return Promise.resolve(false)
      }
    }
    const current = get().settings
    const prevRecords = get().records
    const settings: TransferHistorySettings = {
      retentionDays: isPositiveInteger(partial.retentionDays)
        ? partial.retentionDays
        : current.retentionDays,
      retentionCount: isPositiveInteger(partial.retentionCount)
        ? partial.retentionCount
        : current.retentionCount,
    }
    const records = pruneRecords(prevRecords, settings)
    useDataConsolidationStore.getState().bumpLocalSettingsDirty()
    const myDirtyRev = useDataConsolidationStore.getState().localSettingsDirtyRev
    set({ settings, records })
    if (!shouldPersist) return Promise.resolve(true)
    const epoch = useDataConsolidationStore.getState().lockEpoch
    return Promise.resolve(
      settingsPatch({
        transferHistoryRetentionDays: settings.retentionDays,
        transferHistoryRetentionCount: settings.retentionCount,
      }),
    )
      .then((file) => {
        if (!file || typeof file !== 'object') return true
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return false
        useDataConsolidationStore.getState().applySettingsFile(file, false)
        return true
      })
      .catch((error) => {
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return false
        if (useDataConsolidationStore.getState().localSettingsDirtyRev === myDirtyRev) {
          set({ settings: current, records: prevRecords })
        }
        if (!isAppLockedError(error)) {
          useDataConsolidationStore
            .getState()
            .setSettingsError(parseDataStoreErrorCode(error))
        }
        return false
      })
  },
}))