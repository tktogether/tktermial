//! host-owned 凭证目标快照与绑定状态（SEC-1）。
//!
//! - [`CredentialTarget`]：精确记录 host/port/username（不做 trim、不做大小写或 DNS 归一）。
//! - [`HostBindingState`]：`confirmed`（已确认目标）与 `legacy_unconfirmed`（v1 遗留待确认）。
//! - [`HostBinding`]：凭证归属、可选目标快照、状态与确认时间戳；兼容 v1 裸 UUID 字符串
//!   反序列化（一律降级为 `legacy_unconfirmed` + `target: None`）。

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;
use uuid::Uuid;

use crate::model::Bookmark;

/// 目标字段（`host`/`username`）最大长度（同时约束 Unicode 标量值与 UTF-16 码元）。
pub const MAX_TARGET_FIELD_LEN: usize = 255;

/// host-owned 凭证允许使用的精确目标快照。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CredentialTarget {
    pub host: String,
    pub port: u16,
    pub username: String,
}

impl CredentialTarget {
    /// 校验目标字段；错误信息不回显原始目标值。
    pub fn validate(&self) -> Result<(), String> {
        if self.port == 0 {
            return Err(String::from("target port must be in 1..=65535"));
        }
        validate_target_field("host", &self.host)?;
        validate_target_field("username", &self.username)?;
        Ok(())
    }

    /// 从书签构造并校验目标快照（保留原串，不自动 trim）。
    pub fn from_bookmark(bookmark: &Bookmark) -> Result<Self, String> {
        let target = Self {
            host: bookmark.host.clone(),
            port: bookmark.port,
            username: bookmark.username.clone(),
        };
        target.validate()?;
        Ok(target)
    }

    /// 与原始请求参数精确比较（不做 trim、不做大小写/DNS 归一）。
    pub fn matches_parts(&self, host: &str, port: u16, username: &str) -> bool {
        self.host == host && self.port == port && self.username == username
    }
}

/// 判定字符是否为目标字段/原生确认显示中禁用的危险字符。
pub fn is_forbidden_target_char(c: char) -> bool {
    matches!(
        c,
        // C0 / C1 控制字符
        '\u{0000}'..='\u{001F}'
            | '\u{007F}'..='\u{009F}'
            // Unicode 双向控制字符（Bidi）
            | '\u{061C}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
            // 零宽 / 不可见格式与填充字符
            | '\u{00AD}'
            | '\u{034F}'
            | '\u{200B}'..='\u{200D}'
            | '\u{2060}'
            | '\u{2061}'..='\u{2064}'
            | '\u{3164}'
            | '\u{FEFF}'
            | '\u{E0000}'..='\u{E007F}'
    )
}

fn validate_target_field(field: &str, value: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("target {field} must not be empty"));
    }
    if value.chars().count() > MAX_TARGET_FIELD_LEN {
        return Err(format!(
            "target {field} exceeds {MAX_TARGET_FIELD_LEN} characters"
        ));
    }
    if value.encode_utf16().count() > MAX_TARGET_FIELD_LEN {
        return Err(format!(
            "target {field} exceeds {MAX_TARGET_FIELD_LEN} UTF-16 code units"
        ));
    }
    if value.chars().any(is_forbidden_target_char) {
        return Err(format!("target {field} contains forbidden control character"));
    }
    Ok(())
}

/// host-owned 绑定状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum HostBindingState {
    Confirmed,
    #[default]
    LegacyUnconfirmed,
}

/// host-owned 凭证绑定记录。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct HostBinding {
    pub owner_bookmark_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<CredentialTarget>,
    pub state: HostBindingState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_at_unix_ms: Option<u64>,
}

impl HostBinding {
    /// 构造已确认绑定（校验目标合法）。
    pub fn confirmed(
        owner_bookmark_id: Uuid,
        target: CredentialTarget,
        confirmed_at_unix_ms: Option<u64>,
    ) -> Result<Self, String> {
        target.validate()?;
        Ok(Self {
            owner_bookmark_id,
            target: Some(target),
            state: HostBindingState::Confirmed,
            confirmed_at_unix_ms,
        })
    }

    /// 构造 v1 遗留未确认绑定（无目标快照，使用与修改均 fail closed）。
    pub fn legacy(owner_bookmark_id: Uuid) -> Self {
        Self {
            owner_bookmark_id,
            target: None,
            state: HostBindingState::LegacyUnconfirmed,
            confirmed_at_unix_ms: None,
        }
    }

    /// 校验状态与目标不变量及目标字段合法性。
    pub fn validate(&self) -> Result<(), String> {
        match (self.state, &self.target) {
            (HostBindingState::Confirmed, Some(target)) => target.validate(),
            (HostBindingState::Confirmed, None) => {
                Err(String::from("confirmed host binding requires target"))
            }
            (HostBindingState::LegacyUnconfirmed, None) => Ok(()),
            (HostBindingState::LegacyUnconfirmed, Some(_)) => {
                Err(String::from("legacy_unconfirmed host binding must not carry target"))
            }
        }
    }
}

impl<'de> Deserialize<'de> for HostBinding {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        enum Field {
            OwnerBookmarkId,
            Target,
            State,
            ConfirmedAtUnixMs,
        }

        impl<'de> Deserialize<'de> for Field {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                struct FieldVisitor;

                impl Visitor<'_> for FieldVisitor {
                    type Value = Field;

                    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                        formatter.write_str("a valid HostBinding field")
                    }

                    fn visit_str<E: de::Error>(self, value: &str) -> Result<Field, E> {
                        match value {
                            "owner_bookmark_id" => Ok(Field::OwnerBookmarkId),
                            "target" => Ok(Field::Target),
                            "state" => Ok(Field::State),
                            "confirmed_at_unix_ms" => Ok(Field::ConfirmedAtUnixMs),
                            other => Err(de::Error::unknown_field(other, FIELDS)),
                        }
                    }
                }

                deserializer.deserialize_identifier(FieldVisitor)
            }
        }

        const FIELDS: &[&str] = &[
            "owner_bookmark_id",
            "target",
            "state",
            "confirmed_at_unix_ms",
        ];

        struct HostBindingVisitor;

        impl<'de> Visitor<'de> for HostBindingVisitor {
            type Value = HostBinding;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a v1 bookmark UUID string or a v2 host binding object")
            }

            fn visit_str<E: de::Error>(self, value: &str) -> Result<Self::Value, E> {
                let owner = Uuid::parse_str(value)
                    .map_err(|_| de::Error::custom("invalid owner bookmark uuid"))?;
                Ok(HostBinding::legacy(owner))
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut owner_bookmark_id: Option<Uuid> = None;
                let mut target: Option<CredentialTarget> = None;
                let mut state: Option<HostBindingState> = None;
                let mut confirmed_at_unix_ms: Option<Option<u64>> = None;

                while let Some(key) = map.next_key::<Field>()? {
                    match key {
                        Field::OwnerBookmarkId => {
                            if owner_bookmark_id.is_some() {
                                return Err(de::Error::duplicate_field("owner_bookmark_id"));
                            }
                            owner_bookmark_id = Some(map.next_value()?);
                        }
                        Field::Target => {
                            if target.is_some() {
                                return Err(de::Error::duplicate_field("target"));
                            }
                            // 拒绝显式 `"target": null`（防止 LegacyUnconfirmed 携带 target 键被吞掉）。
                            target = Some(map.next_value()?);
                        }
                        Field::State => {
                            if state.is_some() {
                                return Err(de::Error::duplicate_field("state"));
                            }
                            state = Some(map.next_value()?);
                        }
                        Field::ConfirmedAtUnixMs => {
                            if confirmed_at_unix_ms.is_some() {
                                return Err(de::Error::duplicate_field("confirmed_at_unix_ms"));
                            }
                            confirmed_at_unix_ms = Some(map.next_value()?);
                        }
                    }
                }

                let owner_bookmark_id = owner_bookmark_id
                    .ok_or_else(|| de::Error::missing_field("owner_bookmark_id"))?;
                let state = state.unwrap_or(HostBindingState::LegacyUnconfirmed);
                let confirmed_at_unix_ms = confirmed_at_unix_ms.flatten();

                match (state, &target) {
                    (HostBindingState::Confirmed, None) => {
                        return Err(de::Error::custom("confirmed binding missing target"));
                    }
                    (HostBindingState::LegacyUnconfirmed, Some(_)) => {
                        return Err(de::Error::custom(
                            "legacy_unconfirmed binding must not have target",
                        ));
                    }
                    _ => {}
                }

                Ok(HostBinding {
                    owner_bookmark_id,
                    target,
                    state,
                    confirmed_at_unix_ms,
                })
            }
        }

        deserializer.deserialize_any(HostBindingVisitor)
    }
}

/// 纯判定：给定绑定是否允许指定书签使用该 host-owned 凭证。
pub fn binding_allows_bookmark(
    credential_id: Uuid,
    binding: &HostBinding,
    bookmark: &Bookmark,
) -> bool {
    binding.owner_bookmark_id == bookmark.id
        && bookmark.credential_id == Some(credential_id)
        && binding_matches_request(binding, &bookmark.host, bookmark.port, &bookmark.username)
}

/// 纯判定：给定绑定是否已确认且与请求目标精确匹配。
pub fn binding_matches_request(
    binding: &HostBinding,
    host: &str,
    port: u16,
    username: &str,
) -> bool {
    binding.state == HostBindingState::Confirmed
        && binding
            .target
            .as_ref()
            .is_some_and(|t| t.validate().is_ok() && t.matches_parts(host, port, username))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_target() -> CredentialTarget {
        CredentialTarget {
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("ops"),
        }
    }

    fn sample_bookmark(credential_id: Option<Uuid>) -> Bookmark {
        Bookmark {
            id: Uuid::new_v4(),
            name: String::from("prod"),
            group_id: None,
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("ops"),
            credential_id,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        }
    }

    /// C17: 端口 0、空/空白、>255 字符或 >255 UTF-16、C0/C1 控制、Bidi 控制、
    /// 零宽/不可见填充字符均拒绝；大小写与空白精确比较、不自动 trim。
    #[test]
    fn c17_credential_target_boundaries_and_exact_match() {
        assert!(sample_target().validate().is_ok());

        // 端口 0 拒绝；1 与 65535 允许。
        let mut t = sample_target();
        t.port = 0;
        let err = t.validate().expect_err("port 0 rejected");
        assert!(!err.contains("10.0.0.8"), "error must not echo host: {err}");
        t.port = 1;
        assert!(t.validate().is_ok());
        t.port = 65535;
        assert!(t.validate().is_ok());

        // 空/空白拒绝。
        for bad in ["", "   ", "\t"] {
            let mut t = sample_target();
            t.host = String::from(bad);
            assert!(t.validate().is_err(), "blank host must fail: {bad:?}");
            let mut t = sample_target();
            t.username = String::from(bad);
            assert!(t.validate().is_err(), "blank username must fail: {bad:?}");
        }

        // 字符数 255 允许、256 拒绝。
        let mut t = sample_target();
        t.host = "a".repeat(255);
        assert!(t.validate().is_ok());
        t.host = "a".repeat(256);
        assert!(t.validate().is_err());
        let mut t = sample_target();
        t.username = "u".repeat(255);
        assert!(t.validate().is_ok());
        t.username = "u".repeat(256);
        assert!(t.validate().is_err());

        // UTF-16 边界：127 个 emoji = 127 chars / 254 UTF-16（允许）；
        // 128 个 emoji = 128 chars / 256 UTF-16（拒绝）。
        let mut t = sample_target();
        t.host = "😀".repeat(127);
        assert_eq!(t.host.encode_utf16().count(), 254);
        assert!(t.validate().is_ok());
        t.host = "😀".repeat(128);
        assert_eq!(t.host.encode_utf16().count(), 256);
        assert!(t.validate().is_err());

        // 禁用字符：C0/C1 控制、Bidi、零宽、填充/标签字符。
        let forbidden_chars = [
            '\u{0000}', '\u{0007}', '\u{000A}', '\u{000D}', '\u{001F}', '\u{007F}', '\u{0085}',
            '\u{009F}', // Bidi
            '\u{061C}', '\u{200E}', '\u{200F}', '\u{202A}', '\u{202E}', '\u{2066}', '\u{2069}',
            // 零宽/不可见/填充
            '\u{00AD}', '\u{034F}', '\u{200B}', '\u{200C}', '\u{200D}', '\u{2060}', '\u{2061}',
            '\u{2062}', '\u{2063}', '\u{2064}', '\u{3164}', '\u{FEFF}', '\u{E0000}', '\u{E0041}',
            '\u{E007F}',
        ];
        for ch in forbidden_chars {
            let mut t = sample_target();
            t.host = format!("srv{ch}01.example");
            let err = t
                .validate()
                .expect_err(&format!("host char U+{:04X} must fail", ch as u32));
            assert!(
                !err.contains("srv"),
                "error must not echo host contents: {err}"
            );

            let mut t = sample_target();
            t.username = format!("op{ch}s");
            assert!(
                t.validate().is_err(),
                "username char U+{:04X} must fail",
                ch as u32
            );
        }

        // 保留原串不自动 trim，大小写与空白精确比较。
        let mut bm = sample_bookmark(None);
        bm.host = String::from(" Server.Example ");
        bm.username = String::from("Ops ");
        let target = CredentialTarget::from_bookmark(&bm).expect("padded target allowed");
        assert_eq!(target.host, " Server.Example ");
        assert_eq!(target.username, "Ops ");
        assert!(target.matches_parts(" Server.Example ", 22, "Ops "));
        assert!(!target.matches_parts("Server.Example", 22, "Ops "));
        assert!(!target.matches_parts(" server.example ", 22, "Ops "));
        assert!(!target.matches_parts(" Server.Example ", 22, "ops "));
    }

    #[test]
    fn host_binding_deserialize_variants_and_invariants() {
        let owner = Uuid::new_v4();

        // v1 裸 UUID 字符串 → LegacyUnconfirmed + target=None。
        let v1: HostBinding =
            serde_json::from_value(serde_json::json!(owner)).expect("v1 uuid parses");
        assert_eq!(v1.owner_bookmark_id, owner);
        assert_eq!(v1.state, HostBindingState::LegacyUnconfirmed);
        assert_eq!(v1.target, None);
        assert_eq!(v1.confirmed_at_unix_ms, None);

        // v2 对象缺 state → 按 LegacyUnconfirmed（fail closed）。
        let omitted_state: HostBinding =
            serde_json::from_value(serde_json::json!({ "owner_bookmark_id": owner }))
                .expect("object without state defaults to legacy_unconfirmed");
        assert_eq!(omitted_state.state, HostBindingState::LegacyUnconfirmed);
        assert_eq!(omitted_state.target, None);

        // v2 对象缺 state 但带 target → 拒绝。
        assert!(
            serde_json::from_value::<HostBinding>(serde_json::json!({
                "owner_bookmark_id": owner,
                "target": sample_target()
            }))
            .is_err()
        );

        // Confirmed 无 target → 拒绝。
        assert!(
            serde_json::from_value::<HostBinding>(serde_json::json!({
                "owner_bookmark_id": owner,
                "state": "confirmed"
            }))
            .is_err()
        );

        // LegacyUnconfirmed 带 target → 拒绝。
        assert!(
            serde_json::from_value::<HostBinding>(serde_json::json!({
                "owner_bookmark_id": owner,
                "state": "legacy_unconfirmed",
                "target": sample_target()
            }))
            .is_err()
        );

        // 显式 "target": null（无论 state）→ 拒绝。
        for case in [
            serde_json::json!({
                "owner_bookmark_id": owner,
                "state": "legacy_unconfirmed",
                "target": null
            }),
            serde_json::json!({
                "owner_bookmark_id": owner,
                "state": "confirmed",
                "target": null
            }),
            serde_json::json!({
                "owner_bookmark_id": owner,
                "target": null
            }),
        ] {
            assert!(
                serde_json::from_value::<HostBinding>(case).is_err(),
                "explicit target: null must be rejected"
            );
        }

        // 未知字段 → 拒绝。
        assert!(
            serde_json::from_value::<HostBinding>(serde_json::json!({
                "owner_bookmark_id": owner,
                "state": "legacy_unconfirmed",
                "extra": 1
            }))
            .is_err()
        );

        // Confirmed 带 target → 往返一致。
        let confirmed: HostBinding = serde_json::from_value(serde_json::json!({
            "owner_bookmark_id": owner,
            "target": sample_target(),
            "state": "confirmed",
            "confirmed_at_unix_ms": 1_790_000_000_000u64
        }))
        .expect("confirmed parses");
        assert_eq!(confirmed.state, HostBindingState::Confirmed);
        assert_eq!(confirmed.target, Some(sample_target()));
        assert_eq!(confirmed.confirmed_at_unix_ms, Some(1_790_000_000_000));
        assert!(confirmed.validate().is_ok());

        // 序列化省略 None 字段。
        let legacy_json = serde_json::to_value(HostBinding::legacy(owner)).expect("serialize");
        assert!(legacy_json.get("target").is_none());
        assert!(legacy_json.get("confirmed_at_unix_ms").is_none());
        assert_eq!(legacy_json["state"], "legacy_unconfirmed");
    }

    #[test]
    fn binding_predicates_check_owner_ref_state_and_exact_target() {
        let cred_id = Uuid::new_v4();
        let bookmark = sample_bookmark(Some(cred_id));
        let confirmed =
            HostBinding::confirmed(bookmark.id, sample_target(), Some(42)).expect("confirmed");
        let legacy = HostBinding::legacy(bookmark.id);

        assert!(binding_allows_bookmark(cred_id, &confirmed, &bookmark));
        assert!(binding_matches_request(&confirmed, "10.0.0.8", 22, "ops"));

        // 遗留未确认 → 拒绝。
        assert!(!binding_allows_bookmark(cred_id, &legacy, &bookmark));
        assert!(!binding_matches_request(&legacy, "10.0.0.8", 22, "ops"));

        // 书签未引用该凭证（F1-R3）→ 拒绝。
        let mut unref = bookmark.clone();
        unref.credential_id = None;
        assert!(!binding_allows_bookmark(cred_id, &confirmed, &unref));

        // owner 不同 → 拒绝。
        let mut other = bookmark.clone();
        other.id = Uuid::new_v4();
        assert!(!binding_allows_bookmark(cred_id, &confirmed, &other));

        // 目标不同 → 拒绝。
        let mut moved = bookmark.clone();
        moved.host = String::from("10.0.0.9");
        assert!(!binding_allows_bookmark(cred_id, &confirmed, &moved));
        assert!(!binding_matches_request(&confirmed, "10.0.0.9", 22, "ops"));
    }
}
