//! 主机实测连接/建连延迟存储（Track B Task B2.3 / I-5）：
//! 纯内存 Zustand store，零 localStorage / 零落盘、零伪造数据。
//!
//! 仅记录真实后端返回的两类样本：
//! - `test`：`connection_test` 返回的 `elapsed_ms`（仅当表单 host/port 与已保存主机一致时写入）；
//! - `connect`：SSH 建连期间 `session://progress` 推送的真实 `dial` / 建连耗时。
//!
//! 生命周期清理：
//! - 应用锁屏 / 凭证库自动锁回：`clearAll()`；
//! - 书签刷新后：`pruneMissing(liveIds)` 自动清除已删除主机样本；
//! - 编辑主机修改 `host` 或 `port` 保存后：`clearBookmark(id)` 清除旧地址样本。

import { create } from 'zustand'

export type LatencySource = 'test' | 'connect'
export type LatencyTier = 'good' | 'warn' | 'slow'

export interface HostLatencySample {
  ms: number
  source: LatencySource
  recordedAt: number
}

export interface LatencyState {
  samples: Record<string, HostLatencySample>
  recordLatency: (bookmarkId: string, ms: number, source: LatencySource) => void
  clearBookmark: (bookmarkId: string) => void
  pruneMissing: (validIds: Iterable<string>) => void
  clearAll: () => void
}

/** 将实测毫秒耗时归档为三档：<100ms 良好，100–299ms 偏高，>=300ms 较慢。 */
export function classifyLatency(ms: number): LatencyTier {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0
  if (safe < 100) return 'good'
  if (safe < 300) return 'warn'
  return 'slow'
}

/** 格式化实测毫秒耗时：<=0 显示 `<1ms`，其余四舍五入为 `${n}ms`。 */
export function formatLatencyMs(ms: number): string {
  const rounded = Number.isFinite(ms) ? Math.round(ms) : 0
  if (rounded <= 0) return '<1ms'
  return `${rounded}ms`
}

export const useLatencyStore = create<LatencyState>()((set) => ({
  samples: {},

  recordLatency(bookmarkId, ms, source) {
    if (bookmarkId.length === 0 || !Number.isFinite(ms) || ms < 0) return
    const normalizedMs = Math.max(0, Math.round(ms))
    set((state) => ({
      samples: {
        ...state.samples,
        [bookmarkId]: {
          ms: normalizedMs,
          source,
          recordedAt: Date.now(),
        },
      },
    }))
  },

  clearBookmark(bookmarkId) {
    set((state) => {
      if (!(bookmarkId in state.samples)) return state
      const next = { ...state.samples }
      delete next[bookmarkId]
      return { samples: next }
    })
  },

  pruneMissing(validIds) {
    const allowed = new Set(validIds)
    set((state) => {
      const keys = Object.keys(state.samples)
      if (keys.length === 0) return state
      let changed = false
      const next: Record<string, HostLatencySample> = {}
      for (const id of keys) {
        if (allowed.has(id)) {
          next[id] = state.samples[id]
        } else {
          changed = true
        }
      }
      return changed ? { samples: next } : state
    })
  },

  clearAll() {
    set((state) => (Object.keys(state.samples).length === 0 ? state : { samples: {} }))
  },
}))
