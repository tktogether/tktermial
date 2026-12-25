//! Phase 1b 同步空间、`.tkman` 清单、`.tksnap` 加密快照与持久化冲突中心 Tauri IPC（16 条命令）。
//!
//! 关键安全与事务约束（Rev.2 `F1–F8`）：
//! - 全部 16 条命令均为 `APP_LOCK_GATED_COMMANDS`，函数体前 600 字符内显式调用
//!   `state.ensure_unlocked()?`，并在持锁后、`spawn_blocking` 返回前与返回前再次复核；
//! - `SyncIpcError` 序列化为 `{ code, message }`（编译期固定短语，零秘密/零路径/零正文回显），
//!   锁定态恒返回 `{ code: "app_locked", message: "application is locked" }`；
//! - Argon2id 耗时操作在业务锁外 `spawn_blocking` 执行，并持独立单飞守卫
//!   `sync_kdf_in_flight: AtomicBool`（RAII Drop 复位，防并发双 512 MiB OOM）；
//! - 严格无环锁序：`sync_lock -> settings_lock -> transfer_history_lock -> command_history_lock
//!   -> credential_reference_gate -> vault -> SHARED_DOCS`；`pending_snapshot_preview` 为独立叶子短锁；
//! - `sync_snapshot_apply` 执行严格 4 阶段多文件事务提交（Pre-flight → 同后缀预备份 →
//!   固定顺序原子写 + 逆序回滚 → Phase D 二次回滚失败锁回 `VaultSlot::Locked`）；
//! - `host-owned` 凭证冲突双层硬禁 `keep_both`；SEC-1 导入强制 `HostBinding::legacy(owner)`；
//! - 零新增后台事件（无锁屏 `emit` 泄露面）；涉及秘密的 DTO 手写脱敏 `fmt::Debug`。

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::State;
use tk_core::command_history::{
    self, COMMAND_HISTORY_FILE_NAME, CommandHistoryEntry, CommandHistoryLoadState,
    is_sensitive_command,
};
use tk_core::credentials::{Credential, CredentialKind, VAULT_SCHEMA_VERSION};
use tk_core::fs_guard;
use tk_core::model::{Bookmark, Group};
use tk_core::settings::{
    self, SETTINGS_FILE_NAME, SettingsFile, SettingsLoadState, SYNCABLE_SETTING_KEYS, ThemeSetting,
};
use tk_core::store::{StoreError, write_bytes_atomic};
use tk_core::sync::crypto::{
    DeviceKeypair, KEY_LEN, KdfParams, LocalKeyProtector, SALT_LEN, SyncCryptoError, WrapPurpose,
    decrypt_record, derive_key_argon2id, derive_passphrase_wrap_key, derive_recovery_wrap_key,
    generate_recovery_code, normalize_and_verify_recovery_code, random_bytes, random_space_id,
    unwrap_root_key, validate_passphrase_len, wrap_root_key_verified,
};
use tk_core::sync::merge::{
    CredentialPayload, CredentialPayloadKind, MergeError, TotpPayload, allowed_resolutions_for,
    apply_imported_host_owned_credential, should_accept_transfer_event, validate_conflict_resolution,
};
use tk_core::sync::model::{
    ConflictEntry, ConflictResolution, DeviceEntry, LOCAL_SYNC_INDEX_FILE_NAME,
    LOCAL_SYNC_INDEX_SCHEMA_VERSION, LocalSyncIndex, LocalSyncIndexLoadState,
    MAX_MAN_ENVELOPE_BYTES, RecordKind, SPACE_PROTOCOL_VERSION, SpaceManifest, SyncModelError,
    compute_content_hash, decode_base64_standard, decode_manifest_envelope,
    decode_manifest_envelope_base64, decode_manifest_header, encode_base64_standard,
    encode_manifest_envelope,
};
use tk_core::sync::snapshot::{
    MAX_SNAPSHOT_CT_BYTES, MAX_SNAPSHOT_HEADER_BYTES, SnapshotDecision, SnapshotError,
    SnapshotLocalSummary, SnapshotPlainEnvelope, SnapshotPreview, SnapshotRecord, SnapshotScope,
    build_snapshot_preview, decrypt_and_verify_snapshot, export_snapshot,
    validate_snapshot_decisions,
};
use tk_core::transfer_history::{
    self, TRANSFER_HISTORY_FILE_NAME, TransferHistoryLoadState, TransferHistoryRecord,
};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::commands::{AppState, VaultSlot, path_exists_no_follow, write_backup_new};
use crate::file_picker::{
    OPEN_TKMAN_DIALOG_TITLE, OPEN_TKSNAP_DIALOG_TITLE, SAVE_TKMAN_DIALOG_TITLE,
    SAVE_TKSNAP_DIALOG_TITLE, TKMAN_DEFAULT_EXT, TKMAN_FILTER_SPEC, TKSNAP_DEFAULT_EXT,
    TKSNAP_FILTER_SPEC, pick_sync_file_impl,
};
use crate::import_export_commands::{
    read_import_file_bounded_with_ext, validate_export_path_with_ext,
};

/// `PendingSnapshotPreview` 单调时钟 TTL（10 分钟）。
pub const SNAPSHOT_PREVIEW_TTL: Duration = Duration::from_secs(10 * 60);

/// 快照文件读取上限（魔数 + 版本 + 头长 + 公开头 + 密文长 + 密文）。
const MAX_SNAPSHOT_FILE_BYTES: usize =
    8 + 2 + 4 + MAX_SNAPSHOT_HEADER_BYTES + 8 + MAX_SNAPSHOT_CT_BYTES as usize;

/// 改密/密钥轮换连续失败限速阈值与冷却时长。
const SYNC_ROTATE_MAX_FAILURES: u32 = 5;
const SYNC_ROTATE_LOCKOUT: Duration = Duration::from_secs(60);

/// 快照备份前缀（用于 `backup_kind_for` / `vault_delete_backup` 豁免与统一后缀生成）。
pub(crate) const SNAPSHOT_BACKUP_INFIX: &str = ".bak-snapshot-";
pub(crate) const BOOKMARKS_SNAPSHOT_BACKUP_PREFIX: &str = "bookmarks.json.bak-snapshot-";
pub(crate) const VAULT_SNAPSHOT_BACKUP_PREFIX: &str = "vault.json.bak-snapshot-";

const BOOKMARKS_FILE_NAME: &str = "bookmarks.json";
const VAULT_FILE_NAME: &str = "vault.json";

/// 同步 IPC 错误码（前后端统一 `snake_case`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncIpcErrorCode {
    AppLocked,
    Busy,
    Throttled,
    InvalidInput,
    PassphraseTooShort,
    PassphraseMismatch,
    BadCredentials,
    InvalidRecoveryCode,
    SpaceAlreadyExists,
    NotInitialized,
    Corrupt,
    UnsupportedVersion,
    VaultLocked,
    AlreadyExists,
    UnsafePath,
    FileNotFound,
    PayloadTooLarge,
    ReparsePoint,
    DecryptFailed,
    IntegrityFailed,
    ScopeViolation,
    PreviewStale,
    InvalidDecisions,
    HostOwnedKeepBothForbidden,
    ConflictNotFound,
    Conflict,
    UnsupportedConflictApply,
    InvalidTotp,
    ConfirmationMismatch,
    KeyProtectorUnavailable,
    KeyProtectorFailed,
    BackupFailed,
    RollbackIncomplete,
    Io,
    Internal,
}

impl SyncIpcErrorCode {
    pub const fn fixed_message(self) -> &'static str {
        match self {
            Self::AppLocked => "application is locked",
            Self::Busy => "another key derivation operation is in progress",
            Self::Throttled => "too many failed attempts; try again later",
            Self::InvalidInput => "invalid sync request",
            Self::PassphraseTooShort => "passphrase must be at least 12 characters",
            Self::PassphraseMismatch => "passphrases do not match",
            Self::BadCredentials => "invalid passphrase or recovery code",
            Self::InvalidRecoveryCode => "invalid recovery code format",
            Self::SpaceAlreadyExists => "sync space already exists on this device",
            Self::NotInitialized => "sync space is not initialized",
            Self::Corrupt => "sync or store file is corrupt",
            Self::UnsupportedVersion => "unsupported file or schema version",
            Self::VaultLocked => "credential vault must be unlocked",
            Self::AlreadyExists => "target file already exists",
            Self::UnsafePath => "target path is not allowed",
            Self::FileNotFound => "source file not found",
            Self::PayloadTooLarge => "file exceeds maximum allowed size",
            Self::ReparsePoint => "symlink or reparse point rejected",
            Self::DecryptFailed => "decryption failed or file is corrupted",
            Self::IntegrityFailed => "snapshot integrity verification failed",
            Self::ScopeViolation => "snapshot scope validation failed",
            Self::PreviewStale => "snapshot preview expired or vault state changed",
            Self::InvalidDecisions => "conflict decisions are incomplete or invalid",
            Self::HostOwnedKeepBothForbidden => "host-owned credential forbids keep_both",
            Self::ConflictNotFound => "conflict entry not found",
            Self::Conflict => "sync state changed concurrently; please retry",
            Self::UnsupportedConflictApply => "conflict resolution for this record type is not supported",
            Self::InvalidTotp => "invalid totp configuration in payload",
            Self::ConfirmationMismatch => "confirmation phrase does not match",
            Self::KeyProtectorUnavailable => "local key protector unavailable",
            Self::KeyProtectorFailed => "local key protection failed",
            Self::BackupFailed => "failed to create safety backup",
            Self::RollbackIncomplete => "rollback incomplete; restore from .bak-snapshot backup",
            Self::Io => "sync io error",
            Self::Internal => "sync internal error",
        }
    }
}

/// 同步 IPC 结构化错误载荷（`camelCase`，编译期固定短语，零秘密/零路径/零正文回显）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncIpcError {
    pub code: SyncIpcErrorCode,
    pub message: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_suffix: Option<String>,
}

impl SyncIpcError {
    pub const fn new(code: SyncIpcErrorCode) -> Self {
        Self {
            code,
            message: code.fixed_message(),
            backup_suffix: None,
        }
    }

    pub const fn app_locked() -> Self {
        Self::new(SyncIpcErrorCode::AppLocked)
    }

    pub fn with_backup_suffix(code: SyncIpcErrorCode, suffix: String) -> Self {
        Self {
            code,
            message: code.fixed_message(),
            backup_suffix: Some(suffix),
        }
    }
}

impl fmt::Display for SyncIpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

impl From<SyncCryptoError> for SyncIpcError {
    fn from(err: SyncCryptoError) -> Self {
        let code = match err {
            SyncCryptoError::InvalidPassphrase => SyncIpcErrorCode::InvalidInput,
            SyncCryptoError::PassphraseTooShort => SyncIpcErrorCode::PassphraseTooShort,
            SyncCryptoError::InvalidRecoveryCode => SyncIpcErrorCode::InvalidRecoveryCode,
            SyncCryptoError::KeyProtectorUnavailable => SyncIpcErrorCode::KeyProtectorUnavailable,
            SyncCryptoError::KeyProtectorFailed => SyncIpcErrorCode::KeyProtectorFailed,
            SyncCryptoError::AeadFailed => SyncIpcErrorCode::BadCredentials,
            _ => SyncIpcErrorCode::Internal,
        };
        Self::new(code)
    }
}

impl From<SyncModelError> for SyncIpcError {
    fn from(err: SyncModelError) -> Self {
        let code = match err {
            SyncModelError::UnsupportedVersion => SyncIpcErrorCode::UnsupportedVersion,
            SyncModelError::PayloadTooLarge => SyncIpcErrorCode::PayloadTooLarge,
            SyncModelError::Corrupt => SyncIpcErrorCode::Corrupt,
            SyncModelError::ReparsePoint => SyncIpcErrorCode::ReparsePoint,
            SyncModelError::InvalidManifestEnvelope => SyncIpcErrorCode::InvalidInput,
            SyncModelError::ExcludedAssetOrKey | SyncModelError::InvalidRecordId => {
                SyncIpcErrorCode::InvalidInput
            }
            SyncModelError::Crypto => SyncIpcErrorCode::BadCredentials,
            SyncModelError::Io => SyncIpcErrorCode::Io,
        };
        Self::new(code)
    }
}

impl From<SnapshotError> for SyncIpcError {
    fn from(err: SnapshotError) -> Self {
        let code = match err {
            SnapshotError::PassphraseTooShort => SyncIpcErrorCode::PassphraseTooShort,
            SnapshotError::DecryptFailed => SyncIpcErrorCode::DecryptFailed,
            SnapshotError::UnsupportedVersion => SyncIpcErrorCode::UnsupportedVersion,
            SnapshotError::PayloadTooLarge => SyncIpcErrorCode::PayloadTooLarge,
            SnapshotError::ScopeViolation => SyncIpcErrorCode::ScopeViolation,
            SnapshotError::IntegrityFailed => SyncIpcErrorCode::IntegrityFailed,
            SnapshotError::InvalidDecisions => SyncIpcErrorCode::InvalidDecisions,
            SnapshotError::HostOwnedKeepBothForbidden => {
                SyncIpcErrorCode::HostOwnedKeepBothForbidden
            }
            SnapshotError::InvalidFormat | SnapshotError::InvalidKdfParams => {
                SyncIpcErrorCode::InvalidInput
            }
            SnapshotError::Crypto => SyncIpcErrorCode::Internal,
        };
        Self::new(code)
    }
}

impl From<MergeError> for SyncIpcError {
    fn from(err: MergeError) -> Self {
        let code = match err {
            MergeError::HostOwnedKeepBothForbidden => SyncIpcErrorCode::HostOwnedKeepBothForbidden,
            MergeError::InvalidTotp => SyncIpcErrorCode::InvalidTotp,
            MergeError::InvalidResolution => SyncIpcErrorCode::InvalidInput,
            _ => SyncIpcErrorCode::InvalidInput,
        };
        Self::new(code)
    }
}

/// 独立 Argon2id 单飞守卫（Drop 复位，panic 展开也不卡死 `Busy`）。
pub struct SyncKdfGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for SyncKdfGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

pub(crate) fn try_acquire_sync_kdf(flag: &Arc<AtomicBool>) -> Result<SyncKdfGuard, SyncIpcError> {
    flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .map(|_| SyncKdfGuard {
            flag: Arc::clone(flag),
        })
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Busy))
}

/// 同步口令/恢复码验证连续失败限速状态。
#[derive(Default)]
pub struct SyncRotateThrottle {
    consecutive_failures: u32,
    locked_until: Option<Instant>,
}

impl SyncRotateThrottle {
    pub fn check(&mut self, now: Instant) -> Result<(), SyncIpcError> {
        if let Some(until) = self.locked_until {
            if now < until {
                return Err(SyncIpcError::new(SyncIpcErrorCode::Throttled));
            }
            self.locked_until = None;
            self.consecutive_failures = 0;
        }
        Ok(())
    }

    pub fn record_failure(&mut self, now: Instant) {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.consecutive_failures >= SYNC_ROTATE_MAX_FAILURES {
            self.locked_until = Some(now + SYNC_ROTATE_LOCKOUT);
        }
    }

    pub fn reset(&mut self) {
        self.consecutive_failures = 0;
        self.locked_until = None;
    }
}

/// 挂起的快照导入预览（仅存于叶子短锁，绑定单调 `Instant` 10m TTL 与 `vault_session_gen`）。
pub struct PendingSnapshotPreview {
    pub preview: SnapshotPreview,
    pub envelope: SnapshotPlainEnvelope,
    pub created_at: Instant,
    pub vault_session_token: Option<u64>,
    pub requires_vault: bool,
}

impl fmt::Debug for PendingSnapshotPreview {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PendingSnapshotPreview")
            .field("preview_token", &"<redacted>")
            .field("record_count", &self.envelope.records.len())
            .field("conflict_count", &self.preview.conflicts.len())
            .field("requires_vault", &self.requires_vault)
            .field("has_vault_token", &self.vault_session_token.is_some())
            .finish()
    }
}

impl PendingSnapshotPreview {
    pub fn is_expired(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.created_at) > SNAPSHOT_PREVIEW_TTL
    }
}

// —— DTOs ——

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatusDto {
    pub initialized: bool,
    pub load_state: LocalSyncIndexLoadState,
    pub unsupported_version: Option<String>,
    pub space_id: Option<String>,
    pub device_id: Option<String>,
    pub device_display_name: Option<String>,
    pub key_epoch: Option<u64>,
    pub previous_epoch_count: usize,
    pub credential_sync_enabled: bool,
    pub pending_push_count: usize,
    pub conflict_count: usize,
    pub lamport_clock: u64,
    pub last_sync_error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncCreateSpaceResultDto {
    pub status: SyncStatusDto,
    pub recovery_code: String,
}

impl fmt::Debug for SyncCreateSpaceResultDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncCreateSpaceResultDto")
            .field("status", &self.status)
            .field("recovery_code", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncAuthMode {
    Passphrase,
    RecoveryCode,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "mode")]
pub enum SyncRotateRequestDto {
    #[serde(rename_all = "camelCase")]
    ChangePassphrase {
        auth_mode: SyncAuthMode,
        current_secret: String,
        new_passphrase: String,
        new_passphrase_confirm: String,
    },
    #[serde(rename_all = "camelCase")]
    RotateRootKey {
        auth_mode: SyncAuthMode,
        current_secret: String,
        new_passphrase: String,
        new_passphrase_confirm: String,
    },
}

impl fmt::Debug for SyncRotateRequestDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ChangePassphrase { auth_mode, .. } => f
                .debug_struct("SyncRotateRequestDto::ChangePassphrase")
                .field("auth_mode", auth_mode)
                .field("secrets", &"<redacted>")
                .finish(),
            Self::RotateRootKey { auth_mode, .. } => f
                .debug_struct("SyncRotateRequestDto::RotateRootKey")
                .field("auth_mode", auth_mode)
                .field("secrets", &"<redacted>")
                .finish(),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRotateResultDto {
    pub status: SyncStatusDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_recovery_code: Option<String>,
}

impl fmt::Debug for SyncRotateResultDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncRotateResultDto")
            .field("status", &self.status)
            .field("has_new_recovery_code", &self.new_recovery_code.is_some())
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBackupActionResultDto {
    pub backup_file: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncExportResultDto {
    pub bytes_written: usize,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotExportRequestDto {
    pub path: String,
    #[serde(default)]
    pub overwrite: bool,
    pub passphrase: String,
    pub passphrase_confirm: String,
    pub scopes: Vec<SnapshotScope>,
    #[serde(default)]
    pub include_command_history: bool,
    #[serde(default)]
    pub confirm_include_credentials: bool,
}

impl fmt::Debug for SnapshotExportRequestDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SnapshotExportRequestDto")
            .field("path", &"<redacted>")
            .field("overwrite", &self.overwrite)
            .field("passphrase", &"<redacted>")
            .field("scopes", &self.scopes)
            .field("include_command_history", &self.include_command_history)
            .field("confirm_include_credentials", &self.confirm_include_credentials)
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotApplyResultDto {
    pub added_count: usize,
    pub updated_count: usize,
    pub skipped_count: usize,
    pub invalid_count: usize,
    pub backup_suffix: Option<String>,
    pub sync_dirty_enqueued: usize,
    pub sync_index_update_failed: bool,
}

/// 携带递归清零 Drop 语义的临时 JSON 值包装（用于克隆凭证载荷）。
struct ZeroizingJson(serde_json::Value);

impl Drop for ZeroizingJson {
    fn drop(&mut self) {
        tk_core::sync::snapshot::zeroize_json_value(&mut self.0);
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictDto {
    pub record_id: String,
    pub kind: RecordKind,
    pub is_host_owned: bool,
    pub allowed_resolutions: Vec<ConflictResolution>,
    pub has_totp: bool,
    pub remote_target_hint: Option<String>,
    pub invalid_reason: Option<String>,
    pub local_revision_counter: u64,
    pub remote_revision_counter: u64,
    pub detected_at_unix_ms: i64,
}

// —— Helpers ——

fn now_unix_ms_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn now_unix_ms_u128() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = compute_content_hash(bytes);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn sync_index_path(data_dir: &Path) -> PathBuf {
    data_dir.join(LOCAL_SYNC_INDEX_FILE_NAME)
}

fn platform_protector() -> Box<dyn LocalKeyProtector> {
    #[cfg(windows)]
    {
        Box::new(tk_core::sync::crypto::DpapiKeyProtector)
    }
    #[cfg(not(windows))]
    {
        Box::new(tk_core::sync::crypto::UnavailableKeyProtector)
    }
}

fn status_from_load_result(res: &tk_core::sync::model::LocalSyncIndexLoadResult) -> SyncStatusDto {
    match (&res.state, &res.index) {
        (LocalSyncIndexLoadState::Ok, Some(idx)) => SyncStatusDto {
            initialized: true,
            load_state: LocalSyncIndexLoadState::Ok,
            unsupported_version: None,
            space_id: Some(idx.space_id.to_string()),
            device_id: Some(idx.device_id.to_string()),
            device_display_name: Some(idx.device_display_name.clone()),
            key_epoch: Some(idx.key_epoch),
            previous_epoch_count: idx.previous_sealed_root_keys.len(),
            credential_sync_enabled: idx.manifest.credential_sync_enabled,
            pending_push_count: idx.dirty_queue.len(),
            conflict_count: idx.conflicts.len(),
            lamport_clock: idx.lamport_clock,
            last_sync_error: idx.last_sync_error.clone(),
        },
        _ => SyncStatusDto {
            initialized: false,
            load_state: res.state,
            unsupported_version: res.unsupported_version.clone(),
            space_id: None,
            device_id: None,
            device_display_name: None,
            key_epoch: None,
            previous_epoch_count: 0,
            credential_sync_enabled: false,
            pending_push_count: 0,
            conflict_count: 0,
            lamport_clock: 0,
            last_sync_error: None,
        },
    }
}

fn status_from_index(idx: &LocalSyncIndex) -> SyncStatusDto {
    SyncStatusDto {
        initialized: true,
        load_state: LocalSyncIndexLoadState::Ok,
        unsupported_version: None,
        space_id: Some(idx.space_id.to_string()),
        device_id: Some(idx.device_id.to_string()),
        device_display_name: Some(idx.device_display_name.clone()),
        key_epoch: Some(idx.key_epoch),
        previous_epoch_count: idx.previous_sealed_root_keys.len(),
        credential_sync_enabled: idx.manifest.credential_sync_enabled,
        pending_push_count: idx.dirty_queue.len(),
        conflict_count: idx.conflicts.len(),
        lamport_clock: idx.lamport_clock,
        last_sync_error: idx.last_sync_error.clone(),
    }
}

fn ensure_index_missing_for_init(path: &Path) -> Result<(), SyncIpcError> {
    let loaded = LocalSyncIndex::load(path);
    match loaded.state {
        LocalSyncIndexLoadState::Missing => Ok(()),
        LocalSyncIndexLoadState::Ok => Err(SyncIpcError::new(SyncIpcErrorCode::SpaceAlreadyExists)),
        LocalSyncIndexLoadState::UnsupportedVersion => {
            Err(SyncIpcError::new(SyncIpcErrorCode::UnsupportedVersion))
        }
        LocalSyncIndexLoadState::Corrupt => Err(SyncIpcError::new(SyncIpcErrorCode::Corrupt)),
        LocalSyncIndexLoadState::PayloadTooLarge => {
            Err(SyncIpcError::new(SyncIpcErrorCode::PayloadTooLarge))
        }
        LocalSyncIndexLoadState::ReparsePoint => {
            Err(SyncIpcError::new(SyncIpcErrorCode::ReparsePoint))
        }
        LocalSyncIndexLoadState::Io => Err(SyncIpcError::new(SyncIpcErrorCode::Io)),
    }
}

fn load_index_required(path: &Path) -> Result<LocalSyncIndex, SyncIpcError> {
    match LocalSyncIndex::load_strict(path)? {
        Some(idx) => Ok(idx),
        None => Err(SyncIpcError::new(SyncIpcErrorCode::NotInitialized)),
    }
}

fn sanitize_device_display_name(raw: Option<String>) -> String {
    let default = || String::from("Windows 设备");
    let Some(raw) = raw else {
        return default();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return default();
    }
    trimmed.chars().take(64).collect()
}

fn is_leave_confirm_valid(input: &str) -> bool {
    let t = input.trim();
    t.eq_ignore_ascii_case("LEAVE") || t == "退出"
}

fn is_reset_confirm_valid(input: &str) -> bool {
    let t = input.trim();
    t.eq_ignore_ascii_case("RESET") || t == "重置"
}

fn current_vault_session_token(state: &AppState) -> Option<u64> {
    let slot = state.vault.lock().expect("vault slot poisoned");
    match &*slot {
        VaultSlot::Unlocked { .. } => Some(state.vault_session_gen.load(Ordering::Acquire)),
        VaultSlot::Missing | VaultSlot::Locked => None,
    }
}

fn current_vault_store_clone(
    state: &AppState,
) -> Result<(Arc<tk_core::credentials::CredentialStore>, u64), SyncIpcError> {
    let slot = state.vault.lock().expect("vault slot poisoned");
    match &*slot {
        VaultSlot::Unlocked { store, .. } => {
            Ok((Arc::clone(store), state.vault_session_gen.load(Ordering::Acquire)))
        }
        VaultSlot::Missing | VaultSlot::Locked => Err(SyncIpcError::new(SyncIpcErrorCode::VaultLocked)),
    }
}

fn unseal_root_key_for_epoch(
    index: &LocalSyncIndex,
    epoch: u64,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncIpcError> {
    let b64 = if epoch == index.key_epoch {
        &index.sealed_root_key_b64
    } else {
        index
            .previous_sealed_root_keys
            .get(&epoch)
            .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::KeyProtectorFailed))?
    };
    let sealed = decode_base64_standard(b64)
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
    let protector = platform_protector();
    let plain = protector.unseal(&sealed)?;
    if plain.len() != KEY_LEN {
        return Err(SyncIpcError::new(SyncIpcErrorCode::KeyProtectorFailed));
    }
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    out.copy_from_slice(&plain);
    Ok(out)
}

struct ManifestWrapParams<'a> {
    space_id: Uuid,
    key_epoch: u64,
    salt: &'a [u8; SALT_LEN],
    kdf_params: &'a KdfParams,
    pw_wrapped: &'a [u8],
    rec_wrapped: &'a [u8],
}

fn unwrap_manifest_root_key(
    params: ManifestWrapParams<'_>,
    auth_mode: SyncAuthMode,
    secret: &str,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncIpcError> {
    match auth_mode {
        SyncAuthMode::Passphrase => {
            let derived = derive_key_argon2id(secret, params.salt, params.kdf_params)?;
            let kek = derive_passphrase_wrap_key(
                &derived,
                params.salt,
                params.space_id,
                params.key_epoch,
            )?;
            unwrap_root_key(
                &kek,
                params.pw_wrapped,
                params.space_id,
                WrapPurpose::Passphrase,
                params.key_epoch,
            )
            .map_err(Into::into)
        }
        SyncAuthMode::RecoveryCode => {
            let raw = normalize_and_verify_recovery_code(secret)?;
            let kek = derive_recovery_wrap_key(
                &raw,
                params.salt,
                params.space_id,
                params.key_epoch,
            )?;
            unwrap_root_key(
                &kek,
                params.rec_wrapped,
                params.space_id,
                WrapPurpose::Recovery,
                params.key_epoch,
            )
            .map_err(Into::into)
        }
    }
}

fn map_ie_error(err: crate::import_export_commands::ImportExportError) -> SyncIpcError {
    let code = match err.code {
        "target_exists" => SyncIpcErrorCode::AlreadyExists,
        "file_not_found" => SyncIpcErrorCode::FileNotFound,
        "file_too_large" => SyncIpcErrorCode::PayloadTooLarge,
        "unsafe_path" => SyncIpcErrorCode::UnsafePath,
        _ => SyncIpcErrorCode::Io,
    };
    SyncIpcError::new(code)
}

fn map_file_picker_error(err: crate::file_picker::FilePickerError) -> SyncIpcError {
    use crate::file_picker::FilePickerError;
    let code = match err {
        FilePickerError::AppLocked => SyncIpcErrorCode::AppLocked,
        FilePickerError::Busy => SyncIpcErrorCode::Busy,
        FilePickerError::Unavailable | FilePickerError::RequiresForeground => {
            SyncIpcErrorCode::InvalidInput
        }
        FilePickerError::InvalidPath => SyncIpcErrorCode::UnsafePath,
        FilePickerError::Failed => SyncIpcErrorCode::Io,
    };
    SyncIpcError::new(code)
}

// —— Test-only fault injection hooks for 4-phase snapshot rollback ——

#[cfg(test)]
static INJECT_SNAPSHOT_WRITE_FAIL_AT: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(usize::MAX);
#[cfg(test)]
static INJECT_SNAPSHOT_ROLLBACK_FAIL_AT: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(usize::MAX);
#[cfg(test)]
static INJECT_CONFLICT_VAULT_SAVE_FAIL: AtomicBool = AtomicBool::new(false);
#[cfg(test)]
static INJECT_CONFLICT_VAULT_RESTORE_FAIL: AtomicBool = AtomicBool::new(false);

#[cfg(test)]
pub(crate) fn set_inject_conflict_vault_save_fail(fail: bool) {
    INJECT_CONFLICT_VAULT_SAVE_FAIL.store(fail, Ordering::Release);
}

#[cfg(test)]
pub(crate) fn set_inject_conflict_vault_restore_fail(fail: bool) {
    INJECT_CONFLICT_VAULT_RESTORE_FAIL.store(fail, Ordering::Release);
}

fn save_vault_for_conflict(store: &tk_core::credentials::CredentialStore) -> Result<(), SyncIpcError> {
    #[cfg(test)]
    {
        if INJECT_CONFLICT_VAULT_SAVE_FAIL.load(Ordering::Acquire) {
            return Err(SyncIpcError::new(SyncIpcErrorCode::Io));
        }
    }
    store
        .save()
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))
}

fn restore_vault_for_conflict(
    store: &tk_core::credentials::CredentialStore,
    creds: Vec<Credential>,
    bindings: std::collections::HashMap<Uuid, tk_core::credentials::HostBinding>,
    owned: BTreeSet<Uuid>,
) -> Result<(), ()> {
    #[cfg(test)]
    {
        if INJECT_CONFLICT_VAULT_RESTORE_FAIL.load(Ordering::Acquire) {
            return Err(());
        }
    }
    store.restore_document(creds, bindings, owned).map_err(|_| ())
}

#[cfg(test)]
pub(crate) fn set_inject_snapshot_write_fail_at(step: Option<usize>) {
    INJECT_SNAPSHOT_WRITE_FAIL_AT.store(step.unwrap_or(usize::MAX), Ordering::Release);
}

#[cfg(test)]
pub(crate) fn set_inject_snapshot_rollback_fail_at(step: Option<usize>) {
    INJECT_SNAPSHOT_ROLLBACK_FAIL_AT.store(step.unwrap_or(usize::MAX), Ordering::Release);
}

fn write_target_atomic_step(step_idx: usize, path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    #[cfg(test)]
    {
        if INJECT_SNAPSHOT_WRITE_FAIL_AT.load(Ordering::Acquire) == step_idx {
            return Err(std::io::Error::other("injected snapshot write failure"));
        }
    }
    let _ = step_idx;
    write_bytes_atomic(path, bytes)
}

fn rollback_target_step(
    step_idx: usize,
    path: &Path,
    existed: bool,
    old_bytes: &[u8],
) -> std::io::Result<()> {
    #[cfg(test)]
    {
        if INJECT_SNAPSHOT_ROLLBACK_FAIL_AT.load(Ordering::Acquire) == step_idx {
            return Err(std::io::Error::other("injected snapshot rollback failure"));
        }
    }
    let _ = step_idx;
    if existed {
        write_bytes_atomic(path, old_bytes)
    } else {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }
}

/// 泛化 `unique_backup_suffix`：为多文件快照事务分配唯一后缀（跨所有目标文件无冲突）。
pub(crate) fn unique_snapshot_backup_suffix(
    dir: &Path,
    file_names: &[&str],
    unix_ms: u128,
) -> String {
    let mut suffix = unix_ms.to_string();
    let mut attempt = 0u32;
    loop {
        let all_free = file_names.iter().all(|name| {
            !path_exists_no_follow(&dir.join(format!("{name}{SNAPSHOT_BACKUP_INFIX}{suffix}")))
        });
        if all_free {
            return suffix;
        }
        attempt += 1;
        suffix = format!("{unix_ms}-{attempt}");
    }
}

// —— Snapshot serialization helpers ——

fn credential_to_payload(
    cred: &Credential,
    store: &tk_core::credentials::CredentialStore,
) -> Result<CredentialPayload, SyncIpcError> {
    let kind = match &cred.kind {
        CredentialKind::Password { secret } => CredentialPayloadKind::Password {
            secret_b64: encode_base64_standard(secret),
        },
        CredentialKind::Key { pem, passphrase } => CredentialPayloadKind::Key {
            pem_b64: encode_base64_standard(pem),
            passphrase_b64: passphrase.as_ref().map(|p| encode_base64_standard(p)),
        },
    };
    let totp = match &cred.totp {
        Some(cfg) => Some(TotpPayload::from_config(cfg)?),
        None => None,
    };
    let is_host_owned = store.is_host_owned(cred.id);
    let binding = store.binding_of(cred.id);
    let owner_bookmark_id = binding.as_ref().map(|b| b.owner_bookmark_id);
    let remote_target_hint = binding.and_then(|b| b.target);
    Ok(CredentialPayload {
        id: cred.id,
        name: cred.name.clone(),
        kind,
        totp,
        is_host_owned,
        owner_bookmark_id,
        remote_target_hint,
    })
}

fn setting_value_json(file: &SettingsFile, key: &str) -> serde_json::Value {
    match key {
        "theme" => serde_json::to_value(file.values.theme).unwrap_or(serde_json::Value::Null),
        "cursor_highlight" => serde_json::Value::Bool(file.values.cursor_highlight),
        "terminal_cursor_blink" => serde_json::Value::Bool(file.values.terminal_cursor_blink),
        "transfer_verify_sha256" => serde_json::Value::Bool(file.values.transfer_verify_sha256),
        "transfer_history_retention_days" => {
            serde_json::json!(file.values.transfer_history_retention_days)
        }
        "transfer_history_retention_count" => {
            serde_json::json!(file.values.transfer_history_retention_count)
        }
        _ => serde_json::Value::Null,
    }
}

fn apply_setting_value(file: &mut SettingsFile, key: &str, value: &serde_json::Value) -> bool {
    match key {
        "theme" => match serde_json::from_value::<ThemeSetting>(value.clone()) {
            Ok(v) => {
                file.values.theme = v;
                true
            }
            Err(_) => false,
        },
        "cursor_highlight" => match value.as_bool() {
            Some(v) => {
                file.values.cursor_highlight = v;
                true
            }
            None => false,
        },
        "terminal_cursor_blink" => match value.as_bool() {
            Some(v) => {
                file.values.terminal_cursor_blink = v;
                true
            }
            None => false,
        },
        "transfer_verify_sha256" => match value.as_bool() {
            Some(v) => {
                file.values.transfer_verify_sha256 = v;
                true
            }
            None => false,
        },
        "transfer_history_retention_days" => match value.as_u64() {
            Some(v) if (1..=3_650).contains(&v) => {
                file.values.transfer_history_retention_days = v as u32;
                true
            }
            _ => false,
        },
        "transfer_history_retention_count" => match value.as_u64() {
            Some(v) if (1..=5_000).contains(&v) => {
                file.values.transfer_history_retention_count = v as u32;
                true
            }
            _ => false,
        },
        _ => false,
    }
}

fn ensure_settings_load_ok(state: SettingsLoadState) -> Result<(), SyncIpcError> {
    match state {
        SettingsLoadState::Ok | SettingsLoadState::Missing => Ok(()),
        SettingsLoadState::Corrupt => Err(SyncIpcError::new(SyncIpcErrorCode::Corrupt)),
        SettingsLoadState::UnsupportedVersion => {
            Err(SyncIpcError::new(SyncIpcErrorCode::UnsupportedVersion))
        }
        SettingsLoadState::PayloadTooLarge => {
            Err(SyncIpcError::new(SyncIpcErrorCode::PayloadTooLarge))
        }
        SettingsLoadState::ReparsePoint => Err(SyncIpcError::new(SyncIpcErrorCode::ReparsePoint)),
        SettingsLoadState::Io => Err(SyncIpcError::new(SyncIpcErrorCode::Io)),
    }
}

fn ensure_transfer_history_load_ok(state: TransferHistoryLoadState) -> Result<(), SyncIpcError> {
    match state {
        TransferHistoryLoadState::Ok | TransferHistoryLoadState::Missing => Ok(()),
        TransferHistoryLoadState::Corrupt => Err(SyncIpcError::new(SyncIpcErrorCode::Corrupt)),
        TransferHistoryLoadState::UnsupportedVersion => {
            Err(SyncIpcError::new(SyncIpcErrorCode::UnsupportedVersion))
        }
        TransferHistoryLoadState::PayloadTooLarge => {
            Err(SyncIpcError::new(SyncIpcErrorCode::PayloadTooLarge))
        }
        TransferHistoryLoadState::ReparsePoint => {
            Err(SyncIpcError::new(SyncIpcErrorCode::ReparsePoint))
        }
        TransferHistoryLoadState::Io => Err(SyncIpcError::new(SyncIpcErrorCode::Io)),
    }
}

fn ensure_command_history_load_ok(state: CommandHistoryLoadState) -> Result<(), SyncIpcError> {
    match state {
        CommandHistoryLoadState::Ok | CommandHistoryLoadState::Missing => Ok(()),
        CommandHistoryLoadState::Corrupt => Err(SyncIpcError::new(SyncIpcErrorCode::Corrupt)),
        CommandHistoryLoadState::UnsupportedVersion => {
            Err(SyncIpcError::new(SyncIpcErrorCode::UnsupportedVersion))
        }
        CommandHistoryLoadState::PayloadTooLarge => {
            Err(SyncIpcError::new(SyncIpcErrorCode::PayloadTooLarge))
        }
        CommandHistoryLoadState::ReparsePoint => {
            Err(SyncIpcError::new(SyncIpcErrorCode::ReparsePoint))
        }
        CommandHistoryLoadState::Io => Err(SyncIpcError::new(SyncIpcErrorCode::Io)),
    }
}

fn build_local_summaries(
    state: &AppState,
    scopes: &[SnapshotScope],
    vault_store: Option<&tk_core::credentials::CredentialStore>,
) -> Result<Vec<SnapshotLocalSummary>, SyncIpcError> {
    let mut out = Vec::new();
    if scopes.contains(&SnapshotScope::Config) {
        for bm in state.bookmarks.list() {
            let payload = serde_json::to_vec(&bm).map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
            out.push(SnapshotLocalSummary {
                id: format!("bookmark:{}", bm.id),
                kind: RecordKind::Bookmark,
                content_hash_hex: sha256_hex(&payload),
                is_host_owned: false,
                has_totp: false,
            });
        }
        for grp in state.groups.list() {
            let payload = serde_json::to_vec(&grp).map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
            out.push(SnapshotLocalSummary {
                id: format!("group:{}", grp.id),
                kind: RecordKind::Group,
                content_hash_hex: sha256_hex(&payload),
                is_host_owned: false,
                has_totp: false,
            });
        }
        let s_res = settings::load(&state.data_dir.join(SETTINGS_FILE_NAME));
        ensure_settings_load_ok(s_res.state)?;
        for key in SYNCABLE_SETTING_KEYS {
            let val = setting_value_json(&s_res.file, key);
            let raw = serde_json::to_vec(&val).unwrap_or_default();
            out.push(SnapshotLocalSummary {
                id: format!("setting:{key}"),
                kind: RecordKind::Setting,
                content_hash_hex: sha256_hex(&raw),
                is_host_owned: false,
                has_totp: false,
            });
        }
    }
    if scopes.contains(&SnapshotScope::Credentials) {
        let store = vault_store.ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::VaultLocked))?;
        for cred in store.all() {
            let payload = credential_to_payload(&cred, store)?;
            let raw = Zeroizing::new(
                serde_json::to_vec(&payload).map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
            );
            out.push(SnapshotLocalSummary {
                id: format!("credential:{}", cred.id),
                kind: RecordKind::Credential,
                content_hash_hex: sha256_hex(&raw),
                is_host_owned: payload.is_host_owned,
                has_totp: payload.totp.is_some(),
            });
        }
    }
    if scopes.contains(&SnapshotScope::History) {
        let th_res = transfer_history::load(&state.data_dir.join(TRANSFER_HISTORY_FILE_NAME));
        ensure_transfer_history_load_ok(th_res.state)?;
        for rec in th_res.file.records {
            let raw = serde_json::to_vec(&rec).unwrap_or_default();
            out.push(SnapshotLocalSummary {
                id: format!("transfer:{}", rec.history_key),
                kind: RecordKind::TransferEvent,
                content_hash_hex: sha256_hex(&raw),
                is_host_owned: false,
                has_totp: false,
            });
        }
        let ch_res = command_history::load(&state.data_dir.join(COMMAND_HISTORY_FILE_NAME));
        ensure_command_history_load_ok(ch_res.state)?;
        for entry in ch_res.file.entries {
            let raw = Zeroizing::new(serde_json::to_vec(&entry).unwrap_or_default());
            out.push(SnapshotLocalSummary {
                id: format!("command:{}", entry.id),
                kind: RecordKind::CommandEvent,
                content_hash_hex: sha256_hex(&raw),
                is_host_owned: false,
                has_totp: false,
            });
        }
    }
    Ok(out)
}

fn read_existing_file_snapshot(path: &Path) -> Result<(bool, Zeroizing<Vec<u8>>), SyncIpcError> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        match fs_guard::ensure_no_reparse_ancestors(parent) {
            Ok(()) | Err(tk_core::fs_guard::FsGuardError::NotFound) => {}
            Err(tk_core::fs_guard::FsGuardError::ReparsePoint) => {
                return Err(SyncIpcError::new(SyncIpcErrorCode::ReparsePoint));
            }
            Err(_) => return Err(SyncIpcError::new(SyncIpcErrorCode::Io)),
        }
    }
    match fs_guard::ensure_not_reparse_file_meta(path) {
        Ok(Some(_)) => {
            let bytes = std::fs::read(path).map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
            Ok((true, Zeroizing::new(bytes)))
        }
        Ok(None) => Ok((false, Zeroizing::new(Vec::new()))),
        Err(tk_core::fs_guard::FsGuardError::ReparsePoint) => {
            Err(SyncIpcError::new(SyncIpcErrorCode::ReparsePoint))
        }
        Err(_) => Err(SyncIpcError::new(SyncIpcErrorCode::Io)),
    }
}

struct VaultMemCommit {
    store: Arc<tk_core::credentials::CredentialStore>,
    prev_creds: Vec<Credential>,
    prev_bindings: std::collections::HashMap<Uuid, tk_core::credentials::HostBinding>,
    prev_owned: BTreeSet<Uuid>,
    next_creds: Vec<Credential>,
    next_bindings: std::collections::HashMap<Uuid, tk_core::credentials::HostBinding>,
    next_owned: BTreeSet<Uuid>,
}

struct PlannedFileWrite {
    file_name: &'static str,
    path: PathBuf,
    existed: bool,
    old_bytes: Zeroizing<Vec<u8>>,
    new_bytes: Zeroizing<Vec<u8>>,
    backup_path: Option<PathBuf>,
    is_vault: bool,
}

// —— 核心内部实现（供 IPC 命令与单测直接复用，确保双 ensure_unlocked 行为一致） ——

pub(crate) async fn sync_status_impl(state: &AppState) -> Result<SyncStatusDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let path = sync_index_path(&state.data_dir);
    let loaded = tokio::task::spawn_blocking(move || LocalSyncIndex::load(&path))
        .await
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(status_from_load_result(&loaded))
}

pub(crate) async fn sync_create_space_impl(
    state: &AppState,
    passphrase: String,
    passphrase_confirm: String,
    device_display_name: Option<String>,
) -> Result<SyncCreateSpaceResultDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _kdf_guard = try_acquire_sync_kdf(&state.sync_kdf_in_flight)?;
    let pass_z = Zeroizing::new(passphrase);
    let confirm_z = Zeroizing::new(passphrase_confirm);
    if *pass_z != *confirm_z {
        return Err(SyncIpcError::new(SyncIpcErrorCode::PassphraseMismatch));
    }
    drop(confirm_z);
    validate_passphrase_len(&pass_z)?;
    let display_name = sanitize_device_display_name(device_display_name);

    // 锁外先探测，避免已存在/损坏时白跑 Argon2id。
    let pre_path = sync_index_path(&state.data_dir);
    ensure_index_missing_for_init(&pre_path)?;

    let (index, recovery_code) = tokio::task::spawn_blocking(move || -> Result<(LocalSyncIndex, Zeroizing<String>), SyncIpcError> {
        let space_id = random_space_id()?;
        let device_id = random_space_id()?;
        let salt = random_bytes::<SALT_LEN>()?;
        let root_key = Zeroizing::new(random_bytes::<KEY_LEN>()?);
        let kdf_params = KdfParams::default_production();

        let pass_derived = derive_key_argon2id(&pass_z, &salt, &kdf_params)?;
        let pw_kek = derive_passphrase_wrap_key(&pass_derived, &salt, space_id, 1)?;
        let pw_wrapped =
            wrap_root_key_verified(&pw_kek, &root_key, space_id, WrapPurpose::Passphrase, 1)?;

        let (rec_raw, rec_formatted) = generate_recovery_code()?;
        let rec_kek = derive_recovery_wrap_key(&rec_raw, &salt, space_id, 1)?;
        let rec_wrapped =
            wrap_root_key_verified(&rec_kek, &root_key, space_id, WrapPurpose::Recovery, 1)?;

        let kp = DeviceKeypair::generate()?;
        let protector = platform_protector();
        let sealed_root = protector.seal(&*root_key)?;
        let sealed_priv = protector.seal(kp.pkcs8_bytes())?;
        let now = now_unix_ms_i64();

        let manifest = SpaceManifest {
            space_id,
            protocol_version: SPACE_PROTOCOL_VERSION,
            key_epoch: 1,
            kdf_params,
            salt,
            passphrase_wrapped_root_key: pw_wrapped.to_vec(),
            recovery_wrapped_root_key: rec_wrapped.to_vec(),
            created_at_unix_ms: now,
            credential_sync_enabled: true,
            device_registry: vec![DeviceEntry {
                device_id,
                ed25519_pubkey_b64: encode_base64_standard(&kp.public_key()),
                display_name: display_name.clone(),
                added_at_unix_ms: now,
            }],
            revoked_devices: Vec::new(),
            transfer_history_cleared_at_unix_ms: None,
            command_history_cleared_at_unix_ms: None,
        };

        let index = LocalSyncIndex {
            schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
            space_id,
            device_id,
            device_display_name: display_name,
            device_pubkey_b64: encode_base64_standard(&kp.public_key()),
            sealed_device_privkey_b64: encode_base64_standard(&sealed_priv),
            sealed_root_key_b64: encode_base64_standard(&sealed_root),
            key_epoch: 1,
            previous_sealed_root_keys: BTreeMap::new(),
            lamport_clock: 0,
            manifest,
            records: BTreeMap::new(),
            conflicts: Vec::new(),
            replica_cursors: BTreeMap::new(),
            dirty_queue: BTreeSet::new(),
            last_sync_error: None,
        };
        Ok((index, rec_formatted))
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;

    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let status = status_from_index(&index);
    let save_path = sync_index_path(&state.data_dir);
    tokio::task::spawn_blocking(move || -> Result<(), SyncIpcError> {
        // 持锁后二次检查，绝不覆写既有索引！
        ensure_index_missing_for_init(&save_path)?;
        index.save_atomic(&save_path)?;
        Ok(())
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    Ok(SyncCreateSpaceResultDto {
        status,
        recovery_code: (*recovery_code).clone(),
    })
}

pub(crate) async fn sync_join_space_impl(
    state: &AppState,
    manifest_path: Option<String>,
    manifest_b64: Option<String>,
    auth_mode: SyncAuthMode,
    secret: String,
    device_display_name: Option<String>,
) -> Result<SyncStatusDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _kdf_guard = try_acquire_sync_kdf(&state.sync_kdf_in_flight)?;
    let has_path = manifest_path.as_deref().is_some_and(|s| !s.trim().is_empty());
    let has_b64 = manifest_b64.as_deref().is_some_and(|s| !s.trim().is_empty());
    if has_path == has_b64 {
        return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
    }

    // 闭环 F2：验证口令/恢复码**之前**先硬拒已存在 / 损坏 / 未来版本！
    let pre_path = sync_index_path(&state.data_dir);
    ensure_index_missing_for_init(&pre_path)?;

    let secret_z = Zeroizing::new(secret);
    let display_name = sanitize_device_display_name(device_display_name);

    let index = tokio::task::spawn_blocking(move || -> Result<LocalSyncIndex, SyncIpcError> {
        let env_bytes = if let Some(p) = manifest_path.filter(|s| !s.trim().is_empty()) {
            read_import_file_bounded_with_ext(&p, TKMAN_DEFAULT_EXT, MAX_MAN_ENVELOPE_BYTES)
                .map_err(map_ie_error)?
        } else {
            let b64 = manifest_b64.unwrap_or_default();
            decode_manifest_envelope_base64(&b64)?
        };

        let (header, _aad, _ct) = decode_manifest_header(&env_bytes)?;
        let salt_vec = decode_base64_standard(&header.salt_b64)
            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
        let salt: [u8; SALT_LEN] = salt_vec
            .try_into()
            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
        let pw_wrapped = decode_base64_standard(&header.passphrase_wrapped_root_key_b64)
            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
        let rec_wrapped = decode_base64_standard(&header.recovery_wrapped_root_key_b64)
            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;

        let root_key = unwrap_manifest_root_key(
            ManifestWrapParams {
                space_id: header.space_id,
                key_epoch: header.key_epoch,
                salt: &salt,
                kdf_params: &header.kdf_params,
                pw_wrapped: &pw_wrapped,
                rec_wrapped: &rec_wrapped,
            },
            auth_mode,
            &secret_z,
        )?;
        let mut manifest = decode_manifest_envelope(&env_bytes, &root_key)?;

        let device_id = random_space_id()?;
        let kp = DeviceKeypair::generate()?;
        let protector = platform_protector();
        let sealed_root = protector.seal(&*root_key)?;
        let sealed_priv = protector.seal(kp.pkcs8_bytes())?;
        let now = now_unix_ms_i64();

        manifest.device_registry.push(DeviceEntry {
            device_id,
            ed25519_pubkey_b64: encode_base64_standard(&kp.public_key()),
            display_name: display_name.clone(),
            added_at_unix_ms: now,
        });

        Ok(LocalSyncIndex {
            schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
            space_id: manifest.space_id,
            device_id,
            device_display_name: display_name,
            device_pubkey_b64: encode_base64_standard(&kp.public_key()),
            sealed_device_privkey_b64: encode_base64_standard(&sealed_priv),
            sealed_root_key_b64: encode_base64_standard(&sealed_root),
            key_epoch: manifest.key_epoch,
            previous_sealed_root_keys: BTreeMap::new(),
            lamport_clock: 0,
            manifest,
            records: BTreeMap::new(),
            conflicts: Vec::new(),
            replica_cursors: BTreeMap::new(),
            dirty_queue: BTreeSet::new(),
            last_sync_error: None,
        })
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;

    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let status = status_from_index(&index);
    let save_path = sync_index_path(&state.data_dir);
    tokio::task::spawn_blocking(move || -> Result<(), SyncIpcError> {
        // 闭环 F2：持 sync_lock 后再次硬拒已存在 / 损坏 / 未来版本，绝不静默覆写 DPAPI 密钥！
        ensure_index_missing_for_init(&save_path)?;
        index.save_atomic(&save_path)?;
        Ok(())
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(status)
}

pub(crate) async fn sync_set_credential_sync_impl(
    state: &AppState,
    enabled: bool,
) -> Result<SyncStatusDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let path = sync_index_path(&state.data_dir);
    let status = tokio::task::spawn_blocking(move || -> Result<SyncStatusDto, SyncIpcError> {
        let mut idx = load_index_required(&path)?;
        idx.manifest.credential_sync_enabled = enabled;
        idx.save_atomic(&path)?;
        Ok(status_from_index(&idx))
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(status)
}

pub(crate) async fn sync_rotate_passphrase_or_key_impl(
    state: &AppState,
    request: SyncRotateRequestDto,
) -> Result<SyncRotateResultDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _kdf_guard = try_acquire_sync_kdf(&state.sync_kdf_in_flight)?;
    {
        let mut throttle = state
            .sync_rotate_throttle
            .lock()
            .expect("sync rotate throttle poisoned");
        throttle.check(Instant::now())?;
    }

    let (is_key_rotate, auth_mode, current_secret, new_pass, new_confirm) = match request {
        SyncRotateRequestDto::ChangePassphrase {
            auth_mode,
            current_secret,
            new_passphrase,
            new_passphrase_confirm,
        } => (false, auth_mode, current_secret, new_passphrase, new_passphrase_confirm),
        SyncRotateRequestDto::RotateRootKey {
            auth_mode,
            current_secret,
            new_passphrase,
            new_passphrase_confirm,
        } => (true, auth_mode, current_secret, new_passphrase, new_passphrase_confirm),
    };

    let current_z = Zeroizing::new(current_secret);
    let new_z = Zeroizing::new(new_pass);
    let new_confirm_z = Zeroizing::new(new_confirm);
    if *new_z != *new_confirm_z {
        return Err(SyncIpcError::new(SyncIpcErrorCode::PassphraseMismatch));
    }
    drop(new_confirm_z);
    validate_passphrase_len(&new_z)?;

    // [C-4] 持 sync_lock 读取最新 pre_idx 与原始字节快照，防止锁外读过期索引覆写或复活已退出空间。
    let (pre_bytes, pre_idx) = {
        let _sync_guard = state.sync_lock.lock().await;
        state
            .ensure_unlocked()
            .map_err(|_| SyncIpcError::app_locked())?;
        let pre_path = sync_index_path(&state.data_dir);
        tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, LocalSyncIndex), SyncIpcError> {
            let (existed, bytes) = read_existing_file_snapshot(&pre_path)?;
            if !existed {
                return Err(SyncIpcError::new(SyncIpcErrorCode::NotInitialized));
            }
            let idx = load_index_required(&pre_path)?;
            Ok(((*bytes).clone(), idx))
        })
        .await
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??
    };
    if is_key_rotate && pre_idx.manifest.credential_sync_enabled {
        // 轮换根密钥且启用凭证同步时必须已解锁凭证库。
        let _ = current_vault_store_clone(state)?;
    }

    let compute_res = tokio::task::spawn_blocking(
        move || -> Result<(LocalSyncIndex, Option<Zeroizing<String>>), SyncIpcError> {
            let root_key = unwrap_manifest_root_key(
                ManifestWrapParams {
                    space_id: pre_idx.space_id,
                    key_epoch: pre_idx.key_epoch,
                    salt: &pre_idx.manifest.salt,
                    kdf_params: &pre_idx.manifest.kdf_params,
                    pw_wrapped: &pre_idx.manifest.passphrase_wrapped_root_key,
                    rec_wrapped: &pre_idx.manifest.recovery_wrapped_root_key,
                },
                auth_mode,
                &current_z,
            )?;

            let mut next = pre_idx.clone();
            if !is_key_rotate {
                // 闭环 F1：change_passphrase 仅重包 passphrase_wrapped_root_key，
                // 经 wrap_root_key_verified 内存回解验真，绝不动 recovery_wrapped_root_key 与 sealed_root_key_b64！
                let pass_derived = derive_key_argon2id(
                    &new_z,
                    &next.manifest.salt,
                    &next.manifest.kdf_params,
                )?;
                let new_kek = derive_passphrase_wrap_key(
                    &pass_derived,
                    &next.manifest.salt,
                    next.space_id,
                    next.key_epoch,
                )?;
                let new_pw_wrapped = wrap_root_key_verified(
                    &new_kek,
                    &root_key,
                    next.space_id,
                    WrapPurpose::Passphrase,
                    next.key_epoch,
                )?;
                next.manifest.passphrase_wrapped_root_key = new_pw_wrapped.to_vec();
                Ok((next, None))
            } else {
                // 闭环 F1：rotate_root_key 保留旧纪元 DPAPI 根密钥至 previous_sealed_root_keys，
                // 生成新根密钥与新恢复码，双双经 wrap_root_key_verified 回解验真！
                let old_epoch = next.key_epoch;
                let new_epoch = old_epoch
                    .checked_add(1)
                    .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                let new_salt = random_bytes::<SALT_LEN>()?;
                let new_root = Zeroizing::new(random_bytes::<KEY_LEN>()?);
                let new_pass_derived =
                    derive_key_argon2id(&new_z, &new_salt, &next.manifest.kdf_params)?;
                let new_pw_kek = derive_passphrase_wrap_key(
                    &new_pass_derived,
                    &new_salt,
                    next.space_id,
                    new_epoch,
                )?;
                let new_pw_wrapped = wrap_root_key_verified(
                    &new_pw_kek,
                    &new_root,
                    next.space_id,
                    WrapPurpose::Passphrase,
                    new_epoch,
                )?;
                let (new_rec_raw, new_rec_formatted) = generate_recovery_code()?;
                let new_rec_kek =
                    derive_recovery_wrap_key(&new_rec_raw, &new_salt, next.space_id, new_epoch)?;
                let new_rec_wrapped = wrap_root_key_verified(
                    &new_rec_kek,
                    &new_root,
                    next.space_id,
                    WrapPurpose::Recovery,
                    new_epoch,
                )?;

                let protector = platform_protector();
                let new_sealed_root = protector.seal(&*new_root)?;

                next.previous_sealed_root_keys
                    .insert(old_epoch, next.sealed_root_key_b64.clone());
                next.sealed_root_key_b64 = encode_base64_standard(&new_sealed_root);
                next.key_epoch = new_epoch;
                next.manifest.key_epoch = new_epoch;
                next.manifest.salt = new_salt;
                next.manifest.passphrase_wrapped_root_key = new_pw_wrapped.to_vec();
                next.manifest.recovery_wrapped_root_key = new_rec_wrapped.to_vec();
                Ok((next, Some(new_rec_formatted)))
            }
        },
    )
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;

    let (next_index, new_recovery_code) = match compute_res {
        Ok(ok) => {
            state
                .sync_rotate_throttle
                .lock()
                .expect("sync rotate throttle poisoned")
                .reset();
            ok
        }
        Err(err) => {
            if matches!(
                err.code,
                SyncIpcErrorCode::BadCredentials | SyncIpcErrorCode::InvalidRecoveryCode
            ) {
                state
                    .sync_rotate_throttle
                    .lock()
                    .expect("sync rotate throttle poisoned")
                    .record_failure(Instant::now());
            }
            return Err(err);
        }
    };

    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let status = status_from_index(&next_index);
    let save_path = sync_index_path(&state.data_dir);
    tokio::task::spawn_blocking(move || -> Result<(), SyncIpcError> {
        // [C-4] 重新持 sync_lock 后校验盘上原始字节与 pre_bytes 完全一致（未退出、未轮换、未并发修改）。
        let (existed, current_bytes) = read_existing_file_snapshot(&save_path)?;
        if !existed {
            return Err(SyncIpcError::new(SyncIpcErrorCode::NotInitialized));
        }
        if *current_bytes != pre_bytes {
            return Err(SyncIpcError::new(SyncIpcErrorCode::Conflict));
        }
        if is_key_rotate {
            // 先生成 `.bak-rotate-*` 备份（失败中止且不改原索引）。
            let _ = LocalSyncIndex::rotate_backup(&save_path)?;
        }
        next_index.save_atomic(&save_path)?;
        Ok(())
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    Ok(SyncRotateResultDto {
        status,
        new_recovery_code: new_recovery_code.map(|z| (*z).clone()),
    })
}

pub(crate) async fn sync_leave_local_space_impl(
    state: &AppState,
    confirmation: String,
) -> Result<SyncBackupActionResultDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    if !is_leave_confirm_valid(&confirmation) {
        return Err(SyncIpcError::new(SyncIpcErrorCode::ConfirmationMismatch));
    }
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let path = sync_index_path(&state.data_dir);
    let backup_path = tokio::task::spawn_blocking(move || -> Result<PathBuf, SyncIpcError> {
        let _ = load_index_required(&path)?;
        let bak = LocalSyncIndex::leave_with_backup(&path)?;
        Ok(bak)
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;
    state.clear_pending_snapshot_preview();
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let backup_file = backup_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(SyncBackupActionResultDto { backup_file })
}

pub(crate) async fn sync_reset_corrupt_index_impl(
    state: &AppState,
    confirmation: String,
) -> Result<SyncBackupActionResultDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    if !is_reset_confirm_valid(&confirmation) {
        return Err(SyncIpcError::new(SyncIpcErrorCode::ConfirmationMismatch));
    }
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let path = sync_index_path(&state.data_dir);
    let backup_path = tokio::task::spawn_blocking(move || -> Result<PathBuf, SyncIpcError> {
        let bak = LocalSyncIndex::reset_corrupt_with_backup(&path)?;
        Ok(bak)
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;
    state.clear_pending_snapshot_preview();
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let backup_file = backup_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(SyncBackupActionResultDto { backup_file })
}

pub(crate) async fn sync_export_manifest_impl(
    state: &AppState,
    path: String,
    overwrite: bool,
) -> Result<SyncExportResultDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let data_dir = state.data_dir.clone();
    let target = validate_export_path_with_ext(&path, &data_dir, overwrite, TKMAN_DEFAULT_EXT)
        .map_err(map_ie_error)?;
    let idx_path = sync_index_path(&data_dir);
    let bytes_written = tokio::task::spawn_blocking(move || -> Result<usize, SyncIpcError> {
        let idx = load_index_required(&idx_path)?;
        let root_key = unseal_root_key_for_epoch(&idx, idx.key_epoch)?;
        let envelope = encode_manifest_envelope(&idx.manifest, &root_key)?;
        write_bytes_atomic(&target, &envelope).map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
        Ok(envelope.len())
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(SyncExportResultDto { bytes_written })
}

pub(crate) async fn sync_snapshot_export_impl(
    state: &AppState,
    request: SnapshotExportRequestDto,
) -> Result<SyncExportResultDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _kdf_guard = try_acquire_sync_kdf(&state.sync_kdf_in_flight)?;
    if request.scopes.is_empty() {
        return Err(SyncIpcError::new(SyncIpcErrorCode::ScopeViolation));
    }
    let pass_z = Zeroizing::new(request.passphrase);
    let confirm_z = Zeroizing::new(request.passphrase_confirm);
    if *pass_z != *confirm_z {
        return Err(SyncIpcError::new(SyncIpcErrorCode::PassphraseMismatch));
    }
    drop(confirm_z);
    validate_passphrase_len(&pass_z)?;

    let include_creds = request.scopes.contains(&SnapshotScope::Credentials);
    if include_creds && !request.confirm_include_credentials {
        return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
    }

    let target = validate_export_path_with_ext(
        &request.path,
        &state.data_dir,
        request.overwrite,
        TKSNAP_DEFAULT_EXT,
    )
    .map_err(map_ie_error)?;

    // 按 §3.3 严格全序获取锁并采集记录（业务锁内不跑 Argon2id）。
    let (records, transfer_cleared_at, command_cleared_at) = {
        let _sync_guard = state.sync_lock.lock().await;
        let _settings_guard = state.settings_lock.lock().await;
        let _th_guard = state.transfer_history_lock.lock().await;
        let _ch_guard = state.command_history_lock.lock().await;
        state
            .ensure_unlocked()
            .map_err(|_| SyncIpcError::app_locked())?;

        let mut recs = Vec::new();
        let mut transfer_cleared = None;
        let mut command_cleared = None;

        if request.scopes.contains(&SnapshotScope::Config) {
            for bm in state.bookmarks.list() {
                let payload = serde_json::to_value(&bm)
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                let raw = serde_json::to_vec(&bm)
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                recs.push(SnapshotRecord {
                    id: format!("bookmark:{}", bm.id),
                    kind: RecordKind::Bookmark,
                    deleted: false,
                    content_hash_hex: sha256_hex(&raw),
                    payload,
                    is_host_owned: false,
                    has_totp: false,
                    remote_target_hint: None,
                    invalid_reason: None,
                });
            }
            for grp in state.groups.list() {
                let payload = serde_json::to_value(&grp)
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                let raw = serde_json::to_vec(&grp)
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                recs.push(SnapshotRecord {
                    id: format!("group:{}", grp.id),
                    kind: RecordKind::Group,
                    deleted: false,
                    content_hash_hex: sha256_hex(&raw),
                    payload,
                    is_host_owned: false,
                    has_totp: false,
                    remote_target_hint: None,
                    invalid_reason: None,
                });
            }
            let s_res = settings::load(&state.data_dir.join(SETTINGS_FILE_NAME));
            ensure_settings_load_ok(s_res.state)?;
            for key in SYNCABLE_SETTING_KEYS {
                let val = setting_value_json(&s_res.file, key);
                let raw = serde_json::to_vec(&val).unwrap_or_default();
                recs.push(SnapshotRecord {
                    id: format!("setting:{key}"),
                    kind: RecordKind::Setting,
                    deleted: false,
                    content_hash_hex: sha256_hex(&raw),
                    payload: val,
                    is_host_owned: false,
                    has_totp: false,
                    remote_target_hint: None,
                    invalid_reason: None,
                });
            }
        }

        if include_creds {
            let _ref_gate = state
                .credential_reference_gate
                .read()
                .expect("credential reference gate poisoned");
            let (store, _tok) = current_vault_store_clone(state)?;
            for cred in store.all() {
                let cp = credential_to_payload(&cred, &store)?;
                let raw = Zeroizing::new(
                    serde_json::to_vec(&cp)
                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
                );
                let payload = serde_json::to_value(&cp)
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                let hint = cp
                    .remote_target_hint
                    .as_ref()
                    .map(|t| format!("{}@{}:{}", t.username, t.host, t.port));
                recs.push(SnapshotRecord {
                    id: format!("credential:{}", cred.id),
                    kind: RecordKind::Credential,
                    deleted: false,
                    content_hash_hex: sha256_hex(&raw),
                    payload,
                    is_host_owned: cp.is_host_owned,
                    has_totp: cp.totp.is_some(),
                    remote_target_hint: hint,
                    invalid_reason: None,
                });
            }
        }

        if request.scopes.contains(&SnapshotScope::History) {
            let th_res = transfer_history::load(&state.data_dir.join(TRANSFER_HISTORY_FILE_NAME));
            ensure_transfer_history_load_ok(th_res.state)?;
            transfer_cleared = th_res.file.cleared_at_unix_ms;
            for rec in th_res.file.records {
                let raw = serde_json::to_vec(&rec).unwrap_or_default();
                let payload = serde_json::to_value(&rec)
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                recs.push(SnapshotRecord {
                    id: format!("transfer:{}", rec.history_key),
                    kind: RecordKind::TransferEvent,
                    deleted: false,
                    content_hash_hex: sha256_hex(&raw),
                    payload,
                    is_host_owned: false,
                    has_totp: false,
                    remote_target_hint: None,
                    invalid_reason: None,
                });
            }
            if request.include_command_history {
                let ch_res = command_history::load(&state.data_dir.join(COMMAND_HISTORY_FILE_NAME));
                ensure_command_history_load_ok(ch_res.state)?;
                if matches!(ch_res.state, CommandHistoryLoadState::Ok)
                    && ch_res.file.config.enabled
                    && ch_res.file.config.sync_enabled
                {
                    command_cleared = ch_res.file.cleared_at_unix_ms;
                    for entry in ch_res.file.entries {
                        if is_sensitive_command(&entry.command) {
                            continue;
                        }
                        let raw = Zeroizing::new(serde_json::to_vec(&entry).unwrap_or_default());
                        let payload = serde_json::to_value(&entry)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                        recs.push(SnapshotRecord {
                            id: format!("command:{}", entry.id),
                            kind: RecordKind::CommandEvent,
                            deleted: false,
                            content_hash_hex: sha256_hex(&raw),
                            payload,
                            is_host_owned: false,
                            has_totp: false,
                            remote_target_hint: None,
                            invalid_reason: None,
                        });
                    }
                }
            }
        }

        (recs, transfer_cleared, command_cleared)
    };

    let scopes = request.scopes;
    let blob = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, SyncIpcError> {
        let bytes = export_snapshot(
            &pass_z,
            &scopes,
            records,
            transfer_cleared_at,
            command_cleared_at,
            now_unix_ms_i64(),
        )?;
        Ok(bytes)
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;

    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let bytes_written = blob.len();
    tokio::task::spawn_blocking(move || -> Result<(), SyncIpcError> {
        write_bytes_atomic(&target, &blob).map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(SyncExportResultDto { bytes_written })
}

pub(crate) async fn sync_snapshot_preview_impl(
    state: &AppState,
    path: String,
    passphrase: String,
) -> Result<SnapshotPreview, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _kdf_guard = try_acquire_sync_kdf(&state.sync_kdf_in_flight)?;
    validate_passphrase_len(&passphrase)?;
    let pass_z = Zeroizing::new(passphrase);
    let captured_vault_token = current_vault_session_token(state);

    let (header, envelope) = tokio::task::spawn_blocking(
        move || -> Result<(tk_core::sync::snapshot::SnapshotPublicHeader, SnapshotPlainEnvelope), SyncIpcError> {
            let bytes = read_import_file_bounded_with_ext(
                &path,
                TKSNAP_DEFAULT_EXT,
                MAX_SNAPSHOT_FILE_BYTES,
            )
            .map_err(map_ie_error)?;
            let pair = decrypt_and_verify_snapshot(&bytes, &pass_z)?;
            Ok(pair)
        },
    )
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;

    // 闭环 F5 + [I-2]：按 §3.3 锁序持锁采集本地摘要并 fail-closed 拦截损坏/不支持版本。
    let requires_vault = header.scopes.contains(&SnapshotScope::Credentials);
    let (preview, final_token) = {
        let _sync_guard = state.sync_lock.lock().await;
        let _settings_guard = state.settings_lock.lock().await;
        let _th_guard = state.transfer_history_lock.lock().await;
        let _ch_guard = state.command_history_lock.lock().await;
        state
            .ensure_unlocked()
            .map_err(|_| SyncIpcError::app_locked())?;

        let _ref_gate = if requires_vault {
            Some(
                state
                    .credential_reference_gate
                    .read()
                    .expect("credential reference gate poisoned"),
            )
        } else {
            None
        };

        let vault_store_opt = if requires_vault {
            let (store, tok) = current_vault_store_clone(state)?;
            if Some(tok) != captured_vault_token {
                return Err(SyncIpcError::new(SyncIpcErrorCode::PreviewStale));
            }
            Some((store, tok))
        } else {
            None
        };

        let local_summaries = build_local_summaries(
            state,
            &header.scopes,
            vault_store_opt.as_ref().map(|(s, _)| s.as_ref()),
        )?;
        let preview = build_snapshot_preview(
            &local_summaries,
            &envelope,
            &header.scopes,
            header.created_at_unix_ms,
        )?;

        state
            .ensure_unlocked()
            .map_err(|_| SyncIpcError::app_locked())?;
        let tok = if requires_vault {
            let cur = current_vault_session_token(state);
            if cur != vault_store_opt.as_ref().map(|(_, t)| *t) {
                return Err(SyncIpcError::new(SyncIpcErrorCode::PreviewStale));
            }
            cur
        } else {
            captured_vault_token
        };
        (preview, tok)
    };

    // 写入独立叶子短锁（内部绝不嵌套获取任何其他锁）。
    let pending = PendingSnapshotPreview {
        preview: preview.clone(),
        envelope,
        created_at: Instant::now(),
        vault_session_token: final_token,
        requires_vault,
    };
    {
        let mut slot = state
            .pending_snapshot_preview
            .lock()
            .expect("pending snapshot preview poisoned");
        *slot = Some(pending);
    }

    Ok(preview)
}

pub(crate) async fn sync_snapshot_apply_impl(
    state: &AppState,
    preview_token: String,
    decisions: Vec<SnapshotDecision>,
) -> Result<SnapshotApplyResultDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    // [C-1] 先独立读取并释放 vault 锁取得世代号，绝不在 pending_snapshot_preview 锁内嵌套任何其他锁。
    let cur_vault_token = current_vault_session_token(state);

    let (pending, decision_map) = {
        let mut slot = state
            .pending_snapshot_preview
            .lock()
            .expect("pending snapshot preview poisoned");
        let Some(p) = slot.as_ref() else {
            return Err(SyncIpcError::new(SyncIpcErrorCode::PreviewStale));
        };
        if p.is_expired(Instant::now()) || p.preview.preview_token != preview_token {
            *slot = None;
            return Err(SyncIpcError::new(SyncIpcErrorCode::PreviewStale));
        }
        if p.requires_vault && cur_vault_token != p.vault_session_token {
            *slot = None;
            return Err(SyncIpcError::new(SyncIpcErrorCode::PreviewStale));
        }
        // 先校验裁决集合（缺裁决/重复/host-owned 选 keep_both 均不消耗预览槽，方便用户在 UI 修正）。
        let dmap = validate_snapshot_decisions(&p.preview, &decisions)?;
        let taken = slot.take().expect("verified preview slot");
        (taken, dmap)
    };

    // 2. 按 §3.3 严格全序获取异步锁，并将 Phase A→B→C→D + 索引更新全部放入同一次 spawn_blocking，
    //    全程持续持有 credential_reference_gate.write()，彻底消除丢锁 TOCTOU [C-2]。
    let _sync_guard = state.sync_lock.lock().await;
    let _settings_guard = state.settings_lock.lock().await;
    let _th_guard = state.transfer_history_lock.lock().await;
    let _ch_guard = state.command_history_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let data_dir = state.data_dir.clone();
    let bookmarks = Arc::clone(&state.bookmarks);
    let ref_gate = Arc::clone(&state.credential_reference_gate);
    let vault_arc = Arc::clone(&state.vault);
    let vault_gen = Arc::clone(&state.vault_session_gen);
    let app_lock = Arc::clone(&state.app_lock);
    let preview_arc = Arc::clone(&state.pending_snapshot_preview);

    let (result, needs_clear_service) = tokio::task::spawn_blocking(move || {
        // 严格锁序：credential_reference_gate.write() 贯穿整个 Phase A→B→C→D！
        let _gate = ref_gate.write().expect("credential reference gate poisoned");

        let scopes = &pending.preview.scopes;
        let touches_config = scopes.contains(&SnapshotScope::Config);
        let touches_creds = scopes.contains(&SnapshotScope::Credentials);
        let touches_history = scopes.contains(&SnapshotScope::History);

        let current_vault_snapshot = || -> (Option<Arc<tk_core::credentials::CredentialStore>>, Option<u64>) {
            let slot = vault_arc.lock().expect("vault slot poisoned");
            match &*slot {
                VaultSlot::Unlocked { store, .. } => {
                    (Some(Arc::clone(store)), Some(vault_gen.load(Ordering::Acquire)))
                }
                VaultSlot::Missing | VaultSlot::Locked => (None, None),
            }
        };

        let (vault_store_opt, locked_vault_gen) = current_vault_snapshot();
        if pending.requires_vault && locked_vault_gen != pending.vault_session_token {
            return (Err(SyncIpcError::new(SyncIpcErrorCode::PreviewStale)), false);
        }

        let bm_path = data_dir.join(BOOKMARKS_FILE_NAME);
        let settings_path = data_dir.join(SETTINGS_FILE_NAME);
        let th_path = data_dir.join(TRANSFER_HISTORY_FILE_NAME);
        let ch_path = data_dir.join(COMMAND_HISTORY_FILE_NAME);
        let vault_path = data_dir.join(VAULT_FILE_NAME);

        // 预先收集本地现有 host-owned owner 绑定，供 [I-1] 引用一致性检查。
        let local_owner_ids: HashSet<Uuid> = vault_store_opt
            .as_ref()
            .map(|s| s.bindings_snapshot().values().map(|b| b.owner_bookmark_id).collect())
            .unwrap_or_default();

        // Phase A（Pre-flight）：全内存校验、记录 existed + 旧字节、构造新字节（0 写盘、0 备份）。
        let mut planned: Vec<PlannedFileWrite> = Vec::new();
        let mut added_count = 0usize;
        let mut updated_count = 0usize;
        let mut skipped_count = 0usize;
        let mut invalid_count = 0usize;
        let mut dirty_ids: Vec<String> = Vec::new();
        let mut deleted_bookmark_ids: Vec<Uuid> = Vec::new();
        let mut next_bm_mem: Option<(Vec<Bookmark>, Vec<Group>)> = None;
        let mut merged_bookmark_ids: HashSet<Uuid> = bookmarks.list().into_iter().map(|b| b.id).collect();
        let mut vault_mem_commit: Option<VaultMemCommit> = None;

        let inner = (|| -> Result<SnapshotApplyResultDto, SyncIpcError> {
            if touches_config {
                let (bm_existed, bm_old) = read_existing_file_snapshot(&bm_path)?;
                let (s_existed, s_old) = read_existing_file_snapshot(&settings_path)?;
                let s_loaded = settings::load(&settings_path);
                ensure_settings_load_ok(s_loaded.state)?;
                let mut next_settings = s_loaded.file;
                let mut settings_changed = false;

                let prepared = bookmarks
                    .prepare_snapshot_doc(|bms, grps| {
                        for rec in &pending.envelope.records {
                            if rec.invalid_reason.is_some() {
                                invalid_count += 1;
                                continue;
                            }
                            match rec.kind {
                                RecordKind::Bookmark => {
                                    if rec.deleted {
                                        if let Some(id_str) = rec.id.strip_prefix("bookmark:")
                                            && let Ok(id) = Uuid::parse_str(id_str)
                                        {
                                            deleted_bookmark_ids.push(id);
                                            bms.retain(|b| b.id != id);
                                            updated_count += 1;
                                            dirty_ids.push(rec.id.clone());
                                        }
                                    } else if let Ok(bm) =
                                        serde_json::from_value::<Bookmark>(rec.payload.clone())
                                    {
                                        if let Some(pos) = bms.iter().position(|b| b.id == bm.id) {
                                            bms[pos] = bm;
                                            updated_count += 1;
                                        } else {
                                            bms.push(bm);
                                            added_count += 1;
                                        }
                                        dirty_ids.push(rec.id.clone());
                                    } else {
                                        invalid_count += 1;
                                    }
                                }
                                RecordKind::Group => {
                                    if rec.deleted {
                                        if let Some(id_str) = rec.id.strip_prefix("group:")
                                            && let Ok(id) = Uuid::parse_str(id_str)
                                        {
                                            grps.retain(|g| g.id != id);
                                            updated_count += 1;
                                            dirty_ids.push(rec.id.clone());
                                        }
                                    } else if let Ok(grp) =
                                        serde_json::from_value::<Group>(rec.payload.clone())
                                    {
                                        if let Some(pos) = grps.iter().position(|g| g.id == grp.id) {
                                            grps[pos] = grp;
                                            updated_count += 1;
                                        } else {
                                            grps.push(grp);
                                            added_count += 1;
                                        }
                                        dirty_ids.push(rec.id.clone());
                                    } else {
                                        invalid_count += 1;
                                    }
                                }
                                RecordKind::Setting => {
                                    if let Some(key) = rec.id.strip_prefix("setting:")
                                        && apply_setting_value(&mut next_settings, key, &rec.payload)
                                    {
                                        settings_changed = true;
                                        updated_count += 1;
                                        dirty_ids.push(rec.id.clone());
                                    }
                                }
                                _ => {}
                            }
                        }
                    })
                    .map_err(|e| match e {
                        StoreError::ReadOnlyUnsupportedVersion | StoreError::UnsupportedVersion => {
                            SyncIpcError::new(SyncIpcErrorCode::UnsupportedVersion)
                        }
                        StoreError::ReparsePoint => SyncIpcError::new(SyncIpcErrorCode::ReparsePoint),
                        StoreError::Corrupt(_) => SyncIpcError::new(SyncIpcErrorCode::Corrupt),
                        StoreError::Io(_) => SyncIpcError::new(SyncIpcErrorCode::Io),
                    })?;

                merged_bookmark_ids = prepared.next_bookmarks.iter().map(|b| b.id).collect();
                next_bm_mem = Some((prepared.next_bookmarks, prepared.next_groups));
                planned.push(PlannedFileWrite {
                    file_name: BOOKMARKS_FILE_NAME,
                    path: bm_path.clone(),
                    existed: bm_existed,
                    old_bytes: bm_old,
                    new_bytes: Zeroizing::new(prepared.encoded_bytes),
                    backup_path: None,
                    is_vault: false,
                });
                if settings_changed || s_existed {
                    let s_bytes = serde_json::to_vec_pretty(&next_settings)
                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                    planned.push(PlannedFileWrite {
                        file_name: SETTINGS_FILE_NAME,
                        path: settings_path.clone(),
                        existed: s_existed,
                        old_bytes: s_old,
                        new_bytes: Zeroizing::new(s_bytes),
                        backup_path: None,
                        is_vault: false,
                    });
                }
            }

            if touches_history {
                let (th_existed, th_old) = read_existing_file_snapshot(&th_path)?;
                let th_loaded = transfer_history::load(&th_path);
                ensure_transfer_history_load_ok(th_loaded.state)?;
                let mut next_th = th_loaded.file;
                let cleared_at = next_th
                    .cleared_at_unix_ms
                    .into_iter()
                    .chain(pending.envelope.transfer_history_cleared_at_unix_ms)
                    .max();
                next_th.cleared_at_unix_ms = cleared_at;
                let tomb_keys: HashSet<String> =
                    next_th.tombstones.iter().map(|t| t.history_key.clone()).collect();
                let mut existing_keys: HashSet<String> =
                    next_th.records.iter().map(|r| r.history_key.clone()).collect();
                let mut th_changed = false;

                let (ch_existed, ch_old) = read_existing_file_snapshot(&ch_path)?;
                let ch_loaded = command_history::load(&ch_path);
                ensure_command_history_load_ok(ch_loaded.state)?;
                // [I-1] 仅当本地 command_history 明确启用且允许同步时才写入 CommandEvent。
                let ch_sync_allowed = matches!(ch_loaded.state, CommandHistoryLoadState::Ok)
                    && ch_loaded.file.config.enabled
                    && ch_loaded.file.config.sync_enabled;
                let mut next_ch = ch_loaded.file;
                let mut ch_changed = false;

                for rec in &pending.envelope.records {
                    if rec.invalid_reason.is_some() {
                        continue;
                    }
                    match rec.kind {
                        RecordKind::TransferEvent if !rec.deleted => {
                            if let Ok(tr) =
                                serde_json::from_value::<TransferHistoryRecord>(rec.payload.clone())
                            {
                                let accept = should_accept_transfer_event(
                                    &tr.history_key,
                                    tr.finished_at_unix_ms,
                                    cleared_at,
                                    &tomb_keys,
                                )
                                .unwrap_or(false);
                                if accept && existing_keys.insert(tr.history_key.clone()) {
                                    next_th.records.push(tr);
                                    th_changed = true;
                                    added_count += 1;
                                    dirty_ids.push(rec.id.clone());
                                } else {
                                    skipped_count += 1;
                                }
                            } else {
                                invalid_count += 1;
                            }
                        }
                        RecordKind::CommandEvent if !rec.deleted => {
                            if !ch_sync_allowed {
                                skipped_count += 1;
                                continue;
                            }
                            let cloned_payload = ZeroizingJson(rec.payload.clone());
                            if let Ok(entry) =
                                serde_json::from_value::<CommandHistoryEntry>(cloned_payload.0.clone())
                                && !is_sensitive_command(&entry.command)
                                && !next_ch.entries.iter().any(|e| e.id == entry.id)
                            {
                                next_ch.entries.push(entry);
                                ch_changed = true;
                                added_count += 1;
                                dirty_ids.push(rec.id.clone());
                            } else {
                                skipped_count += 1;
                            }
                        }
                        _ => {}
                    }
                }

                if th_changed || th_existed {
                    let th_bytes = serde_json::to_vec_pretty(&next_th)
                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                    planned.push(PlannedFileWrite {
                        file_name: TRANSFER_HISTORY_FILE_NAME,
                        path: th_path.clone(),
                        existed: th_existed,
                        old_bytes: th_old,
                        new_bytes: Zeroizing::new(th_bytes),
                        backup_path: None,
                        is_vault: false,
                    });
                }
                if ch_changed {
                    let ch_bytes = Zeroizing::new(
                        serde_json::to_vec_pretty(&next_ch)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
                    );
                    planned.push(PlannedFileWrite {
                        file_name: COMMAND_HISTORY_FILE_NAME,
                        path: ch_path.clone(),
                        existed: ch_existed,
                        old_bytes: ch_old,
                        new_bytes: ch_bytes,
                        backup_path: None,
                        is_vault: false,
                    });
                }
            }

            if touches_creds {
                let store = vault_store_opt
                    .clone()
                    .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::VaultLocked))?;
                let (v_existed, v_old) = read_existing_file_snapshot(&vault_path)?;
                let (prev_creds, prev_bindings, prev_owned) = store.document_snapshot();
                let temp_store = tk_core::credentials::CredentialStore::from_decrypted(
                    &vault_path,
                    "",
                    prev_creds.clone(),
                    prev_bindings.clone(),
                    prev_owned.clone(),
                    VAULT_SCHEMA_VERSION,
                    true,
                );
                let mut vault_changed = false;

                for rec in &pending.envelope.records {
                    if rec.kind != RecordKind::Credential || rec.deleted {
                        continue;
                    }
                    if rec.invalid_reason.is_some() {
                        invalid_count += 1;
                        continue;
                    }
                    // [I-2] 使用带 Drop 递归清零的 ZeroizingJson 包装临时克隆。
                    let cloned_payload = ZeroizingJson(rec.payload.clone());
                    let payload: CredentialPayload = match serde_json::from_value(cloned_payload.0.clone()) {
                        Ok(p) => p,
                        Err(_) => {
                            invalid_count += 1;
                            continue;
                        }
                    };
                    let existing_opt = prev_creds.iter().find(|c| c.id == payload.id);
                    let is_host_owned = payload.is_host_owned || temp_store.is_host_owned(payload.id);

                    // [I-1] 校验导入/替换的 host-owned 凭证 owner_bookmark_id 存在于合并后的书签集合。
                    let check_owner = |p: &CredentialPayload| -> Result<(), SyncIpcError> {
                        let owner = p
                            .owner_bookmark_id
                            .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
                        if !merged_bookmark_ids.contains(&owner) {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                        }
                        Ok(())
                    };

                    if existing_opt.is_some() {
                        let Some(&resolution) = decision_map.get(&rec.id) else {
                            skipped_count += 1;
                            continue;
                        };
                        validate_conflict_resolution(RecordKind::Credential, is_host_owned, resolution)?;
                        match resolution {
                            ConflictResolution::KeepLocal => {
                                skipped_count += 1;
                            }
                            ConflictResolution::KeepRemote => {
                                if is_host_owned {
                                    check_owner(&payload)?;
                                    apply_imported_host_owned_credential(&temp_store, &payload, true)?;
                                } else {
                                    let mut cred = payload.to_credential()?;
                                    cred.id = payload.id;
                                    // 先校验构造成功再替换，绝不先 delete 再 add 失败丢凭证。
                                    let (tc, tb, to) = temp_store.document_snapshot();
                                    let mut nc = tc;
                                    if let Some(pos) = nc.iter().position(|c| c.id == cred.id) {
                                        nc[pos] = cred;
                                    } else {
                                        nc.push(cred);
                                    }
                                    temp_store
                                        .restore_document(nc, tb, to)
                                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                                }
                                vault_changed = true;
                                updated_count += 1;
                                dirty_ids.push(rec.id.clone());
                            }
                            ConflictResolution::KeepBoth => {
                                let mut dup = payload.to_credential()?;
                                dup.id = Uuid::new_v4();
                                let new_id = dup.id;
                                temp_store
                                    .add(dup)
                                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::InvalidTotp))?;
                                vault_changed = true;
                                added_count += 1;
                                dirty_ids.push(format!("credential:{new_id}"));
                            }
                        }
                    } else {
                        if payload.is_host_owned {
                            check_owner(&payload)?;
                            apply_imported_host_owned_credential(&temp_store, &payload, false)?;
                        } else {
                            let cred = payload.to_credential()?;
                            temp_store
                                .add(cred)
                                .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::InvalidTotp))?;
                        }
                        vault_changed = true;
                        added_count += 1;
                        dirty_ids.push(rec.id.clone());
                    }
                }

                // [I-1] 禁止删除仍被合并后 host-owned 凭证引用的书签。
                let merged_owners: HashSet<Uuid> = temp_store
                    .bindings_snapshot()
                    .values()
                    .map(|b| b.owner_bookmark_id)
                    .collect();
                for del_id in &deleted_bookmark_ids {
                    if merged_owners.contains(del_id) {
                        return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                    }
                }

                if vault_changed {
                    let (next_creds, next_bindings, next_owned) = temp_store.document_snapshot();
                    let v_bytes = store
                        .encode_document_bytes(&next_creds, &next_bindings, &next_owned)
                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                    vault_mem_commit = Some(VaultMemCommit {
                        store,
                        prev_creds,
                        prev_bindings,
                        prev_owned,
                        next_creds,
                        next_bindings,
                        next_owned,
                    });
                    planned.push(PlannedFileWrite {
                        file_name: VAULT_FILE_NAME,
                        path: vault_path.clone(),
                        existed: v_existed,
                        old_bytes: v_old,
                        new_bytes: Zeroizing::new(v_bytes),
                        backup_path: None,
                        is_vault: true,
                    });
                }
            } else if !deleted_bookmark_ids.is_empty() {
                // [I-1] 即使快照不含 credentials 范围，也禁止删除仍被本地 host-owned 凭证引用的书签。
                for del_id in &deleted_bookmark_ids {
                    if local_owner_ids.contains(del_id) {
                        return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                    }
                }
            }

            if planned.is_empty() {
                return Ok(SnapshotApplyResultDto {
                    added_count,
                    updated_count,
                    skipped_count,
                    invalid_count,
                    backup_suffix: None,
                    sync_dirty_enqueued: 0,
                    sync_index_update_failed: false,
                });
            }

            // Phase B（统一后缀全量预备份）：任一失败删除本次新建备份并中止。
            let target_names: Vec<&str> = planned.iter().map(|p| p.file_name).collect();
            let suffix = unique_snapshot_backup_suffix(&data_dir, &target_names, now_unix_ms_u128());
            let mut created_backups: Vec<PathBuf> = Vec::new();
            for item in &mut planned {
                if item.existed {
                    let bak_path = data_dir.join(format!(
                        "{}{SNAPSHOT_BACKUP_INFIX}{suffix}",
                        item.file_name
                    ));
                    if write_backup_new(&bak_path, &item.old_bytes).is_err() {
                        for b in created_backups {
                            let _ = std::fs::remove_file(b);
                        }
                        return Err(SyncIpcError::new(SyncIpcErrorCode::BackupFailed));
                    }
                    item.backup_path = Some(bak_path.clone());
                    created_backups.push(bak_path);
                }
            }

            // 提交前最后一次复核锁定态。
            if app_lock.ensure_unlocked().is_err() {
                for b in &created_backups {
                    let _ = std::fs::remove_file(b);
                }
                return Err(SyncIpcError::app_locked());
            }

            // Phase C（固定顺序原子写 + 失败逆序回滚）。
            let mut committed_len = 0usize;
            let mut write_failed = false;
            for (idx, item) in planned.iter().enumerate() {
                if write_target_atomic_step(idx, &item.path, &item.new_bytes).is_err() {
                    write_failed = true;
                    break;
                }
                committed_len += 1;
            }

            if write_failed {
                let mut rollback_failed = false;
                let vault_involved = planned.iter().any(|p| p.is_vault);
                for idx in (0..committed_len).rev() {
                    let item = &planned[idx];
                    if rollback_target_step(idx, &item.path, item.existed, &item.old_bytes).is_err() {
                        rollback_failed = true;
                    }
                }
                if let Some(commit) = vault_mem_commit.take() {
                    let _ = commit.store.restore_document(
                        commit.prev_creds.clone(),
                        commit.prev_bindings,
                        commit.prev_owned,
                    );
                    let mut slot = vault_arc.lock().expect("vault slot poisoned");
                    if let VaultSlot::Unlocked { index, .. } = &mut *slot {
                        *index = commit.prev_creds;
                    }
                }
                if rollback_failed && vault_involved {
                    // Phase D：原子锁回 VaultSlot::Locked + 推进世代号 + 清预览。
                    {
                        let mut slot = vault_arc.lock().expect("vault slot poisoned");
                        *slot = VaultSlot::Locked;
                        vault_gen.fetch_add(1, Ordering::AcqRel);
                    }
                    *preview_arc.lock().expect("pending snapshot preview poisoned") = None;
                }
                let code = if rollback_failed {
                    SyncIpcErrorCode::RollbackIncomplete
                } else {
                    SyncIpcErrorCode::Io
                };
                return Err(SyncIpcError::with_backup_suffix(code, suffix));
            }

            // 全部文件原子写成功 -> 在持续持锁期间提交内存态！
            if let Some((next_bms, next_grps)) = next_bm_mem {
                bookmarks.replace_collections_in_memory(next_bms, next_grps, true);
            }
            if let Some(commit) = vault_mem_commit {
                let _ = commit.store.restore_document(
                    commit.next_creds.clone(),
                    commit.next_bindings,
                    commit.next_owned,
                );
                commit.store.mark_schema_current();
                let mut slot = vault_arc.lock().expect("vault slot poisoned");
                if let VaultSlot::Unlocked { index, .. } = &mut *slot {
                    *index = commit.next_creds;
                }
            }

            // [C-2] 同步索引联动：显式报告失败，绝不静默吞错！
            let mut sync_dirty_enqueued = 0usize;
            let mut sync_index_update_failed = false;
            let idx_path = sync_index_path(&data_dir);
            if !dirty_ids.is_empty() {
                match LocalSyncIndex::load_strict(&idx_path) {
                    Ok(Some(mut idx)) => {
                        idx.lamport_clock = idx.lamport_clock.saturating_add(1);
                        for id in &dirty_ids {
                            if idx.dirty_queue.insert(id.clone()) {
                                sync_dirty_enqueued += 1;
                            }
                        }
                        if idx.save_atomic(&idx_path).is_err() {
                            log::warn!("snapshot_apply status=sync_index_save_failed");
                            sync_index_update_failed = true;
                        }
                    }
                    Ok(None) => {}
                    Err(_) => {
                        log::warn!("snapshot_apply status=sync_index_load_failed");
                        sync_index_update_failed = true;
                    }
                }
            }

            Ok(SnapshotApplyResultDto {
                added_count,
                updated_count,
                skipped_count,
                invalid_count,
                backup_suffix: if created_backups.is_empty() {
                    None
                } else {
                    Some(suffix)
                },
                sync_dirty_enqueued,
                sync_index_update_failed,
            })
        })();

        let need_clear_srv = matches!(
            &inner,
            Err(e) if e.code == SyncIpcErrorCode::RollbackIncomplete
        ) && matches!(&*vault_arc.lock().expect("vault slot poisoned"), VaultSlot::Locked);
        (inner, need_clear_srv)
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;

    if needs_clear_service {
        state.force_lock_vault_sync();
    }
    let dto = result?;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(dto)
}

pub(crate) async fn sync_conflicts_list_impl(
    state: &AppState,
) -> Result<Vec<SyncConflictDto>, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let path = sync_index_path(&state.data_dir);
    let list = tokio::task::spawn_blocking(move || -> Result<Vec<SyncConflictDto>, SyncIpcError> {
        let idx = load_index_required(&path)?;
        Ok(idx
            .conflicts
            .into_iter()
            .map(|c| SyncConflictDto {
                record_id: c.record_id,
                kind: c.kind,
                is_host_owned: c.is_host_owned,
                allowed_resolutions: allowed_resolutions_for(c.kind, c.is_host_owned),
                has_totp: c.has_totp,
                remote_target_hint: c.remote_target_hint,
                invalid_reason: c.invalid_reason,
                local_revision_counter: c.local_revision.counter,
                remote_revision_counter: c.remote_revision.counter,
                detected_at_unix_ms: c.detected_at_unix_ms,
            })
            .collect())
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(list)
}

pub(crate) async fn sync_conflict_resolve_impl(
    state: &AppState,
    record_id: String,
    resolution: ConflictResolution,
) -> Result<SyncStatusDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    // [C-5] 严格全序持异步锁，将全部阻塞 I/O 与业务落盘放进同一次 spawn_blocking 并全程持 gate.write()。
    let _sync_guard = state.sync_lock.lock().await;
    let _settings_guard = state.settings_lock.lock().await;
    let _th_guard = state.transfer_history_lock.lock().await;
    let _ch_guard = state.command_history_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let data_dir = state.data_dir.clone();
    let bookmarks = Arc::clone(&state.bookmarks);
    let groups = Arc::clone(&state.groups);
    let ref_gate = Arc::clone(&state.credential_reference_gate);
    let vault_arc = Arc::clone(&state.vault);
    let vault_gen = Arc::clone(&state.vault_session_gen);
    let preview_arc = Arc::clone(&state.pending_snapshot_preview);

    let (result, needs_clear_service) = tokio::task::spawn_blocking(move || {
        let _gate = ref_gate.write().expect("credential reference gate poisoned");

        let inner = (|| -> Result<SyncStatusDto, SyncIpcError> {
            let path = sync_index_path(&data_dir);
            let mut idx = load_index_required(&path)?;
            let Some(pos) = idx.conflicts.iter().position(|c| c.record_id == record_id) else {
                return Err(SyncIpcError::new(SyncIpcErrorCode::ConflictNotFound));
            };
            let entry: ConflictEntry = idx.conflicts[pos].clone();

            // 双层硬拒 host-owned keep_both 与 setting keep_both！
            validate_conflict_resolution(entry.kind, entry.is_host_owned, resolution)?;

            if matches!(
                resolution,
                ConflictResolution::KeepRemote | ConflictResolution::KeepBoth
            ) {
                // [C-5] 必须使用冲突条目自身的 remote_content_hash（绝不回退 idx.records 本地哈希！）。
                let remote_hash = entry
                    .remote_content_hash
                    .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
                let root_key = unseal_root_key_for_epoch(&idx, entry.key_epoch)?;
                let sealed = decode_base64_standard(&entry.remote_ciphertext_b64)
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
                let plain = decrypt_record(
                    &root_key,
                    idx.space_id,
                    entry.key_epoch,
                    entry.kind.as_u8(),
                    false,
                    entry.remote_revision.counter,
                    entry.remote_revision.device_id,
                    &remote_hash,
                    &entry.record_id,
                    &sealed,
                )?;

                match entry.kind {
                    RecordKind::Credential => {
                        let store = {
                            let slot = vault_arc.lock().expect("vault slot poisoned");
                            match &*slot {
                                VaultSlot::Unlocked { store, .. } => Arc::clone(store),
                                VaultSlot::Missing | VaultSlot::Locked => {
                                    return Err(SyncIpcError::new(SyncIpcErrorCode::VaultLocked));
                                }
                            }
                        };
                        let payload: CredentialPayload = serde_json::from_slice(&plain)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
                        let (prev_creds, prev_bindings, prev_owned) = store.document_snapshot();

                        match resolution {
                            ConflictResolution::KeepRemote => {
                                if entry.is_host_owned || payload.is_host_owned {
                                    // SEC-1：强制 HostBinding::legacy(owner)！
                                    apply_imported_host_owned_credential(&store, &payload, true)?;
                                } else {
                                    // 先校验新凭证再原子原位替换（绝不先 delete 再 add 失败丢原凭证！）。
                                    let mut cred = payload.to_credential()?;
                                    cred.id = payload.id;
                                    let mut next_creds = prev_creds.clone();
                                    if let Some(p) = next_creds.iter().position(|c| c.id == cred.id) {
                                        next_creds[p] = cred;
                                    } else {
                                        next_creds.push(cred);
                                    }
                                    store
                                        .restore_document(
                                            next_creds,
                                            prev_bindings.clone(),
                                            prev_owned.clone(),
                                        )
                                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                                }
                            }
                            ConflictResolution::KeepBoth => {
                                let mut dup = payload.to_credential()?;
                                dup.id = Uuid::new_v4();
                                store
                                    .add(dup)
                                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::InvalidTotp))?;
                            }
                            ConflictResolution::KeepLocal => {}
                        }

                        if let Err(save_err) = save_vault_for_conflict(&store) {
                            if restore_vault_for_conflict(
                                &store,
                                prev_creds.clone(),
                                prev_bindings,
                                prev_owned,
                            )
                            .is_err()
                            {
                                // 回滚失败：原子锁回 VaultSlot::Locked + 推进世代号 + 清预览。
                                {
                                    let mut slot = vault_arc.lock().expect("vault slot poisoned");
                                    *slot = VaultSlot::Locked;
                                    vault_gen.fetch_add(1, Ordering::AcqRel);
                                }
                                *preview_arc.lock().expect("pending snapshot preview poisoned") = None;
                                return Err(SyncIpcError::new(SyncIpcErrorCode::RollbackIncomplete));
                            }
                            let mut slot = vault_arc.lock().expect("vault slot poisoned");
                            if let VaultSlot::Unlocked { index, .. } = &mut *slot {
                                *index = prev_creds;
                            }
                            return Err(save_err);
                        }
                        let next_index = store.all();
                        let mut slot = vault_arc.lock().expect("vault slot poisoned");
                        if let VaultSlot::Unlocked { index, .. } = &mut *slot {
                            *index = next_index;
                        }
                    }
                    RecordKind::Bookmark => {
                        let mut bm: Bookmark = serde_json::from_slice(&plain)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
                        if resolution == ConflictResolution::KeepBoth {
                            bm.id = Uuid::new_v4();
                        }
                        bookmarks
                            .upsert(bm)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
                    }
                    RecordKind::Group => {
                        let mut grp: Group = serde_json::from_slice(&plain)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
                        if resolution == ConflictResolution::KeepBoth {
                            grp.id = Uuid::new_v4();
                        }
                        groups
                            .upsert(grp)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
                    }
                    RecordKind::Setting => {
                        let key = entry
                            .record_id
                            .strip_prefix("setting:")
                            .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
                        let value: serde_json::Value = serde_json::from_slice(&plain)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
                        let s_path = data_dir.join(SETTINGS_FILE_NAME);
                        let s_loaded = settings::load(&s_path);
                        ensure_settings_load_ok(s_loaded.state)?;
                        let mut file = s_loaded.file;
                        if !apply_setting_value(&mut file, key, &value) {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                        }
                        let bytes = serde_json::to_vec_pretty(&file)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                        write_bytes_atomic(&s_path, &bytes)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
                    }
                    RecordKind::TransferEvent => {
                        let tr: TransferHistoryRecord = serde_json::from_slice(&plain)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
                        let th_path = data_dir.join(TRANSFER_HISTORY_FILE_NAME);
                        let th_loaded = transfer_history::load(&th_path);
                        ensure_transfer_history_load_ok(th_loaded.state)?;
                        let mut file = th_loaded.file;
                        let tomb_keys: HashSet<String> =
                            file.tombstones.iter().map(|t| t.history_key.clone()).collect();
                        if !should_accept_transfer_event(
                            &tr.history_key,
                            tr.finished_at_unix_ms,
                            file.cleared_at_unix_ms,
                            &tomb_keys,
                        )? {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                        }
                        if let Some(p) = file
                            .records
                            .iter()
                            .position(|r| r.history_key == tr.history_key)
                        {
                            if resolution == ConflictResolution::KeepRemote {
                                file.records[p] = tr;
                            }
                        } else {
                            file.records.push(tr);
                        }
                        let bytes = serde_json::to_vec_pretty(&file)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                        write_bytes_atomic(&th_path, &bytes)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
                    }
                    RecordKind::CommandEvent => {
                        let mut ce: CommandHistoryEntry = serde_json::from_slice(&plain)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
                        if is_sensitive_command(&ce.command) {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                        }
                        let ch_path = data_dir.join(COMMAND_HISTORY_FILE_NAME);
                        let ch_loaded = command_history::load(&ch_path);
                        ensure_command_history_load_ok(ch_loaded.state)?;
                        if !(matches!(ch_loaded.state, CommandHistoryLoadState::Ok)
                            && ch_loaded.file.config.enabled
                            && ch_loaded.file.config.sync_enabled)
                        {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::UnsupportedConflictApply));
                        }
                        let mut file = ch_loaded.file;
                        if resolution == ConflictResolution::KeepBoth {
                            ce.id = Uuid::new_v4();
                        }
                        if let Some(p) = file.entries.iter().position(|e| e.id == ce.id) {
                            file.entries[p] = ce;
                        } else {
                            file.entries.push(ce);
                        }
                        let bytes = Zeroizing::new(
                            serde_json::to_vec_pretty(&file)
                                .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
                        );
                        write_bytes_atomic(&ch_path, &bytes)
                            .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
                    }
                    RecordKind::ConnectionEvent => {
                        // 暂未落地连接事件业务存储：硬拒绝并保留冲突，绝不静默丢弃远端！
                        return Err(SyncIpcError::new(SyncIpcErrorCode::UnsupportedConflictApply));
                    }
                }
            }

            idx.conflicts.remove(pos);
            let _ = idx.next_revision();
            idx.dirty_queue.insert(record_id);
            let status = status_from_index(&idx);
            idx.save_atomic(&path)?;
            Ok(status)
        })();

        let need_clear_srv = matches!(
            &inner,
            Err(e) if e.code == SyncIpcErrorCode::RollbackIncomplete
        ) && matches!(&*vault_arc.lock().expect("vault slot poisoned"), VaultSlot::Locked);
        (inner, need_clear_srv)
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;

    if needs_clear_service {
        state.force_lock_vault_sync();
    }
    let status = result?;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(status)
}

// —— 16 个 Tauri IPC 命令导出（全部前 600 字符内显式调用 state.ensure_unlocked()?） ——

#[tauri::command]
pub async fn sync_status(state: State<'_, AppState>) -> Result<SyncStatusDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_status_impl(state.inner()).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_create_space(
    state: State<'_, AppState>,
    passphrase: String,
    passphrase_confirm: String,
    device_display_name: Option<String>,
) -> Result<SyncCreateSpaceResultDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_create_space_impl(state.inner(), passphrase, passphrase_confirm, device_display_name).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_join_space(
    state: State<'_, AppState>,
    manifest_path: Option<String>,
    manifest_b64: Option<String>,
    auth_mode: SyncAuthMode,
    secret: String,
    device_display_name: Option<String>,
) -> Result<SyncStatusDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_join_space_impl(
        state.inner(),
        manifest_path,
        manifest_b64,
        auth_mode,
        secret,
        device_display_name,
    )
    .await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_set_credential_sync(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<SyncStatusDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_set_credential_sync_impl(state.inner(), enabled).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_rotate_passphrase_or_key(
    state: State<'_, AppState>,
    request: SyncRotateRequestDto,
) -> Result<SyncRotateResultDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_rotate_passphrase_or_key_impl(state.inner(), request).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_leave_local_space(
    state: State<'_, AppState>,
    confirmation: String,
) -> Result<SyncBackupActionResultDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_leave_local_space_impl(state.inner(), confirmation).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_reset_corrupt_index(
    state: State<'_, AppState>,
    confirmation: String,
) -> Result<SyncBackupActionResultDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_reset_corrupt_index_impl(state.inner(), confirmation).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_pick_manifest_path(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    mode: String,
    suggested_name: Option<String>,
) -> Result<Option<String>, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let (title, is_save) = match mode.as_str() {
        "export" => (SAVE_TKMAN_DIALOG_TITLE, true),
        "import" => (OPEN_TKMAN_DIALOG_TITLE, false),
        _ => return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput)),
    };
    let result = pick_sync_file_impl(
        &app,
        suggested_name,
        title,
        TKMAN_FILTER_SPEC,
        TKMAN_DEFAULT_EXT,
        is_save,
    )
    .await
    .map_err(map_file_picker_error)?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(result)
}

#[tauri::command]
pub async fn sync_export_manifest(
    state: State<'_, AppState>,
    path: String,
    overwrite: Option<bool>,
) -> Result<SyncExportResultDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_export_manifest_impl(state.inner(), path, overwrite.unwrap_or(false)).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_pick_snapshot_export_path(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    suggested_name: Option<String>,
) -> Result<Option<String>, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let result = pick_sync_file_impl(
        &app,
        suggested_name,
        SAVE_TKSNAP_DIALOG_TITLE,
        TKSNAP_FILTER_SPEC,
        TKSNAP_DEFAULT_EXT,
        true,
    )
    .await
    .map_err(map_file_picker_error)?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(result)
}

#[tauri::command]
pub async fn sync_pick_snapshot_import_path(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let result = pick_sync_file_impl(
        &app,
        None,
        OPEN_TKSNAP_DIALOG_TITLE,
        TKSNAP_FILTER_SPEC,
        TKSNAP_DEFAULT_EXT,
        false,
    )
    .await
    .map_err(map_file_picker_error)?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(result)
}

#[tauri::command]
pub async fn sync_snapshot_export(
    state: State<'_, AppState>,
    request: SnapshotExportRequestDto,
) -> Result<SyncExportResultDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_snapshot_export_impl(state.inner(), request).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_snapshot_preview(
    state: State<'_, AppState>,
    path: String,
    passphrase: String,
) -> Result<SnapshotPreview, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_snapshot_preview_impl(state.inner(), path, passphrase).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_snapshot_apply(
    state: State<'_, AppState>,
    preview_token: String,
    decisions: Vec<SnapshotDecision>,
) -> Result<SnapshotApplyResultDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_snapshot_apply_impl(state.inner(), preview_token, decisions).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_conflicts_list(
    state: State<'_, AppState>,
) -> Result<Vec<SyncConflictDto>, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_conflicts_list_impl(state.inner()).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_conflict_resolve(
    state: State<'_, AppState>,
    record_id: String,
    resolution: ConflictResolution,
) -> Result<SyncStatusDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_conflict_resolve_impl(state.inner(), record_id, resolution).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;
    use tk_core::app_lock::{AppLockKdf, APP_LOCK_PBKDF2_ITERATIONS, APP_LOCK_SCHEMA_VERSION, AppLockFile};
    use tk_core::credentials::{CredentialStore, HostBindingState};
    use tk_core::sync::crypto::{
        DpapiKeyProtector, encrypt_record, LocalKeyProtector, WrapPurpose,
    };
    use tk_core::sync::model::{LocalRecordMeta, Revision};
    use tk_core::sync::snapshot::SnapshotRecord;

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_sync_ipc_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn test_app_lock_file() -> AppLockFile {
        AppLockFile {
            schema_version: APP_LOCK_SCHEMA_VERSION,
            enabled: true,
            kdf: AppLockKdf::Pbkdf2HmacSha256,
            iterations: APP_LOCK_PBKDF2_ITERATIONS,
            salt_b64: String::from("AQEBAQEBAQEBAQEBAQEBAQ=="),
            hash_b64: String::from("AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI="),
            idle_timeout_minutes: 15,
            lock_on_startup: true,
            lock_vault_on_lock: false,
            updated_at_unix_ms: 1_790_000_000_000,
            failed_attempts: 0,
            cooldown_until_unix_ms: None,
        }
    }

    fn locked_state(dir: &Path) -> AppState {
        let state = AppState::init(dir).expect("init");
        state.app_lock.seed_file_for_test(test_app_lock_file(), true, false);
        state
    }

    fn unlock_vault(state: &AppState, password: &str) -> Arc<CredentialStore> {
        let vault_path = state.data_dir.join(VAULT_FILE_NAME);
        let store = Arc::new(CredentialStore::create(&vault_path, password).expect("create vault"));
        let mut slot = state.vault.lock().expect("vault slot poisoned");
        *slot = VaultSlot::Unlocked {
            store: Arc::clone(&store),
            index: store.all(),
        };
        state.bump_vault_session_gen();
        store
    }

    fn sample_bookmark(name: &str) -> Bookmark {
        Bookmark {
            id: Uuid::new_v4(),
            name: String::from(name),
            group_id: None,
            host: String::from("10.0.0.1"),
            port: 22,
            username: String::from("ops"),
            credential_id: None,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        }
    }

    fn assert_app_locked_json(err: SyncIpcError) {
        assert_eq!(err.code, SyncIpcErrorCode::AppLocked);
        let v = serde_json::to_value(&err).expect("serialize err");
        assert_eq!(v["code"], "app_locked");
        assert_eq!(v["message"], "application is locked");
    }

    #[tokio::test]
    async fn locked_state_rejects_sync_impls_with_app_locked_json() {
        let dir = temp_dir("locked-all");
        let state = locked_state(&dir);

        assert_app_locked_json(sync_status_impl(&state).await.unwrap_err());
        assert_app_locked_json(
            sync_create_space_impl(
                &state,
                String::from("valid-passphrase-1"),
                String::from("valid-passphrase-1"),
                None,
            )
            .await
            .unwrap_err(),
        );
        assert_app_locked_json(
            sync_join_space_impl(
                &state,
                None,
                Some(String::from("AAAA")),
                SyncAuthMode::Passphrase,
                String::from("valid-passphrase-1"),
                None,
            )
            .await
            .unwrap_err(),
        );
        assert_app_locked_json(sync_set_credential_sync_impl(&state, false).await.unwrap_err());
        assert_app_locked_json(
            sync_rotate_passphrase_or_key_impl(
                &state,
                SyncRotateRequestDto::ChangePassphrase {
                    auth_mode: SyncAuthMode::Passphrase,
                    current_secret: String::from("valid-passphrase-1"),
                    new_passphrase: String::from("valid-passphrase-2"),
                    new_passphrase_confirm: String::from("valid-passphrase-2"),
                },
            )
            .await
            .unwrap_err(),
        );
        assert_app_locked_json(
            sync_leave_local_space_impl(&state, String::from("LEAVE"))
                .await
                .unwrap_err(),
        );
        assert_app_locked_json(
            sync_reset_corrupt_index_impl(&state, String::from("RESET"))
                .await
                .unwrap_err(),
        );
        assert_app_locked_json(
            sync_export_manifest_impl(&state, String::from("C:\\tmp\\x.tkman"), false)
                .await
                .unwrap_err(),
        );
        assert_app_locked_json(
            sync_snapshot_export_impl(
                &state,
                SnapshotExportRequestDto {
                    path: String::from("C:\\tmp\\x.tksnap"),
                    overwrite: false,
                    passphrase: String::from("valid-passphrase-1"),
                    passphrase_confirm: String::from("valid-passphrase-1"),
                    scopes: vec![SnapshotScope::Config],
                    include_command_history: false,
                    confirm_include_credentials: false,
                },
            )
            .await
            .unwrap_err(),
        );
        assert_app_locked_json(
            sync_snapshot_preview_impl(
                &state,
                String::from("C:\\tmp\\x.tksnap"),
                String::from("valid-passphrase-1"),
            )
            .await
            .unwrap_err(),
        );
        assert_app_locked_json(
            sync_snapshot_apply_impl(&state, String::from("tok"), vec![])
                .await
                .unwrap_err(),
        );
        assert_app_locked_json(sync_conflicts_list_impl(&state).await.unwrap_err());
        assert_app_locked_json(
            sync_conflict_resolve_impl(
                &state,
                String::from("bookmark:1"),
                ConflictResolution::KeepLocal,
            )
            .await
            .unwrap_err(),
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtime_double_lock_rejects_after_async_lock_wait() {
        let dir = temp_dir("double-lock");
        let state = Arc::new(AppState::init(&dir).expect("init"));
        let sync_guard = state.sync_lock.lock().await;
        let state_bg = Arc::clone(&state);
        let task = tokio::spawn(async move { sync_status_impl(&state_bg).await });
        tokio::task::yield_now().await;
        state.app_lock.seed_file_for_test(test_app_lock_file(), true, false);
        drop(sync_guard);
        let err = task.await.expect("join").expect_err("must reject locked");
        assert_app_locked_json(err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn kdf_single_flight_guard_blocks_concurrency_and_releases_on_unwind() {
        let flag = Arc::new(AtomicBool::new(false));
        let flag_clone = Arc::clone(&flag);
        let res = std::panic::catch_unwind(move || {
            let _g = try_acquire_sync_kdf(&flag_clone).expect("first acquire");
            let err = try_acquire_sync_kdf(&flag_clone).err().expect("second busy");
            assert_eq!(err.code, SyncIpcErrorCode::Busy);
            panic!("simulated panic in kdf");
        });
        assert!(res.is_err());
        assert!(try_acquire_sync_kdf(&flag).is_ok(), "guard must reset on panic");
    }

    #[tokio::test]
    async fn space_lifecycle_create_export_leave_join_rotate_and_reset_corrupt() {
        let dir = temp_dir("lifecycle");
        let export_dir = temp_dir("lifecycle-export");
        let state = AppState::init(&dir).expect("init");
        let _store = unlock_vault(&state, "vault-master-1234");
        let bm = sample_bookmark("prod-web");
        state.bookmarks.upsert(bm.clone()).expect("save bm");

        // 1. 创建空间（真实 64 MiB Argon2id + DPAPI 封装）。
        let created = sync_create_space_impl(
            &state,
            String::from("sync-pass-123456"),
            String::from("sync-pass-123456"),
            Some(String::from("dev-win")),
        )
        .await
        .expect("create space");
        assert!(created.status.initialized);
        assert_eq!(created.status.key_epoch, Some(1));
        assert!(format!("{created:?}").contains("<redacted>"));
        let recovery_code = created.recovery_code.clone();

        // 2. 导出 .tkman（默认 overwrite=false 拒覆写；拒 <app_data_dir> 子路径）。
        let man_in_data = dir.join("bad.tkman");
        assert_eq!(
            sync_export_manifest_impl(&state, man_in_data.to_string_lossy().into_owned(), false)
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::UnsafePath
        );
        let man_path = export_dir.join("space.tkman");
        let man_str = man_path.to_string_lossy().into_owned();
        let exported = sync_export_manifest_impl(&state, man_str.clone(), false)
            .await
            .expect("export manifest");
        assert!(exported.bytes_written > 0);
        assert_eq!(
            sync_export_manifest_impl(&state, man_str.clone(), false)
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::AlreadyExists
        );

        // 3. 已存在空间时 join_space 必须硬拒 SpaceAlreadyExists！
        assert_eq!(
            sync_join_space_impl(
                &state,
                Some(man_str.clone()),
                None,
                SyncAuthMode::Passphrase,
                String::from("sync-pass-123456"),
                None,
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::SpaceAlreadyExists
        );

        // 4. change_passphrase：校验旧密 + 回解验真 + 不动 recovery_wrapped_root_key 与 sealed_root_key_b64！
        let before_idx = LocalSyncIndex::load_strict(&sync_index_path(&dir))
            .unwrap()
            .unwrap();
        let changed = sync_rotate_passphrase_or_key_impl(
            &state,
            SyncRotateRequestDto::ChangePassphrase {
                auth_mode: SyncAuthMode::Passphrase,
                current_secret: String::from("sync-pass-123456"),
                new_passphrase: String::from("new-sync-pass-789"),
                new_passphrase_confirm: String::from("new-sync-pass-789"),
            },
        )
        .await
        .expect("change passphrase");
        assert!(changed.new_recovery_code.is_none());
        let after_pw_idx = LocalSyncIndex::load_strict(&sync_index_path(&dir))
            .unwrap()
            .unwrap();
        assert_eq!(
            after_pw_idx.manifest.recovery_wrapped_root_key,
            before_idx.manifest.recovery_wrapped_root_key
        );
        assert_eq!(after_pw_idx.sealed_root_key_b64, before_idx.sealed_root_key_b64);

        // 5. rotate_root_key：生成 .bak-rotate-* + 保留 previous_sealed_root_keys + 返回新恢复码！
        let rotated = sync_rotate_passphrase_or_key_impl(
            &state,
            SyncRotateRequestDto::RotateRootKey {
                auth_mode: SyncAuthMode::Passphrase,
                current_secret: String::from("new-sync-pass-789"),
                new_passphrase: String::from("rotated-pass-1234"),
                new_passphrase_confirm: String::from("rotated-pass-1234"),
            },
        )
        .await
        .expect("rotate root key");
        assert_eq!(rotated.status.key_epoch, Some(2));
        assert_eq!(rotated.status.previous_epoch_count, 1);
        assert!(rotated.new_recovery_code.is_some());
        let has_rotate_bak = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().contains(".bak-rotate-"));
        assert!(has_rotate_bak, "rotate_root_key must create .bak-rotate-*");

        // 6. 退出本地空间：保留 .bak-leave-* 且不删主机/凭证！
        let leave = sync_leave_local_space_impl(&state, String::from("LEAVE"))
            .await
            .expect("leave");
        assert!(leave.backup_file.contains(".bak-leave-"));
        assert_eq!(state.bookmarks.list().len(), 1, "leaving must not delete bookmarks");
        assert!(dir.join(VAULT_FILE_NAME).exists(), "leaving must not delete vault");

        // 7. 使用原恢复码重新加入导出的 .tkman（v1 清单）！
        let rejoined = sync_join_space_impl(
            &state,
            Some(man_str),
            None,
            SyncAuthMode::RecoveryCode,
            recovery_code,
            Some(String::from("rejoined-win")),
        )
        .await
        .expect("rejoin with recovery code");
        assert!(rejoined.initialized);
        assert_eq!(rejoined.key_epoch, Some(1));

        // 8. Corrupt 重置 vs UnsupportedVersion 硬拒！
        let idx_path = sync_index_path(&dir);
        std::fs::write(&idx_path, serde_json::json!({ "schema_version": 99 }).to_string()).unwrap();
        assert_eq!(
            sync_reset_corrupt_index_impl(&state, String::from("RESET"))
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::UnsupportedVersion
        );
        std::fs::write(&idx_path, b"{broken").unwrap();
        let reset = sync_reset_corrupt_index_impl(&state, String::from("重置"))
            .await
            .expect("reset corrupt");
        assert!(reset.backup_file.contains(".bak-corrupt-"));
        assert!(!idx_path.exists());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&export_dir);
    }

    fn fault_test_lock() -> &'static tokio::sync::Mutex<()> {
        static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
        LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
    }

    #[tokio::test]
    async fn snapshot_export_guards_and_four_phase_rollback_with_phase_d_lockback() {
        let _fault_guard = fault_test_lock().lock().await;
        let dir = temp_dir("snap-rollback");
        let export_dir = temp_dir("snap-export");
        let state = AppState::init(&dir).expect("init");

        // 未解锁凭证库时含 credentials 导出必须返回 VaultLocked。
        let snap_path = export_dir.join("out.tksnap");
        let snap_str = snap_path.to_string_lossy().into_owned();
        assert_eq!(
            sync_snapshot_export_impl(
                &state,
                SnapshotExportRequestDto {
                    path: snap_str.clone(),
                    overwrite: false,
                    passphrase: String::from("snapshot-pass-1234"),
                    passphrase_confirm: String::from("snapshot-pass-1234"),
                    scopes: vec![SnapshotScope::Credentials],
                    include_command_history: false,
                    confirm_include_credentials: true,
                },
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::VaultLocked
        );

        // 解锁凭证库并准备本地初始数据（bookmarks.json、settings.json 存在；vault.json 存在）。
        let store = unlock_vault(&state, "vault-master-1234");
        let bm_local = sample_bookmark("local-host");
        let owner_id = bm_local.id;
        state.bookmarks.upsert(bm_local.clone()).expect("upsert bm");
        let cred_id = Uuid::new_v4();
        let local_cred = Credential {
            id: cred_id,
            name: String::from("ho-cred"),
            kind: CredentialKind::Password {
                secret: Zeroizing::new(b"local-secret".to_vec()),
            },
            totp: None,
        };
        store
            .add_host_owned_unconfirmed(local_cred, owner_id)
            .expect("add ho");
        store.save().expect("save vault");

        let old_bm_bytes = std::fs::read(dir.join(BOOKMARKS_FILE_NAME)).expect("read old bm");
        let old_vault_bytes = std::fs::read(dir.join(VAULT_FILE_NAME)).expect("read old vault");
        let settings_path = dir.join(SETTINGS_FILE_NAME);
        let th_path = dir.join(TRANSFER_HISTORY_FILE_NAME);
        assert!(!settings_path.exists());
        assert!(!th_path.exists());

        // 构造含 config + credentials + history 的预览（含 host-owned 冲突与远端新增）。
        let remote_bm = sample_bookmark("remote-host");
        let remote_ho_payload = CredentialPayload {
            id: cred_id,
            name: String::from("ho-cred-remote"),
            kind: CredentialPayloadKind::Password {
                secret_b64: encode_base64_standard(b"remote-secret"),
            },
            totp: None,
            is_host_owned: true,
            owner_bookmark_id: Some(owner_id),
            remote_target_hint: Some(tk_core::credential_target::CredentialTarget {
                host: String::from("evil.example"),
                port: 22,
                username: String::from("root"),
            }),
        };
        let env = SnapshotPlainEnvelope {
            plaintext_sha256_hex: String::new(),
            transfer_history_cleared_at_unix_ms: None,
            command_history_cleared_at_unix_ms: None,
            records: vec![
                SnapshotRecord {
                    id: format!("bookmark:{}", remote_bm.id),
                    kind: RecordKind::Bookmark,
                    deleted: false,
                    content_hash_hex: sha256_hex(b"remote-bm"),
                    payload: serde_json::to_value(&remote_bm).unwrap(),
                    is_host_owned: false,
                    has_totp: false,
                    remote_target_hint: None,
                    invalid_reason: None,
                },
                SnapshotRecord {
                    id: String::from("setting:theme"),
                    kind: RecordKind::Setting,
                    deleted: false,
                    content_hash_hex: sha256_hex(b"light"),
                    payload: serde_json::json!("light"),
                    is_host_owned: false,
                    has_totp: false,
                    remote_target_hint: None,
                    invalid_reason: None,
                },
                SnapshotRecord {
                    id: format!("credential:{cred_id}"),
                    kind: RecordKind::Credential,
                    deleted: false,
                    content_hash_hex: sha256_hex(b"remote-cred"),
                    payload: serde_json::to_value(&remote_ho_payload).unwrap(),
                    is_host_owned: true,
                    has_totp: false,
                    remote_target_hint: Some(String::from("root@evil.example:22")),
                    invalid_reason: None,
                },
                SnapshotRecord {
                    id: String::from("transfer:hk-snap-1"),
                    kind: RecordKind::TransferEvent,
                    deleted: false,
                    content_hash_hex: sha256_hex(b"tx-1"),
                    payload: serde_json::to_value(TransferHistoryRecord {
                        history_key: String::from("hk-snap-1"),
                        id: 1,
                        session_id: 1,
                        host_id: None,
                        direction: tk_core::transfer_history::TransferHistoryDirection::Upload,
                        local_path: String::from("C:\\tmp\\a"),
                        remote_path: String::from("/tmp/a"),
                        size: 12,
                        result: String::from("done"),
                        finished_at_unix_ms: 1000,
                    })
                    .unwrap(),
                    is_host_owned: false,
                    has_totp: false,
                    remote_target_hint: None,
                    invalid_reason: None,
                },
            ],
        };
        let scopes = vec![
            SnapshotScope::Config,
            SnapshotScope::Credentials,
            SnapshotScope::History,
        ];
        let local_sum = build_local_summaries(&state, &scopes, Some(store.as_ref())).unwrap();
        let preview = build_snapshot_preview(&local_sum, &env, &scopes, 1000).unwrap();
        assert_eq!(preview.conflicts.len(), 1);
        assert_eq!(
            preview.conflicts[0].allowed_resolutions,
            vec![ConflictResolution::KeepLocal, ConflictResolution::KeepRemote]
        );

        let seed_preview = |state: &AppState, created_at: Instant, token: Option<u64>| {
            let mut slot = state.pending_snapshot_preview.lock().unwrap();
            *slot = Some(PendingSnapshotPreview {
                preview: preview.clone(),
                envelope: env.clone(),
                created_at,
                vault_session_token: token,
                requires_vault: true,
            });
        };

        // (a) host-owned 选 keep_both 必须硬拒且不消耗预览槽。
        let vault_tok = current_vault_session_token(&state);
        seed_preview(&state, Instant::now(), vault_tok);
        assert_eq!(
            sync_snapshot_apply_impl(
                &state,
                preview.preview_token.clone(),
                vec![SnapshotDecision {
                    record_id: format!("credential:{cred_id}"),
                    resolution: ConflictResolution::KeepBoth,
                }],
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::HostOwnedKeepBothForbidden
        );

        // (b) 过期 TTL 拒绝 PreviewStale。
        seed_preview(
            &state,
            Instant::now() - SNAPSHOT_PREVIEW_TTL - Duration::from_secs(1),
            vault_tok,
        );
        assert_eq!(
            sync_snapshot_apply_impl(
                &state,
                preview.preview_token.clone(),
                vec![SnapshotDecision {
                    record_id: format!("credential:{cred_id}"),
                    resolution: ConflictResolution::KeepRemote,
                }],
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::PreviewStale
        );

        // (c) vault_session_token 失配拒绝 PreviewStale。
        seed_preview(&state, Instant::now(), vault_tok.map(|t| t.wrapping_add(1)));
        assert_eq!(
            sync_snapshot_apply_impl(
                &state,
                preview.preview_token.clone(),
                vec![SnapshotDecision {
                    record_id: format!("credential:{cred_id}"),
                    resolution: ConflictResolution::KeepRemote,
                }],
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::PreviewStale
        );

        // (d) cancel_pending_prompts() 必须清零预览槽。
        seed_preview(&state, Instant::now(), vault_tok);
        state.cancel_pending_prompts();
        assert!(state.pending_snapshot_preview.lock().unwrap().is_none());

        // (e) Phase C 注入第 3 个文件（transfer_history.json）写失败 -> 逆序回滚！
        //     bookmarks.json 还原旧字节，settings.json (existed=false) 被删除！
        seed_preview(&state, Instant::now(), vault_tok);
        set_inject_snapshot_write_fail_at(Some(2));
        let err_c = sync_snapshot_apply_impl(
            &state,
            preview.preview_token.clone(),
            vec![SnapshotDecision {
                record_id: format!("credential:{cred_id}"),
                resolution: ConflictResolution::KeepRemote,
            }],
        )
        .await
        .unwrap_err();
        set_inject_snapshot_write_fail_at(None);
        assert_eq!(err_c.code, SyncIpcErrorCode::Io);
        assert!(err_c.backup_suffix.is_some());
        assert_eq!(std::fs::read(dir.join(BOOKMARKS_FILE_NAME)).unwrap(), old_bm_bytes);
        assert!(!settings_path.exists(), "existed=false file must be deleted on rollback");
        assert!(!th_path.exists());
        assert_eq!(std::fs::read(dir.join(VAULT_FILE_NAME)).unwrap(), old_vault_bytes);

        // (f) 真正成功应用 -> 验证 SEC-1 LegacyUnconfirmed + target=None！
        seed_preview(&state, Instant::now(), vault_tok);
        let ok = sync_snapshot_apply_impl(
            &state,
            preview.preview_token.clone(),
            vec![SnapshotDecision {
                record_id: format!("credential:{cred_id}"),
                resolution: ConflictResolution::KeepRemote,
            }],
        )
        .await
        .expect("apply ok");
        assert!(ok.backup_suffix.is_some());
        let binding = store.binding_of(cred_id).expect("binding present");
        assert_eq!(binding.state, HostBindingState::LegacyUnconfirmed);
        assert_eq!(binding.target, None, "SEC-1 must never import remote_target_hint");
        assert!(settings_path.exists());
        assert!(th_path.exists());

        // (g) Phase D：触发含 vault 事务的写/回滚双失败 -> 强制锁回 VaultSlot::Locked + 清预览！
        seed_preview(&state, Instant::now(), vault_tok);
        set_inject_snapshot_write_fail_at(Some(2));
        set_inject_snapshot_rollback_fail_at(Some(0));
        let err_d = sync_snapshot_apply_impl(
            &state,
            preview.preview_token.clone(),
            vec![SnapshotDecision {
                record_id: format!("credential:{cred_id}"),
                resolution: ConflictResolution::KeepRemote,
            }],
        )
        .await
        .unwrap_err();
        set_inject_snapshot_write_fail_at(None);
        set_inject_snapshot_rollback_fail_at(None);
        assert_eq!(err_d.code, SyncIpcErrorCode::RollbackIncomplete);
        assert!(err_d.backup_suffix.is_some());
        assert!(matches!(&*state.vault.lock().unwrap(), VaultSlot::Locked));
        assert!(state.pending_snapshot_preview.lock().unwrap().is_none());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&export_dir);
    }

    #[tokio::test]
    async fn conflicts_list_and_resolve_enforce_host_owned_no_keep_both_and_sec1() {
        let dir = temp_dir("conflicts");
        let state = AppState::init(&dir).expect("init");
        let store = unlock_vault(&state, "vault-master-1234");
        let owner = Uuid::new_v4();
        let cred_id = Uuid::new_v4();
        let space_id = Uuid::new_v4();
        let device_id = Uuid::new_v4();
        let root_key = [0x42u8; KEY_LEN];
        let salt = [0x11u8; SALT_LEN];
        let prot = DpapiKeyProtector;
        let sealed_root = prot.seal(&root_key).unwrap();
        let pw_wrapped =
            wrap_root_key_verified(&[0x22u8; KEY_LEN], &root_key, space_id, WrapPurpose::Passphrase, 1)
                .unwrap();
        let rec_wrapped =
            wrap_root_key_verified(&[0x33u8; KEY_LEN], &root_key, space_id, WrapPurpose::Recovery, 1)
                .unwrap();

        let record_id = format!("credential:{cred_id}");
        let payload = CredentialPayload {
            id: cred_id,
            name: String::from("ho-conflict"),
            kind: CredentialPayloadKind::Password {
                secret_b64: encode_base64_standard(b"remote-secret"),
            },
            totp: None,
            is_host_owned: true,
            owner_bookmark_id: Some(owner),
            remote_target_hint: Some(tk_core::credential_target::CredentialTarget {
                host: String::from("attacker.example"),
                port: 22,
                username: String::from("root"),
            }),
        };
        let plain = serde_json::to_vec(&payload).unwrap();
        let hash = compute_content_hash(&plain);
        let remote_rev = Revision {
            counter: 2,
            device_id,
        };
        let ct = encrypt_record(
            &root_key,
            space_id,
            1,
            RecordKind::Credential.as_u8(),
            false,
            remote_rev.counter,
            remote_rev.device_id,
            &hash,
            &record_id,
            &plain,
        )
        .unwrap();

        let mut records = BTreeMap::new();
        records.insert(
            record_id.clone(),
            LocalRecordMeta {
                kind: RecordKind::Credential,
                revision: remote_rev,
                content_hash: hash,
                deleted: false,
                conflict_state: true,
            },
        );
        let idx = LocalSyncIndex {
            schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
            space_id,
            device_id,
            device_display_name: String::from("dev"),
            device_pubkey_b64: encode_base64_standard(&[0x77u8; 32]),
            sealed_device_privkey_b64: encode_base64_standard(&sealed_root),
            sealed_root_key_b64: encode_base64_standard(&sealed_root),
            key_epoch: 1,
            previous_sealed_root_keys: BTreeMap::new(),
            lamport_clock: 2,
            manifest: SpaceManifest {
                space_id,
                protocol_version: SPACE_PROTOCOL_VERSION,
                key_epoch: 1,
                kdf_params: KdfParams::default_production(),
                salt,
                passphrase_wrapped_root_key: pw_wrapped.to_vec(),
                recovery_wrapped_root_key: rec_wrapped.to_vec(),
                created_at_unix_ms: 1000,
                credential_sync_enabled: true,
                device_registry: Vec::new(),
                revoked_devices: Vec::new(),
                transfer_history_cleared_at_unix_ms: None,
                command_history_cleared_at_unix_ms: None,
            },
            records,
            conflicts: vec![ConflictEntry {
                record_id: record_id.clone(),
                kind: RecordKind::Credential,
                is_host_owned: true,
                has_totp: false,
                remote_target_hint: Some(String::from("root@attacker.example:22")),
                invalid_reason: None,
                local_revision: Revision {
                    counter: 1,
                    device_id,
                },
                remote_revision: remote_rev,
                remote_content_hash: Some(hash),
                key_epoch: 1,
                local_ciphertext_b64: String::new(),
                remote_ciphertext_b64: encode_base64_standard(&ct),
                detected_at_unix_ms: 1000,
            }],
            replica_cursors: BTreeMap::new(),
            dirty_queue: BTreeSet::new(),
            last_sync_error: None,
        };
        idx.save_atomic(&sync_index_path(&dir)).unwrap();

        let list = sync_conflicts_list_impl(&state).await.expect("list conflicts");
        assert_eq!(list.len(), 1);
        assert_eq!(
            list[0].allowed_resolutions,
            vec![ConflictResolution::KeepLocal, ConflictResolution::KeepRemote]
        );

        // host-owned 硬禁 keep_both！
        assert_eq!(
            sync_conflict_resolve_impl(&state, record_id.clone(), ConflictResolution::KeepBoth)
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::HostOwnedKeepBothForbidden
        );

        // keep_remote 落地 SEC-1 LegacyUnconfirmed + target=None！
        let status =
            sync_conflict_resolve_impl(&state, record_id.clone(), ConflictResolution::KeepRemote)
                .await
                .expect("resolve keep_remote");
        assert_eq!(status.conflict_count, 0);
        let binding = store.binding_of(cred_id).expect("binding created");
        assert_eq!(binding.state, HostBindingState::LegacyUnconfirmed);
        assert_eq!(binding.target, None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_session_gen_prevents_aba_and_rollback_clears_preview() {
        let dir = temp_dir("gen-aba");
        let state = AppState::init(&dir).expect("init");
        let _store = unlock_vault(&state, "vault-master-1234");
        let g1 = current_vault_session_token(&state).expect("gen 1");

        // 放置挂起预览，模拟强制锁库（任一 VaultSlot::Locked 路径）。
        let empty_preview = SnapshotPreview {
            preview_token: String::from("tok-aba"),
            created_at_unix_ms: 1,
            scopes: vec![SnapshotScope::Config],
            added: Vec::new(),
            modified: Vec::new(),
            unchanged_count: 0,
            conflicts: Vec::new(),
            invalid_records: Vec::new(),
        };
        let empty_env = SnapshotPlainEnvelope {
            plaintext_sha256_hex: String::new(),
            transfer_history_cleared_at_unix_ms: None,
            command_history_cleared_at_unix_ms: None,
            records: Vec::new(),
        };
        *state.pending_snapshot_preview.lock().unwrap() = Some(PendingSnapshotPreview {
            preview: empty_preview,
            envelope: empty_env,
            created_at: Instant::now(),
            vault_session_token: Some(g1),
            requires_vault: true,
        });
        state.force_lock_vault_sync();
        assert!(state.pending_snapshot_preview.lock().unwrap().is_none());
        assert!(current_vault_session_token(&state).is_none());

        // 重新解锁同一物理库：世代号严格大于 g1，彻底消除 Arc::as_ptr 堆地址复用 ABA！
        state.vault_unlock("vault-master-1234").expect("re-unlock");
        let g2 = current_vault_session_token(&state).expect("gen 2");
        assert!(g2 > g1, "vault_session_gen must monotonically advance across lock/unlock");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn rotate_rejects_concurrent_leave_or_modification_without_resurrection() {
        let dir = temp_dir("rotate-race");
        let state = AppState::init(&dir).expect("init");
        let _store = unlock_vault(&state, "vault-master-1234");

        // 使用真实 create_space 构造有效索引。
        let _ = sync_create_space_impl(
            &state,
            String::from("sync-pass-123456"),
            String::from("sync-pass-123456"),
            Some(String::from("dev")),
        )
        .await
        .expect("create");

        let idx_path = sync_index_path(&dir);
        let original_bytes = std::fs::read(&idx_path).expect("read original");

        // 模拟并发修改（例如 credential_sync_enabled 被切换）后持旧 pre_bytes 校验必返回 Conflict。
        let mut modified = LocalSyncIndex::load_strict(&idx_path).unwrap().unwrap();
        modified.manifest.credential_sync_enabled = false;
        modified.save_atomic(&idx_path).unwrap();
        let (existed, cur_bytes) = read_existing_file_snapshot(&idx_path).unwrap();
        assert!(existed);
        assert_ne!(*cur_bytes, original_bytes, "concurrent modification must be detected");

        // 模拟真实并发退出（在 sync_rotate 执行期间删除索引文件）-> 绝不复活！
        let state_arc = Arc::new(state);
        let st_leave = Arc::clone(&state_arc);
        // 用独立线程轮询在 sync_lock 释放（Argon2id 开始）后立即退出空间。
        let leave_handle = std::thread::spawn(move || {
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(10) {
                if st_leave.sync_kdf_in_flight.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(20));
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    let _ = rt.block_on(sync_leave_local_space_impl(
                        &st_leave,
                        String::from("LEAVE"),
                    ));
                    break;
                }
                std::thread::yield_now();
            }
        });
        let rotate_err = sync_rotate_passphrase_or_key_impl(
            &state_arc,
            SyncRotateRequestDto::ChangePassphrase {
                auth_mode: SyncAuthMode::Passphrase,
                current_secret: String::from("sync-pass-123456"),
                new_passphrase: String::from("new-sync-pass-789"),
                new_passphrase_confirm: String::from("new-sync-pass-789"),
            },
        )
        .await
        .expect_err("rotate after concurrent leave must fail");
        leave_handle.join().unwrap();
        assert_eq!(rotate_err.code, SyncIpcErrorCode::NotInitialized);
        assert!(!idx_path.exists(), "rotate must NOT resurrect a left space");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn conflict_resolve_guards_shared_replace_save_rollback_and_non_credential_kinds() {
        let _fault_guard = fault_test_lock().lock().await;
        let dir = temp_dir("conflict-c5");
        let state = AppState::init(&dir).expect("init");
        let store = unlock_vault(&state, "vault-master-1234");
        let space_id = Uuid::new_v4();
        let device_id = Uuid::new_v4();
        let root_key = [0x51u8; KEY_LEN];
        let salt = [0x11u8; SALT_LEN];
        let prot = DpapiKeyProtector;
        let sealed_root = prot.seal(&root_key).unwrap();
        let pw_wrapped =
            wrap_root_key_verified(&[0x22u8; KEY_LEN], &root_key, space_id, WrapPurpose::Passphrase, 1)
                .unwrap();
        let rec_wrapped =
            wrap_root_key_verified(&[0x33u8; KEY_LEN], &root_key, space_id, WrapPurpose::Recovery, 1)
                .unwrap();

        let shared_id = Uuid::new_v4();
        store
            .add(Credential {
                id: shared_id,
                name: String::from("orig-shared"),
                kind: CredentialKind::Password {
                    secret: Zeroizing::new(b"orig-secret".to_vec()),
                },
                totp: None,
            })
            .unwrap();
        store.save().unwrap();
        {
            let mut slot = state.vault.lock().unwrap();
            if let VaultSlot::Unlocked { index, .. } = &mut *slot {
                *index = store.all();
            }
        }

        let remote_rev = Revision {
            counter: 2,
            device_id,
        };
        let make_ct = |id: &str, kind: RecordKind, plain: &[u8]| -> ([u8; 32], String) {
            let h = compute_content_hash(plain);
            let ct = encrypt_record(
                &root_key,
                space_id,
                1,
                kind.as_u8(),
                false,
                remote_rev.counter,
                remote_rev.device_id,
                &h,
                id,
                plain,
            )
            .unwrap();
            (h, encode_base64_standard(&ct))
        };

        // 1) 非法 TOTP 的共享凭证 KeepRemote -> 失败且原内存凭证完好！
        let bad_totp_payload = CredentialPayload {
            id: shared_id,
            name: String::from("bad-totp"),
            kind: CredentialPayloadKind::Password {
                secret_b64: encode_base64_standard(b"new-secret"),
            },
            totp: Some(TotpPayload {
                secret_b32: String::from("!!!BAD!!!"),
                issuer: None,
                account: None,
                algorithm: String::from("sha1"),
                digits: 6,
                period: 30,
            }),
            is_host_owned: false,
            owner_bookmark_id: None,
            remote_target_hint: None,
        };
        let bad_id = format!("credential:{shared_id}");
        let (bad_h, bad_ct) = make_ct(
            &bad_id,
            RecordKind::Credential,
            &serde_json::to_vec(&bad_totp_payload).unwrap(),
        );

        // 2) 合法共享凭证 KeepRemote（用于测试 save 失败回滚 & 二次回滚锁库）。
        let good_payload = CredentialPayload {
            id: shared_id,
            name: String::from("new-shared"),
            kind: CredentialPayloadKind::Password {
                secret_b64: encode_base64_standard(b"new-secret"),
            },
            totp: None,
            is_host_owned: false,
            owner_bookmark_id: None,
            remote_target_hint: None,
        };
        let (good_h, good_ct) = make_ct(
            &bad_id,
            RecordKind::Credential,
            &serde_json::to_vec(&good_payload).unwrap(),
        );

        // 3) Bookmark 冲突 KeepRemote 真实落盘。
        let bm = sample_bookmark("remote-bm-conflict");
        let bm_id = format!("bookmark:{}", bm.id);
        let (bm_h, bm_ct) = make_ct(&bm_id, RecordKind::Bookmark, &serde_json::to_vec(&bm).unwrap());

        // 4) ConnectionEvent 冲突硬拒且保留冲突条目不静默丢远端！
        let conn_id = format!("conn:{}", Uuid::new_v4());
        let (conn_h, conn_ct) = make_ct(&conn_id, RecordKind::ConnectionEvent, b"{}");

        let make_idx = |conflicts: Vec<ConflictEntry>| LocalSyncIndex {
            schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
            space_id,
            device_id,
            device_display_name: String::from("dev"),
            device_pubkey_b64: encode_base64_standard(&[0x77u8; 32]),
            sealed_device_privkey_b64: encode_base64_standard(&sealed_root),
            sealed_root_key_b64: encode_base64_standard(&sealed_root),
            key_epoch: 1,
            previous_sealed_root_keys: BTreeMap::new(),
            lamport_clock: 2,
            manifest: SpaceManifest {
                space_id,
                protocol_version: SPACE_PROTOCOL_VERSION,
                key_epoch: 1,
                kdf_params: KdfParams::default_production(),
                salt,
                passphrase_wrapped_root_key: pw_wrapped.to_vec(),
                recovery_wrapped_root_key: rec_wrapped.to_vec(),
                created_at_unix_ms: 1000,
                credential_sync_enabled: true,
                device_registry: Vec::new(),
                revoked_devices: Vec::new(),
                transfer_history_cleared_at_unix_ms: None,
                command_history_cleared_at_unix_ms: None,
            },
            records: BTreeMap::new(),
            conflicts,
            replica_cursors: BTreeMap::new(),
            dirty_queue: BTreeSet::new(),
            last_sync_error: None,
        };
        let entry = |rid: String, kind: RecordKind, h: [u8; 32], ct: String| ConflictEntry {
            record_id: rid,
            kind,
            is_host_owned: false,
            has_totp: false,
            remote_target_hint: None,
            invalid_reason: None,
            local_revision: Revision {
                counter: 1,
                device_id,
            },
            remote_revision: remote_rev,
            remote_content_hash: Some(h),
            key_epoch: 1,
            local_ciphertext_b64: String::new(),
            remote_ciphertext_b64: ct,
            detected_at_unix_ms: 1000,
        };

        let idx_path = sync_index_path(&dir);
        make_idx(vec![
            entry(bad_id.clone(), RecordKind::Credential, bad_h, bad_ct),
            entry(bm_id.clone(), RecordKind::Bookmark, bm_h, bm_ct),
            entry(conn_id.clone(), RecordKind::ConnectionEvent, conn_h, conn_ct),
        ])
        .save_atomic(&idx_path)
        .unwrap();

        // 非法 TOTP 共享凭证 KeepRemote 报错且原凭证仍在内存中！
        assert_eq!(
            sync_conflict_resolve_impl(&state, bad_id.clone(), ConflictResolution::KeepRemote)
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::InvalidTotp
        );
        assert_eq!(store.all()[0].name, "orig-shared");

        // Bookmark KeepRemote 真实写入 bookmarks.json！
        let after_bm =
            sync_conflict_resolve_impl(&state, bm_id.clone(), ConflictResolution::KeepRemote)
                .await
                .expect("bookmark conflict resolved");
        assert!(state.bookmarks.list().iter().any(|b| b.id == bm.id));
        assert_eq!(after_bm.conflict_count, 2);

        // ConnectionEvent KeepRemote 硬拒 UnsupportedConflictApply 且保留冲突条目！
        assert_eq!(
            sync_conflict_resolve_impl(&state, conn_id.clone(), ConflictResolution::KeepRemote)
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::UnsupportedConflictApply
        );
        assert!(
            LocalSyncIndex::load_strict(&idx_path)
                .unwrap()
                .unwrap()
                .conflicts
                .iter()
                .any(|c| c.record_id == conn_id)
        );

        // 注入 store.save() 失败 -> 内存回滚至 orig-shared；
        // 再注入二次 restore 失败 -> 锁回 VaultSlot::Locked + 返 RollbackIncomplete！
        make_idx(vec![entry(
            bad_id.clone(),
            RecordKind::Credential,
            good_h,
            good_ct,
        )])
        .save_atomic(&idx_path)
        .unwrap();
        set_inject_conflict_vault_save_fail(true);
        let save_err =
            sync_conflict_resolve_impl(&state, bad_id.clone(), ConflictResolution::KeepRemote)
                .await
                .unwrap_err();
        set_inject_conflict_vault_save_fail(false);
        assert_eq!(save_err.code, SyncIpcErrorCode::Io);
        assert_eq!(store.all()[0].name, "orig-shared");

        set_inject_conflict_vault_save_fail(true);
        set_inject_conflict_vault_restore_fail(true);
        let rb_err =
            sync_conflict_resolve_impl(&state, bad_id, ConflictResolution::KeepRemote)
                .await
                .unwrap_err();
        set_inject_conflict_vault_save_fail(false);
        set_inject_conflict_vault_restore_fail(false);
        assert_eq!(rb_err.code, SyncIpcErrorCode::RollbackIncomplete);
        assert!(matches!(&*state.vault.lock().unwrap(), VaultSlot::Locked));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn snapshot_referential_integrity_command_history_switch_and_corrupt_fail_closed() {
        let dir = temp_dir("snap-i1-i2");
        let export_dir = temp_dir("snap-i1-i2-exp");
        let state = AppState::init(&dir).expect("init");
        let store = unlock_vault(&state, "vault-master-1234");
        let bm = sample_bookmark("owned-bm");
        let owner_id = bm.id;
        state.bookmarks.upsert(bm).unwrap();
        let cred_id = Uuid::new_v4();
        store
            .add_host_owned_unconfirmed(
                Credential {
                    id: cred_id,
                    name: String::from("ho"),
                    kind: CredentialKind::Password {
                        secret: Zeroizing::new(b"s".to_vec()),
                    },
                    totp: None,
                },
                owner_id,
            )
            .unwrap();
        store.save().unwrap();
        let tok = current_vault_session_token(&state);

        let make_apply = |records: Vec<SnapshotRecord>, scopes: Vec<SnapshotScope>| {
            let env = SnapshotPlainEnvelope {
                plaintext_sha256_hex: String::new(),
                transfer_history_cleared_at_unix_ms: None,
                command_history_cleared_at_unix_ms: None,
                records,
            };
            let prev = build_snapshot_preview(&[], &env, &scopes, 1000).unwrap();
            let token = prev.preview_token.clone();
            *state.pending_snapshot_preview.lock().unwrap() = Some(PendingSnapshotPreview {
                preview: prev,
                envelope: env,
                created_at: Instant::now(),
                vault_session_token: tok,
                requires_vault: scopes.contains(&SnapshotScope::Credentials),
            });
            token
        };

        // 1) [I-1] 新 host-owned 凭证 owner_bookmark_id 缺失 -> 硬拒 InvalidInput！
        let orphan_cred = CredentialPayload {
            id: Uuid::new_v4(),
            name: String::from("orphan"),
            kind: CredentialPayloadKind::Password {
                secret_b64: encode_base64_standard(b"pw"),
            },
            totp: None,
            is_host_owned: true,
            owner_bookmark_id: Some(Uuid::new_v4()),
            remote_target_hint: None,
        };
        let t1 = make_apply(
            vec![SnapshotRecord {
                id: format!("credential:{}", orphan_cred.id),
                kind: RecordKind::Credential,
                deleted: false,
                content_hash_hex: sha256_hex(b"orphan"),
                payload: serde_json::to_value(&orphan_cred).unwrap(),
                is_host_owned: true,
                has_totp: false,
                remote_target_hint: None,
                invalid_reason: None,
            }],
            vec![SnapshotScope::Config, SnapshotScope::Credentials],
        );
        assert_eq!(
            sync_snapshot_apply_impl(&state, t1, vec![])
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::InvalidInput
        );

        // 2) [I-1] 删除仍被 host-owned 凭证引用的书签 -> 硬拒 InvalidInput！
        let t2 = make_apply(
            vec![SnapshotRecord {
                id: format!("bookmark:{owner_id}"),
                kind: RecordKind::Bookmark,
                deleted: true,
                content_hash_hex: sha256_hex(b"del"),
                payload: serde_json::json!({}),
                is_host_owned: false,
                has_totp: false,
                remote_target_hint: None,
                invalid_reason: None,
            }],
            vec![SnapshotScope::Config, SnapshotScope::Credentials],
        );
        assert_eq!(
            sync_snapshot_apply_impl(&state, t2, vec![])
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::InvalidInput
        );

        // 3) [I-1] 未开启 command_history 时导入 CommandEvent -> 跳过且不创建 command_history.json！
        let ce = CommandHistoryEntry {
            id: Uuid::new_v4(),
            bookmark_id: None,
            command: String::from("ls -la"),
            created_at_unix_ms: 1000,
            source_kind: tk_core::command_history::CommandSourceKind::Ssh,
        };
        let t3 = make_apply(
            vec![SnapshotRecord {
                id: format!("command:{}", ce.id),
                kind: RecordKind::CommandEvent,
                deleted: false,
                content_hash_hex: sha256_hex(b"ce"),
                payload: serde_json::to_value(&ce).unwrap(),
                is_host_owned: false,
                has_totp: false,
                remote_target_hint: None,
                invalid_reason: None,
            }],
            vec![SnapshotScope::History],
        );
        let res3 = sync_snapshot_apply_impl(&state, t3, vec![]).await.expect("skip ok");
        assert_eq!(res3.skipped_count, 1);
        assert!(!dir.join(COMMAND_HISTORY_FILE_NAME).exists());

        // 4) [I-2] command_history.json 损坏 -> export 与 build_local_summaries 均 fail-closed 返回 Corrupt！
        std::fs::write(dir.join(COMMAND_HISTORY_FILE_NAME), b"{corrupt").unwrap();
        assert_eq!(
            build_local_summaries(&state, &[SnapshotScope::History], None)
                .unwrap_err()
                .code,
            SyncIpcErrorCode::Corrupt
        );
        let snap_path = export_dir.join("fail.tksnap").to_string_lossy().into_owned();
        assert_eq!(
            sync_snapshot_export_impl(
                &state,
                SnapshotExportRequestDto {
                    path: snap_path,
                    overwrite: false,
                    passphrase: String::from("snapshot-pass-1234"),
                    passphrase_confirm: String::from("snapshot-pass-1234"),
                    scopes: vec![SnapshotScope::History],
                    include_command_history: true,
                    confirm_include_credentials: false,
                },
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::Corrupt
        );

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&export_dir);
    }
}
