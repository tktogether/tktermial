//! Task 11 书签树测试：分组嵌套渲染、右键菜单（新建/删除）、底部动作行、
//! 附录区（本机/凭证库）、选中态；全部文案走 i18n key。
//!
//! 删除操作经 window.confirm 确认（App 层统一拦截），测试桩为直接放行。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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
    expect(screen.getByText('新建书签')).toBeTruthy()
    expect(screen.getByText('新建分组')).toBeTruthy()
    expect(screen.getByText('删除分组')).toBeTruthy()

    fireEvent.click(screen.getByText('新建书签'))
    expect(onNewBookmark).toHaveBeenCalledWith('g1')
    // 菜单随动作关闭。
    expect(screen.queryByText('删除分组')).toBeNull()
  })

  it('右键书签：菜单含编辑/删除；点击删除（确认后）回传该书签', () => {
    const onDeleteBookmark = vi.fn()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderTree({ onDeleteBookmark })

    fireEvent.contextMenu(screen.getByTestId('bookmark-b1'))
    expect(screen.getByText('编辑')).toBeTruthy()
    expect(screen.getByText('删除')).toBeTruthy()

    fireEvent.click(screen.getByText('删除'))
    expect(onDeleteBookmark).toHaveBeenCalledTimes(1)
    expect(onDeleteBookmark.mock.calls[0][0].id).toBe('b1')
    expect(confirm).toHaveBeenCalled()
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

  it('底部动作行：新建书签/新建分组常驻；附录区含本机与凭证库入口', () => {
    const onNewBookmark = vi.fn()
    const onNewGroup = vi.fn()
    const onOpenLocal = vi.fn()
    const onOpenCredentials = vi.fn()
    renderTree({ onNewBookmark, onNewGroup, onOpenLocal, onOpenCredentials })

    fireEvent.click(screen.getByRole('button', { name: '＋ 新建书签' }))
    expect(onNewBookmark).toHaveBeenCalledWith(null)
    fireEvent.click(screen.getByRole('button', { name: '＋ 新建分组' }))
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

  it('B1 书签叶子两行布局：第一行"编号 名称"，第二行主机地址（不再三段同行省略截断）', () => {
    renderTree()
    const row = screen.getByTestId('bookmark-b1')
    // 两行布局类与结构：编号 + 主行（名称行 / 主机行）。
    expect(row.className).toContain('two-line')
    const main = row.querySelector('.tree-main')!
    expect(main.querySelector('.tree-name')!.textContent).toBe('web-01')
    expect(main.querySelector('.tree-host')!.textContent).toBe('10.0.0.1:22')
    // 编号仍在行首（第一行前缀），主机地址不再是与名称争宽的行尾段。
    expect(row.querySelector('.tree-number')).toBeTruthy()
    expect(main.contains(row.querySelector('.tree-host')!)).toBe(true)
    // 分组行保持单行（不受书签两行布局影响）。
    const groupRow = screen.getByTestId('group-g1').querySelector('.tree-row') as HTMLElement
    expect(groupRow.className).not.toContain('two-line')
  })

  it('B1 长主机地址不截断：完整 host:port 原样渲染在主机行', () => {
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

    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<Harness />)

    // 右键组 A → 删除分组。
    fireEvent.contextMenu(screen.getByTestId('group-gA').querySelector('.tree-row')!)
    fireEvent.click(screen.getByText('删除分组'))

    // 子组 B 仍渲染（已是根分组），其书签 bB 仍在 B 内可达；A 消失。
    expect(screen.queryByTestId('group-gA')).toBeNull()
    const gB = screen.getByTestId('group-gB')
    const bB = screen.getByTestId('bookmark-bB')
    const root = screen.getByTestId('tree-root')
    expect(root.contains(gB)).toBe(true)
    expect(gB.contains(bB)).toBe(true)
  })
})
