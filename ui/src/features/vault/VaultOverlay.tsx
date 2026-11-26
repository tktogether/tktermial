//! 凭证库口令覆盖层（全屏，应用其余部分在解锁前不渲染）：
//! - mode=create（vault 不存在）：主口令 + 确认 → vault_create；
//! - mode=unlock（vault 已存在）：单次输入 → vault_unlock；
//! - 解锁返回 legacy_migration_required 时切换到 migrate（显式迁移）；
//! - 解锁失败/corrupt/io 或用户选择“无法解锁？”时进入 rebuild：备份并重建，
//!   成功后展示备份文件名与显示/删除动作，用户确认进入应用。
//!
//! 口令仅存于本组件表单状态；错误按结构化 code 本地化，不渲染后端 message。
//! 除 bad_passphrase 外错误保留输入；bad_passphrase 清空并回焦。IME 组合态
//! Enter 不提交。覆盖层提供最小化/关闭按钮与顶部拖动区。

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import { Minus, X } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import { closeWindow, minimizeWindow } from '../../platform/windowControls'
import {
  createVault,
  deleteVaultBackup,
  listVaultBackups,
  migrateLegacyVault,
  parseVaultError,
  rebuildVault,
  unlockVault,
  vaultErrorMessageKey,
  type VaultBackupInfo,
  type VaultRebuildResult,
} from './vault'

export interface VaultOverlayProps {
  mode: 'create' | 'unlock'
  /** 解锁/创建/迁移/重建完成后进入应用。 */
  onUnlocked: () => void
}

type VaultView = 'create' | 'unlock' | 'migrate' | 'rebuild'

/** 口令策略下限（与后端 validate_new_master 一致）。 */
const MIN_PASSPHRASE_LENGTH = 12

interface VaultErrorState {
  text: string
  /** 错误归属字段（aria-invalid/describedby）；null=仅保留输入不标记字段。 */
  field: 'password' | 'confirm' | 'both' | null
}

interface BackupRow {
  kind: 'vault' | 'bookmarks'
  name: string
  path: string | null
}

export default function VaultOverlay({ mode, onUnlocked }: VaultOverlayProps) {
  const { t } = useTranslation()
  const idSeed = useId()
  const [view, setView] = useState<VaultView>(mode)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<VaultErrorState | null>(null)
  const [busy, setBusy] = useState(false)
  const [rebuildChecked, setRebuildChecked] = useState(false)
  const [rebuildResult, setRebuildResult] = useState<VaultRebuildResult | null>(null)
  const [rebuildBackups, setRebuildBackups] = useState<VaultBackupInfo[]>([])
  const [removedBackups, setRemovedBackups] = useState<string[]>([])
  const [backupError, setBackupError] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<BackupRow | null>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLInputElement>(null)
  const titleId = `${idSeed}-title`
  const hintId = `${idSeed}-hint`
  const errorId = `${idSeed}-error`

  const isCreateLike = view !== 'unlock'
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
  const busyKey = view === 'unlock' ? 'vault.busyUnlock' : 'vault.busyCreate'

  /** 切换视图并丢弃上次输入/错误（迁移/重建是新的口令上下文）。 */
  const showView = useCallback((next: VaultView): void => {
    setView(next)
    setPassword('')
    setConfirm('')
    setError(null)
    setBackupError(null)
    setRebuildChecked(false)
  }, [])

  // 视图切换后把焦点放回主口令（迁移由解锁错误触发，焦点原本在口令框）。
  useEffect(() => {
    passwordRef.current?.focus()
  }, [view])

  const loadBackups = useCallback(async (): Promise<void> => {
    try {
      const list = await listVaultBackups()
      setRebuildBackups(list)
    } catch (raw) {
      const payload = parseVaultError(raw)
      setBackupError(t(vaultErrorMessageKey(payload.code)))
    }
  }, [t])

  // 重建成功：按名称在备份列表中定位路径（结果本身只含文件名）。
  useEffect(() => {
    if (rebuildResult === null) return
    void loadBackups()
  }, [rebuildResult, loadBackups])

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
    try {
      await deleteVaultBackup(row.name)
      setRemovedBackups((previous) => [...previous, row.name])
      await loadBackups()
    } catch (raw) {
      const payload = parseVaultError(raw)
      setBackupError(t(vaultErrorMessageKey(payload.code)))
    }
  }

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (busy) return
    if (password === '') {
      setError({ text: t('vault.passwordEmpty'), field: 'password' })
      passwordRef.current?.focus()
      return
    }
    if (isCreateLike) {
      if (password.length < MIN_PASSPHRASE_LENGTH) {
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
    setBusy(true)
    setError(null)
    let pending: Promise<unknown>
    if (view === 'create') pending = createVault(password)
    else if (view === 'unlock') pending = unlockVault(password)
    else if (view === 'migrate') pending = migrateLegacyVault(password)
    else pending = rebuildVault(password)
    void pending.then(
      (result) => {
        if (view === 'rebuild') {
          const rebuild = result as VaultRebuildResult
          setBusy(false)
          setPassword('')
          setConfirm('')
          setRebuildResult(rebuild)
          return
        }
        // 创建/解锁/迁移成功：上层随即切换主界面，口令随组件丢弃。
        onUnlocked()
      },
      (raw: unknown) => {
        setBusy(false)
        const payload = parseVaultError(raw)
        if (view === 'unlock' && payload.code === 'legacy_migration_required') {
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
        // 其余错误（弱口令/损坏/IO/状态）：保留输入，等待用户修正或重试。
        setError({ text, field: isCreateLike ? 'password' : null })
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
      .map((entry) => ({
        kind: entry.kind,
        name: entry.name,
        path: rebuildBackups.find((backup) => backup.name === entry.name)?.path ?? null,
      }))
  }

  const successMode = rebuildResult !== null

  return (
    <div className="vault-overlay">
      {/* 顶部拖动区：无边框窗口下按住空白拖动（按钮位于其上层，不拦截命中）。 */}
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
      {/* 品牌区（Round 8）：等宽字标 + 副行，与文件头语法呼应。 */}
      <div className="vault-brand" aria-hidden="true">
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
          {backupRows.length === 0 ? null : (
            <ul className="vault-backup-list">
              {backupRows.map((row) => (
                <li className="vault-backup-row" key={row.name}>
                  <div className="vault-backup-main">
                    <span className="vault-backup-name" title={row.name}>
                      {row.name}
                    </span>
                    <span className="vault-backup-kind">
                      {t(row.kind === 'vault' ? 'vault.backupVault' : 'vault.backupBookmarks')}
                    </span>
                  </div>
                  <div className="vault-backup-actions">
                    <button
                      type="button"
                      className="btn vault-backup-action"
                      disabled={row.path === null}
                      onClick={() => {
                        if (row.path !== null) revealBackup(row.path)
                      }}
                    >
                      {t('vault.showBackup')}
                    </button>
                    <button
                      type="button"
                      className="btn vault-backup-action"
                      onClick={() => setPendingDelete(row)}
                    >
                      {t('vault.deleteBackup')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {backupError !== null && (
            <p className="overlay-error" role="alert">
              {backupError}
            </p>
          )}
          <div className="overlay-actions">
            <button type="button" className="btn btn-primary" onClick={onUnlocked}>
              {t('vault.enterApp')}
            </button>
          </div>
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
          {isCreateLike && (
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
            <p className="overlay-error" id={errorId} role="alert">
              {error.text}
            </p>
          )}
          {backupError !== null && (
            <p className="overlay-error" role="alert">
              {backupError}
            </p>
          )}
          <div className="overlay-actions">
            {view === 'unlock' && (
              <button
                type="button"
                className="vault-link"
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
