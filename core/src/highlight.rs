//! 自定义终端高亮规则模型、校验、原子持久化与真线性匹配（M3 B6）。
//!
//! - 零新增依赖：采用 `literal` 与受限安全 `wildcard`（`*`/`?` 及 `\*`/`\?`/`\\` 转义）。
//! - 免疫 ReDoS 与失控退化：保存/规范化时将连续未转义 `**` 合并为 `*`；
//!   匹配器按未转义 `*` 分段做顺序贪心首次命中——大小写敏感且无 `?` 的纯字面量段走
//!   `str::find` 快速路径（真 `O(N + M)`），含 `?` 或大小写不敏感段使用朴素扫描并由
//!   `ops_budget = 50_000`（[`HIGHLIGHT_MAX_OPS_PER_FRAME`]）兜底防止卡顿。
//! - Unicode codepoint 对齐：所有索引均为标量值（`char`）下标，与前端 `IBufferLine.getCell` 映射一致。
//! - 损坏/未知版本 fail closed：原字节绝不自动覆盖；仅显式 [`backup_and_reset_highlight_rules`]
//!   先流式备份为 `.bak-corrupt-{unix_ms}[-<n>]` 再写入空 v1。

use std::collections::HashSet;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::credential_target::is_forbidden_target_char;
use crate::fs_guard::{self, FsGuardError};

/// 默认高亮规则文件名（`<app_data_dir>/highlight_rules.json`）。
pub const HIGHLIGHT_FILE_NAME: &str = "highlight_rules.json";
/// 当前高亮规则 schema 版本。
pub const HIGHLIGHT_SCHEMA_VERSION: u32 = 1;
/// 单文件最大规则条数。
pub const MAX_HIGHLIGHT_RULES: usize = 64;
/// 单条规则名称最大 Unicode 标量值数。
pub const MAX_NAME_CHARS: usize = 64;
/// 单条规则模式最大 Unicode 标量值数。
pub const MAX_PATTERN_CHARS: usize = 128;
/// 规则文件最大字节数（64 KiB，防异常大文件 OOM）。
pub const MAX_HIGHLIGHT_FILE_BYTES: u64 = 64 * 1024;
/// 单帧最大比较步数预算。
pub const HIGHLIGHT_MAX_OPS_PER_FRAME: usize = 50_000;
/// 单行最大扫描 Unicode 标量值数。
pub const HIGHLIGHT_MAX_SCAN_CHARS_PER_LINE: usize = 500;
/// 单条规则在单行内最多返回命中数。
pub const HIGHLIGHT_MAX_HITS_PER_RULE_PER_LINE: usize = 8;

/// 损坏备份标签白名单。
const ALLOWED_BACKUP_TAGS: [&str; 1] = ["corrupt"];

fn default_true() -> bool {
    true
}

/// 语义高亮预设色板（6 档，对应前端 `tokens.css` 精确混色契约）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HighlightPreset {
    Info,
    Success,
    Warning,
    Danger,
    Accent,
    Muted,
}

/// 高亮匹配模式。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HighlightMatchMode {
    Literal,
    Wildcard,
}

/// 高亮规则加载状态（前后端统一 `snake_case`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HighlightLoadState {
    Ok,
    Missing,
    Corrupt,
    UnsupportedVersion,
    Io,
}

/// 高亮规则错误（固定短语、零回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum HighlightError {
    #[error("highlight: invalid rule")]
    InvalidRule,
    #[error("highlight: too many rules")]
    TooManyRules,
    #[error("highlight: file is corrupt")]
    Corrupt,
    #[error("highlight: unsupported schema version")]
    UnsupportedVersion,
    #[error("highlight: reparse point rejected")]
    ReparsePoint,
    #[error("highlight: io error")]
    Io,
}

/// 单条自定义高亮规则。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HighlightRule {
    pub id: Uuid,
    pub name: String,
    pub pattern: String,
    pub match_mode: HighlightMatchMode,
    pub preset: HighlightPreset,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// `<app_data_dir>/highlight_rules.json` 持久化模型。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HighlightRulesFile {
    pub schema_version: u32,
    pub rules: Vec<HighlightRule>,
}

/// 加载结果（损坏/未来版本 fail closed，返回空规则并保留状态供 UI 提示）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HighlightLoadResult {
    pub state: HighlightLoadState,
    pub rules: Vec<HighlightRule>,
}

/// 重置结果（`Missing` 态返回 `backup_path: None`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HighlightResetResult {
    pub rules: Vec<HighlightRule>,
    pub backup_path: Option<PathBuf>,
}

/// 仅探测 `schema_version`，避免未来版本因新增字段被 `deny_unknown_fields` 误报为 `Corrupt`。
#[derive(Deserialize)]
struct VersionProbe {
    schema_version: Option<u32>,
}

/// 校验并规范化 wildcard 模式：拒绝末尾孤立 `\`，将连续未转义 `**` 合并为单个 `*`（保留 `\*`/`\?`/`\\`）。
pub fn normalize_wildcard_pattern(pattern: &str) -> Result<String, HighlightError> {
    let mut out = String::with_capacity(pattern.len());
    let mut chars = pattern.chars();
    let mut prev_was_unescaped_star = false;
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            let Some(next) = chars.next() else {
                return Err(HighlightError::InvalidRule);
            };
            out.push('\\');
            out.push(next);
            prev_was_unescaped_star = false;
        } else if ch == '*' {
            if !prev_was_unescaped_star {
                out.push('*');
                prev_was_unescaped_star = true;
            }
        } else {
            out.push(ch);
            prev_was_unescaped_star = false;
        }
    }
    Ok(out)
}

/// 校验并规范化单条高亮规则。
pub fn validate_and_normalize_rule(rule: &HighlightRule) -> Result<HighlightRule, HighlightError> {
    let name_len = rule.name.chars().count();
    if name_len == 0 || name_len > MAX_NAME_CHARS || rule.name.trim().is_empty() {
        return Err(HighlightError::InvalidRule);
    }
    if rule.name.chars().any(is_forbidden_target_char) {
        return Err(HighlightError::InvalidRule);
    }
    let pattern_len = rule.pattern.chars().count();
    if pattern_len == 0 || pattern_len > MAX_PATTERN_CHARS {
        return Err(HighlightError::InvalidRule);
    }
    if rule.pattern.chars().any(is_forbidden_target_char) {
        return Err(HighlightError::InvalidRule);
    }
    let normalized_pattern = match rule.match_mode {
        HighlightMatchMode::Literal => rule.pattern.clone(),
        HighlightMatchMode::Wildcard => normalize_wildcard_pattern(&rule.pattern)?,
    };
    let mut normalized = rule.clone();
    normalized.pattern = normalized_pattern;
    Ok(normalized)
}

/// 校验并规范化整组高亮规则（上限 64 条、ID 唯一）。
pub fn validate_and_normalize_rules(
    rules: &[HighlightRule],
) -> Result<Vec<HighlightRule>, HighlightError> {
    if rules.len() > MAX_HIGHLIGHT_RULES {
        return Err(HighlightError::TooManyRules);
    }
    let mut seen_ids = HashSet::with_capacity(rules.len());
    let mut out = Vec::with_capacity(rules.len());
    for rule in rules {
        if !seen_ids.insert(rule.id) {
            return Err(HighlightError::InvalidRule);
        }
        out.push(validate_and_normalize_rule(rule)?);
    }
    Ok(out)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WildToken {
    Char(char),
    AnyOne,
}

fn compile_segments(pattern: &str, mode: HighlightMatchMode) -> Vec<Vec<WildToken>> {
    match mode {
        HighlightMatchMode::Literal => {
            let seg: Vec<WildToken> = pattern.chars().map(WildToken::Char).collect();
            if seg.is_empty() {
                Vec::new()
            } else {
                vec![seg]
            }
        }
        HighlightMatchMode::Wildcard => {
            let mut segments = Vec::new();
            let mut current = Vec::new();
            let mut chars = pattern.chars();
            while let Some(ch) = chars.next() {
                if ch == '\\' {
                    if let Some(next) = chars.next() {
                        current.push(WildToken::Char(next));
                    } else {
                        return Vec::new();
                    }
                } else if ch == '*' {
                    if !current.is_empty() {
                        segments.push(std::mem::take(&mut current));
                    }
                } else if ch == '?' {
                    current.push(WildToken::AnyOne);
                } else {
                    current.push(WildToken::Char(ch));
                }
            }
            if !current.is_empty() {
                segments.push(current);
            }
            segments
        }
    }
}

#[inline]
fn chars_match(line_ch: char, pat_ch: char, case_sensitive: bool) -> bool {
    if case_sensitive || line_ch == pat_ch {
        return line_ch == pat_ch;
    }
    if line_ch.is_ascii() && pat_ch.is_ascii() {
        return line_ch.eq_ignore_ascii_case(&pat_ch);
    }
    line_ch.to_lowercase().eq(pat_ch.to_lowercase())
}

fn segment_as_literal(seg: &[WildToken]) -> Option<String> {
    let mut s = String::with_capacity(seg.len());
    for tok in seg {
        match *tok {
            WildToken::Char(ch) => s.push(ch),
            WildToken::AnyOne => return None,
        }
    }
    Some(s)
}

fn find_segment_literal_fast(
    line_scan: &str,
    char_byte_offsets: &[usize],
    lit: &str,
    lit_char_len: usize,
    start: usize,
    ops_budget: &mut usize,
) -> Option<usize> {
    let total_chars = char_byte_offsets.len().saturating_sub(1);
    if lit.is_empty() || lit_char_len > total_chars.saturating_sub(start) || *ops_budget == 0 {
        return None;
    }
    let start_byte = char_byte_offsets[start];
    let haystack = &line_scan[start_byte..];
    match haystack.find(lit) {
        Some(rel_byte) => {
            let abs_byte = start_byte + rel_byte;
            let match_char = char_byte_offsets
                .binary_search(&abs_byte)
                .expect("utf-8 char boundary");
            // 线性快速路径按实际扫描字符数（O(N+M)）扣减预算，避免长单段饿死后续规则。
            let cost = (match_char - start).saturating_add(lit_char_len);
            *ops_budget = ops_budget.saturating_sub(cost);
            Some(match_char)
        }
        None => {
            let cost = total_chars.saturating_sub(start).saturating_add(lit_char_len);
            *ops_budget = ops_budget.saturating_sub(cost);
            None
        }
    }
}

fn find_segment_from(
    line_chars: &[char],
    seg: &[WildToken],
    start: usize,
    case_sensitive: bool,
    ops_budget: &mut usize,
) -> Option<usize> {
    if seg.is_empty() || seg.len() > line_chars.len().saturating_sub(start) {
        return None;
    }
    // 朴素分段匹配上限由 `ops_budget`（默认 `HIGHLIGHT_MAX_OPS_PER_FRAME = 50_000`）兜底。
    let last_start = line_chars.len() - seg.len();
    let mut pos = start;
    while pos <= last_start {
        if *ops_budget == 0 {
            return None;
        }
        let mut matched = true;
        for (offset, tok) in seg.iter().enumerate() {
            if *ops_budget == 0 {
                return None;
            }
            *ops_budget -= 1;
            let ok = match *tok {
                WildToken::AnyOne => true,
                WildToken::Char(pat_ch) => chars_match(line_chars[pos + offset], pat_ch, case_sensitive),
            };
            if !ok {
                matched = false;
                break;
            }
        }
        if matched {
            return Some(pos);
        }
        pos += 1;
    }
    None
}

/// 在单行上按 Unicode codepoint 索引执行分段字面量匹配（无回溯）。
///
/// 大小写敏感且无 `?` 的纯字面量段走 `str::find` 快速路径（真 `O(N + M)`）；
/// 其余段使用朴素扫描并由 `ops_budget`（`50_000`）兜底。
/// 返回 `(start_cp, end_cp)` 半开区间（仅扫描前 [`HIGHLIGHT_MAX_SCAN_CHARS_PER_LINE`] 个 codepoint）。
pub fn find_matches(
    line: &str,
    rule: &HighlightRule,
    max_hits: usize,
    ops_budget: &mut usize,
) -> Vec<(usize, usize)> {
    if !rule.enabled || max_hits == 0 || *ops_budget == 0 || rule.pattern.is_empty() {
        return Vec::new();
    }
    let segments = compile_segments(&rule.pattern, rule.match_mode);
    if segments.is_empty() {
        return Vec::new();
    }
    let line_chars: Vec<char> = line
        .chars()
        .take(HIGHLIGHT_MAX_SCAN_CHARS_PER_LINE)
        .collect();
    if line_chars.is_empty() {
        return Vec::new();
    }

    let lit_segments: Option<Vec<Option<String>>> = if rule.case_sensitive {
        Some(segments.iter().map(|s| segment_as_literal(s)).collect())
    } else {
        None
    };
    let (line_scan, char_byte_offsets) = if lit_segments
        .as_ref()
        .is_some_and(|v| v.iter().any(|x| x.is_some()))
    {
        let mut offsets = Vec::with_capacity(line_chars.len() + 1);
        let mut byte_end = 0usize;
        for (idx, (b, _)) in line.char_indices().enumerate() {
            if idx == line_chars.len() {
                break;
            }
            offsets.push(b);
            byte_end = b;
        }
        if let Some(last_ch) = line_chars.last() {
            byte_end += last_ch.len_utf8();
        }
        offsets.push(byte_end);
        (&line[..byte_end], offsets)
    } else {
        ("", Vec::new())
    };

    let mut hits = Vec::new();
    let mut cursor = 0usize;
    while hits.len() < max_hits && cursor < line_chars.len() && *ops_budget > 0 {
        let mut seg_cursor = cursor;
        let mut match_start = 0usize;
        let mut match_end = 0usize;
        let mut all_found = true;

        for (idx, seg) in segments.iter().enumerate() {
            let found = if let Some(Some(lit)) = lit_segments.as_ref().and_then(|v| v.get(idx)) {
                find_segment_literal_fast(
                    line_scan,
                    &char_byte_offsets,
                    lit,
                    seg.len(),
                    seg_cursor,
                    ops_budget,
                )
            } else {
                find_segment_from(
                    &line_chars,
                    seg,
                    seg_cursor,
                    rule.case_sensitive,
                    ops_budget,
                )
            };
            let Some(pos) = found else {
                all_found = false;
                break;
            };
            if idx == 0 {
                match_start = pos;
            }
            seg_cursor = pos + seg.len();
            if idx + 1 == segments.len() {
                match_end = seg_cursor;
            }
        }

        if !all_found || match_end <= match_start {
            break;
        }
        hits.push((match_start, match_end));
        cursor = match_end;
    }

    hits
}

/// 读取并严格校验 `highlight_rules.json`（fail closed，绝不改动原文件字节）。
pub fn load_highlight_rules(path: &Path) -> HighlightLoadResult {
    let meta = match fs_guard::ensure_not_reparse_file_meta(path) {
        Ok(Some(meta)) => meta,
        Ok(None) => {
            return HighlightLoadResult {
                state: HighlightLoadState::Missing,
                rules: Vec::new(),
            };
        }
        Err(FsGuardError::ReparsePoint | FsGuardError::NotFile) => {
            return HighlightLoadResult {
                state: HighlightLoadState::Corrupt,
                rules: Vec::new(),
            };
        }
        Err(_) => {
            return HighlightLoadResult {
                state: HighlightLoadState::Io,
                rules: Vec::new(),
            };
        }
    };
    if meta.len() > MAX_HIGHLIGHT_FILE_BYTES {
        return HighlightLoadResult {
            state: HighlightLoadState::Corrupt,
            rules: Vec::new(),
        };
    }

    let file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return HighlightLoadResult {
                state: HighlightLoadState::Missing,
                rules: Vec::new(),
            };
        }
        Err(_) => {
            return HighlightLoadResult {
                state: HighlightLoadState::Io,
                rules: Vec::new(),
            };
        }
    };

    let mut bytes = Vec::new();
    // 以 take(MAX + 1) 读取，防止元数据检查与读取之间文件竞态膨胀引发 OOM。
    if file
        .take(MAX_HIGHLIGHT_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return HighlightLoadResult {
            state: HighlightLoadState::Io,
            rules: Vec::new(),
        };
    }
    if bytes.len() as u64 > MAX_HIGHLIGHT_FILE_BYTES {
        return HighlightLoadResult {
            state: HighlightLoadState::Corrupt,
            rules: Vec::new(),
        };
    }

    let Ok(probe) = serde_json::from_slice::<VersionProbe>(&bytes) else {
        return HighlightLoadResult {
            state: HighlightLoadState::Corrupt,
            rules: Vec::new(),
        };
    };
    let Some(version) = probe.schema_version else {
        return HighlightLoadResult {
            state: HighlightLoadState::Corrupt,
            rules: Vec::new(),
        };
    };
    if version != HIGHLIGHT_SCHEMA_VERSION {
        return HighlightLoadResult {
            state: HighlightLoadState::UnsupportedVersion,
            rules: Vec::new(),
        };
    }

    let Ok(parsed) = serde_json::from_slice::<HighlightRulesFile>(&bytes) else {
        return HighlightLoadResult {
            state: HighlightLoadState::Corrupt,
            rules: Vec::new(),
        };
    };
    let Ok(normalized) = validate_and_normalize_rules(&parsed.rules) else {
        return HighlightLoadResult {
            state: HighlightLoadState::Corrupt,
            rules: Vec::new(),
        };
    };

    HighlightLoadResult {
        state: HighlightLoadState::Ok,
        rules: normalized,
    }
}

/// 校验、规范化并原子写入 `highlight_rules.json`（复用 [`crate::credentials::write_atomic`]）。
pub fn save_highlight_rules_atomic(
    path: &Path,
    rules: &[HighlightRule],
) -> Result<Vec<HighlightRule>, HighlightError> {
    if path.file_name().is_none() {
        return Err(HighlightError::Io);
    }
    match fs_guard::ensure_not_reparse_file(path) {
        Ok(()) => {}
        Err(FsGuardError::ReparsePoint) => return Err(HighlightError::ReparsePoint),
        Err(_) => return Err(HighlightError::Io),
    }
    let normalized = validate_and_normalize_rules(rules)?;
    let doc = HighlightRulesFile {
        schema_version: HIGHLIGHT_SCHEMA_VERSION,
        rules: normalized.clone(),
    };
    let bytes = serde_json::to_vec_pretty(&doc).map_err(|_| HighlightError::InvalidRule)?;
    if bytes.len() as u64 > MAX_HIGHLIGHT_FILE_BYTES {
        return Err(HighlightError::InvalidRule);
    }
    crate::credentials::write_atomic(path, &bytes).map_err(|_| HighlightError::Io)?;
    Ok(normalized)
}

/// 备份并重置 `highlight_rules.json` 为空 v1。
///
/// - `Missing` 态：直接 `write_atomic` 空 v1，返回 `backup_path: None`；
/// - 其他存在态（损坏/未来版本/正常）：先流式备份为 `.bak-corrupt-{unix_ms}[-<n>]`，
///   成功后才写入空 v1 并返回 `Some(backup_path)`。
pub fn backup_and_reset_highlight_rules(path: &Path) -> Result<HighlightResetResult, HighlightError> {
    backup_and_reset_highlight_rules_with(path, |src, dst| {
        io::copy(src, dst).and_then(|_| dst.sync_all())
    })
}

/// 可注入流式复制步骤的备份重置实现（供测试验证备份失败绝不覆盖原文件）。
pub fn backup_and_reset_highlight_rules_with<F>(
    path: &Path,
    write_fn: F,
) -> Result<HighlightResetResult, HighlightError>
where
    F: FnOnce(&mut std::fs::File, &mut std::fs::File) -> io::Result<()>,
{
    backup_and_reset_highlight_rules_inner(path, write_fn, |p, bytes| {
        crate::credentials::write_atomic(p, bytes).map_err(|_| HighlightError::Io)
    })
}

fn backup_and_reset_highlight_rules_inner<F, W>(
    path: &Path,
    write_fn: F,
    write_empty: W,
) -> Result<HighlightResetResult, HighlightError>
where
    F: FnOnce(&mut std::fs::File, &mut std::fs::File) -> io::Result<()>,
    W: FnOnce(&Path, &[u8]) -> Result<(), HighlightError>,
{
    let empty_doc = HighlightRulesFile {
        schema_version: HIGHLIGHT_SCHEMA_VERSION,
        rules: Vec::new(),
    };
    let empty_bytes = serde_json::to_vec_pretty(&empty_doc).map_err(|_| HighlightError::Io)?;
    match fs_guard::ensure_not_reparse_file_meta(path) {
        Ok(None) => {
            write_empty(path, &empty_bytes)?;
            Ok(HighlightResetResult {
                rules: Vec::new(),
                backup_path: None,
            })
        }
        Err(FsGuardError::ReparsePoint) => Err(HighlightError::ReparsePoint),
        Err(_) => Err(HighlightError::Io),
        Ok(Some(_)) => {
            let backup_path = fs_guard::backup_and_remove_file_with(
                path,
                "corrupt",
                &ALLOWED_BACKUP_TAGS,
                write_fn,
            )
            .map_err(|e| match e {
                FsGuardError::ReparsePoint => HighlightError::ReparsePoint,
                _ => HighlightError::Io,
            })?;
            write_empty(path, &empty_bytes)?;
            Ok(HighlightResetResult {
                rules: Vec::new(),
                backup_path: Some(backup_path),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Instant;

    fn make_temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_highlight_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn rule_with(pattern: &str, mode: HighlightMatchMode, preset: HighlightPreset) -> HighlightRule {
        HighlightRule {
            id: Uuid::new_v4(),
            name: "test".to_owned(),
            pattern: pattern.to_owned(),
            match_mode: mode,
            preset,
            case_sensitive: false,
            enabled: true,
        }
    }

    #[test]
    fn missing_load_and_reset_returns_none_backup() {
        let dir = make_temp_dir("missing");
        let path = dir.join(HIGHLIGHT_FILE_NAME);
        let loaded = load_highlight_rules(&path);
        assert_eq!(loaded.state, HighlightLoadState::Missing);
        assert!(loaded.rules.is_empty());

        let reset = backup_and_reset_highlight_rules(&path).expect("reset missing");
        assert!(reset.backup_path.is_none());
        assert!(reset.rules.is_empty());

        let reloaded = load_highlight_rules(&path);
        assert_eq!(reloaded.state, HighlightLoadState::Ok);
        assert!(reloaded.rules.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn round_trip_all_presets_and_modes_with_star_normalization() {
        let dir = make_temp_dir("roundtrip");
        let path = dir.join(HIGHLIGHT_FILE_NAME);
        let rules = vec![
            rule_with("ERROR", HighlightMatchMode::Literal, HighlightPreset::Danger),
            rule_with(
                "**WARN***foo**",
                HighlightMatchMode::Wildcard,
                HighlightPreset::Warning,
            ),
            rule_with(r"\*a\?b\\", HighlightMatchMode::Wildcard, HighlightPreset::Info),
            rule_with("ok", HighlightMatchMode::Literal, HighlightPreset::Success),
            rule_with("accent", HighlightMatchMode::Literal, HighlightPreset::Accent),
            rule_with("muted", HighlightMatchMode::Literal, HighlightPreset::Muted),
        ];
        let saved = save_highlight_rules_atomic(&path, &rules).expect("save ok");
        assert_eq!(saved[1].pattern, "*WARN*foo*");
        assert_eq!(saved[2].pattern, r"\*a\?b\\");

        let loaded = load_highlight_rules(&path);
        assert_eq!(loaded.state, HighlightLoadState::Ok);
        assert_eq!(loaded.rules, saved);

        // 验证 snake_case JSON 序列化。
        let json = std::fs::read_to_string(&path).unwrap();
        assert!(json.contains("\"match_mode\": \"literal\""));
        assert!(json.contains("\"match_mode\": \"wildcard\""));
        assert!(json.contains("\"preset\": \"danger\""));
        assert!(json.contains("\"preset\": \"warning\""));
        assert!(json.contains("\"preset\": \"info\""));
        assert!(json.contains("\"preset\": \"success\""));
        assert!(json.contains("\"preset\": \"accent\""));
        assert!(json.contains("\"preset\": \"muted\""));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_unknown_fields_version_probe_and_oversized_fail_closed() {
        let dir = make_temp_dir("corrupt");
        let path = dir.join(HIGHLIGHT_FILE_NAME);

        // version 0 and version 2 (with future unknown field) -> UnsupportedVersion.
        for v in [0u32, 2u32] {
            let raw = format!("{{\"schema_version\":{v},\"future_field\":123}}");
            std::fs::write(&path, &raw).unwrap();
            let res = load_highlight_rules(&path);
            assert_eq!(res.state, HighlightLoadState::UnsupportedVersion);
            assert!(res.rules.is_empty());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
        }

        // Unknown field in v1 -> Corrupt.
        let unknown = serde_json::json!({
            "schema_version": 1,
            "rules": [],
            "unexpected": true
        });
        let raw_unknown = serde_json::to_vec(&unknown).unwrap();
        std::fs::write(&path, &raw_unknown).unwrap();
        assert_eq!(load_highlight_rules(&path).state, HighlightLoadState::Corrupt);
        assert_eq!(std::fs::read(&path).unwrap(), raw_unknown);

        // Oversized (> 64 KiB) -> Corrupt, bytes untouched.
        let oversized = vec![b' '; (MAX_HIGHLIGHT_FILE_BYTES + 1) as usize];
        std::fs::write(&path, &oversized).unwrap();
        assert_eq!(load_highlight_rules(&path).state, HighlightLoadState::Corrupt);
        assert_eq!(
            std::fs::metadata(&path).unwrap().len(),
            MAX_HIGHLIGHT_FILE_BYTES + 1
        );

        // 目录目标拒绝写入且无 .tmp 残留。
        let dir_target = dir.join("as_dir.json");
        std::fs::create_dir(&dir_target).unwrap();
        assert!(save_highlight_rules_atomic(&dir_target, &[]).is_err());
        for entry in std::fs::read_dir(&dir).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(!name.ends_with(".tmp"), "leftover tmp: {name}");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_and_reset_preserves_corrupt_and_aborts_on_failure() {
        let dir = make_temp_dir("reset_bak");
        let path = dir.join(HIGHLIGHT_FILE_NAME);
        let corrupt = b"{invalid json";
        std::fs::write(&path, corrupt).unwrap();

        // 注入备份失败：绝不覆写原文件。
        assert!(backup_and_reset_highlight_rules_with(&path, |src, dst| {
            let mut buf = [0u8; 4];
            src.read_exact(&mut buf)?;
            dst.write_all(&buf)?;
            Err(io::Error::other("simulated error"))
        })
        .is_err());
        assert_eq!(std::fs::read(&path).unwrap(), corrupt);

        // 正常备份并重置。
        let res = backup_and_reset_highlight_rules(&path).expect("reset ok");
        let bak = res.backup_path.expect("backup path must be Some");
        let bak_name = bak.file_name().unwrap().to_string_lossy();
        assert!(bak_name.starts_with("highlight_rules.json.bak-corrupt-"));
        assert_eq!(std::fs::read(&bak).unwrap(), corrupt);

        let reloaded = load_highlight_rules(&path);
        assert_eq!(reloaded.state, HighlightLoadState::Ok);
        assert!(reloaded.rules.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validation_rejects_limits_duplicates_trailing_slash_and_forbidden_chars() {
        // 65 rules rejected.
        let too_many: Vec<HighlightRule> = (0..=MAX_HIGHLIGHT_RULES)
            .map(|_| rule_with("ERR", HighlightMatchMode::Literal, HighlightPreset::Danger))
            .collect();
        assert_eq!(
            validate_and_normalize_rules(&too_many),
            Err(HighlightError::TooManyRules)
        );

        // Duplicate IDs rejected.
        let r1 = rule_with("ERR", HighlightMatchMode::Literal, HighlightPreset::Danger);
        let mut r2 = rule_with("WARN", HighlightMatchMode::Literal, HighlightPreset::Warning);
        r2.id = r1.id;
        assert_eq!(
            validate_and_normalize_rules(&[r1, r2]),
            Err(HighlightError::InvalidRule)
        );

        // 129 chars rejected.
        let long_pat = "a".repeat(MAX_PATTERN_CHARS + 1);
        assert_eq!(
            validate_and_normalize_rule(&rule_with(
                &long_pat,
                HighlightMatchMode::Literal,
                HighlightPreset::Info
            )),
            Err(HighlightError::InvalidRule)
        );

        // Empty pattern rejected.
        assert_eq!(
            validate_and_normalize_rule(&rule_with(
                "",
                HighlightMatchMode::Literal,
                HighlightPreset::Info
            )),
            Err(HighlightError::InvalidRule)
        );

        // Trailing lone backslash rejected in wildcard mode (allowed in literal).
        assert_eq!(
            validate_and_normalize_rule(&rule_with(
                r"abc\",
                HighlightMatchMode::Wildcard,
                HighlightPreset::Info
            )),
            Err(HighlightError::InvalidRule)
        );
        assert!(validate_and_normalize_rule(&rule_with(
            r"abc\",
            HighlightMatchMode::Literal,
            HighlightPreset::Info
        ))
        .is_ok());

        // C0 (0x00..=0x1F), DEL (0x7F), C1 (0x80..=0x9F), Bidi & zero-width rejected.
        for code in (0x00u32..=0x1F).chain(std::iter::once(0x7F)).chain(0x80..=0x9F) {
            let ch = char::from_u32(code).unwrap();
            let pat = format!("a{ch}b");
            assert_eq!(
                validate_and_normalize_rule(&rule_with(
                    &pat,
                    HighlightMatchMode::Literal,
                    HighlightPreset::Danger
                )),
                Err(HighlightError::InvalidRule),
                "char U+{code:04X} must be rejected"
            );
        }
        for ch in ['\u{202E}', '\u{2066}', '\u{200B}', '\u{FEFF}'] {
            let pat = format!("a{ch}b");
            assert_eq!(
                validate_and_normalize_rule(&rule_with(
                    &pat,
                    HighlightMatchMode::Wildcard,
                    HighlightPreset::Danger
                )),
                Err(HighlightError::InvalidRule)
            );
        }
    }

    #[test]
    fn find_matches_case_escape_and_unicode_codepoint_indices() {
        // 中文 + emoji 索引（按 Unicode codepoint 而非 UTF-8 byte 或 UTF-16 unit）。
        let line = "🚀中文Error测试WARN";
        let mut r_err = rule_with("error", HighlightMatchMode::Literal, HighlightPreset::Danger);
        let mut budget = HIGHLIGHT_MAX_OPS_PER_FRAME;
        assert_eq!(
            find_matches(line, &r_err, 8, &mut budget),
            vec![(3, 8)] // 🚀(0) 中(1) 文(2) Error(3..8)
        );
        r_err.case_sensitive = true;
        assert!(find_matches(line, &r_err, 8, &mut budget).is_empty());

        // 转义通配符字面量。
        let r_esc = rule_with(
            r"\*a\?b\\",
            HighlightMatchMode::Wildcard,
            HighlightPreset::Info,
        );
        assert_eq!(
            find_matches(r"x *a?b\ y", &r_esc, 8, &mut budget),
            vec![(2, 7)]
        );

        // `?` 匹配单个 Unicode 字符（含中文）。
        let r_q = rule_with("a?c", HighlightMatchMode::Wildcard, HighlightPreset::Accent);
        assert_eq!(find_matches("a中c adc", &r_q, 8, &mut budget), vec![(0, 3), (4, 7)]);

        // `*` 分段匹配跨度。
        let r_star = rule_with(
            "*foo*bar*",
            HighlightMatchMode::Wildcard,
            HighlightPreset::Warning,
        );
        assert_eq!(
            find_matches("prefix foo123bar suffix", &r_star, 8, &mut budget),
            vec![(7, 16)]
        );

        // 纯 `*` 不涂满整行。
        let r_all = rule_with("*", HighlightMatchMode::Wildcard, HighlightPreset::Muted);
        assert!(find_matches("hello", &r_all, 8, &mut budget).is_empty());
    }

    #[test]
    fn worst_case_wildcard_performance_budget_under_50ms() {
        let rules: Vec<HighlightRule> = (0..MAX_HIGHLIGHT_RULES)
            .map(|_| {
                rule_with(
                    "*a*a*a*a*b",
                    HighlightMatchMode::Wildcard,
                    HighlightPreset::Danger,
                )
            })
            .collect();
        let line = "a".repeat(500);
        let lines = vec![line.as_str(); 200];

        let start = Instant::now();
        let mut ops_budget = HIGHLIGHT_MAX_OPS_PER_FRAME;
        let mut total_hits = 0usize;
        'outer: for l in &lines {
            for r in &rules {
                if ops_budget == 0 {
                    break 'outer;
                }
                total_hits += find_matches(l, r, HIGHLIGHT_MAX_HITS_PER_RULE_PER_LINE, &mut ops_budget).len();
            }
        }
        let elapsed = start.elapsed();
        assert_eq!(total_hits, 0);
        assert_eq!(ops_budget, 0, "ops budget must cleanly truncate worst-case scan");
        assert!(
            elapsed.as_millis() < 50,
            "worst-case scan took {}ms (>= 50ms)",
            elapsed.as_millis()
        );
    }

    #[test]
    fn backup_remains_intact_if_atomic_write_fails_after_backup() {
        let dir = make_temp_dir("bak_write_fail");
        let path = dir.join(HIGHLIGHT_FILE_NAME);
        let corrupt = b"{corrupt-must-survive";
        std::fs::write(&path, corrupt).unwrap();

        let res = backup_and_reset_highlight_rules_inner(
            &path,
            |src, dst| io::copy(src, dst).and_then(|_| dst.sync_all()),
            |_p, _bytes| Err(HighlightError::Io),
        );
        assert_eq!(res, Err(HighlightError::Io));

        let backups: Vec<PathBuf> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok().map(|x| x.path()))
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("highlight_rules.json.bak-corrupt-"))
            })
            .collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(std::fs::read(&backups[0]).unwrap(), corrupt);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn long_case_sensitive_literal_fast_path_does_not_starve_subsequent_rules() {
        let long_miss_pat = format!("{}B", "a".repeat(MAX_PATTERN_CHARS - 1));
        let mut r_long = rule_with(
            &long_miss_pat,
            HighlightMatchMode::Literal,
            HighlightPreset::Warning,
        );
        r_long.case_sensitive = true;

        let mut r_hit = rule_with("ERROR", HighlightMatchMode::Literal, HighlightPreset::Danger);
        r_hit.case_sensitive = true;

        let line = format!("{} ERROR", "a".repeat(480));
        let mut budget = HIGHLIGHT_MAX_OPS_PER_FRAME;
        assert!(find_matches(&line, &r_long, 8, &mut budget).is_empty());
        // 朴素循环会消耗约 360 * 128 = 46,080 步接近耗尽预算；快速路径仅扣减 O(N+M) ≈ 614 步。
        assert!(
            budget > HIGHLIGHT_MAX_OPS_PER_FRAME - 2_000,
            "fast path consumed too much budget, remaining={budget}"
        );
        assert_eq!(
            find_matches(&line, &r_hit, 8, &mut budget),
            vec![(481, 486)]
        );
    }

    #[test]
    fn case_sensitive_fast_path_handles_multibyte_utf8_over_500_chars() {
        // 含中文/emoji 且总长 > 500 个 Unicode codepoint：验证 str::find 快速路径索引精准不越界。
        let prefix = "🚀中文".repeat(100); // 300 codepoints
        let suffix = "🎯尾巴".repeat(100); // 300 codepoints
        let line_hit = format!("{prefix}ERROR{suffix}"); // 605 codepoints > 500
        assert!(line_hit.chars().count() > HIGHLIGHT_MAX_SCAN_CHARS_PER_LINE);

        let mut r_hit = rule_with("ERROR", HighlightMatchMode::Literal, HighlightPreset::Danger);
        r_hit.case_sensitive = true;
        let mut budget = HIGHLIGHT_MAX_OPS_PER_FRAME;
        assert_eq!(
            find_matches(&line_hit, &r_hit, 8, &mut budget),
            vec![(300, 305)]
        );
        assert!(budget > HIGHLIGHT_MAX_OPS_PER_FRAME - 1_000);

        // 命中词完全落在 500 codepoint 扫描上限之外时必须安全返回空。
        let beyond = format!("{}ERROR", "🚀中文".repeat(170)); // ERROR 位于 510..515
        assert!(find_matches(&beyond, &r_hit, 8, &mut budget).is_empty());
    }
}
