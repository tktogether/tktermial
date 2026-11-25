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
//! 右键菜单（H1）：目录空白 / 主机行 / 分组行统一走共享 ContextMenu（键盘、
//! 外部点击、窗沿翻转、关闭回焦）；主机行菜单 = 连接/编辑/收藏切换/删除，
//! 空白菜单 = 新建主机/新建分组/显示全部主机（归属按当前真实分组预置）。

import { useMemo, useRef, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ChevronRight,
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
import { FAVORITES_FILTER_ID, UNGROUPED_FILTER_ID } from './workspace-prefs'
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
  const treeScrollRef = useRef<HTMLDivElement>(null)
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

  const groupMenu = (group: Group, e: React.MouseEvent<HTMLElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    openMenu(e.currentTarget, e.clientX, e.clientY, t('tree.menuGroup'), [
      { label: t('tree.ctxNewBookmark'), action: () => props.onNewBookmark(group.id) },
      { label: t('tree.ctxNewGroup'), action: () => props.onNewGroup(group.id) },
      { label: t('tree.ctxEditGroup'), action: () => props.onEditGroup(group) },
      {
        label: t('tree.ctxDeleteGroup'),
        danger: true,
        action: () => confirmDeleteGroup(group),
      },
    ])
  }

  /** 主机行菜单（H1）：连接/编辑/收藏切换/删除；收藏回调缺失时置灰。 */
  const bookmarkMenu = (bookmark: Bookmark, e: React.MouseEvent<HTMLElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    openMenu(e.currentTarget, e.clientX, e.clientY, t('tree.menuHost'), [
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
    ])
  }

  /** 目录空白菜单（H1）：新建主机/新建分组按当前真实分组预置归属。 */
  const blankMenu = (e: React.MouseEvent<HTMLDivElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    openMenu(e.currentTarget, e.clientX, e.clientY, t('tree.menuBlank'), [
      {
        label: t('tree.ctxNewBookmark'),
        action: () => props.onNewBookmark(realContextGroupId),
      },
      {
        label: t('tree.ctxNewGroup'),
        action: () => props.onNewGroup(realContextGroupId),
      },
      { label: t('tree.ctxShowAll'), action: () => props.onAllActivate() },
    ])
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
        className={`tree-row tree-bookmark${selectedId === bookmark.id ? ' selected' : ''}`}
        style={{
          paddingLeft: ROW_BASE_PADDING + depth * INDENT_STEP,
          // 选中竖条定位到层级缩进起点左侧（components.css .tree-row.selected::before）。
          '--row-indent': `${ROW_BASE_PADDING + depth * INDENT_STEP}px`,
        } as CSSProperties}
        // tabIndex=-1：可被右键菜单关闭后回焦，不增加 Tab 停靠点。
        tabIndex={-1}
        onClick={() => props.onSelectBookmark(bookmark)}
        onDoubleClick={() => props.onConnectBookmark(bookmark)}
        onContextMenu={(e) => bookmarkMenu(bookmark, e)}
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
          className={`tree-row${contextGroupId === group.id ? ' context' : ''}`}
          style={{ paddingLeft: ROW_BASE_PADDING + depth * INDENT_STEP }}
          title={group.name}
          tabIndex={-1}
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
   * ungrouped 过滤 toggle、选中态同分组行；虚拟组本身不可删除/编辑/新建。 */
  const renderUngrouped = (): React.ReactNode => {
    const ungrouped = bookmarksOf(null)
    if (ungrouped.length === 0) return null
    const expanded = !collapsedIds.has(UNGROUPED_FILTER_ID)
    const count = ungrouped.length
    return (
      <div data-testid="tree-ungrouped" className="tree-branch tree-group">
        <div
          className={`tree-row${contextGroupId === UNGROUPED_FILTER_ID ? ' context' : ''}`}
          title={t('tree.ungrouped')}
          onClick={() => props.onUngroupedActivate()}
          onContextMenu={(e) => {
            // 虚拟分组无应用内菜单；阻断冒泡避免命中目录空白菜单。
            e.preventDefault()
            e.stopPropagation()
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
   * 计数徽章同语法，点击上抛 App toggle（无折叠/无右键/无行内动作）。 */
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
      className={`tree-row tree-virtual${props_.active ? ' context' : ''}`}
      title={props_.label}
      onClick={props_.onActivate}
      onContextMenu={(e) => {
        // 置顶虚拟节点（全部/收藏）无应用内菜单；阻断冒泡到目录空白。
        e.preventDefault()
        e.stopPropagation()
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
        ref={treeScrollRef}
        className="tree-scroll"
        data-testid="tree-root"
        // 空白右键菜单的落点与关闭回焦目标；不增加 Tab 停靠点。
        tabIndex={-1}
        onContextMenu={blankMenu}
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
        {/* 新建主机默认归入上下文分组：点过某分组行后该组即归属上下文；
         * 无上下文时归未分组（表单内可改）。 */}
        <button type="button" className="btn" onClick={() => props.onNewBookmark(contextGroupId)}>
          <Plus size={14} strokeWidth={1.5} />
          {t('tree.newBookmark')}
        </button>
        <button type="button" className="btn" onClick={() => props.onNewGroup(null)}>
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
