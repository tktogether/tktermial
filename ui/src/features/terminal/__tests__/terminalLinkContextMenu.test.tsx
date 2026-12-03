//! T2 终端链接右键（组件级）：WebLinksAddon hover/leave 维护悬停 URI，
//! 右键时快照进菜单状态；菜单顶部「打开链接/复制链接地址」，其后保留既有
//! 复制/粘贴/清屏/断开/重连。覆盖：
//! - hover 后右键含链接项；openExternal / 剪贴板参数；
//! - leave 后无链接项；菜单关闭只清快照（hover 保留可再次右键）；
//! - 菜单打开期间 hover/leave 不改变已打开的快照；
//! - activeId 变化（重连/属性换会话）与卸载清空并关闭菜单；
//! - 两个 TerminalView 实例上下文隔离；非 http(s) 不显示链接项；
//! - 剪贴板失败静默；菜单近右/下翻转；
//! - role=menu/menuitem、打开聚焦首项、Up/Down/Home/End/Enter/Esc、关闭回焦。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  readText as pluginReadText,
  writeText as pluginWriteText,
} from '@tauri-apps/plugin-clipboard-manager'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import TerminalView from '../TerminalView'
import { failureForCode, type SessionFailure } from '../session'
import '../../../i18n'

const harness = vi.hoisted(() => ({
  linkAddons: [] as Array<{
    handler: (event: MouseEvent, uri: string) => void
    options: {
      hover?: (event: MouseEvent, text: string) => void
      leave?: (event: MouseEvent, text: string) => void
    }
  }>,
  terminals: [] as Array<{
    focus: ReturnType<typeof vi.fn>
    hasSelection: ReturnType<typeof vi.fn>
    getSelection: ReturnType<typeof vi.fn>
    clearSelection: ReturnType<typeof vi.fn>
  }>,
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn(async () => null),
  writeText: vi.fn(async () => undefined),
}))

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class {
    handler: (event: MouseEvent, uri: string) => void
    options: {
      hover?: (event: MouseEvent, text: string) => void
      leave?: (event: MouseEvent, text: string) => void
    }
    activate = vi.fn()
    dispose = vi.fn()
    constructor(
      handler: (event: MouseEvent, uri: string) => void,
      options: {
        hover?: (event: MouseEvent, text: string) => void
        leave?: (event: MouseEvent, text: string) => void
      },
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
    options: Record<string, unknown> = {}
    focus = vi.fn()
    loadAddon = vi.fn()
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
    constructor(options: Record<string, unknown> = {}) {
      this.options = { ...options }
      harness.terminals.push(this)
    }
  },
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)
const pluginReadMock = vi.mocked(pluginReadText)
const pluginWriteMock = vi.mocked(pluginWriteText)

type TestEvent = { event: string; id: number; payload: unknown }
const listeners = new Map<string, (event: TestEvent) => void>()

const BOOKMARK_ID = '3f9d1c7e-8a4b-4c2d-9e0f-1a2b3c4d5e6f'
const SSH_KIND = { Ssh: { bookmark_id: BOOKMARK_ID } }
const LINK = 'https://example.com/docs?q=1'
const EXISTING_ITEMS = ['复制', '粘贴', '清屏', '断开连接']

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
  harness.terminals.length = 0
  listeners.clear()
  invokeMock.mockReset()
  invokeMock.mockImplementation(async (command: string) => {
    if (command === 'session_open') return 201
    return undefined
  })
  listenMock.mockReset()
  listenMock.mockImplementation(async (event: string, handler: (event: TestEvent) => void) => {
    listeners.set(event, handler)
    return () => {
      listeners.delete(event)
    }
  })
  pluginReadMock.mockReset()
  pluginReadMock.mockResolvedValue('')
  pluginWriteMock.mockReset()
  pluginWriteMock.mockResolvedValue(undefined)
  window.localStorage.clear()
  // Tauri 运行时：openExternal 走 invoke、剪贴板走插件（行为可断言）。
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
})

async function renderTerminal(sessionId = '7') {
  const view = render(<TerminalView sessionId={sessionId} kind={SSH_KIND} onClose={vi.fn()} />)
  await waitFor(() => {
    expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: Number(sessionId) })
  })
  return view
}

function hostOf(container: HTMLElement): HTMLElement {
  const host = container.querySelector<HTMLElement>('.terminal-host')
  if (host === null) throw new Error('terminal host missing')
  return host
}

function hover(index: number, uri: string): void {
  const addon = harness.linkAddons[index]
  if (addon === undefined) throw new Error(`link addon ${index} missing`)
  act(() => {
    addon.options.hover?.(new MouseEvent('mousemove'), uri)
  })
}

function leave(index: number, uri: string): void {
  const addon = harness.linkAddons[index]
  if (addon === undefined) throw new Error(`link addon ${index} missing`)
  act(() => {
    addon.options.leave?.(new MouseEvent('mousemove'), uri)
  })
}

function menuIn(container: HTMLElement): HTMLElement {
  const menu = container.querySelector<HTMLElement>('.ctx-menu')
  if (menu === null) throw new Error('context menu missing')
  return menu
}

function menuItems(menu: HTMLElement): string[] {
  return within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent ?? '')
}

function emit(name: string, payload: SessionFailure): void {
  const handler = listeners.get(name)
  if (handler === undefined) throw new Error(`no listener for ${name}`)
  act(() => {
    handler({ event: name, id: 0, payload })
  })
}

describe('T2 终端链接右键', () => {
  it('hover 后右键：菜单含链接项且位于既有项之前（role=menu/menuitem）', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)

    fireEvent.contextMenu(host, { clientX: 120, clientY: 90 })

    const menu = menuIn(view.container)
    expect(menu.getAttribute('role')).toBe('menu')
    expect(menuItems(menu)).toEqual(['打开链接', '复制链接地址', ...EXISTING_ITEMS])
    // 打开后聚焦首个可用项。
    expect(document.activeElement?.textContent).toBe('打开链接')
  })

  it('「打开链接」→ openExternal(uri)；「复制链接地址」→ 剪贴板写入 URI', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)
    fireEvent.contextMenu(host)
    invokeMock.mockClear()

    fireEvent.click(within(menuIn(view.container)).getByRole('menuitem', { name: '打开链接' }))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('open_external', { url: LINK })
    })
    expect(view.container.querySelector('.ctx-menu')).toBeNull()

    hover(0, LINK)
    fireEvent.contextMenu(host)
    fireEvent.click(
      within(menuIn(view.container)).getByRole('menuitem', { name: '复制链接地址' }),
    )
    expect(pluginWriteMock).toHaveBeenCalledWith(LINK)
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
  })

  it('leave 后右键：不显示链接项，既有项逐项不变', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)
    leave(0, LINK)

    fireEvent.contextMenu(host)

    const menu = menuIn(view.container)
    expect(menuItems(menu)).toEqual(EXISTING_ITEMS)
    expect(within(menu).queryByRole('menuitem', { name: '打开链接' })).toBeNull()
  })

  it('菜单关闭只清快照：hover 保留，可对同一链接再次右键；Esc 关闭回焦终端', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)
    fireEvent.contextMenu(host)
    expect(menuItems(menuIn(view.container))).toContain('打开链接')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
    expect(harness.terminals[0].focus).toHaveBeenCalled()

    // hover 未被关闭清空：再次右键仍有链接项。
    fireEvent.contextMenu(host)
    expect(menuItems(menuIn(view.container))).toEqual(['打开链接', '复制链接地址', ...EXISTING_ITEMS])
  })

  it('菜单打开期间 hover/leave 变化不改变已打开的快照', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)
    fireEvent.contextMenu(host)

    hover(0, 'https://other.example.net/')
    leave(0, 'https://other.example.net/')

    const menu = menuIn(view.container)
    expect(menuItems(menu)).toEqual(['打开链接', '复制链接地址', ...EXISTING_ITEMS])
    fireEvent.click(within(menu).getByRole('menuitem', { name: '复制链接地址' }))
    expect(pluginWriteMock).toHaveBeenCalledWith(LINK)
  })

  it('菜单键盘：Up/Down/Home/End 循环移动，Enter 执行当前项', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)
    fireEvent.contextMenu(host)
    const menu = menuIn(view.container)

    const active = (): string => document.activeElement?.textContent ?? ''
    expect(active()).toBe('打开链接')
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(active()).toBe('复制链接地址')
    fireEvent.keyDown(menu, { key: 'End' })
    expect(active()).toBe('断开连接')
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(active()).toBe('打开链接')
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(active()).toBe('断开连接')
    fireEvent.keyDown(menu, { key: 'Home' })
    expect(active()).toBe('打开链接')
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    fireEvent.keyDown(menu, { key: 'Enter' })
    expect(pluginWriteMock).toHaveBeenCalledWith(LINK)
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
  })

  it('非 http(s) 悬停不显示链接项，也不打开', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, 'ftp://example.com/file')

    fireEvent.contextMenu(host)

    const menu = menuIn(view.container)
    expect(menuItems(menu)).toEqual(EXISTING_ITEMS)
    expect(invokeMock.mock.calls.filter(([command]) => command === 'open_external')).toEqual([])
  })

  it('剪贴板写入失败静默：菜单关闭且不抛错', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    pluginWriteMock.mockRejectedValueOnce(new Error('denied'))
    hover(0, LINK)
    fireEvent.contextMenu(host)

    fireEvent.click(
      within(menuIn(view.container)).getByRole('menuitem', { name: '复制链接地址' }),
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
  })

  it('菜单近右/下窗沿时翻转并夹紧在视口内', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    const innerWidth = window.innerWidth
    const innerHeight = window.innerHeight
    hover(0, LINK)
    fireEvent.contextMenu(host, { clientX: innerWidth - 12, clientY: innerHeight - 12 })

    const menu = menuIn(view.container)
    const left = Number.parseFloat(menu.style.left)
    const top = Number.parseFloat(menu.style.top)
    expect(left).toBeLessThan(innerWidth - 12)
    expect(top).toBeLessThan(innerHeight - 12)
    expect(left).toBeGreaterThanOrEqual(0)
    expect(top).toBeGreaterThanOrEqual(0)
  })

  it('sessionId 属性变化（重连/重开）清空悬停快照并关闭菜单', async () => {
    const view = await renderTerminal('7')
    const host = hostOf(view.container)
    hover(0, LINK)
    fireEvent.contextMenu(host)
    expect(view.container.querySelector('.ctx-menu')).not.toBeNull()

    view.rerender(<TerminalView sessionId="8" kind={SSH_KIND} onClose={vi.fn()} />)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 8 })
    })
    expect(view.container.querySelector('.ctx-menu')).toBeNull()

    fireEvent.contextMenu(hostOf(view.container))
    expect(menuItems(menuIn(view.container))).toEqual(EXISTING_ITEMS)
  })

  it('组件内重连（activeId 变化）清空悬停快照', async () => {
    const view = await renderTerminal('7')
    const host = hostOf(view.container)
    hover(0, LINK)

    emit('session://closed/7', failureForCode('remote_channel_closed', 'remote channel closed'))
    fireEvent.click(within(view.container).getByRole('button', { name: '重连' }))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 201 })
    })

    fireEvent.contextMenu(host)
    expect(menuItems(menuIn(view.container))).toEqual(EXISTING_ITEMS)
  })

  it('卸载清空并移除菜单', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)
    fireEvent.contextMenu(host)
    expect(view.container.querySelector('.ctx-menu')).not.toBeNull()

    expect(() => view.unmount()).not.toThrow()
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
  })

  it('两个 TerminalView 实例上下文隔离：一个悬停不影响另一个', async () => {
    const first = await renderTerminal('7')
    const second = await renderTerminal('8')

    hover(0, LINK)
    fireEvent.contextMenu(hostOf(first.container))
    expect(menuItems(menuIn(first.container))).toEqual([
      '打开链接',
      '复制链接地址',
      ...EXISTING_ITEMS,
    ])

    fireEvent.contextMenu(hostOf(second.container))
    expect(menuItems(menuIn(second.container))).toEqual(EXISTING_ITEMS)
    // 第一个实例的菜单仍保留自己的链接快照（互不串扰）。
    expect(menuItems(menuIn(first.container))).toContain('打开链接')
  })
})
