//! 编号目录（design-spec §3/§9）：分组嵌套层级 + 书签叶子 + 右键菜单
//! （新建/删除）+ 底部常驻动作行 + 附录区（本机 / 凭证库）。
//!
//! 单行树形布局（polish #4，替代书签两行大块行）：每级缩进 16px +
//! 1px 层级辅助线（.tree-children margin/左缘承载）；行内 = 编号 + 图标
//! （分组 Folder + ChevronRight 旋转折叠 / 书签 Terminal）+ 名称
//! （ellipsis + title）+ 主机地址（行内次要信息，mono dim，悬停让位
//! 操作钮）+ 状态点（与台账状态列同源，上层经 statusByBookmark 下发）。
//! 分组行 Medium、书签行 Regular（§5 层级）。分组折叠为纯视图状态
//! （本地 useState，不影响编号推导）。编辑/删除收进行悬停与右键（§2
//! 降级规则）；选中行 = --sel 底 + 左缘 3px accent 竖条（§6）+ 编号转
//! accent 色（fix wave C4）。删除操作经 ConfirmDialog 确认后上抛
//! （polish #3，替代 window.confirm），数据操作归上层（App）。

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, Folder, KeyRound, Monitor, Pencil, Plus, Terminal, Trash2 } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import { computeNumbers, type Bookmark, type Group } from './store'
import type { LedgerStatus } from './LedgerTable'

/** 行状态 → 状态点配色类（与台账状态列同一映射语义，spec §6 状态点）。 */
const TREE_DOT_CLASS: Record<LedgerStatus, string> = {
  unverified: 'status-line',
  negotiating: 'status-warn',
  established: 'status-green',
  failed: 'status-danger',
  disconnected: 'status-danger',
}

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

/** 待确认的删除动作（UI 层状态）：标题/正文 + 确认后执行的原回调。 */
interface PendingConfirm {
  title: string
  message: string
  action: () => void
}

export interface BookmarkTreeProps {
  groups: Group[]
  bookmarks: Bookmark[]
  selectedId: string | null
  /** 书签 id → 行状态（与台账状态列同源；缺省按未校验熄灭点处理）。 */
  statusByBookmark?: Map<string, LedgerStatus>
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
  // 分组折叠（纯视图状态）与待确认删除（polish #3）。
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [pending, setPending] = useState<PendingConfirm | null>(null)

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

  const toggleGroup = (groupId: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) {
        next.delete(groupId)
      } else {
        next.add(groupId)
      }
      return next
    })
  }

  /** 删除确认（polish #3）：原生 window.confirm 的 UI 层替代，回调语义
   * 不变——确认后仍上抛同一 onDeleteGroup/onDeleteBookmark。 */
  const confirmDeleteGroup = (group: Group): void => {
    setPending({
      title: t('confirm.deleteTitle'),
      message: t('tree.confirmDeleteGroup', { name: group.name }),
      action: () => props.onDeleteGroup(group),
    })
  }

  const confirmDeleteBookmark = (bookmark: Bookmark): void => {
    setPending({
      title: t('confirm.deleteTitle'),
      message: t('tree.confirmDeleteBookmark', { name: bookmark.name }),
      action: () => props.onDeleteBookmark(bookmark),
    })
  }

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
          action: () => confirmDeleteGroup(group),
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
          action: () => confirmDeleteBookmark(bookmark),
        },
      ],
    })
  }

  const childrenOf = (parentId: string | null): Group[] =>
    groups.filter((g) => g.parent_id === parentId)
  const bookmarksOf = (groupId: string | null): Bookmark[] =>
    bookmarks.filter((b) => b.group_id === groupId)

  /** 书签叶子（polish #4 单行）：编号 + Terminal 小图标 + 名称（ellipsis +
   * title）+ 主机地址（行内次要信息，悬停让位操作钮）+ 状态点。 */
  const renderBookmark = (bookmark: Bookmark): React.ReactNode => {
    const status: LedgerStatus = props.statusByBookmark?.get(bookmark.id) ?? 'unverified'
    return (
      <div
        key={bookmark.id}
        data-testid={`bookmark-${bookmark.id}`}
        className={`tree-row tree-bookmark${selectedId === bookmark.id ? ' selected' : ''}`}
        onClick={() => props.onSelectBookmark(bookmark)}
        onContextMenu={(e) => bookmarkMenu(bookmark, e)}
      >
        <span className="tree-number">{numbers.get(bookmark.id)}</span>
        <Terminal size={14} strokeWidth={1.5} aria-hidden="true" className="tree-icon" />
        <span className="tree-name" title={bookmark.name}>
          {bookmark.name}
        </span>
        <span className="tree-host" title={`${bookmark.host}:${bookmark.port}`}>
          {bookmark.host}:{bookmark.port}
        </span>
        <span className={`ledger-status-dot ${TREE_DOT_CLASS[status]}`} aria-hidden="true" />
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
              confirmDeleteBookmark(bookmark)
            }}
          >
            <Trash2 size={14} strokeWidth={1.5} />
          </button>
        </span>
      </div>
    )
  }

  const renderGroup = (group: Group): React.ReactNode => {
    const expanded = !collapsed.has(group.id)
    return (
      <div key={group.id} data-testid={`group-${group.id}`} className="tree-branch tree-group">
        <div className="tree-row" onContextMenu={(e) => groupMenu(group, e)}>
          <span className="tree-number">{numbers.get(group.id)}</span>
          <button
            type="button"
            className="tree-chevron"
            aria-expanded={expanded}
            aria-label={t('tree.toggleGroup')}
            title={t('tree.toggleGroup')}
            onClick={(e) => {
              e.stopPropagation()
              toggleGroup(group.id)
            }}
          >
            <ChevronRight size={14} strokeWidth={1.5} />
          </button>
          <Folder size={14} strokeWidth={1.5} aria-hidden="true" className="tree-icon" />
          <span className="tree-name" title={group.name}>
            {group.name}
          </span>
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
                confirmDeleteGroup(group)
              }}
            >
              <Trash2 size={14} strokeWidth={1.5} />
            </button>
          </span>
        </div>
        {expanded && (
          <div className="tree-children">
            {childrenOf(group.id).map(renderGroup)}
            {bookmarksOf(group.id).map(renderBookmark)}
          </div>
        )}
      </div>
    )
  }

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
      <ConfirmDialog
        open={pending !== null}
        title={pending?.title ?? ''}
        message={pending?.message ?? ''}
        danger
        onConfirm={() => {
          const action = pending?.action
          setPending(null)
          action?.()
        }}
        onCancel={() => setPending(null)}
      />
    </aside>
  )
}
