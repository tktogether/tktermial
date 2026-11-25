//! 传输设置 store（F5 Task 5-2 / 5-3a / 5-3b）。
//!
//! 键 `tk-transfer-settings`，值 `{concurrency: number, bandwidthKBps: number,
//! verifySha256: boolean}`；并发默认 3，仅接受 1–5 的整数；带宽默认 0
//! （不限），仅接受 0 或 64–1_048_576 的整数 KB/s；完成校验默认关闭，
//! 仅接受布尔值。损坏/越界逐字段回退默认；写盘失败静默但内存生效。
//!
//! 纪律：
//! - 并发只调整准入、带宽只调整每块等待、完成校验只影响之后开始/重试的
//!   尝试：设置页每次变更经 [`applyTransferConcurrency`] /
//!   [`applyTransferBandwidth`] / [`applyTransferSha256`] 调后端，成功后才
//!   写入 store；后端拒绝时保持旧值；
//! - 写盘始终保留全部字段（任一 setter 不丢弃其他字段）；
//! - 调用用模块级 promise chain（[`invokeChain`]）串行化：App 启动时读取的
//!   旧值即使晚到，也不会覆盖用户刚改的新值（顺序即用户操作顺序，最终值
//!   为最后一次成功调用的值）；
//! - 不新建 `tk-settings` 大对象。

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
/** 带宽下限（KB/s；0 单独表示不限，与后端 `MIN_BANDWIDTH_KBPS` 一致）。 */
export const TRANSFER_BANDWIDTH_MIN = 64
/** 带宽上限（KB/s，与后端 `MAX_BANDWIDTH_KBPS` 一致）。 */
export const TRANSFER_BANDWIDTH_MAX = 1_048_576
/** 默认带宽（0 = 不限，与后端 `DEFAULT_BANDWIDTH_KBPS` 一致）。 */
export const TRANSFER_BANDWIDTH_DEFAULT = 0
/** 默认完成校验（关闭：不额外读取源与目标）。 */
export const TRANSFER_VERIFY_SHA256_DEFAULT = false

/** 传输设置。 */
export interface TransferSettings {
  /** 同时运行的传输任务上限（1–5）。 */
  concurrency: number
  /** 全局带宽上限（KB/s；0 = 不限，非 0 为 64–1_048_576）。 */
  bandwidthKBps: number
  /** 完成前比较源与目标 SHA256（默认关闭）。 */
  verifySha256: boolean
}

/** 传输设置默认值。 */
export const DEFAULT_TRANSFER_SETTINGS: TransferSettings = {
  concurrency: TRANSFER_CONCURRENCY_DEFAULT,
  bandwidthKBps: TRANSFER_BANDWIDTH_DEFAULT,
  verifySha256: TRANSFER_VERIFY_SHA256_DEFAULT,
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

/** 是否为合法带宽值（0 或 64–1_048_576 的整数 KB/s）。 */
export function isTransferBandwidth(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (value === 0 ||
      (value >= TRANSFER_BANDWIDTH_MIN && value <= TRANSFER_BANDWIDTH_MAX))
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
    bandwidthKBps: isTransferBandwidth(value.bandwidthKBps)
      ? value.bandwidthKBps
      : TRANSFER_BANDWIDTH_DEFAULT,
    verifySha256:
      typeof value.verifySha256 === 'boolean'
        ? value.verifySha256
        : TRANSFER_VERIFY_SHA256_DEFAULT,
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
  /**
   * 写入带宽值：仅接受 0 或 64–1_048_576 的整数 KB/s；非法值无操作，
   * 相同值不重复写盘。是否允许写入由调用方决定（设置页成功调用后端后才写）。
   */
  setBandwidthKBps(bandwidthKBps: number): void
  /**
   * 写入完成校验开关：仅接受布尔值；非法值/相同值无操作。是否允许写入由
   * 调用方决定（设置页成功调用后端后才写）。
   */
  setVerifySha256(verifySha256: boolean): void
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
      // 保留全部字段：只覆盖并发，不丢弃带宽。
      const settings: TransferSettings = { ...get().settings, concurrency }
      set({ settings })
      persistTransferSettings(settings)
    },

    setBandwidthKBps(bandwidthKBps) {
      if (!isTransferBandwidth(bandwidthKBps)) return
      if (get().settings.bandwidthKBps === bandwidthKBps) return
      // 保留全部字段：只覆盖带宽，不丢弃并发与完成校验。
      const settings: TransferSettings = { ...get().settings, bandwidthKBps }
      set({ settings })
      persistTransferSettings(settings)
    },

    setVerifySha256(verifySha256) {
      if (typeof verifySha256 !== 'boolean') return
      if (get().settings.verifySha256 === verifySha256) return
      // 保留全部字段：只覆盖完成校验，不丢弃并发与带宽。
      const settings: TransferSettings = { ...get().settings, verifySha256 }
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

/**
 * 应用全局带宽上限到后端（`transfer_set_bandwidth`，KB/s，0 = 不限）。
 *
 * 与并发共用同一 promise chain：启动时读取的旧值即使晚到，也不会覆盖
 * 用户刚改的新值。返回的 promise 在成功后 resolve、失败后 reject（错误
 * 详情供设置页 title）。
 */
export function applyTransferBandwidth(kbps: number): Promise<void> {
  const run = invokeChain.then(() =>
    invoke<void>('transfer_set_bandwidth', { kbps }),
  )
  invokeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * 应用完成 SHA256 校验开关到后端（`transfer_set_sha256`）。
 *
 * 只影响之后开始或重试的传输；进行中的任务不中断、不补校验。与并发/带宽
 * 共用同一 promise chain。返回的 promise 在成功后 resolve、失败后 reject
 * （错误详情供设置页 title）。
 */
export function applyTransferSha256(enabled: boolean): Promise<void> {
  const run = invokeChain.then(() =>
    invoke<void>('transfer_set_sha256', { enabled }),
  )
  invokeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
