//! TerminalView resize 接线回归（F5 Task 5a R1 / I1）。
//!
//! 单元层（terminalFit.test.ts）已锁定控制器守卫；本文件锁定组件接线，
//! 防止后续改动绕过控制器或漏掉卸载清理：
//! 1) proposeDimensions 退化为 1×1 时，初始绑定后不得调用 fitAddon.fit()，
//!    也不得向 PTY 发送 session_resize；
//! 2) term.onResize 第二道守卫：1×1 / 19×24 / 80×4 不发 session_resize，
//!    80×24 只发一次；
//! 3) 绑定后 window resize 触发 debounce，立即卸载后定时器必须被清掉
//!    （fitController.dispose 接线）；
//! 4) ResizeObserver 路径：debounce 到期后的 fit 仍走控制器守卫；
//! 5) repaint 恢复路径（rAF 同步桩）：fitNow 守卫同样生效。
//! 另覆盖 M5：首帧 fit 未改变 xterm 尺寸（不触发 onResize）时，绑定确认后
//! 仍补发一次初始 session_resize，保证首个 PTY 与 xterm 列行一致。
//!
//! 桩行为对齐真实 xterm：FitAddon.fit() 用当前 proposeDimensions 结果同步
//! 更新 Terminal 实例的 cols/rows 并调用其记录的 onResize（等价
//! term.resize）；尺寸相同时不触发（真实 FitAddon 在 rows/cols 未变时提前
//! 返回）。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import TerminalView from '../TerminalView'
import { repaintAfterRestore } from '../../../platform/terminalRestore'
import '../../../i18n'

// 桩共享状态经 vi.hoisted 提供，供 hoisted 的 vi.mock 工厂安全引用。
const harness = vi.hoisted(() => ({
  /** 当前 proposeDimensions 结果（undefined 模拟渲染器未就绪）。 */
  proposed: { cols: 1, rows: 1 } as { cols: number; rows: number } | undefined,
  /** FitAddon.fit 实际执行次数（守卫断言）。 */
  fit: vi.fn(),
  /** Terminal 初始列/行（构造时写入实例；M5 初始尺寸用例读取）。 */
  cols: 80,
  rows: 24,
  /** 当前 Terminal 实例引用（FitAddon.fit 同步更新实例 cols/rows）。 */
  terminal: null as { cols: number; rows: number } | null,
  /** Terminal.onResize 登记的回调（手动触发守卫用例）。 */
  onResize: null as ((size: { cols: number; rows: number }) => void) | null,
  /** ResizeObserver 桩登记的观察回调。 */
  observerCallbacks: [] as ResizeObserverCallback[],
  /** `.terminal-host` 的模拟可测尺寸（jsdom 无布局）。 */
  hostWidth: 640,
  hostHeight: 480,
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    /** 与真实 FitAddon 0.11.0 同名 API：渲染器未就绪时返回 undefined。 */
    proposeDimensions = (): { cols: number; rows: number } | undefined => harness.proposed
    fit = (): void => {
      harness.fit()
      const proposed = harness.proposed
      const terminal = harness.terminal
      if (proposed === undefined || terminal === null) return
      // 真实 FitAddon：rows/cols 未变化时提前返回，不 resize、不触发 onResize。
      if (proposed.cols === terminal.cols && proposed.rows === terminal.rows) return
      terminal.cols = proposed.cols
      terminal.rows = proposed.rows
      harness.onResize?.({ cols: proposed.cols, rows: proposed.rows })
    }
    dispose = vi.fn()
  },
}))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = harness.cols
    rows = harness.rows
    options: Record<string, unknown> = {}
    constructor() {
      // FitAddon 桩通过 harness.terminal 同步更新实例尺寸（保真 term.resize）。
      harness.terminal = this
    }
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = (handler: (size: { cols: number; rows: number }) => void) => {
      harness.onResize = handler
      return { dispose: vi.fn() }
    }
    attachCustomKeyEventHandler = vi.fn()
    hasSelection = vi.fn().mockReturnValue(false)
    getSelection = vi.fn().mockReturnValue('')
    clearSelection = vi.fn()
    refresh = vi.fn()
    dispose = vi.fn()
  },
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

/** 与 src-tauri SessionKind::Ssh 的 serde 外部标签序列化一致。 */
const SSH_KIND = { Ssh: { bookmark_id: '3f9d1c7e-8a4b-4c2d-9e0f-1a2b3c4d5e6f' } }

/** 手动触发 Terminal.onResize（模拟 term.resize 回调）。 */
function fireOnResize(cols: number, rows: number): void {
  const handler = harness.onResize
  if (handler === null) throw new Error('Terminal.onResize 尚未登记')
  handler({ cols, rows })
}

/** 触发当前挂载登记的全部 ResizeObserver 回调（act 内调用）。 */
function triggerResizeObservers(): void {
  for (const callback of harness.observerCallbacks) {
    callback([], {} as ResizeObserver)
  }
}

/** session_resize 调用（按 id/cols/rows 断言，不混入 attach 等其他命令）。 */
function resizeCalls(): unknown[][] {
  return invokeMock.mock.calls.filter(([command]) => command === 'session_resize')
}

/** 渲染并等待会话绑定完成（attach 闸门放行 = 尺寸通路已接线）。 */
async function renderAttached() {
  const view = render(<TerminalView sessionId="7" kind={SSH_KIND} onClose={vi.fn()} />)
  await waitFor(() => {
    expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
  })
  return view
}

const originalClientWidth = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'clientWidth',
)
const originalClientHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'clientHeight',
)

beforeAll(() => {
  // jsdom 无布局：仅 `.terminal-host` 返回可测尺寸，其余元素保持 0。
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('terminal-host') ? harness.hostWidth : 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('terminal-host') ? harness.hostHeight : 0
    },
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        harness.observerCallbacks.push(callback)
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  )
  // jsdom 的 canvas getContext 未实现；固定返回 null 使渲染器回退 DOM。
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

afterAll(() => {
  if (originalClientWidth === undefined) {
    Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
  } else {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth)
  }
  if (originalClientHeight === undefined) {
    Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
  } else {
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight)
  }
})

beforeEach(() => {
  harness.proposed = { cols: 1, rows: 1 }
  harness.fit.mockClear()
  harness.cols = 80
  harness.rows = 24
  harness.terminal = null
  harness.onResize = null
  harness.observerCallbacks.length = 0
  harness.hostWidth = 640
  harness.hostHeight = 480
  invokeMock.mockReset()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockReset()
  listenMock.mockImplementation(async () => () => {})
})

afterEach(() => {
  cleanup()
})

describe('I1 初始绑定：退化 propose 不 fit、不发 session_resize', () => {
  it('proposeDimensions 1×1 + 宿主非零 → fitAddon.fit 不调用，无 session_resize', async () => {
    // Terminal 当前也只有 1×1：M5 初始尺寸守卫同样拒绝，隔离本用例目标。
    harness.proposed = { cols: 1, rows: 1 }
    harness.cols = 1
    harness.rows = 1
    await renderAttached()

    expect(harness.fit).not.toHaveBeenCalled()
    expect(resizeCalls()).toHaveLength(0)
  })
})

describe('I1 term.onResize 第二道守卫', () => {
  it('1×1 / 19×24 / 80×4 不发 session_resize；80×24 只发一次', async () => {
    // 渲染器未就绪（propose 不可用）→ 首帧不 fit；终端保持 80×24，M5
    // 会补发一次初始尺寸，先清空再验证守卫。
    harness.proposed = undefined
    harness.cols = 80
    harness.rows = 24
    await renderAttached()
    expect(harness.fit).not.toHaveBeenCalled()
    invokeMock.mockClear()

    fireOnResize(1, 1)
    fireOnResize(19, 24)
    fireOnResize(80, 4)
    expect(resizeCalls()).toHaveLength(0)

    fireOnResize(80, 24)
    expect(resizeCalls()).toEqual([['session_resize', { id: 7, cols: 80, rows: 24 }]])
  })
})

describe('I1 卸载清理：debounce 定时器不得在 dispose 后触发 fit', () => {
  it('window resize 后立即卸载，等待 >80ms 不再调用 fit', async () => {
    harness.proposed = { cols: 80, rows: 24 }
    harness.cols = 80
    harness.rows = 24
    const view = await renderAttached()
    // 初始 fit 走控制器（propose 合法）已调用一次；清空后验证泄漏。
    expect(harness.fit).toHaveBeenCalledTimes(1)
    harness.fit.mockClear()

    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    view.unmount()

    // 超过 80ms debounce：若 fitController.dispose 未接线，定时器会触发 fit。
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(harness.fit).not.toHaveBeenCalled()
  })
})

describe('I1 ResizeObserver 路径：debounce 后的 fit 仍走控制器守卫', () => {
  it('退化 propose 触发 RO → 不 fit/不 resize；恢复合法后只 fit 一次并发送预期尺寸', async () => {
    harness.proposed = { cols: 80, rows: 24 }
    harness.cols = 80
    harness.rows = 24
    await renderAttached()
    expect(harness.fit).toHaveBeenCalledTimes(1)
    harness.fit.mockClear()
    invokeMock.mockClear()

    // 退化尺寸：RO → schedule → 80ms 后 fitNow 必须拒绝。
    harness.proposed = { cols: 1, rows: 1 }
    act(() => {
      triggerResizeObservers()
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(harness.fit).not.toHaveBeenCalled()
    expect(resizeCalls()).toHaveLength(0)

    // 恢复合法尺寸：RO 再次触发，debounce 只 fit 一次，并发送新尺寸。
    harness.proposed = { cols: 100, rows: 30 }
    act(() => {
      triggerResizeObservers()
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(harness.fit).toHaveBeenCalledTimes(1)
    expect(resizeCalls()).toEqual([['session_resize', { id: 7, cols: 100, rows: 30 }]])
  })
})

describe('I1 repaint 恢复路径：fitNow 守卫', () => {
  it('rAF 同步执行；退化 propose 不 fit/不 resize，合法 propose fit 一次', async () => {
    harness.proposed = { cols: 80, rows: 24 }
    harness.cols = 80
    harness.rows = 24
    await renderAttached()
    harness.fit.mockClear()
    invokeMock.mockClear()

    const originalRaf = globalThis.requestAnimationFrame
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0)
      return 0
    })
    try {
      harness.proposed = { cols: 1, rows: 1 }
      repaintAfterRestore()
      expect(harness.fit).not.toHaveBeenCalled()
      expect(resizeCalls()).toHaveLength(0)

      harness.proposed = { cols: 100, rows: 30 }
      repaintAfterRestore()
      expect(harness.fit).toHaveBeenCalledTimes(1)
      expect(resizeCalls()).toEqual([['session_resize', { id: 7, cols: 100, rows: 30 }]])
    } finally {
      vi.stubGlobal('requestAnimationFrame', originalRaf)
    }
  })
})

describe('M5 初始 PTY 尺寸', () => {
  it('fit 未改变尺寸（无 onResize）→ 绑定后补发一次当前 80×24', async () => {
    harness.proposed = { cols: 80, rows: 24 }
    harness.cols = 80
    harness.rows = 24
    await renderAttached()

    // 控制器执行了 fit，但桩模拟真实行为：尺寸相同不触发 onResize。
    expect(harness.fit).toHaveBeenCalledTimes(1)
    expect(resizeCalls()).toEqual([['session_resize', { id: 7, cols: 80, rows: 24 }]])
  })

  it('fit 改变尺寸（onResize 已发）→ 不再重复补发初始尺寸', async () => {
    harness.proposed = { cols: 100, rows: 30 }
    harness.cols = 80
    harness.rows = 24
    await renderAttached()

    expect(harness.fit).toHaveBeenCalledTimes(1)
    expect(resizeCalls()).toEqual([['session_resize', { id: 7, cols: 100, rows: 30 }]])
  })

  it('当前 xterm 100×30、proposed 100×30（fit no-op）→ 补发恰好一次 100×30', async () => {
    harness.proposed = { cols: 100, rows: 30 }
    harness.cols = 100
    harness.rows = 30
    await renderAttached()

    // fit 未改变尺寸：Terminal 实例仍为 100×30，补发必须取实例当前值。
    expect(harness.fit).toHaveBeenCalledTimes(1)
    expect(harness.terminal?.cols).toBe(100)
    expect(harness.terminal?.rows).toBe(30)
    expect(resizeCalls()).toEqual([['session_resize', { id: 7, cols: 100, rows: 30 }]])
  })
})
