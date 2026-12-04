//! 终端焦点回焦（M2c Task 3：命令面板发送成功后归还焦点）。
//!
//! 面板/覆盖层关闭后由 App 调用：优先聚焦 xterm 的 helper textarea
//! （`.terminal-host textarea`，与 xterm.focus() 的落点一致）；测试桩或
//! textarea 不可用时回退到 `.terminal-host` 本身（`tabindex="-1"`，仅可
//! 程序化聚焦）。未找到目标 pane 时不转移焦点（不把焦点丢到 body）。

/** 聚焦指定 pane 的终端；返回是否找到并聚焦。 */
export function focusPaneTerminal(paneId: string): boolean {
  if (typeof document === 'undefined') return false
  const wrappers = document.querySelectorAll<HTMLElement>('.pane-terminal')
  for (const wrapper of wrappers) {
    if (wrapper.getAttribute('data-testid') !== `pane-terminal-${paneId}`) continue
    const host = wrapper.querySelector<HTMLElement>('.terminal-host')
    if (host === null) return false
    const textarea = host.querySelector('textarea')
    if (textarea !== null) {
      textarea.focus({ preventScroll: true })
      return true
    }
    host.focus({ preventScroll: true })
    return true
  }
  return false
}
