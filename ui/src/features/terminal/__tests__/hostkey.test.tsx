//! S3 指纹变更确认（App 级）：事件消费、双指纹弹窗、复选框 gate、
//! 答复 accept/reject、失败备注落位，以及"交互 open 必带确认通道"的重连回归
//! （无 reporter 的旧路径不得静默写入 known_hosts——后端拒绝 auto，
//! 本测试断言重连期间已注册 hostkey 监听并以 accept=false 答复取消）。
//!
//! App 级渲染以 invoke/listen 桩取代 IPC；xterm 以类桩隔离（jsdom 无 canvas）。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import App from '../../../App'
import type { Bookmark, CredentialSummary } from '../../connections/store'
import { useWorkspace, type Pane, type Tab } from '../../../stores/workspace'
import { failureForCode } from '../session'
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
  /** 当前 / 最近一次 session_open 的等待句柄（测试决定何时成功/拒绝）。 */
  sessionOpen: Deferred<number> | null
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
        state.sessionOpen = pending
        return pending.promise
      }
      default:
        return Promise.resolve(undefined)
    }
  })
}

/** 预置一个已断线的活动页签（TerminalView 挂载，横幅提供"重连"）。 */
function presetDisconnectedPane(bookmarkId: string, sessionId = '7'): void {
  const pane: Pane = {
    id: 'p1',
    sessionId,
    bookmarkId,
    kind: { Ssh: { bookmark_id: bookmarkId } },
    title: 'web-01',
    hostPort: '10.0.0.8:22',
    authLabel: '口令',
    status: 'disconnected',
    failure: failureForCode('remote_channel_closed', 'remote channel closed'),
    startedAt: null,
    fingerprint: null,
    progress: [],
  }
  const tab: Tab = {
    id: 't1',
    panes: [pane],
    activePaneId: 'p1',
    splitDir: null,
    splitRatio: 0.5,
  }
  useWorkspace.setState({ tabs: [tab], activeTabId: 't1' })
}

/** 当前注册的 hostkey 事件名（openSession 以随机 token 命名）。 */
async function waitForHostkeyEvent(): Promise<string> {
  let name: string | undefined
  await waitFor(() => {
    name = [...listeners.keys()].find((event) => event.startsWith('session://hostkey/'))
    expect(name).toBeDefined()
  })
  return name as string
}

function pane(): Pane {
  return useWorkspace.getState().tabs[0].panes[0]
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

afterAll(() => {
  vi.restoreAllMocks()
})

describe('S3 指纹变更确认（App 事件消费）', () => {
  it('changed 事件 → 双指纹弹窗；未勾选禁用更新；勾选后答复 accept=true 并继续', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpen: null,
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    const hostkeyEvent = await waitForHostkeyEvent()
    // 确认前图签/ pane 不得提前显示服务器出示值。
    expect(pane().fingerprint).toBeNull()

    act(() =>
      emitEvent(hostkeyEvent, {
        host: '10.0.0.8',
        port: 22,
        fingerprint: 'SHA256:PresentedNew',
        needs_confirm: true,
        kind: 'changed',
        stored_fingerprint: 'SHA256:StoredOld',
      }),
    )

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.getAttribute('aria-label')).toBe('主机指纹已变更')
    expect(screen.getByText('SHA256:StoredOld')).toBeTruthy()
    expect(screen.getByText('SHA256:PresentedNew')).toBeTruthy()
    expect(dialog.textContent).toContain('中间人攻击')

    const update = screen.getByRole('button', { name: '更新记录并连接' })
    expect(update).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('checkbox'))
    expect(update).toHaveProperty('disabled', false)
    fireEvent.click(update)

    const token = hostkeyEvent.slice('session://hostkey/'.length)
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', { token, accept: true })

    act(() => state.sessionOpen?.resolve(7))
    await waitFor(() => {
      expect(pane().status).toBe('established')
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('取消并连接：答复 accept=false；session_open 拒绝后 pane 落本地化备注并保留重试', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpen: null,
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    const hostkeyEvent = await waitForHostkeyEvent()
    act(() =>
      emitEvent(hostkeyEvent, {
        host: '10.0.0.8',
        port: 22,
        fingerprint: 'SHA256:PresentedNew',
        needs_confirm: true,
        kind: 'changed',
        stored_fingerprint: 'SHA256:StoredOld',
      }),
    )
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消并断开' }))

    const token = hostkeyEvent.slice('session://hostkey/'.length)
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', { token, accept: false })

    act(() => state.sessionOpen?.reject('ssh error: ssh host key rejected'))
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(pane().failure).toMatchObject({
      code: 'hostkey_changed_rejected',
      detail: 'ssh error: ssh host key rejected',
    })
    // 动作位保留重试（失败 pane 的图签按钮文案）。
    expect(screen.getByRole('button', { name: '重试↵' })).toBeTruthy()
  })

  it('Esc 等同取消并断开（accept=false）', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpen: null,
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    const hostkeyEvent = await waitForHostkeyEvent()
    act(() =>
      emitEvent(hostkeyEvent, {
        host: '10.0.0.8',
        port: 22,
        fingerprint: 'SHA256:PresentedNew',
        needs_confirm: true,
        kind: 'changed',
        stored_fingerprint: 'SHA256:StoredOld',
      }),
    )
    await screen.findByRole('alertdialog')
    fireEvent.keyDown(window, { key: 'Escape' })
    const token = hostkeyEvent.slice('session://hostkey/'.length)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
        token,
        accept: false,
      })
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('CAS 冲突：确认更新后 session_open 以 record conflict 拒绝 → 专属重试备注', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpen: null,
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    const hostkeyEvent = await waitForHostkeyEvent()
    act(() =>
      emitEvent(hostkeyEvent, {
        host: '10.0.0.8',
        port: 22,
        fingerprint: 'SHA256:PresentedNew',
        needs_confirm: true,
        kind: 'changed',
        stored_fingerprint: 'SHA256:StoredOld',
      }),
    )
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '更新记录并连接' }))
    act(() => state.sessionOpen?.reject('ssh error: ssh host key record conflict'))
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(pane().failure).toMatchObject({
      code: 'hostkey_record_conflict',
      detail: 'ssh error: ssh host key record conflict',
    })
    expect(screen.getByRole('button', { name: '重试↵' })).toBeTruthy()
  })

  it('首连记录写入失败：accept 后 session_open 以 write failed 拒绝 → 中止备注', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpen: null,
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    const hostkeyEvent = await waitForHostkeyEvent()
    act(() =>
      emitEvent(hostkeyEvent, {
        host: '10.0.0.8',
        port: 22,
        fingerprint: 'SHA256:PresentedFirst',
        needs_confirm: true,
        kind: 'first',
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: '信任并连接' }))
    act(() =>
      state.sessionOpen?.reject('ssh error: ssh host key write failed: io error: access denied'),
    )
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(pane().failure).toMatchObject({
      code: 'hostkey_write_failed',
      detail: 'ssh error: ssh host key write failed: io error: access denied',
    })
  })

  it('确认框未答复时连接失败/超时：提示自动撤销，不留无法答复的悬挂弹窗', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpen: null,
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    const hostkeyEvent = await waitForHostkeyEvent()
    act(() =>
      emitEvent(hostkeyEvent, {
        host: '10.0.0.8',
        port: 22,
        fingerprint: 'SHA256:PresentedNew',
        needs_confirm: true,
        kind: 'changed',
        stored_fingerprint: 'SHA256:StoredOld',
      }),
    )
    await screen.findByRole('alertdialog')
    // 未答复状态下连接因超时/断开结束：提示必须撤销（S4 的超时策略接管后
    // 仍应保持这一终止语义）。
    act(() => state.sessionOpen?.reject('ssh error: connection timeout (30s)'))
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('E1：载荷缺 kind 但携带 stored_fingerprint → 仍按变更门控（复选框/禁用更新）', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpen: null,
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    const hostkeyEvent = await waitForHostkeyEvent()
    // 旧版/不完整载荷：无 kind，但有已记录指纹（实际是变更请求）。
    act(() =>
      emitEvent(hostkeyEvent, {
        host: '10.0.0.8',
        port: 22,
        fingerprint: 'SHA256:PresentedNew',
        needs_confirm: true,
        stored_fingerprint: 'SHA256:StoredOld',
      }),
    )

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.getAttribute('aria-label')).toBe('主机指纹已变更')
    expect(screen.getByText('SHA256:StoredOld')).toBeTruthy()
    const update = screen.getByRole('button', { name: '更新记录并连接' })
    expect(update).toHaveProperty('disabled', true)
    // 取消按变更语义落备注（不降级为首连）。
    fireEvent.click(within(dialog).getByRole('button', { name: '取消并断开' }))
    const token = hostkeyEvent.slice('session://hostkey/'.length)
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', { token, accept: false })
    act(() => state.sessionOpen?.reject('ssh error: ssh host key rejected'))
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(pane().failure).toMatchObject({
      code: 'hostkey_changed_rejected',
      detail: 'ssh error: ssh host key rejected',
    })
  })

  it('E3：提示打开时程序化关闭页签 → 答复拒绝并撤销提示（内部路径可执行）', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpen: null,
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    const hostkeyEvent = await waitForHostkeyEvent()
    act(() =>
      emitEvent(hostkeyEvent, {
        host: '10.0.0.8',
        port: 22,
        fingerprint: 'SHA256:PresentedNew',
        needs_confirm: true,
        kind: 'changed',
        stored_fingerprint: 'SHA256:StoredOld',
      }),
    )
    await screen.findByRole('alertdialog')

    // 模态 backdrop 阻止真实指针到达页签关闭位（S4 负责用户可达的关闭清理）；
    // 本用例验证 App 关闭处理器的撤销/拒绝路径本身可执行。
    fireEvent.click(screen.getByRole('button', { name: '关闭会话' }))

    const token = hostkeyEvent.slice('session://hostkey/'.length)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
        token,
        accept: false,
      })
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(useWorkspace.getState().tabs).toHaveLength(0)
    act(() => state.sessionOpen?.reject('ssh error: ssh host key rejected'))
  })
})

describe('S0 承接：交互重连必带 hostkey 确认通道（不静默信任）', () => {
  it('断线重连注册 hostkey 监听；首连确认被取消 → accept=false（不写 known_hosts）', async () => {
    const state: BackendState = {
      bookmarks: [bookmark({ id: 'b1', name: 'web-01' })],
      credentials: [credential()],
      sessionOpen: null,
    }
    installBackend(state)
    presetDisconnectedPane('b1')
    render(<App />)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
    })
    act(() => emitEvent('session://closed/7', failureForCode('remote_channel_closed', 'remote channel closed')))

    fireEvent.click(screen.getByRole('button', { name: '重连' }))

    // 交互 open 必须带 hostkey 提示通道（progressToken）。
    await waitFor(() => {
      const call = invokeMock.mock.calls.find(([command]) => command === 'session_open')
      expect(call).toBeDefined()
      expect(typeof (call?.[1] as { progressToken?: unknown } | undefined)?.progressToken).toBe(
        'string',
      )
    })
    const hostkeyEvent = await waitForHostkeyEvent()

    // 无记录主机：本次重连首先弹首连确认，而不是静默记录。
    expect(pane().fingerprint).toBeNull()
    act(() =>
      emitEvent(hostkeyEvent, {
        host: '10.0.0.8',
        port: 22,
        fingerprint: 'SHA256:PresentedFirst',
        needs_confirm: true,
        kind: 'first',
      }),
    )
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.getAttribute('aria-label')).toBe('首次连接 · 主机指纹确认')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))

    const token = hostkeyEvent.slice('session://hostkey/'.length)
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', { token, accept: false })

    act(() => state.sessionOpen?.reject('ssh error: ssh host key rejected'))
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(pane().failure).toMatchObject({
      code: 'hostkey_first_rejected',
      detail: 'ssh error: ssh host key rejected',
    })
  })
})
