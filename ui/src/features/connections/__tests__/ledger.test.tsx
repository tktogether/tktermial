//! 台账测试（fix wave 补充）：
//! - A4 键盘动线（spec §7.1/§11）：筛选框聚焦时 ↑/↓ 在筛选结果中移动选中行
//!   （选中即 onSelect → 图签填充）、Enter 接通选中行（onConnect）、Esc 清除
//!   筛选；行可聚焦（roving tabindex），行内 ↑/↓/Enter 同效且焦点随行；
//! - A5 失败行：状态 failed 的行挂 row-failed 类（行首 danger 细线由 CSS
//!   承载，此处断言类挂载）。
//!
//! 台账为纯展示组件：数据操作经回调上抛（IPC 由 App 层处理），测试无需桩
//! Tauri invoke；i18n 渲染 zh-CN 值。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import LedgerTable, { type LedgerStatus } from '../LedgerTable'
import { useLatencyStore } from '../../../stores/latencyStore'
import type { Bookmark, Group } from '../store'
import '../../../i18n'

const GROUPS: Group[] = [{ id: 'g1', name: '生产机', parent_id: null }]

const NOW = Date.now()
const BOOKMARKS: Bookmark[] = [
  { id: 'b1', name: 'web-01', group_id: 'g1', host: '10.0.0.1', port: 22, username: 'ops', credential_id: null, color: null, favorite: false, last_connected_at: Math.floor(NOW / 1000) },
  { id: 'b2', name: 'web-02', group_id: 'g1', host: '10.0.1.2', port: 2200, username: 'ops', credential_id: null, color: null, favorite: false, last_connected_at: null },
  { id: 'b3', name: 'db-01', group_id: null, host: '10.9.9.9', port: 22, username: 'root', credential_id: null, color: null, favorite: false, last_connected_at: null },
]

/** 受控 selectedId 的测试挂载（与 App 同构：onSelect 写回选中态）。 */
function Harness(props: {
  onConnect: (bookmark: Bookmark) => void
  statusByBookmark?: Map<string, LedgerStatus>
  groupFilterIds?: Set<string> | null
  groupFilterName?: string
  onClearGroupFilter?: () => void
  favoritesOnly?: boolean
  ungroupedOnly?: boolean
  onToggleFavorite?: (b: Bookmark) => void
  onEdit?: (b: Bookmark) => void
  onDelete?: (b: Bookmark) => void
  onNewBookmark?: (groupId: string | null) => void
  onNewGroup?: (parentId: string | null) => void
  newItemGroupId?: string | null
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  return (
    <LedgerTable
      bookmarks={BOOKMARKS}
      groups={GROUPS}
      authLabels={new Map()}
      selectedId={selectedId}
      statusByBookmark={props.statusByBookmark ?? new Map()}
      groupFilterIds={props.groupFilterIds}
      groupFilterName={props.groupFilterName}
      onClearGroupFilter={props.onClearGroupFilter}
      favoritesOnly={props.favoritesOnly}
      ungroupedOnly={props.ungroupedOnly}
      onToggleFavorite={props.onToggleFavorite}
      onNewBookmark={props.onNewBookmark}
      onNewGroup={props.onNewGroup}
      newItemGroupId={props.newItemGroupId}
      onSelect={(b) => setSelectedId(b.id)}
      onConnect={props.onConnect}
      onEdit={props.onEdit ?? vi.fn()}
      onDelete={props.onDelete ?? vi.fn()}
    />
  )
}

afterEach(() => {
  useLatencyStore.getState().clearAll()
  cleanup()
})

describe('LedgerTable 台账', () => {
  it('A4 筛选框键盘动线：↑/↓ 在筛选结果中移动选中行，Enter 接通选中行，Esc 清除筛选', () => {
    const onConnect = vi.fn()
    render(<Harness onConnect={onConnect} />)
    const input = screen.getByLabelText('键入以筛选（名称/主机）· Esc 清除') as HTMLInputElement

    // 筛选 "web" → 结果只剩 web-01/web-02。
    fireEvent.change(input, { target: { value: 'web' } })
    expect(screen.getByTestId('ledger-b1')).toBeTruthy()
    expect(screen.queryByTestId('ledger-b3')).toBeNull()

    // ↓ 选中首个筛选结果，再 ↓ 到下一行；选中即上抛 onSelect（图签填充）。
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(document.querySelector('.ledger-table tbody tr.selected')!.hasAttribute('data-testid')).toBe(true)
    expect((document.querySelector('.ledger-table tbody tr.selected') as HTMLElement).dataset.testid).toBe('ledger-b1')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect((document.querySelector('.ledger-table tbody tr.selected') as HTMLElement).dataset.testid).toBe('ledger-b2')

    // Enter 接通选中行（筛选结果内的选中行）。
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onConnect.mock.calls[0][0].id).toBe('b2')

    // Esc 清除筛选（§7.1），全部行恢复。
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input.value).toBe('')
    expect(screen.getByTestId('ledger-b3')).toBeTruthy()
  })

  it('A4 行键盘路径：行可聚焦（roving tabindex），行内 ↓/Enter 同效且焦点随行', () => {
    const onConnect = vi.fn()
    render(<Harness onConnect={onConnect} />)

    // 未选中：首行是单一 roving Tab 停靠（R4：表格始终有键盘入口），其余 -1。
    const allRows = Array.from(
      document.querySelectorAll<HTMLElement>('.ledger-table tbody tr'),
    )
    expect(allRows[0].tabIndex).toBe(0)
    for (const row of allRows.slice(1)) expect(row.tabIndex).toBe(-1)

    // ↓↓ 选中第二行后：选中行 tabIndex=0，可 Tab 进入；行内 Enter 接通。
    const input = screen.getByLabelText('键入以筛选（名称/主机）· Esc 清除')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    const selectedRow = document.querySelector('.ledger-table tbody tr.selected') as HTMLElement
    expect(selectedRow.dataset.testid).toBe('ledger-b2')
    expect(selectedRow.tabIndex).toBe(0)

    selectedRow.focus()
    fireEvent.keyDown(selectedRow, { key: 'ArrowDown' })
    // 焦点随行（roving）：选中移到下一行，DOM 焦点同步。
    const nextRow = document.querySelector('.ledger-table tbody tr.selected') as HTMLElement
    expect(nextRow.dataset.testid).toBe('ledger-b3')
    expect(document.activeElement).toBe(nextRow)
    expect(nextRow.tabIndex).toBe(0)
    expect(selectedRow.tabIndex).toBe(-1)

    fireEvent.keyDown(nextRow, { key: 'Enter' })
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onConnect.mock.calls[0][0].id).toBe('b3')
  })

  it('A5 失败行挂 row-failed 类（行首 danger 细线由 CSS 承载）；正常行不挂', () => {
    render(<Harness onConnect={vi.fn()} statusByBookmark={new Map([['b2', 'failed'], ['b1', 'established']])} />)

    const failed = screen.getByTestId('ledger-b2')
    expect(failed.className).toContain('row-failed')
    const normal = screen.getByTestId('ledger-b1')
    expect(normal.className).not.toContain('row-failed')
    // 状态点渲染语义（Round 5 裁定）：失败/已建=有状态点，未校验=不渲染。
    expect(failed.querySelector('.ledger-status-dot')).toBeTruthy()
    expect(normal.querySelector('.ledger-status-dot')).toBeTruthy()
    const unverified = screen.getByTestId('ledger-b3')
    expect(unverified.querySelector('.ledger-status-dot')).toBeNull()
  })

  it('micro-fix 行 Enter 阻断冒泡：window 级 Enter 监听不触发（App 全局处理器不双开）', () => {
    const onConnect = vi.fn()
    render(<Harness onConnect={onConnect} />)

    // 模拟 App.tsx 的 window 全局 Enter 处理器（真实 DOM 冒泡路径计数）。
    let windowEnterCount = 0
    const onWindowKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Enter') windowEnterCount += 1
    }
    window.addEventListener('keydown', onWindowKeyDown)

    // ↓ 选中一行后行内 Enter：行内 onConnect 恰一次，window 监听未收到
    //（stopPropagation 阻断，runTitleAction 不再双开）。
    const input = screen.getByLabelText('键入以筛选（名称/主机）· Esc 清除')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    const row = document.querySelector('.ledger-table tbody tr.selected') as HTMLElement
    row.focus()
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onConnect.mock.calls[0][0].id).toBe('b1')
    expect(windowEnterCount).toBe(0)

    window.removeEventListener('keydown', onWindowKeyDown)
  })

  it('H1 R4-2 行内按钮保留原生键盘语义：Enter/Space 不接通、方向键不移动选中、菜单键不开行菜单', () => {
    const onConnect = vi.fn()
    const onEdit = vi.fn()
    render(<Harness onConnect={onConnect} onEdit={onEdit} />)

    const row = screen.getByTestId('ledger-b1')
    const editButton = within(row).getByRole('button', { name: '编辑' })
    const copyButton = within(row).getByRole('button', { name: '复制地址' })
    const moreButton = within(row).getByRole('button', { name: '更多操作' })

    // Enter/Space 不被行级处理器取消（fireEvent 返回 false = preventDefault），
    // 浏览器的按钮原生激活得以继续（jsdom 不模拟原生 click，真机由 T2a 承接）。
    for (const button of [editButton, copyButton, moreButton]) {
      expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true)
      expect(fireEvent.keyDown(button, { key: ' ' })).toBe(true)
    }
    expect(onConnect).not.toHaveBeenCalled()
    // 行内按钮的原生动作仍可用（点击路径不回归）。
    fireEvent.click(editButton)
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(onEdit.mock.calls[0][0].id).toBe('b1')

    // 方向键在行内按钮上不移动选中/焦点（行本身仍按既有逻辑处理）。
    editButton.focus()
    fireEvent.keyDown(editButton, { key: 'ArrowDown' })
    fireEvent.keyDown(editButton, { key: 'ArrowUp' })
    expect(document.querySelector('.ledger-table tbody tr.selected')).toBeNull()
    expect(document.activeElement).toBe(editButton)

    // 菜单键在行内按钮上不打开行菜单。
    fireEvent.keyDown(editButton, { key: 'ContextMenu' })
    fireEvent.keyDown(editButton, { key: 'F10', shiftKey: true })
    expect(screen.queryByRole('menu')).toBeNull()

    // 行本身 Enter 仍接通（行为不回退）。
    row.focus()
    expect(fireEvent.keyDown(row, { key: 'Enter' })).toBe(false)
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onConnect.mock.calls[0][0].id).toBe('b1')
  })

  it('筛选无结果时显示空态与“清除筛选”；Enter 无选中不触发接通', () => {
    const onConnect = vi.fn()
    render(<Harness onConnect={onConnect} />)
    const input = screen.getByLabelText('键入以筛选（名称/主机）· Esc 清除') as HTMLInputElement

    fireEvent.change(input, { target: { value: 'no-such-host' } })
    expect(screen.getByText('没有匹配的主机')).toBeTruthy()
    // M4：空态提供显式清除入口（不依赖筛选框焦点与 Esc）。
    const clear = screen.getByRole('button', { name: '清除筛选' })
    fireEvent.click(clear)
    expect(input.value).toBe('')
    expect(screen.getByTestId('ledger-b1')).toBeTruthy()

    fireEvent.change(input, { target: { value: 'no-such-host' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onConnect).not.toHaveBeenCalled()
  })
})

describe('Round 4 续：分组过滤（与文本筛选叠加，可移除 chip）', () => {
  it('groupFilterIds 限定子树：仅匹配集内分组的主机可见', () => {
    render(<Harness onConnect={vi.fn()} groupFilterIds={new Set(['g1'])} />)
    expect(screen.getByTestId('ledger-b1')).toBeTruthy() // g1 内
    expect(screen.getByTestId('ledger-b2')).toBeTruthy() // g1 内
    expect(screen.queryByTestId('ledger-b3')).toBeNull() // 未分组（不在子树）
    cleanup()
    // 空匹配集：无可见行（空态文案 + 清除筛选）。
    render(<Harness onConnect={vi.fn()} groupFilterIds={new Set<string>()} />)
    expect(screen.queryByTestId('ledger-b1')).toBeNull()
    expect(screen.getByText('没有匹配的主机')).toBeTruthy()
    expect(screen.getByRole('button', { name: '清除筛选' })).toBeTruthy()
  })

  it('空态“清除筛选”回调 onClearGroupFilter（分组/收藏/未分组同一入口）', () => {
    const onClearGroupFilter = vi.fn()
    render(
      <Harness
        onConnect={vi.fn()}
        groupFilterIds={new Set<string>()}
        onClearGroupFilter={onClearGroupFilter}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }))
    expect(onClearGroupFilter).toHaveBeenCalledTimes(1)
  })

  it('chip 展示分组名；Esc 与 chip ✕ 均回调 onClearGroupFilter', () => {
    const onClearGroupFilter = vi.fn()
    render(
      <Harness
        onConnect={vi.fn()}
        groupFilterIds={new Set(['g1'])}
        groupFilterName="生产机"
        onClearGroupFilter={onClearGroupFilter}
      />,
    )
    expect(screen.getByTestId('ledger-group-chip').textContent).toContain('生产机')

    const input = screen.getByLabelText('键入以筛选（名称/主机）· Esc 清除')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClearGroupFilter).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '解除分组过滤（显示全部主机）' }))
    expect(onClearGroupFilter).toHaveBeenCalledTimes(2)
  })

  it('分组过滤与文本筛选叠加：子树内再按文本命中', () => {
    render(<Harness onConnect={vi.fn()} groupFilterIds={new Set(['g1'])} />)
    const input = screen.getByLabelText('键入以筛选（名称/主机）· Esc 清除') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'web-02' } })
    expect(screen.queryByTestId('ledger-b1')).toBeNull()
    expect(screen.getByTestId('ledger-b2')).toBeTruthy()
  })
})

describe('Round 5：行级动作组 / 地址复制 / 面包屑 / 收藏星标', () => {
  it('行级动作组：连接主按钮调用 onConnect（既有连接流）；编辑/星标/更多齐备', () => {
    const onConnect = vi.fn()
    const onToggleFavorite = vi.fn()
    render(<Harness onConnect={onConnect} onToggleFavorite={onToggleFavorite} />)
    const row = screen.getByTestId('ledger-b1')

    // R3 I1：操作列标记 class，供 CSS 解除 overflow 裁剪（焦点环上下可见）。
    expect(row.lastElementChild?.className).toBe('ledger-ops-cell')

    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onConnect.mock.calls[0][0].id).toBe('b1')

    // 星标 toggle：accent 实心（fill=var(--accent)）。
    fireEvent.click(within(row).getByRole('button', { name: '收藏' }))
    expect(onToggleFavorite).toHaveBeenCalledTimes(1)
    expect(onToggleFavorite.mock.calls[0][0].id).toBe('b1')

    // 编辑仍可达。
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }))
  })

  it('"更多"下拉：删除经 ConfirmDialog 确认后回传 onDelete', () => {
    const onDelete = vi.fn()
    render(<Harness onConnect={vi.fn()} onDelete={onDelete} />)
    const row = screen.getByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '更多操作' }))
    const menu = document.querySelector('.ledger-more') as HTMLElement
    expect(menu).toBeTruthy()
    // 共享 ContextMenu：role=menu/menuitem，首项聚焦，删除仍在末项。
    expect(menu.getAttribute('role')).toBe('menu')
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '连接' }))
    fireEvent.click(within(menu).getByText('删除'))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('删除主机「web-01」？')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(onDelete.mock.calls[0][0].id).toBe('b1')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('地址列复制：hover 图标点击后"已复制"1.5s（状态行内显示）', () => {
    vi.useFakeTimers()
    try {
      render(<Harness onConnect={vi.fn()} />)
      const row = screen.getByTestId('ledger-b1')
      fireEvent.click(within(row).getByRole('button', { name: '复制地址' }))
      expect(screen.getByText('已复制')).toBeTruthy()
      act(() => {
        vi.advanceTimersByTime(1600)
      })
      expect(screen.queryByText('已复制')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('当前组面包屑：文案"当前组：分组名 ×"，与既有 chip 同处整合', () => {
    render(<Harness onConnect={vi.fn()} groupFilterIds={new Set(['g1'])} groupFilterName="生产机" />)
    expect(screen.getByTestId('ledger-group-chip').textContent).toContain('当前组：生产机')
    // 收藏过滤哨兵同样显示面包屑。
    cleanup()
    render(<Harness onConnect={vi.fn()} favoritesOnly groupFilterName="收藏" />)
    expect(screen.getByTestId('ledger-group-chip').textContent).toContain('当前组：收藏')
  })

  it('favoritesOnly：仅显示 favorite 主机（收藏虚拟组过滤语义）', () => {
    render(<Harness onConnect={vi.fn()} favoritesOnly />)
    expect(screen.queryByTestId('ledger-b1')).toBeNull()
    expect(screen.queryByTestId('ledger-b2')).toBeNull()
    expect(screen.queryByTestId('ledger-b3')).toBeNull()
    // 无 favorite 主机 → 空态（含显式清除筛选入口）。
    expect(screen.getByText('没有匹配的主机')).toBeTruthy()
    expect(screen.getByRole('button', { name: '清除筛选' })).toBeTruthy()
    cleanup()
    const favoriteBookmarks = BOOKMARKS.map((b, i) => ({ ...b, favorite: i === 1 }))
    render(
      <LedgerTable
        bookmarks={favoriteBookmarks}
        groups={GROUPS}
          authLabels={new Map()}
        selectedId={null}
        statusByBookmark={new Map()}
        favoritesOnly
        onSelect={vi.fn()}
        onConnect={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('ledger-b1')).toBeNull()
    expect(screen.getByTestId('ledger-b2')).toBeTruthy()
  })
})

describe('Round 5 续：未分组过滤（ungroupedOnly）', () => {
  it('仅显示 group_id=null 主机；面包屑显示 未分组', () => {
    render(<Harness onConnect={vi.fn()} ungroupedOnly groupFilterName="未分组" />)
    expect(screen.getByTestId('ledger-b3')).toBeTruthy() // 未分组
    expect(screen.queryByTestId('ledger-b1')).toBeNull()
    expect(screen.queryByTestId('ledger-b2')).toBeNull()
    expect(screen.getByTestId('ledger-group-chip').textContent).toContain('当前组：未分组')
  })
})

describe('Round 9：双击连接 + 上次连接时间', () => {
  it('台账行双击直接连接（与 onConnect 同一回调），且 invoke 恰一次', () => {
    const onConnect = vi.fn()
    render(<Harness onConnect={onConnect} />)
    const row = screen.getByTestId('ledger-b1')
    fireEvent.doubleClick(row)
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onConnect.mock.calls[0][0].id).toBe('b1')
  })

  it('上次连接列：今日显示 HH:mm、空值显示"—"', () => {
    render(<Harness onConnect={vi.fn()} />)
    const b1Row = screen.getByTestId('ledger-b1')
    const lastCell = b1Row.querySelectorAll('td')[4] as HTMLElement // 复选框/名称/主机/认证/上次连接
    expect(lastCell.textContent!.trim()).toMatch(/^\d{2}:\d{2}$/)
    const b2Row = screen.getByTestId('ledger-b2')
    expect((b2Row.querySelectorAll('td')[4] as HTMLElement).textContent!.trim()).toBe('—')
  })
})

describe('F1：双击连接禁选文字', () => {
  it('台账行位于 .ledger-table tbody 禁选作用域且双击连接保留；行内复制地址入口仍在', () => {
    const onConnect = vi.fn()
    render(<Harness onConnect={onConnect} />)
    const row = screen.getByTestId('ledger-b1')
    // 数据行位于 .ledger-table 的 tbody（components.css：
    // .ledger-table tbody tr user-select:none；表头不受影响）。
    expect(row.tagName).toBe('TR')
    expect(row.closest('tbody')).not.toBeNull()
    expect(row.closest('table')!.getAttribute('class')).toContain('ledger-table')
    // 双击连接手势保留（Round 9 行为不回归）。
    fireEvent.doubleClick(row)
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onConnect.mock.calls[0][0].id).toBe('b1')
    // 地址复制入口仍在（禁选后复制走行内按钮/右键菜单，不受影响）。
    expect(within(row).getByRole('button', { name: '复制地址' })).toBeTruthy()
    // jsdom 不解析 CSS：components.css 内容断言禁选规则落位。
    const css = readFileSync(join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'), 'utf-8')
    expect(css).toMatch(/\.ledger-table tbody tr\s*\{[^}]*user-select:\s*none/)
  })
})

describe('H1：台账右键菜单（行/空白）', () => {
  it('行右键：连接/编辑/收藏/删除；Enter 连接、Esc 回焦行、删除确认', () => {
    const onConnect = vi.fn()
    const onEdit = vi.fn()
    const onToggleFavorite = vi.fn()
    const onDelete = vi.fn()
    render(
      <Harness
        onConnect={onConnect}
        onEdit={onEdit}
        onToggleFavorite={onToggleFavorite}
        onDelete={onDelete}
      />,
    )
    const row = screen.getByTestId('ledger-b1')

    fireEvent.contextMenu(row)
    const menu = screen.getByRole('menu', { name: '主机操作' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '连接',
      '编辑',
      '收藏',
      '删除',
    ])
    expect(within(menu).getByRole('menuitem', { name: '删除' }).className).toContain('danger')
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '连接' }))

    // 键盘 Enter = 连接；关闭并回焦行。
    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' })
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onConnect.mock.calls[0][0].id).toBe('b1')
    expect(document.activeElement).toBe(row)

    // Esc 关闭回焦行。
    fireEvent.contextMenu(row)
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(row)

    fireEvent.contextMenu(row)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '编辑' }))
    expect(onEdit).toHaveBeenCalledTimes(1)

    fireEvent.contextMenu(row)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '收藏' }))
    expect(onToggleFavorite).toHaveBeenCalledTimes(1)

    fireEvent.contextMenu(row)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '删除' }))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('删除主机「web-01」？')).toBeTruthy()
    expect(onDelete).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(onDelete.mock.calls[0][0].id).toBe('b1')
  })

  it('空白右键：新建主机/新建分组按当前真实分组，显示全部解除过滤；Esc 回焦滚动区', () => {
    const onNewBookmark = vi.fn()
    const onNewGroup = vi.fn()
    const onClearGroupFilter = vi.fn()
    render(
      <Harness
        onConnect={vi.fn()}
        onNewBookmark={onNewBookmark}
        onNewGroup={onNewGroup}
        newItemGroupId="g1"
        onClearGroupFilter={onClearGroupFilter}
      />,
    )
    const scroll = document.querySelector('.ledger-scroll') as HTMLElement

    fireEvent.contextMenu(scroll)
    const menu = screen.getByRole('menu', { name: '主机列表操作' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '新建主机',
      '新建分组',
      '显示全部主机',
    ])
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '新建主机' }))

    // 键盘 Enter 执行新建主机（预置当前真实分组 g1）。
    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' })
    expect(onNewBookmark).toHaveBeenCalledWith('g1')

    fireEvent.contextMenu(scroll)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建分组' }))
    expect(onNewGroup).toHaveBeenCalledWith('g1')

    fireEvent.contextMenu(scroll)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '显示全部主机' }))
    expect(onClearGroupFilter).toHaveBeenCalledTimes(1)

    fireEvent.contextMenu(scroll)
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(scroll)

    // 虚拟过滤（收藏/未分组/无过滤）→ 新建归属 null。
    cleanup()
    render(<Harness onConnect={vi.fn()} onNewBookmark={onNewBookmark} newItemGroupId={null} />)
    const scroll2 = document.querySelector('.ledger-scroll') as HTMLElement
    fireEvent.contextMenu(scroll2)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建主机' }))
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)
  })

  it('新建回调缺失时空白菜单条目置灰（不隐式创建）', () => {
    render(<Harness onConnect={vi.fn()} />)
    fireEvent.contextMenu(document.querySelector('.ledger-scroll') as HTMLElement)
    const menu = screen.getByRole('menu', { name: '主机列表操作' })
    for (const name of ['新建主机', '新建分组', '显示全部主机']) {
      expect(within(menu).getByRole('menuitem', { name }).hasAttribute('disabled')).toBe(true)
    }
  })

  it('筛选输入框不挂应用内菜单（保留原生编辑菜单）：右键输入框不出现 role=menu', () => {
    render(<Harness onConnect={vi.fn()} onNewBookmark={vi.fn()} />)
    const input = screen.getByLabelText('键入以筛选（名称/主机）· Esc 清除')
    fireEvent.contextMenu(input)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('H1 R4：键盘入口与“更多”触发元素', () => {
  it('“更多”按钮真实序列（pointerdown → click）：同一按钮再次点击最终关闭', () => {
    render(<Harness onConnect={vi.fn()} />)
    const row = screen.getByTestId('ledger-b1')
    const more = within(row).getByRole('button', { name: '更多操作' }) as HTMLButtonElement

    // 第一次：pointerdown + click 打开（菜单关闭时无外部监听）。
    fireEvent.pointerDown(more)
    fireEvent.click(more)
    expect(screen.getByRole('menu', { name: '主机操作' })).toBeTruthy()
    expect(document.querySelector('.ledger-more')).toBeTruthy()

    // 第二次：pointerdown 不再被 ContextMenu 当成外部点击关闭，click 由
    // toggleMoreMenu 关闭——不会出现“关闭后又重开”。
    fireEvent.pointerDown(more)
    fireEvent.click(more)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.querySelector('.ledger-more')).toBeNull()
    expect(document.activeElement).toBe(more)
  })

  it('其他外部 stopPropagation 按钮仍关闭菜单（window 捕获）且动作照常执行', () => {
    const onConnect = vi.fn()
    render(<Harness onConnect={onConnect} />)
    const row = screen.getByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '更多操作' }))
    expect(screen.getByRole('menu', { name: '主机操作' })).toBeTruthy()

    const connect = within(row).getByRole('button', { name: '连接' })
    fireEvent.pointerDown(connect)
    fireEvent.click(connect)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(onConnect).toHaveBeenCalledTimes(1)
  })

  it('已聚焦行 Shift+F10 / ContextMenu 打开行菜单，Esc 回焦行；空白区可聚焦并开空白菜单', () => {
    render(<Harness onConnect={vi.fn()} onNewBookmark={vi.fn()} />)
    const row = screen.getByTestId('ledger-b2')
    expect(row.tabIndex).toBe(-1)
    // 首行是 Tab 停靠；ArrowDown 把选中与焦点移到第二行（既有行为）。
    const first = screen.getByTestId('ledger-b1')
    expect(first.tabIndex).toBe(0)
    first.focus()
    // 无选中时首次 ArrowDown 选中首行；再次 ArrowDown 才到第二行。
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(row)
    expect(row.tabIndex).toBe(0)

    // 真实焦点路径：行自身聚焦 + Shift+F10。
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true })
    const menu = screen.getByRole('menu', { name: '主机操作' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '连接',
      '编辑',
      '收藏',
      '删除',
    ])
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '连接' }))
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(document.activeElement).toBe(row)

    // ContextMenu 键等价。
    fireEvent.keyDown(row, { key: 'ContextMenu' })
    expect(screen.getByRole('menu', { name: '主机操作' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })

    // 空白滚动区：明确 Tab 停靠 + 快捷键开空白菜单，关闭回焦容器。
    const scroll = document.querySelector('.ledger-scroll') as HTMLElement
    expect(scroll.tabIndex).toBe(0)
    scroll.focus()
    fireEvent.keyDown(scroll, { key: 'F10', shiftKey: true })
    expect(screen.getByRole('menu', { name: '主机列表操作' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(scroll)

    scroll.focus()
    fireEvent.keyDown(scroll, { key: 'ContextMenu' })
    expect(screen.getByRole('menu', { name: '主机列表操作' })).toBeTruthy()
  })
})

describe('H1-R4-2 复审：行内按钮不冒泡行级手势', () => {
  it('行内按钮右键阻止默认且不打开行菜单；行与单元格仍保持行行为', () => {
    const onConnect = vi.fn()
    render(<Harness onConnect={onConnect} />)
    const row = screen.getByTestId('ledger-b1')
    const inlineButtons = [
      within(row).getByRole('button', { name: '连接' }),
      within(row).getByRole('button', { name: '编辑' }),
      within(row).getByRole('button', { name: '收藏' }),
      within(row).getByRole('button', { name: '更多操作' }),
      within(row).getByRole('button', { name: '复制地址' }),
    ]

    // 行内按钮右键：preventDefault（fireEvent 返回 false）阻止 WebView2
    // 原生菜单，同时不开整行菜单、也不冒泡到滚动区开空白菜单。
    for (const button of inlineButtons) {
      expect(fireEvent.contextMenu(button)).toBe(false)
      expect(screen.queryByRole('menu')).toBeNull()
    }

    // 双击：仅断言不触发行级 onConnect；按钮自身双击语义（真实浏览器的
    // 两次 click）不在本用例范围，按钮自身动作由各自 click 用例覆盖。
    for (const button of inlineButtons) fireEvent.doubleClick(button)
    expect(onConnect).not.toHaveBeenCalled()

    // 行本身行为保持：右键打开行菜单（openRowMenu 内部同样 preventDefault，
    // 应用内菜单替代原生菜单，故 dispatch 亦返回 false；与按钮的区别是
    // 行菜单实际打开），双击接通。
    expect(fireEvent.contextMenu(row)).toBe(false)
    const menu = screen.getByRole('menu', { name: '主机操作' })
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(4)
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.doubleClick(row)
    expect(onConnect).toHaveBeenCalledTimes(1)

    // 单元格（非按钮/复选框）仍属于行手势范围：右键/双击照常（守卫只排除行内控件，
    // 不退回 e.target===e.currentTarget 导致单元格失效）。
    const nameCell = row.querySelectorAll('td')[1] as HTMLElement
    expect(fireEvent.contextMenu(nameCell)).toBe(false)
    expect(screen.getByRole('menu', { name: '主机操作' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    fireEvent.doubleClick(nameCell)
    expect(onConnect).toHaveBeenCalledTimes(2)
  })

  it('行内“连接”按钮 Enter/Space 各单次接通；Space 在行内按钮不触发行级动作', () => {
    const onConnect = vi.fn()
    const onEdit = vi.fn()
    render(<Harness onConnect={onConnect} onEdit={onEdit} />)
    const row = screen.getByTestId('ledger-b1')
    const connectButton = within(row).getByRole('button', { name: '连接' })

    // jsdom 不合成按钮原生激活：keydown 未被取消（返回 true）后补发浏览器
    // 原生派生的 click；整条链路只允许一次 onConnect（行级 Enter 不重复）。
    expect(fireEvent.keyDown(connectButton, { key: 'Enter' })).toBe(true)
    expect(onConnect).not.toHaveBeenCalled()
    fireEvent.click(connectButton)
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onConnect.mock.calls[0][0].id).toBe('b1')

    expect(fireEvent.keyDown(connectButton, { key: ' ' })).toBe(true)
    expect(onConnect).toHaveBeenCalledTimes(1)
    fireEvent.click(connectButton)
    expect(onConnect).toHaveBeenCalledTimes(2)

    // Space 落在编辑/星标/更多/复制上：只断言不触发行级动作（不接通、
    // 不选中行）；按钮自身菜单/双击等语义不在本用例范围。keydown 未被
    // 行级处理器取消（返回 true），保留按钮原生激活。
    for (const name of ['编辑', '收藏', '更多操作', '复制地址']) {
      const button = within(row).getByRole('button', { name })
      expect(fireEvent.keyDown(button, { key: ' ' })).toBe(true)
    }
    expect(onConnect).toHaveBeenCalledTimes(2)
    expect(document.querySelector('.ledger-table tbody tr.selected')).toBeNull()

    // 补证一次按钮原生 click 派生：编辑按钮动作仍可达，且不选中行。
    const editButton = within(row).getByRole('button', { name: '编辑' })
    fireEvent.click(editButton)
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.ledger-table tbody tr.selected')).toBeNull()
  })
})

describe('Track B B2.1/B2.2/B2.3：最近连接、多选批量接通与实测延迟徽标', () => {
  it('B2.1 最近连接视图：仅显有记录主机、降序锁定、chip/空态/Esc 清除链，离开后恢复手动排序切换', () => {
    const onClearGroupFilter = vi.fn()
    const recentBookmarks: Bookmark[] = [
      { ...BOOKMARKS[0], id: 'r1', name: 'beta', last_connected_at: 1_700_000_100 },
      { ...BOOKMARKS[1], id: 'r2', name: 'alpha', last_connected_at: 1_700_000_300 },
      { ...BOOKMARKS[2], id: 'r3', name: 'never', last_connected_at: null },
      { ...BOOKMARKS[0], id: 'r4', name: 'aardvark', last_connected_at: 1_700_000_300 },
    ]
    const view = render(
      <LedgerTable
        bookmarks={recentBookmarks}
        groups={GROUPS}
        authLabels={new Map()}
        selectedId={null}
        statusByBookmark={new Map()}
        recentOnly
        groupFilterName="最近"
        onClearGroupFilter={onClearGroupFilter}
        onSelect={vi.fn()}
        onConnect={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    )

    // 仅展示有连接记录的主机，且按 last_connected_at 降序（同秒按名称 tie-break）。
    expect(screen.getByTestId('ledger-group-chip').textContent).toContain('当前组：最近')
    const rowIds = Array.from(document.querySelectorAll<HTMLElement>('.ledger-table tbody tr')).map(
      (r) => r.dataset.testid,
    )
    expect(rowIds).toEqual(['ledger-r4', 'ledger-r2', 'ledger-r1'])
    expect(screen.queryByTestId('ledger-r3')).toBeNull()

    // 「最近」视图锁定排序按钮与表头 aria-sort="descending"。
    const sortBtn = screen.getByTestId('ledger-recent-sort-btn') as HTMLButtonElement
    expect(sortBtn.disabled).toBe(true)
    expect(sortBtn.getAttribute('aria-pressed')).toBe('true')
    const thSortBtn = screen.getByTestId('ledger-th-last-sort') as HTMLButtonElement
    expect(thSortBtn.disabled).toBe(true)
    expect(thSortBtn.closest('th')!.getAttribute('aria-sort')).toBe('descending')

    // Esc 解除最近连接过滤。
    const input = screen.getByLabelText('键入以筛选（名称/主机）· Esc 清除')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClearGroupFilter).toHaveBeenCalledTimes(1)

    // 离开「最近」视图后恢复手动排序切换（默认目录顺序 ↔ 最近优先，无记录沉底）。
    view.rerender(
      <LedgerTable
        bookmarks={recentBookmarks}
        groups={GROUPS}
        authLabels={new Map()}
        selectedId={null}
        statusByBookmark={new Map()}
        recentOnly={false}
        onClearGroupFilter={onClearGroupFilter}
        onSelect={vi.fn()}
        onConnect={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    expect(sortBtn.disabled).toBe(false)
    expect(sortBtn.getAttribute('aria-pressed')).toBe('false')
    expect(thSortBtn.closest('th')!.getAttribute('aria-sort')).toBe('none')
    expect(
      Array.from(document.querySelectorAll<HTMLElement>('.ledger-table tbody tr')).map(
        (r) => r.dataset.testid,
      ),
    ).toEqual(['ledger-r1', 'ledger-r2', 'ledger-r3', 'ledger-r4'])

    fireEvent.click(sortBtn)
    expect(sortBtn.getAttribute('aria-pressed')).toBe('true')
    expect(thSortBtn.closest('th')!.getAttribute('aria-sort')).toBe('descending')
    expect(
      Array.from(document.querySelectorAll<HTMLElement>('.ledger-table tbody tr')).map(
        (r) => r.dataset.testid,
      ),
    ).toEqual(['ledger-r4', 'ledger-r2', 'ledger-r1', 'ledger-r3'])

    // 无最近记录时的空态文案与清除筛选按钮。
    cleanup()
    const onClear2 = vi.fn()
    render(
      <LedgerTable
        bookmarks={[{ ...BOOKMARKS[1], last_connected_at: null }]}
        groups={GROUPS}
        authLabels={new Map()}
        selectedId={null}
        statusByBookmark={new Map()}
        recentOnly
        groupFilterName="最近"
        onClearGroupFilter={onClear2}
        onSelect={vi.fn()}
        onConnect={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    expect(screen.getByText('暂无最近连接的主机')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }))
    expect(onClear2).toHaveBeenCalledTimes(1)
  })

  it('B2.2 多选、全选 indeterminate、Space/Ctrl+Click/Shift+Click 与复选框双击/右键守卫（C-3）', () => {
    const onConnect = vi.fn()
    const onBatchConnect = vi.fn((_targets: Bookmark[]) => true)
    render(
      <LedgerTable
        bookmarks={BOOKMARKS}
        groups={GROUPS}
        authLabels={new Map()}
        selectedId="b1"
        statusByBookmark={new Map()}
        onSelect={vi.fn()}
        onConnect={onConnect}
        onBatchConnect={onBatchConnect}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    )

    const selectAll = screen.getByTestId('ledger-select-all') as HTMLInputElement
    const check1 = screen.getByTestId('ledger-check-b1') as HTMLInputElement
    const check2 = screen.getByTestId('ledger-check-b2') as HTMLInputElement
    const check3 = screen.getByTestId('ledger-check-b3') as HTMLInputElement

    // 快速双击复选框不误触发 onConnect（C-3）；复选框右键 preventDefault 不开行菜单。
    fireEvent.doubleClick(check1)
    expect(onConnect).not.toHaveBeenCalled()
    expect(fireEvent.contextMenu(check1)).toBe(false)
    expect(screen.queryByRole('menu')).toBeNull()

    // 勾选单行 → 全选框进入 indeterminate，批量操作栏出现。
    fireEvent.click(check1)
    expect(check1.checked).toBe(true)
    expect(selectAll.checked).toBe(false)
    expect(selectAll.indeterminate).toBe(true)
    expect(screen.getByTestId('ledger-batch-bar').textContent).toContain('已选 1 台主机')

    // Shift+Click 第 3 行 → 连续范围勾选 b1..b3，全选框 checked=true 且 indeterminate=false。
    fireEvent.click(check3, { shiftKey: true })
    expect(check1.checked).toBe(true)
    expect(check2.checked).toBe(true)
    expect(check3.checked).toBe(true)
    expect(selectAll.checked).toBe(true)
    expect(selectAll.indeterminate).toBe(false)

    // Ctrl+Click 第 2 行取消勾选 b2；Space 在聚焦行 b1 上切换取消勾选 b1。
    fireEvent.click(screen.getByTestId('ledger-b2'), { ctrlKey: true })
    expect(check2.checked).toBe(false)
    const row1 = screen.getByTestId('ledger-b1')
    row1.focus()
    fireEvent.keyDown(row1, { key: ' ' })
    expect(check1.checked).toBe(false)

    // 行内 Enter 仍只连聚焦单行（不触发批量接通）。
    fireEvent.keyDown(row1, { key: 'Enter' })
    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onBatchConnect).not.toHaveBeenCalled()

    // 点击批量接通按钮提交当前勾选的可见行并清空选区。
    fireEvent.click(screen.getByTestId('ledger-batch-connect'))
    expect(onBatchConnect).toHaveBeenCalledTimes(1)
    const batchArg = onBatchConnect.mock.calls[0]?.[0] ?? []
    expect(batchArg.map((b: Bookmark) => b.id)).toEqual(['b3'])
    expect(screen.queryByTestId('ledger-batch-bar')).toBeNull()
  })

  it('B2.2 「所见即所连」自动裁剪、Esc 分层清除与 >10 台上限拦截', () => {
    const onClearGroupFilter = vi.fn()
    const twelveBookmarks: Bookmark[] = Array.from({ length: 12 }, (_, idx) => ({
      ...BOOKMARKS[0],
      id: `m-${idx + 1}`,
      name: idx < 2 ? `alpha-${idx + 1}` : `node-${idx + 1}`,
      group_id: idx < 6 ? 'g1' : null,
      host: `10.0.0.${idx + 1}`,
    }))
    render(
      <LedgerTable
        bookmarks={twelveBookmarks}
        groups={GROUPS}
        authLabels={new Map()}
        selectedId={null}
        statusByBookmark={new Map()}
        groupFilterIds={new Set(['g1'])}
        groupFilterName="生产机"
        onClearGroupFilter={onClearGroupFilter}
        onSelect={vi.fn()}
        onConnect={vi.fn()}
        onBatchConnect={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    )

    // 勾选可见 6 台中的第 1、3 台，筛选 "alpha" 后 node-3 被隐藏并自动裁剪。
    fireEvent.click(screen.getByTestId('ledger-check-m-1'))
    fireEvent.click(screen.getByTestId('ledger-check-m-3'))
    expect(screen.getByTestId('ledger-batch-bar').textContent).toContain('已选 2 台主机')

    const input = screen.getByLabelText('键入以筛选（名称/主机）· Esc 清除') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'alpha' } })
    expect(screen.getByTestId('ledger-batch-bar').textContent).toContain('已选 1 台主机')

    // 清空筛选词后，被裁剪掉的 m-3 不会复活。
    fireEvent.change(input, { target: { value: '' } })
    expect((screen.getByTestId('ledger-check-m-1') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByTestId('ledger-check-m-3') as HTMLInputElement).checked).toBe(false)

    // Esc 分层清除（无筛选文本 + 有勾选 → 优先清勾选，保留分组过滤）。
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByTestId('ledger-batch-bar')).toBeNull()
    expect(onClearGroupFilter).not.toHaveBeenCalled()
    // 再次 Esc（无文本无勾选 → 解除分组过滤）。
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClearGroupFilter).toHaveBeenCalledTimes(1)

    // >10 台拦截：全选 12 台后禁用批量接通并显示 role="alert"。
    cleanup()
    render(
      <LedgerTable
        bookmarks={twelveBookmarks}
        groups={GROUPS}
        authLabels={new Map()}
        selectedId={null}
        statusByBookmark={new Map()}
        onSelect={vi.fn()}
        onConnect={vi.fn()}
        onBatchConnect={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('ledger-select-all'))
    const alert = screen.getByTestId('ledger-batch-limit-alert')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toContain('10')
    expect((screen.getByTestId('ledger-batch-connect') as HTMLButtonElement).disabled).toBe(true)
  })

  it('B2.3 延迟徽标：仅在有实测样本时渲染三档徽标（.latency-warn 带指示点结构）', () => {
    useLatencyStore.getState().recordLatency('b1', 28, 'connect')
    useLatencyStore.getState().recordLatency('b2', 165, 'test')
    useLatencyStore.getState().recordLatency('b3', 420, 'connect')

    render(<Harness onConnect={vi.fn()} />)

    const good = screen.getByTestId('latency-b1')
    expect(good.className).toContain('latency-good')
    expect(good.textContent).toBe('28ms')
    expect(good.querySelector('.latency-dot')).toBeNull()

    const warn = screen.getByTestId('latency-b2')
    expect(warn.className).toContain('latency-warn')
    expect(warn.textContent).toBe('165ms')
    expect(warn.querySelector('.latency-dot')).toBeTruthy()

    const slow = screen.getByTestId('latency-b3')
    expect(slow.className).toContain('latency-slow')
    expect(slow.textContent).toBe('420ms')

    // 清除后不占位。
    act(() => {
      useLatencyStore.getState().clearBookmark('b1')
    })
    expect(screen.queryByTestId('latency-b1')).toBeNull()
  })
})
