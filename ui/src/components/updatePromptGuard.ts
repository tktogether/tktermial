//! 更新提示层状态判断（N-05 裁定：更新提示系统级优先）。
//!
//! 层级矩阵固定为：内容 < 设置/总览 40 < alertdialog 45 < vault 50 <
//! **更新提示 55** < CloseAsk/右键菜单 60。更新提示打开期间由 UpdateDialog
//! 接管 Tab/Esc/焦点；下层 alertdialog 必须让出（Esc 与 Tab 均不处理）。
//! 用稳定类名做 DOM 判断，避免通用对话框组件反向依赖更新 store。

/** 更新提示面板选择器（`UpdateDialog` 的稳定类名）。 */
export const UPDATE_PROMPT_SELECTOR = '.update-dialog'

/**
 * 更新提示打开事件（N-09）：更新提示（z=55）成为系统级顶层时在 window 派发，
 * 固定 60 层右键菜单（共享 ContextMenu、终端自绘菜单、本地文件菜单）监听后
 * 关闭并回焦各自来源，避免 60 菜单与 55 提示并存造成焦点分裂。
 *
 * 与 alertdialog-open 事件分开：alertdialog 打开不关闭更新提示（更新提示
 * 优先），更新提示打开也不应关闭 CloseAsk（60 高于 55，由 CloseAsk 自己
 * 通过 `.close-ask-dialog` 让 UpdateDialog 让出）。
 */
export const UPDATE_PROMPT_OPEN_EVENT = 'tk-update-prompt-open'

/** 派发“更新提示已打开”事件（`UpdateDialog` 在提示可见时调用）。 */
export function notifyUpdatePromptOpen(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(UPDATE_PROMPT_OPEN_EVENT))
}

/** 更新提示是否打开（available/downloading/installing/error 任一态）。 */
export function isUpdatePromptOpen(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector(UPDATE_PROMPT_SELECTOR) !== null
}
