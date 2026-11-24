//! SFTP 视图上下文 store（F3 Task 1）：按 contextKey 隔离文件栏的路径、
//! 排序与滚动位置。
//!
//! - 键：主窗口 `${tabId}:${activePaneId}`（页签级面板随活动 pane 切换上下文）；
//!   弹出窗口 `popout:${sessionId}`。两者互不继承；缺省/空键归入 `default`，
//!   便于独立组件与测试在没有页签上下文时使用；
//! - 值：localPath?/localSort/localScrollTop/remotePath?/remoteSort/
//!   remoteScrollTop。路径缺省表示“尚未确定”（本地走 homeDir、远端走 `/`），
//!   排序缺省为名称升序，滚动缺省 0；
//! - 纯内存（zustand）：不写 localStorage、不跨窗口/重启持久化；页签关闭后
//!   上下文保留在内存中，同页签/pane 再次出现时可恢复，会话号变化由新
//!   contextKey（popout）或重挂载语义处理；
//! - 读写纪律：组件以 `getSftpViewContext` 读取快照（不订阅，避免滚动事件
//!   触发列表重渲染），以 `updateSftpViewContext` 合并写回当前键。

import { create } from 'zustand'
import { DEFAULT_SORT, type SortState } from './sorting'

/** 缺省 contextKey（独立组件/测试；生产路径始终传入明确键）。 */
export const DEFAULT_CONTEXT_KEY = 'default'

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

export const useSftpViewContextStore = create<SftpViewContextState>((set) => ({
  contexts: {},
  updateContext: (contextKey, patch) =>
    set((state) => ({
      contexts: {
        ...state.contexts,
        [contextKey]: {
          ...DEFAULT_SFTP_VIEW_CONTEXT,
          ...state.contexts[contextKey],
          ...patch,
        },
      },
    })),
  clearContext: (contextKey) =>
    set((state) => {
      if (!(contextKey in state.contexts)) return {}
      const contexts = { ...state.contexts }
      delete contexts[contextKey]
      return { contexts }
    }),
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