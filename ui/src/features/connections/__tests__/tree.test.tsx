//! 书签树测试（Round 2/4 重设计后）：
//! - 分组嵌套渲染、右键菜单（新建/编辑/删除）、底部动作行、附录区；
//! - Round 2：depth 缩进作用到行内容起点（行内联 padding-left）、1px 层级
//!   辅助线元素、分组折叠、单行行布局（图标 Server/Folder + 编号 + 名称
//!   ellipsis + title + 主机右次要区）、删除经 ConfirmDialog；
//! - Round 4：分组行铅笔编辑入口 + 右键菜单编辑分组 + 上下文分组高亮；
//! - Round 4 续：点击分组行上抛 onGroupActivate（App 侧 toggle 过滤）。
//! 全部文案走 i18n key。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import BookmarkTree from '../BookmarkTree'
import { reparentChildrenOnDelete, type Bookmark, type Group } from '../store'
import { groupFilterForBookmark } from '../workspace-prefs'
import '../../../i18n'

const GROUPS: Group[] = [
  { id: 'g1', name: '生产机', parent_id: null },
  { id: 'g2', name: '华东', parent_id: 'g1' },
  { id: 'g3', name: '备份机', parent_id: null },
]

const BOOKMARKS: Bookmark[] = [
  { id: 'b1', name: 'web-01', group_id: 'g1', host: '10.0.0.1', port: 22, username: 'ops', credential_id: null, color: null, favorite: false, last_connected_at: null },
  { id: 'b2', name: 'web-02', group_id: 'g2', host: '10.0.1.2', port: 2200, username: 'ops', credential_id: null, color: null, favorite: true, last_connected_at: null },
  { id: 'b3', name: 'standalone', group_id: null, host: '10.9.9.9', port: 22, username: 'root', credential_id: null, color: null, favorite: false, last_connected_at: null },
]

function renderTree(props: Partial<Parameters<typeof BookmarkTree>[0]> = {}) {
  return render(
    <BookmarkTree
      width={200}
      groups={GROUPS}
      bookmarks={BOOKMARKS}
      selectedId={null}
      contextGroupId={null}
      onGroupActivate={vi.fn()}
      onAllActivate={vi.fn()}
      onFavoritesActivate={vi.fn()}
      onUngroupedActivate={vi.fn()}
      collapsedIds={new Set<string>()}
      onToggleCollapse={vi.fn()}
      onSelectBookmark={vi.fn()}
      onConnectBookmark={vi.fn()}
      onOpenLocal={vi.fn()}
      onOpenCredentials={vi.fn()}
      onOpenKnownHosts={vi.fn()}
      onNewBookmark={vi.fn()}
      onNewGroup={vi.fn()}
      onEditGroup={vi.fn()}
      onEditBookmark={vi.fn()}
      onDeleteBookmark={vi.fn()}
      onDeleteGroup={vi.fn()}
      {...props}
    />,
  )
}

afterEach(() => {
  cleanup()
})

describe('BookmarkTree 编号目录', () => {
  it('分组嵌套渲染：子分组与书签位于父分组容器内；未分组书签在根层', () => {
    renderTree()

    const g1 = screen.getByTestId('group-g1')
    const g2 = screen.getByTestId('group-g2')
    const b1 = screen.getByTestId('bookmark-b1')
    const b2 = screen.getByTestId('bookmark-b2')
    const b3 = screen.getByTestId('bookmark-b3')
    const root = screen.getByTestId('tree-root')

    // 嵌套关系：g2（华东）在 g1（生产机）内，b2 在 g2 内，b1 在 g1 内。
    expect(g1.contains(g2)).toBe(true)
    expect(g2.contains(b2)).toBe(true)
    expect(g1.contains(b1)).toBe(true)
    // 未分组书签直接在根层。
    expect(root.contains(b3)).toBe(true)
    expect(g1.contains(b3)).toBe(false)
  })

  it('Round 2：depth 每级 16px 作用到行内容起点（行内联 padding-left，分组与书签同规则）', () => {
    renderTree()
    // 根层分组（depth 0）→ 子分组（depth 1）→ 子分组书签（depth 2）。
    const g1Row = screen.getByTestId('group-g1').querySelector('.tree-row') as HTMLElement
    const g2Row = screen.getByTestId('group-g2').querySelector('.tree-row') as HTMLElement
    const b1 = screen.getByTestId('bookmark-b1')
    const b2 = screen.getByTestId('bookmark-b2')
    const b3 = screen.getByTestId('bookmark-b3')
    expect(g1Row.style.paddingLeft).toBe('10px')
    expect(g2Row.style.paddingLeft).toBe('26px') // 10 + 1×16
    expect(b1.style.paddingLeft).toBe('26px') // g1 子级：10 + 1×16
    expect(b2.style.paddingLeft).toBe('42px') // g2 子级：10 + 2×16
    // b3 在「未分组」虚拟分组内（Round 5 续：顶层不散落主机行），depth 1。
    expect(b3.style.paddingLeft).toBe('26px')
  })

  it('Round 2：展开的父组下方渲染 1px 层级辅助线元素（tree-guide，绝对定位）', () => {
    renderTree()
    // g1（含 g2 与 b1）与 g2（含 b2）各有一条辅助线；位置 = 子级内容起点 -3px。
    const g1Guide = screen.getByTestId('group-g1').querySelector(':scope > .tree-children > .tree-guide') as HTMLElement
    expect(g1Guide).toBeTruthy()
    expect(g1Guide.style.left).toBe('23px') // 10 + 1×16 - 3
    const g2Guide = screen.getByTestId('group-g2').querySelector(':scope > .tree-children > .tree-guide') as HTMLElement
    expect(g2Guide).toBeTruthy()
    expect(g2Guide.style.left).toBe('39px') // 10 + 2×16 - 3
  })

  it('Round 4：分组行铅笔编辑入口与右键"编辑分组"；点击回传该分组', () => {
    const onEditGroup = vi.fn()
    renderTree({ onEditGroup })

    // 行内铅笔（悬停操作区，jsdom 无 CSS 但按钮存在；g2 嵌套在 g1 子树内，
    // 以 :scope > .tree-row 收窄到本组行）。
    const g1Row = screen.getByTestId('group-g1').querySelector(':scope > .tree-row') as HTMLElement
    const g1RowBtn = within(g1Row).getByRole('button', { name: '编辑分组' })
    fireEvent.click(g1RowBtn)
    expect(onEditGroup).toHaveBeenCalledTimes(1)
    expect(onEditGroup.mock.calls[0][0].id).toBe('g1')

    // 右键菜单含编辑分组项。
    fireEvent.contextMenu(screen.getByTestId('group-g2').querySelector('.tree-row')!)
    const menu = document.querySelector('.ctx-menu') as HTMLElement
    fireEvent.click(within(menu).getByText('编辑分组'))
    expect(onEditGroup).toHaveBeenCalledTimes(2)
    expect(onEditGroup.mock.calls[1][0].id).toBe('g2')
  })

  it('Round 4 续：点击分组行上抛 onGroupActivate（App 侧 toggle 过滤）；上下文分组高亮', () => {
    const onGroupActivate = vi.fn()
    renderTree({ onGroupActivate, contextGroupId: 'g1' })

    fireEvent.click(screen.getByTestId('group-g1').querySelector('.tree-row')!)
    expect(onGroupActivate).toHaveBeenCalledTimes(1)
    expect(onGroupActivate.mock.calls[0][0].id).toBe('g1')
    // 上下文分组高亮（类承载）。
    expect(screen.getByTestId('group-g1').querySelector('.tree-row')!.className).toContain('context')
    expect(screen.getByTestId('group-g2').querySelector('.tree-row')!.className).not.toContain('context')
  })

  it('右键分组：菜单含新建主机/新建分组/编辑分组/删除分组；点击新建主机回传该分组 id', () => {
    const onNewBookmark = vi.fn()
    renderTree({ onNewBookmark })

    fireEvent.contextMenu(screen.getByTestId('group-g1').querySelector('.tree-row')!)
    const menu = document.querySelector('.ctx-menu') as HTMLElement
    expect(within(menu).getByText('新建主机')).toBeTruthy()
    expect(within(menu).getByText('新建分组')).toBeTruthy()
    expect(within(menu).getByText('编辑分组')).toBeTruthy()
    expect(within(menu).getByText('删除分组')).toBeTruthy()

    fireEvent.click(within(menu).getByText('新建主机'))
    expect(onNewBookmark).toHaveBeenCalledWith('g1')
    // 菜单随动作关闭。
    expect(document.querySelector('.ctx-menu')).toBeNull()
  })

  it('右键书签：菜单含编辑/删除；删除经确认对话框——确认回传该书签', () => {
    const onDeleteBookmark = vi.fn()
    renderTree({ onDeleteBookmark })

    fireEvent.contextMenu(screen.getByTestId('bookmark-b1'))
    const menu = document.querySelector('.ctx-menu') as HTMLElement
    expect(within(menu).getByText('编辑')).toBeTruthy()
    expect(within(menu).getByText('删除')).toBeTruthy()

    fireEvent.click(within(menu).getByText('删除'))
    // ConfirmDialog 出现（标题 + 含主机名的正文），确认前不回传。
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('删除主机「web-01」？')).toBeTruthy()
    expect(onDeleteBookmark).not.toHaveBeenCalled()

    // 确认 → 回传原书签（回调语义与原 window.confirm true 分支一致）。
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    expect(onDeleteBookmark).toHaveBeenCalledTimes(1)
    expect(onDeleteBookmark.mock.calls[0][0].id).toBe('b1')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('删除确认对话框取消：不回传删除回调（polish #3 破坏性动作默认安全侧）', () => {
    const onDeleteBookmark = vi.fn()
    renderTree({ onDeleteBookmark })

    fireEvent.contextMenu(screen.getByTestId('bookmark-b1'))
    fireEvent.click(within(document.querySelector('.ctx-menu') as HTMLElement).getByText('删除'))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }))
    expect(onDeleteBookmark).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('Round 5 方案 A 纯名称行（去编号裁定）+ 行盒保障：图标+名称(title=名称 · 主机:端口)+状态点；36px 行高与 1.4 行盒由 CSS 承载', () => {
    renderTree()
    const row = screen.getByTestId('bookmark-b1')
    // 纯名称行：无主机地址段、无编号段（编号系统整体移除）。
    const name = row.querySelector('.tree-name')!
    expect(name.textContent).toBe('web-01')
    expect(name.getAttribute('title')).toBe('web-01 · 10.0.0.1:22')
    expect(row.querySelector('.tree-host')).toBeNull()
    expect(row.querySelector('.tree-number')).toBeNull()
    // 未校验状态不渲染状态点（Round 5 裁定：灰色占位方块去除）。
    expect(row.querySelector('.ledger-status-dot')).toBeNull()
    // Server 图标（复审：与 Chevron/Folder 区分）。
    expect(row.querySelector('.tree-icon')!.getAttribute('class')).toContain('lucide-server')
    // 分组行：折叠钮（aria-expanded）+ Folder 图标。
    const groupRow = screen.getByTestId('group-g1').querySelector('.tree-row') as HTMLElement
    const chevron = groupRow.querySelector('.tree-chevron') as HTMLElement
    expect(chevron.getAttribute('aria-expanded')).toBe('true')
    expect(groupRow.querySelector('.tree-icon')!.getAttribute('class')).toContain('lucide-folder')
    // 36px 行高 + 1.4 行盒（components.css 内容断言，jsdom 不解析 CSS；
    // 1.4 覆盖 CJK descender——用户实测"文字下端被截"修复）。
    const css = readFileSync(join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'), 'utf-8')
    expect(css).toMatch(/\.tree-row\s*\{[^}]*height:\s*36px/)
    expect(css).toMatch(/\.tree-row\s*\{[^}]*font:\s*13px\/1\.4/)
    expect(css).not.toMatch(/\.tree-number\s*\{/)
  })

  it('Round 2/4 分组折叠：ChevronRight 切换（上抛 onToggleCollapse），折叠后子级不渲染，展开恢复', () => {
    const onToggleCollapse = vi.fn()
    renderTree({ onToggleCollapse })
    const branch = screen.getByTestId('group-g1')
    const chevron = branch.querySelector('.tree-chevron')!

    fireEvent.click(chevron)
    expect(onToggleCollapse).toHaveBeenCalledWith('g1')

    // 折叠语义由 App 侧 collapsedIds 承载：传入折叠集合后子级不渲染。
    cleanup()
    renderTree({ onToggleCollapse, collapsedIds: new Set(['g1']) })
    expect(screen.queryByTestId('group-g2')).toBeNull()
    expect(screen.queryByTestId('bookmark-b1')).toBeNull()
    expect(screen.getByTestId('group-g1')).toBeTruthy()

    // 展开恢复（未折叠集合）。
    cleanup()
    renderTree({ onToggleCollapse, collapsedIds: new Set() })
    expect(screen.getByTestId('group-g2')).toBeTruthy()
    expect(screen.getByTestId('bookmark-b1')).toBeTruthy()
  })

  it('选中态：选中行渲染（树内选中样式由 CSS 类承载），点击书签回传 onSelectBookmark', () => {
    const onSelectBookmark = vi.fn()
    renderTree({ selectedId: 'b2', onSelectBookmark })

    const row = screen.getByTestId('bookmark-b2')
    expect(row.className).toContain('selected')
    // 选中竖条定位到层级缩进起点（depth 2 → 10 + 2*16 = 42px）。
    expect(row.style.getPropertyValue('--row-indent')).toBe('42px')

    fireEvent.click(row)
    expect(onSelectBookmark).toHaveBeenCalledTimes(1)
    expect(onSelectBookmark.mock.calls[0][0].id).toBe('b2')
  })

  it('底部动作行：新建主机（默认归入上下文分组）/新建分组常驻；附录区含本机与凭证库入口', () => {
    const onNewBookmark = vi.fn()
    const onNewGroup = vi.fn()
    const onOpenLocal = vi.fn()
    const onOpenCredentials = vi.fn()
    renderTree({ onNewBookmark, onNewGroup, onOpenLocal, onOpenCredentials, contextGroupId: 'g2' })

    const footer = document.querySelector('.tree-footer') as HTMLElement
    fireEvent.click(within(footer).getByRole('button', { name: '新建主机' }))
    expect(onNewBookmark).toHaveBeenCalledWith('g2') // 上下文分组（Round 4-5）

    cleanup()
    renderTree({ onNewBookmark, onNewGroup, onOpenLocal, onOpenCredentials, contextGroupId: null })
    const footer2 = document.querySelector('.tree-footer') as HTMLElement
    fireEvent.click(within(footer2).getByRole('button', { name: '新建主机' }))
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)

    fireEvent.click(screen.getByText('本机'))
    expect(onOpenLocal).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('凭证库'))
    expect(onOpenCredentials).toHaveBeenCalledTimes(1)
  })

  it('全部文案走 i18n：不渲染原始 key', () => {
    renderTree()
    expect(document.body.textContent).not.toContain('tree.')
  })

  it('Round 5 方案 A：长主机地址由 title 承载（行内纯名称，地址不占树行）', () => {
    const long: Bookmark[] = [
      { id: 'bl', name: 'web-01', group_id: null, host: '2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff', port: 22022, username: 'ops', credential_id: null, color: null, favorite: false, last_connected_at: null },
    ]
    render(
      <BookmarkTree
        width={200}
        groups={[]}
        bookmarks={long}
        selectedId={null}
        contextGroupId={null}
        onGroupActivate={vi.fn()}
        onAllActivate={vi.fn()}
        onFavoritesActivate={vi.fn()}
        onUngroupedActivate={vi.fn()}
        collapsedIds={new Set<string>()}
        onToggleCollapse={vi.fn()}
        onSelectBookmark={vi.fn()}
        onConnectBookmark={vi.fn()}
        onOpenLocal={vi.fn()}
        onOpenCredentials={vi.fn()}
        onOpenKnownHosts={vi.fn()}
        onNewBookmark={vi.fn()}
        onNewGroup={vi.fn()}
        onEditGroup={vi.fn()}
        onEditBookmark={vi.fn()}
        onDeleteBookmark={vi.fn()}
        onDeleteGroup={vi.fn()}
      />,
    )
    const row = screen.getByTestId('bookmark-bl')
    expect(row.querySelector('.tree-host')).toBeNull()
    expect(row.querySelector('.tree-name')!.getAttribute('title')).toBe(
      'web-01 · 2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff:22022',
    )
  })

  it('评审修复 #1：删除含子分组的分组——子分组升级为根分组，其书签保持渲染可达', () => {
    // 组 A（根）含子组 B，B 含书签 bB：core 只置空 A 组内书签的 group_id、
    // 不处理 B 的 parent_id——删除前必须把 B 升级为根分组（App.removeGroup
    // 与本测试共用真实的 reparentChildrenOnDelete）。
    const initialGroups: Group[] = [
      { id: 'gA', name: '生产机', parent_id: null },
      { id: 'gB', name: '华东', parent_id: 'gA' },
    ]
    const initialBookmarks: Bookmark[] = [
      { id: 'bB', name: 'web-02', group_id: 'gB', host: '10.0.1.2', port: 2200, username: 'ops', credential_id: null, color: null, favorite: false, last_connected_at: null },
    ]

    // 内存版 App.removeGroup：升级回写（upsert 等价）→ 删除组 → 组内书签置空（core 语义）。
    function Harness() {
      const [groups, setGroups] = useState(initialGroups)
      const [bookmarks, setBookmarks] = useState(initialBookmarks)
      const onDeleteGroup = (group: Group): void => {
        const promoted = reparentChildrenOnDelete(groups, group.id)
        setGroups((prev) =>
          prev
            .map((g) => promoted.find((p) => p.id === g.id) ?? g)
            .filter((g) => g.id !== group.id),
        )
        setBookmarks((prev) =>
          prev.map((b) => (b.group_id === group.id ? { ...b, group_id: null } : b)),
        )
      }
      return (
        <BookmarkTree
          width={200}
          groups={groups}
          bookmarks={bookmarks}
          selectedId={null}
          contextGroupId={null}
          onGroupActivate={vi.fn()}
          onAllActivate={vi.fn()}
          onFavoritesActivate={vi.fn()}
          onUngroupedActivate={vi.fn()}
          collapsedIds={new Set<string>()}
          onToggleCollapse={vi.fn()}
          onSelectBookmark={vi.fn()}
          onConnectBookmark={vi.fn()}
          onOpenLocal={vi.fn()}
          onOpenCredentials={vi.fn()}
        onOpenKnownHosts={vi.fn()}
          onNewBookmark={vi.fn()}
          onNewGroup={vi.fn()}
          onEditGroup={vi.fn()}
          onEditBookmark={vi.fn()}
          onDeleteBookmark={vi.fn()}
          onDeleteGroup={onDeleteGroup}
        />
      )
    }

    render(<Harness />)

    // 右键组 A → 删除分组 → 确认对话框确认（polish #3）。
    fireEvent.contextMenu(screen.getByTestId('group-gA').querySelector('.tree-row')!)
    fireEvent.click(within(document.querySelector('.ctx-menu') as HTMLElement).getByText('删除分组'))
    const dialog = screen.getByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))

    // 子组 B 仍渲染（已是根分组），其书签 bB 仍在 B 内可达；A 消失。
    expect(screen.queryByTestId('group-gA')).toBeNull()
    const gB = screen.getByTestId('group-gB')
    const bB = screen.getByTestId('bookmark-bB')
    const root = screen.getByTestId('tree-root')
    expect(root.contains(gB)).toBe(true)
    expect(gB.contains(bB)).toBe(true)
  })
})

describe('Round 5：置顶节点 / 计数徽章 / 纯名称行 / 编号保障', () => {
  it('「全部」置顶节点：计数=主机总数，点击解除过滤；未过滤时选中态', () => {
    const onAllActivate = vi.fn()
    renderTree({ onAllActivate, contextGroupId: null })
    const all = screen.getByTestId('tree-all')
    expect(all.textContent).toContain('全部')
    expect(all.textContent).toContain('(3)') // 主机总数
    expect(all.className).toContain('context') // 未过滤=选中态
    fireEvent.click(all)
    expect(onAllActivate).toHaveBeenCalledTimes(1)
    // 过滤激活时非选中态。
    cleanup()
    renderTree({ onAllActivate, contextGroupId: 'g1' })
    expect(screen.getByTestId('tree-all').className).not.toContain('context')
  })

  it('「收藏」置顶虚拟组：计数=favorite 主机数，点击 toggle 过滤；激活态 accent 图标', () => {
    const onFavoritesActivate = vi.fn()
    renderTree({ onFavoritesActivate, contextGroupId: null })
    const fav = screen.getByTestId('tree-favorites')
    expect(fav.textContent).toContain('收藏')
    expect(fav.textContent).toContain('(1)') // b2 favorite
    fireEvent.click(fav)
    expect(onFavoritesActivate).toHaveBeenCalledTimes(1)
    cleanup()
    renderTree({ onFavoritesActivate, contextGroupId: '__favorites__' })
    expect(screen.getByTestId('tree-favorites').className).toContain('context')
    const icon = screen.getByTestId('tree-favorites').querySelector('.tree-icon') as HTMLElement
    expect(icon.getAttribute('style')).toContain('var(--accent)')
  })

  it('分组计数徽章：行尾缀 (n)=子树内主机数（含后代）；空分组显示 (0)（复审 R5-closing 5 统一规则）', () => {
    renderTree()
    const g1 = screen.getByTestId('group-g1')
    expect(g1.querySelector('.tree-count')!.textContent).toBe('(2)') // b1 + g2 的 b2
    const g2 = screen.getByTestId('group-g2')
    expect(g2.querySelector('.tree-count')!.textContent).toBe('(1)')
    // 空分组 (0)：可发现性优先。
    const g3 = screen.getByTestId('group-g3')
    expect(g3.querySelector('.tree-count')!.textContent).toBe('(0)')
  })

  it('Round 5 方案 A 纯名称行：无主机地址段；title=名称 · 主机:端口；未校验无状态点', () => {
    renderTree()
    const row = screen.getByTestId('bookmark-b1')
    expect(row.querySelector('.tree-host')).toBeNull() // 地址段移除
    expect(row.querySelector('.tree-name')!.getAttribute('title')).toBe('web-01 · 10.0.0.1:22')
    // 未校验状态不渲染状态点（Round 5 裁定：灰色占位方块去除）。
    expect(row.querySelector('.ledger-status-dot')).toBeNull()
  })

  it('去编号裁定：深嵌套（4 级）行渲染无编号段，缩进照常（名称才是信息主体）', () => {
    const deepGroups: Group[] = [
      { id: 'd1', name: 'L1', parent_id: null },
      { id: 'd2', name: 'L2', parent_id: 'd1' },
      { id: 'd3', name: 'L3', parent_id: 'd2' },
      { id: 'd4', name: 'L4', parent_id: 'd3' },
    ]
    const deepBookmarks: Bookmark[] = [
      { id: 'bh', name: 'deep-host-with-a-very-long-name-that-must-ellipsis', group_id: 'd4', host: '10.9.9.9', port: 22, username: 'ops', credential_id: null, color: null, favorite: false, last_connected_at: null },
    ]
    render(
      <BookmarkTree
        width={200}
        groups={deepGroups}
        bookmarks={deepBookmarks}
        selectedId={null}
        contextGroupId={null}
        onGroupActivate={vi.fn()}
        onAllActivate={vi.fn()}
        onFavoritesActivate={vi.fn()}
        onUngroupedActivate={vi.fn()}
        collapsedIds={new Set<string>()}
        onToggleCollapse={vi.fn()}
        onSelectBookmark={vi.fn()}
        onConnectBookmark={vi.fn()}
        onOpenLocal={vi.fn()}
        onOpenCredentials={vi.fn()}
        onOpenKnownHosts={vi.fn()}
        onNewBookmark={vi.fn()}
        onNewGroup={vi.fn()}
        onEditGroup={vi.fn()}
        onEditBookmark={vi.fn()}
        onDeleteBookmark={vi.fn()}
        onDeleteGroup={vi.fn()}
      />,
    )
    const hostRow = screen.getByTestId('bookmark-bh')
    // 编号段整体移除（决策人裁定：编号即身份概念否决）。
    expect(hostRow.querySelector('.tree-number')).toBeNull()
    // 深层级行完整渲染：缩进 10+4×16=74px，图标/名称/状态点俱在。
    expect(hostRow.style.paddingLeft).toBe('74px')
    expect(hostRow.querySelector('.tree-icon')).toBeTruthy()
    expect(hostRow.querySelector('.tree-name')!.textContent).toContain('deep-host')
    // 未校验状态不渲染状态点（Round 5 裁定）。
    expect(hostRow.querySelector('.ledger-status-dot')).toBeNull()
  })

  it('组内悬停动作组：编辑/组内新建主机/删除齐备（Plus 预置归属）', () => {
    const onNewBookmark = vi.fn()
    renderTree({ onNewBookmark })
    const g1Row = screen.getByTestId('group-g1').querySelector(':scope > .tree-row') as HTMLElement
    fireEvent.click(within(g1Row).getByRole('button', { name: '新建主机' }))
    expect(onNewBookmark).toHaveBeenCalledWith('g1') // 归属分组预置
  })
})

describe('Round 5 续：未分组虚拟分组（顶层不散落主机行）', () => {
  it('group_id 为空的主机渲染于「未分组」虚拟分组内（折叠/计数/点击过滤）', () => {
    const onUngroupedActivate = vi.fn()
    const onToggleCollapse = vi.fn()
    renderTree({ onUngroupedActivate, onToggleCollapse })

    const ungrouped = screen.getByTestId('tree-ungrouped')
    expect(ungrouped.textContent).toContain('未分组')
    expect(ungrouped.textContent).toContain('(1)') // b3 无分组
    // b3 在未分组组内渲染（不在根层散落），depth 1 缩进。
    const b3 = screen.getByTestId('bookmark-b3')
    expect(ungrouped.contains(b3)).toBe(true)
    expect(b3.style.paddingLeft).toBe('26px')

    // 点击 → ungrouped 过滤 toggle；选中态。
    fireEvent.click(ungrouped.querySelector('.tree-row')!)
    expect(onUngroupedActivate).toHaveBeenCalledTimes(1)
    cleanup()
    renderTree({ onUngroupedActivate, onToggleCollapse, contextGroupId: '__ungrouped__' })
    expect(screen.getByTestId('tree-ungrouped').querySelector('.tree-row')!.className).toContain('context')
    // 折叠语义与分组一致（collapsedIds 承载哨兵 id）。
    cleanup()
    renderTree({ onUngroupedActivate, onToggleCollapse, collapsedIds: new Set(['__ungrouped__']) })
    expect(screen.queryByTestId('bookmark-b3')).toBeNull()
    expect(screen.getByTestId('tree-ungrouped')).toBeTruthy()
  })

  it('全部主机有归属时「未分组」不渲染', () => {
    const grouped: Bookmark[] = BOOKMARKS.map((b) => ({ ...b, group_id: 'g1' }))
    render(
      <BookmarkTree
        width={200}
        groups={GROUPS}
        bookmarks={grouped}
        selectedId={null}
        contextGroupId={null}
        onGroupActivate={vi.fn()}
        onAllActivate={vi.fn()}
        onFavoritesActivate={vi.fn()}
        onUngroupedActivate={vi.fn()}
        collapsedIds={new Set<string>()}
        onToggleCollapse={vi.fn()}
        onSelectBookmark={vi.fn()}
        onConnectBookmark={vi.fn()}
        onOpenLocal={vi.fn()}
        onOpenCredentials={vi.fn()}
        onOpenKnownHosts={vi.fn()}
        onNewBookmark={vi.fn()}
        onNewGroup={vi.fn()}
        onEditGroup={vi.fn()}
        onEditBookmark={vi.fn()}
        onDeleteBookmark={vi.fn()}
        onDeleteGroup={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('tree-ungrouped')).toBeNull()
  })
})

describe('Round 9：树行双击连接', () => {
  it('主机行双击直接连接（与连接流同一回调，恰一次）；单击仍只选中', () => {
    const onSelectBookmark = vi.fn()
    const onConnectBookmark = vi.fn()
    renderTree({ onSelectBookmark, onConnectBookmark })
    const row = screen.getByTestId('bookmark-b1')
    fireEvent.click(row)
    expect(onSelectBookmark).toHaveBeenCalledTimes(1)
    expect(onConnectBookmark).not.toHaveBeenCalled()
    fireEvent.doubleClick(row)
    expect(onConnectBookmark).toHaveBeenCalledTimes(1)
    expect(onConnectBookmark.mock.calls[0][0].id).toBe('b1')
  })
})

describe('F1：双击连接禁选文字', () => {
  it('主机行挂 tree-bookmark 禁选类且双击连接保留；分组行不挂禁选类（保持可选）', () => {
    const onConnectBookmark = vi.fn()
    renderTree({ onConnectBookmark })
    const row = screen.getByTestId('bookmark-b1')
    // 禁选样式类挂载（components.css：.tree-bookmark user-select:none）。
    expect(row.className).toContain('tree-bookmark')
    // 双击连接手势保留（Round 9 行为不回归）。
    fireEvent.doubleClick(row)
    expect(onConnectBookmark).toHaveBeenCalledTimes(1)
    expect(onConnectBookmark.mock.calls[0][0].id).toBe('b1')
    // 分组行不是双击连接目标，不挂禁选类。
    const groupRow = screen.getByTestId('group-g1').querySelector('.tree-row') as HTMLElement
    expect(groupRow.className).not.toContain('tree-bookmark')
    // jsdom 不解析 CSS：components.css 内容断言禁选规则落位。
    const css = readFileSync(join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'), 'utf-8')
    expect(css).toMatch(/\.tree-bookmark\s*\{[^}]*user-select:\s*none/)
  })

  it('主机行右键菜单保留（禁选不影响右键路径）', () => {
    renderTree()
    const row = screen.getByTestId('bookmark-b1')
    fireEvent.contextMenu(row)
    const menu = screen.getByRole('menu', { name: '主机操作' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '连接',
      '编辑',
      '收藏',
      '删除',
    ])
  })
})

describe('H1：目录空白菜单', () => {
  it('空白菜单含新建主机/新建分组/显示全部主机；按当前真实分组预置，键盘可达', () => {
    const onNewBookmark = vi.fn()
    const onNewGroup = vi.fn()
    const onAllActivate = vi.fn()
    renderTree({ contextGroupId: 'g1', onNewBookmark, onNewGroup, onAllActivate })
    const root = screen.getByTestId('tree-root')

    fireEvent.contextMenu(root)
    const menu = screen.getByRole('menu', { name: '目录操作' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '新建主机',
      '新建分组',
      '显示全部主机',
    ])
    // 首项聚焦 → Enter 执行新建主机（归属当前真实分组 g1）。
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '新建主机' }))
    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' })
    expect(onNewBookmark).toHaveBeenCalledWith('g1')
    expect(screen.queryByRole('menu')).toBeNull()

    // ArrowDown → 新建分组，Enter 执行。
    fireEvent.contextMenu(root)
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' })
    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' })
    expect(onNewGroup).toHaveBeenCalledWith('g1')

    // End → 显示全部主机；Esc 关闭回焦目录滚动区。
    fireEvent.contextMenu(root)
    fireEvent.keyDown(document.activeElement as Element, { key: 'End' })
    expect(document.activeElement).toBe(
      within(screen.getByRole('menu')).getByRole('menuitem', { name: '显示全部主机' }),
    )
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(root)

    fireEvent.contextMenu(root)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '显示全部主机' }))
    expect(onAllActivate).toHaveBeenCalledTimes(1)
  })

  it('收藏/未分组/无过滤时空白菜单新建归属为 null（不沿用虚拟哨兵）', () => {
    const onNewBookmark = vi.fn()
    const onNewGroup = vi.fn()
    renderTree({ contextGroupId: '__favorites__', onNewBookmark, onNewGroup })
    fireEvent.contextMenu(screen.getByTestId('tree-root'))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建主机' }))
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)

    fireEvent.contextMenu(screen.getByTestId('tree-root'))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建分组' }))
    expect(onNewGroup).toHaveBeenLastCalledWith(null)

    cleanup()
    renderTree({ contextGroupId: '__ungrouped__', onNewBookmark })
    fireEvent.contextMenu(screen.getByTestId('tree-root'))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建主机' }))
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)
  })
})

describe('H1：主机行右键菜单', () => {
  it('连接/编辑/收藏切换/删除齐备；Enter 连接、删除走 ConfirmDialog', () => {
    const onConnectBookmark = vi.fn()
    const onEditBookmark = vi.fn()
    const onToggleFavorite = vi.fn()
    const onDeleteBookmark = vi.fn()
    renderTree({ onConnectBookmark, onEditBookmark, onToggleFavorite, onDeleteBookmark })
    const row = screen.getByTestId('bookmark-b2') // favorite=true → 取消收藏

    fireEvent.contextMenu(row)
    const menu = screen.getByRole('menu', { name: '主机操作' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '连接',
      '编辑',
      '取消收藏',
      '删除',
    ])
    const deleteItem = within(menu).getByRole('menuitem', { name: '删除' })
    expect(deleteItem.className).toContain('danger')
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '连接' }))

    // 键盘 Enter 执行首项：连接；菜单关闭并回焦主机行。
    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' })
    expect(onConnectBookmark).toHaveBeenCalledTimes(1)
    expect(onConnectBookmark.mock.calls[0][0].id).toBe('b2')
    expect(document.activeElement).toBe(row)

    fireEvent.contextMenu(row)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '编辑' }))
    expect(onEditBookmark).toHaveBeenCalledTimes(1)

    fireEvent.contextMenu(row)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '取消收藏' }))
    expect(onToggleFavorite).toHaveBeenCalledTimes(1)
    expect(onToggleFavorite.mock.calls[0][0].id).toBe('b2')

    fireEvent.contextMenu(row)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '删除' }))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('删除主机「web-02」？')).toBeTruthy()
    expect(onDeleteBookmark).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    expect(onDeleteBookmark).toHaveBeenCalledTimes(1)
    expect(onDeleteBookmark.mock.calls[0][0].id).toBe('b2')
  })

  it('收藏回调缺失时条目置灰并被键盘跳过；Esc 关闭回焦主机行', () => {
    renderTree()
    const row = screen.getByTestId('bookmark-b1')
    fireEvent.contextMenu(row)
    const menu = screen.getByRole('menu', { name: '主机操作' })
    const favorite = within(menu).getByRole('menuitem', { name: '收藏' })
    expect(favorite.hasAttribute('disabled')).toBe(true)

    // 首项=连接 → ArrowUp 循环到末项删除（跳过禁用的收藏）。
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '删除' }))

    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(row)
  })

  it('分组行菜单改用共享组件：条目不变，关闭回焦分组行', () => {
    renderTree()
    const groupRow = screen.getByTestId('group-g1').querySelector(':scope > .tree-row') as HTMLElement
    fireEvent.contextMenu(groupRow)
    const menu = screen.getByRole('menu', { name: '分组操作' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '新建主机',
      '新建分组',
      '编辑分组',
      '删除分组',
    ])
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(document.activeElement).toBe(groupRow)
  })
})

describe('H1：主机行单击激活直接父分组', () => {
  it('嵌套组主机激活其直接父组；未分组映射未分组；双击连接且过滤保持', () => {
    const onConnectBookmark = vi.fn()

    /** App 同构：onSelectBookmark = 选中 + groupFilterForBookmark 写过滤。 */
    function Harness() {
      const [selectedId, setSelectedId] = useState<string | null>(null)
      const [contextGroupId, setContextGroupId] = useState<string | null>(null)
      return (
        <BookmarkTree
          width={200}
          groups={GROUPS}
          bookmarks={BOOKMARKS}
          selectedId={selectedId}
          contextGroupId={contextGroupId}
          onGroupActivate={vi.fn()}
          onAllActivate={vi.fn()}
          onFavoritesActivate={vi.fn()}
          onUngroupedActivate={vi.fn()}
          collapsedIds={new Set<string>()}
          onToggleCollapse={vi.fn()}
          onSelectBookmark={(bookmark) => {
            setSelectedId(bookmark.id)
            setContextGroupId(groupFilterForBookmark(bookmark))
          }}
          onConnectBookmark={onConnectBookmark}
          onOpenLocal={vi.fn()}
          onOpenCredentials={vi.fn()}
          onOpenKnownHosts={vi.fn()}
          onNewBookmark={vi.fn()}
          onNewGroup={vi.fn()}
          onEditGroup={vi.fn()}
          onEditBookmark={vi.fn()}
          onDeleteBookmark={vi.fn()}
          onDeleteGroup={vi.fn()}
        />
      )
    }

    render(<Harness />)

    // b2 在嵌套组 g2：激活 g2 而非根 g1；主机行选中高亮。
    fireEvent.click(screen.getByTestId('bookmark-b2'))
    expect(screen.getByTestId('bookmark-b2').className).toContain('selected')
    expect(screen.getByTestId('group-g2').querySelector('.tree-row')!.className).toContain('context')
    expect(screen.getByTestId('group-g1').querySelector('.tree-row')!.className).not.toContain(
      'context',
    )

    // b3 未分组：切到未分组虚拟组。
    fireEvent.click(screen.getByTestId('bookmark-b3'))
    expect(screen.getByTestId('tree-ungrouped').querySelector('.tree-row')!.className).toContain(
      'context',
    )
    expect(screen.getByTestId('group-g2').querySelector('.tree-row')!.className).not.toContain(
      'context',
    )

    // b1 根组：切到 g1。
    fireEvent.click(screen.getByTestId('bookmark-b1'))
    expect(screen.getByTestId('group-g1').querySelector('.tree-row')!.className).toContain('context')

    // 双击 b2：单击先切 g2，双击仍连接（用户决策：单击切组、双击连接）。
    fireEvent.click(screen.getByTestId('bookmark-b2'))
    fireEvent.doubleClick(screen.getByTestId('bookmark-b2'))
    expect(onConnectBookmark).toHaveBeenCalledTimes(1)
    expect(onConnectBookmark.mock.calls[0][0].id).toBe('b2')
    expect(screen.getByTestId('group-g2').querySelector('.tree-row')!.className).toContain('context')
  })
})

describe('H1 R4：底部新建归属与键盘入口', () => {
  it('底部新建主机/新建分组使用真实上下文分组；收藏/未分组哨兵与失效分组回落 null', () => {
    const onNewBookmark = vi.fn()
    const onNewGroup = vi.fn()
    renderTree({ contextGroupId: 'g1', onNewBookmark, onNewGroup })
    fireEvent.click(screen.getByTestId('tree-new-bookmark'))
    expect(onNewBookmark).toHaveBeenLastCalledWith('g1')
    fireEvent.click(screen.getByTestId('tree-new-group'))
    expect(onNewGroup).toHaveBeenLastCalledWith('g1')

    cleanup()
    renderTree({ contextGroupId: '__ungrouped__', onNewBookmark, onNewGroup })
    fireEvent.click(screen.getByTestId('tree-new-bookmark'))
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)
    fireEvent.click(screen.getByTestId('tree-new-group'))
    expect(onNewGroup).toHaveBeenLastCalledWith(null)

    cleanup()
    renderTree({ contextGroupId: '__favorites__', onNewBookmark, onNewGroup })
    fireEvent.click(screen.getByTestId('tree-new-bookmark'))
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)
    fireEvent.click(screen.getByTestId('tree-new-group'))
    expect(onNewGroup).toHaveBeenLastCalledWith(null)

    // 已删除分组（存档 id 不在 groups）同样回落 null。
    cleanup()
    renderTree({ contextGroupId: 'g-deleted', onNewBookmark, onNewGroup })
    fireEvent.click(screen.getByTestId('tree-new-bookmark'))
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)
    fireEvent.click(screen.getByTestId('tree-new-group'))
    expect(onNewGroup).toHaveBeenLastCalledWith(null)
  })

  it('roving Tab 停靠：默认「全部」行可 Tab，焦点行接管；空白滚动区可聚焦', () => {
    renderTree()
    expect(screen.getByTestId('tree-root').tabIndex).toBe(0)
    expect(screen.getByTestId('tree-all').tabIndex).toBe(0)
    expect(screen.getByTestId('tree-favorites').tabIndex).toBe(-1)
    expect(screen.getByTestId('bookmark-b1').tabIndex).toBe(-1)
    expect(screen.getByTestId('group-g1').querySelector(':scope > .tree-row')!.getAttribute('tabindex')).toBe('-1')

    const hostRow = screen.getByTestId('bookmark-b1')
    act(() => hostRow.focus())
    expect(document.activeElement).toBe(hostRow)
    expect(hostRow.tabIndex).toBe(0)
    expect(screen.getByTestId('tree-all').tabIndex).toBe(-1)

    // ArrowDown 在可见行间移动 roving 焦点（宿主行 → 下一行）。
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>('[data-tree-row]'),
    )
    const index = rows.indexOf(hostRow)
    fireEvent.keyDown(hostRow, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[index + 1])
    expect(rows[index + 1].tabIndex).toBe(0)
  })

  it('主机行 Enter/Space = 单击选中；分组行 = 过滤 toggle；均阻断全局 Enter', () => {
    const onSelectBookmark = vi.fn()
    const onGroupActivate = vi.fn()
    const onUngroupedActivate = vi.fn()
    renderTree({ onSelectBookmark, onGroupActivate, onUngroupedActivate })

    const hostRow = screen.getByTestId('bookmark-b2')
    act(() => hostRow.focus())
    fireEvent.keyDown(hostRow, { key: 'Enter' })
    expect(onSelectBookmark).toHaveBeenCalledTimes(1)
    expect(onSelectBookmark.mock.calls[0][0].id).toBe('b2')
    fireEvent.keyDown(hostRow, { key: ' ' })
    expect(onSelectBookmark).toHaveBeenCalledTimes(2)

    const groupRow = screen
      .getByTestId('group-g1')
      .querySelector(':scope > .tree-row') as HTMLElement
    act(() => groupRow.focus())
    fireEvent.keyDown(groupRow, { key: 'Enter' })
    expect(onGroupActivate).toHaveBeenCalledTimes(1)
    expect(onGroupActivate.mock.calls[0][0].id).toBe('g1')
    fireEvent.keyDown(groupRow, { key: ' ' })
    expect(onGroupActivate).toHaveBeenCalledTimes(2)

    // 未分组虚拟分组：Enter/Space 走现有过滤 toggle。
    const ungroupedRow = screen
      .getByTestId('tree-ungrouped')
      .querySelector(':scope > .tree-row') as HTMLElement
    act(() => ungroupedRow.focus())
    fireEvent.keyDown(ungroupedRow, { key: 'Enter' })
    expect(onUngroupedActivate).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(ungroupedRow, { key: ' ' })
    expect(onUngroupedActivate).toHaveBeenCalledTimes(2)
  })

  it('主机/分组行 Shift+F10 与 ContextMenu 打开行菜单（锚点行矩形），Esc 回焦来源行', () => {
    renderTree()
    const hostRow = screen.getByTestId('bookmark-b2')
    act(() => hostRow.focus())
    fireEvent.keyDown(hostRow, { key: 'F10', shiftKey: true })
    const hostMenu = screen.getByRole('menu', { name: '主机操作' })
    expect(within(hostMenu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '连接',
      '编辑',
      '取消收藏',
      '删除',
    ])
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(document.activeElement).toBe(hostRow)

    fireEvent.keyDown(hostRow, { key: 'ContextMenu' })
    expect(screen.getByRole('menu', { name: '主机操作' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })

    const groupRow = screen
      .getByTestId('group-g1')
      .querySelector(':scope > .tree-row') as HTMLElement
    act(() => groupRow.focus())
    fireEvent.keyDown(groupRow, { key: 'F10', shiftKey: true })
    expect(screen.getByRole('menu', { name: '分组操作' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(document.activeElement).toBe(groupRow)
  })

  it('空白滚动区 Shift+F10/ContextMenu 打开空白菜单，Esc 回焦容器', () => {
    const onNewBookmark = vi.fn()
    renderTree({ contextGroupId: 'g1', onNewBookmark })
    const root = screen.getByTestId('tree-root')
    act(() => root.focus())
    fireEvent.keyDown(root, { key: 'F10', shiftKey: true })
    const menu = screen.getByRole('menu', { name: '目录操作' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '新建主机',
      '新建分组',
      '显示全部主机',
    ])
    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' })
    expect(onNewBookmark).toHaveBeenCalledWith('g1')
    expect(document.activeElement).toBe(root)

    fireEvent.keyDown(root, { key: 'ContextMenu' })
    expect(screen.getByRole('menu', { name: '目录操作' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(document.activeElement).toBe(root)
  })
})

describe('H1 R4：虚拟行右键/键盘菜单（复审 M3 死区）', () => {
  it('全部/收藏/未分组行右键打开与空白同源菜单，归属固定 null（不沿用当前真实分组）', () => {
    const onNewBookmark = vi.fn()
    const onNewGroup = vi.fn()
    const onAllActivate = vi.fn()
    // 当前过滤为真实分组 g1，但虚拟节点不是真实分组：归属仍为 null。
    renderTree({ contextGroupId: 'g1', onNewBookmark, onNewGroup, onAllActivate })

    const ungroupedRow = (): HTMLElement =>
      screen.getByTestId('tree-ungrouped').querySelector(':scope > .tree-row') as HTMLElement
    const virtualRows = [
      screen.getByTestId('tree-all'),
      screen.getByTestId('tree-favorites'),
      ungroupedRow(),
    ]
    for (const row of virtualRows) {
      fireEvent.contextMenu(row)
      const menu = screen.getByRole('menu', { name: '目录操作' })
      expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
        '新建主机',
        '新建分组',
        '显示全部主机',
      ])
      // 首项聚焦（共享 ContextMenu 语义）；Esc 回焦来源行。
      expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '新建主机' }))
      fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(document.activeElement).toBe(row)
    }

    fireEvent.contextMenu(screen.getByTestId('tree-favorites'))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建主机' }))
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)

    fireEvent.contextMenu(screen.getByTestId('tree-favorites'))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '新建分组' }))
    expect(onNewGroup).toHaveBeenLastCalledWith(null)

    fireEvent.contextMenu(ungroupedRow())
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '显示全部主机' }))
    expect(onAllActivate).toHaveBeenCalledTimes(1)
  })

  it('虚拟行 Shift+F10/ContextMenu 键同样打开菜单（真实焦点路径，归属 null）', () => {
    const onNewBookmark = vi.fn()
    renderTree({ contextGroupId: 'g1', onNewBookmark })
    const allRow = screen.getByTestId('tree-all')
    expect(allRow.tabIndex).toBe(0)
    act(() => allRow.focus())
    fireEvent.keyDown(allRow, { key: 'F10', shiftKey: true })
    const menu = screen.getByRole('menu', { name: '目录操作' })
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '新建主机' }))
    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' })
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)
    expect(document.activeElement).toBe(allRow)

    // 未分组行：ContextMenu 键等价。
    const ungroupedRow = screen
      .getByTestId('tree-ungrouped')
      .querySelector(':scope > .tree-row') as HTMLElement
    act(() => ungroupedRow.focus())
    fireEvent.keyDown(ungroupedRow, { key: 'ContextMenu' })
    expect(screen.getByRole('menu', { name: '目录操作' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(document.activeElement).toBe(ungroupedRow)
  })
})

describe('Track B B2.1：「最近」置顶虚拟节点', () => {
  it('展示有连接记录的主机计数、激活态、roving tabindex 与右键归属固定 null', () => {
    const onRecentActivate = vi.fn()
    const onNewBookmark = vi.fn()
    const withRecent: Bookmark[] = [
      { ...BOOKMARKS[0], last_connected_at: 1_700_000_200 },
      { ...BOOKMARKS[1], last_connected_at: null },
      { ...BOOKMARKS[2], last_connected_at: 1_700_000_100 },
    ]
    renderTree({
      bookmarks: withRecent,
      contextGroupId: '__recent__',
      onRecentActivate,
      onNewBookmark,
    })

    const recentRow = screen.getByTestId('tree-recent')
    expect(recentRow.textContent).toContain('最近')
    expect(recentRow.textContent).toContain('(2)')
    expect(recentRow.className).toContain('context')
    expect(recentRow.tabIndex).toBe(-1)

    fireEvent.click(recentRow)
    expect(onRecentActivate).toHaveBeenCalledTimes(1)

    // 底部新建主机不泄漏 __recent__ 哨兵（回落 null）。
    fireEvent.click(screen.getByTestId('tree-new-bookmark'))
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)

    // 右键菜单与目录空白同源，归属固定 null。
    fireEvent.contextMenu(recentRow)
    const menu = screen.getByRole('menu', { name: '目录操作' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: '新建主机' }))
    expect(onNewBookmark).toHaveBeenLastCalledWith(null)
  })
})
