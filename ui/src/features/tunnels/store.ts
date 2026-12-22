//! M2b 隧道运行时状态 store（zustand，按 `sessionId: number` 键控）。
//!
//! 关键不变量（裁定 R5）：
//! - 每会话单调递增 `revision`：忽略旧 `"tunnel://status"` 事件和旧
//!   `tunnel_list` 整表响应，绝不让迟到响应回滚最新状态；
//! - `clearSession` 递增会话代际，防止已关闭会话的在途 `tunnel_list`
//!   在 resolve 后“复活”陈旧状态。

import { create } from 'zustand'
import { listTunnels, restartTunnel, stopTunnel } from './api'
import type { TunnelStatusSnapshot } from './types'

/** 会话级在途 fetch 代际守卫（模块私有，不触发 React 重渲染）。 */
const sessionEpochs = new Map<number, number>()
/** 已关闭会话墓碑集：防止迟到的 `"tunnel://status"` 事件复活已关闭会话。 */
const closedSessions = new Set<number>()

function currentEpoch(sessionId: number): number {
  return sessionEpochs.get(sessionId) ?? 0
}

function bumpEpoch(sessionId: number): void {
  sessionEpochs.set(sessionId, currentEpoch(sessionId) + 1)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface TunnelStoreState {
  snapshotsBySession: Record<number, TunnelStatusSnapshot[]>
  /** 按会话与规则记录已应用的最大 revision（用于单条事件去陈旧）。 */
  ruleRevisionBySession: Record<number, Record<string, number>>
  /** 按会话记录已应用的最大 revision（用于 `tunnel_list` 整表去陈旧）。 */
  maxRevisionBySession: Record<number, number>
  loadingBySession: Record<number, boolean>
  loadErrorBySession: Record<number, string | null>

  applySnapshot: (snapshot: TunnelStatusSnapshot) => void
  applyList: (sessionId: number, snapshots: TunnelStatusSnapshot[]) => void
  /** 显式激活会话（解除墓碑状态，仅在会话建立/切换为新 SSH 会话时调用）。 */
  activateSession: (sessionId: number) => void
  fetchSession: (sessionId: number) => Promise<void>
  restartRule: (sessionId: number, ruleId: string) => Promise<void>
  stopRule: (sessionId: number, ruleId: string) => Promise<void>
  clearSession: (sessionId: number) => void
  resetAll: () => void
}

function removeKey<T>(record: Record<number, T>, key: number): Record<number, T> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

export const useTunnelStore = create<TunnelStoreState>((set) => ({
  snapshotsBySession: {},
  ruleRevisionBySession: {},
  maxRevisionBySession: {},
  loadingBySession: {},
  loadErrorBySession: {},

  applySnapshot: (snapshot) => {
    set((state) => {
      const { sessionId, ruleId, revision } = snapshot
      // Important #1：已关闭会话丢弃迟到事件，绝不复活。
      if (closedSessions.has(sessionId)) {
        return state
      }
      const prevRuleRevs = state.ruleRevisionBySession[sessionId] ?? {}
      const prevRuleRev = prevRuleRevs[ruleId]
      // R5：丢弃 revision 更旧的单条事件（同 revision 允许幂等覆盖）。
      if (prevRuleRev !== undefined && revision < prevRuleRev) {
        return state
      }

      const prevList = state.snapshotsBySession[sessionId] ?? []
      const existingIndex = prevList.findIndex((item) => item.ruleId === ruleId)
      const nextList =
        existingIndex >= 0
          ? prevList.map((item, idx) => (idx === existingIndex ? snapshot : item))
          : [...prevList, snapshot]

      const prevMax = state.maxRevisionBySession[sessionId]
      const nextMax = prevMax === undefined ? revision : Math.max(prevMax, revision)

      return {
        snapshotsBySession: {
          ...state.snapshotsBySession,
          [sessionId]: nextList,
        },
        ruleRevisionBySession: {
          ...state.ruleRevisionBySession,
          [sessionId]: {
            ...prevRuleRevs,
            [ruleId]: revision,
          },
        },
        maxRevisionBySession: {
          ...state.maxRevisionBySession,
          [sessionId]: nextMax,
        },
      }
    })
  },

  applyList: (sessionId, snapshots) => {
    set((state) => {
      if (closedSessions.has(sessionId)) {
        return state
      }
      const prevList = state.snapshotsBySession[sessionId]
      const prevMax = state.maxRevisionBySession[sessionId]
      const prevRuleRevs = state.ruleRevisionBySession[sessionId] ?? {}

      if (snapshots.length === 0) {
        // 已有带 revision 的实时快照时，不接受空列表回滚。
        if (prevList !== undefined && prevList.length > 0 && prevMax !== undefined) {
          return state
        }
        return {
          snapshotsBySession: {
            ...state.snapshotsBySession,
            [sessionId]: [],
          },
        }
      }

      let incomingMax = snapshots[0].revision
      for (const item of snapshots) {
        if (item.revision > incomingMax) incomingMax = item.revision
      }

      // R5：整表响应最大 revision 小于已应用最大 revision 时直接丢弃。
      if (prevMax !== undefined && incomingMax < prevMax) {
        return state
      }

      const prevById = new Map<string, TunnelStatusSnapshot>()
      for (const item of prevList ?? []) {
        prevById.set(item.ruleId, item)
      }

      const nextRuleRevs: Record<string, number> = { ...prevRuleRevs }
      const merged: TunnelStatusSnapshot[] = []
      for (const incoming of snapshots) {
        const currentRev = prevRuleRevs[incoming.ruleId]
        const existing = prevById.get(incoming.ruleId)
        if (currentRev !== undefined && incoming.revision < currentRev && existing !== undefined) {
          merged.push(existing)
        } else {
          merged.push(incoming)
          nextRuleRevs[incoming.ruleId] = incoming.revision
        }
      }

      const nextMax = prevMax === undefined ? incomingMax : Math.max(prevMax, incomingMax)

      return {
        snapshotsBySession: {
          ...state.snapshotsBySession,
          [sessionId]: merged,
        },
        ruleRevisionBySession: {
          ...state.ruleRevisionBySession,
          [sessionId]: nextRuleRevs,
        },
        maxRevisionBySession: {
          ...state.maxRevisionBySession,
          [sessionId]: nextMax,
        },
      }
    })
  },

  activateSession: (sessionId) => {
    closedSessions.delete(sessionId)
  },

  fetchSession: async (sessionId) => {
    if (closedSessions.has(sessionId)) return
    const epoch = currentEpoch(sessionId)
    set((state) => ({
      loadingBySession: { ...state.loadingBySession, [sessionId]: true },
      loadErrorBySession: { ...state.loadErrorBySession, [sessionId]: null },
    }))
    try {
      const list = await listTunnels(sessionId)
      if (currentEpoch(sessionId) !== epoch || closedSessions.has(sessionId)) return
      useTunnelStore.getState().applyList(sessionId, list)
      set((state) => ({
        loadingBySession: { ...state.loadingBySession, [sessionId]: false },
      }))
    } catch (error) {
      if (currentEpoch(sessionId) !== epoch || closedSessions.has(sessionId)) return
      set((state) => ({
        loadingBySession: { ...state.loadingBySession, [sessionId]: false },
        loadErrorBySession: {
          ...state.loadErrorBySession,
          [sessionId]: errorMessage(error),
        },
      }))
    }
  },

  restartRule: async (sessionId, ruleId) => {
    await restartTunnel(sessionId, ruleId)
  },

  stopRule: async (sessionId, ruleId) => {
    await stopTunnel(sessionId, ruleId)
  },

  clearSession: (sessionId) => {
    closedSessions.add(sessionId)
    bumpEpoch(sessionId)
    set((state) => ({
      snapshotsBySession: removeKey(state.snapshotsBySession, sessionId),
      ruleRevisionBySession: removeKey(state.ruleRevisionBySession, sessionId),
      maxRevisionBySession: removeKey(state.maxRevisionBySession, sessionId),
      loadingBySession: removeKey(state.loadingBySession, sessionId),
      loadErrorBySession: removeKey(state.loadErrorBySession, sessionId),
    }))
  },

  resetAll: () => {
    sessionEpochs.clear()
    closedSessions.clear()
    set({
      snapshotsBySession: {},
      ruleRevisionBySession: {},
      maxRevisionBySession: {},
      loadingBySession: {},
      loadErrorBySession: {},
    })
  },
}))
