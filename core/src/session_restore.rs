//! 会话恢复（Session Restore）核心模型、白名单 ANSI 清洗、有界裁剪与安全磁盘持久化（M3 B7）。
//!
//! - 零新增依赖：复用 [`crate::fs_guard`]（reparse/symlink 守卫与流式备份）、
//!   [`crate::credentials::write_atomic`]（原子写）及 [`crate::credential_target::is_forbidden_target_char`]。
//! - 白名单防火墙：[`sanitize_restore_ansi`] 仅放行安全可读文本（过滤 C0/DEL/C1/Bidi）、
//!   归一化换行 `\r\n` 与严格受限视觉 SGR（`ESC [ <params> m`，仅 `[0-9;]`、字节数 `<= 64`、
//!   参数个数 `<= 16`）；强制剥离全部 `DSR`/`DA`/`OSC`/`DCS`/`APC`/`PM`/`SOS`/清屏/定位/alt-buffer
//!   与未闭合序列；**严禁单字节匹配 `0x9C`**，100% 保护 `'服'`（`[0xE6, 0x9C, 0x8D]`）。
//! - 兼容 MSRV 1.90：UTF-8 字符边界回退全部使用手写位掩码循环，绝不调用 unstable API。
//! - 损坏配置 fail closed：原字节绝不自动覆盖；仅显式 [`reset_config_with_backup`] 先备份
//!   `.bak-corrupt-<unix_ms>[-<n>]` 再写入默认 `persist_enabled: false`。
//! - 隐私退出保障：[`delete_snapshot`] 与 [`clear_all_snapshots`] 在关闭与配置损坏态均放行。

use std::fmt;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::credential_target::is_forbidden_target_char;
use crate::fs_guard::{self, FsGuardError};

/// 默认会话恢复根目录名（位于 `<app_data_dir>/` 下）。
pub const SESSION_RESTORE_DIR_NAME: &str = "session-restore";
/// 默认会话恢复快照子目录名。
pub const SNAPSHOTS_DIR_NAME: &str = "snapshots";
/// 默认会话恢复配置文件名。
pub const CONFIG_FILE_NAME: &str = "config.json";
/// 当前会话恢复配置与快照 schema 版本。
pub const SESSION_RESTORE_SCHEMA_VERSION: u32 = 1;
/// 配置文件最大字节数（4 KiB）。
pub const MAX_CONFIG_FILE_BYTES: u64 = 4 * 1024;
/// 原始输入 `content_ansi` 硬上限（576 KiB，超限拒 `PayloadTooLarge`）。
pub const MAX_RAW_CONTENT_BYTES: usize = 576 * 1024;
/// 清洗后快照正文字节上限（512 KiB，超限按头部裁剪并置 `truncated = true`）。
pub const MAX_SNAPSHOT_BYTES: usize = 512 * 1024;
/// 磁盘单快照 JSON 文件读取硬上限（576 KiB）。
pub const MAX_SNAPSHOT_FILE_BYTES: u64 = 576 * 1024;
/// 清洗后快照最大逻辑行数（超限按头部逻辑行裁剪并置 `truncated = true`）。
pub const MAX_SNAPSHOT_LINES: usize = 2000;
/// 最多保留的磁盘快照数量（按 `(saved_at_unix_ms, id)` 升序 FIFO 淘汰）。
pub const MAX_SNAPSHOTS: usize = 10;
/// 白名单视觉 SGR 参数最大字节长度（确保 37 字节合法组合 RGB+修饰零误杀）。
pub const MAX_SGR_PARAM_BYTES: usize = 64;
/// 白名单视觉 SGR 分号分隔参数最大个数。
pub const MAX_SGR_PARAMS: usize = 16;
/// 快照标签最大 Unicode 标量值数。
pub const MAX_LABEL_CHARS: usize = 48;
/// 终端列/行数合理上限（合法范围 `1..=1000`）。
pub const MAX_TERMINAL_DIM: u16 = 1000;
/// 未闭合 CSI 序列最大参数字节上限（超出复位 `Normal` 不吞正文）。
pub const MAX_CSI_BYTES: usize = 64;
/// 含 `[0-9;]*m` 超长伪造 SGR 的最大吞并上限（防止参数尾漏出到正文）。
const MAX_OVERSIZED_SGR_BYTES: usize = 1024;
/// 未闭合字符串序列（OSC/DCS/APC/PM/SOS）最大字节上限（超出复位 `Normal`）。
pub const MAX_STRING_SEQ_BYTES: usize = 4096;

/// 损坏备份标签白名单。
const ALLOWED_BACKUP_TAGS: [&str; 1] = ["corrupt"];

/// 会话恢复来源类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionRestoreKind {
    Ssh,
    Local,
}

/// `config.json` 加载状态（前后端统一 `snake_case`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionRestoreConfigLoadState {
    Ok,
    Missing,
    Corrupt,
    UnsupportedVersion,
    Io,
}

/// 会话恢复核心错误（固定短语、零回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SessionRestoreError {
    #[error("session restore: disabled")]
    Disabled,
    #[error("session restore: invalid snapshot id")]
    InvalidId,
    #[error("session restore: invalid payload")]
    InvalidPayload,
    #[error("session restore: payload too large")]
    PayloadTooLarge,
    #[error("session restore: config is corrupt")]
    ConfigCorrupt,
    #[error("session restore: snapshot not found")]
    NotFound,
    #[error("session restore: snapshot is corrupt")]
    Corrupt,
    #[error("session restore: reparse point rejected")]
    ReparsePoint,
    #[error("session restore: io error")]
    Io,
}

/// `<app_data_dir>/session-restore/config.json` 持久化结构。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionRestoreConfigFile {
    pub schema_version: u32,
    pub persist_enabled: bool,
}

/// `<app_data_dir>/session-restore/snapshots/<uuid>.json` 持久化结构。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionRestoreSnapshotFile {
    pub schema_version: u32,
    pub id: String,
    pub kind: SessionRestoreKind,
    pub bookmark_id: Option<String>,
    pub label: String,
    pub cols: u16,
    pub rows: u16,
    pub saved_at_unix_ms: u64,
    pub scroll_offset_from_bottom: u32,
    pub line_count: u32,
    pub truncated: bool,
    pub content_ansi: String,
}

impl fmt::Debug for SessionRestoreSnapshotFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionRestoreSnapshotFile")
            .field("schema_version", &self.schema_version)
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("bookmark_id", &self.bookmark_id)
            .field("label", &self.label)
            .field("cols", &self.cols)
            .field("rows", &self.rows)
            .field("saved_at_unix_ms", &self.saved_at_unix_ms)
            .field("scroll_offset_from_bottom", &self.scroll_offset_from_bottom)
            .field("line_count", &self.line_count)
            .field("truncated", &self.truncated)
            .field(
                "content_ansi",
                &format_args!("<redacted len={}>", self.content_ansi.len()),
            )
            .finish()
    }
}

/// 快照列表元数据（不含正文 `content_ansi`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionRestoreSnapshotMeta {
    pub id: String,
    pub kind: SessionRestoreKind,
    pub bookmark_id: Option<String>,
    pub label: String,
    pub cols: u16,
    pub rows: u16,
    pub saved_at_unix_ms: u64,
    pub scroll_offset_from_bottom: u32,
    pub line_count: u32,
    pub truncated: bool,
}

impl From<&SessionRestoreSnapshotFile> for SessionRestoreSnapshotMeta {
    fn from(file: &SessionRestoreSnapshotFile) -> Self {
        Self {
            id: file.id.clone(),
            kind: file.kind,
            bookmark_id: file.bookmark_id.clone(),
            label: file.label.clone(),
            cols: file.cols,
            rows: file.rows,
            saved_at_unix_ms: file.saved_at_unix_ms,
            scroll_offset_from_bottom: file.scroll_offset_from_bottom,
            line_count: file.line_count,
            truncated: file.truncated,
        }
    }
}

/// 读取 `config.json` 的返回结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRestoreConfigLoadResult {
    pub state: SessionRestoreConfigLoadState,
    pub persist_enabled: bool,
}

/// 备份并重置 `config.json` 的返回结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRestoreConfigResetResult {
    pub backup_path: Option<PathBuf>,
    pub persist_enabled: bool,
}

/// 列举快照元数据的返回结果（包含被跳过的损坏/超限/reparse 文件数）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRestoreListResult {
    pub snapshots: Vec<SessionRestoreSnapshotMeta>,
    pub skipped_corrupt_count: u32,
}

/// 保存快照时的输入载荷（`id` 与 `saved_at_unix_ms` 一律由后端生成）。
#[derive(Clone, PartialEq, Eq)]
pub struct SaveSessionRestoreSnapshotInput {
    pub kind: SessionRestoreKind,
    pub bookmark_id: Option<String>,
    pub label: String,
    pub cols: u16,
    pub rows: u16,
    pub scroll_offset_from_bottom: u32,
    pub content_ansi: String,
}

impl fmt::Debug for SaveSessionRestoreSnapshotInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SaveSessionRestoreSnapshotInput")
            .field("kind", &self.kind)
            .field("bookmark_id", &self.bookmark_id)
            .field("label", &self.label)
            .field("cols", &self.cols)
            .field("rows", &self.rows)
            .field("scroll_offset_from_bottom", &self.scroll_offset_from_bottom)
            .field(
                "content_ansi",
                &format_args!("<redacted len={}>", self.content_ansi.len()),
            )
            .finish()
    }
}

/// 清洗并裁剪后的快照结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SanitizedSnapshot {
    pub content_ansi: String,
    pub line_count: usize,
    pub truncated: bool,
}

/// 仅探测 `schema_version`，避免未来版本因新增字段被 `deny_unknown_fields` 误报为 `Corrupt`。
#[derive(Deserialize)]
struct VersionProbe {
    schema_version: Option<u32>,
}

/// 返回 `<data_dir>/session-restore`。
pub fn restore_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(SESSION_RESTORE_DIR_NAME)
}

/// 返回 `<data_dir>/session-restore/snapshots`。
pub fn snapshots_dir(data_dir: &Path) -> PathBuf {
    restore_dir(data_dir).join(SNAPSHOTS_DIR_NAME)
}

/// 返回 `<data_dir>/session-restore/config.json`。
pub fn config_path(data_dir: &Path) -> PathBuf {
    restore_dir(data_dir).join(CONFIG_FILE_NAME)
}

/// 白名单 ANSI 清洗：仅保留安全文本、`\r\n` 换行及严格视觉 SGR `ESC [ <params> m`。
pub fn sanitize_restore_ansi(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;

    while i < bytes.len() {
        let ch = input[i..].chars().next().expect("valid UTF-8 char");
        let ch_len = ch.len_utf8();

        if ch == '\r' {
            i += ch_len;
            continue;
        }
        if ch == '\n' {
            out.push_str("\r\n");
            i += ch_len;
            continue;
        }

        match ch {
            '\u{001B}' => {
                i = consume_escape(bytes, i + 1, &mut out);
            }
            '\u{009B}' => {
                // C1 CSI 一律剥离，绝不放行。
                i = consume_csi_drop(bytes, i + ch_len);
            }
            '\u{009D}' => {
                i = consume_string_seq(bytes, i + ch_len, true);
            }
            '\u{0090}' | '\u{009F}' | '\u{009E}' | '\u{0098}' => {
                i = consume_string_seq(bytes, i + ch_len, false);
            }
            c if !is_forbidden_target_char(c) => {
                out.push(c);
                i += ch_len;
            }
            _ => {
                i += ch_len;
            }
        }
    }

    out
}

fn consume_escape(bytes: &[u8], pos: usize, out: &mut String) -> usize {
    let Some(&next) = bytes.get(pos) else {
        return bytes.len();
    };
    match next {
        b'[' => consume_csi_from_esc(bytes, pos + 1, out),
        b']' => consume_string_seq(bytes, pos + 1, true),
        b'P' | b'_' | b'^' | b'X' => consume_string_seq(bytes, pos + 1, false),
        b'(' | b')' | b'*' | b'+' => {
            if let Some(&final_b) = bytes.get(pos + 1)
                && (0x20..=0x7E).contains(&final_b)
            {
                return pos + 2;
            }
            pos + 1
        }
        b'=' | b'>' | b'7' | b'8' | b'c' | b'D' | b'E' | b'M' | b'H' | b'N' | b'O' | b'Z'
        | b'\\' => pos + 1,
        // 未知 ESC 后继：仅丢弃 ESC，回 Normal 重处理当前字节，绝不吞正文。
        _ => pos,
    }
}

fn consume_csi_from_esc(bytes: &[u8], start: usize, out: &mut String) -> usize {
    let mut end = start;
    let mut all_sgr_chars = true;
    while end < bytes.len() && end - start < MAX_OVERSIZED_SGR_BYTES {
        let b = bytes[end];
        if (0x20..=0x3F).contains(&b) {
            if !b.is_ascii_digit() && b != b';' {
                all_sgr_chars = false;
            }
            end += 1;
        } else {
            break;
        }
    }

    let param_len = end - start;
    if all_sgr_chars && bytes.get(end) == Some(&b'm') {
        let params = &bytes[start..end];
        if param_len <= MAX_SGR_PARAM_BYTES && is_valid_sgr_params(params) {
            out.push_str("\x1b[");
            // SAFETY: params 仅包含 ASCII 数字与 `;`。
            out.push_str(std::str::from_utf8(params).expect("ascii sgr params"));
            out.push('m');
        }
        return end + 1;
    }

    if param_len < MAX_CSI_BYTES
        && let Some(&final_b) = bytes.get(end)
        && (0x40..=0x7E).contains(&final_b)
    {
        return end + 1;
    }

    // 未闭合或非白名单超长 CSI：最多跳过 MAX_CSI_BYTES 参数字节，不吞噬后续正文。
    start + param_len.min(MAX_CSI_BYTES)
}

fn consume_csi_drop(bytes: &[u8], start: usize) -> usize {
    let mut end = start;
    while end < bytes.len() && end - start < MAX_CSI_BYTES {
        let b = bytes[end];
        if (0x20..=0x3F).contains(&b) {
            end += 1;
        } else {
            break;
        }
    }
    let param_len = end - start;
    if param_len < MAX_CSI_BYTES
        && let Some(&final_b) = bytes.get(end)
        && (0x40..=0x7E).contains(&final_b)
    {
        return end + 1;
    }
    start + param_len
}

/// 消耗 OSC/DCS/APC/PM/SOS 字符串序列。
/// 严格仅认可 `ESC \`、双字节 UTF-8 C1 ST（`0xC2 0x9C`）及 OSC 专属 `BEL`，
/// 绝不单字节匹配 `0x9C`（100% 保护 `'服'` `[0xE6, 0x9C, 0x8D]`）。
fn consume_string_seq(bytes: &[u8], start: usize, allow_bel: bool) -> usize {
    let mut i = start;
    let mut len = 0usize;
    let mut saw_esc = false;
    let mut saw_c2 = false;

    while i < bytes.len() {
        let b = bytes[i];
        if saw_esc {
            if b == b'\\' || (allow_bel && b == 0x07) {
                return ceil_utf8_char_boundary(bytes, i + 1);
            }
            len += 1;
            if len >= MAX_STRING_SEQ_BYTES {
                return ceil_utf8_char_boundary(bytes, i + 1);
            }
            saw_esc = b == 0x1B;
            saw_c2 = b == 0xC2;
            i += 1;
            continue;
        }
        if saw_c2 {
            if b == 0x9C {
                return ceil_utf8_char_boundary(bytes, i + 1);
            }
            len += 1;
            if len >= MAX_STRING_SEQ_BYTES {
                return ceil_utf8_char_boundary(bytes, i + 1);
            }
            saw_esc = b == 0x1B;
            saw_c2 = b == 0xC2;
            i += 1;
            continue;
        }
        if allow_bel && b == 0x07 {
            return ceil_utf8_char_boundary(bytes, i + 1);
        }
        len += 1;
        if len >= MAX_STRING_SEQ_BYTES {
            return ceil_utf8_char_boundary(bytes, i + 1);
        }
        saw_esc = b == 0x1B;
        saw_c2 = b == 0xC2;
        i += 1;
    }
    bytes.len()
}

fn parse_sgr_param(part: &[u8]) -> Option<u16> {
    if part.is_empty() {
        return Some(0);
    }
    if part.len() > 3 {
        return None;
    }
    let mut val = 0u16;
    for &b in part {
        if !b.is_ascii_digit() {
            return None;
        }
        val = val * 10 + u16::from(b - b'0');
    }
    if val <= 255 { Some(val) } else { None }
}

fn is_valid_sgr_params(params: &[u8]) -> bool {
    if params.is_empty() {
        return true;
    }
    let mut nums = [0u16; MAX_SGR_PARAMS];
    let mut count = 0usize;
    for part in params.split(|&b| b == b';') {
        if count >= MAX_SGR_PARAMS {
            return false;
        }
        let Some(v) = parse_sgr_param(part) else {
            return false;
        };
        nums[count] = v;
        count += 1;
    }

    let mut idx = 0usize;
    while idx < count {
        let code = nums[idx];
        match code {
            38 | 48 => {
                if idx + 1 >= count {
                    return false;
                }
                match nums[idx + 1] {
                    5 => {
                        if idx + 2 >= count {
                            return false;
                        }
                        idx += 3;
                    }
                    2 => {
                        if idx + 4 >= count {
                            return false;
                        }
                        idx += 5;
                    }
                    _ => return false,
                }
            }
            0 | 1..=5 | 7..=9 | 21..=25 | 27..=29 | 30..=37 | 39 | 40..=47 | 49 | 53 | 55
            | 90..=97 | 100..=107 => {
                idx += 1;
            }
            _ => return false,
        }
    }
    true
}

/// 向上推进到合法 UTF-8 字符边界（兼容 MSRV 1.90，不依赖 `str::ceil_char_boundary`）。
fn ceil_utf8_char_boundary(bytes: &[u8], min_idx: usize) -> usize {
    if min_idx >= bytes.len() {
        return bytes.len();
    }
    let mut idx = min_idx;
    while idx < bytes.len() && (bytes[idx] & 0xC0) == 0x80 {
        idx += 1;
    }
    idx
}

/// 在单行超长时保留尾部 `max_bytes` 以内的合法 UTF-8 片段，并跳过被切断的前导 SGR 残片。
fn tail_utf8_within_bytes(line: &str, max_bytes: usize) -> &str {
    if line.len() <= max_bytes {
        return line;
    }
    let raw_start = line.len() - max_bytes;
    let mut start = ceil_utf8_char_boundary(line.as_bytes(), raw_start);
    let prefix = &line.as_bytes()[..start];
    if let Some(esc_pos) = prefix.iter().rposition(|&b| b == 0x1B) {
        let between = &prefix[esc_pos + 1..];
        let looks_like_open_sgr = between.is_empty()
            || (between[0] == b'['
                && between[1..].iter().all(|&b| b.is_ascii_digit() || b == b';'));
        if looks_like_open_sgr {
            let tail = &line.as_bytes()[start..];
            if let Some(m_rel) = tail.iter().position(|&b| b == b'm') {
                start += m_rel + 1;
            }
        }
    }
    &line[start..]
}

fn trim_restore_content_head(
    sanitized: &str,
    max_lines: usize,
    max_bytes: usize,
) -> SanitizedSnapshot {
    if sanitized.is_empty() {
        return SanitizedSnapshot {
            content_ansi: String::new(),
            line_count: 0,
            truncated: false,
        };
    }
    if max_lines == 0 || max_bytes == 0 {
        return SanitizedSnapshot {
            content_ansi: String::new(),
            line_count: 0,
            truncated: true,
        };
    }

    let has_trailing_crlf = sanitized.ends_with("\r\n");
    let body = if has_trailing_crlf {
        &sanitized[..sanitized.len() - 2]
    } else {
        sanitized
    };
    let lines: Vec<&str> = body.split("\r\n").collect();
    let trailing_bytes: usize = if has_trailing_crlf { 2 } else { 0 };

    let mut kept_rev: Vec<&str> = Vec::new();
    let mut total_bytes: usize = trailing_bytes;
    let mut idx = lines.len();

    while idx > 0 && kept_rev.len() < max_lines {
        idx -= 1;
        let line = lines[idx];
        let sep_bytes = if kept_rev.is_empty() { 0 } else { 2 };
        let next_total = total_bytes
            .saturating_add(sep_bytes)
            .saturating_add(line.len());
        if next_total <= max_bytes {
            kept_rev.push(line);
            total_bytes = next_total;
        } else {
            break;
        }
    }

    if kept_rev.is_empty() {
        let last_line = lines[lines.len() - 1];
        let (keep_trailing, avail) = if has_trailing_crlf && max_bytes > 2 {
            (true, max_bytes - 2)
        } else {
            (false, max_bytes)
        };
        let tail = tail_utf8_within_bytes(last_line, avail);
        let mut content_ansi = String::with_capacity(tail.len() + usize::from(keep_trailing) * 2);
        content_ansi.push_str(tail);
        if keep_trailing {
            content_ansi.push_str("\r\n");
        }
        return SanitizedSnapshot {
            content_ansi,
            line_count: 1,
            truncated: true,
        };
    }

    let truncated = kept_rev.len() < lines.len();
    kept_rev.reverse();
    let mut content_ansi = String::with_capacity(total_bytes);
    for (pos, line) in kept_rev.iter().enumerate() {
        if pos > 0 {
            content_ansi.push_str("\r\n");
        }
        content_ansi.push_str(line);
    }
    if has_trailing_crlf {
        content_ansi.push_str("\r\n");
    }

    SanitizedSnapshot {
        content_ansi,
        line_count: kept_rev.len(),
        truncated,
    }
}

/// 清洗快照标签：剥离控制/Bidi/零宽字符并按 Unicode 标量值截断至 [`MAX_LABEL_CHARS`]。
pub fn sanitize_label(raw: &str) -> String {
    raw.chars()
        .filter(|&c| !is_forbidden_target_char(c))
        .take(MAX_LABEL_CHARS)
        .collect::<String>()
        .trim()
        .to_owned()
}

/// 计算归一化 `\r\n` 字符串的逻辑行数（空串为 0，末尾 `\r\n` 不额外计空行）。
fn count_logical_lines(s: &str) -> usize {
    if s.is_empty() {
        return 0;
    }
    let body = s.strip_suffix("\r\n").unwrap_or(s);
    body.split("\r\n").count()
}

/// 校验终端尺寸（`1..=MAX_TERMINAL_DIM`）。
pub fn validate_terminal_dims(cols: u16, rows: u16) -> Result<(), SessionRestoreError> {
    if cols == 0 || cols > MAX_TERMINAL_DIM || rows == 0 || rows > MAX_TERMINAL_DIM {
        return Err(SessionRestoreError::InvalidPayload);
    }
    Ok(())
}

/// 校验会话类型与书签 ID 组合。
pub fn validate_kind_and_bookmark(
    kind: SessionRestoreKind,
    bookmark_id: Option<&str>,
) -> Result<Option<String>, SessionRestoreError> {
    match (kind, bookmark_id) {
        (SessionRestoreKind::Local, None) => Ok(None),
        (SessionRestoreKind::Local, Some(_)) => Err(SessionRestoreError::InvalidPayload),
        (SessionRestoreKind::Ssh, None) => Ok(None),
        (SessionRestoreKind::Ssh, Some(raw)) => {
            validate_snapshot_id(raw).map(Some).map_err(|_| SessionRestoreError::InvalidPayload)
        }
    }
}

/// 严格校验标准小写 36 字符 UUID 字符串（禁止任何路径穿越字符）。
pub fn validate_snapshot_id(id: &str) -> Result<String, SessionRestoreError> {
    if id.len() != 36 || fs_guard::has_forbidden_path_chars(id) {
        return Err(SessionRestoreError::InvalidId);
    }
    let parsed = Uuid::parse_str(id).map_err(|_| SessionRestoreError::InvalidId)?;
    let canonical = parsed.hyphenated().to_string();
    if canonical != id {
        return Err(SessionRestoreError::InvalidId);
    }
    Ok(canonical)
}

/// 校验原始字节上限、执行白名单清洗，并按完整逻辑行从头部裁剪至 `max_bytes` / `max_lines`。
pub fn sanitize_and_truncate_snapshot(
    raw_ansi: &str,
    max_bytes: usize,
    max_lines: usize,
) -> Result<SanitizedSnapshot, SessionRestoreError> {
    if raw_ansi.len() > MAX_RAW_CONTENT_BYTES {
        return Err(SessionRestoreError::PayloadTooLarge);
    }
    let sanitized = sanitize_restore_ansi(raw_ansi);
    Ok(trim_restore_content_head(&sanitized, max_lines, max_bytes))
}

fn map_fs_guard_err(err: FsGuardError) -> SessionRestoreError {
    match err {
        FsGuardError::ReparsePoint => SessionRestoreError::ReparsePoint,
        FsGuardError::NotFound => SessionRestoreError::NotFound,
        _ => SessionRestoreError::Io,
    }
}

fn ensure_dir_ready(dir: &Path) -> Result<(), SessionRestoreError> {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            if fs_guard::is_reparse_point(&meta) {
                return Err(SessionRestoreError::ReparsePoint);
            }
            if !meta.is_dir() {
                return Err(SessionRestoreError::Io);
            }
            Ok(())
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            std::fs::create_dir(dir).map_err(|_| SessionRestoreError::Io)
        }
        Err(_) => Err(SessionRestoreError::Io),
    }
}

fn ensure_restore_root_dir(data_dir: &Path) -> Result<PathBuf, SessionRestoreError> {
    fs_guard::ensure_no_reparse_ancestors(data_dir).map_err(map_fs_guard_err)?;
    let rdir = restore_dir(data_dir);
    ensure_dir_ready(&rdir)?;
    Ok(rdir)
}

fn ensure_snapshots_dir(data_dir: &Path) -> Result<PathBuf, SessionRestoreError> {
    ensure_restore_root_dir(data_dir)?;
    let sdir = snapshots_dir(data_dir);
    ensure_dir_ready(&sdir)?;
    Ok(sdir)
}

fn read_bounded_file(path: &Path, max_bytes: u64) -> Result<Vec<u8>, SessionRestoreError> {
    let meta = match fs_guard::ensure_not_reparse_file_meta(path) {
        Ok(Some(m)) => m,
        Ok(None) => return Err(SessionRestoreError::NotFound),
        Err(FsGuardError::ReparsePoint) => return Err(SessionRestoreError::ReparsePoint),
        Err(FsGuardError::NotFile) => return Err(SessionRestoreError::Corrupt),
        Err(_) => return Err(SessionRestoreError::Io),
    };
    if meta.len() > max_bytes {
        return Err(SessionRestoreError::Corrupt);
    }
    let file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(SessionRestoreError::NotFound),
        Err(_) => return Err(SessionRestoreError::Io),
    };
    let mut bytes = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| SessionRestoreError::Io)?;
    if bytes.len() as u64 > max_bytes {
        return Err(SessionRestoreError::Corrupt);
    }
    Ok(bytes)
}

fn now_unix_ms() -> u64 {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    u64::try_from(ms).unwrap_or(u64::MAX)
}

/// 读取并严格校验 `session-restore/config.json`（fail closed，绝不改动原文件字节）。
pub fn load_config(data_dir: &Path) -> SessionRestoreConfigLoadResult {
    let fail = |state| SessionRestoreConfigLoadResult {
        state,
        persist_enabled: false,
    };

    match fs_guard::ensure_no_reparse_ancestors(data_dir) {
        Ok(()) => {}
        Err(FsGuardError::NotFound) => return fail(SessionRestoreConfigLoadState::Missing),
        Err(FsGuardError::ReparsePoint | FsGuardError::NotDir) => {
            return fail(SessionRestoreConfigLoadState::Corrupt);
        }
        Err(_) => return fail(SessionRestoreConfigLoadState::Io),
    }

    let rdir = restore_dir(data_dir);
    match fs_guard::ensure_not_reparse_dir(&rdir) {
        Ok(()) => {}
        Err(FsGuardError::NotFound) => return fail(SessionRestoreConfigLoadState::Missing),
        Err(FsGuardError::ReparsePoint | FsGuardError::NotDir) => {
            return fail(SessionRestoreConfigLoadState::Corrupt);
        }
        Err(_) => return fail(SessionRestoreConfigLoadState::Io),
    }

    let path = config_path(data_dir);
    let bytes = match read_bounded_file(&path, MAX_CONFIG_FILE_BYTES) {
        Ok(b) => b,
        Err(SessionRestoreError::NotFound) => return fail(SessionRestoreConfigLoadState::Missing),
        Err(SessionRestoreError::Corrupt | SessionRestoreError::ReparsePoint) => {
            return fail(SessionRestoreConfigLoadState::Corrupt);
        }
        Err(_) => return fail(SessionRestoreConfigLoadState::Io),
    };

    let Ok(probe) = serde_json::from_slice::<VersionProbe>(&bytes) else {
        return fail(SessionRestoreConfigLoadState::Corrupt);
    };
    let Some(version) = probe.schema_version else {
        return fail(SessionRestoreConfigLoadState::Corrupt);
    };
    if version != SESSION_RESTORE_SCHEMA_VERSION {
        return fail(SessionRestoreConfigLoadState::UnsupportedVersion);
    }

    let Ok(parsed) = serde_json::from_slice::<SessionRestoreConfigFile>(&bytes) else {
        return fail(SessionRestoreConfigLoadState::Corrupt);
    };

    SessionRestoreConfigLoadResult {
        state: SessionRestoreConfigLoadState::Ok,
        persist_enabled: parsed.persist_enabled,
    }
}

/// 原子保存 `session-restore/config.json`（遇损坏或未知版本拒绝 `ConfigCorrupt`，绝不静默覆写）。
pub fn save_config_atomic(
    data_dir: &Path,
    persist_enabled: bool,
) -> Result<(), SessionRestoreError> {
    fs_guard::ensure_no_reparse_ancestors(data_dir).map_err(map_fs_guard_err)?;
    match load_config(data_dir).state {
        SessionRestoreConfigLoadState::Ok | SessionRestoreConfigLoadState::Missing => {}
        SessionRestoreConfigLoadState::Corrupt
        | SessionRestoreConfigLoadState::UnsupportedVersion => {
            return Err(SessionRestoreError::ConfigCorrupt);
        }
        SessionRestoreConfigLoadState::Io => return Err(SessionRestoreError::Io),
    }

    ensure_restore_root_dir(data_dir)?;
    let path = config_path(data_dir);
    fs_guard::ensure_not_reparse_file(&path).map_err(map_fs_guard_err)?;
    let doc = SessionRestoreConfigFile {
        schema_version: SESSION_RESTORE_SCHEMA_VERSION,
        persist_enabled,
    };
    let bytes = serde_json::to_vec_pretty(&doc).map_err(|_| SessionRestoreError::Io)?;
    if bytes.len() as u64 > MAX_CONFIG_FILE_BYTES {
        return Err(SessionRestoreError::PayloadTooLarge);
    }
    crate::credentials::write_atomic(&path, &bytes).map_err(|_| SessionRestoreError::Io)
}

/// 备份并重置 `session-restore/config.json` 为默认 `persist_enabled: false`。
pub fn reset_config_with_backup(
    data_dir: &Path,
) -> Result<SessionRestoreConfigResetResult, SessionRestoreError> {
    ensure_restore_root_dir(data_dir)?;
    let path = config_path(data_dir);
    let existing = fs_guard::ensure_not_reparse_file_meta(&path).map_err(map_fs_guard_err)?;
    let backup_path = if existing.is_some() {
        Some(
            fs_guard::backup_and_remove_file(&path, "corrupt", &ALLOWED_BACKUP_TAGS)
                .map_err(map_fs_guard_err)?,
        )
    } else {
        None
    };

    let doc = SessionRestoreConfigFile {
        schema_version: SESSION_RESTORE_SCHEMA_VERSION,
        persist_enabled: false,
    };
    let bytes = serde_json::to_vec_pretty(&doc).map_err(|_| SessionRestoreError::Io)?;
    crate::credentials::write_atomic(&path, &bytes).map_err(|_| SessionRestoreError::Io)?;

    Ok(SessionRestoreConfigResetResult {
        backup_path,
        persist_enabled: false,
    })
}

/// 原子保存快照并按 `(saved_at_unix_ms, id)` 升序全序 FIFO 淘汰超出 [`MAX_SNAPSHOTS`] 的旧快照。
pub fn save_snapshot_atomic_and_prune(
    data_dir: &Path,
    input: SaveSessionRestoreSnapshotInput,
) -> Result<SessionRestoreSnapshotMeta, SessionRestoreError> {
    save_snapshot_inner(data_dir, input, Uuid::new_v4(), now_unix_ms())
}

#[cfg(test)]
fn save_snapshot_at(
    data_dir: &Path,
    input: SaveSessionRestoreSnapshotInput,
    id: Uuid,
    saved_at_unix_ms: u64,
) -> Result<SessionRestoreSnapshotMeta, SessionRestoreError> {
    save_snapshot_inner(data_dir, input, id, saved_at_unix_ms)
}

fn save_snapshot_inner(
    data_dir: &Path,
    input: SaveSessionRestoreSnapshotInput,
    uuid: Uuid,
    saved_at_unix_ms: u64,
) -> Result<SessionRestoreSnapshotMeta, SessionRestoreError> {
    fs_guard::ensure_no_reparse_ancestors(data_dir).map_err(map_fs_guard_err)?;
    let cfg = load_config(data_dir);
    match cfg.state {
        SessionRestoreConfigLoadState::Ok if cfg.persist_enabled => {}
        SessionRestoreConfigLoadState::Ok | SessionRestoreConfigLoadState::Missing => {
            return Err(SessionRestoreError::Disabled);
        }
        SessionRestoreConfigLoadState::Corrupt
        | SessionRestoreConfigLoadState::UnsupportedVersion => {
            return Err(SessionRestoreError::ConfigCorrupt);
        }
        SessionRestoreConfigLoadState::Io => return Err(SessionRestoreError::Io),
    }

    let bookmark_id = validate_kind_and_bookmark(input.kind, input.bookmark_id.as_deref())?;
    validate_terminal_dims(input.cols, input.rows)?;
    let cleaned =
        sanitize_and_truncate_snapshot(&input.content_ansi, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_LINES)?;
    let id = uuid.hyphenated().to_string();
    let label = sanitize_label(&input.label);
    let line_count = u32::try_from(cleaned.line_count).unwrap_or(u32::MAX);

    let mut doc = SessionRestoreSnapshotFile {
        schema_version: SESSION_RESTORE_SCHEMA_VERSION,
        id: id.clone(),
        kind: input.kind,
        bookmark_id,
        label,
        cols: input.cols,
        rows: input.rows,
        saved_at_unix_ms,
        scroll_offset_from_bottom: input.scroll_offset_from_bottom,
        line_count,
        truncated: cleaned.truncated,
        content_ansi: cleaned.content_ansi,
    };

    let mut bytes = serde_json::to_vec(&doc).map_err(|_| SessionRestoreError::Io)?;
    // 若合法 <= 512 KiB 正文因 JSON 转义（引号/反斜杠/SGR \u001b）膨胀超 576 KiB，
    // 从头部按完整逻辑行/UTF-8 安全边界逐步收缩至单文件上限内，绝不误拒 PayloadTooLarge。
    while bytes.len() as u64 > MAX_SNAPSHOT_FILE_BYTES {
        let cur_len = doc.content_ansi.len();
        if cur_len == 0 {
            return Err(SessionRestoreError::PayloadTooLarge);
        }
        let excess = bytes.len() - MAX_SNAPSHOT_FILE_BYTES as usize;
        let shrink = (excess / 2).max(1);
        let mut target_len = cur_len.saturating_sub(shrink);
        let mut trimmed =
            trim_restore_content_head(&doc.content_ansi, MAX_SNAPSHOT_LINES, target_len);
        while trimmed.content_ansi.len() >= cur_len && target_len > 0 {
            target_len = target_len.saturating_sub(1);
            trimmed = trim_restore_content_head(&doc.content_ansi, MAX_SNAPSHOT_LINES, target_len);
        }
        if trimmed.content_ansi.len() >= cur_len {
            // 极端单字符仍超限时兜底清空，保证循环必终止。
            trimmed = SanitizedSnapshot {
                content_ansi: String::new(),
                line_count: 0,
                truncated: true,
            };
        }
        doc.content_ansi = trimmed.content_ansi;
        doc.line_count = u32::try_from(trimmed.line_count).unwrap_or(u32::MAX);
        doc.truncated = true;
        bytes = serde_json::to_vec(&doc).map_err(|_| SessionRestoreError::Io)?;
    }

    let sdir = ensure_snapshots_dir(data_dir)?;
    let path = sdir.join(format!("{id}.json"));
    fs_guard::ensure_not_reparse_file(&path).map_err(map_fs_guard_err)?;
    crate::credentials::write_atomic(&path, &bytes).map_err(|_| SessionRestoreError::Io)?;

    prune_snapshots(&sdir);
    Ok(SessionRestoreSnapshotMeta::from(&doc))
}

fn read_valid_snapshot_file(
    path: &Path,
    expected_id: &str,
) -> Result<SessionRestoreSnapshotFile, SessionRestoreError> {
    let bytes = read_bounded_file(path, MAX_SNAPSHOT_FILE_BYTES)?;
    let probe = serde_json::from_slice::<VersionProbe>(&bytes)
        .map_err(|_| SessionRestoreError::Corrupt)?;
    if probe.schema_version != Some(SESSION_RESTORE_SCHEMA_VERSION) {
        return Err(SessionRestoreError::Corrupt);
    }
    let doc = serde_json::from_slice::<SessionRestoreSnapshotFile>(&bytes)
        .map_err(|_| SessionRestoreError::Corrupt)?;
    if doc.id != expected_id {
        return Err(SessionRestoreError::Corrupt);
    }
    if doc.content_ansi.len() > MAX_SNAPSHOT_BYTES {
        return Err(SessionRestoreError::Corrupt);
    }
    validate_terminal_dims(doc.cols, doc.rows).map_err(|_| SessionRestoreError::Corrupt)?;
    validate_kind_and_bookmark(doc.kind, doc.bookmark_id.as_deref())
        .map_err(|_| SessionRestoreError::Corrupt)?;
    Ok(doc)
}

fn prune_snapshots(sdir: &Path) {
    let Ok(entries) = std::fs::read_dir(sdir) else {
        return;
    };
    let mut valid: Vec<(u64, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if name.ends_with(".tmp") {
            continue;
        }
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        let Ok(id) = validate_snapshot_id(stem) else {
            continue;
        };
        let Ok(doc) = read_valid_snapshot_file(&path, &id) else {
            continue;
        };
        valid.push((doc.saved_at_unix_ms, id, path));
    }

    if valid.len() <= MAX_SNAPSHOTS {
        return;
    }
    // 全序 FIFO：按 (saved_at_unix_ms, id) 升序淘汰最旧快照。
    valid.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let remove_count = valid.len() - MAX_SNAPSHOTS;
    for (_, _, path) in valid.into_iter().take(remove_count) {
        if fs_guard::ensure_not_reparse_file(&path).is_ok() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// 列举快照元数据（忽略 `*.tmp` 与非 `.json`，跳过损坏/reparse/超限并累加 `skipped_corrupt_count`）。
///
/// 目录缺失返回空列表与 `0`；根目录/祖先/子目录若为 reparse point 明确返回 `Err(ReparsePoint)`。
pub fn list_snapshot_metas(data_dir: &Path) -> Result<SessionRestoreListResult, SessionRestoreError> {
    let empty = SessionRestoreListResult {
        snapshots: Vec::new(),
        skipped_corrupt_count: 0,
    };
    match fs_guard::ensure_no_reparse_ancestors(data_dir) {
        Ok(()) => {}
        Err(FsGuardError::NotFound) => return Ok(empty),
        Err(err) => return Err(map_fs_guard_err(err)),
    }
    let rdir = restore_dir(data_dir);
    match fs_guard::ensure_not_reparse_dir(&rdir) {
        Ok(()) => {}
        Err(FsGuardError::NotFound) => return Ok(empty),
        Err(err) => return Err(map_fs_guard_err(err)),
    }
    let sdir = snapshots_dir(data_dir);
    match fs_guard::ensure_not_reparse_dir(&sdir) {
        Ok(()) => {}
        Err(FsGuardError::NotFound) => return Ok(empty),
        Err(err) => return Err(map_fs_guard_err(err)),
    }
    let entries = std::fs::read_dir(&sdir).map_err(|_| SessionRestoreError::Io)?;

    let mut snapshots = Vec::new();
    let mut skipped_corrupt_count = 0u32;

    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if name.ends_with(".tmp") {
            continue;
        }
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        let Ok(id) = validate_snapshot_id(stem) else {
            skipped_corrupt_count = skipped_corrupt_count.saturating_add(1);
            continue;
        };
        match read_valid_snapshot_file(&path, &id) {
            Ok(doc) => snapshots.push(SessionRestoreSnapshotMeta::from(&doc)),
            Err(_) => {
                skipped_corrupt_count = skipped_corrupt_count.saturating_add(1);
            }
        }
    }

    // 降序返回最新在前：(saved_at_unix_ms, id) 全序。
    snapshots.sort_by(|a, b| {
        b.saved_at_unix_ms
            .cmp(&a.saved_at_unix_ms)
            .then_with(|| b.id.cmp(&a.id))
    });

    Ok(SessionRestoreListResult {
        snapshots,
        skipped_corrupt_count,
    })
}

/// 读取单条快照并二次执行 [`sanitize_restore_ansi`]，同时重算逻辑行数。
pub fn load_snapshot(
    data_dir: &Path,
    id: &str,
) -> Result<SessionRestoreSnapshotFile, SessionRestoreError> {
    let canonical_id = validate_snapshot_id(id)?;
    fs_guard::ensure_no_reparse_ancestors(data_dir).map_err(map_fs_guard_err)?;
    let rdir = restore_dir(data_dir);
    fs_guard::ensure_not_reparse_dir(&rdir).map_err(map_fs_guard_err)?;
    let sdir = snapshots_dir(data_dir);
    fs_guard::ensure_not_reparse_dir(&sdir).map_err(map_fs_guard_err)?;
    let path = sdir.join(format!("{canonical_id}.json"));

    let mut doc = read_valid_snapshot_file(&path, &canonical_id)?;
    let sanitized = sanitize_restore_ansi(&doc.content_ansi);
    doc.line_count = u32::try_from(count_logical_lines(&sanitized)).unwrap_or(u32::MAX);
    doc.content_ansi = sanitized;
    doc.label = sanitize_label(&doc.label);
    Ok(doc)
}

/// 删除单条快照（关闭与配置损坏态均放行，仍强制校验 UUID 与 `fs_guard`）。
pub fn delete_snapshot(data_dir: &Path, id: &str) -> Result<(), SessionRestoreError> {
    let canonical_id = validate_snapshot_id(id)?;
    fs_guard::ensure_no_reparse_ancestors(data_dir).map_err(map_fs_guard_err)?;
    let rdir = restore_dir(data_dir);
    fs_guard::ensure_not_reparse_dir(&rdir).map_err(map_fs_guard_err)?;
    let sdir = snapshots_dir(data_dir);
    fs_guard::ensure_not_reparse_dir(&sdir).map_err(map_fs_guard_err)?;
    let path = sdir.join(format!("{canonical_id}.json"));

    let Some(_) = fs_guard::ensure_not_reparse_file_meta(&path).map_err(map_fs_guard_err)? else {
        return Err(SessionRestoreError::NotFound);
    };
    std::fs::remove_file(&path).map_err(|_| SessionRestoreError::Io)
}

/// 清除全部合法 `<uuid>.json` 普通快照文件（保留 `config.json` 与 `.bak-corrupt-*`）。
pub fn clear_all_snapshots(data_dir: &Path) -> Result<u32, SessionRestoreError> {
    fs_guard::ensure_no_reparse_ancestors(data_dir).map_err(map_fs_guard_err)?;
    let rdir = restore_dir(data_dir);
    match fs_guard::ensure_not_reparse_dir(&rdir) {
        Ok(()) => {}
        Err(FsGuardError::NotFound) => return Ok(0),
        Err(err) => return Err(map_fs_guard_err(err)),
    }
    let sdir = snapshots_dir(data_dir);
    match fs_guard::ensure_not_reparse_dir(&sdir) {
        Ok(()) => {}
        Err(FsGuardError::NotFound) => return Ok(0),
        Err(err) => return Err(map_fs_guard_err(err)),
    }
    let entries = std::fs::read_dir(&sdir).map_err(|_| SessionRestoreError::Io)?;
    let mut removed = 0u32;
    for entry in entries {
        let entry = entry.map_err(|_| SessionRestoreError::Io)?;
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        if validate_snapshot_id(stem).is_err() {
            continue;
        }
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if fs_guard::is_reparse_point(&meta) || !meta.is_file() {
            continue;
        }
        std::fs::remove_file(&path).map_err(|_| SessionRestoreError::Io)?;
        removed = removed.saturating_add(1);
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn make_temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_session_restore_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn sanitize_keeps_valid_39_byte_sgr_and_rejects_oversized_or_too_many_params() {
        // 39 字节合法组合：1;3;4;38;2;255;255;255;48;2;255;255;255（13 参数 <= 16）
        let valid = "\x1b[1;3;4;38;2;255;255;255;48;2;255;255;255mHello\x1b[0m";
        assert_eq!("1;3;4;38;2;255;255;255;48;2;255;255;255".len(), 39);
        assert_eq!(sanitize_restore_ansi(valid), valid);

        // > 64 字节参数 SGR 丢弃且不漏出参数尾巴。
        let over_64 = format!("\x1b[{}1mOK", "1;".repeat(33));
        assert_eq!(sanitize_restore_ansi(&over_64), "OK");

        // > 16 参数（17 个，仅 33 字节）SGR 丢弃。
        let over_16 = "\x1b[1;1;1;1;1;1;1;1;1;1;1;1;1;1;1;1;1mOK";
        assert_eq!(sanitize_restore_ansi(over_16), "OK");

        // 非法 SGR 子指令（例如 RGB 分量越界、非视觉代码 6、58）丢弃。
        assert_eq!(sanitize_restore_ansi("\x1b[38;2;999;0;0mA\x1b[6mB\x1b[58;5;1mC"), "ABC");

        // 空参数 SGR（reset）与 256 色保留。
        assert_eq!(sanitize_restore_ansi("\x1b[38;5;208mhi\x1b[m"), "\x1b[38;5;208mhi\x1b[m");
    }

    #[test]
    fn sanitize_strips_all_adversarial_escape_vectors_and_preserves_fu() {
        let vectors: &[(&str, &str, &str)] = &[
            ("dsr_6n", "a\x1b[6nb", "ab"),
            ("dsr_5n", "a\x1b[5nb", "ab"),
            ("da1", "a\x1b[cb", "ab"),
            ("da2", "a\x1b[>cb", "ab"),
            ("da3", "a\x1b[=cb", "ab"),
            ("kitty_u", "a\x1b[?ub", "ab"),
            ("decid", "a\x1bZb", "ab"),
            ("ed_2j", "a\x1b[2Jb", "ab"),
            ("cup_h", "a\x1b[Hb", "ab"),
            ("alt_1049h", "a\x1b[?1049hb", "ab"),
            ("osc_133_bel", "a\x1b]133;A\x07b", "ab"),
            ("osc_52_bel", "a\x1b]52;c;YQ==\x07b", "ab"),
            ("osc_10_st", "a\x1b]10;?\x1b\\b", "ab"),
            ("osc_11_c1st", "a\x1b]11;?\u{009C}b", "ab"),
            ("osc_12_bel", "a\x1b]12;?\x07b", "ab"),
            ("osc_8_bel", "a\x1b]8;;https://evil\x07link\x1b]8;;\x07b", "alinkb"),
            ("dcs_st", "a\x1bP$q\x1b\\b", "ab"),
            ("dcs_ignores_bel", "a\x1bPabc\x07def\x1b\\b", "ab"),
            ("apc_st", "a\x1b_payload\x1b\\b", "ab"),
            ("pm_st", "a\x1b^payload\x1b\\b", "ab"),
            ("sos_st", "a\x1bXpayload\x1b\\b", "ab"),
            ("c1_csi", "a\u{009B}31mb", "ab"),
            ("c1_osc", "a\u{009D}0;t\u{009C}b", "ab"),
            ("fu_plain", "服务器正常", "服务器正常"),
            ("fu_inside_osc", "a\x1b]0;服务器\x07b", "ab"),
            ("fu_inside_dcs", "a\x1bP服务器\x1b\\b", "ab"),
            ("bidi_and_c0_and_cr", "a\u{202E}b\x00\x07\x7Fc\rd\ne\r\nf\r", "abcd\r\ne\r\nf"),
            ("charset", "a\x1b(B\x1b)0b", "ab"),
        ];
        for (name, input, expected) in vectors {
            assert_eq!(sanitize_restore_ansi(input), *expected, "vector {name}");
        }

        // '服' 的 UTF-8 字节为 [0xE6, 0x9C, 0x8D]。
        assert_eq!("服".as_bytes(), &[0xE6, 0x9C, 0x8D]);

        // 未闭合 OSC 与未闭合 CSI 达到上限后复位，不吞噬后续正文。
        let unclosed_osc = format!("\x1b]0;{}尾行中文", "x".repeat(MAX_STRING_SEQ_BYTES - 2));
        assert_eq!(sanitize_restore_ansi(&unclosed_osc), "尾行中文");

        let unclosed_csi_cn = format!("\x1b[{}恢复输出", "1".repeat(MAX_CSI_BYTES));
        assert_eq!(sanitize_restore_ansi(&unclosed_csi_cn), "恢复输出");

        let unclosed_csi_ascii = format!("\x1b[{}OK", "1".repeat(MAX_CSI_BYTES));
        assert_eq!(sanitize_restore_ansi(&unclosed_csi_ascii), "OK");
    }

    #[test]
    fn consume_string_seq_aligns_utf8_boundary_at_limit_and_saw_esc_bel() {
        // 覆盖 OSC/DCS/APC/PM/SOS 在 MAX_STRING_SEQ_BYTES 边界跨过多字节中文 '服' [0xE6, 0x9C, 0x8D]。
        let prefixes: &[(&str, &str)] = &[
            ("osc", "\x1b]0;"),
            ("dcs", "\x1bP0;"),
            ("apc", "\x1b_0;"),
            ("pm", "\x1b^0;"),
            ("sos", "\x1bX0;"),
        ];
        for (name, prefix) in prefixes {
            for pad in [
                MAX_STRING_SEQ_BYTES - 3,
                MAX_STRING_SEQ_BYTES - 4,
                MAX_STRING_SEQ_BYTES - 2,
            ] {
                let s = format!("{prefix}{}服TAIL", "x".repeat(pad));
                let out = sanitize_restore_ansi(&s);
                assert!(
                    !out.contains('\x1b') && !out.contains('\x07'),
                    "case {name} pad={pad} leaked control chars: {out:?}"
                );
                assert!(out.ends_with("TAIL"), "case {name} pad={pad} lost tail: {out:?}");
            }
            // saw_esc 恰好落在 MAX_STRING_SEQ_BYTES 处且紧跟多字节中文 '服'。
            let s_esc_fu = format!("{prefix}{}\x1b服TAIL", "x".repeat(MAX_STRING_SEQ_BYTES - 3));
            let out_esc = sanitize_restore_ansi(&s_esc_fu);
            assert!(
                !out_esc.contains('\x1b'),
                "case {name} saw_esc leaked ESC: {out_esc:?}"
            );
            assert!(
                out_esc.ends_with("TAIL"),
                "case {name} saw_esc lost tail: {out_esc:?}"
            );
        }
        // OSC 中 ESC 后紧跟 BEL 仍终止序列；DCS 中 ESC 后紧跟 BEL 不终止。
        assert_eq!(sanitize_restore_ansi("a\x1b]0;x\x1b\x07OK"), "aOK");
        assert_eq!(sanitize_restore_ansi("a\x1bP0;x\x1b\x07mid\x1b\\OK"), "aOK");
    }

    #[test]
    fn json_escape_expansion_shrinks_instead_of_payload_too_large() {
        let dir = make_temp_dir("json_escape");
        save_config_atomic(&dir, true).unwrap();

        // 1) 单行 512 KiB 双引号：原始 <= 576 KiB，清洗后 <= 512 KiB，但 JSON 转义后约 1 MiB > 576 KiB。
        let quotes = "\"".repeat(MAX_SNAPSHOT_BYTES);
        assert!(quotes.len() <= MAX_SNAPSHOT_BYTES);
        let meta = save_snapshot_atomic_and_prune(
            &dir,
            SaveSessionRestoreSnapshotInput {
                kind: SessionRestoreKind::Local,
                bookmark_id: None,
                label: "quotes".to_owned(),
                cols: 120,
                rows: 36,
                scroll_offset_from_bottom: 0,
                content_ansi: quotes,
            },
        )
        .expect("quotes snapshot should shrink and save");
        assert!(meta.truncated);
        assert_eq!(meta.line_count, 1);
        let saved_path = snapshots_dir(&dir).join(format!("{}.json", meta.id));
        assert!(std::fs::metadata(&saved_path).unwrap().len() <= MAX_SNAPSHOT_FILE_BYTES);
        let loaded = load_snapshot(&dir, &meta.id).unwrap();
        assert_eq!(loaded.line_count, 1);
        assert!(loaded.truncated);
        assert!(loaded.content_ansi.chars().all(|c| c == '"'));

        // 2) 多行引号（1000 行 x 500 个引号）按完整逻辑行头部裁剪并重算 line_count。
        let line_q = "\"".repeat(500);
        let multi_q = (0..1000).map(|_| line_q.as_str()).collect::<Vec<_>>().join("\n");
        assert!(multi_q.len() <= MAX_SNAPSHOT_BYTES);
        let meta_m = save_snapshot_atomic_and_prune(
            &dir,
            SaveSessionRestoreSnapshotInput {
                kind: SessionRestoreKind::Local,
                bookmark_id: None,
                label: "multi-quotes".to_owned(),
                cols: 100,
                rows: 30,
                scroll_offset_from_bottom: 2,
                content_ansi: multi_q,
            },
        )
        .expect("multi-line quotes should shrink and save");
        assert!(meta_m.truncated);
        let saved_path_m = snapshots_dir(&dir).join(format!("{}.json", meta_m.id));
        assert!(std::fs::metadata(&saved_path_m).unwrap().len() <= MAX_SNAPSHOT_FILE_BYTES);
        let loaded_m = load_snapshot(&dir, &meta_m.id).unwrap();
        assert_eq!(
            meta_m.line_count as usize,
            count_logical_lines(&loaded_m.content_ansi)
        );
        assert_eq!(loaded_m.line_count, meta_m.line_count);
        assert!(loaded_m.cols == 100 && loaded_m.rows == 30);

        // 3) 合法 SGR 重复（每 5 字节转义后膨胀）同样安全收敛且无残缺 SGR 片段。
        let sgr_seq = "\x1b[31m";
        let sgr_body = sgr_seq.repeat(MAX_SNAPSHOT_BYTES / sgr_seq.len());
        let meta_s = save_snapshot_atomic_and_prune(
            &dir,
            SaveSessionRestoreSnapshotInput {
                kind: SessionRestoreKind::Local,
                bookmark_id: None,
                label: "sgr".to_owned(),
                cols: 80,
                rows: 24,
                scroll_offset_from_bottom: 0,
                content_ansi: sgr_body,
            },
        )
        .expect("sgr expansion should shrink and save");
        assert!(meta_s.truncated);
        let loaded_s = load_snapshot(&dir, &meta_s.id).unwrap();
        assert!(loaded_s.content_ansi.is_empty() || loaded_s.content_ansi.starts_with("\x1b[31m"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn debug_redacts_content_ansi_and_validates_dims() {
        let secret = "SUPER_SECRET_TOKEN_XYZ";
        let input = SaveSessionRestoreSnapshotInput {
            kind: SessionRestoreKind::Local,
            bookmark_id: None,
            label: "demo".to_owned(),
            cols: 80,
            rows: 24,
            scroll_offset_from_bottom: 0,
            content_ansi: secret.to_owned(),
        };
        let input_dbg = format!("{input:?}");
        assert!(!input_dbg.contains(secret));
        assert!(input_dbg.contains("<redacted len="));

        let file = SessionRestoreSnapshotFile {
            schema_version: SESSION_RESTORE_SCHEMA_VERSION,
            id: "550e8400-e29b-41d4-a716-446655440000".to_owned(),
            kind: SessionRestoreKind::Local,
            bookmark_id: None,
            label: "demo".to_owned(),
            cols: 80,
            rows: 24,
            saved_at_unix_ms: 1,
            scroll_offset_from_bottom: 0,
            line_count: 1,
            truncated: false,
            content_ansi: secret.to_owned(),
        };
        let file_dbg = format!("{file:?}");
        assert!(!file_dbg.contains(secret));
        assert!(file_dbg.contains("<redacted len="));

        let dir = make_temp_dir("dims");
        save_config_atomic(&dir, true).unwrap();
        for (cols, rows) in [(0, 24), (80, 0), (MAX_TERMINAL_DIM + 1, 24), (80, MAX_TERMINAL_DIM + 1)] {
            assert_eq!(
                save_snapshot_atomic_and_prune(
                    &dir,
                    SaveSessionRestoreSnapshotInput {
                        kind: SessionRestoreKind::Local,
                        bookmark_id: None,
                        label: "bad-dims".to_owned(),
                        cols,
                        rows,
                        scroll_offset_from_bottom: 0,
                        content_ansi: "ok".to_owned(),
                    },
                ),
                Err(SessionRestoreError::InvalidPayload)
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_kind_bookmark_and_snapshot_id() {
        let valid_uuid = "550e8400-e29b-41d4-a716-446655440000";
        assert_eq!(validate_snapshot_id(valid_uuid), Ok(valid_uuid.to_owned()));
        for bad in [
            "../550e8400-e29b-41d4-a716-446655440000",
            "550e8400/e29b-41d4-a716-446655440000",
            "550e8400\\e29b-41d4-a716-446655440000",
            "550E8400-E29B-41D4-A716-446655440000",
            "not-a-uuid",
            "",
        ] {
            assert_eq!(
                validate_snapshot_id(bad),
                Err(SessionRestoreError::InvalidId),
                "bad id: {bad}"
            );
        }

        assert_eq!(
            validate_kind_and_bookmark(SessionRestoreKind::Local, None),
            Ok(None)
        );
        assert_eq!(
            validate_kind_and_bookmark(SessionRestoreKind::Local, Some(valid_uuid)),
            Err(SessionRestoreError::InvalidPayload)
        );
        assert_eq!(
            validate_kind_and_bookmark(SessionRestoreKind::Ssh, None),
            Ok(None)
        );
        assert_eq!(
            validate_kind_and_bookmark(SessionRestoreKind::Ssh, Some(valid_uuid)),
            Ok(Some(valid_uuid.to_owned()))
        );
        assert_eq!(
            validate_kind_and_bookmark(SessionRestoreKind::Ssh, Some("bad")),
            Err(SessionRestoreError::InvalidPayload)
        );
    }

    #[test]
    fn sanitize_and_truncate_rejects_raw_over_limit_and_trims_head_safely() {
        let too_big = "a".repeat(MAX_RAW_CONTENT_BYTES + 1);
        assert_eq!(
            sanitize_and_truncate_snapshot(&too_big, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_LINES),
            Err(SessionRestoreError::PayloadTooLarge)
        );

        // 超过 2000 行时按头部完整逻辑行裁剪。
        let many_lines: String = (0..2050)
            .map(|i| format!("line-{i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let res_lines =
            sanitize_and_truncate_snapshot(&many_lines, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_LINES)
                .unwrap();
        assert!(res_lines.truncated);
        assert_eq!(res_lines.line_count, MAX_SNAPSHOT_LINES);
        assert!(res_lines.content_ansi.starts_with("line-50\r\n"));
        assert!(res_lines.content_ansi.ends_with("line-2049"));

        // 清洗后超过 512 KiB（但原始 <= 576 KiB）时按头部完整逻辑行裁剪。
        let line_100b = "服".repeat(33); // 99 bytes
        let big_multiline = (0..5600)
            .map(|_| line_100b.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(big_multiline.len() <= MAX_RAW_CONTENT_BYTES);
        assert!(big_multiline.len() > MAX_SNAPSHOT_BYTES);
        let res_bytes =
            sanitize_and_truncate_snapshot(&big_multiline, MAX_SNAPSHOT_BYTES, 10_000).unwrap();
        assert!(res_bytes.truncated);
        assert!(res_bytes.content_ansi.len() <= MAX_SNAPSHOT_BYTES);
        assert!(std::str::from_utf8(res_bytes.content_ansi.as_bytes()).is_ok());

        // 单超长中文行（520 KiB，无换行）触发 MSRV 1.90 手写 UTF-8 字符边界回退。
        let single_long = "服".repeat(177_494); // 532,482 bytes (> 512 KiB, <= 576 KiB)
        assert!(single_long.len() > MAX_SNAPSHOT_BYTES);
        assert!(single_long.len() <= MAX_RAW_CONTENT_BYTES);
        let res_single =
            sanitize_and_truncate_snapshot(&single_long, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_LINES)
                .unwrap();
        assert!(res_single.truncated);
        assert_eq!(res_single.line_count, 1);
        assert!(res_single.content_ansi.len() <= MAX_SNAPSHOT_BYTES);
        assert!(std::str::from_utf8(res_single.content_ansi.as_bytes()).is_ok());
        assert!(res_single.content_ansi.chars().all(|c| c == '服'));
    }

    #[test]
    fn config_corrupt_fail_closed_and_backup_reset_semantics() {
        let dir = make_temp_dir("config");

        // Missing -> (Missing, false)
        assert_eq!(
            load_config(&dir),
            SessionRestoreConfigLoadResult {
                state: SessionRestoreConfigLoadState::Missing,
                persist_enabled: false,
            }
        );

        // Missing 下 reset_config_with_backup 返回 None 并写入默认 false。
        let reset_missing = reset_config_with_backup(&dir).unwrap();
        assert_eq!(reset_missing.backup_path, None);
        assert!(!reset_missing.persist_enabled);
        assert_eq!(
            load_config(&dir),
            SessionRestoreConfigLoadResult {
                state: SessionRestoreConfigLoadState::Ok,
                persist_enabled: false,
            }
        );

        // 合法切换 true -> false。
        save_config_atomic(&dir, true).unwrap();
        assert!(load_config(&dir).persist_enabled);

        // 写入损坏 JSON：load_config fail closed，save_config_atomic 拒 ConfigCorrupt 且原字节不动。
        let cfg = config_path(&dir);
        let bad_bytes = b"{not-json";
        std::fs::write(&cfg, bad_bytes).unwrap();
        assert_eq!(
            load_config(&dir).state,
            SessionRestoreConfigLoadState::Corrupt
        );
        assert_eq!(
            save_config_atomic(&dir, false),
            Err(SessionRestoreError::ConfigCorrupt)
        );
        assert_eq!(std::fs::read(&cfg).unwrap(), bad_bytes);

        // reset_config_with_backup 留 .bak-corrupt-* 并重置为默认 false。
        let reset_corrupt = reset_config_with_backup(&dir).unwrap();
        let bak = reset_corrupt.backup_path.expect("expected backup path");
        assert!(bak
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("config.json.bak-corrupt-"));
        assert_eq!(std::fs::read(&bak).unwrap(), bad_bytes);
        assert_eq!(
            load_config(&dir),
            SessionRestoreConfigLoadResult {
                state: SessionRestoreConfigLoadState::Ok,
                persist_enabled: false,
            }
        );

        // 未知版本（0 与 2）fail closed。
        for v in [0u32, 2u32] {
            std::fs::write(
                &cfg,
                format!(r#"{{"schema_version":{v},"persist_enabled":true,"extra":1}}"#),
            )
            .unwrap();
            assert_eq!(
                load_config(&dir),
                SessionRestoreConfigLoadResult {
                    state: SessionRestoreConfigLoadState::UnsupportedVersion,
                    persist_enabled: false,
                }
            );
            assert_eq!(
                save_config_atomic(&dir, true),
                Err(SessionRestoreError::ConfigCorrupt)
            );
        }

        // > 4 KiB 拒为 Corrupt。
        std::fs::write(&cfg, vec![b' '; (MAX_CONFIG_FILE_BYTES as usize) + 1]).unwrap();
        assert_eq!(
            load_config(&dir).state,
            SessionRestoreConfigLoadState::Corrupt
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fifo_same_ms_total_order_corrupt_skip_tmp_ignore_and_secondary_sanitize() {
        let dir = make_temp_dir("fifo");
        save_config_atomic(&dir, true).unwrap();

        // 同毫秒写入 12 个确定 UUID 快照，按 (saved_at_unix_ms, id) 升序仅留最新 10 个。
        let ids: Vec<Uuid> = (0u8..12)
            .map(|i| Uuid::from_bytes([0, 0, 0, 0, 0, 0, 0x40, 0, 0x80, 0, 0, 0, 0, 0, 0, i]))
            .collect();
        for (i, id) in ids.iter().enumerate() {
            let input = SaveSessionRestoreSnapshotInput {
                kind: SessionRestoreKind::Local,
                bookmark_id: None,
                label: format!("snap-{i}"),
                cols: 120,
                rows: 36,
                scroll_offset_from_bottom: i as u32,
                content_ansi: format!("body-{i}"),
            };
            save_snapshot_at(&dir, input, *id, 1_700_000_000_000).unwrap();
        }

        // 放置一个 *.tmp 残余文件、一个非 UUID .json、一个非 .json、两个损坏/未知版本 UUID .json 与一个 content_ansi 超限的快照。
        let sdir = snapshots_dir(&dir);
        std::fs::write(sdir.join("orphan.tmp"), b"partial").unwrap();
        std::fs::write(sdir.join("note.txt"), b"ignore").unwrap();
        std::fs::write(sdir.join("extra.json"), b"not-uuid").unwrap();
        let corrupt_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        std::fs::write(sdir.join(format!("{corrupt_id}.json")), b"{corrupt").unwrap();
        let unknown_ver_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        std::fs::write(
            sdir.join(format!("{unknown_ver_id}.json")),
            format!(
                r#"{{"schema_version":99,"id":"{unknown_ver_id}","kind":"local","bookmark_id":null,"label":"x","cols":80,"rows":24,"saved_at_unix_ms":1,"scroll_offset_from_bottom":0,"line_count":1,"truncated":false,"content_ansi":"hi"}}"#
            ),
        )
        .unwrap();
        let over_content_id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
        let over_content = "a".repeat(MAX_SNAPSHOT_BYTES + 1);
        std::fs::write(
            sdir.join(format!("{over_content_id}.json")),
            format!(
                r#"{{"schema_version":1,"id":"{over_content_id}","kind":"local","bookmark_id":null,"label":"x","cols":80,"rows":24,"saved_at_unix_ms":1,"scroll_offset_from_bottom":0,"line_count":1,"truncated":false,"content_ansi":"{over_content}"}}"#
            ),
        )
        .unwrap();

        let listed = list_snapshot_metas(&dir).unwrap();
        assert_eq!(listed.snapshots.len(), MAX_SNAPSHOTS);
        assert_eq!(listed.skipped_corrupt_count, 4);
        // 降序：最新（id 后缀 11）在前，最旧（id 后缀 2）在后；0 与 1 已被淘汰。
        assert_eq!(listed.snapshots[0].id, ids[11].hyphenated().to_string());
        assert_eq!(listed.snapshots[0].cols, 120);
        assert_eq!(listed.snapshots[0].rows, 36);
        assert_eq!(listed.snapshots[0].scroll_offset_from_bottom, 11);
        assert_eq!(listed.snapshots[9].id, ids[2].hyphenated().to_string());
        assert!(!sdir.join(format!("{}.json", ids[0].hyphenated())).exists());
        assert!(!sdir.join(format!("{}.json", ids[1].hyphenated())).exists());

        // 篡改磁盘快照注入危险序列与多行，load_snapshot 二次清洗并重算 line_count。
        let target_id = ids[11].hyphenated().to_string();
        let target_path = sdir.join(format!("{target_id}.json"));
        let mut doc: SessionRestoreSnapshotFile =
            serde_json::from_slice(&std::fs::read(&target_path).unwrap()).unwrap();
        doc.content_ansi =
            "hi\x1b[6n\x1b[c\x1b]52;c;YQ==\x07\x1b]133;A\x07服\n\x1b[31mred\x1b[0m".to_owned();
        doc.line_count = 999;
        std::fs::write(&target_path, serde_json::to_vec(&doc).unwrap()).unwrap();

        let loaded = load_snapshot(&dir, &target_id).unwrap();
        assert_eq!(loaded.content_ansi, "hi服\r\n\x1b[31mred\x1b[0m");
        assert_eq!(loaded.line_count, 2);

        // 关闭开关与配置损坏态下 delete_snapshot / clear_all_snapshots 仍放行！
        save_config_atomic(&dir, false).unwrap();
        delete_snapshot(&dir, &target_id).unwrap();
        assert_eq!(delete_snapshot(&dir, &target_id), Err(SessionRestoreError::NotFound));

        // 制造 config.json 损坏并留 .bak-corrupt-test 文件。
        std::fs::write(config_path(&dir), b"{broken").unwrap();
        let bak_file = restore_dir(&dir).join("config.json.bak-corrupt-123");
        std::fs::write(&bak_file, b"old").unwrap();

        let cleared = clear_all_snapshots(&dir).unwrap();
        assert_eq!(cleared, 12);
        assert!(config_path(&dir).exists());
        assert!(bak_file.exists());
        assert!(sdir.join("orphan.tmp").exists());
        assert!(sdir.join("note.txt").exists());
        assert!(sdir.join("extra.json").exists());
        assert!(!sdir.join(format!("{corrupt_id}.json")).exists());
        assert!(!sdir.join(format!("{unknown_ver_id}.json")).exists());
        assert!(!sdir.join(format!("{over_content_id}.json")).exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn fs_guard_rejects_junction_ancestor() {
        use std::process::Command;

        let dir = make_temp_dir("junction");
        let real_root = dir.join("real");
        std::fs::create_dir_all(&real_root).unwrap();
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

        let through_junc = link.join("app_data");
        std::fs::create_dir_all(&through_junc).unwrap();
        assert_eq!(
            save_config_atomic(&through_junc, true),
            Err(SessionRestoreError::ReparsePoint)
        );
        assert_eq!(
            reset_config_with_backup(&through_junc),
            Err(SessionRestoreError::ReparsePoint)
        );
        assert_eq!(
            clear_all_snapshots(&through_junc),
            Err(SessionRestoreError::ReparsePoint)
        );
        assert_eq!(
            list_snapshot_metas(&through_junc),
            Err(SessionRestoreError::ReparsePoint)
        );
        assert_eq!(
            load_config(&through_junc).state,
            SessionRestoreConfigLoadState::Corrupt
        );

        let _ = Command::new("cmd")
            .args(["/C", "rmdir", &link.to_string_lossy()])
            .status();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
