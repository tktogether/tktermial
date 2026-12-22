//! 主机与分组导入导出（不含秘密）前端 IPC 封装（M2c B2-B2）。
//!
//! 严格对齐后端 `import_export_commands.rs` 与 `file_picker.rs` 契约：
//! - 零秘密：导出文档不含秘密/凭证 ID；
//! - 覆盖语义：仅在系统保存对话框（OFN_OVERWRITEPROMPT）返回非空路径后传 `overwrite: true`；
//! - 决策契约（IE-R16）：非 `overwrite` 策略不携带 `credentialAction`；
//!   `overwrite` 的 `keep_existing` / `strip` 不携带 `selectedCredentialId`；
//!   歧义共享凭证选择 `use_import` 时必须携带非空 `selectedCredentialId`；
//! - 备份定位：复用既有 `listVaultBackups` + `local_reveal_path`（凭证库未解锁时同样可用）；
//! - 错误映射：不透传后端原始路径/JSON/OS 原文；解析错误附带固定短语 `PAYLOAD_PARSE_FAILED`。

import { invoke } from '@tauri-apps/api/core'
import { listVaultBackups, type VaultBackupInfo } from '../vault/vault'

export const IMPORT_BACKUP_PREFIX = 'bookmarks.json.bak-import-'
export const PAYLOAD_PARSE_FAILED_PHRASE = 'PAYLOAD_PARSE_FAILED'

export type VaultStateTag = 'missing' | 'locked' | 'unlocked'

export type GroupMappingStatus = 'reuse' | 'create' | 'ambiguous_existing_group'

export type CredentialMatchStatus =
  | 'none'
  | 'vault_locked'
  | 'host_owned_blocked'
  | 'unmatched'
  | 'matched'
  | 'ambiguous'

export type ExistingHostStatus = 'none' | 'single' | 'ambiguous_existing_host'

export type ExistingCredentialStatus =
  | 'none'
  | 'vault_locked'
  | 'shared'
  | 'host_owned_valid'
  | 'host_owned_invalid'

export type ExistingCredentialReason =
  | 'vault_locked'
  | 'index_missing'
  | 'binding_missing'
  | 'owner_mismatch'
  | 'legacy_unconfirmed'
  | 'target_invalid'
  | 'target_mismatch'

export type ImportConflictPolicy =
  | 'skip'
  | 'overwrite'
  | 'overwrite_strip_credential'
  | 'keep_both'

export type ExistingCredentialAction = 'keep_existing' | 'use_import' | 'strip'

export interface ExportResult {
  exportedAt: string
  groupCount: number
  bookmarkCount: number
  tunnelCount: number
  omittedCredentialNames: boolean
}

export interface ImportGroupPreviewItem {
  importId: string
  name: string
  path: string[]
  status: GroupMappingStatus
  targetGroupId: string | null
  existingMatchCount: number
}

export interface CredentialCandidate {
  id: string
  name: string
}

export interface ImportBookmarkPreviewItem {
  importId: string
  name: string
  host: string
  port: number
  username: string
  importGroupId: string | null
  tunnelCount: number
  existingStatus: ExistingHostStatus
  existingBookmarkId: string | null
  existingBookmarkName: string | null
  existingMatchCount: number
  existingCredentialStatus: ExistingCredentialStatus
  existingCredentialReason?: ExistingCredentialReason
  credentialMatchStatus: CredentialMatchStatus
  credentialName: string | null
  matchedCredentialId: string | null
  credentialCandidates: CredentialCandidate[]
  allowedPolicies: ImportConflictPolicy[]
  defaultPolicy: ImportConflictPolicy
  defaultCredentialAction: ExistingCredentialAction
}

export interface ImportPreviewSummary {
  groupsTotal: number
  groupsReused: number
  groupsCreated: number
  groupsAmbiguous: number
  existingInvalidGroups: number
  bookmarksTotal: number
  bookmarksNew: number
  bookmarksConflict: number
  bookmarksAmbiguousExisting: number
  bookmarksSec1Blocked: number
  tunnelsTotal: number
  credentialsMatched: number
  credentialsUnmatched: number
  credentialsAmbiguous: number
  credentialsHostOwnedBlocked: number
}

export interface ImportPreview {
  schemaVersion: number
  exportedAt: string
  previewToken: string
  vaultState: VaultStateTag
  groups: ImportGroupPreviewItem[]
  bookmarks: ImportBookmarkPreviewItem[]
  summary: ImportPreviewSummary
  existingInvalidGroupIds: string[]
}

export interface ImportBookmarkDecision {
  importId: string
  policy?: ImportConflictPolicy
  credentialAction?: ExistingCredentialAction
  selectedCredentialId?: string
}

export interface ImportCommitRequest {
  path: string
  previewToken: string
  decisions: ImportBookmarkDecision[]
}

export interface ImportCommitResult {
  backupFile: string | null
  groupsCreated: number
  groupsReused: number
  bookmarksCreated: number
  bookmarksOverwritten: number
  bookmarksStripped: number
  bookmarksSkipped: number
  tunnelsImported: number
  credentialsMatched: number
  credentialsUnmatched: number
  credentialsHostOwnedBlocked: number
}

export interface ImportExportErrorPayload {
  code: string
  field?: string
  index?: number
  id?: string
  detail?: string
}

export interface RowDecisionState {
  policy: ImportConflictPolicy
  credentialAction: ExistingCredentialAction
  selectedCredentialId: string
}

/** 生成不含秘密的默认导出建议文件名。 */
export function buildSuggestedExportFileName(date: Date = new Date()): string {
  const yyyy = String(date.getFullYear())
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `tktermial-hosts-${yyyy}-${mm}-${dd}.json`
}

/** 打开系统导入文件选择器；返回 null 表示用户取消。 */
export function pickImportFile(): Promise<string | null> {
  return invoke<string | null>('pick_import_file')
}

/** 打开系统导出文件保存对话框；返回 null 表示用户取消。 */
export function pickExportFile(suggestedName?: string | null): Promise<string | null> {
  return invoke<string | null>(
    'pick_export_file',
    suggestedName === undefined ? {} : { suggestedName },
  )
}

/** 执行导出（仅在系统保存对话框返回非空路径后传 overwrite: true）。 */
export function exportBookmarksToPath(
  path: string,
  overwrite: boolean,
): Promise<ExportResult> {
  return invoke<ExportResult>('export_bookmarks_to_path', { path, overwrite })
}

/** 只读预览待导入文件。 */
export function importBookmarksPreview(path: string): Promise<ImportPreview> {
  return invoke<ImportPreview>('import_bookmarks_preview', { path })
}

/** 原子提交导入。 */
export function importBookmarksCommit(
  request: ImportCommitRequest,
): Promise<ImportCommitResult> {
  return invoke<ImportCommitResult>('import_bookmarks_commit', { request })
}

/** 解析后端脱敏结构化错误载荷；未知错误归为 `unknown`。 */
export function parseImportExportError(raw: unknown): ImportExportErrorPayload {
  if (typeof raw === 'object' && raw !== null) {
    const rec = raw as Record<string, unknown>
    if (typeof rec.code === 'string' && rec.code.trim() !== '') {
      return {
        code: rec.code.trim(),
        ...(typeof rec.field === 'string' ? { field: rec.field } : {}),
        ...(typeof rec.index === 'number' ? { index: rec.index } : {}),
        ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
        ...(typeof rec.detail === 'string' ? { detail: rec.detail } : {}),
      }
    }
  }
  return { code: 'unknown' }
}

const ERROR_CODE_TO_KEY: Record<string, string> = {
  // File picker
  busy: 'importExport.errorPickerBusy',
  requires_foreground: 'importExport.errorPickerRequiresForeground',
  unavailable: 'importExport.errorPickerUnavailable',
  invalid_path: 'importExport.errorPickerInvalidPath',
  failed: 'importExport.errorPickerFailed',
  // Path / file / IO / backup
  target_exists: 'importExport.errorTargetExists',
  unsafe_path: 'importExport.errorUnsafePath',
  file_not_found: 'importExport.errorFileNotFound',
  file_too_large: 'importExport.errorFileTooLarge',
  backup_failed: 'importExport.errorBackupFailed',
  io: 'importExport.errorIo',
  // Parse / schema / validation
  invalid_utf8: 'importExport.errorInvalidUtf8',
  invalid_json: 'importExport.errorInvalidJson',
  unknown_field: 'importExport.errorUnknownField',
  unsupported_version: 'importExport.errorUnsupportedVersion',
  invalid_field: 'importExport.errorInvalidField',
  too_many_groups: 'importExport.errorTooManyGroups',
  too_many_bookmarks: 'importExport.errorTooManyBookmarks',
  too_many_tunnels: 'importExport.errorTooManyTunnels',
  store_limit_exceeded: 'importExport.errorStoreLimitExceeded',
  forbidden_char: 'importExport.errorForbiddenChar',
  invalid_port: 'importExport.errorInvalidPort',
  invalid_tunnel: 'importExport.errorInvalidTunnel',
  duplicate_group_id: 'importExport.errorDuplicateGroupId',
  duplicate_bookmark_id: 'importExport.errorDuplicateBookmarkId',
  duplicate_tunnel_id: 'importExport.errorDuplicateTunnelId',
  dangling_group_parent: 'importExport.errorDanglingGroupParent',
  group_cycle: 'importExport.errorGroupCycle',
  group_depth_exceeded: 'importExport.errorGroupDepthExceeded',
  duplicate_group_name: 'importExport.errorDuplicateGroupName',
  dangling_bookmark_group: 'importExport.errorDanglingBookmarkGroup',
  dangling_tunnel_bookmark: 'importExport.errorDanglingTunnelBookmark',
  duplicate_import_host: 'importExport.errorDuplicateImportHost',
  // Preview / commit / conflict
  preview_stale: 'importExport.errorPreviewStale',
  ambiguous_existing_host: 'importExport.errorAmbiguousExistingHost',
  overwrite_forbidden: 'importExport.errorOverwriteForbidden',
  invalid_conflict_policy: 'importExport.errorInvalidConflictPolicy',
  invalid_credential_selection: 'importExport.errorInvalidCredentialSelection',
}

/**
 * 映射错误码到 i18n 文案键，并判定是否须附带固定短语 `PAYLOAD_PARSE_FAILED`。
 */
export function resolveImportExportErrorKey(error: ImportExportErrorPayload): {
  key: string
  includeParsePhrase: boolean
} {
  const key = ERROR_CODE_TO_KEY[error.code] ?? 'importExport.errorUnknown'
  const includeParsePhrase =
    error.detail === 'import payload parse failed' ||
    error.code === 'invalid_utf8' ||
    error.code === 'invalid_json' ||
    error.code === 'unknown_field'
  return { key, includeParsePhrase }
}

/** 根据后端原因码映射 SEC-1 既有绑定风险文案键。 */
export function existingCredentialReasonKey(
  reason?: ExistingCredentialReason,
): string {
  switch (reason) {
    case 'owner_mismatch':
      return 'importExport.sec1ReasonOwnerMismatch'
    case 'target_mismatch':
      return 'importExport.sec1ReasonTargetMismatch'
    case 'target_invalid':
      return 'importExport.sec1ReasonTargetInvalid'
    case 'legacy_unconfirmed':
      return 'importExport.sec1ReasonLegacyUnconfirmed'
    case 'binding_missing':
      return 'importExport.sec1ReasonBindingMissing'
    case 'index_missing':
      return 'importExport.sec1ReasonIndexMissing'
    case 'vault_locked':
      return 'importExport.sec1ReasonVaultLocked'
    default:
      return 'importExport.sec1ReasonGeneric'
  }
}

/** 判定某行在当前预览与凭证库状态下实际允许的冲突策略集合。 */
export function getEffectiveAllowedPolicies(
  item: ImportBookmarkPreviewItem,
  vaultState: VaultStateTag,
): ImportConflictPolicy[] {
  const allowed = new Set<ImportConflictPolicy>(item.allowedPolicies)
  if (item.existingStatus === 'ambiguous_existing_host') {
    allowed.delete('overwrite')
    allowed.delete('overwrite_strip_credential')
  }
  if (vaultState !== 'unlocked' && item.existingStatus !== 'none') {
    allowed.delete('overwrite')
    allowed.delete('overwrite_strip_credential')
  }
  if (item.existingCredentialStatus === 'host_owned_invalid') {
    allowed.delete('overwrite')
  }
  if (allowed.size === 0) return ['skip']
  return Array.from(allowed)
}

/** 初始化每一行的默认策略与凭证动作（严格遵循 D-IE-3 / F4 / F7）。 */
export function createInitialRowStates(
  preview: ImportPreview,
): Record<string, RowDecisionState> {
  const states: Record<string, RowDecisionState> = {}
  for (const item of preview.bookmarks) {
    const allowed = getEffectiveAllowedPolicies(item, preview.vaultState)
    let policy = item.defaultPolicy
    if (!allowed.includes(policy)) {
      policy = allowed.includes('skip') ? 'skip' : allowed[0]
    }
    const credentialAction: ExistingCredentialAction =
      item.credentialMatchStatus === 'ambiguous' &&
      item.defaultCredentialAction === 'use_import'
        ? 'keep_existing'
        : item.defaultCredentialAction
    states[item.importId] = {
      policy,
      credentialAction,
      selectedCredentialId: '',
    }
  }
  return states
}

/**
 * 构建提交给后端 `import_bookmarks_commit` 的严格合规 decisions 数组。
 *
 * 强制遵循 IE-R16：
 * - 非 `overwrite` 策略（含 `existingStatus === 'none'`、`skip`、`keep_both`、
 *   `overwrite_strip_credential`）绝不携带 `credentialAction`；
 * - `overwrite` + `keep_existing`/`strip` 绝不携带 `selectedCredentialId`；
 * - `overwrite` + `use_import` + `ambiguous` 必须携带非空 `selectedCredentialId`。
 */
export function buildCommitDecisions(
  preview: ImportPreview,
  rowStates: Record<string, RowDecisionState>,
): { decisions: ImportBookmarkDecision[]; missingCandidateIds: string[] } {
  const decisions: ImportBookmarkDecision[] = []
  const missingCandidateIds: string[] = []

  for (const item of preview.bookmarks) {
    const state = rowStates[item.importId]
    const allowed = getEffectiveAllowedPolicies(item, preview.vaultState)
    const fallbackPolicy = allowed.includes(item.defaultPolicy)
      ? item.defaultPolicy
      : allowed[0]
    const policy =
      state !== undefined && allowed.includes(state.policy)
        ? state.policy
        : fallbackPolicy
    const selectedCredentialId = state?.selectedCredentialId.trim() ?? ''

    if (policy !== 'overwrite' || item.existingStatus !== 'single') {
      const decision: ImportBookmarkDecision = {
        importId: item.importId,
        policy,
      }
      if (
        policy === 'keep_both' &&
        item.credentialMatchStatus === 'ambiguous' &&
        selectedCredentialId !== ''
      ) {
        decision.selectedCredentialId = selectedCredentialId
      }
      decisions.push(decision)
      continue
    }

    const action = state?.credentialAction ?? item.defaultCredentialAction
    if (action === 'use_import') {
      if (item.credentialMatchStatus === 'ambiguous') {
        if (selectedCredentialId === '') {
          missingCandidateIds.push(item.importId)
        }
        decisions.push({
          importId: item.importId,
          policy: 'overwrite',
          credentialAction: 'use_import',
          ...(selectedCredentialId !== '' ? { selectedCredentialId } : {}),
        })
      } else {
        decisions.push({
          importId: item.importId,
          policy: 'overwrite',
          credentialAction: 'use_import',
        })
      }
    } else {
      decisions.push({
        importId: item.importId,
        policy: 'overwrite',
        credentialAction: action,
      })
    }
  }

  return { decisions, missingCandidateIds }
}

/** 从 `vault_list_backups` 列表中选取最新导入备份（支持优先匹配本次备份文件名）。 */
export function findLatestImportBackup(
  backups: VaultBackupInfo[],
  preferredName?: string | null,
): VaultBackupInfo | null {
  if (preferredName !== undefined && preferredName !== null && preferredName !== '') {
    const exact = backups.find((item) => item.name === preferredName)
    if (exact !== undefined) return exact
  }
  const byTimeDesc = (a: VaultBackupInfo, b: VaultBackupInfo): number => {
    if (b.modified_at_ms !== a.modified_at_ms) return b.modified_at_ms - a.modified_at_ms
    return b.name.localeCompare(a.name)
  }
  const importBackups = backups
    .filter((item) => item.name.startsWith(IMPORT_BACKUP_PREFIX))
    .sort(byTimeDesc)
  if (importBackups.length > 0) return importBackups[0]
  const bookmarkBackups = backups
    .filter((item) => item.kind === 'bookmarks')
    .sort(byTimeDesc)
  return bookmarkBackups[0] ?? null
}

/** 在资源管理器中定位最新导入备份（凭证库未解锁时同样可用）。 */
export async function revealLatestImportBackup(
  preferredName?: string | null,
): Promise<{ status: 'revealed'; backup: VaultBackupInfo } | { status: 'empty' }> {
  const backups = await listVaultBackups()
  const target = findLatestImportBackup(backups, preferredName)
  if (target === null) {
    return { status: 'empty' }
  }
  await invoke('local_reveal_path', { path: target.path })
  return { status: 'revealed', backup: target }
}
