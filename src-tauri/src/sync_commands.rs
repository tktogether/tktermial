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
use tk_core::sync::engine::{
    self, PendingPushItem, PulledRecord, PushedRecordInfo, RemoteSpaceManifestIssue,
    ReplicaOverlapStatus, SyncEngineError, SyncRoundInput, SyncRoundOutput, SyncRunOutcomeStatus,
};
use tk_core::sync::gist::{GistAdapter, GistAdapterConfig, run_gist_sync_round};
use tk_core::sync::merge::{
    CredentialPayload, CredentialPayloadKind, MergeError, MergeInputRecord, MergeOutcome,
    TotpPayload, allowed_resolutions_for, apply_imported_host_owned_credential, merge_record,
    should_accept_transfer_event, validate_conflict_resolution,
};
use tk_core::sync::model::{
    ConflictEntry, ConflictResolution, DeviceEntry, DeviceId, DeviceReplicaFingerprints,
    LOCAL_SYNC_INDEX_FILE_NAME, LOCAL_SYNC_INDEX_SCHEMA_VERSION, LocalRecordMeta, LocalSyncIndex,
    LocalSyncIndexLoadState, MAX_MAN_ENVELOPE_BYTES, PerReplicaSyncState, RecordId, RecordKind,
    Revision, SPACE_PROTOCOL_VERSION, SpaceManifest, SyncModelError, compute_content_hash,
    decode_base64_standard, decode_manifest_envelope, decode_manifest_envelope_base64,
    decode_manifest_header, encode_base64_standard, encode_manifest_envelope,
};
use tk_core::sync::replicas::{
    DEFAULT_GITHUB_GIST_API_BASE_URL, GistReplicaConfig, ReplicaAuthMode, ReplicaBackendConfig,
    ReplicaCredentials, ReplicaEntry, ReplicaStoreError, S3ReplicaConfig, SYNC_REPLICAS_FILE_NAME,
    SyncReplicasLoadState, SyncReplicasStore, WebDavReplicaConfig,
    default_replica_credential_protector, validate_gist_id, validate_gist_token,
    validate_s3_credential_field,
};
use tk_core::sync::s3::{
    S3Adapter, S3AdapterConfig, bucket_contains_dot, validate_s3_bucket, validate_s3_region,
};
use tk_core::sync::scheduler::{
    ReplicaCapabilities, ReplicaKind, SyncAdapterError, SyncReplicaAdapter,
};
use tk_core::sync::webdav::{
    WebDavAdapter, WebDavAdapterConfig, normalize_path_prefix, validate_endpoint_url,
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
    // Phase 2a 云端副本与同步编排固定短语错误码（零 URL/凭据/正文回显）
    Network,
    Auth,
    Permission,
    RateLimited,
    Tls,
    ClockSkew,
    Unsupported,
    KeyEpochUpgradeRequired,
    EpochRollback,
    DeviceRevoked,
    ReplicaNotFound,
    ReplicaKindUnsupported,
    MissingCredentials,
    PublicGistRejected,
    Aborted,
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
            Self::Network => "sync network error",
            Self::Auth => "sync authentication failed",
            Self::Permission => "sync permission denied",
            Self::RateLimited => "sync rate limited; try again later",
            Self::Tls => "tls verification or https policy failed",
            Self::ClockSkew => "system clock is skewed; check system time and retry",
            Self::Unsupported => "unsupported remote policy or operation",
            Self::KeyEpochUpgradeRequired => "remote key epoch is newer; update keys or rejoin space",
            Self::EpochRollback => "remote key epoch rollback rejected",
            Self::DeviceRevoked => "this device has been revoked from the sync space",
            Self::ReplicaNotFound => "sync replica not found",
            Self::ReplicaKindUnsupported => "replica kind is not supported in this release",
            Self::MissingCredentials => "credentials are required for the selected auth mode",
            Self::PublicGistRejected => "public gist is rejected for privacy; use a secret gist",
            Self::Aborted => "sync aborted",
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
            SyncCryptoError::UnsupportedVersion => SyncIpcErrorCode::UnsupportedVersion,
            SyncCryptoError::AeadFailed => SyncIpcErrorCode::BadCredentials,
            _ => SyncIpcErrorCode::Internal,
        };
        Self::new(code)
    }
}

impl From<ReplicaStoreError> for SyncIpcError {
    fn from(err: ReplicaStoreError) -> Self {
        let code = match err {
            ReplicaStoreError::Corrupt => SyncIpcErrorCode::Corrupt,
            ReplicaStoreError::UnsupportedVersion => SyncIpcErrorCode::UnsupportedVersion,
            ReplicaStoreError::PayloadTooLarge => SyncIpcErrorCode::PayloadTooLarge,
            ReplicaStoreError::ReparsePoint => SyncIpcErrorCode::ReparsePoint,
            ReplicaStoreError::InvalidConfig | ReplicaStoreError::CredentialMismatch => {
                SyncIpcErrorCode::InvalidInput
            }
            ReplicaStoreError::KeyProtectorUnavailable => SyncIpcErrorCode::KeyProtectorUnavailable,
            ReplicaStoreError::Crypto => SyncIpcErrorCode::KeyProtectorFailed,
            ReplicaStoreError::Io => SyncIpcErrorCode::Io,
        };
        Self::new(code)
    }
}

impl From<SyncAdapterError> for SyncIpcError {
    fn from(err: SyncAdapterError) -> Self {
        let code = match err {
            SyncAdapterError::Network => SyncIpcErrorCode::Network,
            SyncAdapterError::Auth => SyncIpcErrorCode::Auth,
            SyncAdapterError::Permission => SyncIpcErrorCode::Permission,
            SyncAdapterError::RateLimited => SyncIpcErrorCode::RateLimited,
            SyncAdapterError::Conflict => SyncIpcErrorCode::Conflict,
            SyncAdapterError::NotFound => SyncIpcErrorCode::ReplicaNotFound,
            SyncAdapterError::Corrupt => SyncIpcErrorCode::Corrupt,
            SyncAdapterError::Tls => SyncIpcErrorCode::Tls,
            SyncAdapterError::ClockSkew => SyncIpcErrorCode::ClockSkew,
            SyncAdapterError::Unsupported => SyncIpcErrorCode::Unsupported,
            SyncAdapterError::PublicGistRejected => SyncIpcErrorCode::PublicGistRejected,
            SyncAdapterError::PayloadTooLarge => SyncIpcErrorCode::PayloadTooLarge,
        };
        Self::new(code)
    }
}

impl From<SyncEngineError> for SyncIpcError {
    fn from(err: SyncEngineError) -> Self {
        let code = match err {
            SyncEngineError::EpochRollback => SyncIpcErrorCode::EpochRollback,
            SyncEngineError::UnsupportedVersion => SyncIpcErrorCode::UnsupportedVersion,
            SyncEngineError::DeviceRevoked => SyncIpcErrorCode::DeviceRevoked,
            SyncEngineError::KeyEpochMismatch => SyncIpcErrorCode::KeyEpochUpgradeRequired,
            SyncEngineError::InvalidRecordEnvelope
            | SyncEngineError::InvalidRecordPath
            | SyncEngineError::SpaceMismatch
            | SyncEngineError::ManifestReplay
            | SyncEngineError::ManifestFork
            | SyncEngineError::ContentHashMismatch
            | SyncEngineError::Corrupt => SyncIpcErrorCode::Corrupt,
            SyncEngineError::Crypto => SyncIpcErrorCode::DecryptFailed,
            SyncEngineError::Model => SyncIpcErrorCode::InvalidInput,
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

/// Phase 2a 同步运行单飞守卫（Drop 自动复位 `abort` 与 `in_flight`，防 panic 卡死 `Busy`）。
pub struct SyncRunGuard {
    in_flight: Arc<AtomicBool>,
    abort: Arc<AtomicBool>,
}

impl Drop for SyncRunGuard {
    fn drop(&mut self) {
        self.abort.store(false, Ordering::Release);
        self.in_flight.store(false, Ordering::Release);
    }
}

pub(crate) fn try_acquire_sync_run(
    in_flight: &Arc<AtomicBool>,
    abort: &Arc<AtomicBool>,
) -> Result<SyncRunGuard, SyncIpcError> {
    in_flight
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .map(|_| {
            abort.store(false, Ordering::Release);
            SyncRunGuard {
                in_flight: Arc::clone(in_flight),
                abort: Arc::clone(abort),
            }
        })
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Busy))
}

/// 检查是否存在进行中的同步任务（用于与空间管理/副本配置写互斥返回 `Busy`）。
pub(crate) fn ensure_sync_not_running(state: &AppState) -> Result<(), SyncIpcError> {
    if state.sync_run_in_flight.load(Ordering::Acquire) {
        return Err(SyncIpcError::new(SyncIpcErrorCode::Busy));
    }
    Ok(())
}

/// 同步调度器状态（Phase 2a，纯内存叶子短锁状态）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncSchedulerStatusDto {
    #[default]
    Idle,
    Syncing,
    PartialSuccess,
    Failed,
    WaitingNetwork,
    VaultLocked,
    Paused,
}

/// `AppState::sync_runtime_state` 叶子短锁结构（绝不存 URL/凭据/明文记录体）。
#[derive(Clone, Debug)]
pub struct SyncRuntimeState {
    pub status: SyncSchedulerStatusDto,
    pub last_run_at_unix_ms: Option<i64>,
    pub last_error_code: Option<String>,
    pub remote_space_issue: RemoteSpaceManifestIssue,
    pub overlap_status: ReplicaOverlapStatus,
    pub last_redacted_summary: Option<String>,
    pub last_pushed_count: usize,
    pub last_pulled_count: usize,
    pub last_failed_count: usize,
    pub last_uncommitted_uploaded_count: usize,
    pub vault_locked_skipped_credentials: bool,
    pub credential_sync_remote_override: bool,
}

impl Default for SyncRuntimeState {
    fn default() -> Self {
        Self {
            status: SyncSchedulerStatusDto::Idle,
            last_run_at_unix_ms: None,
            last_error_code: None,
            remote_space_issue: RemoteSpaceManifestIssue::None,
            overlap_status: ReplicaOverlapStatus::Ok,
            last_redacted_summary: None,
            last_pushed_count: 0,
            last_pulled_count: 0,
            last_failed_count: 0,
            last_uncommitted_uploaded_count: 0,
            vault_locked_skipped_credentials: false,
            credential_sync_remote_override: false,
        }
    }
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
    pub remote_deleted: bool,
    pub local_deleted: bool,
    pub local_revision_counter: u64,
    pub remote_revision_counter: u64,
    pub detected_at_unix_ms: i64,
}

// —— Phase 2a 副本与同步编排 DTO（全部脱敏、零凭据回显） ——

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReplicaDto {
    pub id: String,
    pub display_name: String,
    pub kind: ReplicaKind,
    pub enabled: bool,
    pub endpoint_url: String,
    pub path_prefix: String,
    pub auth_mode: ReplicaAuthMode,
    pub allow_insecure_http_loopback: bool,
    pub has_credentials: bool,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub bucket: Option<String>,
    #[serde(default)]
    pub path_style: bool,
    #[serde(default)]
    pub has_session_token: bool,
    #[serde(default)]
    pub bucket_contains_dot: bool,
    #[serde(default)]
    pub gist_id: Option<String>,
    pub fingerprint: String,
    pub last_sync_at_unix_ms: Option<i64>,
    pub last_error_code: Option<String>,
    pub last_capabilities: Option<ReplicaCapabilities>,
    pub created_at_unix_ms: i64,
    pub updated_at_unix_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReplicasListDto {
    pub load_state: SyncReplicasLoadState,
    pub unsupported_version: Option<String>,
    pub paused: bool,
    pub sync_running: bool,
    pub scheduler_status: SyncSchedulerStatusDto,
    pub replica_config_epoch: u64,
    pub overlap_status: ReplicaOverlapStatus,
    pub remote_space_issue: RemoteSpaceManifestIssue,
    pub last_run_at_unix_ms: Option<i64>,
    pub last_error_code: Option<String>,
    pub last_redacted_summary: Option<String>,
    pub last_pushed_count: usize,
    pub last_pulled_count: usize,
    pub last_failed_count: usize,
    pub last_uncommitted_uploaded_count: usize,
    pub vault_locked_skipped_credentials: bool,
    pub credential_sync_remote_override: bool,
    pub replicas: Vec<SyncReplicaDto>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReplicaUpsertRequestDto {
    #[serde(default)]
    pub id: Option<String>,
    pub display_name: String,
    pub kind: ReplicaKind,
    pub enabled: bool,
    pub endpoint_url: String,
    #[serde(default)]
    pub path_prefix: String,
    #[serde(default)]
    pub auth_mode: ReplicaAuthMode,
    #[serde(default)]
    pub allow_insecure_http_loopback: bool,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub bucket: Option<String>,
    #[serde(default)]
    pub path_style: Option<bool>,
    #[serde(default)]
    pub access_key_id: Option<String>,
    #[serde(default)]
    pub secret_access_key: Option<String>,
    #[serde(default)]
    pub session_token: Option<String>,
    #[serde(default)]
    pub clear_session_token: bool,
    #[serde(default)]
    pub gist_id: Option<String>,
    #[serde(default)]
    pub access_token: Option<String>,
}

impl fmt::Debug for SyncReplicaUpsertRequestDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncReplicaUpsertRequestDto")
            .field("id", &self.id)
            .field("display_name", &self.display_name)
            .field("kind", &self.kind)
            .field("enabled", &self.enabled)
            .field("auth_mode", &self.auth_mode)
            .field("allow_insecure_http_loopback", &self.allow_insecure_http_loopback)
            .field("has_username", &self.username.as_deref().is_some_and(|s| !s.is_empty()))
            .field("has_password", &self.password.as_deref().is_some_and(|s| !s.is_empty()))
            .field("region", &self.region)
            .field("bucket", &self.bucket)
            .field("path_style", &self.path_style)
            .field("has_access_key_id", &self.access_key_id.as_deref().is_some_and(|s| !s.is_empty()))
            .field("has_secret_access_key", &self.secret_access_key.as_deref().is_some_and(|s| !s.is_empty()))
            .field("has_session_token", &self.session_token.as_deref().is_some_and(|s| !s.is_empty()))
            .field("clear_session_token", &self.clear_session_token)
            .field("has_gist_id", &self.gist_id.as_deref().is_some_and(|s| !s.trim().is_empty()))
            .field("has_access_token", &self.access_token.as_deref().is_some_and(|s| !s.is_empty()))
            .finish()
    }
}

impl Drop for SyncReplicaUpsertRequestDto {
    fn drop(&mut self) {
        use zeroize::Zeroize as _;
        if let Some(u) = &mut self.username {
            u.zeroize();
        }
        if let Some(p) = &mut self.password {
            p.zeroize();
        }
        if let Some(ak) = &mut self.access_key_id {
            ak.zeroize();
        }
        if let Some(sk) = &mut self.secret_access_key {
            sk.zeroize();
        }
        if let Some(tok) = &mut self.session_token {
            tok.zeroize();
        }
        if let Some(tok) = &mut self.access_token {
            tok.zeroize();
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReplicaTestRequestDto {
    #[serde(default)]
    pub replica_id: Option<String>,
    #[serde(default)]
    pub kind: Option<ReplicaKind>,
    #[serde(default)]
    pub endpoint_url: Option<String>,
    #[serde(default)]
    pub path_prefix: Option<String>,
    #[serde(default)]
    pub auth_mode: Option<ReplicaAuthMode>,
    #[serde(default)]
    pub allow_insecure_http_loopback: Option<bool>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub bucket: Option<String>,
    #[serde(default)]
    pub path_style: Option<bool>,
    #[serde(default)]
    pub access_key_id: Option<String>,
    #[serde(default)]
    pub secret_access_key: Option<String>,
    #[serde(default)]
    pub session_token: Option<String>,
    #[serde(default)]
    pub clear_session_token: bool,
    #[serde(default)]
    pub gist_id: Option<String>,
    #[serde(default)]
    pub access_token: Option<String>,
}

impl fmt::Debug for SyncReplicaTestRequestDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncReplicaTestRequestDto")
            .field("replica_id", &self.replica_id)
            .field("kind", &self.kind)
            .field("has_inline_endpoint", &self.endpoint_url.is_some())
            .field("auth_mode", &self.auth_mode)
            .field("allow_insecure_http_loopback", &self.allow_insecure_http_loopback)
            .field("has_username", &self.username.as_deref().is_some_and(|s| !s.is_empty()))
            .field("has_password", &self.password.as_deref().is_some_and(|s| !s.is_empty()))
            .field("region", &self.region)
            .field("bucket", &self.bucket)
            .field("path_style", &self.path_style)
            .field("has_access_key_id", &self.access_key_id.as_deref().is_some_and(|s| !s.is_empty()))
            .field("has_secret_access_key", &self.secret_access_key.as_deref().is_some_and(|s| !s.is_empty()))
            .field("has_session_token", &self.session_token.as_deref().is_some_and(|s| !s.is_empty()))
            .field("clear_session_token", &self.clear_session_token)
            .field("has_gist_id", &self.gist_id.as_deref().is_some_and(|s| !s.trim().is_empty()))
            .field("has_access_token", &self.access_token.as_deref().is_some_and(|s| !s.is_empty()))
            .finish()
    }
}

impl Drop for SyncReplicaTestRequestDto {
    fn drop(&mut self) {
        use zeroize::Zeroize as _;
        if let Some(u) = &mut self.username {
            u.zeroize();
        }
        if let Some(p) = &mut self.password {
            p.zeroize();
        }
        if let Some(ak) = &mut self.access_key_id {
            ak.zeroize();
        }
        if let Some(sk) = &mut self.secret_access_key {
            sk.zeroize();
        }
        if let Some(tok) = &mut self.session_token {
            tok.zeroize();
        }
        if let Some(tok) = &mut self.access_token {
            tok.zeroize();
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReplicaProbeDto {
    pub reachable: bool,
    pub has_space_manifest: bool,
    pub capabilities: Option<ReplicaCapabilities>,
    pub error_code: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReplicaRunSummaryDto {
    pub replica_id: String,
    pub kind: ReplicaKind,
    pub status: SyncRunOutcomeStatus,
    pub pushed_count: usize,
    pub pulled_count: usize,
    pub failed_count: usize,
    pub missing_or_corrupt_count: usize,
    pub missing_device_count: usize,
    pub uncommitted_uploaded_count: usize,
    pub manifest_uploaded: bool,
    pub error_code: Option<String>,
    pub remote_space_issue: RemoteSpaceManifestIssue,
    pub redacted_summary: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRunResultDto {
    pub status: SyncSchedulerStatusDto,
    pub replica_results: Vec<SyncReplicaRunSummaryDto>,
    pub pushed_count: usize,
    pub pulled_count: usize,
    pub conflict_count: usize,
    pub failed_count: usize,
    pub missing_or_corrupt_count: usize,
    pub missing_device_count: usize,
    pub uncommitted_uploaded_count: usize,
    pub vault_locked_skipped_credentials: bool,
    pub credential_sync_remote_override: bool,
    pub overlap_status: ReplicaOverlapStatus,
    pub remote_space_issue: RemoteSpaceManifestIssue,
    pub error_code: Option<String>,
    pub redacted_summary: String,
}

// —— Helpers ——

pub(crate) fn now_unix_ms_i64() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub(crate) fn now_unix_ms_u128() -> u128 {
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

pub(crate) fn sync_index_path(data_dir: &Path) -> PathBuf {
    data_dir.join(LOCAL_SYNC_INDEX_FILE_NAME)
}

pub(crate) fn sync_replicas_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SYNC_REPLICAS_FILE_NAME)
}

fn replica_entry_to_dto(entry: &ReplicaEntry) -> SyncReplicaDto {
    let (
        endpoint_url,
        path_prefix,
        auth_mode,
        allow_insecure_http_loopback,
        region,
        bucket,
        path_style,
        has_session_token,
        bucket_contains_dot_flag,
        gist_id,
    ) = match &entry.config {
        ReplicaBackendConfig::WebDav(cfg) => (
            cfg.endpoint_url.clone(),
            cfg.path_prefix.clone(),
            cfg.auth_mode,
            cfg.allow_insecure_http_loopback,
            None,
            None,
            false,
            false,
            false,
            None,
        ),
        ReplicaBackendConfig::S3(cfg) => (
            cfg.endpoint_url.clone(),
            cfg.path_prefix.clone(),
            ReplicaAuthMode::None,
            cfg.allow_insecure_http_loopback,
            Some(cfg.region.clone()),
            Some(cfg.bucket.clone()),
            cfg.path_style,
            entry.has_credentials() && cfg.has_session_token,
            bucket_contains_dot(&cfg.bucket),
            None,
        ),
        ReplicaBackendConfig::Gist(cfg) => (
            cfg.api_base_url
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| String::from(DEFAULT_GITHUB_GIST_API_BASE_URL)),
            String::new(),
            ReplicaAuthMode::None,
            cfg.allow_insecure_http_loopback,
            None,
            None,
            false,
            false,
            false,
            cfg.gist_id.clone(),
        ),
    };
    SyncReplicaDto {
        id: entry.id.clone(),
        display_name: entry.display_name.clone(),
        kind: entry.kind(),
        enabled: entry.enabled,
        endpoint_url,
        path_prefix,
        auth_mode,
        allow_insecure_http_loopback,
        has_credentials: entry.has_credentials(),
        region,
        bucket,
        path_style,
        has_session_token,
        bucket_contains_dot: bucket_contains_dot_flag,
        gist_id,
        fingerprint: entry.fingerprint(),
        last_sync_at_unix_ms: entry.last_sync_at_unix_ms,
        last_error_code: entry.last_error_code.clone(),
        last_capabilities: entry.last_capabilities.clone(),
        created_at_unix_ms: entry.created_at_unix_ms,
        updated_at_unix_ms: entry.updated_at_unix_ms,
    }
}

fn compute_overlap_from_store_and_index(
    store: &SyncReplicasStore,
    idx: Option<&LocalSyncIndex>,
) -> ReplicaOverlapStatus {
    let Some(idx) = idx else {
        return ReplicaOverlapStatus::Ok;
    };
    let local_fps = store.local_fingerprints();
    engine::detect_replica_overlap(
        &local_fps.auto,
        &local_fps.delayed,
        &idx.remote_device_fingerprints,
        &idx.monotone_revoked_devices,
    )
}

fn bump_memory_replica_config_epoch(state: &AppState, store_epoch: u64) -> u64 {
    let cur = state.replica_config_epoch.load(Ordering::Acquire);
    let next = cur.max(store_epoch).saturating_add(1);
    state.replica_config_epoch.store(next, Ordering::Release);
    next
}

pub(crate) fn current_effective_replica_config_epoch(
    state: &AppState,
    store_epoch: u64,
    idx_epoch: u64,
) -> u64 {
    state
        .replica_config_epoch
        .load(Ordering::Acquire)
        .max(store_epoch)
        .max(idx_epoch)
}

fn build_replicas_list_dto(
    state: &AppState,
    loaded: &tk_core::sync::replicas::SyncReplicasLoadResult,
    idx: Option<&LocalSyncIndex>,
) -> SyncReplicasListDto {
    let rt = state
        .sync_runtime_state
        .lock()
        .expect("sync runtime state poisoned")
        .clone();
    let sync_running = state.sync_run_in_flight.load(Ordering::Acquire);
    let (paused, store_epoch, overlap_status, replicas) = match &loaded.store {
        Some(store) => (
            store.paused,
            store.replica_config_epoch,
            compute_overlap_from_store_and_index(store, idx),
            store.replicas.iter().map(replica_entry_to_dto).collect(),
        ),
        None => (false, 0, rt.overlap_status, Vec::new()),
    };
    let scheduler_status = if sync_running {
        SyncSchedulerStatusDto::Syncing
    } else if paused {
        SyncSchedulerStatusDto::Paused
    } else {
        rt.status
    };
    let replica_config_epoch = current_effective_replica_config_epoch(
        state,
        store_epoch,
        idx.map(|i| i.replica_config_epoch).unwrap_or(0),
    );
    SyncReplicasListDto {
        load_state: loaded.state,
        unsupported_version: loaded.unsupported_version.clone(),
        paused,
        sync_running,
        scheduler_status,
        replica_config_epoch,
        overlap_status,
        remote_space_issue: rt.remote_space_issue,
        last_run_at_unix_ms: rt.last_run_at_unix_ms,
        last_error_code: rt.last_error_code,
        last_redacted_summary: rt.last_redacted_summary,
        last_pushed_count: rt.last_pushed_count,
        last_pulled_count: rt.last_pulled_count,
        last_failed_count: rt.last_failed_count,
        last_uncommitted_uploaded_count: rt.last_uncommitted_uploaded_count,
        vault_locked_skipped_credentials: rt.vault_locked_skipped_credentials,
        credential_sync_remote_override: rt.credential_sync_remote_override,
        replicas,
    }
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

pub(crate) fn load_index_required(path: &Path) -> Result<LocalSyncIndex, SyncIpcError> {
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

pub(crate) fn is_reset_confirm_valid(input: &str) -> bool {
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

pub(crate) fn unseal_root_key_for_epoch(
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

pub(crate) fn apply_setting_value(file: &mut SettingsFile, key: &str, value: &serde_json::Value) -> bool {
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

pub(crate) fn ensure_settings_load_ok(state: SettingsLoadState) -> Result<(), SyncIpcError> {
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

pub(crate) fn ensure_transfer_history_load_ok(state: TransferHistoryLoadState) -> Result<(), SyncIpcError> {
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

pub(crate) fn ensure_command_history_load_ok(state: CommandHistoryLoadState) -> Result<(), SyncIpcError> {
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

pub(crate) fn read_existing_file_snapshot(path: &Path) -> Result<(bool, Zeroizing<Vec<u8>>), SyncIpcError> {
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
    ensure_sync_not_running(state)?;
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
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            replica_config_epoch: 0,
            replica_states: BTreeMap::new(),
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
    ensure_sync_not_running(state)?;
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
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            replica_config_epoch: 0,
            replica_states: BTreeMap::new(),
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
    ensure_sync_not_running(state)?;
    let _sync_guard = state.sync_lock.lock().await;
    ensure_sync_not_running(state)?;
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
    ensure_sync_not_running(state)?;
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
    ensure_sync_not_running(state)?;
    let _sync_guard = state.sync_lock.lock().await;
    ensure_sync_not_running(state)?;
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
    ensure_sync_not_running(state)?;
    if !is_leave_confirm_valid(&confirmation) {
        return Err(SyncIpcError::new(SyncIpcErrorCode::ConfirmationMismatch));
    }
    let _sync_guard = state.sync_lock.lock().await;
    ensure_sync_not_running(state)?;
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
    ensure_sync_not_running(state)?;
    if !is_reset_confirm_valid(&confirmation) {
        return Err(SyncIpcError::new(SyncIpcErrorCode::ConfirmationMismatch));
    }
    let _sync_guard = state.sync_lock.lock().await;
    ensure_sync_not_running(state)?;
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
    ensure_sync_not_running(state)?;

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
    ensure_sync_not_running(state)?;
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
            .map(|c| {
                let mut allowed_resolutions = allowed_resolutions_for(c.kind, c.is_host_owned);
                if c.remote_deleted {
                    allowed_resolutions.retain(|r| *r != ConflictResolution::KeepBoth);
                }
                SyncConflictDto {
                    record_id: c.record_id,
                    kind: c.kind,
                    is_host_owned: c.is_host_owned,
                    allowed_resolutions,
                    has_totp: c.has_totp,
                    remote_target_hint: c.remote_target_hint,
                    invalid_reason: c.invalid_reason,
                    remote_deleted: c.remote_deleted,
                    local_deleted: c.local_deleted,
                    local_revision_counter: c.local_revision.counter,
                    remote_revision_counter: c.remote_revision.counter,
                    detected_at_unix_ms: c.detected_at_unix_ms,
                }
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
    ensure_sync_not_running(state)?;
    // [C-5] 严格全序持异步锁，将全部阻塞 I/O 与业务落盘放进同一次 spawn_blocking 并全程持 gate.write()。
    let _sync_guard = state.sync_lock.lock().await;
    let _settings_guard = state.settings_lock.lock().await;
    let _th_guard = state.transfer_history_lock.lock().await;
    let _ch_guard = state.command_history_lock.lock().await;
    ensure_sync_not_running(state)?;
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
            // 墓碑冲突严禁 keep_both（Setting 严禁墓碑）。
            if entry.remote_deleted {
                if entry.kind == RecordKind::Setting {
                    return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                }
                if resolution == ConflictResolution::KeepBoth {
                    return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                }
            }

            let mut resolved_remote_hash: Option<[u8; 32]> = None;
            let mut resolved_remote_deleted = false;
            if matches!(
                resolution,
                ConflictResolution::KeepRemote | ConflictResolution::KeepBoth
            ) {
                // [C-5] 必须使用冲突条目自身的 remote_content_hash（绝不回退 idx.records 本地哈希！）。
                let remote_hash = entry
                    .remote_content_hash
                    .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
                resolved_remote_hash = Some(remote_hash);
                resolved_remote_deleted = entry.remote_deleted;
                let root_key = unseal_root_key_for_epoch(&idx, entry.key_epoch)?;
                let sealed = decode_base64_standard(&entry.remote_ciphertext_b64)
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
                let plain = decrypt_record(
                    &root_key,
                    idx.space_id,
                    entry.key_epoch,
                    entry.kind.as_u8(),
                    entry.remote_deleted,
                    entry.remote_revision.counter,
                    entry.remote_revision.device_id,
                    &remote_hash,
                    &entry.record_id,
                    &sealed,
                )?;

                if entry.remote_deleted {
                    // F-PROTO-4：墓碑冲突仅应用远端删除，严禁将墓碑载荷当作业务 JSON 反序列化！
                    match entry.kind {
                        RecordKind::Bookmark => {
                            let bm_id = entry
                                .record_id
                                .strip_prefix("bookmark:")
                                .and_then(|s| Uuid::parse_str(s).ok())
                                .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
                            // SEC-1：若仍被 host-owned 凭证绑定引用，硬拒删除避免孤儿凭证。
                            let has_owner_ref = {
                                let slot = vault_arc.lock().expect("vault slot poisoned");
                                match &*slot {
                                    VaultSlot::Unlocked { store, .. } => store
                                        .bindings_snapshot()
                                        .values()
                                        .any(|b| b.owner_bookmark_id == bm_id),
                                    VaultSlot::Missing => false,
                                    VaultSlot::Locked => {
                                        return Err(SyncIpcError::new(SyncIpcErrorCode::VaultLocked));
                                    }
                                }
                            };
                            if has_owner_ref {
                                return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                            }
                            bookmarks
                                .delete(bm_id)
                                .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
                        }
                        RecordKind::Group => {
                            let grp_id = entry
                                .record_id
                                .strip_prefix("group:")
                                .and_then(|s| Uuid::parse_str(s).ok())
                                .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
                            groups
                                .delete(grp_id)
                                .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
                        }
                        RecordKind::Credential => {
                            let cred_id = entry
                                .record_id
                                .strip_prefix("credential:")
                                .and_then(|s| Uuid::parse_str(s).ok())
                                .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
                            let store = {
                                let slot = vault_arc.lock().expect("vault slot poisoned");
                                match &*slot {
                                    VaultSlot::Unlocked { store, .. } => Arc::clone(store),
                                    VaultSlot::Missing | VaultSlot::Locked => {
                                        return Err(SyncIpcError::new(SyncIpcErrorCode::VaultLocked));
                                    }
                                }
                            };
                            let (prev_creds, prev_bindings, prev_owned) = store.document_snapshot();
                            let mut next_creds = prev_creds.clone();
                            next_creds.retain(|c| c.id != cred_id);
                            let mut next_bindings = prev_bindings.clone();
                            next_bindings.remove(&cred_id);
                            let mut next_owned = prev_owned.clone();
                            next_owned.remove(&cred_id);
                            store
                                .restore_document(next_creds, next_bindings, next_owned)
                                .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                            if let Err(save_err) = save_vault_for_conflict(&store) {
                                if restore_vault_for_conflict(
                                    &store,
                                    prev_creds.clone(),
                                    prev_bindings,
                                    prev_owned,
                                )
                                .is_err()
                                {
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
                        RecordKind::TransferEvent => {
                            let hkey = entry
                                .record_id
                                .strip_prefix("transfer:")
                                .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
                            let th_path = data_dir.join(TRANSFER_HISTORY_FILE_NAME);
                            let th_loaded = transfer_history::load(&th_path);
                            ensure_transfer_history_load_ok(th_loaded.state)?;
                            let mut file = th_loaded.file;
                            let removed_meta = file
                                .records
                                .iter()
                                .find(|r| r.history_key == hkey)
                                .map(|r| (r.id, r.finished_at_unix_ms));
                            file.records.retain(|r| r.history_key != hkey);
                            let (tid, finished_at) =
                                removed_meta.unwrap_or((0, now_unix_ms_u128() as u64));
                            if !file.tombstones.iter().any(|t| t.history_key == hkey) {
                                file.tombstones.push(
                                    tk_core::transfer_history::TransferHistoryTombstone {
                                        history_key: hkey.to_string(),
                                        id: tid,
                                        finished_at_unix_ms: finished_at,
                                    },
                                );
                            }
                            let bytes = serde_json::to_vec_pretty(&file)
                                .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
                            write_bytes_atomic(&th_path, &bytes)
                                .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
                        }
                        RecordKind::CommandEvent => {
                            let ce_id = entry
                                .record_id
                                .strip_prefix("command:")
                                .and_then(|s| Uuid::parse_str(s).ok())
                                .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
                            let ch_path = data_dir.join(COMMAND_HISTORY_FILE_NAME);
                            let ch_loaded = command_history::load(&ch_path);
                            ensure_command_history_load_ok(ch_loaded.state)?;
                            if matches!(ch_loaded.state, CommandHistoryLoadState::Ok) {
                                let mut file = ch_loaded.file;
                                file.entries.retain(|e| e.id != ce_id);
                                if !file.tombstones.iter().any(|t| t.id == ce_id) {
                                    file.tombstones.push(
                                        tk_core::command_history::CommandHistoryTombstone {
                                            id: ce_id,
                                            deleted_at_unix_ms: now_unix_ms_u128() as u64,
                                        },
                                    );
                                }
                                let bytes = Zeroizing::new(
                                    serde_json::to_vec_pretty(&file)
                                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
                                );
                                write_bytes_atomic(&ch_path, &bytes)
                                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
                            }
                        }
                        RecordKind::Setting => {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                        }
                        RecordKind::ConnectionEvent => {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::UnsupportedConflictApply));
                        }
                    }
                } else {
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
            }

            idx.conflicts.remove(pos);
            let next_rev = idx.next_revision();
            if resolved_remote_deleted
                && let Some(rh) = resolved_remote_hash
            {
                idx.records.insert(
                    record_id.clone(),
                    LocalRecordMeta {
                        kind: entry.kind,
                        revision: next_rev,
                        content_hash: rh,
                        deleted: true,
                        conflict_state: false,
                    },
                );
            }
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

// —— Phase 2a Live DB 采集、8 条副本/同步编排核心实现 ——

pub(crate) struct LiveRecordState {
    pub(crate) kind: RecordKind,
    pub(crate) content_hash: [u8; 32],
    pub(crate) plaintext: Zeroizing<Vec<u8>>,
    pub(crate) is_host_owned: bool,
    pub(crate) has_totp: bool,
    pub(crate) remote_target_hint: Option<String>,
}

pub(crate) fn is_setting_default(values: &tk_core::settings::SettingsValues, key: &str) -> bool {
    let def = tk_core::settings::SettingsValues::default();
    match key {
        "theme" => values.theme == def.theme,
        "cursor_highlight" => values.cursor_highlight == def.cursor_highlight,
        "terminal_cursor_blink" => values.terminal_cursor_blink == def.terminal_cursor_blink,
        "transfer_verify_sha256" => values.transfer_verify_sha256 == def.transfer_verify_sha256,
        "transfer_history_retention_days" => {
            values.transfer_history_retention_days == def.transfer_history_retention_days
        }
        "transfer_history_retention_count" => {
            values.transfer_history_retention_count == def.transfer_history_retention_count
        }
        _ => false,
    }
}

/// 远端 `Setting` 时间戳允许的最大未来时钟偏差（5 分钟）。
const MAX_SETTING_CLOCK_SKEW_MS: u64 = 5 * 60 * 1000;

pub(crate) fn clamp_remote_setting_ts(remote_updated_at_unix_ms: i64, now_ms: u64) -> u64 {
    let raw = u64::try_from(remote_updated_at_unix_ms).unwrap_or(0);
    raw.min(now_ms.saturating_add(MAX_SETTING_CLOCK_SKEW_MS))
}

/// 确定性 `Setting` 本地比较版本：
/// - `is_unindexed == true`：无时间戳（未修改或迁移默认值）确定性 `AcceptRemote`；有时间戳则按 LWW 比较（含用户显式改回默认值）；
/// - `is_unindexed == false`：远端时间戳明显超前（超过 `now + 5m`）时回退 Lamport `fallback_rev`，绝不让异常未来时钟压制本地正常新修改；
///   其余仅在并发同代 `counter` 或本地存在并发显式修改时采用 LWW 比较，防止退化为随机 UUID 掷硬币。
#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_setting_local_revision(
    key: &str,
    settings_field_updated_at: &BTreeMap<String, u64>,
    remote_rev: Revision,
    remote_updated_at_unix_ms: i64,
    idx_device_id: DeviceId,
    is_unindexed: bool,
    local_edited: bool,
    now_ms: u64,
    fallback_rev: Revision,
) -> Revision {
    let local_ts_opt = settings_field_updated_at.get(key).copied();
    let raw_remote_ts = u64::try_from(remote_updated_at_unix_ms).unwrap_or(0);
    let max_allowed_ts = now_ms.saturating_add(MAX_SETTING_CLOCK_SKEW_MS);
    let remote_is_future_skewed = raw_remote_ts > max_allowed_ts;
    let remote_ts = raw_remote_ts.min(max_allowed_ts);

    if is_unindexed {
        let Some(local_ts) = local_ts_opt else {
            return Revision {
                counter: 0,
                device_id: idx_device_id,
            };
        };
        if local_ts < remote_ts {
            Revision {
                counter: 0,
                device_id: idx_device_id,
            }
        } else if local_ts > remote_ts {
            Revision {
                counter: remote_rev.counter.saturating_add(1),
                device_id: idx_device_id,
            }
        } else {
            Revision {
                counter: remote_rev.counter,
                device_id: idx_device_id,
            }
        }
    } else if remote_is_future_skewed {
        fallback_rev
    } else if (remote_rev.counter == fallback_rev.counter || local_edited)
        && let Some(local_ts) = local_ts_opt
    {
        if local_ts < remote_ts {
            Revision {
                counter: 0,
                device_id: idx_device_id,
            }
        } else if local_ts > remote_ts {
            Revision {
                counter: remote_rev.counter.saturating_add(1),
                device_id: idx_device_id,
            }
        } else {
            fallback_rev
        }
    } else {
        fallback_rev
    }
}

pub(crate) struct LiveRecordsSnapshot {
    pub(crate) records: Vec<engine::LocalLiveRecord>,
    pub(crate) map: BTreeMap<RecordId, LiveRecordState>,
    pub(crate) command_sync_active: bool,
    pub(crate) settings_field_updated_at: BTreeMap<String, u64>,
    pub(crate) settings_values: tk_core::settings::SettingsValues,
}

pub(crate) fn collect_live_records_snapshot(
    state: &AppState,
    vault_store: Option<&tk_core::credentials::CredentialStore>,
    include_credentials: bool,
) -> Result<LiveRecordsSnapshot, SyncIpcError> {
    collect_live_records_snapshot_parts(
        &state.data_dir,
        &state.bookmarks,
        &state.groups,
        vault_store,
        include_credentials,
    )
}

pub(crate) fn collect_live_records_snapshot_parts(
    data_dir: &Path,
    bookmarks: &tk_core::store::BookmarkStore,
    groups: &tk_core::store::GroupStore,
    vault_store: Option<&tk_core::credentials::CredentialStore>,
    include_credentials: bool,
) -> Result<LiveRecordsSnapshot, SyncIpcError> {
    let now_ms = now_unix_ms_i64();
    let mut live_vec = Vec::new();
    let mut live_map: BTreeMap<RecordId, LiveRecordState> = BTreeMap::new();

    for bm in bookmarks.list() {
        let id = format!("bookmark:{}", bm.id);
        let raw = Zeroizing::new(
            serde_json::to_vec(&bm).map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
        );
        let hash = compute_content_hash(&raw);
        live_vec.push(engine::LocalLiveRecord {
            id: id.clone(),
            kind: RecordKind::Bookmark,
            content_hash: hash,
            plaintext: raw.clone(),
            updated_at_unix_ms: now_ms,
        });
        live_map.insert(
            id,
            LiveRecordState {
                kind: RecordKind::Bookmark,
                content_hash: hash,
                plaintext: raw,
                is_host_owned: false,
                has_totp: false,
                remote_target_hint: None,
            },
        );
    }

    for grp in groups.list() {
        let id = format!("group:{}", grp.id);
        let raw = Zeroizing::new(
            serde_json::to_vec(&grp).map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
        );
        let hash = compute_content_hash(&raw);
        live_vec.push(engine::LocalLiveRecord {
            id: id.clone(),
            kind: RecordKind::Group,
            content_hash: hash,
            plaintext: raw.clone(),
            updated_at_unix_ms: now_ms,
        });
        live_map.insert(
            id,
            LiveRecordState {
                kind: RecordKind::Group,
                content_hash: hash,
                plaintext: raw,
                is_host_owned: false,
                has_totp: false,
                remote_target_hint: None,
            },
        );
    }

    let s_res = settings::load(&data_dir.join(SETTINGS_FILE_NAME));
    ensure_settings_load_ok(s_res.state)?;
    let settings_field_updated_at = s_res.file.field_updated_at_unix_ms.clone();
    let settings_values = s_res.file.values.clone();
    for key in SYNCABLE_SETTING_KEYS {
        let val = setting_value_json(&s_res.file, key);
        let raw = Zeroizing::new(
            serde_json::to_vec(&val).map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
        );
        let id = format!("setting:{key}");
        let hash = compute_content_hash(&raw);
        let updated_at_unix_ms = s_res
            .file
            .field_updated_at_unix_ms
            .get(*key)
            .copied()
            .and_then(|ts| i64::try_from(ts).ok())
            .unwrap_or(now_ms);
        live_vec.push(engine::LocalLiveRecord {
            id: id.clone(),
            kind: RecordKind::Setting,
            content_hash: hash,
            plaintext: raw.clone(),
            updated_at_unix_ms,
        });
        live_map.insert(
            id,
            LiveRecordState {
                kind: RecordKind::Setting,
                content_hash: hash,
                plaintext: raw,
                is_host_owned: false,
                has_totp: false,
                remote_target_hint: None,
            },
        );
    }

    let th_res = transfer_history::load(&data_dir.join(TRANSFER_HISTORY_FILE_NAME));
    ensure_transfer_history_load_ok(th_res.state)?;
    for rec in th_res.file.records {
        let id = format!("transfer:{}", rec.history_key);
        let raw = Zeroizing::new(
            serde_json::to_vec(&rec).map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
        );
        let hash = compute_content_hash(&raw);
        live_vec.push(engine::LocalLiveRecord {
            id: id.clone(),
            kind: RecordKind::TransferEvent,
            content_hash: hash,
            plaintext: raw.clone(),
            updated_at_unix_ms: rec.finished_at_unix_ms as i64,
        });
        live_map.insert(
            id,
            LiveRecordState {
                kind: RecordKind::TransferEvent,
                content_hash: hash,
                plaintext: raw,
                is_host_owned: false,
                has_totp: false,
                remote_target_hint: None,
            },
        );
    }

    let ch_res = command_history::load(&data_dir.join(COMMAND_HISTORY_FILE_NAME));
    ensure_command_history_load_ok(ch_res.state)?;
    let command_sync_active = matches!(ch_res.state, CommandHistoryLoadState::Ok)
        && ch_res.file.config.enabled
        && ch_res.file.config.sync_enabled;
    if command_sync_active {
        for entry in ch_res.file.entries {
            if is_sensitive_command(&entry.command) {
                continue;
            }
            let id = format!("command:{}", entry.id);
            let raw = Zeroizing::new(
                serde_json::to_vec(&entry)
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
            );
            let hash = compute_content_hash(&raw);
            live_vec.push(engine::LocalLiveRecord {
                id: id.clone(),
                kind: RecordKind::CommandEvent,
                content_hash: hash,
                plaintext: raw.clone(),
                updated_at_unix_ms: entry.created_at_unix_ms as i64,
            });
            live_map.insert(
                id,
                LiveRecordState {
                    kind: RecordKind::CommandEvent,
                    content_hash: hash,
                    plaintext: raw,
                    is_host_owned: false,
                    has_totp: false,
                    remote_target_hint: None,
                },
            );
        }
    }

    if include_credentials
        && let Some(store) = vault_store
    {
        for cred in store.all() {
            let cp = credential_to_payload(&cred, store)?;
            let raw = Zeroizing::new(
                serde_json::to_vec(&cp)
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
            );
            let hint = cp
                .remote_target_hint
                .as_ref()
                .map(|t| format!("{}@{}:{}", t.username, t.host, t.port));
            let id = format!("credential:{}", cred.id);
            let hash = compute_content_hash(&raw);
            live_vec.push(engine::LocalLiveRecord {
                id: id.clone(),
                kind: RecordKind::Credential,
                content_hash: hash,
                plaintext: raw.clone(),
                updated_at_unix_ms: now_ms,
            });
            live_map.insert(
                id,
                LiveRecordState {
                    kind: RecordKind::Credential,
                    content_hash: hash,
                    plaintext: raw,
                    is_host_owned: cp.is_host_owned,
                    has_totp: cp.totp.is_some(),
                    remote_target_hint: hint,
                },
            );
        }
    }

    Ok(LiveRecordsSnapshot {
        records: live_vec,
        map: live_map,
        command_sync_active,
        settings_field_updated_at,
        settings_values,
    })
}

/// 校验 S3 配置字段（与 `S3Adapter::new` 保持同源规则）。
fn validate_s3_config_fields(
    endpoint_url: &str,
    raw_region: &str,
    raw_bucket: &str,
    path_style: bool,
    allow_insecure_http_loopback: bool,
) -> Result<(String, String), SyncIpcError> {
    let (base_url, normalized_host, is_loopback_http) =
        validate_endpoint_url(endpoint_url, allow_insecure_http_loopback)?;
    if is_loopback_http && !path_style {
        return Err(SyncIpcError::new(SyncIpcErrorCode::Unsupported));
    }
    if !path_style {
        if normalized_host.parse::<std::net::IpAddr>().is_ok() {
            return Err(SyncIpcError::new(SyncIpcErrorCode::Unsupported));
        }
        let path = base_url.path();
        if !path.is_empty() && path != "/" {
            return Err(SyncIpcError::new(SyncIpcErrorCode::Unsupported));
        }
    }
    let region = validate_s3_region(raw_region)?;
    let bucket = validate_s3_bucket(raw_bucket, path_style)?;
    Ok((region, bucket))
}

struct ExtractedS3Credentials {
    full_creds: Option<ReplicaCredentials>,
    session_token_update: Option<Zeroizing<String>>,
    clear_session_token: bool,
}

/// 提取并校验 S3 凭据字段（拒绝控制字符、>4096B、半填 AK/SK、同时设置新 token 与清除 token）。
fn extract_s3_credentials(
    raw_ak: Option<&str>,
    raw_sk: Option<&str>,
    raw_tok: Option<&str>,
    clear_session_token: bool,
) -> Result<ExtractedS3Credentials, SyncIpcError> {
    let ak_str = raw_ak.unwrap_or("");
    let sk_str = raw_sk.unwrap_or("");
    let tok_str = raw_tok.unwrap_or("");
    validate_s3_credential_field(ak_str, true)
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
    validate_s3_credential_field(sk_str, true)
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
    validate_s3_credential_field(tok_str, true)
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;

    let ak_trimmed = ak_str.trim();
    let has_ak = !ak_trimmed.is_empty();
    let sk_trimmed = sk_str.trim();
    let has_sk = !sk_trimmed.is_empty();
    let tok_trimmed = tok_str.trim();
    let has_tok = !tok_trimmed.is_empty();

    if clear_session_token && has_tok {
        return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
    }
    if has_ak != has_sk {
        return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
    }
    if has_ak && has_sk {
        Ok(ExtractedS3Credentials {
            full_creds: Some(ReplicaCredentials::S3 {
                access_key_id: Zeroizing::new(ak_trimmed.to_string()),
                secret_access_key: Zeroizing::new(sk_trimmed.to_string()),
                session_token: if has_tok {
                    Some(Zeroizing::new(tok_trimmed.to_string()))
                } else {
                    None
                },
            }),
            session_token_update: None,
            clear_session_token: false,
        })
    } else {
        Ok(ExtractedS3Credentials {
            full_creds: None,
            session_token_update: if has_tok {
                Some(Zeroizing::new(tok_trimmed.to_string()))
            } else {
                None
            },
            clear_session_token,
        })
    }
}

pub(crate) fn unseal_device_keypair(index: &LocalSyncIndex) -> Result<DeviceKeypair, SyncIpcError> {
    let sealed = decode_base64_standard(&index.sealed_device_privkey_b64)
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Corrupt))?;
    let protector = platform_protector();
    let plain = protector.unseal(&sealed)?;
    DeviceKeypair::from_pkcs8(&plain).map_err(Into::into)
}

fn sanitize_replica_display_name(raw: &str) -> Result<String, SyncIpcError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
    }
    Ok(trimmed.chars().take(64).collect())
}

fn normalize_gist_api_base_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        String::from(DEFAULT_GITHUB_GIST_API_BASE_URL)
    } else {
        trimmed.to_string()
    }
}

fn same_normalized_origin(a: &str, allow_lo_a: bool, b: &str, allow_lo_b: bool) -> bool {
    let Ok((ua, ha, _)) = validate_endpoint_url(a, allow_lo_a) else {
        return false;
    };
    let Ok((ub, hb, _)) = validate_endpoint_url(b, allow_lo_b) else {
        return false;
    };
    ua.scheme().eq_ignore_ascii_case(ub.scheme())
        && ha == hb
        && ua.port_or_known_default() == ub.port_or_known_default()
}

pub(crate) fn format_target_hint(cp: &CredentialPayload) -> Option<String> {
    cp.remote_target_hint
        .as_ref()
        .map(|t| format!("{}@{}:{}", t.username, t.host, t.port))
}

fn record_is_still_matching_live(
    pushed: &PushedRecordInfo,
    live_map: &BTreeMap<RecordId, LiveRecordState>,
) -> bool {
    match live_map.get(&pushed.id) {
        Some(live) => !pushed.deleted && live.kind == pushed.kind && live.content_hash == pushed.content_hash,
        None => pushed.deleted,
    }
}

pub(crate) async fn sync_replicas_list_impl(
    state: &AppState,
) -> Result<SyncReplicasListDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let rep_path = sync_replicas_path(&state.data_dir);
    let idx_path = sync_index_path(&state.data_dir);
    let (loaded, idx_opt) = tokio::task::spawn_blocking(move || {
        let rep = SyncReplicasStore::load(&rep_path);
        let idx = LocalSyncIndex::load(&idx_path).index;
        (rep, idx)
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(build_replicas_list_dto(state, &loaded, idx_opt.as_ref()))
}

pub(crate) async fn sync_replica_upsert_impl(
    state: &AppState,
    request: SyncReplicaUpsertRequestDto,
) -> Result<SyncReplicaDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    ensure_sync_not_running(state)?;
    if !matches!(
        request.kind,
        ReplicaKind::WebDav | ReplicaKind::S3 | ReplicaKind::Gist
    ) {
        return Err(SyncIpcError::new(SyncIpcErrorCode::ReplicaKindUnsupported));
    }
    let kind = request.kind;
    let display_name = sanitize_replica_display_name(&request.display_name)?;
    let endpoint_url = request.endpoint_url.trim().to_string();
    let path_prefix = if kind == ReplicaKind::Gist {
        String::new()
    } else {
        normalize_path_prefix(&request.path_prefix)?
    };
    let allow_insecure_http_loopback = request.allow_insecure_http_loopback;
    let enabled = request.enabled;
    let req_id = request.id.clone().filter(|s| !s.trim().is_empty());

    // 严格按 request.kind 分支校验与提取凭据（严禁 S3 / Gist 走 auth_mode == None 分支！）。
    enum PreparedUpsertBackend {
        WebDav {
            auth_mode: ReplicaAuthMode,
            provided_creds: Option<ReplicaCredentials>,
        },
        S3 {
            region: String,
            bucket: String,
            path_style: bool,
            extracted: ExtractedS3Credentials,
        },
        Gist {
            api_base_url: String,
            gist_id: String,
            provided_token: Option<Zeroizing<String>>,
        },
    }

    let prepared_backend = match kind {
        ReplicaKind::WebDav => {
            let _ = validate_endpoint_url(&endpoint_url, allow_insecure_http_loopback)?;
            let auth_mode = request.auth_mode;
            let provided_creds: Option<ReplicaCredentials> = if auth_mode == ReplicaAuthMode::None {
                None
            } else {
                let u = request.username.as_deref().unwrap_or("").trim();
                let p = request.password.as_deref().unwrap_or("");
                if !u.is_empty() && !p.is_empty() {
                    Some(ReplicaCredentials::WebDav {
                        username: Zeroizing::new(u.to_string()),
                        password: Zeroizing::new(p.to_string()),
                    })
                } else if u.is_empty() != p.is_empty() {
                    // 仅填了用户名或仅填了密码视为无效输入（避免半残凭据）。
                    return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                } else {
                    None
                }
            };
            PreparedUpsertBackend::WebDav {
                auth_mode,
                provided_creds,
            }
        }
        ReplicaKind::S3 => {
            let path_style = request.path_style.unwrap_or(false);
            let raw_region = request.region.as_deref().unwrap_or("");
            let raw_bucket = request.bucket.as_deref().unwrap_or("").trim();
            let (region, bucket) = validate_s3_config_fields(
                &endpoint_url,
                raw_region,
                raw_bucket,
                path_style,
                allow_insecure_http_loopback,
            )?;
            let extracted = extract_s3_credentials(
                request.access_key_id.as_deref(),
                request.secret_access_key.as_deref(),
                request.session_token.as_deref(),
                request.clear_session_token,
            )?;
            PreparedUpsertBackend::S3 {
                region,
                bucket,
                path_style,
                extracted,
            }
        }
        ReplicaKind::Gist => {
            let api_base_url = normalize_gist_api_base_url(&endpoint_url);
            let _ = validate_endpoint_url(&api_base_url, allow_insecure_http_loopback)?;
            let raw_gist_id = request.gist_id.as_deref().unwrap_or("");
            let gist_id = validate_gist_id(raw_gist_id)?;
            let provided_token = match request.access_token.as_deref() {
                Some(raw) if !raw.is_empty() => {
                    validate_gist_token(raw)?;
                    Some(Zeroizing::new(raw.to_string()))
                }
                _ => None,
            };
            PreparedUpsertBackend::Gist {
                api_base_url,
                gist_id,
                provided_token,
            }
        }
        ReplicaKind::Lan => {
            return Err(SyncIpcError::new(SyncIpcErrorCode::ReplicaKindUnsupported));
        }
    };
    drop(request);

    let _sync_guard = state.sync_lock.lock().await;
    ensure_sync_not_running(state)?;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let rep_path = sync_replicas_path(&state.data_dir);
    let idx_path = sync_index_path(&state.data_dir);
    let mem_epoch = state.replica_config_epoch.load(Ordering::Acquire);
    let (dto, new_epoch) = tokio::task::spawn_blocking(
        move || -> Result<(SyncReplicaDto, u64), SyncIpcError> {
            let mut store = SyncReplicasStore::load_or_default_strict(&rep_path)?;
            let protector = default_replica_credential_protector();
            let now = now_unix_ms_i64();

            let mut reset_replica_state_id: Option<String> = None;
            let dto = if let Some(target_id) = req_id {
                let Some(entry) = store.replicas.iter_mut().find(|r| r.id == target_id) else {
                    return Err(SyncIpcError::new(SyncIpcErrorCode::ReplicaNotFound));
                };
                if entry.kind() != kind {
                    return Err(SyncIpcError::new(SyncIpcErrorCode::ReplicaKindUnsupported));
                }
                match prepared_backend {
                    PreparedUpsertBackend::WebDav {
                        auth_mode,
                        provided_creds,
                    } => {
                        let (old_endpoint, old_prefix, old_allow_lo) = match &entry.config {
                            ReplicaBackendConfig::WebDav(wd) => (
                                wd.endpoint_url.as_str(),
                                wd.path_prefix.as_str(),
                                wd.allow_insecure_http_loopback,
                            ),
                            _ => ("", "", false),
                        };
                        let origin_changed = !same_normalized_origin(
                            old_endpoint,
                            old_allow_lo,
                            &endpoint_url,
                            allow_insecure_http_loopback,
                        );
                        let target_changed = origin_changed
                            || old_endpoint.trim_end_matches('/') != endpoint_url.trim_end_matches('/')
                            || old_prefix != path_prefix;
                        // [I-3] 跨源编辑副本且 auth_mode != None 时若未重填新凭据，严禁静默保留旧站 DPAPI 凭据！
                        if origin_changed
                            && auth_mode != ReplicaAuthMode::None
                            && provided_creds.is_none()
                        {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        }
                        entry.display_name = display_name;
                        entry.enabled = enabled;
                        entry.config = ReplicaBackendConfig::WebDav(WebDavReplicaConfig {
                            endpoint_url,
                            path_prefix,
                            auth_mode,
                            allow_insecure_http_loopback,
                        });
                        entry.apply_credentials_update(
                            provided_creds.as_ref(),
                            protector.as_ref(),
                        )?;
                        if matches!(auth_mode, ReplicaAuthMode::Basic | ReplicaAuthMode::Digest)
                            && !entry.has_credentials()
                        {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        }
                        if target_changed {
                            reset_replica_state_id = Some(entry.id.clone());
                        }
                    }
                    PreparedUpsertBackend::S3 {
                        region,
                        bucket,
                        path_style,
                        extracted,
                    } => {
                        let (
                            old_endpoint,
                            old_prefix,
                            old_region,
                            old_bucket,
                            old_path_style,
                            old_allow_lo,
                            old_has_session_token,
                        ) = match &entry.config {
                            ReplicaBackendConfig::S3(s3) => (
                                s3.endpoint_url.as_str(),
                                s3.path_prefix.as_str(),
                                s3.region.as_str(),
                                s3.bucket.as_str(),
                                s3.path_style,
                                s3.allow_insecure_http_loopback,
                                s3.has_session_token,
                            ),
                            _ => ("", "", "", "", false, false, false),
                        };
                        let origin_changed = !same_normalized_origin(
                            old_endpoint,
                            old_allow_lo,
                            &endpoint_url,
                            allow_insecure_http_loopback,
                        );
                        let bucket_changed = old_bucket != bucket;
                        let region_changed = !old_region.eq_ignore_ascii_case(&region);
                        let path_style_changed = old_path_style != path_style;
                        let cred_scope_changed = origin_changed
                            || bucket_changed
                            || region_changed
                            || path_style_changed;
                        let target_changed = cred_scope_changed
                            || old_endpoint.trim_end_matches('/') != endpoint_url.trim_end_matches('/')
                            || old_prefix != path_prefix
                            || old_allow_lo != allow_insecure_http_loopback;

                        // F-7: 跨源 / 换 bucket / 换 region / 换 path_style 任一变更且未重填完整 AK+SK，
                        // 严禁解封/外发/保留旧 DPAPI 凭据！
                        if cred_scope_changed && extracted.full_creds.is_none() {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        }

                        // 在修改 entry.config 前先解封处理仅变更/清除 session_token 的情况。
                        let replacement_creds = if extracted.full_creds.is_some() {
                            extracted.full_creds
                        } else if extracted.clear_session_token {
                            match entry.unseal_credentials(protector.as_ref())? {
                                Some(ReplicaCredentials::S3 {
                                    access_key_id,
                                    secret_access_key,
                                    ..
                                }) => Some(ReplicaCredentials::S3 {
                                    access_key_id,
                                    secret_access_key,
                                    session_token: None,
                                }),
                                _ => {
                                    return Err(SyncIpcError::new(
                                        SyncIpcErrorCode::MissingCredentials,
                                    ));
                                }
                            }
                        } else if let Some(new_tok) = extracted.session_token_update {
                            match entry.unseal_credentials(protector.as_ref())? {
                                Some(ReplicaCredentials::S3 {
                                    access_key_id,
                                    secret_access_key,
                                    ..
                                }) => Some(ReplicaCredentials::S3 {
                                    access_key_id,
                                    secret_access_key,
                                    session_token: Some(new_tok),
                                }),
                                _ => {
                                    return Err(SyncIpcError::new(
                                        SyncIpcErrorCode::MissingCredentials,
                                    ));
                                }
                            }
                        } else {
                            None
                        };

                        entry.display_name = display_name;
                        entry.enabled = enabled;
                        entry.config = ReplicaBackendConfig::S3(S3ReplicaConfig {
                            endpoint_url,
                            region,
                            bucket,
                            path_prefix,
                            path_style,
                            allow_insecure_http_loopback,
                            has_session_token: old_has_session_token,
                        });
                        entry.apply_credentials_update(
                            replacement_creds.as_ref(),
                            protector.as_ref(),
                        )?;
                        drop(replacement_creds);
                        if !entry.has_credentials() {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        }
                        if target_changed {
                            reset_replica_state_id = Some(entry.id.clone());
                        }
                    }
                    PreparedUpsertBackend::Gist {
                        api_base_url,
                        gist_id,
                        provided_token,
                    } => {
                        let (old_api_base, old_gist_id, old_allow_lo) = match &entry.config {
                            ReplicaBackendConfig::Gist(g) => (
                                g.api_base_url
                                    .as_deref()
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or(DEFAULT_GITHUB_GIST_API_BASE_URL),
                                g.gist_id.as_deref().unwrap_or(""),
                                g.allow_insecure_http_loopback,
                            ),
                            _ => (DEFAULT_GITHUB_GIST_API_BASE_URL, "", false),
                        };
                        let origin_changed = !same_normalized_origin(
                            old_api_base,
                            old_allow_lo,
                            &api_base_url,
                            allow_insecure_http_loopback,
                        );
                        let gist_id_changed = !old_gist_id.eq_ignore_ascii_case(&gist_id);
                        let allow_lo_changed = old_allow_lo != allow_insecure_http_loopback;
                        let cred_scope_changed =
                            origin_changed || gist_id_changed || allow_lo_changed;
                        let target_changed = cred_scope_changed
                            || old_api_base.trim_end_matches('/')
                                != api_base_url.trim_end_matches('/');

                        // F-4: 换 origin / 换 gist_id / 换 allow_insecure_http_loopback 任一变更
                        // 且未提供新 PAT，严禁解封/外发/保留旧 DPAPI PAT！
                        if cred_scope_changed && provided_token.is_none() {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        }

                        let replacement_creds =
                            provided_token.map(|tok| ReplicaCredentials::Gist { access_token: tok });

                        entry.display_name = display_name;
                        entry.enabled = enabled;
                        entry.config = ReplicaBackendConfig::Gist(GistReplicaConfig {
                            gist_id: Some(gist_id),
                            api_base_url: Some(api_base_url),
                            allow_insecure_http_loopback,
                        });
                        entry.apply_credentials_update(
                            replacement_creds.as_ref(),
                            protector.as_ref(),
                        )?;
                        drop(replacement_creds);
                        if !entry.has_credentials() {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        }
                        if target_changed {
                            reset_replica_state_id = Some(entry.id.clone());
                        }
                    }
                }
                entry.updated_at_unix_ms = now;
                replica_entry_to_dto(entry)
            } else {
                let entry = match prepared_backend {
                    PreparedUpsertBackend::WebDav {
                        auth_mode,
                        provided_creds,
                    } => {
                        if matches!(auth_mode, ReplicaAuthMode::Basic | ReplicaAuthMode::Digest)
                            && provided_creds.is_none()
                        {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        }
                        let mut e = ReplicaEntry {
                            id: SyncReplicasStore::new_replica_id(),
                            display_name,
                            enabled,
                            config: ReplicaBackendConfig::WebDav(WebDavReplicaConfig {
                                endpoint_url,
                                path_prefix,
                                auth_mode,
                                allow_insecure_http_loopback,
                            }),
                            sealed_credentials_b64: None,
                            last_sync_at_unix_ms: None,
                            last_error_code: None,
                            last_capabilities: None,
                            created_at_unix_ms: now,
                            updated_at_unix_ms: now,
                        };
                        e.apply_credentials_update(provided_creds.as_ref(), protector.as_ref())?;
                        e
                    }
                    PreparedUpsertBackend::S3 {
                        region,
                        bucket,
                        path_style,
                        extracted,
                    } => {
                        let Some(full_creds) = extracted.full_creds else {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        };
                        let mut e = ReplicaEntry {
                            id: SyncReplicasStore::new_replica_id(),
                            display_name,
                            enabled,
                            config: ReplicaBackendConfig::S3(S3ReplicaConfig {
                                endpoint_url,
                                region,
                                bucket,
                                path_prefix,
                                path_style,
                                allow_insecure_http_loopback,
                                has_session_token: false,
                            }),
                            sealed_credentials_b64: None,
                            last_sync_at_unix_ms: None,
                            last_error_code: None,
                            last_capabilities: None,
                            created_at_unix_ms: now,
                            updated_at_unix_ms: now,
                        };
                        e.apply_credentials_update(Some(&full_creds), protector.as_ref())?;
                        drop(full_creds);
                        e
                    }
                    PreparedUpsertBackend::Gist {
                        api_base_url,
                        gist_id,
                        provided_token,
                    } => {
                        let Some(tok) = provided_token else {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        };
                        let creds = ReplicaCredentials::Gist { access_token: tok };
                        let mut e = ReplicaEntry {
                            id: SyncReplicasStore::new_replica_id(),
                            display_name,
                            enabled,
                            config: ReplicaBackendConfig::Gist(GistReplicaConfig {
                                gist_id: Some(gist_id),
                                api_base_url: Some(api_base_url),
                                allow_insecure_http_loopback,
                            }),
                            sealed_credentials_b64: None,
                            last_sync_at_unix_ms: None,
                            last_error_code: None,
                            last_capabilities: None,
                            created_at_unix_ms: now,
                            updated_at_unix_ms: now,
                        };
                        e.apply_credentials_update(Some(&creds), protector.as_ref())?;
                        drop(creds);
                        e
                    }
                };
                let dto = replica_entry_to_dto(&entry);
                store.replicas.push(entry);
                dto
            };

            let next_epoch = store.replica_config_epoch.max(mem_epoch).saturating_add(1);
            store.replica_config_epoch = next_epoch;
            // T2-M2: 先落盘索引（清旧 replica_states）再写新副本配置，避免失败时留下新源配旧 pushed_hashes。
            if let Some(mut idx) = LocalSyncIndex::load_strict(&idx_path)? {
                idx.replica_config_epoch = next_epoch;
                if let Some(ref rid) = reset_replica_state_id {
                    idx.replica_states.remove(rid);
                }
                idx.save_atomic(&idx_path)?;
            }
            store.save_atomic(&rep_path)?;
            Ok((dto, next_epoch))
        },
    )
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;

    state.replica_config_epoch.store(new_epoch, Ordering::Release);
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(dto)
}

pub(crate) async fn sync_replica_set_enabled_impl(
    state: &AppState,
    replica_id: String,
    enabled: bool,
) -> Result<SyncReplicasListDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    ensure_sync_not_running(state)?;
    let _sync_guard = state.sync_lock.lock().await;
    ensure_sync_not_running(state)?;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let rep_path = sync_replicas_path(&state.data_dir);
    let idx_path = sync_index_path(&state.data_dir);
    let mem_epoch = state.replica_config_epoch.load(Ordering::Acquire);
    let (loaded, idx_opt, new_epoch) = tokio::task::spawn_blocking(
        move || -> Result<(tk_core::sync::replicas::SyncReplicasLoadResult, Option<LocalSyncIndex>, u64), SyncIpcError> {
            let mut store = SyncReplicasStore::load_or_default_strict(&rep_path)?;
            let Some(entry) = store.replicas.iter_mut().find(|r| r.id == replica_id) else {
                return Err(SyncIpcError::new(SyncIpcErrorCode::ReplicaNotFound));
            };
            entry.enabled = enabled;
            entry.updated_at_unix_ms = now_unix_ms_i64();
            let next_epoch = store.replica_config_epoch.max(mem_epoch).saturating_add(1);
            store.replica_config_epoch = next_epoch;
            store.save_atomic(&rep_path)?;
            let mut idx_opt = LocalSyncIndex::load_strict(&idx_path)?;
            if let Some(ref mut idx) = idx_opt {
                idx.replica_config_epoch = next_epoch;
                idx.save_atomic(&idx_path)?;
            }
            let loaded = SyncReplicasStore::load(&rep_path);
            Ok((loaded, idx_opt, next_epoch))
        },
    )
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;

    state.replica_config_epoch.store(new_epoch, Ordering::Release);
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(build_replicas_list_dto(state, &loaded, idx_opt.as_ref()))
}

pub(crate) async fn sync_replica_delete_impl(
    state: &AppState,
    replica_id: String,
) -> Result<SyncReplicasListDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    ensure_sync_not_running(state)?;
    let _sync_guard = state.sync_lock.lock().await;
    ensure_sync_not_running(state)?;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let rep_path = sync_replicas_path(&state.data_dir);
    let idx_path = sync_index_path(&state.data_dir);
    let mem_epoch = state.replica_config_epoch.load(Ordering::Acquire);
    let (loaded, idx_opt, new_epoch) = tokio::task::spawn_blocking(
        move || -> Result<(tk_core::sync::replicas::SyncReplicasLoadResult, Option<LocalSyncIndex>, u64), SyncIpcError> {
            let mut store = SyncReplicasStore::load_or_default_strict(&rep_path)?;
            let before = store.replicas.len();
            // 仅移除本地配置，绝不删除任何云端对象！
            store.replicas.retain(|r| r.id != replica_id);
            if store.replicas.len() == before {
                return Err(SyncIpcError::new(SyncIpcErrorCode::ReplicaNotFound));
            }
            let next_epoch = store.replica_config_epoch.max(mem_epoch).saturating_add(1);
            store.replica_config_epoch = next_epoch;
            store.save_atomic(&rep_path)?;
            let mut idx_opt = LocalSyncIndex::load_strict(&idx_path)?;
            if let Some(ref mut idx) = idx_opt {
                idx.replica_config_epoch = next_epoch;
                idx.replica_states.remove(&replica_id);
                idx.save_atomic(&idx_path)?;
            }
            let loaded = SyncReplicasStore::load(&rep_path);
            Ok((loaded, idx_opt, next_epoch))
        },
    )
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;

    state.replica_config_epoch.store(new_epoch, Ordering::Release);
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(build_replicas_list_dto(state, &loaded, idx_opt.as_ref()))
}

pub(crate) async fn sync_replica_test_connection_impl(
    state: &AppState,
    request: SyncReplicaTestRequestDto,
) -> Result<SyncReplicaProbeDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let req_replica_id = request.replica_id.clone().filter(|s| !s.trim().is_empty());
    let inline_kind = request.kind;
    let inline_endpoint = request.endpoint_url.clone().filter(|s| !s.trim().is_empty());
    let inline_prefix = request.path_prefix.clone();
    let inline_auth_mode = request.auth_mode;
    let inline_allow_loopback = request.allow_insecure_http_loopback;
    let inline_username = request.username.as_deref().map(|s| Zeroizing::new(s.to_string()));
    let inline_password = request.password.as_deref().map(|s| Zeroizing::new(s.to_string()));
    let inline_region = request.region.clone();
    let inline_bucket = request.bucket.clone();
    let inline_path_style = request.path_style;
    let inline_ak = request
        .access_key_id
        .as_deref()
        .map(|s| Zeroizing::new(s.to_string()));
    let inline_sk = request
        .secret_access_key
        .as_deref()
        .map(|s| Zeroizing::new(s.to_string()));
    let inline_tok = request
        .session_token
        .as_deref()
        .map(|s| Zeroizing::new(s.to_string()));
    let inline_clear_tok = request.clear_session_token;
    let inline_gist_id = request
        .gist_id
        .clone()
        .filter(|s| !s.trim().is_empty());
    let inline_access_token = request
        .access_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| Zeroizing::new(s.to_string()));
    drop(request);

    // 仅短持 sync_lock 读取并解封配置，网络探测完全在锁外执行！
    let adapter_cfg = {
        let _sync_guard = state.sync_lock.lock().await;
        state
            .ensure_unlocked()
            .map_err(|_| SyncIpcError::app_locked())?;
        let rep_path = sync_replicas_path(&state.data_dir);
        let idx_path = sync_index_path(&state.data_dir);
        tokio::task::spawn_blocking(move || -> Result<PreparedReplicaAdapterConfig, SyncIpcError> {
            let space_id = LocalSyncIndex::load(&idx_path)
                .index
                .map(|i| i.space_id)
                .unwrap_or_else(Uuid::nil);
            let protector = default_replica_credential_protector();

            let saved_entry = if let Some(ref rid) = req_replica_id {
                let store = SyncReplicasStore::load_or_default_strict(&rep_path)?;
                let found = store.replicas.into_iter().find(|r| r.id == *rid);
                if found.is_none() && inline_endpoint.is_none() && inline_gist_id.is_none() {
                    return Err(SyncIpcError::new(SyncIpcErrorCode::ReplicaNotFound));
                }
                found
            } else {
                None
            };

            if let (Some(req_k), Some(saved)) = (inline_kind, saved_entry.as_ref())
                && req_k != saved.kind()
            {
                return Err(SyncIpcError::new(SyncIpcErrorCode::ReplicaKindUnsupported));
            }

            let target_kind = inline_kind
                .or_else(|| saved_entry.as_ref().map(ReplicaEntry::kind))
                .unwrap_or(ReplicaKind::WebDav);

            match target_kind {
                ReplicaKind::WebDav => {
                    let inline_creds: Option<ReplicaCredentials> = {
                        let u = inline_username
                            .as_deref()
                            .map(|s| s.trim())
                            .unwrap_or("");
                        let p = inline_password.as_deref().map(String::as_str).unwrap_or("");
                        if inline_auth_mode == Some(ReplicaAuthMode::None) {
                            None
                        } else if !u.is_empty() && !p.is_empty() {
                            Some(ReplicaCredentials::WebDav {
                                username: Zeroizing::new(u.to_string()),
                                password: Zeroizing::new(p.to_string()),
                            })
                        } else if u.is_empty() != p.is_empty() {
                            // M-2：仅填用户名或仅填密码视为缺失凭据，与 upsert 语义一致。
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        } else {
                            None
                        }
                    };
                    let (endpoint_url, path_prefix, auth_mode, allow_insecure_http_loopback, credentials, replica_id) =
                        if let Some(ep) = inline_endpoint {
                            let prefix = inline_prefix.unwrap_or_default();
                            let am = inline_auth_mode.unwrap_or(ReplicaAuthMode::Auto);
                            let allow_lo = inline_allow_loopback.unwrap_or(false);
                            let creds = if am == ReplicaAuthMode::None {
                                None
                            } else if inline_creds.is_some() {
                                inline_creds
                            } else if let Some(ref entry) = saved_entry {
                                // I-2：编辑态 inline URL 仅在严格同源时允许复用已存 DPAPI 凭据！
                                let same_origin = match &entry.config {
                                    ReplicaBackendConfig::WebDav(wd) => same_normalized_origin(
                                        &ep,
                                        allow_lo,
                                        &wd.endpoint_url,
                                        wd.allow_insecure_http_loopback,
                                    ),
                                    _ => false,
                                };
                                if !same_origin {
                                    return Err(SyncIpcError::new(
                                        SyncIpcErrorCode::MissingCredentials,
                                    ));
                                }
                                entry.unseal_credentials(protector.as_ref())?
                            } else {
                                None
                            };
                            (
                                ep,
                                prefix,
                                am,
                                allow_lo,
                                creds,
                                req_replica_id.unwrap_or_else(|| String::from("probe")),
                            )
                        } else {
                            let Some(entry) = saved_entry else {
                                return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                            };
                            let ReplicaBackendConfig::WebDav(ref wd) = entry.config else {
                                return Err(SyncIpcError::new(
                                    SyncIpcErrorCode::ReplicaKindUnsupported,
                                ));
                            };
                            let creds = entry.unseal_credentials(protector.as_ref())?;
                            (
                                wd.endpoint_url.clone(),
                                wd.path_prefix.clone(),
                                wd.auth_mode,
                                wd.allow_insecure_http_loopback,
                                creds,
                                entry.id,
                            )
                        };
                    Ok(PreparedReplicaAdapterConfig::WebDav(WebDavAdapterConfig {
                        replica_id,
                        endpoint_url,
                        path_prefix,
                        space_id,
                        auth_mode,
                        credentials,
                        allow_insecure_http_loopback,
                        request_timeout: Some(Duration::from_secs(15)),
                    }))
                }
                ReplicaKind::S3 => {
                    // 严禁 S3 走 auth_mode == None 分支！
                    let extracted = extract_s3_credentials(
                        inline_ak.as_deref().map(String::as_str),
                        inline_sk.as_deref().map(String::as_str),
                        inline_tok.as_deref().map(String::as_str),
                        inline_clear_tok,
                    )?;
                    if let Some(ep) = inline_endpoint {
                        let saved_s3 = saved_entry.as_ref().and_then(|e| match &e.config {
                            ReplicaBackendConfig::S3(s3) => Some(s3),
                            _ => None,
                        });
                        let prefix = inline_prefix.unwrap_or_else(|| {
                            saved_s3
                                .map(|s| s.path_prefix.clone())
                                .unwrap_or_default()
                        });
                        let region = inline_region
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| s.trim().to_ascii_lowercase())
                            .or_else(|| saved_s3.map(|s| s.region.clone()))
                            .unwrap_or_default();
                        let bucket = inline_bucket
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| s.trim().to_string())
                            .or_else(|| saved_s3.map(|s| s.bucket.clone()))
                            .unwrap_or_default();
                        let path_style = inline_path_style
                            .or_else(|| saved_s3.map(|s| s.path_style))
                            .unwrap_or(false);
                        let allow_lo = inline_allow_loopback.unwrap_or(false);

                        let (ak, sk, tok) = if let Some(ReplicaCredentials::S3 {
                            access_key_id,
                            secret_access_key,
                            session_token,
                        }) = extracted.full_creds
                        {
                            (access_key_id, secret_access_key, session_token)
                        } else if let Some(ref entry) = saved_entry {
                            // F-7：仅在 origin、bucket、region（ignore ASCII case）、path_style 完全一致时复用旧凭据！
                            let can_reuse = match &entry.config {
                                ReplicaBackendConfig::S3(s3) => {
                                    same_normalized_origin(
                                        &ep,
                                        allow_lo,
                                        &s3.endpoint_url,
                                        s3.allow_insecure_http_loopback,
                                    ) && s3.bucket == bucket
                                        && s3.region.eq_ignore_ascii_case(&region)
                                        && s3.path_style == path_style
                                }
                                _ => false,
                            };
                            if !can_reuse {
                                return Err(SyncIpcError::new(
                                    SyncIpcErrorCode::MissingCredentials,
                                ));
                            }
                            let Some(ReplicaCredentials::S3 {
                                access_key_id,
                                secret_access_key,
                                session_token,
                            }) = entry.unseal_credentials(protector.as_ref())?
                            else {
                                return Err(SyncIpcError::new(
                                    SyncIpcErrorCode::MissingCredentials,
                                ));
                            };
                            let eff_tok = if extracted.clear_session_token {
                                None
                            } else if extracted.session_token_update.is_some() {
                                extracted.session_token_update
                            } else {
                                session_token
                            };
                            (access_key_id, secret_access_key, eff_tok)
                        } else {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        };

                        Ok(PreparedReplicaAdapterConfig::S3(S3AdapterConfig {
                            replica_id: req_replica_id.unwrap_or_else(|| String::from("probe")),
                            endpoint_url: ep.trim().to_string(),
                            region,
                            bucket,
                            path_prefix: prefix,
                            path_style,
                            space_id,
                            access_key_id: ak,
                            secret_access_key: sk,
                            session_token: tok,
                            allow_insecure_http_loopback: allow_lo,
                            request_timeout: Some(Duration::from_secs(15)),
                        }))
                    } else {
                        let Some(entry) = saved_entry else {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::InvalidInput));
                        };
                        let ReplicaBackendConfig::S3(ref s3) = entry.config else {
                            return Err(SyncIpcError::new(
                                SyncIpcErrorCode::ReplicaKindUnsupported,
                            ));
                        };
                        let (ak, sk, tok) = if let Some(ReplicaCredentials::S3 {
                            access_key_id,
                            secret_access_key,
                            session_token,
                        }) = extracted.full_creds
                        {
                            (access_key_id, secret_access_key, session_token)
                        } else {
                            let Some(ReplicaCredentials::S3 {
                                access_key_id,
                                secret_access_key,
                                session_token,
                            }) = entry.unseal_credentials(protector.as_ref())?
                            else {
                                return Err(SyncIpcError::new(
                                    SyncIpcErrorCode::MissingCredentials,
                                ));
                            };
                            let eff_tok = if extracted.clear_session_token {
                                None
                            } else if extracted.session_token_update.is_some() {
                                extracted.session_token_update
                            } else {
                                session_token
                            };
                            (access_key_id, secret_access_key, eff_tok)
                        };
                        Ok(PreparedReplicaAdapterConfig::S3(S3AdapterConfig {
                            replica_id: entry.id,
                            endpoint_url: s3.endpoint_url.clone(),
                            region: s3.region.clone(),
                            bucket: s3.bucket.clone(),
                            path_prefix: s3.path_prefix.clone(),
                            path_style: s3.path_style,
                            space_id,
                            access_key_id: ak,
                            secret_access_key: sk,
                            session_token: tok,
                            allow_insecure_http_loopback: s3.allow_insecure_http_loopback,
                            request_timeout: Some(Duration::from_secs(15)),
                        }))
                    }
                }
                ReplicaKind::Gist => {
                    if let Some(ref tok) = inline_access_token {
                        validate_gist_token(tok)?;
                    }
                    let saved_gist = saved_entry.as_ref().and_then(|e| match &e.config {
                        ReplicaBackendConfig::Gist(g) => Some(g),
                        _ => None,
                    });
                    // F-4: 无论 request.endpoint_url 是否为 None，先归一化有效 api_base_url、
                    // 有效 gist_id（ignore ASCII case）与有效 allow_insecure_http_loopback，
                    // 与已存配置全量比对；任一变更且未提供新 access_token 一律返 MissingCredentials
                    //（零解封 / 零外发）！
                    let eff_api_base = inline_endpoint
                        .as_deref()
                        .map(normalize_gist_api_base_url)
                        .or_else(|| {
                            saved_gist
                                .and_then(|g| g.api_base_url.as_deref())
                                .map(normalize_gist_api_base_url)
                        })
                        .unwrap_or_else(|| String::from(DEFAULT_GITHUB_GIST_API_BASE_URL));
                    let eff_allow_lo = inline_allow_loopback
                        .or_else(|| saved_gist.map(|g| g.allow_insecure_http_loopback))
                        .unwrap_or(false);
                    let raw_eff_gist_id = inline_gist_id
                        .as_deref()
                        .or_else(|| saved_gist.and_then(|g| g.gist_id.as_deref()))
                        .unwrap_or("");
                    let eff_gist_id = validate_gist_id(raw_eff_gist_id)?;

                    let access_token = if let Some(tok) = inline_access_token {
                        tok
                    } else if let Some(ref entry) = saved_entry {
                        let ReplicaBackendConfig::Gist(ref saved) = entry.config else {
                            return Err(SyncIpcError::new(
                                SyncIpcErrorCode::ReplicaKindUnsupported,
                            ));
                        };
                        let old_api_base = saved
                            .api_base_url
                            .as_deref()
                            .map(normalize_gist_api_base_url)
                            .unwrap_or_else(|| String::from(DEFAULT_GITHUB_GIST_API_BASE_URL));
                        let old_gist_id = saved.gist_id.as_deref().unwrap_or("");
                        let old_allow_lo = saved.allow_insecure_http_loopback;
                        let same_origin = same_normalized_origin(
                            &old_api_base,
                            old_allow_lo,
                            &eff_api_base,
                            eff_allow_lo,
                        );
                        let same_gist_id = old_gist_id.eq_ignore_ascii_case(&eff_gist_id);
                        let same_allow_lo = old_allow_lo == eff_allow_lo;
                        if !same_origin || !same_gist_id || !same_allow_lo {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        }
                        let Some(ReplicaCredentials::Gist { access_token }) =
                            entry.unseal_credentials(protector.as_ref())?
                        else {
                            return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                        };
                        access_token
                    } else {
                        return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                    };

                    Ok(PreparedReplicaAdapterConfig::Gist(GistAdapterConfig {
                        replica_id: req_replica_id.unwrap_or_else(|| String::from("probe")),
                        gist_id: eff_gist_id,
                        api_base_url: Some(eff_api_base),
                        space_id,
                        access_token,
                        allow_insecure_http_loopback: eff_allow_lo,
                        request_timeout: Some(Duration::from_secs(15)),
                    }))
                }
                ReplicaKind::Lan => {
                    Err(SyncIpcError::new(SyncIpcErrorCode::ReplicaKindUnsupported))
                }
            }
        })
        .await
        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??
    };

    // 锁外执行只读探测，前后均校验锁屏门禁。
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let probe = match adapter_cfg {
        PreparedReplicaAdapterConfig::Gist(gist_cfg) => {
            let adapter = match GistAdapter::new(gist_cfg).await {
                Ok(a) => a,
                Err(err) => {
                    state
                        .ensure_unlocked()
                        .map_err(|_| SyncIpcError::app_locked())?;
                    return Ok(SyncReplicaProbeDto {
                        reachable: false,
                        has_space_manifest: false,
                        capabilities: None,
                        error_code: Some(err.as_code().to_string()),
                    });
                }
            };
            state
                .ensure_unlocked()
                .map_err(|_| SyncIpcError::app_locked())?;
            adapter.test_connection().await
        }
        other => {
            let adapter: Box<dyn SyncReplicaAdapter> = match build_replica_adapter(other).await {
                Ok(a) => a,
                Err(err) => {
                    state
                        .ensure_unlocked()
                        .map_err(|_| SyncIpcError::app_locked())?;
                    return Ok(SyncReplicaProbeDto {
                        reachable: false,
                        has_space_manifest: false,
                        capabilities: None,
                        error_code: Some(err.as_code().to_string()),
                    });
                }
            };
            state
                .ensure_unlocked()
                .map_err(|_| SyncIpcError::app_locked())?;
            adapter.test_connection().await
        }
    };
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    match probe {
        Ok(res) => Ok(SyncReplicaProbeDto {
            reachable: res.reachable,
            has_space_manifest: res.has_space_manifest,
            capabilities: Some(res.capabilities),
            error_code: None,
        }),
        Err(err) => Ok(SyncReplicaProbeDto {
            reachable: false,
            has_space_manifest: false,
            capabilities: None,
            error_code: Some(err.as_code().to_string()),
        }),
    }
}

pub(crate) async fn sync_set_paused_impl(
    state: &AppState,
    paused: bool,
) -> Result<SyncReplicasListDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    // 立即置位协作中止标志（不等待 sync_lock 或 HTTP 完成）。
    if paused {
        state.sync_run_abort.store(true, Ordering::Release);
    }
    let _sync_guard = state.sync_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let rep_path = sync_replicas_path(&state.data_dir);
    let idx_path = sync_index_path(&state.data_dir);
    let (loaded, idx_opt) = tokio::task::spawn_blocking(
        move || -> Result<(tk_core::sync::replicas::SyncReplicasLoadResult, Option<LocalSyncIndex>), SyncIpcError> {
            let mut store = SyncReplicasStore::load_or_default_strict(&rep_path)?;
            store.paused = paused;
            store.save_atomic(&rep_path)?;
            let loaded = SyncReplicasStore::load(&rep_path);
            let idx_opt = LocalSyncIndex::load(&idx_path).index;
            Ok((loaded, idx_opt))
        },
    )
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;

    {
        let mut rt = state
            .sync_runtime_state
            .lock()
            .expect("sync runtime state poisoned");
        if paused {
            if !state.sync_run_in_flight.load(Ordering::Acquire) {
                rt.status = SyncSchedulerStatusDto::Paused;
            }
        } else if rt.status == SyncSchedulerStatusDto::Paused {
            rt.status = SyncSchedulerStatusDto::Idle;
        }
    }

    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(build_replicas_list_dto(state, &loaded, idx_opt.as_ref()))
}

pub(crate) async fn sync_replicas_reset_corrupt_impl(
    state: &AppState,
    confirmation: String,
) -> Result<SyncBackupActionResultDto, SyncIpcError> {
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    ensure_sync_not_running(state)?;
    if !is_reset_confirm_valid(&confirmation) {
        return Err(SyncIpcError::new(SyncIpcErrorCode::ConfirmationMismatch));
    }
    let _sync_guard = state.sync_lock.lock().await;
    ensure_sync_not_running(state)?;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;

    let rep_path = sync_replicas_path(&state.data_dir);
    let backup_path = tokio::task::spawn_blocking(move || -> Result<PathBuf, SyncIpcError> {
        // 仅允许 Corrupt 态重置；UnsupportedVersion 由 core 硬拒！
        let bak = SyncReplicasStore::reset_corrupt_with_backup(&rep_path)?;
        Ok(bak)
    })
    .await
    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))??;

    let cur_epoch = state.replica_config_epoch.load(Ordering::Acquire);
    let _ = bump_memory_replica_config_epoch(state, cur_epoch);
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let backup_file = backup_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(SyncBackupActionResultDto { backup_file })
}

pub(crate) enum PreparedReplicaAdapterConfig {
    WebDav(WebDavAdapterConfig),
    S3(S3AdapterConfig),
    Gist(GistAdapterConfig),
}

impl PreparedReplicaAdapterConfig {
    #[cfg(test)]
    pub(crate) fn replica_id(&self) -> &str {
        match self {
            Self::WebDav(cfg) => &cfg.replica_id,
            Self::S3(cfg) => &cfg.replica_id,
            Self::Gist(cfg) => &cfg.replica_id,
        }
    }
}

async fn build_replica_adapter(
    cfg: PreparedReplicaAdapterConfig,
) -> Result<Box<dyn SyncReplicaAdapter>, SyncAdapterError> {
    match cfg {
        PreparedReplicaAdapterConfig::WebDav(wd) => {
            let adapter = WebDavAdapter::new(wd).await?;
            Ok(Box::new(adapter) as Box<dyn SyncReplicaAdapter>)
        }
        PreparedReplicaAdapterConfig::S3(s3) => {
            let adapter = S3Adapter::new(s3).await?;
            Ok(Box::new(adapter) as Box<dyn SyncReplicaAdapter>)
        }
        // Gist 为包级分片适配器，通过 GistAdapter::new + run_gist_sync_round 直调。
        PreparedReplicaAdapterConfig::Gist(_) => Err(SyncAdapterError::Unsupported),
    }
}

struct PreparedReplicaTarget {
    entry_id: String,
    kind: ReplicaKind,
    config: PreparedReplicaAdapterConfig,
}

#[derive(Clone, Copy)]
struct PhaseAEpoch {
    space_id: Uuid,
    device_id: DeviceId,
    key_epoch: u64,
    credential_sync_enabled: bool,
    replica_config_epoch: u64,
    vault_session_gen: Option<u64>,
}

/// 确保 `sync_runtime_state.status` 在任意早退 / `?` / 取消 / panic 展开时都不会卡死在 `Syncing`。
struct SyncStatusResetGuard<'a> {
    rt: &'a std::sync::Mutex<SyncRuntimeState>,
    aborted: &'a AtomicBool,
    app_lock: &'a crate::app_lock::AppLockController,
    paused: bool,
    committed: bool,
}

impl Drop for SyncStatusResetGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let mut g = self.rt.lock().expect("sync runtime state poisoned");
            if g.status == SyncSchedulerStatusDto::Syncing {
                g.status = if self.paused {
                    SyncSchedulerStatusDto::Paused
                } else {
                    SyncSchedulerStatusDto::Failed
                };
                if g.last_error_code.is_none() {
                    g.last_error_code = Some(String::from(if self.app_lock.is_locked() {
                        "app_locked"
                    } else if self.aborted.load(Ordering::Acquire) {
                        "aborted"
                    } else {
                        "failed"
                    }));
                }
            }
        }
    }
}

struct PhaseASnapshot {
    epoch: PhaseAEpoch,
    device_display_name: String,
    root_key: Zeroizing<[u8; KEY_LEN]>,
    previous_root_keys: BTreeMap<u64, Zeroizing<[u8; KEY_LEN]>>,
    device_keypair: DeviceKeypair,
    manifest: SpaceManifest,
    legacy_self_manifest_seq: u64,
    legacy_device_manifest_seqs: BTreeMap<DeviceId, u64>,
    legacy_device_manifest_hashes: BTreeMap<DeviceId, [u8; 32]>,
    legacy_known_active_devices: BTreeSet<DeviceId>,
    legacy_space_etag: Option<String>,
    legacy_self_manifest_etag: Option<String>,
    replica_states: BTreeMap<String, PerReplicaSyncState>,
    all_enabled_replica_ids: BTreeSet<String>,
    monotone_revoked_devices: BTreeSet<DeviceId>,
    local_fingerprints: DeviceReplicaFingerprints,
    existing_records: BTreeMap<RecordId, LocalRecordMeta>,
    pending_pushes: Vec<PendingPushItem>,
    /// 仅当本轮包含启用的 Gist 副本时携带（经 `should_hold_back_setting` `I-1` 过滤）；WebDAV/S3 传 `None`。
    full_live_fallback: Option<Vec<engine::LocalLiveRecord>>,
    has_indexed_live_credentials: bool,
    vault_locked: bool,
    targets: Vec<PreparedReplicaTarget>,
    paused: bool,
}

pub(crate) async fn sync_run_now_with_factory<F, Fut>(
    state: &AppState,
    replica_id: Option<String>,
    build_adapter: F,
) -> Result<SyncRunResultDto, SyncIpcError>
where
    F: Fn(PreparedReplicaAdapterConfig) -> Fut,
    Fut: std::future::Future<Output = Result<Box<dyn SyncReplicaAdapter>, SyncAdapterError>>,
{
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    let _run_guard = try_acquire_sync_run(&state.sync_run_in_flight, &state.sync_run_abort)?;
    if state.sync_kdf_in_flight.load(Ordering::Acquire) {
        return Err(SyncIpcError::new(SyncIpcErrorCode::Busy));
    }

    // —— Phase A：严格全序锁内快照代数 + 全量内容哈希 diff（零网络 I/O） ——
    let phase_a = {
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
        let mem_rep_epoch = state.replica_config_epoch.load(Ordering::Acquire);
        let filter_id = replica_id.clone().filter(|s| !s.trim().is_empty());

        let snapshot_bookmarks = bookmarks;
        let _ = groups;
        let snap_state_data = (data_dir, ref_gate, vault_arc, vault_gen);

        // 在持异步全序锁期间于 spawn_blocking 中按 credential_reference_gate.read() -> vault -> SHARED_DOCS 读取。
        let (rep_path, idx_path) = (
            sync_replicas_path(&snap_state_data.0),
            sync_index_path(&snap_state_data.0),
        );
        let _ = snapshot_bookmarks;
        // 复用 state 的共享引用仅在同步短临界区内读内存集合；不跨 await。
        let _gate = snap_state_data
            .1
            .read()
            .expect("credential reference gate poisoned");
        let (vault_store_opt, vault_tok) = {
            let slot = snap_state_data.2.lock().expect("vault slot poisoned");
            match &*slot {
                VaultSlot::Unlocked { store, .. } => {
                    (Some(Arc::clone(store)), Some(snap_state_data.3.load(Ordering::Acquire)))
                }
                VaultSlot::Missing | VaultSlot::Locked => (None, None),
            }
        };

        let store = SyncReplicasStore::load_or_default_strict(&rep_path)?;
        let idx = load_index_required(&idx_path)?;
        let vault_locked = idx.manifest.credential_sync_enabled && vault_store_opt.is_none();
        let include_creds = idx.manifest.credential_sync_enabled && vault_store_opt.is_some();
        let live_snap =
            collect_live_records_snapshot(state, vault_store_opt.as_deref(), include_creds)?;

        // 过滤当前未激活的记录类型，避免把锁库凭证或未开启命令历史误判为离线删除墓碑！
        let diff_index_records: BTreeMap<RecordId, LocalRecordMeta> = idx
            .records
            .iter()
            .filter(|(_, meta)| match meta.kind {
                RecordKind::Credential => include_creds,
                RecordKind::CommandEvent => live_snap.command_sync_active,
                RecordKind::ConnectionEvent => false,
                _ => true,
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();

        let diff_plan = engine::compute_full_diff(&live_snap.records, &diff_index_records);
        // Phase 2b 完整收口 I-1（F-2 / T2-C1）：
        // 1) 未索引、无修改时间戳且仍为默认值的设置（含 migrate_from_legacy 迁入默认值，现已不写时间戳），
        //    无论同步几次一律暂缓首推；
        // 2) 新加入设备（idx.records.is_empty() && device_registry.len() > 1）对无时间戳设置一律暂缓首推；
        // 3) 用户显式修改（has_ts == true，即便改回默认值 30）正常推送并参与确定性 LWW。
        let is_joining_device = idx.records.is_empty() && idx.manifest.device_registry.len() > 1;
        let should_hold_back_setting = |rec: &engine::LocalLiveRecord| -> bool {
            if rec.kind != RecordKind::Setting || idx.records.contains_key(&rec.id) {
                return false;
            }
            let Some(key) = rec.id.strip_prefix("setting:") else {
                return false;
            };
            let has_ts = live_snap.settings_field_updated_at.contains_key(key);
            let is_default = is_setting_default(&live_snap.settings_values, key);
            if !has_ts && is_default {
                return true;
            }
            if is_joining_device && !has_ts {
                return true;
            }
            false
        };
        let held_back_setting_ids: BTreeSet<RecordId> = live_snap
            .records
            .iter()
            .filter(|rec| should_hold_back_setting(rec))
            .map(|rec| rec.id.clone())
            .collect();
        let mut next_counter = idx.lamport_clock;
        let now_ms = now_unix_ms_i64();
        let mut pending_pushes = Vec::with_capacity(
            diff_plan.to_upsert.len() + diff_plan.to_tombstone.len(),
        );
        for rec in diff_plan.to_upsert {
            if held_back_setting_ids.contains(&rec.id) {
                continue;
            }
            next_counter = next_counter.saturating_add(1);
            pending_pushes.push(PendingPushItem {
                id: rec.id,
                kind: rec.kind,
                revision: Revision {
                    counter: next_counter,
                    device_id: idx.device_id,
                },
                content_hash: rec.content_hash,
                deleted: false,
                plaintext: rec.plaintext,
                updated_at_unix_ms: rec.updated_at_unix_ms,
            });
        }
        for (id, kind) in diff_plan.to_tombstone {
            if kind == RecordKind::Setting {
                continue;
            }
            next_counter = next_counter.saturating_add(1);
            let empty_plain = Zeroizing::new(Vec::new());
            let hash = compute_content_hash(&empty_plain);
            pending_pushes.push(PendingPushItem {
                id,
                kind,
                revision: Revision {
                    counter: next_counter,
                    device_id: idx.device_id,
                },
                content_hash: hash,
                deleted: true,
                plaintext: empty_plain,
                updated_at_unix_ms: now_ms,
            });
        }

        let protector = default_replica_credential_protector();
        let mut all_enabled_replica_ids = BTreeSet::new();
        let mut targets = Vec::new();
        for entry in &store.replicas {
            if !entry.enabled {
                continue;
            }
            match &entry.config {
                ReplicaBackendConfig::WebDav(wd) => {
                    all_enabled_replica_ids.insert(entry.id.clone());
                    if let Some(ref wanted) = filter_id
                        && entry.id != *wanted
                    {
                        continue;
                    }
                    let creds = entry.unseal_credentials(protector.as_ref())?;
                    targets.push(PreparedReplicaTarget {
                        entry_id: entry.id.clone(),
                        kind: entry.kind(),
                        config: PreparedReplicaAdapterConfig::WebDav(WebDavAdapterConfig {
                            replica_id: entry.id.clone(),
                            endpoint_url: wd.endpoint_url.clone(),
                            path_prefix: wd.path_prefix.clone(),
                            space_id: idx.space_id,
                            auth_mode: wd.auth_mode,
                            credentials: creds,
                            allow_insecure_http_loopback: wd.allow_insecure_http_loopback,
                            request_timeout: None,
                        }),
                    });
                }
                ReplicaBackendConfig::S3(s3) => {
                    all_enabled_replica_ids.insert(entry.id.clone());
                    if let Some(ref wanted) = filter_id
                        && entry.id != *wanted
                    {
                        continue;
                    }
                    let Some(ReplicaCredentials::S3 {
                        access_key_id,
                        secret_access_key,
                        session_token,
                    }) = entry.unseal_credentials(protector.as_ref())?
                    else {
                        return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                    };
                    targets.push(PreparedReplicaTarget {
                        entry_id: entry.id.clone(),
                        kind: entry.kind(),
                        config: PreparedReplicaAdapterConfig::S3(S3AdapterConfig {
                            replica_id: entry.id.clone(),
                            endpoint_url: s3.endpoint_url.clone(),
                            region: s3.region.clone(),
                            bucket: s3.bucket.clone(),
                            path_prefix: s3.path_prefix.clone(),
                            path_style: s3.path_style,
                            space_id: idx.space_id,
                            access_key_id,
                            secret_access_key,
                            session_token,
                            allow_insecure_http_loopback: s3.allow_insecure_http_loopback,
                            request_timeout: None,
                        }),
                    });
                }
                ReplicaBackendConfig::Gist(gist) => {
                    all_enabled_replica_ids.insert(entry.id.clone());
                    if let Some(ref wanted) = filter_id
                        && entry.id != *wanted
                    {
                        continue;
                    }
                    let gist_id = gist
                        .gist_id
                        .as_deref()
                        .map(validate_gist_id)
                        .transpose()?
                        .ok_or_else(|| SyncIpcError::new(SyncIpcErrorCode::InvalidInput))?;
                    let Some(ReplicaCredentials::Gist { access_token }) =
                        entry.unseal_credentials(protector.as_ref())?
                    else {
                        return Err(SyncIpcError::new(SyncIpcErrorCode::MissingCredentials));
                    };
                    let api_base_url = gist
                        .api_base_url
                        .as_deref()
                        .map(normalize_gist_api_base_url)
                        .unwrap_or_else(|| String::from(DEFAULT_GITHUB_GIST_API_BASE_URL));
                    targets.push(PreparedReplicaTarget {
                        entry_id: entry.id.clone(),
                        kind: entry.kind(),
                        config: PreparedReplicaAdapterConfig::Gist(GistAdapterConfig {
                            replica_id: entry.id.clone(),
                            gist_id,
                            api_base_url: Some(api_base_url),
                            space_id: idx.space_id,
                            access_token,
                            allow_insecure_http_loopback: gist.allow_insecure_http_loopback,
                            request_timeout: None,
                        }),
                    });
                }
            }
        }

        let has_gist_target = targets.iter().any(|t| t.kind == ReplicaKind::Gist);
        let full_live_fallback = if has_gist_target {
            Some(
                live_snap
                    .records
                    .into_iter()
                    .filter(|rec| !held_back_setting_ids.contains(&rec.id))
                    .collect(),
            )
        } else {
            None
        };

        let has_indexed_live_credentials = idx
            .records
            .values()
            .any(|meta| meta.kind == RecordKind::Credential && !meta.deleted);

        let root_key = unseal_root_key_for_epoch(&idx, idx.key_epoch)?;
        let mut previous_root_keys = BTreeMap::new();
        for &ep in idx.previous_sealed_root_keys.keys() {
            if let Ok(rk) = unseal_root_key_for_epoch(&idx, ep) {
                previous_root_keys.insert(ep, rk);
            }
        }
        let device_keypair = unseal_device_keypair(&idx)?;
        let eff_rep_epoch = mem_rep_epoch
            .max(store.replica_config_epoch)
            .max(idx.replica_config_epoch);

        PhaseASnapshot {
            epoch: PhaseAEpoch {
                space_id: idx.space_id,
                device_id: idx.device_id,
                key_epoch: idx.key_epoch,
                credential_sync_enabled: idx.manifest.credential_sync_enabled,
                replica_config_epoch: eff_rep_epoch,
                vault_session_gen: vault_tok,
            },
            device_display_name: idx.device_display_name,
            root_key,
            previous_root_keys,
            device_keypair,
            manifest: idx.manifest,
            legacy_self_manifest_seq: idx.self_manifest_seq,
            legacy_device_manifest_seqs: idx.device_manifest_seqs,
            legacy_device_manifest_hashes: idx.device_manifest_hashes,
            legacy_known_active_devices: idx.known_active_devices,
            legacy_space_etag: idx.space_etag,
            legacy_self_manifest_etag: idx.self_manifest_etag,
            replica_states: idx.replica_states,
            all_enabled_replica_ids,
            monotone_revoked_devices: idx.monotone_revoked_devices,
            local_fingerprints: store.local_fingerprints(),
            existing_records: idx.records,
            pending_pushes,
            full_live_fallback,
            has_indexed_live_credentials,
            vault_locked,
            targets,
            paused: store.paused,
        }
    };

    if phase_a.paused {
        let mut rt = state
            .sync_runtime_state
            .lock()
            .expect("sync runtime state poisoned");
        rt.status = SyncSchedulerStatusDto::Paused;
        return Ok(SyncRunResultDto {
            status: SyncSchedulerStatusDto::Paused,
            replica_results: Vec::new(),
            pushed_count: 0,
            pulled_count: 0,
            conflict_count: 0,
            failed_count: 0,
            missing_or_corrupt_count: 0,
            missing_device_count: 0,
            uncommitted_uploaded_count: 0,
            vault_locked_skipped_credentials: phase_a.vault_locked,
            credential_sync_remote_override: false,
            overlap_status: ReplicaOverlapStatus::Ok,
            remote_space_issue: RemoteSpaceManifestIssue::None,
            error_code: None,
            redacted_summary: String::from("sync_run status=paused"),
        });
    }

    if phase_a.targets.is_empty() {
        return Err(SyncIpcError::new(SyncIpcErrorCode::ReplicaNotFound));
    }

    {
        let mut rt = state
            .sync_runtime_state
            .lock()
            .expect("sync runtime state poisoned");
        rt.status = SyncSchedulerStatusDto::Syncing;
        rt.last_error_code = None;
    }
    // I-1：RAII 守卫确保任何早退 / 取消 / `?` / panic 都会复位 Syncing 终态！
    let mut status_guard = SyncStatusResetGuard {
        rt: &state.sync_runtime_state,
        aborted: &state.sync_run_abort,
        app_lock: &state.app_lock,
        paused: false,
        committed: false,
    };

    // —— Phase B：锁外异步网络 I/O（每请求前协作检查锁屏与暂停中止） ——
    let is_aborted = || state.is_app_locked() || state.sync_run_abort.load(Ordering::Acquire);
    let mut round_outputs: Vec<(String, ReplicaKind, SyncRoundOutput)> = Vec::new();
    let mut replica_results: Vec<SyncReplicaRunSummaryDto> = Vec::new();
    let mut prev_root_raw: BTreeMap<u64, [u8; KEY_LEN]> = BTreeMap::new();
    for (ep, rk) in &phase_a.previous_root_keys {
        prev_root_raw.insert(*ep, **rk);
    }

    let mut cur_manifest = phase_a.manifest.clone();
    // C-1：仅全局吊销集合跨副本单调并集共享；其余 seq/hash/etag/known_active 一律 per-replica 隔离！
    let mut cur_monotone_revoked = phase_a.monotone_revoked_devices.clone();
    let migrate_single_legacy =
        phase_a.replica_states.is_empty() && phase_a.all_enabled_replica_ids.len() == 1;

    for target in phase_a.targets {
        if is_aborted() {
            status_guard.paused = state.sync_run_abort.load(Ordering::Acquire) && !state.is_app_locked();
            return Err(SyncIpcError::new(if state.is_app_locked() {
                SyncIpcErrorCode::AppLocked
            } else {
                SyncIpcErrorCode::Aborted
            }));
        }
        let rep_state = phase_a
            .replica_states
            .get(&target.entry_id)
            .cloned()
            .unwrap_or_else(|| {
                if migrate_single_legacy {
                    PerReplicaSyncState {
                        self_manifest_seq: phase_a.legacy_self_manifest_seq,
                        space_etag: phase_a.legacy_space_etag.clone(),
                        self_manifest_etag: phase_a.legacy_self_manifest_etag.clone(),
                        device_manifest_seqs: phase_a.legacy_device_manifest_seqs.clone(),
                        device_manifest_hashes: phase_a.legacy_device_manifest_hashes.clone(),
                        known_active_devices: phase_a.legacy_known_active_devices.clone(),
                        pushed_hashes: BTreeMap::new(),
                    }
                } else {
                    PerReplicaSyncState::default()
                }
            });

        let out = match target.config {
            PreparedReplicaAdapterConfig::Gist(gist_cfg) => {
                if phase_a.vault_locked
                    && phase_a.epoch.credential_sync_enabled
                    && phase_a.has_indexed_live_credentials
                    && rep_state.self_manifest_seq == 0
                {
                    // [I-1] 方案 A fail-closed：已有已索引历史凭证且 Gist 尚未建立本地已知首包时，
                    // 锁库态拒调 run_gist_sync_round（0 PATCH），防建立缺凭证首包或误覆写远端包；
                    // 解锁重同步后 full_live_fallback 将携带全部未删除凭证建包。
                    let summary = String::from(
                        "sync_run replica_kind=gist status=vault_locked pushed=0 pulled=0 failed=0 error_code=vault_locked elapsed_ms=0",
                    );
                    replica_results.push(SyncReplicaRunSummaryDto {
                        replica_id: target.entry_id.clone(),
                        kind: target.kind,
                        status: SyncRunOutcomeStatus::VaultLocked,
                        pushed_count: 0,
                        pulled_count: 0,
                        failed_count: 0,
                        missing_or_corrupt_count: 0,
                        missing_device_count: 0,
                        uncommitted_uploaded_count: 0,
                        manifest_uploaded: false,
                        error_code: Some(String::from("vault_locked")),
                        remote_space_issue: RemoteSpaceManifestIssue::None,
                        redacted_summary: summary.clone(),
                    });
                    round_outputs.push((
                        target.entry_id,
                        target.kind,
                        SyncRoundOutput {
                            status: SyncRunOutcomeStatus::VaultLocked,
                            error_code: Some("vault_locked"),
                            remote_space_issue: RemoteSpaceManifestIssue::None,
                            manifest: cur_manifest.clone(),
                            space_etag: rep_state.space_etag,
                            self_manifest_seq: rep_state.self_manifest_seq,
                            self_manifest_etag: rep_state.self_manifest_etag,
                            manifest_uploaded: false,
                            uncommitted_uploaded_count: 0,
                            device_manifest_seqs: rep_state.device_manifest_seqs,
                            device_manifest_hashes: rep_state.device_manifest_hashes,
                            known_active_devices: rep_state.known_active_devices,
                            monotone_revoked_devices: cur_monotone_revoked.clone(),
                            remote_device_fingerprints: BTreeMap::new(),
                            remote_device_fingerprints_updated_at: BTreeMap::new(),
                            pushed: Vec::new(),
                            pulled: Vec::new(),
                            missing_or_corrupt_count: 0,
                            missing_device_count: 0,
                            failed_count: 0,
                            vault_locked_skipped_credentials: true,
                            credential_sync_remote_override: false,
                            overlap_status: ReplicaOverlapStatus::Ok,
                            redacted_summary: summary,
                        },
                    ));
                    continue;
                }
                let gist_adapter = match GistAdapter::new(gist_cfg).await {
                    Ok(a) => a,
                    Err(err) => {
                        let code = err.as_code();
                        let summary = format!(
                            "sync_run replica_kind={} status=failed pushed=0 pulled=0 failed=1 error_code={code} elapsed_ms=0",
                            target.kind.as_str()
                        );
                        replica_results.push(SyncReplicaRunSummaryDto {
                            replica_id: target.entry_id.clone(),
                            kind: target.kind,
                            status: SyncRunOutcomeStatus::Failed,
                            pushed_count: 0,
                            pulled_count: 0,
                            failed_count: 1,
                            missing_or_corrupt_count: 0,
                            missing_device_count: 0,
                            uncommitted_uploaded_count: 0,
                            manifest_uploaded: false,
                            error_code: Some(code.to_string()),
                            remote_space_issue: RemoteSpaceManifestIssue::None,
                            redacted_summary: summary,
                        });
                        continue;
                    }
                };
                let input = SyncRoundInput {
                    space_id: phase_a.epoch.space_id,
                    device_id: phase_a.epoch.device_id,
                    device_display_name: phase_a.device_display_name.clone(),
                    key_epoch: phase_a.epoch.key_epoch,
                    root_key: *phase_a.root_key,
                    previous_root_keys: prev_root_raw.clone(),
                    device_keypair: &phase_a.device_keypair,
                    manifest: cur_manifest.clone(),
                    self_manifest_seq: rep_state.self_manifest_seq,
                    device_manifest_seqs: rep_state.device_manifest_seqs,
                    device_manifest_hashes: rep_state.device_manifest_hashes,
                    known_active_devices: rep_state.known_active_devices,
                    monotone_revoked_devices: cur_monotone_revoked.clone(),
                    space_etag: rep_state.space_etag,
                    self_manifest_etag: rep_state.self_manifest_etag,
                    local_fingerprints: phase_a.local_fingerprints.clone(),
                    existing_records: phase_a.existing_records.clone(),
                    pending_pushes: phase_a.pending_pushes.clone(),
                    full_live_fallback: phase_a.full_live_fallback.as_deref(),
                    vault_locked: phase_a.vault_locked,
                    explicit_local_credential_sync: None,
                    now_unix_ms: now_unix_ms_i64(),
                };
                run_gist_sync_round(&gist_adapter, input, is_aborted).await
            }
            other => {
                let adapter = match build_adapter(other).await {
                    Ok(a) => a,
                    Err(err) => {
                        let code = err.as_code();
                        let summary = format!(
                            "sync_run replica_kind={} status=failed pushed=0 pulled=0 failed=1 error_code={code} elapsed_ms=0",
                            target.kind.as_str()
                        );
                        replica_results.push(SyncReplicaRunSummaryDto {
                            replica_id: target.entry_id.clone(),
                            kind: target.kind,
                            status: SyncRunOutcomeStatus::Failed,
                            pushed_count: 0,
                            pulled_count: 0,
                            failed_count: 1,
                            missing_or_corrupt_count: 0,
                            missing_device_count: 0,
                            uncommitted_uploaded_count: 0,
                            manifest_uploaded: false,
                            error_code: Some(code.to_string()),
                            remote_space_issue: RemoteSpaceManifestIssue::None,
                            redacted_summary: summary,
                        });
                        continue;
                    }
                };
                let input = SyncRoundInput {
                    space_id: phase_a.epoch.space_id,
                    device_id: phase_a.epoch.device_id,
                    device_display_name: phase_a.device_display_name.clone(),
                    key_epoch: phase_a.epoch.key_epoch,
                    root_key: *phase_a.root_key,
                    previous_root_keys: prev_root_raw.clone(),
                    device_keypair: &phase_a.device_keypair,
                    manifest: cur_manifest.clone(),
                    self_manifest_seq: rep_state.self_manifest_seq,
                    device_manifest_seqs: rep_state.device_manifest_seqs,
                    device_manifest_hashes: rep_state.device_manifest_hashes,
                    known_active_devices: rep_state.known_active_devices,
                    monotone_revoked_devices: cur_monotone_revoked.clone(),
                    space_etag: rep_state.space_etag,
                    self_manifest_etag: rep_state.self_manifest_etag,
                    local_fingerprints: phase_a.local_fingerprints.clone(),
                    existing_records: phase_a.existing_records.clone(),
                    pending_pushes: phase_a.pending_pushes.clone(),
                    full_live_fallback: None,
                    vault_locked: phase_a.vault_locked,
                    explicit_local_credential_sync: None,
                    now_unix_ms: now_unix_ms_i64(),
                };
                engine::run_replica_sync_round(adapter.as_ref(), input, is_aborted).await
            }
        };
        cur_monotone_revoked.extend(out.monotone_revoked_devices.iter().copied());
        if out.status != SyncRunOutcomeStatus::Failed
            && out.status != SyncRunOutcomeStatus::Aborted
            && out.manifest.key_epoch >= cur_manifest.key_epoch
        {
            cur_manifest = out.manifest.clone();
        }

        replica_results.push(SyncReplicaRunSummaryDto {
            replica_id: target.entry_id.clone(),
            kind: target.kind,
            status: out.status,
            pushed_count: out.pushed.len(),
            pulled_count: out.pulled.len(),
            failed_count: out.failed_count,
            missing_or_corrupt_count: out.missing_or_corrupt_count,
            missing_device_count: out.missing_device_count,
            uncommitted_uploaded_count: out.uncommitted_uploaded_count,
            manifest_uploaded: out.manifest_uploaded,
            error_code: out.error_code.map(String::from),
            remote_space_issue: out.remote_space_issue,
            redacted_summary: out.redacted_summary.clone(),
        });
        round_outputs.push((target.entry_id, target.kind, out));
    }

    // —— Phase C：重取全序锁、代数复核、重读 live 业务库合并、CAS 清 dirty_queue、预备份+原子写+逆序回滚 ——
    let (commit_result, needs_clear_service) = {
        let _sync_guard = state.sync_lock.lock().await;
        let _settings_guard = state.settings_lock.lock().await;
        let _th_guard = state.transfer_history_lock.lock().await;
        let _ch_guard = state.command_history_lock.lock().await;
        state
            .ensure_unlocked()
            .map_err(|_| SyncIpcError::app_locked())?;

        let _gate = state
            .credential_reference_gate
            .write()
            .expect("credential reference gate poisoned");

        let inner = (|| -> Result<SyncRunResultDto, SyncIpcError> {
            let rep_path = sync_replicas_path(&state.data_dir);
            let idx_path = sync_index_path(&state.data_dir);
            let mut store = SyncReplicasStore::load_or_default_strict(&rep_path)?;
            let mut idx = load_index_required(&idx_path)?;

            // Phase C 强制复核代数元组（任一变化立即丢弃拉取返回 Conflict！）
            let cur_rep_epoch = current_effective_replica_config_epoch(
                state,
                store.replica_config_epoch,
                idx.replica_config_epoch,
            );
            if idx.space_id != phase_a.epoch.space_id
                || idx.device_id != phase_a.epoch.device_id
                || idx.key_epoch != phase_a.epoch.key_epoch
                || idx.manifest.credential_sync_enabled != phase_a.epoch.credential_sync_enabled
                || cur_rep_epoch != phase_a.epoch.replica_config_epoch
            {
                let mut rt = state
                    .sync_runtime_state
                    .lock()
                    .expect("sync runtime state poisoned");
                rt.status = SyncSchedulerStatusDto::Failed;
                rt.last_error_code = Some(String::from("conflict"));
                return Err(SyncIpcError::new(SyncIpcErrorCode::Conflict));
            }

            let (vault_store_opt, cur_vault_gen) = {
                let slot = state.vault.lock().expect("vault slot poisoned");
                match &*slot {
                    VaultSlot::Unlocked { store, .. } => (
                        Some(Arc::clone(store)),
                        Some(state.vault_session_gen.load(Ordering::Acquire)),
                    ),
                    VaultSlot::Missing | VaultSlot::Locked => (None, None),
                }
            };
            let vault_changed = cur_vault_gen != phase_a.epoch.vault_session_gen;
            let mut vault_locked_skipped_credentials = phase_a.vault_locked || vault_changed;
            let can_write_creds =
                idx.manifest.credential_sync_enabled && !vault_changed && vault_store_opt.is_some();

            // 重读 live 业务库，用于 TOCTOU 感知合并与 CAS dirty_queue 移除。
            let live_snap_c =
                collect_live_records_snapshot(state, vault_store_opt.as_deref(), can_write_creds)?;
            let live_map_c = live_snap_c.map;
            let command_sync_active = live_snap_c.command_sync_active;
            let settings_field_updated_at_c = live_snap_c.settings_field_updated_at;
            let now_ms_c = now_unix_ms_u128() as u64;

            let bm_path = state.data_dir.join(BOOKMARKS_FILE_NAME);
            let settings_path = state.data_dir.join(SETTINGS_FILE_NAME);
            let th_path = state.data_dir.join(TRANSFER_HISTORY_FILE_NAME);
            let ch_path = state.data_dir.join(COMMAND_HISTORY_FILE_NAME);
            let vault_path = state.data_dir.join(VAULT_FILE_NAME);

            let (mut bms_next, mut grps_next) = (state.bookmarks.list(), state.groups.list());
            let mut bms_changed = false;
            let s_loaded = settings::load(&settings_path);
            ensure_settings_load_ok(s_loaded.state)?;
            let mut settings_next = s_loaded.file;
            let mut settings_changed = false;
            let th_loaded = transfer_history::load(&th_path);
            ensure_transfer_history_load_ok(th_loaded.state)?;
            let mut th_next = th_loaded.file;
            let mut th_changed = false;
            let ch_loaded = command_history::load(&ch_path);
            ensure_command_history_load_ok(ch_loaded.state)?;
            let mut ch_next = ch_loaded.file;
            let mut ch_changed = false;

            let mut vault_mem_commit: Option<VaultMemCommit> = None;
            let prev_vault_snap = vault_store_opt.as_ref().map(|s| s.document_snapshot());
            let mut next_creds_state = prev_vault_snap.clone();
            let mut vault_changed_flag = false;

            let is_first_sync = idx.records.is_empty();
            let mut applied_pulled_ids: BTreeSet<RecordId> = BTreeSet::new();
            let mut conflict_added_count = 0usize;
            let mut uncommitted_uploaded_total = 0usize;
            let mut missing_or_corrupt_total = 0usize;
            let mut missing_device_total = 0usize;
            let mut failed_total = 0usize;
            let mut credential_sync_remote_override = false;
            let mut remote_space_issue = RemoteSpaceManifestIssue::None;
            let mut last_error_code: Option<String> = None;
            let mut any_success = false;
            let mut any_partial = false;
            let mut any_aborted = false;
            let mut any_failed = false;

            let root_key = unseal_root_key_for_epoch(&idx, idx.key_epoch)?;
            let mut pushed_candidates: BTreeMap<RecordId, PushedRecordInfo> = BTreeMap::new();
            let mut all_pulled: Vec<PulledRecord> = Vec::new();
            let vault_file_exists = path_exists_no_follow(&vault_path);

            for (rep_id, _kind, out) in round_outputs {
                if out.remote_space_issue != RemoteSpaceManifestIssue::None {
                    remote_space_issue = out.remote_space_issue;
                }
                if let Some(code) = out.error_code {
                    last_error_code = Some(code.to_string());
                }
                vault_locked_skipped_credentials |= out.vault_locked_skipped_credentials;
                credential_sync_remote_override |= out.credential_sync_remote_override;
                uncommitted_uploaded_total =
                    uncommitted_uploaded_total.saturating_add(out.uncommitted_uploaded_count);
                missing_or_corrupt_total =
                    missing_or_corrupt_total.saturating_add(out.missing_or_corrupt_count);
                missing_device_total =
                    missing_device_total.saturating_add(out.missing_device_count);
                failed_total = failed_total.saturating_add(out.failed_count);

                match out.status {
                    SyncRunOutcomeStatus::Success => any_success = true,
                    SyncRunOutcomeStatus::PartialSuccess => any_partial = true,
                    SyncRunOutcomeStatus::VaultLocked => vault_locked_skipped_credentials = true,
                    SyncRunOutcomeStatus::Aborted => any_aborted = true,
                    SyncRunOutcomeStatus::Failed => any_failed = true,
                }

                // 全局吊销集合只增不减；其余 seq/hash/etag/known_active 按副本严格隔离写入 replica_states！
                idx.monotone_revoked_devices
                    .extend(out.monotone_revoked_devices.iter().copied());
                let rep_state = idx.replica_states.entry(rep_id.clone()).or_default();
                rep_state
                    .known_active_devices
                    .extend(out.known_active_devices.iter().copied());
                for (d, seq) in &out.device_manifest_seqs {
                    let cur = rep_state.device_manifest_seqs.entry(*d).or_insert(0);
                    if *seq >= *cur {
                        *cur = *seq;
                        if let Some(h) = out.device_manifest_hashes.get(d) {
                            rep_state.device_manifest_hashes.insert(*d, *h);
                        }
                    }
                }
                idx.known_active_devices
                    .extend(out.known_active_devices.iter().copied());
                // F-5: 严格按 updated_at_unix_ms > cur_ts 更新远端指纹（304 空映射与同时间戳绝不震荡覆盖！）。
                for (d, fps) in out.remote_device_fingerprints {
                    let incoming_ts = out
                        .remote_device_fingerprints_updated_at
                        .get(&d)
                        .copied()
                        .unwrap_or(0);
                    let cur_ts = idx.remote_device_fingerprints_updated_at.get(&d).copied();
                    if cur_ts.is_none_or(|prev| incoming_ts > prev) {
                        idx.remote_device_fingerprints.insert(d, fps);
                        idx.remote_device_fingerprints_updated_at
                            .insert(d, incoming_ts);
                    }
                }
                if out.status != SyncRunOutcomeStatus::Failed
                    && out.status != SyncRunOutcomeStatus::Aborted
                {
                    rep_state.self_manifest_seq =
                        rep_state.self_manifest_seq.max(out.self_manifest_seq);
                    rep_state.space_etag = out.space_etag.clone();
                    rep_state.self_manifest_etag = out.self_manifest_etag.clone();
                    idx.self_manifest_seq = idx.self_manifest_seq.max(out.self_manifest_seq);
                    if phase_a.all_enabled_replica_ids.len() == 1 {
                        idx.space_etag = out.space_etag;
                        idx.self_manifest_etag = out.self_manifest_etag;
                    }
                    // 仅保留远端吊销并集，绝不降低本地 key_epoch！
                    if out.manifest.key_epoch >= idx.key_epoch {
                        idx.manifest.device_registry = out.manifest.device_registry;
                        idx.manifest.revoked_devices = out.manifest.revoked_devices;
                        idx.manifest.transfer_history_cleared_at_unix_ms =
                            out.manifest.transfer_history_cleared_at_unix_ms;
                        idx.manifest.command_history_cleared_at_unix_ms =
                            out.manifest.command_history_cleared_at_unix_ms;
                    }
                }

                // I-1 + C-1：仅在 manifest_uploaded == true 且匹配当前 live 时记录该副本已确认提交。
                if out.manifest_uploaded {
                    for p in out.pushed {
                        if vault_changed && p.kind == RecordKind::Credential {
                            continue;
                        }
                        if record_is_still_matching_live(&p, &live_map_c) {
                            rep_state
                                .pushed_hashes
                                .insert(p.id.clone(), (p.content_hash, p.deleted));
                            pushed_candidates.entry(p.id.clone()).or_insert(p);
                        }
                    }
                }
                all_pulled.extend(out.pulled);

                if let Some(entry) = store.replicas.iter_mut().find(|r| r.id == rep_id) {
                    entry.last_sync_at_unix_ms = Some(now_unix_ms_i64());
                    entry.last_error_code = out.error_code.map(String::from);
                }
            }

            // 合并已拉取记录（基于 Phase C 最新 live 状态；去重同一远端版本）。
            let mut merged_meta_updates: Vec<(RecordId, LocalRecordMeta)> = Vec::new();
            let mut conflicts_to_upsert: Vec<ConflictEntry> = Vec::new();
            let mut max_lamport = idx.lamport_clock;
            let mut seen_pulled: BTreeSet<(RecordId, u64, DeviceId, [u8; 32], bool)> =
                BTreeSet::new();

            for pr in all_pulled {
                let entry = pr.entry;
                if !seen_pulled.insert((
                    entry.id.clone(),
                    entry.revision.counter,
                    entry.revision.device_id,
                    entry.content_hash,
                    entry.deleted,
                )) {
                    continue;
                }
                max_lamport = max_lamport.max(entry.revision.counter);
                if entry.kind == RecordKind::Credential && !can_write_creds {
                    vault_locked_skipped_credentials = true;
                    continue;
                }
                if entry.kind == RecordKind::CommandEvent && !command_sync_active {
                    continue;
                }
                if entry.kind == RecordKind::Setting && entry.deleted {
                    missing_or_corrupt_total += 1;
                    continue;
                }
                if entry.kind == RecordKind::ConnectionEvent {
                    continue;
                }

                // 解析远端载荷以提取冲突辅助字段（SEC-1 hint / is_host_owned / has_totp）。
                let (remote_is_host_owned, remote_has_totp, remote_hint) =
                    if !entry.deleted && entry.kind == RecordKind::Credential {
                        match serde_json::from_slice::<CredentialPayload>(&pr.plaintext) {
                            Ok(cp) => (
                                cp.is_host_owned,
                                cp.totp.is_some(),
                                format_target_hint(&cp),
                            ),
                            Err(_) => {
                                missing_or_corrupt_total += 1;
                                continue;
                            }
                        }
                    } else {
                        (false, false, None)
                    };

                let remote_input = MergeInputRecord {
                    id: entry.id.clone(),
                    kind: entry.kind,
                    revision: entry.revision,
                    content_hash: entry.content_hash,
                    deleted: entry.deleted,
                    is_host_owned: remote_is_host_owned,
                    has_totp: remote_has_totp,
                    remote_target_hint: remote_hint.clone(),
                    invalid_reason: None,
                };

                // 计算 Phase C 真实本地合并输入（若 Phase B 期间本地发生并发修改，构造新 revision 避免静默覆盖！）。
                let idx_meta = idx.records.get(&entry.id);
                let live_opt = live_map_c.get(&entry.id);
                let (local_input_opt, local_ct_b64, local_deleted_flag) = match (idx_meta, live_opt) {
                    (Some(meta), Some(live)) if live.content_hash != meta.content_hash || meta.deleted => {
                        let bumped_rev = Revision {
                            counter: meta.revision.counter.max(max_lamport).saturating_add(1),
                            device_id: idx.device_id,
                        };
                        max_lamport = max_lamport.max(bumped_rev.counter);
                        let ct = tk_core::sync::crypto::encrypt_record(
                            &root_key,
                            idx.space_id,
                            idx.key_epoch,
                            live.kind.as_u8(),
                            false,
                            bumped_rev.counter,
                            bumped_rev.device_id,
                            &live.content_hash,
                            &entry.id,
                            &live.plaintext,
                        )
                        .map(|b| encode_base64_standard(&b))
                        .unwrap_or_default();
                        let effective_rev = if entry.kind == RecordKind::Setting
                            && let Some(key) = entry.id.strip_prefix("setting:")
                        {
                            resolve_setting_local_revision(
                                key,
                                &settings_field_updated_at_c,
                                entry.revision,
                                entry.updated_at_unix_ms,
                                idx.device_id,
                                false,
                                true,
                                now_ms_c,
                                bumped_rev,
                            )
                        } else {
                            bumped_rev
                        };
                        (
                            Some(MergeInputRecord {
                                id: entry.id.clone(),
                                kind: live.kind,
                                revision: effective_rev,
                                content_hash: live.content_hash,
                                deleted: false,
                                is_host_owned: live.is_host_owned,
                                has_totp: live.has_totp,
                                remote_target_hint: live.remote_target_hint.clone(),
                                invalid_reason: None,
                            }),
                            ct,
                            false,
                        )
                    }
                    (Some(meta), None) if !meta.deleted => {
                        // Phase B 期间本地被离线删除！视为本地墓碑与远端竞争。
                        let bumped_rev = Revision {
                            counter: meta.revision.counter.max(max_lamport).saturating_add(1),
                            device_id: idx.device_id,
                        };
                        max_lamport = max_lamport.max(bumped_rev.counter);
                        let empty_hash = compute_content_hash(&[]);
                        (
                            Some(MergeInputRecord {
                                id: entry.id.clone(),
                                kind: meta.kind,
                                revision: bumped_rev,
                                content_hash: empty_hash,
                                deleted: true,
                                is_host_owned: false,
                                has_totp: false,
                                remote_target_hint: None,
                                invalid_reason: None,
                            }),
                            String::new(),
                            true,
                        )
                    }
                    (Some(meta), Some(live)) => {
                        let ct = tk_core::sync::crypto::encrypt_record(
                            &root_key,
                            idx.space_id,
                            idx.key_epoch,
                            live.kind.as_u8(),
                            false,
                            meta.revision.counter,
                            meta.revision.device_id,
                            &live.content_hash,
                            &entry.id,
                            &live.plaintext,
                        )
                        .map(|b| encode_base64_standard(&b))
                        .unwrap_or_default();
                        let effective_rev = if entry.kind == RecordKind::Setting
                            && let Some(key) = entry.id.strip_prefix("setting:")
                        {
                            resolve_setting_local_revision(
                                key,
                                &settings_field_updated_at_c,
                                entry.revision,
                                entry.updated_at_unix_ms,
                                idx.device_id,
                                false,
                                false,
                                now_ms_c,
                                meta.revision,
                            )
                        } else {
                            meta.revision
                        };
                        (
                            Some(MergeInputRecord {
                                id: entry.id.clone(),
                                kind: meta.kind,
                                revision: effective_rev,
                                content_hash: meta.content_hash,
                                deleted: false,
                                is_host_owned: live.is_host_owned,
                                has_totp: live.has_totp,
                                remote_target_hint: live.remote_target_hint.clone(),
                                invalid_reason: None,
                            }),
                            ct,
                            false,
                        )
                    }
                    (Some(meta), None) => (
                        Some(MergeInputRecord {
                            id: entry.id.clone(),
                            kind: meta.kind,
                            revision: meta.revision,
                            content_hash: meta.content_hash,
                            deleted: meta.deleted,
                            is_host_owned: false,
                            has_totp: false,
                            remote_target_hint: None,
                            invalid_reason: None,
                        }),
                        String::new(),
                        meta.deleted,
                    ),
                    (None, Some(live)) => {
                        // I-4：首同步且本地已有同 ID 记录，若内容或删除态不同，绝不按 UUID 字典序随机胜出，直接入冲突队列！
                        let rev = Revision {
                            counter: entry.revision.counter.max(max_lamport).saturating_add(1),
                            device_id: idx.device_id,
                        };
                        max_lamport = max_lamport.max(rev.counter);
                        let ct = tk_core::sync::crypto::encrypt_record(
                            &root_key,
                            idx.space_id,
                            idx.key_epoch,
                            live.kind.as_u8(),
                            false,
                            rev.counter,
                            rev.device_id,
                            &live.content_hash,
                            &entry.id,
                            &live.plaintext,
                        )
                        .map(|b| encode_base64_standard(&b))
                        .unwrap_or_default();
                        let same_content =
                            live.content_hash == entry.content_hash && !entry.deleted;
                        if !same_content
                            && !matches!(
                                entry.kind,
                                RecordKind::Setting | RecordKind::TransferEvent
                            )
                        {
                            let is_ho = live.is_host_owned || remote_is_host_owned;
                            let mut allowed = allowed_resolutions_for(entry.kind, is_ho);
                            if entry.deleted {
                                allowed.retain(|r| *r != ConflictResolution::KeepBoth);
                            }
                            let remote_ct_b64 = encode_base64_standard(
                                &tk_core::sync::crypto::encrypt_record(
                                    &root_key,
                                    idx.space_id,
                                    idx.key_epoch,
                                    entry.kind.as_u8(),
                                    entry.deleted,
                                    entry.revision.counter,
                                    entry.revision.device_id,
                                    &entry.content_hash,
                                    &entry.id,
                                    &pr.plaintext,
                                )?,
                            );
                            conflicts_to_upsert.push(ConflictEntry {
                                record_id: entry.id.clone(),
                                kind: entry.kind,
                                is_host_owned: is_ho,
                                has_totp: live.has_totp || remote_has_totp,
                                remote_target_hint: remote_hint.clone(),
                                invalid_reason: None,
                                local_revision: rev,
                                remote_revision: entry.revision,
                                remote_content_hash: Some(entry.content_hash),
                                remote_deleted: entry.deleted,
                                local_deleted: false,
                                key_epoch: idx.key_epoch,
                                local_ciphertext_b64: ct,
                                remote_ciphertext_b64: remote_ct_b64,
                                detected_at_unix_ms: now_unix_ms_i64(),
                            });
                            conflict_added_count += 1;
                            continue;
                        }
                        let local_rev = if entry.kind == RecordKind::Setting
                            && let Some(key) = entry.id.strip_prefix("setting:")
                        {
                            // Phase 2b I-1（F-2 / T2-C1）：未索引本地 Setting 采用确定性 field_updated_at_unix_ms LWW 比较，
                            // 无修改时间戳（含迁移默认值）直接 AcceptRemote；绝不盲用随机 UUID 掷硬币！
                            resolve_setting_local_revision(
                                key,
                                &settings_field_updated_at_c,
                                entry.revision,
                                entry.updated_at_unix_ms,
                                idx.device_id,
                                true,
                                false,
                                now_ms_c,
                                Revision {
                                    counter: entry.revision.counter,
                                    device_id: idx.device_id,
                                },
                            )
                        } else {
                            Revision {
                                counter: entry.revision.counter,
                                device_id: idx.device_id,
                            }
                        };
                        (
                            Some(MergeInputRecord {
                                id: entry.id.clone(),
                                kind: live.kind,
                                revision: local_rev,
                                content_hash: live.content_hash,
                                deleted: false,
                                is_host_owned: live.is_host_owned,
                                has_totp: live.has_totp,
                                remote_target_hint: live.remote_target_hint.clone(),
                                invalid_reason: None,
                            }),
                            ct,
                            false,
                        )
                    }
                    (None, None) => (None, String::new(), false),
                };

                // 若本地已有冲突或本次合并判为冲突，均不得静默覆盖！
                let outcome = merge_record(local_input_opt.as_ref(), &remote_input, is_first_sync)?;
                match outcome {
                    MergeOutcome::NoOp => {
                        merged_meta_updates.push((
                            entry.id,
                            LocalRecordMeta {
                                kind: entry.kind,
                                revision: entry.revision,
                                content_hash: entry.content_hash,
                                deleted: entry.deleted,
                                conflict_state: false,
                            },
                        ));
                    }
                    MergeOutcome::KeepLocal => {}
                    MergeOutcome::Conflict(mc) => {
                        // 使用当前根密钥与当前 key_epoch 重新封装远端载荷，确保冲突中心裁决可精确验真 AAD（含 remote_deleted）。
                        let remote_ct_b64 = encode_base64_standard(
                            &tk_core::sync::crypto::encrypt_record(
                                &root_key,
                                idx.space_id,
                                idx.key_epoch,
                                entry.kind.as_u8(),
                                entry.deleted,
                                entry.revision.counter,
                                entry.revision.device_id,
                                &entry.content_hash,
                                &entry.id,
                                &pr.plaintext,
                            )?,
                        );
                        conflicts_to_upsert.push(ConflictEntry {
                            record_id: mc.record_id,
                            kind: mc.kind,
                            is_host_owned: mc.is_host_owned,
                            has_totp: mc.has_totp,
                            remote_target_hint: mc.remote_target_hint,
                            invalid_reason: mc.invalid_reason,
                            local_revision: mc.local_revision,
                            remote_revision: mc.remote_revision,
                            remote_content_hash: Some(entry.content_hash),
                            remote_deleted: entry.deleted,
                            local_deleted: local_deleted_flag,
                            key_epoch: idx.key_epoch,
                            local_ciphertext_b64: local_ct_b64,
                            remote_ciphertext_b64: remote_ct_b64,
                            detected_at_unix_ms: now_unix_ms_i64(),
                        });
                        conflict_added_count += 1;
                    }
                    MergeOutcome::AcceptRemote => {
                        let applied = match entry.kind {
                            RecordKind::Bookmark => {
                                if entry.deleted {
                                    if let Some(id_str) = entry.id.strip_prefix("bookmark:")
                                        && let Ok(bm_id) = Uuid::parse_str(id_str)
                                    {
                                        // C-2：凭证库锁定或 vault_session_gen 变更导致无法核查 host-owned 绑定时，
                                        // 严禁应用远端书签墓碑删除（保留书签与原元数据，标 vault_locked_skipped_credentials）。
                                        if next_creds_state.is_none() && vault_file_exists {
                                            vault_locked_skipped_credentials = true;
                                            false
                                        } else {
                                            let has_owner_ref = next_creds_state
                                                .as_ref()
                                                .is_some_and(|(_, bindings, _)| {
                                                    bindings
                                                        .values()
                                                        .any(|b| b.owner_bookmark_id == bm_id)
                                                });
                                            if has_owner_ref {
                                                missing_or_corrupt_total += 1;
                                                false
                                            } else {
                                                bms_next.retain(|b| b.id != bm_id);
                                                bms_changed = true;
                                                true
                                            }
                                        }
                                    } else {
                                        false
                                    }
                                } else if let Ok(bm) =
                                    serde_json::from_slice::<Bookmark>(&pr.plaintext)
                                {
                                    if let Some(pos) = bms_next.iter().position(|b| b.id == bm.id) {
                                        bms_next[pos] = bm;
                                    } else {
                                        bms_next.push(bm);
                                    }
                                    bms_changed = true;
                                    true
                                } else {
                                    missing_or_corrupt_total += 1;
                                    false
                                }
                            }
                            RecordKind::Group => {
                                if entry.deleted {
                                    if let Some(id_str) = entry.id.strip_prefix("group:")
                                        && let Ok(gid) = Uuid::parse_str(id_str)
                                    {
                                        grps_next.retain(|g| g.id != gid);
                                        bms_changed = true;
                                        true
                                    } else {
                                        false
                                    }
                                } else if let Ok(grp) =
                                    serde_json::from_slice::<Group>(&pr.plaintext)
                                {
                                    if let Some(pos) = grps_next.iter().position(|g| g.id == grp.id) {
                                        grps_next[pos] = grp;
                                    } else {
                                        grps_next.push(grp);
                                    }
                                    bms_changed = true;
                                    true
                                } else {
                                    missing_or_corrupt_total += 1;
                                    false
                                }
                            }
                            RecordKind::Setting => {
                                if let Some(key) = entry.id.strip_prefix("setting:")
                                    && let Ok(val) =
                                        serde_json::from_slice::<serde_json::Value>(&pr.plaintext)
                                    && apply_setting_value(&mut settings_next, key, &val)
                                {
                                    let clamped_ts =
                                        clamp_remote_setting_ts(entry.updated_at_unix_ms, now_ms_c);
                                    if clamped_ts > 0 {
                                        settings_next
                                            .field_updated_at_unix_ms
                                            .insert(key.to_string(), clamped_ts);
                                    }
                                    settings_changed = true;
                                    true
                                } else {
                                    missing_or_corrupt_total += 1;
                                    false
                                }
                            }
                            RecordKind::TransferEvent => {
                                if entry.deleted {
                                    if let Some(hkey) = entry.id.strip_prefix("transfer:") {
                                        let removed_meta = th_next
                                            .records
                                            .iter()
                                            .find(|r| r.history_key == hkey)
                                            .map(|r| (r.id, r.finished_at_unix_ms));
                                        th_next.records.retain(|r| r.history_key != hkey);
                                        if !th_next.tombstones.iter().any(|t| t.history_key == hkey) {
                                            let (tid, fin) = removed_meta
                                                .unwrap_or((0, now_unix_ms_u128() as u64));
                                            th_next.tombstones.push(
                                                tk_core::transfer_history::TransferHistoryTombstone {
                                                    history_key: hkey.to_string(),
                                                    id: tid,
                                                    finished_at_unix_ms: fin,
                                                },
                                            );
                                        }
                                        th_changed = true;
                                        true
                                    } else {
                                        false
                                    }
                                } else if let Ok(tr) =
                                    serde_json::from_slice::<TransferHistoryRecord>(&pr.plaintext)
                                {
                                    let tomb_keys: HashSet<String> = th_next
                                        .tombstones
                                        .iter()
                                        .map(|t| t.history_key.clone())
                                        .collect();
                                    match should_accept_transfer_event(
                                        &tr.history_key,
                                        tr.finished_at_unix_ms,
                                        th_next.cleared_at_unix_ms,
                                        &tomb_keys,
                                    ) {
                                        Ok(true) => {
                                            if let Some(pos) = th_next
                                                .records
                                                .iter()
                                                .position(|r| r.history_key == tr.history_key)
                                            {
                                                th_next.records[pos] = tr;
                                            } else {
                                                th_next.records.push(tr);
                                            }
                                            th_changed = true;
                                            true
                                        }
                                        Ok(false) => true,
                                        Err(_) => {
                                            missing_or_corrupt_total += 1;
                                            false
                                        }
                                    }
                                } else {
                                    missing_or_corrupt_total += 1;
                                    false
                                }
                            }
                            RecordKind::CommandEvent => {
                                if entry.deleted {
                                    if let Some(id_str) = entry.id.strip_prefix("command:")
                                        && let Ok(cid) = Uuid::parse_str(id_str)
                                    {
                                        ch_next.entries.retain(|e| e.id != cid);
                                        if !ch_next.tombstones.iter().any(|t| t.id == cid) {
                                            ch_next.tombstones.push(
                                                tk_core::command_history::CommandHistoryTombstone {
                                                    id: cid,
                                                    deleted_at_unix_ms: now_unix_ms_u128() as u64,
                                                },
                                            );
                                        }
                                        ch_changed = true;
                                        true
                                    } else {
                                        false
                                    }
                                } else if let Ok(ce) =
                                    serde_json::from_slice::<CommandHistoryEntry>(&pr.plaintext)
                                {
                                    if !is_sensitive_command(&ce.command) {
                                        if let Some(pos) =
                                            ch_next.entries.iter().position(|e| e.id == ce.id)
                                        {
                                            ch_next.entries[pos] = ce;
                                        } else {
                                            ch_next.entries.push(ce);
                                        }
                                        ch_changed = true;
                                    }
                                    true
                                } else {
                                    missing_or_corrupt_total += 1;
                                    false
                                }
                            }
                            RecordKind::Credential => {
                                if let Some((creds, bindings, owned)) = next_creds_state.as_mut() {
                                    if entry.deleted {
                                        if let Some(id_str) = entry.id.strip_prefix("credential:")
                                            && let Ok(cid) = Uuid::parse_str(id_str)
                                        {
                                            creds.retain(|c| c.id != cid);
                                            bindings.remove(&cid);
                                            owned.remove(&cid);
                                            vault_changed_flag = true;
                                            true
                                        } else {
                                            false
                                        }
                                    } else if let Ok(cp) =
                                        serde_json::from_slice::<CredentialPayload>(&pr.plaintext)
                                    {
                                        match cp.to_credential() {
                                            Ok(mut cred) => {
                                                cred.id = cp.id;
                                                if cp.is_host_owned {
                                                    // SEC-1 硬红线：远端 host-owned 强制 LegacyUnconfirmed + target = None！
                                                    let Some(owner) = cp.owner_bookmark_id else {
                                                        missing_or_corrupt_total += 1;
                                                        continue;
                                                    };
                                                    let owner_exists =
                                                        bms_next.iter().any(|b| b.id == owner);
                                                    if !owner_exists {
                                                        missing_or_corrupt_total += 1;
                                                        continue;
                                                    }
                                                    bindings.insert(
                                                        cred.id,
                                                        tk_core::credentials::HostBinding::legacy(
                                                            owner,
                                                        ),
                                                    );
                                                    owned.insert(cred.id);
                                                } else {
                                                    bindings.remove(&cred.id);
                                                    owned.remove(&cred.id);
                                                }
                                                if let Some(pos) =
                                                    creds.iter().position(|c| c.id == cred.id)
                                                {
                                                    creds[pos] = cred;
                                                } else {
                                                    creds.push(cred);
                                                }
                                                vault_changed_flag = true;
                                                true
                                            }
                                            Err(_) => {
                                                missing_or_corrupt_total += 1;
                                                false
                                            }
                                        }
                                    } else {
                                        missing_or_corrupt_total += 1;
                                        false
                                    }
                                } else {
                                    vault_locked_skipped_credentials = true;
                                    false
                                }
                            }
                            RecordKind::ConnectionEvent => false,
                        };
                        if applied {
                            applied_pulled_ids.insert(entry.id.clone());
                            merged_meta_updates.push((
                                entry.id,
                                LocalRecordMeta {
                                    kind: entry.kind,
                                    revision: entry.revision,
                                    content_hash: entry.content_hash,
                                    deleted: entry.deleted,
                                    conflict_state: false,
                                },
                            ));
                        }
                    }
                }
            }

            // 预备份 + 固定顺序原子写 + 逆序回滚 + Phase D 失败锁库。
            let mut planned: Vec<PlannedFileWrite> = Vec::new();
            let mut next_bm_mem: Option<(Vec<Bookmark>, Vec<Group>)> = None;

            if bms_changed {
                let (bm_existed, bm_old) = read_existing_file_snapshot(&bm_path)?;
                let bms_clone = bms_next.clone();
                let grps_clone = grps_next.clone();
                let prepared = state
                    .bookmarks
                    .prepare_snapshot_doc(|bms, grps| {
                        *bms = bms_clone;
                        *grps = grps_clone;
                    })
                    .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Io))?;
                next_bm_mem = Some((prepared.next_bookmarks, prepared.next_groups));
                planned.push(PlannedFileWrite {
                    file_name: BOOKMARKS_FILE_NAME,
                    path: bm_path,
                    existed: bm_existed,
                    old_bytes: bm_old,
                    new_bytes: Zeroizing::new(prepared.encoded_bytes),
                    backup_path: None,
                    is_vault: false,
                });
            }
            if settings_changed {
                let (s_existed, s_old) = read_existing_file_snapshot(&settings_path)?;
                let bytes = Zeroizing::new(
                    serde_json::to_vec_pretty(&settings_next)
                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
                );
                planned.push(PlannedFileWrite {
                    file_name: SETTINGS_FILE_NAME,
                    path: settings_path,
                    existed: s_existed,
                    old_bytes: s_old,
                    new_bytes: bytes,
                    backup_path: None,
                    is_vault: false,
                });
            }
            if th_changed {
                let (th_existed, th_old) = read_existing_file_snapshot(&th_path)?;
                let bytes = Zeroizing::new(
                    serde_json::to_vec_pretty(&th_next)
                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
                );
                planned.push(PlannedFileWrite {
                    file_name: TRANSFER_HISTORY_FILE_NAME,
                    path: th_path,
                    existed: th_existed,
                    old_bytes: th_old,
                    new_bytes: bytes,
                    backup_path: None,
                    is_vault: false,
                });
            }
            if ch_changed {
                let (ch_existed, ch_old) = read_existing_file_snapshot(&ch_path)?;
                let bytes = Zeroizing::new(
                    serde_json::to_vec_pretty(&ch_next)
                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
                );
                planned.push(PlannedFileWrite {
                    file_name: COMMAND_HISTORY_FILE_NAME,
                    path: ch_path,
                    existed: ch_existed,
                    old_bytes: ch_old,
                    new_bytes: bytes,
                    backup_path: None,
                    is_vault: false,
                });
            }
            if vault_changed_flag
                && let (Some(store_v), Some((prev_c, prev_b, prev_o)), Some((next_c, next_b, next_o))) =
                    (vault_store_opt.clone(), prev_vault_snap, next_creds_state)
            {
                let (v_existed, v_old) = read_existing_file_snapshot(&vault_path)?;
                let bytes = Zeroizing::new(
                    store_v
                        .encode_document_bytes(&next_c, &next_b, &next_o)
                        .map_err(|_| SyncIpcError::new(SyncIpcErrorCode::Internal))?,
                );
                vault_mem_commit = Some(VaultMemCommit {
                    store: store_v,
                    prev_creds: prev_c,
                    prev_bindings: prev_b,
                    prev_owned: prev_o,
                    next_creds: next_c,
                    next_bindings: next_b,
                    next_owned: next_o,
                });
                planned.push(PlannedFileWrite {
                    file_name: VAULT_FILE_NAME,
                    path: vault_path,
                    existed: v_existed,
                    old_bytes: v_old,
                    new_bytes: bytes,
                    backup_path: None,
                    is_vault: true,
                });
            }

            if !planned.is_empty() {
                let file_names: Vec<&str> = planned.iter().map(|p| p.file_name).collect();
                let suffix = unique_snapshot_backup_suffix(
                    &state.data_dir,
                    &file_names,
                    now_unix_ms_u128(),
                );
                let mut created_backups: Vec<PathBuf> = Vec::new();
                for p in &mut planned {
                    if p.existed {
                        let bak_path = state
                            .data_dir
                            .join(format!("{}{SNAPSHOT_BACKUP_INFIX}{suffix}", p.file_name));
                        if write_backup_new(&bak_path, &p.old_bytes).is_err() {
                            for b in created_backups {
                                let _ = std::fs::remove_file(b);
                            }
                            return Err(SyncIpcError::new(SyncIpcErrorCode::BackupFailed));
                        }
                        created_backups.push(bak_path.clone());
                        p.backup_path = Some(bak_path);
                    }
                }
                let mut written_indices: Vec<usize> = Vec::new();
                let mut write_failed = false;
                for (i, p) in planned.iter().enumerate() {
                    if write_target_atomic_step(i, &p.path, &p.new_bytes).is_err() {
                        write_failed = true;
                        break;
                    }
                    written_indices.push(i);
                }
                if write_failed {
                    let mut rollback_failed = false;
                    let mut vault_involved = false;
                    for i in written_indices.into_iter().rev() {
                        let p = &planned[i];
                        if p.is_vault {
                            vault_involved = true;
                        }
                        if rollback_target_step(i, &p.path, p.existed, &p.old_bytes).is_err() {
                            rollback_failed = true;
                        }
                    }
                    if rollback_failed && vault_involved {
                        {
                            let mut slot = state.vault.lock().expect("vault slot poisoned");
                            *slot = VaultSlot::Locked;
                            state.vault_session_gen.fetch_add(1, Ordering::AcqRel);
                        }
                        state.clear_pending_snapshot_preview();
                    }
                    let code = if rollback_failed {
                        SyncIpcErrorCode::RollbackIncomplete
                    } else {
                        SyncIpcErrorCode::Io
                    };
                    return Err(SyncIpcError::with_backup_suffix(code, suffix));
                }

                if let Some((nb, ng)) = next_bm_mem {
                    state.bookmarks.replace_collections_in_memory(nb, ng, true);
                }
                if let Some(commit) = vault_mem_commit {
                    if commit
                        .store
                        .restore_document(
                            commit.next_creds.clone(),
                            commit.next_bindings,
                            commit.next_owned,
                        )
                        .is_err()
                    {
                        // 磁盘已写但内存提交失败：fail-closed 锁回凭证库并报错（I-5）。
                        {
                            let mut slot = state.vault.lock().expect("vault slot poisoned");
                            *slot = VaultSlot::Locked;
                            state.vault_session_gen.fetch_add(1, Ordering::AcqRel);
                        }
                        state.clear_pending_snapshot_preview();
                        return Err(SyncIpcError::new(SyncIpcErrorCode::RollbackIncomplete));
                    }
                    commit.store.mark_schema_current();
                    let mut slot = state.vault.lock().expect("vault slot poisoned");
                    if let VaultSlot::Unlocked { index, .. } = &mut *slot {
                        *index = commit.next_creds;
                    }
                }
            }
            let pulled_applied_count = applied_pulled_ids.len();

            // 更新索引元数据与冲突队列（I-4：同步置位 idx.records[id].conflict_state = true）。
            idx.lamport_clock = max_lamport;
            for (rid, meta) in merged_meta_updates {
                idx.records.insert(rid, meta);
            }
            for c in conflicts_to_upsert {
                let c_id = c.record_id.clone();
                let c_kind = c.kind;
                let c_rev = c.local_revision;
                let c_del = c.local_deleted;
                let c_hash_fallback = live_map_c
                    .get(&c_id)
                    .map(|l| l.content_hash)
                    .or(c.remote_content_hash)
                    .unwrap_or([0u8; 32]);
                if let Some(pos) = idx.conflicts.iter().position(|e| e.record_id == c.record_id) {
                    idx.conflicts[pos] = c;
                } else {
                    idx.conflicts.push(c);
                }
                if let Some(meta) = idx.records.get_mut(&c_id) {
                    meta.conflict_state = true;
                } else {
                    idx.records.insert(
                        c_id,
                        LocalRecordMeta {
                            kind: c_kind,
                            revision: c_rev,
                            content_hash: c_hash_fallback,
                            deleted: c_del,
                            conflict_state: true,
                        },
                    );
                }
            }

            // C-1 + I-1：仅当本轮及全部启用的副本（WebDAV/S3/Gist）均已通过 manifest_uploaded=true 确认提交
            // 且仍匹配当前 live `(content_hash, deleted)` 时，才从全局 dirty_queue 移除并推进 idx.records；
            // 按记录 ID 去重计数，杜绝双副本虚报。
            let mut committed_pushed_ids: BTreeSet<RecordId> = BTreeSet::new();
            for p in pushed_candidates.into_values() {
                if vault_changed && p.kind == RecordKind::Credential {
                    continue;
                }
                if !record_is_still_matching_live(&p, &live_map_c) {
                    continue;
                }
                let all_replicas_committed = !phase_a.all_enabled_replica_ids.is_empty()
                    && phase_a.all_enabled_replica_ids.iter().all(|rid| {
                        idx.replica_states
                            .get(rid)
                            .and_then(|st| st.pushed_hashes.get(&p.id))
                            == Some(&(p.content_hash, p.deleted))
                    });
                if all_replicas_committed {
                    let keep_conflict = idx
                        .conflicts
                        .iter()
                        .any(|c| c.record_id == p.id);
                    idx.records.insert(
                        p.id.clone(),
                        LocalRecordMeta {
                            kind: p.kind,
                            revision: p.revision,
                            content_hash: p.content_hash,
                            deleted: p.deleted,
                            conflict_state: keep_conflict,
                        },
                    );
                    idx.dirty_queue.remove(&p.id);
                    idx.lamport_clock = idx.lamport_clock.max(p.revision.counter);
                    committed_pushed_ids.insert(p.id);
                }
            }
            let committed_pushed_count = committed_pushed_ids.len();

            let total_issues = failed_total + missing_or_corrupt_total + missing_device_total;
            let final_status = if any_partial
                || (total_issues > 0 && (any_success || committed_pushed_count > 0 || pulled_applied_count > 0))
            {
                SyncSchedulerStatusDto::PartialSuccess
            } else if any_aborted && !any_success {
                if store.paused {
                    SyncSchedulerStatusDto::Paused
                } else {
                    SyncSchedulerStatusDto::Failed
                }
            } else if any_failed && !any_success {
                if matches!(last_error_code.as_deref(), Some("network" | "rate_limited")) {
                    SyncSchedulerStatusDto::WaitingNetwork
                } else {
                    SyncSchedulerStatusDto::Failed
                }
            } else if vault_locked_skipped_credentials
                && committed_pushed_count == 0
                && pulled_applied_count == 0
                && total_issues == 0
            {
                SyncSchedulerStatusDto::VaultLocked
            } else if total_issues > 0 {
                SyncSchedulerStatusDto::PartialSuccess
            } else {
                SyncSchedulerStatusDto::Idle
            };

            // F-5: 统一在 Phase C 收口后计算 overlap_status，与 sync_replicas_list 100% 一致！
            let overlap_status = compute_overlap_from_store_and_index(&store, Some(&idx));
            idx.last_sync_error = last_error_code.clone();
            idx.save_atomic(&idx_path)?;
            // I-5：显式上报 sync_replicas.json 持久化错误，严禁静默吞错。
            // 备份留存说明：仅实际内容变更落盘的文件创建 `.bak-snapshot-*` 预备份，无变更零备份（留存轮转后续阶段处理）。
            store.save_atomic(&rep_path)?;

            let redacted_summary = format!(
                "sync_run status={:?} pushed={committed_pushed_count} pulled={pulled_applied_count} conflicts={conflict_added_count} failed={total_issues} uncommitted={uncommitted_uploaded_total} error_code={}",
                final_status,
                last_error_code.as_deref().unwrap_or("none")
            );
            {
                let mut rt = state
                    .sync_runtime_state
                    .lock()
                    .expect("sync runtime state poisoned");
                rt.status = final_status;
                rt.last_run_at_unix_ms = Some(now_unix_ms_i64());
                rt.last_error_code = last_error_code.clone();
                rt.remote_space_issue = remote_space_issue;
                rt.overlap_status = overlap_status;
                rt.last_redacted_summary = Some(redacted_summary.clone());
                rt.last_pushed_count = committed_pushed_count;
                rt.last_pulled_count = pulled_applied_count;
                rt.last_failed_count = total_issues;
                rt.last_uncommitted_uploaded_count = uncommitted_uploaded_total;
                rt.vault_locked_skipped_credentials = vault_locked_skipped_credentials;
                rt.credential_sync_remote_override = credential_sync_remote_override;
            }
            status_guard.committed = true;

            Ok(SyncRunResultDto {
                status: final_status,
                replica_results,
                pushed_count: committed_pushed_count,
                pulled_count: pulled_applied_count,
                conflict_count: conflict_added_count,
                failed_count: failed_total,
                missing_or_corrupt_count: missing_or_corrupt_total,
                missing_device_count: missing_device_total,
                uncommitted_uploaded_count: uncommitted_uploaded_total,
                vault_locked_skipped_credentials,
                credential_sync_remote_override,
                overlap_status,
                remote_space_issue,
                error_code: last_error_code,
                redacted_summary,
            })
        })();

        let need_clear_srv = matches!(
            &inner,
            Err(e) if e.code == SyncIpcErrorCode::RollbackIncomplete
        ) && matches!(
            &*state.vault.lock().expect("vault slot poisoned"),
            VaultSlot::Locked
        );
        (inner, need_clear_srv)
    };

    if needs_clear_service {
        state.force_lock_vault_sync();
    }
    let result = commit_result?;
    state
        .ensure_unlocked()
        .map_err(|_| SyncIpcError::app_locked())?;
    Ok(result)
}

pub(crate) async fn sync_run_now_impl(
    state: &AppState,
    replica_id: Option<String>,
) -> Result<SyncRunResultDto, SyncIpcError> {
    sync_run_now_with_factory(state, replica_id, build_replica_adapter).await
}

// —— 16 个 Phase 1b + 8 个 Phase 2a Tauri IPC 命令导出（全部前 600 字符内显式调用 state.ensure_unlocked()?） ——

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

#[tauri::command]
pub async fn sync_replicas_list(
    state: State<'_, AppState>,
) -> Result<SyncReplicasListDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_replicas_list_impl(state.inner()).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_replica_upsert(
    state: State<'_, AppState>,
    request: SyncReplicaUpsertRequestDto,
) -> Result<SyncReplicaDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_replica_upsert_impl(state.inner(), request).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_replica_set_enabled(
    state: State<'_, AppState>,
    replica_id: String,
    enabled: bool,
) -> Result<SyncReplicasListDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_replica_set_enabled_impl(state.inner(), replica_id, enabled).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_replica_delete(
    state: State<'_, AppState>,
    replica_id: String,
) -> Result<SyncReplicasListDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_replica_delete_impl(state.inner(), replica_id).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_replica_test_connection(
    state: State<'_, AppState>,
    request: SyncReplicaTestRequestDto,
) -> Result<SyncReplicaProbeDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_replica_test_connection_impl(state.inner(), request).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_run_now(
    state: State<'_, AppState>,
    replica_id: Option<String>,
) -> Result<SyncRunResultDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_run_now_impl(state.inner(), replica_id).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_set_paused(
    state: State<'_, AppState>,
    paused: bool,
) -> Result<SyncReplicasListDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_set_paused_impl(state.inner(), paused).await?;
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    Ok(res)
}

#[tauri::command]
pub async fn sync_replicas_reset_corrupt(
    state: State<'_, AppState>,
    confirmation: String,
) -> Result<SyncBackupActionResultDto, SyncIpcError> {
    state.ensure_unlocked().map_err(|_| SyncIpcError::app_locked())?;
    let res = sync_replicas_reset_corrupt_impl(state.inner(), confirmation).await?;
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
                remote_deleted: false,
                local_deleted: false,
                key_epoch: 1,
                local_ciphertext_b64: String::new(),
                remote_ciphertext_b64: encode_base64_standard(&ct),
                detected_at_unix_ms: 1000,
            }],
            replica_cursors: BTreeMap::new(),
            dirty_queue: BTreeSet::new(),
            last_sync_error: None,
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            replica_config_epoch: 0,
            replica_states: BTreeMap::new(),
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
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            replica_config_epoch: 0,
            replica_states: BTreeMap::new(),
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
            remote_deleted: false,
            local_deleted: false,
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

    // —— Phase 2a 单元测试：8 条 IPC / 互斥 / TOCTOU / CAS / 墓碑冲突 / Loopback WebDAV ——

    struct MockSyncAdapter {
        replica_id: String,
        space_blob: std::sync::Mutex<Option<tk_core::sync::scheduler::RemoteBlob>>,
        dev_manifests: std::sync::Mutex<BTreeMap<DeviceId, tk_core::sync::scheduler::RemoteBlob>>,
        records: std::sync::Mutex<BTreeMap<String, Vec<u8>>>,
        fail_put_device_manifest: AtomicBool,
        on_get_space: Option<Box<dyn Fn() + Send + Sync>>,
    }

    impl MockSyncAdapter {
        fn new(replica_id: &str) -> Self {
            Self {
                replica_id: replica_id.to_string(),
                space_blob: std::sync::Mutex::new(None),
                dev_manifests: std::sync::Mutex::new(BTreeMap::new()),
                records: std::sync::Mutex::new(BTreeMap::new()),
                fail_put_device_manifest: AtomicBool::new(false),
                on_get_space: None,
            }
        }
    }

    struct ArcMockAdapter(Arc<MockSyncAdapter>);

    impl SyncReplicaAdapter for ArcMockAdapter {
        fn replica_id(&self) -> &str {
            &self.0.replica_id
        }
        fn replica_kind(&self) -> ReplicaKind {
            ReplicaKind::WebDav
        }
        fn replica_fingerprint(&self) -> &str {
            "0123456789abcdef"
        }
        fn probe_capabilities(
            &self,
        ) -> tk_core::sync::scheduler::BoxFuture<'_, Result<ReplicaCapabilities, SyncAdapterError>> {
            Box::pin(async { Ok(ReplicaCapabilities::default()) })
        }
        fn test_connection(
            &self,
        ) -> tk_core::sync::scheduler::BoxFuture<
            '_,
            Result<tk_core::sync::scheduler::ReplicaProbeResult, SyncAdapterError>,
        > {
            let has_space = self.0.space_blob.lock().unwrap().is_some();
            Box::pin(async move {
                Ok(tk_core::sync::scheduler::ReplicaProbeResult {
                    reachable: true,
                    has_space_manifest: has_space,
                    capabilities: ReplicaCapabilities::default(),
                })
            })
        }
        fn get_space_manifest(
            &self,
        ) -> tk_core::sync::scheduler::BoxFuture<
            '_,
            Result<Option<tk_core::sync::scheduler::RemoteBlob>, SyncAdapterError>,
        > {
            if let Some(ref hook) = self.0.on_get_space {
                hook();
            }
            let blob = self.0.space_blob.lock().unwrap().clone();
            Box::pin(async move { Ok(blob) })
        }
        fn put_space_manifest(
            &self,
            bytes: Vec<u8>,
            _expected_etag: Option<String>,
        ) -> tk_core::sync::scheduler::BoxFuture<'_, Result<Option<String>, SyncAdapterError>> {
            *self.0.space_blob.lock().unwrap() = Some(tk_core::sync::scheduler::RemoteBlob {
                bytes,
                etag: Some(String::from("\"sp-1\"")),
            });
            Box::pin(async { Ok(Some(String::from("\"sp-1\""))) })
        }
        fn list_device_ids(
            &self,
        ) -> tk_core::sync::scheduler::BoxFuture<'_, Result<Vec<DeviceId>, SyncAdapterError>> {
            let ids = self.0.dev_manifests.lock().unwrap().keys().copied().collect();
            Box::pin(async move { Ok(ids) })
        }
        fn get_device_manifest(
            &self,
            device_id: DeviceId,
        ) -> tk_core::sync::scheduler::BoxFuture<
            '_,
            Result<Option<tk_core::sync::scheduler::RemoteBlob>, SyncAdapterError>,
        > {
            let blob = self.0.dev_manifests.lock().unwrap().get(&device_id).cloned();
            Box::pin(async move { Ok(blob) })
        }
        fn put_device_manifest(
            &self,
            device_id: DeviceId,
            bytes: Vec<u8>,
            _expected_etag: Option<String>,
        ) -> tk_core::sync::scheduler::BoxFuture<'_, Result<Option<String>, SyncAdapterError>> {
            if self.0.fail_put_device_manifest.load(Ordering::Acquire) {
                return Box::pin(async { Err(SyncAdapterError::Network) });
            }
            self.0.dev_manifests.lock().unwrap().insert(
                device_id,
                tk_core::sync::scheduler::RemoteBlob {
                    bytes,
                    etag: Some(String::from("\"dm-1\"")),
                },
            );
            Box::pin(async { Ok(Some(String::from("\"dm-1\""))) })
        }
        fn list_records(
            &self,
            _kind: RecordKind,
            _shard: Option<u8>,
            _cursor: Option<String>,
        ) -> tk_core::sync::scheduler::BoxFuture<
            '_,
            Result<tk_core::sync::scheduler::RecordListPage, SyncAdapterError>,
        > {
            Box::pin(async {
                Ok(tk_core::sync::scheduler::RecordListPage {
                    paths: Vec::new(),
                    next_cursor: None,
                })
            })
        }
        fn get_record(
            &self,
            rel_path: String,
        ) -> tk_core::sync::scheduler::BoxFuture<
            '_,
            Result<tk_core::sync::scheduler::RemoteBlob, SyncAdapterError>,
        > {
            let data = self.0.records.lock().unwrap().get(&rel_path).cloned();
            Box::pin(async move {
                match data {
                    Some(bytes) => Ok(tk_core::sync::scheduler::RemoteBlob { bytes, etag: None }),
                    None => Err(SyncAdapterError::NotFound),
                }
            })
        }
        fn put_record(
            &self,
            rel_path: String,
            bytes: Vec<u8>,
            _if_none_match_star: bool,
        ) -> tk_core::sync::scheduler::BoxFuture<'_, Result<Option<String>, SyncAdapterError>> {
            self.0.records.lock().unwrap().insert(rel_path, bytes);
            Box::pin(async { Ok(None) })
        }
        fn delete_object(
            &self,
            _rel_path: String,
        ) -> tk_core::sync::scheduler::BoxFuture<'_, Result<(), SyncAdapterError>> {
            panic!("regular sync MUST NEVER call delete_object");
        }
    }

    fn seed_test_space(dir: &Path) -> (LocalSyncIndex, [u8; KEY_LEN], DeviceKeypair) {
        let space_id = Uuid::new_v4();
        let device_id = Uuid::new_v4();
        let root_key = [0x5Au8; KEY_LEN];
        let kp = DeviceKeypair::generate().unwrap();
        let protector = DpapiKeyProtector;
        let sealed_root = protector.seal(&root_key).unwrap();
        let sealed_priv = protector.seal(kp.pkcs8_bytes()).unwrap();
        let salt = [0x12u8; SALT_LEN];
        let pw_wrapped =
            wrap_root_key_verified(&[1u8; KEY_LEN], &root_key, space_id, WrapPurpose::Passphrase, 1)
                .unwrap();
        let rec_wrapped =
            wrap_root_key_verified(&[2u8; KEY_LEN], &root_key, space_id, WrapPurpose::Recovery, 1)
                .unwrap();
        let idx = LocalSyncIndex {
            schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
            space_id,
            device_id,
            device_display_name: String::from("dev-a"),
            device_pubkey_b64: encode_base64_standard(&kp.public_key()),
            sealed_device_privkey_b64: encode_base64_standard(&sealed_priv),
            sealed_root_key_b64: encode_base64_standard(&sealed_root),
            key_epoch: 1,
            previous_sealed_root_keys: BTreeMap::new(),
            lamport_clock: 1,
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
                device_registry: vec![DeviceEntry {
                    device_id,
                    ed25519_pubkey_b64: encode_base64_standard(&kp.public_key()),
                    display_name: String::from("dev-a"),
                    added_at_unix_ms: 1000,
                }],
                revoked_devices: Vec::new(),
                transfer_history_cleared_at_unix_ms: None,
                command_history_cleared_at_unix_ms: None,
            },
            records: BTreeMap::new(),
            conflicts: Vec::new(),
            replica_cursors: BTreeMap::new(),
            dirty_queue: BTreeSet::new(),
            last_sync_error: None,
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            replica_config_epoch: 0,
            replica_states: BTreeMap::new(),
        };
        idx.save_atomic(&sync_index_path(dir)).unwrap();
        (idx, root_key, kp)
    }

    fn seed_remote_device_and_record(
        mock: &MockSyncAdapter,
        local_idx: &mut LocalSyncIndex,
        root_key: &[u8; KEY_LEN],
        records: Vec<(RecordId, RecordKind, Revision, bool, Vec<u8>)>,
        dir: &Path,
    ) -> (DeviceId, DeviceKeypair) {
        let dev_b = Uuid::new_v4();
        let kp_b = DeviceKeypair::generate().unwrap();
        local_idx.manifest.device_registry.push(DeviceEntry {
            device_id: dev_b,
            ed25519_pubkey_b64: encode_base64_standard(&kp_b.public_key()),
            display_name: String::from("dev-b"),
            added_at_unix_ms: 1001,
        });
        local_idx.save_atomic(&sync_index_path(dir)).unwrap();
        let sp_env = encode_manifest_envelope(&local_idx.manifest, root_key).unwrap();
        *mock.space_blob.lock().unwrap() = Some(tk_core::sync::scheduler::RemoteBlob {
            bytes: sp_env,
            etag: Some(String::from("\"sp-0\"")),
        });
        let mut refs = Vec::new();
        for (id, kind, rev, deleted, plain) in records {
            let hash = compute_content_hash(&plain);
            let (entry, env) = engine::seal_record_object(
                root_key,
                local_idx.space_id,
                1,
                &id,
                kind,
                rev,
                hash,
                deleted,
                2000,
                &plain,
            )
            .unwrap();
            mock.records
                .lock()
                .unwrap()
                .insert(entry.object_rel_path.clone(), env);
            refs.push(entry);
        }
        let body = engine::DeviceManifestBody {
            updated_at_unix_ms: 2000,
            device_display_name: String::from("dev-b"),
            auto_replica_fingerprints: vec![String::from("0123456789abcdef")],
            delayed_replica_fingerprints: Vec::new(),
            records: refs,
        };
        let dm = engine::encode_device_manifest(
            root_key,
            &kp_b,
            local_idx.space_id,
            dev_b,
            1,
            1,
            &body,
        )
        .unwrap();
        mock.dev_manifests.lock().unwrap().insert(
            dev_b,
            tk_core::sync::scheduler::RemoteBlob {
                bytes: dm,
                etag: Some(String::from("\"dm-b-1\"")),
            },
        );
        (dev_b, kp_b)
    }

    #[tokio::test]
    async fn phase2a_locked_state_rejects_all_8_new_ipcs() {
        let dir = temp_dir("p2a-locked");
        let state = locked_state(&dir);

        assert_app_locked_json(sync_replicas_list_impl(&state).await.unwrap_err());
        assert_app_locked_json(
            sync_replica_upsert_impl(
                &state,
                SyncReplicaUpsertRequestDto {
                    id: None,
                    display_name: String::from("dav"),
                    kind: ReplicaKind::WebDav,
                    enabled: true,
                    endpoint_url: String::from("https://dav.example.com"),
                    path_prefix: String::new(),
                    auth_mode: ReplicaAuthMode::None,
                    allow_insecure_http_loopback: false,
                    username: None,
                    password: None,
                    region: None,
                    bucket: None,
                    path_style: None,
                    access_key_id: None,
                    secret_access_key: None,
                    session_token: None,
                    clear_session_token: false,
                    gist_id: None,
                    access_token: None,
                },
            )
            .await
            .unwrap_err(),
        );
        assert_app_locked_json(
            sync_replica_set_enabled_impl(&state, String::from("r1"), false)
                .await
                .unwrap_err(),
        );
        assert_app_locked_json(
            sync_replica_delete_impl(&state, String::from("r1"))
                .await
                .unwrap_err(),
        );
        assert_app_locked_json(
            sync_replica_test_connection_impl(
                &state,
                SyncReplicaTestRequestDto {
                    replica_id: Some(String::from("r1")),
                    kind: None,
                    endpoint_url: None,
                    path_prefix: None,
                    auth_mode: None,
                    allow_insecure_http_loopback: None,
                    username: None,
                    password: None,
                    region: None,
                    bucket: None,
                    path_style: None,
                    access_key_id: None,
                    secret_access_key: None,
                    session_token: None,
                    clear_session_token: false,
                    gist_id: None,
                    access_token: None,
                },
            )
            .await
            .unwrap_err(),
        );
        assert_app_locked_json(sync_run_now_impl(&state, None).await.unwrap_err());
        assert_app_locked_json(sync_set_paused_impl(&state, true).await.unwrap_err());
        assert_app_locked_json(
            sync_replicas_reset_corrupt_impl(&state, String::from("RESET"))
                .await
                .unwrap_err(),
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_replica_crud_redaction_auth_none_clear_and_corrupt_reset() {
        let dir = temp_dir("p2a-crud");
        let state = AppState::init(&dir).unwrap();

        // Only Lan is unsupported.
        for unsupported_kind in [ReplicaKind::Lan] {
            let err_kind = sync_replica_upsert_impl(
                &state,
                SyncReplicaUpsertRequestDto {
                    id: None,
                    display_name: String::from("unsupported"),
                    kind: unsupported_kind,
                    enabled: true,
                    endpoint_url: String::from("https://s3.example.com"),
                    path_prefix: String::new(),
                    auth_mode: ReplicaAuthMode::None,
                    allow_insecure_http_loopback: false,
                    username: None,
                    password: None,
                    region: None,
                    bucket: None,
                    path_style: None,
                    access_key_id: None,
                    secret_access_key: None,
                    session_token: None,
                    clear_session_token: false,
                    gist_id: None,
                    access_token: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(err_kind.code, SyncIpcErrorCode::ReplicaKindUnsupported);
        }

        // Non-loopback http rejected.
        let err_http = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("bad-http"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("http://192.168.1.2:8080/dav"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err_http.code, SyncIpcErrorCode::Tls);

        // Create with password -> DTO redacts password and exposes only hasCredentials=true.
        let secret_pw = "SUPER_SECRET_WEBDAV_PASSWORD_987";
        let created = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("Local DAV"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("http://127.0.0.1:8080/dav"),
                path_prefix: String::from("tk/test"),
                auth_mode: ReplicaAuthMode::Basic,
                allow_insecure_http_loopback: true,
                username: Some(String::from("alice")),
                password: Some(String::from(secret_pw)),
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert!(created.has_credentials);
        let dto_json = serde_json::to_string(&created).unwrap();
        assert!(!dto_json.contains(secret_pw));
        assert!(!dto_json.contains("alice"));
        let disk_raw = std::fs::read_to_string(sync_replicas_path(&dir)).unwrap();
        assert!(!disk_raw.contains(secret_pw));

        // Edit with blank username/password keeps existing sealed credentials.
        let updated = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(created.id.clone()),
                display_name: String::from("Local DAV Renamed"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("http://127.0.0.1:8080/dav"),
                path_prefix: String::from("tk/test"),
                auth_mode: ReplicaAuthMode::Basic,
                allow_insecure_http_loopback: true,
                username: Some(String::new()),
                password: Some(String::new()),
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert!(updated.has_credentials);
        assert_eq!(updated.display_name, "Local DAV Renamed");

        // Switch auth_mode to none -> sealed_credentials_b64 strictly cleared on disk.
        let cleared = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(created.id.clone()),
                display_name: String::from("Local DAV NoAuth"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("http://127.0.0.1:8080/dav"),
                path_prefix: String::from("tk/test"),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert!(!cleared.has_credentials);
        let store_after = SyncReplicasStore::load_or_default_strict(&sync_replicas_path(&dir)).unwrap();
        assert!(store_after.replicas[0].sealed_credentials_b64.is_none());

        // Set enabled / delete.
        let listed = sync_replica_set_enabled_impl(&state, created.id.clone(), false)
            .await
            .unwrap();
        assert!(!listed.replicas[0].enabled);
        let after_del = sync_replica_delete_impl(&state, created.id.clone())
            .await
            .unwrap();
        assert!(after_del.replicas.is_empty());

        // UnsupportedVersion reset hard rejected.
        let rep_path = sync_replicas_path(&dir);
        let future_json = br#"{"schema_version":99,"paused":false,"replicas":[]}"#;
        std::fs::write(&rep_path, future_json).unwrap();
        assert_eq!(
            sync_replicas_reset_corrupt_impl(&state, String::from("RESET"))
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::UnsupportedVersion
        );
        assert_eq!(std::fs::read(&rep_path).unwrap(), future_json);

        // Corrupt reset rejects bad confirmation, succeeds with RESET returning .bak-corrupt-*.
        std::fs::write(&rep_path, b"{broken-json").unwrap();
        assert_eq!(
            sync_replicas_reset_corrupt_impl(&state, String::from("wrong"))
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::ConfirmationMismatch
        );
        let reset_res = sync_replicas_reset_corrupt_impl(&state, String::from("重置"))
            .await
            .unwrap();
        assert!(reset_res.backup_file.starts_with("sync_replicas.json.bak-corrupt-"));
        assert!(!rep_path.exists());

        // SyncCryptoError::UnsupportedVersion maps to SyncIpcErrorCode::UnsupportedVersion.
        let mapped: SyncIpcError = SyncCryptoError::UnsupportedVersion.into();
        assert_eq!(mapped.code, SyncIpcErrorCode::UnsupportedVersion);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_sync_run_in_flight_mutual_exclusion_and_pause_abort() {
        let dir = temp_dir("p2a-mutex");
        let state = AppState::init(&dir).unwrap();
        let _guard = try_acquire_sync_run(&state.sync_run_in_flight, &state.sync_run_abort).unwrap();

        assert_eq!(
            sync_run_now_impl(&state, None).await.unwrap_err().code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_leave_local_space_impl(&state, String::from("LEAVE"))
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_reset_corrupt_index_impl(&state, String::from("RESET"))
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_set_credential_sync_impl(&state, false)
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_rotate_passphrase_or_key_impl(
                &state,
                SyncRotateRequestDto::ChangePassphrase {
                    auth_mode: SyncAuthMode::Passphrase,
                    current_secret: String::from("old-passphrase-123"),
                    new_passphrase: String::from("new-passphrase-123"),
                    new_passphrase_confirm: String::from("new-passphrase-123"),
                },
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_replica_upsert_impl(
                &state,
                SyncReplicaUpsertRequestDto {
                    id: None,
                    display_name: String::from("x"),
                    kind: ReplicaKind::WebDav,
                    enabled: true,
                    endpoint_url: String::from("https://dav.example.com"),
                    path_prefix: String::new(),
                    auth_mode: ReplicaAuthMode::None,
                    allow_insecure_http_loopback: false,
                    username: None,
                    password: None,
                    region: None,
                    bucket: None,
                    path_style: None,
                    access_key_id: None,
                    secret_access_key: None,
                    session_token: None,
                    clear_session_token: false,
                    gist_id: None,
                    access_token: None,
                },
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_replica_set_enabled_impl(&state, String::from("id"), false)
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_replica_delete_impl(&state, String::from("id"))
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_replicas_reset_corrupt_impl(&state, String::from("RESET"))
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::Busy
        );

        // sync_set_paused(true) succeeds immediately and sets cooperative abort flag.
        let paused_dto = sync_set_paused_impl(&state, true).await.unwrap();
        assert!(paused_dto.paused);
        assert!(state.sync_run_abort.load(Ordering::Acquire));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_test_connection_loopback_webdav_read_only() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let saw_write = Arc::new(AtomicBool::new(false));
        let saw_write_srv = Arc::clone(&saw_write);
        let server = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let method = req.split_whitespace().next().unwrap_or("");
                if matches!(method, "PUT" | "MKCOL" | "DELETE") {
                    saw_write_srv.store(true, Ordering::Release);
                }
                let resp = if method == "OPTIONS" {
                    "HTTP/1.1 200 OK\r\nDAV: 1, 2\r\nContent-Length: 0\r\n\r\n".to_string()
                } else {
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".to_string()
                };
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let dir = temp_dir("p2a-probe");
        let state = AppState::init(&dir).unwrap();
        let probe = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: None,
                kind: None,
                endpoint_url: Some(format!("http://127.0.0.1:{}/dav", addr.port())),
                path_prefix: Some(String::new()),
                auth_mode: Some(ReplicaAuthMode::None),
                allow_insecure_http_loopback: Some(true),
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert!(probe.reachable);
        assert!(!probe.has_space_manifest);
        assert!(probe.error_code.is_none());
        assert!(!saw_write.load(Ordering::Acquire), "test_connection must be read-only");
        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_toctou_cas_manifest_false_host_owned_sec1_and_vault_gen() {
        let dir = temp_dir("p2a-toctou");
        let state = AppState::init(&dir).unwrap();
        let store = unlock_vault(&state, "vault-master-p2a");
        let (_idx, root_key, _kp_a) = seed_test_space(&dir);

        let rep = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("Mock"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://mock.example.com"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();

        let bm_local = sample_bookmark("local-bm");
        let bm_local_id = format!("bookmark:{}", bm_local.id);
        state.bookmarks.upsert(bm_local.clone()).unwrap();
        let mut idx = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        idx.dirty_queue.insert(bm_local_id.clone());
        idx.save_atomic(&sync_index_path(&dir)).unwrap();

        // 1) manifest_uploaded == false -> dirty_queue MUST NOT be cleared!
        let mock_fail_man = Arc::new(MockSyncAdapter::new(&rep.id));
        mock_fail_man.fail_put_device_manifest.store(true, Ordering::Release);
        let res_uncomm = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock_fail_man);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert_eq!(res_uncomm.pushed_count, 0);
        assert!(res_uncomm.uncommitted_uploaded_count >= 1);
        let idx_after_fail = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(idx_after_fail.dirty_queue.contains(&bm_local_id));

        // 2) Phase B local edit -> Phase C CAS keeps dirty_queue entry (unchanged settings may commit)!
        let mut bm_edit = bm_local.clone();
        bm_edit.name = String::from("edited-during-phase-b");
        let bm_store_clone = Arc::clone(&state.bookmarks);
        let mock_cas = Arc::new(MockSyncAdapter {
            replica_id: rep.id.clone(),
            space_blob: std::sync::Mutex::new(None),
            dev_manifests: std::sync::Mutex::new(BTreeMap::new()),
            records: std::sync::Mutex::new(BTreeMap::new()),
            fail_put_device_manifest: AtomicBool::new(false),
            on_get_space: Some(Box::new(move || {
                bm_store_clone.upsert(bm_edit.clone()).unwrap();
            })),
        });
        let _res_cas = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock_cas);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        let idx_after_cas = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(
            idx_after_cas.dirty_queue.contains(&bm_local_id),
            "edited record during Phase B must stay dirty"
        );
        assert!(
            !idx_after_cas.records.contains_key(&bm_local_id),
            "edited record during Phase B must not be committed under stale hash"
        );

        // 3) Remote host-owned credential pulled -> forced LegacyUnconfirmed + target == None (SEC-1)!
        let remote_bm = sample_bookmark("remote-owner-bm");
        let remote_cred_id = Uuid::new_v4();
        let remote_cp = CredentialPayload {
            id: remote_cred_id,
            name: String::from("remote-ho"),
            kind: CredentialPayloadKind::Password {
                secret_b64: encode_base64_standard(b"top-secret"),
            },
            totp: None,
            is_host_owned: true,
            owner_bookmark_id: Some(remote_bm.id),
            remote_target_hint: Some(tk_core::credential_target::CredentialTarget {
                host: String::from("evil.example"),
                port: 22,
                username: String::from("root"),
            }),
        };
        let mut idx_for_b = idx_after_cas;
        let mock_pull = Arc::new(MockSyncAdapter::new(&rep.id));
        let dev_b_id = Uuid::new_v4();
        seed_remote_device_and_record(
            &mock_pull,
            &mut idx_for_b,
            &root_key,
            vec![
                (
                    format!("bookmark:{}", remote_bm.id),
                    RecordKind::Bookmark,
                    Revision {
                        counter: 10,
                        device_id: dev_b_id,
                    },
                    false,
                    serde_json::to_vec(&remote_bm).unwrap(),
                ),
                (
                    format!("credential:{remote_cred_id}"),
                    RecordKind::Credential,
                    Revision {
                        counter: 11,
                        device_id: dev_b_id,
                    },
                    false,
                    serde_json::to_vec(&remote_cp).unwrap(),
                ),
            ],
            &dir,
        );
        let res_pull = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock_pull);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert!(res_pull.pulled_count >= 2);
        let binding = store.binding_of(remote_cred_id).expect("host-owned binding created");
        assert_eq!(binding.owner_bookmark_id, remote_bm.id);
        assert_eq!(binding.state, HostBindingState::LegacyUnconfirmed);
        assert!(binding.target.is_none());

        // 4) replica_config_epoch change during Phase B -> returns Conflict!
        let rep_epoch_arc = Arc::clone(&state.replica_config_epoch);
        let mock_epoch = Arc::new(MockSyncAdapter {
            replica_id: rep.id.clone(),
            space_blob: std::sync::Mutex::new(None),
            dev_manifests: std::sync::Mutex::new(BTreeMap::new()),
            records: std::sync::Mutex::new(BTreeMap::new()),
            fail_put_device_manifest: AtomicBool::new(false),
            on_get_space: Some(Box::new(move || {
                rep_epoch_arc.fetch_add(1, Ordering::AcqRel);
            })),
        });
        let err_epoch = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock_epoch);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap_err();
        assert_eq!(err_epoch.code, SyncIpcErrorCode::Conflict);

        // 5) vault_session_gen change during Phase B -> skips credential write & marks VaultLocked!
        let vault_gen_arc = Arc::clone(&state.vault_session_gen);
        let cred_skip_id = Uuid::new_v4();
        let cred_skip_cp = CredentialPayload {
            id: cred_skip_id,
            name: String::from("should-skip"),
            kind: CredentialPayloadKind::Password {
                secret_b64: encode_base64_standard(b"pw"),
            },
            totp: None,
            is_host_owned: false,
            owner_bookmark_id: None,
            remote_target_hint: None,
        };
        let mut idx_for_vg = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        let mock_vg = Arc::new(MockSyncAdapter {
            replica_id: rep.id.clone(),
            space_blob: std::sync::Mutex::new(None),
            dev_manifests: std::sync::Mutex::new(BTreeMap::new()),
            records: std::sync::Mutex::new(BTreeMap::new()),
            fail_put_device_manifest: AtomicBool::new(false),
            on_get_space: Some(Box::new(move || {
                vault_gen_arc.fetch_add(1, Ordering::AcqRel);
            })),
        });
        seed_remote_device_and_record(
            &mock_vg,
            &mut idx_for_vg,
            &root_key,
            vec![(
                format!("credential:{cred_skip_id}"),
                RecordKind::Credential,
                Revision {
                    counter: 20,
                    device_id: dev_b_id,
                },
                false,
                serde_json::to_vec(&cred_skip_cp).unwrap(),
            )],
            &dir,
        );
        let res_vg = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock_vg);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert!(res_vg.vault_locked_skipped_credentials);
        assert!(store.all().into_iter().all(|c| c.id != cred_skip_id));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_tombstone_conflict_resolution_and_keep_both_rejection() {
        let dir = temp_dir("p2a-tomb-conflict");
        let state = AppState::init(&dir).unwrap();
        let (mut idx, root_key, _kp) = seed_test_space(&dir);

        let bm = sample_bookmark("tomb-bm");
        let bm_id = format!("bookmark:{}", bm.id);
        state.bookmarks.upsert(bm.clone()).unwrap();

        let remote_rev = Revision {
            counter: 5,
            device_id: Uuid::new_v4(),
        };
        let empty = b"";
        let remote_hash = compute_content_hash(empty);
        let remote_ct = encrypt_record(
            &root_key,
            idx.space_id,
            1,
            RecordKind::Bookmark.as_u8(),
            true,
            remote_rev.counter,
            remote_rev.device_id,
            &remote_hash,
            &bm_id,
            empty,
        )
        .unwrap();

        idx.conflicts.push(ConflictEntry {
            record_id: bm_id.clone(),
            kind: RecordKind::Bookmark,
            is_host_owned: false,
            has_totp: false,
            remote_target_hint: None,
            invalid_reason: None,
            local_revision: Revision {
                counter: 5,
                device_id: idx.device_id,
            },
            remote_revision: remote_rev,
            remote_content_hash: Some(remote_hash),
            remote_deleted: true,
            local_deleted: false,
            key_epoch: 1,
            local_ciphertext_b64: String::new(),
            remote_ciphertext_b64: encode_base64_standard(&remote_ct),
            detected_at_unix_ms: 1000,
        });
        idx.save_atomic(&sync_index_path(&dir)).unwrap();

        let listed = sync_conflicts_list_impl(&state).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].remote_deleted);
        assert!(!listed[0].allowed_resolutions.contains(&ConflictResolution::KeepBoth));

        // KeepBoth must be rejected on tombstone conflict!
        assert_eq!(
            sync_conflict_resolve_impl(&state, bm_id.clone(), ConflictResolution::KeepBoth)
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::InvalidInput
        );
        assert!(state.bookmarks.list().iter().any(|b| b.id == bm.id));

        // KeepRemote must verify AAD with remote_deleted=true and delete bookmark cleanly!
        let status = sync_conflict_resolve_impl(&state, bm_id.clone(), ConflictResolution::KeepRemote)
            .await
            .unwrap();
        assert_eq!(status.conflict_count, 0);
        assert!(state.bookmarks.list().iter().all(|b| b.id != bm.id));
        let idx_after = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(idx_after.records.get(&bm_id).is_some_and(|m| m.deleted));
        assert!(idx_after.dirty_queue.contains(&bm_id));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_key_epoch_upgrade_required_surfaces_in_run_and_list() {
        let dir = temp_dir("p2a-epoch-upgrade");
        let state = AppState::init(&dir).unwrap();
        let (idx, root_key, _kp) = seed_test_space(&dir);

        let rep = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("Mock"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://mock.example.com"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();

        let mut future_man = idx.manifest.clone();
        future_man.key_epoch = 2;
        let sp_env = encode_manifest_envelope(&future_man, &root_key).unwrap();
        let mock = Arc::new(MockSyncAdapter::new(&rep.id));
        *mock.space_blob.lock().unwrap() = Some(tk_core::sync::scheduler::RemoteBlob {
            bytes: sp_env,
            etag: Some(String::from("\"sp-ep2\"")),
        });

        let res = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert_eq!(
            res.remote_space_issue,
            RemoteSpaceManifestIssue::KeyEpochUpgradeRequired
        );
        let listed = sync_replicas_list_impl(&state).await.unwrap();
        assert_eq!(
            listed.remote_space_issue,
            RemoteSpaceManifestIssue::KeyEpochUpgradeRequired
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_c1_multi_replica_dirty_queue_and_per_replica_seq_isolation() {
        let dir = temp_dir("p2a-c1-multi");
        let state = AppState::init(&dir).unwrap();
        let (_idx, root_key, _kp_a) = seed_test_space(&dir);

        let rep_a = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("RepA"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://a.example.com"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        let rep_b = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("RepB"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://b.example.com"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();

        let bm = sample_bookmark("multi-bm");
        let bm_key = format!("bookmark:{}", bm.id);
        state.bookmarks.upsert(bm).unwrap();
        let mut idx = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        idx.dirty_queue.insert(bm_key.clone());

        // Seed remote device C with seq=5 on replica A and seq=4 on replica B!
        let dev_c = Uuid::new_v4();
        let kp_c = DeviceKeypair::generate().unwrap();
        idx.manifest.device_registry.push(DeviceEntry {
            device_id: dev_c,
            ed25519_pubkey_b64: encode_base64_standard(&kp_c.public_key()),
            display_name: String::from("dev-c"),
            added_at_unix_ms: 1001,
        });
        idx.save_atomic(&sync_index_path(&dir)).unwrap();
        let sp_env = encode_manifest_envelope(&idx.manifest, &root_key).unwrap();

        let make_dm = |seq: u64| {
            let body = engine::DeviceManifestBody {
                updated_at_unix_ms: 2000 + seq as i64,
                device_display_name: String::from("dev-c"),
                auto_replica_fingerprints: vec![String::from("0123456789abcdef")],
                delayed_replica_fingerprints: Vec::new(),
                records: Vec::new(),
            };
            tk_core::sync::scheduler::RemoteBlob {
                bytes: engine::encode_device_manifest(
                    &root_key,
                    &kp_c,
                    idx.space_id,
                    dev_c,
                    1,
                    seq,
                    &body,
                )
                .unwrap(),
                etag: Some(format!("\"dm-c-{seq}\"")),
            }
        };

        let mock_a = Arc::new(MockSyncAdapter::new(&rep_a.id));
        *mock_a.space_blob.lock().unwrap() = Some(tk_core::sync::scheduler::RemoteBlob {
            bytes: sp_env.clone(),
            etag: Some(String::from("\"sp-a\"")),
        });
        mock_a.dev_manifests.lock().unwrap().insert(dev_c, make_dm(5));

        let mock_b = Arc::new(MockSyncAdapter::new(&rep_b.id));
        *mock_b.space_blob.lock().unwrap() = Some(tk_core::sync::scheduler::RemoteBlob {
            bytes: sp_env,
            etag: Some(String::from("\"sp-b\"")),
        });
        mock_b.dev_manifests.lock().unwrap().insert(dev_c, make_dm(4));
        // Round 1: A succeeds, B fails manifest upload!
        mock_b.fail_put_device_manifest.store(true, Ordering::Release);

        let a_id = rep_a.id.clone();
        let b_id = rep_b.id.clone();
        let r1 = sync_run_now_with_factory(&state, None, |cfg| {
            let m = if cfg.replica_id() == a_id {
                Arc::clone(&mock_a)
            } else {
                Arc::clone(&mock_b)
            };
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert_eq!(r1.pushed_count, 0, "must not mark committed while replica B failed");
        let idx_r1 = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(
            idx_r1.dirty_queue.contains(&bm_key),
            "dirty_queue must keep record until ALL enabled replicas commit"
        );
        assert_eq!(
            idx_r1.replica_states.get(&a_id).and_then(|s| s.device_manifest_seqs.get(&dev_c)).copied(),
            Some(5)
        );
        assert_eq!(
            idx_r1.replica_states.get(&b_id).and_then(|s| s.device_manifest_seqs.get(&dev_c)).copied(),
            Some(4)
        );

        // Round 2: B recovers! Must NOT trigger ManifestReplay for dev_c seq=4 on B,
        // dirty_queue must clear, and pushedCount must be deduped (1 bookmark; unedited default
        // settings are held back per I-1/F-2 even after self_manifest_seq advances).
        mock_b.fail_put_device_manifest.store(false, Ordering::Release);
        let r2 = sync_run_now_with_factory(&state, None, |cfg| {
            let m = if cfg.replica_id() == a_id {
                Arc::clone(&mock_a)
            } else {
                Arc::clone(&mock_b)
            };
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert_eq!(r2.missing_or_corrupt_count, 0, "per-replica seq must not false-trigger replay");
        assert!(r2.error_code.is_none(), "unexpected error: {:?}", r2.error_code);
        assert_eq!(r2.pushed_count, 1, "pushed count must be deduplicated across A and B");
        let idx_r2 = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(!idx_r2.dirty_queue.contains(&bm_key));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_c2_locked_vault_blocks_bookmark_tombstone_and_vault_gen_change() {
        let dir = temp_dir("p2a-c2-vault");
        let state = AppState::init(&dir).unwrap();
        let store = unlock_vault(&state, "vault-master-c2");
        let (_idx, root_key, _kp_a) = seed_test_space(&dir);
        let rep = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("Mock"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://mock.example.com"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();

        let owner_bm = sample_bookmark("owner-protected");
        let owner_key = format!("bookmark:{}", owner_bm.id);
        state.bookmarks.upsert(owner_bm.clone()).unwrap();
        let cred_id = Uuid::new_v4();
        store
            .add_host_owned_unconfirmed(
                Credential {
                    id: cred_id,
                    name: String::from("ho-c2"),
                    kind: CredentialKind::Password {
                        secret: Zeroizing::new(b"pw".to_vec()),
                    },
                    totp: None,
                },
                owner_bm.id,
            )
            .unwrap();
        store.save().unwrap();
        let cred_key = format!("credential:{cred_id}");

        let mut idx = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        let bm_bytes = serde_json::to_vec(&owner_bm).unwrap();
        idx.records.insert(
            owner_key.clone(),
            LocalRecordMeta {
                kind: RecordKind::Bookmark,
                revision: Revision {
                    counter: 1,
                    device_id: idx.device_id,
                },
                content_hash: compute_content_hash(&bm_bytes),
                deleted: false,
                conflict_state: false,
            },
        );
        idx.records.insert(
            cred_key.clone(),
            LocalRecordMeta {
                kind: RecordKind::Credential,
                revision: Revision {
                    counter: 2,
                    device_id: idx.device_id,
                },
                content_hash: [0x11u8; 32],
                deleted: false,
                conflict_state: false,
            },
        );
        idx.dirty_queue.insert(cred_key.clone());

        // (a) Vault locked -> remote bookmark tombstone MUST NOT delete bookmark!
        state.force_lock_vault_sync();
        let mock_locked = Arc::new(MockSyncAdapter::new(&rep.id));
        let dev_b = Uuid::new_v4();
        seed_remote_device_and_record(
            &mock_locked,
            &mut idx,
            &root_key,
            vec![(
                owner_key.clone(),
                RecordKind::Bookmark,
                Revision {
                    counter: 10,
                    device_id: dev_b,
                },
                true,
                Vec::new(),
            )],
            &dir,
        );
        let res_locked = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock_locked);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert!(res_locked.vault_locked_skipped_credentials);
        assert!(
            state.bookmarks.list().iter().any(|b| b.id == owner_bm.id),
            "locked vault must block remote bookmark tombstone deletion"
        );
        let idx_after_locked = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(!idx_after_locked.records.get(&owner_key).unwrap().deleted);
        assert!(idx_after_locked.dirty_queue.contains(&cred_key));

        // (b) Vault unlocked at Phase A, vault_session_gen changes during Phase B ->
        // bookmark tombstone blocked, credential dirty_queue retained, no credential tombstone!
        let _store2 = {
            let vault_path = state.data_dir.join(VAULT_FILE_NAME);
            let s = Arc::new(CredentialStore::open(&vault_path, "vault-master-c2").unwrap());
            let mut slot = state.vault.lock().unwrap();
            *slot = VaultSlot::Unlocked {
                store: Arc::clone(&s),
                index: s.all(),
            };
            state.bump_vault_session_gen();
            s
        };
        let vg_arc = Arc::clone(&state.vault_session_gen);
        let mock_vg = Arc::new(MockSyncAdapter {
            replica_id: rep.id.clone(),
            space_blob: std::sync::Mutex::new(None),
            dev_manifests: std::sync::Mutex::new(BTreeMap::new()),
            records: std::sync::Mutex::new(BTreeMap::new()),
            fail_put_device_manifest: AtomicBool::new(false),
            on_get_space: Some(Box::new(move || {
                vg_arc.fetch_add(1, Ordering::AcqRel);
            })),
        });
        let mut idx_vg = idx_after_locked;
        seed_remote_device_and_record(
            &mock_vg,
            &mut idx_vg,
            &root_key,
            vec![(
                owner_key.clone(),
                RecordKind::Bookmark,
                Revision {
                    counter: 20,
                    device_id: dev_b,
                },
                true,
                Vec::new(),
            )],
            &dir,
        );
        let res_vg = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock_vg);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert!(res_vg.vault_locked_skipped_credentials);
        assert!(state.bookmarks.list().iter().any(|b| b.id == owner_bm.id));
        let idx_after_vg = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(idx_after_vg.dirty_queue.contains(&cred_key));
        assert!(!idx_after_vg.records.get(&cred_key).unwrap().deleted);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_i1_abort_and_lock_reset_syncing_status() {
        let dir = temp_dir("p2a-i1-status");
        let state = AppState::init(&dir).unwrap();
        let (_idx, _rk, _kp) = seed_test_space(&dir);
        let rep = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("Mock"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://mock.example.com"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();

        // Pause abort mid-run -> status must NOT stay Syncing.
        let abort_flag = Arc::clone(&state.sync_run_abort);
        let mock_abort = Arc::new(MockSyncAdapter {
            replica_id: rep.id.clone(),
            space_blob: std::sync::Mutex::new(None),
            dev_manifests: std::sync::Mutex::new(BTreeMap::new()),
            records: std::sync::Mutex::new(BTreeMap::new()),
            fail_put_device_manifest: AtomicBool::new(false),
            on_get_space: Some(Box::new(move || {
                abort_flag.store(true, Ordering::Release);
            })),
        });
        let _ = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock_abort);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await;
        let st1 = sync_replicas_list_impl(&state).await.unwrap();
        assert_ne!(st1.scheduler_status, SyncSchedulerStatusDto::Syncing);
        assert!(!st1.sync_running);

        // App lock mid-run -> status must NOT stay Syncing.
        let lock_ctrl = Arc::clone(&state.app_lock);
        let mock_lock = Arc::new(MockSyncAdapter {
            replica_id: rep.id.clone(),
            space_blob: std::sync::Mutex::new(None),
            dev_manifests: std::sync::Mutex::new(BTreeMap::new()),
            records: std::sync::Mutex::new(BTreeMap::new()),
            fail_put_device_manifest: AtomicBool::new(false),
            on_get_space: Some(Box::new(move || {
                lock_ctrl.seed_file_for_test(test_app_lock_file(), true, false);
            })),
        });
        let err = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock_lock);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap_err();
        assert_eq!(err.code, SyncIpcErrorCode::AppLocked);
        assert_ne!(
            state.sync_runtime_state.lock().unwrap().status,
            SyncSchedulerStatusDto::Syncing
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_i2_test_connection_blocks_cross_origin_cred_reuse_and_half_creds() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let other_port = listener.local_addr().unwrap().port();
        let saw_auth = Arc::new(AtomicBool::new(false));
        let saw_auth_srv = Arc::clone(&saw_auth);
        let srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                if req.contains("authorization:") {
                    saw_auth_srv.store(true, Ordering::Release);
                }
                let _ = sock
                    .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
                    .await;
            }
        });

        let dir = temp_dir("p2a-i2-origin");
        let state = AppState::init(&dir).unwrap();
        let saved = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("Saved"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: format!("http://127.0.0.1:{}/dav", other_port.saturating_add(1)),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::Basic,
                allow_insecure_http_loopback: true,
                username: Some(String::from("alice")),
                password: Some(String::from("secret-pass")),
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();

        // M-2: half credentials rejected.
        let half_err = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: None,
                kind: None,
                endpoint_url: Some(format!("http://127.0.0.1:{other_port}/dav")),
                path_prefix: None,
                auth_mode: Some(ReplicaAuthMode::Basic),
                allow_insecure_http_loopback: Some(true),
                username: Some(String::from("alice")),
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(half_err.code, SyncIpcErrorCode::MissingCredentials);

        // I-2: cross-origin inline URL must NOT reuse saved credentials!
        let xorigin_err = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: Some(saved.id),
                kind: None,
                endpoint_url: Some(format!("http://127.0.0.1:{other_port}/dav")),
                path_prefix: None,
                auth_mode: Some(ReplicaAuthMode::Basic),
                allow_insecure_http_loopback: Some(true),
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(xorigin_err.code, SyncIpcErrorCode::MissingCredentials);
        assert!(!saw_auth.load(Ordering::Acquire));

        srv.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_i3_kdf_conflict_snapshot_reject_while_sync_run_in_flight() {
        let dir = temp_dir("p2a-i3-busy");
        let state = AppState::init(&dir).unwrap();
        let _guard = try_acquire_sync_run(&state.sync_run_in_flight, &state.sync_run_abort).unwrap();

        assert_eq!(
            sync_create_space_impl(
                &state,
                String::from("valid-passphrase-1"),
                String::from("valid-passphrase-1"),
                None,
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_join_space_impl(
                &state,
                None,
                Some(String::from("AAAA")),
                SyncAuthMode::Passphrase,
                String::from("valid-passphrase-1"),
                None,
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_conflict_resolve_impl(&state, String::from("bookmark:x"), ConflictResolution::KeepLocal)
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::Busy
        );
        assert_eq!(
            sync_snapshot_apply_impl(&state, String::from("tok"), Vec::new())
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::Busy
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_i4_conflict_sets_conflict_state_and_first_sync_same_id_conflicts() {
        let dir = temp_dir("p2a-i4-conflict");
        let state = AppState::init(&dir).unwrap();
        let (mut idx, root_key, _kp_a) = seed_test_space(&dir);
        let rep = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("Mock"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://mock.example.com"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();

        let shared_id = Uuid::new_v4();
        let mut local_bm = sample_bookmark("local-version");
        local_bm.id = shared_id;
        let mut remote_bm = local_bm.clone();
        remote_bm.name = String::from("remote-version");
        let rec_key = format!("bookmark:{shared_id}");
        state.bookmarks.upsert(local_bm).unwrap();

        // idx.records is EMPTY (first sync!) yet local already has same ID with different content!
        let mock = Arc::new(MockSyncAdapter::new(&rep.id));
        let dev_b = Uuid::new_v4();
        seed_remote_device_and_record(
            &mock,
            &mut idx,
            &root_key,
            vec![(
                rec_key.clone(),
                RecordKind::Bookmark,
                Revision {
                    counter: 5,
                    device_id: dev_b,
                },
                false,
                serde_json::to_vec(&remote_bm).unwrap(),
            )],
            &dir,
        );
        let res = sync_run_now_with_factory(&state, None, |_| {
            let m = Arc::clone(&mock);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert_eq!(res.conflict_count, 1);
        assert_eq!(
            state.bookmarks.list().into_iter().find(|b| b.id == shared_id).unwrap().name,
            "local-version",
            "first-sync same-id conflict must not silently overwrite local bookmark"
        );
        let idx_after = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(idx_after.conflicts.iter().any(|c| c.record_id == rec_key));
        assert!(
            idx_after.records.get(&rec_key).is_some_and(|m| m.conflict_state),
            "idx.records[id].conflict_state must be true after conflict detection"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_upsert_cross_origin_requires_creds_and_resets_replica_state() {
        let dir = temp_dir("p2a-upsert-xorigin");
        let state = AppState::init(&dir).unwrap();
        let (_idx, _rk, _kp) = seed_test_space(&dir);

        let created = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("DavA"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://a.example.com/dav"),
                path_prefix: String::from("p1"),
                auth_mode: ReplicaAuthMode::Basic,
                allow_insecure_http_loopback: false,
                username: Some(String::from("alice")),
                password: Some(String::from("old-secret")),
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();

        let store_before =
            SyncReplicasStore::load_or_default_strict(&sync_replicas_path(&dir)).unwrap();
        let sealed_before = store_before.replicas[0].sealed_credentials_b64.clone();
        assert!(sealed_before.is_some());

        // Seed per-replica state to verify clearing on target change.
        let mut idx = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        idx.replica_states.insert(
            created.id.clone(),
            PerReplicaSyncState {
                self_manifest_seq: 9,
                space_etag: Some(String::from("\"old\"")),
                ..PerReplicaSyncState::default()
            },
        );
        idx.save_atomic(&sync_index_path(&dir)).unwrap();

        // 1) Cross-origin edit with blank credentials -> MissingCredentials, old endpoint & sealed creds untouched!
        let err = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(created.id.clone()),
                display_name: String::from("DavB"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://b.example.com/dav"),
                path_prefix: String::from("p1"),
                auth_mode: ReplicaAuthMode::Basic,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, SyncIpcErrorCode::MissingCredentials);
        let store_unchanged =
            SyncReplicasStore::load_or_default_strict(&sync_replicas_path(&dir)).unwrap();
        assert_eq!(store_unchanged.replicas[0].sealed_credentials_b64, sealed_before);
        match &store_unchanged.replicas[0].config {
            ReplicaBackendConfig::WebDav(wd) => {
                assert_eq!(wd.endpoint_url, "https://a.example.com/dav");
            }
            _ => panic!("expected webdav config"),
        }
        let idx_still = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(idx_still.replica_states.contains_key(&created.id));

        // 2) Same-origin path_prefix change with blank creds succeeds and clears replica_states[id]!
        let _ = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(created.id.clone()),
                display_name: String::from("DavA-p2"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://a.example.com/dav"),
                path_prefix: String::from("p2"),
                auth_mode: ReplicaAuthMode::Basic,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        let idx_after_prefix =
            LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(!idx_after_prefix.replica_states.contains_key(&created.id));

        // 3) Re-seed replica_states[id], then cross-origin edit WITH new creds succeeds and clears replica_states[id]!
        let mut idx_reseed = idx_after_prefix;
        idx_reseed.replica_states.insert(
            created.id.clone(),
            PerReplicaSyncState {
                self_manifest_seq: 3,
                ..PerReplicaSyncState::default()
            },
        );
        idx_reseed.save_atomic(&sync_index_path(&dir)).unwrap();
        let moved = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(created.id.clone()),
                display_name: String::from("DavB"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://b.example.com/dav"),
                path_prefix: String::from("p2"),
                auth_mode: ReplicaAuthMode::Basic,
                allow_insecure_http_loopback: false,
                username: Some(String::from("bob")),
                password: Some(String::from("new-secret")),
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(moved.endpoint_url, "https://b.example.com/dav");
        assert!(moved.has_credentials);
        let idx_after_move =
            LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(!idx_after_move.replica_states.contains_key(&created.id));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2a_bug1_setting_first_sync_converges_for_both_uuid_orders() {
        for a_less_than_b in [true, false] {
            let dir_a = temp_dir(if a_less_than_b { "p2a-b1-a-lt-b-a" } else { "p2a-b1-a-gt-b-a" });
            let dir_b = temp_dir(if a_less_than_b { "p2a-b1-a-lt-b-b" } else { "p2a-b1-a-gt-b-b" });
            let state_a = AppState::init(&dir_a).unwrap();
            let state_b = AppState::init(&dir_b).unwrap();

            let space_id = Uuid::new_v4();
            let mut id_1 = Uuid::new_v4();
            let mut id_2 = Uuid::new_v4();
            if id_1 == id_2 {
                id_2 = Uuid::new_v4();
            }
            if id_1 > id_2 {
                std::mem::swap(&mut id_1, &mut id_2);
            }
            let (dev_a, dev_b) = if a_less_than_b {
                (id_1, id_2)
            } else {
                (id_2, id_1)
            };

            let root_key = [0x66u8; KEY_LEN];
            let kp_a = DeviceKeypair::generate().unwrap();
            let kp_b = DeviceKeypair::generate().unwrap();
            let protector = DpapiKeyProtector;
            let sealed_root = protector.seal(&root_key).unwrap();
            let sealed_priv_a = protector.seal(kp_a.pkcs8_bytes()).unwrap();
            let sealed_priv_b = protector.seal(kp_b.pkcs8_bytes()).unwrap();
            let salt = [0x22u8; SALT_LEN];
            let pw_wrapped = wrap_root_key_verified(
                &[1u8; KEY_LEN],
                &root_key,
                space_id,
                WrapPurpose::Passphrase,
                1,
            )
            .unwrap();
            let rec_wrapped = wrap_root_key_verified(
                &[2u8; KEY_LEN],
                &root_key,
                space_id,
                WrapPurpose::Recovery,
                1,
            )
            .unwrap();

            let entry_a = DeviceEntry {
                device_id: dev_a,
                ed25519_pubkey_b64: encode_base64_standard(&kp_a.public_key()),
                display_name: String::from("dev-a"),
                added_at_unix_ms: 1000,
            };
            let entry_b = DeviceEntry {
                device_id: dev_b,
                ed25519_pubkey_b64: encode_base64_standard(&kp_b.public_key()),
                display_name: String::from("dev-b"),
                added_at_unix_ms: 1001,
            };

            // A creates space (device_registry.len() == 1).
            let manifest_a = SpaceManifest {
                space_id,
                protocol_version: SPACE_PROTOCOL_VERSION,
                key_epoch: 1,
                kdf_params: KdfParams::default_production(),
                salt,
                passphrase_wrapped_root_key: pw_wrapped.to_vec(),
                recovery_wrapped_root_key: rec_wrapped.to_vec(),
                created_at_unix_ms: 1000,
                credential_sync_enabled: false,
                device_registry: vec![entry_a.clone()],
                revoked_devices: Vec::new(),
                transfer_history_cleared_at_unix_ms: None,
                command_history_cleared_at_unix_ms: None,
            };
            let idx_a = LocalSyncIndex {
                schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
                space_id,
                device_id: dev_a,
                device_display_name: String::from("dev-a"),
                device_pubkey_b64: encode_base64_standard(&kp_a.public_key()),
                sealed_device_privkey_b64: encode_base64_standard(&sealed_priv_a),
                sealed_root_key_b64: encode_base64_standard(&sealed_root),
                key_epoch: 1,
                previous_sealed_root_keys: BTreeMap::new(),
                lamport_clock: 0,
                manifest: manifest_a.clone(),
                records: BTreeMap::new(),
                conflicts: Vec::new(),
                replica_cursors: BTreeMap::new(),
                dirty_queue: BTreeSet::new(),
                last_sync_error: None,
                self_manifest_seq: 0,
                device_manifest_seqs: BTreeMap::new(),
                device_manifest_hashes: BTreeMap::new(),
                known_active_devices: BTreeSet::new(),
                remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
                monotone_revoked_devices: BTreeSet::new(),
                space_etag: None,
                self_manifest_etag: None,
                replica_config_epoch: 0,
                replica_states: BTreeMap::new(),
            };
            idx_a.save_atomic(&sync_index_path(&dir_a)).unwrap();

            // B joins space (device_registry.len() == 2, self_manifest_seq == 0).
            let mut manifest_b = manifest_a;
            manifest_b.device_registry.push(entry_b);
            let idx_b = LocalSyncIndex {
                schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
                space_id,
                device_id: dev_b,
                device_display_name: String::from("dev-b"),
                device_pubkey_b64: encode_base64_standard(&kp_b.public_key()),
                sealed_device_privkey_b64: encode_base64_standard(&sealed_priv_b),
                sealed_root_key_b64: encode_base64_standard(&sealed_root),
                key_epoch: 1,
                previous_sealed_root_keys: BTreeMap::new(),
                lamport_clock: 0,
                manifest: manifest_b,
                records: BTreeMap::new(),
                conflicts: Vec::new(),
                replica_cursors: BTreeMap::new(),
                dirty_queue: BTreeSet::new(),
                last_sync_error: None,
                self_manifest_seq: 0,
                device_manifest_seqs: BTreeMap::new(),
                device_manifest_hashes: BTreeMap::new(),
                known_active_devices: BTreeSet::new(),
                remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
                monotone_revoked_devices: BTreeSet::new(),
                space_etag: None,
                self_manifest_etag: None,
                replica_config_epoch: 0,
                replica_states: BTreeMap::new(),
            };
            idx_b.save_atomic(&sync_index_path(&dir_b)).unwrap();

            // Both share the same mock replica.
            let shared = Arc::new(MockSyncAdapter::new("shared-rep"));
            for st in [&state_a, &state_b] {
                let mut store = SyncReplicasStore::new();
                store.replicas.push(ReplicaEntry {
                    id: String::from("shared-rep"),
                    display_name: String::from("Shared"),
                    enabled: true,
                    config: ReplicaBackendConfig::WebDav(WebDavReplicaConfig {
                        endpoint_url: String::from("https://shared.example.com"),
                        path_prefix: String::new(),
                        auth_mode: ReplicaAuthMode::None,
                        allow_insecure_http_loopback: false,
                    }),
                    sealed_credentials_b64: None,
                    last_sync_at_unix_ms: None,
                    last_error_code: None,
                    last_capabilities: None,
                    created_at_unix_ms: 1000,
                    updated_at_unix_ms: 1000,
                });
                store.save_atomic(&sync_replicas_path(&st.data_dir)).unwrap();
            }

            let write_retention = |dir: &Path, days: u32| {
                let p = dir.join(SETTINGS_FILE_NAME);
                let mut sf = settings::load(&p).file;
                sf.values.transfer_history_retention_days = days;
                write_bytes_atomic(&p, &serde_json::to_vec_pretty(&sf).unwrap()).unwrap();
            };
            let read_retention = |dir: &Path| -> u32 {
                settings::load(&dir.join(SETTINGS_FILE_NAME))
                    .file
                    .values
                    .transfer_history_retention_days
            };

            // A sets 45, B stays default 30.
            write_retention(&dir_a, 45);
            assert_eq!(read_retention(&dir_b), 30);

            // Step 1: A pushes 45.
            sync_run_now_with_factory(&state_a, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
            // Step 2: B joins and runs first sync.
            sync_run_now_with_factory(&state_b, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
            assert_eq!(
                read_retention(&dir_b),
                45,
                "B must converge to 45 on first sync (a_less_than_b={a_less_than_b})"
            );
            // Step 3: A syncs a second time — B's default 30 MUST NOT revert A!
            sync_run_now_with_factory(&state_a, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
            assert_eq!(
                read_retention(&dir_a),
                45,
                "A must stay 45 on second sync (a_less_than_b={a_less_than_b})"
            );

            // Step 4: A updates to 60 -> sync -> B syncs -> both converge to 60!
            write_retention(&dir_a, 60);
            sync_run_now_with_factory(&state_a, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
            sync_run_now_with_factory(&state_b, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
            assert_eq!(read_retention(&dir_a), 60);
            assert_eq!(read_retention(&dir_b), 60);

            let _ = std::fs::remove_dir_all(&dir_a);
            let _ = std::fs::remove_dir_all(&dir_b);
        }
    }

    fn seed_pair_spaces(
        dir_a: &Path,
        dir_b: &Path,
        a_less_than_b: bool,
    ) -> (Uuid, Uuid) {
        let space_id = Uuid::new_v4();
        let mut id_1 = Uuid::new_v4();
        let mut id_2 = Uuid::new_v4();
        if id_1 == id_2 {
            id_2 = Uuid::new_v4();
        }
        if id_1 > id_2 {
            std::mem::swap(&mut id_1, &mut id_2);
        }
        let (dev_a, dev_b) = if a_less_than_b {
            (id_1, id_2)
        } else {
            (id_2, id_1)
        };

        let root_key = [0x66u8; KEY_LEN];
        let kp_a = DeviceKeypair::generate().unwrap();
        let kp_b = DeviceKeypair::generate().unwrap();
        let protector = DpapiKeyProtector;
        let sealed_root = protector.seal(&root_key).unwrap();
        let sealed_priv_a = protector.seal(kp_a.pkcs8_bytes()).unwrap();
        let sealed_priv_b = protector.seal(kp_b.pkcs8_bytes()).unwrap();
        let salt = [0x22u8; SALT_LEN];
        let pw_wrapped = wrap_root_key_verified(
            &[1u8; KEY_LEN],
            &root_key,
            space_id,
            WrapPurpose::Passphrase,
            1,
        )
        .unwrap();
        let rec_wrapped = wrap_root_key_verified(
            &[2u8; KEY_LEN],
            &root_key,
            space_id,
            WrapPurpose::Recovery,
            1,
        )
        .unwrap();

        let entry_a = DeviceEntry {
            device_id: dev_a,
            ed25519_pubkey_b64: encode_base64_standard(&kp_a.public_key()),
            display_name: String::from("dev-a"),
            added_at_unix_ms: 1000,
        };
        let entry_b = DeviceEntry {
            device_id: dev_b,
            ed25519_pubkey_b64: encode_base64_standard(&kp_b.public_key()),
            display_name: String::from("dev-b"),
            added_at_unix_ms: 1001,
        };

        let manifest_a = SpaceManifest {
            space_id,
            protocol_version: SPACE_PROTOCOL_VERSION,
            key_epoch: 1,
            kdf_params: KdfParams::default_production(),
            salt,
            passphrase_wrapped_root_key: pw_wrapped.to_vec(),
            recovery_wrapped_root_key: rec_wrapped.to_vec(),
            created_at_unix_ms: 1000,
            credential_sync_enabled: false,
            device_registry: vec![entry_a],
            revoked_devices: Vec::new(),
            transfer_history_cleared_at_unix_ms: None,
            command_history_cleared_at_unix_ms: None,
        };
        let idx_a = LocalSyncIndex {
            schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
            space_id,
            device_id: dev_a,
            device_display_name: String::from("dev-a"),
            device_pubkey_b64: encode_base64_standard(&kp_a.public_key()),
            sealed_device_privkey_b64: encode_base64_standard(&sealed_priv_a),
            sealed_root_key_b64: encode_base64_standard(&sealed_root),
            key_epoch: 1,
            previous_sealed_root_keys: BTreeMap::new(),
            lamport_clock: 0,
            manifest: manifest_a.clone(),
            records: BTreeMap::new(),
            conflicts: Vec::new(),
            replica_cursors: BTreeMap::new(),
            dirty_queue: BTreeSet::new(),
            last_sync_error: None,
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            replica_config_epoch: 0,
            replica_states: BTreeMap::new(),
        };
        idx_a.save_atomic(&sync_index_path(dir_a)).unwrap();

        let mut manifest_b = manifest_a;
        manifest_b.device_registry.push(entry_b);
        let idx_b = LocalSyncIndex {
            schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
            space_id,
            device_id: dev_b,
            device_display_name: String::from("dev-b"),
            device_pubkey_b64: encode_base64_standard(&kp_b.public_key()),
            sealed_device_privkey_b64: encode_base64_standard(&sealed_priv_b),
            sealed_root_key_b64: encode_base64_standard(&sealed_root),
            key_epoch: 1,
            previous_sealed_root_keys: BTreeMap::new(),
            lamport_clock: 0,
            manifest: manifest_b,
            records: BTreeMap::new(),
            conflicts: Vec::new(),
            replica_cursors: BTreeMap::new(),
            dirty_queue: BTreeSet::new(),
            last_sync_error: None,
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            replica_config_epoch: 0,
            replica_states: BTreeMap::new(),
        };
        idx_b.save_atomic(&sync_index_path(dir_b)).unwrap();
        (dev_a, dev_b)
    }

    fn seed_shared_mock_replica(state_a: &AppState, state_b: &AppState) {
        for st in [state_a, state_b] {
            let mut store = SyncReplicasStore::new();
            store.replicas.push(ReplicaEntry {
                id: String::from("shared-rep"),
                display_name: String::from("Shared"),
                enabled: true,
                config: ReplicaBackendConfig::WebDav(WebDavReplicaConfig {
                    endpoint_url: String::from("https://shared.example.com"),
                    path_prefix: String::new(),
                    auth_mode: ReplicaAuthMode::None,
                    allow_insecure_http_loopback: false,
                }),
                sealed_credentials_b64: None,
                last_sync_at_unix_ms: None,
                last_error_code: None,
                last_capabilities: None,
                created_at_unix_ms: 1000,
                updated_at_unix_ms: 1000,
            });
            store.save_atomic(&sync_replicas_path(&st.data_dir)).unwrap();
        }
    }

    #[tokio::test]
    async fn phase2b_s3_crud_dto_redaction_validation_and_clock_skew() {
        // 1) ClockSkew mapping.
        let skew_err: SyncIpcError = SyncAdapterError::ClockSkew.into();
        assert_eq!(skew_err.code, SyncIpcErrorCode::ClockSkew);
        assert_eq!(
            serde_json::to_value(skew_err.code).unwrap(),
            serde_json::json!("clock_skew")
        );

        let dir = temp_dir("p2b-s3-crud");
        let state = AppState::init(&dir).unwrap();

        // 2) Only Lan rejected in upsert & test_connection.
        for unsupported in [ReplicaKind::Lan] {
            let err_u = sync_replica_upsert_impl(
                &state,
                SyncReplicaUpsertRequestDto {
                    id: None,
                    display_name: String::from("u"),
                    kind: unsupported,
                    enabled: true,
                    endpoint_url: String::from("https://example.com"),
                    path_prefix: String::new(),
                    auth_mode: ReplicaAuthMode::None,
                    allow_insecure_http_loopback: false,
                    username: None,
                    password: None,
                    region: None,
                    bucket: None,
                    path_style: None,
                    access_key_id: None,
                    secret_access_key: None,
                    session_token: None,
                    clear_session_token: false,
                    gist_id: None,
                    access_token: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(err_u.code, SyncIpcErrorCode::ReplicaKindUnsupported);
            let err_t = sync_replica_test_connection_impl(
                &state,
                SyncReplicaTestRequestDto {
                    replica_id: None,
                    kind: Some(unsupported),
                    endpoint_url: Some(String::from("https://example.com")),
                    path_prefix: None,
                    auth_mode: None,
                    allow_insecure_http_loopback: None,
                    username: None,
                    password: None,
                    region: None,
                    bucket: None,
                    path_style: None,
                    access_key_id: None,
                    secret_access_key: None,
                    session_token: None,
                    clear_session_token: false,
                    gist_id: None,
                    access_token: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(err_t.code, SyncIpcErrorCode::ReplicaKindUnsupported);
        }

        // 3) Debug redaction on DTOs.
        let secret_ak = "AKIASECRETKEYTEST123";
        let secret_sk = "SUPERSECRETACCESSKEYVALUE999";
        let secret_tok = "IQoJb3JpZ2luX2VjEC_SESSION_TOKEN_SECRET";
        let req_dbg = SyncReplicaUpsertRequestDto {
            id: None,
            display_name: String::from("s3-dbg"),
            kind: ReplicaKind::S3,
            enabled: true,
            endpoint_url: String::from("https://s3.us-east-1.amazonaws.com"),
            path_prefix: String::new(),
            auth_mode: ReplicaAuthMode::None,
            allow_insecure_http_loopback: false,
            username: None,
            password: None,
            region: Some(String::from("US-EAST-1")),
            bucket: Some(String::from("my.dot.bucket")),
            path_style: Some(false),
            access_key_id: Some(String::from(secret_ak)),
            secret_access_key: Some(String::from(secret_sk)),
            session_token: Some(String::from(secret_tok)),
            clear_session_token: false,
            gist_id: None,
            access_token: None,
        };
        let dbg_str = format!("{req_dbg:?}");
        assert!(!dbg_str.contains(secret_ak));
        assert!(!dbg_str.contains(secret_sk));
        assert!(!dbg_str.contains(secret_tok));
        assert!(dbg_str.contains("has_access_key_id: true"));
        assert!(dbg_str.contains("has_secret_access_key: true"));
        assert!(dbg_str.contains("has_session_token: true"));

        let test_dbg = SyncReplicaTestRequestDto {
            replica_id: None,
            kind: Some(ReplicaKind::S3),
            endpoint_url: Some(String::from("https://s3.us-east-1.amazonaws.com")),
            path_prefix: None,
            auth_mode: Some(ReplicaAuthMode::None),
            allow_insecure_http_loopback: Some(false),
            username: None,
            password: None,
            region: Some(String::from("us-east-1")),
            bucket: Some(String::from("my-bucket")),
            path_style: Some(true),
            access_key_id: Some(String::from(secret_ak)),
            secret_access_key: Some(String::from(secret_sk)),
            session_token: Some(String::from(secret_tok)),
            clear_session_token: false,
            gist_id: None,
            access_token: None,
        };
        let tdbg = format!("{test_dbg:?}");
        assert!(!tdbg.contains(secret_ak));
        assert!(!tdbg.contains(secret_sk));
        assert!(!tdbg.contains(secret_tok));

        // 4) Policy checks: non-loopback HTTP -> Tls, loopback path_style=false -> Unsupported,
        //    control chars / >4096B -> InvalidInput, half AK/SK -> MissingCredentials,
        //    conflicting session_token + clear_session_token -> InvalidInput.
        let base_s3 = |ep: &str, allow_lo: bool, ps: bool, ak: Option<&str>, sk: Option<&str>, tok: Option<&str>, clr: bool| {
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("S3"),
                kind: ReplicaKind::S3,
                enabled: true,
                endpoint_url: ep.to_string(),
                path_prefix: String::from("sync/root"),
                auth_mode: ReplicaAuthMode::None, // Must be ignored for S3!
                allow_insecure_http_loopback: allow_lo,
                username: None,
                password: None,
                region: Some(String::from("US-West-2")),
                bucket: Some(String::from("my.dot.bucket")),
                path_style: Some(ps),
                access_key_id: ak.map(String::from),
                secret_access_key: sk.map(String::from),
                session_token: tok.map(String::from),
                clear_session_token: clr,
                gist_id: None,
                access_token: None,
            }
        };
        assert_eq!(
            sync_replica_upsert_impl(
                &state,
                base_s3("http://192.168.1.10:9000", true, true, Some(secret_ak), Some(secret_sk), None, false)
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::Tls
        );
        assert_eq!(
            sync_replica_upsert_impl(
                &state,
                base_s3("http://127.0.0.1:9000", true, false, Some(secret_ak), Some(secret_sk), None, false)
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::Unsupported
        );
        assert_eq!(
            sync_replica_upsert_impl(
                &state,
                base_s3("http://127.0.0.1:9000", true, true, Some("bad\nak"), Some(secret_sk), None, false)
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::InvalidInput
        );
        let too_long = "a".repeat(4097);
        assert_eq!(
            sync_replica_upsert_impl(
                &state,
                base_s3("http://127.0.0.1:9000", true, true, Some(secret_ak), Some(&too_long), None, false)
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::InvalidInput
        );
        assert_eq!(
            sync_replica_upsert_impl(
                &state,
                base_s3("http://127.0.0.1:9000", true, true, Some(secret_ak), None, None, false)
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::MissingCredentials
        );
        assert_eq!(
            sync_replica_upsert_impl(
                &state,
                base_s3("http://127.0.0.1:9000", true, true, Some(secret_ak), Some(secret_sk), Some(secret_tok), true)
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::InvalidInput
        );

        // 5) Create S3 with loopback + session_token (even with auth_mode == None!).
        let created = sync_replica_upsert_impl(
            &state,
            base_s3(
                "http://127.0.0.1:9000",
                true,
                true,
                Some(secret_ak),
                Some(secret_sk),
                Some(secret_tok),
                false,
            ),
        )
        .await
        .unwrap();
        assert_eq!(created.kind, ReplicaKind::S3);
        assert!(created.allow_insecure_http_loopback, "replica_entry_to_dto must preserve allow_insecure_http_loopback");
        assert!(created.has_credentials);
        assert!(created.has_session_token);
        assert!(created.path_style);
        assert_eq!(created.region.as_deref(), Some("us-west-2"));
        assert_eq!(created.bucket.as_deref(), Some("my.dot.bucket"));
        assert!(created.bucket_contains_dot);
        let json = serde_json::to_string(&created).unwrap();
        assert!(!json.contains(secret_ak));
        assert!(!json.contains(secret_sk));
        assert!(!json.contains(secret_tok));

        // 6) Defensive replica_entry_to_dto check when sealed_credentials_b64 is None.
        let mut forged = SyncReplicasStore::load_or_default_strict(&sync_replicas_path(&dir))
            .unwrap()
            .replicas[0]
            .clone();
        forged.sealed_credentials_b64 = None;
        if let ReplicaBackendConfig::S3(ref mut cfg) = forged.config {
            cfg.has_session_token = true;
        }
        let forged_dto = replica_entry_to_dto(&forged);
        assert!(!forged_dto.has_credentials);
        assert!(!forged_dto.has_session_token);

        // 7) Edit leaving AK/SK/token blank preserves session_token and AK/SK.
        let mut req_kept = base_s3("http://127.0.0.1:9000", true, true, None, None, None, false);
        req_kept.id = Some(created.id.clone());
        req_kept.display_name = String::from("S3 Kept");
        let kept = sync_replica_upsert_impl(&state, req_kept).await.unwrap();
        assert!(kept.has_credentials);
        assert!(kept.has_session_token);

        // 8) Edit with clear_session_token=true & blank AK/SK clears token while keeping AK/SK!
        let mut req_cleared = base_s3("http://127.0.0.1:9000", true, true, None, None, None, true);
        req_cleared.id = Some(created.id.clone());
        req_cleared.display_name = String::from("S3 Cleared");
        let cleared = sync_replica_upsert_impl(&state, req_cleared).await.unwrap();
        assert!(cleared.has_credentials);
        assert!(!cleared.has_session_token);
        let protector = default_replica_credential_protector();
        let entry_cleared = SyncReplicasStore::load_or_default_strict(&sync_replicas_path(&dir))
            .unwrap()
            .replicas
            .into_iter()
            .next()
            .unwrap();
        match entry_cleared.unseal_credentials(protector.as_ref()).unwrap() {
            Some(ReplicaCredentials::S3 {
                access_key_id,
                secret_access_key,
                session_token,
            }) => {
                assert_eq!(access_key_id.as_str(), secret_ak);
                assert_eq!(secret_access_key.as_str(), secret_sk);
                assert!(session_token.is_none());
            }
            other => panic!("unexpected creds: {other:?}"),
        }

        // 9) Edit replacing session_token with blank AK/SK updates token while keeping AK/SK.
        let new_tok = "NEW_STS_TOKEN_ABC";
        let mut req_replaced =
            base_s3("http://127.0.0.1:9000", true, true, None, None, Some(new_tok), false);
        req_replaced.id = Some(created.id.clone());
        req_replaced.display_name = String::from("S3 Replaced");
        let replaced = sync_replica_upsert_impl(&state, req_replaced).await.unwrap();
        assert!(replaced.has_credentials);
        assert!(replaced.has_session_token);
        let entry_rep = SyncReplicasStore::load_or_default_strict(&sync_replicas_path(&dir))
            .unwrap()
            .replicas
            .into_iter()
            .next()
            .unwrap();
        match entry_rep.unseal_credentials(protector.as_ref()).unwrap() {
            Some(ReplicaCredentials::S3 {
                session_token, ..
            }) => {
                assert_eq!(session_token.as_deref().map(String::as_str), Some(new_tok));
            }
            other => panic!("unexpected creds: {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2b_s3_cross_scope_edit_and_test_reject_credential_reuse() {
        let dir = temp_dir("p2b-s3-xscope");
        let state = AppState::init(&dir).unwrap();
        let (_idx, _rk, _kp) = seed_test_space(&dir);

        let created = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("S3A"),
                kind: ReplicaKind::S3,
                enabled: true,
                endpoint_url: String::from("https://s3-a.example.com"),
                path_prefix: String::from("p1"),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: Some(String::from("us-east-1")),
                bucket: Some(String::from("bucket-a")),
                path_style: Some(true),
                access_key_id: Some(String::from("AKIAOLD1")),
                secret_access_key: Some(String::from("SECRETOLD1")),
                session_token: Some(String::from("TOKOLD1")),
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();

        let reseed_state = |dir: &Path, id: &str| {
            let mut idx = LocalSyncIndex::load_strict(&sync_index_path(dir)).unwrap().unwrap();
            idx.replica_states.insert(
                id.to_string(),
                PerReplicaSyncState {
                    self_manifest_seq: 7,
                    space_etag: Some(String::from("\"etag\"")),
                    ..PerReplicaSyncState::default()
                },
            );
            idx.save_atomic(&sync_index_path(dir)).unwrap();
        };
        reseed_state(&dir, &created.id);

        // 4 scope changes must ALL fail with MissingCredentials in both upsert & inline test_connection
        // without clearing replica_states!
        let cases = [
            ("https://s3-b.example.com", "us-east-1", "bucket-a", true),
            ("https://s3-a.example.com", "eu-west-1", "bucket-a", true),
            ("https://s3-a.example.com", "us-east-1", "bucket-b", true),
            ("https://s3-a.example.com", "us-east-1", "bucket-a", false),
        ];
        for (ep, reg, bkt, ps) in cases {
            let err_u = sync_replica_upsert_impl(
                &state,
                SyncReplicaUpsertRequestDto {
                    id: Some(created.id.clone()),
                    display_name: String::from("S3A"),
                    kind: ReplicaKind::S3,
                    enabled: true,
                    endpoint_url: ep.to_string(),
                    path_prefix: String::from("p1"),
                    auth_mode: ReplicaAuthMode::None,
                    allow_insecure_http_loopback: false,
                    username: None,
                    password: None,
                    region: Some(reg.to_string()),
                    bucket: Some(bkt.to_string()),
                    path_style: Some(ps),
                    access_key_id: None,
                    secret_access_key: None,
                    session_token: None,
                    clear_session_token: false,
                    gist_id: None,
                    access_token: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(err_u.code, SyncIpcErrorCode::MissingCredentials, "upsert {ep}/{reg}/{bkt}/{ps}");

            let err_t = sync_replica_test_connection_impl(
                &state,
                SyncReplicaTestRequestDto {
                    replica_id: Some(created.id.clone()),
                    kind: Some(ReplicaKind::S3),
                    endpoint_url: Some(ep.to_string()),
                    path_prefix: Some(String::from("p1")),
                    auth_mode: Some(ReplicaAuthMode::None),
                    allow_insecure_http_loopback: Some(false),
                    username: None,
                    password: None,
                    region: Some(reg.to_string()),
                    bucket: Some(bkt.to_string()),
                    path_style: Some(ps),
                    access_key_id: None,
                    secret_access_key: None,
                    session_token: None,
                    clear_session_token: false,
                    gist_id: None,
                    access_token: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(err_t.code, SyncIpcErrorCode::MissingCredentials, "test {ep}/{reg}/{bkt}/{ps}");

            let idx_still = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
            assert!(idx_still.replica_states.contains_key(&created.id));
        }

        // Case-only region change is allowed with blank creds.
        let same_reg = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(created.id.clone()),
                display_name: String::from("S3A"),
                kind: ReplicaKind::S3,
                enabled: true,
                endpoint_url: String::from("https://s3-a.example.com"),
                path_prefix: String::from("p1"),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: Some(String::from("US-EAST-1")),
                bucket: Some(String::from("bucket-a")),
                path_style: Some(true),
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(same_reg.region.as_deref(), Some("us-east-1"));
        assert!(LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap().replica_states.contains_key(&created.id));

        // path_prefix change succeeds with blank creds AND clears replica_states.
        let _ = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(created.id.clone()),
                display_name: String::from("S3A"),
                kind: ReplicaKind::S3,
                enabled: true,
                endpoint_url: String::from("https://s3-a.example.com"),
                path_prefix: String::from("p2"),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: Some(String::from("us-east-1")),
                bucket: Some(String::from("bucket-a")),
                path_style: Some(true),
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert!(!LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap().replica_states.contains_key(&created.id));

        // Re-seed, then change bucket WITH new AK/SK -> succeeds and clears replica_states.
        reseed_state(&dir, &created.id);
        let moved = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(created.id.clone()),
                display_name: String::from("S3B"),
                kind: ReplicaKind::S3,
                enabled: true,
                endpoint_url: String::from("https://s3-a.example.com"),
                path_prefix: String::from("p2"),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: Some(String::from("eu-west-1")),
                bucket: Some(String::from("bucket-b")),
                path_style: Some(false),
                access_key_id: Some(String::from("AKIANEW2")),
                secret_access_key: Some(String::from("SECRETNEW2")),
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(moved.bucket.as_deref(), Some("bucket-b"));
        assert_eq!(moved.region.as_deref(), Some("eu-west-1"));
        assert!(!moved.path_style);
        assert!(!moved.has_session_token);
        assert!(!LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap().replica_states.contains_key(&created.id));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2b_s3_test_connection_loopback_read_only_and_sigv4() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let saw_write = Arc::new(AtomicBool::new(false));
        let saw_sigv4 = Arc::new(AtomicBool::new(false));
        let saw_tok = Arc::new(AtomicBool::new(false));
        let saw_write_srv = Arc::clone(&saw_write);
        let saw_sigv4_srv = Arc::clone(&saw_sigv4);
        let saw_tok_srv = Arc::clone(&saw_tok);
        let server = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let method = req.split_whitespace().next().unwrap_or("");
                if matches!(method, "PUT" | "POST" | "DELETE") {
                    saw_write_srv.store(true, Ordering::Release);
                }
                let lower = req.to_ascii_lowercase();
                if lower.contains("authorization: aws4-hmac-sha256 ") {
                    saw_sigv4_srv.store(true, Ordering::Release);
                }
                if lower.contains("x-amz-security-token: sts-probe-tok") {
                    saw_tok_srv.store(true, Ordering::Release);
                }
                let resp = if req.contains("space.enc") {
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"
                };
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let dir = temp_dir("p2b-s3-probe");
        let state = AppState::init(&dir).unwrap();
        let probe = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: None,
                kind: Some(ReplicaKind::S3),
                endpoint_url: Some(format!("http://127.0.0.1:{}", addr.port())),
                path_prefix: Some(String::new()),
                auth_mode: Some(ReplicaAuthMode::None),
                allow_insecure_http_loopback: Some(true),
                username: None,
                password: None,
                region: Some(String::from("us-east-1")),
                bucket: Some(String::from("test-bucket")),
                path_style: Some(true),
                access_key_id: Some(String::from("AKIATEST")),
                secret_access_key: Some(String::from("SECRETTEST")),
                session_token: Some(String::from("sts-probe-tok")),
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert!(probe.reachable, "expected reachable: {probe:?}");
        assert!(!probe.has_space_manifest);
        assert!(probe.error_code.is_none());
        assert!(!saw_write.load(Ordering::Acquire));
        assert!(saw_sigv4.load(Ordering::Acquire));
        assert!(saw_tok.load(Ordering::Acquire));
        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2b_i1_a_joiner_two_empty_syncs_before_a_pushes_45() {
        let dir_a = temp_dir("p2b-i1-a-a");
        let dir_b = temp_dir("p2b-i1-a-b");
        let state_a = AppState::init(&dir_a).unwrap();
        let state_b = AppState::init(&dir_b).unwrap();
        let (_dev_a, _dev_b) = seed_pair_spaces(&dir_a, &dir_b, true); // dev_b > dev_a
        seed_shared_mock_replica(&state_a, &state_b);
        let shared = Arc::new(MockSyncAdapter::new("shared-rep"));

        let read_ret = |d: &Path| {
            settings::load(&d.join(SETTINGS_FILE_NAME))
                .file
                .values
                .transfer_history_retention_days
        };
        // A modifies 45 (not pushed yet).
        settings::patch(
            &dir_a.join(SETTINGS_FILE_NAME),
            &settings::SettingsPatch {
                transfer_history_retention_days: Some(45),
                ..Default::default()
            },
            1_000,
        )
        .unwrap();
        assert_eq!(read_ret(&dir_b), 30);

        // B (default 30) runs 2 consecutive empty syncs before A pushes!
        for _ in 0..2 {
            sync_run_now_with_factory(&state_b, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
        }
        assert!(
            LocalSyncIndex::load_strict(&sync_index_path(&dir_b))
                .unwrap()
                .unwrap()
                .self_manifest_seq
                >= 1
        );

        // Now A pushes 45, then B syncs, then A syncs -> both converge to 45!
        for st in [&state_a, &state_b, &state_a] {
            sync_run_now_with_factory(st, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
        }
        assert_eq!(read_ret(&dir_a), 45);
        assert_eq!(read_ret(&dir_b), 45);

        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn phase2b_i1_b_migrated_default_30_with_timestamp_still_held_back() {
        let dir_a = temp_dir("p2b-i1-b-a");
        let dir_b = temp_dir("p2b-i1-b-b");
        let state_a = AppState::init(&dir_a).unwrap();
        let state_b = AppState::init(&dir_b).unwrap();
        let (_dev_a, _dev_b) = seed_pair_spaces(&dir_a, &dir_b, true); // dev_b > dev_a
        seed_shared_mock_replica(&state_a, &state_b);
        let shared = Arc::new(MockSyncAdapter::new("shared-rep"));

        let read_ret = |d: &Path| {
            settings::load(&d.join(SETTINGS_FILE_NAME))
                .file
                .values
                .transfer_history_retention_days
        };
        // A sets 45 at T=1000.
        settings::patch(
            &dir_a.join(SETTINGS_FILE_NAME),
            &settings::SettingsPatch {
                transfer_history_retention_days: Some(45),
                ..Default::default()
            },
            1_000,
        )
        .unwrap();
        // B migrates default 30 via migrate_from_legacy -> must NOT record timestamp!
        let mig = settings::migrate_from_legacy(
            &dir_b.join(SETTINGS_FILE_NAME),
            &settings::SettingsLegacyInput {
                transfer_history_retention_days: Some(serde_json::json!(30)),
                ..Default::default()
            },
            2_000,
        )
        .unwrap();
        assert_eq!(mig.file.values.transfer_history_retention_days, 30);
        assert!(
            !mig.file
                .field_updated_at_unix_ms
                .contains_key("transfer_history_retention_days"),
            "migrate_from_legacy must not timestamp default values"
        );

        // B runs 2 syncs before A pushes 45 -> default 30 must remain held back!
        for _ in 0..2 {
            sync_run_now_with_factory(&state_b, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
        }
        // A pushes 45, B syncs, A syncs -> both converge to 45!
        for st in [&state_a, &state_b, &state_a] {
            sync_run_now_with_factory(st, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
        }
        assert_eq!(read_ret(&dir_a), 45);
        assert_eq!(read_ret(&dir_b), 45);

        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn phase2b_i1_c_delayed_push_uses_field_updated_at_unix_ms_lww() {
        for a_less_than_b in [true, false] {
            let dir_a = temp_dir(if a_less_than_b { "p2b-i1-c-lt-a" } else { "p2b-i1-c-gt-a" });
            let dir_b = temp_dir(if a_less_than_b { "p2b-i1-c-lt-b" } else { "p2b-i1-c-gt-b" });
            let state_a = AppState::init(&dir_a).unwrap();
            let state_b = AppState::init(&dir_b).unwrap();
            let (_dev_a, _dev_b) = seed_pair_spaces(&dir_a, &dir_b, a_less_than_b);
            seed_shared_mock_replica(&state_a, &state_b);
            let shared = Arc::new(MockSyncAdapter::new("shared-rep"));

            let read_ret = |d: &Path| {
                settings::load(&d.join(SETTINGS_FILE_NAME))
                    .file
                    .values
                    .transfer_history_retention_days
            };

            // A modifies to 45 at T=100 (does NOT push until later when wall clock is far past T=200!).
            settings::patch(
                &dir_a.join(SETTINGS_FILE_NAME),
                &settings::SettingsPatch {
                    transfer_history_retention_days: Some(45),
                    ..Default::default()
                },
                100,
            )
            .unwrap();
            // B modifies to 60 at T=200 (newer edit than A's T=100).
            settings::patch(
                &dir_b.join(SETTINGS_FILE_NAME),
                &settings::SettingsPatch {
                    transfer_history_retention_days: Some(60),
                    ..Default::default()
                },
                200,
            )
            .unwrap();

            // A pushes first (at real wall-clock "T=300+"), then B syncs, then A syncs.
            // Remote entry MUST carry A's field_updated_at_unix_ms (100), NOT wall-clock now_ms!
            // Therefore B's 60 (200) MUST win deterministically for BOTH UUID orders!
            for st in [&state_a, &state_b, &state_a] {
                sync_run_now_with_factory(st, None, |_| {
                    let m = Arc::clone(&shared);
                    async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
                })
                .await
                .unwrap();
            }
            assert_eq!(
                read_ret(&dir_b),
                60,
                "B (T=200) must beat A (T=100 pushed late) for a_less_than_b={a_less_than_b}"
            );
            assert_eq!(
                read_ret(&dir_a),
                60,
                "A (T=100) must converge to B (T=200) for a_less_than_b={a_less_than_b}"
            );

            let _ = std::fs::remove_dir_all(&dir_a);
            let _ = std::fs::remove_dir_all(&dir_b);
        }
    }

    #[tokio::test]
    async fn phase2b_i1_c_explicit_revert_to_default_30_wins_over_older_45() {
        for a_less_than_b in [true, false] {
            let dir_a = temp_dir(if a_less_than_b { "p2b-i1-rev-lt-a" } else { "p2b-i1-rev-gt-a" });
            let dir_b = temp_dir(if a_less_than_b { "p2b-i1-rev-lt-b" } else { "p2b-i1-rev-gt-b" });
            let state_a = AppState::init(&dir_a).unwrap();
            let state_b = AppState::init(&dir_b).unwrap();
            let (_dev_a, _dev_b) = seed_pair_spaces(&dir_a, &dir_b, a_less_than_b);
            seed_shared_mock_replica(&state_a, &state_b);
            let shared = Arc::new(MockSyncAdapter::new("shared-rep"));
            let read_ret = |d: &Path| {
                settings::load(&d.join(SETTINGS_FILE_NAME))
                    .file
                    .values
                    .transfer_history_retention_days
            };

            // A sets 45 at T=100; B explicitly sets default 30 at T=200 (has_ts=true via patch!).
            settings::patch(
                &dir_a.join(SETTINGS_FILE_NAME),
                &settings::SettingsPatch {
                    transfer_history_retention_days: Some(45),
                    ..Default::default()
                },
                100,
            )
            .unwrap();
            settings::patch(
                &dir_b.join(SETTINGS_FILE_NAME),
                &settings::SettingsPatch {
                    transfer_history_retention_days: Some(30),
                    ..Default::default()
                },
                200,
            )
            .unwrap();

            for st in [&state_a, &state_b, &state_a] {
                sync_run_now_with_factory(st, None, |_| {
                    let m = Arc::clone(&shared);
                    async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
                })
                .await
                .unwrap();
            }
            assert_eq!(
                read_ret(&dir_a),
                30,
                "explicit default 30 (T=200) must beat older 45 (T=100) for a_less_than_b={a_less_than_b}"
            );
            assert_eq!(read_ret(&dir_b), 30);

            let _ = std::fs::remove_dir_all(&dir_a);
            let _ = std::fs::remove_dir_all(&dir_b);
        }
    }

    #[tokio::test]
    async fn phase2b_i1_d_older_explicit_local_loses_to_newer_remote_both_uuid_orders() {
        for a_less_than_b in [true, false] {
            let dir_a = temp_dir(if a_less_than_b { "p2b-i1-d-lt-a" } else { "p2b-i1-d-gt-a" });
            let dir_b = temp_dir(if a_less_than_b { "p2b-i1-d-lt-b" } else { "p2b-i1-d-gt-b" });
            let state_a = AppState::init(&dir_a).unwrap();
            let state_b = AppState::init(&dir_b).unwrap();
            let (_dev_a, _dev_b) = seed_pair_spaces(&dir_a, &dir_b, a_less_than_b);
            seed_shared_mock_replica(&state_a, &state_b);
            let shared = Arc::new(MockSyncAdapter::new("shared-rep"));
            let read_ret = |d: &Path| {
                settings::load(&d.join(SETTINGS_FILE_NAME))
                    .file
                    .values
                    .transfer_history_retention_days
            };

            // A sets 45 at T=200 (newer); B explicitly sets 40 at T=100 (older, unindexed).
            settings::patch(
                &dir_a.join(SETTINGS_FILE_NAME),
                &settings::SettingsPatch {
                    transfer_history_retention_days: Some(45),
                    ..Default::default()
                },
                200,
            )
            .unwrap();
            settings::patch(
                &dir_b.join(SETTINGS_FILE_NAME),
                &settings::SettingsPatch {
                    transfer_history_retention_days: Some(40),
                    ..Default::default()
                },
                100,
            )
            .unwrap();

            for st in [&state_a, &state_b, &state_a] {
                sync_run_now_with_factory(st, None, |_| {
                    let m = Arc::clone(&shared);
                    async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
                })
                .await
                .unwrap();
            }
            assert_eq!(
                read_ret(&dir_b),
                45,
                "B explicit 40 (T=100) must yield to A 45 (T=200) for a_less_than_b={a_less_than_b}"
            );
            assert_eq!(read_ret(&dir_a), 45);

            let _ = std::fs::remove_dir_all(&dir_a);
            let _ = std::fs::remove_dir_all(&dir_b);
        }
    }

    #[tokio::test]
    async fn phase2b_i1_future_2099_timestamp_clamped_and_does_not_suppress_local_edit() {
        let dir_a = temp_dir("p2b-i1-2099-a");
        let dir_b = temp_dir("p2b-i1-2099-b");
        let state_a = AppState::init(&dir_a).unwrap();
        let state_b = AppState::init(&dir_b).unwrap();
        let (_dev_a, _dev_b) = seed_pair_spaces(&dir_a, &dir_b, true);
        seed_shared_mock_replica(&state_a, &state_b);
        let shared = Arc::new(MockSyncAdapter::new("shared-rep"));
        let year_2099_ms: u64 = 4_070_908_800_000;

        // A pushes 45 with year-2099 timestamp.
        settings::patch(
            &dir_a.join(SETTINGS_FILE_NAME),
            &settings::SettingsPatch {
                transfer_history_retention_days: Some(45),
                ..Default::default()
            },
            year_2099_ms,
        )
        .unwrap();
        for st in [&state_a, &state_b] {
            sync_run_now_with_factory(st, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
        }
        let b_after_pull = settings::load(&dir_b.join(SETTINGS_FILE_NAME)).file;
        assert_eq!(b_after_pull.values.transfer_history_retention_days, 45);
        let stored_ts = b_after_pull
            .field_updated_at_unix_ms
            .get("transfer_history_retention_days")
            .copied()
            .unwrap_or(0);
        let now_u64 = now_unix_ms_u128() as u64;
        assert!(
            stored_ts <= now_u64.saturating_add(MAX_SETTING_CLOCK_SKEW_MS),
            "remote 2099 timestamp must be clamped: stored_ts={stored_ts}, now={now_u64}"
        );

        // Now B modifies locally to 60 at current wall clock -> MUST survive & push to A!
        settings::patch(
            &dir_b.join(SETTINGS_FILE_NAME),
            &settings::SettingsPatch {
                transfer_history_retention_days: Some(60),
                ..Default::default()
            },
            now_u64,
        )
        .unwrap();
        for st in [&state_b, &state_a] {
            sync_run_now_with_factory(st, None, |_| {
                let m = Arc::clone(&shared);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
        }
        assert_eq!(
            settings::load(&dir_b.join(SETTINGS_FILE_NAME))
                .file
                .values
                .transfer_history_retention_days,
            60
        );
        assert_eq!(
            settings::load(&dir_a.join(SETTINGS_FILE_NAME))
                .file
                .values
                .transfer_history_retention_days,
            60
        );

        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn phase2b_s3_test_connection_saved_clear_session_token_override() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let saw_tok = Arc::new(AtomicBool::new(false));
        let saw_sigv4 = Arc::new(AtomicBool::new(false));
        let saw_tok_srv = Arc::clone(&saw_tok);
        let saw_sigv4_srv = Arc::clone(&saw_sigv4);
        let server = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                if req.contains("authorization: aws4-hmac-sha256 ") {
                    saw_sigv4_srv.store(true, Ordering::Release);
                }
                if req.contains("x-amz-security-token") {
                    saw_tok_srv.store(true, Ordering::Release);
                }
                let resp = if req.contains("space.enc") {
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"
                };
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let dir = temp_dir("p2b-s3-saved-clear-tok");
        let state = AppState::init(&dir).unwrap();
        let saved = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("S3Saved"),
                kind: ReplicaKind::S3,
                enabled: true,
                endpoint_url: format!("http://127.0.0.1:{}", addr.port()),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: Some(String::from("us-east-1")),
                bucket: Some(String::from("test-bucket")),
                path_style: Some(true),
                access_key_id: Some(String::from("AKIATEST")),
                secret_access_key: Some(String::from("SECRETTEST")),
                session_token: Some(String::from("OLD_STS_TOK")),
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert!(saved.has_session_token);

        let probe = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: Some(saved.id.clone()),
                kind: None,
                endpoint_url: None,
                path_prefix: None,
                auth_mode: None,
                allow_insecure_http_loopback: None,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: true,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert!(probe.reachable, "expected reachable: {probe:?}");
        assert!(saw_sigv4.load(Ordering::Acquire));
        assert!(
            !saw_tok.load(Ordering::Acquire),
            "clear_session_token=true on saved non-inline test must NOT send x-amz-security-token"
        );

        // Disk config must remain untouched!
        let persisted = sync_replicas_list_impl(&state).await.unwrap();
        assert!(persisted.replicas[0].has_session_token);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2c_gist_crud_dto_redaction_validation_and_error_codes() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // 1) Error code mappings & fixed messages.
        let pub_err = SyncIpcError::from(SyncAdapterError::PublicGistRejected);
        assert_eq!(pub_err.code, SyncIpcErrorCode::PublicGistRejected);
        assert_eq!(
            serde_json::to_value(pub_err.code).unwrap(),
            serde_json::json!("public_gist_rejected")
        );
        assert!(!pub_err.message.is_empty());

        let too_large = SyncIpcError::from(SyncAdapterError::PayloadTooLarge);
        assert_eq!(too_large.code, SyncIpcErrorCode::PayloadTooLarge);

        // 2) Legacy GistReplicaConfig JSON without allow_insecure_http_loopback deserializes cleanly.
        let legacy_cfg: GistReplicaConfig =
            serde_json::from_str(r#"{"gist_id":"abc123","api_base_url":"https://api.github.com"}"#)
                .unwrap();
        assert!(!legacy_cfg.allow_insecure_http_loopback);

        // 3) Debug redaction on request DTOs.
        let pat = "ghp_SUPER_SECRET_CANARY_TOKEN_987654";
        let upsert_dbg = format!(
            "{:?}",
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("GistDbg"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: String::new(),
                path_prefix: String::from("ignored/prefix"),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("AbCd1234")),
                access_token: Some(String::from(pat)),
            }
        );
        assert!(!upsert_dbg.contains(pat));
        assert!(upsert_dbg.contains("has_access_token: true"));

        let test_dbg = format!(
            "{:?}",
            SyncReplicaTestRequestDto {
                replica_id: None,
                kind: Some(ReplicaKind::Gist),
                endpoint_url: None,
                path_prefix: None,
                auth_mode: None,
                allow_insecure_http_loopback: None,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("AbCd1234")),
                access_token: Some(String::from(pat)),
            }
        );
        assert!(!test_dbg.contains(pat));
        assert!(test_dbg.contains("has_access_token: true"));

        let dir = temp_dir("p2c-gist-crud");
        let state = AppState::init(&dir).unwrap();

        let make_req = |ep: &str, gid: Option<&str>, tok: Option<&str>, lo: bool| {
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("MyGist"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: ep.to_string(),
                path_prefix: String::from("should/be/ignored"),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: lo,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: gid.map(String::from),
                access_token: tok.map(String::from),
            }
        };

        // 4) Validation failures: bad gist_id, control char / oversized / whitespace PAT, missing PAT, non-loopback HTTP.
        for bad_gid in [None, Some(""), Some("bad/id"), Some("../evil"), Some("a b")] {
            assert_eq!(
                sync_replica_upsert_impl(&state, make_req("", bad_gid, Some(pat), false))
                    .await
                    .unwrap_err()
                    .code,
                SyncIpcErrorCode::InvalidInput
            );
        }
        let too_long_pat = "a".repeat(4097);
        for bad_tok in [Some("   "), Some("ghp_bad\ntok"), Some(too_long_pat.as_str())] {
            assert_eq!(
                sync_replica_upsert_impl(&state, make_req("", Some("abc123"), bad_tok, false))
                    .await
                    .unwrap_err()
                    .code,
                SyncIpcErrorCode::InvalidInput
            );
        }
        assert_eq!(
            sync_replica_upsert_impl(&state, make_req("", Some("abc123"), None, false))
                .await
                .unwrap_err()
                .code,
            SyncIpcErrorCode::MissingCredentials
        );
        assert_eq!(
            sync_replica_upsert_impl(
                &state,
                make_req("http://example.com", Some("abc123"), Some(pat), true)
            )
            .await
            .unwrap_err()
            .code,
            SyncIpcErrorCode::Tls
        );

        // 5) Valid create with blank endpoint defaults to https://api.github.com and clears path_prefix.
        let created = sync_replica_upsert_impl(
            &state,
            make_req("", Some("AbCd1234EF"), Some(pat), false),
        )
        .await
        .unwrap();
        assert_eq!(created.kind, ReplicaKind::Gist);
        assert_eq!(created.endpoint_url, "https://api.github.com");
        assert_eq!(created.path_prefix, "");
        assert_eq!(created.gist_id.as_deref(), Some("abcd1234ef"));
        assert!(created.has_credentials);
        assert!(!created.allow_insecure_http_loopback);
        assert_eq!(
            created.fingerprint,
            tk_core::sync::replicas::canonical_gist_fingerprint(
                Some("https://api.github.com"),
                Some("abcd1234ef")
            )
        );
        let dto_json = serde_json::to_string(&created).unwrap();
        assert!(!dto_json.contains(pat));
        let disk_json = std::fs::read_to_string(sync_replicas_path(&dir)).unwrap();
        assert!(!disk_json.contains(pat));

        // 6) Cross-kind edit (Gist -> WebDav) rejected.
        let cross_kind = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(created.id.clone()),
                display_name: String::from("Switched"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://dav.example.com"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(cross_kind.code, SyncIpcErrorCode::ReplicaKindUnsupported);

        // 7) Loopback test_connection: public:true -> public_gist_rejected, public:false -> reachable.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let is_public = Arc::new(AtomicBool::new(true));
        let is_public_srv = Arc::clone(&is_public);
        let patch_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let patch_hits_srv = Arc::clone(&patch_hits);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.starts_with("PATCH ") {
                    patch_hits_srv.fetch_add(1, Ordering::AcqRel);
                }
                let body = if is_public_srv.load(Ordering::Acquire) {
                    r#"{"public":true,"files":{}}"#
                } else {
                    r#"{"public":false,"files":{}}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let probe_pub = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: None,
                kind: Some(ReplicaKind::Gist),
                endpoint_url: Some(format!("http://127.0.0.1:{}", addr.port())),
                path_prefix: None,
                auth_mode: None,
                allow_insecure_http_loopback: Some(true),
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("abcd1234")),
                access_token: Some(String::from(pat)),
            },
        )
        .await
        .unwrap();
        assert!(!probe_pub.reachable);
        assert_eq!(probe_pub.error_code.as_deref(), Some("public_gist_rejected"));

        is_public.store(false, Ordering::Release);
        let probe_ok = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: None,
                kind: Some(ReplicaKind::Gist),
                endpoint_url: Some(format!("http://127.0.0.1:{}", addr.port())),
                path_prefix: None,
                auth_mode: None,
                allow_insecure_http_loopback: Some(true),
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("abcd1234")),
                access_token: Some(String::from(pat)),
            },
        )
        .await
        .unwrap();
        assert!(probe_ok.reachable);
        assert!(!probe_ok.has_space_manifest);
        let caps = probe_ok.capabilities.unwrap();
        assert!(!caps.binary_safe);
        assert!(caps.supports_rate_limit_hint);
        assert_eq!(caps.auth_schemes, vec![String::from("bearer")]);
        assert_eq!(patch_hits.load(Ordering::Acquire), 0);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2c_gist_cross_scope_edit_and_test_reject_pat_reuse_zero_network() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hit_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hit_count_srv = Arc::clone(&hit_count);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                hit_count_srv.fetch_add(1, Ordering::AcqRel);
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"public":false,"files":{}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let dir = temp_dir("p2c-gist-f4");
        let state = AppState::init(&dir).unwrap();
        let (_dev_a, _dev_b) = seed_pair_spaces(&dir, &temp_dir("p2c-gist-f4-unused"), false);
        let base_url = format!("http://127.0.0.1:{}", addr.port());

        let saved = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("GistF4"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: base_url.clone(),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("abcd1234")),
                access_token: Some(String::from("ghp_ORIGINAL_TOKEN")),
            },
        )
        .await
        .unwrap();

        // Seed replica_states[saved.id] so we can verify T2-M2 reset ordering on gist_id change.
        {
            let idx_path = sync_index_path(&dir);
            let mut idx = LocalSyncIndex::load_strict(&idx_path).unwrap().unwrap();
            idx.replica_states.insert(
                saved.id.clone(),
                PerReplicaSyncState {
                    self_manifest_seq: 7,
                    ..PerReplicaSyncState::default()
                },
            );
            idx.save_atomic(&idx_path).unwrap();
        }

        // F-4 #1: endpoint_url: None + changed gist_id + blank PAT -> MissingCredentials, ZERO network!
        let err_gid = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: Some(saved.id.clone()),
                kind: Some(ReplicaKind::Gist),
                endpoint_url: None,
                path_prefix: None,
                auth_mode: None,
                allow_insecure_http_loopback: None,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("othergist9999")),
                access_token: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err_gid.code, SyncIpcErrorCode::MissingCredentials);

        // F-4 #2: endpoint_url: None + changed allow_insecure_http_loopback + blank PAT -> MissingCredentials!
        let err_lo = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: Some(saved.id.clone()),
                kind: Some(ReplicaKind::Gist),
                endpoint_url: None,
                path_prefix: None,
                auth_mode: None,
                allow_insecure_http_loopback: Some(false),
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err_lo.code, SyncIpcErrorCode::MissingCredentials);

        // F-4 #3: changed origin + blank PAT -> MissingCredentials!
        let err_orig = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: Some(saved.id.clone()),
                kind: Some(ReplicaKind::Gist),
                endpoint_url: Some(String::from("https://api.github.com")),
                path_prefix: None,
                auth_mode: None,
                allow_insecure_http_loopback: Some(true),
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err_orig.code, SyncIpcErrorCode::MissingCredentials);
        assert_eq!(hit_count.load(Ordering::Acquire), 0);

        // Same scope with uppercase gist_id & endpoint_url: None reuses saved PAT safely (1 GET).
        let ok_same = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: Some(saved.id.clone()),
                kind: Some(ReplicaKind::Gist),
                endpoint_url: None,
                path_prefix: None,
                auth_mode: None,
                allow_insecure_http_loopback: None,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("ABCD1234")),
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert!(ok_same.reachable);
        assert_eq!(hit_count.load(Ordering::Acquire), 1);

        // Upsert cross-scope edits without new PAT all rejected, preserving replica_states.
        for (ep, gid, lo, expected_code) in [
            (
                base_url.as_str(),
                "othergist9999",
                true,
                SyncIpcErrorCode::MissingCredentials,
            ),
            (
                "https://api.github.com",
                "abcd1234",
                true,
                SyncIpcErrorCode::MissingCredentials,
            ),
            (base_url.as_str(), "abcd1234", false, SyncIpcErrorCode::Tls),
        ] {
            let err_u = sync_replica_upsert_impl(
                &state,
                SyncReplicaUpsertRequestDto {
                    id: Some(saved.id.clone()),
                    display_name: String::from("GistF4"),
                    kind: ReplicaKind::Gist,
                    enabled: true,
                    endpoint_url: ep.to_string(),
                    path_prefix: String::new(),
                    auth_mode: ReplicaAuthMode::None,
                    allow_insecure_http_loopback: lo,
                    username: None,
                    password: None,
                    region: None,
                    bucket: None,
                    path_style: None,
                    access_key_id: None,
                    secret_access_key: None,
                    session_token: None,
                    clear_session_token: false,
                    gist_id: Some(gid.to_string()),
                    access_token: None,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(err_u.code, expected_code);
        }
        // Also verify toggling allow_insecure_http_loopback on an HTTPS Gist replica triggers MissingCredentials.
        let https_saved = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("GistHttps"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: String::from("https://api.github.com"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("httpsgist01")),
                access_token: Some(String::from("ghp_HTTPS_ORIG_TOKEN")),
            },
        )
        .await
        .unwrap();
        let err_https_lo = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(https_saved.id.clone()),
                display_name: String::from("GistHttps"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: String::from("https://api.github.com"),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("httpsgist01")),
                access_token: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err_https_lo.code, SyncIpcErrorCode::MissingCredentials);
        let err_https_test_lo = sync_replica_test_connection_impl(
            &state,
            SyncReplicaTestRequestDto {
                replica_id: Some(https_saved.id.clone()),
                kind: Some(ReplicaKind::Gist),
                endpoint_url: None,
                path_prefix: None,
                auth_mode: None,
                allow_insecure_http_loopback: Some(true),
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err_https_test_lo.code, SyncIpcErrorCode::MissingCredentials);
        assert_eq!(
            LocalSyncIndex::load_strict(&sync_index_path(&dir))
                .unwrap()
                .unwrap()
                .replica_states
                .get(&saved.id)
                .unwrap()
                .self_manifest_seq,
            7
        );

        // Rename on same scope keeps PAT and replica_states.
        let renamed = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(saved.id.clone()),
                display_name: String::from("GistRenamed"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: base_url.clone(),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("ABCD1234")),
                access_token: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(renamed.display_name, "GistRenamed");
        assert!(renamed.has_credentials);
        assert_eq!(
            LocalSyncIndex::load_strict(&sync_index_path(&dir))
                .unwrap()
                .unwrap()
                .replica_states
                .get(&saved.id)
                .unwrap()
                .self_manifest_seq,
            7
        );

        // Changing gist_id WITH new PAT succeeds and clears replica_states (T2-M2).
        let changed = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: Some(saved.id.clone()),
                display_name: String::from("GistRotated"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: base_url,
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("newgist5678")),
                access_token: Some(String::from("ghp_NEW_ROTATED_TOKEN")),
            },
        )
        .await
        .unwrap();
        assert_eq!(changed.gist_id.as_deref(), Some("newgist5678"));
        assert_ne!(changed.fingerprint, saved.fingerprint);
        assert!(
            !LocalSyncIndex::load_strict(&sync_index_path(&dir))
                .unwrap()
                .unwrap()
                .replica_states
                .contains_key(&saved.id)
        );

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2c_multi_backend_overlap_304_guard_and_dirty_queue_on_gist_403() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let return_403_rl = Arc::new(AtomicBool::new(true));
        let return_403_srv = Arc::clone(&return_403_rl);
        let return_304 = Arc::new(AtomicBool::new(false));
        let return_304_srv = Arc::clone(&return_304);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 8192];
                let _ = sock.read(&mut buf).await;
                let resp = if return_403_srv.load(Ordering::Acquire) {
                    String::from(
                        "HTTP/1.1 403 Forbidden\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1\r\nContent-Length: 0\r\n\r\n",
                    )
                } else if return_304_srv.load(Ordering::Acquire) {
                    String::from("HTTP/1.1 304 Not Modified\r\nETag: \"g-etag-1\"\r\nContent-Length: 0\r\n\r\n")
                } else {
                    let body = r#"{"public":false,"files":{}}"#;
                    format!(
                        "HTTP/1.1 200 OK\r\nETag: \"g-etag-1\"\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    )
                };
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let dir_a = temp_dir("p2c-matrix-a");
        let dir_b = temp_dir("p2c-matrix-b");
        let state_a = AppState::init(&dir_a).unwrap();
        let (_dev_a, dev_b) = seed_pair_spaces(&dir_a, &dir_b, false);

        // Add WebDAV + Gist replicas on A.
        let wd_rep = sync_replica_upsert_impl(
            &state_a,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("WD"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://dav.example.com"),
                path_prefix: String::from("tk"),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        let gist_rep = sync_replica_upsert_impl(
            &state_a,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("Gist"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: format!("http://127.0.0.1:{}", addr.port()),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("deadbeef1234")),
                access_token: Some(String::from("ghp_MATRIX_TOKEN")),
            },
        )
        .await
        .unwrap();

        // Trigger a dirty setting push on A and seed remote dev_b fingerprint sharing only Gist.
        settings::patch(
            &dir_a.join(SETTINGS_FILE_NAME),
            &settings::SettingsPatch {
                transfer_history_retention_days: Some(45),
                ..Default::default()
            },
            1_000,
        )
        .unwrap();
        {
            let idx_path = sync_index_path(&dir_a);
            let mut idx = LocalSyncIndex::load_strict(&idx_path).unwrap().unwrap();
            let mut dev_b_fps = DeviceReplicaFingerprints::default();
            dev_b_fps.delayed.insert(gist_rep.fingerprint.clone());
            idx.remote_device_fingerprints.insert(dev_b, dev_b_fps);
            idx.remote_device_fingerprints_updated_at
                .insert(dev_b, 5_000);
            idx.dirty_queue.insert(String::from("setting:transfer_history_retention_days"));
            idx.save_atomic(&idx_path).unwrap();
        }

        // Case 1: WebDAV succeeds, Gist returns 403 rate_limited -> record NOT committed / dirty_queue preserved!
        let wd_mock = Arc::new(MockSyncAdapter::new(&wd_rep.id));
        let run1 = sync_run_now_with_factory(&state_a, None, |_| {
            let m = Arc::clone(&wd_mock);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert_eq!(run1.status, SyncSchedulerStatusDto::PartialSuccess);
        assert_eq!(run1.pushed_count, 0);
        assert_eq!(run1.overlap_status, ReplicaOverlapStatus::GistDelayedOnly);
        let list1 = sync_replicas_list_impl(&state_a).await.unwrap();
        assert_eq!(list1.overlap_status, run1.overlap_status);
        let idx_after_1 = LocalSyncIndex::load_strict(&sync_index_path(&dir_a))
            .unwrap()
            .unwrap();
        assert!(
            idx_after_1
                .dirty_queue
                .contains("setting:transfer_history_retention_days"),
            "dirty_queue must stay populated when Gist fails with 403 rate_limited"
        );
        assert!(
            !idx_after_1
                .records
                .contains_key("setting:transfer_history_retention_days")
        );
        let gist_res = run1
            .replica_results
            .iter()
            .find(|r| r.replica_id == gist_rep.id)
            .unwrap();
        assert_eq!(gist_res.error_code.as_deref(), Some("rate_limited"));

        // Case 2: Gist returns 304 Not Modified (empty remote_device_fingerprints) -> MUST NOT wipe dev_b fingerprints!
        return_403_rl.store(false, Ordering::Release);
        return_304.store(true, Ordering::Release);
        {
            let idx_path = sync_index_path(&dir_a);
            let mut idx = LocalSyncIndex::load_strict(&idx_path).unwrap().unwrap();
            let gs = idx.replica_states.entry(gist_rep.id.clone()).or_default();
            gs.space_etag = Some(String::from("\"g-etag-1\""));
            idx.save_atomic(&idx_path).unwrap();
        }
        // Only run Gist alone so no pending_pushes triggers conditional GET 304.
        let run_304 = sync_run_now_with_factory(&state_a, Some(gist_rep.id.clone()), |_| async {
            Err(SyncAdapterError::Unsupported)
        })
        .await
        .unwrap();
        assert_eq!(run_304.overlap_status, ReplicaOverlapStatus::GistDelayedOnly);
        let idx_after_304 = LocalSyncIndex::load_strict(&sync_index_path(&dir_a))
            .unwrap()
            .unwrap();
        assert!(
            idx_after_304.remote_device_fingerprints.contains_key(&dev_b),
            "304 empty fingerprints must not overwrite existing remote_device_fingerprints"
        );
        assert_eq!(
            idx_after_304
                .remote_device_fingerprints_updated_at
                .get(&dev_b)
                .copied(),
            Some(5_000)
        );

        // Case 3: NoCommonAutoReplica matches sync_replicas_list 100%.
        {
            let idx_path = sync_index_path(&dir_a);
            let mut idx = LocalSyncIndex::load_strict(&idx_path).unwrap().unwrap();
            let mut only_other = DeviceReplicaFingerprints::default();
            only_other.auto.insert(String::from("deadbeef00000000"));
            idx.remote_device_fingerprints.insert(dev_b, only_other);
            idx.save_atomic(&idx_path).unwrap();
        }
        let run_no_common =
            sync_run_now_with_factory(&state_a, Some(wd_rep.id.clone()), |_| {
                let m = Arc::clone(&wd_mock);
                async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
            })
            .await
            .unwrap();
        let list_no_common = sync_replicas_list_impl(&state_a).await.unwrap();
        assert_eq!(
            run_no_common.overlap_status,
            ReplicaOverlapStatus::NoCommonAutoReplica
        );
        assert_eq!(list_no_common.overlap_status, run_no_common.overlap_status);

        // Case 4: Ok matches sync_replicas_list 100%.
        {
            let idx_path = sync_index_path(&dir_a);
            let mut idx = LocalSyncIndex::load_strict(&idx_path).unwrap().unwrap();
            let mut shared_auto = DeviceReplicaFingerprints::default();
            shared_auto.auto.insert(wd_rep.fingerprint.clone());
            idx.remote_device_fingerprints.insert(dev_b, shared_auto);
            idx.save_atomic(&idx_path).unwrap();
        }
        let run_ok = sync_run_now_with_factory(&state_a, Some(wd_rep.id.clone()), |_| {
            let m = Arc::clone(&wd_mock);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        let list_ok = sync_replicas_list_impl(&state_a).await.unwrap();
        assert_eq!(run_ok.overlap_status, ReplicaOverlapStatus::Ok);
        assert_eq!(list_ok.overlap_status, run_ok.overlap_status);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn phase2c_gist_full_live_fallback_uploads_encrypted_bundle() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured_patch = Arc::new(std::sync::Mutex::new(None::<String>));
        let captured_srv = Arc::clone(&captured_patch);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut content_len: usize = 0;
                let mut header_end: Option<usize> = None;
                loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none()
                        && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        header_end = Some(pos + 4);
                        let hdr = String::from_utf8_lossy(&buf[..pos]);
                        for line in hdr.lines() {
                            if let Some((k, v)) = line.split_once(':')
                                && k.trim().eq_ignore_ascii_case("content-length")
                            {
                                content_len = v.trim().parse::<usize>().unwrap_or(0);
                            }
                        }
                    }
                    if let Some(he) = header_end
                        && buf.len() >= he + content_len
                    {
                        break;
                    }
                }
                let req = String::from_utf8_lossy(&buf).to_string();
                if req.starts_with("PATCH ")
                    && let Some(he) = header_end
                {
                    *captured_srv.lock().unwrap() =
                        Some(String::from_utf8_lossy(&buf[he..]).to_string());
                }
                let body = r#"{"public":false,"files":{}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nETag: \"etag-fb\"\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let dir_a = temp_dir("p2c-gist-fb-a");
        let dir_b = temp_dir("p2c-gist-fb-b");
        let state_a = AppState::init(&dir_a).unwrap();
        let (dev_a, _dev_b) = seed_pair_spaces(&dir_a, &dir_b, false);
        let canary_label = "TOP_SECRET_GIST_BOOKMARK_CANARY";
        let mut bm = sample_bookmark(canary_label);
        bm.host = String::from("canary.internal.example");
        state_a.bookmarks.upsert(bm).unwrap();

        let _gist_rep = sync_replica_upsert_impl(
            &state_a,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("GistFB"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: format!("http://127.0.0.1:{}", addr.port()),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("faceb00c1234")),
                access_token: Some(String::from("ghp_FALLBACK_PAT")),
            },
        )
        .await
        .unwrap();

        let run = sync_run_now_with_factory(&state_a, None, |_| async {
            Err(SyncAdapterError::Unsupported)
        })
        .await
        .unwrap();
        assert_eq!(run.status, SyncSchedulerStatusDto::Idle);
        assert_eq!(run.pushed_count, 1);

        let patch_body = captured_patch
            .lock()
            .unwrap()
            .clone()
            .expect("expected PATCH body");
        let idx_name = tk_core::sync::gist::gist_device_idx_file_name(dev_a);
        let p0_name = tk_core::sync::gist::gist_device_chunk_file_name(dev_a, 0);
        assert!(patch_body.contains("tk_space.b64"));
        assert!(patch_body.contains(&idx_name));
        assert!(patch_body.contains(&p0_name));
        assert!(!patch_body.contains(canary_label));
        assert!(!patch_body.contains("canary.internal.example"));

        server.abort();
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn phase2c_i1_gist_first_bundle_blocked_while_vault_locked_then_includes_c1_after_unlock() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let patch_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let patch_count_srv = Arc::clone(&patch_count);
        let captured_patch = Arc::new(std::sync::Mutex::new(None::<String>));
        let captured_srv = Arc::clone(&captured_patch);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut content_len: usize = 0;
                let mut header_end: Option<usize> = None;
                loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none()
                        && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        header_end = Some(pos + 4);
                        let hdr = String::from_utf8_lossy(&buf[..pos]);
                        for line in hdr.lines() {
                            if let Some((k, v)) = line.split_once(':')
                                && k.trim().eq_ignore_ascii_case("content-length")
                            {
                                content_len = v.trim().parse::<usize>().unwrap_or(0);
                            }
                        }
                    }
                    if let Some(he) = header_end
                        && buf.len() >= he + content_len
                    {
                        break;
                    }
                }
                let req = String::from_utf8_lossy(&buf).to_string();
                if req.starts_with("PATCH ")
                    && let Some(he) = header_end
                {
                    patch_count_srv.fetch_add(1, Ordering::AcqRel);
                    *captured_srv.lock().unwrap() =
                        Some(String::from_utf8_lossy(&buf[he..]).to_string());
                }
                let body = r#"{"public":false,"files":{}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nETag: \"etag-i1\"\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let dir = temp_dir("p2c-i1-vault-lock");
        let state = AppState::init(&dir).unwrap();
        let store = unlock_vault(&state, "vault-master-p2c-i1");
        let (idx_seed, root_key, kp) = seed_test_space(&dir);
        let cred_secret = "SUPER_SECRET_CRED_C1_CANARY_987";
        let cred_id = Uuid::new_v4();
        let cred_key = format!("credential:{cred_id}");
        store
            .add(Credential {
                id: cred_id,
                name: String::from("c1-history"),
                kind: CredentialKind::Password {
                    secret: Zeroizing::new(cred_secret.as_bytes().to_vec()),
                },
                totp: None,
            })
            .unwrap();
        store.save().unwrap();

        // 1) WebDAV commits C1 first while vault is unlocked.
        let wd_rep = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("WD"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://dav.example.com"),
                path_prefix: String::from("tk"),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();
        let wd_mock = Arc::new(MockSyncAdapter::new(&wd_rep.id));
        let wd_run = sync_run_now_with_factory(&state, Some(wd_rep.id.clone()), |_| {
            let m = Arc::clone(&wd_mock);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert_eq!(wd_run.status, SyncSchedulerStatusDto::Idle);
        let idx_after_wd = LocalSyncIndex::load_strict(&sync_index_path(&dir))
            .unwrap()
            .unwrap();
        assert!(
            idx_after_wd
                .records
                .get(&cred_key)
                .is_some_and(|m| m.kind == RecordKind::Credential && !m.deleted),
            "C1 must be indexed and live after WebDAV sync"
        );

        // 2) Add Gist replica AFTER C1 is already indexed, then LOCK the vault.
        let gist_rep = sync_replica_upsert_impl(
            &state,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("GistI1"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: format!("http://127.0.0.1:{}", addr.port()),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("deadbeef5678")),
                access_token: Some(String::from("ghp_I1_VAULT_TEST")),
            },
        )
        .await
        .unwrap();
        {
            let mut slot = state.vault.lock().expect("vault slot poisoned");
            *slot = VaultSlot::Locked;
        }
        state.bump_vault_session_gen();

        // 3) First Gist sync while vault is locked MUST fail-closed with 0 PATCH and VaultLocked!
        let run_locked = sync_run_now_with_factory(&state, Some(gist_rep.id.clone()), |_| async {
            Err(SyncAdapterError::Unsupported)
        })
        .await
        .unwrap();
        assert_eq!(patch_count.load(Ordering::Acquire), 0);
        assert_eq!(run_locked.status, SyncSchedulerStatusDto::VaultLocked);
        assert!(run_locked.vault_locked_skipped_credentials);
        assert_eq!(run_locked.replica_results.len(), 1);
        assert_eq!(
            run_locked.replica_results[0].status,
            SyncRunOutcomeStatus::VaultLocked
        );
        assert_eq!(
            run_locked.replica_results[0].error_code.as_deref(),
            Some("vault_locked")
        );
        let idx_locked = LocalSyncIndex::load_strict(&sync_index_path(&dir))
            .unwrap()
            .unwrap();
        assert_eq!(
            idx_locked
                .replica_states
                .get(&gist_rep.id)
                .map(|s| s.self_manifest_seq)
                .unwrap_or(0),
            0
        );

        // 4) Unlock vault and re-run Gist sync -> C1 MUST now be uploaded inside the Gist bundle!
        {
            let mut slot = state.vault.lock().expect("vault slot poisoned");
            *slot = VaultSlot::Unlocked {
                store: Arc::clone(&store),
                index: store.all(),
            };
        }
        state.bump_vault_session_gen();

        let run_unlocked =
            sync_run_now_with_factory(&state, Some(gist_rep.id.clone()), |_| async {
                Err(SyncAdapterError::Unsupported)
            })
            .await
            .unwrap();
        assert_eq!(run_unlocked.status, SyncSchedulerStatusDto::Idle);
        assert_eq!(patch_count.load(Ordering::Acquire), 1);
        let idx_unlocked = LocalSyncIndex::load_strict(&sync_index_path(&dir))
            .unwrap()
            .unwrap();
        assert_eq!(
            idx_unlocked
                .replica_states
                .get(&gist_rep.id)
                .map(|s| s.self_manifest_seq),
            Some(1)
        );

        let patch_body = captured_patch
            .lock()
            .unwrap()
            .clone()
            .expect("expected PATCH body after unlock");
        assert!(
            !patch_body.contains(cred_secret),
            "credential secret must never appear in plaintext inside PATCH body"
        );
        let patch_json: serde_json::Value = serde_json::from_str(&patch_body).unwrap();
        let idx_name = tk_core::sync::gist::gist_device_idx_file_name(idx_seed.device_id);
        let p0_name = tk_core::sync::gist::gist_device_chunk_file_name(idx_seed.device_id, 0);
        let idx_b64 = patch_json["files"][&idx_name]["content"].as_str().unwrap();
        let p0_b64 = patch_json["files"][&p0_name]["content"].as_str().unwrap();
        let idx_bytes = decode_base64_standard(idx_b64).unwrap();
        let p0_bytes = decode_base64_standard(p0_b64).unwrap();
        let header = tk_core::sync::gist::parse_gist_bundle_header(&idx_bytes).unwrap();
        let decoded = tk_core::sync::gist::open_gist_bundle(
            &header,
            compute_content_hash(&idx_bytes),
            &p0_bytes,
            &kp.public_key(),
            &BTreeSet::new(),
            |ep| (ep == 1).then_some(root_key),
            true,
        )
        .unwrap();
        assert!(
            decoded.sealed_creds.contains_key(&cred_key),
            "historical credential C1 must be present in Gist initial bundle after unlock"
        );
        let opened_payload: CredentialPayload =
            serde_json::from_slice(&decoded.opened_creds[&cred_key].1).unwrap();
        let CredentialPayloadKind::Password { ref secret_b64 } = opened_payload.kind else {
            panic!("expected password credential payload");
        };
        let opened_secret = decode_base64_standard(secret_b64).unwrap();
        assert_eq!(opened_secret.as_slice(), cred_secret.as_bytes());

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase2c_i2_same_timestamp_remote_fingerprints_do_not_oscillate() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir_a = temp_dir("p2c-i2-a");
        let dir_b = temp_dir("p2c-i2-b");
        let state_a = AppState::init(&dir_a).unwrap();
        let (_dev_a, dev_b) = seed_pair_spaces(&dir_a, &dir_b, false);
        let mut idx_a = LocalSyncIndex::load_strict(&sync_index_path(&dir_a))
            .unwrap()
            .unwrap();
        let idx_b = LocalSyncIndex::load_strict(&sync_index_path(&dir_b))
            .unwrap()
            .unwrap();
        let root_key = *unseal_root_key_for_epoch(&idx_a, idx_a.key_epoch).unwrap();
        let kp_b = unseal_device_keypair(&idx_b).unwrap();
        // Merge dev_b into idx_a.manifest.device_registry so both WebDAV & Gist accept dev_b's signed manifests.
        if !idx_a
            .manifest
            .device_registry
            .iter()
            .any(|d| d.device_id == dev_b)
        {
            if let Some(entry_b) = idx_b
                .manifest
                .device_registry
                .iter()
                .find(|d| d.device_id == dev_b)
                .cloned()
            {
                idx_a.manifest.device_registry.push(entry_b);
            }
            idx_a.save_atomic(&sync_index_path(&dir_a)).unwrap();
        }

        let wd_rep = sync_replica_upsert_impl(
            &state_a,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("WD"),
                kind: ReplicaKind::WebDav,
                enabled: true,
                endpoint_url: String::from("https://dav.example.com"),
                path_prefix: String::from("tk"),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: false,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: None,
                access_token: None,
            },
        )
        .await
        .unwrap();

        // Start loopback Gist server with mutable JSON snapshot.
        let gist_snapshot_json = Arc::new(std::sync::Mutex::new(String::from(
            r#"{"public":false,"files":{}}"#,
        )));
        let gist_snap_srv = Arc::clone(&gist_snapshot_json);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut content_len: usize = 0;
                let mut header_end: Option<usize> = None;
                loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none()
                        && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        header_end = Some(pos + 4);
                        let hdr = String::from_utf8_lossy(&buf[..pos]);
                        for line in hdr.lines() {
                            if let Some((k, v)) = line.split_once(':')
                                && k.trim().eq_ignore_ascii_case("content-length")
                            {
                                content_len = v.trim().parse::<usize>().unwrap_or(0);
                            }
                        }
                    }
                    if let Some(he) = header_end
                        && buf.len() >= he + content_len
                    {
                        break;
                    }
                }
                let body = gist_snap_srv.lock().unwrap().clone();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let gist_rep = sync_replica_upsert_impl(
            &state_a,
            SyncReplicaUpsertRequestDto {
                id: None,
                display_name: String::from("GistI2"),
                kind: ReplicaKind::Gist,
                enabled: true,
                endpoint_url: format!("http://127.0.0.1:{}", addr.port()),
                path_prefix: String::new(),
                auth_mode: ReplicaAuthMode::None,
                allow_insecure_http_loopback: true,
                username: None,
                password: None,
                region: None,
                bucket: None,
                path_style: None,
                access_key_id: None,
                secret_access_key: None,
                session_token: None,
                clear_session_token: false,
                gist_id: Some(String::from("cafe00001234")),
                access_token: Some(String::from("ghp_I2_TIEBREAK_PAT")),
            },
        )
        .await
        .unwrap();

        let space_env = encode_manifest_envelope(&idx_a.manifest, &root_key).unwrap();
        let space_b64 = encode_base64_standard(&space_env);

        // WebDAV reports dev_b sharing wd_rep (auto -> Ok) at ts = 10_000.
        let wd_mock = Arc::new(MockSyncAdapter::new(&wd_rep.id));
        *wd_mock.space_blob.lock().unwrap() = Some(tk_core::sync::scheduler::RemoteBlob {
            bytes: space_env.clone(),
            etag: Some(String::from("\"sp-wd\"")),
        });
        let wd_body_b = engine::DeviceManifestBody {
            updated_at_unix_ms: 10_000,
            device_display_name: String::from("DevB"),
            auto_replica_fingerprints: vec![wd_rep.fingerprint.clone()],
            delayed_replica_fingerprints: Vec::new(),
            records: Vec::new(),
        };
        let wd_man_b = engine::encode_device_manifest(
            &root_key,
            &kp_b,
            idx_a.space_id,
            dev_b,
            idx_a.key_epoch,
            1,
            &wd_body_b,
        )
        .unwrap();
        wd_mock.dev_manifests.lock().unwrap().insert(
            dev_b,
            tk_core::sync::scheduler::RemoteBlob {
                bytes: wd_man_b,
                etag: Some(String::from("\"dm-b-1\"")),
            },
        );

        let build_gist_snap = |ts: i64, seq: u64| {
            let mut fps = DeviceReplicaFingerprints::default();
            fps.delayed.insert(gist_rep.fingerprint.clone());
            let bundle = tk_core::sync::gist::encode_gist_bundle(
                &root_key,
                &kp_b,
                idx_a.space_id,
                dev_b,
                idx_a.key_epoch,
                seq,
                "DevB",
                &fps,
                ts,
                &BTreeMap::new(),
                &BTreeMap::new(),
            )
            .unwrap();
            let idx_name = tk_core::sync::gist::gist_device_idx_file_name(dev_b);
            let p0_name = tk_core::sync::gist::gist_device_chunk_file_name(dev_b, 0);
            serde_json::json!({
                "public": false,
                "files": {
                    "tk_space.b64": { "truncated": false, "content": space_b64 },
                    idx_name: { "truncated": false, "content": encode_base64_standard(&bundle.idx_bytes) },
                    p0_name: { "truncated": false, "content": encode_base64_standard(&bundle.chunks[0]) },
                }
            })
            .to_string()
        };

        // 1) WebDAV sets dev_b fingerprints at ts = 10_000 -> Ok.
        let r_wd_1 = sync_run_now_with_factory(&state_a, Some(wd_rep.id.clone()), |_| {
            let m = Arc::clone(&wd_mock);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert_eq!(r_wd_1.overlap_status, ReplicaOverlapStatus::Ok);
        let idx1 = LocalSyncIndex::load_strict(&sync_index_path(&dir_a))
            .unwrap()
            .unwrap();
        assert_eq!(
            idx1.remote_device_fingerprints_updated_at
                .get(&dev_b)
                .copied(),
            Some(10_000)
        );
        assert!(
            idx1.remote_device_fingerprints[&dev_b]
                .auto
                .contains(&wd_rep.fingerprint)
        );

        // 2) Gist reports SAME ts = 10_000 with delayed-only fingerprints -> MUST NOT overwrite or oscillate!
        *gist_snapshot_json.lock().unwrap() = build_gist_snap(10_000, 1);
        let r_gist_tie = sync_run_now_with_factory(&state_a, Some(gist_rep.id.clone()), |_| async {
            Err(SyncAdapterError::Unsupported)
        })
        .await
        .unwrap();
        assert_eq!(r_gist_tie.overlap_status, ReplicaOverlapStatus::Ok);
        let idx2 = LocalSyncIndex::load_strict(&sync_index_path(&dir_a))
            .unwrap()
            .unwrap();
        assert!(
            idx2.remote_device_fingerprints[&dev_b]
                .auto
                .contains(&wd_rep.fingerprint),
            "equal updated_at_unix_ms must keep existing fingerprints without oscillating"
        );
        assert!(
            idx2.remote_device_fingerprints[&dev_b].delayed.is_empty(),
            "equal updated_at_unix_ms must not overwrite with delayed-only set"
        );

        // 3) Gist reports strictly NEWER ts = 10_001 -> MUST update to GistDelayedOnly!
        *gist_snapshot_json.lock().unwrap() = build_gist_snap(10_001, 2);
        let r_gist_newer =
            sync_run_now_with_factory(&state_a, Some(gist_rep.id.clone()), |_| async {
                Err(SyncAdapterError::Unsupported)
            })
            .await
            .unwrap();
        assert_eq!(
            r_gist_newer.overlap_status,
            ReplicaOverlapStatus::GistDelayedOnly
        );
        let idx3 = LocalSyncIndex::load_strict(&sync_index_path(&dir_a))
            .unwrap()
            .unwrap();
        assert_eq!(
            idx3.remote_device_fingerprints_updated_at
                .get(&dev_b)
                .copied(),
            Some(10_001)
        );
        assert!(
            idx3.remote_device_fingerprints[&dev_b]
                .delayed
                .contains(&gist_rep.fingerprint)
        );

        // 4) Re-running WebDAV still at ts = 10_000 MUST NOT revert!
        let r_wd_2 = sync_run_now_with_factory(&state_a, Some(wd_rep.id.clone()), |_| {
            let m = Arc::clone(&wd_mock);
            async move { Ok(Box::new(ArcMockAdapter(m)) as Box<dyn SyncReplicaAdapter>) }
        })
        .await
        .unwrap();
        assert_eq!(r_wd_2.overlap_status, ReplicaOverlapStatus::GistDelayedOnly);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }
}
