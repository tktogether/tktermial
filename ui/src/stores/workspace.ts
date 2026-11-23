//! workspace 状态（Task 12，zustand）：多页签 + 分屏的纯状态层。
//!
//! 职责边界：只做页签/pane 状态与转移，不做任何 IPC——会话 open/close 仍归
//! App 层统一簿记（沿用 T11 模式），store 以 sessionId 记账：
//! - 每 tab/pane 持有独立 sessionId 与会话元数据（标题/kind/状态）；
//! - openTab 新建页签 + 首个 pane（协商中），App 拿到 session_open 结果后
//!   setPaneSession 落位；split 的另一半 pane 同理；
//! - closePane / closeTab 返回被关闭 pane 的 sessionId（可能为 null——
//!   协商中/失败时尚无会话），供上层决定是否 closeSession；
//! - 分屏 = 二分（vertical 左右 / horizontal 上下），比例只存内存
//!   （brief Step 3），拖动回传后经 setSplitRatio 夹紧。

import { create } from 'zustand'
import type { SessionFailure, SessionKind } from '../features/terminal/session'

/** pane 会话状态（与图签状态格同源，§6）。 */
export type PaneStatus = 'negotiating' | 'established' | 'failed' | 'disconnected'

/** 分屏方向：vertical=左右二分（§3 主区纵向二分）；horizontal=上下二分。 */
export type SplitDir = 'vertical' | 'horizontal'

/** 分屏比例边界（拖动夹紧）与默认值。 */
export const SPLIT_RATIO_MIN = 0.2
export const SPLIT_RATIO_MAX = 0.8
export const DEFAULT_SPLIT_RATIO = 0.5

/** 新建 pane 的会话元数据（App 连接流统一入口的载荷）。 */
export interface PaneInit {
  title: string
  hostPort: string
  authLabel: string
  /** 关联书签（本地会话为 null）；图签 [新开] 按此定位重开目标。 */
  bookmarkId: string | null
  kind: SessionKind
}

/** 连接过程标记（Round 4：SSH 连接各阶段 {stage, ms}，session://progress）。 */
export interface PaneProgressMark {
  stage: string
  ms: number
}

/** 分屏 pane：独立 sessionId + 会话元数据。sessionId 为 null 表示协商中/
 * 失败，尚未拿到会话。 */
export interface Pane {
  id: string
  sessionId: string | null
  bookmarkId: string | null
  kind: SessionKind
  title: string
  hostPort: string
  authLabel: string
  status: PaneStatus
  /** 结构化失败信息（S6）：code + 英文兜底摘要 + 原始 detail。 */
  failure: SessionFailure | null
  startedAt: number | null
  /** 主机指纹（Round 10：已建立后由 hostkey 事件回传；未连接/本地会话
   * 为 null——图签"指纹"格显示"—"）。 */
  fingerprint: string | null
  /** 本次会话/尝试的主机地址（S5 E3：来自 hostkey 事件 host/port，而非
   * 可能已被编辑的书签；详情/清除只用该快照）。本地会话为 null。 */
  targetHost?: string | null
  targetPort?: number | null
  /** 连接过程标记（SSH 会话逐阶段；本机会话为空数组——过程条不展示）。 */
  progress: PaneProgressMark[]
}

/** 页签：1 个 pane（单区）或 2 个 pane（分屏，M1 只支持二分）。 */
export interface Tab {
  id: string
  panes: Pane[]
  activePaneId: string
  splitDir: SplitDir | null
  splitRatio: number
}

export interface WorkspaceState {
  tabs: Tab[]
  activeTabId: string | null
  /** 新建页签（首个 pane 进入协商中）并激活，返回两个 id 供连接流落位。 */
  openTab(init: PaneInit): { tabId: string; paneId: string }
  activateTab(tabId: string): void
  activatePane(tabId: string, paneId: string): void
  /** 二分：克隆活动 pane 的会话元数据为新 pane（协商中、无会话）并激活；
   * 已是二分时无操作返回 null。返回新 pane id。 */
  split(tabId: string, dir: SplitDir): string | null
  /** 关闭页签，返回其中已落位的 sessionId 列表（供上层 closeSession）。 */
  closeTab(tabId: string): string[]
  /** 关闭单个 pane；单 pane 时等价于关闭整页签。返回该 pane 的 sessionId
   * （可能为 null）。关闭后另一 pane 的会话不受影响。 */
  closePane(tabId: string, paneId: string): string | null
  /** 会话落位（session_open resolve）。 */
  setPaneSession(tabId: string, paneId: string, sessionId: string): void
  /** 追加连接过程标记（session://progress 到达；目标 pane 不存在时无操作）。 */
  appendPaneProgress(tabId: string, paneId: string, mark: PaneProgressMark): void
  /** 记录主机指纹（Round 10 hostkey 回报；目标 pane 不存在时无操作）。 */
  setPaneFingerprint(tabId: string, paneId: string, fingerprint: string): void
  /** 记录本次会话/尝试的地址快照（S5 E3：hostkey 事件 host/port；目标 pane
   * 不存在时无操作）。 */
  setPaneHostKeyTarget(tabId: string, paneId: string, host: string, port: number): void
  /** 回到协商中（重连/重试起跑），清空旧会话 id。 */
  setPaneNegotiating(tabId: string, paneId: string): void
  setPaneFailed(tabId: string, paneId: string, failure: SessionFailure): void
  /** 断开（session://closed）：保留 sessionId——TerminalView 仍以旧 id
   * 渲染断线横幅。 */
  setPaneDisconnected(tabId: string, paneId: string, failure: SessionFailure): void
  setSplitRatio(tabId: string, ratio: number): void
}

/** 页签状态点类名：与图签/台账状态格同源（§6 颜色即状态；§7.5 断开=页签
 * 状态点熄灭）。 */
export function paneDotClass(status: PaneStatus): string {
  switch (status) {
    case 'established':
      return 'status-green'
    case 'negotiating':
      return 'status-warn'
    case 'failed':
      return 'status-danger'
    case 'disconnected':
      return 'status-line'
  }
}

function newId(): string {
  return crypto.randomUUID()
}

function makePane(init: PaneInit): Pane {
  return {
    id: newId(),
    sessionId: null,
    bookmarkId: init.bookmarkId,
    kind: init.kind,
    title: init.title,
    hostPort: init.hostPort,
    authLabel: init.authLabel,
    status: 'negotiating',
    failure: null,
    startedAt: null,
    fingerprint: null,
    targetHost: null,
    targetPort: null,
    progress: [],
  }
}

function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO
  return Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, ratio))
}

/** 不可变替换单个 tab。 */
function replaceTab(tabs: Tab[], tabId: string, next: Tab): Tab[] {
  return tabs.map((tab) => (tab.id === tabId ? next : tab))
}

/** 不可变更新单个 pane（目标不存在时原样返回）。 */
function mapPane(tabs: Tab[], tabId: string, paneId: string, patch: (pane: Pane) => Pane): Tab[] {
  return tabs.map((tab) =>
    tab.id !== tabId
      ? tab
      : { ...tab, panes: tab.panes.map((p) => (p.id === paneId ? patch(p) : p)) },
  )
}

export const useWorkspace = create<WorkspaceState>()((set, get) => ({
  tabs: [],
  activeTabId: null,

  openTab(init) {
    const pane = makePane(init)
    const tab: Tab = {
      id: newId(),
      panes: [pane],
      activePaneId: pane.id,
      splitDir: null,
      splitRatio: DEFAULT_SPLIT_RATIO,
    }
    set((state) => ({ tabs: [...state.tabs, tab], activeTabId: tab.id }))
    return { tabId: tab.id, paneId: pane.id }
  },

  activateTab(tabId) {
    set((state) => (state.tabs.some((tab) => tab.id === tabId) ? { activeTabId: tabId } : {}))
  },

  activatePane(tabId, paneId) {
    set((state) => {
      const tab = state.tabs.find((t) => t.id === tabId)
      if (tab === undefined || !tab.panes.some((p) => p.id === paneId)) return {}
      return { tabs: replaceTab(state.tabs, tabId, { ...tab, activePaneId: paneId }) }
    })
  },

  split(tabId, dir) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (tab === undefined || tab.panes.length !== 1) return null
    // 二分的另一半继承源 pane 的会话元数据，会话本身独立（新开）。
    const pane: Pane = {
      ...tab.panes[0],
      id: newId(),
      sessionId: null,
      status: 'negotiating',
      failure: null,
      startedAt: null,
      fingerprint: null,
      targetHost: null,
      targetPort: null,
      progress: [],
    }
    set((state) => ({
      tabs: replaceTab(state.tabs, tabId, {
        ...tab,
        panes: [...tab.panes, pane],
        activePaneId: pane.id,
        splitDir: dir,
      }),
    }))
    return pane.id
  },

  closeTab(tabId) {
    const { tabs, activeTabId } = get()
    const index = tabs.findIndex((t) => t.id === tabId)
    if (index === -1) return []
    const sessionIds = tabs[index].panes
      .map((p) => p.sessionId)
      .filter((id): id is string => id !== null)
    const nextTabs = tabs.filter((t) => t.id !== tabId)
    // 关闭活动页签：激活原位置的邻居（末尾则最后一页签）；清空则回未连接态。
    let nextActive: string | null = activeTabId
    if (activeTabId === tabId) {
      const fallback = nextTabs[Math.min(index, nextTabs.length - 1)]
      nextActive = fallback !== undefined ? fallback.id : null
    }
    set({ tabs: nextTabs, activeTabId: nextActive })
    return sessionIds
  },

  closePane(tabId, paneId) {
    const { tabs } = get()
    const tab = tabs.find((t) => t.id === tabId)
    const pane = tab?.panes.find((p) => p.id === paneId)
    if (tab === undefined || pane === undefined) return null
    if (tab.panes.length <= 1) {
      get().closeTab(tabId)
      return pane.sessionId
    }
    const remaining = tab.panes.filter((p) => p.id !== paneId)
    set({
      tabs: replaceTab(tabs, tabId, {
        ...tab,
        panes: remaining,
        activePaneId: tab.activePaneId === paneId ? remaining[0].id : tab.activePaneId,
        splitDir: null,
      }),
    })
    return pane.sessionId
  },

  setPaneSession(tabId, paneId, sessionId) {
    set((state) => ({
      tabs: mapPane(state.tabs, tabId, paneId, (p) => ({
        ...p,
        sessionId,
        status: 'established',
        failure: null,
        startedAt: Date.now(),
      })),
    }))
  },

  appendPaneProgress(tabId, paneId, mark) {
    set((state) => ({
      tabs: mapPane(state.tabs, tabId, paneId, (p) => ({
        ...p,
        progress: [...p.progress, mark],
      })),
    }))
  },

  setPaneFingerprint(tabId, paneId, fingerprint) {
    set((state) => ({
      tabs: mapPane(state.tabs, tabId, paneId, (p) => ({ ...p, fingerprint })),
    }))
  },

  setPaneHostKeyTarget(tabId, paneId, host, port) {
    set((state) => ({
      tabs: mapPane(state.tabs, tabId, paneId, (p) => ({
        ...p,
        targetHost: host,
        targetPort: port,
      })),
    }))
  },

  setPaneNegotiating(tabId, paneId) {
    set((state) => ({
      tabs: mapPane(state.tabs, tabId, paneId, (p) => ({
        ...p,
        sessionId: null,
        status: 'negotiating',
        failure: null,
        startedAt: null,
        fingerprint: null,
        targetHost: null,
        targetPort: null,
        progress: [], // 重连起跑：过程条清空重记（新一轮连接）
      })),
    }))
  },

  setPaneFailed(tabId, paneId, failure) {
    set((state) => ({
      tabs: mapPane(state.tabs, tabId, paneId, (p) => ({ ...p, status: 'failed', failure })),
    }))
  },

  setPaneDisconnected(tabId, paneId, failure) {
    set((state) => ({
      tabs: mapPane(state.tabs, tabId, paneId, (p) => ({ ...p, status: 'disconnected', failure })),
    }))
  },

  setSplitRatio(tabId, ratio) {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId ? { ...tab, splitRatio: clampRatio(ratio) } : tab,
      ),
    }))
  },
}))
