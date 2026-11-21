//! Tauri 命令层：[`SessionService`] 的薄封装 + 凭证库口令交互（Task 11）。
//! 业务逻辑一律在 session.rs / tk_core，本层不新增领域语义。
//!
//! 事件面（前端唯一入口，Task 9 消费）：
//! - `session://output/{id}`，payload `Vec<u8>`（固定 256 KiB 分块）；
//! - `session://closed/{id}`，payload `String`（退出原因）。
//!
//! 启动握手：ConPTY 在 `session_open` 返回后数毫秒即发 DSR 探测，早于前端
//! 监听注册——前端须在注册完事件监听后调用 [`session_attach`] 放行输出闸门，
//! 此前的输出按序冲刷（详见 session.rs `forward_until_attach`）。
//!
//! 凭证库口令（Task 11，替换 M0 空口令占位）：
//! - 启动只探测 `vault.json` 是否存在（missing / locked），**不再**以空口令
//!   打开或创建；口令交互经 vault_status / vault_unlock / vault_create 三命令：
//!   missing → 前端"创建口令"覆盖层（两次输入确认）；locked → "解锁"覆盖层
//!   （`CredError::BadPassword` 以错误文案回传，前端提示重试）。主口令只存在
//!   于前端表单状态与本命令参数（一次性上行），解锁后仅存于内存，不落盘。
//! - 解锁/创建成功即装配会话服务（服务构造需要凭证库，故延迟到此刻；
//!   `session_open` 在库未就绪时以错误拒绝）。
//! - 解锁同时以 age 文件级解密构建凭证索引（`vault_index`）：core 的
//!   `CredentialStore` 无枚举 API（T5 面向 M0 设计），brief 要求的
//!   credentials_list 由此索引承载；索引与本层 add/delete 同步维护，
//!   不改 core。解锁期共两次口令派生（open + 索引解密），scrypt 成本可接受。
//! - M0 遗留库迁移（一次性）：M0 的 init 曾以空口令创建/打开 vault.json。
//!   解锁时若用户口令解包失败而空口令可解、且载荷确为本库 JSON 文档，
//!   则以原明文按新主口令重新加密原子落盘（凭证集合原样保留），随后按新
//!   口令正常打开。迁移后文件即新口令密文，该分支不再触发。

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use age::secrecy::SecretString;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tk_core::credentials::{CredError, Credential, CredentialKind, CredentialStore};
use tk_core::store::{BookmarkStore, GroupStore};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

use crate::session::{AppError, SessionEvent, SessionId, SessionKind, SessionService};

/// 凭证库槽位：启动时探测落盘状态，解锁/创建后持有内存 store 与凭证索引。
pub enum VaultSlot {
    /// `vault.json` 不存在：等待 vault_create（首次启动引导）。
    Missing,
    /// `vault.json` 存在：等待 vault_unlock。
    Locked,
    /// 已解锁：store（口令在内存）与凭证索引（credentials_list 数据源）。
    Unlocked {
        store: Arc<CredentialStore>,
        index: Vec<Credential>,
    },
}

/// Tauri 管理的应用状态。
pub struct AppState {
    /// 应用数据目录（bookmarks.json / vault.json / known_hosts）。
    pub data_dir: PathBuf,
    /// 书签库（与分组库共享同一 StoreDoc）。
    pub bookmarks: Arc<BookmarkStore>,
    /// 分组库。
    pub groups: Arc<GroupStore>,
    /// 凭证库槽位（Mutex 串行化 unlock/create 竞态）。
    pub vault: Mutex<VaultSlot>,
    /// 会话服务：凭证库就绪后装配；`session_open` 前置条件。
    service: RwLock<Option<Arc<SessionService>>>,
}

/// `CredError` → 命令层存储错误（Display 原文透传，前端按文案分类，
/// 与 session 断线分类同一模式）。
pub(crate) fn cred_error(e: CredError) -> AppError {
    AppError::Store(e.to_string())
}

/// `StoreError` → 命令层存储错误。
pub(crate) fn store_error(e: tk_core::store::StoreError) -> AppError {
    AppError::Store(e.to_string())
}

/// 凭证库未就绪（未解锁）错误。
pub(crate) fn vault_locked_error() -> AppError {
    AppError::Store("credential vault is locked".into())
}

impl AppState {
    /// 以应用数据目录装配状态：书签/分组库必载；凭证库只探测存在性
    /// （口令交互随前端覆盖层进行，不再以空口令占位）。
    pub fn init(data_dir: &Path) -> Result<Self, AppError> {
        std::fs::create_dir_all(data_dir)?;
        let bookmarks = Arc::new(
            BookmarkStore::load(&data_dir.join("bookmarks.json")).map_err(store_error)?,
        );
        let groups =
            Arc::new(GroupStore::load(&data_dir.join("bookmarks.json")).map_err(store_error)?);
        let vault = if data_dir.join("vault.json").exists() {
            VaultSlot::Locked
        } else {
            VaultSlot::Missing
        };
        Ok(Self {
            data_dir: data_dir.to_path_buf(),
            bookmarks,
            groups,
            vault: Mutex::new(vault),
            service: RwLock::new(None),
        })
    }

    /// 装配会话服务（凭证库就绪后调用一次）。
    fn assemble_service(&self, store: Arc<CredentialStore>) -> Arc<SessionService> {
        Arc::new(SessionService::new(
            Arc::clone(&self.bookmarks),
            store,
            self.data_dir.join("known_hosts"),
        ))
    }

    /// 已就绪的会话服务；未解锁时 `None`（session_open 以错误拒绝）。
    pub fn service(&self) -> Option<Arc<SessionService>> {
        self.service
            .read()
            .expect("service lock poisoned")
            .clone()
    }

    /// 解锁既有凭证库（用户口令一次性上行）。
    pub fn vault_unlock(&self, password: &str) -> Result<(), AppError> {
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        match &*slot {
            VaultSlot::Unlocked { .. } => return Ok(()), // 幂等
            VaultSlot::Missing => {
                return Err(AppError::Store("credential vault does not exist".into()))
            }
            VaultSlot::Locked => {}
        }
        let path = self.data_dir.join("vault.json");
        // M0 空口令遗留库的一次性迁移（详见模块注释；正常库为无操作）。
        migrate_legacy_empty_password_vault(&path, password).map_err(cred_error)?;
        let store = Arc::new(CredentialStore::open(&path, password).map_err(cred_error)?);
        // 凭证索引：解锁期按同一口令做文件级解密（core 无枚举 API）。
        let index = read_vault_index(&path, password).map_err(cred_error)?;
        *self
            .service
            .write()
            .expect("service lock poisoned") = Some(self.assemble_service(Arc::clone(&store)));
        *slot = VaultSlot::Unlocked { store, index };
        Ok(())
    }

    /// 首次启动创建凭证库（口令一次性上行）。
    pub fn vault_create(&self, password: &str) -> Result<(), AppError> {
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        match &*slot {
            VaultSlot::Unlocked { .. } => return Ok(()), // 幂等
            VaultSlot::Locked => {
                return Err(AppError::Store("credential vault already exists".into()))
            }
            VaultSlot::Missing => {}
        }
        let store = Arc::new(
            CredentialStore::create(&self.data_dir.join("vault.json"), password)
                .map_err(cred_error)?,
        );
        *self
            .service
            .write()
            .expect("service lock poisoned") = Some(self.assemble_service(Arc::clone(&store)));
        *slot = VaultSlot::Unlocked {
            store,
            index: Vec::new(),
        };
        Ok(())
    }

    /// 追加凭证并落盘；返回新 id。落盘失败时回滚内存（store + 索引）。
    pub fn vault_add(&self, mut credential: Credential) -> Result<uuid::Uuid, AppError> {
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let VaultSlot::Unlocked { store, index } = &mut *slot else {
            return Err(vault_locked_error());
        };
        credential.id = uuid::Uuid::new_v4();
        let id = credential.id;
        store.add(credential.clone()).map_err(cred_error)?;
        index.push(credential);
        if let Err(e) = store.save() {
            index.retain(|c| c.id != id);
            let _ = store.delete(id);
            return Err(cred_error(e));
        }
        Ok(id)
    }

    /// 按 id 删除凭证并落盘；id 不存在为无操作。落盘失败时回滚内存。
    pub fn vault_delete(&self, id: uuid::Uuid) -> Result<(), AppError> {
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let VaultSlot::Unlocked { store, index } = &mut *slot else {
            return Err(vault_locked_error());
        };
        let removed = index.iter().position(|c| c.id == id).map(|i| index.remove(i));
        let _ = store.delete(id);
        if let Err(e) = store.save() {
            if let Some(credential) = removed {
                let _ = store.add(credential.clone());
                index.push(credential);
            }
            return Err(cred_error(e));
        }
        Ok(())
    }

    /// 凭证列表（summary 形态，**不含任何秘密字段**——秘密永不回传前端）。
    pub fn vault_list(&self) -> Result<Vec<CredentialSummary>, AppError> {
        let slot = self.vault.lock().expect("vault slot poisoned");
        let VaultSlot::Unlocked { index, .. } = &*slot else {
            return Err(vault_locked_error());
        };
        Ok(index
            .iter()
            .map(|c| CredentialSummary {
                id: c.id,
                name: c.name.clone(),
                kind: match c.kind {
                    CredentialKind::Password { .. } => "password",
                    CredentialKind::Key { .. } => "key",
                },
            })
            .collect())
    }
}

/// 凭证列表项：名称 + 认证类别名（图签/台账"认证"列展示），无秘密字段。
#[derive(Debug, Serialize)]
pub struct CredentialSummary {
    pub id: uuid::Uuid,
    pub name: String,
    /// "password" | "key"。
    pub kind: &'static str,
}

/// 凭证库状态查询结果。
#[derive(Debug, Serialize)]
pub struct VaultStatus {
    /// "missing" | "locked" | "unlocked"。
    pub status: &'static str,
}

/// 查询凭证库状态（前端据此渲染创建/解锁覆盖层或主界面）。
#[tauri::command]
pub fn vault_status(state: State<'_, AppState>) -> VaultStatus {
    VaultStatus {
        status: match &*state.vault.lock().expect("vault slot poisoned") {
            VaultSlot::Missing => "missing",
            VaultSlot::Locked => "locked",
            VaultSlot::Unlocked { .. } => "unlocked",
        },
    }
}

/// 解锁既有凭证库（口令错误 → `credential vault: bad passphrase`，前端提示重试）。
#[tauri::command]
pub fn vault_unlock(password: String, state: State<'_, AppState>) -> Result<(), AppError> {
    state.vault_unlock(&password)
}

/// 首次启动创建凭证库（vault.json 不存在时；已存在则以错误拒绝）。
#[tauri::command]
pub fn vault_create(password: String, state: State<'_, AppState>) -> Result<(), AppError> {
    state.vault_create(&password)
}

// —— vault 文件级助手（age 落盘格式契约与 tk_core credentials 一致） ——

/// 与 tk_core `credentials::VaultDoc` 相同的落盘形态。`VaultDoc` 为 core 私有
/// 类型；磁盘契约是稳定面（serde 字段名 + `Vec<Credential>` 序列化），此处
/// 按契约镜像读取，不改动 core。
#[derive(Serialize, Deserialize)]
struct VaultFileDoc {
    #[serde(default)]
    credentials: Vec<Credential>,
}

/// age scrypt 口令身份。
fn scrypt_identity(password: &str) -> age::scrypt::Identity {
    age::scrypt::Identity::new(SecretString::from(password.to_owned()))
}

/// 进程内自增序号，保证同一次调用使用独占的临时文件名。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 原子写入：同目录临时文件 + 刷盘 + rename（与 core 存储层同一策略）。
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let file_name = path.file_name().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "vault path has no file name")
    })?;
    let tmp = path.with_file_name(format!(
        "{}.{}.tmp",
        file_name.to_string_lossy(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// M0 空口令遗留库的一次性迁移：用户口令可解 → 正常库，无操作；用户口令
/// 解包失败而空口令可解、且载荷为本库 JSON 文档 → 以原明文按新主口令重新
/// 加密原子落盘。空口令也解不开 → 非遗留库，按口令错误呈现（文件损坏由
/// 后续 open 以 Corrupt 呈现，不在此扩大判定）。
fn migrate_legacy_empty_password_vault(path: &Path, new_password: &str) -> Result<(), CredError> {
    let ciphertext = std::fs::read(path)?;
    if age::decrypt(&scrypt_identity(new_password), &ciphertext).is_ok() {
        return Ok(()); // 正常库：迁移为无操作
    }
    let plaintext = age::decrypt(&scrypt_identity(""), &ciphertext)
        .map_err(|_| CredError::BadPassword)?;
    let plaintext = Zeroizing::new(plaintext);
    // 载荷校验：确为本库文档形态才重包（防把任意空口令 age 文件误判为遗留库）。
    let doc: VaultFileDoc = serde_json::from_slice(&plaintext)?;
    let json = Zeroizing::new(serde_json::to_vec(&doc)?);
    let encryptor =
        age::Encryptor::with_user_passphrase(SecretString::from(new_password.to_owned()));
    let mut repacked = Vec::with_capacity(json.len());
    let mut writer = encryptor.wrap_output(&mut repacked)?;
    writer.write_all(&json)?;
    writer.finish()?;
    write_atomic(path, &repacked)?;
    Ok(())
}

/// age 解密错误 → 凭证库错误（与 core credentials.rs 同一判定语义）。
fn map_decrypt_error(e: age::DecryptError) -> CredError {
    match e {
        age::DecryptError::DecryptionFailed => CredError::BadPassword,
        age::DecryptError::Io(e) => CredError::Corrupt(format!("payload decrypt failed: {e}")),
        other => CredError::Corrupt(other.to_string()),
    }
}

/// 以主口令做文件级解密，取回凭证索引（明文缓冲 Zeroizing）。
fn read_vault_index(path: &Path, password: &str) -> Result<Vec<Credential>, CredError> {
    let ciphertext = std::fs::read(path)?;
    let plaintext = Zeroizing::new(
        age::decrypt(&scrypt_identity(password), &ciphertext).map_err(map_decrypt_error)?,
    );
    let doc: VaultFileDoc = serde_json::from_slice(&plaintext)?;
    Ok(doc.credentials)
}

/// 把会话事件通道转发为 Tauri 事件；`Closed` 事件后停止。
fn spawn_emitter(app: AppHandle, id: SessionId, mut rx: mpsc::Receiver<SessionEvent>) {
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                SessionEvent::Output(data) => {
                    let _ = app.emit(&format!("session://output/{id}"), data);
                }
                SessionEvent::Closed(reason) => {
                    let _ = app.emit(&format!("session://closed/{id}"), reason);
                    break;
                }
            }
        }
    });
}

/// 打开会话（Local 或 Ssh），返回会话 id；输出经事件流转发。
/// 凭证库未解锁（服务未装配）时以错误拒绝。
#[tauri::command]
pub async fn session_open(
    app: AppHandle,
    kind: SessionKind,
    state: State<'_, AppState>,
) -> Result<SessionId, AppError> {
    let service = state.service().ok_or_else(vault_locked_error)?;
    let (id, rx) = service.open(kind).await?;
    spawn_emitter(app, id, rx);
    Ok(id)
}

/// 放行会话输出闸门：前端注册完 `session://output/{id}` / `session://closed/{id}`
/// 监听后调用；此前产生的输出（ConPTY 启动 DSR 探测等）按序冲刷。会话不存在
/// 时为无操作（幂等）。
#[tauri::command]
pub async fn session_attach(id: SessionId, state: State<'_, AppState>) -> Result<(), AppError> {
    let service = state.service().ok_or_else(vault_locked_error)?;
    service.attach(id);
    Ok(())
}

/// 向会话写入输入字节。
#[tauri::command]
pub async fn session_write(
    id: SessionId,
    data: Vec<u8>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let service = state.service().ok_or_else(vault_locked_error)?;
    service.write(id, data).await
}

/// 调整会话终端尺寸。
#[tauri::command]
pub async fn session_resize(
    id: SessionId,
    cols: u16,
    rows: u16,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let service = state.service().ok_or_else(vault_locked_error)?;
    service.resize(id, cols, rows).await
}

/// 关闭会话（幂等）。
#[tauri::command]
pub async fn session_close(id: SessionId, state: State<'_, AppState>) -> Result<(), AppError> {
    let service = state.service().ok_or_else(vault_locked_error)?;
    service.close(id).await
}
