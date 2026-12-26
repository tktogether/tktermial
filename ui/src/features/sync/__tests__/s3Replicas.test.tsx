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

function sampleS3Replica(overrides: Partial<SyncReplicaDto> = {}): SyncReplicaDto {
  return {
    id: 's3-1',
    displayName: 'Cloudflare R2 同步桶',
    kind: 's3',
    enabled: true,
    endpointUrl: 'https://account.r2.cloudflarestorage.com',
    pathPrefix: 'tktermial-sync',
    authMode: 'auto',
    allowInsecureHttpLoopback: false,
    hasCredentials: true,
    region: 'auto',
    bucket: 'tktermial-vault',
    pathStyle: false,
    hasSessionToken: false,
    bucketContainsDot: false,
    fingerprint: 'fedcba9876543210',
    lastSyncAtUnixMs: 1_790_000_000_000,
    lastErrorCode: null,
    lastCapabilities: {
      supports_conditional_write: true,
      supports_etag: true,
      supports_pagination: true,
      supports_rate_limit_hint: true,
      supports_directory_listing: true,
      binary_safe: true,
      auth_schemes: ['sigv4'],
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
    lastRedactedSummary: 'sync_run replica_kind=s3 status=success pushed=1 pulled=1',
    lastPushedCount: 1,
    lastPulledCount: 1,
    lastFailedCount: 0,
    lastUncommittedUploadedCount: 0,
    vaultLockedSkippedCredentials: false,
    credentialSyncRemoteOverride: false,
    replicas: [sampleS3Replica()],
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

describe('S3 replicas UI', () => {
  it('列表卡片正确展示 S3 脱敏信息、能力标签（SigV4 / 分页列举）及含点号 bucket TLS 提示', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          replicas: [
            sampleS3Replica({
              bucket: 'my.dotted.bucket',
              bucketContainsDot: true,
              pathStyle: false,
              hasSessionToken: true,
            }),
          ],
        })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    expect(screen.getByTestId('sync-replica-kind-s3-1').textContent).toBe('S3')
    expect(screen.getByTestId('sync-replica-path-style-s3-1').textContent).toBe('Virtual-Hosted')
    expect(screen.getByTestId('sync-replica-session-token-s3-1').textContent).toBe('含临时 Token')
    expect(screen.getByTestId('sync-replica-bucket-s3-1').textContent).toBe('my.dotted.bucket')
    expect(screen.getByTestId('sync-replica-region-s3-1').textContent).toBe('auto')
    expect(screen.getByTestId('sync-replica-bucket-dot-s3-1').textContent).toContain('TLS 通配证书')
    expect(screen.getByTestId('sync-replica-s3-1-caps').textContent).toContain('分页列举')
    expect(screen.getByTestId('sync-replica-s3-1-caps').textContent).toContain('SigV4')
    expect(
      screen.getByTestId('sync-replica-toggle-s3-1').classList.contains('settings-switch-input'),
    ).toBe(true)
  })

  it('添加 S3 副本：回环 HTTP 自动强制 pathStyle 并禁用取消勾选，含点号 bucket 显示 TLS 提示，region 归一化小写', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList({ replicas: [] })
      if (cmd === 'sync_replica_upsert') return sampleS3Replica()
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-empty')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 's3' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-name-input'), {
      target: { value: 'MinIO 本机调试' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-endpoint-input'), {
      target: { value: 'http://127.0.0.1:9000' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-bucket-input'), {
      target: { value: 'sync.dot.bucket' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-region-input'), {
      target: { value: 'US-EAST-1' },
    })

    // 未开启 pathStyle 且 bucket 含点号时展示温和 TLS 通配证书提示
    expect(screen.getByTestId('sync-replica-s3-bucket-dot-warning').textContent).toContain(
      'TLS 通配证书',
    )

    const loopbackCheckbox = screen.getByTestId('sync-replica-loopback-checkbox') as HTMLInputElement
    const pathStyleCheckbox = screen.getByTestId('sync-replica-path-style-checkbox') as HTMLInputElement
    expect(loopbackCheckbox.closest('label')?.classList.contains('checkbox-item')).toBe(true)
    expect(pathStyleCheckbox.closest('label')?.classList.contains('checkbox-item')).toBe(true)

    fireEvent.click(loopbackCheckbox)
    expect(pathStyleCheckbox.checked).toBe(true)
    expect(pathStyleCheckbox.disabled).toBe(true)
    expect(screen.getByTestId('sync-replica-path-style-forced-hint')).toBeTruthy()
    // 强制开启 pathStyle 后不再显示 virtual-hosted-style TLS 提示
    expect(screen.queryByTestId('sync-replica-s3-bucket-dot-warning')).toBeNull()

    fireEvent.change(screen.getByTestId('sync-replica-access-key-input'), {
      target: { value: 'AKIAEXAMPLE123' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-secret-key-input'), {
      target: { value: 'secret-key-value-xyz' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-session-token-input'), {
      target: { value: 'sts-temp-token' },
    })

    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_upsert', {
        request: expect.objectContaining({
          id: null,
          kind: 's3',
          displayName: 'MinIO 本机调试',
          endpointUrl: 'http://127.0.0.1:9000',
          bucket: 'sync.dot.bucket',
          region: 'us-east-1',
          pathStyle: true,
          allowInsecureHttpLoopback: true,
          accessKeyId: 'AKIAEXAMPLE123',
          secretAccessKey: 'secret-key-value-xyz',
          sessionToken: 'sts-temp-token',
          clearSessionToken: false,
        }),
      }),
    )
  })

  it('编辑已有 S3 副本：锁定类型下拉框、保留 disabled 态 enabled=false、clearSessionToken 互斥清空并提交', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          replicas: [
            sampleS3Replica({
              enabled: false,
              hasSessionToken: true,
              region: 'us-east-1',
            }),
          ],
        })
      }
      if (cmd === 'sync_replica_upsert') {
        return sampleS3Replica({ enabled: false, hasSessionToken: false })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-edit-s3-1'))
    const kindSelect = screen.getByTestId('sync-replica-kind-select') as HTMLSelectElement
    expect(kindSelect.value).toBe('s3')
    expect(kindSelect.disabled).toBe(true)
    expect(screen.getByTestId('sync-replica-kind-locked-hint')).toBeTruthy()

    // 仅改变 region 大小写不应触发 F-7 四要素变更阻断
    fireEvent.change(screen.getByTestId('sync-replica-region-input'), {
      target: { value: 'US-EAST-1' },
    })
    expect(screen.queryByTestId('sync-replica-s3-scope-changed-hint')).toBeNull()

    const tokInput = screen.getByTestId('sync-replica-session-token-input') as HTMLInputElement
    fireEvent.change(tokInput, { target: { value: 'draft-new-token' } })
    expect(tokInput.value).toBe('draft-new-token')

    const clearCheckbox = screen.getByTestId(
      'sync-replica-clear-session-token-checkbox',
    ) as HTMLInputElement
    fireEvent.click(clearCheckbox)
    expect(tokInput.value).toBe('')
    expect(tokInput.disabled).toBe(true)

    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_upsert', {
        request: expect.objectContaining({
          id: 's3-1',
          kind: 's3',
          enabled: false,
          region: 'us-east-1',
          accessKeyId: null,
          secretAccessKey: null,
          sessionToken: null,
          clearSessionToken: true,
        }),
      }),
    )
  })

  it('F-7 四要素阻断：变更 origin / bucket / region / pathStyle 任一项且留空 AK/SK 均阻断保存与探测', async () => {
    const baseReplica = sampleS3Replica({
      endpointUrl: 'https://s3.us-east-1.amazonaws.com',
      bucket: 'bucket-alpha',
      region: 'us-east-1',
      pathStyle: false,
    })

    const cases: Array<{
      name: string
      mutate: () => void
    }> = [
      {
        name: 'origin',
        mutate: () =>
          fireEvent.change(screen.getByTestId('sync-replica-endpoint-input'), {
            target: { value: 'https://other-s3.example.com' },
          }),
      },
      {
        name: 'bucket',
        mutate: () =>
          fireEvent.change(screen.getByTestId('sync-replica-bucket-input'), {
            target: { value: 'bucket-beta' },
          }),
      },
      {
        name: 'region',
        mutate: () =>
          fireEvent.change(screen.getByTestId('sync-replica-region-input'), {
            target: { value: 'eu-central-1' },
          }),
      },
      {
        name: 'pathStyle',
        mutate: () => fireEvent.click(screen.getByTestId('sync-replica-path-style-checkbox')),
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
      fireEvent.click(screen.getByTestId('sync-replica-edit-s3-1'))

      c.mutate()
      expect(screen.getByTestId('sync-replica-s3-scope-changed-hint').textContent).toContain(
        'Access Key ID 与 Secret Access Key',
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

  it('半填 AK 或 SK 即时报错阻断保存与探测', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList({ replicas: [] })
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-empty')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 's3' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-name-input'), {
      target: { value: 'Half Creds S3' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-endpoint-input'), {
      target: { value: 'https://s3.us-east-1.amazonaws.com' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-bucket-input'), {
      target: { value: 'valid-bucket-name' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-region-input'), {
      target: { value: 'us-east-1' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-access-key-input'), {
      target: { value: 'ONLY_ACCESS_KEY' },
    })

    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('同时填写')
    expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_upsert', expect.anything())

    fireEvent.click(screen.getByTestId('sync-replica-form-test-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('同时填写')
    expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_test_connection', expect.anything())
  })

  it('锁屏 / 取消 / 切换类型 / 卸载立即擦除 AK / SK / SessionToken DOM 与草稿', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      return undefined
    })

    const { unmount } = render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 's3' },
    })

    const akEl = screen.getByTestId('sync-replica-access-key-input') as HTMLInputElement
    const skEl = screen.getByTestId('sync-replica-secret-key-input') as HTMLInputElement
    const tokEl = screen.getByTestId('sync-replica-session-token-input') as HTMLInputElement

    fireEvent.change(akEl, { target: { value: 'AKIA-SECRET-1' } })
    fireEvent.change(skEl, { target: { value: 'SK-SECRET-1' } })
    fireEvent.change(tokEl, { target: { value: 'TOK-SECRET-1' } })

    // 取消清空
    fireEvent.click(screen.getByTestId('sync-replica-cancel-btn'))
    expect(akEl.value).toBe('')
    expect(skEl.value).toBe('')
    expect(tokEl.value).toBe('')

    // 重新打开并模拟锁屏
    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 's3' },
    })
    const akEl2 = screen.getByTestId('sync-replica-access-key-input') as HTMLInputElement
    const skEl2 = screen.getByTestId('sync-replica-secret-key-input') as HTMLInputElement
    const tokEl2 = screen.getByTestId('sync-replica-session-token-input') as HTMLInputElement
    fireEvent.change(akEl2, { target: { value: 'AKIA-SECRET-2' } })
    fireEvent.change(skEl2, { target: { value: 'SK-SECRET-2' } })
    fireEvent.change(tokEl2, { target: { value: 'TOK-SECRET-2' } })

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

    expect(screen.queryByTestId('sync-replica-form')).toBeNull()
    expect(akEl2.value).toBe('')
    expect(skEl2.value).toBe('')
    expect(tokEl2.value).toBe('')

    // 解锁后测试卸载清空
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
      target: { value: 's3' },
    })
    const akEl3 = screen.getByTestId('sync-replica-access-key-input') as HTMLInputElement
    const skEl3 = screen.getByTestId('sync-replica-secret-key-input') as HTMLInputElement
    const tokEl3 = screen.getByTestId('sync-replica-session-token-input') as HTMLInputElement
    fireEvent.change(akEl3, { target: { value: 'AKIA-SECRET-3' } })
    fireEvent.change(skEl3, { target: { value: 'SK-SECRET-3' } })
    fireEvent.change(tokEl3, { target: { value: 'TOK-SECRET-3' } })

    unmount()
    expect(akEl3.value).toBe('')
    expect(skEl3.value).toBe('')
    expect(tokEl3.value).toBe('')
  })

  it('clock_skew / unsupported / auth 文案映射不回退 errInternal 且展示正确中文提示', async () => {
    expect(parseSyncIpcError({ code: 'clock_skew' }).code).toBe('clock_skew')
    expect(syncErrorMessageKey('clock_skew')).toBe('syncBackup.errClockSkew')
    expect(syncAdapterErrorMessageKey('clock_skew')).toBe('syncBackup.errClockSkew')

    expect(i18n.t(syncErrorMessageKey('clock_skew'))).toContain('系统时钟')
    expect(i18n.t(syncErrorMessageKey('clock_skew'))).toContain('Session Token')
    expect(i18n.t(syncErrorMessageKey('unsupported'))).toContain('301/307')
    expect(i18n.t(syncErrorMessageKey('auth'))).toContain('Session Token')
    expect(i18n.t(syncErrorMessageKey('replica_kind_unsupported'))).not.toContain('仅支持 WebDAV')

    const skewProbe: SyncReplicaProbeDto = {
      reachable: false,
      hasSpaceManifest: false,
      capabilities: null,
      errorCode: 'clock_skew',
    }
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      if (cmd === 'sync_replica_test_connection') return skewProbe
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sync-replica-test-s3-1'))
    await waitFor(() =>
      expect(screen.getByTestId('sync-replica-probe-s3-1').textContent).toContain('系统时钟'),
    )
  })

  it('删除 S3 副本确认框明示「仅删除本机配置，不会删除云端密文」', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      if (cmd === 'sync_replica_delete') return sampleList({ replicas: [] })
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-delete-s3-1'))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.textContent).toContain('删除本地副本配置')
    expect(dialog.textContent).toContain('仅删除本机配置，不会删除云端密文')

    fireEvent.click(screen.getByRole('button', { name: '仅删除本机配置' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_delete', {
        replicaId: 's3-1',
      }),
    )
  })

  it('[I-1] 勾选与取消勾选 clearSessionToken 仅清空 sessionToken，保留已填 AK/SK 的 DOM 与草稿', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          replicas: [sampleS3Replica({ hasSessionToken: true })],
        })
      }
      if (cmd === 'sync_replica_upsert') {
        return sampleS3Replica({ hasSessionToken: false })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-edit-s3-1'))
    const akEl = screen.getByTestId('sync-replica-access-key-input') as HTMLInputElement
    const skEl = screen.getByTestId('sync-replica-secret-key-input') as HTMLInputElement
    const tokEl = screen.getByTestId('sync-replica-session-token-input') as HTMLInputElement
    const clearCheckbox = screen.getByTestId(
      'sync-replica-clear-session-token-checkbox',
    ) as HTMLInputElement

    fireEvent.change(akEl, { target: { value: 'AKIA-KEEP-ME' } })
    fireEvent.change(skEl, { target: { value: 'SK-KEEP-ME' } })
    fireEvent.change(tokEl, { target: { value: 'TOK-CLEAR-ME' } })

    fireEvent.click(clearCheckbox)
    expect(tokEl.value).toBe('')
    expect(tokEl.disabled).toBe(true)
    expect(akEl.value).toBe('AKIA-KEEP-ME')
    expect(skEl.value).toBe('SK-KEEP-ME')

    fireEvent.click(clearCheckbox)
    expect(tokEl.disabled).toBe(false)
    expect(akEl.value).toBe('AKIA-KEEP-ME')
    expect(skEl.value).toBe('SK-KEEP-ME')

    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_upsert', {
        request: expect.objectContaining({
          id: 's3-1',
          kind: 's3',
          accessKeyId: 'AKIA-KEEP-ME',
          secretAccessKey: 'SK-KEEP-ME',
          sessionToken: null,
          clearSessionToken: false,
        }),
      }),
    )
  })

  it('[M-3] 编辑 S3 副本填新 sessionToken 或勾 clearSessionToken 但留空 AK/SK 且变更四要素时阻断保存与探测', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          replicas: [
            sampleS3Replica({
              endpointUrl: 'https://s3.us-east-1.amazonaws.com',
              bucket: 'bucket-alpha',
              region: 'us-east-1',
              pathStyle: false,
              hasSessionToken: true,
            }),
          ],
        })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sync-replica-edit-s3-1'))

    // 场景 A：仅填新 sessionToken，留空 AK/SK，修改 bucket
    fireEvent.change(screen.getByTestId('sync-replica-bucket-input'), {
      target: { value: 'bucket-gamma' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-session-token-input'), {
      target: { value: 'new-sts-token-only' },
    })
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('已变更')
    fireEvent.click(screen.getByTestId('sync-replica-form-test-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('已变更')
    expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_upsert', expect.anything())
    expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_test_connection', expect.anything())

    // 场景 B：勾选 clearSessionToken，留空 AK/SK，bucket 仍为新值
    fireEvent.click(screen.getByTestId('sync-replica-clear-session-token-checkbox'))
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('已变更')
    fireEvent.click(screen.getByTestId('sync-replica-form-test-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('已变更')
    expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_upsert', expect.anything())
    expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_test_connection', expect.anything())
  })

  it('[M-2] 编辑 pathStyle=false S3 副本勾选再取消勾选回环明文 HTTP 后自然恢复 pathStyle=false 且不误报 F-7', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          replicas: [
            sampleS3Replica({
              endpointUrl: 'https://s3.us-east-1.amazonaws.com',
              bucket: 'bucket-alpha',
              region: 'us-east-1',
              pathStyle: false,
            }),
          ],
        })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sync-replica-edit-s3-1'))

    const loopbackCheckbox = screen.getByTestId('sync-replica-loopback-checkbox') as HTMLInputElement
    const pathStyleCheckbox = screen.getByTestId('sync-replica-path-style-checkbox') as HTMLInputElement
    expect(pathStyleCheckbox.checked).toBe(false)
    expect(pathStyleCheckbox.disabled).toBe(false)

    fireEvent.click(loopbackCheckbox)
    expect(pathStyleCheckbox.checked).toBe(true)
    expect(pathStyleCheckbox.disabled).toBe(true)
    expect(screen.getByTestId('sync-replica-s3-scope-changed-hint')).toBeTruthy()

    fireEvent.click(loopbackCheckbox)
    expect(pathStyleCheckbox.checked).toBe(false)
    expect(pathStyleCheckbox.disabled).toBe(false)
    expect(screen.queryByTestId('sync-replica-s3-scope-changed-hint')).toBeNull()
  })

  it('[M-1/M-3] 异步保存与探测期间锁屏丢弃过期回包；pathStyle bucket 拒绝首尾非法字符与空格', async () => {
    let resolveSave!: (value: SyncReplicaDto) => void
    let resolveProbe!: (value: SyncReplicaProbeDto) => void
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'sync_replicas_list') return Promise.resolve(sampleList())
      if (cmd === 'sync_replica_upsert') {
        return new Promise<SyncReplicaDto>((resolve) => {
          resolveSave = resolve
        })
      }
      if (cmd === 'sync_replica_test_connection') {
        return new Promise<SyncReplicaProbeDto>((resolve) => {
          resolveProbe = resolve
        })
      }
      return Promise.resolve(undefined)
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    // pathStyle bucket 拒绝首尾非字母数字与内部空格
    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    fireEvent.change(screen.getByTestId('sync-replica-kind-select'), {
      target: { value: 's3' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-name-input'), {
      target: { value: 'Bad Bucket S3' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-endpoint-input'), {
      target: { value: 'HTTPS://s3.us-east-1.amazonaws.com' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-region-input'), {
      target: { value: 'us-east-1' },
    })
    fireEvent.click(screen.getByTestId('sync-replica-path-style-checkbox'))
    fireEvent.change(screen.getByTestId('sync-replica-bucket-input'), {
      target: { value: '.bad bucket_' },
    })
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('Bucket 名称格式无效')

    // 修正 bucket，填完整凭据，并发起探测与保存后锁屏
    fireEvent.change(screen.getByTestId('sync-replica-bucket-input'), {
      target: { value: 'Good_Bucket_1' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-access-key-input'), {
      target: { value: 'AKIA-INFLIGHT' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-secret-key-input'), {
      target: { value: 'SK-INFLIGHT' },
    })

    fireEvent.click(screen.getByTestId('sync-replica-form-test-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_test_connection', expect.anything()),
    )

    // 再发保存请求（测试按钮此时禁用，先完成保存前锁屏）
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_upsert', expect.anything()),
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

    await act(async () => {
      resolveProbe({
        reachable: true,
        hasSpaceManifest: true,
        capabilities: null,
        errorCode: null,
      })
      resolveSave(sampleS3Replica())
      await Promise.resolve()
    })

    expect(screen.queryByTestId('sync-replica-form-probe')).toBeNull()
    expect(screen.queryByTestId('sync-replicas-notice')).toBeNull()
    expect(useSyncStore.getState().replicasSnapshot).toBeNull()
  })
})
