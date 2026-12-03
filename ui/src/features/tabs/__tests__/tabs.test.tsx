//! Task 12 多标签与分屏测试（brief Step 1）：
//!
//! - 两个终端 tab 切换后各自 sessionId 与滚动位置保持——sessionId 保持为
//!   store 级断言；滚动位置保持以"非活动页签终端不卸载、会话绑定不重跑"
//!   为代理断言（xterm 回放区留在实例内，重挂载必然丢滚动位置）；
//! - split 后 pane 数正确；关闭一个 pane 不影响同 tab 另一 pane 的会话；
//! - TabBar 页签 = 等宽字符标签 + 方形状态点（与图签状态同源）；
//!   SplitPane = CSS grid 二分、比例存内存（store）、迷你图签行。
//!
//! 测试不依赖真实主机：invoke/listen 以桩替换（模拟 Tauri 事件总线），
//! xterm 本体以可 new 的类桩替换（jsdom 无 canvas 测量能力）。

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import TabBar from '../TabBar'
import SplitPane from '../SplitPane'
import { useWorkspace, type Pane, type Tab } from '../../../stores/workspace'
import { failureForCode } from '../../terminal/session'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
// xterm 本体以可 new 的类桩替换（jsdom 无 canvas 测量能力，行为在 DOM 层断言）。
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    // T13 起 TerminalView 会热更新 options.theme（真实 xterm 提供 options）。
    options: Record<string, unknown> = {}
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    // Round 4 复制粘贴键路由桩（TerminalView 挂载时注册）。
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

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

type TestEvent = { event: string; id: number; payload: unknown }

/** 按事件名登记的监听回调（模拟 Tauri 事件总线）。 */
const listeners = new Map<string, (event: TestEvent) => void>()

beforeAll(() => {
  // jsdom 未实现 ResizeObserver：测试不关心 fit，登记空实现即可。
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
  }
  // jsdom 的 canvas getContext 未实现；固定返回 null 使 pickRenderer 走 DOM
  // 渲染回退，与真实浏览器无 WebGL2 时一致。
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

beforeEach(() => {
  vi.clearAllMocks()
  listeners.clear()
  // 复位模块级 zustand 状态（测试间互不污染）。
  useWorkspace.setState({ tabs: [], activeTabId: null })
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockImplementation(
    async (event: string, handler: (event: TestEvent) => void) => {
      listeners.set(event, handler)
      return () => {
        listeners.delete(event)
      }
    },
  )
})

afterEach(() => {
  cleanup()
})

// —— 夹具 ——

const SSH_KIND = { Ssh: { bookmark_id: 'bm-1' } }

function paneOf(tab: Tab, paneId: string): Pane {
  const pane = tab.panes.find((p) => p.id === paneId)
  if (pane === undefined) throw new Error(`pane ${paneId} not found`)
  return pane
}

function tabById(tabs: Tab[], tabId: string): Tab {
  const tab = tabs.find((t) => t.id === tabId)
  if (tab === undefined) throw new Error(`tab ${tabId} not found`)
  return tab
}

/** 经统一入口建一个已落位（established）的终端页签。 */
function openEstablishedTab(title: string, sessionId: string, bookmarkId: string | null) {
  const ws = useWorkspace.getState()
  const { tabId, paneId } = ws.openTab({
    title,
    hostPort: '10.0.0.1:22',
    authLabel: '口令',
    bookmarkId,
    kind: SSH_KIND,
  })
  ws.setPaneSession(tabId, paneId, sessionId)
  return { tabId, paneId }
}

// —— workspace store ——

describe('workspace store（页签状态）', () => {
  it('两个终端 tab 切换后各自 sessionId 保持', () => {
    const a = openEstablishedTab('web-01', '101', 'bm-1')
    const b = openEstablishedTab('web-02', '202', 'bm-2')

    let ws = useWorkspace.getState()
    // 新建的第二个页签自动激活。
    expect(ws.activeTabId).toBe(b.tabId)

    ws.activateTab(a.tabId)
    ws = useWorkspace.getState()
    expect(ws.activeTabId).toBe(a.tabId)
    // 切换不改动任何 pane 的 sessionId：各自独立持有。
    expect(paneOf(tabById(ws.tabs, a.tabId), a.paneId).sessionId).toBe('101')
    expect(paneOf(tabById(ws.tabs, b.tabId), b.paneId).sessionId).toBe('202')
    expect(paneOf(tabById(ws.tabs, a.tabId), a.paneId).status).toBe('established')
    expect(paneOf(tabById(ws.tabs, b.tabId), b.paneId).status).toBe('established')

    // 再切回来同样保持。
    ws.activateTab(b.tabId)
    ws = useWorkspace.getState()
    expect(paneOf(tabById(ws.tabs, a.tabId), a.paneId).sessionId).toBe('101')
    expect(paneOf(tabById(ws.tabs, b.tabId), b.paneId).sessionId).toBe('202')
  })

  it('split 后 pane 数为 2、新 pane 独立待连接且继承会话元数据；重复 split 无效', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    const ws = useWorkspace.getState()

    const newPaneId = ws.split(tabId, 'vertical')
    expect(newPaneId).not.toBeNull()
    expect(newPaneId).not.toBe(paneId)

    const tab = tabById(useWorkspace.getState().tabs, tabId)
    expect(tab.panes.length).toBe(2)
    expect(tab.splitDir).toBe('vertical')
    // 原 pane 会话不动；新 pane 无会话、协商中、元数据继承自源 pane。
    expect(paneOf(tab, paneId).sessionId).toBe('101')
    const created = paneOf(tab, newPaneId as string)
    expect(created.sessionId).toBeNull()
    expect(created.status).toBe('negotiating')
    expect(created.title).toBe('web-01')
    expect(created.kind).toEqual(SSH_KIND)
    // 分屏后新 pane 成为该页签的活动 pane。
    expect(tab.activePaneId).toBe(newPaneId)

    // 已是二分时再次 split：无操作。
    expect(useWorkspace.getState().split(tabId, 'horizontal')).toBeNull()
    expect(tabById(useWorkspace.getState().tabs, tabId).panes.length).toBe(2)
  })

  it('关闭一个 pane 不影响同 tab 另一 pane 的会话；分屏状态复位', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    const ws = useWorkspace.getState()
    const newPaneId = ws.split(tabId, 'vertical') as string
    ws.setPaneSession(tabId, newPaneId, '202')
    ws.activateTab(tabId)

    // 关闭第一个 pane（sessionId 101）。
    const closed = useWorkspace.getState().closePane(tabId, paneId)
    expect(closed).toBe('101')

    const tab = tabById(useWorkspace.getState().tabs, tabId)
    expect(tab.panes.length).toBe(1)
    // 另一 pane 的会话原样保留。
    expect(paneOf(tab, newPaneId).sessionId).toBe('202')
    expect(paneOf(tab, newPaneId).status).toBe('established')
    expect(tab.splitDir).toBeNull()
    expect(tab.activePaneId).toBe(newPaneId)

    // 单 pane 时 closePane 等价于关闭整页签。
    const closedTab = useWorkspace.getState().closePane(tabId, newPaneId)
    expect(closedTab).toBe('202')
    expect(useWorkspace.getState().tabs.length).toBe(0)
  })

  it('closeTab 返回被关闭 pane 的 sessionId 列表；关闭活动页签后激活邻居', () => {
    const a = openEstablishedTab('web-01', '101', 'bm-1')
    const b = openEstablishedTab('web-02', '202', 'bm-2')

    // 关闭非活动页签：激活态不动。
    expect(useWorkspace.getState().closeTab(a.tabId)).toEqual(['101'])
    let ws = useWorkspace.getState()
    expect(ws.tabs.length).toBe(1)
    expect(ws.activeTabId).toBe(b.tabId)

    // 关闭最后一个页签：回到未连接态（无页签）。
    expect(useWorkspace.getState().closeTab(b.tabId)).toEqual(['202'])
    ws = useWorkspace.getState()
    expect(ws.tabs.length).toBe(0)
    expect(ws.activeTabId).toBeNull()
  })

  it('pane 状态流转：失败（无会话）→ 会话落位 → 断开（sessionId 保留供重连横幅）', () => {
    const ws = useWorkspace.getState()
    const { tabId, paneId } = ws.openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: 'bm-1',
      kind: SSH_KIND,
    })

    ws.setPaneFailed(tabId, paneId, failureForCode('timeout', 'ssh connect failed: timeout'))
    let pane = paneOf(tabById(useWorkspace.getState().tabs, tabId), paneId)
    expect(pane.status).toBe('failed')
    expect(pane.failure).toMatchObject({
      code: 'timeout',
      detail: 'ssh connect failed: timeout',
    })
    expect(pane.sessionId).toBeNull()

    // 重试：回到协商中，随后会话落位。
    ws.setPaneNegotiating(tabId, paneId)
    ws.setPaneSession(tabId, paneId, '7')
    pane = paneOf(tabById(useWorkspace.getState().tabs, tabId), paneId)
    expect(pane.status).toBe('established')
    expect(pane.sessionId).toBe('7')
    expect(pane.startedAt).not.toBeNull()

    // 断开：状态与结构化原因更新，sessionId 保留（TerminalView 横幅仍渲染）。
    ws.setPaneDisconnected(
      tabId,
      paneId,
      failureForCode('remote_channel_closed', 'remote channel closed'),
    )
    pane = paneOf(tabById(useWorkspace.getState().tabs, tabId), paneId)
    expect(pane.status).toBe('disconnected')
    expect(pane.failure?.code).toBe('remote_channel_closed')
    expect(pane.failure?.detail).toBe('remote channel closed')
    expect(pane.sessionId).toBe('7')
  })

  it('setSplitRatio 夹紧 0.2–0.8（比例存内存，仅影响该页签）', () => {
    const { tabId } = openEstablishedTab('web-01', '101', 'bm-1')
    useWorkspace.getState().split(tabId, 'vertical')
    const ws = useWorkspace.getState()
    ws.setSplitRatio(tabId, 0.9)
    expect(tabById(useWorkspace.getState().tabs, tabId).splitRatio).toBe(0.8)
    ws.setSplitRatio(tabId, 0.05)
    expect(tabById(useWorkspace.getState().tabs, tabId).splitRatio).toBe(0.2)
    ws.setSplitRatio(tabId, 0.7)
    expect(tabById(useWorkspace.getState().tabs, tabId).splitRatio).toBe(0.7)
  })
})

// —— SplitPane 主区 ——

describe('SplitPane 主区（全页签常驻挂载）', () => {
  it('两个终端页签并存：切换活动页签后另一页签终端不卸载、会话绑定不重跑', async () => {
    const a = openEstablishedTab('web-01', '101', 'bm-1')
    const b = openEstablishedTab('web-02', '202', 'bm-2')
    useWorkspace.getState().activateTab(a.tabId)

    const handlers = {
      onActivatePane: vi.fn(),
      onClosePane: vi.fn(),
      onSessionClosed: vi.fn(),
      onRatioChange: vi.fn(),
    }
    const { rerender } = render(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={a.tabId}
        {...handlers}
      />,
    )

    // 两个终端都完成会话绑定（session_attach 各一次）。
    await waitFor(() => {
      const attaches = invokeMock.mock.calls.filter((c) => c[0] === 'session_attach')
      expect(attaches.length).toBe(2)
    })

    // 切换到页签 B：A 的终端仍挂载（display:none），不重挂载。
    rerender(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={b.tabId}
        {...handlers}
      />
    )
    const bodyA = screen.getByTestId(`tab-body-${a.tabId}`)
    const bodyB = screen.getByTestId(`tab-body-${b.tabId}`)
    expect(bodyA.style.display).toBe('none')
    expect(bodyB.style.display).not.toBe('none')
    // 两 pane 容器仍在 DOM（xterm 实例与回放区保留 → 滚动位置保持）。
    expect(screen.getByTestId(`pane-${a.paneId}`)).toBeTruthy()
    expect(screen.getByTestId(`pane-${b.paneId}`)).toBeTruthy()

    // 切回 A 后绑定仍不重跑：session_attach 总次数保持 2。
    rerender(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={a.tabId}
        {...handlers}
      />
    )
    await waitFor(() => {
      expect(screen.getByTestId(`tab-body-${a.tabId}`).style.display).not.toBe('none')
    })
    const attaches = invokeMock.mock.calls.filter((c) => c[0] === 'session_attach')
    expect(attaches.length).toBe(2)
    expect(attaches.map((c) => (c[1] as { id: number }).id).sort()).toEqual([101, 202])
  })

  it('分屏 pane 的终端重连转发到上层统一入口（预检由 App 执行，不直接 session_open）', async () => {
    const { tabId } = openEstablishedTab('web-01', '101', 'bm-1')
    const ws = useWorkspace.getState()
    const second = ws.split(tabId, 'vertical') as string
    ws.setPaneSession(tabId, second, '202')
    const onReconnectPane = vi.fn()
    render(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={tabId}
        onActivatePane={vi.fn()}
        onClosePane={vi.fn()}
        onSessionClosed={vi.fn()}
        onRatioChange={vi.fn()}
        onReconnectPane={onReconnectPane}
      />,
    )
    await waitFor(() => {
      const attaches = invokeMock.mock.calls.filter((c) => c[0] === 'session_attach')
      expect(attaches.length).toBe(2)
    })

    const handler = listeners.get('session://closed/202')
    expect(handler).toBeTruthy()
    act(() => {
      handler!({
        event: 'session://closed/202',
        id: 0,
        payload: failureForCode('remote_channel_closed', 'remote channel closed'),
      })
    })
    // 结构化载荷驱动横幅摘要与原文 title，不依赖 undefined 分类。
    const banner = screen.getByRole('alert')
    expect(banner.textContent).toContain('连接已断开 · 远端通道已关闭')
    expect(banner.querySelector('.disconnect-label')!.getAttribute('title')).toBe(
      'remote channel closed',
    )
    fireEvent.click(screen.getByRole('button', { name: '重连' }))

    expect(onReconnectPane).toHaveBeenCalledWith(tabId, second)
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'session_open'),
    ).toBe(false)
  })

  it('分屏：两半区各带迷你图签行；grid 模板按方向与 splitRatio 生成', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    const ws = useWorkspace.getState()
    const second = ws.split(tabId, 'vertical') as string
    ws.setPaneSession(tabId, second, '202')
    useWorkspace.getState().setSplitRatio(tabId, 0.5)
    useWorkspace.getState().activatePane(tabId, paneId)

    render(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={tabId}
        onActivatePane={vi.fn()}
        onClosePane={vi.fn()}
        onSessionClosed={vi.fn()}
        onRatioChange={vi.fn()}
      />,
    )

    const body = screen.getByTestId(`tab-body-${tabId}`)
    expect(body.style.display).toBe('grid')
    expect(body.style.gridTemplateColumns).toBe('0.5fr 4px 0.5fr')
    // 两半区各带迷你图签行：等宽标签 + 主机 + 状态点。
    expect(screen.getByTestId(`pane-minibar-${paneId}`)).toBeTruthy()
    expect(screen.getByTestId(`pane-minibar-${second}`)).toBeTruthy()
    expect(screen.getByTestId(`pane-minibar-${paneId}`).textContent).toContain('web-01')
    expect(screen.getByTestId(`pane-minibar-${paneId}`).textContent).toContain('10.0.0.1:22')
    const dot = screen.getByTestId(`pane-minibar-${paneId}`).querySelector('.ledger-status-dot')
    expect(dot?.className).toContain('status-green')

    // 上下二分（独立页签）：模板落到行。
    const h = openEstablishedTab('web-h', '301', 'bm-3')
    useWorkspace.getState().split(h.tabId, 'horizontal')
    cleanup()
    render(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={h.tabId}
        onActivatePane={vi.fn()}
        onClosePane={vi.fn()}
        onSessionClosed={vi.fn()}
        onRatioChange={vi.fn()}
      />,
    )
    expect(screen.getByTestId(`tab-body-${h.tabId}`).style.gridTemplateRows).toBe('0.5fr 4px 0.5fr')
  })

  it('拖动分隔条：按指针位置回传新比例（夹紧在实现层）', () => {
    const { tabId } = openEstablishedTab('web-01', '101', 'bm-1')
    useWorkspace.getState().split(tabId, 'vertical')

    const onRatioChange = vi.fn()
    render(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={tabId}
        onActivatePane={vi.fn()}
        onClosePane={vi.fn()}
        onSessionClosed={vi.fn()}
        onRatioChange={onRatioChange}
      />,
    )

    const divider = screen.getByTestId(`split-divider-${tabId}`)
    const body = screen.getByTestId(`tab-body-${tabId}`)
    body.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => '' }) as DOMRect

    fireEvent.pointerDown(divider, { clientX: 0, clientY: 0 })
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 30, bubbles: true }))
    expect(onRatioChange).toHaveBeenCalledWith(tabId, 0.3)
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
    // 拖动结束后不再跟随指针。
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 90, bubbles: true }))
    expect(onRatioChange).toHaveBeenCalledTimes(1)
  })

  it('点击 pane 激活；关闭 pane 回调携带 tabId 与 paneId', async () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    const ws = useWorkspace.getState()
    const second = ws.split(tabId, 'vertical') as string
    ws.setPaneSession(tabId, second, '202')

    const onActivatePane = vi.fn()
    const onClosePane = vi.fn()
    render(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={tabId}
        onActivatePane={onActivatePane}
        onClosePane={onClosePane}
        onSessionClosed={vi.fn()}
        onRatioChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId(`pane-${paneId}`))
    expect(onActivatePane).toHaveBeenCalledWith(tabId, paneId)

    const closeBtns = screen.getAllByRole('button', { name: '关闭分屏' })
    expect(closeBtns.length).toBe(2)
    fireEvent.click(closeBtns[1])
    expect(onClosePane).toHaveBeenCalledWith(tabId, second)
  })
})

// —— TabBar 页签行 ——

describe('TabBar 页签行', () => {
  it('页签=等宽字符标签+方形状态点（与图签状态同源）；活动页签指示', () => {
    const a = openEstablishedTab('web-01', '101', 'bm-1')
    const b = openEstablishedTab('web-02', '202', 'bm-2')
    useWorkspace.getState().setPaneDisconnected(
      b.tabId,
      b.paneId,
      failureForCode('remote_channel_closed', 'remote channel closed'),
    )
    useWorkspace.getState().activateTab(a.tabId)

    render(
      <TabBar
        tabs={useWorkspace.getState().tabs}
        activeTabId={a.tabId}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onReconnect={vi.fn()}
        onCloseOthers={vi.fn()}
        onCloseRight={vi.fn()}
      />,
    )

    const tabA = screen.getByTestId(`tab-${a.tabId}`)
    const tabB = screen.getByTestId(`tab-${b.tabId}`)
    expect(tabA.getAttribute('aria-selected')).toBe('true')
    expect(tabB.getAttribute('aria-selected')).toBe('false')
    // 等宽字符标签 = 会话名称（session-tab 类承载 mono 字体）。
    expect(tabA.textContent).toContain('web-01')
    expect(tabA.className).toContain('active')
    expect(tabB.className).not.toContain('active')
    // 状态点与图签状态同源：已建立=绿；断开=熄灭（§7.5）。
    expect(tabA.querySelector('.ledger-status-dot')?.className).toContain('status-green')
    expect(tabB.querySelector('.ledger-status-dot')?.className).toContain('status-line')
  })

  it('点击页签回传 onSelect；关闭按钮回传 onClose 且不触发 onSelect', () => {
    const a = openEstablishedTab('web-01', '101', 'bm-1')
    const b = openEstablishedTab('web-02', '202', 'bm-2')
    const onSelect = vi.fn()
    const onClose = vi.fn()
    render(
      <TabBar
        tabs={useWorkspace.getState().tabs}
        activeTabId={a.tabId}
        onSelect={onSelect}
        onClose={onClose}
        onReconnect={vi.fn()}
        onCloseOthers={vi.fn()}
        onCloseRight={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId(`tab-${b.tabId}`))
    expect(onSelect).toHaveBeenCalledWith(b.tabId)

    const closeBtn = screen
      .getByTestId(`tab-${b.tabId}`)
      .querySelector('.tab-close') as HTMLButtonElement
    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledWith(b.tabId)
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('关闭位键盘激活（T12 minor①）：关闭按钮上的 Enter 不激活页签、不阻断原生 click', () => {
    const a = openEstablishedTab('web-01', '101', 'bm-1')
    const b = openEstablishedTab('web-02', '202', 'bm-2')
    const onSelect = vi.fn()
    const onClose = vi.fn()
    render(
      <TabBar
        tabs={useWorkspace.getState().tabs}
        activeTabId={a.tabId}
        onSelect={onSelect}
        onClose={onClose}
        onReconnect={vi.fn()}
        onCloseOthers={vi.fn()}
        onCloseRight={vi.fn()}
      />,
    )

    const closeBtn = screen
      .getByTestId(`tab-${b.tabId}`)
      .querySelector('.tab-close') as HTMLButtonElement
    closeBtn.focus()
    // keydown 冒泡到页签 div：target 守卫生效时不激活页签、不 preventDefault。
    // fireEvent 返回 true = 默认行为未被阻断（真实浏览器中 Enter 的原生按钮
    // click 激活因此得以触发；修复前父级 preventDefault 吞掉了关闭位键盘激活）。
    const defaultNotBlocked = fireEvent.keyDown(closeBtn, { key: 'Enter' })
    expect(onSelect).not.toHaveBeenCalled()
    expect(defaultNotBlocked).toBe(true)
    // 原生 click 激活（浏览器对聚焦按钮 Enter 的默认行为）→ 关闭。
    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledWith(b.tabId)
  })
})

describe('Round 4 连接过程：pane.progress 记账与过程条渲染', () => {
  it('appendPaneProgress 逐阶段追加；目标 pane 不存在时无操作', () => {
    const b = useWorkspace.getState().openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: 'bm-1',
      kind: { Ssh: { bookmark_id: 'bm-1' } },
    })
    const store = useWorkspace.getState()
    store.appendPaneProgress(b.tabId, b.paneId, { stage: 'dial', ms: 12 })
    store.appendPaneProgress(b.tabId, b.paneId, { stage: 'handshake', ms: 45 })
    let pane = useWorkspace.getState().tabs[0].panes[0]
    expect(pane.progress).toEqual([
      { stage: 'dial', ms: 12 },
      { stage: 'handshake', ms: 45 },
    ])
    // 目标不存在：无操作不抛错。
    store.appendPaneProgress('no-tab', 'no-pane', { stage: 'auth', ms: 1 })
    expect(useWorkspace.getState().tabs[0].panes[0].progress.length).toBe(2)
    // 关闭 pane 后无操作。
    useWorkspace.getState().closeTab(b.tabId)
    store.appendPaneProgress(b.tabId, b.paneId, { stage: 'auth', ms: 1 })
    expect(useWorkspace.getState().tabs.length).toBe(0)
  })

  it('重连（setPaneNegotiating）清空过程条——新一轮连接重新记账', () => {
    const b = useWorkspace.getState().openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: 'bm-1',
      kind: { Ssh: { bookmark_id: 'bm-1' } },
    })
    useWorkspace.getState().appendPaneProgress(b.tabId, b.paneId, { stage: 'dial', ms: 12 })
    useWorkspace.getState().setPaneFailed(b.tabId, b.paneId, failureForCode('generic', 'ssh error'))
    expect(useWorkspace.getState().tabs[0].panes[0].progress.length).toBe(1) // 失败保留错误落点
    useWorkspace.getState().setPaneNegotiating(b.tabId, b.paneId)
    expect(useWorkspace.getState().tabs[0].panes[0].progress).toEqual([])
  })

  it('过程条渲染（SSH pane）：阶段列表 + 完成单行；本机 pane 不渲染', () => {
    const b = useWorkspace.getState().openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: 'bm-1',
      kind: { Ssh: { bookmark_id: 'bm-1' } },
    })
    useWorkspace.getState().appendPaneProgress(b.tabId, b.paneId, { stage: 'dial', ms: 12 })
    useWorkspace.getState().appendPaneProgress(b.tabId, b.paneId, { stage: 'handshake', ms: 45 })
    useWorkspace.getState().setPaneSession(b.tabId, b.paneId, '101')
    useWorkspace.getState().appendPaneProgress(b.tabId, b.paneId, { stage: 'auth', ms: 33 })
    useWorkspace.getState().appendPaneProgress(b.tabId, b.paneId, { stage: 'pty', ms: 4 })
    useWorkspace.getState().appendPaneProgress(b.tabId, b.paneId, { stage: 'shell', ms: 6 })

    render(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={b.tabId}
        onActivatePane={vi.fn()}
        onClosePane={vi.fn()}
        onSessionClosed={vi.fn()}
        onRatioChange={vi.fn()}
      />,
    )
    // 具体（默认展开）：五个阶段行 + 完成单行"已接通 · 0.1s"。
    expect(document.querySelectorAll('.connect-stage').length).toBe(5)
    expect(screen.getByText('拨号')).toBeTruthy()
    expect(screen.getByText('已接通 · 0.1s')).toBeTruthy()
    // 本机 pane：过程条不渲染（先清空 store——SplitPane 常驻挂载全部页签）。
    cleanup()
    useWorkspace.setState({ tabs: [], activeTabId: null })
    const local = useWorkspace.getState().openTab({
      title: '本机',
      hostPort: 'powershell',
      authLabel: '—',
      bookmarkId: null,
      kind: { Local: { shell: 'powershell' } },
    })
    render(
      <SplitPane
        tabs={useWorkspace.getState().tabs}
        activeTabId={local.tabId}
        onActivatePane={vi.fn()}
        onClosePane={vi.fn()}
        onSessionClosed={vi.fn()}
        onRatioChange={vi.fn()}
      />,
    )
    expect(document.querySelector('.connect-progress')).toBeNull()
  })
})
