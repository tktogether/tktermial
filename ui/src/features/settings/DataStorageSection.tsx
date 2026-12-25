//! Phase 1a 设置页「数据与存储健康状态」分区组件（嵌入 `SettingsDialog`）。
//!
//! 展示四份规范存储的健康状态：
//! - `bookmarks.json`（含 `schemaVersion` / 只读保护提示 / `.bak-schema-*` 升级备份说明）；
//! - `settings.json`；
//! - `transfer_history.json`；
//! - `command_history.json`。
//!
//! 约束：
//! - 明确区分 `unsupported_version`（只读保护）、`corrupt`（`ConfirmDialog` 备份重置，
//!   并注明 `.bak-corrupt-*` 经资源管理器人工管理与重置后 `legacy_migrated = true` 防旧值复活）、
//!   `payload_too_large`、`reparse_point`、`io`；
//! - 常驻「在资源管理器中显示」按钮调用 `data_store_reveal_target`；
//! - 诚实声明卸载保留 `<app_data_dir>` 与清空历史不可撤销；
//! - 零原生弹窗、零硬编码色值、零 `backdrop-filter`。

import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FolderOpen, RotateCcw } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import { APP_LOCK_UI_CLOSE_EVENT, isAppLockedError } from '../appLock/api'
import {
  bookmarksStoreStatus,
  commandHistoryGetConfig,
  commandHistoryResetCorrupt,
  dataStoreErrorMessageKey,
  dataStoreLoadStateLabelKey,
  dataStoreRevealTarget,
  isMainWindowDataConsolidationAllowed,
  parseDataStoreErrorCode,
  settingsGet,
  settingsResetCorrupt,
  transferHistoryGet,
  transferHistoryResetCorrupt,
  type DataStoreErrorCode,
  type DataStoreLoadState,
  type DataStoreRevealTarget,
} from '../dataConsolidation/api'
import { useDataConsolidationStore } from '../dataConsolidation/settingsStore'
import { hydrateFrontendStoresFromSettings } from '../dataConsolidation/migrationCoordinator'
import { useTransferHistoryStore } from '../sftp/transferHistory'

type ResettableStore = 'settings' | 'transfer_history' | 'command_history'

function statusToneClass(state: DataStoreLoadState): string {
  if (state === 'ok' || state === 'missing') return 'is-ok'
  return 'is-alert'
}

export default function DataStorageSection() {
  const { t } = useTranslation()
  const titleId = 'settings-section-dataStorage-title'

  const bookmarksStatus = useDataConsolidationStore((s) => s.bookmarksStoreStatus)
  const bookmarksError = useDataConsolidationStore((s) => s.bookmarksStoreError)

  const settingsState = useDataConsolidationStore((s) => s.settingsState)
  const settingsFile = useDataConsolidationStore((s) => s.settings)
  const settingsUnsupported = useDataConsolidationStore(
    (s) => s.settingsUnsupportedVersion,
  )
  const settingsError = useDataConsolidationStore((s) => s.settingsError)

  const historyState = useDataConsolidationStore((s) => s.transferHistoryState)
  const historyRecordCount = useDataConsolidationStore(
    (s) => s.transferHistoryRecordCount,
  )
  const historyUnsupported = useDataConsolidationStore(
    (s) => s.transferHistoryUnsupportedVersion,
  )
  const historyError = useDataConsolidationStore((s) => s.transferHistoryError)

  const cmdState = useDataConsolidationStore((s) => s.commandHistoryState)
  const cmdEntryCount = useDataConsolidationStore((s) => s.commandHistoryEntryCount)
  const cmdUnsupported = useDataConsolidationStore(
    (s) => s.commandHistoryUnsupportedVersion,
  )
  const cmdError = useDataConsolidationStore((s) => s.commandHistoryError)

  const [busy, setBusy] = useState(false)
  const [revealNotice, setRevealNotice] = useState<string | null>(null)
  const [backupNotice, setBackupNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<DataStoreErrorCode | null>(null)
  const [pendingReset, setPendingReset] = useState<ResettableStore | null>(null)

  const refreshStatuses = useCallback(async () => {
    if (!isMainWindowDataConsolidationAllowed()) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    const [bRes, sRes, hRes, cRes] = await Promise.allSettled([
      bookmarksStoreStatus(),
      settingsGet(),
      transferHistoryGet(),
      commandHistoryGetConfig(),
    ])
    if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
    const store = useDataConsolidationStore.getState()
    if (bRes.status === 'fulfilled') {
      if (
        bRes.value &&
        typeof bRes.value === 'object' &&
        typeof bRes.value.schemaVersion === 'number'
      ) {
        store.setBookmarksStoreStatus(bRes.value, null)
      }
    } else if (!isAppLockedError(bRes.reason)) {
      store.setBookmarksStoreStatus(null, parseDataStoreErrorCode(bRes.reason))
    }
    if (sRes.status === 'fulfilled') {
      if (
        sRes.value &&
        typeof sRes.value === 'object' &&
        typeof sRes.value.state === 'string'
      ) {
        store.applySettingsResult(
          sRes.value.state,
          sRes.value.file ?? null,
          sRes.value.unsupportedVersion ?? null,
          null,
        )
      }
    } else if (!isAppLockedError(sRes.reason)) {
      store.applySettingsResult('io', null, null, parseDataStoreErrorCode(sRes.reason))
    }
    if (hRes.status === 'fulfilled') {
      if (
        hRes.value &&
        typeof hRes.value === 'object' &&
        typeof hRes.value.state === 'string'
      ) {
        store.applyTransferHistoryResult(
          hRes.value.state,
          hRes.value.file ?? null,
          hRes.value.unsupportedVersion ?? null,
          null,
        )
      }
    } else if (!isAppLockedError(hRes.reason)) {
      store.applyTransferHistoryResult(
        'io',
        null,
        null,
        parseDataStoreErrorCode(hRes.reason),
      )
    }
    if (cRes.status === 'fulfilled') {
      if (
        cRes.value &&
        typeof cRes.value === 'object' &&
        cRes.value.config &&
        typeof cRes.value.config === 'object'
      ) {
        store.applyCommandHistoryConfigResult(cRes.value, null)
      }
    } else if (!isAppLockedError(cRes.reason)) {
      store.applyCommandHistoryError(parseDataStoreErrorCode(cRes.reason))
    }
  }, [])

  useEffect(() => {
    let active = true
    void Promise.resolve().then(() => {
      if (!active) return
      void refreshStatuses()
    })
    return () => {
      active = false
    }
  }, [refreshStatuses])

  useEffect(() => {
    const onLockClose = (): void => {
      setPendingReset(null)
      setRevealNotice(null)
      setBackupNotice(null)
      setActionError(null)
    }
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
    return () => window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
  }, [])

  const handleReveal = async (target: DataStoreRevealTarget): Promise<void> => {
    if (!isMainWindowDataConsolidationAllowed()) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    setActionError(null)
    setRevealNotice(null)
    try {
      const res = await dataStoreRevealTarget(target)
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      if (res.fellBackToDataDir) {
        setRevealNotice(t('dataStore.revealFellBackToDataDir'))
      }
    } catch (error) {
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      if (!isAppLockedError(error)) {
        setActionError(parseDataStoreErrorCode(error))
      }
    }
  }

  const handleConfirmReset = async (target: ResettableStore): Promise<void> => {
    if (busy || !isMainWindowDataConsolidationAllowed()) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    setBusy(true)
    setActionError(null)
    setBackupNotice(null)
    try {
      if (target === 'settings') {
        const res = await settingsResetCorrupt()
        if (epoch !== useDataConsolidationStore.getState().lockEpoch) return
        useDataConsolidationStore.getState().applySettingsResult('ok', res.file, null, null)
        hydrateFrontendStoresFromSettings(res.file)
        setBackupNotice(
          t('dataStore.resetBackupCreated', { file: res.backupFile ?? '—' }),
        )
      } else if (target === 'transfer_history') {
        const res = await transferHistoryResetCorrupt()
        if (epoch !== useDataConsolidationStore.getState().lockEpoch) return
        useDataConsolidationStore
          .getState()
          .applyTransferHistoryResult('ok', res.file, null, null)
        useTransferHistoryStore.getState().hydrateFromRust(res.file)
        setBackupNotice(
          t('dataStore.resetBackupCreated', { file: res.backupFile ?? '—' }),
        )
      } else {
        const res = await commandHistoryResetCorrupt()
        if (epoch !== useDataConsolidationStore.getState().lockEpoch) return
        useDataConsolidationStore
          .getState()
          .applyCommandHistoryConfigResult(res.config, null)
        useDataConsolidationStore
          .getState()
          .applyCommandHistoryList([], 0, res.config.clearedAtUnixMs)
        setBackupNotice(
          t('dataStore.resetBackupCreated', { file: res.backupFile ?? '—' }),
        )
      }
    } catch (error) {
      if (epoch !== useDataConsolidationStore.getState().lockEpoch) return
      if (!isAppLockedError(error)) {
        setActionError(parseDataStoreErrorCode(error))
      }
    } finally {
      if (epoch === useDataConsolidationStore.getState().lockEpoch) {
        setBusy(false)
      }
    }
  }

  const bookmarksReadOnly = bookmarksStatus?.readOnly === true
  const bookmarksStateLabel = bookmarksReadOnly
    ? t('dataStore.stateUnsupportedVersion')
    : bookmarksError !== null
      ? t(dataStoreErrorMessageKey(bookmarksError))
      : bookmarksStatus !== null
        ? t('dataStore.bookmarksOkSchema', { version: bookmarksStatus.schemaVersion })
        : t('dataStore.stateLoading')

  const renderAbnormalDetail = (
    target: ResettableStore,
    state: DataStoreLoadState,
    unsupportedVersion: string | null,
    errorCode: DataStoreErrorCode | null,
  ) => {
    if (state === 'ok' || state === 'missing') {
      if (errorCode === null) return null
      return (
        <p className="settings-field-error" role="alert">
          {t(dataStoreErrorMessageKey(errorCode))}
        </p>
      )
    }
    return (
      <div className="data-store-banner" data-testid={`data-store-banner-${target}`}>
        <p className="data-store-banner-text">
          {state === 'unsupported_version'
            ? t('dataStore.detailUnsupportedVersion', {
                version: unsupportedVersion ?? '—',
              })
            : state === 'corrupt'
              ? t('dataStore.detailCorrupt')
              : state === 'payload_too_large'
                ? t('dataStore.detailPayloadTooLarge')
                : state === 'reparse_point'
                  ? t('dataStore.detailReparsePoint')
                  : t('dataStore.detailIo')}
        </p>
        {state === 'corrupt' && (
          <button
            type="button"
            className="btn data-store-danger-btn"
            data-testid={`data-store-reset-${target}`}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (busy) return
              setPendingReset(target)
            }}
          >
            <RotateCcw size={14} strokeWidth={1.5} />
            <span>{t('dataStore.backupAndReset')}</span>
          </button>
        )}
      </div>
    )
  }

  return (
    <section
      className="settings-section"
      data-testid="settings-section-dataStorage"
      aria-labelledby={titleId}
    >
      <div className="settings-section-head">
        <h3 className="settings-section-title" id={titleId}>
          {t('dataStore.sectionTitle')}
        </h3>
        <button
          type="button"
          className="btn"
          data-testid="data-store-reveal-dir"
          onClick={() => {
            void handleReveal('data_dir')
          }}
        >
          <FolderOpen size={14} strokeWidth={1.5} />
          <span>{t('dataStore.revealDataDir')}</span>
        </button>
      </div>

      <p className="settings-description data-store-notice" data-testid="data-store-honest-notice">
        {t('dataStore.uninstallAndClearNotice')}
      </p>

      {revealNotice !== null && (
        <p className="settings-status-line" data-testid="data-store-reveal-notice">
          {revealNotice}
        </p>
      )}
      {backupNotice !== null && (
        <p className="settings-status-line" data-testid="data-store-backup-notice">
          {backupNotice}
        </p>
      )}
      {actionError !== null && (
        <p className="settings-field-error" role="alert" data-testid="data-store-action-error">
          {t(dataStoreErrorMessageKey(actionError))}
        </p>
      )}

      {/* 1. bookmarks.json */}
      <div className="data-store-card" data-testid="data-store-card-bookmarks">
        <div className="data-store-card-head">
          <div>
            <span className="settings-row-label">{t('dataStore.bookmarksLabel')}</span>
            <span className="data-store-filename">bookmarks.json</span>
          </div>
          <div className="data-store-card-actions">
            <span
              className={`data-store-badge ${bookmarksReadOnly || bookmarksError !== null ? 'is-alert' : 'is-ok'}`}
            >
              {bookmarksStateLabel}
            </span>
            <button
              type="button"
              className="btn"
              data-testid="data-store-reveal-bookmarks"
              onClick={() => {
                void handleReveal('bookmarks')
              }}
            >
              <FolderOpen size={14} strokeWidth={1.5} />
              <span>{t('dataStore.revealFile')}</span>
            </button>
          </div>
        </div>
        {bookmarksReadOnly && (
          <div className="data-store-banner" data-testid="data-store-bookmarks-readonly">
            <p className="data-store-banner-text">
              {t('dataStore.bookmarksReadOnlyWarning', {
                version: bookmarksStatus?.unsupportedVersion ?? '—',
              })}
            </p>
          </div>
        )}
        {bookmarksStatus?.upgradeBackupFile != null && (
          <p className="settings-description" data-testid="data-store-bookmarks-backup">
            {t('dataStore.bookmarksUpgradeBackup', {
              file: bookmarksStatus.upgradeBackupFile,
            })}
          </p>
        )}
      </div>

      {/* 2. settings.json */}
      <div className="data-store-card" data-testid="data-store-card-settings">
        <div className="data-store-card-head">
          <div>
            <span className="settings-row-label">{t('dataStore.settingsLabel')}</span>
            <span className="data-store-filename">settings.json</span>
          </div>
          <div className="data-store-card-actions">
            <span className={`data-store-badge ${statusToneClass(settingsState)}`}>
              {t(dataStoreLoadStateLabelKey(settingsState))}
              {settingsState === 'ok' && settingsFile !== null
                ? ` · v${settingsFile.schemaVersion}`
                : ''}
            </span>
            <button
              type="button"
              className="btn"
              data-testid="data-store-reveal-settings"
              onClick={() => {
                void handleReveal('settings')
              }}
            >
              <FolderOpen size={14} strokeWidth={1.5} />
              <span>{t('dataStore.revealFile')}</span>
            </button>
          </div>
        </div>
        {renderAbnormalDetail(
          'settings',
          settingsState,
          settingsUnsupported,
          settingsError,
        )}
      </div>

      {/* 3. transfer_history.json */}
      <div className="data-store-card" data-testid="data-store-card-transfer_history">
        <div className="data-store-card-head">
          <div>
            <span className="settings-row-label">{t('dataStore.transferHistoryLabel')}</span>
            <span className="data-store-filename">transfer_history.json</span>
          </div>
          <div className="data-store-card-actions">
            <span className={`data-store-badge ${statusToneClass(historyState)}`}>
              {t(dataStoreLoadStateLabelKey(historyState))}
              {historyState === 'ok'
                ? ` · ${t('dataStore.recordCount', { count: historyRecordCount })}`
                : ''}
            </span>
            <button
              type="button"
              className="btn"
              data-testid="data-store-reveal-transfer_history"
              onClick={() => {
                void handleReveal('transfer_history')
              }}
            >
              <FolderOpen size={14} strokeWidth={1.5} />
              <span>{t('dataStore.revealFile')}</span>
            </button>
          </div>
        </div>
        {renderAbnormalDetail(
          'transfer_history',
          historyState,
          historyUnsupported,
          historyError,
        )}
      </div>

      {/* 4. command_history.json */}
      <div className="data-store-card" data-testid="data-store-card-command_history">
        <div className="data-store-card-head">
          <div>
            <span className="settings-row-label">{t('dataStore.commandHistoryLabel')}</span>
            <span className="data-store-filename">command_history.json</span>
          </div>
          <div className="data-store-card-actions">
            <span className={`data-store-badge ${statusToneClass(cmdState)}`}>
              {t(dataStoreLoadStateLabelKey(cmdState))}
              {cmdState === 'ok'
                ? ` · ${t('dataStore.recordCount', { count: cmdEntryCount })}`
                : ''}
            </span>
            <button
              type="button"
              className="btn"
              data-testid="data-store-reveal-command_history"
              onClick={() => {
                void handleReveal('command_history')
              }}
            >
              <FolderOpen size={14} strokeWidth={1.5} />
              <span>{t('dataStore.revealFile')}</span>
            </button>
          </div>
        </div>
        {renderAbnormalDetail(
          'command_history',
          cmdState,
          cmdUnsupported,
          cmdError,
        )}
      </div>

      <p className="settings-description">{t('dataStore.backupGuide')}</p>

      <ConfirmDialog
        open={pendingReset !== null}
        title={t('dataStore.resetConfirmTitle')}
        message={
          pendingReset === 'command_history'
            ? t('dataStore.resetConfirmMessageCommand')
            : t('dataStore.resetConfirmMessageWithAntiResurrect')
        }
        confirmLabel={t('dataStore.backupAndReset')}
        onCancel={() => setPendingReset(null)}
        onConfirm={() => {
          const target = pendingReset
          setPendingReset(null)
          if (target !== null) void handleConfirmReset(target)
        }}
      />
    </section>
  )
}
