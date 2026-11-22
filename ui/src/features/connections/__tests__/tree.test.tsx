//! Task 11 书签树测试：分组嵌套渲染、右键菜单（新建/删除）、底部动作行、
//! 附录区（本机/凭证库）、选中态；全部文案走 i18n key。
//!
//! 删除操作经 ConfirmDialog 确认（polish #3，替代 window.confirm）：
//! 测试断言对话框交互（取消不回传 / 确认回传原回调）。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import BookmarkTree from '../BookmarkTree'
import { reparentChildrenOnDelete, type Bookmark, type Group } from '../store'
import '../../../i18n'

const GROUPS: Group[] = [
  { id: 'g1', name: '生产机', parent_id: null },
  { id: 'g2', name: '华东', parent_id: 'g1' },
  { id: 'g3', name: '备份机', parent_id: null },
]

const BOOKMARKS: Bookmark[] = [
  { id: 'b1', name: 'web-01', group_id: 'g1', host: '10.0.0.1', port: 22, username: 'ops', credential_id: null, color: null },
  { id: 'b2', name: 'web-02', group_id: 'g2', host: '10.0.1.2', port: 2200, username: 'ops', credential_id: null, color: null },
  { id: 'b3', name: 'standalone', group_id: null, host: '10.9.9.9', port: 22, username: 'root', credential_id: null, color: null },
]

function renderTree(props: Partial<Parameters<typeof BookmarkTree>[0]> = {}) {
  return render(
    <BookmarkTree
      groups={GROUPS}
      bookmarks={BOOKMARKS}
      selectedId={null}
      onSelectBookmark={vi.fn()}
      onOpenLocal={vi.fn()}
      onOpenCredentials={vi.fn()}
      onNewBookmark={vi.fn()}
      onNewGroup={vi.fn()}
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

  it('右键分组：菜单含新建书签/新建分组/删除分组；点击新建书签回传该分组 id', () => {
    const onNewBookmark = vi.fn()
    renderTree({ onNewBookmark })

    fireEvent.contextMenu(screen.getByTestId('group-g1').querySelector('.tree-row')!)
    // jsdom 不加载组件 CSS（display:none 不生效），footer/行内按钮的文案
    // 会出现在全文里——菜单内断言一律 within(.ctx-menu) 收窄作用域。
    const menu = document.querySelector('.ctx-menu') as HTMLElement
    expect(within(menu).getByText('新建书签')).toBeTruthy()
    expect(within(menu).getByText('新建分组')).toBeTruthy()
    expect(within(menu).getByText('删除分组')).toBeTruthy()

    fireEvent.click(within(menu).getByText('新建书签'))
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
    // ConfirmDialog 出现（标题 + 含书签名的正文），确认前不回传。
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('删除书签「web-01」？')).toBeTruthy()
    expect(onDeleteBookmark).not.toHaveBeenCalled()

    // 确认 → 回传原书签（回调语义与原 window.confirm true 分支一致）。
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    expect(onDeleteBookmark).toHaveBeenCalledTimes(1)
    expect(onDeleteBookmark.mock.calls[0][0].id).toBe('b1')
    // 确认后对话框关闭。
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

  it('polish #4 单行树形布局：书签行 = 编号+Terminal 图标+名称(title)+主机行内+状态点；分组行 = 编号+折叠钮+Folder 图标', () => {
    renderTree()
    const row = screen.getByTestId('bookmark-b1')
    // 单行布局（two-line 大块行废除）：名称/主机/图标/状态点同在行内。
    expect(row.className).not.toContain('two-line')
    const name = row.querySelector('.tree-name')!
    expect(name.textContent).toBe('web-01')
    expect(name.getAttribute('title')).toBe('web-01')
    expect(row.querySelector('.tree-host')!.textContent).toBe('10.0.0.1:22')
    expect(row.querySelector('.tree-host')!.getAttribute('title')).toBe('10.0.0.1:22')
    // Terminal 图标与状态点（SVG class 经 getAttribute 读取：jsdom 下
    // SVGElement.className 是 SVGAnimatedString 对象）。
    expect(row.querySelector('.tree-icon')!.getAttribute('class')).toContain('lucide-terminal')
    expect(row.querySelector('.ledger-status-dot')).toBeTruthy()
    // 分组行：折叠钮（aria-expanded）+ Folder 图标；无两行布局。
    const groupRow = screen.getByTestId('group-g1').querySelector('.tree-row') as HTMLElement
    expect(groupRow.className).not.toContain('two-line')
    const chevron = groupRow.querySelector('.tree-chevron') as HTMLElement
    expect(chevron.getAttribute('aria-expanded')).toBe('true')
    expect(groupRow.querySelector('.tree-icon')!.getAttribute('class')).toContain('lucide-folder')
    // 层级辅助线容器：子级包裹于 .tree-children。
    expect(screen.getByTestId('group-g1').querySelector('.tree-children')).toBeTruthy()
  })

  it('polish #4 分组折叠：ChevronRight 切换，折叠后子级不渲染，展开恢复', () => {
    renderTree()
    const branch = screen.getByTestId('group-g1')
    const chevron = branch.querySelector('.tree-chevron')!

    fireEvent.click(chevron)
    expect(chevron.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByTestId('group-g2')).toBeNull()
    expect(screen.queryByTestId('bookmark-b1')).toBeNull()
    // 分组行本身仍在。
    expect(screen.getByTestId('group-g1')).toBeTruthy()

    fireEvent.click(chevron)
    expect(chevron.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByTestId('group-g2')).toBeTruthy()
    expect(screen.getByTestId('bookmark-b1')).toBeTruthy()
  })

  it('选中态：选中行渲染（树内选中样式由 CSS 类承载），点击书签回传 onSelectBookmark', () => {
    const onSelectBookmark = vi.fn()
    renderTree({ selectedId: 'b2', onSelectBookmark })

    const row = screen.getByTestId('bookmark-b2')
    expect(row.className).toContain('selected')

    fireEvent.click(row)
    expect(onSelectBookmark).toHaveBeenCalledTimes(1)
    expect(onSelectBookmark.mock.calls[0][0].id).toBe('b2')
  })

  it('底部动作行：新建书签/新建分组常驻（单行紧凑，图标+短文案）；附录区含本机与凭证库入口', () => {
    const onNewBookmark = vi.fn()
    const onNewGroup = vi.fn()
    const onOpenLocal = vi.fn()
    const onOpenCredentials = vi.fn()
    renderTree({ onNewBookmark, onNewGroup, onOpenLocal, onOpenCredentials })

    // 底部动作钮 within(.tree-footer) 收窄（行内按钮 aria-label 同名，见上）。
    const footer = document.querySelector('.tree-footer') as HTMLElement
    fireEvent.click(within(footer).getByRole('button', { name: '新建书签' }))
    expect(onNewBookmark).toHaveBeenCalledWith(null)
    fireEvent.click(within(footer).getByRole('button', { name: '新建分组' }))
    expect(onNewGroup).toHaveBeenCalledWith(null)

    fireEvent.click(screen.getByText('本机'))
    expect(onOpenLocal).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('凭证库'))
    expect(onOpenCredentials).toHaveBeenCalledTimes(1)
  })

  it('全部文案走 i18n：不渲染原始 key', () => {
    renderTree()
    expect(document.body.textContent).not.toContain('tree.')
  })

  it('polish #4 长主机地址完整渲染：host:port 原样输出（ellipsis + title 承载超宽）', () => {
    const long: Bookmark[] = [
      { id: 'bl', name: 'web-01', group_id: null, host: '2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff', port: 22022, username: 'ops', credential_id: null, color: null },
    ]
    render(
      <BookmarkTree
        groups={[]}
        bookmarks={long}
        selectedId={null}
        onSelectBookmark={vi.fn()}
        onOpenLocal={vi.fn()}
        onOpenCredentials={vi.fn()}
        onNewBookmark={vi.fn()}
        onNewGroup={vi.fn()}
        onEditBookmark={vi.fn()}
        onDeleteBookmark={vi.fn()}
        onDeleteGroup={vi.fn()}
      />,
    )
    const row = screen.getByTestId('bookmark-bl')
    expect(row.querySelector('.tree-host')!.textContent).toBe('2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff:22022')
    expect(row.querySelector('.tree-host')!.getAttribute('title')).toBe('2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff:22022')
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
      { id: 'bB', name: 'web-02', group_id: 'gB', host: '10.0.1.2', port: 2200, username: 'ops', credential_id: null, color: null },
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
          groups={groups}
          bookmarks={bookmarks}
          selectedId={null}
          onSelectBookmark={vi.fn()}
          onOpenLocal={vi.fn()}
          onOpenCredentials={vi.fn()}
          onNewBookmark={vi.fn()}
          onNewGroup={vi.fn()}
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
