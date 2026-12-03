//! 终端链接识别与打开（F5）：WebLinksAddon 的 handler 门控与悬停容器类
//! 语义收敛到本模块（纯逻辑便于组件级断言），TerminalView 只做挂载落点。
//!
//! 机制与两个已查证的行为边界（勿凭旧 API 直觉回退）：
//! - addon 0.12.0（xterm 6.0.0 发布批）改用 link provider 机制，**没有**
//!   旧 `registerLinkMatcher` 的 `activator` 选项——xterm 6 核心在 mouseup
//!   时把命中的链接连同 MouseEvent 无条件交给 handler（不筛修饰键/按键），
//!   因此「仅 Ctrl+左键打开」的门控在 handler 内实现（shouldOpenLink）；
//! - addon 内置 matcher 只识别显式 `http(s)://` 前缀（默认正则无 `www.`
//!   裸域分支，且 provider 内部以 `new URL` 复验，裸域匹配会被丢弃）——
//!   不自定义正则，裸 `www.` 不识别为设计已查证边界（后端校验同样只接受
//!   显式 scheme）。
//! - 悬停只切换终端容器类 `tk-link-hover`（CSS `cursor: pointer`）：不改
//!   文本内容、**不叠加下划线**——下划线属终端渲染语义，应用层不叠加
//!   text-decoration 样式（xterm 核心对 provider 链接自带的悬停装饰不受
//!   addon 公共选项控制，本模块只负责容器类）。

import { openExternal } from '../../platform/openExternal'

/** 悬停容器类名（components.css：`.terminal-host.tk-link-hover`）。 */
export const TERMINAL_LINK_HOVER_CLASS = 'tk-link-hover'

/**
 * 链接协议判定（T2 链接右键菜单门控）：仅 http/https 允许显示「打开链接」
 * 与「复制链接地址」。与后端 `open_external` 白名单一致；按前缀判定（大小写
 * 不敏感），不做 URL 解析——addon 已保证识别结果是显式 scheme 链接。
 */
export function isHttpLink(uri: string | null | undefined): uri is string {
  if (typeof uri !== 'string') return false
  const lower = uri.toLowerCase()
  return lower.startsWith('http://') || lower.startsWith('https://')
}

/**
 * 链接激活门控（activator 语义）：仅 Ctrl+左键（左键 = `button === 0`，
 * xterm 在 mouseup 回调 handler，button 即触发键）才允许打开。
 * macOS Cmd（metaKey）不参与——本项目为 Windows 交付，Ctrl 即修饰键，
 * 不加 metaKey（设计记录）。
 */
export function shouldOpenLink(event: { ctrlKey: boolean; button: number }): boolean {
  return event.ctrlKey && event.button === 0
}

/**
 * 链接激活 handler（WebLinksAddon 构造第一参）：门控未命中时不做任何事
 * （不 preventDefault、不打开，xterm 对该次点击按普通终端点击处理）；
 * 命中时 preventDefault + `openExternal`（invoke `open_external`，失败
 * 静默——见 platform/openExternal.ts 决策记录）。
 */
export function handleLinkActivation(event: MouseEvent, uri: string): void {
  if (!shouldOpenLink(event)) return
  event.preventDefault()
  void openExternal(uri)
}

/**
 * 悬停容器类切换（WebLinksAddon options.hover/leave 落点）：只切指针光标。
 * host 为 null（卸载竞态/测试）时安全无操作。
 */
export function setTerminalLinkHover(host: Element | null, hovered: boolean): void {
  if (host === null) return
  host.classList.toggle(TERMINAL_LINK_HOVER_CLASS, hovered)
}
