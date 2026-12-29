//! S2 凭证引用完整性测试（brief Step 1）：
//! - 接通前预检：未配置/悬空凭证 → ConfirmDialog（danger=false，"编辑主机"）
//!   打开该主机编辑表单，且不创建页签；
//! - 台账认证列：悬空 credential_id 显示"凭证已删除"（与"未配置 —"区分）；
//! - 凭证删除：未引用=普通确认；被 N 台引用=danger 确认（正文含 N 与
//!   "删除后这些主机将无法接通"、按钮"解除引用并删除"、初始焦点取消）；
//!   执行 credentials_delete_with_cleanup 并刷新书签与凭证两处；
//! - 两步失败状态：清引用成功/删凭证失败 → "引用已解除（N 台主机），
//!   凭证删除失败"；清引用失败 → 凭证未删除且引用不变。
//!
//! App 级渲染以 invoke 桩取代 IPC；xterm 在无页签时不会挂载（仍以类桩
//! 隔离，避免 jsdom 触碰 canvas/WebGL）。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import App from '../../../App'
import {
  assertConnectable,
  classifyCredentialFailure,
} from '../../connections/connect-precheck'
import type { Bookmark, CredentialSummary } from '../../connections/store'
import { useWorkspace, type Pane, type Tab } from '../../../stores/workspace'
import { failureForCode } from '../../terminal/session'
import {
  changeMasterPassphrase,
  createVault,
  deleteVaultBackup,
  fetchBookmarksRecoveryNotice,
  fetchVaultStatus,
  listVaultBackups,
  migrateLegacyVault,
  parseVaultError,
  rebuildVault,
  removeMasterPassphrase,
  setMasterPassphrase,
  unlockMachineVault,
  vaultErrorMessageKey,
} from '../vault'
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
/** 按事件名登记的监听回调（模拟 Tauri 事件总线）。 */
const listeners = new Map<string, (event: TestEvent) => void>()

function emitEvent(name: string, payload: unknown): void {
  const handler = listeners.get(name)
  if (handler === undefined) throw new Error(`no listener for ${name}`)
  handler({ event: name, id: 0, payload })
}

interface BackendState {
  bookmarks: Bookmark[]
  credentials: CredentialSummary[]
  /** credentials_delete_with_cleanup 的应答（可注入失败状态）。 */
  deleteResult?: {
    removed: boolean
    cleared_bookmarks: number
    status: 'deleted' | 'references_cleared_delete_failed' | 'references_not_cleared'
    error: string | null
  }
  /** bookmarks_list / credentials_list 的注入失败（刷新失败演练）。 */
  listFailure?: string | null
  /** credentials_delete_with_cleanup 成功后设置 listFailure（删除后刷新失败）。 */
  failListAfterDelete?: string | null
  /** session_open 注入拒绝原因（TOCTOU 演练）；null=成功返回 7。 */
  sessionOpenFailure?: string | null
}

function bookmark(overrides: Partial<Bookmark>): Bookmark {
  return {
    id: 'b1',
    name: 'web-01',
    group_id: null,
    host: '10.0.0.8',
    port: 22,
    username: 'root',
    credential_id: null,
    color: null,
    favorite: false,
    last_connected_at: null,
    ...overrides,
  }
}

function sampleCredential(overrides: Partial<CredentialSummary>): CredentialSummary {
  return { id: 'c1', name: '共用凭证', kind: 'password', ...overrides }
}

/** 安装按命令分发的 invoke 桩；删除命令应答后状态按成功语义推进。 */
function installBackend(state: BackendState): void {
  invokeMock.mockImplementation((command: string) => {
    switch (command) {
      case 'vault_status':
        return Promise.resolve({ status: 'unlocked' })
      case 'bookmarks_list':
        return state.listFailure != null
          ? Promise.reject(state.listFailure)
          : Promise.resolve(state.bookmarks)
      case 'groups_list':
        return Promise.resolve([])
      case 'credentials_list':
        return state.listFailure != null
          ? Promise.reject(state.listFailure)
          : Promise.resolve(state.credentials)
      case 'shell_probe':
        return Promise.resolve('pwsh')
      case 'session_open':
        return state.sessionOpenFailure != null
          ? Promise.reject(state.sessionOpenFailure)
          : Promise.resolve(7)
      case 'credentials_delete_with_cleanup': {
        const result = state.deleteResult ?? {
          removed: true,
          cleared_bookmarks: state.bookmarks.filter((b) => b.credential_id !== null)
            .length,
          status: 'deleted' as const,
          error: null,
        }
        if (result.status === 'deleted') {
          const target = state.bookmarks.find((b) => b.credential_id !== null)?.credential_id
          state.credentials = []
          state.bookmarks = state.bookmarks.map((b) => ({
            ...b,
            credential_id: b.credential_id === target ? null : b.credential_id,
          }))
        } else if (result.status === 'references_cleared_delete_failed') {
          // 清引用成功、删凭证失败：书签引用已清，凭证仍在库中。
          state.bookmarks = state.bookmarks.map((b) => ({ ...b, credential_id: null }))
        }
        if (state.failListAfterDelete != null) {
          state.listFailure = state.failListAfterDelete
        }
        return Promise.resolve(result)
      }
      default:
        return Promise.resolve(undefined)
    }
  })
}

/** 预置一个已断线的活动页签（TerminalView 挂载并注册 session://closed）。 */
function presetDisconnectedPane(bookmarkId: string, sessionId = '7'): void {
  const pane: Pane = {
    id: 'p1',
    sessionId,
    bookmarkId,
    kind: { Ssh: { bookmark_id: bookmarkId } },
    title: 'db-01',
    hostPort: '10.0.0.9:22',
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


/** 台账行认证列（第 4 列：复选框/名称/主机:端口/认证）文本。 */
function authCell(row: HTMLElement): string {
  return row.querySelectorAll('td')[3]?.textContent ?? ''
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

describe('assertConnectable 接通前预检', () => {
  it('未配置 → missingCredential；悬空 → danglingCredential；有效引用 → ok', () => {
    const credentials = [sampleCredential({ id: 'c1' })]
    expect(assertConnectable(bookmark({ credential_id: null }), credentials)).toEqual({
      ok: false,
      reason: 'missingCredential',
    })
    expect(assertConnectable(bookmark({ credential_id: 'gone' }), credentials)).toEqual({
      ok: false,
      reason: 'danglingCredential',
    })
    expect(assertConnectable(bookmark({ credential_id: 'c1' }), credentials)).toEqual({
      ok: true,
    })
  })

  it('跨主机 host-owned → danglingCredential；owner 自身仍可接通', () => {
    const credentials = [
      sampleCredential({ id: 'c1' }),
      sampleCredential({
        id: 'owned',
        scope: 'host',
        owner_bookmark_id: 'b2',
        binding_state: 'confirmed',
        bound_target: { host: '10.0.0.8', port: 22, username: 'root' },
      }),
    ]
    expect(assertConnectable(bookmark({ credential_id: 'owned' }), credentials)).toEqual({
      ok: false,
      reason: 'danglingCredential',
    })
    expect(
      assertConnectable(bookmark({ id: 'b2', credential_id: 'owned' }), credentials),
    ).toEqual({ ok: true })
  })

  it('后端会话错误识别：NoCredential/凭证不存在 → 对应预检原因；其他错误不误判', () => {
    expect(
      classifyCredentialFailure('bookmark 3f9d1c7e has no credential'),
    ).toBe('missingCredential')
    expect(
      classifyCredentialFailure(
        'store error: credential vault io error: credential not found: c1',
      ),
    ).toBe('danglingCredential')
    expect(classifyCredentialFailure('ssh error: ssh connect failed: timeout')).toBeNull()
    expect(classifyCredentialFailure('pty error: spawn failed')).toBeNull()
  })
})

describe('App 接通前预检（不创建页签）', () => {
  it('未配置/悬空均弹 danger=false 确认；确认[编辑主机]打开表单；页签不新增', async () => {
    const state: BackendState = {
      bookmarks: [
        bookmark({ id: 'b1', name: 'web-01', credential_id: null }),
        bookmark({ id: 'b2', name: 'db-01', credential_id: 'gone' }),
      ],
      credentials: [],
    }
    installBackend(state)
    render(<App />)

    const rowB1 = await screen.findByTestId('ledger-b1')
    // 台账认证列：未配置="—"，悬空="凭证已删除"（二者可区分）。
    expect(authCell(rowB1)).toBe('—')
    expect(authCell(await screen.findByTestId('ledger-b2'))).toBe('凭证已删除')

    // 未配置：确认框文案 + 不建页签。
    fireEvent.click(within(rowB1).getByRole('button', { name: '连接' }))
    const missingDialog = await screen.findByRole('alertdialog')
    expect(missingDialog.textContent).toContain('未配置认证凭证')
    expect(document.activeElement).toBe(
      within(missingDialog).getByRole('button', { name: '取消' }),
    )
    expect(useWorkspace.getState().tabs).toHaveLength(0)
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'session_open'),
    ).toBe(false)

    // 取消：不打开表单。
    fireEvent.click(within(missingDialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.queryByRole('form', { name: '编辑主机' })).toBeNull()

    // 悬空：文案含"引用的凭证已删除"；确认打开编辑表单（错误态可见）。
    const rowB2 = screen.getByTestId('ledger-b2')
    fireEvent.click(within(rowB2).getByRole('button', { name: '连接' }))
    const danglingDialog = await screen.findByRole('alertdialog')
    expect(danglingDialog.textContent).toContain('引用的凭证已删除')
    expect(useWorkspace.getState().tabs).toHaveLength(0)
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'session_open'),
    ).toBe(false)

    fireEvent.click(within(danglingDialog).getByRole('button', { name: '编辑主机' }))
    expect(await screen.findByRole('form', { name: '编辑主机' })).toBeTruthy()
    expect(screen.getByText('原凭证已删除，请重新配置')).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(useWorkspace.getState().tabs).toHaveLength(0)
  })

  it('跨主机 host-owned：视为悬空，拦截直连并转入编辑表单', async () => {
    const state: BackendState = {
      bookmarks: [bookmark({ id: 'b1', name: 'web-01', credential_id: 'owned' })],
      credentials: [
        sampleCredential({
          id: 'owned',
          name: '他人的随主机凭证',
          scope: 'host',
          owner_bookmark_id: 'b2',
        }),
      ],
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('引用的凭证已删除')
    expect(useWorkspace.getState().tabs).toHaveLength(0)
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'session_open'),
    ).toBe(false)

    fireEvent.click(within(dialog).getByRole('button', { name: '编辑主机' }))
    expect(await screen.findByRole('form', { name: '编辑主机' })).toBeTruthy()
    expect(screen.getByText('原凭证已删除，请重新配置')).toBeTruthy()
  })
})

describe('App 凭证删除（引用计数确认 + 先清引用后删）', () => {
  it('被 N 台引用：danger 确认（N/后果/解除引用按钮/初始焦点取消），执行清理命令并刷新两处', async () => {
    const state: BackendState = {
      bookmarks: [
        bookmark({ id: 'b1', name: 'web-01', credential_id: 'c1' }),
        bookmark({ id: 'b2', name: 'web-02', credential_id: 'c1' }),
      ],
      credentials: [sampleCredential({ id: 'c1', name: '共用凭证' })],
    }
    installBackend(state)
    render(<App />)

    await screen.findByTestId('ledger-b1')
    const header = document.querySelector('.header-actions') as HTMLElement
    fireEvent.click(within(header).getByRole('button', { name: '凭证库' }))
    expect(await screen.findByText('2 台主机')).toBeTruthy()

    const row = screen.getByText('共用凭证').closest('.cred-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: '删除' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('该凭证被 2 台主机引用')
    expect(dialog.textContent).toContain('删除后这些主机将无法接通')
    expect(within(dialog).getByRole('button', { name: '解除引用并删除' })).toBeTruthy()
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    expect(
      invokeMock.mock.calls.some(
        ([command]) => command === 'credentials_delete_with_cleanup',
      ),
    ).toBe(false)

    fireEvent.click(within(dialog).getByRole('button', { name: '解除引用并删除' }))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('credentials_delete_with_cleanup', {
        id: 'c1',
      })
    })

    // 两处刷新：凭证库清空；书签引用解除 → 台账认证列回 "—"。
    expect(await screen.findByText('尚无共享凭证')).toBeTruthy()
    await waitFor(() => {
      expect(authCell(screen.getByTestId('ledger-b1'))).toBe('—')
      expect(authCell(screen.getByTestId('ledger-b2'))).toBe('—')
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('未被引用：普通确认（不带 N/后果文案），确认按钮[删除]', async () => {
    const state: BackendState = {
      bookmarks: [bookmark({ id: 'b1', name: 'web-01', credential_id: null })],
      credentials: [sampleCredential({ id: 'c1', name: '孤立凭证' })],
    }
    installBackend(state)
    render(<App />)

    await screen.findByTestId('ledger-b1')
    const header = document.querySelector('.header-actions') as HTMLElement
    fireEvent.click(within(header).getByRole('button', { name: '凭证库' }))
    expect(await screen.findByText('未使用')).toBeTruthy()
    const row = screen.getByText('孤立凭证').closest('.cred-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: '删除' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('删除凭证「孤立凭证」？')
    expect(dialog.textContent).not.toContain('台主机引用')
    const confirmButton = within(dialog).getByRole('button', { name: '删除' })
    expect(confirmButton.className).not.toContain('btn-danger')
    fireEvent.click(confirmButton)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('credentials_delete_with_cleanup', {
        id: 'c1',
      })
    })
  })

  it('清引用成功/删凭证失败：显示"引用已解除（N 台主机），凭证删除失败"，凭证保留可重试', async () => {
    const state: BackendState = {
      bookmarks: [
        bookmark({ id: 'b1', name: 'web-01', credential_id: 'c1' }),
        bookmark({ id: 'b2', name: 'web-02', credential_id: 'c1' }),
      ],
      credentials: [sampleCredential({ id: 'c1', name: '共用凭证' })],
      deleteResult: {
        removed: false,
        cleared_bookmarks: 2,
        status: 'references_cleared_delete_failed',
        error: 'io error: rename failed',
      },
    }
    installBackend(state)
    render(<App />)

    await screen.findByTestId('ledger-b1')
    const header = document.querySelector('.header-actions') as HTMLElement
    fireEvent.click(within(header).getByRole('button', { name: '凭证库' }))
    const row = screen.getByText('共用凭证').closest('.cred-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: '删除' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '解除引用并删除' }))

    expect(
      await screen.findByText('引用已解除（2 台主机），凭证删除失败：io error: rename failed'),
    ).toBeTruthy()
    // 凭证保留（第二步失败已回滚），引用已清 → 行显示未使用，台账回 "—"。
    expect(screen.getByText('未使用')).toBeTruthy()
    await waitFor(() => {
      expect(authCell(screen.getByTestId('ledger-b1'))).toBe('—')
    })
  })

  it('清引用失败：显示删除失败，凭证与引用均不变', async () => {
    const state: BackendState = {
      bookmarks: [bookmark({ id: 'b1', name: 'web-01', credential_id: 'c1' })],
      credentials: [sampleCredential({ id: 'c1', name: '共用凭证' })],
      deleteResult: {
        removed: false,
        cleared_bookmarks: 0,
        status: 'references_not_cleared',
        error: 'io error: bookmarks write failed',
      },
    }
    installBackend(state)
    render(<App />)

    await screen.findByTestId('ledger-b1')
    const header = document.querySelector('.header-actions') as HTMLElement
    fireEvent.click(within(header).getByRole('button', { name: '凭证库' }))
    const row = screen.getByText('共用凭证').closest('.cred-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: '删除' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '解除引用并删除' }))

    expect(
      await screen.findByText('删除凭证失败：io error: bookmarks write failed'),
    ).toBeTruthy()
    expect(screen.getByText('1 台主机')).toBeTruthy()
    expect(within(screen.getByTestId('ledger-b1')).getByText('口令')).toBeTruthy()
  })
})

describe('App 断线终端重连（C3 / I5）', () => {
  it('悬空凭证：横幅重连走上层预检，不调 session_open，弹[编辑主机]', async () => {
    const state: BackendState = {
      bookmarks: [bookmark({ id: 'b2', name: 'db-01', credential_id: 'gone' })],
      credentials: [],
    }
    installBackend(state)
    presetDisconnectedPane('b2')
    render(<App />)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
    })
    act(() =>
      emitEvent(
        'session://closed/7',
        failureForCode('remote_channel_closed', 'remote channel closed'),
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: '重连' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('引用的凭证已删除')
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'session_open'),
    ).toBe(false)

    fireEvent.click(within(dialog).getByRole('button', { name: '编辑主机' }))
    expect(await screen.findByRole('form', { name: '编辑主机' })).toBeTruthy()
    expect(screen.getByText('原凭证已删除，请重新配置')).toBeTruthy()
  })

  it('预检通过后凭证被删（TOCTOU）：session_open 拒绝 → 刷新并弹编辑主机；失败 pane 重试再进入编辑', async () => {
    const state: BackendState = {
      bookmarks: [bookmark({ id: 'b1', name: 'web-01', credential_id: 'c1' })],
      credentials: [sampleCredential({ id: 'c1', name: '共用凭证' })],
      sessionOpenFailure: 'store error: credential vault io error: credential not found: c1',
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    const initialCredentialsCalls = invokeMock.mock.calls.filter(
      ([command]) => command === 'credentials_list',
    ).length
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    // 预检通过后、会话建立前凭证被删除：App 快照陈旧，后端以 not found 拒绝。
    state.credentials = []

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('引用的凭证已删除')
    // 失败后 App 追加了一次刷新（credentials_list），用于后续预检。
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.filter(([command]) => command === 'credentials_list').length,
      ).toBeGreaterThan(initialCredentialsCalls)
    })
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'session_open'),
    ).toHaveLength(1)

    // 取消后，失败 pane 动作位[编辑主机]直通编辑表单（S6），不发起重连。
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    fireEvent.click(screen.getByRole('button', { name: '编辑主机' }))
    expect(await screen.findByRole('form', { name: '编辑主机' })).toBeTruthy()
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'session_open'),
    ).toHaveLength(1)
  })
})

describe('vault.ts 结构化错误与命令契约（G3）', () => {
  it('parseVaultError：结构化对象按 code 读取，未知 code 归内部错误', () => {
    expect(parseVaultError({ code: 'bad_passphrase', message: 'bad' })).toEqual({
      code: 'bad_passphrase',
      message: 'bad',
    })
    expect(parseVaultError({ code: 'corrupt', message: 'broken' }).code).toBe('corrupt')
    expect(parseVaultError({ code: 'unexpected', message: 'x' }).code).toBe('internal')
  })

  it('parseVaultError：兼容旧字符串错误文案分类', () => {
    expect(parseVaultError('credential vault: bad passphrase').code).toBe('bad_passphrase')
    expect(parseVaultError('credential vault is corrupt: invalid header').code).toBe('corrupt')
    expect(parseVaultError('credential vault io error: disk full').code).toBe('io')
    expect(parseVaultError({ code: 'recovery_incomplete', message: 'x' }).code).toBe(
      'recovery_incomplete',
    )
    expect(parseVaultError('weak passphrase: too short').code).toBe('weak_passphrase')
    expect(parseVaultError('credential vault already exists').code).toBe('already_exists')
    expect(
      parseVaultError('credential vault requires explicit migration').code,
    ).toBe('legacy_migration_required')
    expect(parseVaultError(new Error('boom')).code).toBe('internal')
  })

  it('迁移/重建/删除/修改主口令使用 camelCase 参数', async () => {
    await migrateLegacyVault('new-master-passphrase')
    expect(invokeMock).toHaveBeenCalledWith('vault_migrate_legacy', {
      newPassword: 'new-master-passphrase',
    })

    invokeMock.mockResolvedValueOnce({
      backup_vault_file: 'vault.json.bak-1',
      backup_bookmarks_file: null,
      cleared_bookmarks: 3,
    })
    await expect(
      rebuildVault({ newPassword: 'new-master-passphrase', createMachine: false }),
    ).resolves.toEqual({
      backup_vault_file: 'vault.json.bak-1',
      backup_bookmarks_file: null,
      cleared_bookmarks: 3,
    })
    expect(invokeMock).toHaveBeenCalledWith('vault_rebuild', {
      newPassword: 'new-master-passphrase',
      createMachine: false,
    })

    await deleteVaultBackup('vault.json.bak-1')
    expect(invokeMock).toHaveBeenCalledWith('vault_delete_backup', {
      name: 'vault.json.bak-1',
    })

    await changeMasterPassphrase('current-passphrase', 'next-passphrase')
    expect(invokeMock).toHaveBeenCalledWith('vault_change_master', {
      currentPassword: 'current-passphrase',
      newPassword: 'next-passphrase',
    })
  })

  it('F2 免主口令命令契约：vault_create(null)/unlock_machine/set_master/remove_master/rebuild(机器)', async () => {
    await createVault(null)
    expect(invokeMock).toHaveBeenCalledWith('vault_create', { password: null })

    await unlockMachineVault()
    expect(invokeMock).toHaveBeenCalledWith('vault_unlock_machine')

    await setMasterPassphrase('next-passphrase')
    expect(invokeMock).toHaveBeenCalledWith('vault_set_master', {
      newPassword: 'next-passphrase',
    })

    await removeMasterPassphrase('current-passphrase')
    expect(invokeMock).toHaveBeenCalledWith('vault_remove_master', {
      currentPassword: 'current-passphrase',
    })

    invokeMock.mockResolvedValueOnce({
      backup_vault_file: 'vault.json.bak-2',
      backup_bookmarks_file: null,
      cleared_bookmarks: 0,
    })
    await expect(
      rebuildVault({ newPassword: null, createMachine: true }),
    ).resolves.toEqual({
      backup_vault_file: 'vault.json.bak-2',
      backup_bookmarks_file: null,
      cleared_bookmarks: 0,
    })
    expect(invokeMock).toHaveBeenCalledWith('vault_rebuild', {
      newPassword: null,
      createMachine: true,
    })
  })

  it('F2 vault_status 快照：key_source 反序列化，缺失/未知按 passphrase 兜底', async () => {
    invokeMock.mockResolvedValueOnce({ status: 'locked', key_source: 'machine' })
    await expect(fetchVaultStatus()).resolves.toEqual({
      status: 'locked',
      keySource: 'machine',
    })
    invokeMock.mockResolvedValueOnce({ status: 'missing', key_source: 'none' })
    await expect(fetchVaultStatus()).resolves.toEqual({
      status: 'missing',
      keySource: 'none',
    })
    invokeMock.mockResolvedValueOnce({ status: 'unlocked' })
    await expect(fetchVaultStatus()).resolves.toEqual({
      status: 'unlocked',
      keySource: 'passphrase',
    })
    invokeMock.mockResolvedValueOnce({ status: 'locked', key_source: 'unexpected' })
    await expect(fetchVaultStatus()).resolves.toEqual({
      status: 'locked',
      keySource: 'passphrase',
    })
  })

  it('machine_key_unavailable 错误码映射为固定文案键', () => {
    expect(vaultErrorMessageKey('machine_key_unavailable')).toBe(
      'vault.machineKeyUnavailable',
    )
    expect(parseVaultError({ code: 'machine_key_unavailable', message: 'x' }).code).toBe(
      'machine_key_unavailable',
    )
  })

  it('throttled 错误码（T3-M2）映射为限速文案键', () => {
    expect(vaultErrorMessageKey('throttled')).toBe('vault.throttled')
    expect(
      parseVaultError({
        code: 'throttled',
        message: 'too many failed passphrase attempts; try again later',
      }).code,
    ).toBe('throttled')
  })

  it('listVaultBackups 按 snake_case 读取并容忍非数组应答', async () => {
    invokeMock.mockResolvedValueOnce([
      { name: 'vault.json.bak-1', path: 'D:\\vault.json.bak-1', kind: 'vault', modified_at_ms: 1 },
    ])
    await expect(listVaultBackups()).resolves.toEqual([
      { name: 'vault.json.bak-1', path: 'D:\\vault.json.bak-1', kind: 'vault', modified_at_ms: 1 },
    ])
    expect(invokeMock).toHaveBeenCalledWith('vault_list_backups')

    invokeMock.mockResolvedValueOnce(undefined)
    await expect(listVaultBackups()).resolves.toEqual([])
  })

  it('bookmarks_recovery_notice：实际 camelCase 优先，snake_case 兜底，null 原样返回', async () => {
    invokeMock.mockResolvedValueOnce({
      backupFile: 'bookmarks.json.bak-2',
      backupPath: 'D:\\data\\bookmarks.json.bak-2',
      backup_file: 'ignored.json',
      backup_path: 'D:\\ignored.json',
    })
    await expect(fetchBookmarksRecoveryNotice()).resolves.toEqual({
      backup_file: 'bookmarks.json.bak-2',
      backup_path: 'D:\\data\\bookmarks.json.bak-2',
    })
    expect(invokeMock).toHaveBeenCalledWith('bookmarks_recovery_notice')

    invokeMock.mockResolvedValueOnce({
      backup_file: 'bookmarks.json.bak-3',
      backup_path: 'D:\\data\\bookmarks.json.bak-3',
    })
    await expect(fetchBookmarksRecoveryNotice()).resolves.toEqual({
      backup_file: 'bookmarks.json.bak-3',
      backup_path: 'D:\\data\\bookmarks.json.bak-3',
    })

    invokeMock.mockResolvedValueOnce(null)
    await expect(fetchBookmarksRecoveryNotice()).resolves.toBeNull()
  })
})

describe('App 凭证库刷新与恢复入口（C4）', () => {
  it('打开凭证库即真实刷新；刷新失败显示错误与[重试刷新]，重试后恢复', async () => {
    const state: BackendState = {
      bookmarks: [bookmark({ id: 'b1', name: 'web-01', credential_id: null })],
      credentials: [sampleCredential({ id: 'c1', name: '孤立凭证' })],
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')
    const initialListCalls = invokeMock.mock.calls.filter(
      ([command]) => command === 'bookmarks_list',
    ).length

    state.listFailure = 'io error: refresh failed'
    const header = document.querySelector('.header-actions') as HTMLElement
    fireEvent.click(within(header).getByRole('button', { name: '凭证库' }))

    expect(
      await screen.findByText('刷新凭证与主机数据失败：io error: refresh failed'),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: '重试刷新' })).toBeTruthy()
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'bookmarks_list').length,
    ).toBeGreaterThan(initialListCalls)

    state.listFailure = null
    fireEvent.click(screen.getByRole('button', { name: '重试刷新' }))
    await waitFor(() => {
      expect(
        screen.queryByText('刷新凭证与主机数据失败：io error: refresh failed'),
      ).toBeNull()
    })
    expect(screen.getByText('孤立凭证')).toBeTruthy()
  })

  it('删除两阶段失败与刷新失败同时可见；重试刷新清除刷新错误但保留删除状态', async () => {
    const state: BackendState = {
      bookmarks: [
        bookmark({ id: 'b1', name: 'web-01', credential_id: 'c1' }),
        bookmark({ id: 'b2', name: 'web-02', credential_id: 'c1' }),
      ],
      credentials: [sampleCredential({ id: 'c1', name: '共用凭证' })],
      deleteResult: {
        removed: false,
        cleared_bookmarks: 2,
        status: 'references_cleared_delete_failed',
        error: 'io error: rename failed',
      },
      failListAfterDelete: 'io error: refresh failed',
    }
    installBackend(state)
    render(<App />)

    await screen.findByTestId('ledger-b1')
    const header = document.querySelector('.header-actions') as HTMLElement
    fireEvent.click(within(header).getByRole('button', { name: '凭证库' }))
    const row = screen.getByText('共用凭证').closest('.cred-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: '删除' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '解除引用并删除' }))

    expect(
      await screen.findByText('引用已解除（2 台主机），凭证删除失败：io error: rename failed'),
    ).toBeTruthy()
    expect(
      await screen.findByText('刷新凭证与主机数据失败：io error: refresh failed'),
    ).toBeTruthy()

    state.listFailure = null
    fireEvent.click(screen.getByRole('button', { name: '重试刷新' }))
    await waitFor(() => {
      expect(
        screen.queryByText('刷新凭证与主机数据失败：io error: refresh failed'),
      ).toBeNull()
    })
    expect(
      screen.getByText('引用已解除（2 台主机），凭证删除失败：io error: rename failed'),
    ).toBeTruthy()
    expect(screen.getByText('未使用')).toBeTruthy()
  })

  it('删除确认的引用数按当前书签即时刷新（不取已加载陈旧快照）', async () => {
    const state: BackendState = {
      bookmarks: [bookmark({ id: 'b1', name: 'web-01', credential_id: 'c1' })],
      credentials: [sampleCredential({ id: 'c1', name: '共用凭证' })],
    }
    installBackend(state)
    render(<App />)

    await screen.findByTestId('ledger-b1')
    const header = document.querySelector('.header-actions') as HTMLElement
    fireEvent.click(within(header).getByRole('button', { name: '凭证库' }))
    expect(await screen.findByText('1 台主机')).toBeTruthy()

    // 确认框打开前新增引用：点删除时必须按最新书签重新计算 N。
    state.bookmarks = [
      ...state.bookmarks,
      bookmark({ id: 'b2', name: 'web-02', credential_id: 'c1' }),
    ]
    const row = screen.getByText('共用凭证').closest('.cred-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: '删除' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('该凭证被 2 台主机引用')
    expect(within(dialog).getByRole('button', { name: '解除引用并删除' })).toBeTruthy()
  })
})
