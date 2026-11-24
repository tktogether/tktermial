//! 传输历史 store（F2 Task 1）：已完成（done）传输的无秘密元数据归档、
//! 保留策略与 localStorage 持久化。
//!
//! 纪律：
//! - 只归档 done 行；failed/paused/restore-pending 仍由 `tk-transfers` 的
//!   items 承载（重试/恢复语义不变），历史保留策略绝不删除这些行；
//! - 记录只含 id/sessionId/hostId/方向/源/目标/大小/结果/完成时间，不含
//!   error、凭证、指纹、partPath 等秘密或临时元数据；
//! - 键 `tk-transfer-history`（记录数组）与 `tk-transfer-history-settings`
//!   （`{retentionDays, retentionCount}`）；坏 JSON/非法条目逐条丢弃，写
//!   失败静默（内存状态仍生效）；
//! - 记录按后端任务 id upsert；写入前裁剪：先按 retentionDays（默认 30 天，
//!   边界保留），再按 retentionCount（默认 200 条，取最近 N 条）；
//!   设置变更立即裁剪；
//! - `persistenceEnabled=false`（popout 单写者）：只改内存，不写 localStorage。

import { create } from 'zustand'
import type { TransferDirection } from './transferApi'
import type { TransferItemView } from './transferStore'

/** 历史记录持久化键（brief 固定）。 */
export const TRANSFER_HISTORY_STORAGE_KEY = 'tk-transfer-history'

/** 历史保留设置持久化键（brief 固定）。 */
export const TRANSFER_HISTORY_SETTINGS_KEY = 'tk-transfer-history-settings'

/** 已完成传输的历史记录（无秘密；同 id 为后端任务 id）。 */
export interface TransferHistoryRecord {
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

/** 持久化历史的严格形态校验（损坏/旧版条目返回 null，逐条丢弃）。 */
function parseHistoryRecord(value: unknown): TransferHistoryRecord | null {
  if (!isRecord(value)) return null
  const {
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

/** 保留设置严格校验；任一字段非法即整体回退默认（调用方决定降级）。 */
function parseSettings(value: unknown): TransferHistorySettings | null {
  if (!isRecord(value)) return null
  const { retentionDays, retentionCount } = value
  if (!isPositiveInteger(retentionDays)) return null
  if (!isPositiveInteger(retentionCount)) return null
  return { retentionDays, retentionCount }
}

/** 按 id 去重（重复条目后者覆盖前者，再交给裁剪排序）。 */
function dedupeRecords(values: unknown[]): TransferHistoryRecord[] {
  const byId = new Map<number, TransferHistoryRecord>()
  for (const value of values) {
    const record = parseHistoryRecord(value)
    if (record !== null) byId.set(record.id, record)
  }
  return [...byId.values()]
}

/** 裁剪：先按保留天数过滤（边界保留），再按 finishedAt 倒序取最近 N 条。 */
function pruneRecords(
  records: TransferHistoryRecord[],
  settings: TransferHistorySettings,
): TransferHistoryRecord[] {
  const cutoff = Date.now() - settings.retentionDays * DAY_MS
  return [...records]
    .filter((record) => record.finishedAt >= cutoff)
    .sort((left, right) => right.finishedAt - left.finishedAt || right.id - left.id)
    .slice(0, settings.retentionCount)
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

/** 读取历史记录（读失败/坏 JSON/非数组 → 空；非法条目逐条丢弃）。 */
function readRecords(): TransferHistoryRecord[] {
  try {
    const raw = window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? dedupeRecords(parsed) : []
  } catch {
    return []
  }
}

/** 写入历史记录（隐私模式等失败静默；popout 单写者时不写）。 */
function persistRecords(records: TransferHistoryRecord[]): void {
  if (!useTransferHistoryStore.getState().persistenceEnabled) return
  try {
    window.localStorage.setItem(TRANSFER_HISTORY_STORAGE_KEY, JSON.stringify(records))
  } catch {
    // 持久化不可用不阻断会话内历史。
  }
}

/** 写入保留设置（失败静默；popout 单写者时不写）。 */
function persistSettings(settings: TransferHistorySettings): void {
  if (!useTransferHistoryStore.getState().persistenceEnabled) return
  try {
    window.localStorage.setItem(TRANSFER_HISTORY_SETTINGS_KEY, JSON.stringify(settings))
  } catch {
    // 持久化不可用不阻断会话内设置。
  }
}

export interface TransferHistoryStoreState {
  records: TransferHistoryRecord[]
  settings: TransferHistorySettings
  /** localStorage 持久化开关（F1 Task 2 评审 I1 单写者）：默认 true（主
   * 窗口）；弹出窗口挂载时置 false，历史只进内存，避免与主窗口争用
   * `tk-transfer-history`。 */
  persistenceEnabled: boolean
  /** 切换本窗口的历史持久化开关（弹窗挂载时关闭；测试可显式复位）。 */
  setPersistenceEnabled(enabled: boolean): void
  /** 启动加载历史与设置并裁剪；坏 JSON/非法条目降级为空/默认值。 */
  load(): void
  /** 归档一条 done 行（按 id upsert；非 done 行忽略）。 */
  recordDone(item: TransferItemView, finishedAt: number): void
  /** 删除单条历史记录（只作用于历史键）。 */
  remove(id: number): void
  /** 清空全部历史记录（只作用于历史键）。 */
  clear(): void
  /** 合并保留设置；非法字段保留当前值，变更后立即裁剪并持久化。 */
  setSettings(partial: Partial<TransferHistorySettings>): void
}

export const useTransferHistoryStore = create<TransferHistoryStoreState>()((set, get) => ({
  records: [],
  settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
  persistenceEnabled: true,

  setPersistenceEnabled(enabled) {
    set({ persistenceEnabled: enabled })
  },

  load() {
    const settings = readSettings()
    set({ settings, records: pruneRecords(readRecords(), settings) })
  },

  recordDone(item, finishedAt) {
    // 只处理 done 行：failed/paused/restore-pending 由 tk-transfers 承载。
    if (item.state !== 'done') return
    if (!isPositiveInteger(item.id) || !isPositiveInteger(item.sessionId)) return
    const at = isNonNegativeInteger(finishedAt) ? finishedAt : Date.now()
    const record: TransferHistoryRecord = {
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
    const current = get().records.filter((entry) => entry.id !== record.id)
    const records = pruneRecords([record, ...current], get().settings)
    set({ records })
    persistRecords(records)
  },

  remove(id) {
    const records = get().records.filter((entry) => entry.id !== id)
    if (records.length === get().records.length) return
    set({ records })
    persistRecords(records)
  },

  clear() {
    const records: TransferHistoryRecord[] = []
    set({ records })
    persistRecords(records)
  },

  setSettings(partial) {
    const current = get().settings
    const settings: TransferHistorySettings = {
      retentionDays: isPositiveInteger(partial.retentionDays)
        ? partial.retentionDays
        : current.retentionDays,
      retentionCount: isPositiveInteger(partial.retentionCount)
        ? partial.retentionCount
        : current.retentionCount,
    }
    const records = pruneRecords(get().records, settings)
    set({ settings, records })
    persistSettings(settings)
    persistRecords(records)
  },
}))