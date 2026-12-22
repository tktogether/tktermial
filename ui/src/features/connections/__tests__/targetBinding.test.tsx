//! SEC-1 Task 4 测试（U1–U11）：host-owned 凭证目标绑定 UI 集成、
//! 15 个错误前缀优先映射、toggleFavorite 失败回退与提示、tunnels 保真。

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import ConnectionForm, { type BookmarkFormInput } from '../ConnectionForm'
import { assertConnectable, classifyCredentialFailure } from '../connect-precheck'
import { persistBookmark } from '../save'
import {
  cleanupOrphanHostBindings,
  upsertBookmarkConfirmedTarget,
  vaultCleanupInertBindings,
  vaultDeleteMissingOwned,
  vaultDiagnoseBindings,
  type Bookmark,
  type CredentialSummary,
  type TunnelRule,
} from '../store'
import {
  BINDING_ERROR_PREFIXES,
  bindingErrorI18nKey,
  failureAction,
  failureActionFor,
  failureFromCommandError,
  failureSummary,
  type FailureCode,
} from '../../terminal/session'
import { useWorkspace } from '../../../stores/workspace'
import i18n from '../../../i18n'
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

const SAMPLE_TUNNELS: TunnelRule[] = [
  {
    id: 't-1',
    kind: 'local',
    bind_host: '127.0.0.1',
    bind_port: 18080,
    target_host: '127.0.0.1',
    target_port: 8080,
    enabled: true,
  },
]

function makeBookmark(overrides: Partial<Bookmark> = {}): Bookmark {
  return {
    id: 'b1',
    name: 'prod-01',
    group_id: null,
    host: '10.0.0.8',
    port: 22,
    username: 'ops',
    credential_id: 'owned-1',
    color: null,
    favorite: false,
    last_connected_at: null,
    tunnels: [],
    ...overrides,
  }
}

function makeHostCred(overrides: Partial<CredentialSummary> = {}): CredentialSummary {
  return {
    id: 'owned-1',
    name: 'prod-01',
    kind: 'password',
    scope: 'host',
    owner_bookmark_id: 'b1',
    binding_state: 'confirmed',
    bound_target: { host: '10.0.0.8', port: 22, username: 'ops' },
    ...overrides,
  }
}

function makeSaveDeps(overrides: Partial<Parameters<typeof persistBookmark>[1]> = {}) {
  return {
    bookmarks: [] as Bookmark[],
    credentials: [] as CredentialSummary[],
    addCredential: vi.fn(async () => 'new-owned'),
    updateCredential: vi.fn(async () => {}),
    upsertBookmark: vi.fn(async () => {}),
    upsertBookmarkConfirmedTarget: vi.fn(async () => {}),
    deleteCredential: vi.fn(async () => {}),
    deleteOwnedCredentialForBookmark: vi.fn(async () => false),
    rollbackCleanupFailedMessage: (r: string) => `rollback:${r}`,
    orphanCleanupFailedMessage: (r: string) => `orphan:${r}`,
    ownerConflictMessage: () => 'conflict',
    cleanupFailedMessage: (r: string) => `cleanup:${r}`,
    targetUpdatedSecretFailedMessage: (r: string) =>
      i18n.t('form.targetUpdatedSecretFailed', { reason: r }),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  window.localStorage.clear()
  getVersionMock.mockResolvedValue('0.1.0')
  downloadDirMock.mockResolvedValue('/tmp/downloads')
  listenMock.mockResolvedValue(() => {})
  invokeMock.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
})

describe('store IPC 包装（SEC-1）', () => {
  it('调用与后端完全对齐的新 IPC 命令名与参数', async () => {
    const bm = makeBookmark({ tunnels: SAMPLE_TUNNELS })
    await upsertBookmarkConfirmedTarget(bm)
    expect(invokeMock).toHaveBeenCalledWith('bookmarks_upsert_confirmed_target', { bookmark: bm })

    await vaultDiagnoseBindings()
    expect(invokeMock).toHaveBeenCalledWith('vault_diagnose_bindings')

    await cleanupOrphanHostBindings()
    expect(invokeMock).toHaveBeenCalledWith('cleanup_orphan_host_bindings')

    await vaultCleanupInertBindings(['c1', 'c2'])
    expect(invokeMock).toHaveBeenCalledWith('vault_cleanup_inert_bindings', { ids: ['c1', 'c2'] })

    await vaultDeleteMissingOwned('c-missing')
    expect(invokeMock).toHaveBeenCalledWith('vault_delete_missing_owned', { id: 'c-missing' })
  })
})

describe('U1：新建 host-owned 传 target', () => {
  it('credentials_add 携带精确 target 且 bookmarks_upsert 载荷一致', async () => {
    const input: BookmarkFormInput = {
      id: 'b-new',
      name: 'web-01',
      host: '10.0.0.9',
      port: 2222,
      username: 'deploy',
      groupId: null,
      auth: { type: 'password', secret: 's3cret' },
      targetCredentialId: null,
    }
    const deps = makeSaveDeps()
    await persistBookmark(input, deps)

    expect(deps.addCredential).toHaveBeenCalledWith({
      name: 'web-01',
      kind: { Password: { secret: 's3cret' } },
      owner_bookmark_id: 'b-new',
      target: { host: '10.0.0.9', port: 2222, username: 'deploy' },
    })
    expect(deps.upsertBookmark).toHaveBeenCalledTimes(1)
    expect(deps.upsertBookmark).toHaveBeenCalledWith({
      id: 'b-new',
      name: 'web-01',
      group_id: null,
      host: '10.0.0.9',
      port: 2222,
      username: 'deploy',
      credential_id: 'new-owned',
      color: null,
      favorite: false,
      last_connected_at: null,
      tunnels: [],
    })
    expect(deps.upsertBookmarkConfirmedTarget).not.toHaveBeenCalled()
  })
})

describe('U2：编辑目标 → 升级守卫 upsert；取消不误报“已保存”', () => {
  it('普通 upsert 报 target_change_requires_confirmation: 时升级调用守卫 upsert', async () => {
    const bm = makeBookmark()
    const cred = makeHostCred()
    const deps = makeSaveDeps({
      bookmarks: [bm],
      credentials: [cred],
      upsertBookmark: vi.fn(async () => {
        throw new Error('target_change_requires_confirmation: target changed')
      }),
    })
    const input: BookmarkFormInput = {
      id: 'b1',
      name: 'prod-01',
      host: '10.0.0.8',
      port: 22,
      username: 'ops',
      groupId: null,
      auth: { type: 'password', secret: '' },
      targetCredentialId: 'owned-1',
    }
    await persistBookmark(input, deps)

    expect(deps.upsertBookmark).toHaveBeenCalledTimes(1)
    expect(deps.upsertBookmarkConfirmedTarget).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'b1', host: '10.0.0.8', port: 22, username: 'ops' }),
    )
  })

  it('取消原生确认：错误透出且表单保持打开、显示“未保存”，不误报“已保存”', async () => {
    const bm = makeBookmark()
    const cred = makeHostCred()
    const onSave = vi.fn(async () => {
      throw new Error('target_confirmation_cancelled: user rejected')
    })
    render(
      <ConnectionForm
        bookmark={bm}
        groups={[]}
        credentials={[cred]}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.99' } })
    const submitBtn = screen.getByRole('button', { name: '保存并确认目标' })
    expect(submitBtn).toBeTruthy()
    fireEvent.click(submitBtn)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('未保存')
    expect(alert.textContent).not.toContain('已保存')
    expect(screen.getByRole('form', { name: '编辑主机' })).toBeTruthy()
  })

  it('D5 新建 host-owned 改目标后取消确认：触发回滚并透出取消错误，不吞掉', async () => {
    const deps = makeSaveDeps({
      upsertBookmark: vi.fn(async () => {
        throw new Error('target_change_requires_confirmation: target changed')
      }),
      upsertBookmarkConfirmedTarget: vi.fn(async () => {
        throw new Error('target_confirmation_cancelled: user cancelled')
      }),
    })
    const input: BookmarkFormInput = {
      id: 'b-d5',
      name: 'new-host',
      host: '10.0.0.2',
      port: 22,
      username: 'root',
      groupId: null,
      auth: { type: 'password', secret: 'new-pw' },
      targetCredentialId: null,
    }
    await expect(persistBookmark(input, deps)).rejects.toThrow('target_confirmation_cancelled:')
    expect(deps.deleteCredential).toHaveBeenCalledWith('new-owned')
  })
})

describe('U3：遗留未确认绑定', () => {
  it('表单提示“目标尚未确认”、保存按钮切换为“保存并确认目标”，保存升级守卫', async () => {
    const bm = makeBookmark()
    const legacy = makeHostCred({ binding_state: 'legacy_unconfirmed', bound_target: null })
    const onSave = vi.fn(async () => {
      throw new Error('target_confirmation_cancelled: cancelled')
    })
    render(
      <ConnectionForm
        bookmark={bm}
        groups={[]}
        credentials={[legacy]}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    )

    expect(screen.getByText('目标尚未确认')).toBeTruthy()
    const submitBtn = screen.getByRole('button', { name: '保存并确认目标' })
    fireEvent.click(submitBtn)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('未保存')
    expect(screen.getByRole('form', { name: '编辑主机' })).toBeTruthy()

    const deps = makeSaveDeps({
      bookmarks: [bm],
      credentials: [legacy],
      upsertBookmark: vi.fn(async () => {
        throw new Error('credential_binding_unconfirmed: legacy')
      }),
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'prod-01',
        host: '10.0.0.8',
        port: 22,
        username: 'ops',
        groupId: null,
        auth: { type: 'password', secret: '' },
        targetCredentialId: 'owned-1',
      },
      deps,
    )
    expect(deps.upsertBookmarkConfirmedTarget).toHaveBeenCalledTimes(1)
  })

  it('遗留 legacy_unconfirmed + 输入新秘密 + 取消确认：updateCredential 调用次数为 0', async () => {
    const bm = makeBookmark()
    const legacy = makeHostCred({ binding_state: 'legacy_unconfirmed', bound_target: null })
    const deps = makeSaveDeps({
      bookmarks: [bm],
      credentials: [legacy],
      upsertBookmarkConfirmedTarget: vi.fn(async () => {
        throw new Error('target_confirmation_cancelled: user cancelled')
      }),
    })
    await expect(
      persistBookmark(
        {
          id: 'b1',
          name: 'prod-01',
          host: '10.0.0.8',
          port: 22,
          username: 'ops',
          groupId: null,
          auth: { type: 'password', secret: 'brand-new-secret' },
          targetCredentialId: 'owned-1',
        },
        deps,
      ),
    ).rejects.toThrow('target_confirmation_cancelled:')

    expect(deps.upsertBookmarkConfirmedTarget).toHaveBeenCalledTimes(1)
    expect(deps.updateCredential).not.toHaveBeenCalled()
    expect(deps.upsertBookmark).not.toHaveBeenCalled()
  })
})

describe('D5 确认先于更新秘密（W2 数据完整性）', () => {
  it('取消确认：编辑已确认 host-owned 主机 + 改目标 + 输入新口令 → updateCredential 调用 0 次', async () => {
    const bm = makeBookmark()
    const cred = makeHostCred()
    const deps = makeSaveDeps({
      bookmarks: [bm],
      credentials: [cred],
      upsertBookmarkConfirmedTarget: vi.fn(async () => {
        throw new Error('target_confirmation_cancelled: user rejected')
      }),
    })

    await expect(
      persistBookmark(
        {
          id: 'b1',
          name: 'prod-01',
          host: '10.0.0.99',
          port: 22,
          username: 'ops',
          groupId: null,
          auth: { type: 'password', secret: 'new-secret' },
          targetCredentialId: 'owned-1',
        },
        deps,
      ),
    ).rejects.toThrow('target_confirmation_cancelled:')

    expect(deps.upsertBookmarkConfirmedTarget).toHaveBeenCalledTimes(1)
    expect(deps.updateCredential).not.toHaveBeenCalled()
    expect(deps.upsertBookmark).not.toHaveBeenCalled()
  })

  it('接受确认：调用顺序严格为 [upsertBookmarkConfirmedTarget, updateCredential]', async () => {
    const order: string[] = []
    const bm = makeBookmark()
    const cred = makeHostCred()
    const deps = makeSaveDeps({
      bookmarks: [bm],
      credentials: [cred],
      upsertBookmarkConfirmedTarget: vi.fn(async () => {
        order.push('upsertBookmarkConfirmedTarget')
      }),
      updateCredential: vi.fn(async () => {
        order.push('updateCredential')
      }),
    })

    await persistBookmark(
      {
        id: 'b1',
        name: 'prod-01',
        host: '10.0.0.99',
        port: 22,
        username: 'ops',
        groupId: null,
        auth: { type: 'password', secret: 'new-secret' },
        targetCredentialId: 'owned-1',
      },
      deps,
    )

    expect(order).toEqual(['upsertBookmarkConfirmedTarget', 'updateCredential'])
    expect(deps.updateCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'owned-1',
        kind: { Password: { secret: 'new-secret' } },
      }),
    )
    expect(deps.upsertBookmark).not.toHaveBeenCalled()
  })

  it('确认成功但更新秘密失败：抛出明确错误（目标已更新、凭证材料未更新，不误报未保存）', async () => {
    const bm = makeBookmark()
    const cred = makeHostCred()
    const deps = makeSaveDeps({
      bookmarks: [bm],
      credentials: [cred],
      upsertBookmarkConfirmedTarget: vi.fn(async () => {}),
      updateCredential: vi.fn(async () => {
        throw new Error('vault io error')
      }),
    })

    const err = await persistBookmark(
      {
        id: 'b1',
        name: 'prod-01',
        host: '10.0.0.99',
        port: 22,
        username: 'ops',
        groupId: null,
        auth: { type: 'password', secret: 'new-secret' },
        targetCredentialId: 'owned-1',
      },
      deps,
    ).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(Error)
    const msg = (err as Error).message
    expect(msg).toContain('目标已更新')
    expect(msg).toContain('凭证材料未更新')
    expect(msg).not.toContain('未保存')
    expect(msg).toContain('vault io error')

    // 未注入本地化回调时也应返回不含硬编码中文的明确兜底文案。
    const fallbackDeps = makeSaveDeps({
      bookmarks: [bm],
      credentials: [cred],
      upsertBookmarkConfirmedTarget: vi.fn(async () => {}),
      updateCredential: vi.fn(async () => {
        throw new Error('vault io error')
      }),
      targetUpdatedSecretFailedMessage: undefined,
    })
    const fallbackErr = await persistBookmark(
      {
        id: 'b1',
        name: 'prod-01',
        host: '10.0.0.99',
        port: 22,
        username: 'ops',
        groupId: null,
        auth: { type: 'password', secret: 'new-secret' },
        targetCredentialId: 'owned-1',
      },
      fallbackDeps,
    ).catch((e: unknown) => e)
    expect((fallbackErr as Error).message).toBe(
      'target updated, credential material update failed: vault io error',
    )
  })

  it('D5 表单取消确认：保持表单打开并显示“未保存”', async () => {
    const bm = makeBookmark()
    const cred = makeHostCred()
    const deps = makeSaveDeps({
      bookmarks: [bm],
      credentials: [cred],
      upsertBookmarkConfirmedTarget: vi.fn(async () => {
        throw new Error('target_confirmation_cancelled: cancelled')
      }),
    })
    render(
      <ConnectionForm
        bookmark={bm}
        groups={[]}
        credentials={[cred]}
        onSave={(input) => persistBookmark(input, deps)}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.99' } })
    fireEvent.change(screen.getByLabelText('登录口令'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: '保存并确认目标' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('未保存')
    expect(screen.getByRole('form', { name: '编辑主机' })).toBeTruthy()
    expect(deps.upsertBookmarkConfirmedTarget).toHaveBeenCalledTimes(1)
    expect(deps.updateCredential).not.toHaveBeenCalled()
  })
})

describe('U4：connection_test 新错误前缀与 F-5 未记录主机风险提示', () => {
  it('未记录主机测试成功时显示 F-5 风险提示（提醒先交互式连接核对指纹）', async () => {
    invokeMock.mockResolvedValueOnce({
      ok: true,
      elapsed_ms: 500,
      error: null,
      hostKey: { state: 'unrecorded' },
    })
    render(
      <ConnectionForm
        bookmark={makeBookmark()}
        groups={[]}
        credentials={[makeHostCred()]}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    expect(
      await screen.findByText('已接通 · 0.5s · 主机指纹未记录（接通时将确认）'),
    ).toBeTruthy()
    expect(screen.getByText(/未记录主机.*指纹/)).toBeTruthy()
  })

  it('connection_test 返回 target_confirmation_target_not_displayable: 显示含切换走逃生提示', async () => {
    invokeMock.mockResolvedValueOnce({
      ok: false,
      elapsed_ms: 100,
      error: 'target_confirmation_target_not_displayable: forbidden char',
    })
    render(
      <ConnectionForm
        bookmark={makeBookmark()}
        groups={[]}
        credentials={[makeHostCred()]}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    const row = await screen.findByText((_, el) => el?.className === 'test-result fail')
    expect(row.textContent).toContain('切换')
  })

  it('connection_test 返回 credential_target_mismatch: 显示具体可操作提示', async () => {
    invokeMock.mockResolvedValueOnce({
      ok: false,
      elapsed_ms: 100,
      error: 'credential_target_mismatch: target mismatch',
    })
    render(
      <ConnectionForm
        bookmark={makeBookmark()}
        groups={[]}
        credentials={[makeHostCred()]}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    const row = await screen.findByText((_, el) => el?.className === 'test-result fail')
    expect(row.textContent).toContain('目标与绑定不一致')
  })

  it('无凭证探测未记录主机失败时：不误报 F-5 认证风险提示', async () => {
    invokeMock.mockResolvedValueOnce({
      ok: false,
      elapsed_ms: 100,
      error: 'ssh connect failed: handshake failed',
      hostKey: { state: 'unrecorded' },
    })
    render(
      <ConnectionForm
        bookmark={null}
        groups={[]}
        credentials={[]}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    await screen.findByText((_, el) => el?.className === 'test-result fail')
    expect(screen.queryByText(/风险提示：首次测试将向未记录主机发起认证尝试/)).toBeNull()
  })
})

describe('U5：预检三种新原因（fail closed）', () => {
  it('binding_state 缺失 / legacy_unconfirmed / confirmed 缺 bound_target → bindingUnconfirmed', () => {
    const bm = makeBookmark()
    expect(
      assertConnectable(bm, [makeHostCred({ binding_state: undefined, bound_target: undefined })]),
    ).toEqual({ ok: false, reason: 'bindingUnconfirmed' })
    expect(
      assertConnectable(bm, [makeHostCred({ binding_state: 'legacy_unconfirmed', bound_target: null })]),
    ).toEqual({ ok: false, reason: 'bindingUnconfirmed' })
    expect(
      assertConnectable(bm, [makeHostCred({ binding_state: 'confirmed', bound_target: null })]),
    ).toEqual({ ok: false, reason: 'bindingUnconfirmed' })
  })

  it('binding_state === missing → bindingMissing', () => {
    const bm = makeBookmark()
    expect(
      assertConnectable(bm, [makeHostCred({ binding_state: 'missing', owner_bookmark_id: null, bound_target: null })]),
    ).toEqual({ ok: false, reason: 'bindingMissing' })
  })

  it('confirmed 目标不一致（host/port/username）→ targetMismatch', () => {
    const bm = makeBookmark()
    expect(
      assertConnectable(bm, [makeHostCred({ bound_target: { host: '10.0.0.9', port: 22, username: 'ops' } })]),
    ).toEqual({ ok: false, reason: 'targetMismatch' })
    expect(
      assertConnectable(bm, [makeHostCred({ bound_target: { host: '10.0.0.8', port: 2222, username: 'ops' } })]),
    ).toEqual({ ok: false, reason: 'targetMismatch' })
    expect(
      assertConnectable(bm, [makeHostCred({ bound_target: { host: '10.0.0.8', port: 22, username: 'root' } })]),
    ).toEqual({ ok: false, reason: 'targetMismatch' })
  })

  it('confirmed 目标精确匹配 → ok', () => {
    expect(assertConnectable(makeBookmark(), [makeHostCred()])).toEqual({ ok: true })
  })

  it('App 中预检阻止建页签并给出编辑主机入口', async () => {
    const bm = makeBookmark()
    const missingCred = makeHostCred({ binding_state: 'missing', owner_bookmark_id: null, bound_target: null })
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked', key_source: 'passphrase', upgrade_pending: false, schema_version: 2 }
        case 'bookmarks_list':
          return [bm]
        case 'groups_list':
          return []
        case 'credentials_list':
          return [missingCred]
        case 'known_hosts_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        default:
          return undefined
      }
    })
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('绑定缺失')
    expect(useWorkspace.getState().tabs).toHaveLength(0)
    fireEvent.click(within(dialog).getByRole('button', { name: '编辑主机' }))
    expect(await screen.findByRole('form', { name: '编辑主机' })).toBeTruthy()
  })

  it('classifyCredentialFailure 识别绑定拒绝前缀（含 credential_owner_mismatch:）', () => {
    expect(classifyCredentialFailure('credential_owner_mismatch: x')).toBe('ownerMismatch')
    expect(classifyCredentialFailure('credential_binding_unconfirmed: x')).toBe('bindingUnconfirmed')
    expect(classifyCredentialFailure('credential_target_mismatch: x')).toBe('targetMismatch')
    expect(classifyCredentialFailure('credential_binding_missing: x')).toBe('bindingMissing')
  })
})

describe('U6：4 个新 FailureCode 与 target_confirmation_target_not_displayable 映射', () => {
  it('全部映射到 editHost 与本地化摘要', () => {
    const cases: Array<[FailureCode, string]> = [
      ['credential_binding_unconfirmed', '凭证目标尚未确认'],
      ['credential_target_mismatch', '凭证目标与绑定不一致'],
      ['credential_not_referenced', '凭证未被所属主机引用'],
      ['credential_binding_missing', '凭证目标绑定缺失'],
    ]
    for (const [code, expected] of cases) {
      expect(failureAction(code)).toBe('editHost')
      expect(failureSummary((k) => i18n.t(k), { code, summary: '', detail: '' })).toBe(expected)
    }

    const notDisplayable = failureFromCommandError(
      'target_confirmation_target_not_displayable: contains bidi char',
    )
    expect(failureSummary((k) => i18n.t(k), notDisplayable)).toContain('安全显示上限')
    expect(failureActionFor(notDisplayable)).toBe('editHost')

    const ownerMismatch = failureFromCommandError(
      'credential_owner_mismatch: belongs to other host',
    )
    expect(failureSummary((k) => i18n.t(k), ownerMismatch)).toBe(i18n.t('bindingError.ownerMismatch'))
    expect(failureSummary((k) => i18n.t(k), ownerMismatch)).not.toBe('凭证目标绑定缺失')
    expect(failureActionFor(ownerMismatch)).toBe('editHost')
  })
})

describe('U7（Task 4 最小）：凭证库遗留未确认条目与跳编辑表单', () => {
  it('显示遗留待确认条目，点击打开对应主机编辑表单', async () => {
    const bm = makeBookmark()
    const legacy = makeHostCred({ binding_state: 'legacy_unconfirmed', bound_target: null })
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked', key_source: 'passphrase', upgrade_pending: false, schema_version: 2 }
        case 'bookmarks_list':
          return [bm]
        case 'groups_list':
          return []
        case 'credentials_list':
          return [legacy]
        case 'known_hosts_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        default:
          return undefined
      }
    })
    render(<App />)

    fireEvent.click(await screen.findByTestId('credentials-open'))
    const dialog = await screen.findByRole('dialog', { name: '凭证库' })
    expect(within(dialog).getByText('目标尚未确认')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '编辑主机并确认' }))
    expect(await screen.findByRole('form', { name: '编辑主机' })).toBeTruthy()
  })

  it('Escape 可关闭凭证库面板（无子 alertdialog 时）', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked', key_source: 'passphrase', upgrade_pending: false, schema_version: 2 }
        case 'bookmarks_list':
          return []
        case 'groups_list':
          return []
        case 'credentials_list':
          return []
        case 'known_hosts_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        default:
          return undefined
      }
    })
    render(<App />)

    fireEvent.click(await screen.findByTestId('credentials-open'))
    expect(await screen.findByRole('dialog', { name: '凭证库' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '凭证库' })).toBeNull()
  })
})

describe('U8：切换走 + 改目标 → 普通 upsert 成功 + 旧 owned 清理', () => {
  it('切到无凭证并改主机：不调守卫 upsert，成功后清理旧 host-owned', async () => {
    const bm = makeBookmark()
    const cred = makeHostCred()
    const deps = makeSaveDeps({
      bookmarks: [bm],
      credentials: [cred],
      deleteOwnedCredentialForBookmark: vi.fn(async () => true),
    })
    await persistBookmark(
      {
        id: 'b1',
        name: 'prod-01',
        host: '10.0.0.200',
        port: 2222,
        username: 'admin',
        groupId: null,
        auth: { type: 'none' },
      },
      deps,
    )

    expect(deps.upsertBookmark).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'b1',
        host: '10.0.0.200',
        port: 2222,
        username: 'admin',
        credential_id: null,
      }),
    )
    expect(deps.upsertBookmarkConfirmedTarget).not.toHaveBeenCalled()
    expect(deps.deleteOwnedCredentialForBookmark).toHaveBeenCalledWith('b1')
  })
})

describe('U9：tunnels 字段保真', () => {
  it('保存带非空 tunnels 的主机后 payload 保留原 tunnels', async () => {
    const bm = makeBookmark({ tunnels: SAMPLE_TUNNELS })
    const cred = makeHostCred()
    const deps = makeSaveDeps({ bookmarks: [bm], credentials: [cred] })
    await persistBookmark(
      {
        id: 'b1',
        name: 'prod-01-renamed',
        host: '10.0.0.8',
        port: 22,
        username: 'ops',
        groupId: null,
        auth: { type: 'password', secret: '' },
        targetCredentialId: 'owned-1',
      },
      deps,
    )

    expect(deps.upsertBookmark).toHaveBeenCalledWith(
      expect.objectContaining({ tunnels: SAMPLE_TUNNELS }),
    )
  })
})

describe('U10：§9.4 全部 15 个前缀优先匹配（先于通用错误分支）', () => {
  it('即便原文包含 credential not found / has no credential / decrypt，也不误分类', () => {
    expect(BINDING_ERROR_PREFIXES).toHaveLength(15)
    for (const prefix of BINDING_ERROR_PREFIXES) {
      const poison = `${prefix} credential not found; has no credential; decrypt failed`
      const result = failureFromCommandError(poison)
      expect(result.code, `prefix=${prefix}`).not.toBe('credential_deleted')
      expect(result.code, `prefix=${prefix}`).not.toBe('credential_missing')
      expect(result.code, `prefix=${prefix}`).not.toBe('credential_decrypt')
      const summary = failureSummary((k) => i18n.t(k), result)
      expect(summary, `prefix=${prefix}`).not.toBe('连接失败')
      const expectedKey = bindingErrorI18nKey(prefix)
      expect(expectedKey, `prefix=${prefix}`).not.toBeNull()
      if (
        prefix === 'credential_owner_mismatch:' ||
        result.code === 'generic'
      ) {
        expect(summary, `prefix=${prefix}`).toBe(i18n.t(expectedKey!))
      }
    }
    expect(failureFromCommandError('credential_owner_mismatch: credential not found').code).toBe(
      'credential_binding_missing',
    )
    expect(failureFromCommandError('credential_binding_missing: credential not found').code).toBe(
      'credential_binding_missing',
    )
    expect(
      failureFromCommandError('credential_binding_unconfirmed: credential not found').code,
    ).toBe('credential_binding_unconfirmed')
    expect(failureFromCommandError('credential_target_mismatch: credential not found').code).toBe(
      'credential_target_mismatch',
    )
    expect(failureFromCommandError('credential_not_referenced: credential not found').code).toBe(
      'credential_not_referenced',
    )
  })
})

describe('U11：toggleFavorite 遇绑定拒绝错误优雅回退与提示（F-10）', () => {
  it.each([
    'credential_binding_unconfirmed: legacy binding',
    'credential_binding_missing: marker only',
    'credential_target_mismatch: target mismatch',
    'target_change_requires_confirmation: target changed',
  ])('拒绝前缀 %s：不升级守卫、不弹原生框、回退星标并显示编辑主机入口', async (errMsg) => {
    const bm = makeBookmark({ favorite: false })
    const cred = makeHostCred({
      binding_state: errMsg.startsWith('credential_binding_missing:')
        ? 'missing'
        : 'legacy_unconfirmed',
      owner_bookmark_id: errMsg.startsWith('credential_binding_missing:') ? null : 'b1',
      bound_target: null,
    })
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    const confirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => false)
    const promptSpy = vi.spyOn(window, 'prompt').mockImplementation(() => null)
    const unhandled: unknown[] = []
    const onUnhandled = (e: PromiseRejectionEvent) => unhandled.push(e.reason)
    window.addEventListener('unhandledrejection', onUnhandled)

    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked', key_source: 'passphrase', upgrade_pending: false, schema_version: 2 }
        case 'bookmarks_list':
          return [bm]
        case 'groups_list':
          return []
        case 'credentials_list':
          return [cred]
        case 'known_hosts_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        case 'bookmarks_upsert':
          throw new Error(errMsg)
        default:
          return undefined
      }
    })

    try {
      render(<App />)
      const row = await screen.findByTestId('ledger-b1')
      const starBtn = within(row).getByRole('button', { name: '收藏' })
      expect(starBtn.getAttribute('aria-pressed')).toBe('false')

      fireEvent.click(starBtn)

      const banner = await screen.findByTestId('favorite-error')
      expect(banner.getAttribute('role')).toBe('alert')
      expect(invokeMock).not.toHaveBeenCalledWith(
        'bookmarks_upsert_confirmed_target',
        expect.anything(),
      )
      expect(alertSpy).not.toHaveBeenCalled()
      expect(confirmSpy).not.toHaveBeenCalled()
      expect(promptSpy).not.toHaveBeenCalled()
      expect(starBtn.getAttribute('aria-pressed')).toBe('false')
      expect(unhandled).toHaveLength(0)

      fireEvent.click(within(banner).getByRole('button', { name: '关闭' }))
      expect(screen.queryByTestId('favorite-error')).toBeNull()

      fireEvent.click(starBtn)
      const reopened = await screen.findByTestId('favorite-error')
      fireEvent.click(within(reopened).getByRole('button', { name: '编辑主机' }))
      expect(await screen.findByRole('form', { name: '编辑主机' })).toBeTruthy()
    } finally {
      window.removeEventListener('unhandledrejection', onUnhandled)
      alertSpy.mockRestore()
      confirmSpy.mockRestore()
      promptSpy.mockRestore()
    }
  })
})

describe('F-14：备份恢复后表单指引文案', () => {
  it('恢复 v1 备份（legacy_unconfirmed）：显示当前主机目标与升级/备份恢复指引', () => {
    const bm = makeBookmark({ host: '10.1.2.3', port: 2200, username: 'deploy' })
    const legacy = makeHostCred({ binding_state: 'legacy_unconfirmed', bound_target: null })
    render(
      <ConnectionForm
        bookmark={bm}
        groups={[]}
        credentials={[legacy]}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    const guide = screen.getByTestId('binding-recovery-guide')
    expect(guide.textContent).toContain('10.1.2.3:2200 / deploy')
    expect(guide.textContent).toMatch(/旧版本|备份恢复/)
    expect(guide.textContent).toContain('保存并确认目标')
    expect(screen.getByRole('button', { name: '保存并确认目标' })).toBeTruthy()
  })

  it('恢复旧 v2/主机备份（目标不一致）：展示当前目标 vs 绑定目标与改回/确认指引，改回一致后恢复普通保存', () => {
    const bm = makeBookmark({ host: '10.9.9.9', port: 2222, username: 'newuser' })
    const cred = makeHostCred({
      binding_state: 'confirmed',
      bound_target: { host: '10.0.0.8', port: 22, username: 'ops' },
    })
    render(
      <ConnectionForm
        bookmark={bm}
        groups={[]}
        credentials={[cred]}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    const guide = screen.getByTestId('binding-recovery-guide')
    expect(guide.textContent).toContain('10.9.9.9:2222 / newuser')
    expect(guide.textContent).toContain('10.0.0.8:22 / ops')
    expect(guide.textContent).toMatch(/备份恢复/)
    expect(guide.textContent).toMatch(/改回/)
    expect(screen.getByRole('button', { name: '保存并确认目标' })).toBeTruthy()

    // 改回原绑定目标后，不再需要确认，按钮回到普通「保存」。
    fireEvent.change(screen.getByLabelText('主机'), { target: { value: '10.0.0.8' } })
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '22' } })
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'ops' } })
    expect(screen.queryByTestId('binding-recovery-guide')).toBeNull()
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy()
  })
})
