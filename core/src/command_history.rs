//! `command_history.json` v1：命令历史规范存储（Phase 1a）。
//!
//! 高影响隐私边界：
//! - 默认 **`enabled: false`、`sync_enabled: false`**；
//! - `is_sensitive == true` 或命中敏感模式（`password=`、`token=`、`sshpass -p`、`curl -u`、
//!   `://user:pass@`、`-----begin `、`export .*key=` 等，忽略大小写）一律跳过不落盘；
//! - 手写 `fmt::Debug` 脱敏 `command` 正文（`<redacted len=N>`）；错误枚举固定短语、零正文/路径回显；
//! - 严格 `serde_json::Value` 顶层对象探测：仅精确整数 `1` 可读写；
//!   缺失 `"schema_version"` 或非整数/非 `1` 一律拒载为 `UnsupportedVersion`。

use std::collections::HashSet;
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::credential_target::is_forbidden_target_char;
use crate::credentials::write_atomic;
use crate::fs_guard::{self, FsGuardError};
use crate::store::{SchemaProbe, format_unsupported_version, probe_schema_version_object};

/// 规范文件名。
pub const COMMAND_HISTORY_FILE_NAME: &str = "command_history.json";
/// 当前规范版本（仅接受精确整数 1）。
pub const COMMAND_HISTORY_SCHEMA_VERSION: u32 = 1;
/// 文件大小硬上限（8 MiB）。
pub const MAX_COMMAND_HISTORY_FILE_BYTES: u64 = 8 * 1024 * 1024;
/// 默认最大条数与域边界。
pub const DEFAULT_COMMAND_HISTORY_MAX_ENTRIES: u32 = 500;
pub const MIN_COMMAND_HISTORY_MAX_ENTRIES: u32 = 10;
pub const MAX_COMMAND_HISTORY_MAX_ENTRIES_LIMIT: u32 = 5_000;
/// 默认保留天数与域边界。
pub const DEFAULT_COMMAND_HISTORY_RETENTION_DAYS: u32 = 30;
pub const MIN_COMMAND_HISTORY_RETENTION_DAYS: u32 = 1;
pub const MAX_COMMAND_HISTORY_RETENTION_DAYS_LIMIT: u32 = 365;
/// 单条命令最大字符数（Unicode chars）。
pub const MAX_COMMAND_TEXT_CHARS: usize = 2_048;
/// 墓碑上限。
pub const MAX_COMMAND_TOMBSTONES: usize = 10_000;
/// 一天毫秒数。
const DAY_MS: u64 = 86_400_000;
/// 损坏重置备份标签。
const CORRUPT_BACKUP_TAG: &str = "corrupt";
const CORRUPT_ALLOWED_TAGS: &[&str] = &[CORRUPT_BACKUP_TAG];

/// 命令历史配置。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandHistoryConfig {
    pub enabled: bool,
    pub sync_enabled: bool,
    pub retention_days: u32,
    pub max_entries: u32,
}

impl Default for CommandHistoryConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            sync_enabled: false,
            retention_days: DEFAULT_COMMAND_HISTORY_RETENTION_DAYS,
            max_entries: DEFAULT_COMMAND_HISTORY_MAX_ENTRIES,
        }
    }
}

impl CommandHistoryConfig {
    pub fn validate(&self) -> Result<(), CommandHistoryError> {
        if !(MIN_COMMAND_HISTORY_RETENTION_DAYS..=MAX_COMMAND_HISTORY_RETENTION_DAYS_LIMIT)
            .contains(&self.retention_days)
        {
            return Err(CommandHistoryError::InvalidValue);
        }
        if !(MIN_COMMAND_HISTORY_MAX_ENTRIES..=MAX_COMMAND_HISTORY_MAX_ENTRIES_LIMIT)
            .contains(&self.max_entries)
        {
            return Err(CommandHistoryError::InvalidValue);
        }
        Ok(())
    }
}

/// 命令来源类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandSourceKind {
    Ssh,
    Local,
    QuickCommand,
}

/// 单条命令历史记录（`Debug` 脱敏命令正文）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandHistoryEntry {
    pub id: Uuid,
    pub bookmark_id: Option<Uuid>,
    pub command: String,
    pub created_at_unix_ms: u64,
    pub source_kind: CommandSourceKind,
}

impl fmt::Debug for CommandHistoryEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CommandHistoryEntry")
            .field("id", &self.id)
            .field("bookmark_id", &self.bookmark_id)
            .field("command", &format!("<redacted len={}>", self.command.len()))
            .field("created_at_unix_ms", &self.created_at_unix_ms)
            .field("source_kind", &self.source_kind)
            .finish()
    }
}

/// 命令历史删除墓碑。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandHistoryTombstone {
    pub id: Uuid,
    pub deleted_at_unix_ms: u64,
}

/// `command_history.json` v1 落盘结构。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandHistoryFile {
    pub schema_version: u32,
    pub config: CommandHistoryConfig,
    pub cleared_at_unix_ms: Option<u64>,
    #[serde(default)]
    pub entries: Vec<CommandHistoryEntry>,
    #[serde(default)]
    pub tombstones: Vec<CommandHistoryTombstone>,
    #[serde(default, flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl Default for CommandHistoryFile {
    fn default() -> Self {
        Self {
            schema_version: COMMAND_HISTORY_SCHEMA_VERSION,
            config: CommandHistoryConfig::default(),
            cleared_at_unix_ms: None,
            entries: Vec::new(),
            tombstones: Vec::new(),
            extra: serde_json::Map::new(),
        }
    }
}

/// 追加命令结果。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", content = "entry", rename_all = "snake_case")]
pub enum AppendOutcome {
    Recorded(CommandHistoryEntry),
    Disabled,
    SkippedSensitive,
    SkippedRedacted,
    SkippedBeforeClear,
    Invalid,
}

/// 加载状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandHistoryLoadState {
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
pub struct CommandHistoryLoadResult {
    pub state: CommandHistoryLoadState,
    pub file: CommandHistoryFile,
    pub unsupported_version: Option<String>,
}

/// 命令历史存储错误（固定短语、零正文与路径回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum CommandHistoryError {
    #[error("command history: invalid value")]
    InvalidValue,
    #[error("command history: file is corrupt")]
    Corrupt,
    #[error("command history: schema version unsupported")]
    UnsupportedVersion,
    #[error("command history: payload too large")]
    PayloadTooLarge,
    #[error("command history: reparse point rejected")]
    ReparsePoint,
    #[error("command history: io error")]
    Io,
}

/// 将命令按 shell 分隔符（`;`、`&&`、`||`、`|`、`\n`、`\r`、`(`、`)`）拆分为命令段与 token。
/// 纯确定性线性扫描、尊重单双引号、零正则依赖。
fn split_command_segments(cmd: &str) -> Vec<Vec<String>> {
    let mut segments = Vec::new();
    let mut current_seg = Vec::new();
    let mut current_tok = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut chars = cmd.chars().peekable();

    let flush_tok = |seg: &mut Vec<String>, tok: &mut String| {
        if !tok.is_empty() {
            seg.push(std::mem::take(tok));
        }
    };
    let flush_seg = |segs: &mut Vec<Vec<String>>, seg: &mut Vec<String>| {
        if !seg.is_empty() {
            segs.push(std::mem::take(seg));
        }
    };

    while let Some(c) = chars.next() {
        if in_single {
            if c == '\'' {
                in_single = false;
            } else {
                current_tok.push(c);
            }
            continue;
        }
        if in_double {
            if c == '"' {
                in_double = false;
            } else if c == '\\'
                && matches!(chars.peek(), Some('"' | '\\' | '$' | '`'))
            {
                if let Some(next) = chars.next() {
                    current_tok.push(next);
                }
            } else {
                current_tok.push(c);
            }
            continue;
        }
        match c {
            '\'' => in_single = true,
            '"' => in_double = true,
            '\\' => {
                if let Some(&next) = chars.peek() {
                    if matches!(next, ' ' | '\t' | '\'' | '"' | ';' | '&' | '|' | '(' | ')') {
                        current_tok.push(chars.next().unwrap());
                    } else {
                        current_tok.push(c);
                    }
                } else {
                    current_tok.push(c);
                }
            }
            ';' | '&' | '|' | '\n' | '\r' | '(' | ')' => {
                flush_tok(&mut current_seg, &mut current_tok);
                flush_seg(&mut segments, &mut current_seg);
            }
            ' ' | '\t' => {
                flush_tok(&mut current_seg, &mut current_tok);
            }
            _ => current_tok.push(c),
        }
    }
    flush_tok(&mut current_seg, &mut current_tok);
    flush_seg(&mut segments, &mut current_seg);
    segments
}

/// 判断 token 是否为前导环境变量赋值（如 `VAR=1`）。
fn is_env_assignment(token: &str) -> bool {
    let Some(eq_pos) = token.find('=') else {
        return false;
    };
    if eq_pos == 0 {
        return false;
    }
    let name = &token[..eq_pos];
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 提取命令 basename（支持 `/usr/bin/curl`、`C:\...\curl.exe`），转小写。
fn normalize_command_name(token: &str) -> String {
    let base = token.rsplit(['/', '\\']).next().unwrap_or(token);
    let lower = base.to_ascii_lowercase();
    lower.strip_suffix(".exe").unwrap_or(&lower).to_owned()
}

/// 在 `curl` 命令段内精确检查是否携带 `-u`、`--user`、`--user=...` 或短选项组含 `u`。
fn curl_args_contain_user_flag(args: &[String]) -> bool {
    // 已知带值短选项（POSIX getopt 语义下，该字符后的内容为选项参数而非后续标志）。
    const VALUE_SHORT_OPTS: &[char] = &[
        'o', 'd', 'H', 'A', 'e', 'c', 'b', 'w', 'F', 'T', 'X', 'r', 'x', 'E', 'K', 'C', 'D', 'm',
        't', 'U', 'y', 'Y', 'z',
    ];
    for arg in args {
        if arg == "--" {
            break;
        }
        if arg == "--user" || arg.starts_with("--user=") {
            return true;
        }
        if arg.starts_with("--") || !arg.starts_with('-') || arg.len() == 1 {
            continue;
        }
        for ch in arg[1..].chars() {
            if ch == 'u' {
                return true;
            }
            if VALUE_SHORT_OPTS.contains(&ch) {
                break;
            }
        }
    }
    false
}

/// 在 `sshpass` 命令段内精确检查是否携带 `-p`、`-p<secret>` 或独立短选项组含小写 `p`。
fn sshpass_args_contain_password_flag(args: &[String]) -> bool {
    // `sshpass` 带值短选项（大写 `-P` 为 prompt，非密码）。
    const VALUE_SHORT_OPTS: &[char] = &['f', 'd', 'P'];
    for arg in args {
        if arg == "--" {
            break;
        }
        if arg.starts_with("--") || !arg.starts_with('-') || arg.len() == 1 {
            continue;
        }
        for ch in arg[1..].chars() {
            if ch == 'p' {
                return true;
            }
            if VALUE_SHORT_OPTS.contains(&ch) {
                break;
            }
        }
    }
    false
}

/// 判定命令中是否出现 `://user:pass@` 内嵌凭据 URL。
fn contains_url_userinfo_credentials(s: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = s[start..].find("://") {
        let rest = &s[start + pos + 3..];
        let authority_end = rest
            .find(|c: char| c == '/' || c == '?' || c == '#' || c.is_whitespace())
            .unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        if let Some(at_pos) = authority.find('@') {
            let userinfo = &authority[..at_pos];
            if let Some(colon_pos) = userinfo.find(':')
                && colon_pos > 0
                && colon_pos + 1 < userinfo.len()
            {
                return true;
            }
        }
        start += pos + 3;
    }
    false
}

/// 判定单个命令段内是否匹配 `export ...*key=`（跨分隔符自动重置，忽略大小写）。
fn segment_has_export_key_assignment(tokens: &[String]) -> bool {
    let mut saw_export = false;
    for token in tokens {
        if !saw_export {
            if token.eq_ignore_ascii_case("export") {
                saw_export = true;
            }
            continue;
        }
        if let Some(eq_pos) = token.find('=') {
            let name = token[..eq_pos].to_ascii_lowercase();
            if name.ends_with("key") {
                return true;
            }
        }
    }
    false
}

/// 判定命令文本是否命中常见敏感口令/令牌/私钥模式（忽略大小写，确定性线性扫描）。
pub fn is_sensitive_command(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    const FIXED_PATTERNS: &[&str] = &[
        "password=",
        "passwd=",
        "token=",
        "secret=",
        "api_key=",
        "authorization:",
        "-----begin ",
        "aws_secret_access_key",
        "pgpassword=",
        "mysql_pwd=",
        "x-api-key:",
    ];
    if FIXED_PATTERNS.iter().any(|p| lower.contains(p)) {
        return true;
    }
    if contains_url_userinfo_credentials(&lower) {
        return true;
    }
    for segment in split_command_segments(cmd) {
        if segment_has_export_key_assignment(&segment) {
            return true;
        }
        // 跳过前导 ENV=val 赋值，定位精确命令名。
        let mut idx = 0;
        while idx < segment.len() && is_env_assignment(&segment[idx]) {
            idx += 1;
        }
        if idx >= segment.len() {
            continue;
        }
        let cmd_name = normalize_command_name(&segment[idx]);
        let args = &segment[idx + 1..];
        if (cmd_name == "curl" && curl_args_contain_user_flag(args))
            || (cmd_name == "sshpass" && sshpass_args_contain_password_flag(args))
        {
            return true;
        }
    }
    false
}

fn map_fs_guard_error(err: FsGuardError) -> CommandHistoryError {
    match err {
        FsGuardError::ReparsePoint => CommandHistoryError::ReparsePoint,
        _ => CommandHistoryError::Io,
    }
}

fn ensure_path_safe(path: &Path) -> Result<Option<std::fs::Metadata>, CommandHistoryError> {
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

fn prune_tombstones(file: &mut CommandHistoryFile) {
    if let Some(cleared) = file.cleared_at_unix_ms {
        file.tombstones
            .retain(|t| t.deleted_at_unix_ms > cleared);
    }
    file.tombstones
        .sort_by_key(|a| std::cmp::Reverse(a.deleted_at_unix_ms));
    let mut seen = HashSet::with_capacity(file.tombstones.len());
    file.tombstones.retain(|t| seen.insert(t.id));
    if file.tombstones.len() > MAX_COMMAND_TOMBSTONES {
        file.tombstones.truncate(MAX_COMMAND_TOMBSTONES);
    }
}

fn prune_in_place(file: &mut CommandHistoryFile, now_unix_ms: u64) {
    let cutoff =
        now_unix_ms.saturating_sub(u64::from(file.config.retention_days).saturating_mul(DAY_MS));
    file.entries.retain(|e| e.created_at_unix_ms >= cutoff);
    file.entries
        .sort_by_key(|a| std::cmp::Reverse(a.created_at_unix_ms));
    let max_entries = file.config.max_entries as usize;
    if file.entries.len() > max_entries {
        file.entries.truncate(max_entries);
    }
    prune_tombstones(file);
}

fn validate_cleaned_command(command: &str) -> Result<String, ()> {
    let cleaned = command.trim_matches(|c| c == '\r' || c == '\n').trim();
    if cleaned.is_empty() {
        return Err(());
    }
    if cleaned.chars().count() > MAX_COMMAND_TEXT_CHARS {
        return Err(());
    }
    if cleaned.chars().any(is_forbidden_target_char) {
        return Err(());
    }
    Ok(cleaned.to_owned())
}

fn load_internal(
    path: &Path,
) -> (
    CommandHistoryLoadResult,
    Result<Option<CommandHistoryFile>, CommandHistoryError>,
) {
    let meta = match ensure_path_safe(path) {
        Ok(meta) => meta,
        Err(e) => {
            let state = match e {
                CommandHistoryError::ReparsePoint => CommandHistoryLoadState::ReparsePoint,
                _ => CommandHistoryLoadState::Io,
            };
            return (
                CommandHistoryLoadResult {
                    state,
                    file: CommandHistoryFile::default(),
                    unsupported_version: None,
                },
                Err(e),
            );
        }
    };
    let Some(meta) = meta else {
        return (
            CommandHistoryLoadResult {
                state: CommandHistoryLoadState::Missing,
                file: CommandHistoryFile::default(),
                unsupported_version: None,
            },
            Ok(None),
        );
    };
    if meta.len() > MAX_COMMAND_HISTORY_FILE_BYTES {
        return (
            CommandHistoryLoadResult {
                state: CommandHistoryLoadState::PayloadTooLarge,
                file: CommandHistoryFile::default(),
                unsupported_version: None,
            },
            Err(CommandHistoryError::PayloadTooLarge),
        );
    }
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return (
                CommandHistoryLoadResult {
                    state: CommandHistoryLoadState::Missing,
                    file: CommandHistoryFile::default(),
                    unsupported_version: None,
                },
                Ok(None),
            );
        }
        Err(_) => {
            return (
                CommandHistoryLoadResult {
                    state: CommandHistoryLoadState::Io,
                    file: CommandHistoryFile::default(),
                    unsupported_version: None,
                },
                Err(CommandHistoryError::Io),
            );
        }
    };
    if bytes.len() as u64 > MAX_COMMAND_HISTORY_FILE_BYTES {
        return (
            CommandHistoryLoadResult {
                state: CommandHistoryLoadState::PayloadTooLarge,
                file: CommandHistoryFile::default(),
                unsupported_version: None,
            },
            Err(CommandHistoryError::PayloadTooLarge),
        );
    }

    match probe_schema_version_object(&bytes, &[u64::from(COMMAND_HISTORY_SCHEMA_VERSION)]) {
        Ok(SchemaProbe::Supported(_)) => {}
        Ok(SchemaProbe::Missing) => {
            return (
                CommandHistoryLoadResult {
                    state: CommandHistoryLoadState::UnsupportedVersion,
                    file: CommandHistoryFile::default(),
                    unsupported_version: Some(String::from("missing")),
                },
                Err(CommandHistoryError::UnsupportedVersion),
            );
        }
        Ok(SchemaProbe::Unsupported(raw)) => {
            return (
                CommandHistoryLoadResult {
                    state: CommandHistoryLoadState::UnsupportedVersion,
                    file: CommandHistoryFile::default(),
                    unsupported_version: Some(format_unsupported_version(&raw)),
                },
                Err(CommandHistoryError::UnsupportedVersion),
            );
        }
        Err(_) => {
            return (
                CommandHistoryLoadResult {
                    state: CommandHistoryLoadState::Corrupt,
                    file: CommandHistoryFile::default(),
                    unsupported_version: None,
                },
                Err(CommandHistoryError::Corrupt),
            );
        }
    }

    let file: CommandHistoryFile = match serde_json::from_slice(&bytes) {
        Ok(f) => f,
        Err(_) => {
            return (
                CommandHistoryLoadResult {
                    state: CommandHistoryLoadState::Corrupt,
                    file: CommandHistoryFile::default(),
                    unsupported_version: None,
                },
                Err(CommandHistoryError::Corrupt),
            );
        }
    };
    if file.config.validate().is_err()
        || file
            .entries
            .iter()
            .any(|e| validate_cleaned_command(&e.command).is_err())
    {
        return (
            CommandHistoryLoadResult {
                state: CommandHistoryLoadState::Corrupt,
                file: CommandHistoryFile::default(),
                unsupported_version: None,
            },
            Err(CommandHistoryError::Corrupt),
        );
    }

    (
        CommandHistoryLoadResult {
            state: CommandHistoryLoadState::Ok,
            file: file.clone(),
            unsupported_version: None,
        },
        Ok(Some(file)),
    )
}

/// 读取 `command_history.json` 并返回结构化状态（绝不自动创建或覆写文件）。
pub fn load(path: &Path) -> CommandHistoryLoadResult {
    load_internal(path).0
}

/// 严格读取 `command_history.json`；缺失返回 `Ok(None)`。
pub fn load_strict(path: &Path) -> Result<Option<CommandHistoryFile>, CommandHistoryError> {
    load_internal(path).1
}

/// 校验并原子保存 `command_history.json` v1（仅模块内部调用）。
pub(crate) fn save(path: &Path, file: &CommandHistoryFile) -> Result<(), CommandHistoryError> {
    if file.schema_version != COMMAND_HISTORY_SCHEMA_VERSION {
        return Err(CommandHistoryError::UnsupportedVersion);
    }
    file.config.validate()?;
    for e in &file.entries {
        validate_cleaned_command(&e.command).map_err(|()| CommandHistoryError::InvalidValue)?;
    }
    ensure_path_safe(path)?;
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|_| CommandHistoryError::Io)?;
        fs_guard::ensure_no_reparse_ancestors(parent).map_err(map_fs_guard_error)?;
    }
    let json = serde_json::to_vec(file).map_err(|_| CommandHistoryError::InvalidValue)?;
    if json.len() as u64 > MAX_COMMAND_HISTORY_FILE_BYTES {
        return Err(CommandHistoryError::PayloadTooLarge);
    }
    write_atomic(path, &json).map_err(|_| CommandHistoryError::Io)
}

/// 更新配置并立即按新 `retention_days` / `max_entries` 裁剪落盘。
pub fn set_config(
    path: &Path,
    config: CommandHistoryConfig,
    now_unix_ms: u64,
) -> Result<CommandHistoryFile, CommandHistoryError> {
    config.validate()?;
    let mut file = load_strict(path)?.unwrap_or_default();
    file.config = config;
    prune_in_place(&mut file, now_unix_ms);
    save(path, &file)?;
    Ok(file)
}

/// 受控追加命令历史记录（默认关闭或命中敏感模式时不落盘）。
pub fn append(
    path: &Path,
    bookmark_id: Option<Uuid>,
    command: &str,
    source_kind: CommandSourceKind,
    is_sensitive: bool,
    now_unix_ms: u64,
) -> Result<AppendOutcome, CommandHistoryError> {
    let mut file = load_strict(path)?.unwrap_or_default();
    if !file.config.enabled {
        return Ok(AppendOutcome::Disabled);
    }
    if is_sensitive {
        return Ok(AppendOutcome::SkippedSensitive);
    }
    if let Some(cleared) = file.cleared_at_unix_ms
        && now_unix_ms <= cleared
    {
        return Ok(AppendOutcome::SkippedBeforeClear);
    }
    let Ok(cleaned) = validate_cleaned_command(command) else {
        return Ok(AppendOutcome::Invalid);
    };
    if is_sensitive_command(&cleaned) {
        return Ok(AppendOutcome::SkippedRedacted);
    }
    let entry = CommandHistoryEntry {
        id: Uuid::new_v4(),
        bookmark_id,
        command: cleaned,
        created_at_unix_ms: now_unix_ms,
        source_kind,
    };
    file.entries.push(entry.clone());
    prune_in_place(&mut file, now_unix_ms);
    save(path, &file)?;
    Ok(AppendOutcome::Recorded(entry))
}

/// 删除单条命令历史记录并写墓碑。
pub fn remove(
    path: &Path,
    id: Uuid,
    now_unix_ms: u64,
) -> Result<CommandHistoryFile, CommandHistoryError> {
    let mut file = load_strict(path)?.unwrap_or_default();
    if let Some(pos) = file.entries.iter().position(|e| e.id == id) {
        file.entries.remove(pos);
        file.tombstones.push(CommandHistoryTombstone {
            id,
            deleted_at_unix_ms: now_unix_ms,
        });
        prune_tombstones(&mut file);
        save(path, &file)?;
    }
    Ok(file)
}

/// 按可选 `bookmark_id` 清除或全局清空（并写墓碑/清空线）。
pub fn clear(
    path: &Path,
    bookmark_id: Option<Uuid>,
    now_unix_ms: u64,
) -> Result<CommandHistoryFile, CommandHistoryError> {
    let mut file = load_strict(path)?.unwrap_or_default();
    match bookmark_id {
        Some(bid) => {
            let mut kept = Vec::with_capacity(file.entries.len());
            let mut removed_any = false;
            for entry in file.entries.drain(..) {
                if entry.bookmark_id == Some(bid) {
                    removed_any = true;
                    file.tombstones.push(CommandHistoryTombstone {
                        id: entry.id,
                        deleted_at_unix_ms: now_unix_ms,
                    });
                } else {
                    kept.push(entry);
                }
            }
            file.entries = kept;
            if removed_any {
                prune_tombstones(&mut file);
                save(path, &file)?;
            }
        }
        None => {
            file.entries.clear();
            file.cleared_at_unix_ms = Some(
                file.cleared_at_unix_ms
                    .map_or(now_unix_ms, |prev| prev.max(now_unix_ms)),
            );
            prune_tombstones(&mut file);
            save(path, &file)?;
        }
    }
    Ok(file)
}

/// 仅在 `Corrupt` 态先备份 `.bak-corrupt-*` 再写默认 v1。
pub fn reset_corrupt_with_backup(
    path: &Path,
    _now_unix_ms: u64,
) -> Result<(CommandHistoryFile, Option<PathBuf>), CommandHistoryError> {
    let loaded = load(path);
    match loaded.state {
        CommandHistoryLoadState::UnsupportedVersion => {
            return Err(CommandHistoryError::UnsupportedVersion);
        }
        CommandHistoryLoadState::ReparsePoint => {
            return Err(CommandHistoryError::ReparsePoint);
        }
        CommandHistoryLoadState::PayloadTooLarge => {
            return Err(CommandHistoryError::PayloadTooLarge);
        }
        CommandHistoryLoadState::Corrupt => {}
        CommandHistoryLoadState::Ok
        | CommandHistoryLoadState::Missing
        | CommandHistoryLoadState::Io => return Err(CommandHistoryError::InvalidValue),
    }
    let backup_path =
        fs_guard::ensure_upgrade_backup_copy(path, CORRUPT_BACKUP_TAG, CORRUPT_ALLOWED_TAGS)
            .map_err(map_fs_guard_error)?;
    let file = CommandHistoryFile::default();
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
            "tk_cmd_hist_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn sensitive_patterns_and_debug_redaction() {
        for sensitive in [
            "mysql -u root --password=supersecret",
            "echo PASSWD=abc",
            "curl -H 'Authorization: Bearer xyz' https://example.com",
            "export TOKEN=123456",
            "app --secret=topsecret",
            "API_KEY=k123 node app.js",
            "-----BEGIN OPENSSH PRIVATE KEY-----",
            "sshpass -p hunter2 ssh user@host",
            "sshpass   -p hunter2 ssh user@host",
            "curl -u admin:pass https://example.com",
            "curl -s -u admin:pass https://example.com",
            "curl -L -X POST --user admin:pass https://example.com",
            "curl -sLu admin:pass https://example.com",
            "curl --user=admin:pass https://example.com",
            "sshpass -v -p secret ssh user@host",
            "sshpass -psecret ssh user@host",
            "/usr/bin/curl -u a:b https://x",
            "VAR=1 curl -u a:b https://x",
            "git clone https://alice:s3cr3t@github.com/org/repo.git",
            "AWS_SECRET_ACCESS_KEY=xyz aws s3 ls",
            "PGPASSWORD=pw psql -U postgres",
            "MYSQL_PWD=pw mysql",
            "curl -H 'X-Api-Key: abc' https://example.com",
            "export MY_SIGNING_KEY=deadbeef",
        ] {
            assert!(
                is_sensitive_command(sensitive),
                "must flag sensitive: {sensitive}"
            );
        }

        for benign in [
            "ls -la /var/log",
            "docker ps",
            "git status",
            "cat https://example.com/index.html",
            "echo hello world",
            "export FOO=1 && echo my_key=2",
            "mycurl -url https://example.com",
            "curl --url https://example.com",
            "curl -s https://example.com",
            "curl -ooutput.txt https://example.com",
            "sshpass --help",
        ] {
            assert!(!is_sensitive_command(benign), "must allow benign: {benign}");
        }

        let entry = CommandHistoryEntry {
            id: Uuid::new_v4(),
            bookmark_id: None,
            command: String::from("echo top-secret-body"),
            created_at_unix_ms: 100,
            source_kind: CommandSourceKind::Ssh,
        };
        let dbg = format!("{entry:?}");
        assert!(!dbg.contains("top-secret-body"), "command body leaked: {dbg}");
        assert!(dbg.contains("<redacted len="));
    }

    #[test]
    fn disabled_by_default_and_skips_sensitive_without_persisting() {
        let dir = temp_dir("disabled_sensitive");
        let path = dir.join(COMMAND_HISTORY_FILE_NAME);
        let now = 100 * 86_400_000;

        // 默认关闭：不落盘。
        let out = append(&path, None, "ls -la", CommandSourceKind::Local, false, now).unwrap();
        assert_eq!(out, AppendOutcome::Disabled);
        assert!(!path.exists());

        // 开启采集。
        set_config(
            &path,
            CommandHistoryConfig {
                enabled: true,
                sync_enabled: false,
                retention_days: 30,
                max_entries: 10,
            },
            now,
        )
        .unwrap();

        // is_sensitive = true -> SkippedSensitive
        assert_eq!(
            append(&path, None, "sudo -S whoami", CommandSourceKind::Ssh, true, now).unwrap(),
            AppendOutcome::SkippedSensitive
        );
        // 命中敏感模式 -> SkippedRedacted
        assert_eq!(
            append(
                &path,
                None,
                "export API_KEY=my-real-secret-token",
                CommandSourceKind::Ssh,
                false,
                now
            )
            .unwrap(),
            AppendOutcome::SkippedRedacted
        );
        // 非法控制字符/超长/空 -> Invalid
        assert_eq!(
            append(&path, None, "   ", CommandSourceKind::Ssh, false, now).unwrap(),
            AppendOutcome::Invalid
        );
        assert_eq!(
            append(&path, None, "ls\u{202E}la", CommandSourceKind::Ssh, false, now).unwrap(),
            AppendOutcome::Invalid
        );
        assert_eq!(
            append(
                &path,
                None,
                &"x".repeat(2_049),
                CommandSourceKind::Ssh,
                false,
                now
            )
            .unwrap(),
            AppendOutcome::Invalid
        );

        let disk_text = std::fs::read_to_string(&path).unwrap();
        assert!(!disk_text.contains("my-real-secret-token"));
        assert!(!disk_text.contains("whoami"));

        // 合法命令追加成功。
        let recorded =
            append(&path, None, "  uptime\r\n", CommandSourceKind::Ssh, false, now).unwrap();
        match recorded {
            AppendOutcome::Recorded(e) => assert_eq!(e.command, "uptime"),
            other => panic!("expected Recorded, got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_remove_and_max_entries_pruning() {
        let dir = temp_dir("clear_prune");
        let path = dir.join(COMMAND_HISTORY_FILE_NAME);
        let now = 50 * 86_400_000;
        let b1 = Uuid::new_v4();
        let b2 = Uuid::new_v4();

        set_config(
            &path,
            CommandHistoryConfig {
                enabled: true,
                sync_enabled: false,
                retention_days: 30,
                max_entries: 15,
            },
            now,
        )
        .unwrap();

        let mut first_id = None;
        for i in 0..12 {
            let bid = if i % 2 == 0 { Some(b1) } else { Some(b2) };
            let out = append(
                &path,
                bid,
                &format!("echo {i}"),
                CommandSourceKind::Ssh,
                false,
                now + i,
            )
            .unwrap();
            if i == 0
                && let AppendOutcome::Recorded(e) = out
            {
                first_id = Some(e.id);
            }
        }

        // 单条删除写墓碑。
        let f = remove(&path, first_id.unwrap(), now + 100).unwrap();
        assert_eq!(f.entries.len(), 11);
        assert!(f.tombstones.iter().any(|t| t.id == first_id.unwrap()));

        // 缩小 max_entries 立即裁剪至 10 条。
        let f = set_config(
            &path,
            CommandHistoryConfig {
                enabled: true,
                sync_enabled: false,
                retention_days: 30,
                max_entries: 10,
            },
            now + 101,
        )
        .unwrap();
        assert_eq!(f.entries.len(), 10);

        // 按 bookmark_id 清除。
        let f = clear(&path, Some(b1), now + 102).unwrap();
        assert!(f.entries.iter().all(|e| e.bookmark_id == Some(b2)));

        // 全局清空推进 cleared_at_unix_ms。
        let f = clear(&path, None, now + 103).unwrap();
        assert!(f.entries.is_empty());
        assert_eq!(f.cleared_at_unix_ms, Some(now + 103));

        // M3：时钟回拨写入不晚于 cleared_at_unix_ms 的记录必须跳过且不落盘。
        let before_clear = append(
            &path,
            None,
            "echo clock-rollback",
            CommandSourceKind::Ssh,
            false,
            now + 103,
        )
        .unwrap();
        assert_eq!(before_clear, AppendOutcome::SkippedBeforeClear);
        assert!(load(&path).file.entries.is_empty());

        let after_clear = append(
            &path,
            None,
            "echo fresh",
            CommandSourceKind::Ssh,
            false,
            now + 104,
        )
        .unwrap();
        assert!(matches!(after_clear, AppendOutcome::Recorded(_)));
        assert_eq!(load(&path).file.entries.len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn load_returns_reparse_point_for_junction_ancestor() {
        use std::process::Command;

        let dir = temp_dir("junction_load");
        let real_root = dir.join("real");
        std::fs::create_dir_all(&real_root).unwrap();
        std::fs::write(real_root.join(COMMAND_HISTORY_FILE_NAME), b"{}").unwrap();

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

        let through_junction = link.join(COMMAND_HISTORY_FILE_NAME);
        assert_eq!(
            load(&through_junction).state,
            CommandHistoryLoadState::ReparsePoint
        );
        assert_eq!(
            load_strict(&through_junction),
            Err(CommandHistoryError::ReparsePoint)
        );

        let _ = Command::new("cmd")
            .args(["/C", "rmdir", &link.to_string_lossy()])
            .status();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_version_probe_matrix_and_reset_corrupt() {
        let dir = temp_dir("version_matrix");
        let path = dir.join(COMMAND_HISTORY_FILE_NAME);
        for raw in [
            serde_json::json!({ "entries": [] }),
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
                CommandHistoryLoadState::UnsupportedVersion,
                "case: {raw}"
            );
            assert_eq!(
                reset_corrupt_with_backup(&path, 1),
                Err(CommandHistoryError::UnsupportedVersion)
            );
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        }

        std::fs::write(&path, b"{bad").unwrap();
        assert_eq!(load(&path).state, CommandHistoryLoadState::Corrupt);
        let (file, bak) = reset_corrupt_with_backup(&path, 9_999).expect("reset ok");
        assert!(bak.is_some());
        assert_eq!(file.schema_version, COMMAND_HISTORY_SCHEMA_VERSION);
        assert!(!file.config.enabled);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
