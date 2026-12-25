//! 会话日志流式 ANSI 剥离器、配额截断与 Windows 文件名/路径安全校验（M3 B6）。
//!
//! - [`StreamingAnsiStripper`]：覆盖 CSI、字符串序列（OSC/DCS/APC/PM/SOS，含 8-bit UTF-8 C1
//!   启动符与 `0xC2 0x9C` / `ESC \` 终结符）、`Charset`（`ESC ( / ) / * / + <final>`）与
//!   单字符 `ESC` 序列；**严禁单字节匹配 `0x9C`**，100% 保护 `'服'`（`[0xE6, 0x9C, 0x8D]`）等
//!   UTF-8 续字节及跨 chunk 拆分。
//! - 配额截断：[`apply_log_quota_plain`] 预留 [`CAP_NOTICE_PLAIN`] 字节并手写 UTF-8 前导字节回退
//!   （兼容 MSRV 1.90，不依赖 Rust 1.91 `str::floor_char_boundary`），保证 `bytes_written <= max_bytes`；
//!   [`apply_log_quota_raw`] 纯字节截断，不向 `.raw.log` 注入伪造文本。
//! - 路径与文件名校验：复用 [`crate::fs_guard`] 拦截保留设备名（含带扩展名）、NTFS ADS、
//!   `\\.\`/`\\?\` 设备前缀、控制/Bidi 字符与 symlink/reparse point。

use std::path::{Component, Path};

use serde::{Deserialize, Serialize};

use crate::fs_guard::{self, FsGuardError};

/// 默认会话日志目录名（位于 `<app_data_dir>/` 下）。
pub const SESSION_LOG_DIR_NAME: &str = "session-logs";
/// 单文件日志配额上限（50 MiB）。
pub const SESSION_LOG_MAX_BYTES: u64 = 50 * 1024 * 1024;
/// 会话日志标签最大 Unicode 标量值数。
pub const SESSION_LOG_MAX_LABEL_CHARS: usize = 48;
/// 未闭合 CSI 序列最大字节数上限（超出强制复位 `Normal`）。
pub const MAX_CSI_BYTES: usize = 64;
/// 未闭合字符串序列（OSC/DCS/APC/PM/SOS）最大字节数上限（超出强制复位 `Normal`）。
pub const MAX_STRING_SEQ_BYTES: usize = 4096;
/// `plain` 模式满额停记尾行提示（固定字节数，写入前预留）。
pub const CAP_NOTICE_PLAIN: &str = "\r\n[会话日志已达到 50 MiB 上限，已自动停止]\r\n";

/// UTF-8 替换字符 `U+FFFD` 字节序列。
const UTF8_REPLACEMENT: &[u8] = "\u{FFFD}".as_bytes();

/// 会话日志格式。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionLogFormat {
    Plain,
    Raw,
}

impl SessionLogFormat {
    /// 返回日志文件扩展名（不含前导 `.`）。
    pub const fn extension(self) -> &'static str {
        match self {
            Self::Plain => "log",
            Self::Raw => "raw.log",
        }
    }
}

/// 会话日志核心校验错误（固定短语、零回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SessionLogError {
    #[error("session log: invalid path")]
    InvalidPath,
    #[error("session log: invalid file name")]
    InvalidFileName,
    #[error("session log: reparse point rejected")]
    ReparsePoint,
    #[error("session log: target file already exists")]
    AlreadyExists,
    #[error("session log: expected regular file")]
    NotFile,
    #[error("session log: expected directory")]
    NotDir,
    #[error("session log: parent directory not found")]
    NotFound,
    #[error("session log: io error")]
    Io,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StringSeqKind {
    Osc,
    Dcs,
    Apc,
    Pm,
    Sos,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StripState {
    Normal,
    Esc,
    Charset,
    Csi {
        len: usize,
    },
    StringSeq {
        kind: StringSeqKind,
        len: usize,
        saw_esc: bool,
        saw_c2: bool,
    },
}

/// 跨 chunk 安全的流式 ANSI 剥离状态机（严格保护 UTF-8 `'服'` 等 `0x9C` 续字节）。
pub struct StreamingAnsiStripper {
    state: StripState,
    utf8_pending: [u8; 4],
    utf8_pending_len: usize,
}

impl Default for StreamingAnsiStripper {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamingAnsiStripper {
    /// 构造处于 `Normal` 状态的流式剥离器。
    pub const fn new() -> Self {
        Self {
            state: StripState::Normal,
            utf8_pending: [0; 4],
            utf8_pending_len: 0,
        }
    }

    /// 推送一段 PTY 原始输出字节，将剥离控制序列后的有效 UTF-8 文本追加到 `out`。
    pub fn push(&mut self, input: &[u8], out: &mut Vec<u8>) {
        for &b in input {
            self.process_byte(b, out);
        }
    }

    /// 流结束时冲刷残余 UTF-8 缓冲并丢弃未闭合尾控制序列，状态复位为 `Normal`。
    pub fn finish(&mut self, out: &mut Vec<u8>) {
        if self.utf8_pending_len > 0 {
            let pending = &self.utf8_pending[..self.utf8_pending_len];
            match std::str::from_utf8(pending) {
                Ok(valid) => out.extend_from_slice(valid.as_bytes()),
                Err(_) => out.extend_from_slice(UTF8_REPLACEMENT),
            }
            self.utf8_pending_len = 0;
        }
        self.state = StripState::Normal;
    }

    fn process_byte(&mut self, b: u8, out: &mut Vec<u8>) {
        // 使用最多 2 次迭代处理“意外字节复位 Normal 并立即重处理当前字节”。
        loop {
            match self.state {
                StripState::Normal => {
                    self.process_normal_byte(b, out);
                    return;
                }
                StripState::Esc => {
                    match b {
                        b'[' => self.state = StripState::Csi { len: 0 },
                        b']' => {
                            self.state = StripState::StringSeq {
                                kind: StringSeqKind::Osc,
                                len: 0,
                                saw_esc: false,
                                saw_c2: false,
                            }
                        }
                        b'P' => {
                            self.state = StripState::StringSeq {
                                kind: StringSeqKind::Dcs,
                                len: 0,
                                saw_esc: false,
                                saw_c2: false,
                            }
                        }
                        b'_' => {
                            self.state = StripState::StringSeq {
                                kind: StringSeqKind::Apc,
                                len: 0,
                                saw_esc: false,
                                saw_c2: false,
                            }
                        }
                        b'^' => {
                            self.state = StripState::StringSeq {
                                kind: StringSeqKind::Pm,
                                len: 0,
                                saw_esc: false,
                                saw_c2: false,
                            }
                        }
                        b'X' => {
                            self.state = StripState::StringSeq {
                                kind: StringSeqKind::Sos,
                                len: 0,
                                saw_esc: false,
                                saw_c2: false,
                            }
                        }
                        b'(' | b')' | b'*' | b'+' => self.state = StripState::Charset,
                        b'=' | b'>' | b'7' | b'8' | b'c' | b'D' | b'E' | b'M' | b'H' | b'N'
                        | b'O' | b'Z' | b'\\' => self.state = StripState::Normal,
                        _ => {
                            // 意外字节：丢弃 ESC 并回 Normal 重处理当前字节，绝不吞正文。
                            self.state = StripState::Normal;
                            continue;
                        }
                    }
                    return;
                }
                StripState::Charset => {
                    if (0x20..=0x7E).contains(&b) {
                        self.state = StripState::Normal;
                        return;
                    }
                    self.state = StripState::Normal;
                    continue;
                }
                StripState::Csi { len } => {
                    if b == 0x1B {
                        self.state = StripState::Esc;
                        return;
                    }
                    if (0x40..=0x7E).contains(&b) {
                        self.state = StripState::Normal;
                        return;
                    }
                    if (0x20..=0x3F).contains(&b) {
                        let next_len = len + 1;
                        self.state = if next_len >= MAX_CSI_BYTES {
                            StripState::Normal
                        } else {
                            StripState::Csi { len: next_len }
                        };
                        return;
                    }
                    // 非 CSI 字节（如紧跟中文 UTF-8 首字节）：强制复位 Normal 并重处理。
                    self.state = StripState::Normal;
                    continue;
                }
                StripState::StringSeq {
                    kind,
                    len,
                    saw_esc,
                    saw_c2,
                } => {
                    if saw_esc {
                        if b == b'\\' {
                            self.state = StripState::Normal;
                            return;
                        }
                        let next_len = len + 1;
                        if next_len >= MAX_STRING_SEQ_BYTES {
                            self.state = StripState::Normal;
                        } else if b == 0x1B {
                            self.state = StripState::StringSeq {
                                kind,
                                len: next_len,
                                saw_esc: true,
                                saw_c2: false,
                            };
                        } else if b == 0xC2 {
                            self.state = StripState::StringSeq {
                                kind,
                                len: next_len,
                                saw_esc: false,
                                saw_c2: true,
                            };
                        } else {
                            self.state = StripState::StringSeq {
                                kind,
                                len: next_len,
                                saw_esc: false,
                                saw_c2: false,
                            };
                        }
                        return;
                    }
                    if saw_c2 {
                        if b == 0x9C {
                            // 完整双字节 UTF-8 C1 ST (0xC2 0x9C)。
                            self.state = StripState::Normal;
                            return;
                        }
                        let next_len = len + 1;
                        if next_len >= MAX_STRING_SEQ_BYTES {
                            self.state = StripState::Normal;
                        } else if b == 0xC2 {
                            self.state = StripState::StringSeq {
                                kind,
                                len: next_len,
                                saw_esc: false,
                                saw_c2: true,
                            };
                        } else if b == 0x1B {
                            self.state = StripState::StringSeq {
                                kind,
                                len: next_len,
                                saw_esc: true,
                                saw_c2: false,
                            };
                        } else {
                            self.state = StripState::StringSeq {
                                kind,
                                len: next_len,
                                saw_esc: false,
                                saw_c2: false,
                            };
                        }
                        return;
                    }
                    // 普通 StringSeq 字节：BEL 仅闭合 OSC，严禁单独匹配 0x9C！
                    if b == 0x07 && kind == StringSeqKind::Osc {
                        self.state = StripState::Normal;
                        return;
                    }
                    let next_len = len + 1;
                    if next_len >= MAX_STRING_SEQ_BYTES {
                        self.state = StripState::Normal;
                    } else if b == 0x1B {
                        self.state = StripState::StringSeq {
                            kind,
                            len: next_len,
                            saw_esc: true,
                            saw_c2: false,
                        };
                    } else if b == 0xC2 {
                        self.state = StripState::StringSeq {
                            kind,
                            len: next_len,
                            saw_esc: false,
                            saw_c2: true,
                        };
                    } else {
                        self.state = StripState::StringSeq {
                            kind,
                            len: next_len,
                            saw_esc: false,
                            saw_c2: false,
                        };
                    }
                    return;
                }
            }
        }
    }

    fn process_normal_byte(&mut self, b: u8, out: &mut Vec<u8>) {
        if self.utf8_pending_len > 0 {
            let expected = utf8_seq_len(self.utf8_pending[0]);
            if (b & 0xC0) == 0x80 {
                self.utf8_pending[self.utf8_pending_len] = b;
                self.utf8_pending_len += 1;
                if self.utf8_pending_len == expected {
                    let seq = &self.utf8_pending[..expected];
                    self.utf8_pending_len = 0;
                    match std::str::from_utf8(seq) {
                        Ok(s) => {
                            if let Some(ch) = s.chars().next() {
                                match ch {
                                    '\u{009B}' => self.state = StripState::Csi { len: 0 },
                                    '\u{009D}' => {
                                        self.state = StripState::StringSeq {
                                            kind: StringSeqKind::Osc,
                                            len: 0,
                                            saw_esc: false,
                                            saw_c2: false,
                                        }
                                    }
                                    '\u{0090}' => {
                                        self.state = StripState::StringSeq {
                                            kind: StringSeqKind::Dcs,
                                            len: 0,
                                            saw_esc: false,
                                            saw_c2: false,
                                        }
                                    }
                                    '\u{009F}' => {
                                        self.state = StripState::StringSeq {
                                            kind: StringSeqKind::Apc,
                                            len: 0,
                                            saw_esc: false,
                                            saw_c2: false,
                                        }
                                    }
                                    '\u{009E}' => {
                                        self.state = StripState::StringSeq {
                                            kind: StringSeqKind::Pm,
                                            len: 0,
                                            saw_esc: false,
                                            saw_c2: false,
                                        }
                                    }
                                    '\u{0098}' => {
                                        self.state = StripState::StringSeq {
                                            kind: StringSeqKind::Sos,
                                            len: 0,
                                            saw_esc: false,
                                            saw_c2: false,
                                        }
                                    }
                                    _ => out.extend_from_slice(s.as_bytes()),
                                }
                            }
                        }
                        Err(_) => out.extend_from_slice(UTF8_REPLACEMENT),
                    }
                }
                return;
            }
            // 未完成 UTF-8 序列遇到非续字节：先发 U+FFFD，再正常处理当前字节。
            out.extend_from_slice(UTF8_REPLACEMENT);
            self.utf8_pending_len = 0;
        }

        if b == 0x1B {
            self.state = StripState::Esc;
        } else if b <= 0x7F {
            out.push(b);
        } else if utf8_seq_len(b) > 0 {
            self.utf8_pending[0] = b;
            self.utf8_pending_len = 1;
        } else {
            out.extend_from_slice(UTF8_REPLACEMENT);
        }
    }
}

#[inline]
const fn utf8_seq_len(lead: u8) -> usize {
    match lead {
        0xC2..=0xDF => 2,
        0xE0..=0xEF => 3,
        0xF0..=0xF4 => 4,
        _ => 0,
    }
}

/// 向下回退到合法 UTF-8 字符边界（兼容 MSRV 1.90，不依赖 `str::floor_char_boundary`）。
pub fn floor_utf8_char_boundary(bytes: &[u8], max_len: usize) -> usize {
    if max_len >= bytes.len() {
        return bytes.len();
    }
    let mut idx = max_len;
    while idx > 0 && (bytes[idx] & 0xC0) == 0x80 {
        idx -= 1;
    }
    idx
}

/// 判断给定配额是否足够容纳 [`CAP_NOTICE_PLAIN`] 尾行。
pub const fn can_fit_cap_notice_plain(max_bytes: u64) -> bool {
    max_bytes >= CAP_NOTICE_PLAIN.len() as u64
}

/// `plain` 模式配额截断：预留 [`CAP_NOTICE_PLAIN`] 字节并按 UTF-8 字符边界向下回退。
///
/// 返回 `(slice_to_write, cap_reached)`。
/// 保证在 `max_bytes >= CAP_NOTICE_PLAIN.len()` 时，`written + slice.len() + CAP_NOTICE_PLAIN.len() <= max_bytes`。
/// 若极小测试配额 `< CAP_NOTICE_PLAIN.len()`，调用方应结合 [`can_fit_cap_notice_plain`] 跳过写入尾行。
pub fn apply_log_quota_plain(written: u64, max_bytes: u64, chunk: &[u8]) -> (&[u8], bool) {
    let body_limit = if can_fit_cap_notice_plain(max_bytes) {
        max_bytes - CAP_NOTICE_PLAIN.len() as u64
    } else {
        max_bytes
    };
    let remaining = usize::try_from(body_limit.saturating_sub(written)).unwrap_or(usize::MAX);
    if remaining == 0 {
        return (&[], true);
    }
    if chunk.len() <= remaining {
        return (chunk, false);
    }
    let safe_len = floor_utf8_char_boundary(chunk, remaining);
    (&chunk[..safe_len], true)
}

/// `raw` 模式配额截断：纯字节截断，不向原始字节流注入任何非远端文本。
pub fn apply_log_quota_raw(written: u64, max_bytes: u64, chunk: &[u8]) -> (&[u8], bool) {
    let remaining = usize::try_from(max_bytes.saturating_sub(written)).unwrap_or(usize::MAX);
    if remaining == 0 {
        return (&[], true);
    }
    if chunk.len() <= remaining {
        return (chunk, false);
    }
    (&chunk[..remaining], true)
}

/// 清洗会话日志标签，确保可用于默认日志文件名且规避 Windows 保留设备名与非法字符。
pub fn sanitize_log_label(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(SESSION_LOG_MAX_LABEL_CHARS * 4));
    let mut prev_dash = false;
    for ch in raw.chars() {
        let is_bad = crate::credential_target::is_forbidden_target_char(ch)
            || ch.is_whitespace()
            || matches!(
                ch,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            );
        if is_bad || ch == '-' {
            if !prev_dash && !cleaned.is_empty() {
                cleaned.push('-');
                prev_dash = true;
            }
        } else {
            cleaned.push(ch);
            prev_dash = false;
        }
    }
    let mut collapsed = cleaned;
    while collapsed.contains("..") {
        collapsed = collapsed.replace("..", ".");
    }
    let truncated: String = collapsed
        .chars()
        .take(SESSION_LOG_MAX_LABEL_CHARS)
        .collect();
    let trimmed = truncated.trim_matches(|c: char| c == '.' || c == '-' || c == ' ');
    let base = if trimmed.is_empty() {
        "session".to_owned()
    } else {
        trimmed.to_owned()
    };
    if fs_guard::is_windows_reserved_device_name(&base) {
        format!("log-{base}")
    } else {
        base
    }
}

fn sanitize_ascii_token(raw: &str, fallback: &str) -> String {
    let out: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(32)
        .collect();
    if out.is_empty() {
        fallback.to_owned()
    } else {
        out
    }
}

/// 生成默认会话日志文件名：`{label}-{ts}-s{id}-{seq}.{ext}`。
pub fn default_log_file_name(
    label: &str,
    ts: &str,
    session_id: &str,
    seq: u64,
    format: SessionLogFormat,
) -> String {
    let safe_label = sanitize_log_label(label);
    let safe_ts = sanitize_ascii_token(ts, "0");
    let safe_id = sanitize_ascii_token(session_id, "0");
    format!(
        "{safe_label}-{safe_ts}-s{safe_id}-{seq}.{}",
        format.extension()
    )
}

fn is_invalid_windows_filename_chars(name: &str) -> bool {
    name.chars().any(|c| {
        matches!(
            c,
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
        )
    })
}

fn validate_single_file_name(file_name: &str) -> Result<(), SessionLogError> {
    if file_name.is_empty()
        || file_name == "."
        || file_name == ".."
        || file_name.ends_with('.')
        || file_name.ends_with(' ')
    {
        return Err(SessionLogError::InvalidFileName);
    }
    if fs_guard::has_forbidden_path_chars(file_name)
        || fs_guard::has_windows_device_prefix(file_name)
        || fs_guard::has_ntfs_ads_colon(file_name, false)
        || is_invalid_windows_filename_chars(file_name)
        || fs_guard::is_windows_reserved_device_name(file_name)
    {
        return Err(SessionLogError::InvalidFileName);
    }
    let mut comps = Path::new(file_name).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(()),
        _ => Err(SessionLogError::InvalidFileName),
    }
}

/// 严格校验待删除的会话日志文件名（仅允许单段普通文件名）。
pub fn validate_log_delete_file_name(file_name: &str) -> Result<(), SessionLogError> {
    validate_single_file_name(file_name)
}

/// 严格校验用户自定义会话日志输出路径。
///
/// - 必须为绝对路径；
/// - 禁止设备前缀（`\\.\` / `\\?\`）、NTFS ADS 冒号（仅盘符 `X:\` 例外）、控制/Bidi 字符；
/// - 禁止 `.part` 后缀及 Windows 保留设备名（含带扩展名形式如 `CON.log`、`nul.raw.log`）；
/// - 父目录必须存在且非 symlink / Windows reparse point；
/// - 目标文件必须不存在（拒绝覆盖已有文件或重解析点）。
pub fn validate_custom_log_path(path: &Path) -> Result<(), SessionLogError> {
    let raw = path.to_str().ok_or(SessionLogError::InvalidPath)?;
    if raw.is_empty()
        || fs_guard::has_forbidden_path_chars(raw)
        || fs_guard::has_windows_device_prefix(raw)
        || fs_guard::has_ntfs_ads_colon(raw, true)
    {
        return Err(SessionLogError::InvalidPath);
    }
    if !path.is_absolute() {
        return Err(SessionLogError::InvalidPath);
    }
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or(SessionLogError::InvalidPath)?;
    validate_single_file_name(file_name).map_err(|_| SessionLogError::InvalidPath)?;
    if file_name.to_ascii_lowercase().ends_with(".part") {
        return Err(SessionLogError::InvalidPath);
    }
    let parent = path.parent().ok_or(SessionLogError::InvalidPath)?;
    let map_fs_err = |e: FsGuardError| match e {
        FsGuardError::ReparsePoint => SessionLogError::ReparsePoint,
        FsGuardError::NotDir => SessionLogError::NotDir,
        FsGuardError::NotFound => SessionLogError::NotFound,
        _ => SessionLogError::Io,
    };
    fs_guard::ensure_not_reparse_dir(parent).map_err(map_fs_err)?;
    fs_guard::ensure_no_reparse_ancestors(parent).map_err(map_fs_err)?;
    match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Ok(meta) => {
            if fs_guard::is_reparse_point(&meta) {
                Err(SessionLogError::ReparsePoint)
            } else {
                Err(SessionLogError::AlreadyExists)
            }
        }
        Err(_) => Err(SessionLogError::Io),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn make_temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_session_log_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn strip_byte_by_byte(input: &[u8]) -> Vec<u8> {
        let mut s = StreamingAnsiStripper::new();
        let mut out = Vec::new();
        for chunk in input.chunks(1) {
            s.push(chunk, &mut out);
        }
        s.finish(&mut out);
        out
    }

    #[test]
    fn stripper_preserves_fu_utf8_across_1_byte_chunks() {
        // '服' = [0xE6, 0x9C, 0x8D]，中间字节 0x9C 绝不能被误判为单字节 ST。
        let fu = "服".as_bytes();
        assert_eq!(fu, &[0xE6, 0x9C, 0x8D]);

        let mut input = Vec::new();
        input.extend_from_slice(b"\x1b[31m");
        input.extend_from_slice("服务器连接成功".as_bytes());
        input.extend_from_slice(b"\x1b[0m\r\n");

        let stripped = strip_byte_by_byte(&input);
        assert_eq!(std::str::from_utf8(&stripped).unwrap(), "服务器连接成功\r\n");

        // 显式双 chunk 拆分 [0xE6, 0x9C] + [0x8D]。
        let mut s = StreamingAnsiStripper::new();
        let mut out = Vec::new();
        s.push(&[0xE6, 0x9C], &mut out);
        assert!(out.is_empty());
        s.push(&[0x8D], &mut out);
        s.finish(&mut out);
        assert_eq!(std::str::from_utf8(&out).unwrap(), "服");
    }

    #[test]
    fn stripper_handles_all_string_seqs_and_fu_inside_them() {
        // OSC / DCS / APC / PM / SOS 体内含 '服' (0x9C 续字节) 绝不能提前误闭合。
        let cases: &[(&str, &[u8])] = &[
            ("osc_bel", b"\x1b]0;\xe6\x9c\x8d\xe5\x8a\xa1\x07OK"),
            ("osc_esc_st", b"\x1b]0;\xe6\x9c\x8d\x1b\\OK"),
            ("osc_c1_st", b"\x1b]0;\xe6\x9c\x8d\xc2\x9cOK"),
            ("c1_osc", b"\xc2\x9d0;\xe6\x9c\x8d\xc2\x9cOK"),
            ("dcs_esc_st", b"\x1bP1$r\xe6\x9c\x8d\x1b\\OK"),
            ("dcs_c1_st", b"\xc2\x901$r\xe6\x9c\x8d\xc2\x9cOK"),
            ("apc_esc_st", b"\x1b_\xe6\x9c\x8d\x1b\\OK"),
            ("apc_c1_st", b"\xc2\x9f\xe6\x9c\x8d\xc2\x9cOK"),
            ("pm_esc_st", b"\x1b^\xe6\x9c\x8d\x1b\\OK"),
            ("pm_c1_st", b"\xc2\x9e\xe6\x9c\x8d\xc2\x9cOK"),
            ("sos_esc_st", b"\x1bX\xe6\x9c\x8d\x1b\\OK"),
            ("sos_c1_st", b"\xc2\x98\xe6\x9c\x8d\xc2\x9cOK"),
            // BEL 仅闭合 OSC，不误闭合 DCS / APC / PM / SOS。
            ("dcs_ignores_bel", b"\x1bPabc\x07def\x1b\\OK"),
            ("apc_ignores_bel", b"\x1b_abc\x07def\x1b\\OK"),
            // C1 CSI。
            ("c1_csi", b"\xc2\x9b32mOK\xc2\x9b0m"),
            // Charset 与单字符 ESC。
            ("charset", b"\x1b(B\x1b)0\x1b*A\x1b+BOK"),
            ("single_esc", b"\x1b=\x1b>\x1b7\x1b8\x1bc\x1bD\x1bE\x1bMOK"),
            // Esc 态遇意外字节：丢弃 ESC 并回 Normal 重处理当前字节，不吞正文。
            ("esc_unexpected", b"\x1b!OK"),
        ];
        for (name, input) in cases {
            let out = strip_byte_by_byte(input);
            let expected = if *name == "esc_unexpected" {
                "!OK"
            } else {
                "OK"
            };
            assert_eq!(
                std::str::from_utf8(&out).unwrap(),
                expected,
                "case {name} failed"
            );
        }
    }

    #[test]
    fn stripper_resets_unclosed_string_seq_and_csi_without_swallowing_tail() {
        // 4096B 未闭合 StringSeq（含 "0;" 2 字节在内正好 4096B 载荷）复位后不吞后续中文。
        let mut big_osc = Vec::from(&b"\x1b]0;"[..]);
        big_osc.extend(std::iter::repeat_n(b'x', MAX_STRING_SEQ_BYTES - 2));
        big_osc.extend_from_slice("尾行中文".as_bytes());
        let out_osc = strip_byte_by_byte(&big_osc);
        assert_eq!(std::str::from_utf8(&out_osc).unwrap(), "尾行中文");

        // 64B 未闭合 CSI 复位后不吞后续中文。
        let mut big_csi = Vec::from(&b"\x1b["[..]);
        big_csi.extend(std::iter::repeat_n(b'1', MAX_CSI_BYTES));
        big_csi.extend_from_slice("恢复输出".as_bytes());
        let out_csi = strip_byte_by_byte(&big_csi);
        assert_eq!(std::str::from_utf8(&out_csi).unwrap(), "恢复输出");

        // 残缺尾 UTF-8 在 finish() 输出 U+FFFD；合法尾部中文完整吐出。
        let mut s = StreamingAnsiStripper::new();
        let mut out = Vec::new();
        s.push(&[0xE6, 0x9C], &mut out);
        s.finish(&mut out);
        assert_eq!(std::str::from_utf8(&out).unwrap(), "\u{FFFD}");

        let mut s2 = StreamingAnsiStripper::new();
        let mut out2 = Vec::new();
        s2.push("你好".as_bytes(), &mut out2);
        s2.finish(&mut out2);
        assert_eq!(std::str::from_utf8(&out2).unwrap(), "你好");
    }

    #[test]
    fn quota_plain_backs_off_utf8_boundary_and_reserves_notice() {
        let notice_len = CAP_NOTICE_PLAIN.len() as u64;
        // body_limit = 4，'a'(0..1) + '服'(1..4) 完整落在边界上，不回退。
        let max_bytes = notice_len + 4;
        let data = "a服z".as_bytes(); // [b'a', 0xE6, 0x9C, 0x8D, b'z'] -> len 5
        let (slice, hit_cap) = apply_log_quota_plain(0, max_bytes, data);
        assert!(hit_cap);
        assert_eq!(slice, "a服".as_bytes());
        assert!(std::str::from_utf8(slice).is_ok());
        assert!(slice.len() as u64 + notice_len <= max_bytes);

        // body_limit = 3，恰好落在 '服' (1..4) 内部 -> 向下回退到 b"a"。
        let max_bytes_3 = notice_len + 3;
        let (slice3, hit_cap3) = apply_log_quota_plain(0, max_bytes_3, "a服".as_bytes());
        assert!(hit_cap3);
        assert_eq!(slice3, b"a");
        assert!(slice3.len() as u64 + notice_len <= max_bytes_3);

        // body_limit = 2，同样落在 '服' (1..4) 内部 -> 向下回退到 b"a"。
        let max_bytes_2 = notice_len + 2;
        let (slice2, hit_cap2) = apply_log_quota_plain(0, max_bytes_2, "a服".as_bytes());
        assert!(hit_cap2);
        assert_eq!(slice2, b"a");
        assert!(slice2.len() as u64 + notice_len <= max_bytes_2);

        // 极小配额 < CAP_NOTICE_PLAIN.len()：不写尾行、UTF-8 边界回退且不超额。
        let tiny_max = 3;
        assert!(!can_fit_cap_notice_plain(tiny_max));
        let (tiny_slice, tiny_cap) = apply_log_quota_plain(0, tiny_max, "a服".as_bytes());
        assert!(tiny_cap);
        assert_eq!(tiny_slice, b"a");
        assert!(tiny_slice.len() as u64 <= tiny_max);

        // 极小配额 = 4 且输入 len = 5：完整保留 "a服" 并触发 cap_reached。
        let (tiny_slice4, tiny_cap4) = apply_log_quota_plain(0, 4, "a服z".as_bytes());
        assert!(tiny_cap4);
        assert_eq!(tiny_slice4, "a服".as_bytes());
        assert!(tiny_slice4.len() as u64 <= 4);

        // raw 模式纯字节截断，无 UTF-8 回退。
        let (raw_slice, raw_cap) = apply_log_quota_raw(0, 3, "a服".as_bytes());
        assert!(raw_cap);
        assert_eq!(raw_slice, &[b'a', 0xE6, 0x9C]);
    }

    #[test]
    fn label_delete_name_and_custom_path_security_matrix() {
        assert_eq!(sanitize_log_label("CON"), "log-CON");
        assert_eq!(sanitize_log_label("con.log"), "log-con.log");
        assert_eq!(sanitize_log_label("nul.raw.log"), "log-nul.raw.log");
        assert_eq!(sanitize_log_label("   "), "session");
        assert_eq!(sanitize_log_label("a/b\\c:d*e?f"), "a-b-c-d-e-f");
        assert_eq!(sanitize_log_label("a....b"), "a.b");
        assert_eq!(sanitize_log_label("prod\u{202E}ssh"), "prod-ssh");
        assert!(sanitize_log_label(&"x".repeat(80)).chars().count() <= SESSION_LOG_MAX_LABEL_CHARS);

        let name = default_log_file_name("prod", "20261222", "abc1", 1, SessionLogFormat::Plain);
        assert_eq!(name, "prod-20261222-sabc1-1.log");
        let raw_name = default_log_file_name("CON", "20261222", "abc1", 2, SessionLogFormat::Raw);
        assert_eq!(raw_name, "log-CON-20261222-sabc1-2.raw.log");

        // delete_file_name 矩阵。
        assert!(validate_log_delete_file_name("ok-session.log").is_ok());
        assert!(validate_log_delete_file_name("ok-session.raw.log").is_ok());
        for bad in [
            "",
            ".",
            "..",
            "../a.log",
            r"a\b.log",
            "a/b.log",
            "a.log:ads",
            "CON",
            "CON.log",
            "nul.raw.log",
            "COM1",
            "LPT9.log",
            "bad\u{202E}.log",
            "bad\x00.log",
            "bad.",
            "bad ",
            r"\\.\NUL",
        ] {
            assert!(
                validate_log_delete_file_name(bad).is_err(),
                "delete name should be rejected: {bad:?}"
            );
        }

        // custom_log_path 矩阵。
        let dir = make_temp_dir("paths");
        let ok_path = dir.join("my-session.log");
        assert!(validate_custom_log_path(&ok_path).is_ok());

        let existing = dir.join("existing.log");
        std::fs::write(&existing, b"keep").unwrap();
        assert_eq!(
            validate_custom_log_path(&existing),
            Err(SessionLogError::AlreadyExists)
        );

        assert_eq!(
            validate_custom_log_path(&dir.join("CON.log")),
            Err(SessionLogError::InvalidPath)
        );
        assert_eq!(
            validate_custom_log_path(&dir.join("nul.raw.log")),
            Err(SessionLogError::InvalidPath)
        );
        assert_eq!(
            validate_custom_log_path(&dir.join("foo.log.part")),
            Err(SessionLogError::InvalidPath)
        );
        assert_eq!(
            validate_custom_log_path(&dir.join("bad\u{202E}.log")),
            Err(SessionLogError::InvalidPath)
        );
        assert_eq!(
            validate_custom_log_path(Path::new("relative.log")),
            Err(SessionLogError::InvalidPath)
        );
        assert_eq!(
            validate_custom_log_path(Path::new(r"\\.\NUL")),
            Err(SessionLogError::InvalidPath)
        );
        assert_eq!(
            validate_custom_log_path(Path::new(r"\\?\C:\a.log")),
            Err(SessionLogError::InvalidPath)
        );
        assert_eq!(
            validate_custom_log_path(Path::new(r"C:\foo.log:ads")),
            Err(SessionLogError::InvalidPath)
        );
        assert_eq!(
            validate_custom_log_path(&dir.join("missing_parent").join("a.log")),
            Err(SessionLogError::NotFound)
        );

        #[cfg(windows)]
        {
            use std::process::Command;
            let real_dir = dir.join("real_parent");
            let sub = real_dir.join("sub");
            std::fs::create_dir_all(&sub).unwrap();
            let junc = dir.join("junc_parent");
            let status = Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &junc.to_string_lossy(),
                    &real_dir.to_string_lossy(),
                ])
                .status();
            if matches!(status, Ok(s) if s.success()) {
                assert_eq!(
                    validate_custom_log_path(&junc.join("sub").join("a.log")),
                    Err(SessionLogError::ReparsePoint)
                );
                let _ = Command::new("cmd")
                    .args(["/C", "rmdir", &junc.to_string_lossy()])
                    .status();
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
