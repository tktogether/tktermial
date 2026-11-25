//! Task 11（M2a）：会话断开暂停与重启待恢复。
//!
//! 覆盖：
//! - `onSessionClosed`：该会话 running/queued → paused（speed=0、落盘），
//!   done/failed/restore-pending 不动，活跃登记解除，幂等；
//! - App 接线：SSH beginOpen 成功登记 host session；closed（S6 结构化）与
//!   closeTab/closePane 返回的 sessionId 都解除登记并暂停；重连旧会话解除、
//!   新会话登记；
//! - 启动 `restoreFromStorage` 只执行一次（StrictMode 下不重复载入），
//!   restore-pending 只有在对应主机会话活跃时才能恢复；
//! - restore 以旧 part_path/offset 重新入队；目标冲突时经 onConflict
//!   （ConflictDialog 队列契约）三策略：skip 保持待恢复，overwrite 续传，
//!   rename 按候选名换目标后完成；
//! - 传输进度/完成事件订阅：只订阅正 id、增删跟随、卸载清理、不重复监听。
//!
//! IPC 层 mock 与 App 级渲染桩沿用 hostkeyQueue/panel 测试的既有项目缝。

import { StrictMode } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import App from '../../../App'
import type { Bookmark, CredentialSummary } from '../../connections/store'
import { useWorkspace } from '../../../stores/workspace'
import TransferQueue from '../TransferQueue'
import SftpPanel from '../SftpPanel'
import {
  TRANSFER_STORAGE_KEY,
  useTransferStore,
  type TransferItemView,
} from '../transferStore'
import type {
  ConflictHandler,
  ConflictStrategy,
  TransferAddResult,
  TransferItemDto,
  TransferJob,
} from '../transferApi'
import {
  notifyTransferSessionClosed,
  registerTransferHostSession,
  replaceTransferHostSession,
} from '../transferSession'
import { useTransferEvents } from '../useTransferEvents'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
// 侧栏单栏下载目录解析（F5 Task 5b）；App 内本地终端不依赖主目录。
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
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss = vi.fn()
    dispose = vi.fn()
  },
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

/** 真实 restore 动作（部分用例用 spy 替换后由 beforeEach 复位）。 */
const realRestore = useTransferStore.getState().restore

type TestEvent = { event: string; id: number; payload: unknown }
type TestHandler = (event: TestEvent) => void

/** 事件名 → 监听集合（同一事件可多监听，便于断言重复订阅/泄漏）。 */
const listeners = new Map<string, Set<TestHandler>>()

function listenerCount(name: string): number {
  return listeners.get(name)?.size ?? 0
}

function emitEvent(name: string, payload: unknown): void {
  const handlers = listeners.get(name)
  if (handlers === undefined) throw new Error(`no listener for ${name}`)
  for (const handler of handlers) handler({ event: name, id: 0, payload })
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const BOOKMARK_ID = 'b1'

function bookmark(): Bookmark {
  return {
    id: BOOKMARK_ID,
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
}

function credential(): CredentialSummary {
  return { id: 'c1', name: '主机凭证', kind: 'password' }
}

interface BackendState {
  bookmarks: Bookmark[]
  credentials: CredentialSummary[]
  /** 每次 session_open 一个等待句柄（按调用顺序）。 */
  sessionOpens: Deferred<number>[]
}

function installBackend(state: BackendState): void {
  invokeMock.mockImplementation((command: string) => {
    switch (command) {
      case 'vault_status':
        return Promise.resolve({ status: 'unlocked' })
      case 'bookmarks_list':
        return Promise.resolve(state.bookmarks)
      case 'groups_list':
        return Promise.resolve([])
      case 'credentials_list':
        return Promise.resolve(state.credentials)
      case 'known_hosts_list':
        return Promise.resolve([])
      case 'shell_probe':
        return Promise.resolve('pwsh')
      case 'transfer_list':
        return Promise.resolve([])
      case 'session_open': {
        const pending = deferred<number>()
        state.sessionOpens.push(pending)
        return pending.promise
      }
      default:
        return Promise.resolve(undefined)
    }
  })
}

/** 连接书签（首个走台账"连接"，已有页签后走目录双击）。 */
async function connect(state: BackendState): Promise<void> {
  if (useWorkspace.getState().tabs.length === 0) {
    const row = await screen.findByTestId(`ledger-${BOOKMARK_ID}`)
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
  } else {
    const tree = await screen.findByTestId(`bookmark-${BOOKMARK_ID}`)
    fireEvent.doubleClick(tree)
  }
  await waitFor(() => expect(state.sessionOpens.length).toBe(1))
}

/** 解决第 index 次 session_open 并等待 pane 落位（openSession 有 150ms 排空窗）。 */
async function establish(
  state: BackendState,
  index: number,
  id: number,
  paneIndex = 0,
): Promise<void> {
  act(() => state.sessionOpens[index].resolve(id))
  await waitFor(
    () => {
      const pane = useWorkspace.getState().tabs[0]?.panes[paneIndex]
      expect(pane?.sessionId).toBe(String(id))
      expect(pane?.status).toBe('established')
    },
    { timeout: 2000 },
  )
}

/** 视图条目构造器（默认一条运行中的上传任务）。 */
function viewItem(patch: Partial<TransferItemView> = {}): TransferItemView {
  return {
    id: 1,
    sessionId: 7,
    hostId: 'host-a',
    direction: 'upload',
    localPath: 'C:/tmp/a.bin',
    remotePath: '/home/user/a.bin',
    state: 'queued',
    bytesDone: 0,
    size: 1000,
    speedBps: 0,
    ...patch,
  }
}

const RESTORE_FINGERPRINT = { size: 2048, mtime_secs: 1_700_000_000 }

const RESTORE_RECORD = {
  id: 3,
  sessionId: 7,
  hostId: 'host-a',
  direction: 'download',
  localPath: 'C:/tmp/x.bin',
  remotePath: '/home/user/x.bin',
  state: 'running',
  bytesDone: 512,
  size: 2048,
  partPath: 'C:/tmp/x.bin.3.part',
  fingerprint: RESTORE_FINGERPRINT,
}

function writePersisted(records: unknown[]): void {
  window.localStorage.setItem(TRANSFER_STORAGE_KEY, JSON.stringify(records))
}

function readStorage(): Array<Record<string, unknown>> {
  const raw = window.localStorage.getItem(TRANSFER_STORAGE_KEY)
  return raw === null ? [] : (JSON.parse(raw) as Array<Record<string, unknown>>)
}

function resetTransferStore(): void {
  // 部分用例以 spy 替换 restore 动作；复位时恢复真实实现，避免跨用例污染。
  useTransferStore.setState({
    items: [],
    activeHostSessions: {},
    pendingProgress: {},
    pendingDone: {},
    retiredIds: [],
    busyIds: [],
    restore: realRestore,
  })
}

function addJobs(): TransferJob[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'transfer_add')
    .map(([, args]) => (args as { jobs: TransferJob[] }).jobs[0])
}

/** 展开抽屉并切到历史视图（failed 行在 F2 Task 2 后只出现在历史）。 */
function openHistoryView(): void {
  fireEvent.click(screen.getByTestId('transfer-queue-toggle'))
  fireEvent.click(screen.getByTestId('transfer-view-tab-history'))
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
  vi.clearAllMocks()
  listeners.clear()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  resetTransferStore()
  window.localStorage.clear()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockImplementation(
    async (event: string, handler: TestHandler) => {
      const set = listeners.get(event) ?? new Set<TestHandler>()
      set.add(handler)
      listeners.set(event, set)
      return () => {
        set.delete(handler)
        if (set.size === 0 && listeners.get(event) === set) listeners.delete(event)
      }
    },
  )
})

afterEach(() => {
  cleanup()
})

afterAll(() => {
  vi.restoreAllMocks()
})

// —— 1. store：会话关闭 → 暂停 + 解除登记 ——

describe('transferStore.onSessionClosed', () => {
  it('该会话 running/queued 行置 paused、speed=0 并落盘；终态与待恢复行不动', () => {
    useTransferStore.setState({
      items: [
        viewItem({ id: 1, sessionId: 7, state: 'running', bytesDone: 400, speedBps: 500 }),
        viewItem({ id: 2, sessionId: 7, state: 'queued' }),
        viewItem({ id: 3, sessionId: 8, state: 'running', bytesDone: 200, speedBps: 300 }),
        viewItem({ id: 4, sessionId: 7, state: 'done', bytesDone: 1000 }),
        viewItem({ id: 5, sessionId: 7, state: 'failed', error: 'boom' }),
        viewItem({ id: -1, sessionId: 7, state: 'restore-pending', hostId: 'host-a' }),
      ],
      activeHostSessions: { 'host-a': [7, 9], 'host-b': [8] },
    })

    useTransferStore.getState().onSessionClosed(7)

    const items = useTransferStore.getState().items
    expect(items.find((item) => item.id === 1)).toMatchObject({
      state: 'paused',
      bytesDone: 400,
      speedBps: 0,
    })
    expect(items.find((item) => item.id === 2)).toMatchObject({ state: 'paused', speedBps: 0 })
    expect(items.find((item) => item.id === 3)).toMatchObject({
      state: 'running',
      bytesDone: 200,
      speedBps: 300,
    })
    expect(items.find((item) => item.id === 4)?.state).toBe('done')
    expect(items.find((item) => item.id === 5)).toMatchObject({ state: 'failed', error: 'boom' })
    expect(items.find((item) => item.id === -1)?.state).toBe('restore-pending')

    // 只解除该 session；同主机另一会话保留。
    expect(useTransferStore.getState().activeHostSessions).toEqual({
      'host-a': [9],
      'host-b': [8],
    })
    const persisted = readStorage()
    expect(persisted.find((record) => record.id === 1)).toMatchObject({
      state: 'paused',
      bytesDone: 400,
    })
    expect(persisted.some((record) => record.id === 4)).toBe(false)
  })

  it('幂等：重复调用不改变状态，也不重复落盘', () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    const transferWrites = (): number =>
      setItemSpy.mock.calls.filter(([key]) => key === TRANSFER_STORAGE_KEY).length
    useTransferStore.setState({
      items: [viewItem({ id: 1, sessionId: 7, state: 'running', bytesDone: 400, speedBps: 500 })],
      activeHostSessions: { 'host-a': [7] },
    })
    useTransferStore.getState().onSessionClosed(7)
    const first = useTransferStore.getState()
    const persistedFirst = readStorage()
    // 仅一次持久化写入（暂停点落盘）。
    expect(transferWrites()).toBe(1)

    useTransferStore.getState().onSessionClosed(7)

    expect(useTransferStore.getState().items).toEqual(first.items)
    expect(useTransferStore.getState().activeHostSessions).toEqual(first.activeHostSessions)
    expect(readStorage()).toEqual(persistedFirst)
    // 幂等调用不再落盘。
    expect(transferWrites()).toBe(1)
    setItemSpy.mockRestore()
  })
})

// —— 2. App 会话生命周期接线 ——

describe('App 会话生命周期接线', () => {
  it('SSH beginOpen 成功登记 host session；closed 结构化失败暂停任务并解除登记', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpens: [],
    }
    installBackend(state)
    render(<App />)
    await connect(state)
    await establish(state, 0, 7)

    expect(useTransferStore.getState().activeHostSessions).toEqual({ [BOOKMARK_ID]: [7] })

    act(() => {
      useTransferStore.setState({
        items: [
          viewItem({ id: 1, sessionId: 7, state: 'running', bytesDone: 300, speedBps: 400 }),
          viewItem({ id: 2, sessionId: 7, state: 'queued' }),
          viewItem({ id: 3, sessionId: 8, state: 'running' }),
        ],
      })
    })
    // App 挂载的订阅桥为正 id 行绑定进度/完成事件。
    await waitFor(() => {
      expect(listenerCount('transfer://progress/1')).toBe(1)
      expect(listenerCount('transfer://done/1')).toBe(1)
    })

    // S6 结构化 closed 载荷（不依赖字符串/子串分类）。
    act(() => {
      emitEvent('session://closed/7', {
        code: 'remote_channel_closed',
        summary: 'remote channel closed',
        detail: 'socket reset',
      })
    })
    await waitFor(() => {
      const pane = useWorkspace.getState().tabs[0]?.panes[0]
      expect(pane?.status).toBe('disconnected')
    })

    const store = useTransferStore.getState()
    expect(store.activeHostSessions[BOOKMARK_ID]).toBeUndefined()
    expect(store.items.find((item) => item.id === 1)).toMatchObject({
      state: 'paused',
      bytesDone: 300,
      speedBps: 0,
    })
    expect(store.items.find((item) => item.id === 2)?.state).toBe('paused')
    expect(store.items.find((item) => item.id === 3)?.state).toBe('running')
  })

  it('关闭页签：closeTab 返回的 sessionId 解除登记并暂停该会话任务', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpens: [],
    }
    installBackend(state)
    render(<App />)
    await connect(state)
    await establish(state, 0, 7)
    act(() => {
      useTransferStore.setState({
        items: [viewItem({ id: 1, sessionId: 7, state: 'running', bytesDone: 100 })],
      })
    })

    expect(useTransferStore.getState().activeHostSessions[BOOKMARK_ID]).toEqual([7])
    fireEvent.click(screen.getByRole('button', { name: '关闭会话' }))
    await waitFor(() => expect(useWorkspace.getState().tabs).toHaveLength(0))

    expect(useTransferStore.getState().activeHostSessions[BOOKMARK_ID]).toBeUndefined()
    expect(useTransferStore.getState().items[0]?.state).toBe('paused')
    expect(invokeMock).toHaveBeenCalledWith('session_close', { id: 7 })
  })

  it('关闭含两个 pane 的页签：两个 sessionId 都解除登记、暂停并关闭', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpens: [],
    }
    installBackend(state)
    render(<App />)
    await connect(state)
    await establish(state, 0, 7)

    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    await waitFor(() => expect(state.sessionOpens.length).toBe(2))
    await establish(state, 1, 8, 1)
    await waitFor(() => expect(useWorkspace.getState().tabs[0]?.panes).toHaveLength(2))
    expect(useTransferStore.getState().activeHostSessions[BOOKMARK_ID]).toEqual([7, 8])

    act(() => {
      useTransferStore.setState({
        items: [
          viewItem({ id: 1, sessionId: 7, state: 'running', bytesDone: 100 }),
          viewItem({ id: 2, sessionId: 8, state: 'queued' }),
        ],
      })
    })

    fireEvent.click(screen.getByRole('button', { name: '关闭会话' }))
    await waitFor(() => expect(useWorkspace.getState().tabs).toHaveLength(0))

    const store = useTransferStore.getState()
    expect(store.activeHostSessions[BOOKMARK_ID]).toBeUndefined()
    expect(store.items.find((item) => item.id === 1)?.state).toBe('paused')
    expect(store.items.find((item) => item.id === 2)?.state).toBe('paused')
    expect(invokeMock).toHaveBeenCalledWith('session_close', { id: 7 })
    expect(invokeMock).toHaveBeenCalledWith('session_close', { id: 8 })
  })

  it('关闭分屏 pane：只解除/暂停被关闭 pane 的会话，另一 pane 不受影响', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpens: [],
    }
    installBackend(state)
    render(<App />)
    await connect(state)
    await establish(state, 0, 7)

    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    await waitFor(() => expect(state.sessionOpens.length).toBe(2))
    await establish(state, 1, 8, 1)
    await waitFor(() => expect(useWorkspace.getState().tabs[0]?.panes).toHaveLength(2))

    expect(useTransferStore.getState().activeHostSessions[BOOKMARK_ID]).toEqual([7, 8])
    act(() => {
      useTransferStore.setState({
        items: [
          viewItem({ id: 1, sessionId: 7, state: 'running', bytesDone: 100 }),
          viewItem({ id: 2, sessionId: 8, state: 'running', bytesDone: 200 }),
        ],
      })
    })

    fireEvent.click(screen.getAllByRole('button', { name: '关闭分屏' })[0])
    await waitFor(() => expect(useWorkspace.getState().tabs[0]?.panes).toHaveLength(1))

    const store = useTransferStore.getState()
    expect(store.activeHostSessions[BOOKMARK_ID]).toEqual([8])
    expect(store.items.find((item) => item.id === 1)?.state).toBe('paused')
    expect(store.items.find((item) => item.id === 2)?.state).toBe('running')
  })

  it('重连：closed 后旧会话解除登记，新会话建立后按新 sessionId 登记', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpens: [],
    }
    installBackend(state)
    render(<App />)
    await connect(state)
    await establish(state, 0, 7)
    act(() => {
      useTransferStore.setState({
        items: [viewItem({ id: 1, sessionId: 7, state: 'running', bytesDone: 300 })],
      })
    })

    act(() => {
      emitEvent('session://closed/7', {
        code: 'remote_channel_closed',
        summary: 'remote channel closed',
        detail: 'socket reset',
      })
    })
    await waitFor(() => {
      const pane = useWorkspace.getState().tabs[0]?.panes[0]
      expect(pane?.status).toBe('disconnected')
    })
    expect(useTransferStore.getState().activeHostSessions[BOOKMARK_ID]).toBeUndefined()
    expect(useTransferStore.getState().items[0]?.state).toBe('paused')

    fireEvent.click(screen.getByRole('button', { name: '重连' }))
    await waitFor(() => expect(state.sessionOpens.length).toBe(2))
    await establish(state, 1, 9)

    expect(useTransferStore.getState().activeHostSessions).toEqual({ [BOOKMARK_ID]: [9] })
    expect(useTransferStore.getState().activeHostSessions[BOOKMARK_ID]).not.toContain(7)
  })

  it('启动只载入一次持久化队列（StrictMode）；对应主机会话建立后 canRestore 放开', async () => {
    writePersisted([{ ...RESTORE_RECORD, hostId: BOOKMARK_ID }])
    const restoreSpy = vi.spyOn(useTransferStore.getState(), 'restoreFromStorage')
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpens: [],
    }
    installBackend(state)

    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
    await waitFor(() => expect(useTransferStore.getState().items).toHaveLength(1))
    expect(restoreSpy).toHaveBeenCalledTimes(1)
    restoreSpy.mockRestore()

    const restored = useTransferStore.getState().items[0]
    expect(restored).toMatchObject({
      state: 'restore-pending',
      hostId: BOOKMARK_ID,
      sessionId: 7,
      partPath: 'C:/tmp/x.bin.3.part',
    })
    expect(useTransferStore.getState().canRestore(restored.id)).toBe(false)

    await connect(state)
    await establish(state, 0, 7)
    expect(useTransferStore.getState().canRestore(restored.id)).toBe(true)
  })
})

// —— 3. 会话桥 helper（handleSessionReplaced 语义） ——

describe('会话桥 helper', () => {
  it('登记只接受有效 host/session；重连替换先解除旧会话再登记新会话', () => {
    useTransferStore.setState({
      items: [viewItem({ id: 1, sessionId: 7, state: 'running', bytesDone: 100 })],
      activeHostSessions: { 'host-a': [7] },
    })

    registerTransferHostSession('host-a', '8')
    expect(useTransferStore.getState().activeHostSessions).toEqual({ 'host-a': [7, 8] })

    replaceTransferHostSession('host-a', '7', '9')
    expect(useTransferStore.getState().activeHostSessions).toEqual({ 'host-a': [8, 9] })
    expect(useTransferStore.getState().items[0]?.state).toBe('paused')

    // 本地会话（hostId=null）不登记；无效 id 不解除。
    registerTransferHostSession(null, '10')
    notifyTransferSessionClosed('invalid')
    expect(useTransferStore.getState().activeHostSessions).toEqual({ 'host-a': [8, 9] })
  })
})

// —— 4. store：restore 恢复流与目标冲突三策略 ——

describe('restore 恢复流', () => {
  it('以旧 part_path/offset + 活跃主机新 sessionId 重新 transfer_add', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') return Promise.resolve([{ id: 41 }])
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })

    expect(await useTransferStore.getState().restore(restoredId)).toBe(41)
    expect(addJobs()[0]).toEqual({
      session_id: 22,
      direction: 'download',
      local_path: 'C:/tmp/x.bin',
      remote_path: '/home/user/x.bin',
      part_path: 'C:/tmp/x.bin.3.part',
      offset: 512,
      source_fingerprint: RESTORE_FINGERPRINT,
    })
    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: 41,
      sessionId: 22,
      state: 'queued',
      bytesDone: 512,
      partPath: 'C:/tmp/x.bin.3.part',
    })
  })

  it('无活跃会话时不发 IPC，保持 restore-pending', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    const restoredId = useTransferStore.getState().items[0].id

    expect(await useTransferStore.getState().restore(restoredId)).toBeNull()
    expect(invokeMock).not.toHaveBeenCalled()
    expect(useTransferStore.getState().items[0]?.state).toBe('restore-pending')
  })

  it('冲突 skip：保持 restore-pending、不重入队，返回 skipped', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') {
        return Promise.resolve([{ conflict: true, rename_candidate: 'x (1).bin' }])
      }
      return Promise.resolve(undefined)
    })
    const seen: Array<string | undefined> = []
    const onConflict: ConflictHandler = async (_job, candidate) => {
      seen.push(candidate)
      return 'skip'
    }

    expect(await useTransferStore.getState().restore(restoredId, onConflict)).toBe('skipped')
    expect(addJobs()).toHaveLength(1)
    expect(seen).toEqual(['x (1).bin'])
    expect(useTransferStore.getState().items[0]?.state).toBe('restore-pending')
    expect(useTransferStore.getState().items[0]?.partPath).toBe('C:/tmp/x.bin.3.part')
  })

  it('冲突 overwrite：带 overwrite 策略重入队，续用旧 part_path/offset', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    let addCalls = 0
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') {
        addCalls += 1
        return Promise.resolve(
          addCalls === 1 ? [{ conflict: true, rename_candidate: 'x (1).bin' }] : [{ id: 41 }],
        )
      }
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })
    const strategies: ConflictStrategy[] = []
    const onConflict: ConflictHandler = async () => {
      strategies.push('overwrite')
      return 'overwrite'
    }

    expect(await useTransferStore.getState().restore(restoredId, onConflict)).toBe(41)
    expect(strategies).toEqual(['overwrite'])
    expect(addJobs()[1]).toMatchObject({
      conflict: 'overwrite',
      part_path: 'C:/tmp/x.bin.3.part',
      offset: 512,
    })
    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: 41,
      state: 'queued',
      bytesDone: 512,
      partPath: 'C:/tmp/x.bin.3.part',
    })
  })

  it('冲突 rename：按候选名换目标并完成恢复（旧 part 不适用新目标，全新入队）', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    let addCalls = 0
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') {
        addCalls += 1
        return Promise.resolve(
          addCalls === 1
            ? [{ conflict: true, rename_candidate: 'x (1).bin' }]
            : [{ id: 42, rename_candidate: 'x (1).bin' }],
        )
      }
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })
    const onConflict: ConflictHandler = async () => 'rename'

    expect(await useTransferStore.getState().restore(restoredId, onConflict)).toBe(42)
    expect(addJobs()[1]).toMatchObject({ conflict: 'rename' })
    expect(addJobs()[1]).not.toHaveProperty('part_path')
    expect(addJobs()[1]).not.toHaveProperty('offset')
    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: 42,
      state: 'queued',
      direction: 'download',
      localPath: 'C:/tmp/x (1).bin',
      remotePath: '/home/user/x.bin',
      bytesDone: 0,
    })
    expect(useTransferStore.getState().items[0]?.partPath).toBeUndefined()
  })
})

// —— 5. 传输事件订阅桥 ——

function EventsHarness() {
  useTransferEvents()
  return null
}

describe('useTransferEvents', () => {
  it('只订阅正 id 行的 progress/done；增删跟随、卸载清理、不重复监听', async () => {
    useTransferStore.setState({
      items: [
        viewItem({ id: 3, sessionId: 7, state: 'running' }),
        viewItem({ id: -1, sessionId: 7, state: 'restore-pending' }),
      ],
    })
    const { unmount } = render(<EventsHarness />)

    await waitFor(() => {
      expect(listenerCount('transfer://progress/3')).toBe(1)
      expect(listenerCount('transfer://done/3')).toBe(1)
    })
    // 负 id（restore-pending 本地行）不订阅。
    expect(listenerCount('transfer://progress/-1')).toBe(0)
    expect(listenerCount('transfer://done/-1')).toBe(0)

    act(() => {
      emitEvent('transfer://progress/3', { bytes_done: 400, size: 1000, speed_bps: 500 })
    })
    expect(useTransferStore.getState().items.find((item) => item.id === 3)).toMatchObject({
      state: 'running',
      bytesDone: 400,
      speedBps: 500,
    })

    act(() => {
      emitEvent('transfer://done/3', { ok: false, error: 'boom' })
    })
    expect(useTransferStore.getState().items.find((item) => item.id === 3)).toMatchObject({
      state: 'failed',
      error: 'boom',
    })
    // 进度/终态更新引起的重渲染不重复订阅。
    await waitFor(() => {
      expect(listenerCount('transfer://progress/3')).toBe(1)
      expect(listenerCount('transfer://done/3')).toBe(1)
    })

    // failed 行保留监听（重试后仍需接收事件）。
    expect(listenerCount('transfer://progress/3')).toBe(1)

    // 新增正 id 行 → 增订监听。
    act(() => {
      useTransferStore.setState((current) => ({
        items: [...current.items, viewItem({ id: 4, sessionId: 8, state: 'queued' })],
      }))
    })
    await waitFor(() => {
      expect(listenerCount('transfer://progress/4')).toBe(1)
      expect(listenerCount('transfer://done/4')).toBe(1)
    })

    // done 行不再需要事件：终态到达即注销监听（评审 M2）。
    act(() => {
      emitEvent('transfer://done/4', { ok: true })
    })
    expect(useTransferStore.getState().items.find((item) => item.id === 4)?.state).toBe('done')
    await waitFor(() => {
      expect(listenerCount('transfer://progress/4')).toBe(0)
      expect(listenerCount('transfer://done/4')).toBe(0)
    })

    // 已处于 done 的行加入 store 时不订阅。
    act(() => {
      useTransferStore.setState((current) => ({
        items: [...current.items, viewItem({ id: 5, sessionId: 8, state: 'done' })],
      }))
    })
    expect(listenerCount('transfer://progress/5')).toBe(0)
    expect(listenerCount('transfer://done/5')).toBe(0)

    // 移除行 → 注销其监听。
    act(() => {
      useTransferStore.setState((current) => ({
        items: current.items.filter((item) => item.id !== 3),
      }))
    })
    await waitFor(() => {
      expect(listenerCount('transfer://progress/3')).toBe(0)
      expect(listenerCount('transfer://done/3')).toBe(0)
    })

    // 卸载 → 注销剩余监听。
    unmount()
    expect(listenerCount('transfer://progress/4')).toBe(0)
    expect(listenerCount('transfer://done/4')).toBe(0)
  })

  it('StrictMode 双挂载不重复监听（每事件仅一个存活监听）', async () => {
    useTransferStore.setState({
      items: [viewItem({ id: 6, sessionId: 8, state: 'running' })],
    })
    render(
      <StrictMode>
        <EventsHarness />
      </StrictMode>,
    )
    await waitFor(() => {
      expect(listenerCount('transfer://progress/6')).toBe(1)
      expect(listenerCount('transfer://done/6')).toBe(1)
    })
    // 清理后不残留首挂载的监听。
    expect(listenerCount('transfer://progress/6')).toBe(1)
    expect(listenerCount('transfer://done/6')).toBe(1)
  })
})

// —— 6. 断线行动作门控（评审 I2 / Task 13） ——

describe('断线行的动作门控', () => {
  it('paused 行断线后禁用并提示“打开主机后可恢复”；新 host 会话登记后启用', () => {
    useTransferStore.setState({
      items: [
        viewItem({ id: 5, sessionId: 7, state: 'running', bytesDone: 100, hostId: 'host-a' }),
      ],
      activeHostSessions: { 'host-a': [7] },
      retiredIds: [],
      busyIds: [],
    })
    act(() => useTransferStore.getState().onSessionClosed(7))
    expect(useTransferStore.getState().items[0]?.state).toBe('paused')

    render(<TransferQueue />)
    fireEvent.click(screen.getByTestId('transfer-queue-toggle'))
    const row = screen.getByTestId('transfer-row-5')
    const resumeButton = within(row).getByRole('button', { name: '恢复' }) as HTMLButtonElement
    expect(resumeButton.disabled).toBe(true)
    expect(resumeButton.getAttribute('title')).toBe('会话已断开：打开主机后可恢复')
    expect((within(row).getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    // 旧任务会话 7 已关闭；重连登记新 session 9 后，行可按新会话重绑。
    act(() => useTransferStore.getState().registerHostSession('host-a', 9))
    expect(useTransferStore.getState().isSessionActive(7)).toBe(false)
    expect(useTransferStore.getState().isSessionActive(9)).toBe(true)
    const refreshed = within(row).getByRole('button', { name: '恢复' }) as HTMLButtonElement
    expect(refreshed.disabled).toBe(false)
    expect(refreshed.getAttribute('title')).toBeNull()
  })

  it('failed 行无活跃会话禁用重试并提示；新 host 会话登记后启用', () => {
    useTransferStore.setState({
      items: [
        viewItem({ id: 6, sessionId: 7, state: 'failed', error: 'boom', hostId: 'host-a' }),
      ],
      activeHostSessions: {},
      retiredIds: [],
      busyIds: [],
    })
    render(<TransferQueue />)
    openHistoryView()
    const row = screen.getByTestId('transfer-row-6')
    const retryButton = within(row).getByRole('button', { name: '重试' }) as HTMLButtonElement
    expect(retryButton.disabled).toBe(true)
    expect(retryButton.getAttribute('title')).toBe('会话已断开：打开主机后可重试')
    expect((within(row).getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    act(() => useTransferStore.getState().registerHostSession('host-a', 9))
    const refreshed = within(row).getByRole('button', { name: '重试' }) as HTMLButtonElement
    expect(refreshed.disabled).toBe(false)
    expect(refreshed.getAttribute('title')).toBeNull()
  })

  it('重绑动作在途时取消按钮禁用并提示，落定后新行可取消', async () => {
    useTransferStore.setState({
      items: [
        viewItem({
          id: 4,
          sessionId: 7,
          hostId: 'host-a',
          state: 'failed',
          error: 'boom',
          bytesDone: 100,
          size: 1000,
          partPath: 'C:/tmp/f.bin.4.part',
          fingerprint: { size: 1000, mtime_secs: 1_700_000_000 },
        }),
      ],
      activeHostSessions: { 'host-a': [22] },
      retiredIds: [],
      busyIds: [],
    })
    let resolveAdd: ((results: TransferAddResult[]) => void) | undefined
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') {
        return new Promise<TransferAddResult[]>((resolve) => {
          resolveAdd = resolve
        })
      }
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })
    render(<TransferQueue />)
    openHistoryView()
    fireEvent.click(within(screen.getByTestId('transfer-row-4')).getByRole('button', { name: '重试' }))

    await waitFor(() => {
      const cancel = within(screen.getByTestId('transfer-row-4')).getByRole('button', {
        name: '取消',
      }) as HTMLButtonElement
      expect(cancel.disabled).toBe(true)
      expect(cancel.getAttribute('title')).toBe('操作进行中，完成后可取消')
    })

    resolveAdd?.([{ id: 41 }])
    // 重绑成功的行落位 queued：回到活动视图验证新行可取消。
    fireEvent.click(screen.getByTestId('transfer-view-tab-activity'))
    await waitFor(() => {
      expect(useTransferStore.getState().items[0]?.id).toBe(41)
      const cancel = within(screen.getByTestId('transfer-row-41')).getByRole('button', {
        name: '取消',
      }) as HTMLButtonElement
      expect(cancel.disabled).toBe(false)
      expect(cancel.getAttribute('title')).toBeNull()
    })
  })
})

// —— 7. 队列/面板接线：恢复冲突经 onConflict 队列 ——

describe('TransferQueue 恢复冲突接线', () => {
  function seedRestoreRow(): void {
    useTransferStore.setState({
      items: [
        viewItem({
          id: -1,
          hostId: 'host-a',
          state: 'restore-pending',
          direction: 'download',
          bytesDone: 100,
          size: 500,
        }),
      ],
      activeHostSessions: { 'host-a': [7] },
    })
  }

  it('传入 onRestoreConflict 时 restore 以该处理器调用', async () => {
    const handler: ConflictHandler = async () => 'overwrite'
    const restore = vi.fn(async () => 9)
    useTransferStore.setState({ restore })
    seedRestoreRow()
    render(<TransferQueue onRestoreConflict={handler} />)
    fireEvent.click(screen.getByTestId('transfer-queue-toggle'))

    fireEvent.click(within(screen.getByTestId('transfer-row--1')).getByRole('button', { name: '恢复' }))
    await waitFor(() => expect(restore).toHaveBeenCalledWith(-1, handler))
  })

  it('skip 结果提示“已跳过”，行保持 restore-pending', async () => {
    const handler: ConflictHandler = async () => 'skip'
    const restore = vi.fn(async () => 'skipped' as const)
    useTransferStore.setState({ restore })
    seedRestoreRow()
    render(<TransferQueue onRestoreConflict={handler} />)
    fireEvent.click(screen.getByTestId('transfer-queue-toggle'))

    fireEvent.click(within(screen.getByTestId('transfer-row--1')).getByRole('button', { name: '恢复' }))
    const notice = await screen.findByTestId('transfer-queue-error')
    expect(notice.textContent).toContain('已跳过恢复')
    expect(useTransferStore.getState().items[0]?.state).toBe('restore-pending')
  })
})

describe('SftpPanel 恢复冲突：复用 ConflictDialog 队列', () => {
  it('目标已存在 → 弹窗选择覆盖 → 恢复完成并关闭弹窗', async () => {
    const ws = useWorkspace.getState()
    const { tabId, paneId } = ws.openTab({
      title: 'web-01',
      hostPort: '10.0.0.8:22',
      authLabel: '口令',
      bookmarkId: BOOKMARK_ID,
      kind: { Ssh: { bookmark_id: BOOKMARK_ID } },
    })
    ws.setPaneSession(tabId, paneId, '22')
    useTransferStore.setState({
      items: [
        viewItem({
          id: -1,
          hostId: BOOKMARK_ID,
          state: 'restore-pending',
          direction: 'download',
          localPath: 'C:/tmp/x.bin',
          remotePath: '/home/user/x.bin',
          bytesDone: 512,
          size: 2048,
          partPath: 'C:/tmp/x.bin.3.part',
          fingerprint: RESTORE_FINGERPRINT,
        }),
      ],
      activeHostSessions: { [BOOKMARK_ID]: [22] },
    })
    let addCalls = 0
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') {
        addCalls += 1
        return Promise.resolve(
          addCalls === 1
            ? [{ conflict: true, rename_candidate: 'x (1).bin' }]
            : [{ id: 41 }],
        )
      }
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })
    render(<SftpPanel tabId={tabId} activePaneId={paneId} />)

    fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true })
    fireEvent.click(screen.getByTestId('transfer-queue-toggle'))
    fireEvent.click(within(screen.getByTestId('transfer-row--1')).getByRole('button', { name: '恢复' }))

    await screen.findByTestId('conflict-dialog')
    expect(screen.getByTestId('conflict-target').textContent).toBe('C:/tmp/x.bin')
    // ConflictDialog 的 ARM 窗口（400ms）结束后接受指针激活。
    await new Promise((resolve) => setTimeout(resolve, 450))
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }))

    await waitFor(() => expect(useTransferStore.getState().items[0]?.id).toBe(41))
    expect(addJobs()[1]).toMatchObject({
      conflict: 'overwrite',
      part_path: 'C:/tmp/x.bin.3.part',
      offset: 512,
    })
    await waitFor(() => expect(screen.queryByTestId('conflict-dialog')).toBeNull())
  })

  it('面板卸载后到达的恢复冲突按 skip 结算：行保持待恢复、恢复锁释放', async () => {
    const ws = useWorkspace.getState()
    const { tabId, paneId } = ws.openTab({
      title: 'web-01',
      hostPort: '10.0.0.8:22',
      authLabel: '口令',
      bookmarkId: BOOKMARK_ID,
      kind: { Ssh: { bookmark_id: BOOKMARK_ID } },
    })
    ws.setPaneSession(tabId, paneId, '22')
    useTransferStore.setState({
      items: [
        viewItem({
          id: -1,
          hostId: BOOKMARK_ID,
          state: 'restore-pending',
          direction: 'download',
          localPath: 'C:/tmp/x.bin',
          remotePath: '/home/user/x.bin',
          bytesDone: 512,
          size: 2048,
          partPath: 'C:/tmp/x.bin.3.part',
          fingerprint: RESTORE_FINGERPRINT,
        }),
      ],
      activeHostSessions: { [BOOKMARK_ID]: [22] },
    })
    let addCalls = 0
    let resolveFirst: ((value: TransferAddResult[]) => void) | undefined
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') {
        addCalls += 1
        if (addCalls === 1) {
          return new Promise<TransferAddResult[]>((resolve) => {
            resolveFirst = resolve
          })
        }
        // 第二次恢复探测仍返回冲突，验证 onConflict 立即结算。
        return Promise.resolve([{ conflict: true, rename_candidate: 'x (1).bin' }])
      }
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })
    const { unmount } = render(<SftpPanel tabId={tabId} activePaneId={paneId} />)

    fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true })
    fireEvent.click(screen.getByTestId('transfer-queue-toggle'))
    fireEvent.click(within(screen.getByTestId('transfer-row--1')).getByRole('button', { name: '恢复' }))
    await waitFor(() => expect(resolveFirst).toBeDefined())

    // 面板卸载（页签关闭等）后，延迟的冲突探测才返回。
    unmount()
    await act(async () => {
      resolveFirst?.([{ conflict: true, rename_candidate: 'x (1).bin' }])
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(useTransferStore.getState().items[0]?.state).toBe('restore-pending')
    // 恢复锁已释放：再次恢复会真正发起 transfer_add（handler 立即 skip）。
    expect(await useTransferStore.getState().restore(-1, async () => 'skip')).toBe('skipped')
    expect(addCalls).toBe(2)
  })
})

// —— 8. 跨会话重绑（Task 13）：failed 行重试 / paused 行恢复 ——

const REBIND_FINGERPRINT = { size: 2048, mtime_secs: 1_700_000_000 }

const REBIND_FIELDS = {
  direction: 'download' as const,
  localPath: 'C:/tmp/f.bin',
  remotePath: '/home/user/f.bin',
  bytesDone: 512,
  size: 2048,
  partPath: 'C:/tmp/f.bin.5.part',
  fingerprint: REBIND_FINGERPRINT,
}

function rebindItem(
  state: 'failed' | 'paused',
  patch: Partial<TransferItemView> = {},
): TransferItemView {
  return viewItem({
    id: 5,
    sessionId: 7,
    hostId: 'host-a',
    state,
    ...(state === 'failed' ? { error: 'session closed' } : {}),
    ...REBIND_FIELDS,
    ...patch,
  })
}

/** `transfer_add` 按调用顺序返回给定结果；多余调用视为测试错误（不掩盖
 * 额外入队）。`transfer_list` 固定返回 list。 */
function installAddSequence(
  results: TransferAddResult[],
  list: TransferItemDto[] = [],
): void {
  let calls = 0
  invokeMock.mockImplementation((command: string) => {
    if (command === 'transfer_add') {
      const result = results[calls]
      calls += 1
      if (result === undefined) {
        throw new Error(`unexpected extra transfer_add call #${calls}`)
      }
      return Promise.resolve([result])
    }
    if (command === 'transfer_list') return Promise.resolve(list)
    return Promise.resolve(undefined)
  })
}

function seedRebind(
  state: 'failed' | 'paused',
  sessions: Record<string, number[]>,
): void {
  useTransferStore.setState({
    items: [rebindItem(state)],
    activeHostSessions: sessions,
    pendingProgress: {},
    pendingDone: {},
    retiredIds: [],
    busyIds: [],
  })
}

function rebackJob(): TransferJob {
  return {
    session_id: 22,
    direction: 'download',
    local_path: 'C:/tmp/f.bin',
    remote_path: '/home/user/f.bin',
    part_path: 'C:/tmp/f.bin.5.part',
    offset: 512,
    source_fingerprint: REBIND_FINGERPRINT,
  }
}

describe.each([
  ['retry', 'failed', 'transfer_retry'],
  ['resume', 'paused', 'transfer_resume'],
] as const)(
  '%s：%s 行跨会话重绑',
  (action, state, sameSessionCommand) => {
    const run = (onConflict?: ConflictHandler): Promise<unknown> =>
      useTransferStore.getState()[action](5, onConflict)

    it('旧 session 关闭 + 新 host 会话活跃：以新 session/part/offset 重新入队并替换旧行', async () => {
      // 多个活跃会话时取最后登记的一个作为重绑目标。
      seedRebind(state, { 'host-a': [11, 22] })
      // 后端旧 failed 任务仍在 transfer_list（不会自行出队）：reconcile 必须
      // 跳过旧 id，不能把已替换的旧行重建为孤儿。
      installAddSequence(
        [{ id: 41 }],
        [
          {
            id: 5,
            session_id: 7,
            direction: 'download',
            local_path: 'C:/tmp/f.bin',
            remote_path: '/home/user/f.bin',
            size: 2048,
            bytes_done: 512,
            state: 'failed',
            part_path: 'C:/tmp/f.bin.5.part',
            error: 'session closed',
            fingerprint: REBIND_FINGERPRINT,
          },
          {
            id: 41,
            session_id: 22,
            direction: 'download',
            local_path: 'C:/tmp/f.bin',
            remote_path: '/home/user/f.bin',
            size: 2048,
            bytes_done: 512,
            state: 'queued',
            part_path: 'C:/tmp/f.bin.5.part',
            fingerprint: REBIND_FINGERPRINT,
          },
        ],
      )

      expect(await run()).toBe('queued')
      expect(addJobs()[0]).toEqual(rebackJob())
      const items = useTransferStore.getState().items
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        id: 41,
        sessionId: 22,
        hostId: 'host-a',
        state: 'queued',
        bytesDone: 512,
        partPath: 'C:/tmp/f.bin.5.part',
        fingerprint: REBIND_FINGERPRINT,
      })
      expect(readStorage()).toEqual([
        expect.objectContaining({
          id: 41,
          sessionId: 22,
          state: 'queued',
          fingerprint: REBIND_FINGERPRINT,
        }),
      ])
      expect(invokeMock).not.toHaveBeenCalledWith(sameSessionCommand, { id: 5 })
      expect(useTransferStore.getState().retiredIds).toContain(5)

      // 已退休旧 id 的迟到进度/终态：不重建行、不入 pending 缓冲。
      useTransferStore.getState().applyProgress(5, {
        bytes_done: 600,
        size: 2048,
        speed_bps: 100,
      })
      useTransferStore.getState().applyDone(5, { ok: false, error: 'late failure' })
      expect(useTransferStore.getState().items).toHaveLength(1)
      expect(useTransferStore.getState().pendingDone).toEqual({})
    })

    it('同 session 仍活跃：沿用后端命令，不重新入队', async () => {
      seedRebind(state, { 'host-a': [7] })

      expect(await run()).toBe('queued')
      expect(invokeMock).toHaveBeenCalledWith(sameSessionCommand, { id: 5 })
      expect(addJobs()).toHaveLength(0)
      const item = useTransferStore.getState().items[0]
      expect(item).toMatchObject({ id: 5, sessionId: 7, state: 'queued' })
      expect(item.error).toBeUndefined()
    })

    it('无活跃 host 会话：返回 session-closed，不发 IPC，行保持原状态', async () => {
      seedRebind(state, {})

      expect(await run()).toBe('session-closed')
      expect(invokeMock).not.toHaveBeenCalled()
      expect(useTransferStore.getState().items[0]).toMatchObject({
        id: 5,
        state,
        partPath: 'C:/tmp/f.bin.5.part',
      })
    })

    it('冲突 skip：不重入队，行保持原状态并保留 part/offset', async () => {
      seedRebind(state, { 'host-a': [22] })
      installAddSequence([{ conflict: true, rename_candidate: 'f (1).bin' }])
      const handler = vi.fn(async () => 'skip' as const)

      expect(await run(handler)).toBe('skipped')
      expect(addJobs()).toHaveLength(1)
      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({ session_id: 22 }),
        'f (1).bin',
      )
      expect(useTransferStore.getState().items[0]).toMatchObject({
        id: 5,
        state,
        partPath: 'C:/tmp/f.bin.5.part',
        bytesDone: 512,
      })
    })

    it('冲突且无处理器：不发第二次入队，保持原状态并返回 conflict-unhandled', async () => {
      seedRebind(state, { 'host-a': [22] })
      installAddSequence([{ conflict: true, rename_candidate: 'f (1).bin' }])

      expect(await run()).toBe('conflict-unhandled')
      expect(addJobs()).toHaveLength(1)
      expect(useTransferStore.getState().items[0]?.state).toBe(state)
    })

    it('冲突 overwrite：带策略重入队，续用旧 part/offset 并替换旧行', async () => {
      seedRebind(state, { 'host-a': [22] })
      installAddSequence([
        { conflict: true, rename_candidate: 'f (1).bin' },
        { id: 41 },
      ])
      const handler = vi.fn(async () => 'overwrite' as const)

      expect(await run(handler)).toBe('queued')
      expect(addJobs()[1]).toMatchObject({
        session_id: 22,
        conflict: 'overwrite',
        part_path: 'C:/tmp/f.bin.5.part',
        offset: 512,
      })
      expect(useTransferStore.getState().items[0]).toMatchObject({
        id: 41,
        sessionId: 22,
        state: 'queued',
        bytesDone: 512,
        partPath: 'C:/tmp/f.bin.5.part',
      })
    })

    it('冲突 rename：新目标全新入队（丢 part/offset），成功替换旧行', async () => {
      seedRebind(state, { 'host-a': [22] })
      installAddSequence([
        { conflict: true, rename_candidate: 'f (1).bin' },
        { id: 42, rename_candidate: 'f (1).bin' },
      ])
      const handler = vi.fn(async () => 'rename' as const)

      expect(await run(handler)).toBe('queued')
      expect(addJobs()[1]).toMatchObject({ session_id: 22, conflict: 'rename' })
      expect(addJobs()[1]).not.toHaveProperty('part_path')
      expect(addJobs()[1]).not.toHaveProperty('offset')
      const item = useTransferStore.getState().items[0]
      expect(item).toMatchObject({
        id: 42,
        sessionId: 22,
        state: 'queued',
        direction: 'download',
        localPath: 'C:/tmp/f (1).bin',
        remotePath: '/home/user/f.bin',
        bytesDone: 0,
      })
      expect(item.partPath).toBeUndefined()
    })

    it('并发双击只重新入队一次', async () => {
      seedRebind(state, { 'host-a': [22] })
      let addCalls = 0
      let resolveAdd: ((results: TransferAddResult[]) => void) | undefined
      invokeMock.mockImplementation((command: string) => {
        if (command === 'transfer_add') {
          addCalls += 1
          return new Promise<TransferAddResult[]>((resolve) => {
            resolveAdd = resolve
          })
        }
        if (command === 'transfer_list') return Promise.resolve([])
        return Promise.resolve(undefined)
      })

      const first = run()
      const second = run()
      expect(await second).toBe('in-flight')
      expect(resolveAdd).toBeDefined()
      resolveAdd?.([{ id: 41 }])
      expect(await first).toBe('queued')
      expect(addCalls).toBe(1)
      expect(useTransferStore.getState().items).toHaveLength(1)
      expect(useTransferStore.getState().items[0]?.id).toBe(41)
    })

    it('动作在途时 cancel 返回 in-flight：不取消旧任务；落定后可取消新行', async () => {
      seedRebind(state, { 'host-a': [22] })
      let resolveAdd: ((results: TransferAddResult[]) => void) | undefined
      let cancelCalls = 0
      invokeMock.mockImplementation((command: string) => {
        if (command === 'transfer_add') {
          return new Promise<TransferAddResult[]>((resolve) => {
            resolveAdd = resolve
          })
        }
        if (command === 'transfer_cancel') {
          cancelCalls += 1
          return Promise.resolve(undefined)
        }
        if (command === 'transfer_list') return Promise.resolve([])
        return Promise.resolve(undefined)
      })

      const pending = run()
      expect(useTransferStore.getState().busyIds).toContain(5)
      expect(await useTransferStore.getState().cancel(5)).toBe('in-flight')
      expect(cancelCalls).toBe(0)
      expect(useTransferStore.getState().items).toHaveLength(1)
      expect(useTransferStore.getState().items[0]?.id).toBe(5)

      resolveAdd?.([{ id: 41 }])
      expect(await pending).toBe('queued')
      expect(useTransferStore.getState().busyIds).not.toContain(5)
      expect(useTransferStore.getState().items).toHaveLength(1)
      expect(useTransferStore.getState().items[0]?.id).toBe(41)

      // 落定后取消作用于新行 id，旧后端任务不会再被取消。
      expect(await useTransferStore.getState().cancel(41)).toBe('canceled')
      expect(cancelCalls).toBe(1)
      expect(invokeMock).toHaveBeenCalledWith('transfer_cancel', { id: 41 })
      expect(useTransferStore.getState().items).toHaveLength(0)
    })

    it('add 成功后、落位前会话关闭：新行落 paused 并保留 part/offset', async () => {
      seedRebind(state, { 'host-a': [22] })
      let resolveAdd: ((results: TransferAddResult[]) => void) | undefined
      invokeMock.mockImplementation((command: string) => {
        if (command === 'transfer_add') {
          return new Promise<TransferAddResult[]>((resolve) => {
            resolveAdd = resolve
          })
        }
        if (command === 'transfer_list') return Promise.resolve([])
        return Promise.resolve(undefined)
      })

      const pending = run()
      useTransferStore.getState().onSessionClosed(22)
      resolveAdd?.([{ id: 41 }])
      expect(await pending).toBe('queued')
      const item = useTransferStore.getState().items[0]
      expect(item).toMatchObject({
        id: 41,
        sessionId: 22,
        state: 'paused',
        bytesDone: 512,
        partPath: 'C:/tmp/f.bin.5.part',
        fingerprint: REBIND_FINGERPRINT,
      })
      expect(item.error).toBeUndefined()
    })

    it('冲突确认期间会话关闭：不再二次入队，旧行保持原状态并返回 session-closed', async () => {
      seedRebind(state, { 'host-a': [22] })
      installAddSequence([{ conflict: true, rename_candidate: 'f (1).bin' }])
      const handler = vi.fn(async () => {
        useTransferStore.getState().onSessionClosed(22)
        return 'overwrite' as const
      })

      expect(await run(handler)).toBe('session-closed')
      expect(addJobs()).toHaveLength(1)
      expect(useTransferStore.getState().items[0]).toMatchObject({
        id: 5,
        state,
        partPath: 'C:/tmp/f.bin.5.part',
        bytesDone: 512,
      })
    })

    it('冲突二次 add 成功后、落位前会话关闭：新行落 paused', async () => {
      seedRebind(state, { 'host-a': [22] })
      let addCalls = 0
      let resolveSecond: ((results: TransferAddResult[]) => void) | undefined
      invokeMock.mockImplementation((command: string) => {
        if (command === 'transfer_add') {
          addCalls += 1
          if (addCalls === 1) {
            return Promise.resolve<TransferAddResult[]>([
              { conflict: true, rename_candidate: 'f (1).bin' },
            ])
          }
          return new Promise<TransferAddResult[]>((resolve) => {
            resolveSecond = resolve
          })
        }
        if (command === 'transfer_list') return Promise.resolve([])
        return Promise.resolve(undefined)
      })
      const handler = vi.fn(async () => 'overwrite' as const)

      const pending = run(handler)
      await waitFor(() => expect(resolveSecond).toBeDefined())
      useTransferStore.getState().onSessionClosed(22)
      resolveSecond?.([{ id: 41 }])
      expect(await pending).toBe('queued')
      expect(useTransferStore.getState().items[0]).toMatchObject({
        id: 41,
        sessionId: 22,
        state: 'paused',
        bytesDone: 512,
        partPath: 'C:/tmp/f.bin.5.part',
      })
    })

    it('落位 paused 后后续 reconcile 返回 queued DTO：行保持 paused', async () => {
      seedRebind(state, { 'host-a': [22] })
      let dtoState: 'queued' | 'running' | null = null
      let resolveAdd: ((results: TransferAddResult[]) => void) | undefined
      invokeMock.mockImplementation((command: string) => {
        if (command === 'transfer_add') {
          return new Promise<TransferAddResult[]>((resolve) => {
            resolveAdd = resolve
          })
        }
        if (command === 'transfer_list') {
          if (dtoState === null) return Promise.resolve([])
          return Promise.resolve([
            {
              id: 41,
              session_id: 22,
              direction: 'download',
              local_path: 'C:/tmp/f.bin',
              remote_path: '/home/user/f.bin',
              size: 2048,
              bytes_done: 512,
              state: dtoState,
              part_path: 'C:/tmp/f.bin.5.part',
              fingerprint: REBIND_FINGERPRINT,
            },
          ])
        }
        return Promise.resolve(undefined)
      })

      const pending = run()
      useTransferStore.getState().onSessionClosed(22)
      resolveAdd?.([{ id: 41 }])
      expect(await pending).toBe('queued')
      expect(useTransferStore.getState().items[0]?.state).toBe('paused')

      // 后端排队任务在会话关闭后仍可能报 Queued/Running：后续抽屉 reconcile
      // 不得把本地 paused 复活。
      dtoState = 'queued'
      await useTransferStore.getState().reconcile()
      expect(useTransferStore.getState().items[0]?.state).toBe('paused')
      dtoState = 'running'
      await useTransferStore.getState().reconcile()
      expect(useTransferStore.getState().items[0]?.state).toBe('paused')
    })

    it('缺少指纹：不复用 part/offset，从头入队并返回 restarted', async () => {
      useTransferStore.setState({
        items: [rebindItem(state, { fingerprint: undefined })],
        activeHostSessions: { 'host-a': [22] },
        pendingProgress: {},
        pendingDone: {},
        retiredIds: [],
        busyIds: [],
      })
      installAddSequence([{ id: 41 }])

      expect(await run()).toBe('restarted')
      expect(addJobs()[0]).toEqual({
        session_id: 22,
        direction: 'download',
        local_path: 'C:/tmp/f.bin',
        remote_path: '/home/user/f.bin',
      })
      expect(addJobs()[0]).not.toHaveProperty('part_path')
      expect(addJobs()[0]).not.toHaveProperty('offset')
      expect(addJobs()[0]).not.toHaveProperty('source_fingerprint')
      expect(useTransferStore.getState().items[0]).toMatchObject({
        id: 41,
        sessionId: 22,
        state: 'queued',
        bytesDone: 0,
      })
      expect(useTransferStore.getState().items[0]?.partPath).toBeUndefined()
    })

    it('重绑入队被拒后可再次重试成功（错误可恢复）', async () => {
      seedRebind(state, { 'host-a': [22] })
      let addCalls = 0
      invokeMock.mockImplementation((command: string) => {
        if (command === 'transfer_add') {
          addCalls += 1
          if (addCalls === 1) return Promise.reject(new Error('add failed'))
          return Promise.resolve<TransferAddResult[]>([{ id: 41 }])
        }
        if (command === 'transfer_list') return Promise.resolve([])
        return Promise.resolve(undefined)
      })

      await expect(run()).rejects.toThrow('add failed')
      expect(useTransferStore.getState().items[0]).toMatchObject({
        id: 5,
        state,
        partPath: 'C:/tmp/f.bin.5.part',
      })
      expect(useTransferStore.getState().busyIds).not.toContain(5)

      expect(await run()).toBe('queued')
      expect(useTransferStore.getState().items).toHaveLength(1)
      expect(useTransferStore.getState().items[0]?.id).toBe(41)
    })
  },
)

describe('重绑目标路径（上传 rename）', () => {
  it('上传方向 rename：候选名换远端目标，本地源路径不变', async () => {
    useTransferStore.setState({
      items: [
        rebindItem('failed', {
          direction: 'upload',
          localPath: 'C:/tmp/f.bin',
          remotePath: '/home/user/f.bin',
        }),
      ],
      activeHostSessions: { 'host-a': [22] },
      pendingProgress: {},
      pendingDone: {},
      retiredIds: [],
      busyIds: [],
    })
    installAddSequence([
      { conflict: true, rename_candidate: 'f (1).bin' },
      { id: 42, rename_candidate: 'f (1).bin' },
    ])
    const handler = vi.fn(async () => 'rename' as const)

    expect(await useTransferStore.getState().retry(5, handler)).toBe('queued')
    expect(addJobs()[1]).toMatchObject({
      session_id: 22,
      direction: 'upload',
      conflict: 'rename',
      source_fingerprint: REBIND_FINGERPRINT,
    })
    expect(addJobs()[1]).not.toHaveProperty('part_path')
    expect(addJobs()[1]).not.toHaveProperty('offset')
    const item = useTransferStore.getState().items[0]
    expect(item).toMatchObject({
      id: 42,
      direction: 'upload',
      localPath: 'C:/tmp/f.bin',
      remotePath: '/home/user/f (1).bin',
      bytesDone: 0,
      state: 'queued',
    })
    expect(item.partPath).toBeUndefined()
  })
})
