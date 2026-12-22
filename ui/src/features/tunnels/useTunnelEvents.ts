//! 全局 `"tunnel://status"` 事件订阅 hook（App 挂载期单实例）。
//!
//! 处理 StrictMode 双挂载与卸载竞态：异步 `listen` 落定前已卸载时立即解绑。

import { useEffect } from 'react'
import type { UnlistenFn } from '@tauri-apps/api/event'
import { subscribeTunnelStatus } from './api'
import { useTunnelStore } from './store'

export function useTunnelEvents(): void {
  useEffect(() => {
    let disposed = false
    let unlisten: UnlistenFn | undefined

    void subscribeTunnelStatus((snapshot) => {
      if (disposed) return
      useTunnelStore.getState().applySnapshot(snapshot)
    })
      .then((fn) => {
        if (disposed) {
          fn()
          return
        }
        unlisten = fn
      })
      .catch(() => {
        // 监听失败不阻断应用主流程；面板打开或会话切换时仍可经 tunnel_list 拉取。
      })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])
}
