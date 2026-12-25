//! T2 终端链接右键（组件级）：WebLinksAddon hover/leave 维护悬停 URI，
//! 右键时快照进菜单状态；菜单顶部「打开链接/复制链接地址」，其后保留既有
//! 复制/粘贴/清屏/断开/重连。覆盖：
//! - hover 后右键含链接项；openExternal / 剪贴板参数；
//! - leave 后无链接项；菜单关闭只清快照（hover 保留可再次右键）；
//! - 菜单打开期间 hover/leave 不改变已打开的快照；
//! - activeId 变化（重连/属性换会话）与卸载清空并关闭菜单；
//! - 真实分屏两个 TerminalView 实例上下文隔离：pane A 悬停链接后，pane B
//!   的菜单无链接项，pane A 的菜单含链接项；非 http(s) 不显示链接项；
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
import UpdateDialog from '../../update/UpdateDialog'
import { useUpdateStore } from '../../update/updateStore'
import { ALERT_DIALOG_OPEN_EVENT } from '../../../components/alertDialogStack'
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
    options: Record<string, unknown>
    focus: ReturnType<typeof vi.fn>
    hasSelection: ReturnType<typeof vi.fn>
    getSelection: ReturnType<typeof vi.fn>
    clearSelection: ReturnType<typeof vi.fn>
    clear: ReturnType<typeof vi.fn>
  }>,
  /** term.onScroll 登记的回调（F3：滚动失效悬停 URI）。 */
  scrollHandlers: [] as Array<() => void>,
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
    clear = vi.fn()
    onScroll = vi.fn((handler: () => void) => {
      harness.scrollHandlers.push(handler)
      return { dispose: vi.fn() }
    })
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
const EXISTING_ITEMS = [
  '复制',
  '粘贴',
  '清屏',
  '开始记录会话日志',
  '自选路径记录日志（纯文本）…',
  '自选路径记录日志（原始）…',
  '断开连接',
]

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
  harness.scrollHandlers.length = 0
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
  act(() => {
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
  })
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

function scrollTerminal(index: number): void {
  const handler = harness.scrollHandlers[index]
  if (handler === undefined) throw new Error(`scroll handler ${index} missing`)
  act(() => {
    handler()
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
  it('Bug #1: 构造 Terminal 时传入 allowProposedApi: true 以启用 xterm 6.0.0 registerDecoration', async () => {
    await renderTerminal('7')
    expect(harness.terminals[0]?.options.allowProposedApi).toBe(true)
  })

  it('hover 后右键：菜单含链接项且位于既有项之前（role=menu/menuitem）', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)

    fireEvent.contextMenu(host, { clientX: 120, clientY: 90 })

    const menu = menuIn(view.container)
    expect(menu.getAttribute('role')).toBe('menu')
    expect(within(view.container).getByRole('menu', { name: '终端操作菜单' })).toBe(menu)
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

  it('真实分屏两实例隔离：pane A 悬停链接，pane B 菜单无链接项，pane A 菜单有', async () => {
    const view = render(
      <>
        <TerminalView sessionId="7" kind={SSH_KIND} onClose={vi.fn()} />
        <TerminalView sessionId="8" kind={SSH_KIND} onClose={vi.fn()} />
      </>,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 8 })
    })
    const hosts = view.container.querySelectorAll<HTMLElement>('.terminal-host')
    expect(hosts).toHaveLength(2)
    // 每个 TerminalView 的根节点同时承载各自的 .ctx-menu 与 .terminal-host。
    const paneA = hosts[0].parentElement as HTMLElement
    const paneB = hosts[1].parentElement as HTMLElement
    expect(harness.linkAddons).toHaveLength(2)

    // 只在 pane A 悬停链接。
    hover(0, LINK)

    // pane B 未悬停：菜单只有既有项，链接上下文不跨实例泄漏。
    fireEvent.contextMenu(hosts[1])
    expect(menuItems(menuIn(paneB))).toEqual(EXISTING_ITEMS)
    expect(
      within(paneB).queryByRole('menuitem', { name: '打开链接' }),
    ).toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(paneB.querySelector('.ctx-menu')).toBeNull()

    // pane A 的悬停上下文未被 B 的菜单操作影响：菜单仍含链接项。
    fireEvent.contextMenu(hosts[0])
    expect(menuItems(menuIn(paneA))).toEqual([
      '打开链接',
      '复制链接地址',
      ...EXISTING_ITEMS,
    ])
    expect(paneB.querySelector('.ctx-menu')).toBeNull()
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
    // 回退尺寸（min-width 132；6 行 × 36 + 上下 8）必须完整落在视口内。
    // jsdom 无布局测量，使用 fallback；真机边界由 G1 复验。
    expect(left + 132).toBeLessThanOrEqual(innerWidth)
    expect(top + (6 * 36 + 8)).toBeLessThanOrEqual(innerHeight)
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

  it('active=false 关闭菜单并让出 Escape；切回不恢复旧菜单', async () => {
    const view = await renderTerminal('7')
    const host = hostOf(view.container)
    hover(0, LINK)
    fireEvent.contextMenu(host)
    expect(view.container.querySelector('.ctx-menu')).not.toBeNull()

    view.rerender(
      <TerminalView sessionId="7" kind={SSH_KIND} active={false} onClose={vi.fn()} />,
    )
    expect(view.container.querySelector('.ctx-menu')).toBeNull()

    // 非活动终端的 Esc 监听失效：事件继续冒泡且不被 preventDefault。
    const seen: KeyboardEvent[] = []
    const listener = (event: KeyboardEvent): void => {
      seen.push(event)
    }
    window.addEventListener('keydown', listener)
    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      document.body.dispatchEvent(escape)
    })
    window.removeEventListener('keydown', listener)
    expect(seen).toHaveLength(1)
    expect(escape.defaultPrevented).toBe(false)

    // 切回活动：旧菜单不恢复，悬停快照已清空。
    view.rerender(<TerminalView sessionId="7" kind={SSH_KIND} active onClose={vi.fn()} />)
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
    fireEvent.contextMenu(host)
    expect(menuItems(menuIn(view.container))).toEqual(EXISTING_ITEMS)
  })

  it('外部 pointerdown / 其他区域右键 / 滚动 / resize 关闭菜单', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)

    const reopen = (): void => {
      hover(0, LINK)
      fireEvent.contextMenu(host)
      expect(view.container.querySelector('.ctx-menu')).not.toBeNull()
    }

    reopen()
    fireEvent.pointerDown(document.body)
    expect(view.container.querySelector('.ctx-menu')).toBeNull()

    reopen()
    fireEvent.contextMenu(document.body)
    expect(view.container.querySelector('.ctx-menu')).toBeNull()

    reopen()
    fireEvent.scroll(host)
    expect(view.container.querySelector('.ctx-menu')).toBeNull()

    reopen()
    fireEvent(window, new Event('resize'))
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
    // resize 同时清空悬停快照：随后的右键不再出现链接项。
    fireEvent.contextMenu(host)
    expect(menuItems(menuIn(view.container))).toEqual(EXISTING_ITEMS)
  })

  it('终端滚动清空悬停 URI 并关闭菜单；同位置右键不再出现链接项', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)
    fireEvent.contextMenu(host)
    expect(menuItems(menuIn(view.container))).toContain('打开链接')

    scrollTerminal(0)
    expect(view.container.querySelector('.ctx-menu')).toBeNull()

    fireEvent.contextMenu(host)
    expect(menuItems(menuIn(view.container))).toEqual(EXISTING_ITEMS)
  })

  it('Tab 关闭菜单且不执行；Space 执行当前项', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)
    fireEvent.contextMenu(host)
    invokeMock.mockClear()

    // 首项（打开链接）聚焦时按 Tab：关闭且不打开。
    fireEvent.keyDown(menuIn(view.container), { key: 'Tab' })
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'open_external'),
    ).toHaveLength(0)
    expect(harness.terminals[0].focus).toHaveBeenCalled()

    // 重开并移动到「复制链接地址」，Space 执行点击。
    fireEvent.contextMenu(host)
    const menu = menuIn(view.container)
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    fireEvent.keyDown(menu, { key: ' ' })
    expect(pluginWriteMock).toHaveBeenCalledWith(LINK)
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
  })

  it('openExternal 拒绝静默：菜单关闭且不抛错', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    hover(0, LINK)
    fireEvent.contextMenu(host)
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'session_open') return 201
      if (command === 'open_external') throw new Error('invalid-url: scheme')
      return undefined
    })

    fireEvent.click(within(menuIn(view.container)).getByRole('menuitem', { name: '打开链接' }))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
  })

  it('G1-2 选区快照：拖选后右键（xterm 已清实时选区）复制仍可用并写入快照', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    const term = harness.terminals[0]
    term.hasSelection.mockReturnValue(true)
    term.getSelection.mockReturnValue('selected terminal text')

    // 右键按下（捕获阶段保存快照），随后 xterm 清除实时选区。
    fireEvent.pointerDown(host, { button: 2 })
    term.hasSelection.mockReturnValue(false)
    term.getSelection.mockReturnValue('')
    fireEvent.contextMenu(host)

    const copy = within(menuIn(view.container)).getByRole('menuitem', {
      name: '复制',
    }) as HTMLButtonElement
    expect(copy.disabled).toBe(false)
    fireEvent.click(copy)
    expect(pluginWriteMock).toHaveBeenCalledWith('selected terminal text')
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
  })

  it('G1-2 无选区右键：复制保持禁用', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    fireEvent.pointerDown(host, { button: 2 })
    fireEvent.contextMenu(host)
    const copy = within(menuIn(view.container)).getByRole('menuitem', {
      name: '复制',
    }) as HTMLButtonElement
    expect(copy.disabled).toBe(true)
  })

  it('G1-2 链接与选区共存：链接项仍显示，复制写入选区快照', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    const term = harness.terminals[0]
    hover(0, LINK)
    term.hasSelection.mockReturnValue(true)
    term.getSelection.mockReturnValue('coexisting selection')

    fireEvent.pointerDown(host, { button: 2 })
    term.hasSelection.mockReturnValue(false)
    term.getSelection.mockReturnValue('')
    fireEvent.contextMenu(host)

    const menu = menuIn(view.container)
    expect(menuItems(menu)).toEqual(['打开链接', '复制链接地址', ...EXISTING_ITEMS])
    fireEvent.click(within(menu).getByRole('menuitem', { name: '复制' }))
    expect(pluginWriteMock).toHaveBeenCalledWith('coexisting selection')
  })

  it('既有复制/粘贴/清屏回归：参数与关闭行为不变', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    const term = harness.terminals[0]
    term.hasSelection.mockReturnValue(true)
    term.getSelection.mockReturnValue('terminal selection')
    pluginReadMock.mockResolvedValue('pwd\r')

    // 复制：写选区文本。
    fireEvent.contextMenu(host)
    fireEvent.click(
      within(menuIn(view.container)).getByRole('menuitem', { name: '复制' }),
    )
    expect(pluginWriteMock).toHaveBeenCalledWith('terminal selection')
    expect(view.container.querySelector('.ctx-menu')).toBeNull()

    // 粘贴：菜单项在剪贴板读取完成后可用，写入会话（与 Ctrl+V 同一通路）。
    fireEvent.contextMenu(host)
    const paste = within(menuIn(view.container)).getByRole('menuitem', {
      name: '粘贴',
    }) as HTMLButtonElement
    await waitFor(() => expect(paste.disabled).toBe(false))
    fireEvent.click(paste)
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_write', {
        id: 7,
        data: [112, 119, 100, 13],
      })
    })
    expect(view.container.querySelector('.ctx-menu')).toBeNull()

    // 清屏：只清终端缓冲并关闭菜单。
    fireEvent.contextMenu(host)
    fireEvent.click(
      within(menuIn(view.container)).getByRole('menuitem', { name: '清屏' }),
    )
    expect(term.clear).toHaveBeenCalledTimes(1)
    expect(view.container.querySelector('.ctx-menu')).toBeNull()
  })

  it('alertdialog 打开时关闭终端右键菜单并回焦终端（N-06）', async () => {
    const view = await renderTerminal()
    const host = hostOf(view.container)
    const term = harness.terminals[0]
    fireEvent.contextMenu(host)
    expect(menuIn(view.container)).toBeTruthy()
    term.focus.mockClear()

    act(() => {
      window.dispatchEvent(
        new CustomEvent(ALERT_DIALOG_OPEN_EVENT, { detail: { kind: null } }),
      )
    })

    expect(view.container.querySelector('.ctx-menu')).toBeNull()
    expect(term.focus).toHaveBeenCalledTimes(1)
  })

  it('更新提示打开时关闭终端右键菜单并回焦终端（N-09）', async () => {
    const view = render(
      <>
        <TerminalView sessionId="7" kind={SSH_KIND} onClose={vi.fn()} />
        <UpdateDialog />
      </>,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
    })
    const host = hostOf(view.container)
    const term = harness.terminals[0]
    fireEvent.contextMenu(host)
    expect(menuIn(view.container)).toBeTruthy()
    term.focus.mockClear()

    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: {
          version: '1.4.0',
          notes: null,
          date: null,
          download: async () => {},
          install: async () => {},
          close: async () => {},
        },
        progress: null,
        error: null,
        lastCheckedAt: null,
        lastResult: null,
        manual: true,
        promptOpen: true,
      })
    })

    expect(view.container.querySelector('.ctx-menu')).toBeNull()
    expect(term.focus).toHaveBeenCalledTimes(1)
  })

  it('更新提示已打开时终端右键菜单不打开（打开即关闭，N-09）', async () => {
    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: {
          version: '1.4.0',
          notes: null,
          date: null,
          download: async () => {},
          install: async () => {},
          close: async () => {},
        },
        progress: null,
        error: null,
        lastCheckedAt: null,
        lastResult: null,
        manual: true,
        promptOpen: true,
      })
    })

    const view = render(
      <>
        <TerminalView sessionId="7" kind={SSH_KIND} onClose={vi.fn()} />
        <UpdateDialog />
      </>,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
    })
    const host = hostOf(view.container)
    const term = harness.terminals[0]
    fireEvent.contextMenu(host)
    await waitFor(() =>
      expect(view.container.querySelector('.ctx-menu')).toBeNull(),
    )
    expect(term.focus).toHaveBeenCalled()
  })
})
