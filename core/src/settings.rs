//! `settings.json` v1：可同步白名单设置规范存储（Phase 1a）。
//!
//! 仅承载 6 项可同步设置白名单：
//! - `theme`
//! - `cursor_highlight`
//! - `terminal_cursor_blink`
//! - `transfer_verify_sha256`
//! - `transfer_history_retention_days`
//! - `transfer_history_retention_count`
//!
//! - 严格 `serde_json::Value` 顶层对象探测：仅精确无符号整数 `1` 可读写；
//!   缺失 `"schema_version"` 或非整数/非 `1` 一律拒载为 `UnsupportedVersion`（只读保护，绝不覆写原文件）。
//! - 损坏（非法 JSON / 非顶层对象 / 字段域非法）进入 `Corrupt` 态，绝不静默覆盖；
//!   `reset_corrupt_with_backup` 先生成 `.bak-corrupt-*` 再写回默认 v1 且强制置 `legacy_migrated = true`。
//! - 原子写复用 `credentials::write_atomic`；读写前均经 `fs_guard` 校验重解析点与祖先目录。
//! - 错误枚举均为固定短语，严禁回显路径或文件内容。

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::credentials::write_atomic;
use crate::fs_guard::{self, FsGuardError};
use crate::store::{SchemaProbe, format_unsupported_version, probe_schema_version_object};

/// 规范文件名。
pub const SETTINGS_FILE_NAME: &str = "settings.json";
/// 当前规范版本（仅接受精确整数 1）。
pub const SETTINGS_SCHEMA_VERSION: u32 = 1;
/// 文件大小硬上限（64 KiB）。
pub const MAX_SETTINGS_FILE_BYTES: u64 = 64 * 1024;
/// 损坏重置备份标签。
const CORRUPT_BACKUP_TAG: &str = "corrupt";
const CORRUPT_ALLOWED_TAGS: &[&str] = &[CORRUPT_BACKUP_TAG];

/// 传输历史保留天数域边界与默认值。
pub const MIN_TRANSFER_HISTORY_RETENTION_DAYS: u32 = 1;
pub const MAX_TRANSFER_HISTORY_RETENTION_DAYS: u32 = 3_650;
pub const DEFAULT_TRANSFER_HISTORY_RETENTION_DAYS: u32 = 30;

/// 传输历史保留条数域边界与默认值。
pub const MIN_TRANSFER_HISTORY_RETENTION_COUNT: u32 = 1;
pub const MAX_TRANSFER_HISTORY_RETENTION_COUNT: u32 = 5_000;
pub const DEFAULT_TRANSFER_HISTORY_RETENTION_COUNT: u32 = 200;

/// 精确 6 项可同步白名单设置键。
pub const SYNCABLE_SETTING_KEYS: &[&str] = &[
    "theme",
    "cursor_highlight",
    "terminal_cursor_blink",
    "transfer_verify_sha256",
    "transfer_history_retention_days",
    "transfer_history_retention_count",
];

/// 将可同步设置键映射为稳定 `RecordId`（`setting:<key>`）；非白名单一律返回 `None`。
pub fn stable_setting_record_id(key: &str) -> Option<String> {
    if SYNCABLE_SETTING_KEYS.contains(&key) {
        Some(format!("setting:{key}"))
    } else {
        None
    }
}

/// 主题设置枚举。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeSetting {
    #[default]
    Dark,
    Light,
}

/// 6 项可同步设置白名单值。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettingsValues {
    pub theme: ThemeSetting,
    pub cursor_highlight: bool,
    pub terminal_cursor_blink: bool,
    pub transfer_verify_sha256: bool,
    pub transfer_history_retention_days: u32,
    pub transfer_history_retention_count: u32,
}

impl Default for SettingsValues {
    fn default() -> Self {
        Self {
            theme: ThemeSetting::Dark,
            cursor_highlight: true,
            terminal_cursor_blink: true,
            transfer_verify_sha256: false,
            transfer_history_retention_days: DEFAULT_TRANSFER_HISTORY_RETENTION_DAYS,
            transfer_history_retention_count: DEFAULT_TRANSFER_HISTORY_RETENTION_COUNT,
        }
    }
}

impl SettingsValues {
    /// 校验全部白名单字段域边界。
    pub fn validate(&self) -> Result<(), SettingsError> {
        validate_retention_days(self.transfer_history_retention_days)?;
        validate_retention_count(self.transfer_history_retention_count)?;
        Ok(())
    }
}

fn validate_retention_days(days: u32) -> Result<(), SettingsError> {
    if (MIN_TRANSFER_HISTORY_RETENTION_DAYS..=MAX_TRANSFER_HISTORY_RETENTION_DAYS).contains(&days) {
        Ok(())
    } else {
        Err(SettingsError::InvalidValue)
    }
}

fn validate_retention_count(count: u32) -> Result<(), SettingsError> {
    if (MIN_TRANSFER_HISTORY_RETENTION_COUNT..=MAX_TRANSFER_HISTORY_RETENTION_COUNT)
        .contains(&count)
    {
        Ok(())
    } else {
        Err(SettingsError::InvalidValue)
    }
}

/// `settings.json` v1 落盘结构。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettingsFile {
    pub schema_version: u32,
    pub legacy_migrated: bool,
    pub legacy_migrated_at_unix_ms: Option<u64>,
    #[serde(flatten)]
    pub values: SettingsValues,
    #[serde(default)]
    pub field_updated_at_unix_ms: BTreeMap<String, u64>,
    #[serde(default, flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl Default for SettingsFile {
    fn default() -> Self {
        Self {
            schema_version: SETTINGS_SCHEMA_VERSION,
            legacy_migrated: false,
            legacy_migrated_at_unix_ms: None,
            values: SettingsValues::default(),
            field_updated_at_unix_ms: BTreeMap::new(),
            extra: serde_json::Map::new(),
        }
    }
}

/// 局部更新入参（全空视为 no-op）。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettingsPatch {
    pub theme: Option<ThemeSetting>,
    pub cursor_highlight: Option<bool>,
    pub terminal_cursor_blink: Option<bool>,
    pub transfer_verify_sha256: Option<bool>,
    pub transfer_history_retention_days: Option<u32>,
    pub transfer_history_retention_count: Option<u32>,
}

impl SettingsPatch {
    pub fn is_empty(&self) -> bool {
        self.theme.is_none()
            && self.cursor_highlight.is_none()
            && self.terminal_cursor_blink.is_none()
            && self.transfer_verify_sha256.is_none()
            && self.transfer_history_retention_days.is_none()
            && self.transfer_history_retention_count.is_none()
    }
}

/// 旧版 `localStorage` 一次性迁移入参（字段容错接收，逐项校验）。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SettingsLegacyInput {
    pub theme: Option<serde_json::Value>,
    pub cursor_highlight: Option<serde_json::Value>,
    pub terminal_cursor_blink: Option<serde_json::Value>,
    pub transfer_verify_sha256: Option<serde_json::Value>,
    pub transfer_history_retention_days: Option<serde_json::Value>,
    pub transfer_history_retention_count: Option<serde_json::Value>,
}

/// 一次性迁移结果报告。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SettingsMigrationReport {
    pub migrated: bool,
    pub applied_fields: usize,
    pub skipped_invalid_fields: usize,
    pub file: SettingsFile,
}

/// 加载状态枚举。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingsLoadState {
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
pub struct SettingsLoadResult {
    pub state: SettingsLoadState,
    pub file: SettingsFile,
    pub unsupported_version: Option<String>,
}

/// 设置存储错误（固定短语、零路径与内容回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SettingsError {
    #[error("settings: invalid value")]
    InvalidValue,
    #[error("settings: file is corrupt")]
    Corrupt,
    #[error("settings: schema version unsupported")]
    UnsupportedVersion,
    #[error("settings: file exceeds size limit")]
    PayloadTooLarge,
    #[error("settings: reparse point rejected")]
    ReparsePoint,
    #[error("settings: io error")]
    Io,
}

fn map_fs_guard_error(err: FsGuardError) -> SettingsError {
    match err {
        FsGuardError::ReparsePoint => SettingsError::ReparsePoint,
        _ => SettingsError::Io,
    }
}

fn ensure_path_safe(path: &Path) -> Result<Option<std::fs::Metadata>, SettingsError> {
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

fn load_internal(path: &Path) -> (SettingsLoadResult, Result<Option<SettingsFile>, SettingsError>) {
    let meta = match ensure_path_safe(path) {
        Ok(meta) => meta,
        Err(e) => {
            let state = match e {
                SettingsError::ReparsePoint => SettingsLoadState::ReparsePoint,
                _ => SettingsLoadState::Io,
            };
            return (
                SettingsLoadResult {
                    state,
                    file: SettingsFile::default(),
                    unsupported_version: None,
                },
                Err(e),
            );
        }
    };
    let Some(meta) = meta else {
        return (
            SettingsLoadResult {
                state: SettingsLoadState::Missing,
                file: SettingsFile::default(),
                unsupported_version: None,
            },
            Ok(None),
        );
    };
    if meta.len() > MAX_SETTINGS_FILE_BYTES {
        return (
            SettingsLoadResult {
                state: SettingsLoadState::PayloadTooLarge,
                file: SettingsFile::default(),
                unsupported_version: None,
            },
            Err(SettingsError::PayloadTooLarge),
        );
    }
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return (
                SettingsLoadResult {
                    state: SettingsLoadState::Missing,
                    file: SettingsFile::default(),
                    unsupported_version: None,
                },
                Ok(None),
            );
        }
        Err(_) => {
            return (
                SettingsLoadResult {
                    state: SettingsLoadState::Io,
                    file: SettingsFile::default(),
                    unsupported_version: None,
                },
                Err(SettingsError::Io),
            );
        }
    };
    if bytes.len() as u64 > MAX_SETTINGS_FILE_BYTES {
        return (
            SettingsLoadResult {
                state: SettingsLoadState::PayloadTooLarge,
                file: SettingsFile::default(),
                unsupported_version: None,
            },
            Err(SettingsError::PayloadTooLarge),
        );
    }

    match probe_schema_version_object(&bytes, &[u64::from(SETTINGS_SCHEMA_VERSION)]) {
        Ok(SchemaProbe::Supported(_)) => {}
        Ok(SchemaProbe::Missing) => {
            return (
                SettingsLoadResult {
                    state: SettingsLoadState::UnsupportedVersion,
                    file: SettingsFile::default(),
                    unsupported_version: Some(String::from("missing")),
                },
                Err(SettingsError::UnsupportedVersion),
            );
        }
        Ok(SchemaProbe::Unsupported(raw)) => {
            return (
                SettingsLoadResult {
                    state: SettingsLoadState::UnsupportedVersion,
                    file: SettingsFile::default(),
                    unsupported_version: Some(format_unsupported_version(&raw)),
                },
                Err(SettingsError::UnsupportedVersion),
            );
        }
        Err(_) => {
            return (
                SettingsLoadResult {
                    state: SettingsLoadState::Corrupt,
                    file: SettingsFile::default(),
                    unsupported_version: None,
                },
                Err(SettingsError::Corrupt),
            );
        }
    }

    let file: SettingsFile = match serde_json::from_slice(&bytes) {
        Ok(f) => f,
        Err(_) => {
            return (
                SettingsLoadResult {
                    state: SettingsLoadState::Corrupt,
                    file: SettingsFile::default(),
                    unsupported_version: None,
                },
                Err(SettingsError::Corrupt),
            );
        }
    };
    if file.values.validate().is_err() {
        return (
            SettingsLoadResult {
                state: SettingsLoadState::Corrupt,
                file: SettingsFile::default(),
                unsupported_version: None,
            },
            Err(SettingsError::Corrupt),
        );
    }
    (
        SettingsLoadResult {
            state: SettingsLoadState::Ok,
            file: file.clone(),
            unsupported_version: None,
        },
        Ok(Some(file)),
    )
}

/// 读取 `settings.json` 并返回结构化状态（绝不自动创建或覆写文件）。
pub fn load(path: &Path) -> SettingsLoadResult {
    load_internal(path).0
}

/// 严格读取 `settings.json`；文件不存在返回 `Ok(None)`。
pub fn load_strict(path: &Path) -> Result<Option<SettingsFile>, SettingsError> {
    load_internal(path).1
}

/// 校验并原子保存 `settings.json` v1（仅模块内部调用）。
pub(crate) fn save(path: &Path, file: &SettingsFile) -> Result<(), SettingsError> {
    if file.schema_version != SETTINGS_SCHEMA_VERSION {
        return Err(SettingsError::UnsupportedVersion);
    }
    file.values.validate()?;
    ensure_path_safe(path)?;
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|_| SettingsError::Io)?;
        fs_guard::ensure_no_reparse_ancestors(parent).map_err(map_fs_guard_error)?;
    }
    let json = serde_json::to_vec_pretty(file).map_err(|_| SettingsError::InvalidValue)?;
    if json.len() as u64 > MAX_SETTINGS_FILE_BYTES {
        return Err(SettingsError::PayloadTooLarge);
    }
    write_atomic(path, &json).map_err(|_| SettingsError::Io)
}

/// 局部更新白名单字段并原子落盘（`Corrupt` / `UnsupportedVersion` 态拒写）。
pub fn patch(
    path: &Path,
    patch: &SettingsPatch,
    now_unix_ms: u64,
) -> Result<SettingsFile, SettingsError> {
    let mut file = load_strict(path)?.unwrap_or_default();
    if patch.is_empty() {
        return Ok(file);
    }
    if let Some(days) = patch.transfer_history_retention_days {
        validate_retention_days(days)?;
    }
    if let Some(count) = patch.transfer_history_retention_count {
        validate_retention_count(count)?;
    }

    if let Some(theme) = patch.theme {
        file.values.theme = theme;
        file.field_updated_at_unix_ms
            .insert(String::from("theme"), now_unix_ms);
    }
    if let Some(v) = patch.cursor_highlight {
        file.values.cursor_highlight = v;
        file.field_updated_at_unix_ms
            .insert(String::from("cursor_highlight"), now_unix_ms);
    }
    if let Some(v) = patch.terminal_cursor_blink {
        file.values.terminal_cursor_blink = v;
        file.field_updated_at_unix_ms
            .insert(String::from("terminal_cursor_blink"), now_unix_ms);
    }
    if let Some(v) = patch.transfer_verify_sha256 {
        file.values.transfer_verify_sha256 = v;
        file.field_updated_at_unix_ms
            .insert(String::from("transfer_verify_sha256"), now_unix_ms);
    }
    if let Some(days) = patch.transfer_history_retention_days {
        file.values.transfer_history_retention_days = days;
        file.field_updated_at_unix_ms
            .insert(String::from("transfer_history_retention_days"), now_unix_ms);
    }
    if let Some(count) = patch.transfer_history_retention_count {
        file.values.transfer_history_retention_count = count;
        file.field_updated_at_unix_ms
            .insert(String::from("transfer_history_retention_count"), now_unix_ms);
    }
    save(path, &file)?;
    Ok(file)
}

fn parse_legacy_theme(v: &serde_json::Value) -> Option<ThemeSetting> {
    match v.as_str()? {
        "dark" => Some(ThemeSetting::Dark),
        "light" => Some(ThemeSetting::Light),
        _ => None,
    }
}

fn parse_legacy_u32_in_range(v: &serde_json::Value, min: u32, max: u32) -> Option<u32> {
    let n = v.as_u64()?;
    let n_u32 = u32::try_from(n).ok()?;
    if (min..=max).contains(&n_u32) {
        Some(n_u32)
    } else {
        None
    }
}

/// 幂等执行旧版 `localStorage → settings.json` 一次性迁移。
///
/// - 若 `legacy_migrated == true`：直接返回当前 Rust 值，绝不覆写；
/// - 若某字段已在 `field_updated_at_unix_ms` 中存在：保留 Rust 较新值；
/// - 部分非法旧字段仅跳过该字段，不阻断其余合法字段迁移。
pub fn migrate_from_legacy(
    path: &Path,
    legacy: &SettingsLegacyInput,
    now_unix_ms: u64,
) -> Result<SettingsMigrationReport, SettingsError> {
    let mut file = load_strict(path)?.unwrap_or_default();
    if file.legacy_migrated {
        return Ok(SettingsMigrationReport {
            migrated: false,
            applied_fields: 0,
            skipped_invalid_fields: 0,
            file,
        });
    }

    let mut applied = 0usize;
    let mut skipped = 0usize;
    let defaults = SettingsValues::default();

    if let Some(raw) = &legacy.theme
        && !file.field_updated_at_unix_ms.contains_key("theme")
    {
        match parse_legacy_theme(raw) {
            Some(v) => {
                file.values.theme = v;
                // 仅当迁移值不同于默认值时写入时间戳，以便同步层区分“迁移默认值”与“用户显式改回默认值”。
                if v != defaults.theme {
                    file.field_updated_at_unix_ms
                        .insert(String::from("theme"), now_unix_ms);
                }
                applied += 1;
            }
            None => skipped += 1,
        }
    }
    if let Some(raw) = &legacy.cursor_highlight
        && !file
            .field_updated_at_unix_ms
            .contains_key("cursor_highlight")
    {
        match raw.as_bool() {
            Some(v) => {
                file.values.cursor_highlight = v;
                if v != defaults.cursor_highlight {
                    file.field_updated_at_unix_ms
                        .insert(String::from("cursor_highlight"), now_unix_ms);
                }
                applied += 1;
            }
            None => skipped += 1,
        }
    }
    if let Some(raw) = &legacy.terminal_cursor_blink
        && !file
            .field_updated_at_unix_ms
            .contains_key("terminal_cursor_blink")
    {
        match raw.as_bool() {
            Some(v) => {
                file.values.terminal_cursor_blink = v;
                if v != defaults.terminal_cursor_blink {
                    file.field_updated_at_unix_ms
                        .insert(String::from("terminal_cursor_blink"), now_unix_ms);
                }
                applied += 1;
            }
            None => skipped += 1,
        }
    }
    if let Some(raw) = &legacy.transfer_verify_sha256
        && !file
            .field_updated_at_unix_ms
            .contains_key("transfer_verify_sha256")
    {
        match raw.as_bool() {
            Some(v) => {
                file.values.transfer_verify_sha256 = v;
                if v != defaults.transfer_verify_sha256 {
                    file.field_updated_at_unix_ms
                        .insert(String::from("transfer_verify_sha256"), now_unix_ms);
                }
                applied += 1;
            }
            None => skipped += 1,
        }
    }
    if let Some(raw) = &legacy.transfer_history_retention_days
        && !file
            .field_updated_at_unix_ms
            .contains_key("transfer_history_retention_days")
    {
        match parse_legacy_u32_in_range(
            raw,
            MIN_TRANSFER_HISTORY_RETENTION_DAYS,
            MAX_TRANSFER_HISTORY_RETENTION_DAYS,
        ) {
            Some(v) => {
                file.values.transfer_history_retention_days = v;
                if v != defaults.transfer_history_retention_days {
                    file.field_updated_at_unix_ms
                        .insert(String::from("transfer_history_retention_days"), now_unix_ms);
                }
                applied += 1;
            }
            None => skipped += 1,
        }
    }
    if let Some(raw) = &legacy.transfer_history_retention_count
        && !file
            .field_updated_at_unix_ms
            .contains_key("transfer_history_retention_count")
    {
        match parse_legacy_u32_in_range(
            raw,
            MIN_TRANSFER_HISTORY_RETENTION_COUNT,
            MAX_TRANSFER_HISTORY_RETENTION_COUNT,
        ) {
            Some(v) => {
                file.values.transfer_history_retention_count = v;
                if v != defaults.transfer_history_retention_count {
                    file.field_updated_at_unix_ms
                        .insert(String::from("transfer_history_retention_count"), now_unix_ms);
                }
                applied += 1;
            }
            None => skipped += 1,
        }
    }

    file.legacy_migrated = true;
    file.legacy_migrated_at_unix_ms = Some(now_unix_ms);
    save(path, &file)?;

    Ok(SettingsMigrationReport {
        migrated: true,
        applied_fields: applied,
        skipped_invalid_fields: skipped,
        file,
    })
}

/// 仅在 `Corrupt` 态先备份 `.bak-corrupt-*` 再写入默认 v1（且强制置 `legacy_migrated = true`）。
///
/// `UnsupportedVersion` 态拒绝覆盖并返回 `Err(SettingsError::UnsupportedVersion)`。
pub fn reset_corrupt_with_backup(
    path: &Path,
    now_unix_ms: u64,
) -> Result<(SettingsFile, Option<PathBuf>), SettingsError> {
    let loaded = load(path);
    match loaded.state {
        SettingsLoadState::UnsupportedVersion => return Err(SettingsError::UnsupportedVersion),
        SettingsLoadState::ReparsePoint => return Err(SettingsError::ReparsePoint),
        SettingsLoadState::PayloadTooLarge => return Err(SettingsError::PayloadTooLarge),
        SettingsLoadState::Corrupt => {}
        SettingsLoadState::Ok | SettingsLoadState::Missing | SettingsLoadState::Io => {
            return Err(SettingsError::InvalidValue);
        }
    }
    let backup_path =
        fs_guard::ensure_upgrade_backup_copy(path, CORRUPT_BACKUP_TAG, CORRUPT_ALLOWED_TAGS)
            .map_err(map_fs_guard_error)?;
    let file = SettingsFile {
        legacy_migrated: true,
        legacy_migrated_at_unix_ms: Some(now_unix_ms),
        ..SettingsFile::default()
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
            "tk_settings_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn stable_record_id_whitelist_exact_match() {
        for key in [
            "theme",
            "cursor_highlight",
            "terminal_cursor_blink",
            "transfer_verify_sha256",
            "transfer_history_retention_days",
            "transfer_history_retention_count",
        ] {
            assert_eq!(
                stable_setting_record_id(key),
                Some(format!("setting:{key}"))
            );
        }
        for rejected in [
            "fontSize",
            "downloadDir",
            "concurrency",
            "bandwidthKBps",
            "windowClose",
            "updateSettings",
            "sidebar_width",
            "unknown",
            "",
        ] {
            assert_eq!(stable_setting_record_id(rejected), None);
        }
    }

    #[test]
    fn roundtrip_and_domain_validation_and_extra_preservation() {
        let dir = temp_dir("roundtrip");
        let path = dir.join(SETTINGS_FILE_NAME);

        let missing = load(&path);
        assert_eq!(missing.state, SettingsLoadState::Missing);
        assert!(!path.exists(), "load must not create file");

        let mut file = SettingsFile::default();
        file.extra
            .insert(String::from("future_flag"), serde_json::json!({ "k": 1 }));
        save(&path, &file).expect("save ok");

        let updated = patch(
            &path,
            &SettingsPatch {
                theme: Some(ThemeSetting::Light),
                transfer_history_retention_days: Some(90),
                ..Default::default()
            },
            1_700_000_000_100,
        )
        .expect("patch ok");
        assert_eq!(updated.values.theme, ThemeSetting::Light);
        assert_eq!(updated.values.transfer_history_retention_days, 90);
        assert_eq!(
            updated.extra.get("future_flag"),
            Some(&serde_json::json!({ "k": 1 }))
        );
        assert_eq!(
            updated.field_updated_at_unix_ms.get("theme"),
            Some(&1_700_000_000_100)
        );

        // 域边界拒绝。
        for bad in [
            SettingsPatch {
                transfer_history_retention_days: Some(0),
                ..Default::default()
            },
            SettingsPatch {
                transfer_history_retention_days: Some(3_651),
                ..Default::default()
            },
            SettingsPatch {
                transfer_history_retention_count: Some(0),
                ..Default::default()
            },
            SettingsPatch {
                transfer_history_retention_count: Some(5_001),
                ..Default::default()
            },
        ] {
            assert_eq!(
                patch(&path, &bad, 1_700_000_000_200),
                Err(SettingsError::InvalidValue)
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_version_probe_matrix_strict_v1_only() {
        let dir = temp_dir("version_matrix");
        let path = dir.join(SETTINGS_FILE_NAME);
        let cases = [
            serde_json::json!({ "theme": "dark" }), // 缺 schema_version
            serde_json::json!({ "schema_version": 0 }),
            serde_json::json!({ "schema_version": 2 }),
            serde_json::json!({ "schema_version": 99 }),
            serde_json::json!({ "schema_version": "1" }),
            serde_json::json!({ "schema_version": 1.0 }),
            serde_json::json!({ "schema_version": true }),
            serde_json::json!({ "schema_version": null }),
            serde_json::json!({ "schema_version": u64::MAX }),
        ];

        for raw in cases {
            let bytes = serde_json::to_vec(&raw).unwrap();
            std::fs::write(&path, &bytes).unwrap();
            let loaded = load(&path);
            assert_eq!(
                loaded.state,
                SettingsLoadState::UnsupportedVersion,
                "case must be UnsupportedVersion: {raw}"
            );
            assert_eq!(
                patch(
                    &path,
                    &SettingsPatch {
                        cursor_highlight: Some(false),
                        ..Default::default()
                    },
                    10
                ),
                Err(SettingsError::UnsupportedVersion)
            );
            assert_eq!(
                reset_corrupt_with_backup(&path, 10),
                Err(SettingsError::UnsupportedVersion)
            );
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        }

        // 非顶层对象 / 非法 JSON → Corrupt。
        for bad_bytes in [b"[]".as_slice(), b"{broken".as_slice()] {
            std::fs::write(&path, bad_bytes).unwrap();
            assert_eq!(load(&path).state, SettingsLoadState::Corrupt);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrate_idempotent_rust_wins_and_partial_invalid_skipped() {
        let dir = temp_dir("migrate");
        let path = dir.join(SETTINGS_FILE_NAME);

        // 先通过 patch 写入一个 Rust 端较新值（theme = Light）。
        patch(
            &path,
            &SettingsPatch {
                theme: Some(ThemeSetting::Light),
                ..Default::default()
            },
            1_000,
        )
        .unwrap();

        let report = migrate_from_legacy(
            &path,
            &SettingsLegacyInput {
                theme: Some(serde_json::json!("dark")), // 不得覆盖已有 Rust 值
                cursor_highlight: Some(serde_json::json!(false)),
                transfer_history_retention_days: Some(serde_json::json!(99999)), // 非法仅跳过
                transfer_history_retention_count: Some(serde_json::json!(120)),
                ..Default::default()
            },
            2_000,
        )
        .expect("migrate ok");
        assert!(report.migrated);
        assert!(report.file.legacy_migrated);
        assert_eq!(report.file.legacy_migrated_at_unix_ms, Some(2_000));
        assert_eq!(report.file.values.theme, ThemeSetting::Light);
        assert!(!report.file.values.cursor_highlight);
        assert_eq!(report.file.values.transfer_history_retention_days, 30);
        assert_eq!(report.file.values.transfer_history_retention_count, 120);
        assert_eq!(report.skipped_invalid_fields, 1);

        // 二次迁移直接 no-op，不覆盖新值。
        let second = migrate_from_legacy(
            &path,
            &SettingsLegacyInput {
                cursor_highlight: Some(serde_json::json!(true)),
                ..Default::default()
            },
            3_000,
        )
        .expect("second migrate ok");
        assert!(!second.migrated);
        assert!(!second.file.values.cursor_highlight);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reset_corrupt_creates_backup_and_sets_legacy_migrated_true() {
        let dir = temp_dir("reset_corrupt");
        let path = dir.join(SETTINGS_FILE_NAME);
        std::fs::write(&path, b"{not valid json").unwrap();

        let (file, backup_path) = reset_corrupt_with_backup(&path, 5_000).expect("reset ok");
        let bak = backup_path.expect("backup created");
        assert!(bak
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("settings.json.bak-corrupt-"));
        assert_eq!(std::fs::read(&bak).unwrap(), b"{not valid json");
        assert!(file.legacy_migrated, "reset must prevent legacy resurrection");
        assert_eq!(file.legacy_migrated_at_unix_ms, Some(5_000));
        assert_eq!(file.schema_version, SETTINGS_SCHEMA_VERSION);

        let reloaded = load(&path);
        assert_eq!(reloaded.state, SettingsLoadState::Ok);
        assert!(reloaded.file.legacy_migrated);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_returns_payload_too_large_over_64kib() {
        let dir = temp_dir("too_large");
        let path = dir.join(SETTINGS_FILE_NAME);
        let oversized = vec![b' '; (MAX_SETTINGS_FILE_BYTES as usize) + 1];
        std::fs::write(&path, oversized).unwrap();

        assert_eq!(load(&path).state, SettingsLoadState::PayloadTooLarge);
        assert_eq!(load_strict(&path), Err(SettingsError::PayloadTooLarge));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn load_returns_reparse_point_for_junction_ancestor() {
        use std::process::Command;

        let dir = temp_dir("junction_load");
        let real_root = dir.join("real");
        std::fs::create_dir_all(&real_root).unwrap();
        std::fs::write(real_root.join(SETTINGS_FILE_NAME), b"{}").unwrap();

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

        let through_junction = link.join(SETTINGS_FILE_NAME);
        assert_eq!(
            load(&through_junction).state,
            SettingsLoadState::ReparsePoint
        );
        assert_eq!(
            load_strict(&through_junction),
            Err(SettingsError::ReparsePoint)
        );

        let _ = Command::new("cmd")
            .args(["/C", "rmdir", &link.to_string_lossy()])
            .status();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
