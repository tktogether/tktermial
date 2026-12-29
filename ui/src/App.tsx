//! 应用壳（Task 11 接管 + Task 12 页签化）：凭证口令覆盖层 → 主布局
//! （文件头 / 编号目录 / 会话页签 / 主区（台账或分屏终端）/ 图签栏）。
//!
//! - 两态规则（design-spec §3）：无页签 = 台账表为唯一主角，图签=选中行填充，
//!   状态格"未校验"，动作位 [接通↵]；有页签 = 页签行出现、主区=终端
//!   （SplitPane 常驻挂载全部页签），图签=活动 pane 字段。
//! - 台账键盘动线（§7.1/§11）：筛选框 ↑/↓ 在筛选结果中移动选中行（图签
//!   随选中填充）、Enter 接通选中行、Esc 清除筛选。
//! - 图签失败态落位（§7.4）：状态格只放短词；本地化摘要入备注格，原文
//!   detail 进备注 title（与断线态同构）。
//! - 连接流：目录/台账选中 → 接通（Enter 同效）→ workspace.openTab +
//!   session_open → setPaneSession 落位；新开 = 同书签另开页签；重连/重试 =
//!   原 pane 原位换绑。断线横幅展示本地化摘要（原文入 title）；TerminalView
//!   不传 kind（横幅不内置重连，避免上层会话 id 失同步），重连经图签动作位。
//! - 竞态守卫（T10 minor③/T11 模式）：App 层按 pane 自增代际丢弃在途 open
//!   的晚到 resolve——pane 已关闭/被取代时，晚到的 sessionId 立即 close 回收。
//! - 快捷键（T12）：Ctrl/Cmd+T 新建页签（本机 shell）、Ctrl+W 关闭页签、
//!   Ctrl/Cmd+\ 分屏（主区纵向二分）；输入框聚焦时仍生效，覆盖层打开时
//!   不接管（表单优先）。

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  ArrowRightLeft,
  Command,
  KeyRound,
  ListChecks,
  Lock,
  Maximize2,
  Minus,
  Minimize2,
  Moon,
  PanelLeft,
  Pencil,
  Plus,
  Settings,
  Sun,
  Trash2,
  X,
  Zap,
} from 'lucide-react'
import brandMark from './assets/brand-mark.svg'
import BookmarkTree from './features/connections/BookmarkTree'
import ConnectionForm, { type BookmarkFormInput } from './features/connections/ConnectionForm'
import CredentialForm from './features/connections/CredentialForm'
import type { CredentialFormInput } from './features/connections/ConnectionForm'
import { persistBookmark, OwnedCleanupError } from './features/connections/save'
import LedgerTable, { type LedgerStatus } from './features/connections/LedgerTable'
import { formatLastConnected } from './features/connections/time-format'
import ConfirmDialog from './components/ConfirmDialog'
import {
  ALERT_DIALOG_OPEN_EVENT,
  type AlertDialogOpenEventDetail,
} from './components/alertDialogStack'
import HostKeyDialog from './components/HostKeyDialog'
import TwoFactorPromptDialog from './features/totp/TwoFactorPromptDialog'
import { formatTotpBadge } from './features/totp/api'
import type { TwoFactorPromptPayload, TwoFactorResponder } from './features/totp/types'
import OverlayBackdrop from './components/OverlayBackdrop'
import OverlayErrorBoundary from './components/OverlayErrorBoundary'
import {
  addCredential,
  cleanupOrphanHostBindings,
  convertCredentialToHost,
  deleteBookmark as apiDeleteBookmark,
  deleteCredential,
  deleteCredentialWithCleanup,
  deleteGroup as apiDeleteGroup,
  deleteOwnedCredentialForBookmark,
  forgetKnownHost,
  listBookmarks,
  listCredentials,
  listGroups,
  listKnownHosts,
  reparentChildrenOnDelete,
  resetKnownHosts,
  updateCredential,
  upsertBookmark,
  upsertBookmarkConfirmedTarget,
  upsertGroup,
  vaultCleanupInertBindings,
  vaultDeleteMissingOwned,
  vaultDiagnoseBindings,
  type Bookmark,
  type CredentialSummary,
  type Group,
  type InertBindingDiagnostic,
  type KnownHostRecord,
  type MissingOwnedDiagnostic,
  type VaultBindingDiagnostics,
} from './features/connections/store'
import {
  assertConnectable,
  BATCH_CONNECT_MAX,
  type ConnectBlockReason,
} from './features/connections/connect-precheck'
import TitleBlock, { type TitlePhase } from './features/titleblock/TitleBlock'
import { shouldIgnoreTitleAction } from './features/titleblock/globalEnter'
import TabBar from './features/tabs/TabBar'
import SplitPane from './features/tabs/SplitPane'
import {
  bindingErrorI18nKey,
  closeSession,
  failureActionFor,
  failureForCode,
  failureFromCommandError,
  failureSummary,
  matchBindingErrorPrefix,
  openSession,
  writeSessionText,
  type HostKeyResponder,
  type SessionFailure,
  type SessionHostKeyInfo,
  type SessionKind,
} from './features/terminal/session'
import {
  AUTO_RECONNECT_MAX_ATTEMPTS,
  rollbackAutoReconnectAttempt,
} from './features/terminal/autoReconnect'
import { useWorkspace, type Pane, type PaneInit } from './stores/workspace'
import { useLatencyStore } from './stores/latencyStore'
import {
  notifyTransferSessionClosed,
  registerTransferHostSession,
  replaceTransferHostSession,
} from './features/sftp/transferSession'
import { useTransferEvents } from './features/sftp/useTransferEvents'
import { useTunnelEvents } from './features/tunnels/useTunnelEvents'
import { useTunnelStore } from './features/tunnels/store'
import { useMonitorStore } from './features/monitor/monitorStore'
import { useCommandBlocksStore } from './features/terminal/shellIntegration'
import { useHighlightStore } from './features/terminal/highlightStore'
import { listenSessionLogStatus } from './features/sessionLog/api'
import { useSessionLogStore } from './features/sessionLog/sessionLogStore'
import { parseSessionId } from './features/tunnels/types'
import { useTransferStore } from './features/sftp/transferStore'
import { useTransferHistoryStore } from './features/sftp/transferHistory'
import { clearPersistedPopoutViewContexts } from './features/sftp/sftpViewContext'
import SftpPopout, { SftpPopoutInvalid } from './features/sftp/SftpPopout'
import AppLockOverlay from './features/appLock/AppLockOverlay'
import {
  APP_LOCK_CHANGED_EVENT,
  dispatchAppLockUiClose,
  isAppLockStatusDto,
  isAppLockedError,
  lockApp,
  setAppLockUpdateBusy,
  type AppLockStatusDto,
} from './features/appLock/api'
import {
  installAppLockActivityReporter,
  useAppLockStore,
} from './features/appLock/appLockStore'
import { useSessionRestoreStore } from './features/sessionRestore/sessionRestoreStore'
import { useDataConsolidationStore } from './features/dataConsolidation/settingsStore'
import { useSyncStore } from './features/sync/syncStore'
import { runDataConsolidationMigration } from './features/dataConsolidation/migrationCoordinator'
const TransferOverview = lazy(() => import('./features/sftp/TransferOverview'))
const SettingsDialog = lazy(() => import('./features/settings/SettingsDialog'))
const QuickCommandManager = lazy(() => import('./features/quick-commands/QuickCommandManager'))
const QuickCommandPanel = lazy(() => import('./features/quick-commands/QuickCommandPanel'))
const ImportPreviewDialog = lazy(() => import('./features/import-export/ImportPreviewDialog'))
import {
  PAYLOAD_PARSE_FAILED_PHRASE,
  buildSuggestedExportFileName,
  exportBookmarksToPath,
  importBookmarksPreview,
  parseImportExportError,
  pickExportFile,
  pickImportFile,
  resolveImportExportErrorKey,
  revealLatestImportBackup,
  type ImportPreview,
} from './features/import-export/api'
import { focusPaneTerminal } from './features/terminal/terminalFocus'
import { notifyQuickCommandPaletteOpen } from './components/quickCommandPaletteGuard'
import UpdateAutoCheck from './features/update/UpdateAutoCheck'
import UpdateDialog from './features/update/UpdateDialog'
import { useUpdateStore } from './features/update/updateStore'
import CloseAskDialog from './features/window/CloseAskDialog'
import {
  applyWindowCloseRequest,
  useWindowCloseSettings,
} from './features/window/closeSettings'
import CursorBeacon from './features/cursor/CursorBeacon'
import {
  applyTransferBandwidth,
  applyTransferConcurrency,
  applyTransferSha256,
  useTransferSettingsStore,
} from './features/settings/transferSettings'
import { readPopoutBootstrap } from './features/sftp/popoutQuery'
import VaultOverlay, {
  RecoveryNoticeBar,
  VaultWindowControls,
} from './features/vault/VaultOverlay'
import {
  fetchBookmarksRecoveryNotice,
  fetchVaultStatus,
  type BookmarksRecoveryNotice,
  type VaultKeySource,
  type VaultStatus,
} from './features/vault/vault'
import { writeClipboardText } from './features/terminal/clipboard'
import {
  FAVORITES_FILTER_ID,
  RECENT_FILTER_ID,
  UNGROUPED_FILTER_ID,
  clampSidebarWidth,
  groupFilterForBookmark,
  groupSubtreeIds,
  loadSidebarCollapsed,
  loadSidebarWidth,
  loadWorkspacePrefs,
  saveSidebarCollapsed,
  saveSidebarWidth,
  saveWorkspacePrefs,
  SIDEBAR_WIDTH_DEFAULT,
  toggleGroupFilterId,
  type WorkspacePrefs,
} from './features/connections/workspace-prefs'
import { ThemeProvider } from './theme/ThemeProvider'
import { useTheme } from './theme/theme-utils'
import { installBrowserChrome } from './platform/browserChrome'
import { useRestoreRepaint } from './platform/terminalRestore'
import {
  closeWindow,
  destroyWindow,
  hideWindow,
  minimizeWindow,
  setTrayEnabled,
  toggleMaximizeWindow,
  useWindowMaximized,
} from './platform/windowControls'

/** 覆盖层路由。 */
type Overlay =
  | { type: 'newBookmark'; groupId: string | null }
  | { type: 'editBookmark'; bookmark: Bookmark }
  | { type: 'newGroup'; parentId: string | null }
  | { type: 'editGroup'; group: Group }
  | { type: 'credentials' }
  | { type: 'knownHosts' }
  | { type: 'newCredential' }
  | { type: 'editCredential'; credential: CredentialSummary }
  | { type: 'settings'; initialFocusSection?: 'security' }
  | { type: 'quickCommands' }
  | { type: 'importPreview'; filePath: string; preview: ImportPreview }

/** 指纹详情目标（S5）：host:port + 完整指纹（会话当前值或已记录值）。 */
interface FingerprintTarget {
  host: string
  port: number
  fingerprint: string
}

/** 图签指纹格展示形态（S5）：值 + 完整 title + 可打开详情的目标。 */
interface FingerprintView {
  value: string
  full?: string
  title?: string
  target: FingerprintTarget | null
}

/** known_hosts 缓存键（与记录文件 `<host>:<port>` 语义一致）。 */
function knownHostKey(host: string, port: number): string {
  return `${host}:${port}`
}

/** 从图签 host:port 文本解析地址（仅失败/断开 pane 无书签时的兜底）。 */
function parseHostPortValue(value: string): { host: string; port: number } | null {
  const index = value.lastIndexOf(':')
  if (index <= 0) return null
  const port = Number(value.slice(index + 1))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  return { host: value.slice(0, index), port }
}

/** 指纹短形态（Round 10）：`SHA256:…<尾段>`，完整值走 title。 */
function shortFingerprint(fingerprint: string): string {
  return `SHA256:…${fingerprint.slice(-10)}`
}

/** Tauri 命令错误规整为文案（AppError 序列化字符串 / Error / 其他）。 */
function describeError(error: unknown): string {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
}

/** 指纹提示是否必须按“变更”门控（D3）处理：
 * - `kind='changed'`；或
 * - 携带非空 `stored_fingerprint`（即使 kind 缺失/为 first）。
 * 该兜底防止旧版或不完整载荷把“已记录指纹不一致”降级为无复选框、可直接
 * 接受的首连形态（E1）。 */
function isChangedHostKeyPrompt(
  info: Pick<SessionHostKeyInfo, 'kind' | 'stored_fingerprint'>,
): boolean {
  return (
    info.kind === 'changed' ||
    (info.stored_fingerprint !== undefined &&
      info.stored_fingerprint !== null &&
      info.stored_fingerprint !== '')
  )
}

/** 指纹提示队列条目（S4）：事件载荷 + 答复通道 + 归属与 token。token 为
 * session_open 的关联 id：队列身份、复选框复位与后端答复定位。 */
interface HostKeyPromptEntry extends SessionHostKeyInfo {
  respond: HostKeyResponder
  token: string
  tabId: string
  paneId: string
}

/** 交互式 2FA 提示队列条目（M3 B3）：事件载荷 + 答复通道 + 归属页签/分屏。 */
interface TwoFactorPromptEntry extends TwoFactorPromptPayload {
  respond: TwoFactorResponder
  tabId: string
  paneId: string
}

/** 意外断线自动重连（Task 14）：延迟窗口（先留出断线横幅的可见时间）。 */
const AUTO_RECONNECT_DELAY_MS = 1_500
/** 自动重连成功后的稳定窗口：窗口内无再次断线才清零连续计数。 */
const AUTO_RECONNECT_STABLE_WINDOW_MS = 60_000
/** 可触发自动重连的失败码（仅传输类意外通道关闭；hostkey/凭证/认证类
 * 一律不自动，超时/连接失败也不纳入——避免把配置错误变成静默重试）。 */
const AUTO_RECONNECT_CODES: ReadonlySet<string> = new Set(['remote_channel_closed'])

function App() {
  // 浏览器 chrome 集中策略（App 根挂载一次）：输入原生提示治理 + 加速键
  // 抑制；MutationObserver 覆盖后续挂载的覆盖层/弹层输入。不改值、事件与
  // IME，只取消浏览器默认动作。
  useEffect(() => installBrowserChrome(), [])
  // 弹出窗口启动路由（F1 Task 2）：Rust initialization_script 注入上下文时
  // 只渲染 SftpPopout / 非法参数错误态，绕过主工作区与 Vault 覆盖层；主题
  // Provider 仍然包裹（深浅主题跟随本机持久化）。无注入/无 query → 主窗口。
  const bootstrap = useMemo(() => readPopoutBootstrap(), [])
  return (
    <ThemeProvider>
      {bootstrap.kind === 'popout' ? (
        <SftpPopout context={bootstrap.context} />
      ) : bootstrap.kind === 'invalid' ? (
        <SftpPopoutInvalid />
      ) : (
        <>
          {/* 关闭拦截与托盘常驻（F3）：主窗专属，且不依赖解锁状态——凭证库
           * 覆盖层/加载态期间关闭窗口同样按设置走三态。popout 窗口不挂载。 */}
          <WindowCloseController />
          {/* 鼠标晃动高亮信标（F4）：与 WindowCloseController 同层——主窗
           * 分支、覆盖层之外，vault 覆盖层/设置页/终端任何界面均生效；
           * 组件自身 pointer-events:none、aria-hidden，z-index 30 让位于
           * 全部对话框栈（层级决策见 CursorBeacon.tsx 头注）。 */}
          <CursorBeacon />
          <AppShell />
        </>
      )}
    </ThemeProvider>
  )
}

/**
 * 关闭到托盘：先确保托盘创建成功再隐藏窗口，返回是否已隐藏。
 *
 * 托盘创建失败（返回 false 或调用异常）时不隐藏：窗口保持可见，避免进程
 * 仍在却没有任何入口可找回。所有「最小化到系统托盘」路径（tray 模式关闭、
 * 关闭询问按钮）统一走此函数，保证托盘先于 hide。
 */
async function hideWithTray(): Promise<boolean> {
  let trayReady = false
  try {
    trayReady = await setTrayEnabled(true)
  } catch {
    trayReady = false
  }
  if (!trayReady) return false
  await hideWindow()
  return true
}

/** 关闭拦截与托盘常驻（F3）：
 * - 注册 `onCloseRequested`（挂载一次；回调内经 store `getState()` 读最新
 *   模式，不随设置变更重挂监听）：`"exit"` 不拦截（JS 层放行 destroy →
 *   Rust Destroyed → 退出）、`"tray"` 拦截并在确认托盘可用后隐藏窗口、
 *   `"ask"` 拦截并打开询问对话框（更新提示打开时同样询问；对话框背板
 *   z = 60+栈序，高于 vault 覆盖层(50)与更新提示/总览层(40 系)，见
 *   CloseAskDialog.tsx）；
 * - 「关闭主窗口时」模式变化时同步 `tray_set_enabled`（后端幂等；tray 模式
 *   创建托盘，其余移除）；
 * - 非 Tauri 环境（jsdom/浏览器）守卫为无操作，组件安全挂载。
 * 导出供 App 级测试直接挂载（不渲染 AppShell 即可验证拦截/托盘同步）。 */
export function WindowCloseController() {
  const [closeAskOpen, setCloseAskOpen] = useState(false)
  // 更新安装中：询问对话框禁用「最小化到系统托盘」并说明（安装即将退出
  // 进程，托盘无意义）；「退出」不受限。
  const updatePhase = useUpdateStore((s) => s.phase)
  const appLocked = useAppLockStore((s) => s.status?.locked === true)
  // 模式订阅仅为触发托盘同步 effect；关闭回调读 getState() 保证最新值。
  const closeMode = useWindowCloseSettings((s) => s.mode)
  const setCloseMode = useWindowCloseSettings((s) => s.setMode)
  // M3 B7：防止 exit/ask 关窗 flush 重入触发多次 destroyWindow；异常时必在 finally 复位。
  const exitFlushingRef = useRef(false)
  const runExitWithFlush = useCallback(async (shouldFlush: boolean): Promise<void> => {
    if (exitFlushingRef.current) return
    exitFlushingRef.current = true
    try {
      if (shouldFlush) {
        try {
          await useSessionRestoreStore.getState().flushActiveSnapshotsForExit(1500)
        } catch {
          // 尽力保存失败不阻塞退出。
        }
      }
      try {
        await setTrayEnabled(false)
      } catch {
        // 移除托盘失败仍继续销毁窗口。
      }
      await destroyWindow()
    } catch {
      // 销毁失败时释放锁位，允许后续重试关闭。
    } finally {
      exitFlushingRef.current = false
    }
  }, [])

  useEffect(() => {
    let unlisten: (() => void) | null = null
    let disposed = false
    void (async () => {
      if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        const win = getCurrentWindow()
        const un = await win.onCloseRequested((event) => {
          const modeNow = useWindowCloseSettings.getState().mode
          const restorePersist = useSessionRestoreStore.getState().persistEnabled
          const lockedNow = useAppLockStore.getState().status?.locked === true
          if (modeNow === 'exit' && restorePersist && !lockedNow) {
            event.preventDefault()
            void runExitWithFlush(true)
            return
          }
          applyWindowCloseRequest(event, {
            hide: () => hideWithTray(),
            onAsk: () => {
              // N-06：alertdialog 打开时不再叠加 CloseAsk（60 层会覆盖后开
              // 的 alertdialog）；按取消处理，窗口保留。
              if (document.querySelector('[role="alertdialog"]') !== null) return
              setCloseAskOpen(true)
            },
          })
        })
        if (disposed) un()
        else unlisten = un
      } catch {
        // 非 Tauri 环境/监听注册失败守卫（无关闭拦截时窗口按系统默认关闭）。
      }
    })()
    return () => {
      disposed = true
      if (unlisten !== null) unlisten()
    }
  }, [runExitWithFlush])

  // 挂载（读档恢复）与模式变更同步托盘：仅 tray 模式常驻；重复调用幂等。
  useEffect(() => {
    void setTrayEnabled(closeMode === 'tray')
  }, [closeMode])

  // N-06：任意 alertdialog 打开时关闭 CloseAsk（按取消处理，不托盘/不退出）；
  // CloseAsk 自身登记（kind='closeAsk'）不触发自我关闭。
  useEffect(() => {
    const onAlertDialogOpen = (event: Event): void => {
      const detail = (event as CustomEvent<AlertDialogOpenEventDetail>).detail
      if (detail?.kind === 'closeAsk') return
      setCloseAskOpen(false)
    }
    window.addEventListener(ALERT_DIALOG_OPEN_EVENT, onAlertDialogOpen)
    return () =>
      window.removeEventListener(ALERT_DIALOG_OPEN_EVENT, onAlertDialogOpen)
  }, [])

  const handleCloseAskTray = useCallback(
    (remember: boolean) => {
      setCloseAskOpen(false)
      void (async () => {
        // 与 tray 模式关闭共用 hideWithTray：无论是否勾选「记住」，都先确保
        // 托盘创建成功再隐藏（未勾选也必须创建托盘，否则窗口隐藏后进程仍在
        // 却没有任何入口可找回）。托盘创建失败则保持窗口可见，静默降级。
        const hidden = await hideWithTray()
        if (!hidden) return
        // 记住与否只决定是否持久化模式；写入放在托盘创建成功后，避免把无法
        // 兑现的 tray 模式落盘（下次关闭再次自动隐藏且仍无托盘）。
        if (remember) setCloseMode('tray')
      })()
    },
    [setCloseMode],
  )
  const handleCloseAskExit = useCallback(
    (remember: boolean) => {
      if (remember) setCloseMode('exit')
      setCloseAskOpen(false)
      const shouldFlush =
        useSessionRestoreStore.getState().persistEnabled &&
        useAppLockStore.getState().status?.locked !== true
      void runExitWithFlush(shouldFlush)
    },
    [setCloseMode, runExitWithFlush],
  )
  const handleCloseAskCancel = useCallback(() => setCloseAskOpen(false), [])

  return (
    <CloseAskDialog
      open={closeAskOpen}
      installing={updatePhase === 'installing'}
      lockOverlayActive={appLocked}
      onTray={handleCloseAskTray}
      onExit={handleCloseAskExit}
      onCancel={handleCloseAskCancel}
    />
  )
}

function AppShell() {
  const { t } = useTranslation()
  // 窗口恢复重绘（Round 6）：visibilitychange + Tauri onFocusChanged 双保险。
  useRestoreRepaint()
  const { theme, setTheme } = useTheme()
  // 自定义标题栏（Round 7）：最大化状态供图标切换。
  const maximized = useWindowMaximized()

  const [vaultStatus, setVaultStatus] = useState<'loading' | 'status-error' | VaultStatus>(
    'loading',
  )
  const appLockStatus = useAppLockStore((s) => s.status)
  const appLockHydrated = useAppLockStore((s) => s.hydrated)
  const appLockLoadError = useAppLockStore((s) => s.loadError)
  const appLocked = appLockStatus?.locked === true
  const appLockEnabled = appLockStatus?.enabled === true
  const bookmarksStoreStatus = useDataConsolidationStore((s) => s.bookmarksStoreStatus)
  const settingsHydratedRevision = useDataConsolidationStore(
    (s) => s.settingsHydratedRevision,
  )
  const hydratedSettings = useDataConsolidationStore((s) => s.settings)
  // 密钥来源（F2）：machine 时解锁覆盖层走免口令自动解锁流；快照读取失败按
  // 口令库呈现（既有解锁流兜底）。
  const [vaultKeySource, setVaultKeySource] = useState<VaultKeySource>('passphrase')
  // SEC-1 F-9：已解锁且磁盘仍为 v1（下次任何保存将备份并单向升级为 v2）。
  const [vaultUpgradePending, setVaultUpgradePending] = useState(false)
  // SEC-1 I-1：运行期检测到凭证库自动锁回时的提示（切回解锁层后可见）。
  const [vaultLockedNotice, setVaultLockedNotice] = useState<string | null>(null)
  // 启动时主机目录损坏隔离通知（G2-01）：可关闭，不阻塞解锁/主流程。
  const [recoveryNotice, setRecoveryNotice] = useState<BookmarksRecoveryNotice | null>(
    null,
  )
  const [recoveryNoticeDismissed, setRecoveryNoticeDismissed] = useState(false)
  const [importExportNotice, setImportExportNotice] = useState<{
    kind: 'success' | 'error'
    message: string
    retry?: () => void
  } | null>(null)
  const importExportBusyRef = useRef(false)
  const lastExportPathRef = useRef<string | null>(null)
  const [groups, setGroups] = useState<Group[]>([])
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([])
  const [credentials, setCredentials] = useState<CredentialSummary[]>([])
  // 主机指纹缓存（S5）：解锁后随书签一起加载；读取失败不阻塞书签，指纹格/
  // 列表显示"读取失败"（错误保留为独立状态）。
  const [knownHosts, setKnownHosts] = useState<KnownHostRecord[]>([])
  const [knownHostsError, setKnownHostsError] = useState<string | null>(null)
  // 清除/重建失败（S5 恢复路径）：在详情/列表覆盖层内显示，不静默关闭。
  const [knownHostsActionError, setKnownHostsActionError] = useState<string | null>(null)
  // 指纹详情（图签指纹格 Enter/Space）与待确认清除目标。
  const [fingerprintDetail, setFingerprintDetail] = useState<FingerprintTarget | null>(null)
  const [pendingFingerprintForget, setPendingFingerprintForget] = useState<FingerprintTarget | null>(
    null,
  )
  // 重建记录文件（损坏文件的恢复入口，danger 确认）。
  const [pendingKnownHostsReset, setPendingKnownHostsReset] = useState(false)
  const [fingerprintCopied, setFingerprintCopied] = useState(false)
  // 凭证引用计数（S1 显示“N 台主机”与共享凭证警告；引用完整性归 S2）。
  const credentialUsage = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const bookmark of bookmarks) {
      if (bookmark.credential_id !== null) {
        counts[bookmark.credential_id] = (counts[bookmark.credential_id] ?? 0) + 1
      }
    }
    return counts
  }, [bookmarks])
  // H2：凭证库只管理共享凭证（旧数据无 scope 视为共享）；host-owned 随主机
  // 管理，只在编辑主机中作为当前绑定出现。
  const sharedCredentials = useMemo(
    () => credentials.filter((credential) => credential.scope !== 'host'),
    [credentials],
  )
  // “整理单主机凭证”候选：共享且仅被 1 台主机引用（只加 owner 绑定，不复制
  // 或删除秘密，也不改主机 credential_id）。
  const singleHostShared = useMemo(
    () =>
      sharedCredentials.filter(
        (credential) =>
          credentialUsage[credential.id] === 1 &&
          bookmarks.some((bookmark) => bookmark.credential_id === credential.id),
      ),
    [bookmarks, credentialUsage, sharedCredentials],
  )
  // 遗留随主机凭证（崩溃/上次保存中断/主机已删除）：owner 有绑定，但已无
  // 任何书签引用。凭证库显示清理入口（后端仍会拒绝清理仍被引用的条目）。
  const orphanOwnedCredentials = useMemo(
    () =>
      credentials.filter(
        (credential) =>
          credential.scope === 'host' &&
          credential.owner_bookmark_id != null &&
          !bookmarks.some((bookmark) => bookmark.credential_id === credential.id),
      ),
    [bookmarks, credentials],
  )
  // SEC-1 Task 4 最小遗留入口（D7）：v1 legacy_unconfirmed 且 owner 主机仍存在。
  const legacyUnconfirmedCredentials = useMemo(
    () =>
      credentials
        .filter(
          (credential) =>
            credential.scope === 'host' &&
            credential.binding_state === 'legacy_unconfirmed' &&
            credential.owner_bookmark_id != null,
        )
        .map((credential) => ({
          credential,
          owner: bookmarks.find((b) => b.id === credential.owner_bookmark_id) ?? null,
        }))
        .filter((item): item is { credential: CredentialSummary; owner: Bookmark } => item.owner !== null),
    [bookmarks, credentials],
  )
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [overlay, setOverlay] = useState<Overlay | null>(null)
  // 全局传输总览（F3 Task 2）：主窗 header 入口；独立状态，关闭不影响
  // 页签/会话/传输。popout 走 App 顶层路由，不渲染本入口。
  const [overviewOpen, setOverviewOpen] = useState(false)
  // 命令面板（M2c Task 3）：Ctrl+Shift+P 或文件头图标打开；发送成功由
  // paletteFocusPaneRef 记录目标 pane，关闭后回焦该终端。
  const [paletteOpen, setPaletteOpen] = useState(false)
  const paletteFocusPaneRef = useRef<string | null>(null)
  /** 打开命令面板前先通知三类右键菜单关闭并回焦来源（F1），并同步关闭非阻塞型
   * overlay 与传输总览，避免命令面板与管理弹窗同屏重叠。 */
  const openPalette = useCallback((): void => {
    notifyQuickCommandPaletteOpen()
    setOverlay(null)
    setOverviewOpen(false)
    setPaletteOpen(true)
  }, [])
  // 待确认清理的遗留随主机凭证（H2b R3）：点击行内动作只打开确认，确认后
  // 才按 owner 执行清理（危险、初始焦点取消、Esc/背板不执行）。
  const [pendingOrphanCleanup, setPendingOrphanCleanup] = useState<CredentialSummary | null>(
    null,
  )
  // 待确认删除的凭证（R1 C1/C4：打开确认前按最新书签重新计数；usage 为
  // 即时权威引用数，0=普通确认，N>0=danger 确认）。
  const [pendingCredential, setPendingCredential] = useState<{
    credential: CredentialSummary
    usage: number
  } | null>(null)
  // 凭证删除的两阶段失败状态（S2）：引用已解除但删凭证失败 / 清引用失败；
  // 在凭证库覆盖层内显示（删除确认关闭后仍可见）。
  const [credentialDeleteError, setCredentialDeleteError] = useState<string | null>(null)
  // 凭证/书签数据刷新失败（R1 C4）：独立于删除状态显示，提供[重试刷新]，
  // 两阶段失败与刷新失败可同时可见。
  const [credentialRefreshError, setCredentialRefreshError] = useState<string | null>(null)
  // H2b：host-owned 清理失败（书签已保存/已删除，秘密仍在）。按 bookmarkId
  // 累积而非单槽覆盖：多个主机的清理失败必须同时可见、各自可重试。
  const [ownedCleanupErrors, setOwnedCleanupErrors] = useState<
    { bookmarkId: string; message: string }[]
  >([])
  // SEC-1 F-10：星标切换失败（绑定拒绝时不自动升级守卫、不弹原生框，回退星标并提示）。
  const [favoriteError, setFavoriteError] = useState<{
    bookmark: Bookmark
    message: string
    isBindingError: boolean
  } | null>(null)
  const upsertOwnedCleanupError = useCallback(
    (notice: { bookmarkId: string; message: string }): void => {
      setOwnedCleanupErrors((prev) => {
        const index = prev.findIndex((item) => item.bookmarkId === notice.bookmarkId)
        if (index === -1) return [...prev, notice]
        return prev.map((item, i) => (i === index ? notice : item))
      })
    },
    [],
  )
  const clearOwnedCleanupError = useCallback((bookmarkId: string): void => {
    setOwnedCleanupErrors((prev) => prev.filter((item) => item.bookmarkId !== bookmarkId))
  }, [])
  // H2b “整理单主机凭证”：待确认列表（批量或单条）、忙碌、部分失败汇总与成功提示。
  const [pendingConvert, setPendingConvert] = useState<CredentialSummary[] | null>(null)
  const [convertBusy, setConvertBusy] = useState(false)
  const [convertError, setConvertError] = useState<string | null>(null)
  const [convertNotice, setConvertNotice] = useState<string | null>(null)
  // SEC-1 Task 5（F-8）：绑定异常诊断、操作忙碌与二次确认目标。
  const [diagnostics, setDiagnostics] = useState<VaultBindingDiagnostics>({
    inert_bindings: [],
    missing_owned: [],
    orphan_bindings: [],
  })
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false)
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null)
  const [diagnosticsActionError, setDiagnosticsActionError] = useState<string | null>(null)
  const [diagnosticsActionBusy, setDiagnosticsActionBusy] = useState(false)
  const [pendingMissingDelete, setPendingMissingDelete] =
    useState<MissingOwnedDiagnostic | null>(null)
  const [pendingInertCleanup, setPendingInertCleanup] =
    useState<InertBindingDiagnostic[] | null>(null)
  const [pendingOrphanDiagCount, setPendingOrphanDiagCount] = useState<number | null>(null)
  const diagnosticsRequestGenRef = useRef(0)
  const credentialsBusy = convertBusy || diagnosticsActionBusy
  // 关闭其他/关闭右侧的批量确认（2026-12-03 spec §2；2026-12-04 裁定 U1）：
  // App 持有意图快照（kind/anchor/targetIds）与 ConfirmDialog；TabBar 只发
  // 意图。目标 >1 时先确认，1 个直接关闭；分屏页签按 1 个页签计。
  const [batchClose, setBatchClose] = useState<{
    kind: 'others' | 'right'
    anchorTabId: string
    targetIds: string[]
  } | null>(null)
  /** 批量关闭时锚点的右邻/左邻快照（U3：锚点意外不存在时右邻→左邻）。 */
  const batchNeighborsRef = useRef<{ right: string | null; left: string | null } | null>(null)
  /** 会话关闭失败（F6）：按会话记录页签标题，供错误条展示与重试关闭。 */
  const [closeFailures, setCloseFailures] = useState<
    { sessionId: string; tabTitle: string }[]
  >([])
  // 接通前预检拦截（S2）：未配置/悬空凭证 → 确认对话框 → 打开主机编辑表单，
  // 不创建页签。
  const [pendingConnectBlock, setPendingConnectBlock] = useState<{
    bookmark: Bookmark
    reason: ConnectBlockReason
  } | null>(null)
  // 台账多选批量接通确认（Track B B2.2 / I-4）：混选跳过或全部不可连时暂存目标 id，
  // 确认前按最新 bookmarks/credentials 二次 TOCTOU 复检；锁屏/锁库清零。
  const [pendingBatchConnect, setPendingBatchConnect] = useState<{
    targetIds: string[]
    totalCount: number
    connectableCount: number
    blockedCount: number
    firstBlockedId: string | null
  } | null>(null)
  // 主机指纹确认队列（Round 10/S3/S4）：后端握手挂起等待答复。同一时间只
  // 显示队首一条；当前条解决（接受/拒绝/超时/所属 pane 关闭）后显示下一条。
  // 关闭 pane/tab 时移除其全部提示并逐条答复拒绝；确认超时由后端独立期限
  // 触发（session_open 以 prompt timeout 拒绝），catch 路径撤销该 pane 提示。
  const [hostkeyQueue, setHostkeyQueue] = useState<HostKeyPromptEntry[]>([])
  // 队列的同步权威副本：事件/关闭/答复处理器在 React 状态提交前即可安全
  // 读写，避免快速连续操作落到过期闭包或重复答复。
  const hostkeyQueueRef = useRef<HostKeyPromptEntry[]>([])
  const hostkeyPrompt = hostkeyQueue[0] ?? null
  // M3 B3：交互式 2FA 提示队列（与指纹队列同构；关页签/分屏立即发 null 取消）。
  const [twoFactorQueue, setTwoFactorQueue] = useState<TwoFactorPromptEntry[]>([])
  const twoFactorQueueRef = useRef<TwoFactorPromptEntry[]>([])
  const twoFactorPrompt = twoFactorQueue[0] ?? null
  // 指纹确认被拒绝的本地化失败信息（按 pane 暂存，待 session_open 拒绝
  // 到达时补 detail 并落盘为 pane.failure；S6 结构化 {code,summary,detail}）。
  const hostkeyNoteRef = useRef(new Map<string, SessionFailure>())
  // 本机 shell 探测结果（Round 10 D）：图签"主机:端口"格显示完整路径/版本。
  const [localShellLabel, setLocalShellLabel] = useState<string | null>(null)
  // workspace 页签状态（store 记账，App 簿记会话生命周期）。
  const tabs = useWorkspace((s) => s.tabs)
  const activeTabId = useWorkspace((s) => s.activeTabId)
  // 更新提示层（Task 4）：打开期间全局快捷键不穿透到背景页签/会话。
  const updatePromptOpen = useUpdateStore((s) => s.promptOpen)
  // 传输进度/完成事件订阅（Task 11）：正 id 行挂接后端事件，增删跟随。
  useTransferEvents()
  // M2b 端口转发全局状态事件订阅（单实例，revision 去陈旧）。
  useTunnelEvents()
  // 在途 open 的代际守卫（按 pane 计）：pane 已关闭/被取代时晚到 resolve 回收。
  const openGenRef = useRef(new Map<string, number>())
  // 意外断线自动重连（Task 14）按 pane 记账：pending 定时器、连续尝试次数、
  // 稳定窗口定时器、进行中的自动尝试标记。关闭 pane/页签、手动重连与
  // 组件卸载时清理，避免泄漏与对已消失 pane 的迟到连接。
  const autoReconnectTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const autoReconnectStableTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const autoReconnectCountsRef = useRef(new Map<string, number>())
  const autoReconnectAttemptRef = useRef(new Set<string>())
  // 用户主动"断开连接"标记：sessionId → 所属 paneId。closed 事件到达时
  // 按 sessionId 识别并抑制自动重连；手动重连/关闭时按 paneId 清理，
  // 避免旧 sessionId 长期滞留（含 sessionId 复用的理论场景）。
  const deliberateDisconnectRef = useRef(new Map<string, string>())
  // 启动恢复只执行一次（StrictMode 双 effect 下由 ref 挡住；store 自身也
  // 只在本进程队列为空时载入，不覆盖已在跑任务）。
  const transferRestoreStartedRef = useRef(false)
  // F3 Task 4 R2：popout 视图快照清理也只执行一次（仅主窗启动；popout
  // 窗口不渲染 AppShell）。不依赖任何状态，避免重跑清掉运行中 popout 数据。
  const popoutViewCleanupStartedRef = useRef(false)
  // 传输并发设置（F5 Task 5-2）：启动时只应用一次当前 store 值（StrictMode
  // 与后续重渲染由 ref 挡住）。设置页的修改由设置页自己串行调用后端。
  const transferConcurrencyAppliedRef = useRef(false)
  // 传输带宽设置（F5 Task 5-3a）：同上，启动时只应用一次。
  const transferBandwidthAppliedRef = useRef(false)
  // 完成 SHA256 校验设置（F5 Task 5-3b）：同上，启动时只应用一次。
  const transferSha256AppliedRef = useRef(false)
  // 指纹缓存刷新代际（E2 顺手②）：并发刷新只采用最后一次请求结果，防止
  // 先发后到的旧快照覆盖新记录。
  const knownHostsRequestGenRef = useRef(0)
  // PSReadLine 历史预测注入定时器（Round 4-8）：卸载时全部清除。
  const injectionTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>())
  // 侧栏宽度 ref（拖拽结束持久化用——state 闭包在拖拽会话中不刷新）。
  const sidebarWidthRef = useRef(loadSidebarWidth(window.localStorage))
  // 停留状态（Round 4 续）：分组过滤 + 目录折叠集合，localStorage 持久化，
  // 首屏恢复"上次停留"（无存档 → 完整内容）。
  const [prefs, setPrefs] = useState<WorkspacePrefs>(() => loadWorkspacePrefs(window.localStorage))
  // 侧栏收起（Round 5）：tk-sidebar 持久化，首屏恢复上次状态。
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => loadSidebarCollapsed(window.localStorage))
  // 侧栏宽度（Round 5 续）：可拖拽调节（180-400px），tk-sidebar-width 持久化，
  // 双击分隔条复位 200px——显示完整第一原则：用户可拖宽看全名称。
  const [sidebarWidth, setSidebarWidth] = useState(() => loadSidebarWidth(window.localStorage))
  const startSidebarResize = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const main = e.currentTarget.parentElement
    if (main === null) return
    const mainLeft = main.getBoundingClientRect().left
    const move = (ev: PointerEvent): void => {
      setSidebarWidth(clampSidebarWidth(ev.clientX - mainLeft))
    }
    const stop = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      saveSidebarWidth(window.localStorage, sidebarWidthRef.current)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
  }, [])
  const [headerDate] = useState(() => new Date().toLocaleDateString('zh-CN'))

  // —— 数据装载（解锁后） ——

  const refresh = useCallback(async (): Promise<{
    bookmarks: Bookmark[]
    credentials: CredentialSummary[]
  }> => {
    const [nextBookmarks, nextGroups, nextCredentials] = await Promise.all([
      listBookmarks(),
      listGroups(),
      listCredentials(),
    ])
    setBookmarks(nextBookmarks)
    setGroups(nextGroups)
    setCredentials(nextCredentials)
    useLatencyStore.getState().pruneMissing(nextBookmarks.map((b) => b.id))
    return { bookmarks: nextBookmarks, credentials: nextCredentials }
  }, [])

  /** 主机指纹缓存（S5）：读取失败不抛出（书签/凭证加载不受影响），错误
   * 保留供指纹格与列表显示"读取失败"。 */
  const refreshKnownHosts = useCallback(async (): Promise<void> => {
    const gen = knownHostsRequestGenRef.current + 1
    knownHostsRequestGenRef.current = gen
    try {
      const records = await listKnownHosts()
      if (gen !== knownHostsRequestGenRef.current) return
      setKnownHosts(Array.isArray(records) ? records : [])
      setKnownHostsError(null)
    } catch (error) {
      if (gen !== knownHostsRequestGenRef.current) return
      setKnownHosts([])
      setKnownHostsError(describeError(error))
    }
  }, [])

  /** host:port → 记录（图签指纹格与详情共用）。 */
  const knownHostsByHostPort = useMemo(() => {
    const map = new Map<string, KnownHostRecord>()
    for (const record of knownHosts) {
      map.set(knownHostKey(record.host, record.port), record)
    }
    return map
  }, [knownHosts])

  const formatImportExportError = useCallback(
    (raw: unknown): string => {
      const parsed = parseImportExportError(raw)
      const { key, includeParsePhrase } = resolveImportExportErrorKey(parsed)
      const base = t(key)
      return includeParsePhrase && !base.includes(PAYLOAD_PARSE_FAILED_PHRASE)
        ? `${base} (${PAYLOAD_PARSE_FAILED_PHRASE})`
        : base
    },
    [t],
  )

  const runExportToPathRef = useRef<(path: string) => Promise<void>>(async () => {})
  const handleExportHostsRef = useRef<() => void>(() => {})
  const handleImportHostsRef = useRef<() => void>(() => {})
  const handleRevealImportBackupRef = useRef<() => void>(() => {})

  const runExportToPath = useCallback(
    async (path: string): Promise<void> => {
      if (importExportBusyRef.current) return
      importExportBusyRef.current = true
      lastExportPathRef.current = path
      try {
        const result = await exportBookmarksToPath(path, true)
        const base = t('importExport.exportSuccess', {
          groups: result.groupCount,
          hosts: result.bookmarkCount,
          tunnels: result.tunnelCount,
        })
        const message = result.omittedCredentialNames
          ? `${base} ${t('importExport.exportSuccessLockedNote')}`
          : base
        setImportExportNotice({ kind: 'success', message })
      } catch (raw: unknown) {
        const parsed = parseImportExportError(raw)
        const shouldRepick =
          parsed.code === 'target_exists' || parsed.code === 'unsafe_path'
        const retryPath = lastExportPathRef.current
        setImportExportNotice({
          kind: 'error',
          message: formatImportExportError(raw),
          retry: shouldRepick
            ? () => handleExportHostsRef.current()
            : retryPath !== null
              ? () => void runExportToPathRef.current(retryPath)
              : undefined,
        })
      } finally {
        importExportBusyRef.current = false
      }
    },
    [formatImportExportError, t],
  )

  const handleExportHosts = useCallback((): void => {
    if (importExportBusyRef.current) return
    void pickExportFile(buildSuggestedExportFileName())
      .then((picked) => {
        if (picked === null) return
        void runExportToPathRef.current(picked)
      })
      .catch((raw: unknown) => {
        setImportExportNotice({
          kind: 'error',
          message: formatImportExportError(raw),
          retry: () => handleExportHostsRef.current(),
        })
      })
  }, [formatImportExportError])

  const handleImportHosts = useCallback((): void => {
    if (importExportBusyRef.current) return
    importExportBusyRef.current = true
    void pickImportFile()
      .then(async (picked) => {
        if (picked === null) return
        const preview = await importBookmarksPreview(picked)
        setImportExportNotice(null)
        setPaletteOpen(false)
        setOverviewOpen(false)
        setOverlay({ type: 'importPreview', filePath: picked, preview })
      })
      .catch((raw: unknown) => {
        setImportExportNotice({
          kind: 'error',
          message: formatImportExportError(raw),
          retry: () => handleImportHostsRef.current(),
        })
      })
      .finally(() => {
        importExportBusyRef.current = false
      })
  }, [formatImportExportError])

  const handleRevealImportBackup = useCallback((): void => {
    void revealLatestImportBackup()
      .then((res) => {
        if (res.status === 'empty') {
          setImportExportNotice({
            kind: 'success',
            message: t('importExport.backupNone'),
          })
        } else {
          setImportExportNotice({
            kind: 'success',
            message: t('importExport.backupRevealed', { name: res.backup.name }),
          })
        }
      })
      .catch(() => {
        setImportExportNotice({
          kind: 'error',
          message: t('importExport.backupRevealFailed'),
          retry: () => handleRevealImportBackupRef.current(),
        })
      })
  }, [t])

  useEffect(() => {
    runExportToPathRef.current = runExportToPath
    handleExportHostsRef.current = handleExportHosts
    handleImportHostsRef.current = handleImportHosts
    handleRevealImportBackupRef.current = handleRevealImportBackup
  }, [handleExportHosts, handleImportHosts, handleRevealImportBackup, runExportToPath])

  /** 读取凭证库状态：失败进入 status-error（不静默当作 locked），可重新检查。 */
  const checkVaultStatus = useCallback((): void => {
    setVaultStatus('loading')
    void fetchVaultStatus().then(
      ({ status, keySource, upgrade_pending }) => {
        setVaultKeySource(keySource)
        setVaultUpgradePending(upgrade_pending === true)
        setVaultStatus(status)
      },
      () => setVaultStatus('status-error'),
    )
  }, [])

  /** 刷新凭证库状态快照（I-1）：同步 status/key_source/upgrade_pending；
   * 若后端已锁回（非 unlocked且 syncLocked 为真），清脏状态并提示用户重新解锁。 */
  const refreshVaultStatus = useCallback(
    async (options?: { syncLocked?: boolean }): Promise<void> => {
      const syncLocked = options?.syncLocked ?? true
      try {
        const snapshot = await fetchVaultStatus()
        setVaultKeySource(snapshot.keySource)
        setVaultUpgradePending(snapshot.upgrade_pending === true)
        if (syncLocked && snapshot.status !== 'unlocked') {
          setDiagnostics({ inert_bindings: [], missing_owned: [], orphan_bindings: [] })
          setDiagnosticsError(null)
          setConvertError(null)
          setConvertNotice(null)
          setCredentialRefreshError(null)
          setDiagnosticsActionError(null)
          setPendingMissingDelete(null)
          setPendingInertCleanup(null)
          setPendingOrphanDiagCount(null)
          setPendingBatchConnect(null)
          useLatencyStore.getState().clearAll()
          setOverlay(null)
          const pending2fa = twoFactorQueueRef.current
          if (pending2fa.length > 0) {
            twoFactorQueueRef.current = []
            setTwoFactorQueue([])
            for (const entry of pending2fa) {
              try {
                entry.respond(null, null)
              } catch (error) {
                // 锁屏触发取消导致的 app_locked 静默吞掉，绝不弹错误 toast（I3）。
                if (!isAppLockedError(error)) {
                  // 取消路径不弹出错误提示。
                }
              }
            }
          }
          setVaultLockedNotice(t('vault.autoLockedNotice'))
          setVaultStatus(snapshot.status)
        } else if (snapshot.status === 'unlocked') {
          setVaultStatus('unlocked')
        }
      } catch {
        // 保留当前状态提示，避免覆盖主操作错误。
      }
    },
    [t],
  )

  /** 只读诊断绑定异常（SEC-1 F-8）：失败保留独立错误与重试入口，绝不吞错。 */
  const loadBindingDiagnostics = useCallback(async (): Promise<void> => {
    const gen = diagnosticsRequestGenRef.current + 1
    diagnosticsRequestGenRef.current = gen
    setDiagnosticsLoading(true)
    try {
      const raw = await vaultDiagnoseBindings()
      if (gen !== diagnosticsRequestGenRef.current) return
      const normalized: VaultBindingDiagnostics =
        raw !== null && typeof raw === 'object'
          ? {
              inert_bindings: Array.isArray(raw.inert_bindings) ? raw.inert_bindings : [],
              missing_owned: Array.isArray(raw.missing_owned) ? raw.missing_owned : [],
              orphan_bindings: Array.isArray(raw.orphan_bindings) ? raw.orphan_bindings : [],
            }
          : { inert_bindings: [], missing_owned: [], orphan_bindings: [] }
      setDiagnostics(normalized)
      setDiagnosticsError(null)
    } catch (error) {
      if (gen !== diagnosticsRequestGenRef.current) return
      setDiagnosticsError(describeError(error))
    } finally {
      if (gen === diagnosticsRequestGenRef.current) {
        setDiagnosticsLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    checkVaultStatus()
  }, [checkVaultStatus])

  // 更新提示层（Task 4）是系统级模态：打开时关闭只读的传输总览，避免两层
  // 焦点陷阱互相抢焦点。设置页由自身让出焦点与 Esc。
  useEffect(() => {
    if (updatePromptOpen) setOverviewOpen(false)
  }, [updatePromptOpen])

  // 恢复通知只读取一次：失败静默（不阻断启动），提示可关闭且不重复弹出。
  useEffect(() => {
    let active = true
    void fetchBookmarksRecoveryNotice().then(
      (notice) => {
        if (active) setRecoveryNotice(notice)
      },
      () => {},
    )
    return () => {
      active = false
    }
  }, [])

  // F3 Task 4 R2：应用重启后后端 session id 可能复用，主窗启动先丢弃上一
  // 进程写入的 `tk-sftp-popout-view`。同一次运行内 popout 关闭重开仍可恢复；
  // 只有主窗（本组件）执行，popout 窗口不清理。ref 守卫兼作 StrictMode 与
  // 后续重渲染的一次性保护，避免清掉已打开 popout 的存储。
  useEffect(() => {
    if (popoutViewCleanupStartedRef.current) return
    popoutViewCleanupStartedRef.current = true
    clearPersistedPopoutViewContexts()
  }, [])

  // 重启恢复（Task 11）：上一次进程遗留的未完成传输进入 restore-pending，
  // 待用户打开对应主机会话后可恢复。F2 Task 1：主窗口启动加载传输历史
  // （只读历史键；popout 不挂载 AppShell，历史持久化由本窗口独占）。
  // StrictMode 下只执行一次。
  useEffect(() => {
    if (transferRestoreStartedRef.current) return
    transferRestoreStartedRef.current = true
    useTransferHistoryStore.getState().load()
    useTransferStore.getState().restoreFromStorage()
  }, [])

  // 启动应用持久化的传输并发（F5 Task 5-2）：只执行一次；失败静默（不阻断
  // 启动，设置页修改时显示错误）。promise chain 保证先于/后于设置页修改
  // 的调用仍按用户操作顺序落定。
  useEffect(() => {
    if (transferConcurrencyAppliedRef.current) return
    transferConcurrencyAppliedRef.current = true
    const { concurrency } = useTransferSettingsStore.getState().settings
    void applyTransferConcurrency(concurrency).catch(() => {})
  }, [])

  // 启动应用持久化的传输带宽（F5 Task 5-3a）：同样只执行一次，失败静默。
  useEffect(() => {
    if (transferBandwidthAppliedRef.current) return
    transferBandwidthAppliedRef.current = true
    const { bandwidthKBps } = useTransferSettingsStore.getState().settings
    void applyTransferBandwidth(bandwidthKBps).catch(() => {})
  }, [])

  // 启动应用持久化的完成 SHA256 校验（F5 Task 5-3b）：同样只执行一次，
  // 失败静默（不阻断启动，设置页修改时显示错误）。
  useEffect(() => {
    if (transferSha256AppliedRef.current) return
    transferSha256AppliedRef.current = true
    const { verifySha256 } = useTransferSettingsStore.getState().settings
    void applyTransferSha256(verifySha256).catch(() => {})
  }, [])

  useEffect(() => {
    if (vaultStatus === 'unlocked' && !appLocked) {
      void refresh().catch(() => {})
      // 指纹缓存独立加载：失败不阻塞书签/凭证（错误由指纹格显示）。
      void refreshKnownHosts()
    }
  }, [vaultStatus, appLocked, refresh, refreshKnownHosts])

  // Phase 1a（F2）：等待应用锁状态就绪且主窗未锁屏后再调度幂等一次性迁移与状态对账。
  useEffect(() => {
    if (!appLockHydrated || appLocked) return
    void runDataConsolidationMigration()
  }, [appLockHydrated, appLocked])

  // Phase 1a（F3）：Rust 规范设置水合或损坏重置后，同步将权威 verifySha256 下发至后端传输引擎。
  useEffect(() => {
    if (appLocked || settingsHydratedRevision === 0 || hydratedSettings === null) return
    void applyTransferSha256(hydratedSettings.transferVerifySha256).catch(() => {})
  }, [appLocked, settingsHydratedRevision, hydratedSettings])

  // 指纹详情 / 记录列表 / 凭证库覆盖层的 Esc 关闭（S5/SEC-1）：确认对话框打开时
  // 不接管（Esc 归 ConfirmDialog 取消，避免同时关闭下层覆盖层）；系统级更新提示
  // 打开时同样让出（Esc 归 UpdateDialog）；凭证整理忙碌期不关闭凭证库。
  useEffect(() => {
    if (
      fingerprintDetail === null &&
      overlay?.type !== 'knownHosts' &&
      overlay?.type !== 'credentials'
    ) {
      return
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (updatePromptOpen) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      if (fingerprintDetail !== null) {
        setFingerprintDetail(null)
        setKnownHostsActionError(null)
      } else if (overlay?.type === 'credentials' && credentialsBusy) {
        return
      } else {
        setOverlay(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [credentialsBusy, fingerprintDetail, overlay, updatePromptOpen])

  // —— 会话流（App 层统一簿记会话 id；workspace store 只记账状态） ——

  const paneExists = useCallback((paneId: string): boolean => {
    return useWorkspace
      .getState()
      .tabs.some((tab) => tab.panes.some((p) => p.id === paneId))
  }, [])

  /** 提交指纹队列（同步更新 ref + React 状态）。 */
  const commitHostkeyQueue = useCallback((next: HostKeyPromptEntry[]): void => {
    hostkeyQueueRef.current = next
    setHostkeyQueue(next)
  }, [])

  /** 提示入队（防止重复 token）。pane 已关闭时立即答复拒绝，不展示无法
   * 答复的提示（监听保持期内的迟到事件）。 */
  const enqueueHostkeyPrompt = useCallback(
    (entry: HostKeyPromptEntry): void => {
      if (!paneExists(entry.paneId)) {
        entry.respond(false)
        return
      }
      if (hostkeyQueueRef.current.some((p) => p.token === entry.token)) return
      commitHostkeyQueue([...hostkeyQueueRef.current, entry])
    },
    [commitHostkeyQueue, paneExists],
  )

  /** 移除满足条件的提示。`respondReject=true`（关闭 pane/tab）时逐条答复
   * 拒绝并清理其备注；会话失败路径（false）保留备注给 beginOpen catch 落位
   * （后端待答复项已随连接结束清理）。 */
  const removeHostkeyPrompts = useCallback(
    (predicate: (entry: HostKeyPromptEntry) => boolean, respondReject: boolean): void => {
      const removed = hostkeyQueueRef.current.filter(predicate)
      if (removed.length === 0) return
      commitHostkeyQueue(hostkeyQueueRef.current.filter((p) => !predicate(p)))
      if (!respondReject) return
      for (const entry of removed) {
        hostkeyNoteRef.current.delete(entry.paneId)
        entry.respond(false)
      }
    },
    [commitHostkeyQueue],
  )

  /** 解决队首提示（接受/拒绝），队列推进到下一提示。拒绝按类别暂存结构化
   * 失败，待该 pane 的 session_open 拒绝到达后补 detail 并落为 pane.failure。
   * `token` 由激活来源声明所操作的提示：队列已推进后的迟到/重复激活（按住
   * Enter 的自动重复 click、双击、旧渲染闭包）不得答复下一条提示。 */
  const resolveHostkeyPrompt = useCallback(
    (accept: boolean, token?: string): void => {
      const current = hostkeyQueueRef.current[0]
      if (current === undefined) return
      if (token !== undefined && current.token !== token) return
      commitHostkeyQueue(hostkeyQueueRef.current.slice(1))
      if (accept) {
        hostkeyNoteRef.current.delete(current.paneId)
      } else {
        hostkeyNoteRef.current.set(
          current.paneId,
          failureForCode(
            isChangedHostKeyPrompt(current)
              ? 'hostkey_changed_rejected'
              : 'hostkey_first_rejected',
          ),
        )
      }
      current.respond(accept)
    },
    [commitHostkeyQueue],
  )

  /** 提交 2FA 提示队列（同步更新 ref + React 状态）。 */
  const commitTwoFactorQueue = useCallback((next: TwoFactorPromptEntry[]): void => {
    twoFactorQueueRef.current = next
    setTwoFactorQueue(next)
  }, [])

  /** 2FA 提示入队（防重复 (token, challengeId)；pane 已关闭立即取消）。 */
  const enqueueTwoFactorPrompt = useCallback(
    (entry: TwoFactorPromptEntry): void => {
      if (!paneExists(entry.paneId)) {
        entry.respond(null, null)
        return
      }
      if (
        twoFactorQueueRef.current.some(
          (p) => p.token === entry.token && p.challengeId === entry.challengeId,
        )
      ) {
        return
      }
      commitTwoFactorQueue([...twoFactorQueueRef.current, entry])
    },
    [commitTwoFactorQueue, paneExists],
  )

  /** 移除满足条件的 2FA 提示；`respondCancel=true` 时立即通知后端取消。 */
  const removeTwoFactorPrompts = useCallback(
    (predicate: (entry: TwoFactorPromptEntry) => boolean, respondCancel: boolean): void => {
      const removed = twoFactorQueueRef.current.filter(predicate)
      if (removed.length === 0) return
      commitTwoFactorQueue(twoFactorQueueRef.current.filter((p) => !predicate(p)))
      if (!respondCancel) return
      for (const entry of removed) {
        entry.respond(null, null)
      }
    },
    [commitTwoFactorQueue],
  )

  /** 解决队首 2FA 提示（按 (token, challengeId) 核对防跨轮误答）。 */
  const resolveTwoFactorPrompt = useCallback(
    (
      responses: string[] | null,
      useSavedTotpIndex: number | null,
      token?: string,
      challengeId?: number,
    ): void => {
      const current = twoFactorQueueRef.current[0]
      if (current === undefined) return
      if (token !== undefined && current.token !== token) return
      if (challengeId !== undefined && current.challengeId !== challengeId) return
      commitTwoFactorQueue(twoFactorQueueRef.current.slice(1))
      current.respond(responses, useSavedTotpIndex)
    },
    [commitTwoFactorQueue],
  )

  /** PSReadLine 历史预测注入（Round 4-8，仅本机 PowerShell 会话）：shell
   * 就绪后延时 500ms 写入一行 PSReadLine 配置——逐会话生效、不改用户
   * profile；PS5.1/无 PSReadLine 时静默无操作。pane 已关闭则跳过。 */
  const schedulePredictionInjection = useCallback(
    (sessionId: string, kind: SessionKind): void => {
      if (!('Local' in kind) || kind.Local.shell !== 'powershell') return
      const timer = setTimeout(() => {
        injectionTimersRef.current.delete(timer)
        // PS7 + PSReadLine 2.1 → 内联 ghost 历史预测；PS5.1（无 PredictionSource
        // 参数）→ try/catch 静默无操作（参数绑定错误不受 -ErrorAction 管辖）。
        void writeSessionText(
          sessionId,
          'if (Get-Module PSReadLine) { try { Set-PSReadLineOption -PredictionSource History -ErrorAction Stop } catch { } }\r',
        ).catch(() => {})
      }, 500)
      injectionTimersRef.current.add(timer)
    },
    [],
  )

  // 本机 shell 探测（解锁后一次）：openLocal 用它填图签 hostPort。
  // I-1：静态导入 invoke + 卸载守卫 + 异步 Promise 包装，兼容 Vitest vi.fn() 返回 undefined。
  useEffect(() => {
    if (vaultStatus !== 'unlocked') return
    let active = true
    void Promise.resolve()
      .then(() => invoke<string>('shell_probe'))
      .then((label) => {
        if (active && typeof label === 'string') setLocalShellLabel(label)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [vaultStatus])

  /** 清除某 pane 的稳定窗口定时器但保留连续计数：意外 established closed /
   * 重新安排自动重连时必须调用——窗口内再次断线累计计数，旧窗口不得在断线
   * 或慢重连期间无条件清零（否则周期 flap 可突破每 pane 上限）。 */
  const clearAutoReconnectStableTimer = useCallback((paneId: string): void => {
    const stableTimer = autoReconnectStableTimersRef.current.get(paneId)
    if (stableTimer !== undefined) {
      clearTimeout(stableTimer)
      autoReconnectStableTimersRef.current.delete(paneId)
    }
  }, [])

  /** 取消某 pane 的 pending 自动重连与全部自动重连记账（定时器/连续计数/
   * 进行中标记/稳定窗口）。用于 pane/页签关闭、手动重连、卸载——保证不会
   * 对已关闭 pane 发起迟到连接，也保证手动重连从零计数。 */
  const cancelAutoReconnect = useCallback(
    (paneId: string): void => {
      const timer = autoReconnectTimersRef.current.get(paneId)
      if (timer !== undefined) {
        clearTimeout(timer)
        autoReconnectTimersRef.current.delete(paneId)
      }
      clearAutoReconnectStableTimer(paneId)
      autoReconnectCountsRef.current.delete(paneId)
      autoReconnectAttemptRef.current.delete(paneId)
    },
    [clearAutoReconnectStableTimer],
  )

  /** 清除某 pane 的全部主动断开标记（按 paneId 归属清理，含已不在 pane 上
   * 的旧 sessionId）：用于手动重连、页签/pane 关闭与卸载，防止 sessionId
   * 复用时残留标记误抑制自动重连。 */
  const clearDeliberateDisconnect = useCallback((paneId: string): void => {
    for (const [sessionId, owner] of deliberateDisconnectRef.current) {
      if (owner === paneId) deliberateDisconnectRef.current.delete(sessionId)
    }
  }, [])

  /** 自动重连成功：启动 60s 稳定窗口；只有窗口内无再次断线且无 pending/进行中
   * 自动尝试时才清零连续计数（窗口内再次断线累计计数，受每 pane 上限约束）。 */
  const startAutoReconnectStableWindow = useCallback((paneId: string): void => {
    clearAutoReconnectStableTimer(paneId)
    const timer = setTimeout(() => {
      autoReconnectStableTimersRef.current.delete(paneId)
      // 防御竞态：若窗口期间已发生断线（正常路径已清除本定时器），或仍有
      // pending/进行中的自动尝试（慢重连跨越窗口），旧窗口不得清零计数。
      if (
        autoReconnectTimersRef.current.has(paneId) ||
        autoReconnectAttemptRef.current.has(paneId)
      ) {
        return
      }
      autoReconnectCountsRef.current.delete(paneId)
    }, AUTO_RECONNECT_STABLE_WINDOW_MS)
    autoReconnectStableTimersRef.current.set(paneId, timer)
  }, [clearAutoReconnectStableTimer])

  /** 记录关闭失败（F6/N1）：终端“断开连接”等已在组件内尝试关闭的路径只
   * 上报记录，由全局错误条展示并可重试。 */
  const recordCloseFailure = useCallback((sessionId: string, tabTitle: string): void => {
    setCloseFailures((prev) =>
      prev.some((item) => item.sessionId === sessionId)
        ? prev
        : [...prev, { sessionId, tabTitle }],
    )
  }, [])

  /** 关闭单个会话并记录失败（F6）：成功清除该条错误，失败保留供重试。 */
  const attemptCloseSession = useCallback(
    (sessionId: string, tabTitle: string): void => {
      void closeSession(sessionId).then(
        () => {
          setCloseFailures((prev) => prev.filter((item) => item.sessionId !== sessionId))
        },
        () => recordCloseFailure(sessionId, tabTitle),
      )
    },
    [recordCloseFailure],
  )

  /** 晚到回收/终端断开的标签：页签/pane 标题；不可得用「会话 + 短 id」。 */
  const closeLabelForPane = useCallback(
    (tabId: string, paneId: string, sessionId: string): string => {
      const pane = useWorkspace
        .getState()
        .tabs.find((tab) => tab.id === tabId)
        ?.panes.find((item) => item.id === paneId)
      const title = pane?.title.trim() ?? ''
      if (title.length > 0) return title
      const hostPort = pane?.hostPort.trim() ?? ''
      if (hostPort.length > 0) return hostPort
      return t('tabs.sessionFallback', { id: sessionId.slice(0, 8) })
    },
    [t],
  )

  /** 为 pane 发起 session_open：代际守卫丢弃晚到 resolve（T10 minor③/T11
   * 模式）——pane 已被关闭时晚到的 sessionId 立即 close 回收。
   * Round 4-3：SSH 连接各阶段标记实时写入 pane.progress（过程条渲染；
   * appendPaneProgress 对已关闭 pane 无操作）。 */
  const beginOpen = useCallback(
    (tabId: string, paneId: string, kind: SessionKind): void => {
      const gen = (openGenRef.current.get(paneId) ?? 0) + 1
      openGenRef.current.set(paneId, gen)
      // 新一轮连接：清掉上一轮遗留的指纹备注。
      hostkeyNoteRef.current.delete(paneId)
      void openSession(
        kind,
        (mark) => {
          useWorkspace.getState().appendPaneProgress(tabId, paneId, mark)
          if (
            'Ssh' in kind &&
            mark.stage === 'dial' &&
            openGenRef.current.get(paneId) === gen &&
            paneExists(paneId)
          ) {
            useLatencyStore.getState().recordLatency(kind.Ssh.bookmark_id, mark.ms, 'connect')
          }
        },
        (info, respond, token) => {
          // 已确认的指纹才写入图签（确认前不得提前显示服务器出示值，
          // design-spec §2.2：首连/变更确认期间指纹格保持"—"）。
          if (!info.needs_confirm) {
            // S5 E3：hostkey 事件携带本次实际 host/port，作为会话地址快照
            // （书签后续编辑不影响详情/清除目标）。
            if (openGenRef.current.get(paneId) === gen && paneExists(paneId)) {
              useWorkspace.getState().setPaneHostKeyTarget(tabId, paneId, info.host, info.port)
              useWorkspace.getState().setPaneFingerprint(tabId, paneId, info.fingerprint)
            }
            return
          }
          // 过期代际（pane 已重连/关闭）或 pane 已不存在的迟到提示：答复
          // 拒绝，避免出现在队列里无法归属/无法答复的条目。
          if (openGenRef.current.get(paneId) !== gen || !paneExists(paneId)) {
            respond(false)
            return
          }
          // 确认提示同样钉住本次尝试地址（首连/变更确认期间详情不可用，
          // 但接受后失败路径的缓存查对应按该地址）。
          useWorkspace.getState().setPaneHostKeyTarget(tabId, paneId, info.host, info.port)
          // 首连/指纹变更：入队（同一时间只显示队首一条；后端握手挂起）。
          enqueueHostkeyPrompt({ ...info, respond, token, tabId, paneId })
        },
        (info, respond, token) => {
          if (openGenRef.current.get(paneId) !== gen || !paneExists(paneId)) {
            respond(null, null)
            return
          }
          enqueueTwoFactorPrompt({ ...info, token, respond, tabId, paneId })
        },
      )
        .then((id) => {
          removeTwoFactorPrompts((entry) => entry.paneId === paneId, false)
          if (openGenRef.current.get(paneId) !== gen || !paneExists(paneId)) {
            // 晚到回收同样走统一失败记录（F6 残余）：面板/页签已关闭时无法
            // 用当前页签标题，退化为「会话 + 短 id」。
            attemptCloseSession(id, closeLabelForPane(tabId, paneId, id))
            return
          }
          useWorkspace.getState().setPaneSession(tabId, paneId, id)
          // Task 14：本次连接来自自动重连 → 进入 60s 稳定窗口（窗口内再次
          // 断线继续计数，届满才清零）。
          if (autoReconnectAttemptRef.current.delete(paneId)) {
            startAutoReconnectStableWindow(paneId)
          }
          // Task 11：SSH 会话登记 hostId → sessionId（传输恢复门控）；
          // 本地会话无书签，不参与恢复。
          if ('Ssh' in kind) {
            registerTransferHostSession(kind.Ssh.bookmark_id, id)
            const numericSessionId = parseSessionId(id)
            if (numericSessionId !== null) {
              useTunnelStore.getState().activateSession(numericSessionId)
              void useTunnelStore.getState().fetchSession(numericSessionId)
            }
          }
          // Round 9：SSH 已建立态后端戳记书签 last_connected_at——刷新书签
          // 列表令台账"上次连接"列与图签"上次会话"即时更新（本地会话无戳记，
          // 刷新为幂等无害）。
          void refresh().catch(() => {})
          // S5：连接建立即可能新增/更新 known_hosts 记录（首连接受/变更
          // 接受）——同步刷新指纹缓存，未连接选中行与详情显示最新记录。
          void refreshKnownHosts()
          // PSReadLine 预测注入（本机 PowerShell）；pane 随后关闭时
          // session_write 失败被捕获为无操作。
          schedulePredictionInjection(id, kind)
        })
        .catch(async (error: unknown) => {
          // E2：首连/变更接受写盘发生在握手阶段，认证/通道失败仍可能留下
          // 新记录——无条件回读缓存（pane 已关闭/过期时也保持全局一致），
          // 保证失败 pane 的指纹格与磁盘信任状态一致。
          void refreshKnownHosts()
          if (openGenRef.current.get(paneId) !== gen || !paneExists(paneId)) return
          // Task 14：自动重连尝试以失败收场（hostkey/凭证/传输等）——清除
          // 进行中标记，不再自动循环重试（回落失败态/手动重连）。
          autoReconnectAttemptRef.current.delete(paneId)
          // 连接已结束：撤销该 pane 仍在队列/显示的确认提示（后端待答复项
          // 已随连接结束清理，答复不再有效；失败路径不逐条答复）。
          removeHostkeyPrompts((entry) => entry.paneId === paneId, false)
          removeTwoFactorPrompts((entry) => entry.paneId === paneId, false)
          const errorText = describeError(error)
          // S6：pre-session 失败在 UI 边界结构化。指纹确认被拒绝的 code 以
          // 队列备注为准（HostKeyRejected 文案不区分首连/变更），detail 统一
          // 补原始错误文本；其余错误走命令错误→code 映射。
          const queued = hostkeyNoteRef.current.get(paneId)
          const failure: SessionFailure =
            queued === undefined
              ? failureFromCommandError(error)
              : { ...queued, detail: errorText }
          hostkeyNoteRef.current.delete(paneId)
          useWorkspace.getState().setPaneFailed(tabId, paneId, failure)
          // R1 I5：预检通过后凭证被并发删除（TOCTOU）→ 会话以 NoCredential/
          // credential not found 拒绝。刷新书签与凭证快照后转入"编辑主机"
          // 预检；失败 pane 的动作位同样直通编辑表单（S6）。
          const credentialIssue: ConnectBlockReason | null =
            failure.code === 'credential_missing'
              ? 'missingCredential'
              : failure.code === 'credential_deleted'
                ? 'danglingCredential'
                : failure.code === 'credential_binding_unconfirmed'
                  ? 'bindingUnconfirmed'
                  : failure.code === 'credential_target_mismatch'
                    ? 'targetMismatch'
                    : failure.code === 'credential_binding_missing'
                      ? matchBindingErrorPrefix(failure.detail) === 'credential_owner_mismatch:'
                        ? 'ownerMismatch'
                        : 'bindingMissing'
                      : null
          if (credentialIssue === null) return
          await refresh().catch(() => {})
          if (openGenRef.current.get(paneId) !== gen || !paneExists(paneId)) return
          if (!('Ssh' in kind)) return
          const bookmark = bookmarks.find((b) => b.id === kind.Ssh.bookmark_id)
          if (bookmark !== undefined) {
            setPendingConnectBlock({ bookmark, reason: credentialIssue })
          }
        })
    },
    [
      attemptCloseSession,
      bookmarks,
      closeLabelForPane,
      enqueueHostkeyPrompt,
      enqueueTwoFactorPrompt,
      paneExists,
      refresh,
      refreshKnownHosts,
      removeHostkeyPrompts,
      removeTwoFactorPrompts,
      schedulePredictionInjection,
      startAutoReconnectStableWindow,
    ],
  )

  /** 接通/新开统一入口：新建页签（协商中）→ session_open → 落位。 */
  const openConnection = useCallback(
    (target: PaneInit): void => {
      const { tabId, paneId } = useWorkspace.getState().openTab(target)
      beginOpen(tabId, paneId, target.kind)
    },
    [beginOpen],
  )

  /** 本地终端入口：目录附录区"本机"（§3）与 Ctrl+T 新建页签。 */
  const openLocal = useCallback((): void => {
    const isWindows = navigator.userAgent.includes('Windows')
    const shell = isWindows ? 'powershell' : null
    // 同名页签自动序号（Round 10 D）：本机、本机 2、本机 3…
    const base = t('tree.local')
    const existing = useWorkspace.getState().tabs.filter((tab) =>
      tab.panes.some((pane) => pane.title === base || pane.title.startsWith(`${base} `)),
    ).length
    const title = existing === 0 ? base : `${base} ${existing + 1}`
    openConnection({
      kind: { Local: { shell } },
      bookmarkId: null,
      title,
      // 图签语义（§3）：主机:端口格显示 shell 完整路径/版本（探测结果，
      // 缺省回退通用文案）。
      hostPort: localShellLabel ?? t('session.localHost'),
      authLabel: t('ledger.authNone'),
    })
  }, [localShellLabel, openConnection, t])

  /** 接通前预检（S2）：未配置/悬空凭证 → 拦截连接并弹"编辑主机"确认，
   * 不创建页签。返回 true = 可接通。 */
  const guardCredential = useCallback(
    (bookmark: Bookmark): boolean => {
      const check = assertConnectable(bookmark, credentials)
      if (!check.ok) {
        setPendingConnectBlock({ bookmark, reason: check.reason })
        return false
      }
      return true
    },
    [credentials],
  )

  /** 打开单个已通过预检的主机会话页签（单连与批量接通共用）。 */
  const openBookmarkTab = useCallback(
    (bookmark: Bookmark, creds: CredentialSummary[]): void => {
      const kindLabel =
        bookmark.credential_id !== null
          ? creds.find((c) => c.id === bookmark.credential_id)?.kind
          : undefined
      openConnection({
        kind: { Ssh: { bookmark_id: bookmark.id } },
        bookmarkId: bookmark.id,
        title: bookmark.name,
        hostPort: `${bookmark.host}:${bookmark.port}`,
        authLabel:
          kindLabel === 'password'
            ? t('ledger.authPassword')
            : kindLabel === 'key'
              ? t('ledger.authKey')
              : t('ledger.authNone'),
      })
    },
    [openConnection, t],
  )

  const connectBookmark = useCallback(
    (bookmark: Bookmark): void => {
      if (!guardCredential(bookmark)) return
      openBookmarkTab(bookmark, credentials)
    },
    [credentials, guardCredential, openBookmarkTab],
  )

  /** 台账多选批量接通（Track B B2.2 / I-4 / R-B2）：
   * - 逐台 assertConnectable 预检；全部可连直接逐台 openConnection；
   * - 单台不可连走既有 pendingConnectBlock；
   * - 混选或多台全拦截弹 ConfirmDialog（确认前按最新状态二次 TOCTOU 复检）。 */
  const batchConnectBookmarks = useCallback(
    (targets: Bookmark[]): boolean => {
      if (targets.length === 0 || targets.length > BATCH_CONNECT_MAX) return false
      const connectable: Bookmark[] = []
      const blocked: Array<{ bookmark: Bookmark; reason: ConnectBlockReason }> = []
      for (const bookmark of targets) {
        const check = assertConnectable(bookmark, credentials)
        if (check.ok) {
          connectable.push(bookmark)
        } else {
          blocked.push({ bookmark, reason: check.reason })
        }
      }
      if (blocked.length === 0) {
        for (const bookmark of connectable) {
          openBookmarkTab(bookmark, credentials)
        }
        return true
      }
      if (connectable.length === 0 && blocked.length === 1) {
        setPendingConnectBlock({ bookmark: blocked[0].bookmark, reason: blocked[0].reason })
        return false
      }
      setPendingBatchConnect({
        targetIds: targets.map((b) => b.id),
        totalCount: targets.length,
        connectableCount: connectable.length,
        blockedCount: blocked.length,
        firstBlockedId: blocked[0]?.bookmark.id ?? null,
      })
      return false
    },
    [credentials, openBookmarkTab],
  )

  /** 原 pane 原位换绑的统一连接流（重连/重试/自动重连共用）：接通前同样做
   * 凭证预检（悬空/未配置时弹编辑入口，不发起新会话），hostkey 队列与确认
   * 流程照常（绝不自动信任）。返回 false = 预检拦截，未发起连接。 */
  const startPaneReconnect = useCallback(
    (tabId: string, paneId: string): boolean => {
      const pane = useWorkspace
        .getState()
        .tabs.find((tab) => tab.id === tabId)
        ?.panes.find((p) => p.id === paneId)
      if (pane === undefined) return false
      const bookmark =
        pane.bookmarkId !== null ? bookmarks.find((b) => b.id === pane.bookmarkId) : undefined
      if (bookmark !== undefined && !guardCredential(bookmark)) return false
      useWorkspace.getState().setPaneNegotiating(tabId, paneId)
      beginOpen(tabId, paneId, pane.kind)
      return true
    },
    [beginOpen, bookmarks, guardCredential],
  )

  // 自动重连定时器在 1.5s 后使用最新一次渲染的连接流闭包：延迟窗口内
  // 书签/凭证快照可能已刷新（如列表刷新），预检必须按最新数据执行。
  const startPaneReconnectRef = useRef(startPaneReconnect)
  useEffect(() => {
    startPaneReconnectRef.current = startPaneReconnect
  }, [startPaneReconnect])

  /** 手动重连/重试（图签动作位、终端横幅/右键菜单）：先取消 pending 自动
   * 重连并重置连续计数，再走上层统一连接流。 */
  const reconnectPane = useCallback(
    (tabId: string, paneId: string): void => {
      // 手动重连重置自动重连计数，并清除该 pane 的主动断开标记（含旧
      // sessionId 滞留项），确保新会话不会再被误判为用户主动断开。
      clearDeliberateDisconnect(paneId)
      cancelAutoReconnect(paneId)
      startPaneReconnect(tabId, paneId)
    },
    [cancelAutoReconnect, clearDeliberateDisconnect, startPaneReconnect],
  )

  /** 安排一次延迟自动重连（仅由 handleSessionClosed 的传输类断线调用）：
   * - 已有 pending/尝试进行中 → 不重复安排；
   * - 已达每 pane 连续上限 → 不安排（回落普通断开态，由用户手动重连）；
   * - pane 在延迟窗口内关闭 → 定时器已由关闭路径清理；pane 已不存在时
   *   回调自然无操作。 */
  const scheduleAutoReconnect = useCallback(
    (tabId: string, paneId: string): void => {
      // 再次断线：旧稳定窗口立即失效（保留连续计数，由本次断线累计）。
      clearAutoReconnectStableTimer(paneId)
      if (
        autoReconnectTimersRef.current.has(paneId) ||
        autoReconnectAttemptRef.current.has(paneId)
      ) {
        return
      }
      const attempts = autoReconnectCountsRef.current.get(paneId) ?? 0
      if (attempts >= AUTO_RECONNECT_MAX_ATTEMPTS) return
      if (!paneExists(paneId)) return
      const timer = setTimeout(() => {
        autoReconnectTimersRef.current.delete(paneId)
        // pane/页签已关闭：关闭路径已清理；此处再兜底一次，不发起连接。
        if (!paneExists(paneId)) return
        // 触发时重读计数（稳定窗口可能已届满清零），仍受连续上限约束。
        const next = (autoReconnectCountsRef.current.get(paneId) ?? 0) + 1
        if (next > AUTO_RECONNECT_MAX_ATTEMPTS) return
        autoReconnectCountsRef.current.set(paneId, next)
        autoReconnectAttemptRef.current.add(paneId)
        if (!startPaneReconnectRef.current(tabId, paneId)) {
          // 凭证预检拦截（不绕过 S2）：本次尝试未发起，回滚计数并清除
          // 进行中标记——未真正发起的连接不消耗自动重连配额。
          autoReconnectAttemptRef.current.delete(paneId)
          rollbackAutoReconnectAttempt(autoReconnectCountsRef.current, paneId)
        }
      }, AUTO_RECONNECT_DELAY_MS)
      autoReconnectTimersRef.current.set(paneId, timer)
    },
    [clearAutoReconnectStableTimer, paneExists],
  )

  /** 修复动作成功后恢复当前活动失败 pane（I1）：匹配 predicate 才清除失败
   * 态并重新接通（setPaneNegotiating + beginOpen，等价 reconnectPane）；其他
   * 书签/pane 保持原状。修复来源可以是凭证编辑或 known_hosts 重建。 */
  const resumeFailedPaneAfterRepair = useCallback(
    (matches: (pane: Pane, failure: SessionFailure) => boolean): void => {
      const state = useWorkspace.getState()
      const tab = state.tabs.find((t) => t.id === state.activeTabId)
      if (tab === undefined) return
      const pane = tab.panes.find((p) => p.id === tab.activePaneId)
      if (pane === undefined || pane.status !== 'failed' || pane.failure === null) return
      if (!matches(pane, pane.failure)) return
      // Task 14：修复后的重新接通等价手动重连——取消自动重连残留并重置计数，
      // 同时清理主动断开标记，避免旧 sessionId 残留。
      clearDeliberateDisconnect(pane.id)
      cancelAutoReconnect(pane.id)
      state.setPaneNegotiating(tab.id, pane.id)
      beginOpen(tab.id, pane.id, pane.kind)
    },
    [beginOpen, cancelAutoReconnect, clearDeliberateDisconnect],
  )

  /** 分屏（§3 主区纵向二分）：新 pane 继承活动 pane 元数据并独立开会话。
   * 继承的 SSH 书签同样先过凭证预检（悬空时不开分屏会话）。 */
  const splitActive = useCallback((): void => {
    const state = useWorkspace.getState()
    const tab = state.tabs.find((t) => t.id === state.activeTabId)
    if (tab === undefined) return
    const source = tab.panes.find((p) => p.id === tab.activePaneId)
    if (source === undefined) return
    const bookmark =
      source.bookmarkId !== null ? bookmarks.find((b) => b.id === source.bookmarkId) : undefined
    if (bookmark !== undefined && !guardCredential(bookmark)) return
    const paneId = state.split(tab.id, 'vertical')
    if (paneId !== null) beginOpen(tab.id, paneId, source.kind)
  }, [beginOpen, bookmarks, guardCredential])

  // 卸载：终止在途连接并关闭全部存活会话（StrictMode 双挂载下首挂载无会话）。
  useEffect(
    () => () => {
      // 清空代际表：在途 open 的晚到 resolve 一律走回收分支。
      openGenRef.current.clear()
      // PSReadLine 注入定时器全部清除（Round 4-8）。
      for (const timer of injectionTimersRef.current) clearTimeout(timer)
      injectionTimersRef.current.clear()
      // Task 14：自动重连 pending/稳定窗口定时器全部清除，不留迟到连接。
      for (const timer of autoReconnectTimersRef.current.values()) clearTimeout(timer)
      autoReconnectTimersRef.current.clear()
      for (const timer of autoReconnectStableTimersRef.current.values()) clearTimeout(timer)
      autoReconnectStableTimersRef.current.clear()
      autoReconnectCountsRef.current.clear()
      autoReconnectAttemptRef.current.clear()
      deliberateDisconnectRef.current.clear()
      for (const tab of useWorkspace.getState().tabs) {
        for (const pane of tab.panes) {
          if (pane.sessionId !== null) void closeSession(pane.sessionId).catch(() => {})
        }
      }
    },
    [],
  )

  // 右键菜单治理（Round 4-1）：全应用 chrome 区域阻止浏览器原生菜单——
  // 编号目录行自带应用内菜单（在行上 stopPropagation，不受本监听影响）；
  // 台账/图签/页签/文件头/过程条=仅阻止；输入控件（input/textarea/select）
  // 保留原生菜单（复制粘贴可用）。终端区右键在 TerminalView 内阻止并粘贴。
  useEffect(() => {
    const onContextMenu = (e: MouseEvent): void => {
      const target = e.target as HTMLElement | null
      if (target !== null && target.closest('input, textarea, select, [contenteditable]')) return
      e.preventDefault()
    }
    window.addEventListener('contextmenu', onContextMenu)
    return () => window.removeEventListener('contextmenu', onContextMenu)
  }, [])

  /** 重试关闭全部失败会话（F6）：成功项由 attemptCloseSession 清除。 */
  const retryCloseFailures = useCallback((): void => {
    for (const failure of closeFailures) {
      attemptCloseSession(failure.sessionId, failure.tabTitle)
    }
  }, [attemptCloseSession, closeFailures])

  /** 关闭页签（页签 X / Ctrl+W / 右键菜单）：store 出账 sessionId，App 统一
   * closeSession。S4：该页签所有挂起/排队的指纹确认先逐条答复拒绝并移除
   *（避免握手悬挂与无法答复的队列条目）。 */
  const handleCloseTab = useCallback((tabId: string): void => {
    const tabsBefore = useWorkspace.getState().tabs
    const tabIndex = tabsBefore.findIndex((t) => t.id === tabId)
    const tab = tabIndex === -1 ? undefined : tabsBefore[tabIndex]
    // F13：只有焦点原本在该页签内（点击关闭位/右键菜单回焦）时才把焦点交给
    // 右邻→左邻；Ctrl+W 时焦点在终端，不抢焦点。
    const tabElement = document.querySelector<HTMLElement>(`[data-tab-id="${tabId}"]`)
    const hadFocus = tabElement !== null && tabElement.contains(document.activeElement)
    const rightId = tabIndex >= 0 ? (tabsBefore[tabIndex + 1]?.id ?? null) : null
    const leftId = tabIndex > 0 ? (tabsBefore[tabIndex - 1]?.id ?? null) : null
    const titleBySession = new Map<string, string>()
    if (tab !== undefined) {
      for (const pane of tab.panes) {
        if (pane.sessionId !== null) {
          titleBySession.set(
            pane.sessionId,
            pane.title.trim().length > 0
              ? pane.title
              : pane.hostPort.trim().length > 0
                ? pane.hostPort
                : t('tabs.untitled'),
          )
        }
      }
    }
    const sessionIds = useWorkspace.getState().closeTab(tabId)
    if (tab !== undefined) {
      for (const pane of tab.panes) {
        openGenRef.current.delete(pane.id)
        useSessionRestoreStore.getState().clearPane(pane.id)
        // Task 14：关闭页签清理该 pane 的自动重连定时器与主动断开标记。
        cancelAutoReconnect(pane.id)
        clearDeliberateDisconnect(pane.id)
        // 关闭页签统一清空该页签 pane 的指纹备注：提示虽已解决，但
        // session_open 的拒绝可能尚未到达，避免迟到的备注残留（S4 评审 Minor①）。
        hostkeyNoteRef.current.delete(pane.id)
      }
    }
    removeHostkeyPrompts((entry) => entry.tabId === tabId, true)
    removeTwoFactorPrompts((entry) => entry.tabId === tabId, true)
    for (const id of sessionIds) {
      // Task 11：closeTab 返回的每个 sessionId 解除 host 登记并暂停任务
      //（closed 事件可能因 pane 已移除而丢失，不能只依赖事件路径）。
      notifyTransferSessionClosed(id)
      useCommandBlocksStore.getState().clearSession(id)
      const numericSessionId = parseSessionId(id)
      if (numericSessionId !== null) {
        useTunnelStore.getState().clearSession(numericSessionId)
        useMonitorStore.getState().clearSession(numericSessionId)
        useSessionLogStore.getState().clearSession(numericSessionId)
      }
      attemptCloseSession(id, titleBySession.get(id) ?? t('tabs.untitled'))
    }
    if (hadFocus && tabsBefore.length > 1) {
      const next = rightId ?? leftId
      if (next !== null) {
        document
          .querySelector<HTMLElement>(`[data-tab-id="${next}"]`)
          ?.focus({ preventScroll: true })
      }
    }
  }, [attemptCloseSession, cancelAutoReconnect, clearDeliberateDisconnect, removeHostkeyPrompts, removeTwoFactorPrompts, t])

  /** 焦点回页签（批量关闭取消/完成后）。 */
  const focusTabElement = useCallback((tabId: string): void => {
    document
      .querySelector<HTMLElement>(`[data-tab-id="${tabId}"]`)
      ?.focus({ preventScroll: true })
  }, [])

  /** 0 页签时焦点落台账筛选框（主区退回台账）。 */
  const focusLedgerFilter = useCallback((): void => {
    document.querySelector<HTMLInputElement>('.ledger-filter input')?.focus({ preventScroll: true })
  }, [])

  /** 批量关闭收尾（U3）：右键页签存活则激活它；无页签时焦点到台账筛选框。
   * 若锚点不存在，store.closeTab 的邻居回退（右邻→末尾）已生效。 */
  const settleAfterBatchClose = useCallback(
    (anchorTabId: string): void => {
      const state = useWorkspace.getState()
      if (state.tabs.length === 0) {
        focusLedgerFilter()
        return
      }
      if (state.tabs.some((tab) => tab.id === anchorTabId)) {
        state.activateTab(anchorTabId)
        // F12：确认后不只激活，焦点也落在锚点页签。
        focusTabElement(anchorTabId)
        return
      }
      // 锚点已不存在（并发关闭等防御路径）：优先右邻、其次左邻。
      const neighbors = batchNeighborsRef.current
      const fallback = [neighbors?.right, neighbors?.left].find(
        (id): id is string =>
          typeof id === 'string' && state.tabs.some((tab) => tab.id === id),
      )
      if (fallback !== undefined) {
        state.activateTab(fallback)
        focusTabElement(fallback)
      }
    },
    [focusLedgerFilter, focusTabElement],
  )

  /** 按快照逐个关闭（U3：先关非活动目标、后关活动目标），全部走统一
   * handleCloseTab（会话 close、指纹确认拒绝、传输解绑、定时器清理）。 */
  const closeBatchNow = useCallback(
    (anchorTabId: string, targetIds: string[]): void => {
      const activeAtStart = useWorkspace.getState().activeTabId
      const ordered = [...targetIds].sort(
        (a, b) => (a === activeAtStart ? 1 : 0) - (b === activeAtStart ? 1 : 0),
      )
      for (const tabId of ordered) handleCloseTab(tabId)
      settleAfterBatchClose(anchorTabId)
    },
    [handleCloseTab, settleAfterBatchClose],
  )

  /** 批量关闭意图入口：目标 >1 确认；1 个直接关闭；确认框打开期间幂等。 */
  const requestCloseBatch = useCallback(
    (kind: 'others' | 'right', anchorTabId: string, targetIds: string[]): void => {
      if (targetIds.length === 0) return
      if (batchClose !== null) return
      const tabs = useWorkspace.getState().tabs
      const anchorIndex = tabs.findIndex((tab) => tab.id === anchorTabId)
      batchNeighborsRef.current = {
        right: anchorIndex >= 0 ? (tabs[anchorIndex + 1]?.id ?? null) : null,
        left: anchorIndex > 0 ? (tabs[anchorIndex - 1]?.id ?? null) : null,
      }
      if (targetIds.length === 1) {
        closeBatchNow(anchorTabId, targetIds)
        return
      }
      setBatchClose({ kind, anchorTabId, targetIds })
    },
    [batchClose, closeBatchNow],
  )

  /** 关闭其他页签：排除右键页签，其余全部作为批量目标。 */
  const handleCloseOthers = useCallback(
    (tabId: string): void => {
      const targetIds = useWorkspace
        .getState()
        .tabs.filter((tab) => tab.id !== tabId)
        .map((tab) => tab.id)
      requestCloseBatch('others', tabId, targetIds)
    },
    [requestCloseBatch],
  )

  /** 关闭右侧页签：右键页签之后的全部页签。 */
  const handleCloseRight = useCallback(
    (tabId: string): void => {
      const tabs = useWorkspace.getState().tabs
      const index = tabs.findIndex((tab) => tab.id === tabId)
      if (index === -1) return
      requestCloseBatch('right', tabId, tabs.slice(index + 1).map((tab) => tab.id))
    },
    [requestCloseBatch],
  )

  /** 关闭分屏 pane：另一 pane 的会话不受影响。S4：该 pane 的全部指纹确认
   * 逐条答复拒绝并移除（队列中其它 pane 的提示继续显示）。 */
  const handleClosePane = useCallback((tabId: string, paneId: string): void => {
    const paneBefore = useWorkspace
      .getState()
      .tabs.find((tab) => tab.id === tabId)
      ?.panes.find((pane) => pane.id === paneId)
    const paneTitle =
      paneBefore === undefined
        ? t('tabs.untitled')
        : paneBefore.title.trim().length > 0
          ? paneBefore.title
          : paneBefore.hostPort.trim().length > 0
            ? paneBefore.hostPort
            : t('tabs.untitled')
    const sessionId = useWorkspace.getState().closePane(tabId, paneId)
    openGenRef.current.delete(paneId)
    useSessionRestoreStore.getState().clearPane(paneId)
    // Task 14：关闭 pane 清理自动重连定时器与主动断开标记。
    cancelAutoReconnect(paneId)
    clearDeliberateDisconnect(paneId)
    // 即便该 pane 的提示已解决（备注尚待 session_open 拒绝落位），关闭时
    // 一并清空，防止迟到备注残留（S4 评审 Minor①）。
    hostkeyNoteRef.current.delete(paneId)
    removeHostkeyPrompts((entry) => entry.tabId === tabId && entry.paneId === paneId, true)
    removeTwoFactorPrompts((entry) => entry.tabId === tabId && entry.paneId === paneId, true)
    if (sessionId !== null) {
      // Task 11：关闭 pane 同样解除登记并暂停该会话任务。
      notifyTransferSessionClosed(sessionId)
      useCommandBlocksStore.getState().clearSession(sessionId)
      const numericSessionId = parseSessionId(sessionId)
      if (numericSessionId !== null) {
        useTunnelStore.getState().clearSession(numericSessionId)
        useMonitorStore.getState().clearSession(numericSessionId)
        useSessionLogStore.getState().clearSession(numericSessionId)
      }
      attemptCloseSession(sessionId, paneTitle)
    }
  }, [attemptCloseSession, cancelAutoReconnect, clearDeliberateDisconnect, removeHostkeyPrompts, removeTwoFactorPrompts, t])

  /** pane 会话退出（session://closed）：established → 断开（页签状态点熄灭）；
   * 其余状态忽略（重连窗口期旧会话的 closed 不回退新流程）。Task 11：无论
   * 状态如何，closed 都要解除该会话的传输登记并暂停其任务（closed 载荷为
   * S6 结构化失败，不做字符串分类；重复调用幂等）。
   *
   * Task 14：已建立 SSH pane 的意外传输类断开（remote_channel_closed）→
   * 安排一次延迟自动重连。抑制：用户主动断开（sessionId 已标记）、本地
   * 会话、hostkey/凭证/认证等非传输失败、超限或已有 pending 尝试。 */
  const handleSessionClosed = useCallback(
    (tabId: string, paneId: string, failure: SessionFailure): void => {
      const pane = useWorkspace
        .getState()
        .tabs.find((tab) => tab.id === tabId)
        ?.panes.find((p) => p.id === paneId)
      // pane 已移除时 sessionId 由关闭页签/pane 的返回队列路径处理。
      notifyTransferSessionClosed(pane?.sessionId)
      if (pane?.sessionId !== null && pane?.sessionId !== undefined) {
        useCommandBlocksStore.getState().clearSession(pane.sessionId)
      }
      const closedNumericId = parseSessionId(pane?.sessionId)
      if (closedNumericId !== null) {
        useTunnelStore.getState().clearSession(closedNumericId)
        useMonitorStore.getState().clearSession(closedNumericId)
        useSessionLogStore.getState().clearSession(closedNumericId)
      }
      if (pane === undefined || pane.status !== 'established') return
      // 意外 established 断线：旧稳定窗口立即失效，连续计数保留并累计。
      clearAutoReconnectStableTimer(paneId)
      useWorkspace.getState().setPaneDisconnected(tabId, paneId, failure)
      const sessionId = pane.sessionId
      const deliberate = sessionId !== null && deliberateDisconnectRef.current.has(sessionId)
      // 本次会话已结束：主动断开标记用后即弃（防映射无限增长）。
      if (sessionId !== null) deliberateDisconnectRef.current.delete(sessionId)
      if (deliberate || !('Ssh' in pane.kind)) return
      if (!AUTO_RECONNECT_CODES.has(failure.code)) return
      scheduleAutoReconnect(tabId, paneId)
    },
    [clearAutoReconnectStableTimer, scheduleAutoReconnect],
  )

  /** 用户主动断开（TerminalView 右键"断开连接"）：关闭前标记该 sessionId，
   * 并取消该 pane 可能残留的自动重连；其后的 closed 事件不再自动重连。 */
  const handleUserDisconnect = useCallback(
    (_tabId: string, paneId: string, sessionId: string): void => {
      // 同一 pane 的旧标记先清理，再登记本次 sessionId。
      clearDeliberateDisconnect(paneId)
      deliberateDisconnectRef.current.set(sessionId, paneId)
      cancelAutoReconnect(paneId)
    },
    [cancelAutoReconnect, clearDeliberateDisconnect],
  )

  /** 终端内重连成功：新 sessionId 回写 pane（status → established），
   * 文件栏按新 sessionId 重挂载并重新拉取目录。Task 11：先对旧 sessionId
   * 解除传输登记（旧会话任务暂停），再登记新 sessionId。 */
  const handleSessionReplaced = useCallback(
    (tabId: string, paneId: string, sessionId: string): void => {
      const pane = useWorkspace
        .getState()
        .tabs.find((tab) => tab.id === tabId)
        ?.panes.find((p) => p.id === paneId)
      replaceTransferHostSession(pane?.bookmarkId ?? null, pane?.sessionId ?? null, sessionId)
      if (pane?.sessionId !== null && pane?.sessionId !== undefined) {
        useCommandBlocksStore.getState().clearSession(pane.sessionId)
      }
      const oldNumericId = parseSessionId(pane?.sessionId)
      if (oldNumericId !== null) {
        useTunnelStore.getState().clearSession(oldNumericId)
        useMonitorStore.getState().clearSession(oldNumericId)
        useSessionLogStore.getState().clearSession(oldNumericId)
      }
      if (pane !== undefined && 'Ssh' in pane.kind) {
        const nextNumericId = parseSessionId(sessionId)
        if (nextNumericId !== null) {
          useTunnelStore.getState().activateSession(nextNumericId)
          void useTunnelStore.getState().fetchSession(nextNumericId)
        }
      }
      useWorkspace.getState().setPaneSession(tabId, paneId, sessionId)
    },
    [],
  )

  // —— 图签两态推导（§3：无页签=选中行；有页签=活动 pane） ——

  const selected = useMemo(
    () => bookmarks.find((b) => b.id === selectedId) ?? null,
    [bookmarks, selectedId],
  )
  // 总览主机映射（F3 Task 2）：只传 id/name，不暴露凭证或地址。
  const overviewBookmarks = useMemo(
    () => bookmarks.map((b) => ({ id: b.id, name: b.name })),
    [bookmarks],
  )

  // 分组过滤（Round 4 续）：存档 id 失效（分组已删除）时视为未过滤；
  // 收藏/最近/未分组哨兵走各自虚拟过滤语义（虚拟组无分组子树）。
  const favoritesOnly = prefs.groupFilterId === FAVORITES_FILTER_ID
  const recentOnly = prefs.groupFilterId === RECENT_FILTER_ID
  const ungroupedOnly = prefs.groupFilterId === UNGROUPED_FILTER_ID
  const effectiveGroupFilterId =
    prefs.groupFilterId !== null &&
    prefs.groupFilterId !== FAVORITES_FILTER_ID &&
    prefs.groupFilterId !== RECENT_FILTER_ID &&
    prefs.groupFilterId !== UNGROUPED_FILTER_ID &&
    groups.some((g) => g.id === prefs.groupFilterId)
      ? prefs.groupFilterId
      : null
  const groupFilterIds = useMemo(
    () => (effectiveGroupFilterId !== null ? groupSubtreeIds(groups, effectiveGroupFilterId) : null),
    [effectiveGroupFilterId, groups],
  )
  const groupFilterName = favoritesOnly
    ? t('tree.favorites')
    : recentOnly
      ? t('tree.recent')
      : ungroupedOnly
        ? t('tree.ungrouped')
        : effectiveGroupFilterId !== null
          ? (groups.find((g) => g.id === effectiveGroupFilterId)?.name ?? '')
          : ''
  // 侧栏持久化（状态变化即写）。
  useEffect(() => {
    saveSidebarCollapsed(window.localStorage, sidebarCollapsed)
  }, [sidebarCollapsed])
  // WebView2 组合器保险（用户实测 resize 后内容停滞在旧尺寸、边缘露底色）：
  // resize 时强制一次 GPU 层提交 + 回流，令组合器呈现新帧。
  useEffect(() => {
    let raf = 0
    const onResize = (): void => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        document.body.style.transform = 'translateZ(0)'
        void document.body.offsetHeight
        requestAnimationFrame(() => {
          document.body.style.transform = ''
        })
      })
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      cancelAnimationFrame(raf)
    }
  }, [])
  useEffect(() => {
    sidebarWidthRef.current = sidebarWidth
    saveSidebarWidth(window.localStorage, sidebarWidth)
  }, [sidebarWidth])
  const resetSidebarWidth = useCallback((): void => {
    setSidebarWidth(SIDEBAR_WIDTH_DEFAULT)
    saveSidebarWidth(window.localStorage, SIDEBAR_WIDTH_DEFAULT)
  }, [])
  const toggleFavorite = useCallback((bookmark: Bookmark): void => {
    // SEC-1 F-10：不自动升级守卫 upsert、不弹原生框；失败时保持原星标状态并提示。
    void upsertBookmark({ ...bookmark, favorite: !bookmark.favorite })
      .then(() => {
        setFavoriteError((prev) => (prev?.bookmark.id === bookmark.id ? null : prev))
        return refresh()
      })
      .catch((error: unknown) => {
        const prefix = matchBindingErrorPrefix(error)
        const raw = typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
        const bindingKey = bindingErrorI18nKey(error)
        const message =
          prefix === 'credential_binding_missing:'
            ? t('app.favoriteBindingMissingFailed')
            : bindingKey !== null
              ? t(bindingKey)
              : t('app.favoriteUpdateFailed', { reason: raw })
        setFavoriteError({
          bookmark,
          message,
          isBindingError: prefix !== null,
        })
        void refresh().catch(() => {})
      })
  }, [refresh, t])
  // 停留状态持久化（状态变化即写；隐私模式写失败静默，会话内仍生效）。
  useEffect(() => {
    saveWorkspacePrefs(window.localStorage, prefs)
  }, [prefs])
  const toggleGroupFilter = useCallback((groupId: string): void => {
    // 同组再点 = 解除过滤（toggle）。
    setPrefs((prev) => ({
      ...prev,
      groupFilterId: toggleGroupFilterId(prev.groupFilterId, groupId),
    }))
  }, [])
  /** 目录树主机行单击（H1）：选中主机并把台账过滤切到直接父分组；
   * group_id=null → UNGROUPED 哨兵。双击仍由 onConnectBookmark 连接。 */
  const selectBookmarkFromTree = useCallback((bookmark: Bookmark): void => {
    setSelectedId(bookmark.id)
    setPrefs((prev) => ({
      ...prev,
      groupFilterId: groupFilterForBookmark(bookmark),
    }))
  }, [])
  const toggleGroupCollapse = useCallback((groupId: string): void => {
    setPrefs((prev) => ({
      ...prev,
      collapsedIds: prev.collapsedIds.includes(groupId)
        ? prev.collapsedIds.filter((id) => id !== groupId)
        : [...prev.collapsedIds, groupId],
    }))
  }, [])
  const clearGroupFilter = useCallback((): void => {
    setPrefs((prev) => ({ ...prev, groupFilterId: null }))
  }, [])

  const authLabels = useMemo(() => {
    const map = new Map<string, string>()
    for (const c of credentials) {
      map.set(c.id, c.kind === 'password' ? t('ledger.authPassword') : t('ledger.authKey'))
    }
    return map
  }, [credentials, t])

  const authLabelOf = useCallback(
    (bookmark: Bookmark): string => {
      if (bookmark.credential_id === null) return t('ledger.authNone')
      const kind = credentials.find((c) => c.id === bookmark.credential_id)?.kind
      if (kind === 'password') return t('ledger.authPassword')
      if (kind === 'key') return t('ledger.authKey')
      // 非空但凭证库无此 id：悬空引用（S2），与"未配置"区分。
      return t('ledger.authDeleted')
    },
    [credentials, t],
  )

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeTabId) ?? null,
    [activeTabId, tabs],
  )
  const activePane = useMemo(
    () => activeTab?.panes.find((p) => p.id === activeTab.activePaneId) ?? null,
    [activeTab],
  )

  // 图签指纹格语义（S5，§2.4）：
  // - 活动会话已建立 = 会话指纹（既有回报）；协商中未确认 = "待确认"；
  //   本地会话 = "—"；失败/断开 pane = 按书签 host:port 查缓存；
  // - 未连接选中主机 = 按 host:port 查缓存：有→短指纹（title 全值）、
  //   无→"未记录"、读取失败→"读取失败"；
  // - 有可展示指纹时 target 供详情面板（[复制]/[清除记录]）。
  const fingerprintView = useMemo<FingerprintView>(() => {
    const lookup = (host: string, port: number): FingerprintView => {
      if (knownHostsError !== null) {
        return { value: t('knownHosts.readFailed'), title: knownHostsError, target: null }
      }
      const record = knownHostsByHostPort.get(knownHostKey(host, port))
      if (record === undefined) return { value: t('knownHosts.unrecorded'), target: null }
      return {
        value: shortFingerprint(record.fingerprint),
        full: record.fingerprint,
        target: { host: record.host, port: record.port, fingerprint: record.fingerprint },
      }
    }
    /** 会话/尝试地址快照（E3）：优先 hostkey 事件回报的 host/port，其次
     * pane 打开时的 hostPort 文本；均不随书签后续编辑变化——详情/清除
     * 必须指向本次连接实际使用的主机地址。 */
    const paneTarget = (): { host: string; port: number } | null => {
      if (activePane === null || 'Local' in activePane.kind) return null
      if (activePane.targetHost != null && activePane.targetPort != null) {
        return { host: activePane.targetHost, port: activePane.targetPort }
      }
      return parseHostPortValue(activePane.hostPort)
    }

    if (activePane !== null) {
      if ('Local' in activePane.kind) return { value: '—', target: null }
      if (activePane.status === 'negotiating') {
        return { value: t('knownHosts.pendingConfirm'), target: null }
      }
      if (activePane.status === 'established') {
        if (activePane.fingerprint === null) return { value: '—', target: null }
        const address = paneTarget()
        return {
          value: shortFingerprint(activePane.fingerprint),
          full: activePane.fingerprint,
          target:
            address === null
              ? null
              : { ...address, fingerprint: activePane.fingerprint },
        }
      }
      // 失败/断开：会话未建立，按缓存显示（未记录/读取失败语义同上）。
      const address = paneTarget()
      if (address === null) return { value: '—', target: null }
      return lookup(address.host, address.port)
    }
    if (selected !== null) return lookup(selected.host, selected.port)
    return { value: '—', target: null }
  }, [
    activePane,
    knownHostsByHostPort,
    knownHostsError,
    selected,
    t,
  ])

  /** 图签指纹格激活：打开详情小面板（无目标时不可聚焦）。 */
  const openFingerprintDetail = useCallback((): void => {
    if (fingerprintView.target === null) return
    setKnownHostsActionError(null)
    setFingerprintCopied(false)
    setFingerprintDetail(fingerprintView.target)
  }, [fingerprintView])

  /** 打开主机指纹记录列表（S5 全局入口）：真实刷新缓存，错误在列表内显示。 */
  const openKnownHosts = useCallback((): void => {
    setKnownHostsActionError(null)
    setPaletteOpen(false)
    setOverviewOpen(false)
    setOverlay({ type: 'knownHosts' })
    void refreshKnownHosts()
  }, [refreshKnownHosts])

  /** 复制完整指纹（插件优先，浏览器回退；失败保留"复制"文案）。 */
  const copyFingerprint = useCallback((fingerprint: string): void => {
    void writeClipboardText(fingerprint).then((ok) => setFingerprintCopied(ok))
  }, [])

  /** 请求清除单条记录（详情/列表共用）：danger ConfirmDialog 确认后执行。 */
  const requestFingerprintForget = useCallback((target: FingerprintTarget): void => {
    setKnownHostsActionError(null)
    setPendingFingerprintForget(target)
  }, [])

  /** 清除单条记录：成功后刷新缓存并关闭详情；失败保留详情/记录与恢复错误。 */
  const performFingerprintForget = useCallback(
    async (target: FingerprintTarget): Promise<void> => {
      setKnownHostsActionError(null)
      try {
        await forgetKnownHost(target.host, target.port)
        await refreshKnownHosts()
        setFingerprintDetail(null)
      } catch (error) {
        setKnownHostsActionError(
          t('knownHosts.clearFailed', { reason: describeError(error) }),
        )
        // E4：失败后回读缓存——损坏文件会置位 knownHostsError，详情/列表
        // 随即显示"重建记录文件"恢复入口，无需关闭重开覆盖层。
        await refreshKnownHosts()
      }
    },
    [refreshKnownHosts, t],
  )

  /** 重建记录文件（损坏文件恢复入口）：清空全部记录并刷新缓存；若当前活动
   * 失败 pane 因 known_hosts 损坏而失败，重建成功后清除失败态并重新接通。 */
  const performKnownHostsReset = useCallback(async (): Promise<void> => {
    setKnownHostsActionError(null)
    try {
      await resetKnownHosts()
      await refreshKnownHosts()
      // 全部记录已清空：详情快照不再对应任何记录，关闭避免误读。
      setFingerprintDetail(null)
      resumeFailedPaneAfterRepair((_pane, failure) => failure.code === 'known_hosts_corrupt')
    } catch (error) {
      setKnownHostsActionError(
        t('knownHosts.resetFailed', { reason: describeError(error) }),
      )
    }
  }, [refreshKnownHosts, resumeFailedPaneAfterRepair, t])

  // 图签字段填充（§3 两态；S6）：失败/断线状态格只放短词（"失败"/"断开"），
  // 备注格=按失败码本地化的摘要，原文 detail 进 note 的 title。
  const titleFields =
    activePane !== null
      ? {
          name: activePane.title,
          hostPort: activePane.hostPort,
          authLabel: activePane.authLabel,
          fingerprint: fingerprintView.value,
          fingerprintFull: fingerprintView.full,
          fingerprintTitle: fingerprintView.title,
          lastSession:
            activePane.startedAt !== null
              ? new Date(activePane.startedAt).toLocaleTimeString('zh-CN', { hour12: false })
              : '—',
          note:
            activePane.status === 'failed' || activePane.status === 'disconnected'
              ? activePane.failure !== null
                ? failureSummary(t, activePane.failure)
                : '—'
              : '—',
          noteTitle:
            (activePane.status === 'failed' || activePane.status === 'disconnected')
              ? activePane.failure?.detail
              : undefined,
        }
      : selected !== null
        ? {
            name: selected.name,
            hostPort: `${selected.host}:${selected.port}`,
            authLabel: authLabelOf(selected),
            fingerprint: fingerprintView.value,
            fingerprintFull: fingerprintView.full,
            fingerprintTitle: fingerprintView.title,
            lastSession: formatLastConnected(selected.last_connected_at),
            note: '—',
          }
        : {
            name: '—',
            hostPort: '—',
            authLabel: '—',
            fingerprint: '—',
            lastSession: '—',
            note: '—',
          }

  const latencySamples = useLatencyStore((s) => s.samples)
  const titleBookmarkId =
    activePane !== null ? activePane.bookmarkId : (selected?.id ?? null)
  const titleLatencySample =
    titleBookmarkId !== null ? (latencySamples[titleBookmarkId] ?? null) : null

  const titlePhase: TitlePhase = activePane !== null ? activePane.status : 'unverified'
  const titleStatusText =
    activePane !== null && activePane.status === 'established' && activePane.startedAt !== null
      ? `${t('titleblock.statusEstablished')} + ${new Date(activePane.startedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
      : undefined
  // 待删凭证的权威引用计数：打开确认框前按最新书签重新计算（R1 C1），
  // 不取已加载陈旧快照。0=未引用普通确认；N>0=danger。
  const pendingCredentialUsage = pendingCredential?.usage ?? 0

  /** 失败 pane 的恢复动作（S6）：凭证类=编辑主机（直通表单）、记录损坏=
   * 打开主机指纹恢复入口；其余（信任/传输类）=默认重试。 */
  const titleFailureRecovery = useMemo(() => {
    if (activePane === null || activePane.status !== 'failed' || activePane.failure === null) {
      return null
    }
    const action = failureActionFor(activePane.failure)
    if (action === 'editHost') {
      const bookmark =
        activePane.bookmarkId !== null
          ? bookmarks.find((b) => b.id === activePane.bookmarkId)
          : undefined
      if (bookmark === undefined) return null
      return {
        label: t('failure.actionEditHost'),
        run: () => setOverlay({ type: 'editBookmark', bookmark }),
      }
    }
    if (action === 'openKnownHosts') {
      return { label: t('failure.actionOpenKnownHosts'), run: openKnownHosts }
    }
    return null
  }, [activePane, bookmarks, openKnownHosts, t])

  /** 图签动作位（§7.3）与 Enter 同效的唯一实现：
   * 未连接=[接通选中行] 协商中=禁用 已建立=[新开] 失败/断开=[重连/重试原 pane]；
   * 失败态按失败码覆盖恢复动作（编辑主机/主机指纹，S6）。 */
  const runTitleAction = useCallback((): void => {
    if (activePane !== null && activeTab !== null) {
      if (activePane.status === 'established') {
        // 新开：同书签另开会话（新页签）；本地会话无书签，动作位禁用。
        const bookmark =
          activePane.bookmarkId !== null
            ? bookmarks.find((b) => b.id === activePane.bookmarkId)
            : undefined
        if (bookmark !== undefined) connectBookmark(bookmark)
        return
      }
      if (activePane.status === 'failed') {
        if (titleFailureRecovery !== null) {
          titleFailureRecovery.run()
          return
        }
        reconnectPane(activeTab.id, activePane.id)
        return
      }
      if (activePane.status === 'disconnected') {
        reconnectPane(activeTab.id, activePane.id)
        return
      }
      return // 协商中：禁用
    }
    if (selected !== null) connectBookmark(selected) // 未连接：接通选中行
  }, [
    activePane,
    activeTab,
    bookmarks,
    connectBookmark,
    reconnectPane,
    selected,
    titleFailureRecovery,
  ])

  // 台账状态列：页签接管后台账仅在无任何会话（无页签）时可见，此时无在线
  // 状态可标——保留 prop 以维持台账组件契约。
  const statusByBookmark = useMemo(() => new Map<string, LedgerStatus>(), [])

  // —— 书签/分组/凭证操作 ——

  const saveBookmark = useCallback(
    async (input: BookmarkFormInput): Promise<void> => {
      // I-5：记录保存前 host/port，用于成功后判断地址是否变更以清除旧实测延迟样本。
      const prevBookmark = bookmarks.find((b) => b.id === input.id)
      // S1/H2 显式保存：主机口令/密钥创建或更新 host-owned 凭证；书签 upsert
      // 失败回滚刚建凭证，切换到共享/暂不配置后清理旧 host-owned。
      // 失败错误上抛给表单（表单内错误行 + 保持覆盖层打开）。
      try {
        await persistBookmark(input, {
          bookmarks,
          credentials,
          addCredential,
          updateCredential,
          upsertBookmark,
          upsertBookmarkConfirmedTarget,
          deleteCredential,
          deleteOwnedCredentialForBookmark,
          rollbackCleanupFailedMessage: (reason) =>
            t('form.rollbackCleanupFailed', { reason }),
          orphanCleanupFailedMessage: (reason) =>
            t('form.orphanCleanupFailed', { reason }),
          ownerConflictMessage: () => t('form.ownerConflict'),
          cleanupFailedMessage: (reason) => t('form.cleanupFailed', { reason }),
          targetUpdatedSecretFailedMessage: (reason) =>
            t('form.targetUpdatedSecretFailed', { reason }),
        })
      } catch (error) {
        // 失败可能发生在书签已写入之后（旧 owned 清理失败），也可能发生在
        // 保存前（孤儿清理失败/owner 冲突）：均保留 App 级可重试入口并
        // 刷新快照，避免表单关闭后旧秘密失去恢复路径。
        if (error instanceof OwnedCleanupError) {
          // 按 phase 选择文案：blocked/conflict 表示主机尚未保存，绝不能
          // 复述为“主机已保存”（saved 才是书签已写入）。
          const message =
            error.phase === 'saved'
              ? t('app.ownedCleanupPartialFailed', { reason: error.reason })
              : error.phase === 'rollback'
                ? t('app.ownedCleanupRollbackFailed', { reason: error.reason })
                : error.phase === 'conflict'
                  ? t('app.ownedCleanupConflictFailed')
                  : t('app.ownedCleanupBlockedFailed', { reason: error.reason })
          upsertOwnedCleanupError({
            bookmarkId: error.bookmarkId,
            message,
          })
          // phase=saved（主机已保存、旧秘密未清）：关闭表单，避免继续显示
          // 旧绑定；其余 phase（主机未保存）保持表单打开供修正重试。
          if (error.phase === 'saved') setOverlay(null)
        }
        await refresh().catch(() => {})
        throw error
      }
      // 重试保存成功（含清理成功）：清除同一主机的旧清理错误条。
      clearOwnedCleanupError(input.id)
      // I-5：若编辑修改了 host 或 port，旧地址延迟样本立刻作废。
      if (
        prevBookmark !== undefined &&
        (prevBookmark.host !== input.host || prevBookmark.port !== input.port)
      ) {
        useLatencyStore.getState().clearBookmark(input.id)
      }
      setOverlay(null)
      const fresh = await refresh()
      // I1：本次编辑的主机若正处于凭证类失败态且已恢复可接通，清除失败态
      // 并直接重新接通；新快照用于预检，避免闭包内旧 bookmarks/credentials。
      const repaired = fresh.bookmarks.find((b) => b.id === input.id)
      if (repaired !== undefined && assertConnectable(repaired, fresh.credentials).ok) {
        resumeFailedPaneAfterRepair(
          (pane, failure) =>
            pane.bookmarkId === input.id &&
            (failure.code === 'credential_missing' ||
              failure.code === 'credential_deleted' ||
              failure.code === 'credential_binding_unconfirmed' ||
              failure.code === 'credential_target_mismatch' ||
              failure.code === 'credential_not_referenced' ||
              failure.code === 'credential_binding_missing'),
        )
      }
    },
    [bookmarks, clearOwnedCleanupError, credentials, refresh, resumeFailedPaneAfterRepair, t, upsertOwnedCleanupError],
  )

  /** 新建/编辑分组（Round 4 分组编辑）：existing 提供时按同 id upsert 更新
   * （T11 groups_upsert 既有语义），否则新建。 */
  const saveGroup = useCallback(
    async (name: string, parentId: string | null, existing?: Group): Promise<void> => {
      await upsertGroup({ id: existing?.id ?? crypto.randomUUID(), name, parent_id: parentId })
      setOverlay(null)
      await refresh()
    },
    [refresh],
  )

  const removeBookmark = useCallback(
    async (bookmark: Bookmark): Promise<void> => {
      await apiDeleteBookmark(bookmark.id)
      setSelectedId((prev) => (prev === bookmark.id ? null : prev))
      // H2b：书签删除后清理其 host-owned 凭证；失败保留可重试错误（不恢复
      // 书签）。共享凭证不在此路径删除。
      try {
        await deleteOwnedCredentialForBookmark(bookmark.id)
        clearOwnedCleanupError(bookmark.id)
      } catch (error) {
        upsertOwnedCleanupError({
          bookmarkId: bookmark.id,
          message: t('app.ownedCleanupFailed', {
            name: bookmark.name,
            reason: describeError(error),
          }),
        })
      }
      await refresh()
    },
    [clearOwnedCleanupError, refresh, t, upsertOwnedCleanupError],
  )

  /** 重试清理已删除主机或已保存主机遗留的 host-owned 凭证（幂等）。 */
  const retryOwnedCleanup = useCallback(
    async (bookmarkId: string): Promise<void> => {
      try {
        await deleteOwnedCredentialForBookmark(bookmarkId)
        clearOwnedCleanupError(bookmarkId)
        // 清理成功：刷新让旧的 host-owned summary 从数据层消失。
        await refresh().catch(() => {})
      } catch (error) {
        upsertOwnedCleanupError({
          bookmarkId,
          message: t('app.ownedCleanupRetryFailed', { reason: describeError(error) }),
        })
      }
    },
    [clearOwnedCleanupError, refresh, t, upsertOwnedCleanupError],
  )

  const removeGroup = useCallback(
    async (group: Group): Promise<void> => {
      // 评审修复 #1：core 只置空本组书签 group_id，不处理子分组 parent_id——
      // 删除前先把直接子分组升级为根分组并逐个回写，保证整棵子树保持可达。
      const promoted = reparentChildrenOnDelete(groups, group.id)
      for (const child of promoted) {
        await upsertGroup(child)
      }
      await apiDeleteGroup(group.id)
      await refresh()
    },
    [groups, refresh],
  )

  /** 刷新书签、凭证、绑定诊断与凭证库升级状态（R1 C4 / SEC-1 F-8/F-9）。 */
  const reloadCredentialData = useCallback(async (): Promise<void> => {
    try {
      await refresh()
      setCredentialRefreshError(null)
    } catch (error) {
      setCredentialRefreshError(describeError(error))
    }
    await Promise.all([loadBindingDiagnostics(), refreshVaultStatus()])
  }, [loadBindingDiagnostics, refresh, refreshVaultStatus])

  /** 打开凭证库覆盖层：真实刷新书签/凭证/诊断/状态，
   * 失败保留错误并提供重试，不静默丢弃。 */
  const openCredentials = useCallback((): void => {
    setPaletteOpen(false)
    setOverviewOpen(false)
    setOverlay({ type: 'credentials' })
    setConvertError(null)
    setConvertNotice(null)
    setDiagnosticsError(null)
    setDiagnosticsActionError(null)
    void reloadCredentialData()
  }, [reloadCredentialData])

  /** 格式化诊断操作错误（匹配 locked / re-unlock / rollback failed 时附重解锁说明，绝不吞掉原文）。 */
  const formatDiagActionError = useCallback(
    (base: string, reason: string): string => {
      const lower = reason.toLowerCase()
      const shouldHint =
        lower.includes('locked') ||
        lower.includes('re-unlock') ||
        lower.includes('rollback failed')
      return shouldHint ? `${base} ${t('credentials.diagnosticsActionLockedHint')}` : base
    },
    [t],
  )

  /** 删除 marker-only 的 missing host-owned 凭证（SEC-1 F-8）。 */
  const deleteMissingOwned = useCallback(
    async (item: MissingOwnedDiagnostic): Promise<void> => {
      setDiagnosticsActionBusy(true)
      setDiagnosticsActionError(null)
      try {
        const result = await vaultDeleteMissingOwned(item.credential_id)
        if (result.status === 'references_cleared_delete_failed') {
          setDiagnosticsActionError(
            t('credentials.missingOwnedDeleteRefsClearedFailed', {
              count: result.cleared_bookmarks,
              reason: result.error ?? '—',
            }),
          )
        } else if (result.status === 'references_not_cleared') {
          setDiagnosticsActionError(
            t('credentials.missingOwnedDeleteRefsNotCleared', {
              reason: result.error ?? '—',
            }),
          )
        }
      } catch (error) {
        const reason = describeError(error)
        setDiagnosticsActionError(
          formatDiagActionError(
            t('credentials.missingOwnedDeleteFailed', {
              name: item.name,
              reason,
            }),
            reason,
          ),
        )
      } finally {
        setDiagnosticsActionBusy(false)
        await reloadCredentialData()
      }
    },
    [formatDiagActionError, reloadCredentialData, t],
  )

  /** 清理指向不存在凭证的惰性绑定/标记（SEC-1 F-8）。 */
  const cleanupInertBindings = useCallback(
    async (items: InertBindingDiagnostic[]): Promise<void> => {
      const ids = Array.from(new Set(items.map((item) => item.credential_id)))
      if (ids.length === 0) return
      setDiagnosticsActionBusy(true)
      setDiagnosticsActionError(null)
      try {
        await vaultCleanupInertBindings(ids)
      } catch (error) {
        const reason = describeError(error)
        setDiagnosticsActionError(
          formatDiagActionError(
            t('credentials.inertCleanupFailed', { reason }),
            reason,
          ),
        )
      } finally {
        setDiagnosticsActionBusy(false)
        await Promise.all([loadBindingDiagnostics(), refreshVaultStatus()])
      }
    },
    [formatDiagActionError, loadBindingDiagnostics, refreshVaultStatus, t],
  )

  /** 清理无任何主机引用的孤儿存活随主机凭证（SEC-1 F-8）。 */
  const cleanupOrphanFromDiagnostics = useCallback(async (): Promise<void> => {
    setDiagnosticsActionBusy(true)
    setDiagnosticsActionError(null)
    try {
      await cleanupOrphanHostBindings()
    } catch (error) {
      const reason = describeError(error)
      setDiagnosticsActionError(
        formatDiagActionError(
          t('credentials.orphanDiagCleanupFailed', { reason }),
          reason,
        ),
      )
    } finally {
      setDiagnosticsActionBusy(false)
      await reloadCredentialData()
    }
  }, [formatDiagActionError, reloadCredentialData, t])

  /** 凭证库“遗留随主机凭证”清理入口（崩溃/中断遗留；后端仍会拒绝清理
   * 仍被书签引用的条目）。成功或失败都刷新凭证库状态。 */
  const cleanupOrphanOwned = useCallback(
    async (credential: CredentialSummary): Promise<void> => {
      const ownerId = credential.owner_bookmark_id
      if (ownerId == null) return
      setCredentialDeleteError(null)
      try {
        await deleteOwnedCredentialForBookmark(ownerId)
        clearOwnedCleanupError(ownerId)
        await reloadCredentialData()
      } catch (error) {
        setCredentialDeleteError(
          t('credentials.orphanCleanupFailed', {
            name: credential.name,
            reason: describeError(error),
          }),
        )
      }
    },
    [clearOwnedCleanupError, reloadCredentialData, t],
  )

  /** 删除入口（R1 C1）：先重新读取最新书签计算引用数，再弹确认框；
   * 读取失败不弹框，改为显示刷新错误与重试入口。 */
  const requestCredentialDelete = useCallback(
    async (credential: CredentialSummary): Promise<void> => {
      try {
        const latest = await listBookmarks()
        setBookmarks(latest)
        const usage = latest.filter((b) => b.credential_id === credential.id).length
        setCredentialRefreshError(null)
        setPendingCredential({ credential, usage })
      } catch (error) {
        setCredentialRefreshError(describeError(error))
      }
    },
    [],
  )

  /** 删除凭证（S2/R1 C4）：后端先清引用后删凭证；按两阶段结果刷新书签与
   * 凭证两处，并在凭证库覆盖层内显示失败恢复状态（引用已解除/删除失败）。 */
  const removeCredential = useCallback(
    async (credential: CredentialSummary): Promise<void> => {
      setCredentialDeleteError(null)
      try {
        const result = await deleteCredentialWithCleanup(credential.id)
        if (result.status === 'references_cleared_delete_failed') {
          setCredentialDeleteError(
            t('credentials.deleteRefsClearedFailed', {
              count: result.cleared_bookmarks,
              reason: result.error ?? '—',
            }),
          )
        } else if (result.status === 'references_not_cleared') {
          setCredentialDeleteError(
            t('credentials.deleteFailed', { reason: result.error ?? '—' }),
          )
        }
      } catch (error) {
        setCredentialDeleteError(
          t('credentials.deleteFailed', { reason: describeError(error) }),
        )
      } finally {
        // 失败时引用可能已解除（先清引用后删），两处都必须刷新；刷新失败
        // 进入独立错误状态，与两阶段失败状态同时可见。
        await reloadCredentialData()
      }
    },
    [reloadCredentialData, t],
  )

  /** 把仅在单台主机使用的共享凭证转为随主机保存（H2b）：逐条执行并汇总
   * 部分失败；不复制/删除秘密，不改主机 credential_id。 */
  const runConvertToHost = useCallback(
    async (list: CredentialSummary[]): Promise<void> => {
      setConvertBusy(true)
      setConvertError(null)
      setConvertNotice(null)
      const failures: string[] = []
      const skipped: string[] = []
      let converted = 0
      for (const credential of list) {
        const owner = bookmarks.find((bookmark) => bookmark.credential_id === credential.id)
        if (owner === undefined) {
          failures.push(
            `${credential.name}：${t('credentials.convertNotReferenced')}`,
          )
          continue
        }
        // I2：该主机已有 host-owned 时——仍被书签引用（合法 owned）跳过并
        // 汇总中文原因；不再被引用（孤儿）先清理再转换，避免 owner 冲突
        // 以英文后端文案暴露。
        const existingOwned = credentials.find(
          (item) => item.scope === 'host' && item.owner_bookmark_id === owner.id,
        )
        if (existingOwned !== undefined) {
          const stillReferenced = bookmarks.some(
            (bookmark) => bookmark.credential_id === existingOwned.id,
          )
          if (stillReferenced) {
            skipped.push(`${credential.name}：${t('credentials.convertAlreadyHostOwned')}`)
            continue
          }
          try {
            await deleteOwnedCredentialForBookmark(owner.id)
          } catch (error) {
            failures.push(
              `${credential.name}：${t('credentials.convertOrphanCleanupFailed', {
                reason: describeError(error),
              })}`,
            )
            continue
          }
        }
        try {
          await convertCredentialToHost(credential.id, owner.id)
          converted += 1
        } catch (error) {
          const text = describeError(error)
          failures.push(
            text.toLowerCase().includes('host owner')
              ? `${credential.name}：${t('credentials.convertAlreadyHostOwned')}`
              : `${credential.name}：${text}`,
          )
        }
      }
      await reloadCredentialData()
      setConvertBusy(false)
      const skippedText =
        skipped.length > 0 ? t('credentials.convertSkipped', { items: skipped.join('；') }) : null
      if (failures.length > 0) {
        const partial = t('credentials.convertPartial', {
          converted,
          failed: failures.length,
          items: failures.join('；'),
        })
        setConvertError(skippedText === null ? partial : `${partial}；${skippedText}`)
      } else {
        const done = t('credentials.convertDone', { count: converted })
        setConvertNotice(skippedText === null ? done : `${done}；${skippedText}`)
      }
    },
    [bookmarks, credentials, reloadCredentialData, t],
  )

  const saveCredential = useCallback(
    async (input: CredentialFormInput): Promise<void> => {
      if (input.credentialId !== undefined) {
        // 编辑既有凭证：不新增，按 id 更新名称/材料。
        await updateCredential({
          id: input.credentialId,
          name: input.name,
          kind: input.kind,
          clearKeyPassphrase: input.clearKeyPassphrase ?? false,
          ...(input.totp !== undefined && input.totp.mode !== 'keep' ? { totp: input.totp } : {}),
        })
      } else {
        if (input.kind === undefined) throw new Error('credential material is required')
        await addCredential({
          name: input.name,
          kind: input.kind,
          ...(input.totp !== undefined && input.totp.mode !== 'keep' && input.totp.mode !== 'clear'
            ? { totp: input.totp }
            : {}),
        })
      }
      setCredentialDeleteError(null)
      setCredentialRefreshError(null)
      setOverlay({ type: 'credentials' })
      await refresh()
    },
    [refresh],
  )

  // —— 命令面板快捷键（M2c Task 3）——
  // 捕获阶段拦截 Ctrl/Cmd+Shift+P：preventDefault + stopPropagation，终端
  // xterm 与全局页签快捷键都收不到；面板打开时再次按下只吞掉组合键。
  // 守卫（让出而不阻止默认）：IME 组合、alertdialog、更新提示、设置/总览/
  // 管理器覆盖层、SFTP 面板展开态——这些场景有自己的焦点与 Esc 契约。
  // 监听只注册一次、守卫值经 layout effect 同步：DOM 已提交即读到最新状态
  //（避免卸载/解锁提交与 effect 换装窗口漏判）。
  const paletteGuardRef = useRef({
    overlay,
    overviewOpen,
    updatePromptOpen,
    paletteOpen,
  })
  useLayoutEffect(() => {
    paletteGuardRef.current = {
      overlay,
      overviewOpen,
      updatePromptOpen,
      paletteOpen,
    }
  }, [overlay, overviewOpen, paletteOpen, updatePromptOpen])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key.toLowerCase() !== 'p') return
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey) return
      if (event.isComposing) return
      const guard = paletteGuardRef.current
      if (guard.paletteOpen) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      // 未解锁/解锁中不接管（口令覆盖层不是 .overlay-backdrop）。
      if (document.querySelector('.app-lock-overlay') !== null) return
      if (document.querySelector('.vault-overlay') !== null) return
      if (guard.updatePromptOpen || guard.overviewOpen || guard.overlay !== null) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      if (document.querySelector('.overlay-backdrop') !== null) return
      // SFTP 面板展开态让出（其文件浏览器有独立键盘上下文）。仅快捷键
      // 让出；文件头「命令面板」按钮仍可打开——可见入口不得无反馈失效。
      if (document.querySelector('.sftp-panel:not(.collapsed)') !== null) return
      event.preventDefault()
      event.stopPropagation()
      openPalette()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [openPalette])

  // 面板关闭后回焦：发送成功（paletteFocusPaneRef 已记录目标 pane）→ 聚焦
  // 该 pane 终端；普通关闭（Esc/按钮）由面板焦点陷阱归还入口控件。
  useEffect(() => {
    if (paletteOpen) return
    const paneId = paletteFocusPaneRef.current
    if (paneId === null) return
    paletteFocusPaneRef.current = null
    focusPaneTerminal(paneId)
  }, [paletteOpen])

  // —— 全局键位：Ctrl+N 新建书签；页签快捷键（T12）；Enter = 图签动作位 ——

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (document.querySelector('.app-lock-overlay') !== null) return
      if (vaultStatus !== 'unlocked') return
      // 更新提示层打开时全局键位全部让出（Esc/Enter 归提示层）。
      if (updatePromptOpen) return
      // 命令面板打开时背景快捷键不穿透（I-2：同时以 paletteOpen 状态与 DOM
      // 守卫双保险，封死 React.lazy 异步 chunk 尚未落地期间的快捷键穿透）。
      if (paletteOpen) return
      if (document.querySelector('.quick-command-palette') !== null) return
      // 确认对话框打开时不接管全局键位（对话框内 Enter/Esc 归对话框；
      // 焦点意外落在层外时本守卫兜底）。焦点在对话框内时对话框已阻断
      // 冒泡，本守卫主要覆盖焦点逃逸的边缘情况。
      if (document.querySelector('[role="alertdialog"]') !== null) return
      // 全局传输总览（F3 Task 2 评审 I1）：总览打开期间 Ctrl+N/T/W/\ 与
      // Enter 等快捷键不得穿透到背景页签/会话/传输。
      if (overviewOpen) return
      const ctrl = e.ctrlKey || e.metaKey
      if (ctrl && e.key.toLowerCase() === 'n') {
        // 覆盖层打开时不接管 Ctrl+N（避免冲掉在编辑的表单）。
        if (overlay !== null) return
        e.preventDefault()
        setOverlay({ type: 'newBookmark', groupId: null })
        return
      }
      // 页签快捷键（T12）：输入框聚焦时仍生效（与 Enter 不同）；覆盖层打开时
      // 不接管（表单优先）。
      if (overlay !== null) return
      if (ctrl && e.key.toLowerCase() === 't') {
        e.preventDefault()
        openLocal() // 新建页签 = 本机 shell（终端惯例的默认 profile）
        return
      }
      if (ctrl && e.key.toLowerCase() === 'w') {
        e.preventDefault()
        if (activeTabId !== null) handleCloseTab(activeTabId)
        return
      }
      if (ctrl && e.key === '\\') {
        e.preventDefault()
        splitActive() // §3 主区纵向二分
        return
      }
      if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey) return
      // 原生/自定义按钮已自带 Enter 激活：全局动作位不得重复触发（E1）。
      // 目录树节点/面板内的 Enter 归树处理（只导航；F4 验收 D-FAIL-1），
      // 否则已建立态动作位“新开”会新建并接通第二个会话。
      if (shouldIgnoreTitleAction(e.target, document.activeElement)) return
      runTitleAction()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    activeTabId,
    handleCloseTab,
    openLocal,
    overlay,
    overviewOpen,
    paletteOpen,
    runTitleAction,
    splitActive,
    updatePromptOpen,
    vaultStatus,
  ])

  // 页签循环切换（2026-12-03 spec §1）：Ctrl+Tab / Ctrl+Shift+Tab。捕获阶段
  // 监听并在命中时阻断传播——终端聚焦时同样生效，且不把 Tab 字符送进 pty；
  // 与既有 Ctrl+N/T/W/\ 不冲突。切换后由 TabBar 将活动页签滚入可见。
  // 监听只注册一次（页签状态与模态守卫在事件时读取），避免解锁重渲染的
  // 监听换装窗口漏掉按键。
  const tabCycleGuardRef = useRef({ overlay, overviewOpen, updatePromptOpen, paletteOpen })
  useEffect(() => {
    tabCycleGuardRef.current = { overlay, overviewOpen, updatePromptOpen, paletteOpen }
  }, [overlay, overviewOpen, updatePromptOpen, paletteOpen])
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab' || !e.ctrlKey || e.altKey || e.metaKey) return
      // IME 组合中让出：不把 Tab/方向键从输入法上下文截走。
      if (e.isComposing) return
      const state = useWorkspace.getState()
      const guard = tabCycleGuardRef.current
      if (guard.updatePromptOpen || guard.overviewOpen || guard.paletteOpen) return
      // 命令面板打开时以事件时 DOM 为准（渲染闭包可能滞后一帧）。
      if (document.querySelector('.app-lock-overlay') !== null) return
      if (document.querySelector('.quick-command-palette') !== null) return
      if (guard.overlay !== null) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      // 覆盖层（设置/凭证/传输总览等）以事件时的 DOM 为准，避免状态 ref 在
      // 同一提交内尚未刷新的窗口期。
      if (document.querySelector('.overlay-backdrop') !== null) return
      // 任何页签数（含 0/1）都先阻断并阻止默认：Ctrl+Tab/Shift 不透传给
      // 终端/输入框；0/1 没有切换目标，只做到“不切换也不透传”。
      e.preventDefault()
      e.stopPropagation()
      if (state.tabs.length < 2) return
      const index = state.tabs.findIndex((tab) => tab.id === state.activeTabId)
      if (index === -1) return
      const step = e.shiftKey ? -1 : 1
      const next = state.tabs[(index + step + state.tabs.length) % state.tabs.length]
      state.activateTab(next.id)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  const prevAppLockedRef = useRef<boolean>(appLocked)
  const hasTauriRuntime =
    typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

  // M3 B4：UpdateDialog 处于 installing 阶段时通知后端暂缓自动空闲锁屏（不阻断手动锁，I7）；
  // 组件卸载时若仍处于 installing，必须复位 false 防卡死（I-5）。
  const updatePhaseForLock = useUpdateStore((s) => s.phase)
  useEffect(() => {
    const installing = updatePhaseForLock === 'installing'
    void setAppLockUpdateBusy(installing).catch(() => {})
    return () => {
      if (installing) {
        void setAppLockUpdateBusy(false).catch(() => {})
      }
    }
  }, [updatePhaseForLock])

  // M3 B4：启动即查询 app_lock_status，订阅 app-lock://changed，前台恢复主动对账，
  // 并在 enabled && !locked 时 15s 节流上报真实交互活动。
  useEffect(() => {
    void useAppLockStore.getState().refreshStatus()
    const stopActivity = installAppLockActivityReporter()
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        void useAppLockStore.getState().refreshStatus()
      }
    }
    const onFocus = (): void => {
      void useAppLockStore.getState().refreshStatus()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)

    let disposed = false
    let unlisten: (() => void) | null = null
    void listen<AppLockStatusDto>(APP_LOCK_CHANGED_EVENT, (event) => {
      if (isAppLockStatusDto(event.payload)) {
        useAppLockStore.getState().applyStatus(event.payload)
      }
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {})

    return () => {
      disposed = true
      unlisten?.()
      stopActivity()
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // M3 B4：Ctrl+Shift+L 全局捕获阶段触发主动锁定（!isComposing && !altKey && !metaKey && enabled && !locked）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key.toLowerCase() !== 'l') return
      if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return
      if (event.isComposing) return
      const status = useAppLockStore.getState().status
      if (!status || !status.enabled || status.locked) return
      event.preventDefault()
      event.stopPropagation()
      void lockApp()
        .then((next) => {
          if (isAppLockStatusDto(next)) {
            useAppLockStore.getState().applyStatus(next)
          }
        })
        .catch(() => {})
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  // M3 B6：全局订阅 session-log://status（锁屏期间丢弃/忽略）。
  useEffect(() => {
    if (appLocked) return
    let disposed = false
    let unlisten: (() => void) | null = null
    void listenSessionLogStatus((dto) => {
      if (useAppLockStore.getState().status?.locked === true) return
      useSessionLogStore.getState().applyStatusEvent(dto)
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [appLocked])

  // M3 B6/B7（F-1）：非锁屏就绪态首次挂载与每次解锁后，无条件加载高亮规则与会话恢复配置缓存。
  useEffect(() => {
    if (appLocked) return
    void useHighlightStore.getState().loadRules()
    void useSessionRestoreStore.getState().refreshConfigCache()
  }, [appLocked])

  // M3 B4：响应锁定 / 解锁状态转换（清理覆盖层与草稿、60s 自有剪贴板、解锁后对账 transfer_list 与 tunnel_list）。
  useEffect(() => {
    const wasLocked = prevAppLockedRef.current
    prevAppLockedRef.current = appLocked
    if (appLocked && !wasLocked) {
      dispatchAppLockUiClose()
      useMonitorStore.getState().clearAll()
      useCommandBlocksStore.getState().clearAll()
      useSessionLogStore.getState().clearTransientOnLock()
      useHighlightStore.getState().clearTransientOnLock()
      useSessionRestoreStore.getState().clearOnLock()
      useDataConsolidationStore.getState().clearTransientOnLock()
      useSyncStore.getState().clearTransientOnLock()
      useLatencyStore.getState().clearAll()
      void useAppLockStore.getState().clearOwnedSensitiveClipboardIfNeeded()
      setOverlay(null)
      setOverviewOpen(false)
      setPaletteOpen(false)
      setFingerprintDetail(null)
      setPendingFingerprintForget(null)
      setPendingKnownHostsReset(false)
      setPendingOrphanCleanup(null)
      setPendingCredential(null)
      setPendingConvert(null)
      setPendingMissingDelete(null)
      setPendingInertCleanup(null)
      setPendingOrphanDiagCount(null)
      setPendingConnectBlock(null)
      setPendingBatchConnect(null)

      const pendingHostkeys = hostkeyQueueRef.current
      if (pendingHostkeys.length > 0) {
        hostkeyQueueRef.current = []
        setHostkeyQueue([])
        for (const entry of pendingHostkeys) {
          try {
            entry.respond(false)
          } catch (error) {
            if (!isAppLockedError(error)) {
              // 静默取消，绝不弹错误 toast。
            }
          }
        }
      }

      const pending2fa = twoFactorQueueRef.current
      if (pending2fa.length > 0) {
        twoFactorQueueRef.current = []
        setTwoFactorQueue([])
        for (const entry of pending2fa) {
          try {
            entry.respond(null, null)
          } catch (error) {
            if (!isAppLockedError(error)) {
              // 静默取消，绝不弹错误 toast。
            }
          }
        }
      }
    } else if (!appLocked && wasLocked) {
      void useTransferStore.getState().reconcile()
      const tunnelStore = useTunnelStore.getState()
      const sessionIds = new Set<number>()
      for (const key of Object.keys(tunnelStore.snapshotsBySession)) {
        const num = Number(key)
        if (Number.isSafeInteger(num) && num > 0) sessionIds.add(num)
      }
      for (const tab of useWorkspace.getState().tabs) {
        for (const pane of tab.panes) {
          if ('Ssh' in pane.kind && pane.sessionId !== null) {
            const num = parseSessionId(pane.sessionId)
            if (num !== null) sessionIds.add(num)
          }
        }
      }
      for (const sid of sessionIds) {
        void tunnelStore.fetchSession(sid)
      }
      // M3 B6：解锁转换后对账活跃会话日志状态与已加载高亮规则。
      const activeLogIds: number[] = []
      for (const tab of useWorkspace.getState().tabs) {
        for (const pane of tab.panes) {
          if (pane.sessionId !== null) {
            const num = parseSessionId(pane.sessionId)
            if (num !== null) activeLogIds.push(num)
          }
        }
      }
      if (activeLogIds.length > 0) {
        void useSessionLogStore.getState().reconcileSessions(activeLogIds)
      }
      void refreshVaultStatus({ syncLocked: true })
    }
  }, [appLocked, refreshVaultStatus])

  // 最后一个页签关闭（含批量关闭/中键/关闭位/Ctrl+W）后，焦点落台账筛选框
  //（2026-12-04 裁定 U3）：主区已退回台账，焦点不得留在已卸载的页签上。
  const prevTabCountRef = useRef(tabs.length)
  useLayoutEffect(() => {
    if (prevTabCountRef.current > 0 && tabs.length === 0) {
      document
        .querySelector<HTMLInputElement>('.ledger-filter input')
        ?.focus({ preventScroll: true })
    }
    prevTabCountRef.current = tabs.length
  }, [tabs.length])

  // —— 渲染 ——

  const visibleRecoveryNotice = recoveryNoticeDismissed ? null : recoveryNotice
  const dismissRecoveryNotice = (): void => setRecoveryNoticeDismissed(true)

  if (hasTauriRuntime && !appLockHydrated) {
    return (
      <div
        className="app-lock-overlay"
        role="status"
        aria-live="polite"
        data-testid="app-lock-loading"
      >
        <span className="vault-drag-strip" data-tauri-drag-region aria-hidden="true" />
        <div className="vault-window-controls">
          <button
            type="button"
            className="icon-btn app-lock-win-btn"
            data-testid="app-lock-loading-minimize"
            aria-label={t('vault.minimize')}
            title={t('vault.minimize')}
            onClick={() => void minimizeWindow()}
          >
            <Minus size={16} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="icon-btn app-lock-win-btn"
            data-testid="app-lock-loading-close"
            aria-label={t('vault.exit')}
            title={t('vault.exit')}
            onClick={() => void closeWindow()}
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </div>
      </div>
    )
  }

  if (hasTauriRuntime && appLockLoadError) {
    return (
      <div
        className="app-lock-overlay"
        role="dialog"
        aria-modal="true"
        data-testid="app-lock-overlay"
      >
        <span className="vault-drag-strip" data-tauri-drag-region aria-hidden="true" />
        <div className="vault-window-controls">
          <button
            type="button"
            className="icon-btn app-lock-win-btn"
            data-testid="app-lock-load-error-minimize"
            aria-label={t('vault.minimize')}
            title={t('vault.minimize')}
            onClick={() => void minimizeWindow()}
          >
            <Minus size={16} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="icon-btn app-lock-win-btn"
            data-testid="app-lock-load-error-close"
            aria-label={t('vault.exit')}
            title={t('vault.exit')}
            onClick={() => void closeWindow()}
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </div>
        <div className="app-lock-card">
          <p className="app-lock-subtitle">{t('appLock.statusLoadError')}</p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void useAppLockStore.getState().refreshStatus()}
          >
            {t('appLock.statusRetry')}
          </button>
        </div>
      </div>
    )
  }

  if (vaultStatus === 'loading') {
    return (
      <>
        <div
          className="vault-overlay"
          inert={appLocked || undefined}
          aria-hidden={appLocked ? 'true' : undefined}
          style={appLocked ? { visibility: 'hidden' } : undefined}
        >
          <VaultWindowControls />
          <RecoveryNoticeBar
            notice={visibleRecoveryNotice}
            onDismiss={dismissRecoveryNotice}
            className="vault-recovery-notice"
          />
          <span className="vault-status-message" role="status" aria-live="polite">
            {t('vault.loading')}
          </span>
        </div>
        {appLocked && <AppLockOverlay variant="main" />}
      </>
    )
  }

  if (vaultStatus === 'status-error') {
    return (
      <>
        <div
          className="vault-overlay"
          inert={appLocked || undefined}
          aria-hidden={appLocked ? 'true' : undefined}
          style={appLocked ? { visibility: 'hidden' } : undefined}
        >
          <VaultWindowControls />
          <RecoveryNoticeBar
            notice={visibleRecoveryNotice}
            onDismiss={dismissRecoveryNotice}
            className="vault-recovery-notice"
          />
          <span className="vault-status-message vault-status-error" role="alert">
            {t('vault.statusError')}
          </span>
          <button type="button" className="btn btn-primary" onClick={checkVaultStatus}>
            {t('vault.recheck')}
          </button>
        </div>
        {appLocked && <AppLockOverlay variant="main" />}
      </>
    )
  }

  const importExportNoticeNode =
    importExportNotice !== null ? (
      <div
        className={`import-export-notice ${
          importExportNotice.kind === 'error' ? 'is-error' : 'is-success'
        }`}
        role={importExportNotice.kind === 'error' ? 'alert' : 'status'}
        aria-live={importExportNotice.kind === 'error' ? 'assertive' : 'polite'}
        data-testid="import-export-notice"
      >
        <span className="import-export-notice-text">
          {importExportNotice.message}
        </span>
        {importExportNotice.retry !== undefined && (
          <button
            type="button"
            className="btn import-export-notice-action"
            onClick={importExportNotice.retry}
          >
            {t('importExport.retry')}
          </button>
        )}
        <button
          type="button"
          className="btn import-export-notice-action"
          onClick={() => setImportExportNotice(null)}
        >
          {t('importExport.dismiss')}
        </button>
      </div>
    ) : null

  if (vaultStatus !== 'unlocked') {
    return (
      <>
        <div
          inert={appLocked || undefined}
          aria-hidden={appLocked ? 'true' : undefined}
          style={appLocked ? { visibility: 'hidden' } : undefined}
        >
          <VaultOverlay
            mode={vaultStatus === 'missing' ? 'create' : 'unlock'}
            onUnlocked={() => {
              setVaultLockedNotice(null)
              setVaultStatus('unlocked')
              void refreshVaultStatus({ syncLocked: false })
            }}
            keySource={vaultKeySource}
            recoveryNotice={visibleRecoveryNotice}
            onDismissRecoveryNotice={dismissRecoveryNotice}
            statusNotice={vaultLockedNotice}
            onExportHosts={handleExportHosts}
            onImportHosts={handleImportHosts}
            onRevealBackup={handleRevealImportBackup}
            dataNotice={importExportNoticeNode}
          />
          {overlay?.type === 'importPreview' && (
            <OverlayErrorBoundary
              resetKey={overlay.filePath}
              zIndex={52}
              onClose={() => setOverlay(null)}
            >
              <Suspense fallback={null}>
                <ImportPreviewDialog
                  open
                  zIndex={52}
                  filePath={overlay.filePath}
                  preview={overlay.preview}
                  onClose={() => setOverlay(null)}
                  onPreviewUpdated={(nextPreview) => {
                    setOverlay((prev) =>
                      prev?.type === 'importPreview'
                        ? { ...prev, preview: nextPreview }
                        : prev,
                    )
                  }}
                  onImported={() => {
                    // 凭证库未解锁时暂不调 refresh（解锁后主流程自动刷新）。
                  }}
                />
              </Suspense>
            </OverlayErrorBoundary>
          )}
        </div>
        {appLocked && <AppLockOverlay variant="main" />}
      </>
    )
  }

  return (
    <>
    <div
      className="app-root"
      inert={appLocked || undefined}
      aria-hidden={appLocked ? 'true' : undefined}
      style={appLocked ? { visibility: 'hidden' } : undefined}
    >
      <header className="app-header" data-tauri-drag-region>
        {/* 侧栏收起开关（Round 5）：文件头左端，收起后台账占满；状态持久化。 */}
        <button
          type="button"
          className="icon-btn"
          aria-label={sidebarCollapsed ? t('app.sidebarExpand') : t('app.sidebarCollapse')}
          title={sidebarCollapsed ? t('app.sidebarExpand') : t('app.sidebarCollapse')}
          aria-expanded={!sidebarCollapsed}
          onClick={() => setSidebarCollapsed((prev) => !prev)}
        >
          <PanelLeft size={16} strokeWidth={1.5} />
        </button>
        <span className="product" data-tauri-drag-region>
          {/* 品牌小标识（design-spec §12）：装饰性 18px，不改变标题语义。 */}
          <img
            src={brandMark}
            alt=""
            aria-hidden="true"
            className="brand-mark brand-mark-18"
            width={18}
            height={18}
          />
          {t('app.product')}
        </span>
        <span className="meta app-workspace" data-tauri-drag-region>
          {t('app.workspace')}
        </span>
        <span className="meta app-meta-date" data-tauri-drag-region>
          {headerDate}
        </span>
        {/* 可拖拽填充区（空白处双击=最大化/还原，由 Tauri drag region 行为承载）。 */}
        <span className="titlebar-drag" data-tauri-drag-region />
        {/* 文件头右端图标按钮（polish #5，§3 降级规则）：凭证库=KeyRound、
         * 主题=Sun/Moon 按当前主题、设置=Settings（F5 Task 5-1b 启用，
         * 应用内覆盖层，不新开原生窗口）。44px 触控目标，aria-label + title
         * 承载动作文案——"主题 · 浅"类文字按钮废除。 */}
        <div className="header-actions">
          {/* 全局传输总览入口（F3 Task 2）：所有主机的活动/历史与逐项动作；
           * 仅主窗渲染（App 顶层 popout 路由不加载 AppShell）。 */}
          <button
            type="button"
            className="icon-btn"
            data-testid="transfer-overview-open"
            aria-label={t('transfer.overviewOpen')}
            title={t('transfer.overviewOpen')}
            aria-haspopup="dialog"
            onClick={() => {
              setPaletteOpen(false)
              setOverlay(null)
              setOverviewOpen(true)
            }}
          >
            <ListChecks size={16} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="icon-btn"
            data-testid="credentials-open"
            aria-label={t('app.credentials')}
            title={t('app.credentials')}
            onClick={openCredentials}
          >
            <KeyRound size={16} strokeWidth={1.5} />
          </button>
          {/* 快捷命令管理入口（M2c Task 2）：默认浏览态可见，不依赖快捷键。 */}
          <button
            type="button"
            className="icon-btn"
            data-testid="quick-commands-open"
            aria-label={t('quickCommands.open')}
            title={t('quickCommands.open')}
            aria-haspopup="dialog"
            onClick={() => {
              setPaletteOpen(false)
              setOverviewOpen(false)
              setOverlay({ type: 'quickCommands' })
            }}
          >
            <Zap size={16} strokeWidth={1.5} />
          </button>
          {/* 命令面板入口（M2c Task 3）：默认浏览态可见；Ctrl+Shift+P 加速。
           * 发送目标永远是当前活动会话，不由按钮建立连接。 */}
          <button
            type="button"
            className="icon-btn"
            data-testid="quick-command-palette-open"
            aria-label={t('quickCommandPalette.open')}
            title={t('quickCommandPalette.open')}
            aria-haspopup="dialog"
            onClick={openPalette}
          >
            <Command size={16} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={theme === 'dark' ? t('app.themeToLight') : t('app.themeToDark')}
            title={theme === 'dark' ? t('app.themeToLight') : t('app.themeToDark')}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          >
            {theme === 'dark' ? <Moon size={16} strokeWidth={1.5} /> : <Sun size={16} strokeWidth={1.5} />}
          </button>
          {appLockEnabled && (
            <button
              type="button"
              className="icon-btn app-lock-header-btn"
              data-testid="app-lock-btn"
              aria-label={t('appLock.lockNowHeader')}
              title={t('appLock.lockNowHeader')}
              onClick={() => {
                void lockApp()
                  .then((next) => {
                    if (isAppLockStatusDto(next)) {
                      useAppLockStore.getState().applyStatus(next)
                    }
                  })
                  .catch(() => {})
              }}
            >
              <Lock size={16} strokeWidth={1.5} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            data-testid="settings-open"
            aria-label={t('app.settings')}
            title={t('app.settings')}
            aria-haspopup="dialog"
            onClick={() => {
              setPaletteOpen(false)
              setOverviewOpen(false)
              setOverlay({ type: 'settings' })
            }}
          >
            <Settings size={16} strokeWidth={1.5} />
          </button>
          {/* 窗口控制组（Round 7 自定义标题栏）：最小化 / 最大化↔还原 / 关闭；
           * 直角语法、44px 方形、1px 分割竖线；关闭 hover danger 底 on-danger 文字。 */}
          <div className="window-controls">
            <button
              type="button"
              className="win-btn"
              aria-label={t('app.windowMinimize')}
              title={t('app.windowMinimize')}
              onClick={() => void minimizeWindow()}
            >
              <Minus size={16} strokeWidth={1.5} />
            </button>
            <button
              type="button"
              className="win-btn"
              aria-label={maximized ? t('app.windowRestore') : t('app.windowMaximize')}
              title={maximized ? t('app.windowRestore') : t('app.windowMaximize')}
              onClick={() => void toggleMaximizeWindow()}
            >
              {maximized ? <Minimize2 size={16} strokeWidth={1.5} /> : <Maximize2 size={16} strokeWidth={1.5} />}
            </button>
            <button
              type="button"
              className="win-btn win-btn-close"
              aria-label={t('app.windowClose')}
              title={t('app.windowClose')}
              onClick={() => void closeWindow()}
            >
              <X size={16} strokeWidth={1.5} />
            </button>
          </div>
        </div>
      </header>
      <RecoveryNoticeBar
        notice={visibleRecoveryNotice}
        onDismiss={dismissRecoveryNotice}
        className="app-recovery-notice"
      />
      {bookmarksStoreStatus?.readOnly === true && (
        <div
          className="data-store-app-banner"
          role="alert"
          data-testid="bookmarks-readonly-banner"
        >
          {t('dataStore.bookmarksReadOnlyWarning', {
            version: bookmarksStoreStatus.unsupportedVersion ?? '—',
          })}
        </div>
      )}
      <div className="app-main">
        {!sidebarCollapsed && (
        <>
        <BookmarkTree
          width={sidebarWidth}
          groups={groups}
          bookmarks={bookmarks}
          selectedId={selectedId}
          onConnectBookmark={connectBookmark}
          contextGroupId={prefs.groupFilterId}
          onGroupActivate={(group) => toggleGroupFilter(group.id)}
          onAllActivate={clearGroupFilter}
          onFavoritesActivate={toggleGroupFilter.bind(null, FAVORITES_FILTER_ID)}
          onRecentActivate={toggleGroupFilter.bind(null, RECENT_FILTER_ID)}
          onUngroupedActivate={toggleGroupFilter.bind(null, UNGROUPED_FILTER_ID)}
          collapsedIds={new Set(prefs.collapsedIds)}
          onToggleCollapse={toggleGroupCollapse}
          onToggleFavorite={toggleFavorite}
          onSelectBookmark={selectBookmarkFromTree}
          onOpenLocal={openLocal}
          onOpenCredentials={openCredentials}
          onOpenKnownHosts={openKnownHosts}
          onNewBookmark={(groupId) => setOverlay({ type: 'newBookmark', groupId })}
          onNewGroup={(parentId) => setOverlay({ type: 'newGroup', parentId })}
          onEditGroup={(group) => setOverlay({ type: 'editGroup', group })}
          onEditBookmark={(bookmark) => setOverlay({ type: 'editBookmark', bookmark })}
          onDeleteBookmark={(bookmark) => void removeBookmark(bookmark)}
          onDeleteGroup={(group) => void removeGroup(group)}
        />
        {/* 侧栏拖宽分隔条（Round 5 续）：180-400px，双击复位 200。 */}
        {!sidebarCollapsed && (
          <div
            className="tree-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('app.sidebarResize')}
            onPointerDown={startSidebarResize}
            onDoubleClick={resetSidebarWidth}
          />
        )}
        </>
        )}
        <section className="content-area">
          {closeFailures.length > 0 && (
            <div className="app-error-bar" role="alert" data-testid="tab-close-error">
              <span>
                {t('tabs.closeFailed', {
                  items: closeFailures
                    .map((failure) => `${failure.tabTitle}（${failure.sessionId}）`)
                    .join('、'),
                })}
              </span>
              <button
                type="button"
                className="row-btn app-error-retry"
                onClick={retryCloseFailures}
              >
                {t('tabs.closeRetry')}
              </button>
            </div>
          )}
          {ownedCleanupErrors.map((notice) => (
            <div key={notice.bookmarkId} className="app-error-bar" role="alert">
              <span>{notice.message}</span>
              <button
                type="button"
                className="row-btn app-error-retry"
                onClick={() => void retryOwnedCleanup(notice.bookmarkId)}
              >
                {t('app.ownedCleanupRetry')}
              </button>
            </div>
          ))}
          {favoriteError !== null && (
            <div className="app-error-bar" role="alert" data-testid="favorite-error">
              <span>{favoriteError.message}</span>
              {favoriteError.isBindingError && (
                <button
                  type="button"
                  className="row-btn app-error-retry"
                  onClick={() => {
                    const target = favoriteError.bookmark
                    setFavoriteError(null)
                    setOverlay({ type: 'editBookmark', bookmark: target })
                  }}
                >
                  {t('app.favoriteEditHost')}
                </button>
              )}
              <button
                type="button"
                className="row-btn app-error-retry"
                onClick={() => setFavoriteError(null)}
              >
                {t('app.favoriteDismiss')}
              </button>
            </div>
          )}
          {tabs.length > 0 && (
            <TabBar
              tabs={tabs}
              activeTabId={activeTabId}
              onSelect={(tabId) => useWorkspace.getState().activateTab(tabId)}
              onClose={handleCloseTab}
              onReconnect={(tabId) => {
                const tab = useWorkspace.getState().tabs.find((t) => t.id === tabId)
                if (tab !== undefined) reconnectPane(tabId, tab.activePaneId)
              }}
              onCloseOthers={handleCloseOthers}
              onCloseRight={handleCloseRight}
            />
          )}
          {tabs.length > 0 ? (
            <SplitPane
              tabs={tabs}
              activeTabId={activeTabId}
              onActivatePane={(tabId, paneId) => useWorkspace.getState().activatePane(tabId, paneId)}
              onClosePane={handleClosePane}
              onSessionClosed={handleSessionClosed}
              onRatioChange={(tabId, ratio) => useWorkspace.getState().setSplitRatio(tabId, ratio)}
              onSessionReplaced={handleSessionReplaced}
              onReconnectPane={reconnectPane}
              onUserDisconnect={handleUserDisconnect}
              onCloseFailed={recordCloseFailure}
              onOpenSettings={() => setOverlay({ type: 'settings' })}
            />
          ) : (
            <>
              <div
                className="import-export-toolbar"
                role="toolbar"
                aria-label={t('settings.dataTitle')}
                data-testid="import-export-toolbar"
              >
                <button
                  type="button"
                  className="btn import-export-toolbar-btn"
                  data-testid="export-hosts-btn"
                  onClick={handleExportHosts}
                >
                  {t('importExport.exportHosts')}
                </button>
                <button
                  type="button"
                  className="btn import-export-toolbar-btn"
                  data-testid="import-hosts-btn"
                  onClick={handleImportHosts}
                >
                  {t('importExport.importHosts')}
                </button>
                <button
                  type="button"
                  className="btn import-export-toolbar-btn"
                  data-testid="reveal-backup-btn"
                  onClick={handleRevealImportBackup}
                >
                  {t('importExport.revealBackup')}
                </button>
              </div>
              {importExportNoticeNode}
              <LedgerTable
                bookmarks={bookmarks}
                groups={groups}
                authLabels={authLabels}
                selectedId={selectedId}
                statusByBookmark={statusByBookmark}
                groupFilterIds={groupFilterIds}
                groupFilterName={groupFilterName}
                onClearGroupFilter={clearGroupFilter}
                favoritesOnly={favoritesOnly}
                recentOnly={recentOnly}
                ungroupedOnly={ungroupedOnly}
                onToggleFavorite={toggleFavorite}
                newItemGroupId={effectiveGroupFilterId}
                onNewBookmark={(groupId) => setOverlay({ type: 'newBookmark', groupId })}
                onNewGroup={(parentId) => setOverlay({ type: 'newGroup', parentId })}
                onSelect={(bookmark) => setSelectedId(bookmark.id)}
                onConnect={connectBookmark}
                onBatchConnect={batchConnectBookmarks}
                onEdit={(bookmark) => setOverlay({ type: 'editBookmark', bookmark })}
                onDelete={(bookmark) => void removeBookmark(bookmark)}
              />
            </>
          )}
        </section>
      </div>
      <TitleBlock
        fields={titleFields}
        phase={titlePhase}
        statusText={titleStatusText}
        latencySample={titleLatencySample}
        onAction={runTitleAction}
        actionOverride={
          titleFailureRecovery === null
            ? undefined
            : { label: titleFailureRecovery.label, onClick: titleFailureRecovery.run }
        }
        fingerprintInteractive={fingerprintView.target !== null}
        onFingerprintActivate={openFingerprintDetail}
        actionDisabled={
          activePane !== null
            ? activePane.status === 'negotiating' ||
              (activePane.status === 'established' && activePane.bookmarkId === null)
            : selected === null
        }
      />

      {overlay?.type === 'newBookmark' && (
        <ConnectionForm
          bookmark={null}
          groups={groups}
          credentials={credentials}
          credentialUsage={credentialUsage}
          initialGroupId={overlay.groupId}
          onSave={(input) => saveBookmark(input)}
          onCancel={() => setOverlay(null)}
        />
      )}
      {overlay?.type === 'editBookmark' && (
        <ConnectionForm
          bookmark={overlay.bookmark}
          groups={groups}
          credentials={credentials}
          credentialUsage={credentialUsage}
          onSave={(input) => saveBookmark(input)}
          onCancel={() => setOverlay(null)}
        />
      )}
      {overlay?.type === 'newGroup' && (
        <GroupForm
          groups={groups}
          initialParentId={overlay.parentId}
          onSave={(name, parentId) => void saveGroup(name, parentId)}
          onCancel={() => setOverlay(null)}
        />
      )}
      {overlay?.type === 'editGroup' && (
        <GroupForm
          groups={groups}
          group={overlay.group}
          onSave={(name, parentId) => void saveGroup(name, parentId, overlay.group)}
          onCancel={() => setOverlay(null)}
        />
      )}
      {overlay?.type === 'credentials' && (
        <OverlayBackdrop onCancel={() => setOverlay(null)} locked={credentialsBusy}>
          <div className="overlay-panel" role="dialog" aria-label={t('credentials.title')} style={{ minWidth: 'min(480px, 100%)' }}>
            <h2 className="overlay-title">{t('credentials.title')}</h2>
            {/* SEC-1 F-9：v1 → v2 单向升级非阻塞警示。 */}
            {vaultUpgradePending && (
              <div
                className="cred-security-banner"
                role="note"
                data-testid="credentials-upgrade-warning"
              >
                <p className="cred-security-banner-text">
                  {t('credentials.upgradePendingWarning')}
                </p>
              </div>
            )}
            {/* SEC-1 D8：DPAPI 机器绑定库安全警示及设置主口令直达入口。 */}
            {vaultKeySource === 'machine' && (
              <div
                className="cred-security-banner"
                role="note"
                data-testid="credentials-machine-warning"
              >
                <p className="cred-security-banner-text">
                  {t('credentials.machineVaultWarning')}
                </p>
                <span className="cred-security-banner-actions">
                  <button
                    type="button"
                    className="row-btn"
                    data-testid="credentials-go-set-master"
                    disabled={credentialsBusy}
                    onClick={() => {
                      setDiagnosticsError(null)
                      setConvertError(null)
                      setConvertNotice(null)
                      setCredentialRefreshError(null)
                      setOverlay({ type: 'settings', initialFocusSection: 'security' })
                    }}
                  >
                    {t('credentials.goSetMaster')}
                  </button>
                </span>
              </div>
            )}
            {/* 删除失败恢复状态（S2）：清引用成功/删凭证失败 或 清引用失败。 */}
            {credentialDeleteError !== null && (
              <p className="overlay-error" role="alert">
                {credentialDeleteError}
              </p>
            )}
            {credentialRefreshError !== null && (
              <div
                className="overlay-error"
                role="alert"
                style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0, maxWidth: '100%' }}
              >
                <span>
                  {t('credentials.refreshFailed', { reason: credentialRefreshError })}
                </span>
                <span className="row-actions cred-row-orphan-actions">
                  <button
                    type="button"
                    className="row-btn"
                    onClick={() => void reloadCredentialData()}
                  >
                    {t('credentials.retryRefresh')}
                  </button>
                </span>
              </div>
            )}
            <p className="form-note">{t('credentials.libraryNote')}</p>
            {convertError !== null && (
              <p className="overlay-error" role="alert">
                {convertError}
              </p>
            )}
            {convertNotice !== null && (
              <p className="form-note" role="status">
                {convertNotice}
              </p>
            )}
            <div className="cred-list">
              {sharedCredentials.length === 0 && (
                <div className="cred-empty">
                  {convertBusy ? t('credentials.converting') : t('credentials.empty')}
                </div>
              )}
              {sharedCredentials.map((c) => (
                <div key={c.id} className="cred-row">
                  <span>{c.name}</span>
                  <span className="cred-kind">
                    {c.kind === 'password' ? t('credentials.kindPassword') : t('credentials.kindKey')}
                    {c.has_totp === true && (
                      <span className="totp-cred-badges">
                        {' '}
                        <span className="totp-badge">{formatTotpBadge(c)}</span>
                        {c.totp_weak_secret === true && (
                          <span className="totp-badge totp-badge-weak">
                            {t('credentials.totpWeakBadge')}
                          </span>
                        )}
                      </span>
                    )}
                  </span>
                  <span className="cred-usage">
                    {credentialUsage[c.id] !== undefined && credentialUsage[c.id] > 0
                      ? t('credentials.usage', { count: credentialUsage[c.id] })
                      : t('credentials.unused')}
                  </span>
                  <span className="row-actions">
                    {credentialUsage[c.id] === 1 && (
                      <button
                        type="button"
                        className="row-btn cred-convert"
                        aria-label={t('credentials.convertOne')}
                        title={t('credentials.convertOne')}
                        disabled={credentialsBusy}
                        onClick={() => setPendingConvert([c])}
                      >
                        <ArrowRightLeft size={14} strokeWidth={1.5} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="row-btn"
                      aria-label={t('credentials.edit')}
                      disabled={credentialsBusy}
                      onClick={() => setOverlay({ type: 'editCredential', credential: c })}
                    >
                      <Pencil size={14} strokeWidth={1.5} />
                    </button>
                    <button
                      type="button"
                      className="row-btn"
                      aria-label={t('credentials.delete')}
                      disabled={credentialsBusy}
                      onClick={() => void requestCredentialDelete(c)}
                    >
                      <Trash2 size={14} strokeWidth={1.5} />
                    </button>
                  </span>
                </div>
              ))}
            </div>
            {/* SEC-1 Task 4 最小遗留待确认入口（D7）：点击打开主机编辑表单完成确认。 */}
            {legacyUnconfirmedCredentials.length > 0 && (
              <div className="cred-list">
                <span className="field-label">{t('credentials.legacyTitle')}</span>
                <p className="form-note">{t('credentials.legacyNote')}</p>
                {legacyUnconfirmedCredentials.map(({ credential, owner }) => (
                  <div key={credential.id} className="cred-row cred-row-orphan">
                    <span>{credential.name}</span>
                    <span className="cred-kind">
                      {credential.kind === 'password'
                        ? t('credentials.kindPassword')
                        : t('credentials.kindKey')}
                    </span>
                    <span className="cred-usage">{t('credentials.legacyState')}</span>
                    <span className="row-actions cred-row-orphan-actions">
                      <button
                        type="button"
                        className="row-btn"
                        aria-label={t('credentials.legacyEditHost')}
                        title={t('credentials.legacyEditHost')}
                        disabled={credentialsBusy}
                        onClick={() => setOverlay({ type: 'editBookmark', bookmark: owner })}
                      >
                        {t('credentials.legacyEditHost')}
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            )}
            {/* 遗留随主机凭证入口（H2b 崩溃/中断恢复）：owner 有绑定但已无
             * 任何书签引用；清理成功后从列表消失。 */}
            {orphanOwnedCredentials.length > 0 && (
              <div className="cred-list">
                <span className="field-label">{t('credentials.orphanTitle')}</span>
                <p className="form-note">{t('credentials.orphanNote')}</p>
                {orphanOwnedCredentials.map((credential) => (
                  <div key={credential.id} className="cred-row cred-row-orphan">
                    <span>{credential.name}</span>
                    <span className="cred-kind">
                      {credential.kind === 'password'
                        ? t('credentials.kindPassword')
                        : t('credentials.kindKey')}
                    </span>
                    <span className="cred-usage">{t('credentials.orphanUsage')}</span>
                    <span className="row-actions cred-row-orphan-actions">
                      <button
                        type="button"
                        className="row-btn"
                        aria-label={t('credentials.orphanCleanup')}
                        title={t('credentials.orphanCleanup')}
                        disabled={credentialsBusy}
                        onClick={() => setPendingOrphanCleanup(credential)}
                      >
                        {t('credentials.orphanCleanup')}
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            )}
            {/* SEC-1 Task 5（F-8 / U7）：绑定异常与诊断区域。 */}
            {(diagnosticsLoading ||
              diagnosticsError !== null ||
              diagnosticsActionError !== null ||
              diagnostics.missing_owned.length > 0 ||
              diagnostics.inert_bindings.length > 0 ||
              diagnostics.orphan_bindings.length > 0) && (
              <div className="cred-diag-section" data-testid="binding-diagnostics">
                <span className="field-label">{t('credentials.diagnosticsTitle')}</span>
                {diagnosticsLoading && (
                  <p className="form-note" role="status">
                    {t('credentials.diagnosticsLoading')}
                  </p>
                )}
                {diagnosticsError !== null && (
                  <div
                    className="overlay-error cred-diag-error-row"
                    role="alert"
                    data-testid="diagnostics-load-error"
                  >
                    <span>
                      {t('credentials.diagnosticsLoadFailed', { reason: diagnosticsError })}
                    </span>
                    <span className="row-actions cred-row-orphan-actions">
                      <button
                        type="button"
                        className="row-btn"
                        disabled={credentialsBusy || diagnosticsLoading}
                        onClick={() => void loadBindingDiagnostics()}
                      >
                        {t('credentials.diagnosticsRetry')}
                      </button>
                    </span>
                  </div>
                )}
                {diagnosticsActionError !== null && (
                  <p
                    className="overlay-error"
                    role="alert"
                    data-testid="diagnostics-action-error"
                  >
                    {diagnosticsActionError}
                  </p>
                )}
                {diagnostics.missing_owned.length > 0 && (
                  <div
                    className="cred-diag-group cred-diag-group-danger"
                    data-testid="missing-owned-section"
                  >
                    <span className="field-label">{t('credentials.missingOwnedTitle')}</span>
                    <p className="form-note">{t('credentials.missingOwnedNote')}</p>
                    {diagnostics.missing_owned.map((item) => (
                      <div key={item.credential_id} className="cred-row cred-row-orphan">
                        <span className="cred-diag-name">{item.name}</span>
                        <span className="cred-diag-id" title={item.credential_id}>
                          {item.credential_id.length > 10
                            ? `${item.credential_id.slice(0, 8)}…`
                            : item.credential_id}
                        </span>
                        <span className="cred-usage">
                          {item.referencing_bookmark_ids.length > 0
                            ? t('credentials.missingOwnedRefs', {
                                count: item.referencing_bookmark_ids.length,
                              })
                            : t('credentials.missingOwnedNoRefs')}
                        </span>
                        <span className="row-actions cred-row-orphan-actions">
                          <button
                            type="button"
                            className="row-btn"
                            disabled={credentialsBusy}
                            onClick={() => setPendingMissingDelete(item)}
                          >
                            {t('credentials.missingOwnedDelete')}
                          </button>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                {diagnostics.inert_bindings.length > 0 && (
                  <div className="cred-diag-group" data-testid="inert-bindings-section">
                    <div className="cred-diag-head">
                      <span className="field-label">
                        {t('credentials.inertTitle', {
                          count: diagnostics.inert_bindings.length,
                        })}
                      </span>
                      <span className="row-actions cred-row-orphan-actions">
                        <button
                          type="button"
                          className="row-btn"
                          disabled={credentialsBusy}
                          onClick={() =>
                            setPendingInertCleanup(diagnostics.inert_bindings)
                          }
                        >
                          {t('credentials.inertCleanup')}
                        </button>
                      </span>
                    </div>
                    <p className="form-note">{t('credentials.inertNote')}</p>
                    {diagnostics.inert_bindings.map((item, idx) => (
                      <div
                        key={`${item.kind}-${item.credential_id}-${idx}`}
                        className="cred-row cred-row-orphan"
                      >
                        <span className="cred-diag-id" title={item.credential_id}>
                          {item.credential_id.length > 10
                            ? `${item.credential_id.slice(0, 8)}…`
                            : item.credential_id}
                        </span>
                        <span className="cred-kind">
                          {item.kind === 'inert_binding'
                            ? t('credentials.inertKindBinding')
                            : t('credentials.inertKindMarker')}
                        </span>
                        <span className="cred-usage" title={item.owner_bookmark_id ?? undefined}>
                          {item.owner_bookmark_id !== null
                            ? t('credentials.inertOwner', {
                                id:
                                  item.owner_bookmark_id.length > 10
                                    ? `${item.owner_bookmark_id.slice(0, 8)}…`
                                    : item.owner_bookmark_id,
                              })
                            : t('credentials.inertNoOwner')}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                {diagnostics.orphan_bindings.length > 0 && (() => {
                  const unreferencedCount = diagnostics.orphan_bindings.filter(
                    (item) => item.referencing_bookmark_ids.length === 0,
                  ).length
                  return (
                    <div className="cred-diag-group" data-testid="orphan-bindings-section">
                      <div className="cred-diag-head">
                        <span className="field-label">
                          {t('credentials.orphanDiagTitle', {
                            count: diagnostics.orphan_bindings.length,
                          })}
                        </span>
                        {unreferencedCount > 0 && (
                          <span className="row-actions cred-row-orphan-actions">
                            <button
                              type="button"
                              className="row-btn"
                              disabled={credentialsBusy}
                              onClick={() => setPendingOrphanDiagCount(unreferencedCount)}
                            >
                              {t('credentials.orphanDiagCleanup', { count: unreferencedCount })}
                            </button>
                          </span>
                        )}
                      </div>
                      <p className="form-note">{t('credentials.orphanDiagNote')}</p>
                      {diagnostics.orphan_bindings.map((item) => (
                        <div key={item.credential_id} className="cred-row cred-row-orphan">
                          <span className="cred-diag-id" title={item.credential_id}>
                            {item.credential_id.length > 10
                              ? `${item.credential_id.slice(0, 8)}…`
                              : item.credential_id}
                          </span>
                          <span className="cred-kind">
                            {item.owner_exists
                              ? t('credentials.orphanDiagOwnerExists')
                              : t('credentials.orphanDiagOwnerGone')}
                          </span>
                          <span className="cred-usage">
                            {item.referencing_bookmark_ids.length > 0
                              ? t('credentials.orphanDiagReferenced', {
                                  count: item.referencing_bookmark_ids.length,
                                })
                              : t('credentials.orphanDiagUnreferenced')}
                          </span>
                        </div>
                      ))}
                    </div>
                  )
                })()}
              </div>
            )}
            <div className="overlay-actions">
              <button
                type="button"
                className="btn test-spacer"
                disabled={credentialsBusy || singleHostShared.length === 0}
                title={
                  singleHostShared.length === 0
                    ? t('credentials.organizeNone')
                    : t('credentials.organize')
                }
                onClick={() => setPendingConvert(singleHostShared)}
              >
                <ArrowRightLeft size={14} strokeWidth={1.5} />
                {convertBusy
                  ? t('credentials.converting')
                  : t('credentials.organizeCount', { count: singleHostShared.length })}
              </button>
              <button
                type="button"
                className="btn"
                disabled={credentialsBusy}
                onClick={() => setOverlay(null)}
              >
                {t('credentials.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={credentialsBusy}
                onClick={() => setOverlay({ type: 'newCredential' })}
              >
                <Plus size={14} strokeWidth={1.5} />
                {t('credentials.add')}
              </button>
            </div>
          </div>
        </OverlayBackdrop>
      )}
      {overlay?.type === 'knownHosts' && (
        <OverlayBackdrop onCancel={() => setOverlay(null)}>
          <div
            className="overlay-panel knownhost-panel"
            role="dialog"
            aria-label={t('knownHosts.title')}
            style={{ width: 'min(520px, calc(100vw - 32px))', minWidth: 0, maxWidth: '100%' }}
            onKeyDown={(e) => {
              // 覆盖层打开期间全局 Enter（图签动作位）不穿透。
              if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) e.stopPropagation()
            }}
          >
            <h2 className="overlay-title">{t('knownHosts.title')}</h2>
            {knownHostsError !== null ? (
              <>
                {/* 读取失败（损坏文件）：错误摘要 + 重试 + 重建记录文件恢复入口。 */}
                <div
                  className="overlay-error"
                  role="alert"
                  style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0, maxWidth: '100%' }}
                >
                  <span>{t('knownHosts.loadFailed', { reason: knownHostsError })}</span>
                  <button type="button" className="row-btn" onClick={() => void refreshKnownHosts()}>
                    {t('knownHosts.retry')}
                  </button>
                </div>
                <div className="overlay-actions">
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={() => setPendingKnownHostsReset(true)}
                  >
                    {t('knownHosts.resetAction')}
                  </button>
                </div>
              </>
            ) : knownHosts.length === 0 ? (
              <div className="cred-empty">{t('knownHosts.empty')}</div>
            ) : (
              <div className="knownhost-list">
                <div className="knownhost-row knownhost-header" aria-hidden="true">
                  <span>{t('knownHosts.colTarget')}</span>
                  <span>{t('knownHosts.colFingerprint')}</span>
                  <span />
                </div>
                {knownHosts.map((record) => (
                  <div
                    key={knownHostKey(record.host, record.port)}
                    className="knownhost-row"
                  >
                    <span className="knownhost-target" title={`${record.host}:${record.port}`}>
                      {record.host}:{record.port}
                    </span>
                    <span className="knownhost-fingerprint" title={record.fingerprint}>
                      {shortFingerprint(record.fingerprint)}
                    </span>
                    <button
                      type="button"
                      className="row-btn knownhost-clear"
                      aria-label={t('knownHosts.clearRow')}
                      onClick={() => requestFingerprintForget({ ...record })}
                    >
                      {t('knownHosts.clearRow')}
                    </button>
                  </div>
                ))}
              </div>
            )}
            {/* 清除/重建失败恢复状态（成功后随缓存刷新消失）。 */}
            {knownHostsActionError !== null && (
              <p className="overlay-error" role="alert">
                {knownHostsActionError}
              </p>
            )}
            <div className="overlay-actions">
              <button
                type="button"
                className="btn btn-primary"
                autoFocus
                onClick={() => setOverlay(null)}
              >
                {t('knownHosts.close')}
              </button>
            </div>
          </div>
        </OverlayBackdrop>
      )}
      {/* 指纹详情小面板（S5）：host:port、完整指纹（可复制）、共用说明；
       * [清除记录] 走 danger ConfirmDialog；背板/关闭按钮退出。 */}
      {fingerprintDetail !== null && (
        <OverlayBackdrop
          onCancel={() => {
            setFingerprintDetail(null)
            setKnownHostsActionError(null)
          }}
        >
          <div
            className="overlay-panel fingerprint-detail"
            role="dialog"
            aria-label={t('knownHosts.detailTitle')}
            style={{ width: 'min(440px, calc(100vw - 32px))', minWidth: 0, maxWidth: '100%' }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) e.stopPropagation()
            }}
          >
            <h2 className="overlay-title">{t('knownHosts.detailTitle')}</h2>
            <div className="hostkey-target">{`${fingerprintDetail.host}:${fingerprintDetail.port}`}</div>
            <div className="hostkey-fingerprint" title={fingerprintDetail.fingerprint}>
              {fingerprintDetail.fingerprint}
            </div>
            <p className="overlay-hint">{t('knownHosts.sharedNote')}</p>
            {knownHostsActionError !== null && (
              <p className="overlay-error" role="alert">
                {knownHostsActionError}
              </p>
            )}
            {/* E4：损坏文件导致清除失败时，详情现场直接提供重建恢复入口。 */}
            {knownHostsError !== null && (
              <>
                <p className="overlay-error" role="alert">
                  {t('knownHosts.loadFailed', { reason: knownHostsError })}
                </p>
                <div className="overlay-actions">
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={() => setPendingKnownHostsReset(true)}
                  >
                    {t('knownHosts.resetAction')}
                  </button>
                </div>
              </>
            )}
            <div className="overlay-actions">
              <button
                type="button"
                className="btn"
                onClick={() => copyFingerprint(fingerprintDetail.fingerprint)}
              >
                {fingerprintCopied ? t('knownHosts.copied') : t('knownHosts.copy')}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => requestFingerprintForget(fingerprintDetail)}
              >
                {t('knownHosts.clear')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                autoFocus
                onClick={() => {
                  setFingerprintDetail(null)
                  setKnownHostsActionError(null)
                }}
              >
                {t('knownHosts.close')}
              </button>
            </div>
          </div>
        </OverlayBackdrop>
      )}
      {overlay?.type === 'newCredential' && (
        <CredentialForm
          key="new"
          onSave={(input) => saveCredential(input)}
          onCancel={() => setOverlay({ type: 'credentials' })}
        />
      )}
      {overlay?.type === 'editCredential' && (
        <CredentialForm
          key={overlay.credential.id}
          credential={overlay.credential}
          usageCount={credentialUsage[overlay.credential.id] ?? 0}
          onSave={(input) => saveCredential(input)}
          onCancel={() => setOverlay({ type: 'credentials' })}
        />
      )}
      {/* 应用内设置覆盖层（F5 Task 5-1b）：单列参数表；关闭即卸载并丢弃
       * 草稿；打开期间 `overlay !== null` 守卫阻断全局快捷键。
       * 渲染在指纹确认/确认对话框之前：alertdialog 覆盖其上并优先处理
       * Esc 与焦点。 */}
      {overlay?.type === 'settings' && (
        <OverlayErrorBoundary
          resetKey="settings"
          onClose={() => {
            setOverlay(null)
            void refreshVaultStatus()
          }}
        >
          <Suspense fallback={null}>
            <SettingsDialog
              open
              initialFocusSection={overlay.initialFocusSection}
              onClose={() => {
                setOverlay(null)
                void refreshVaultStatus()
              }}
              onOpenQuickCommands={() => setOverlay({ type: 'quickCommands' })}
              onExportHosts={() => {
                setOverlay(null)
                handleExportHosts()
              }}
              onImportHosts={() => {
                setOverlay(null)
                handleImportHosts()
              }}
              onRevealBackup={() => {
                setOverlay(null)
                handleRevealImportBackup()
              }}
            />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      {overlay?.type === 'importPreview' && (
        <OverlayErrorBoundary
          resetKey={overlay.filePath}
          onClose={() => setOverlay(null)}
        >
          <Suspense fallback={null}>
            <ImportPreviewDialog
              open
              filePath={overlay.filePath}
              preview={overlay.preview}
              onClose={() => setOverlay(null)}
              onPreviewUpdated={(nextPreview) => {
                setOverlay((prev) =>
                  prev?.type === 'importPreview'
                    ? { ...prev, preview: nextPreview }
                    : prev,
                )
              }}
              onImported={() => {
                void refresh()
              }}
            />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      {/* 快捷命令管理（M2c Task 2）：文件头/设置页入口打开；列表、表单、
       * 删除确认与重排全部为应用内控件，无原生弹窗。 */}
      {overlay?.type === 'quickCommands' && (
        <OverlayErrorBoundary
          resetKey="quickCommands"
          onClose={() => setOverlay(null)}
        >
          <Suspense fallback={null}>
            <QuickCommandManager open onClose={() => setOverlay(null)} />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      {/* 命令面板（M2c Task 3）：搜索并发送到活动会话；变量解析、多行确认
       * 与发送契约在面板内完成。空态 CTA 切换到管理器覆盖层。发送成功后
       * 记录目标 pane，关闭后回焦该终端。 */}
      {paletteOpen && (
        <OverlayErrorBoundary
          resetKey="palette"
          onClose={() => setPaletteOpen(false)}
        >
          <Suspense fallback={null}>
            <QuickCommandPanel
              open
              onClose={() => setPaletteOpen(false)}
              onOpenManager={() => {
                // 产品决策（T3 复审裁定）：空态 CTA 不返回面板——关闭面板后
                // 打开管理器，管理器关闭时焦点回来源入口，与直接打开管理器
                // 一致；本设计暂不实现"返回面板"。
                setPaletteOpen(false)
                setOverlay({ type: 'quickCommands' })
              }}
              onSent={(target) => {
                paletteFocusPaneRef.current = target.paneId
                setPaletteOpen(false)
              }}
            />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      {/* 全局传输总览（F3 Task 2 / B1）：所有主机的活动/历史 + 逐项动作；
       * 条件挂载 + React.lazy 懒加载，关闭不影响页签/传输。
       * 渲染在指纹确认/确认对话框之前（F3 评审 M2）：同 z-index 下后渲染
       * 的异步指纹提示覆盖总览，且焦点归 alertdialog，不被总览抢回。 */}
      {overviewOpen && (
        <OverlayErrorBoundary
          resetKey="overview"
          onClose={() => setOverviewOpen(false)}
        >
          <Suspense fallback={null}>
            <TransferOverview
              open
              onClose={() => setOverviewOpen(false)}
              bookmarks={overviewBookmarks}
            />
          </Suspense>
        </OverlayErrorBoundary>
      )}
      {/* 更新提示与启动自动检查（Task 4）：仅在解锁后的主布局挂载；提示层
       * 位于总览/设置之上，主机指纹与确认对话框（alertdialog）仍在其上。 */}
      <UpdateAutoCheck />
      <UpdateDialog />
      {/* 主机指纹确认（Round 10/S3/S4）：
       * 首连：信任 → known_hosts 记录并继续连接；取消 → 中止且不写入。
       * 变更：勾选核实并确认 → CAS 更新记录后继续；取消并断开 → 中止且
       * 记录保持原值（失败备注由 beginOpen 的 catch 落位）。
       * 队列：只显示队首；解决后显示下一条；复选框按 promptToken 复位。 */}
      <HostKeyDialog
        open={hostkeyPrompt !== null}
        promptToken={hostkeyPrompt?.token}
        mode={hostkeyPrompt !== null && isChangedHostKeyPrompt(hostkeyPrompt) ? 'changed' : 'first'}
        host={hostkeyPrompt?.host ?? ''}
        port={hostkeyPrompt?.port ?? 22}
        fingerprint={hostkeyPrompt?.fingerprint ?? ''}
        storedFingerprint={hostkeyPrompt?.stored_fingerprint ?? null}
        onAccept={() => resolveHostkeyPrompt(true, hostkeyPrompt?.token)}
        onReject={() => resolveHostkeyPrompt(false, hostkeyPrompt?.token)}
      />
      <TwoFactorPromptDialog
        open={twoFactorPrompt !== null}
        payload={twoFactorPrompt}
        onSubmit={(responses, useSavedTotpIndex) =>
          resolveTwoFactorPrompt(
            responses,
            useSavedTotpIndex,
            twoFactorPrompt?.token,
            twoFactorPrompt?.challengeId,
          )
        }
        onCancel={() =>
          resolveTwoFactorPrompt(
            null,
            null,
            twoFactorPrompt?.token,
            twoFactorPrompt?.challengeId,
          )
        }
      />
      {/* 关闭其他/关闭右侧批量确认（2026-12-03 spec §2；裁定 U1–U3）：
       * 目标 >1 才确认；取消回焦右键页签，确认后先关非活动目标、后关活动
       * 目标，全部走 handleCloseTab 统一清理路径。 */}
      <ConfirmDialog
        open={batchClose !== null}
        title={t('tabs.batchCloseTitle')}
        message={t('tabs.batchCloseMessage', { count: batchClose?.targetIds.length ?? 0 })}
        confirmLabel={t('tabs.batchCloseConfirm')}
        onConfirm={() => {
          const target = batchClose
          setBatchClose(null)
          if (target !== null) closeBatchNow(target.anchorTabId, target.targetIds)
        }}
        onCancel={() => {
          const target = batchClose
          setBatchClose(null)
          if (target === null) return
          if (useWorkspace.getState().tabs.some((tab) => tab.id === target.anchorTabId)) {
            focusTabElement(target.anchorTabId)
          } else if (useWorkspace.getState().tabs.length === 0) {
            focusLedgerFilter()
          }
        }}
      />
      {/* 整理单主机凭证确认（H2b）：批量/单条共用；只加 owner 绑定，不复制
       * 或删除秘密，不改主机 credential_id；失败逐条汇总并保留共享。 */}
      <ConfirmDialog
        open={pendingConvert !== null}
        title={t('credentials.convertConfirmTitle')}
        message={t('credentials.convertConfirmMessage', {
          count: pendingConvert?.length ?? 0,
        })}
        confirmLabel={t('credentials.convertConfirmAction', {
          count: pendingConvert?.length ?? 0,
        })}
        onConfirm={() => {
          const target = pendingConvert
          setPendingConvert(null)
          if (target !== null && target.length > 0) void runConvertToHost(target)
        }}
        onCancel={() => setPendingConvert(null)}
      />
      {/* 遗留随主机凭证清理确认（H2b R3）：点击只打开确认；danger、正文含
       * 凭证名称与不可恢复说明、初始焦点取消；Esc/背板不执行；确认后才按
       * owner 调用 deleteOwnedCredentialForBookmark 并刷新。 */}
      <ConfirmDialog
        open={pendingOrphanCleanup !== null}
        title={t('credentials.orphanCleanupConfirmTitle')}
        message={
          pendingOrphanCleanup === null
            ? ''
            : t('credentials.orphanCleanupConfirmMessage', {
                name: pendingOrphanCleanup.name,
              })
        }
        danger
        confirmLabel={t('credentials.orphanCleanup')}
        onConfirm={() => {
          const target = pendingOrphanCleanup
          setPendingOrphanCleanup(null)
          if (target !== null) void cleanupOrphanOwned(target)
        }}
        onCancel={() => setPendingOrphanCleanup(null)}
      />
      {/* SEC-1 F-8：删除绑定缺失（marker-only）随主机凭证二次确认。 */}
      <ConfirmDialog
        open={pendingMissingDelete !== null}
        title={t('credentials.missingOwnedDeleteConfirmTitle')}
        message={
          pendingMissingDelete === null
            ? ''
            : t('credentials.missingOwnedDeleteConfirmMessage', {
                name: pendingMissingDelete.name,
                count: pendingMissingDelete.referencing_bookmark_ids.length,
              })
        }
        danger
        confirmLabel={t('credentials.missingOwnedDelete')}
        onConfirm={() => {
          const target = pendingMissingDelete
          setPendingMissingDelete(null)
          if (target !== null) void deleteMissingOwned(target)
        }}
        onCancel={() => setPendingMissingDelete(null)}
      />
      {/* SEC-1 F-8：清理惰性绑定/标记二次确认。 */}
      <ConfirmDialog
        open={pendingInertCleanup !== null}
        title={t('credentials.inertCleanupConfirmTitle')}
        message={
          pendingInertCleanup === null
            ? ''
            : t('credentials.inertCleanupConfirmMessage', {
                count: pendingInertCleanup.length,
              })
        }
        danger
        confirmLabel={t('credentials.inertCleanup')}
        onConfirm={() => {
          const target = pendingInertCleanup
          setPendingInertCleanup(null)
          if (target !== null) void cleanupInertBindings(target)
        }}
        onCancel={() => setPendingInertCleanup(null)}
      />
      {/* SEC-1 F-8：清理孤儿存活随主机绑定二次确认。 */}
      <ConfirmDialog
        open={pendingOrphanDiagCount !== null}
        title={t('credentials.orphanDiagCleanupConfirmTitle')}
        message={t('credentials.orphanDiagCleanupConfirmMessage', {
          count: pendingOrphanDiagCount ?? 0,
        })}
        danger
        confirmLabel={t('credentials.orphanDiagCleanup', {
          count: pendingOrphanDiagCount ?? 0,
        })}
        onConfirm={() => {
          setPendingOrphanDiagCount(null)
          void cleanupOrphanFromDiagnostics()
        }}
        onCancel={() => setPendingOrphanDiagCount(null)}
      />
      {/* 凭证删除确认（S2）：未引用=普通确认；被 N 台引用=danger 确认
       *（正文含 N 与后果、按钮"解除引用并删除"、初始焦点取消由
       * ConfirmDialog 提供）。执行后后端先清引用后删凭证，App 刷新两处。 */}
      <ConfirmDialog
        open={pendingCredential !== null}
        title={
          pendingCredentialUsage > 0
            ? t('credentials.deleteReferencedTitle')
            : t('confirm.deleteTitle')
        }
        message={
          pendingCredential === null
            ? ''
            : pendingCredentialUsage > 0
              ? t('credentials.confirmDeleteReferenced', {
                  count: pendingCredentialUsage,
                })
              : t('credentials.confirmDelete', {
                  name: pendingCredential.credential.name,
                })
        }
        danger={pendingCredentialUsage > 0}
        confirmLabel={
          pendingCredentialUsage > 0
            ? t('credentials.deleteAndUnreference')
            : t('confirm.confirmDelete')
        }
        onConfirm={() => {
          const target = pendingCredential?.credential ?? null
          setPendingCredential(null)
          if (target !== null) void removeCredential(target)
        }}
        onCancel={() => setPendingCredential(null)}
      />
      {/* 接通前预检（S2）：未配置/悬空凭证 → danger=false 确认（初始焦点
       * 取消）；[编辑主机] 打开该主机表单，不创建页签。 */}
      <ConfirmDialog
        open={pendingConnectBlock !== null}
        title={t('connect.precheckTitle')}
        message={
          pendingConnectBlock === null
            ? ''
            : t(
                pendingConnectBlock.reason === 'missingCredential'
                  ? 'connect.precheckMissing'
                  : pendingConnectBlock.reason === 'bindingUnconfirmed'
                    ? 'connect.precheckBindingUnconfirmed'
                    : pendingConnectBlock.reason === 'targetMismatch'
                      ? 'connect.precheckTargetMismatch'
                      : pendingConnectBlock.reason === 'bindingMissing'
                        ? 'connect.precheckBindingMissing'
                        : pendingConnectBlock.reason === 'ownerMismatch'
                          ? 'connect.precheckOwnerMismatch'
                          : 'connect.precheckDangling',
                { name: pendingConnectBlock.bookmark.name },
              )
        }
        danger={false}
        confirmLabel={t('connect.precheckEditHost')}
        onConfirm={() => {
          const target = pendingConnectBlock
          setPendingConnectBlock(null)
          if (target !== null) setOverlay({ type: 'editBookmark', bookmark: target.bookmark })
        }}
        onCancel={() => setPendingConnectBlock(null)}
      />
      {/* 台账多选批量接通确认（Track B B2.2 / I-4）：
       * - 混选：报告跳过 K 台，确认时按此刻最新 bookmarks/credentials 二次
       *   assertConnectable TOCTOU 复检后逐台打开页签；
       * - 多台全拦截：允许直接打开首台异常主机编辑表单。 */}
      <ConfirmDialog
        open={pendingBatchConnect !== null}
        title={
          pendingBatchConnect !== null && pendingBatchConnect.connectableCount > 0
            ? t('connect.batchConfirmTitle')
            : t('connect.precheckTitle')
        }
        message={
          pendingBatchConnect === null
            ? ''
            : pendingBatchConnect.connectableCount > 0
              ? t('connect.batchPartialMessage', {
                  total: pendingBatchConnect.totalCount,
                  blocked: pendingBatchConnect.blockedCount,
                  connectable: pendingBatchConnect.connectableCount,
                })
              : t('connect.batchAllBlockedMessage', {
                  total: pendingBatchConnect.totalCount,
                })
        }
        danger={false}
        confirmLabel={
          pendingBatchConnect !== null && pendingBatchConnect.connectableCount > 0
            ? t('connect.batchConfirmConnect', {
                count: pendingBatchConnect.connectableCount,
              })
            : t('connect.precheckEditHost')
        }
        onConfirm={() => {
          const snapshot = pendingBatchConnect
          setPendingBatchConnect(null)
          if (snapshot === null) return
          if (snapshot.connectableCount > 0) {
            // I-4 TOCTOU 二次复检：确认框等待期间若主机被删或凭证/绑定变更，
            // 仅接通此刻仍可接通的主机。
            for (const id of snapshot.targetIds) {
              const current = bookmarks.find((b) => b.id === id)
              if (current === undefined) continue
              if (assertConnectable(current, credentials).ok) {
                openBookmarkTab(current, credentials)
              }
            }
            return
          }
          if (snapshot.firstBlockedId !== null) {
            const firstBlocked = bookmarks.find((b) => b.id === snapshot.firstBlockedId)
            if (firstBlocked !== undefined) {
              setOverlay({ type: 'editBookmark', bookmark: firstBlocked })
            }
          }
        }}
        onCancel={() => setPendingBatchConnect(null)}
      />
      {/* 清除单条指纹记录确认（S5）：danger、初始焦点取消；正文说明下次
       * 接通将重新按首次连接确认。活动会话指纹不受影响（会话值来自 pane）。 */}
      <ConfirmDialog
        open={pendingFingerprintForget !== null}
        title={t('knownHosts.clearConfirmTitle')}
        message={
          pendingFingerprintForget === null
            ? ''
            : t('knownHosts.clearConfirmMessage', {
                target: `${pendingFingerprintForget.host}:${pendingFingerprintForget.port}`,
              })
        }
        danger
        confirmLabel={t('knownHosts.clearConfirmAction')}
        onConfirm={() => {
          const target = pendingFingerprintForget
          setPendingFingerprintForget(null)
          if (target !== null) void performFingerprintForget(target)
        }}
        onCancel={() => setPendingFingerprintForget(null)}
      />
      {/* 重建记录文件（损坏文件恢复入口，S5）：danger、初始焦点取消；
       * 成功后缓存为空，错误摘要消失。 */}
      <ConfirmDialog
        open={pendingKnownHostsReset}
        title={t('knownHosts.resetConfirmTitle')}
        message={t('knownHosts.resetConfirmMessage')}
        danger
        confirmLabel={t('knownHosts.resetConfirmAction')}
        onConfirm={() => {
          setPendingKnownHostsReset(false)
          void performKnownHostsReset()
        }}
        onCancel={() => setPendingKnownHostsReset(false)}
      />
    </div>
    {appLocked && <AppLockOverlay variant="main" />}
    </>
  )
}

/** 新建/编辑分组表单（名称 + 上级分组；轻量内联覆盖层）。
 * Round 4-5：上级分组下拉真实生效——初始值来自入口上下文（组内右键传入
 * 的 parentId），提交时随 onSave 上行（此前下拉为死控件，归属只由入口
 * 隐式决定）。
 * Round 4 分组编辑：`group` 提供时进入编辑模式——预填组名与上级分组，
 * 提交走同 id upsert（App 层 groups_upsert 既有语义，无后端改动）。 */
function GroupForm(props: {
  groups: Group[]
  /** 初始上级分组（新建入口上下文：根层入口为 null）。 */
  initialParentId?: string | null
  /** 编辑模式：提供时预填（name/parent_id），提交按同 id 更新。 */
  group?: Group | null
  onSave: (name: string, parentId: string | null) => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const editing = props.group !== undefined && props.group !== null
  const [name, setName] = useState(props.group?.name ?? '')
  const [parentId, setParentId] = useState(
    props.group !== undefined && props.group !== null ? (props.group.parent_id ?? '') : (props.initialParentId ?? ''),
  )
  const [error, setError] = useState<string | null>(null)
  const title = editing ? t('group.editTitle') : t('group.newTitle')

  return (
    <OverlayBackdrop onCancel={props.onCancel}>
      <form
        className="overlay-panel"
        role="form"
        aria-label={title}
        style={{ width: 'min(360px, calc(100vw - 32px))', minWidth: 0, maxWidth: '100%' }}
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim().length === 0) {
            setError(t('group.nameRequired'))
            return
          }
          props.onSave(name.trim(), parentId === '' ? null : parentId)
        }}
      >
        <h2 className="overlay-title">{title}</h2>
        <div className="field">
          <label className="field-label" htmlFor="group-name">
            {t('group.name')}
          </label>
          <input id="group-name" className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          {error !== null && <span className="field-error">{error}</span>}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="group-parent">
            {t('group.parent')}
          </label>
          <select id="group-parent" className="input" value={parentId} onChange={(e) => setParentId(e.target.value)}>
            <option value="">{t('group.parentNone')}</option>
            {props.groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </div>
        <div className="overlay-actions">
          <button type="button" className="btn" onClick={props.onCancel}>
            {t('group.cancel')}
          </button>
          <button type="submit" className="btn btn-primary">
            {t('group.save')}
          </button>
        </div>
      </form>
    </OverlayBackdrop>
  )
}

export default App
