//! SSH `keyboard-interactive` 2FA 状态机、提示清洗、严格分类器与响应校验（M3 B3 Task 2）。
//!
//! 安全契约：
//! - **C4 清洗与分类**：先剥离 ANSI CSI/OSC（含 8-bit C1 形式与截断尾序列），再过滤控制/Bidi/零宽
//!   字符（复用 [`crate::credential_target::is_forbidden_target_char`]）并截断长度；负面守卫覆盖
//!   `name` + `instructions` + `prompt` 全部三段（`passphrase` 无例外）；短 ASCII OTP 关键词严格
//!   按词边界匹配（两侧非 `[a-z0-9_-]`）；挑战级至多允许 1 个 `Password` + 1 个 `Otp` 槽位。
//! - **I2 状态机守卫**：`SshAuth::Key` 返回 `partial_success: false` 绝不进入 2FA；
//!   `authenticate_keyboard_interactive_respond` 返回 `Failure { partial_success: true }` 立即终止
//!   并写脱敏日志；轮次上限 [`MAX_KBD_ROUNDS`]、提示上限 [`MAX_KBD_PROMPTS`]；同一 `time_step` 最多
//!   自动提交 TOTP 1 次。
//! - **R-TOTP-1**：纯 `keyboard-interactive` 仅在 `SshAuth::Password`、`echo == false` 且提示精确
//!   匹配 `password:` / `password for <exact_username>:` / `密码:` / `口令:` 时自动回填密码最多 1 次。
//! - **R-TOTP-5**：`echo == true` 的 OTP 提示仅在单提示（`prompts.len() == 1`）且负面守卫干净时
//!   允许自动填充。
//! - **C2 / M1**：[`TwoFactorDecision`] 手写脱敏 `Debug`；响应校验强制数量匹配、手动槽 `<= 1024B`
//!   且无 `\r`/`\n`/`\0`/控制符；`use_saved_totp_index` 完全忽略前端输入并注入已校验 `TotpConfig`
//!   现算的验证码。
//! - **第三方边界（Design §4.4）**：`russh::client::Handle::authenticate_keyboard_interactive_respond`
//!   固定接收 `Vec<String>` 且未暴露 `Zeroize`；组装与校验全程使用 `Zeroizing<String>`，仅在移交
//!   `russh` 的最后一刻提取内部 `String` 缓冲区。

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use russh::client::{AuthResult, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::{HashAlg, PrivateKeyWithHashAlg};
use russh::MethodKind;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::credential_target::is_forbidden_target_char;
use crate::totp::{generate_totp_at, TotpConfig};

use super::auth::{load_key, SshAuth};
use super::{SessionHandler, SshError};

/// `keyboard-interactive` 最大交互轮次。
pub const MAX_KBD_ROUNDS: usize = 6;
/// 单次 `keyboard-interactive` `InfoRequest` 最大提示条数。
pub const MAX_KBD_PROMPTS: usize = 8;
/// 清洗后的挑战 `name` 最大 Unicode 标量值数。
pub const MAX_KBD_NAME_CHARS: usize = 128;
/// 清洗后的挑战 `instructions` 最大 Unicode 标量值数。
pub const MAX_KBD_INSTRUCTIONS_CHARS: usize = 512;
/// 清洗后的单条 `prompt` 最大 Unicode 标量值数。
pub const MAX_KBD_PROMPT_CHARS: usize = 256;
/// 单条手动 2FA 响应最大字节数。
pub const MAX_KBD_RESPONSE_BYTES: usize = 1024;

/// `keyboard-interactive` 单条提示的严格分类结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KbdPromptKind {
    Password,
    Otp,
    Unknown,
}

/// 整份 `keyboard-interactive` 挑战的分类与自动填充资格。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClassifiedKbdChallenge {
    pub kinds: Vec<KbdPromptKind>,
    pub auto_fill_eligible: bool,
    pub allow_saved_totp_slots: Vec<usize>,
}

/// 清洗后的单条 2FA 提示项（发送给交互回调/UI）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TwoFactorPromptItem {
    pub prompt: String,
    pub echo: bool,
    pub kind: KbdPromptKind,
}

/// 一次待人工处理的 2FA 挑战信息。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TwoFactorPromptInfo {
    pub challenge_id: u64,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<TwoFactorPromptItem>,
    pub has_saved_totp: bool,
    pub allow_saved_totp_slots: Vec<usize>,
    pub auto_attempted_failed: bool,
}

/// 交互式 2FA 回调的决策结果（手写脱敏 `Debug`，严禁打印响应原文）。
pub enum TwoFactorDecision {
    Respond {
        responses: Vec<Zeroizing<String>>,
        use_saved_totp_index: Option<usize>,
    },
    Cancel,
    Timeout,
}

impl fmt::Debug for TwoFactorDecision {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Respond {
                responses,
                use_saved_totp_index,
            } => f
                .debug_struct("TwoFactorDecision::Respond")
                .field(
                    "responses",
                    &format_args!("len={} (<redacted>)", responses.len()),
                )
                .field("use_saved_totp_index", use_saved_totp_index)
                .finish(),
            Self::Cancel => f.write_str("TwoFactorDecision::Cancel"),
            Self::Timeout => f.write_str("TwoFactorDecision::Timeout"),
        }
    }
}

/// 异步 2FA 交互确认回调（与 [`super::HostKeyPrompt`] 同款形态）。
pub type TwoFactorPrompt = Box<
    dyn Fn(TwoFactorPromptInfo) -> Pin<Box<dyn Future<Output = TwoFactorDecision> + Send>>
        + Send
        + Sync,
>;

/// 清洗服务端下发的 `keyboard-interactive` 文本并按 `max_chars` 截断（C4）。
///
/// 1. 先剥离 ANSI CSI（`ESC [ ... [@-~]` / `0x9B`）与 OSC（`ESC ] ... (BEL | ESC \ | U+009C)` / `0x9D`），
///    安全吞并截断的尾随转义序列；
/// 2. 将 `\r`/`\n`/`\t` 规范为空格（折叠连续空格），丢弃其余 C0/C1/Bidi/零宽/不可见字符
///    （**绝不**将零宽字符替换为空格，防止 `Pass\u{200B}phrase` 逃逸负面守卫）；
/// 3. 去除首尾空白并按 Unicode 标量值截断至 `max_chars`。
pub fn sanitize_kbd_text(input: &str, max_chars: usize) -> String {
    let clean = sanitize_kbd_text_untruncated(input);
    truncate_chars(&clean, max_chars)
}

/// 执行 ANSI 剥离与控制/Bidi/零宽字符过滤，但保留完整长度（供分类器负面守卫防止填充绕过）。
fn sanitize_kbd_text_untruncated(input: &str) -> String {
    let stripped = strip_ansi_sequences(input);
    let mut out = String::with_capacity(stripped.len());
    let mut prev_space = false;

    for ch in stripped.chars() {
        if matches!(ch, '\n' | '\r' | '\t' | ' ') {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        if is_forbidden_target_char(ch) || ch.is_control() {
            continue;
        }
        out.push(ch);
        prev_space = false;
    }

    out.trim().to_owned()
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_owned()
    } else {
        text.chars().take(max_chars).collect()
    }
}

/// 跳过 CSI 序列体：仅消费纯 ASCII 参数/中间字节 (`0x20..=0x3F`) 与可选终止字节 (`0x40..=0x7E`)，
/// 不会切入任何多字节 UTF-8 序列内部。
fn skip_csi(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && (0x20..=0x3F).contains(&bytes[i]) {
        i += 1;
    }
    if i < bytes.len() && (0x40..=0x7E).contains(&bytes[i]) {
        i += 1;
    }
    i
}

/// 跳过 OSC 序列体：同时支持 BEL (`0x07`)、7-bit ST (`ESC \`) 与 UTF-8 C1 ST (`U+009C` = `[0xC2, 0x9C]`)。
/// 绝不单独匹配 `0x9C`（该字节会作为续字节出现在 `'服'`、`U+1F700` 等合法 UTF-8 字符内部）。
fn skip_osc(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() {
        if bytes[i] == 0x07 {
            return i + 1;
        }
        if bytes[i] == 0x1B && bytes.get(i + 1) == Some(&b'\\') {
            return i + 2;
        }
        if bytes[i] == 0xC2 && bytes.get(i + 1) == Some(&0x9C) {
            return i + 2;
        }
        i += 1;
    }
    i
}

/// 剥离 ANSI CSI / OSC 转义序列（含 8-bit C1 起始符与截断尾序列）。
fn strip_ansi_sequences(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        if b == 0x1B {
            let Some(&next) = bytes.get(i + 1) else {
                // 截断的末尾 ESC：直接丢弃。
                break;
            };
            if next == b'[' {
                i = skip_csi(bytes, i + 2);
                continue;
            }
            if next == b']' {
                i = skip_osc(bytes, i + 2);
                continue;
            }
            // 其他单字节 ESC 序列：跳过 ESC。
            i += 1;
            continue;
        }

        // UTF-8 字符解码，同时处理 8-bit C1 CSI (U+009B) / OSC (U+009D)。
        let ch = input[i..].chars().next().expect("valid utf-8 boundary");
        let ch_len = ch.len_utf8();
        if ch == '\u{009B}' {
            i = skip_csi(bytes, i + ch_len);
            continue;
        }
        if ch == '\u{009D}' {
            i = skip_osc(bytes, i + ch_len);
            continue;
        }

        out.push(ch);
        i += ch_len;
    }

    out
}

/// 严格分类单条 `keyboard-interactive` 提示（C4 / R-TOTP-1 / R-TOTP-5）。
///
/// 负面守卫与残余 `password` 检查运行在**未截断**的清洗文本上，防止填充绕过。
/// 本函数假定单提示上下文（`echo == true` 时若为显式 OTP 且负面守卫干净则返回 `Otp`）；
/// 多提示挑战级门槛请使用 [`classify_kbd_challenge`]。
pub fn classify_kbd_prompt(
    name: &str,
    instructions: &str,
    prompt: &str,
    echo: bool,
    expected_username: &str,
    is_password_auth: bool,
) -> KbdPromptKind {
    let clean_name = sanitize_kbd_text_untruncated(name);
    let clean_inst = sanitize_kbd_text_untruncated(instructions);
    let clean_prompt = sanitize_kbd_text_untruncated(prompt);
    classify_sanitized_prompt(
        &clean_name,
        &clean_inst,
        &clean_prompt,
        echo,
        expected_username,
        is_password_auth,
        false,
    )
}

/// 分类整份 `keyboard-interactive` 挑战并判定自动填充资格。
///
/// 门槛规则：
/// - 负面守卫与残余 `password` 检查运行在**未截断**的清洗文本上，防止填充绕过；
/// - 若存在重复 `Password` 槽或重复 `Otp` 槽，全部降级为 `Unknown` 且禁止自动填充；
/// - 若存在任何 `Unknown` 槽，禁止自动填充；
/// - `echo == true` 的 `Otp` 槽仅在 `prompts.len() == 1` 时允许自动填充（R-TOTP-5）；
/// - 允许在 `prompts.len() >= 2` 且存在唯一 `Password` 兄弟槽时，忽略 `name`/`instructions`
///   中的伴随 `password` 文本（但单条 `Otp` 提示自身仍严禁含残余 `password`）。
pub fn classify_kbd_challenge(
    name: &str,
    instructions: &str,
    prompts: &[(String, bool)],
    expected_username: &str,
    is_password_auth: bool,
) -> ClassifiedKbdChallenge {
    let clean_name = sanitize_kbd_text_untruncated(name);
    let clean_inst = sanitize_kbd_text_untruncated(instructions);
    let clean_prompts: Vec<(String, bool)> = prompts
        .iter()
        .map(|(p, echo)| (sanitize_kbd_text_untruncated(p), *echo))
        .collect();

    if clean_prompts.is_empty() {
        return ClassifiedKbdChallenge {
            kinds: Vec::new(),
            auto_fill_eligible: false,
            allow_saved_totp_slots: Vec::new(),
        };
    }

    // 先判断是否存在精确 Password 兄弟槽，用于放行合法 2 槽 `[Password, OTP]` 挑战的标题文本。
    let has_password_sibling = clean_prompts.len() > 1
        && clean_prompts.iter().any(|(p, echo)| {
            classify_sanitized_prompt(
                &clean_name,
                &clean_inst,
                p,
                *echo,
                expected_username,
                is_password_auth,
                false,
            ) == KbdPromptKind::Password
        });

    let mut kinds: Vec<KbdPromptKind> = clean_prompts
        .iter()
        .map(|(p, echo)| {
            classify_sanitized_prompt(
                &clean_name,
                &clean_inst,
                p,
                *echo,
                expected_username,
                is_password_auth,
                has_password_sibling,
            )
        })
        .collect();

    let pwd_count = kinds.iter().filter(|&&k| k == KbdPromptKind::Password).count();
    let otp_count = kinds.iter().filter(|&&k| k == KbdPromptKind::Otp).count();

    let mut auto_fill_eligible = true;

    if pwd_count > 1 {
        for kind in &mut kinds {
            if *kind == KbdPromptKind::Password {
                *kind = KbdPromptKind::Unknown;
            }
        }
        auto_fill_eligible = false;
    }

    if otp_count > 1 {
        for kind in &mut kinds {
            if *kind == KbdPromptKind::Otp {
                *kind = KbdPromptKind::Unknown;
            }
        }
        auto_fill_eligible = false;
    }

    let allow_saved_totp_slots: Vec<usize> = kinds
        .iter()
        .enumerate()
        .filter_map(|(idx, &k)| (k == KbdPromptKind::Otp).then_some(idx))
        .collect();

    if kinds.contains(&KbdPromptKind::Unknown) {
        auto_fill_eligible = false;
    }

    // R-TOTP-5: echo=true OTP 仅在 prompts.len() == 1 时允许自动填充。
    if clean_prompts.len() > 1
        && kinds
            .iter()
            .zip(clean_prompts.iter())
            .any(|(&k, &(_, echo))| k == KbdPromptKind::Otp && echo)
    {
        auto_fill_eligible = false;
    }

    ClassifiedKbdChallenge {
        kinds,
        auto_fill_eligible,
        allow_saved_totp_slots,
    }
}

fn classify_sanitized_prompt(
    clean_name: &str,
    clean_inst: &str,
    clean_prompt: &str,
    echo: bool,
    expected_username: &str,
    is_password_auth: bool,
    has_password_sibling: bool,
) -> KbdPromptKind {
    let name_l = clean_name.to_lowercase();
    let inst_l = clean_inst.to_lowercase();
    let prompt_l = clean_prompt.to_lowercase();
    let combined = format!("{name_l}\n{inst_l}\n{prompt_l}");

    // 三段联合负面守卫（无例外！）。
    if has_negative_guard(&combined) {
        return KbdPromptKind::Unknown;
    }

    // 精确 Password 槽（仅限 SshAuth::Password + echo == false）。
    if is_password_auth && !echo && is_exact_password_prompt(clean_prompt, expected_username) {
        return KbdPromptKind::Password;
    }

    // 剥离合法短语后若仍含残余 password/密码/口令，拒绝混杂提示。
    if has_residual_password(&prompt_l) {
        return KbdPromptKind::Unknown;
    }
    if !has_password_sibling && has_residual_password(&combined) {
        return KbdPromptKind::Unknown;
    }

    if matches_otp_keyword(&prompt_l) {
        return KbdPromptKind::Otp;
    }

    KbdPromptKind::Unknown
}

fn has_negative_guard(combined_lower: &str) -> bool {
    const SUBSTRING_GUARDS: &[&str] = &[
        "passphrase",
        "recovery",
        "backup",
        "new password",
        "old password",
        "current password",
        "yes/no",
        "(y/n)",
        "[y/n]",
        "恢复码",
        "备用码",
        "新密码",
        "旧密码",
        "当前密码",
        "确认密码",
        "新验证码",
        "确认",
        "重试",
        "再次",
    ];
    if SUBSTRING_GUARDS
        .iter()
        .any(|needle| combined_lower.contains(needle))
    {
        return true;
    }

    const WORD_GUARDS: &[&str] = &[
        "pin", "new", "old", "current", "confirm", "retype", "repeat", "change", "again",
    ];
    WORD_GUARDS
        .iter()
        .any(|word| contains_ascii_word(combined_lower, word, false))
}

fn has_residual_password(text_lower: &str) -> bool {
    let stripped = text_lower
        .replace("one-time password", " ")
        .replace("one time password", " ")
        .replace("动态密码", " ")
        .replace("动态口令", " ");
    stripped.contains("password") || stripped.contains("密码") || stripped.contains("口令")
}

fn is_exact_password_prompt(sanitized_prompt: &str, expected_username: &str) -> bool {
    let trimmed = sanitized_prompt.trim();
    let lower = trimmed.to_lowercase();
    if matches!(lower.as_str(), "password:" | "密码:" | "口令:") {
        return true;
    }
    if let Some(rest) = trimmed.strip_suffix(':') {
        let prefix = "password for ";
        if rest
            .get(..prefix.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(prefix))
        {
            return &rest[prefix.len()..] == expected_username;
        }
    }
    false
}

fn matches_otp_keyword(prompt_lower: &str) -> bool {
    const PHRASES: &[&str] = &[
        "verification code",
        "one-time password",
        "one time password",
        "google authenticator",
        "authenticator",
        "duo passcode",
        "security code",
        "token code",
        "验证码",
        "动态口令",
        "动态密码",
        "动态码",
        "二步验证",
        "两步验证",
    ];
    if PHRASES.iter().any(|p| prompt_lower.contains(p)) {
        return true;
    }

    const SHORT_WORDS: &[&str] = &["otp", "totp", "2fa", "mfa"];
    SHORT_WORDS
        .iter()
        .any(|w| contains_ascii_word(prompt_lower, w, true))
}

fn contains_ascii_word(haystack: &str, needle: &str, forbid_hyphen_underscore: bool) -> bool {
    let is_boundary = |ch: char| -> bool {
        if ch.is_ascii_alphanumeric() {
            return false;
        }
        if forbid_hyphen_underscore && (ch == '-' || ch == '_') {
            return false;
        }
        true
    };

    let mut search_from = 0;
    while let Some(rel_idx) = haystack[search_from..].find(needle) {
        let start = search_from + rel_idx;
        let end = start + needle.len();
        let left_ok = haystack[..start].chars().next_back().is_none_or(is_boundary);
        let right_ok = haystack[end..].chars().next().is_none_or(is_boundary);
        if left_ok && right_ok {
            return true;
        }
        if let Some(ch) = haystack[start..].chars().next() {
            search_from = start + ch.len_utf8();
        } else {
            break;
        }
    }
    false
}

/// 校验人工 2FA 决策并在指定 `use_saved_totp_index` 时覆盖注入真实 TOTP（C2）。
///
/// - `Cancel` → `Ok(None)`
/// - `Timeout` → `Err("two-factor prompt timed out")`
/// - `Respond`:
///   - 校验响应数量与 `info.prompts.len()` 一致；
///   - 若 `use_saved_totp_index == Some(idx)`：校验索引合法、`has_saved_totp`、槽位在
///     `allow_saved_totp_slots` 内且 `saved_totp.is_some()`，**完全忽略**前端传入的槽位 `idx`
///     字符串并替换为现算的 TOTP 码；
///   - 对每条手动槽位强制 `len <= 1024` 字节且拒绝 `\r`/`\n`/`\0`/控制字符。
pub fn validate_two_factor_decision(
    info: &TwoFactorPromptInfo,
    decision: &TwoFactorDecision,
    saved_totp: Option<&TotpConfig>,
    now_unix: u64,
) -> Result<Option<Vec<Zeroizing<String>>>, &'static str> {
    match decision {
        TwoFactorDecision::Cancel => Ok(None),
        TwoFactorDecision::Timeout => Err("two-factor prompt timed out"),
        TwoFactorDecision::Respond {
            responses,
            use_saved_totp_index,
        } => {
            if responses.len() != info.prompts.len() {
                return Err("response count does not match prompt count");
            }

            let saved_override: Option<(usize, Zeroizing<String>)> =
                if let Some(idx) = *use_saved_totp_index {
                    if idx >= info.prompts.len() {
                        return Err("saved totp index out of range");
                    }
                    if !info.has_saved_totp {
                        return Err("no saved totp configured");
                    }
                    if info.prompts[idx].kind != KbdPromptKind::Otp
                        || !info.allow_saved_totp_slots.contains(&idx)
                    {
                        return Err("saved totp is not allowed for this prompt slot");
                    }
                    let cfg = saved_totp.ok_or("no saved totp available")?;
                    let generated = generate_totp_at(cfg, now_unix)
                        .map_err(|_| "failed to generate saved totp code")?;
                    Some((idx, generated.code))
                } else {
                    None
                };

            let mut out = Vec::with_capacity(responses.len());
            for (i, resp) in responses.iter().enumerate() {
                if let Some((override_idx, ref code)) = saved_override
                    && i == override_idx
                {
                    out.push(code.clone());
                    continue;
                }
                if resp.len() > MAX_KBD_RESPONSE_BYTES {
                    return Err("response exceeds maximum length");
                }
                if resp
                    .chars()
                    .any(|c| c == '\r' || c == '\n' || c == '\0' || c.is_control())
                {
                    return Err("response contains forbidden control character");
                }
                out.push(resp.clone());
            }
            Ok(Some(out))
        }
    }
}

/// 将 `Zeroizing<String>` 列表零拷贝移交给 `russh` 的 `Vec<String>`。
///
/// `russh` 的 `authenticate_keyboard_interactive_respond` 固定接收 `Vec<String>` 且未实现
/// `Zeroize`；此处仅在最后发送边界提取内部缓冲区（Design §4.4）。
fn into_wire_responses(values: Vec<Zeroizing<String>>) -> Vec<String> {
    values
        .into_iter()
        .map(|mut z| std::mem::take(&mut *z))
        .collect()
}

pub(super) fn current_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 执行带 2FA / `keyboard-interactive` 支持的 SSH 认证。
pub(super) async fn authenticate_with_2fa<F>(
    handle: &mut Handle<SessionHandler>,
    username: &str,
    auth: &SshAuth,
    saved_totp: Option<&TotpConfig>,
    prompter: Option<&mut TwoFactorPrompt>,
    now_fn: F,
) -> Result<(), SshError>
where
    F: Fn() -> u64,
{
    match auth {
        SshAuth::Password(password) => {
            let result = handle
                .authenticate_password(username, password.as_str())
                .await?;
            match result {
                AuthResult::Success => Ok(()),
                AuthResult::Failure {
                    remaining_methods,
                    partial_success,
                } => {
                    if !remaining_methods.contains(&MethodKind::KeyboardInteractive) {
                        return Err(SshError::Auth);
                    }
                    // R-TOTP-1: partial_success=false 时允许纯 kbd-interactive 精确密码回填 1 次。
                    authenticate_keyboard_interactive(
                        handle,
                        username,
                        auth,
                        saved_totp,
                        prompter,
                        !partial_success,
                        now_fn,
                    )
                    .await
                }
            }
        }
        SshAuth::Key { pem, passphrase } => {
            let key = load_key(pem, passphrase.as_deref().map(String::as_str))?;
            let key = PrivateKeyWithHashAlg::new(Arc::new(key), Some(HashAlg::Sha256));
            let result = handle.authenticate_publickey(username, key).await?;
            match result {
                AuthResult::Success => Ok(()),
                AuthResult::Failure {
                    remaining_methods,
                    partial_success,
                } => {
                    // I2: 私钥本身未通过（partial_success=false）绝不触发 2FA！
                    if !partial_success
                        || !remaining_methods.contains(&MethodKind::KeyboardInteractive)
                    {
                        return Err(SshError::Auth);
                    }
                    authenticate_keyboard_interactive(
                        handle,
                        username,
                        auth,
                        saved_totp,
                        prompter,
                        false,
                        now_fn,
                    )
                    .await
                }
            }
        }
    }
}

async fn authenticate_keyboard_interactive<F>(
    handle: &mut Handle<SessionHandler>,
    username: &str,
    auth: &SshAuth,
    saved_totp: Option<&TotpConfig>,
    mut prompter: Option<&mut TwoFactorPrompt>,
    allow_password_auto: bool,
    now_fn: F,
) -> Result<(), SshError>
where
    F: Fn() -> u64,
{
    let mut round: usize = 0;
    let mut challenge_id: u64 = 0;
    let mut password_auto_tried = false;
    let mut last_auto_totp_step: Option<u64> = None;
    let mut auto_attempted_failed = false;
    let mut last_round_used_auto = false;

    let mut reply = handle
        .authenticate_keyboard_interactive_start(username, None)
        .await?;

    loop {
        match reply {
            KeyboardInteractiveAuthResponse::Success => return Ok(()),
            KeyboardInteractiveAuthResponse::Failure {
                partial_success, ..
            } => {
                if partial_success {
                    log::warn!(
                        "ssh keyboard-interactive respond returned partial_success=true; aborting"
                    );
                }
                return Err(SshError::Auth);
            }
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                round += 1;
                if round > MAX_KBD_ROUNDS {
                    return Err(SshError::Connect(String::from(
                        "too many keyboard-interactive rounds",
                    )));
                }
                if prompts.len() > MAX_KBD_PROMPTS {
                    return Err(SshError::Connect(String::from(
                        "too many keyboard-interactive prompts",
                    )));
                }
                if prompts.is_empty() {
                    reply = handle
                        .authenticate_keyboard_interactive_respond(Vec::new())
                        .await?;
                    continue;
                }

                if std::mem::take(&mut last_round_used_auto) {
                    auto_attempted_failed = true;
                }

                // 分类器接收原始未截断文本（内部先剥离 ANSI 并过滤控制符，防止填充隐藏负面词）；
                // 下发 UI 的字段仍按上限截断。
                let raw_pairs: Vec<(String, bool)> = prompts
                    .iter()
                    .map(|p| (p.prompt.clone(), p.echo))
                    .collect();

                let can_auto_password = allow_password_auto && !password_auto_tried;
                let classified = classify_kbd_challenge(
                    &name,
                    &instructions,
                    &raw_pairs,
                    username,
                    can_auto_password,
                );

                let clean_name = sanitize_kbd_text(&name, MAX_KBD_NAME_CHARS);
                let clean_instructions =
                    sanitize_kbd_text(&instructions, MAX_KBD_INSTRUCTIONS_CHARS);
                let sanitized_pairs: Vec<(String, bool)> = prompts
                    .iter()
                    .map(|p| (sanitize_kbd_text(&p.prompt, MAX_KBD_PROMPT_CHARS), p.echo))
                    .collect();

                // 尝试自动填充（仅当所有槽位都明确且未触发重放守卫）。
                let auto_responses = try_build_auto_responses(
                    &classified,
                    auth,
                    saved_totp,
                    can_auto_password,
                    &mut last_auto_totp_step,
                    &mut password_auto_tried,
                    &mut auto_attempted_failed,
                    now_fn(),
                )?;

                if let Some(values) = auto_responses {
                    last_round_used_auto = true;
                    reply = handle
                        .authenticate_keyboard_interactive_respond(into_wire_responses(values))
                        .await?;
                    continue;
                }

                // 自动填充不可用：进入手动交互回调。
                let Some(prompt_fn) = prompter.as_deref_mut() else {
                    return Err(SshError::TwoFactorRequired);
                };

                challenge_id += 1;
                let items: Vec<TwoFactorPromptItem> = sanitized_pairs
                    .into_iter()
                    .zip(classified.kinds)
                    .map(|((prompt, echo), kind)| TwoFactorPromptItem { prompt, echo, kind })
                    .collect();
                let info = TwoFactorPromptInfo {
                    challenge_id,
                    name: clean_name,
                    instructions: clean_instructions,
                    prompts: items,
                    has_saved_totp: saved_totp.is_some(),
                    allow_saved_totp_slots: if saved_totp.is_some() {
                        classified.allow_saved_totp_slots
                    } else {
                        Vec::new()
                    },
                    auto_attempted_failed,
                };

                let decision = prompt_fn(info.clone()).await;
                match decision {
                    TwoFactorDecision::Cancel => return Err(SshError::TwoFactorCancelled),
                    TwoFactorDecision::Timeout => return Err(SshError::TwoFactorTimeout),
                    TwoFactorDecision::Respond { .. } => {
                        let validated =
                            validate_two_factor_decision(&info, &decision, saved_totp, now_fn())
                                .map_err(|msg| SshError::Credential(msg.to_owned()))?;
                        let Some(values) = validated else {
                            return Err(SshError::TwoFactorCancelled);
                        };
                        last_round_used_auto = false;
                        reply = handle
                            .authenticate_keyboard_interactive_respond(into_wire_responses(values))
                            .await?;
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn try_build_auto_responses(
    classified: &ClassifiedKbdChallenge,
    auth: &SshAuth,
    saved_totp: Option<&TotpConfig>,
    can_auto_password: bool,
    last_auto_totp_step: &mut Option<u64>,
    password_auto_tried: &mut bool,
    auto_attempted_failed: &mut bool,
    now_unix: u64,
) -> Result<Option<Vec<Zeroizing<String>>>, SshError> {
    if !classified.auto_fill_eligible || classified.kinds.is_empty() {
        return Ok(None);
    }

    let needs_password = classified.kinds.contains(&KbdPromptKind::Password);
    let needs_otp = classified.kinds.contains(&KbdPromptKind::Otp);
    if !needs_password && !needs_otp {
        return Ok(None);
    }

    let password_ref = if needs_password {
        if !can_auto_password {
            return Ok(None);
        }
        match auth {
            SshAuth::Password(p) => Some(p),
            SshAuth::Key { .. } => return Ok(None),
        }
    } else {
        None
    };

    let totp_code = if needs_otp {
        let Some(cfg) = saved_totp else {
            return Ok(None);
        };
        let generated = generate_totp_at(cfg, now_unix)
            .map_err(|_| SshError::Credential(String::from("invalid saved totp configuration")))?;
        if *last_auto_totp_step == Some(generated.time_step) {
            *auto_attempted_failed = true;
            return Ok(None);
        }
        Some(generated)
    } else {
        None
    };

    let mut out = Vec::with_capacity(classified.kinds.len());
    for kind in &classified.kinds {
        match kind {
            KbdPromptKind::Password => {
                let p = password_ref.expect("password_ref verified above");
                out.push(p.clone());
            }
            KbdPromptKind::Otp => {
                let code = totp_code.as_ref().expect("totp_code verified above");
                out.push(code.code.clone());
            }
            KbdPromptKind::Unknown => return Ok(None),
        }
    }

    if needs_password {
        *password_auto_tried = true;
    }
    if let Some(code) = totp_code {
        *last_auto_totp_step = Some(code.time_step);
    }
    Ok(Some(out))
}
