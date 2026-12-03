//! 页签右键操作与批量关闭（2026-12-03 spec §2；2026-12-04 裁定 U1–U3/U9）：
//!
//! - 菜单矩阵：不可用项隐藏；重连目标=右键页签 activePane；复制名称/主机写
//!   剪贴板（空标题禁用复制名称）；关闭其他/右侧只发意图。
//! - 右键不激活、Esc/菜单动作后回焦；中键关闭并阻止自动滚动。
//! - App 批量关闭：>1 确认（文案/确认标签「关闭」）、取消回焦右键页签、
//!   先关非活动后关活动、会话 close/传输解绑/自动重连定时器清理、0 页签焦点
//!   到台账筛选框；重复提交幂等。

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import TabBar, { type TabBarProps } from '../TabBar'
import { useWorkspace } from '../../../stores/workspace'
import { failureForCode, type SessionKind } from '../../terminal/session'
import { writeClipboardText } from '../../terminal/clipboard'
import { notifyTransferSessionClosed } from '../../sftp/transferSession'
import type { Bookmark, CredentialSummary } from '../../connections/store'
import '../../../i18n'
import { installBackend, renderApp, seedTabs } from './tabAppHarness'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn(),
  homeDir: vi.fn().mockResolvedValue('/home/user'),
}))
vi.mock('../../terminal/clipboard', () => ({
  writeClipboardText: vi.fn(),
  readClipboardText: vi.fn().mockResolvedValue(null),
  routeCopyPasteKey: vi.fn().mockReturnValue('pass'),
  pasteToSession: vi.fn(),
}))
vi.mock('../../sftp/transferSession', () => ({
  notifyTransferSessionClosed: vi.fn(),
  registerTransferHostSession: vi.fn(),
  replaceTransferHostSession: vi.fn(),
}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    attachCustomKeyEventHandler = vi.fn()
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
const writeClipboardMock = vi.mocked(writeClipboardText)
const notifyTransferMock = vi.mocked(notifyTransferSessionClosed)

type TestEvent = { event: string; id: number; payload: unknown }
const listeners = new Map<string, (event: TestEvent) => void>()

const SSH_KIND: SessionKind = { Ssh: { bookmark_id: 'bm-1' } }
const LOCAL_KIND: SessionKind = { Local: { shell: 'powershell' } }

interface PaneSpec {
  title: string
  host?: string
  kind?: SessionKind
  status?: 'established' | 'failed' | 'disconnected' | 'negotiating'
}

function makeTabs(specs: PaneSpec[]): Array<{ tabId: string; paneId: string }> {
  useWorkspace.setState({ tabs: [], activeTabId: null })
  return specs.map((spec, index) => {
    const { tabId, paneId } = useWorkspace.getState().openTab({
      title: spec.title,
      hostPort: spec.host ?? '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: null,
      kind: spec.kind ?? SSH_KIND,
    })
    if (spec.status === 'failed') {
      useWorkspace
        .getState()
        .setPaneFailed(tabId, paneId, failureForCode('timeout', 'ssh connect failed: timeout'))
    } else if (spec.status === 'negotiating') {
      // 保持协商中（无会话）。
    } else {
      useWorkspace.getState().setPaneSession(tabId, paneId, `s-${index}`)
      if (spec.status === 'disconnected') {
        useWorkspace
          .getState()
          .setPaneDisconnected(
            tabId,
            paneId,
            failureForCode('remote_channel_closed', 'remote channel closed'),
          )
      }
    }
    return { tabId, paneId }
  })
}

function renderBar(activeTabId: string | null, overrides: Partial<TabBarProps> = {}) {
  return render(
    <TabBar
      tabs={useWorkspace.getState().tabs}
      activeTabId={activeTabId}
      onSelect={vi.fn()}
      onClose={vi.fn()}
      onReconnect={vi.fn()}
      onCloseOthers={vi.fn()}
      onCloseRight={vi.fn()}
      {...overrides}
    />,
  )
}

function menuLabels(): string[] {
  return within(screen.getByRole('menu'))
    .getAllByRole('menuitem')
    .map((item) => item.textContent ?? '')
}

function openTabMenu(tabId: string): void {
  fireEvent.contextMenu(screen.getByTestId(`tab-${tabId}`), { clientX: 120, clientY: 48 })
}

function clickMenu(label: string): void {
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: label }))
}

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  useWorkspace.setState({ tabs: [], activeTabId: null })
  listeners.clear()
  vi.clearAllMocks()
  window.localStorage.clear()
  invokeMock.mockReset()
  listenMock.mockReset()
  listenMock.mockImplementation((async (event: string, handler: (e: TestEvent) => void) => {
    listeners.set(event, handler)
    return () => {
      listeners.delete(event)
    }
  }) as never)
  getVersionMock.mockReset()
  getVersionMock.mockResolvedValue('0.1.0')
  downloadDirMock.mockReset()
  downloadDirMock.mockResolvedValue('/home/user/Downloads')
  installBackend(invokeMock)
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
  vi.useRealTimers()
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

describe('右键菜单矩阵（不可用项隐藏）', () => {
  it('established / failed / disconnected / negotiating / 本地会话按活动 pane 裁剪', () => {
    const ids = makeTabs([
      { title: 'ok' },
      { title: 'failed', status: 'failed' },
      { title: 'down', status: 'disconnected' },
      { title: 'nego', status: 'negotiating' },
      { title: 'local', kind: LOCAL_KIND, host: 'powershell' },
    ])
    renderBar(ids[0].tabId)

    openTabMenu(ids[0].tabId)
    expect(menuLabels()).toEqual(['复制名称', '复制主机地址', '关闭会话', '关闭其他', '关闭右侧'])
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

    for (const id of [ids[1].tabId, ids[2].tabId]) {
      openTabMenu(id)
      expect(menuLabels()[0]).toBe('重新连接')
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    }

    openTabMenu(ids[3].tabId)
    expect(menuLabels()).not.toContain('重新连接')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

    openTabMenu(ids[4].tabId)
    expect(menuLabels()).not.toContain('复制主机地址')
  })

  it('单页签隐藏关闭其他/关闭右侧；空标题复制名称用主机/未命名回退且可用', () => {
    const single = makeTabs([{ title: 'solo' }])
    renderBar(single[0].tabId)
    openTabMenu(single[0].tabId)
    expect(menuLabels()).toEqual(['复制名称', '复制主机地址', '关闭会话'])
    cleanup()

    const pair = makeTabs([
      { title: 'web-01' },
      { title: '', host: '10.9.9.9:22' },
    ])
    renderBar(pair[0].tabId)
    openTabMenu(pair[0].tabId)
    expect(menuLabels()).toContain('关闭其他')
    expect(menuLabels()).toContain('关闭右侧')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

    openTabMenu(pair[1].tabId)
    expect(menuLabels()).toContain('关闭其他')
    expect(menuLabels()).not.toContain('关闭右侧')
    const copyName = within(screen.getByRole('menu')).getByRole('menuitem', { name: '复制名称' })
    expect(copyName.hasAttribute('disabled')).toBe(false)
    fireEvent.click(copyName)
    expect(writeClipboardMock).toHaveBeenCalledWith('10.9.9.9:22')

    // 无标题且无主机 → 复制「未命名页签」。
    cleanup()
    const untitled = makeTabs([{ title: '', host: '' }])
    renderBar(untitled[0].tabId)
    openTabMenu(untitled[0].tabId)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '复制名称' }))
    expect(writeClipboardMock).toHaveBeenCalledWith('未命名页签')
  })

  it('右键不改变活动页签；Esc 关闭回焦该页签', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    const onSelect = vi.fn()
    renderBar(ids[0].tabId, { onSelect })
    const tab = screen.getByTestId(`tab-${ids[1].tabId}`)
    openTabMenu(ids[1].tabId)
    expect(onSelect).not.toHaveBeenCalled()
    expect(tab.getAttribute('aria-selected')).toBe('false')

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(tab)
  })

  it('菜单打开期间活动页签或页签集合变化时关闭', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    const { rerender } = renderBar(ids[0].tabId)
    openTabMenu(ids[1].tabId)
    expect(screen.getByRole('menu')).toBeTruthy()

    rerender(
      <TabBar
        tabs={useWorkspace.getState().tabs}
        activeTabId={ids[1].tabId}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onReconnect={vi.fn()}
        onCloseOthers={vi.fn()}
        onCloseRight={vi.fn()}
      />,
    )
    expect(screen.queryByRole('menu')).toBeNull()

    // 切回打开时的快照也不得复活（F4：隐藏即清空状态）。
    rerender(
      <TabBar
        tabs={useWorkspace.getState().tabs}
        activeTabId={ids[0].tabId}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onReconnect={vi.fn()}
        onCloseOthers={vi.fn()}
        onCloseRight={vi.fn()}
      />,
    )
    expect(screen.queryByRole('menu')).toBeNull()

    openTabMenu(ids[1].tabId)
    rerender(
      <TabBar
        tabs={useWorkspace.getState().tabs.filter((tab) => tab.id !== ids[0].tabId)}
        activeTabId={ids[1].tabId}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onReconnect={vi.fn()}
        onCloseOthers={vi.fn()}
        onCloseRight={vi.fn()}
      />,
    )
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('动作接线：复制名称/主机、关闭、关闭其他/右侧、重新连接', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02', status: 'failed' },
      { title: 'web-03' },
    ])
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const onReconnect = vi.fn()
    const onCloseOthers = vi.fn()
    const onCloseRight = vi.fn()
    renderBar(ids[0].tabId, { onSelect, onClose, onReconnect, onCloseOthers, onCloseRight })

    openTabMenu(ids[1].tabId)
    clickMenu('重新连接')
    expect(onReconnect).toHaveBeenCalledWith(ids[1].tabId)

    openTabMenu(ids[1].tabId)
    clickMenu('复制名称')
    expect(writeClipboardMock).toHaveBeenCalledWith('web-02')

    openTabMenu(ids[1].tabId)
    clickMenu('复制主机地址')
    expect(writeClipboardMock).toHaveBeenCalledWith('10.0.0.1:22')

    openTabMenu(ids[1].tabId)
    clickMenu('关闭会话')
    expect(onClose).toHaveBeenCalledWith(ids[1].tabId)

    openTabMenu(ids[1].tabId)
    clickMenu('关闭其他')
    expect(onCloseOthers).toHaveBeenCalledWith(ids[1].tabId)

    openTabMenu(ids[1].tabId)
    clickMenu('关闭右侧')
    expect(onCloseRight).toHaveBeenCalledWith(ids[1].tabId)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('中键关闭：阻止按下默认（自动滚动）且不触发激活', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    const onSelect = vi.fn()
    const onClose = vi.fn()
    renderBar(ids[0].tabId, { onSelect, onClose })
    const tab = screen.getByTestId(`tab-${ids[1].tabId}`)

    expect(fireEvent.mouseDown(tab, { button: 1 })).toBe(false)
    const auxClick = (button: number): boolean =>
      fireEvent(tab, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button }))
    expect(auxClick(1)).toBe(false)
    expect(onClose).toHaveBeenCalledWith(ids[1].tabId)
    expect(onSelect).not.toHaveBeenCalled()

    auxClick(0)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('App 批量关闭与重连目标', () => {
  it('重新连接目标 = 右键页签的 activePane（分屏另一 pane 保持原会话）', async () => {
    const ids = seedTabs(['web-01'])
    const second = useWorkspace.getState().split(ids[0].tabId, 'vertical') as string
    useWorkspace.getState().setPaneSession(ids[0].tabId, second, '202')
    useWorkspace.getState().activatePane(ids[0].tabId, second)
    useWorkspace
      .getState()
      .setPaneFailed(
        ids[0].tabId,
        second,
        failureForCode('timeout', 'ssh connect failed: timeout'),
      )
    await renderApp()

    openTabMenu(ids[0].tabId)
    expect(menuLabels()[0]).toBe('重新连接')
    clickMenu('重新连接')

    await waitFor(() => {
      const tab = useWorkspace.getState().tabs.find((item) => item.id === ids[0].tabId)
      const pane = tab?.panes.find((item) => item.id === second)
      expect(pane?.sessionId).toBe('7')
    })
    const tab = useWorkspace.getState().tabs[0]
    expect(tab.panes.find((pane) => pane.id === ids[0].paneId)?.sessionId).toBe('101')
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'session_open'),
    ).toHaveLength(1)
  })

  it('关闭其他 >1：确认文案/标签、取消回焦右键页签、确认后仅保留锚点', async () => {
    const ids = seedTabs(['web-01', 'web-02', 'web-03'])
    await renderApp()

    openTabMenu(ids[2].tabId)
    expect(useWorkspace.getState().activeTabId).toBe(ids[0].tabId)
    clickMenu('关闭其他')
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain(
      '将关闭 2 个页签（含分屏）及其终端会话，终端输出与传输将停止。',
    )
    expect(within(dialog).getByRole('button', { name: '关闭' })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(useWorkspace.getState().tabs).toHaveLength(3)
    // F16：取消回焦右键页签（waitFor 消除对话框卸载与焦点的时序差）。
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId(`tab-${ids[2].tabId}`)),
    )

    openTabMenu(ids[2].tabId)
    clickMenu('关闭其他')
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '关闭' }),
    )
    await waitFor(() =>
      expect(useWorkspace.getState().tabs.map((tab) => tab.id)).toEqual([ids[2].tabId]),
    )
    // 右键页签存活 → 激活并聚焦它（F12）。
    expect(useWorkspace.getState().activeTabId).toBe(ids[2].tabId)
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId(`tab-${ids[2].tabId}`)),
    )
    expect(screen.getByTestId(`tab-${ids[2].tabId}`).getAttribute('aria-selected')).toBe('true')
    // 先关非活动（web-02/102）、后关活动（web-01/101）。
    const closed = invokeMock.mock.calls
      .filter(([command]) => command === 'session_close')
      .map(([, args]) => (args as { id: number }).id)
    expect(closed).toEqual([102, 101])
    expect(notifyTransferMock.mock.calls.map(([id]) => id)).toEqual(['102', '101'])
  })

  it('关闭右侧 >1 确认；仅 1 个目标直接关闭不弹确认', async () => {
    const ids = seedTabs(['web-01', 'web-02', 'web-03', 'web-04'])
    await renderApp()

    openTabMenu(ids[0].tabId)
    clickMenu('关闭右侧')
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('将关闭 3 个页签')
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }))
    await waitFor(() =>
      expect(useWorkspace.getState().tabs.map((tab) => tab.id)).toEqual([ids[0].tabId]),
    )
  })

  it('关闭右侧仅 1 个目标：直接关闭', async () => {
    const ids = seedTabs(['web-01', 'web-02', 'web-03'])
    await renderApp()
    openTabMenu(ids[1].tabId)
    clickMenu('关闭右侧')
    await waitFor(() =>
      expect(useWorkspace.getState().tabs.map((tab) => tab.id)).toEqual([ids[0].tabId, ids[1].tabId]),
    )
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('右键关闭后焦点落右邻，末页签落左邻（F13）', async () => {
    const ids = seedTabs(['web-01', 'web-02', 'web-03'])
    await renderApp()

    openTabMenu(ids[1].tabId)
    clickMenu('关闭会话')
    await waitFor(() =>
      expect(useWorkspace.getState().tabs.map((tab) => tab.id)).toEqual([
        ids[0].tabId,
        ids[2].tabId,
      ]),
    )
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId(`tab-${ids[2].tabId}`)),
    )

    openTabMenu(ids[2].tabId)
    clickMenu('关闭会话')
    await waitFor(() =>
      expect(useWorkspace.getState().tabs.map((tab) => tab.id)).toEqual([ids[0].tabId]),
    )
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId(`tab-${ids[0].tabId}`)),
    )
  })

  it('关闭会话失败：role=alert 错误条列出页签/会话，重试成功后清除（批量同样）', async () => {
    const base = invokeMock.getMockImplementation()!
    let failClose = true
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'session_close' && failClose) throw new Error('close failed')
      return base(command, args as never)
    })
    const ids = seedTabs(['web-01', 'web-02', 'web-03'])
    await renderApp()

    openTabMenu(ids[2].tabId)
    clickMenu('关闭其他')
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '关闭' }),
    )
    await waitFor(() =>
      expect(useWorkspace.getState().tabs.map((tab) => tab.id)).toEqual([ids[2].tabId]),
    )

    const bar = await screen.findByTestId('tab-close-error')
    expect(bar.getAttribute('role')).toBe('alert')
    expect(bar.textContent).toContain('web-01')
    expect(bar.textContent).toContain('web-02')
    expect(bar.textContent).toContain('101')
    expect(bar.textContent).toContain('102')

    failClose = false
    fireEvent.click(within(bar).getByRole('button', { name: '重试关闭' }))
    await waitFor(() => expect(screen.queryByTestId('tab-close-error')).toBeNull())
  })

  it('晚到 session_open 回收失败：错误条可见，重试失败保留、成功清除（N1）', async () => {
    const bookmark: Bookmark = {
      id: 'b1',
      name: 'web-01',
      group_id: null,
      host: '10.0.0.8',
      port: 22,
      username: 'root',
      credential_id: 'c1',
      color: null,
      favorite: false,
      last_connected_at: null,
    }
    const credential: CredentialSummary = { id: 'c1', name: '主机凭证', kind: 'password' }
    let resolveOpen!: (sessionId: number) => void
    const openPromise = new Promise<number>((resolve) => {
      resolveOpen = resolve
    })
    let failClose = true
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked' }
        case 'bookmarks_list':
          return [bookmark]
        case 'groups_list':
          return []
        case 'credentials_list':
          return [credential]
        case 'known_hosts_list':
        case 'transfer_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        case 'session_open':
          return openPromise
        case 'session_close':
          if (failClose) throw new Error('close failed')
          return undefined
        default:
          return undefined
      }
    })

    render(<App />)
    fireEvent.doubleClick(await screen.findByTestId('ledger-b1'))
    await screen.findAllByRole('tab')
    fireEvent.click(
      screen
        .getByTestId(`tab-${useWorkspace.getState().tabs[0].id}`)
        .querySelector('.tab-close') as Element,
    )
    await waitFor(() => expect(useWorkspace.getState().tabs).toHaveLength(0))

    await act(async () => {
      resolveOpen(77)
      await Promise.resolve()
    })
    const bar = await screen.findByTestId('tab-close-error')
    expect(bar.textContent).toContain('会话 77')

    // 重试仍失败：错误条保留。
    fireEvent.click(within(bar).getByRole('button', { name: '重试关闭' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('tab-close-error')).toBeTruthy()

    failClose = false
    fireEvent.click(
      within(screen.getByTestId('tab-close-error')).getByRole('button', { name: '重试关闭' }),
    )
    await waitFor(() => expect(screen.queryByTestId('tab-close-error')).toBeNull())
  })

  it('终端“断开连接”close 失败：错误条可见，重试失败保留、成功清除（N1）', async () => {
    const ids = seedTabs(['web-01'])
    await renderApp()
    const base = invokeMock.getMockImplementation()!
    let failClose = true
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'session_close' && failClose) throw new Error('close failed')
      return base(command, args as never)
    })

    // 与 R3 相同：TerminalView 的 contextmenu 监听在 effect 中挂载，重试触发
    // 直至菜单出现再点击；断言语义不变。
    await waitFor(() => {
      const host = screen
        .getByTestId(`pane-terminal-${ids[0].paneId}`)
        .querySelector('.terminal-host') as HTMLElement
      fireEvent.contextMenu(host)
      expect(document.querySelector('.ctx-menu')).not.toBeNull()
    })
    fireEvent.click(
      within(document.querySelector('.ctx-menu') as HTMLElement).getByRole('menuitem', {
        name: '断开连接',
      }),
    )

    const bar = await screen.findByTestId('tab-close-error')
    expect(bar.textContent).toContain('web-01')
    fireEvent.click(within(bar).getByRole('button', { name: '重试关闭' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('tab-close-error')).toBeTruthy()

    failClose = false
    fireEvent.click(
      within(screen.getByTestId('tab-close-error')).getByRole('button', { name: '重试关闭' }),
    )
    await waitFor(() => expect(screen.queryByTestId('tab-close-error')).toBeNull())
  })

  it('终端断开失败标签按 title→hostPort 回退（R3）', async () => {
    useWorkspace.setState({ tabs: [], activeTabId: null })
    const { tabId, paneId } = useWorkspace.getState().openTab({
      title: '',
      hostPort: 'host-fb:22',
      authLabel: '口令',
      bookmarkId: null,
      kind: { Ssh: { bookmark_id: 'bm-1' } },
    })
    useWorkspace.getState().setPaneSession(tabId, paneId, '301')
    await renderApp()
    const base = invokeMock.getMockImplementation()!
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'session_close') throw new Error('close failed')
      return base(command, args as never)
    })

    // R5：TerminalView 的 contextmenu 监听在其 effect 中挂载，App 解锁提交与
    // 监听落地之间可能有一拍延迟（全量并发/慢机可复现）。重试触发直至菜单
    // 出现，再执行点击；菜单必须出现才可继续，断言语义不变。
    await waitFor(() => {
      const host = screen
        .getByTestId(`pane-terminal-${paneId}`)
        .querySelector('.terminal-host') as HTMLElement
      fireEvent.contextMenu(host)
      expect(document.querySelector('.ctx-menu')).not.toBeNull()
    })
    fireEvent.click(
      within(document.querySelector('.ctx-menu') as HTMLElement).getByRole('menuitem', {
        name: '断开连接',
      }),
    )
    const bar = await screen.findByTestId('tab-close-error')
    expect(bar.textContent).toContain('host-fb:22')
  })

  it('确认框打开期间重复提交幂等（目标快照不变）', async () => {
    const ids = seedTabs(['web-01', 'web-02', 'web-03'])
    await renderApp()
    openTabMenu(ids[2].tabId)
    clickMenu('关闭其他')
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('2 个页签')

    openTabMenu(ids[1].tabId)
    clickMenu('关闭其他')
    expect(useWorkspace.getState().tabs).toHaveLength(3)
    expect(screen.getByRole('alertdialog').textContent).toContain('2 个页签')
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }))
    expect(useWorkspace.getState().tabs).toHaveLength(3)
  })

  it('关闭最后一个页签后焦点落台账筛选框', async () => {
    seedTabs(['solo'])
    await renderApp()
    fireEvent.click(screen.getByTestId(`tab-${useWorkspace.getState().tabs[0].id}`).querySelector('.tab-close') as Element)
    await waitFor(() => expect(useWorkspace.getState().tabs).toHaveLength(0))
    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('.ledger-filter input')),
    )
  })

  it('批量关闭目标页签时拒绝其挂起的指纹确认（hostkey_decision=false）', async () => {
    const bookmark: Bookmark = {
      id: 'b1',
      name: 'web-01',
      group_id: null,
      host: '10.0.0.8',
      port: 22,
      username: 'root',
      credential_id: 'c1',
      color: null,
      favorite: false,
      last_connected_at: null,
    }
    const credential: CredentialSummary = { id: 'c1', name: '主机凭证', kind: 'password' }
    let pendingOpen: { promise: Promise<number>; resolve: (value: number) => void } | null = null
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked' }
        case 'bookmarks_list':
          return [bookmark]
        case 'groups_list':
          return []
        case 'credentials_list':
          return [credential]
        case 'known_hosts_list':
        case 'transfer_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        case 'session_open': {
          if (pendingOpen !== null) return 7
          let resolve!: (value: number) => void
          const promise = new Promise<number>((res) => {
            resolve = res
          })
          pendingOpen = { promise, resolve }
          return promise
        }
        default:
          return undefined
      }
    })

    render(<App />)
    // 无页签时台账可见：双击主机发起首个（SSH）连接并挂起在指纹确认。
    fireEvent.doubleClick(await screen.findByTestId('ledger-b1'))
    await screen.findAllByRole('tab')
    await waitFor(() =>
      expect([...listeners.keys()].some((name) => name.startsWith('session://hostkey/'))).toBe(
        true,
      ),
    )

    // 先新建本机页签（作为批量关闭的锚点），再触发指纹确认。
    fireEvent.keyDown(document.body, { key: 't', ctrlKey: true })
    await waitFor(() => expect(useWorkspace.getState().tabs).toHaveLength(2))

    const hostkeyEvent = [...listeners.keys()].find((name) =>
      name.startsWith('session://hostkey/'),
    )!
    const token = hostkeyEvent.slice('session://hostkey/'.length)
    act(() => {
      listeners.get(hostkeyEvent)!({
        event: hostkeyEvent,
        id: 0,
        payload: {
          host: '10.0.0.8',
          port: 22,
          fingerprint: 'SHA256:test',
          needs_confirm: true,
        },
      })
    })

    const local = useWorkspace
      .getState()
      .tabs.find((tab) => 'Local' in tab.panes[0].kind)!
    openTabMenu(local.id)
    clickMenu('关闭其他')
    await waitFor(() =>
      expect(useWorkspace.getState().tabs.some((tab) => tab.id === local.id)).toBe(true),
    )
    expect(useWorkspace.getState().tabs).toHaveLength(1)
    await waitFor(() => {
      const respond = invokeMock.mock.calls.find(
        ([command]) => command === 'session_hostkey_respond',
      )
      expect(respond?.[1]).toMatchObject({ token, accept: false })
    })
  })

  it('批量关闭取消自动重连定时器：关闭后推进时间不再发起 session_open', async () => {
    const ids = seedTabs(['web-01', 'web-02'])
    await renderApp()
    await waitFor(() => expect(listeners.has('session://closed/101')).toBe(true))

    const handler = listeners.get('session://closed/101')!
    vi.useFakeTimers()
    act(() => {
      handler({
        event: 'session://closed/101',
        id: 0,
        payload: failureForCode('remote_channel_closed', 'remote channel closed'),
      })
    })
    expect(
      useWorkspace.getState().tabs[0].panes[0].status,
    ).toBe('disconnected')

    // 关闭其他（目标=活动页签 web-01，单目标直接关闭）→ cancelAutoReconnect。
    openTabMenu(ids[1].tabId)
    clickMenu('关闭其他')
    // 关闭路径同步写 store；此时使用假定时器，不能用 waitFor 轮询。
    expect(useWorkspace.getState().tabs).toHaveLength(1)

    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'session_open'),
    ).toHaveLength(0)
  })
})
