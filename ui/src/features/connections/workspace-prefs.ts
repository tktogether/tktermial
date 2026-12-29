//! 工作区停留状态（Round 4 续：首屏恢复"上次停留"）——纯视图状态持久化，
//! 不动数据模型与 IPC。
//!
//! - `tk-workspace-state`：{ groupFilterId, collapsedIds }——分组过滤与目录
//!   展开/折叠集合；启动时无存档 → 完整内容（全部主机）；
//! - 存档里的分组 id 可能已删除（跨会话失效）：调用方以 groups 校验后再用
//!   （load 只做形态规整，不做数据校验）。

import type { Bookmark, Group } from './store'

/** 停留状态形态（localStorage JSON）。 */
export interface WorkspacePrefs {
  /** 分组过滤根（null=未过滤，显示全部主机）。 */
  groupFilterId: string | null
  /** 折叠中的分组 id 集合（树展开/折叠的持久化）。 */
  collapsedIds: string[]
}

export const WORKSPACE_PREFS_KEY = 'tk-workspace-state'

/** 收藏虚拟组的过滤哨兵 id：groupFilterId = 本值时台账按 favorite 过滤
 * （虚拟分组不是真实 Group，不能走分组子树语义）。 */
export const FAVORITES_FILTER_ID = '__favorites__'

/** 最近连接虚拟组的过滤哨兵 id：groupFilterId = 本值时台账仅显示有连接记录的
 * 主机并锁定按 last_connected_at 降序。 */
export const RECENT_FILTER_ID = '__recent__'

/** 未分组虚拟组的过滤哨兵 id（groupFilterId = 本值时台账按 group_id=null 过滤）。 */
export const UNGROUPED_FILTER_ID = '__ungrouped__'

/** 侧栏收起持久化键（'1'=收起）。 */
export const SIDEBAR_KEY = 'tk-sidebar'

/** 读取侧栏收起状态（缺省=展开；非法值回退展开）。 */
export function loadSidebarCollapsed(storage: Storage | null): boolean {
  try {
    return storage?.getItem(SIDEBAR_KEY) === '1'
  } catch {
    return false
  }
}

/** 持久化侧栏收起状态（写失败静默，会话内仍生效）。 */
export function saveSidebarCollapsed(storage: Storage | null, collapsed: boolean): void {
  try {
    storage?.setItem(SIDEBAR_KEY, collapsed ? '1' : '0')
  } catch {
    // 隐私模式等写入失败：本会话内仍然生效。
  }
}

/** 侧栏宽度持久化键与边界（显示完整第一原则：用户可拖宽侧栏看全名称）。 */
export const SIDEBAR_WIDTH_KEY = 'tk-sidebar-width'
export const SIDEBAR_WIDTH_MIN = 180
export const SIDEBAR_WIDTH_MAX = 400
export const SIDEBAR_WIDTH_DEFAULT = 200

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_WIDTH_DEFAULT
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)))
}

/** 读取侧栏宽度（缺省 200；无存档回默认、非法/越界值夹紧）。 */
export function loadSidebarWidth(storage: Storage | null): number {
  try {
    const raw = storage?.getItem(SIDEBAR_WIDTH_KEY)
    if (raw === null || raw === undefined || raw.trim() === '') return SIDEBAR_WIDTH_DEFAULT
    return clampSidebarWidth(Number(raw))
  } catch {
    return SIDEBAR_WIDTH_DEFAULT
  }
}

/** 持久化侧栏宽度（写失败静默）。 */
export function saveSidebarWidth(storage: Storage | null, width: number): void {
  try {
    storage?.setItem(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)))
  } catch {
    // 写失败静默。
  }
}

/** 读取停留状态；无存档/形态非法/读取异常 → 默认完整内容。 */
export function loadWorkspacePrefs(storage: Storage | null): WorkspacePrefs {
  try {
    const raw = storage?.getItem(WORKSPACE_PREFS_KEY)
    if (raw === null || raw === undefined) return { groupFilterId: null, collapsedIds: [] }
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) {
      return { groupFilterId: null, collapsedIds: [] }
    }
    const record = parsed as { groupFilterId?: unknown; collapsedIds?: unknown }
    return {
      groupFilterId: typeof record.groupFilterId === 'string' ? record.groupFilterId : null,
      collapsedIds: Array.isArray(record.collapsedIds)
        ? record.collapsedIds.filter((id): id is string => typeof id === 'string')
        : [],
    }
  } catch {
    return { groupFilterId: null, collapsedIds: [] }
  }
}

/** 持久化停留状态（写失败静默——持久化不可用不阻断会话内生效）。 */
export function saveWorkspacePrefs(storage: Storage | null, prefs: WorkspacePrefs): void {
  try {
    storage?.setItem(WORKSPACE_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // 隐私模式等写入失败：本会话内仍然生效。
  }
}

/** 分组子树 id 集合（含自身与全部后代分组）——台账分组过滤的匹配域：
 * 主机归属任一子树内分组即命中（Round 4 续：点击分组 → 该组子树内容）。 */
export function groupSubtreeIds(groups: Group[], rootId: string): Set<string> {
  const childrenOf = (parentId: string): Group[] => groups.filter((g) => g.parent_id === parentId)
  const ids = new Set<string>([rootId])
  const walk = (parentId: string): void => {
    for (const child of childrenOf(parentId)) {
      ids.add(child.id)
      walk(child.id)
    }
  }
  walk(rootId)
  return ids
}

/** 目录树主机行单击 → 台账过滤：切到该主机的直接父分组（group_id），
 * 未分组主机映射 UNGROUPED 哨兵（H1 用户决策；沿用 tk-workspace-state）。 */
export function groupFilterForBookmark(bookmark: Pick<Bookmark, 'group_id'>): string {
  return bookmark.group_id ?? UNGROUPED_FILTER_ID
}

/** 分组节点过滤 toggle：同组再点解除（null），否则切到目标组。 */
export function toggleGroupFilterId(current: string | null, groupId: string): string | null {
  return current === groupId ? null : groupId
}
