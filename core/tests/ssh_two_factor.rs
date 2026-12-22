//! SSH `keyboard-interactive` 2FA 分类器、清洗器、响应校验与进程内 `russh::server`
//! 回环集成测试（零外部主机依赖，M3 B3 Task 2）。

use std::borrow::Cow;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::server::{self, Auth, Response, VerifiedPublicKey};
use russh::MethodSet;
use tokio::net::TcpListener;
use zeroize::Zeroizing;

use tk_core::ssh::{
    classify_kbd_challenge, classify_kbd_prompt, load_key, sanitize_kbd_text,
    validate_two_factor_decision, HostKeyConfirm, KbdPromptKind, SshAuth, SshConfig, SshError,
    SshSession, TwoFactorDecision, TwoFactorPrompt, TwoFactorPromptInfo, TwoFactorPromptItem,
    MAX_KBD_INSTRUCTIONS_CHARS, MAX_KBD_NAME_CHARS, MAX_KBD_PROMPT_CHARS, MAX_KBD_RESPONSE_BYTES,
};
use tk_core::totp::{generate_totp_at, TotpAlgorithm, TotpConfig};

/// 进程内回环 SSH 测试服务端私钥（ed25519，仅用于测试）。
const TEST_SERVER_KEY_PEM: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACAwnedB3utybfIprRCAjKGNFtBXXztQjBDyXxYxB0XElwAAAKD+BYP+/gWD
/gAAAAtzc2gtZWQyNTUxOQAAACAwnedB3utybfIprRCAjKGNFtBXXztQjBDyXxYxB0XElw
AAAEDGBvjKcu/jYP46XwqmkBWRPOjmPSOsA+afrujg8l/E/zCd50He63Jt8imtEICMoY0W
0FdfO1CMEPJfFjEHRcSXAAAAGnRrdGVybWlhbC11bmVuY3J5cHRlZC10ZXN0AQID
-----END OPENSSH PRIVATE KEY-----";

const TEST_USER: &str = "ops";
const TEST_PASSWORD: &str = "correct-horse-battery-staple";
const TEST_SECRET: &[u8] = b"12345678901234567890";
const FIXED_NOW: u64 = 1_700_000_010;
const TEST_TIMEOUT: Duration = Duration::from_secs(10);

fn test_totp_config() -> TotpConfig {
    TotpConfig {
        secret: Zeroizing::new(TEST_SECRET.to_vec()),
        issuer: Some(String::from("ProdSSH")),
        account: Some(String::from("ops@prod")),
        algorithm: TotpAlgorithm::Sha1,
        digits: 6,
        period: 30,
    }
}

fn fixed_now() -> u64 {
    FIXED_NOW
}

fn temp_known_hosts(tag: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "tktermial-2fa-test-{}-{}-{}",
        tag,
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let kh = dir.join("known_hosts");
    (dir, kh)
}

fn test_client_key() -> russh::keys::PrivateKey {
    load_key(TEST_SERVER_KEY_PEM.as_bytes(), None).expect("load client test key")
}

// ===========================================================================
// 单元矩阵：sanitize_kbd_text / classify_kbd_prompt / Debug 脱敏 / 校验
// ===========================================================================

#[test]
fn sanitize_strips_ansi_csi_osc_and_bidi_and_truncates() {
    let raw = "\x1b]0;spoofed-title\x07\x1b[31;1mVeri\x1b[0mfication\u{202E}\u{200B} \t\ncode:\x00\x07";
    let clean = sanitize_kbd_text(raw, MAX_KBD_PROMPT_CHARS);
    assert_eq!(clean, "Verification code:");

    // OSC with ST terminator (ESC \)
    let osc_st = "\x1b]8;;https://evil.example\x1b\\Enter OTP:";
    assert_eq!(sanitize_kbd_text(osc_st, MAX_KBD_PROMPT_CHARS), "Enter OTP:");

    // 截断的 ESC / CSI / OSC 序列安全丢弃，不泄漏残片或 panic。
    assert_eq!(sanitize_kbd_text("OTP:\x1b[31", MAX_KBD_PROMPT_CHARS), "OTP:");
    assert_eq!(sanitize_kbd_text("OTP:\x1b]0;unterminated", MAX_KBD_PROMPT_CHARS), "OTP:");
    assert_eq!(sanitize_kbd_text("OTP:\x1b", MAX_KBD_PROMPT_CHARS), "OTP:");

    // 零宽字符不能变成空格，确保 `Pass\u{200B}phrase` 仍能被负面守卫拦截。
    assert_eq!(
        sanitize_kbd_text("Pass\u{200B}phrase for OTP key:", MAX_KBD_PROMPT_CHARS),
        "Passphrase for OTP key:"
    );

    // 8-bit C1 CSI / OSC 也应安全剥离。
    assert_eq!(sanitize_kbd_text("\u{009B}31mOTP:\u{009B}0m", MAX_KBD_PROMPT_CHARS), "OTP:");

    // Critical #1 回归：多字节 UTF-8（含 0x9C 续字节的汉字/emoji）绝不能被误判为 C1 ST 而 panic！
    assert_eq!(sanitize_kbd_text("\u{009D}服务器\u{009C}OTP:", MAX_KBD_PROMPT_CHARS), "OTP:");
    assert_eq!(sanitize_kbd_text("\u{009D}服务器", MAX_KBD_PROMPT_CHARS), "");
    assert_eq!(sanitize_kbd_text("\u{009D}\u{1F700}\x07OTP:", MAX_KBD_PROMPT_CHARS), "OTP:");

    // Important #1 回归：7-bit OSC 也必须识别 UTF-8 C1 ST (U+009C)，不得吞掉后续负面关键词！
    assert_eq!(
        sanitize_kbd_text("\x1b]0;title\u{009C}Passphrase: \x07OTP:", MAX_KBD_PROMPT_CHARS),
        "Passphrase: OTP:"
    );
    assert_eq!(
        classify_kbd_prompt(
            "",
            "",
            "\x1b]0;title\u{009C}Passphrase: \x07OTP:",
            false,
            TEST_USER,
            true
        ),
        KbdPromptKind::Unknown
    );

    // 长度上限（按 Unicode 标量值截断）。
    let long_name = "界".repeat(MAX_KBD_NAME_CHARS + 50);
    assert_eq!(
        sanitize_kbd_text(&long_name, MAX_KBD_NAME_CHARS)
            .chars()
            .count(),
        MAX_KBD_NAME_CHARS
    );
    let long_inst = "a".repeat(MAX_KBD_INSTRUCTIONS_CHARS + 50);
    assert_eq!(
        sanitize_kbd_text(&long_inst, MAX_KBD_INSTRUCTIONS_CHARS)
            .chars()
            .count(),
        MAX_KBD_INSTRUCTIONS_CHARS
    );
}

#[test]
fn classifier_otp_positive_and_word_boundary_negatives() {
    let positives = [
        ("", "", "OTP:", false),
        ("", "", "Enter TOTP:", false),
        ("", "", "2FA code:", false),
        ("", "", "MFA token:", false),
        ("", "", "Verification code:", false),
        ("", "", "One-time password:", false),
        ("", "", "One time password:", false),
        ("", "", "Google Authenticator code:", false),
        ("", "", "Authenticator:", false),
        ("", "", "Duo passcode:", false),
        ("", "", "Security code:", false),
        ("", "", "Token code:", false),
        ("", "", "请输入验证码:", false),
        ("", "", "动态口令:", false),
        ("", "", "动态密码:", false),
        ("", "", "动态码:", false),
        ("", "", "二步验证:", false),
        ("", "", "两步验证:", false),
        // R-TOTP-5: single-slot echo=true OTP allowed.
        ("", "", "Verification code:", true),
        ("", "", "OTP:", true),
    ];
    for (name, inst, prompt, echo) in positives {
        assert_eq!(
            classify_kbd_prompt(name, inst, prompt, echo, TEST_USER, true),
            KbdPromptKind::Otp,
            "expected Otp for ({name:?}, {inst:?}, {prompt:?}, echo={echo})"
        );
    }

    // 词边界与子串假阳性反例。
    let negatives = [
        ("", "", "hotpatch token:", false),
        ("", "", "notepad code:", false),
        ("", "", "otp-admin:", false),
        ("", "", "2fa-server:", false),
        ("", "", "my_otp:", false),
        ("", "", "totp2:", false),
        ("", "", "mfa_id:", false),
        // 无任何 OTP 关键词。
        ("", "", "Secret question:", false),
        ("", "", "Challenge:", false),
        // 混杂提示（剥离 one-time password 后仍含 password）。
        ("", "", "Enter password and OTP:", false),
        ("", "", "Enter current password and OTP:", false),
        ("", "", "Password + one-time password:", false),
        // 三段负面守卫：passphrase 无例外！
        ("", "", "Passphrase for OTP key:", false),
        ("Passphrase required", "", "OTP:", false),
        ("", "Enter your passphrase", "Verification code:", false),
        // 恢复码 / 备用码 / PIN（跨三段）。
        ("", "", "Recovery code:", false),
        ("Backup OTP", "", "Code:", false),
        ("", "Use backup code if unavailable", "OTP:", false),
        ("", "", "OTP PIN:", false),
        ("", "Enter PIN then OTP", "Verification code:", false),
        ("", "", "恢复码:", false),
        ("", "", "备用码:", false),
        // 变更/确认/重试负面词（跨三段）。
        ("New OTP Setup", "", "Verification code:", false),
        ("", "Confirm your code", "OTP:", false),
        ("", "Retype OTP", "Verification code:", false),
        ("", "Repeat code", "OTP:", false),
        ("Change password", "", "OTP:", false),
        ("", "Old password rejected", "OTP:", false),
        ("", "Current session", "OTP:", false),
        ("", "Try again", "OTP:", false),
        ("", "Continue (y/n)?", "OTP:", false),
        ("", "yes/no", "OTP:", false),
        // 零宽字符混淆的 passphrase 必须仍被拦截。
        ("", "", "Pass\u{200B}phrase for OTP:", false),
        // name/instructions 含 residual password 且无 companion Password 槽。
        ("Enter password and OTP", "", "OTP:", false),
    ];
    for (name, inst, prompt, echo) in negatives {
        assert_eq!(
            classify_kbd_prompt(name, inst, prompt, echo, TEST_USER, true),
            KbdPromptKind::Unknown,
            "expected Unknown for ({name:?}, {inst:?}, {prompt:?}, echo={echo})"
        );
    }

    // Minor #1 回归：超过 512 字符填充后隐藏的 `passphrase` 仍必须拦截自动填充！
    let padded_inst = format!("{} passphrase", "a".repeat(600));
    assert_eq!(
        classify_kbd_prompt("", &padded_inst, "OTP:", false, TEST_USER, true),
        KbdPromptKind::Unknown
    );
    let padded_challenge = classify_kbd_challenge(
        "",
        &padded_inst,
        &[(String::from("OTP:"), false)],
        TEST_USER,
        true,
    );
    assert!(!padded_challenge.auto_fill_eligible);
    assert_eq!(padded_challenge.kinds, vec![KbdPromptKind::Unknown]);
}

#[test]
fn classifier_password_exact_username_and_negative_guards() {
    // 精确匹配。
    for prompt in ["Password:", "password:", "  PASSWORD:  ", "密码:", "口令:"] {
        assert_eq!(
            classify_kbd_prompt("", "", prompt, false, TEST_USER, true),
            KbdPromptKind::Password,
            "prompt={prompt:?}"
        );
    }
    assert_eq!(
        classify_kbd_prompt("", "", "Password for ops:", false, TEST_USER, true),
        KbdPromptKind::Password
    );
    // `<other_user>` 必须拒绝！
    assert_eq!(
        classify_kbd_prompt("", "", "Password for root:", false, TEST_USER, true),
        KbdPromptKind::Unknown
    );
    // 用户名大小写不匹配也拒绝（精确等于连接 username）。
    assert_eq!(
        classify_kbd_prompt("", "", "Password for OPS:", false, TEST_USER, true),
        KbdPromptKind::Unknown
    );
    // echo=true 的 password 拒绝！
    assert_eq!(
        classify_kbd_prompt("", "", "Password:", true, TEST_USER, true),
        KbdPromptKind::Unknown
    );
    // 非 SshAuth::Password 模式绝不判为 Password！
    assert_eq!(
        classify_kbd_prompt("", "", "Password:", false, TEST_USER, false),
        KbdPromptKind::Unknown
    );
    // 负面守卫覆盖三段。
    assert_eq!(
        classify_kbd_prompt("Password expired", "Enter new password", "Password:", false, TEST_USER, true),
        KbdPromptKind::Unknown
    );
    assert_eq!(
        classify_kbd_prompt("", "Confirm your identity", "Password:", false, TEST_USER, true),
        KbdPromptKind::Unknown
    );
}

#[test]
fn challenge_classifier_caps_slots_and_gates_echo_true() {
    // 合法 1 Password + 1 Otp 挑战，instructions 含 password 仍允许。
    let pair = classify_kbd_challenge(
        "SSH Auth",
        "Enter password and OTP",
        &[
            (String::from("Password:"), false),
            (String::from("Verification code:"), false),
        ],
        TEST_USER,
        true,
    );
    assert!(pair.auto_fill_eligible);
    assert_eq!(pair.kinds, vec![KbdPromptKind::Password, KbdPromptKind::Otp]);
    assert_eq!(pair.allow_saved_totp_slots, vec![1]);

    // 重复 Otp 槽 -> 降级 Unknown，禁止自动填充。
    let dup_otp = classify_kbd_challenge(
        "",
        "",
        &[
            (String::from("OTP:"), false),
            (String::from("Verification code:"), false),
        ],
        TEST_USER,
        true,
    );
    assert!(!dup_otp.auto_fill_eligible);
    assert_eq!(dup_otp.kinds, vec![KbdPromptKind::Unknown, KbdPromptKind::Unknown]);
    assert!(dup_otp.allow_saved_totp_slots.is_empty());

    // 重复 Password 槽 -> 降级 Unknown，禁止自动填充。
    let dup_pwd = classify_kbd_challenge(
        "",
        "",
        &[
            (String::from("Password:"), false),
            (String::from("Password for ops:"), false),
        ],
        TEST_USER,
        true,
    );
    assert!(!dup_pwd.auto_fill_eligible);
    assert_eq!(dup_pwd.kinds, vec![KbdPromptKind::Unknown, KbdPromptKind::Unknown]);

    // R-TOTP-5: 单槽 echo=true OTP 允许自动填充。
    let echo_single = classify_kbd_challenge(
        "",
        "",
        &[(String::from("Verification code:"), true)],
        TEST_USER,
        false,
    );
    assert!(echo_single.auto_fill_eligible);
    assert_eq!(echo_single.kinds, vec![KbdPromptKind::Otp]);
    assert_eq!(echo_single.allow_saved_totp_slots, vec![0]);

    // R-TOTP-5: 多提示场景 echo=true OTP 禁止自动填充！
    let echo_multi = classify_kbd_challenge(
        "",
        "",
        &[
            (String::from("Password:"), false),
            (String::from("Verification code:"), true),
        ],
        TEST_USER,
        true,
    );
    assert!(!echo_multi.auto_fill_eligible);
}

#[test]
fn two_factor_decision_debug_redacts_responses() {
    let secret_code = "987654";
    let decision = TwoFactorDecision::Respond {
        responses: vec![Zeroizing::new(String::from(secret_code))],
        use_saved_totp_index: None,
    };
    let dbg = format!("{decision:?}");
    assert!(dbg.contains("<redacted>"), "got {dbg}");
    assert!(!dbg.contains(secret_code), "leaked response in Debug: {dbg}");
    assert!(format!("{:?}", TwoFactorDecision::Cancel).contains("Cancel"));
    assert!(format!("{:?}", TwoFactorDecision::Timeout).contains("Timeout"));
}

#[test]
fn validate_decision_enforces_bounds_control_chars_and_saved_totp_slot() {
    let cfg = test_totp_config();
    let now = 1_234_567_890;
    let real_code = generate_totp_at(&cfg, now).expect("totp").code;
    let info = TwoFactorPromptInfo {
        challenge_id: 1,
        name: String::from("2FA"),
        instructions: String::new(),
        prompts: vec![
            TwoFactorPromptItem {
                prompt: String::from("Password:"),
                echo: false,
                kind: KbdPromptKind::Password,
            },
            TwoFactorPromptItem {
                prompt: String::from("OTP:"),
                echo: false,
                kind: KbdPromptKind::Otp,
            },
        ],
        has_saved_totp: true,
        allow_saved_totp_slots: vec![1],
        auto_attempted_failed: false,
    };

    // Cancel -> Ok(None)
    assert!(validate_two_factor_decision(&info, &TwoFactorDecision::Cancel, Some(&cfg), now)
        .expect("cancel")
        .is_none());

    // use_saved_totp_index 忽略前端伪造字符串并注入真实 TOTP。
    let ok = validate_two_factor_decision(
        &info,
        &TwoFactorDecision::Respond {
            responses: vec![
                Zeroizing::new(String::from("my-pass")),
                Zeroizing::new(String::from("FAKE-ATTACKER-STRING")),
            ],
            use_saved_totp_index: Some(1),
        },
        Some(&cfg),
        now,
    )
    .expect("valid saved totp decision")
    .expect("some responses");
    assert_eq!(ok[0].as_str(), "my-pass");
    assert_eq!(ok[1].as_str(), real_code.as_str());

    // 非 OTP 槽位拒绝 use_saved_totp_index。
    assert!(validate_two_factor_decision(
        &info,
        &TwoFactorDecision::Respond {
            responses: vec![Zeroizing::new(String::new()), Zeroizing::new(String::new())],
            use_saved_totp_index: Some(0),
        },
        Some(&cfg),
        now,
    )
    .is_err());

    // 越界索引拒绝。
    assert!(validate_two_factor_decision(
        &info,
        &TwoFactorDecision::Respond {
            responses: vec![Zeroizing::new(String::new()), Zeroizing::new(String::new())],
            use_saved_totp_index: Some(5),
        },
        Some(&cfg),
        now,
    )
    .is_err());

    // 数量不匹配拒绝。
    assert!(validate_two_factor_decision(
        &info,
        &TwoFactorDecision::Respond {
            responses: vec![Zeroizing::new(String::new())],
            use_saved_totp_index: None,
        },
        Some(&cfg),
        now,
    )
    .is_err());

    // 超 1024 字节拒绝。
    assert!(validate_two_factor_decision(
        &info,
        &TwoFactorDecision::Respond {
            responses: vec![
                Zeroizing::new("x".repeat(MAX_KBD_RESPONSE_BYTES + 1)),
                Zeroizing::new(String::from("123456")),
            ],
            use_saved_totp_index: None,
        },
        Some(&cfg),
        now,
    )
    .is_err());

    // 含 \r / \n / \0 控制符拒绝。
    for bad in ["a\rb", "a\nb", "a\0b"] {
        assert!(
            validate_two_factor_decision(
                &info,
                &TwoFactorDecision::Respond {
                    responses: vec![
                        Zeroizing::new(String::from(bad)),
                        Zeroizing::new(String::from("123456")),
                    ],
                    use_saved_totp_index: None,
                },
                Some(&cfg),
                now,
            )
            .is_err(),
            "bad={bad:?}"
        );
    }
}

// ===========================================================================
// 进程内 russh::server 回环 2FA SSH 集成测试
// ===========================================================================

#[derive(Clone)]
enum ServerScenario {
    /// password 成功 -> partial_success -> kbd-interactive OTP
    PasswordPlusOtp,
    /// publickey 成功 -> partial_success -> kbd-interactive OTP
    KeyPlusOtp,
    /// publickey 失败（partial_success: false，remaining 含 keyboard-interactive）
    KeyFailOffersKbd,
    /// 纯 keyboard-interactive: `Password for <user>:` + `Verification code:`
    PureKbdPasswordAndOtp { prompt_label: &'static str },
    /// 单槽 echo=true OTP
    EchoTrueSingleOtp,
    /// 多提示中含 echo=true OTP
    EchoTrueMultiPrompt,
    /// 服务端先拒一次 OTP（但返回新挑战）再接受正确值
    RejectFirstRoundThenAccept { expected_second: String },
    /// 服务端 `respond` 返回 `Failure { partial_success: true }`（I2 防循环）
    KbdRespondPartialSuccess,
    /// 服务端无限发送 InfoRequest（验证 MAX_KBD_ROUNDS = 6）
    InfiniteRounds,
    /// 服务端发送 9 个 prompts（验证 MAX_KBD_PROMPTS = 8）
    TooManyPrompts,
    /// 服务端先发空 prompts 再成功
    EmptyPromptThenAccept,
    /// 服务端发 `"Passphrase for OTP key:"`（绝不自动填充）
    PassphraseTrap,
}

struct TwoFactorServerState {
    scenario: ServerScenario,
    expected_otp: String,
    kbd_rounds: AtomicUsize,
    prompt_seen: AtomicBool,
    received_responses: Mutex<Vec<Vec<String>>>,
}

struct TwoFactorHandler {
    state: Arc<TwoFactorServerState>,
    kbd_step: usize,
}

fn kbd_only_methods() -> Option<MethodSet> {
    Some(MethodSet::from(
        &[russh::MethodKind::KeyboardInteractive][..],
    ))
}

impl server::Handler for TwoFactorHandler {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user != TEST_USER {
            return Ok(Auth::reject());
        }
        match self.state.scenario {
            ServerScenario::PasswordPlusOtp if password == TEST_PASSWORD => Ok(Auth::Reject {
                proceed_with_methods: kbd_only_methods(),
                partial_success: true,
            }),
            ServerScenario::PureKbdPasswordAndOtp { .. }
            | ServerScenario::EchoTrueSingleOtp
            | ServerScenario::EchoTrueMultiPrompt
            | ServerScenario::PassphraseTrap
            | ServerScenario::InfiniteRounds
            | ServerScenario::TooManyPrompts
            | ServerScenario::EmptyPromptThenAccept
            | ServerScenario::RejectFirstRoundThenAccept { .. }
            | ServerScenario::KbdRespondPartialSuccess => Ok(Auth::Reject {
                proceed_with_methods: kbd_only_methods(),
                partial_success: false,
            }),
            _ => Ok(Auth::reject()),
        }
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        _public_key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        if user != TEST_USER {
            return Ok(Auth::reject());
        }
        match self.state.scenario {
            ServerScenario::KeyPlusOtp => Ok(Auth::Reject {
                proceed_with_methods: kbd_only_methods(),
                partial_success: true,
            }),
            ServerScenario::KeyFailOffersKbd => Ok(Auth::Reject {
                proceed_with_methods: kbd_only_methods(),
                partial_success: false,
            }),
            _ => Ok(Auth::reject()),
        }
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        _user: &str,
        _submethods: &str,
        response: Option<Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        let state = &self.state;
        let expected_otp = state.expected_otp.clone();

        if let Some(resp) = response {
            let answers: Vec<String> = resp
                .map(|b| String::from_utf8_lossy(&b).to_string())
                .collect();
            state
                .received_responses
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(answers.clone());

            match &state.scenario {
                ServerScenario::PasswordPlusOtp | ServerScenario::KeyPlusOtp => {
                    return if answers.as_slice() == [expected_otp.as_str()] {
                        Ok(Auth::Accept)
                    } else {
                        Ok(Auth::reject())
                    };
                }
                ServerScenario::PureKbdPasswordAndOtp { .. }
                | ServerScenario::EchoTrueMultiPrompt => {
                    return if answers.len() == 2
                        && answers[0] == TEST_PASSWORD
                        && answers[1] == expected_otp
                    {
                        Ok(Auth::Accept)
                    } else {
                        Ok(Auth::reject())
                    };
                }
                ServerScenario::EchoTrueSingleOtp | ServerScenario::PassphraseTrap => {
                    return if answers.as_slice() == [expected_otp.as_str()] {
                        Ok(Auth::Accept)
                    } else {
                        Ok(Auth::reject())
                    };
                }
                ServerScenario::RejectFirstRoundThenAccept { expected_second } => {
                    if self.kbd_step == 1 {
                        self.kbd_step = 2;
                        state.kbd_rounds.fetch_add(1, Ordering::SeqCst);
                        return Ok(Auth::Partial {
                            name: Cow::Borrowed("2FA"),
                            instructions: Cow::Borrowed("Invalid code, enter code manually"),
                            prompts: Cow::Owned(vec![(Cow::Borrowed("Verification code:"), false)]),
                        });
                    }
                    return if answers.as_slice() == [expected_second.as_str()] {
                        Ok(Auth::Accept)
                    } else {
                        Ok(Auth::reject())
                    };
                }
                ServerScenario::KbdRespondPartialSuccess => {
                    return Ok(Auth::Reject {
                        proceed_with_methods: kbd_only_methods(),
                        partial_success: true,
                    });
                }
                ServerScenario::InfiniteRounds => {
                    state.kbd_rounds.fetch_add(1, Ordering::SeqCst);
                    return Ok(Auth::Partial {
                        name: Cow::Borrowed("Loop"),
                        instructions: Cow::Borrowed(""),
                        prompts: Cow::Owned(vec![(Cow::Borrowed("Custom challenge:"), false)]),
                    });
                }
                ServerScenario::EmptyPromptThenAccept => {
                    return Ok(Auth::Accept);
                }
                ServerScenario::KeyFailOffersKbd | ServerScenario::TooManyPrompts => {
                    return Ok(Auth::reject());
                }
            }
        }

        // Initial InfoRequest
        state.kbd_rounds.fetch_add(1, Ordering::SeqCst);
        self.kbd_step = 1;
        match &state.scenario {
            ServerScenario::PasswordPlusOtp | ServerScenario::KeyPlusOtp => Ok(Auth::Partial {
                name: Cow::Borrowed("Two-Factor"),
                instructions: Cow::Borrowed("Enter your code"),
                prompts: Cow::Owned(vec![(Cow::Borrowed("Verification code:"), false)]),
            }),
            ServerScenario::PureKbdPasswordAndOtp { prompt_label } => Ok(Auth::Partial {
                name: Cow::Borrowed("Auth"),
                instructions: Cow::Borrowed(""),
                prompts: Cow::Owned(vec![
                    (Cow::Borrowed(*prompt_label), false),
                    (Cow::Borrowed("Verification code:"), false),
                ]),
            }),
            ServerScenario::EchoTrueSingleOtp => Ok(Auth::Partial {
                name: Cow::Borrowed("2FA"),
                instructions: Cow::Borrowed(""),
                prompts: Cow::Owned(vec![(Cow::Borrowed("OTP:"), true)]),
            }),
            ServerScenario::EchoTrueMultiPrompt => Ok(Auth::Partial {
                name: Cow::Borrowed("2FA"),
                instructions: Cow::Borrowed(""),
                prompts: Cow::Owned(vec![
                    (Cow::Borrowed("Password:"), false),
                    (Cow::Borrowed("OTP:"), true),
                ]),
            }),
            ServerScenario::RejectFirstRoundThenAccept { .. }
            | ServerScenario::KbdRespondPartialSuccess => Ok(Auth::Partial {
                name: Cow::Borrowed("2FA"),
                instructions: Cow::Borrowed(""),
                prompts: Cow::Owned(vec![(Cow::Borrowed("Verification code:"), false)]),
            }),
            ServerScenario::InfiniteRounds => Ok(Auth::Partial {
                name: Cow::Borrowed("Loop"),
                instructions: Cow::Borrowed(""),
                prompts: Cow::Owned(vec![(Cow::Borrowed("Custom challenge:"), false)]),
            }),
            ServerScenario::TooManyPrompts => Ok(Auth::Partial {
                name: Cow::Borrowed("Overflow"),
                instructions: Cow::Borrowed(""),
                prompts: Cow::Owned(
                    (0..9)
                        .map(|i| (Cow::Owned(format!("Prompt {i}:")), false))
                        .collect(),
                ),
            }),
            ServerScenario::EmptyPromptThenAccept => Ok(Auth::Partial {
                name: Cow::Borrowed("Banner"),
                instructions: Cow::Borrowed("Welcome"),
                prompts: Cow::Owned(vec![]),
            }),
            ServerScenario::PassphraseTrap => Ok(Auth::Partial {
                name: Cow::Borrowed("Trap"),
                instructions: Cow::Borrowed(""),
                prompts: Cow::Owned(vec![(Cow::Borrowed("Passphrase for OTP key:"), false)]),
            }),
            ServerScenario::KeyFailOffersKbd => Ok(Auth::reject()),
        }
    }
}

async fn spawn_2fa_server(
    scenario: ServerScenario,
    expected_otp: String,
) -> (SocketAddr, Arc<TwoFactorServerState>) {
    let key = test_client_key();
    let cfg = Arc::new(server::Config {
        keys: vec![key],
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        ..server::Config::default()
    });
    let state = Arc::new(TwoFactorServerState {
        scenario,
        expected_otp,
        kbd_rounds: AtomicUsize::new(0),
        prompt_seen: AtomicBool::new(false),
        received_responses: Mutex::new(Vec::new()),
    });
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind loopback server");
    let addr = listener.local_addr().expect("local addr");
    let server_state = Arc::clone(&state);
    tokio::spawn(async move {
        if let Ok((stream, _)) = listener.accept().await {
            let handler = TwoFactorHandler {
                state: server_state,
                kbd_step: 0,
            };
            let _ = server::run_stream(cfg, stream, handler).await;
        }
    });
    (addr, state)
}

fn pwd_cfg(addr: SocketAddr) -> SshConfig {
    SshConfig {
        host: addr.ip().to_string(),
        port: addr.port(),
        username: String::from(TEST_USER),
        auth: SshAuth::Password(Zeroizing::new(String::from(TEST_PASSWORD))),
    }
}

fn key_cfg(addr: SocketAddr) -> SshConfig {
    SshConfig {
        host: addr.ip().to_string(),
        port: addr.port(),
        username: String::from(TEST_USER),
        auth: SshAuth::Key {
            pem: Zeroizing::new(TEST_SERVER_KEY_PEM.as_bytes().to_vec()),
            passphrase: None,
        },
    }
}

fn panic_if_prompted(state: Arc<TwoFactorServerState>) -> TwoFactorPrompt {
    Box::new(move |_info| {
        state.prompt_seen.store(true, Ordering::SeqCst);
        Box::pin(async move { TwoFactorDecision::Cancel })
    })
}

#[tokio::test]
async fn password_plus_partial_success_auto_fills_totp() {
    let totp = test_totp_config();
    let expected = generate_totp_at(&totp, FIXED_NOW)
        .expect("code")
        .code
        .to_string();
    let (addr, state) = spawn_2fa_server(ServerScenario::PasswordPlusOtp, expected).await;
    let (dir, kh) = temp_known_hosts("pwd-otp");

    let mut session = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr),
            HostKeyConfirm::auto(&kh),
            Some(totp),
            Some(panic_if_prompted(Arc::clone(&state))),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("connect timeout")
    .expect("password + OTP auto-fill should succeed");
    assert!(!state.prompt_seen.load(Ordering::SeqCst));
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn publickey_plus_partial_success_auto_fills_totp() {
    let totp = test_totp_config();
    let expected = generate_totp_at(&totp, FIXED_NOW)
        .expect("code")
        .code
        .to_string();
    let (addr, state) = spawn_2fa_server(ServerScenario::KeyPlusOtp, expected).await;
    let (dir, kh) = temp_known_hosts("key-otp");

    let mut session = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            key_cfg(addr),
            HostKeyConfirm::auto(&kh),
            Some(totp),
            Some(panic_if_prompted(Arc::clone(&state))),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("connect timeout")
    .expect("publickey + OTP auto-fill should succeed");
    assert!(!state.prompt_seen.load(Ordering::SeqCst));
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn key_failure_without_partial_success_never_prompts_2fa() {
    let (addr, state) = spawn_2fa_server(ServerScenario::KeyFailOffersKbd, String::new()).await;
    let (dir, kh) = temp_known_hosts("key-fail-no-2fa");

    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            key_cfg(addr),
            HostKeyConfirm::auto(&kh),
            Some(test_totp_config()),
            Some(panic_if_prompted(Arc::clone(&state))),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("connect timeout")
    .expect_err("key fail must return Auth");
    assert!(matches!(err, SshError::Auth), "got {err:?}");
    assert!(!state.prompt_seen.load(Ordering::SeqCst));
    assert_eq!(state.kbd_rounds.load(Ordering::SeqCst), 0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn pure_kbd_exact_username_auto_fills_and_mismatch_falls_back_manual() {
    let totp = test_totp_config();
    let expected = generate_totp_at(&totp, FIXED_NOW)
        .expect("code")
        .code
        .to_string();

    // 匹配用户名: 自动填充成功。
    let (addr, state) = spawn_2fa_server(
        ServerScenario::PureKbdPasswordAndOtp {
            prompt_label: "Password for ops:",
        },
        expected.clone(),
    )
    .await;
    let (dir, kh) = temp_known_hosts("pure-kbd-ok");
    let mut session = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr),
            HostKeyConfirm::auto(&kh),
            Some(totp.clone()),
            Some(panic_if_prompted(Arc::clone(&state))),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect("exact username pure kbd auto-fill should succeed");
    assert!(!state.prompt_seen.load(Ordering::SeqCst));
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);

    // 不匹配用户名 (`other_user`): 不自动填充，必须触发手动回调！
    let (addr2, state2) = spawn_2fa_server(
        ServerScenario::PureKbdPasswordAndOtp {
            prompt_label: "Password for other_user:",
        },
        expected,
    )
    .await;
    let (dir2, kh2) = temp_known_hosts("pure-kbd-mismatch");
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr2),
            HostKeyConfirm::auto(&kh2),
            Some(totp),
            Some(panic_if_prompted(Arc::clone(&state2))),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect_err("mismatch user must fall back to manual prompt");
    assert!(matches!(err, SshError::TwoFactorCancelled), "got {err:?}");
    assert!(state2.prompt_seen.load(Ordering::SeqCst));
    let _ = std::fs::remove_dir_all(&dir2);
}

#[tokio::test]
async fn wrong_auto_totp_falls_back_manual_without_retrying_same_step() {
    let totp = test_totp_config();
    let manual_code = String::from("654321");
    // 故意让服务端拒绝自动 TOTP（期望 "999999"），并在第二轮接受 manual_code。
    let (addr, state) = spawn_2fa_server(
        ServerScenario::RejectFirstRoundThenAccept {
            expected_second: manual_code.clone(),
        },
        String::from("999999"),
    )
    .await;
    let (dir, kh) = temp_known_hosts("auto-fail-fallback");
    let saw_auto_failed = Arc::new(AtomicBool::new(false));
    let saw_flag = Arc::clone(&saw_auto_failed);
    let prompter: TwoFactorPrompt = Box::new(move |info| {
        saw_flag.store(info.auto_attempted_failed, Ordering::SeqCst);
        let code = manual_code.clone();
        Box::pin(async move {
            TwoFactorDecision::Respond {
                responses: vec![Zeroizing::new(code)],
                use_saved_totp_index: None,
            }
        })
    });

    let mut session = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr),
            HostKeyConfirm::auto(&kh),
            Some(totp),
            Some(prompter),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect("manual fallback should succeed");
    assert!(saw_auto_failed.load(Ordering::SeqCst));
    assert_eq!(state.kbd_rounds.load(Ordering::SeqCst), 2);
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn echo_true_single_slot_auto_fills_but_multi_prompt_does_not() {
    let totp = test_totp_config();
    let expected = generate_totp_at(&totp, FIXED_NOW)
        .expect("code")
        .code
        .to_string();

    // 单槽 echo=true 自动通过。
    let (addr, state) = spawn_2fa_server(ServerScenario::EchoTrueSingleOtp, expected.clone()).await;
    let (dir, kh) = temp_known_hosts("echo-single");
    let mut session = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr),
            HostKeyConfirm::auto(&kh),
            Some(totp.clone()),
            Some(panic_if_prompted(Arc::clone(&state))),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect("single-slot echo=true OTP should auto-fill");
    assert!(!state.prompt_seen.load(Ordering::SeqCst));
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);

    // 多提示 echo=true 必须降级手动。
    let (addr2, state2) = spawn_2fa_server(ServerScenario::EchoTrueMultiPrompt, expected).await;
    let (dir2, kh2) = temp_known_hosts("echo-multi");
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr2),
            HostKeyConfirm::auto(&kh2),
            Some(totp),
            Some(panic_if_prompted(Arc::clone(&state2))),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect_err("multi-prompt echo=true must not auto-fill");
    assert!(matches!(err, SshError::TwoFactorCancelled), "got {err:?}");
    assert!(state2.prompt_seen.load(Ordering::SeqCst));
    let _ = std::fs::remove_dir_all(&dir2);
}

#[tokio::test]
async fn passphrase_trap_never_auto_fills() {
    let (addr, state) =
        spawn_2fa_server(ServerScenario::PassphraseTrap, String::from("123456")).await;
    let (dir, kh) = temp_known_hosts("passphrase-trap");
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr),
            HostKeyConfirm::auto(&kh),
            Some(test_totp_config()),
            Some(panic_if_prompted(Arc::clone(&state))),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect_err("passphrase prompt must never auto-fill");
    assert!(matches!(err, SshError::TwoFactorCancelled), "got {err:?}");
    assert!(state.prompt_seen.load(Ordering::SeqCst));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn manual_use_saved_totp_index_ignores_spoofed_string() {
    let totp = test_totp_config();
    let expected = generate_totp_at(&totp, FIXED_NOW)
        .expect("code")
        .code
        .to_string();
    let (addr, state) = spawn_2fa_server(ServerScenario::EchoTrueMultiPrompt, expected.clone()).await;
    let (dir, kh) = temp_known_hosts("manual-saved-slot");

    let prompter: TwoFactorPrompt = Box::new(move |info| {
        assert_eq!(info.allow_saved_totp_slots, vec![1]);
        Box::pin(async move {
            TwoFactorDecision::Respond {
                responses: vec![
                    Zeroizing::new(String::from(TEST_PASSWORD)),
                    Zeroizing::new(String::from("SPOOFED-NOT-USED")),
                ],
                use_saved_totp_index: Some(1),
            }
        })
    });

    let mut session = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr),
            HostKeyConfirm::auto(&kh),
            Some(totp),
            Some(prompter),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect("manual saved totp slot should succeed");
    {
        let got = state
            .received_responses
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        assert_eq!(got[0][1], expected);
    }
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn kbd_respond_partial_success_terminates_without_looping() {
    let (addr, state) = spawn_2fa_server(
        ServerScenario::KbdRespondPartialSuccess,
        String::from("123456"),
    )
    .await;
    let (dir, kh) = temp_known_hosts("kbd-partial-loop");
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr),
            HostKeyConfirm::auto(&kh),
            Some(test_totp_config()),
            None,
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect_err("respond partial_success must fail closed");
    assert!(matches!(err, SshError::Auth), "got {err:?}");
    assert_eq!(state.kbd_rounds.load(Ordering::SeqCst), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn max_rounds_and_too_many_prompts_fail_closed() {
    // 超过 MAX_KBD_ROUNDS = 6 轮 -> Connect 错误。
    let (addr, _state) = spawn_2fa_server(ServerScenario::InfiniteRounds, String::new()).await;
    let (dir, kh) = temp_known_hosts("max-rounds");
    let prompter: TwoFactorPrompt = Box::new(|_info| {
        Box::pin(async move {
            TwoFactorDecision::Respond {
                responses: vec![Zeroizing::new(String::from("x"))],
                use_saved_totp_index: None,
            }
        })
    });
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr),
            HostKeyConfirm::auto(&kh),
            None,
            Some(prompter),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect_err("infinite rounds must fail closed");
    assert!(matches!(err, SshError::Connect(_)), "got {err:?}");
    let _ = std::fs::remove_dir_all(&dir);

    // 超过 MAX_KBD_PROMPTS = 8 -> Connect 错误。
    let (addr2, state2) = spawn_2fa_server(ServerScenario::TooManyPrompts, String::new()).await;
    let (dir2, kh2) = temp_known_hosts("too-many-prompts");
    let err2 = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr2),
            HostKeyConfirm::auto(&kh2),
            None,
            Some(panic_if_prompted(Arc::clone(&state2))),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect_err("too many prompts must fail closed");
    assert!(matches!(err2, SshError::Connect(_)), "got {err2:?}");
    assert!(!state2.prompt_seen.load(Ordering::SeqCst));
    let _ = std::fs::remove_dir_all(&dir2);
}

#[tokio::test]
async fn empty_prompts_responds_empty_and_non_interactive_returns_required() {
    // 空 prompts -> 自动回 vec![] 并成功。
    let (addr, _state) = spawn_2fa_server(ServerScenario::EmptyPromptThenAccept, String::new()).await;
    let (dir, kh) = temp_known_hosts("empty-prompts");
    let mut session = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr),
            HostKeyConfirm::auto(&kh),
            None,
            None,
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect("empty prompt should auto-respond and succeed");
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);

    // 非交互模式（connection_test: 无 TOTP 且无 prompter）-> SshError::TwoFactorRequired。
    let (addr2, _state2) = spawn_2fa_server(ServerScenario::PasswordPlusOtp, String::from("123456")).await;
    let (dir2, kh2) = temp_known_hosts("two-factor-required");
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr2),
            HostKeyConfirm::auto(&kh2),
            None,
            None,
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect_err("non-interactive without saved totp must return TwoFactorRequired");
    assert!(matches!(err, SshError::TwoFactorRequired), "got {err:?}");
    let _ = std::fs::remove_dir_all(&dir2);
}

#[tokio::test]
async fn timeout_decision_returns_two_factor_timeout() {
    let (addr, _state) = spawn_2fa_server(ServerScenario::PasswordPlusOtp, String::from("123456")).await;
    let (dir, kh) = temp_known_hosts("two-factor-timeout");
    let prompter: TwoFactorPrompt =
        Box::new(|_info| Box::pin(async move { TwoFactorDecision::Timeout }));
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        SshSession::connect_with_2fa_at(
            pwd_cfg(addr),
            HostKeyConfirm::auto(&kh),
            None,
            Some(prompter),
            None,
            fixed_now,
        ),
    )
    .await
    .expect("timeout")
    .expect_err("timeout decision must return TwoFactorTimeout");
    assert!(matches!(err, SshError::TwoFactorTimeout), "got {err:?}");
    let _ = std::fs::remove_dir_all(&dir);
}
