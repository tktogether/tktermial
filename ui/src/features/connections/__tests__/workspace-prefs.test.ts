//! 停留状态持久化测试（Round 4 续）：tk-workspace-state 形态规整、回写
//! 读取、分组子树集合计算。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clampSidebarWidth,
  groupSubtreeIds,
  loadSidebarCollapsed,
  loadSidebarWidth,
  loadWorkspacePrefs,
  saveSidebarCollapsed,
  saveSidebarWidth,
  saveWorkspacePrefs,
  SIDEBAR_KEY,
  SIDEBAR_WIDTH_KEY,
  WORKSPACE_PREFS_KEY,
} from '../workspace-prefs'
import type { Group } from '../store'

const GROUPS: Group[] = [
  { id: 'g1', name: '生产机', parent_id: null },
  { id: 'g2', name: '华东', parent_id: 'g1' },
  { id: 'g3', name: '备份机', parent_id: null },
]

describe('loadWorkspacePrefs / saveWorkspacePrefs（tk-workspace-state）', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('无存档 → 默认完整内容（未过滤、全展开）', () => {
    expect(loadWorkspacePrefs(window.localStorage)).toEqual({ groupFilterId: null, collapsedIds: [] })
  })

  it('保存 → 读取回环：分组过滤与折叠集合恢复"上次停留"', () => {
    const prefs = { groupFilterId: 'g1', collapsedIds: ['g2', 'g3'] }
    saveWorkspacePrefs(window.localStorage, prefs)
    expect(window.localStorage.getItem(WORKSPACE_PREFS_KEY)).toBeTruthy()
    expect(loadWorkspacePrefs(window.localStorage)).toEqual(prefs)
  })

  it('形态非法（非 JSON / 字段类型不符）→ 回退默认', () => {
    window.localStorage.setItem(WORKSPACE_PREFS_KEY, 'not-json{')
    expect(loadWorkspacePrefs(window.localStorage)).toEqual({ groupFilterId: null, collapsedIds: [] })
    window.localStorage.setItem(WORKSPACE_PREFS_KEY, JSON.stringify({ groupFilterId: 42, collapsedIds: 'x' }))
    expect(loadWorkspacePrefs(window.localStorage)).toEqual({ groupFilterId: null, collapsedIds: [] })
  })

  it('存储异常（隐私模式）→ 默认值且不抛错', () => {
    const throwing = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    } as unknown as Storage
    expect(loadWorkspacePrefs(throwing)).toEqual({ groupFilterId: null, collapsedIds: [] })
    expect(() => saveWorkspacePrefs(throwing, { groupFilterId: 'g1', collapsedIds: [] })).not.toThrow()
  })
})

describe('groupSubtreeIds（分组过滤匹配域）', () => {
  it('含根与全部后代分组；不含兄弟分支', () => {
    const ids = groupSubtreeIds(GROUPS, 'g1')
    expect(ids.has('g1')).toBe(true)
    expect(ids.has('g2')).toBe(true) // 后代
    expect(ids.has('g3')).toBe(false) // 兄弟分支
  })

  it('根层分组只含自身；多层嵌套逐级收敛', () => {
    expect(groupSubtreeIds(GROUPS, 'g3')).toEqual(new Set(['g3']))
    const deep: Group[] = [
      { id: 'a', name: 'A', parent_id: null },
      { id: 'b', name: 'B', parent_id: 'a' },
      { id: 'c', name: 'C', parent_id: 'b' },
    ]
    expect(groupSubtreeIds(deep, 'a')).toEqual(new Set(['a', 'b', 'c']))
  })
})

describe('侧栏收起持久化（tk-sidebar，Round 5）', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('无存档 → 展开；保存 → 恢复收起态', () => {
    expect(loadSidebarCollapsed(window.localStorage)).toBe(false)
    saveSidebarCollapsed(window.localStorage, true)
    expect(window.localStorage.getItem(SIDEBAR_KEY)).toBe('1')
    expect(loadSidebarCollapsed(window.localStorage)).toBe(true)
  })

  it('非法值回退展开；存储异常不抛错', () => {
    window.localStorage.setItem(SIDEBAR_KEY, 'nope')
    expect(loadSidebarCollapsed(window.localStorage)).toBe(false)
    const throwing = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    } as unknown as Storage
    expect(loadSidebarCollapsed(throwing)).toBe(false)
    expect(() => saveSidebarCollapsed(throwing, true)).not.toThrow()
  })
})

describe('侧栏宽度持久化（tk-sidebar-width，Round 5 续）', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('无存档 → 默认 200；保存 → 恢复', () => {
    expect(loadSidebarWidth(window.localStorage)).toBe(200)
    saveSidebarWidth(window.localStorage, 360)
    expect(loadSidebarWidth(window.localStorage)).toBe(360)
  })

  it('越界值夹紧 180-400；非法值回退 200', () => {
    expect(clampSidebarWidth(999)).toBe(400)
    expect(clampSidebarWidth(50)).toBe(180)
    expect(clampSidebarWidth(Number.NaN)).toBe(200)
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, '999')
    expect(loadSidebarWidth(window.localStorage)).toBe(400)
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, 'garbage')
    expect(loadSidebarWidth(window.localStorage)).toBe(200)
  })
})
