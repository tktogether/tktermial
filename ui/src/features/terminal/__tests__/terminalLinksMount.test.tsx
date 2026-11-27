//! F5 TerminalView 挂载 WebLinksAddon 的组件级测试（xterm/addon 以桩替换，
//! 断言接线契约）：
//! - TerminalView 以 (handler, { hover, leave }) 构造 WebLinksAddon 并
//!   loadAddon（主窗/弹窗终端共用本路径——SFTP 弹出窗无终端）；
//! - hover/leave 回调切换终端容器类 tk-link-hover；卸载时清类（leave 不
//!   保证触发的场景）；
//! - addon handler（即 handleLinkActivation）端到端：Ctrl+左键命中 →
//!   invoke('open_external', { url })；门控未命中不触发。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import TerminalView from '../TerminalView'
import '../../../i18n'

const harness = vi.hoisted(() => ({
  /** 构造出的 WebLinksAddon（handler + options 捕获）。 */
  linkAddons: [] as Array<{
    handler: (event: MouseEvent, uri: string) => void
    options: { hover?: (event: MouseEvent, text: string) => void; leave?: (event: MouseEvent, text: string) => void }
  }>,
  /** Terminal.loadAddon 收到的 addon 实例。 */
  loadedAddons: [] as Array<unknown>,
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class {
    handler: (event: MouseEvent, uri: string) => void
    options: { hover?: (event: MouseEvent, text: string) => void; leave?: (event: MouseEvent, text: string) => void }
    activate = vi.fn()
    dispose = vi.fn()
    constructor(
      handler: (event: MouseEvent, uri: string) => void,
      options: { hover?: (event: MouseEvent, text: string) => void; leave?: (event: MouseEvent, text: string) => void },
    ) {
      this.handler = handler
      this.options = options
      harness.linkAddons.push(this)
    }
  },
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    proposeDimensions = (): { cols: number; rows: number } | undefined => ({ cols: 80, rows: 24 })
    fit = vi.fn()
    dispose = vi.fn()
  },
}))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    options: Record<string, unknown>
    constructor(options: Record<string, unknown> = {}) {
      this.options = { ...options }
    }
    loadAddon = vi.fn((addon: unknown) => {
      harness.loadedAddons.push(addon)
    })
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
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

const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('terminal-host') ? 640 : 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('terminal-host') ? 480 : 0
    },
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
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
  harness.linkAddons.length = 0
  harness.loadedAddons.length = 0
  invokeMock.mockReset()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockReset()
  listenMock.mockImplementation(async () => () => {})
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
})

async function renderTerminal() {
  const view = render(<TerminalView sessionId="7" kind={SSH_KIND} onClose={vi.fn()} />)
  await waitFor(() => {
    expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
  })
  return view
}

describe('TerminalView 挂载 WebLinksAddon（F5）', () => {
  it('以 (handler, { hover, leave }) 构造并 loadAddon；弹窗无独立终端初始化', async () => {
    await renderTerminal()
    expect(harness.linkAddons).toHaveLength(1)
    expect(typeof harness.linkAddons[0].handler).toBe('function')
    expect(typeof harness.linkAddons[0].options.hover).toBe('function')
    expect(typeof harness.linkAddons[0].options.leave).toBe('function')
    // addon 确实被 loadAddon 进终端实例（fit + web-links，随 term.dispose()
    // 统一释放）。
    expect(harness.loadedAddons).toHaveLength(2)
    expect(harness.loadedAddons).toContain(harness.linkAddons[0])
  })

  it('hover/leave 回调切换终端容器类 tk-link-hover', async () => {
    await renderTerminal()
    const host = document.querySelector('.terminal-host')
    expect(host).not.toBeNull()
    const addon = harness.linkAddons[0]
    const mouseMove = new MouseEvent('mousemove')

    expect(host!.classList.contains('tk-link-hover')).toBe(false)
    act(() => {
      addon.options.hover?.(mouseMove, 'https://example.com/')
    })
    expect(host!.classList.contains('tk-link-hover')).toBe(true)

    act(() => {
      addon.options.leave?.(mouseMove, 'https://example.com/')
    })
    expect(host!.classList.contains('tk-link-hover')).toBe(false)
  })

  it('悬停中卸载：容器类被显式清除（leave 不保证触发）', async () => {
    const view = await renderTerminal()
    const host = document.querySelector('.terminal-host')
    const addon = harness.linkAddons[0]

    act(() => {
      addon.options.hover?.(new MouseEvent('mousemove'), 'https://example.com/')
    })
    expect(host!.classList.contains('tk-link-hover')).toBe(true)

    view.unmount()
    expect(host!.classList.contains('tk-link-hover')).toBe(false)
  })

  it('Ctrl+左键经 addon handler → invoke("open_external", { url })', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    await renderTerminal()
    invokeMock.mockClear()
    const handler = harness.linkAddons[0].handler

    act(() => {
      handler(new MouseEvent('mouseup', { ctrlKey: true, button: 0 }), 'https://example.com/doc')
    })

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('open_external', { url: 'https://example.com/doc' })
    })
  })

  it('门控未命中（无 Ctrl / 右键）不触发 open_external；会话通路不受影响', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    await renderTerminal()
    invokeMock.mockClear()
    const handler = harness.linkAddons[0].handler

    act(() => {
      handler(new MouseEvent('mouseup', { button: 0 }), 'https://example.com/doc')
      handler(new MouseEvent('mouseup', { ctrlKey: true, button: 2 }), 'https://example.com/doc')
    })

    // 等待微任务队列清空后仍无打开请求。
    await Promise.resolve()
    expect(invokeMock.mock.calls.filter(([command]) => command === 'open_external')).toEqual([])
  })
})
