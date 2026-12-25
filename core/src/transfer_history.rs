//! `transfer_history.json` v1：传输历史规范存储（Phase 1a）。
//!
//! - 墓碑匹配**严格仅按 `history_key` 精确匹配**（严禁 `|| tombstone.id == record.id`）。
//! - `history_key` 硬校验长度 `1..=128` 字符且禁止控制/Bidi/不可见字符。
//! - 默认策略：30 天 / 200 条（先按天边界保留，再按时间降序取最近 N 条）；
//!   墓碑上限 10,000（优先淘汰不晚于 `cleared_at_unix_ms` 的冗余墓碑，再按时间淘汰最旧）。
//! - 严格 `serde_json::Value` 顶层对象探测：仅精确整数 `1` 可读写；
//!   缺失 `"schema_version"` 或非整数/非 `1` 一律拒载为 `UnsupportedVersion`。
//! - `reset_corrupt_with_backup` 先生成 `.bak-corrupt-*` 再写默认 v1 且强制置 `legacy_migrated = true`。
//! - `Debug` 对 `local_path` / `remote_path` 脱敏，错误枚举固定短语、零路径回显。

use std::collections::HashSet;
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::credentials::write_atomic;
use crate::fs_guard::{self, FsGuardError};
use crate::store::{SchemaProbe, format_unsupported_version, probe_schema_version_object};

/// 规范文件名。
pub const TRANSFER_HISTORY_FILE_NAME: &str = "transfer_history.json";
/// 当前规范版本（仅接受精确整数 1）。
pub const TRANSFER_HISTORY_SCHEMA_VERSION: u32 = 1;
/// 文件大小硬上限（16 MiB）。
pub const MAX_TRANSFER_HISTORY_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// 墓碑上限。
pub const MAX_TOMBSTONES: usize = 10_000;
/// `history_key` 最大字符数。
pub const MAX_HISTORY_KEY_CHARS: usize = 128;
/// 一天毫秒数。
pub const DAY_MS: u64 = 86_400_000;
/// 损坏重置备份标签。
const CORRUPT_BACKUP_TAG: &str = "corrupt";
const CORRUPT_ALLOWED_TAGS: &[&str] = &[CORRUPT_BACKUP_TAG];

/// 传输方向。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferHistoryDirection {
    Upload,
    Download,
}

/// 单条传输完成历史记录（路径字段在 `Debug` 中脱敏）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferHistoryRecord {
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

impl fmt::Debug for TransferHistoryRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TransferHistoryRecord")
            .field("history_key", &self.history_key)
            .field("id", &self.id)
            .field("session_id", &self.session_id)
            .field("host_id", &self.host_id)
            .field("direction", &self.direction)
            .field(
                "local_path",
                &format!("<redacted len={}>", self.local_path.len()),
            )
            .field(
                "remote_path",
                &format!("<redacted len={}>", self.remote_path.len()),
            )
            .field("size", &self.size)
            .field("result", &self.result)
            .field("finished_at_unix_ms", &self.finished_at_unix_ms)
            .finish()
    }
}

/// 传输历史删除墓碑（抑制匹配仅按 `history_key`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferHistoryTombstone {
    pub history_key: String,
    pub id: u64,
    pub finished_at_unix_ms: u64,
}

/// `transfer_history.json` v1 落盘结构。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferHistoryFile {
    pub schema_version: u32,
    pub legacy_migrated: bool,
    pub legacy_migrated_at_unix_ms: Option<u64>,
    pub cleared_at_unix_ms: Option<u64>,
    #[serde(default)]
    pub records: Vec<TransferHistoryRecord>,
    #[serde(default)]
    pub tombstones: Vec<TransferHistoryTombstone>,
    #[serde(default, flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl Default for TransferHistoryFile {
    fn default() -> Self {
        Self {
            schema_version: TRANSFER_HISTORY_SCHEMA_VERSION,
            legacy_migrated: false,
            legacy_migrated_at_unix_ms: None,
            cleared_at_unix_ms: None,
            records: Vec::new(),
            tombstones: Vec::new(),
            extra: serde_json::Map::new(),
        }
    }
}

/// 加载状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferHistoryLoadState {
    Ok,
    Missing,
    Corrupt,
    UnsupportedVersion,
    PayloadTooLarge,
    ReparsePoint,
    Io,
}

/// `load` 返回快照。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferHistoryLoadResult {
    pub state: TransferHistoryLoadState,
    pub file: TransferHistoryFile,
    pub unsupported_version: Option<String>,
}

/// 一次性迁移统计报告。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferHistoryMigrationReport {
    pub migrated: bool,
    pub imported: usize,
    pub deduplicated: usize,
    pub skipped_corrupt: usize,
    pub pruned: usize,
    pub file: TransferHistoryFile,
}

/// 传输历史存储错误（固定短语、零路径与内容回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum TransferHistoryError {
    #[error("transfer history: invalid payload")]
    InvalidPayload,
    #[error("transfer history: file is corrupt")]
    Corrupt,
    #[error("transfer history: schema version unsupported")]
    UnsupportedVersion,
    #[error("transfer history: payload too large")]
    PayloadTooLarge,
    #[error("transfer history: reparse point rejected")]
    ReparsePoint,
    #[error("transfer history: io error")]
    Io,
}

/// 校验 `history_key`（长度 `1..=128` 字符且禁止控制/Bidi/不可见字符）。
pub fn validate_history_key(key: &str) -> Result<(), TransferHistoryError> {
    if key.trim().is_empty() {
        return Err(TransferHistoryError::InvalidPayload);
    }
    let char_len = key.chars().count();
    if !(1..=MAX_HISTORY_KEY_CHARS).contains(&char_len) {
        return Err(TransferHistoryError::InvalidPayload);
    }
    if fs_guard::has_forbidden_path_chars(key) {
        return Err(TransferHistoryError::InvalidPayload);
    }
    Ok(())
}

fn validate_record(rec: &TransferHistoryRecord) -> Result<(), TransferHistoryError> {
    validate_history_key(&rec.history_key)?;
    if rec.id == 0 || rec.session_id == 0 {
        return Err(TransferHistoryError::InvalidPayload);
    }
    if rec.local_path.is_empty() || rec.remote_path.is_empty() {
        return Err(TransferHistoryError::InvalidPayload);
    }
    if rec.result != "done" {
        return Err(TransferHistoryError::InvalidPayload);
    }
    Ok(())
}

fn validate_tombstone(t: &TransferHistoryTombstone) -> Result<(), TransferHistoryError> {
    validate_history_key(&t.history_key)
}

fn map_fs_guard_error(err: FsGuardError) -> TransferHistoryError {
    match err {
        FsGuardError::ReparsePoint => TransferHistoryError::ReparsePoint,
        _ => TransferHistoryError::Io,
    }
}

fn ensure_path_safe(path: &Path) -> Result<Option<std::fs::Metadata>, TransferHistoryError> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        match fs_guard::ensure_no_reparse_ancestors(parent) {
            Ok(()) | Err(FsGuardError::NotFound) => {}
            Err(e) => return Err(map_fs_guard_error(e)),
        }
    }
    fs_guard::ensure_not_reparse_file_meta(path).map_err(map_fs_guard_error)
}

fn is_suppressed(
    history_key: &str,
    finished_at_unix_ms: u64,
    cleared_at_unix_ms: Option<u64>,
    tombstone_keys: &HashSet<String>,
) -> bool {
    if let Some(cleared) = cleared_at_unix_ms
        && finished_at_unix_ms <= cleared
    {
        return true;
    }
    tombstone_keys.contains(history_key)
}

fn prune_tombstones(file: &mut TransferHistoryFile) {
    if let Some(cleared) = file.cleared_at_unix_ms {
        file.tombstones
            .retain(|t| t.finished_at_unix_ms > cleared);
    }
    // 去重（按 history_key 保留最新 finished_at_unix_ms）。
    file.tombstones.sort_by(|a, b| {
        b.finished_at_unix_ms
            .cmp(&a.finished_at_unix_ms)
            .then_with(|| a.history_key.cmp(&b.history_key))
    });
    let mut seen = HashSet::with_capacity(file.tombstones.len());
    file.tombstones
        .retain(|t| seen.insert(t.history_key.clone()));
    if file.tombstones.len() > MAX_TOMBSTONES {
        file.tombstones.truncate(MAX_TOMBSTONES);
    }
}

fn prune_records_in_place(
    file: &mut TransferHistoryFile,
    retention_days: u32,
    retention_count: u32,
    now_unix_ms: u64,
) -> usize {
    let before = file.records.len();
    let cutoff = now_unix_ms.saturating_sub(u64::from(retention_days).saturating_mul(DAY_MS));
    file.records
        .retain(|r| r.finished_at_unix_ms >= cutoff);
    file.records.sort_by(|a, b| {
        b.finished_at_unix_ms
            .cmp(&a.finished_at_unix_ms)
            .then_with(|| a.history_key.cmp(&b.history_key))
    });
    let max_count = retention_count as usize;
    if file.records.len() > max_count {
        file.records.truncate(max_count);
    }
    prune_tombstones(file);
    before.saturating_sub(file.records.len())
}

fn upsert_tombstone(file: &mut TransferHistoryFile, t: TransferHistoryTombstone) {
    if let Some(existing) = file
        .tombstones
        .iter_mut()
        .find(|x| x.history_key == t.history_key)
    {
        if t.finished_at_unix_ms >= existing.finished_at_unix_ms {
            *existing = t;
        }
    } else {
        file.tombstones.push(t);
    }
}

fn load_internal(
    path: &Path,
) -> (
    TransferHistoryLoadResult,
    Result<Option<TransferHistoryFile>, TransferHistoryError>,
) {
    let meta = match ensure_path_safe(path) {
        Ok(meta) => meta,
        Err(e) => {
            let state = match e {
                TransferHistoryError::ReparsePoint => TransferHistoryLoadState::ReparsePoint,
                _ => TransferHistoryLoadState::Io,
            };
            return (
                TransferHistoryLoadResult {
                    state,
                    file: TransferHistoryFile::default(),
                    unsupported_version: None,
                },
                Err(e),
            );
        }
    };
    let Some(meta) = meta else {
        return (
            TransferHistoryLoadResult {
                state: TransferHistoryLoadState::Missing,
                file: TransferHistoryFile::default(),
                unsupported_version: None,
            },
            Ok(None),
        );
    };
    if meta.len() > MAX_TRANSFER_HISTORY_FILE_BYTES {
        return (
            TransferHistoryLoadResult {
                state: TransferHistoryLoadState::PayloadTooLarge,
                file: TransferHistoryFile::default(),
                unsupported_version: None,
            },
            Err(TransferHistoryError::PayloadTooLarge),
        );
    }
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return (
                TransferHistoryLoadResult {
                    state: TransferHistoryLoadState::Missing,
                    file: TransferHistoryFile::default(),
                    unsupported_version: None,
                },
                Ok(None),
            );
        }
        Err(_) => {
            return (
                TransferHistoryLoadResult {
                    state: TransferHistoryLoadState::Io,
                    file: TransferHistoryFile::default(),
                    unsupported_version: None,
                },
                Err(TransferHistoryError::Io),
            );
        }
    };
    if bytes.len() as u64 > MAX_TRANSFER_HISTORY_FILE_BYTES {
        return (
            TransferHistoryLoadResult {
                state: TransferHistoryLoadState::PayloadTooLarge,
                file: TransferHistoryFile::default(),
                unsupported_version: None,
            },
            Err(TransferHistoryError::PayloadTooLarge),
        );
    }

    match probe_schema_version_object(&bytes, &[u64::from(TRANSFER_HISTORY_SCHEMA_VERSION)]) {
        Ok(SchemaProbe::Supported(_)) => {}
        Ok(SchemaProbe::Missing) => {
            return (
                TransferHistoryLoadResult {
                    state: TransferHistoryLoadState::UnsupportedVersion,
                    file: TransferHistoryFile::default(),
                    unsupported_version: Some(String::from("missing")),
                },
                Err(TransferHistoryError::UnsupportedVersion),
            );
        }
        Ok(SchemaProbe::Unsupported(raw)) => {
            return (
                TransferHistoryLoadResult {
                    state: TransferHistoryLoadState::UnsupportedVersion,
                    file: TransferHistoryFile::default(),
                    unsupported_version: Some(format_unsupported_version(&raw)),
                },
                Err(TransferHistoryError::UnsupportedVersion),
            );
        }
        Err(_) => {
            return (
                TransferHistoryLoadResult {
                    state: TransferHistoryLoadState::Corrupt,
                    file: TransferHistoryFile::default(),
                    unsupported_version: None,
                },
                Err(TransferHistoryError::Corrupt),
            );
        }
    }

    let file: TransferHistoryFile = match serde_json::from_slice(&bytes) {
        Ok(f) => f,
        Err(_) => {
            return (
                TransferHistoryLoadResult {
                    state: TransferHistoryLoadState::Corrupt,
                    file: TransferHistoryFile::default(),
                    unsupported_version: None,
                },
                Err(TransferHistoryError::Corrupt),
            );
        }
    };
    if file.records.iter().any(|r| validate_record(r).is_err())
        || file.tombstones.iter().any(|t| validate_tombstone(t).is_err())
    {
        return (
            TransferHistoryLoadResult {
                state: TransferHistoryLoadState::Corrupt,
                file: TransferHistoryFile::default(),
                unsupported_version: None,
            },
            Err(TransferHistoryError::Corrupt),
        );
    }

    (
        TransferHistoryLoadResult {
            state: TransferHistoryLoadState::Ok,
            file: file.clone(),
            unsupported_version: None,
        },
        Ok(Some(file)),
    )
}

/// 读取 `transfer_history.json` 并返回结构化状态（绝不自动创建或覆写文件）。
pub fn load(path: &Path) -> TransferHistoryLoadResult {
    load_internal(path).0
}

/// 严格读取 `transfer_history.json`；缺失返回 `Ok(None)`。
pub fn load_strict(path: &Path) -> Result<Option<TransferHistoryFile>, TransferHistoryError> {
    load_internal(path).1
}

/// 校验并原子保存 `transfer_history.json` v1（仅模块内部调用）。
pub(crate) fn save(path: &Path, file: &TransferHistoryFile) -> Result<(), TransferHistoryError> {
    if file.schema_version != TRANSFER_HISTORY_SCHEMA_VERSION {
        return Err(TransferHistoryError::UnsupportedVersion);
    }
    for rec in &file.records {
        validate_record(rec)?;
    }
    for t in &file.tombstones {
        validate_tombstone(t)?;
    }
    ensure_path_safe(path)?;
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|_| TransferHistoryError::Io)?;
        fs_guard::ensure_no_reparse_ancestors(parent).map_err(map_fs_guard_error)?;
    }
    let json = serde_json::to_vec(file).map_err(|_| TransferHistoryError::InvalidPayload)?;
    if json.len() as u64 > MAX_TRANSFER_HISTORY_FILE_BYTES {
        return Err(TransferHistoryError::PayloadTooLarge);
    }
    write_atomic(path, &json).map_err(|_| TransferHistoryError::Io)
}

/// 记录一条已完成传输（按 `history_key` upsert；遵守墓碑与清空线；按策略裁剪）。
pub fn record_done(
    path: &Path,
    record: TransferHistoryRecord,
    retention_days: u32,
    retention_count: u32,
    now_unix_ms: u64,
) -> Result<TransferHistoryFile, TransferHistoryError> {
    validate_record(&record)?;
    let mut file = load_strict(path)?.unwrap_or_default();
    let tomb_keys: HashSet<String> = file
        .tombstones
        .iter()
        .map(|t| t.history_key.clone())
        .collect();
    if is_suppressed(
        &record.history_key,
        record.finished_at_unix_ms,
        file.cleared_at_unix_ms,
        &tomb_keys,
    ) {
        return Ok(file);
    }
    if let Some(existing) = file
        .records
        .iter_mut()
        .find(|r| r.history_key == record.history_key)
    {
        *existing = record;
    } else {
        file.records.push(record);
    }
    prune_records_in_place(&mut file, retention_days, retention_count, now_unix_ms);
    save(path, &file)?;
    Ok(file)
}

/// 按当前保留策略裁剪既有记录与冗余墓碑并原子落盘。
pub fn prune(
    path: &Path,
    retention_days: u32,
    retention_count: u32,
    now_unix_ms: u64,
) -> Result<TransferHistoryFile, TransferHistoryError> {
    let mut file = load_strict(path)?.unwrap_or_default();
    let before_tomb = file.tombstones.len();
    let pruned = prune_records_in_place(&mut file, retention_days, retention_count, now_unix_ms);
    if pruned > 0 || file.tombstones.len() != before_tomb {
        save(path, &file)?;
    }
    Ok(file)
}

/// 按 `history_key` 删除单条记录并写入墓碑。
pub fn remove(
    path: &Path,
    history_key: &str,
) -> Result<TransferHistoryFile, TransferHistoryError> {
    validate_history_key(history_key)?;
    let mut file = load_strict(path)?.unwrap_or_default();
    if let Some(pos) = file
        .records
        .iter()
        .position(|r| r.history_key == history_key)
    {
        let removed = file.records.remove(pos);
        upsert_tombstone(
            &mut file,
            TransferHistoryTombstone {
                history_key: removed.history_key,
                id: removed.id,
                finished_at_unix_ms: removed.finished_at_unix_ms,
            },
        );
        prune_tombstones(&mut file);
        save(path, &file)?;
    }
    Ok(file)
}

/// 按作用域清空记录（`host_id = Some(h)` 清该主机；`None` 清 `host_id == None && session_id`），
/// 逐条写入墓碑，不推进全局 `cleared_at_unix_ms`。
pub fn clear_scoped(
    path: &Path,
    host_id: Option<&str>,
    session_id: u64,
) -> Result<TransferHistoryFile, TransferHistoryError> {
    let mut file = load_strict(path)?.unwrap_or_default();
    let mut kept = Vec::with_capacity(file.records.len());
    let mut removed_any = false;
    let mut new_tombs = Vec::new();
    for rec in file.records.drain(..) {
        let matched = match host_id {
            Some(h) => rec.host_id.as_deref() == Some(h),
            None => rec.host_id.is_none() && rec.session_id == session_id,
        };
        if matched {
            removed_any = true;
            new_tombs.push(TransferHistoryTombstone {
                history_key: rec.history_key,
                id: rec.id,
                finished_at_unix_ms: rec.finished_at_unix_ms,
            });
        } else {
            kept.push(rec);
        }
    }
    file.records = kept;
    for t in new_tombs {
        upsert_tombstone(&mut file, t);
    }
    if removed_any {
        prune_tombstones(&mut file);
        save(path, &file)?;
    }
    Ok(file)
}

/// 全局清空记录并推进 `cleared_at_unix_ms`。
pub fn clear_all(
    path: &Path,
    now_unix_ms: u64,
) -> Result<TransferHistoryFile, TransferHistoryError> {
    let mut file = load_strict(path)?.unwrap_or_default();
    file.records.clear();
    file.cleared_at_unix_ms = Some(
        file.cleared_at_unix_ms
            .map_or(now_unix_ms, |prev| prev.max(now_unix_ms)),
    );
    prune_tombstones(&mut file);
    save(path, &file)?;
    Ok(file)
}

/// 幂等执行旧版 `localStorage → transfer_history.json` 并集迁移。
#[allow(clippy::too_many_arguments)]
pub fn migrate_from_legacy(
    path: &Path,
    legacy_records: &[serde_json::Value],
    legacy_tombstones: &[serde_json::Value],
    legacy_cleared_at: Option<u64>,
    retention_days: u32,
    retention_count: u32,
    now_unix_ms: u64,
) -> Result<TransferHistoryMigrationReport, TransferHistoryError> {
    let mut file = load_strict(path)?.unwrap_or_default();
    if file.legacy_migrated {
        return Ok(TransferHistoryMigrationReport {
            migrated: false,
            imported: 0,
            deduplicated: 0,
            skipped_corrupt: 0,
            pruned: 0,
            file,
        });
    }

    let mut skipped_corrupt = 0usize;
    let mut deduplicated = 0usize;
    let mut imported = 0usize;

    // 1. 合并清空线（取较新值，Rust 已有更大值不会被旧值回退）。
    if let Some(legacy_cleared) = legacy_cleared_at {
        file.cleared_at_unix_ms = Some(
            file.cleared_at_unix_ms
                .map_or(legacy_cleared, |prev| prev.max(legacy_cleared)),
        );
    }

    // 2. 并集合并墓碑（坏条跳过计入 skipped_corrupt）。
    for raw in legacy_tombstones {
        match serde_json::from_value::<TransferHistoryTombstone>(raw.clone()) {
            Ok(t) if validate_tombstone(&t).is_ok() => upsert_tombstone(&mut file, t),
            _ => skipped_corrupt += 1,
        }
    }
    let tomb_keys: HashSet<String> = file
        .tombstones
        .iter()
        .map(|t| t.history_key.clone())
        .collect();
    let mut existing_keys: HashSet<String> = file
        .records
        .iter()
        .map(|r| r.history_key.clone())
        .collect();

    // 3. 并集合并记录（严格按 history_key 去重/墓碑抑制）。
    for raw in legacy_records {
        let rec = match serde_json::from_value::<TransferHistoryRecord>(raw.clone()) {
            Ok(r) if validate_record(&r).is_ok() => r,
            _ => {
                skipped_corrupt += 1;
                continue;
            }
        };
        if is_suppressed(
            &rec.history_key,
            rec.finished_at_unix_ms,
            file.cleared_at_unix_ms,
            &tomb_keys,
        ) {
            deduplicated += 1;
            continue;
        }
        if !existing_keys.insert(rec.history_key.clone()) {
            deduplicated += 1;
            continue;
        }
        file.records.push(rec);
        imported += 1;
    }

    let pruned = prune_records_in_place(&mut file, retention_days, retention_count, now_unix_ms);
    file.legacy_migrated = true;
    file.legacy_migrated_at_unix_ms = Some(now_unix_ms);
    save(path, &file)?;

    Ok(TransferHistoryMigrationReport {
        migrated: true,
        imported,
        deduplicated,
        skipped_corrupt,
        pruned,
        file,
    })
}

/// 仅在 `Corrupt` 态先备份 `.bak-corrupt-*` 再写默认 v1 且强制置 `legacy_migrated = true`。
pub fn reset_corrupt_with_backup(
    path: &Path,
    now_unix_ms: u64,
) -> Result<(TransferHistoryFile, Option<PathBuf>), TransferHistoryError> {
    let loaded = load(path);
    match loaded.state {
        TransferHistoryLoadState::UnsupportedVersion => {
            return Err(TransferHistoryError::UnsupportedVersion);
        }
        TransferHistoryLoadState::ReparsePoint => {
            return Err(TransferHistoryError::ReparsePoint);
        }
        TransferHistoryLoadState::PayloadTooLarge => {
            return Err(TransferHistoryError::PayloadTooLarge);
        }
        TransferHistoryLoadState::Corrupt => {}
        TransferHistoryLoadState::Ok
        | TransferHistoryLoadState::Missing
        | TransferHistoryLoadState::Io => return Err(TransferHistoryError::InvalidPayload),
    }
    let backup_path =
        fs_guard::ensure_upgrade_backup_copy(path, CORRUPT_BACKUP_TAG, CORRUPT_ALLOWED_TAGS)
            .map_err(map_fs_guard_error)?;
    let file = TransferHistoryFile {
        legacy_migrated: true,
        legacy_migrated_at_unix_ms: Some(now_unix_ms),
        ..TransferHistoryFile::default()
    };
    save(path, &file)?;
    Ok((file, backup_path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_xfer_hist_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn rec(
        key: &str,
        id: u64,
        session_id: u64,
        host_id: Option<&str>,
        ts: u64,
    ) -> TransferHistoryRecord {
        TransferHistoryRecord {
            history_key: String::from(key),
            id,
            session_id,
            host_id: host_id.map(String::from),
            direction: TransferHistoryDirection::Upload,
            local_path: String::from(r"C:\secret\local.key"),
            remote_path: String::from("/srv/secret/remote.key"),
            size: 1024,
            result: String::from("done"),
            finished_at_unix_ms: ts,
        }
    }

    #[test]
    fn debug_redacts_local_and_remote_paths() {
        let r = rec("k1", 1, 1, Some("h1"), 100);
        let dbg = format!("{r:?}");
        assert!(!dbg.contains("local.key"), "local path leaked: {dbg}");
        assert!(!dbg.contains("remote.key"), "remote path leaked: {dbg}");
        assert!(dbg.contains("<redacted len="));
    }

    #[test]
    fn history_key_validation_rejects_empty_long_and_forbidden_chars() {
        assert!(validate_history_key("valid-key_123").is_ok());
        assert!(validate_history_key(&"a".repeat(128)).is_ok());
        assert_eq!(
            validate_history_key(""),
            Err(TransferHistoryError::InvalidPayload)
        );
        assert_eq!(
            validate_history_key("   "),
            Err(TransferHistoryError::InvalidPayload)
        );
        assert_eq!(
            validate_history_key(&"a".repeat(129)),
            Err(TransferHistoryError::InvalidPayload)
        );
        assert_eq!(
            validate_history_key("bad\u{202E}key"),
            Err(TransferHistoryError::InvalidPayload)
        );
        assert_eq!(
            validate_history_key("bad\nkey"),
            Err(TransferHistoryError::InvalidPayload)
        );
    }

    #[test]
    fn pruning_order_and_tombstone_matches_only_by_history_key() {
        let dir = temp_dir("tombstone_prune");
        let path = dir.join(TRANSFER_HISTORY_FILE_NAME);
        let now = 100 * DAY_MS;

        // 写入 4 条：1 条超天数，3 条在窗口内（边界 exact now - 30d 保留）。
        record_done(&path, rec("old", 1, 1, Some("h1"), now - 31 * DAY_MS), 30, 2, now).unwrap();
        record_done(&path, rec("edge", 2, 1, Some("h1"), now - 30 * DAY_MS), 30, 3, now).unwrap();
        record_done(&path, rec("mid", 3, 1, Some("h1"), now - 5 * DAY_MS), 30, 3, now).unwrap();
        record_done(&path, rec("new", 4, 1, Some("h1"), now - DAY_MS), 30, 3, now).unwrap();

        let after = record_done(&path, rec("newest", 5, 1, Some("h1"), now), 30, 3, now).unwrap();
        let keys: Vec<_> = after.records.iter().map(|r| r.history_key.as_str()).collect();
        assert_eq!(keys, vec!["newest", "new", "mid"]);

        // 删除 `mid`（id = 3）写入墓碑。
        remove(&path, "mid").unwrap();
        // 同一 `history_key` 必须被抑制。
        let f1 = record_done(&path, rec("mid", 3, 1, Some("h1"), now), 30, 10, now).unwrap();
        assert!(!f1.records.iter().any(|r| r.history_key == "mid"));
        // 同 `id = 3` 但不同 `history_key` 必须保留（严禁按 id 误杀）。
        let f2 = record_done(
            &path,
            rec("reused-id-new-key", 3, 2, Some("h1"), now),
            30,
            10,
            now,
        )
        .unwrap();
        assert!(f2.records.iter().any(|r| r.history_key == "reused-id-new-key"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_scoped_and_clear_all_watermark_semantics() {
        let dir = temp_dir("clear");
        let path = dir.join(TRANSFER_HISTORY_FILE_NAME);
        let now = 50 * DAY_MS;

        record_done(&path, rec("h1-a", 1, 10, Some("h1"), now - 10), 30, 100, now).unwrap();
        record_done(&path, rec("h2-a", 2, 10, Some("h2"), now - 9), 30, 100, now).unwrap();
        record_done(&path, rec("s1-local", 3, 11, None, now - 8), 30, 100, now).unwrap();
        record_done(&path, rec("s2-local", 4, 12, None, now - 7), 30, 100, now).unwrap();

        let f = clear_scoped(&path, Some("h1"), 99).unwrap();
        assert_eq!(f.cleared_at_unix_ms, None);
        assert_eq!(f.records.len(), 3);
        assert!(f.tombstones.iter().any(|t| t.history_key == "h1-a"));

        let f = clear_scoped(&path, None, 11).unwrap();
        assert_eq!(f.records.len(), 2);
        assert!(f.tombstones.iter().any(|t| t.history_key == "s1-local"));

        let f = clear_all(&path, now).unwrap();
        assert!(f.records.is_empty());
        assert_eq!(f.cleared_at_unix_ms, Some(now));

        // 早于或等于清空线被抑制；晚于清空线放行。
        let f = record_done(
            &path,
            rec("old-after-clear", 5, 1, None, now),
            30,
            100,
            now + 10,
        )
        .unwrap();
        assert!(f.records.is_empty());
        let f = record_done(&path, rec("fresh", 6, 1, None, now + 1), 30, 100, now + 10).unwrap();
        assert_eq!(f.records.len(), 1);
        assert_eq!(f.records[0].history_key, "fresh");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrate_skips_corrupt_dedups_and_respects_existing_tombstones() {
        let dir = temp_dir("migrate");
        let path = dir.join(TRANSFER_HISTORY_FILE_NAME);
        let now = 50 * DAY_MS;

        // 预先在 Rust 端记录并删除一条。
        record_done(&path, rec("tomb-k", 1, 1, Some("h1"), now - 10), 30, 100, now).unwrap();
        remove(&path, "tomb-k").unwrap();

        let legacy_records = vec![
            serde_json::to_value(rec("ok-1", 2, 1, Some("h1"), now - 100)).unwrap(),
            serde_json::to_value(rec("ok-1", 2, 1, Some("h1"), now - 100)).unwrap(), // 重复
            serde_json::to_value(rec("tomb-k", 1, 1, Some("h1"), now - 10)).unwrap(), // 被 Rust 墓碑抑制
            serde_json::json!({ "history_key": "", "id": 3 }),                        // 坏条
            serde_json::json!("not-an-object"),                                       // 坏条
        ];
        let report = migrate_from_legacy(&path, &legacy_records, &[], None, 30, 100, now)
            .expect("migrate ok");
        assert!(report.migrated);
        assert_eq!(report.imported, 1);
        assert_eq!(report.deduplicated, 2); // 1 条重复 + 1 条被 Rust 墓碑抑制
        assert_eq!(report.skipped_corrupt, 2);
        assert!(report.file.legacy_migrated);
        assert_eq!(report.file.records.len(), 1);
        assert_eq!(report.file.records[0].history_key, "ok-1");

        // 二次迁移直接幂等返回。
        let second = migrate_from_legacy(&path, &legacy_records, &[], None, 30, 100, now + 1)
            .expect("second migrate ok");
        assert!(!second.migrated);
        assert_eq!(second.file.records.len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_version_probe_matrix_and_reset_corrupt() {
        let dir = temp_dir("version_matrix");
        let path = dir.join(TRANSFER_HISTORY_FILE_NAME);
        for raw in [
            serde_json::json!({ "records": [] }),
            serde_json::json!({ "schema_version": 0 }),
            serde_json::json!({ "schema_version": 2 }),
            serde_json::json!({ "schema_version": 99 }),
            serde_json::json!({ "schema_version": "1" }),
            serde_json::json!({ "schema_version": 1.0 }),
            serde_json::json!({ "schema_version": true }),
            serde_json::json!({ "schema_version": null }),
            serde_json::json!({ "schema_version": u64::MAX }),
        ] {
            let bytes = serde_json::to_vec(&raw).unwrap();
            std::fs::write(&path, &bytes).unwrap();
            assert_eq!(
                load(&path).state,
                TransferHistoryLoadState::UnsupportedVersion,
                "case: {raw}"
            );
            assert_eq!(
                reset_corrupt_with_backup(&path, 1),
                Err(TransferHistoryError::UnsupportedVersion)
            );
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        }

        std::fs::write(&path, b"{bad").unwrap();
        assert_eq!(load(&path).state, TransferHistoryLoadState::Corrupt);
        let (file, bak) = reset_corrupt_with_backup(&path, 9_999).expect("reset ok");
        assert!(bak.is_some());
        assert!(file.legacy_migrated);
        assert_eq!(file.legacy_migrated_at_unix_ms, Some(9_999));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn load_returns_reparse_point_for_junction_ancestor() {
        use std::process::Command;

        let dir = temp_dir("junction_load");
        let real_root = dir.join("real");
        std::fs::create_dir_all(&real_root).unwrap();
        std::fs::write(real_root.join(TRANSFER_HISTORY_FILE_NAME), b"{}").unwrap();

        let link = dir.join("junc");
        let status = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &real_root.to_string_lossy(),
            ])
            .status();
        if !matches!(status, Ok(s) if s.success()) {
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        let through_junction = link.join(TRANSFER_HISTORY_FILE_NAME);
        assert_eq!(
            load(&through_junction).state,
            TransferHistoryLoadState::ReparsePoint
        );
        assert_eq!(
            load_strict(&through_junction),
            Err(TransferHistoryError::ReparsePoint)
        );

        let _ = Command::new("cmd")
            .args(["/C", "rmdir", &link.to_string_lossy()])
            .status();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
