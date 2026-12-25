//! 会话日志运行时托管服务（M3 B6）。
//!
//! 关键约束：
//! - 零新增第三方依赖；全部路径/重解析点/配额/流式 ANSI 剥离复用 `tk_core::{fs_guard, session_log}`。
//! - 旁路投递：`try_enqueue_output` 使用有界 `std::sync::mpsc::sync_channel(256)` 与 `try_send`，
//!   绝不阻塞 PTY 读取与 `emit_gate`。
//! - 原子一次性转移：每份日志共享 `stop_once: Arc<AtomicBool>`，确保背压溢满、写盘错误、
//!   满额停记、手动停止、会话关闭、锁库联动中仅首次触发清理与单次 `session-log://status` 事件。
//! - 强制排空关句柄：`stop_session` / `stop_all` 通过 `watch::Receiver` 等待写盘线程完成
//!   `stripper.finish()` + `flush()` + `sync_all()` + `drop(writer)` 后才返回（保证 Windows
//!   文件句柄在返回瞬间已释放）。
//! - 锁屏隔离：全部 `session-log://status` 发射前均动态校验 `!locked_flag.load(Ordering::Acquire)`。
//! - 锁序纪律：`SessionLogService::inner` 仅为同步短锁，严禁跨 `.await` 或阻塞 I/O 持有。

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
pub use tk_core::highlight::HighlightLoadState;
use tk_core::fs_guard::{self, FsGuardError};
use tk_core::session_log::{
    CAP_NOTICE_PLAIN, SESSION_LOG_DIR_NAME, SESSION_LOG_MAX_BYTES, SessionLogError as CoreLogError,
    SessionLogFormat, StreamingAnsiStripper, apply_log_quota_plain, apply_log_quota_raw,
    can_fit_cap_notice_plain, default_log_file_name, validate_custom_log_path,
    validate_log_delete_file_name,
};
use tokio::sync::watch;

use crate::session::SessionId;

/// 后台会话日志状态变更事件名。
pub const SESSION_LOG_STATUS_EVENT: &str = "session-log://status";
/// 旁路有界通道容量（帧数）。
pub const SESSION_LOG_CHANNEL_CAPACITY: usize = 256;
/// 周期 flush 累计字节阈值（64 KiB）。
pub const SESSION_LOG_FLUSH_INTERVAL_BYTES: usize = 64 * 1024;
/// 周期 flush 最大时间间隔（500 ms）。
pub const SESSION_LOG_FLUSH_INTERVAL: Duration = Duration::from_millis(500);

/// 会话日志运行状态（前后端统一 `snake_case`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionLogState {
    Idle,
    Active,
    Stopped,
    StoppedCapReached,
    StoppedError,
}

/// 会话日志结构化错误码（前后端统一 `snake_case`，零路径/OS 原文泄漏）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionLogErrorCode {
    AppLocked,
    AlreadyActive,
    InvalidPath,
    AlreadyExists,
    NotFound,
    InUse,
    ReparsePoint,
    BackpressureOverflow,
    Io,
    Unavailable,
}

/// 会话日志结构化错误载荷（`{ "code": "<snake_case>" }`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogError {
    pub code: SessionLogErrorCode,
}

impl SessionLogError {
    pub const fn new(code: SessionLogErrorCode) -> Self {
        Self { code }
    }

    pub const fn app_locked() -> Self {
        Self::new(SessionLogErrorCode::AppLocked)
    }
}

impl From<CoreLogError> for SessionLogError {
    fn from(err: CoreLogError) -> Self {
        let code = match err {
            CoreLogError::InvalidPath | CoreLogError::InvalidFileName => {
                SessionLogErrorCode::InvalidPath
            }
            CoreLogError::ReparsePoint => SessionLogErrorCode::ReparsePoint,
            CoreLogError::AlreadyExists => SessionLogErrorCode::AlreadyExists,
            CoreLogError::NotFound => SessionLogErrorCode::NotFound,
            CoreLogError::NotFile | CoreLogError::NotDir | CoreLogError::Io => {
                SessionLogErrorCode::Io
            }
        };
        Self::new(code)
    }
}

/// 会话日志状态 DTO（`camelCase`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogStatusDto {
    pub session_id: SessionId,
    pub state: SessionLogState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<SessionLogFormat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub bytes_written: u64,
    pub max_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<SessionLogErrorCode>,
}

impl SessionLogStatusDto {
    pub fn idle(session_id: SessionId, max_bytes: u64) -> Self {
        Self {
            session_id,
            state: SessionLogState::Idle,
            format: None,
            file_name: None,
            path: None,
            bytes_written: 0,
            max_bytes,
            error: None,
        }
    }
}

/// 默认日志目录内单个文件元数据 DTO。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogFileDto {
    pub file_name: String,
    pub path: String,
    pub size_bytes: u64,
    pub modified_at_ms: u64,
    pub active: bool,
}

/// `session_log_list` 返回载荷。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogListDto {
    pub dir_path: String,
    pub files: Vec<SessionLogFileDto>,
}

/// 状态事件发射回调（生产为 `app.emit("session-log://status", ...)`，测试可注入捕获器）。
pub type SessionLogStatusEmitter = Arc<dyn Fn(SessionLogStatusDto) + Send + Sync>;

struct EntryShared {
    bytes_written: AtomicU64,
    state: Mutex<(SessionLogState, Option<SessionLogErrorCode>)>,
}

impl EntryShared {
    fn new(initial: SessionLogState) -> Self {
        Self {
            bytes_written: AtomicU64::new(0),
            state: Mutex::new((initial, None)),
        }
    }

    fn set_state(&self, state: SessionLogState, error: Option<SessionLogErrorCode>) {
        *self.state.lock().expect("entry shared state poisoned") = (state, error);
    }

    fn snapshot_state(&self) -> (SessionLogState, Option<SessionLogErrorCode>) {
        *self.state.lock().expect("entry shared state poisoned")
    }
}

struct ActiveLogEntry {
    seq: u64,
    session_id: SessionId,
    format: SessionLogFormat,
    file_name: String,
    path: PathBuf,
    max_bytes: u64,
    tx: Option<SyncSender<Vec<u8>>>,
    stop_once: Arc<AtomicBool>,
    shared: Arc<EntryShared>,
    done_rx: watch::Receiver<Option<SessionLogStatusDto>>,
}

impl ActiveLogEntry {
    fn status_dto(&self) -> SessionLogStatusDto {
        let (state, error) = self.shared.snapshot_state();
        SessionLogStatusDto {
            session_id: self.session_id,
            state,
            format: Some(self.format),
            file_name: Some(self.file_name.clone()),
            path: Some(self.path.to_string_lossy().into_owned()),
            bytes_written: self.shared.bytes_written.load(Ordering::Acquire),
            max_bytes: self.max_bytes,
            error,
        }
    }
}

struct DrainingEntry {
    session_id: SessionId,
    path: PathBuf,
    done_rx: watch::Receiver<Option<SessionLogStatusDto>>,
}

#[derive(Default)]
struct ServiceInner {
    active: HashMap<SessionId, ActiveLogEntry>,
    draining: HashMap<u64, DrainingEntry>,
    last_status: HashMap<SessionId, (u64, SessionLogStatusDto)>,
    emitter: Option<SessionLogStatusEmitter>,
}

/// 全局会话日志托管服务（每会话最多一份活跃日志）。
pub struct SessionLogService {
    log_dir: PathBuf,
    max_bytes: u64,
    locked_flag: Arc<AtomicBool>,
    next_seq: AtomicU64,
    inner: Arc<Mutex<ServiceInner>>,
}

impl SessionLogService {
    /// 以 `<app_data_dir>/session-logs` 作为默认目录构造服务（默认配额 50 MiB）。
    pub fn new(app_data_dir: &Path, locked_flag: Arc<AtomicBool>) -> Self {
        Self::with_options(
            app_data_dir.join(SESSION_LOG_DIR_NAME),
            SESSION_LOG_MAX_BYTES,
            locked_flag,
        )
    }

    /// 以指定默认目录与配额构造服务（供测试注入小配额）。
    pub fn with_options(log_dir: PathBuf, max_bytes: u64, locked_flag: Arc<AtomicBool>) -> Self {
        Self {
            log_dir,
            max_bytes,
            locked_flag,
            next_seq: AtomicU64::new(1),
            inner: Arc::new(Mutex::new(ServiceInner::default())),
        }
    }

    /// 返回默认日志目录路径。
    pub fn log_dir(&self) -> &Path {
        &self.log_dir
    }

    /// 安装状态事件发射器（Tauri setup 调用一次）。
    pub fn install_emitter(&self, emitter: SessionLogStatusEmitter) {
        self.inner
            .lock()
            .expect("session_log inner poisoned")
            .emitter = Some(emitter);
    }

    /// 受 `locked_flag.load(Ordering::Acquire)` 门控的单次状态事件发射。
    fn emit_status_if_unlocked(&self, status: SessionLogStatusDto) {
        if self.locked_flag.load(Ordering::Acquire) {
            return;
        }
        let emitter = self
            .inner
            .lock()
            .expect("session_log inner poisoned")
            .emitter
            .clone();
        if let Some(emit) = emitter {
            emit(status);
        }
    }

    /// 为指定会话开启日志落盘（默认关闭，仅用户显式触发）。
    pub fn start_session(
        &self,
        session_id: SessionId,
        label: Option<&str>,
        format: SessionLogFormat,
        custom_path: Option<&str>,
    ) -> Result<SessionLogStatusDto, SessionLogError> {
        {
            let inner = self.inner.lock().expect("session_log inner poisoned");
            if inner.active.contains_key(&session_id) {
                return Err(SessionLogError::new(SessionLogErrorCode::AlreadyActive));
            }
        }

        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let (target_path, file_name, created_default) = if let Some(raw_custom) = custom_path {
            let trimmed = raw_custom.trim();
            if trimmed.is_empty() {
                return Err(SessionLogError::new(SessionLogErrorCode::InvalidPath));
            }
            let path = PathBuf::from(trimmed);
            validate_custom_log_path(&path)?;
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| SessionLogError::new(SessionLogErrorCode::InvalidPath))?
                .to_owned();
            (path, name, false)
        } else {
            ensure_log_dir_safe(&self.log_dir)?;
            let ts = now_unix_seconds();
            let safe_label = label.unwrap_or("session");
            let name = default_log_file_name(
                safe_label,
                &ts.to_string(),
                &session_id.to_string(),
                seq,
                format,
            );
            let path = self.log_dir.join(&name);
            (path, name, true)
        };

        let file = open_new_log_file(&target_path)?;
        if created_default && let Err(err) = fs_guard::ensure_not_reparse_file(&target_path) {
            drop(file);
            let _ = std::fs::remove_file(&target_path);
            return Err(map_fs_guard_error(err));
        }

        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(SESSION_LOG_CHANNEL_CAPACITY);
        let (done_tx, done_rx) = watch::channel(None);
        let stop_once = Arc::new(AtomicBool::new(false));
        let shared = Arc::new(EntryShared::new(SessionLogState::Active));

        let entry = ActiveLogEntry {
            seq,
            session_id,
            format,
            file_name: file_name.clone(),
            path: target_path.clone(),
            max_bytes: self.max_bytes,
            tx: Some(tx),
            stop_once: Arc::clone(&stop_once),
            shared: Arc::clone(&shared),
            done_rx,
        };
        let initial_dto = entry.status_dto();

        {
            let mut inner = self.inner.lock().expect("session_log inner poisoned");
            if inner.active.contains_key(&session_id) {
                drop(entry);
                drop(file);
                let _ = std::fs::remove_file(&target_path);
                return Err(SessionLogError::new(SessionLogErrorCode::AlreadyActive));
            }
            inner.active.insert(session_id, entry);
        }

        let worker_ctx = WriterContext {
            seq,
            session_id,
            format,
            file_name,
            path: target_path,
            max_bytes: self.max_bytes,
            rx,
            stop_once,
            shared,
            inner: Arc::clone(&self.inner),
            locked_flag: Arc::clone(&self.locked_flag),
            done_tx,
        };

        std::thread::Builder::new()
            .name(format!("tk-log-{session_id}-{seq}"))
            .spawn(move || run_log_writer(file, worker_ctx))
            .map_err(|_| {
                let mut inner = self.inner.lock().expect("session_log inner poisoned");
                if let Some(removed) = inner.active.remove(&session_id) {
                    if removed.seq == seq {
                        let _ = std::fs::remove_file(&removed.path);
                    } else {
                        inner.active.insert(session_id, removed);
                    }
                }
                SessionLogError::new(SessionLogErrorCode::Io)
            })?;

        self.emit_status_if_unlocked(initial_dto.clone());
        Ok(initial_dto)
    }

    /// 绝不阻塞的旁路输出投递（供 `spawn_emitter` 在 `emit_gate` 锁外调用）。
    ///
    /// 遇背压溢满（`TrySendError::Full`）时以 `AtomicBool::compare_exchange` 一次性原子转移：
    /// 标记 `backpressure_overflow`、立即移出 `active` map 并丢弃 `tx`（释放后续重开占位与句柄）、
    /// 单次发射受 `locked_flag` 门控的 `session-log://status` 事件。
    pub fn try_enqueue_output(&self, session_id: SessionId, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let overflow_notice = {
            let mut inner = self.inner.lock().expect("session_log inner poisoned");
            let Some(entry) = inner.active.get(&session_id) else {
                return;
            };
            let Some(tx) = entry.tx.as_ref() else {
                return;
            };
            match tx.try_send(bytes.to_vec()) {
                Ok(()) => None,
                Err(TrySendError::Disconnected(_)) => {
                    // 写线程已自主结束（满额/写盘错误），不覆盖其终态原因。
                    None
                }
                Err(TrySendError::Full(_)) => {
                    let won = entry
                        .stop_once
                        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                        .is_ok();
                    if !won {
                        None
                    } else {
                        let mut removed = inner.active.remove(&session_id).expect("entry exists");
                        removed
                            .shared
                            .set_state(SessionLogState::StoppedError, Some(SessionLogErrorCode::BackpressureOverflow));
                        // 丢弃发送端，触发写线程立即排空已入队数据并关句柄。
                        removed.tx.take();
                        let dto = removed.status_dto();
                        inner
                            .last_status
                            .insert(session_id, (removed.seq, dto.clone()));
                        inner.draining.insert(
                            removed.seq,
                            DrainingEntry {
                                session_id: removed.session_id,
                                path: removed.path,
                                done_rx: removed.done_rx,
                            },
                        );
                        Some(dto)
                    }
                }
            }
        };

        if let Some(dto) = overflow_notice {
            self.emit_status_if_unlocked(dto);
        }
    }

    /// 停止指定会话日志并**强制等待写盘线程完成 `finish()` + `flush()` + `sync_all()` + 关句柄**。
    pub async fn stop_session(&self, session_id: SessionId) -> SessionLogStatusDto {
        let (waiters, emit_dto) = {
            let mut inner = self.inner.lock().expect("session_log inner poisoned");
            let mut waiters = Vec::new();
            let mut emit_dto = None;

            for drain in inner.draining.values() {
                if drain.session_id == session_id {
                    waiters.push(drain.done_rx.clone());
                }
            }

            if let Some(mut entry) = inner.active.remove(&session_id) {
                let won = entry
                    .stop_once
                    .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok();
                if won {
                    entry.shared.set_state(SessionLogState::Stopped, None);
                }
                entry.tx.take();
                let dto = entry.status_dto();
                if won {
                    emit_dto = Some(dto.clone());
                }
                inner.last_status.insert(session_id, (entry.seq, dto));
                inner.draining.insert(
                    entry.seq,
                    DrainingEntry {
                        session_id: entry.session_id,
                        path: entry.path,
                        done_rx: entry.done_rx.clone(),
                    },
                );
                waiters.push(entry.done_rx);
            }
            (waiters, emit_dto)
        };

        if let Some(dto) = emit_dto {
            self.emit_status_if_unlocked(dto);
        }

        let mut last_finished = None;
        for rx in waiters {
            if let Some(status) = wait_for_drain(rx).await {
                last_finished = Some(status);
            }
        }

        if let Some(status) = last_finished {
            return status;
        }
        self.status(session_id)
    }

    /// 停止并强制排空全部活跃及排空中会话日志（锁库联动 teardown 使用）。
    pub async fn stop_all(&self) {
        let (waiters, emit_dtos) = {
            let mut inner = self.inner.lock().expect("session_log inner poisoned");
            let mut waiters = Vec::new();
            let mut emit_dtos = Vec::new();

            for drain in inner.draining.values() {
                waiters.push(drain.done_rx.clone());
            }

            let active_entries: Vec<ActiveLogEntry> =
                inner.active.drain().map(|(_, entry)| entry).collect();
            for mut entry in active_entries {
                let won = entry
                    .stop_once
                    .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok();
                if won {
                    entry.shared.set_state(SessionLogState::Stopped, None);
                }
                entry.tx.take();
                let dto = entry.status_dto();
                if won {
                    emit_dtos.push(dto.clone());
                }
                inner
                    .last_status
                    .insert(entry.session_id, (entry.seq, dto));
                inner.draining.insert(
                    entry.seq,
                    DrainingEntry {
                        session_id: entry.session_id,
                        path: entry.path,
                        done_rx: entry.done_rx.clone(),
                    },
                );
                waiters.push(entry.done_rx);
            }
            (waiters, emit_dtos)
        };

        for dto in emit_dtos {
            self.emit_status_if_unlocked(dto);
        }
        for rx in waiters {
            let _ = wait_for_drain(rx).await;
        }
    }

    /// 查询指定会话的当前或最近一次日志状态。
    pub fn status(&self, session_id: SessionId) -> SessionLogStatusDto {
        let inner = self.inner.lock().expect("session_log inner poisoned");
        if let Some(entry) = inner.active.get(&session_id) {
            return entry.status_dto();
        }
        if let Some((_, status)) = inner.last_status.get(&session_id) {
            return status.clone();
        }
        SessionLogStatusDto::idle(session_id, self.max_bytes)
    }

    /// 列出默认目录内所有普通日志文件（若目录不存在先 `create_dir_all`，自动跳过 symlink/reparse）。
    pub fn list_files(&self) -> Result<SessionLogListDto, SessionLogError> {
        ensure_log_dir_safe(&self.log_dir)?;

        let active_paths: Vec<PathBuf> = {
            let inner = self.inner.lock().expect("session_log inner poisoned");
            inner
                .active
                .values()
                .map(|e| e.path.clone())
                .chain(inner.draining.values().map(|d| d.path.clone()))
                .collect()
        };

        let mut files = Vec::new();
        let read_dir =
            std::fs::read_dir(&self.log_dir).map_err(|_| SessionLogError::new(SessionLogErrorCode::Io))?;
        for entry in read_dir {
            let Ok(entry) = entry else {
                continue;
            };
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if fs_guard::is_reparse_point(&meta) || !meta.is_file() {
                continue;
            }
            let file_name = entry.file_name().to_string_lossy().into_owned();
            let modified_at_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let active = active_paths.iter().any(|p| log_paths_match(p, &path));
            files.push(SessionLogFileDto {
                file_name,
                path: path.to_string_lossy().into_owned(),
                size_bytes: meta.len(),
                modified_at_ms,
                active,
            });
        }

        files.sort_by(|a, b| {
            b.modified_at_ms
                .cmp(&a.modified_at_ms)
                .then_with(|| a.file_name.cmp(&b.file_name))
        });

        Ok(SessionLogListDto {
            dir_path: self.log_dir.to_string_lossy().into_owned(),
            files,
        })
    }

    /// 删除默认目录内的单段普通日志文件（拒绝穿越、保留名、symlink/reparse 与活跃占用）。
    pub fn delete_file(&self, file_name: &str) -> Result<(), SessionLogError> {
        validate_log_delete_file_name(file_name)?;
        match std::fs::symlink_metadata(&self.log_dir) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(SessionLogError::new(SessionLogErrorCode::NotFound));
            }
            Err(_) => return Err(SessionLogError::new(SessionLogErrorCode::Io)),
            Ok(meta) if fs_guard::is_reparse_point(&meta) => {
                return Err(SessionLogError::new(SessionLogErrorCode::ReparsePoint));
            }
            Ok(meta) if !meta.is_dir() => {
                return Err(SessionLogError::new(SessionLogErrorCode::InvalidPath));
            }
            Ok(_) => {}
        }
        fs_guard::ensure_no_reparse_ancestors(&self.log_dir).map_err(map_fs_guard_error)?;
        let target = self.log_dir.join(file_name);

        {
            let inner = self.inner.lock().expect("session_log inner poisoned");
            let in_use = inner
                .active
                .values()
                .any(|e| log_paths_match(&e.path, &target))
                || inner
                    .draining
                    .values()
                    .any(|d| log_paths_match(&d.path, &target));
            if in_use {
                return Err(SessionLogError::new(SessionLogErrorCode::InUse));
            }
        }

        let meta = match std::fs::symlink_metadata(&target) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(SessionLogError::new(SessionLogErrorCode::NotFound));
            }
            Err(_) => return Err(SessionLogError::new(SessionLogErrorCode::Io)),
        };
        if fs_guard::is_reparse_point(&meta) {
            return Err(SessionLogError::new(SessionLogErrorCode::ReparsePoint));
        }
        if !meta.is_file() {
            return Err(SessionLogError::new(SessionLogErrorCode::InvalidPath));
        }
        std::fs::remove_file(&target).map_err(|e| match e.kind() {
            io::ErrorKind::NotFound => SessionLogError::new(SessionLogErrorCode::NotFound),
            _ => SessionLogError::new(SessionLogErrorCode::Io),
        })
    }

    #[cfg(test)]
    pub(crate) fn active_count_for_test(&self) -> usize {
        self.inner
            .lock()
            .expect("session_log inner poisoned")
            .active
            .len()
    }
}

struct WriterContext {
    seq: u64,
    session_id: SessionId,
    format: SessionLogFormat,
    file_name: String,
    path: PathBuf,
    max_bytes: u64,
    rx: mpsc::Receiver<Vec<u8>>,
    stop_once: Arc<AtomicBool>,
    shared: Arc<EntryShared>,
    inner: Arc<Mutex<ServiceInner>>,
    locked_flag: Arc<AtomicBool>,
    done_tx: watch::Sender<Option<SessionLogStatusDto>>,
}

trait LogSink: Write + Send + 'static {
    fn sync_file(&self) -> io::Result<()>;
}

impl LogSink for File {
    fn sync_file(&self) -> io::Result<()> {
        self.sync_all()
    }
}

struct WriterCleanupGuard {
    inner: Arc<Mutex<ServiceInner>>,
    session_id: SessionId,
    seq: u64,
    finished: bool,
}

impl Drop for WriterCleanupGuard {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        if let Ok(mut inner) = self.inner.lock() {
            let is_current = inner
                .active
                .get(&self.session_id)
                .is_some_and(|e| e.seq == self.seq);
            if is_current {
                inner.active.remove(&self.session_id);
            }
            inner.draining.remove(&self.seq);
        }
    }
}

fn run_log_writer<S: LogSink>(file: S, ctx: WriterContext) {
    let mut cleanup_guard = WriterCleanupGuard {
        inner: Arc::clone(&ctx.inner),
        session_id: ctx.session_id,
        seq: ctx.seq,
        finished: false,
    };
    let mut writer = BufWriter::with_capacity(SESSION_LOG_FLUSH_INTERVAL_BYTES, file);
    let mut stripper = StreamingAnsiStripper::new();
    let mut stripped_buf = Vec::with_capacity(4096);
    let mut written: u64 = 0;
    let mut unflushed_bytes: usize = 0;
    let mut cap_reached = false;
    let mut io_failed = false;

    let write_chunk = |writer: &mut BufWriter<S>,
                       bytes: &[u8],
                       written: &mut u64,
                       unflushed: &mut usize|
     -> bool {
        if bytes.is_empty() {
            return true;
        }
        if writer.write_all(bytes).is_err() {
            return false;
        }
        *written = written.saturating_add(bytes.len() as u64);
        *unflushed = unflushed.saturating_add(bytes.len());
        true
    };

    loop {
        match ctx.rx.recv_timeout(SESSION_LOG_FLUSH_INTERVAL) {
            Ok(chunk) => {
                if cap_reached || io_failed {
                    continue;
                }
                let payload = match ctx.format {
                    SessionLogFormat::Raw => chunk.as_slice(),
                    SessionLogFormat::Plain => {
                        stripped_buf.clear();
                        stripper.push(&chunk, &mut stripped_buf);
                        stripped_buf.as_slice()
                    }
                };
                if payload.is_empty() {
                    continue;
                }
                let (slice, hit_cap) = match ctx.format {
                    SessionLogFormat::Plain => apply_log_quota_plain(written, ctx.max_bytes, payload),
                    SessionLogFormat::Raw => apply_log_quota_raw(written, ctx.max_bytes, payload),
                };
                if !write_chunk(&mut writer, slice, &mut written, &mut unflushed_bytes) {
                    io_failed = true;
                    break;
                }
                if hit_cap {
                    cap_reached = true;
                    break;
                }
                if unflushed_bytes >= SESSION_LOG_FLUSH_INTERVAL_BYTES {
                    if writer.flush().is_err() {
                        io_failed = true;
                        break;
                    }
                    ctx.shared.bytes_written.store(written, Ordering::Release);
                    unflushed_bytes = 0;
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                if unflushed_bytes > 0 {
                    if writer.flush().is_err() {
                        io_failed = true;
                        break;
                    }
                    ctx.shared.bytes_written.store(written, Ordering::Release);
                    unflushed_bytes = 0;
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }

    // 正常排空路径冲刷流式 UTF-8 尾字节。
    if !io_failed && !cap_reached && ctx.format == SessionLogFormat::Plain {
        stripped_buf.clear();
        stripper.finish(&mut stripped_buf);
        if !stripped_buf.is_empty() {
            let (slice, hit_cap) = apply_log_quota_plain(written, ctx.max_bytes, &stripped_buf);
            if !write_chunk(&mut writer, slice, &mut written, &mut unflushed_bytes) {
                io_failed = true;
            }
            if hit_cap {
                cap_reached = true;
            }
        }
    }

    if !io_failed
        && cap_reached
        && ctx.format == SessionLogFormat::Plain
        && can_fit_cap_notice_plain(ctx.max_bytes)
        && !write_chunk(
            &mut writer,
            CAP_NOTICE_PLAIN.as_bytes(),
            &mut written,
            &mut unflushed_bytes,
        )
    {
        io_failed = true;
    }

    // 必须完成 flush + sync_all + 关句柄（drop(writer)）后才发布终态信号。
    if writer.flush().is_err() {
        io_failed = true;
    }
    match writer.into_inner() {
        Ok(file) => {
            if file.sync_file().is_err() {
                io_failed = true;
            }
            drop(file);
        }
        Err(_) => {
            io_failed = true;
        }
    }

    if io_failed {
        log::warn!("session_log_writer io failure session_id={}", ctx.session_id);
    }

    ctx.shared.bytes_written.store(written, Ordering::Release);

    let (terminal_state, terminal_err) = if io_failed {
        (SessionLogState::StoppedError, Some(SessionLogErrorCode::Io))
    } else if cap_reached {
        (SessionLogState::StoppedCapReached, None)
    } else {
        (SessionLogState::Stopped, None)
    };

    let won_emit = ctx
        .stop_once
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok();
    if won_emit || io_failed || cap_reached {
        let (_, prev_err) = ctx.shared.snapshot_state();
        if prev_err != Some(SessionLogErrorCode::BackpressureOverflow) || io_failed {
            ctx.shared.set_state(terminal_state, terminal_err);
        }
    }

    let (final_state, final_err) = ctx.shared.snapshot_state();
    let final_dto = SessionLogStatusDto {
        session_id: ctx.session_id,
        state: final_state,
        format: Some(ctx.format),
        file_name: Some(ctx.file_name),
        path: Some(ctx.path.to_string_lossy().into_owned()),
        bytes_written: written,
        max_bytes: ctx.max_bytes,
        error: final_err,
    };

    let emitter = {
        let mut inner = ctx.inner.lock().expect("session_log inner poisoned");
        let is_current = inner
            .active
            .get(&ctx.session_id)
            .is_some_and(|e| e.seq == ctx.seq);
        if is_current {
            inner.active.remove(&ctx.session_id);
        }
        inner.draining.remove(&ctx.seq);
        let should_update_last = inner
            .last_status
            .get(&ctx.session_id)
            .is_none_or(|(last_seq, _)| ctx.seq >= *last_seq);
        if should_update_last {
            inner
                .last_status
                .insert(ctx.session_id, (ctx.seq, final_dto.clone()));
        }
        if won_emit {
            inner.emitter.clone()
        } else {
            None
        }
    };
    cleanup_guard.finished = true;

    if let Some(emit) = emitter
        && !ctx.locked_flag.load(Ordering::Acquire)
    {
        emit(final_dto.clone());
    }

    // 所有句柄已关闭、map 占位已释放后唤醒等待者。
    let _ = ctx.done_tx.send(Some(final_dto));
}

async fn wait_for_drain(mut rx: watch::Receiver<Option<SessionLogStatusDto>>) -> Option<SessionLogStatusDto> {
    if let Some(done) = rx.borrow().clone() {
        return Some(done);
    }
    while rx.changed().await.is_ok() {
        if let Some(done) = rx.borrow().clone() {
            return Some(done);
        }
    }
    rx.borrow().clone()
}

fn log_paths_match(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        // Windows 文件系统大小写不敏感：按 Unicode 小写比较避免大小写变体绕过 in_use 校验。
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn ensure_log_dir_safe(dir: &Path) -> Result<(), SessionLogError> {
    // 若目录尚不存在，先逐级核验已存在祖先目录链均无重解析点，避免沿 junction 创建目录。
    for ancestor in dir.ancestors() {
        if ancestor.parent().is_none() {
            break;
        }
        if let Ok(meta) = std::fs::symlink_metadata(ancestor) {
            if fs_guard::is_reparse_point(&meta) {
                return Err(SessionLogError::new(SessionLogErrorCode::ReparsePoint));
            }
            if !meta.is_dir() {
                return Err(SessionLogError::new(SessionLogErrorCode::InvalidPath));
            }
            fs_guard::ensure_no_reparse_ancestors(ancestor).map_err(map_fs_guard_error)?;
            break;
        }
    }
    if !dir.exists() {
        std::fs::create_dir_all(dir)
            .map_err(|_| SessionLogError::new(SessionLogErrorCode::Io))?;
    }
    fs_guard::ensure_not_reparse_dir(dir).map_err(map_fs_guard_error)?;
    fs_guard::ensure_no_reparse_ancestors(dir).map_err(map_fs_guard_error)?;
    Ok(())
}

fn open_new_log_file(path: &Path) -> Result<File, SessionLogError> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| match e.kind() {
            io::ErrorKind::AlreadyExists => {
                SessionLogError::new(SessionLogErrorCode::AlreadyExists)
            }
            io::ErrorKind::NotFound => SessionLogError::new(SessionLogErrorCode::NotFound),
            _ => SessionLogError::new(SessionLogErrorCode::Io),
        })
}

fn map_fs_guard_error(err: FsGuardError) -> SessionLogError {
    let code = match err {
        FsGuardError::ReparsePoint => SessionLogErrorCode::ReparsePoint,
        FsGuardError::NotFound => SessionLogErrorCode::NotFound,
        FsGuardError::InvalidPath | FsGuardError::NotDir | FsGuardError::NotFile => {
            SessionLogErrorCode::InvalidPath
        }
        _ => SessionLogErrorCode::Io,
    };
    SessionLogError::new(code)
}

fn now_unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn make_temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_srv_session_log_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[tokio::test]
    async fn start_write_split_fu_stop_releases_handle_immediately() {
        let dir = make_temp_dir("roundtrip");
        let locked = Arc::new(AtomicBool::new(false));
        let events = Arc::new(Mutex::new(Vec::<SessionLogStatusDto>::new()));
        let events_c = Arc::clone(&events);
        let svc = SessionLogService::with_options(dir.join("session-logs"), 1024 * 1024, locked);
        svc.install_emitter(Arc::new(move |s| {
            events_c.lock().unwrap().push(s);
        }));

        let started = svc
            .start_session(1, Some("prod"), SessionLogFormat::Plain, None)
            .expect("start ok");
        assert_eq!(started.state, SessionLogState::Active);

        // 并发再次开启必须返回 already_active。
        assert_eq!(
            svc.start_session(1, Some("prod"), SessionLogFormat::Plain, None)
                .unwrap_err()
                .code,
            SessionLogErrorCode::AlreadyActive
        );

        // 跨 chunk 拆分 UTF-8 '服' [0xE6, 0x9C, 0x8D] 并夹带 ANSI 序列。
        svc.try_enqueue_output(1, b"\x1b[31m");
        svc.try_enqueue_output(1, &[0xE6, 0x9C]);
        svc.try_enqueue_output(1, &[0x8D]);
        svc.try_enqueue_output(1, "务器OK\x1b[0m\r\n".as_bytes());

        let stopped = svc.stop_session(1).await;
        assert_eq!(stopped.state, SessionLogState::Stopped);
        let path = PathBuf::from(stopped.path.expect("path"));
        let content = std::fs::read_to_string(&path).expect("read log");
        assert_eq!(content, "服务器OK\r\n");

        // Windows 下若 OS 文件句柄未关闭，remove_file 将失败。
        std::fs::remove_file(&path).expect("handle must be released immediately after stop_session");

        let evs = events.lock().unwrap();
        assert_eq!(evs[0].state, SessionLogState::Active);
        assert_eq!(evs.last().unwrap().state, SessionLogState::Stopped);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn plain_quota_reserves_notice_and_avoids_split_utf8() {
        let dir = make_temp_dir("quota");
        let notice_len = CAP_NOTICE_PLAIN.len() as u64;
        // body_limit = 3，恰好落在 '服' (1..4) 中间，应回退到 b"a"。
        let max_bytes = notice_len + 3;
        let locked = Arc::new(AtomicBool::new(false));
        let svc = SessionLogService::with_options(dir.join("session-logs"), max_bytes, locked);

        let started = svc
            .start_session(7, Some("cap"), SessionLogFormat::Plain, None)
            .expect("start ok");
        let path = PathBuf::from(started.path.unwrap());
        svc.try_enqueue_output(7, "a服z".as_bytes());

        let final_status = svc.stop_session(7).await;
        assert_eq!(final_status.state, SessionLogState::StoppedCapReached);
        assert!(final_status.bytes_written <= max_bytes);
        let raw = std::fs::read(&path).unwrap();
        assert_eq!(raw.len() as u64, final_status.bytes_written);
        assert_eq!(
            std::str::from_utf8(&raw).expect("must be valid utf-8"),
            format!("a{CAP_NOTICE_PLAIN}")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn backpressure_overflow_transitions_once_and_allows_restart() {
        let dir = make_temp_dir("overflow");
        let locked = Arc::new(AtomicBool::new(false));
        let overflow_events = Arc::new(AtomicUsize::new(0));
        let overflow_events_c = Arc::clone(&overflow_events);
        let svc = SessionLogService::with_options(
            dir.join("session-logs"),
            64 * 1024 * 1024,
            Arc::clone(&locked),
        );
        svc.install_emitter(Arc::new(move |s| {
            if s.error == Some(SessionLogErrorCode::BackpressureOverflow) {
                overflow_events_c.fetch_add(1, Ordering::AcqRel);
            }
        }));

        // 确定性构造满载的 sync_channel(256)（不启动消费者），验证第 257 帧精确触发一次性转移。
        let (tx, _rx_held) = mpsc::sync_channel::<Vec<u8>>(SESSION_LOG_CHANNEL_CAPACITY);
        let (done_tx, done_rx) = watch::channel(None);
        let entry = ActiveLogEntry {
            seq: 99,
            session_id: 9,
            format: SessionLogFormat::Raw,
            file_name: "burst.raw.log".to_owned(),
            path: dir.join("session-logs").join("burst.raw.log"),
            max_bytes: 64 * 1024 * 1024,
            tx: Some(tx),
            stop_once: Arc::new(AtomicBool::new(false)),
            shared: Arc::new(EntryShared::new(SessionLogState::Active)),
            done_rx,
        };
        svc.inner.lock().unwrap().active.insert(9, entry);

        for _ in 0..SESSION_LOG_CHANNEL_CAPACITY {
            svc.try_enqueue_output(9, b"chunk");
        }
        assert_eq!(overflow_events.load(Ordering::Acquire), 0);
        assert_eq!(svc.active_count_for_test(), 1);

        // 第 257、258 帧：仅首次触发转移、移除占位、发单次 backpressure_overflow 事件。
        svc.try_enqueue_output(9, b"overflow-1");
        svc.try_enqueue_output(9, b"overflow-2");
        assert_eq!(overflow_events.load(Ordering::Acquire), 1);
        assert_eq!(svc.active_count_for_test(), 0);
        let st = svc.status(9);
        assert_eq!(st.state, SessionLogState::StoppedError);
        assert_eq!(st.error, Some(SessionLogErrorCode::BackpressureOverflow));

        // 模拟写线程已完成排空，验证 stop_session 立即返回且不挂起。
        svc.inner.lock().unwrap().draining.remove(&99);
        let _ = done_tx.send(Some(st));
        let stopped = svc.stop_session(9).await;
        assert_eq!(stopped.error, Some(SessionLogErrorCode::BackpressureOverflow));

        // 释放占位后必须可立刻重新开启，绝不永久卡在 already_active。
        let restarted = svc
            .start_session(9, Some("burst2"), SessionLogFormat::Raw, None)
            .expect("restart after overflow must succeed");
        assert_eq!(restarted.state, SessionLogState::Active);

        svc.stop_all().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn writer_io_failure_releases_slot_emits_once_and_allows_restart() {
        struct FailingSink;
        impl Write for FailingSink {
            fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
                Err(io::Error::other("simulated disk full"))
            }
            fn flush(&mut self) -> io::Result<()> {
                Err(io::Error::other("simulated disk full"))
            }
        }
        impl LogSink for FailingSink {
            fn sync_file(&self) -> io::Result<()> {
                Err(io::Error::other("simulated disk full"))
            }
        }

        let dir = make_temp_dir("io_fail");
        let locked = Arc::new(AtomicBool::new(false));
        let err_events = Arc::new(AtomicUsize::new(0));
        let err_events_c = Arc::clone(&err_events);
        let svc = SessionLogService::with_options(
            dir.join("session-logs"),
            1024 * 1024,
            Arc::clone(&locked),
        );
        svc.install_emitter(Arc::new(move |s| {
            if s.state == SessionLogState::StoppedError && s.error == Some(SessionLogErrorCode::Io)
            {
                err_events_c.fetch_add(1, Ordering::AcqRel);
            }
        }));

        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(SESSION_LOG_CHANNEL_CAPACITY);
        let (done_tx, done_rx) = watch::channel(None);
        let stop_once = Arc::new(AtomicBool::new(false));
        let shared = Arc::new(EntryShared::new(SessionLogState::Active));
        let entry = ActiveLogEntry {
            seq: 1,
            session_id: 5,
            format: SessionLogFormat::Raw,
            file_name: "fail.raw.log".to_owned(),
            path: dir.join("session-logs").join("fail.raw.log"),
            max_bytes: 1024 * 1024,
            tx: Some(tx),
            stop_once: Arc::clone(&stop_once),
            shared: Arc::clone(&shared),
            done_rx: done_rx.clone(),
        };
        svc.inner.lock().unwrap().active.insert(5, entry);

        let ctx = WriterContext {
            seq: 1,
            session_id: 5,
            format: SessionLogFormat::Raw,
            file_name: "fail.raw.log".to_owned(),
            path: dir.join("session-logs").join("fail.raw.log"),
            max_bytes: 1024 * 1024,
            rx,
            stop_once,
            shared,
            inner: Arc::clone(&svc.inner),
            locked_flag: Arc::clone(&locked),
            done_tx,
        };

        let join = std::thread::spawn(move || run_log_writer(FailingSink, ctx));
        let big = vec![b'X'; SESSION_LOG_FLUSH_INTERVAL_BYTES + 1];
        svc.try_enqueue_output(5, &big);
        let final_status = wait_for_drain(done_rx).await.expect("final status");
        join.join().unwrap();

        assert_eq!(final_status.state, SessionLogState::StoppedError);
        assert_eq!(final_status.error, Some(SessionLogErrorCode::Io));
        assert_eq!(err_events.load(Ordering::Acquire), 1);
        assert_eq!(svc.active_count_for_test(), 0);

        // 写盘失败释放占位后可立即重新开启。
        let restarted = svc
            .start_session(5, Some("retry"), SessionLogFormat::Raw, None)
            .expect("restart after io failure must succeed");
        assert_eq!(restarted.state, SessionLogState::Active);

        svc.stop_all().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn locked_flag_suppresses_events_while_continuing_silent_write() {
        let dir = make_temp_dir("locked_silent");
        let locked = Arc::new(AtomicBool::new(false));
        let event_count = Arc::new(AtomicUsize::new(0));
        let event_count_c = Arc::clone(&event_count);
        let svc = SessionLogService::with_options(
            dir.join("session-logs"),
            1024 * 1024,
            Arc::clone(&locked),
        );
        svc.install_emitter(Arc::new(move |_| {
            event_count_c.fetch_add(1, Ordering::AcqRel);
        }));

        let started = svc
            .start_session(3, Some("silent"), SessionLogFormat::Plain, None)
            .expect("start ok");
        let path = PathBuf::from(started.path.unwrap());
        assert_eq!(event_count.load(Ordering::Acquire), 1);

        // 模拟 lock_vault_on_lock == false 锁屏：停发事件但继续静默落盘。
        locked.store(true, Ordering::Release);
        svc.try_enqueue_output(3, b"written-while-locked\r\n");
        let stopped = svc.stop_session(3).await;
        assert_eq!(stopped.state, SessionLogState::Stopped);
        assert_eq!(
            event_count.load(Ordering::Acquire),
            1,
            "no session-log://status events may leak while locked"
        );
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "written-while-locked\r\n"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn list_creates_dir_delete_guards_and_stop_all_drains_multiple() {
        let dir = make_temp_dir("list_del");
        let log_dir = dir.join("session-logs");
        let locked = Arc::new(AtomicBool::new(false));
        let svc = SessionLogService::with_options(log_dir.clone(), 1024 * 1024, locked);

        // 首次 list 自动创建默认目录。
        assert!(!log_dir.exists());
        let listed = svc.list_files().expect("list creates dir");
        assert!(log_dir.exists());
        assert!(listed.files.is_empty());

        // 开启两个并发会话日志。
        let s1 = svc
            .start_session(10, Some("one"), SessionLogFormat::Plain, None)
            .unwrap();
        let s2 = svc
            .start_session(11, Some("two"), SessionLogFormat::Raw, None)
            .unwrap();
        let f1 = s1.file_name.unwrap();
        let f2 = s2.file_name.unwrap();

        // 活跃文件拒删。
        assert_eq!(
            svc.delete_file(&f1).unwrap_err().code,
            SessionLogErrorCode::InUse
        );
        // 穿越、保留名、ADS 拒删。
        for bad in ["../x.log", "CON.log", "a.log:ads", "a/b.log"] {
            assert_eq!(
                svc.delete_file(bad).unwrap_err().code,
                SessionLogErrorCode::InvalidPath,
                "bad delete name: {bad}"
            );
        }
        // 不存在返回 not_found。
        assert_eq!(
            svc.delete_file("missing.log").unwrap_err().code,
            SessionLogErrorCode::NotFound
        );

        svc.try_enqueue_output(10, b"one");
        svc.try_enqueue_output(11, b"two");
        svc.stop_all().await;

        assert_eq!(svc.active_count_for_test(), 0);
        svc.delete_file(&f1).expect("delete stopped f1");
        svc.delete_file(&f2).expect("delete stopped f2");
        assert!(svc.list_files().unwrap().files.is_empty());

        // 自定义路径安全边界。
        let existing = dir.join("exists.log");
        std::fs::write(&existing, b"keep").unwrap();
        assert_eq!(
            svc.start_session(12, None, SessionLogFormat::Plain, Some(&existing.to_string_lossy()))
                .unwrap_err()
                .code,
            SessionLogErrorCode::AlreadyExists
        );
        assert_eq!(
            svc.start_session(12, None, SessionLogFormat::Plain, Some(r"\\.\NUL"))
                .unwrap_err()
                .code,
            SessionLogErrorCode::InvalidPath
        );
        assert_eq!(
            svc.start_session(12, None, SessionLogFormat::Plain, Some(r"C:\a.log:ads"))
                .unwrap_err()
                .code,
            SessionLogErrorCode::InvalidPath
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn custom_path_and_stop_release_on_windows() {
        let dir = make_temp_dir("custom_path");
        let target = dir.join("explicit-out.raw.log");
        let locked = Arc::new(AtomicBool::new(false));
        let svc = SessionLogService::with_options(dir.join("session-logs"), 1024 * 1024, locked);

        let started = svc
            .start_session(
                20,
                None,
                SessionLogFormat::Raw,
                Some(&target.to_string_lossy()),
            )
            .expect("start custom path");
        assert_eq!(started.path.as_deref(), Some(target.to_string_lossy().as_ref()));
        svc.try_enqueue_output(20, b"\x1b[32mraw\x1b[0m");
        let stopped = svc.stop_session(20).await;
        assert_eq!(stopped.state, SessionLogState::Stopped);
        assert_eq!(std::fs::read(&target).unwrap(), b"\x1b[32mraw\x1b[0m");
        std::fs::remove_file(&target).expect("custom file handle released");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn ensure_log_dir_safe_rejects_junction_ancestor_without_creating_dir() {
        use std::process::Command;

        let dir = make_temp_dir("junc_nodir");
        let real_root = dir.join("real");
        let real_sub = real_root.join("sub");
        std::fs::create_dir_all(&real_sub).expect("create real sub");

        let junc = dir.join("junction");
        let status = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &junc.to_string_lossy(),
                &real_root.to_string_lossy(),
            ])
            .status();
        if !matches!(status, Ok(s) if s.success()) {
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        let target_log_dir = junc.join("sub").join("session-logs");
        let err = ensure_log_dir_safe(&target_log_dir).unwrap_err();
        assert_eq!(err.code, SessionLogErrorCode::ReparsePoint);
        assert!(
            !real_sub.join("session-logs").exists(),
            "must not create directory through junction ancestor"
        );

        let _ = Command::new("cmd")
            .args(["/C", "rmdir", &junc.to_string_lossy()])
            .status();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_stop_session_and_stop_all_wait_for_handle_close() {
        let dir = make_temp_dir("concurrent_drain");
        let locked = Arc::new(AtomicBool::new(false));
        let svc = Arc::new(SessionLogService::with_options(
            dir.join("session-logs"),
            1024 * 1024,
            Arc::clone(&locked),
        ));

        let gate_entered = Arc::new(AtomicBool::new(false));
        let release_writer = Arc::new(AtomicBool::new(false));
        let writer_finished = Arc::new(AtomicBool::new(false));

        struct BlockingSink {
            gate_entered: Arc<AtomicBool>,
            release_writer: Arc<AtomicBool>,
            writer_finished: Arc<AtomicBool>,
        }
        impl Write for BlockingSink {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                self.gate_entered.store(true, Ordering::Release);
                while !self.release_writer.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Ok(())
            }
        }
        impl LogSink for BlockingSink {
            fn sync_file(&self) -> io::Result<()> {
                self.writer_finished.store(true, Ordering::Release);
                Ok(())
            }
        }

        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(SESSION_LOG_CHANNEL_CAPACITY);
        let (done_tx, done_rx) = watch::channel(None);
        let stop_once = Arc::new(AtomicBool::new(false));
        let shared = Arc::new(EntryShared::new(SessionLogState::Active));
        let entry = ActiveLogEntry {
            seq: 1,
            session_id: 42,
            format: SessionLogFormat::Raw,
            file_name: "race.raw.log".to_owned(),
            path: dir.join("session-logs").join("race.raw.log"),
            max_bytes: 1024 * 1024,
            tx: Some(tx),
            stop_once: Arc::clone(&stop_once),
            shared: Arc::clone(&shared),
            done_rx,
        };
        svc.inner.lock().unwrap().active.insert(42, entry);

        let ctx = WriterContext {
            seq: 1,
            session_id: 42,
            format: SessionLogFormat::Raw,
            file_name: "race.raw.log".to_owned(),
            path: dir.join("session-logs").join("race.raw.log"),
            max_bytes: 1024 * 1024,
            rx,
            stop_once,
            shared,
            inner: Arc::clone(&svc.inner),
            locked_flag: Arc::clone(&locked),
            done_tx,
        };

        let sink = BlockingSink {
            gate_entered: Arc::clone(&gate_entered),
            release_writer: Arc::clone(&release_writer),
            writer_finished: Arc::clone(&writer_finished),
        };
        let join = std::thread::spawn(move || run_log_writer(sink, ctx));

        let svc1 = Arc::clone(&svc);
        let h1 = tokio::spawn(async move { svc1.stop_session(42).await });

        // 等待首个 stop_session 摘除 active 并将写线程推入阻塞 flush。
        while !gate_entered.load(Ordering::Acquire) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(svc.active_count_for_test(), 0);
        assert_eq!(svc.inner.lock().unwrap().draining.len(), 1);

        // 此时再并发调用 stop_session 与 stop_all：必须严格阻塞至 writer_finished == true。
        let svc2 = Arc::clone(&svc);
        let wf2 = Arc::clone(&writer_finished);
        let h2 = tokio::spawn(async move {
            let st = svc2.stop_session(42).await;
            assert!(wf2.load(Ordering::Acquire), "second stop_session returned before close");
            st
        });
        let svc3 = Arc::clone(&svc);
        let wf3 = Arc::clone(&writer_finished);
        let h3 = tokio::spawn(async move {
            svc3.stop_all().await;
            assert!(wf3.load(Ordering::Acquire), "stop_all returned before close");
        });

        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!h1.is_finished());
        assert!(!h2.is_finished());
        assert!(!h3.is_finished());

        release_writer.store(true, Ordering::Release);
        let _ = h1.await.unwrap();
        let _ = h2.await.unwrap();
        h3.await.unwrap();
        join.join().unwrap();
        assert!(svc.inner.lock().unwrap().draining.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn delete_file_missing_dir_returns_not_found_and_case_insensitive_in_use() {
        let dir = make_temp_dir("del_missing_case");
        let missing_dir = dir.join("never-created");
        let locked = Arc::new(AtomicBool::new(false));
        let svc = SessionLogService::with_options(missing_dir.clone(), 1024 * 1024, locked);

        // 默认目录尚不存在：delete_file 返回 NotFound 且不创建空目录。
        assert_eq!(
            svc.delete_file("nope.log").unwrap_err().code,
            SessionLogErrorCode::NotFound
        );
        assert!(!missing_dir.exists());

        #[cfg(windows)]
        {
            let target = missing_dir.join("MySession.log");
            let (_tx, _rx) = mpsc::sync_channel::<Vec<u8>>(1);
            let (_done_tx, done_rx) = watch::channel(None);
            let entry = ActiveLogEntry {
                seq: 7,
                session_id: 7,
                format: SessionLogFormat::Plain,
                file_name: "MySession.log".to_owned(),
                path: target,
                max_bytes: 1024 * 1024,
                tx: Some(_tx),
                stop_once: Arc::new(AtomicBool::new(false)),
                shared: Arc::new(EntryShared::new(SessionLogState::Active)),
                done_rx,
            };
            std::fs::create_dir_all(&missing_dir).unwrap();
            svc.inner.lock().unwrap().active.insert(7, entry);
            assert_eq!(
                svc.delete_file("mysession.log").unwrap_err().code,
                SessionLogErrorCode::InUse
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
