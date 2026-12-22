//! 凭证库口令覆盖层（全屏，应用其余部分在解锁前不渲染）：
//! - mode=create（vault 不存在）：主口令 + 确认 → vault_create；勾选
//!   「不设置主口令」→ 隐藏口令输入并调 vault_create(null)（机器绑定库）；
//! - mode=unlock（vault 已存在）：keySource=passphrase 时单次输入 → vault_unlock；
//!   keySource=machine 时不渲染口令输入（禁止对机器库显示口令框），挂载即
//!   自动调 vault_unlock_machine（加载态沿用 loading 文案）；失败显示错误态
//!   （machine_key_unavailable/corrupt/io）附重试与备份重建入口；
//! - 解锁返回 legacy_migration_required 时切换到 migrate（显式迁移）；
//! - 解锁失败/corrupt/io 或用户选择“无法解锁？”时进入 rebuild：备份并重建，
//!   加密方式可选（「为新凭证库设置主口令」，默认与被重建库一致）；成功后
//!   展示备份文件名与显示/删除动作，用户确认进入应用。
//!
//! 口令仅存于本组件表单状态；错误按结构化 code 本地化，不渲染后端 message。
//! 除 bad_passphrase 外错误保留输入；bad_passphrase 清空并回焦。IME 组合态
//! Enter 不提交。覆盖层提供最小化/关闭按钮与顶部拖动区。
//!
//! 恢复竞态（G3 R1）：提交使用请求序号 + 视图令牌，晚到响应不得改写已切换
//! 的视图；busy 期间“无法解锁？”不可用。消息/备份刷新失败均可就地重试。

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import { Minus, X } from 'lucide-react'
import brandMark from '../../assets/brand-mark.svg'
import ConfirmDialog from '../../components/ConfirmDialog'
import { closeWindow, minimizeWindow } from '../../platform/windowControls'
import {
  createVault,
  deleteVaultBackup,
  listVaultBackups,
  migrateLegacyVault,
  parseVaultError,
  rebuildVault,
  unlockMachineVault,
  unlockVault,
  vaultErrorMessageKey,
  type BookmarksRecoveryNotice,
  type VaultBackupInfo,
  type VaultErrorCode,
  type VaultKeySource,
  type VaultRebuildResult,
} from './vault'

export interface VaultOverlayProps {
  mode: 'create' | 'unlock'
  /** 解锁/创建/迁移/重建完成后进入应用。 */
  onUnlocked: () => void
  /** 密钥来源（F2）：machine 时解锁视图走免口令自动解锁流；缺省按口令库。 */
  keySource?: VaultKeySource
  /** 启动时主机目录损坏隔离通知（可选；仅展示，不阻塞解锁）。 */
  recoveryNotice?: BookmarksRecoveryNotice | null
  /** 关闭通知（由上层保持已关闭状态）。 */
  onDismissRecoveryNotice?: () => void
  /** 运行期自动锁回提示（如回滚失败触发 Locked 时展示，不吞错）。 */
  statusNotice?: string | null
  /** 导出主机（M2c B2-B2，锁定/未创建态也可导出，省略共享凭证名称）。 */
  onExportHosts?: () => void
  /** 导入主机（M2c B2-B2，锁定/未创建态也可预览并按禁用覆盖策略导入）。 */
  onImportHosts?: () => void
  /** 定位导入备份（M2c B2-B2，凭证库未解锁时同样可用）。 */
  onRevealBackup?: () => void
  /** 导入/导出/定位备份结果或错误通知条（由上层共享渲染）。 */
  dataNotice?: ReactNode
}

type VaultView = 'create' | 'unlock' | 'migrate' | 'rebuild'

/** 口令策略下限（与后端 validate_new_master 一致，按字符计）。 */
const MIN_PASSPHRASE_LENGTH = 12

interface VaultErrorState {
  text: string
  /** 字段级错误归属；null=表单级错误（聚焦错误文案，不标记口令字段）。 */
  field: 'password' | 'confirm' | 'both' | null
}

interface BackupRow {
  kind: 'vault' | 'bookmarks'
  name: string
  path: string | null
  /** 后端逐条嗅探的加密形态（T3-M1）：true=机器信封备份（仅本机本账户可恢复）。 */
  machineEncrypted: boolean
}

/** 无边框窗口的拖动区与最小化/退出按钮（覆盖层与 App 状态页共用）。 */
export function VaultWindowControls() {
  const { t } = useTranslation()
  return (
    <>
      <span className="vault-drag-strip" data-tauri-drag-region aria-hidden="true" />
      <div className="vault-window-controls">
        <button
          type="button"
          className="icon-btn vault-window-btn"
          aria-label={t('vault.minimize')}
          title={t('vault.minimize')}
          onClick={() => void minimizeWindow()}
        >
          <Minus size={14} strokeWidth={1.5} />
        </button>
        <button
          type="button"
          className="icon-btn vault-window-btn"
          aria-label={t('vault.exit')}
          title={t('vault.exit')}
          onClick={() => void closeWindow()}
        >
          <X size={14} strokeWidth={1.5} />
        </button>
      </div>
    </>
  )
}

/** 主机目录损坏恢复通知：可关闭，不阻塞解锁/主流程。 */
export function RecoveryNoticeBar({
  notice,
  onDismiss,
  className,
}: {
  notice: BookmarksRecoveryNotice | null
  onDismiss?: () => void
  className?: string
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (notice === null) return null
  const reveal = (): void => {
    setBusy(true)
    setError(null)
    void invoke('local_reveal_path', { path: notice.backup_path })
      .catch(() => {
        setError(t('vault.recoveryRevealFailed'))
      })
      .finally(() => setBusy(false))
  }
  return (
    <div
      className={`recovery-notice${className === undefined ? '' : ` ${className}`}`}
      data-testid="recovery-notice"
    >
      <span className="recovery-notice-text" role="status">
        {t('vault.recoveryNotice', { name: notice.backup_file })}
      </span>
      {error !== null && (
        <span className="recovery-notice-error" role="alert">
          {error}
        </span>
      )}
      <div className="recovery-notice-actions">
        <button
          type="button"
          className="btn recovery-notice-action"
          disabled={busy}
          onClick={reveal}
        >
          {t('vault.showBackup')}
        </button>
        {onDismiss !== undefined && (
          <button
            type="button"
            className="icon-btn recovery-notice-close"
            aria-label={t('vault.dismissNotice')}
            title={t('vault.dismissNotice')}
            onClick={onDismiss}
          >
            <X size={14} strokeWidth={1.5} />
          </button>
        )}
      </div>
    </div>
  )
}

export default function VaultOverlay({
  mode,
  onUnlocked,
  keySource,
  recoveryNotice = null,
  onDismissRecoveryNotice,
  statusNotice = null,
  onExportHosts,
  onImportHosts,
  onRevealBackup,
  dataNotice = null,
}: VaultOverlayProps) {
  const { t } = useTranslation()
  const idSeed = useId()
  const [view, setView] = useState<VaultView>(mode)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<VaultErrorState | null>(null)
  const [busy, setBusy] = useState(false)
  // 创建页「不设置主口令」（F2）：勾选后隐藏口令输入，提交 vault_create(null)。
  const [createNoMaster, setCreateNoMaster] = useState(false)
  // 重建加密方式（F2）：默认与被重建库一致——机器库不设主口令，口令库需新口令。
  const [rebuildSetMaster, setRebuildSetMaster] = useState(() => keySource !== 'machine')
  // 机器库自动解锁（F2）：加载沿用 loading 文案；失败记录错误码进入错误态。
  const [machineBusy, setMachineBusy] = useState(false)
  const [machineError, setMachineError] = useState<VaultErrorCode | null>(null)
  const [rebuildChecked, setRebuildChecked] = useState(false)
  const [rebuildResult, setRebuildResult] = useState<VaultRebuildResult | null>(null)
  const [rebuildBackups, setRebuildBackups] = useState<VaultBackupInfo[]>([])
  const [removedBackups, setRemovedBackups] = useState<string[]>([])
  const [backupError, setBackupError] = useState<string | null>(null)
  const [backupStatus, setBackupStatus] = useState<string | null>(null)
  const [backupLoading, setBackupLoading] = useState(false)
  const [deletingBackup, setDeletingBackup] = useState<string | null>(null)
  const [recoveryIncomplete, setRecoveryIncomplete] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<BackupRow | null>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLInputElement>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)
  const enterAppRef = useRef<HTMLButtonElement>(null)
  const noMasterCheckRef = useRef<HTMLInputElement>(null)
  const rebuildSetMasterRef = useRef<HTMLInputElement>(null)
  const machineRetryRef = useRef<HTMLButtonElement>(null)
  const busyRef = useRef(false)
  // 请求序号 + 视图令牌：晚到响应不得污染已切换视图或新输入。
  const requestSeqRef = useRef(0)
  const viewRef = useRef<VaultView>(mode)
  const titleId = `${idSeed}-title`
  const hintId = `${idSeed}-hint`
  const errorId = `${idSeed}-error`

  const isCreateLike = view !== 'unlock'
  // 免口令路径（F2）：创建页勾选「不设置主口令」或重建选择机器加密格式时，
  // 口令/确认输入整体隐藏，本地口令校验跳过。
  const passwordless =
    (view === 'create' && createNoMaster) || (view === 'rebuild' && !rebuildSetMaster)
  // 机器库解锁流（F2）：仅解锁视图 + 明确 machine 来源；不渲染口令输入。
  const machineUnlock = mode === 'unlock' && keySource === 'machine' && view === 'unlock'
  const titleKey =
    view === 'create'
      ? 'vault.createTitle'
      : view === 'unlock'
        ? 'vault.unlockTitle'
        : view === 'migrate'
          ? 'vault.migrateTitle'
          : 'vault.rebuildTitle'
  const hintKey =
    view === 'create'
      ? 'vault.createHint'
      : view === 'unlock'
        ? 'vault.unlockHint'
        : view === 'migrate'
          ? 'vault.migrateHint'
          : 'vault.rebuildHint'
  const actionKey =
    view === 'create'
      ? 'vault.create'
      : view === 'unlock'
        ? 'vault.unlock'
        : view === 'migrate'
          ? 'vault.migrateAction'
          : 'vault.rebuildAction'
  const busyKey =
    view === 'unlock'
      ? 'vault.busyUnlock'
      : view === 'migrate'
        ? 'vault.busyMigrate'
        : view === 'rebuild'
          ? 'vault.busyRebuild'
          : 'vault.busyCreate'

  /** 切换视图并丢弃上次输入/错误；同时作废在途请求。重建默认加密方式与被重建库一致。 */
  const showView = useCallback(
    (next: VaultView): void => {
      requestSeqRef.current += 1
      viewRef.current = next
      setView(next)
      setPassword('')
      setConfirm('')
      setError(null)
      setBackupError(null)
      setBackupStatus(null)
      setRebuildChecked(false)
      setRecoveryIncomplete(false)
      setCreateNoMaster(false)
      if (next === 'rebuild') setRebuildSetMaster(keySource !== 'machine')
    },
    [keySource],
  )

  // 视图切换后把焦点放回主口令（迁移由解锁错误触发，焦点原本在口令框）。
  useEffect(() => {
    if (busyRef.current) return
    passwordRef.current?.focus()
  }, [view])

  // 免口令路径不渲染口令输入：焦点落到加密方式勾选，避免焦点丢失到 body。
  useEffect(() => {
    if (busyRef.current || !passwordless) return
    if (view === 'create') noMasterCheckRef.current?.focus()
    else rebuildSetMasterRef.current?.focus()
  }, [passwordless, view])

  /**
   * 机器库解锁（F2）：无口令参数，后端幂等。成功进入应用；失败按错误码进入
   * 错误态（重试 + 备份重建入口）。请求序号防晚到响应污染错误态。
   */
  const attemptMachineUnlock = useCallback((): void => {
    const requestId = requestSeqRef.current + 1
    requestSeqRef.current = requestId
    busyRef.current = true
    setMachineBusy(true)
    setMachineError(null)
    void unlockMachineVault().then(
      () => {
        if (requestSeqRef.current !== requestId) return
        busyRef.current = false
        setMachineBusy(false)
        onUnlocked()
      },
      (raw: unknown) => {
        if (requestSeqRef.current !== requestId) return
        busyRef.current = false
        setMachineBusy(false)
        setMachineError(parseVaultError(raw).code)
      },
    )
  }, [onUnlocked])

  // 机器库启动自动解锁：进入解锁视图即尝试一次（ref 守卫——onUnlocked 回调
  // 身份变化或 StrictMode 重放 effect 不重复触发；后续重试走按钮）。
  const machineAutoUnlockRef = useRef(false)
  useEffect(() => {
    if (!machineUnlock || machineAutoUnlockRef.current) return
    machineAutoUnlockRef.current = true
    attemptMachineUnlock()
  }, [machineUnlock, attemptMachineUnlock])

  // 机器库解锁失败：焦点落到重试按钮，读屏与键盘可立即重试。
  useEffect(() => {
    if (machineError !== null) machineRetryRef.current?.focus()
  }, [machineError])

  // 表单级错误（非口令字段）：焦点落到错误文案，读屏与键盘都能定位。
  useEffect(() => {
    if (error !== null && error.field === null) errorRef.current?.focus()
  }, [error])

  // 重建成功：焦点进入“进入应用”，避免落在已消失的提交按钮。
  useEffect(() => {
    if (rebuildResult !== null) enterAppRef.current?.focus()
  }, [rebuildResult])

  const loadBackups = useCallback(async (): Promise<void> => {
    setBackupLoading(true)
    setBackupError(null)
    try {
      const list = await listVaultBackups()
      setRebuildBackups(list)
    } catch (raw) {
      const payload = parseVaultError(raw)
      setBackupError(t(vaultErrorMessageKey(payload.code)))
    } finally {
      setBackupLoading(false)
    }
  }, [t])

  // 重建成功/恢复不完整：按名称在备份列表中定位路径（结果只含文件名）。
  useEffect(() => {
    if (rebuildResult === null && !recoveryIncomplete) return
    void loadBackups()
  }, [rebuildResult, recoveryIncomplete, loadBackups])

  const revealBackup = (path: string): void => {
    setBackupError(null)
    void invoke('local_reveal_path', { path }).catch((raw: unknown) => {
      const payload = parseVaultError(raw)
      setBackupError(t(vaultErrorMessageKey(payload.code)))
    })
  }

  const performDeleteBackup = async (row: BackupRow): Promise<void> => {
    setPendingDelete(null)
    setBackupError(null)
    setBackupStatus(null)
    setDeletingBackup(row.name)
    try {
      await deleteVaultBackup(row.name)
      setRemovedBackups((previous) => [...previous, row.name])
      setBackupStatus(t('settings.backupDeleted'))
      // 删除已成功；刷新失败只作为独立错误 + 重试，不回滚成功状态。
      await loadBackups()
    } catch (raw) {
      const payload = parseVaultError(raw)
      setBackupError(t(vaultErrorMessageKey(payload.code)))
    } finally {
      setDeletingBackup(null)
    }
  }

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (busyRef.current) return
    if (view === 'rebuild' && !rebuildChecked) return
    // 免口令路径（F2）：跳过口令本地校验，口令参数传 null（机器加密格式）。
    if (!passwordless) {
      if (password === '') {
        setError({ text: t('vault.passwordEmpty'), field: 'password' })
        passwordRef.current?.focus()
        return
      }
      if (isCreateLike) {
        if (Array.from(password).length < MIN_PASSPHRASE_LENGTH) {
          setError({ text: t('vault.weakPassphrase'), field: 'password' })
          passwordRef.current?.focus()
          return
        }
        if (password !== confirm) {
          setError({ text: t('vault.confirmMismatch'), field: 'both' })
          confirmRef.current?.focus()
          return
        }
      }
    }
    const requestId = requestSeqRef.current + 1
    requestSeqRef.current = requestId
    const submittedView = view
    busyRef.current = true
    setBusy(true)
    setError(null)
    setRecoveryIncomplete(false)
    let pending: Promise<unknown>
    if (submittedView === 'create') {
      pending = createVault(passwordless ? null : password)
    } else if (submittedView === 'unlock') {
      pending = unlockVault(password)
    } else if (submittedView === 'migrate') {
      pending = migrateLegacyVault(password)
    } else {
      pending = rebuildVault({
        newPassword: rebuildSetMaster ? password : null,
        createMachine: !rebuildSetMaster,
      })
    }
    void pending.then(
      (result) => {
        if (
          requestSeqRef.current !== requestId ||
          viewRef.current !== submittedView
        ) {
          return
        }
        busyRef.current = false
        setBusy(false)
        if (submittedView === 'rebuild') {
          setPassword('')
          setConfirm('')
          setRebuildResult(result as VaultRebuildResult)
          return
        }
        // 创建/解锁/迁移成功：上层随即切换主界面，口令随组件丢弃。
        onUnlocked()
      },
      (raw: unknown) => {
        if (
          requestSeqRef.current !== requestId ||
          viewRef.current !== submittedView
        ) {
          return
        }
        busyRef.current = false
        setBusy(false)
        const payload = parseVaultError(raw)
        if (
          submittedView === 'unlock' &&
          payload.code === 'legacy_migration_required'
        ) {
          showView('migrate')
          return
        }
        const text = t(vaultErrorMessageKey(payload.code))
        if (payload.code === 'bad_passphrase') {
          setPassword('')
          setConfirm('')
          setError({ text, field: 'password' })
          passwordRef.current?.focus()
          return
        }
        if (payload.code === 'weak_passphrase') {
          setError({ text, field: 'password' })
          passwordRef.current?.focus()
          return
        }
        // 其余错误（损坏/IO/已存在/恢复不完整）：表单级错误，字段不标红；
        // 口令保留，用户可修正或重试。
        setError({ text, field: null })
        if (payload.code === 'recovery_incomplete') {
          setRecoveryIncomplete(true)
        }
      },
    )
  }

  /** 表单 Enter 在中文输入法组合期间不提交（组合态 Enter 只确认候选词）。 */
  const onFormKeyDown = (event: React.KeyboardEvent<HTMLFormElement>): void => {
    if (event.key === 'Enter' && event.nativeEvent.isComposing) {
      event.preventDefault()
    }
  }

  const today = new Date().toLocaleDateString('zh-CN')
  const passwordAriaInvalid =
    error !== null && (error.field === 'password' || error.field === 'both')
  const confirmAriaInvalid =
    error !== null && (error.field === 'confirm' || error.field === 'both')

  // 重建成功面板：结果文件名 + 备份列表路径查找；删除后从面板移除。
  let backupRows: BackupRow[] = []
  if (rebuildResult !== null) {
    const candidates: Array<{ kind: 'vault' | 'bookmarks'; name: string | null }> = [
      { kind: 'vault', name: rebuildResult.backup_vault_file },
      { kind: 'bookmarks', name: rebuildResult.backup_bookmarks_file },
    ]
    backupRows = candidates
      .filter((entry): entry is { kind: 'vault' | 'bookmarks'; name: string } =>
        entry.name !== null && !removedBackups.includes(entry.name),
      )
      .map((entry) => {
        const listed = rebuildBackups.find((backup) => backup.name === entry.name)
        return {
          kind: entry.kind,
          name: entry.name,
          path: listed?.path ?? null,
          // 逐条字段（T3-M1）：以备份列表嗅探结果标注，不按当前 keySource 近似。
          machineEncrypted: listed?.machine_encrypted === true,
        }
      })
  }

  const successMode = rebuildResult !== null
  const backupActionsDisabled = backupLoading || deletingBackup !== null

  const backupErrorRow = (): React.ReactNode => {
    if (backupError === null) return null
    return (
      <div className="vault-backup-error-row">
        <p className="overlay-error" role="alert">
          {backupError}
        </p>
        <button
          type="button"
          className="btn vault-backup-action"
          disabled={backupLoading}
          onClick={() => void loadBackups()}
        >
          {t('vault.retry')}
        </button>
      </div>
    )
  }

  return (
    <div className="vault-overlay">
      <VaultWindowControls />
      <RecoveryNoticeBar
        notice={recoveryNotice}
        onDismiss={onDismissRecoveryNotice}
        className="vault-recovery-notice"
      />
      {/* 品牌区（Round 8）：等宽字标 + 副行，与文件头语法呼应。 */}
      <div className="vault-brand" aria-hidden="true">
        {/* 品牌区图签小标识（design-spec §12）：装饰性 28px。 */}
        <img
          src={brandMark}
          alt=""
          aria-hidden="true"
          className="brand-mark brand-mark-28"
          width={28}
          height={28}
        />
        <span className="vault-brand-mark">TKTERMINAL</span>
        <span className="vault-brand-meta">
          {t('app.workspace')} · {today}
        </span>
      </div>

      {successMode ? (
        <div
          className="vault-card"
          role="region"
          aria-label={t('vault.rebuildTitle')}
          data-testid="vault-rebuild-success"
        >
          <span className="vault-tick tl" aria-hidden="true" />
          <span className="vault-tick tr" aria-hidden="true" />
          <span className="vault-tick bl" aria-hidden="true" />
          <span className="vault-tick br" aria-hidden="true" />
          <div className="vault-annot" aria-hidden="true">
            <span>{t('app.product')}</span>
            <span>{today}</span>
          </div>
          <h1 className="overlay-title">{t('vault.rebuildTitle')}</h1>
          <p className="overlay-hint" role="status">
            {t('vault.rebuildSuccess')}
          </p>
          {backupRows.length > 0 && (
            <ul className="vault-backup-list">
              {backupRows.map((row) => (
                <li className="vault-backup-row" key={row.name}>
                  <div className="vault-backup-main">
                    <span className="vault-backup-name" title={row.name}>
                      {row.name}
                    </span>
                    <span className="vault-backup-kind">
                      {t(
                        row.kind === 'vault'
                          ? 'vault.backupVault'
                          : 'vault.backupBookmarks',
                      )}
                    </span>
                    {/* 机器加密备份仅本机本账户可恢复：按逐条嗅探字段标注（T3-M1）。 */}
                    {row.kind === 'vault' && row.machineEncrypted && (
                      <span className="vault-backup-note">
                        {t('vault.backupMachineNote')}
                      </span>
                    )}
                  </div>
                  <div className="vault-backup-actions">
                    <button
                      type="button"
                      className="btn vault-backup-action"
                      disabled={row.path === null || backupActionsDisabled}
                      onClick={() => {
                        if (row.path !== null) revealBackup(row.path)
                      }}
                    >
                      {t('vault.showBackup')}
                    </button>
                    <button
                      type="button"
                      className="btn vault-backup-action"
                      disabled={backupActionsDisabled}
                      onClick={() => setPendingDelete(row)}
                    >
                      {deletingBackup === row.name
                        ? t('settings.backupDeleting')
                        : t('vault.deleteBackup')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {backupLoading && (
            <p className="overlay-hint" role="status">
              {t('vault.backupListLoading')}
            </p>
          )}
          {backupErrorRow()}
          {backupStatus !== null && (
            <p className="vault-backup-status" role="status">
              {backupStatus}
            </p>
          )}
          <div className="overlay-actions">
            <button
              ref={enterAppRef}
              type="button"
              className="btn btn-primary"
              onClick={onUnlocked}
            >
              {t('vault.enterApp')}
            </button>
          </div>
        </div>
      ) : machineUnlock ? (
        /* 机器绑定库解锁（F2）：不渲染口令输入；挂载即自动解锁（加载态沿用
         * loading 文案），失败给出错误文案与重试/备份重建入口，无死路。 */
        <div
          className="vault-card"
          role="region"
          aria-label={t('vault.unlockTitle')}
          data-testid="vault-machine-unlock"
        >
          <span className="vault-tick tl" aria-hidden="true" />
          <span className="vault-tick tr" aria-hidden="true" />
          <span className="vault-tick bl" aria-hidden="true" />
          <span className="vault-tick br" aria-hidden="true" />
          <div className="vault-annot" aria-hidden="true">
            <span>{t('app.product')}</span>
            <span>{today}</span>
          </div>
          <h1 className="overlay-title">{t('vault.unlockTitle')}</h1>
          {machineBusy ? (
            <span className="vault-status-message" role="status" aria-live="polite">
              {t('vault.loading')}
            </span>
          ) : (
            <>
              {machineError !== null && (
                <p className="overlay-error" role="alert">
                  {t(vaultErrorMessageKey(machineError))}
                </p>
              )}
              <div className="overlay-actions">
                <button
                  ref={machineRetryRef}
                  type="button"
                  className="btn btn-primary"
                  data-testid="vault-machine-retry"
                  disabled={machineBusy}
                  onClick={attemptMachineUnlock}
                >
                  {t('vault.retry')}
                </button>
                <button
                  type="button"
                  className="vault-link"
                  disabled={machineBusy}
                  onClick={() => showView('rebuild')}
                >
                  {t('vault.recoverAction')}
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <form
          className="vault-card"
          role="form"
          aria-label={t(titleKey)}
          aria-labelledby={titleId}
          aria-busy={busy ? true : undefined}
          // 原生校验关闭：口令/确认口令的必填与一致性统一由应用内校验反馈。
          noValidate
          onSubmit={handleSubmit}
          onKeyDown={onFormKeyDown}
        >
          {/* 图签角标记（Round 8）：四角 8px tick 线 + 顶部标注行。 */}
          <span className="vault-tick tl" aria-hidden="true" />
          <span className="vault-tick tr" aria-hidden="true" />
          <span className="vault-tick bl" aria-hidden="true" />
          <span className="vault-tick br" aria-hidden="true" />
          <div className="vault-annot" aria-hidden="true">
            <span>{t('app.product')}</span>
            <span>{today}</span>
          </div>
          <h1 className="overlay-title" id={titleId}>
            {t(titleKey)}
          </h1>
          <p className="overlay-hint" id={hintId}>
            {t(hintKey)}
          </p>
          {statusNotice !== null && (
            <p className="overlay-error" role="alert" data-testid="vault-auto-locked-notice">
              {statusNotice}
            </p>
          )}
          {(view === 'migrate' || (view === 'rebuild' && rebuildSetMaster)) && (
            <p className="vault-policy">{t('vault.passphrasePolicy')}</p>
          )}
          {view === 'rebuild' && (
            /* 重建加密方式（F2）：默认与被重建库一致；不勾选=机器加密（免口令），
             * 勾选=口令加密（显示新口令输入，≥12 策略）。 */
            <label className="vault-check" data-testid="vault-rebuild-set-master">
              <input
                ref={rebuildSetMasterRef}
                type="checkbox"
                checked={rebuildSetMaster}
                disabled={busy}
                onChange={(event) => {
                  setRebuildSetMaster(event.target.checked)
                  setError(null)
                }}
              />
              <span>{t('vault.rebuildSetMaster')}</span>
            </label>
          )}
          {!passwordless && (
            <div className="field">
              <label className="field-label" htmlFor={`${idSeed}-password`}>
                {t('vault.password')}
              </label>
              <input
                id={`${idSeed}-password`}
                ref={passwordRef}
                className="input"
                type="password"
                autoComplete={view === 'unlock' ? 'current-password' : 'new-password'}
                autoFocus
                value={password}
                readOnly={busy}
                aria-invalid={passwordAriaInvalid ? true : undefined}
                aria-describedby={
                  error !== null && (error.field === 'password' || error.field === 'both')
                    ? `${hintId} ${errorId}`
                    : hintId
                }
                onChange={(event) => {
                  setPassword(event.target.value)
                  setError(null)
                }}
              />
            </div>
          )}
          {view === 'create' && (
            /* 创建页免主口令选项（F2）：勾选后隐藏口令/确认输入，说明文案照设计。 */
            <label className="vault-check" data-testid="vault-create-no-master">
              <input
                ref={noMasterCheckRef}
                type="checkbox"
                checked={createNoMaster}
                disabled={busy}
                onChange={(event) => {
                  setCreateNoMaster(event.target.checked)
                  setError(null)
                }}
              />
              <span>{t('vault.noMaster')}</span>
            </label>
          )}
          {view === 'create' && createNoMaster && (
            <p className="overlay-hint" data-testid="vault-no-master-hint">
              {t('vault.noMasterHint')}
            </p>
          )}
          {!passwordless && isCreateLike && (
            <div className="field">
              <label className="field-label" htmlFor={`${idSeed}-confirm`}>
                {t('vault.confirm')}
              </label>
              <input
                id={`${idSeed}-confirm`}
                ref={confirmRef}
                className="input"
                type="password"
                autoComplete="new-password"
                value={confirm}
                readOnly={busy}
                aria-invalid={confirmAriaInvalid ? true : undefined}
                aria-describedby={
                  error !== null && (error.field === 'confirm' || error.field === 'both')
                    ? `${hintId} ${errorId}`
                    : hintId
                }
                onChange={(event) => {
                  setConfirm(event.target.value)
                  setError(null)
                }}
              />
            </div>
          )}
          {view === 'rebuild' && (
            <label className="vault-check">
              <input
                type="checkbox"
                checked={rebuildChecked}
                disabled={busy}
                onChange={(event) => setRebuildChecked(event.target.checked)}
              />
              <span>{t('vault.rebuildConfirm')}</span>
            </label>
          )}
          {error !== null && (
            <p
              ref={errorRef}
              className="overlay-error"
              id={errorId}
              role="alert"
              tabIndex={-1}
            >
              {error.text}
            </p>
          )}
          {recoveryIncomplete && (
            <div className="vault-recovery-backups" data-testid="vault-recovery-backups">
              <p className="overlay-hint">{t('vault.recoveryBackupHint')}</p>
              {backupLoading ? (
                <p className="overlay-hint" role="status">
                  {t('vault.backupListLoading')}
                </p>
              ) : rebuildBackups.length === 0 ? (
                <p className="overlay-hint">{t('vault.backupListEmpty')}</p>
              ) : (
                <ul className="vault-backup-list">
                  {rebuildBackups.map((backup) => (
                    <li className="vault-backup-row" key={backup.name}>
                      <div className="vault-backup-main">
                        <span className="vault-backup-name" title={backup.name}>
                          {backup.name}
                        </span>
                        <span className="vault-backup-kind">
                          {t(
                            backup.kind === 'vault'
                              ? 'vault.backupVault'
                              : 'vault.backupBookmarks',
                          )}
                        </span>
                        {backup.kind === 'vault' && backup.machine_encrypted === true && (
                          <span className="vault-backup-note">
                            {t('vault.backupMachineNote')}
                          </span>
                        )}
                      </div>
                      <div className="vault-backup-actions">
                        <button
                          type="button"
                          className="btn vault-backup-action"
                          onClick={() => revealBackup(backup.path)}
                        >
                          {t('vault.showBackup')}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {backupErrorRow()}
            </div>
          )}
          {backupStatus !== null && (
            <p className="vault-backup-status" role="status">
              {backupStatus}
            </p>
          )}
          <div className="overlay-actions">
            {view === 'unlock' && (
              <button
                type="button"
                className="vault-link"
                disabled={busy}
                onClick={() => showView('rebuild')}
              >
                {t('vault.recoverAction')}
              </button>
            )}
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || (view === 'rebuild' && !rebuildChecked)}
            >
              {busy ? t(busyKey) : t(actionKey)}
            </button>
          </div>
        </form>
      )}

      {(onExportHosts !== undefined ||
        onImportHosts !== undefined ||
        onRevealBackup !== undefined ||
        dataNotice != null) && (
        <div
          className="vault-data-footer"
          data-testid="vault-data-footer"
        >
          {dataNotice}
          {(onExportHosts !== undefined ||
            onImportHosts !== undefined ||
            onRevealBackup !== undefined) && (
            <div
              className="vault-data-actions"
              role="toolbar"
              aria-label={t('settings.dataTitle')}
            >
              {onExportHosts !== undefined && (
                <button
                  type="button"
                  className="btn"
                  data-testid="vault-export-hosts-btn"
                  onClick={onExportHosts}
                >
                  {t('importExport.exportHosts')}
                </button>
              )}
              {onImportHosts !== undefined && (
                <button
                  type="button"
                  className="btn"
                  data-testid="vault-import-hosts-btn"
                  onClick={onImportHosts}
                >
                  {t('importExport.importHosts')}
                </button>
              )}
              {onRevealBackup !== undefined && (
                <button
                  type="button"
                  className="btn"
                  data-testid="vault-reveal-backup-btn"
                  onClick={onRevealBackup}
                >
                  {t('importExport.revealBackup')}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* 备份删除确认（应用内，无原生弹窗）；位于覆盖层内，层级高于卡片。 */}
      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('vault.deleteBackup')}
        message={t('vault.deleteBackupConfirm')}
        confirmLabel={t('vault.deleteBackup')}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          if (pendingDelete !== null) void performDeleteBackup(pendingDelete)
        }}
      />
    </div>
  )
}
