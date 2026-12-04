//! 命令面板（M2c Task 3）：搜索快捷命令并发送到活动会话。
//!
//! 结构：标题行 + 搜索框（combobox）+ 列表（listbox）+ 状态/错误 + 提示。
//! 键盘：↑/↓/Home/End 移动当前项，Enter 发送，Esc 关闭；Tab 由焦点陷阱
//! 限制在面板内。面板打开期间背景快捷键（Ctrl+N/T/W/Enter）不穿透。
//!
//! 发送契约（brief Task 3）：
//! - 点击/Enter 时快照活动 tab/pane/sessionId，仅 established（本机会话
//!   同样允许）；分屏只发活动 pane；
//! - 变量解析（语法 → 剪贴板一次 → 展开 → 多行 → 超长）在本组件内完成，
//!   任何错误保留面板并显示本地化原因，不发送半解析命令；
//! - 多行命令先确认（ConfirmDialog，摘要只含行数与目标，不含命令/剪贴板
//!   内容）；取消回面板；
//! - 发送前再次读取 workspace 状态，sessionId/pane 与快照不一致即拒绝，
//!   保证竞态下不写入其他会话；
//! - payload = 命令 + 单个 `\r`（存储已去末尾 CRLF，本层再次归一）；
//! - 成功由上层关闭面板并把焦点交还终端；失败保留面板（不吞错）。

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Search, X } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import OverlayBackdrop from '../../components/OverlayBackdrop'
import { useModalFocusTrap } from '../../components/useModalFocusTrap'
import { isUpdatePromptOpen } from '../../components/updatePromptGuard'
import { useWorkspace, type PaneStatus } from '../../stores/workspace'
import { writeSessionTextStrict } from '../terminal/session'
import {
  commandSummary,
  listQuickCommands,
  stripTrailingNewlines,
  type QuickCommand,
} from './quickCommands'
import {
  quickCommandVariableErrorKey,
  resolveQuickCommandVariables,
} from './quickCommandVariables'

/** 发送成功回执（上层据此关闭面板并回焦终端）。 */
export interface QuickCommandSentTarget {
  tabId: string
  paneId: string
  sessionId: string
}

export interface QuickCommandPanelProps {
  /** 是否打开；关闭即卸载并丢弃搜索/错误状态。 */
  open: boolean
  /** 关闭请求（Esc/背板/关闭按钮）。 */
  onClose: () => void
  /** 空态「打开管理器」入口（上层切换到快捷命令管理覆盖层）。 */
  onOpenManager: () => void
  /** 发送成功（上层关闭面板并聚焦该 pane 的终端）。 */
  onSent?: (target: QuickCommandSentTarget) => void
}

/** 命令面板：关闭即卸载，避免异步展开/错误状态跨会话残留。 */
export default function QuickCommandPanel({
  open,
  onClose,
  onOpenManager,
  onSent,
}: QuickCommandPanelProps) {
  if (!open) return null
  return (
    <QuickCommandPanelContent
      onClose={onClose}
      onOpenManager={onOpenManager}
      onSent={onSent}
    />
  )
}

interface SendTarget {
  tabId: string
  paneId: string
  sessionId: string | null
  status: PaneStatus
  title: string
  hostPort: string
}

/** 读取当前活动 tab/pane 快照（发送前再次调用，用于竞态校验）。 */
function readSendTarget(): SendTarget | null {
  const state = useWorkspace.getState()
  const tab = state.tabs.find((item) => item.id === state.activeTabId)
  if (tab === undefined) return null
  const pane = tab.panes.find((item) => item.id === tab.activePaneId)
  if (pane === undefined) return null
  return {
    tabId: tab.id,
    paneId: pane.id,
    sessionId: pane.sessionId,
    status: pane.status,
    title: pane.title,
    hostPort: pane.hostPort,
  }
}

interface PanelError {
  key: string
  params?: Record<string, string>
  /** 原始错误文本（title 展示；不进入可见正文）。 */
  detail?: string
}

type LoadState = 'loading' | 'ready' | 'error'

/** 多行确认请求（摘要只含行数与目标）。 */
interface ConfirmRequest {
  lineCount: number
  targetName: string
}

function targetDisplayName(
  target: SendTarget | null,
  fallback: string,
): string {
  if (target === null) return fallback
  if (target.title.trim() !== '') return target.title
  if (target.hostPort.trim() !== '') return target.hostPort
  return fallback
}

/** session_write 错误 → 本地化类别（原文仍进 title，不吞错）。 */
function sendFailureError(raw: unknown): PanelError {
  const detail =
    typeof raw === 'string'
      ? raw
      : raw instanceof Error
        ? raw.message
        : String(raw)
  if (detail.toLowerCase().includes('session not found')) {
    return { key: 'quickCommandPalette.sessionGone', detail }
  }
  return { key: 'quickCommandPalette.sendFailed', detail }
}

function QuickCommandPanelContent({
  onClose,
  onOpenManager,
  onSent,
}: Omit<QuickCommandPanelProps, 'open'>) {
  const { t } = useTranslation()
  const idSeed = useId()
  const titleId = `${idSeed}-title`
  const listId = `${idSeed}-list`
  const panelRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const aliveRef = useRef(true)
  const busyRef = useRef(false)
  const confirmResolveRef = useRef<((confirmed: boolean) => void) | null>(null)
  const onCloseRef = useRef(onClose)
  const onSentRef = useRef(onSent)
  useEffect(() => {
    onCloseRef.current = onClose
    onSentRef.current = onSent
  })

  const [loadState, setLoadState] = useState<LoadState>('loading')
  const [commands, setCommands] = useState<QuickCommand[]>([])
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [panelError, setPanelError] = useState<PanelError | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null)

  // 活动目标随 store 变化重算（禁用原因即时更新）；发送时仍以 getState()
  // 的二次读取为准。
  const tabs = useWorkspace((state) => state.tabs)
  const activeTabId = useWorkspace((state) => state.activeTabId)
  const target = useMemo<SendTarget | null>(() => {
    const tab = tabs.find((item) => item.id === activeTabId)
    if (tab === undefined) return null
    const pane = tab.panes.find((item) => item.id === tab.activePaneId)
    if (pane === undefined) return null
    return {
      tabId: tab.id,
      paneId: pane.id,
      sessionId: pane.sessionId,
      status: pane.status,
      title: pane.title,
      hostPort: pane.hostPort,
    }
  }, [activeTabId, tabs])

  const targetReason =
    target === null
      ? t('quickCommandPalette.disabledNoSession')
      : target.status !== 'established' || target.sessionId === null
        ? t('quickCommandPalette.disabledNotEstablished')
        : null
  const canSend = targetReason === null

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      // 面板在确认期间被卸载：解除挂起的确认 Promise（不应再发送）。
      confirmResolveRef.current?.(false)
      confirmResolveRef.current = null
    }
  }, [])

  const load = useCallback(async (): Promise<void> => {
    setLoadState('loading')
    setPanelError(null)
    try {
      const rows = await listQuickCommands()
      if (!aliveRef.current) return
      setCommands(rows)
      setActiveIndex(0)
      setLoadState('ready')
    } catch {
      if (!aliveRef.current) return
      setCommands([])
      setLoadState('error')
    }
  }, [])

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- 打开即读取存储（外部系统同步）
    void load()
  }, [load])

  // 初始焦点落搜索框；updatePrompt/alertdialog 打开时让出焦点与 Tab。
  useModalFocusTrap({
    open: true,
    panelRef,
    initialFocusRef: searchRef,
    yieldSelector: '.update-dialog, [role="alertdialog"]',
  })

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return commands
    return commands.filter(
      (item) =>
        item.name.toLowerCase().includes(needle) ||
        item.command.toLowerCase().includes(needle),
    )
  }, [commands, query])

  const clampedIndex = useMemo(() => {
    if (filtered.length === 0) return -1
    return Math.min(Math.max(activeIndex, 0), filtered.length - 1)
  }, [activeIndex, filtered.length])

  const activeCommand = clampedIndex >= 0 ? filtered[clampedIndex] : null
  const optionId = (commandId: string): string =>
    `${idSeed}-option-${commandId}`

  /** 请求关闭（busy 期间锁定，与表单写入同一纪律）。 */
  const requestClose = (): void => {
    if (busyRef.current) return
    onCloseRef.current()
  }

  /** 多行确认：Promise 化，ConfirmDialog 关闭后恢复面板焦点。 */
  const askMultilineConfirm = (request: ConfirmRequest): Promise<boolean> =>
    new Promise((resolve) => {
      confirmResolveRef.current = resolve
      setConfirmRequest(request)
    })

  const settleConfirm = (confirmed: boolean): void => {
    const resolve = confirmResolveRef.current
    confirmResolveRef.current = null
    setConfirmRequest(null)
    resolve?.(confirmed)
  }

  /** 发送主流程：快照 → 变量 → 多行确认 → 二次校验 → 单次写入。 */
  const sendCommand = async (command: QuickCommand): Promise<void> => {
    if (busyRef.current) return
    const snapshot = readSendTarget()
    if (snapshot === null) {
      setPanelError({ key: 'quickCommandPalette.disabledNoSession' })
      return
    }
    if (snapshot.status !== 'established' || snapshot.sessionId === null) {
      setPanelError({ key: 'quickCommandPalette.disabledNotEstablished' })
      return
    }
    const sessionId = snapshot.sessionId
    busyRef.current = true
    setBusy(true)
    setPanelError(null)
    try {
      const source = stripTrailingNewlines(command.command)
      const resolved = await resolveQuickCommandVariables(source)
      if (!aliveRef.current) return
      if (!resolved.ok) {
        setPanelError({
          key: quickCommandVariableErrorKey(resolved.error.code),
          params:
            resolved.error.position === undefined
              ? { name: resolved.error.name }
              : {
                  name: resolved.error.name,
                  position: String(resolved.error.position),
                },
        })
        return
      }
      if (resolved.value.multiline) {
        const confirmed = await askMultilineConfirm({
          lineCount: resolved.value.lineCount,
          targetName: targetDisplayName(
            snapshot,
            t('tabs.untitled'),
          ),
        })
        if (!aliveRef.current) return
        if (!confirmed) return
      }
      // 二次读取：会话在展开/确认期间切换、断开或关闭时拒绝发送。
      const current = readSendTarget()
      if (
        current === null ||
        current.tabId !== snapshot.tabId ||
        current.paneId !== snapshot.paneId ||
        current.sessionId !== sessionId ||
        current.status !== 'established'
      ) {
        setPanelError({ key: 'quickCommandPalette.targetChanged' })
        return
      }
      try {
        await writeSessionTextStrict(sessionId, `${resolved.value.text}\r`)
      } catch (raw: unknown) {
        if (!aliveRef.current) return
        setPanelError(sendFailureError(raw))
        return
      }
      if (!aliveRef.current) return
      onSentRef.current?.({
        tabId: snapshot.tabId,
        paneId: snapshot.paneId,
        sessionId,
      })
    } catch (raw: unknown) {
      // 兜底：变量求值/写入之外的意外失败同样可见（不吞错、保留面板）。
      if (!aliveRef.current) return
      setPanelError(sendFailureError(raw))
    } finally {
      busyRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  /** 面板 keydown：Esc 只关面板；Enter/Ctrl/Meta/Alt 不冒泡到全局快捷键。 */
  const onPanelKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      // alertdialog（多行确认）打开时 Esc 归确认对话框取消。
      if (document.querySelector('[role="alertdialog"]') !== null) return
      if (isUpdatePromptOpen()) return
      if (busyRef.current) return
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
      return
    }
    if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
      event.stopPropagation()
    }
  }

  /** 搜索框键盘：列表导航与 Enter 发送（IME 组合中让出）。 */
  const onSearchKeyDown = (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (filtered.length === 0) return
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setActiveIndex(
        (clampedIndex + delta + filtered.length) % filtered.length,
      )
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      if (filtered.length === 0) return
      setActiveIndex(event.key === 'Home' ? 0 : filtered.length - 1)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      if (activeCommand === null) return
      if (!canSend || busyRef.current) return
      void sendCommand(activeCommand)
    }
  }

  return (
    <>
      <OverlayBackdrop onCancel={requestClose} locked={busy}>
        <div
          ref={panelRef}
          className="overlay-panel quick-command-palette"
          data-testid="quick-command-palette"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-busy={busy || undefined}
          tabIndex={-1}
          onKeyDown={onPanelKeyDown}
        >
          <div className="quick-command-palette-header">
            <h2 className="overlay-title" id={titleId}>
              {t('quickCommandPalette.title')}
            </h2>
            <button
              type="button"
              className="icon-btn quick-command-palette-close"
              data-testid="quick-command-palette-close"
              aria-label={t('quickCommandPalette.close')}
              title={t('quickCommandPalette.close')}
              aria-disabled={busy || undefined}
              onClick={requestClose}
            >
              <X size={16} strokeWidth={1.5} />
            </button>
          </div>

          <div className="quick-command-palette-search">
            <Search size={14} strokeWidth={1.5} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              role="combobox"
              className="input quick-command-palette-search-input"
              aria-label={t('quickCommandPalette.searchLabel')}
              aria-expanded={loadState === 'ready' && filtered.length > 0}
              aria-autocomplete="list"
              aria-controls={listId}
              aria-activedescendant={
                activeCommand === null ? undefined : optionId(activeCommand.id)
              }
              placeholder={t('quickCommandPalette.searchPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              value={query}
              data-testid="quick-command-palette-search"
              onChange={(event) => {
                setQuery(event.target.value)
                setActiveIndex(0)
                setPanelError(null)
              }}
              onKeyDown={onSearchKeyDown}
            />
          </div>

          <div className="quick-command-palette-body">
            {loadState === 'loading' && (
              <p
                className="quick-command-palette-status"
                role="status"
                data-testid="quick-command-palette-loading"
              >
                {t('quickCommandPalette.loading')}
              </p>
            )}

            {loadState === 'error' && (
              <div className="quick-command-palette-error-row">
                <p
                  className="overlay-error"
                  role="alert"
                  data-testid="quick-command-palette-load-error"
                >
                  {t('quickCommandPalette.loadFailed')}
                </p>
                <button
                  type="button"
                  className="row-btn quick-command-palette-retry"
                  data-testid="quick-command-palette-retry"
                  onClick={() => void load()}
                >
                  {t('quickCommandPalette.retry')}
                </button>
              </div>
            )}

            {loadState === 'ready' && commands.length === 0 && (
              <div className="quick-command-palette-empty">
                <p data-testid="quick-command-palette-empty">
                  {t('quickCommandPalette.empty')}
                </p>
                <button
                  type="button"
                  className="row-btn quick-command-palette-open-manager"
                  data-testid="quick-command-palette-open-manager"
                  onClick={onOpenManager}
                >
                  {t('quickCommandPalette.emptyAction')}
                </button>
              </div>
            )}

            {loadState === 'ready' &&
              commands.length > 0 &&
              filtered.length === 0 && (
                <p
                  className="quick-command-palette-status"
                  data-testid="quick-command-palette-no-match"
                >
                  {t('quickCommandPalette.noMatch')}
                </p>
              )}

            {loadState === 'ready' && filtered.length > 0 && (
              <>
                {targetReason !== null && (
                  <p
                    className="quick-command-palette-note"
                    role="status"
                    data-testid="quick-command-palette-target-reason"
                  >
                    {targetReason}
                  </p>
                )}
                <ul
                  id={listId}
                  className="quick-command-palette-list"
                  role="listbox"
                  aria-label={t('quickCommandPalette.listLabel')}
                  data-testid="quick-command-palette-list"
                >
                  {filtered.map((item, index) => {
                    const active = index === clampedIndex
                    const disabled = !canSend || busy
                    const summary = commandSummary(item.command)
                    return (
                      <li
                        key={item.id}
                        className="quick-command-palette-item"
                        role="none"
                      >
                        <button
                          type="button"
                          id={optionId(item.id)}
                          role="option"
                          className="quick-command-palette-option"
                          aria-selected={active}
                          aria-current={active ? 'true' : undefined}
                          aria-disabled={disabled || undefined}
                          title={targetReason ?? undefined}
                          data-testid={`quick-command-option-${item.id}`}
                          onMouseEnter={() => setActiveIndex(index)}
                          onClick={() => {
                            if (!canSend || busyRef.current) return
                            void sendCommand(item)
                          }}
                        >
                          <span
                            className="quick-command-palette-name"
                            title={item.name}
                          >
                            {item.name}
                          </span>
                          <code
                            className="quick-command-palette-command"
                            title={summary}
                          >
                            {summary === ''
                              ? t('quickCommands.commandEmpty')
                              : summary}
                          </code>
                          {item.description !== null &&
                            item.description !== undefined &&
                            item.description !== '' && (
                              <span
                                className="quick-command-palette-description"
                                title={item.description}
                              >
                                {item.description}
                              </span>
                            )}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </>
            )}
          </div>

          {/* 固定底栏：错误不随列表滚动（F2），长列表下始终可见。 */}
          <footer className="quick-command-palette-footer">
            {panelError !== null && (
              <p
                className="overlay-error quick-command-palette-error"
                role="alert"
                title={panelError.detail}
                data-testid="quick-command-palette-error"
              >
                {t(panelError.key, panelError.params ?? {})}
              </p>
            )}
            <p className="quick-command-palette-hint">
              {busy
                ? t('quickCommandPalette.sending')
                : t('quickCommandPalette.hint')}
            </p>
          </footer>
        </div>
      </OverlayBackdrop>

      <ConfirmDialog
        open={confirmRequest !== null}
        title={t('quickCommandPalette.multilineTitle')}
        message={
          confirmRequest === null
            ? ''
            : t('quickCommandPalette.multilineMessage', {
                lines: confirmRequest.lineCount,
                target: confirmRequest.targetName,
              })
        }
        danger={false}
        confirmLabel={t('quickCommandPalette.multilineConfirm')}
        onCancel={() => settleConfirm(false)}
        onConfirm={() => settleConfirm(true)}
      />
    </>
  )
}
