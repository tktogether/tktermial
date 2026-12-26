//! Phase 1b 同步与快照纯内存 Zustand store。
//!
//! 硬性安全约束：
//! - 严禁写入 `localStorage` / `sessionStorage`；
//! - `pendingRecoveryCode` 仅驻留内存用于一次性展示，用户确认或锁屏即刻置 `null`；
//! - `preview` 仅包含脱敏 diff 与冲突元数据（零明文口令/私钥/TOTP secret）；
//! - `lockEpoch` 单调递增，用于丢弃锁屏前在途异步请求的过期回包。

import { create } from 'zustand'
import type {
  SnapshotPreviewDto,
  SyncConflictDto,
  SyncIpcError,
  SyncReplicasListDto,
  SyncStatusDto,
} from './api'

export type RecoveryCodeSource = 'create' | 'rotate'

export interface SyncStoreState {
  lockEpoch: number
  status: SyncStatusDto | null
  replicasSnapshot: SyncReplicasListDto | null
  syncRunning: boolean
  conflicts: SyncConflictDto[]
  preview: SnapshotPreviewDto | null
  pendingRecoveryCode: string | null
  pendingRecoverySource: RecoveryCodeSource | null
  busy: boolean
  error: SyncIpcError | null
  notice: string | null

  setStatus(status: SyncStatusDto | null): void
  setReplicasSnapshot(snapshot: SyncReplicasListDto | null): void
  setSyncRunning(running: boolean): void
  setConflicts(conflicts: SyncConflictDto[]): void
  setPreview(preview: SnapshotPreviewDto | null): void
  setPendingRecoveryCode(code: string, source: RecoveryCodeSource): void
  clearPendingRecoveryCode(): void
  setBusy(busy: boolean): void
  setError(error: SyncIpcError | null): void
  setNotice(notice: string | null): void
  /** 锁屏瞬态清理：立即清空恢复码、预览、冲突列表、副本快照、错误/提示并递增 `lockEpoch`。 */
  clearTransientOnLock(): void
  resetForTest(): void
}

function initialSnapshot() {
  return {
    lockEpoch: 0,
    status: null as SyncStatusDto | null,
    replicasSnapshot: null as SyncReplicasListDto | null,
    syncRunning: false,
    conflicts: [] as SyncConflictDto[],
    preview: null as SnapshotPreviewDto | null,
    pendingRecoveryCode: null as string | null,
    pendingRecoverySource: null as RecoveryCodeSource | null,
    busy: false,
    error: null as SyncIpcError | null,
    notice: null as string | null,
  }
}

export const useSyncStore = create<SyncStoreState>()((set) => ({
  ...initialSnapshot(),

  setStatus(status) {
    set({ status })
  },

  setReplicasSnapshot(replicasSnapshot) {
    set({ replicasSnapshot })
  },

  setSyncRunning(syncRunning) {
    set({ syncRunning })
  },

  setConflicts(conflicts) {
    set({ conflicts })
  },

  setPreview(preview) {
    set({ preview })
  },

  setPendingRecoveryCode(code, source) {
    set({ pendingRecoveryCode: code, pendingRecoverySource: source })
  },

  clearPendingRecoveryCode() {
    set({ pendingRecoveryCode: null, pendingRecoverySource: null })
  },

  setBusy(busy) {
    set({ busy })
  },

  setError(error) {
    set({ error })
  },

  setNotice(notice) {
    set({ notice })
  },

  clearTransientOnLock() {
    set((prev) => ({
      lockEpoch: prev.lockEpoch + 1,
      status: null,
      replicasSnapshot: null,
      syncRunning: false,
      conflicts: [],
      preview: null,
      pendingRecoveryCode: null,
      pendingRecoverySource: null,
      busy: false,
      error: null,
      notice: null,
    }))
  },

  resetForTest() {
    set(initialSnapshot())
  },
}))
