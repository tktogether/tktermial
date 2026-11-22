//! 编号目录（design-spec §3/§9）：分组嵌套层级 + 主机叶子 + 右键菜单
//! （新建/删除）+ 底部常驻动作行 + 附录区（本机 / 凭证库）。
//!
//! 单行树形布局（Round 2/4 重设计）：depth 每级 16px 直接作用到行内容起点
//! （行内联 padding-left 承载，分组与书签同规则——书签 depth = 父组 depth+1，
//! 天然多一级表达从属）；展开的父组下方绘制 1px --line 纵向辅助线（.tree-guide，
//! 从父级缩进位延伸到子级列表底部）。行 = 图标（分组 Folder + ChevronRight
//! 旋转折叠 / 主机 Server）+ 编号 + 名称（ellipsis + title，最小宽 72px
//! 保证常见名完整）+ 右侧次要区（等宽主机地址 dim，basis 96px 右对齐，
//! 空间不足先于名称收缩至隐藏，title 承担完整值）。行高 36px 统一紧凑。
//! 分组行 Medium、主机行 Regular（§5 层级）。
//!
//! 交互（Round 4-5）：点击分组行 = 设为"上下文分组"（归属上下文）——底部
//! "新建主机"默认归入该组；组内右键新建走原 groupId 传递。编辑/删除收行
//! 悬停与右键（§2 降级规则）；选中主机行 = --sel 底 + 左缘 3px accent 竖条
//! （§6）+ 编号转 accent 色。删除经 ConfirmDialog 确认（polish #3），数据
//! 操作归上层（App）。分组折叠为纯视图状态。

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, Folder, KeyRound, Monitor, Pencil, Plus, Server, Trash2 } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import { computeNumbers, type Bookmark, type Group } from './store'

/** 行内基础左 padding（px）与每级缩进（px）——与 CSS .tree-row padding 对应。 */
const ROW_BASE_PADDING = 10
const INDENT_STEP = 16
/** 层级辅助线相对子级容器的 x 偏移：子级内容起点（10+(d+1)*16）左 3px。 */
const guideOffset = (parentDepth: number): number =>
  ROW_BASE_PADDING + (parentDepth + 1) * INDENT_STEP - 3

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
  /** 上下文分组（Round 4-5/续）：过滤根 + "新建主机"归属上下文；由 App
   * 持久化（tk-workspace-state）。 */
  contextGroupId: string | null
  /** 点击分组行：App 侧 toggle 过滤（同组再点=解除）。 */
  onGroupActivate: (group: Group) => void
  /** 折叠集合（App 持久化，tk-workspace-state.collapsedIds）。 */
  collapsedIds: ReadonlySet<string>
  onToggleCollapse: (groupId: string) => void
  onSelectBookmark: (bookmark: Bookmark) => void
  onOpenLocal: () => void
  onOpenCredentials: () => void
  onNewBookmark: (groupId: string | null) => void
  onNewGroup: (parentId: string | null) => void
  /** 编辑分组（Round 4：分组行铅笔/右键菜单，复用分组表单编辑模式）。 */
  onEditGroup: (group: Group) => void
  onEditBookmark: (bookmark: Bookmark) => void
  onDeleteBookmark: (bookmark: Bookmark) => void
  onDeleteGroup: (group: Group) => void
}

export default function BookmarkTree(props: BookmarkTreeProps) {
  const { t } = useTranslation()
  const { groups, bookmarks, selectedId, contextGroupId, collapsedIds } = props
  const numbers = computeNumbers(groups, bookmarks)
  const [menu, setMenu] = useState<CtxMenu | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  // 待确认删除（polish #3，UI 层状态）。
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

  // 折叠/展开经 App 侧 onToggleCollapse（tk-workspace-state 持久化）。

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
        { label: t('tree.ctxEditGroup'), action: () => props.onEditGroup(group) },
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

  /** 主机叶子（Round 2/4 单行）：图标 + 编号 + 名称（ellipsis + title，最小
   * 宽 72px）+ 主机地址（右侧次要区，basis 96px 右对齐，空间不足先收缩）。 */
  const renderBookmark = (bookmark: Bookmark, depth: number): React.ReactNode => (
    <div
      key={bookmark.id}
      data-testid={`bookmark-${bookmark.id}`}
      className={`tree-row tree-bookmark${selectedId === bookmark.id ? ' selected' : ''}`}
      style={{ paddingLeft: ROW_BASE_PADDING + depth * INDENT_STEP }}
      onClick={() => props.onSelectBookmark(bookmark)}
      onContextMenu={(e) => bookmarkMenu(bookmark, e)}
    >
      <Server size={14} strokeWidth={1.5} aria-hidden="true" className="tree-icon" />
      <span className="tree-number">{numbers.get(bookmark.id)}</span>
      <span className="tree-name" title={bookmark.name}>
        {bookmark.name}
      </span>
      <span className="tree-host" title={`${bookmark.host}:${bookmark.port}`}>
        {bookmark.host}:{bookmark.port}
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
            confirmDeleteBookmark(bookmark)
          }}
        >
          <Trash2 size={14} strokeWidth={1.5} />
        </button>
      </span>
    </div>
  )

  const renderGroup = (group: Group, depth: number): React.ReactNode => {
    const expanded = !collapsedIds.has(group.id)
    const childGroups = childrenOf(group.id)
    const childBookmarks = bookmarksOf(group.id)
    return (
      <div key={group.id} data-testid={`group-${group.id}`} className="tree-branch tree-group">
        <div
          className={`tree-row${contextGroupId === group.id ? ' context' : ''}`}
          style={{ paddingLeft: ROW_BASE_PADDING + depth * INDENT_STEP }}
          title={group.name}
          // 点击分组 = 上下文/过滤 toggle（App 侧：同组再点解除过滤）。
          onClick={() => props.onGroupActivate(group)}
          onContextMenu={(e) => groupMenu(group, e)}
        >
          <button
            type="button"
            className="tree-chevron"
            aria-expanded={expanded}
            aria-label={t('tree.toggleGroup')}
            title={t('tree.toggleGroup')}
            onClick={(e) => {
              e.stopPropagation()
              props.onToggleCollapse(group.id)
            }}
          >
            <ChevronRight size={14} strokeWidth={1.5} />
          </button>
          <Folder size={14} strokeWidth={1.5} aria-hidden="true" className="tree-icon" />
          <span className="tree-number">{numbers.get(group.id)}</span>
          <span className="tree-name">
            {group.name}
          </span>
          <span className="row-actions">
            <button
              type="button"
              className="row-btn"
              aria-label={t('tree.ctxEditGroup')}
              title={t('tree.ctxEditGroup')}
              onClick={(e) => {
                e.stopPropagation()
                props.onEditGroup(group)
              }}
            >
              <Pencil size={14} strokeWidth={1.5} />
            </button>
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
        {expanded && (childGroups.length > 0 || childBookmarks.length > 0) && (
          <div className="tree-children">
            {/* 层级辅助线：从父级缩进位延伸到子级列表底部（含嵌套层级）；
             * 空分组不渲染（避免悬空辅助线）。 */}
            <span aria-hidden="true" className="tree-guide" style={{ left: guideOffset(depth) }} />
            {childGroups.map((child) => renderGroup(child, depth + 1))}
            {childBookmarks.map((bookmark) => renderBookmark(bookmark, depth + 1))}
          </div>
        )}
      </div>
    )
  }

  return (
    <aside className="tree-panel">
      <div className="tree-title">{t('tree.title')}</div>
      <div className="tree-scroll" data-testid="tree-root">
        {childrenOf(null).map((group) => renderGroup(group, 0))}
        {bookmarksOf(null).map((bookmark) => renderBookmark(bookmark, 0))}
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
        {/* 新建主机默认归入上下文分组（Round 4-5）：点过某分组行后该组即
         * 归属上下文；无上下文时归未分组（表单内可改）。 */}
        <button type="button" className="btn" onClick={() => props.onNewBookmark(contextGroupId)}>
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
