//! 传输数值与时间格式化纯函数测试（M2a Task 5/7；F2 Task 2 完成时间）：
//! 字节与速率文本供队列抽屉（Task 10）消费；修改时间为完整日期（同日
//! MM-DD HH:mm，跨年 YYYY-MM-DD HH:mm），完成时间为 YYYY-MM-DD HH:mm，
//! 边界（0/负数/非数/缺失）全部覆盖。

import { describe, expect, it } from 'vitest'
import {
  formatBytes,
  formatFinishedAt,
  formatRemoteMtime,
  formatSpeed,
} from '../format'

describe('formatBytes', () => {
  it('0 与非法值显示 0 B', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(-1)).toBe('0 B')
    expect(formatBytes(Number.NaN)).toBe('0 B')
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B')
  })

  it('小于 1 KB 按整字节显示', () => {
    expect(formatBytes(1)).toBe('1 B')
    expect(formatBytes(999)).toBe('999 B')
    expect(formatBytes(1023)).toBe('1023 B')
  })

  it('1024 进制进位；整数值省略小数位，非整数保留一位', () => {
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(1024 * 1024)).toBe('1 MB')
    expect(formatBytes(1024 * 1024 * 1.5)).toBe('1.5 MB')
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1 GB')
    expect(formatBytes(1024 ** 4)).toBe('1 TB')
    expect(formatBytes(1024 ** 5)).toBe('1 PB')
  })

  it('超过最大单位仍以 PB 表示（不引入新单位）', () => {
    expect(formatBytes(1024 ** 6)).toBe('1024 PB')
    expect(formatBytes(Number.MAX_SAFE_INTEGER)).toBe('8 PB')
  })
})

describe('formatSpeed', () => {
  it('速率 = 字节文本 + /s', () => {
    expect(formatSpeed(0)).toBe('0 B/s')
    expect(formatSpeed(512)).toBe('512 B/s')
    expect(formatSpeed(1536)).toBe('1.5 KB/s')
    expect(formatSpeed(1024 * 1024 * 2)).toBe('2 MB/s')
  })

  it('非法值回退 0 B/s', () => {
    expect(formatSpeed(Number.NaN)).toBe('0 B/s')
    expect(formatSpeed(-5)).toBe('0 B/s')
  })
})

describe('formatRemoteMtime', () => {
  const now = new Date(2026, 10, 22, 12, 0, 0).getTime() // 2026-11-22 12:00

  it('同年显示完整月日与时刻（不依赖"今日"判断）', () => {
    const today = new Date(2026, 10, 22, 9, 5, 0).getTime() / 1000
    expect(formatRemoteMtime(today, now)).toBe('11-22 09:05')
    const sameYear = new Date(2026, 0, 1, 0, 0, 0).getTime() / 1000
    expect(formatRemoteMtime(sameYear, now)).toBe('01-01 00:00')
  })

  it('跨年补年份（YYYY-MM-DD HH:mm）', () => {
    const lastYear = new Date(2025, 11, 31, 8, 7, 0).getTime() / 1000
    expect(formatRemoteMtime(lastYear, now)).toBe('2025-12-31 08:07')
  })

  it('缺失 / 非法值 → "—"', () => {
    expect(formatRemoteMtime(undefined, now)).toBe('—')
    expect(formatRemoteMtime(null, now)).toBe('—')
    expect(formatRemoteMtime(0, now)).toBe('—')
    expect(formatRemoteMtime(Number.NaN, now)).toBe('—')
    expect(formatRemoteMtime(-5, now)).toBe('—')
  })
})

describe('formatFinishedAt', () => {
  it('Unix 毫秒 → 本地时区 YYYY-MM-DD HH:mm', () => {
    expect(formatFinishedAt(new Date(2026, 4, 20, 10, 30).getTime())).toBe(
      '2026-05-20 10:30',
    )
    expect(formatFinishedAt(new Date(2026, 0, 2, 3, 4).getTime())).toBe(
      '2026-01-02 03:04',
    )
  })

  it('缺失 / 非正 / 非法值 → "—"', () => {
    expect(formatFinishedAt(undefined)).toBe('—')
    expect(formatFinishedAt(null)).toBe('—')
    expect(formatFinishedAt(0)).toBe('—')
    expect(formatFinishedAt(-1)).toBe('—')
    expect(formatFinishedAt(Number.NaN)).toBe('—')
    expect(formatFinishedAt(Number.POSITIVE_INFINITY)).toBe('—')
  })
})
