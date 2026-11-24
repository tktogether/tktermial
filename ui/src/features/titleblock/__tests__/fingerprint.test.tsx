//! S5 主机指纹展示/详情/清除（App 级）：
//! - 图签指纹格三态：缓存有记录=短指纹（title 全值）、无记录="未记录"、
//!   读取失败="读取失败"（损坏文件错误不得降级为空集合）；
//! - 指纹格可聚焦（按钮的 Enter/Space 原生语义）打开详情小面板：host:port/
//!   完整指纹/共用说明/[复制]/[清除记录]/[关闭]；
//! - 清除走 danger ConfirmDialog，初始焦点取消；确认后调用 known_hosts_forget
//!   精确参数并刷新缓存；失败保留详情与记录并显示恢复错误；
//! - 目录附录"主机指纹"入口：记录列表覆盖层，空态/读取错误摘要/重建记录
//!   文件（known_hosts_reset，danger 确认）恢复为空缓存。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import App from '../../../App'
import type { Bookmark, CredentialSummary, KnownHostRecord } from '../../connections/store'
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

type KnownHostsSource = KnownHostRecord[] | { error: string }

interface BackendState {
  bookmarks: Bookmark[]
  credentials: CredentialSummary[]
  knownHosts: KnownHostsSource
  forgetError?: string
  resetError?: string
  /** session_open 等待句柄（按调用顺序；E2 接受后认证失败场景用）。 */
  sessionOpens?: Deferred<number>[]
  /** session_hostkey_respond 被调用时通知（测试模拟 core 已写盘）。 */
  onHostkeyRespond?: (accept: boolean) => void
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

type TestEvent = { event: string; id: number; payload: unknown }
const listeners = new Map<string, (event: TestEvent) => void>()

function emitEvent(name: string, payload: unknown): void {
  const handler = listeners.get(name)
  if (handler === undefined) throw new Error(`no listener for ${name}`)
  handler({ event: name, id: 0, payload })
}

/** 当前注册的 hostkey 事件名（openSession 以随机 token 命名）。 */
async function waitForHostkeyEvents(count: number): Promise<string[]> {
  let names: string[] = []
  await waitFor(() => {
    names = [...listeners.keys()].filter((event) => event.startsWith('session://hostkey/'))
    expect(names.length).toBeGreaterThanOrEqual(count)
  })
  return names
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

const RECORD: KnownHostRecord = {
  host: '10.0.0.8',
  port: 22,
  fingerprint: 'SHA256:AbCdEf0123456789+/xyz=',
}
const SHORT = `SHA256:…${RECORD.fingerprint.slice(-10)}`

function installBackend(state: BackendState): void {
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    const params = (args ?? {}) as Record<string, unknown>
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
      case 'known_hosts_list':
        return Array.isArray(state.knownHosts)
          ? Promise.resolve(state.knownHosts)
          : Promise.reject(state.knownHosts.error)
      case 'known_hosts_forget': {
        if (state.forgetError !== undefined) return Promise.reject(state.forgetError)
        const host = String(params.host)
        const port = Number(params.port)
        let removed = false
        if (Array.isArray(state.knownHosts)) {
          const before = state.knownHosts.length
          state.knownHosts = state.knownHosts.filter(
            (entry) => !(entry.host === host && entry.port === port),
          )
          removed = state.knownHosts.length < before
        }
        return Promise.resolve(removed)
      }
      case 'known_hosts_reset':
        if (state.resetError !== undefined) return Promise.reject(state.resetError)
        state.knownHosts = []
        return Promise.resolve(undefined)
      case 'session_open': {
        const pending = deferred<number>()
        state.sessionOpens ??= []
        state.sessionOpens.push(pending)
        return pending.promise
      }
      case 'session_hostkey_respond':
        state.onHostkeyRespond?.(Boolean(params.accept))
        return Promise.resolve(undefined)
      default:
        return Promise.resolve(undefined)
    }
  })
}

function forgetCalls(): unknown[][] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'known_hosts_forget')
    .map(([, args]) => args as unknown[])
}

function resetCalls(): unknown[][] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'known_hosts_reset')
    .map(([, args]) => args as unknown[])
}

/** session_open 调用（E1 断言：指纹格/入口 Enter 不得顺带接通/新开）。 */
function sessionOpenCalls(): unknown[][] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'session_open')
    .map(([, args]) => args as unknown[])
}

/** 指纹变更确认载荷（stored 非空 → changed 门控）。 */
function changedPayload(presented: string, stored: string): unknown {
  return {
    host: '10.0.0.8',
    port: 22,
    fingerprint: presented,
    needs_confirm: true,
    kind: 'changed',
    stored_fingerprint: stored,
  }
}

function fingerprintValue(): string {
  const cell = document.querySelectorAll('.titleblock .tb-cell')[3]
  return cell?.querySelector('.tb-value')?.textContent ?? ''
}

function fingerprintTitle(): string | null {
  const cell = document.querySelectorAll('.titleblock .tb-cell')[3]
  return cell?.querySelector('.tb-value')?.getAttribute('title') ?? null
}

/** 选中台账主机（未连接态：图签指纹格按 host:port 查缓存）。 */
async function selectBookmark(): Promise<void> {
  const row = await screen.findByTestId('ledger-b1')
  fireEvent.click(row)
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
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  })
})

afterEach(() => {
  cleanup()
})

afterAll(() => {
  vi.restoreAllMocks()
})

describe('S5 图签指纹格三态', () => {
  it('未连接选中主机：缓存有记录=短指纹，title 为完整指纹，可打开详情', async () => {
    installBackend({ bookmarks: [bookmark()], credentials: [credential()], knownHosts: [RECORD] })
    render(<App />)
    await selectBookmark()

    await waitFor(() => expect(fingerprintValue()).toBe(SHORT))
    expect(fingerprintTitle()).toBe(RECORD.fingerprint)
    expect(screen.getByRole('button', { name: '查看指纹详情' })).toBeTruthy()
  })

  it('未连接选中主机：无记录="未记录"，指纹格不可聚焦', async () => {
    installBackend({ bookmarks: [bookmark()], credentials: [credential()], knownHosts: [] })
    render(<App />)
    await selectBookmark()

    await waitFor(() => expect(fingerprintValue()).toBe('未记录'))
    expect(screen.queryByRole('button', { name: '查看指纹详情' })).toBeNull()
  })

  it('读取失败="读取失败"（损坏文件错误不被当作空集合），不提供详情入口', async () => {
    installBackend({
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: { error: 'io error: malformed known_hosts line: "broken"' },
    })
    render(<App />)
    await selectBookmark()

    await waitFor(() => expect(fingerprintValue()).toBe('读取失败'))
    expect(fingerprintTitle()).toContain('malformed known_hosts line')
    expect(screen.queryByRole('button', { name: '查看指纹详情' })).toBeNull()
  })
})

describe('S5 指纹详情与清除', () => {
  async function openDetail(state: BackendState): Promise<HTMLElement> {
    installBackend(state)
    render(<App />)
    await selectBookmark()
    await waitFor(() => expect(fingerprintValue()).toBe(SHORT))
    fireEvent.click(screen.getByRole('button', { name: '查看指纹详情' }))
    return screen.getByRole('dialog', { name: '主机指纹详情' })
  }

  it('详情显示 host:port/完整指纹/共用说明；复制写入完整指纹', async () => {
    const panel = await openDetail({
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD],
    })
    expect(within(panel).getByText('10.0.0.8:22')).toBeTruthy()
    expect(within(panel).getByText(RECORD.fingerprint)).toBeTruthy()
    expect(
      within(panel).getByText('该记录按主机:端口保存，供所有指向该地址的主机共用'),
    ).toBeTruthy()

    fireEvent.click(within(panel).getByRole('button', { name: '复制' }))
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(RECORD.fingerprint),
    )
    await waitFor(() => expect(within(panel).getByRole('button', { name: '已复制' })).toBeTruthy())
  })

  it('清除记录走 danger 确认（初始焦点取消）；确认后按 host/port 清除并刷新缓存', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD],
    }
    const panel = await openDetail(state)

    fireEvent.click(within(panel).getByRole('button', { name: '清除记录' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    expect(dialog.textContent).toContain('下次接通将重新按首次连接确认')
    expect(within(dialog).getByRole('button', { name: '清除记录' }).className).toContain(
      'btn-danger',
    )

    // 取消：不调用命令，详情与记录保持。
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(forgetCalls()).toEqual([])
    expect(screen.getByRole('dialog', { name: '主机指纹详情' })).toBeTruthy()

    fireEvent.click(within(panel).getByRole('button', { name: '清除记录' }))
    const confirmDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '清除记录' }))
    await waitFor(() => expect(forgetCalls()).toEqual([{ host: '10.0.0.8', port: 22 }]))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '主机指纹详情' })).toBeNull())
    await waitFor(() => expect(fingerprintValue()).toBe('未记录'))
  })

  it('清除失败：显示恢复错误，详情与缓存记录保持（不以成功关闭）', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD],
      forgetError: 'io error: permission denied',
    }
    const panel = await openDetail(state)

    fireEvent.click(within(panel).getByRole('button', { name: '清除记录' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清除记录' }))

    await waitFor(() =>
      expect(within(panel).getByText('清除主机指纹记录失败：io error: permission denied')).toBeTruthy(),
    )
    expect(screen.getByRole('dialog', { name: '主机指纹详情' })).toBeTruthy()
    expect(fingerprintValue()).toBe(SHORT)
  })
})

describe('E1 键盘 Enter 不重复触发图签动作', () => {
  it('指纹格 Enter 只打开详情：不调用 session_open', async () => {
    installBackend({ bookmarks: [bookmark()], credentials: [credential()], knownHosts: [RECORD] })
    render(<App />)
    await selectBookmark()
    await waitFor(() => expect(fingerprintValue()).toBe(SHORT))

    const button = screen.getByRole('button', { name: '查看指纹详情' })
    button.focus()
    expect(document.activeElement).toBe(button)
    // 浏览器 Enter 默认激活：keydown 冒泡 + click 同帧到达。
    fireEvent.keyDown(button, { key: 'Enter' })
    fireEvent.click(button)

    await screen.findByRole('dialog', { name: '主机指纹详情' })
    expect(sessionOpenCalls()).toEqual([])
  })

  it('目录"主机指纹"行 Enter 只打开列表：不调用 session_open', async () => {
    installBackend({ bookmarks: [bookmark()], credentials: [credential()], knownHosts: [RECORD] })
    render(<App />)
    await selectBookmark()

    const entry = screen.getByRole('button', { name: '主机指纹' })
    entry.focus()
    fireEvent.keyDown(entry, { key: 'Enter' })

    await screen.findByRole('dialog', { name: '主机指纹' })
    expect(sessionOpenCalls()).toEqual([])
  })

  it('目录树节点/面板内 Enter 不触发图签动作：不调用 session_open（F4 D-FAIL-1）', async () => {
    installBackend({ bookmarks: [bookmark()], credentials: [credential()], knownHosts: [RECORD] })
    render(<App />)
    await selectBookmark()

    // 与 RemoteDirectoryTree 相同结构：面板 + treeitem（树自行 stopPropagation，
    // 此处验证 App 全局 Enter 的防御性排除）。
    const panel = document.createElement('div')
    panel.className = 'sftp-tree-panel'
    panel.setAttribute('role', 'dialog')
    const item = document.createElement('div')
    item.setAttribute('role', 'treeitem')
    item.tabIndex = 0
    panel.appendChild(item)
    document.body.appendChild(panel)
    try {
      item.focus()
      fireEvent.keyDown(item, { key: 'Enter' })
      fireEvent.keyDown(panel, { key: 'Enter' })
      await act(async () => {
        await Promise.resolve()
      })
      expect(sessionOpenCalls()).toEqual([])
    } finally {
      panel.remove()
    }
  })
})

describe('E2 接受后连接失败刷新缓存', () => {
  it('变更接受写盘后认证失败：失败 pane 按磁盘新指纹显示（非"未记录/旧指纹"）', async () => {
    const NEW_FP = 'SHA256:NewFingerprint0123456789+/='
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD],
      sessionOpens: [],
    }
    state.onHostkeyRespond = (accept) => {
      if (accept) state.knownHosts = [{ ...RECORD, fingerprint: NEW_FP }]
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    await waitFor(() => expect(state.sessionOpens).toHaveLength(1))
    const events = await waitForHostkeyEvents(1)

    act(() => emitEvent(events[0], changedPayload(NEW_FP, RECORD.fingerprint)))
    await screen.findByRole('alertdialog')
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '更新记录并连接' }))
    // core 在握手阶段已 CAS 写盘；测试后端镜像该事实。
    await waitFor(() => expect(state.knownHosts).toEqual([{ ...RECORD, fingerprint: NEW_FP }]))

    // 认证失败：会话不建立，但信任记录已更新——失败 pane 必须回读缓存。
    act(() => state.sessionOpens![0].reject('ssh error: ssh authentication failed'))
    await waitFor(() => expect(useWorkspace.getState().tabs[0].panes[0].status).toBe('failed'))
    await waitFor(() =>
      expect(fingerprintValue()).toBe(`SHA256:…${NEW_FP.slice(-10)}`),
    )
  })
})

describe('E3 详情/清除使用会话地址快照', () => {
  it('会话期间编辑书签地址：清除仍只指向本次连接地址', async () => {
    // 会话以旧地址建立；书签随后被编辑为新地址（App 已刷新书签快照）。
    const edited = bookmark({ host: '10.0.0.99', port: 2222 })
    installBackend({ bookmarks: [edited], credentials: [credential()], knownHosts: [RECORD] })
    useWorkspace.setState({
      tabs: [
        {
          id: 't1',
          panes: [
            {
              id: 'p1',
              sessionId: '1',
              bookmarkId: 'b1',
              kind: { Ssh: { bookmark_id: 'b1' } },
              title: 'web-01',
              hostPort: '10.0.0.8:22',
              authLabel: '口令',
              status: 'established',
              failure: null,
              startedAt: 1000,
              fingerprint: RECORD.fingerprint,
              targetHost: '10.0.0.8',
              targetPort: 22,
              progress: [],
            },
          ],
          activePaneId: 'p1',
          splitDir: null,
          splitRatio: 0.5,
        },
      ],
      activeTabId: 't1',
    })

    render(<App />)
    await waitFor(() => expect(fingerprintValue()).toBe(SHORT))
    fireEvent.click(screen.getByRole('button', { name: '查看指纹详情' }))
    const panel = screen.getByRole('dialog', { name: '主机指纹详情' })
    expect(within(panel).getByText('10.0.0.8:22')).toBeTruthy()
    expect(within(panel).queryByText('10.0.0.99:2222')).toBeNull()

    fireEvent.click(within(panel).getByRole('button', { name: '清除记录' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清除记录' }))
    await waitFor(() => expect(forgetCalls()).toEqual([{ host: '10.0.0.8', port: 22 }]))
    // 活动会话指纹不受记录清除影响。
    await waitFor(() => expect(fingerprintValue()).toBe(SHORT))
  })
})

describe('E4 损坏文件清除失败的现场恢复', () => {
  it('损坏后清除失败：详情直接显示重建入口；重建后缓存为空', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD],
      forgetError: 'io error: malformed known_hosts line: "broken"',
    }
    installBackend(state)
    render(<App />)
    await selectBookmark()
    await waitFor(() => expect(fingerprintValue()).toBe(SHORT))
    fireEvent.click(screen.getByRole('button', { name: '查看指纹详情' }))
    const panel = screen.getByRole('dialog', { name: '主机指纹详情' })

    // 详情打开后文件损坏（清除读到损坏文件失败）。
    state.knownHosts = { error: 'io error: malformed known_hosts line: "broken"' }
    fireEvent.click(within(panel).getByRole('button', { name: '清除记录' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清除记录' }))

    await waitFor(() =>
      expect(
        within(panel).getByText('清除主机指纹记录失败：io error: malformed known_hosts line: "broken"'),
      ).toBeTruthy(),
    )
    // 修复：失败现场直接提供重建动作（不需要关闭重开列表）。
    await waitFor(() =>
      expect(
        within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' }),
      ).toBeTruthy(),
    )

    fireEvent.click(
      within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' }),
    )
    const resetDialog = await screen.findByRole('alertdialog')
    expect(document.activeElement).toBe(within(resetDialog).getByRole('button', { name: '取消' }))
    fireEvent.click(within(resetDialog).getByRole('button', { name: '重建记录文件' }))

    await waitFor(() => expect(resetCalls()).toHaveLength(1))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '主机指纹详情' })).toBeNull())
    await waitFor(() => expect(fingerprintValue()).toBe('未记录'))
  })

  it('列表清除遇到损坏文件：错误分支直接显示重建入口', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD],
      forgetError: 'io error: malformed known_hosts line: "broken"',
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')
    fireEvent.click(screen.getByText('主机指纹'))
    const panel = await screen.findByRole('dialog', { name: '主机指纹' })

    // 列表打开后文件损坏：单条清除失败 → 回读置位读取错误 → 直接显示重置。
    state.knownHosts = { error: 'io error: malformed known_hosts line: "broken"' }
    const row = within(panel).getByText('10.0.0.8:22').closest('.knownhost-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: '清除' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清除记录' }))

    await waitFor(() =>
      expect(
        within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' }),
      ).toBeTruthy(),
    )
    expect(
      within(panel).getByText(
        '读取主机指纹记录失败：io error: malformed known_hosts line: "broken"',
      ),
    ).toBeTruthy()
  })
})

describe('S5 全局主机指纹列表', () => {
  async function openList(): Promise<HTMLElement> {
    fireEvent.click(screen.getByText('主机指纹'))
    return screen.findByRole('dialog', { name: '主机指纹' })
  }

  it('空态显示"尚无记录"；关闭返回', async () => {
    installBackend({ bookmarks: [bookmark()], credentials: [credential()], knownHosts: [] })
    render(<App />)
    await screen.findByTestId('ledger-b1')
    const panel = await openList()
    await waitFor(() => expect(within(panel).getByText('尚无记录')).toBeTruthy())
    fireEvent.click(within(panel).getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog', { name: '主机指纹' })).toBeNull()
  })

  it('记录列表：每行 host:port/短指纹，[清除] 确认后只删目标并刷新列表', async () => {
    const other: KnownHostRecord = { host: '10.0.0.9', port: 2200, fingerprint: 'SHA256:Other9876543210+/=' }
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD, other],
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')
    const panel = await openList()

    const row = within(panel).getByText('10.0.0.8:22').closest('.knownhost-row') as HTMLElement
    expect(row.textContent).toContain(`SHA256:…${RECORD.fingerprint.slice(-10)}`)
    fireEvent.click(within(row).getByRole('button', { name: '清除' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清除记录' }))
    await waitFor(() => expect(forgetCalls()).toEqual([{ host: '10.0.0.8', port: 22 }]))
    await waitFor(() => expect(within(panel).queryByText('10.0.0.8:22')).toBeNull())
    expect(within(panel).getByText('10.0.0.9:2200')).toBeTruthy()
  })

  it('读取错误：显示错误摘要 + 重建记录文件 danger 确认；成功后缓存为空、错误消失', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: { error: 'io error: malformed known_hosts line: "broken"' },
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')
    const panel = await openList()

    await waitFor(() =>
      expect(
        within(panel).getByText(
          '读取主机指纹记录失败：io error: malformed known_hosts line: "broken"',
        ),
      ).toBeTruthy(),
    )

    // 取消重建：不调用 reset，错误保持。
    fireEvent.click(
      within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' }),
    )
    const cancelDialog = await screen.findByRole('alertdialog')
    expect(document.activeElement).toBe(within(cancelDialog).getByRole('button', { name: '取消' }))
    fireEvent.click(within(cancelDialog).getByRole('button', { name: '取消' }))
    expect(resetCalls()).toEqual([])

    // 确认重建：known_hosts_reset → 重新读取为空 → 空态与错误消失。
    fireEvent.click(
      within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' }),
    )
    const resetDialog = await screen.findByRole('alertdialog')
    expect(resetDialog.textContent).toContain('清空全部指纹记录')
    fireEvent.click(within(resetDialog).getByRole('button', { name: '重建记录文件' }))
    await waitFor(() => expect(resetCalls()).toHaveLength(1))
    await waitFor(() => expect(within(panel).getByText('尚无记录')).toBeTruthy())
    expect(within(panel).queryByText('读取主机指纹记录失败', { exact: false })).toBeNull()
  })

  it('重建失败：显示恢复错误，错误摘要保持（可再次重建）', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: { error: 'io error: malformed known_hosts line: "broken"' },
      resetError: 'io error: permission denied',
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')
    const panel = await openList()
    await waitFor(() => expect(within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' })).toBeTruthy())

    fireEvent.click(
      within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' }),
    )
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '重建记录文件' }))
    await waitFor(() =>
      expect(within(panel).getByText('重建主机指纹记录文件失败：io error: permission denied')).toBeTruthy(),
    )
    expect(within(panel).queryByText('尚无记录')).toBeNull()
  })
})
