//! SFTP 视图上下文 store（F3 Task 1）：按 contextKey 隔离文件栏的路径、
//! 排序与滚动位置。
//!
//! - 键：主窗口 `${tabId}:${activePaneId}`（页签级面板随活动 pane 切换上下文）；
//!   弹出窗口 `popout:${sessionId}`。两者互不继承；缺省/空键归入 `default`，
//!   便于独立组件与测试在没有页签上下文时使用；
//! - 值：localPath?/localSort/localScrollTop/remotePath?/remoteSort/
//!   remoteScrollTop/localSelectedPaths/remoteSelectedPaths；路径缺省表示
//!   “尚未确定”（本地走 homeDir、远端走 `/`），排序缺省为名称升序，滚动
//!   缺省 0，选择缺省为空数组；
//! - 名称过滤与隐藏开关（F5 Task 1）：localNameFilter/remoteNameFilter
//!   缺省空串（显示全部，不 trim 用户输入），localShowHidden/remoteShowHidden
//!   缺省 true（默认显示隐藏文件，保持既有可见性）。四者按 contextKey
//!   隔离，不写全局设置；popout 持久化并校验类型（过滤必须为字符串，
//!   开关必须为布尔；非法字段整条记录丢弃，旧记录缺失按缺省恢复）；
//! - 选择状态（F4 Task 1）：localSelectedPaths/remoteSelectedPaths 只存
//!   文件路径字符串。按 contextKey 隔离；本侧路径发生变化时自动清空本侧
//!   选择（同一路径重写不清空）；popout 持久化可包含选择，旧记录缺失或
//!   非法选择字段按空数组恢复，不丢弃其余字段；
//! - 持久化范围（F3 Task 4）：只有 `popout:` 前缀的上下文写入 localStorage
//!   `tk-sftp-popout-view`（JSON map key→上下文）。弹出窗口是独立 WebView，
//!   关闭即销毁 JS 上下文；同 session 重开必须以持久化数据恢复路径/排序/
//!   滚动。主窗 tab/pane 键保持纯内存（页签关闭后仅当前运行期保留）；
//! - 生命周期（评审轮次 2）：应用重启后后端 session id 可能复用，主窗
//!   （AppShell）启动时清空整批旧快照（`clearPersistedPopoutViewContexts`），
//!   popout 窗口自身不清理；同一次运行内关闭重开仍从本次写入的快照恢复；
//! - 写盘节奏：路径/排序即时；滚动为 leading + trailing 节流（100ms），
//!   popout 卸载/pagehide 前 `flushPopoutViewPersistence` 补写末值；
//! - 读写纪律：组件以 `getSftpViewContext` 读取快照（不订阅，避免滚动事件
//!   触发列表重渲染），以 `updateSftpViewContext` 合并写回当前键；
//!   `SftpPopout` 挂载时调用 `hydratePopoutViewContext` 把当前 key 的持久化
//!   快照载入内存；store 对 popout key 的更新自动写回（滚动节流）。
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
  /** 本地已选路径（F4 Task 1/2；目录与文件均可选择，目录由批量操作递归展开）。 */
  localSelectedPaths: readonly string[]
  /** 本地名称过滤（F5 Task 1）：空串显示全部；不 trim，大小写不敏感子串。 */
  localNameFilter: string
  /** 本地是否显示隐藏条目（缺省 true，保持既有“所有文件可见”行为）。 */
  localShowHidden: boolean
  /** 远端当前路径；undefined 表示尚未导航（回落到 `/`）。 */
  remotePath?: string
  remoteSort: SortState
  remoteScrollTop: number
  /** 远端已选路径（F4 Task 1/2；目录与文件均可选择，目录由批量操作递归展开）。 */
  remoteSelectedPaths: readonly string[]
  /** 远端名称过滤（F5 Task 1）：规则与本地一致。 */
  remoteNameFilter: string
  /** 远端是否显示隐藏条目（缺省 true）。 */
  remoteShowHidden: boolean
}

/** 空选择只读常量：未写过的键共享同一引用，避免无意义重渲染。 */
export const EMPTY_SELECTED_PATHS: readonly string[] = Object.freeze([])

/** 缺省视图上下文（共享只读常量：未写过的键返回同一引用）。 */
export const DEFAULT_SFTP_VIEW_CONTEXT: Readonly<SftpViewContext> = Object.freeze({
  localSort: DEFAULT_SORT,
  localScrollTop: 0,
  localSelectedPaths: EMPTY_SELECTED_PATHS,
  localNameFilter: '',
  localShowHidden: true,
  remoteSort: DEFAULT_SORT,
  remoteScrollTop: 0,
  remoteSelectedPaths: EMPTY_SELECTED_PATHS,
  remoteNameFilter: '',
  remoteShowHidden: true,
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

/** 校验持久化选择：字符串数组（路径非空）；非法返回 null。 */
function parseSelectedPaths(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const paths: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item === '') return null
    paths.push(item)
  }
  return paths
}

/**
 * 校验单条持久化上下文：缺省字段回落到默认；任一存在字段非法则整条丢弃。
 * 路径必须为非空字符串，滚动必须为有限非负数。
 * 选择字段（F4 Task 1）兼容旧记录：缺失或非法 → 空数组，但保留其余字段；
 * 只有选择字段本身非法不再丢弃整条记录。
 * 名称过滤/隐藏开关（F5 Task 1）：过滤必须为字符串（空串与空格合法，
 * 不 trim），开关必须为布尔；旧记录缺失按缺省（显示全部/显示隐藏）。
 */
function parsePersistedPopoutContext(value: unknown): SftpViewContext | null {
  if (!isPlainObject(value)) return null
  const context: SftpViewContext = {
    localSort: DEFAULT_SORT,
    localScrollTop: 0,
    localSelectedPaths: EMPTY_SELECTED_PATHS,
    localNameFilter: '',
    localShowHidden: true,
    remoteSort: DEFAULT_SORT,
    remoteScrollTop: 0,
    remoteSelectedPaths: EMPTY_SELECTED_PATHS,
    remoteNameFilter: '',
    remoteShowHidden: true,
  }
  if ('localPath' in value) {
    if (typeof value.localPath !== 'string' || value.localPath === '') return null
    context.localPath = value.localPath
  }
  if ('remotePath' in value) {
    if (typeof value.remotePath !== 'string' || value.remotePath === '') return null
    context.remotePath = value.remotePath
  }
  if ('localNameFilter' in value) {
    if (typeof value.localNameFilter !== 'string') return null
    context.localNameFilter = value.localNameFilter
  }
  if ('remoteNameFilter' in value) {
    if (typeof value.remoteNameFilter !== 'string') return null
    context.remoteNameFilter = value.remoteNameFilter
  }
  if ('localShowHidden' in value) {
    if (typeof value.localShowHidden !== 'boolean') return null
    context.localShowHidden = value.localShowHidden
  }
  if ('remoteShowHidden' in value) {
    if (typeof value.remoteShowHidden !== 'boolean') return null
    context.remoteShowHidden = value.remoteShowHidden
  }
  if ('localSelectedPaths' in value) {
    const paths = parseSelectedPaths(value.localSelectedPaths)
    if (paths !== null) context.localSelectedPaths = paths
  }
  if ('remoteSelectedPaths' in value) {
    const paths = parseSelectedPaths(value.remoteSelectedPaths)
    if (paths !== null) context.remoteSelectedPaths = paths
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

/**
 * 主窗口启动清理（F3 Task 4 R2）：应用重启后后端 session id 可能被复用，
 * 上一进程的 popout 快照不能被新进程继承。只有主窗（AppShell）启动时调用
 * 一次；popout 窗口不调用，保证同一次运行内关闭重开仍可恢复。
 * 同进程尚未落盘的滚动快照一并丢弃（新进程启动时理论上为空）。
 */
export function clearPersistedPopoutViewContexts(): void {
  for (const state of popoutPersistStates.values()) {
    if (state.pending !== null) clearTimeout(state.pending.timer)
  }
  popoutPersistStates.clear()
  const storage = viewStorage()
  if (storage === null) return
  try {
    storage.removeItem(POPOUT_VIEW_STORAGE_KEY)
  } catch {
    // 隐私模式/安全异常：静默；内存状态不受影响。
  }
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

/** 滚动持久化最短间隔：连续滚动最多约 10 次/秒落盘（路径/排序即时）。 */
const POPOUT_SCROLL_PERSIST_INTERVAL_MS = 100

interface PopoutPersistState {
  /** 上次落盘（或尝试落盘）时间；用于 leading + trailing 节流。 */
  lastPersistedAt: number
  /** 待写快照与定时器（连续滚动期间只保留最新值）。 */
  pending: { context: SftpViewContext; timer: ReturnType<typeof setTimeout> } | null
}

const popoutPersistStates = new Map<string, PopoutPersistState>()

/** 立即写出单个待写滚动快照（无待写时为空操作）。 */
function flushPendingPopoutViewContext(contextKey: string): void {
  const state = popoutPersistStates.get(contextKey)
  if (state === undefined || state.pending === null) return
  const { context, timer } = state.pending
  clearTimeout(timer)
  state.pending = null
  state.lastPersistedAt = Date.now()
  persistPopoutViewContext(contextKey, context)
}

/**
 * 滚动落盘：leading + trailing 节流。首个滚动事件立即写（测试/快速关闭也
 * 有位置），100ms 内后续事件只保留最新快照并在窗口末端补写；路径/排序等
 * 非滚动更新取消待写滚动并立即写最新合并快照。
 */
function schedulePopoutViewContextPersist(
  contextKey: string,
  context: SftpViewContext,
  scrollOnly: boolean,
): void {
  let state = popoutPersistStates.get(contextKey)
  if (state === undefined) {
    state = { lastPersistedAt: 0, pending: null }
    popoutPersistStates.set(contextKey, state)
  }
  if (!scrollOnly) {
    if (state.pending !== null) {
      clearTimeout(state.pending.timer)
      state.pending = null
    }
    state.lastPersistedAt = Date.now()
    persistPopoutViewContext(contextKey, context)
    return
  }

  const now = Date.now()
  const elapsed = now - state.lastPersistedAt
  if (state.pending === null && elapsed >= POPOUT_SCROLL_PERSIST_INTERVAL_MS) {
    state.lastPersistedAt = now
    persistPopoutViewContext(contextKey, context)
    return
  }
  if (state.pending !== null) {
    state.pending.context = context
    return
  }
  const delay = Math.max(0, POPOUT_SCROLL_PERSIST_INTERVAL_MS - elapsed)
  state.pending = {
    context,
    timer: setTimeout(() => {
      const current = popoutPersistStates.get(contextKey)
      if (current === undefined || current.pending === null) return
      const pendingContext = current.pending.context
      current.pending = null
      current.lastPersistedAt = Date.now()
      persistPopoutViewContext(contextKey, pendingContext)
    }, delay),
  }
}

/** 立即补写所有待写滚动快照（popout 卸载/pagehide/测试用）。 */
export function flushPopoutViewPersistence(): void {
  for (const contextKey of [...popoutPersistStates.keys()]) {
    flushPendingPopoutViewContext(contextKey)
  }
}

/** 从持久化 map 删除单个 popout 上下文（写失败静默）。 */
function removePersistedPopoutViewContext(contextKey: string): void {
  const state = popoutPersistStates.get(contextKey)
  if (state !== undefined && state.pending !== null) {
    clearTimeout(state.pending.timer)
  }
  popoutPersistStates.delete(contextKey)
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
    const current = get().contexts[contextKey]
    const next: SftpViewContext = {
      ...DEFAULT_SFTP_VIEW_CONTEXT,
      ...current,
      ...patch,
    }
    // 路径变化即清空本侧选择（F4 Task 1）：同一路径重写保留既有选择；
    // 调用方显式携带选择字段时以调用方为准（hydrate/恢复场景）。
    if (
      patch.localPath !== undefined &&
      current?.localPath !== patch.localPath &&
      patch.localSelectedPaths === undefined
    ) {
      next.localSelectedPaths = EMPTY_SELECTED_PATHS
    }
    if (
      patch.remotePath !== undefined &&
      current?.remotePath !== patch.remotePath &&
      patch.remoteSelectedPaths === undefined
    ) {
      next.remoteSelectedPaths = EMPTY_SELECTED_PATHS
    }
    set((state) => ({
      contexts: { ...state.contexts, [contextKey]: next },
    }))
    // 仅 popout 键跨窗口生命周期持久化；主窗 tab/pane 键保持纯内存。
    // 滚动事件高频：只含 localScrollTop/remoteScrollTop 的合并走节流，
    // 路径/排序更新立即落盘并取消待写滚动。
    if (isPopoutContextKey(contextKey)) {
      const fields = Object.keys(patch)
      const scrollOnly =
        fields.length > 0 &&
        fields.every(
          (field) => field === 'localScrollTop' || field === 'remoteScrollTop',
        )
      schedulePopoutViewContextPersist(contextKey, next, scrollOnly)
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
