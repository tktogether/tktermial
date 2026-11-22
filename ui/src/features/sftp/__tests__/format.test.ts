//! 传输数值格式化纯函数测试（M2a Task 5）：字节与速率文本供队列抽屉
//! （Task 10）消费；边界（0/负数/非数/进位/单位封顶）全部覆盖。

import { describe, expect, it } from 'vitest'
import { formatBytes, formatSpeed } from '../format'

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
