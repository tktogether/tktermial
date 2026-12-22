//! 当前会话弹出窗口测试（F1 Task 2，TDD）：
//!
//! - SftpPopout：独立标题栏（文件标识 + 主机/会话名 + 窗口控制），内容复用
//!   DualPane/TransferQueue；挂载登记 hostId→sessionId、reconcile、订阅
//!   `session://closed/{id}`；断开后显示断开态与关闭窗口入口，不自动重连；
//! - App 顶层路由：注入上下文 → 只渲染 SftpPopout（ThemeProvider 包裹，
//!   不加载主工作区/Vault 覆盖层）；非法注入 → 错误 + 关闭按钮，不发起
//!   文件命令；
//! - 窗口控制经现有 windowControls 封装（jsdom 中 mock Tauri 模块）。
//!   真实系统窗口行为留给 Task 3 实机门禁。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import App from '../../../App'
import SftpPopout, { SftpPopoutInvalid } from '../SftpPopout'
import type { SftpPopoutContext } from '../popoutQuery'
import {
  TRANSFER_STORAGE_KEY,
  useTransferStore,
  type TransferItemView,
} from '../transferStore'
import {
  DEFAULT_TRANSFER_HISTORY_SETTINGS,
  TRANSFER_HISTORY_STORAGE_KEY,
  useTransferHistoryStore,
} from '../transferHistory'
import type { SessionFailure } from '../../terminal/session'
import { useSftpViewContextStore, clearPersistedPopoutViewContexts, POPOUT_VIEW_STORAGE_KEY } from '../sftpViewContext'
import { useAppLockStore } from '../../appLock/appLockStore'
import { createUnlockedFallbackStatus } from '../../appLock/api'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn().mockResolvedValue('/home/user') }))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }))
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
const getCurrentWindowMock = vi.mocked(getCurrentWindow)

const CONTEXT: SftpPopoutContext = {
  sessionId: 42,
  hostId: 'bm-1',
  label: 'web-01',
}

type EventHandler = (event: { event: string; id: number; payload: unknown }) => void
const listeners = new Map<string, EventHandler>()

const reconcileMock = vi.fn(async () => [])
// 真实 reconcile（I1 持久化守卫测试不能 stub persist/reconcile 本身）。
const ORIGINAL_RECONCILE = useTransferStore.getState().reconcile
const windowMock = {
  minimize: vi.fn(async () => {}),
  toggleMaximize: vi.fn(async () => {}),
  isMaximized: vi.fn(async () => false),
  onResized: vi.fn(async () => () => {}),
  onFocusChanged: vi.fn(async () => () => {}),
  close: vi.fn(async () => {}),
}

function setInjected(payload: unknown): void {
  ;(window as Window & { __TK_SFTP_POPOUT__?: unknown }).__TK_SFTP_POPOUT__ = payload
}

function clearInjected(): void {
  delete (window as Window & { __TK_SFTP_POPOUT__?: unknown }).__TK_SFTP_POPOUT__
}

function emit(name: string, payload: unknown): void {
  const handler = listeners.get(name)
  expect(handler, `listener ${name}`).toBeTruthy()
  act(() => {
    handler?.({ event: name, id: 1, payload })
  })
}

function viewItem(patch: Partial<TransferItemView> = {}): TransferItemView {
  return {
    id: 1,
    sessionId: CONTEXT.sessionId,
    hostId: CONTEXT.hostId,
    direction: 'upload',
    localPath: 'C:\\tmp\\a.bin',
    remotePath: '/a.bin',
    state: 'running',
    bytesDone: 10,
    size: 100,
    speedBps: 1024,
    ...patch,
  }
}

function seed(items: TransferItemView[]): void {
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

function renderPopout(context: SftpPopoutContext = CONTEXT) {
  return render(<SftpPopout context={context} />)
}

/** 构造带 dataTransfer.types 的拖放事件（jsdom 无原生 DragEvent 数据）。 */
function dragEventWithTypes(type: string, types: string[]): Event {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: { types } })
  return event
}

beforeAll(() => {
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
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

beforeEach(() => {
  // 取消上一用例可能遗留的滚动节流定时器，再清空存储。
  clearPersistedPopoutViewContexts()
  window.localStorage.clear()
  // 视图上下文为模块级内存状态：同一 popout:42 键在测试间复位。
  useSftpViewContextStore.getState().reset()
  useAppLockStore.getState().resetForTest()
  useAppLockStore.getState().applyStatus(createUnlockedFallbackStatus())
  clearInjected()
  listeners.clear()
  // windowControls 在非 Tauri 环境降级为无操作；测试需要窗口控制调用，
  // 以最小 internals 标记 + 模块 mock 走真实封装路径。
  ;(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
  getCurrentWindowMock.mockReturnValue(
    windowMock as unknown as ReturnType<typeof getCurrentWindow>,
  )
  for (const fn of Object.values(windowMock)) fn.mockClear()

  useTransferStore.setState({
    items: [],
    activeHostSessions: {},
    pendingProgress: {},
    pendingDone: {},
    retiredIds: [],
    busyIds: [],
    reconcile: reconcileMock,
    persistenceEnabled: true,
  })
  useTransferHistoryStore.setState({
    records: [],
    settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
    tombstones: [],
    clearedAt: null,
    processKeys: {},
    persistenceEnabled: true,
  })
  reconcileMock.mockClear()

  invokeMock.mockReset()
  invokeMock.mockImplementation(async (command: string) => {
    if (command === 'app_lock_status') return createUnlockedFallbackStatus()
    if (command === 'remote_list') return []
    if (command === 'local_list_dir') return { entries: [], partial: false, skippedCount: 0 }
    if (command === 'transfer_list') return []
    return undefined
  })
  listenMock.mockReset()
  listenMock.mockImplementation((async (name: string, handler: EventHandler) => {
    listeners.set(name, handler)
    return () => {
      listeners.delete(name)
    }
  }) as never)
})

afterEach(() => {
  cleanup()
  clearInjected()
  delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('SftpPopout：标题栏与共享内容', () => {
  it('显示文件标识与主机/会话名、窗口控制；复用 DualPane 与传输队列', () => {
    renderPopout()

    expect(screen.getByTestId('sftp-popout')).toBeTruthy()
    expect(screen.getByText('文件')).toBeTruthy()
    expect(screen.getByText('web-01')).toBeTruthy()
    expect(screen.getByRole('button', { name: '最小化' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '最大化' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '关闭窗口' })).toBeTruthy()
    // 共享内容：双栏（左本地/右远端）与按当前会话过滤的队列；
    // F5 Task 5b：popout 不走侧栏单栏布局。
    expect(screen.getByTestId('dual-pane')).toBeTruthy()
    expect(within(screen.getByTestId('dual-pane-remote')).getByTestId('remote-browser')).toBeTruthy()
    expect(screen.getByTestId('local-browser')).toBeTruthy()
    expect(screen.queryByTestId('remote-only-pane')).toBeNull()
    expect(screen.getByTestId('transfer-queue')).toBeTruthy()
    // 弹出窗口不渲染主工作区/Vault 覆盖层。
    expect(document.querySelector('.app-main')).toBeNull()
    expect(document.querySelector('.vault-overlay')).toBeNull()
  })

  it('HTML5 文件拖放兜底：仅 Files 阻止默认导航；文本拖放不拦截（R2 Minor 5）', () => {
    renderPopout()

    for (const type of ['dragover', 'drop']) {
      const fileEvent = dragEventWithTypes(type, ['Files'])
      expect(window.dispatchEvent(fileEvent)).toBe(false)
      expect(fileEvent.defaultPrevented).toBe(true)

      const textEvent = dragEventWithTypes(type, ['text/plain'])
      expect(window.dispatchEvent(textEvent)).toBe(true)
      expect(textEvent.defaultPrevented).toBe(false)
    }
  })

  it('非法参数弹窗同样阻止文件拖放默认导航（R2 Minor 6）', () => {
    render(<SftpPopoutInvalid />)
    const event = dragEventWithTypes('drop', ['Files'])
    expect(window.dispatchEvent(event)).toBe(false)
    expect(event.defaultPrevented).toBe(true)
  })

  it('popout 远端 reveal 禁用：有本地副本也只提示回主窗口（R1 I3）', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'remote_list') {
        return [{ name: 'a.txt', path: '/a.txt', is_dir: false, size: 1 }]
      }
      if (command === 'app_lock_status') return createUnlockedFallbackStatus()
      if (command === 'local_list_dir') return { entries: [], partial: false, skippedCount: 0 }
      if (command === 'transfer_list') return []
      return undefined
    })
    useTransferHistoryStore.setState({
      records: [
        {
          historyKey: 'hk-popout',
          id: 1,
          sessionId: CONTEXT.sessionId,
          hostId: CONTEXT.hostId,
          direction: 'download',
          localPath: 'C:\\tmp\\a.txt',
          remotePath: '/a.txt',
          size: 1,
          result: 'done',
          finishedAt: 1,
        },
      ],
    })
    renderPopout()
    await screen.findByTestId('remote-entry-a.txt')

    fireEvent.contextMenu(screen.getByTestId('remote-entry-a.txt'))
    fireEvent.click(screen.getByRole('menuitem', { name: '在资源管理器中显示' }))

    const notice = await screen.findByTestId('remote-reveal-notice')
    expect(notice.textContent).toContain('弹出窗口不支持定位本地副本，请在主窗口操作')
    expect(invokeMock).not.toHaveBeenCalledWith('local_reveal_path', expect.anything())
  })

  it('窗口控制调用当前窗口（最小化/最大化/关闭），不触碰主窗口 API', async () => {
    renderPopout()

    await act(async () => {
      screen.getByRole('button', { name: '最小化' }).click()
    })
    expect(windowMock.minimize).toHaveBeenCalledTimes(1)
    await act(async () => {
      screen.getByRole('button', { name: '最大化' }).click()
    })
    expect(windowMock.toggleMaximize).toHaveBeenCalledTimes(1)
    await act(async () => {
      screen.getByRole('button', { name: '关闭窗口' }).click()
    })
    expect(windowMock.close).toHaveBeenCalledTimes(1)
  })
})

describe('SftpPopout：挂载登记与订阅', () => {
  it('hostId 非空 → 登记 hostId→sessionId、reconcile、监听 session://closed/{id}', async () => {
    renderPopout()

    await waitFor(() => {
      expect(useTransferStore.getState().activeHostSessions).toEqual({
        'bm-1': [CONTEXT.sessionId],
      })
    })
    expect(reconcileMock).toHaveBeenCalledTimes(1)
    expect(listeners.has(`session://closed/${CONTEXT.sessionId}`)).toBe(true)
  })

  it('hostId 为空 → 不登记会话（仍 reconcile 与订阅断开事件）', async () => {
    renderPopout({ ...CONTEXT, hostId: null })

    await waitFor(() => {
      expect(reconcileMock).toHaveBeenCalledTimes(1)
    })
    expect(useTransferStore.getState().activeHostSessions).toEqual({})
    expect(listeners.has(`session://closed/${CONTEXT.sessionId}`)).toBe(true)
  })

  it('卸载时注销 session://closed 监听', async () => {
    const view = renderPopout()
    await waitFor(() => {
      expect(listeners.has(`session://closed/${CONTEXT.sessionId}`)).toBe(true)
    })
    view.unmount()
    expect(listeners.has(`session://closed/${CONTEXT.sessionId}`)).toBe(false)
  })
})

describe('SftpPopout：恢复重绘与单写者持久化', () => {
  it('挂载恢复重绘监听（最小化还原与主窗口一致）', async () => {
    renderPopout()
    await waitFor(() => {
      expect(windowMock.onFocusChanged).toHaveBeenCalledTimes(1)
    })
  })

  it('首次 reconcile 不覆写 tk-transfers，且队列显示后端对账行', async () => {
    // 主窗口预置：restore-pending + hostId 行（弹窗若持久化会把该文件
    // 覆写为 hostId=null 的后端快照，导致跨重启恢复信息丢失）。
    const persisted = [
      {
        id: -1,
        sessionId: 42,
        hostId: 'bm-1',
        direction: 'upload',
        localPath: 'C:\\tmp\\a.bin',
        remotePath: '/a.bin',
        state: 'restore-pending',
        bytesDone: 0,
        size: 100,
      },
    ]
    const stored = JSON.stringify(persisted)
    window.localStorage.setItem(TRANSFER_STORAGE_KEY, stored)

    const backendRow = {
      id: 5,
      session_id: 42,
      direction: 'upload',
      local_path: 'C:\\tmp\\b.bin',
      remote_path: '/b.bin',
      size: 200,
      bytes_done: 0,
      state: 'queued',
      part_path: '',
    }
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'transfer_list') return [backendRow]
      if (command === 'app_lock_status') return createUnlockedFallbackStatus()
    if (command === 'remote_list') return []
    if (command === 'local_list_dir') return { entries: [], partial: false, skippedCount: 0 }
      return undefined
    })
    // 使用真实 reconcile（不 stub persist/reconcile 本身），仅替换 store 动作引用。
    useTransferStore.setState({
      items: [],
      activeHostSessions: {},
      pendingProgress: {},
      pendingDone: {},
      retiredIds: [],
      busyIds: [],
      reconcile: ORIGINAL_RECONCILE,
      persistenceEnabled: true,
    })

    renderPopout()
    await waitFor(() => {
      expect(useTransferStore.getState().items.some((item) => item.id === 5)).toBe(true)
    })
    expect(useTransferStore.getState().persistenceEnabled).toBe(false)
    expect(window.localStorage.getItem(TRANSFER_STORAGE_KEY)).toBe(stored)

    // 队列展开会再次 reconcile：后端行可见、内存更新，但磁盘仍由主窗口独占。
    fireEvent.click(screen.getByTestId('transfer-queue-toggle'))
    expect(await screen.findByTestId('transfer-row-5')).toBeTruthy()
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('transfer_list')
    })
    expect(window.localStorage.getItem(TRANSFER_STORAGE_KEY)).toBe(stored)
  })

  it('popout 历史持久化关闭：reconcile 的 done 行只进内存，不写 tk-transfer-history', async () => {
    // 主窗口预置历史（弹窗若写历史键会覆写/裁剪主窗口的数据）。
    const sentinel = JSON.stringify([
      {
        id: 1,
        sessionId: 9,
        hostId: 'bm-1',
        direction: 'download',
        localPath: 'C:\\tmp\\history.bin',
        remotePath: '/history.bin',
        size: 10,
        result: 'done',
        finishedAt: 1_700_000_000_000,
      },
    ])
    window.localStorage.setItem(TRANSFER_HISTORY_STORAGE_KEY, sentinel)

    const doneRow = {
      id: 8,
      session_id: 42,
      direction: 'upload',
      local_path: 'C:\\tmp\\done.bin',
      remote_path: '/done.bin',
      size: 20,
      bytes_done: 20,
      state: 'done',
      part_path: '',
    }
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'transfer_list') return [doneRow]
      if (command === 'app_lock_status') return createUnlockedFallbackStatus()
    if (command === 'remote_list') return []
    if (command === 'local_list_dir') return { entries: [], partial: false, skippedCount: 0 }
      return undefined
    })
    // 使用真实 reconcile（不 stub persist/reconcile 本身）。
    useTransferStore.setState({
      items: [],
      activeHostSessions: {},
      pendingProgress: {},
      pendingDone: {},
      retiredIds: [],
      busyIds: [],
      reconcile: ORIGINAL_RECONCILE,
      persistenceEnabled: true,
    })

    renderPopout()

    await waitFor(() => {
      expect(
        useTransferStore.getState().items.some((item) => item.id === 8 && item.state === 'done'),
      ).toBe(true)
    })
    expect(useTransferHistoryStore.getState().persistenceEnabled).toBe(false)
    // 内存历史可记录（只读视图可展示），但磁盘由主窗口独占。
    await waitFor(() => {
      expect(useTransferHistoryStore.getState().records.some((entry) => entry.id === 8)).toBe(true)
    })
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBe(sentinel)

    // 展开队列再次 reconcile：done 行只在历史视图可见，历史键仍不变。
    fireEvent.click(screen.getByTestId('transfer-queue-toggle'))
    expect(screen.queryByTestId('transfer-row-8')).toBeNull()
    fireEvent.click(screen.getByTestId('transfer-view-tab-history'))
    const archived = useTransferHistoryStore
      .getState()
      .records.find((entry) => entry.id === 8)
    expect(archived).toBeTruthy()
    expect(
      await screen.findByTestId(`transfer-history-row-${archived?.historyKey}`),
    ).toBeTruthy()
    // popout 历史只读：无删除/清空/设置，仅显示只读说明（含本窗口范围）。
    expect(screen.getByTestId('history-readonly').textContent).toContain(
      '仅显示本窗口期间完成的记录',
    )
    expect(screen.queryByTestId('history-clear')).toBeNull()
    expect(screen.queryByTestId('history-settings-toggle')).toBeNull()
    expect(screen.queryByRole('button', { name: '删除' })).toBeNull()
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('transfer_list')
    })
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBe(sentinel)
  })
})

describe('SftpPopout：会话断开', () => {
  it('session://closed/{id} → 断开态 + 关闭窗口入口；任务暂停、登记解除、不自动重连', async () => {
    seed([viewItem()])
    renderPopout()
    await waitFor(() => {
      expect(listeners.has(`session://closed/${CONTEXT.sessionId}`)).toBe(true)
    })

    const failure: SessionFailure = {
      code: 'remote_channel_closed',
      summary: '远端通道已关闭',
      detail: 'channel closed by peer',
    }
    emit(`session://closed/${CONTEXT.sessionId}`, failure)

    expect(screen.getByTestId('sftp-panel-disconnected')).toBeTruthy()
    expect(
      screen.getByText('会话已断开，文件列表不可用。关闭此窗口后可在主窗口重新连接。'),
    ).toBeTruthy()
    expect(screen.queryByTestId('dual-pane')).toBeNull()
    expect(screen.queryByTestId('sftp-panel-content')).toBeNull()
    // 传输登记解除、运行中任务本地置暂停；绝不自动重连。
    expect(useTransferStore.getState().activeHostSessions).toEqual({})
    expect(useTransferStore.getState().items[0]?.state).toBe('paused')
    expect(invokeMock).not.toHaveBeenCalledWith('session_open', expect.anything())

    await act(async () => {
      screen.getByRole('button', { name: '关闭此窗口' }).click()
    })
    expect(windowMock.close).toHaveBeenCalledTimes(1)
  })
})

describe('App 顶层弹出窗口路由', () => {
  it('注入合法上下文 → 只渲染 SftpPopout（ThemeProvider 包裹），不加载主工作区', async () => {
    setInjected({ sessionId: 42, hostId: 'bm-1', label: 'web-01' })
    render(<App />)

    expect(screen.getByTestId('sftp-popout')).toBeTruthy()
    expect(screen.getByText('web-01')).toBeTruthy()
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.querySelector('.app-main')).toBeNull()
    expect(document.querySelector('.vault-overlay')).toBeNull()
    await waitFor(() => {
      expect(listeners.has('session://closed/42')).toBe(true)
    })
  })

  it('注入非法上下文 → 错误 + 关闭按钮，不发起任何文件命令', async () => {
    setInjected({ sessionId: 0, label: 'web-01' })
    render(<App />)

    expect(screen.getByTestId('sftp-popout-invalid')).toBeTruthy()
    expect(
      screen.getByText('弹出窗口参数无效，无法打开文件浏览。'),
    ).toBeTruthy()
    expect(screen.queryByTestId('sftp-popout')).toBeNull()
    expect(invokeMock).not.toHaveBeenCalledWith('remote_list', expect.anything())
    expect(invokeMock).not.toHaveBeenCalledWith('transfer_list', expect.anything())

    await act(async () => {
      screen.getByRole('button', { name: '关闭此窗口' }).click()
    })
    expect(windowMock.close).toHaveBeenCalledTimes(1)
  })

  it('主窗口启动加载历史（AppShell 调用 load，记录从 localStorage 恢复）', async () => {
    const finishedAt = Date.now() - 1000
    window.localStorage.setItem(
      TRANSFER_HISTORY_STORAGE_KEY,
      JSON.stringify([
        {
          id: 3,
          sessionId: 7,
          hostId: 'bm-1',
          direction: 'download',
          localPath: 'C:\\tmp\\h.bin',
          remotePath: '/h.bin',
          size: 12,
          result: 'done',
          finishedAt,
        },
      ]),
    )

    render(<App />)

    await waitFor(() => {
      expect(useTransferHistoryStore.getState().records).toHaveLength(1)
    })
    expect(useTransferHistoryStore.getState().records[0]).toMatchObject({
      id: 3,
      hostId: 'bm-1',
      result: 'done',
      finishedAt,
    })
    expect(document.querySelector('[data-testid="sftp-popout"]')).toBeNull()
  })
})

describe('F3 Task 4 R2：主窗启动清理旧 popout 视图', () => {
  function seedStaleView(): void {
    window.localStorage.setItem(
      POPOUT_VIEW_STORAGE_KEY,
      JSON.stringify({
        'popout:42': {
          localPath: '/stale/previous-run',
          localSort: { key: 'mtime', direction: 'desc' },
          localScrollTop: 500,
          remotePath: '/stale/remote',
          remoteSort: { key: 'mtime', direction: 'desc' },
          remoteScrollTop: 600,
        },
      }),
    )
  }

  it('应用重启：主窗启动清空旧 map；同 id 新 popout 不恢复旧视图', async () => {
    seedStaleView()

    const main = render(<App />)
    await waitFor(() => {
      expect(window.localStorage.getItem(POPOUT_VIEW_STORAGE_KEY)).toBeNull()
    })
    main.unmount()

    // 新进程的新 WebView：内存 store 为空，磁盘旧批次已被主窗清理。
    useSftpViewContextStore.getState().reset()
    renderPopout()
    const popout = screen.getByTestId('sftp-popout')
    await waitFor(() => {
      expect(
        within(popout).getByTestId('local-browser').getAttribute('data-path'),
      ).toBe('/home/user')
    })
    expect(
      within(popout).getByTestId('remote-browser').getAttribute('data-path'),
    ).toBe('/')
    expect(
      within(popout).getByTestId('local-sort-name').getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      within(popout).getByTestId('remote-sort-name').getAttribute('aria-pressed'),
    ).toBe('true')
  })

  it('popout 窗口挂载不清理 map；同一次运行内关闭重开仍恢复', async () => {
    const stored = JSON.stringify({
      'popout:42': {
        localPath: '/same/run/local',
        remotePath: '/same/run/remote',
        localScrollTop: 12,
        remoteScrollTop: 34,
      },
    })
    window.localStorage.setItem(POPOUT_VIEW_STORAGE_KEY, stored)

    const first = renderPopout()
    await waitFor(() => {
      expect(
        screen.getByTestId('local-browser').getAttribute('data-path'),
      ).toBe('/same/run/local')
    })
    expect(screen.getByTestId('remote-browser').getAttribute('data-path')).toBe(
      '/same/run/remote',
    )
    // popout 只读 hydrate，不清空/重写持久化 map。
    expect(window.localStorage.getItem(POPOUT_VIEW_STORAGE_KEY)).toBe(stored)

    // 关闭窗口（卸载 + 新 store）后同 session 重开：仍恢复同一次运行的快照。
    first.unmount()
    expect(window.localStorage.getItem(POPOUT_VIEW_STORAGE_KEY)).toBe(stored)
    useSftpViewContextStore.getState().reset()

    renderPopout()
    await waitFor(() => {
      expect(
        screen.getByTestId('local-browser').getAttribute('data-path'),
      ).toBe('/same/run/local')
    })
    expect(screen.getByTestId('remote-browser').getAttribute('data-path')).toBe(
      '/same/run/remote',
    )
  })
})
