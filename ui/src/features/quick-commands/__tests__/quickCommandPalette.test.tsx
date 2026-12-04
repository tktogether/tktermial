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
  invokeMock.mockImplementation(async (command: string, args?: unknown) => {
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
      case 'quick_commands_status':
        return { schemaVersion: 1, readOnly: false }
      case 'quick_commands_list':
        return backendCommands.map((item) => ({ ...item }))
      case 'quick_commands_upsert': {
        // 与 core 同语义：末尾 CR/LF 归一、按 id 覆盖并保持位置、新条目追加。
        const command = (args as { command: QuickCommand }).command
        const normalized: QuickCommand = {
          ...command,
          command: command.command.replace(/[\r\n]+$/, ''),
        }
        const index = backendCommands.findIndex((item) => item.id === normalized.id)
        if (index >= 0) {
          backendCommands[index] = {
            ...normalized,
            sort_order: backendCommands[index].sort_order,
          }
        } else {
          backendCommands.push({ ...normalized, sort_order: backendCommands.length })
        }
        return undefined
      }
      case 'quick_commands_delete': {
        const id = (args as { id: string }).id
        backendCommands = backendCommands.filter((item) => item.id !== id)
        return undefined
      }
      case 'quick_commands_reorder': {
        const ids = (args as { ids: string[] }).ids
        const byId = new Map(backendCommands.map((item) => [item.id, item]))
        backendCommands = ids.map((id, index) => ({
          ...(byId.get(id) as QuickCommand),
          sort_order: index,
        }))
        return undefined
      }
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

/** 列表可见顺序（名称列），用于断言管理器修改后的面板顺序。 */
function optionNames(): string[] {
  return screen
    .getAllByRole('option')
    .map(
      (option) =>
        option.querySelector('.quick-command-palette-name')?.textContent ?? '',
    )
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

/** 管理器表单新建一条命令（真实 DOM 输入 + 提交）。 */
async function createCommandInManager(
  name: string,
  commandText: string,
): Promise<void> {
  await screen.findByTestId('quick-commands-count')
  fireEvent.click(screen.getByTestId('quick-commands-new'))
  await screen.findByTestId('quick-command-form')
  fireEvent.change(screen.getByTestId('quick-command-name'), {
    target: { value: name },
  })
  fireEvent.change(screen.getByTestId('quick-command-command'), {
    target: { value: commandText },
  })
  fireEvent.click(screen.getByTestId('quick-command-save'))
  await waitFor(() =>
    expect(screen.queryByTestId('quick-command-form')).toBeNull(),
  )
}

describe('管理 → 面板数据一致性（T4 集成）', () => {
  it('新建/编辑/重排/删除后重新打开面板，读取最新列表与顺序', async () => {
    backendCommands = [
      {
        id: 'q1',
        name: '甲',
        command: 'echo a',
        description: null,
        sort_order: 0,
      },
      {
        id: 'q2',
        name: '乙',
        command: 'echo b',
        description: null,
        sort_order: 1,
      },
    ]
    render(<App />)
    await screen.findByRole('button', { name: '命令面板' })

    // 首次打开读取后端列表与顺序。
    fireEvent.click(screen.getByTestId('quick-command-palette-open'))
    await screen.findByTestId('quick-command-option-q1')
    expect(optionNames()).toEqual(['甲', '乙'])
    fireEvent.click(screen.getByTestId('quick-command-palette-close'))
    await waitFor(() => expect(paletteOpen()).toBe(false))

    // 管理器新建「丙」。
    fireEvent.click(screen.getByTestId('quick-commands-open'))
    await screen.findByTestId('quick-commands-dialog')
    await createCommandInManager('丙', 'echo c')
    await waitFor(() =>
      expect(backendCommands.some((item) => item.name === '丙')).toBe(true),
    )
    const created = backendCommands.find((item) => item.name === '丙')
    expect(created).toBeDefined()

    // 管理器编辑「乙」→「乙改」。
    fireEvent.click(screen.getByTestId('quick-command-edit-q2'))
    await screen.findByTestId('quick-command-form')
    fireEvent.change(screen.getByTestId('quick-command-name'), {
      target: { value: '乙改' },
    })
    fireEvent.click(screen.getByTestId('quick-command-save'))
    await waitFor(() =>
      expect(backendCommands.find((item) => item.id === 'q2')?.name).toBe('乙改'),
    )

    // 重排：丙上移到乙改之前，提交完整 id 集合。
    fireEvent.click(screen.getByTestId(`quick-command-up-${created?.id}`))
    await waitFor(() =>
      expect(backendCommands.map((item) => item.id)).toEqual([
        'q1',
        created?.id,
        'q2',
      ]),
    )

    // 删除「甲」。
    fireEvent.click(screen.getByTestId('quick-command-delete-q1'))
    const confirm = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirm).getByRole('button', { name: '删除' }))
    await waitFor(() =>
      expect(backendCommands.some((item) => item.id === 'q1')).toBe(false),
    )

    // 关闭管理器后重新打开面板：新建/编辑/删除/顺序均反映存储最新值。
    fireEvent.click(screen.getByTestId('quick-commands-close'))
    await waitFor(() =>
      expect(screen.queryByTestId('quick-commands-dialog')).toBeNull(),
    )
    fireEvent.click(screen.getByTestId('quick-command-palette-open'))
    await screen.findByTestId(`quick-command-option-${created?.id}`)
    expect(optionNames()).toEqual(['丙', '乙改'])
    expect(screen.queryByTestId('quick-command-option-q1')).toBeNull()
    expect(backendCommands.map((item) => item.name)).toEqual(['丙', '乙改'])
  })

  it('面板空态 CTA 打开管理器；关闭管理器后焦点回到可见入口而非 body', async () => {
    render(<App />)
    const paletteEntry = await screen.findByTestId('quick-command-palette-open')
    // 真实指针/键盘激活都会先聚焦按钮（测试环境 fireEvent.click 不移动焦点）。
    paletteEntry.focus()
    fireEvent.click(paletteEntry)
    await screen.findByTestId('quick-command-palette-empty')
    const cta = screen.getByTestId('quick-command-palette-open-manager')
    cta.focus()
    fireEvent.click(cta)

    await screen.findByTestId('quick-commands-dialog')
    expect(paletteOpen()).toBe(false)

    fireEvent.click(screen.getByTestId('quick-commands-close'))
    await waitFor(() =>
      expect(screen.queryByTestId('quick-commands-dialog')).toBeNull(),
    )
    // 产品裁定：CTA 不返回面板（面板保持关闭）；焦点归可见文件头入口。
    expect(paletteOpen()).toBe(false)
    expect(document.activeElement).not.toBe(document.body)
    expect(
      document.activeElement?.getAttribute('data-testid'),
    ).toBe('quick-command-palette-open')
  })
})

describe('管理器保存 → 面板发送（T4 集成）', () => {
  it('多行 + 多变量命令：保存去末尾换行，发送 payload 精确单个 \\r', async () => {
    const readText = vi.fn().mockResolvedValue('clip')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText },
    })
    const seeded = seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')

    // 管理器中保存两行、两个剪贴板变量的命令；textarea 按 HTML 规范把
    // CRLF 归一为 LF，末尾换行仍应被保存路径去除。
    fireEvent.click(await screen.findByTestId('quick-commands-open'))
    await screen.findByTestId('quick-commands-dialog')
    await createCommandInManager(
      '两行粘贴',
      'echo {{clipboard}}\r\necho {{clipboard}}\r\n',
    )
    await waitFor(() => expect(backendCommands).toHaveLength(1))
    const saved = backendCommands[0]
    expect(saved.command).toBe('echo {{clipboard}}\necho {{clipboard}}')

    fireEvent.click(screen.getByTestId('quick-commands-close'))
    await waitFor(() =>
      expect(screen.queryByTestId('quick-commands-dialog')).toBeNull(),
    )

    // 面板发送：多行确认摘要不含展开内容，确认后写入单个 \r 终止符。
    fireEvent.click(screen.getByTestId('quick-command-palette-open'))
    fireEvent.click(await screen.findByTestId(`quick-command-option-${saved.id}`))
    const confirm = await screen.findByRole('alertdialog')
    const summary = confirm.textContent ?? ''
    expect(summary).toContain('2')
    expect(summary).toContain('web-01')
    expect(summary).not.toContain('clip')
    fireEvent.click(within(confirm).getByRole('button', { name: '发送' }))

    await waitFor(() => expect(paletteOpen()).toBe(false))
    expect(writes()).toEqual([
      { id: 101, text: 'echo clip\necho clip\r' },
    ])
    expect(readText).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      const container = screen.getByTestId(`pane-terminal-${seeded[0].paneId}`)
      expect(container.contains(document.activeElement)).toBe(true)
    })
    delete (navigator as { clipboard?: unknown }).clipboard
  })
})

describe('面板与更新提示层级（T4 集成）', () => {
  it('提示在面板之上；Esc 只关提示，面板保留并回焦搜索', async () => {
    backendCommands = [
      {
        id: 'q1',
        name: '查看日期',
        command: 'date +%F',
        description: null,
        sort_order: 0,
      },
    ]
    seedTabs(['web-01'])
    render(<App />)
    await screen.findAllByRole('tab')
    await openPaletteViaButton()
    const search = screen.getByTestId('quick-command-palette-search')
    await waitFor(() => expect(document.activeElement).toBe(search))

    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: {
          version: '9.9.9',
          notes: '测试更新',
          date: null,
          download: vi.fn(async () => {}),
          install: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        progress: null,
        error: null,
        promptOpen: true,
      })
    })

    const updateDialog = await waitFor(() => {
      const element = document.querySelector('.update-dialog')
      expect(element).not.toBeNull()
      return element as HTMLElement
    })
    const updateBackdrop = updateDialog.closest('.overlay-backdrop') as HTMLElement
    const paletteBackdrop = screen
      .getByTestId('quick-command-palette')
      .closest('.overlay-backdrop') as HTMLElement
    // 更新提示 55 高于面板基础层 40（背板使用内联 55）。
    expect(updateBackdrop.style.zIndex).toBe('55')
    expect(paletteBackdrop.style.zIndex).toBe('')

    // 焦点归提示，Tab 在提示内循环；面板保持挂载。
    await waitFor(() =>
      expect(updateDialog.contains(document.activeElement)).toBe(true),
    )
    for (let step = 0; step < 4; step += 1) {
      fireEvent.keyDown(document.activeElement ?? updateDialog, { key: 'Tab' })
    }
    expect(updateDialog.contains(document.activeElement)).toBe(true)
    expect(paletteOpen()).toBe(true)

    // Esc 只关更新提示；面板保留并把焦点还给搜索框。
    fireEvent.keyDown(document.activeElement ?? updateDialog, { key: 'Escape' })
    await waitFor(() =>
      expect(document.querySelector('.update-dialog')).toBeNull(),
    )
    expect(paletteOpen()).toBe(true)
    expect(screen.getByTestId('quick-command-option-q1')).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(search))
  })
})

describe('会话生命周期（T4 集成）', () => {
  it('切换页签/关闭页签后重新打开面板：发送目标始终为当前活动页签', async () => {
    backendCommands = [
      {
        id: 'q1',
        name: '问候',
        command: 'echo hi',
        description: null,
        sort_order: 0,
      },
    ]
    const seeded = seedTabs(['web-01', 'web-02'])
    render(<App />)
    await screen.findAllByRole('tab')

    // 活动页签 1：session 101。
    await openPaletteViaButton()
    await screen.findByTestId('quick-command-option-q1')
    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    await waitFor(() =>
      expect(writes()).toEqual([{ id: 101, text: 'echo hi\r' }]),
    )

    // 切换到页签 2 后重新打开：目标为 session 102，旧页签不再写入。
    act(() => {
      useWorkspace.getState().activateTab(seeded[1].tabId)
    })
    fireEvent.click(screen.getByTestId('quick-command-palette-open'))
    await screen.findByTestId('quick-command-option-q1')
    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    await waitFor(() =>
      expect(writes()).toEqual([
        { id: 101, text: 'echo hi\r' },
        { id: 102, text: 'echo hi\r' },
      ]),
    )

    // 关闭页签 2 后活动页签回到 1：再次发送只写 session 101。
    act(() => {
      useWorkspace.getState().closeTab(seeded[1].tabId)
    })
    fireEvent.click(screen.getByTestId('quick-command-palette-open'))
    fireEvent.click(await screen.findByTestId('quick-command-option-q1'))
    await waitFor(() =>
      expect(writes()).toEqual([
        { id: 101, text: 'echo hi\r' },
        { id: 102, text: 'echo hi\r' },
        { id: 101, text: 'echo hi\r' },
      ]),
    )
    expect(useWorkspace.getState().tabs).toHaveLength(1)
  })
})
