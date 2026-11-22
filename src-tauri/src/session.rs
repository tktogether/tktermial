//! 统一会话服务：Local（portable-pty）与 Ssh（tk_core `SshSession`）双源
//! 汇入同一事件管线。
//!
//! - 输出面：每个会话一条有界 mpsc 通道（[`CHANNEL_BLOCKS`] 块 × 单块
//!   [`OUTPUT_CHUNK_MAX`] 字节），产出 [`SessionEvent`]；`open` 把接收端
//!   交还调用方——生产环境由 Tauri 命令层（commands.rs）转发为
//!   `session://output/{id}` / `session://closed/{id}` 事件，测试则直接
//!   消费通道。本模块不依赖 Tauri 运行时。
//! - 背压（计划固定）：读取侧（Local 为阻塞读线程、Ssh 为异步任务）把
//!   输出按固定 256 KiB 分块推入有界 mpsc；通道满时 `send` 等待，从而
//!   阻塞读取侧——不丢字节、不无限缓冲。
//! - 生命周期：`open` 返回自增 [`SessionId`]；会话进程/通道退出时恰好
//!   发送一次 `Closed(原因)`；`close` 幂等（不存在/已关闭为无操作）。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};
use tk_core::credentials::CredentialStore;
use tk_core::ssh::{
    ChannelMsg, ConnectProgress, ConnectStage, HostKeyConfirm, SshAuth, SshChannelReadHalf,
    SshChannelWriteHalf, SshConfig, SftpSession, SshSession,
};
use tk_core::store::BookmarkStore;
use tokio::sync::mpsc;
use tokio::sync::watch;
use uuid::Uuid;

/// 输出分块上限：256 KiB（brief 固定，前端事件 payload 逐块不超过此值）。
pub const OUTPUT_CHUNK_MAX: usize = 256 * 1024;
/// 事件通道容量：64 块（brief 固定背压窗口，64 × 256 KiB = 16 MiB 在途上限）。
pub const CHANNEL_BLOCKS: usize = 64;

/// 会话标识：打开时自增分配（从 1 起）。
pub type SessionId = u64;

/// 会话来源。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SessionKind {
    /// 本地 PTY；`shell` 缺省时使用平台默认 shell
    /// （Windows：ComSpec/cmd.exe，ConPTY 承载；Unix：`$SHELL`，缺省 passwd shell）。
    Local { shell: Option<String> },
    /// 远程 SSH：按书签 id 连接（书签解析主机与用户名，凭证库解出认证材料）。
    Ssh { bookmark_id: Uuid },
}

/// 会话事件：输出分块或退出原因。
#[derive(Debug)]
pub enum SessionEvent {
    /// 输出分块（长度 ≤ [`OUTPUT_CHUNK_MAX`]）。
    Output(Vec<u8>),
    /// 会话退出；恰好发送一次，之后通道关闭。
    Closed(String),
}

/// 主机指纹确认类别（事件载荷 `kind`）：首连确认 / 已记录指纹变更确认。
/// 反序列化缺省为 `First`（旧版/不完整载荷的安全默认；UI 仍以
/// `stored_fingerprint` 非空兜底为 changed）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum HostKeyPromptKind {
    #[default]
    First,
    Changed,
}

/// 主机指纹回报（Round 10/S3）：首连/变更确认与已建立后的指纹展示共用。
/// `needs_confirm=true` 时上层须弹确认对话框并等待答复（return 值）；
/// false 时仅回传指纹供图签展示（立即 return true）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostKeyInfo {
    pub host: String,
    pub port: u16,
    /// OpenSSH 形态 `SHA256:<base64>` 指纹串（服务器本次出示值）。
    pub fingerprint: String,
    /// 首连或指纹变更需用户确认。
    pub needs_confirm: bool,
    /// 确认类别：`first`=首连、`changed`=已记录指纹变更；缺省 `first`。
    #[serde(default)]
    pub kind: HostKeyPromptKind,
    /// 已记录指纹（首连为 `None`；变更时供弹窗显示旧值）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stored_fingerprint: Option<String>,
}

/// 指纹回报回调：返回是否信任（`needs_confirm=false` 时应直接 true）。
pub type HostKeyReporter =
    Arc<dyn Fn(HostKeyInfo) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>> + Send + Sync>;

/// 连接进度标记（Round 4 连接过程展示）：阶段名 + 该阶段耗时毫秒。
/// 随连接推进逐个产生（`session://progress` 事件载荷）。
#[derive(Debug, Clone, Serialize)]
pub struct ConnectProgressMark {
    /// 阶段名（core `ConnectStage::as_str`：dial/handshake/auth/pty/shell）。
    pub stage: String,
    /// 该阶段耗时（毫秒）。
    pub ms: u64,
}

/// 会话服务错误；Tauri 命令层原样透出（序列化为错误文案）。
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    /// 会话 id 不存在（已被 close 或从未打开）。
    #[error("session not found: {0}")]
    SessionNotFound(SessionId),
    /// 书签 id 不存在。
    #[error("bookmark not found: {0}")]
    BookmarkNotFound(Uuid),
    /// 书签未关联凭证，无法发起 SSH 认证。
    #[error("bookmark {0} has no credential")]
    NoCredential(Uuid),
    /// 存储层（书签/凭证库）错误。
    #[error("store error: {0}")]
    Store(String),
    /// SSH 连接/协议错误。
    #[error("ssh error: {0}")]
    Ssh(String),
    /// 本地 PTY 错误。
    #[error("pty error: {0}")]
    Pty(String),
    /// 传输服务错误（任务不存在/状态不允许操作/续传校验失败等）。
    #[error("transfer error: {0}")]
    Transfer(String),
    /// 本地 IO 错误。
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

/// 本地 PTY 会话的 IO 句柄。
struct LocalIo {
    /// 主端：承载 resize；子进程退出时由退出监视线程取走并丢弃（ConPTY 语义：
    /// 客户进程退出不会关闭伪控制台输出管道，必须主动丢弃主端才能令读取端
    /// 收到 EOF）。取走后 resize 报错（会话已死）。
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    /// 独立终止句柄（`clone_killer`）：close 时不与退出监视线程的 `wait` 锁竞争。
    killer: Arc<Mutex<Box<dyn portable_pty::ChildKiller + Send + Sync>>>,
    /// 输入写入端（只能取一次）；close 时置空（丢弃写入端向从端发 EOF）。
    writer: Arc<Mutex<Option<Box<dyn std::io::Write + Send>>>>,
}

/// SSH 会话的 IO 句柄。
struct SshIo {
    /// 通道写半：write/resize/close（russh 侧全部为 `&self` 方法）。
    write: SshChannelWriteHalf,
    /// 连接句柄：保持 SSH 连接存活，close 时断开（幂等）。
    /// 异步锁（guard 需跨 `disconnect().await` 持有，std 锁会使 future 失去 Send）。
    session: tokio::sync::Mutex<SshSession>,
}

/// 会话条目；命令层与泵经 `Arc` 共享。
struct SessionIo {
    /// 具体来源句柄。
    kind: SessionIoKind,
    /// 输出闸门发送端：`attach` 置真后，缓冲的输出事件按序冲刷并实时转发。
    gate_tx: watch::Sender<bool>,
}

/// 会话来源句柄。
enum SessionIoKind {
    Local(LocalIo),
    Ssh(SshIo),
}

/// 统一会话服务。方法只要求 `&self`，可跨线程共享（Tauri State / 测试皆可）。
pub struct SessionService {
    bookmarks: Arc<BookmarkStore>,
    credentials: Arc<CredentialStore>,
    known_hosts: PathBuf,
    sessions: Mutex<HashMap<SessionId, Arc<SessionIo>>>,
    next_id: AtomicU64,
}

impl SessionService {
    /// 构造服务：书签库、凭证库与 known_hosts 路径由调用方装配
    /// （应用侧为 AppState::init，测试侧为临时目录存储）。
    pub fn new(
        bookmarks: Arc<BookmarkStore>,
        credentials: Arc<CredentialStore>,
        known_hosts: impl Into<PathBuf>,
    ) -> Self {
        Self {
            bookmarks,
            credentials,
            known_hosts: known_hosts.into(),
            sessions: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
        }
    }

    /// 打开会话，返回 (会话 id, 事件接收端)。
    ///
    /// 调用方负责消费接收端（生产环境转发为 Tauri 事件；测试直接断言）。
    /// 接收端被丢弃时读取侧推块失败，泵随即退出，会话资源随条目回收。
    pub async fn open(
        &self,
        kind: SessionKind,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        self.open_with_progress(kind, None).await
    }

    /// [`SessionService::open`] 的带进度版本：SSH 连接各阶段（dial/handshake/
    /// auth/pty/shell）完成时经 `progress` 通道发出 [`ConnectProgressMark`]；
    /// `progress: None` 或接收端被丢弃时进度就地丢弃，连接行为不变。
    /// Local（ConPTY）会话无阶段可报，不发任何进度。
    pub async fn open_with_progress(
        &self,
        kind: SessionKind,
        progress: Option<mpsc::Sender<ConnectProgressMark>>,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        self.open_with(kind, progress, None).await
    }

    /// 三参入口（Round 10）：SSH 首连指纹确认经 `hostkey` 回报上层（确认答复
    /// 为异步回调返回）；已建立后同通道回传指纹（needs_confirm=false）供图签
    /// 展示。`hostkey=None` 时沿用 TOFU 自动信任（测试/旧路径）。
    pub async fn open_with(
        &self,
        kind: SessionKind,
        progress: Option<mpsc::Sender<ConnectProgressMark>>,
        hostkey: Option<HostKeyReporter>,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        match kind {
            SessionKind::Local { shell } => self.open_local(shell).await,
            SessionKind::Ssh { bookmark_id } => self.open_ssh(bookmark_id, progress, hostkey).await,
        }
    }

    /// 向会话写入输入字节。会话不存在时返回 [`AppError::SessionNotFound`]。
    pub async fn write(&self, id: SessionId, data: Vec<u8>) -> Result<(), AppError> {
        let io = self.get(id)?;
        match &io.kind {
            SessionIoKind::Local(local) => {
                // 阻塞写放独立线程池，避免占住异步执行器。
                let writer = Arc::clone(&local.writer);
                tokio::task::spawn_blocking(move || {
                    let mut guard = writer.lock().expect("pty writer lock poisoned");
                    let w = guard.as_mut().ok_or_else(|| {
                        std::io::Error::new(std::io::ErrorKind::BrokenPipe, "pty writer unavailable")
                    })?;
                    w.write_all(&data)?;
                    w.flush()
                })
                .await
                .map_err(|e| AppError::Pty(format!("pty writer task failed: {e}")))?
                .map_err(AppError::from)
            }
            SessionIoKind::Ssh(ssh) => {
                ssh.write
                    .data(&data[..])
                    .await
                    .map_err(|e| AppError::Ssh(e.to_string()))
            }
        }
    }

    /// 在当前 SSH 会话上打开一条新的 SFTP 子系统通道（M2a Task 4）。
    ///
    /// 每次调用建立独立 SFTP 会话，调用方独占使用（浏览命令与传输执行互不
    /// 共享句柄）；底层 SSH 连接与会话同生灭，会话关闭后调用返回错误。
    /// 本地 PTY 会话没有 SFTP 能力，以错误拒绝。
    pub async fn sftp(&self, id: SessionId) -> Result<SftpSession, AppError> {
        let io = self.get(id)?;
        let SessionIoKind::Ssh(ssh) = &io.kind else {
            return Err(AppError::Ssh(format!("session {id} is not an ssh session")));
        };
        ssh.session
            .lock()
            .await
            .sftp()
            .await
            .map_err(|e| AppError::Ssh(e.to_string()))
    }

    /// 放行会话的输出闸门：attach 前产生的输出事件按序冲刷给已注册的
    /// 监听方，此后实时转发。会话不存在时为无操作（幂等）。
    pub fn attach(&self, id: SessionId) {
        if let Some(io) = self
            .sessions
            .lock()
            .expect("session map poisoned")
            .get(&id)
        {
            let _ = io.gate_tx.send(true);
        }
    }

    /// 调整会话终端尺寸（cols × rows）。会话不存在时返回
    /// [`AppError::SessionNotFound`]。
    pub async fn resize(&self, id: SessionId, cols: u16, rows: u16) -> Result<(), AppError> {
        let io = self.get(id)?;
        match &io.kind {
            SessionIoKind::Local(local) => {
                let guard = local.master.lock().expect("pty master lock poisoned");
                let master = guard
                    .as_ref()
                    .ok_or_else(|| AppError::Pty("pty master closed (session ended)".into()))?;
                master
                    .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                    .map_err(|e| AppError::Pty(e.to_string()))
            }
            SessionIoKind::Ssh(ssh) => ssh
                .write
                .window_change(u32::from(cols), u32::from(rows), 0, 0)
                .await
                .map_err(|e| AppError::Ssh(e.to_string())),
        }
    }

    /// 关闭会话：终止本地子进程 / 断开 SSH 连接；泵线程在读取侧收到
    /// EOF 或通道关闭后发送 `Closed` 事件收尾。幂等：会话不存在时为
    /// 无操作。
    pub async fn close(&self, id: SessionId) -> Result<(), AppError> {
        let io = self.sessions.lock().expect("session map poisoned").remove(&id);
        let Some(io) = io else { return Ok(()) };
        match &io.kind {
            SessionIoKind::Local(local) => {
                // 用独立终止句柄 kill（不与退出监视线程的 `wait` 锁竞争）；
                // 已退出的进程 kill 会失败，忽略。随后丢弃写入端；退出监视线程
                // 取走主端后读取端 EOF，泵发送 Closed。
                local.killer.lock().expect("pty killer lock poisoned").kill().ok();
                *local.writer.lock().expect("pty writer lock poisoned") = None;
                Ok(())
            }
            SessionIoKind::Ssh(ssh) => {
                let _ = ssh.write.close().await;
                ssh.session
                    .lock()
                    .await
                    .disconnect()
                    .await
                    .map_err(|e| AppError::Ssh(e.to_string()))
            }
        }
    }

    /// 按 id 取会话条目（Arc 克隆，锁不跨 await）。
    fn get(&self, id: SessionId) -> Result<Arc<SessionIo>, AppError> {
        self.sessions
            .lock()
            .expect("session map poisoned")
            .get(&id)
            .cloned()
            .ok_or(AppError::SessionNotFound(id))
    }

    /// 分配自增会话 id（从 1 起）。
    fn alloc_id(&self) -> SessionId {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// 打开本地 PTY 会话。
    async fn open_local(
        &self,
        shell: Option<String>,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize::default())
            .map_err(|e| AppError::Pty(e.to_string()))?;
        // shell 缺省走 portable-pty 的平台默认（Windows: ComSpec；Unix: $SHELL）。
        let cmd = match shell {
            Some(prog) => CommandBuilder::new(prog),
            None => CommandBuilder::new_default_prog(),
        };
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| AppError::Pty(e.to_string()))?;
        // 丢弃自身的从端句柄：从端全部关闭后主端才能感知 EOF。
        drop(pair.slave);
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| AppError::Pty(e.to_string()))?;
        let writer = pair.master.take_writer().map_err(|e| AppError::Pty(e.to_string()))?;

        let (tx, rx) = mpsc::channel::<SessionEvent>(CHANNEL_BLOCKS);
        let child = Arc::new(Mutex::new(child));
        let killer = Arc::new(Mutex::new(
            child.lock().expect("pty child lock poisoned").clone_killer(),
        ));
        let master_cell = Arc::new(Mutex::new(Some(pair.master)));

        // 退出监视线程：阻塞等待子进程退出；退出后取走并丢弃主端，读取端
        // 随之 EOF（ConPTY 下客户进程退出不会自行关闭输出管道）。
        let (status_tx, status_rx) = std::sync::mpsc::channel();
        {
            let child = Arc::clone(&child);
            let master_cell = Arc::clone(&master_cell);
            std::thread::Builder::new()
                .name("tktermial-pty-exit".into())
                .spawn(move || {
                    let status = child.lock().expect("pty child lock poisoned").wait();
                    drop(master_cell.lock().expect("pty master lock poisoned").take());
                    let _ = status_tx.send(status);
                })
                .map_err(AppError::Io)?;
        }

        // 读取线程：阻塞读 → 固定 256 KiB 分块 → 有界 mpsc（满则本线程阻塞）。
        let killer_for_pump = Arc::clone(&killer);
        let master_for_pump = Arc::clone(&master_cell);
        std::thread::Builder::new()
            .name("tktermial-pty-pump".into())
            .spawn(move || pump_local(reader, tx, killer_for_pump, master_for_pump, status_rx))
            .map_err(AppError::Io)?;

        // 输出闸门：attach 前缓冲（ConPTY 启动探测早于前端监听注册），attach
        // 后按序冲刷并实时转发。
        let (gate_tx, gate_rx) = watch::channel(false);
        let (tx_out, rx_out) = mpsc::channel(CHANNEL_BLOCKS);
        tokio::spawn(forward_until_attach(rx, tx_out, gate_rx));

        let id = self.alloc_id();
        self.sessions.lock().expect("session map poisoned").insert(
            id,
            Arc::new(SessionIo {
                kind: SessionIoKind::Local(LocalIo {
                    master: master_cell,
                    killer,
                    writer: Arc::new(Mutex::new(Some(writer))),
                }),
                gate_tx,
            }),
        );
        Ok((id, rx_out))
    }

    /// 打开 SSH 会话：书签 → 凭证 → 连接（分阶段上报）→ shell 通道，汇入同一
    /// 事件管线。
    async fn open_ssh(
        &self,
        bookmark_id: Uuid,
        progress: Option<mpsc::Sender<ConnectProgressMark>>,
        hostkey: Option<HostKeyReporter>,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        let bookmark = self
            .bookmarks
            .list()
            .into_iter()
            .find(|b| b.id == bookmark_id)
            .ok_or(AppError::BookmarkNotFound(bookmark_id))?;
        let credential_id = bookmark.credential_id.ok_or(AppError::NoCredential(bookmark_id))?;
        let kind = self
            .credentials
            .secret(credential_id)
            .map_err(|e| AppError::Store(e.to_string()))?;
        let auth = SshAuth::try_from(&kind).map_err(|e| AppError::Ssh(e.to_string()))?;
        let cfg_host = bookmark.host.clone();
        let cfg_port = bookmark.port;
        let cfg = SshConfig {
            host: bookmark.host,
            port: bookmark.port,
            username: bookmark.username,
            auth,
        };
        // Round 10/S3：首连/变更确认接线——有 reporter 时用 prompted 策略
        // （弹确认框等待用户答复；首连拒绝不写 known_hosts，变更接受由 core
        // 以 CAS 更新记录）。无 reporter 仅限会话服务直接调用/自动化测试，
        // 沿用 TOFU 自动信任；交互命令层（commands::session_open）已禁止
        // 无 reporter 的 SSH 开放（S0 承接）。
        // 变更类别由 core 的 HostKeyPromptInfo.stored 判定（Some=已记录指纹
        // 与出示值不一致）。CAS 成功的结果日志由 core 在 replace 成功处直接
        // 记录（认证之前），本层不再以连接成功作为审计前提（E2）。
        let confirm = match &hostkey {
            Some(reporter) => {
                let reporter = Arc::clone(reporter);
                let prompt: tk_core::ssh::HostKeyPrompt =
                    Box::new(move |info: tk_core::ssh::HostKeyPromptInfo| {
                        let reporter = Arc::clone(&reporter);
                        // 变更检测/首连确认的审计线索（指纹值非秘密，含时间）。
                        log::info!(
                            "hostkey_prompt host={} port={} kind={} stored={} presented={} at_unix_ms={}",
                            info.host,
                            info.port,
                            if info.stored.is_some() { "changed" } else { "first" },
                            info.stored.as_deref().unwrap_or("-"),
                            info.presented,
                            now_epoch_millis()
                        );
                        let kind = if info.stored.is_some() {
                            HostKeyPromptKind::Changed
                        } else {
                            HostKeyPromptKind::First
                        };
                        let stored_fingerprint = info.stored.clone();
                        Box::pin(async move {
                            reporter(HostKeyInfo {
                                host: info.host,
                                port: info.port,
                                fingerprint: info.presented,
                                needs_confirm: true,
                                kind,
                                stored_fingerprint,
                            })
                            .await
                        })
                    });
                HostKeyConfirm::prompted(&self.known_hosts, prompt)
            }
            None => HostKeyConfirm::auto(&self.known_hosts),
        };
        // 阶段回调：core 连接推进时逐阶段发出 (阶段名, 毫秒)。接收端被丢弃
        // （调用方未取进度）时发送失败，就地忽略——连接行为不受影响。
        let on_stage: ConnectProgress = Arc::new(move |stage: ConnectStage, ms: u64| {
            if let Some(progress) = &progress {
                let _ = progress.try_send(ConnectProgressMark {
                    stage: stage.as_str().to_owned(),
                    ms,
                });
            }
        });
        let mut session = SshSession::connect_with_progress(cfg, confirm, Some(&on_stage))
            .await
            .map_err(|e| {
                log_hostkey_outcome(&cfg_host, cfg_port, &e);
                AppError::Ssh(e.to_string())
            })?;
        // 变更确认接受后的“记录已替换”审计由 core 在 CAS 成功时写（E2）。
        let channel = session
            .shell_channel_with_progress(Some(&on_stage))
            .await
            .map_err(|e| AppError::Ssh(e.to_string()))?;
        // Round 10：已建立态回传指纹（needs_confirm=false，图签"指纹"格显示；
        // known_hosts 已在握手校验时记录/匹配）。kind 仅确认弹窗有语义，
        // 展示回报固定为 first 且不触发确认。
        if let Some(reporter) = &hostkey
            && let Ok(Some(fingerprint)) =
                tk_core::ssh::KnownHosts::new(&self.known_hosts).lookup(&cfg_host, cfg_port)
        {
            reporter(HostKeyInfo {
                host: cfg_host.clone(),
                port: cfg_port,
                fingerprint,
                needs_confirm: false,
                kind: HostKeyPromptKind::First,
                stored_fingerprint: None,
            })
            .await;
        }
        // Round 9：SSH 会话进入已建立态 → 戳记书签"上次连接"落盘（本地会话
        // 不调用；失败路径自然不写）。落盘失败仅记录，不影响会话建立。
        if let Err(e) = mark_bookmark_connected(&self.bookmarks, bookmark_id) {
            log::warn!("mark bookmark last_connected_at failed: {e}");
        }
        let (read_half, write_half) = channel.split();

        let (tx, rx) = mpsc::channel::<SessionEvent>(CHANNEL_BLOCKS);
        tokio::spawn(pump_ssh(read_half, tx));

        // 输出闸门：与 Local 同一语义（attach 前缓冲、attach 后放行）。
        let (gate_tx, gate_rx) = watch::channel(false);
        let (tx_out, rx_out) = mpsc::channel(CHANNEL_BLOCKS);
        tokio::spawn(forward_until_attach(rx, tx_out, gate_rx));

        let id = self.alloc_id();
        self.sessions.lock().expect("session map poisoned").insert(
            id,
            Arc::new(SessionIo {
                kind: SessionIoKind::Ssh(SshIo {
                    write: write_half,
                    session: tokio::sync::Mutex::new(session),
                }),
                gate_tx,
            }),
        );
        Ok((id, rx_out))
    }
}

/// 信任边界失败的结果审计（连接失败路径）：确认拒绝/变更未信任/CAS 冲突/
/// 写失败/超时各自一条结构化日志；成功路径不在此记录。指纹值非秘密。
fn log_hostkey_outcome(host: &str, port: u16, error: &tk_core::ssh::SshError) {
    let at = now_epoch_millis();
    match error {
        tk_core::ssh::SshError::HostKeyRejected => {
            log::info!("hostkey_rejected host={host} port={port} at_unix_ms={at}");
        }
        tk_core::ssh::SshError::HostKeyChanged { stored, presented } => {
            log::warn!(
                "hostkey_changed_untrusted host={host} port={port} stored={stored} presented={presented} at_unix_ms={at}"
            );
        }
        tk_core::ssh::SshError::HostKeyRecordConflict => {
            log::warn!("hostkey_record_conflict host={host} port={port} at_unix_ms={at}");
        }
        tk_core::ssh::SshError::HostKeyWriteFailed(detail) => {
            log::warn!(
                "hostkey_write_failed host={host} port={port} detail={detail} at_unix_ms={at}"
            );
        }
        tk_core::ssh::SshError::HostKeyPromptTimeout => {
            log::info!("hostkey_prompt_timeout host={host} port={port} at_unix_ms={at}");
        }
        _ => {}
    }
}

/// 会话进入已建立态时戳记书签"上次连接"（Round 9：记录时刻 = 进入已建立态；
/// 失败不写；同时为 M2"最近"虚拟组的依赖字段）。落盘失败上抛由调用方降级。
///
/// R1 C1：只更新时间戳（`BookmarkStore::touch_last_connected`），不重写整条
/// 书签——并发凭证删除正在解除引用时，戳记不会把旧 `credential_id` 写回。
pub(crate) fn mark_bookmark_connected(
    bookmarks: &BookmarkStore,
    bookmark_id: Uuid,
) -> Result<(), AppError> {
    let updated = bookmarks
        .touch_last_connected(bookmark_id, now_epoch_secs())
        .map_err(|e| AppError::Store(e.to_string()))?;
    if !updated {
        return Err(AppError::BookmarkNotFound(bookmark_id));
    }
    Ok(())
}

/// 当前 epoch 秒（时钟回拨等异常回退 0）。
fn now_epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 当前 epoch 毫秒（审计日志用；时钟异常回退 0）。
fn now_epoch_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// attach 前缓冲输出事件、attach 后按序冲刷并实时转发。
///
/// ConPTY 启动即发 DSR 光标查询（`\x1b[6n`）并等待终端应答后才渲染；该探测
/// 在 `session_open` 返回后数毫秒内到达，早于前端事件监听注册——直接转发会
/// 使首批字节（含 DSR）丢失，ConPTY 因等不到应答而永久停滞。前端注册完
/// 监听后调用 `attach`，缓冲事件按序冲刷，随后实时转发（字节不丢、顺序不变）。
/// 缓冲达上限（与既有背压窗口一致）后暂停消费泵通道，泵侧自然阻塞，不丢字节。
async fn forward_until_attach(
    mut rx: mpsc::Receiver<SessionEvent>,
    tx: mpsc::Sender<SessionEvent>,
    mut gate: watch::Receiver<bool>,
) {
    let mut buffered: Vec<SessionEvent> = Vec::new();
    loop {
        if *gate.borrow_and_update() {
            for event in std::mem::take(&mut buffered) {
                if tx.send(event).await.is_err() {
                    return; // 接收端已丢弃
                }
            }
            match rx.recv().await {
                Some(event) => {
                    if tx.send(event).await.is_err() {
                        return;
                    }
                }
                None => break,
            }
        } else {
            tokio::select! {
                biased;
                changed = gate.changed() => {
                    if changed.is_err() {
                        // 闸门随会话条目移除而丢弃（已 close 且从未 attach）：
                        // 缓冲与后续事件均无处投递，直接收尾。
                        break;
                    }
                }
                event = rx.recv(), if buffered.len() < CHANNEL_BLOCKS => {
                    match event {
                        Some(event) => buffered.push(event),
                        None => break, // 泵已结束且未 attach：缓冲随转发器丢弃
                    }
                }
            }
        }
    }
}

/// 本地会话泵：阻塞读取 → 固定 256 KiB 分块推入有界 mpsc；EOF/读错误后经
/// 退出监视线程取子进程退出码，恰好发送一次 `Closed`。接收端被丢弃时直接
/// 退出。读取端异常中断（子进程仍在运行）时先终止子进程再收退出码。
fn pump_local(
    mut reader: Box<dyn Read + Send>,
    tx: mpsc::Sender<SessionEvent>,
    killer: Arc<Mutex<Box<dyn portable_pty::ChildKiller + Send + Sync>>>,
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    status_rx: std::sync::mpsc::Receiver<std::io::Result<portable_pty::ExitStatus>>,
) {
    let mut buf = vec![0u8; OUTPUT_CHUNK_MAX];
    let mut read_error: Option<std::io::Error> = None;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if tx.blocking_send(SessionEvent::Output(buf[..n].to_vec())).is_err() {
                    // 接收端已丢弃：无处投递，直接退出。
                    return;
                }
            }
            Err(e) => {
                read_error = Some(e);
                break;
            }
        }
    }
    // 读取端先于子进程退出中断（如 master 被外部提前丢弃）：用独立终止句柄
    // 终止子进程（不碰退出监视线程持有的子进程锁，避免与 wait 死锁），让
    // 监视线程完成并交出退出码。
    if read_error.is_some() {
        if let Some(m) = master.lock().expect("pty master lock poisoned").take() {
            drop(m);
        }
        killer.lock().expect("pty killer lock poisoned").kill().ok();
    }
    let exit_code = status_rx.recv().ok().and_then(|status| status.ok()).map(|s| s.exit_code());
    let reason = match (read_error, exit_code) {
        (Some(e), Some(code)) => format!("pty read error: {e}; process exited with code {code}"),
        (Some(e), None) => format!("pty read error: {e}; process exited"),
        (None, Some(code)) => format!("process exited with code {code}"),
        (None, None) => "process exited".to_string(),
    };
    let _ = tx.blocking_send(SessionEvent::Closed(reason));
}

/// SSH 会话泵：通道消息 → 同一事件管线；`ExitStatus` 记录退出码，EOF/Close
/// 结束读取并恰好发送一次 `Closed`。通道满时 `send().await` 暂停读取
/// （SSH 流控窗口自然限流，不丢字节）。
async fn pump_ssh(mut read_half: SshChannelReadHalf, tx: mpsc::Sender<SessionEvent>) {
    let mut exit_code: Option<u32> = None;
    loop {
        match read_half.wait().await {
            Some(ChannelMsg::Data { data }) => {
                if tx.send(SessionEvent::Output(data.to_vec())).await.is_err() {
                    return;
                }
            }
            // stderr（ext=1）并入输出流，终端渲染需要。
            Some(ChannelMsg::ExtendedData { data, .. }) => {
                if tx.send(SessionEvent::Output(data.to_vec())).await.is_err() {
                    return;
                }
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => exit_code = Some(exit_status),
            Some(ChannelMsg::Eof) => {}
            Some(ChannelMsg::Close) => break,
            Some(_) => {}
            None => break,
        }
    }
    let reason = match exit_code {
        Some(code) => format!("remote process exited with code {code}"),
        None => "remote channel closed".to_string(),
    };
    let _ = tx.send(SessionEvent::Closed(reason)).await;
}

// —— 主机指纹事件载荷测试（S3） ——

#[cfg(test)]
mod hostkey_payload_tests {
    use super::{HostKeyInfo, HostKeyPromptKind};

    /// 事件契约：kind（first|changed）与 stored_fingerprint 进入载荷；
    /// 首连 stored 缺省时不输出（serde default 语义）。
    #[test]
    fn hostkey_info_serializes_kind_and_stored_fingerprint() {
        let changed = HostKeyInfo {
            host: "db-01".into(),
            port: 2222,
            fingerprint: "SHA256:presented".into(),
            needs_confirm: true,
            kind: HostKeyPromptKind::Changed,
            stored_fingerprint: Some("SHA256:stored".into()),
        };
        let json = serde_json::to_value(&changed).expect("serialize changed");
        assert_eq!(json["kind"], "changed");
        assert_eq!(json["stored_fingerprint"], "SHA256:stored");
        assert_eq!(json["fingerprint"], "SHA256:presented");
        assert_eq!(json["needs_confirm"], true);

        let first = HostKeyInfo {
            host: "db-01".into(),
            port: 2222,
            fingerprint: "SHA256:presented".into(),
            needs_confirm: true,
            kind: HostKeyPromptKind::First,
            stored_fingerprint: None,
        };
        let json = serde_json::to_value(&first).expect("serialize first");
        assert_eq!(json["kind"], "first");
        assert!(
            json.get("stored_fingerprint").is_none(),
            "first-connect payload omits stored fingerprint"
        );
    }

    /// E1：载荷缺 `kind` 时反序列化默认 `First`；显式 changed 正常解析。
    /// UI 侧另有 stored_fingerprint 非空兜底，二者共同防止变更提示降级为
    /// 可直接接受的首连形态。
    #[test]
    fn hostkey_info_defaults_kind_to_first_when_absent() {
        let json = serde_json::json!({
            "host": "db-01",
            "port": 2222,
            "fingerprint": "SHA256:presented",
            "needs_confirm": true
        });
        let info: HostKeyInfo = serde_json::from_value(json).expect("missing kind deserializes");
        assert_eq!(info.kind, HostKeyPromptKind::First);
        assert_eq!(info.stored_fingerprint, None);

        let json = serde_json::json!({
            "host": "db-01",
            "port": 2222,
            "fingerprint": "SHA256:presented",
            "needs_confirm": true,
            "kind": "changed",
            "stored_fingerprint": "SHA256:stored"
        });
        let info: HostKeyInfo = serde_json::from_value(json).expect("changed deserializes");
        assert_eq!(info.kind, HostKeyPromptKind::Changed);
        assert_eq!(info.stored_fingerprint.as_deref(), Some("SHA256:stored"));
    }
}

// —— 上次连接戳记测试（Round 9） ——

#[cfg(test)]
mod last_connected_tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_store(label: &str) -> (BookmarkStore, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-lastconn-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let store = BookmarkStore::load(&dir.join("bookmarks.json")).expect("load store");
        (store, dir)
    }

    fn sample(id: Uuid) -> tk_core::model::Bookmark {
        tk_core::model::Bookmark {
            id,
            name: String::from("h"),
            group_id: None,
            host: String::from("192.168.8.111"),
            port: 22,
            username: String::from("root"),
            credential_id: None,
            color: None,
            favorite: false,
            last_connected_at: None,
        }
    }

    /// 已建立态戳记：last_connected_at 填为当前 epoch 秒并落盘。
    #[test]
    fn mark_connected_persists_epoch_seconds() {
        let (store, dir) = temp_store("mark");
        let id = Uuid::new_v4();
        store.upsert(sample(id)).expect("upsert");
        let before = now_epoch_secs();
        mark_bookmark_connected(&store, id).expect("mark");
        let saved = store
            .list()
            .into_iter()
            .find(|b| b.id == id)
            .expect("bookmark present")
            .last_connected_at
            .expect("last_connected_at set");
        assert!(saved >= before, "timestamp is now-or-later");
        // 落盘复查（重新加载 store 文件）。
        let reloaded = BookmarkStore::load(&dir.join("bookmarks.json")).expect("reload");
        let from_disk = reloaded.list()[0].last_connected_at.expect("persisted");
        assert_eq!(from_disk, saved, "timestamp persisted to disk");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 未知书签：上抛 BookmarkNotFound 且不产生写入。
    #[test]
    fn mark_unknown_bookmark_errors_without_write() {
        let (store, dir) = temp_store("unknown");
        let err = mark_bookmark_connected(&store, Uuid::new_v4()).expect_err("must fail");
        assert!(matches!(err, AppError::BookmarkNotFound(_)), "got {err}");
        assert!(store.list().is_empty(), "no rows written");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
