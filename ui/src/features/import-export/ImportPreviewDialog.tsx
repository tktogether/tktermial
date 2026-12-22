//! 主机与分组导入预览对话框（M2c B2-B2 Task 4）。
//!
//! - 固定顶栏（标题 + 关闭）、固定汇总/筛选/全局策略区、可滚动主体（支持 2000 条
//!   主机分批渲染与全量实时搜索过滤）、固定底栏（状态提示 + 取消 + 确认导入）；
//! - 严格遵循 SEC-1 耦合（D-IE-3 / F3 / F4 / F5 / F7）与 IE-R16 决策契约；
//! - `role="dialog"`、`aria-modal="true"`、`aria-labelledby`、`aria-live`；
//! - 焦点陷阱 + 关闭时焦点归还触发按钮（复用 `useModalFocusTrap`）；
//! - 提交中禁用防重入且 Escape 不关闭；非提交态 Escape/取消零副作用；
//! - 系统级 UpdateDialog (z=55) 打开期间让出焦点与 Escape。

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import OverlayBackdrop from '../../components/OverlayBackdrop'
import { isUpdatePromptOpen } from '../../components/updatePromptGuard'
import { useModalFocusTrap } from '../../components/useModalFocusTrap'
import { useUpdateStore } from '../update/updateStore'
import {
  PAYLOAD_PARSE_FAILED_PHRASE,
  buildCommitDecisions,
  createInitialRowStates,
  existingCredentialReasonKey,
  getEffectiveAllowedPolicies,
  importBookmarksCommit,
  importBookmarksPreview,
  parseImportExportError,
  resolveImportExportErrorKey,
  revealLatestImportBackup,
  type ExistingCredentialAction,
  type ImportBookmarkPreviewItem,
  type ImportCommitResult,
  type ImportConflictPolicy,
  type ImportPreview,
  type RowDecisionState,
} from './api'
import './ImportPreviewDialog.css'

const PAGE_SIZE = 200

type StatusFilter =
  | 'all'
  | 'new'
  | 'conflict'
  | 'ambiguous'
  | 'sec1'
  | 'locked_blocked'
  | 'host_owned_blocked'

export interface ImportPreviewDialogProps {
  open: boolean
  filePath: string
  preview: ImportPreview | null
  /** 可选覆盖层 z-index（例如在锁定态 VaultOverlay z=50 之上渲染时传 52，仍低于 UpdateDialog 55）。 */
  zIndex?: number
  onClose: () => void
  onPreviewUpdated: (preview: ImportPreview) => void
  onImported: (result: ImportCommitResult) => void
}

export default function ImportPreviewDialog({
  open,
  filePath,
  preview,
  zIndex,
  onClose,
  onPreviewUpdated,
  onImported,
}: ImportPreviewDialogProps) {
  if (!open || preview === null) return null
  return (
    <ImportPreviewDialogPanel
      filePath={filePath}
      preview={preview}
      zIndex={zIndex}
      onClose={onClose}
      onPreviewUpdated={onPreviewUpdated}
      onImported={onImported}
    />
  )
}

function ImportPreviewDialogPanel({
  filePath,
  preview,
  zIndex,
  onClose,
  onPreviewUpdated,
  onImported,
}: {
  filePath: string
  preview: ImportPreview
  zIndex?: number
  onClose: () => void
  onPreviewUpdated: (preview: ImportPreview) => void
  onImported: (result: ImportCommitResult) => void
}) {
  const { t } = useTranslation()
  const idSeed = useId()
  const titleId = `${idSeed}-title`
  const updatePromptOpen = useUpdateStore((state) => state.promptOpen)

  const panelRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const aliveRef = useRef(true)
  const submittingRef = useRef(false)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  })

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const [rowStates, setRowStates] = useState<Record<string, RowDecisionState>>(() =>
    createInitialRowStates(preview),
  )
  const [globalPolicy, setGlobalPolicy] = useState<'' | ImportConflictPolicy>('')
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE)
  const [submitting, setSubmitting] = useState(false)
  const [repreviewing, setRepreviewing] = useState(false)
  const [errorState, setErrorState] = useState<{
    code: string
    message: string
  } | null>(null)
  const [commitResult, setCommitResult] = useState<ImportCommitResult | null>(null)
  const [backupNotice, setBackupNotice] = useState<string | null>(null)
  const [backupError, setBackupError] = useState<string | null>(null)

  // Reset per-row decisions when a new preview snapshot arrives (e.g. after re-preview).
  const previewTokenRef = useRef(preview.previewToken)
  useEffect(() => {
    if (previewTokenRef.current !== preview.previewToken) {
      previewTokenRef.current = preview.previewToken
      setRowStates(createInitialRowStates(preview))
      setGlobalPolicy('')
      setErrorState(null)
      setCommitResult(null)
      setBackupNotice(null)
      setBackupError(null)
      setVisibleLimit(PAGE_SIZE)
    }
  }, [preview])

  useModalFocusTrap({
    open: !updatePromptOpen,
    panelRef,
    initialFocusRef: closeRef,
  })

  // Esc closes only when NOT submitting and no higher-priority overlay is open.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      if (isUpdatePromptOpen()) return
      if (submittingRef.current) {
        event.preventDefault()
        return
      }
      event.preventDefault()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
      event.stopPropagation()
    }
  }

  const groupPathById = useMemo(() => {
    const map = new Map<string, string>()
    for (const g of preview.groups) {
      map.set(g.importId, g.path.join(' / '))
    }
    return map
  }, [preview.groups])

  const { sec1BlockedCount, lockedOverwriteBlockedCount } = useMemo(() => {
    let sec1 = 0
    let locked = 0
    for (const item of preview.bookmarks) {
      if (item.existingCredentialStatus === 'host_owned_invalid') {
        sec1 += 1
      } else if (item.existingCredentialStatus === 'vault_locked') {
        locked += 1
      }
    }
    return { sec1BlockedCount: sec1, lockedOverwriteBlockedCount: locked }
  }, [preview.bookmarks])

  const filteredBookmarks = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return preview.bookmarks.filter((item) => {
      if (statusFilter === 'new' && item.existingStatus !== 'none') return false
      if (statusFilter === 'conflict' && item.existingStatus !== 'single') return false
      if (
        statusFilter === 'ambiguous' &&
        item.existingStatus !== 'ambiguous_existing_host'
      ) {
        return false
      }
      if (
        statusFilter === 'sec1' &&
        item.existingCredentialStatus !== 'host_owned_invalid'
      ) {
        return false
      }
      if (
        statusFilter === 'locked_blocked' &&
        item.existingCredentialStatus !== 'vault_locked'
      ) {
        return false
      }
      if (
        statusFilter === 'host_owned_blocked' &&
        item.credentialMatchStatus !== 'host_owned_blocked'
      ) {
        return false
      }
      if (needle === '') return true
      const groupPath = item.importGroupId ? (groupPathById.get(item.importGroupId) ?? '') : ''
      return (
        item.name.toLowerCase().includes(needle) ||
        item.host.toLowerCase().includes(needle) ||
        item.username.toLowerCase().includes(needle) ||
        groupPath.toLowerCase().includes(needle) ||
        (item.credentialName ?? '').toLowerCase().includes(needle)
      )
    })
  }, [groupPathById, preview.bookmarks, search, statusFilter])

  const visibleBookmarks = useMemo(
    () => filteredBookmarks.slice(0, visibleLimit),
    [filteredBookmarks, visibleLimit],
  )

  const formatErrorMessage = useCallback(
    (raw: unknown): { code: string; message: string } => {
      const parsed = parseImportExportError(raw)
      const { key, includeParsePhrase } = resolveImportExportErrorKey(parsed)
      const base = t(key)
      const message =
        includeParsePhrase && !base.includes(PAYLOAD_PARSE_FAILED_PHRASE)
          ? `${base} (${PAYLOAD_PARSE_FAILED_PHRASE})`
          : base
      return { code: parsed.code, message }
    },
    [t],
  )

  const updateRowState = useCallback(
    (importId: string, patch: Partial<RowDecisionState>): void => {
      setRowStates((prev) => {
        const current = prev[importId]
        if (current === undefined) return prev
        return { ...prev, [importId]: { ...current, ...patch } }
      })
      setErrorState(null)
    },
    [],
  )

  const applyGlobalPolicy = useCallback(
    (value: '' | ImportConflictPolicy): void => {
      setGlobalPolicy(value)
      if (value === '') return
      setRowStates((prev) => {
        const next: Record<string, RowDecisionState> = { ...prev }
        for (const item of preview.bookmarks) {
          const allowed = getEffectiveAllowedPolicies(item, preview.vaultState)
          if (!allowed.includes(value)) continue
          const cur = prev[item.importId]
          if (cur === undefined) continue
          next[item.importId] = { ...cur, policy: value }
        }
        return next
      })
      setErrorState(null)
    },
    [preview.bookmarks, preview.vaultState],
  )

  const handleRepreview = useCallback(async (): Promise<void> => {
    if (submittingRef.current || repreviewing) return
    setRepreviewing(true)
    setErrorState(null)
    try {
      const fresh = await importBookmarksPreview(filePath)
      if (!aliveRef.current) return
      setRowStates(createInitialRowStates(fresh))
      setGlobalPolicy('')
      setVisibleLimit(PAGE_SIZE)
      onPreviewUpdated(fresh)
    } catch (raw: unknown) {
      if (!aliveRef.current) return
      setErrorState(formatErrorMessage(raw))
    } finally {
      if (aliveRef.current) setRepreviewing(false)
    }
  }, [filePath, formatErrorMessage, onPreviewUpdated, repreviewing])

  const handleSubmit = useCallback(async (): Promise<void> => {
    if (submittingRef.current || commitResult !== null) return
    const { decisions, missingCandidateIds } = buildCommitDecisions(preview, rowStates)
    if (missingCandidateIds.length > 0) {
      setErrorState({
        code: 'invalid_credential_selection',
        message: t('importExport.missingCandidateSelection', {
          count: missingCandidateIds.length,
        }),
      })
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    setErrorState(null)
    try {
      const result = await importBookmarksCommit({
        path: filePath,
        previewToken: preview.previewToken,
        decisions,
      })
      if (!aliveRef.current) return
      setCommitResult(result)
      onImported(result)
    } catch (raw: unknown) {
      if (!aliveRef.current) return
      setErrorState(formatErrorMessage(raw))
    } finally {
      submittingRef.current = false
      if (aliveRef.current) setSubmitting(false)
    }
  }, [commitResult, filePath, formatErrorMessage, onImported, preview, rowStates, t])

  const handleRevealBackup = useCallback(async (): Promise<void> => {
    setBackupNotice(null)
    setBackupError(null)
    try {
      const res = await revealLatestImportBackup(commitResult?.backupFile ?? null)
      if (!aliveRef.current) return
      if (res.status === 'empty') {
        setBackupNotice(t('importExport.backupNone'))
      } else {
        setBackupNotice(t('importExport.backupRevealed', { name: res.backup.name }))
      }
    } catch {
      if (!aliveRef.current) return
      setBackupError(t('importExport.backupRevealFailed'))
    }
  }, [commitResult, t])

  const isLocked = preview.vaultState !== 'unlocked'
  const { summary } = preview

  return (
    <OverlayBackdrop
      zIndex={zIndex}
      locked={submitting}
      onCancel={() => {
        if (!submittingRef.current) onClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="overlay-panel import-preview-dialog"
        data-testid="import-preview-dialog"
        onKeyDown={onPanelKeyDown}
      >
        <header className="import-preview-header">
          <div className="import-preview-title-wrap">
            <h2 className="import-preview-title" id={titleId}>
              {t(
                commitResult !== null
                  ? 'importExport.resultTitle'
                  : 'importExport.previewTitle',
              )}
            </h2>
            <span className="import-preview-subtitle">
              {t('importExport.previewMeta', {
                version: preview.schemaVersion,
                exportedAt: preview.exportedAt,
              })}
            </span>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="import-preview-close"
            data-testid="import-close-btn"
            aria-label={t('importExport.close')}
            disabled={submitting}
            onClick={() => {
              if (!submittingRef.current) onClose()
            }}
          >
            <X size={18} strokeWidth={1.5} />
          </button>
        </header>

        {commitResult === null && (
          <div className="import-preview-controls">
            <div
              className="import-preview-summary"
              data-testid="import-preview-summary"
              aria-live="polite"
            >
              <span className="import-summary-chip">
                {t('importExport.summaryVersion', { version: preview.schemaVersion })}
              </span>
              <span className="import-summary-chip">
                {t('importExport.summaryGroups', {
                  total: summary.groupsTotal,
                  created: summary.groupsCreated,
                  reused: summary.groupsReused,
                  ambiguous: summary.groupsAmbiguous,
                  invalid: summary.existingInvalidGroups,
                })}
              </span>
              <span className="import-summary-chip">
                {t('importExport.summaryHosts', {
                  total: summary.bookmarksTotal,
                  created: summary.bookmarksNew,
                  conflict: summary.bookmarksConflict,
                })}
              </span>
              <span className="import-summary-chip">
                {t('importExport.summaryTunnels', { count: summary.tunnelsTotal })}
              </span>
              <span className="import-summary-chip is-ok">
                {t('importExport.summaryCreds', {
                  matched: summary.credentialsMatched,
                  unmatched: summary.credentialsUnmatched,
                  ambiguous: summary.credentialsAmbiguous,
                  blocked: summary.credentialsHostOwnedBlocked,
                })}
              </span>
              {summary.bookmarksAmbiguousExisting > 0 && (
                <span className="import-summary-chip is-warn">
                  {t('importExport.summaryAmbiguousHosts', {
                    count: summary.bookmarksAmbiguousExisting,
                  })}
                </span>
              )}
              {lockedOverwriteBlockedCount > 0 && (
                <span className="import-summary-chip is-warn">
                  {t('importExport.summaryLockedOverwriteBlocked', {
                    count: lockedOverwriteBlockedCount,
                  })}
                </span>
              )}
              {(sec1BlockedCount > 0 || lockedOverwriteBlockedCount > 0) && (
                <span
                  className={
                    sec1BlockedCount > 0
                      ? 'import-summary-chip is-danger'
                      : 'import-summary-chip'
                  }
                >
                  {t('importExport.summarySec1Blocked', {
                    count: sec1BlockedCount,
                  })}
                </span>
              )}
            </div>

            {isLocked && (
              <p className="import-locked-banner" role="note">
                {t('importExport.vaultLockedNotice')}
              </p>
            )}

            <div className="import-preview-filter-bar">
              <input
                type="search"
                className="input import-search-input"
                data-testid="import-search-input"
                aria-label={t('importExport.searchPlaceholder')}
                placeholder={t('importExport.searchPlaceholder')}
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value)
                  setVisibleLimit(PAGE_SIZE)
                }}
              />
              <label className="import-control-group">
                <span>{t('importExport.filterStatusLabel')}</span>
                <select
                  className="import-select"
                  data-testid="import-status-filter"
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value as StatusFilter)
                    setVisibleLimit(PAGE_SIZE)
                  }}
                >
                  <option value="all">{t('importExport.filterAll')}</option>
                  <option value="new">{t('importExport.filterNew')}</option>
                  <option value="conflict">{t('importExport.filterConflict')}</option>
                  <option value="ambiguous">{t('importExport.filterAmbiguous')}</option>
                  <option value="sec1">{t('importExport.filterSec1')}</option>
                  {(isLocked || lockedOverwriteBlockedCount > 0) && (
                    <option value="locked_blocked">
                      {t('importExport.filterLockedBlocked')}
                    </option>
                  )}
                  <option value="host_owned_blocked">
                    {t('importExport.filterHostOwnedBlocked')}
                  </option>
                </select>
              </label>
              <label className="import-control-group">
                <span>{t('importExport.globalPolicyLabel')}</span>
                <select
                  className="import-select"
                  data-testid="import-global-policy"
                  value={globalPolicy}
                  disabled={submitting}
                  onChange={(e) =>
                    applyGlobalPolicy(e.target.value as '' | ImportConflictPolicy)
                  }
                >
                  <option value="">{t('importExport.globalPolicyKeepRow')}</option>
                  <option value="skip">{t('importExport.policySkip')}</option>
                  <option value="keep_both">{t('importExport.policyKeepBoth')}</option>
                  <option value="overwrite" disabled={isLocked}>
                    {t('importExport.policyOverwrite')}
                  </option>
                </select>
              </label>
              <span className="import-filter-count" data-testid="import-filter-count">
                {t('importExport.filterCount', {
                  shown: filteredBookmarks.length,
                  total: preview.bookmarks.length,
                })}
              </span>
            </div>
          </div>
        )}

        {errorState !== null && (
          <div
            className="import-preview-error"
            role="alert"
            aria-live="assertive"
            data-testid="import-preview-error"
          >
            <span className="import-preview-error-text">{errorState.message}</span>
            {errorState.code === 'preview_stale' && (
              <button
                type="button"
                className="btn import-export-notice-action"
                data-testid="import-repreview-btn"
                disabled={repreviewing || submitting}
                onClick={() => void handleRepreview()}
              >
                {repreviewing
                  ? t('importExport.repreviewing')
                  : t('importExport.repreview')}
              </button>
            )}
          </div>
        )}

        <div className="import-preview-body" data-testid="import-preview-body">
          {commitResult !== null ? (
            <div
              className="import-commit-result"
              data-testid="import-commit-result"
              role="status"
              aria-live="polite"
            >
              <h3 className="import-commit-result-title">
                {t('importExport.commitSuccessTitle')}
              </h3>
              <div className="import-commit-result-grid">
                <span className="import-summary-chip">
                  {t('importExport.resultGroups', {
                    created: commitResult.groupsCreated,
                    reused: commitResult.groupsReused,
                  })}
                </span>
                <span className="import-summary-chip">
                  {t('importExport.resultHostsCreated', {
                    count: commitResult.bookmarksCreated,
                  })}
                </span>
                <span className="import-summary-chip">
                  {t('importExport.resultHostsOverwritten', {
                    count: commitResult.bookmarksOverwritten,
                  })}
                </span>
                <span className="import-summary-chip">
                  {t('importExport.resultHostsStripped', {
                    count: commitResult.bookmarksStripped,
                  })}
                </span>
                <span className="import-summary-chip">
                  {t('importExport.resultHostsSkipped', {
                    count: commitResult.bookmarksSkipped,
                  })}
                </span>
                <span className="import-summary-chip">
                  {t('importExport.resultTunnels', {
                    count: commitResult.tunnelsImported,
                  })}
                </span>
                <span className="import-summary-chip">
                  {t('importExport.resultCreds', {
                    matched: commitResult.credentialsMatched,
                    unmatched: commitResult.credentialsUnmatched,
                    blocked: commitResult.credentialsHostOwnedBlocked,
                  })}
                </span>
              </div>
              {commitResult.bookmarksStripped > 0 && (
                <p className="import-row-note">
                  {t('importExport.resultStrippedHint')}
                </p>
              )}
              <div className="import-commit-backup-row">
                <span>
                  {commitResult.backupFile !== null
                    ? t('importExport.resultBackupFile', {
                        file: commitResult.backupFile,
                      })
                    : t('importExport.resultNoBackup')}
                </span>
                <button
                  type="button"
                  className="btn import-export-notice-action"
                  data-testid="import-result-reveal-backup"
                  onClick={() => void handleRevealBackup()}
                >
                  {t('importExport.revealBackup')}
                </button>
              </div>
              {backupNotice !== null && (
                <p className="import-row-note" role="status">
                  {backupNotice}
                </p>
              )}
              {backupError !== null && (
                <p className="import-row-note is-danger" role="alert">
                  {backupError}
                </p>
              )}
            </div>
          ) : visibleBookmarks.length === 0 ? (
            <p className="import-empty-state">{t('importExport.emptyFilter')}</p>
          ) : (
            <>
              {visibleBookmarks.map((item) => (
                <ImportPreviewRow
                  key={item.importId}
                  item={item}
                  vaultState={preview.vaultState}
                  groupPath={
                    item.importGroupId ? (groupPathById.get(item.importGroupId) ?? '') : ''
                  }
                  state={
                    rowStates[item.importId] ?? {
                      policy: item.defaultPolicy,
                      credentialAction: item.defaultCredentialAction,
                      selectedCredentialId: '',
                    }
                  }
                  disabled={submitting}
                  onChange={(patch) => updateRowState(item.importId, patch)}
                />
              ))}
              {filteredBookmarks.length > visibleBookmarks.length && (
                <button
                  type="button"
                  className="btn import-load-more"
                  data-testid="import-load-more"
                  onClick={() => setVisibleLimit((prev) => prev + PAGE_SIZE)}
                >
                  {t('importExport.loadMore', {
                    shown: visibleBookmarks.length,
                    total: filteredBookmarks.length,
                  })}
                </button>
              )}
            </>
          )}
        </div>

        <footer
          className="import-preview-footer"
          data-testid="import-preview-footer"
        >
          <span className="import-preview-footer-status" aria-live="polite">
            {commitResult !== null
              ? t('importExport.footerDone')
              : submitting
                ? t('importExport.submitting')
                : t('importExport.footerHint')}
          </span>
          <div className="import-preview-footer-actions">
            {commitResult !== null ? (
              <button
                type="button"
                className="btn btn-primary"
                data-testid="import-done-btn"
                onClick={onClose}
              >
                {t('importExport.done')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn"
                  data-testid="import-cancel-btn"
                  disabled={submitting}
                  onClick={() => {
                    if (!submittingRef.current) onClose()
                  }}
                >
                  {t('importExport.cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="import-confirm-btn"
                  disabled={submitting || repreviewing}
                  onClick={() => void handleSubmit()}
                >
                  {submitting
                    ? t('importExport.submitting')
                    : t('importExport.confirmImport')}
                </button>
              </>
            )}
          </div>
        </footer>
      </div>
    </OverlayBackdrop>
  )
}

function ImportPreviewRow({
  item,
  vaultState,
  groupPath,
  state,
  disabled,
  onChange,
}: {
  item: ImportBookmarkPreviewItem
  vaultState: ImportPreview['vaultState']
  groupPath: string
  state: RowDecisionState
  disabled: boolean
  onChange: (patch: Partial<RowDecisionState>) => void
}) {
  const { t } = useTranslation()
  const allowed = getEffectiveAllowedPolicies(item, vaultState)
  const isSec1Blocked = item.existingCredentialStatus === 'host_owned_invalid'
  const isLockedOverwriteBlocked = item.existingCredentialStatus === 'vault_locked'
  const isAmbiguousHost = item.existingStatus === 'ambiguous_existing_host'
  const isConflict = item.existingStatus !== 'none'
  const showCredAction =
    state.policy === 'overwrite' &&
    item.existingStatus === 'single' &&
    (item.existingCredentialStatus === 'shared' ||
      item.existingCredentialStatus === 'host_owned_valid' ||
      item.existingCredentialStatus === 'none')
  const showCandidatePicker =
    item.credentialMatchStatus === 'ambiguous' &&
    ((item.existingStatus === 'none' && state.policy === 'keep_both') ||
      (state.policy === 'keep_both' && isConflict) ||
      (state.policy === 'overwrite' && state.credentialAction === 'use_import'))

  const policyOptions: { value: ImportConflictPolicy; label: string }[] = [
    { value: 'skip', label: t('importExport.policySkip') },
    { value: 'keep_both', label: t('importExport.policyKeepBoth') },
    ...(item.existingStatus === 'single'
      ? [
          {
            value: 'overwrite' as const,
            label: t('importExport.policyOverwrite'),
          },
        ]
      : []),
    ...(isSec1Blocked
      ? [
          {
            value: 'overwrite_strip_credential' as const,
            label: t('importExport.policyOverwriteStrip'),
          },
        ]
      : []),
  ]

  const rowClass = isSec1Blocked
    ? 'import-row is-blocked'
    : isConflict
      ? 'import-row is-conflict'
      : 'import-row'

  const existingCredActionLabel = (action: ExistingCredentialAction): string => {
    if (action === 'keep_existing') {
      if (item.existingCredentialStatus === 'host_owned_valid') {
        return t('importExport.credActionKeepHostOwned')
      }
      if (item.existingCredentialStatus === 'none') {
        return t('importExport.credActionKeepNone')
      }
      return t('importExport.credActionKeepShared')
    }
    if (action === 'use_import') return t('importExport.credActionUseImport')
    return t('importExport.credActionStrip')
  }

  return (
    <div className={rowClass} data-testid={`import-row-${item.importId}`}>
      <div className="import-row-main">
        <div className="import-row-identity">
          <span className="import-row-name">{item.name}</span>
          <span className="import-row-target">
            {item.username}@{item.host}:{item.port}
            {groupPath !== '' ? ` · ${groupPath}` : ''}
            {item.tunnelCount > 0
              ? ` · ${t('importExport.rowTunnels', { count: item.tunnelCount })}`
              : ''}
          </span>
        </div>
        <div className="import-row-badges">
          {item.existingStatus === 'none' && (
            <span className="import-badge is-ok">{t('importExport.badgeNew')}</span>
          )}
          {item.existingStatus === 'single' && (
            <span className="import-badge is-warn">
              {t('importExport.badgeConflict')}
            </span>
          )}
          {isAmbiguousHost && (
            <span className="import-badge is-warn">
              {t('importExport.badgeAmbiguousHost', {
                count: item.existingMatchCount,
              })}
            </span>
          )}
          {isSec1Blocked && (
            <span className="import-badge is-danger">
              {t('importExport.badgeSec1Blocked')}
            </span>
          )}
          {isLockedOverwriteBlocked && (
            <span className="import-badge is-warn">
              {t('importExport.badgeLockedOverwriteBlocked')}
            </span>
          )}
          {item.credentialMatchStatus === 'matched' && (
            <span className="import-badge is-ok">
              {t('importExport.badgeCredMatched')}
            </span>
          )}
          {item.credentialMatchStatus === 'unmatched' && (
            <span className="import-badge is-warn">
              {t('importExport.badgeCredUnmatched')}
            </span>
          )}
          {item.credentialMatchStatus === 'ambiguous' && (
            <span className="import-badge is-warn">
              {t('importExport.badgeCredAmbiguous')}
            </span>
          )}
          {item.credentialMatchStatus === 'host_owned_blocked' && (
            <span className="import-badge is-danger">
              {t('importExport.badgeCredHostOwnedBlocked')}
            </span>
          )}
        </div>
      </div>

      <div className="import-row-controls">
        <label className="import-control-group">
          <span>
            {t(
              isConflict
                ? 'importExport.policyLabel'
                : 'importExport.importActionLabel',
            )}
          </span>
          <select
            className="import-select"
            value={state.policy}
            disabled={disabled}
            onChange={(e) => {
              const nextPolicy = e.target.value as ImportConflictPolicy
              onChange({ policy: nextPolicy })
            }}
          >
            {policyOptions.map((opt) => (
              <option
                key={opt.value}
                value={opt.value}
                disabled={!allowed.includes(opt.value)}
              >
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        {showCredAction && (
          <label className="import-control-group">
            <span>{t('importExport.credActionLabel')}</span>
            <select
              className="import-select"
              value={state.credentialAction}
              disabled={disabled}
              onChange={(e) => {
                const nextAction = e.target.value as ExistingCredentialAction
                onChange({
                  credentialAction: nextAction,
                  ...(nextAction !== 'use_import' ? { selectedCredentialId: '' } : {}),
                })
              }}
            >
              {(item.existingCredentialStatus === 'shared' ||
                item.existingCredentialStatus === 'host_owned_valid' ||
                item.existingCredentialStatus === 'none') && (
                <option value="keep_existing">
                  {existingCredActionLabel('keep_existing')}
                </option>
              )}
              {(item.credentialMatchStatus === 'matched' ||
                item.credentialMatchStatus === 'ambiguous') && (
                <option value="use_import">
                  {existingCredActionLabel('use_import')}
                </option>
              )}
              <option value="strip">{existingCredActionLabel('strip')}</option>
            </select>
          </label>
        )}

        {showCandidatePicker && (
          <label className="import-control-group">
            <span>{t('importExport.candidateLabel')}</span>
            <select
              className="import-select"
              value={state.selectedCredentialId}
              disabled={disabled}
              onChange={(e) => onChange({ selectedCredentialId: e.target.value })}
            >
              <option value="">{t('importExport.candidateEmpty')}</option>
              {item.credentialCandidates.map((cand) => (
                <option key={cand.id} value={cand.id}>
                  {cand.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {isSec1Blocked && (
        <p className="import-row-note is-danger">
          {t('importExport.sec1RowWarning', {
            reason: t(existingCredentialReasonKey(item.existingCredentialReason)),
          })}
        </p>
      )}
      {item.credentialMatchStatus === 'host_owned_blocked' && (
        <p className="import-row-note is-danger">
          {t('importExport.hostOwnedBlockedHint')}
        </p>
      )}
      {isAmbiguousHost && (
        <p className="import-row-note">
          {t('importExport.ambiguousHostHint')}
        </p>
      )}
    </div>
  )
}
