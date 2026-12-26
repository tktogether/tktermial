import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import '../../../i18n'
import SyncAndBackupSection from '../SyncAndBackupSection'
import { useAppLockStore } from '../../appLock/appLockStore'
import { dispatchAppLockUiClose } from '../../appLock/api'
import { useSyncStore } from '../../sync/syncStore'
import type { SnapshotPreviewDto, SyncConflictDto, SyncStatusDto } from '../../sync/api'

import * as clipboard from '../../terminal/clipboard'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('../../terminal/clipboard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../terminal/clipboard')>()
  return {
    ...actual,
    writeClipboardText: vi.fn().mockResolvedValue(true),
  }
})

const invokeMock = vi.mocked(invoke)

function missingStatus(): SyncStatusDto {
  return {
    initialized: false,
    loadState: 'missing',
    unsupportedVersion: null,
    spaceId: null,
    deviceId: null,
    deviceDisplayName: null,
    keyEpoch: null,
    previousEpochCount: 0,
    credentialSyncEnabled: false,
    pendingPushCount: 0,
    conflictCount: 0,
    lamportClock: 0,
    lastSyncError: null,
  }
}

function initializedStatus(overrides: Partial<SyncStatusDto> = {}): SyncStatusDto {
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
    pendingPushCount: 4,
    conflictCount: 2,
    lamportClock: 9,
    lastSyncError: null,
    ...overrides,
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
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

describe('SyncAndBackupSection', () => {
  it('创建空间：口令 <12 被拦截；成功后一次性恢复码须强制勾选才能完成并清除', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_status') return missingStatus()
      if (cmd === 'sync_create_space') {
        return {
          status: initializedStatus({ pendingPushCount: 0, conflictCount: 0 }),
          recoveryCode: 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE',
        }
      }
      if (cmd === 'sync_conflicts_list') return []
      return undefined
    })

    render(<SyncAndBackupSection />)
    await waitFor(() => expect(screen.getByTestId('sync-create-form')).toBeTruthy())

    fireEvent.change(screen.getByTestId('sync-create-pass'), { target: { value: 'short' } })
    fireEvent.change(screen.getByTestId('sync-create-confirm'), { target: { value: 'short' } })
    fireEvent.click(screen.getByTestId('sync-create-submit'))
    expect(screen.getByTestId('sync-local-error').textContent).toContain('12')
    expect(invokeMock).not.toHaveBeenCalledWith('sync_create_space', expect.anything())

    fireEvent.change(screen.getByTestId('sync-create-device'), { target: { value: '办公机' } })
    fireEvent.change(screen.getByTestId('sync-create-pass'), {
      target: { value: 'correct horse battery' },
    })
    fireEvent.change(screen.getByTestId('sync-create-confirm'), {
      target: { value: 'correct horse battery' },
    })
    fireEvent.click(screen.getByTestId('sync-create-submit'))

    await waitFor(() => expect(screen.getByTestId('sync-recovery-panel')).toBeTruthy())
    expect(screen.getByTestId('sync-recovery-code').textContent).toBe(
      'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE',
    )
    const doneBtn = screen.getByTestId('sync-recovery-done') as HTMLButtonElement
    expect(doneBtn.disabled).toBe(true)

    fireEvent.click(screen.getByTestId('sync-recovery-copy'))
    await waitFor(() =>
      expect(clipboard.writeClipboardText).toHaveBeenCalledWith(
        'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE',
        { sensitive: true },
      ),
    )

    fireEvent.click(screen.getByTestId('sync-recovery-ack'))
    expect(doneBtn.disabled).toBe(false)

    fireEvent.click(doneBtn)
    expect(useSyncStore.getState().pendingRecoveryCode).toBeNull()
    expect(screen.queryByTestId('sync-recovery-panel')).toBeNull()
  })

  it('加入空间：支持文件选择与粘贴密文双入口，清晰展示 space_already_exists 错误', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_status') return missingStatus()
      if (cmd === 'sync_pick_manifest_path') return 'D:\\sync\\space.tkman'
      if (cmd === 'sync_join_space') {
        throw { code: 'space_already_exists', message: 'sync space already exists' }
      }
      return undefined
    })

    render(<SyncAndBackupSection />)
    await waitFor(() => expect(screen.getByTestId('sync-tab-join')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sync-tab-join'))

    // 文件模式
    fireEvent.click(screen.getByTestId('sync-join-pick-btn'))
    await waitFor(() =>
      expect(
        (screen.getByTestId('sync-join-manifest-path') as HTMLInputElement).value,
      ).toBe('D:\\sync\\space.tkman'),
    )
    fireEvent.change(screen.getByTestId('sync-join-secret'), {
      target: { value: 'very strong passphrase' },
    })
    fireEvent.click(screen.getByTestId('sync-join-submit'))
    await waitFor(() =>
      expect(screen.getByTestId('sync-store-error').textContent).toContain('已存在'),
    )

    // 粘贴密文模式 + 恢复码切换
    fireEvent.click(screen.getByTestId('sync-join-source-paste'))
    fireEvent.click(screen.getByTestId('sync-join-auth-recovery'))
    fireEvent.change(screen.getByTestId('sync-join-manifest-b64'), {
      target: { value: 'VEtNQU4xAA==' },
    })
    fireEvent.change(screen.getByTestId('sync-join-secret'), {
      target: { value: 'ABCDE-FGHIJ' },
    })
    fireEvent.click(screen.getByTestId('sync-join-submit'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_join_space', {
        manifestPath: null,
        manifestB64: 'VEtNQU4xAA==',
        authMode: 'recovery_code',
        secret: 'ABCDE-FGHIJ',
        deviceDisplayName: null,
      }),
    )
  })

  it('已初始化空间：修改口令与轮换根密钥发送正确 mode；退出空间动态警示待推送/冲突数与确认词门禁', async () => {
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'sync_status') return initializedStatus({ pendingPushCount: 5, conflictCount: 2 })
      if (cmd === 'sync_conflicts_list') return []
      if (cmd === 'sync_set_credential_sync') {
        return initializedStatus({
          pendingPushCount: 5,
          conflictCount: 2,
          credentialSyncEnabled: false,
        })
      }
      if (cmd === 'sync_pick_manifest_path') return 'D:\\sync\\out.tkman'
      if (cmd === 'sync_export_manifest') {
        const a = args as { path: string; overwrite: boolean }
        if (!a.overwrite) throw { code: 'already_exists', message: 'exists' }
        return { bytesWritten: 512 }
      }
      if (cmd === 'sync_rotate_passphrase_or_key') {
        return {
          status: initializedStatus({
            keyEpoch: 2,
            previousEpochCount: 1,
            pendingPushCount: 5,
            conflictCount: 2,
          }),
          newRecoveryCode: 'NEWWW-RECOV-ERYCO',
        }
      }
      if (cmd === 'sync_leave_local_space') {
        return { backupFile: 'local_sync_index.json.bak-leave-100' }
      }
      return undefined
    })

    render(<SyncAndBackupSection />)
    await waitFor(() => expect(screen.getByTestId('sync-initialized-panel')).toBeTruthy())

    // I-1 + M-6：凭证同步开关使用标准 settings-switch-input 并调用 sync_set_credential_sync
    const credToggle = screen.getByTestId('sync-credential-sync-toggle') as HTMLInputElement
    expect(credToggle.classList.contains('settings-switch-input')).toBe(true)
    fireEvent.click(credToggle)
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_set_credential_sync', { enabled: false }),
    )

    // M-6：导出 .tkman 默认 overwrite=false，already_exists 弹窗确认覆盖
    fireEvent.click(screen.getByTestId('sync-export-manifest-btn'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_export_manifest', {
        path: 'D:\\sync\\out.tkman',
        overwrite: false,
      }),
    )
    await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain('.tkman'))
    fireEvent.click(screen.getByRole('button', { name: '确认覆盖' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_export_manifest', {
        path: 'D:\\sync\\out.tkman',
        overwrite: true,
      }),
    )

    // 切换至轮换根密钥
    fireEvent.click(screen.getByTestId('sync-toggle-rotate-btn'))
    fireEvent.click(screen.getByTestId('sync-rotate-mode-key'))
    fireEvent.change(screen.getByTestId('sync-rotate-current'), {
      target: { value: 'old strong passphrase' },
    })
    fireEvent.change(screen.getByTestId('sync-rotate-new'), {
      target: { value: 'new strong passphrase' },
    })
    fireEvent.change(screen.getByTestId('sync-rotate-confirm'), {
      target: { value: 'new strong passphrase' },
    })
    fireEvent.click(screen.getByTestId('sync-rotate-submit'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_rotate_passphrase_or_key', {
        request: {
          mode: 'rotateRootKey',
          authMode: 'passphrase',
          currentSecret: 'old strong passphrase',
          newPassphrase: 'new strong passphrase',
          newPassphraseConfirm: 'new strong passphrase',
        },
      }),
    )
    await waitFor(() => expect(screen.getByTestId('sync-recovery-panel')).toBeTruthy())

    // 退出空间确认词门禁 + 动态计数
    fireEvent.click(screen.getByTestId('sync-leave-btn'))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.textContent).toContain('5')
    expect(dialog.textContent).toContain('2')
    expect(dialog.textContent).toContain('.bak-leave-')
    const submitLeave = screen.getByTestId('sync-leave-confirm-submit') as HTMLButtonElement
    expect(submitLeave.disabled).toBe(true)

    fireEvent.change(screen.getByTestId('sync-leave-confirm-input'), { target: { value: '退出' } })
    expect(submitLeave.disabled).toBe(false)
    fireEvent.click(submitLeave)
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_leave_local_space', {
        confirmation: '退出',
      }),
    )
  })

  it('corrupt 可经 RESET/重置 确认重置；unsupported_version 只读保护禁重置', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_status') {
        return { ...missingStatus(), loadState: 'unsupported_version', unsupportedVersion: '99' }
      }
      return undefined
    })
    const { unmount } = render(<SyncAndBackupSection />)
    await waitFor(() => expect(screen.getByTestId('sync-unsupported-banner')).toBeTruthy())
    expect(screen.queryByTestId('sync-reset-corrupt-btn')).toBeNull()
    unmount()

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_status') return { ...missingStatus(), loadState: 'corrupt' }
      if (cmd === 'sync_reset_corrupt_index') {
        return { backupFile: 'local_sync_index.json.bak-corrupt-123' }
      }
      return undefined
    })
    render(<SyncAndBackupSection />)
    await waitFor(() => expect(screen.getByTestId('sync-reset-corrupt-btn')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sync-reset-corrupt-btn'))
    const resetSubmit = screen.getByTestId('sync-reset-confirm-submit') as HTMLButtonElement
    expect(resetSubmit.disabled).toBe(true)
    fireEvent.change(screen.getByTestId('sync-reset-confirm-input'), {
      target: { value: 'RESET' },
    })
    expect(resetSubmit.disabled).toBe(false)
    fireEvent.click(resetSubmit)
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_reset_corrupt_index', {
        confirmation: 'RESET',
      }),
    )
  })

  it('快照导出：含凭证二次确认、default overwrite=false 与 already_exists 覆盖确认', async () => {
    let exportCalls = 0
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_status') return missingStatus()
      if (cmd === 'sync_pick_snapshot_export_path') return 'D:\\backup\\a.tksnap'
      if (cmd === 'sync_snapshot_export') {
        exportCalls += 1
        if (exportCalls === 1) throw { code: 'already_exists', message: 'exists' }
        return { bytesWritten: 2048 }
      }
      return undefined
    })

    render(<SyncAndBackupSection />)
    await waitFor(() => expect(screen.getByTestId('sync-snapshot-export-panel')).toBeTruthy())

    fireEvent.click(screen.getByTestId('sync-snap-scope-credentials'))
    expect(screen.getByTestId('sync-snap-creds-hint')).toBeTruthy()
    fireEvent.click(screen.getByTestId('sync-snap-export-pick'))
    await waitFor(() =>
      expect(
        (screen.getByTestId('sync-snap-export-path') as HTMLInputElement).value,
      ).toBe('D:\\backup\\a.tksnap'),
    )
    fireEvent.change(screen.getByTestId('sync-snap-export-pass'), {
      target: { value: 'snapshot pass phrase 123' },
    })
    fireEvent.change(screen.getByTestId('sync-snap-export-confirm'), {
      target: { value: 'snapshot pass phrase 123' },
    })
    fireEvent.click(screen.getByTestId('sync-snap-export-submit'))

    // 含凭证二次确认对话框
    const credConfirm = screen.getByRole('alertdialog')
    expect(credConfirm.textContent).toContain('凭证')
    fireEvent.click(screen.getByRole('button', { name: '确认导出含凭证' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_snapshot_export', {
        request: expect.objectContaining({
          overwrite: false,
          confirmIncludeCredentials: true,
          scopes: ['config', 'credentials'],
        }),
      }),
    )

    // already_exists -> 覆盖确认
    await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain('已存在'))
    fireEvent.click(screen.getByRole('button', { name: '确认覆盖' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sync_snapshot_export', {
        request: expect.objectContaining({ overwrite: true }),
      }),
    )
  })

  it('快照预览裁决：无「应用到全部」；host-owned 与 TransferEvent 禁用 keep_both；syncIndexUpdateFailed 告警', async () => {
    const preview: SnapshotPreviewDto = {
      preview_token: 'prev-1',
      created_at_unix_ms: 1_790_000_000_000,
      scopes: ['credentials', 'history'],
      added: ['bookmark:1'],
      modified: [],
      unchanged_count: 1,
      conflicts: [
        {
          record_id: 'credential:host1',
          kind: 'credential',
          is_host_owned: true,
          allowed_resolutions: ['keep_local', 'keep_remote', 'keep_both'],
          has_totp: true,
          remote_target_hint: 'admin@10.0.0.2:22',
          invalid_reason: null,
        },
        {
          record_id: 'transfer:tx1',
          kind: 'transfer_event',
          is_host_owned: false,
          allowed_resolutions: ['keep_local', 'keep_remote', 'keep_both'],
          has_totp: false,
          remote_target_hint: null,
          invalid_reason: null,
        },
      ],
      invalid_records: [],
    }
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_status') return missingStatus()
      if (cmd === 'sync_pick_snapshot_import_path') return 'D:\\backup\\in.tksnap'
      if (cmd === 'sync_snapshot_preview') return preview
      if (cmd === 'sync_snapshot_apply') {
        return {
          addedCount: 1,
          updatedCount: 1,
          skippedCount: 1,
          invalidCount: 0,
          backupSuffix: '999',
          syncDirtyEnqueued: 0,
          syncIndexUpdateFailed: true,
        }
      }
      return undefined
    })

    render(<SyncAndBackupSection />)
    await waitFor(() => expect(screen.getByTestId('sync-snap-import-pick')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sync-snap-import-pick'))
    await waitFor(() =>
      expect(
        (screen.getByTestId('sync-snap-import-path') as HTMLInputElement).value,
      ).toBe('D:\\backup\\in.tksnap'),
    )
    fireEvent.change(screen.getByTestId('sync-snap-import-pass'), {
      target: { value: 'decrypt pass phrase 123' },
    })
    fireEvent.click(screen.getByTestId('sync-snap-preview-btn'))

    await waitFor(() => expect(screen.getByTestId('sync-snap-preview-box')).toBeTruthy())
    expect(screen.queryByText(/应用到全部/)).toBeNull()

    // host-owned 与 transfer_event 防御性禁用 keep_both
    expect(
      (screen.getByTestId('sync-snap-decision-credential:host1-keep_both') as HTMLInputElement)
        .disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId('sync-snap-decision-transfer:tx1-keep_both') as HTMLInputElement)
        .disabled,
    ).toBe(true)

    const applyBtn = screen.getByTestId('sync-snap-apply-btn') as HTMLButtonElement
    expect(applyBtn.disabled).toBe(true)
    fireEvent.click(screen.getByTestId('sync-snap-decision-credential:host1-keep_remote'))
    fireEvent.click(screen.getByTestId('sync-snap-decision-transfer:tx1-keep_local'))
    expect(applyBtn.disabled).toBe(false)

    fireEvent.click(applyBtn)
    await waitFor(() =>
      expect(screen.getByTestId('sync-index-update-failed-warning')).toBeTruthy(),
    )
    expect(screen.getByTestId('sync-apply-backup-row').textContent).toContain(
      '.bak-snapshot-999',
    )
    expect(screen.getByTestId('sync-apply-open-dir')).toBeTruthy()
  })

  it('rollback_incomplete 显示 backupSuffix 人工恢复指引与打开数据目录按钮', async () => {
    useSyncStore.getState().setPreview({
      preview_token: 'prev-rb',
      created_at_unix_ms: 1_790_000_000_000,
      scopes: ['config'],
      added: ['bookmark:1'],
      modified: [],
      unchanged_count: 0,
      conflicts: [],
      invalid_records: [],
    })
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_status') return missingStatus()
      if (cmd === 'sync_snapshot_apply') {
        throw {
          code: 'rollback_incomplete',
          message: 'rollback incomplete',
          backupSuffix: '1790001234',
        }
      }
      if (cmd === 'data_store_reveal_target') {
        return { target: 'data_dir', fellBackToDataDir: false }
      }
      return undefined
    })

    render(<SyncAndBackupSection />)
    fireEvent.click(screen.getByTestId('sync-snap-apply-btn'))
    await waitFor(() =>
      expect(screen.getByTestId('sync-rollback-incomplete-banner').textContent).toContain(
        '1790001234',
      ),
    )
    fireEvent.click(screen.getByTestId('sync-rollback-open-dir'))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('data_store_reveal_target', {
        target: 'data_dir',
      }),
    )
  })

  it('持久化冲突中心：connection_event 禁用自动应用；host-owned 禁用 keep_both', async () => {
    const conflicts: SyncConflictDto[] = [
      {
        recordId: 'conn:c1',
        kind: 'connection_event',
        isHostOwned: false,
        allowedResolutions: ['keep_local', 'keep_remote'],
        hasTotp: false,
        remoteTargetHint: null,
        invalidReason: null,
        remoteDeleted: false,
        localDeleted: false,
        localRevisionCounter: 1,
        remoteRevisionCounter: 2,
        detectedAtUnixMs: 1_790_000_000_000,
      },
      {
        recordId: 'credential:h1',
        kind: 'credential',
        isHostOwned: true,
        allowedResolutions: ['keep_local', 'keep_remote', 'keep_both'],
        hasTotp: false,
        remoteTargetHint: 'u@host:22',
        invalidReason: null,
        remoteDeleted: false,
        localDeleted: false,
        localRevisionCounter: 1,
        remoteRevisionCounter: 2,
        detectedAtUnixMs: 1_790_000_000_000,
      },
    ]
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_status') return initializedStatus()
      if (cmd === 'sync_conflicts_list') return conflicts
      return undefined
    })

    render(<SyncAndBackupSection />)
    await waitFor(() => expect(screen.getByTestId('sync-conflicts-list')).toBeTruthy())
    expect(screen.getByText(/暂不支持自动应用/)).toBeTruthy()
    expect(
      (screen.getByTestId('sync-resolve-conn:c1-keep_remote') as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByTestId('sync-resolve-credential:h1-keep_both') as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('锁屏立即清空草稿与恢复码；过期 lockEpoch 丢弃在途旧回包', async () => {
    const slowCreate = deferred<{ status: SyncStatusDto; recoveryCode: string }>()
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'sync_status') return missingStatus()
      if (cmd === 'sync_create_space') return slowCreate.promise
      return undefined
    })

    render(<SyncAndBackupSection />)
    await waitFor(() => expect(screen.getByTestId('sync-create-form')).toBeTruthy())

    fireEvent.change(screen.getByTestId('sync-create-pass'), {
      target: { value: 'super secret passphrase' },
    })
    fireEvent.change(screen.getByTestId('sync-create-confirm'), {
      target: { value: 'super secret passphrase' },
    })
    fireEvent.click(screen.getByTestId('sync-create-submit'))

    // 锁屏事件触发
    await act(async () => {
      useAppLockStore.setState((s) => ({
        status: s.status ? { ...s.status, locked: true } : null,
      }))
      useSyncStore.getState().clearTransientOnLock()
      dispatchAppLockUiClose()
    })

    expect((screen.getByTestId('sync-create-pass') as HTMLInputElement).value).toBe('')
    expect((screen.getByTestId('sync-create-confirm') as HTMLInputElement).value).toBe('')

    // 在途旧请求返回 -> 必须因 lockEpoch 失配而丢弃
    await act(async () => {
      slowCreate.resolve({
        status: initializedStatus(),
        recoveryCode: 'STALE-RECOVERY-CODE',
      })
      await slowCreate.promise
    })

    expect(useSyncStore.getState().pendingRecoveryCode).toBeNull()
    expect(useSyncStore.getState().status).toBeNull()
  })
})
