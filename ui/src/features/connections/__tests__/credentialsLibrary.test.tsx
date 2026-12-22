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
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import { useWorkspace } from '../../../stores/workspace'
import type {
  Bookmark,
  CredentialDeleteResult,
  CredentialSummary,
  VaultBindingDiagnostics,
} from '../store'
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
  /** 直接删除新建凭证（回滚）调用记录与失败注入。 */
  directDeleteCalls: string[]
  cleanupFail: boolean
  /** 按 owner 选择性失败（验证多遗留凭证互不吞掉失败提示）。 */
  cleanupFailOwners: Set<string>
  convertFailNames: Set<string>
  /** bookmarks_upsert 失败注入（新建凭证回滚路径）。 */
  upsertFail: boolean
  /** credentials_delete 失败注入（新建凭证直接回滚失败）。 */
  deleteCredentialFail: boolean
  /** credentials_add owner 冲突注入（不写入凭证）。 */
  ownerConflictFail: boolean
  /** 整理请求挂起（验证忙碌期间背板不可关闭）。 */
  convertDeferred?: Promise<void>
  /** SEC-1 Task 5 诊断与安全状态桩。 */
  vaultStatusMode: 'unlocked' | 'locked'
  vaultKeySource: 'passphrase' | 'machine' | 'none'
  vaultUpgradePending: boolean
  vaultSchemaVersion: number | null
  diagnostics: VaultBindingDiagnostics
  diagnosticsFail: boolean
  diagnosticsCalls: number
  diagnosticsHandler?: (callIndex: number) => Promise<VaultBindingDiagnostics>
  deleteMissingCalls: string[]
  deleteMissingResult?: CredentialDeleteResult
  deleteMissingFail?: string
  deleteMissingDeferred?: Promise<CredentialDeleteResult>
  cleanupInertCalls: string[][]
  cleanupInertFail?: string
  cleanupInertDeferred?: Promise<number>
  cleanupOrphanDiagCalls: number
  cleanupOrphanDiagFail?: string
  refreshFailAfterAction?: boolean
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
    directDeleteCalls: [],
    cleanupFail: false,
    cleanupFailOwners: new Set<string>(),
    convertFailNames: new Set<string>(),
    upsertFail: false,
    deleteCredentialFail: false,
    ownerConflictFail: false,
    vaultStatusMode: 'unlocked',
    vaultKeySource: 'passphrase',
    vaultUpgradePending: false,
    vaultSchemaVersion: 2,
    diagnostics: { inert_bindings: [], missing_owned: [], orphan_bindings: [] },
    diagnosticsFail: false,
    diagnosticsCalls: 0,
    deleteMissingCalls: [],
    cleanupInertCalls: [],
    cleanupOrphanDiagCalls: 0,
  }
}

let state: BackendState

function installBackend(): void {
  invokeMock.mockImplementation(async (command: string, args?: unknown) => {
    switch (command) {
      case 'vault_status':
        return {
          status: state.vaultStatusMode,
          key_source: state.vaultKeySource,
          upgrade_pending: state.vaultUpgradePending,
          schema_version: state.vaultSchemaVersion,
        }
      case 'vault_diagnose_bindings':
        state.diagnosticsCalls += 1
        if (state.diagnosticsHandler !== undefined) {
          return await state.diagnosticsHandler(state.diagnosticsCalls)
        }
        if (state.diagnosticsFail) throw new Error('vault locked')
        return state.diagnostics
      case 'vault_delete_missing_owned': {
        const { id } = args as { id: string }
        state.deleteMissingCalls.push(id)
        if (state.deleteMissingDeferred !== undefined) {
          return await state.deleteMissingDeferred
        }
        if (state.deleteMissingFail !== undefined) {
          throw new Error(state.deleteMissingFail)
        }
        const res: CredentialDeleteResult = state.deleteMissingResult ?? {
          removed: true,
          cleared_bookmarks: 1,
          status: 'deleted',
          error: null,
        }
        if (res.status === 'deleted') {
          state.credentials = state.credentials.filter((c) => c.id !== id)
          state.diagnostics = {
            ...state.diagnostics,
            missing_owned: state.diagnostics.missing_owned.filter(
              (item) => item.credential_id !== id,
            ),
          }
          if (state.refreshFailAfterAction) {
            state.diagnosticsFail = true
          }
        }
        return res
      }
      case 'vault_cleanup_inert_bindings': {
        const { ids } = args as { ids: string[] }
        state.cleanupInertCalls.push(ids)
        if (state.cleanupInertDeferred !== undefined) {
          return await state.cleanupInertDeferred
        }
        if (state.cleanupInertFail !== undefined) {
          throw new Error(state.cleanupInertFail)
        }
        const removeSet = new Set(ids)
        const removed = state.diagnostics.inert_bindings.filter((item) =>
          removeSet.has(item.credential_id),
        ).length
        state.diagnostics = {
          ...state.diagnostics,
          inert_bindings: state.diagnostics.inert_bindings.filter(
            (item) => !removeSet.has(item.credential_id),
          ),
        }
        return removed
      }
      case 'cleanup_orphan_host_bindings': {
        state.cleanupOrphanDiagCalls += 1
        if (state.cleanupOrphanDiagFail !== undefined) {
          throw new Error(state.cleanupOrphanDiagFail)
        }
        const unrefIds = new Set(
          state.diagnostics.orphan_bindings
            .filter((item) => item.referencing_bookmark_ids.length === 0)
            .map((item) => item.credential_id),
        )
        state.credentials = state.credentials.filter((c) => !unrefIds.has(c.id))
        state.diagnostics = {
          ...state.diagnostics,
          orphan_bindings: state.diagnostics.orphan_bindings.filter(
            (item) => !unrefIds.has(item.credential_id),
          ),
        }
        return unrefIds.size
      }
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
        if (state.upsertFail) throw new Error('bookmarks write failed')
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
        if (state.ownerConflictFail) {
          throw new Error('host owner is already bound to another credential')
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
        if (state.cleanupFail || state.cleanupFailOwners.has(bookmarkId)) {
          throw new Error('vault write failed')
        }
        const owned = state.credentials.find(
          (credential) => credential.owner_bookmark_id === bookmarkId,
        )
        if (owned === undefined) return false
        state.credentials = state.credentials.filter(
          (credential) => credential.id !== owned.id,
        )
        return true
      }
      case 'credentials_delete': {
        const { id } = args as { id: string }
        state.directDeleteCalls.push(id)
        if (state.deleteCredentialFail) throw new Error('delete failed')
        state.credentials = state.credentials.filter((credential) => credential.id !== id)
        return undefined
      }
      case 'credentials_convert_to_host': {
        const { id, ownerBookmarkId } = args as {
          id: string
          ownerBookmarkId: string
        }
        state.convertCalls.push({ id, ownerBookmarkId })
        if (state.convertDeferred !== undefined) await state.convertDeferred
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

  it('整理进行中：点击背板不关闭凭证库（不可中断操作）', async () => {
    let release!: () => void
    state.convertDeferred = new Promise<void>((resolve) => {
      release = resolve
    })
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    fireEvent.click(screen.getByRole('button', { name: '整理单主机凭证（1）' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '转为随主机保存（1）' }))
    await waitFor(() => expect(state.convertCalls).toHaveLength(1))

    const backdrop = document.querySelector('.overlay-backdrop') as HTMLElement
    fireEvent.mouseDown(backdrop)
    fireEvent.mouseUp(backdrop)
    expect(screen.getByRole('heading', { name: '凭证库' })).toBeTruthy()

    release()
    expect(await screen.findByText('已转换 1 条为随主机保存')).toBeTruthy()
  })

  it('目标主机有孤儿 owned：转换前先清理，再成功转换', async () => {
    state.credentials.push({
      id: 'owned-b3',
      name: '上次整理遗留',
      kind: 'password',
      scope: 'host',
      owner_bookmark_id: 'b3',
    })
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    fireEvent.click(screen.getByRole('button', { name: '整理单主机凭证（1）' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '转为随主机保存（1）' }))

    await waitFor(() =>
      expect(state.convertCalls).toEqual([
        { id: 'shared-single', ownerBookmarkId: 'b3' },
      ]),
    )
    expect(state.cleanupCalls).toEqual([{ bookmarkId: 'b3' }])
    expect(state.credentials.some((credential) => credential.id === 'owned-b3')).toBe(false)
    expect(await screen.findByText('已转换 1 条为随主机保存')).toBeTruthy()
  })

  it('目标主机已有仍被引用的 owned：跳过转换并给出中文原因', async () => {
    state.credentials.push({
      id: 'owned-b3',
      name: '合法随主机凭证',
      kind: 'password',
      scope: 'host',
      owner_bookmark_id: 'b3',
    })
    // 遗留跨主机引用（异常数据）：owned 仍被 b6 引用，不能当作孤儿清理。
    state.bookmarks.push(bookmark('b6', '旁路主机', 'owned-b3'))
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    fireEvent.click(screen.getByRole('button', { name: '整理单主机凭证（1）' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '转为随主机保存（1）' }))

    const notice = await screen.findByText(/跳过：.*该主机已有随主机凭证/)
    expect(notice.textContent).toContain('单机口令')
    expect(notice.textContent).not.toContain('host owner')
    expect(state.convertCalls).toEqual([])
    expect(state.cleanupCalls).toEqual([])
    // 共享凭证保持原状，按钮仍可再次整理。
    expect(screen.getByText('单机口令')).toBeTruthy()
  })
})

describe('H2b 凭证库遗留随主机凭证清理入口', () => {
  function orphanSummary(id: string, name: string, owner: string): CredentialSummary {
    return { id, name, kind: 'password', scope: 'host', owner_bookmark_id: owner }
  }

  function rowOf(name: string): HTMLElement {
    return screen.getByText(name).closest('.cred-row') as HTMLElement
  }

  function confirmCleanup(): void {
    const dialog = screen.getByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清理遗留凭证' }))
  }

  it('清理动作默认可见（orphan 行类 + CSS），共享凭证行保持 hover 语义', async () => {
    state.credentials.push(orphanSummary('owned-orphan', '遗留秘密', 'b5'))
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const orphanRow = rowOf('遗留秘密')
    expect(orphanRow.className).toContain('cred-row-orphan')
    // 默认态即可见/可 Tab：动作在 orphan 行内始终渲染，不依赖 hover。
    expect(within(orphanRow).getByRole('button', { name: '清理遗留凭证' })).toBeTruthy()
    // 共享凭证行不带 orphan 类：编辑/删除仍由 .row-actions hover 规则控制。
    expect(rowOf('共享口令').className).not.toContain('cred-row-orphan')

    const css = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
      'utf-8',
    ).replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/\.cred-row-orphan \.row-actions \{ visibility: visible; \}/)
  })

  it('点击清理只打开确认：含名称与不可恢复说明、危险样式、初始焦点取消', async () => {
    state.credentials.push(orphanSummary('owned-orphan', '遗留秘密', 'b5'))
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    fireEvent.click(
      within(rowOf('遗留秘密')).getByRole('button', { name: '清理遗留凭证' }),
    )
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('凭证「遗留秘密」已无任何主机引用，清理后不可恢复')
    // 仅打开确认，尚未执行清理。
    expect(state.cleanupCalls).toEqual([])
    expect(screen.getByText('遗留秘密')).toBeTruthy()
    // danger 主按钮 + 初始焦点在取消（破坏性动作默认不触发）。
    const confirm = within(dialog).getByRole('button', { name: '清理遗留凭证' })
    expect(confirm.className).toContain('btn-danger')
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: '取消' }),
    )
  })

  it('取消 / Esc / 点击背板均不执行清理', async () => {
    state.credentials.push(orphanSummary('owned-orphan', '遗留秘密', 'b5'))
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()
    const action = within(rowOf('遗留秘密')).getByRole('button', { name: '清理遗留凭证' })

    // 取消按钮。
    fireEvent.click(action)
    let dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

    // Esc（window 级取消）。
    fireEvent.click(action)
    dialog = await screen.findByRole('alertdialog')
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

    // 点击确认框背板：不关闭、不执行。
    fireEvent.click(action)
    dialog = await screen.findByRole('alertdialog')
    const backdrops = document.querySelectorAll('.overlay-backdrop')
    const backdrop = backdrops[backdrops.length - 1] as HTMLElement
    fireEvent.mouseDown(backdrop)
    fireEvent.mouseUp(backdrop)
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    expect(state.cleanupCalls).toEqual([])
    expect(screen.getByText('遗留秘密')).toBeTruthy()
  })

  it('确认后按 owner 执行清理并刷新，成功后条目消失', async () => {
    state.credentials.push(orphanSummary('owned-orphan', '遗留秘密', 'b5'))
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    fireEvent.click(
      within(rowOf('遗留秘密')).getByRole('button', { name: '清理遗留凭证' }),
    )
    await screen.findByRole('alertdialog')
    confirmCleanup()

    await waitFor(() => expect(state.cleanupCalls).toEqual([{ bookmarkId: 'b5' }]))
    await waitFor(() => expect(screen.queryByText('遗留秘密')).toBeNull())
    expect(screen.queryByText('遗留随主机凭证')).toBeNull()
  })

  it('多个遗留凭证逐条确认；失败提示在确认关闭后可见且不影响其他条目', async () => {
    state.credentials.push(orphanSummary('owned-orphan-1', '遗留一号', 'b5'))
    state.credentials.push(orphanSummary('owned-orphan-2', '遗留二号', 'gone-2'))
    state.cleanupFailOwners.add('b5')
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    // 确认文案与所点行的 owner 对象一致，不混入其他遗留凭证。
    fireEvent.click(
      within(rowOf('遗留一号')).getByRole('button', { name: '清理遗留凭证' }),
    )
    const firstDialog = await screen.findByRole('alertdialog')
    expect(firstDialog.textContent).toContain('凭证「遗留一号」')
    expect(firstDialog.textContent).not.toContain('遗留二号')
    confirmCleanup()

    const failure = await screen.findByText(
      /清理遗留随主机凭证「遗留一号」失败：vault write failed/,
    )
    // 确认框已关闭，失败提示不被吞掉；两条遗留凭证均仍在。
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(failure.textContent).toContain('遗留一号')
    expect(screen.getByText('遗留一号')).toBeTruthy()
    expect(screen.getByText('遗留二号')).toBeTruthy()

    // 另一条独立清理成功，失败条目保持原状。
    fireEvent.click(
      within(rowOf('遗留二号')).getByRole('button', { name: '清理遗留凭证' }),
    )
    const secondDialog = await screen.findByRole('alertdialog')
    expect(secondDialog.textContent).toContain('凭证「遗留二号」')
    confirmCleanup()
    await waitFor(() =>
      expect(state.cleanupCalls).toEqual([
        { bookmarkId: 'b5' },
        { bookmarkId: 'gone-2' },
      ]),
    )
    await waitFor(() => expect(screen.queryByText('遗留二号')).toBeNull())
    expect(screen.getByText('遗留一号')).toBeTruthy()
  })

  it('清理失败：凭证库内显示本地化错误，不静默丢失', async () => {
    state.credentials.push(orphanSummary('owned-orphan', '遗留秘密', 'b5'))
    state.cleanupFail = true
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    fireEvent.click(
      within(rowOf('遗留秘密')).getByRole('button', { name: '清理遗留凭证' }),
    )
    await screen.findByRole('alertdialog')
    confirmCleanup()
    expect(
      await screen.findByText(/清理遗留随主机凭证「遗留秘密」失败：vault write failed/),
    ).toBeTruthy()
    expect(screen.getByText('遗留秘密')).toBeTruthy()
  })
})

describe('H2b 保存后旧 host-owned 清理失败恢复', () => {
  it('phase=saved：主机已保存但旧凭证清理失败，自动关闭表单并只保留顶部重试条', async () => {
    state.cleanupFail = true
    render(<App />)
    const row = await screen.findByTestId('ledger-b4')
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }))

    const form = await screen.findByRole('form', { name: '编辑主机' })
    fireEvent.click(within(form).getByRole('radio', { name: '选择已有凭证' }))
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))

    // 书签已改为共享绑定；phase=saved 关闭表单，避免继续显示旧绑定。
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('主机已保存，但旧的本机凭证清理失败')
    expect(alert.textContent).toContain('vault write failed')
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
    expect(state.upsertCalls.at(-1)?.credential_id).toBe('shared-two')
    expect(state.cleanupCalls).toEqual([{ bookmarkId: 'b4' }])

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

  it('回滚直接删除失败但 owner 清理成功：上抛原始保存错误，不保留 App 错误条', async () => {
    state.upsertFail = true
    state.deleteCredentialFail = true
    render(<App />)
    await screen.findByTestId('ledger-b5')
    fireEvent.click(screen.getByRole('button', { name: '新建主机' }))

    const form = await screen.findByRole('form', { name: '新建主机' })
    fireEvent.change(within(form).getByLabelText('名称'), { target: { value: '清理成功主机' } })
    fireEvent.change(within(form).getByLabelText('主机'), { target: { value: '10.0.0.32' } })
    fireEvent.change(within(form).getByLabelText('用户名'), { target: { value: 'ops' } })
    fireEvent.click(within(form).getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(within(form).getByLabelText('登录口令'), {
      target: { value: 's3cret' },
    })
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))

    // 原始 upsert 错误可见；直接删除 + 二次 owner 清理后无遗留 owned。
    expect(await screen.findByText('保存未完成：bookmarks write failed')).toBeTruthy()
    expect(document.querySelector('.app-error-bar')).toBeNull()
    expect(state.directDeleteCalls).toEqual(['owned-new'])
    expect(state.cleanupCalls).toEqual([{ bookmarkId: expect.any(String) }])
    expect(state.credentials.some((credential) => credential.id === 'owned-new')).toBe(false)
  })

  it('phase=rollback：保存失败且两次清理都失败，表单保持并显示准确文案；重试清理可恢复', async () => {
    state.upsertFail = true
    state.deleteCredentialFail = true
    state.cleanupFail = true
    render(<App />)
    await screen.findByTestId('ledger-b5')
    fireEvent.click(screen.getByRole('button', { name: '新建主机' }))

    const form = await screen.findByRole('form', { name: '新建主机' })
    fireEvent.change(within(form).getByLabelText('名称'), { target: { value: '回滚主机' } })
    fireEvent.change(within(form).getByLabelText('主机'), { target: { value: '10.0.0.30' } })
    fireEvent.change(within(form).getByLabelText('用户名'), { target: { value: 'ops' } })
    fireEvent.click(within(form).getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(within(form).getByLabelText('登录口令'), {
      target: { value: 's3cret' },
    })
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))

    // 表单错误行：书签保存失败 + 新建凭证清理失败（不再出现“保留为未使用”）。
    expect(
      await screen.findByText(/保存未完成：主机保存失败，本次新建的随主机凭证也未能清理/),
    ).toBeTruthy()
    expect(screen.queryByText(/已保留为未使用/)).toBeNull()
    // 表单保持打开；App 顶部同时给出 rollback 专用错误条。
    expect(screen.getByRole('form')).toBeTruthy()
    expect(screen.getByText(/主机保存失败，且本次新建的随主机凭证清理失败/)).toBeTruthy()
    expect(state.directDeleteCalls).toEqual(['owned-new'])
    expect(state.cleanupCalls).toEqual([{ bookmarkId: expect.any(String) }])

    // 关闭表单后重试清理：owned 凭证被真正删除，错误条消失。
    state.cleanupFail = false
    fireEvent.click(within(form).getByRole('button', { name: '取消' }))
    const alert = await screen.findByRole('alert')
    fireEvent.click(within(alert).getByRole('button', { name: '重试清理' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(state.credentials.some((credential) => credential.id === 'owned-new')).toBe(false)
  })

  it('保存前孤儿清理失败：表单保留说明；关闭后顶部“未保存”错误条可重试清理', async () => {
    state.credentials.push({
      id: 'owned-b5',
      name: '回滚遗留',
      kind: 'password',
      scope: 'host',
      owner_bookmark_id: 'b5',
    })
    state.cleanupFail = true
    render(<App />)
    const row = await screen.findByTestId('ledger-b5')
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }))

    const form = await screen.findByRole('form', { name: '编辑主机' })
    fireEvent.click(within(form).getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(within(form).getByLabelText('登录口令'), {
      target: { value: 's3cret' },
    })
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))

    // 表单内仍保留可操作说明；未创建新凭证、书签未保存。
    expect(
      await screen.findByText(
        /本机存在上次保存遗留的随主机凭证，清理失败：vault write failed/,
      ),
    ).toBeTruthy()
    expect(state.addCalls).toHaveLength(0)
    expect(state.upsertCalls).toHaveLength(0)
    expect(screen.getByRole('form')).toBeTruthy()

    // App 顶部错误条使用“未保存”语义，不得误写“主机已保存”。
    const bar = document.querySelector('.app-error-bar') as HTMLElement
    expect(bar).toBeTruthy()
    expect(bar.textContent).toContain('主机尚未保存')
    expect(bar.textContent).not.toContain('已保存')
    expect(within(bar).getByRole('button', { name: '重试清理' })).toBeTruthy()

    // 关闭表单后入口仍在；重试成功清除错误条并删除遗留凭证。
    fireEvent.click(within(form).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
    expect(document.querySelector('.app-error-bar')).toBeTruthy()

    state.cleanupFail = false
    fireEvent.click(within(bar).getByRole('button', { name: '重试清理' }))
    await waitFor(() =>
      expect(state.cleanupCalls).toEqual([
        { bookmarkId: 'b5' },
        { bookmarkId: 'b5' },
      ]),
    )
    await waitFor(() => expect(document.querySelector('.app-error-bar')).toBeNull())
    expect(state.credentials.some((credential) => credential.id === 'owned-b5')).toBe(false)
  })

  it('I2：本机遗留孤儿 owned 清理失败不继续保存；再次保存清理成功后正常新建', async () => {
    state.credentials.push({
      id: 'owned-b5',
      name: '回滚遗留',
      kind: 'password',
      scope: 'host',
      owner_bookmark_id: 'b5',
    })
    state.cleanupFail = true
    render(<App />)
    const row = await screen.findByTestId('ledger-b5')
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }))

    const form = await screen.findByRole('form', { name: '编辑主机' })
    fireEvent.click(within(form).getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(within(form).getByLabelText('登录口令'), {
      target: { value: 's3cret' },
    })
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))

    expect(
      await screen.findByText(
        /本机存在上次保存遗留的随主机凭证，清理失败：vault write failed/,
      ),
    ).toBeTruthy()
    expect(state.addCalls).toHaveLength(0)
    expect(state.cleanupCalls).toEqual([{ bookmarkId: 'b5' }])

    // 恢复后再次保存：先清孤儿，再新建 owner=b5 的凭证并绑定。
    state.cleanupFail = false
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())
    expect(state.cleanupCalls).toEqual([
      { bookmarkId: 'b5' },
      { bookmarkId: 'b5' },
    ])
    expect(state.addCalls).toHaveLength(1)
    expect(state.addCalls[0]!.owner_bookmark_id).toBe('b5')
    expect(state.credentials.some((credential) => credential.id === 'owned-b5')).toBe(false)
  })

  it('owner 冲突重试仍失败：表单显示本地化说明，关闭后顶部错误条可重试清理', async () => {
    state.ownerConflictFail = true
    render(<App />)
    await screen.findByTestId('ledger-b5')
    fireEvent.click(screen.getByRole('button', { name: '新建主机' }))

    const form = await screen.findByRole('form', { name: '新建主机' })
    fireEvent.change(within(form).getByLabelText('名称'), { target: { value: '冲突主机' } })
    fireEvent.change(within(form).getByLabelText('主机'), { target: { value: '10.0.0.31' } })
    fireEvent.change(within(form).getByLabelText('用户名'), { target: { value: 'ops' } })
    fireEvent.click(within(form).getByRole('radio', { name: '口令认证（随主机加密保存）' }))
    fireEvent.change(within(form).getByLabelText('登录口令'), {
      target: { value: 's3cret' },
    })
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))

    const error = await screen.findByText(/本机的随主机凭证绑定仍被占用，无法新建/)
    expect(error.textContent).not.toContain('host owner')
    expect(state.addCalls).toHaveLength(0)
    expect(state.cleanupCalls).toHaveLength(1)

    // 主机未保存：顶部错误条不得写成“已保存”，且提供重试清理入口。
    const bar = document.querySelector('.app-error-bar') as HTMLElement
    expect(bar).toBeTruthy()
    expect(bar.textContent).toContain('主机尚未保存')
    expect(bar.textContent).not.toContain('已保存')
    fireEvent.click(within(form).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())

    fireEvent.click(within(bar).getByRole('button', { name: '重试清理' }))
    await waitFor(() => expect(state.cleanupCalls).toHaveLength(2))
    await waitFor(() => expect(document.querySelector('.app-error-bar')).toBeNull())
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

  it('多台主机清理失败同时保留，不互相覆盖；逐条重试后分别清除', async () => {
    state.bookmarks.push(bookmark('b7', '第二台主机', 'owned-2'))
    state.credentials.push({
      id: 'owned-2',
      name: 'host-secret-2',
      kind: 'password',
      scope: 'host',
      owner_bookmark_id: 'b7',
    })
    state.cleanupFail = true
    render(<App />)
    await screen.findByTestId('ledger-b4')
    await deleteLedgerBookmark('b4')
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1))
    await deleteLedgerBookmark('b7')
    await waitFor(() => expect(state.cleanupCalls).toHaveLength(2))

    const alerts = await screen.findAllByRole('alert')
    expect(alerts).toHaveLength(2)
    expect(alerts.map((item) => item.textContent).join('\n')).toContain('host-owned 主机')
    expect(alerts.map((item) => item.textContent).join('\n')).toContain('第二台主机')

    state.cleanupFail = false
    fireEvent.click(within(alerts[0]!).getByRole('button', { name: '重试清理' }))
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1))
    const remaining = screen.getByRole('alert')
    expect(remaining.textContent).toContain('第二台主机')
    fireEvent.click(within(remaining).getByRole('button', { name: '重试清理' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(state.credentials.some((credential) => credential.id === 'owned-1')).toBe(false)
    expect(state.credentials.some((credential) => credential.id === 'owned-2')).toBe(false)
  })
})

describe('U7（SEC-1 Task 5）：绑定异常诊断与清理确认', () => {
  it('打开凭证库自动调用 vault_diagnose_bindings 并展示三类诊断（不露目标/秘密）', async () => {
    state.diagnostics = {
      missing_owned: [
        {
          credential_id: 'miss-1111-2222-3333',
          name: '缺失凭证甲',
          referencing_bookmark_ids: ['b1', 'b2'],
        },
      ],
      inert_bindings: [
        {
          credential_id: 'inert-aaaa-bbbb-cccc',
          owner_bookmark_id: 'owner-9999-8888',
          kind: 'inert_binding',
        },
        {
          credential_id: 'inert-dddd-eeee-ffff',
          owner_bookmark_id: null,
          kind: 'inert_marker',
        },
      ],
      orphan_bindings: [
        {
          credential_id: 'orph-1111-2222',
          owner_bookmark_id: 'gone-owner-1',
          owner_exists: false,
          referencing_bookmark_ids: [],
        },
        {
          credential_id: 'orph-3333-4444',
          owner_bookmark_id: 'b4',
          owner_exists: true,
          referencing_bookmark_ids: ['b4'],
        },
      ],
    }
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const diag = await screen.findByTestId('binding-diagnostics')
    expect(state.diagnosticsCalls).toBeGreaterThanOrEqual(1)
    expect(diag.textContent).toContain('缺失凭证甲')
    expect(diag.textContent).toContain('2 台主机')
    expect(diag.textContent).toContain('vault.json.bak-sec1-')
    expect(diag.textContent).toContain('残留绑定')
    expect(diag.textContent).toContain('残留标记')
    expect(diag.textContent).toContain('inert-aa')
    expect(diag.textContent).toContain('inert-dd')
    expect(diag.textContent).toContain('orph-111')
    expect(diag.textContent).toContain('orph-333')
    // 不暴露目标值或秘密字段。
    expect(diag.textContent).not.toContain('10.0.0.8')
    // 动作按钮复用 .cred-row-orphan-actions .row-btn。
    expect(diag.querySelectorAll('.cred-row-orphan-actions .row-btn').length).toBeGreaterThanOrEqual(2)
  })

  it('missing_owned：取消/Esc 不删除且不关凭证库；确认后调 vault_delete_missing_owned 并刷新', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    const confirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => false)
    const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => null)
    try {
      state.credentials.push({
        id: 'miss-1',
        name: '缺失绑定密钥',
        kind: 'key',
        scope: 'host',
        owner_bookmark_id: null,
        binding_state: 'missing',
        bound_target: null,
      })
      state.diagnostics = {
        missing_owned: [
          {
            credential_id: 'miss-1',
            name: '缺失绑定密钥',
            referencing_bookmark_ids: ['b1'],
          },
        ],
        inert_bindings: [],
        orphan_bindings: [],
      }
      render(<App />)
      await screen.findByTestId('ledger-b5')
      await openCredentialLibrary()

      const section = await screen.findByTestId('missing-owned-section')
      const delBtn = within(section).getByRole('button', { name: '删除凭证' })
      delBtn.focus()
      fireEvent.click(delBtn)

      const dialog = await screen.findByRole('alertdialog')
      expect(dialog.textContent).toContain('vault.json.bak-missing-')
      expect(dialog.textContent).toContain('1 台主机')
      expect(dialog.textContent).toMatch(/不可撤销|无法撤销/)
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))

      // Esc 关闭确认框，不关闭凭证库、不调用删除，并回焦触发按钮。
      fireEvent.keyDown(window, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      expect(screen.getByRole('dialog', { name: '凭证库' })).toBeTruthy()
      expect(state.deleteMissingCalls).toEqual([])
      expect(document.activeElement).toBe(delBtn)

      // 点击取消同样不调用删除并回焦触发按钮。
      fireEvent.click(delBtn)
      const dialog2 = await screen.findByRole('alertdialog')
      fireEvent.click(within(dialog2).getByRole('button', { name: '取消' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      expect(state.deleteMissingCalls).toEqual([])
      expect(document.activeElement).toBe(delBtn)

      // 确认执行删除并刷新。
      fireEvent.click(delBtn)
      const dialog3 = await screen.findByRole('alertdialog')
      fireEvent.click(within(dialog3).getByRole('button', { name: '删除凭证' }))
      await waitFor(() => expect(state.deleteMissingCalls).toEqual(['miss-1']))
      await waitFor(() => expect(screen.queryByTestId('missing-owned-section')).toBeNull())
      expect(alertSpy).not.toHaveBeenCalled()
      expect(confirmSpy).not.toHaveBeenCalled()
      expect(promptSpy).not.toHaveBeenCalled()
    } finally {
      alertSpy.mockRestore()
      confirmSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })

  it('missing_owned 两阶段失败与异常：覆写 ReferencesClearedDeleteFailed / ReferencesNotCleared / 备份失败不吞错', async () => {
    state.diagnostics = {
      missing_owned: [
        { credential_id: 'miss-1', name: '缺失凭证一', referencing_bookmark_ids: ['b1', 'b2'] },
      ],
      inert_bindings: [],
      orphan_bindings: [],
    }
    state.deleteMissingResult = {
      removed: false,
      cleared_bookmarks: 2,
      status: 'references_cleared_delete_failed',
      error: 'vault write failed',
    }
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const trigger = async () => {
      const section = await screen.findByTestId('missing-owned-section')
      fireEvent.click(within(section).getByRole('button', { name: '删除凭证' }))
      const dialog = await screen.findByRole('alertdialog')
      fireEvent.click(within(dialog).getByRole('button', { name: '删除凭证' }))
    }

    await trigger()
    const alert1 = await screen.findByTestId('diagnostics-action-error')
    expect(alert1.textContent).toContain('引用已解除（2 台主机）')
    expect(alert1.textContent).toContain('vault write failed')

    // ReferencesNotCleared
    state.deleteMissingResult = {
      removed: false,
      cleared_bookmarks: 0,
      status: 'references_not_cleared',
      error: 'bookmarks write failed',
    }
    await trigger()
    await waitFor(() =>
      expect(screen.getByTestId('diagnostics-action-error').textContent).toContain(
        'bookmarks write failed',
      ),
    )

    // 抛错（例如备份失败或锁回）且后续刷新也失败时，动作错误仍可见不被吞掉。
    state.deleteMissingResult = undefined
    state.deleteMissingFail = 'backup failed: disk full'
    state.diagnosticsFail = true
    await trigger()
    await waitFor(() =>
      expect(screen.getByTestId('diagnostics-action-error').textContent).toContain(
        'backup failed: disk full',
      ),
    )
    expect(screen.getByTestId('diagnostics-load-error')).toBeTruthy()
  })

  it('inert_bindings：取消不调用；确认调 vault_cleanup_inert_bindings(ids) 并刷新；失败保留错误与重试', async () => {
    state.diagnostics = {
      missing_owned: [],
      inert_bindings: [
        { credential_id: 'inert-1', owner_bookmark_id: 'o-1', kind: 'inert_binding' },
        { credential_id: 'inert-2', owner_bookmark_id: null, kind: 'inert_marker' },
      ],
      orphan_bindings: [],
    }
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const section = await screen.findByTestId('inert-bindings-section')
    const cleanBtn = within(section).getByRole('button', { name: '清理惰性记录' })
    fireEvent.click(cleanBtn)
    let dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('vault.json.bak-inert-')
    expect(dialog.textContent).toContain('2')
    expect(dialog.textContent).toContain('不影响')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(state.cleanupInertCalls).toEqual([])

    // 先注入失败，确认保留错误条。
    state.cleanupInertFail = 'bak-inert failed'
    fireEvent.click(cleanBtn)
    dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清理惰性记录' }))
    await waitFor(() =>
      expect(screen.getByTestId('diagnostics-action-error').textContent).toContain(
        'bak-inert failed',
      ),
    )
    expect(screen.getByTestId('inert-bindings-section')).toBeTruthy()

    // 解除失败后重试成功并刷新清空区域。
    state.cleanupInertFail = undefined
    fireEvent.click(cleanBtn)
    dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清理惰性记录' }))
    await waitFor(() =>
      expect(state.cleanupInertCalls).toEqual([
        ['inert-1', 'inert-2'],
        ['inert-1', 'inert-2'],
      ]),
    )
    await waitFor(() => expect(screen.queryByTestId('inert-bindings-section')).toBeNull())
  })

  it('orphan_bindings：无引用条目经确认调 cleanup_orphan_host_bindings 并刷新', async () => {
    state.diagnostics = {
      missing_owned: [],
      inert_bindings: [],
      orphan_bindings: [
        {
          credential_id: 'orph-free',
          owner_bookmark_id: 'gone-owner',
          owner_exists: false,
          referencing_bookmark_ids: [],
        },
        {
          credential_id: 'orph-ref',
          owner_bookmark_id: 'b4',
          owner_exists: true,
          referencing_bookmark_ids: ['b4'],
        },
      ],
    }
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const section = await screen.findByTestId('orphan-bindings-section')
    const cleanBtn = within(section).getByRole('button', { name: '清理全部孤儿绑定（1）' })
    fireEvent.click(cleanBtn)
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('1 条无任何主机引用')
    fireEvent.click(within(dialog).getByRole('button', { name: '清理全部孤儿绑定（1）' }))

    await waitFor(() => expect(state.cleanupOrphanDiagCalls).toBe(1))
    await waitFor(() => expect(section.textContent).not.toContain('orph-fre'))
    expect(section.textContent).toContain('orph-ref')
    expect(section.textContent).toContain('仍被主机引用')
  })

  it('diagnostics 乱序竞态：晚到的旧结果不覆盖新结果', async () => {
    let resolveFirst!: (value: VaultBindingDiagnostics) => void
    state.diagnosticsHandler = (callIndex) => {
      if (callIndex === 1) {
        return new Promise<VaultBindingDiagnostics>((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve({
        missing_owned: [],
        inert_bindings: [{ credential_id: 'fresh-new', owner_bookmark_id: null, kind: 'inert_marker' }],
        orphan_bindings: [],
      })
    }
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()
    await waitFor(() => expect(state.diagnosticsCalls).toBe(1))

    // 关闭并重开凭证库发起第 2 次诊断请求，且第 2 次先返回。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '凭证库' })).toBeNull())
    await openCredentialLibrary()
    await waitFor(() => expect(state.diagnosticsCalls).toBe(2))
    expect((await screen.findByTestId('inert-bindings-section')).textContent).toContain('fresh-new')

    // 晚到的第 1 次结果不得覆盖新结果。
    resolveFirst({
      missing_owned: [],
      inert_bindings: [{ credential_id: 'stale-old', owner_bookmark_id: null, kind: 'inert_binding' }],
      orphan_bindings: [],
    })
    await waitFor(() => expect(screen.getByTestId('inert-bindings-section').textContent).toContain('fresh-new'))
    expect(screen.getByTestId('inert-bindings-section').textContent).not.toContain('stale-old')
  })

  it('回滚锁回：re-unlock 错误附重解锁提示，且 status 变为 locked 时切回解锁层并清脏态', async () => {
    state.diagnostics = {
      missing_owned: [
        { credential_id: 'miss-lock', name: '锁回测试凭证', referencing_bookmark_ids: [] },
      ],
      inert_bindings: [],
      orphan_bindings: [],
    }
    state.deleteMissingFail = 'rollback failed: please re-unlock the vault'
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    // 先保持 unlocked，确认 re-unlock / rollback failed 命中重解锁提示。
    const section = await screen.findByTestId('missing-owned-section')
    fireEvent.click(within(section).getByRole('button', { name: '删除凭证' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除凭证' }))
    const err = await screen.findByTestId('diagnostics-action-error')
    expect(err.textContent).toContain('re-unlock the vault')
    expect(err.textContent).toContain('重新解锁后重试')

    // 模拟后端锁回：再次执行刷新时 vault_status 返回 locked，应立即切回解锁层并展示自动锁定提示。
    state.vaultStatusMode = 'locked'
    fireEvent.click(within(section).getByRole('button', { name: '删除凭证' }))
    const dialog2 = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog2).getByRole('button', { name: '删除凭证' }))
    const notice = await screen.findByTestId('vault-auto-locked-notice')
    expect(notice.getAttribute('role')).toBe('alert')
    expect(notice.textContent).toContain('自动锁定')
    expect(screen.queryByRole('dialog', { name: '凭证库' })).toBeNull()
  })

  it('诊断加载失败显示可重试错误；点击重试后恢复', async () => {
    state.diagnosticsFail = true
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const err = await screen.findByTestId('diagnostics-load-error')
    expect(err.getAttribute('role')).toBe('alert')
    expect(err.textContent).toContain('vault locked')

    state.diagnosticsFail = false
    state.diagnostics = {
      missing_owned: [],
      inert_bindings: [{ credential_id: 'inert-retry', owner_bookmark_id: null, kind: 'inert_marker' }],
      orphan_bindings: [],
    }
    fireEvent.click(within(err).getByRole('button', { name: '重试诊断' }))
    expect(await screen.findByTestId('inert-bindings-section')).toBeTruthy()
    expect(screen.queryByTestId('diagnostics-load-error')).toBeNull()
  })

  it('清理忙碌期间：Escape 与点击背板不关闭凭证库', async () => {
    let release!: (value: number) => void
    state.cleanupInertDeferred = new Promise<number>((resolve) => {
      release = resolve
    })
    state.diagnostics = {
      missing_owned: [],
      inert_bindings: [{ credential_id: 'inert-busy', owner_bookmark_id: null, kind: 'inert_marker' }],
      orphan_bindings: [],
    }
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const section = await screen.findByTestId('inert-bindings-section')
    fireEvent.click(within(section).getByRole('button', { name: '清理惰性记录' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清理惰性记录' }))
    await waitFor(() => expect(state.cleanupInertCalls).toHaveLength(1))

    fireEvent.keyDown(window, { key: 'Escape' })
    const backdrop = document.querySelector('.overlay-backdrop') as HTMLElement
    fireEvent.mouseDown(backdrop)
    fireEvent.mouseUp(backdrop)
    expect(screen.getByRole('dialog', { name: '凭证库' })).toBeTruthy()

    // 忙碌期间共享凭证行 3 个按钮均须 disabled。
    const singleRow = screen.getByText('单机口令').closest('.cred-row') as HTMLElement
    expect((within(singleRow).getByRole('button', { name: '转为随主机保存' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(singleRow).getByRole('button', { name: '编辑' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(singleRow).getByRole('button', { name: '删除' }) as HTMLButtonElement).disabled).toBe(true)

    release(1)
    await waitFor(() => expect(state.diagnosticsCalls).toBeGreaterThanOrEqual(2))
  })
})

describe('U12（SEC-1 Task 5）：v1 升级提示与 D8 机器库警示', () => {
  it('upgrade_pending === true 时在凭证库顶部显示备份与单向升级警示；变为 false 刷新后自动隐藏', async () => {
    state.vaultUpgradePending = true
    state.vaultSchemaVersion = 1
    state.diagnostics = {
      missing_owned: [],
      inert_bindings: [{ credential_id: 'inert-up', owner_bookmark_id: null, kind: 'inert_marker' }],
      orphan_bindings: [],
    }
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const banner = await screen.findByTestId('credentials-upgrade-warning')
    expect(banner.textContent).toContain('vault.json.bak-sec1-')
    expect(banner.textContent).toContain('v2')
    expect(banner.textContent).toMatch(/旧版|旧版本/)
    expect(banner.textContent).toContain('修改主口令')

    // 模拟一次凭证库写入（清理惰性记录）将磁盘升级为 v2，刷新后原地隐藏警示。
    state.vaultUpgradePending = false
    state.vaultSchemaVersion = 2
    const section = await screen.findByTestId('inert-bindings-section')
    fireEvent.click(within(section).getByRole('button', { name: '清理惰性记录' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清理惰性记录' }))
    await waitFor(() => expect(screen.queryByTestId('credentials-upgrade-warning')).toBeNull())
  })

  it('key_source === machine 时在凭证库显示 DPAPI 警示并直达设置页安全分区；passphrase/none 不显示', async () => {
    state.vaultKeySource = 'machine'
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    const banner = await screen.findByTestId('credentials-machine-warning')
    expect(banner.textContent).toContain('DPAPI')
    expect(banner.textContent).toMatch(/同一 Windows 账户|同账户/)
    fireEvent.click(within(banner).getByTestId('credentials-go-set-master'))
    expect(await screen.findByTestId('settings-section-security')).toBeTruthy()
    expect(await screen.findByTestId('settings-machine-warning')).toBeTruthy()
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('settings-set-master')),
    )
  })

  it.each(['passphrase', 'none'] as const)('key_source === %s 时凭证库不显示 DPAPI 警示', async (source) => {
    state.vaultKeySource = source
    render(<App />)
    await screen.findByTestId('ledger-b5')
    await openCredentialLibrary()

    expect(screen.queryByTestId('credentials-machine-warning')).toBeNull()
  })

  it('CSS 令牌检查：新增安全提示、诊断与按钮样式无硬编码色值且支持窄栏换行', () => {
    const css = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
      'utf-8',
    ).replace(/\/\*[\s\S]*?\*\//g, '')
    const sec1Start = css.indexOf('.cred-security-banner')
    const orphanStart = css.indexOf('.cred-row-orphan-actions')
    expect(sec1Start).toBeGreaterThan(-1)
    expect(orphanStart).toBeGreaterThan(-1)
    const sec1Block = css.slice(sec1Start)
    const orphanBlock = css.slice(orphanStart, css.indexOf('}', orphanStart) + 1)
    expect(sec1Block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(sec1Block).toContain('overflow-wrap: anywhere')
    expect(orphanBlock).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })
})