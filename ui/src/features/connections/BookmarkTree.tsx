//! 编号目录（design-spec §3/§9）：分组嵌套层级 + 书签叶子 + 右键菜单
//! （新建/删除）+ 底部常驻动作行 + 附录区（本机 / 凭证库）。
//!
//! 书签叶子为两行布局（fix wave B1）：第一行"编号 名称"、第二行主机地址，
//! 超宽换行生长、不省略号截断。编辑/删除收进行悬停与右键（§2 降级规则）；
//! 选中行 = --sel 底 + 左缘 3px accent 竖条（§6）+ 编号转 accent 色
//! （fix wave C4）。删除操作经确认后上抛，数据操作归上层（App）。

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { KeyRound, Monitor, Pencil, Plus, Trash2 } from 'lucide-react'
import { computeNumbers, type Bookmark, type Group } from './store'

/** 右键菜单条目。 */
interface CtxEntry {
  label: string
  danger?: boolean
  action: () => void
}

/** 打开的右键菜单：屏幕坐标 + 条目。 */
interface CtxMenu {
  x: number
  y: number
  entries: CtxEntry[]
}

export interface BookmarkTreeProps {
  groups: Group[]
  bookmarks: Bookmark[]
  selectedId: string | null
  onSelectBookmark: (bookmark: Bookmark) => void
  onOpenLocal: () => void
  onOpenCredentials: () => void
  onNewBookmark: (groupId: string | null) => void
  onNewGroup: (parentId: string | null) => void
  onEditBookmark: (bookmark: Bookmark) => void
  onDeleteBookmark: (bookmark: Bookmark) => void
  onDeleteGroup: (group: Group) => void
}

export default function BookmarkTree(props: BookmarkTreeProps) {
  const { t } = useTranslation()
  const { groups, bookmarks, selectedId } = props
  const numbers = computeNumbers(groups, bookmarks)
  const [menu, setMenu] = useState<CtxMenu | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  // 菜单打开期间：点击任意处 / Esc 关闭。
  useEffect(() => {
    if (menu === null) return
    const close = () => setMenu(null)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('click', close)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  const groupMenu = (group: Group, e: React.MouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({
      x: e.clientX,
      y: e.clientY,
      entries: [
        { label: t('tree.ctxNewBookmark'), action: () => props.onNewBookmark(group.id) },
        { label: t('tree.ctxNewGroup'), action: () => props.onNewGroup(group.id) },
        {
          label: t('tree.ctxDeleteGroup'),
          danger: true,
          action: () => {
            if (window.confirm(t('tree.confirmDeleteGroup', { name: group.name }))) {
              props.onDeleteGroup(group)
            }
          },
        },
      ],
    })
  }

  const bookmarkMenu = (bookmark: Bookmark, e: React.MouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({
      x: e.clientX,
      y: e.clientY,
      entries: [
        { label: t('tree.ctxEdit'), action: () => props.onEditBookmark(bookmark) },
        {
          label: t('tree.ctxDelete'),
          danger: true,
          action: () => {
            if (window.confirm(t('tree.confirmDeleteBookmark', { name: bookmark.name }))) {
              props.onDeleteBookmark(bookmark)
            }
          },
        },
      ],
    })
  }

  const childrenOf = (parentId: string | null): Group[] =>
    groups.filter((g) => g.parent_id === parentId)
  const bookmarksOf = (groupId: string | null): Bookmark[] =>
    bookmarks.filter((b) => b.group_id === groupId)

  /** 书签叶子（fix wave B1 两行布局）：第一行"编号 名称"（加重），第二行
   * 主机地址（等宽、dim）。200px 列内不再与操作按钮争宽——名称/地址超宽
   * 时换行生长，消除 "…" 截断（验收截图 03 问题）。 */
  const renderBookmark = (bookmark: Bookmark): React.ReactNode => (
    <div
      key={bookmark.id}
      data-testid={`bookmark-${bookmark.id}`}
      className={`tree-row two-line${selectedId === bookmark.id ? ' selected' : ''}`}
      onClick={() => props.onSelectBookmark(bookmark)}
      onContextMenu={(e) => bookmarkMenu(bookmark, e)}
    >
      <span className="tree-number">{numbers.get(bookmark.id)}</span>
      <span className="tree-main">
        <span className="tree-name">{bookmark.name}</span>
        <span className="tree-host">
          {bookmark.host}:{bookmark.port}
        </span>
      </span>
      <span className="row-actions">
        <button
          type="button"
          className="row-btn"
          aria-label={t('tree.ctxEdit')}
          onClick={(e) => {
            e.stopPropagation()
            props.onEditBookmark(bookmark)
          }}
        >
          <Pencil size={14} strokeWidth={1.5} />
        </button>
        <button
          type="button"
          className="row-btn"
          aria-label={t('tree.ctxDelete')}
          onClick={(e) => {
            e.stopPropagation()
            if (window.confirm(t('tree.confirmDeleteBookmark', { name: bookmark.name }))) {
              props.onDeleteBookmark(bookmark)
            }
          }}
        >
          <Trash2 size={14} strokeWidth={1.5} />
        </button>
      </span>
    </div>
  )

  const renderGroup = (group: Group): React.ReactNode => (
    <div key={group.id} data-testid={`group-${group.id}`} className="tree-branch">
      <div className="tree-row" onContextMenu={(e) => groupMenu(group, e)}>
        <span className="tree-number">{numbers.get(group.id)}</span>
        <span className="tree-name">{group.name}</span>
        <span className="row-actions">
          <button
            type="button"
            className="row-btn"
            aria-label={t('tree.ctxNewBookmark')}
            onClick={(e) => {
              e.stopPropagation()
              props.onNewBookmark(group.id)
            }}
          >
            <Plus size={14} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="row-btn"
            aria-label={t('tree.ctxDeleteGroup')}
            onClick={(e) => {
              e.stopPropagation()
              if (window.confirm(t('tree.confirmDeleteGroup', { name: group.name }))) {
                props.onDeleteGroup(group)
              }
            }}
          >
            <Trash2 size={14} strokeWidth={1.5} />
          </button>
        </span>
      </div>
      <div style={{ paddingLeft: 14 }}>
        {childrenOf(group.id).map(renderGroup)}
        {bookmarksOf(group.id).map(renderBookmark)}
      </div>
    </div>
  )

  return (
    <aside className="tree-panel">
      <div className="tree-title">{t('tree.title')}</div>
      <div className="tree-scroll" data-testid="tree-root">
        {childrenOf(null).map(renderGroup)}
        {bookmarksOf(null).map(renderBookmark)}
      </div>
      <div className="tree-appendix">
        <div
          className="tree-row"
          role="button"
          tabIndex={0}
          onClick={() => props.onOpenLocal()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') props.onOpenLocal()
          }}
        >
          <Monitor size={14} strokeWidth={1.5} />
          <span className="tree-name">{t('tree.local')}</span>
        </div>
        <div
          className="tree-row"
          role="button"
          tabIndex={0}
          onClick={() => props.onOpenCredentials()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') props.onOpenCredentials()
          }}
        >
          <KeyRound size={14} strokeWidth={1.5} />
          <span className="tree-name">{t('tree.credentials')}</span>
        </div>
      </div>
      <div className="tree-footer">
        <button type="button" className="btn" onClick={() => props.onNewBookmark(null)}>
          <Plus size={14} strokeWidth={1.5} />
          {t('tree.newBookmark')}
        </button>
        <button type="button" className="btn" onClick={() => props.onNewGroup(null)}>
          <Plus size={14} strokeWidth={1.5} />
          {t('tree.newGroup')}
        </button>
      </div>
      {menu !== null && (
        <div ref={menuRef} className="ctx-menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
          {menu.entries.map((entry) => (
            <button
              key={entry.label}
              type="button"
              className={`ctx-item${entry.danger ? ' danger' : ''}`}
              onClick={() => {
                setMenu(null)
                entry.action()
              }}
            >
              {entry.label}
            </button>
          ))}
        </div>
      )}
    </aside>
  )
}
