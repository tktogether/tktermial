//! 纯内存 SSH 监控采样服务（M3 B5 / M3b-2）。
//!
//! 关键约束：
//! - 零落盘、零同步、零新增事件推送源（由前端受控串行轮询 `monitor_sample`）。
//! - 每会话 `Semaphore(1).try_acquire_owned()` 防并发重叠（不排队、不堆积 `MaxSessions`）。
//! - 双重世代号（全局 `global_generation` + 每槽位 `generation` + `Arc::ptr_eq`）防止
//!   `clear_session` / `clear_all` 之后晚到的在途 `exec` 写回陈旧 `MonitorPrevRaw`。
//! - 锁序严格为 `registry -> slot.state`，均为同步短锁，绝不跨 `.await`。
//! - `MonitorSampleDto` 零主机名、零用户名、零口令、零原始 stdout；不打 stdout 原文日志。

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tk_core::monitor::{
    BaselineReason, CpuSample, DiskSample, LoadSample, MemorySample, MonitorPrevRaw,
    MonitorSampleOutcome, MonitorStatus, NetBaselineReason, NetworkSample, MONITOR_EXEC_TIMEOUT,
    MONITOR_MAX_STDERR_BYTES, MONITOR_MAX_STDOUT_BYTES, MONITOR_PROBE_COMMAND,
    classify_exec_error, parse_probe_output, sample_outcome_from_parse,
};
use tk_core::ssh::{ExecError, ExecOutput, SshExecClient};
use tokio::sync::Semaphore;

use crate::app_lock::{AppLockController, now_unix_millis};
use crate::session::{AppError, SessionId};

/// `monitor_sample` IPC 返回载荷（`camelCase`，零秘密、零主机名、零用户名）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorSampleDto {
    pub session_id: SessionId,
    pub sampled_at_ms: u64,
    pub status: MonitorStatus,
    pub baseline_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub baseline_reason: Option<BaselineReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub net_baseline_reason: Option<NetBaselineReason>,
    pub disk_unavailable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu: Option<CpuSample>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory: Option<MemorySample>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub load: Option<LoadSample>,
    pub disks: Vec<DiskSample>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network: Option<NetworkSample>,
}

impl MonitorSampleDto {
    /// 由 core [`MonitorSampleOutcome`] 构造 DTO。
    pub fn from_outcome(
        session_id: SessionId,
        sampled_at_ms: u64,
        outcome: MonitorSampleOutcome,
    ) -> Self {
        Self {
            session_id,
            sampled_at_ms,
            status: outcome.status,
            baseline_pending: outcome.baseline_pending,
            baseline_reason: outcome.baseline_reason,
            net_baseline_reason: outcome.net_baseline_reason,
            disk_unavailable: outcome.disk_unavailable,
            os_label: outcome.os_label,
            detail: outcome.detail,
            cpu: outcome.cpu,
            memory: outcome.memory,
            load: outcome.load,
            disks: outcome.disks,
            network: outcome.network,
        }
    }

    /// 构造非 `Ok` 状态 DTO。
    pub fn from_status(
        session_id: SessionId,
        status: MonitorStatus,
        os_label: Option<&str>,
        detail: Option<&str>,
    ) -> Self {
        Self::from_outcome(
            session_id,
            now_unix_millis(),
            MonitorSampleOutcome::from_status(status, os_label, detail),
        )
    }

    /// 同会话已有在途采样时的立即拒绝响应。
    pub fn busy(session_id: SessionId) -> Self {
        Self::from_status(session_id, MonitorStatus::Busy, None, None)
    }

    /// 会话不存在或已关闭。
    pub fn disconnected(session_id: SessionId) -> Self {
        Self::from_status(session_id, MonitorStatus::Disconnected, None, None)
    }

    /// 不支持的操作系统或本地 PTY 会话。
    pub fn unsupported_os(
        session_id: SessionId,
        os_label: Option<&str>,
        detail: Option<&str>,
    ) -> Self {
        Self::from_status(session_id, MonitorStatus::UnsupportedOs, os_label, detail)
    }
}

/// 可注入的只读 exec 抽象（生产走 [`SshExecClient`]，单测注入确定性替身）。
pub trait MonitorExec: Send + Sync {
    fn exec_bounded(
        &self,
        command: &str,
        timeout: Duration,
        max_stdout: usize,
        max_stderr: usize,
    ) -> impl Future<Output = Result<ExecOutput, ExecError>> + Send;
}

impl MonitorExec for SshExecClient {
    fn exec_bounded(
        &self,
        command: &str,
        timeout: Duration,
        max_stdout: usize,
        max_stderr: usize,
    ) -> impl Future<Output = Result<ExecOutput, ExecError>> + Send {
        SshExecClient::exec_bounded(self, command, timeout, max_stdout, max_stderr)
    }
}

struct SlotState {
    prev: Option<MonitorPrevRaw>,
    generation: u64,
}

struct SessionMonitorSlot {
    /// 单会话并发闸门：同一时刻最多允许 1 个在途 `exec`。
    in_flight: Arc<Semaphore>,
    state: Mutex<SlotState>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SlotCommitOutcome {
    Committed,
    GlobalCleared,
    SessionReplaced,
}

#[derive(Default)]
struct MonitorRegistry {
    slots: HashMap<SessionId, Arc<SessionMonitorSlot>>,
    /// 全局世代号：`clear_all` 递增，阻断旧在途请求写回。
    global_generation: u64,
}

/// 进程级纯内存监控采样协调器。
#[derive(Default)]
pub struct MonitorService {
    registry: Mutex<MonitorRegistry>,
}

impl MonitorService {
    pub fn new() -> Self {
        Self::default()
    }

    /// 使用 [`SshExecClient`] 执行单次有界监控采样（无锁屏守卫）。
    pub async fn sample_with_client(
        &self,
        session_id: SessionId,
        client: &SshExecClient,
    ) -> MonitorSampleDto {
        self.sample_with_exec(session_id, client, Instant::now(), now_unix_millis())
            .await
    }

    /// 使用 [`SshExecClient`] 执行单次有界监控采样，并在 `exec` 返回后、写回基准前
    /// 执行 `after_exec` 门禁检查（用于 `monitor_sample` 双重 `ensure_unlocked()`）。
    pub async fn sample_with_client_guarded<F>(
        &self,
        session_id: SessionId,
        client: &SshExecClient,
        after_exec: F,
    ) -> Result<MonitorSampleDto, AppError>
    where
        F: FnOnce() -> Result<(), AppError>,
    {
        self.sample_with_exec_guarded(
            session_id,
            client,
            Instant::now(),
            now_unix_millis(),
            after_exec,
        )
        .await
    }

    /// 使用注入执行器执行单次采样（便于确定性测试）。
    pub async fn sample_with_exec<E: MonitorExec>(
        &self,
        session_id: SessionId,
        exec: &E,
        now: Instant,
        sampled_at_ms: u64,
    ) -> MonitorSampleDto {
        self.sample_with_exec_guarded(session_id, exec, now, sampled_at_ms, || Ok(()))
            .await
            .expect("infallible guard")
    }

    /// 核心采样管线：
    /// 1. 获取/创建会话槽位并快照 `(global_generation, slot_generation, prev)`；
    /// 2. `Semaphore(1).try_acquire_owned()` 失败立即返回 `Busy`（绝不排队）；
    /// 3. 执行 compile-time 常量 [`MONITOR_PROBE_COMMAND`]（不持任何同步锁跨 `.await`）；
    /// 4. 执行后调用 `after_exec()`，若返回 `Err`（如锁屏途中触发），立即清理会话基准且不写回；
    /// 5. 写回前校验 `global_generation`、`Arc::ptr_eq` 与 `slot.generation` 三重一致。
    pub async fn sample_with_exec_guarded<E, F>(
        &self,
        session_id: SessionId,
        exec: &E,
        now: Instant,
        sampled_at_ms: u64,
        after_exec: F,
    ) -> Result<MonitorSampleDto, AppError>
    where
        E: MonitorExec,
        F: FnOnce() -> Result<(), AppError>,
    {
        let (slot, start_global_gen) = self.get_or_insert_slot(session_id);
        let Ok(_permit) = Arc::clone(&slot.in_flight).try_acquire_owned() else {
            return Ok(MonitorSampleDto::busy(session_id));
        };
        let (start_slot_gen, prev_snapshot) = {
            let st = slot.state.lock().expect("monitor slot state poisoned");
            (st.generation, st.prev.clone())
        };

        let exec_res = exec
            .exec_bounded(
                MONITOR_PROBE_COMMAND,
                MONITOR_EXEC_TIMEOUT,
                MONITOR_MAX_STDOUT_BYTES,
                MONITOR_MAX_STDERR_BYTES,
            )
            .await;

        if let Err(err) = after_exec() {
            self.clear_session(session_id);
            return Err(err);
        }

        // F-1：解析/映射前先校验世代号与槽位身份，避免对过期输出做无谓解析或返回旧 DTO。
        match self.check_slot_current(session_id, &slot, start_global_gen, start_slot_gen) {
            SlotCommitOutcome::Committed => {}
            SlotCommitOutcome::GlobalCleared => return Err(AppError::Locked),
            SlotCommitOutcome::SessionReplaced => {
                return Ok(MonitorSampleDto::disconnected(session_id));
            }
        }

        let output = match exec_res {
            Ok(output) => output,
            Err(err) => {
                let (status, detail) = classify_exec_error(&err);
                return match self.clear_slot_prev_if_current(
                    session_id,
                    &slot,
                    start_global_gen,
                    start_slot_gen,
                    status == MonitorStatus::Disconnected,
                ) {
                    SlotCommitOutcome::Committed => Ok(MonitorSampleDto::from_outcome(
                        session_id,
                        sampled_at_ms,
                        MonitorSampleOutcome::from_status(status, None, detail.as_deref()),
                    )),
                    SlotCommitOutcome::GlobalCleared => Err(AppError::Locked),
                    SlotCommitOutcome::SessionReplaced => {
                        Ok(MonitorSampleDto::disconnected(session_id))
                    }
                };
            }
        };

        let parsed = parse_probe_output(&output.stdout);
        let (outcome, next_prev) = sample_outcome_from_parse(parsed, prev_snapshot.as_ref(), now);
        match self.commit_prev_if_current(
            session_id,
            &slot,
            start_global_gen,
            start_slot_gen,
            next_prev,
        ) {
            SlotCommitOutcome::Committed => Ok(MonitorSampleDto::from_outcome(
                session_id,
                sampled_at_ms,
                outcome,
            )),
            SlotCommitOutcome::GlobalCleared => Err(AppError::Locked),
            SlotCommitOutcome::SessionReplaced => Ok(MonitorSampleDto::disconnected(session_id)),
        }
    }

    /// 清理单个会话的内存基准并递增槽位世代号，使晚到的旧采样无法写回。
    pub fn clear_session(&self, session_id: SessionId) {
        let mut reg = self.registry.lock().expect("monitor registry poisoned");
        if let Some(slot) = reg.slots.remove(&session_id) {
            let mut st = slot.state.lock().expect("monitor slot state poisoned");
            st.prev = None;
            st.generation = st.generation.wrapping_add(1);
        }
    }

    /// 清空全部会话的内存基准并递增全局/槽位世代号（锁屏、联动锁库、破坏性重置）。
    pub fn clear_all(&self) {
        let mut reg = self.registry.lock().expect("monitor registry poisoned");
        reg.global_generation = reg.global_generation.wrapping_add(1);
        for (_, slot) in reg.slots.drain() {
            let mut st = slot.state.lock().expect("monitor slot state poisoned");
            st.prev = None;
            st.generation = st.generation.wrapping_add(1);
        }
    }

    /// 测试辅助：查询指定会话是否仍保留缓存基准。
    #[cfg(test)]
    pub fn has_baseline(&self, session_id: SessionId) -> bool {
        let reg = self.registry.lock().expect("monitor registry poisoned");
        reg.slots.get(&session_id).is_some_and(|slot| {
            slot.state
                .lock()
                .expect("monitor slot state poisoned")
                .prev
                .is_some()
        })
    }

    fn get_or_insert_slot(&self, session_id: SessionId) -> (Arc<SessionMonitorSlot>, u64) {
        let mut reg = self.registry.lock().expect("monitor registry poisoned");
        let global_gen = reg.global_generation;
        let slot = reg
            .slots
            .entry(session_id)
            .or_insert_with(|| {
                Arc::new(SessionMonitorSlot {
                    in_flight: Arc::new(Semaphore::new(1)),
                    state: Mutex::new(SlotState {
                        prev: None,
                        generation: 0,
                    }),
                })
            })
            .clone();
        (slot, global_gen)
    }

    fn check_slot_current(
        &self,
        session_id: SessionId,
        slot: &Arc<SessionMonitorSlot>,
        start_global_gen: u64,
        start_slot_gen: u64,
    ) -> SlotCommitOutcome {
        let reg = self.registry.lock().expect("monitor registry poisoned");
        if reg.global_generation != start_global_gen {
            return SlotCommitOutcome::GlobalCleared;
        }
        let Some(current) = reg.slots.get(&session_id) else {
            return SlotCommitOutcome::SessionReplaced;
        };
        if !Arc::ptr_eq(current, slot) {
            return SlotCommitOutcome::SessionReplaced;
        }
        let st = slot.state.lock().expect("monitor slot state poisoned");
        if st.generation != start_slot_gen {
            return SlotCommitOutcome::SessionReplaced;
        }
        SlotCommitOutcome::Committed
    }

    fn commit_prev_if_current(
        &self,
        session_id: SessionId,
        slot: &Arc<SessionMonitorSlot>,
        start_global_gen: u64,
        start_slot_gen: u64,
        next_prev: Option<MonitorPrevRaw>,
    ) -> SlotCommitOutcome {
        let reg = self.registry.lock().expect("monitor registry poisoned");
        if reg.global_generation != start_global_gen {
            return SlotCommitOutcome::GlobalCleared;
        }
        let Some(current) = reg.slots.get(&session_id) else {
            return SlotCommitOutcome::SessionReplaced;
        };
        if !Arc::ptr_eq(current, slot) {
            return SlotCommitOutcome::SessionReplaced;
        }
        let mut st = slot.state.lock().expect("monitor slot state poisoned");
        if st.generation != start_slot_gen {
            return SlotCommitOutcome::SessionReplaced;
        }
        st.prev = next_prev;
        SlotCommitOutcome::Committed
    }

    fn clear_slot_prev_if_current(
        &self,
        session_id: SessionId,
        slot: &Arc<SessionMonitorSlot>,
        start_global_gen: u64,
        start_slot_gen: u64,
        remove_slot: bool,
    ) -> SlotCommitOutcome {
        let mut reg = self.registry.lock().expect("monitor registry poisoned");
        if reg.global_generation != start_global_gen {
            return SlotCommitOutcome::GlobalCleared;
        }
        let Some(current) = reg.slots.get(&session_id) else {
            return SlotCommitOutcome::SessionReplaced;
        };
        if !Arc::ptr_eq(current, slot) {
            return SlotCommitOutcome::SessionReplaced;
        }
        let mut st = slot.state.lock().expect("monitor slot state poisoned");
        if st.generation != start_slot_gen {
            return SlotCommitOutcome::SessionReplaced;
        }
        st.prev = None;
        st.generation = st.generation.wrapping_add(1);
        drop(st);
        if remove_slot {
            reg.slots.remove(&session_id);
        }
        SlotCommitOutcome::Committed
    }
}

/// 入口 + 返回前双 `ensure_unlocked()` 辅助（供单测直接覆盖锁屏途中竞态）。
pub async fn monitor_sample_with_lock<E: MonitorExec>(
    session_id: SessionId,
    app_lock: &AppLockController,
    monitor: &MonitorService,
    exec: &E,
    now: Instant,
    sampled_at_ms: u64,
) -> Result<MonitorSampleDto, AppError> {
    app_lock.ensure_unlocked()?;
    let dto = monitor
        .sample_with_exec_guarded(session_id, exec, now, sampled_at_ms, || {
            app_lock.ensure_unlocked()
        })
        .await?;
    if app_lock.ensure_unlocked().is_err() {
        monitor.clear_session(session_id);
        return Err(AppError::Locked);
    }
    Ok(dto)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tk_core::monitor::{
        MARKER_DF, MARKER_DF_ERR, MARKER_END, MARKER_LOAD, MARKER_MEM, MARKER_NET, MARKER_OS,
        MARKER_STAT,
    };
    use tokio::sync::Notify;

    fn linux_probe(cpu: &str, net: &str, df: &str) -> Vec<u8> {
        format!(
            "{MARKER_OS}\nLinux\n\
             {MARKER_STAT}\n{cpu}\n\
             {MARKER_MEM}\nMemTotal: 8192000 kB\nMemAvailable: 4096000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n\
             {MARKER_LOAD}\n0.50 0.40 0.30 1/100 123\n\
             {MARKER_NET}\nInter-| Receive | Transmit\n face |bytes packets\n{net}\n\
             {MARKER_DF}\n{df}\n\
             {MARKER_END}\n"
        )
        .into_bytes()
    }

    const OK_DF: &str = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000 400 600 40% /";
    const NET_1: &str = "eth0: 1000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0";
    const NET_2: &str = "eth0: 3000 0 0 0 0 0 0 0 6000 0 0 0 0 0 0 0";

    fn exec_ok(stdout: Vec<u8>) -> ExecOutput {
        ExecOutput {
            stdout,
            stderr: Vec::new(),
            exit_status: Some(0),
            exit_signal: None,
            stderr_truncated: false,
        }
    }

    struct StaticExec {
        result: Mutex<Option<Result<ExecOutput, ExecError>>>,
        calls: AtomicUsize,
    }

    impl StaticExec {
        fn ok(stdout: Vec<u8>) -> Self {
            Self {
                result: Mutex::new(Some(Ok(exec_ok(stdout)))),
                calls: AtomicUsize::new(0),
            }
        }

        fn err(err: ExecError) -> Self {
            Self {
                result: Mutex::new(Some(Err(err))),
                calls: AtomicUsize::new(0),
            }
        }

        fn call_count(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }
    }

    impl MonitorExec for StaticExec {
        async fn exec_bounded(
            &self,
            command: &str,
            timeout: Duration,
            max_stdout: usize,
            max_stderr: usize,
        ) -> Result<ExecOutput, ExecError> {
            assert_eq!(command, MONITOR_PROBE_COMMAND);
            assert_eq!(timeout, MONITOR_EXEC_TIMEOUT);
            assert_eq!(max_stdout, MONITOR_MAX_STDOUT_BYTES);
            assert_eq!(max_stderr, MONITOR_MAX_STDERR_BYTES);
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.result
                .lock()
                .expect("static exec poisoned")
                .take()
                .expect("result already consumed")
        }
    }

    struct GateExec {
        started: Arc<Notify>,
        release: Arc<Notify>,
        stdout: Vec<u8>,
    }

    impl MonitorExec for GateExec {
        async fn exec_bounded(
            &self,
            command: &str,
            _timeout: Duration,
            _max_stdout: usize,
            _max_stderr: usize,
        ) -> Result<ExecOutput, ExecError> {
            assert_eq!(command, MONITOR_PROBE_COMMAND);
            self.started.notify_one();
            self.release.notified().await;
            Ok(exec_ok(self.stdout.clone()))
        }
    }

    #[tokio::test]
    async fn monitor_service_first_sample_then_delta_computes_rates() {
        let svc = MonitorService::new();
        let t0 = Instant::now();

        let e1 = StaticExec::ok(linux_probe("cpu  100 0 50 750 100 0 0 0", NET_1, OK_DF));
        let s1 = svc.sample_with_exec(1, &e1, t0, 1_000).await;
        assert_eq!(s1.status, MonitorStatus::Ok);
        assert!(s1.baseline_pending);
        assert_eq!(s1.baseline_reason, Some(BaselineReason::Initial));
        assert_eq!(s1.net_baseline_reason, Some(NetBaselineReason::Initial));
        assert!(s1.cpu.is_none());
        assert!(s1.network.is_none());
        assert!(s1.memory.is_some());
        assert!(svc.has_baseline(1));

        let e2 = StaticExec::ok(linux_probe("cpu  120 0 60 820 100 0 0 0", NET_2, OK_DF));
        let s2 = svc
            .sample_with_exec(1, &e2, t0 + Duration::from_secs(2), 3_000)
            .await;
        assert_eq!(s2.status, MonitorStatus::Ok);
        assert!(!s2.baseline_pending);
        assert_eq!(s2.baseline_reason, None);
        assert_eq!(s2.net_baseline_reason, None);
        let cpu = s2.cpu.expect("cpu computed");
        assert!((cpu.total_pct - 30.0).abs() < 1e-6);
        let net = s2.network.expect("net computed");
        assert!((net.rx_bytes_per_sec - 1000.0).abs() < 1e-6);
        assert!((net.tx_bytes_per_sec - 2000.0).abs() < 1e-6);
    }

    #[tokio::test]
    async fn monitor_service_concurrent_sample_same_session_returns_busy() {
        let svc = Arc::new(MonitorService::new());
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let gate_exec = Arc::new(GateExec {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
            stdout: linux_probe("cpu  100 0 50 750 0 0 0 0", NET_1, OK_DF),
        });

        let svc1 = Arc::clone(&svc);
        let exec1 = Arc::clone(&gate_exec);
        let t0 = Instant::now();
        let handle = tokio::spawn(async move {
            svc1.sample_with_exec(7, exec1.as_ref(), t0, 1_000).await
        });

        started.notified().await;

        let e2 = StaticExec::ok(linux_probe("cpu  120 0 60 820 0 0 0 0", NET_2, OK_DF));
        let busy_dto = svc.sample_with_exec(7, &e2, t0 + Duration::from_secs(2), 3_000).await;
        assert_eq!(busy_dto.status, MonitorStatus::Busy);
        assert_eq!(e2.call_count(), 0, "busy request must not invoke exec");

        release.notify_one();
        let first_dto = handle.await.expect("first task completes");
        assert_eq!(first_dto.status, MonitorStatus::Ok);
        assert!(svc.has_baseline(7));
    }

    #[tokio::test]
    async fn monitor_service_maps_rejected_timeout_output_limit_closed_honestly() {
        let svc = MonitorService::new();
        let t0 = Instant::now();

        // 先建立基准，确认后续错误会丢弃旧基准。
        let seed = StaticExec::ok(linux_probe("cpu  100 0 50 750 0 0 0 0", NET_1, OK_DF));
        let _ = svc.sample_with_exec(2, &seed, t0, 1_000).await;
        assert!(svc.has_baseline(2));

        let rejected = svc
            .sample_with_exec(
                2,
                &StaticExec::err(ExecError::Rejected("no exec\x1b[31m".into())),
                t0 + Duration::from_secs(2),
                3_000,
            )
            .await;
        assert_eq!(rejected.status, MonitorStatus::ExecRejected);
        assert_eq!(rejected.detail.as_deref(), Some("no exec"));
        assert!(!svc.has_baseline(2));

        let timeout = svc
            .sample_with_exec(
                2,
                &StaticExec::err(ExecError::Timeout),
                t0 + Duration::from_secs(4),
                5_000,
            )
            .await;
        assert_eq!(timeout.status, MonitorStatus::Timeout);

        let limit = svc
            .sample_with_exec(
                2,
                &StaticExec::err(ExecError::OutputLimit),
                t0 + Duration::from_secs(6),
                7_000,
            )
            .await;
        assert_eq!(limit.status, MonitorStatus::OutputLimit);

        let closed = svc
            .sample_with_exec(
                2,
                &StaticExec::err(ExecError::Closed),
                t0 + Duration::from_secs(8),
                9_000,
            )
            .await;
        assert_eq!(closed.status, MonitorStatus::Disconnected);
    }

    #[tokio::test]
    async fn monitor_service_disk_unavailable_and_net_reset_keep_cpu_healthy() {
        let svc = MonitorService::new();
        let t0 = Instant::now();

        let e1 = StaticExec::ok(linux_probe("cpu  100 0 50 750 0 0 0 0", NET_1, OK_DF));
        let _ = svc.sample_with_exec(3, &e1, t0, 1_000).await;

        let e2 = StaticExec::ok(linux_probe(
            "cpu  120 0 60 820 0 0 0 0",
            "ens3: 100 0 0 0 0 0 0 0 200 0 0 0 0 0 0 0",
            MARKER_DF_ERR,
        ));
        let s2 = svc
            .sample_with_exec(3, &e2, t0 + Duration::from_secs(2), 3_000)
            .await;
        assert_eq!(s2.status, MonitorStatus::Ok);
        assert!(s2.disk_unavailable);
        assert!(s2.disks.is_empty());
        assert!(s2.cpu.is_some());
        assert!((s2.cpu.unwrap().total_pct - 30.0).abs() < 1e-6);
        assert!(s2.network.is_none());
        assert_eq!(
            s2.net_baseline_reason,
            Some(NetBaselineReason::NetIfaceChanged)
        );
    }

    #[tokio::test]
    async fn monitor_service_clear_session_and_clear_all_prevent_stale_writeback() {
        let svc = Arc::new(MonitorService::new());
        let t0 = Instant::now();

        // 1. clear_session 期间在途旧采样返回后绝不可写回旧基准。
        let started1 = Arc::new(Notify::new());
        let release1 = Arc::new(Notify::new());
        let exec1 = Arc::new(GateExec {
            started: Arc::clone(&started1),
            release: Arc::clone(&release1),
            stdout: linux_probe("cpu  100 0 50 750 0 0 0 0", NET_1, OK_DF),
        });
        let svc1 = Arc::clone(&svc);
        let e1 = Arc::clone(&exec1);
        let h1 = tokio::spawn(async move {
            svc1.sample_with_exec(10, e1.as_ref(), t0, 1_000).await
        });
        started1.notified().await;
        svc.clear_session(10);
        release1.notify_one();
        let dto1 = h1.await.expect("in-flight sample completes");
        assert_eq!(
            dto1.status,
            MonitorStatus::Disconnected,
            "late sample after clear_session must report disconnected"
        );
        assert!(
            !svc.has_baseline(10),
            "late sample after clear_session must not write back stale baseline"
        );

        // 2. clear_all 期间在途旧采样返回后绝不可写回旧基准，且必须返回 Err(AppError::Locked)。
        let started2 = Arc::new(Notify::new());
        let release2 = Arc::new(Notify::new());
        let exec2 = Arc::new(GateExec {
            started: Arc::clone(&started2),
            release: Arc::clone(&release2),
            stdout: linux_probe("cpu  100 0 50 750 0 0 0 0", NET_1, OK_DF),
        });
        let svc2 = Arc::clone(&svc);
        let e2 = Arc::clone(&exec2);
        let h2 = tokio::spawn(async move {
            svc2.sample_with_exec_guarded(11, e2.as_ref(), t0, 1_000, || Ok(()))
                .await
        });
        started2.notified().await;
        svc.clear_all();
        release2.notify_one();
        let res2 = h2.await.expect("in-flight sample completes");
        assert!(
            matches!(res2, Err(AppError::Locked)),
            "late sample after clear_all must return AppError::Locked"
        );
        assert!(
            !svc.has_baseline(11),
            "late sample after clear_all must not write back stale baseline"
        );

        // 2b. 模拟 lock -> clear_all -> unlock 跨锁屏旧 exec 返回（F-1 核心回归）。
        let dir = std::env::temp_dir().join(format!("tk-mon-f1-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&dir);
        let app_lock = Arc::new(AppLockController::load_from_disk(&dir));
        app_lock.set_locked_for_test(true, false);

        let started3 = Arc::new(Notify::new());
        let release3 = Arc::new(Notify::new());
        let exec3 = Arc::new(GateExec {
            started: Arc::clone(&started3),
            release: Arc::clone(&release3),
            stdout: linux_probe("cpu  100 0 50 750 0 0 0 0", NET_1, OK_DF),
        });
        let lock3 = Arc::clone(&app_lock);
        let svc3 = Arc::clone(&svc);
        let e3 = Arc::clone(&exec3);
        let h3 = tokio::spawn(async move {
            monitor_sample_with_lock(12, &lock3, &svc3, e3.as_ref(), t0, 1_000).await
        });
        started3.notified().await;
        app_lock.set_locked_for_test(true, true);
        svc.clear_all();
        app_lock.set_locked_for_test(true, false);
        release3.notify_one();

        let res3 = h3.await.expect("cross-lock sample completes");
        assert!(
            matches!(res3, Err(AppError::Locked)),
            "exec spanning lock -> clear_all -> unlock must return AppError::Locked, never Ok(dto)"
        );
        assert!(!svc.has_baseline(12));
        let _ = std::fs::remove_dir_all(&dir);

        // 3. 常规 clear_session 与 clear_all 清空既有基准。
        let seed_a = StaticExec::ok(linux_probe("cpu  100 0 50 750 0 0 0 0", NET_1, OK_DF));
        let seed_b = StaticExec::ok(linux_probe("cpu  100 0 50 750 0 0 0 0", NET_1, OK_DF));
        let _ = svc.sample_with_exec(20, &seed_a, t0, 1_000).await;
        let _ = svc.sample_with_exec(21, &seed_b, t0, 1_000).await;
        assert!(svc.has_baseline(20));
        assert!(svc.has_baseline(21));
        svc.clear_session(20);
        assert!(!svc.has_baseline(20));
        assert!(svc.has_baseline(21));
        svc.clear_all();
        assert!(!svc.has_baseline(21));
    }

    #[tokio::test]
    async fn monitor_sample_returns_app_locked_before_or_during_exec_and_clears_session() {
        let dir = std::env::temp_dir().join(format!("tk-mon-lock-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&dir);
        let app_lock = Arc::new(AppLockController::load_from_disk(&dir));
        let svc = Arc::new(MonitorService::new());
        let t0 = Instant::now();

        // 1. 入口已锁定：直接返回 AppError::Locked，绝不触发 exec。
        app_lock.set_locked_for_test(true, true);
        let exec_locked = StaticExec::ok(linux_probe("cpu  100 0 50 750 0 0 0 0", NET_1, OK_DF));
        let res = monitor_sample_with_lock(5, &app_lock, &svc, &exec_locked, t0, 1_000).await;
        assert!(matches!(res, Err(AppError::Locked)));
        assert_eq!(exec_locked.call_count(), 0);

        // 2. 未锁定时先建立一次基准。
        app_lock.set_locked_for_test(true, false);
        let seed = StaticExec::ok(linux_probe("cpu  100 0 50 750 0 0 0 0", NET_1, OK_DF));
        let ok = monitor_sample_with_lock(5, &app_lock, &svc, &seed, t0, 1_000)
            .await
            .expect("unlocked sample ok");
        assert_eq!(ok.status, MonitorStatus::Ok);
        assert!(svc.has_baseline(5));

        // 3. exec 途中并发触发锁定：返回 AppError::Locked 且立即清空会话基准。
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let gate_exec = Arc::new(GateExec {
            started: Arc::clone(&started),
            release: Arc::clone(&release),
            stdout: linux_probe("cpu  120 0 60 820 0 0 0 0", NET_2, OK_DF),
        });
        let lock_clone = Arc::clone(&app_lock);
        let svc_clone = Arc::clone(&svc);
        let exec_clone = Arc::clone(&gate_exec);
        let h = tokio::spawn(async move {
            monitor_sample_with_lock(
                5,
                &lock_clone,
                &svc_clone,
                exec_clone.as_ref(),
                t0 + Duration::from_secs(2),
                3_000,
            )
            .await
        });
        started.notified().await;
        app_lock.set_locked_for_test(true, true);
        release.notify_one();

        let res_mid = h.await.expect("mid-exec task finishes");
        assert!(matches!(res_mid, Err(AppError::Locked)));
        assert!(
            !svc.has_baseline(5),
            "mid-exec lock must clear session baseline"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn monitor_sample_dto_serializes_camel_case_and_snake_case_status() {
        let dto = MonitorSampleDto::busy(42);
        let json = serde_json::to_value(&dto).expect("serialize");
        assert_eq!(json["sessionId"], 42);
        assert_eq!(json["status"], "busy");
        assert_eq!(json["baselinePending"], false);
        assert_eq!(json["diskUnavailable"], false);
        assert!(json.get("baselineReason").is_none());
        assert!(json.get("netBaselineReason").is_none());
        assert!(json.get("osLabel").is_none());
        assert!(json.get("detail").is_none());
        assert!(json["disks"].as_array().is_some_and(Vec::is_empty));
    }
}
