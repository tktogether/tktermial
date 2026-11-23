//! S4 指纹提示生命周期（App 级）：提示队列逐条显示、关闭页签/分屏撤销其
//! 全部提示并答复拒绝、确认超时落 prompt_timeout 文案与重试、复选框按
//! prompt token 复位（同内容连续提示不复用同意）。
//!
//! App 级渲染以 invoke/listen 桩取代 IPC；xterm 以类桩隔离（jsdom 无 canvas）。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import App from '../../../App'
import type { Bookmark, CredentialSummary } from '../../connections/store'
import { useWorkspace } from '../../../stores/workspace'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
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

type TestEvent = { event: string; id: number; payload: unknown }
const listeners = new Map<string, (event: TestEvent) => void>()

function emitEvent(name: string, payload: unknown): void {
  const handler = listeners.get(name)
  if (handler === undefined) throw new Error(`no listener for ${name}`)
  handler({ event: name, id: 0, payload })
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

interface BackendState {
  bookmarks: Bookmark[]
  credentials: CredentialSummary[]
  /** 每次 session_open 一个等待句柄（按调用顺序）。 */
  sessionOpens: Deferred<number>[]
}

function bookmark(overrides: Partial<Bookmark> = {}): Bookmark {
  return {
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
    ...overrides,
  }
}

function credential(): CredentialSummary {
  return { id: 'c1', name: '主机凭证', kind: 'password' }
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
      case 'shell_probe':
        return Promise.resolve('pwsh')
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

/** 当前注册的 hostkey 事件名（按注册顺序，openSession 以随机 token 命名）。 */
async function waitForHostkeyEvents(count: number): Promise<string[]> {
  let names: string[] = []
  await waitFor(() => {
    names = [...listeners.keys()].filter((event) => event.startsWith('session://hostkey/'))
    expect(names.length).toBeGreaterThanOrEqual(count)
  })
  return names
}

function tokenOf(eventName: string): string {
  return eventName.slice('session://hostkey/'.length)
}

/** 变更确认载荷（stored 非空 → changed 门控）。 */
function changedPayload(presented: string, stored: string, host = '10.0.0.8'): unknown {
  return {
    host,
    port: 22,
    fingerprint: presented,
    needs_confirm: true,
    kind: 'changed',
    stored_fingerprint: stored,
  }
}

/** 首连确认载荷（无已记录指纹，无复选框门控）。 */
function firstPayload(presented: string, host = '10.0.0.8'): unknown {
  return {
    host,
    port: 22,
    fingerprint: presented,
    needs_confirm: true,
    kind: 'first',
  }
}

/** 指纹答复调用（过滤其它 invoke 记录）。 */
function hostkeyRespondCalls(): unknown[][] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'session_hostkey_respond')
    .map(([, args]) => args as unknown[])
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
  useWorkspace.setState({ tabs: [], activeTabId: null })
  listeners.clear()
  window.localStorage.clear()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockImplementation(async (event: string, handler: (event: TestEvent) => void) => {
    listeners.set(event, handler)
    return () => {
      listeners.delete(event)
    }
  })
})

afterEach(() => {
  cleanup()
})

afterAll(() => {
  vi.restoreAllMocks()
})

/** 连接同一书签 N 次：首个连接点台账行"连接"；页签出现后台账被终端取代，
 * 后续连接走目录书签双击（与台账连接同一 connectBookmark 流）。 */
async function connect(state: BackendState, times = 1): Promise<void> {
  for (let i = 1; i <= times; i += 1) {
    if (useWorkspace.getState().tabs.length === 0) {
      const row = await screen.findByTestId('ledger-b1')
      fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    } else {
      const tree = await screen.findByTestId('bookmark-b1')
      fireEvent.doubleClick(tree)
    }
    await waitFor(() => expect(state.sessionOpens.length).toBe(i))
  }
}

describe('S4 提示队列', () => {
  it('两条并发提示逐条显示；解决当前条后才显示下一条', async () => {
    const state: BackendState = { bookmarks: [bookmark()], credentials: [credential()], sessionOpens: [] }
    installBackend(state)
    render(<App />)
    await connect(state, 2)
    const events = await waitForHostkeyEvents(2)

    act(() => emitEvent(events[0], changedPayload('SHA256:PresentedA', 'SHA256:StoredA')))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('SHA256:PresentedA')

    // 第二条提示到达：排队等待，不覆盖当前条。
    act(() => emitEvent(events[1], changedPayload('SHA256:PresentedB', 'SHA256:StoredB')))
    expect(screen.queryByText('SHA256:PresentedB')).toBeNull()
    expect(screen.getByText('SHA256:PresentedA')).toBeTruthy()

    // 解决第一条（变更模式需勾选）→ 显示第二条。
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '更新记录并连接' }))
    await waitFor(() => expect(screen.getByText('SHA256:PresentedB')).toBeTruthy())
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
      token: tokenOf(events[0]),
      accept: true,
    })

    // 第二条为新的 prompt token：复选框归零、更新按钮重新禁用。
    expect(screen.getByRole('checkbox')).toHaveProperty('checked', false)
    expect(screen.getByRole('button', { name: '更新记录并连接' })).toHaveProperty('disabled', true)

    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '更新记录并连接' }))
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
      token: tokenOf(events[1]),
      accept: true,
    })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

    act(() => {
      state.sessionOpens[0].resolve(1)
      state.sessionOpens[1].resolve(2)
    })
    await waitFor(() => {
      const tabs = useWorkspace.getState().tabs
      expect(tabs).toHaveLength(2)
      expect(tabs.every((tab) => tab.panes[0].status === 'established')).toBe(true)
    })
  })

  it('同内容连续提示按 token 复位复选框（不复用同意）', async () => {
    const state: BackendState = { bookmarks: [bookmark()], credentials: [credential()], sessionOpens: [] }
    installBackend(state)
    render(<App />)
    await connect(state, 2)
    const events = await waitForHostkeyEvents(2)

    // 两条提示的主机/端口/新旧指纹完全相同（仅 token 不同）。
    act(() => emitEvent(events[0], changedPayload('SHA256:SamePresented', 'SHA256:SameStored')))
    await screen.findByRole('alertdialog')
    fireEvent.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('button', { name: '更新记录并连接' })).toHaveProperty('disabled', false)
    fireEvent.click(screen.getByRole('button', { name: '更新记录并连接' }))

    act(() => emitEvent(events[1], changedPayload('SHA256:SamePresented', 'SHA256:SameStored')))
    // 同内容的新提示：弹窗保持打开，但勾选状态必须按 token 复位。
    await waitFor(() => expect(screen.getByText('SHA256:SamePresented')).toBeTruthy())
    expect(screen.getByRole('checkbox')).toHaveProperty('checked', false)
    expect(screen.getByRole('button', { name: '更新记录并连接' })).toHaveProperty('disabled', true)

    fireEvent.click(screen.getByRole('button', { name: '取消并断开' }))
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
      token: tokenOf(events[1]),
      accept: false,
    })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('关闭显示中提示所属页签：答复拒绝并推进到下一条提示', async () => {
    const state: BackendState = { bookmarks: [bookmark()], credentials: [credential()], sessionOpens: [] }
    installBackend(state)
    render(<App />)
    await connect(state, 2)
    const events = await waitForHostkeyEvents(2)
    act(() => emitEvent(events[0], changedPayload('SHA256:PresentedA', 'SHA256:StoredA', '10.0.0.8')))
    act(() => emitEvent(events[1], changedPayload('SHA256:PresentedB', 'SHA256:StoredB', '10.0.0.9')))
    await screen.findByRole('alertdialog')

    const tabs = useWorkspace.getState().tabs
    fireEvent.click(
      within(screen.getByTestId(`tab-${tabs[0].id}`)).getByRole('button', { name: '关闭会话' }),
    )
    // 当前条所属页签关闭 → 当前条答复拒绝，队列推进显示下一条。
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
        token: tokenOf(events[0]),
        accept: false,
      })
    })
    await waitFor(() => expect(screen.getByText('SHA256:PresentedB')).toBeTruthy())
    expect(screen.queryByText('SHA256:PresentedA')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '取消并断开' }))
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
      token: tokenOf(events[1]),
      accept: false,
    })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    act(() => state.sessionOpens[0].reject('ssh error: ssh host key rejected'))
  })

  it('关闭页签撤销该页签全部提示并逐条答复拒绝（当前条保留）', async () => {
    const state: BackendState = { bookmarks: [bookmark()], credentials: [credential()], sessionOpens: [] }
    installBackend(state)
    render(<App />)
    await connect(state, 2)
    const events = await waitForHostkeyEvents(2)
    act(() => emitEvent(events[0], changedPayload('SHA256:PresentedA', 'SHA256:StoredA', '10.0.0.8')))
    act(() => emitEvent(events[1], changedPayload('SHA256:PresentedB', 'SHA256:StoredB', '10.0.0.9')))
    await screen.findByRole('alertdialog')

    // 关闭第二条提示所属页签（队列中的提示必须先答复拒绝再移除）。
    const tabs = useWorkspace.getState().tabs
    expect(tabs).toHaveLength(2)
    fireEvent.click(
      within(screen.getByTestId(`tab-${tabs[1].id}`)).getByRole('button', { name: '关闭会话' }),
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
        token: tokenOf(events[1]),
        accept: false,
      })
    })
    expect(useWorkspace.getState().tabs).toHaveLength(1)
    // 当前条（第一条）不受影响。
    expect(screen.getByText('SHA256:PresentedA')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '取消并断开' }))
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
      token: tokenOf(events[0]),
      accept: false,
    })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    act(() => state.sessionOpens[0].reject('ssh error: ssh host key rejected'))
  })

  it('关闭分屏 pane 撤销其提示并答复拒绝，另一 pane 的提示继续显示', async () => {
    const state: BackendState = { bookmarks: [bookmark()], credentials: [credential()], sessionOpens: [] }
    installBackend(state)
    render(<App />)
    await connect(state, 1)
    // Ctrl+\ 纵向二分：新 pane 独立 session_open（第二个 hostkey 通道）。
    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    await waitFor(() => expect(state.sessionOpens.length).toBe(2))
    const events = await waitForHostkeyEvents(2)

    act(() => emitEvent(events[0], changedPayload('SHA256:PresentedA', 'SHA256:StoredA')))
    act(() => emitEvent(events[1], changedPayload('SHA256:PresentedB', 'SHA256:StoredB')))
    await screen.findByRole('alertdialog')

    const tab = useWorkspace.getState().tabs[0]
    expect(tab.panes).toHaveLength(2)
    const secondPaneId = tab.panes[1].id
    fireEvent.click(
      within(screen.getByTestId(`pane-minibar-${secondPaneId}`)).getByRole('button', {
        name: '关闭分屏',
      }),
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
        token: tokenOf(events[1]),
        accept: false,
      })
    })
    expect(useWorkspace.getState().tabs[0].panes).toHaveLength(1)
    expect(screen.getByText('SHA256:PresentedA')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '取消并断开' }))
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
      token: tokenOf(events[0]),
      accept: false,
    })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    act(() => state.sessionOpens[0].reject('ssh error: ssh host key rejected'))
  })
})

describe('S4 评审 E-1：队列推进与输入手势绑定', () => {
  it('两个首连提示排队：快速双击接受只答复当前条，下一条仍显示', async () => {
    const state: BackendState = { bookmarks: [bookmark()], credentials: [credential()], sessionOpens: [] }
    installBackend(state)
    render(<App />)
    await connect(state, 2)
    const events = await waitForHostkeyEvents(2)
    act(() => emitEvent(events[0], firstPayload('SHA256:FirstA', '10.0.0.8')))
    act(() => emitEvent(events[1], firstPayload('SHA256:FirstB', '10.0.0.9')))
    await screen.findByRole('alertdialog')
    expect(screen.getByText('SHA256:FirstA')).toBeTruthy()

    const trust = screen.getByRole('button', { name: '信任并连接' })
    // 真实双击：首击（detail=1）接受 A，第二击（detail=2）落在已推进的 B 上。
    fireEvent.mouseDown(trust)
    fireEvent.click(trust, { detail: 1 })
    fireEvent.click(screen.getByRole('button', { name: '信任并连接' }), { detail: 2 })

    expect(hostkeyRespondCalls()).toEqual([{ token: tokenOf(events[0]), accept: true }])
    // 第二条仍显示，未被同一次双击接受（不得为另一主机写入 known_hosts）。
    expect(screen.getByText('SHA256:FirstB')).toBeTruthy()

    fireEvent.mouseDown(screen.getByRole('button', { name: '取消' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }), { detail: 1 })
    expect(hostkeyRespondCalls()).toEqual([
      { token: tokenOf(events[0]), accept: true },
      { token: tokenOf(events[1]), accept: false },
    ])
  })

  it('Esc 自动重复不得连续拒绝多条提示', async () => {
    const state: BackendState = { bookmarks: [bookmark()], credentials: [credential()], sessionOpens: [] }
    installBackend(state)
    render(<App />)
    await connect(state, 2)
    const events = await waitForHostkeyEvents(2)
    act(() => emitEvent(events[0], firstPayload('SHA256:FirstA', '10.0.0.8')))
    act(() => emitEvent(events[1], firstPayload('SHA256:FirstB', '10.0.0.9')))
    await screen.findByRole('alertdialog')

    fireEvent.keyDown(window, { key: 'Escape', repeat: true })
    expect(hostkeyRespondCalls()).toEqual([])
    expect(screen.getByText('SHA256:FirstA')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(hostkeyRespondCalls()).toEqual([{ token: tokenOf(events[0]), accept: false }])
    await waitFor(() => expect(screen.getByText('SHA256:FirstB')).toBeTruthy())
    expect(hostkeyRespondCalls()).toHaveLength(1)
  })

  it('按住 Enter 的自动重复只拒绝当前条，不答复下一条（无第二条 hostkey_decision）', async () => {
    const state: BackendState = { bookmarks: [bookmark()], credentials: [credential()], sessionOpens: [] }
    installBackend(state)
    render(<App />)
    await connect(state, 2)
    const events = await waitForHostkeyEvents(2)
    act(() => emitEvent(events[0], firstPayload('SHA256:RepeatA', '10.0.0.8')))
    act(() => emitEvent(events[1], firstPayload('SHA256:RepeatB', '10.0.0.9')))
    await screen.findByRole('alertdialog')

    // 初始焦点在[取消]。Enter 首击：keydown 后浏览器默认动作派发 click
    // （detail=0，键盘激活）；只拒绝队首 A。
    const cancelA = screen.getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancelA)
    fireEvent.keyDown(cancelA, { key: 'Enter' })
    fireEvent.click(cancelA)
    expect(hostkeyRespondCalls()).toEqual([{ token: tokenOf(events[0]), accept: false }])
    await waitFor(() => expect(screen.getByText('SHA256:RepeatB')).toBeTruthy())

    // 按住不放：浏览器连续派发 repeat keydown，焦点/按钮已被新提示复用。
    // 对话框必须阻断默认动作；万一仍有 click 漏过，按键手势归属守卫也应
    // 将其判为旧提示的残余手势，不得答复 B。
    const cancelB = screen.getByRole('button', { name: '取消' })
    for (let i = 0; i < 3; i += 1) {
      expect(fireEvent.keyDown(cancelB, { key: 'Enter', repeat: true })).toBe(false)
      fireEvent.click(cancelB)
    }
    expect(hostkeyRespondCalls()).toHaveLength(1)
    expect(screen.getByText('SHA256:RepeatB')).toBeTruthy()
    expect(document.activeElement).toBe(cancelB)

    // 松开 Enter 结束本次手势；下一次显式激活可正常拒绝 B。
    fireEvent.keyUp(cancelB, { key: 'Enter' })
    fireEvent.mouseDown(cancelB)
    fireEvent.click(cancelB)
    expect(hostkeyRespondCalls()).toEqual([
      { token: tokenOf(events[0]), accept: false },
      { token: tokenOf(events[1]), accept: false },
    ])
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    act(() => {
      state.sessionOpens[0].reject('ssh error: ssh host key rejected')
      state.sessionOpens[1].reject('ssh error: ssh host key rejected')
    })
  })

  it('旧提示按下、超时推进后在新提示上松开不得答复新提示', async () => {
    const state: BackendState = { bookmarks: [bookmark()], credentials: [credential()], sessionOpens: [] }
    installBackend(state)
    render(<App />)
    await connect(state, 2)
    const events = await waitForHostkeyEvents(2)
    act(() => emitEvent(events[0], firstPayload('SHA256:FirstA', '10.0.0.8')))
    act(() => emitEvent(events[1], firstPayload('SHA256:FirstB', '10.0.0.9')))
    await screen.findByRole('alertdialog')

    // 在 A 的[信任并连接]上按下鼠标，按住期间 A 的确认期限到达。
    fireEvent.mouseDown(screen.getByRole('button', { name: '信任并连接' }))
    act(() => state.sessionOpens[0].reject('ssh error: ssh host key prompt timed out'))
    await waitFor(() => expect(screen.getByText('SHA256:FirstB')).toBeTruthy())

    // 抬起（无新提示上的 mousedown）：不得落到 B。
    fireEvent.click(screen.getByRole('button', { name: '信任并连接' }), { detail: 1 })
    expect(hostkeyRespondCalls()).toEqual([])
    expect(screen.getByText('SHA256:FirstB')).toBeTruthy()

    // 在 B 上重新按下并单击：正常接受。
    const trustB = screen.getByRole('button', { name: '信任并连接' })
    fireEvent.mouseDown(trustB)
    fireEvent.click(trustB, { detail: 1 })
    expect(hostkeyRespondCalls()).toEqual([{ token: tokenOf(events[1]), accept: true }])
  })
})

describe('S4 确认期限（超时）', () => {
  it('确认超时：提示撤销、failed 备注为 prompt_timeout 文案且动作位为重试', async () => {
    const state: BackendState = { bookmarks: [bookmark()], credentials: [credential()], sessionOpens: [] }
    installBackend(state)
    render(<App />)
    await connect(state, 1)
    const events = await waitForHostkeyEvents(1)
    act(() => emitEvent(events[0], changedPayload('SHA256:PresentedNew', 'SHA256:StoredOld')))
    await screen.findByRole('alertdialog')

    // 后端独立确认期限到达（5 分钟）→ session_open 以 prompt timeout 拒绝。
    act(() => state.sessionOpens[0].reject('ssh error: ssh host key prompt timed out'))
    await waitFor(() => {
      expect(useWorkspace.getState().tabs[0].panes[0].status).toBe('failed')
    })
    const failedPane = useWorkspace.getState().tabs[0].panes[0]
    expect(failedPane.failure).toMatchObject({
      code: 'hostkey_prompt_timeout',
      detail: 'ssh error: ssh host key prompt timed out',
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByRole('button', { name: '重试↵' })).toBeTruthy()
    // 与用户拒绝区分：不得落首连拒绝/变更未信任码。
    expect(failedPane.failure?.code).not.toBe('hostkey_first_rejected')
    expect(failedPane.failure?.code).not.toBe('hostkey_changed_rejected')
  })
})
