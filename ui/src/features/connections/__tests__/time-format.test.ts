//! 上次连接时间格式化测试（Round 9）：今日 HH:mm / 跨日 MM-DD HH:mm / 空值 —。

import { describe, expect, it } from 'vitest'
import { formatLastConnected } from '../time-format'

describe('formatLastConnected', () => {
  const now = new Date(2026, 10, 22, 15, 30, 0).getTime() // 2026-11-22 15:30

  it('今日（同日）→ HH:mm（24 小时制）', () => {
    const today = new Date(2026, 10, 22, 9, 5, 42).getTime() / 1000
    expect(formatLastConnected(today, now)).toBe('09:05')
    const lateToday = new Date(2026, 10, 22, 0, 0, 0).getTime() / 1000
    expect(formatLastConnected(lateToday, now)).toBe('00:00')
  })

  it('跨日 → MM-DD HH:mm（不带年份）', () => {
    const yesterday = new Date(2026, 10, 21, 23, 59, 0).getTime() / 1000
    expect(formatLastConnected(yesterday, now)).toBe('11-21 23:59')
    const old = new Date(2025, 11, 31, 8, 7, 0).getTime() / 1000
    expect(formatLastConnected(old, now)).toBe('12-31 08:07')
  })

  it('空值 / 非法值 → "—"', () => {
    expect(formatLastConnected(null, now)).toBe('—')
    expect(formatLastConnected(0, now)).toBe('—')
    expect(formatLastConnected(Number.NaN, now)).toBe('—')
    expect(formatLastConnected(-5, now)).toBe('—')
  })
})
