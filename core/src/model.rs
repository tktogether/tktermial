//! 领域模型：书签、分组与快捷命令。

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// 书签：一台可连接主机的持久化描述。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bookmark {
    pub id: Uuid,
    pub name: String,
    /// 所属分组；`None` 表示未分组（根层级）。
    pub group_id: Option<Uuid>,
    pub host: String,
    pub port: u16,
    pub username: String,
    /// 关联凭证的 id；凭证内容由凭证库（Task 5）管理。
    pub credential_id: Option<Uuid>,
    pub color: Option<String>,
    /// 收藏星标（M1.1 吸收段）：目录顶部"收藏"虚拟组与台账星标的数据源。
    /// serde default 向后兼容既有 bookmarks.json（缺字段 = false）。
    #[serde(default)]
    pub favorite: bool,
    /// 上次连接时间（epoch 秒；Round 9）：会话进入已建立态时由会话服务戳记
    /// 落盘。serde default 向后兼容既有数据（缺字段 = None = "—"）；
    /// 同时为 M2"最近"虚拟组的依赖字段（语义：记录时刻 = 进入已建立态）。
    #[serde(default)]
    pub last_connected_at: Option<u64>,
    /// 端口转发规则（M2b）：默认空。旧 bookmarks.json 缺该字段时按空规则
    /// 加载，不做数据迁移。
    #[serde(default)]
    pub tunnels: Vec<TunnelRule>,
}

/// 分组：书签的编号目录层级，`parent_id` 允许嵌套。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Group {
    pub id: Uuid,
    pub name: String,
    pub parent_id: Option<Uuid>,
}

/// 快捷命令：可复用的一段命令文本，由命令面板发送到活动会话。
///
/// 只保存用户输入的名称、命令与可选描述，不含任何秘密；`sort_order` 由
/// 存储层维护（0 起始连续编号，`list` 按该字段升序返回）。存储层在写入前
/// 去除命令末尾所有 CR/LF（保留内部换行），发送层统一追加单个 `\r`。
/// 字段缺省兼容早期/不完整输入：`description` 缺省为 `None`，
/// `sort_order` 缺省为 0。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuickCommand {
    pub id: Uuid,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub sort_order: u32,
}

/// 单条书签允许配置的隧道规则数量上限。
const MAX_TUNNEL_RULES: usize = 32;

/// 主机字段（trim 后）允许的最大字符数。
const MAX_TUNNEL_HOST_CHARS: usize = 255;

/// 隧道类型：本地转发、远程转发与动态（SOCKS5）转发。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TunnelKind {
    /// 本地端口转发：本机回环端口 → 远端目标。
    Local,
    /// 远程端口转发：远端绑定端口 → 目标。
    Remote,
    /// 动态转发：本机回环 SOCKS5 代理。
    Dynamic,
}

/// 书签关联的单条端口转发规则；只保存配置，不含秘密。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TunnelRule {
    pub id: Uuid,
    pub kind: TunnelKind,
    /// 发起绑定的一侧地址；local/dynamic 仅允许回环地址。
    pub bind_host: String,
    /// 绑定端口；remote 的 0 表示由服务器分配。
    pub bind_port: u16,
    /// 转发的目标地址；dynamic 为空。
    pub target_host: String,
    /// 转发的目标端口；dynamic 为 0。
    pub target_port: u16,
    /// 是否随会话启用；校验不因禁用而放宽。
    pub enabled: bool,
}

/// 校验一组隧道规则。
///
/// 规则数不超过 32、id 唯一、主机 trim 后非空且不超过 255 个字符；
/// local/dynamic 仅允许回环绑定地址，remote 允许端口 0（服务器分配）。
/// 端口字段为 `u16`，天然不超过 65535。错误包含规则序号（1 起始）与
/// 规则 id，便于界面定位；规则本身不含秘密。
pub fn validate_tunnel_rules(rules: &[TunnelRule]) -> Result<(), String> {
    if rules.len() > MAX_TUNNEL_RULES {
        return Err(format!(
            "隧道规则最多 {MAX_TUNNEL_RULES} 条（当前 {} 条）",
            rules.len()
        ));
    }

    let mut seen = HashSet::with_capacity(rules.len());
    for (index, rule) in rules.iter().enumerate() {
        if !seen.insert(rule.id) {
            return Err(format!(
                "第 {} 条隧道规则的 id {} 与前面的规则重复",
                index + 1,
                rule.id
            ));
        }
    }

    for (index, rule) in rules.iter().enumerate() {
        validate_tunnel_rule(index + 1, rule)?;
    }
    Ok(())
}

fn validate_tunnel_rule(position: usize, rule: &TunnelRule) -> Result<(), String> {
    match rule.kind {
        TunnelKind::Local => {
            let bind_host = checked_tunnel_host(position, rule, "bind_host", &rule.bind_host)?;
            if !is_loopback_tunnel_host(bind_host) {
                return Err(tunnel_rule_error(
                    position,
                    rule,
                    "bind_host 仅允许 127.0.0.1、::1 或 localhost",
                ));
            }
            if rule.bind_port == 0 {
                return Err(tunnel_rule_error(
                    position,
                    rule,
                    "bind_port 必须在 1–65535 之间",
                ));
            }
            checked_tunnel_host(position, rule, "target_host", &rule.target_host)?;
            if rule.target_port == 0 {
                return Err(tunnel_rule_error(
                    position,
                    rule,
                    "target_port 必须在 1–65535 之间",
                ));
            }
        }
        TunnelKind::Dynamic => {
            let bind_host = checked_tunnel_host(position, rule, "bind_host", &rule.bind_host)?;
            if !is_loopback_tunnel_host(bind_host) {
                return Err(tunnel_rule_error(
                    position,
                    rule,
                    "bind_host 仅允许 127.0.0.1、::1 或 localhost",
                ));
            }
            if rule.bind_port == 0 {
                return Err(tunnel_rule_error(
                    position,
                    rule,
                    "bind_port 必须在 1–65535 之间",
                ));
            }
            if !rule.target_host.is_empty() {
                return Err(tunnel_rule_error(position, rule, "target_host 必须为空"));
            }
            if rule.target_port != 0 {
                return Err(tunnel_rule_error(position, rule, "target_port 必须为 0"));
            }
        }
        TunnelKind::Remote => {
            checked_tunnel_host(position, rule, "bind_host", &rule.bind_host)?;
            checked_tunnel_host(position, rule, "target_host", &rule.target_host)?;
            if rule.target_port == 0 {
                return Err(tunnel_rule_error(
                    position,
                    rule,
                    "target_port 必须在 1–65535 之间",
                ));
            }
        }
    }
    Ok(())
}

/// 校验主机字段并返回 trim 后的值：非空、Unicode/UTF-16 长度不超过 255、
/// 不含禁用控制/Bidi/零宽字符、trim 后不含内部空白。
fn checked_tunnel_host<'a>(
    position: usize,
    rule: &TunnelRule,
    field: &str,
    value: &'a str,
) -> Result<&'a str, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(tunnel_rule_error(
            position,
            rule,
            &format!("{field} 不能为空"),
        ));
    }
    if trimmed.chars().count() > MAX_TUNNEL_HOST_CHARS
        || trimmed.encode_utf16().count() > MAX_TUNNEL_HOST_CHARS
    {
        return Err(tunnel_rule_error(
            position,
            rule,
            &format!("{field} 超过 {MAX_TUNNEL_HOST_CHARS} 个字符"),
        ));
    }
    if value
        .chars()
        .any(crate::credential_target::is_forbidden_target_char)
    {
        return Err(tunnel_rule_error(
            position,
            rule,
            &format!("{field} 包含非法控制字符"),
        ));
    }
    if trimmed.chars().any(char::is_whitespace) {
        return Err(tunnel_rule_error(
            position,
            rule,
            &format!("{field} 不能包含空白字符"),
        ));
    }
    Ok(trimmed)
}

fn is_loopback_tunnel_host(host: &str) -> bool {
    host == "127.0.0.1" || host == "::1" || host.eq_ignore_ascii_case("localhost")
}

fn tunnel_rule_error(position: usize, rule: &TunnelRule, message: &str) -> String {
    format!("第 {position} 条隧道规则（id {}）的{message}", rule.id)
}

#[cfg(test)]
mod tunnel_tests {
    use super::*;

    /// 旧格式书签 JSON：不带 `tunnels` 字段（M2b 之前的 bookmarks.json）。
    const LEGACY_BOOKMARK_JSON: &str = r#"{
        "id": "11111111-2222-3333-4444-555555555555",
        "name": "legacy-host",
        "group_id": null,
        "host": "10.0.0.1",
        "port": 22,
        "username": "root",
        "credential_id": null,
        "color": null
    }"#;

    fn rule(
        kind: TunnelKind,
        bind_host: &str,
        bind_port: u16,
        target_host: &str,
        target_port: u16,
    ) -> TunnelRule {
        TunnelRule {
            id: Uuid::new_v4(),
            kind,
            bind_host: String::from(bind_host),
            bind_port,
            target_host: String::from(target_host),
            target_port,
            enabled: true,
        }
    }

    fn local_rule() -> TunnelRule {
        rule(TunnelKind::Local, "127.0.0.1", 8080, "10.0.0.8", 80)
    }

    fn remote_rule() -> TunnelRule {
        rule(TunnelKind::Remote, "0.0.0.0", 9000, "10.0.0.8", 80)
    }

    fn dynamic_rule() -> TunnelRule {
        rule(TunnelKind::Dynamic, "127.0.0.1", 1080, "", 0)
    }

    fn assert_ok(rules: &[TunnelRule]) {
        if let Err(err) = validate_tunnel_rules(rules) {
            panic!("rules must validate, got error: {err}");
        }
    }

    fn assert_err(rules: &[TunnelRule]) -> String {
        validate_tunnel_rules(rules).expect_err("rules must be rejected")
    }

    #[test]
    fn tunnel_kind_serializes_lowercase() {
        for (kind, wire) in [
            (TunnelKind::Local, "\"local\""),
            (TunnelKind::Remote, "\"remote\""),
            (TunnelKind::Dynamic, "\"dynamic\""),
        ] {
            let json = serde_json::to_string(&kind).expect("serialize kind");
            assert_eq!(json, wire);
            let back: TunnelKind = serde_json::from_str(wire).expect("deserialize kind");
            assert_eq!(back, kind);
        }
        assert!(
            serde_json::from_str::<TunnelKind>("\"Local\"").is_err(),
            "kind wire format is lowercase only"
        );
    }

    #[test]
    fn tunnel_rule_serde_roundtrip() {
        let original = rule(TunnelKind::Dynamic, "::1", 1080, "", 0);
        let json = serde_json::to_string(&original).expect("serialize rule");
        for field in [
            "id",
            "kind",
            "bind_host",
            "bind_port",
            "target_host",
            "target_port",
            "enabled",
        ] {
            assert!(json.contains(field), "field {field} missing in {json}");
        }
        assert!(
            json.contains("\"kind\":\"dynamic\""),
            "lowercase kind in {json}"
        );
        let back: TunnelRule = serde_json::from_str(&json).expect("deserialize rule");
        assert_eq!(back, original);
    }

    #[test]
    fn bookmark_serde_roundtrip_preserves_tunnels() {
        let bookmark = Bookmark {
            id: Uuid::new_v4(),
            name: String::from("host"),
            group_id: None,
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("root"),
            credential_id: None,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: vec![local_rule(), dynamic_rule()],
        };
        let json = serde_json::to_string(&bookmark).expect("serialize bookmark");
        let back: Bookmark = serde_json::from_str(&json).expect("deserialize bookmark");
        assert_eq!(back, bookmark);
        assert_eq!(back.tunnels.len(), 2);
    }

    #[test]
    fn legacy_bookmark_without_tunnels_loads_empty() {
        let bookmark: Bookmark =
            serde_json::from_str(LEGACY_BOOKMARK_JSON).expect("legacy bookmark loads");
        assert!(
            bookmark.tunnels.is_empty(),
            "missing tunnels must default to empty"
        );
        let json = serde_json::to_string(&bookmark).expect("serialize bookmark");
        assert!(
            json.contains("\"tunnels\":[]"),
            "empty tunnels serialized explicitly in {json}"
        );
    }

    #[test]
    fn empty_rule_list_is_valid() {
        assert_ok(&[]);
    }

    #[test]
    fn valid_rules_for_each_kind_are_accepted() {
        for host in ["127.0.0.1", "::1", "localhost"] {
            assert_ok(&[rule(TunnelKind::Local, host, 1, "10.0.0.8", 65535)]);
            assert_ok(&[rule(TunnelKind::Dynamic, host, 65535, "", 0)]);
        }
        // remote 允许任意绑定地址（含 0.0.0.0）与端口 0。
        assert_ok(&[rule(TunnelKind::Remote, "0.0.0.0", 0, "10.0.0.8", 65535)]);
        assert_ok(&[rule(
            TunnelKind::Remote,
            "127.0.0.1",
            65535,
            "example.internal",
            1,
        )]);
        assert_ok(&[local_rule(), remote_rule(), dynamic_rule()]);
    }

    #[test]
    fn local_rule_rejects_non_loopback_bind_host() {
        for host in ["0.0.0.0", "192.168.1.2", "::", "example.com"] {
            let rejected = rule(TunnelKind::Local, host, 8080, "10.0.0.8", 80);
            let id = rejected.id;
            let err = assert_err(&[rejected]);
            assert!(err.contains("bind_host"), "error names field: {err}");
            assert!(err.contains("第 1 条"), "error names rule index: {err}");
            assert!(err.contains(&id.to_string()), "error names rule id: {err}");
        }
    }

    #[test]
    fn local_rule_rejects_zero_ports_and_blank_hosts() {
        let mut bind_port = local_rule();
        bind_port.bind_port = 0;
        let err = assert_err(&[bind_port]);
        assert!(err.contains("bind_port"), "error names field: {err}");

        let mut target_port = local_rule();
        target_port.target_port = 0;
        let err = assert_err(&[target_port]);
        assert!(err.contains("target_port"), "error names field: {err}");

        let mut target_host = local_rule();
        target_host.target_host = String::from("   ");
        let err = assert_err(&[target_host]);
        assert!(err.contains("target_host"), "error names field: {err}");
        assert!(err.contains("不能为空"), "error states empty host: {err}");

        let mut bind_host = local_rule();
        bind_host.bind_host = String::from(" \t ");
        let err = assert_err(&[bind_host]);
        assert!(err.contains("bind_host"), "error names field: {err}");
        assert!(err.contains("不能为空"), "error states empty host: {err}");
    }

    #[test]
    fn dynamic_rule_requires_loopback_and_empty_target() {
        let non_loopback = rule(TunnelKind::Dynamic, "0.0.0.0", 1080, "", 0);
        let err = assert_err(&[non_loopback]);
        assert!(err.contains("bind_host"), "error names field: {err}");

        let mut zero_port = dynamic_rule();
        zero_port.bind_port = 0;
        let err = assert_err(&[zero_port]);
        assert!(err.contains("bind_port"), "error names field: {err}");

        let mut target_host = dynamic_rule();
        target_host.target_host = String::from("10.0.0.8");
        let err = assert_err(&[target_host]);
        assert!(err.contains("target_host"), "error names field: {err}");
        assert!(err.contains("必须为空"), "error states empty target: {err}");

        let mut target_port = dynamic_rule();
        target_port.target_port = 1;
        let err = assert_err(&[target_port]);
        assert!(err.contains("target_port"), "error names field: {err}");
        assert!(err.contains("0"), "error states zero port: {err}");

        let mut blank_target = dynamic_rule();
        blank_target.target_host = String::from("  ");
        let err = assert_err(&[blank_target]);
        assert!(err.contains("target_host"), "error names field: {err}");
        assert!(err.contains("必须为空"), "error states empty target: {err}");
    }

    #[test]
    fn loopback_host_case_insensitive_and_rejects_variants() {
        for allowed in ["127.0.0.1", "::1", "localhost", "LOCALHOST", "LocalHost", " LOCALHOST "] {
            assert_ok(&[rule(TunnelKind::Local, allowed, 8080, "10.0.0.8", 80)]);
            assert_ok(&[rule(TunnelKind::Dynamic, allowed, 1080, "", 0)]);
        }

        for rejected in [
            "localhost.",
            "127.0.0.2",
            "::ffff:127.0.0.1",
            "[::1]",
            "0.0.0.0",
            "::",
        ] {
            let err = assert_err(&[rule(TunnelKind::Local, rejected, 8080, "10.0.0.8", 80)]);
            assert!(
                err.contains("bind_host"),
                "expected bind_host error for {rejected}: {err}"
            );
            let err = assert_err(&[rule(TunnelKind::Dynamic, rejected, 1080, "", 0)]);
            assert!(
                err.contains("bind_host"),
                "expected bind_host error for {rejected}: {err}"
            );
        }
    }

    #[test]
    fn host_rejects_utf16_overflow_internal_whitespace_and_forbidden_chars() {
        // 127 emoji = 127 chars, 254 UTF-16 code units -> allowed.
        let mut ok_utf16 = remote_rule();
        ok_utf16.bind_host = "😀".repeat(127);
        ok_utf16.target_host = "😀".repeat(127);
        assert_eq!(ok_utf16.bind_host.encode_utf16().count(), 254);
        assert_ok(&[ok_utf16]);

        // 128 emoji = 128 chars, 256 UTF-16 code units -> rejected.
        let mut bad_bind_utf16 = remote_rule();
        bad_bind_utf16.bind_host = "😀".repeat(128);
        assert_eq!(bad_bind_utf16.bind_host.encode_utf16().count(), 256);
        let err = assert_err(&[bad_bind_utf16]);
        assert!(err.contains("bind_host"), "error names field: {err}");
        assert!(err.contains("255"), "error states limit: {err}");

        let mut bad_target_utf16 = remote_rule();
        bad_target_utf16.target_host = "😀".repeat(128);
        let err = assert_err(&[bad_target_utf16]);
        assert!(err.contains("target_host"), "error names field: {err}");
        assert!(err.contains("255"), "error states limit: {err}");

        // Internal whitespace after trim -> rejected.
        for bad in ["127.0.0.1 extra", "example\thost", "foo\u{00A0}bar", "a b"] {
            let mut r = remote_rule();
            r.bind_host = String::from(bad);
            assert_err(&[r]);
            let mut r = remote_rule();
            r.target_host = String::from(bad);
            assert_err(&[r]);
        }

        // Forbidden characters (C0/C1, Bidi, zero-width, invisible, tag chars).
        for ch in [
            '\u{0000}', '\u{0007}', '\u{000A}', '\u{000D}', '\u{001F}', '\u{007F}', '\u{0085}',
            '\u{009F}', '\u{061C}', '\u{200E}', '\u{200F}', '\u{202A}', '\u{202E}', '\u{2066}',
            '\u{2069}', '\u{00AD}', '\u{034F}', '\u{200B}', '\u{200C}', '\u{200D}', '\u{2060}',
            '\u{3164}', '\u{FEFF}', '\u{E0000}', '\u{E0041}', '\u{E007F}',
        ] {
            let mut r = remote_rule();
            r.target_host = format!("srv{ch}01.example");
            assert_err(&[r]);

            let mut r = remote_rule();
            r.bind_host = format!("{ch}127.0.0.1");
            assert_err(&[r]);
        }

        // Leading/trailing forbidden control char stripped by trim must still be rejected.
        let mut trailing_crlf = local_rule();
        trailing_crlf.bind_host = String::from("127.0.0.1\r\n");
        assert_err(&[trailing_crlf]);

        let mut leading_tab = local_rule();
        leading_tab.target_host = String::from("\t10.0.0.8");
        assert_err(&[leading_tab]);
    }

    #[test]
    fn remote_rule_host_and_port_constraints() {
        // 合法：非回环绑定地址与端口 0（服务器分配）均允许。
        assert_ok(&[rule(TunnelKind::Remote, "0.0.0.0", 0, "10.0.0.8", 1)]);

        let empty_bind = rule(TunnelKind::Remote, "", 9000, "10.0.0.8", 80);
        let err = assert_err(&[empty_bind]);
        assert!(err.contains("bind_host"), "error names field: {err}");
        assert!(err.contains("不能为空"), "error states empty host: {err}");

        let empty_target = rule(TunnelKind::Remote, "127.0.0.1", 9000, "  ", 80);
        let err = assert_err(&[empty_target]);
        assert!(err.contains("target_host"), "error names field: {err}");
        assert!(err.contains("不能为空"), "error states empty host: {err}");

        let zero_target_port = rule(TunnelKind::Remote, "127.0.0.1", 9000, "10.0.0.8", 0);
        let err = assert_err(&[zero_target_port]);
        assert!(err.contains("target_port"), "error names field: {err}");
    }

    #[test]
    fn duplicate_rule_ids_are_rejected() {
        let first = remote_rule();
        let mut second = remote_rule();
        second.id = first.id;
        let err = assert_err(&[first.clone(), second]);
        assert!(err.contains("重复"), "error states duplicate id: {err}");
        assert!(
            err.contains(&first.id.to_string()),
            "error names rule id: {err}"
        );
        assert!(err.contains("第 2 条"), "error names rule index: {err}");
    }

    #[test]
    fn rule_count_limit_is_32() {
        let rules: Vec<TunnelRule> = (0..32).map(|_| remote_rule()).collect();
        assert_ok(&rules);

        let mut too_many = rules;
        too_many.push(remote_rule());
        let err = assert_err(&too_many);
        assert!(err.contains("32"), "error states limit: {err}");
        assert!(err.contains("33"), "error states actual count: {err}");
    }

    #[test]
    fn host_length_boundary_is_255_after_trim() {
        let mut bind_255 = remote_rule();
        bind_255.bind_host = "b".repeat(255);
        assert_ok(&[bind_255]);

        let mut bind_256 = remote_rule();
        bind_256.bind_host = "b".repeat(256);
        let err = assert_err(&[bind_256]);
        assert!(err.contains("bind_host"), "error names field: {err}");
        assert!(err.contains("255"), "error states limit: {err}");

        let mut target_255 = remote_rule();
        target_255.target_host = "t".repeat(255);
        assert_ok(&[target_255]);

        let mut target_256 = remote_rule();
        target_256.target_host = "t".repeat(256);
        let err = assert_err(&[target_256]);
        assert!(err.contains("target_host"), "error names field: {err}");
        assert!(err.contains("255"), "error states limit: {err}");

        // 长度边界按 trim 后计算：两侧空白不计入上限。
        let mut padded = remote_rule();
        padded.target_host = format!("  {}  ", "t".repeat(255));
        assert_ok(&[padded]);
    }
}
