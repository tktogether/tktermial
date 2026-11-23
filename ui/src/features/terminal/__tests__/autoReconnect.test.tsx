//! Task 14：意外断线的一次性安全自动重连（App 级）。
//!
//! 覆盖裁定（task-14-brief）：
//! - 仅已建立 SSH pane、失败码 remote_channel_closed → 1.5s 后自动重连
//!   （走既有 reconnectPane：凭证预检 + hostkey 队列，绝不自动信任）；
//! - 用户主动断开（右键菜单"断开连接"先通知 App 标记 sessionId）→ 不自动；
//! - hostkey/credential 类失败 → 不自动；连接尝试失败不循环重试；
//! - 每 pane 连续自动重连上限 2 次；手动重连取消 pending 并重置；
//! - pane/tab 关闭、组件卸载时清理定时器。
//!
//! 测试不依赖真实主机：invoke/listen 以桩替换，xterm 本体以类桩替换；
//! 已建立 pane 直接经 workspace store 落位，closed 事件手动触发。

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import App from '../../../App'
import { failureForCode, type SessionFailure } from '../session'
import { useWorkspace } from '../../../stores/workspace'
import { useTransferStore } from '../../sftp/transferStore'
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

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

type TestEvent = { event: string; id: number; payload: unknown }

/** 按事件名登记的监听回调（模拟 Tauri 事件总线）。 */
const listeners = new Map<string, (event: TestEvent) => void>()

/** 自动重连下一会话 id（201 起递增，与种子会话 101 区分）。 */
let nextSessionId = 201

const BOOKMARK_ID = '3f9d1c7e-8a4b-4c2d-9e0f-1a2b3c4d5e6f'
const SSH_KIND = { Ssh: { bookmark_id: BOOKMARK_ID } }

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
  nextSessionId = 201
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useTransferStore.setState({ items: [] })
  window.localStorage.clear()
  invokeMock.mockImplementation(async (command: string) => {
    switch (command) {
      case 'vault_status':
        return { status: 'unlocked' }
      case 'session_open':
        return nextSessionId++
      case 'shell_probe':
        return 'pwsh'
      default:
        if (
          command === 'bookmarks_list' ||
          command === 'groups_list' ||
          command === 'credentials_list' ||
          command === 'known_hosts_list'
        ) {
          return []
        }
        return undefined
    }
  })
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
  vi.useRealTimers()
})

/** 种一个已建立 SSH pane（sessionId=101，书签不在列表 → 预检直接放行）。 */
function seedEstablishedPane(): { tabId: string; paneId: string } {
  const ws = useWorkspace.getState()
  const { tabId, paneId } = ws.openTab({
    title: '21001',
    hostPort: '210.0.0.1:22',
    authLabel: '口令',
    bookmarkId: BOOKMARK_ID,
    kind: SSH_KIND,
  })
  ws.setPaneSession(tabId, paneId, '101')
  return { tabId, paneId }
}

/** 刷新微任务队列（Async 监听注册/绑定链）。 */
async function settleMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
  })
}

/** 推进假定时器并落定其间的异步回调。 */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

/** 渲染 App 并等待种子会话完成绑定（真实定时器阶段）。 */
async function renderApp(): Promise<void> {
  render(<App />)
  await settleMicrotasks()
  for (let i = 0; i < 200 && !invokeMock.mock.calls.some(([cmd]) => cmd === 'session_attach'); i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  // 假定时器切换前确认绑定已就绪（closed 监听已登记）。
  expect(listeners.has('session://closed/101')).toBe(true)
}

/** 手动触发后端 closed 事件。 */
function emitClosed(sessionId: string, failure: SessionFailure): void {
  const name = `session://closed/${sessionId}`
  const handler = listeners.get(name)
  if (handler === undefined) throw new Error(`no listener for ${name}`)
  handler({ event: name, id: 0, payload: failure })
}

/** session_open 调用次数（App 级连接尝试计数）。 */
function sessionOpenCount(): number {
  return invokeMock.mock.calls.filter(([command]) => command === 'session_open').length
}

/** 当前 pane 状态（测试直接读 store）。 */
function paneState(tabId: string, paneId: string) {
  const pane = useWorkspace
    .getState()
    .tabs.find((tab) => tab.id === tabId)
    ?.panes.find((p) => p.id === paneId)
  if (pane === undefined) throw new Error('pane missing')
  return pane
}

describe('自动重连（App 级）', () => {
  it('意外 remote_channel_closed → 1.5s 后自动重连，第二次 session_open 且 pane 已建立', async () => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    expect(paneState(tabId, paneId).status).toBe('disconnected')
    // 延迟窗口内不发起连接。
    await advance(1400)
    expect(sessionOpenCount()).toBe(0)

    // 1.5s 触发自动重连（openSession 内部 150ms 排空窗口后落位）。
    await advance(200)
    expect(sessionOpenCount()).toBe(1)
    await advance(200)
    await settleMicrotasks()

    const pane = paneState(tabId, paneId)
    expect(pane.status).toBe('established')
    expect(pane.sessionId).toBe('201')
    expect(pane.failure).toBeNull()
  })

  it('用户主动断开（右键菜单）：先标记 sessionId，closed 后不再自动重连', async () => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()

    const host = document.querySelector('.terminal-host') as HTMLElement
    fireEvent.contextMenu(host)
    const menu = document.querySelector('.ctx-menu') as HTMLElement
    expect(menu).toBeTruthy()
    fireEvent.click(within(menu).getByRole('button', { name: '断开连接' }))
    // 主动断开 = session_close 已发出。
    expect(invokeMock).toHaveBeenCalledWith('session_close', { id: 101 })

    vi.useFakeTimers()
    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    expect(paneState(tabId, paneId).status).toBe('disconnected')
    await advance(3000)
    expect(sessionOpenCount()).toBe(0)
  })

  it.each([
    'hostkey_first_rejected',
    'hostkey_changed_rejected',
    'credential_invalid',
    'timeout',
  ] as const)('失败码 %s → 不自动重连', async (code) => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    act(() => {
      emitClosed('101', failureForCode(code, `detail:${code}`))
    })
    expect(paneState(tabId, paneId).status).toBe('disconnected')
    await advance(3000)
    expect(sessionOpenCount()).toBe(0)
  })

  it('本地会话意外断开 → 不自动重连', async () => {
    const ws = useWorkspace.getState()
    const { tabId, paneId } = ws.openTab({
      title: '本机',
      hostPort: 'pwsh',
      authLabel: '无',
      bookmarkId: null,
      kind: { Local: { shell: 'powershell' } },
    })
    ws.setPaneSession(tabId, paneId, '101')
    await renderApp()
    // 本地会话的绑定监听同样登记 session://closed/101。
    vi.useFakeTimers()

    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    expect(paneState(tabId, paneId).status).toBe('disconnected')
    await advance(3000)
    expect(sessionOpenCount()).toBe(0)
  })

  it('自动重连不绕过 S2 凭证预检：无凭证书签 → 不发起连接，转入编辑主机确认', async () => {
    const bookmark = {
      id: BOOKMARK_ID,
      name: '21001',
      group_id: null,
      host: '210.0.0.1',
      port: 22,
      username: 'ops',
      credential_id: null,
      color: null,
      favorite: false,
      last_connected_at: null,
    }
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') return { status: 'unlocked' }
      if (command === 'bookmarks_list') return [bookmark]
      if (
        command === 'groups_list' ||
        command === 'credentials_list' ||
        command === 'known_hosts_list'
      ) {
        return []
      }
      if (command === 'shell_probe') return 'pwsh'
      return undefined
    })
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1700)
    // 预检拦截：没有 session_open，弹出"无法接通"确认（编辑主机入口）。
    expect(sessionOpenCount()).toBe(0)
    expect(screen.getByRole('alertdialog').textContent).toContain('无法接通')
    expect(paneState(tabId, paneId).status).toBe('disconnected')
  })

  it('自动重连尝试本身失败（hostkey 拒绝）→ 落为失败态且不再循环自动重连', async () => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') return { status: 'unlocked' }
      if (command === 'session_open') {
        throw 'ssh error: ssh host key rejected'
      }
      if (
        command === 'bookmarks_list' ||
        command === 'groups_list' ||
        command === 'credentials_list' ||
        command === 'known_hosts_list'
      ) {
        return []
      }
      return undefined
    })

    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1700)
    expect(sessionOpenCount()).toBe(1)
    await settleMicrotasks()
    expect(paneState(tabId, paneId).status).toBe('failed')
    expect(paneState(tabId, paneId).failure?.code).toBe('hostkey_first_rejected')

    // 失败后没有新的 closed 事件 → 不产生第二次尝试。
    await advance(10_000)
    expect(sessionOpenCount()).toBe(1)
  })

  it('每 pane 连续自动重连上限 2 次：第 3 次断线回落普通断开态', async () => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    // 第 1 次自动重连 → 201。
    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1700)
    await settleMicrotasks()
    expect(paneState(tabId, paneId).status).toBe('established')
    expect(paneState(tabId, paneId).sessionId).toBe('201')

    // 第 1 次成功后的 60s 稳定窗口内再次断线 → 第 2 次自动重连 → 202。
    expect(listeners.has('session://closed/201')).toBe(true)
    act(() => {
      emitClosed('201', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1700)
    await settleMicrotasks()
    expect(sessionOpenCount()).toBe(2)
    expect(paneState(tabId, paneId).status).toBe('established')
    expect(paneState(tabId, paneId).sessionId).toBe('202')

    // 第 3 次断线：已达上限，不再自动重连。
    expect(listeners.has('session://closed/202')).toBe(true)
    act(() => {
      emitClosed('202', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(3000)
    expect(sessionOpenCount()).toBe(2)
    expect(paneState(tabId, paneId).status).toBe('disconnected')
  })

  it('自动重连成功后 60s 稳定窗口届满：连续计数重置（可再次自动重连）', async () => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    // 第 1 次自动重连（计数=1）→ 201。
    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1700)
    await settleMicrotasks()
    expect(paneState(tabId, paneId).sessionId).toBe('201')

    // 稳定 60s：窗口届满清零连续计数。
    await advance(60_000)

    // 再次断线 → 仍可自动重连（计数从 0 起算）→ 202。
    expect(listeners.has('session://closed/201')).toBe(true)
    act(() => {
      emitClosed('201', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1700)
    await settleMicrotasks()
    expect(sessionOpenCount()).toBe(2)
    expect(paneState(tabId, paneId).status).toBe('established')
    expect(paneState(tabId, paneId).sessionId).toBe('202')
  })

  it('手动重连取消 pending 自动重连（不会产生两次连接）', async () => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    // 横幅"重连"走上层 reconnectPane：立即发起连接并取消 pending 定时器。
    fireEvent.click(screen.getByRole('button', { name: '重连' }))
    await settleMicrotasks()
    expect(sessionOpenCount()).toBe(1)

    // 原自动重连时点过去后不再发起第二次。
    await advance(3000)
    expect(sessionOpenCount()).toBe(1)
    await settleMicrotasks()
    expect(paneState(tabId, paneId).status).toBe('established')
    expect(paneState(tabId, paneId).sessionId).toBe('201')
  })

  it('pane/页签关闭：清理 pending 自动重连定时器，不再发起连接', async () => {
    const { tabId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    // 关闭前存在 pending 自动重连定时器（另有 React 调度器定时器，故只比较
    // 关闭前后的数量变化而不断言绝对值）。
    const timersBeforeClose = vi.getTimerCount()
    expect(timersBeforeClose).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: '关闭会话' }))
    expect(vi.getTimerCount()).toBeLessThan(timersBeforeClose)
    await advance(3000)
    expect(sessionOpenCount()).toBe(0)
    expect(useWorkspace.getState().tabs.some((tab) => tab.id === tabId)).toBe(false)
  })

  it('组件卸载：清理 pending 自动重连定时器', async () => {
    seedEstablishedPane()
    const view = render(<App />)
    await settleMicrotasks()
    expect(listeners.has('session://closed/101')).toBe(true)
    vi.useFakeTimers()

    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    const timersBeforeUnmount = vi.getTimerCount()
    expect(timersBeforeUnmount).toBeGreaterThan(0)
    view.unmount()
    expect(vi.getTimerCount()).toBeLessThan(timersBeforeUnmount)
    await advance(3000)
    expect(sessionOpenCount()).toBe(0)
  })
})
