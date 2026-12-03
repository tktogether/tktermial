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

use tauri::State;
use tk_core::credentials::{Credential, CredentialKind};
use tk_core::model::{Bookmark, Group, QuickCommand};
use tk_core::store::QuickCommandsRecoveryNotice;
use zeroize::Zeroizing;

use crate::commands::{
    AppState, CredentialDeleteResult, CredentialSummary, quick_command_error, store_error,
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
}

/// 与 core `CredentialKind` 对应的上行形态（外部标签序列化，与 SessionKind
/// 前端约定一致）；秘密字段为明文字符串，转字节后由 core 的 Zeroizing 承载。
#[derive(serde::Deserialize)]
pub enum CredentialInputKind {
    Password { secret: String },
    Key { pem: String, passphrase: Option<String> },
}

// —— 书签 ——

/// 全部书签（插入顺序）。
#[tauri::command]
pub fn bookmarks_list(state: State<'_, AppState>) -> Vec<Bookmark> {
    state.bookmarks.list()
}

/// 新增或按 id 覆盖书签，并立即原子落盘。
///
/// R1 C1/C2：经 [`AppState::upsert_bookmark_validated`] 校验 `credential_id`
/// 必须指向已解锁凭证库中存在的凭证；已删除/未知 id 拒绝写入（与凭证删除
/// 共享生命周期域锁，防止删除窗口内写回旧引用）。
#[tauri::command]
pub fn bookmarks_upsert(bookmark: Bookmark, state: State<'_, AppState>) -> Result<(), AppError> {
    state.upsert_bookmark_validated(bookmark)
}

/// 按 id 删除书签（幂等）。
#[tauri::command]
pub fn bookmarks_delete(id: uuid::Uuid, state: State<'_, AppState>) -> Result<(), AppError> {
    state.bookmarks.delete(id).map_err(store_error)
}

// —— 分组 ——

/// 全部分组（插入顺序；`parent_id` 嵌套）。
#[tauri::command]
pub fn groups_list(state: State<'_, AppState>) -> Vec<Group> {
    state.groups.list()
}

/// 新增或按 id 覆盖分组，并立即原子落盘。
#[tauri::command]
pub fn groups_upsert(group: Group, state: State<'_, AppState>) -> Result<(), AppError> {
    state.groups.upsert(group).map_err(store_error)
}

/// 按 id 删除分组（组内书签的 `group_id` 由 core 置空；幂等）。
#[tauri::command]
pub fn groups_delete(id: uuid::Uuid, state: State<'_, AppState>) -> Result<(), AppError> {
    state.groups.delete(id).map_err(store_error)
}

// —— 快捷命令 ——

/// 全部快捷命令（按 `sort_order` 升序；未来版本只读时为空列表）。
#[tauri::command]
pub fn quick_commands_list(state: State<'_, AppState>) -> Vec<QuickCommand> {
    state.quick_commands.list()
}

/// 新增或按 id 覆盖快捷命令，并立即原子落盘。
///
/// 校验（名称/命令非空、长度上限、总条数、重名）由 core 完成；失败不写盘，
/// 错误以既有 store 错误字符串返回。`sort_order` 由存储维护（新条目追加、
/// 更新保留原位置）。
#[tauri::command]
pub fn quick_commands_upsert(
    command: QuickCommand,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state
        .quick_commands
        .upsert(command)
        .map_err(quick_command_error)
}

/// 按 id 删除快捷命令（幂等）；删除后 `sort_order` 连续化。
#[tauri::command]
pub fn quick_commands_delete(
    id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state
        .quick_commands
        .delete(id)
        .map_err(quick_command_error)
}

/// 按 id 顺序重排快捷命令；`ids` 必须与当前集合完全一致（否则拒绝且不写盘）。
#[tauri::command]
pub fn quick_commands_reorder(
    ids: Vec<uuid::Uuid>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state
        .quick_commands
        .reorder(&ids)
        .map_err(quick_command_error)
}

/// 启动时快捷命令文件损坏隔离的恢复通知（未隔离为 None）。
#[tauri::command]
pub fn quick_commands_recovery_notice(
    state: State<'_, AppState>,
) -> Option<QuickCommandsRecoveryNotice> {
    state.quick_commands_recovery_notice()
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
    state.vault_list()
}

/// 追加凭证（后端生成 id 并返回）；秘密一次性写入加密库并原子落盘。
/// 带 `owner_bookmark_id` 时创建 host-owned 凭证并绑定该主机。
#[tauri::command]
pub fn credentials_add(
    credential: CredentialInput,
    state: State<'_, AppState>,
) -> Result<uuid::Uuid, AppError> {
    state.vault_add(
        Credential {
            id: uuid::Uuid::nil(),
            name: credential.name,
            kind: into_core_kind(credential.kind),
        },
        credential.owner_bookmark_id,
    )
}

/// 更新凭证（名称/材料）；`kind` 缺省 = 保留原秘密，
/// `clearKeyPassphrase` = 清除密钥口令（仅密钥凭证）。
#[tauri::command]
pub fn credentials_update(
    id: uuid::Uuid,
    name: String,
    kind: Option<CredentialInputKind>,
    clear_key_passphrase: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.vault_update(
        id,
        name,
        kind.map(into_core_kind),
        clear_key_passphrase.unwrap_or(false),
    )
}

/// 按 id 删除凭证（幂等）。**仅供新建凭证失败回滚**（目标尚未绑定任何
/// 书签）使用；用户可见的删除必须走 [`credentials_delete_with_cleanup`]
///（先解除全部引用、后删凭证，S2）。
#[tauri::command]
pub fn credentials_delete(id: uuid::Uuid, state: State<'_, AppState>) -> Result<(), AppError> {
    state.vault_delete(id).map(|_removed| ())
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
    state.vault_delete_with_cleanup(id)
}

/// 把仅被单台主机引用的共享凭证转为 host-owned（H2）：只加绑定，不复制
/// 秘密、不改 credential_id；返回更新后的 summary。
#[tauri::command]
pub fn credentials_convert_to_host(
    id: uuid::Uuid,
    owner_bookmark_id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<CredentialSummary, AppError> {
    state.vault_convert_to_host(id, owner_bookmark_id)
}

/// 删除某主机的 host-owned 凭证（H2b 删除主机后调用）：凭证、绑定一并删除
/// 并落盘；无绑定返回 false，失败可重试。
#[tauri::command]
pub fn credentials_delete_owned_for_bookmark(
    bookmark_id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<bool, AppError> {
    state.vault_delete_owned_for_bookmark(bookmark_id)
}
