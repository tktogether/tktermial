//! 鼠标晃动高亮信标（F4）测试：
//! - detectShake 参数边界（design F4 各方向正反例）：
//!   · 反转次数：≥4 触发、3 不触发（水平轴 dx 符号变化计数）；
//!   · 速度：单段 >1.5px/ms 且幅度 >8px 才算快段；恰在边界（=1.5、=8）不算；
//!   · 窗口：段必须落在最新样本前 500ms 内（含边界恰好 500ms，超出不计）；
//!   · 组合：仅快段无反转、仅反转无快段、纯纵向移动均不触发；
//!   · dt≤0 的段跳过速度判定（除零/时钟回退守卫）；
//!   · 缓冲 ≤12：pushShakeSample 超出丢弃最旧。
//! - 信标生命周期（vi.useFakeTimers + 手动派发 pointermove + 手动 rAF）：
//!   触发→显示→跟随（translate3d）→超时 1200ms 淡出（元素常驻 DOM）→
//!   持续晃动刷新计时；
//! - 首次提示只显示一次：无标记键时首次触发显示、4s 自动消失、写键后
//!   再触发不显示；预置标记键同样不显示；
//! - 开关 off 时不响应晃动；运行中关闭立即隐藏并清缓冲；
//! - 卸载清理：removeEventListener + 取消在途 rAF；
//! - CSS 层级：层 z-index 30（低于 .overlay-backdrop 40）、pointer-events:none、
//!   圆环 token 化描边与 200ms 过渡。

import { act, cleanup, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CursorBeacon, {
  BEACON_CENTER_OFFSET_PX,
  BEACON_HIDE_DELAY_MS,
  BEACON_SIZE_PX,
  detectShake,
  HINT_VISIBLE_MS,
  pushShakeSample,
  SHAKE_MIN_AMPLITUDE_PX,
  SHAKE_MIN_REVERSALS,
  SHAKE_MIN_SPEED_PX_PER_MS,
  SHAKE_SAMPLE_BUFFER_MAX,
  SHAKE_WINDOW_MS,
  type ShakeSample,
} from '../CursorBeacon'
import {
  CURSOR_HINT_SEEN_STORAGE_KEY,
  CURSOR_HIGHLIGHT_STORAGE_KEY,
  DEFAULT_CURSOR_HIGHLIGHT,
  useCursorHighlightSettings,
} from '../cursorHighlightSettings'
import '../../../i18n'

// —— detectShake 样本构造（纯函数，直接调用） ——

/** 晃动检测样本构造器：从 (0,0)/t=1000 起按段累加。 */
function buildSamples(
  moves: { dx: number; dy?: number; dt: number }[],
): ShakeSample[] {
  let x = 0
  let y = 0
  let t = 1000
  const out: ShakeSample[] = [{ t, x, y }]
  for (const move of moves) {
    x += move.dx
    y += move.dy ?? 0
    t += move.dt
    out.push({ t, x, y })
  }
  return out
}

/** 快速左右晃动段（30px/12ms = 2.5px/ms > 1.5、30px > 8）。 */
function fastLR(count: number): { dx: number; dt: number }[] {
  return Array.from({ length: count }, (_unused, index) => ({
    dx: index % 2 === 0 ? -30 : 30,
    dt: 12,
  }))
}

describe('detectShake 晃动判定参数边界', () => {
  it('正例：5 段快速左右（4 次反转）全部在窗口内 → 触发', () => {
    expect(detectShake(buildSamples(fastLR(SHAKE_MIN_REVERSALS + 1)))).toBe(true)
  })

  it('反转不足：4 段（3 次反转）即使全部为快段也不触发', () => {
    expect(detectShake(buildSamples(fastLR(SHAKE_MIN_REVERSALS)))).toBe(false)
  })

  it('速度边界：单段恰为 1.5px/ms 不算快段，略高于阈值算', () => {
    // 12px/8ms = 1.5 恰在阈值（严格大于才计入）→ 无快段，即便 4 次反转。
    const atBoundary = buildSamples(
      Array.from({ length: 5 }, (_unused, index) => ({
        dx: index % 2 === 0 ? -12 : 12,
        dt: 8,
      })),
    )
    expect(detectShake(atBoundary)).toBe(false)
    // 12.1px/8ms ≈ 1.51 > 1.5 → 快段成立。
    const above = buildSamples(
      Array.from({ length: 5 }, (_unused, index) => ({
        dx: index % 2 === 0 ? -12.1 : 12.1,
        dt: 8,
      })),
    )
    expect(detectShake(above)).toBe(true)
  })

  it('幅度边界：单段恰为 8px 不算快段，略大于阈值算', () => {
    // 8px/4ms = 2px/ms 速度达标，但幅度恰为 8（严格大于才计入）。
    const atBoundary = buildSamples(
      Array.from({ length: 5 }, (_unused, index) => ({
        dx: index % 2 === 0 ? -SHAKE_MIN_AMPLITUDE_PX : SHAKE_MIN_AMPLITUDE_PX,
        dt: 4,
      })),
    )
    expect(detectShake(atBoundary)).toBe(false)
    const above = buildSamples(
      Array.from({ length: 5 }, (_unused, index) => ({
        dx: index % 2 === 0 ? -8.5 : 8.5,
        dt: 4,
      })),
    )
    expect(detectShake(above)).toBe(true)
  })

  it('窗口边界：段跨度恰为 500ms 全部计入（含边界）；超出 1ms 丢最早段', () => {
    // 快段需 dt=100ms 时 dist>150px：取 ±160（速度 1.6 > 1.5）。
    // 5 段 × 100ms = 500ms：最早样本恰在窗口边界（t >= 最新-500 含边界）。
    const inclusive = buildSamples(
      Array.from({ length: 5 }, (_unused, index) => ({
        dx: index % 2 === 0 ? -160 : 160,
        dt: 100,
      })),
    )
    expect(detectShake(inclusive)).toBe(true)
    // 末段 101ms（跨度 501ms）：最早样本落在窗口外 1ms → 窗口内只剩
    // 4 段（3 反转），不再触发。
    const exclusive = buildSamples([
      { dx: -160, dt: 100 },
      { dx: 160, dt: 100 },
      { dx: -160, dt: 100 },
      { dx: 160, dt: 100 },
      { dx: -160, dt: 101 },
    ])
    expect(detectShake(exclusive)).toBe(false)
  })

  it('组合反例：仅快段无反转（单向快移）不触发；仅反转无快段（慢速摆动）不触发', () => {
    const straightFast = buildSamples(
      Array.from({ length: 6 }, () => ({ dx: 30, dt: 12 })),
    )
    expect(detectShake(straightFast)).toBe(false)
    // 8px/100ms = 0.08px/ms：反转 4 次但无快段（幅度 8 也不严格大于阈值）。
    const slowLR = buildSamples(
      Array.from({ length: 5 }, (_unused, index) => ({
        dx: index % 2 === 0 ? -8 : 8,
        dt: 100,
      })),
    )
    expect(detectShake(slowLR)).toBe(false)
  })

  it('纵向移动：dx 恒为 0（上下快移）不触发（左右晃动语义）', () => {
    const vertical = buildSamples(
      Array.from({ length: 6 }, (_unused, index) => ({
        dx: 0,
        dy: index % 2 === 0 ? -30 : 30,
        dt: 12,
      })),
    )
    expect(detectShake(vertical)).toBe(false)
  })

  it('dt≤0 守卫：零间隔段不参与速度判定（除零不误判为快段）', () => {
    // 全部段 dt=0：若未守卫，dist/0=Infinity 会误判快段 → 应为 false。
    const zeroDt = buildSamples(
      Array.from({ length: 5 }, (_unused, index) => ({
        dx: index % 2 === 0 ? -30 : 30,
        dt: 0,
      })),
    )
    expect(detectShake(zeroDt)).toBe(false)
  })

  it('样本不足：空缓冲/单样本不触发', () => {
    expect(detectShake([])).toBe(false)
    expect(detectShake([{ t: 1000, x: 5, y: 5 }])).toBe(false)
  })

  it('pushShakeSample：缓冲 ≤12，超出丢弃最旧', () => {
    let buffer: ShakeSample[] = []
    for (let index = 0; index < 15; index += 1) {
      buffer = pushShakeSample(buffer, { t: index, x: index, y: 0 })
      expect(buffer.length).toBeLessThanOrEqual(SHAKE_SAMPLE_BUFFER_MAX)
    }
    expect(buffer).toHaveLength(SHAKE_SAMPLE_BUFFER_MAX)
    expect(buffer[0]?.t).toBe(3)
    expect(buffer[SHAKE_SAMPLE_BUFFER_MAX - 1]?.t).toBe(14)
  })

  it('阈值常量为 design F4 固定值（防止无意调整）', () => {
    expect(SHAKE_WINDOW_MS).toBe(500)
    expect(SHAKE_MIN_REVERSALS).toBe(4)
    expect(SHAKE_MIN_SPEED_PX_PER_MS).toBe(1.5)
    expect(SHAKE_MIN_AMPLITUDE_PX).toBe(8)
    expect(SHAKE_SAMPLE_BUFFER_MAX).toBe(12)
    expect(BEACON_SIZE_PX).toBe(44)
    expect(BEACON_CENTER_OFFSET_PX).toBe(22)
    expect(BEACON_HIDE_DELAY_MS).toBe(1200)
    expect(HINT_VISIBLE_MS).toBe(4000)
  })
})

// —— 信标组件生命周期（jsdom + 手动 rAF + fake timers） ——

/** rAF 测试替身：手动调度，flushRaf 逐个执行。 */
let rafQueue: Map<number, (time: number) => void>
let rafNextId: number
const cancelRafMock = vi.fn((id: number) => {
  rafQueue.delete(id)
})

/** 样本时间钟（组件读 event.timeStamp；测试用 defineProperty 注入确定值）。 */
let clock = 0

function installRafStub(): void {
  rafQueue = new Map()
  rafNextId = 0
  vi.stubGlobal(
    'requestAnimationFrame',
    (callback: (time: number) => void): number => {
      rafNextId += 1
      rafQueue.set(rafNextId, callback)
      return rafNextId
    },
  )
  vi.stubGlobal('cancelAnimationFrame', cancelRafMock)
}

/** 执行全部在途 rAF 回调（清空队列，避免级联重排）。 */
function flushRaf(): void {
  const entries = [...rafQueue.entries()]
  rafQueue.clear()
  for (const [, callback] of entries) callback(0)
}

/** 派发 pointermove（注入确定性 timeStamp），不 flush。 */
function dispatchPointerMove(x: number, y: number, dt = 12): void {
  clock += dt
  const event = new MouseEvent('pointermove', {
    bubbles: true,
    clientX: x,
    clientY: y,
  })
  Object.defineProperty(event, 'timeStamp', { value: clock })
  window.dispatchEvent(event)
}

/** 派发 + 处理一帧（act 包裹：processFrame 内有 setState）。 */
function moveAndFlush(x: number, y: number, dt = 12): void {
  act(() => {
    dispatchPointerMove(x, y, dt)
    flushRaf()
  })
}

/** 一次完整晃动手势：6 次快速反向移动（5 段 ≥4 反转），默认结束在原位。 */
function shakeGesture(startX = 400, startY = 300): { x: number; y: number } {
  let x = startX
  let y = startY
  for (const dx of [-30, 30, -30, 30, -30, 30]) {
    x += dx
    moveAndFlush(x, y)
  }
  return { x, y }
}

beforeEach(() => {
  window.localStorage.clear()
  useCursorHighlightSettings.setState({ enabled: DEFAULT_CURSOR_HIGHLIGHT })
  // 假定时器只伪造时间类 API。注意：vitest 默认连 requestAnimationFrame
  // 一起伪造（sinon 假体会覆盖 window.requestAnimationFrame，使组件的帧
  // 回调落进假时钟而非本测试的手动队列）；rAF 必须显式排除，改由
  // installRafStub 的测试替身手动调度、flushRaf 逐帧执行保证确定性。
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'setImmediate',
      'clearImmediate',
      'Date',
    ],
  })
  installRafStub()
  clock = 0
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('CursorBeacon 信标生命周期', () => {
  it('初始渲染：浮层 aria-hidden、信标未激活、提示未显示', () => {
    render(<CursorBeacon />)
    const layer = screen.getByTestId('cursor-beacon')
    const ring = screen.getByTestId('cursor-beacon-ring')
    const hint = screen.getByTestId('cursor-beacon-hint')
    expect(layer.getAttribute('aria-hidden')).toBe('true')
    expect(ring.classList.contains('is-active')).toBe(false)
    expect(hint.classList.contains('is-visible')).toBe(false)
  })

  it('触发→显示→跟随：晃动后激活，transform 按光标定位（x-22/y-22）', () => {
    render(<CursorBeacon />)
    const ring = screen.getByTestId('cursor-beacon-ring')
    const hint = screen.getByTestId('cursor-beacon-hint')
    const end = shakeGesture()
    expect(ring.classList.contains('is-active')).toBe(true)
    // 提示随首次触发出现（标记键写入）。
    expect(hint.classList.contains('is-visible')).toBe(true)
    expect(window.localStorage.getItem(CURSOR_HINT_SEEN_STORAGE_KEY)).toBe('1')
    // 跟随光标：translate3d(x-22, y-22, 0)（jsdom 序列化将 z 归一为 0px）。
    expect(ring.style.transform).toBe(
      `translate3d(${end.x - BEACON_CENTER_OFFSET_PX}px, ${end.y - BEACON_CENTER_OFFSET_PX}px, 0px)`,
    )
    // 提示在信标下方水平居中（x-110, y+30）。
    expect(hint.style.transform).toBe(
      `translate3d(${end.x - 110}px, ${end.y + 30}px, 0px)`,
    )
  })

  it('超时淡出：停止晃动 1200ms 后移除激活类，元素常驻 DOM', () => {
    render(<CursorBeacon />)
    const ring = screen.getByTestId('cursor-beacon-ring')
    shakeGesture()
    expect(ring.classList.contains('is-active')).toBe(true)
    act(() => {
      vi.advanceTimersByTime(BEACON_HIDE_DELAY_MS)
    })
    expect(ring.classList.contains('is-active')).toBe(false)
    // 淡出仅 opacity 过渡：元素不离开 DOM（display 不移除）。
    expect(screen.getByTestId('cursor-beacon-ring')).toBe(ring)
  })

  it('持续晃动刷新计时：窗口内再次触发则不淡出', () => {
    render(<CursorBeacon />)
    const ring = screen.getByTestId('cursor-beacon-ring')
    shakeGesture()
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    // 仍在激活态时继续晃动：计时刷新。
    shakeGesture()
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(ring.classList.contains('is-active')).toBe(true)
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(ring.classList.contains('is-active')).toBe(false)
  })

  it('首次提示只显示一次：写标记键后再次触发不显示', () => {
    render(<CursorBeacon />)
    const hint = screen.getByTestId('cursor-beacon-hint')
    shakeGesture()
    expect(hint.classList.contains('is-visible')).toBe(true)
    act(() => {
      vi.advanceTimersByTime(HINT_VISIBLE_MS)
    })
    expect(hint.classList.contains('is-visible')).toBe(false)
    // 再次触发（信标重新激活）：提示不再出现。
    shakeGesture()
    expect(screen.getByTestId('cursor-beacon-ring').classList.contains('is-active')).toBe(true)
    expect(hint.classList.contains('is-visible')).toBe(false)
  })

  it('首次提示：预置标记键后首次触发也不显示', () => {
    window.localStorage.setItem(CURSOR_HINT_SEEN_STORAGE_KEY, '1')
    render(<CursorBeacon />)
    shakeGesture()
    expect(screen.getByTestId('cursor-beacon-ring').classList.contains('is-active')).toBe(true)
    expect(screen.getByTestId('cursor-beacon-hint').classList.contains('is-visible')).toBe(false)
  })

  it('提示文案走 i18n（cursorBeacon.hint）', () => {
    render(<CursorBeacon />)
    expect(screen.getByTestId('cursor-beacon-hint').textContent).toBe(
      '连续晃动鼠标可高亮指针位置',
    )
  })
})

describe('CursorBeacon 开关', () => {
  it('开关 off：不响应晃动（监听不挂载），开启后恢复', () => {
    render(<CursorBeacon />)
    act(() => {
      useCursorHighlightSettings.getState().setEnabled(false)
    })
    expect(window.localStorage.getItem(CURSOR_HIGHLIGHT_STORAGE_KEY)).toBe('off')
    shakeGesture()
    expect(screen.getByTestId('cursor-beacon-ring').classList.contains('is-active')).toBe(false)
    act(() => {
      useCursorHighlightSettings.getState().setEnabled(true)
    })
    shakeGesture()
    expect(screen.getByTestId('cursor-beacon-ring').classList.contains('is-active')).toBe(true)
  })

  it('运行中关闭：立即隐藏信标与提示并清空缓冲（重开后需重新积累）', () => {
    render(<CursorBeacon />)
    const ring = screen.getByTestId('cursor-beacon-ring')
    const hint = screen.getByTestId('cursor-beacon-hint')
    shakeGesture()
    expect(ring.classList.contains('is-active')).toBe(true)
    act(() => {
      useCursorHighlightSettings.getState().setEnabled(false)
    })
    expect(ring.classList.contains('is-active')).toBe(false)
    expect(hint.classList.contains('is-visible')).toBe(false)
    // 重开后缓冲已清：单个移动不足以判定晃动。
    act(() => {
      useCursorHighlightSettings.getState().setEnabled(true)
    })
    moveAndFlush(500, 400)
    expect(ring.classList.contains('is-active')).toBe(false)
  })
})

describe('CursorBeacon 卸载清理', () => {
  it('卸载移除 pointermove 监听并取消在途 rAF', () => {
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const { unmount } = render(<CursorBeacon />)
    // 在途 rAF：派发但不 flush，卸载应取消该帧。
    act(() => {
      dispatchPointerMove(10, 10)
    })
    unmount()
    expect(removeSpy).toHaveBeenCalledWith('pointermove', expect.any(Function))
    expect(cancelRafMock).toHaveBeenCalledTimes(1)
    expect(rafQueue.size).toBe(0)
  })
})

describe('CursorBeacon CSS 层级与样式 token', () => {
  /** 读取 components.css 中指定选择器的规则体（去注释后匹配）。 */
  function cssRule(selector: string): string {
    const styles = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
      'utf-8',
    ).replace(/\/\*[\s\S]*?\*\//g, '')
    for (const match of styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = match[1].split(',').map((entry) => entry.trim())
      if (selectors.includes(selector)) return match[2]
    }
    throw new Error(`CSS rule not found: ${selector}`)
  }

  it('浮层 z-index 30：低于对话框栈（overlay-backdrop 40），不拦截输入', () => {
    const layer = cssRule('.cursor-beacon-layer')
    expect(layer).toContain('position: fixed')
    expect(layer).toContain('z-index: 30')
    expect(layer).toContain('pointer-events: none')
    const backdrop = cssRule('.overlay-backdrop')
    const backdropZ = /z-index:\s*(\d+)/.exec(backdrop)?.[1]
    expect(Number(backdropZ)).toBeGreaterThan(30)
  })

  it('圆环 44px、accent 描边、accent 8% 填充、200ms opacity 过渡', () => {
    const ring = cssRule('.cursor-beacon-ring')
    expect(ring).toContain(`width: ${BEACON_SIZE_PX}px`)
    expect(ring).toContain(`height: ${BEACON_SIZE_PX}px`)
    expect(ring).toContain('border: 2px solid var(--accent)')
    expect(ring).toContain('color-mix(in srgb, var(--accent) 8%, transparent)')
    expect(ring).toContain('transition: opacity 200ms ease-out')
    const hint = cssRule('.cursor-beacon-hint')
    expect(hint).toContain('transition: opacity 200ms ease-out')
    expect(hint).toContain('pointer-events: none')
  })
})
