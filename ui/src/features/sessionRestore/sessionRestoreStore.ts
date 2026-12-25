//! M3 B7（M3b-4）纯内存会话恢复状态 store。
//!
//! 约束：
//! - 零 `localStorage` / `sessionStorage`：终端输出永不写入浏览器存储；
//! - 按 `paneId` 键控 `pendingByPaneId`，上限 `MAX_MEMORY_PANES = 20`（LRU 淘汰）；
//! - `peekPending` 与 `consumePending` 严格分离（React `<StrictMode>` 双挂载安全）；
//! - `savePending` 入口强校验 `!useAppLockStore.getState().status?.locked`；
//! - `clearOnLock()` 清空全部内存快照、flush 注册表与持久化缓存状态。

import { create } from 'zustand'
import { useAppLockStore } from '../appLock/appLockStore'
import type { SerializedBuffer } from '../terminal/terminalSerializer'
import {
  getSessionRestoreConfig,
  saveSessionRestoreSnapshot,
  type SaveSessionRestoreInput,
  type SessionRestoreConfigLoadState,
  type SessionRestoreSnapshotDto,
} from './api'

export const MAX_MEMORY_PANES = 20

export type PendingRestoreEntry = SerializedBuffer

export type SnapshotFlushGetter = () => SaveSessionRestoreInput | null

export interface ManualRestoreRequest {
  readonly snapshot: SessionRestoreSnapshotDto
  readonly targetPaneId: string
  readonly seq: number
}

export interface SessionRestoreStoreState {
  readonly pendingByPaneId: Record<string, PendingRestoreEntry>
  readonly pendingOrder: string[]
  readonly persistEnabled: boolean
  readonly configState: SessionRestoreConfigLoadState | null
  readonly flushGetters: Record<string, SnapshotFlushGetter>
  readonly lockEpoch: number
  readonly manualRestoreRequest: ManualRestoreRequest | null

  savePending: (paneId: string, entry: PendingRestoreEntry) => void
  peekPending: (paneId: string) => PendingRestoreEntry | null
  consumePending: (paneId: string) => PendingRestoreEntry | null
  clearPane: (paneId: string) => void
  clearOnLock: () => void
  setPersistCache: (
    enabled: boolean,
    configState?: SessionRestoreConfigLoadState | null,
  ) => void
  refreshConfigCache: () => Promise<void>
  registerFlushGetter: (paneId: string, getter: SnapshotFlushGetter) => () => void
  flushActiveSnapshotsForExit: (timeoutMs?: number) => Promise<void>
  requestManualRestore: (snapshot: SessionRestoreSnapshotDto, targetPaneId: string) => void
  clearManualRestoreRequest: (seq: number) => void
}

function isLockedNow(): boolean {
  return useAppLockStore.getState().status?.locked === true
}

export const useSessionRestoreStore = create<SessionRestoreStoreState>((set, get) => ({
  pendingByPaneId: {},
  pendingOrder: [],
  persistEnabled: false,
  configState: null,
  flushGetters: {},
  lockEpoch: 0,
  manualRestoreRequest: null,

  savePending: (paneId, entry) => {
    if (!paneId || isLockedNow()) return
    set((state) => {
      const nextMap: Record<string, PendingRestoreEntry> = {
        ...state.pendingByPaneId,
        [paneId]: entry,
      }
      const nextOrder = state.pendingOrder.filter((id) => id !== paneId)
      nextOrder.push(paneId)
      while (nextOrder.length > MAX_MEMORY_PANES) {
        const evicted = nextOrder.shift()
        if (evicted !== undefined) {
          delete nextMap[evicted]
        }
      }
      return {
        pendingByPaneId: nextMap,
        pendingOrder: nextOrder,
      }
    })
  },

  peekPending: (paneId) => {
    if (!paneId) return null
    const entry = get().pendingByPaneId[paneId]
    if (entry === undefined) return null
    // 命中时更新 LRU 顺序，但不删除（供 StrictMode 二次挂载读取）。
    const order = get().pendingOrder
    if (order[order.length - 1] !== paneId) {
      set((state) => ({
        pendingOrder: [...state.pendingOrder.filter((id) => id !== paneId), paneId],
      }))
    }
    return entry
  },

  consumePending: (paneId) => {
    if (!paneId) return null
    const entry = get().pendingByPaneId[paneId]
    if (entry === undefined) return null
    set((state) => {
      const nextMap = { ...state.pendingByPaneId }
      delete nextMap[paneId]
      return {
        pendingByPaneId: nextMap,
        pendingOrder: state.pendingOrder.filter((id) => id !== paneId),
      }
    })
    return entry
  },

  clearPane: (paneId) => {
    if (!paneId) return
    set((state) => {
      const hasPending = paneId in state.pendingByPaneId
      const hasGetter = paneId in state.flushGetters
      if (!hasPending && !hasGetter) return state
      const nextPending = hasPending ? { ...state.pendingByPaneId } : state.pendingByPaneId
      if (hasPending) delete nextPending[paneId]
      const nextGetters = hasGetter ? { ...state.flushGetters } : state.flushGetters
      if (hasGetter) delete nextGetters[paneId]
      return {
        pendingByPaneId: nextPending,
        pendingOrder: hasPending
          ? state.pendingOrder.filter((id) => id !== paneId)
          : state.pendingOrder,
        flushGetters: nextGetters,
      }
    })
  },

  clearOnLock: () => {
    set((state) => ({
      pendingByPaneId: {},
      pendingOrder: [],
      persistEnabled: false,
      configState: null,
      flushGetters: {},
      lockEpoch: state.lockEpoch + 1,
      manualRestoreRequest: null,
    }))
  },

  setPersistCache: (enabled, configState) => {
    if (isLockedNow()) return
    set((state) => ({
      persistEnabled: enabled,
      configState: configState !== undefined ? configState : state.configState,
    }))
  },

  refreshConfigCache: async () => {
    if (isLockedNow()) return
    const epoch = get().lockEpoch
    try {
      const dto = await getSessionRestoreConfig()
      if (get().lockEpoch !== epoch || isLockedNow()) return
      set({
        persistEnabled: dto.persistEnabled === true,
        configState: dto.configState,
      })
    } catch {
      // 静默失败，不打扰主流程。
    }
  },

  registerFlushGetter: (paneId, getter) => {
    set((state) => ({
      flushGetters: {
        ...state.flushGetters,
        [paneId]: getter,
      },
    }))
    return () => {
      set((state) => {
        if (state.flushGetters[paneId] !== getter) return state
        const next = { ...state.flushGetters }
        delete next[paneId]
        return { flushGetters: next }
      })
    }
  },

  flushActiveSnapshotsForExit: async (timeoutMs = 1500) => {
    const state = get()
    if (!state.persistEnabled || isLockedNow()) return
    const getters = Object.values(state.flushGetters)
    if (getters.length === 0) return

    const payloads: SaveSessionRestoreInput[] = []
    for (const getter of getters) {
      try {
        const input = getter()
        if (input !== null && input.contentAnsi.length > 0) {
          payloads.push(input)
        }
      } catch {
        // 单个 pane 序列化失败不阻塞退出。
      }
    }
    if (payloads.length === 0) return

    let timer: ReturnType<typeof setTimeout> | null = null
    const saveAll = Promise.allSettled(
      payloads.map((input) => saveSessionRestoreSnapshot(input)),
    ).then(() => undefined)
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timer = null
        resolve()
      }, Math.max(1, timeoutMs))
    })

    await Promise.race([saveAll, timeout])
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  },

  requestManualRestore: (snapshot, targetPaneId) => {
    if (!targetPaneId || isLockedNow()) return
    set((state) => ({
      manualRestoreRequest: {
        snapshot,
        targetPaneId,
        seq: (state.manualRestoreRequest?.seq ?? 0) + 1,
      },
    }))
  },

  clearManualRestoreRequest: (seq) => {
    set((state) => {
      if (state.manualRestoreRequest?.seq !== seq) return state
      return { manualRestoreRequest: null }
    })
  },
}))
