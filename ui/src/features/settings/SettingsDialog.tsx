//! 应用内设置覆盖层（F5 Task 5-1b；设计方向变体 A：单列参数表）。
//!
//! 结构：标题行 56px（左“设置”h2 + 右 44px 关闭）→ 内容滚动区（role=region，
//! 可聚焦，键盘翻页）→ 外观 → 终端 → 传输 → 窗口 → 下载 → 历史 → 安全 → 关于。面板固定
//! 尺寸 `min(640px, calc(100vw - 48px))` × `min(640px, calc(100vh - 96px))`，
//! 0 圆角、1px 线、44px 控件；不参与主布局，不改变文件栏/终端尺寸。
//!
//! 行为边界：
//! - 外观/终端即时生效：只调用 `useTheme`/`useTerminalSettingsStore`，
//!   终端热更新由 5-1a 的 TerminalView 承担（不重建终端）；
//! - 传输：并发步进 1–5，点击即调用 `transfer_set_concurrency`；带宽行以
//!   文本输入 + “应用”按钮调用 `transfer_set_bandwidth`（0 或 64–1048576
//!   KB/s）；完成校验为“关/开”二选一，点击即调用 `transfer_set_sha256`。
//!   三者成功后才写 store，失败保持旧值并在行内报错（详情入 title）；
//!   请求期间 aria-disabled 防重复，边界同样 aria-disabled 且保留焦点；
//! - 下载：空输入 = 系统下载目录（store 保持 null，不写入解析路径）；非空只
//!   做前端绝对路径形态检查，再调用 `local_check_writable_dir` 探测存在/目录/
//!   可写；错误码由前端映射为 i18n 文案，失败不写 store、输入保留；
//! - 历史：复用 `useTransferHistoryStore`、`parseRetentionInput` 与
//!   `transfer.retention*` 文案，不新建范围/键；保存后 store 立即裁剪；
//! - 关闭：关闭按钮/Esc/背板（mousedown+mouseup 双确认）三条路径都先归还
//!   入口焦点；关闭丢弃草稿，不弹确认；中文输入法组合期间 Esc 不关闭。
//!
//! 明确不显示：同步、更新、语言、快捷键等未实现项。

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { Minus, Plus, X } from 'lucide-react'
import brandMark from '../../assets/brand-mark.svg'
import OverlayBackdrop from '../../components/OverlayBackdrop'
import ConfirmDialog from '../../components/ConfirmDialog'
import { useAlertDialogFocusTrap } from '../../components/useAlertDialogFocusTrap'
import { isUpdatePromptOpen } from '../../components/updatePromptGuard'
import { useModalFocusTrap } from '../../components/useModalFocusTrap'
import { useTheme } from '../../theme/theme-utils'
import {
  changeMasterPassphrase,
  deleteVaultBackup,
  fetchVaultStatus,
  listVaultBackups,
  parseVaultError,
  removeMasterPassphrase,
  setMasterPassphrase,
  vaultErrorMessageKey,
  type VaultBackupInfo,
  type VaultKeySource,
} from '../vault/vault'
import {
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  useTerminalSettingsStore,
} from './terminalSettings'
import {
  resolveSystemDownloadDir,
  useDownloadSettingsStore,
} from './downloadSettings'
import {
  TRANSFER_CONCURRENCY_MAX,
  TRANSFER_CONCURRENCY_MIN,
  applyTransferBandwidth,
  applyTransferConcurrency,
  applyTransferSha256,
  isTransferBandwidth,
  useTransferSettingsStore,
} from './transferSettings'
import {
  RETENTION_COUNT_MAX,
  RETENTION_COUNT_MIN,
  RETENTION_DAYS_MAX,
  RETENTION_DAYS_MIN,
  parseRetentionInput,
} from '../sftp/retentionSettings'
import {
  DEFAULT_TRANSFER_HISTORY_SETTINGS,
  useTransferHistoryStore,
} from '../sftp/transferHistory'
import { detectPathPlatform, isAbsoluteDirectoryPath } from './pathCheck'
import {
  useWindowCloseSettings,
  type WindowCloseMode,
} from '../window/closeSettings'
import { useCursorHighlightSettings } from '../cursor/cursorHighlightSettings'
import { useUpdateStore } from '../update/updateStore'
import { useUpdateSettings } from '../update/updateSettings'
import type { UpdateErrorCode } from '../update/updateClient'
import AppLockSettingsSection from '../appLock/AppLockSettingsSection'
import TerminalEnhanceSection from './TerminalEnhanceSection'
import CommandHistorySection from './CommandHistorySection'
import DataStorageSection from './DataStorageSection'
import SyncAndBackupSection from './SyncAndBackupSection'
import {
  dataStoreErrorMessageKey,
  isBlockedLoadState,
  isMainWindowDataConsolidationAllowed,
} from '../dataConsolidation/api'
import { useDataConsolidationStore } from '../dataConsolidation/settingsStore'

export interface SettingsDialogProps {
  /** 是否打开；关闭即卸载并丢弃草稿。 */
  open: boolean
  /** 关闭请求（关闭按钮/Esc/背板）。 */
  onClose: () => void
  /** 打开快捷命令管理覆盖层（M2c Task 2）；缺省不渲染该分区入口。 */
  onOpenQuickCommands?: () => void
  /** 导出主机（M2c B2-B2）；缺省不渲染该动作。 */
  onExportHosts?: () => void
  /** 导入主机（M2c B2-B2）；缺省不渲染该动作。 */
  onImportHosts?: () => void
  /** 定位导入备份（M2c B2-B2，凭证库未解锁同样可用）；缺省不渲染该动作。 */
  onRevealBackup?: () => void
  /** 可选初始聚焦分区（如从凭证库 DPAPI 警示跳转至安全分区）。 */
  initialFocusSection?: 'security'
}

/** 「关闭主窗口时」三选项（F3）：顺序=每次询问 → 最小化到系统托盘 → 直接
 * 退出（与存档值 ask/tray/exit 一一对应）。 */
const WINDOW_CLOSE_OPTIONS: readonly { value: WindowCloseMode; labelKey: string }[] = [
  { value: 'ask', labelKey: 'settings.windowCloseAsk' },
  { value: 'tray', labelKey: 'settings.windowCloseTray' },
  { value: 'exit', labelKey: 'settings.windowCloseExit' },
]

/** 设置覆盖层：关闭即卸载，避免草稿/异步状态跨会话残留。 */
export default function SettingsDialog({
  open,
  onClose,
  onOpenQuickCommands,
  onExportHosts,
  onImportHosts,
  onRevealBackup,
  initialFocusSection,
}: SettingsDialogProps) {
  if (!open) return null
  return (
    <SettingsDialogPanel
      onClose={onClose}
      onOpenQuickCommands={onOpenQuickCommands}
      onExportHosts={onExportHosts}
      onImportHosts={onImportHosts}
      onRevealBackup={onRevealBackup}
      initialFocusSection={initialFocusSection}
    />
  )
}

interface SettingsSectionProps {
  id: string
  title: string
  effect: string
  effectClassName?: string
  children: ReactNode
}

/** 分区外壳：标题 + 生效说明 + 参数行。 */
function SettingsSection({
  id,
  title,
  effect,
  effectClassName,
  children,
}: SettingsSectionProps) {
  const titleId = `settings-section-${id}-title`
  return (
    <section
      className="settings-section"
      data-testid={`settings-section-${id}`}
      aria-labelledby={titleId}
    >
      <div className="settings-section-head">
        <h3 className="settings-section-title" id={titleId}>
          {title}
        </h3>
        <span
          className={`settings-section-effect${effectClassName === undefined ? '' : ` ${effectClassName}`}`}
          aria-live="polite"
        >
          {effect}
        </span>
      </div>
      {children}
    </section>
  )
}

/** 更新错误码 → 固定文案 key（不渲染后端 message）。 */
function updateErrorMessageKey(code: UpdateErrorCode): string {
  switch (code) {
    case 'network':
      return 'update.errorNetwork'
    case 'signature':
      return 'update.errorSignature'
    case 'http':
      return 'update.errorHttp'
    case 'io':
      return 'update.errorIo'
    default:
      return 'update.errorUnknown'
  }
}

/** 后端探测错误 → 稳定码 → i18n key；未知错误按探测失败处理。 */
function downloadProbeErrorKey(raw: string): string {
  const code = raw.trim()
  if (code === 'invalid-path') return 'settings.downloadErrorInvalidPath'
  if (code === 'not-found') return 'settings.downloadErrorNotFound'
  if (code === 'not-directory') return 'settings.downloadErrorNotDirectory'
  if (code === 'not-writable') return 'settings.downloadErrorNotWritable'
  if (code === 'access-denied') return 'settings.downloadErrorAccessDenied'
  if (code === 'timeout') return 'settings.downloadErrorTimeout'
  return 'settings.downloadErrorProbeFailed'
}

/** 命令错误规整为文本（AppError 序列化字符串 / Error / 其余）。 */
function errorText(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 解析带宽输入：仅接受十进制整数文本，且必须为 0 或 64–1048576 KB/s。
 * 小数、负号、空串、指数形式与非数字一律返回 null（由调用方报错，
 * 不调用后端）。
 */
function parseBandwidthInput(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value)) return null
  return isTransferBandwidth(value) ? value : null
}

function SettingsDialogPanel({
  onClose,
  onOpenQuickCommands,
  onExportHosts,
  onImportHosts,
  onRevealBackup,
  initialFocusSection,
}: {
  onClose: () => void
  onOpenQuickCommands?: () => void
  onExportHosts?: () => void
  onImportHosts?: () => void
  onRevealBackup?: () => void
  initialFocusSection?: 'security'
}) {
  const { t } = useTranslation()
  const { theme, setTheme } = useTheme()
  const idSeed = useId()
  const titleId = `${idSeed}-title`
  const updateAutoCheckId = `${idSeed}-update-auto-check`
  // 更新提示（Task 4）：提示层打开期间设置页让出焦点陷阱与 Esc，避免与
  // 顶层更新对话框争抢焦点/同时关闭。
  const updatePromptOpen = useUpdateStore((state) => state.promptOpen)
  const updatePhase = useUpdateStore((state) => state.phase)
  const updateInfo = useUpdateStore((state) => state.info)
  const updateError = useUpdateStore((state) => state.error)
  const updateLastCheckedAt = useUpdateStore((state) => state.lastCheckedAt)
  const updateLastResult = useUpdateStore((state) => state.lastResult)
  const autoCheck = useUpdateSettings((state) => state.autoCheck)
  const skippedVersion = useUpdateSettings((state) => state.skippedVersion)
  const setAutoCheck = useUpdateSettings((state) => state.setAutoCheck)
  const clearSkippedVersion = useUpdateSettings(
    (state) => state.clearSkippedVersion,
  )
  const panelRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const darkRadioRef = useRef<HTMLInputElement>(null)
  const lightRadioRef = useRef<HTMLInputElement>(null)
  const aliveRef = useRef(true)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  })

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  // 初始焦点：当前选中的主题单选（用户最先需要确认的即时生效项），不再
  // 默认落右上关闭按钮。稳定 ref 只更新目标、不移动焦点——切换主题不重跑
  // 焦点陷阱，也不改变关闭后的入口归位。
  const initialFocusRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    initialFocusRef.current =
      theme === 'dark' ? darkRadioRef.current : lightRadioRef.current
  }, [theme])

  useModalFocusTrap({
    open: !updatePromptOpen,
    panelRef,
    initialFocusRef,
  })

  // Esc 关闭：中文输入法组合中（isComposing）不关闭；alertdialog 打开时
  // 让出（由上层对话框处理 Esc 与焦点）；更新提示层打开时让出（Esc 归
  // 更新对话框的“稍后”）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (event.isComposing) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      if (updatePromptOpen) return
      event.preventDefault()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [updatePromptOpen])

  /** 面板 keydown：Enter/Ctrl/Meta/Alt 不冒泡到全局快捷键；Tab/Esc 保留。 */
  const onPanelKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
      event.stopPropagation()
    }
  }

  // —— 外观 ——

  const themeGroupLabelId = `${idSeed}-theme-label`
  const themeRadioName = `${idSeed}-theme`

  const onThemeKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'ArrowDown'
    ) {
      return
    }
    event.preventDefault()
    // 两选项循环：任意方向键从当前项切到另一项并即时生效。
    const next = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    const target = next === 'dark' ? darkRadioRef : lightRadioRef
    target.current?.focus()
  }

  // —— 外观：晃动鼠标高亮指针（F4） ——
  // 开关即时生效：写共享 store（CursorBeacon 订阅即时挂载/移除监听），
  // 变更即保存（cursorHighlightSettings 落盘）。

  const cursorHighlight = useCursorHighlightSettings(
    (state) => state.enabled,
  )
  const setCursorHighlight = useCursorHighlightSettings(
    (state) => state.setEnabled,
  )
  const cursorHighlightLabelId = `${idSeed}-cursor-highlight-label`
  const cursorHighlightRadioName = `${idSeed}-cursor-highlight`
  const cursorHighlightOnRef = useRef<HTMLInputElement>(null)
  const cursorHighlightOffRef = useRef<HTMLInputElement>(null)

  /** 高亮开关二选一：任意方向键切到另一项，焦点随之移动。 */
  const onCursorHighlightKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'ArrowDown'
    ) {
      return
    }
    event.preventDefault()
    const next = !cursorHighlight
    setCursorHighlight(next)
    const target = next ? cursorHighlightOnRef : cursorHighlightOffRef
    target.current?.focus()
  }

  // —— 终端 ——

  const terminalSettings = useTerminalSettingsStore((state) => state.settings)
  const setFontSize = useTerminalSettingsStore((state) => state.setFontSize)
  const setCursorBlink = useTerminalSettingsStore(
    (state) => state.setCursorBlink,
  )
  const fontLabelId = `${idSeed}-font-label`
  const blinkLabelId = `${idSeed}-blink-label`
  const blinkRadioName = `${idSeed}-blink`
  const blinkOnRef = useRef<HTMLInputElement>(null)
  const blinkOffRef = useRef<HTMLInputElement>(null)
  const decreaseDisabled =
    terminalSettings.fontSize <= TERMINAL_FONT_SIZE_MIN
  const increaseDisabled =
    terminalSettings.fontSize >= TERMINAL_FONT_SIZE_MAX

  /** 光标闪烁二选一：任意方向键切到另一项，焦点随之移动。 */
  const onBlinkKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'ArrowDown'
    ) {
      return
    }
    event.preventDefault()
    const next = !terminalSettings.cursorBlink
    setCursorBlink(next)
    const target = next ? blinkOnRef : blinkOffRef
    target.current?.focus()
  }

  // —— 窗口（F3：关闭主窗口时） ——

  const closeMode = useWindowCloseSettings((state) => state.mode)
  const setCloseMode = useWindowCloseSettings((state) => state.setMode)
  const closeLabelId = `${idSeed}-window-close-label`
  const closeRadioName = `${idSeed}-window-close`
  const closeRadioRefs = useRef<(HTMLInputElement | null)[]>([])

  /** 三选项方向键：左右/上下在 ask→tray→exit 顺序中循环，焦点随选中移动。 */
  const onCloseModeKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'ArrowDown'
    ) {
      return
    }
    event.preventDefault()
    const index = WINDOW_CLOSE_OPTIONS.findIndex(
      (option) => option.value === closeMode,
    )
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1
    const nextIndex =
      (index + step + WINDOW_CLOSE_OPTIONS.length) % WINDOW_CLOSE_OPTIONS.length
    setCloseMode(WINDOW_CLOSE_OPTIONS[nextIndex].value)
    closeRadioRefs.current[nextIndex]?.focus()
  }

  // —— 传输 ——

  const transferConcurrency = useTransferSettingsStore(
    (state) => state.settings.concurrency,
  )
  const [transferBusy, setTransferBusy] = useState(false)
  const transferBusyRef = useRef(false)
  const [transferError, setTransferError] = useState<string | null>(null)
  const [transferErrorDetail, setTransferErrorDetail] = useState<string | null>(
    null,
  )
  const transferLabelId = `${idSeed}-transfer-label`
  const transferHintId = `${idSeed}-transfer-hint`
  const transferErrorId = `${idSeed}-transfer-error`
  const transferDecreaseDisabled =
    transferBusy || transferConcurrency <= TRANSFER_CONCURRENCY_MIN
  const transferIncreaseDisabled =
    transferBusy || transferConcurrency >= TRANSFER_CONCURRENCY_MAX

  /**
   * 步进并发并立即应用：成功才写 store（含面板已关闭的情况，避免下次启动
   * 把旧值重新推给后端）；失败保持旧值并显示行内错误。请求期间用同步 ref
   * 挡住重复点击（同一事件循环内状态尚未提交时也有效）。
   */
  const changeTransferConcurrency = (next: number): void => {
    if (transferBusyRef.current) return
    if (next < TRANSFER_CONCURRENCY_MIN || next > TRANSFER_CONCURRENCY_MAX) {
      return
    }
    if (next === transferConcurrency) return
    transferBusyRef.current = true
    setTransferBusy(true)
    setTransferError(null)
    setTransferErrorDetail(null)
    void applyTransferConcurrency(next).then(
      () => {
        transferBusyRef.current = false
        useTransferSettingsStore.getState().setConcurrency(next)
        if (!aliveRef.current) return
        setTransferBusy(false)
      },
      (error: unknown) => {
        transferBusyRef.current = false
        if (!aliveRef.current) return
        setTransferBusy(false)
        setTransferError(t('settings.transferConcurrencyError'))
        setTransferErrorDetail(errorText(error))
      },
    )
  }

  // —— 带宽限制（全局共享额度） ——

  const transferBandwidth = useTransferSettingsStore(
    (state) => state.settings.bandwidthKBps,
  )
  const [bandwidthDraft, setBandwidthDraft] = useState(
    String(transferBandwidth),
  )
  const [bandwidthBusy, setBandwidthBusy] = useState(false)
  const bandwidthBusyRef = useRef(false)
  const [bandwidthError, setBandwidthError] = useState<string | null>(null)
  const [bandwidthErrorDetail, setBandwidthErrorDetail] = useState<
    string | null
  >(null)
  const [bandwidthApplied, setBandwidthApplied] = useState(false)
  const bandwidthInputRef = useRef<HTMLInputElement>(null)
  // 最新草稿：成功回调只在草稿仍等于本次提交值时回写，避免覆盖请求期间
  // 键入的新输入（输入同时只读，双重防护）。
  const bandwidthDraftRef = useRef(bandwidthDraft)
  const bandwidthLabelId = `${idSeed}-bandwidth-label`
  const bandwidthHintId = `${idSeed}-bandwidth-hint`
  const bandwidthInputId = `${idSeed}-bandwidth-input`
  const bandwidthErrorId = `${idSeed}-bandwidth-error`
  const bandwidthDirty = bandwidthDraft.trim() !== String(transferBandwidth)
  // 当前输入与已应用值一致且无错误时禁用“应用”（无需重复下发）。
  const bandwidthApplyDisabled = !bandwidthDirty && bandwidthError === null

  const handleBandwidthChange = (value: string): void => {
    bandwidthDraftRef.current = value
    setBandwidthDraft(value)
    setBandwidthApplied(false)
    setBandwidthError(null)
    setBandwidthErrorDetail(null)
  }

  /**
   * 校验并应用带宽：非法输入不发 invoke、不写 store，仅行内报错；合法输入
   * 调用后端，成功写 store 并显示“已应用”，失败保持旧值并显示错误详情。
   * 请求期间用同步 ref 挡住重复点击（aria-disabled 保留焦点）。
   */
  const applyBandwidth = (): void => {
    if (bandwidthBusyRef.current) return
    if (bandwidthApplyDisabled) return
    const kbps = parseBandwidthInput(bandwidthDraft)
    if (kbps === null) {
      setBandwidthApplied(false)
      setBandwidthError(t('settings.transferBandwidthInvalid'))
      setBandwidthErrorDetail(null)
      bandwidthInputRef.current?.focus()
      return
    }
    if (kbps === transferBandwidth && bandwidthError === null) return
    bandwidthBusyRef.current = true
    setBandwidthBusy(true)
    setBandwidthError(null)
    setBandwidthErrorDetail(null)
    setBandwidthApplied(false)
    void applyTransferBandwidth(kbps).then(
      () => {
        bandwidthBusyRef.current = false
        useTransferSettingsStore.getState().setBandwidthKBps(kbps)
        if (!aliveRef.current) return
        setBandwidthBusy(false)
        // 请求期间草稿可能已被新输入替换：只在仍等于提交值时回写草稿并
        // 显示“已应用”，避免成功回调覆盖用户新输入。
        if (bandwidthDraftRef.current.trim() === String(kbps)) {
          setBandwidthDraft(String(kbps))
          setBandwidthApplied(true)
        }
        // 按钮保持 aria-disabled 可聚焦：不回移焦点，避免设置内容滚动。
      },
      (error: unknown) => {
        bandwidthBusyRef.current = false
        if (!aliveRef.current) return
        setBandwidthBusy(false)
        setBandwidthError(t('settings.transferBandwidthError'))
        setBandwidthErrorDetail(errorText(error))
      },
    )
  }

  // —— 完成校验（完成后比较源/目标 SHA256） ——

  const verifySha256 = useTransferSettingsStore(
    (state) => state.settings.verifySha256,
  )
  const [verifyBusy, setVerifyBusy] = useState(false)
  const verifyBusyRef = useRef(false)
  const [verifyError, setVerifyError] = useState<string | null>(null)
  const [verifyErrorDetail, setVerifyErrorDetail] = useState<string | null>(
    null,
  )
  const verifyOnRef = useRef<HTMLInputElement>(null)
  const verifyOffRef = useRef<HTMLInputElement>(null)
  const verifyLabelId = `${idSeed}-verify-label`
  const verifyHintId = `${idSeed}-verify-hint`
  const verifyErrorId = `${idSeed}-verify-error`
  const verifyRadioName = `${idSeed}-verify`

  /** 焦点落回当前已生效（tabIndex=0）的完成校验单选。 */
  const focusSelectedVerify = (): void => {
    const selected = useTransferSettingsStore.getState().settings.verifySha256
    const target = selected ? verifyOnRef : verifyOffRef
    target.current?.focus()
  }

  /**
   * 切换完成校验并立即应用：成功才写 store；失败保持旧值并显示行内错误。
   * 请求期间用同步 ref 挡住重复点击（aria-disabled 保留焦点）。成功把焦点
   * 落到新选中项；失败把焦点送回当前已选中项，绝不留在未选中（tabIndex=-1）
   * 的单选或 body。
   */
  const changeVerifySha256 = (next: boolean): void => {
    if (verifyBusyRef.current) return
    if (next === verifySha256) return
    verifyBusyRef.current = true
    setVerifyBusy(true)
    setVerifyError(null)
    setVerifyErrorDetail(null)
    const targetRef = next ? verifyOnRef : verifyOffRef
    void applyTransferSha256(next).then(
      () => {
        verifyBusyRef.current = false
        useTransferSettingsStore.getState().setVerifySha256(next)
        if (!aliveRef.current) return
        setVerifyBusy(false)
        targetRef.current?.focus()
      },
      (error: unknown) => {
        verifyBusyRef.current = false
        if (!aliveRef.current) return
        setVerifyBusy(false)
        setVerifyError(t('settings.transferVerifyError'))
        setVerifyErrorDetail(errorText(error))
        focusSelectedVerify()
      },
    )
  }

  const onVerifyKeyDown = (event: ReactKeyboardEvent): void => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'ArrowDown'
    ) {
      return
    }
    event.preventDefault()
    if (verifyBusyRef.current) return
    // 焦点由请求结果决定：成功落到新选中项，失败回已选中项。
    changeVerifySha256(!verifySha256)
  }

  // —— 下载 ——

  const downloadDir = useDownloadSettingsStore((state) => state.settings.downloadDir)
  const [dirDraft, setDirDraft] = useState(downloadDir ?? '')
  const dirDraftRef = useRef(dirDraft)
  const [systemDir, setSystemDir] = useState<
    { status: 'loading' } | { status: 'resolved'; path: string } | { status: 'unresolved' }
  >({ status: 'loading' })
  const [savedProbeError, setSavedProbeError] = useState<string | null>(null)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const [downloadErrorDetail, setDownloadErrorDetail] = useState<string | null>(
    null,
  )
  const [downloadSaving, setDownloadSaving] = useState(false)
  const [downloadSaved, setDownloadSaved] = useState(false)
  const downloadInputRef = useRef<HTMLInputElement>(null)
  const downloadLabelId = `${idSeed}-download-label`
  const downloadHintId = `${idSeed}-download-hint`
  const downloadInputId = `${idSeed}-download-input`
  const downloadErrorId = `${idSeed}-download-error`

  // 系统下载目录只展示、不写入 store（系统目录变化后仍应跟随）。
  useEffect(() => {
    if (downloadDir !== null) return
    let active = true
    void resolveSystemDownloadDir().then((path) => {
      if (!active) return
      setSystemDir(
        path === null
          ? { status: 'unresolved' }
          : { status: 'resolved', path },
      )
    })
    return () => {
      active = false
    }
  }, [downloadDir])

  // 打开时对已保存的自定义目录做一次探测；失败只提示，不清空/不回退。
  // 异步结果只回填与发起时相同的已保存路径（期间保存了新值时丢弃）。
  useEffect(() => {
    if (downloadDir === null) return
    let active = true
    const target = downloadDir
    void invoke('local_check_writable_dir', { path: target }).then(
      () => {
        if (!active) return
        if (useDownloadSettingsStore.getState().settings.downloadDir !== target) {
          return
        }
        setSavedProbeError(null)
      },
      (error: unknown) => {
        if (!active) return
        if (useDownloadSettingsStore.getState().settings.downloadDir !== target) {
          return
        }
        setSavedProbeError(t(downloadProbeErrorKey(errorText(error))))
      },
    )
    return () => {
      active = false
    }
  }, [downloadDir, t])

  const normalizedDraft = dirDraft.trim()
  // 探测结果只对当前已保存的自定义目录有效（系统默认时不沿用旧警告）。
  const savedProbeFailure = downloadDir === null ? null : savedProbeError
  const downloadDirty = normalizedDraft !== (downloadDir ?? '')
  const downloadSaveDisabled = !downloadDirty && savedProbeFailure === null
  const downloadResetDisabled = normalizedDraft === ''

  // 分区说明只区分“未保存/保存后生效”；“已保存”只出现在动作行，
  // 避免两处同时显示。
  const downloadEffect = downloadDirty
    ? { text: t('settings.effectUnsaved'), className: 'settings-effect-unsaved' }
    : { text: t('settings.effectAfterSave'), className: undefined }

  let downloadStatus: ReactNode
  let downloadStatusWarn = false
  if (downloadDir === null) {
    if (systemDir.status === 'resolved') {
      downloadStatus = (
        <>
          {t('settings.downloadCurrentPrefix')}
          {t('settings.downloadSystemDir')}
          <span className="settings-status-path">
            {t('settings.downloadSystemDirPath', { path: systemDir.path })}
          </span>
        </>
      )
    } else if (systemDir.status === 'unresolved') {
      downloadStatus = (
        <>
          {t('settings.downloadCurrentPrefix')}
          {t('settings.downloadSystemUnresolved')}
        </>
      )
      downloadStatusWarn = true
    } else {
      downloadStatus = (
        <>
          {t('settings.downloadCurrentPrefix')}
          {t('settings.downloadSystemDir')}
        </>
      )
    }
  } else if (savedProbeFailure !== null) {
    downloadStatus = t('settings.downloadCurrentUnavailable', {
      reason: savedProbeFailure,
    })
    downloadStatusWarn = true
  } else {
    downloadStatus = (
      <>
        {t('settings.downloadCurrentPrefix')}
        <span className="settings-status-path">{downloadDir}</span>
      </>
    )
  }

  const handleDirChange = (value: string): void => {
    dirDraftRef.current = value
    setDirDraft(value)
    setDownloadError(null)
    setDownloadErrorDetail(null)
    setDownloadSaved(false)
  }

  const resetDownloadDraft = (): void => {
    if (downloadResetDisabled || downloadSaving) return
    dirDraftRef.current = ''
    setDirDraft('')
    setDownloadError(null)
    setDownloadErrorDetail(null)
    setDownloadSaved(false)
  }

  const showDownloadError = (message: string, detail: string | null): void => {
    setDownloadError(message)
    setDownloadErrorDetail(detail)
    setDownloadSaved(false)
    downloadInputRef.current?.focus()
  }

  const submitDownload = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (downloadSaving) return
    // 无改动（或已保存目录探测失败恢复后仍无改动）时按钮为 aria-disabled：
    // 保持可聚焦，但不重复保存。
    if (downloadSaveDisabled) return
    const trimmed = dirDraft.trim()
    if (trimmed === '') {
      if (downloadDir === null) return
      useDownloadSettingsStore.getState().setDownloadDir(null)
      dirDraftRef.current = ''
      setDirDraft('')
      setDownloadError(null)
      setDownloadErrorDetail(null)
      setSavedProbeError(null)
      setDownloadSaved(true)
      return
    }
    const platform = detectPathPlatform(navigator.userAgent)
    if (!isAbsoluteDirectoryPath(trimmed, platform)) {
      showDownloadError(
        t(
          platform === 'windows'
            ? 'settings.downloadPathInvalidWindows'
            : 'settings.downloadPathInvalidPosix',
        ),
        trimmed,
      )
      return
    }
    setDownloadSaving(true)
    setDownloadError(null)
    setDownloadErrorDetail(null)
    setDownloadSaved(false)
    void invoke('local_check_writable_dir', { path: trimmed }).then(
      () => {
        if (!aliveRef.current) return
        setDownloadSaving(false)
        if (dirDraftRef.current.trim() !== trimmed) return
        useDownloadSettingsStore.getState().setDownloadDir(trimmed)
        dirDraftRef.current = trimmed
        setDirDraft(trimmed)
        setDownloadSaved(true)
        setSavedProbeError(null)
        // 按钮保持 aria-disabled 可聚焦：不回移焦点，避免设置内容滚动。
      },
      (error: unknown) => {
        if (!aliveRef.current) return
        setDownloadSaving(false)
        if (dirDraftRef.current.trim() !== trimmed) return
        const detail = errorText(error)
        showDownloadError(t(downloadProbeErrorKey(detail)), detail)
      },
    )
  }

  /** 表单 Enter 在中文输入法组合期间不提交。 */
  const onFormKeyDown = (event: ReactKeyboardEvent<HTMLFormElement>): void => {
    if (event.key === 'Enter' && event.nativeEvent.isComposing) {
      event.preventDefault()
    }
  }

  // —— 历史 ——

  const historySettings = useTransferHistoryStore((state) => state.settings)
  const [daysDraft, setDaysDraft] = useState(
    String(historySettings.retentionDays),
  )
  const [countDraft, setCountDraft] = useState(
    String(historySettings.retentionCount),
  )
  const [historyErrors, setHistoryErrors] = useState<{
    days?: string
    count?: string
  }>({})
  const [historySaved, setHistorySaved] = useState(false)
  const settingsStoreError = useDataConsolidationStore((s) => s.settingsError)
  const settingsStoreState = useDataConsolidationStore((s) => s.settingsState)
  const daysInputRef = useRef<HTMLInputElement>(null)
  const countInputRef = useRef<HTMLInputElement>(null)
  const daysInputId = `${idSeed}-history-days`
  const countInputId = `${idSeed}-history-count`
  const historyHintId = `${idSeed}-history-hint`
  const daysErrorId = `${idSeed}-history-days-error`
  const countErrorId = `${idSeed}-history-count-error`

  const historyDirty =
    daysDraft.trim() !== String(historySettings.retentionDays) ||
    countDraft.trim() !== String(historySettings.retentionCount)
  const historySaveDisabled = !historyDirty
  const historyResetDisabled =
    daysDraft.trim() === String(DEFAULT_TRANSFER_HISTORY_SETTINGS.retentionDays) &&
    countDraft.trim() ===
      String(DEFAULT_TRANSFER_HISTORY_SETTINGS.retentionCount)

  // 分区说明只区分“未保存/保存后生效”；“已保存”只出现在动作行。
  const historyEffect = historyDirty
    ? { text: t('settings.effectUnsaved'), className: 'settings-effect-unsaved' }
    : { text: t('settings.effectAfterSave'), className: undefined }

  const submitHistory = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    // 无改动时按钮为 aria-disabled：保持可聚焦，但不重复保存。
    if (historySaveDisabled) return
    const days = parseRetentionInput(
      daysDraft,
      RETENTION_DAYS_MIN,
      RETENTION_DAYS_MAX,
    )
    const count = parseRetentionInput(
      countDraft,
      RETENTION_COUNT_MIN,
      RETENTION_COUNT_MAX,
    )
    const errors: { days?: string; count?: string } = {}
    if (days === null) errors.days = t('transfer.retentionDaysInvalid')
    if (count === null) errors.count = t('transfer.retentionCountInvalid')
    setHistoryErrors(errors)
    if (days === null) {
      daysInputRef.current?.focus()
    } else if (count === null) {
      countInputRef.current?.focus()
    }
    if (days === null || count === null) {
      setHistorySaved(false)
      return
    }
    // 保存按钮保持 aria-disabled 可聚焦：不预先移出焦点，避免设置内容滚动。
    if (isMainWindowDataConsolidationAllowed() && isBlockedLoadState(settingsStoreState)) {
      setHistorySaved(false)
      useDataConsolidationStore
        .getState()
        .setSettingsError(
          settingsStoreState === 'corrupt' ||
            settingsStoreState === 'unsupported_version' ||
            settingsStoreState === 'payload_too_large' ||
            settingsStoreState === 'reparse_point'
            ? settingsStoreState
            : 'io',
        )
      return
    }
    const persistencePromise = useTransferHistoryStore.getState().setSettings({
      retentionDays: days,
      retentionCount: count,
    })
    if (!isMainWindowDataConsolidationAllowed()) {
      setDaysDraft(String(days))
      setCountDraft(String(count))
      setHistorySaved(true)
      return
    }
    void persistencePromise.then((ok) => {
      if (!aliveRef.current) return
      if (ok) {
        setDaysDraft(String(days))
        setCountDraft(String(count))
        setHistorySaved(true)
      } else {
        setHistorySaved(false)
      }
    })
  }

  const handleDaysChange = (value: string): void => {
    setDaysDraft(value)
    setHistorySaved(false)
    setHistoryErrors((previous) =>
      previous.days === undefined ? previous : { ...previous, days: undefined },
    )
  }

  const handleCountChange = (value: string): void => {
    setCountDraft(value)
    setHistorySaved(false)
    setHistoryErrors((previous) =>
      previous.count === undefined
        ? previous
        : { ...previous, count: undefined },
    )
  }

  const resetHistoryDraft = (): void => {
    if (historyResetDisabled) return
    setDaysDraft(String(DEFAULT_TRANSFER_HISTORY_SETTINGS.retentionDays))
    setCountDraft(String(DEFAULT_TRANSFER_HISTORY_SETTINGS.retentionCount))
    setHistoryErrors({})
    setHistorySaved(false)
  }

  // —— 安全：加密方式 + 修改/设置/移除主口令 + 备份列表（G3/F2） ——

  // 加密方式状态行（F2）：打开设置时读取 vault_status；读取失败按口令库呈现
  // （既有安全区不变，不误导进入机器库分支）。
  const [keySource, setKeySource] = useState<VaultKeySource>('passphrase')
  const [upgradePending, setUpgradePending] = useState(false)
  useEffect(() => {
    let active = true
    void fetchVaultStatus().then(
      (snapshot) => {
        if (!active) return
        setKeySource(snapshot.keySource)
        setUpgradePending(snapshot.upgrade_pending === true)
      },
      () => {},
    )
    return () => {
      active = false
    }
  }, [])

  // 设置/移除/修改主口令后的状态刷新（F2/SEC-1 F-9）：key_source 与 upgrade_pending 随之变化。
  const refreshKeySource = useCallback(async (): Promise<void> => {
    try {
      const snapshot = await fetchVaultStatus()
      if (!aliveRef.current) return
      setKeySource(snapshot.keySource)
      setUpgradePending(snapshot.upgrade_pending === true)
    } catch {
      // 读取失败保持当前呈现（转换已成功，下次打开设置会重新读取）。
    }
  }, [])

  // 从凭证库 DPAPI 警示直达安全分区时，滚动并聚焦「设置主口令」入口（不改变默认打开焦点）。
  useEffect(() => {
    if (initialFocusSection !== 'security') return
    const section = panelRef.current?.querySelector('[data-testid="settings-section-security"]')
    if (section instanceof HTMLElement) {
      section.scrollIntoView?.({ block: 'start' })
    }
    const target = panelRef.current?.querySelector('[data-testid="settings-set-master"]')
    if (target instanceof HTMLButtonElement) {
      target.focus()
    }
  }, [initialFocusSection, keySource])

  // F2 主口令对话框：set=机器库设置主口令；removeConfirm=移除确认；
  // removePrompt=当前口令验证。共用 masterBusy/masterError 记账。
  const [masterDialog, setMasterDialog] = useState<
    'set' | 'removeConfirm' | 'removePrompt' | null
  >(null)

  const [currentPassphrase, setCurrentPassphrase] = useState('')
  const [newPassphrase, setNewPassphrase] = useState('')
  const [confirmNewPassphrase, setConfirmNewPassphrase] = useState('')
  const [masterBusy, setMasterBusy] = useState(false)
  const masterBusyRef = useRef(false)
  const [masterError, setMasterError] = useState<{
    text: string
    field: 'current' | 'new' | 'confirm' | null
  } | null>(null)
  const [masterSuccess, setMasterSuccess] = useState<string | null>(null)
  // 提交前的独立确认（G3 R1）：确认后才调用 vault_change_master。
  const [pendingMasterChange, setPendingMasterChange] = useState<{
    currentPassword: string
    newPassword: string
  } | null>(null)
  const currentPassphraseRef = useRef<HTMLInputElement>(null)
  const newPassphraseRef = useRef<HTMLInputElement>(null)
  const confirmNewPassphraseRef = useRef<HTMLInputElement>(null)
  const masterHintId = `${idSeed}-master-hint`
  const masterErrorId = `${idSeed}-master-error`
  const currentPassphraseId = `${idSeed}-current-passphrase`
  const newPassphraseId = `${idSeed}-new-passphrase`
  const confirmNewPassphraseId = `${idSeed}-confirm-new-passphrase`

  const [backups, setBackups] = useState<VaultBackupInfo[]>([])
  const [backupsLoading, setBackupsLoading] = useState(true)
  const [backupLoadError, setBackupLoadError] = useState<string | null>(null)
  const [backupError, setBackupError] = useState<string | null>(null)
  const [backupStatus, setBackupStatus] = useState<string | null>(null)
  const [deletingBackup, setDeletingBackup] = useState<string | null>(null)
  // 删除成功后行会卸载：状态行作为安全分区内的稳定回焦目标（tabIndex=-1）。
  const backupStatusRef = useRef<HTMLSpanElement>(null)
  const [pendingBackupDelete, setPendingBackupDelete] = useState<VaultBackupInfo | null>(
    null,
  )

  /** 备份列表加载（loading/error/empty 三态；失败就地重试）。 */
  const loadBackups = useCallback(async (): Promise<void> => {
    setBackupsLoading(true)
    setBackupLoadError(null)
    try {
      const list = await listVaultBackups()
      if (!aliveRef.current) return
      setBackups(list)
    } catch (raw) {
      if (!aliveRef.current) return
      setBackupLoadError(t(vaultErrorMessageKey(parseVaultError(raw).code)))
    } finally {
      if (aliveRef.current) setBackupsLoading(false)
    }
  }, [t])

  /** 删除后的静默刷新：失败只置独立错误，不把已成功的删除误判为失败。 */
  const refreshBackups = useCallback(async (): Promise<void> => {
    try {
      const list = await listVaultBackups()
      if (!aliveRef.current) return
      setBackups(list)
      setBackupLoadError(null)
    } catch (raw) {
      if (!aliveRef.current) return
      setBackupLoadError(t(vaultErrorMessageKey(parseVaultError(raw).code)))
    }
  }, [t])

  // 打开设置即加载备份列表（失败在分区内显示并可重试，不阻塞其它设置）。
  useEffect(() => {
    void loadBackups()
  }, [loadBackups])

  /** 修改主口令：先本地校验，通过后弹出应用内确认；确认才调用后端。 */
  const submitMasterPassphrase = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (masterBusyRef.current) return
    setMasterSuccess(null)
    if (currentPassphrase === '') {
      setMasterError({ text: t('vault.passwordEmpty'), field: 'current' })
      currentPassphraseRef.current?.focus()
      return
    }
    if (Array.from(newPassphrase).length < 12) {
      setMasterError({ text: t('vault.weakPassphrase'), field: 'new' })
      newPassphraseRef.current?.focus()
      return
    }
    if (newPassphrase !== confirmNewPassphrase) {
      setMasterError({ text: t('vault.confirmMismatch'), field: 'confirm' })
      confirmNewPassphraseRef.current?.focus()
      return
    }
    setMasterError(null)
    setPendingMasterChange({
      currentPassword: currentPassphrase,
      newPassword: newPassphrase,
    })
  }

  /** 确认对话框回调：旧主口令立即失效；不自动备份；外部旧副本仍可解密。 */
  const performMasterChange = (): void => {
    const pending = pendingMasterChange
    if (pending === null) return
    setPendingMasterChange(null)
    masterBusyRef.current = true
    setMasterBusy(true)
    setMasterError(null)
    void changeMasterPassphrase(
      pending.currentPassword,
      pending.newPassword,
    ).then(
      () => {
        masterBusyRef.current = false
        if (!aliveRef.current) return
        setMasterBusy(false)
        setCurrentPassphrase('')
        setNewPassphrase('')
        setConfirmNewPassphrase('')
        setMasterSuccess(t('settings.changeMasterSuccess'))
        currentPassphraseRef.current?.focus()
        void refreshKeySource()
      },
      (raw: unknown) => {
        masterBusyRef.current = false
        if (!aliveRef.current) return
        setMasterBusy(false)
        const code = parseVaultError(raw).code
        setMasterSuccess(null)
        setMasterError({
          text: t(vaultErrorMessageKey(code)),
          field:
            code === 'bad_passphrase'
              ? 'current'
              : code === 'weak_passphrase'
                ? 'new'
                : null,
        })
        if (code === 'bad_passphrase') {
          currentPassphraseRef.current?.focus()
        } else if (code === 'weak_passphrase') {
          newPassphraseRef.current?.focus()
        }
      },
    )
  }

  /** 设置主口令（F2：机器库 → 口令库）：本地策略校验通过后调用后端；成功后
   * 状态行随 key_source 刷新为「主口令加密」。失败保留对话框输入与错误。 */
  const performSetMaster = (input: { next: string }): void => {
    masterBusyRef.current = true
    setMasterBusy(true)
    setMasterError(null)
    void setMasterPassphrase(input.next).then(
      () => {
        masterBusyRef.current = false
        if (!aliveRef.current) return
        setMasterBusy(false)
        setMasterDialog(null)
        setCurrentPassphrase('')
        setNewPassphrase('')
        setConfirmNewPassphrase('')
        setMasterSuccess(t('settings.setMasterSuccess'))
        void refreshKeySource()
      },
      (raw: unknown) => {
        masterBusyRef.current = false
        if (!aliveRef.current) return
        setMasterBusy(false)
        const code = parseVaultError(raw).code
        setMasterSuccess(null)
        setMasterError({
          text: t(vaultErrorMessageKey(code)),
          field: code === 'weak_passphrase' ? 'new' : null,
        })
      },
    )
  }

  /** 移除主口令（F2：口令库 → 机器库）：当前口令经后端验证（限速同修改主口令）；
   * 成功后状态行随 key_source 刷新为「Windows 账户加密（无主口令）」。失败保留
   * 对话框输入，bad_passphrase 归属当前口令字段。 */
  const performRemoveMaster = (input: { current: string }): void => {
    masterBusyRef.current = true
    setMasterBusy(true)
    setMasterError(null)
    void removeMasterPassphrase(input.current).then(
      () => {
        masterBusyRef.current = false
        if (!aliveRef.current) return
        setMasterBusy(false)
        setMasterDialog(null)
        setCurrentPassphrase('')
        setNewPassphrase('')
        setConfirmNewPassphrase('')
        setMasterSuccess(t('settings.removeMasterSuccess'))
        void refreshKeySource()
      },
      (raw: unknown) => {
        masterBusyRef.current = false
        if (!aliveRef.current) return
        setMasterBusy(false)
        const code = parseVaultError(raw).code
        setMasterSuccess(null)
        setMasterError({
          text: t(vaultErrorMessageKey(code)),
          field: code === 'bad_passphrase' ? 'current' : null,
        })
      },
    )
  }

  /** 在资源管理器中显示备份（路径来自后端备份列表，不拼接/复制）。 */
  const revealBackup = (path: string): void => {
    setBackupError(null)
    setBackupStatus(null)
    void invoke('local_reveal_path', { path }).catch((raw: unknown) => {
      if (!aliveRef.current) return
      setBackupError(t(vaultErrorMessageKey(parseVaultError(raw).code)))
    })
  }

  /** 删除备份（应用内确认后执行）：删除与刷新分开记账——删除成功即提示并
   * 先移除行，刷新失败仅显示独立错误 + 重试，绝不回退为“删除失败”。 */
  const performDeleteBackup = async (target: VaultBackupInfo): Promise<void> => {
    setPendingBackupDelete(null)
    setBackupError(null)
    setBackupStatus(null)
    setDeletingBackup(target.name)
    try {
      await deleteVaultBackup(target.name)
      if (!aliveRef.current) return
      // 成功行即将卸载：先把焦点移到分区内稳定状态行，避免焦点陷阱回顶部；
      // preventScroll 不让聚焦本身改变滚动位置。失败路径行保留，焦点不动。
      backupStatusRef.current?.focus({ preventScroll: true })
      setBackups((previous) => previous.filter((item) => item.name !== target.name))
      setBackupStatus(t('settings.backupDeleted'))
    } catch (raw) {
      if (!aliveRef.current) return
      setBackupError(t(vaultErrorMessageKey(parseVaultError(raw).code)))
      return
    } finally {
      if (aliveRef.current) setDeletingBackup(null)
    }
    void refreshBackups()
  }

  const formatBackupTime = (modifiedAtMs: number): string =>
    new Date(modifiedAtMs).toLocaleString('zh-CN')

  // —— 关于 ——

  const [version, setVersion] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let active = true
    void getVersion().then(
      (value) => {
        if (!active) return
        setVersion(
          typeof value === 'string' && value.trim() !== '' ? value : null,
        )
      },
      () => {
        if (active) setVersion(null)
      },
    )
    return () => {
      active = false
    }
  }, [])
  const versionText =
    version === undefined
      ? '—'
      : (version ?? t('settings.aboutVersionUnknown'))

  // —— 关于：更新状态（Task 4） ——

  const updateBusy =
    updatePhase === 'checking' ||
    updatePhase === 'downloading' ||
    updatePhase === 'installing'
  let updateStatusText: string
  let updateErrorCode: UpdateErrorCode | null = null
  if (updatePhase === 'checking') {
    updateStatusText = t('settings.updateStatusChecking')
  } else if (
    (updatePhase === 'downloading' || updatePhase === 'installing') &&
    updateInfo !== null
  ) {
    updateStatusText =
      skippedVersion === updateInfo.version
        ? t('settings.updateStatusSkipped', { version: updateInfo.version })
        : t('settings.updateStatusAvailable', { version: updateInfo.version })
  } else if (updatePhase === 'available' && updateInfo !== null) {
    updateStatusText =
      skippedVersion === updateInfo.version
        ? t('settings.updateStatusSkipped', { version: updateInfo.version })
        : t('settings.updateStatusAvailable', { version: updateInfo.version })
  } else if (updatePhase === 'error') {
    updateStatusText = t('settings.updateStatusError')
    updateErrorCode = updateError?.code ?? null
  } else if (updatePhase === 'up-to-date') {
    updateStatusText = t('settings.updateStatusUpToDate', { version: versionText })
  } else if (updateLastResult !== null) {
    // 提示关闭（稍后/跳过）后仍显示最近一次检查结果，避免“尚未检查”与
    // “上次检查”并存；跳过只在与最近 available 版本一致时才显示。
    if (updateLastResult.status === 'available') {
      updateStatusText =
        skippedVersion === updateLastResult.version
          ? t('settings.updateStatusSkipped', {
              version: updateLastResult.version,
            })
          : t('settings.updateStatusAvailable', {
              version: updateLastResult.version,
            })
    } else if (updateLastResult.status === 'up-to-date') {
      updateStatusText = t('settings.updateStatusUpToDate', {
        version: versionText,
      })
    } else {
      updateStatusText = t('settings.updateStatusError')
      updateErrorCode = updateLastResult.code
    }
  } else {
    updateStatusText = t('settings.updateStatusIdle')
  }
  const lastCheckedText =
    updateLastCheckedAt === null
      ? null
      : t('settings.updateLastChecked', {
          time: new Date(updateLastCheckedAt).toLocaleString('zh-CN'),
        })

  return (
    <OverlayBackdrop onCancel={onClose}>
      <div
        ref={panelRef}
        className="overlay-panel settings-dialog"
        data-testid="settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onPanelKeyDown}
      >
        <div className="settings-dialog-header">
          <h2 className="settings-dialog-title" id={titleId}>
            {t('settings.title')}
          </h2>
          <button
            ref={closeRef}
            type="button"
            className="icon-btn settings-dialog-close"
            data-testid="settings-close"
            aria-label={t('settings.close')}
            title={t('settings.close')}
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </div>

        <div
          className="settings-dialog-content"
          role="region"
          aria-label={t('settings.contentLabel')}
          tabIndex={0}
          data-testid="settings-content"
        >
          <SettingsSection
            id="appearance"
            title={t('settings.appearanceTitle')}
            effect={t('settings.effectImmediate')}
          >
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-label" id={themeGroupLabelId}>
                  {t('settings.appearanceTheme')}
                </span>
                <p className="settings-description">
                  {t('settings.appearanceThemeHint')}
                </p>
              </div>
              <div
                role="radiogroup"
                aria-labelledby={themeGroupLabelId}
                className="settings-choice-group settings-theme-group"
                onKeyDown={onThemeKeyDown}
              >
                <label
                  className={`settings-choice${theme === 'dark' ? ' selected' : ''}`}
                >
                  <input
                    ref={darkRadioRef}
                    type="radio"
                    name={themeRadioName}
                    value="dark"
                    className="settings-radio-input"
                    checked={theme === 'dark'}
                    tabIndex={theme === 'dark' ? 0 : -1}
                    onChange={() => setTheme('dark')}
                    data-testid="settings-theme-dark"
                  />
                  <span
                    className="settings-choice-swatch settings-choice-swatch-dark"
                    aria-hidden="true"
                  />
                  <span>{t('settings.appearanceDark')}</span>
                </label>
                <label
                  className={`settings-choice${theme === 'light' ? ' selected' : ''}`}
                >
                  <input
                    ref={lightRadioRef}
                    type="radio"
                    name={themeRadioName}
                    value="light"
                    className="settings-radio-input"
                    checked={theme === 'light'}
                    tabIndex={theme === 'light' ? 0 : -1}
                    onChange={() => setTheme('light')}
                    data-testid="settings-theme-light"
                  />
                  <span
                    className="settings-choice-swatch settings-choice-swatch-light"
                    aria-hidden="true"
                  />
                  <span>{t('settings.appearanceLight')}</span>
                </label>
              </div>
            </div>
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-label" id={cursorHighlightLabelId}>
                  {t('settings.cursorHighlight')}
                </span>
                <p className="settings-description">
                  {t('settings.cursorHighlightHint')}
                </p>
              </div>
              <div
                role="radiogroup"
                aria-labelledby={cursorHighlightLabelId}
                className="settings-choice-group settings-blink-group"
                onKeyDown={onCursorHighlightKeyDown}
              >
                <label
                  className={`settings-choice${cursorHighlight ? ' selected' : ''}`}
                >
                  <input
                    ref={cursorHighlightOnRef}
                    type="radio"
                    name={cursorHighlightRadioName}
                    value="on"
                    className="settings-radio-input"
                    checked={cursorHighlight}
                    tabIndex={cursorHighlight ? 0 : -1}
                    onChange={() => setCursorHighlight(true)}
                    data-testid="settings-cursor-highlight-on"
                  />
                  <span>{t('settings.cursorHighlightOn')}</span>
                </label>
                <label
                  className={`settings-choice${cursorHighlight ? '' : ' selected'}`}
                >
                  <input
                    ref={cursorHighlightOffRef}
                    type="radio"
                    name={cursorHighlightRadioName}
                    value="off"
                    className="settings-radio-input"
                    checked={!cursorHighlight}
                    tabIndex={cursorHighlight ? -1 : 0}
                    onChange={() => setCursorHighlight(false)}
                    data-testid="settings-cursor-highlight-off"
                  />
                  <span>{t('settings.cursorHighlightOff')}</span>
                </label>
              </div>
            </div>
          </SettingsSection>

          <SettingsSection
            id="terminal"
            title={t('settings.terminalTitle')}
            effect={t('settings.effectImmediate')}
          >
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-label" id={fontLabelId}>
                  {t('settings.terminalFontSize')}
                </span>
                <p className="settings-description">
                  {t('settings.terminalFontSizeHint')}
                </p>
              </div>
              <div
                role="group"
                aria-labelledby={fontLabelId}
                className="settings-stepper"
              >
                <button
                  type="button"
                  className="settings-stepper-btn"
                  aria-label={t('settings.terminalFontDecrease')}
                  aria-disabled={decreaseDisabled}
                  data-testid="settings-font-decrease"
                  onClick={() => {
                    if (decreaseDisabled) return
                    setFontSize(terminalSettings.fontSize - 1)
                  }}
                >
                  <Minus size={16} strokeWidth={1.5} />
                </button>
                <output
                  className="settings-stepper-value"
                  data-testid="settings-font-value"
                  aria-live="polite"
                >
                  {terminalSettings.fontSize}
                  <span className="settings-unit">{t('settings.unitPx')}</span>
                </output>
                <button
                  type="button"
                  className="settings-stepper-btn"
                  aria-label={t('settings.terminalFontIncrease')}
                  aria-disabled={increaseDisabled}
                  data-testid="settings-font-increase"
                  onClick={() => {
                    if (increaseDisabled) return
                    setFontSize(terminalSettings.fontSize + 1)
                  }}
                >
                  <Plus size={16} strokeWidth={1.5} />
                </button>
              </div>
            </div>
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-label" id={blinkLabelId}>
                  {t('settings.terminalCursorBlink')}
                </span>
                <p className="settings-description">
                  {t('settings.terminalCursorBlinkHint')}
                </p>
              </div>
              <div
                role="radiogroup"
                aria-labelledby={blinkLabelId}
                className="settings-choice-group settings-blink-group"
                onKeyDown={onBlinkKeyDown}
              >
                <label
                  className={`settings-choice${terminalSettings.cursorBlink ? ' selected' : ''}`}
                >
                  <input
                    ref={blinkOnRef}
                    type="radio"
                    name={blinkRadioName}
                    value="on"
                    className="settings-radio-input"
                    checked={terminalSettings.cursorBlink}
                    tabIndex={terminalSettings.cursorBlink ? 0 : -1}
                    onChange={() => setCursorBlink(true)}
                  />
                  <span>{t('settings.terminalCursorBlinkOn')}</span>
                </label>
                <label
                  className={`settings-choice${terminalSettings.cursorBlink ? '' : ' selected'}`}
                >
                  <input
                    ref={blinkOffRef}
                    type="radio"
                    name={blinkRadioName}
                    value="off"
                    className="settings-radio-input"
                    checked={!terminalSettings.cursorBlink}
                    tabIndex={terminalSettings.cursorBlink ? -1 : 0}
                    onChange={() => setCursorBlink(false)}
                  />
                  <span>{t('settings.terminalCursorBlinkOff')}</span>
                </label>
              </div>
            </div>
          </SettingsSection>

          <TerminalEnhanceSection />

          <CommandHistorySection />

          <DataStorageSection />

          <SyncAndBackupSection />

          {(onExportHosts !== undefined ||
            onImportHosts !== undefined ||
            onRevealBackup !== undefined) && (
            <SettingsSection
              id="data"
              title={t('settings.dataTitle')}
              effect={t('settings.dataEffect')}
            >
              <div className="settings-row settings-row-block">
                <div className="settings-row-text">
                  <p className="settings-description">
                    {t('settings.dataHint')}
                  </p>
                </div>
                <div className="settings-data-actions">
                  {onExportHosts !== undefined && (
                    <button
                      type="button"
                      className="btn"
                      data-testid="settings-export-hosts"
                      onClick={onExportHosts}
                    >
                      {t('importExport.exportHosts')}
                    </button>
                  )}
                  {onImportHosts !== undefined && (
                    <button
                      type="button"
                      className="btn"
                      data-testid="settings-import-hosts"
                      onClick={onImportHosts}
                    >
                      {t('importExport.importHosts')}
                    </button>
                  )}
                  {onRevealBackup !== undefined && (
                    <button
                      type="button"
                      className="btn"
                      data-testid="settings-reveal-backup"
                      onClick={onRevealBackup}
                    >
                      {t('importExport.revealBackup')}
                    </button>
                  )}
                </div>
              </div>
            </SettingsSection>
          )}

          {/* 快捷命令管理入口（M2c Task 2）：与管理覆盖层共用数据与文案；
           * 设置页只提供稳定入口，不内嵌列表。 */}
          {onOpenQuickCommands !== undefined && (
            <SettingsSection
              id="quickCommands"
              title={t('quickCommands.title')}
              effect={t('settings.effectImmediate')}
            >
              <div className="settings-row settings-row-block">
                <div className="settings-row-text">
                  <span className="settings-label">
                    {t('settings.quickCommandsLabel')}
                  </span>
                  <p className="settings-description">
                    {t('settings.quickCommandsHint')}
                  </p>
                </div>
                <div className="settings-action-row">
                  <button
                    type="button"
                    className="btn btn-primary settings-action-primary"
                    data-testid="settings-quick-commands-open"
                    onClick={onOpenQuickCommands}
                  >
                    {t('settings.quickCommandsOpen')}
                  </button>
                </div>
              </div>
            </SettingsSection>
          )}

          <SettingsSection
            id="transfer"
            title={t('settings.transferTitle')}
            effect={t('settings.effectImmediate')}
          >
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-label" id={transferLabelId}>
                  {t('settings.transferConcurrency')}
                </span>
                <p className="settings-description" id={transferHintId}>
                  {t('settings.transferConcurrencyHint')}
                </p>
              </div>
              <div
                role="group"
                aria-labelledby={transferLabelId}
                aria-describedby={
                  transferError === null
                    ? transferHintId
                    : `${transferHintId} ${transferErrorId}`
                }
                className="settings-stepper"
              >
                <button
                  type="button"
                  className="settings-stepper-btn"
                  aria-label={t('settings.transferConcurrencyDecrease')}
                  aria-disabled={transferDecreaseDisabled}
                  data-testid="settings-concurrency-decrease"
                  onClick={() =>
                    changeTransferConcurrency(transferConcurrency - 1)
                  }
                >
                  <Minus size={16} strokeWidth={1.5} />
                </button>
                <output
                  className="settings-stepper-value"
                  data-testid="settings-concurrency-value"
                  aria-live="polite"
                >
                  {transferConcurrency}
                </output>
                <button
                  type="button"
                  className="settings-stepper-btn"
                  aria-label={t('settings.transferConcurrencyIncrease')}
                  aria-disabled={transferIncreaseDisabled}
                  data-testid="settings-concurrency-increase"
                  onClick={() =>
                    changeTransferConcurrency(transferConcurrency + 1)
                  }
                >
                  <Plus size={16} strokeWidth={1.5} />
                </button>
              </div>
            </div>
            {transferError !== null && (
              <p
                className="settings-field-error"
                id={transferErrorId}
                role="alert"
                data-testid="settings-concurrency-error"
                title={transferErrorDetail ?? undefined}
              >
                {transferError}
              </p>
            )}
            <div className="settings-row">
              <div className="settings-row-text">
                <label
                  className="settings-label"
                  id={bandwidthLabelId}
                  htmlFor={bandwidthInputId}
                >
                  {t('settings.transferBandwidth')}
                </label>
                <p className="settings-description" id={bandwidthHintId}>
                  {t('settings.transferBandwidthHint')}
                </p>
              </div>
              <div className="settings-bandwidth-controls">
                <div className="settings-bandwidth-input-row">
                  <input
                    ref={bandwidthInputRef}
                    id={bandwidthInputId}
                    className="input settings-bandwidth-input"
                    type="text"
                    inputMode="numeric"
                    value={bandwidthDraft}
                    readOnly={bandwidthBusy}
                    aria-invalid={
                      bandwidthError !== null ? true : undefined
                    }
                    aria-describedby={
                      bandwidthError !== null
                        ? `${bandwidthHintId} ${bandwidthErrorId}`
                        : bandwidthHintId
                    }
                    onChange={(event) =>
                      handleBandwidthChange(event.target.value)
                    }
                    data-testid="settings-bandwidth-input"
                  />
                  <span className="settings-bandwidth-unit">
                    {t('settings.unitKBps')}
                  </span>
                </div>
                <span
                  className="settings-action-status"
                  role="status"
                  data-testid="settings-bandwidth-applied"
                >
                  {bandwidthApplied
                    ? t('settings.transferBandwidthApplied')
                    : ''}
                </span>
                <button
                  type="button"
                  className="btn btn-primary settings-action-primary settings-bandwidth-apply"
                  data-testid="settings-bandwidth-apply"
                  aria-disabled={
                    bandwidthBusy || bandwidthApplyDisabled || undefined
                  }
                  onClick={applyBandwidth}
                >
                  {t('settings.transferBandwidthApply')}
                </button>
              </div>
            </div>
            {bandwidthError !== null && (
              <p
                className="settings-field-error"
                id={bandwidthErrorId}
                role="alert"
                data-testid="settings-bandwidth-error"
                title={bandwidthErrorDetail ?? undefined}
              >
                {bandwidthError}
              </p>
            )}
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-label" id={verifyLabelId}>
                  {t('settings.transferVerify')}
                </span>
                <p className="settings-description" id={verifyHintId}>
                  {t('settings.transferVerifyHint')}
                </p>
              </div>
              <div
                role="radiogroup"
                aria-labelledby={verifyLabelId}
                aria-describedby={
                  verifyError === null
                    ? verifyHintId
                    : `${verifyHintId} ${verifyErrorId}`
                }
                aria-disabled={verifyBusy ? true : undefined}
                className="settings-choice-group settings-verify-group"
                onKeyDown={onVerifyKeyDown}
                onMouseDownCapture={(event) => {
                  // 请求期间阻止按下的默认行为（原生聚焦/选中），避免目标
                  // 单选短暂变成未提交的新值；aria-disabled 焦点描边保留。
                  if (verifyBusyRef.current) event.preventDefault()
                }}
                onClickCapture={(event) => {
                  // 请求期间阻止点击默认动作（原生 checked 切换）。
                  if (verifyBusyRef.current) event.preventDefault()
                }}
              >
                <label
                  className={`settings-choice${verifySha256 ? '' : ' selected'}`}
                >
                  <input
                    ref={verifyOffRef}
                    type="radio"
                    name={verifyRadioName}
                    value="off"
                    className="settings-radio-input"
                    checked={!verifySha256}
                    tabIndex={verifySha256 ? -1 : 0}
                    onChange={() => changeVerifySha256(false)}
                    data-testid="settings-verify-off"
                  />
                  <span>{t('settings.transferVerifyOff')}</span>
                </label>
                <label
                  className={`settings-choice${verifySha256 ? ' selected' : ''}`}
                >
                  <input
                    ref={verifyOnRef}
                    type="radio"
                    name={verifyRadioName}
                    value="on"
                    className="settings-radio-input"
                    checked={verifySha256}
                    tabIndex={verifySha256 ? 0 : -1}
                    onChange={() => changeVerifySha256(true)}
                    data-testid="settings-verify-on"
                  />
                  <span>{t('settings.transferVerifyOn')}</span>
                </label>
              </div>
            </div>
            {verifyError !== null && (
              <p
                className="settings-field-error"
                id={verifyErrorId}
                role="alert"
                data-testid="settings-verify-error"
                title={verifyErrorDetail ?? undefined}
              >
                {verifyError}
              </p>
            )}
          </SettingsSection>

          {/* —— 窗口（F3）：关闭主窗口时三选项。独立分区而非外观顶部：
           * 关闭行为属于窗口生命周期（外观保持主题单一语义），并置于数据类
           * 分区（下载/历史）之前，行为设置与数据设置分界清晰。 */}
          <SettingsSection
            id="window"
            title={t('settings.windowTitle')}
            effect={t('settings.effectImmediate')}
          >
            <div className="settings-row">
              <div className="settings-row-text">
                <span className="settings-label" id={closeLabelId}>
                  {t('settings.windowClose')}
                </span>
                <p className="settings-description">
                  {t('settings.windowCloseHint')}
                </p>
              </div>
              <div
                role="radiogroup"
                aria-labelledby={closeLabelId}
                className="settings-choice-group settings-close-group"
                onKeyDown={onCloseModeKeyDown}
              >
                {WINDOW_CLOSE_OPTIONS.map((option, index) => (
                  <label
                    key={option.value}
                    className={`settings-choice${closeMode === option.value ? ' selected' : ''}`}
                  >
                    <input
                      ref={(element) => {
                        closeRadioRefs.current[index] = element
                      }}
                      type="radio"
                      name={closeRadioName}
                      value={option.value}
                      className="settings-radio-input"
                      checked={closeMode === option.value}
                      tabIndex={closeMode === option.value ? 0 : -1}
                      onChange={() => setCloseMode(option.value)}
                      data-testid={`settings-window-close-${option.value}`}
                    />
                    <span>{t(option.labelKey)}</span>
                  </label>
                ))}
              </div>
            </div>
          </SettingsSection>

          <SettingsSection
            id="download"
            title={t('settings.downloadTitle')}
            effect={downloadEffect.text}
            effectClassName={downloadEffect.className}
          >
            <form
              className="settings-block-form"
              noValidate
              onSubmit={submitDownload}
              onKeyDown={onFormKeyDown}
            >
              <div className="settings-row settings-row-block">
                <div className="settings-row-text">
                  <label
                    className="settings-label"
                    id={downloadLabelId}
                    htmlFor={downloadInputId}
                  >
                    {t('settings.downloadDir')}
                  </label>
                  <p className="settings-description" id={downloadHintId}>
                    {t('settings.downloadDirHint')}
                  </p>
                </div>
                <input
                  ref={downloadInputRef}
                  id={downloadInputId}
                  className="input settings-download-input"
                  type="text"
                  value={dirDraft}
                  placeholder={t('settings.downloadPlaceholder')}
                  aria-invalid={downloadError !== null ? true : undefined}
                  aria-describedby={
                    downloadError !== null
                      ? `${downloadHintId} ${downloadErrorId}`
                      : downloadHintId
                  }
                  onChange={(event) => handleDirChange(event.target.value)}
                  data-testid="settings-download-input"
                />
              </div>
              {downloadError !== null && (
                <p
                  className="settings-field-error"
                  id={downloadErrorId}
                  role="alert"
                  data-testid="settings-download-error"
                  title={downloadErrorDetail ?? undefined}
                >
                  {downloadError}
                </p>
              )}
              <div className="settings-action-row">
                <span
                  className="settings-action-status"
                  role="status"
                  data-testid="settings-download-saved"
                >
                  {downloadSaved ? t('settings.saved') : ''}
                </span>
                <button
                  type="submit"
                  className="btn btn-primary settings-action-primary"
                  data-testid="settings-download-save"
                  aria-disabled={
                    downloadSaving || downloadSaveDisabled || undefined
                  }
                >
                  {downloadSaving
                    ? t('settings.downloadSaving')
                    : t('settings.save')}
                </button>
                <button
                  type="button"
                  className="btn settings-action-secondary"
                  data-testid="settings-download-reset"
                  aria-disabled={
                    downloadResetDisabled || downloadSaving || undefined
                  }
                  onClick={resetDownloadDraft}
                >
                  {t('settings.resetDefault')}
                </button>
              </div>
              <p
                className={`settings-status-line${downloadStatusWarn ? ' settings-status-warn' : ''}`}
                data-testid="settings-download-status"
              >
                {downloadStatus}
              </p>
            </form>
          </SettingsSection>

          <SettingsSection
            id="history"
            title={t('settings.historyTitle')}
            effect={historyEffect.text}
            effectClassName={historyEffect.className}
          >
            <form
              className="settings-block-form"
              noValidate
              onSubmit={submitHistory}
              onKeyDown={onFormKeyDown}
            >
              <div className="settings-row settings-row-block">
                <div className="settings-row-text">
                  <span className="settings-label">
                    {t('settings.historyRetention')}
                  </span>
                  <p className="settings-description" id={historyHintId}>
                    {t('settings.historyRetentionHint')}
                  </p>
                </div>
                <div className="settings-history-fields">
                  <div className="settings-history-field">
                    <label
                      className="settings-history-label"
                      htmlFor={daysInputId}
                    >
                      {t('transfer.retentionDays')}
                    </label>
                    <div className="settings-history-input-row">
                      <input
                        ref={daysInputRef}
                        id={daysInputId}
                        className="input settings-history-input"
                        type="text"
                        inputMode="numeric"
                        value={daysDraft}
                        aria-invalid={
                          historyErrors.days === undefined ? undefined : true
                        }
                        aria-describedby={
                          historyErrors.days === undefined
                            ? historyHintId
                            : `${historyHintId} ${daysErrorId}`
                        }
                        onChange={(event) =>
                          handleDaysChange(event.target.value)
                        }
                      />
                      <span className="settings-history-suffix">
                        {t('settings.historyDaysSuffix')}
                      </span>
                    </div>
                    {historyErrors.days !== undefined && (
                      <p
                        className="settings-field-error"
                        id={daysErrorId}
                        role="alert"
                        data-testid="settings-history-days-error"
                      >
                        {historyErrors.days}
                      </p>
                    )}
                  </div>
                  <div className="settings-history-field">
                    <label
                      className="settings-history-label"
                      htmlFor={countInputId}
                    >
                      {t('transfer.retentionCount')}
                    </label>
                    <div className="settings-history-input-row">
                      <input
                        ref={countInputRef}
                        id={countInputId}
                        className="input settings-history-input"
                        type="text"
                        inputMode="numeric"
                        value={countDraft}
                        aria-invalid={
                          historyErrors.count === undefined ? undefined : true
                        }
                        aria-describedby={
                          historyErrors.count === undefined
                            ? historyHintId
                            : `${historyHintId} ${countErrorId}`
                        }
                        onChange={(event) =>
                          handleCountChange(event.target.value)
                        }
                      />
                      <span className="settings-history-suffix">
                        {t('settings.historyCountSuffix')}
                      </span>
                    </div>
                    {historyErrors.count !== undefined && (
                      <p
                        className="settings-field-error"
                        id={countErrorId}
                        role="alert"
                        data-testid="settings-history-count-error"
                      >
                        {historyErrors.count}
                      </p>
                    )}
                  </div>
                </div>
              </div>
              <div className="settings-action-row">
                <span
                  className="settings-action-status"
                  role="status"
                  data-testid="settings-history-saved"
                >
                  {historySaved ? t('settings.saved') : ''}
                </span>
                {settingsStoreError !== null && (
                  <span
                    className="settings-field-error"
                    role="alert"
                    data-testid="settings-history-error"
                  >
                    {t(dataStoreErrorMessageKey(settingsStoreError))}
                  </span>
                )}
                <button
                  type="submit"
                  className="btn btn-primary settings-action-primary"
                  data-testid="settings-history-save"
                  aria-disabled={historySaveDisabled || undefined}
                >
                  {t('settings.save')}
                </button>
                <button
                  type="button"
                  className="btn settings-action-secondary"
                  data-testid="settings-history-reset"
                  aria-disabled={historyResetDisabled || undefined}
                  onClick={resetHistoryDraft}
                >
                  {t('settings.resetDefault')}
                </button>
              </div>
              <p
                className="settings-status-line"
                data-testid="settings-history-status"
              >
                {t('settings.historyCurrentPrefix')}
                <span className="settings-status-value">
                  {historySettings.retentionDays}
                </span>{' '}
                {t('settings.historyDaysSuffix')}
                {t('settings.historyCurrentSeparator')}
                <span className="settings-status-value">
                  {historySettings.retentionCount}
                </span>{' '}
                {t('settings.historyCountSuffix')}
              </p>
              <p className="settings-status-line">
                {t('settings.historyIrreversible')}
              </p>
            </form>
          </SettingsSection>

          <SettingsSection
            id="security"
            title={t('settings.securityTitle')}
            effect={t('settings.securityEffect')}
          >
            {/* 加密方式状态行（F2）：主口令加密 / Windows 账户加密（无主口令）。 */}
            {upgradePending && (
              <p
                className="settings-security-warning"
                role="note"
                data-testid="settings-upgrade-warning"
              >
                {t('settings.upgradePendingWarning')}
              </p>
            )}
            <div
              className="settings-row settings-row-block"
              data-testid="settings-vault-key-source"
            >
              <div className="settings-row-text">
                <span className="settings-label">{t('settings.encryptionMode')}</span>
                <p className="settings-description">
                  {keySource === 'machine'
                    ? t('settings.keySourceMachine')
                    : t('settings.keySourcePassphrase')}
                </p>
              </div>
            </div>
            {keySource === 'machine' ? (
              /* 机器库（F2）：无既有口令表单；入口为「设置主口令」升级对话框。 */
              <div className="settings-block-form">
                <p
                  className="settings-security-warning"
                  role="note"
                  data-testid="settings-machine-warning"
                >
                  {t('settings.machineVaultWarning')}
                </p>
                <div className="settings-row settings-row-block">
                  <div className="settings-row-text">
                    <span className="settings-label">{t('settings.masterPassphrase')}</span>
                    <p className="settings-description">
                      {t('settings.machineVaultHint')}
                    </p>
                  </div>
                </div>
                <div className="settings-action-row">
                  <span
                    className="settings-action-status"
                    role="status"
                    data-testid="settings-change-master-status"
                  >
                    {masterSuccess ?? ''}
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary settings-action-primary"
                    data-testid="settings-set-master"
                    disabled={masterBusy}
                    aria-disabled={masterBusy ? true : undefined}
                    onClick={() => {
                      setMasterError(null)
                      setMasterSuccess(null)
                      setMasterDialog('set')
                    }}
                  >
                    {t('settings.setMaster')}
                  </button>
                </div>
              </div>
            ) : (
              <form
                className="settings-block-form settings-security-form"
                noValidate
                onSubmit={submitMasterPassphrase}
                onKeyDown={onFormKeyDown}
                aria-busy={masterBusy ? true : undefined}
              >
                <div className="settings-row settings-row-block">
                  <div className="settings-row-text">
                    <span className="settings-label">{t('settings.changeMaster')}</span>
                    <p className="settings-description" id={masterHintId}>
                      {t('settings.changeMasterHint')}
                    </p>
                  </div>
                  <div className="settings-security-fields">
                    <div className="settings-security-field settings-security-field-current">
                      <label className="settings-history-label" htmlFor={currentPassphraseId}>
                        {t('settings.currentPassphrase')}
                      </label>
                      <input
                        ref={currentPassphraseRef}
                        id={currentPassphraseId}
                        className="input settings-security-input"
                        type="password"
                        autoComplete="current-password"
                        value={currentPassphrase}
                        readOnly={masterBusy}
                        aria-invalid={
                          masterError?.field === 'current' ? true : undefined
                        }
                        aria-describedby={
                          masterError?.field === 'current'
                            ? `${masterHintId} ${masterErrorId}`
                            : masterHintId
                        }
                        onChange={(event) => {
                          setCurrentPassphrase(event.target.value)
                          setMasterError(null)
                          setMasterSuccess(null)
                        }}
                      />
                    </div>
                    <div className="settings-security-field">
                      <label className="settings-history-label" htmlFor={newPassphraseId}>
                        {t('settings.newPassphrase')}
                      </label>
                      <input
                        ref={newPassphraseRef}
                        id={newPassphraseId}
                        className="input settings-security-input"
                        type="password"
                        autoComplete="new-password"
                        value={newPassphrase}
                        readOnly={masterBusy}
                        aria-invalid={masterError?.field === 'new' ? true : undefined}
                        aria-describedby={
                          masterError?.field === 'new'
                            ? `${masterHintId} ${masterErrorId}`
                            : masterHintId
                        }
                        onChange={(event) => {
                          setNewPassphrase(event.target.value)
                          setMasterError(null)
                          setMasterSuccess(null)
                        }}
                      />
                    </div>
                    <div className="settings-security-field">
                      <label
                        className="settings-history-label"
                        htmlFor={confirmNewPassphraseId}
                      >
                        {t('settings.confirmNewPassphrase')}
                      </label>
                      <input
                        ref={confirmNewPassphraseRef}
                        id={confirmNewPassphraseId}
                        className="input settings-security-input"
                        type="password"
                        autoComplete="new-password"
                        value={confirmNewPassphrase}
                        readOnly={masterBusy}
                        aria-invalid={
                          masterError?.field === 'confirm' ? true : undefined
                        }
                        aria-describedby={
                          masterError?.field === 'confirm'
                            ? `${masterHintId} ${masterErrorId}`
                            : masterHintId
                        }
                        onChange={(event) => {
                          setConfirmNewPassphrase(event.target.value)
                          setMasterError(null)
                          setMasterSuccess(null)
                        }}
                      />
                    </div>
                  </div>
                </div>
                {masterError !== null && masterDialog === null && (
                  <p
                    className="settings-field-error"
                    id={masterErrorId}
                    role="alert"
                    data-testid="settings-change-master-error"
                  >
                    {masterError.text}
                  </p>
                )}
                <div className="settings-action-row">
                  <span
                    className="settings-action-status"
                    role="status"
                    data-testid="settings-change-master-status"
                  >
                    {masterSuccess ?? ''}
                  </span>
                  {/* 移除主口令（F2）：确认对话框照设计文案，确认后输入当前口令验证。 */}
                  <button
                    type="button"
                    className="btn settings-action-secondary"
                    data-testid="settings-remove-master"
                    disabled={masterBusy}
                    aria-disabled={masterBusy ? true : undefined}
                    onClick={() => {
                      setMasterError(null)
                      setMasterSuccess(null)
                      setMasterDialog('removeConfirm')
                    }}
                  >
                    {t('settings.removeMaster')}
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary settings-action-primary"
                    data-testid="settings-change-master"
                    disabled={masterBusy}
                    aria-disabled={masterBusy ? true : undefined}
                  >
                    {masterBusy
                      ? t('settings.changeMasterBusy')
                      : t('settings.changeMaster')}
                  </button>
                </div>
            </form>
            )}

            <div className="settings-backups-head">
              <span className="settings-label">{t('settings.backupsTitle')}</span>
            </div>
            {backupsLoading ? (
              <p
                className="settings-status-line"
                role="status"
                data-testid="settings-backups-loading"
              >
                {t('settings.backupsLoading')}
              </p>
            ) : (
              <>
                {backupLoadError !== null && (
                  <div className="settings-backup-error-row">
                    <p
                      className="settings-field-error"
                      role="alert"
                      data-testid="settings-backup-load-error"
                    >
                      {backupLoadError}
                    </p>
                    <button
                      type="button"
                      className="btn settings-backup-action"
                      data-testid="settings-backup-retry"
                      onClick={() => void loadBackups()}
                    >
                      {t('settings.retry')}
                    </button>
                  </div>
                )}
                {backups.length === 0 && backupLoadError === null && (
                  <p
                    className="settings-status-line"
                    data-testid="settings-backups-empty"
                  >
                    {t('settings.backupsEmpty')}
                  </p>
                )}
                {backups.length > 0 && (
              <ul className="settings-backup-list" data-testid="settings-backup-list">
                {backups.map((backup) => (
                  <li
                    className="settings-backup-row"
                    key={backup.name}
                    data-testid={`settings-backup-${backup.name}`}
                  >
                    <div className="settings-backup-info">
                      <span className="settings-backup-name" title={backup.name}>
                        {backup.name}
                      </span>
                      <span className="settings-backup-meta">
                        {t(
                          backup.kind === 'vault'
                            ? 'vault.backupVault'
                            : 'vault.backupBookmarks',
                        )}
                        {' · '}
                        {formatBackupTime(backup.modified_at_ms)}
                      </span>
                      {/* 机器加密备份仅本机本账户可恢复（F2/T3-M1）：按后端逐条
                       * 嗅探字段标注，不再按当前 keySource 近似推断。 */}
                      {backup.kind === 'vault' && backup.machine_encrypted === true && (
                        <span className="settings-backup-note">
                          {t('vault.backupMachineNote')}
                        </span>
                      )}
                    </div>
                    <div className="settings-backup-actions">
                      <button
                        type="button"
                        className="btn settings-backup-action"
                        aria-disabled={
                          deletingBackup === backup.name || undefined
                        }
                        onClick={() => {
                          if (deletingBackup === backup.name) return
                          revealBackup(backup.path)
                        }}
                      >
                        {t('vault.showBackup')}
                      </button>
                      <button
                        type="button"
                        className="btn settings-backup-action settings-backup-delete"
                        aria-disabled={
                          deletingBackup === backup.name || undefined
                        }
                        onClick={() => {
                          if (deletingBackup === backup.name) return
                          setBackupStatus(null)
                          setPendingBackupDelete(backup)
                        }}
                      >
                        {deletingBackup === backup.name
                          ? t('settings.backupDeleting')
                          : t('vault.deleteBackup')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
                )}
              </>
            )}
            {backupError !== null && (
              <p
                className="settings-field-error"
                role="alert"
                data-testid="settings-backup-error"
              >
                {backupError}
              </p>
            )}
            <span
              ref={backupStatusRef}
              tabIndex={-1}
              className="settings-action-status"
              role="status"
              data-testid="settings-backup-status"
            >
              {backupStatus ?? ''}
            </span>
          </SettingsSection>

          <AppLockSettingsSection />

          <SettingsSection
            id="about"
            title={t('settings.aboutTitle')}
            effect={t('settings.updateEffect')}
          >
            <dl className="settings-about-list">
              <div className="settings-about-row">
                <dt>{t('settings.aboutApp')}</dt>
                <dd className="settings-about-app-value">
                  {/* 关于“应用”行图签小标识（design-spec §12）：装饰性 24px。 */}
                  <img
                    src={brandMark}
                    alt=""
                    aria-hidden="true"
                    className="brand-mark brand-mark-24"
                    width={24}
                    height={24}
                  />
                  {t('settings.aboutAppValue')}
                </dd>
              </div>
              <div className="settings-about-row">
                <dt>{t('settings.aboutVersion')}</dt>
                <dd
                  className="settings-about-mono"
                  data-testid="settings-version"
                >
                  {versionText}
                </dd>
              </div>
              <div className="settings-about-row">
                <dt>{t('settings.aboutLicense')}</dt>
                <dd>{t('settings.aboutLicenseValue')}</dd>
              </div>
              <div className="settings-about-row settings-about-row-summary">
                <dt>{t('settings.aboutSummary')}</dt>
                <dd className="settings-about-summary">
                  {t('settings.aboutSummaryValue')}
                </dd>
              </div>
            </dl>
            <div className="settings-about-update">
              <div className="settings-row">
                <div className="settings-row-text">
                  <label className="settings-label" htmlFor={updateAutoCheckId}>
                    {t('settings.updateAutoCheck')}
                  </label>
                </div>
                <label className="settings-switch">
                  <input
                    id={updateAutoCheckId}
                    type="checkbox"
                    role="switch"
                    className="settings-switch-input"
                    checked={autoCheck}
                    data-testid="settings-update-auto-check"
                    onChange={(event) => setAutoCheck(event.target.checked)}
                  />
                  <span className="settings-switch-track" aria-hidden="true" />
                </label>
              </div>
              <div className="settings-update-status-block">
                <p
                  className="settings-status-line"
                  role="status"
                  aria-live="polite"
                  data-testid="settings-update-status"
                >
                  {updateStatusText}
                </p>
                {updateErrorCode !== null && (
                  <p
                    className="settings-field-error"
                    role="alert"
                    data-testid="settings-update-error"
                  >
                    {t(updateErrorMessageKey(updateErrorCode))}
                  </p>
                )}
                {lastCheckedText !== null && (
                  <p
                    className="settings-status-line"
                    data-testid="settings-update-last-checked"
                  >
                    {lastCheckedText}
                  </p>
                )}
              </div>
              <div className="settings-action-row">
                {skippedVersion !== null && (
                  <button
                    type="button"
                    className="btn settings-action-secondary"
                    onClick={() => clearSkippedVersion()}
                  >
                    {t('settings.updateResume')}
                  </button>
                )}
                {/* 忙碌期间不用 disabled：被禁用的聚焦按钮会在浏览器中失焦，
                 * 焦点陷阱随即把焦点移回顶部初始焦点，设置内容被滚回顶部。
                 * 改用 aria-disabled 保持焦点，重复点击由本守卫与 store 的
                 * 并发 no-op 共同拦截。 */}
                <button
                  type="button"
                  className="btn btn-primary settings-action-primary settings-update-check"
                  aria-disabled={updateBusy || undefined}
                  data-testid="settings-update-check"
                  onClick={() => {
                    if (updateBusy) return
                    void useUpdateStore.getState().check(true)
                  }}
                >
                  {t('settings.updateCheckNow')}
                </button>
              </div>
            </div>
          </SettingsSection>
        </div>
      </div>
      {/* 修改主口令确认（G3 R1）：确认后才调用后端；取消保留表单。 */}
      <ConfirmDialog
        open={pendingMasterChange !== null}
        title={t('settings.changeMaster')}
        message={t('settings.changeMasterConfirm')}
        confirmLabel={t('settings.changeMasterConfirmAction')}
        onCancel={() => setPendingMasterChange(null)}
        onConfirm={performMasterChange}
      />
      {/* 移除主口令确认（F2）：文案照设计；确认后进入当前口令验证对话框。 */}
      <ConfirmDialog
        open={masterDialog === 'removeConfirm'}
        title={t('settings.removeMaster')}
        message={t('settings.removeMasterConfirm')}
        confirmLabel={t('settings.removeMasterConfirmAction')}
        onCancel={() => setMasterDialog(null)}
        onConfirm={() => setMasterDialog('removePrompt')}
      />
      {/* 设置/移除主口令输入对话框（F2）：busy 期间不可关闭；失败保留输入与
       * 错误，成功后关闭并刷新加密方式状态行。 */}
      {(masterDialog === 'set' || masterDialog === 'removePrompt') && (
        <MasterPassphraseDialog
          kind={masterDialog === 'set' ? 'set' : 'remove'}
          busy={masterBusy}
          error={masterError}
          onSubmit={(input) => {
            if (input.kind === 'set') performSetMaster(input)
            else performRemoveMaster(input)
          }}
          onEdit={() => setMasterError(null)}
          onCancel={() => {
            if (masterBusyRef.current) return
            setMasterDialog(null)
            setMasterError(null)
          }}
        />
      )}
      {/* 备份删除确认（应用内，无原生弹窗）；只删除列表中的文件名。 */}
      <ConfirmDialog
        open={pendingBackupDelete !== null}
        title={t('vault.deleteBackup')}
        message={t('vault.deleteBackupConfirm')}
        confirmLabel={t('vault.deleteBackup')}
        onCancel={() => setPendingBackupDelete(null)}
        onConfirm={() => {
          if (pendingBackupDelete !== null) void performDeleteBackup(pendingBackupDelete)
        }}
      />
    </OverlayBackdrop>
  )
}

/**
 * F2 主口令对话框：set=机器库设置主口令（新口令 + 确认 + ≥12 提示）；
 * remove=移除主口令前的当前口令验证（后端以磁盘解密校验，限速同修改主口令）。
 * 与 ConfirmDialog 同族（alertdialog 栈仲裁、Esc=取消、背板不关闭、阻断全局
 * 快捷键冒泡）；busy 期间不可关闭；后端错误由调用方经 error 下发，字段编辑
 * 即清除。口令仅存在于本组件表单状态，提交一次性上行。
 */
type MasterDialogError = {
  text: string
  field: 'current' | 'new' | 'confirm' | null
} | null

function MasterPassphraseDialog({
  kind,
  busy,
  error,
  onSubmit,
  onEdit,
  onCancel,
}: {
  kind: 'set' | 'remove'
  busy: boolean
  error: MasterDialogError
  onSubmit: (input: { kind: 'set'; next: string } | { kind: 'remove'; current: string }) => void
  onEdit: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const masterPanelRef = useRef<HTMLFormElement>(null)
  // 顶层仲裁（N-03）：共享 alertdialog 焦点陷阱负责 Tab/关闭回焦。
  const { isTop, zIndex } = useAlertDialogFocusTrap({
    open: true,
    panelRef: masterPanelRef,
  })
  const currentRef = useRef<HTMLInputElement>(null)
  const newRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLInputElement>(null)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [localError, setLocalError] = useState<MasterDialogError>(null)
  const shownError = localError ?? error
  const cancelRef = useRef(onCancel)
  useEffect(() => {
    cancelRef.current = onCancel
  })

  // 初始焦点落第一个输入框；仅顶层处理 Esc。N-05：更新提示系统级优先，
  // 打开期间让出焦点与 Esc。N-08：Esc 监听始终注册（提示可能先于本对话框
  // 打开），按键时再判断提示层；提示关闭后 Esc 自动恢复。
  useEffect(() => {
    if (!isTop) return
    if (!isUpdatePromptOpen()) {
      currentRef.current?.focus()
      newRef.current?.focus()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (isUpdatePromptOpen()) return
      cancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isTop])

  const edit = (
    setter: (value: string) => void,
  ): React.ChangeEventHandler<HTMLInputElement> =>
    (event) => {
      setter(event.target.value)
      setLocalError(null)
      onEdit()
    }

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (busy) return
    if (kind === 'set') {
      if (next === '') {
        setLocalError({ text: t('vault.passwordEmpty'), field: 'new' })
        newRef.current?.focus()
        return
      }
      if (Array.from(next).length < 12) {
        setLocalError({ text: t('vault.weakPassphrase'), field: 'new' })
        newRef.current?.focus()
        return
      }
      if (next !== confirm) {
        setLocalError({ text: t('vault.confirmMismatch'), field: 'confirm' })
        confirmRef.current?.focus()
        return
      }
      onSubmit({ kind: 'set', next })
      return
    }
    if (current === '') {
      setLocalError({ text: t('vault.passwordEmpty'), field: 'current' })
      currentRef.current?.focus()
      return
    }
    onSubmit({ kind: 'remove', current })
  }

  const fieldInvalid = (field: 'current' | 'new' | 'confirm'): boolean =>
    shownError !== null && shownError.field === field

  const describedBy = (field: 'current' | 'new' | 'confirm'): string | undefined =>
    fieldInvalid(field) ? 'master-dialog-error' : undefined

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault()
      }}
    >
      <form
        ref={masterPanelRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={kind === 'set' ? t('settings.setMaster') : t('settings.removeMaster')}
        className="overlay-panel confirm-dialog master-dialog"
        noValidate
        tabIndex={-1}
        onSubmit={submit}
        onKeyDown={(e) => {
          // 阻断全局快捷键冒泡（App Enter/Ctrl+N 等不在对话框内接管）；
          // 输入法组合态 Enter 交给输入法（不提交）。
          if (e.key === 'Enter' && e.nativeEvent.isComposing) {
            e.preventDefault()
            return
          }
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) {
            e.stopPropagation()
          }
        }}
      >
        <h2 className="overlay-title">
          {kind === 'set' ? t('settings.setMaster') : t('settings.removeMaster')}
        </h2>
        {kind === 'set' && (
          <p className="overlay-hint">{t('vault.passphrasePolicy')}</p>
        )}
        {kind === 'remove' && (
          <p className="overlay-hint">{t('settings.removeMasterPromptHint')}</p>
        )}
        {kind === 'remove' && (
          <div className="field">
            <label className="field-label" htmlFor="master-dialog-current">
              {t('settings.currentPassphrase')}
            </label>
            <input
              ref={currentRef}
              id="master-dialog-current"
              className="input"
              type="password"
              autoComplete="current-password"
              value={current}
              readOnly={busy}
              aria-invalid={fieldInvalid('current') ? true : undefined}
              aria-describedby={describedBy('current')}
              onChange={edit(setCurrent)}
            />
          </div>
        )}
        {kind === 'set' && (
          <>
            <div className="field">
              <label className="field-label" htmlFor="master-dialog-new">
                {t('settings.newPassphrase')}
              </label>
              <input
                ref={newRef}
                id="master-dialog-new"
                className="input"
                type="password"
                autoComplete="new-password"
                value={next}
                readOnly={busy}
                aria-invalid={fieldInvalid('new') ? true : undefined}
                aria-describedby={describedBy('new')}
                onChange={edit(setNext)}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="master-dialog-confirm">
                {t('settings.confirmNewPassphrase')}
              </label>
              <input
                ref={confirmRef}
                id="master-dialog-confirm"
                className="input"
                type="password"
                autoComplete="new-password"
                value={confirm}
                readOnly={busy}
                aria-invalid={fieldInvalid('confirm') ? true : undefined}
                aria-describedby={describedBy('confirm')}
                onChange={edit(setConfirm)}
              />
            </div>
          </>
        )}
        {shownError !== null && (
          <p className="field-error" id="master-dialog-error" role="alert">
            {shownError.text}
          </p>
        )}
        <div className="overlay-actions">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={onCancel}
          >
            {t('confirm.cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy
              ? kind === 'set'
                ? t('settings.setMasterBusy')
                : t('settings.removeMasterBusy')
              : kind === 'set'
                ? t('settings.setMaster')
                : t('settings.removeMasterConfirmAction')}
          </button>
        </div>
      </form>
    </div>
  )
}
