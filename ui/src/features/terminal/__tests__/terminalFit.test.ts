//! 终端 fit 稳定性单元测试（F5 Task 5a，TDD）。
//!
//! 诊断事实：窗口最大化/还原动画期间 `.terminal-host` 出现 clientWidth=0
//! 的中间帧，FitAddon 在该帧 propose 出约 1 列，term.onResize 立即把退化
//! 尺寸发给 PTY，远端 shell 按 1 列重绘并把逐字竖排固化进 xterm 缓冲。
//! 本测试锁定控制器守卫：
//! - 宿主 0/负/非有限尺寸绝不 fit；
//! - proposeDimensions 缺失/非有限/cols<20/rows<5 绝不 fit；
//! - 通过守卫只调用一次 fit；
//! - schedule 为 trailing debounce（79ms 不触发、80ms 只触发一次）；
//! - dispose 后到点不触发；
//! - 无 proposeDimensions 的旧桩走像素兜底（0 宽不 fit、正常宿主 fit）。

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  TERMINAL_FIT_DEBOUNCE_MS,
  createTerminalFitController,
  type TerminalFitTarget,
} from '../terminalFit'

function target(width: number, height: number): TerminalFitTarget {
  return { clientWidth: width, clientHeight: height }
}

function addon(cols: number, rows: number) {
  return {
    fit: vi.fn(),
    proposeDimensions: vi.fn().mockReturnValue({ cols, rows }),
  }
}

const NORMAL_HOST = target(640, 480)

afterEach(() => {
  vi.useRealTimers()
})

describe('createTerminalFitController.fitNow 尺寸守卫', () => {
  it('宿主 0 宽/0 高 + 任意 propose 尺寸 → 不 fit，返回 false', () => {
    for (const host of [target(0, 480), target(640, 0), target(0, 0)]) {
      const fitAddon = addon(80, 24)
      const controller = createTerminalFitController({ target: host, addon: fitAddon })
      expect(controller.fitNow()).toBe(false)
      expect(fitAddon.proposeDimensions).not.toHaveBeenCalled()
      expect(fitAddon.fit).not.toHaveBeenCalled()
      controller.dispose()
    }
  })

  it('宿主尺寸非有限 → 不 fit', () => {
    const fitAddon = addon(80, 24)
    const controller = createTerminalFitController({
      target: target(Number.NaN, 480),
      addon: fitAddon,
    })
    expect(controller.fitNow()).toBe(false)
    expect(fitAddon.fit).not.toHaveBeenCalled()
  })

  it('propose 缺失/非有限 → 不 fit', () => {
    const missing = {
      fit: vi.fn(),
      proposeDimensions: vi.fn().mockReturnValue(undefined),
    }
    const controller = createTerminalFitController({ target: NORMAL_HOST, addon: missing })
    expect(controller.fitNow()).toBe(false)
    expect(missing.fit).not.toHaveBeenCalled()
    controller.dispose()

    const nonFinite = addon(Number.POSITIVE_INFINITY, 24)
    const controller2 = createTerminalFitController({ target: NORMAL_HOST, addon: nonFinite })
    expect(controller2.fitNow()).toBe(false)
    expect(nonFinite.fit).not.toHaveBeenCalled()
    controller2.dispose()
  })

  it('cols<20 或 rows<5 → 不 fit（1 列/19 列/4 行均拒绝）', () => {
    for (const [cols, rows] of [
      [1, 1],
      [19, 24],
      [80, 4],
    ]) {
      const fitAddon = addon(cols, rows)
      const controller = createTerminalFitController({ target: NORMAL_HOST, addon: fitAddon })
      expect(controller.fitNow()).toBe(false)
      expect(fitAddon.fit).not.toHaveBeenCalled()
      controller.dispose()
    }
    expect(MIN_TERMINAL_COLS).toBe(20)
    expect(MIN_TERMINAL_ROWS).toBe(5)
  })

  it('80×24 + 正常宿主 → 调用一次 fit，返回 true', () => {
    const fitAddon = addon(80, 24)
    const controller = createTerminalFitController({ target: NORMAL_HOST, addon: fitAddon })
    expect(controller.fitNow()).toBe(true)
    expect(fitAddon.proposeDimensions).toHaveBeenCalledTimes(1)
    expect(fitAddon.fit).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('addon.fit 抛出 → 返回 false，不向外冒泡', () => {
    const fitAddon = addon(80, 24)
    fitAddon.fit.mockImplementation(() => {
      throw new Error('not measurable')
    })
    const controller = createTerminalFitController({ target: NORMAL_HOST, addon: fitAddon })
    expect(controller.fitNow()).toBe(false)
    controller.dispose()
  })

  it('proposeDimensions 抛出 → 返回 false，不 fit', () => {
    const fitAddon = addon(80, 24)
    fitAddon.proposeDimensions.mockImplementation(() => {
      throw new Error('renderer not ready')
    })
    const controller = createTerminalFitController({ target: NORMAL_HOST, addon: fitAddon })
    expect(controller.fitNow()).toBe(false)
    expect(fitAddon.fit).not.toHaveBeenCalled()
    controller.dispose()
  })
})

describe('createTerminalFitController.schedule trailing debounce', () => {
  it('连续 schedule 多次：79ms 不触发、80ms 只触发一次', () => {
    vi.useFakeTimers()
    const fitAddon = addon(80, 24)
    const controller = createTerminalFitController({ target: NORMAL_HOST, addon: fitAddon })
    expect(TERMINAL_FIT_DEBOUNCE_MS).toBe(80)

    controller.schedule()
    vi.advanceTimersByTime(40)
    controller.schedule()
    vi.advanceTimersByTime(39) // 距第二次 schedule 39ms
    expect(fitAddon.fit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1) // 距第二次 schedule 40ms（距第一次 80ms）
    expect(fitAddon.fit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(40) // 距第二次 schedule 80ms
    expect(fitAddon.fit).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('到点执行时宿主为 0 宽 → 不 fit（动画中间帧）', () => {
    vi.useFakeTimers()
    const fitAddon = addon(80, 24)
    const host = target(640, 480)
    const controller = createTerminalFitController({ target: host, addon: fitAddon })

    controller.schedule()
    host.clientWidth = 0
    vi.advanceTimersByTime(80)
    expect(fitAddon.fit).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('dispose 后到时不触发，且清空定时器', () => {
    vi.useFakeTimers()
    const fitAddon = addon(80, 24)
    const controller = createTerminalFitController({ target: NORMAL_HOST, addon: fitAddon })
    controller.schedule()
    controller.dispose()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(200)
    expect(fitAddon.fit).not.toHaveBeenCalled()
  })

  it('dispose 后 fitNow 直接返回 false，不再调用 propose/fit', () => {
    const fitAddon = addon(80, 24)
    const controller = createTerminalFitController({ target: NORMAL_HOST, addon: fitAddon })
    expect(controller.fitNow()).toBe(true)
    controller.dispose()
    expect(controller.fitNow()).toBe(false)
    expect(fitAddon.proposeDimensions).toHaveBeenCalledTimes(1)
    expect(fitAddon.fit).toHaveBeenCalledTimes(1)
  })
})

describe('createTerminalFitController 无 proposeDimensions 的兼容分支', () => {
  it('0 宽 → 像素兜底拒绝；正常宿主 → fit 一次', () => {
    const legacyAddon = { fit: vi.fn() }
    const zero = createTerminalFitController({ target: target(0, 480), addon: legacyAddon })
    expect(zero.fitNow()).toBe(false)
    expect(legacyAddon.fit).not.toHaveBeenCalled()
    zero.dispose()

    const normal = createTerminalFitController({ target: target(200, 120), addon: legacyAddon })
    expect(normal.fitNow()).toBe(true)
    expect(legacyAddon.fit).toHaveBeenCalledTimes(1)
    normal.dispose()
  })

  it('宿主小于 32px 像素阈值 → 不 fit', () => {
    const legacyAddon = { fit: vi.fn() }
    for (const host of [target(16, 480), target(640, 16)]) {
      const controller = createTerminalFitController({ target: host, addon: legacyAddon })
      expect(controller.fitNow()).toBe(false)
      controller.dispose()
    }
    expect(legacyAddon.fit).not.toHaveBeenCalled()
  })
})