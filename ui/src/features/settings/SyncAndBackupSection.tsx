//! Phase 1b 设置页「同步与备份」分区组件（嵌入 `SettingsDialog`）。
//!
//! 涵盖：
//! - 同步空间状态、创建（一次性恢复码强制勾选清除门禁）、加入（`.tkman` 文件或粘贴密文）；
//! - 空间导出 `.tkman`（默认不覆盖）、凭证同步开关、改口令/轮换根密钥明确区分、
//!   退出本地空间（动态待推送/冲突数 + `退出`/`LEAVE` 确认词门禁）；
//! - `corrupt` 备份重置（`重置`/`RESET` 确认词）与 `unsupported_version` 只读保护禁重置；
//! - 加密快照 `.tksnap` 导出（含凭证二次确认、口令 ≥12、默认不覆盖）与解密预览/逐条冲突裁决
//!   （严禁「应用到全部」；`host-owned` 与 `transfer_event` 禁用 `keep_both`）；
//! - `syncIndexUpdateFailed` 非阻塞告警与 `rollback_incomplete` `backupSuffix` 人工恢复指引；
//! - 持久化冲突中心（仅已初始化空间可见，严格单条裁决；`connection_event` 提示暂不支持自动应用）；
//! - 锁屏即时清零全部敏感草稿/恢复码/预览，全部异步回调与 `finally` 校验 `!appLocked && lockEpoch`。

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, FolderOpen, KeyRound, Lock, RefreshCw, ShieldAlert } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import { useAlertDialogFocusTrap } from '../../components/useAlertDialogFocusTrap'
import { isUpdatePromptOpen } from '../../components/updatePromptGuard'
import { APP_LOCK_UI_CLOSE_EVENT, isAppLockedError } from '../appLock/api'
import { useAppLockStore } from '../appLock/appLockStore'
import {
  dataStoreErrorMessageKey,
  dataStoreRevealTarget,
  parseDataStoreErrorCode,
} from '../dataConsolidation/api'
import { writeClipboardText } from '../terminal/clipboard'
import {
  MIN_SYNC_PASSPHRASE_CHARS,
  filterAllowedResolutions,
  isLeaveConfirmValid,
  isMainWindowSyncAllowed,
  isResetConfirmValid,
  isSyncStatusDto,
  isValidSyncPassphrase,
  parseSyncIpcError,
  syncConflictResolve,
  syncConflictsList,
  syncCreateSpace,
  syncErrorMessageKey,
  syncExportManifest,
  syncJoinSpace,
  syncLeaveLocalSpace,
  syncPickManifestPath,
  syncPickSnapshotExportPath,
  syncPickSnapshotImportPath,
  syncResetCorruptIndex,
  syncRotatePassphraseOrKey,
  syncSetCredentialSync,
  syncSnapshotApply,
  syncSnapshotExport,
  syncSnapshotPreview,
  syncStatus,
  type ConflictResolution,
  type RecordKind,
  type SnapshotApplyResultDto,
  type SnapshotDecisionDto,
  type SnapshotScope,
  type SyncAuthMode,
  type SyncIpcError,
} from '../sync/api'
import { useSyncStore } from '../sync/syncStore'

function isGuardValid(startEpoch: number): boolean {
  return (
    useAppLockStore.getState().status?.locked !== true &&
    useSyncStore.getState().lockEpoch === startEpoch
  )
}

function resolutionLabelKey(resolution: ConflictResolution): string {
  switch (resolution) {
    case 'keep_local':
      return 'syncBackup.resKeepLocal'
    case 'keep_remote':
      return 'syncBackup.resKeepRemote'
    case 'keep_both':
      return 'syncBackup.resKeepBoth'
  }
}

function recordKindLabelKey(kind: RecordKind): string {
  switch (kind) {
    case 'bookmark':
      return 'syncBackup.kindBookmark'
    case 'group':
      return 'syncBackup.kindGroup'
    case 'credential':
      return 'syncBackup.kindCredential'
    case 'setting':
      return 'syncBackup.kindSetting'
    case 'connection_event':
      return 'syncBackup.kindConnectionEvent'
    case 'command_event':
      return 'syncBackup.kindCommandEvent'
    case 'transfer_event':
      return 'syncBackup.kindTransferEvent'
  }
}

interface TypedConfirmDialogProps {
  open: boolean
  title: string
  message: string
  warning?: string
  placeholder: string
  confirmLabel: string
  isValid: (input: string) => boolean
  busy: boolean
  onConfirm: (value: string) => void
  onCancel: () => void
  inputTestId: string
  confirmTestId: string
}

/** 带确认词门禁的应用内对话框（复用 `alertdialog` 栈与焦点陷阱，零原生弹窗）。 */
function TypedConfirmDialog({
  open,
  title,
  message,
  warning,
  placeholder,
  confirmLabel,
  isValid,
  busy,
  onConfirm,
  onCancel,
  inputTestId,
  confirmTestId,
}: TypedConfirmDialogProps) {
  const { t } = useTranslation()
  const panelRef = useRef<HTMLFormElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const { isTop, zIndex } = useAlertDialogFocusTrap({ open, panelRef })
  const [text, setText] = useState('')
  const inputId = useId()
  const cancelRef = useRef(onCancel)
  useEffect(() => {
    cancelRef.current = onCancel
  })

  useEffect(() => {
    if (!open || !isTop) return
    if (!isUpdatePromptOpen()) inputRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (isUpdatePromptOpen()) return
      cancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, isTop])

  if (!open) return null
  const canConfirm = isValid(text) && !busy

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <form
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className="overlay-panel confirm-dialog"
        noValidate
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault()
          if (!canConfirm) return
          onConfirm(text)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) {
            e.stopPropagation()
          }
        }}
      >
        <h2 className="overlay-title">{title}</h2>
        <p className="overlay-hint">{message}</p>
        {warning !== undefined && (
          <p className="sync-warning-text">{warning}</p>
        )}
        <div className="field">
          <label className="field-label" htmlFor={inputId}>
            {placeholder}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            className="input"
            type="text"
            value={text}
            data-testid={inputTestId}
            autoComplete="off"
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <div className="overlay-actions">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={onCancel}
          >
            {t('confirm.cancel')}
          </button>
          <button
            type="submit"
            className="btn btn-danger"
            data-testid={confirmTestId}
            disabled={!canConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </form>
    </div>
  )
}

export default function SyncAndBackupSection() {
  const { t } = useTranslation()
  const titleId = 'settings-section-syncBackup-title'
  const idSeed = useId()

  const status = useSyncStore((s) => s.status)
  const conflicts = useSyncStore((s) => s.conflicts)
  const preview = useSyncStore((s) => s.preview)
  const pendingRecoveryCode = useSyncStore((s) => s.pendingRecoveryCode)
  const pendingRecoverySource = useSyncStore((s) => s.pendingRecoverySource)
  const busy = useSyncStore((s) => s.busy)
  const storeError = useSyncStore((s) => s.error)
  const notice = useSyncStore((s) => s.notice)

  // —— 一次性恢复码确认状态 ——
  const [recoveryAck, setRecoveryAck] = useState(false)
  const [recoveryCopied, setRecoveryCopied] = useState(false)

  // —— 未初始化：创建 / 加入切换与草稿 ——
  const [initTab, setInitTab] = useState<'create' | 'join'>('create')
  const [createDeviceName, setCreateDeviceName] = useState('')
  const [createPass, setCreatePass] = useState('')
  const [createConfirm, setCreateConfirm] = useState('')

  const [joinSource, setJoinSource] = useState<'file' | 'paste'>('file')
  const [joinManifestPath, setJoinManifestPath] = useState('')
  const [joinManifestB64, setJoinManifestB64] = useState('')
  const [joinAuthMode, setJoinAuthMode] = useState<SyncAuthMode>('passphrase')
  const [joinSecret, setJoinSecret] = useState('')
  const [joinDeviceName, setJoinDeviceName] = useState('')

  // —— 已初始化：改口令 / 轮换根密钥 ——
  const [rotateOpen, setRotateOpen] = useState(false)
  const [rotateMode, setRotateMode] = useState<'changePassphrase' | 'rotateRootKey'>(
    'changePassphrase',
  )
  const [rotateAuthMode, setRotateAuthMode] = useState<SyncAuthMode>('passphrase')
  const [rotateCurrentSecret, setRotateCurrentSecret] = useState('')
  const [rotateNewPass, setRotateNewPass] = useState('')
  const [rotateNewConfirm, setRotateNewConfirm] = useState('')

  // —— 导出 .tkman 覆盖确认 ——
  const [pendingManifestOverwritePath, setPendingManifestOverwritePath] = useState<
    string | null
  >(null)

  // —— 退出 / 损坏重置确认对话框 ——
  const [leaveDialogOpen, setLeaveDialogOpen] = useState(false)
  const [resetDialogOpen, setResetDialogOpen] = useState(false)

  // —— 加密快照导出 ——
  const [snapScopeConfig, setSnapScopeConfig] = useState(true)
  const [snapScopeCreds, setSnapScopeCreds] = useState(false)
  const [snapScopeHistory, setSnapScopeHistory] = useState(false)
  const [snapIncludeCmdHistory, setSnapIncludeCmdHistory] = useState(false)
  const [snapExportPath, setSnapExportPath] = useState('')
  const [snapExportPass, setSnapExportPass] = useState('')
  const [snapExportConfirm, setSnapExportConfirm] = useState('')
  const [pendingCredExportConfirm, setPendingCredExportConfirm] = useState(false)
  const [pendingSnapOverwrite, setPendingSnapOverwrite] = useState<{
    path: string
    confirmIncludeCredentials: boolean
  } | null>(null)

  // —— 加密快照导入与逐条冲突裁决 ——
  const [snapImportPath, setSnapImportPath] = useState('')
  const [snapImportPass, setSnapImportPass] = useState('')
  const [snapDecisions, setSnapDecisions] = useState<Record<string, ConflictResolution>>({})
  const [snapApplyResult, setSnapApplyResult] = useState<SnapshotApplyResultDto | null>(
    null,
  )
  const [rollbackSuffix, setRollbackSuffix] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)

  const clearAllLocalDrafts = useCallback((): void => {
    setRecoveryAck(false)
    setRecoveryCopied(false)
    setCreatePass('')
    setCreateConfirm('')
    setJoinManifestPath('')
    setJoinManifestB64('')
    setJoinSecret('')
    setRotateOpen(false)
    setRotateCurrentSecret('')
    setRotateNewPass('')
    setRotateNewConfirm('')
    setPendingManifestOverwritePath(null)
    setLeaveDialogOpen(false)
    setResetDialogOpen(false)
    setSnapExportPass('')
    setSnapExportConfirm('')
    setPendingCredExportConfirm(false)
    setPendingSnapOverwrite(null)
    setSnapImportPath('')
    setSnapImportPass('')
    setSnapDecisions({})
    setSnapApplyResult(null)
    setRollbackSuffix(null)
    setLocalError(null)
  }, [])

  // 锁屏立即清零全部口令/恢复码/预览草稿（订阅外部 store 与事件，避免 effect 内同步 setState）
  useEffect(() => {
    let prevLocked = useAppLockStore.getState().status?.locked === true
    const unsub = useAppLockStore.subscribe((state) => {
      const nextLocked = state.status?.locked === true
      if (nextLocked && !prevLocked) {
        clearAllLocalDrafts()
      }
      prevLocked = nextLocked
    })
    const onLockClose = (): void => {
      clearAllLocalDrafts()
    }
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
    return () => {
      unsub()
      window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
    }
  }, [clearAllLocalDrafts])

  const setStoreErrorSafe = (err: SyncIpcError | null): void => {
    useSyncStore.getState().setError(err)
  }

  const refreshSyncState = useCallback(async (): Promise<void> => {
    if (!isMainWindowSyncAllowed()) return
    const startEpoch = useSyncStore.getState().lockEpoch
    try {
      const nextStatus = await syncStatus()
      if (!isGuardValid(startEpoch) || !isSyncStatusDto(nextStatus)) return
      useSyncStore.getState().setStatus(nextStatus)
      if (nextStatus.initialized && nextStatus.loadState === 'ok') {
        try {
          const list = await syncConflictsList()
          if (!isGuardValid(startEpoch) || !Array.isArray(list)) return
          useSyncStore.getState().setConflicts(list)
        } catch (conflictErr) {
          if (!isGuardValid(startEpoch)) return
          if (!isAppLockedError(conflictErr)) {
            useSyncStore.getState().setConflicts([])
          }
        }
      } else {
        useSyncStore.getState().setConflicts([])
      }
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        useSyncStore.getState().setError(parseSyncIpcError(error))
      }
    }
  }, [])

  useEffect(() => {
    let active = true
    void Promise.resolve().then(() => {
      if (!active) return
      void refreshSyncState()
    })
    return () => {
      active = false
    }
  }, [refreshSyncState])

  // —— 1. 创建同步空间 ——
  const handleCreateSpace = async (): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    setLocalError(null)
    setStoreErrorSafe(null)
    useSyncStore.getState().setNotice(null)

    if (!isValidSyncPassphrase(createPass)) {
      setLocalError(t('syncBackup.errPassphraseTooShort'))
      return
    }
    if (createPass !== createConfirm) {
      setLocalError(t('syncBackup.errPassphraseMismatch'))
      return
    }

    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const res = await syncCreateSpace({
        passphrase: createPass,
        passphraseConfirm: createConfirm,
        deviceDisplayName: createDeviceName.trim() || null,
      })
      if (!isGuardValid(startEpoch)) return
      setCreatePass('')
      setCreateConfirm('')
      setRecoveryAck(false)
      setRecoveryCopied(false)
      useSyncStore.getState().setStatus(res.status)
      useSyncStore.getState().setPendingRecoveryCode(res.recoveryCode, 'create')
      useSyncStore.getState().setConflicts([])
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  // —— 2. 加入同步空间 ——
  const handlePickJoinManifest = async (): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    const startEpoch = useSyncStore.getState().lockEpoch
    try {
      const picked = await syncPickManifestPath('import')
      if (!isGuardValid(startEpoch)) return
      if (picked !== null) setJoinManifestPath(picked)
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    }
  }

  const handleJoinSpace = async (): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    setLocalError(null)
    setStoreErrorSafe(null)
    useSyncStore.getState().setNotice(null)

    const hasFile = joinSource === 'file' && joinManifestPath.trim().length > 0
    const hasPaste = joinSource === 'paste' && joinManifestB64.trim().length > 0
    if (!hasFile && !hasPaste) {
      setLocalError(t('syncBackup.joinManifestRequired'))
      return
    }
    if (joinSecret.trim().length === 0) {
      setLocalError(t('syncBackup.joinSecretRequired'))
      return
    }

    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const nextStatus = await syncJoinSpace({
        manifestPath: joinSource === 'file' ? joinManifestPath.trim() : null,
        manifestB64: joinSource === 'paste' ? joinManifestB64.trim() : null,
        authMode: joinAuthMode,
        secret: joinSecret,
        deviceDisplayName: joinDeviceName.trim() || null,
      })
      if (!isGuardValid(startEpoch)) return
      setJoinSecret('')
      setJoinManifestB64('')
      setJoinManifestPath('')
      useSyncStore.getState().setStatus(nextStatus)
      useSyncStore.getState().setNotice(t('syncBackup.joinSuccess'))
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  // —— 3. 一次性恢复码动作 ——
  const handleCopyRecoveryCode = async (): Promise<void> => {
    if (pendingRecoveryCode === null) return
    const startEpoch = useSyncStore.getState().lockEpoch
    const ok = await writeClipboardText(pendingRecoveryCode, { sensitive: true })
    if (ok && isGuardValid(startEpoch)) {
      setRecoveryCopied(true)
    }
  }

  const handleFinishRecoveryCode = (): void => {
    if (!recoveryAck) return
    useSyncStore.getState().clearPendingRecoveryCode()
    setRecoveryAck(false)
    setRecoveryCopied(false)
  }

  // —— 4. 已初始化空间动作 ——
  const handleToggleCredentialSync = async (enabled: boolean): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    setStoreErrorSafe(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const nextStatus = await syncSetCredentialSync(enabled)
      if (!isGuardValid(startEpoch)) return
      useSyncStore.getState().setStatus(nextStatus)
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  const runExportManifest = async (path: string, overwrite: boolean): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    setStoreErrorSafe(null)
    useSyncStore.getState().setNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const res = await syncExportManifest(path, overwrite)
      if (!isGuardValid(startEpoch)) return
      setPendingManifestOverwritePath(null)
      useSyncStore
        .getState()
        .setNotice(t('syncBackup.exportManifestSuccess', { bytes: res.bytesWritten }))
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        const parsed = parseSyncIpcError(error)
        if (parsed.code === 'already_exists' && !overwrite) {
          setPendingManifestOverwritePath(path)
        }
        setStoreErrorSafe(parsed)
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  const handleExportManifestClick = async (): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    const startEpoch = useSyncStore.getState().lockEpoch
    try {
      const picked = await syncPickManifestPath('export', 'tktermial-space.tkman')
      if (!isGuardValid(startEpoch) || picked === null) return
      await runExportManifest(picked, false)
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    }
  }

  const handleRotateSubmit = async (): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    setLocalError(null)
    setStoreErrorSafe(null)
    useSyncStore.getState().setNotice(null)

    if (rotateCurrentSecret.trim().length === 0) {
      setLocalError(t('syncBackup.currentSecretRequired'))
      return
    }
    if (!isValidSyncPassphrase(rotateNewPass)) {
      setLocalError(t('syncBackup.errPassphraseTooShort'))
      return
    }
    if (rotateNewPass !== rotateNewConfirm) {
      setLocalError(t('syncBackup.errPassphraseMismatch'))
      return
    }

    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const res = await syncRotatePassphraseOrKey({
        mode: rotateMode,
        authMode: rotateAuthMode,
        currentSecret: rotateCurrentSecret,
        newPassphrase: rotateNewPass,
        newPassphraseConfirm: rotateNewConfirm,
      })
      if (!isGuardValid(startEpoch)) return
      setRotateCurrentSecret('')
      setRotateNewPass('')
      setRotateNewConfirm('')
      setRotateOpen(false)
      useSyncStore.getState().setStatus(res.status)
      if (typeof res.newRecoveryCode === 'string' && res.newRecoveryCode.length > 0) {
        setRecoveryAck(false)
        setRecoveryCopied(false)
        useSyncStore.getState().setPendingRecoveryCode(res.newRecoveryCode, 'rotate')
      } else {
        useSyncStore.getState().setNotice(t('syncBackup.changePassphraseSuccess'))
      }
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  const handleConfirmLeave = async (confirmation: string): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    setLeaveDialogOpen(false)
    setStoreErrorSafe(null)
    useSyncStore.getState().setNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const res = await syncLeaveLocalSpace(confirmation)
      if (!isGuardValid(startEpoch)) return
      useSyncStore.getState().setConflicts([])
      useSyncStore.getState().setPreview(null)
      useSyncStore.getState().clearPendingRecoveryCode()
      useSyncStore
        .getState()
        .setNotice(t('syncBackup.leaveSuccess', { file: res.backupFile }))
      await refreshSyncState()
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  const handleConfirmResetCorrupt = async (confirmation: string): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    setResetDialogOpen(false)
    setStoreErrorSafe(null)
    useSyncStore.getState().setNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const res = await syncResetCorruptIndex(confirmation)
      if (!isGuardValid(startEpoch)) return
      useSyncStore.getState().setConflicts([])
      useSyncStore.getState().setPreview(null)
      useSyncStore
        .getState()
        .setNotice(t('syncBackup.resetSuccess', { file: res.backupFile }))
      await refreshSyncState()
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  const handleRevealDataDir = async (): Promise<void> => {
    if (!isMainWindowSyncAllowed()) return
    const startEpoch = useSyncStore.getState().lockEpoch
    try {
      await dataStoreRevealTarget('data_dir')
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setLocalError(t(dataStoreErrorMessageKey(parseDataStoreErrorCode(error))))
      }
    }
  }

  // —— 5. 快照导出 ——
  const selectedScopes = (): SnapshotScope[] => {
    const out: SnapshotScope[] = []
    if (snapScopeConfig) out.push('config')
    if (snapScopeCreds) out.push('credentials')
    if (snapScopeHistory) out.push('history')
    return out
  }

  const handlePickSnapshotExport = async (): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    const startEpoch = useSyncStore.getState().lockEpoch
    try {
      const picked = await syncPickSnapshotExportPath('tktermial-backup.tksnap')
      if (!isGuardValid(startEpoch)) return
      if (picked !== null) setSnapExportPath(picked)
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    }
  }

  const executeSnapshotExport = async (
    overwrite: boolean,
    confirmIncludeCredentials: boolean,
    targetPathOverride?: string,
  ): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    const targetPath = (targetPathOverride ?? snapExportPath).trim()
    setStoreErrorSafe(null)
    useSyncStore.getState().setNotice(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const res = await syncSnapshotExport({
        path: targetPath,
        overwrite,
        passphrase: snapExportPass,
        passphraseConfirm: snapExportConfirm,
        scopes: selectedScopes(),
        includeCommandHistory: snapScopeHistory && snapIncludeCmdHistory,
        confirmIncludeCredentials,
      })
      if (!isGuardValid(startEpoch)) return
      setSnapExportPass('')
      setSnapExportConfirm('')
      setPendingSnapOverwrite(null)
      useSyncStore
        .getState()
        .setNotice(t('syncBackup.snapshotExportSuccess', { bytes: res.bytesWritten }))
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        const parsed = parseSyncIpcError(error)
        if (parsed.code === 'already_exists' && !overwrite) {
          setPendingSnapOverwrite({ path: targetPath, confirmIncludeCredentials })
        }
        setStoreErrorSafe(parsed)
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  const handleSnapshotExportClick = (): void => {
    if (busy || !isMainWindowSyncAllowed()) return
    setLocalError(null)
    setStoreErrorSafe(null)
    useSyncStore.getState().setNotice(null)
    if (selectedScopes().length === 0) {
      setLocalError(t('syncBackup.snapshotScopeRequired'))
      return
    }
    if (snapExportPath.trim().length === 0) {
      setLocalError(t('syncBackup.snapshotPathRequired'))
      return
    }
    if (!isValidSyncPassphrase(snapExportPass)) {
      setLocalError(t('syncBackup.errPassphraseTooShort'))
      return
    }
    if (snapExportPass !== snapExportConfirm) {
      setLocalError(t('syncBackup.errPassphraseMismatch'))
      return
    }
    if (snapScopeCreds) {
      setPendingCredExportConfirm(true)
      return
    }
    void executeSnapshotExport(false, false)
  }

  // —— 6. 快照导入与逐条裁决 ——
  const handlePickSnapshotImport = async (): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    const startEpoch = useSyncStore.getState().lockEpoch
    try {
      const picked = await syncPickSnapshotImportPath()
      if (!isGuardValid(startEpoch)) return
      if (picked !== null) {
        setSnapImportPath(picked)
        setRollbackSuffix(null)
        setSnapApplyResult(null)
      }
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    }
  }

  const handleSnapshotPreview = async (): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    setLocalError(null)
    setStoreErrorSafe(null)
    setSnapApplyResult(null)
    setRollbackSuffix(null)
    if (snapImportPath.trim().length === 0) {
      setLocalError(t('syncBackup.snapshotPathRequired'))
      return
    }
    if (!isValidSyncPassphrase(snapImportPass)) {
      setLocalError(t('syncBackup.errPassphraseTooShort'))
      return
    }
    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const nextPreview = await syncSnapshotPreview(
        snapImportPath.trim(),
        snapImportPass,
      )
      if (!isGuardValid(startEpoch)) return
      setSnapImportPass('')
      setSnapDecisions({})
      useSyncStore.getState().setPreview(nextPreview)
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  const handleSnapshotApply = async (): Promise<void> => {
    if (busy || preview === null || !isMainWindowSyncAllowed()) return
    const decisions: SnapshotDecisionDto[] = []
    for (const conflict of preview.conflicts) {
      const chosen = snapDecisions[conflict.record_id]
      if (chosen === undefined) {
        setLocalError(t('syncBackup.snapshotDecisionsIncomplete'))
        return
      }
      decisions.push({
        record_id: conflict.record_id,
        resolution: chosen,
      })
    }
    setLocalError(null)
    setStoreErrorSafe(null)
    setRollbackSuffix(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const res = await syncSnapshotApply(preview.preview_token, decisions)
      if (!isGuardValid(startEpoch)) return
      useSyncStore.getState().setPreview(null)
      setSnapDecisions({})
      setSnapApplyResult(res)
      if (status?.initialized && status.loadState === 'ok') {
        await refreshSyncState()
      }
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        const parsed = parseSyncIpcError(error)
        if (parsed.code === 'rollback_incomplete') {
          setRollbackSuffix(parsed.backupSuffix ?? '—')
        }
        setStoreErrorSafe(parsed)
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  // —— 7. 持久化冲突中心单条裁决 ——
  const handleResolveConflict = async (
    recordId: string,
    resolution: ConflictResolution,
  ): Promise<void> => {
    if (busy || !isMainWindowSyncAllowed()) return
    setStoreErrorSafe(null)
    const startEpoch = useSyncStore.getState().lockEpoch
    useSyncStore.getState().setBusy(true)
    try {
      const nextStatus = await syncConflictResolve(recordId, resolution)
      if (!isGuardValid(startEpoch)) return
      useSyncStore.getState().setStatus(nextStatus)
      const list = await syncConflictsList()
      if (!isGuardValid(startEpoch)) return
      useSyncStore.getState().setConflicts(list)
    } catch (error) {
      if (!isGuardValid(startEpoch)) return
      if (!isAppLockedError(error)) {
        setStoreErrorSafe(parseSyncIpcError(error))
      }
    } finally {
      if (isGuardValid(startEpoch)) {
        useSyncStore.getState().setBusy(false)
      }
    }
  }

  const allPreviewConflictsDecided =
    preview !== null &&
    preview.conflicts.every((c) => snapDecisions[c.record_id] !== undefined)

  return (
    <section
      className="settings-section"
      data-testid="settings-section-syncBackup"
      aria-labelledby={titleId}
    >
      <div className="settings-section-head">
        <h3 className="settings-section-title" id={titleId}>
          {t('syncBackup.sectionTitle')}
        </h3>
        <span className="settings-section-effect">{t('syncBackup.sectionEffect')}</span>
      </div>

      {/* 全局错误与提示 */}
      {localError !== null && (
        <p
          className="settings-field-error"
          role="alert"
          data-testid="sync-local-error"
        >
          {localError}
        </p>
      )}
      {storeError !== null && (
        <p
          className="settings-field-error"
          role="alert"
          data-testid="sync-store-error"
        >
          {t(syncErrorMessageKey(storeError.code))}
          {storeError.backupSuffix !== undefined
            ? `（${storeError.backupSuffix}）`
            : ''}
        </p>
      )}
      {notice !== null && (
        <p className="settings-status-line" data-testid="sync-notice">
          {notice}
        </p>
      )}

      {/* 一次性恢复码高对比展示门禁 */}
      {pendingRecoveryCode !== null && (
        <div
          className="sync-recovery-panel"
          role="region"
          aria-label={t('syncBackup.recoveryTitle')}
          data-testid="sync-recovery-panel"
        >
          <div className="sync-recovery-head">
            <KeyRound size={16} strokeWidth={1.5} />
            <strong>
              {pendingRecoverySource === 'rotate'
                ? t('syncBackup.recoveryTitleRotate')
                : t('syncBackup.recoveryTitle')}
            </strong>
          </div>
          <p className="sync-warning-text">{t('syncBackup.recoveryHonestWarning')}</p>
          <code className="sync-recovery-code" data-testid="sync-recovery-code">
            {pendingRecoveryCode}
          </code>
          <div className="sync-action-row">
            <button
              type="button"
              className="btn"
              data-testid="sync-recovery-copy"
              onClick={() => {
                void handleCopyRecoveryCode()
              }}
            >
              <Copy size={14} strokeWidth={1.5} />
              <span>
                {recoveryCopied
                  ? t('syncBackup.recoveryCopied')
                  : t('syncBackup.recoveryCopy')}
              </span>
            </button>
          </div>
          <label className="checkbox-item sync-check-row">
            <input
              type="checkbox"
              checked={recoveryAck}
              data-testid="sync-recovery-ack"
              onChange={(e) => setRecoveryAck(e.target.checked)}
            />
            <span>{t('syncBackup.recoveryAckLabel')}</span>
          </label>
          <div className="sync-action-row">
            <button
              type="button"
              className="btn btn-primary"
              data-testid="sync-recovery-done"
              disabled={!recoveryAck}
              onClick={handleFinishRecoveryCode}
            >
              {t('syncBackup.recoveryDoneButton')}
            </button>
          </div>
        </div>
      )}

      {/* —— A. 同步空间状态 —— */}
      <div className="sync-card" data-testid="sync-space-card">
        <div className="sync-card-head">
          <span className="settings-row-label">{t('syncBackup.spaceTitle')}</span>
          <button
            type="button"
            className="btn"
            data-testid="sync-refresh-btn"
            disabled={busy}
            onClick={() => {
              void refreshSyncState()
            }}
          >
            <RefreshCw size={14} strokeWidth={1.5} />
            <span>{t('syncBackup.refresh')}</span>
          </button>
        </div>

        {/* 1) 不支持版本：只读保护，禁用重置 */}
        {status?.loadState === 'unsupported_version' && (
          <div className="sync-banner" data-testid="sync-unsupported-banner">
            <ShieldAlert size={16} strokeWidth={1.5} />
            <p className="sync-banner-text">
              {t('syncBackup.unsupportedVersionBanner', {
                version: status.unsupportedVersion ?? '—',
              })}
            </p>
            <button
              type="button"
              className="btn"
              data-testid="sync-reveal-data-dir"
              onClick={() => {
                void handleRevealDataDir()
              }}
            >
              <FolderOpen size={14} strokeWidth={1.5} />
              <span>{t('syncBackup.openDataDir')}</span>
            </button>
          </div>
        )}

        {/* 2) 损坏或其他异常态 */}
        {status !== null &&
          status.loadState !== 'ok' &&
          status.loadState !== 'missing' &&
          status.loadState !== 'unsupported_version' && (
            <div className="sync-banner" data-testid="sync-corrupt-banner">
              <p className="sync-banner-text">
                {status.loadState === 'corrupt'
                  ? t('syncBackup.corruptBanner')
                  : t('syncBackup.abnormalBanner', { state: status.loadState })}
              </p>
              <div className="sync-action-row">
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    void handleRevealDataDir()
                  }}
                >
                  <FolderOpen size={14} strokeWidth={1.5} />
                  <span>{t('syncBackup.openDataDir')}</span>
                </button>
                {status.loadState === 'corrupt' && (
                  <button
                    type="button"
                    className="btn sync-danger-btn"
                    data-testid="sync-reset-corrupt-btn"
                    disabled={busy}
                    onClick={() => setResetDialogOpen(true)}
                  >
                    {t('syncBackup.resetCorruptAction')}
                  </button>
                )}
              </div>
            </div>
          )}

        {/* 3) 未初始化：创建 / 加入同步空间 */}
        {(status === null || status.loadState === 'missing') && (
          <div className="sync-stack" data-testid="sync-init-panel">
            <div className="sync-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={initTab === 'create'}
                className={`btn ${initTab === 'create' ? 'btn-primary' : ''}`}
                data-testid="sync-tab-create"
                onClick={() => {
                  setInitTab('create')
                  setLocalError(null)
                }}
              >
                {t('syncBackup.tabCreate')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={initTab === 'join'}
                className={`btn ${initTab === 'join' ? 'btn-primary' : ''}`}
                data-testid="sync-tab-join"
                onClick={() => {
                  setInitTab('join')
                  setLocalError(null)
                }}
              >
                {t('syncBackup.tabJoin')}
              </button>
            </div>

            {initTab === 'create' ? (
              <div className="sync-form" data-testid="sync-create-form">
                <p className="settings-description">{t('syncBackup.createHint')}</p>
                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-create-device`}>
                    {t('syncBackup.deviceNameLabel')}
                  </label>
                  <input
                    id={`${idSeed}-create-device`}
                    className="input"
                    type="text"
                    value={createDeviceName}
                    placeholder={t('syncBackup.deviceNamePlaceholder')}
                    data-testid="sync-create-device"
                    onChange={(e) => setCreateDeviceName(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-create-pass`}>
                    {t('syncBackup.passphraseLabel', { min: MIN_SYNC_PASSPHRASE_CHARS })}
                  </label>
                  <input
                    id={`${idSeed}-create-pass`}
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={createPass}
                    data-testid="sync-create-pass"
                    onChange={(e) => setCreatePass(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-create-confirm`}>
                    {t('syncBackup.passphraseConfirmLabel')}
                  </label>
                  <input
                    id={`${idSeed}-create-confirm`}
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={createConfirm}
                    data-testid="sync-create-confirm"
                    onChange={(e) => setCreateConfirm(e.target.value)}
                  />
                </div>
                <div className="sync-action-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="sync-create-submit"
                    disabled={busy}
                    onClick={() => {
                      void handleCreateSpace()
                    }}
                  >
                    {t('syncBackup.createButton')}
                  </button>
                </div>
              </div>
            ) : (
              <div className="sync-form" data-testid="sync-join-form">
                <p className="settings-description">{t('syncBackup.joinHint')}</p>
                <div className="sync-action-row">
                  <label className="sync-radio-row">
                    <input
                      type="radio"
                      name={`${idSeed}-join-src`}
                      checked={joinSource === 'file'}
                      data-testid="sync-join-source-file"
                      onChange={() => setJoinSource('file')}
                    />
                    <span>{t('syncBackup.joinSourceFile')}</span>
                  </label>
                  <label className="sync-radio-row">
                    <input
                      type="radio"
                      name={`${idSeed}-join-src`}
                      checked={joinSource === 'paste'}
                      data-testid="sync-join-source-paste"
                      onChange={() => setJoinSource('paste')}
                    />
                    <span>{t('syncBackup.joinSourcePaste')}</span>
                  </label>
                </div>

                {joinSource === 'file' ? (
                  <div className="sync-path-row">
                    <input
                      className="input sync-path-input"
                      type="text"
                      readOnly
                      value={joinManifestPath}
                      placeholder={t('syncBackup.joinManifestPlaceholder')}
                      data-testid="sync-join-manifest-path"
                    />
                    <button
                      type="button"
                      className="btn"
                      data-testid="sync-join-pick-btn"
                      disabled={busy}
                      onClick={() => {
                        void handlePickJoinManifest()
                      }}
                    >
                      {t('syncBackup.chooseManifest')}
                    </button>
                  </div>
                ) : (
                  <div className="field">
                    <label className="field-label" htmlFor={`${idSeed}-join-b64`}>
                      {t('syncBackup.joinPasteLabel')}
                    </label>
                    <textarea
                      id={`${idSeed}-join-b64`}
                      className="input sync-textarea"
                      rows={3}
                      value={joinManifestB64}
                      data-testid="sync-join-manifest-b64"
                      onChange={(e) => setJoinManifestB64(e.target.value)}
                    />
                  </div>
                )}

                <div className="sync-action-row">
                  <label className="sync-radio-row">
                    <input
                      type="radio"
                      name={`${idSeed}-join-auth`}
                      checked={joinAuthMode === 'passphrase'}
                      data-testid="sync-join-auth-passphrase"
                      onChange={() => setJoinAuthMode('passphrase')}
                    />
                    <span>{t('syncBackup.authPassphrase')}</span>
                  </label>
                  <label className="sync-radio-row">
                    <input
                      type="radio"
                      name={`${idSeed}-join-auth`}
                      checked={joinAuthMode === 'recovery_code'}
                      data-testid="sync-join-auth-recovery"
                      onChange={() => setJoinAuthMode('recovery_code')}
                    />
                    <span>{t('syncBackup.authRecoveryCode')}</span>
                  </label>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-join-secret`}>
                    {joinAuthMode === 'passphrase'
                      ? t('syncBackup.joinPassphraseLabel')
                      : t('syncBackup.joinRecoveryLabel')}
                  </label>
                  <input
                    id={`${idSeed}-join-secret`}
                    className="input"
                    type="password"
                    autoComplete="off"
                    value={joinSecret}
                    data-testid="sync-join-secret"
                    onChange={(e) => setJoinSecret(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-join-device`}>
                    {t('syncBackup.deviceNameLabel')}
                  </label>
                  <input
                    id={`${idSeed}-join-device`}
                    className="input"
                    type="text"
                    value={joinDeviceName}
                    placeholder={t('syncBackup.deviceNamePlaceholder')}
                    data-testid="sync-join-device"
                    onChange={(e) => setJoinDeviceName(e.target.value)}
                  />
                </div>
                <div className="sync-action-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="sync-join-submit"
                    disabled={busy}
                    onClick={() => {
                      void handleJoinSpace()
                    }}
                  >
                    {t('syncBackup.joinButton')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 4) 已初始化空间 */}
        {status?.initialized === true && status.loadState === 'ok' && (
          <div className="sync-stack" data-testid="sync-initialized-panel">
            <dl className="sync-meta-grid">
              <div>
                <dt>{t('syncBackup.metaSpaceId')}</dt>
                <dd className="sync-mono" data-testid="sync-meta-space-id">
                  {status.spaceId ?? '—'}
                </dd>
              </div>
              <div>
                <dt>{t('syncBackup.metaDeviceId')}</dt>
                <dd className="sync-mono" data-testid="sync-meta-device-id">
                  {status.deviceId ?? '—'}
                </dd>
              </div>
              <div>
                <dt>{t('syncBackup.metaKeyEpoch')}</dt>
                <dd className="sync-mono" data-testid="sync-meta-key-epoch">
                  {status.keyEpoch ?? '—'}
                  {status.previousEpochCount > 0
                    ? ` (${t('syncBackup.metaPrevEpochs', { count: status.previousEpochCount })})`
                    : ''}
                </dd>
              </div>
              <div>
                <dt>{t('syncBackup.metaPendingAndConflicts')}</dt>
                <dd className="sync-mono" data-testid="sync-meta-counts">
                  {t('syncBackup.metaCountsValue', {
                    pending: status.pendingPushCount,
                    conflicts: status.conflictCount,
                  })}
                </dd>
              </div>
            </dl>

            <div className="settings-row">
              <div className="settings-row-text">
                <label className="settings-row-label" htmlFor={`${idSeed}-cred-sync`}>
                  {t('syncBackup.credentialSyncToggle')}
                </label>
              </div>
              <label className="settings-switch">
                <input
                  id={`${idSeed}-cred-sync`}
                  type="checkbox"
                  role="switch"
                  className="settings-switch-input"
                  checked={status.credentialSyncEnabled}
                  disabled={busy}
                  data-testid="sync-credential-sync-toggle"
                  onChange={(e) => {
                    void handleToggleCredentialSync(e.target.checked)
                  }}
                />
                <span className="settings-switch-track" aria-hidden="true" />
              </label>
            </div>

            <div className="sync-action-row">
              <button
                type="button"
                className="btn"
                data-testid="sync-export-manifest-btn"
                disabled={busy}
                onClick={() => {
                  void handleExportManifestClick()
                }}
              >
                {t('syncBackup.exportManifestButton')}
              </button>
              <button
                type="button"
                className="btn"
                data-testid="sync-toggle-rotate-btn"
                disabled={busy}
                onClick={() => {
                  setRotateOpen((v) => !v)
                  setLocalError(null)
                }}
              >
                {t('syncBackup.rotateToggleButton')}
              </button>
              <button
                type="button"
                className="btn sync-danger-btn"
                data-testid="sync-leave-btn"
                disabled={busy}
                onClick={() => setLeaveDialogOpen(true)}
              >
                {t('syncBackup.leaveButton')}
              </button>
            </div>

            {rotateOpen && (
              <div className="sync-subpanel" data-testid="sync-rotate-form">
                <div className="sync-action-row">
                  <label className="sync-radio-row">
                    <input
                      type="radio"
                      name={`${idSeed}-rot-mode`}
                      checked={rotateMode === 'changePassphrase'}
                      data-testid="sync-rotate-mode-pass"
                      onChange={() => setRotateMode('changePassphrase')}
                    />
                    <span>{t('syncBackup.modeChangePassphrase')}</span>
                  </label>
                  <label className="sync-radio-row">
                    <input
                      type="radio"
                      name={`${idSeed}-rot-mode`}
                      checked={rotateMode === 'rotateRootKey'}
                      data-testid="sync-rotate-mode-key"
                      onChange={() => setRotateMode('rotateRootKey')}
                    />
                    <span>{t('syncBackup.modeRotateRootKey')}</span>
                  </label>
                </div>
                <p className="settings-description">
                  {rotateMode === 'changePassphrase'
                    ? t('syncBackup.changePassphraseHint')
                    : t('syncBackup.rotateRootKeyHint')}
                </p>
                <div className="sync-action-row">
                  <label className="sync-radio-row">
                    <input
                      type="radio"
                      name={`${idSeed}-rot-auth`}
                      checked={rotateAuthMode === 'passphrase'}
                      onChange={() => setRotateAuthMode('passphrase')}
                    />
                    <span>{t('syncBackup.authPassphrase')}</span>
                  </label>
                  <label className="sync-radio-row">
                    <input
                      type="radio"
                      name={`${idSeed}-rot-auth`}
                      checked={rotateAuthMode === 'recovery_code'}
                      onChange={() => setRotateAuthMode('recovery_code')}
                    />
                    <span>{t('syncBackup.authRecoveryCode')}</span>
                  </label>
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-rot-cur`}>
                    {rotateAuthMode === 'passphrase'
                      ? t('syncBackup.currentPassphraseLabel')
                      : t('syncBackup.currentRecoveryLabel')}
                  </label>
                  <input
                    id={`${idSeed}-rot-cur`}
                    className="input"
                    type="password"
                    autoComplete="off"
                    value={rotateCurrentSecret}
                    data-testid="sync-rotate-current"
                    onChange={(e) => setRotateCurrentSecret(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-rot-new`}>
                    {t('syncBackup.newPassphraseLabel', { min: MIN_SYNC_PASSPHRASE_CHARS })}
                  </label>
                  <input
                    id={`${idSeed}-rot-new`}
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={rotateNewPass}
                    data-testid="sync-rotate-new"
                    onChange={(e) => setRotateNewPass(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idSeed}-rot-confirm`}>
                    {t('syncBackup.passphraseConfirmLabel')}
                  </label>
                  <input
                    id={`${idSeed}-rot-confirm`}
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={rotateNewConfirm}
                    data-testid="sync-rotate-confirm"
                    onChange={(e) => setRotateNewConfirm(e.target.value)}
                  />
                </div>
                <div className="sync-action-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="sync-rotate-submit"
                    disabled={busy}
                    onClick={() => {
                      void handleRotateSubmit()
                    }}
                  >
                    {rotateMode === 'changePassphrase'
                      ? t('syncBackup.changePassphraseSubmit')
                      : t('syncBackup.rotateRootKeySubmit')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* —— B. 加密快照（.tksnap） —— */}
      <div className="sync-card" data-testid="sync-snapshot-card">
        <span className="settings-row-label">{t('syncBackup.snapshotTitle')}</span>
        <p className="settings-description">{t('syncBackup.snapshotExclusionsNotice')}</p>

        {/* 导出 */}
        <div className="sync-subpanel" data-testid="sync-snapshot-export-panel">
          <strong className="sync-subhead">{t('syncBackup.snapshotExportTitle')}</strong>
          <div className="sync-check-group">
            <label className="checkbox-item sync-check-row">
              <input
                type="checkbox"
                checked={snapScopeConfig}
                data-testid="sync-snap-scope-config"
                onChange={(e) => setSnapScopeConfig(e.target.checked)}
              />
              <span>{t('syncBackup.scopeConfig')}</span>
            </label>
            <label className="checkbox-item sync-check-row">
              <input
                type="checkbox"
                checked={snapScopeCreds}
                data-testid="sync-snap-scope-credentials"
                onChange={(e) => setSnapScopeCreds(e.target.checked)}
              />
              <span>{t('syncBackup.scopeCredentials')}</span>
            </label>
            <label className="checkbox-item sync-check-row">
              <input
                type="checkbox"
                checked={snapScopeHistory}
                data-testid="sync-snap-scope-history"
                onChange={(e) => {
                  setSnapScopeHistory(e.target.checked)
                  if (!e.target.checked) setSnapIncludeCmdHistory(false)
                }}
              />
              <span>{t('syncBackup.scopeHistory')}</span>
            </label>
            {snapScopeHistory && (
              <label className="checkbox-item sync-check-row">
                <input
                  type="checkbox"
                  checked={snapIncludeCmdHistory}
                  data-testid="sync-snap-include-cmd"
                  onChange={(e) => setSnapIncludeCmdHistory(e.target.checked)}
                />
                <span>{t('syncBackup.includeCommandHistory')}</span>
              </label>
            )}
          </div>
          {snapScopeCreds && (
            <p className="sync-warning-text" data-testid="sync-snap-creds-hint">
              <Lock size={12} strokeWidth={1.5} /> {t('syncBackup.scopeCredentialsHint')}
            </p>
          )}
          <div className="sync-path-row">
            <input
              className="input sync-path-input"
              type="text"
              readOnly
              value={snapExportPath}
              placeholder={t('syncBackup.snapshotExportPathPlaceholder')}
              data-testid="sync-snap-export-path"
            />
            <button
              type="button"
              className="btn"
              data-testid="sync-snap-export-pick"
              disabled={busy}
              onClick={() => {
                void handlePickSnapshotExport()
              }}
            >
              {t('syncBackup.chooseSavePath')}
            </button>
          </div>
          <div className="sync-inline-fields">
            <div className="field">
              <label className="field-label" htmlFor={`${idSeed}-snap-exp-pass`}>
                {t('syncBackup.snapshotPassphraseLabel', { min: MIN_SYNC_PASSPHRASE_CHARS })}
              </label>
              <input
                id={`${idSeed}-snap-exp-pass`}
                className="input"
                type="password"
                autoComplete="new-password"
                value={snapExportPass}
                data-testid="sync-snap-export-pass"
                onChange={(e) => setSnapExportPass(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`${idSeed}-snap-exp-confirm`}>
                {t('syncBackup.passphraseConfirmLabel')}
              </label>
              <input
                id={`${idSeed}-snap-exp-confirm`}
                className="input"
                type="password"
                autoComplete="new-password"
                value={snapExportConfirm}
                data-testid="sync-snap-export-confirm"
                onChange={(e) => setSnapExportConfirm(e.target.value)}
              />
            </div>
          </div>
          <div className="sync-action-row">
            <button
              type="button"
              className="btn btn-primary"
              data-testid="sync-snap-export-submit"
              disabled={busy}
              onClick={handleSnapshotExportClick}
            >
              {t('syncBackup.snapshotExportButton')}
            </button>
          </div>
        </div>

        {/* 导入 */}
        <div className="sync-subpanel" data-testid="sync-snapshot-import-panel">
          <strong className="sync-subhead">{t('syncBackup.snapshotImportTitle')}</strong>
          <p className="settings-description">{t('syncBackup.snapshotRollbackHonestNotice')}</p>
          <div className="sync-path-row">
            <input
              className="input sync-path-input"
              type="text"
              readOnly
              value={snapImportPath}
              placeholder={t('syncBackup.snapshotImportPathPlaceholder')}
              data-testid="sync-snap-import-path"
            />
            <button
              type="button"
              className="btn"
              data-testid="sync-snap-import-pick"
              disabled={busy}
              onClick={() => {
                void handlePickSnapshotImport()
              }}
            >
              {t('syncBackup.chooseImportFile')}
            </button>
          </div>
          <div className="field">
            <label className="field-label" htmlFor={`${idSeed}-snap-imp-pass`}>
              {t('syncBackup.snapshotDecryptPassLabel')}
            </label>
            <input
              id={`${idSeed}-snap-imp-pass`}
              className="input"
              type="password"
              autoComplete="off"
              value={snapImportPass}
              data-testid="sync-snap-import-pass"
              onChange={(e) => setSnapImportPass(e.target.value)}
            />
          </div>
          <div className="sync-action-row">
            <button
              type="button"
              className="btn"
              data-testid="sync-snap-preview-btn"
              disabled={busy}
              onClick={() => {
                void handleSnapshotPreview()
              }}
            >
              {t('syncBackup.snapshotPreviewButton')}
            </button>
          </div>

          {preview !== null && (
            <div className="sync-preview-box" data-testid="sync-snap-preview-box">
              <p className="settings-status-line" data-testid="sync-snap-preview-summary">
                {t('syncBackup.snapshotPreviewSummary', {
                  added: preview.added.length,
                  modified: preview.modified.length,
                  unchanged: preview.unchanged_count,
                  conflicts: preview.conflicts.length,
                  invalid: preview.invalid_records.length,
                })}
              </p>
              {preview.conflicts.length > 0 && (
                <ul className="sync-conflict-list" data-testid="sync-snap-conflicts">
                  {preview.conflicts.map((conflict) => {
                    const allowed = filterAllowedResolutions(
                      conflict.kind,
                      conflict.is_host_owned,
                      conflict.allowed_resolutions,
                    )
                    return (
                      <li
                        key={conflict.record_id}
                        className="sync-conflict-item"
                        data-testid={`sync-snap-conflict-${conflict.record_id}`}
                      >
                        <div className="sync-conflict-meta">
                          <span className="sync-mono">{conflict.record_id}</span>
                          <span className="sync-badge">
                            {t(recordKindLabelKey(conflict.kind))}
                          </span>
                          {conflict.is_host_owned && (
                            <span className="sync-badge is-warn">
                              {t('syncBackup.badgeHostOwned')}
                            </span>
                          )}
                          {conflict.has_totp && (
                            <span className="sync-badge">{t('syncBackup.badgeTotp')}</span>
                          )}
                        </div>
                        {conflict.remote_target_hint !== null && (
                          <p className="settings-description">
                            {t('syncBackup.remoteTargetHint', {
                              target: conflict.remote_target_hint,
                            })}
                          </p>
                        )}
                        <div className="sync-action-row" role="radiogroup">
                          {(['keep_local', 'keep_remote', 'keep_both'] as const).map(
                            (opt) => {
                              const optAllowed = allowed.includes(opt)
                              return (
                                <label key={opt} className="sync-radio-row">
                                  <input
                                    type="radio"
                                    name={`${idSeed}-snap-c-${conflict.record_id}`}
                                    disabled={!optAllowed || busy}
                                    checked={snapDecisions[conflict.record_id] === opt}
                                    data-testid={`sync-snap-decision-${conflict.record_id}-${opt}`}
                                    onChange={() => {
                                      setSnapDecisions((prev) => ({
                                        ...prev,
                                        [conflict.record_id]: opt,
                                      }))
                                    }}
                                  />
                                  <span>{t(resolutionLabelKey(opt))}</span>
                                </label>
                              )
                            },
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
              <div className="sync-action-row">
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    useSyncStore.getState().setPreview(null)
                    setSnapDecisions({})
                  }}
                >
                  {t('confirm.cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="sync-snap-apply-btn"
                  disabled={busy || !allPreviewConflictsDecided}
                  onClick={() => {
                    void handleSnapshotApply()
                  }}
                >
                  {t('syncBackup.snapshotApplyButton')}
                </button>
              </div>
            </div>
          )}

          {snapApplyResult !== null && (
            <div className="sync-result-box" data-testid="sync-snap-apply-result">
              <p className="settings-status-line">
                {t('syncBackup.snapshotApplySuccess', {
                  added: snapApplyResult.addedCount,
                  updated: snapApplyResult.updatedCount,
                  skipped: snapApplyResult.skippedCount,
                  invalid: snapApplyResult.invalidCount,
                })}
              </p>
              {snapApplyResult.backupSuffix !== null && (
                <div className="sync-action-row" data-testid="sync-apply-backup-row">
                  <span className="settings-description">
                    {t('syncBackup.snapshotApplyBackupCreated', {
                      suffix: snapApplyResult.backupSuffix,
                    })}
                  </span>
                  <button
                    type="button"
                    className="btn"
                    data-testid="sync-apply-open-dir"
                    onClick={() => {
                      void handleRevealDataDir()
                    }}
                  >
                    <FolderOpen size={14} strokeWidth={1.5} />
                    <span>{t('syncBackup.openDataDir')}</span>
                  </button>
                </div>
              )}
              {snapApplyResult.syncIndexUpdateFailed && (
                <p
                  className="sync-warning-text"
                  role="alert"
                  data-testid="sync-index-update-failed-warning"
                >
                  {t('syncBackup.syncIndexUpdateFailedWarning')}
                </p>
              )}
            </div>
          )}

          {rollbackSuffix !== null && (
            <div className="sync-banner" data-testid="sync-rollback-incomplete-banner">
              <p className="sync-banner-text">
                {t('syncBackup.rollbackIncompleteGuide', { suffix: rollbackSuffix })}
              </p>
              <button
                type="button"
                className="btn"
                data-testid="sync-rollback-open-dir"
                onClick={() => {
                  void handleRevealDataDir()
                }}
              >
                <FolderOpen size={14} strokeWidth={1.5} />
                <span>{t('syncBackup.openDataDir')}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* —— C. 持久化冲突中心（仅已初始化空间可见） —— */}
      {status?.initialized === true && status.loadState === 'ok' && (
        <div className="sync-card" data-testid="sync-conflicts-card">
          <span className="settings-row-label">
            {t('syncBackup.conflictCenterTitle', { count: conflicts.length })}
          </span>
          {conflicts.length === 0 ? (
            <p className="settings-description">{t('syncBackup.conflictCenterEmpty')}</p>
          ) : (
            <ul className="sync-conflict-list" data-testid="sync-conflicts-list">
              {conflicts.map((conflict) => {
                const isConnEvent = conflict.kind === 'connection_event'
                const allowed = filterAllowedResolutions(
                  conflict.kind,
                  conflict.isHostOwned,
                  conflict.allowedResolutions,
                )
                return (
                  <li
                    key={conflict.recordId}
                    className="sync-conflict-item"
                    data-testid={`sync-conflict-${conflict.recordId}`}
                  >
                    <div className="sync-conflict-meta">
                      <span className="sync-mono">{conflict.recordId}</span>
                      <span className="sync-badge">
                        {t(recordKindLabelKey(conflict.kind))}
                      </span>
                      {conflict.isHostOwned && (
                        <span className="sync-badge is-warn">
                          {t('syncBackup.badgeHostOwned')}
                        </span>
                      )}
                      {conflict.hasTotp && (
                        <span className="sync-badge">{t('syncBackup.badgeTotp')}</span>
                      )}
                    </div>
                    {conflict.remoteTargetHint !== null && (
                      <p className="settings-description">
                        {t('syncBackup.remoteTargetHint', {
                          target: conflict.remoteTargetHint,
                        })}
                      </p>
                    )}
                    {isConnEvent && (
                      <p className="sync-warning-text">
                        {t('syncBackup.connectionEventUnsupported')}
                      </p>
                    )}
                    <div className="sync-action-row">
                      {(['keep_local', 'keep_remote', 'keep_both'] as const).map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          className="btn"
                          disabled={isConnEvent || busy || !allowed.includes(opt)}
                          data-testid={`sync-resolve-${conflict.recordId}-${opt}`}
                          onClick={() => {
                            void handleResolveConflict(conflict.recordId, opt)
                          }}
                        >
                          {t(resolutionLabelKey(opt))}
                        </button>
                      ))}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      {/* 含凭证快照导出二次确认 */}
      <ConfirmDialog
        open={pendingCredExportConfirm}
        title={t('syncBackup.credExportConfirmTitle')}
        message={t('syncBackup.credExportConfirmMessage')}
        confirmLabel={t('syncBackup.credExportConfirmAction')}
        danger={false}
        onCancel={() => setPendingCredExportConfirm(false)}
        onConfirm={() => {
          setPendingCredExportConfirm(false)
          void executeSnapshotExport(false, true)
        }}
      />

      {/* 覆盖现有 .tkman 确认 */}
      <ConfirmDialog
        open={pendingManifestOverwritePath !== null}
        title={t('syncBackup.overwriteTitle')}
        message={t('syncBackup.overwriteManifestMessage')}
        confirmLabel={t('syncBackup.overwriteAction')}
        onCancel={() => setPendingManifestOverwritePath(null)}
        onConfirm={() => {
          const target = pendingManifestOverwritePath
          setPendingManifestOverwritePath(null)
          if (target !== null) void runExportManifest(target, true)
        }}
      />

      {/* 覆盖现有 .tksnap 确认 */}
      <ConfirmDialog
        open={pendingSnapOverwrite !== null}
        title={t('syncBackup.overwriteTitle')}
        message={t('syncBackup.overwriteSnapshotMessage')}
        confirmLabel={t('syncBackup.overwriteAction')}
        onCancel={() => setPendingSnapOverwrite(null)}
        onConfirm={() => {
          const snapshot = pendingSnapOverwrite
          setPendingSnapOverwrite(null)
          if (snapshot !== null) {
            void executeSnapshotExport(
              true,
              snapshot.confirmIncludeCredentials,
              snapshot.path,
            )
          }
        }}
      />

      {/* 退出本地空间（动态显示待推送/冲突数 + 确认词门禁） */}
      {leaveDialogOpen && (
        <TypedConfirmDialog
          open
          title={t('syncBackup.leaveDialogTitle')}
          message={t('syncBackup.leaveDialogMessage', {
            pending: status?.pendingPushCount ?? 0,
            conflicts: status?.conflictCount ?? 0,
          })}
          warning={t('syncBackup.leaveDialogWarning')}
          placeholder={t('syncBackup.leaveConfirmPlaceholder')}
          confirmLabel={t('syncBackup.leaveConfirmAction')}
          isValid={isLeaveConfirmValid}
          busy={busy}
          inputTestId="sync-leave-confirm-input"
          confirmTestId="sync-leave-confirm-submit"
          onCancel={() => setLeaveDialogOpen(false)}
          onConfirm={(val) => {
            void handleConfirmLeave(val)
          }}
        />
      )}

      {/* 损坏索引备份并重置（确认词门禁） */}
      {resetDialogOpen && (
        <TypedConfirmDialog
          open
          title={t('syncBackup.resetDialogTitle')}
          message={t('syncBackup.resetDialogMessage')}
          placeholder={t('syncBackup.resetConfirmPlaceholder')}
          confirmLabel={t('syncBackup.resetConfirmAction')}
          isValid={isResetConfirmValid}
          busy={busy}
          inputTestId="sync-reset-confirm-input"
          confirmTestId="sync-reset-confirm-submit"
          onCancel={() => setResetDialogOpen(false)}
          onConfirm={(val) => {
            void handleConfirmResetCorrupt(val)
          }}
        />
      )}
    </section>
  )
}
