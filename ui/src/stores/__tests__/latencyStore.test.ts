//! 纯内存 latencyStore 单元测试（Track B B2.3 / I-5）：
//! - classifyLatency 边界值（0, 99, 100, 299, 300, 非法值）；
//! - formatLatencyMs（<=0 -> <1ms，正数四舍五入）；
//! - recordLatency / clearBookmark / pruneMissing / clearAll 纯内存行为；
//! - 严格断言零触碰 window.localStorage。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  classifyLatency,
  formatLatencyMs,
  useLatencyStore,
} from '../latencyStore'

describe('latencyStore（纯内存实测延迟存储）', () => {
  beforeEach(() => {
    useLatencyStore.getState().clearAll()
    window.localStorage.clear()
  })

  afterEach(() => {
    useLatencyStore.getState().clearAll()
    vi.restoreAllMocks()
  })

  it('classifyLatency 精确边界归档：good(<100) / warn(100..299) / slow(>=300)', () => {
    expect(classifyLatency(0)).toBe('good')
    expect(classifyLatency(1)).toBe('good')
    expect(classifyLatency(99)).toBe('good')
    expect(classifyLatency(100)).toBe('warn')
    expect(classifyLatency(299)).toBe('warn')
    expect(classifyLatency(300)).toBe('slow')
    expect(classifyLatency(1250)).toBe('slow')
    // 防御非有限/负数。
    expect(classifyLatency(-10)).toBe('good')
    expect(classifyLatency(Number.NaN)).toBe('good')
  })

  it('formatLatencyMs：<=0 显示 <1ms，其余四舍五入为 Nms', () => {
    expect(formatLatencyMs(0)).toBe('<1ms')
    expect(formatLatencyMs(-3)).toBe('<1ms')
    expect(formatLatencyMs(0.4)).toBe('<1ms')
    expect(formatLatencyMs(1)).toBe('1ms')
    expect(formatLatencyMs(42)).toBe('42ms')
    expect(formatLatencyMs(42.6)).toBe('43ms')
    expect(formatLatencyMs(Number.NaN)).toBe('<1ms')
  })

  it('recordLatency / clearBookmark / pruneMissing / clearAll 纯内存工作且零写 localStorage', () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    useLatencyStore.getState().recordLatency('b1', 42, 'test')
    useLatencyStore.getState().recordLatency('b2', 180, 'connect')
    useLatencyStore.getState().recordLatency('b3', 350, 'test')
    // 忽略无效输入。
    useLatencyStore.getState().recordLatency('', 10, 'test')
    useLatencyStore.getState().recordLatency('b4', -1, 'test')
    useLatencyStore.getState().recordLatency('b5', Number.NaN, 'test')

    const afterRecord = useLatencyStore.getState().samples
    expect(Object.keys(afterRecord).sort()).toEqual(['b1', 'b2', 'b3'])
    expect(afterRecord.b1).toMatchObject({ ms: 42, source: 'test' })
    expect(afterRecord.b2).toMatchObject({ ms: 180, source: 'connect' })
    expect(afterRecord.b3).toMatchObject({ ms: 350, source: 'test' })

    // 清除单个书签样本。
    useLatencyStore.getState().clearBookmark('b2')
    expect(useLatencyStore.getState().samples.b2).toBeUndefined()
    expect(useLatencyStore.getState().samples.b1).toBeDefined()

    // 裁剪已删除的书签样本。
    useLatencyStore.getState().pruneMissing(['b1'])
    expect(Object.keys(useLatencyStore.getState().samples)).toEqual(['b1'])

    // 锁屏/锁库清零。
    useLatencyStore.getState().clearAll()
    expect(useLatencyStore.getState().samples).toEqual({})

    // 全程零触碰 localStorage。
    expect(setItemSpy).not.toHaveBeenCalled()
    expect(window.localStorage.length).toBe(0)
  })
})
