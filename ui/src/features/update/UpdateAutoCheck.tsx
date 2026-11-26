//! 启动自动检查（Task 4）。
//!
//! 只在解锁后的主界面挂载（App 主布局分支）。挂载后调度一次 5 秒定时器；
//! 到期时读取 `readUpdateSettings().autoCheck`，为真且 store 仍为 idle 才
//! `check(false)`。组件卸载清定时器；不循环、不重试。
//!
//! 自动检查失败静默（`check(false)` 的 promptOpen=false），不阻塞主流程。

import { useEffect } from 'react'
import { readUpdateSettings } from './updateSettings'
import { useUpdateStore } from './updateStore'

/** 启动后自动检查延迟（毫秒）。 */
export const UPDATE_AUTO_CHECK_DELAY_MS = 5000

export default function UpdateAutoCheck() {
  useEffect(() => {
    const timer = setTimeout(() => {
      // 到期时重新读取持久化值：用户在 5 秒内关闭自动检查不触发。
      if (!readUpdateSettings().autoCheck) return
      const store = useUpdateStore.getState()
      if (store.phase !== 'idle') return
      void store.check(false)
    }, UPDATE_AUTO_CHECK_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])

  return null
}
