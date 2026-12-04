//! 命令面板打开守卫（M2c Task 3 评审 F1）。
//!
//! 面板是 z=40 的覆盖层；应用内右键菜单为 z=60（共享 ContextMenu、终端
//! 自绘菜单、本地文件菜单）。若菜单仍在，面板会被菜单覆盖且 Esc 归菜单。
//! 面板打开时派发本事件，三类菜单监听后各自关闭并回焦来源。
//!
//! 与 `UPDATE_PROMPT_OPEN_EVENT` 分开：本事件只用于命令面板，不误关
//! CloseAsk（60）等其它固定层；CloseAsk 也不监听本事件。

/** 命令面板打开事件名（window CustomEvent）。 */
export const QUICK_COMMAND_PALETTE_OPEN_EVENT = 'tk-quick-command-palette-open'

/** 派发“命令面板已打开”（菜单监听方据此关闭并回焦来源）。 */
export function notifyQuickCommandPaletteOpen(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(QUICK_COMMAND_PALETTE_OPEN_EVENT))
}

/** 命令面板是否已挂载（事件时 DOM 判断，避免渲染闭包滞后）。 */
export function isQuickCommandPaletteOpen(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector('.quick-command-palette') !== null
}
