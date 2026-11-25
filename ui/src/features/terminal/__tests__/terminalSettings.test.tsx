//! TerminalView 终端设置即时生效测试（F5 Task 5-1a）。
//!
//! 契约：
//! - 挂载时以当前终端设置（字号/光标闪烁）构造 xterm；
//! - 设置变化时更新同一实例的 `options.fontSize` / `options.cursorBlink`，
//!   不重建终端、不改 sessionId、不重开会话；
//! - 更新后经既有 fit 控制器执行 fit（20×5 守卫仍然生效）；
//! - 非法字号不会被写入终端实例。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import TerminalView from '../TerminalView'
import {
  DEFAULT_TERMINAL_SETTINGS,
  useTerminalSettingsStore,
} from '../../settings/terminalSettings'
import '../../../i18n'

const harness = vi.hoisted(() => ({
  /** 当前 proposeDimensions 结果（undefined 模拟渲染器未就绪）。 */
  proposed: { cols: 80, rows: 24 } as { cols: number; rows: number } | undefined,
  /** FitAddon.fit 实际执行次数（守卫/更新断言）。 */
  fit: vi.fn(),
  /** 构造出的 Terminal 实例（同一实例断言）。 */
  instances: [] as Array<{
    cols: number
    rows: number
    options: Record<string, unknown>
  }>,
  /** 每次构造的入参（初始设置断言）。 */
  ctorOptions: [] as Array<Record<string, unknown>>,
  /** Terminal.onResize 登记的回调。 */
  onResize: null as ((size: { cols: number; rows: number }) => void) | null,
  /** ResizeObserver 桩登记的观察回调。 */
  observerCallbacks: [] as ResizeObserverCallback[],
  hostWidth: 640,
  hostHeight: 480,
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    proposeDimensions = (): { cols: number; rows: number } | undefined => harness.proposed
    fit = (): void => {
      harness.fit()
      const proposed = harness.proposed
      const terminal = harness.instances[harness.instances.length - 1]
      if (proposed === undefined || terminal === undefined) return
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
    cols = 80
    rows = 24
    options: Record<string, unknown>
    constructor(options: Record<string, unknown> = {}) {
      // 真实 xterm 以构造入参初始化 options；设置更新直接改 options。
      this.options = { ...options }
      harness.ctorOptions.push(options)
      harness.instances.push(this)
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

const SSH_KIND = { Ssh: { bookmark_id: '3f9d1c7e-8a4b-4c2d-9e0f-1a2b3c4d5e6f' } }

async function renderAttached() {
  const view = render(<TerminalView sessionId="7" kind={SSH_KIND} onClose={vi.fn()} />)
  await waitFor(() => {
    expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
  })
  return view
}

function attachCalls(): unknown[][] {
  return invokeMock.mock.calls.filter(([command]) => command === 'session_attach')
}

const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')

beforeAll(() => {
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
  harness.proposed = { cols: 80, rows: 24 }
  harness.fit.mockClear()
  harness.instances.length = 0
  harness.ctorOptions.length = 0
  harness.onResize = null
  harness.observerCallbacks.length = 0
  harness.hostWidth = 640
  harness.hostHeight = 480
  invokeMock.mockReset()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockReset()
  listenMock.mockImplementation(async () => () => {})
  window.localStorage.clear()
  useTerminalSettingsStore.setState({ settings: { ...DEFAULT_TERMINAL_SETTINGS } })
})

afterEach(() => {
  cleanup()
})

describe('挂载时应用终端设置', () => {
  it('默认设置：构造参数为 13px 且光标闪烁开', async () => {
    await renderAttached()
    expect(harness.ctorOptions).toHaveLength(1)
    expect(harness.ctorOptions[0]).toMatchObject({ fontSize: 13, cursorBlink: true })
  })

  it('当前设置非默认时以设置值构造', async () => {
    useTerminalSettingsStore.setState({ settings: { fontSize: 16, cursorBlink: false } })
    await renderAttached()
    expect(harness.ctorOptions[0]).toMatchObject({ fontSize: 16, cursorBlink: false })
  })

  it('挂载时设置 effect 不额外触发 fit（初始 fit 仍只由绑定路径执行一次）', async () => {
    await renderAttached()
    expect(harness.fit).toHaveBeenCalledTimes(1)
  })
})

describe('设置变化即时生效', () => {
  it('字号更新同一实例 options，不重建终端、不重开会话，并调用 fit', async () => {
    await renderAttached()
    expect(harness.instances).toHaveLength(1)
    const instance = harness.instances[0]
    expect(harness.fit).toHaveBeenCalledTimes(1)
    harness.fit.mockClear()
    invokeMock.mockClear()

    act(() => {
      useTerminalSettingsStore.getState().setFontSize(16)
    })

    expect(harness.instances).toHaveLength(1)
    expect(harness.instances[0]).toBe(instance)
    expect(instance.options.fontSize).toBe(16)
    // 更新后经既有 fit 控制器执行一次 fit。
    expect(harness.fit).toHaveBeenCalledTimes(1)
    // 不重建会话：无 session_open/session_attach/session_close。
    expect(attachCalls()).toHaveLength(0)
    expect(invokeMock).not.toHaveBeenCalledWith('session_open', expect.anything())
    expect(invokeMock).not.toHaveBeenCalledWith('session_close', expect.anything())
  })

  it('光标闪烁更新同一实例 options 并调用 fit', async () => {
    await renderAttached()
    const instance = harness.instances[0]
    harness.fit.mockClear()

    act(() => {
      useTerminalSettingsStore.getState().setCursorBlink(false)
    })

    expect(instance.options.cursorBlink).toBe(false)
    expect(harness.instances).toHaveLength(1)
    expect(harness.fit).toHaveBeenCalledTimes(1)
  })

  it('字号非法值不写入实例、不触发 fit', async () => {
    await renderAttached()
    const instance = harness.instances[0]
    harness.fit.mockClear()

    act(() => {
      useTerminalSettingsStore.getState().setFontSize(11)
      useTerminalSettingsStore.getState().setFontSize(19)
      useTerminalSettingsStore.getState().setFontSize(13.5)
    })

    expect(instance.options.fontSize).toBe(13)
    expect(harness.fit).not.toHaveBeenCalled()
  })

  it('fit 仍受 20×5 守卫约束：退化 propose 时不调用 fit', async () => {
    await renderAttached()
    const instance = harness.instances[0]
    harness.proposed = { cols: 1, rows: 1 }
    harness.fit.mockClear()

    act(() => {
      useTerminalSettingsStore.getState().setFontSize(18)
    })

    // options 已更新（字号即时生效），但 fit 被守卫拒绝。
    expect(instance.options.fontSize).toBe(18)
    expect(harness.fit).not.toHaveBeenCalled()
  })

  it('字号更新后 fit 合法时只执行一次 fit；尺寸未变不发 session_resize', async () => {
    harness.proposed = { cols: 100, rows: 30 }
    await renderAttached()
    harness.fit.mockClear()
    invokeMock.mockClear()

    act(() => {
      useTerminalSettingsStore.getState().setFontSize(14)
    })

    expect(harness.fit).toHaveBeenCalledTimes(1)
    // 桩 propose 固定 100×30：fit 后列行未变，不触发 onResize、不发 PTY 尺寸。
    expect(invokeMock.mock.calls.filter(([command]) => command === 'session_resize')).toEqual([])
  })
})