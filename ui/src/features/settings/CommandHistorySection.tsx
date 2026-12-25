//! Phase 1a 设置页「命令历史」分区组件（嵌入 `SettingsDialog`）。
//!
//! 安全与隐私红线：
//! - 默认关闭采集（`enabled = false`）且默认关闭同步（`syncEnabled = false`）；
//! - 诚实声明自动跳过仅为辅助防线，不能保证 100% 检出秘密，请勿输入敏感明文命令；
//! - 全部损坏/只读/超限/重解析点/IO 状态均明确呈现并 fail-closed；
//! - 备份重置与全局清空均走应用内 `ConfirmDialog`（严禁原生弹窗）；
//! - 零硬编码色值、零 `backdrop-filter`，全部样式复用 `tokens.css` 变量。

import { useCallback, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RotateCcw, Trash2 } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import { APP_LOCK_UI_CLOSE_EVENT, isAppLockedError } from '../appLock/api'
import {
  commandHistoryClear,
  commandHistoryGetConfig,
  commandHistoryList,
  commandHistoryRemove,
  commandHistoryResetCorrupt,
  commandHistorySetConfig,
  dataStoreErrorMessageKey,
  dataStoreLoadStateLabelKey,
  isBlockedLoadState,
  isMainWindowDataConsolidationAllowed,
  parseDataStoreErrorCode,
  type CommandHistoryConfigDto,
  type CommandHistoryEntryDto,
  type DataStoreErrorCode,
  type DataStoreLoadState,
} from '../dataConsolidation/api'
import { useDataConsolidationStore } from '../dataConsolidation/settingsStore'

const RETENTION_DAYS_MIN = 1
const RETENTION_DAYS_MAX = 365
const MAX_ENTRIES_MIN = 10
const MAX_ENTRIES_MAX = 5000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseIntInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}

function formatTimestamp(unixMs: number): string {
  if (!Number.isFinite(unixMs) || unixMs <= 0) return '—'
  try {
    return new Date(unixMs).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(unixMs)
  }
}

function sourceLabelKey(kind: CommandHistoryEntryDto['sourceKind']): string {
  switch (kind) {
    case 'ssh':
      return 'commandHistory.sourceSsh'
    case 'local':
      return 'commandHistory.sourceLocal'
    case 'quick_command':
      return 'commandHistory.sourceQuickCommand'
  }
}

function bannerKeyForState(state: DataStoreLoadState): string {
  switch (state) {
    case 'corrupt':
      return 'commandHistory.bannerCorrupt'
    case 'unsupported_version':
      return 'commandHistory.bannerUnsupportedVersion'
    case 'payload_too_large':
      return 'commandHistory.bannerPayloadTooLarge'
    case 'reparse_point':
      return 'commandHistory.bannerReparsePoint'
    case 'io':
      return 'commandHistory.bannerIo'
    default:
      return ''
  }
}

export default function CommandHistorySection() {
  const { t } = useTranslation()
  const idSeed = useId()
  const titleId = 'settings-section-commandHistory-title'

  const loadState = useDataConsolidationStore((s) => s.commandHistoryState)
  const config = useDataConsolidationStore((s) => s.commandHistoryConfig)
  const unsupportedVersion = useDataConsolidationStore(
    (s) => s.commandHistoryUnsupportedVersion,
  )
  const entries = useDataConsolidationStore((s) => s.commandHistoryEntries)
  const totalCount = useDataConsolidationStore((s) => s.commandHistoryTotalCount)
  const storeError = useDataConsolidationStore((s) => s.commandHistoryError)

  const [daysDraft, setDaysDraft] = useState(String(config.retentionDays))
  const [maxEntriesDraft, setMaxEntriesDraft] = useState(String(config.maxEntries))
  const [hostFilterId, setHostFilterId] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [localError, setLocalError] = useState<DataStoreErrorCode | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)
  const [backupFile, setBackupFile] = useState<string | null>(null)
  const [confirmResetOpen, setConfirmResetOpen] = useState(false)
  const [confirmClearAllOpen, setConfirmClearAllOpen] = useState(false)
  const [confirmClearHostOpen, setConfirmClearHostOpen] = useState(false)

  const blocked = isBlockedLoadState(loadState)
  const effectiveError = localError ?? storeError

  const loadAll = useCallback(async (bookmarkFilter?: string | null) => {
    if (!isMainWindowDataConsolidationAllowed()) return
    const trimmedFilter = (bookmarkFilter ?? '').trim()
    if (trimmedFilter !== '' && !UUID_RE.test(trimmedFilter)) {
      setValidationError(t('commandHistory.invalidHostId'))
      return
    }
    const epoch = useDataConsolidationStore.getState().lockEpoch
    setLoading(true)
    setLocalError(null)
    setValidationError(null)
    try {
      const cfg = await commandHistoryGetConfig()
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      if (!cfg || typeof cfg !== 'object' || !cfg.config || typeof cfg.config !== 'object') {
        return
      }
      useDataConsolidationStore.getState().applyCommandHistoryConfigResult(cfg, null)
      setDaysDraft(String(cfg.config.retentionDays))
      setMaxEntriesDraft(String(cfg.config.maxEntries))

      if (isBlockedLoadState(cfg.state)) {
        useDataConsolidationStore
          .getState()
          .applyCommandHistoryList([], 0, cfg.clearedAtUnixMs)
        return
      }

      const list = await commandHistoryList({
        bookmarkId: trimmedFilter === '' ? null : trimmedFilter,
        limit: 200,
      })
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      useDataConsolidationStore
        .getState()
        .applyCommandHistoryList(list.entries, list.totalCount, list.clearedAtUnixMs)
    } catch (error) {
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      if (!isAppLockedError(error)) {
        setLocalError(parseDataStoreErrorCode(error))
      }
    } finally {
      if (useDataConsolidationStore.getState().lockEpoch === epoch) {
        setLoading(false)
      }
    }
  }, [t])

  useEffect(() => {
    let active = true
    void Promise.resolve().then(() => {
      if (!active) return
      void loadAll()
    })
    return () => {
      active = false
    }
  }, [loadAll])

  useEffect(() => {
    const onLockClose = (): void => {
      setConfirmResetOpen(false)
      setConfirmClearAllOpen(false)
      setConfirmClearHostOpen(false)
      setLocalError(null)
      setValidationError(null)
      setBackupFile(null)
      setHostFilterId('')
      setLoading(false)
      setBusy(false)
    }
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
    return () => window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
  }, [])

  /** 解析当前筛选输入：合法 UUID 返回该值；非法或空串返回 null（非法时提示 invalidHostId，绝不发给后端引发伪 io）。 */
  const resolveRefreshBookmarkFilter = (): string | null => {
    const trimmed = hostFilterId.trim()
    if (trimmed === '') return null
    if (!UUID_RE.test(trimmed)) {
      setValidationError(t('commandHistory.invalidHostId'))
      return null
    }
    return trimmed
  }

  const applyConfig = async (next: CommandHistoryConfigDto): Promise<void> => {
    if (busy || blocked || !isMainWindowDataConsolidationAllowed()) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    setBusy(true)
    setLocalError(null)
    setValidationError(null)
    try {
      const result = await commandHistorySetConfig(next)
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      useDataConsolidationStore.getState().applyCommandHistoryConfigResult(result, null)
      setDaysDraft(String(result.config.retentionDays))
      setMaxEntriesDraft(String(result.config.maxEntries))
      const bookmarkId = resolveRefreshBookmarkFilter()
      const list = await commandHistoryList({
        bookmarkId,
        limit: 200,
      })
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      useDataConsolidationStore
        .getState()
        .applyCommandHistoryList(list.entries, list.totalCount, list.clearedAtUnixMs)
    } catch (error) {
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      if (!isAppLockedError(error)) {
        setLocalError(parseDataStoreErrorCode(error))
      }
    } finally {
      if (useDataConsolidationStore.getState().lockEpoch === epoch) {
        setBusy(false)
      }
    }
  }

  const handleSavePolicy = (): void => {
    const parsedDays = parseIntInRange(daysDraft, RETENTION_DAYS_MIN, RETENTION_DAYS_MAX)
    const parsedMax = parseIntInRange(maxEntriesDraft, MAX_ENTRIES_MIN, MAX_ENTRIES_MAX)
    if (parsedDays === null || parsedMax === null) {
      setValidationError(t('commandHistory.validationRange'))
      return
    }
    void applyConfig({
      ...config,
      retentionDays: parsedDays,
      maxEntries: parsedMax,
    })
  }

  const handleRemoveEntry = async (id: string): Promise<void> => {
    if (busy || blocked || !isMainWindowDataConsolidationAllowed()) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    setBusy(true)
    setLocalError(null)
    setValidationError(null)
    try {
      const result = await commandHistoryRemove(id)
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      useDataConsolidationStore.getState().applyCommandHistoryConfigResult(result, null)
      const bookmarkId = resolveRefreshBookmarkFilter()
      const list = await commandHistoryList({
        bookmarkId,
        limit: 200,
      })
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      useDataConsolidationStore
        .getState()
        .applyCommandHistoryList(list.entries, list.totalCount, list.clearedAtUnixMs)
    } catch (error) {
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      if (!isAppLockedError(error)) {
        setLocalError(parseDataStoreErrorCode(error))
      }
    } finally {
      if (useDataConsolidationStore.getState().lockEpoch === epoch) {
        setBusy(false)
      }
    }
  }

  const handleClear = async (bookmarkId: string | null): Promise<void> => {
    if (busy || blocked || !isMainWindowDataConsolidationAllowed()) return
    if (bookmarkId !== null && !UUID_RE.test(bookmarkId)) {
      setValidationError(t('commandHistory.invalidHostId'))
      return
    }
    const epoch = useDataConsolidationStore.getState().lockEpoch
    setBusy(true)
    setLocalError(null)
    setValidationError(null)
    try {
      const result = await commandHistoryClear(bookmarkId)
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      useDataConsolidationStore.getState().applyCommandHistoryConfigResult(result, null)
      const refreshBookmarkId = resolveRefreshBookmarkFilter()
      const list = await commandHistoryList({
        bookmarkId: refreshBookmarkId,
        limit: 200,
      })
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      useDataConsolidationStore
        .getState()
        .applyCommandHistoryList(list.entries, list.totalCount, list.clearedAtUnixMs)
    } catch (error) {
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      if (!isAppLockedError(error)) {
        setLocalError(parseDataStoreErrorCode(error))
      }
    } finally {
      if (useDataConsolidationStore.getState().lockEpoch === epoch) {
        setBusy(false)
      }
    }
  }

  const handleResetCorrupt = async (): Promise<void> => {
    if (busy || !isMainWindowDataConsolidationAllowed()) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    setBusy(true)
    setLocalError(null)
    try {
      const result = await commandHistoryResetCorrupt()
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      useDataConsolidationStore
        .getState()
        .applyCommandHistoryConfigResult(result.config, null)
      useDataConsolidationStore
        .getState()
        .applyCommandHistoryList([], 0, result.config.clearedAtUnixMs)
      setBackupFile(result.backupFile)
      setDaysDraft(String(result.config.config.retentionDays))
      setMaxEntriesDraft(String(result.config.config.maxEntries))
    } catch (error) {
      if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
      if (!isAppLockedError(error)) {
        setLocalError(parseDataStoreErrorCode(error))
      }
    } finally {
      if (useDataConsolidationStore.getState().lockEpoch === epoch) {
        setBusy(false)
      }
    }
  }

  const enabledId = `${idSeed}-cmd-enabled`
  const syncEnabledId = `${idSeed}-cmd-sync`
  const daysId = `${idSeed}-cmd-days`
  const maxId = `${idSeed}-cmd-max`
  const hostFilterInputId = `${idSeed}-cmd-host-filter`

  return (
    <section
      className="settings-section"
      data-testid="settings-section-commandHistory"
      aria-labelledby={titleId}
    >
      <div className="settings-section-head">
        <h3 className="settings-section-title" id={titleId}>
          {t('commandHistory.sectionTitle')}
        </h3>
        <span className="settings-section-effect" aria-live="polite">
          {t(dataStoreLoadStateLabelKey(loadState))}
        </span>
      </div>

      <p className="settings-description data-store-notice" data-testid="command-history-honest-notice">
        {t('commandHistory.honestNotice')}
      </p>

      {blocked && (
        <div
          className="data-store-banner"
          role="alert"
          data-testid={`command-history-banner-${loadState}`}
        >
          <p className="data-store-banner-text">
            {t(bannerKeyForState(loadState), {
              version: unsupportedVersion ?? '—',
            })}
          </p>
          {loadState === 'corrupt' && (
            <button
              type="button"
              className="btn data-store-danger-btn"
              data-testid="command-history-reset-corrupt-btn"
              aria-disabled={busy || undefined}
              onClick={() => {
                if (busy) return
                setConfirmResetOpen(true)
              }}
            >
              <RotateCcw size={14} strokeWidth={1.5} />
              <span>{t('commandHistory.backupAndReset')}</span>
            </button>
          )}
        </div>
      )}

      {backupFile !== null && (
        <p className="settings-status-line" data-testid="command-history-backup-created">
          {t('commandHistory.backupCreated', { file: backupFile })}
        </p>
      )}

      {effectiveError !== null && (
        <p className="settings-field-error" role="alert" data-testid="command-history-error">
          {t(dataStoreErrorMessageKey(effectiveError))}
        </p>
      )}

      <div className="settings-row">
        <div className="settings-row-text">
          <label className="settings-row-label" htmlFor={enabledId}>
            {t('commandHistory.enabledLabel')}
          </label>
          <p className="settings-description">{t('commandHistory.enabledHint')}</p>
        </div>
        <label className="settings-switch">
          <input
            id={enabledId}
            type="checkbox"
            className="settings-switch-input"
            checked={config.enabled}
            disabled={blocked || busy}
            data-testid="command-history-enabled-toggle"
            onChange={(event) => {
              void applyConfig({ ...config, enabled: event.target.checked })
            }}
          />
          <span className="settings-switch-track" aria-hidden="true" />
        </label>
      </div>

      <div className="settings-row">
        <div className="settings-row-text">
          <label className="settings-row-label" htmlFor={syncEnabledId}>
            {t('commandHistory.syncEnabledLabel')}
          </label>
          <p className="settings-description">{t('commandHistory.syncEnabledHint')}</p>
        </div>
        <label className="settings-switch">
          <input
            id={syncEnabledId}
            type="checkbox"
            className="settings-switch-input"
            checked={config.syncEnabled}
            disabled={blocked || busy}
            data-testid="command-history-sync-toggle"
            onChange={(event) => {
              void applyConfig({ ...config, syncEnabled: event.target.checked })
            }}
          />
          <span className="settings-switch-track" aria-hidden="true" />
        </label>
      </div>

      <div className="settings-row settings-row-block">
        <div className="settings-row-text">
          <span className="settings-row-label">{t('commandHistory.policyLabel')}</span>
          <p className="settings-description">{t('commandHistory.policyHint')}</p>
        </div>
        <div className="data-store-inline-form">
          <label className="data-store-field" htmlFor={daysId}>
            <span>{t('commandHistory.retentionDaysLabel')}</span>
            <input
              id={daysId}
              className="input data-store-number-input"
              type="text"
              inputMode="numeric"
              value={daysDraft}
              disabled={blocked || busy}
              data-testid="command-history-days-input"
              onChange={(event) => {
                setDaysDraft(event.target.value)
                setValidationError(null)
              }}
            />
          </label>
          <label className="data-store-field" htmlFor={maxId}>
            <span>{t('commandHistory.maxEntriesLabel')}</span>
            <input
              id={maxId}
              className="input data-store-number-input"
              type="text"
              inputMode="numeric"
              value={maxEntriesDraft}
              disabled={blocked || busy}
              data-testid="command-history-max-input"
              onChange={(event) => {
                setMaxEntriesDraft(event.target.value)
                setValidationError(null)
              }}
            />
          </label>
          <button
            type="button"
            className="btn"
            disabled={blocked || busy}
            data-testid="command-history-save-policy"
            onClick={handleSavePolicy}
          >
            {t('commandHistory.savePolicy')}
          </button>
        </div>
        {validationError !== null && (
          <p className="settings-field-error" role="alert">
            {validationError}
          </p>
        )}
      </div>

      <div className="settings-row settings-row-block">
        <div className="data-store-list-head">
          <span className="settings-row-label">
            {t('commandHistory.listLabel', { count: totalCount })}
          </span>
          <div className="data-store-list-actions">
            <input
              id={hostFilterInputId}
              className="input data-store-filter-input"
              type="text"
              placeholder={t('commandHistory.hostFilterPlaceholder')}
              aria-label={t('commandHistory.hostFilterPlaceholder')}
              value={hostFilterId}
              data-testid="command-history-host-filter"
              onChange={(event) => {
                setHostFilterId(event.target.value)
                setValidationError(null)
              }}
            />
            <button
              type="button"
              className="btn"
              disabled={busy}
              data-testid="command-history-filter-apply"
              onClick={() => {
                void loadAll(hostFilterId)
              }}
            >
              {t('commandHistory.filterApply')}
            </button>
            <button
              type="button"
              className="btn"
              disabled={blocked || busy || hostFilterId.trim() === ''}
              data-testid="command-history-clear-host"
              onClick={() => {
                if (!UUID_RE.test(hostFilterId.trim())) {
                  setValidationError(t('commandHistory.invalidHostId'))
                  return
                }
                setConfirmClearHostOpen(true)
              }}
            >
              {t('commandHistory.clearByHost')}
            </button>
            <button
              type="button"
              className="btn data-store-danger-btn"
              disabled={blocked || busy}
              data-testid="command-history-clear-all"
              onClick={() => setConfirmClearAllOpen(true)}
            >
              {t('commandHistory.clearAll')}
            </button>
          </div>
        </div>

        {loading ? (
          <p className="settings-status-line">{t('commandHistory.loading')}</p>
        ) : entries.length === 0 ? (
          <p className="settings-status-line" data-testid="command-history-empty">
            {t('commandHistory.empty')}
          </p>
        ) : (
          <ul className="data-store-entry-list" data-testid="command-history-list">
            {entries.map((entry) => (
              <li
                key={entry.id}
                className="data-store-entry-row"
                data-testid={`command-history-row-${entry.id}`}
              >
                <div className="data-store-entry-main">
                  <code className="data-store-entry-command">{entry.command}</code>
                  <span className="data-store-entry-meta">
                    {t(sourceLabelKey(entry.sourceKind))} · {formatTimestamp(entry.createdAtUnixMs)}
                  </span>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t('commandHistory.removeEntryAria')}
                  title={t('commandHistory.removeEntry')}
                  data-testid={`command-history-remove-${entry.id}`}
                  disabled={blocked || busy}
                  onClick={() => {
                    void handleRemoveEntry(entry.id)
                  }}
                >
                  <Trash2 size={14} strokeWidth={1.5} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <ConfirmDialog
        open={confirmResetOpen}
        title={t('commandHistory.resetConfirmTitle')}
        message={t('commandHistory.resetConfirmMessage')}
        confirmLabel={t('commandHistory.backupAndReset')}
        onCancel={() => setConfirmResetOpen(false)}
        onConfirm={() => {
          setConfirmResetOpen(false)
          void handleResetCorrupt()
        }}
      />

      <ConfirmDialog
        open={confirmClearHostOpen}
        title={t('commandHistory.clearHostConfirmTitle')}
        message={t('commandHistory.clearHostConfirmMessage')}
        confirmLabel={t('commandHistory.clearByHost')}
        onCancel={() => setConfirmClearHostOpen(false)}
        onConfirm={() => {
          setConfirmClearHostOpen(false)
          void handleClear(hostFilterId.trim())
        }}
      />

      <ConfirmDialog
        open={confirmClearAllOpen}
        title={t('commandHistory.clearAllConfirmTitle')}
        message={t('commandHistory.clearAllConfirmMessage')}
        confirmLabel={t('commandHistory.clearAll')}
        onCancel={() => setConfirmClearAllOpen(false)}
        onConfirm={() => {
          setConfirmClearAllOpen(false)
          void handleClear(null)
        }}
      />
    </section>
  )
}
