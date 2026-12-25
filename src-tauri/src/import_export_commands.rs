//! 主机与分组导入导出（不含秘密）Tauri 命令层（M2c B2-B2）。
//!
//! 安全与事务契约：
//! - 导出使用 `ExportDocumentV1` 零秘密 DTO，仅写入非 `host-owned` 共享凭证名称；
//! - 导出路径硬拒绝 `<app_data_dir>` 子路径、非 `.json` 扩展名、Windows ADS / 保留设备名、
//!   父目录或目标 `is_link_like`、非普通文件；`overwrite == false` 且目标存在即拒；
//! - 导入文件流式读取上限 `MAX_IMPORT_FILE_BYTES + 1`，拒绝非普通文件与链接；
//! - 全程锁序严格统一：`credential_reference_gate (read) → vault (Mutex) → StoreDoc (Mutex)`；
//! - 单锁 `BookmarkStore::transact_import` 闭环：`preview_token` TOCTOU 复核 →
//!   `.tmp + sync_all + rename` 原子写前备份 → 单次 `write_doc_atomic` 提交 →
//!   写盘失败完整回滚 `groups` 与 `bookmarks` 双集合；
//! - 严禁透传存储错误、serde 或 IO 原始文本，全部错误均返回固定静态错误码；
//! - 严禁修改 `vault.json`；严禁弹出 Win32 `MessageBoxW`。

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::{ErrorKind, Read as _};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::State;
use tk_core::credential_target::{
    binding_allows_bookmark, is_forbidden_target_char, HostBinding, HostBindingState,
};
use tk_core::import_export::{
    build_export_document, compute_preview_token, parse_and_validate_import, ExportBookmark,
    ExportDocumentV1, ExportGroup, ExportTunnel, PreviewCredentialSnapshot, PreviewVaultSnapshot,
    MAX_GROUP_DEPTH, MAX_IMPORT_FILE_BYTES, MAX_MERGED_BOOKMARKS, MAX_MERGED_GROUPS,
};
use tk_core::model::{Bookmark, Group, TunnelRule};
use tk_core::store::write_bytes_atomic;
use uuid::Uuid;

use crate::commands::{
    path_exists_no_follow, write_backup_new, AppState, VaultSlot, BOOKMARKS_BACKUP_PREFIX,
};
use crate::local_fs::is_link_like;

/// 脱敏结构化 IPC 错误（所有文本字段均为静态字面量，不回显路径/字段值/OS 原文）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportExportError {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<&'static str>,
}

impl ImportExportError {
    pub const fn new(code: &'static str) -> Self {
        Self {
            code,
            field: None,
            index: None,
            id: None,
            detail: None,
        }
    }

    pub const fn with_field(mut self, field: &'static str) -> Self {
        self.field = Some(field);
        self
    }

    pub const fn with_index(mut self, index: usize) -> Self {
        self.index = Some(index);
        self
    }

    pub const fn with_id(mut self, id: Uuid) -> Self {
        self.id = Some(id);
        self
    }

    pub const fn with_detail(mut self, detail: &'static str) -> Self {
        self.detail = Some(detail);
        self
    }
}

impl From<tk_core::import_export::ImportValidationError> for ImportExportError {
    fn from(err: tk_core::import_export::ImportValidationError) -> Self {
        Self {
            code: err.code,
            field: err.field,
            index: err.index,
            id: err.id,
            detail: err.detail,
        }
    }
}

impl From<tk_core::store::StoreError> for ImportExportError {
    fn from(err: tk_core::store::StoreError) -> Self {
        match err {
            tk_core::store::StoreError::UnsupportedVersion => Self::new("unsupported_version"),
            tk_core::store::StoreError::ReadOnlyUnsupportedVersion => {
                Self::new("read_only_unsupported_version")
            }
            tk_core::store::StoreError::ReparsePoint => Self::new("reparse_point"),
            _ => Self::new("io"),
        }
    }
}

/// 导出结果 DTO。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub exported_at: String,
    pub group_count: usize,
    pub bookmark_count: usize,
    pub tunnel_count: usize,
    pub omitted_credential_names: bool,
}

/// 导入分组映射状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GroupMappingStatus {
    Reuse,
    Create,
    #[serde(rename = "ambiguous_existing_group")]
    AmbiguousExisting,
}

/// 导入预览：单条分组映射。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportGroupPreviewItem {
    pub import_id: Uuid,
    pub name: String,
    pub path: Vec<String>,
    pub status: GroupMappingStatus,
    pub target_group_id: Option<Uuid>,
    pub existing_match_count: usize,
}

/// 导入凭证按名称匹配结果（仅限共享凭证）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CredentialMatchStatus {
    None,
    VaultLocked,
    HostOwnedBlocked,
    Unmatched,
    Matched,
    Ambiguous,
}

/// 共享凭证歧义候选。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialCandidate {
    pub id: Uuid,
    pub name: String,
}

/// 既有主机匹配状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExistingHostStatus {
    None,
    Single,
    AmbiguousExistingHost,
}

/// 既有主机的凭证绑定状态（SEC-1 5 项全校验判定结果）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExistingCredentialStatus {
    None,
    VaultLocked,
    Shared,
    HostOwnedValid,
    HostOwnedInvalid,
}

/// 单条主机冲突处理策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportConflictPolicy {
    Skip,
    Overwrite,
    OverwriteStripCredential,
    KeepBoth,
}

/// `overwrite` 时的既有凭证保留/切换/解除动作。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExistingCredentialAction {
    KeepExisting,
    UseImport,
    Strip,
}

/// 导入预览：单条主机明细。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportBookmarkPreviewItem {
    pub import_id: Uuid,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub import_group_id: Option<Uuid>,
    pub tunnel_count: usize,
    pub existing_status: ExistingHostStatus,
    pub existing_bookmark_id: Option<Uuid>,
    pub existing_bookmark_name: Option<String>,
    pub existing_match_count: usize,
    pub existing_credential_status: ExistingCredentialStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_credential_reason: Option<&'static str>,
    pub credential_match_status: CredentialMatchStatus,
    pub credential_name: Option<String>,
    pub matched_credential_id: Option<Uuid>,
    pub credential_candidates: Vec<CredentialCandidate>,
    pub allowed_policies: Vec<ImportConflictPolicy>,
    pub default_policy: ImportConflictPolicy,
    pub default_credential_action: ExistingCredentialAction,
}

/// 导入预览汇总计数。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreviewSummary {
    pub groups_total: usize,
    pub groups_reused: usize,
    pub groups_created: usize,
    pub groups_ambiguous: usize,
    pub existing_invalid_groups: usize,
    pub bookmarks_total: usize,
    pub bookmarks_new: usize,
    pub bookmarks_conflict: usize,
    pub bookmarks_ambiguous_existing: usize,
    pub bookmarks_sec1_blocked: usize,
    pub tunnels_total: usize,
    pub credentials_matched: usize,
    pub credentials_unmatched: usize,
    pub credentials_ambiguous: usize,
    pub credentials_host_owned_blocked: usize,
}

/// 导入预览响应 DTO。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub schema_version: u32,
    pub exported_at: String,
    pub preview_token: String,
    pub vault_state: &'static str,
    pub groups: Vec<ImportGroupPreviewItem>,
    pub bookmarks: Vec<ImportBookmarkPreviewItem>,
    pub summary: ImportPreviewSummary,
    pub existing_invalid_group_ids: Vec<Uuid>,
}

/// 导入提交：单条主机决策。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportBookmarkDecision {
    pub import_id: Uuid,
    #[serde(default)]
    pub policy: Option<ImportConflictPolicy>,
    #[serde(default)]
    pub credential_action: Option<ExistingCredentialAction>,
    #[serde(default)]
    pub selected_credential_id: Option<Uuid>,
}

/// 导入提交请求 DTO。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportCommitRequest {
    pub path: String,
    pub preview_token: String,
    #[serde(default)]
    pub decisions: Vec<ImportBookmarkDecision>,
}

/// 导入提交结果 DTO。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCommitResult {
    pub backup_file: Option<String>,
    pub groups_created: usize,
    pub groups_reused: usize,
    pub bookmarks_created: usize,
    pub bookmarks_overwritten: usize,
    pub bookmarks_stripped: usize,
    pub bookmarks_skipped: usize,
    pub tunnels_imported: usize,
    pub credentials_matched: usize,
    pub credentials_unmatched: usize,
    pub credentials_host_owned_blocked: usize,
}

/// 将当前主机与分组导出为零秘密 v1 JSON 文件。
#[tauri::command]
pub fn export_bookmarks_to_path(
    path: String,
    overwrite: bool,
    state: State<'_, AppState>,
) -> Result<ExportResult, ImportExportError> {
    if state.ensure_unlocked().is_err() {
        return Err(ImportExportError::new("app_locked"));
    }
    export_bookmarks_to_path_impl(&state, &path, overwrite)
}

/// 只读预览待导入 JSON 文件的分组映射、冲突、凭证匹配与 SEC-1 状态。
#[tauri::command]
pub fn import_bookmarks_preview(
    path: String,
    state: State<'_, AppState>,
) -> Result<ImportPreview, ImportExportError> {
    if state.ensure_unlocked().is_err() {
        return Err(ImportExportError::new("app_locked"));
    }
    import_bookmarks_preview_impl(&state, &path)
}

/// 在单锁 `transact_import` 内执行 TOCTOU 复核、写前原子备份与批量提交。
#[tauri::command]
pub fn import_bookmarks_commit(
    request: ImportCommitRequest,
    state: State<'_, AppState>,
) -> Result<ImportCommitResult, ImportExportError> {
    if state.ensure_unlocked().is_err() {
        return Err(ImportExportError::new("app_locked"));
    }
    import_bookmarks_commit_impl(&state, request)
}

pub(crate) fn export_bookmarks_to_path_impl(
    state: &AppState,
    path: &str,
    overwrite: bool,
) -> Result<ExportResult, ImportExportError> {
    let target = validate_export_path(path, &state.data_dir, overwrite)?;

    let (groups, bookmarks, shared_names, omitted_credential_names) = {
        let _gate = state.read_credential_reference_gate();
        let slot = state.vault.lock().expect("vault slot poisoned");
        let (shared_names, omitted) = match &*slot {
            VaultSlot::Missing | VaultSlot::Locked => (HashMap::new(), true),
            VaultSlot::Unlocked { store, index } => {
                // Only include non-host-owned shared credential names.
                let mut names = HashMap::with_capacity(index.len());
                for cred in index {
                    if !store.is_host_owned(cred.id) {
                        names.insert(cred.id, cred.name.clone());
                    }
                }
                (names, false)
            }
        };
        let mut snapshot: Option<(Vec<Group>, Vec<Bookmark>)> = None;
        state
            .bookmarks
            .transact_import::<ImportExportError, _>(|groups, bookmarks| {
                snapshot = Some((groups.to_vec(), bookmarks.to_vec()));
                Ok((Vec::new(), Vec::new()))
            })?;
        let (groups, bookmarks) = snapshot.unwrap_or_default();
        (groups, bookmarks, shared_names, omitted)
    };

    let exported_at = now_rfc3339_utc();
    let doc = build_export_document(exported_at.clone(), &groups, &bookmarks, &shared_names);
    let group_count = doc.groups.len();
    let bookmark_count = doc.bookmarks.len();
    let tunnel_count = doc.tunnels.len();

    let mut json =
        serde_json::to_string_pretty(&doc).map_err(|_| ImportExportError::new("io"))?;
    json.push('\n');

    write_bytes_atomic(&target, json.as_bytes()).map_err(|_| ImportExportError::new("io"))?;

    Ok(ExportResult {
        exported_at,
        group_count,
        bookmark_count,
        tunnel_count,
        omitted_credential_names,
    })
}

pub(crate) fn import_bookmarks_preview_impl(
    state: &AppState,
    path: &str,
) -> Result<ImportPreview, ImportExportError> {
    let raw_bytes = read_import_file_bounded(path)?;
    let doc = parse_and_validate_import(&raw_bytes)?;

    let (groups, bookmarks, vault_ctx, preview_snapshot) = {
        let _gate = state.read_credential_reference_gate();
        let slot = state.vault.lock().expect("vault slot poisoned");
        let (vault_ctx, preview_snapshot) = build_vault_context(&slot);
        let mut snapshot: Option<(Vec<Group>, Vec<Bookmark>)> = None;
        state
            .bookmarks
            .transact_import::<ImportExportError, _>(|groups, bookmarks| {
                snapshot = Some((groups.to_vec(), bookmarks.to_vec()));
                Ok((Vec::new(), Vec::new()))
            })?;
        let (groups, bookmarks) = snapshot.unwrap_or_default();
        (groups, bookmarks, vault_ctx, preview_snapshot)
    };

    let preview_token = compute_preview_token(&raw_bytes, &groups, &bookmarks, &preview_snapshot);
    let group_plan = plan_groups(&doc.groups, &groups)?;
    let bookmark_previews = plan_bookmark_previews(&doc, &bookmarks, &vault_ctx);
    let summary = build_preview_summary(&group_plan, &bookmark_previews, doc.tunnels.len());

    Ok(ImportPreview {
        schema_version: doc.schema_version,
        exported_at: doc.exported_at,
        preview_token,
        vault_state: vault_ctx.state_label(),
        groups: group_plan.items,
        bookmarks: bookmark_previews,
        summary,
        existing_invalid_group_ids: group_plan.existing_invalid_ids,
    })
}

pub(crate) fn import_bookmarks_commit_impl(
    state: &AppState,
    request: ImportCommitRequest,
) -> Result<ImportCommitResult, ImportExportError> {
    let raw_bytes = read_import_file_bounded(&request.path)?;
    let doc = parse_and_validate_import(&raw_bytes)?;

    let decision_map = build_decision_map(&doc, request.decisions)?;

    let _gate = state.read_credential_reference_gate();
    let slot = state.vault.lock().expect("vault slot poisoned");
    let (vault_ctx, preview_snapshot) = build_vault_context(&slot);

    let mut commit_result: Option<ImportCommitResult> = None;
    let mut backup_file_slot: Option<String> = None;
    let data_dir = &state.data_dir;
    state
        .bookmarks
        .transact_import_with_backup::<ImportExportError, _, _>(
            |existing_groups, existing_bookmarks| {
            // 1. TOCTOU re-validation under the single StoreDoc lock.
            let current_token =
                compute_preview_token(&raw_bytes, existing_groups, existing_bookmarks, &preview_snapshot);
            if current_token != request.preview_token {
                return Err(ImportExportError::new("preview_stale"));
            }

            // 2. Plan groups & bookmark mutations inside the same lock.
            let group_plan = plan_groups(&doc.groups, existing_groups)?;
            let (groups_to_upsert, group_id_map) = materialize_groups(&doc.groups, &group_plan);

            let tunnels_by_bookmark = group_tunnels_by_bookmark(&doc.tunnels);
            let existing_by_key = index_existing_bookmarks(existing_bookmarks);

            let mut bookmarks_to_upsert = Vec::new();
            let mut bookmarks_created = 0usize;
            let mut bookmarks_overwritten = 0usize;
            let mut bookmarks_stripped = 0usize;
            let mut bookmarks_skipped = 0usize;
            let mut tunnels_imported = 0usize;
            let mut credentials_matched = 0usize;
            let mut credentials_unmatched = 0usize;
            let mut credentials_host_owned_blocked = 0usize;

            for imp in &doc.bookmarks {
                let decision = decision_map.get(&imp.id);
                let matching_existing = existing_by_key
                    .get(&(imp.host.as_str(), imp.port, imp.username.as_str()))
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);

                let preview_item =
                    evaluate_bookmark_preview(imp, matching_existing, &vault_ctx, &tunnels_by_bookmark);

                let selected_cred = validate_selected_credential(
                    decision.and_then(|d| d.selected_credential_id),
                    &preview_item,
                    &vault_ctx,
                )?;

                match preview_item.credential_match_status {
                    CredentialMatchStatus::Matched => credentials_matched += 1,
                    CredentialMatchStatus::Unmatched => credentials_unmatched += 1,
                    CredentialMatchStatus::HostOwnedBlocked => credentials_host_owned_blocked += 1,
                    _ => {}
                }

                let mapped_group_id = imp
                    .group_id
                    .and_then(|gid| group_id_map.get(&gid).copied());
                let raw_tunnels = tunnels_by_bookmark
                    .get(&imp.id)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);

                match preview_item.existing_status {
                    ExistingHostStatus::None => {
                        let policy = decision
                            .and_then(|d| d.policy)
                            .unwrap_or(ImportConflictPolicy::KeepBoth);
                        match policy {
                            ImportConflictPolicy::Skip => {
                                reject_credential_action(decision)?;
                                bookmarks_skipped += 1;
                                continue;
                            }
                            ImportConflictPolicy::KeepBoth => {
                                reject_credential_action(decision)?;
                            }
                            ImportConflictPolicy::Overwrite
                            | ImportConflictPolicy::OverwriteStripCredential => {
                                return Err(ImportExportError::new("invalid_conflict_policy"));
                            }
                        }
                        let credential_id = selected_cred.or(preview_item.matched_credential_id);
                        let new_tunnels = clone_tunnels_with_new_ids(raw_tunnels);
                        tunnels_imported += new_tunnels.len();
                        bookmarks_to_upsert.push(Bookmark {
                            id: Uuid::new_v4(),
                            name: imp.name.clone(),
                            group_id: mapped_group_id,
                            host: imp.host.clone(),
                            port: imp.port,
                            username: imp.username.clone(),
                            credential_id,
                            color: imp.color.clone(),
                            favorite: imp.favorite,
                            last_connected_at: None,
                            tunnels: new_tunnels,
                        });
                        bookmarks_created += 1;
                    }
                    ExistingHostStatus::AmbiguousExistingHost => {
                        let policy = decision
                            .and_then(|d| d.policy)
                            .unwrap_or(preview_item.default_policy);
                        match policy {
                            ImportConflictPolicy::Skip => {
                                reject_credential_action(decision)?;
                                bookmarks_skipped += 1;
                            }
                            ImportConflictPolicy::KeepBoth => {
                                reject_credential_action(decision)?;
                                let credential_id =
                                    selected_cred.or(preview_item.matched_credential_id);
                                let new_tunnels = clone_tunnels_with_new_ids(raw_tunnels);
                                tunnels_imported += new_tunnels.len();
                                bookmarks_to_upsert.push(Bookmark {
                                    id: Uuid::new_v4(),
                                    name: imp.name.clone(),
                                    group_id: mapped_group_id,
                                    host: imp.host.clone(),
                                    port: imp.port,
                                    username: imp.username.clone(),
                                    credential_id,
                                    color: imp.color.clone(),
                                    favorite: imp.favorite,
                                    last_connected_at: None,
                                    tunnels: new_tunnels,
                                });
                                bookmarks_created += 1;
                            }
                            ImportConflictPolicy::Overwrite
                            | ImportConflictPolicy::OverwriteStripCredential => {
                                return Err(ImportExportError::new("ambiguous_existing_host"));
                            }
                        }
                    }
                    ExistingHostStatus::Single => {
                        let existing = matching_existing[0];
                        let policy = decision
                            .and_then(|d| d.policy)
                            .unwrap_or(preview_item.default_policy);

                        match policy {
                            ImportConflictPolicy::Skip => {
                                reject_credential_action(decision)?;
                                bookmarks_skipped += 1;
                            }
                            ImportConflictPolicy::KeepBoth => {
                                reject_credential_action(decision)?;
                                let credential_id =
                                    selected_cred.or(preview_item.matched_credential_id);
                                let new_tunnels = clone_tunnels_with_new_ids(raw_tunnels);
                                tunnels_imported += new_tunnels.len();
                                bookmarks_to_upsert.push(Bookmark {
                                    id: Uuid::new_v4(),
                                    name: imp.name.clone(),
                                    group_id: mapped_group_id,
                                    host: imp.host.clone(),
                                    port: imp.port,
                                    username: imp.username.clone(),
                                    credential_id,
                                    color: imp.color.clone(),
                                    favorite: imp.favorite,
                                    last_connected_at: None,
                                    tunnels: new_tunnels,
                                });
                                bookmarks_created += 1;
                            }
                            ImportConflictPolicy::Overwrite => {
                                match preview_item.existing_credential_status {
                                    ExistingCredentialStatus::VaultLocked => {
                                        return Err(
                                            ImportExportError::new("overwrite_forbidden")
                                                .with_detail("vault_locked"),
                                        );
                                    }
                                    ExistingCredentialStatus::HostOwnedInvalid => {
                                        return Err(
                                            ImportExportError::new("overwrite_forbidden")
                                                .with_detail("host_owned_binding_invalid"),
                                        );
                                    }
                                    ExistingCredentialStatus::None
                                    | ExistingCredentialStatus::Shared
                                    | ExistingCredentialStatus::HostOwnedValid => {}
                                }

                                let action = match decision.and_then(|d| d.credential_action) {
                                    Some(explicit) => explicit,
                                    None if selected_cred.is_some() => {
                                        ExistingCredentialAction::UseImport
                                    }
                                    None => preview_item.default_credential_action,
                                };

                                let credential_id = resolve_overwrite_credential_id(
                                    existing.credential_id,
                                    action,
                                    preview_item.matched_credential_id,
                                    selected_cred,
                                )?;

                                let new_tunnels = clone_tunnels_with_new_ids(raw_tunnels);
                                tunnels_imported += new_tunnels.len();
                                bookmarks_to_upsert.push(Bookmark {
                                    id: existing.id,
                                    name: imp.name.clone(),
                                    group_id: mapped_group_id,
                                    host: existing.host.clone(),
                                    port: existing.port,
                                    username: existing.username.clone(),
                                    credential_id,
                                    color: imp.color.clone(),
                                    favorite: imp.favorite,
                                    last_connected_at: existing.last_connected_at,
                                    tunnels: new_tunnels,
                                });
                                bookmarks_overwritten += 1;
                            }
                            ImportConflictPolicy::OverwriteStripCredential => {
                                match preview_item.existing_credential_status {
                                    ExistingCredentialStatus::VaultLocked => {
                                        return Err(
                                            ImportExportError::new("overwrite_forbidden")
                                                .with_detail("vault_locked"),
                                        );
                                    }
                                    ExistingCredentialStatus::HostOwnedInvalid => {}
                                    ExistingCredentialStatus::None
                                    | ExistingCredentialStatus::Shared
                                    | ExistingCredentialStatus::HostOwnedValid => {
                                        return Err(ImportExportError::new(
                                            "invalid_conflict_policy",
                                        ));
                                    }
                                }
                                reject_credential_action(decision)?;

                                let new_tunnels = clone_tunnels_with_new_ids(raw_tunnels);
                                tunnels_imported += new_tunnels.len();
                                bookmarks_to_upsert.push(Bookmark {
                                    id: existing.id,
                                    name: imp.name.clone(),
                                    group_id: mapped_group_id,
                                    host: existing.host.clone(),
                                    port: existing.port,
                                    username: existing.username.clone(),
                                    credential_id: None,
                                    color: imp.color.clone(),
                                    favorite: imp.favorite,
                                    last_connected_at: existing.last_connected_at,
                                    tunnels: new_tunnels,
                                });
                                bookmarks_stripped += 1;
                            }
                        }
                    }
                }
            }

            if existing_bookmarks.len().saturating_add(bookmarks_created) > MAX_MERGED_BOOKMARKS {
                return Err(ImportExportError::new("store_limit_exceeded"));
            }

            let groups_created = group_plan.created_count;
            let groups_reused = group_plan.reused_count;

            commit_result = Some(ImportCommitResult {
                backup_file: None,
                groups_created,
                groups_reused,
                bookmarks_created,
                bookmarks_overwritten,
                bookmarks_stripped,
                bookmarks_skipped,
                tunnels_imported,
                credentials_matched,
                credentials_unmatched,
                credentials_host_owned_blocked,
            });

            // 4. Return both sets for single atomic write + dual rollback on failure.
            // Pre-import backup (.bak-import-*) runs AFTER .bak-schema-* via transact_import_with_backup.
            Ok((groups_to_upsert, bookmarks_to_upsert))
        },
        || {
            backup_file_slot = create_import_backup(data_dir)?;
            Ok(())
        },
        )?;

    let mut result = commit_result.unwrap_or(ImportCommitResult {
        backup_file: None,
        groups_created: 0,
        groups_reused: 0,
        bookmarks_created: 0,
        bookmarks_overwritten: 0,
        bookmarks_stripped: 0,
        bookmarks_skipped: 0,
        tunnels_imported: 0,
        credentials_matched: 0,
        credentials_unmatched: 0,
        credentials_host_owned_blocked: 0,
    });
    result.backup_file = backup_file_slot;
    Ok(result)
}

// —— Path guards (§4.1 & §4.2) ——

fn validate_path_syntax(path: &str) -> Result<PathBuf, ImportExportError> {
    if path.is_empty()
        || path.ends_with(['\\', '/'])
        || path.chars().any(is_forbidden_target_char)
    {
        return Err(ImportExportError::new("unsafe_path"));
    }

    // Reject Windows Alternate Data Streams: no ':' except optional drive prefix `X:\` or `X:/`.
    let bytes = path.as_bytes();
    let rest = if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
    {
        &path[2..]
    } else {
        path
    };
    if rest.contains(':') {
        return Err(ImportExportError::new("unsafe_path"));
    }

    let candidate = PathBuf::from(path);
    if !candidate.is_absolute() {
        return Err(ImportExportError::new("unsafe_path"));
    }

    for component in candidate.components() {
        match component {
            Component::ParentDir | Component::CurDir => {
                return Err(ImportExportError::new("unsafe_path"));
            }
            Component::Prefix(prefix) => {
                #[cfg(windows)]
                {
                    use std::path::Prefix;
                    if matches!(
                        prefix.kind(),
                        Prefix::Verbatim(_)
                            | Prefix::VerbatimUNC(_, _)
                            | Prefix::VerbatimDisk(_)
                            | Prefix::DeviceNS(_)
                    ) {
                        return Err(ImportExportError::new("unsafe_path"));
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = prefix;
                }
            }
            Component::Normal(seg) => {
                let Some(seg_str) = seg.to_str() else {
                    return Err(ImportExportError::new("unsafe_path"));
                };
                if seg_str.contains(':') || is_windows_reserved_name(seg_str) {
                    return Err(ImportExportError::new("unsafe_path"));
                }
            }
            Component::RootDir => {}
        }
    }

    if candidate.file_name().is_none() {
        return Err(ImportExportError::new("unsafe_path"));
    }

    Ok(candidate)
}

fn is_windows_reserved_name(segment: &str) -> bool {
    let trimmed = segment.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        return true;
    }
    let stem = trimmed.split('.').next().unwrap_or("").trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn has_extension_ignore_ascii_case(path: &Path, expected_ext: &str) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if name.ends_with(['.', ' ']) {
        return false;
    }
    let Some(dot_pos) = name.rfind('.') else {
        return false;
    };
    if dot_pos == 0 {
        return false;
    }
    name[dot_pos + 1..].eq_ignore_ascii_case(expected_ext)
}

#[cfg(windows)]
fn reject_link_ancestors(dir: &Path, allow_missing_tail: bool) -> Result<(), ImportExportError> {
    let mut cursor = PathBuf::new();
    for comp in dir.components() {
        cursor.push(comp);
        if !matches!(comp, Component::Normal(_)) {
            continue;
        }
        match std::fs::symlink_metadata(&cursor) {
            Ok(meta) => {
                if is_link_like(&meta) {
                    return Err(ImportExportError::new("unsafe_path"));
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound && allow_missing_tail => break,
            Err(_) => return Err(ImportExportError::new("unsafe_path")),
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn reject_link_ancestors(_dir: &Path, _allow_missing_tail: bool) -> Result<(), ImportExportError> {
    Ok(())
}

/// 供 `sync_commands` 复用的通用导出路径校验（指定扩展名，拒 `<app_data_dir>` / ADS / 保留名 / symlink / 未确认覆写）。
pub(crate) fn validate_export_path_with_ext(
    path: &str,
    data_dir: &Path,
    overwrite: bool,
    expected_ext: &str,
) -> Result<PathBuf, ImportExportError> {
    let target = validate_path_syntax(path)?;
    if !has_extension_ignore_ascii_case(&target, expected_ext) {
        return Err(ImportExportError::new("unsafe_path"));
    }

    let parent = target
        .parent()
        .ok_or_else(|| ImportExportError::new("unsafe_path"))?;

    // Verify parent directory exists, is a real directory, and is not link-like.
    let parent_meta = std::fs::symlink_metadata(parent)
        .map_err(|_| ImportExportError::new("unsafe_path"))?;
    if is_link_like(&parent_meta) || !parent_meta.is_dir() {
        return Err(ImportExportError::new("unsafe_path"));
    }

    reject_link_ancestors(parent, false)?;

    // Reject `<app_data_dir>` and any subpath inside it.
    let canon_parent =
        std::fs::canonicalize(parent).map_err(|_| ImportExportError::new("unsafe_path"))?;
    let canon_data_dir =
        std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    if is_same_or_inside(&canon_parent, &canon_data_dir) {
        return Err(ImportExportError::new("unsafe_path"));
    }

    // Check target if it already exists (without following symlinks/junctions).
    match std::fs::symlink_metadata(&target) {
        Ok(meta) => {
            if is_link_like(&meta) || !meta.is_file() {
                return Err(ImportExportError::new("unsafe_path"));
            }
            if !overwrite {
                return Err(ImportExportError::new("target_exists"));
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(_) => return Err(ImportExportError::new("unsafe_path")),
    }

    Ok(target)
}

fn validate_export_path(
    path: &str,
    data_dir: &Path,
    overwrite: bool,
) -> Result<PathBuf, ImportExportError> {
    validate_export_path_with_ext(path, data_dir, overwrite, "json")
}

fn normalized_comparable_components(path: &Path) -> Vec<String> {
    let raw = path.to_string_lossy();
    let stripped = if cfg!(windows) {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{unc}")
        } else if let Some(plain) = raw.strip_prefix(r"\\?\") {
            plain.to_owned()
        } else {
            raw.into_owned()
        }
    } else {
        raw.into_owned()
    };

    Path::new(&stripped)
        .components()
        .map(|c| {
            let s = c.as_os_str().to_string_lossy();
            if cfg!(windows) {
                s.to_lowercase()
            } else {
                s.into_owned()
            }
        })
        .collect()
}

fn is_same_or_inside(candidate: &Path, base: &Path) -> bool {
    let cand_parts = normalized_comparable_components(candidate);
    let base_parts = normalized_comparable_components(base);
    if base_parts.is_empty() || cand_parts.len() < base_parts.len() {
        return false;
    }
    cand_parts[..base_parts.len()] == base_parts[..]
}

/// 供 `sync_commands` 复用的通用有界导入读取（指定扩展名与字节上限，拒链接/ADS/保留名）。
pub(crate) fn read_import_file_bounded_with_ext(
    path: &str,
    expected_ext: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, ImportExportError> {
    let target = validate_path_syntax(path)?;
    if !has_extension_ignore_ascii_case(&target, expected_ext) {
        return Err(ImportExportError::new("unsafe_path"));
    }

    if let Some(parent) = target.parent() {
        reject_link_ancestors(parent, true)?;
    }

    let meta = std::fs::symlink_metadata(&target).map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            ImportExportError::new("file_not_found")
        } else {
            ImportExportError::new("unsafe_path")
        }
    })?;
    if is_link_like(&meta) || !meta.is_file() {
        return Err(ImportExportError::new("unsafe_path"));
    }

    let mut open_opts = std::fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        open_opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = open_opts.open(&target).map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            ImportExportError::new("file_not_found")
        } else {
            ImportExportError::new("io")
        }
    })?;
    let opened_meta = file.metadata().map_err(|_| ImportExportError::new("io"))?;
    if is_link_like(&opened_meta) || !opened_meta.is_file() {
        return Err(ImportExportError::new("unsafe_path"));
    }

    let mut bytes = Vec::new();
    let limit = (max_bytes as u64).saturating_add(1);
    file.take(limit)
        .read_to_end(&mut bytes)
        .map_err(|_| ImportExportError::new("io"))?;
    if bytes.len() > max_bytes {
        return Err(ImportExportError::new("file_too_large"));
    }
    Ok(bytes)
}

fn read_import_file_bounded(path: &str) -> Result<Vec<u8>, ImportExportError> {
    read_import_file_bounded_with_ext(path, "json", MAX_IMPORT_FILE_BYTES)
}

// —— Atomic pre-import backup (§6.2) ——

fn create_import_backup(data_dir: &Path) -> Result<Option<String>, ImportExportError> {
    let source = data_dir.join("bookmarks.json");
    let meta = match std::fs::symlink_metadata(&source) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(ImportExportError::new("backup_failed").with_detail("source_unreadable"));
        }
    };
    if is_link_like(&meta) || !meta.is_file() {
        return Err(ImportExportError::new("backup_failed").with_detail("source_unsafe"));
    }
    let bytes = std::fs::read(&source)
        .map_err(|_| ImportExportError::new("backup_failed").with_detail("source_unreadable"))?;
    let unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    write_import_backup_bytes(data_dir, unix_ms, &bytes)
}

fn write_import_backup_bytes(
    data_dir: &Path,
    unix_ms: u128,
    bytes: &[u8],
) -> Result<Option<String>, ImportExportError> {
    let mut attempt = 0u32;
    loop {
        let name = if attempt == 0 {
            format!("{BOOKMARKS_BACKUP_PREFIX}import-{unix_ms}")
        } else {
            format!("{BOOKMARKS_BACKUP_PREFIX}import-{unix_ms}-{attempt}")
        };
        let target = data_dir.join(&name);
        if path_exists_no_follow(&target) {
            attempt = attempt
                .checked_add(1)
                .ok_or_else(|| ImportExportError::new("backup_failed"))?;
            continue;
        }
        match write_backup_new(&target, bytes) {
            Ok(()) => return Ok(Some(name)),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => {
                attempt = attempt
                    .checked_add(1)
                    .ok_or_else(|| ImportExportError::new("backup_failed"))?;
            }
            Err(_) => {
                return Err(ImportExportError::new("backup_failed"));
            }
        }
    }
}

// —— Vault snapshot & matching (§5.4) ——

enum VaultContext {
    Missing,
    Locked,
    Unlocked(Box<UnlockedVaultInfo>),
}

impl VaultContext {
    fn state_label(&self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Locked => "locked",
            Self::Unlocked(_) => "unlocked",
        }
    }
}

struct UnlockedVaultInfo {
    index_ids: HashSet<Uuid>,
    host_owned_ids: BTreeSet<Uuid>,
    bindings: HashMap<Uuid, HostBinding>,
    shared_by_name: HashMap<String, Vec<CredentialCandidate>>,
    host_owned_names: HashSet<String>,
}

fn build_vault_context(slot: &VaultSlot) -> (VaultContext, PreviewVaultSnapshot) {
    match slot {
        VaultSlot::Missing => (VaultContext::Missing, PreviewVaultSnapshot::Missing),
        VaultSlot::Locked => (VaultContext::Locked, PreviewVaultSnapshot::Locked),
        VaultSlot::Unlocked { store, index } => {
            let bindings = store.bindings_snapshot();
            let mut host_owned_ids = store.host_owned_snapshot();
            host_owned_ids.extend(bindings.keys().copied());
            let mut index_ids = HashSet::with_capacity(index.len());
            let mut shared_by_name: HashMap<String, Vec<CredentialCandidate>> = HashMap::new();
            let mut host_owned_names: HashSet<String> = HashSet::new();
            let mut cred_snapshots = Vec::with_capacity(index.len());

            for cred in index {
                index_ids.insert(cred.id);
                let is_owned = store.is_host_owned(cred.id);
                if is_owned {
                    host_owned_ids.insert(cred.id);
                    host_owned_names.insert(cred.name.clone());
                } else {
                    shared_by_name
                        .entry(cred.name.clone())
                        .or_default()
                        .push(CredentialCandidate {
                            id: cred.id,
                            name: cred.name.clone(),
                        });
                }
                cred_snapshots.push(PreviewCredentialSnapshot {
                    id: cred.id,
                    name: cred.name.clone(),
                    is_host_owned: is_owned,
                    binding: bindings.get(&cred.id).cloned(),
                });
            }

            for list in shared_by_name.values_mut() {
                list.sort_by_key(|c| c.id);
            }

            let info = UnlockedVaultInfo {
                index_ids,
                host_owned_ids: host_owned_ids.clone(),
                bindings,
                shared_by_name,
                host_owned_names,
            };
            let snap = PreviewVaultSnapshot::Unlocked {
                credentials: cred_snapshots,
                host_owned: host_owned_ids,
            };
            (VaultContext::Unlocked(Box::new(info)), snap)
        }
    }
}

fn match_credential_by_name(
    credential_name: Option<&str>,
    vault: &VaultContext,
) -> (CredentialMatchStatus, Option<Uuid>, Vec<CredentialCandidate>) {
    let Some(name) = credential_name else {
        return (CredentialMatchStatus::None, None, Vec::new());
    };
    match vault {
        VaultContext::Missing | VaultContext::Locked => {
            (CredentialMatchStatus::VaultLocked, None, Vec::new())
        }
        VaultContext::Unlocked(info) => match info.shared_by_name.get(name) {
            Some(list) if list.len() == 1 => {
                (CredentialMatchStatus::Matched, Some(list[0].id), Vec::new())
            }
            Some(list) if list.len() > 1 => {
                (CredentialMatchStatus::Ambiguous, None, list.clone())
            }
            _ => {
                if info.host_owned_names.contains(name) {
                    (CredentialMatchStatus::HostOwnedBlocked, None, Vec::new())
                } else {
                    (CredentialMatchStatus::Unmatched, None, Vec::new())
                }
            }
        },
    }
}

fn evaluate_existing_credential(
    existing: &Bookmark,
    imported: &ExportBookmark,
    vault: &VaultContext,
) -> (ExistingCredentialStatus, Option<&'static str>) {
    let Some(cred_id) = existing.credential_id else {
        return (ExistingCredentialStatus::None, None);
    };
    let VaultContext::Unlocked(info) = vault else {
        return (ExistingCredentialStatus::VaultLocked, Some("vault_locked"));
    };
    if !info.host_owned_ids.contains(&cred_id) {
        return (ExistingCredentialStatus::Shared, None);
    }

    // SEC-1 5-point check (strictly reuses tk_core::credential_target::binding_allows_bookmark).
    if !info.index_ids.contains(&cred_id) {
        return (ExistingCredentialStatus::HostOwnedInvalid, Some("index_missing"));
    }
    let Some(binding) = info.bindings.get(&cred_id) else {
        return (ExistingCredentialStatus::HostOwnedInvalid, Some("binding_missing"));
    };
    if binding.owner_bookmark_id != existing.id {
        return (ExistingCredentialStatus::HostOwnedInvalid, Some("owner_mismatch"));
    }
    if binding.state != HostBindingState::Confirmed {
        return (ExistingCredentialStatus::HostOwnedInvalid, Some("legacy_unconfirmed"));
    }
    if binding
        .target
        .as_ref()
        .is_none_or(|t| t.validate().is_err())
    {
        return (ExistingCredentialStatus::HostOwnedInvalid, Some("target_invalid"));
    }

    let check_bookmark = Bookmark {
        id: existing.id,
        name: existing.name.clone(),
        group_id: existing.group_id,
        host: imported.host.clone(),
        port: imported.port,
        username: imported.username.clone(),
        credential_id: existing.credential_id,
        color: existing.color.clone(),
        favorite: existing.favorite,
        last_connected_at: existing.last_connected_at,
        tunnels: Vec::new(),
    };
    if binding_allows_bookmark(cred_id, binding, &check_bookmark) {
        (ExistingCredentialStatus::HostOwnedValid, None)
    } else {
        (ExistingCredentialStatus::HostOwnedInvalid, Some("target_mismatch"))
    }
}

fn validate_selected_credential(
    selected: Option<Uuid>,
    preview_item: &ImportBookmarkPreviewItem,
    vault: &VaultContext,
) -> Result<Option<Uuid>, ImportExportError> {
    let Some(chosen) = selected else {
        return Ok(None);
    };
    let VaultContext::Unlocked(info) = vault else {
        return Err(ImportExportError::new("invalid_credential_selection"));
    };
    if !info.index_ids.contains(&chosen) || info.host_owned_ids.contains(&chosen) {
        return Err(ImportExportError::new("invalid_credential_selection"));
    }
    let matches_item = match preview_item.credential_match_status {
        CredentialMatchStatus::Ambiguous => preview_item
            .credential_candidates
            .iter()
            .any(|c| c.id == chosen),
        CredentialMatchStatus::Matched => preview_item.matched_credential_id == Some(chosen),
        _ => false,
    };
    if !matches_item {
        return Err(ImportExportError::new("invalid_credential_selection"));
    }
    Ok(Some(chosen))
}

fn reject_credential_action(
    decision: Option<&ImportBookmarkDecision>,
) -> Result<(), ImportExportError> {
    if decision.is_some_and(|d| d.credential_action.is_some()) {
        return Err(ImportExportError::new("invalid_credential_selection"));
    }
    Ok(())
}

fn resolve_overwrite_credential_id(
    existing_cred: Option<Uuid>,
    action: ExistingCredentialAction,
    matched_cred: Option<Uuid>,
    selected_cred: Option<Uuid>,
) -> Result<Option<Uuid>, ImportExportError> {
    match action {
        ExistingCredentialAction::Strip => {
            if selected_cred.is_some() {
                return Err(ImportExportError::new("invalid_credential_selection"));
            }
            Ok(None)
        }
        ExistingCredentialAction::KeepExisting => {
            if selected_cred.is_some() {
                return Err(ImportExportError::new("invalid_credential_selection"));
            }
            Ok(existing_cred)
        }
        ExistingCredentialAction::UseImport => {
            let Some(chosen) = selected_cred.or(matched_cred) else {
                return Err(ImportExportError::new("invalid_credential_selection"));
            };
            Ok(Some(chosen))
        }
    }
}

// —— Group mapping (§5.2) ——

struct GroupPlan {
    items: Vec<ImportGroupPreviewItem>,
    existing_invalid_ids: Vec<Uuid>,
    created_count: usize,
    reused_count: usize,
}

fn build_existing_group_index(existing: &[Group]) -> (HashMap<Vec<String>, Vec<Uuid>>, Vec<Uuid>) {
    let by_id: HashMap<Uuid, &Group> = existing.iter().map(|g| (g.id, g)).collect();
    let mut path_to_ids: HashMap<Vec<String>, Vec<Uuid>> = HashMap::new();
    let mut invalid_ids = Vec::new();
    let mut visited = HashSet::new();

    for group in existing {
        visited.clear();
        let mut segments = Vec::new();
        let mut cursor = group.id;
        let valid = loop {
            if !visited.insert(cursor) {
                break false; // cycle
            }
            let Some(node) = by_id.get(&cursor) else {
                break false; // dangling parent
            };
            segments.push(node.name.trim().to_owned());
            match node.parent_id {
                Some(parent_id) => cursor = parent_id,
                None => break true,
            }
        };
        if valid {
            segments.reverse();
            path_to_ids.entry(segments).or_default().push(group.id);
        } else {
            invalid_ids.push(group.id);
        }
    }

    for ids in path_to_ids.values_mut() {
        ids.sort();
    }
    invalid_ids.sort();
    (path_to_ids, invalid_ids)
}

fn import_group_order(import_groups: &[ExportGroup]) -> Vec<usize> {
    let by_id: HashMap<Uuid, (usize, &ExportGroup)> = import_groups
        .iter()
        .enumerate()
        .map(|(idx, g)| (g.id, (idx, g)))
        .collect();
    let mut depth_pairs: Vec<(usize, usize)> = Vec::with_capacity(import_groups.len());
    for (idx, g) in import_groups.iter().enumerate() {
        let mut depth = 0usize;
        let mut cursor = g.parent_id;
        let mut visited = HashSet::new();
        while let Some(pid) = cursor {
            if !visited.insert(pid) {
                break;
            }
            depth += 1;
            cursor = by_id.get(&pid).and_then(|(_, parent)| parent.parent_id);
        }
        depth_pairs.push((depth, idx));
    }
    depth_pairs.sort_by_key(|&(depth, idx)| (depth, idx));
    depth_pairs.into_iter().map(|(_, idx)| idx).collect()
}

fn plan_groups(
    import_groups: &[ExportGroup],
    existing_groups: &[Group],
) -> Result<GroupPlan, ImportExportError> {
    let (existing_paths, existing_invalid_ids) = build_existing_group_index(existing_groups);
    let order = import_group_order(import_groups);

    let mut path_cache: HashMap<Uuid, Vec<String>> = HashMap::with_capacity(import_groups.len());
    let mut status_cache: HashMap<Uuid, GroupMappingStatus> =
        HashMap::with_capacity(import_groups.len());
    let mut depth_cache: HashMap<Uuid, usize> = HashMap::with_capacity(import_groups.len());
    let mut items_by_idx: Vec<Option<ImportGroupPreviewItem>> = vec![None; import_groups.len()];

    let mut created_count = 0usize;
    let mut reused_count = 0usize;

    for idx in order {
        let g = &import_groups[idx];
        let (path, depth) = match g.parent_id {
            None => (vec![g.name.trim().to_owned()], 1usize),
            Some(pid) => {
                let mut parent_path = path_cache.get(&pid).cloned().unwrap_or_default();
                parent_path.push(g.name.trim().to_owned());
                let parent_depth = depth_cache.get(&pid).copied().unwrap_or(0);
                (parent_path, parent_depth + 1)
            }
        };
        if depth > MAX_GROUP_DEPTH {
            return Err(ImportExportError::new("group_depth_exceeded")
                .with_field("groups.parent_id")
                .with_index(idx)
                .with_id(g.id));
        }
        let parent_ambiguous = g
            .parent_id
            .is_some_and(|pid| status_cache.get(&pid) == Some(&GroupMappingStatus::AmbiguousExisting));

        let (status, target_group_id, existing_match_count) = if parent_ambiguous {
            let count = existing_paths.get(&path).map_or(0, Vec::len);
            (GroupMappingStatus::AmbiguousExisting, None, count)
        } else {
            match existing_paths.get(&path) {
                Some(matches) if matches.len() == 1 => {
                    (GroupMappingStatus::Reuse, Some(matches[0]), 1)
                }
                Some(matches) if matches.len() > 1 => {
                    (GroupMappingStatus::AmbiguousExisting, None, matches.len())
                }
                _ => (GroupMappingStatus::Create, None, 0),
            }
        };

        if status == GroupMappingStatus::Reuse {
            reused_count += 1;
        } else {
            created_count += 1;
        }

        path_cache.insert(g.id, path.clone());
        status_cache.insert(g.id, status);
        depth_cache.insert(g.id, depth);
        items_by_idx[idx] = Some(ImportGroupPreviewItem {
            import_id: g.id,
            name: g.name.clone(),
            path,
            status,
            target_group_id,
            existing_match_count,
        });
    }

    if existing_groups.len().saturating_add(created_count) > MAX_MERGED_GROUPS {
        return Err(ImportExportError::new("store_limit_exceeded").with_field("groups"));
    }

    Ok(GroupPlan {
        items: items_by_idx.into_iter().flatten().collect(),
        existing_invalid_ids,
        created_count,
        reused_count,
    })
}

fn materialize_groups(
    import_groups: &[ExportGroup],
    plan: &GroupPlan,
) -> (Vec<Group>, HashMap<Uuid, Uuid>) {
    let order = import_group_order(import_groups);
    let plan_by_id: HashMap<Uuid, &ImportGroupPreviewItem> =
        plan.items.iter().map(|i| (i.import_id, i)).collect();
    let mut id_map: HashMap<Uuid, Uuid> = HashMap::with_capacity(import_groups.len());
    let mut to_upsert = Vec::new();

    for idx in order {
        let g = &import_groups[idx];
        let item = plan_by_id[&g.id];
        if item.status == GroupMappingStatus::Reuse
            && let Some(existing_id) = item.target_group_id
        {
            id_map.insert(g.id, existing_id);
        } else {
            let new_id = Uuid::new_v4();
            let parent_id = g.parent_id.and_then(|pid| id_map.get(&pid).copied());
            id_map.insert(g.id, new_id);
            to_upsert.push(Group {
                id: new_id,
                name: g.name.clone(),
                parent_id,
            });
        }
    }

    (to_upsert, id_map)
}

// —— Bookmark preview & planning (§5.3 & §5.4) ——

fn index_existing_bookmarks<'a>(
    existing: &'a [Bookmark],
) -> HashMap<(&'a str, u16, &'a str), Vec<&'a Bookmark>> {
    let mut map: HashMap<(&'a str, u16, &'a str), Vec<&'a Bookmark>> = HashMap::new();
    for b in existing {
        map.entry((b.host.as_str(), b.port, b.username.as_str()))
            .or_default()
            .push(b);
    }
    map
}

fn group_tunnels_by_bookmark(tunnels: &[ExportTunnel]) -> HashMap<Uuid, Vec<&ExportTunnel>> {
    let mut map: HashMap<Uuid, Vec<&ExportTunnel>> = HashMap::new();
    for t in tunnels {
        map.entry(t.bookmark_id).or_default().push(t);
    }
    map
}

fn clone_tunnels_with_new_ids(raw: &[&ExportTunnel]) -> Vec<TunnelRule> {
    raw.iter()
        .map(|t| TunnelRule {
            id: Uuid::new_v4(),
            kind: t.kind,
            bind_host: t.bind_host.clone(),
            bind_port: t.bind_port,
            target_host: t.target_host.clone(),
            target_port: t.target_port,
            enabled: t.enabled,
        })
        .collect()
}

fn evaluate_bookmark_preview(
    imp: &ExportBookmark,
    matching_existing: &[&Bookmark],
    vault: &VaultContext,
    tunnels_by_bookmark: &HashMap<Uuid, Vec<&ExportTunnel>>,
) -> ImportBookmarkPreviewItem {
    let tunnel_count = tunnels_by_bookmark.get(&imp.id).map_or(0, Vec::len);
    let (credential_match_status, matched_credential_id, credential_candidates) =
        match_credential_by_name(imp.credential_name.as_deref(), vault);

    let (
        existing_status,
        existing_bookmark_id,
        existing_bookmark_name,
        existing_credential_status,
        existing_credential_reason,
        allowed_policies,
        default_policy,
        default_credential_action,
    ) = match matching_existing.len() {
        0 => (
            ExistingHostStatus::None,
            None,
            None,
            ExistingCredentialStatus::None,
            None,
            vec![ImportConflictPolicy::KeepBoth, ImportConflictPolicy::Skip],
            ImportConflictPolicy::KeepBoth,
            ExistingCredentialAction::UseImport,
        ),
        1 => {
            let existing = matching_existing[0];
            let (cred_status, cred_reason) = evaluate_existing_credential(existing, imp, vault);
            let (allowed, def_policy, def_action) = match cred_status {
                ExistingCredentialStatus::None => {
                    let act = if credential_match_status == CredentialMatchStatus::Matched {
                        ExistingCredentialAction::UseImport
                    } else {
                        ExistingCredentialAction::KeepExisting
                    };
                    (
                        vec![
                            ImportConflictPolicy::Skip,
                            ImportConflictPolicy::Overwrite,
                            ImportConflictPolicy::KeepBoth,
                        ],
                        ImportConflictPolicy::Overwrite,
                        act,
                    )
                }
                ExistingCredentialStatus::Shared => {
                    let act = if credential_match_status == CredentialMatchStatus::Matched {
                        ExistingCredentialAction::UseImport
                    } else {
                        ExistingCredentialAction::KeepExisting
                    };
                    (
                        vec![
                            ImportConflictPolicy::Skip,
                            ImportConflictPolicy::Overwrite,
                            ImportConflictPolicy::KeepBoth,
                        ],
                        ImportConflictPolicy::Overwrite,
                        act,
                    )
                }
                ExistingCredentialStatus::HostOwnedValid => (
                    vec![
                        ImportConflictPolicy::Skip,
                        ImportConflictPolicy::Overwrite,
                        ImportConflictPolicy::KeepBoth,
                    ],
                    ImportConflictPolicy::Overwrite,
                    ExistingCredentialAction::KeepExisting,
                ),
                ExistingCredentialStatus::HostOwnedInvalid => (
                    vec![
                        ImportConflictPolicy::Skip,
                        ImportConflictPolicy::KeepBoth,
                        ImportConflictPolicy::OverwriteStripCredential,
                    ],
                    ImportConflictPolicy::Skip,
                    ExistingCredentialAction::Strip,
                ),
                ExistingCredentialStatus::VaultLocked => (
                    vec![ImportConflictPolicy::Skip, ImportConflictPolicy::KeepBoth],
                    ImportConflictPolicy::Skip,
                    ExistingCredentialAction::KeepExisting,
                ),
            };
            (
                ExistingHostStatus::Single,
                Some(existing.id),
                Some(existing.name.clone()),
                cred_status,
                cred_reason,
                allowed,
                def_policy,
                def_action,
            )
        }
        _ => (
            ExistingHostStatus::AmbiguousExistingHost,
            None,
            None,
            ExistingCredentialStatus::None,
            None,
            vec![ImportConflictPolicy::Skip, ImportConflictPolicy::KeepBoth],
            ImportConflictPolicy::Skip,
            ExistingCredentialAction::KeepExisting,
        ),
    };

    ImportBookmarkPreviewItem {
        import_id: imp.id,
        name: imp.name.clone(),
        host: imp.host.clone(),
        port: imp.port,
        username: imp.username.clone(),
        import_group_id: imp.group_id,
        tunnel_count,
        existing_status,
        existing_bookmark_id,
        existing_bookmark_name,
        existing_match_count: matching_existing.len(),
        existing_credential_status,
        existing_credential_reason,
        credential_match_status,
        credential_name: imp.credential_name.clone(),
        matched_credential_id,
        credential_candidates,
        allowed_policies,
        default_policy,
        default_credential_action,
    }
}

fn plan_bookmark_previews(
    doc: &ExportDocumentV1,
    existing_bookmarks: &[Bookmark],
    vault: &VaultContext,
) -> Vec<ImportBookmarkPreviewItem> {
    let existing_by_key = index_existing_bookmarks(existing_bookmarks);
    let tunnels_by_bookmark = group_tunnels_by_bookmark(&doc.tunnels);

    doc.bookmarks
        .iter()
        .map(|imp| {
            let matching = existing_by_key
                .get(&(imp.host.as_str(), imp.port, imp.username.as_str()))
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            evaluate_bookmark_preview(imp, matching, vault, &tunnels_by_bookmark)
        })
        .collect()
}

fn build_preview_summary(
    group_plan: &GroupPlan,
    bookmarks: &[ImportBookmarkPreviewItem],
    tunnels_total: usize,
) -> ImportPreviewSummary {
    let mut bookmarks_new = 0usize;
    let mut bookmarks_conflict = 0usize;
    let mut bookmarks_ambiguous_existing = 0usize;
    let mut bookmarks_sec1_blocked = 0usize;
    let mut credentials_matched = 0usize;
    let mut credentials_unmatched = 0usize;
    let mut credentials_ambiguous = 0usize;
    let mut credentials_host_owned_blocked = 0usize;

    for b in bookmarks {
        match b.existing_status {
            ExistingHostStatus::None => bookmarks_new += 1,
            ExistingHostStatus::Single => bookmarks_conflict += 1,
            ExistingHostStatus::AmbiguousExistingHost => {
                bookmarks_conflict += 1;
                bookmarks_ambiguous_existing += 1;
            }
        }
        if matches!(
            b.existing_credential_status,
            ExistingCredentialStatus::HostOwnedInvalid | ExistingCredentialStatus::VaultLocked
        ) {
            bookmarks_sec1_blocked += 1;
        }
        match b.credential_match_status {
            CredentialMatchStatus::Matched => credentials_matched += 1,
            CredentialMatchStatus::Unmatched => credentials_unmatched += 1,
            CredentialMatchStatus::Ambiguous => credentials_ambiguous += 1,
            CredentialMatchStatus::HostOwnedBlocked => credentials_host_owned_blocked += 1,
            CredentialMatchStatus::None | CredentialMatchStatus::VaultLocked => {}
        }
    }

    ImportPreviewSummary {
        groups_total: group_plan.items.len(),
        groups_reused: group_plan.reused_count,
        groups_created: group_plan.created_count,
        groups_ambiguous: group_plan
            .items
            .iter()
            .filter(|g| g.status == GroupMappingStatus::AmbiguousExisting)
            .count(),
        existing_invalid_groups: group_plan.existing_invalid_ids.len(),
        bookmarks_total: bookmarks.len(),
        bookmarks_new,
        bookmarks_conflict,
        bookmarks_ambiguous_existing,
        bookmarks_sec1_blocked,
        tunnels_total,
        credentials_matched,
        credentials_unmatched,
        credentials_ambiguous,
        credentials_host_owned_blocked,
    }
}

fn build_decision_map(
    doc: &ExportDocumentV1,
    decisions: Vec<ImportBookmarkDecision>,
) -> Result<HashMap<Uuid, ImportBookmarkDecision>, ImportExportError> {
    let valid_ids: HashSet<Uuid> = doc.bookmarks.iter().map(|b| b.id).collect();
    let mut map = HashMap::with_capacity(decisions.len());
    for d in decisions {
        if !valid_ids.contains(&d.import_id) || map.contains_key(&d.import_id) {
            return Err(ImportExportError::new("invalid_conflict_policy"));
        }
        map.insert(d.import_id, d);
    }
    Ok(map)
}

// —— UTC RFC 3339 timestamp formatting (zero extra deps) ——

fn now_rfc3339_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format_unix_secs_rfc3339(secs)
}

fn format_unix_secs_rfc3339(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let hour = sod / 3_600;
    let minute = (sod % 3_600) / 60;
    let second = sod % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// Howard Hinnant's civil-from-days algorithm (epoch 1970-01-01 = day 0).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeSet, HashMap};
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Barrier};
    use std::time::{SystemTime, UNIX_EPOCH};

    use tk_core::credentials::{Credential, CredentialKind, CredentialStore, VAULT_SCHEMA_VERSION};
    use tk_core::credential_target::{CredentialTarget, HostBinding};
    use tk_core::import_export::{
        ExportBookmark, ExportDocumentV1, ExportGroup, ExportTunnel, IMPORT_EXPORT_SCHEMA_VERSION,
        MAX_GROUP_DEPTH, MAX_IMPORT_FILE_BYTES, MAX_MERGED_GROUPS, PAYLOAD_PARSE_FAILED,
    };
    use tk_core::model::{Bookmark, Group, TunnelKind, TunnelRule};
    use uuid::Uuid;
    use zeroize::Zeroizing;

    use super::*;
    use crate::commands::{set_inject_backup_fail_on_call, VaultSlot};

    fn unique_temp_dir(label: &str) -> PathBuf {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tk-ie-test-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    struct TempEnv {
        root: PathBuf,
        data_dir: PathBuf,
        out_dir: PathBuf,
        state: Arc<AppState>,
    }

    impl TempEnv {
        fn new(label: &str) -> Self {
            let root = unique_temp_dir(label);
            let data_dir = root.join("app_data");
            let out_dir = root.join("external");
            std::fs::create_dir_all(&data_dir).expect("create data_dir");
            std::fs::create_dir_all(&out_dir).expect("create out_dir");
            let state = Arc::new(AppState::init(&data_dir).expect("init AppState"));
            Self {
                root,
                data_dir,
                out_dir,
                state,
            }
        }

        fn set_unlocked_vault(
            &self,
            credentials: Vec<Credential>,
            host_bindings: HashMap<Uuid, HostBinding>,
            host_owned: BTreeSet<Uuid>,
        ) {
            let vault_path = self.data_dir.join("vault.json");
            if !vault_path.exists() {
                std::fs::write(&vault_path, b"dummy-vault-bytes-for-hash").expect("seed vault");
            }
            let store = CredentialStore::from_decrypted_machine(
                &vault_path,
                credentials.clone(),
                host_bindings,
                host_owned,
                VAULT_SCHEMA_VERSION,
                true,
            );
            *self.state.vault.lock().expect("vault lock") = VaultSlot::Unlocked {
                store: Arc::new(store),
                index: credentials,
            };
        }

        fn set_locked_vault(&self) {
            let vault_path = self.data_dir.join("vault.json");
            if !vault_path.exists() {
                std::fs::write(&vault_path, b"locked-vault-bytes-for-hash").expect("seed vault");
            }
            *self.state.vault.lock().expect("vault lock") = VaultSlot::Locked;
        }

        fn vault_bytes(&self) -> Vec<u8> {
            std::fs::read(self.data_dir.join("vault.json")).expect("read vault.json")
        }

        fn write_import_doc(&self, name: &str, doc: &ExportDocumentV1) -> PathBuf {
            let path = self.out_dir.join(name);
            let bytes = serde_json::to_vec_pretty(doc).expect("serialize doc");
            std::fs::write(&path, bytes).expect("write import doc");
            path
        }
    }

    impl Drop for TempEnv {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn pwd_cred(id: Uuid, name: &str, secret: &str) -> Credential {
        Credential {
            id,
            name: String::from(name),
            kind: CredentialKind::Password {
                secret: Zeroizing::new(secret.as_bytes().to_vec()),
            },
            totp: None,
        }
    }

    fn sample_group(id: Uuid, name: &str, parent_id: Option<Uuid>) -> Group {
        Group {
            id,
            name: String::from(name),
            parent_id,
        }
    }

    fn sample_bookmark(
        id: Uuid,
        name: &str,
        group_id: Option<Uuid>,
        host: &str,
        port: u16,
        username: &str,
        credential_id: Option<Uuid>,
    ) -> Bookmark {
        Bookmark {
            id,
            name: String::from(name),
            group_id,
            host: String::from(host),
            port,
            username: String::from(username),
            credential_id,
            color: Some(String::from("#4f8cff")),
            favorite: false,
            last_connected_at: Some(1_700_000_000),
            tunnels: vec![TunnelRule {
                id: Uuid::new_v4(),
                kind: TunnelKind::Local,
                bind_host: String::from("127.0.0.1"),
                bind_port: 8080,
                target_host: String::from("127.0.0.1"),
                target_port: 80,
                enabled: true,
            }],
        }
    }

    fn sample_export_doc(
        groups: Vec<ExportGroup>,
        bookmarks: Vec<ExportBookmark>,
        tunnels: Vec<ExportTunnel>,
    ) -> ExportDocumentV1 {
        ExportDocumentV1 {
            schema_version: IMPORT_EXPORT_SCHEMA_VERSION,
            exported_at: String::from("2026-12-21T15:30:00Z"),
            groups,
            bookmarks,
            tunnels,
        }
    }

    fn sample_export_bookmark(
        id: Uuid,
        name: &str,
        group_id: Option<Uuid>,
        host: &str,
        port: u16,
        username: &str,
        credential_name: Option<&str>,
    ) -> ExportBookmark {
        ExportBookmark {
            id,
            name: String::from(name),
            group_id,
            host: String::from(host),
            port,
            username: String::from(username),
            credential_name: credential_name.map(String::from),
            color: Some(String::from("#4f8cff")),
            favorite: true,
        }
    }

    fn target(host: &str, port: u16, username: &str) -> CredentialTarget {
        CredentialTarget {
            host: String::from(host),
            port,
            username: String::from(username),
        }
    }

    #[cfg(windows)]
    fn create_junction(link: &Path, target_dir: &Path) -> bool {
        let output = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &target_dir.to_string_lossy(),
            ])
            .output();
        output.map(|o| o.status.success()).unwrap_or(false)
    }

    // IE-R1: Unlocked export includes shared credential_name, nulls all host-owned
    // (confirmed / legacy_unconfirmed / missing), and contains zero secrets/ids/last_connected_at.
    #[test]
    fn ie_r1_unlocked_export_shared_only_and_zero_secrets() {
        let env = TempEnv::new("r1");
        let shared_id = Uuid::new_v4();
        let confirmed_id = Uuid::new_v4();
        let legacy_id = Uuid::new_v4();
        let missing_id = Uuid::new_v4();
        let group_id = Uuid::new_v4();

        let b_shared = sample_bookmark(Uuid::new_v4(), "shared-host", Some(group_id), "10.0.0.1", 22, "ops", Some(shared_id));
        let b_confirmed = sample_bookmark(Uuid::new_v4(), "conf-host", Some(group_id), "10.0.0.2", 22, "ops", Some(confirmed_id));
        let b_legacy = sample_bookmark(Uuid::new_v4(), "leg-host", None, "10.0.0.3", 22, "ops", Some(legacy_id));
        let b_missing = sample_bookmark(Uuid::new_v4(), "miss-host", None, "10.0.0.4", 22, "ops", Some(missing_id));

        env.state.groups.upsert(sample_group(group_id, "Prod", None)).unwrap();
        for b in [&b_shared, &b_confirmed, &b_legacy, &b_missing] {
            env.state.bookmarks.upsert(b.clone()).unwrap();
        }

        let mut bindings = HashMap::new();
        bindings.insert(
            confirmed_id,
            HostBinding::confirmed(b_confirmed.id, target("10.0.0.2", 22, "ops"), Some(1)).unwrap(),
        );
        bindings.insert(legacy_id, HostBinding::legacy(b_legacy.id));
        let mut host_owned = BTreeSet::new();
        host_owned.insert(missing_id);

        env.set_unlocked_vault(
            vec![
                pwd_cred(shared_id, "shared-key-name", "TOP-SECRET-VALUE-1"),
                pwd_cred(confirmed_id, "confirmed-owned-name", "TOP-SECRET-VALUE-2"),
                pwd_cred(legacy_id, "legacy-owned-name", "TOP-SECRET-VALUE-3"),
                pwd_cred(missing_id, "missing-owned-name", "TOP-SECRET-VALUE-4"),
            ],
            bindings,
            host_owned,
        );

        let vault_before = env.vault_bytes();
        let export_path = env.out_dir.join("export.json");
        let res = export_bookmarks_to_path_impl(&env.state, &export_path.to_string_lossy(), false)
            .expect("unlocked export succeeds");
        assert!(!res.omitted_credential_names);
        assert_eq!(res.group_count, 1);
        assert_eq!(res.bookmark_count, 4);
        assert_eq!(res.tunnel_count, 4);

        let raw = std::fs::read_to_string(&export_path).expect("read export");
        assert!(raw.ends_with('\n'));
        assert!(!raw.contains("\r\n"), "export must use LF");
        for forbidden in [
            "credential_id",
            "last_connected_at",
            "TOP-SECRET-VALUE",
            "confirmed-owned-name",
            "legacy-owned-name",
            "missing-owned-name",
            &shared_id.to_string(),
            &confirmed_id.to_string(),
            &legacy_id.to_string(),
            &missing_id.to_string(),
        ] {
            assert!(!raw.contains(forbidden), "export leaked {forbidden}");
        }

        let doc: ExportDocumentV1 = serde_json::from_str(&raw).expect("valid v1 export");
        let by_name: HashMap<_, _> = doc
            .bookmarks
            .iter()
            .map(|b| (b.name.as_str(), b.credential_name.as_deref()))
            .collect();
        assert_eq!(by_name["shared-host"], Some("shared-key-name"));
        assert_eq!(by_name["conf-host"], None);
        assert_eq!(by_name["leg-host"], None);
        assert_eq!(by_name["miss-host"], None);
        assert_eq!(env.vault_bytes(), vault_before, "vault.json must be unchanged");
    }

    // IE-R2: Locked export succeeds with all credential_name == null and omitted_credential_names == true.
    #[test]
    fn ie_r2_locked_export_omits_credential_names() {
        let env = TempEnv::new("r2");
        let b = sample_bookmark(Uuid::new_v4(), "h1", None, "10.0.0.1", 22, "ops", Some(Uuid::new_v4()));
        env.state.bookmarks.upsert(b).unwrap();
        env.set_locked_vault();

        let export_path = env.out_dir.join("locked.json");
        let res = export_bookmarks_to_path_impl(&env.state, &export_path.to_string_lossy(), false)
            .expect("locked export succeeds");
        assert!(res.omitted_credential_names);
        let doc: ExportDocumentV1 =
            serde_json::from_slice(&std::fs::read(&export_path).unwrap()).unwrap();
        assert_eq!(doc.bookmarks[0].credential_name, None);
    }

    // IE-R3: Export path hard guards (overwrite=false, data_dir, extension, ADS, reserved names, junction/dir, write failure).
    #[test]
    fn ie_r3_export_path_guards() {
        let env = TempEnv::new("r3");
        env.state
            .bookmarks
            .upsert(sample_bookmark(Uuid::new_v4(), "h", None, "10.0.0.1", 22, "ops", None))
            .unwrap();

        // 1. overwrite == false on existing target -> target_exists
        let existing = env.out_dir.join("exists.json");
        std::fs::write(&existing, b"{\"original\":true}").unwrap();
        let err = export_bookmarks_to_path_impl(&env.state, &existing.to_string_lossy(), false)
            .expect_err("must reject existing without overwrite");
        assert_eq!(err.code, "target_exists");
        assert_eq!(std::fs::read(&existing).unwrap(), b"{\"original\":true}");

        // 2. Inside app_data_dir (direct & nested) -> unsafe_path
        let sub_data = env.data_dir.join("sub");
        std::fs::create_dir_all(&sub_data).unwrap();
        for bad in [
            env.data_dir.join("bookmarks.json"),
            env.data_dir.join("vault.json"),
            sub_data.join("sneak.json"),
        ] {
            let err = export_bookmarks_to_path_impl(&env.state, &bad.to_string_lossy(), true)
                .expect_err("must reject data_dir path");
            assert_eq!(err.code, "unsafe_path");
        }
        // Sibling prefix dir with matching prefix name must still be allowed.
        let sibling_prefix = env.root.join("app_data_export");
        std::fs::create_dir_all(&sibling_prefix).unwrap();
        let allowed_sibling = sibling_prefix.join("ok.json");
        export_bookmarks_to_path_impl(&env.state, &allowed_sibling.to_string_lossy(), false)
            .expect("sibling with prefix name is outside data_dir");

        // 3. Extension check: reject non-.json, allow uppercase .JSON
        for bad in ["notes.txt", "noext"] {
            let err = export_bookmarks_to_path_impl(
                &env.state,
                &env.out_dir.join(bad).to_string_lossy(),
                true,
            )
            .expect_err("must reject non-.json extension");
            assert_eq!(err.code, "unsafe_path");
        }
        let upper = env.out_dir.join("UPPER.JSON");
        export_bookmarks_to_path_impl(&env.state, &upper.to_string_lossy(), false)
            .expect("uppercase .JSON allowed");

        // 4. ADS and Windows reserved device names
        for bad in ["foo.json:stream", "CON.json", "CON .json", "NUL.json", "COM1.json", "lpt9.json", "aux.txt.json"] {
            let bad_str = format!("{}\\{bad}", env.out_dir.to_string_lossy());
            let err = export_bookmarks_to_path_impl(&env.state, &bad_str, true)
                .expect_err("must reject ADS/reserved name");
            assert_eq!(err.code, "unsafe_path", "bad={bad}");
        }

        // 5. Target is directory
        let dir_target = env.out_dir.join("folder.json");
        std::fs::create_dir_all(&dir_target).unwrap();
        let err = export_bookmarks_to_path_impl(&env.state, &dir_target.to_string_lossy(), true)
            .expect_err("must reject directory target");
        assert_eq!(err.code, "unsafe_path");

        // 6. Parent junction/reparse point (Windows)
        #[cfg(windows)]
        {
            let real_dir = env.root.join("real_target_dir");
            std::fs::create_dir_all(&real_dir).unwrap();
            let junc = env.root.join("junc_parent");
            if create_junction(&junc, &real_dir) {
                let through_junc = junc.join("out.json");
                let err = export_bookmarks_to_path_impl(
                    &env.state,
                    &through_junc.to_string_lossy(),
                    true,
                )
                .expect_err("must reject junction parent");
                assert_eq!(err.code, "unsafe_path");
                let meta = std::fs::symlink_metadata(&junc).unwrap();
                assert!(crate::local_fs::is_link_like(&meta));
            }
            // Write failure on read-only existing file leaves original intact and no .tmp left.
            let ro_file = env.out_dir.join("readonly.json");
            std::fs::write(&ro_file, b"{\"keep\":1}").unwrap();
            let original_perms = std::fs::metadata(&ro_file).unwrap().permissions();
            let mut perms = original_perms.clone();
            perms.set_readonly(true);
            std::fs::set_permissions(&ro_file, perms).unwrap();
            let err = export_bookmarks_to_path_impl(&env.state, &ro_file.to_string_lossy(), true)
                .expect_err("write to readonly file must fail");
            assert_eq!(err.code, "io");
            assert_eq!(std::fs::read(&ro_file).unwrap(), b"{\"keep\":1}");
            let leftovers: Vec<_> = std::fs::read_dir(&env.out_dir)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
                .collect();
            assert!(leftovers.is_empty(), "no .tmp left after export failure");
            std::fs::set_permissions(&ro_file, original_perms).unwrap();
        }
    }

    // IE-R4: Import read rejects non-regular files (dir, junction) and > 10 MiB.
    #[test]
    fn ie_r4_import_rejects_non_regular_and_oversized() {
        let env = TempEnv::new("r4");

        // Missing file -> file_not_found
        let err = import_bookmarks_preview_impl(
            &env.state,
            &env.out_dir.join("missing.json").to_string_lossy(),
        )
        .expect_err("missing");
        assert_eq!(err.code, "file_not_found");

        // Directory -> unsafe_path
        let dir_path = env.out_dir.join("adir.json");
        std::fs::create_dir_all(&dir_path).unwrap();
        let err = import_bookmarks_preview_impl(&env.state, &dir_path.to_string_lossy())
            .expect_err("directory");
        assert_eq!(err.code, "unsafe_path");

        // Junction -> unsafe_path
        #[cfg(windows)]
        {
            let real_dir = env.root.join("real_imp_dir");
            std::fs::create_dir_all(&real_dir).unwrap();
            let junc = env.out_dir.join("junc.json");
            if create_junction(&junc, &real_dir) {
                let err = import_bookmarks_preview_impl(&env.state, &junc.to_string_lossy())
                    .expect_err("junction");
                assert_eq!(err.code, "unsafe_path");
            }
        }

        // Oversized (> MAX_IMPORT_FILE_BYTES) -> file_too_large
        let big = env.out_dir.join("big.json");
        let f = std::fs::File::create(&big).unwrap();
        f.set_len((MAX_IMPORT_FILE_BYTES + 1) as u64).unwrap();
        let err = import_bookmarks_preview_impl(&env.state, &big.to_string_lossy())
            .expect_err("oversized");
        assert_eq!(err.code, "file_too_large");
    }

    // IE-R5: Group mapping (reuse unique path, create new, cycle/dangling safe with visited,
    // ambiguous existing group not silently reused, merged depth > 16 and total > 1000 rejected).
    #[test]
    fn ie_r5_group_mapping_cycles_ambiguity_and_limits() {
        let env = TempEnv::new("r5");
        let unique_id = Uuid::new_v4();
        let dup1 = Uuid::new_v4();
        let dup2 = Uuid::new_v4();
        let cyc1 = Uuid::new_v4();
        let cyc2 = Uuid::new_v4();
        let dangling = Uuid::new_v4();

        env.state.groups.upsert(sample_group(unique_id, "Prod", None)).unwrap();
        env.state.groups.upsert(sample_group(dup1, "Shared", None)).unwrap();
        env.state.groups.upsert(sample_group(dup2, "Shared", None)).unwrap();
        env.state.groups.upsert(sample_group(cyc1, "C1", Some(cyc2))).unwrap();
        env.state.groups.upsert(sample_group(cyc2, "C2", Some(cyc1))).unwrap();
        env.state.groups.upsert(sample_group(dangling, "Orphan", Some(Uuid::new_v4()))).unwrap();

        let imp_reuse = Uuid::new_v4();
        let imp_new = Uuid::new_v4();
        let imp_dup = Uuid::new_v4();
        let imp_cyc = Uuid::new_v4();
        let doc = sample_export_doc(
            vec![
                ExportGroup { id: imp_reuse, name: "Prod".into(), parent_id: None },
                ExportGroup { id: imp_new, name: "Fresh".into(), parent_id: None },
                ExportGroup { id: imp_dup, name: "Shared".into(), parent_id: None },
                ExportGroup { id: imp_cyc, name: "C1".into(), parent_id: None },
            ],
            vec![sample_export_bookmark(Uuid::new_v4(), "b1", Some(imp_dup), "10.0.0.1", 22, "ops", None)],
            vec![],
        );
        let path = env.write_import_doc("groups.json", &doc);
        let preview = import_bookmarks_preview_impl(&env.state, &path.to_string_lossy())
            .expect("preview handles cycles/dangling/ambiguity");

        assert_eq!(preview.summary.existing_invalid_groups, 3);
        let by_id: HashMap<_, _> = preview.groups.iter().map(|g| (g.import_id, g)).collect();
        assert_eq!(by_id[&imp_reuse].status, GroupMappingStatus::Reuse);
        assert_eq!(by_id[&imp_reuse].target_group_id, Some(unique_id));
        assert_eq!(by_id[&imp_new].status, GroupMappingStatus::Create);
        assert_eq!(by_id[&imp_dup].status, GroupMappingStatus::AmbiguousExisting);
        assert_eq!(by_id[&imp_dup].target_group_id, None);
        assert_eq!(by_id[&imp_cyc].status, GroupMappingStatus::Create);

        let commit = import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: path.to_string_lossy().into_owned(),
                preview_token: preview.preview_token,
                decisions: vec![],
            },
        )
        .expect("commit succeeds");
        assert_eq!(commit.groups_reused, 1);
        assert_eq!(commit.groups_created, 3);
        let saved_b = env.state.bookmarks.list()[0].clone();
        assert_ne!(saved_b.group_id, Some(dup1));
        assert_ne!(saved_b.group_id, Some(dup2));
        assert!(saved_b.group_id.is_some());

        // Depth 17 rejected with group_depth_exceeded
        let env_depth = TempEnv::new("r5-depth");
        let mut imp_groups = Vec::new();
        let mut imp_parent = None;
        for i in 0..=MAX_GROUP_DEPTH {
            let gid = Uuid::new_v4();
            imp_groups.push(ExportGroup {
                id: gid,
                name: format!("L{i}"),
                parent_id: imp_parent,
            });
            imp_parent = Some(gid);
        }
        let doc_depth = sample_export_doc(imp_groups, vec![], vec![]);
        let p_depth = env_depth.write_import_doc("depth.json", &doc_depth);
        let err = import_bookmarks_preview_impl(&env_depth.state, &p_depth.to_string_lossy())
            .expect_err("depth > 16 must be rejected");
        assert_eq!(err.code, "group_depth_exceeded");

        // Merged group count > MAX_MERGED_GROUPS (1000) rejected
        let env_limit = TempEnv::new("r5-limit");
        // Seed 600 existing groups and import 401 new groups => 1001 > 1000
        for i in 0..600 {
            env_limit
                .state
                .groups
                .upsert(sample_group(Uuid::new_v4(), &format!("Existing-{i}"), None))
                .unwrap();
        }
        let new_groups: Vec<_> = (0..401)
            .map(|i| ExportGroup {
                id: Uuid::new_v4(),
                name: format!("Import-{i}"),
                parent_id: None,
            })
            .collect();
        let doc_limit = sample_export_doc(new_groups, vec![], vec![]);
        let p_limit = env_limit.write_import_doc("limit.json", &doc_limit);
        let err = import_bookmarks_preview_impl(&env_limit.state, &p_limit.to_string_lossy())
            .expect_err("merged groups > 1000 must be rejected");
        assert_eq!(err.code, "store_limit_exceeded");
        let _ = MAX_MERGED_GROUPS;
    }

    // IE-R6: skip / overwrite (keeps id & last_connected_at, new tunnel UUIDs) / keep_both,
    // and ambiguous_existing_host HARD REJECTS overwrite & overwrite_strip_credential.
    #[test]
    fn ie_r6_conflict_policies_and_ambiguous_existing_host() {
        let env = TempEnv::new("r6");
        let existing_id = Uuid::new_v4();
        let existing_tunnel_id = Uuid::new_v4();
        let mut bm = sample_bookmark(existing_id, "old-name", None, "10.0.0.1", 22, "ops", None);
        bm.last_connected_at = Some(1_700_000_123);
        bm.tunnels[0].id = existing_tunnel_id;
        env.state.bookmarks.upsert(bm).unwrap();

        let dup_a = sample_bookmark(Uuid::new_v4(), "dup-a", None, "10.0.0.2", 22, "ops", None);
        let dup_b = sample_bookmark(Uuid::new_v4(), "dup-b", None, "10.0.0.2", 22, "ops", None);
        env.state.bookmarks.upsert(dup_a).unwrap();
        env.state.bookmarks.upsert(dup_b).unwrap();

        let imp_ow = Uuid::new_v4();
        let imp_dup = Uuid::new_v4();
        let imp_tun = Uuid::new_v4();
        let doc = sample_export_doc(
            vec![],
            vec![
                sample_export_bookmark(imp_ow, "new-name", None, "10.0.0.1", 22, "ops", None),
                sample_export_bookmark(imp_dup, "dup-imp", None, "10.0.0.2", 22, "ops", None),
            ],
            vec![ExportTunnel {
                id: imp_tun,
                bookmark_id: imp_ow,
                kind: TunnelKind::Local,
                bind_host: "127.0.0.1".into(),
                bind_port: 9090,
                target_host: "127.0.0.1".into(),
                target_port: 80,
                enabled: true,
            }],
        );
        let path = env.write_import_doc("conflict.json", &doc);
        let preview = import_bookmarks_preview_impl(&env.state, &path.to_string_lossy()).unwrap();
        let by_id: HashMap<_, _> = preview.bookmarks.iter().map(|b| (b.import_id, b)).collect();
        assert_eq!(by_id[&imp_dup].existing_status, ExistingHostStatus::AmbiguousExistingHost);
        assert_eq!(
            by_id[&imp_dup].allowed_policies,
            vec![ImportConflictPolicy::Skip, ImportConflictPolicy::KeepBoth]
        );

        // Hard reject overwrite and overwrite_strip_credential on ambiguous_existing_host
        for bad_policy in [
            ImportConflictPolicy::Overwrite,
            ImportConflictPolicy::OverwriteStripCredential,
        ] {
            let err = import_bookmarks_commit_impl(
                &env.state,
                ImportCommitRequest {
                    path: path.to_string_lossy().into_owned(),
                    preview_token: preview.preview_token.clone(),
                    decisions: vec![ImportBookmarkDecision {
                        import_id: imp_dup,
                        policy: Some(bad_policy),
                        credential_action: None,
                        selected_credential_id: None,
                    }],
                },
            )
            .expect_err("ambiguous existing host must hard reject overwrite");
            assert_eq!(err.code, "ambiguous_existing_host");
        }

        // Valid commit: overwrite imp_ow, keep_both imp_dup
        let res = import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: path.to_string_lossy().into_owned(),
                preview_token: preview.preview_token,
                decisions: vec![
                    ImportBookmarkDecision {
                        import_id: imp_ow,
                        policy: Some(ImportConflictPolicy::Overwrite),
                        credential_action: None,
                        selected_credential_id: None,
                    },
                    ImportBookmarkDecision {
                        import_id: imp_dup,
                        policy: Some(ImportConflictPolicy::KeepBoth),
                        credential_action: None,
                        selected_credential_id: None,
                    },
                ],
            },
        )
        .expect("commit succeeds");
        assert_eq!(res.bookmarks_overwritten, 1);
        assert_eq!(res.bookmarks_created, 1);

        let all = env.state.bookmarks.list();
        let ow = all.iter().find(|b| b.id == existing_id).unwrap();
        assert_eq!(ow.name, "new-name");
        assert_eq!(ow.last_connected_at, Some(1_700_000_123));
        assert_eq!(ow.tunnels.len(), 1);
        assert_ne!(ow.tunnels[0].id, existing_tunnel_id);
        assert_ne!(ow.tunnels[0].id, imp_tun);
        assert_eq!(all.iter().filter(|b| b.host == "10.0.0.2").count(), 3);
    }

    // IE-R7: Shared credential matching (0->unmatched, 1->matched, >=2->ambiguous, locked->vault_locked),
    // and overwrite keeps existing shared credential by default on null/unmatched/host_owned_blocked.
    #[test]
    fn ie_r7_shared_credential_matching_and_default_retain() {
        let env = TempEnv::new("r7");
        let s_old = Uuid::new_v4();
        let s_one = Uuid::new_v4();
        let s_dup1 = Uuid::new_v4();
        let s_dup2 = Uuid::new_v4();
        let h_only = Uuid::new_v4();
        let h_owner = Uuid::new_v4();

        let existing = sample_bookmark(Uuid::new_v4(), "keep-cred", None, "10.0.0.10", 22, "ops", Some(s_old));
        env.state.bookmarks.upsert(existing.clone()).unwrap();
        let mut bindings = HashMap::new();
        bindings.insert(h_only, HostBinding::confirmed(h_owner, target("9.9.9.9", 22, "root"), Some(1)).unwrap());
        env.set_unlocked_vault(
            vec![
                pwd_cred(s_old, "old-shared", "sec"),
                pwd_cred(s_one, "unique-shared", "sec"),
                pwd_cred(s_dup1, "dup-shared", "sec"),
                pwd_cred(s_dup2, "dup-shared", "sec"),
                pwd_cred(h_only, "owned-only", "sec"),
            ],
            bindings,
            BTreeSet::new(),
        );

        let b_unmatched = Uuid::new_v4();
        let b_matched = Uuid::new_v4();
        let b_ambig = Uuid::new_v4();
        let b_ow_unmatched = Uuid::new_v4();
        let doc = sample_export_doc(
            vec![],
            vec![
                sample_export_bookmark(b_unmatched, "n1", None, "10.0.0.1", 22, "ops", Some("missing-name")),
                sample_export_bookmark(b_matched, "n2", None, "10.0.0.2", 22, "ops", Some("unique-shared")),
                sample_export_bookmark(b_ambig, "n3", None, "10.0.0.3", 22, "ops", Some("dup-shared")),
                sample_export_bookmark(b_ow_unmatched, "keep-cred-new", None, "10.0.0.10", 22, "ops", Some("missing-name")),
            ],
            vec![],
        );
        let path = env.write_import_doc("shared.json", &doc);
        let preview = import_bookmarks_preview_impl(&env.state, &path.to_string_lossy()).unwrap();
        let by_id: HashMap<_, _> = preview.bookmarks.iter().map(|b| (b.import_id, b)).collect();
        assert_eq!(by_id[&b_unmatched].credential_match_status, CredentialMatchStatus::Unmatched);
        assert_eq!(by_id[&b_matched].credential_match_status, CredentialMatchStatus::Matched);
        assert_eq!(by_id[&b_matched].matched_credential_id, Some(s_one));
        assert_eq!(by_id[&b_ambig].credential_match_status, CredentialMatchStatus::Ambiguous);
        assert_eq!(by_id[&b_ambig].credential_candidates.len(), 2);
        assert_eq!(by_id[&b_ow_unmatched].existing_credential_status, ExistingCredentialStatus::Shared);
        assert_eq!(by_id[&b_ow_unmatched].default_credential_action, ExistingCredentialAction::KeepExisting);

        // Commit overwrite with default action -> retains s_old!
        import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: path.to_string_lossy().into_owned(),
                preview_token: preview.preview_token,
                decisions: vec![ImportBookmarkDecision {
                    import_id: b_ow_unmatched,
                    policy: Some(ImportConflictPolicy::Overwrite),
                    credential_action: None,
                    selected_credential_id: None,
                }],
            },
        )
        .expect("commit");
        let after = env.state.bookmarks.list().into_iter().find(|b| b.id == existing.id).unwrap();
        assert_eq!(after.credential_id, Some(s_old), "must retain existing shared credential by default");

        // Explicit strip clears it
        let preview2 = import_bookmarks_preview_impl(&env.state, &path.to_string_lossy()).unwrap();
        import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: path.to_string_lossy().into_owned(),
                preview_token: preview2.preview_token,
                decisions: vec![ImportBookmarkDecision {
                    import_id: b_ow_unmatched,
                    policy: Some(ImportConflictPolicy::Overwrite),
                    credential_action: Some(ExistingCredentialAction::Strip),
                    selected_credential_id: None,
                }],
            },
        )
        .expect("strip commit");
        let after2 = env.state.bookmarks.list().into_iter().find(|b| b.id == existing.id).unwrap();
        assert_eq!(after2.credential_id, None);

        // Locked vault match is vault_locked (non-blocking for new hosts)
        let env_locked = TempEnv::new("r7-locked");
        env_locked.set_locked_vault();
        let doc_l = sample_export_doc(
            vec![],
            vec![sample_export_bookmark(Uuid::new_v4(), "new", None, "10.0.0.9", 22, "ops", Some("any"))],
            vec![],
        );
        let p_l = env_locked.write_import_doc("locked.json", &doc_l);
        let prev_l = import_bookmarks_preview_impl(&env_locked.state, &p_l.to_string_lossy()).unwrap();
        assert_eq!(prev_l.bookmarks[0].credential_match_status, CredentialMatchStatus::VaultLocked);
        import_bookmarks_commit_impl(
            &env_locked.state,
            ImportCommitRequest {
                path: p_l.to_string_lossy().into_owned(),
                preview_token: prev_l.preview_token,
                decisions: vec![],
            },
        )
        .expect("locked import of new host succeeds");
        assert_eq!(env_locked.state.bookmarks.list()[0].credential_id, None);
    }

    // IE-R8: SEC-1 host-owned credential is NEVER matched by name -> host_owned_blocked.
    #[test]
    fn ie_r8_host_owned_never_matched_by_name() {
        let env = TempEnv::new("r8");
        let h_id = Uuid::new_v4();
        let mut bindings = HashMap::new();
        bindings.insert(h_id, HostBinding::confirmed(Uuid::new_v4(), target("10.0.0.8", 22, "ops"), Some(1)).unwrap());
        env.set_unlocked_vault(
            vec![pwd_cred(h_id, "same-name", "sec")],
            bindings,
            BTreeSet::new(),
        );
        let doc = sample_export_doc(
            vec![],
            vec![sample_export_bookmark(Uuid::new_v4(), "h", None, "10.0.0.8", 22, "ops", Some("same-name"))],
            vec![],
        );
        let path = env.write_import_doc("owned.json", &doc);
        let preview = import_bookmarks_preview_impl(&env.state, &path.to_string_lossy()).unwrap();
        assert_eq!(preview.bookmarks[0].credential_match_status, CredentialMatchStatus::HostOwnedBlocked);
        assert_eq!(preview.bookmarks[0].matched_credential_id, None);

        let res = import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: path.to_string_lossy().into_owned(),
                preview_token: preview.preview_token,
                decisions: vec![],
            },
        )
        .unwrap();
        assert_eq!(res.credentials_host_owned_blocked, 1);
        assert_eq!(env.state.bookmarks.list()[0].credential_id, None);
    }

    // IE-R9: SEC-1 5-point check on overwrite (valid keeps Some(C) & allows switch to shared;
    // cross-owner / target mismatch / invalid target / index missing / legacy / missing block plain overwrite;
    // locked vault with credential_id.is_some() blocks ALL overwrite; vault.json untouched).
    #[test]
    fn ie_r9_sec1_five_point_check_on_overwrite() {
        let env = TempEnv::new("r9");
        let s_id = Uuid::new_v4();
        let c_valid = Uuid::new_v4();
        let c_cross = Uuid::new_v4();
        let c_mismatch = Uuid::new_v4();
        let c_legacy = Uuid::new_v4();
        let c_missing_binding = Uuid::new_v4();
        let c_index_missing = Uuid::new_v4();

        let b_valid = sample_bookmark(Uuid::new_v4(), "valid", None, "10.0.0.1", 22, "ops", Some(c_valid));
        let b_cross = sample_bookmark(Uuid::new_v4(), "cross", None, "10.0.0.2", 22, "ops", Some(c_cross));
        let b_mismatch = sample_bookmark(Uuid::new_v4(), "mismatch", None, "10.0.0.3", 22, "ops", Some(c_mismatch));
        let b_legacy = sample_bookmark(Uuid::new_v4(), "legacy", None, "10.0.0.4", 22, "ops", Some(c_legacy));
        let b_missing = sample_bookmark(Uuid::new_v4(), "missing", None, "10.0.0.5", 22, "ops", Some(c_missing_binding));
        let b_idx_miss = sample_bookmark(Uuid::new_v4(), "idxmiss", None, "10.0.0.6", 22, "ops", Some(c_index_missing));

        for b in [&b_valid, &b_cross, &b_mismatch, &b_legacy, &b_missing, &b_idx_miss] {
            env.state.bookmarks.upsert(b.clone()).unwrap();
        }

        let mut bindings = HashMap::new();
        bindings.insert(c_valid, HostBinding::confirmed(b_valid.id, target("10.0.0.1", 22, "ops"), Some(1)).unwrap());
        // Cross-owner!
        bindings.insert(c_cross, HostBinding::confirmed(Uuid::new_v4(), target("10.0.0.2", 22, "ops"), Some(1)).unwrap());
        // Target mismatch (port 2222 != 22)!
        bindings.insert(c_mismatch, HostBinding::confirmed(b_mismatch.id, target("10.0.0.3", 2222, "ops"), Some(1)).unwrap());
        // LegacyUnconfirmed!
        bindings.insert(c_legacy, HostBinding::legacy(b_legacy.id));
        // Index missing!
        bindings.insert(c_index_missing, HostBinding::confirmed(b_idx_miss.id, target("10.0.0.6", 22, "ops"), Some(1)).unwrap());

        let mut host_owned = BTreeSet::new();
        host_owned.insert(c_missing_binding);

        env.set_unlocked_vault(
            vec![
                pwd_cred(s_id, "shared-s", "sec"),
                pwd_cred(c_valid, "cv", "sec"),
                pwd_cred(c_cross, "cc", "sec"),
                pwd_cred(c_mismatch, "cm", "sec"),
                pwd_cred(c_legacy, "cl", "sec"),
                pwd_cred(c_missing_binding, "cmb", "sec"),
            ],
            bindings,
            host_owned,
        );
        let vault_before = env.vault_bytes();

        let i_valid = Uuid::new_v4();
        let i_cross = Uuid::new_v4();
        let i_mismatch = Uuid::new_v4();
        let i_legacy = Uuid::new_v4();
        let i_missing = Uuid::new_v4();
        let i_idx_miss = Uuid::new_v4();

        let doc = sample_export_doc(
            vec![],
            vec![
                sample_export_bookmark(i_valid, "valid-new", None, "10.0.0.1", 22, "ops", Some("shared-s")),
                sample_export_bookmark(i_cross, "cross-new", None, "10.0.0.2", 22, "ops", None),
                sample_export_bookmark(i_mismatch, "mismatch-new", None, "10.0.0.3", 22, "ops", None),
                sample_export_bookmark(i_legacy, "legacy-new", None, "10.0.0.4", 22, "ops", None),
                sample_export_bookmark(i_missing, "missing-new", None, "10.0.0.5", 22, "ops", None),
                sample_export_bookmark(i_idx_miss, "idxmiss-new", None, "10.0.0.6", 22, "ops", None),
            ],
            vec![],
        );
        let path = env.write_import_doc("sec1.json", &doc);
        let preview = import_bookmarks_preview_impl(&env.state, &path.to_string_lossy()).unwrap();
        let by_id: HashMap<_, _> = preview.bookmarks.iter().map(|b| (b.import_id, b)).collect();

        assert_eq!(by_id[&i_valid].existing_credential_status, ExistingCredentialStatus::HostOwnedValid);
        assert_eq!(by_id[&i_valid].default_policy, ImportConflictPolicy::Overwrite);
        assert_eq!(by_id[&i_valid].default_credential_action, ExistingCredentialAction::KeepExisting);

        for invalid_id in [i_cross, i_mismatch, i_legacy, i_missing, i_idx_miss] {
            assert_eq!(
                by_id[&invalid_id].existing_credential_status,
                ExistingCredentialStatus::HostOwnedInvalid,
                "expected HostOwnedInvalid for {invalid_id}"
            );
            assert_eq!(by_id[&invalid_id].default_policy, ImportConflictPolicy::Skip);
            assert!(!by_id[&invalid_id].allowed_policies.contains(&ImportConflictPolicy::Overwrite));
            assert!(by_id[&invalid_id]
                .allowed_policies
                .contains(&ImportConflictPolicy::OverwriteStripCredential));

            // Plain overwrite must be rejected by backend!
            let err = import_bookmarks_commit_impl(
                &env.state,
                ImportCommitRequest {
                    path: path.to_string_lossy().into_owned(),
                    preview_token: preview.preview_token.clone(),
                    decisions: vec![ImportBookmarkDecision {
                        import_id: invalid_id,
                        policy: Some(ImportConflictPolicy::Overwrite),
                        credential_action: None,
                        selected_credential_id: None,
                    }],
                },
            )
            .expect_err("plain overwrite must be rejected for invalid host-owned");
            assert_eq!(err.code, "overwrite_forbidden");
        }

        // Commit: valid keeps c_valid by default even though import matches shared-s;
        // invalid ones use overwrite_strip_credential -> None.
        let res = import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: path.to_string_lossy().into_owned(),
                preview_token: preview.preview_token,
                decisions: vec![
                    ImportBookmarkDecision {
                        import_id: i_valid,
                        policy: Some(ImportConflictPolicy::Overwrite),
                        credential_action: None,
                        selected_credential_id: None,
                    },
                    ImportBookmarkDecision {
                        import_id: i_cross,
                        policy: Some(ImportConflictPolicy::OverwriteStripCredential),
                        credential_action: None,
                        selected_credential_id: None,
                    },
                    ImportBookmarkDecision {
                        import_id: i_mismatch,
                        policy: Some(ImportConflictPolicy::OverwriteStripCredential),
                        credential_action: None,
                        selected_credential_id: None,
                    },
                ],
            },
        )
        .expect("commit succeeds");
        assert_eq!(res.bookmarks_overwritten, 1);
        assert_eq!(res.bookmarks_stripped, 2);
        assert_eq!(res.bookmarks_skipped, 3);

        let all: HashMap<_, _> = env.state.bookmarks.list().into_iter().map(|b| (b.id, b)).collect();
        assert_eq!(all[&b_valid.id].credential_id, Some(c_valid));
        assert_eq!(all[&b_cross.id].credential_id, None);
        assert_eq!(all[&b_mismatch.id].credential_id, None);
        assert_eq!(all[&b_legacy.id].credential_id, Some(c_legacy)); // skipped
        assert_eq!(env.vault_bytes(), vault_before, "vault.json bytes unchanged");

        // Explicit switch of valid host-owned to shared-s works
        let preview2 = import_bookmarks_preview_impl(&env.state, &path.to_string_lossy()).unwrap();
        import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: path.to_string_lossy().into_owned(),
                preview_token: preview2.preview_token,
                decisions: vec![ImportBookmarkDecision {
                    import_id: i_valid,
                    policy: Some(ImportConflictPolicy::Overwrite),
                    credential_action: Some(ExistingCredentialAction::UseImport),
                    selected_credential_id: None,
                }],
            },
        )
        .unwrap();
        let updated = env.state.bookmarks.list().into_iter().find(|b| b.id == b_valid.id).unwrap();
        assert_eq!(updated.credential_id, Some(s_id));
        assert_eq!(env.vault_bytes(), vault_before);

        // Locked vault with existing credential_id.is_some() forbids ALL overwrite
        env.set_locked_vault();
        let prev_locked = import_bookmarks_preview_impl(&env.state, &path.to_string_lossy()).unwrap();
        let locked_valid = prev_locked.bookmarks.iter().find(|b| b.import_id == i_valid).unwrap();
        assert_eq!(locked_valid.existing_credential_status, ExistingCredentialStatus::VaultLocked);
        for bad in [ImportConflictPolicy::Overwrite, ImportConflictPolicy::OverwriteStripCredential] {
            let err = import_bookmarks_commit_impl(
                &env.state,
                ImportCommitRequest {
                    path: path.to_string_lossy().into_owned(),
                    preview_token: prev_locked.preview_token.clone(),
                    decisions: vec![ImportBookmarkDecision {
                        import_id: i_valid,
                        policy: Some(bad),
                        credential_action: None,
                        selected_credential_id: None,
                    }],
                },
            )
            .expect_err("locked vault must forbid overwrite when credential_id.is_some()");
            assert_eq!(err.code, "overwrite_forbidden");
        }
    }

    // IE-R10: TOCTOU preview_stale (no backup, no writes) + multithreaded lock order stress (no deadlock).
    #[test]
    fn ie_r10_toctou_preview_stale_and_no_deadlock() {
        let env = TempEnv::new("r10");
        let doc = sample_export_doc(
            vec![],
            vec![sample_export_bookmark(Uuid::new_v4(), "h1", None, "10.0.0.1", 22, "ops", None)],
            vec![],
        );
        let path = env.write_import_doc("toctou.json", &doc);
        let preview = import_bookmarks_preview_impl(&env.state, &path.to_string_lossy()).unwrap();

        // Concurrent change after preview
        env.state
            .bookmarks
            .upsert(sample_bookmark(Uuid::new_v4(), "other", None, "10.0.0.9", 22, "ops", None))
            .unwrap();
        let err = import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: path.to_string_lossy().into_owned(),
                preview_token: preview.preview_token,
                decisions: vec![],
            },
        )
        .expect_err("stale preview must be rejected");
        assert_eq!(err.code, "preview_stale");
        assert!(env.state.vault_list_backups().unwrap().is_empty(), "zero backup on preview_stale");

        // Multithreaded stress: preview + commit + export + bookmark upsert concurrently.
        let barrier = Arc::new(Barrier::new(4));
        let mut handles = Vec::new();
        for t in 0..4 {
            let state = Arc::clone(&env.state);
            let p = path.to_string_lossy().into_owned();
            let out = env.out_dir.join(format!("stress-{t}.json")).to_string_lossy().into_owned();
            let bar = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                bar.wait();
                for i in 0..10 {
                    let _ = export_bookmarks_to_path_impl(&state, &out, true);
                    let prev = import_bookmarks_preview_impl(&state, &p);
                    if let Ok(prev) = prev {
                        let _ = import_bookmarks_commit_impl(
                            &state,
                            ImportCommitRequest {
                                path: p.clone(),
                                preview_token: prev.preview_token,
                                decisions: vec![],
                            },
                        );
                    }
                    let _ = state.bookmarks.upsert(sample_bookmark(
                        Uuid::new_v4(),
                        &format!("s-{t}-{i}"),
                        None,
                        &format!("192.0.{t}.{i}"),
                        22,
                        "ops",
                        None,
                    ));
                }
            }));
        }
        for h in handles {
            h.join().expect("thread finished without deadlock/panic");
        }
    }

    // IE-R11: Forged host-owned or nonexistent credential selection rejected.
    #[test]
    fn ie_r11_invalid_credential_selection_rejected() {
        let env = TempEnv::new("r11");
        let s1 = Uuid::new_v4();
        let s2 = Uuid::new_v4();
        let owned = Uuid::new_v4();
        let mut bindings = HashMap::new();
        bindings.insert(owned, HostBinding::confirmed(Uuid::new_v4(), target("10.0.0.9", 22, "ops"), Some(1)).unwrap());
        env.set_unlocked_vault(
            vec![
                pwd_cred(s1, "dup", "sec"),
                pwd_cred(s2, "dup", "sec"),
                pwd_cred(owned, "owned-secret", "sec"),
            ],
            bindings,
            BTreeSet::new(),
        );
        let imp_id = Uuid::new_v4();
        let doc = sample_export_doc(
            vec![],
            vec![sample_export_bookmark(imp_id, "h", None, "10.0.0.1", 22, "ops", Some("dup"))],
            vec![],
        );
        let path = env.write_import_doc("ambig-cred.json", &doc);
        let preview = import_bookmarks_preview_impl(&env.state, &path.to_string_lossy()).unwrap();

        for bad in [owned, Uuid::new_v4()] {
            let err = import_bookmarks_commit_impl(
                &env.state,
                ImportCommitRequest {
                    path: path.to_string_lossy().into_owned(),
                    preview_token: preview.preview_token.clone(),
                    decisions: vec![ImportBookmarkDecision {
                        import_id: imp_id,
                        policy: None,
                        credential_action: None,
                        selected_credential_id: Some(bad),
                    }],
                },
            )
            .expect_err("forged/nonexistent credential must be rejected");
            assert_eq!(err.code, "invalid_credential_selection");
        }
    }

    // IE-R12: Atomic pre-import backup (.tmp + sync_all + rename), same-ms -<n> suffix,
    // link source abort, vault_list_backups under Locked, all-skip creates no backup,
    // backup failure aborts with zero bookmarks.json changes.
    #[test]
    fn ie_r12_atomic_backup_collisions_and_failure_abort() {
        let env = TempEnv::new("r12");
        let existing = sample_bookmark(Uuid::new_v4(), "orig", None, "10.0.0.1", 22, "ops", None);
        env.state.bookmarks.upsert(existing.clone()).unwrap();
        let original_disk = std::fs::read(env.data_dir.join("bookmarks.json")).unwrap();

        // Same-ms collision helper creates -1 suffix without overwriting
        let first_name = write_import_backup_bytes(&env.data_dir, 12345, b"first").unwrap().unwrap();
        let second_name = write_import_backup_bytes(&env.data_dir, 12345, b"second").unwrap().unwrap();
        assert_eq!(first_name, "bookmarks.json.bak-import-12345");
        assert_eq!(second_name, "bookmarks.json.bak-import-12345-1");
        assert_eq!(std::fs::read(env.data_dir.join(&first_name)).unwrap(), b"first");
        assert_eq!(std::fs::read(env.data_dir.join(&second_name)).unwrap(), b"second");

        // All-skip produces NO new backup
        let skip_id = Uuid::new_v4();
        let doc_skip = sample_export_doc(
            vec![],
            vec![sample_export_bookmark(skip_id, "orig-2", None, "10.0.0.1", 22, "ops", None)],
            vec![],
        );
        let p_skip = env.write_import_doc("skip.json", &doc_skip);
        let prev_skip = import_bookmarks_preview_impl(&env.state, &p_skip.to_string_lossy()).unwrap();
        let res_skip = import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: p_skip.to_string_lossy().into_owned(),
                preview_token: prev_skip.preview_token,
                decisions: vec![ImportBookmarkDecision {
                    import_id: skip_id,
                    policy: Some(ImportConflictPolicy::Skip),
                    credential_action: None,
                    selected_credential_id: None,
                }],
            },
        )
        .unwrap();
        assert_eq!(res_skip.backup_file, None);

        // Backup failure aborts commit with zero changes
        let doc_new = sample_export_doc(
            vec![],
            vec![sample_export_bookmark(Uuid::new_v4(), "new", None, "10.0.0.2", 22, "ops", None)],
            vec![],
        );
        let p_new = env.write_import_doc("new.json", &doc_new);
        let prev_new = import_bookmarks_preview_impl(&env.state, &p_new.to_string_lossy()).unwrap();
        set_inject_backup_fail_on_call(1);
        let err = import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: p_new.to_string_lossy().into_owned(),
                preview_token: prev_new.preview_token.clone(),
                decisions: vec![],
            },
        )
        .expect_err("backup failure must abort");
        set_inject_backup_fail_on_call(0);
        assert_eq!(err.code, "backup_failed");
        assert_eq!(std::fs::read(env.data_dir.join("bookmarks.json")).unwrap(), original_disk);
        assert_eq!(env.state.bookmarks.list().len(), 1);

        // Normal commit creates backup visible to vault_list_backups under VaultSlot::Locked
        let res_ok = import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: p_new.to_string_lossy().into_owned(),
                preview_token: prev_new.preview_token,
                decisions: vec![],
            },
        )
        .unwrap();
        let bak_name = res_ok.backup_file.expect("backup file created");
        assert!(bak_name.starts_with("bookmarks.json.bak-import-"));
        assert_eq!(std::fs::read(env.data_dir.join(&bak_name)).unwrap(), original_disk);

        env.set_locked_vault();
        let listed = env.state.vault_list_backups().expect("list under locked");
        assert!(listed.iter().any(|b| b.name == bak_name));

        // Non-regular backup source (directory named bookmarks.json) aborts with backup_failed
        let bad_dir = unique_temp_dir("r12-bad-src");
        std::fs::create_dir_all(bad_dir.join("bookmarks.json")).unwrap();
        let err = create_import_backup(&bad_dir).expect_err("non-file source must abort");
        assert_eq!(err.code, "backup_failed");
        assert_eq!(err.detail, Some("source_unsafe"));
        let _ = std::fs::remove_dir_all(&bad_dir);
    }

    // IE-R13: Write failure inside transact_import returns `io`, rolls back both collections,
    // keeps backup, and leaves original bookmarks.json untouched.
    #[cfg(windows)]
    #[test]
    fn ie_r13_write_failure_rolls_back_and_keeps_backup() {
        let env = TempEnv::new("r13");
        let existing = sample_bookmark(Uuid::new_v4(), "orig", None, "10.0.0.1", 22, "ops", None);
        env.state.bookmarks.upsert(existing).unwrap();
        let bm_path = env.data_dir.join("bookmarks.json");
        let before = std::fs::read(&bm_path).unwrap();

        let grp_id = Uuid::new_v4();
        let doc = sample_export_doc(
            vec![ExportGroup { id: grp_id, name: "NewGrp".into(), parent_id: None }],
            vec![sample_export_bookmark(Uuid::new_v4(), "new", Some(grp_id), "10.0.0.2", 22, "ops", None)],
            vec![],
        );
        let p = env.write_import_doc("fail.json", &doc);
        let preview = import_bookmarks_preview_impl(&env.state, &p.to_string_lossy()).unwrap();

        let original_perms = std::fs::metadata(&bm_path).unwrap().permissions();
        let mut perms = original_perms.clone();
        perms.set_readonly(true);
        std::fs::set_permissions(&bm_path, perms).unwrap();

        let err = import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: p.to_string_lossy().into_owned(),
                preview_token: preview.preview_token,
                decisions: vec![],
            },
        )
        .expect_err("write failure must return io");
        assert_eq!(err.code, "io");
        assert_eq!(env.state.bookmarks.list().len(), 1, "bookmarks rolled back");
        assert_eq!(env.state.groups.list().len(), 0, "groups rolled back");
        assert_eq!(std::fs::read(&bm_path).unwrap(), before, "disk unchanged");
        assert!(
            env.state
                .vault_list_backups()
                .unwrap()
                .iter()
                .any(|b| b.name.starts_with("bookmarks.json.bak-import-")),
            "backup preserved"
        );

        std::fs::set_permissions(&bm_path, original_perms).unwrap();
    }

    // IE-R14: Error redaction & static audit (no store_error / serde_json::Error::to_string in prod code;
    // no sensitive values in error JSON; vault.json SHA-256 / bytes unchanged).
    #[test]
    fn ie_r14_redaction_and_vault_identity() {
        let src = include_str!("import_export_commands.rs");
        let prod = src.split("#[cfg(test)]").next().expect("split test mod");
        assert!(!prod.contains("store_error("), "must not call store_error()");
        assert!(!prod.contains(".to_string()"), "must not leak raw error/value via to_string()");

        let env = TempEnv::new("r14");
        env.set_locked_vault();
        let vault_before = env.vault_bytes();
        let secret_host = "secret-internal-host.example";
        let secret_user = "supersecretuser";
        let secret_cred = "supersecretcred";
        let bad_json = format!(
            r#"{{"schema_version":1,"exported_at":"2026-12-21T00:00:00Z","groups":[],"bookmarks":[{{"id":"{}","name":"n","host":"{secret_host}","port":22,"username":"{secret_user}","credential_name":"{secret_cred}","password":"leaked-password"}}],"tunnels":[]}}"#,
            Uuid::new_v4()
        );
        let p = env.out_dir.join("bad.json");
        std::fs::write(&p, bad_json).unwrap();
        let err = import_bookmarks_preview_impl(&env.state, &p.to_string_lossy()).unwrap_err();
        let serialized = serde_json::to_string(&err).unwrap();
        assert_eq!(err.code, "unknown_field");
        assert_eq!(err.detail, Some(PAYLOAD_PARSE_FAILED));
        for leaked in [secret_host, secret_user, secret_cred, "password", "leaked-password", "bad.json"] {
            assert!(!serialized.contains(leaked), "error leaked {leaked}: {serialized}");
        }
        assert_eq!(env.vault_bytes(), vault_before);
    }

    // IE-R15: vault_list_backups + validate_reveal_target work for bookmarks.json.bak-import-* under Locked.
    #[test]
    fn ie_r15_backup_list_and_reveal_under_locked_vault() {
        let env = TempEnv::new("r15");
        env.state
            .bookmarks
            .upsert(sample_bookmark(Uuid::new_v4(), "orig", None, "10.0.0.1", 22, "ops", None))
            .unwrap();
        let doc = sample_export_doc(
            vec![],
            vec![sample_export_bookmark(Uuid::new_v4(), "new", None, "10.0.0.2", 22, "ops", None)],
            vec![],
        );
        let p = env.write_import_doc("imp.json", &doc);
        let preview = import_bookmarks_preview_impl(&env.state, &p.to_string_lossy()).unwrap();
        let res = import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: p.to_string_lossy().into_owned(),
                preview_token: preview.preview_token,
                decisions: vec![],
            },
        )
        .unwrap();
        let bak_name = res.backup_file.unwrap();

        env.set_locked_vault();
        let backups = env.state.vault_list_backups().expect("list backups while locked");
        let found = backups
            .iter()
            .find(|b| b.name == bak_name)
            .expect("import backup listed while locked");
        let reveal = crate::local_fs::validate_reveal_target(&found.path)
            .expect("validate_reveal_target accepts import backup while locked");
        assert_eq!(reveal, PathBuf::from(&found.path));
    }

    // IE-R16: Important #1 — fail-closed validation of credential_action and selected_credential_id.
    #[test]
    fn ie_r16_credential_action_validation_matrix() {
        let env = TempEnv::new("r16");
        let s_old = Uuid::new_v4();
        let s_dup1 = Uuid::new_v4();
        let s_dup2 = Uuid::new_v4();
        let h_only = Uuid::new_v4();
        let h_invalid = Uuid::new_v4();

        let bm_ambig = sample_bookmark(Uuid::new_v4(), "amb", None, "10.0.0.1", 22, "ops", Some(s_old));
        let bm_unmatch = sample_bookmark(Uuid::new_v4(), "unm", None, "10.0.0.2", 22, "ops", Some(s_old));
        let bm_owned_blk = sample_bookmark(Uuid::new_v4(), "blk", None, "10.0.0.3", 22, "ops", Some(s_old));
        let bm_none = sample_bookmark(Uuid::new_v4(), "non", None, "10.0.0.4", 22, "ops", Some(s_old));
        let bm_strip = sample_bookmark(Uuid::new_v4(), "str", None, "10.0.0.5", 22, "ops", Some(h_invalid));
        let bm_dup1 = sample_bookmark(Uuid::new_v4(), "d1", None, "10.0.0.6", 22, "ops", None);
        let bm_dup2 = sample_bookmark(Uuid::new_v4(), "d2", None, "10.0.0.6", 22, "ops", None);

        for b in [&bm_ambig, &bm_unmatch, &bm_owned_blk, &bm_none, &bm_strip, &bm_dup1, &bm_dup2] {
            env.state.bookmarks.upsert(b.clone()).unwrap();
        }

        let mut bindings = HashMap::new();
        bindings.insert(h_only, HostBinding::confirmed(Uuid::new_v4(), target("9.9.9.9", 22, "root"), Some(1)).unwrap());
        bindings.insert(h_invalid, HostBinding::legacy(bm_strip.id));
        env.set_unlocked_vault(
            vec![
                pwd_cred(s_old, "old", "sec"),
                pwd_cred(s_dup1, "dup", "sec"),
                pwd_cred(s_dup2, "dup", "sec"),
                pwd_cred(h_only, "owned-name", "sec"),
                pwd_cred(h_invalid, "legacy-cred", "sec"),
            ],
            bindings,
            BTreeSet::new(),
        );

        let i_ambig = Uuid::new_v4();
        let i_unmatch = Uuid::new_v4();
        let i_owned_blk = Uuid::new_v4();
        let i_none = Uuid::new_v4();
        let i_strip = Uuid::new_v4();
        let i_dup_host = Uuid::new_v4();
        let i_new = Uuid::new_v4();

        let doc = sample_export_doc(
            vec![],
            vec![
                sample_export_bookmark(i_ambig, "amb2", None, "10.0.0.1", 22, "ops", Some("dup")),
                sample_export_bookmark(i_unmatch, "unm2", None, "10.0.0.2", 22, "ops", Some("missing")),
                sample_export_bookmark(i_owned_blk, "blk2", None, "10.0.0.3", 22, "ops", Some("owned-name")),
                sample_export_bookmark(i_none, "non2", None, "10.0.0.4", 22, "ops", None),
                sample_export_bookmark(i_strip, "str2", None, "10.0.0.5", 22, "ops", None),
                sample_export_bookmark(i_dup_host, "dimp", None, "10.0.0.6", 22, "ops", None),
                sample_export_bookmark(i_new, "new", None, "10.0.0.7", 22, "ops", None),
            ],
            vec![],
        );
        let p = env.write_import_doc("r16.json", &doc);
        let preview = import_bookmarks_preview_impl(&env.state, &p.to_string_lossy()).unwrap();

        let reject_cases = [
            // Overwrite + KeepExisting + selected_credential_id
            ImportBookmarkDecision {
                import_id: i_ambig,
                policy: Some(ImportConflictPolicy::Overwrite),
                credential_action: Some(ExistingCredentialAction::KeepExisting),
                selected_credential_id: Some(s_dup1),
            },
            // Overwrite + Strip + selected_credential_id
            ImportBookmarkDecision {
                import_id: i_ambig,
                policy: Some(ImportConflictPolicy::Overwrite),
                credential_action: Some(ExistingCredentialAction::Strip),
                selected_credential_id: Some(s_dup1),
            },
            // Overwrite + UseImport with no match / no selection
            ImportBookmarkDecision {
                import_id: i_ambig,
                policy: Some(ImportConflictPolicy::Overwrite),
                credential_action: Some(ExistingCredentialAction::UseImport),
                selected_credential_id: None,
            },
            ImportBookmarkDecision {
                import_id: i_unmatch,
                policy: Some(ImportConflictPolicy::Overwrite),
                credential_action: Some(ExistingCredentialAction::UseImport),
                selected_credential_id: None,
            },
            ImportBookmarkDecision {
                import_id: i_owned_blk,
                policy: Some(ImportConflictPolicy::Overwrite),
                credential_action: Some(ExistingCredentialAction::UseImport),
                selected_credential_id: None,
            },
            ImportBookmarkDecision {
                import_id: i_none,
                policy: Some(ImportConflictPolicy::Overwrite),
                credential_action: Some(ExistingCredentialAction::UseImport),
                selected_credential_id: None,
            },
            // Explicit credential_action on non-Overwrite policies
            ImportBookmarkDecision {
                import_id: i_none,
                policy: Some(ImportConflictPolicy::Skip),
                credential_action: Some(ExistingCredentialAction::KeepExisting),
                selected_credential_id: None,
            },
            ImportBookmarkDecision {
                import_id: i_none,
                policy: Some(ImportConflictPolicy::KeepBoth),
                credential_action: Some(ExistingCredentialAction::KeepExisting),
                selected_credential_id: None,
            },
            ImportBookmarkDecision {
                import_id: i_new,
                policy: Some(ImportConflictPolicy::KeepBoth),
                credential_action: Some(ExistingCredentialAction::UseImport),
                selected_credential_id: None,
            },
            ImportBookmarkDecision {
                import_id: i_new,
                policy: Some(ImportConflictPolicy::Skip),
                credential_action: Some(ExistingCredentialAction::Strip),
                selected_credential_id: None,
            },
            ImportBookmarkDecision {
                import_id: i_dup_host,
                policy: Some(ImportConflictPolicy::Skip),
                credential_action: Some(ExistingCredentialAction::KeepExisting),
                selected_credential_id: None,
            },
            ImportBookmarkDecision {
                import_id: i_dup_host,
                policy: Some(ImportConflictPolicy::KeepBoth),
                credential_action: Some(ExistingCredentialAction::KeepExisting),
                selected_credential_id: None,
            },
            ImportBookmarkDecision {
                import_id: i_strip,
                policy: Some(ImportConflictPolicy::OverwriteStripCredential),
                credential_action: Some(ExistingCredentialAction::Strip),
                selected_credential_id: None,
            },
        ];

        for decision in reject_cases {
            let err = import_bookmarks_commit_impl(
                &env.state,
                ImportCommitRequest {
                    path: p.to_string_lossy().into_owned(),
                    preview_token: preview.preview_token.clone(),
                    decisions: vec![decision.clone()],
                },
            )
            .expect_err(&format!("must reject invalid decision: {decision:?}"));
            assert_eq!(err.code, "invalid_credential_selection", "decision={decision:?}");
        }

        // Omitted credential_action + valid selected_credential_id on ambiguous overwrite succeeds.
        import_bookmarks_commit_impl(
            &env.state,
            ImportCommitRequest {
                path: p.to_string_lossy().into_owned(),
                preview_token: preview.preview_token,
                decisions: vec![ImportBookmarkDecision {
                    import_id: i_ambig,
                    policy: Some(ImportConflictPolicy::Overwrite),
                    credential_action: None,
                    selected_credential_id: Some(s_dup1),
                }],
            },
        )
        .expect("omitted action with valid candidate selection succeeds");
        let after = env.state.bookmarks.list().into_iter().find(|b| b.id == bm_ambig.id).unwrap();
        assert_eq!(after.credential_id, Some(s_dup1));

        // Locked vault: overwrite with UseImport when existing has no credential and import has credential_name.
        let env_locked = TempEnv::new("r16-locked");
        env_locked.set_locked_vault();
        let bm_bare = sample_bookmark(Uuid::new_v4(), "bare", None, "10.0.0.9", 22, "ops", None);
        env_locked.state.bookmarks.upsert(bm_bare).unwrap();
        let i_locked = Uuid::new_v4();
        let doc_l = sample_export_doc(
            vec![],
            vec![sample_export_bookmark(i_locked, "bare2", None, "10.0.0.9", 22, "ops", Some("any"))],
            vec![],
        );
        let p_l = env_locked.write_import_doc("locked.json", &doc_l);
        let prev_l = import_bookmarks_preview_impl(&env_locked.state, &p_l.to_string_lossy()).unwrap();
        let err = import_bookmarks_commit_impl(
            &env_locked.state,
            ImportCommitRequest {
                path: p_l.to_string_lossy().into_owned(),
                preview_token: prev_l.preview_token,
                decisions: vec![ImportBookmarkDecision {
                    import_id: i_locked,
                    policy: Some(ImportConflictPolicy::Overwrite),
                    credential_action: Some(ExistingCredentialAction::UseImport),
                    selected_credential_id: None,
                }],
            },
        )
        .expect_err("use_import on vault_locked must be rejected");
        assert_eq!(err.code, "invalid_credential_selection");
    }

    // IE-R17: Important #2 & Minor #1/#2 — import enforces .json extension, trailing separators,
    // ancestor junction checks, and FILE_FLAG_OPEN_REPARSE_POINT on Windows.
    #[test]
    fn ie_r17_import_extension_trailing_sep_and_junction_parent() {
        let env = TempEnv::new("r17");
        let doc = sample_export_doc(
            vec![],
            vec![sample_export_bookmark(Uuid::new_v4(), "ok", None, "10.0.0.1", 22, "ops", None)],
            vec![],
        );

        // Non-.json extensions rejected on import
        for bad in ["notes.txt", "noext"] {
            let p = env.write_import_doc(bad, &doc);
            let err = import_bookmarks_preview_impl(&env.state, &p.to_string_lossy())
                .expect_err("import must reject non-.json");
            assert_eq!(err.code, "unsafe_path", "bad={bad}");
        }

        // Uppercase .JSON allowed on import
        let upper = env.write_import_doc("UPPER.JSON", &doc);
        import_bookmarks_preview_impl(&env.state, &upper.to_string_lossy())
            .expect("uppercase .JSON allowed on import");

        // Trailing separators rejected on both export and import
        for sep in ["\\", "/"] {
            let bad = format!("{}{sep}", env.out_dir.join("file.json").to_string_lossy());
            assert_eq!(
                export_bookmarks_to_path_impl(&env.state, &bad, true).unwrap_err().code,
                "unsafe_path"
            );
            assert_eq!(
                import_bookmarks_preview_impl(&env.state, &bad).unwrap_err().code,
                "unsafe_path"
            );
        }

        // Junction parent directory rejected on import (Windows)
        #[cfg(windows)]
        {
            let real_dir = env.root.join("real_imp_parent");
            std::fs::create_dir_all(&real_dir).unwrap();
            let real_file = real_dir.join("ok.json");
            std::fs::write(&real_file, serde_json::to_vec(&doc).unwrap()).unwrap();
            let junc = env.root.join("junc_imp_parent");
            if create_junction(&junc, &real_dir) {
                let through_junc = junc.join("ok.json");
                let err = import_bookmarks_preview_impl(&env.state, &through_junc.to_string_lossy())
                    .expect_err("import must reject junction parent");
                assert_eq!(err.code, "unsafe_path");
            }
        }
    }

    #[test]
    fn phase1a_import_commit_creates_schema_backup_before_import_backup_on_v1_store() {
        let root = std::env::temp_dir().join(format!(
            "tk_ie_p1a_order_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let data_dir = root.join("data");
        let out_dir = root.join("out");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&out_dir).unwrap();

        // 预置 v1（无 schema_version）bookmarks.json。
        let v1_bytes = serde_json::to_vec(&serde_json::json!({
            "bookmarks": [],
            "groups": [],
            "future_extra": "keep"
        }))
        .unwrap();
        std::fs::write(data_dir.join("bookmarks.json"), &v1_bytes).unwrap();

        let state = AppState::init(&data_dir).expect("init v1 state");
        let doc = sample_export_doc(
            vec![],
            vec![sample_export_bookmark(
                Uuid::new_v4(),
                "srv-1",
                None,
                "10.0.0.9",
                22,
                "ops",
                None,
            )],
            vec![],
        );
        let imp_path = out_dir.join("imp.json");
        std::fs::write(&imp_path, serde_json::to_vec(&doc).unwrap()).unwrap();

        let preview = import_bookmarks_preview_impl(&state, &imp_path.to_string_lossy())
            .expect("preview ok");
        let result = import_bookmarks_commit_impl(
            &state,
            ImportCommitRequest {
                path: imp_path.to_string_lossy().into_owned(),
                preview_token: preview.preview_token,
                decisions: vec![],
            },
        )
        .expect("commit ok");

        assert!(result.backup_file.is_some(), "import backup must be created");
        let entries: Vec<String> = std::fs::read_dir(&data_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        let schema_bak = entries
            .iter()
            .find(|n| n.starts_with("bookmarks.json.bak-schema-"))
            .expect("schema backup must exist");
        let import_bak = result.backup_file.as_ref().unwrap();
        assert_eq!(
            std::fs::read(data_dir.join(schema_bak)).unwrap(),
            v1_bytes,
            "schema backup must capture exact pre-upgrade v1 bytes"
        );
        assert_eq!(
            std::fs::read(data_dir.join(import_bak)).unwrap(),
            v1_bytes,
            "import backup captures pre-import bytes"
        );
        let persisted: serde_json::Value =
            serde_json::from_slice(&std::fs::read(data_dir.join("bookmarks.json")).unwrap())
                .unwrap();
        assert_eq!(persisted["schema_version"], 2);
        assert_eq!(persisted["future_extra"], "keep");

        // C4: schema backup must not be listed or deletable via vault backup APIs.
        let listed = state.vault_list_backups().unwrap();
        assert!(!listed.iter().any(|b| b.name == *schema_bak));
        assert!(state.vault_delete_backup(schema_bak).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }
}
