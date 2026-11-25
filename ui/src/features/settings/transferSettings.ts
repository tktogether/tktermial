//! 传输设置 store（F5 Task 5-2）。
//!
//! 键 `tk-transfer-settings`，值 `{concurrency: number}`；默认 3，仅接受
//! 1–5 的整数。损坏/越界逐字段回退默认；写盘失败静默但内存生效。
//!
//! 纪律：
//! - 并发只调整准入：设置页每次变更经 [`applyTransferConcurrency`] 调后端，
//!   成功后才写入 store；后端拒绝时保持旧值；
//! - 调用用模块级 promise chain（[`invokeChain`]）串行化：App 启动时读取的
//!   旧值即使晚到，也不会覆盖用户刚改的新值（顺序即用户操作顺序，最终值
//!   为最后一次成功调用的值）；
//! - 不创建带宽/SHA256 等 5-3 键；不新建 `tk-settings` 大对象。

import { create } from 'zustand'
import { invoke } from '@tauri-apps/api/core'

/** 传输设置持久化键（brief 固定）。 */
export const TRANSFER_SETTINGS_STORAGE_KEY = 'tk-transfer-settings'

/** 并发下限（与后端 `MIN_CONCURRENT_TRANSFERS` 一致）。 */
export const TRANSFER_CONCURRENCY_MIN = 1
/** 并发上限（与后端 `MAX_CONCURRENT_TRANSFERS` 一致）。 */
export const TRANSFER_CONCURRENCY_MAX = 5
/** 默认并发（与后端 `DEFAULT_CONCURRENT_TRANSFERS` 一致）。 */
export const TRANSFER_CONCURRENCY_DEFAULT = 3

/** 传输设置。 */
export interface TransferSettings {
  /** 同时运行的传输任务上限（1–5）。 */
  concurrency: number
}

/** 传输设置默认值。 */
export const DEFAULT_TRANSFER_SETTINGS: TransferSettings = {
  concurrency: TRANSFER_CONCURRENCY_DEFAULT,
}

/** 是否为合法并发值（1–5 的整数）。 */
export function isTransferConcurrency(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= TRANSFER_CONCURRENCY_MIN &&
    value <= TRANSFER_CONCURRENCY_MAX
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 解析持久化载荷：非法字段逐项回退默认。 */
export function parseTransferSettings(value: unknown): TransferSettings {
  if (!isRecord(value)) return { ...DEFAULT_TRANSFER_SETTINGS }
  return {
    concurrency: isTransferConcurrency(value.concurrency)
      ? value.concurrency
      : TRANSFER_CONCURRENCY_DEFAULT,
  }
}

/** 读取持久化设置（读失败/坏 JSON/非法形态 → 默认）。 */
export function readTransferSettings(): TransferSettings {
  try {
    const raw = window.localStorage.getItem(TRANSFER_SETTINGS_STORAGE_KEY)
    if (raw === null || raw.trim() === '') {
      return { ...DEFAULT_TRANSFER_SETTINGS }
    }
    return parseTransferSettings(JSON.parse(raw) as unknown)
  } catch {
    return { ...DEFAULT_TRANSFER_SETTINGS }
  }
}

/** 写入设置（失败静默：持久化不可用不阻断本会话生效）。 */
function persistTransferSettings(settings: TransferSettings): void {
  try {
    window.localStorage.setItem(
      TRANSFER_SETTINGS_STORAGE_KEY,
      JSON.stringify(settings),
    )
  } catch {
    // 持久化不可用不阻断设置生效。
  }
}

export interface TransferSettingsStoreState {
  settings: TransferSettings
  /** 重新读取持久化值（测试与外部写入同步用）。 */
  load(): void
  /**
   * 写入并发值：仅接受 1–5 的整数；非法值无操作，相同值不重复写盘。
   * 是否允许写入由调用方决定（设置页成功调用后端后才写）。
   */
  setConcurrency(concurrency: number): void
}

export const useTransferSettingsStore = create<TransferSettingsStoreState>()(
  (set, get) => ({
    settings: readTransferSettings(),

    load() {
      set({ settings: readTransferSettings() })
    },

    setConcurrency(concurrency) {
      if (!isTransferConcurrency(concurrency)) return
      if (get().settings.concurrency === concurrency) return
      const settings: TransferSettings = { concurrency }
      set({ settings })
      persistTransferSettings(settings)
    },
  }),
)

/**
 * 串行化后端调用的 promise chain（模块级）。
 *
 * 失败不阻塞后续调用：链尾只记录完成，错误仍通过每次调用返回的 promise
 * 抛给调用方（App 启动静默，设置页显示错误）。
 */
let invokeChain: Promise<void> = Promise.resolve()

/**
 * 应用并发上限到后端（`transfer_set_concurrency`）。
 *
 * 返回的 promise 在成功后 resolve、失败后 reject（错误详情供设置页 title）；
 * 所有调用按发起顺序串行执行。
 */
export function applyTransferConcurrency(limit: number): Promise<void> {
  const run = invokeChain.then(() =>
    invoke<void>('transfer_set_concurrency', { limit }),
  )
  invokeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}