import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import i18n from '../../../i18n'
import WebDavReplicasPanel from '../../settings/WebDavReplicasPanel'
import { useAppLockStore } from '../../appLock/appLockStore'
import { dispatchAppLockUiClose } from '../../appLock/api'
import { useSyncStore } from '../syncStore'
import {
  parseSyncIpcError,
  syncAdapterErrorMessageKey,
  syncErrorMessageKey,
  type SyncReplicaDto,
  type SyncReplicaProbeDto,
  type SyncReplicasListDto,
} from '../api'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

function sampleGistReplica(overrides: Partial<SyncReplicaDto> = {}): SyncReplicaDto {
  return {
    id: 'gist-1',
    displayName: 'GitHub 私密 Gist 备份',
    kind: 'gist',
    enabled: true,
    endpointUrl: 'https://api.github.com',
    pathPrefix: '',
    authMode: 'none',
    allowInsecureHttpLoopback: false,
    hasCredentials: true,
    region: null,
    bucket: null,
    pathStyle: false,
    hasSessionToken: false,
    bucketContainsDot: false,
    gistId: '0123456789abcdef0123456789abcdef',
    fingerprint: '0123abcd4567ef89',
    lastSyncAtUnixMs: 1_790_000_000_000,
    lastErrorCode: null,
    lastCapabilities: {
      supports_conditional_write: false,
      supports_etag: true,
      supports_pagination: false,
      supports_rate_limit_hint: true,
      supports_directory_listing: false,
      binary_safe: false,
      auth_schemes: ['bearer'],
    },
    createdAtUnixMs: 1_790_000_000_000,
    updatedAtUnixMs: 1_790_000_000_000,
    ...overrides,
  }
}

function sampleList(overrides: Partial<SyncReplicasListDto> = {}): SyncReplicasListDto {
  return {
    loadState: 'ok',
    unsupportedVersion: null,
    paused: false,
    syncRunning: false,
    schedulerStatus: 'idle',
    replicaConfigEpoch: 1,
    overlapStatus: 'ok',
    remoteSpaceIssue: 'none',
    lastRunAtUnixMs: 1_790_000_000_000,
    lastErrorCode: null,
    lastRedactedSummary: 'sync_run replica_kind=gist status=success pushed=1 pulled=0 uncommitted=0',
    lastPushedCount: 1,
    lastPulledCount: 0,
    lastFailedCount: 0,
    lastUncommittedUploadedCount: 0,
    vaultLockedSkippedCredentials: false,
    credentialSyncRemoteOverride: false,
    replicas: [sampleGistReplica()],
    ...overrides,
  }
}

beforeEach(() => {
  Object.defineProperty(window, '__TAURI_INTERNALS__', {
    configurable: true,
    value: {},
  })
  window.localStorage.clear()
  window.sessionStorage.clear()
  invokeMock.mockReset()
  useAppLockStore.setState({
    hydrated: true,
    status: {
      enabled: true,
      locked: false,
      idleTimeoutMinutes: 15,
      lockOnStartup: true,
      lockVaultOnLock: false,
      failedAttempts: 0,
      retryAfterSecs: 0,
      hasVaultMaster: true,
      vaultState: 'unlocked',
      vaultCorrupt: false,
      recoveryMode: 'vault_master',
      corrupt: false,
    },
  })
  useSyncStore.getState().resetForTest()
})

afterEach(() => {
  cleanup()
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('Gist replicas UI', () => {
  it('列表卡片正确展示 Gist 脱敏信息、Bearer PAT、延迟备份、Base64 与不支持条件写，绝不误显「无认证」', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          replicas: [
            sampleGistReplica(),
            sampleGistReplica({
              id: 'lan-1',
              displayName: '局域网直连',
              kind: 'lan',
              endpointUrl: 'https://lan-peer.local:8443',
              fingerprint: 'fedc9876ba543210',
              gistId: null,
              lastCapabilities: null,
            }),
          ],
        })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    expect(screen.getByTestId('sync-replica-kind-gist-1').textContent).toBe('Gist')
    expect(screen.getByTestId('sync-replica-delayed-gist-1').textContent).toBe('延迟备份')
    expect(screen.getByTestId('sync-replica-auth-gist-1').textContent).toBe('Bearer PAT')
    expect(screen.getByTestId('sync-replica-item-gist-1').textContent).not.toContain('无认证')
    expect(screen.getByTestId('sync-replica-gist-id-gist-1').textContent).toBe(
      '0123456789abcdef0123456789abcdef',
    )
    expect(screen.getByTestId('sync-replica-creds-gist-1').textContent).toBe('已保存凭据')
    expect(screen.getByText('https://api.github.com')).toBeTruthy()
    expect(screen.getByText('0123abcd4567ef89')).toBeTruthy()

    const caps = screen.getByTestId('sync-replica-gist-1-caps').textContent ?? ''
    expect(caps).toContain('不支持条件写')
    expect(caps).toContain('Base64')
    expect(caps).toContain('限流感知')
    expect(caps).toContain('BEARER')

    expect(
      screen.getByTestId('sync-replica-toggle-gist-1').classList.contains('settings-switch-input'),
    ).toBe(true)
    expect(
      (screen.getByTestId('sync-replica-edit-gist-1') as HTMLButtonElement).disabled,
    ).toBe(false)
    expect(
      (screen.getByTestId('sync-replica-edit-lan-1') as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('新增 Gist：留空 API Base URL 默认 https://api.github.com，校验 gistId 与 PAT 必填，隐藏无关字段', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList({ replicas: [] })
      if (cmd === 'sync_replica_upsert') return sampleGistReplica()
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-empty')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 'gist' },
    })

    // 隐藏 pathPrefix / authMode / S3 字段
    expect(screen.queryByTestId('sync-replica-prefix-input')).toBeNull()
    expect(screen.queryByTestId('sync-replica-auth-select')).toBeNull()
    expect(screen.queryByTestId('sync-replica-bucket-input')).toBeNull()
    expect(screen.queryByTestId('sync-replica-region-input')).toBeNull()

    const patInput = screen.getByTestId('sync-replica-access-token-input') as HTMLInputElement
    expect(patInput.type).toBe('password')
    expect(patInput.getAttribute('autocomplete')).toBe('new-password')

    const loopbackCheckbox = screen.getByTestId(
      'sync-replica-loopback-checkbox',
    ) as HTMLInputElement
    expect(loopbackCheckbox.closest('label')?.classList.contains('checkbox-item')).toBe(true)

    fireEvent.change(screen.getByTestId('sync-replica-name-input'), {
      target: { value: '我的私密 Gist' },
    })

    // 空 gistId 阻断
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('请输入 Gist ID')

    // 非法 gistId 阻断
    fireEvent.change(screen.getByTestId('sync-replica-gist-id-input'), {
      target: { value: '../bad/id?' },
    })
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('Gist ID 格式无效')

    // 合法 gistId 但缺 PAT 阻断
    fireEvent.change(screen.getByTestId('sync-replica-gist-id-input'), {
      target: { value: 'abc123DEF456' },
    })
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('必须填写 PAT')
    expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_upsert', expect.anything())

    // 填写 PAT 且 API Base URL 留空 → 默认 https://api.github.com
    fireEvent.change(patInput, { target: { value: 'ghp_example_pat_value' } })
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_upsert', {
        request: expect.objectContaining({
          id: null,
          kind: 'gist',
          displayName: '我的私密 Gist',
          endpointUrl: 'https://api.github.com',
          pathPrefix: '',
          authMode: 'none',
          allowInsecureHttpLoopback: false,
          gistId: 'abc123DEF456',
          accessToken: 'ghp_example_pat_value',
        }),
      }),
    )
  })

  it('编辑已有 Gist：锁定类型下拉框、保留 enabled=false、仅改 gistId 大小写不误报、留空 PAT 保留旧凭据', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          replicas: [
            sampleGistReplica({
              enabled: false,
              gistId: 'abcdef0123456789',
            }),
          ],
        })
      }
      if (cmd === 'sync_replica_upsert') {
        return sampleGistReplica({ enabled: false })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-edit-gist-1'))
    const kindSelect = screen.getByTestId('sync-replica-kind-select') as HTMLSelectElement
    expect(kindSelect.value).toBe('gist')
    expect(kindSelect.disabled).toBe(true)
    expect(screen.getByTestId('sync-replica-kind-locked-hint')).toBeTruthy()
    expect(screen.getByTestId('sync-replica-creds-hint')).toBeTruthy()

    // 仅改变 gistId 大小写不应触发 F-4 阻断
    fireEvent.change(screen.getByTestId('sync-replica-gist-id-input'), {
      target: { value: 'ABCDEF0123456789' },
    })
    expect(screen.queryByTestId('sync-replica-gist-scope-changed-hint')).toBeNull()

    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_upsert', {
        request: expect.objectContaining({
          id: 'gist-1',
          kind: 'gist',
          enabled: false,
          endpointUrl: 'https://api.github.com',
          gistId: 'ABCDEF0123456789',
          accessToken: null,
        }),
      }),
    )
  })

  it('F-4 三要素阻断：变更 apiBaseUrl / gistId / allowInsecureHttpLoopback 任一项且留空 PAT 均同时阻断保存与探测', async () => {
    const baseReplica = sampleGistReplica({
      endpointUrl: 'https://api.github.com',
      gistId: 'aaaa1111bbbb2222',
      allowInsecureHttpLoopback: false,
    })

    const cases: Array<{ name: string; mutate: () => void }> = [
      {
        name: 'apiBaseUrl',
        mutate: () =>
          fireEvent.change(screen.getByTestId('sync-replica-endpoint-input'), {
            target: { value: 'https://ghes.example.com/api/v3' },
          }),
      },
      {
        name: 'gistId',
        mutate: () =>
          fireEvent.change(screen.getByTestId('sync-replica-gist-id-input'), {
            target: { value: 'cccc3333dddd4444' },
          }),
      },
      {
        name: 'allowInsecureHttpLoopback',
        mutate: () => fireEvent.click(screen.getByTestId('sync-replica-loopback-checkbox')),
      },
    ]

    for (const c of cases) {
      invokeMock.mockReset()
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'sync_replicas_list') return sampleList({ replicas: [baseReplica] })
        return undefined
      })

      const view = render(<WebDavReplicasPanel />)
      await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())
      fireEvent.click(screen.getByTestId('sync-replica-edit-gist-1'))

      c.mutate()
      expect(screen.getByTestId('sync-replica-gist-scope-changed-hint').textContent).toContain(
        'PAT',
      )

      fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
      expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('已变更')
      expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_upsert', expect.anything())

      fireEvent.click(screen.getByTestId('sync-replica-form-test-btn'))
      expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('已变更')
      expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_test_connection', expect.anything())

      view.unmount()
    }
  })

  it('锁屏 / 取消 / 切换类型 / 卸载立即擦除 accessToken DOM 与草稿，并丢弃锁屏后的过期回包', async () => {
    let resolveProbe!: (value: SyncReplicaProbeDto) => void
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'sync_replicas_list') return Promise.resolve(sampleList())
      if (cmd === 'sync_replica_test_connection') {
        return new Promise<SyncReplicaProbeDto>((resolve) => {
          resolveProbe = resolve
        })
      }
      return Promise.resolve(undefined)
    })

    const { unmount } = render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    // 1. 切换类型清空
    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 'gist' },
    })
    const pat1 = screen.getByTestId('sync-replica-access-token-input') as HTMLInputElement
    fireEvent.change(pat1, { target: { value: 'ghp_secret_1' } })
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 'web_dav' },
    })
    expect(pat1.value).toBe('')

    // 2. 取消清空
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 'gist' },
    })
    const pat2 = screen.getByTestId('sync-replica-access-token-input') as HTMLInputElement
    fireEvent.change(pat2, { target: { value: 'ghp_secret_2' } })
    fireEvent.click(screen.getByTestId('sync-replica-cancel-btn'))
    expect(pat2.value).toBe('')

    // 3. 在途探测期间锁屏：清空 DOM 且丢弃过期回包
    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 'gist' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-gist-id-input'), {
      target: { value: 'abc123' },
    })
    const pat3 = screen.getByTestId('sync-replica-access-token-input') as HTMLInputElement
    fireEvent.change(pat3, { target: { value: 'ghp_secret_3' } })
    fireEvent.click(screen.getByTestId('sync-replica-form-test-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_test_connection', expect.anything()),
    )

    act(() => {
      useSyncStore.getState().clearTransientOnLock()
      useAppLockStore.setState({
        status: {
          ...useAppLockStore.getState().status!,
          locked: true,
        },
      })
      dispatchAppLockUiClose()
    })

    expect(pat3.value).toBe('')
    expect(screen.queryByTestId('sync-replica-form')).toBeNull()

    await act(async () => {
      resolveProbe({
        reachable: true,
        hasSpaceManifest: false,
        capabilities: null,
        errorCode: null,
      })
      await Promise.resolve()
    })
    expect(screen.queryByTestId('sync-replica-form-probe')).toBeNull()

    // 4. 卸载清空
    act(() => {
      useAppLockStore.setState({
        status: {
          ...useAppLockStore.getState().status!,
          locked: false,
        },
      })
    })
    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 'gist' },
    })
    const pat4 = screen.getByTestId('sync-replica-access-token-input') as HTMLInputElement
    fireEvent.change(pat4, { target: { value: 'ghp_secret_4' } })
    unmount()
    expect(pat4.value).toBe('')
  })

  it('public_gist_rejected / payload_too_large / rate_limited 错误文案映射不回退 errInternal', async () => {
    expect(parseSyncIpcError({ code: 'public_gist_rejected' }).code).toBe('public_gist_rejected')
    expect(syncErrorMessageKey('public_gist_rejected')).toBe('syncBackup.errPublicGistRejected')
    expect(syncAdapterErrorMessageKey('public_gist_rejected')).toBe(
      'syncBackup.errPublicGistRejected',
    )
    expect(syncAdapterErrorMessageKey('payload_too_large')).toBe('syncBackup.errPayloadTooLarge')
    expect(syncAdapterErrorMessageKey('rate_limited')).toBe('syncBackup.errRateLimited')

    expect(i18n.t(syncErrorMessageKey('public_gist_rejected'))).toContain('公开 Gist')
    expect(i18n.t(syncErrorMessageKey('public_gist_rejected'))).toContain('Secret Gist')
    expect(i18n.t(syncAdapterErrorMessageKey('payload_too_large'))).toContain('WebDAV')
    expect(i18n.t(syncAdapterErrorMessageKey('rate_limited'))).toContain('待同步队列')

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      if (cmd === 'sync_replica_test_connection') {
        return {
          reachable: false,
          hasSpaceManifest: false,
          capabilities: null,
          errorCode: 'public_gist_rejected',
        } satisfies SyncReplicaProbeDto
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sync-replica-test-gist-1'))
    await waitFor(() =>
      expect(screen.getByTestId('sync-replica-probe-gist-1').textContent).toContain('公开 Gist'),
    )
  })

  it('多后端组合矩阵横幅：gist_delayed_only / no_common_auto_replica 及 app_locked 摘要注记', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          overlapStatus: 'gist_delayed_only',
          lastErrorCode: 'app_locked',
        })
      }
      return undefined
    })

    const view1 = render(<WebDavReplicasPanel />)
    await waitFor(() =>
      expect(screen.getByTestId('sync-alert-overlap-gist-delayed')).toBeTruthy(),
    )
    expect(screen.getByTestId('sync-alert-overlap-gist-delayed').textContent).toContain(
      'WebDAV',
    )
    expect(screen.getByTestId('sync-replicas-redacted-summary').textContent).toContain(
      '上次已完成摘要',
    )
    view1.unmount()

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          overlapStatus: 'no_common_auto_replica',
        })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() =>
      expect(screen.getByTestId('sync-alert-overlap-no-common')).toBeTruthy(),
    )
    expect(screen.getByTestId('sync-alert-overlap-no-common').textContent).toContain('.tksnap')
  })

  it('删除 Gist 副本确认框明示「仅删除本机配置，不会删除云端密文」', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      if (cmd === 'sync_replica_delete') return sampleList({ replicas: [] })
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-delete-gist-1'))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.textContent).toContain('删除本地副本配置')
    expect(dialog.textContent).toContain('仅删除本机配置，不会删除云端密文')

    fireEvent.click(screen.getByRole('button', { name: '仅删除本机配置' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_delete', {
        replicaId: 'gist-1',
      }),
    )
  })
})
