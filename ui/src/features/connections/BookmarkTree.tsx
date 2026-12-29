//! 编号目录（design-spec §3/§9）：置顶"全部/收藏"虚拟节点 + 分组嵌套层级 +
//! 主机叶子 + 右键菜单（新建/编辑/删除）+ 底部常驻动作行 + 附录区（本机 /
//! 凭证库）。
//!
//! 树行布局（Round 5 方案 A 纯名称 + Round 5 续去编号裁定）：depth 每级
//! 16px 直接作用到行内容起点（行内联 padding-left 承载）；主机行 = Server
//! 图标 + 名称（ellipsis，title = 名称 · 主机:端口——地址全量信息由台账
//! 承载）+ 状态点（与台账状态列同源，上层 statusByBookmark 下发，缺省未
//! 校验）。分组行 = Chevron 折叠 + Folder 图标 + 名称 + 子树主机计数徽章
//! (n)。编号系统整体移除（决策人裁定：编号即身份概念否决）。行高 36px；
//! 分组行 Medium、主机行 Regular（§5）。
//!
//! 置顶虚拟节点（Round 5）：「全部」（LayoutGrid，计数=主机总数，点击=解除
//! 分组过滤）与「收藏」（Star，计数=favorite 主机数，点击=favorites 过滤
//! toggle）——选中态同分组行（.context）。
//!
//! 交互：点击分组行 = 上下文分组/过滤 toggle；组内悬停 = 编辑/组内新建主机/
//! 删除；主机行悬停 = 编辑/删除。选中主机行 = --sel 底 + 缩进起点左侧 3px
//! accent 竖条（--row-indent）。删除经 ConfirmDialog 确认，数据操作归上层（App）。
//! 分组折叠由 App 持久化（tk-workspace-state）。
//!
//! 右键菜单（H1）：目录空白 / 主机行 / 分组行 / 虚拟节点（全部/收藏/未分组）
//! 统一走共享 ContextMenu（键盘、外部点击、窗沿翻转、关闭回焦）；主机行菜单 =
//! 连接/编辑/收藏切换/删除，空白菜单 = 新建主机/新建分组/显示全部主机（归属按
//! 当前真实分组预置）。虚拟节点与目录空白同源，但归属固定 null（不是真实分组）。
//!
//! 键盘入口（R4）：树容器为单一 Tab 停靠，行采用 roving tabindex（默认「全部」
//! 行 0，焦点在行内时 ArrowUp/Down 在可见行间移动）；主机行 Enter/Space =
//! 单击（选中并切直接父组），分组行 Enter/Space = 过滤 toggle；行内
//! Shift+F10 / ContextMenu 键按行类型打开同一菜单（锚点=行矩形），虚拟节点
//! 打开与目录空白同源菜单，空白滚动区同样可聚焦并以快捷键打开空白菜单；
//! 菜单关闭回焦来源行/容器。
//! 底部“新建主机/新建分组”与空白菜单同源（realContextGroupId），不泄漏
//! 收藏/未分组哨兵。

import { useMemo, useRef, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ChevronRight,
  Clock,
  Fingerprint,
  Folder,
  KeyRound,
  LayoutGrid,
  Monitor,
  Pencil,
  Plus,
  Server,
  Star,
  Trash2,
} from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import ContextMenu, { type ContextMenuEntry } from '../../components/ContextMenu'
import type { Bookmark, Group } from './store'
import {
  FAVORITES_FILTER_ID,
  RECENT_FILTER_ID,
  UNGROUPED_FILTER_ID,
} from './workspace-prefs'
import type { LedgerStatus } from './LedgerTable'

/** 行内基础左 padding（px）与每级缩进（px）——与 CSS .tree-row padding 对应。 */
const ROW_BASE_PADDING = 10
const INDENT_STEP = 16
/** 层级辅助线相对子级容器的 x 偏移：子级内容起点（10+(d+1)*16）左 3px。 */
const guideOffset = (parentDepth: number): number =>
  ROW_BASE_PADDING + (parentDepth + 1) * INDENT_STEP - 3

/** 打开的右键菜单：屏幕坐标 + 可访问名称 + 条目快照。 */
interface CtxMenu {
  x: number
  y: number
  label: string
  entries: ContextMenuEntry[]
}

/** 待确认的删除动作（UI 层状态）：标题/正文 + 确认后执行的原回调。 */
interface PendingConfirm {
  title: string
  message: string
  action: () => void
}

export interface BookmarkTreeProps {
  /** 侧栏宽度（Round 5 续：可拖拽 180-400px，App 持久化）。 */
  width: number
  groups: Group[]
  bookmarks: Bookmark[]
  selectedId: string | null
  /** 上下文/过滤节点 id（真实分组 id 或 FAVORITES_FILTER_ID 哨兵）；App 持久化。 */
  contextGroupId: string | null
  /** 点击分组行：App 侧 toggle 过滤（同组再点=解除）。 */
  onGroupActivate: (group: Group) => void
  /** 点击「全部」节点：解除分组过滤（显示全部主机）。 */
  onAllActivate: () => void
  /** 点击「收藏」节点：favorites 过滤 toggle。 */
  onFavoritesActivate: () => void
  /** 点击「最近」节点：recent 过滤 toggle（仅显示有连接记录的主机并降序）。 */
  onRecentActivate?: () => void
  /** 点击「未分组」虚拟分组：ungrouped 过滤 toggle。 */
  onUngroupedActivate: () => void
  /** 折叠集合（App 持久化，tk-workspace-state.collapsedIds）。 */
  collapsedIds: ReadonlySet<string>
  onToggleCollapse: (groupId: string) => void
  /** 主机行状态点（与台账状态列同源；缺省未校验）。 */
  statusByBookmark?: Map<string, LedgerStatus>
  onSelectBookmark: (bookmark: Bookmark) => void
  /** 双击直接连接（Round 9）：与台账行内"连接"/图签"接通"同一连接流。 */
  onConnectBookmark: (bookmark: Bookmark) => void
  /** 右键"收藏/取消收藏"（H1）：上抛完整书签，App 层 upsert 持久化。 */
  onToggleFavorite?: (bookmark: Bookmark) => void
  onOpenLocal: () => void
  onOpenCredentials: () => void
  /** 附录区"主机指纹"入口：主机指纹记录列表覆盖层（S5）。 */
  onOpenKnownHosts: () => void
  onNewBookmark: (groupId: string | null) => void
  onNewGroup: (parentId: string | null) => void
  /** 编辑分组（分组行铅笔/右键菜单，复用分组表单编辑模式）。 */
  onEditGroup: (group: Group) => void
  onEditBookmark: (bookmark: Bookmark) => void
  onDeleteBookmark: (bookmark: Bookmark) => void
  onDeleteGroup: (group: Group) => void
}

export default function BookmarkTree(props: BookmarkTreeProps) {
  const { t } = useTranslation()
  const { groups, bookmarks, selectedId, contextGroupId, collapsedIds } = props
  const [menu, setMenu] = useState<CtxMenu | null>(null)
  // 菜单关闭后的回焦来源（行/滚动容器；ContextMenu 读取，不参与渲染）。
  const menuReturnRef = useRef<HTMLElement | null>(null)
  // roving tabindex：null = 默认「全部」行可 Tab；焦点进入某行后该行接管。
  const [rovingRow, setRovingRow] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingConfirm | null>(null)

  /** 当前过滤对应的真实分组 id：收藏/未分组哨兵、空过滤与已删除分组均回落
   * null（空白菜单新建主机/分组默认根级/未分组）。 */
  const realContextGroupId =
    contextGroupId !== null && groups.some((group) => group.id === contextGroupId)
      ? contextGroupId
      : null

  const childrenOf = (parentId: string | null): Group[] =>
    groups.filter((g) => g.parent_id === parentId)
  const bookmarksOf = (groupId: string | null): Bookmark[] =>
    bookmarks.filter((b) => b.group_id === groupId)

  /** 分组子树主机计数（含子分组后代，与过滤语义一致）。 */
  const countByGroup = useMemo(() => {
    const counts = new Map<string, number>()
    const walk = (group: Group): number => {
      const total =
        bookmarksOf(group.id).length + childrenOf(group.id).reduce((sum, c) => sum + walk(c), 0)
      counts.set(group.id, total)
      return total
    }
    groups.forEach(walk)
    return counts
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, bookmarks])

  const favoriteCount = bookmarks.filter((b) => b.favorite).length
  const recentCount = bookmarks.filter((b) => b.last_connected_at !== null).length

  /** 删除确认（polish #3）：确认后仍上抛同一回调，语义不变。 */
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

  /** 统一开菜单：记录/聚焦来源元素（关闭回焦），保存锚点与条目快照。 */
  const openMenu = (
    trigger: HTMLElement,
    x: number,
    y: number,
    label: string,
    entries: ContextMenuEntry[],
  ): void => {
    menuReturnRef.current = trigger
    trigger.focus({ preventScroll: true })
    setMenu({ x, y, label, entries })
  }

  /** 键盘/鼠标共用的行菜单锚点：行矩形左上 + 8px，近下窗沿由菜单自身翻转。 */
  const rectAnchor = (element: HTMLElement): { x: number; y: number } => {
    const rect = element.getBoundingClientRect()
    return { x: rect.left + 8, y: rect.bottom }
  }

  const groupMenuEntries = (group: Group): ContextMenuEntry[] => [
    { label: t('tree.ctxNewBookmark'), action: () => props.onNewBookmark(group.id) },
    { label: t('tree.ctxNewGroup'), action: () => props.onNewGroup(group.id) },
    { label: t('tree.ctxEditGroup'), action: () => props.onEditGroup(group) },
    {
      label: t('tree.ctxDeleteGroup'),
      danger: true,
      action: () => confirmDeleteGroup(group),
    },
  ]

  /** 主机行菜单（H1）：连接/编辑/收藏切换/删除；收藏回调缺失时置灰。 */
  const bookmarkMenuEntries = (bookmark: Bookmark): ContextMenuEntry[] => [
    { label: t('tree.ctxConnect'), action: () => props.onConnectBookmark(bookmark) },
    { label: t('tree.ctxEdit'), action: () => props.onEditBookmark(bookmark) },
    {
      label: bookmark.favorite ? t('tree.ctxUnfavorite') : t('tree.ctxFavorite'),
      action: () => props.onToggleFavorite?.(bookmark),
      disabled: props.onToggleFavorite === undefined,
    },
    {
      label: t('tree.ctxDelete'),
      danger: true,
      action: () => confirmDeleteBookmark(bookmark),
    },
  ]

  /** 空白/虚拟行菜单条目（同源）：归属分组由调用方给出；虚拟节点与未分组
   * 行不是真实分组，传 null，保证“新建主机/新建分组”不落到任何分组。 */
  const treeBlankMenuEntries = (groupId: string | null): ContextMenuEntry[] => [
    {
      label: t('tree.ctxNewBookmark'),
      action: () => props.onNewBookmark(groupId),
    },
    {
      label: t('tree.ctxNewGroup'),
      action: () => props.onNewGroup(groupId),
    },
    { label: t('tree.ctxShowAll'), action: () => props.onAllActivate() },
  ]

  /** 空白菜单条目（H1）：新建主机/新建分组按当前真实分组预置归属。 */
  const blankMenuEntries = (): ContextMenuEntry[] =>
    treeBlankMenuEntries(realContextGroupId)

  const groupMenu = (group: Group, e: React.MouseEvent<HTMLElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    openMenu(e.currentTarget, e.clientX, e.clientY, t('tree.menuGroup'), groupMenuEntries(group))
  }

  const bookmarkMenu = (bookmark: Bookmark, e: React.MouseEvent<HTMLElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    openMenu(
      e.currentTarget,
      e.clientX,
      e.clientY,
      t('tree.menuHost'),
      bookmarkMenuEntries(bookmark),
    )
  }

  /** 目录空白菜单（H1）：新建主机/新建分组按当前真实分组预置归属。 */
  const openBlankMenu = (trigger: HTMLElement, x: number, y: number): void => {
    openMenu(trigger, x, y, t('tree.menuBlank'), blankMenuEntries())
  }

  const blankMenu = (e: React.MouseEvent<HTMLDivElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    openBlankMenu(e.currentTarget, e.clientX, e.clientY)
  }

  /** 虚拟行（全部/收藏/未分组）菜单：与目录空白同源，但归属固定 null
   * （虚拟节点不是真实分组；修复复审 M3 的右键/键盘死区）。 */
  const openVirtualMenu = (trigger: HTMLElement, x: number, y: number): void => {
    openMenu(trigger, x, y, t('tree.menuBlank'), treeBlankMenuEntries(null))
  }

  /** 行 roving 停靠：默认仅「全部」行 Tab 可达；焦点行记录后随焦点移动。 */
  const rowTabIndex = (key: string): number => {
    if (rovingRow === null) return key === 'virtual:tree-all' ? 0 : -1
    return rovingRow === key ? 0 : -1
  }

  /** 行键盘入口：Enter/Space 执行主操作；Shift+F10 / ContextMenu 打开行菜单。
   * 仅在事件源为行本身时处理（行内按钮/输入保留原生激活）。 */
  const onRowKeyDown = (
    e: React.KeyboardEvent<HTMLElement>,
    primary: () => void,
    menu?: (trigger: HTMLElement, x: number, y: number) => void,
  ): void => {
    if (e.target !== e.currentTarget) return
    if (e.key === 'Enter' || e.key === ' ') {
      // 阻断全局 Enter（图签动作位）与 Space 原生滚动；单次执行行主操作。
      e.preventDefault()
      e.stopPropagation()
      primary()
      return
    }
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault()
      e.stopPropagation()
      if (menu !== undefined) {
        const anchor = rectAnchor(e.currentTarget)
        menu(e.currentTarget, anchor.x, anchor.y)
      }
    }
  }

  /** 树容器按键：空白区快捷键开空白菜单；行间 ArrowUp/Down 移动 roving 焦点。 */
  const onTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    const container = e.currentTarget
    const targetRow =
      e.target instanceof Element ? e.target.closest<HTMLElement>('[data-tree-row]') : null
    if (targetRow === null || !container.contains(targetRow)) {
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        e.preventDefault()
        e.stopPropagation()
        const anchor = rectAnchor(container)
        openBlankMenu(container, anchor.x, anchor.y)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        const first = container.querySelector<HTMLElement>('[data-tree-row]')
        if (first !== null) {
          first.focus()
          setRovingRow(first.dataset.treeRow ?? null)
        }
      }
      return
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    e.stopPropagation()
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-tree-row]'))
    if (rows.length === 0) return
    const index = rows.indexOf(targetRow)
    const delta = e.key === 'ArrowDown' ? 1 : -1
    const next = Math.min(rows.length - 1, Math.max(0, index + delta))
    const nextRow = rows[next]
    nextRow.focus()
    setRovingRow(nextRow.dataset.treeRow ?? null)
  }

  /** 焦点进入行时更新 roving 停靠（点击 tabIndex=-1 行也会聚焦）。 */
  const onTreeFocus = (e: React.FocusEvent<HTMLDivElement>): void => {
    const row =
      e.target instanceof Element ? e.target.closest<HTMLElement>('[data-tree-row]') : null
    if (row !== null && e.currentTarget.contains(row)) {
      setRovingRow(row.dataset.treeRow ?? null)
    }
  }

  /** 主机叶子（Round 5 方案 A，纯名称）：编号 + Server 图标 + 名称（ellipsis，
   * title = 名称 · 主机:端口）+ 状态点。地址全量信息由台账承载。 */
  const renderBookmark = (bookmark: Bookmark, depth: number): React.ReactNode => {
    const status: LedgerStatus = props.statusByBookmark?.get(bookmark.id) ?? 'unverified'
    // 未校验=无有意义状态，不渲染占位方块（Round 5 裁定）；断开=line 熄灭暗态。
    const dotClass =
      status === 'established'
        ? 'status-green'
        : status === 'negotiating'
          ? 'status-warn'
          : status === 'failed' || status === 'disconnected'
            ? 'status-danger'
            : 'status-line'
    return (
      <div
        key={bookmark.id}
        data-testid={`bookmark-${bookmark.id}`}
        data-tree-row={`bookmark:${bookmark.id}`}
        className={`tree-row tree-bookmark${selectedId === bookmark.id ? ' selected' : ''}`}
        style={{
          paddingLeft: ROW_BASE_PADDING + depth * INDENT_STEP,
          // 选中竖条定位到层级缩进起点左侧（components.css .tree-row.selected::before）。
          '--row-indent': `${ROW_BASE_PADDING + depth * INDENT_STEP}px`,
        } as CSSProperties}
        // roving tabindex（R4）：默认非 Tab 停靠，焦点进入后接管；可被菜单
        // 关闭回焦。Enter/Space = 单击选中，Shift+F10 = 行菜单。
        tabIndex={rowTabIndex(`bookmark:${bookmark.id}`)}
        onClick={() => props.onSelectBookmark(bookmark)}
        onDoubleClick={() => props.onConnectBookmark(bookmark)}
        onContextMenu={(e) => bookmarkMenu(bookmark, e)}
        onKeyDown={(e) =>
          onRowKeyDown(
            e,
            () => props.onSelectBookmark(bookmark),
            (trigger, x, y) =>
              openMenu(trigger, x, y, t('tree.menuHost'), bookmarkMenuEntries(bookmark)),
          )
        }
      >
        <Server size={14} strokeWidth={1.5} aria-hidden="true" className="tree-icon" />
        <span className="tree-name" title={`${bookmark.name} · ${bookmark.host}:${bookmark.port}`}>
          {bookmark.name}
        </span>
        {status !== 'unverified' && <span className={`ledger-status-dot ${dotClass}`} aria-hidden="true" />}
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

  const renderGroup = (group: Group, depth: number): React.ReactNode => {
    const expanded = !collapsedIds.has(group.id)
    const childGroups = childrenOf(group.id)
    const childBookmarks = bookmarksOf(group.id)
    const count = countByGroup.get(group.id) ?? 0
    return (
      <div key={group.id} data-testid={`group-${group.id}`} className="tree-branch tree-group">
        <div
          data-tree-row={`group:${group.id}`}
          className={`tree-row${contextGroupId === group.id ? ' context' : ''}`}
          style={{ paddingLeft: ROW_BASE_PADDING + depth * INDENT_STEP }}
          title={group.name}
          tabIndex={rowTabIndex(`group:${group.id}`)}
          // 点击分组 = 上下文/过滤 toggle（App 侧：同组再点解除过滤）。
          onClick={() => props.onGroupActivate(group)}
          onContextMenu={(e) => groupMenu(group, e)}
          onKeyDown={(e) =>
            onRowKeyDown(
              e,
              () => props.onGroupActivate(group),
              (trigger, x, y) =>
                openMenu(trigger, x, y, t('tree.menuGroup'), groupMenuEntries(group)),
            )
          }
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
          <span className="tree-name" title={group.name}>
            {group.name}
          </span>
          {/* 空分组显示 (0)——可发现性优先（复审 R5-closing 5，design-spec §3）。 */}
          <span className="tree-count">({count})</span>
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
              title={t('tree.ctxNewBookmark')}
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

  /** 「未分组」虚拟分组（Round 5 裁定：顶层不散落主机行）：group_id=null 的
   * 主机归入本组渲染（depth 1 缩进/辅助线/折叠同分组）；计数徽章、点击=
   * ungrouped 过滤 toggle、选中态同分组行；虚拟组本身不可删除/编辑（右键与
   * 键盘菜单同目录空白，归属固定 null）。 */
  const renderUngrouped = (): React.ReactNode => {
    const ungrouped = bookmarksOf(null)
    if (ungrouped.length === 0) return null
    const expanded = !collapsedIds.has(UNGROUPED_FILTER_ID)
    const count = ungrouped.length
    return (
      <div data-testid="tree-ungrouped" className="tree-branch tree-group">
        <div
          data-tree-row="ungrouped"
          className={`tree-row${contextGroupId === UNGROUPED_FILTER_ID ? ' context' : ''}`}
          title={t('tree.ungrouped')}
          tabIndex={rowTabIndex('ungrouped')}
          onClick={() => props.onUngroupedActivate()}
          onKeyDown={(e) =>
            onRowKeyDown(
              e,
              () => props.onUngroupedActivate(),
              (trigger, x, y) => openVirtualMenu(trigger, x, y),
            )
          }
          onContextMenu={(e) => {
            // 虚拟分组与目录空白同源菜单（归属 null）；阻断冒泡避免空白菜单二次打开。
            e.preventDefault()
            e.stopPropagation()
            openVirtualMenu(e.currentTarget, e.clientX, e.clientY)
          }}
        >
          <button
            type="button"
            className="tree-chevron"
            aria-expanded={expanded}
            aria-label={t('tree.toggleGroup')}
            title={t('tree.toggleGroup')}
            onClick={(e) => {
              e.stopPropagation()
              props.onToggleCollapse(UNGROUPED_FILTER_ID)
            }}
          >
            <ChevronRight size={14} strokeWidth={1.5} />
          </button>
          <Folder size={14} strokeWidth={1.5} aria-hidden="true" className="tree-icon" />
          <span className="tree-name">{t('tree.ungrouped')}</span>
          <span className="tree-count">({count})</span>
        </div>
        {expanded && (
          <div className="tree-children">
            <span aria-hidden="true" className="tree-guide" style={{ left: guideOffset(0) }} />
            {ungrouped.map((bookmark) => renderBookmark(bookmark, 1))}
          </div>
        )}
      </div>
    )
  }

  /** 置顶虚拟节点（Round 5）：全部 / 收藏——样式同分组行（.context 选中态），
   * 计数徽章同语法，点击上抛 App toggle（无折叠/无行内动作；右键与键盘菜单
   * 同目录空白，归属固定 null）。 */
  const renderVirtual = (props_: {
    testid: string
    icon: React.ReactNode
    iconActive: boolean
    label: string
    count: number
    active: boolean
    onActivate: () => void
  }): React.ReactNode => (
    <div
      data-testid={props_.testid}
      data-tree-row={`virtual:${props_.testid}`}
      className={`tree-row tree-virtual${props_.active ? ' context' : ''}`}
      title={props_.label}
      tabIndex={rowTabIndex(`virtual:${props_.testid}`)}
      onClick={props_.onActivate}
      onKeyDown={(e) =>
        onRowKeyDown(
          e,
          props_.onActivate,
          (trigger, x, y) => openVirtualMenu(trigger, x, y),
        )
      }
      onContextMenu={(e) => {
        // 置顶虚拟节点（全部/收藏）与目录空白同源菜单（归属 null）。
        e.preventDefault()
        e.stopPropagation()
        openVirtualMenu(e.currentTarget, e.clientX, e.clientY)
      }}
    >
      <span
        className={`tree-icon${props_.iconActive ? ' tree-icon-active' : ''}`}
        style={props_.iconActive ? { color: 'var(--accent)' } : undefined}
      >
        {props_.icon}
      </span>
      <span className="tree-name">{props_.label}</span>
      <span className="tree-count">({props_.count})</span>
    </div>
  )

  return (
    <aside className="tree-panel" style={{ width: props.width }}>
      <div className="tree-title">{t('tree.title')}</div>
      <div
        className="tree-scroll"
        data-testid="tree-root"
        // 空白区是明确的 Tab 停靠（R4）：Shift+F10/ContextMenu 打开空白菜单，
        // ArrowDown 进入首行；同时是空白右键菜单落点与关闭回焦目标。
        tabIndex={0}
        onContextMenu={blankMenu}
        onFocus={onTreeFocus}
        onKeyDown={onTreeKeyDown}
      >
        {renderVirtual({
          testid: 'tree-all',
          icon: <LayoutGrid size={14} strokeWidth={1.5} />,
          iconActive: contextGroupId === null,
          label: t('tree.all'),
          count: bookmarks.length,
          active: contextGroupId === null,
          onActivate: props.onAllActivate,
        })}
        {renderVirtual({
          testid: 'tree-favorites',
          icon: <Star size={14} strokeWidth={1.5} fill={contextGroupId === FAVORITES_FILTER_ID ? 'currentColor' : 'none'} />,
          iconActive: contextGroupId === FAVORITES_FILTER_ID,
          label: t('tree.favorites'),
          count: favoriteCount,
          active: contextGroupId === FAVORITES_FILTER_ID,
          onActivate: props.onFavoritesActivate,
        })}
        {renderVirtual({
          testid: 'tree-recent',
          icon: <Clock size={14} strokeWidth={1.5} />,
          iconActive: contextGroupId === RECENT_FILTER_ID,
          label: t('tree.recent'),
          count: recentCount,
          active: contextGroupId === RECENT_FILTER_ID,
          onActivate: () => props.onRecentActivate?.(),
        })}
        {childrenOf(null).map((group) => renderGroup(group, 0))}
        {renderUngrouped()}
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
        <div
          className="tree-row"
          role="button"
          tabIndex={0}
          onClick={() => props.onOpenKnownHosts()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              // Enter 激活本行即打开列表；阻断冒泡避免 App 全局 Enter
              // 同时执行图签动作位（E1 双触发）。
              e.stopPropagation()
              props.onOpenKnownHosts()
            }
          }}
        >
          <Fingerprint size={14} strokeWidth={1.5} />
          <span className="tree-name">{t('tree.knownHosts')}</span>
        </div>
      </div>
      <div className="tree-footer">
        {/* 新建主机/新建分组默认归入上下文真实分组：收藏/未分组哨兵、已删除
         * 分组与无过滤均回落未分组（与空白菜单同源，不把哨兵传给表单）。 */}
        <button
          type="button"
          className="btn"
          data-testid="tree-new-bookmark"
          onClick={() => props.onNewBookmark(realContextGroupId)}
        >
          <Plus size={14} strokeWidth={1.5} />
          {t('tree.newBookmark')}
        </button>
        <button
          type="button"
          className="btn"
          data-testid="tree-new-group"
          onClick={() => props.onNewGroup(realContextGroupId)}
        >
          <Plus size={14} strokeWidth={1.5} />
          {t('tree.newGroup')}
        </button>
      </div>
      <ContextMenu
        open={menu !== null}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        label={menu?.label}
        entries={menu?.entries ?? []}
        onClose={() => setMenu(null)}
        returnFocusRef={menuReturnRef}
        testId="tree-context-menu"
      />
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
