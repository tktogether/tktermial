//! Task 14 评审轮 1（F-2）：自动重连配额记账。
//!
//! 预检拦截（S2）发生在自动尝试定时器已预占计数之后；`session_open` 并未
//! 发起，必须回滚计数，避免“未连接的尝试消耗每 pane 2 次配额”。

import { describe, expect, it } from 'vitest'
import {
  AUTO_RECONNECT_MAX_ATTEMPTS,
  rollbackAutoReconnectAttempt,
} from '../autoReconnect'

describe('自动重连配额记账', () => {
  it('首次尝试被预检拦截：计数回滚到 0 并删除条目', () => {
    const counts = new Map<string, number>([['pane-1', 1]])
    rollbackAutoReconnectAttempt(counts, 'pane-1')
    expect(counts.has('pane-1')).toBe(false)
  })

  it('第二次尝试被预检拦截：计数回滚到 1（保留首次真实尝试）', () => {
    const counts = new Map<string, number>([['pane-1', 2]])
    rollbackAutoReconnectAttempt(counts, 'pane-1')
    expect(counts.get('pane-1')).toBe(1)
  })

  it('无计数条目时回滚为无操作', () => {
    const counts = new Map<string, number>()
    rollbackAutoReconnectAttempt(counts, 'pane-1')
    expect(counts.size).toBe(0)
  })

  it('上限仍为每 pane 2 次（回滚不改变上限语义）', () => {
    expect(AUTO_RECONNECT_MAX_ATTEMPTS).toBe(2)
  })
})
