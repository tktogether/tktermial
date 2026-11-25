//! Task 3 集成测试：TransferService（队列/并发/暂停/进度节流）。
//!
//! 全部用例注入假传输函数（可推送进度、可被取消信号打断），不依赖真实
//! 主机/网络，也不依赖 Tauri 运行时。覆盖 brief Step 1：
//! 1. 全局并发上限 3（同时 Running ≤ 3）；
//! 2. pause → Paused 且 offset 保留（.part 不删）；
//! 3. resume 从权威 offset（.part 实际长度）续传并完成；
//! 4. .part 实际长度与存储 offset 不一致时，按实际长度重新判定恢复点；
//! 5. cancel 终止任务并删除 .part、从队列移除；
//! 6. on_session_closed → 该会话 Running 任务 → Paused；
//! 7. 进度节流：1ms/次 × 200 次进度 → 单任务进度事件 ≤ 21；
//! 8. 源指纹变化 → resume 拒绝（置 Failed 并说明，不发起第二次传输）；
//! 9. finalize 失败 → Failed 且保留 .part（成功才置 Done）；
//! 10. finalize 期间 pause → 拒绝改写，收尾完成优先（终态 Done、目标存在）；
//! 11. 不等待旧 writer 停止即 resume → 新 writer 等旧 writer 退出后再探测，
//!     不重叠写、不使用陈旧 offset。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tk_core::ssh::{BandwidthLimiter, TransferFingerprint};
use tktermial_lib::commands::verify_transfer_complete;
use tktermial_lib::transfers::{
    CancellationToken, Direction, EventEmitter, FinalizeFn, FingerprintProbe, PartLenProbe,
    ProgressFn, RemovePartFn, TransferEvent, TransferFuture, TransferHooks, TransferItem,
    TransferJob, TransferRunner, TransferService, TransferState, DEFAULT_BANDWIDTH_KBPS,
    DEFAULT_CONCURRENT_TRANSFERS, MAX_BANDWIDTH_KBPS, MAX_CONCURRENT_TRANSFERS,
    MIN_BANDWIDTH_KBPS, MIN_CONCURRENT_TRANSFERS,
};
use tokio::sync::{mpsc, watch};

/// 单条等待条件的超时。
const WAIT: Duration = Duration::from_secs(10);

/// 假传输行为。
#[derive(Clone, Debug)]
enum FakeMode {
    /// 阻塞到 gate 放行或取消（并发用例：让任务停在传输中）。
    Block,
    /// 从 job.offset 起按 chunk 推进至 size，每次 sleep delay 后回调进度。
    Stream { chunk: u64, delay: Duration },
    /// 只交付 `copied` 字节即正常返回（模拟源被截断的短传输）。
    Short { copied: u64 },
}

/// 注入假传输的共享记录。
struct Fake {
    mode: FakeMode,
    /// 当前同时传输数（假传输函数进入/退出时增减）。
    active: AtomicUsize,
    /// 观测到的同时传输峰值。
    max_active: AtomicUsize,
    /// 每次传输入口记录 `(id, offset)`。
    starts: Mutex<Vec<(u64, u64)>>,
    /// 每次传输入口的完整任务快照（尝试级设置证据，如 SHA256 校验开关）。
    jobs: Mutex<Vec<TransferJob>>,
    /// 每次传输入口记录 `(id, 入口时同时传输数)`（并发准入证据）。
    start_active: Mutex<Vec<(u64, usize)>>,
    /// `.part` 实际长度（按 part_path）；权威续传点由服务读取。
    written: Mutex<HashMap<String, u64>>,
    /// 源指纹（测试可中途修改以模拟源变化）。
    fingerprint: Mutex<TransferFingerprint>,
    /// 非 None 时 finalize 返回该错误（模拟 rename 失败）。
    finalize_error: Mutex<Option<String>>,
    /// finalize 是否等待 gate（模拟 rename 的真实网络耗时窗口）。
    finalize_waits: AtomicBool,
    /// finalize 进入次数（测试据此确认收尾已开始）。
    finalize_calls: AtomicUsize,
    /// 每个 `.part` 同时写入的 writer 数与观测峰值（重叠写检测）。
    writers: Mutex<HashMap<String, usize>>,
    max_writers: Mutex<HashMap<String, usize>>,
    /// 取消后模拟在途块落地并延迟退出（制造旧 writer 尚未停止的窗口）。
    stop_grace: Mutex<Duration>,
    /// finalize 成功后“目标文件”存在性（remote_path → size）。
    targets: Mutex<HashMap<String, u64>>,
    /// finalize 回调收到的 part_path。
    finalized: Mutex<Vec<String>>,
    /// remove_part 回调收到的 part_path。
    removed: Mutex<Vec<String>>,
    /// 服务发出的事件。
    events: Mutex<Vec<TransferEvent>>,
    /// Block 模式放行闸门。
    gate: watch::Receiver<bool>,
    /// 每次传输退出时发送 `(id, 退出时 .part 长度)`。
    stop_tx: mpsc::UnboundedSender<(u64, u64)>,
}

impl Fake {
    /// 假传输函数。
    async fn run(
        &self,
        job: TransferJob,
        progress: ProgressFn,
        token: CancellationToken,
    ) -> Result<(), String> {
        let active = self.active.fetch_add(1, Ordering::SeqCst) + 1;
        self.max_active.fetch_max(active, Ordering::SeqCst);
        self.starts
            .lock()
            .expect("starts lock")
            .push((job.id, job.offset));
        self.jobs
            .lock()
            .expect("jobs lock")
            .push(job.clone());
        self.start_active
            .lock()
            .expect("start active lock")
            .push((job.id, active));
        let mut written = job.offset;
        let part = job.part_path.clone();
        self.written
            .lock()
            .expect("written lock")
            .insert(part.clone(), written);
        {
            let mut writers = self.writers.lock().expect("writers lock");
            let count = writers.entry(part.clone()).or_insert(0);
            *count += 1;
            let current = *count;
            let mut max = self.max_writers.lock().expect("max writers lock");
            let peak = max.entry(part.clone()).or_insert(0);
            if current > *peak {
                *peak = current;
            }
        }

        match self.mode.clone() {
            FakeMode::Block => {
                let mut gate = self.gate.clone();
                loop {
                    if *gate.borrow() {
                        break;
                    }
                    tokio::select! {
                        _ = token.cancelled() => break,
                        changed = gate.changed() => {
                            if changed.is_err() {
                                break;
                            }
                        }
                    }
                }
            }
            FakeMode::Stream { chunk, delay } => {
                let grace = *self.stop_grace.lock().expect("stop grace lock");
                while written < job.size {
                    if token.is_cancelled() {
                        self.stop_after_cancel(&part, &mut written, job.size, chunk, &progress, grace)
                            .await;
                        break;
                    }
                    tokio::select! {
                        _ = token.cancelled() => {
                            self.stop_after_cancel(&part, &mut written, job.size, chunk, &progress, grace)
                                .await;
                            break;
                        },
                        _ = tokio::time::sleep(delay) => {}
                    }
                    let n = chunk.min(job.size - written);
                    written += n;
                    self.written
                        .lock()
                        .expect("written lock")
                        .insert(part.clone(), written);
                    progress(n);
                }
            }
            FakeMode::Short { copied } => {
                written = job.offset.saturating_add(copied);
                self.written
                    .lock()
                    .expect("written lock")
                    .insert(part.clone(), written);
                progress(copied);
            }
        }

        {
            let remaining = {
                let mut writers = self.writers.lock().expect("writers lock");
                let count = writers.entry(part.clone()).or_insert(0);
                *count = count.saturating_sub(1);
                *count
            };
            if remaining == 0 {
                self.writers.lock().expect("writers lock").remove(&part);
            }
        }
        self.active.fetch_sub(1, Ordering::SeqCst);
        let _ = self.stop_tx.send((job.id, written));
        match self.mode {
            FakeMode::Short { copied } => verify_transfer_complete(&job, copied),
            _ => Ok(()),
        }
    }

    /// 取消后模拟“在途块已落地 + 一次网络往返延迟”才退出。
    async fn stop_after_cancel(
        &self,
        part_path: &str,
        written: &mut u64,
        size: u64,
        chunk: u64,
        progress: &ProgressFn,
        grace: Duration,
    ) {
        if grace.is_zero() {
            return;
        }
        if *written < size {
            let n = chunk.min(size - *written);
            *written += n;
            self.written
                .lock()
                .expect("written lock")
                .insert(part_path.to_owned(), *written);
            progress(n);
        }
        tokio::time::sleep(grace).await;
    }

    /// 该 `.part` 观测到的同时 writer 峰值。
    fn max_writers_for(&self, part_path: &str) -> usize {
        self.max_writers
            .lock()
            .expect("max writers lock")
            .get(part_path)
            .copied()
            .unwrap_or(0)
    }

    /// `.part` 当前记录长度（未记录为 0）。
    fn written_at(&self, part_path: &str) -> u64 {
        self.written
            .lock()
            .expect("written lock")
            .get(part_path)
            .copied()
            .unwrap_or(0)
    }

    /// 覆盖 `.part` 长度（模拟元数据与盘上不一致）。
    fn set_written(&self, part_path: &str, size: u64) {
        self.written
            .lock()
            .expect("written lock")
            .insert(part_path.to_owned(), size);
    }

    /// 修改源指纹（模拟源文件/远端文件在暂停后发生变化）。
    fn change_fingerprint(&self) {
        let mut fingerprint = self.fingerprint.lock().expect("fingerprint lock");
        fingerprint.size = fingerprint.size.saturating_add(1);
        fingerprint.mtime_secs = Some(
            fingerprint
                .mtime_secs
                .unwrap_or(1)
                .saturating_add(1),
        );
    }

    fn events_for(&self, id: u64) -> Vec<TransferEvent> {
        self.events
            .lock()
            .expect("events lock")
            .iter()
            .filter(|event| match event {
                TransferEvent::Progress { id: event_id, .. }
                | TransferEvent::Done { id: event_id, .. } => *event_id == id,
            })
            .cloned()
            .collect()
    }
}

/// 构造假传输记录与配套接收端：`(fake, stop_rx, gate_tx)`。
fn make_fake(
    mode: FakeMode,
    size: u64,
) -> (
    Arc<Fake>,
    mpsc::UnboundedReceiver<(u64, u64)>,
    watch::Sender<bool>,
) {
    let (gate_tx, gate_rx) = watch::channel(false);
    let (stop_tx, stop_rx) = mpsc::unbounded_channel();
    let fake = Arc::new(Fake {
        mode,
        active: AtomicUsize::new(0),
        max_active: AtomicUsize::new(0),
        starts: Mutex::new(Vec::new()),
        jobs: Mutex::new(Vec::new()),
        start_active: Mutex::new(Vec::new()),
        written: Mutex::new(HashMap::new()),
        fingerprint: Mutex::new(TransferFingerprint {
            size,
            mtime_secs: Some(1_700_000_000),
        }),
        finalize_error: Mutex::new(None),
        finalize_waits: AtomicBool::new(false),
        finalize_calls: AtomicUsize::new(0),
        writers: Mutex::new(HashMap::new()),
        max_writers: Mutex::new(HashMap::new()),
        stop_grace: Mutex::new(Duration::ZERO),
        targets: Mutex::new(HashMap::new()),
        finalized: Mutex::new(Vec::new()),
        removed: Mutex::new(Vec::new()),
        events: Mutex::new(Vec::new()),
        gate: gate_rx,
        stop_tx,
    });
    (fake, stop_rx, gate_tx)
}

/// 以假传输记录装配 TransferService。
/// 以假传输记录装配注入钩子（`make_service` 与带宽用例共用）。
fn make_hooks(fake: &Arc<Fake>) -> TransferHooks {
    let emit: EventEmitter = {
        let fake = Arc::clone(fake);
        Arc::new(move |event| fake.events.lock().expect("events lock").push(event))
    };
    let fingerprint: FingerprintProbe = {
        let fake = Arc::clone(fake);
        Arc::new(move |_item: TransferItem| {
            Ok(fake.fingerprint.lock().expect("fingerprint lock").clone())
        })
    };
    let part_len: PartLenProbe = {
        let fake = Arc::clone(fake);
        Arc::new(move |item: TransferItem| {
            let length = fake.written_at(&item.part_path);
            Box::pin(async move { Ok(length) }) as TransferFuture<Result<u64, String>>
        })
    };
    let transfer: TransferRunner = {
        let fake = Arc::clone(fake);
        Arc::new(
            move |job: TransferJob, progress: ProgressFn, token: CancellationToken| {
                let fake = Arc::clone(&fake);
                Box::pin(async move { fake.run(job, progress, token).await })
                    as TransferFuture<Result<(), String>>
            },
        )
    };
    let finalize: FinalizeFn = {
        let fake = Arc::clone(fake);
        Arc::new(move |item: TransferItem| {
            let fake = Arc::clone(&fake);
            Box::pin(async move {
                fake.finalize_calls.fetch_add(1, Ordering::SeqCst);
                if fake.finalize_waits.load(Ordering::SeqCst) {
                    let mut gate = fake.gate.clone();
                    loop {
                        if *gate.borrow() {
                            break;
                        }
                        if gate.changed().await.is_err() {
                            break;
                        }
                    }
                }
                if let Some(error) = fake
                    .finalize_error
                    .lock()
                    .expect("finalize error lock")
                    .clone()
                {
                    return Err(error);
                }
                fake.targets
                    .lock()
                    .expect("targets lock")
                    .insert(item.remote_path.clone(), item.size);
                fake.finalized
                    .lock()
                    .expect("finalized lock")
                    .push(item.part_path);
                Ok(())
            }) as TransferFuture<Result<(), String>>
        })
    };
    let remove_part: RemovePartFn = {
        let fake = Arc::clone(fake);
        Arc::new(move |item: TransferItem| {
            let fake = Arc::clone(&fake);
            Box::pin(async move {
                fake.written
                    .lock()
                    .expect("written lock")
                    .remove(&item.part_path);
                fake.removed
                    .lock()
                    .expect("removed lock")
                    .push(item.part_path);
                Ok(())
            }) as TransferFuture<Result<(), String>>
        })
    };
    TransferHooks {
        transfer,
        finalize,
        remove_part,
        fingerprint,
        part_len,
        emit,
    }
}

/// 以假传输记录装配默认 TransferService（带宽不限）。
fn make_service(fake: &Arc<Fake>) -> TransferService {
    TransferService::new(make_hooks(fake))
}

/// 以假传输记录 + 注入的共享限速器装配 TransferService。
fn make_service_with_bandwidth(
    fake: &Arc<Fake>,
    bandwidth: Arc<BandwidthLimiter>,
) -> TransferService {
    TransferService::new_with_bandwidth(make_hooks(fake), bandwidth)
}

fn item(session_id: u64, part_path: &str, size: u64) -> TransferItem {
    TransferItem {
        id: 0,
        session_id,
        direction: Direction::Upload,
        local_path: format!("/local/{part_path}"),
        remote_path: format!("/remote/{part_path}"),
        part_path: part_path.to_owned(),
        size,
        offset: 0,
        state: TransferState::Queued,
        error: None,
        fingerprint: None,
        overwrite_authorized: false,
    }
}

fn find(service: &TransferService, id: u64) -> TransferItem {
    service
        .list()
        .into_iter()
        .find(|item| item.id == id)
        .expect("transfer item present")
}

fn count_state(service: &TransferService, state: TransferState) -> usize {
    service
        .list()
        .iter()
        .filter(|item| item.state == state)
        .count()
}

async fn eventually(mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    loop {
        if check() {
            return;
        }
        assert!(Instant::now() < deadline, "condition not met within {WAIT:?}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

async fn next_stop(
    stops: &mut mpsc::UnboundedReceiver<(u64, u64)>,
) -> (u64, u64) {
    tokio::time::timeout(WAIT, stops.recv())
        .await
        .expect("stop notification within timeout")
        .expect("stop notification channel open")
}

/// 1. 全局并发上限 3：同时 Running ≤3，其余保持 Queued。
#[tokio::test]
async fn concurrency_is_capped_at_three_globally() {
    let (fake, _stops, gate) = make_fake(FakeMode::Block, 0);
    let service = make_service(&fake);
    for index in 0..6u64 {
        service.add(item(1, &format!("concurrent-{index}.part"), 0));
    }

    eventually(|| count_state(&service, TransferState::Running) == 3).await;
    assert_eq!(count_state(&service, TransferState::Queued), 3);
    assert_eq!(fake.max_active.load(Ordering::SeqCst), 3, "three transfers started");
    // 保持一段时间，确认没有第 4 个任务进入 Running。
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(count_state(&service, TransferState::Running) <= 3);
    assert_eq!(service.list().len(), 6);

    gate.send(true).expect("release blocked transfers");
    eventually(|| count_state(&service, TransferState::Done) == 6).await;
    assert!(fake.max_active.load(Ordering::SeqCst) <= 3, "global cap held");
}

/// 2. pause 后状态 Paused、offset 保留、.part 不删；resume 从实际 .part 长度续传。
#[tokio::test]
async fn pause_keeps_offset_and_resume_continues_from_part() {
    let (fake, mut stops, _gate) = make_fake(
        FakeMode::Stream { chunk: 20_000, delay: Duration::from_millis(2) },
        200_000,
    );
    let service = make_service(&fake);
    let part = "pause-resume.part";
    let id = service.add(item(1, part, 200_000));

    eventually(|| find(&service, id).offset >= 3_000).await;
    let before_pause = find(&service, id);
    assert_eq!(before_pause.state, TransferState::Running);

    service.pause(id).expect("pause running transfer");
    let paused = find(&service, id);
    assert_eq!(paused.state, TransferState::Paused);
    assert!(paused.offset >= 3_000, "offset retained: {}", paused.offset);
    assert!(paused.error.is_none());
    assert!(
        fake.written_at(part) >= paused.offset,
        "part never trails retained offset"
    );

    let (stop_id, written) = next_stop(&mut stops).await;
    assert_eq!(stop_id, id);
    assert!(written >= paused.offset);
    assert_eq!(find(&service, id).offset, paused.offset, "offset unchanged while stopped");
    assert!(fake.written.lock().expect("written lock").contains_key(part), ".part retained");

    service.resume(id).expect("resume paused transfer");
    eventually(|| find(&service, id).state == TransferState::Done).await;
    let resumed = find(&service, id);
    assert_eq!(resumed.offset, 200_000);
    assert!(resumed.error.is_none());
    let starts = fake.starts.lock().expect("starts lock").clone();
    assert_eq!(starts.len(), 2, "two transfer attempts");
    assert_eq!(starts[1], (id, written), "resume starts from authoritative part size");
    assert_eq!(fake.finalized.lock().expect("finalized lock").len(), 1);
}

/// 3. 存储 offset 与 .part 实际长度不一致时，以实际长度重新判定恢复点。
#[tokio::test]
async fn resume_realigns_to_actual_part_size() {
    let (fake, mut stops, _gate) = make_fake(
        FakeMode::Stream { chunk: 20_000, delay: Duration::from_millis(2) },
        200_000,
    );
    let service = make_service(&fake);
    let part = "align-resume.part";
    let id = service.add(item(1, part, 200_000));

    eventually(|| find(&service, id).offset >= 5_000).await;
    service.pause(id).expect("pause running transfer");
    let paused = find(&service, id);
    let (_, stopped_at) = next_stop(&mut stops).await;
    assert!(stopped_at >= paused.offset);

    // 元数据（存储 offset）领先于盘上实际 .part：恢复点必须按实际长度重算。
    fake.set_written(part, 2_000);
    assert!(paused.offset > 2_000, "stored offset deliberately ahead of part");

    service.resume(id).expect("resume with stale offset");
    eventually(|| find(&service, id).state == TransferState::Done).await;
    let resumed = find(&service, id);
    assert_eq!(resumed.offset, 200_000);
    let starts = fake.starts.lock().expect("starts lock").clone();
    assert_eq!(starts.len(), 2);
    assert_eq!(starts[1].1, 2_000, "resume offset follows actual part size, not stored offset");
}

/// 3b. 恢复请求沿用旧 `.part`：runner 从盘上实际长度起传（不信任请求 offset）。
#[tokio::test]
async fn restore_with_supplied_part_path_starts_from_actual_length() {
    let (fake, _stops, _gate) = make_fake(
        FakeMode::Stream { chunk: 20_000, delay: Duration::from_millis(2) },
        200_000,
    );
    let service = make_service(&fake);
    let part = "restore-existing.42.part";
    fake.set_written(part, 80_000);

    let mut transfer = item(1, part, 200_000);
    transfer.offset = 150_000; // 旧进度元数据故意领先于实际 .part
    let id = service.add(transfer);

    eventually(|| find(&service, id).state == TransferState::Done).await;
    let starts = fake.starts.lock().expect("starts lock").clone();
    assert_eq!(starts.len(), 1, "restore starts one attempt");
    assert_eq!(
        starts[0].1, 80_000,
        "runner starts from actual .part length, not requested offset"
    );
    assert_eq!(fake.finalized.lock().expect("finalized lock").len(), 1);
    assert_eq!(find(&service, id).offset, 200_000);
}

/// 3c. 恢复 part 超过源大小：启动前 Failed，不再传输/收尾。
#[tokio::test]
async fn restore_part_longer_than_source_fails_before_transfer() {
    let (fake, _stops, _gate) = make_fake(FakeMode::Block, 100_000);
    let service = make_service(&fake);
    let part = "restore-oversized.42.part";
    fake.set_written(part, 150_000);

    let mut transfer = item(1, part, 100_000);
    transfer.offset = 150_000;
    let id = service.add(transfer);

    eventually(|| find(&service, id).state == TransferState::Failed).await;
    let failed = find(&service, id);
    assert!(
        failed
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("exceeds source size"),
        "reason: {:?}",
        failed.error
    );
    assert!(
        fake.starts.lock().expect("starts lock").is_empty(),
        "oversized part must not start a transfer"
    );
    assert_eq!(
        fake.finalize_calls.load(Ordering::SeqCst),
        0,
        "oversized part must not finalize"
    );
}

/// 4. cancel 终止任务、删除 .part 并移除队列条目；不触发 finalize。
#[tokio::test]
async fn cancel_removes_part_and_queue_entry() {
    let (fake, _stops, _gate) = make_fake(FakeMode::Block, 10_000);
    let service = make_service(&fake);
    let part = "cancel.part";
    let id = service.add(item(1, part, 10_000));
    eventually(|| find(&service, id).state == TransferState::Running).await;
    fake.set_written(part, 1_024);

    service.cancel(id).expect("cancel running transfer");
    eventually(|| fake.removed.lock().expect("removed lock").contains(&part.to_owned())).await;
    eventually(|| service.list().iter().all(|item| item.id != id)).await;
    assert_eq!(fake.finalized.lock().expect("finalized lock").len(), 0, "no finalize on cancel");
    assert!(!fake.written.lock().expect("written lock").contains_key(part), ".part deleted");
}

/// 5. 会话关闭：该会话 Running 任务转 Paused（offset 保留），之后 resume 拒绝。
#[tokio::test]
async fn session_close_pauses_running_transfer() {
    let (fake, mut stops, _gate) = make_fake(
        FakeMode::Stream { chunk: 20_000, delay: Duration::from_millis(2) },
        200_000,
    );
    let service = make_service(&fake);
    let part = "session-closed.part";
    let id = service.add(item(7, part, 200_000));
    eventually(|| find(&service, id).offset >= 3_000).await;

    service.on_session_closed(7);
    let paused = find(&service, id);
    assert_eq!(paused.state, TransferState::Paused);
    assert!(paused.offset >= 3_000, "offset retained on session close");
    let (stop_id, _written) = next_stop(&mut stops).await;
    assert_eq!(stop_id, id);
    assert_eq!(find(&service, id).state, TransferState::Paused);
    assert!(fake.finalized.lock().expect("finalized lock").is_empty());
    assert!(fake.written.lock().expect("written lock").contains_key(part), ".part retained");
    assert!(
        fake.events_for(id)
            .iter()
            .all(|event| !matches!(event, TransferEvent::Done { .. })),
        "pause is not a done event"
    );

    // 会话已关闭：resume 必须拒绝。
    assert!(service.resume(id).is_err());
}

/// 6. 进度节流：1ms/次 × 200 次进度 → 每任务进度事件 ≤21（10Hz×2s 窗口）。
///
/// 使用暂停的 Tokio 时钟：sleep(1ms) 按虚拟时间精确推进，窗口按虚拟时钟
/// 聚合（Windows 真实定时器粒度约 15.6ms，不能用于节流边界断言）。
#[tokio::test(start_paused = true)]
async fn progress_events_are_throttled_to_ten_hz() {
    let (fake, _stops, _gate) = make_fake(
        FakeMode::Stream { chunk: 1_000, delay: Duration::from_millis(1) },
        200_000,
    );
    let service = make_service(&fake);
    let part = "throttle.part";
    let id = service.add(item(1, part, 200_000));
    eventually(|| find(&service, id).state == TransferState::Done).await;

    let events = fake.events_for(id);
    let progress: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            TransferEvent::Progress { bytes_done, size, speed_bps, .. } => {
                Some((*bytes_done, *size, *speed_bps))
            }
            _ => None,
        })
        .collect();
    assert!(!progress.is_empty(), "progress events emitted");
    assert!(progress.len() <= 21, "200 progress callbacks throttled to ≤21 events: {}", progress.len());
    let last = *progress.last().expect("progress event");
    assert_eq!(last.0, 200_000, "final progress reaches total size");
    assert_eq!(last.1, 200_000, "payload size matches transfer size");
    assert!(
        progress.iter().all(|(bytes_done, _, _)| *bytes_done <= 200_000),
        "bytes_done never exceeds size"
    );
    assert!(
        events.iter().any(|event| matches!(event, TransferEvent::Done { id: done_id, ok: true, .. } if *done_id == id)),
        "done event after final progress"
    );
    // 事件顺序：done 必须是最后一个事件。
    assert!(matches!(events.last(), Some(TransferEvent::Done { .. })));
}

/// 8. 源指纹变化 → resume 拒绝：置 Failed 并说明原因，不发起第二次传输。
#[tokio::test]
async fn resume_rejected_when_source_fingerprint_changed() {
    let (fake, mut stops, _gate) = make_fake(
        FakeMode::Stream { chunk: 20_000, delay: Duration::from_millis(2) },
        200_000,
    );
    let service = make_service(&fake);
    let part = "fingerprint.part";
    let id = service.add(item(1, part, 200_000));
    eventually(|| find(&service, id).offset >= 3_000).await;
    service.pause(id).expect("pause running transfer");
    let (_, _written) = next_stop(&mut stops).await;
    let attempts_before = fake.starts.lock().expect("starts lock").len();

    fake.change_fingerprint();
    let rejection = service
        .resume(id)
        .expect_err("fingerprint change must reject resume synchronously");
    let rejection_text = rejection.to_string();
    assert!(
        rejection_text.contains("fingerprint") || rejection_text.contains("source changed"),
        "reason: {rejection_text}"
    );
    let failed = find(&service, id);
    assert_eq!(failed.state, TransferState::Failed);
    let error = failed.error.expect("failed transfer explains fingerprint change");
    assert!(error.contains("fingerprint") || error.contains("source changed"), "reason: {error}");
    assert_eq!(
        fake.starts.lock().expect("starts lock").len(),
        attempts_before,
        "fingerprint change blocks a second transfer attempt"
    );
    assert!(fake.written.lock().expect("written lock").contains_key(part), ".part retained for inspection");
    assert!(
        fake.events_for(id)
            .iter()
            .any(|event| matches!(event, TransferEvent::Done { ok: false, .. })),
        "failure reported via done event"
    );
}

/// 9. finalize（rename part→目标）失败 → Failed、保留 .part，且不发 ok=true。
#[tokio::test]
async fn finalize_failure_marks_failed_and_keeps_part() {
    let (fake, _stops, _gate) = make_fake(
        FakeMode::Stream { chunk: 20_000, delay: Duration::from_millis(2) },
        200_000,
    );
    *fake.finalize_error.lock().expect("finalize error lock") =
        Some("remote rename failed".to_owned());
    let service = make_service(&fake);
    let part = "finalize-failed.part";
    let id = service.add(item(1, part, 200_000));

    eventually(|| find(&service, id).state == TransferState::Failed).await;
    let failed = find(&service, id);
    let error = failed.error.expect("finalize failure explained");
    assert!(error.contains("finalize failed"), "reason: {error}");
    assert_eq!(failed.offset, 200_000);
    assert!(fake.finalized.lock().expect("finalized lock").is_empty());
    assert!(fake.written.lock().expect("written lock").contains_key(part), ".part retained");
    assert!(
        fake.events_for(id)
            .iter()
            .any(|event| matches!(event, TransferEvent::Done { ok: false, .. })),
        "failure reported via done event"
    );
}

/// 10. finalize 期间 pause：收尾已开始则拒绝暂停，完成优先。
#[tokio::test]
async fn pause_during_finalize_is_rejected_and_transfer_completes() {
    let (fake, _stops, gate) = make_fake(
        FakeMode::Stream { chunk: 20_000, delay: Duration::from_millis(2) },
        200_000,
    );
    fake.finalize_waits.store(true, Ordering::SeqCst);
    let service = make_service(&fake);
    let part = "pause-during-finalize.part";
    let remote = format!("/remote/{part}");
    let id = service.add(item(1, part, 200_000));

    eventually(|| fake.finalize_calls.load(Ordering::SeqCst) == 1).await;
    assert_eq!(find(&service, id).state, TransferState::Running);
    let rejection = service
        .pause(id)
        .expect_err("pause during finalize must be rejected");
    assert!(rejection.to_string().contains("finalizing"), "reason: {rejection}");
    assert_eq!(find(&service, id).state, TransferState::Running, "state untouched");

    gate.send(true).expect("release finalize");
    eventually(|| find(&service, id).state == TransferState::Done).await;
    let done = find(&service, id);
    assert_eq!(done.offset, 200_000);
    assert!(done.error.is_none());
    assert_eq!(fake.finalized.lock().expect("finalized lock").len(), 1);
    assert_eq!(
        fake.targets.lock().expect("targets lock").get(&remote),
        Some(&200_000),
        "target exists after rename"
    );
    assert_eq!(
        fake.starts.lock().expect("starts lock").len(),
        1,
        "no restarted transfer from zero"
    );
}

/// 11. 不等待旧 writer 退出即 resume：新尝试先等待旧尝试停止。
#[tokio::test]
async fn resume_without_waiting_for_stop_does_not_overlap_writers() {
    let (fake, mut stops, _gate) = make_fake(
        FakeMode::Stream { chunk: 20_000, delay: Duration::from_millis(2) },
        200_000,
    );
    // 取消后旧 writer 还会落一个在途块并延迟 200ms 才退出。
    *fake.stop_grace.lock().expect("stop grace lock") = Duration::from_millis(200);
    let service = make_service(&fake);
    let part = "resume-overlap.part";
    let id = service.add(item(1, part, 200_000));

    eventually(|| find(&service, id).offset >= 3_000).await;
    service.pause(id).expect("pause running transfer");
    // 故意不等待 next_stop：旧 writer 仍在 cancel grace 内。
    service.resume(id).expect("resume paused transfer immediately");
    eventually(|| find(&service, id).state == TransferState::Done).await;

    let starts = fake.starts.lock().expect("starts lock").clone();
    assert_eq!(starts.len(), 2, "exactly two writers");
    assert_eq!(
        fake.max_writers_for(part),
        1,
        "previous writer stopped before the next writer started"
    );
    let (_, old_stop) = next_stop(&mut stops).await;
    let (stop_id, new_stop) = next_stop(&mut stops).await;
    assert_eq!(stop_id, id);
    assert_eq!(
        starts[1].1, old_stop,
        "new writer offset must include bytes landed by the previous writer"
    );
    assert_eq!(new_stop, 200_000);
    let done = find(&service, id);
    assert_eq!(done.offset, 200_000);
    assert_eq!(fake.finalized.lock().expect("finalized lock").len(), 1);
}

/// 12. 短传输（源被截断）→ 完成大小校验拒绝收尾：Failed、目标未产生、
///     `.part` 保留（生产 runner 的校验由 [`verify_transfer_complete`] 覆盖）。
#[tokio::test]
async fn short_transfer_fails_without_finalize_and_keeps_part() {
    let (fake, _stops, _gate) = make_fake(FakeMode::Short { copied: 50_000 }, 200_000);
    let service = make_service(&fake);
    let part = "short-transfer.part";
    let remote = format!("/remote/{part}");
    let id = service.add(item(1, part, 200_000));

    eventually(|| find(&service, id).state == TransferState::Failed).await;
    let failed = find(&service, id);
    let error = failed.error.expect("short transfer explained");
    assert!(error.contains("size mismatch"), "reason: {error}");
    assert_eq!(failed.offset, 50_000, "authoritative short part length retained");
    assert_eq!(
        fake.finalize_calls.load(Ordering::SeqCst),
        0,
        "no finalize on incomplete transfer"
    );
    assert!(
        fake.targets.lock().expect("targets lock").get(&remote).is_none(),
        "target must not be produced from a short .part"
    );
    assert!(
        fake.written.lock().expect("written lock").contains_key(part),
        ".part retained"
    );
    assert!(
        fake.events_for(id)
            .iter()
            .any(|event| matches!(event, TransferEvent::Done { ok: false, .. })),
        "failure reported via done event"
    );
}

/// 12. 跨会话重绑：旧指纹与当前 probe 一致 → 复用旧 `.part` 续传，成功
/// 后把指纹同步到队列条目（供前端落盘与下次重绑）。
#[tokio::test]
async fn provided_fingerprint_matching_probe_reuses_part_and_syncs_item() {
    let (fake, mut stops, _gate) = make_fake(
        FakeMode::Stream {
            chunk: 10,
            delay: Duration::from_millis(1),
        },
        100,
    );
    let service = make_service(&fake);
    let part = "fingerprint-match.part";
    fake.set_written(part, 40);
    let expected = TransferFingerprint {
        size: 100,
        mtime_secs: Some(1_700_000_000),
    };
    let mut rebind = item(1, part, 100);
    rebind.offset = 40;
    rebind.fingerprint = Some(expected.clone());
    let id = service.add(rebind);

    eventually(|| find(&service, id).state == TransferState::Done).await;
    let _ = next_stop(&mut stops).await;
    let queued = find(&service, id);
    assert_eq!(
        queued.fingerprint,
        Some(expected),
        "confirmed fingerprint exposed for later persistence/rebind"
    );
    assert_eq!(
        fake.starts.lock().expect("starts lock").first().copied(),
        Some((id, 40)),
        "first attempt resumes from the actual .part length"
    );
    assert_eq!(
        fake.written_at(part),
        100,
        "reused .part completed to source size"
    );
    assert!(
        fake.targets
            .lock()
            .expect("targets lock")
            .contains_key("/remote/fingerprint-match.part"),
        "finalized target produced from resumed part"
    );
}

/// 13. 跨会话重绑：旧指纹与当前 probe 不一致 → 首次尝试启动前立即 Failed，
/// 不发起传输、不探测/改写 `.part`，旧凭据保留供用户排查。
#[tokio::test]
async fn provided_fingerprint_mismatch_fails_before_part_probe_and_keeps_part() {
    let (fake, _stops, _gate) = make_fake(
        FakeMode::Stream {
            chunk: 10,
            delay: Duration::from_millis(1),
        },
        100,
    );
    // 源已变化：当前 probe size/mtime 与旧指纹不同。
    fake.change_fingerprint();
    let service = make_service(&fake);
    let part = "fingerprint-mismatch.part";
    fake.set_written(part, 40);
    let recorded = TransferFingerprint {
        size: 100,
        mtime_secs: Some(1_700_000_000),
    };
    let mut rebind = item(1, part, 100);
    rebind.offset = 40;
    rebind.fingerprint = Some(recorded.clone());
    let id = service.add(rebind);

    eventually(|| find(&service, id).state == TransferState::Failed).await;
    let failed = find(&service, id);
    assert_eq!(
        failed.fingerprint,
        Some(recorded),
        "old credential retained on failure"
    );
    assert!(
        failed
            .error
            .as_deref()
            .is_some_and(|error| error.contains("fingerprint mismatch")),
        "failure explains the changed source: {:?}",
        failed.error
    );
    assert!(
        fake.starts.lock().expect("starts lock").is_empty(),
        "no transfer attempt started with a stale fingerprint"
    );
    assert_eq!(
        fake.written_at(part),
        40,
        ".part length untouched before fingerprint validation"
    );
    assert!(
        fake.removed.lock().expect("removed lock").is_empty(),
        "part must not be deleted on fingerprint mismatch"
    );
    assert!(
        fake.events_for(id)
            .iter()
            .any(|event| matches!(event, TransferEvent::Done { ok: false, .. })),
        "mismatch reported via done event"
    );
}

/// 14. 普通首传未提供指纹：首次尝试捕获当前 probe 并同步到队列条目
/// （DTO/list 由此可落盘，后续重绑才有凭据）。
#[tokio::test]
async fn first_attempt_without_provided_fingerprint_captures_and_exposes_it() {
    let (fake, mut stops, _gate) = make_fake(
        FakeMode::Stream {
            chunk: 10,
            delay: Duration::from_millis(1),
        },
        20,
    );
    let service = make_service(&fake);
    let id = service.add(item(1, "capture.part", 20));

    eventually(|| find(&service, id).state == TransferState::Done).await;
    let _ = next_stop(&mut stops).await;
    let captured = fake.fingerprint.lock().expect("fingerprint lock").clone();
    assert_eq!(
        find(&service, id).fingerprint,
        Some(captured),
        "first attempt fingerprint synced into item for persistence"
    );
}

/// 15. 并发默认值与可配置范围（brief：默认 3，范围 1–5）。
#[tokio::test]
async fn concurrency_defaults_to_three_and_rejects_out_of_range() {
    assert_eq!(MIN_CONCURRENT_TRANSFERS, 1);
    assert_eq!(MAX_CONCURRENT_TRANSFERS, 5);
    assert_eq!(DEFAULT_CONCURRENT_TRANSFERS, 3);

    let (fake, _stops, gate) = make_fake(FakeMode::Block, 0);
    let service = make_service(&fake);
    // 非法值拒绝且不改变现值：默认 3 仍然生效。
    for invalid in [0usize, 6, usize::MAX] {
        assert!(
            service.set_concurrency(invalid).is_err(),
            "limit {invalid} must be rejected"
        );
    }
    for index in 0..6u64 {
        service.add(item(1, &format!("invalid-{index}.part"), 0));
    }
    eventually(|| count_state(&service, TransferState::Running) == 3).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        count_state(&service, TransferState::Running),
        3,
        "default limit unchanged after invalid values"
    );
    assert_eq!(count_state(&service, TransferState::Queued), 3);
    gate.send(true).expect("release blocked transfers");
    eventually(|| count_state(&service, TransferState::Done) == 6).await;
}

/// 16. 并发设为 1：6 个任务同时最多 1 个 Running，其余排队；释放后串行完成。
#[tokio::test]
async fn concurrency_one_serializes_queued_transfers() {
    let (fake, _stops, gate) = make_fake(FakeMode::Block, 0);
    let service = make_service(&fake);
    service.set_concurrency(1).expect("limit 1 accepted");
    for index in 0..6u64 {
        service.add(item(1, &format!("serial-{index}.part"), 0));
    }
    eventually(|| count_state(&service, TransferState::Running) == 1).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(count_state(&service, TransferState::Running), 1);
    assert_eq!(count_state(&service, TransferState::Queued), 5);
    assert_eq!(
        fake.max_active.load(Ordering::SeqCst),
        1,
        "only one transfer entered the runner"
    );
    gate.send(true).expect("release blocked transfers");
    eventually(|| count_state(&service, TransferState::Done) == 6).await;
    assert_eq!(fake.max_active.load(Ordering::SeqCst), 1, "limit held");
}

/// 17. 并发设为 5：最多 5 个 Running，第 6 个保持排队。
#[tokio::test]
async fn concurrency_five_admits_five_transfers() {
    let (fake, _stops, gate) = make_fake(FakeMode::Block, 0);
    let service = make_service(&fake);
    service.set_concurrency(5).expect("limit 5 accepted");
    for index in 0..6u64 {
        service.add(item(1, &format!("five-{index}.part"), 0));
    }
    eventually(|| count_state(&service, TransferState::Running) == 5).await;
    eventually(|| fake.max_active.load(Ordering::SeqCst) == 5).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(count_state(&service, TransferState::Running), 5);
    assert_eq!(count_state(&service, TransferState::Queued), 1);
    assert_eq!(fake.max_active.load(Ordering::SeqCst), 5);
    gate.send(true).expect("release blocked transfers");
    eventually(|| count_state(&service, TransferState::Done) == 6).await;
}

/// 18. 运行中 3→1：已在运行的 3 个不中断（无 done、状态保持 Running）；
/// 释放后排队任务按新上限逐个准入，不再有重叠。
#[tokio::test]
async fn lowering_limit_keeps_running_and_serializes_remaining() {
    let (fake, _stops, gate) = make_fake(FakeMode::Block, 0);
    let service = make_service(&fake);
    for index in 0..6u64 {
        service.add(item(1, &format!("lower-{index}.part"), 0));
    }
    eventually(|| count_state(&service, TransferState::Running) == 3).await;

    service.set_concurrency(1).expect("lowering limit accepted");
    // 降低上限不中断：三个运行任务仍在 Running，取消/失败事件都未发出。
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        count_state(&service, TransferState::Running),
        3,
        "running transfers are not cancelled by lowering the limit"
    );
    assert_eq!(count_state(&service, TransferState::Queued), 3);
    assert!(
        !fake
            .events
            .lock()
            .expect("events lock")
            .iter()
            .any(|event| matches!(event, TransferEvent::Done { .. })),
        "no transfer finished while the gate is closed"
    );

    gate.send(true).expect("release blocked transfers");
    eventually(|| count_state(&service, TransferState::Done) == 6).await;

    // 前三项之后启动的任务入口处同时传输数必须 ≤1（新上限生效）。
    let start_active = fake.start_active.lock().expect("start active lock").clone();
    assert_eq!(start_active.len(), 6, "all six transfers ran");
    let tail: Vec<(u64, usize)> = start_active
        .iter()
        .copied()
        .filter(|(id, _)| *id >= 4)
        .collect();
    assert_eq!(tail.len(), 3);
    for (id, active) in tail {
        assert!(
            active <= 1,
            "queued transfer {id} started with {active} concurrent transfers"
        );
    }
    assert_eq!(
        fake.max_active.load(Ordering::SeqCst),
        3,
        "peak stays at the pre-lowering limit, never above"
    );
}

/// 19. 运行中 1→3：补唤醒令牌让两个排队任务立即启动，最多 3 个，无丢失唤醒。
#[tokio::test]
async fn raising_limit_admits_waiting_transfers() {
    let (fake, _stops, gate) = make_fake(FakeMode::Block, 0);
    let service = make_service(&fake);
    service.set_concurrency(1).expect("limit 1 accepted");
    for index in 0..6u64 {
        service.add(item(1, &format!("raise-{index}.part"), 0));
    }
    eventually(|| count_state(&service, TransferState::Running) == 1).await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(count_state(&service, TransferState::Queued), 5);

    service.set_concurrency(3).expect("raising limit accepted");
    eventually(|| count_state(&service, TransferState::Running) == 3).await;
    eventually(|| fake.max_active.load(Ordering::SeqCst) == 3).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(count_state(&service, TransferState::Running), 3);
    assert_eq!(count_state(&service, TransferState::Queued), 3);

    gate.send(true).expect("release blocked transfers");
    eventually(|| count_state(&service, TransferState::Done) == 6).await;
}

/// 20. pause/cancel 运行中的任务会释放并发槽位：排队任务继续启动。
#[tokio::test]
async fn pause_and_cancel_release_concurrency_slots() {
    let (fake, _stops, _gate) = make_fake(FakeMode::Block, 0);
    let service = make_service(&fake);
    service.set_concurrency(1).expect("limit 1 accepted");
    let a = service.add(item(1, "slot-a.part", 0));
    eventually(|| count_state(&service, TransferState::Running) == 1).await;
    let b = service.add(item(1, "slot-b.part", 0));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(count_state(&service, TransferState::Queued), 1, "b waits for the slot");

    // 暂停 a：运行中的尝试退出并释放 permit，b 准入。
    service.pause(a).expect("pause running transfer");
    eventually(|| find(&service, b).state == TransferState::Running).await;
    assert_eq!(find(&service, a).state, TransferState::Paused);

    let c = service.add(item(1, "slot-c.part", 0));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(count_state(&service, TransferState::Queued), 1, "c waits behind b");

    // 取消 b：清理完成后槽位释放，c 准入。
    service.cancel(b).expect("cancel running transfer");
    eventually(|| service.list().iter().all(|item| item.id != b)).await;
    eventually(|| find(&service, c).state == TransferState::Running).await;

    // 清理剩余任务，避免后台 attempt 在测试结束后继续运行。
    service.cancel(c).expect("cancel running transfer");
    service.cancel(a).expect("cancel paused transfer");
    eventually(|| service.list().is_empty()).await;
}

/// 21. 带宽设置：默认 0（不限）；0 / 64 / 1048576 接受，63 / 1048577 拒绝
/// 且不改变现值；KB/s 换算为字节/秒写入共享限速器（生产 runner 同一实例）。
#[tokio::test]
async fn bandwidth_setting_validates_range_and_updates_shared_limiter() {
    assert_eq!(DEFAULT_BANDWIDTH_KBPS, 0);
    assert_eq!(MIN_BANDWIDTH_KBPS, 64);
    assert_eq!(MAX_BANDWIDTH_KBPS, 1_048_576);

    let (fake, _stops, _gate) = make_fake(FakeMode::Block, 0);
    let limiter = Arc::new(BandwidthLimiter::new(0));
    let service = make_service_with_bandwidth(&fake, Arc::clone(&limiter));
    assert_eq!(service.bandwidth_limit_bytes_per_sec(), 0);
    assert_eq!(limiter.limit(), 0);

    service.set_bandwidth_kbps(64).expect("64 KB/s accepted");
    assert_eq!(service.bandwidth_limit_bytes_per_sec(), 64 * 1024);
    assert_eq!(
        limiter.limit(),
        64 * 1024,
        "service and runner share one limiter"
    );

    service
        .set_bandwidth_kbps(MAX_BANDWIDTH_KBPS)
        .expect("upper bound accepted");
    assert_eq!(limiter.limit(), MAX_BANDWIDTH_KBPS * 1024);

    for invalid in [63u64, MAX_BANDWIDTH_KBPS + 1, u64::MAX] {
        assert!(
            service.set_bandwidth_kbps(invalid).is_err(),
            "bandwidth {invalid} KB/s must be rejected"
        );
        assert_eq!(
            limiter.limit(),
            MAX_BANDWIDTH_KBPS * 1024,
            "invalid value must not change the current limit"
        );
    }

    service.set_bandwidth_kbps(0).expect("0 = unlimited");
    assert_eq!(limiter.limit(), 0);
    assert!(
        limiter.reserve(1024).is_none(),
        "unlimited limit must not reserve budget"
    );
}

/// 22. 默认服务（new）带宽不限。
#[tokio::test]
async fn bandwidth_defaults_to_unlimited() {
    let (fake, _stops, _gate) = make_fake(FakeMode::Block, 0);
    let service = make_service(&fake);
    assert_eq!(service.bandwidth_limit_bytes_per_sec(), 0);
}

/// 23. 完成 SHA256 校验开关：默认关闭；设置 true/false 生效；每次尝试启动
/// 时快照当前值（任务创建后改设置不影响此任务，重试读取新值）。
#[tokio::test]
async fn verify_sha256_flag_snapshots_into_each_attempt() {
    let (fake, _stops, gate) = make_fake(FakeMode::Block, 0);
    let service = make_service(&fake);
    assert!(!service.verify_sha256(), "verification defaults to off");

    let off_id = service.add(item(1, "verify-default-off.part", 0));
    eventually(|| job_of(&fake, off_id).is_some()).await;
    assert!(
        !job_of(&fake, off_id).expect("job recorded").verify_sha256,
        "attempt started with the default setting"
    );

    service.set_verify_sha256(true);
    assert!(service.verify_sha256());
    let on_id = service.add(item(1, "verify-enabled.part", 0));
    eventually(|| job_of(&fake, on_id).is_some()).await;
    assert!(
        job_of(&fake, on_id).expect("job recorded").verify_sha256,
        "attempt snapshots the enabled setting"
    );

    // 任务启动后关闭：进行中的任务不补校验，之后开始的尝试读取新值。
    service.set_verify_sha256(false);
    assert!(!service.verify_sha256());
    assert!(
        job_of(&fake, on_id).expect("job recorded").verify_sha256,
        "in-flight attempt keeps its snapshot"
    );
    let later_id = service.add(item(1, "verify-disabled.part", 0));
    eventually(|| job_of(&fake, later_id).is_some()).await;
    assert!(
        !job_of(&fake, later_id).expect("job recorded").verify_sha256,
        "later attempts use the new setting"
    );

    gate.send(true).expect("release blocked transfers");
    eventually(|| count_state(&service, TransferState::Done) == 3).await;
}

/// 24. 重试读取当前开关：失败任务在开启校验后重试，新尝试携带 true。
#[tokio::test]
async fn verify_sha256_flag_applies_to_retry_attempts() {
    let (fake, _stops, _gate) = make_fake(
        FakeMode::Stream {
            chunk: 1,
            delay: Duration::from_millis(1),
        },
        0,
    );
    let service = make_service(&fake);
    fake.finalize_error
        .lock()
        .expect("finalize error lock")
        .replace(String::from("injected finalize failure"));
    let id = service.add(item(1, "verify-retry.part", 0));
    eventually(|| find(&service, id).state == TransferState::Failed).await;
    assert!(
        !job_of(&fake, id)
            .expect("first attempt recorded")
            .verify_sha256,
        "first attempt ran with the default setting"
    );

    fake.finalize_error
        .lock()
        .expect("finalize error lock")
        .take();
    service.set_verify_sha256(true);
    service.retry(id).expect("retry failed transfer");
    eventually(|| {
        fake.jobs
            .lock()
            .expect("jobs lock")
            .iter()
            .filter(|job| job.id == id)
            .count()
            == 2
    })
    .await;
    let retry_verify_sha256 = {
        let jobs = fake.jobs.lock().expect("jobs lock");
        let attempts: Vec<&TransferJob> = jobs.iter().filter(|job| job.id == id).collect();
        attempts[1].verify_sha256
    };
    assert!(
        retry_verify_sha256,
        "retry attempt snapshots the enabled setting"
    );

    eventually(|| find(&service, id).state == TransferState::Done).await;
}

/// 记录中该任务的最近一次尝试快照。
fn job_of(fake: &Arc<Fake>, id: u64) -> Option<TransferJob> {
    fake.jobs
        .lock()
        .expect("jobs lock")
        .iter()
        .rev()
        .find(|job| job.id == id)
        .cloned()
}
