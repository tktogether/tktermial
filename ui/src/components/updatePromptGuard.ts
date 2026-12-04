//! 更新提示层打开判断（M2c Task 2 评审 QC-05）。
//!
//! 更新提示是系统级模态（role=dialog，不进入 alertdialog 栈）。下层
//! alertdialog（确认框/表单）在它打开期间必须让出 Esc 与 Tab：Esc 归更新
//! 对话框（其自身在无 alertdialog 时响应），Tab 由更新提示的焦点陷阱处理。
//! 用稳定类名做 DOM 判断，避免通用对话框组件反向依赖更新 store。

/** 更新提示面板选择器（`UpdateDialog` 的稳定类名）。 */
export const UPDATE_PROMPT_SELECTOR = '.update-dialog'

/** 更新提示是否打开（含下载/安装/错误态；未挂载时不存在该节点）。 */
export function isUpdatePromptOpen(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector(UPDATE_PROMPT_SELECTOR) !== null
}
