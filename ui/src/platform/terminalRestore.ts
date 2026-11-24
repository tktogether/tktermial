//! 窗口恢复重绘（Round 6：最小化→还原首帧滞留/黑屏的防御修复）。
//!
//! 用户实测路径：最小化窗口后还原——第一次还原内容滞留/黑屏（Windows
//! WebView2 挂起渲染后首帧未失效重绘），再次最小化+还原即正常（布局本身
//! 已失效，只差一次强制重绘）。本模块提供：
//! - 终端重绘登记表：`registerTerminalRepaint`（TerminalView 挂载登记、
//!   卸载注销——对每个存活终端执行 fit() 重算 + term.refresh 重绘）；
//! - `repaintAfterRestore`：rAF 内执行全部重绘 + 根容器强制 reflow +
//!   一帧 translateZ(0) 强制合成器提交新帧；
//! - `useRestoreRepaint`：双保险监听——`document.visibilitychange`（visible）
//!   与 Tauri `getCurrentWindow().onFocusChanged`（focused=true）。
//! 只触碰 UI 重绘路径，不改会话/IPC 契约。

import { useEffect } from 'react'

/** 单终端重绘闭包（fit + refresh）。 */
export type TerminalRepaint = () => void

/** 存活终端重绘登记表（模块级；StrictMode 双挂载下登记/注销成对运行）。 */
const repaintRegistry = new Set<TerminalRepaint>()

/** 登记终端重绘闭包；返回注销函数（TerminalView 卸载时调用）。 */
export function registerTerminalRepaint(repaint: TerminalRepaint): () => void {
  repaintRegistry.add(repaint)
  return () => {
    repaintRegistry.delete(repaint)
  }
}

/** 恢复后强制重绘：rAF 内逐个终端 fit+refresh，根容器强制 reflow 并挂一帧
 * translateZ(0) 触发合成器提交（一帧后移除，不留样式残留）。 */
export function repaintAfterRestore(): void {
  if (typeof window === 'undefined') return
  requestAnimationFrame(() => {
    for (const repaint of repaintRegistry) {
      try {
        repaint()
      } catch {
        // 单终端异常不影响其余终端/根容器重绘。
      }
    }
    const root = document.getElementById('root')
    if (root !== null) {
      void root.offsetHeight // 强制 reflow（布局失效后重排）
      root.style.transform = 'translateZ(0)'
      requestAnimationFrame(() => {
        root.style.transform = ''
      })
    }
  })
}

/** 恢复事件监听（双保险）：document.visibilitychange（visible）+ Tauri 窗口
 * focus（onFocusChanged payload=true）。AppShell 与 SFTP 弹出窗口各挂载一次。 */
export function useRestoreRepaint(): void {
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') repaintAfterRestore()
    }
    document.addEventListener('visibilitychange', onVisibility)

    let unlisten: (() => void) | null = null
    let disposed = false
    const hasTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
    if (hasTauri) {
      void import('@tauri-apps/api/window')
        .then((mod) =>
          mod.getCurrentWindow().onFocusChanged((event) => {
            if (event.payload) repaintAfterRestore()
          }),
        )
        .then((ul) => {
          if (disposed) ul()
          else unlisten = ul
        })
        .catch(() => {
          // 事件注册失败不阻断 visibilitychange 路径。
        })
    }

    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', onVisibility)
      if (unlisten !== null) unlisten()
    }
  }, [])
}
