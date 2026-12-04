//! 更新提示层状态判断（N-05 裁定：更新提示系统级优先）。
//!
//! 层级矩阵固定为：内容 < 设置/总览 40 < alertdialog 45 < vault 50 <
//! **更新提示 55** < CloseAsk/右键菜单 60。更新提示打开期间由 UpdateDialog
//! 接管 Tab/Esc/焦点；下层 alertdialog 必须让出（Esc 与 Tab 均不处理）。
//! 用稳定类名做 DOM 判断，避免通用对话框组件反向依赖更新 store。

/** 更新提示面板选择器（`UpdateDialog` 的稳定类名）。 */
export const UPDATE_PROMPT_SELECTOR = '.update-dialog'

/** 更新提示是否打开（available/downloading/installing/error 任一态）。 */
export function isUpdatePromptOpen(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector(UPDATE_PROMPT_SELECTOR) !== null
}
