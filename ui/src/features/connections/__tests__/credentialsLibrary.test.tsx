//! H2b App 级回归：凭证库只管理共享凭证、整理单主机凭证、删除主机后清理
//! host-owned 秘密。IPC 全部经 invoke 桩隔离（可变内存后端），不触碰真实
//! 凭证库/书签文件。
//!
//! 断言重点：
//! - host-owned summary 不进入凭证库列表，也不出现在表单下拉（表单用例）；
//! - 整理单主机凭证只调用 credentials_convert_to_host（id/owner），不复制或
//!   删除秘密、不改主机 credential_id；部分失败保留共享并汇总；
//! - 删除主机先删书签、后清理 owned 凭证；清理失败显示可重试提示条；
//! - 共享 N 台删除确认语义不回归。

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import { useWorkspace } from '../../../stores/workspace'
import type { Bookmark, CredentialSummary } from '../store'
import '../../../i18n'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn(),
  homeDir: vi.fn().mockResolvedValue('/home/user'),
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
const getVersionMock = vi.mocked(getVersion)
const downloadDirMock = vi.mocked(downloadDir)

function bookmark(id: string, name: string, credentialId: string | null): Bookmark {
  return {
    id,
    name,
    group_id: null,
    host: '10.0.0.8',
    port: 22,
    username: 'root',
    credential_id: credentialId,
    color: null,
    favorite: false,
    last_connected_at: null,
  }
}

type BackendState = {
  bookmarks: Bookmark[]
  credentials: CredentialSummary[]
  cleanupCalls: { bookmarkId: string }[]
  convertCalls: { id: string; ownerBookmarkId: string }[]
  deleteCalls: { id: string }[]
  addCalls: {
    name: string
    kind: unknown
    owner_bookmark_id?: string | null
  }[]
  upsertCalls: Bookmark[]
  cleanupFail: boolean
  convertFailNames: Set<string>
}

function seedState(): BackendState {
  return {
    bookmarks: [
      bookmark('b1', '共享一号', 'shared-two'),
      bookmark('b2', '共享二号', 'shared-two'),
      bookmark('b3', '单机主机', 'shared-single'),
      bookmark('b4', 'host-owned 主机', 'owned-1'),
      bookmark('b5', '未配置主机', null),
    ],
    credentials: [
      { id: 'shared-two', name: '共享口令', kind: 'password' },
      { id: 'shared-single', name: '单机口令', kind: 'password' },
      // 旧库无 scope：按 shared 展示。
      { id: 'legacy', name: '旧库凭证', kind: 'key' },
      {
        id: 'owned-1',
        name: 'host-secret',
        kind: 'password',
        scope: 'host',
        owner_bookmark_id: 'b4',
      },
    ],
    cleanupCalls: [],
    convertCalls: [],
    deleteCalls: [],
    addCalls: [],
    upsertCalls: [],
    cleanupFail: false,
    convertFailNames: new Set<string>(),
  }
}

let state: BackendState

function installBackend(): void {
  invokeMock.mockImplementation(async (command: string, args?: unknown) => {
    switch (command) {
      case 'vault_status':
        return { status: 'unlocked' }
      case 'bookmarks_list':
        return state.bookmarks
      case 'groups_list':
        return []
      case 'credentials_list':
        return state.credentials
      case 'known_hosts_list':
        return []
      case 'shell_probe':
        return 'pwsh'
      case 'transfer_list':
        return []
      case 'bookmarks_delete': {
        const { id } = args as { id: string }
        state.bookmarks = state.bookmarks.filter((item) => item.id !== id)
        return undefined
      }
      case 'bookmarks_upsert': {
        const { bookmark: next } = args as { bookmark: Bookmark }
        state.upsertCalls.push(next)
        state.bookmarks = [
          ...state.bookmarks.filter((item) => item.id !== next.id),
          next,
        ]
        return undefined
      }
      case 'credentials_add': {
        const { credential } = args as {
          credential: {
            name: string
            kind: unknown
            owner_bookmark_id?: string | null
          }
        }
        state.addCalls.push(credential)
        state.credentials.push({
          id: 'owned-new',
          name: credential.name,
          kind: 'password',
          scope: 'host',
          owner_bookmark_id: credential.owner_bookmark_id ?? null,
        })
        return 'owned-new'
      }
      case 'credentials_delete_owned_for_bookmark': {
        const { bookmarkId } = args as { bookmarkId: string }
        state.cleanupCalls.push({ bookmarkId })
        if (state.cleanupFail) throw new Error('vault write failed')
        const owned = state.credentials.find(
          (credential) => credential.owner_bookmark_id === bookmarkId,
        )
        if (owned === undefined) return false
        state.credentials = state.credentials.filter(
          (credential) => credential.id !== owned.id,
        )
        return true
      }
      case 'credentials_convert_to_host': {
        const { id, ownerBookmarkId } = args as {
          id: string
          ownerBookmarkId: string
        }
        state.convertCalls.push({ id, ownerBookmarkId })
        if (state.convertFailNames.has(id)) throw new Error('convert failed')
        let converted: CredentialSummary | undefined
        state.credentials = state.credentials.map((credential) => {
          if (credential.id !== id) return credential
          converted = {
            ...credential,
            scope: 'host',
            owner_bookmark_id: ownerBookmarkId,
          }
          return converted
        })
        if (converted === undefined) throw new Error('credential not found')
        return converted
      }
      case 'credentials_delete_with_cleanup': {
        const { id } = args as { id: string }
        state.deleteCalls.push({ id })
        state.bookmarks = state.bookmarks.map((item) =>
          item.credential_id === id ? { ...item, credential_id: null } : item,
        )
        state.credentials = state.credentials.filter((credential) => credential.id !== id)
        return {
          removed: true,
          cleared_bookmarks: 2,
          status: 'deleted',
          error: null,
        }
      }
      default:
        return undefined
    }
  })
}

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

beforeEach(() => {
  window.localStorage.clear()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  invokeMock.mockReset()
  listenMock.mockReset()
  listenMock.mockImplementation((async () => () => {}) as never)
  getVersionMock.mockReset()
  getVersionMock.mockResolvedValue('0.1.0')
  downloadDirMock.mockReset()
  downloadDirMock.mockResolvedValue('/home/user/Downloads')
  state = seedState()
  installBackend()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  )
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

async function openCredentialLibrary(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByTestId('credentials-open'))
  await screen.findByText('凭证库只管理共享凭证；每台主机的口令在编辑主机中管理')
  return screen.getByRole('heading', { name: '凭证库' }).parentElement as HTMLElement
}

describe('H2b 凭证库只管理共享凭证', () => {
  it('新建口令主机：无名称输入，创建 host-owned（owner=书签 id）并绑定；库列表不显示', async () => {
    render(<App />)
    await screen.findByTestId('ledger-b5')
    fireEvent.click(screen.getByRole('button', { name: '新建主机' }))

    const form = await screen.findByRole('form', { name: '新建主机' })
    fireEvent.change(within(form).getByLabelText('名称'), { target: { value: '新建主机' } })
    fireEvent.change(within(form).getByLabelText('主机'), { target: { value: '10.0.0.20' } })
    fireEvent.change(within(form).getByLabelText('用户名'), { target: { value: 'ops' } })
    fireEvent.click(
      within(form).getByRole('radio', { name: '口令认证（随主机加密保存）' }),
    )
    expect(within(form).queryByLabelText('凭证名称')).toBeNull()
    fireEvent.change(within(form).getByLabelText('登录口令'), {
      target: { value: 's3cret' },
    })
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))

    await waitFor(() => expect(state.addCalls).toHaveLength(1))
    const added = state.addCalls[0]!
    expect(added.name).toBe('新建主机')
    expect(added.kind).toEqual({ Password: { secret: 's3cret' } })
    const upserted = state.upsertCalls.at(-1)!
    expect(added.owner_bookmark_id).toBe(upserted.id)
    expect(upserted.credential_id).toBe('owned-new')
    // 书签不携带秘密。
    expect(JSON.stringify(upserted)).not.toContain('s3cret')

    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
    await openCredentialLibrary()
    expect(document.querySelector('.cred-list')!.textContent).not.toContain('新建主机')
  })

  it('列表只显示 shared（旧数据无 scope 视为 shared），host-owned 不出现', async () => {
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    expect(screen.getByText('共享口令')).toBeTruthy()
    expect(screen.getByText('单机口令')).toBeTruthy()
    expect(screen.getByText('旧库凭证')).toBeTruthy()
    expect(screen.queryByText('host-secret')).toBeNull()
    // 共享 N 台与未使用计数仍按全量书签引用展示。
    expect(screen.getByText('2 台主机')).toBeTruthy()
    expect(screen.getByText('未使用')).toBeTruthy()
  })

  it('共享 N 台删除仍走危险确认（解除引用并删除）', async () => {
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const row = screen.getByText('共享口令').closest('.cred-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: '删除' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('该凭证被 2 台主机引用')
    fireEvent.click(within(dialog).getByRole('button', { name: '解除引用并删除' }))

    await waitFor(() => expect(state.deleteCalls).toEqual([{ id: 'shared-two' }]))
    expect(screen.queryByText('共享口令')).toBeNull()
  })
})

describe('H2b 整理单主机凭证', () => {
  it('批量确认后逐条 convert，只加 owner 绑定并刷新；成功后按钮归零', async () => {
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const organize = screen.getByRole('button', { name: '整理单主机凭证（1）' })
    expect((organize as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(organize)

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('将 1 条仅被单台主机使用的共享凭证转为随主机保存')
    expect(dialog.textContent).toContain('秘密不会复制或删除，主机绑定不变')
    fireEvent.click(within(dialog).getByRole('button', { name: '转为随主机保存（1）' }))

    await waitFor(() =>
      expect(state.convertCalls).toEqual([
        { id: 'shared-single', ownerBookmarkId: 'b3' },
      ]),
    )
    // 上行仅凭证 id 与 owner，不含名称/秘密；书签绑定不变。
    expect(Object.keys(state.convertCalls[0]!).sort()).toEqual(['id', 'ownerBookmarkId'])
    expect(await screen.findByText('已转换 1 条为随主机保存')).toBeTruthy()
    // 转换后不再出现在共享列表；按钮计数归零并禁用（幂等）。
    await waitFor(() => expect(screen.queryByText('单机口令')).toBeNull())
    const empty = screen.getByRole('button', { name: '整理单主机凭证（0）' }) as HTMLButtonElement
    expect(empty.disabled).toBe(true)
  })

  it('单条行内动作复用同一确认流程', async () => {
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const row = screen.getByText('单机口令').closest('.cred-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: '转为随主机保存' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '转为随主机保存（1）' }))

    await waitFor(() =>
      expect(state.convertCalls).toEqual([
        { id: 'shared-single', ownerBookmarkId: 'b3' },
      ]),
    )
  })

  it('部分失败：成功项刷新为随主机保存，失败项保留共享并汇总原因', async () => {
    state.bookmarks.push(bookmark('b6', '旧库主机', 'legacy'))
    state.convertFailNames.add('legacy')
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    fireEvent.click(screen.getByRole('button', { name: '整理单主机凭证（2）' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '转为随主机保存（2）' }))

    const failure = await screen.findByText(/已转换 1 条，1 条失败/)
    expect(failure.textContent).toContain('旧库凭证')
    expect(failure.textContent).toContain('convert failed')
    await waitFor(() => expect(screen.queryByText('单机口令')).toBeNull())
    // 失败项仍为共享，保留在列表；再次整理只统计剩余 1 条。
    expect(screen.getByText('旧库凭证')).toBeTruthy()
    expect(screen.getByRole('button', { name: '整理单主机凭证（1）' })).toBeTruthy()
  })
})

describe('H2b 保存后旧 host-owned 清理失败恢复', () => {
  it('表单关闭后仍保留 App 级可重试错误条，重试成功清除', async () => {
    state.cleanupFail = true
    render(<App />)
    const row = await screen.findByTestId('ledger-b4')
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }))

    const form = await screen.findByRole('form', { name: '编辑主机' })
    fireEvent.click(within(form).getByRole('radio', { name: '选择已有凭证' }))
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))

    // 书签已改为共享绑定；清理失败同时显示在表单内与 App 错误条。
    await waitFor(() =>
      expect(
        screen.getByText(/保存未完成：主机绑定已更新，但旧的本机凭证清理失败/),
      ).toBeTruthy(),
    )
    expect(state.upsertCalls.at(-1)?.credential_id).toBe('shared-two')
    expect(state.cleanupCalls).toEqual([{ bookmarkId: 'b4' }])

    // 用户关闭表单：错误条仍在，提供重试入口（不把主机恢复为已存在）。
    fireEvent.click(within(form).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('主机已保存，但旧的本机凭证清理失败')
    expect(alert.textContent).toContain('vault write failed')

    state.cleanupFail = false
    fireEvent.click(within(alert).getByRole('button', { name: '重试清理' }))
    await waitFor(() =>
      expect(state.cleanupCalls).toEqual([
        { bookmarkId: 'b4' },
        { bookmarkId: 'b4' },
      ]),
    )
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(state.credentials.some((credential) => credential.id === 'owned-1')).toBe(false)
  })
})

describe('H2b 删除主机后清理 host-owned 凭证', () => {
  async function deleteLedgerBookmark(id: string): Promise<void> {
    const row = await screen.findByTestId(`ledger-${id}`)
    fireEvent.click(within(row).getByRole('button', { name: '更多操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
  }

  it('删除主机先删书签，再清理 owned 凭证；共享凭证不删除', async () => {
    render(<App />)
    await screen.findByTestId('ledger-b4')
    await deleteLedgerBookmark('b4')

    await waitFor(() =>
      expect(state.cleanupCalls).toEqual([{ bookmarkId: 'b4' }]),
    )
    expect(state.deleteCalls).toEqual([])
    expect(state.credentials.some((credential) => credential.id === 'owned-1')).toBe(false)
    await waitFor(() => expect(screen.queryByTestId('ledger-b4')).toBeNull())
  })

  it('清理失败：书签已删除、显示可重试提示，重试成功后清除', async () => {
    state.cleanupFail = true
    render(<App />)
    await screen.findByTestId('ledger-b4')
    await deleteLedgerBookmark('b4')

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('已删除，但随主机保存的凭证清理失败')
    expect(alert.textContent).toContain('vault write failed')
    // 书签没有被恢复为已存在。
    await waitFor(() => expect(screen.queryByTestId('ledger-b4')).toBeNull())

    state.cleanupFail = false
    fireEvent.click(within(alert).getByRole('button', { name: '重试清理' }))
    await waitFor(() =>
      expect(state.cleanupCalls).toEqual([
        { bookmarkId: 'b4' },
        { bookmarkId: 'b4' },
      ]),
    )
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(state.credentials.some((credential) => credential.id === 'owned-1')).toBe(false)
  })
})