import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSyncStore } from '../syncStore'
import type {
  SnapshotPreviewDto,
  SyncConflictDto,
  SyncReplicasListDto,
  SyncStatusDto,
} from '../api'

function sampleStatus(overrides: Partial<SyncStatusDto> = {}): SyncStatusDto {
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
    pendingPushCount: 3,
    conflictCount: 1,
    lamportClock: 7,
    lastSyncError: null,
    ...overrides,
  }
}

function samplePreview(): SnapshotPreviewDto {
  return {
    preview_token: 'tok-abc',
    created_at_unix_ms: 1_790_000_000_000,
    scopes: ['config', 'credentials'],
    added: ['bookmark:1'],
    modified: [],
    unchanged_count: 2,
    conflicts: [],
    invalid_records: [],
  }
}

function sampleConflict(): SyncConflictDto {
  return {
    recordId: 'credential:abc',
    kind: 'credential',
    isHostOwned: true,
    allowedResolutions: ['keep_local', 'keep_remote'],
    hasTotp: true,
    remoteTargetHint: 'root@10.0.0.1:22',
    invalidReason: null,
    remoteDeleted: false,
    localDeleted: false,
    localRevisionCounter: 2,
    remoteRevisionCounter: 3,
    detectedAtUnixMs: 1_790_000_000_000,
  }
}

function sampleReplicasSnapshot(): SyncReplicasListDto {
  return {
    loadState: 'ok',
    unsupportedVersion: null,
    paused: false,
    syncRunning: true,
    schedulerStatus: 'syncing',
    replicaConfigEpoch: 2,
    overlapStatus: 'ok',
    remoteSpaceIssue: 'none',
    lastRunAtUnixMs: 1_790_000_000_000,
    lastErrorCode: null,
    lastRedactedSummary: null,
    lastPushedCount: 1,
    lastPulledCount: 0,
    lastFailedCount: 0,
    lastUncommittedUploadedCount: 0,
    vaultLockedSkippedCredentials: false,
    credentialSyncRemoteOverride: false,
    replicas: [],
  }
}

describe('useSyncStore', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    useSyncStore.getState().resetForTest()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('纯内存存储：全流程零 localStorage 与 sessionStorage 写入', () => {
    const lsSet = vi.spyOn(Storage.prototype, 'setItem')
    const store = useSyncStore.getState()
    store.setStatus(sampleStatus())
    store.setPendingRecoveryCode('AAAAA-BBBBB-CCCCC', 'create')
    store.setPreview(samplePreview())
    store.setConflicts([sampleConflict()])
    store.setError({ code: 'bad_credentials' })
    store.setNotice('已更新')
    store.setBusy(true)
    store.clearTransientOnLock()

    expect(lsSet).not.toHaveBeenCalled()
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)
  })

  it('clearTransientOnLock 清零恢复码/预览/冲突/错误并递增 lockEpoch', () => {
    const initialEpoch = useSyncStore.getState().lockEpoch
    const store = useSyncStore.getState()
    store.setStatus(sampleStatus())
    store.setReplicasSnapshot(sampleReplicasSnapshot())
    store.setSyncRunning(true)
    store.setPendingRecoveryCode('ABCDE-FGHIJ-KLMNO', 'rotate')
    store.setPreview(samplePreview())
    store.setConflicts([sampleConflict()])
    store.setError({ code: 'rollback_incomplete', backupSuffix: '12345' })
    store.setNotice('temp notice')
    store.setBusy(true)

    expect(useSyncStore.getState().replicasSnapshot?.replicaConfigEpoch).toBe(2)
    expect(useSyncStore.getState().syncRunning).toBe(true)

    useSyncStore.getState().clearTransientOnLock()

    const next = useSyncStore.getState()
    expect(next.lockEpoch).toBe(initialEpoch + 1)
    expect(next.status).toBeNull()
    expect(next.replicasSnapshot).toBeNull()
    expect(next.syncRunning).toBe(false)
    expect(next.pendingRecoveryCode).toBeNull()
    expect(next.pendingRecoverySource).toBeNull()
    expect(next.preview).toBeNull()
    expect(next.conflicts).toEqual([])
    expect(next.error).toBeNull()
    expect(next.notice).toBeNull()
    expect(next.busy).toBe(false)
  })

  it('clearPendingRecoveryCode 立即清除一次性恢复码', () => {
    useSyncStore.getState().setPendingRecoveryCode('XXXXX-YYYYY', 'create')
    expect(useSyncStore.getState().pendingRecoveryCode).toBe('XXXXX-YYYYY')
    useSyncStore.getState().clearPendingRecoveryCode()
    expect(useSyncStore.getState().pendingRecoveryCode).toBeNull()
    expect(useSyncStore.getState().pendingRecoverySource).toBeNull()
  })
})
