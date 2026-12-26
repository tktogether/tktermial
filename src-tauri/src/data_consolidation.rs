//! Phase 1a 数据收口 Tauri IPC 命令层（`settings` / `transfer_history` / `command_history` / 安全定位）。
//!
//! 关键约束：
//! - 零新增第三方依赖；全部核心校验、敏感模式脱敏、版本探测、裁剪与原子写复用 `tk_core`。
//! - 全部 19 个本模块命令均为 `async fn`（第 20 个 `bookmarks_store_status` 在 `store_commands.rs`）；
//!   磁盘 I/O 统一放 `tokio::task::spawn_blocking`。
//! - 严格无环锁序：`settings_lock -> transfer_history_lock`；`command_history_lock` 独立；
//!   **严禁**与 `app_lock.runtime` 或 `emit_gate` 交叉持锁。
//! - 双重应用锁门禁：入口第一句 `state.ensure_unlocked()?`，持锁后与 `spawn_blocking` 返回前
//!   再次 `state.ensure_unlocked()?`，命令返回前再复核一次。
//! - 错误载荷为结构化 `{ code, message }`，`code` 为 `snake_case`，`message` 为编译期固定短语，
//!   零路径、零正文、零秘密回显。
//! - 零新增后台事件（无锁屏 `emit` 泄露面）。

use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::State;
use tk_core::command_history::{
    self, AppendOutcome, COMMAND_HISTORY_FILE_NAME, CommandHistoryConfig, CommandHistoryEntry,
    CommandHistoryError, CommandHistoryLoadState, CommandSourceKind,
    MAX_COMMAND_HISTORY_MAX_ENTRIES_LIMIT,
};
use tk_core::fs_guard::{self, FsGuardError};
use tk_core::settings::{
    self, DEFAULT_TRANSFER_HISTORY_RETENTION_COUNT, DEFAULT_TRANSFER_HISTORY_RETENTION_DAYS,
    SETTINGS_FILE_NAME, SettingsError, SettingsFile, SettingsLegacyInput, SettingsLoadState,
    SettingsPatch, ThemeSetting,
};
use tk_core::transfer_history::{
    self, TRANSFER_HISTORY_FILE_NAME, TransferHistoryDirection, TransferHistoryError,
    TransferHistoryFile, TransferHistoryLoadState, TransferHistoryRecord,
    TransferHistoryTombstone,
};
use uuid::Uuid;

use crate::commands::AppState;

const DEFAULT_COMMAND_LIST_LIMIT: u32 = 200;

/// 数据收口 IPC 结构化错误码（前后端统一 `snake_case`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DataStoreErrorCode {
    AppLocked,
    InvalidValue,
    InvalidPayload,
    Corrupt,
    UnsupportedVersion,
    PayloadTooLarge,
    ReparsePoint,
    Io,
}

impl DataStoreErrorCode {
    /// 编译期固定短语，零路径、零正文、零秘密回显。
    pub const fn fixed_message(self) -> &'static str {
        match self {
            Self::AppLocked => "application is locked",
            Self::InvalidValue => "invalid data store value",
            Self::InvalidPayload => "invalid data store payload",
            Self::Corrupt => "data store file is corrupt",
            Self::UnsupportedVersion => "data store schema version unsupported",
            Self::PayloadTooLarge => "data store file exceeds size limit",
            Self::ReparsePoint => "data store reparse point rejected",
            Self::Io => "data store io error",
        }
    }
}

/// 数据收口 IPC 结构化错误载荷（`camelCase`，零路径/正文/秘密回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataStoreError {
    pub code: DataStoreErrorCode,
    pub message: &'static str,
}

impl DataStoreError {
    pub const fn new(code: DataStoreErrorCode) -> Self {
        Self {
            code,
            message: code.fixed_message(),
        }
    }

    pub const fn app_locked() -> Self {
        Self::new(DataStoreErrorCode::AppLocked)
    }

    pub const fn io() -> Self {
        Self::new(DataStoreErrorCode::Io)
    }
}

impl fmt::Display for DataStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

impl From<SettingsError> for DataStoreError {
    fn from(err: SettingsError) -> Self {
        let code = match err {
            SettingsError::InvalidValue => DataStoreErrorCode::InvalidValue,
            SettingsError::Corrupt => DataStoreErrorCode::Corrupt,
            SettingsError::UnsupportedVersion => DataStoreErrorCode::UnsupportedVersion,
            SettingsError::PayloadTooLarge => DataStoreErrorCode::PayloadTooLarge,
            SettingsError::ReparsePoint => DataStoreErrorCode::ReparsePoint,
            SettingsError::Io => DataStoreErrorCode::Io,
        };
        Self::new(code)
    }
}

impl From<TransferHistoryError> for DataStoreError {
    fn from(err: TransferHistoryError) -> Self {
        let code = match err {
            TransferHistoryError::InvalidPayload => DataStoreErrorCode::InvalidPayload,
            TransferHistoryError::Corrupt => DataStoreErrorCode::Corrupt,
            TransferHistoryError::UnsupportedVersion => DataStoreErrorCode::UnsupportedVersion,
            TransferHistoryError::PayloadTooLarge => DataStoreErrorCode::PayloadTooLarge,
            TransferHistoryError::ReparsePoint => DataStoreErrorCode::ReparsePoint,
            TransferHistoryError::Io => DataStoreErrorCode::Io,
        };
        Self::new(code)
    }
}

impl From<CommandHistoryError> for DataStoreError {
    fn from(err: CommandHistoryError) -> Self {
        let code = match err {
            CommandHistoryError::InvalidValue => DataStoreErrorCode::InvalidValue,
            CommandHistoryError::Corrupt => DataStoreErrorCode::Corrupt,
            CommandHistoryError::UnsupportedVersion => DataStoreErrorCode::UnsupportedVersion,
            CommandHistoryError::PayloadTooLarge => DataStoreErrorCode::PayloadTooLarge,
            CommandHistoryError::ReparsePoint => DataStoreErrorCode::ReparsePoint,
            CommandHistoryError::Io => DataStoreErrorCode::Io,
        };
        Self::new(code)
    }
}

// —— Settings DTOs ——

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsFileDto {
    pub schema_version: u32,
    pub legacy_migrated: bool,
    pub legacy_migrated_at_unix_ms: Option<u64>,
    pub theme: ThemeSetting,
    pub cursor_highlight: bool,
    pub terminal_cursor_blink: bool,
    pub transfer_verify_sha256: bool,
    pub transfer_history_retention_days: u32,
    pub transfer_history_retention_count: u32,
    pub field_updated_at_unix_ms: BTreeMap<String, u64>,
}

impl From<SettingsFile> for SettingsFileDto {
    fn from(file: SettingsFile) -> Self {
        Self {
            schema_version: file.schema_version,
            legacy_migrated: file.legacy_migrated,
            legacy_migrated_at_unix_ms: file.legacy_migrated_at_unix_ms,
            theme: file.values.theme,
            cursor_highlight: file.values.cursor_highlight,
            terminal_cursor_blink: file.values.terminal_cursor_blink,
            transfer_verify_sha256: file.values.transfer_verify_sha256,
            transfer_history_retention_days: file.values.transfer_history_retention_days,
            transfer_history_retention_count: file.values.transfer_history_retention_count,
            field_updated_at_unix_ms: file.field_updated_at_unix_ms,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsLoadResultDto {
    pub state: SettingsLoadState,
    pub file: SettingsFileDto,
    pub unsupported_version: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsPatchDto {
    pub theme: Option<ThemeSetting>,
    pub cursor_highlight: Option<bool>,
    pub terminal_cursor_blink: Option<bool>,
    pub transfer_verify_sha256: Option<bool>,
    pub transfer_history_retention_days: Option<u32>,
    pub transfer_history_retention_count: Option<u32>,
}

impl SettingsPatchDto {
    fn touches_retention(&self) -> bool {
        self.transfer_history_retention_days.is_some()
            || self.transfer_history_retention_count.is_some()
    }
}

impl From<SettingsPatchDto> for SettingsPatch {
    fn from(p: SettingsPatchDto) -> Self {
        Self {
            theme: p.theme,
            cursor_highlight: p.cursor_highlight,
            terminal_cursor_blink: p.terminal_cursor_blink,
            transfer_verify_sha256: p.transfer_verify_sha256,
            transfer_history_retention_days: p.transfer_history_retention_days,
            transfer_history_retention_count: p.transfer_history_retention_count,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsLegacyInputDto {
    pub theme: Option<serde_json::Value>,
    pub cursor_highlight: Option<serde_json::Value>,
    pub terminal_cursor_blink: Option<serde_json::Value>,
    pub transfer_verify_sha256: Option<serde_json::Value>,
    pub transfer_history_retention_days: Option<serde_json::Value>,
    pub transfer_history_retention_count: Option<serde_json::Value>,
}

impl From<SettingsLegacyInputDto> for SettingsLegacyInput {
    fn from(v: SettingsLegacyInputDto) -> Self {
        Self {
            theme: v.theme,
            cursor_highlight: v.cursor_highlight,
            terminal_cursor_blink: v.terminal_cursor_blink,
            transfer_verify_sha256: v.transfer_verify_sha256,
            transfer_history_retention_days: v.transfer_history_retention_days,
            transfer_history_retention_count: v.transfer_history_retention_count,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsMigrationReportDto {
    pub migrated: bool,
    pub applied_fields: usize,
    pub skipped_invalid_fields: usize,
    pub file: SettingsFileDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsResetResultDto {
    pub backup_file: Option<String>,
    pub file: SettingsFileDto,
}

// —— Transfer History DTOs ——

/// 单条传输历史记录 DTO（手写 `fmt::Debug` 脱敏 `localPath` / `remotePath`）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferHistoryRecordDto {
    pub history_key: String,
    pub id: u64,
    pub session_id: u64,
    pub host_id: Option<String>,
    pub direction: TransferHistoryDirection,
    pub local_path: String,
    pub remote_path: String,
    pub size: u64,
    pub result: String,
    pub finished_at_unix_ms: u64,
}

impl fmt::Debug for TransferHistoryRecordDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TransferHistoryRecordDto")
            .field("history_key", &self.history_key)
            .field("id", &self.id)
            .field("session_id", &self.session_id)
            .field("host_id", &self.host_id)
            .field("direction", &self.direction)
            .field(
                "local_path",
                &format_args!("<redacted len={}>", self.local_path.len()),
            )
            .field(
                "remote_path",
                &format_args!("<redacted len={}>", self.remote_path.len()),
            )
            .field("size", &self.size)
            .field("result", &self.result)
            .field("finished_at_unix_ms", &self.finished_at_unix_ms)
            .finish()
    }
}

impl From<TransferHistoryRecord> for TransferHistoryRecordDto {
    fn from(r: TransferHistoryRecord) -> Self {
        Self {
            history_key: r.history_key,
            id: r.id,
            session_id: r.session_id,
            host_id: r.host_id,
            direction: r.direction,
            local_path: r.local_path,
            remote_path: r.remote_path,
            size: r.size,
            result: r.result,
            finished_at_unix_ms: r.finished_at_unix_ms,
        }
    }
}

impl From<TransferHistoryRecordDto> for TransferHistoryRecord {
    fn from(r: TransferHistoryRecordDto) -> Self {
        Self {
            history_key: r.history_key,
            id: r.id,
            session_id: r.session_id,
            host_id: r.host_id,
            direction: r.direction,
            local_path: r.local_path,
            remote_path: r.remote_path,
            size: r.size,
            result: r.result,
            finished_at_unix_ms: r.finished_at_unix_ms,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferHistoryTombstoneDto {
    pub history_key: String,
    pub id: u64,
    pub finished_at_unix_ms: u64,
}

impl From<TransferHistoryTombstone> for TransferHistoryTombstoneDto {
    fn from(t: TransferHistoryTombstone) -> Self {
        Self {
            history_key: t.history_key,
            id: t.id,
            finished_at_unix_ms: t.finished_at_unix_ms,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferHistoryFileDto {
    pub schema_version: u32,
    pub legacy_migrated: bool,
    pub legacy_migrated_at_unix_ms: Option<u64>,
    pub cleared_at_unix_ms: Option<u64>,
    pub records: Vec<TransferHistoryRecordDto>,
    pub tombstones: Vec<TransferHistoryTombstoneDto>,
}

impl From<TransferHistoryFile> for TransferHistoryFileDto {
    fn from(f: TransferHistoryFile) -> Self {
        Self {
            schema_version: f.schema_version,
            legacy_migrated: f.legacy_migrated,
            legacy_migrated_at_unix_ms: f.legacy_migrated_at_unix_ms,
            cleared_at_unix_ms: f.cleared_at_unix_ms,
            records: f.records.into_iter().map(Into::into).collect(),
            tombstones: f.tombstones.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferHistoryLoadResultDto {
    pub state: TransferHistoryLoadState,
    pub file: TransferHistoryFileDto,
    pub unsupported_version: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacyTransferHistoryRecordInput {
    history_key: String,
    id: u64,
    session_id: u64,
    #[serde(default)]
    host_id: Option<String>,
    direction: TransferHistoryDirection,
    local_path: String,
    remote_path: String,
    size: u64,
    result: String,
    finished_at_unix_ms: u64,
}

impl From<LegacyTransferHistoryRecordInput> for TransferHistoryRecord {
    fn from(r: LegacyTransferHistoryRecordInput) -> Self {
        Self {
            history_key: r.history_key,
            id: r.id,
            session_id: r.session_id,
            host_id: r.host_id,
            direction: r.direction,
            local_path: r.local_path,
            remote_path: r.remote_path,
            size: r.size,
            result: r.result,
            finished_at_unix_ms: r.finished_at_unix_ms,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacyTransferHistoryTombstoneInput {
    history_key: String,
    id: u64,
    finished_at_unix_ms: u64,
}

impl From<LegacyTransferHistoryTombstoneInput> for TransferHistoryTombstone {
    fn from(t: LegacyTransferHistoryTombstoneInput) -> Self {
        Self {
            history_key: t.history_key,
            id: t.id,
            finished_at_unix_ms: t.finished_at_unix_ms,
        }
    }
}

/// 转移历史旧版 `localStorage` 迁移入参。
///
/// `records` / `tombstones` 元素严格要求 `camelCase`（拒绝 `snake_case` 与未知字段），
/// 坏条目逐条跳过并计入 `skippedCorrupt`，不阻断其余合法条目。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferHistoryLegacyInputDto {
    #[serde(default)]
    pub records: Vec<serde_json::Value>,
    #[serde(default)]
    pub tombstones: Vec<serde_json::Value>,
    pub cleared_at_unix_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferHistoryMigrationReportDto {
    pub migrated: bool,
    pub imported: usize,
    pub deduplicated: usize,
    pub skipped_corrupt: usize,
    pub pruned: usize,
    pub file: TransferHistoryFileDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferHistoryResetResultDto {
    pub backup_file: Option<String>,
    pub file: TransferHistoryFileDto,
}

// —— Command History DTOs ——

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandHistoryConfigDto {
    pub enabled: bool,
    pub sync_enabled: bool,
    pub retention_days: u32,
    pub max_entries: u32,
}

impl From<CommandHistoryConfig> for CommandHistoryConfigDto {
    fn from(c: CommandHistoryConfig) -> Self {
        Self {
            enabled: c.enabled,
            sync_enabled: c.sync_enabled,
            retention_days: c.retention_days,
            max_entries: c.max_entries,
        }
    }
}

impl From<CommandHistoryConfigDto> for CommandHistoryConfig {
    fn from(c: CommandHistoryConfigDto) -> Self {
        Self {
            enabled: c.enabled,
            sync_enabled: c.sync_enabled,
            retention_days: c.retention_days,
            max_entries: c.max_entries,
        }
    }
}

/// 命令历史单条记录 DTO（手写 `fmt::Debug` 脱敏 `command`）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandHistoryEntryDto {
    pub id: Uuid,
    pub bookmark_id: Option<Uuid>,
    pub command: String,
    pub created_at_unix_ms: u64,
    pub source_kind: CommandSourceKind,
}

impl fmt::Debug for CommandHistoryEntryDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CommandHistoryEntryDto")
            .field("id", &self.id)
            .field("bookmark_id", &self.bookmark_id)
            .field(
                "command",
                &format_args!("<redacted len={}>", self.command.len()),
            )
            .field("created_at_unix_ms", &self.created_at_unix_ms)
            .field("source_kind", &self.source_kind)
            .finish()
    }
}

impl From<CommandHistoryEntry> for CommandHistoryEntryDto {
    fn from(e: CommandHistoryEntry) -> Self {
        Self {
            id: e.id,
            bookmark_id: e.bookmark_id,
            command: e.command,
            created_at_unix_ms: e.created_at_unix_ms,
            source_kind: e.source_kind,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandHistoryConfigResultDto {
    pub state: CommandHistoryLoadState,
    pub config: CommandHistoryConfigDto,
    pub cleared_at_unix_ms: Option<u64>,
    pub entry_count: usize,
    pub unsupported_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandHistoryListResultDto {
    pub state: CommandHistoryLoadState,
    pub entries: Vec<CommandHistoryEntryDto>,
    pub total_count: usize,
    pub cleared_at_unix_ms: Option<u64>,
    pub unsupported_version: Option<String>,
}

/// 命令历史追加请求 DTO（手写 `fmt::Debug` 脱敏 `command`）。
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandHistoryAppendInputDto {
    pub bookmark_id: Option<Uuid>,
    pub command: String,
    pub source_kind: CommandSourceKind,
    #[serde(default)]
    pub is_sensitive: bool,
}

impl fmt::Debug for CommandHistoryAppendInputDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CommandHistoryAppendInputDto")
            .field("bookmark_id", &self.bookmark_id)
            .field(
                "command",
                &format_args!("<redacted len={}>", self.command.len()),
            )
            .field("source_kind", &self.source_kind)
            .field("is_sensitive", &self.is_sensitive)
            .finish()
    }
}

/// 命令历史追加结果（显式映射全部 `AppendOutcome` 分支）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", content = "entry", rename_all = "snake_case")]
pub enum CommandHistoryAppendResultDto {
    Recorded(CommandHistoryEntryDto),
    Disabled,
    SkippedSensitive,
    SkippedRedacted,
    SkippedBeforeClear,
    Invalid,
}

impl From<AppendOutcome> for CommandHistoryAppendResultDto {
    fn from(outcome: AppendOutcome) -> Self {
        match outcome {
            AppendOutcome::Recorded(entry) => Self::Recorded(entry.into()),
            AppendOutcome::Disabled => Self::Disabled,
            AppendOutcome::SkippedSensitive => Self::SkippedSensitive,
            AppendOutcome::SkippedRedacted => Self::SkippedRedacted,
            AppendOutcome::SkippedBeforeClear => Self::SkippedBeforeClear,
            AppendOutcome::Invalid => Self::Invalid,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandHistoryResetResultDto {
    pub backup_file: Option<String>,
    pub config: CommandHistoryConfigResultDto,
}

// —— Reveal DTOs ——

/// 资源管理器安全定位目标（固定白名单枚举，绝不接受任意路径）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DataStoreRevealTarget {
    DataDir,
    Bookmarks,
    Settings,
    TransferHistory,
    CommandHistory,
}

impl DataStoreRevealTarget {
    fn file_name(self) -> Option<&'static str> {
        match self {
            Self::DataDir => None,
            Self::Bookmarks => Some("bookmarks.json"),
            Self::Settings => Some(SETTINGS_FILE_NAME),
            Self::TransferHistory => Some(TRANSFER_HISTORY_FILE_NAME),
            Self::CommandHistory => Some(COMMAND_HISTORY_FILE_NAME),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataStoreRevealResultDto {
    pub target: DataStoreRevealTarget,
    pub fell_back_to_data_dir: bool,
}

// —— 内部辅助与串行化双门禁执行器 ——

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
}

fn backup_file_name(path: Option<PathBuf>) -> Option<String> {
    path.and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
}

/// 读取 `settings.json` 中的传输历史保留策略。
///
/// - `Ok` → 使用配置值；
/// - `Missing` → 使用默认值 `(30, 200)`；
/// - 其余异常态（`Corrupt` / `UnsupportedVersion` / `ReparsePoint` / `PayloadTooLarge` / `Io`）
///   → 返回 `None`，暂停自动裁剪，防止异常设置误删用户更长保留期的历史。
fn read_retention_policy(data_dir: &Path) -> Option<(u32, u32)> {
    let loaded = settings::load(&data_dir.join(SETTINGS_FILE_NAME));
    match loaded.state {
        SettingsLoadState::Ok => Some((
            loaded.file.values.transfer_history_retention_days,
            loaded.file.values.transfer_history_retention_count,
        )),
        SettingsLoadState::Missing => Some((
            DEFAULT_TRANSFER_HISTORY_RETENTION_DAYS,
            DEFAULT_TRANSFER_HISTORY_RETENTION_COUNT,
        )),
        SettingsLoadState::Corrupt
        | SettingsLoadState::UnsupportedVersion
        | SettingsLoadState::PayloadTooLarge
        | SettingsLoadState::ReparsePoint
        | SettingsLoadState::Io => {
            log::warn!("transfer_history_retention_prune status=skipped reason=settings_unavailable");
            None
        }
    }
}

fn settings_get_op(data_dir: PathBuf) -> Result<SettingsLoadResultDto, DataStoreError> {
    let loaded = settings::load(&data_dir.join(SETTINGS_FILE_NAME));
    Ok(SettingsLoadResultDto {
        state: loaded.state,
        file: loaded.file.into(),
        unsupported_version: loaded.unsupported_version,
    })
}

fn settings_patch_op(
    data_dir: PathBuf,
    patch: SettingsPatchDto,
    now: u64,
) -> Result<SettingsFileDto, DataStoreError> {
    let touches_retention = patch.touches_retention();
    let updated = settings::patch(&data_dir.join(SETTINGS_FILE_NAME), &patch.into(), now)?;
    if touches_retention {
        let history_path = data_dir.join(TRANSFER_HISTORY_FILE_NAME);
        // 单次调用 prune（Missing 为无操作且不建文件；异常态 fail-safe 记日志不覆盖原文件）。
        if transfer_history::prune(
            &history_path,
            updated.values.transfer_history_retention_days,
            updated.values.transfer_history_retention_count,
            now,
        )
        .is_err()
        {
            log::warn!(
                "transfer_history_retention_prune status=skipped reason=history_unavailable"
            );
        }
    }
    Ok(updated.into())
}

fn settings_reset_corrupt_op(
    data_dir: PathBuf,
    now: u64,
) -> Result<SettingsResetResultDto, DataStoreError> {
    let (file, backup) =
        settings::reset_corrupt_with_backup(&data_dir.join(SETTINGS_FILE_NAME), now)?;
    Ok(SettingsResetResultDto {
        backup_file: backup_file_name(backup),
        file: file.into(),
    })
}

fn settings_migrate_op(
    data_dir: PathBuf,
    legacy: SettingsLegacyInputDto,
    now: u64,
) -> Result<SettingsMigrationReportDto, DataStoreError> {
    let report =
        settings::migrate_from_legacy(&data_dir.join(SETTINGS_FILE_NAME), &legacy.into(), now)?;
    Ok(SettingsMigrationReportDto {
        migrated: report.migrated,
        applied_fields: report.applied_fields,
        skipped_invalid_fields: report.skipped_invalid_fields,
        file: report.file.into(),
    })
}

fn transfer_history_get_op(
    data_dir: PathBuf,
) -> Result<TransferHistoryLoadResultDto, DataStoreError> {
    let loaded = transfer_history::load(&data_dir.join(TRANSFER_HISTORY_FILE_NAME));
    Ok(TransferHistoryLoadResultDto {
        state: loaded.state,
        file: loaded.file.into(),
        unsupported_version: loaded.unsupported_version,
    })
}

fn transfer_history_record_done_op(
    data_dir: PathBuf,
    record: TransferHistoryRecordDto,
    now: u64,
) -> Result<TransferHistoryFileDto, DataStoreError> {
    let (days, count) = read_retention_policy(&data_dir).unwrap_or((u32::MAX, u32::MAX));
    let updated = transfer_history::record_done(
        &data_dir.join(TRANSFER_HISTORY_FILE_NAME),
        record.into(),
        days,
        count,
        now,
    )?;
    Ok(updated.into())
}

fn transfer_history_remove_op(
    data_dir: PathBuf,
    history_key: String,
) -> Result<TransferHistoryFileDto, DataStoreError> {
    let updated =
        transfer_history::remove(&data_dir.join(TRANSFER_HISTORY_FILE_NAME), &history_key)?;
    Ok(updated.into())
}

fn transfer_history_clear_scoped_op(
    data_dir: PathBuf,
    host_id: Option<String>,
    session_id: u64,
) -> Result<TransferHistoryFileDto, DataStoreError> {
    let updated = transfer_history::clear_scoped(
        &data_dir.join(TRANSFER_HISTORY_FILE_NAME),
        host_id.as_deref(),
        session_id,
    )?;
    Ok(updated.into())
}

fn transfer_history_clear_all_op(
    data_dir: PathBuf,
    now: u64,
) -> Result<TransferHistoryFileDto, DataStoreError> {
    let updated = transfer_history::clear_all(&data_dir.join(TRANSFER_HISTORY_FILE_NAME), now)?;
    Ok(updated.into())
}

fn transfer_history_reset_corrupt_op(
    data_dir: PathBuf,
    now: u64,
) -> Result<TransferHistoryResetResultDto, DataStoreError> {
    let (file, backup) = transfer_history::reset_corrupt_with_backup(
        &data_dir.join(TRANSFER_HISTORY_FILE_NAME),
        now,
    )?;
    Ok(TransferHistoryResetResultDto {
        backup_file: backup_file_name(backup),
        file: file.into(),
    })
}

fn convert_legacy_records_to_core_values(raw_records: Vec<serde_json::Value>) -> Vec<serde_json::Value> {
    raw_records
        .into_iter()
        .map(|raw| match serde_json::from_value::<LegacyTransferHistoryRecordInput>(raw) {
            Ok(parsed) => serde_json::to_value(TransferHistoryRecord::from(parsed))
                .unwrap_or(serde_json::Value::Null),
            // 保留占位 Null 交给 core 统一计入 skipped_corrupt（幂等 legacy_migrated=true 时仍为 0）。
            Err(_) => serde_json::Value::Null,
        })
        .collect()
}

fn convert_legacy_tombstones_to_core_values(
    raw_tombstones: Vec<serde_json::Value>,
) -> Vec<serde_json::Value> {
    raw_tombstones
        .into_iter()
        .map(|raw| match serde_json::from_value::<LegacyTransferHistoryTombstoneInput>(raw) {
            Ok(parsed) => serde_json::to_value(TransferHistoryTombstone::from(parsed))
                .unwrap_or(serde_json::Value::Null),
            Err(_) => serde_json::Value::Null,
        })
        .collect()
}

fn transfer_history_migrate_op(
    data_dir: PathBuf,
    input: TransferHistoryLegacyInputDto,
    now: u64,
) -> Result<TransferHistoryMigrationReportDto, DataStoreError> {
    let (days, count) = read_retention_policy(&data_dir).unwrap_or((u32::MAX, u32::MAX));
    let core_records = convert_legacy_records_to_core_values(input.records);
    let core_tombstones = convert_legacy_tombstones_to_core_values(input.tombstones);
    let report = transfer_history::migrate_from_legacy(
        &data_dir.join(TRANSFER_HISTORY_FILE_NAME),
        &core_records,
        &core_tombstones,
        input.cleared_at_unix_ms,
        days,
        count,
        now,
    )?;
    Ok(TransferHistoryMigrationReportDto {
        migrated: report.migrated,
        imported: report.imported,
        deduplicated: report.deduplicated,
        skipped_corrupt: report.skipped_corrupt,
        pruned: report.pruned,
        file: report.file.into(),
    })
}

fn config_result_from_file(
    state: CommandHistoryLoadState,
    file: tk_core::command_history::CommandHistoryFile,
    unsupported_version: Option<String>,
) -> CommandHistoryConfigResultDto {
    let entry_count = file.entries.len();
    CommandHistoryConfigResultDto {
        state,
        config: file.config.into(),
        cleared_at_unix_ms: file.cleared_at_unix_ms,
        entry_count,
        unsupported_version,
    }
}

fn command_history_get_config_op(
    data_dir: PathBuf,
) -> Result<CommandHistoryConfigResultDto, DataStoreError> {
    let loaded = command_history::load(&data_dir.join(COMMAND_HISTORY_FILE_NAME));
    Ok(config_result_from_file(
        loaded.state,
        loaded.file,
        loaded.unsupported_version,
    ))
}

fn command_history_set_config_op(
    data_dir: PathBuf,
    config: CommandHistoryConfigDto,
    now: u64,
) -> Result<CommandHistoryConfigResultDto, DataStoreError> {
    let file =
        command_history::set_config(&data_dir.join(COMMAND_HISTORY_FILE_NAME), config.into(), now)?;
    Ok(config_result_from_file(
        CommandHistoryLoadState::Ok,
        file,
        None,
    ))
}

fn command_history_list_op(
    data_dir: PathBuf,
    bookmark_id: Option<Uuid>,
    limit: Option<u32>,
) -> Result<CommandHistoryListResultDto, DataStoreError> {
    let loaded = command_history::load(&data_dir.join(COMMAND_HISTORY_FILE_NAME));
    let mut matched: Vec<CommandHistoryEntry> = loaded
        .file
        .entries
        .into_iter()
        .filter(|e| bookmark_id.is_none_or(|bid| e.bookmark_id == Some(bid)))
        .collect();
    matched.sort_by_key(|e| std::cmp::Reverse(e.created_at_unix_ms));
    let total_count = matched.len();
    if limit == Some(0) {
        return Ok(CommandHistoryListResultDto {
            state: loaded.state,
            entries: Vec::new(),
            total_count,
            cleared_at_unix_ms: loaded.file.cleared_at_unix_ms,
            unsupported_version: loaded.unsupported_version,
        });
    }
    let bounded_limit = limit
        .unwrap_or(DEFAULT_COMMAND_LIST_LIMIT)
        .clamp(1, MAX_COMMAND_HISTORY_MAX_ENTRIES_LIMIT) as usize;
    matched.truncate(bounded_limit);
    Ok(CommandHistoryListResultDto {
        state: loaded.state,
        entries: matched.into_iter().map(Into::into).collect(),
        total_count,
        cleared_at_unix_ms: loaded.file.cleared_at_unix_ms,
        unsupported_version: loaded.unsupported_version,
    })
}

fn command_history_append_op(
    data_dir: PathBuf,
    input: CommandHistoryAppendInputDto,
    now: u64,
) -> Result<CommandHistoryAppendResultDto, DataStoreError> {
    let outcome = command_history::append(
        &data_dir.join(COMMAND_HISTORY_FILE_NAME),
        input.bookmark_id,
        &input.command,
        input.source_kind,
        input.is_sensitive,
        now,
    )?;
    Ok(outcome.into())
}

fn command_history_remove_op(
    data_dir: PathBuf,
    id: Uuid,
    now: u64,
) -> Result<CommandHistoryConfigResultDto, DataStoreError> {
    let file = command_history::remove(&data_dir.join(COMMAND_HISTORY_FILE_NAME), id, now)?;
    Ok(config_result_from_file(
        CommandHistoryLoadState::Ok,
        file,
        None,
    ))
}

fn command_history_clear_op(
    data_dir: PathBuf,
    bookmark_id: Option<Uuid>,
    now: u64,
) -> Result<CommandHistoryConfigResultDto, DataStoreError> {
    let file =
        command_history::clear(&data_dir.join(COMMAND_HISTORY_FILE_NAME), bookmark_id, now)?;
    Ok(config_result_from_file(
        CommandHistoryLoadState::Ok,
        file,
        None,
    ))
}

fn command_history_reset_corrupt_op(
    data_dir: PathBuf,
    now: u64,
) -> Result<CommandHistoryResetResultDto, DataStoreError> {
    let (file, backup) = command_history::reset_corrupt_with_backup(
        &data_dir.join(COMMAND_HISTORY_FILE_NAME),
        now,
    )?;
    Ok(CommandHistoryResetResultDto {
        backup_file: backup_file_name(backup),
        config: config_result_from_file(CommandHistoryLoadState::Ok, file, None),
    })
}

/// 解析安全定位目标路径并校验重解析点；目标文件缺失时回退到 `data_dir`。
pub(crate) fn resolve_reveal_path(
    data_dir: &Path,
    target: DataStoreRevealTarget,
) -> Result<(PathBuf, bool), DataStoreError> {
    match fs_guard::ensure_no_reparse_ancestors(data_dir) {
        Ok(()) => {}
        Err(FsGuardError::ReparsePoint) => {
            return Err(DataStoreError::new(DataStoreErrorCode::ReparsePoint));
        }
        Err(_) => return Err(DataStoreError::io()),
    }
    let Some(file_name) = target.file_name() else {
        return Ok((data_dir.to_path_buf(), false));
    };
    let file_path = data_dir.join(file_name);
    match fs_guard::ensure_not_reparse_file_meta(&file_path) {
        Ok(Some(_)) => Ok((file_path, false)),
        Ok(None) => Ok((data_dir.to_path_buf(), true)),
        Err(FsGuardError::ReparsePoint) => {
            Err(DataStoreError::new(DataStoreErrorCode::ReparsePoint))
        }
        Err(_) => Err(DataStoreError::io()),
    }
}

fn reveal_target_op(
    data_dir: PathBuf,
    target: DataStoreRevealTarget,
) -> Result<DataStoreRevealResultDto, DataStoreError> {
    let (path, fell_back_to_data_dir) = resolve_reveal_path(&data_dir, target)?;
    let path_str = path.to_string_lossy();
    crate::local_fs::reveal_in_file_manager(&path_str).map_err(|_| DataStoreError::io())?;
    Ok(DataStoreRevealResultDto {
        target,
        fell_back_to_data_dir,
    })
}

// —— 锁序辅助执行器 ——

async fn run_with_settings_lock<T, F>(state: &AppState, op: F) -> Result<T, DataStoreError>
where
    T: Send + 'static,
    F: FnOnce(PathBuf) -> Result<T, DataStoreError> + Send + 'static,
{
    let _guard = state.settings_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let data_dir = state.data_dir.clone();
    let value = tokio::task::spawn_blocking(move || op(data_dir))
        .await
        .map_err(|_| DataStoreError::io())??;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(value)
}

async fn run_with_transfer_lock<T, F>(state: &AppState, op: F) -> Result<T, DataStoreError>
where
    T: Send + 'static,
    F: FnOnce(PathBuf) -> Result<T, DataStoreError> + Send + 'static,
{
    let _guard = state.transfer_history_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let data_dir = state.data_dir.clone();
    let value = tokio::task::spawn_blocking(move || op(data_dir))
        .await
        .map_err(|_| DataStoreError::io())??;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(value)
}

async fn run_with_settings_then_transfer_lock<T, F>(
    state: &AppState,
    op: F,
) -> Result<T, DataStoreError>
where
    T: Send + 'static,
    F: FnOnce(PathBuf) -> Result<T, DataStoreError> + Send + 'static,
{
    let _settings_guard = state.settings_lock.lock().await;
    let _transfer_guard = state.transfer_history_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let data_dir = state.data_dir.clone();
    let value = tokio::task::spawn_blocking(move || op(data_dir))
        .await
        .map_err(|_| DataStoreError::io())??;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(value)
}

async fn run_with_command_lock<T, F>(state: &AppState, op: F) -> Result<T, DataStoreError>
where
    T: Send + 'static,
    F: FnOnce(PathBuf) -> Result<T, DataStoreError> + Send + 'static,
{
    let _guard = state.command_history_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let data_dir = state.data_dir.clone();
    let value = tokio::task::spawn_blocking(move || op(data_dir))
        .await
        .map_err(|_| DataStoreError::io())??;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(value)
}

#[cfg(test)]
async fn run_with_lock_hook<T, F, H, Fut>(
    state: &AppState,
    first_lock: &tokio::sync::Mutex<()>,
    second_lock: Option<&tokio::sync::Mutex<()>>,
    op: F,
    after_io: H,
) -> Result<T, DataStoreError>
where
    T: Send + 'static,
    F: FnOnce(PathBuf) -> Result<T, DataStoreError> + Send + 'static,
    H: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let _guard1 = first_lock.lock().await;
    let _guard2 = match second_lock {
        Some(l) => Some(l.lock().await),
        None => None,
    };
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let data_dir = state.data_dir.clone();
    let value = tokio::task::spawn_blocking(move || op(data_dir))
        .await
        .map_err(|_| DataStoreError::io())??;
    after_io().await;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(value)
}

// —— 19 个 Tauri IPC 命令 ——

/// 读取 `settings.json` 与加载状态（绝不自动创建或覆写文件）。
#[tauri::command]
pub async fn settings_get(
    state: State<'_, AppState>,
) -> Result<SettingsLoadResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let res = run_with_settings_lock(&state, settings_get_op).await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 局部更新白名单设置字段；修改传输历史保留策略时按 `settings_lock -> transfer_history_lock` 联动裁剪。
#[tauri::command]
pub async fn settings_patch(
    patch: SettingsPatchDto,
    state: State<'_, AppState>,
) -> Result<SettingsFileDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res = if patch.touches_retention() {
        run_with_settings_then_transfer_lock(&state, move |dir| settings_patch_op(dir, patch, now))
            .await?
    } else {
        run_with_settings_lock(&state, move |dir| settings_patch_op(dir, patch, now)).await?
    };
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    state.lan_sync.notify_local_change();
    Ok(res)
}

/// 仅在 `Corrupt` 态备份 `.bak-corrupt-*` 并重置 `settings.json` 为默认 v1（强制 `legacy_migrated = true`）。
#[tauri::command]
pub async fn settings_reset_corrupt(
    state: State<'_, AppState>,
) -> Result<SettingsResetResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res = run_with_settings_lock(&state, move |dir| settings_reset_corrupt_op(dir, now)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 幂等执行旧版 `localStorage -> settings.json` 一次性迁移。
#[tauri::command]
pub async fn settings_migrate_from_legacy(
    legacy: SettingsLegacyInputDto,
    state: State<'_, AppState>,
) -> Result<SettingsMigrationReportDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res =
        run_with_settings_lock(&state, move |dir| settings_migrate_op(dir, legacy, now)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 读取 `transfer_history.json` 与加载状态。
#[tauri::command]
pub async fn transfer_history_get(
    state: State<'_, AppState>,
) -> Result<TransferHistoryLoadResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let res = run_with_transfer_lock(&state, transfer_history_get_op).await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 记录一条已完成传输（严格锁序 `settings_lock -> transfer_history_lock` 读取保留策略）。
#[tauri::command]
pub async fn transfer_history_record_done(
    record: TransferHistoryRecordDto,
    state: State<'_, AppState>,
) -> Result<TransferHistoryFileDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res = run_with_settings_then_transfer_lock(&state, move |dir| {
        transfer_history_record_done_op(dir, record, now)
    })
    .await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    state.lan_sync.notify_local_change();
    Ok(res)
}

/// 按 `historyKey` 删除单条传输历史记录并写墓碑。
#[tauri::command]
pub async fn transfer_history_remove(
    history_key: String,
    state: State<'_, AppState>,
) -> Result<TransferHistoryFileDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let res =
        run_with_transfer_lock(&state, move |dir| transfer_history_remove_op(dir, history_key))
            .await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 按作用域清空传输历史记录并逐条写墓碑。
#[tauri::command]
pub async fn transfer_history_clear_scoped(
    host_id: Option<String>,
    session_id: u64,
    state: State<'_, AppState>,
) -> Result<TransferHistoryFileDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let res = run_with_transfer_lock(&state, move |dir| {
        transfer_history_clear_scoped_op(dir, host_id, session_id)
    })
    .await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 全局清空传输历史并推进清空水位。
#[tauri::command]
pub async fn transfer_history_clear_all(
    state: State<'_, AppState>,
) -> Result<TransferHistoryFileDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res =
        run_with_transfer_lock(&state, move |dir| transfer_history_clear_all_op(dir, now)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 仅在 `Corrupt` 态备份 `.bak-corrupt-*` 并重置 `transfer_history.json` 为默认 v1（强制 `legacy_migrated = true`）。
#[tauri::command]
pub async fn transfer_history_reset_corrupt(
    state: State<'_, AppState>,
) -> Result<TransferHistoryResetResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res = run_with_transfer_lock(&state, move |dir| {
        transfer_history_reset_corrupt_op(dir, now)
    })
    .await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 幂等执行旧版 `localStorage -> transfer_history.json` 并集迁移（严格锁序 `settings_lock -> transfer_history_lock`）。
#[tauri::command]
pub async fn transfer_history_migrate_from_legacy(
    input: TransferHistoryLegacyInputDto,
    state: State<'_, AppState>,
) -> Result<TransferHistoryMigrationReportDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res = run_with_settings_then_transfer_lock(&state, move |dir| {
        transfer_history_migrate_op(dir, input, now)
    })
    .await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 读取 `command_history.json` 配置与加载状态。
#[tauri::command]
pub async fn command_history_get_config(
    state: State<'_, AppState>,
) -> Result<CommandHistoryConfigResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let res = run_with_command_lock(&state, command_history_get_config_op).await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 修改命令历史配置并按新保留策略/上限立即裁剪。
#[tauri::command]
pub async fn command_history_set_config(
    config: CommandHistoryConfigDto,
    state: State<'_, AppState>,
) -> Result<CommandHistoryConfigResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res =
        run_with_command_lock(&state, move |dir| command_history_set_config_op(dir, config, now))
            .await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 按可选 `bookmarkId` 与有界 `limit` 查询命令历史条目。
#[tauri::command]
pub async fn command_history_list(
    bookmark_id: Option<Uuid>,
    limit: Option<u32>,
    state: State<'_, AppState>,
) -> Result<CommandHistoryListResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let res = run_with_command_lock(&state, move |dir| {
        command_history_list_op(dir, bookmark_id, limit)
    })
    .await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 受控追加命令历史记录（默认关闭或敏感/脱敏/早于清空线时显式返回对应结果）。
#[tauri::command]
pub async fn command_history_append(
    input: CommandHistoryAppendInputDto,
    state: State<'_, AppState>,
) -> Result<CommandHistoryAppendResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res =
        run_with_command_lock(&state, move |dir| command_history_append_op(dir, input, now))
            .await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    state.lan_sync.notify_local_change();
    Ok(res)
}

/// 删除单条命令历史记录并写墓碑。
#[tauri::command]
pub async fn command_history_remove(
    id: Uuid,
    state: State<'_, AppState>,
) -> Result<CommandHistoryConfigResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res =
        run_with_command_lock(&state, move |dir| command_history_remove_op(dir, id, now)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 按可选 `bookmarkId` 或全局清空命令历史并写墓碑/清空水位。
#[tauri::command]
pub async fn command_history_clear(
    bookmark_id: Option<Uuid>,
    state: State<'_, AppState>,
) -> Result<CommandHistoryConfigResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res = run_with_command_lock(&state, move |dir| {
        command_history_clear_op(dir, bookmark_id, now)
    })
    .await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

/// 仅在 `Corrupt` 态备份 `.bak-corrupt-*` 并重置 `command_history.json` 为默认 v1。
#[tauri::command]
pub async fn command_history_reset_corrupt(
    state: State<'_, AppState>,
) -> Result<CommandHistoryResetResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let now = now_unix_ms();
    let res = run_with_command_lock(&state, move |dir| {
        command_history_reset_corrupt_op(dir, now)
    })
    .await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

async fn reveal_target_with_state(
    state: &AppState,
    target: DataStoreRevealTarget,
) -> Result<DataStoreRevealResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let data_dir = state.data_dir.clone();
    let res = tokio::task::spawn_blocking(move || reveal_target_op(data_dir, target))
        .await
        .map_err(|_| DataStoreError::io())??;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

#[cfg(test)]
async fn reveal_target_with_state_hook<H, Fut>(
    state: &AppState,
    target: DataStoreRevealTarget,
    after_io: H,
) -> Result<DataStoreRevealResultDto, DataStoreError>
where
    H: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let data_dir = state.data_dir.clone();
    let res = tokio::task::spawn_blocking(move || resolve_reveal_path(&data_dir, target))
        .await
        .map_err(|_| DataStoreError::io())??;
    after_io().await;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(DataStoreRevealResultDto {
        target,
        fell_back_to_data_dir: res.1,
    })
}

/// 在资源管理器中安全定位白名单存储文件或数据目录（目标缺失时回退定位 `data_dir`）。
#[tauri::command]
pub async fn data_store_reveal_target(
    target: DataStoreRevealTarget,
    state: State<'_, AppState>,
) -> Result<DataStoreRevealResultDto, DataStoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    let res = reveal_target_with_state(&state, target).await?;
    state
        .ensure_unlocked()
        .map_err(|_| DataStoreError::app_locked())?;
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tk_core::app_lock::{APP_LOCK_PBKDF2_ITERATIONS, APP_LOCK_SCHEMA_VERSION, AppLockFile, AppLockKdf};

    fn sample_lock_file() -> AppLockFile {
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
            updated_at_unix_ms: 1_700_000_000_000,
            failed_attempts: 0,
            cooldown_until_unix_ms: None,
        }
    }

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_data_consolidation_ipc_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn locked_state(dir: &Path) -> AppState {
        let state = AppState::init(dir).expect("init app state");
        state
            .app_lock
            .seed_file_for_test(sample_lock_file(), true, false);
        state
    }

    #[test]
    fn dto_debug_redacts_paths_and_commands() {
        let rec = TransferHistoryRecordDto {
            history_key: String::from("k1"),
            id: 1,
            session_id: 2,
            host_id: Some(String::from("h1")),
            direction: TransferHistoryDirection::Upload,
            local_path: String::from(r"C:\secret\local.pem"),
            remote_path: String::from("/root/.ssh/secret_key"),
            size: 100,
            result: String::from("done"),
            finished_at_unix_ms: 10,
        };
        let rec_dbg = format!("{rec:?}");
        assert!(!rec_dbg.contains("local.pem"));
        assert!(!rec_dbg.contains("secret_key"));
        assert!(rec_dbg.contains("<redacted len="));

        let entry = CommandHistoryEntryDto {
            id: Uuid::new_v4(),
            bookmark_id: None,
            command: String::from("echo ultra-sensitive-cmd"),
            created_at_unix_ms: 10,
            source_kind: CommandSourceKind::Ssh,
        };
        let entry_dbg = format!("{entry:?}");
        assert!(!entry_dbg.contains("ultra-sensitive-cmd"));
        assert!(entry_dbg.contains("<redacted len="));

        let input = CommandHistoryAppendInputDto {
            bookmark_id: None,
            command: String::from("cat /etc/shadow"),
            source_kind: CommandSourceKind::Ssh,
            is_sensitive: false,
        };
        let input_dbg = format!("{input:?}");
        assert!(!input_dbg.contains("/etc/shadow"));
        assert!(input_dbg.contains("<redacted len="));
    }

    #[test]
    fn error_mappings_preserve_payload_too_large_and_reparse_point_and_no_echo() {
        assert_eq!(
            DataStoreError::from(SettingsError::PayloadTooLarge).code,
            DataStoreErrorCode::PayloadTooLarge
        );
        assert_eq!(
            DataStoreError::from(SettingsError::ReparsePoint).code,
            DataStoreErrorCode::ReparsePoint
        );
        assert_eq!(
            DataStoreError::from(TransferHistoryError::PayloadTooLarge).code,
            DataStoreErrorCode::PayloadTooLarge
        );
        assert_eq!(
            DataStoreError::from(TransferHistoryError::ReparsePoint).code,
            DataStoreErrorCode::ReparsePoint
        );
        assert_eq!(
            DataStoreError::from(CommandHistoryError::PayloadTooLarge).code,
            DataStoreErrorCode::PayloadTooLarge
        );
        assert_eq!(
            DataStoreError::from(CommandHistoryError::ReparsePoint).code,
            DataStoreErrorCode::ReparsePoint
        );
        assert_eq!(
            DataStoreError::from(SettingsError::UnsupportedVersion).code,
            DataStoreErrorCode::UnsupportedVersion
        );
        assert_eq!(
            DataStoreError::from(SettingsError::Corrupt).code,
            DataStoreErrorCode::Corrupt
        );

        let mapped_before: CommandHistoryAppendResultDto =
            AppendOutcome::SkippedBeforeClear.into();
        assert_eq!(
            serde_json::to_value(&mapped_before).unwrap(),
            serde_json::json!({ "outcome": "skipped_before_clear" })
        );
        let mapped_redacted: CommandHistoryAppendResultDto = AppendOutcome::SkippedRedacted.into();
        assert_eq!(
            serde_json::to_value(&mapped_redacted).unwrap(),
            serde_json::json!({ "outcome": "skipped_redacted" })
        );
    }

    #[test]
    fn settings_patch_rejects_unknown_whitelist_fields() {
        let err = serde_json::from_value::<SettingsPatchDto>(serde_json::json!({
            "fontSize": 16
        }))
        .expect_err("unknown field must be rejected");
        assert!(err.to_string().contains("unknown field"));
    }

    #[tokio::test]
    async fn runtime_double_lock_intercepts_when_locked_during_async_io() {
        let dir = temp_dir("double-lock");

        // 1. settings_lock
        {
            let state = AppState::init(&dir).expect("init");
            let err = run_with_lock_hook(
                &state,
                &state.settings_lock,
                None,
                settings_get_op,
                || async {
                    state.app_lock.seed_file_for_test(sample_lock_file(), true, false);
                },
            )
            .await
            .expect_err("settings_lock must reject with app_locked");
            assert_eq!(err.code, DataStoreErrorCode::AppLocked);
        }

        // 2. transfer_history_lock
        {
            let state = AppState::init(&dir).expect("init");
            let err = run_with_lock_hook(
                &state,
                &state.transfer_history_lock,
                None,
                transfer_history_get_op,
                || async {
                    state.app_lock.seed_file_for_test(sample_lock_file(), true, false);
                },
            )
            .await
            .expect_err("transfer_history_lock must reject with app_locked");
            assert_eq!(err.code, DataStoreErrorCode::AppLocked);
        }

        // 3. settings_lock -> transfer_history_lock
        {
            let state = AppState::init(&dir).expect("init");
            let err = run_with_lock_hook(
                &state,
                &state.settings_lock,
                Some(&state.transfer_history_lock),
                transfer_history_get_op,
                || async {
                    state.app_lock.seed_file_for_test(sample_lock_file(), true, false);
                },
            )
            .await
            .expect_err("settings->transfer must reject with app_locked");
            assert_eq!(err.code, DataStoreErrorCode::AppLocked);
        }

        // 4. command_history_lock
        {
            let state = AppState::init(&dir).expect("init");
            let err = run_with_lock_hook(
                &state,
                &state.command_history_lock,
                None,
                command_history_get_config_op,
                || async {
                    state.app_lock.seed_file_for_test(sample_lock_file(), true, false);
                },
            )
            .await
            .expect_err("command_history_lock must reject with app_locked");
            assert_eq!(err.code, DataStoreErrorCode::AppLocked);
        }

        // 5. data_store_reveal_target
        {
            let state = AppState::init(&dir).expect("init");
            let err = reveal_target_with_state_hook(
                &state,
                DataStoreRevealTarget::Settings,
                || async {
                    state.app_lock.seed_file_for_test(sample_lock_file(), true, false);
                },
            )
            .await
            .expect_err("reveal must reject with app_locked");
            assert_eq!(err.code, DataStoreErrorCode::AppLocked);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn locked_state_rejects_all_runners_without_touching_disk() {
        let dir = temp_dir("locked-runners");
        let state = locked_state(&dir);

        assert_eq!(
            run_with_settings_lock(&state, settings_get_op)
                .await
                .unwrap_err()
                .code,
            DataStoreErrorCode::AppLocked
        );
        assert_eq!(
            run_with_transfer_lock(&state, transfer_history_get_op)
                .await
                .unwrap_err()
                .code,
            DataStoreErrorCode::AppLocked
        );
        assert_eq!(
            run_with_settings_then_transfer_lock(&state, |d| {
                transfer_history_record_done_op(
                    d,
                    TransferHistoryRecordDto {
                        history_key: String::from("k"),
                        id: 1,
                        session_id: 1,
                        host_id: None,
                        direction: TransferHistoryDirection::Upload,
                        local_path: String::from("a"),
                        remote_path: String::from("b"),
                        size: 1,
                        result: String::from("done"),
                        finished_at_unix_ms: 1,
                    },
                    10,
                )
            })
            .await
            .unwrap_err()
            .code,
            DataStoreErrorCode::AppLocked
        );
        assert_eq!(
            run_with_command_lock(&state, command_history_get_config_op)
                .await
                .unwrap_err()
                .code,
            DataStoreErrorCode::AppLocked
        );
        assert!(!dir.join(SETTINGS_FILE_NAME).exists());
        assert!(!dir.join(TRANSFER_HISTORY_FILE_NAME).exists());
        assert!(!dir.join(COMMAND_HISTORY_FILE_NAME).exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reset_corrupt_creates_backup_and_sets_legacy_migrated_true() {
        let dir = temp_dir("reset-corrupt");
        let now = 1_700_000_000_000;

        let settings_path = dir.join(SETTINGS_FILE_NAME);
        std::fs::write(&settings_path, b"{corrupt").unwrap();
        let s_res = settings_reset_corrupt_op(dir.clone(), now).expect("settings reset");
        assert!(s_res.backup_file.unwrap().starts_with("settings.json.bak-corrupt-"));
        assert!(s_res.file.legacy_migrated);

        let xfer_path = dir.join(TRANSFER_HISTORY_FILE_NAME);
        std::fs::write(&xfer_path, b"{corrupt").unwrap();
        let t_res = transfer_history_reset_corrupt_op(dir.clone(), now).expect("xfer reset");
        assert!(
            t_res
                .backup_file
                .unwrap()
                .starts_with("transfer_history.json.bak-corrupt-")
        );
        assert!(t_res.file.legacy_migrated);

        let cmd_path = dir.join(COMMAND_HISTORY_FILE_NAME);
        std::fs::write(&cmd_path, b"{corrupt").unwrap();
        let c_res = command_history_reset_corrupt_op(dir.clone(), now).expect("cmd reset");
        assert!(
            c_res
                .backup_file
                .unwrap()
                .starts_with("command_history.json.bak-corrupt-")
        );
        assert!(!c_res.config.config.enabled);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn settings_retention_patch_and_transfer_record_done_coordinate_without_deadlock() {
        let dir = temp_dir("retention-coord");
        let state = Arc::new(AppState::init(&dir).expect("init"));
        let now = 200 * tk_core::transfer_history::DAY_MS;

        // 预置 5 条记录
        for i in 0..5u64 {
            transfer_history_record_done_op(
                dir.clone(),
                TransferHistoryRecordDto {
                    history_key: format!("k-{i}"),
                    id: i + 1,
                    session_id: 1,
                    host_id: Some(String::from("h1")),
                    direction: TransferHistoryDirection::Download,
                    local_path: format!(r"C:\tmp\f{i}.bin"),
                    remote_path: format!("/tmp/f{i}.bin"),
                    size: 10,
                    result: String::from("done"),
                    finished_at_unix_ms: now + i,
                },
                now + i,
            )
            .expect("record ok");
        }

        // 并发调 retention 缩小 + 追加新记录，不得死锁且最终不超过新 retentionCount=2。
        let s1 = Arc::clone(&state);
        let s2 = Arc::clone(&state);
        let h1 = tokio::spawn(async move {
            run_with_settings_then_transfer_lock(&s1, move |d| {
                settings_patch_op(
                    d,
                    SettingsPatchDto {
                        transfer_history_retention_count: Some(2),
                        ..Default::default()
                    },
                    now + 100,
                )
            })
            .await
        });
        let h2 = tokio::spawn(async move {
            run_with_settings_then_transfer_lock(&s2, move |d| {
                transfer_history_record_done_op(
                    d,
                    TransferHistoryRecordDto {
                        history_key: String::from("k-new"),
                        id: 99,
                        session_id: 1,
                        host_id: Some(String::from("h1")),
                        direction: TransferHistoryDirection::Upload,
                        local_path: String::from(r"C:\tmp\new.bin"),
                        remote_path: String::from("/tmp/new.bin"),
                        size: 20,
                        result: String::from("done"),
                        finished_at_unix_ms: now + 101,
                    },
                    now + 101,
                )
            })
            .await
        });

        let (r1, r2) = tokio::join!(h1, h2);
        r1.unwrap().expect("patch ok");
        r2.unwrap().expect("record ok");

        let final_hist = transfer_history_get_op(dir.clone()).unwrap();
        assert!(final_hist.file.records.len() <= 2);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reveal_target_rejects_unknown_enum_falls_back_when_missing_and_rejects_reparse() {
        assert!(
            serde_json::from_value::<DataStoreRevealTarget>(serde_json::json!(r"C:\Windows"))
                .is_err()
        );
        assert!(
            serde_json::from_value::<DataStoreRevealTarget>(serde_json::json!("arbitrary")).is_err()
        );

        let dir = temp_dir("reveal-fallback");
        let (path, fell_back) =
            resolve_reveal_path(&dir, DataStoreRevealTarget::Settings).expect("missing fallback");
        assert!(fell_back);
        assert_eq!(path, dir);

        let settings_path = dir.join(SETTINGS_FILE_NAME);
        std::fs::write(&settings_path, b"{}").unwrap();
        let (path_exists, fell_back_exists) =
            resolve_reveal_path(&dir, DataStoreRevealTarget::Settings).expect("existing file");
        assert!(!fell_back_exists);
        assert_eq!(path_exists, settings_path);

        #[cfg(windows)]
        {
            use std::process::Command;
            let real_dir = dir.join("real");
            std::fs::create_dir_all(&real_dir).unwrap();
            let link = dir.join("junc");
            let status = Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &real_dir.to_string_lossy(),
                ])
                .status();
            if matches!(status, Ok(s) if s.success()) {
                let err = resolve_reveal_path(&link, DataStoreRevealTarget::Settings)
                    .expect_err("junction must be rejected");
                assert_eq!(err.code, DataStoreErrorCode::ReparsePoint);
                let _ = Command::new("cmd")
                    .args(["/C", "rmdir", &link.to_string_lossy()])
                    .status();
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn command_history_end_to_end_clear_and_list_limit() {
        let dir = temp_dir("cmd-e2e");
        let now = 100 * tk_core::transfer_history::DAY_MS;
        let b1 = Uuid::new_v4();

        command_history_set_config_op(
            dir.clone(),
            CommandHistoryConfigDto {
                enabled: true,
                sync_enabled: false,
                retention_days: 30,
                max_entries: 50,
            },
            now,
        )
        .unwrap();

        let rec = command_history_append_op(
            dir.clone(),
            CommandHistoryAppendInputDto {
                bookmark_id: Some(b1),
                command: String::from("uname -a"),
                source_kind: CommandSourceKind::Ssh,
                is_sensitive: false,
            },
            now + 10,
        )
        .unwrap();
        let entry_id = match rec {
            CommandHistoryAppendResultDto::Recorded(e) => e.id,
            other => panic!("expected Recorded, got {other:?}"),
        };

        let listed = command_history_list_op(dir.clone(), Some(b1), Some(10)).unwrap();
        assert_eq!(listed.total_count, 1);
        assert_eq!(listed.entries.len(), 1);

        // M-3：limit = Some(0) 显式返回空列表且保留 accurate total_count。
        let listed_zero = command_history_list_op(dir.clone(), Some(b1), Some(0)).unwrap();
        assert_eq!(listed_zero.total_count, 1);
        assert!(listed_zero.entries.is_empty());

        let cleared_before = command_history_clear_op(dir.clone(), None, now + 20).unwrap();
        assert_eq!(cleared_before.entry_count, 0);
        assert_eq!(cleared_before.cleared_at_unix_ms, Some(now + 20));

        let skipped = command_history_append_op(
            dir.clone(),
            CommandHistoryAppendInputDto {
                bookmark_id: Some(b1),
                command: String::from("date"),
                source_kind: CommandSourceKind::Ssh,
                is_sensitive: false,
            },
            now + 20,
        )
        .unwrap();
        assert_eq!(skipped, CommandHistoryAppendResultDto::SkippedBeforeClear);

        // remove 不存在/已清空 id 为安全 no-op。
        let _ = command_history_remove_op(dir.clone(), entry_id, now + 30).unwrap();

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn all_twenty_operations_reject_when_locked_at_entry() {
        let dir = temp_dir("all-20-locked");
        let state = locked_state(&dir);

        // 1. bookmarks_store_status
        assert_eq!(
            crate::store_commands::bookmarks_store_status_with_state(&state)
                .unwrap_err()
                .to_string(),
            "app_locked"
        );

        // 2-5. settings_*
        let s_ops = [
            run_with_settings_lock(&state, settings_get_op).await.map(|_| ()),
            run_with_settings_lock(&state, |d| settings_patch_op(d, SettingsPatchDto::default(), 1))
                .await
                .map(|_| ()),
            run_with_settings_lock(&state, |d| settings_reset_corrupt_op(d, 1))
                .await
                .map(|_| ()),
            run_with_settings_lock(&state, |d| {
                settings_migrate_op(d, SettingsLegacyInputDto::default(), 1)
            })
            .await
            .map(|_| ()),
        ];
        for (i, res) in s_ops.iter().enumerate() {
            assert_eq!(
                res.as_ref().unwrap_err().code,
                DataStoreErrorCode::AppLocked,
                "settings op #{i}"
            );
        }

        // 6-12. transfer_history_*
        let dummy_rec = TransferHistoryRecordDto {
            history_key: String::from("k1"),
            id: 1,
            session_id: 1,
            host_id: None,
            direction: TransferHistoryDirection::Upload,
            local_path: String::from("a"),
            remote_path: String::from("b"),
            size: 1,
            result: String::from("done"),
            finished_at_unix_ms: 1,
        };
        let t_ops = [
            run_with_transfer_lock(&state, transfer_history_get_op).await.map(|_| ()),
            run_with_settings_then_transfer_lock(&state, |d| {
                transfer_history_record_done_op(d, dummy_rec, 1)
            })
            .await
            .map(|_| ()),
            run_with_transfer_lock(&state, |d| transfer_history_remove_op(d, String::from("k1")))
                .await
                .map(|_| ()),
            run_with_transfer_lock(&state, |d| transfer_history_clear_scoped_op(d, None, 1))
                .await
                .map(|_| ()),
            run_with_transfer_lock(&state, |d| transfer_history_clear_all_op(d, 1))
                .await
                .map(|_| ()),
            run_with_transfer_lock(&state, |d| transfer_history_reset_corrupt_op(d, 1))
                .await
                .map(|_| ()),
            run_with_settings_then_transfer_lock(&state, |d| {
                transfer_history_migrate_op(d, TransferHistoryLegacyInputDto::default(), 1)
            })
            .await
            .map(|_| ()),
        ];
        for (i, res) in t_ops.iter().enumerate() {
            assert_eq!(
                res.as_ref().unwrap_err().code,
                DataStoreErrorCode::AppLocked,
                "transfer_history op #{i}"
            );
        }

        // 13-19. command_history_*
        let c_ops = [
            run_with_command_lock(&state, command_history_get_config_op).await.map(|_| ()),
            run_with_command_lock(&state, |d| {
                command_history_set_config_op(
                    d,
                    CommandHistoryConfigDto {
                        enabled: true,
                        sync_enabled: false,
                        retention_days: 30,
                        max_entries: 50,
                    },
                    1,
                )
            })
            .await
            .map(|_| ()),
            run_with_command_lock(&state, |d| command_history_list_op(d, None, Some(10)))
                .await
                .map(|_| ()),
            run_with_command_lock(&state, |d| {
                command_history_append_op(
                    d,
                    CommandHistoryAppendInputDto {
                        bookmark_id: None,
                        command: String::from("ls"),
                        source_kind: CommandSourceKind::Local,
                        is_sensitive: false,
                    },
                    1,
                )
            })
            .await
            .map(|_| ()),
            run_with_command_lock(&state, |d| command_history_remove_op(d, Uuid::new_v4(), 1))
                .await
                .map(|_| ()),
            run_with_command_lock(&state, |d| command_history_clear_op(d, None, 1))
                .await
                .map(|_| ()),
            run_with_command_lock(&state, |d| command_history_reset_corrupt_op(d, 1))
                .await
                .map(|_| ()),
        ];
        for (i, res) in c_ops.iter().enumerate() {
            assert_eq!(
                res.as_ref().unwrap_err().code,
                DataStoreErrorCode::AppLocked,
                "command_history op #{i}"
            );
        }

        // 20. data_store_reveal_target
        assert_eq!(
            reveal_target_with_state(&state, DataStoreRevealTarget::Settings)
                .await
                .unwrap_err()
                .code,
            DataStoreErrorCode::AppLocked
        );
        assert!(!dir.join(SETTINGS_FILE_NAME).exists());
        assert!(!dir.join(TRANSFER_HISTORY_FILE_NAME).exists());
        assert!(!dir.join(COMMAND_HISTORY_FILE_NAME).exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn transfer_history_migrate_from_legacy_accepts_strict_camel_case_and_rejects_snake_or_typo() {
        let dir = temp_dir("xfer-migrate-camel");
        let now = 300 * tk_core::transfer_history::DAY_MS;

        let input: TransferHistoryLegacyInputDto = serde_json::from_value(serde_json::json!({
            "clearedAtUnixMs": now - 10_000,
            "records": [
                // 正常 camelCase 记录 -> 迁入
                {
                    "historyKey": "valid-key-1",
                    "id": 10,
                    "sessionId": 2,
                    "hostId": "host-a",
                    "direction": "upload",
                    "localPath": "C:\\tmp\\a.txt",
                    "remotePath": "/tmp/a.txt",
                    "size": 123,
                    "result": "done",
                    "finishedAtUnixMs": now - 1_000
                },
                // 拼写错误/未知字段 -> 跳过并计入 skippedCorrupt
                {
                    "historyKey": "typo-key",
                    "id": 11,
                    "sessionId": 2,
                    "hostId": "host-a",
                    "direction": "upload",
                    "localPath": "C:\\tmp\\b.txt",
                    "remotePath": "/tmp/b.txt",
                    "size": 123,
                    "result": "done",
                    "finishedAtUnixMs": now - 1_000,
                    "unknownExtra": true
                },
                // snake_case 旧拼写 -> 严格拒绝，不静默混入
                {
                    "history_key": "snake-key",
                    "id": 12,
                    "session_id": 2,
                    "host_id": null,
                    "direction": "download",
                    "local_path": "C:\\tmp\\c.txt",
                    "remote_path": "/tmp/c.txt",
                    "size": 50,
                    "result": "done",
                    "finished_at_unix_ms": now - 1_000
                }
            ],
            "tombstones": [
                // 正常 camelCase 墓碑 -> 保留
                {
                    "historyKey": "tomb-valid",
                    "id": 99,
                    "finishedAtUnixMs": now - 500
                },
                // 缺字段墓碑 -> skippedCorrupt
                {
                    "historyKey": "tomb-bad",
                    "id": 100
                }
            ]
        }))
        .expect("deserialize legacy input");

        let report = transfer_history_migrate_op(dir.clone(), input, now).expect("migrate ok");
        assert!(report.migrated);
        assert_eq!(report.imported, 1);
        assert_eq!(report.skipped_corrupt, 3);
        assert_eq!(report.file.records.len(), 1);
        assert_eq!(report.file.records[0].history_key, "valid-key-1");
        assert_eq!(report.file.records[0].session_id, 2);
        assert_eq!(report.file.records[0].host_id.as_deref(), Some("host-a"));
        assert_eq!(report.file.records[0].local_path, "C:\\tmp\\a.txt");
        assert_eq!(report.file.records[0].remote_path, "/tmp/a.txt");
        assert_eq!(report.file.tombstones.len(), 1);
        assert_eq!(report.file.tombstones[0].history_key, "tomb-valid");

        // 幂等重复调用：不再报错，也不重复计数。
        let second = transfer_history_migrate_op(
            dir.clone(),
            TransferHistoryLegacyInputDto {
                records: vec![serde_json::json!({ "broken": true })],
                tombstones: vec![],
                cleared_at_unix_ms: None,
            },
            now + 10,
        )
        .expect("idempotent second migrate");
        assert!(!second.migrated);
        assert_eq!(second.skipped_corrupt, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_settings_pauses_automatic_retention_pruning() {
        let dir = temp_dir("retention-pause-corrupt");
        let now = 300 * tk_core::transfer_history::DAY_MS;

        // 预置 settings.json 保留 500 条 / 365 天，写入 210 条记录（超过默认 200 条）。
        settings_patch_op(
            dir.clone(),
            SettingsPatchDto {
                transfer_history_retention_days: Some(365),
                transfer_history_retention_count: Some(500),
                ..Default::default()
            },
            now,
        )
        .unwrap();
        for i in 0..210u64 {
            transfer_history_record_done_op(
                dir.clone(),
                TransferHistoryRecordDto {
                    history_key: format!("keep-{i}"),
                    id: i + 1,
                    session_id: 1,
                    host_id: Some(String::from("h1")),
                    direction: TransferHistoryDirection::Download,
                    local_path: format!(r"C:\tmp\f{i}"),
                    remote_path: format!("/tmp/f{i}"),
                    size: 1,
                    result: String::from("done"),
                    finished_at_unix_ms: now + i,
                },
                now + i,
            )
            .unwrap();
        }
        assert_eq!(transfer_history_get_op(dir.clone()).unwrap().file.records.len(), 210);

        // 破坏 settings.json -> 暂停自动裁剪，绝不能退回默认 (30, 200) 误裁已有 210 条！
        std::fs::write(dir.join(SETTINGS_FILE_NAME), b"{corrupt").unwrap();
        assert!(read_retention_policy(&dir).is_none());
        let after = transfer_history_record_done_op(
            dir.clone(),
            TransferHistoryRecordDto {
                history_key: String::from("keep-new"),
                id: 999,
                session_id: 1,
                host_id: Some(String::from("h1")),
                direction: TransferHistoryDirection::Upload,
                local_path: String::from(r"C:\tmp\new"),
                remote_path: String::from("/tmp/new"),
                size: 1,
                result: String::from("done"),
                finished_at_unix_ms: now + 500,
            },
            now + 500,
        )
        .unwrap();
        assert_eq!(after.records.len(), 211);

        let _ = std::fs::remove_dir_all(&dir);
    }

    use std::sync::Arc;
}
