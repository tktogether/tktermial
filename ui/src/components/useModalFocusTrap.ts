//! 模态焦点陷阱（F5 Task 5-1b）。
//!
//! 协议与 TransferOverview 一致，抽取为独立 hook 供设置页复用：
//! - 挂载时记录当前 `document.activeElement` 作为关闭后的归位目标；
//! - 初始焦点落 `initialFocusRef`（缺省为面板内第一个可聚焦控件）；
//! - Tab/Shift+Tab 在面板内首尾循环；焦点落到面板外或 body 时收回；
//! - `role="alertdialog"`（指纹/确认/冲突）打开时让出焦点与 Tab，不抢回；
//!   记录设置页内最后一个焦点元素，alertdialog 移除后立即还给该元素
//!   （不可用时回初始焦点/面板首个可聚焦控件），不依赖下一次 Tab；
//! - 关闭（卸载）时把焦点归还入口；入口已不在文档时不把焦点留在 body。
//!
//! 可聚焦查询排除禁用控件、`tabindex="-1"` 控件与 roving tabindex 的非当前
//! 项（`element.tabIndex < 0`），避免隐藏单选破坏循环边界。

import { useEffect, useRef, type RefObject } from 'react'

/** 面板内可聚焦控件（与 TransferOverview 同一语法）。 */
export const MODAL_FOCUSABLE_SELECTOR =
  'button:not([disabled]), select:not([disabled]), textarea:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

export interface ModalFocusTrapOptions {
  /** 陷阱是否启用（面板挂载期间传 true）。 */
  open: boolean
  /** 模态面板（`tabindex="-1"` 兜底焦点）。 */
  panelRef: RefObject<HTMLElement | null>
  /** 初始焦点目标（由调用方指定；设置页为当前选中的主题单选）。 */
  initialFocusRef?: RefObject<HTMLElement | null>
}

/** 在 `open` 期间启用模态焦点陷阱；卸载时归还入口焦点。 */
export function useModalFocusTrap({
  open,
  panelRef,
  initialFocusRef,
}: ModalFocusTrapOptions): void {
  // 最后焦点元素跨 effect 重跑保留（如更新提示打开→关闭）：重跑时优先归还
  // 该元素而不是回初始焦点，避免滚动位置跳回顶部。alertdialog 回焦复用同一值。
  const lastFocusedRef = useRef<HTMLElement | null>(null)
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
      return Array.from(
        panel.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR),
      ).filter((element) => element.tabIndex >= 0)
    }
    const focusFirst = (): void => {
      const first =
        initialFocusRef?.current ?? focusableElements()[0] ?? panelRef.current
      first?.focus()
    }
    const hasAlertDialog = (): boolean =>
      document.querySelector('[role="alertdialog"]') !== null

    // alertdialog 关闭后的回焦目标：设置页内最后一个实际获得焦点的元素。
    let alertDialogSeen = hasAlertDialog()
    const isUsableInsidePanel = (
      element: HTMLElement | null,
    ): element is HTMLElement => {
      const panel = panelRef.current
      return (
        element !== null &&
        element.isConnected &&
        panel !== null &&
        panel.contains(element) &&
        !element.hasAttribute('disabled') &&
        element.tabIndex >= 0
      )
    }
    const restoreAfterAlertDialog = (): void => {
      const panel = panelRef.current
      if (panel === null) return
      const target = isUsableInsidePanel(lastFocusedRef.current)
        ? lastFocusedRef.current
        : (initialFocusRef?.current ?? focusableElements()[0] ?? panel)
      target?.focus()
    }

    const onFocusIn = (event: FocusEvent): void => {
      if (!active) return
      // alertdialog（指纹/确认/冲突）拥有焦点时不得抢回设置页。
      if (hasAlertDialog()) {
        alertDialogSeen = true
        return
      }
      const panel = panelRef.current
      const target = event.target
      if (panel !== null && target instanceof HTMLElement && panel.contains(target)) {
        lastFocusedRef.current = target
        return
      }
      if (panel !== null && target instanceof Node && !panel.contains(target)) {
        focusFirst()
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Tab') return
      // alertdialog 自己处理 Tab；设置页不拦截。
      if (hasAlertDialog()) return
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
      // 完全接管 Tab/Shift+Tab：按可聚焦列表前后移动并在首尾循环。不依赖
      // 浏览器原生 Tab 顺序，保证 roving tabindex / 焦点外逃收回等场景在
      // 各环境（含无原生 Tab 导航的测试环境）一致。
      event.preventDefault()
      const step = event.shiftKey ? -1 : 1
      const nextIndex = (index + step + items.length) % items.length
      items[nextIndex].focus()
    }
    // 焦点被移除/失焦到 body（relatedTarget=null）时立即回到面板；在同一
    // 面板内正常切换（relatedTarget 在面板内）不干预。
    const onFocusOut = (event: FocusEvent): void => {
      if (!active) return
      if (hasAlertDialog()) return
      if (event.relatedTarget !== null) return
      focusFirst()
    }

    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    // capture：焦点在面板外（body）时也先于默认 Tab 顺序处理。
    window.addEventListener('keydown', onKeyDown, true)
    // alertdialog 移除后立即回焦（微任务级），不需要用户再按 Tab。
    const alertObserver = new MutationObserver(() => {
      if (!active) return
      if (hasAlertDialog()) {
        alertDialogSeen = true
        return
      }
      if (!alertDialogSeen) return
      alertDialogSeen = false
      restoreAfterAlertDialog()
    })
    alertObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role'],
    })
    // 已有 alertdialog（如异步指纹提示先到）时不得抢其初始焦点。open 从
    // false→true 重跑时优先归还最后焦点（如关闭更新提示后回「检查更新」），
    // 首次打开无记录才落初始焦点。preventScroll 避免聚焦本身改变滚动位置。
    if (!hasAlertDialog()) {
      const remembered = lastFocusedRef.current
      if (isUsableInsidePanel(remembered)) {
        remembered.focus({ preventScroll: true })
      } else {
        focusFirst()
      }
    }

    return () => {
      active = false
      alertObserver.disconnect()
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      window.removeEventListener('keydown', onKeyDown, true)
      // 入口仍挂载时归还焦点；入口已被移除时保持现状（不落到终端）。
      if (opener !== null && opener.isConnected) opener.focus()
    }
  }, [initialFocusRef, open, panelRef])
}
