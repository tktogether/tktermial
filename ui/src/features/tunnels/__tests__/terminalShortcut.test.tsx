//! M2b TerminalView `Ctrl+Shift+U` 拦截测试（防止误写入 PTY）。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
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

describe('TerminalView Ctrl+Shift+U 拦截', () => {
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
    harness.keyHandlers.length = 0
  })

  afterEach(() => {
    cleanup()
  })

  it('拦截 Ctrl+Shift+U 不传递给 xterm/PTY，忽略 Alt/isComposing 组合', () => {
    render(<TerminalView sessionId="101" onClose={vi.fn()} />)
    expect(harness.keyHandlers.length).toBeGreaterThan(0)
    const handler = harness.keyHandlers[0]

    const ev = {
      type: 'keydown',
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      isComposing: false,
      key: 'U',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent
    expect(handler(ev)).toBe(false)
    expect(ev.preventDefault).toHaveBeenCalledTimes(1)

    const altEv = {
      type: 'keydown',
      ctrlKey: true,
      shiftKey: true,
      altKey: true,
      metaKey: false,
      isComposing: false,
      key: 'U',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent
    expect(handler(altEv)).toBe(true)
    expect(altEv.preventDefault).not.toHaveBeenCalled()

    const composingEv = {
      type: 'keydown',
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      isComposing: true,
      key: 'u',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent
    expect(handler(composingEv)).toBe(true)
    expect(composingEv.preventDefault).not.toHaveBeenCalled()
  })
})
