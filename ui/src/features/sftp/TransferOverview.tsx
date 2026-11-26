//! 全局传输总览模态（F3 Task 2）。
//!
//! - 由 App 主窗 header 入口打开（popout 不渲染入口）；关闭不影响页签、
//!   会话或传输任务；
//! - 标题“传输总览” + 主机筛选（全部 / 有任务的主机 / 未知主机）：主机
//!   列表来自当前 items 与历史记录中出现的 hostId，名称映射 App 传入的
//!   bookmarks；hostId=null 或未找到书签显示“未知主机 / 会话 <id>”（不显示
//!   凭证/地址等敏感信息）；同名书签与未知主机选项追加短 id 区分（M1）；
//! - 内容复用 `TransferQueue mode="overview"`（始终展开、活动/历史、筛选、
//!   保留设置、单条删除与全局清空）；逐项动作与恢复门控沿用队列实现；
//! - 打开时挂载 overview 队列并触发一次 `reconcile()`（关闭卸载，避免重复
//!   订阅）；
//! - 共享 `useSftpConflictQueue` + `ConflictDialog`：retry/resume/restore
//!   的目标冲突在本模态内逐条处理，并按 sessionId 回推只读主机标签（M4）；
//!   确认/冲突对话框打开时 Esc 归上层对话框，不关闭总览；
//! - 键盘/焦点：role=dialog + aria-modal + aria-labelledby；初始焦点落关闭
//!   按钮；Esc 关闭；Tab/Shift+Tab 在模态内循环，焦点离开/失焦到 body 时
//!   收回（I1）；指纹/确认/冲突 alertdialog 打开时让出焦点与 Tab（M2）；
//!   背板仅在按下与释放都在层外时关闭（拖动选择文字划出面板不会误关）；
//!   关闭后焦点回到打开入口。

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import OverlayBackdrop from '../../components/OverlayBackdrop'
import ConflictDialog from './ConflictDialog'
import TransferQueue, { type TransferQueueHostFilter } from './TransferQueue'
import { useSftpConflictQueue } from './useSftpConflictQueue'
import { useTransferHistoryStore } from './transferHistory'
import { useTransferStore } from './transferStore'
import { isUpdatePromptOpen } from '../update/updateStore'

/** App 传入的最小书签映射（只含 id/name，不含凭证或地址）。 */
export interface TransferOverviewBookmark {
  id: string
  name: string
}

export interface TransferOverviewProps {
  open: boolean
  onClose: () => void
  bookmarks: readonly TransferOverviewBookmark[]
  /** 受控主机筛选（undefined=使用内部状态；null=全部）。 */
  hostFilter?: TransferQueueHostFilter
  /** 筛选变化回调（受控/非受控都会调用）。 */
  onHostFilterChange?: (filter: TransferQueueHostFilter) => void
}

/** 主机筛选 select 的哨兵值（hostId 使用 `host:` 前缀避免与哨兵冲突）。 */
const FILTER_ALL = 'all'
const FILTER_UNKNOWN = 'unknown'
const HOST_VALUE_PREFIX = 'host:'

/** 模态内可聚焦控件（Tab 循环；排除禁用与显式 tabindex=-1）。 */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), select:not([disabled]), textarea:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

/** 同名书签/未知主机的短 id 后缀（筛选选项去重；不用于行内主机标签）。 */
function shortHostId(hostId: string): string {
  return hostId.length <= 8 ? hostId : hostId.slice(0, 8)
}

/** 当前 items 中出现的主机签名（hostId + 代表 sessionId；进度变化不影响）。 */
function itemsHostSignature(
  items: ReadonlyArray<{ hostId: string | null; sessionId: number }>,
): string {
  const seen = new Set<string>()
  for (const item of items) {
    if (item.hostId === null) continue
    seen.add(JSON.stringify([item.hostId, item.sessionId]))
  }
  return [...seen].sort().join('\u0001')
}

function historyHostSignature(
  records: ReadonlyArray<{ hostId: string | null; sessionId: number }>,
): string {
  return itemsHostSignature(records)
}

/** 解析主机签名（坏值跳过；签名由本组件 JSON 编码，控制字符不会裸现）。 */
function parseHostSignature(signature: string): Array<[string, number]> {
  if (signature === '') return []
  const result: Array<[string, number]> = []
  for (const chunk of signature.split('\u0001')) {
    try {
      const parsed: unknown = JSON.parse(chunk)
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === 'string' &&
        typeof parsed[1] === 'number'
      ) {
        result.push([parsed[0], parsed[1]])
      }
    } catch {
      // 忽略异常签名（不阻断总览）。
    }
  }
  return result
}

function filterSelectValue(filter: TransferQueueHostFilter): string {
  if (filter === null) return FILTER_ALL
  if (filter === 'unknown') return FILTER_UNKNOWN
  return `${HOST_VALUE_PREFIX}${filter}`
}

function filterFromSelectValue(value: string): TransferQueueHostFilter {
  if (value === FILTER_ALL) return null
  if (value === FILTER_UNKNOWN) return 'unknown'
  if (value.startsWith(HOST_VALUE_PREFIX)) {
    return value.slice(HOST_VALUE_PREFIX.length)
  }
  return null
}

export default function TransferOverview(props: TransferOverviewProps) {
  // 关闭即卸载内部对话框：冲突队列随组件卸载按 skip 收尾，避免关闭后
  // 到达的冲突请求悬挂；主机签名订阅也只在打开期间存在。
  if (!props.open) return null
  return <TransferOverviewDialog {...props} />
}

function TransferOverviewDialog({
  open,
  onClose,
  bookmarks,
  hostFilter,
  onHostFilterChange,
}: TransferOverviewProps) {
  const { t } = useTranslation()
  const [internalFilter, setInternalFilter] = useState<TransferQueueHostFilter>(
    null,
  )
  const effectiveFilter =
    hostFilter === undefined ? internalFilter : hostFilter
  const idSeed = useId()
  const titleId = `${idSeed}-title`
  const filterId = `${idSeed}-host-filter`
  const closeRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)

  // 签名订阅只随主机/会话集合变化（10Hz 进度不触发总览重渲染）。
  const activeHostSignature = useTransferStore((state) =>
    itemsHostSignature(state.items),
  )
  const historyHostSignatureValue = useTransferHistoryStore((state) =>
    historyHostSignature(state.records),
  )

  useEffect(() => {
    onCloseRef.current = onClose
  })

  const bookmarkNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const bookmark of bookmarks) map.set(bookmark.id, bookmark.name)
    return map
  }, [bookmarks])

  /** 主机展示名：bookmark 名称；未知/无归属显示“未知主机 / 会话 <id>”。 */
  const labelFor = useCallback(
    (hostId: string | null, sessionId: number): string => {
      if (hostId !== null) {
        const name = bookmarkNames.get(hostId)
        if (name !== undefined) return name
      }
      return t('transfer.unknownHostSession', { session: sessionId })
    },
    [bookmarkNames, t],
  )

  const unknownOptionLabel = t('transfer.overviewHostUnknown')

  /** 冲突请求仅有 sessionId：按 items 或活跃 host 登记回推主机标签（M4）。
   * 找不到归属时显示“未知主机 / 会话 <id>”，仍不展示凭证。 */
  const labelForSession = useCallback(
    (sessionId: number): string => {
      const state = useTransferStore.getState()
      const item = state.items.find((entry) => entry.sessionId === sessionId)
      if (item !== undefined) return labelFor(item.hostId, sessionId)
      for (const [hostId, sessions] of Object.entries(
        state.activeHostSessions,
      )) {
        if (sessions.includes(sessionId)) return labelFor(hostId, sessionId)
      }
      return labelFor(null, sessionId)
    },
    [labelFor],
  )

  const hostOptions = useMemo(() => {
    const byHost = new Map<string, number>()
    for (const [hostId, sessionId] of [
      ...parseHostSignature(activeHostSignature),
      ...parseHostSignature(historyHostSignatureValue),
    ]) {
      if (!byHost.has(hostId)) byHost.set(hostId, sessionId)
    }
    const entries = [...byHost.entries()].map(([hostId, sessionId]) => ({
      hostId,
      label: labelFor(hostId, sessionId),
    }))
    // 同名书签追加短 id；与“未知主机（无归属）”哨兵同名的真实书签同样
    // 追加短 id，保证筛选选项可区分（M1）。
    const counts = new Map<string, number>()
    for (const entry of entries) {
      counts.set(entry.label, (counts.get(entry.label) ?? 0) + 1)
    }
    return entries
      .map((entry) => ({
        value: `${HOST_VALUE_PREFIX}${entry.hostId}`,
        label:
          (counts.get(entry.label) ?? 0) > 1 ||
          entry.label === unknownOptionLabel
            ? `${entry.label} · ${shortHostId(entry.hostId)}`
            : entry.label,
      }))
      .sort((left, right) => left.label.localeCompare(right.label))
  }, [
    activeHostSignature,
    historyHostSignatureValue,
    labelFor,
    unknownOptionLabel,
  ])

  // 受控筛选指向已无任务的主机时保留该选项，避免 select 值失效。
  const selectedHost =
    effectiveFilter !== null && effectiveFilter !== 'unknown'
      ? effectiveFilter
      : null
  const selectedHostMissing =
    selectedHost !== null &&
    !hostOptions.some(
      (option) => option.value === `${HOST_VALUE_PREFIX}${selectedHost}`,
    )
  const selectedHostName =
    selectedHost === null ? undefined : bookmarkNames.get(selectedHost)
  const selectedHostLabel =
    selectedHost === null
      ? ''
      : selectedHostName !== undefined &&
          selectedHostName !== unknownOptionLabel
        ? selectedHostName
        : `${unknownOptionLabel} · ${shortHostId(selectedHost)}`
  const options = selectedHostMissing
    ? [
        ...hostOptions,
        {
          value: `${HOST_VALUE_PREFIX}${selectedHost}`,
          label: selectedHostLabel,
        },
      ]
    : hostOptions

  const setFilter = useCallback(
    (next: TransferQueueHostFilter): void => {
      setInternalFilter(next)
      onHostFilterChange?.(next)
    },
    [onHostFilterChange],
  )

  const onFilterChange = (event: ChangeEvent<HTMLSelectElement>): void => {
    setFilter(filterFromSelectValue(event.target.value))
  }

  // 打开：记录入口焦点、初始焦点落关闭按钮，并做焦点 containment（I1）：
  // - Tab/Shift+Tab 在模态内首尾循环；焦点落到 body/面板外时下一次 Tab
  //   立即回到面板；
  // - 指纹/确认/冲突 alertdialog 打开时让出焦点与 Tab（M2），不抢回隐藏层。
  // 关闭时先解除 containment，再把焦点归还入口。
  useEffect(() => {
    if (!open) return
    const opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    let active = true

    const focusableElements = (): HTMLElement[] => {
      const panel = panelRef.current
      if (panel === null) return []
      return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    }
    const focusFirst = (): void => {
      const first = closeRef.current ?? focusableElements()[0] ?? panelRef.current
      first?.focus()
    }
    const onFocusIn = (event: FocusEvent): void => {
      if (!active) return
      // alertdialog（指纹/确认/冲突）或系统级更新提示拥有焦点时不得抢回。
      if (isUpdatePromptOpen()) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      const panel = panelRef.current
      const target = event.target
      if (panel !== null && target instanceof Node && !panel.contains(target)) {
        focusFirst()
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab') return
      // alertdialog 自己处理 Tab；总览不拦截。
      if (isUpdatePromptOpen()) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      const items = focusableElements()
      if (items.length === 0) {
        event.preventDefault()
        panelRef.current?.focus()
        return
      }
      const current = document.activeElement
      const index = current instanceof HTMLElement ? items.indexOf(current) : -1
      if (index === -1) {
        event.preventDefault()
        ;(event.shiftKey ? items[items.length - 1] : items[0]).focus()
        return
      }
      if (event.shiftKey && index === 0) {
        event.preventDefault()
        items[items.length - 1].focus()
      } else if (!event.shiftKey && index === items.length - 1) {
        event.preventDefault()
        items[0].focus()
      }
    }
    // 焦点被移除/失焦到 body（relatedTarget=null）时立即回到面板；在同面板
    // 内正常切换（relatedTarget 在面板内）不干预。
    const onFocusOut = (event: FocusEvent): void => {
      if (!active) return
      if (isUpdatePromptOpen()) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      if (event.relatedTarget !== null) return
      focusFirst()
    }

    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    // capture：焦点在面板外（body）时也先于默认 Tab 顺序处理。
    window.addEventListener('keydown', onKeyDown, true)
    // 已有 alertdialog 或更新提示（如异步打开）时不得抢其初始焦点。
    if (
      !isUpdatePromptOpen() &&
      document.querySelector('[role="alertdialog"]') === null
    ) {
      focusFirst()
    }
    return () => {
      active = false
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      window.removeEventListener('keydown', onKeyDown, true)
      opener?.focus()
    }
  }, [open])

  // Esc 关闭：确认/冲突对话框打开时归上层（不关闭总览）。
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (isUpdatePromptOpen()) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      event.preventDefault()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  // 全局快捷键（App 的 Enter/Ctrl+N/Ctrl+T…）不穿透模态；Esc/Tab 保留。
  const onDialogKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
      event.stopPropagation()
    }
  }

  const { conflictCurrent, handleConflict, settleConflict } =
    useSftpConflictQueue()

  const conflictHostLabel =
    conflictCurrent === null
      ? undefined
      : labelForSession(conflictCurrent.job.session_id)

  if (!open) return null

  return (
    <>
      <OverlayBackdrop onCancel={onClose}>
        <div
          ref={panelRef}
          className="overlay-panel transfer-overview"
          data-testid="transfer-overview"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          onKeyDown={onDialogKeyDown}
        >
          <div className="transfer-overview-header">
            <h2 className="overlay-title" id={titleId}>
              {t('transfer.overviewTitle')}
            </h2>
            <button
              ref={closeRef}
              type="button"
              className="icon-btn transfer-overview-close"
              data-testid="transfer-overview-close"
              aria-label={t('transfer.overviewClose')}
              title={t('transfer.overviewClose')}
              onClick={onClose}
            >
              <X size={16} strokeWidth={1.5} />
            </button>
          </div>
          <div className="transfer-overview-filter">
            <label
              className="transfer-overview-filter-label"
              htmlFor={filterId}
            >
              {t('transfer.overviewHostFilter')}
            </label>
            <select
              id={filterId}
              className="transfer-overview-select"
              data-testid="transfer-overview-host-filter"
              value={filterSelectValue(effectiveFilter)}
              onChange={onFilterChange}
            >
              <option value={FILTER_ALL}>{t('transfer.overviewHostAll')}</option>
              {options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
              <option value={FILTER_UNKNOWN}>{unknownOptionLabel}</option>
            </select>
          </div>
          <div className="transfer-overview-body">
            <TransferQueue
              mode="overview"
              hostFilter={effectiveFilter}
              hostLabel={labelFor}
              onConflict={handleConflict}
            />
          </div>
        </div>
      </OverlayBackdrop>
      {conflictCurrent !== null && (
        <ConflictDialog
          key={conflictCurrent.id}
          open
          hostLabel={conflictHostLabel}
          targetPath={
            conflictCurrent.job.direction === 'upload'
              ? conflictCurrent.job.remote_path
              : conflictCurrent.job.local_path
          }
          renameCandidate={conflictCurrent.renameCandidate}
          onResolve={(strategy) => settleConflict(conflictCurrent, strategy)}
        />
      )}
    </>
  )
}