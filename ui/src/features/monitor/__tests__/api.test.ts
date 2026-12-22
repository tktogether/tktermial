import { describe, expect, it } from 'vitest'
import { diskLevelClass, formatBytes, formatLoad, formatPercent, formatRate } from '../api'

describe('monitor api 纯格式化函数', () => {
  it('formatBytes 处理边界与非法值', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(1024)).toBe('1.00 KiB')
    expect(formatBytes(15 * 1024)).toBe('15.0 KiB')
    expect(formatBytes(200 * 1024)).toBe('200 KiB')
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GiB')
    expect(formatBytes(-1)).toBe('—')
    expect(formatBytes(Number.NaN)).toBe('—')
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('—')
  })

  it('formatRate / formatPercent / formatLoad 边界正确', () => {
    expect(formatRate(0)).toBe('0 B/s')
    expect(formatRate(2048)).toBe('2.00 KiB/s')
    expect(formatRate(Number.NaN)).toBe('—')

    expect(formatPercent(0)).toBe('0.0%')
    expect(formatPercent(45.67)).toBe('45.7%')
    expect(formatPercent(120)).toBe('100.0%')
    expect(formatPercent(-5)).toBe('0.0%')
    expect(formatPercent(Number.NaN)).toBe('—')

    expect(formatLoad(0.5)).toBe('0.50')
    expect(formatLoad(-1)).toBe('—')
    expect(formatLoad(Number.NaN)).toBe('—')
  })

  it('diskLevelClass 准确分级 75 / 90 阈值', () => {
    expect(diskLevelClass(0)).toBe('ok')
    expect(diskLevelClass(74.9)).toBe('ok')
    expect(diskLevelClass(75)).toBe('warn')
    expect(diskLevelClass(89.9)).toBe('warn')
    expect(diskLevelClass(90)).toBe('danger')
    expect(diskLevelClass(100)).toBe('danger')
    expect(diskLevelClass(Number.NaN)).toBe('ok')
  })
})
