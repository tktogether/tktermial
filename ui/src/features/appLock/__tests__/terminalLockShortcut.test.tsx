//! M3 B4 TerminalView `Ctrl+Shift+L` 镜像拦截测试（I8：防写入 `0x0C`，保纯 `Ctrl+L`）。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import TerminalView from '../../terminal/TerminalView'
import '../../../i18n'

const harness = vi.hoisted(() => ({
  keyHandlers: [] as Array<(e: KeyboardEvent) => boolean>,
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    cols = 80
    rows = 24
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    attachCustomKeyEventHandler = vi.fn((fn: (e: KeyboardEvent) => boolean) => {
      harness.keyHandlers.push(fn)
    })
    hasSelection = vi.fn().mockReturnValue(false)
    getSelection = vi.fn().mockReturnValue('')
    clearSelection = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
    proposeDimensions = vi.fn().mockReturnValue({ cols: 80, rows: 24 })
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss = vi.fn()
    dispose = vi.fn()
  },
}))

const invokeMock = vi.mocked(invoke)

describe('TerminalView Ctrl+Shift+L 镜像拦截（I8）', () => {
  const originalResizeObserver = globalThis.ResizeObserver

  beforeAll(() => {
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver
  })

  afterAll(() => {
    globalThis.ResizeObserver = originalResizeObserver
  })

  beforeEach(() => {
    vi.clearAllMocks()
    harness.keyHandlers.length = 0
  })

  afterEach(() => {
    cleanup()
  })

  it('拦截 Ctrl+Shift+L 返回 false 且不向 PTY 写入 0x0C，纯 Ctrl+L 正常放行', () => {
    render(<TerminalView sessionId="202" onClose={vi.fn()} />)
    expect(harness.keyHandlers.length).toBeGreaterThan(0)
    const handler = harness.keyHandlers[0]

    const lockEv = {
      type: 'keydown',
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      isComposing: false,
      key: 'L',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent
    expect(handler(lockEv)).toBe(false)
    expect(lockEv.preventDefault).toHaveBeenCalledTimes(1)
    expect(invokeMock).not.toHaveBeenCalledWith(
      'session_write',
      expect.objectContaining({ data: [0x0c] }),
    )

    // 纯 Ctrl+L 清屏严格保留放行
    const clearEv = {
      type: 'keydown',
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      isComposing: false,
      key: 'l',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent
    expect(handler(clearEv)).toBe(true)
    expect(clearEv.preventDefault).not.toHaveBeenCalled()

    // Alt / isComposing 组合不误拦截
    const altEv = {
      type: 'keydown',
      ctrlKey: true,
      shiftKey: true,
      altKey: true,
      metaKey: false,
      isComposing: false,
      key: 'L',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent
    expect(handler(altEv)).toBe(true)

    const composingEv = {
      type: 'keydown',
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      isComposing: true,
      key: 'l',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent
    expect(handler(composingEv)).toBe(true)
  })
})
