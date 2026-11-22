//! 传输队列前端 store（M2a Task 5，zustand）：队列视图、事件应用、
//! 命令联动与重启恢复语义。
//!
//! 持久化（localStorage `tk-transfers`）纪律：
//! - 只落盘未完成/可重试条目的无秘密元数据（方向/本地/远端路径/size/
//!   sessionId/hostId/id/state/bytesDone）；凭证、口令等秘密从不进入传输条目；
//! - 进度按设计规范只在暂停/失败点落盘（不随 100ms 进度事件逐条写）；
//! - done 不落盘；failed 落盘（`.part` 保留，重启后可恢复/重试）；
//! - 重启 `restoreFromStorage()` 把所有未完成条目置 `restore-pending`。
//!   恢复按钮仅在条目所属 hostId（书签 uuid）存在活跃会话时可用；resume
//!   以旧任务元数据 + 该主机的新 sessionId 重新 `transfer_add`，实际 offset
//!   由后端按 `.part` 长度裁定（本地 bytesDone 仅作展示）。
//!
//! 行身份：后端任务 id 是进程内自增的，重启后新任务可能复用旧 id。恢复行
//! 因此使用独立的负数本地 id（-1、-2…），进度/完成事件不会串到恢复行；
//! 旧 id 不参与恢复（重新 `transfer_add` 由后端分配新 id），恢复成功时替换
//! 为后端返回的新 id。持久化按行 id 原样落盘（负数行下一次重启重新编号）。

import { create } from 'zustand'
import {
  addTransfers,
  cancelTransfer,
  pauseTransfer,
  resumeTransfer,
  retryTransfer,
  type TransferAddResult,
  type TransferDirection,
  type TransferDonePayload,
  type TransferProgressPayload,
  type TransferState,
} from './transferApi'

/** localStorage 持久化键（brief 固定）。 */
export const TRANSFER_STORAGE_KEY = 'tk-transfers'

/** 视图状态：后端状态 + 仅前端存在的 restore-pending。 */
export type TransferStateView = TransferState | 'restore-pending'

/** 队列行视图（Task 10 消费）。hostId 为书签 uuid（恢复门控依据）。 */
export interface TransferItemView {
  id: number
  sessionId: number
  hostId: string | null
  direction: TransferDirection
  localPath: string
  remotePath: string
  state: TransferStateView
  bytesDone: number
  size: number
  speedBps: number
  error?: string
}

/** 入队请求：UI 已知的会话/主机/路径/尺寸（后端 `transfer_add` 校验源）。 */
export interface EnqueueRequest {
  hostId: string | null
  sessionId: number
  direction: TransferDirection
  localPath: string
  remotePath: string
  size: number
}

/** 持久化条目（不含秘密；state=restore-pending 表示上一次重启遗留）。 */
interface PersistedTransferItem {
  id: number
  sessionId: number
  hostId: string | null
  direction: TransferDirection
  localPath: string
  remotePath: string
  state: TransferStateView
  bytesDone: number
  size: number
}

export interface TransferStoreState {
  items: TransferItemView[]
  /** hostId（书签 uuid）→ 当前活跃会话 id 列表（进程内，不持久化）。
   * 同主机可多会话（分屏/多页签），任一存活即可恢复。 */
  activeHostSessions: Record<string, number[]>
  /** 登记后端入队结果：有 id 的项进入队列视图（冲突/跳过项忽略）。 */
  trackEnqueued(requests: EnqueueRequest[], results: TransferAddResult[]): number[]
  /** `transfer://progress/{id}`：更新字节/尺寸/速度；排队项转 running。 */
  applyProgress(id: number, payload: TransferProgressPayload): void
  /** `transfer://done/{id}`：成功置 done、失败置 failed。 */
  applyDone(id: number, payload: TransferDonePayload): void
  pause(id: number): Promise<boolean>
  resume(id: number): Promise<boolean>
  cancel(id: number): Promise<boolean>
  retry(id: number): Promise<boolean>
  /** 恢复 restore-pending 行：以新会话重新入队，返回后端新 id（不可恢复时 null）。 */
  restore(id: number): Promise<number | null>
  /** 启动时载入持久化未完成条目并置 restore-pending；返回恢复条数。 */
  restoreFromStorage(): number
  /** 主机会话打开：登记 hostId → sessionId（恢复按钮门控）。 */
  registerHostSession(hostId: string, sessionId: number): void
  /** 会话关闭：从所有 hostId 的活跃列表移除该 sessionId。 */
  unregisterSession(sessionId: number): void
  /** 恢复按钮可用性：restore-pending 且对应 hostId 有活跃会话。 */
  canRestore(id: number): boolean
}

function findItem(items: TransferItemView[], id: number): TransferItemView | undefined {
  return items.find((item) => item.id === id)
}

function patchItem(
  items: TransferItemView[],
  id: number,
  patch: (item: TransferItemView) => TransferItemView,
): TransferItemView[] {
  return items.map((item) => (item.id === id ? patch(item) : item))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRestorableState(value: unknown): value is TransferStateView {
  return (
    value === 'queued' ||
    value === 'running' ||
    value === 'paused' ||
    value === 'failed' ||
    value === 'restore-pending'
  )
}

/** 持久化值的形态校验（存档可能来自旧版本/被篡改；非法条目丢弃）。 */
function parsePersistedItem(value: unknown): PersistedTransferItem | null {
  if (!isRecord(value)) return null
  const { id, sessionId, hostId, direction, localPath, remotePath, state, bytesDone, size } =
    value
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id === 0) return null
  if (!isPositiveInteger(sessionId)) return null
  if (hostId !== null && typeof hostId !== 'string') return null
  if (direction !== 'upload' && direction !== 'download') return null
  if (typeof localPath !== 'string' || localPath === '') return null
  if (typeof remotePath !== 'string' || remotePath === '') return null
  if (!isRestorableState(state)) return null
  if (!isNonNegativeInteger(bytesDone) || !isNonNegativeInteger(size)) return null
  return {
    id,
    sessionId,
    hostId,
    direction,
    localPath,
    remotePath,
    state,
    bytesDone,
    size,
  }
}

function toPersistedItem(item: TransferItemView): PersistedTransferItem | null {
  if (item.state === 'done') return null
  return {
    id: item.id,
    sessionId: item.sessionId,
    hostId: item.hostId,
    direction: item.direction,
    localPath: item.localPath,
    remotePath: item.remotePath,
    state: item.state,
    bytesDone: item.bytesDone,
    size: item.size,
  }
}

/** 写入 localStorage（隐私模式等失败静默：内存状态仍然生效）。 */
function persist(items: TransferItemView[]): void {
  try {
    const records = items.flatMap((item) => {
      const record = toPersistedItem(item)
      return record === null ? [] : [record]
    })
    window.localStorage.setItem(TRANSFER_STORAGE_KEY, JSON.stringify(records))
  } catch {
    // 持久化不可用不阻断会话内状态。
  }
}

/** 主机当前活跃会话（取最后一个登记值作为恢复目标）。 */
function sessionForHost(
  activeHostSessions: Record<string, number[]>,
  hostId: string | null,
): number | null {
  if (hostId === null || hostId === '') return null
  const sessions = activeHostSessions[hostId]
  if (sessions === undefined || sessions.length === 0) return null
  return sessions[sessions.length - 1]
}

export const useTransferStore = create<TransferStoreState>()((set, get) => ({
  items: [],
  activeHostSessions: {},

  trackEnqueued(requests, results) {
    const next = [...get().items]
    const ids: number[] = []
    requests.forEach((request, index) => {
      const result = results[index]
      const id = result?.id
      if (!isPositiveInteger(id)) return
      // Rename 策略下候选名是最终目标：上传改远端路径、下载改本地路径。
      const renamed = result?.rename_candidate
      next.push({
        id,
        sessionId: request.sessionId,
        hostId: request.hostId,
        direction: request.direction,
        localPath:
          request.direction === 'download' && renamed !== undefined
            ? renamed
            : request.localPath,
        remotePath:
          request.direction === 'upload' && renamed !== undefined
            ? renamed
            : request.remotePath,
        state: 'queued',
        bytesDone: 0,
        size: request.size,
        speedBps: 0,
      })
      ids.push(id)
    })
    set({ items: next })
    persist(next)
    return ids
  },

  applyProgress(id, payload) {
    if (findItem(get().items, id) === undefined) return
    const next = patchItem(get().items, id, (item) => ({
      ...item,
      bytesDone: payload.bytes_done,
      size: payload.size,
      speedBps: payload.speed_bps,
      // 迟到进度不得把已暂停/待恢复条目复活为 running。
      state: item.state === 'queued' ? 'running' : item.state,
    }))
    set({ items: next })
    // 不在此落盘：设计规范要求进度只在暂停/失败点持久化（10Hz 电平不写盘）。
  },

  applyDone(id, payload) {
    if (findItem(get().items, id) === undefined) return
    const next = patchItem(get().items, id, (item) => ({
      ...item,
      state: payload.ok ? 'done' : 'failed',
      bytesDone: payload.ok ? item.size : item.bytesDone,
      speedBps: 0,
      error: payload.ok ? undefined : payload.error,
    }))
    set({ items: next })
    persist(next)
  },

  async pause(id) {
    const item = findItem(get().items, id)
    if (item === undefined || (item.state !== 'queued' && item.state !== 'running')) {
      return false
    }
    await pauseTransfer(id)
    const next = patchItem(get().items, id, (current) => ({
      ...current,
      state: 'paused',
      speedBps: 0,
    }))
    set({ items: next })
    persist(next)
    return true
  },

  async resume(id) {
    const item = findItem(get().items, id)
    if (item === undefined) return false
    if (item.state === 'restore-pending') {
      // 恢复流：旧任务元数据 + 该主机的活跃新会话重新入队。
      const newId = await get().restore(id)
      return newId !== null
    }
    if (item.state !== 'paused') return false
    await resumeTransfer(id)
    const next = patchItem(get().items, id, (current) => ({
      ...current,
      state: 'queued',
      speedBps: 0,
      error: undefined,
    }))
    set({ items: next })
    persist(next)
    return true
  },

  async cancel(id) {
    const item = findItem(get().items, id)
    if (item === undefined || item.state === 'done') return false
    if (item.state === 'restore-pending') {
      // 旧进程的队列条目已不存在，不能 transfer_cancel；仅移除本地行。
      const next = get().items.filter((current) => current.id !== id)
      set({ items: next })
      persist(next)
      return true
    }
    await cancelTransfer(id)
    const next = get().items.filter((current) => current.id !== id)
    set({ items: next })
    persist(next)
    return true
  },

  async retry(id) {
    const item = findItem(get().items, id)
    if (item === undefined || item.state !== 'failed') return false
    await retryTransfer(id)
    const next = patchItem(get().items, id, (current) => ({
      ...current,
      state: 'queued',
      speedBps: 0,
      error: undefined,
    }))
    set({ items: next })
    persist(next)
    return true
  },

  async restore(id) {
    const item = findItem(get().items, id)
    if (item === undefined || item.state !== 'restore-pending') return null
    const sessionId = sessionForHost(get().activeHostSessions, item.hostId)
    if (sessionId === null) return null
    const results = await addTransfers([
      {
        session_id: sessionId,
        direction: item.direction,
        local_path: item.localPath,
        remote_path: item.remotePath,
      },
    ])
    const newId = results[0]?.id
    if (!isPositiveInteger(newId)) {
      // 目标冲突且无策略：保持 restore-pending，等用户选择冲突策略。
      return null
    }
    const next = patchItem(get().items, id, (current) => ({
      ...current,
      id: newId,
      sessionId,
      state: 'queued',
      speedBps: 0,
      error: undefined,
    }))
    set({ items: next })
    persist(next)
    return newId
  },

  restoreFromStorage() {
    // 启动语义：只在空队列时载入，避免覆盖本进程已在跑的任务。
    if (get().items.length > 0) return 0
    let raw: string | null
    try {
      raw = window.localStorage.getItem(TRANSFER_STORAGE_KEY)
    } catch {
      return 0
    }
    if (raw === null || raw.trim() === '') return 0
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return 0
    }
    if (!Array.isArray(parsed)) return 0

    const restored: TransferItemView[] = []
    for (const value of parsed) {
      const record = parsePersistedItem(value)
      if (record === null) continue
      restored.push({
        // 恢复行独立负 id：旧后端 id 不参与恢复（见文件头“行身份”注释）。
        id: -(restored.length + 1),
        sessionId: record.sessionId,
        hostId: record.hostId,
        direction: record.direction,
        localPath: record.localPath,
        remotePath: record.remotePath,
        state: 'restore-pending',
        bytesDone: record.bytesDone,
        size: record.size,
        speedBps: 0,
      })
    }
    set({ items: restored })
    return restored.length
  },

  registerHostSession(hostId, sessionId) {
    if (hostId === '') return
    set((state) => {
      const sessions = state.activeHostSessions[hostId] ?? []
      if (sessions.includes(sessionId)) return {}
      return {
        activeHostSessions: {
          ...state.activeHostSessions,
          [hostId]: [...sessions, sessionId],
        },
      }
    })
  },

  unregisterSession(sessionId) {
    set((state) => {
      let changed = false
      const next: Record<string, number[]> = {}
      for (const [hostId, sessions] of Object.entries(state.activeHostSessions)) {
        const remaining = sessions.filter((current) => current !== sessionId)
        if (remaining.length !== sessions.length) changed = true
        if (remaining.length > 0) next[hostId] = remaining
      }
      return changed ? { activeHostSessions: next } : {}
    })
  },

  canRestore(id) {
    const item = findItem(get().items, id)
    return (
      item !== undefined &&
      item.state === 'restore-pending' &&
      sessionForHost(get().activeHostSessions, item.hostId) !== null
    )
  },
}))
