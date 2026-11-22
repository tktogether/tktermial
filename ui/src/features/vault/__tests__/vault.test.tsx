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
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import App from '../../../App'
import { assertConnectable } from '../../connections/connect-precheck'
import type { Bookmark, CredentialSummary } from '../../connections/store'
import { useWorkspace } from '../../../stores/workspace'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@xterm/xterm', () => ({ Terminal: class {} }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {} }))
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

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
        return Promise.resolve(state.bookmarks)
      case 'groups_list':
        return Promise.resolve([])
      case 'credentials_list':
        return Promise.resolve(state.credentials)
      case 'shell_probe':
        return Promise.resolve('pwsh')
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
        return Promise.resolve(result)
      }
      default:
        return Promise.resolve(undefined)
    }
  })
}

/** 台账行认证列（第 3 列：名称/主机:端口/认证）文本。 */
function authCell(row: HTMLElement): string {
  return row.querySelectorAll('td')[2]?.textContent ?? ''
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
  window.localStorage.clear()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockResolvedValue(() => {})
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
    expect(await screen.findByText('尚无凭证')).toBeTruthy()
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
