//! 主机与分组导入导出（不含秘密）DTO、严格校验器与预览令牌计算（M2c B2-B2）。
//!
//! 安全契约：
//! - 导出 DTO（[`ExportDocumentV1`]）严禁包含 `credential_id`、`last_connected_at`、
//!   任何凭证秘密、`host-owned` 凭证名称、令牌、同步密钥或恢复码。
//! - 所有导入 DTO 均标记 `#[serde(deny_unknown_fields)]`，并在解析前通过静态字段白名单
//!   拒绝未知字段（不回显原始字段名或值）。
//! - 解析错误（[`ImportValidationError`]）的所有文本字段均为 `&'static str`，类型层面
//!   杜绝透传 `serde_json::Error` / 输入原文 / 路径 / JSON 片段；解析失败统一附固定短语
//!   [`PAYLOAD_PARSE_FAILED`]。
//! - [`compute_preview_token`] 复用 `sha2 = "0.11"` 计算确定性 SHA-256（输入乱序结果一致）。

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::credential_target::{
    is_forbidden_target_char, HostBinding, HostBindingState, MAX_TARGET_FIELD_LEN,
};
use crate::model::{validate_tunnel_rules, Bookmark, Group, TunnelKind, TunnelRule};

/// 当前导出/导入 JSON schema 版本。
pub const IMPORT_EXPORT_SCHEMA_VERSION: u32 = 1;
/// 导入文件最大字节数（10 MiB）。
pub const MAX_IMPORT_FILE_BYTES: usize = 10 * 1024 * 1024;
/// `exported_at` 最大长度（Unicode 标量值与 UTF-16 码元）。
pub const MAX_EXPORTED_AT_LEN: usize = 64;
/// 单次导入最大分组数。
pub const MAX_IMPORT_GROUPS: usize = 500;
/// 单次导入最大主机数。
pub const MAX_IMPORT_BOOKMARKS: usize = 2000;
/// 单次导入最大总隧道数。
pub const MAX_IMPORT_TUNNELS: usize = 10_000;
/// 单条主机最大隧道数（与 `model.rs` `MAX_TUNNEL_RULES` 对齐）。
pub const MAX_TUNNELS_PER_BOOKMARK: usize = 32;
/// 合并后最大分组总数。
pub const MAX_MERGED_GROUPS: usize = 1000;
/// 合并后最大主机总数。
pub const MAX_MERGED_BOOKMARKS: usize = 5000;
/// 分组最大嵌套深度。
pub const MAX_GROUP_DEPTH: usize = 16;
/// 分组与主机名称最大长度（Unicode 标量值与 UTF-16 码元）。
pub const MAX_NAME_LEN: usize = 100;
/// `credential_name` 最大长度（Unicode 标量值与 UTF-16 码元）。
pub const MAX_CREDENTIAL_NAME_LEN: usize = 100;
/// `color` 最大长度（Unicode 标量值与 UTF-16 码元）。
pub const MAX_COLOR_LEN: usize = 32;

/// 导入载荷解析失败的固定短语（不透传 serde 错误原文或任何输入内容）。
pub const PAYLOAD_PARSE_FAILED: &str = "import payload parse failed";

const ALLOWED_ROOT_FIELDS: &[&str] = &[
    "schema_version",
    "exported_at",
    "groups",
    "bookmarks",
    "tunnels",
];
const ALLOWED_GROUP_FIELDS: &[&str] = &["id", "name", "parent_id"];
const ALLOWED_BOOKMARK_FIELDS: &[&str] = &[
    "id",
    "name",
    "group_id",
    "host",
    "port",
    "username",
    "credential_name",
    "color",
    "favorite",
];
const ALLOWED_TUNNEL_FIELDS: &[&str] = &[
    "id",
    "bookmark_id",
    "kind",
    "bind_host",
    "bind_port",
    "target_host",
    "target_port",
    "enabled",
];

/// v1 导出/导入顶层文档 DTO（零秘密契约）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportDocumentV1 {
    pub schema_version: u32,
    pub exported_at: String,
    pub groups: Vec<ExportGroup>,
    pub bookmarks: Vec<ExportBookmark>,
    pub tunnels: Vec<ExportTunnel>,
}

/// v1 分组导出/导入 DTO。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportGroup {
    pub id: Uuid,
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<Uuid>,
}

/// v1 主机导出/导入 DTO（不含 `credential_id` / `last_connected_at` / 任何秘密）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportBookmark {
    pub id: Uuid,
    pub name: String,
    #[serde(default)]
    pub group_id: Option<Uuid>,
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub credential_name: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub favorite: bool,
}

/// v1 端口转发隧道导出/导入 DTO（通过 `bookmark_id` 关联到主机）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportTunnel {
    pub id: Uuid,
    pub bookmark_id: Uuid,
    pub kind: TunnelKind,
    pub bind_host: String,
    pub bind_port: u16,
    pub target_host: String,
    pub target_port: u16,
    pub enabled: bool,
}

/// 脱敏结构化校验错误：所有文本字段均为静态字面量，不回显任何输入原文。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportValidationError {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<&'static str>,
}

impl ImportValidationError {
    /// 构造仅含错误码的结构化错误。
    pub const fn new(code: &'static str) -> Self {
        Self {
            code,
            field: None,
            index: None,
            id: None,
            detail: None,
        }
    }

    /// 附加静态字段名（禁止传入外部输入）。
    pub const fn with_field(mut self, field: &'static str) -> Self {
        self.field = Some(field);
        self
    }

    /// 附加元素下标（0 起始）。
    pub const fn with_index(mut self, index: usize) -> Self {
        self.index = Some(index);
        self
    }

    /// 附加元素 UUID。
    pub const fn with_id(mut self, id: Uuid) -> Self {
        self.id = Some(id);
        self
    }

    /// 附加静态详情短语（禁止传入外部输入或 serde 错误文本）。
    pub const fn with_detail(mut self, detail: &'static str) -> Self {
        self.detail = Some(detail);
        self
    }
}

impl fmt::Display for ImportValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.detail {
            Some(detail) => write!(f, "{}: {detail}", self.code),
            None => f.write_str(self.code),
        }
    }
}

impl std::error::Error for ImportValidationError {}

/// 从存储快照与共享凭证名称映射构建零秘密的 [`ExportDocumentV1`]。
///
/// 调用方**必须**仅在 `shared_credential_names` 中传入非 `host-owned` 的共享凭证名称；
/// 本函数不复制 `credential_id`、`last_connected_at` 或任何秘密。
pub fn build_export_document(
    exported_at: String,
    groups: &[Group],
    bookmarks: &[Bookmark],
    shared_credential_names: &HashMap<Uuid, String>,
) -> ExportDocumentV1 {
    let export_groups = groups
        .iter()
        .map(|g| ExportGroup {
            id: g.id,
            name: g.name.clone(),
            parent_id: g.parent_id,
        })
        .collect();

    let mut export_bookmarks = Vec::with_capacity(bookmarks.len());
    let mut export_tunnels = Vec::new();
    for b in bookmarks {
        let credential_name = b
            .credential_id
            .and_then(|cid| shared_credential_names.get(&cid).cloned());
        export_bookmarks.push(ExportBookmark {
            id: b.id,
            name: b.name.clone(),
            group_id: b.group_id,
            host: b.host.clone(),
            port: b.port,
            username: b.username.clone(),
            credential_name,
            color: b.color.clone(),
            favorite: b.favorite,
        });
        for t in &b.tunnels {
            export_tunnels.push(ExportTunnel {
                id: t.id,
                bookmark_id: b.id,
                kind: t.kind,
                bind_host: t.bind_host.clone(),
                bind_port: t.bind_port,
                target_host: t.target_host.clone(),
                target_port: t.target_port,
                enabled: t.enabled,
            });
        }
    }

    ExportDocumentV1 {
        schema_version: IMPORT_EXPORT_SCHEMA_VERSION,
        exported_at,
        groups: export_groups,
        bookmarks: export_bookmarks,
        tunnels: export_tunnels,
    }
}

/// 解析原始字节并执行全量安全与完整性校验。
///
/// 校验顺序：字节上限 → UTF-8 → 单值 JSON（禁尾随垃圾）→ 顶层对象与版本 →
/// 静态白名单检查未知字段 → 严格反序列化（含重复键/类型检查）→ 业务不变量校验。
pub fn parse_and_validate_import(bytes: &[u8]) -> Result<ExportDocumentV1, ImportValidationError> {
    if bytes.len() > MAX_IMPORT_FILE_BYTES {
        return Err(ImportValidationError::new("file_too_large"));
    }
    let text = std::str::from_utf8(bytes)
        .map_err(|_| ImportValidationError::new("invalid_utf8").with_detail(PAYLOAD_PARSE_FAILED))?;

    let mut de = serde_json::Deserializer::from_str(text);
    let value = serde_json::Value::deserialize(&mut de)
        .map_err(|_| ImportValidationError::new("invalid_json").with_detail(PAYLOAD_PARSE_FAILED))?;
    de.end()
        .map_err(|_| ImportValidationError::new("invalid_json").with_detail(PAYLOAD_PARSE_FAILED))?;

    let root = value
        .as_object()
        .ok_or_else(|| ImportValidationError::new("invalid_json").with_detail(PAYLOAD_PARSE_FAILED))?;

    match root.get("schema_version").and_then(serde_json::Value::as_u64) {
        Some(v) if v == u64::from(IMPORT_EXPORT_SCHEMA_VERSION) => {}
        _ => {
            return Err(
                ImportValidationError::new("unsupported_version").with_field("schema_version")
            );
        }
    }

    check_allowed_keys(root, ALLOWED_ROOT_FIELDS, None, None)?;
    check_array_item_keys(root.get("groups"), ALLOWED_GROUP_FIELDS, "groups")?;
    check_array_item_keys(root.get("bookmarks"), ALLOWED_BOOKMARK_FIELDS, "bookmarks")?;
    check_array_item_keys(root.get("tunnels"), ALLOWED_TUNNEL_FIELDS, "tunnels")?;

    let doc: ExportDocumentV1 = serde_json::from_str(text)
        .map_err(|_| ImportValidationError::new("invalid_json").with_detail(PAYLOAD_PARSE_FAILED))?;

    validate_import_document(&doc)?;
    Ok(doc)
}

fn check_allowed_keys(
    map: &serde_json::Map<String, serde_json::Value>,
    allowed: &[&str],
    field: Option<&'static str>,
    index: Option<usize>,
) -> Result<(), ImportValidationError> {
    if map.keys().any(|key| !allowed.contains(&key.as_str())) {
        let mut err = ImportValidationError::new("unknown_field").with_detail(PAYLOAD_PARSE_FAILED);
        if let Some(field) = field {
            err = err.with_field(field);
        }
        if let Some(index) = index {
            err = err.with_index(index);
        }
        return Err(err);
    }
    Ok(())
}

fn check_array_item_keys(
    value: Option<&serde_json::Value>,
    allowed: &[&str],
    field: &'static str,
) -> Result<(), ImportValidationError> {
    if let Some(serde_json::Value::Array(items)) = value {
        for (index, item) in items.iter().enumerate() {
            if let Some(map) = item.as_object() {
                check_allowed_keys(map, allowed, Some(field), Some(index))?;
            }
        }
    }
    Ok(())
}

/// 校验已反序列化的 [`ExportDocumentV1`] 的全部业务与安全不变量。
pub fn validate_import_document(doc: &ExportDocumentV1) -> Result<(), ImportValidationError> {
    if doc.schema_version != IMPORT_EXPORT_SCHEMA_VERSION {
        return Err(ImportValidationError::new("unsupported_version").with_field("schema_version"));
    }

    // exported_at
    check_no_forbidden_chars(&doc.exported_at, "exported_at", None, None)?;
    if doc.exported_at.is_empty()
        || exceeds_len(&doc.exported_at, MAX_EXPORTED_AT_LEN)
        || !is_valid_rfc3339(&doc.exported_at)
    {
        return Err(ImportValidationError::new("invalid_field").with_field("exported_at"));
    }

    // Count limits
    if doc.groups.len() > MAX_IMPORT_GROUPS {
        return Err(ImportValidationError::new("too_many_groups").with_field("groups"));
    }
    if doc.bookmarks.len() > MAX_IMPORT_BOOKMARKS {
        return Err(ImportValidationError::new("too_many_bookmarks").with_field("bookmarks"));
    }
    if doc.tunnels.len() > MAX_IMPORT_TUNNELS {
        return Err(ImportValidationError::new("too_many_tunnels").with_field("tunnels"));
    }

    // Groups
    let mut group_map: HashMap<Uuid, (usize, &ExportGroup)> =
        HashMap::with_capacity(doc.groups.len());
    let mut sibling_names: HashSet<(Option<Uuid>, &str)> =
        HashSet::with_capacity(doc.groups.len());
    for (index, group) in doc.groups.iter().enumerate() {
        check_no_forbidden_chars(&group.name, "groups.name", Some(index), Some(group.id))?;
        if group.name.trim().is_empty() || exceeds_len(&group.name, MAX_NAME_LEN) {
            return Err(ImportValidationError::new("invalid_field")
                .with_field("groups.name")
                .with_index(index)
                .with_id(group.id));
        }
        if group_map.insert(group.id, (index, group)).is_some() {
            return Err(ImportValidationError::new("duplicate_group_id")
                .with_field("groups.id")
                .with_index(index)
                .with_id(group.id));
        }
        if !sibling_names.insert((group.parent_id, group.name.trim())) {
            return Err(ImportValidationError::new("duplicate_group_name")
                .with_field("groups.name")
                .with_index(index)
                .with_id(group.id));
        }
    }

    for (index, group) in doc.groups.iter().enumerate() {
        if let Some(parent_id) = group.parent_id {
            if parent_id == group.id {
                return Err(ImportValidationError::new("group_cycle")
                    .with_field("groups.parent_id")
                    .with_index(index)
                    .with_id(group.id));
            }
            if !group_map.contains_key(&parent_id) {
                return Err(ImportValidationError::new("dangling_group_parent")
                    .with_field("groups.parent_id")
                    .with_index(index)
                    .with_id(group.id));
            }
        }
    }

    // Cycle & depth check (root has depth 1; max allowed is 16).
    let mut depths: HashMap<Uuid, usize> = HashMap::with_capacity(doc.groups.len());
    let mut path_seen: HashSet<Uuid> = HashSet::new();
    let mut chain: Vec<Uuid> = Vec::new();
    for (index, group) in doc.groups.iter().enumerate() {
        if depths.contains_key(&group.id) {
            continue;
        }
        path_seen.clear();
        chain.clear();
        let mut cursor = group.id;
        let base_depth = loop {
            if let Some(&known) = depths.get(&cursor) {
                break known;
            }
            if !path_seen.insert(cursor) {
                return Err(ImportValidationError::new("group_cycle")
                    .with_field("groups.parent_id")
                    .with_index(index)
                    .with_id(group.id));
            }
            chain.push(cursor);
            let (_, node) = group_map[&cursor];
            match node.parent_id {
                Some(parent_id) => cursor = parent_id,
                None => break 0,
            }
        };
        let mut depth = base_depth;
        for node_id in chain.drain(..).rev() {
            depth += 1;
            if depth > MAX_GROUP_DEPTH {
                let (node_index, _) = group_map[&node_id];
                return Err(ImportValidationError::new("group_depth_exceeded")
                    .with_field("groups.parent_id")
                    .with_index(node_index)
                    .with_id(node_id));
            }
            depths.insert(node_id, depth);
        }
    }

    // Bookmarks
    let mut bookmark_ids: HashSet<Uuid> = HashSet::with_capacity(doc.bookmarks.len());
    let mut seen_hosts: HashSet<(&str, u16, &str)> = HashSet::with_capacity(doc.bookmarks.len());
    for (index, bm) in doc.bookmarks.iter().enumerate() {
        check_no_forbidden_chars(&bm.name, "bookmarks.name", Some(index), Some(bm.id))?;
        if bm.name.trim().is_empty() || exceeds_len(&bm.name, MAX_NAME_LEN) {
            return Err(ImportValidationError::new("invalid_field")
                .with_field("bookmarks.name")
                .with_index(index)
                .with_id(bm.id));
        }

        check_no_forbidden_chars(&bm.host, "bookmarks.host", Some(index), Some(bm.id))?;
        if bm.host.trim().is_empty() || exceeds_len(&bm.host, MAX_TARGET_FIELD_LEN) {
            return Err(ImportValidationError::new("invalid_field")
                .with_field("bookmarks.host")
                .with_index(index)
                .with_id(bm.id));
        }

        if bm.port == 0 {
            return Err(ImportValidationError::new("invalid_port")
                .with_field("bookmarks.port")
                .with_index(index)
                .with_id(bm.id));
        }

        check_no_forbidden_chars(&bm.username, "bookmarks.username", Some(index), Some(bm.id))?;
        if bm.username.trim().is_empty() || exceeds_len(&bm.username, MAX_TARGET_FIELD_LEN) {
            return Err(ImportValidationError::new("invalid_field")
                .with_field("bookmarks.username")
                .with_index(index)
                .with_id(bm.id));
        }

        if let Some(cred_name) = &bm.credential_name {
            check_no_forbidden_chars(
                cred_name,
                "bookmarks.credential_name",
                Some(index),
                Some(bm.id),
            )?;
            if cred_name.trim().is_empty() || exceeds_len(cred_name, MAX_CREDENTIAL_NAME_LEN) {
                return Err(ImportValidationError::new("invalid_field")
                    .with_field("bookmarks.credential_name")
                    .with_index(index)
                    .with_id(bm.id));
            }
        }

        if let Some(color) = &bm.color {
            check_no_forbidden_chars(color, "bookmarks.color", Some(index), Some(bm.id))?;
            if exceeds_len(color, MAX_COLOR_LEN) || !is_valid_hex_color(color) {
                return Err(ImportValidationError::new("invalid_field")
                    .with_field("bookmarks.color")
                    .with_index(index)
                    .with_id(bm.id));
            }
        }

        if !bookmark_ids.insert(bm.id) {
            return Err(ImportValidationError::new("duplicate_bookmark_id")
                .with_field("bookmarks.id")
                .with_index(index)
                .with_id(bm.id));
        }

        if let Some(group_id) = bm.group_id
            && !group_map.contains_key(&group_id)
        {
            return Err(ImportValidationError::new("dangling_bookmark_group")
                .with_field("bookmarks.group_id")
                .with_index(index)
                .with_id(bm.id));
        }

        if !seen_hosts.insert((bm.host.as_str(), bm.port, bm.username.as_str())) {
            return Err(ImportValidationError::new("duplicate_import_host")
                .with_field("bookmarks")
                .with_index(index)
                .with_id(bm.id));
        }
    }

    // Tunnels
    let mut seen_tunnel_ids: HashSet<Uuid> = HashSet::with_capacity(doc.tunnels.len());
    let mut tunnels_by_bookmark: HashMap<Uuid, Vec<TunnelRule>> = HashMap::new();
    for (index, tunnel) in doc.tunnels.iter().enumerate() {
        check_no_forbidden_chars(
            &tunnel.bind_host,
            "tunnels.bind_host",
            Some(index),
            Some(tunnel.id),
        )?;
        check_no_forbidden_chars(
            &tunnel.target_host,
            "tunnels.target_host",
            Some(index),
            Some(tunnel.id),
        )?;
        if !bookmark_ids.contains(&tunnel.bookmark_id) {
            return Err(ImportValidationError::new("dangling_tunnel_bookmark")
                .with_field("tunnels.bookmark_id")
                .with_index(index)
                .with_id(tunnel.id));
        }
        if !seen_tunnel_ids.insert(tunnel.id) {
            return Err(ImportValidationError::new("duplicate_tunnel_id")
                .with_field("tunnels.id")
                .with_index(index)
                .with_id(tunnel.id));
        }
        let rules = tunnels_by_bookmark.entry(tunnel.bookmark_id).or_default();
        if rules.len() >= MAX_TUNNELS_PER_BOOKMARK {
            return Err(ImportValidationError::new("too_many_tunnels")
                .with_field("tunnels")
                .with_index(index)
                .with_id(tunnel.id));
        }
        rules.push(TunnelRule {
            id: tunnel.id,
            kind: tunnel.kind,
            bind_host: tunnel.bind_host.clone(),
            bind_port: tunnel.bind_port,
            target_host: tunnel.target_host.clone(),
            target_port: tunnel.target_port,
            enabled: tunnel.enabled,
        });
    }

    for rules in tunnels_by_bookmark.values() {
        if validate_tunnel_rules(rules).is_err() {
            return Err(ImportValidationError::new("invalid_tunnel").with_field("tunnels"));
        }
    }

    Ok(())
}

fn check_no_forbidden_chars(
    value: &str,
    field: &'static str,
    index: Option<usize>,
    id: Option<Uuid>,
) -> Result<(), ImportValidationError> {
    if value.chars().any(is_forbidden_target_char) {
        let mut err = ImportValidationError::new("forbidden_char").with_field(field);
        if let Some(index) = index {
            err = err.with_index(index);
        }
        if let Some(id) = id {
            err = err.with_id(id);
        }
        return Err(err);
    }
    Ok(())
}

fn exceeds_len(value: &str, max_len: usize) -> bool {
    value.chars().count() > max_len || value.encode_utf16().count() > max_len
}

fn is_valid_hex_color(value: &str) -> bool {
    let Some(hex) = value.strip_prefix('#') else {
        return false;
    };
    matches!(hex.len(), 3 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 轻量 RFC 3339 时间戳校验（零新依赖）。
fn is_valid_rfc3339(value: &str) -> bool {
    let bytes = value.as_bytes();
    // Minimum: "YYYY-MM-DDTHH:MM:SSZ" (20 bytes).
    if bytes.len() < 20 || !bytes.is_ascii() {
        return false;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return false;
    }
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) = (
        parse_digits(&bytes[0..4]),
        parse_digits(&bytes[5..7]),
        parse_digits(&bytes[8..10]),
        parse_digits(&bytes[11..13]),
        parse_digits(&bytes[14..16]),
        parse_digits(&bytes[17..19]),
    ) else {
        return false;
    };
    if !(1..=12).contains(&month) {
        return false;
    }
    let max_day = days_in_month(year, month);
    if !(1..=max_day).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return false;
    }

    let mut pos = 19;
    if bytes[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos == frac_start || pos >= bytes.len() {
            return false;
        }
    }

    match bytes[pos] {
        b'Z' | b'z' => pos + 1 == bytes.len(),
        b'+' | b'-' => {
            if pos + 6 != bytes.len() || bytes[pos + 3] != b':' {
                return false;
            }
            let (Some(off_h), Some(off_m)) = (
                parse_digits(&bytes[pos + 1..pos + 3]),
                parse_digits(&bytes[pos + 4..pos + 6]),
            ) else {
                return false;
            };
            off_h <= 23 && off_m <= 59
        }
        _ => false,
    }
}

fn parse_digits(slice: &[u8]) -> Option<u32> {
    let mut acc = 0u32;
    for &b in slice {
        if !b.is_ascii_digit() {
            return None;
        }
        acc = acc * 10 + u32::from(b - b'0');
    }
    Some(acc)
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// 预览令牌计算的凭证条目快照（不含任何秘密）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewCredentialSnapshot {
    pub id: Uuid,
    pub name: String,
    pub is_host_owned: bool,
    pub binding: Option<HostBinding>,
}

/// 预览令牌计算的凭证库三态快照（区分 `Missing` / `Locked` / `Unlocked`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreviewVaultSnapshot {
    Missing,
    Locked,
    Unlocked {
        credentials: Vec<PreviewCredentialSnapshot>,
        host_owned: BTreeSet<Uuid>,
    },
}

/// 计算确定性导入预览令牌（小写 64 字符 SHA-256 hex）。
///
/// 使用带长度前缀的规范编码，对所有集合按 `id` 排序，确保与输入顺序无关；
/// 导入文件字节、`StoreDoc` 全部字段（含 `tunnels` / `last_connected_at` / `credential_id`）、
/// `VaultSlot` 三态及解锁态下的凭证/绑定/`host_owned` 集合任一变化均产生不同令牌。
pub fn compute_preview_token(
    file_bytes: &[u8],
    groups: &[Group],
    bookmarks: &[Bookmark],
    vault: &PreviewVaultSnapshot,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"tktermial-import-preview-v1\0");

    // 1. Import file SHA-256
    let file_hash = Sha256::digest(file_bytes);
    hasher.update(file_hash);

    // 2. Groups (sorted by id)
    let mut sorted_groups: Vec<&Group> = groups.iter().collect();
    sorted_groups.sort_by_key(|g| g.id);
    feed_len(&mut hasher, sorted_groups.len());
    for g in sorted_groups {
        feed_uuid(&mut hasher, &g.id);
        feed_str(&mut hasher, &g.name);
        feed_opt_uuid(&mut hasher, g.parent_id.as_ref());
    }

    // 3. Bookmarks (sorted by id; tunnels within each bookmark sorted by id)
    let mut sorted_bookmarks: Vec<&Bookmark> = bookmarks.iter().collect();
    sorted_bookmarks.sort_by_key(|b| b.id);
    feed_len(&mut hasher, sorted_bookmarks.len());
    for b in sorted_bookmarks {
        feed_uuid(&mut hasher, &b.id);
        feed_str(&mut hasher, &b.name);
        feed_opt_uuid(&mut hasher, b.group_id.as_ref());
        feed_str(&mut hasher, &b.host);
        hasher.update(b.port.to_le_bytes());
        feed_str(&mut hasher, &b.username);
        feed_opt_uuid(&mut hasher, b.credential_id.as_ref());
        feed_opt_str(&mut hasher, b.color.as_deref());
        hasher.update([u8::from(b.favorite)]);
        feed_opt_u64(&mut hasher, b.last_connected_at);

        let mut sorted_tunnels: Vec<&TunnelRule> = b.tunnels.iter().collect();
        sorted_tunnels.sort_by_key(|t| t.id);
        feed_len(&mut hasher, sorted_tunnels.len());
        for t in sorted_tunnels {
            feed_uuid(&mut hasher, &t.id);
            let kind_tag = match t.kind {
                TunnelKind::Local => 0u8,
                TunnelKind::Remote => 1u8,
                TunnelKind::Dynamic => 2u8,
            };
            hasher.update([kind_tag]);
            feed_str(&mut hasher, &t.bind_host);
            hasher.update(t.bind_port.to_le_bytes());
            feed_str(&mut hasher, &t.target_host);
            hasher.update(t.target_port.to_le_bytes());
            hasher.update([u8::from(t.enabled)]);
        }
    }

    // 4. Vault 3-state snapshot
    match vault {
        PreviewVaultSnapshot::Missing => {
            hasher.update([0u8]);
        }
        PreviewVaultSnapshot::Locked => {
            hasher.update([1u8]);
        }
        PreviewVaultSnapshot::Unlocked {
            credentials,
            host_owned,
        } => {
            hasher.update([2u8]);
            let mut sorted_creds: Vec<&PreviewCredentialSnapshot> = credentials.iter().collect();
            sorted_creds.sort_by_key(|c| c.id);
            feed_len(&mut hasher, sorted_creds.len());
            for c in sorted_creds {
                feed_uuid(&mut hasher, &c.id);
                feed_str(&mut hasher, &c.name);
                hasher.update([u8::from(c.is_host_owned)]);
                match &c.binding {
                    None => hasher.update([0u8]),
                    Some(binding) => {
                        hasher.update([1u8]);
                        feed_uuid(&mut hasher, &binding.owner_bookmark_id);
                        let state_tag = match binding.state {
                            HostBindingState::LegacyUnconfirmed => 0u8,
                            HostBindingState::Confirmed => 1u8,
                        };
                        hasher.update([state_tag]);
                        feed_opt_u64(&mut hasher, binding.confirmed_at_unix_ms);
                        match &binding.target {
                            None => hasher.update([0u8]),
                            Some(target) => {
                                hasher.update([1u8]);
                                feed_str(&mut hasher, &target.host);
                                hasher.update(target.port.to_le_bytes());
                                feed_str(&mut hasher, &target.username);
                            }
                        }
                    }
                }
            }
            feed_len(&mut hasher, host_owned.len());
            for id in host_owned {
                feed_uuid(&mut hasher, id);
            }
        }
    }

    hex_lower(&hasher.finalize())
}

fn feed_len(hasher: &mut Sha256, len: usize) {
    hasher.update((len as u64).to_le_bytes());
}

fn feed_str(hasher: &mut Sha256, value: &str) {
    feed_len(hasher, value.len());
    hasher.update(value.as_bytes());
}

fn feed_opt_str(hasher: &mut Sha256, value: Option<&str>) {
    match value {
        None => hasher.update([0u8]),
        Some(s) => {
            hasher.update([1u8]);
            feed_str(hasher, s);
        }
    }
}

fn feed_uuid(hasher: &mut Sha256, id: &Uuid) {
    hasher.update(id.as_bytes());
}

fn feed_opt_uuid(hasher: &mut Sha256, id: Option<&Uuid>) {
    match id {
        None => hasher.update([0u8]),
        Some(id) => {
            hasher.update([1u8]);
            feed_uuid(hasher, id);
        }
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn feed_opt_u64(hasher: &mut Sha256, value: Option<u64>) {
    match value {
        None => hasher.update([0u8]),
        Some(v) => {
            hasher.update([1u8]);
            hasher.update(v.to_le_bytes());
        }
    }
}
