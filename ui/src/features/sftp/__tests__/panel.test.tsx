//! SftpPanel 外壳测试（M2a Task 6/7，TDD）：
//!
//! - 页签级单实例：SplitPane 挂载，活动 pane 切换 → 面板远端上下文
//!   （数字 sessionId / 书签 hostId）跟随；本机 pane → 禁用提示、不渲染
//!   文件 UI；Number 解析失败的 sessionId 视为无效会话；
//! - 会话断开（pane.status）→ 远端文件 UI 不渲染，显示断开态与可执行关闭
//!   入口；重连落位新 sessionId 后重新拉取文件列表；
//! - Ctrl+Shift+F 全局开关：默认收起仅右侧窄条按钮，输入框聚焦时仍生效；
//! - 宽度 280-640px 夹取（拖拽超界）、localStorage `tk-sftppanel-width`
//!   记忆（默认 320）与重挂载 roundtrip；父容器可用宽度不足时临时压缩渲染
//!   宽度但保留用户期望宽度（F5 Task 5a）。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import SplitPane from '../../tabs/SplitPane'
import SftpPanel from '../SftpPanel'
import { useWorkspace, type PaneInit } from '../../../stores/workspace'
import { useTransferStore, type TransferItemView } from '../transferStore'
import { failureForCode } from '../../terminal/session'
import '../../../i18n'

// 测试不依赖真实主机与 xterm 本体：IPC 桩 + 可 new 的 Terminal 类桩
// （jsdom 无 canvas 测量能力），与既有 SplitPane 测试同一项目缝。
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
// 双栏左列（Task 8）起始路径与侧栏下载目录（F5 Task 5b）：测试不依赖
// 真实主目录/系统下载目录。
vi.mock('@tauri-apps/api/path', () => ({
  homeDir: vi.fn().mockResolvedValue('/home/user'),
  downloadDir: vi.fn().mockResolvedValue('/home/user/Downloads'),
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

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

const WIDTH_KEY = 'tk-sftppanel-width'
const SSH_KIND: PaneInit['kind'] = { Ssh: { bookmark_id: 'bm-1' } }
const LOCAL_KIND: PaneInit['kind'] = { Local: { shell: 'powershell' } }

/** 可控 ResizeObserver：记录实例，供宽度用例手动触发父容器重测。 */
const resizeObservers: ControllableResizeObserver[] = []
class ControllableResizeObserver {
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    resizeObservers.push(this)
  }

  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}

  trigger(): void {
    this.callback([], this as unknown as ResizeObserver)
  }
}

/** 经统一入口建一个已落位（established）的页签。 */
function openEstablishedTab(
  title: string,
  sessionId: string,
  bookmarkId: string | null,
  kind: PaneInit['kind'] = SSH_KIND,
): { tabId: string; paneId: string } {
  const ws = useWorkspace.getState()
  const { tabId, paneId } = ws.openTab({
    title,
    hostPort: '10.0.0.1:22',
    authLabel: '口令',
    bookmarkId,
    kind,
  })
  ws.setPaneSession(tabId, paneId, sessionId)
  return { tabId, paneId }
}

function handlers() {
  return {
    onActivatePane: vi.fn(),
    onClosePane: vi.fn(),
    onSessionClosed: vi.fn(),
    onRatioChange: vi.fn(),
  }
}

/** 渲染 SplitPane（页签级面板挂载位）。 */
function renderSplit(tabId: string) {
  return render(
    <SplitPane tabs={useWorkspace.getState().tabs} activeTabId={tabId} {...handlers()} />,
  )
}

/** 直接渲染面板（页签封闭环境；不涉及终端挂载）。 */
function renderPanel(
  tabId: string,
  paneId: string,
  onClosePane?: (tabId: string, paneId: string) => void,
) {
  return render(<SftpPanel tabId={tabId} activePaneId={paneId} onClosePane={onClosePane} />)
}

/** 传输队列行构造器（默认 bm-1 主机、session 42 的排队上传）。 */
function queueItem(patch: Partial<TransferItemView> = {}): TransferItemView {
  return {
    id: 1,
    sessionId: 42,
    hostId: 'bm-1',
    direction: 'upload',
    localPath: 'C:\\tmp\\a.bin',
    remotePath: '/a.bin',
    state: 'queued',
    bytesDone: 0,
    size: 100,
    speedBps: 0,
    ...patch,
  }
}

/** 注入传输 store 行（不依赖真实入队/IPC）。 */
function seedTransfers(items: TransferItemView[]): void {
  act(() => {
    useTransferStore.setState({
      items,
      activeHostSessions: {},
      pendingProgress: {},
      pendingDone: {},
      retiredIds: [],
      busyIds: [],
    })
  })
}

/** Ctrl+Shift+F 全局开关（按键经 window 冒泡，与 App 键盘层一致）。 */
function pressPanelShortcut(): boolean {
  return fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true })
}

function panelEl(): HTMLElement {
  return screen.getByTestId('sftp-panel')
}

beforeAll(() => {
  // jsdom 未实现 ResizeObserver：固定为可控桩（默认不自动触发，行为等同
  // 空实现；宽度用例可手动 trigger 父容器重测）。
  vi.stubGlobal('ResizeObserver', ControllableResizeObserver)
  // jsdom 的 canvas getContext 未实现；固定返回 null 使渲染器回退 DOM。
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

beforeEach(() => {
  resizeObservers.length = 0
  window.localStorage.clear()
  // 复位模块级 zustand 状态（测试间互不污染）。
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useTransferStore.setState({
    items: [],
    activeHostSessions: {},
    pendingProgress: {},
    pendingDone: {},
    retiredIds: [],
    busyIds: [],
  })
  invokeMock.mockReset()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockReset()
  listenMock.mockResolvedValue(() => {})
})

afterEach(() => {
  cleanup()
})

describe('SftpPanel 外壳（页签级、焦点跟随）', () => {
  it('焦点 pane 切换 → 面板远端会话上下文（sessionId/hostId）跟随活动 pane', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    const ws = useWorkspace.getState()
    const second = ws.split(tabId, 'vertical') as string
    ws.setPaneSession(tabId, second, '202')
    ws.activatePane(tabId, paneId)

    const { rerender } = renderSplit(tabId)
    pressPanelShortcut()

    const panel = panelEl()
    expect(panel.getAttribute('data-open')).toBe('1')
    // pane.sessionId（string）→ 数字 sessionId；pane.bookmarkId → hostId。
    expect(panel.getAttribute('data-session-id')).toBe('101')
    expect(panel.getAttribute('data-host-id')).toBe('bm-1')
    expect(panel.getAttribute('data-pane-id')).toBe(paneId)
    // 标题行：标题"文件" + pane 主机名（dim）。
    expect(within(panel).getByText('文件')).toBeTruthy()
    expect(within(panel).getByText('web-01')).toBeTruthy()

    // 焦点切到另一 pane：面板上下文随活动 pane 切换。
    act(() => {
      useWorkspace.getState().activatePane(tabId, second)
    })
    rerender(
      <SplitPane tabs={useWorkspace.getState().tabs} activeTabId={tabId} {...handlers()} />,
    )
    expect(panelEl().getAttribute('data-session-id')).toBe('202')
    expect(panelEl().getAttribute('data-pane-id')).toBe(second)
    expect(panelEl().getAttribute('data-host-id')).toBe('bm-1')
  })

  it('本机 pane → 面板禁用提示，不渲染文件 UI', () => {
    const local = openEstablishedTab('本机', '303', null, LOCAL_KIND)
    renderPanel(local.tabId, local.paneId)
    pressPanelShortcut()

    expect(panelEl().getAttribute('data-session-id')).toBe('303')
    expect(screen.getByText('本地会话不提供文件栏')).toBeTruthy()
    expect(screen.getByTestId('sftp-panel-disabled')).toBeTruthy()
    // 不渲染文件浏览占位（后续任务的两个浏览器与队列不挂载）。
    expect(screen.queryByTestId('sftp-panel-content')).toBeNull()
    // spec §6.5：本机会话不显示本地双栏。
    expect(screen.queryByTestId('dual-pane')).toBeNull()
    expect(screen.queryByTestId('local-browser')).toBeNull()
  })

  it('非数字 sessionId 视为无效会话，不进入文件浏览上下文', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', 'abc', 'bm-1')
    renderPanel(tabId, paneId)
    pressPanelShortcut()

    expect(panelEl().getAttribute('data-session-id')).toBe('')
    expect(panelEl().getAttribute('data-host-id')).toBe('bm-1')
    expect(screen.getByText('会话尚未建立')).toBeTruthy()
    expect(screen.queryByTestId('sftp-panel-content')).toBeNull()
    expect(paneId).toBeTruthy()
  })

  it('远端会话展开 → 内容区挂载远端浏览器（Task 7），占位文案移除', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    renderPanel(tabId, paneId)
    pressPanelShortcut()

    expect(screen.getByTestId('sftp-panel-content')).toBeTruthy()
    expect(screen.getByTestId('remote-browser')).toBeTruthy()
    expect(screen.getByTestId('remote-browser').getAttribute('data-session-id')).toBe('101')
    expect(screen.getByTestId('remote-browser').getAttribute('data-host-id')).toBe('bm-1')
    expect(screen.queryByText('文件浏览与传输队列')).toBeNull()
    // F5 Task 5b：侧栏只渲染远端单栏，不再挂本地栏/双栏。
    const pane = screen.getByTestId('remote-only-pane')
    expect(pane.getAttribute('data-side')).toBe('remote')
    expect(within(pane).getByTestId('remote-browser')).toBe(screen.getByTestId('remote-browser'))
    expect(screen.queryByTestId('dual-pane')).toBeNull()
    expect(screen.queryByTestId('local-browser')).toBeNull()
  })

  it('会话断开 → 远端文件 UI 不渲染并给出可执行关闭入口；重连落位新会话后重拉', async () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    act(() => {
      useWorkspace
        .getState()
        .setPaneDisconnected(
          tabId,
          paneId,
          failureForCode('remote_channel_closed', 'remote channel closed'),
        )
    })
    const onClosePane = vi.fn()
    renderPanel(tabId, paneId, onClosePane)
    pressPanelShortcut()

    // 断开态：陈旧列表不得继续显示为可用；提示原因 + 关闭分屏入口。
    expect(screen.getByTestId('sftp-panel-disconnected')).toBeTruthy()
    expect(screen.getByText('会话已断开，远端文件列表不可用。关闭此分屏后可重新连接主机。')).toBeTruthy()
    expect(screen.queryByTestId('remote-browser')).toBeNull()
    expect(screen.queryByTestId('dual-pane')).toBeNull()
    expect(screen.getByTestId('sftp-panel-disconnected').getAttribute('title')).toBe(
      'remote channel closed',
    )
    fireEvent.click(screen.getByRole('button', { name: '关闭分屏' }))
    expect(onClosePane).toHaveBeenCalledWith(tabId, paneId)

    // 终端重连成功 → setPaneSession 回写新 sessionId → 文件栏重挂载并重拉。
    act(() => {
      useWorkspace.getState().setPaneSession(tabId, paneId, '202')
    })
    expect(screen.queryByTestId('sftp-panel-disconnected')).toBeNull()
    expect(screen.getByTestId('remote-browser').getAttribute('data-session-id')).toBe('202')
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('remote_list', { sessionId: 202, path: '/' })
    })
  })
})

describe('SftpPanel 收起/展开（Ctrl+Shift+F 全局开关）', () => {
  it('默认收起仅右侧窄条按钮；展开显示标题行与分隔条；输入框聚焦时快捷键仍生效', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    renderPanel(tabId, paneId)

    // 折叠态：只留窄条按钮，无标题行、无分隔条。
    expect(panelEl().className).toContain('collapsed')
    expect(screen.queryByText('文件')).toBeNull()
    expect(screen.queryByTestId('sftp-panel-resizer')).toBeNull()
    const rail = screen.getByRole('button', { name: '展开文件栏' })

    // 窄条按钮点击展开。
    fireEvent.click(rail)
    expect(panelEl().className).not.toContain('collapsed')
    expect(screen.getByText('文件')).toBeTruthy()
    expect(screen.getByRole('button', { name: '收起文件栏' })).toBeTruthy()
    expect(screen.getByTestId('sftp-panel-resizer')).toBeTruthy()

    // 输入框聚焦时 Ctrl+Shift+F 仍生效（与既有页签快捷键一致）→ 收起。
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    const notBlocked = pressPanelShortcut()
    expect(notBlocked).toBe(false) // 已 preventDefault
    expect(panelEl().className).toContain('collapsed')
    expect(screen.queryByText('文件')).toBeNull()

    // 再按一次展开。
    pressPanelShortcut()
    expect(panelEl().className).not.toContain('collapsed')
    input.remove()
  })
})

describe('SftpPanel 传输队列：按活动 pane 主机过滤', () => {
  it('只显示活动 pane 主机的任务；切换 pane 主机后队列随之过滤', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '42', 'bm-1')
    const ws = useWorkspace.getState()
    const second = ws.split(tabId, 'vertical') as string
    ws.setPaneSession(tabId, second, '43')
    // 二分 pane 继承源 pane 的书签：改绑到另一主机，覆盖主机切换过滤。
    act(() => {
      useWorkspace.setState((state) => ({
        tabs: state.tabs.map((tab) =>
          tab.id === tabId
            ? {
                ...tab,
                panes: tab.panes.map((pane) =>
                  pane.id === second ? { ...pane, bookmarkId: 'bm-2' } : pane,
                ),
              }
            : tab,
        ),
      }))
    })
    seedTransfers([
      queueItem({ id: 1, hostId: 'bm-1', sessionId: 42 }),
      queueItem({ id: 2, hostId: 'bm-2', sessionId: 43 }),
      // hostId 缺失的过渡行：仅同会话匹配时可见。
      queueItem({ id: 3, hostId: null, sessionId: 42 }),
      queueItem({ id: 4, hostId: null, sessionId: 43 }),
      // bm-2 的额外排队行：两侧计数不同，能区分“切换后未重新过滤”。
      queueItem({ id: 5, hostId: 'bm-2', sessionId: 43 }),
    ])

    const view = renderPanel(tabId, paneId)
    pressPanelShortcut()

    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 0 / 排队 2',
    )
    fireEvent.click(screen.getByTestId('transfer-queue-toggle'))
    expect(screen.getByTestId('transfer-row-1')).toBeTruthy()
    expect(screen.getByTestId('transfer-row-3')).toBeTruthy()
    expect(screen.queryByTestId('transfer-row-2')).toBeNull()
    expect(screen.queryByTestId('transfer-row-4')).toBeNull()

    // 活动 pane 切到另一主机：队列只保留该主机行与同会话过渡行；
    // bm-2 为 3 条、bm-1 为 2 条（计数变化可区分未重新过滤）。
    view.rerender(<SftpPanel tabId={tabId} activePaneId={second} />)
    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 0 / 排队 3',
    )
    expect(screen.getByTestId('transfer-row-2')).toBeTruthy()
    expect(screen.getByTestId('transfer-row-4')).toBeTruthy()
    expect(screen.getByTestId('transfer-row-5')).toBeTruthy()
    expect(screen.queryByTestId('transfer-row-1')).toBeNull()
    expect(screen.queryByTestId('transfer-row-3')).toBeNull()
  })
})

describe('SftpPanel 宽度拖拽（280-640px 夹取 + tk-sftppanel-width）', () => {
  it('默认 320px；拖到 580 保持 580；越界夹取 640/280；宽度持久化并在重挂载后回读', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')

    // 无存档 → 默认 320。
    const first = renderPanel(tabId, paneId)
    pressPanelShortcut()
    expect(panelEl().style.width).toBe('320px')
    first.unmount()
    cleanup()

    // 有存档 → 回读（480）。
    window.localStorage.setItem(WIDTH_KEY, '480')
    renderPanel(tabId, paneId)
    pressPanelShortcut()
    expect(panelEl().style.width).toBe('480px')

    // 向右拖（面板变窄）：480 + 100 = 580 → 仍在 280-640 内。
    const resizer = screen.getByTestId('sftp-panel-resizer')
    fireEvent.pointerDown(resizer, { clientX: 800 })
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 700, bubbles: true }))
    })
    expect(panelEl().style.width).toBe('580px')
    expect(window.localStorage.getItem(WIDTH_KEY)).toBe('580')

    // 继续向左拖超界：480 + (800 - 100) = 1180 → 上限 640。
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 100, bubbles: true }))
    })
    expect(panelEl().style.width).toBe('640px')
    expect(window.localStorage.getItem(WIDTH_KEY)).toBe('640')

    // 向左拖超界：480 + (800 - 1200) = 80 → 下限 280。
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 1200, bubbles: true }))
    })
    expect(panelEl().style.width).toBe('280px')
    expect(window.localStorage.getItem(WIDTH_KEY)).toBe('280')

    // 松手后不再跟随指针。
    act(() => {
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 300, bubbles: true }))
    })
    expect(panelEl().style.width).toBe('280px')

    // 重挂载（页签关闭后重开）→ 从 localStorage 回读同一宽度。
    cleanup()
    renderPanel(tabId, paneId)
    pressPanelShortcut()
    expect(panelEl().style.width).toBe('280px')
  })

  it('父容器可用宽度 820px → 渲染 340px 但持久化保留期望 640；窗口变宽后恢复 640', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    window.localStorage.setItem(WIDTH_KEY, '640')

    // 可测父容器（jsdom 默认 clientWidth=0；实例属性覆盖该容器的测量值）。
    let wrapperWidth = 820
    const wrapper = document.createElement('div')
    Object.defineProperty(wrapper, 'clientWidth', {
      configurable: true,
      get: () => wrapperWidth,
    })
    // RTL 自定义 container 不会自动挂到 body；screen 查询需要它在文档中。
    document.body.appendChild(wrapper)
    render(<SftpPanel tabId={tabId} activePaneId={paneId} />, { container: wrapper })
    pressPanelShortcut()

    // 820 - 480 = 340：临时压缩渲染宽度，用户期望宽度仍为 640。
    expect(panelEl().style.width).toBe('340px')
    expect(window.localStorage.getItem(WIDTH_KEY)).toBe('640')
    const resizer = screen.getByTestId('sftp-panel-resizer')
    expect(resizer.getAttribute('aria-valuemin')).toBe('280')
    expect(resizer.getAttribute('aria-valuenow')).toBe('340')
    expect(resizer.getAttribute('aria-valuemax')).toBe('340')

    // 窗口变宽（父容器 1162px）→ 恢复期望宽度 640，上限同步 640。
    wrapperWidth = 1162
    act(() => {
      for (const observer of resizeObservers) observer.trigger()
    })
    expect(panelEl().style.width).toBe('640px')
    expect(screen.getByTestId('sftp-panel-resizer').getAttribute('aria-valuemax')).toBe('640')
    expect(window.localStorage.getItem(WIDTH_KEY)).toBe('640')

    // 回到窄窗（820px）→ 再次临时压缩为 340。
    wrapperWidth = 820
    act(() => {
      for (const observer of resizeObservers) observer.trigger()
    })
    expect(panelEl().style.width).toBe('340px')

    // 小窗内主动拖拽：按当前可用上限夹取，并按拖拽结果保存。
    fireEvent.pointerDown(resizer, { clientX: 800 })
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 700, bubbles: true }))
    })
    expect(panelEl().style.width).toBe('340px')
    expect(window.localStorage.getItem(WIDTH_KEY)).toBe('340')
    wrapper.remove()
  })

  it('P1 拖拽基准：父宽 820、期望 640 时以渲染 340 为基准（右 80 → 280，左 300 → 340）', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    window.localStorage.setItem(WIDTH_KEY, '640')

    let wrapperWidth = 820
    const wrapper = document.createElement('div')
    Object.defineProperty(wrapper, 'clientWidth', {
      configurable: true,
      get: () => wrapperWidth,
    })
    document.body.appendChild(wrapper)
    render(<SftpPanel tabId={tabId} activePaneId={paneId} />, { container: wrapper })
    pressPanelShortcut()
    expect(panelEl().style.width).toBe('340px')

    // 以渲染宽度 340 为基准：340 + (800 - 880) = 260 → 下限 280。
    const resizer = screen.getByTestId('sftp-panel-resizer')
    fireEvent.pointerDown(resizer, { clientX: 800 })
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 880, bubbles: true }))
    })
    expect(panelEl().style.width).toBe('280px')
    expect(window.localStorage.getItem(WIDTH_KEY)).toBe('280')

    // 同一手势向左 300：340 + (800 - 500) = 640 → 当前可用上限 340。
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 500, bubbles: true }))
    })
    expect(panelEl().style.width).toBe('340px')
    expect(window.localStorage.getItem(WIDTH_KEY)).toBe('340')

    // 窗口变宽后保持用户拖拽结果 340（不再回到 640）。
    act(() => {
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
    })
    wrapperWidth = 1162
    act(() => {
      for (const observer of resizeObservers) observer.trigger()
    })
    expect(panelEl().style.width).toBe('340px')
    expect(window.localStorage.getItem(WIDTH_KEY)).toBe('340')
    wrapper.remove()
  })
})

describe('SftpPanel 弹出大窗口入口', () => {
  it('远端已建立会话：按钮可用并以 sessionId/hostId/label 调用 sftp_popout_open', () => {
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    renderPanel(tabId, paneId)
    pressPanelShortcut()

    const button = screen.getByRole('button', { name: '弹出大窗口' })
    expect(button.hasAttribute('disabled')).toBe(false)
    expect(button.getAttribute('title')).toBe('弹出大窗口')
    expect(button.getAttribute('aria-describedby')).toBeNull()

    fireEvent.click(button)
    expect(invokeMock).toHaveBeenCalledWith('sftp_popout_open', {
      sessionId: 101,
      hostId: 'bm-1',
      label: 'web-01',
    })
  })

  it('命令失败：应用内 action-error（i18n）展示原始原因，不使用原生弹窗', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'sftp_popout_open') throw new Error('window create failed')
      return undefined
    })
    const { tabId, paneId } = openEstablishedTab('web-01', '101', 'bm-1')
    renderPanel(tabId, paneId)
    pressPanelShortcut()

    fireEvent.click(screen.getByRole('button', { name: '弹出大窗口' }))
    const error = await screen.findByTestId('sftp-popout-error')
    expect(error.getAttribute('role')).toBe('alert')
    expect(error.getAttribute('title')).toBe('window create failed')
    expect(error.textContent).toContain('打开弹出窗口失败：window create failed')
    expect(alertSpy).not.toHaveBeenCalled()
    alertSpy.mockRestore()
  })

  it('本地会话 / 断开 / 会话未建立：按钮禁用，不发起命令', () => {
    const local = openEstablishedTab('本机', '303', null, LOCAL_KIND)
    const localView = renderPanel(local.tabId, local.paneId)
    pressPanelShortcut()
    // M3：不可用原因可读（aria-label 含原因 + aria-describedby 隐藏说明），
    // 不依赖 disabled title。
    const localButton = screen.getByRole('button', {
      name: '弹出大窗口（需远端会话已建立）',
    })
    expect(localButton.hasAttribute('disabled')).toBe(true)
    expect(localButton.getAttribute('title')).toBe('远端会话建立后可弹出大窗口')
    const describedBy = localButton.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy as string)?.textContent).toBe(
      '远端会话建立后可弹出大窗口。',
    )
    fireEvent.click(localButton)
    expect(invokeMock).not.toHaveBeenCalledWith('sftp_popout_open', expect.anything())
    localView.unmount()

    const remote = openEstablishedTab('web-02', '202', 'bm-1')
    act(() => {
      useWorkspace
        .getState()
        .setPaneDisconnected(
          remote.tabId,
          remote.paneId,
          failureForCode('remote_channel_closed', 'remote channel closed'),
        )
    })
    renderPanel(remote.tabId, remote.paneId)
    pressPanelShortcut()
    const disconnectedButton = screen.getByRole('button', {
      name: '弹出大窗口（需远端会话已建立）',
    })
    expect(disconnectedButton.hasAttribute('disabled')).toBe(true)
    expect(disconnectedButton.getAttribute('aria-describedby')).toBeTruthy()
    fireEvent.click(disconnectedButton)
    expect(invokeMock).not.toHaveBeenCalledWith('sftp_popout_open', expect.anything())
  })
})
