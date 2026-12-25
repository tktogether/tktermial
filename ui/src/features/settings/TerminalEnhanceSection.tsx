//! M3 B6（M3b-3）设置页「终端增强」分区（独立组件，嵌入 `SettingsDialog`）。
//!
//! 覆盖三块：
//! 1. Shell 集成片段（bash/zsh/fish/PowerShell 只读可复制，零自动修改远端文件）；
//! 2. 会话日志（默认关闭/诚实隐私提示/50 MiB 说明/「在资源管理器中显示日志目录」/列表与 ConfirmDialog 删除）；
//! 3. 自定义高亮规则 CRUD（最多 64 条 × 128 字符、`preset` 6 档语义色预览、`match_mode`、大小写、
//!    损坏/未来版本 fail-closed 告警横幅 + 二次确认备份重置 + 显示 `backupPath` 文件名与定位按钮）。

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { appDataDir } from '@tauri-apps/api/path'
import { Copy, FolderOpen, Plus, RotateCcw, Trash2 } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import { APP_LOCK_UI_CLOSE_EVENT, isAppLockedError } from '../appLock/api'
import { useAppLockStore } from '../appLock/appLockStore'
import { useTheme } from '../../theme/theme-utils'
import { writeClipboardText } from '../terminal/clipboard'
import {
  SHELL_INTEGRATION_SNIPPETS,
  type ShellSnippetKind,
} from '../terminal/shellIntegration'
import {
  HIGHLIGHT_PRESETS,
  MAX_HIGHLIGHT_RULES,
  MAX_NAME_CHARS,
  MAX_PATTERN_CHARS,
  normalizeWildcardPattern,
  validateHighlightRule,
  type HighlightMatchMode,
  type HighlightPreset,
  type HighlightRule,
  type RuleValidationIssue,
} from '../terminal/highlightMatcher'
import {
  VERIFIED_HIGHLIGHT_PALETTE,
  detectHighlightTheme,
  resolveHighlightPalette,
  type HighlightColorPair,
} from '../terminal/highlightRenderer'
import {
  highlightErrorMessageKey,
  isHighlightBlockedState,
  useHighlightStore,
} from '../terminal/highlightStore'
import {
  formatLogBytes,
  revealLocalPath,
  sessionLogErrorMessageKey,
} from '../sessionLog/api'
import { useSessionLogStore } from '../sessionLog/sessionLogStore'
import {
  clearAllSessionRestoreSnapshots,
  deleteSessionRestoreSnapshot,
  getSessionRestoreConfig,
  isSessionRestoreBlockedConfigState,
  loadSessionRestoreSnapshot,
  parseSessionRestoreErrorCode,
  resetSessionRestoreConfig,
  sessionRestoreErrorMessageKey,
  setSessionRestoreEnabled,
  type SessionRestoreConfigLoadState,
  type SessionRestoreErrorCode,
  type SessionRestoreMetaDto,
} from '../sessionRestore/api'
import { useSessionRestoreStore } from '../sessionRestore/sessionRestoreStore'
import { useWorkspace } from '../../stores/workspace'

function validationMessageKey(issue: RuleValidationIssue): string {
  switch (issue) {
    case 'name_empty':
      return 'highlight.valNameEmpty'
    case 'name_too_long':
      return 'highlight.valNameTooLong'
    case 'name_forbidden':
      return 'highlight.valNameForbidden'
    case 'pattern_empty':
      return 'highlight.valPatternEmpty'
    case 'pattern_too_long':
      return 'highlight.valPatternTooLong'
    case 'pattern_forbidden':
      return 'highlight.valPatternForbidden'
    case 'invalid_wildcard_escape':
      return 'highlight.valInvalidEscape'
  }
}

function presetLabelKey(preset: HighlightPreset): string {
  switch (preset) {
    case 'info':
      return 'highlight.presetInfo'
    case 'success':
      return 'highlight.presetSuccess'
    case 'warning':
      return 'highlight.presetWarning'
    case 'danger':
      return 'highlight.presetDanger'
    case 'accent':
      return 'highlight.presetAccent'
    case 'muted':
      return 'highlight.presetMuted'
  }
}

function fileNameOf(fullPath: string): string {
  const parts = fullPath.split(/[\\/]/)
  return parts[parts.length - 1] || fullPath
}

function formatRestoreTimestamp(unixMs: number): string {
  if (!Number.isFinite(unixMs) || unixMs <= 0) return '—'
  try {
    return new Date(unixMs).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(unixMs)
  }
}

function parentDirOf(fullPath: string): string | null {
  const trimmed = fullPath.replace(/[\\/]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  if (idx <= 0) return null
  const parent = trimmed.slice(0, idx)
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`
  return parent
}

function generateRuleId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return '00000000-0000-4000-8000-' + Math.random().toString(16).slice(2, 14).padEnd(12, '0')
}

export default function TerminalEnhanceSection() {
  const { t } = useTranslation()
  const { theme } = useTheme()
  const idSeed = useId()
  const titleId = 'settings-section-terminalEnhance-title'

  // —— 1. Shell 集成片段 ——
  const [selectedShell, setSelectedShell] = useState<ShellSnippetKind>('bash')
  const [snippetCopied, setSnippetCopied] = useState(false)
  const currentSnippet =
    SHELL_INTEGRATION_SNIPPETS.find((s) => s.id === selectedShell) ??
    SHELL_INTEGRATION_SNIPPETS[0]

  // —— 2. 会话日志 ——
  const logFiles = useSessionLogStore((s) => s.files)
  const logDirPath = useSessionLogStore((s) => s.logDirPath)
  const logListLoading = useSessionLogStore((s) => s.listLoading)
  const logListError = useSessionLogStore((s) => s.listError)
  const logRevealError = useSessionLogStore((s) => s.revealError)
  const loadLogFiles = useSessionLogStore((s) => s.loadFiles)
  const deleteLogFile = useSessionLogStore((s) => s.deleteFile)
  const revealLogDir = useSessionLogStore((s) => s.revealLogDir)
  const [pendingDeleteLog, setPendingDeleteLog] = useState<string | null>(null)

  // —— 3. 自定义高亮规则 ——
  const highlightLoadState = useHighlightStore((s) => s.loadState)
  const highlightRules = useHighlightStore((s) => s.rules)
  const highlightBackupPath = useHighlightStore((s) => s.backupPath)
  const highlightLoading = useHighlightStore((s) => s.loading)
  const highlightSaving = useHighlightStore((s) => s.saving)
  const highlightErrorCode = useHighlightStore((s) => s.errorCode)
  const loadHighlightRules = useHighlightStore((s) => s.loadRules)
  const saveHighlightRules = useHighlightStore((s) => s.saveRules)
  const resetHighlightRules = useHighlightStore((s) => s.resetRules)

  const [formOpen, setFormOpen] = useState(false)
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null)
  const [draftName, setDraftName] = useState('')
  const [draftPattern, setDraftPattern] = useState('')
  const [draftMatchMode, setDraftMatchMode] = useState<HighlightMatchMode>('literal')
  const [draftPreset, setDraftPreset] = useState<HighlightPreset>('warning')
  const [draftCaseSensitive, setDraftCaseSensitive] = useState(false)
  const [draftError, setDraftError] = useState<string | null>(null)
  const [confirmResetOpen, setConfirmResetOpen] = useState(false)
  const [backupRevealError, setBackupRevealError] = useState(false)
  const [configRevealError, setConfigRevealError] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // —— 4. 会话恢复 ——
  const [restorePersistEnabled, setRestorePersistEnabled] = useState(false)
  const [restoreConfigState, setRestoreConfigState] =
    useState<SessionRestoreConfigLoadState>('missing')
  const [restoreSnapshots, setRestoreSnapshots] = useState<SessionRestoreMetaDto[]>([])
  const [restoreSkippedCorrupt, setRestoreSkippedCorrupt] = useState(0)
  const [restoreDirPath, setRestoreDirPath] = useState<string | null>(null)
  const [restoreLoading, setRestoreLoading] = useState(false)
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [restoreErrorCode, setRestoreErrorCode] =
    useState<SessionRestoreErrorCode | null>(null)
  const [restoreRevealError, setRestoreRevealError] = useState(false)
  const [restoreBackupPath, setRestoreBackupPath] = useState<string | null>(null)
  const [restoreNoticeKey, setRestoreNoticeKey] = useState<string | null>(null)
  const [confirmRestoreResetOpen, setConfirmRestoreResetOpen] = useState(false)
  const [confirmRestoreClearAllOpen, setConfirmRestoreClearAllOpen] = useState(false)
  const [pendingDeleteSnapshot, setPendingDeleteSnapshot] =
    useState<SessionRestoreMetaDto | null>(null)
  const restoreBlocked = isSessionRestoreBlockedConfigState(restoreConfigState)

  const highlightBlocked = isHighlightBlockedState(highlightLoadState)

  const loadRestoreConfig = async (): Promise<void> => {
    if (useAppLockStore.getState().status?.locked === true) return
    const epoch = useSessionRestoreStore.getState().lockEpoch
    setRestoreLoading(true)
    setRestoreErrorCode(null)
    try {
      const dto = await getSessionRestoreConfig()
      if (
        useAppLockStore.getState().status?.locked === true ||
        useSessionRestoreStore.getState().lockEpoch !== epoch
      ) {
        return
      }
      if (!dto || typeof dto !== 'object') {
        setRestoreLoading(false)
        return
      }
      setRestorePersistEnabled(dto.persistEnabled === true)
      setRestoreConfigState(dto.configState)
      setRestoreSnapshots(Array.isArray(dto.snapshots) ? dto.snapshots : [])
      setRestoreSkippedCorrupt(
        typeof dto.skippedCorruptCount === 'number' ? dto.skippedCorruptCount : 0,
      )
      setRestoreDirPath(typeof dto.dirPath === 'string' ? dto.dirPath : null)
      useSessionRestoreStore
        .getState()
        .setPersistCache(dto.persistEnabled === true, dto.configState)
      setRestoreLoading(false)
    } catch (error) {
      if (
        useAppLockStore.getState().status?.locked === true ||
        useSessionRestoreStore.getState().lockEpoch !== epoch
      ) {
        return
      }
      setRestoreLoading(false)
      if (isAppLockedError(error)) return
      setRestoreErrorCode(parseSessionRestoreErrorCode(error))
    }
  }

  // 异步初始加载（使用 microtask 规避 react/set-state-in-effect 告警）。
  useEffect(() => {
    let active = true
    void Promise.resolve().then(() => {
      if (!active) return
      void loadLogFiles()
      void loadHighlightRules()
      void loadRestoreConfig()
    })
    return () => {
      active = false
    }
  }, [loadLogFiles, loadHighlightRules])

  // 锁屏事件立即收起草稿表单与确认对话框。
  useEffect(() => {
    const onLockClose = (): void => {
      setFormOpen(false)
      setEditingRuleId(null)
      setDraftName('')
      setDraftPattern('')
      setDraftError(null)
      setPendingDeleteLog(null)
      setConfirmResetOpen(false)
      setBackupRevealError(false)
      setConfigRevealError(false)
      setRestorePersistEnabled(false)
      setRestoreConfigState('missing')
      setRestoreDirPath(null)
      setRestoreSnapshots([])
      setRestoreSkippedCorrupt(0)
      setRestoreBackupPath(null)
      setRestoreErrorCode(null)
      setRestoreRevealError(false)
      setRestoreNoticeKey(null)
      setConfirmRestoreResetOpen(false)
      setConfirmRestoreClearAllOpen(false)
      setPendingDeleteSnapshot(null)
    }
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
    return () => {
      window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, onLockClose)
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const openNewRuleForm = (): void => {
    setEditingRuleId(null)
    setDraftName('')
    setDraftPattern('')
    setDraftMatchMode('literal')
    setDraftPreset('warning')
    setDraftCaseSensitive(false)
    setDraftError(null)
    setFormOpen(true)
  }

  const openEditRuleForm = (rule: HighlightRule): void => {
    setEditingRuleId(rule.id)
    setDraftName(rule.name)
    setDraftPattern(rule.pattern)
    setDraftMatchMode(rule.match_mode)
    setDraftPreset(rule.preset)
    setDraftCaseSensitive(rule.case_sensitive)
    setDraftError(null)
    setFormOpen(true)
  }

  const closeRuleForm = (): void => {
    setFormOpen(false)
    setEditingRuleId(null)
    setDraftError(null)
  }

  const handleSubmitRule = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (highlightBlocked || highlightSaving) return
    const issue = validateHighlightRule({
      name: draftName,
      pattern: draftPattern,
      match_mode: draftMatchMode,
    })
    if (issue !== null) {
      setDraftError(t(validationMessageKey(issue)))
      return
    }
    const normalizedPattern =
      draftMatchMode === 'wildcard'
        ? normalizeWildcardPattern(draftPattern)
        : draftPattern
    if (normalizedPattern === null) {
      setDraftError(t('highlight.valInvalidEscape'))
      return
    }

    const existing =
      editingRuleId !== null ? highlightRules.find((r) => r.id === editingRuleId) : undefined
    const nextRule: HighlightRule = {
      id: existing?.id ?? generateRuleId(),
      name: draftName.trim(),
      pattern: normalizedPattern,
      match_mode: draftMatchMode,
      preset: draftPreset,
      case_sensitive: draftCaseSensitive,
      enabled: existing?.enabled ?? true,
    }
    const nextRules =
      existing !== undefined
        ? highlightRules.map((r) => (r.id === existing.id ? nextRule : r))
        : [...highlightRules, nextRule]

    if (nextRules.length > MAX_HIGHLIGHT_RULES) {
      setDraftError(t('highlight.errTooManyRules'))
      return
    }

    setDraftError(null)
    const ok = await saveHighlightRules(nextRules)
    if (ok) {
      closeRuleForm()
    }
  }

  const handleToggleRule = async (rule: HighlightRule): Promise<void> => {
    if (highlightBlocked || highlightSaving) return
    const nextRules = highlightRules.map((r) =>
      r.id === rule.id ? { ...r, enabled: !r.enabled } : r,
    )
    await saveHighlightRules(nextRules)
  }

  const handleDeleteRule = async (id: string): Promise<void> => {
    if (highlightBlocked || highlightSaving) return
    const nextRules = highlightRules.filter((r) => r.id !== id)
    await saveHighlightRules(nextRules)
  }

  const handleRevealBackup = async (): Promise<void> => {
    if (!highlightBackupPath) return
    setBackupRevealError(false)
    try {
      await revealLocalPath(highlightBackupPath)
    } catch (error) {
      if (!isAppLockedError(error)) {
        setBackupRevealError(true)
      }
    }
  }

  const handleRevealConfigDir = async (): Promise<void> => {
    setConfigRevealError(false)
    let targetDir: string | null =
      highlightBackupPath !== null ? parentDirOf(highlightBackupPath) : null
    if (targetDir === null) {
      try {
        const resolved = await appDataDir()
        if (typeof resolved === 'string' && resolved.trim().length > 0) {
          targetDir = resolved
        }
      } catch {
        // 非 Tauri 测试环境或路径 API 不可用时，回退至会话日志目录父级。
      }
    }
    if (targetDir === null) {
      const logDir = useSessionLogStore.getState().logDirPath ?? (await loadLogFiles())
      if (logDir !== null) {
        targetDir = parentDirOf(logDir)
      }
    }
    if (targetDir === null) {
      setConfigRevealError(true)
      return
    }
    try {
      await revealLocalPath(targetDir)
    } catch (error) {
      if (!isAppLockedError(error)) {
        setConfigRevealError(true)
      }
    }
  }

  const handleToggleRestorePersist = async (next: boolean): Promise<void> => {
    if (restoreBlocked || restoreBusy) return
    if (useAppLockStore.getState().status?.locked === true) return
    const epoch = useSessionRestoreStore.getState().lockEpoch
    setRestoreBusy(true)
    setRestoreErrorCode(null)
    setRestoreNoticeKey(null)
    try {
      const dto = await setSessionRestoreEnabled(next)
      if (
        useAppLockStore.getState().status?.locked === true ||
        useSessionRestoreStore.getState().lockEpoch !== epoch
      ) {
        return
      }
      setRestorePersistEnabled(dto.persistEnabled === true)
      setRestoreConfigState(dto.configState)
      setRestoreSnapshots(Array.isArray(dto.snapshots) ? dto.snapshots : [])
      setRestoreSkippedCorrupt(dto.skippedCorruptCount ?? 0)
      setRestoreDirPath(dto.dirPath)
      useSessionRestoreStore
        .getState()
        .setPersistCache(dto.persistEnabled === true, dto.configState)
    } catch (error) {
      if (
        useAppLockStore.getState().status?.locked === true ||
        useSessionRestoreStore.getState().lockEpoch !== epoch
      ) {
        return
      }
      if (!isAppLockedError(error)) {
        const code = parseSessionRestoreErrorCode(error)
        setRestoreErrorCode(code)
        if (code === 'config_corrupt') {
          setRestoreConfigState('corrupt')
        }
      }
    } finally {
      if (useSessionRestoreStore.getState().lockEpoch === epoch) {
        setRestoreBusy(false)
      }
    }
  }

  const handleResetRestoreConfig = async (): Promise<void> => {
    if (restoreBusy) return
    if (useAppLockStore.getState().status?.locked === true) return
    const epoch = useSessionRestoreStore.getState().lockEpoch
    setRestoreBusy(true)
    setRestoreErrorCode(null)
    setRestoreNoticeKey(null)
    try {
      const res = await resetSessionRestoreConfig()
      if (
        useAppLockStore.getState().status?.locked === true ||
        useSessionRestoreStore.getState().lockEpoch !== epoch
      ) {
        return
      }
      setRestoreBackupPath(res.backupPath ?? null)
      setRestorePersistEnabled(res.config.persistEnabled === true)
      setRestoreConfigState(res.config.configState)
      setRestoreSnapshots(Array.isArray(res.config.snapshots) ? res.config.snapshots : [])
      setRestoreSkippedCorrupt(res.config.skippedCorruptCount ?? 0)
      setRestoreDirPath(res.config.dirPath)
      useSessionRestoreStore
        .getState()
        .setPersistCache(res.config.persistEnabled === true, res.config.configState)
    } catch (error) {
      if (
        useAppLockStore.getState().status?.locked === true ||
        useSessionRestoreStore.getState().lockEpoch !== epoch
      ) {
        return
      }
      if (!isAppLockedError(error)) {
        setRestoreErrorCode(parseSessionRestoreErrorCode(error))
      }
    } finally {
      if (useSessionRestoreStore.getState().lockEpoch === epoch) {
        setRestoreBusy(false)
      }
    }
  }

  const handleRevealRestoreDir = async (): Promise<void> => {
    if (useAppLockStore.getState().status?.locked === true) return
    const epoch = useSessionRestoreStore.getState().lockEpoch
    setRestoreRevealError(false)
    let targetDir = restoreDirPath
    if (targetDir === null) {
      try {
        const dto = await getSessionRestoreConfig()
        if (
          useAppLockStore.getState().status?.locked === true ||
          useSessionRestoreStore.getState().lockEpoch !== epoch
        ) {
          return
        }
        targetDir = dto.dirPath
        setRestoreDirPath(dto.dirPath)
      } catch (error) {
        if (
          useAppLockStore.getState().status?.locked === true ||
          useSessionRestoreStore.getState().lockEpoch !== epoch
        ) {
          return
        }
        if (!isAppLockedError(error)) {
          setRestoreErrorCode(parseSessionRestoreErrorCode(error))
        }
        return
      }
    }
    try {
      await revealLocalPath(targetDir)
    } catch (error) {
      if (
        useAppLockStore.getState().status?.locked === true ||
        useSessionRestoreStore.getState().lockEpoch !== epoch
      ) {
        return
      }
      if (!isAppLockedError(error)) {
        setRestoreRevealError(true)
      }
    }
  }

  const handleRestoreSnapshot = async (meta: SessionRestoreMetaDto): Promise<void> => {
    if (restoreBusy) return
    if (useAppLockStore.getState().status?.locked === true) return
    const epoch = useSessionRestoreStore.getState().lockEpoch
    setRestoreBusy(true)
    setRestoreErrorCode(null)
    setRestoreNoticeKey(null)
    try {
      const snap = await loadSessionRestoreSnapshot(meta.id)
      if (
        useAppLockStore.getState().status?.locked === true ||
        useSessionRestoreStore.getState().lockEpoch !== epoch
      ) {
        return
      }
      const ws = useWorkspace.getState()
      const activeTab = ws.tabs.find((tab) => tab.id === ws.activeTabId)
      const activePane = activeTab?.panes.find(
        (pane) => pane.id === activeTab.activePaneId && pane.sessionId !== null,
      )
      if (activePane === undefined) {
        setRestoreNoticeKey('sessionRestore.restoreNoActiveTerminal')
        return
      }
      useSessionRestoreStore.getState().requestManualRestore(snap, activePane.id)
      setRestoreNoticeKey('sessionRestore.restoreQueued')
    } catch (error) {
      if (
        useAppLockStore.getState().status?.locked === true ||
        useSessionRestoreStore.getState().lockEpoch !== epoch
      ) {
        return
      }
      if (!isAppLockedError(error)) {
        setRestoreErrorCode(parseSessionRestoreErrorCode(error))
      }
    } finally {
      if (useSessionRestoreStore.getState().lockEpoch === epoch) {
        setRestoreBusy(false)
      }
    }
  }

  const handleDeleteSnapshot = async (id: string): Promise<void> => {
    if (restoreBusy) return
    setRestoreBusy(true)
    setRestoreErrorCode(null)
    try {
      await deleteSessionRestoreSnapshot(id)
      await loadRestoreConfig()
    } catch (error) {
      if (!isAppLockedError(error)) {
        setRestoreErrorCode(parseSessionRestoreErrorCode(error))
      }
    } finally {
      setRestoreBusy(false)
    }
  }

  const handleClearAllSnapshots = async (): Promise<void> => {
    if (restoreBusy) return
    setRestoreBusy(true)
    setRestoreErrorCode(null)
    setRestoreNoticeKey(null)
    try {
      await clearAllSessionRestoreSnapshots()
      await loadRestoreConfig()
    } catch (error) {
      if (!isAppLockedError(error)) {
        setRestoreErrorCode(parseSessionRestoreErrorCode(error))
      }
    } finally {
      setRestoreBusy(false)
    }
  }

  const copySnippet = async (): Promise<void> => {
    const ok = await writeClipboardText(currentSnippet.code, { sensitive: false })
    if (ok) {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
      }
      setSnippetCopied(true)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        setSnippetCopied(false)
      }, 1800)
    }
  }

  const themeMode = theme === 'light' ? 'light' : 'dark'
  // Bug #3：不在 render 阶段读取 getComputedStyle，避免早于 data-theme 提交读到旧主题色；
  // 通过 useEffect + MutationObserver 监听 data-theme 变化后实时刷新 6 档 #RRGGBB。
  const [palette, setPalette] = useState<Record<HighlightPreset, HighlightColorPair>>(
    () => VERIFIED_HIGHLIGHT_PALETTE[themeMode],
  )

  useEffect(() => {
    let active = true
    const syncPalette = (): void => {
      if (!active) return
      setPalette(resolveHighlightPalette(detectHighlightTheme()))
    }
    void Promise.resolve().then(syncPalette)
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
      return () => {
        active = false
      }
    }
    const observer = new MutationObserver(() => {
      syncPalette()
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    return () => {
      active = false
      observer.disconnect()
    }
  }, [themeMode])

  return (
    <section
      className="settings-section"
      data-testid="settings-section-terminalEnhance"
      aria-labelledby={titleId}
    >
      <div className="settings-section-head">
        <h3 className="settings-section-title" id={titleId}>
          {t('terminalEnhance.title')}
        </h3>
        <span className="settings-section-effect" aria-live="polite">
          {t('terminalEnhance.effect')}
        </span>
      </div>

      {/* ① Shell 集成片段（只读可复制，零自动修改远端文件） */}
      <div className="enhance-settings-block" data-testid="enhance-shell-snippets">
        <div className="enhance-settings-subhead">
          <h4 className="enhance-settings-subtitle">{t('terminalEnhance.shellTitle')}</h4>
          <button
            type="button"
            className="btn enhance-action-btn"
            data-testid="enhance-snippet-copy"
            onClick={() => void copySnippet()}
          >
            <Copy size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {snippetCopied ? t('terminalEnhance.copied') : t('terminalEnhance.copySnippet')}
            </span>
          </button>
        </div>
        <p className="settings-description">{t('terminalEnhance.shellHint')}</p>
        <div className="enhance-shell-tabs" role="tablist" aria-label={t('terminalEnhance.shellTitle')}>
          {SHELL_INTEGRATION_SNIPPETS.map((snippet) => {
            const active = snippet.id === selectedShell
            return (
              <button
                key={snippet.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`enhance-shell-tab-${snippet.id}`}
                className={`enhance-shell-tab${active ? ' is-active' : ''}`}
                onClick={() => {
                  setSelectedShell(snippet.id)
                  setSnippetCopied(false)
                }}
              >
                {snippet.label}
              </button>
            )
          })}
        </div>
        <pre
          className="enhance-snippet-code"
          data-testid="enhance-snippet-code"
          aria-readonly="true"
        >
          <code>{currentSnippet.code}</code>
        </pre>
      </div>

      {/* ② 会话日志 */}
      <div className="enhance-settings-block" data-testid="enhance-session-log">
        <div className="enhance-settings-subhead">
          <h4 className="enhance-settings-subtitle">{t('sessionLog.settingsTitle')}</h4>
          <button
            type="button"
            className="btn enhance-action-btn"
            data-testid="session-log-reveal-dir"
            onClick={() => void revealLogDir()}
          >
            <FolderOpen size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>{t('sessionLog.revealDir')}</span>
          </button>
        </div>
        <p className="settings-description">{t('sessionLog.privacyNotice')}</p>
        {logDirPath !== null && (
          <p className="enhance-log-dir-line" title={logDirPath}>
            {t('sessionLog.dirLabel')}
            <span className="settings-status-path">{logDirPath}</span>
          </p>
        )}
        {logListError !== null && logListError !== 'app_locked' && (
          <p className="overlay-error" role="alert" data-testid="session-log-list-error">
            {t(sessionLogErrorMessageKey(logListError))}
          </p>
        )}
        {logRevealError !== null && logRevealError !== 'app_locked' && (
          <p className="overlay-error" role="alert">
            {t('sessionLog.errRevealFailed')}
          </p>
        )}
        {logListLoading && logFiles.length === 0 ? (
          <p className="settings-description">{t('sessionLog.loading')}</p>
        ) : logFiles.length === 0 ? (
          <p className="settings-description" data-testid="session-log-files-empty">
            {t('sessionLog.empty')}
          </p>
        ) : (
          <ul className="enhance-file-list" data-testid="session-log-files-list">
            {logFiles.map((file) => (
              <li key={file.fileName} className="enhance-file-row">
                <div className="enhance-file-meta">
                  <span className="enhance-file-name" title={file.fileName}>
                    {file.fileName}
                  </span>
                  <span className="enhance-file-size">{formatLogBytes(file.sizeBytes)}</span>
                  {file.active && (
                    <span className="enhance-active-pill">{t('sessionLog.fileActive')}</span>
                  )}
                </div>
                <button
                  type="button"
                  className="btn enhance-action-btn"
                  disabled={file.active}
                  aria-label={t('sessionLog.deleteAria', { name: file.fileName })}
                  data-testid={`session-log-delete-${file.fileName}`}
                  onClick={() => setPendingDeleteLog(file.fileName)}
                >
                  <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                  <span>{t('sessionLog.delete')}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* ③ 自定义高亮规则 CRUD */}
      <div className="enhance-settings-block" data-testid="enhance-highlight-rules">
        <div className="enhance-settings-subhead">
          <h4 className="enhance-settings-subtitle">
            {t('highlight.title', { count: highlightRules.length, max: MAX_HIGHLIGHT_RULES })}
          </h4>
          <div className="enhance-rule-actions">
            <button
              type="button"
              className="btn enhance-action-btn"
              data-testid="highlight-reveal-config-dir-btn"
              onClick={() => void handleRevealConfigDir()}
            >
              <FolderOpen size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('highlight.revealConfigDir')}</span>
            </button>
            <button
              type="button"
              className="btn enhance-action-btn"
              disabled={highlightBlocked || highlightSaving || highlightRules.length >= MAX_HIGHLIGHT_RULES}
              data-testid="highlight-add-btn"
              onClick={openNewRuleForm}
            >
              <Plus size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('highlight.add')}</span>
            </button>
          </div>
        </div>
        <p className="settings-description">{t('highlight.localHint')}</p>
        {configRevealError && (
          <p className="overlay-error" role="alert" data-testid="highlight-config-reveal-error">
            {t('highlight.errRevealConfigDirFailed')}
          </p>
        )}

        {highlightBlocked && (
          <div
            className="enhance-corrupt-banner"
            role="alert"
            data-testid="highlight-corrupt-banner"
          >
            <div className="enhance-corrupt-body">
              <p className="enhance-corrupt-text">
                {highlightLoadState === 'unsupported_version'
                  ? t('highlight.bannerUnsupportedVersion')
                  : highlightLoadState === 'io'
                    ? t('highlight.bannerIo')
                    : t('highlight.bannerCorrupt')}
              </p>
              <p className="settings-description" data-testid="highlight-recovery-guide">
                {t('highlight.recoveryGuide')}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary enhance-action-btn"
              disabled={highlightSaving}
              data-testid="highlight-reset-btn"
              onClick={() => setConfirmResetOpen(true)}
            >
              <RotateCcw size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('highlight.backupAndReset')}</span>
            </button>
          </div>
        )}

        {highlightBackupPath !== null && (
          <div className="enhance-backup-notice" data-testid="highlight-backup-notice">
            <div className="enhance-corrupt-body">
              <span className="enhance-backup-text">
                {t('highlight.backupCreated', { file: fileNameOf(highlightBackupPath) })}
              </span>
              <p className="settings-description">{t('highlight.recoveryGuide')}</p>
            </div>
            <button
              type="button"
              className="btn enhance-action-btn"
              data-testid="highlight-reveal-backup-btn"
              onClick={() => void handleRevealBackup()}
            >
              <FolderOpen size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('highlight.revealBackup')}</span>
            </button>
            {backupRevealError && (
              <span className="overlay-error" role="alert">
                {t('highlight.errRevealFailed')}
              </span>
            )}
          </div>
        )}

        {highlightErrorCode !== null && highlightErrorCode !== 'app_locked' && (
          <p className="overlay-error" role="alert" data-testid="highlight-error">
            {t(highlightErrorMessageKey(highlightErrorCode))}
          </p>
        )}

        {formOpen && !highlightBlocked && (
          <form
            className="enhance-rule-form"
            data-testid="highlight-rule-form"
            onSubmit={(e) => void handleSubmitRule(e)}
          >
            <div className="enhance-form-grid">
              <label className="enhance-field" htmlFor={`${idSeed}-hl-name`}>
                <span>{t('highlight.fieldName')}</span>
                <input
                  id={`${idSeed}-hl-name`}
                  type="text"
                  maxLength={MAX_NAME_CHARS}
                  value={draftName}
                  data-testid="highlight-name-input"
                  onChange={(e) => {
                    setDraftName(e.target.value)
                    setDraftError(null)
                  }}
                />
              </label>
              <label className="enhance-field" htmlFor={`${idSeed}-hl-pattern`}>
                <span>{t('highlight.fieldPattern')}</span>
                <input
                  id={`${idSeed}-hl-pattern`}
                  type="text"
                  maxLength={MAX_PATTERN_CHARS}
                  value={draftPattern}
                  data-testid="highlight-pattern-input"
                  onChange={(e) => {
                    setDraftPattern(e.target.value)
                    setDraftError(null)
                  }}
                />
              </label>
              <label className="enhance-field" htmlFor={`${idSeed}-hl-mode`}>
                <span>{t('highlight.fieldMode')}</span>
                <select
                  id={`${idSeed}-hl-mode`}
                  value={draftMatchMode}
                  data-testid="highlight-mode-select"
                  onChange={(e) =>
                    setDraftMatchMode(e.target.value === 'wildcard' ? 'wildcard' : 'literal')
                  }
                >
                  <option value="literal">{t('highlight.modeLiteral')}</option>
                  <option value="wildcard">{t('highlight.modeWildcard')}</option>
                </select>
              </label>
              <label className="enhance-field" htmlFor={`${idSeed}-hl-preset`}>
                <span>{t('highlight.fieldPreset')}</span>
                <select
                  id={`${idSeed}-hl-preset`}
                  value={draftPreset}
                  data-testid="highlight-preset-select"
                  onChange={(e) => setDraftPreset(e.target.value as HighlightPreset)}
                >
                  {HIGHLIGHT_PRESETS.map((preset) => (
                    <option key={preset} value={preset}>
                      {t(presetLabelKey(preset))}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="enhance-form-row">
              <label className="enhance-checkbox">
                <input
                  type="checkbox"
                  checked={draftCaseSensitive}
                  data-testid="highlight-case-checkbox"
                  onChange={(e) => setDraftCaseSensitive(e.target.checked)}
                />
                <span>{t('highlight.fieldCaseSensitive')}</span>
              </label>
              {(() => {
                const pair = palette[draftPreset] ?? palette.info
                return (
                  <span
                    className="enhance-preset-preview"
                    style={{ color: pair.fg, backgroundColor: pair.bg }}
                  >
                    {t('highlight.previewSample')}
                  </span>
                )
              })()}
            </div>
            {draftError !== null && (
              <p className="overlay-error" role="alert" data-testid="highlight-form-error">
                {draftError}
              </p>
            )}
            <div className="enhance-form-actions">
              <button type="button" className="btn enhance-action-btn" onClick={closeRuleForm}>
                {t('highlight.cancel')}
              </button>
              <button
                type="submit"
                className="btn btn-primary enhance-action-btn"
                disabled={highlightSaving}
                data-testid="highlight-save-btn"
              >
                {t('highlight.save')}
              </button>
            </div>
          </form>
        )}

        {highlightLoading && highlightRules.length === 0 ? (
          <p className="settings-description">{t('highlight.loading')}</p>
        ) : highlightRules.length === 0 ? (
          <p className="settings-description" data-testid="highlight-rules-empty">
            {t('highlight.empty')}
          </p>
        ) : (
          <ul className="enhance-rule-list" data-testid="highlight-rules-list">
            {highlightRules.map((rule) => {
              const pair = palette[rule.preset] ?? palette.info
              return (
                <li key={rule.id} className="enhance-rule-row">
                  <label className="enhance-checkbox enhance-rule-toggle">
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      disabled={highlightBlocked || highlightSaving}
                      aria-label={t('highlight.toggleAria', { name: rule.name })}
                      onChange={() => void handleToggleRule(rule)}
                    />
                  </label>
                  <span
                    className="enhance-preset-chip"
                    style={{ color: pair.fg, backgroundColor: pair.bg }}
                    title={t(presetLabelKey(rule.preset))}
                  >
                    {rule.name}
                  </span>
                  <span className="enhance-rule-pattern" title={rule.pattern}>
                    {rule.pattern}
                  </span>
                  <span className="enhance-rule-mode">
                    {rule.match_mode === 'wildcard'
                      ? t('highlight.modeWildcardShort')
                      : t('highlight.modeLiteralShort')}
                  </span>
                  <div className="enhance-rule-actions">
                    <button
                      type="button"
                      className="btn enhance-action-btn"
                      disabled={highlightBlocked || highlightSaving}
                      onClick={() => openEditRuleForm(rule)}
                    >
                      {t('highlight.edit')}
                    </button>
                    <button
                      type="button"
                      className="btn enhance-action-btn"
                      disabled={highlightBlocked || highlightSaving}
                      aria-label={t('highlight.deleteAria', { name: rule.name })}
                      onClick={() => void handleDeleteRule(rule.id)}
                    >
                      <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {/* ④ 会话恢复 */}
      <div className="enhance-settings-block" data-testid="enhance-session-restore">
        <div className="enhance-settings-subhead">
          <h4 className="enhance-settings-subtitle">{t('sessionRestore.settingsTitle')}</h4>
          <button
            type="button"
            className="btn enhance-action-btn"
            data-testid="session-restore-reveal-dir"
            onClick={() => void handleRevealRestoreDir()}
          >
            <FolderOpen size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>{t('sessionRestore.revealDir')}</span>
          </button>
        </div>
        <p className="settings-description">{t('sessionRestore.privacyNotice')}</p>
        <p className="settings-description">{t('sessionRestore.recoveryGuide')}</p>

        <label className="restore-toggle-row">
          <input
            type="checkbox"
            checked={restorePersistEnabled}
            disabled={restoreBlocked || restoreBusy}
            data-testid="session-restore-toggle"
            onChange={(e) => void handleToggleRestorePersist(e.target.checked)}
          />
          <span>{t('sessionRestore.enableToggle')}</span>
        </label>

        {restoreBlocked && (
          <div
            className="enhance-corrupt-banner"
            role="alert"
            data-testid="session-restore-corrupt-banner"
          >
            <div className="enhance-corrupt-body">
              <p className="enhance-corrupt-text">
                {restoreConfigState === 'unsupported_version'
                  ? t('sessionRestore.bannerUnsupportedVersion')
                  : restoreConfigState === 'io'
                    ? t('sessionRestore.bannerIo')
                    : t('sessionRestore.bannerCorrupt')}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary enhance-action-btn"
              disabled={restoreBusy}
              data-testid="session-restore-reset-btn"
              onClick={() => setConfirmRestoreResetOpen(true)}
            >
              <RotateCcw size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('sessionRestore.backupAndReset')}</span>
            </button>
          </div>
        )}

        {restoreBackupPath !== null && (
          <div className="enhance-backup-notice" data-testid="session-restore-backup-notice">
            <span className="enhance-backup-text">
              {t('sessionRestore.backupCreated', { file: fileNameOf(restoreBackupPath) })}
            </span>
          </div>
        )}

        {restoreSkippedCorrupt > 0 && (
          <p className="restore-skipped-notice" data-testid="session-restore-skipped-notice">
            {t('sessionRestore.skippedCorruptNotice', { count: restoreSkippedCorrupt })}
          </p>
        )}

        {restoreErrorCode !== null && restoreErrorCode !== 'app_locked' && (
          <p className="overlay-error" role="alert" data-testid="session-restore-error">
            {t(sessionRestoreErrorMessageKey(restoreErrorCode))}
          </p>
        )}

        {restoreRevealError && (
          <p className="overlay-error" role="alert">
            {t('sessionRestore.errRevealFailed')}
          </p>
        )}

        {restoreNoticeKey !== null && (
          <p className="restore-info-notice" data-testid="session-restore-action-notice">
            {t(restoreNoticeKey)}
          </p>
        )}

        {restoreLoading && restoreSnapshots.length === 0 ? (
          <p className="settings-description">{t('sessionRestore.snapshotsLoading')}</p>
        ) : restoreSnapshots.length === 0 ? (
          <p className="settings-description" data-testid="session-restore-empty">
            {t('sessionRestore.snapshotsEmpty')}
          </p>
        ) : (
          <ul className="enhance-file-list" data-testid="session-restore-list">
            {restoreSnapshots.map((snap) => (
              <li key={snap.id} className="enhance-file-row">
                <div className="restore-snapshot-meta">
                  <span className="enhance-file-name" title={snap.label}>
                    {snap.label}
                  </span>
                  <span className="restore-kind-badge">
                    {snap.kind === 'ssh'
                      ? t('sessionRestore.kindSsh')
                      : t('sessionRestore.kindLocal')}
                  </span>
                  <span className="enhance-file-size">
                    {t('sessionRestore.metaSummary', {
                      lines: snap.lineCount,
                      time: formatRestoreTimestamp(snap.savedAtUnixMs),
                    })}
                  </span>
                  {snap.truncated && (
                    <span className="restore-truncated-badge">
                      {t('sessionRestore.metaTruncated')}
                    </span>
                  )}
                </div>
                <div className="enhance-rule-actions">
                  <button
                    type="button"
                    className="btn enhance-action-btn"
                    disabled={restoreBusy}
                    data-testid={`session-restore-load-${snap.id}`}
                    onClick={() => void handleRestoreSnapshot(snap)}
                  >
                    <span>{t('sessionRestore.restore')}</span>
                  </button>
                  <button
                    type="button"
                    className="btn enhance-action-btn"
                    disabled={restoreBusy}
                    aria-label={t('sessionRestore.deleteAria', { label: snap.label })}
                    data-testid={`session-restore-delete-${snap.id}`}
                    onClick={() => setPendingDeleteSnapshot(snap)}
                  >
                    <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                    <span>{t('sessionRestore.delete')}</span>
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <div className="restore-footer-row">
          <button
            type="button"
            className="btn enhance-action-btn restore-danger-btn"
            disabled={restoreBusy}
            data-testid="session-restore-clear-all-btn"
            onClick={() => setConfirmRestoreClearAllOpen(true)}
          >
            <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>{t('sessionRestore.clearAll')}</span>
          </button>
        </div>
      </div>

      <ConfirmDialog
        open={pendingDeleteLog !== null}
        title={t('sessionLog.deleteConfirmTitle')}
        message={t('sessionLog.deleteConfirmMessage', { name: pendingDeleteLog ?? '' })}
        confirmLabel={t('sessionLog.delete')}
        onConfirm={() => {
          const target = pendingDeleteLog
          setPendingDeleteLog(null)
          if (target !== null) {
            void deleteLogFile(target)
          }
        }}
        onCancel={() => setPendingDeleteLog(null)}
      />

      <ConfirmDialog
        open={confirmResetOpen}
        title={t('highlight.resetConfirmTitle')}
        message={t('highlight.resetConfirmMessage')}
        confirmLabel={t('highlight.backupAndReset')}
        onConfirm={() => {
          setConfirmResetOpen(false)
          void resetHighlightRules()
        }}
        onCancel={() => setConfirmResetOpen(false)}
      />

      <ConfirmDialog
        open={confirmRestoreResetOpen}
        title={t('sessionRestore.resetConfirmTitle')}
        message={t('sessionRestore.resetConfirmMessage')}
        confirmLabel={t('sessionRestore.backupAndReset')}
        onConfirm={() => {
          setConfirmRestoreResetOpen(false)
          void handleResetRestoreConfig()
        }}
        onCancel={() => setConfirmRestoreResetOpen(false)}
      />

      <ConfirmDialog
        open={confirmRestoreClearAllOpen}
        title={t('sessionRestore.clearAllConfirmTitle')}
        message={t('sessionRestore.clearAllConfirmMessage')}
        confirmLabel={t('sessionRestore.clearAll')}
        onConfirm={() => {
          setConfirmRestoreClearAllOpen(false)
          void handleClearAllSnapshots()
        }}
        onCancel={() => setConfirmRestoreClearAllOpen(false)}
      />

      <ConfirmDialog
        open={pendingDeleteSnapshot !== null}
        title={t('sessionRestore.deleteConfirmTitle')}
        message={t('sessionRestore.deleteConfirmMessage', {
          label: pendingDeleteSnapshot?.label ?? '',
        })}
        confirmLabel={t('sessionRestore.delete')}
        onConfirm={() => {
          const target = pendingDeleteSnapshot
          setPendingDeleteSnapshot(null)
          if (target !== null) {
            void handleDeleteSnapshot(target.id)
          }
        }}
        onCancel={() => setPendingDeleteSnapshot(null)}
      />
    </section>
  )
}
