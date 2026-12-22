//! 台账表（未连接态唯一主角，design-spec §3/§9）：七列
//! （编号/名称/主机:端口/认证/上次连接/状态/操作），表头常驻筛选框，
//! 行悬停浮现编辑/删除操作，选中行 = --sel 底 + 左缘 3px accent 竖条。
//! 状态列与图签状态格共享同一状态源（上层经 statusByBookmark 下发）。
//!
//! 列宽（polish：失衡修正）：table-layout fixed（CSS 承载）+ 名称列取剩余
//! 宽度、主机:端口列定宽——长名称/长主机不再把主机列值推到远端；名称/
//! 主机单元格 ellipsis + title（长名如粘贴的 ssh 命令串不再撑爆列）。
//!
//! 键盘动线（spec §7.1/§11，fix wave A4）：筛选框聚焦时 ↑/↓ 在筛选结果中
//! 移动选中行（选中即图签填充），Enter 接通选中行，Esc 清除筛选（§7.1）；
//! 台账行可聚焦（roving tabindex：选中行 tabIndex=0，其余 -1），行内
//! ↑/↓/Enter 同效——Tab 即可进入表格，键盘路径闭环。
//! 失败行（fix wave A5）：行首 2px danger 细线（tr.row-failed，CSS 承载）。
//! 删除确认（polish #3）：ConfirmDialog 替代 window.confirm，回调语义不变。
//!
//! 右键菜单（H1）：行菜单（连接/编辑/收藏切换/删除）与空白菜单（新建主机/
//! 新建分组/显示全部主机）统一走共享 ContextMenu；行内"更多"复用同一实现。
//! 菜单只挂表格滚动区，筛选输入框保留原生编辑菜单。
//!
//! 键盘入口（R4）：行 Shift+F10 / ContextMenu 键打开该行菜单（锚点=行矩形），
//! 空白滚动区可聚焦并以快捷键打开空白菜单；既有 ArrowUp/Down/Enter 与全局
//! Enter 阻断保持不变。"更多"按钮的 pointerdown+click 序列由 ContextMenu 的
//! 触发元素排除保证最终关闭（不再 pointerdown 关闭后 click 重开）。

import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Copy, MoreHorizontal, Pencil, Star, X } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import ContextMenu, { type ContextMenuEntry } from '../../components/ContextMenu'
import { writeClipboardText } from '../../features/terminal/clipboard'
import { formatLastConnected } from './time-format'
import type { Bookmark, Group } from './store'

/** 行状态（与图签状态格同源）。 */
export type LedgerStatus = 'unverified' | 'negotiating' | 'established' | 'failed' | 'disconnected'

const STATUS_DOT_CLASS: Record<LedgerStatus, string> = {
  unverified: 'status-line',
  negotiating: 'status-warn',
  established: 'status-green',
  failed: 'status-danger',
  disconnected: 'status-danger',
}

/** 打开中的菜单：行菜单记录主机 id，空白菜单只记锚点。 */
type LedgerMenu =
  | { kind: 'row'; id: string; x: number; y: number; fromMore: boolean }
  | { kind: 'blank'; x: number; y: number }

export interface LedgerTableProps {
  bookmarks: Bookmark[]
  groups: Group[]
  /** credential id → 认证类别名（口令/密钥）；缺失 id 显示"凭证已删除"。 */
  authLabels: Map<string, string>
  selectedId: string | null
  statusByBookmark: Map<string, LedgerStatus>
  /** 分组过滤（Round 4 续）：子树内分组 id 集合（含后代）；null=未过滤。
   * 与文本筛选叠加生效。 */
  groupFilterIds?: Set<string> | null
  /** 分组过滤根名称（chip 展示）。 */
  groupFilterName?: string
  /** 解除分组过滤（chip ✕ / 筛选框 Esc）。 */
  onClearGroupFilter?: () => void
  /** 收藏过滤（M1.1 吸收段：favoritesOnly=true 时仅显示 favorite 主机）。 */
  favoritesOnly?: boolean
  /** 未分组过滤（Round 5 裁定：ungroupedOnly=true 时仅显示 group_id=null 主机）。 */
  ungroupedOnly?: boolean
  /** 收藏星标 toggle（上抛完整书签，App 层 upsert 持久化）。 */
  onToggleFavorite?: (bookmark: Bookmark) => void
  /** 空白右键菜单的新建入口（H1）：groupId 由 App 按当前真实分组预置；
   * 收藏/未分组/无过滤时为 null。 */
  onNewBookmark?: (groupId: string | null) => void
  onNewGroup?: (parentId: string | null) => void
  /** 空白菜单预置归属分组 id（仅为真实分组；虚拟过滤为 null）。 */
  newItemGroupId?: string | null
  onSelect: (bookmark: Bookmark) => void
  /** 接通选中行（筛选框 Enter / 行 Enter；§7.1 键盘动线）。 */
  onConnect: (bookmark: Bookmark) => void
  onEdit: (bookmark: Bookmark) => void
  onDelete: (bookmark: Bookmark) => void
}

export default function LedgerTable(props: LedgerTableProps) {
  const { t } = useTranslation()
  const { bookmarks, authLabels, selectedId, statusByBookmark } = props
  const [filter, setFilter] = useState('')
  // 行元素引用表：键盘移动选中行后按 roving tabindex 跟随焦点。
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>())
  // 待确认删除（polish #3，UI 层状态）：确认后执行原 onDelete 回调。
  const [pendingDelete, setPendingDelete] = useState<Bookmark | null>(null)
  // 行/空白右键菜单（H1）：统一状态，`fromMore` 区分"更多"按钮入口（保留
  // `.ledger-more` 类与再次点击关闭）。
  const [menu, setMenu] = useState<LedgerMenu | null>(null)
  const menuReturnRef = useRef<HTMLElement | null>(null)
  // "更多"触发按钮：其 pointerdown/click 序列交给 toggleMoreMenu 处理，
  // ContextMenu 不把同一按钮当成外部点击（I2）。
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null)
  // 地址复制态（Round 5）：1.5s 后回落。
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copiedTimerRef = useRef<number | null>(null)

  /** 复制地址（Round 5）：写剪贴板 + "已复制"1.5s。 */
  const copyHost = (bookmark: Bookmark): void => {
    void writeClipboardText(`${bookmark.host}:${bookmark.port}`)
    setCopiedId(bookmark.id)
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500)
  }

  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    const groupNameOf = (id: string | null): string =>
      id === null ? '' : (props.groups.find((g) => g.id === id)?.name ?? '')
    // 分组过滤（Round 4 续）与文本筛选叠加：先按子树分组 id 过滤，再按文本。
    const scoped =
      props.groupFilterIds !== undefined && props.groupFilterIds !== null
        ? bookmarks.filter((b) => b.group_id !== null && props.groupFilterIds!.has(b.group_id))
        : bookmarks
    const favoritesScoped =
      props.favoritesOnly === true ? scoped.filter((b) => b.favorite) : scoped
    const ungroupedScoped =
      props.ungroupedOnly === true
        ? favoritesScoped.filter((b) => b.group_id === null)
        : favoritesScoped
    if (needle === '') return ungroupedScoped
    return ungroupedScoped.filter((b) => {
      return (
        b.name.toLowerCase().includes(needle) ||
        `${b.host}:${b.port}`.toLowerCase().includes(needle) ||
        groupNameOf(b.group_id).toLowerCase().includes(needle)
      )
    })
  }, [bookmarks, filter, props.groups, props.groupFilterIds, props.favoritesOnly, props.ungroupedOnly])

  /** 行菜单条目（H1）：连接/编辑/收藏切换/删除；收藏或删除确认沿用既有回调。 */
  const rowMenuEntries = (bookmark: Bookmark): ContextMenuEntry[] => [
    { label: t('tree.ctxConnect'), action: () => props.onConnect(bookmark) },
    { label: t('tree.ctxEdit'), action: () => props.onEdit(bookmark) },
    {
      label: bookmark.favorite ? t('tree.ctxUnfavorite') : t('tree.ctxFavorite'),
      action: () => props.onToggleFavorite?.(bookmark),
      disabled: props.onToggleFavorite === undefined,
    },
    {
      label: t('tree.ctxDelete'),
      danger: true,
      action: () => setPendingDelete(bookmark),
    },
  ]

  /** 空白菜单条目（H1）：新建主机/新建分组按当前真实分组预置；显示全部主机。 */
  const blankMenuEntries = (): ContextMenuEntry[] => [
    {
      label: t('tree.ctxNewBookmark'),
      action: () => props.onNewBookmark?.(props.newItemGroupId ?? null),
      disabled: props.onNewBookmark === undefined,
    },
    {
      label: t('tree.ctxNewGroup'),
      action: () => props.onNewGroup?.(props.newItemGroupId ?? null),
      disabled: props.onNewGroup === undefined,
    },
    {
      label: t('tree.ctxShowAll'),
      action: () => props.onClearGroupFilter?.(),
      disabled: props.onClearGroupFilter === undefined,
    },
  ]

  /** 打开行菜单（右键行/更多按钮共用）；来源元素记录用于关闭回焦。 */
  const openRowMenuAt = (
    bookmark: Bookmark,
    trigger: HTMLElement,
    x: number,
    y: number,
    fromMore: boolean,
  ): void => {
    menuReturnRef.current = trigger
    trigger.focus({ preventScroll: true })
    setMenu({ kind: 'row', id: bookmark.id, x, y, fromMore })
  }

  const openRowMenu = (
    bookmark: Bookmark,
    e: React.MouseEvent<HTMLElement>,
    fromMore: boolean,
  ): void => {
    e.preventDefault()
    e.stopPropagation()
    openRowMenuAt(bookmark, e.currentTarget, e.clientX, e.clientY, fromMore)
  }

  /** 行级指针手势守卫（H1-R4-2 复审）：事件源自行内按钮（连接/编辑/收藏/
   * 更多/复制）时不得冒泡成整行右键菜单或整行双击接通；单元格/文本等其余
   * 行内区域保持行行为。 */
  const fromInlineButton = (e: React.MouseEvent<HTMLElement>): boolean =>
    e.target instanceof Element && e.target.closest('button') !== null

  /** "更多"按钮：同钮再次点击关闭，其余情况切到该行菜单。pointerdown 与
   * click 都由 ContextMenu 的触发元素排除跳过，最终以本函数为准（I2）。 */
  const toggleMoreMenu = (
    bookmark: Bookmark,
    e: React.MouseEvent<HTMLButtonElement>,
  ): void => {
    e.preventDefault()
    e.stopPropagation()
    if (menu?.kind === 'row' && menu.id === bookmark.id && menu.fromMore) {
      moreTriggerRef.current = null
      setMenu(null)
      e.currentTarget.focus({ preventScroll: true })
      return
    }
    moreTriggerRef.current = e.currentTarget
    openRowMenuAt(bookmark, e.currentTarget, e.clientX, e.clientY, true)
  }

  /** 台账空白菜单（H1）：锚点与关闭回焦均为表格滚动区。 */
  const openBlankMenuAt = (trigger: HTMLElement, x: number, y: number): void => {
    menuReturnRef.current = trigger
    trigger.focus({ preventScroll: true })
    setMenu({ kind: 'blank', x, y })
  }

  const openBlankMenu = (e: React.MouseEvent<HTMLDivElement>): void => {
    e.preventDefault()
    e.stopPropagation()
    openBlankMenuAt(e.currentTarget, e.clientX, e.clientY)
  }

  /** 键盘菜单锚点：行/滚动区矩形左上 + 8px。 */
  const keyboardAnchor = (element: HTMLElement): { x: number; y: number } => {
    const rect = element.getBoundingClientRect()
    return { x: rect.left + 8, y: rect.top + Math.min(rect.height, 36) }
  }

  const menuBookmark =
    menu?.kind === 'row' ? (rows.find((bookmark) => bookmark.id === menu.id) ?? null) : null
  const menuEntries: ContextMenuEntry[] =
    menu?.kind === 'row'
      ? menuBookmark !== null
        ? rowMenuEntries(menuBookmark)
        : []
      : menu?.kind === 'blank'
        ? blankMenuEntries()
        : []
  const menuLabel =
    menu?.kind === 'row'
      ? t('ledger.menuRow')
      : menu?.kind === 'blank'
        ? t('ledger.menuBlank')
        : undefined

  /** roving tabindex：选中行；无选中（或选中行被过滤掉）时首行可 Tab，
   * 保证表格始终有一个键盘入口。 */
  const rovingRowId =
    selectedId !== null && rows.some((bookmark) => bookmark.id === selectedId)
      ? selectedId
      : (rows[0]?.id ?? null)

  /** 任一过滤生效（文本/分组/收藏/未分组）：空态显示"清除筛选"入口。 */
  const hasActiveFilter =
    filter.trim() !== '' ||
    (props.groupFilterIds !== undefined && props.groupFilterIds !== null) ||
    props.favoritesOnly === true ||
    props.ungroupedOnly === true

  /** 筛选结果内移动选中行（§7.1）：↑/↓ 相对当前选中行步进（无选中则
   * 分别取末行/首行，到边停住）；选中即上抛 onSelect（图签填充）。
   * moveFocus=true 时焦点随行（行内按键路径）；false 保持当前焦点
   * （筛选框路径，继续打字不受影响）。 */
  const moveSelection = (delta: 1 | -1, moveFocus: boolean): void => {
    if (rows.length === 0) return
    const index = rows.findIndex((b) => b.id === selectedId)
    const nextIndex =
      index === -1 ? (delta === 1 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, index + delta))
    if (nextIndex === index) return
    const next = rows[nextIndex]
    props.onSelect(next)
    if (moveFocus) rowRefs.current.get(next.id)?.focus()
  }

  /** Enter 接通：仅当选中行在筛选结果内（§7.1 Enter 接通选中行）。 */
  const connectSelected = (): void => {
    const selected = rows.find((b) => b.id === selectedId)
    if (selected !== undefined) props.onConnect(selected)
  }

  const onRowKeyDown = (e: React.KeyboardEvent, bookmark: Bookmark): void => {
    // 行级键盘只接管焦点在行本身时的按键（H1 R4-2）：行内按钮（连接/编辑/
    // 收藏/更多/复制）自行保留原生 Enter/Space 激活，方向键/菜单键也不得
    // 冒泡触发移动选中或行菜单、Enter 更不得触发行接通。
    if (e.target !== e.currentTarget) return
    // 菜单键只在行本身聚焦时接管。
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault()
      e.stopPropagation()
      const anchor = keyboardAnchor(e.currentTarget as HTMLElement)
      openRowMenuAt(bookmark, e.currentTarget as HTMLElement, anchor.x, anchor.y, false)
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveSelection(1, true)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveSelection(-1, true)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      // 阻断冒泡至 window 全局 Enter 处理器（App runTitleAction），避免
      // 行内接通与图签动作双触发一次按键开两会话。
      e.stopPropagation()
      props.onConnect(bookmark)
    }
  }

  /** 空白滚动区按键：焦点在容器本身时 Shift+F10/ContextMenu 打开空白菜单，
   * ArrowDown 进入首行（行内 Arrow 仍按既有逻辑移动选中）。 */
  const onScrollAreaKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget) return
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault()
      e.stopPropagation()
      const anchor = keyboardAnchor(e.currentTarget)
      openBlankMenuAt(e.currentTarget, anchor.x, anchor.y)
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      const first = rows[0]
      if (first !== undefined) {
        props.onSelect(first)
        rowRefs.current.get(first.id)?.focus()
      }
    }
  }

  return (
    <div className="ledger-wrap">
      <div className="ledger-filter">
        <input
          className="input"
          type="text"
          placeholder={t('ledger.filterPlaceholder')}
          aria-label={t('ledger.filterPlaceholder')}
          aria-controls="ledger-table-body"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setFilter('')
              // Esc 同时解除分组过滤（Round 4 续：Esc=恢复全表）。
              props.onClearGroupFilter?.()
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              moveSelection(1, false)
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              moveSelection(-1, false)
            } else if (e.key === 'Enter') {
              connectSelected()
            }
          }}
        />
        {/* 当前组面包屑（Round 5：可移除的解除入口；文本筛选叠加共存）。 */}
        {(props.groupFilterIds !== undefined && props.groupFilterIds !== null) ||
        props.favoritesOnly === true ||
        props.ungroupedOnly === true ? (
          <span className="filter-chip" data-testid="ledger-group-chip">
            {t('ledger.currentGroup', { name: props.groupFilterName ?? '' })}
            <button
              type="button"
              className="row-btn"
              aria-label={t('ledger.clearGroupFilter')}
              title={t('ledger.clearGroupFilter')}
              onClick={() => props.onClearGroupFilter?.()}
            >
              <X size={12} strokeWidth={1.5} />
            </button>
          </span>
        ) : null}
      </div>
      <div
        className="ledger-scroll"
        // 空白区是明确的 Tab 停靠：Shift+F10/ContextMenu 打开空白菜单；
        // 同时是空白右键菜单落点与关闭回焦目标。
        tabIndex={0}
        onContextMenu={openBlankMenu}
        onKeyDown={onScrollAreaKeyDown}
      >
        {rows.length === 0 ? (
          <div className="ledger-empty">
            <span>{hasActiveFilter ? t('ledger.emptyFiltered') : t('ledger.empty')}</span>
            {hasActiveFilter ? (
              <button
                type="button"
                className="btn ledger-empty-clear"
                onClick={() => {
                  // M4：一次清除文本筛选与分组/收藏/未分组过滤（父层同一
                  // groupFilterId 状态承载三种虚拟/分组过滤）。
                  setFilter('')
                  props.onClearGroupFilter?.()
                }}
              >
                {t('ledger.clearFilters')}
              </button>
            ) : null}
          </div>
        ) : (
          <table className="ledger-table">
            <thead>
              <tr>
                {/* 首列=名称（Round 5 续：编号系统移除）；min-width 保证完整显示。 */}
                <th style={{ minWidth: 160 }}>{t('ledger.colName')}</th>
                <th style={{ width: 180 }}>{t('ledger.colHost')}</th>
                <th style={{ width: 72 }}>{t('ledger.colAuth')}</th>
                <th style={{ width: 96 }}>{t('ledger.colLast')}</th>
                <th style={{ width: 64 }}>{t('ledger.colStatus')}</th>
                {/* 操作列无表头（§3） */}
                <th style={{ width: 168 }} aria-hidden="true" />
              </tr>
            </thead>
            <tbody id="ledger-table-body">
              {rows.map((b) => {
                const status = statusByBookmark.get(b.id) ?? 'unverified'
                const rowClass = [selectedId === b.id ? 'selected' : '', status === 'failed' ? 'row-failed' : '']
                  .filter(Boolean)
                  .join(' ')
                return (
                  <tr
                    key={b.id}
                    ref={(el) => {
                      if (el === null) {
                        rowRefs.current.delete(b.id)
                      } else {
                        rowRefs.current.set(b.id, el)
                      }
                    }}
                    className={rowClass === '' ? undefined : rowClass}
                    data-testid={`ledger-${b.id}`}
                    tabIndex={b.id === rovingRowId ? 0 : -1}
                    onClick={() => props.onSelect(b)}
                    // 双击直接连接（Round 9）：与行内"连接"按钮/图签"接通"
                    // 同一连接流（App connectBookmark 含代际守卫）。行内按钮
                    // 双击不接通（H1-R4-2 复审：按钮自身动作优先）。
                    onDoubleClick={(e) => {
                      if (fromInlineButton(e)) return
                      props.onConnect(b)
                    }}
                    // 行右键菜单（H1）：行内按钮右键不打开整行菜单，也不
                    // 冒泡成空白区菜单。App 的原生右键抑制在 window 冒泡阶段
                    // （App.tsx），本层 stopPropagation 会截断它，因此必须
                    // 先 preventDefault 阻止 WebView2 原生菜单（H1-R4-2 复审）。
                    onContextMenu={(e) => {
                      if (fromInlineButton(e)) {
                        e.preventDefault()
                        e.stopPropagation()
                        return
                      }
                      openRowMenu(b, e, false)
                    }}
                    onKeyDown={(e) => onRowKeyDown(e, b)}
                  >
                    <td title={b.name}>{b.name}</td>
                    <td className="mono">
                      <span className="host-cell" title={`${b.host}:${b.port}`}>
                        <span className="host-text">
                          {b.host}:{b.port}
                        </span>
                        <button
                          type="button"
                          className="copy-btn row-btn"
                          aria-label={t('ledger.copyHost')}
                          title={t('ledger.copyHost')}
                          onClick={(e) => {
                            e.stopPropagation()
                            copyHost(b)
                          }}
                        >
                          {copiedId === b.id ? (
                            <Check size={12} strokeWidth={1.5} />
                          ) : (
                            <Copy size={12} strokeWidth={1.5} />
                          )}
                        </button>
                        {copiedId === b.id && (
                          <span className="copied-hint" role="status">
                            {t('ledger.copied')}
                          </span>
                        )}
                      </span>
                    </td>
                    {/* 认证列（S2）：null=未配置（—）；非空但凭证库无此 id=
                     * 悬空引用，显示"凭证已删除"与未配置区分。 */}
                    <td className="mono">
                      {b.credential_id !== null
                        ? (authLabels.get(b.credential_id) ?? t('ledger.authDeleted'))
                        : t('ledger.authNone')}
                    </td>
                    <td className="mono" title={formatLastConnected(b.last_connected_at)}>
                      {formatLastConnected(b.last_connected_at)}
                    </td>
                    <td>
                      {/* 未校验=无有意义状态，不渲染占位方块（Round 5 裁定：
                       * 状态点仅在协商中/已建立/失败/断开出现）。 */}
                      {status !== 'unverified' && (
                        <span
                          className={`ledger-status-dot ${STATUS_DOT_CLASS[status]}`}
                          role="img"
                          aria-label={status}
                          title={status}
                        />
                      )}
                    </td>
                    <td className="ledger-ops-cell">
                      <span className="ops ops-actions">
                        <button
                          type="button"
                          className="btn btn-primary btn-row-connect"
                          aria-label={t('ledger.rowConnect')}
                          title={t('ledger.rowConnect')}
                          onClick={(e) => {
                            e.stopPropagation()
                            props.onConnect(b)
                          }}
                        >
                          {t('ledger.rowConnect')}
                        </button>
                        <button
                          type="button"
                          className="row-btn"
                          aria-label={t('tree.ctxEdit')}
                          title={t('tree.ctxEdit')}
                          onClick={(e) => {
                            e.stopPropagation()
                            props.onEdit(b)
                          }}
                        >
                          <Pencil size={14} strokeWidth={1.5} />
                        </button>
                        <button
                          type="button"
                          className="row-btn star-btn"
                          aria-label={t('tree.favorites')}
                          aria-pressed={b.favorite}
                          title={t('tree.favorites')}
                          onClick={(e) => {
                            e.stopPropagation()
                            props.onToggleFavorite?.(b)
                          }}
                        >
                          <Star
                            size={14}
                            strokeWidth={1.5}
                            fill={b.favorite ? 'var(--accent)' : 'none'}
                            color={b.favorite ? 'var(--accent)' : 'var(--dim-strong)'}
                          />
                        </button>
                        <button
                          type="button"
                          className="row-btn"
                          aria-label={t('ledger.rowMore')}
                          title={t('ledger.rowMore')}
                          onClick={(e) => {
                            // 近右/下窗沿翻转由共享 ContextMenu 统一处理。
                            toggleMoreMenu(b, e)
                          }}
                        >
                          <MoreHorizontal size={14} strokeWidth={1.5} />
                        </button>
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
      <ContextMenu
        open={menu !== null && menuEntries.length > 0}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        entries={menuEntries}
        onClose={() => setMenu(null)}
        returnFocusRef={menuReturnRef}
        // "更多"入口：同一按钮的 pointerdown/click 不触发外部关闭（I2）。
        ignorePointerDownRef={
          menu?.kind === 'row' && menu.fromMore ? moreTriggerRef : undefined
        }
        label={menuLabel}
        className={menu?.kind === 'row' && menu.fromMore ? 'ledger-more' : undefined}
        testId={menu?.kind === 'blank' ? 'ledger-blank-menu' : 'ledger-row-menu'}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('confirm.deleteTitle')}
        message={pendingDelete !== null ? t('tree.confirmDeleteBookmark', { name: pendingDelete.name }) : ''}
        danger
        onConfirm={() => {
          const target = pendingDelete
          setPendingDelete(null)
          if (target !== null) props.onDelete(target)
        }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  )
}
