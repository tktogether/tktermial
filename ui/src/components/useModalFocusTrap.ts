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
import { getFocusableElements, trapTabKey } from './focusTrap'

export { MODAL_FOCUSABLE_SELECTOR } from './focusTrap'

/** 模块级重入守卫：阻断任意同步 focus() → focusin/focusout → focus() 链式递归爆栈。 */
let isTrappingFocus = false

function runWithFocusGuard(fn: () => void): void {
  if (isTrappingFocus) return
  isTrappingFocus = true
  try {
    fn()
  } finally {
    isTrappingFocus = false
  }
}

/** 判定模态元素当前是否可见（兼容真实浏览器与无 layout 的 jsdom）。 */
function isModalElementVisible(element: HTMLElement): boolean {
  if (!element.isConnected) return false
  if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') {
    return false
  }
  if (element.closest('[inert], [aria-hidden="true"], [hidden]') !== null) {
    return false
  }
  if (element.style.display === 'none' || element.style.visibility === 'hidden') {
    return false
  }
  return true
}

/** 判定 panel 是否为 DOM 中最后一个可见的 [role="dialog"][aria-modal="true"]
 * （或其后代节点）。若存在更靠后的可见模态 dialog，本层必须让步不抢焦点。 */
function isTopVisibleModalDialog(panel: HTMLElement | null): boolean {
  if (panel === null) return false
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'),
  ).filter(isModalElementVisible)
  if (dialogs.length === 0) return true
  const topDialog = dialogs[dialogs.length - 1]
  return panel === topDialog || topDialog.contains(panel)
}

export interface ModalFocusTrapOptions {
  /** 陷阱是否启用（面板挂载期间传 true）。 */
  open: boolean
  /** 模态面板（`tabindex="-1"` 兜底焦点）。 */
  panelRef: RefObject<HTMLElement | null>
  /** 初始焦点目标（由调用方指定；设置页为当前选中的主题单选）。 */
  initialFocusRef?: RefObject<HTMLElement | null>
  /** alertdialog 打开时是否让出焦点/Tab（默认 true）。更新提示为系统级
   * 顶层（N-05，z=55），传 false：即使存在 alertdialog 也由本层接管焦点。 */
  yieldToAlertDialogs?: boolean
  /** 额外的让出选择器（最高固定层，如 CloseAsk 60 > 更新提示 55）：
   * 命中时本层让出焦点/Tab，优先级高于 yieldToAlertDialogs。 */
  yieldSelector?: string
}

/** 在 `open` 期间启用模态焦点陷阱；卸载时归还入口焦点。 */
export function useModalFocusTrap({
  open,
  panelRef,
  initialFocusRef,
  yieldToAlertDialogs = true,
  yieldSelector,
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

    const focusableElements = (): HTMLElement[] =>
      getFocusableElements(panelRef.current)
    const hasAlertDialog = (): boolean => {
      if (yieldSelector !== undefined) {
        return document.querySelector(yieldSelector) !== null
      }
      if (!yieldToAlertDialogs) return false
      return (
        document.querySelector('[role="alertdialog"][aria-modal="true"], [role="alertdialog"]') !==
        null
      )
    }
    const shouldYieldToHigherModal = (): boolean => {
      if (hasAlertDialog()) return true
      return !isTopVisibleModalDialog(panelRef.current)
    }
    const focusFirst = (): void => {
      if (!active || isTrappingFocus || shouldYieldToHigherModal()) return
      const first =
        initialFocusRef?.current ?? focusableElements()[0] ?? panelRef.current
      if (first !== null && document.activeElement !== first) {
        runWithFocusGuard(() => first.focus())
      }
    }

    // 更高层 alertdialog/dialog 关闭后的回焦目标：面板内最后一个实际获得焦点的元素。
    let higherModalSeen = shouldYieldToHigherModal()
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
    const restoreAfterHigherModal = (): void => {
      if (!active || isTrappingFocus || shouldYieldToHigherModal()) return
      const panel = panelRef.current
      if (panel === null) return
      const target = isUsableInsidePanel(lastFocusedRef.current)
        ? lastFocusedRef.current
        : (initialFocusRef?.current ?? focusableElements()[0] ?? panel)
      if (target !== null) {
        runWithFocusGuard(() => target.focus())
      }
    }

    const onFocusIn = (event: FocusEvent): void => {
      if (!active || isTrappingFocus) return
      // alertdialog 或更顶层可见 dialog 拥有焦点时让步，绝不抢回。
      if (shouldYieldToHigherModal()) {
        higherModalSeen = true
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
      // alertdialog 或更顶层可见 dialog 自己处理 Tab；本层不拦截。
      if (shouldYieldToHigherModal()) return
      // 完全接管 Tab/Shift+Tab：公共工具按可聚焦列表前后移动并在首尾循环。
      // 不依赖浏览器原生 Tab 顺序，保证 roving tabindex / 焦点外逃收回等
      // 场景在各环境（含无原生 Tab 导航的测试环境）一致。
      const panel = panelRef.current
      if (panel === null) {
        event.preventDefault()
        return
      }
      trapTabKey(event, panel)
    }
    // 焦点被移除/失焦到 body（relatedTarget=null）时立即回到面板；在同一
    // 面板内正常切换（relatedTarget 在面板内）不干预。
    const onFocusOut = (event: FocusEvent): void => {
      if (!active || isTrappingFocus) return
      if (shouldYieldToHigherModal()) {
        higherModalSeen = true
        return
      }
      if (event.relatedTarget !== null) return
      focusFirst()
    }

    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    // capture：焦点在面板外（body）时也先于默认 Tab 顺序处理。
    window.addEventListener('keydown', onKeyDown, true)
    // 更高层模态移除后立即回焦（微任务级），不需要用户再按 Tab。
    const modalObserver = new MutationObserver(() => {
      if (!active) return
      if (shouldYieldToHigherModal()) {
        higherModalSeen = true
        return
      }
      if (!higherModalSeen) return
      higherModalSeen = false
      restoreAfterHigherModal()
    })
    modalObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role', 'aria-modal', 'aria-hidden', 'hidden', 'inert'],
    })
    // 已有更高层模态（如异步指纹提示或更后渲染的 dialog）时不得抢其初始焦点。
    // open 从 false→true 重跑时优先归还最后焦点（如关闭更新提示后回「检查更新」），
    // 首次打开无记录才落初始焦点。preventScroll 避免聚焦本身改变滚动位置。
    if (!shouldYieldToHigherModal()) {
      const remembered = lastFocusedRef.current
      if (isUsableInsidePanel(remembered)) {
        runWithFocusGuard(() => remembered.focus({ preventScroll: true }))
      } else {
        focusFirst()
      }
    }

    return () => {
      active = false
      modalObserver.disconnect()
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      window.removeEventListener('keydown', onKeyDown, true)
      // 入口仍挂载且当前无更高层模态接管时归还焦点；入口已被移除时保持现状。
      if (opener !== null && opener.isConnected) {
        runWithFocusGuard(() => opener.focus())
      }
    }
  }, [initialFocusRef, open, panelRef, yieldSelector, yieldToAlertDialogs])
}
