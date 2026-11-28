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

/** 隐藏窗口（F3 tray 模式：关闭拦截后 hide，进程与终端会话保留）。 */
export async function hideWindow(): Promise<void> {
  const win = await currentTauriWindow()
  if (win === null) return
  await win.hide().catch(() => {})
}

/**
 * 销毁窗口（F3 询问对话框选「退出」：跳过 onCloseRequested 直接销毁，不
 * 再触发关闭询问）。权限依赖 capabilities 的 `core:window:allow-destroy`；
 * 非 Tauri 环境无操作。
 */
export async function destroyWindow(): Promise<void> {
  const win = await currentTauriWindow()
  if (win === null) return
  await win.destroy().catch(() => {})
}

/**
 * 托盘常驻开关（F3）：`true` 创建托盘、`false` 移除；后端幂等。非 Tauri
 * 环境（jsdom/浏览器）无操作并视为成功；返回是否同步成功——调用方需要
 * 「托盘不可用时不隐藏窗口」（关闭询问的最小化路径）时据此判断，其余
 * 入口忽略返回值即可（失败不阻断前端设置生效，下次变更或重启再同步）。
 */
export async function setTrayEnabled(enabled: boolean): Promise<boolean> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return true
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('tray_set_enabled', { enabled })
    return true
  } catch {
    // 后端不可用/命令失败：不抛错，返回 false 由调用方决定是否降级。
    return false
  }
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
