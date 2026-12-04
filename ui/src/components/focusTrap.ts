//! 模态键盘焦点工具（M2c Task 2 评审 QC-01 抽取）。
//!
//! `useModalFocusTrap`（设置页/更新提示）与 `useAlertDialogFocusTrap`
//! （alertdialog 顶层）共用同一套可聚焦查询与 Tab 循环语义：
//! - 查询排除禁用控件、`tabindex="-1"` 与 roving tabindex 非当前项；
//! - Tab/Shift+Tab 在面板内首尾循环，不把焦点交给背景层。

/** 面板内可聚焦控件（与既有焦点陷阱同一语法）。 */
export const MODAL_FOCUSABLE_SELECTOR =
  'button:not([disabled]), select:not([disabled]), textarea:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

/** 面板内实际可参与 Tab 循环的控件（按 DOM 顺序）。 */
export function getFocusableElements(panel: HTMLElement | null): HTMLElement[] {
  if (panel === null) return []
  return Array.from(
    panel.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR),
  ).filter((element) => element.tabIndex >= 0)
}

/**
 * 接管一次 Tab/Shift+Tab：焦点在面板内循环。
 *
 * 焦点不在面板内（或不可得）时按方向落到首/末项；面板无可聚焦控件时
 * 焦点收回面板本身。N-02：使用 `focus()` 默认滚动行为——Tab 到屏外控件
 * （设置页/长列表/表单）必须滚入可视区，不能以 `preventScroll` 静默聚焦。
 * 调用方负责仅在顶层对话框场景使用。
 */
export function trapTabKey(event: KeyboardEvent, panel: HTMLElement): void {
  const items = getFocusableElements(panel)
  if (items.length === 0) {
    event.preventDefault()
    panel.focus()
    return
  }
  const current = document.activeElement
  const index = current instanceof HTMLElement ? items.indexOf(current) : -1
  event.preventDefault()
  if (index === -1) {
    const target = event.shiftKey ? items[items.length - 1] : items[0]
    target.focus()
    return
  }
  const step = event.shiftKey ? -1 : 1
  const nextIndex = (index + step + items.length) % items.length
  items[nextIndex].focus()
}
