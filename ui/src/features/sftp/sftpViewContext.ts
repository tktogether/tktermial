//! SFTP 视图上下文 store（F3 Task 1）：按 contextKey 隔离文件栏的路径、
//! 排序与滚动位置。
//!
//! - 键：主窗口 `${tabId}:${activePaneId}`（页签级面板随活动 pane 切换上下文）；
//!   弹出窗口 `popout:${sessionId}`。两者互不继承；缺省/空键归入 `default`，
//!   便于独立组件与测试在没有页签上下文时使用；
//! - 值：localPath?/localSort/localScrollTop/remotePath?/remoteSort/
//!   remoteScrollTop。路径缺省表示“尚未确定”（本地走 homeDir、远端走 `/`），
//!   排序缺省为名称升序，滚动缺省 0；
//! - 持久化范围（F3 Task 4）：只有 `popout:` 前缀的上下文写入 localStorage
//!   `tk-sftp-popout-view`（JSON map key→上下文）。弹出窗口是独立 WebView，
//!   关闭即销毁 JS 上下文；同 session 重开必须以持久化数据恢复路径/排序/
//!   滚动。主窗 tab/pane 键保持纯内存（页签关闭后仅当前运行期保留）；
//! - 读写纪律：组件以 `getSftpViewContext` 读取快照（不订阅，避免滚动事件
//!   触发列表重渲染），以 `updateSftpViewContext` 合并写回当前键；
//!   `SftpPopout` 挂载时调用 `hydratePopoutViewContext` 把当前 key 的持久化
//!   快照载入内存；store 对 popout key 的每次更新自动写回。
//! - 容错：坏 JSON、非对象、字段类型/取值范围非法的记录整体丢弃；localStorage
//!   不可用/配额/隐私模式失败静默，仅内存状态生效。

import { create } from 'zustand'
import { DEFAULT_SORT, type SortState } from './sorting'

/** 缺省 contextKey（独立组件/测试；生产路径始终传入明确键）。 */
export const DEFAULT_CONTEXT_KEY = 'default'

/** 弹出窗口上下文前缀：仅此前缀的键持久化到 localStorage。 */
export const POPOUT_CONTEXT_PREFIX = 'popout:'

/** 弹出窗口视图上下文 localStorage 键（F3 Task 4 固定）。 */
export const POPOUT_VIEW_STORAGE_KEY = 'tk-sftp-popout-view'

/** 单个视图上下文：字段均按 contextKey 隔离。 */
export interface SftpViewContext {
  /** 本地当前路径；undefined 表示尚未解析（回落到 homeDir）。 */
  localPath?: string
  localSort: SortState
  localScrollTop: number
  /** 远端当前路径；undefined 表示尚未导航（回落到 `/`）。 */
  remotePath?: string
  remoteSort: SortState
  remoteScrollTop: number
}

/** 缺省视图上下文（共享只读常量：未写过的键返回同一引用）。 */
export const DEFAULT_SFTP_VIEW_CONTEXT: Readonly<SftpViewContext> = Object.freeze({
  localSort: DEFAULT_SORT,
  localScrollTop: 0,
  remoteSort: DEFAULT_SORT,
  remoteScrollTop: 0,
})

export interface SftpViewContextState {
  /** contextKey → 已写入字段（未写字段读取时回落到默认）。 */
  contexts: Record<string, SftpViewContext>
  /** 合并写入一个 contextKey（不覆盖未提及字段）。 */
  updateContext(contextKey: string, patch: Partial<SftpViewContext>): void
  /** 清理单个 contextKey（页签/弹出会话结束时可选调用）。 */
  clearContext(contextKey: string): void
  /** 清空全部上下文（测试隔离用）。 */
  reset(): void
}

/** 是否弹出窗口上下文键（只有这些键持久化）。 */
export function isPopoutContextKey(contextKey: string): boolean {
  return contextKey.startsWith(POPOUT_CONTEXT_PREFIX)
}

/** localStorage 获取（隐私模式/安全异常时返回 null，调用方静默降级）。 */
function viewStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 校验持久化排序：`name|mtime` + `asc|desc`；非法返回 null。 */
function parseSortState(value: unknown): SortState | null {
  if (!isPlainObject(value)) return null
  const key = value.key
  const direction = value.direction
  if (
    (key === 'name' || key === 'mtime') &&
    (direction === 'asc' || direction === 'desc')
  ) {
    return { key, direction }
  }
  return null
}

/**
 * 校验单条持久化上下文：缺省字段回落到默认；任一存在字段非法则整条丢弃。
 * 路径必须为非空字符串，滚动必须为有限非负数。
 */
function parsePersistedPopoutContext(value: unknown): SftpViewContext | null {
  if (!isPlainObject(value)) return null
  const context: SftpViewContext = {
    localSort: DEFAULT_SORT,
    localScrollTop: 0,
    remoteSort: DEFAULT_SORT,
    remoteScrollTop: 0,
  }
  if ('localPath' in value) {
    if (typeof value.localPath !== 'string' || value.localPath === '') return null
    context.localPath = value.localPath
  }
  if ('remotePath' in value) {
    if (typeof value.remotePath !== 'string' || value.remotePath === '') return null
    context.remotePath = value.remotePath
  }
  if ('localSort' in value) {
    const sort = parseSortState(value.localSort)
    if (sort === null) return null
    context.localSort = sort
  }
  if ('remoteSort' in value) {
    const sort = parseSortState(value.remoteSort)
    if (sort === null) return null
    context.remoteSort = sort
  }
  if ('localScrollTop' in value) {
    const scrollTop = value.localScrollTop
    if (
      typeof scrollTop !== 'number' ||
      !Number.isFinite(scrollTop) ||
      scrollTop < 0
    ) {
      return null
    }
    context.localScrollTop = scrollTop
  }
  if ('remoteScrollTop' in value) {
    const scrollTop = value.remoteScrollTop
    if (
      typeof scrollTop !== 'number' ||
      !Number.isFinite(scrollTop) ||
      scrollTop < 0
    ) {
      return null
    }
    context.remoteScrollTop = scrollTop
  }
  return context
}

/**
 * 读取全部持久化 popout 上下文。坏 JSON、非对象、非 `popout:` 键与非法记录
 * 均丢弃（不阻断其他合法记录）；存储不可用时返回空表。
 */
export function readPersistedPopoutViewContexts(): Record<string, SftpViewContext> {
  const storage = viewStorage()
  if (storage === null) return {}
  let raw: string | null
  try {
    raw = storage.getItem(POPOUT_VIEW_STORAGE_KEY)
  } catch {
    return {}
  }
  if (raw === null) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!isPlainObject(parsed)) return {}
  const contexts: Record<string, SftpViewContext> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (!isPopoutContextKey(key)) continue
    const context = parsePersistedPopoutContext(value)
    if (context !== null) contexts[key] = context
  }
  return contexts
}

/** 把单个 popout 上下文写回 map（写失败静默：内存状态仍然生效）。 */
function persistPopoutViewContext(contextKey: string, context: SftpViewContext): void {
  const storage = viewStorage()
  if (storage === null) return
  try {
    const contexts = readPersistedPopoutViewContexts()
    contexts[contextKey] = context
    storage.setItem(POPOUT_VIEW_STORAGE_KEY, JSON.stringify(contexts))
  } catch {
    // 配额/隐私模式写入失败：不阻断导航与滚动记录。
  }
}

/** 从持久化 map 删除单个 popout 上下文（写失败静默）。 */
function removePersistedPopoutViewContext(contextKey: string): void {
  const storage = viewStorage()
  if (storage === null) return
  try {
    const contexts = readPersistedPopoutViewContexts()
    if (!(contextKey in contexts)) return
    delete contexts[contextKey]
    storage.setItem(POPOUT_VIEW_STORAGE_KEY, JSON.stringify(contexts))
  } catch {
    // 删除失败静默：内存上下文已清理即可。
  }
}

/**
 * 弹出窗口挂载时把当前 key 的持久化快照载入内存（同 key 已有内存状态时
 * 不覆盖：内存总是比 localStorage 新）。健康 JSON 的非法记录在读取时丢弃。
 */
export function hydratePopoutViewContext(contextKey?: string | null): void {
  const key = normalizeContextKey(contextKey)
  if (!isPopoutContextKey(key)) return
  if (useSftpViewContextStore.getState().contexts[key] !== undefined) return
  const persisted = readPersistedPopoutViewContexts()[key]
  if (persisted === undefined) return
  useSftpViewContextStore.setState((state) => ({
    contexts: {
      ...state.contexts,
      [key]: { ...DEFAULT_SFTP_VIEW_CONTEXT, ...persisted },
    },
  }))
}

export const useSftpViewContextStore = create<SftpViewContextState>((set, get) => ({
  contexts: {},
  updateContext: (contextKey, patch) => {
    const next: SftpViewContext = {
      ...DEFAULT_SFTP_VIEW_CONTEXT,
      ...get().contexts[contextKey],
      ...patch,
    }
    set((state) => ({
      contexts: { ...state.contexts, [contextKey]: next },
    }))
    // 仅 popout 键跨窗口生命周期持久化；主窗 tab/pane 键保持纯内存。
    if (isPopoutContextKey(contextKey)) {
      persistPopoutViewContext(contextKey, next)
    }
  },
  clearContext: (contextKey) => {
    set((state) => {
      if (!(contextKey in state.contexts)) return {}
      const contexts = { ...state.contexts }
      delete contexts[contextKey]
      return { contexts }
    })
    if (isPopoutContextKey(contextKey)) {
      removePersistedPopoutViewContext(contextKey)
    }
  },
  reset: () => set({ contexts: {} }),
}))

/** contextKey 归一化：缺省/null/空串 → `default`。 */
export function normalizeContextKey(contextKey?: string | null): string {
  return contextKey === undefined || contextKey === null || contextKey === ''
    ? DEFAULT_CONTEXT_KEY
    : contextKey
}

/** 读取 contextKey 的视图上下文快照（未写入的键返回缺省常量）。 */
export function getSftpViewContext(contextKey?: string | null): Readonly<SftpViewContext> {
  return (
    useSftpViewContextStore.getState().contexts[normalizeContextKey(contextKey)] ??
    DEFAULT_SFTP_VIEW_CONTEXT
  )
}

/** 合并写入 contextKey 的视图上下文（缺省/空键归入 `default`）。 */
export function updateSftpViewContext(
  contextKey: string | null | undefined,
  patch: Partial<SftpViewContext>,
): void {
  useSftpViewContextStore.getState().updateContext(normalizeContextKey(contextKey), patch)
}

/** 清理 contextKey 的视图上下文（不影响其他键）。 */
export function clearSftpViewContext(contextKey?: string | null): void {
  useSftpViewContextStore.getState().clearContext(normalizeContextKey(contextKey))
}