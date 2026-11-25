//! 传输服务（Task 3，M2a）：队列/可配置全局并发（默认 3，范围 1–5）/暂停恢复/
//! 进度节流。
//!
//! 本模块不依赖 Tauri 运行时：字节搬运、`.part` 长度/源指纹探测、收尾
//! rename 与 `.part` 删除全部经 [`TransferHooks`] 注入，测试以假传输驱动；
//! 生产实现在 A4 接线消费 core 的偏移传输原语。
//!
//! 状态机：`Queued → Running → Done | Failed`，`Running → Paused → Queued`；
//! 取消直接移除队列条目并删除 `.part`（状态枚举无 Cancelled）。
//!
//! 续传裁定：`.part` 实际长度是权威 offset 来源。每次尝试启动前读取实际
//! 长度与源指纹：指纹与首次记录不一致 → 拒绝并置 Failed；长度与存储
//! offset 不一致 → 以实际长度重新判定恢复点（长度越过目标大小 → Failed）。
//! 新尝试在探测前等待上一尝试（含收尾/清理）完全退出，避免同一 `.part`
//! 出现重叠 writer 或陈旧 offset。
//!
//! 收尾优先：finalize（rename）开始后 pause/cancel 被拒绝、会话关闭不再
//! 改写状态，rename 返回后按当前尝试落 Done/Failed；避免“目标已改名却
//! 报 Paused”及随后从零重传、二次 rename。
//!
//! 事件：进度按每任务 100ms 窗口聚合（≤10Hz，窗口余量在任务收尾时必发）；
//! 经注入的 [`EventEmitter`] 发出类型化事件，A4 映射为
//! `transfer://progress/{id}` / `transfer://done/{id}`。

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tk_core::ssh::{BandwidthLimiter, TransferFingerprint};
use tokio::sync::{Notify, Semaphore};
use tokio::time::Instant;

use crate::session::AppError;

/// 全局并发下限（brief：设置范围 1–5）。
pub const MIN_CONCURRENT_TRANSFERS: usize = 1;
/// 全局并发上限（brief：设置范围 1–5）。
pub const MAX_CONCURRENT_TRANSFERS: usize = 5;
/// 默认并发（brief：默认 3）。
pub const DEFAULT_CONCURRENT_TRANSFERS: usize = 3;
/// 带宽限制下限（KB/s；0 单独表示不限）。
pub const MIN_BANDWIDTH_KBPS: u64 = 64;
/// 带宽限制上限（KB/s = 1 GiB/s）。
pub const MAX_BANDWIDTH_KBPS: u64 = 1_048_576;
/// 默认带宽限制（0 = 不限）。
pub const DEFAULT_BANDWIDTH_KBPS: u64 = 0;
/// 进度聚合窗口（brief 固定：每任务 ≤10Hz）。
pub const PROGRESS_WINDOW: Duration = Duration::from_millis(100);

/// 传输方向（IPC 线格式：`upload` / `download`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Upload,
    Download,
}

/// 传输任务状态（IPC 线格式：`queued` / `running` / `paused` / `done` / `failed`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferState {
    Queued,
    Running,
    Paused,
    Done,
    Failed,
}

/// 队列中的传输任务（公共视图）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferItem {
    pub id: u64,
    pub session_id: u64,
    pub direction: Direction,
    pub local_path: String,
    pub remote_path: String,
    pub part_path: String,
    pub size: u64,
    pub offset: u64,
    pub state: TransferState,
    pub error: Option<String>,
    /// 源文件续传凭据（首次尝试捕获或跨会话重绑时由命令层带入）。
    /// 提供时首次尝试会与当前探测比较：不一致立即 Failed 且不复用 `.part`。
    /// 成功后同步入 DTO，供前端落盘及下一次恢复/重绑。
    pub fingerprint: Option<TransferFingerprint>,
    /// 仅当用户明确选择 Overwrite 时为 true。收尾（rename part→目标）在
    /// 目标已存在时据此决定是否允许替换；未授权任务发现目标被他人创建即
    /// 拒绝收尾并保留 `.part`（内部字段，不进入 IPC）。
    pub overwrite_authorized: bool,
}

/// 一次传输尝试的任务快照（服务已对齐 offset 后交给注入的执行器）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferJob {
    pub id: u64,
    /// 发起任务的会话（执行器据此打开 SFTP 通道）。
    pub session_id: u64,
    pub direction: Direction,
    pub local_path: String,
    pub remote_path: String,
    pub part_path: String,
    pub offset: u64,
    pub size: u64,
    /// 完成 SHA256 校验开关快照（尝试启动时的全局设置）：为 true 时执行器
    /// 在 finalize 前比较源与目标哈希，不一致使任务失败并保留 `.part`。
    /// 进行中的任务不补校验，之后开始/重试的尝试读取新设置。
    pub verify_sha256: bool,
}

/// 服务发出的事件（A4 转 Tauri 事件名/载荷）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferEvent {
    /// `transfer://progress/{id}`：`{bytes_done, size, speed_bps}`。
    Progress {
        id: u64,
        bytes_done: u64,
        size: u64,
        speed_bps: u64,
    },
    /// `transfer://done/{id}`：`{ok, error?}`。
    Done {
        id: u64,
        ok: bool,
        error: Option<String>,
    },
}

/// `transfer://progress/{id}` 事件名。
pub fn progress_event_name(id: u64) -> String {
    format!("transfer://progress/{id}")
}

/// `transfer://done/{id}` 事件名。
pub fn done_event_name(id: u64) -> String {
    format!("transfer://done/{id}")
}

/// 注入闭包返回的 boxed future。
pub type TransferFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;
/// 进度回调：增量字节数（与 core `upload_offset/download_offset` 回调一致）。
pub type ProgressFn = Arc<dyn Fn(u64) + Send + Sync>;
/// 事件发送器。
pub type EventEmitter = Arc<dyn Fn(TransferEvent) + Send + Sync>;
/// 源指纹探测（生产：上传取本地 `source_fingerprint`，下载取远端 stat 的
/// 同步缓存；A4 在 add/resume/retry 命令内刷新缓存）。
pub type FingerprintProbe =
    Arc<dyn Fn(TransferItem) -> Result<TransferFingerprint, String> + Send + Sync>;
/// `.part` 实际长度探测（权威续传点）。
pub type PartLenProbe =
    Arc<dyn Fn(TransferItem) -> TransferFuture<Result<u64, String>> + Send + Sync>;
/// 字节搬运执行器（生产：消费 core 偏移原语）。
pub type TransferRunner = Arc<
    dyn Fn(TransferJob, ProgressFn, CancellationToken) -> TransferFuture<Result<(), String>>
        + Send
        + Sync,
>;
/// 收尾回调（生产：rename part→目标）；成功后任务才置 Done。
pub type FinalizeFn =
    Arc<dyn Fn(TransferItem) -> TransferFuture<Result<(), String>> + Send + Sync>;
/// 删除 `.part`（取消路径）。
pub type RemovePartFn =
    Arc<dyn Fn(TransferItem) -> TransferFuture<Result<(), String>> + Send + Sync>;

/// 注入依赖：传输执行器、收尾、取消清理、续传探测与事件发送器。
pub struct TransferHooks {
    pub transfer: TransferRunner,
    pub finalize: FinalizeFn,
    pub remove_part: RemovePartFn,
    pub fingerprint: FingerprintProbe,
    pub part_len: PartLenProbe,
    pub emit: EventEmitter,
}

/// 协作式取消令牌（克隆共享；可跨任务等待）。
#[derive(Clone, Debug, Default)]
pub struct CancellationToken {
    inner: Arc<CancelState>,
}

#[derive(Debug, Default)]
struct CancelState {
    cancelled: AtomicBool,
    notify: Notify,
}

impl CancellationToken {
    pub fn new() -> Self {
        Self::default()
    }

    /// 触发取消；已触发时无操作。
    pub fn cancel(&self) {
        self.inner.cancelled.store(true, Ordering::SeqCst);
        self.inner.notify.notify_waiters();
    }

    /// 是否已取消。
    pub fn is_cancelled(&self) -> bool {
        self.inner.cancelled.load(Ordering::SeqCst)
    }

    /// 等待取消（已取消时立即返回）。
    pub async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        let notified = self.inner.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

/// 全局并发闸门（动态上限 + 计数式唤醒）。
///
/// 准入只以锁内的 `running < limit` 为准；`wake` 是可累积令牌的计数信号量，
/// permit 释放与提高上限都补令牌，避免 `Notify::notify_waiters` 在等待者尚未
/// 注册时丢失唤醒。降低上限不回收已发放 permit：运行中的任务自然退出，之后
/// 按新上限准入。
struct ConcurrencyGate {
    running: Mutex<usize>,
    limit: AtomicUsize,
    wake: Semaphore,
}

impl ConcurrencyGate {
    fn new(limit: usize) -> Self {
        Self {
            running: Mutex::new(0),
            limit: AtomicUsize::new(limit),
            wake: Semaphore::new(0),
        }
    }

    fn try_acquire(self: &Arc<Self>) -> Option<GatePermit> {
        let mut running = self.running.lock().expect("concurrency gate poisoned");
        if *running < self.limit.load(Ordering::SeqCst) {
            *running += 1;
            Some(GatePermit {
                gate: Arc::clone(self),
            })
        } else {
            None
        }
    }

    async fn acquire(self: &Arc<Self>) -> GatePermit {
        loop {
            if let Some(permit) = self.try_acquire() {
                return permit;
            }
            // 计数令牌：一次唤醒对应一次可能的槽位变化；消费后重试。
            // 唤醒可能是多余的（上限降低后令牌仍在），重试失败即继续等待，
            // 真正的槽位释放会再补一个令牌。
            self.wake
                .acquire()
                .await
                .expect("concurrency wake semaphore never closed")
                .forget();
        }
    }

    fn set_limit(&self, limit: usize) {
        let previous = self.limit.swap(limit, Ordering::SeqCst);
        if limit > previous {
            // 补足增量令牌唤醒排队任务；醒来后仍以锁内 running/limit 为准。
            self.wake.add_permits(limit - previous);
        }
    }
}

/// 一次并发槽位占用；释放时归还计数并补一个唤醒令牌。
struct GatePermit {
    gate: Arc<ConcurrencyGate>,
}

impl Drop for GatePermit {
    fn drop(&mut self) {
        let mut running = self
            .gate
            .running
            .lock()
            .expect("concurrency gate poisoned");
        *running = running.saturating_sub(1);
        drop(running);
        self.gate.wake.add_permits(1);
    }
}

/// 传输服务（队列 + 全局并发闸门 + 事件发送器）。
#[derive(Clone)]
pub struct TransferService {
    inner: Arc<ServiceInner>,
}

struct ServiceInner {
    hooks: TransferHooks,
    gate: Arc<ConcurrencyGate>,
    /// 全局限速器：所有任务与之后发起的任务共享同一额度（0 = 不限）。
    bandwidth: Arc<BandwidthLimiter>,
    /// 完成后 SHA256 校验开关（默认关闭）：每次尝试启动时快照进
    /// [`TransferJob::verify_sha256`]，只影响之后开始/重试的任务。
    verify_sha256: AtomicBool,
    records: Mutex<HashMap<u64, Arc<Record>>>,
    /// 已关闭会话；其 bound 任务不得 resume，排队任务启动前即转 Paused。
    closed_sessions: Mutex<HashSet<u64>>,
    next_id: AtomicU64,
}

struct Record {
    data: Mutex<RecordData>,
    /// 一次尝试完全退出（含收尾/清理）时通知；cancel 清理据此等待。
    stopped: Notify,
}

struct RecordData {
    item: TransferItem,
    token: CancellationToken,
    /// 代次：pause/cancel/重排递增，旧尝试据此放弃一切状态写入。
    attempt: u64,
    /// 首次尝试捕获的源指纹（续传一致性凭据）。
    fingerprint: Option<TransferFingerprint>,
    pause_requested: bool,
    cancel_requested: bool,
    /// 正在执行（含探测/传输/收尾）的代次；None 表示无在途尝试。
    active_attempt: Option<u64>,
    /// finalize（rename）已开始：收尾完成优先，期间拒绝 pause/cancel，
    /// 会话关闭不再改写状态（见 [`TransferService::pause`] 注释）。
    finalizing: bool,
    /// 与 `attempt` 同步的代次快照（进度回调无锁校验，避免暂停/重排后
    /// 旧尝试继续发进度事件导致单任务超过 10Hz）。
    generation: Arc<AtomicU64>,
    /// 本次尝试已报告的绝对字节数（含起始 offset）。
    reported: Arc<AtomicU64>,
}

impl TransferService {
    /// 装配默认服务：并发 3、带宽不限。
    pub fn new(hooks: TransferHooks) -> Self {
        Self::new_with_bandwidth(hooks, Arc::new(BandwidthLimiter::new(0)))
    }

    /// 装配服务并注入共享限速器（生产与测试共用同一实例；runner 内按块
    /// 消费其预算）。
    pub fn new_with_bandwidth(
        hooks: TransferHooks,
        bandwidth: Arc<BandwidthLimiter>,
    ) -> Self {
        Self {
            inner: Arc::new(ServiceInner {
                hooks,
                gate: Arc::new(ConcurrencyGate::new(DEFAULT_CONCURRENT_TRANSFERS)),
                bandwidth,
                verify_sha256: AtomicBool::new(false),
                records: Mutex::new(HashMap::new()),
                closed_sessions: Mutex::new(HashSet::new()),
                next_id: AtomicU64::new(1),
            }),
        }
    }

    /// 设置全局并发上限（1–5）；非法值拒绝且不改变现值。
    ///
    /// 只影响准入：降低上限不中断运行中的任务，既有任务释放后按新上限
    /// 继续准入；提高上限立即补唤醒令牌让排队任务启动。
    pub fn set_concurrency(&self, limit: usize) -> Result<(), AppError> {
        if !(MIN_CONCURRENT_TRANSFERS..=MAX_CONCURRENT_TRANSFERS).contains(&limit) {
            return Err(AppError::Transfer(format!(
                "transfer concurrency {limit} out of range ({}..={})",
                MIN_CONCURRENT_TRANSFERS, MAX_CONCURRENT_TRANSFERS
            )));
        }
        self.inner.gate.set_limit(limit);
        Ok(())
    }

    /// 设置全局带宽上限（KB/s）：0 = 不限，非 0 仅接受
    /// 64–1_048_576（KB/s）。非法值拒绝且不改变现值；成功后立即作用于
    /// 所有正在与之后发起的传输（共享同一限速器）。
    pub fn set_bandwidth_kbps(&self, kbps: u64) -> Result<(), AppError> {
        if kbps != 0 && !(MIN_BANDWIDTH_KBPS..=MAX_BANDWIDTH_KBPS).contains(&kbps) {
            return Err(AppError::Transfer(format!(
                "transfer bandwidth {kbps} KB/s out of range (0 or {}..={})",
                MIN_BANDWIDTH_KBPS, MAX_BANDWIDTH_KBPS
            )));
        }
        self.inner
            .bandwidth
            .set_limit(kbps.saturating_mul(1024));
        Ok(())
    }

    /// 当前带宽限额（字节/秒，0 = 不限；设置页回读/测试用）。
    pub fn bandwidth_limit_bytes_per_sec(&self) -> u64 {
        self.inner.bandwidth.limit()
    }

    /// 设置完成 SHA256 校验开关（默认关闭）。
    ///
    /// 只影响之后开始或重试的尝试：每次尝试启动时快照当前值，进行中的
    /// 传输不中断、不补校验。
    pub fn set_verify_sha256(&self, enabled: bool) {
        self.inner.verify_sha256.store(enabled, Ordering::SeqCst);
    }

    /// 当前完成校验开关（设置回读/测试用）。
    pub fn verify_sha256(&self) -> bool {
        self.inner.verify_sha256.load(Ordering::SeqCst)
    }

    /// 入队并返回任务 id（`item.id` 被服务覆盖）。
    pub fn add(&self, item: TransferItem) -> u64 {
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        self.insert_new(item, id)
    }

    /// 入队并按服务分配的 id 生成 `.part` 路径（`{name}.{transferId}.part`）。
    ///
    /// 命令层需要把任务 id 写进 `.part` 命名（恢复只认本任务创建的 part），
    /// 而 id 只有服务能分配，故由本方法在插入前回调调用方构造路径。
    pub fn add_with_part_path<F>(&self, mut item: TransferItem, part_path: F) -> u64
    where
        F: FnOnce(u64) -> String,
    {
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        item.part_path = part_path(id);
        self.insert_new(item, id)
    }

    /// 以已分配 id 插入队列（`add` / `add_with_part_path` 共用）。
    fn insert_new(&self, mut item: TransferItem, id: u64) -> u64 {
        item.id = id;
        item.state = TransferState::Queued;
        item.error = None;
        let initial_offset = item.offset;
        // 命令层带入的旧指纹（跨会话重绑续传凭据）作为首次尝试的比对基线。
        let fingerprint = item.fingerprint.clone();
        let record = Arc::new(Record {
            data: Mutex::new(RecordData {
                item,
                fingerprint,
                pause_requested: false,
                cancel_requested: false,
                active_attempt: None,
                finalizing: false,
                generation: Arc::new(AtomicU64::new(0)),
                reported: Arc::new(AtomicU64::new(initial_offset)),
                token: CancellationToken::new(),
                attempt: 0,
            }),
            stopped: Notify::new(),
        });
        self.inner
            .records
            .lock()
            .expect("transfer records poisoned")
            .insert(id, Arc::clone(&record));
        let attempt = {
            let mut data = record.data.lock().expect("transfer record poisoned");
            self.inner.requeue_locked(&mut data)
        };
        self.inner.spawn_attempt(record, id, attempt);
        id
    }

    /// 暂停（置取消信号，保留 .part 与 offset）。
    ///
    /// finalize 已开始后拒绝暂停（完成优先）：rename 已提交，若仍置 Paused
    /// 会导致目标已存在而条目可恢复，恢复又会从零重传并二次 rename。
    pub fn pause(&self, id: u64) -> Result<(), AppError> {
        let record = self.inner.record(id)?;
        let mut data = record.data.lock().expect("transfer record poisoned");
        if data.cancel_requested {
            return Err(AppError::Transfer(format!("transfer {id} is being cancelled")));
        }
        match data.item.state {
            TransferState::Queued | TransferState::Running => {}
            other => {
                return Err(AppError::Transfer(format!(
                    "transfer {id} cannot be paused from state {other:?}"
                )));
            }
        }
        // 收尾已开始（rename 在途）：完成优先，不再接受暂停（否则目标已改名
        // 而条目停在 Paused，后续 resume 会从零重传并二次 rename）。
        if data.finalizing {
            return Err(AppError::Transfer(format!(
                "transfer {id} cannot be paused while finalizing"
            )));
        }
        data.pause_requested = true;
        data.token.cancel();
        // 代次失效：在途/排队尝试只做退出清理，不再写状态。
        data.attempt += 1;
        data.generation.store(data.attempt, Ordering::SeqCst);
        data.item.state = TransferState::Paused;
        data.item.error = None;
        data.item.offset = data.reported.load(Ordering::SeqCst).min(data.item.size);
        Ok(())
    }

    /// 恢复（要求会话存活且源指纹未变，重新入队）。
    ///
    /// 源指纹在 resume 调用内复核（探测函数同步提供当前源指纹）：变化则
    /// 置 Failed 并说明，直接拒绝；`.part` 实际长度在随后的尝试启动前
    /// 读取并成为权威 offset。
    pub fn resume(&self, id: u64) -> Result<(), AppError> {
        let record = self.inner.record(id)?;
        let mut data = record.data.lock().expect("transfer record poisoned");
        if data.cancel_requested {
            return Err(AppError::Transfer(format!("transfer {id} is being cancelled")));
        }
        if data.item.state != TransferState::Paused {
            return Err(AppError::Transfer(format!(
                "transfer {id} cannot be resumed from state {:?}",
                data.item.state
            )));
        }
        let session_id = data.item.session_id;
        if self.inner.session_closed(session_id) {
            data.item.error = Some(format!(
                "session {session_id} is closed; reopen the session before resuming"
            ));
            return Err(AppError::Transfer(format!(
                "session {session_id} is closed; cannot resume transfer {id}"
            )));
        }
        let current = match (self.inner.hooks.fingerprint)(data.item.clone()) {
            Ok(fingerprint) => fingerprint,
            Err(error) => {
                let reason = format!("source fingerprint probe failed: {error}");
                data.item.error = Some(reason.clone());
                return Err(AppError::Transfer(reason));
            }
        };
        if let Some(stored) = &data.fingerprint {
            if stored != &current {
                let reason = format!(
                    "source changed since first attempt (fingerprint mismatch: \
                     recorded size={} mtime={:?}, current size={} mtime={:?}); \
                     resume refused",
                    stored.size,
                    stored.mtime_secs,
                    current.size,
                    current.mtime_secs
                );
                data.item.state = TransferState::Failed;
                data.item.error = Some(reason.clone());
                drop(data);
                self.inner.emit_done(id, false, Some(reason.clone()));
                return Err(AppError::Transfer(reason));
            }
        } else {
            data.item.size = current.size;
            data.fingerprint = Some(current.clone());
            data.item.fingerprint = Some(current);
        }
        self.inner.requeue_locked(&mut data);
        let attempt = data.attempt;
        drop(data);
        self.inner.spawn_attempt(record, id, attempt);
        Ok(())
    }

    /// 取消（终止任务、删除本任务 .part、移除队列条目）。
    ///
    /// finalize 已开始后拒绝取消（完成优先）：目标可能已改名，删除记录与
    /// `.part` 无法撤销已提交的 rename。
    pub fn cancel(&self, id: u64) -> Result<(), AppError> {
        let record = self.inner.record(id)?;
        let snapshot = {
            let mut data = record.data.lock().expect("transfer record poisoned");
            if data.cancel_requested {
                return Err(AppError::Transfer(format!("transfer {id} is being cancelled")));
            }
            if data.item.state == TransferState::Done {
                return Err(AppError::Transfer(format!("transfer {id} is already done")));
            }
            if data.finalizing {
                return Err(AppError::Transfer(format!(
                    "transfer {id} cannot be cancelled while finalizing"
                )));
            }
            data.cancel_requested = true;
            data.pause_requested = false;
            data.token.cancel();
            data.attempt += 1;
            data.generation.store(data.attempt, Ordering::SeqCst);
            data.item.error = Some("cancelled".to_owned());
            data.item.clone()
        };
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            wait_until_stopped(&record).await;
            if let Err(error) = (inner.hooks.remove_part)(snapshot).await {
                log::warn!("delete .part for cancelled transfer {id} failed: {error}");
            }
            inner
                .records
                .lock()
                .expect("transfer records poisoned")
                .remove(&id);
        });
        Ok(())
    }

    /// 重试失败任务（保留 .part 与已捕获指纹，启动前重新对齐实际长度）。
    pub fn retry(&self, id: u64) -> Result<(), AppError> {
        let record = self.inner.record(id)?;
        let attempt = {
            let mut data = record.data.lock().expect("transfer record poisoned");
            if data.cancel_requested {
                return Err(AppError::Transfer(format!("transfer {id} is being cancelled")));
            }
            if data.item.state != TransferState::Failed {
                return Err(AppError::Transfer(format!(
                    "transfer {id} cannot be retried from state {:?}",
                    data.item.state
                )));
            }
            let session_id = data.item.session_id;
            if self.inner.session_closed(session_id) {
                return Err(AppError::Transfer(format!(
                    "session {session_id} is closed; cannot retry transfer {id}"
                )));
            }
            self.inner.requeue_locked(&mut data)
        };
        self.inner.spawn_attempt(record, id, attempt);
        Ok(())
    }

    /// 队列快照（按 id 升序）。Running 任务的 offset 呈现已报告进度。
    pub fn list(&self) -> Vec<TransferItem> {
        let records: Vec<Arc<Record>> = self
            .inner
            .records
            .lock()
            .expect("transfer records poisoned")
            .values()
            .cloned()
            .collect();
        let mut items: Vec<TransferItem> = records
            .iter()
            .map(|record| {
                let data = record.data.lock().expect("transfer record poisoned");
                let mut item = data.item.clone();
                if item.state == TransferState::Running {
                    item.offset = data.reported.load(Ordering::SeqCst).min(item.size);
                }
                item
            })
            .collect();
        items.sort_by_key(|item| item.id);
        items
    }

    /// 会话关闭：该会话 Running 任务 → Paused（保留 .part 与 offset）。
    pub fn on_session_closed(&self, session_id: u64) {
        self.inner
            .closed_sessions
            .lock()
            .expect("closed sessions poisoned")
            .insert(session_id);
        let records: Vec<Arc<Record>> = self
            .inner
            .records
            .lock()
            .expect("transfer records poisoned")
            .values()
            .cloned()
            .collect();
        for record in records {
            let mut data = record.data.lock().expect("transfer record poisoned");
            if data.item.session_id == session_id
                && data.item.state == TransferState::Running
                && !data.finalizing
            {
                data.pause_requested = true;
                data.token.cancel();
                data.attempt += 1;
                data.generation.store(data.attempt, Ordering::SeqCst);
                data.item.state = TransferState::Paused;
                data.item.offset = data.reported.load(Ordering::SeqCst).min(data.item.size);
            }
        }
    }
}

impl ServiceInner {
    fn record(&self, id: u64) -> Result<Arc<Record>, AppError> {
        self.records
            .lock()
            .expect("transfer records poisoned")
            .get(&id)
            .cloned()
            .ok_or_else(|| AppError::Transfer(format!("transfer not found: {id}")))
    }

    fn session_closed(&self, session_id: u64) -> bool {
        self.closed_sessions
            .lock()
            .expect("closed sessions poisoned")
            .contains(&session_id)
    }

    /// 在持有记录锁的前提下把任务置回 Queued：新令牌、新代次、清错误。
    fn requeue_locked(&self, data: &mut RecordData) -> u64 {
        data.attempt += 1;
        data.generation.store(data.attempt, Ordering::SeqCst);
        data.token = CancellationToken::new();
        data.pause_requested = false;
        data.cancel_requested = false;
        data.finalizing = false;
        data.item.state = TransferState::Queued;
        data.item.error = None;
        data.reported = Arc::new(AtomicU64::new(data.item.offset));
        data.attempt
    }

    fn spawn_attempt(self: &Arc<Self>, record: Arc<Record>, id: u64, attempt: u64) {
        let inner = Arc::clone(self);
        tokio::spawn(async move {
            inner.run_attempt(record, id, attempt).await;
        });
    }

    fn emit_done(&self, id: u64, ok: bool, error: Option<String>) {
        (self.hooks.emit)(TransferEvent::Done { id, ok, error });
    }

    /// 尝试是否仍为当前代次且未被暂停/取消。
    fn attempt_current(data: &RecordData, attempt: u64) -> bool {
        data.attempt == attempt && !data.pause_requested && !data.cancel_requested
    }

    /// 启动前失败（探测/校验）：仅当前代次置 Failed 并发出 done。
    fn fail_before_start(&self, id: u64, record: &Record, attempt: u64, reason: String) {
        let current = {
            let mut data = record.data.lock().expect("transfer record poisoned");
            if Self::attempt_current(&data, attempt) {
                data.item.state = TransferState::Failed;
                data.item.error = Some(reason.clone());
                true
            } else {
                false
            }
        };
        if current {
            self.emit_done(id, false, Some(reason));
        }
    }

    async fn run_attempt(self: Arc<Self>, record: Arc<Record>, id: u64, attempt: u64) {
        // 上一尝试（传输/收尾/清理）完全退出后才探测 `.part`：暂停后立即
        // resume 时旧 writer 可能仍在协作取消的最后一轮往返内，先等它停止
        // 再读权威长度，避免第二个 writer 重叠写或使用陈旧 offset。
        wait_until_stopped(&record).await;
        // 全局并发闸门：同时 Running（含启动探测）≤ 当前并发上限。
        // permit 在本次尝试完全退出（含收尾/清理）后释放。
        let _permit = self.gate.acquire().await;

        let snapshot = {
            let mut data = record.data.lock().expect("transfer record poisoned");
            if !Self::attempt_current(&data, attempt) || data.item.state != TransferState::Queued {
                return;
            }
            let session_id = data.item.session_id;
            if self.session_closed(session_id) {
                data.pause_requested = true;
                data.item.state = TransferState::Paused;
                data.item.error =
                    Some(format!("session {session_id} closed before transfer started"));
                return;
            }
            data.item.clone()
        };

        // 源指纹：首次尝试记录，后续尝试必须一致（源变化即作废续传）。
        let fingerprint = match (self.hooks.fingerprint)(snapshot.clone()) {
            Ok(fingerprint) => fingerprint,
            Err(error) => {
                self.fail_before_start(
                    id,
                    &record,
                    attempt,
                    format!("source fingerprint probe failed: {error}"),
                );
                return;
            }
        };
        {
            let mut data = record.data.lock().expect("transfer record poisoned");
            if !Self::attempt_current(&data, attempt) {
                return;
            }
            if let Some(stored) = &data.fingerprint {
                if stored != &fingerprint {
                    let reason = format!(
                        "source changed since first attempt (fingerprint mismatch: \
                         recorded size={} mtime={:?}, current size={} mtime={:?}); \
                         resume refused",
                        stored.size,
                        stored.mtime_secs,
                        fingerprint.size,
                        fingerprint.mtime_secs
                    );
                    data.item.state = TransferState::Failed;
                    data.item.error = Some(reason.clone());
                    drop(data);
                    self.emit_done(id, false, Some(reason));
                    return;
                }
                // 指纹一致：保持 DTO 中的续传凭据（含命令层提供的旧值）。
                data.item.fingerprint = Some(stored.clone());
            } else {
                data.item.size = fingerprint.size;
                data.fingerprint = Some(fingerprint.clone());
                data.item.fingerprint = Some(fingerprint);
            }
        }

        // `.part` 实际长度是权威 offset 来源：每次尝试启动前重新读取并据此
        // 对齐（与存储 offset 不一致时以实际长度重新判定恢复点）。
        let part_len = match (self.hooks.part_len)(snapshot.clone()).await {
            Ok(part_len) => part_len,
            Err(error) => {
                self.fail_before_start(
                    id,
                    &record,
                    attempt,
                    format!(".part length probe failed: {error}"),
                );
                return;
            }
        };

        let (job, token, reported, generation) = {
            let mut data = record.data.lock().expect("transfer record poisoned");
            if !Self::attempt_current(&data, attempt) {
                return;
            }
            if part_len > data.item.size {
                let reason = format!(
                    ".part size {part_len} exceeds source size {}; refusing to resume",
                    data.item.size
                );
                data.item.state = TransferState::Failed;
                data.item.offset = part_len;
                data.item.error = Some(reason.clone());
                drop(data);
                self.emit_done(id, false, Some(reason));
                return;
            }
            data.item.offset = part_len;
            data.reported = Arc::new(AtomicU64::new(part_len));
            data.item.state = TransferState::Running;
            data.item.error = None;
            data.active_attempt = Some(attempt);
            let job = TransferJob {
                id,
                session_id: data.item.session_id,
                direction: data.item.direction,
                local_path: data.item.local_path.clone(),
                remote_path: data.item.remote_path.clone(),
                part_path: data.item.part_path.clone(),
                offset: part_len,
                size: data.item.size,
                verify_sha256: self.verify_sha256.load(Ordering::SeqCst),
            };
            (job, data.token.clone(), Arc::clone(&data.reported), Arc::clone(&data.generation))
        };

        let reporter = Arc::new(ProgressReporter::new(
            id,
            part_len,
            job.size,
            Arc::clone(&self.hooks.emit),
            reported,
            generation,
            attempt,
        ));
        let progress: ProgressFn = {
            let reporter = Arc::clone(&reporter);
            Arc::new(move |delta| reporter.report(delta))
        };
        let result = (self.hooks.transfer)(job, progress, token).await;
        reporter.finish();
        let reported_bytes = reporter.bytes_done();

        // 收尾：仅在尝试仍为当前代次时开始 rename，并在同一把记录锁内立起
        // finalizing（此后 pause/cancel 被拒绝、会话关闭不改写状态），保证
        // “已改名”与终态判定一致：await 返回后仍按当前尝试落 Done/Failed。
        let finalize_result = if result.is_ok() {
            let finalize_job = {
                let mut data = record.data.lock().expect("transfer record poisoned");
                if Self::attempt_current(&data, attempt) {
                    data.finalizing = true;
                    let mut snapshot = data.item.clone();
                    snapshot.offset = reported_bytes.min(snapshot.size);
                    Some(snapshot)
                } else {
                    None
                }
            };
            match finalize_job {
                Some(snapshot) => Some((self.hooks.finalize)(snapshot).await),
                None => None,
            }
        } else {
            None
        };

        // 失败时以实际 .part 长度记录恢复点（禁止仅信任旧进度元数据）。
        let failure_offset = if result.is_err() {
            (self.hooks.part_len)(snapshot.clone())
                .await
                .ok()
                .filter(|length| *length <= snapshot.size)
        } else {
            None
        };

        let done = {
            let mut data = record.data.lock().expect("transfer record poisoned");
            if data.active_attempt == Some(attempt) {
                data.active_attempt = None;
                data.finalizing = false;
            }
            let current = Self::attempt_current(&data, attempt);
            if !current {
                None
            } else {
                match (result, finalize_result) {
                    (Ok(()), Some(Ok(()))) => {
                        data.item.state = TransferState::Done;
                        data.item.offset = data.item.size;
                        data.item.error = None;
                        Some((true, None))
                    }
                    (Ok(()), Some(Err(error))) => {
                        let reason = format!("finalize failed: {error}");
                        data.item.state = TransferState::Failed;
                        data.item.offset = reported_bytes.min(data.item.size);
                        data.item.error = Some(reason.clone());
                        Some((false, Some(reason)))
                    }
                    // 尝试在当前代次下不可能没有收尾结果（收尾前已校验代次）。
                    (Ok(()), None) => None,
                    (Err(error), _) => {
                        if let Some(offset) = failure_offset {
                            data.item.offset = offset;
                        }
                        data.item.state = TransferState::Failed;
                        data.item.error = Some(error.clone());
                        Some((false, Some(error)))
                    }
                }
            }
        };
        record.stopped.notify_waiters();
        if let Some((ok, error)) = done {
            self.emit_done(id, ok, error);
        }
    }
}

/// 等待记录的当前尝试完全退出（含收尾）；与通知方的锁内状态变更配对，
/// 先注册通知再复查状态，避免丢失唤醒。
async fn wait_until_stopped(record: &Record) {
    loop {
        let notified = record.stopped.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if record
            .data
            .lock()
            .expect("transfer record poisoned")
            .active_attempt
            .is_none()
        {
            return;
        }
        notified.await;
    }
}

/// 每任务进度聚合器：100ms 窗口内合并，窗口末次在收尾时必发（≤10Hz）。
struct ProgressReporter {
    id: u64,
    /// 本次尝试起始 offset。
    base: u64,
    size: u64,
    emit: EventEmitter,
    /// 与记录共享的已报告绝对字节数（list/pause 读取）。
    observed: Arc<AtomicU64>,
    /// 记录的代次快照；不一致表示该尝试已被暂停/取消/重排，停止发事件。
    generation: Arc<AtomicU64>,
    attempt: u64,
    state: Mutex<ProgressState>,
}

struct ProgressState {
    /// 本次尝试累计增量。
    total: u64,
    /// 距上次发送累计增量。
    pending: u64,
    window_start: Instant,
    finished: bool,
}

impl ProgressReporter {
    fn new(
        id: u64,
        base: u64,
        size: u64,
        emit: EventEmitter,
        observed: Arc<AtomicU64>,
        generation: Arc<AtomicU64>,
        attempt: u64,
    ) -> Self {
        observed.store(base, Ordering::SeqCst);
        Self {
            id,
            base,
            size,
            emit,
            observed,
            generation,
            attempt,
            state: Mutex::new(ProgressState {
                total: 0,
                pending: 0,
                window_start: Instant::now(),
                finished: false,
            }),
        }
    }

    /// 记录代表次已失效（尝试被暂停/取消/重排）。
    fn stale(&self) -> bool {
        self.generation.load(Ordering::SeqCst) != self.attempt
    }

    /// 记录增量；窗口满 100ms 时发送一次聚合进度（≤10Hz）。
    fn report(&self, delta: u64) {
        if delta == 0 || self.stale() {
            return;
        }
        let event = {
            let mut state = self.state.lock().expect("progress state poisoned");
            if state.finished {
                return;
            }
            state.total = state.total.saturating_add(delta);
            state.pending = state.pending.saturating_add(delta);
            let current = self.base.saturating_add(state.total);
            self.observed.store(current, Ordering::SeqCst);
            let elapsed = Instant::now().saturating_duration_since(state.window_start);
            if elapsed >= PROGRESS_WINDOW {
                let event = TransferEvent::Progress {
                    id: self.id,
                    bytes_done: current,
                    size: self.size,
                    speed_bps: speed_bps(state.pending, elapsed),
                };
                state.pending = 0;
                state.window_start = Instant::now();
                Some(event)
            } else {
                None
            }
        };
        if let Some(event) = event {
            (self.emit)(event);
        }
    }

    /// 收尾：窗口余量必发（最后一次进度事件先于 done 事件）。
    fn finish(&self) {
        let event = {
            let mut state = self.state.lock().expect("progress state poisoned");
            state.finished = true;
            if self.stale() {
                state.pending = 0;
                None
            } else if state.pending > 0 {
                let current = self.base.saturating_add(state.total);
                let elapsed = Instant::now().saturating_duration_since(state.window_start);
                let speed = speed_bps(state.pending, elapsed);
                state.pending = 0;
                Some(TransferEvent::Progress {
                    id: self.id,
                    bytes_done: current,
                    size: self.size,
                    speed_bps: speed,
                })
            } else {
                None
            }
        };
        if let Some(event) = event {
            (self.emit)(event);
        }
    }

    fn bytes_done(&self) -> u64 {
        self.observed.load(Ordering::SeqCst)
    }
}

/// 平均速率（字节/秒）；窗口过短时按 0 处理，避免除零。
fn speed_bps(bytes: u64, elapsed: Duration) -> u64 {
    let seconds = elapsed.as_secs_f64();
    if seconds <= f64::EPSILON {
        0
    } else {
        (bytes as f64 / seconds).round() as u64
    }
}

#[cfg(test)]
mod gate_tests {
    //! 并发闸门单元测试：上限、释放、动态调整与无丢失唤醒（brief Step 1）。

    use std::sync::atomic::AtomicUsize;
    use std::time::Duration;

    use tokio::time::timeout;

    use super::*;

    fn gate(limit: usize) -> Arc<ConcurrencyGate> {
        Arc::new(ConcurrencyGate::new(limit))
    }

    #[test]
    fn try_acquire_respects_limit_and_drop_releases_slot() {
        let gate = gate(2);
        let first = gate.try_acquire().expect("first slot");
        let second = gate.try_acquire().expect("second slot");
        assert!(
            gate.try_acquire().is_none(),
            "no third slot while limit is 2"
        );
        drop(first);
        let third = gate.try_acquire().expect("released slot is reusable");
        drop(second);
        drop(third);
        let fourth = gate.try_acquire().expect("slot back after all permits drop");
        drop(fourth);
    }

    #[tokio::test]
    async fn acquire_waits_until_a_permit_is_released() {
        let gate = gate(1);
        let permit = gate.try_acquire().expect("first slot");
        let waiter = {
            let gate = Arc::clone(&gate);
            tokio::spawn(async move {
                let _permit = gate.acquire().await;
            })
        };
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!waiter.is_finished(), "waiter blocks while the slot is taken");
        drop(permit);
        timeout(Duration::from_secs(2), waiter)
            .await
            .expect("waiter woken by release")
            .expect("waiter joined");
    }

    #[tokio::test]
    async fn raising_limit_wakes_waiting_tasks() {
        let gate = gate(1);
        let permit = gate.try_acquire().expect("first slot");
        let waiters: Vec<_> = (0..2)
            .map(|_| {
                let gate = Arc::clone(&gate);
                tokio::spawn(async move {
                    let _permit = gate.acquire().await;
                })
            })
            .collect();
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(waiters.iter().all(|waiter| !waiter.is_finished()));

        gate.set_limit(3);
        for waiter in waiters {
            timeout(Duration::from_secs(2), waiter)
                .await
                .expect("waiter woken by raised limit")
                .expect("waiter joined");
        }
        drop(permit);
    }

    #[test]
    fn lowering_limit_keeps_granted_permits_and_blocks_new() {
        let gate = gate(3);
        let first = gate.try_acquire().expect("first slot");
        let second = gate.try_acquire().expect("second slot");
        let third = gate.try_acquire().expect("third slot");

        gate.set_limit(1);
        assert!(
            gate.try_acquire().is_none(),
            "no new slot while three permits are out"
        );
        drop(first);
        assert!(gate.try_acquire().is_none(), "two running still exceed limit 1");
        drop(second);
        assert!(gate.try_acquire().is_none(), "one running still reaches limit 1");
        drop(third);
        let permit = gate.try_acquire().expect("slot admitted after drain");
        assert!(gate.try_acquire().is_none(), "new limit is one");
        drop(permit);
    }

    #[test]
    fn raising_limit_admits_only_up_to_new_limit_when_running_exceeds_old() {
        let gate = gate(3);
        let first = gate.try_acquire().expect("first slot");
        let second = gate.try_acquire().expect("second slot");
        let third = gate.try_acquire().expect("third slot");
        gate.set_limit(1);
        // 3 个 permit 在降低上限后仍持有；提高到 2 仍不容纳全部。
        gate.set_limit(2);
        assert!(gate.try_acquire().is_none(), "running 3 exceeds limit 2");
        drop(first);
        assert!(gate.try_acquire().is_none(), "running 2 reaches limit 2");
        drop(second);
        let admitted = gate
            .try_acquire()
            .expect("running 1 is below the new limit 2");
        assert!(gate.try_acquire().is_none(), "limit 2 reached again");
        drop(third);
        drop(admitted);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn many_waiters_all_acquire_without_lost_wakeups() {
        const TASKS: usize = 24;
        const LIMIT: usize = 2;
        let gate = gate(LIMIT);
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..TASKS {
            let gate = Arc::clone(&gate);
            let active = Arc::clone(&active);
            let peak = Arc::clone(&peak);
            handles.push(tokio::spawn(async move {
                let _permit = gate.acquire().await;
                let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(current, Ordering::SeqCst);
                tokio::task::yield_now().await;
                active.fetch_sub(1, Ordering::SeqCst);
            }));
        }
        for handle in handles {
            timeout(Duration::from_secs(5), handle)
                .await
                .expect("no lost wakeup under churn")
                .expect("task joined");
        }
        assert!(
            peak.load(Ordering::SeqCst) <= LIMIT,
            "concurrent holders never exceeded the limit"
        );
        // 所有 permit 已归还：可再次占满 LIMIT 个槽位。
        let first = gate.try_acquire().expect("slot returned");
        let second = gate.try_acquire().expect("slot returned");
        assert!(gate.try_acquire().is_none());
        drop((first, second));
    }
}
