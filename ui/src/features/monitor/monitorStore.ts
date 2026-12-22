//! M3 B5（M3b-2）纯内存监控状态 store（zustand）。
//!
//! 关键约束：
//! - **零持久化**：严禁读写 `localStorage` / `sessionStorage`；
//! - 单会话趋势环缓冲上限 `MONITOR_MAX_HISTORY_POINTS`（60 点）；
//! - 单调递增 `clearEpoch`：`clearAll()` 每次自增，用于彻底阻断锁屏后晚到的在途响应回写。

import { create } from 'zustand'
import {
  MONITOR_MAX_HISTORY_POINTS,
  type MonitorHistoryPoint,
  type MonitorSampleDto,
} from './types'

function removeNumericKey<T>(record: Record<number, T>, key: number): Record<number, T> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

function finiteOrNull(value: number | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value
}

export interface MonitorStoreState {
  latestBySession: Record<number, MonitorSampleDto>
  historyBySession: Record<number, MonitorHistoryPoint[]>
  /** 全局清理世代号：每次 `clearAll()` 严格自增。 */
  clearEpoch: number

  /**
   * 写入单次采样结果。
   * - 若传入 `expectedEpoch` 且与当前 `clearEpoch` 不符，丢弃并返回 `false`；
   * - `status === 'busy'` 永不覆盖既有指标，直接返回 `false`。
   */
  pushSample: (sample: MonitorSampleDto, expectedEpoch?: number) => boolean
  /** 清理单个会话的内存样本与趋势历史。 */
  clearSession: (sessionId: number) => void
  /** 清空全部会话样本与趋势历史并自增 `clearEpoch`。 */
  clearAll: () => void
}

export const useMonitorStore = create<MonitorStoreState>((set, get) => ({
  latestBySession: {},
  historyBySession: {},
  clearEpoch: 0,

  pushSample: (sample, expectedEpoch) => {
    if (expectedEpoch !== undefined && get().clearEpoch !== expectedEpoch) {
      return false
    }
    if (sample.status === 'busy') {
      return false
    }

    set((state) => {
      if (expectedEpoch !== undefined && state.clearEpoch !== expectedEpoch) {
        return state
      }
      const { sessionId } = sample
      const nextLatest = {
        ...state.latestBySession,
        [sessionId]: sample,
      }

      if (sample.status !== 'ok') {
        return { latestBySession: nextLatest }
      }

      const prevHistory = state.historyBySession[sessionId] ?? []
      const point: MonitorHistoryPoint = {
        sampledAtMs: sample.sampledAtMs,
        cpuPct: finiteOrNull(sample.cpu?.totalPct),
        memPct: finiteOrNull(sample.memory?.usedPct),
        rxBytesPerSec: finiteOrNull(sample.network?.rxBytesPerSec),
        txBytesPerSec: finiteOrNull(sample.network?.txBytesPerSec),
      }
      const appended = [...prevHistory, point]
      const trimmed =
        appended.length > MONITOR_MAX_HISTORY_POINTS
          ? appended.slice(appended.length - MONITOR_MAX_HISTORY_POINTS)
          : appended

      return {
        latestBySession: nextLatest,
        historyBySession: {
          ...state.historyBySession,
          [sessionId]: trimmed,
        },
      }
    })
    return true
  },

  clearSession: (sessionId) => {
    set((state) => ({
      latestBySession: removeNumericKey(state.latestBySession, sessionId),
      historyBySession: removeNumericKey(state.historyBySession, sessionId),
    }))
  },

  clearAll: () => {
    set((state) => ({
      latestBySession: {},
      historyBySession: {},
      clearEpoch: state.clearEpoch + 1,
    }))
  },
}))
