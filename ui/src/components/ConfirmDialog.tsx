//! 确认对话框（polish #3：替代浏览器原生 window.confirm——用户否决截图
//! fb-2 的系统弹窗）。纯 UI 层组件：确认/取消仅上抛回调，数据操作归上层，
//! 回调语义与原 window.confirm 布尔分支一致。
//!
//! 控件语法（design-spec §6）：0 圆角 + 1px --line 描边 + --cell 底
//! （复用 .overlay-panel），删除场景主按钮 danger 底 + --on-danger 文字
//! （两主题对 danger 面 ≥4.5:1，tokens.css 配对）。
//! 动效（§8 ③）：挂载 160ms 淡入 + 4px 位移（复用 overlay-in）。
//! 交互：Esc = 取消；初始焦点在取消按钮（破坏性动作默认不触发）；
//! keydown 在对话框内阻断冒泡（App 全局 Enter/Ctrl+N 不穿透）；
//! 背板点击不关闭（显式按钮/Esc 两种关闭路径，防误关同 polish #6）。

import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useAlertDialogFocusTrap } from './useAlertDialogFocusTrap'
import { isUpdatePromptOpen } from './updatePromptGuard'

export interface ConfirmDialogProps {
  open: boolean
  title: string
  message: string
  /** 删除场景：主按钮转 danger 面（默认 true，删除确认是唯一用例）。 */
  danger?: boolean
  confirmLabel?: string
  cancelLabel?: string
  onConfirm: () => void
  onCancel: () => void
}

export default function ConfirmDialog({
  open,
  title,
  message,
  danger = true,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useTranslation()
  // 顶层仲裁（最终评审 R2）：与 HostKeyDialog 共用登记栈；只有最顶层处理
  // 初始焦点、Esc 与 Tab 循环，层级同时用于背板 z-index。
  const panelRef = useRef<HTMLDivElement>(null)
  const { isTop, zIndex } = useAlertDialogFocusTrap({
    open,
    panelRef,
  })
  const cancelRef = useRef<HTMLButtonElement>(null)

  // 打开且位于顶层期间：初始焦点落取消按钮（破坏性动作默认安全侧）；
  // Esc = 取消。N-05 裁定：更新提示系统级优先，提示打开时本层让出 Esc
  // 与焦点（Tab 由焦点陷阱统一让出）。被上层覆盖时不抢焦点、不响应 Esc。
  // N-08：Esc 监听始终注册——更新提示可能先于本对话框打开（异步指纹/冲突
  // 提示），注册不得因提示状态缺席；按键时再判断提示层，提示关闭后自动恢复
  // Esc（不把提示状态放进依赖）。初始焦点仍让给已打开的更新提示。
  useEffect(() => {
    if (!open || !isTop) return
    if (!isUpdatePromptOpen()) cancelRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (isUpdatePromptOpen()) return
      onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onCancel, isTop])

  if (!open) return null

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      // 仅点击背板本身时不转移焦点，避免阻塞弹窗内可选文本的拖选复制。
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault()
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="overlay-panel confirm-dialog"
        tabIndex={-1}
        onKeyDown={(e) => {
          // 非顶层不参与键盘动作：阻断 Enter/Space 的原生按钮激活与全局
          // 快捷键冒泡（最终评审 R2）。
          if (!isTop) {
            if (e.key === 'Enter' || e.key === ' ') e.preventDefault()
            if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) e.stopPropagation()
            return
          }
          // 阻断冒泡至 window 全局键位（App Enter=图签动作/Ctrl+N 等），
          // 对话框打开期间全局快捷键不接管；Enter 交给聚焦按钮原生激活。
          // Esc 不在此拦截：走 window 级监听器统一取消（上方 onKey）。
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) {
            e.stopPropagation()
          }
        }}
      >
        <h2 className="overlay-title">{title}</h2>
        <p className="overlay-hint">{message}</p>
        <div className="overlay-actions">
          <button ref={cancelRef} type="button" className="btn" onClick={onCancel}>
            {cancelLabel ?? t('confirm.cancel')}
          </button>
          <button
            type="button"
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
            onClick={onConfirm}
          >
            {confirmLabel ?? t('confirm.confirmDelete')}
          </button>
        </div>
      </div>
    </div>
  )
}
