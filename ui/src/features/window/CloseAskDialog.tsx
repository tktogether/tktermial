//! 关闭主窗口询问对话框（F3）：`"ask"` 模式下 onCloseRequested 拦截后打开。
//!
//! 复用 ConfirmDialog 家族模式（design-spec §6 控件语法）：
//! - `role="alertdialog"` + 登记栈仲裁（useAlertDialogLayer）：只有顶层处理
//!   Esc/键盘动作/初始焦点；更新提示/设置页的 Esc 监听因 `[role="alertdialog"]`
//!   存在而让出；
//! - 层级：背板 z = 60 + 栈序（独立基准，高于 .vault-overlay(50) 与更新提示/
//!   总览层（.overlay-backdrop 40 系）），保证 vault 覆盖层或更新提示打开时
//!   本对话框可见可交互；不调低任何既有层 z 值；
//! - 背板不关闭（mousedown 阻断焦点转移，防误关）；取消路径 = Esc / 标题行
//!   X 按钮——取消本次关闭，窗口保留，下次关闭再询问；
//! - 键盘：面板内阻断 Enter/组合键冒泡（全局快捷键不穿透）；按住 Enter 的
//!   自动重复不触发按钮；IME 组合态 Enter 不提交；Tab 在面板内循环（焦点
//!   陷阱）；
//! - 初始焦点：默认落「最小化到系统托盘」（安全主操作）；更新安装中该按钮
//!   禁用并显示说明，初始焦点退到标题行 X（Enter=取消，不误触退出）。
//!
//! 纯 UI 层组件：勾选「记住我的选择」后由回调上抛 `remember`，写设置键归
//! 上层（App/WindowCloseController），与 ConfirmDialog 家族的数据操作边界
//! 一致。

import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { useAlertDialogLayer } from '../../components/alertDialogStack'

export interface CloseAskDialogProps {
  open: boolean
  /** 更新安装中：托盘按钮禁用（安装即将退出进程，托盘无意义）并显示说明。 */
  installing: boolean
  /** 「最小化到系统托盘」；`remember` = 勾选了「记住我的选择，不再询问」。 */
  onTray: (remember: boolean) => void
  /** 「退出 TKtermial」；`remember` 同上。 */
  onExit: (remember: boolean) => void
  /** Esc / X = 取消本次关闭（窗口保留，下次再问）。 */
  onCancel: () => void
  /** 锁屏覆盖层（z=70）激活时将询问层抬升至 z=75（防关闭死锁，I5）。 */
  lockOverlayActive?: boolean
}

/** 面板内可聚焦控件（与 useModalFocusTrap 同一语法；禁用项不参与循环）。 */
const CLOSE_ASK_FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * 背板 z 抬升（评审 I-1；N-05 层级矩阵）：useAlertDialogLayer 基准 45，
 * 本对话框整体 +15（60+index），固定在 CloseAsk/右键菜单 60 层——高于
 * vault(50) 与更新提示(55)，并保持既有"60 起、不调低任何层"的契约。
 * N-06：alertdialog 打开时本层由监听方立即关闭（按取消处理），避免 60 层
 * 覆盖后开的 alertdialog；Esc/键盘顶层仲裁仍走同一登记栈。
 */
const CLOSE_ASK_Z_OFFSET = 15

export default function CloseAskDialog({
  open,
  installing,
  onTray,
  onExit,
  onCancel,
  lockOverlayActive = false,
}: CloseAskDialogProps) {
  const { t } = useTranslation()
  const titleId = useId()
  // 顶层仲裁：与 ConfirmDialog/HostKeyDialog 共用登记栈；只有顶层处理初始
  // 焦点与 Esc，层级同时用于背板 z-index。
  const { isTop, zIndex } = useAlertDialogLayer(open, 'closeAsk')
  const trayRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const exitRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // 复选框状态在每次打开时归零：上次会话的「记住」不应带入下一次询问
  // （组件常驻挂载，open 切换不卸载，用渲染期状态调整复位）。
  const [remember, setRemember] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setRemember(false)
  }
  // 回调经 ref 转发：回调身份变化不重新聚焦/重复监听（HostKeyDialog 同款）。
  const onCancelRef = useRef(onCancel)
  useEffect(() => {
    onCancelRef.current = onCancel
  }, [onCancel])

  // 打开且位于顶层期间：初始焦点 + Esc 取消。被上层覆盖时不抢焦点、不响应
  // Esc（与其他 alertdialog 同族规则）。
  useEffect(() => {
    if (!open || !isTop) return
    // 安装中托盘按钮禁用（disabled 不可聚焦）：初始焦点退到 X（取消）。
    const initial = installing ? cancelRef.current : trayRef.current
    initial?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.repeat && !e.isComposing) onCancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, isTop, installing])

  if (!open) return null

  const chooseTray = (): void => {
    if (installing) return
    onTray(remember)
  }
  const chooseExit = (): void => {
    onExit(remember)
  }

  /** 面板内 Tab 循环（焦点陷阱）；顺序 = X → 复选框 → 托盘 → 退出（DOM 序）。 */
  const cycleFocus = (backwards: boolean): void => {
    const panel = panelRef.current
    if (panel === null) return
    const items = Array.from(
      panel.querySelectorAll<HTMLElement>(CLOSE_ASK_FOCUSABLE),
    ).filter((element) => element.tabIndex >= 0)
    if (items.length === 0) return
    const current = document.activeElement
    const index = current instanceof HTMLElement ? items.indexOf(current) : -1
    const next = backwards
      ? items[(index - 1 + items.length) % items.length]
      : items[(index + 1) % items.length]
    next?.focus()
  }

  const onPanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    // 非顶层不参与键盘动作：阻断 Enter/Space 的原生按钮激活与全局快捷键
    // 冒泡（最终评审 R2 家族规则）。
    if (!isTop) {
      if (e.key === 'Enter' || e.key === ' ') e.preventDefault()
      if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) e.stopPropagation()
      return
    }
    // 按住 Enter 的自动重复：阻断原生重复 click。
    if (e.key === 'Enter' && e.repeat) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
    // IME 组合态 Enter 是候选词确认，不得提交按钮动作。React 合成事件不透传
    // isComposing，读原生事件属性（SettingsDialog/UpdateDialog 的原生监听用
    // event.isComposing，语义一致）。
    if (e.nativeEvent.isComposing && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      cycleFocus(e.shiftKey)
      return
    }
    // 阻断冒泡至 window 全局键位（App Enter=图签动作/Ctrl+N 等）；Esc 走
    // window 级监听器统一取消（上方 onKey）。
    if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) {
      e.stopPropagation()
    }
  }

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex: lockOverlayActive ? Math.max(zIndex + CLOSE_ASK_Z_OFFSET, 75) : zIndex + CLOSE_ASK_Z_OFFSET }}
      // 仅点击背板本身时不转移焦点；背板点击不关闭（显式按钮/Esc/X 三条路径）。
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault()
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="overlay-panel confirm-dialog close-ask-dialog"
        onKeyDown={onPanelKeyDown}
      >
        <div className="close-ask-header">
          <h2 className="overlay-title" id={titleId}>
            {t('closeAsk.title')}
          </h2>
          <button
            ref={cancelRef}
            type="button"
            className="icon-btn close-ask-cancel"
            aria-label={t('closeAsk.cancelClose')}
            title={t('closeAsk.cancelClose')}
            onClick={onCancel}
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </div>
        <p className="overlay-hint">{t('closeAsk.message')}</p>
        {installing && (
          <p className="overlay-hint close-ask-install-hint" data-testid="close-ask-install-hint">
            {t('closeAsk.installHint')}
          </p>
        )}
        <label className="checkbox-item close-ask-remember">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            data-testid="close-ask-remember"
          />
          <span>{t('closeAsk.remember')}</span>
        </label>
        <div className="overlay-actions">
          <button
            ref={trayRef}
            type="button"
            className="btn btn-primary close-ask-tray"
            disabled={installing}
            aria-disabled={installing}
            onClick={chooseTray}
          >
            {t('closeAsk.tray')}
          </button>
          <button
            ref={exitRef}
            type="button"
            className="btn btn-danger close-ask-exit"
            onClick={chooseExit}
          >
            {t('closeAsk.exit')}
          </button>
        </div>
      </div>
    </div>
  )
}
