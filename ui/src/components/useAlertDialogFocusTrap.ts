//! alertdialog 顶层焦点陷阱（M2c Task 2 评审 QC-01；N-03/N-05 修订）。
//!
//! 在 `useAlertDialogLayer` 的登记栈之上补 Tab/Shift+Tab 循环：
//! - 只有当前顶层 alertdialog 接管 Tab；Shift+Tab 从首项回末项、Tab 从末项
//!   回首项，焦点不得进入背景面板（设置页/快捷命令管理列表等）；
//! - 焦点被 Tab 之外的方式移到面板外时收回；
//! - N-05 裁定：更新提示为系统级顶层（z=55）。更新提示打开期间本层完全
//!   让出 Tab/焦点（Esc 由各对话框自身检查 `isUpdatePromptOpen` 让出）；
//! - 关闭（open=false/卸载）时把焦点归还打开前的入口元素——仅当本层关闭
//!   时仍是顶层（下层被更高 alertdialog 覆盖后关闭不得把焦点拉出）。
//!
//! 初始焦点与 Esc 仍由各对话框自身处理（与既有 ConfirmDialog 语义一致）。

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import {
  useAlertDialogLayer,
  type AlertDialogLayer,
} from './alertDialogStack'
import { getFocusableElements, trapTabKey } from './focusTrap'
import { isUpdatePromptOpen } from './updatePromptGuard'

export interface AlertDialogFocusTrapOptions {
  /** 对话框是否打开。 */
  open: boolean
  /** alertdialog 面板（候选焦点限制在其内部）。 */
  panelRef: RefObject<HTMLElement | null>
}

/** 在 alertdialog 打开期间启用顶层 Tab 陷阱；返回登记层级（isTop/zIndex）。 */
export function useAlertDialogFocusTrap({
  open,
  panelRef,
}: AlertDialogFocusTrapOptions): AlertDialogLayer {
  const layer = useAlertDialogLayer(open)
  const { isTop } = layer
  const openerRef = useRef<HTMLElement | null>(null)
  // 关闭时的顶层判断：下层对话框被更高层覆盖后卸载时，不得抢焦点。
  // 在布局阶段同步（不在渲染期写 ref）。
  const topRef = useRef(isTop)
  useLayoutEffect(() => {
    topRef.current = isTop
  }, [isTop])

  // 记录打开前的入口焦点，关闭/卸载时归还（入口已被移除时保持现状，
  // 不让焦点落到 body；外层焦点陷阱若仍存在会自行回焦）。
  useEffect(() => {
    if (!open) return
    openerRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    return () => {
      const opener = openerRef.current
      openerRef.current = null
      if (!topRef.current) return
      if (opener !== null && opener.isConnected) {
        opener.focus()
      }
    }
  }, [open])

  // 只有顶层处理 Tab 与焦点外逃；更新提示打开时完全让出（系统级优先）。
  // 被更高 alertdialog 覆盖时 isTop=false，同样不抢焦点。
  useEffect(() => {
    if (!open || !isTop) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab') return
      // 只接管纯 Tab/Shift+Tab：Ctrl/Cmd/Alt+Tab 属于应用级快捷键，
      // 对话框打开时由全局处理器决定是否让出（不得在此吞掉）。
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (isUpdatePromptOpen()) return
      const panel = panelRef.current
      if (panel === null) return
      trapTabKey(event, panel)
    }
    const onFocusIn = (event: FocusEvent): void => {
      if (isUpdatePromptOpen()) return
      const panel = panelRef.current
      if (panel === null) return
      const target = event.target
      if (target instanceof Node && !panel.contains(target)) {
        const items = getFocusableElements(panel)
        const fallback = items[0] ?? panel
        fallback.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [isTop, open, panelRef])

  return layer
}
