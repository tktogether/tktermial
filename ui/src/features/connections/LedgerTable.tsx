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

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Copy, MoreHorizontal, Pencil, Star, X } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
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
  // 行级"更多"下拉（Round 5）：行 id + 屏幕坐标；Esc/外部点击关闭。
  const [moreMenu, setMoreMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  // 地址复制态（Round 5）：1.5s 后回落。
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copiedTimerRef = useRef<number | null>(null)

  // 下拉打开期间：Esc / 点击外部关闭。
  useEffect(() => {
    if (moreMenu === null) return
    const close = (): void => setMoreMenu(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('click', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [moreMenu])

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
      <div className="ledger-scroll">
        {rows.length === 0 ? (
          <div className="ledger-empty">{t('ledger.empty')}</div>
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
                    tabIndex={selectedId === b.id ? 0 : -1}
                    onClick={() => props.onSelect(b)}
                    // 双击直接连接（Round 9）：与行内"连接"按钮/图签"接通"
                    // 同一连接流（App connectBookmark 含代际守卫）。
                    onDoubleClick={() => props.onConnect(b)}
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
                    <td>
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
                            color={b.favorite ? 'var(--accent)' : 'var(--line)'}
                          />
                        </button>
                        <button
                          type="button"
                          className="row-btn"
                          aria-label={t('ledger.rowMore')}
                          title={t('ledger.rowMore')}
                          onClick={(e) => {
                            e.stopPropagation()
                            // 复审 R5-closing 3：近右窗沿时向左翻转弹出。
                            const flip = e.clientX + 140 > window.innerWidth
                            const x = flip ? window.innerWidth - 148 : e.clientX
                            setMoreMenu((prev) =>
                              prev?.id === b.id ? null : { id: b.id, x, y: e.clientY },
                            )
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
      {moreMenu !== null && (
        <div
          className="ctx-menu ledger-more"
          style={{ left: moreMenu.x, top: moreMenu.y, zIndex: 60 }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            type="button"
            className="ctx-item danger"
            onClick={() => {
              setMoreMenu(null)
              const target = rows.find((b) => b.id === moreMenu.id)
              if (target !== undefined) setPendingDelete(target)
            }}
          >
            {t('tree.ctxDelete')}
          </button>
        </div>
      )}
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
