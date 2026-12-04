//! M2c Task 3：命令面板 App 级集成（快捷入口、Ctrl+Shift+P、守卫、发送）。
//!
//! - 文件头「命令面板」按钮默认浏览态可见；打开聚焦搜索，关闭回焦入口。
//! - Ctrl+Shift+P 捕获阶段拦截（preventDefault + stopPropagation），终端
//!   attachCustomKeyEventHandler 返回 false——不向 PTY 写入任何字节。
//! - IME/alertdialog/更新提示/设置/总览/管理器/SFTP 面板打开时让出。
//! - 面板打开期间背景 Ctrl+N/T/W/Enter 不穿透。
//! - 发送成功关闭面板并把焦点交还该 pane 的终端。

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import { useWorkspace } from '../../../stores/workspace'
import { useUpdateStore } from '../../update/updateStore'
import type { QuickCommand } from '../quickCommands'
import { seedTabs } from '../../tabs/__tests__/tabAppHarness'
import '../../../i18n'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn(),
  homeDir: vi.fn().mockResolvedValue('/home/user'),
}))
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn(),
  writeText: vi.fn(),
}))
const mockXterm = vi.hoisted(() => ({
  keyHandlers: [] as Array<(event: KeyboardEvent) => boolean>,
}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    focus = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    attachCustomKeyEventHandler = vi.fn((handler: (event: KeyboardEvent) => boolean) => {
      mockXterm.keyHandlers.push(handler)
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
const listenMock = vi.mocked(listen)
const getVersionMock = vi.mocked(getVersion)
const downloadDirMock = vi.mocked(downloadDir)

let backendCommands: QuickCommand[] = []

function installBackend(): void {
  invokeMock.mockImplementation(async (command: string) => {
    switch (command) {
      case 'vault_status':
        return { status: 'unlocked' }
      case 'bookmarks_list':
      case 'groups_list':
      case 'credentials_list':
      case 'known_hosts_list':
      case 'transfer_list':
        return []
      case 'shell_probe':
        return 'pwsh'
      case 'session_open':
        return 7
      case 'quick_commands_list':
        return backendCommands
      case 'remote_list':
      case 'local_list':
      case 'local_list_roots':
        return []
      default:
        return undefined
    }
  })
}

function writes(): Array<{ id: number; text: string }> {
  return invokeMock.mock.calls
    .filter(([name]) => name === 'session_write')
    .map(([, args]) => {
      const payload = args as { id: number; data: number[] }
      return { id: payload.id, text: new TextDecoder().decode(new Uint8Array(payload.data)) }
    })
}

function paletteOpen(): boolean {
  return screen.queryByTestId('quick-command-palette') !== null
}

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  // 远端目录树 reveal 效果（jsdom 无布局）。
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  vi.clearAllMocks()
  backendCommands = []
  mockXterm.keyHandlers.length = 0
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useUpdateStore.setState({ promptOpen: false })
  window.localStorage.clear()
  installBackend()
  listenMock.mockImplementation((async () => () => {}) as never)
  getVersionMock.mockResolvedValue('0.1.0')
  downloadDirMock.mockResolvedValue('/home/user/Downloads')
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  )
})

afterEach(() => {
  cleanup()
  useUpdateStore.setState({ promptOpen: false })
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

function pressCtrlShiftP(
  target: EventTarget,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'p',
    ctrlKey: true,
    shiftKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

async function terminalKeyHandler(): Promise<(event: KeyboardEvent) => boolean> {
  await waitFor(() => expect(mockXterm.keyHandlers.length).toBeGreaterThan(0), {
    timeout: 3000,
  })
  return mockXterm.keyHandlers[mockXterm.keyHandlers.length - 1]
}

async function openPaletteViaButton(): Promise<HTMLElement> {
  const button = await screen.findByRole('button', { name: '命令面板' })
  fireEvent.click(button)
  await screen.findByTestId('quick-command-palette')
  return button
}

describe('可见入口与快捷键', () => {
  it('文件头「命令面板」按钮默认浏览态可见，打开聚焦搜索、关闭回焦入口', async () => {
    render(<App />)
    const button = await screen.findByRole('button', { name: '命令面板' })
    expect(button.getAttribute('aria-haspopup')).toBe('dialog')
    expect(button.getAttribute('data-testid')).toBe('quick-command-palette-open')

    button.focus()
    fireEvent.click(button)
    const search = await screen.findByTestId('quick-command-palette-search')
    await waitFor(() => expect(document.activeElement).toBe(search))

    fireEvent.click(screen.getByTestId('quick-command-palette-close'))
    await waitFor(() => expect(paletteOpen()).toBe(false))
    await waitFor(() => expect(document.activeElement).toBe(button))
  })

  it('Ctrl+Shift+P 捕获阶段打开：preventDefault/stopPropagation，终端不写 PTY', async () => {
    const seeded = seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')
    const host = screen
      .getByTestId(`pane-terminal-${seeded[0].paneId}`)
      .querySelector('.terminal-host') as HTMLElement

    const bubbleSeen: KeyboardEvent[] = []
    const listener = (event: KeyboardEvent): void => {
      bubbleSeen.push(event)
    }
    window.addEventListener('keydown', listener)
    let event: KeyboardEvent
    try {
      event = pressCtrlShiftP(host)
    } finally {
      window.removeEventListener('keydown', listener)
    }
    expect(event.defaultPrevented).toBe(true)
    expect(bubbleSeen).toHaveLength(0)
    expect(paletteOpen()).toBe(true)

    // 终端自定义键处理器同样拒绝该组合（双保险，不送 pty）。
    const handler = await terminalKeyHandler()
    const terminalEvent = new KeyboardEvent('keydown', {
      key: 'P',
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    })
    expect(handler(terminalEvent)).toBe(false)
    expect(terminalEvent.defaultPrevented).toBe(true)
    expect(writes()).toHaveLength(0)
  })

  it('IME 组合中让出', async () => {
    render(<App />)
    await screen.findByRole('button', { name: '命令面板' })
    const event = pressCtrlShiftP(document.body, { isComposing: true })
    expect(event.defaultPrevented).toBe(false)
    expect(paletteOpen()).toBe(false)
  })

  it('设置/总览/管理器覆盖层与更新提示打开时让出', async () => {
    render(<App />)
    await screen.findByRole('button', { name: '命令面板' })

    // 设置覆盖层。
    fireEvent.click(screen.getByTestId('settings-open'))
    await screen.findByTestId('settings-dialog')
    expect(pressCtrlShiftP(document.body).defaultPrevented).toBe(false)
    expect(paletteOpen()).toBe(false)
    fireEvent.click(screen.getByTestId('settings-close'))
    await waitFor(() => expect(screen.queryByTestId('settings-dialog')).toBeNull())

    // 全局传输总览。
    fireEvent.click(screen.getByTestId('transfer-overview-open'))
    await screen.findByTestId('transfer-overview')
    expect(pressCtrlShiftP(document.body).defaultPrevented).toBe(false)
    expect(paletteOpen()).toBe(false)
    fireEvent.click(screen.getByTestId('transfer-overview-close'))
    await waitFor(() => expect(screen.queryByTestId('transfer-overview')).toBeNull())

    // 快捷命令管理器覆盖层。
    fireEvent.click(screen.getByTestId('quick-commands-open'))
    await screen.findByTestId('quick-commands-dialog')
    expect(pressCtrlShiftP(document.body).defaultPrevented).toBe(false)
    expect(paletteOpen()).toBe(false)

    // 更新提示（系统级）。
    useUpdateStore.setState({ promptOpen: true })
    expect(pressCtrlShiftP(document.body).defaultPrevented).toBe(false)
    expect(paletteOpen()).toBe(false)
  })

  it('alertdialog 打开时让出', async () => {
    backendCommands = [
      {
        id: 'q1',
        name: '查看日期',
        command: 'date +%F',
        description: null,
        sort_order: 0,
      },
    ]
    render(<App />)
    fireEvent.click(await screen.findByTestId('quick-commands-open'))
    const row = await screen.findByTestId('quick-command-row-q1')
    fireEvent.click(within(row).getByTestId('quick-command-delete-q1'))
    await screen.findByRole('alertdialog')

    expect(pressCtrlShiftP(document.body).defaultPrevented).toBe(false)
    expect(paletteOpen()).toBe(false)
  })

  it('SFTP 面板打开时让出', async () => {
    seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')
    fireEvent.keyDown(document.body, { key: 'F', ctrlKey: true, shiftKey: true })
    await waitFor(() =>
      expect(document.querySelector('.sftp-panel:not(.collapsed)')).not.toBeNull(),
    )

    expect(pressCtrlShiftP(document.body).defaultPrevented).toBe(false)
    expect(paletteOpen()).toBe(false)
  })

  it('SFTP 目录树打开 + 面板打开：Esc 只关面板，树保持打开（复审裁定）', async () => {
    seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')
    fireEvent.keyDown(document.body, { key: 'F', ctrlKey: true, shiftKey: true })
    await waitFor(() =>
      expect(document.querySelector('.sftp-panel:not(.collapsed)')).not.toBeNull(),
    )
    // 工具栏「目录树」入口（远端会话已建立）。
    fireEvent.click(await screen.findByRole('button', { name: '目录树' }))
    const tree = await screen.findByTestId('remote-tree-panel')

    // 键盘激活文件头按钮（无 mousedown）：树保持打开，面板叠加其上。
    fireEvent.click(screen.getByTestId('quick-command-palette-open'))
    const search = await screen.findByTestId('quick-command-palette-search')
    await waitFor(() => expect(document.activeElement).toBe(search))

    fireEvent.keyDown(search, { key: 'Escape' })
    await waitFor(() => expect(paletteOpen()).toBe(false))
    // 裁定：Esc 只关面板；树保持原状（面板关闭后回到原树）。
    expect(tree.isConnected).toBe(true)
    expect(screen.getByTestId('remote-tree-panel')).toBe(tree)
  })

  it('右键菜单打开时 Ctrl+Shift+P：菜单先关闭，面板打开并聚焦搜索（F1）', async () => {
    const seeded = seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')
    const host = screen
      .getByTestId(`pane-terminal-${seeded[0].paneId}`)
      .querySelector('.terminal-host') as HTMLElement

    await waitFor(() => {
      fireEvent.contextMenu(host)
      expect(document.querySelector('.ctx-menu')).not.toBeNull()
    })

    const event = pressCtrlShiftP(document.body)
    expect(event.defaultPrevented).toBe(true)
    expect(document.querySelector('.ctx-menu')).toBeNull()
    expect(paletteOpen()).toBe(true)
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId('quick-command-palette-search'),
      ),
    )
  })

  it('面板已打开时再按 Ctrl+Shift+P：只吞掉组合键，不重复打开', async () => {
    seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')
    await openPaletteViaButton()
    const search = screen.getByTestId('quick-command-palette-search')
    await waitFor(() => expect(document.activeElement).toBe(search))

    const event = pressCtrlShiftP(document.body)
    expect(event.defaultPrevented).toBe(true)
    expect(screen.getAllByTestId('quick-command-palette')).toHaveLength(1)
    expect(document.activeElement).toBe(search)
  })

  it('普通 Esc 关闭后回焦终端（快捷键从终端打开）', async () => {
    const seeded = seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')
    const host = screen
      .getByTestId(`pane-terminal-${seeded[0].paneId}`)
      .querySelector('.terminal-host') as HTMLElement
    expect(host.getAttribute('aria-label')).toBe('终端输入区')
    expect(host.getAttribute('role')).toBe('group')
    host.focus()
    expect(document.activeElement).toBe(host)

    pressCtrlShiftP(host)
    const search = await screen.findByTestId('quick-command-palette-search')
    await waitFor(() => expect(document.activeElement).toBe(search))

    fireEvent.keyDown(search, { key: 'Escape' })
    await waitFor(() => expect(paletteOpen()).toBe(false))
    await waitFor(() => {
      const container = screen.getByTestId(`pane-terminal-${seeded[0].paneId}`)
      expect(container.contains(document.activeElement)).toBe(true)
    })
  })

  it('面板打开时背景 Ctrl+N/T/W/Enter 不穿透；Esc 只关面板', async () => {
    const seeded = seedTabs(['web-01', 'web-02'])
    render(<App />)
    await screen.findAllByRole('tab')
    await openPaletteViaButton()
    const search = screen.getByTestId('quick-command-palette-search')
    const tabsBefore = useWorkspace.getState().tabs.length
    const activeBefore = useWorkspace.getState().activeTabId

    for (const key of ['t', 'w', 'n']) {
      fireEvent.keyDown(search, { key, ctrlKey: true })
    }
    fireEvent.keyDown(search, { key: 'Enter' })
    // 焦点逃逸到 body 时 App 层守卫同样兜底。
    fireEvent.keyDown(document.body, { key: 't', ctrlKey: true })
    fireEvent.keyDown(document.body, { key: 'w', ctrlKey: true })

    expect(useWorkspace.getState().tabs).toHaveLength(tabsBefore)
    expect(useWorkspace.getState().activeTabId).toBe(activeBefore)
    expect(screen.queryByRole('dialog', { name: '新建主机' })).toBeNull()
    expect(paletteOpen()).toBe(true)

    fireEvent.keyDown(search, { key: 'Escape' })
    await waitFor(() => expect(paletteOpen()).toBe(false))
    expect(useWorkspace.getState().tabs).toHaveLength(tabsBefore)
    expect(seeded).toHaveLength(2)
  })
})

describe('App 内发送流程', () => {
  it('成功发送：payload 精确、面板关闭并回焦该 pane 终端', async () => {
    backendCommands = [
      {
        id: 'q1',
        name: '问候',
        command: 'echo hi',
        description: null,
        sort_order: 0,
      },
    ]
    const seeded = seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')
    await openPaletteViaButton()
    await screen.findByTestId('quick-command-option-q1')
    const search = screen.getByTestId('quick-command-palette-search')
    await waitFor(() => expect(document.activeElement).toBe(search))

    fireEvent.keyDown(search, { key: 'Enter' })
    await waitFor(() => expect(paletteOpen()).toBe(false))
    expect(writes()).toEqual([{ id: 101, text: 'echo hi\r' }])
    await waitFor(() => {
      const container = screen.getByTestId(`pane-terminal-${seeded[0].paneId}`)
      expect(container.contains(document.activeElement)).toBe(true)
    })
  })

  it('变量错误：面板保留、显示变量名、不写会话', async () => {
    backendCommands = [
      {
        id: 'q1',
        name: '坏变量',
        command: 'echo {{nope}}',
        description: null,
        sort_order: 0,
      },
    ]
    seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')
    await openPaletteViaButton()
    await screen.findByTestId('quick-command-option-q1')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    const error = await screen.findByTestId('quick-command-palette-error')
    expect(error.textContent).toContain('nope')
    expect(paletteOpen()).toBe(true)
    expect(writes()).toHaveLength(0)
  })

  it('多行命令：确认摘要只含行数与目标，确认后发送并回焦', async () => {
    backendCommands = [
      {
        id: 'q1',
        name: '两行',
        command: 'echo one\necho two',
        description: null,
        sort_order: 0,
      },
    ]
    const seeded = seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')
    await openPaletteViaButton()
    await screen.findByTestId('quick-command-option-q1')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    const dialog = await screen.findByRole('alertdialog')
    const text = dialog.textContent ?? ''
    expect(text).toContain('2')
    expect(text).toContain('web-01')
    expect(text).not.toContain('echo one')

    fireEvent.click(within(dialog).getByRole('button', { name: '发送' }))
    await waitFor(() => expect(paletteOpen()).toBe(false))
    expect(writes()).toEqual([{ id: 101, text: 'echo one\necho two\r' }])
    await waitFor(() => {
      const container = screen.getByTestId(`pane-terminal-${seeded[0].paneId}`)
      expect(container.contains(document.activeElement)).toBe(true)
    })
  })
})
