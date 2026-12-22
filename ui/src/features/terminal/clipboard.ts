//! 剪贴板读写（Round 4 终端复制粘贴）：优先 Tauri clipboard-manager 插件
//! （WebView2 对 navigator.clipboard.readText 的权限策略不可靠，插件走
//! IPC 通道稳定可用）；仅在非 Tauri 环境（浏览器/jest）回退 Web API。
//! Tauri 运行时插件失败直接返回 null/false——不再回退 navigator.clipboard，
//! 避免 WebView2 弹出原生剪贴板权限提示。全部失败按无操作处理，不抛错打断
//! 终端交互。

import { readText as pluginReadText, writeText as pluginWriteText } from '@tauri-apps/plugin-clipboard-manager'
import {
  clearSensitiveClipboardOwned,
  markSensitiveClipboardOwned,
} from '../appLock/sensitiveClipboard'

/** 是否在 Tauri 运行时（插件可用性探测：非 Tauri 环境直接走 Web API）。 */
function hasTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/** 剪贴板读取结果：区分“成功但为空/非文本”与“读取失败”（M2c Task 3：
 * 命令面板变量展开需要把空剪贴板与读取失败分别提示）。 */
export type ClipboardReadResult =
  | { ok: true; text: string | null }
  | { ok: false }

/** 读取剪贴板文本并保留失败分类（不吞掉插件/浏览器异常）。 */
export async function readClipboardTextResult(): Promise<ClipboardReadResult> {
  if (hasTauri()) {
    try {
      const text = await pluginReadText()
      return { ok: true, text: typeof text === 'string' && text.length > 0 ? text : null }
    } catch {
      // Tauri 下插件失败（权限/版本）：不回退 Web API（避免原生权限提示）。
      return { ok: false }
    }
  }
  try {
    const text = await navigator.clipboard.readText()
    return { ok: true, text: text.length > 0 ? text : null }
  } catch {
    return { ok: false }
  }
}

/** 读取剪贴板文本；不可用或无文本返回 null。 */
export async function readClipboardText(): Promise<string | null> {
  const result = await readClipboardTextResult()
  return result.ok ? result.text : null
}

/** 写入剪贴板文本（复制选区）；失败按无操作处理。
 * `options.sensitive === true` 时原子登记 60s 自有敏感剪贴板标记；
 * 普通非敏感复制成功后立即清除该标记（M3 B4 I-2）。 */
export async function writeClipboardText(
  text: string,
  options?: { sensitive?: boolean },
): Promise<boolean> {
  if (text.length === 0) return false
  let ok = false
  if (hasTauri()) {
    try {
      await pluginWriteText(text)
      ok = true
    } catch {
      // Tauri 下插件失败直接返回 false：不回退 Web API（避免原生权限弹窗）。
      ok = false
    }
  } else {
    try {
      await navigator.clipboard.writeText(text)
      ok = true
    } catch {
      ok = false
    }
  }
  if (ok) {
    if (options?.sensitive === true) {
      markSensitiveClipboardOwned()
    } else {
      clearSensitiveClipboardOwned()
    }
  }
  return ok
}

/** 覆写清空剪贴板（仅用于锁屏时清理 60s 窗口内的自有 TOTP 验证码复制）。 */
export async function clearClipboardText(): Promise<boolean> {
  if (hasTauri()) {
    try {
      await pluginWriteText('')
      return true
    } catch {
      return false
    }
  }
  try {
    await navigator.clipboard.writeText('')
    return true
  } catch {
    return false
  }
}

// —— 终端按键路由（Round 4：复制粘贴肌肉记忆；纯函数便于组件级断言） ——

/** 按键路由结果：copy-selection=复制选区并清除；paste=自行粘贴（写入会话）；
 * block=拦截不给 xterm；pass=交给 xterm 默认处理。 */
export type TerminalKeyRoute = 'copy-selection' | 'paste' | 'block' | 'pass'

/**
 * 终端按键路由（xterm attachCustomKeyEventHandler 的判定核心）。
 * **粘贴权威路径（Round 4 续 固化）**：Ctrl+V / Ctrl+Shift+V 由我们处理
 * （TerminalView 内 e.preventDefault() 阻断浏览器原生 paste + pasteToSession
 * 写会话）——三种触发（Ctrl+V / 右键菜单"粘贴"项 / 中键）全部汇入
 * pasteToSession 单一函数。
 * 两个已证伪的备选方案（勿回退）：
 * - keydown 读剪贴板写会话但不 preventDefault → 浏览器原生 paste 仍进 xterm
 *   textarea → onData 再写一份（双写 bug 根因）；
 * - 'pass' 交给原生 → xterm 键盘管线把 Ctrl+V 处理为 \x16（literal-next）
 *   发给 pty，原生 paste 不触发（实测粘贴失效）。
 * - Ctrl/Cmd+C：有选区=复制（成功后清除选区，阻止 xterm 发 \x03），
 *   无选区=pass（xterm 发 \x03 SIGINT——终端用户肌肉记忆）；
 * - Ctrl/Cmd+Shift+C：无选区时拦截（不误发 \x03）。
 */
export function routeCopyPasteKey(
  e: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  hasSelection: boolean,
): TerminalKeyRoute {
  const ctrl = e.ctrlKey || e.metaKey
  if (!ctrl) return 'pass'
  const key = e.key.toLowerCase()
  if (key === 'v') return 'paste'
  if (key === 'c') {
    if (hasSelection) return 'copy-selection'
    return e.shiftKey ? 'block' : 'pass'
  }
  return 'pass'
}

/** 粘贴到会话：剪贴板有内容才写入（写入即 session_write 上行）。
 * 返回是否发生了写入。 */
export function pasteToSession(text: string | null, write: (data: string) => void): boolean {
  if (text === null || text.length === 0) return false
  write(text)
  return true
}
