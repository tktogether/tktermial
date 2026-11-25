//! 浏览器 chrome 集中策略（App 根安装一次）：
//! - input assist：见 nativeInput.ts（autocomplete/spellcheck/自动更正/大写）；
//! - 浏览器加速键抑制：capture keydown 只 preventDefault，不 stopPropagation，
//!   终端与输入框仍能收到按键事件；开发环境仅放行 F12/Ctrl+Shift+I/J；
//! - autofill 原生黄/蓝底与 Edge/IE 密码揭示、搜索清除等装饰由 index.css
//!   的全局规则中和（本模块不注入样式，不新增依赖）。

import { installNativeInputHardening } from './nativeInput'

/** 加速键判定所需的最小键盘事件字段（便于纯函数测试）。 */
export interface BrowserShortcutLike {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
}

/** F12 / Ctrl+Shift+I / Ctrl+Shift+J：仅开发环境允许放行。 */
export function isDevtoolsShortcut(event: BrowserShortcutLike): boolean {
  const primary = event.ctrlKey || event.metaKey
  const key = event.key.toLowerCase()
  return event.key === 'F12' || (primary && event.shiftKey && (key === 'i' || key === 'j'))
}

/**
 * 是否应抑制该按键的浏览器默认动作。
 *
 * 命中清单：F5/F3/F12；Ctrl/Cmd+R、Shift+R、P、F、U、W、N、Shift+N、T、
 * Shift+T、O、S、Shift+I、Shift+J；Ctrl/Cmd + '+'/'-'/'0'/'='。
 * 不命中：Ctrl+C/V/X/A/Z、Ctrl+Shift+F 等业务/输入组合；Alt 组合交给系统。
 * 命中只表示调用方应 preventDefault；事件继续传播，终端 Ctrl+R/P/U/N/T 等
 * 仍能收到。
 */
export function shouldSuppressBrowserShortcut(
  event: BrowserShortcutLike,
  allowDevtools: boolean,
): boolean {
  if (event.altKey) return false
  if (isDevtoolsShortcut(event)) return allowDevtools ? false : true

  const primary = event.ctrlKey || event.metaKey
  // 功能键：无 Ctrl/Meta 时抑制（Shift+F3/F5 同属查找/刷新导航）。
  if (!primary && (event.key === 'F5' || event.key === 'F3' || event.key === 'F12')) {
    return true
  }
  if (!primary) return false

  if (event.key === '+' || event.key === '-' || event.key === '0' || event.key === '=') {
    return true
  }

  const key = event.key.toLowerCase()
  switch (key) {
    // Ctrl+Shift+R/N/T 也是明确的浏览器组合，一并抑制。
    case 'r':
    case 'n':
    case 't':
      return true
    // 这些只在无 Shift 时命中；Ctrl+Shift+F 等交业务键。
    case 'p':
    case 'f':
    case 'u':
    case 'w':
    case 'o':
    case 's':
      return !event.shiftKey
    // Shift+I/J 已在 isDevtoolsShortcut 处理（此处 allowDevtools=false）。
    case 'i':
    case 'j':
      return event.shiftKey
    default:
      return false
  }
}

export interface InstallBrowserChromeOptions {
  doc?: Document
  win?: Window
  /** 开发环境放行 F12/Ctrl+Shift+I/J；默认取 Vite DEV。 */
  allowDevtools?: boolean
}

/**
 * 安装集中浏览器策略；返回卸载函数。StrictMode 双挂载由各自 cleanup 收敛，
 * 已写入的输入属性保留（幂等，无副作用）。
 */
export function installBrowserChrome(
  options: InstallBrowserChromeOptions = {},
): () => void {
  const doc = options.doc ?? document
  const win = options.win ?? window
  const allowDevtools = options.allowDevtools ?? import.meta.env.DEV
  const disposeInputAssist = installNativeInputHardening(doc)
  const onKeyDown = (event: KeyboardEvent): void => {
    // 只取消浏览器默认动作，不阻断传播：终端/输入框仍收到原按键。
    if (shouldSuppressBrowserShortcut(event, allowDevtools)) {
      event.preventDefault()
    }
  }
  win.addEventListener('keydown', onKeyDown, true)
  return () => {
    win.removeEventListener('keydown', onKeyDown, true)
    disposeInputAssist()
  }
}