//! 终端视图：xterm.js 终端本体（渲染回退 + 会话 IPC 绑定 + 生命周期管理
//! + 断线横幅与重连）。
//!
//! 职责边界（Task 9/10）：只做终端本体与会话通路——页签/图签/书签树在
//! T11/T12。会话由上层经 session_open 打开后以 `sessionId` 传入；本组件
//! 不在卸载时 close（会话生命周期归上层所有），卸载仅解除监听与 xterm
//! （dispose）。
//!
//! 数据通路：
//! - 输出：`session://output/{id}` → `term.write(Uint8Array)` 字节透传；
//! - 输入：`term.onData`（键击 + ConPTY DSR `\x1b[6n` 自动应答）→
//!   `session_write` 回传；
//! - 尺寸：容器 ResizeObserver / window resize →（80ms trailing debounce +
//!   20×5 最小尺寸守卫）fit addon → `term.onResize` → `session_resize`；
//! - 关闭：`session://closed/{id}` → 终端上方断线横幅（图签状态格语法，
//!   Review Focus 1），同时 `onClose(reason)` 上抛供上层记状态。
//!
//! 断线处理（Task 10，依据 T9 移交要点）：
//! - 横幅以"收到 closed 事件"为准（open→attach 窗口的盲区场景由 T14
//!   真实环境验证）；已建立会话文案 = "连接已断开 · 本地化摘要"（按失败码
//!   取 i18n），原文 detail 进 title；重连的 session_open 拒绝属 pre-session
//!   失败，只显示摘要，不得复用"连接已断开"；
//! - 重连：上层提供 `onReconnect` 时只上抛请求（由 App 凭证预检/统一连接流
//!   执行，R1 C3）；缺省时以相同 kind 参数再次 `session_open`，新 sessionId
//!   经 [activeId] 依赖复用组件重绑，旧会话不重复 close（后端幂等且已
//!   结束）。上层未传 `kind` 时只展示横幅，不提供重连。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import {
  bindSession,
  closeSession,
  failureFromCommandError,
  failureSummary,
  openSession,
  type DisconnectInfo,
  type SessionFailure,
  type SessionKind,
  type TerminalSessionBinding,
} from './session'
import { pickRenderer } from './renderer'
import { handleLinkActivation, isHttpLink, setTerminalLinkHover } from './terminalLinks'
import { isUpdatePromptOpen } from '../update/updateStore'
import { ALERT_DIALOG_OPEN_EVENT } from '../../components/alertDialogStack'
import { UPDATE_PROMPT_OPEN_EVENT } from '../../components/updatePromptGuard'
import { QUICK_COMMAND_PALETTE_OPEN_EVENT } from '../../components/quickCommandPaletteGuard'
import { APP_LOCK_UI_CLOSE_EVENT, isAppLockedError } from '../appLock/api'
import { useAppLockStore } from '../appLock/appLockStore'
import {
  RESTORE_SEPARATOR_LINE,
  RESTORE_TRUNCATED_SUFFIX,
  sanitizeRestoreAnsi,
  serializeNormalBuffer,
  type TerminalLikeForSerialize,
} from './terminalSerializer'
import {
  getSessionRestoreConfig,
  loadSessionRestoreSnapshot,
  parseSessionRestoreErrorCode,
  saveSessionRestoreSnapshot,
  sessionRestoreErrorMessageKey,
  type SessionRestoreSnapshotDto,
} from '../sessionRestore/api'
import { useSessionRestoreStore } from '../sessionRestore/sessionRestoreStore'
import {
  pasteToSession,
  readClipboardText,
  routeCopyPasteKey,
  writeClipboardText,
} from './clipboard'
import { openExternal } from '../../platform/openExternal'
import { terminalTheme, useTheme } from '../../theme/theme-utils'
import { registerTerminalRepaint } from '../../platform/terminalRestore'
import {
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  createTerminalFitController,
} from './terminalFit'
import {
  useTerminalSettingsStore,
  type TerminalSettings,
} from '../settings/terminalSettings'
import {
  ShellIntegrationController,
  useCommandBlocksStore,
  type CommandBlockSnapshot,
} from './shellIntegration'
import { HighlightRenderer } from './highlightRenderer'
import { useHighlightStore } from './highlightStore'
import CommandBlocksBar, {
  type RestoreFeedbackState,
  type RestoredNoticeState,
} from './CommandBlocksBar'
import { useSessionLogStore } from '../sessionLog/sessionLogStore'
import { parseSessionId } from '../tunnels/types'

// 终端主题（T13 接管，Round 3 扩展）：xterm theme 不支持 var()，运行时经
// getComputedStyle 读取 tokens.css 变量并合入两主题 ANSI 16×2 调色板与选区
// 底色（theme-utils.terminalTheme）；主题切换时热更新（见下方跟随 effect）；
// 变量取不到时回退暗色字面量（DARK_FALLBACK）。

// 终端字体：设计规范"机器的词"Sarasa Mono SC（13px）+ 平台备选字体栈。
// T13 裁定：字体内嵌/子集化属 M2 发布工程范围（T11 已按系统回退链落地），
// 字体栈不随主题切换，保持字面量与 tokens.css --font-mono 一致。
const TERMINAL_FONT_STACK =
  '"Sarasa Mono SC", "Cascadia Mono", Consolas, "Courier New", monospace'

/** 自绘右键菜单未布局环境（jsdom）的尺寸回退：`.ctx-menu` min-width 132、
 * 行高 36px + 上下 4px padding；近右/下窗沿翻转与视口夹紧使用。 */
const CTX_MENU_WIDTH_FALLBACK = 132
const CTX_ITEM_HEIGHT = 36
const CTX_MENU_PADDING_Y = 8
const CTX_VIEWPORT_MARGIN = 4
const EMPTY_BLOCKS: readonly CommandBlockSnapshot[] = []

export interface TerminalViewProps {
  /** 会话 id（session_open 返回 u64 的十进制字符串）。 */
  sessionId: string
  /** 分屏 pane 标识（M3 B7）：纯内存恢复快照键控，兼容重连卸载与 StrictMode 双挂载。 */
  paneId?: string
  /** 关联主机书签 id（M3 B7）：本地会话为 null。 */
  bookmarkId?: string | null
  /** 会话来源（session_open 的 kind）。提供后断线横幅带"重连"，以相同
   * 参数重开；缺省（如 T9 本地冒烟挂载）只展示横幅。 */
  kind?: SessionKind
  /** 会话退出（session://closed）回调；failure 为结构化失败信息。 */
  onClose: (failure: SessionFailure) => void
  /** 终端内重连成功：上抛新 sessionId，供上层回写 pane.sessionId（文件栏
   * 等外围视图随新会话重挂载）。缺省时仅组件内部换绑（既有行为）。 */
  onSessionReplaced?: (sessionId: string) => void
  /** 重连统一入口（R1 C3）：提供时横幅/右键菜单的"重连"只上抛请求，由
   * 上层执行凭证预检与统一连接流（不在本组件直接 session_open）；缺省时
   * 保持组件内重连（既有行为，供独立冒烟）。 */
  onReconnect?: () => void
  /** 用户主动"断开连接"（右键菜单）：会话 close 前先上抛当前 sessionId，
   * 供上层标记该会话为用户主动断开（避免被误判为意外断线而自动重连）。 */
  onUserDisconnect?: (sessionId: string) => void
  /** 主动断开时 closeSession 失败上报（N1）：上层记入全局关闭失败错误条。 */
  onCloseFailed?: (sessionId: string, label: string) => void
  /** closeSession 失败时展示的标签（页签/pane 标题）；缺省用会话 id。 */
  closeLabel?: string
  /** 页签/分屏可见性（T2 F1）：非活动终端关闭并禁用右键菜单，避免隐藏
   * 菜单残留并截获 Escape。缺省 true（独立挂载/冒烟）。 */
  active?: boolean
}

export default function TerminalView({
  sessionId,
  paneId,
  bookmarkId = null,
  kind,
  onClose,
  onSessionReplaced,
  onReconnect,
  onUserDisconnect,
  onCloseFailed,
  closeLabel,
  active = true,
}: TerminalViewProps) {
  const { t } = useTranslation()
  // 主题（ThemeProvider 缺省回退暗色）：变化时热更新终端 theme 项（§8 即时生效）。
  const { theme } = useTheme()
  const hostRef = useRef<HTMLDivElement>(null)
  // 终端实例经 ref 暴露给主题跟随 effect：实例随会话绑定 effect 生命周期
  // 创建/销毁，主题切换不重建终端（只换 options.theme，回放区与滚动保持）。
  const termRef = useRef<Terminal | null>(null)
  // 终端设置（F5 Task 5-1a）：字号/光标闪烁随 store 即时生效。
  const terminalSettings = useTerminalSettingsStore((state) => state.settings)
  // 最近一次已应用到终端的设置：构造时写入；设置 effect 对比后决定是否
  // 更新 options 与 fit（挂载首轮不算设置变化，避免重复 fit）。
  const appliedSettingsRef = useRef<TerminalSettings | null>(null)
  // 既有 fit 控制器入口：设置变化后立即 fit；20×5 守卫在控制器内部，
  // 不绕过、也不直接调用 FitAddon.fit()。
  const fitNowRef = useRef<(() => boolean) | null>(null)
  // 会话写入通路（Round 4 复制粘贴）：随绑定建立，键盘路由/右键粘贴共用。
  const writeToSessionRef = useRef<(data: string) => void>(() => {})
  // onClose 经 ref 转发：回调身份变化不触发会话重绑。
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])
  const paneIdRef = useRef<string | undefined>(paneId)
  const bookmarkIdRef = useRef<string | null>(bookmarkId)
  const kindRef = useRef<SessionKind | undefined>(kind)
  const closeLabelRef = useRef<string | undefined>(closeLabel)
  useEffect(() => {
    paneIdRef.current = paneId
    bookmarkIdRef.current = bookmarkId
    kindRef.current = kind
    closeLabelRef.current = closeLabel
  }, [paneId, bookmarkId, kind, closeLabel])
  const clearedByUserRef = useRef(false)
  const manualReplayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const manualReplayInProgressRef = useRef(false)
  const appLocked = useAppLockStore((s) => s.status?.locked === true)
  const persistEnabled = useSessionRestoreStore((s) => s.persistEnabled)
  const manualRestoreRequest = useSessionRestoreStore((s) => s.manualRestoreRequest)
  const [restoredNotice, setRestoredNotice] = useState<RestoredNoticeState | null>(null)
  const [restoreFeedback, setRestoreFeedback] = useState<RestoreFeedbackState | null>(null)

  // 会话状态：当前生效会话 id（重连成功后切换）与断线信息（null=存活）。
  const [activeId, setActiveId] = useState(sessionId)
  const [disconnect, setDisconnect] = useState<DisconnectInfo | null>(null)
  // 重连进行中：禁用按钮，防止双击开出两个会话（旧会话已结束，无法回收）。
  const [reconnecting, setReconnecting] = useState(false)
  // M3 B6：命令块弹出层与当前选中块 id（纯内存）。
  const [blocksPopoverOpen, setBlocksPopoverOpen] = useState(false)
  const [selectedBlockId, setSelectedBlockId] = useState<number | null>(null)
  const shellCtrlRef = useRef<ShellIntegrationController | null>(null)
  const highlightRendererRef = useRef<HighlightRenderer | null>(null)
  const stepBlockRef = useRef<(direction: 'prev' | 'next') => void>(() => {})
  const blocks = useCommandBlocksStore((s) => s.blocksBySession[activeId] ?? EMPTY_BLOCKS)
  const highlightRules = useHighlightStore((s) => s.rules)
  const numericSessionId = parseSessionId(activeId)
  const logStatus = useSessionLogStore((s) =>
    numericSessionId !== null ? (s.statusBySession[numericSessionId] ?? null) : null,
  )
  const logError = useSessionLogStore((s) =>
    numericSessionId !== null ? (s.errorBySession[numericSessionId] ?? null) : null,
  )
  const logBusy = useSessionLogStore((s) =>
    numericSessionId !== null ? (s.busyBySession[numericSessionId] ?? false) : false,
  )
  // 应用内右键菜单（Round 4 续，Xterminal 语义）：屏幕坐标 + 剪贴板可用性。
  // 选区文本在菜单打开时捕获（xterm 右键按下会清掉实时选区）。
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)
  const [pasteAvailable, setPasteAvailable] = useState(false)
  const [ctxSelection, setCtxSelection] = useState<string | null>(null)
  /** 右键按下前的选区快照（G1-2）：xterm 会在右键按下时清选区，contextmenu
   * 已读不到；pointerdown 捕获阶段先保存，菜单“复制”以它为准。 */
  const contextSelectionRef = useRef<string | null>(null)
  /** 本次 contextmenu 是否紧随右键 pointerdown（快照可信）。 */
  const contextSelectionArmedRef = useRef(false)
  // T2 链接右键：右键时把悬停 URI 快照进菜单状态（菜单打开期间 hover/leave
  // 变化不影响已打开的链接项）；菜单关闭只清快照，hoveredUriRef 保留。
  const [ctxLinkUri, setCtxLinkUri] = useState<string | null>(null)
  // 菜单定位（近右/下窗沿翻转 + 视口夹紧），在布局阶段按实际尺寸计算。
  const [ctxPos, setCtxPos] = useState({ left: 0, top: 0 })
  const ctxMenuRef = useRef<HTMLDivElement | null>(null)
  // WebLinksAddon 悬停 URI：仅记录当前悬停链接（不参与渲染、不写日志）；
  // leave/重建/卸载/滚动/resize 清空。
  const hoveredUriRef = useRef<string | null>(null)
  // 活动态镜像：contextmenu 监听在 [activeId] 生效周期内注册，读 ref 而非
  // 闭包，隐藏页签不得打开菜单（T2 F1）。
  const activeRef = useRef(active)
  useEffect(() => {
    activeRef.current = active
  }, [active])

  /** 丢弃链接上下文（F2/F3）：清悬停 URI 与菜单快照并关闭菜单，不回焦。
   * 用于滚动/resize/非活动页签等“上下文已失效”的关闭路径。 */
  const clearLinkContext = useCallback((): void => {
    hoveredUriRef.current = null
    setCtxMenu(null)
    setCtxLinkUri(null)
  }, [])

  /** 关闭菜单回焦终端（Esc/动作执行/Tab）：xterm.focus 优先；桩/未就绪环境
   * 回退宿主内 textarea（真实 xterm 的 `.xterm-helper-textarea`）。 */
  const focusTerminal = useCallback((): void => {
    const term = termRef.current
    if (term !== null) {
      const focus = (term as { focus?: () => void }).focus
      if (typeof focus === 'function') {
        focus.call(term)
        return
      }
    }
    hostRef.current?.querySelector('textarea')?.focus()
  }, [])

  /** 关闭右键菜单：只清链接快照与菜单状态（hoveredUriRef 保留，可对同一
   * 链接再次右键）；restoreFocus=键盘/动作关闭时回焦终端，外部点击不回焦。 */
  const closeCtxMenu = useCallback(
    (restoreFocus: boolean): void => {
      setCtxMenu(null)
      setCtxLinkUri(null)
      if (restoreFocus) focusTerminal()
    },
    [focusTerminal],
  )

  // 菜单打开期间：Esc / 点击外部 / 其他区域右键 / 指针按下 / 滚动 / 窗口
  // 尺寸变化关闭。Esc 用捕获阶段——xterm textarea 的 keydown 处理器会消费
  // Escape（发给 pty），冒泡监听收不到。键盘/Action 关闭回焦终端；外部关闭
  // 不抢焦点（与共享 ContextMenu 一致）。非活动终端不注册监听（F1：隐藏
  // 页签不得吞掉当前页签的 Escape）。
  useEffect(() => {
    if (!active || ctxMenu === null) return
    const menu = ctxMenuRef.current
    const host = hostRef.current
    const insideMenu = (target: EventTarget | null): boolean =>
      menu !== null && target instanceof Node && menu.contains(target)
    const insideHost = (target: EventTarget | null): boolean =>
      host !== null && target instanceof Node && host.contains(target)
    const onClick = (): void => {
      // 系统级更新提示打开时，点击提示层不关闭终端右键菜单。
      if (isUpdatePromptOpen()) return
      closeCtxMenu(false)
    }
    // 指针按下即关闭（目标不在本菜单内）：菜单项自身按下保持打开，由 click
    // 执行；点击终端/页签/其他区域不等 click 完成即收起。
    const onPointerDown = (e: PointerEvent): void => {
      if (insideMenu(e.target)) return
      closeCtxMenu(false)
    }
    // 其他区域右键：本 host 内的右键由 host 监听重新锚定；菜单内保持打开。
    const onContextMenuOutside = (e: MouseEvent): void => {
      if (insideMenu(e.target) || insideHost(e.target)) return
      closeCtxMenu(false)
    }
    const onScroll = (): void => closeCtxMenu(false)
    const onResize = (): void => closeCtxMenu(false)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      // 系统级更新提示优先：不拦截 Esc、不关闭菜单（Esc 归提示层）。
      if (isUpdatePromptOpen()) return
      // 两个可见 pane 同属活动页签（N1）：Esc 只由菜单所在/聚焦 pane 处理；
      // 监听仅在菜单打开时注册，额外排除焦点在其他终端的情况，避免隐藏
      // 菜单或邻近 pane 抢焦点/吞掉当前终端的 Escape。
      const activeElement = document.activeElement
      const focusInOtherTerminal =
        activeElement instanceof Element &&
        activeElement.closest('.terminal-host') !== null &&
        !insideHost(activeElement)
      if (focusInOtherTerminal) return
      e.preventDefault()
      e.stopPropagation()
      closeCtxMenu(true)
    }
    // N-06：alertdialog 打开时关闭菜单并回焦终端（60 层不得覆盖后开层）。
    const onAlertDialogOpen = (): void => closeCtxMenu(true)
    // N-09：更新提示（55）打开时同样关闭菜单并回焦终端，避免 60/55 并存。
    const onUpdatePromptOpen = (): void => closeCtxMenu(true)
    // M2c Task 3 F1：命令面板（40）打开时关闭自绘菜单并回焦终端，避免
    // 60 层菜单覆盖面板或截获 Esc。
    const onQuickCommandPaletteOpen = (): void => closeCtxMenu(true)
    const onAppLockUiClose = (): void => closeCtxMenu(false)
    // N-09：提示已打开时菜单不打开（打开即关闭），焦点回终端。
    if (isUpdatePromptOpen()) {
      onUpdatePromptOpen()
      return
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('contextmenu', onContextMenuOutside, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    window.addEventListener('click', onClick)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener(ALERT_DIALOG_OPEN_EVENT, onAlertDialogOpen)
    window.addEventListener(UPDATE_PROMPT_OPEN_EVENT, onUpdatePromptOpen)
    window.addEventListener(QUICK_COMMAND_PALETTE_OPEN_EVENT, onQuickCommandPaletteOpen)
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, onAppLockUiClose)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('contextmenu', onContextMenuOutside, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('click', onClick)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener(ALERT_DIALOG_OPEN_EVENT, onAlertDialogOpen)
      window.removeEventListener(UPDATE_PROMPT_OPEN_EVENT, onUpdatePromptOpen)
      window.removeEventListener(
        QUICK_COMMAND_PALETTE_OPEN_EVENT,
        onQuickCommandPaletteOpen,
      )
      window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, onAppLockUiClose)
    }
  }, [active, ctxMenu, closeCtxMenu])

  // 菜单定位（T2）：按实际尺寸在近右/下窗沿翻转并夹紧视口；jsdom/未布局时
  // 用条目数与 min-width 回退。布局阶段计算，避免首帧闪到视口外。
  useLayoutEffect(() => {
    if (ctxMenu === null) return
    const menu = ctxMenuRef.current
    const rect = menu?.getBoundingClientRect()
    const itemCount = menu?.querySelectorAll('[role="menuitem"]').length ?? 0
    const width =
      rect !== undefined && rect.width > 0 ? rect.width : CTX_MENU_WIDTH_FALLBACK
    const height =
      rect !== undefined && rect.height > 0
        ? rect.height
        : itemCount * CTX_ITEM_HEIGHT + CTX_MENU_PADDING_Y
    let left = ctxMenu.x
    let top = ctxMenu.y
    if (left + width > window.innerWidth) left = ctxMenu.x - width
    if (top + height > window.innerHeight) top = ctxMenu.y - height
    left = Math.max(
      CTX_VIEWPORT_MARGIN,
      Math.min(left, window.innerWidth - width - CTX_VIEWPORT_MARGIN),
    )
    top = Math.max(
      CTX_VIEWPORT_MARGIN,
      Math.min(top, window.innerHeight - height - CTX_VIEWPORT_MARGIN),
    )
    setCtxPos({ left, top })
  }, [ctxMenu])

  // 打开（或换锚点）后聚焦首个可用项（跳过禁用项）；全部禁用时聚焦菜单壳。
  useEffect(() => {
    if (ctxMenu === null) return
    const menu = ctxMenuRef.current
    if (menu === null) return
    const first = menu.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
    ;(first ?? menu).focus({ preventScroll: true })
  }, [ctxMenu])

  // 上层传入的 sessionId 变化（页签重开等）时在渲染期同步内部会话状态
  // （React 官方"渲染期间调整状态"模式： prop 变化重置 state，不用 Effect）。
  const [syncedSessionId, setSyncedSessionId] = useState(sessionId)
  if (syncedSessionId !== sessionId) {
    setSyncedSessionId(sessionId)
    setActiveId(sessionId)
    setDisconnect(null)
    setBlocksPopoverOpen(false)
    setSelectedBlockId(null)
    // T2：换会话（页签重开/上层换绑）立即关闭链接右键菜单并丢弃快照；
    // hoveredUriRef 由绑定 effect 的清理统一清空。
    setCtxMenu(null)
    setCtxLinkUri(null)
  }

  // 页签/分屏切换（T2 F1）：变为非活动时立即关闭菜单并丢弃链接快照；
  // hoveredUriRef 由下方 active effect 清空。窗口 Esc 监听同时失效，隐藏
  // 页签不再截获当前页签的 Escape。
  const [syncedActive, setSyncedActive] = useState(active)
  if (syncedActive !== active) {
    setSyncedActive(active)
    if (!active) {
      setCtxMenu(null)
      setCtxLinkUri(null)
    }
  }
  useEffect(() => {
    if (!active) hoveredUriRef.current = null
  }, [active])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    // 终端设置在挂载时读取当前值构造；后续变化由下方设置 effect 热更新。
    const initialSettings = useTerminalSettingsStore.getState().settings
    const term = new Terminal({
      // xterm 6.0.0 的 registerDecoration 属 proposed API，未开启会抛错导致高亮失效。
      allowProposedApi: true,
      theme: terminalTheme(),
      fontFamily: TERMINAL_FONT_STACK,
      fontSize: initialSettings.fontSize,
      cursorBlink: initialSettings.cursorBlink,
    })
    termRef.current = term
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(host)
    // fit 稳定性（F5 Task 5a）：所有 fit 走单一控制器——宿主 0 尺寸或
    // propose 退化尺寸（<20 列 / <5 行）一律不发给 PTY；resize 连续事件按
    // 80ms trailing debounce 只按最终尺寸 fit 一次。
    const fitController = createTerminalFitController({ target: host, addon: fitAddon })
    // 设置变化后的即时 fit 走同一控制器（含 20×5 守卫）；卸载时清空入口。
    fitNowRef.current = fitController.fitNow
    appliedSettingsRef.current = { ...initialSettings }

    // 复制粘贴键路由（Round 4 续，权威粘贴路径）：Ctrl+V 由我们处理——
    // e.preventDefault() 阻断浏览器原生 paste，readClipboard + pasteToSession
    // 单源写入（三个触发汇入同一函数，clipboard.ts 注释含两个已证伪方案）；
    // Ctrl+C 有选区=复制（成功清除选区，不发 \x03）、无选区=pass（\x03 SIGINT）；
    // Ctrl+Shift+C 无选区=拦截不误发。
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      // Ctrl+Shift+P 归 App 命令面板（M2c Task 3）：终端一律不处理，即便
      // 上层捕获监听未生效也不得把字母 P（或控制序列）写入 pty。
      if (
        e.ctrlKey &&
        e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        e.key.toLowerCase() === 'p'
      ) {
        e.preventDefault()
        return false
      }
      // Ctrl+Shift+U 归右侧隧道面板（M2b Task 3）：终端一律不处理，防止
      // 字母 U 或控制序列误写入 pty。
      if (
        e.ctrlKey &&
        e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.isComposing &&
        e.key.toLowerCase() === 'u'
      ) {
        e.preventDefault()
        return false
      }
      // Ctrl+Shift+L 归应用锁快捷键（M3 B4 I8）：终端一律不处理，防止向
      // PTY 写入 0x0C 清屏字节；严格保留纯 Ctrl+L 清屏。
      if (
        e.ctrlKey &&
        e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.isComposing &&
        e.key.toLowerCase() === 'l'
      ) {
        e.preventDefault()
        return false
      }
      // Ctrl+Shift+M 归右侧监控面板（M3 B5）：终端一律不处理，防止向
      // PTY 写入 CR 0x0D 或字母 M；严格保留纯 Ctrl+M 回车。
      if (
        e.ctrlKey &&
        e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.isComposing &&
        e.key.toLowerCase() === 'm'
      ) {
        e.preventDefault()
        return false
      }
      // Ctrl+Shift+ArrowUp / Ctrl+Shift+ArrowDown 归命令块跳转（M3 B6）：
      // 终端一律不处理，防止向 PTY 写入方向转义序列。
      if (
        e.ctrlKey &&
        e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.isComposing &&
        (e.key === 'ArrowUp' || e.key === 'ArrowDown')
      ) {
        e.preventDefault()
        stepBlockRef.current(e.key === 'ArrowUp' ? 'prev' : 'next')
        return false
      }
      // Ctrl+Tab / Ctrl+Shift+Tab 归 App 页签循环（U7）：终端一律不处理，
      // 即便事件未被上层捕获也不得把 Tab/Shift+Tab 写入 pty。
      if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === 'Tab') {
        e.preventDefault()
        return false
      }
      const route = routeCopyPasteKey(e, term.hasSelection())
      if (route === 'pass') return true
      if (route === 'copy-selection') {
        void writeClipboardText(term.getSelection()).then((ok) => {
          if (ok) term.clearSelection()
        })
        e.preventDefault()
        return false
      }
      if (route === 'paste') {
        // preventDefault 阻断浏览器原生 paste（textarea 不再收到 paste 事件
        // → onData 不会重复写入；双写根因即缺这一行）。
        e.preventDefault()
        void readClipboardText().then((text) => {
          pasteToSession(text, (data) => writeToSessionRef.current(data))
        })
        return false
      }
      e.preventDefault()
      return false // block：拦截不给 xterm（Ctrl+Shift+C 无选区不误发 \x03）
    })

    // 右键（Round 4 续，Xterminal 语义）：阻止原生菜单并打开应用内菜单
    // （复制/粘贴/清屏/断开；不再直接粘贴）。中键粘贴保留（与 Ctrl+V 同为
    // pasteToSession 单一路径）。
    // G1-2：右键按下（捕获阶段，先于 xterm 清选区）保存选区快照；contextmenu
    // 据此决定“复制”可用与内容。无右键按下（键盘菜单）时退回实时选区。
    const onPointerDownSelection = (e: PointerEvent): void => {
      if (e.button !== 2) return
      const term = termRef.current
      const selected =
        term !== null && term.hasSelection() ? (term.getSelection() ?? null) : null
      contextSelectionRef.current = selected !== null && selected.length > 0 ? selected : null
      contextSelectionArmedRef.current = true
    }
    const onContextMenu = (e: MouseEvent): void => {
      // 非活动页签（display:none 的常驻终端）不得打开菜单（T2 F1）。
      if (!activeRef.current) return
      e.preventDefault()
      // T2：右键时把当前悬停 URI 快照进菜单状态（仅 http/https）；翻转与
      // 视口夹紧由菜单定位 effect 按实际尺寸处理。
      const hovered = hoveredUriRef.current
      const term = termRef.current
      const selection = contextSelectionArmedRef.current
        ? contextSelectionRef.current
        : term !== null && term.hasSelection()
          ? (term.getSelection() ?? null)
          : null
      contextSelectionArmedRef.current = false
      contextSelectionRef.current =
        selection !== null && selection.length > 0 ? selection : null
      setCtxMenu({ x: e.clientX, y: e.clientY })
      setCtxLinkUri(isHttpLink(hovered) ? hovered : null)
      setCtxSelection(contextSelectionRef.current)
      void readClipboardText().then((text) => setPasteAvailable(text !== null && text.length > 0))
    }
    const onAuxClick = (e: MouseEvent): void => {
      if (e.button !== 1) return
      e.preventDefault()
      void readClipboardText().then((text) => {
        pasteToSession(text, (data) => writeToSessionRef.current(data))
      })
    }
    host.addEventListener('pointerdown', onPointerDownSelection, true)
    host.addEventListener('contextmenu', onContextMenu)
    host.addEventListener('auxclick', onAuxClick)
    // 复审 R5-closing 1：OS 窗口级 resize 后强制一次 fit（ResizeObserver 对
    // 容器级变化可靠，但窗口尺寸变化与组合器提交存在时序差——补一次显式
    // fit 消除 canvas 与容器的余隙黑条）。F5 Task 5a：改走控制器 debounce，
    // 窗口最大化/还原动画的 0 宽中间帧不会被采样。
    const onWindowResize = (): void => {
      // 窗口尺寸变化立即失效链接上下文（F2 resize 关闭 + F3 URI 失效）。
      clearLinkContext()
      fitController.schedule()
    }
    window.addEventListener('resize', onWindowResize)
    // （终端重绘登记见上方 unregisterRepaint）

    // 渲染回退：WebGL2 可用挂 webgl 渲染器；加载失败或上下文丢失回落
    // xterm 默认 DOM 渲染器（Review Focus 4）。
    if (pickRenderer(host) === 'webgl') {
      try {
        const webglAddon = new WebglAddon()
        webglAddon.onContextLoss(() => {
          // 上下文丢失后 dispose，xterm 自动切回 DOM 渲染。
          webglAddon.dispose()
        })
        term.loadAddon(webglAddon)
      } catch {
        // webgl 初始化失败：保持默认 DOM 渲染，终端功能不受影响。
      }
    }

    // 链接识别与 Ctrl+点击打开（F5）：addon 内置 matcher 识别显式
    // http(s)://（裸 www. 域为其已查证边界，见 terminalLinks.ts）；打开
    // 门控（仅 Ctrl+左键）在 handler 内判定（0.12 起 provider 机制无
    // activator 选项，xterm 6 核心把 MouseEvent 直接交给 handler）；
    // hover/leave 只切容器指针类，不改文本、不叠加下划线。主窗与弹窗
    // 终端共用本组件路径（SFTP 弹出窗无终端），一处挂载即全覆盖。
    // 生命周期与 FitAddon 相同：loadAddon 挂载，term.dispose() 统一释放。
    const webLinksAddon = new WebLinksAddon(handleLinkActivation, {
      hover: (_event, uri) => {
        // 只记录当前悬停链接；菜单打开期间不影响已快照的链接项。
        hoveredUriRef.current = uri
        setTerminalLinkHover(host, true)
      },
      leave: () => {
        hoveredUriRef.current = null
        setTerminalLinkHover(host, false)
      },
    })
    term.loadAddon(webLinksAddon)

    // M3 B6：挂载被动 Shell 集成（OSC 133）控制器（桩环境无 parser 时安全跳过）。
    const parserLike = (term as { parser?: { registerOscHandler?: unknown } }).parser
    const bufferLike = (term as { buffer?: { active?: unknown } }).buffer
    let shellCtrl: ShellIntegrationController | null = null
    let unregisterShellClear: (() => void) | null = null
    if (
      parserLike !== undefined &&
      typeof parserLike.registerOscHandler === 'function' &&
      bufferLike !== undefined &&
      bufferLike.active !== undefined
    ) {
      shellCtrl = new ShellIntegrationController(
        term as unknown as ConstructorParameters<typeof ShellIntegrationController>[0],
        {
          onChange: (nextBlocks) => {
            useCommandBlocksStore.getState().setBlocks(activeId, nextBlocks)
          },
        },
      )
      shellCtrlRef.current = shellCtrl
      unregisterShellClear = useCommandBlocksStore
        .getState()
        .registerClearCallback(activeId, () => {
          shellCtrl?.clear()
        })
    }

    // M3 B6：挂载自定义高亮渲染器（桩环境无 buffer/registerDecoration 时安全跳过）。
    let highlightRenderer: HighlightRenderer | null = null
    if (bufferLike !== undefined && bufferLike.active !== undefined) {
      highlightRenderer = new HighlightRenderer(
        term as unknown as ConstructorParameters<typeof HighlightRenderer>[0],
      )
      highlightRenderer.setRules(useHighlightStore.getState().rules)
      highlightRendererRef.current = highlightRenderer
    }

    const writeParsedSource = term as {
      onWriteParsed?: (handler: () => void) => { dispose(): void }
    }
    const writeParsedSubscription =
      highlightRenderer !== null && typeof writeParsedSource.onWriteParsed === 'function'
        ? writeParsedSource.onWriteParsed(() => highlightRenderer?.scheduleRender())
        : null

    // 滚动/resize 后旧 URI 失效（T2 F3）：终端滚动（滚轮/键盘滚屏）与尺寸
    // 变化清空悬停 URI 并关闭菜单；onScroll 在桩环境可能缺失，按可选处理。
    const scrollSource = term as {
      onScroll?: (handler: () => void) => { dispose(): void }
    }
    const scrollSubscription =
      typeof scrollSource.onScroll === 'function'
        ? scrollSource.onScroll(() => {
            clearLinkContext()
            highlightRenderer?.scheduleRender()
          })
        : null

    let disposed = false
    let binding: TerminalSessionBinding | null = null
    let resizeObserver: ResizeObserver | null = null
    let replayDone = false
    let replayTimer: ReturnType<typeof setTimeout> | null = null
    let boundReady: TerminalSessionBinding | null = null
    let attached = false

    const activePaneId = paneIdRef.current
    const pendingRestore =
      activePaneId !== undefined && useAppLockStore.getState().status?.locked !== true
        ? useSessionRestoreStore.getState().peekPending(activePaneId)
        : null
    let replayInProgress = pendingRestore !== null
    let replayFinished = pendingRestore === null

    const captureCurrentBuffer = (): void => {
      const pid = paneIdRef.current
      if (pid === undefined) return
      if (useAppLockStore.getState().status?.locked === true) return
      if (clearedByUserRef.current) return
      if (replayInProgress || manualReplayInProgressRef.current) return
      const snap = serializeNormalBuffer(term as unknown as TerminalLikeForSerialize)
      if (snap === null) return
      useSessionRestoreStore.getState().savePending(pid, snap)
    }

    const maybeAttach = (): void => {
      if (disposed || attached || !replayFinished || boundReady === null) return
      attached = true
      const bound = boundReady
      // 输入通路：键击与 DSR 应答 → session_write 回传。
      bound.attachInput(term)
      // 写入通路暴露给键盘路由/右键粘贴（Round 4）。
      writeToSessionRef.current = (data) => bound.write(data)
      // 尺寸通路：容器变化 → 80ms trailing debounce fit → onResize →
      // session_resize；退化尺寸在 term.onResize 处二次拒绝。
      let resizeSent = false
      term.onResize(({ cols, rows }) => {
        // 尺寸变化使旧悬停位置/菜单锚点失效（T2 F3）。
        clearLinkContext()
        if (cols < MIN_TERMINAL_COLS || rows < MIN_TERMINAL_ROWS) return
        resizeSent = true
        bound.resize(cols, rows)
      })
      resizeObserver = new ResizeObserver(() => fitController.schedule())
      resizeObserver.observe(host)
      fitController.fitNow()
      // M5 初始尺寸竞态：首帧 fit 未改变 xterm 尺寸时不会触发 onResize，
      // 但首次 PTY 必须与 xterm 当前列行一致——补发一次初始 session_resize。
      if (!resizeSent && term.cols >= MIN_TERMINAL_COLS && term.rows >= MIN_TERMINAL_ROWS) {
        bound.resize(term.cols, term.rows)
      }
      // 本绑定确认存活后才放行输出闸门：ConPTY 启动探测（DSR \x1b[6n）在
      // session_open 返回后数毫秒即到达，attach 前由后端缓冲、此刻按序冲刷；
      // StrictMode 双挂载下由最终存活的绑定放行（详见 session.ts）。
      void bound.attach().catch(() => {})
    }

    if (pendingRestore !== null && activePaneId !== undefined) {
      const finishReplay = (): void => {
        if (replayDone) return
        replayDone = true
        if (replayTimer !== null) {
          clearTimeout(replayTimer)
          replayTimer = null
        }
        if (disposed) return
        replayInProgress = false
        // M-3：锁屏态直接返回，绝不消费/滚动/回显恢复提示。
        if (useAppLockStore.getState().status?.locked === true) return
        useSessionRestoreStore.getState().consumePending(activePaneId)
        const normal = (term as { buffer?: { normal?: { baseY?: number } } }).buffer?.normal
        const scrollToLine = (term as { scrollToLine?: (line: number) => void }).scrollToLine
        if (normal !== undefined && typeof scrollToLine === 'function') {
          const targetLine = Math.max(
            0,
            (normal.baseY ?? 0) - pendingRestore.scrollOffsetFromBottom,
          )
          scrollToLine.call(term, targetLine)
        }
        shellCtrl?.setReplaying(false)
        setRestoredNotice({ truncated: pendingRestore.truncated, source: 'reconnect' })
        replayFinished = true
        maybeAttach()
      }
      shellCtrl?.setReplaying(true)
      const truncatedSuffix = pendingRestore.truncated ? RESTORE_TRUNCATED_SUFFIX : ''
      const replayPayload = `${sanitizeRestoreAnsi(pendingRestore.contentAnsi)}\r\n${RESTORE_SEPARATOR_LINE}${truncatedSuffix}\r\n`
      replayTimer = setTimeout(finishReplay, 2000)
      try {
        term.write(replayPayload, finishReplay)
      } catch {
        finishReplay()
      }
    }

    // 窗口恢复重绘（Round 6）：最小化→还原首帧滞留防御——立即 fit 重算 +
    // term.refresh 整屏重绘（恢复时尺寸已稳定，不走 debounce；尺寸为 0 时
    // 控制器自然跳过）；卸载注销。
    const unregisterRepaint = registerTerminalRepaint(() => {
      fitController.fitNow()
      try {
        term.refresh(0, term.rows - 1)
      } catch {
        // 落点 xterm 桩/未就绪环境：refresh 不可用时仅保留 fit。
      }
      // F-4：窗口最小化还原后重新调度高亮渲染，防可见区装饰滞留。
      highlightRendererRef.current?.scheduleRender()
    })

    void bindSession(activeId, {
      onOutput: (data) => {
        term.write(data)
      },
      onClosed: (failure) => {
        // M3 B7：先捕获当前 normal buffer 快照（内部强守卫 !locked && !clearedByUserRef && !replayInProgress）。
        captureCurrentBuffer()
        // 断线横幅（以收到 closed 事件为准）+ 上层回调（页签状态源）。
        useCommandBlocksStore.getState().clearSession(activeId)
        setBlocksPopoverOpen(false)
        setSelectedBlockId(null)
        setDisconnect({ failure, origin: 'closed' })
        onCloseRef.current(failure)
      },
    }).then((bound) => {
      if (disposed) {
        // 绑定完成前组件已卸载：立即解除监听，不落地任何通路。
        bound.dispose()
        return
      }
      binding = bound
      boundReady = bound
      maybeAttach()
    })

    return () => {
      disposed = true
      if (replayTimer !== null) {
        clearTimeout(replayTimer)
        replayTimer = null
      }
      if (manualReplayTimerRef.current !== null) {
        clearTimeout(manualReplayTimerRef.current)
        manualReplayTimerRef.current = null
      }
      manualReplayInProgressRef.current = false
      // M3 B7：卸载前在 term.dispose() 之前尽力捕获（StrictMode 回放中/锁屏/用户已清空一律跳过）。
      captureCurrentBuffer()
      // 卸载清定时器：debounce 中的 fit 不得在 xterm dispose 之后触发。
      fitController.dispose()
      // 设置/repaint 入口先失效，再释放实例（卸载后不得触碰已 dispose 的 xterm）。
      fitNowRef.current = null
      appliedSettingsRef.current = null
      resizeObserver?.disconnect()
      resizeObserver = null
      binding?.dispose()
      binding = null
      // F5：清悬停容器类（leave 回调不保证触发——如鼠标正悬停链接时卸载；
      // addon 本体随 term.dispose() 释放）。
      setTerminalLinkHover(host, false)
      // T2：终端重连重建/卸载清空悬停 URI 并关闭菜单（链接快照不得跨会话）。
      clearLinkContext()
      scrollSubscription?.dispose()
      writeParsedSubscription?.dispose()
      unregisterShellClear?.()
      shellCtrl?.dispose()
      shellCtrlRef.current = null
      highlightRenderer?.dispose()
      highlightRendererRef.current = null
      useCommandBlocksStore.getState().clearSession(activeId)
      host.removeEventListener('pointerdown', onPointerDownSelection, true)
      host.removeEventListener('contextmenu', onContextMenu)
      host.removeEventListener('auxclick', onAuxClick)
      window.removeEventListener('resize', onWindowResize)
      unregisterRepaint()
      writeToSessionRef.current = () => {}
      termRef.current = null
      term.dispose()
    }
  }, [activeId, clearLinkContext])

  // 终端设置跟随（F5 Task 5-1a）：字号/光标闪烁变化只更新存活实例的
  // options 并调用既有 fit 控制器；不重建终端、不改 sessionId、不清回放
  // 与滚动。挂载首轮设置与构造值一致时跳过 fit（初始 fit 由绑定路径执行）。
  useEffect(() => {
    const term = termRef.current
    const applied = appliedSettingsRef.current
    if (term === null || applied === null) return
    if (
      applied.fontSize === terminalSettings.fontSize &&
      applied.cursorBlink === terminalSettings.cursorBlink
    ) {
      return
    }
    term.options.fontSize = terminalSettings.fontSize
    term.options.cursorBlink = terminalSettings.cursorBlink
    appliedSettingsRef.current = {
      fontSize: terminalSettings.fontSize,
      cursorBlink: terminalSettings.cursorBlink,
    }
    fitNowRef.current?.()
  }, [terminalSettings])

  // 主题跟随（§8 切主题零动效=即时生效）：theme 变化重读 CSS 变量并热更新
  // 终端 theme 项；不重建终端，xterm 回放区与滚动位置保持。
  useEffect(() => {
    if (termRef.current !== null) {
      termRef.current.options.theme = terminalTheme()
    }
    highlightRendererRef.current?.refreshTheme(theme === 'light' ? 'light' : 'dark')
  }, [theme])

  // M3 B6：高亮规则变更时立即热更新可见视口装饰。
  useEffect(() => {
    highlightRendererRef.current?.setRules(highlightRules)
  }, [highlightRules])

  // M3 B6/B7：锁屏 UI 关闭事件收起命令块弹出层、选中态、恢复提示与反馈。
  useEffect(() => {
    const onLockClose = (): void => {
      setBlocksPopoverOpen(false)
      setSelectedBlockId(null)
      setRestoredNotice(null)
      setRestoreFeedback(null)
      manualReplayInProgressRef.current = false
    }
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
    return () => window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
  }, [])

  // M3 B7：注册活跃 pane 的关窗尽力 flush getter；锁屏时自动注销并在解锁后重挂。
  useEffect(() => {
    if (!paneId || appLocked) return
    return useSessionRestoreStore.getState().registerFlushGetter(paneId, () => {
      if (useAppLockStore.getState().status?.locked === true) return null
      if (clearedByUserRef.current) return null
      const term = termRef.current
      if (term === null) return null
      const snap = serializeNormalBuffer(term as unknown as TerminalLikeForSerialize)
      if (snap === null) return null
      const k = kindRef.current
      const isSsh = k !== undefined && 'Ssh' in k
      return {
        kind: isSsh ? 'ssh' : 'local',
        bookmarkId: isSsh ? (bookmarkIdRef.current ?? null) : null,
        label:
          closeLabelRef.current ?? (isSsh ? 'SSH' : t('sessionRestore.kindLocal')),
        cols: Math.max(1, Math.min(1000, snap.cols)),
        rows: Math.max(1, Math.min(1000, snap.rows)),
        scrollOffsetFromBottom: snap.scrollOffsetFromBottom,
        contentAnsi: snap.contentAnsi,
      }
    })
  }, [paneId, appLocked, t])

  const replayManualSnapshot = useCallback((snapshot: SessionRestoreSnapshotDto): void => {
    const term = termRef.current
    if (term === null) return
    if (useAppLockStore.getState().status?.locked === true) return
    if (manualReplayTimerRef.current !== null) {
      clearTimeout(manualReplayTimerRef.current)
      manualReplayTimerRef.current = null
    }
    let done = false
    manualReplayInProgressRef.current = true
    const finish = (): void => {
      if (done) return
      done = true
      try {
        if (manualReplayTimerRef.current !== null) {
          clearTimeout(manualReplayTimerRef.current)
          manualReplayTimerRef.current = null
        }
        if (termRef.current !== term) return
        if (useAppLockStore.getState().status?.locked === true) return
        const normal = (term as { buffer?: { normal?: { baseY?: number } } }).buffer?.normal
        const scrollToLine = (term as { scrollToLine?: (line: number) => void }).scrollToLine
        if (normal !== undefined && typeof scrollToLine === 'function') {
          const target = Math.max(
            0,
            (normal.baseY ?? 0) - snapshot.scrollOffsetFromBottom,
          )
          scrollToLine.call(term, target)
        }
        shellCtrlRef.current?.setReplaying(false)
        setRestoredNotice({ truncated: snapshot.truncated, source: 'snapshot' })
      } finally {
        manualReplayInProgressRef.current = false
      }
    }
    shellCtrlRef.current?.setReplaying(true)
    const sanitized = sanitizeRestoreAnsi(snapshot.contentAnsi)
    const suffix = snapshot.truncated ? RESTORE_TRUNCATED_SUFFIX : ''
    const payload = `${sanitized}\r\n${RESTORE_SEPARATOR_LINE}${suffix}\r\n`
    manualReplayTimerRef.current = setTimeout(finish, 2000)
    try {
      term.write(payload, finish)
    } catch {
      finish()
    }
  }, [])

  // M3 B7（I-1）：仅目标 paneId 与当前组件严格匹配且原子核对 seq 后才消费并回放，杜绝分屏双回放。
  useEffect(() => {
    if (!active || appLocked || !paneId || manualRestoreRequest === null) return
    if (manualRestoreRequest.targetPaneId !== paneId) return
    const req = manualRestoreRequest
    void Promise.resolve().then(() => {
      if (useAppLockStore.getState().status?.locked === true) return
      const current = useSessionRestoreStore.getState().manualRestoreRequest
      if (current === null || current.seq !== req.seq || current.targetPaneId !== paneId) return
      useSessionRestoreStore.getState().clearManualRestoreRequest(req.seq)
      replayManualSnapshot(req.snapshot)
    })
  }, [active, appLocked, paneId, manualRestoreRequest, replayManualSnapshot])

  const handleClearOutput = useCallback((): void => {
    clearedByUserRef.current = true
    termRef.current?.clear()
    if (paneIdRef.current !== undefined) {
      useSessionRestoreStore.getState().clearPane(paneIdRef.current)
    }
    setRestoredNotice(null)
  }, [])

  const handleDismissRestored = useCallback((): void => {
    setRestoredNotice(null)
  }, [])

  const handleDismissRestoreFeedback = useCallback((): void => {
    setRestoreFeedback(null)
  }, [])

  const jumpToLine = useCallback(
    (line: number | null): void => {
      if (line === null) return
      const term = termRef.current as { scrollToLine?: (line: number) => void } | null
      if (term !== null && typeof term.scrollToLine === 'function') {
        // F-4：marker.line / baseY + cursorY 为 0-based 行号，直接置顶对齐。
        term.scrollToLine(Math.max(0, line))
      }
      focusTerminal()
    },
    [focusTerminal],
  )

  const handleStepBlock = useCallback(
    (direction: 'prev' | 'next'): void => {
      const ctrl = shellCtrlRef.current
      if (ctrl !== null) {
        const nextId = ctrl.getAdjacentBlockId(selectedBlockId, direction)
        if (nextId === null) return
        setSelectedBlockId(nextId)
        jumpToLine(ctrl.getBlockLine(nextId))
        return
      }
      if (blocks.length === 0) return
      const idx = selectedBlockId === null ? -1 : blocks.findIndex((b) => b.id === selectedBlockId)
      const target =
        idx === -1
          ? direction === 'prev'
            ? blocks[blocks.length - 1]
            : blocks[0]
          : blocks[
              direction === 'prev'
                ? Math.max(0, idx - 1)
                : Math.min(blocks.length - 1, idx + 1)
            ]
      setSelectedBlockId(target.id)
      jumpToLine(target.line)
    },
    [blocks, selectedBlockId, jumpToLine],
  )

  useEffect(() => {
    stepBlockRef.current = handleStepBlock
  }, [handleStepBlock])

  const handleJumpToBlock = useCallback(
    (block: CommandBlockSnapshot): void => {
      setSelectedBlockId(block.id)
      jumpToLine(block.line)
    },
    [jumpToLine],
  )

  const handleCloseBlocksPopover = useCallback(
    (restoreFocus: boolean): void => {
      setBlocksPopoverOpen(false)
      if (restoreFocus) focusTerminal()
    },
    [focusTerminal],
  )

  const handleStopLog = useCallback((): void => {
    if (numericSessionId === null) return
    void useSessionLogStore.getState().stopSession(numericSessionId)
  }, [numericSessionId])

  const handleRevealLogDir = useCallback((): void => {
    void useSessionLogStore.getState().revealLogDir()
  }, [])

  const handleDismissLogError = useCallback((): void => {
    if (numericSessionId === null) return
    useSessionLogStore.getState().clearSessionError(numericSessionId)
  }, [numericSessionId])

  /** 重连：优先走上层统一入口（凭证预检/连接流，R1 C3）；未提供时以相同
   * kind 参数再次 session_open，成功换绑并清横幅，失败按本次原因更新
   *（旧会话不重复 close）。 */
  const handleReconnect = () => {
    if (!kind || reconnecting) return
    // M3 B7：重连前尽力捕获当前 normal buffer（用户已清空或锁屏则跳过）。
    const pid = paneIdRef.current
    const term = termRef.current
    if (
      pid !== undefined &&
      term !== null &&
      !clearedByUserRef.current &&
      useAppLockStore.getState().status?.locked !== true
    ) {
      const snap = serializeNormalBuffer(term as unknown as TerminalLikeForSerialize)
      if (snap !== null) {
        useSessionRestoreStore.getState().savePending(pid, snap)
      }
    }
    if (onReconnect !== undefined) {
      onReconnect()
      return
    }
    setReconnecting(true)
    void openSession(kind)
      .then((id) => {
        clearedByUserRef.current = false
        setDisconnect(null)
        setActiveId(id)
        // 上层回写 pane.sessionId：文件栏等外围视图随新会话重挂载；
        // 缺省回调时保持既有仅内部换绑行为。
        onSessionReplaced?.(id)
      })
      .catch((error: unknown) => {
        // pre-session 失败在 UI 边界结构化：不落入 closed 处理器、不显示
        // "连接已断开"（origin='open' 时横幅只显示本地化失败摘要）。
        setDisconnect({ failure: failureFromCommandError(error), origin: 'open' })
      })
      .finally(() => {
        setReconnecting(false)
      })
  }

  /** 右键菜单动作（Round 4 续 + T2 链接）：
   * - 打开链接：openExternal(uri)（http/https 白名单；失败静默）；
   * - 复制链接地址：写剪贴板（失败静默）；
   * - 复制：写剪贴板，按用户习惯保留选区；
   * - 粘贴：pasteToSession 单一路径（与 Ctrl+V/中键一致）；
   * - 清屏：xterm 层 terminal.clear() 只清终端缓冲，**不写 pty**——shell
   *   状态/历史保持（远端不清屏语义由用户命令自行承担）；
   * - 断开连接：binding closeSession（session://closed → 断线横幅 + pane
   *   断开态，与图签动作位语义一致）；重连：既有 handleReconnect。
   * 动作执行关闭菜单并回焦终端；URI 不写日志。 */
  const ctxOpenLink = (): void => {
    if (ctxLinkUri === null) return
    void openExternal(ctxLinkUri)
    closeCtxMenu(true)
  }
  const ctxCopyLink = (): void => {
    if (ctxLinkUri === null) return
    void writeClipboardText(ctxLinkUri)
    closeCtxMenu(true)
  }
  const ctxCopy = (): void => {
    // G1-2：复制使用右键按下时的选区快照（此时 xterm 已清空实时选区）。
    const selection = contextSelectionRef.current
    if (selection === null || selection.length === 0) return
    contextSelectionRef.current = null
    setCtxSelection(null)
    void writeClipboardText(selection)
    closeCtxMenu(true)
  }
  const ctxPaste = (): void => {
    void readClipboardText().then((text) => {
      pasteToSession(text, (data) => writeToSessionRef.current(data))
    })
    closeCtxMenu(true)
  }
  const ctxClear = (): void => {
    termRef.current?.clear()
    closeCtxMenu(true)
  }
  const ctxDisconnect = (): void => {
    // M3 B7：用户主动断开前先尽力捕获 normal buffer（用户已清空或锁屏则跳过）。
    const pid = paneIdRef.current
    const term = termRef.current
    if (
      pid !== undefined &&
      term !== null &&
      !clearedByUserRef.current &&
      useAppLockStore.getState().status?.locked !== true
    ) {
      const snap = serializeNormalBuffer(term as unknown as TerminalLikeForSerialize)
      if (snap !== null) {
        useSessionRestoreStore.getState().savePending(pid, snap)
      }
    }
    // Task 14：先标记用户主动断开（上层不得自动重连该会话），再关会话；
    // close 幂等（对不存在/已关闭会话为无操作）；断开语义 = 关会话保 pane。
    onUserDisconnect?.(activeId)
    void closeSession(activeId).catch(() => {
      // N1：断开失败不再静默——上抛由 App 统一展示/重试。
      onCloseFailed?.(activeId, closeLabel ?? activeId)
    })
    closeCtxMenu(true)
  }
  const ctxSaveSnapshot = (): void => {
    closeCtxMenu(true)
    if (!persistEnabled || useAppLockStore.getState().status?.locked === true) return
    const term = termRef.current
    if (term === null) return
    const snap = serializeNormalBuffer(term as unknown as TerminalLikeForSerialize)
    if (snap === null) {
      setRestoreFeedback({ kind: 'info', messageKey: 'sessionRestore.ctxSaveEmpty' })
      return
    }
    const k = kindRef.current
    const isSsh = k !== undefined && 'Ssh' in k
    const epoch = useSessionRestoreStore.getState().lockEpoch
    void saveSessionRestoreSnapshot({
      kind: isSsh ? 'ssh' : 'local',
      bookmarkId: isSsh ? (bookmarkIdRef.current ?? null) : null,
      label:
        closeLabelRef.current ?? (isSsh ? 'SSH' : t('sessionRestore.kindLocal')),
      cols: Math.max(1, Math.min(1000, snap.cols)),
      rows: Math.max(1, Math.min(1000, snap.rows)),
      scrollOffsetFromBottom: snap.scrollOffsetFromBottom,
      contentAnsi: snap.contentAnsi,
    })
      .then(() => {
        if (
          useAppLockStore.getState().status?.locked === true ||
          useSessionRestoreStore.getState().lockEpoch !== epoch
        ) {
          return
        }
        setRestoreFeedback({ kind: 'info', messageKey: 'sessionRestore.ctxSaveSuccess' })
      })
      .catch((error: unknown) => {
        if (
          isAppLockedError(error) ||
          useAppLockStore.getState().status?.locked === true ||
          useSessionRestoreStore.getState().lockEpoch !== epoch
        ) {
          return
        }
        const code = parseSessionRestoreErrorCode(error)
        setRestoreFeedback({
          kind: 'error',
          messageKey: sessionRestoreErrorMessageKey(code),
        })
      })
  }
  const ctxRestoreLastSnapshot = (): void => {
    closeCtxMenu(true)
    if (!persistEnabled || useAppLockStore.getState().status?.locked === true) return
    const epoch = useSessionRestoreStore.getState().lockEpoch
    void (async () => {
      try {
        const cfg = await getSessionRestoreConfig()
        if (
          useAppLockStore.getState().status?.locked === true ||
          useSessionRestoreStore.getState().lockEpoch !== epoch
        ) {
          return
        }
        if (cfg.snapshots.length === 0) {
          setRestoreFeedback({ kind: 'info', messageKey: 'sessionRestore.ctxNoSnapshot' })
          return
        }
        const bmId = bookmarkIdRef.current
        const target =
          bmId !== null
            ? (cfg.snapshots.find((s) => s.bookmarkId === bmId) ?? cfg.snapshots[0])
            : cfg.snapshots[0]
        const snap = await loadSessionRestoreSnapshot(target.id)
        if (
          useAppLockStore.getState().status?.locked === true ||
          useSessionRestoreStore.getState().lockEpoch !== epoch
        ) {
          return
        }
        setRestoreFeedback(null)
        replayManualSnapshot(snap)
      } catch (error: unknown) {
        if (
          isAppLockedError(error) ||
          useAppLockStore.getState().status?.locked === true ||
          useSessionRestoreStore.getState().lockEpoch !== epoch
        ) {
          return
        }
        const code = parseSessionRestoreErrorCode(error)
        setRestoreFeedback({
          kind: 'error',
          messageKey: sessionRestoreErrorMessageKey(code),
        })
      }
    })()
  }
  const ctxReconnect = (): void => {
    closeCtxMenu(true)
    handleReconnect()
  }
  const ctxStartLogPlain = (): void => {
    if (numericSessionId !== null) {
      void useSessionLogStore.getState().startSession({
        sessionId: numericSessionId,
        label: closeLabel ?? null,
        format: 'plain',
      })
    }
    closeCtxMenu(true)
  }
  const ctxStartLogCustom = (format: 'plain' | 'raw'): void => {
    if (numericSessionId !== null) {
      void useSessionLogStore.getState().pickAndStartSession({
        sessionId: numericSessionId,
        label: closeLabel ?? null,
        format,
      })
    }
    closeCtxMenu(true)
  }
  const ctxStopLog = (): void => {
    if (numericSessionId !== null) {
      void useSessionLogStore.getState().stopSession(numericSessionId)
    }
    closeCtxMenu(true)
  }

  /** 菜单键盘（T2，自绘菜单不迁移共享组件）：Up/Down 循环、Home/End 首末、
   * Enter/Space 执行、Tab/Esc 关闭并回焦终端；方向键跳过禁用项。Esc 在
   * window 捕获阶段已优先处理（xterm textarea 会消费 Escape）。 */
  const onCtxMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Tab') {
      closeCtxMenu(true)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeCtxMenu(true)
      return
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      ),
    )
    if (items.length === 0) return
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const next =
        current === -1
          ? delta === 1
            ? 0
            : items.length - 1
          : (current + delta + items.length) % items.length
      items[next].focus({ preventScroll: true })
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      items[event.key === 'Home' ? 0 : items.length - 1].focus({ preventScroll: true })
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (current === -1) return
      // 阻断按钮原生二次激活，由当前项单次执行。
      event.preventDefault()
      event.stopPropagation()
      items[current].click()
    }
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        overflow: 'hidden',
      }}
    >
      {ctxMenu !== null && (
        <div
          ref={ctxMenuRef}
          role="menu"
          aria-label={t('terminal.ctxMenuLabel')}
          className="ctx-menu"
          style={{ left: ctxPos.left, top: ctxPos.top, zIndex: 60 }}
          tabIndex={-1}
          onKeyDown={onCtxMenuKeyDown}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {ctxLinkUri !== null && (
            <>
              <button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={ctxOpenLink}
              >
                {t('terminal.ctxOpenLink')}
              </button>
              <button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={ctxCopyLink}
              >
                {t('terminal.ctxCopyLink')}
              </button>
            </>
          )}
          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            disabled={!ctxSelection}
            onClick={ctxCopy}
          >
            {t('terminal.ctxCopy')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="ctx-item"
            disabled={!pasteAvailable}
            onClick={ctxPaste}
          >
            {t('terminal.ctxPaste')}
          </button>
          <button type="button" role="menuitem" className="ctx-item" onClick={ctxClear}>
            {t('terminal.ctxClear')}
          </button>
          {persistEnabled && (
            <>
              <button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={ctxSaveSnapshot}
              >
                {t('sessionRestore.ctxSaveSnapshot')}
              </button>
              <button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={ctxRestoreLastSnapshot}
              >
                {t('sessionRestore.ctxRestoreLastSnapshot')}
              </button>
            </>
          )}
          {disconnect === null && numericSessionId !== null && (
            logStatus?.state === 'active' ? (
              <button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={ctxStopLog}
              >
                {t('sessionLog.ctxStop')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-item"
                  onClick={ctxStartLogPlain}
                >
                  {t('sessionLog.ctxStartPlain')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-item"
                  onClick={() => ctxStartLogCustom('plain')}
                >
                  {t('sessionLog.ctxStartCustomPlain')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-item"
                  onClick={() => ctxStartLogCustom('raw')}
                >
                  {t('sessionLog.ctxStartCustomRaw')}
                </button>
              </>
            )
          )}
          {disconnect === null ? (
            <button
              type="button"
              role="menuitem"
              className="ctx-item danger"
              onClick={ctxDisconnect}
            >
              {t('terminal.ctxDisconnect')}
            </button>
          ) : (
            kind !== undefined && (
              <button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={ctxReconnect}
              >
                {t('terminal.reconnect')}
              </button>
            )
          )}
        </div>
      )}
      <CommandBlocksBar
        blocks={blocks}
        selectedBlockId={selectedBlockId}
        popoverOpen={blocksPopoverOpen}
        logStatus={logStatus}
        logError={logError}
        logBusy={logBusy}
        restoredNotice={restoredNotice}
        restoreFeedback={restoreFeedback}
        onClearRestored={handleClearOutput}
        onDismissRestored={handleDismissRestored}
        onDismissRestoreFeedback={handleDismissRestoreFeedback}
        onTogglePopover={() => setBlocksPopoverOpen((open) => !open)}
        onClosePopover={handleCloseBlocksPopover}
        onStepBlock={handleStepBlock}
        onJumpToBlock={handleJumpToBlock}
        onStopLog={handleStopLog}
        onRevealLogDir={handleRevealLogDir}
        onDismissLogError={handleDismissLogError}
      />
      {disconnect !== null && (
        <div role="alert" className="disconnect-banner">
          <span className="disconnect-dot" aria-hidden="true" />
          {/* S6：已建立会话的 closed 事件显示"连接已断开 · 本地化摘要"；
           * 重连时 session_open 拒绝属 pre-session 失败，只显示摘要，不得
           * 复用"连接已断开"；原文在 title（detail）。 */}
          <span className="disconnect-label" title={disconnect.failure.detail}>
            {disconnect.origin === 'closed'
              ? `${t('terminal.disconnected')} · ${failureSummary(t, disconnect.failure)}`
              : failureSummary(t, disconnect.failure)}
          </span>
          {kind !== undefined && (
            <button
              type="button"
              className="btn btn-primary disconnect-reconnect"
              onClick={handleReconnect}
              disabled={reconnecting}
            >
              {t('terminal.reconnect')}
            </button>
          )}
          <button
            type="button"
            className="btn disconnect-clear-output"
            data-testid="disconnect-clear-output"
            onClick={handleClearOutput}
          >
            {t('sessionRestore.clearOutput')}
          </button>
        </div>
      )}
      {/* 终端容器（fix wave B2）：顶部 8px 留白防首行字形被上缘裁切；
       * fit addon 以容器 computed height 减 .xterm 自身 padding 计行数，
       * 配套的 .terminal-host .xterm 底部对称留白见 components.css。
       * role=group + tabIndex=-1：命令面板发送成功后的程序化回焦目标
       * （xterm 桩/未就绪环境无 helper textarea 时聚焦容器本身，不进
       * Tab 顺序；组名提供可访问语义）。 */}
      <div
        ref={hostRef}
        className="terminal-host"
        role="group"
        tabIndex={-1}
        aria-label={t('terminal.hostLabel')}
        style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}
      />
    </div>
  )
}
