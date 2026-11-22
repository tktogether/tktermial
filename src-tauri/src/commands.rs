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

use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use age::secrecy::SecretString;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tk_core::credentials::{CredError, Credential, CredentialKind, CredentialStore};
use tk_core::ssh::{HostKeyConfirm, SshAuth, SshConfig, SshSession};
use tk_core::store::{BookmarkStore, GroupStore};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

use crate::session::{
    AppError, ConnectProgressMark, HostKeyInfo, HostKeyReporter, SessionEvent, SessionId, SessionKind,
    SessionService,
};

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
    /// 首连指纹确认的待答复表（Round 10）：token → oneshot 发送端。
    /// `session_hostkey_respond` 取出发送答复；超时/会话失败后悬挂项清理。
    hostkey_pending: Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>>,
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
            hostkey_pending: Arc::new(Mutex::new(HashMap::new())),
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
    ///
    /// Round 4 解锁性能（用户实测"主口令验证时间太长"，基线 6.4s）：解锁路径
    /// 原 scrypt 推导 3-4 次——迁移预检先解密 1-2 次 + `open` 1 次 + 索引文件级
    /// 再解密 1 次。重构后**只推导一次**：
    /// - `CredentialStore::open` 一把过（唯一合法推导）；
    /// - 迁移预检去解密化：仅当 open 报口令错误时才尝试 M0 空口令遗留迁移
    ///   （遗留判定不再"先试解密"——正常库解锁不再白付推导）；
    /// - 凭证索引直接取 store 内存集合（`CredentialStore::all`），不重读盘。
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
        let store = match CredentialStore::open(&path, password) {
            Ok(store) => store,
            Err(CredError::BadPassword) => {
                // 口令错误 → 尝试 M0 空口令遗留库一次性迁移（非遗留库原样
                // 返回口令错误，不改变 UX 语义）。
                let migrated =
                    migrate_legacy_empty_password_vault(&path, password).map_err(cred_error)?;
                if !migrated {
                    return Err(AppError::Store(cred_error(CredError::BadPassword).to_string()));
                }
                CredentialStore::open(&path, password).map_err(cred_error)?
            }
            Err(e) => return Err(cred_error(e)),
        };
        // 凭证索引：直接复用 store 内存集合（不重读盘/重解密——第二次 KDF 消除）。
        let index = store.all();
        let store = Arc::new(store);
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
pub fn vault_unlock(password: Zeroizing<String>, state: State<'_, AppState>) -> Result<(), AppError> {
    state.vault_unlock(password.as_str())
}

/// 首次启动创建凭证库（vault.json 不存在时；已存在则以错误拒绝）。
#[tauri::command]
pub fn vault_create(password: Zeroizing<String>, state: State<'_, AppState>) -> Result<(), AppError> {
    state.vault_create(password.as_str())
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

/// M0 空口令遗留库的一次性迁移（Round 4 解锁性能：去预检解密化——仅在
/// 用户口令 `open` 失败后才进入本函数）。空口令可解且载荷确为本库 JSON 文档
/// → 以原明文按新主口令重新加密原子落盘，返回 true；空口令也解不开 →
/// 非遗留库，返回 false（调用方原样呈现口令错误，不扩大判定）。
fn migrate_legacy_empty_password_vault(path: &Path, new_password: &str) -> Result<bool, CredError> {
    let ciphertext = std::fs::read(path)?;
    let plaintext = match age::decrypt(&scrypt_identity(""), &ciphertext) {
        Ok(plaintext) => plaintext,
        // 空口令解不开：非遗留库（正常库口令错误 / 其他库），不迁移。
        Err(_) => return Ok(false),
    };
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
    Ok(true)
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
///
/// Round 4 连接过程：SSH 连接各阶段标记在连接推进期间产生（成功与失败路径
/// 均然）；命令返回前统一冲刷为 `session://progress/{token}` 事件（token 为
/// 前端生成并随 `progress_token` 上行的关联 id——后端会话 id 在连接完成后才
/// 存在，无法承载连接期事件；契约裁定同 session_attach 先例）。前端在调用
/// session_open 前注册监听、返回后延迟注销，保证事件全部送达。
#[tauri::command]
pub async fn session_open(
    app: AppHandle,
    kind: SessionKind,
    progress_token: Option<String>,
    state: State<'_, AppState>,
) -> Result<SessionId, AppError> {
    let service = state.service().ok_or_else(vault_locked_error)?;
    // 进度通道：capacity 8 > 阶段数 5，全程 try_send 不阻塞连接路径。
    let (progress_tx, mut progress_rx) = mpsc::channel::<ConnectProgressMark>(8);
    // 首连指纹回报（Round 10）：token 与进度共用（前端同一 uuid 注册两类
    // 事件监听）。needs_confirm=true → 发 session://hostkey/{token} 并挂起
    // 等待 session_hostkey_respond；false → 仅回传指纹（立即放行）。
    let hostkey_reporter: Option<HostKeyReporter> = progress_token.as_ref().map(|token| {
        let app = app.clone();
        let token = token.clone();
        let pending = Arc::clone(&state.hostkey_pending);
        Arc::new(move |info: HostKeyInfo| -> std::pin::Pin<
            Box<dyn std::future::Future<Output = bool> + Send>,
        > {
            let app = app.clone();
            let token = token.clone();
            let pending = Arc::clone(&pending);
            Box::pin(async move {
                if let Err(e) = app.emit(&format!("session://hostkey/{token}"), &info) {
                    log::warn!("emit hostkey event failed: {e}");
                    return false;
                }
                if !info.needs_confirm {
                    return true;
                }
                let (tx, rx) = tokio::sync::oneshot::channel();
                pending
                    .lock()
                    .expect("hostkey pending poisoned")
                    .insert(token.clone(), tx);
                // 超时/取消路径：接收端随连接失败丢弃；发送失败视为拒绝。
                rx.await.unwrap_or(false)
            })
        }) as HostKeyReporter
    });
    // SSH 连接全程 30s 超时（Round 10 C）；本地会话不加。
    let is_ssh = matches!(kind, SessionKind::Ssh { .. });
    let open = service.open_with(kind, Some(progress_tx), hostkey_reporter);
    let result = if is_ssh {
        match tokio::time::timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS), open).await {
            Ok(result) => result,
            Err(_) => Err(AppError::Ssh("connection timeout (30s)".into())),
        }
    } else {
        open.await
    };
    // 成败都冲刷已产生的阶段标记（失败时前端过程条保留各阶段状态与错误落点）。
    if let Some(token) = progress_token {
        while let Ok(mark) = progress_rx.try_recv() {
            let _ = app.emit(&format!("session://progress/{token}"), mark);
        }
    }
    let (id, rx) = result?;
    spawn_emitter(app, id, rx);
    Ok(id)
}

/// 本机 shell 探测（Round 10 D）：图签"主机:端口"格显示 shell 完整路径/
/// 版本标识。Windows：PATH 中 pwsh（PowerShell 7）优先，回退系统
/// WindowsPowerShell 5.1；Unix：$SHELL。探测失败回退通用文案。
#[tauri::command]
pub fn shell_probe() -> String {
    if cfg!(windows) {
        let pwsh = find_in_path("pwsh.exe");
        if let Some(path) = pwsh {
            return format!("PowerShell 7 · {path}");
        }
        let legacy = std::env::var("SystemRoot")
            .map(|root| format!("{root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"))
            .ok()
            .filter(|path| std::path::Path::new(path).exists());
        if let Some(path) = legacy {
            return format!("PowerShell 5.1 · {path}");
        }
        return "PowerShell".into();
    }
    std::env::var("SHELL").unwrap_or_else(|_| "shell".into())
}

/// 在 PATH 中查找可执行文件（Windows 语义：逐目录探测 <name>）。
fn find_in_path(name: &str) -> Option<String> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

/// 首连指纹确认答复（Round 10）：token 为 session_open 传入的关联 id；
/// accepted=true 信任并继续连接，false 中止（known_hosts 不写入）。
#[tauri::command]
pub fn session_hostkey_respond(
    token: String,
    accepted: bool,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let sender = state
        .hostkey_pending
        .lock()
        .expect("hostkey pending poisoned")
        .remove(&token)
        .ok_or_else(|| AppError::Store("hostkey prompt not pending".into()))?;
    let _ = sender.send(accepted);
    Ok(())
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

// —— 测试连接（Round 4：表单内联连通性验证，材料不落库） ——

/// "测试连接"超时（秒）：覆盖慢链路 dial+handshake+auth+shell 全流程。
const CONNECTION_TEST_TIMEOUT_SECS: u64 = 30;
/// SSH 会话建立全程超时（秒；Round 10 C）：含首连指纹确认等待。本地会话不加。
const CONNECT_TIMEOUT_SECS: u64 = 30;

/// "测试连接"认证材料：来自表单当前输入，一次性上行，不落库。
/// `Credential` 为已有凭证 id——服务端从已解锁凭证库解出秘密（秘密永不回传前端）。
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ConnectionTestAuth {
    /// 不使用凭证：仅探测主机可达 + SSH 握手应答（不认证）。
    None,
    /// 表单明文口令（Zeroizing：入参即受控内存，不落日志）。
    Password { secret: Zeroizing<String> },
    /// 表单粘贴的 OpenSSH PEM 私钥（可带密钥口令）。
    Key { pem: String, passphrase: Option<String> },
    /// 已有凭证：按 id 从凭证库解出认证材料。
    Credential { id: uuid::Uuid },
}

/// "测试连接"结果：成功带总耗时；失败带后端原因原文（前端按既有错误文案
/// 分类渲染红色结果行）。
#[derive(Debug, Serialize)]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub elapsed_ms: u64,
    pub error: Option<String>,
}

/// 测试连接：表单当前 host/username/认证材料发起一次性 SSH 连接
/// （core `SshSession`：connect → shell_channel → disconnect），30s 超时。
/// 材料不落库、不进凭证库；凭证 id 路径在服务端解密，秘密不出后端。
#[tauri::command]
pub async fn connection_test(
    host: String,
    port: u16,
    username: String,
    auth: ConnectionTestAuth,
    state: State<'_, AppState>,
) -> Result<ConnectionTestResult, AppError> {
    // 认证材料装配（同步段：凭证库锁不跨 await）。
    let ssh_auth: Option<SshAuth> = match &auth {
        ConnectionTestAuth::None => None,
        ConnectionTestAuth::Password { secret } => {
            Some(SshAuth::Password(Zeroizing::new(secret.to_string())))
        }
        ConnectionTestAuth::Key { pem, passphrase } => Some(SshAuth::Key {
            pem: Zeroizing::new(pem.clone().into_bytes()),
            passphrase: passphrase.clone().map(Zeroizing::new),
        }),
        ConnectionTestAuth::Credential { id } => {
            let slot = state.vault.lock().expect("vault slot poisoned");
            let VaultSlot::Unlocked { index, .. } = &*slot else {
                return Err(vault_locked_error());
            };
            let credential = index
                .iter()
                .find(|c| c.id == *id)
                .ok_or_else(|| AppError::Store(format!("credential {id} not found")))?;
            Some(SshAuth::try_from(&credential.kind).map_err(|e| AppError::Ssh(e.to_string()))?)
        }
    };

    let confirm = HostKeyConfirm::auto(state.data_dir.join("known_hosts"));
    let started = std::time::Instant::now();
    // 占位认证字段仅用于 None 路径的 SshConfig 完整性（connect_no_auth 不读它）。
    let placeholder_auth = SshAuth::Password(Zeroizing::new(String::new()));
    let cfg = SshConfig {
        host: host.clone(),
        port,
        username: username.clone(),
        auth: ssh_auth.clone().unwrap_or(placeholder_auth),
    };
    let has_auth = ssh_auth.is_some();

    let attempt = tokio::time::timeout(Duration::from_secs(CONNECTION_TEST_TIMEOUT_SECS), async move {
        let mut session = if has_auth {
            SshSession::connect(cfg, confirm)
                .await
                .map_err(|e| AppError::Ssh(e.to_string()))?
        } else {
            SshSession::connect_no_auth(cfg, confirm)
                .await
                .map_err(|e| AppError::Ssh(e.to_string()))?
        };
        // 有认证材料时连 shell 通道（完整链路）；仅探测时握手成功即视为可达。
        if has_auth {
            session
                .shell_channel()
                .await
                .map_err(|e| AppError::Ssh(e.to_string()))?;
        }
        session.disconnect().await.map_err(|e| AppError::Ssh(e.to_string()))?;
        Ok::<(), AppError>(())
    })
    .await;

    let elapsed_ms = started.elapsed().as_millis() as u64;
    match attempt {
        Ok(Ok(())) => Ok(ConnectionTestResult { ok: true, elapsed_ms, error: None }),
        Ok(Err(e)) => Ok(ConnectionTestResult { ok: false, elapsed_ms, error: Some(e.to_string()) }),
        Err(_) => Ok(ConnectionTestResult {
            ok: false,
            elapsed_ms,
            error: Some(format!("connection test timed out ({CONNECTION_TEST_TIMEOUT_SECS}s)")),
        }),
    }
}

// —— 解锁路径测试（Round 4 解锁性能） ——

#[cfg(test)]
mod unlock_tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    const MASTER: &str = "cmd-test-master-pass";

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-cmd-test-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sample() -> Credential {
        Credential {
            id: uuid::Uuid::new_v4(),
            name: String::from("dev-server"),
            kind: CredentialKind::Password {
                secret: zeroize::Zeroizing::new(b"S3cret!".to_vec()),
            },
        }
    }

    /// 单次推导锁定：unlock 后索引取内存集合——盘上文件损坏，vault_list
    /// 仍完整返回（索引不重读盘/第二次 KDF 已消除）。
    #[test]
    fn unlock_index_served_from_memory() {
        let dir = temp_dir("unlock-memory");
        {
            let state = AppState::init(&dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
            state.vault_add(sample()).expect("add credential");
            // drop 释放 Unlocked 槽位 → 重建后为 Locked（走 unlock 路径）。
        }
        let state = AppState::init(&dir).expect("reinit");
        state.vault_unlock(MASTER).expect("unlock with master");

        // 解锁后破坏盘上文件：vault_list 仍返回内存索引。
        std::fs::write(dir.join("vault.json"), b"corrupted-after-unlock").expect("corrupt file");
        let list = state.vault_list().expect("vault_list from memory index");
        assert_eq!(list.len(), 1, "index served from memory after unlock");
        assert_eq!(list[0].name, "dev-server");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 错误口令仍按口令错误呈现（非遗留库不迁移），UX 语义不变。
    #[test]
    fn wrong_password_still_reports_bad_password() {
        let dir = temp_dir("wrong-pass");
        {
            let state = AppState::init(&dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
        }
        let state = AppState::init(&dir).expect("reinit");
        let err = state.vault_unlock("totally-wrong").expect_err("must fail");
        assert!(
            err.to_string().contains("bad passphrase"),
            "wrong password must surface as bad passphrase, got {err}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Round 10 H：vault 磁盘格式契约——core CredentialStore 落盘后，
    /// src-tauri 的 VaultFileDoc 镜像（age 解密 + serde 字段名契约）读回一致
    /// （防 core 落盘格式变化时命令层静默失配）。
    #[test]
    fn vault_disk_contract_matches_command_layer_doc() {
        let dir = temp_dir("vault-contract");
        let path = dir.join("vault.json");
        let store = tk_core::credentials::CredentialStore::create(&path, MASTER).expect("create");
        let credential = sample();
        let id = credential.id;
        store.add(credential).expect("add");
        store.save().expect("save");

        // 命令层镜像读取：与 read_vault_index 同款 age 解密 + VaultFileDoc 解析。
        let ciphertext = std::fs::read(&path).expect("read vault");
        let plaintext = age::decrypt(&scrypt_identity(MASTER), &ciphertext).expect("decrypt");
        let doc: VaultFileDoc = serde_json::from_slice(&plaintext).expect("parse contract doc");
        assert_eq!(doc.credentials.len(), 1, "command-layer doc reads core payload");
        assert_eq!(doc.credentials[0].id, id, "credential id contract");
        assert_eq!(doc.credentials[0].name, "dev-server", "name field contract");
        assert!(
            matches!(
                &doc.credentials[0].kind,
                tk_core::credentials::CredentialKind::Password { .. }
            ),
            "kind 外部标签契约（Password/Key）"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// M0 空口令遗留库：open 失败后进入迁移（去预检解密化路径），迁移后
    /// 新口令直接可用。
    #[test]
    fn legacy_empty_password_vault_migrates_on_unlock() {
        let dir = temp_dir("legacy-migrate");
        std::fs::create_dir_all(&dir).expect("create dir");
        // 构造 M0 遗留库：空口令 age 加密的本库文档形态。
        let doc = serde_json::json!({ "credentials": [] });
        let plaintext = serde_json::to_vec(&doc).expect("serialize legacy doc");
        let encryptor = age::Encryptor::with_user_passphrase(SecretString::from(String::new()));
        let mut out = Vec::new();
        let mut writer = encryptor.wrap_output(&mut out).expect("wrap output");
        std::io::Write::write_all(&mut writer, &plaintext).expect("write plaintext");
        writer.finish().expect("finish encrypt");
        std::fs::write(dir.join("vault.json"), &out).expect("write legacy vault");

        let state = AppState::init(&dir).expect("init");
        state.vault_unlock("new-master").expect("unlock migrates legacy vault");

        // 迁移落盘后：新口令再次解锁（重建 Locked 槽位）直接成功。
        drop(state);
        let state = AppState::init(&dir).expect("reinit");
        state
            .vault_unlock("new-master")
            .expect("migrated vault opens with new password");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
