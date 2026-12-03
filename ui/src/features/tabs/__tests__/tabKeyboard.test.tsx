//! 页签键盘与 ARIA（2026-12-04 裁定 U4/U7）：
//!
//! - roving tabindex（活动 0、其余 -1）；ArrowLeft/Right/Home/End 移动并激活；
//!   Delete 关闭；关闭位 tabIndex=-1；Shift+F10/菜单键打开右键菜单。
//! - Ctrl+Tab / Ctrl+Shift+Tab 捕获阶段循环切换（terminal 聚焦时同样生效、
//!   不向终端写入 Tab），首尾循环；IME/alertdialog/设置覆盖层打开时让出；
//!   切换后活动页签滚入可见。

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import TabBar, { type TabBarProps } from '../TabBar'
import SplitPane from '../SplitPane'
import { useWorkspace, type Tab } from '../../../stores/workspace'
import '../../../i18n'
import { installBackend, renderApp, renderAppEmpty, seedTabs } from './tabAppHarness'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn(),
  homeDir: vi.fn().mockResolvedValue('/home/user'),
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

function makeTabs(titles: string[]): Array<{ tabId: string; paneId: string }> {
  useWorkspace.setState({ tabs: [], activeTabId: null })
  return titles.map((title, index) => {
    const { tabId, paneId } = useWorkspace.getState().openTab({
      title,
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: null,
      kind: { Ssh: { bookmark_id: 'bm-1' } },
    })
    useWorkspace.getState().setPaneSession(tabId, paneId, String(201 + index))
    return { tabId, paneId }
  })
}

/** 种子化一个真实分屏页签：两个 pane 均有会话，活动 pane 指回第一个。 */
function seedSplitTab(): { tabId: string; paneId: string; secondPaneId: string } {
  useWorkspace.setState({ tabs: [], activeTabId: null })
  const { tabId, paneId } = useWorkspace.getState().openTab({
    title: 'split-host',
    hostPort: '10.0.0.1:22',
    authLabel: '口令',
    bookmarkId: null,
    kind: { Ssh: { bookmark_id: 'bm-1' } },
  })
  useWorkspace.getState().setPaneSession(tabId, paneId, '301')
  const secondPaneId = useWorkspace.getState().split(tabId, 'vertical') as string
  useWorkspace.getState().setPaneSession(tabId, secondPaneId, '302')
  // 第二个 pane 可见但非活动：活动 pane 显式指回第一个。
  useWorkspace.getState().activatePane(tabId, paneId)
  return { tabId, paneId, secondPaneId }
}

function renderBar(
  tabs: Tab[],
  activeTabId: string | null,
  overrides: Partial<TabBarProps> = {},
) {
  return render(
    <TabBar
      tabs={tabs}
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

let scrollCalls: HTMLElement[] = []

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  HTMLElement.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) {
    scrollCalls.push(this)
  })
})

beforeEach(() => {
  useWorkspace.setState({ tabs: [], activeTabId: null })
  scrollCalls = []
  mockXterm.keyHandlers.length = 0
  window.localStorage.clear()
  invokeMock.mockReset()
  listenMock.mockReset()
  listenMock.mockImplementation((async () => () => {}) as never)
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
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

describe('页签 roving tabindex 与方向键', () => {
  it('活动页签 tabIndex=0、其余 -1；aria-controls 指向 tabpanel', () => {
    const ids = makeTabs(['web-01', 'web-02', 'web-03'])
    renderBar(useWorkspace.getState().tabs, ids[1].tabId)
    const tabs = screen.getAllByRole('tab')
    expect(tabs[1].getAttribute('tabindex')).toBe('0')
    expect(tabs[0].getAttribute('tabindex')).toBe('-1')
    expect(tabs[2].getAttribute('tabindex')).toBe('-1')
    expect(tabs[1].getAttribute('aria-controls')).toBe(`tabpanel-${ids[1].tabId}`)
  })

  it('ArrowRight/Left 循环、Home/End 移动并激活；关闭位 tabIndex=-1', () => {
    const ids = makeTabs(['web-01', 'web-02', 'web-03'])
    const onSelect = vi.fn()
    renderBar(useWorkspace.getState().tabs, ids[1].tabId, { onSelect })
    const tabs = screen.getAllByRole('tab')

    fireEvent.keyDown(tabs[1], { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(ids[2].tabId)
    expect(document.activeElement).toBe(tabs[2])

    fireEvent.keyDown(tabs[2], { key: 'ArrowRight' })
    expect(onSelect).toHaveBeenLastCalledWith(ids[0].tabId)
    expect(document.activeElement).toBe(tabs[0])

    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' })
    expect(onSelect).toHaveBeenLastCalledWith(ids[2].tabId)

    fireEvent.keyDown(tabs[2], { key: 'Home' })
    expect(onSelect).toHaveBeenLastCalledWith(ids[0].tabId)
    fireEvent.keyDown(tabs[0], { key: 'End' })
    expect(onSelect).toHaveBeenLastCalledWith(ids[2].tabId)

    for (const tab of tabs) {
      const close = tab.querySelector('.tab-close') as HTMLButtonElement
      expect(close.getAttribute('tabindex')).toBe('-1')
    }
  })

  it('Delete 关闭聚焦页签；关闭位键盘焦点仍可原生激活', () => {
    const ids = makeTabs(['web-01', 'web-02'])
    const onClose = vi.fn()
    const onSelect = vi.fn()
    renderBar(useWorkspace.getState().tabs, ids[0].tabId, { onSelect, onClose })
    const tabs = screen.getAllByRole('tab')

    fireEvent.keyDown(tabs[1], { key: 'Delete' })
    expect(onClose).toHaveBeenCalledWith(ids[1].tabId)
    expect(onSelect).not.toHaveBeenCalled()

    const close = tabs[1].querySelector('.tab-close') as HTMLButtonElement
    close.focus()
    const notBlocked = fireEvent.keyDown(close, { key: 'Enter' })
    expect(notBlocked).toBe(true)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('Shift+F10 与菜单键打开右键菜单并锚定页签，Esc 回焦页签', () => {
    const ids = makeTabs(['web-01', 'web-02'])
    renderBar(useWorkspace.getState().tabs, ids[0].tabId)
    const tab = screen.getByTestId(`tab-${ids[1].tabId}`)

    fireEvent.keyDown(tab, { key: 'F10', shiftKey: true })
    const menu = screen.getByRole('menu')
    expect(within(menu).getAllByRole('menuitem').length).toBeGreaterThan(0)
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(tab)

    fireEvent.keyDown(tab, { key: 'ContextMenu' })
    expect(screen.getByRole('menu')).toBeTruthy()
  })

  it('SplitPane 页签体为 tabpanel 并关联页签 id', () => {
    const ids = makeTabs(['web-01'])
    renderBar(useWorkspace.getState().tabs, ids[0].tabId)
    render(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={ids[0].tabId}
        onActivatePane={vi.fn()}
        onClosePane={vi.fn()}
        onSessionClosed={vi.fn()}
        onRatioChange={vi.fn()}
      />,
    )
    const panel = screen.getByRole('tabpanel')
    expect(panel.getAttribute('id')).toBe(`tabpanel-${ids[0].tabId}`)
    expect(panel.getAttribute('aria-labelledby')).toBe(`tab-${ids[0].tabId}`)
  })
})

/** 派发真实的可取消 keydown，返回事件本体（断言 defaultPrevented）。 */
function pressCtrlTab(target: EventTarget, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Tab',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

/** 等待 TerminalView 挂载 effect 注册自定义键处理器后取最新一个。
 * renderApp 只保证页签行已提交；终端子树的 effect 在并行负载下晚于
 * 该提交冲刷，读取前必须重试等待（不引入固定延时）。 */
async function terminalKeyHandler(): Promise<(event: KeyboardEvent) => boolean> {
  await waitFor(() => expect(mockXterm.keyHandlers.length).toBeGreaterThan(0), {
    timeout: 3000,
  })
  return mockXterm.keyHandlers[mockXterm.keyHandlers.length - 1]
}

describe('Ctrl+Tab / Ctrl+Shift+Tab（App 级）', () => {
  it('终端区域聚焦时循环切换、首尾循环、阻止默认且不写终端', async () => {
    const ids = seedTabs(['web-01', 'web-02', 'web-03'])
    await renderApp()
    const terminalArea = screen.getByTestId(`tab-body-${ids[0].tabId}`)

    const first = pressCtrlTab(terminalArea)
    expect(first.defaultPrevented).toBe(true)
    expect(useWorkspace.getState().activeTabId).toBe(ids[1].tabId)
    // 切换后活动页签滚入可见。
    expect(
      scrollCalls.some((element) => element.dataset.tabId === ids[1].tabId),
    ).toBe(true)

    expect(pressCtrlTab(terminalArea).defaultPrevented).toBe(true)
    expect(useWorkspace.getState().activeTabId).toBe(ids[2].tabId)
    expect(pressCtrlTab(terminalArea).defaultPrevented).toBe(true)
    expect(useWorkspace.getState().activeTabId).toBe(ids[0].tabId)

    expect(pressCtrlTab(terminalArea, { shiftKey: true }).defaultPrevented).toBe(true)
    expect(useWorkspace.getState().activeTabId).toBe(ids[2].tabId)

    // 终端自定义键处理器对 Ctrl+Tab / Ctrl+Shift+Tab 返回 false（不送 pty）。
    const handler = await terminalKeyHandler()
    expect(handler).toBeDefined()
    for (const shiftKey of [false, true]) {
      const event = new KeyboardEvent('keydown', {
        key: 'Tab',
        ctrlKey: true,
        shiftKey,
        cancelable: true,
      })
      expect(handler(event)).toBe(false)
      expect(event.defaultPrevented).toBe(true)
    }
    // 终端不得收到按键：没有任何 session_write。
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'session_write'),
    ).toHaveLength(0)
  })

  it('页签切换关闭隐藏终端的右键菜单并释放 Escape（T2 F1）', async () => {
    const ids = seedTabs(['web-01', 'web-02'])
    await renderApp()
    const hostA = screen
      .getByTestId(`pane-terminal-${ids[0].paneId}`)
      .querySelector('.terminal-host') as HTMLElement

    // TerminalView 的 contextmenu 监听在 effect 中挂载，重试直到菜单出现。
    await waitFor(() => {
      fireEvent.contextMenu(hostA)
      expect(document.querySelector('.ctx-menu')).not.toBeNull()
    })

    const switched = pressCtrlTab(document.body)
    expect(switched.defaultPrevented).toBe(true)
    expect(useWorkspace.getState().activeTabId).toBe(ids[1].tabId)
    // 隐藏页签 A 的菜单随 active=false 关闭。
    expect(document.querySelector('.ctx-menu')).toBeNull()

    // B 上 Escape 继续冒泡（隐藏 A 的捕获监听不再拦截）且无默认阻止。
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

    // 切回 A：旧菜单不恢复。
    pressCtrlTab(document.body)
    expect(useWorkspace.getState().activeTabId).toBe(ids[0].tabId)
    expect(document.querySelector('.ctx-menu')).toBeNull()
  })

  it('0/1 页签：Ctrl+Tab 一律阻断默认，但不切换；1 页签终端同样不接收', async () => {
    await renderAppEmpty()
    expect(pressCtrlTab(document.body).defaultPrevented).toBe(true)
    expect(useWorkspace.getState().activeTabId).toBeNull()

    cleanup()
    seedTabs(['solo'])
    await renderApp()
    const soloTabId = useWorkspace.getState().tabs[0].id
    const one = pressCtrlTab(screen.getByTestId(`tab-body-${soloTabId}`))
    expect(one.defaultPrevented).toBe(true)
    expect(useWorkspace.getState().activeTabId).toBe(soloTabId)

    const handler = await terminalKeyHandler()
    expect(handler).toBeDefined()
    const terminalEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      ctrlKey: true,
      cancelable: true,
    })
    expect(handler(terminalEvent)).toBe(false)
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'session_write'),
    ).toHaveLength(0)
  })

  it('IME 组合中让出', async () => {
    const ids = seedTabs(['web-01', 'web-02'])
    await renderApp()
    const event = pressCtrlTab(document.body, { isComposing: true })
    expect(event.defaultPrevented).toBe(false)
    expect(useWorkspace.getState().activeTabId).toBe(ids[0].tabId)
  })

  it('设置覆盖层打开时让出', async () => {
    const ids = seedTabs(['web-01', 'web-02'])
    await renderApp()
    fireEvent.click(screen.getByTestId('settings-open'))
    await screen.findByRole('dialog', { name: '设置' })
    // 设置页焦点陷阱会接管 Tab 的默认行为；此处只断言 Ctrl+Tab 不切换页签。
    fireEvent.keyDown(document.body, { key: 'Tab', ctrlKey: true })
    expect(useWorkspace.getState().activeTabId).toBe(ids[0].tabId)
  })

  it('面板打开时 Ctrl+W 关闭活动页签：搜索框卸载后焦点落当前行（N4）', async () => {
    seedTabs(Array.from({ length: 9 }, (_, index) => `web-${index + 1}`))
    await renderApp()
    fireEvent.click(screen.getByTestId('tab-overflow-btn'))
    const search = screen.getByTestId('tab-overflow-search')
    expect(document.activeElement).toBe(search)

    fireEvent.keyDown(search, { key: 'w', ctrlKey: true })
    await waitFor(() => expect(useWorkspace.getState().tabs).toHaveLength(8))
    const activeId = useWorkspace.getState().activeTabId
    expect(activeId).not.toBeNull()
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId(`tab-overflow-row-${activeId}`),
      ),
    )
  })

  it('面板内连续 Ctrl+W（9→…→1→0）：焦点始终留在面板，0 页签回台账（R1）', async () => {
    seedTabs(Array.from({ length: 9 }, (_, index) => `web-${index + 1}`))
    await renderApp()
    fireEvent.click(screen.getByTestId('tab-overflow-btn'))
    expect(screen.getByTestId('tab-overflow-search')).toBe(document.activeElement)

    for (let remaining = 8; remaining >= 1; remaining -= 1) {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'w', ctrlKey: true })
      await waitFor(() => expect(useWorkspace.getState().tabs).toHaveLength(remaining))
      await waitFor(() =>
        expect(
          screen.getByTestId('tab-overflow-panel').contains(document.activeElement),
        ).toBe(true),
      )
    }

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'w', ctrlKey: true })
    await waitFor(() => expect(useWorkspace.getState().tabs).toHaveLength(0))
    await waitFor(() => expect(screen.queryByTestId('tab-overflow-panel')).toBeNull())
    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector('.ledger-filter input')),
    )
  })

  it('alertdialog 打开时让出', async () => {
    const ids = seedTabs(['web-01', 'web-02', 'web-03'])
    await renderApp()
    fireEvent.contextMenu(screen.getByTestId(`tab-${ids[2].tabId}`), {
      clientX: 200,
      clientY: 52,
    })
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '关闭其他' }))
    await screen.findByRole('alertdialog')

    const activeBefore = useWorkspace.getState().activeTabId
    const notBlocked = fireEvent.keyDown(document.body, { key: 'Tab', ctrlKey: true })
    expect(notBlocked).toBe(true)
    expect(useWorkspace.getState().activeTabId).toBe(activeBefore)
  })
})

describe('分屏终端右键菜单（N1/N2）', () => {
  it('可见的非活动 pane 可右键；单菜单互斥、不强制激活；Esc 只由菜单所在 pane 处理；左键激活不回归', async () => {
    const { tabId, paneId, secondPaneId } = seedSplitTab()
    await renderApp()
    const paneA = screen.getByTestId(`pane-terminal-${paneId}`)
    const paneB = screen.getByTestId(`pane-terminal-${secondPaneId}`)
    const hostA = paneA.querySelector('.terminal-host') as HTMLElement
    const hostB = paneB.querySelector('.terminal-host') as HTMLElement
    const activePaneId = (): string =>
      useWorkspace.getState().tabs.find((tab) => tab.id === tabId)!.activePaneId

    expect(activePaneId()).toBe(paneId)

    // TerminalView 的 contextmenu 监听在 effect 中挂载，重试直到菜单出现。
    await waitFor(() => {
      fireEvent.contextMenu(hostB)
      expect(document.querySelector('.ctx-menu')).not.toBeNull()
    })
    // 非活动 pane 右键打开自己的菜单（不强制激活），页面仅一个菜单。
    expect(within(paneB).getByRole('menu', { name: '终端操作菜单' })).toBeTruthy()
    expect(within(paneA).queryByRole('menu')).toBeNull()
    expect(document.querySelectorAll('.ctx-menu')).toHaveLength(1)
    expect(activePaneId()).toBe(paneId)

    // 活动 pane 打开菜单：另一 pane 菜单先关闭，始终单菜单。
    fireEvent.contextMenu(hostA)
    expect(document.querySelectorAll('.ctx-menu')).toHaveLength(1)
    expect(within(paneA).getByRole('menu', { name: '终端操作菜单' })).toBeTruthy()
    expect(within(paneB).queryByRole('menu')).toBeNull()

    // 焦点在 B 终端：A 的菜单不得消费 Esc 或抢焦点。
    const focusSink = document.createElement('div')
    focusSink.tabIndex = -1
    hostB.appendChild(focusSink)
    focusSink.focus()
    const otherPaneEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      focusSink.dispatchEvent(otherPaneEsc)
    })
    expect(otherPaneEsc.defaultPrevented).toBe(false)
    expect(within(paneA).getByRole('menu', { name: '终端操作菜单' })).toBeTruthy()

    // 焦点回到 A 菜单：Esc 关闭 A 菜单并阻止默认。
    const menuA = within(paneA).getByRole('menu', { name: '终端操作菜单' })
    const firstItem = within(menuA).getAllByRole('menuitem')[0] as HTMLElement
    firstItem.focus()
    const ownEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      firstItem.dispatchEvent(ownEsc)
    })
    expect(ownEsc.defaultPrevented).toBe(true)
    expect(within(paneA).queryByRole('menu')).toBeNull()

    // 左键点击非活动 pane 仍激活（既有行为不回归）。
    fireEvent.click(screen.getByTestId(`pane-${secondPaneId}`))
    expect(activePaneId()).toBe(secondPaneId)
  })
})
