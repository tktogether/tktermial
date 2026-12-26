//! Task 11：台账/目录/凭证库的 Tauri 薄封装命令（tk_core store 直通）。
//!
//! 业务逻辑一律在 tk_core（书签/分组共享 StoreDoc；快捷命令独立文档；
//! 凭证 age 加密库），本层不新增语义：
//! - 书签/分组：`BookmarkStore` / `GroupStore` 方法直通（upsert/delete 立即
//!   原子落盘；id 由前端生成，编辑复用原 id）；
//! - 快捷命令：`QuickCommandStore` 直通（校验/排序/损坏隔离/未来版本只读
//!   均在 core；命令正文不写日志、不回传错误信息）；
//! - 凭证：经 [`AppState`] 的 vault 槽位（解锁后可用）——`credentials_add`
//!   后端生成 id（避免前端注入已存在 id 覆盖既有凭证），秘密仅本次上行写入
//!   加密库；`credentials_list` 只回传 summary（名称 + 认证类别名），
//!   **秘密永不回传前端**。

use std::fmt;

use serde::Serialize;
use tauri::State;
use tk_core::credentials::{Credential, CredentialKind, CredentialTarget, TotpUpdate};
use tk_core::model::{Bookmark, Group, QuickCommand};
use tk_core::store::{
    QuickCommandStoreError, QuickCommandValidationError, QuickCommandsStatus,
};
use tk_core::totp::{decode_secret_b32, parse_otpauth_uri, TotpAlgorithm, TotpConfig, DEFAULT_DIGITS, DEFAULT_PERIOD_SECS};
use zeroize::Zeroizing;

use crate::commands::{
    AppState, CredentialDeleteResult, CredentialSummary, store_error,
    validate_credential_owner_target,
};
use crate::session::AppError;

/// 凭证新增载荷：秘密仅本次保存上行（Password secret / Key pem + 可选
/// passphrase），经加密库落盘，读取侧永不回传。`owner_bookmark_id` 有值时
/// 创建 host-owned 凭证并绑定该主机（H2；秘密仍只存在于加密凭证库）。
#[derive(serde::Deserialize)]
pub struct CredentialInput {
    pub name: String,
    pub kind: CredentialInputKind,
    #[serde(default)]
    pub owner_bookmark_id: Option<uuid::Uuid>,
    #[serde(default)]
    pub target: Option<CredentialTarget>,
    #[serde(default)]
    pub totp: Option<TotpInput>,
}

/// 上行 TOTP 变更载荷（M3 B3）。
///
/// 严禁 `#[derive(Debug)]`：手写脱敏 `Debug` 绝不输出 `uri` 或 `secret_b32`（M1）。
#[derive(Clone, serde::Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum TotpInput {
    Keep,
    Clear,
    Uri {
        uri: String,
    },
    Base32 {
        #[serde(rename = "secretB32")]
        secret_b32: String,
        #[serde(default)]
        issuer: Option<String>,
        #[serde(default)]
        account: Option<String>,
        #[serde(default)]
        algorithm: Option<TotpAlgorithm>,
        #[serde(default)]
        digits: Option<u8>,
        #[serde(default)]
        period: Option<u32>,
    },
}

impl fmt::Debug for TotpInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Keep => f.write_str("TotpInput::Keep"),
            Self::Clear => f.write_str("TotpInput::Clear"),
            Self::Uri { .. } => f.write_str("TotpInput::Uri(<redacted>)"),
            Self::Base32 {
                issuer,
                account,
                algorithm,
                digits,
                period,
                ..
            } => f
                .debug_struct("TotpInput::Base32")
                .field("secret_b32", &"<redacted>")
                .field("issuer", issuer)
                .field("account", account)
                .field("algorithm", algorithm)
                .field("digits", digits)
                .field("period", period)
                .finish(),
        }
    }
}

fn normalize_optional_totp_text(raw: Option<String>) -> Option<String> {
    raw.and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        }
    })
}

/// 解析并校验上行 [`TotpInput`] 为 core [`TotpUpdate`]（零回显错误）。
pub(crate) fn resolve_totp_input(input: TotpInput) -> Result<TotpUpdate, AppError> {
    match input {
        TotpInput::Keep => Ok(TotpUpdate::Keep),
        TotpInput::Clear => Ok(TotpUpdate::Clear),
        TotpInput::Uri { uri } => {
            let uri = Zeroizing::new(uri);
            let parsed =
                parse_otpauth_uri(&uri).map_err(|e| AppError::Store(e.to_string()))?;
            Ok(TotpUpdate::Replace(parsed.config))
        }
        TotpInput::Base32 {
            secret_b32,
            issuer,
            account,
            algorithm,
            digits,
            period,
        } => {
            let secret_b32 = Zeroizing::new(secret_b32);
            let secret =
                decode_secret_b32(&secret_b32).map_err(|e| AppError::Store(e.to_string()))?;
            let config = TotpConfig {
                secret,
                issuer: normalize_optional_totp_text(issuer),
                account: normalize_optional_totp_text(account),
                algorithm: algorithm.unwrap_or_default(),
                digits: digits.unwrap_or(DEFAULT_DIGITS),
                period: period.unwrap_or(DEFAULT_PERIOD_SECS),
            };
            config
                .validate()
                .map_err(|e| AppError::Store(e.to_string()))?;
            Ok(TotpUpdate::Replace(config))
        }
    }
}

/// 与 core `CredentialKind` 对应的上行形态（外部标签序列化，与 SessionKind
/// 前端约定一致）；秘密字段为明文字符串，转字节后由 core 的 Zeroizing 承载。
#[derive(serde::Deserialize)]
pub enum CredentialInputKind {
    Password { secret: String },
    Key { pem: String, passphrase: Option<String> },
}

// —— 书签 ——

/// `bookmarks_store_status` 返回快照（`camelCase`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarksStoreStatusDto {
    pub schema_version: u32,
    pub read_only: bool,
    pub unsupported_version: Option<String>,
    pub upgrade_backup_file: Option<String>,
}

/// 供单测复用的 `bookmarks_store_status` 真实实现（含双门禁检查）。
pub(crate) fn bookmarks_store_status_with_state(
    state: &AppState,
) -> Result<BookmarksStoreStatusDto, AppError> {
    state.ensure_unlocked()?;
    let snapshot = state.bookmarks.store_status_snapshot();
    state.ensure_unlocked()?;
    Ok(BookmarksStoreStatusDto {
        schema_version: snapshot.schema_version,
        read_only: snapshot.read_only,
        unsupported_version: snapshot.unsupported_version,
        upgrade_backup_file: snapshot.upgrade_backup_file,
    })
}

/// 查询共享书签/分组存储状态（版本号、只读保护态、升级前备份文件名）。
#[tauri::command]
pub fn bookmarks_store_status(
    state: State<'_, AppState>,
) -> Result<BookmarksStoreStatusDto, AppError> {
    state.ensure_unlocked()?;
    let dto = bookmarks_store_status_with_state(&state)?;
    state.ensure_unlocked()?;
    Ok(dto)
}

/// 全部书签（插入顺序）。
#[tauri::command]
pub fn bookmarks_list(state: State<'_, AppState>) -> Result<Vec<Bookmark>, AppError> {
    state.ensure_unlocked()?;
    Ok(state.bookmarks.list())
}

/// 新增或按 id 覆盖书签，并立即原子落盘。
///
/// R1 C1/C2：经 [`AppState::upsert_bookmark_validated`] 校验 `credential_id`
/// 必须指向已解锁凭证库中存在的凭证；已删除/未知 id 拒绝写入（与凭证删除
/// 共享生命周期域锁，防止删除窗口内写回旧引用）。
#[tauri::command]
pub fn bookmarks_upsert(bookmark: Bookmark, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    state.upsert_bookmark_validated(bookmark)?;
    state.lan_sync.notify_local_change();
    Ok(())
}

/// 守卫版书签写入（SEC-1 §8.3）：必要时经原生确认后“绑定先落盘、书签后写”。
#[tauri::command]
pub async fn bookmarks_upsert_confirmed_target(
    bookmark: Bookmark,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    state.bookmarks_upsert_confirmed_target(bookmark).await?;
    state.lan_sync.notify_local_change();
    Ok(())
}

/// 按 id 删除书签（幂等）。
#[tauri::command]
pub fn bookmarks_delete(id: uuid::Uuid, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let _gate = state.read_credential_reference_gate();
    state.bookmarks.delete(id).map_err(store_error)?;
    state.lan_sync.notify_local_change();
    Ok(())
}

// —— 分组 ——

/// 全部分组（插入顺序；`parent_id` 嵌套）。
#[tauri::command]
pub fn groups_list(state: State<'_, AppState>) -> Result<Vec<Group>, AppError> {
    state.ensure_unlocked()?;
    Ok(state.groups.list())
}

/// 新增或按 id 覆盖分组，并立即原子落盘。
#[tauri::command]
pub fn groups_upsert(group: Group, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let _gate = state.read_credential_reference_gate();
    state.groups.upsert(group).map_err(store_error)?;
    state.lan_sync.notify_local_change();
    Ok(())
}

/// 按 id 删除分组（组内书签的 `group_id` 由 core 置空；幂等）。
#[tauri::command]
pub fn groups_delete(id: uuid::Uuid, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let _gate = state.read_credential_reference_gate();
    state.groups.delete(id).map_err(store_error)?;
    state.lan_sync.notify_local_change();
    Ok(())
}

// —— 快捷命令 ——

/// 快捷命令命令层结构化错误码（前端按 code 映射本地化文案）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuickCommandErrorCode {
    AppLocked,
    EmptyName,
    EmptyCommand,
    NameTooLong,
    CommandTooLong,
    DescriptionTooLong,
    TooMany,
    DuplicateId,
    DuplicateName,
    ReorderMismatch,
    ReadOnly,
    Io,
    Corrupt,
    InvalidSchema,
}

/// 快捷命令命令层结构化错误：`{ code, field?, detail? }`。
///
/// 不回传命令正文、文件路径或底层 IO 原文；`field` 指出校验字段，
/// `detail` 只含长度/数量/版本等非敏感摘要。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandsError {
    pub code: QuickCommandErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl QuickCommandsError {
    fn new(code: QuickCommandErrorCode) -> Self {
        Self {
            code,
            field: None,
            detail: None,
        }
    }

    fn field(code: QuickCommandErrorCode, field: &str) -> Self {
        Self {
            code,
            field: Some(field.to_owned()),
            detail: None,
        }
    }

    fn detail(code: QuickCommandErrorCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            field: None,
            detail: Some(detail.into()),
        }
    }

    fn field_detail(code: QuickCommandErrorCode, field: &str, detail: impl Into<String>) -> Self {
        Self {
            code,
            field: Some(field.to_owned()),
            detail: Some(detail.into()),
        }
    }
}

impl From<QuickCommandValidationError> for QuickCommandsError {
    fn from(error: QuickCommandValidationError) -> Self {
        match error {
            QuickCommandValidationError::EmptyName => {
                Self::field(QuickCommandErrorCode::EmptyName, "name")
            }
            QuickCommandValidationError::EmptyCommand => {
                Self::field(QuickCommandErrorCode::EmptyCommand, "command")
            }
            QuickCommandValidationError::NameTooLong { actual, max } => Self::field_detail(
                QuickCommandErrorCode::NameTooLong,
                "name",
                format!("{actual} > {max} characters"),
            ),
            QuickCommandValidationError::CommandTooLong { actual, max } => Self::field_detail(
                QuickCommandErrorCode::CommandTooLong,
                "command",
                format!("{actual} > {max} characters"),
            ),
            QuickCommandValidationError::DescriptionTooLong { actual, max } => Self::field_detail(
                QuickCommandErrorCode::DescriptionTooLong,
                "description",
                format!("{actual} > {max} characters"),
            ),
            QuickCommandValidationError::TooManyCommands { actual, max } => Self::detail(
                QuickCommandErrorCode::TooMany,
                format!("{actual} > {max} entries"),
            ),
            QuickCommandValidationError::DuplicateId { .. } => {
                Self::field(QuickCommandErrorCode::DuplicateId, "id")
            }
            QuickCommandValidationError::DuplicateName { .. } => Self::field_detail(
                QuickCommandErrorCode::DuplicateName,
                "name",
                "name must be unique",
            ),
            QuickCommandValidationError::ReorderMismatch {
                expected,
                actual,
                missing,
                unknown,
                duplicate,
            } => Self::field_detail(
                QuickCommandErrorCode::ReorderMismatch,
                "ids",
                format!(
                    "expected {expected}, got {actual}, missing {missing}, \
                     unknown {unknown}, duplicate {duplicate}"
                ),
            ),
        }
    }
}

impl From<QuickCommandStoreError> for QuickCommandsError {
    fn from(error: QuickCommandStoreError) -> Self {
        match error {
            // 不透传底层 IO 原文：可能含路径。
            QuickCommandStoreError::Io(_) => Self::new(QuickCommandErrorCode::Io),
            QuickCommandStoreError::Corrupt(_) => Self::new(QuickCommandErrorCode::Corrupt),
            QuickCommandStoreError::InvalidSchema { found } => Self::detail(
                QuickCommandErrorCode::InvalidSchema,
                format!("schema version {found} is not supported"),
            ),
            QuickCommandStoreError::Encode(_) => Self::detail(
                QuickCommandErrorCode::Io,
                "failed to encode quick commands",
            ),
            QuickCommandStoreError::ReadOnly { found, supported } => Self::detail(
                QuickCommandErrorCode::ReadOnly,
                format!("schema version {found} is newer than supported version {supported}"),
            ),
            QuickCommandStoreError::QuarantineFailed => Self::detail(
                QuickCommandErrorCode::ReadOnly,
                "corrupt file could not be quarantined",
            ),
            QuickCommandStoreError::Invalid(validation) => validation.into(),
        }
    }
}

/// 全部快捷命令（按 `sort_order` 升序；只读时为空列表）。数组契约不变。
#[tauri::command]
pub fn quick_commands_list(state: State<'_, AppState>) -> Result<Vec<QuickCommand>, AppError> {
    state.ensure_unlocked()?;
    Ok(state.quick_commands.list())
}

/// 快捷命令状态：`{schemaVersion, readOnly, corruptionNotice?}`。
/// 未来版本/隔离失败时 UI 据此禁用编辑；`corruptionNotice` 含备份文件名/路径
/// 或 `quarantineFailed`。
#[tauri::command]
pub fn quick_commands_status(state: State<'_, AppState>) -> Result<QuickCommandsStatus, AppError> {
    state.ensure_unlocked()?;
    Ok(state.quick_commands.status())
}

/// 新增或按 id 覆盖快捷命令，并立即原子落盘。
///
/// 校验（名称/命令非空、长度上限、总条数、重名）与命令末尾 CR/LF 归一化
/// 由 core 完成；失败不写盘，返回结构化错误。`sort_order` 由存储维护
/// （新条目追加、更新保留原位置）。
#[tauri::command]
pub fn quick_commands_upsert(
    command: QuickCommand,
    state: State<'_, AppState>,
) -> Result<(), QuickCommandsError> {
    if state.ensure_unlocked().is_err() {
        return Err(QuickCommandsError::new(QuickCommandErrorCode::AppLocked));
    }
    state.quick_commands.upsert(command).map_err(Into::into)
}

/// 按 id 删除快捷命令（幂等）；删除后 `sort_order` 连续化。
#[tauri::command]
pub fn quick_commands_delete(
    id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<(), QuickCommandsError> {
    if state.ensure_unlocked().is_err() {
        return Err(QuickCommandsError::new(QuickCommandErrorCode::AppLocked));
    }
    state.quick_commands.delete(id).map_err(Into::into)
}

/// 按 id 顺序重排快捷命令；`ids` 必须与当前集合完全一致（否则拒绝且不写盘）。
#[tauri::command]
pub fn quick_commands_reorder(
    ids: Vec<uuid::Uuid>,
    state: State<'_, AppState>,
) -> Result<(), QuickCommandsError> {
    if state.ensure_unlocked().is_err() {
        return Err(QuickCommandsError::new(QuickCommandErrorCode::AppLocked));
    }
    state.quick_commands.reorder(&ids).map_err(Into::into)
}

// —— 凭证 ——

/// 上行凭证材料 → core `CredentialKind`（秘密转字节后由 Zeroizing 承载）。
fn into_core_kind(kind: CredentialInputKind) -> CredentialKind {
    match kind {
        CredentialInputKind::Password { secret } => {
            CredentialKind::Password { secret: Zeroizing::new(secret.into_bytes()) }
        }
        CredentialInputKind::Key { pem, passphrase } => CredentialKind::Key {
            pem: Zeroizing::new(pem.into_bytes()),
            passphrase: passphrase.map(|p| Zeroizing::new(p.into_bytes())),
        },
    }
}

/// 凭证列表：**不含任何秘密字段**（秘密仅保存时写入，永不回传前端）。
#[tauri::command]
pub fn credentials_list(state: State<'_, AppState>) -> Result<Vec<CredentialSummary>, AppError> {
    state.ensure_unlocked()?;
    state.vault_list()
}

/// 追加凭证（后端生成 id 并返回）；秘密一次性写入加密库并原子落盘。
/// 带 `owner_bookmark_id` 时创建 host-owned 凭证并绑定该主机。
#[tauri::command]
pub fn credentials_add(
    credential: CredentialInput,
    state: State<'_, AppState>,
) -> Result<uuid::Uuid, AppError> {
    state.ensure_unlocked()?;
    let owner = validate_credential_owner_target(credential.owner_bookmark_id, credential.target)?;
    let totp = match credential.totp {
        None => None,
        Some(input) => match resolve_totp_input(input)? {
            TotpUpdate::Keep | TotpUpdate::Clear => None,
            TotpUpdate::Replace(cfg) => Some(cfg),
        },
    };
    let id = state.vault_add(
        Credential {
            id: uuid::Uuid::nil(),
            name: credential.name,
            kind: into_core_kind(credential.kind),
            totp,
        },
        owner,
    )?;
    state.lan_sync.notify_local_change();
    Ok(id)
}

/// 更新凭证（名称/材料/TOTP）；`kind` 缺省 = 保留原秘密，
/// `clearKeyPassphrase` = 清除密钥口令（仅密钥凭证），
/// `totp` 缺省 = 保留原 TOTP。
#[tauri::command]
pub fn credentials_update(
    id: uuid::Uuid,
    name: String,
    kind: Option<CredentialInputKind>,
    clear_key_passphrase: Option<bool>,
    totp: Option<TotpInput>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let totp_update = match totp {
        None => TotpUpdate::Keep,
        Some(input) => resolve_totp_input(input)?,
    };
    state.vault_update(
        id,
        name,
        kind.map(into_core_kind),
        clear_key_passphrase.unwrap_or(false),
        totp_update,
    )?;
    state.lan_sync.notify_local_change();
    Ok(())
}

/// 按 id 删除凭证（幂等）。**仅供新建凭证失败回滚**（目标尚未绑定任何
/// 书签）使用；用户可见的删除必须走 [`credentials_delete_with_cleanup`]
///（先解除全部引用、后删凭证，S2）。
#[tauri::command]
pub fn credentials_delete(id: uuid::Uuid, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    state.vault_delete(id).map(|_removed| ())?;
    state.lan_sync.notify_local_change();
    Ok(())
}

/// 删除凭证并解除其全部书签引用（S2）：先清引用后删凭证；两步失败以
/// `status` 明确返回（`removed` / `cleared_bookmarks` 为两阶段结果）。
/// host-owned 凭证拒绝（改由主机删除路径调用
/// [`credentials_delete_owned_for_bookmark`] 清理）。
#[tauri::command]
pub fn credentials_delete_with_cleanup(
    id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<CredentialDeleteResult, AppError> {
    state.ensure_unlocked()?;
    let res = state.vault_delete_with_cleanup(id)?;
    state.lan_sync.notify_local_change();
    Ok(res)
}

/// 把仅被单台主机引用的共享凭证转为 host-owned（H2/SEC-1 §8.2）：三阶段 +
/// 原生确认；只加绑定与目标快照，不复制秘密、不改 credential_id。
#[tauri::command]
pub async fn credentials_convert_to_host(
    id: uuid::Uuid,
    owner_bookmark_id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<CredentialSummary, AppError> {
    state.ensure_unlocked()?;
    let res = state.vault_convert_to_host(id, owner_bookmark_id).await?;
    state.lan_sync.notify_local_change();
    Ok(res)
}

/// 删除某主机的 host-owned 凭证（H2b 删除主机后调用）：凭证、绑定一并删除
/// 并落盘；无绑定返回 false，失败可重试。
#[tauri::command]
pub fn credentials_delete_owned_for_bookmark(
    bookmark_id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<bool, AppError> {
    state.ensure_unlocked()?;
    let removed = state.vault_delete_owned_for_bookmark(bookmark_id)?;
    if removed {
        state.lan_sync.notify_local_change();
    }
    Ok(removed)
}

#[cfg(test)]
mod quick_command_error_tests {
    use super::*;

    /// 全部错误码的 IPC 线名为 snake_case 且稳定。
    #[test]
    fn all_error_codes_have_stable_wire_names() {
        let cases = [
            (QuickCommandErrorCode::AppLocked, "app_locked"),
            (QuickCommandErrorCode::EmptyName, "empty_name"),
            (QuickCommandErrorCode::EmptyCommand, "empty_command"),
            (QuickCommandErrorCode::NameTooLong, "name_too_long"),
            (QuickCommandErrorCode::CommandTooLong, "command_too_long"),
            (QuickCommandErrorCode::DescriptionTooLong, "description_too_long"),
            (QuickCommandErrorCode::TooMany, "too_many"),
            (QuickCommandErrorCode::DuplicateId, "duplicate_id"),
            (QuickCommandErrorCode::DuplicateName, "duplicate_name"),
            (QuickCommandErrorCode::ReorderMismatch, "reorder_mismatch"),
            (QuickCommandErrorCode::ReadOnly, "read_only"),
            (QuickCommandErrorCode::Io, "io"),
            (QuickCommandErrorCode::Corrupt, "corrupt"),
            (QuickCommandErrorCode::InvalidSchema, "invalid_schema"),
        ];
        for (code, expected) in cases {
            assert_eq!(
                serde_json::to_value(code).expect("serialize code"),
                serde_json::Value::String(expected.to_owned()),
                "{code:?}"
            );
        }
    }

    /// 校验错误逐项映射到 code/field；错误不含命令正文。
    #[test]
    fn validation_errors_map_to_structured_codes_and_fields() {
        let id = uuid::Uuid::new_v4();
        let cases = [
            (
                QuickCommandValidationError::EmptyName,
                QuickCommandErrorCode::EmptyName,
                Some("name"),
            ),
            (
                QuickCommandValidationError::EmptyCommand,
                QuickCommandErrorCode::EmptyCommand,
                Some("command"),
            ),
            (
                QuickCommandValidationError::NameTooLong {
                    actual: 101,
                    max: 100,
                },
                QuickCommandErrorCode::NameTooLong,
                Some("name"),
            ),
            (
                QuickCommandValidationError::CommandTooLong {
                    actual: 8001,
                    max: 8000,
                },
                QuickCommandErrorCode::CommandTooLong,
                Some("command"),
            ),
            (
                QuickCommandValidationError::DescriptionTooLong {
                    actual: 501,
                    max: 500,
                },
                QuickCommandErrorCode::DescriptionTooLong,
                Some("description"),
            ),
            (
                QuickCommandValidationError::TooManyCommands {
                    actual: 201,
                    max: 200,
                },
                QuickCommandErrorCode::TooMany,
                None,
            ),
            (
                QuickCommandValidationError::DuplicateId { id },
                QuickCommandErrorCode::DuplicateId,
                Some("id"),
            ),
            (
                QuickCommandValidationError::DuplicateName {
                    name: String::from("same"),
                },
                QuickCommandErrorCode::DuplicateName,
                Some("name"),
            ),
            (
                QuickCommandValidationError::ReorderMismatch {
                    expected: 3,
                    actual: 2,
                    missing: 1,
                    unknown: 0,
                    duplicate: 0,
                },
                QuickCommandErrorCode::ReorderMismatch,
                Some("ids"),
            ),
        ];
        for (validation, expected_code, expected_field) in cases {
            let mapped: QuickCommandsError = QuickCommandStoreError::Invalid(validation).into();
            assert_eq!(mapped.code, expected_code);
            assert_eq!(mapped.field.as_deref(), expected_field);
            let json = serde_json::to_string(&mapped).expect("serialize error");
            assert!(!json.contains("echo"), "error leaks command body: {json}");
        }
    }

    /// 存储/版本错误逐项映射；IO 不透明传输原文（可能含路径）。
    #[test]
    fn store_errors_map_to_structured_codes() {
        let io_error = QuickCommandStoreError::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            r"C:\Users\secret.txt; echo SECRET_TOKEN",
        ));
        let mapped: QuickCommandsError = io_error.into();
        assert_eq!(mapped.code, QuickCommandErrorCode::Io);
        let json = serde_json::to_string(&mapped).expect("serialize io error");
        assert_eq!(json, r#"{"code":"io"}"#);
        assert!(!json.contains("secret"));
        assert!(!json.contains("SECRET_TOKEN"));
        assert!(!json.contains("C:\\"));

        let corrupt_json = serde_json::from_str::<serde_json::Value>("{").expect_err("bad json");
        let mapped: QuickCommandsError =
            QuickCommandStoreError::Corrupt(corrupt_json).into();
        assert_eq!(mapped.code, QuickCommandErrorCode::Corrupt);
        assert!(mapped.field.is_none());
        assert!(mapped.detail.is_none());

        let mapped: QuickCommandsError =
            QuickCommandStoreError::InvalidSchema { found: 0 }.into();
        assert_eq!(mapped.code, QuickCommandErrorCode::InvalidSchema);
        assert!(mapped.detail.as_deref().is_some_and(|d| d.contains('0')));

        let mapped: QuickCommandsError =
            QuickCommandStoreError::ReadOnly { found: 2, supported: 1 }.into();
        assert_eq!(mapped.code, QuickCommandErrorCode::ReadOnly);
        let detail = mapped.detail.as_deref().expect("read-only detail");
        assert!(detail.contains('2') && detail.contains('1'));

        let mapped: QuickCommandsError = QuickCommandStoreError::QuarantineFailed.into();
        assert_eq!(mapped.code, QuickCommandErrorCode::ReadOnly);
        assert!(
            mapped
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("quarantined"))
        );

        let encode_json = serde_json::from_str::<serde_json::Value>("{").expect_err("bad json");
        let mapped: QuickCommandsError = QuickCommandStoreError::Encode(encode_json).into();
        assert_eq!(mapped.code, QuickCommandErrorCode::Io);
        assert!(
            mapped
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("encode"))
        );
    }

    /// 结构化错误序列化只含约定字段，不含底层错误原文/路径/命令正文。
    #[test]
    fn structured_error_payload_is_minimal() {
        let mapped = QuickCommandsError::field_detail(
            QuickCommandErrorCode::CommandTooLong,
            "command",
            "8001 > 8000 characters",
        );
        let value = serde_json::to_value(&mapped).expect("serialize error");
        assert_eq!(value["code"], "command_too_long");
        assert_eq!(value["field"], "command");
        assert_eq!(value["detail"], "8001 > 8000 characters");
        assert_eq!(value.as_object().expect("object").len(), 3);

        let bare = QuickCommandsError::new(QuickCommandErrorCode::Io);
        let value = serde_json::to_value(&bare).expect("serialize error");
        assert_eq!(value["code"], "io");
        assert_eq!(value.as_object().expect("object").len(), 1);
    }
}

#[cfg(test)]
mod totp_input_tests {
    use super::*;

    const SECRET_B32: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

    #[test]
    fn totp_input_debug_redacts_secrets_and_uri() {
        let uri_input = TotpInput::Uri {
            uri: format!("otpauth://totp/Ops:alice?secret={SECRET_B32}&issuer=Ops"),
        };
        let uri_dbg = format!("{uri_input:?}");
        assert!(uri_dbg.contains("<redacted>"));
        assert!(!uri_dbg.contains(SECRET_B32));

        let b32_input = TotpInput::Base32 {
            secret_b32: SECRET_B32.into(),
            issuer: Some("Ops".into()),
            account: Some("alice".into()),
            algorithm: Some(TotpAlgorithm::Sha256),
            digits: Some(8),
            period: Some(30),
        };
        let b32_dbg = format!("{b32_input:?}");
        assert!(b32_dbg.contains("<redacted>"));
        assert!(!b32_dbg.contains(SECRET_B32));
    }

    #[test]
    fn resolve_totp_input_parses_and_rejects_without_echo() {
        let parsed = resolve_totp_input(TotpInput::Base32 {
            secret_b32: SECRET_B32.into(),
            issuer: Some("  Ops  ".into()),
            account: Some("   ".into()),
            algorithm: Some(TotpAlgorithm::Sha1),
            digits: Some(6),
            period: Some(30),
        })
        .expect("valid base32");
        assert!(matches!(parsed, TotpUpdate::Replace(cfg) if cfg.issuer.as_deref() == Some("Ops") && cfg.account.is_none()));

        let err = resolve_totp_input(TotpInput::Base32 {
            secret_b32: "SHORT!SECRET".into(),
            issuer: None,
            account: None,
            algorithm: None,
            digits: None,
            period: None,
        })
        .expect_err("invalid base32 must fail");
        assert!(!err.to_string().contains("SHORT!SECRET"));
    }

    #[test]
    fn shared_bookmarks_json_writers_hold_credential_reference_gate() {
        let store_rs = include_str!("store_commands.rs");
        let commands_rs = include_str!("commands.rs");

        // 1. store_commands.rs 中直接修改 bookmarks.json 的全部 3 条命令必须持有读锁。
        for fn_name in ["bookmarks_delete", "groups_upsert", "groups_delete"] {
            let marker = format!("pub fn {fn_name}(");
            let idx = store_rs
                .find(&marker)
                .unwrap_or_else(|| panic!("missing {fn_name}"));
            let body: String = store_rs[idx..].chars().take(300).collect();
            let gate_pos = body
                .find("state.read_credential_reference_gate()")
                .unwrap_or_else(|| panic!("{fn_name} must acquire read_credential_reference_gate"));
            let write_pos = body
                .find("state.bookmarks.")
                .or_else(|| body.find("state.groups."))
                .unwrap_or_else(|| panic!("{fn_name} missing store write"));
            assert!(
                gate_pos < write_pos,
                "{fn_name} must acquire gate BEFORE touching SHARED_DOCS"
            );
        }

        // 2. bookmarks_upsert 委托至 upsert_bookmark_validated（已持 gate.read）。
        let up_idx = store_rs
            .find("pub fn bookmarks_upsert(")
            .expect("bookmarks_upsert exists");
        let up_body: String = store_rs[up_idx..].chars().take(250).collect();
        assert!(up_body.contains("state.upsert_bookmark_validated(bookmark)"));
        let val_idx = commands_rs
            .find("pub fn upsert_bookmark_validated(")
            .expect("upsert_bookmark_validated exists");
        let val_body: String = commands_rs[val_idx..].chars().take(300).collect();
        assert!(val_body.contains(".credential_reference_gate"));
    }
}
