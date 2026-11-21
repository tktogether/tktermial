//! 台账表（未连接态唯一主角，design-spec §3/§9）：七列
//! （编号/名称/主机:端口/认证/上次连接/状态/操作），表头常驻筛选框，
//! 行悬停浮现编辑/删除操作，选中行 = --sel 底 + 左缘 3px accent 竖条。
//! 状态列与图签状态格共享同一状态源（上层经 statusByBookmark 下发）。

import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Pencil, Trash2 } from 'lucide-react'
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
  /** id → 显示编号（目录遍历推导，与编号目录一致）。 */
  numbers: Map<string, string>
  /** credential id → 认证类别名（口令/密钥/—）。 */
  authLabels: Map<string, string>
  selectedId: string | null
  statusByBookmark: Map<string, LedgerStatus>
  onSelect: (bookmark: Bookmark) => void
  onEdit: (bookmark: Bookmark) => void
  onDelete: (bookmark: Bookmark) => void
}

export default function LedgerTable(props: LedgerTableProps) {
  const { t } = useTranslation()
  const { bookmarks, numbers, authLabels, selectedId, statusByBookmark } = props
  const [filter, setFilter] = useState('')

  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    const groupNameOf = (id: string | null): string =>
      id === null ? '' : (props.groups.find((g) => g.id === id)?.name ?? '')
    if (needle === '') return bookmarks
    return bookmarks.filter((b) => {
      const no = numbers.get(b.id) ?? ''
      return (
        no.toLowerCase().includes(needle) ||
        b.name.toLowerCase().includes(needle) ||
        `${b.host}:${b.port}`.toLowerCase().includes(needle) ||
        groupNameOf(b.group_id).toLowerCase().includes(needle)
      )
    })
  }, [bookmarks, filter, numbers, props.groups])

  return (
    <div className="ledger-wrap">
      <div className="ledger-filter">
        <input
          className="input"
          type="text"
          placeholder={t('ledger.filterPlaceholder')}
          aria-label={t('ledger.filterPlaceholder')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setFilter('')
          }}
        />
      </div>
      <div className="ledger-scroll">
        {rows.length === 0 ? (
          <div className="ledger-empty">{t('ledger.empty')}</div>
        ) : (
          <table className="ledger-table">
            <thead>
              <tr>
                <th style={{ width: 56 }}>{t('ledger.colNo')}</th>
                <th>{t('ledger.colName')}</th>
                <th>{t('ledger.colHost')}</th>
                <th style={{ width: 72 }}>{t('ledger.colAuth')}</th>
                <th style={{ width: 96 }}>{t('ledger.colLast')}</th>
                <th style={{ width: 64 }}>{t('ledger.colStatus')}</th>
                {/* 操作列无表头（§3） */}
                <th style={{ width: 80 }} aria-hidden="true" />
              </tr>
            </thead>
            <tbody>
              {rows.map((b) => {
                const status = statusByBookmark.get(b.id) ?? 'unverified'
                return (
                  <tr
                    key={b.id}
                    className={selectedId === b.id ? 'selected' : undefined}
                    data-testid={`ledger-${b.id}`}
                    onClick={() => props.onSelect(b)}
                  >
                    <td className="mono">{numbers.get(b.id)}</td>
                    <td>{b.name}</td>
                    <td className="mono">
                      {b.host}:{b.port}
                    </td>
                    <td className="mono">{b.credential_id !== null ? (authLabels.get(b.credential_id) ?? t('ledger.authNone')) : t('ledger.authNone')}</td>
                    <td className="mono">{t('ledger.noRecord')}</td>
                    <td>
                      <span
                        className={`ledger-status-dot ${STATUS_DOT_CLASS[status]}`}
                        role="img"
                        aria-label={status}
                        title={status}
                      />
                    </td>
                    <td>
                      <span className="ops">
                        <button
                          type="button"
                          className="row-btn"
                          aria-label={t('tree.ctxEdit')}
                          onClick={(e) => {
                            e.stopPropagation()
                            props.onEdit(b)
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
                            if (window.confirm(t('tree.confirmDeleteBookmark', { name: b.name }))) {
                              props.onDelete(b)
                            }
                          }}
                        >
                          <Trash2 size={14} strokeWidth={1.5} />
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
    </div>
  )
}
