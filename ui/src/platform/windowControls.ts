//! 自定义窗口控制（Round 7：decorations:false 无边框窗口的应用内标题栏）。
//!
//! - 动作：最小化 / 最大化↔还原 / 关闭——`getCurrentWindow()` 的
//!   minimize() / toggleMaximize() / close()（@tauri-apps/api/window）；
//! - 最大化状态同步：启动查询 isMaximized + 监听 onResized 重查（图标切换）；
//! - 非 Tauri 环境（jsdom/浏览器）动作降级为无操作，hook 返回 false——
//!   组件在测试环境安全挂载。
//! 只触碰窗口控制 API，不改会话/IPC 契约。

import { useEffect, useState } from 'react'

/** 取得当前 Tauri 窗口（非 Tauri 环境返回 null）。动态 import 保持
 * jsdom/浏览器测试不触碰原生 API。 */
async function currentTauriWindow(): Promise<import('@tauri-apps/api/window').Window | null> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return null
  try {
    const mod = await import('@tauri-apps/api/window')
    return mod.getCurrentWindow()
  } catch {
    return null
  }
}

/** 最小化窗口（非 Tauri 环境无操作）。 */
export async function minimizeWindow(): Promise<void> {
  const win = await currentTauriWindow()
  if (win === null) return
  await win.minimize().catch(() => {})
}

/** 最大化/还原切换；返回切换后的最大化状态（不可用时 null）。 */
export async function toggleMaximizeWindow(): Promise<boolean | null> {
  const win = await currentTauriWindow()
  if (win === null) return null
  try {
    await win.toggleMaximize()
    return await win.isMaximized()
  } catch {
    return null
  }
}

/** 关闭窗口（非 Tauri 环境无操作）。 */
export async function closeWindow(): Promise<void> {
  const win = await currentTauriWindow()
  if (win === null) return
  await win.close().catch(() => {})
}

/**
 * 启动 WebView bounds 重同步（Round 7 P1 防御）：undecorated 窗口在启动瞬间
 * 客户区边界调整（WM_NCCALCSIZE）与 WebView2 子窗口定位存在竞态——用户实测
 * 个别启动下页面内容整块偏移（窗口右下象限）。启动后一次 1px 尺寸校正
 * （缩 1px → 恢复原尺寸）强制触发 WM_SIZE，令 wry 按当前客户区重新同步
 * WebView 子窗口 bounds。非 Tauri 环境无操作。
 */
export function resyncWebviewBounds(): void {
  void (async () => {
    const win = await currentTauriWindow()
    if (win === null) return
    try {
      const size = await win.innerSize()
      await win.setSize(new (await import('@tauri-apps/api/dpi')).PhysicalSize(size.width - 1, size.height - 1))
      await new Promise((resolve) => setTimeout(resolve, 16))
      await win.setSize(size)
    } catch {
      // 校正失败不影响正常渲染（仅少一道保险）。
    }
  })()
}

/** 最大化状态（供标题栏最大化/还原图标切换）：启动查询 + onResized 重查。 */
export function useWindowMaximized(): boolean {
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    let unlisten: (() => void) | null = null
    let disposed = false
    void (async () => {
      const win = await currentTauriWindow()
      if (win === null || disposed) return
      try {
        setMaximized(await win.isMaximized())
        unlisten = await win.onResized(async () => {
          try {
            setMaximized(await win.isMaximized())
          } catch {
            // 查询失败保留旧状态。
          }
        })
        if (disposed) unlisten()
      } catch {
        // 守卫：监听注册失败不影响渲染。
      }
    })()
    return () => {
      disposed = true
      if (unlisten !== null) unlisten()
    }
  }, [])
  return maximized
}
