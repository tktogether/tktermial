import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import '../../../i18n'
import WebDavReplicasPanel from '../../settings/WebDavReplicasPanel'
import SyncAndBackupSection from '../../settings/SyncAndBackupSection'
import { useAppLockStore } from '../../appLock/appLockStore'
import { dispatchAppLockUiClose } from '../../appLock/api'
import { useSyncStore } from '../syncStore'
import {
  filterAllowedResolutions,
  syncAdapterErrorMessageKey,
  type SyncConflictDto,
  type SyncReplicaDto,
  type SyncReplicasListDto,
  type SyncReplicaProbeDto,
  type SyncRunResultDto,
  type SyncSchedulerStatus,
  type SyncStatusDto,
} from '../api'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

function sampleReplica(overrides: Partial<SyncReplicaDto> = {}): SyncReplicaDto {
  return {
    id: 'rep-1',
    displayName: '家里 NAS WebDAV',
    kind: 'web_dav',
    enabled: true,
    endpointUrl: 'https://dav.example.com/webdav',
    pathPrefix: 'tktermial-sync',
    authMode: 'digest',
    allowInsecureHttpLoopback: false,
    hasCredentials: true,
    region: null,
    bucket: null,
    pathStyle: false,
    hasSessionToken: false,
    bucketContainsDot: false,
    fingerprint: '0123456789abcdef',
    lastSyncAtUnixMs: 1_790_000_000_000,
    lastErrorCode: null,
    lastCapabilities: {
      supports_conditional_write: true,
      supports_etag: true,
      supports_pagination: false,
      supports_rate_limit_hint: false,
      supports_directory_listing: true,
      binary_safe: true,
      auth_schemes: ['digest'],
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
    lastRedactedSummary: 'sync_run replica_kind=webdav status=success pushed=2 pulled=1',
    lastPushedCount: 2,
    lastPulledCount: 1,
    lastFailedCount: 0,
    lastUncommittedUploadedCount: 0,
    vaultLockedSkippedCredentials: false,
    credentialSyncRemoteOverride: false,
    replicas: [sampleReplica()],
    ...overrides,
  }
}

function initializedStatus(): SyncStatusDto {
  return {
    initialized: true,
    loadState: 'ok',
    unsupportedVersion: null,
    spaceId: '11111111-1111-1111-1111-111111111111',
    deviceId: '22222222-2222-2222-2222-222222222222',
    deviceDisplayName: '主力机',
    keyEpoch: 1,
    previousEpochCount: 0,
    credentialSyncEnabled: true,
    pendingPushCount: 1,
    conflictCount: 1,
    lamportClock: 5,
    lastSyncError: null,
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

describe('WebDavReplicasPanel', () => {
  it('展示副本脱敏字段、启用开关（settings-switch-input）及摘要计数，零密码回显', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({ lastUncommittedUploadedCount: 3 })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    expect(screen.getByText('家里 NAS WebDAV')).toBeTruthy()
    expect(screen.getByText('https://dav.example.com/webdav')).toBeTruthy()
    expect(screen.getByText('tktermial-sync')).toBeTruthy()
    expect(screen.getByText('0123456789abcdef')).toBeTruthy()
    expect(screen.getByTestId('sync-replica-creds-rep-1').textContent).toBe('已保存凭据')
    expect(
      screen.getByTestId('sync-replica-toggle-rep-1').classList.contains('settings-switch-input'),
    ).toBe(true)
    expect(screen.getByTestId('sync-replicas-summary-counts').textContent).toContain(
      '未提交上传 3',
    )
    expect(screen.getByTestId('sync-replicas-redacted-summary').textContent).toContain(
      'status=success',
    )
  })

  it('损坏态：确认词 RESET / 重置 触发重置并展示 backupFile 与打开数据目录按钮', async () => {
    let resetCalled = false
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return resetCalled
          ? sampleList({ loadState: 'missing', replicas: [] })
          : sampleList({ loadState: 'corrupt', replicas: [] })
      }
      if (cmd === 'sync_replicas_reset_corrupt') {
        resetCalled = true
        return { backupFile: 'sync_replicas.json.bak-corrupt-1790000000000' }
      }
      if (cmd === 'data_store_reveal_target') return undefined
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-corrupt-banner')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replicas-reset-corrupt-btn'))
    const submitBtn = screen.getByTestId('sync-replicas-reset-confirm-submit') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    fireEvent.change(screen.getByTestId('sync-replicas-reset-confirm-input'), {
      target: { value: '重置' },
    })
    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replicas_reset_corrupt', {
        confirmation: '重置',
      }),
    )
    await waitFor(() => expect(screen.getByTestId('sync-replicas-reset-result')).toBeTruthy())
    expect(screen.getByTestId('sync-replicas-reset-result').textContent).toContain(
      'sync_replicas.json.bak-corrupt-1790000000000',
    )

    fireEvent.click(screen.getByTestId('sync-replicas-reset-open-dir'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('data_store_reveal_target', {
        target: 'data_dir',
      }),
    )
  })

  it('未来版本与只读异常态：禁用/隐藏重置按钮', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          loadState: 'unsupported_version',
          unsupportedVersion: '99',
          replicas: [],
        })
      }
      return undefined
    })

    const { unmount } = render(<WebDavReplicasPanel />)
    await waitFor(() =>
      expect(screen.getByTestId('sync-replicas-unsupported-banner')).toBeTruthy(),
    )
    expect(screen.getByTestId('sync-replicas-unsupported-banner').textContent).toContain('99')
    expect(screen.queryByTestId('sync-replicas-reset-corrupt-btn')).toBeNull()
    unmount()

    for (const abnormal of ['payload_too_large', 'reparse_point', 'io'] as const) {
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'sync_replicas_list') {
          return sampleList({ loadState: abnormal, replicas: [] })
        }
        return undefined
      })
      const view = render(<WebDavReplicasPanel />)
      await waitFor(() =>
        expect(screen.getByTestId('sync-replicas-abnormal-banner')).toBeTruthy(),
      )
      expect(screen.queryByTestId('sync-replicas-reset-corrupt-btn')).toBeNull()
      view.unmount()
    }
  })

  it('添加/编辑表单：auth_mode=none 隐藏凭据并提示清除；编辑留空保留凭据；半填即时校验报错', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      if (cmd === 'sync_replica_upsert') return sampleReplica()
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    // 打开编辑表单
    fireEvent.click(screen.getByTestId('sync-replica-edit-rep-1'))
    expect(screen.getByTestId('sync-replica-creds-hint')).toBeTruthy()
    expect(
      screen.getByTestId('sync-replica-loopback-checkbox').closest('label')?.classList.contains('checkbox-item'),
    ).toBe(true)

    // 半填用户名报错
    fireEvent.change(screen.getByTestId('sync-replica-username-input'), {
      target: { value: 'alice' },
    })
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('同时填写')
    expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_upsert', expect.anything())

    // 清空用户名/密码留空保留既有凭据
    fireEvent.change(screen.getByTestId('sync-replica-username-input'), {
      target: { value: '' },
    })
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_upsert', {
        request: expect.objectContaining({
          id: 'rep-1',
          kind: 'web_dav',
          username: null,
          password: null,
        }),
      }),
    )

    // 切换 auth_mode=none 隐藏密码输入框并提示清除凭据
    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    fireEvent.change(screen.getByTestId('sync-replica-name-input'), {
      target: { value: 'Local Loopback' },
    })
    fireEvent.change(screen.getByTestId('sync-replica-endpoint-input'), {
      target: { value: 'http://127.0.0.1:8080/dav' },
    })
    // 未勾选回环明文 HTTP 应拒收
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('https://')

    fireEvent.click(screen.getByTestId('sync-replica-loopback-checkbox'))
    fireEvent.change(screen.getByTestId('sync-replica-auth-select'), {
      target: { value: 'none' },
    })
    expect(screen.queryByTestId('sync-replica-username-input')).toBeNull()
    expect(screen.queryByTestId('sync-replica-password-input')).toBeNull()
    expect(screen.getByTestId('sync-replica-auth-none-hint').textContent).toContain('清除已保存的凭据')

    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_upsert', {
        request: expect.objectContaining({
          id: null,
          kind: 'web_dav',
          authMode: 'none',
          allowInsecureHttpLoopback: true,
          username: null,
          password: null,
        }),
      }),
    )
  })

  it('锁屏与取消时立即清空密码草稿与内存快照', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-add-btn'))
    const pwInput = screen.getByTestId('sync-replica-password-input') as HTMLInputElement
    fireEvent.change(pwInput, { target: { value: 'super-secret-pw' } })
    expect(pwInput.value).toBe('super-secret-pw')

    // 模拟锁屏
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
    expect(useSyncStore.getState().replicasSnapshot).toBeNull()
    expect(pwInput.value).toBe('')
  })

  it('删除确认：应用内对话框明示仅删本机配置不删云端密文', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      if (cmd === 'sync_replica_delete') return sampleList({ replicas: [] })
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-delete-rep-1'))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.textContent).toContain('仅删除本机配置，不会删除云端密文')

    fireEvent.click(screen.getByRole('button', { name: '仅删除本机配置' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_delete', {
        replicaId: 'rep-1',
      }),
    )
    await waitFor(() =>
      expect(screen.getByTestId('sync-replicas-notice').textContent).toContain('云端密文未删除'),
    )
  })

  it('测试连接：展示可达性、space.enc 状态、能力标签及失败脱敏错误码', async () => {
    const okProbe: SyncReplicaProbeDto = {
      reachable: true,
      hasSpaceManifest: true,
      capabilities: {
        supports_conditional_write: false,
        supports_etag: true,
        supports_pagination: false,
        supports_rate_limit_hint: false,
        supports_directory_listing: true,
        binary_safe: true,
        auth_schemes: ['basic'],
      },
      errorCode: null,
    }
    const failProbe: SyncReplicaProbeDto = {
      reachable: false,
      hasSpaceManifest: false,
      capabilities: null,
      errorCode: 'auth',
    }
    let attempt = 0
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      if (cmd === 'sync_replica_test_connection') {
        attempt += 1
        return attempt === 1 ? okProbe : failProbe
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-test-rep-1'))
    await waitFor(() => expect(screen.getByTestId('sync-replica-probe-rep-1')).toBeTruthy())
    const okBox = screen.getByTestId('sync-replica-probe-rep-1')
    expect(okBox.textContent).toContain('连接可达')
    expect(okBox.textContent).toContain('已检测到远端 space.enc')
    expect(okBox.textContent).toContain('仅不可变对象')
    expect(okBox.textContent).toContain('ETag')
    expect(okBox.textContent).toContain('目录列举')

    fireEvent.click(screen.getByTestId('sync-replica-test-rep-1'))
    await waitFor(() =>
      expect(screen.getByTestId('sync-replica-probe-rep-1').textContent).toContain('远端认证失败'),
    )
  })

  it('立即同步/暂停/恢复与全部 7 态徽章（partial_success 绝不显示「已同步」）', async () => {
    const cases: Array<{ status: SyncSchedulerStatus; label: string }> = [
      { status: 'idle', label: '空闲' },
      { status: 'syncing', label: '同步中' },
      { status: 'partial_success', label: '部分成功' },
      { status: 'failed', label: '失败' },
      { status: 'waiting_network', label: '等待网络' },
      { status: 'vault_locked', label: '凭证库未解锁' },
      { status: 'paused', label: '已暂停' },
    ]
    for (const c of cases) {
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'sync_replicas_list') {
          return sampleList({ schedulerStatus: c.status, paused: c.status === 'paused' })
        }
        return undefined
      })
      const view = render(<WebDavReplicasPanel />)
      await waitFor(() =>
        expect(screen.getByTestId('sync-replicas-status-badge').textContent).toBe(c.label),
      )
      if (c.status === 'partial_success') {
        expect(screen.getByTestId('sync-replicas-status-badge').textContent).not.toContain(
          '已同步',
        )
      }
      view.unmount()
    }

    const runResult: SyncRunResultDto = {
      status: 'partial_success',
      replicaResults: [],
      pushedCount: 1,
      pulledCount: 0,
      conflictCount: 0,
      failedCount: 1,
      missingOrCorruptCount: 0,
      missingDeviceCount: 0,
      uncommittedUploadedCount: 0,
      vaultLockedSkippedCredentials: false,
      credentialSyncRemoteOverride: false,
      overlapStatus: 'ok',
      remoteSpaceIssue: 'none',
      errorCode: 'rate_limited',
      redactedSummary: 'partial',
    }
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      if (cmd === 'sync_run_now') return runResult
      if (cmd === 'sync_set_paused') {
        return sampleList({ paused: true, schedulerStatus: 'paused' })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-run-now-btn')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-run-now-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_run_now', { replicaId: null }),
    )
    await waitFor(() =>
      expect(screen.getByTestId('sync-replicas-error').textContent).toContain('限流'),
    )

    fireEvent.click(screen.getByTestId('sync-pause-toggle-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_set_paused', { paused: true }),
    )
    await waitFor(() =>
      expect(screen.getByTestId('sync-pause-toggle-btn').textContent).toContain('恢复同步'),
    )
  })

  it('告警横幅覆盖 key_epoch_upgrade_required / vaultLockedSkippedCredentials / no_common_auto_replica / credentialSyncRemoteOverride', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          vaultLockedSkippedCredentials: true,
          credentialSyncRemoteOverride: true,
          overlapStatus: 'no_common_auto_replica',
          remoteSpaceIssue: 'key_epoch_upgrade_required',
        })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() =>
      expect(screen.getByTestId('sync-alert-vault-locked-skipped')).toBeTruthy(),
    )
    expect(screen.getByTestId('sync-alert-cred-sync-override')).toBeTruthy()
    expect(screen.getByTestId('sync-alert-overlap-no-common').textContent).toContain(
      '仅局域网或快照可迁移',
    )
    expect(
      screen.getByTestId('sync-alert-remote-space-key_epoch_upgrade_required').textContent,
    ).toContain('吊销设备必须配合轮换根密钥')
  })

  it('墓碑冲突：展示「远端已删除」/「本地已删除」并依据 allowedResolutions 禁用 keep_both', async () => {
    const tombstoneConflicts: SyncConflictDto[] = [
      {
        recordId: 'bookmark:b1',
        kind: 'bookmark',
        isHostOwned: false,
        allowedResolutions: ['keep_local', 'keep_remote'],
        hasTotp: false,
        remoteTargetHint: null,
        invalidReason: null,
        remoteDeleted: true,
        localDeleted: false,
        localRevisionCounter: 3,
        remoteRevisionCounter: 4,
        detectedAtUnixMs: 1_790_000_000_000,
      },
      {
        recordId: 'group:g1',
        kind: 'group',
        isHostOwned: false,
        allowedResolutions: ['keep_local', 'keep_remote'],
        hasTotp: false,
        remoteTargetHint: null,
        invalidReason: null,
        remoteDeleted: false,
        localDeleted: true,
        localRevisionCounter: 2,
        remoteRevisionCounter: 5,
        detectedAtUnixMs: 1_790_000_000_000,
      },
    ]

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_status') return initializedStatus()
      if (cmd === 'sync_conflicts_list') return tombstoneConflicts
      if (cmd === 'sync_replicas_list') return sampleList()
      return undefined
    })

    render(<SyncAndBackupSection />)
    await waitFor(() => expect(screen.getByTestId('sync-conflicts-list')).toBeTruthy())

    expect(screen.getByTestId('sync-conflict-remote-deleted-bookmark:b1').textContent).toBe(
      '远端已删除',
    )
    expect(screen.getByTestId('sync-conflict-local-deleted-group:g1').textContent).toBe(
      '本地已删除',
    )
    expect(
      (screen.getByTestId('sync-resolve-bookmark:b1-keep_both') as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId('sync-resolve-group:g1-keep_both') as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId('sync-resolve-bookmark:b1-keep_remote') as HTMLButtonElement).disabled,
    ).toBe(false)
  })

  it('[I-1] 编辑禁用态副本并保存，保留 enabled: false 不被静默开启', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({ replicas: [sampleReplica({ enabled: false })] })
      }
      if (cmd === 'sync_replica_upsert') {
        return sampleReplica({ enabled: false })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-edit-rep-1'))
    fireEvent.change(screen.getByTestId('sync-replica-name-input'), {
      target: { value: '家里 NAS WebDAV (改名)' },
    })
    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_replica_upsert', {
        request: expect.objectContaining({
          id: 'rep-1',
          displayName: '家里 NAS WebDAV (改名)',
          enabled: false,
        }),
      }),
    )
  })

  it('[I-2] syncAdapterErrorMessageKey 覆盖全部 6 个新脱敏错误码且不回退 errInternal', () => {
    const codes = [
      'missing_device',
      'unknown_device',
      'replay_or_fork',
      'missing_record',
      'epoch_mismatch',
      'failed',
    ]
    for (const code of codes) {
      const key = syncAdapterErrorMessageKey(code)
      expect(key).not.toBe('syncBackup.errInternal')
      expect(key.startsWith('syncBackup.err')).toBe(true)
    }
  })

  it('[I-3] 跨源编辑 endpointUrl 且留空凭据时提示安全错误并阻断保存与探测', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') return sampleList()
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-replica-edit-rep-1'))
    fireEvent.change(screen.getByTestId('sync-replica-endpoint-input'), {
      target: { value: 'https://other-host.example.com/webdav' },
    })

    fireEvent.click(screen.getByTestId('sync-replica-save-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('已变更来源')
    expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_upsert', expect.anything())

    fireEvent.click(screen.getByTestId('sync-replica-form-test-btn'))
    expect(screen.getByTestId('sync-replica-form-error').textContent).toContain('已变更来源')
    expect(invokeMock).not.toHaveBeenCalledWith('sync_replica_test_connection', expect.anything())
  })

  it('[M-1/M-3] 列表类型徽章按 kind 分发；filterAllowedResolutions 对墓碑冲突防御性剔除 keep_both', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_replicas_list') {
        return sampleList({
          replicas: [
            sampleReplica({ id: 'rep-s3', kind: 's3' }),
            sampleReplica({ id: 'rep-gist', kind: 'gist' }),
            sampleReplica({ id: 'rep-lan', kind: 'lan' }),
          ],
        })
      }
      return undefined
    })

    render(<WebDavReplicasPanel />)
    await waitFor(() => expect(screen.getByTestId('sync-replicas-list')).toBeTruthy())
    expect(screen.getByTestId('sync-replica-kind-rep-s3').textContent).toBe('S3')
    expect(screen.getByTestId('sync-replica-kind-rep-gist').textContent).toBe('Gist')
    expect(screen.getByTestId('sync-replica-kind-rep-lan').textContent).toBe('局域网')

    expect(
      filterAllowedResolutions('bookmark', false, ['keep_local', 'keep_remote', 'keep_both'], true),
    ).toEqual(['keep_local', 'keep_remote'])
  })
})
