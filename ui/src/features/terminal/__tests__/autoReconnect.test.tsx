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

/** 种一个已建立 SSH pane（缺省 sessionId=101，书签不在列表 → 预检直接放行）。 */
function seedEstablishedPane(sessionId = '101'): { tabId: string; paneId: string } {
  const ws = useWorkspace.getState()
  const { tabId, paneId } = ws.openTab({
    title: '21001',
    hostPort: '210.0.0.1:22',
    authLabel: '口令',
    bookmarkId: BOOKMARK_ID,
    kind: SSH_KIND,
  })
  ws.setPaneSession(tabId, paneId, sessionId)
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
    fireEvent.click(within(menu).getByRole('menuitem', { name: '断开连接' }))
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

  // F-1（评审轮 1）：稳定窗口定时器必须在再次断线时失效并保留计数；
  // 否则“59s 断线 → 窗口到期清零 → 1.5s 后重连计数从 0 起算”可周期突破上限。
  it('周期 flap：59s 断线时旧稳定窗口不得清零计数（第三次断线停在上限）', async () => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    // 第 1 次自动重连（真实尝试 1）→ 201。
    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1700)
    await settleMicrotasks()
    expect(paneState(tabId, paneId).sessionId).toBe('201')
    expect(sessionOpenCount()).toBe(1)

    // 稳定窗口未满（59s < 60s）时再次断线：计数应保留为 1。
    await advance(59_000)
    expect(listeners.has('session://closed/201')).toBe(true)
    act(() => {
      emitClosed('201', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1700)
    await settleMicrotasks()
    expect(paneState(tabId, paneId).status).toBe('established')
    expect(paneState(tabId, paneId).sessionId).toBe('202')
    expect(sessionOpenCount()).toBe(2)

    // 第三次断线：连续自动尝试已达 2 次——旧 60s 窗口不得再清零计数。
    expect(listeners.has('session://closed/202')).toBe(true)
    act(() => {
      emitClosed('202', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(3000)
    expect(sessionOpenCount()).toBe(2)
    expect(paneState(tabId, paneId).status).toBe('disconnected')
  })

  // F-4（评审轮 1）：自动尝试进行中（negotiating）收到同 pane 的 closed
  // 属于旧会话迟到事件，不得再安排一次自动重连或回退新流程。
  it('自动尝试 negotiating 期间再次收到 closed：忽略，不重复发起', async () => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    const staleClosed = listeners.get('session://closed/101')
    expect(staleClosed).toBeDefined()

    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1500)
    expect(paneState(tabId, paneId).status).toBe('negotiating')
    expect(sessionOpenCount()).toBe(1)

    // 旧绑定已解除，但迟到的处理器仍可能被事件通道调用。
    act(() => {
      staleClosed!({
        event: 'session://closed/101',
        id: 0,
        payload: failureForCode('remote_channel_closed', 'late duplicate'),
      })
    })
    expect(sessionOpenCount()).toBe(1)
    expect(paneState(tabId, paneId).status).toBe('negotiating')

    await advance(200)
    await settleMicrotasks()
    expect(paneState(tabId, paneId).status).toBe('established')
    expect(paneState(tabId, paneId).sessionId).toBe('201')
  })

  // F-4（评审轮 1）：两台主机各自独立——仅被用户主动断开的一台抑制自动
  // 重连，另一台的意外断线照常自动重连。
  it('两 pane：仅主动断开的一台不自动，另一台仍自动重连', async () => {
    const a = seedEstablishedPane('101')
    const b = seedEstablishedPane('102')
    await renderApp()
    await settleMicrotasks()
    expect(listeners.has('session://closed/102')).toBe(true)

    // 激活页签 A（非活动页签 body 为 display:none，右键菜单须在可见页签
    // 上操作才能被可访问性查询命中）。
    act(() => {
      useWorkspace.getState().activateTab(a.tabId)
    })
    const host = document.querySelector('.terminal-host') as HTMLElement
    fireEvent.contextMenu(host)
    const menu = document.querySelector('.ctx-menu') as HTMLElement
    expect(menu).toBeTruthy()
    fireEvent.click(within(menu).getByRole('menuitem', { name: '断开连接' }))
    expect(invokeMock).toHaveBeenCalledWith('session_close', { id: 101 })

    vi.useFakeTimers()
    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
      emitClosed('102', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    expect(paneState(a.tabId, a.paneId).status).toBe('disconnected')
    expect(paneState(b.tabId, b.paneId).status).toBe('disconnected')

    await advance(1700)
    await settleMicrotasks()
    expect(sessionOpenCount()).toBe(1)
    expect(paneState(a.tabId, a.paneId).status).toBe('disconnected')
    expect(paneState(a.tabId, a.paneId).sessionId).toBe('101')
    expect(paneState(b.tabId, b.paneId).status).toBe('established')
    expect(paneState(b.tabId, b.paneId).sessionId).toBe('201')
  })

  // F-4（评审轮 1）：自动重连触发 hostkey 首连确认时必须挂起等待队列，
  // 不得自动接受；用户答复后才继续建立。
  it('自动重连触发 hostkey 首连确认：等待队列，不自动接受', async () => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()
    vi.useFakeTimers()

    let resolveOpen: ((value: number) => void) | undefined
    invokeMock.mockImplementation((command: string) => {
      if (command === 'vault_status') return Promise.resolve({ status: 'unlocked' })
      if (command === 'session_open') {
        return new Promise<number>((resolve) => {
          resolveOpen = resolve
        })
      }
      if (
        command === 'bookmarks_list' ||
        command === 'groups_list' ||
        command === 'credentials_list' ||
        command === 'known_hosts_list'
      ) {
        return Promise.resolve([])
      }
      return Promise.resolve(undefined)
    })

    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1500)
    await settleMicrotasks()
    expect(paneState(tabId, paneId).status).toBe('negotiating')

    const hostkeyEvent = [...listeners.keys()].find((event) =>
      event.startsWith('session://hostkey/'),
    )
    expect(hostkeyEvent).toBeDefined()
    const token = hostkeyEvent!.slice('session://hostkey/'.length)
    act(() => {
      listeners.get(hostkeyEvent!)!({
        event: hostkeyEvent!,
        id: 0,
        payload: {
          host: '210.0.0.1',
          port: 22,
          fingerprint: 'SHA256:first-connect',
          needs_confirm: true,
          kind: 'first',
          stored_fingerprint: null,
        },
      })
    })

    const dialog = screen.getByRole('alertdialog')
    expect(dialog.textContent).toContain('首次连接')
    expect(paneState(tabId, paneId).status).toBe('negotiating')
    // 未自动接受：答复命令在用户操作前不得发出。
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'session_hostkey_respond'),
    ).toBe(false)

    fireEvent.click(within(dialog).getByRole('button', { name: '信任并连接' }))
    await settleMicrotasks()
    expect(invokeMock).toHaveBeenCalledWith('session_hostkey_respond', {
      token,
      accept: true,
    })

    act(() => {
      resolveOpen?.(201)
    })
    await advance(200)
    await settleMicrotasks()
    expect(paneState(tabId, paneId).status).toBe('established')
    expect(paneState(tabId, paneId).sessionId).toBe('201')
  })

  // F-3（评审轮 1）：手动重连必须清理主动断开标记（含旧 sessionId），
  // 即使后端复用同一 sessionId，新会话的意外断线也不得被误抑制。
  it('手动重连清理主动断开标记：sessionId 复用后新会话仍可自动重连', async () => {
    const { tabId, paneId } = seedEstablishedPane()
    await renderApp()

    // 用户主动断开（不发 closed 事件，模拟标记滞留）。
    const host = document.querySelector('.terminal-host') as HTMLElement
    fireEvent.contextMenu(host)
    const menu = document.querySelector('.ctx-menu') as HTMLElement
    fireEvent.click(within(menu).getByRole('menuitem', { name: '断开连接' }))

    // 模拟 pane 已进入断开态（closed 事件未到达）：图签动作位显示[重连]。
    act(() => {
      useWorkspace
        .getState()
        .setPaneDisconnected(tabId, paneId, failureForCode('remote_channel_closed'))
    })
    vi.useFakeTimers()

    // 后端复用同一 sessionId：手动重连得到 101。
    nextSessionId = 101
    fireEvent.click(screen.getByRole('button', { name: '重连↵' }))
    await settleMicrotasks()
    await advance(200)
    await settleMicrotasks()
    expect(paneState(tabId, paneId).status).toBe('established')
    expect(paneState(tabId, paneId).sessionId).toBe('101')

    // 新会话意外断线：若旧 101 标记滞留会被误判主动断开而抑制自动重连。
    expect(listeners.has('session://closed/101')).toBe(true)
    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    await advance(1700)
    await settleMicrotasks()
    expect(sessionOpenCount()).toBe(2)
    expect(paneState(tabId, paneId).status).toBe('established')
    expect(paneState(tabId, paneId).sessionId).toBe('102')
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

    // 捕获自动重连定时器的 id（1.5s 延迟），关闭后断言对应 id 被 clearTimeout
    // 清除（F7：不引用 session_open 作间接代理）。
    const scheduled: Array<{ id: number; delay: number }> = []
    const realSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((((handler: TimerHandler, timeout?: number) => {
        const id = realSetTimeout(handler, timeout)
        scheduled.push({ id: id as number, delay: timeout ?? 0 })
        return id
      }) as typeof setTimeout))
    act(() => {
      emitClosed('101', failureForCode('remote_channel_closed', 'remote channel closed'))
    })
    setTimeoutSpy.mockRestore()
    const autoReconnectTimer = scheduled.find((timer) => timer.delay === 1_500)
    expect(autoReconnectTimer).toBeDefined()

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    fireEvent.click(screen.getByRole('button', { name: '关闭会话' }))
    expect(clearTimeoutSpy).toHaveBeenCalledWith(autoReconnectTimer!.id)
    clearTimeoutSpy.mockRestore()

    // 行为兜底：时点过后没有新的 session_open，页签已移除。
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
