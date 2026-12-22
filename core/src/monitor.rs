//! SSH 只读监控采集命令、Linux `/proc` & `df -kP` 解析器与单调时钟差值引擎（M3 B5）。
//!
//! 安全与正确性契约：
//! - [`MONITOR_PROBE_COMMAND`] 为真单行分号 POSIX `/bin/sh` 静态常量，零 `\` 续行、零用户输入拼接；
//!   `df` 段优先带 `timeout 2` 并在失败/无 `timeout` 时回退 `df -kPl`（仅本地文件系统），
//!   仍失败则输出独占行 `__TKMON_V1_DF_ERR__`，避免 stale NFS/CIFS/FUSE 挂死拖垮整帧。
//! - 全部远端返回文本清洗**直接复用** [`crate::ssh::sanitize_kbd_text`]，严禁自造 ANSI 剥离器。
//! - 监控数据纯内存瞬态，永不落盘、永不同步、永不导出。
//! - 口径注记：
//!   - CPU `total_pct` **不含 `iowait`**（`d_busy = d_total.saturating_sub(d_idle_total)`），
//!     `iowait_pct` 作为独立参考分量返回；
//!   - 磁盘 `used_pct` 使用真实字节比 `used_bytes / total_bytes`：ext4 等文件系统默认保留约 5%
//!     块给 root，故本值可能比 `df` 输出的 `Use%`（`used / (used + avail)`）低约 5 个百分点。

use std::collections::{BTreeMap, HashSet};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::ssh::{sanitize_kbd_text, ExecError};

/// 单次监控 `exec` 总超时（覆盖开通道、请求与读取全过程）。
pub const MONITOR_EXEC_TIMEOUT: Duration = Duration::from_secs(5);
/// 超时或超限主动关闭远端通道的宽限时长。
pub const MONITOR_CLOSE_GRACE: Duration = Duration::from_millis(500);
/// `stdout` 最大字节上限（256 KiB，在 `extend_from_slice` 前拦截）。
pub const MONITOR_MAX_STDOUT_BYTES: usize = 256 * 1024;
/// `stderr` 最大字节上限（16 KiB，按剩余空间截断）。
pub const MONITOR_MAX_STDERR_BYTES: usize = 16 * 1024;
/// 有效差值计算最大间隔（60s，超窗重置整帧基准）。
pub const MONITOR_MAX_DELTA_WINDOW: Duration = Duration::from_secs(60);
/// 有效差值计算最小间隔（200ms，过短重置整帧基准）。
pub const MONITOR_MIN_DELTA_WINDOW: Duration = Duration::from_millis(200);
/// 最多保留的磁盘挂载条数。
pub const MONITOR_MAX_DISKS: usize = 64;
/// `/proc/net/dev` 最多采集的网卡条数。
pub const MONITOR_MAX_NET_IFACES: usize = 32;
/// 网络速率响应中最多返回的活跃网卡明细条数。
pub const MONITOR_MAX_NET_TOP_INTERFACES: usize = 4;
/// 前端趋势图环缓冲最大点数（与设计契约对齐）。
pub const MONITOR_MAX_HISTORY_POINTS: usize = 60;

/// 远端字段清洗最大 Unicode 标量值长度。
pub const MAX_OS_LABEL_CHARS: usize = 32;
pub const MAX_MOUNT_POINT_CHARS: usize = 128;
pub const MAX_FILESYSTEM_CHARS: usize = 64;
pub const MAX_IFACE_NAME_CHARS: usize = 32;
pub const MAX_DETAIL_CHARS: usize = 160;

/// 分段独占行标记。
pub const MARKER_OS: &str = "__TKMON_V1_OS__";
pub const MARKER_STAT: &str = "__TKMON_V1_STAT__";
pub const MARKER_MEM: &str = "__TKMON_V1_MEM__";
pub const MARKER_LOAD: &str = "__TKMON_V1_LOAD__";
pub const MARKER_NET: &str = "__TKMON_V1_NET__";
pub const MARKER_DF: &str = "__TKMON_V1_DF__";
pub const MARKER_DF_ERR: &str = "__TKMON_V1_DF_ERR__";
pub const MARKER_END: &str = "__TKMON_V1_END__";

/// Linux 主路径真单行分号 POSIX `/bin/sh` 只读合并探测命令（零 `\` 续行、零用户输入拼接）。
pub const MONITOR_PROBE_COMMAND: &str = "printf '__TKMON_V1_OS__\\n'; uname -s 2>/dev/null || printf 'UNKNOWN\\n'; printf '__TKMON_V1_STAT__\\n'; [ -r /proc/stat ] && head -n 1 /proc/stat || true; printf '__TKMON_V1_MEM__\\n'; [ -r /proc/meminfo ] && cat /proc/meminfo || true; printf '__TKMON_V1_LOAD__\\n'; [ -r /proc/loadavg ] && cat /proc/loadavg || true; printf '__TKMON_V1_NET__\\n'; [ -r /proc/net/dev ] && cat /proc/net/dev || true; printf '__TKMON_V1_DF__\\n'; if command -v timeout >/dev/null 2>&1; then (LC_ALL=C timeout 2 df -kP -x tmpfs -x devtmpfs -x squashfs -x overlay -x aufs 2>/dev/null || LC_ALL=C timeout 2 df -kPl 2>/dev/null || printf '__TKMON_V1_DF_ERR__\\n'); else (LC_ALL=C df -kPl 2>/dev/null || printf '__TKMON_V1_DF_ERR__\\n'); fi | head -n 129; printf '__TKMON_V1_END__\\n'";

/// 虚拟文件系统 `source`（第 1 列，小写精确匹配）黑名单。
const IGNORED_DF_SOURCES: &[&str] = &[
    "tmpfs",
    "devtmpfs",
    "udev",
    "overlay",
    "squashfs",
    "none",
    "shm",
    "cgmfs",
    "nsfs",
    "proc",
    "sysfs",
    "cgroup",
    "cgroup2",
    "debugfs",
    "tracefs",
    "securityfs",
    "fusectl",
    "mqueue",
    "hugetlbfs",
    "pstore",
    "efivarfs",
];

/// 监控采样唯一结构化状态码。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MonitorStatus {
    Ok,
    UnsupportedOs,
    ExecRejected,
    Timeout,
    Disconnected,
    OutputLimit,
    ParseError,
    Busy,
}

/// 整帧/CPU 基准待建立原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BaselineReason {
    Initial,
    WindowExpired,
    TooShort,
    CounterWrap,
    ZeroDelta,
}

/// 网络独立基准待建立原因（非空时仅置 `network: None`，绝不连坐 CPU）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetBaselineReason {
    Initial,
    WindowExpired,
    TooShort,
    CounterWrap,
    NetIfaceChanged,
}

/// CPU 百分比采样（注：`total_pct` 不含 `iowait_pct`）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuSample {
    pub total_pct: f64,
    pub user_pct: f64,
    pub sys_pct: f64,
    pub iowait_pct: f64,
}

/// 内存与 Swap 采样（单位：字节）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySample {
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub available_bytes: u64,
    pub used_pct: f64,
    pub swap_total_bytes: u64,
    pub swap_used_bytes: u64,
}

/// 系统负载（1m / 5m / 15m）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadSample {
    pub load1: f64,
    pub load5: f64,
    pub load15: f64,
}

/// 磁盘挂载点采样（`used_pct = used_bytes / total_bytes * 100`，可能受 ext4 预留块影响）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskSample {
    pub mount_point: String,
    pub filesystem: String,
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub avail_bytes: u64,
    pub used_pct: f64,
}

/// 单网卡速率明细。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetInterfaceSample {
    pub name: String,
    pub rx_bytes_per_sec: f64,
    pub tx_bytes_per_sec: f64,
}

/// 聚合网络速率与前 4 活跃网卡明细。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSample {
    pub rx_bytes_per_sec: f64,
    pub tx_bytes_per_sec: f64,
    pub interfaces: Vec<NetInterfaceSample>,
}

/// `/proc/stat` 聚合 `cpu` 行原始累计计数。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CpuRaw {
    pub user_nice: u64,
    pub sys_all: u64,
    pub idle_total: u64,
    pub iowait: u64,
    pub total: u64,
}

/// `/proc/net/dev` 单网卡原始累计字节计数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetIfaceRaw {
    pub name: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
}

/// 上一帧纯内存原始快照（使用本地单调时钟 `Instant`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MonitorPrevRaw {
    pub sampled_at: Instant,
    pub cpu: CpuRaw,
    pub net: Option<Vec<NetIfaceRaw>>,
}

/// 单次合法 Linux 探测解析结果。
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedProbe {
    pub os_label: String,
    pub cpu_raw: CpuRaw,
    pub memory: MemorySample,
    pub load: Option<LoadSample>,
    pub disks: Vec<DiskSample>,
    pub disk_unavailable: bool,
    pub net_raw: Option<Vec<NetIfaceRaw>>,
}

/// `parse_probe_output` 按设计 §3.3 优先级（5..=10）的唯一分类结果。
#[derive(Debug, Clone, PartialEq)]
pub enum ProbeParseOutcome {
    Ok(ParsedProbe),
    UnsupportedOs {
        os_label: Option<String>,
        detail: String,
    },
    ParseError {
        detail: String,
    },
}

/// 经差值计算后的 `Ok` 监控快照。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorSnapshot {
    pub os_label: String,
    pub baseline_pending: bool,
    pub baseline_reason: Option<BaselineReason>,
    pub net_baseline_reason: Option<NetBaselineReason>,
    pub disk_unavailable: bool,
    pub cpu: Option<CpuSample>,
    pub memory: Option<MemorySample>,
    pub load: Option<LoadSample>,
    pub disks: Vec<DiskSample>,
    pub network: Option<NetworkSample>,
}

/// 完整单次采样结果（覆盖 `Ok` 与全部降级/错误状态）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorSampleOutcome {
    pub status: MonitorStatus,
    pub os_label: Option<String>,
    pub detail: Option<String>,
    pub baseline_pending: bool,
    pub baseline_reason: Option<BaselineReason>,
    pub net_baseline_reason: Option<NetBaselineReason>,
    pub disk_unavailable: bool,
    pub cpu: Option<CpuSample>,
    pub memory: Option<MemorySample>,
    pub load: Option<LoadSample>,
    pub disks: Vec<DiskSample>,
    pub network: Option<NetworkSample>,
}

impl MonitorSampleOutcome {
    /// 构造非 `Ok` 状态的结构化结果（远端文本自动经 `sanitize_kbd_text` 清洗）。
    pub fn from_status(
        status: MonitorStatus,
        os_label: Option<&str>,
        detail: Option<&str>,
    ) -> Self {
        Self {
            status,
            os_label: os_label
                .map(|s| sanitize_kbd_text(s, MAX_OS_LABEL_CHARS))
                .filter(|s| !s.is_empty()),
            detail: detail
                .map(|s| sanitize_kbd_text(s, MAX_DETAIL_CHARS))
                .filter(|s| !s.is_empty()),
            baseline_pending: false,
            baseline_reason: None,
            net_baseline_reason: None,
            disk_unavailable: false,
            cpu: None,
            memory: None,
            load: None,
            disks: Vec::new(),
            network: None,
        }
    }

    /// 由已计算的 [`MonitorSnapshot`] 构造 `Ok` 状态结果。
    pub fn ok(snapshot: MonitorSnapshot) -> Self {
        Self {
            status: MonitorStatus::Ok,
            os_label: Some(snapshot.os_label),
            detail: None,
            baseline_pending: snapshot.baseline_pending,
            baseline_reason: snapshot.baseline_reason,
            net_baseline_reason: snapshot.net_baseline_reason,
            disk_unavailable: snapshot.disk_unavailable,
            cpu: snapshot.cpu,
            memory: snapshot.memory,
            load: snapshot.load,
            disks: snapshot.disks,
            network: snapshot.network,
        }
    }
}

/// 按设计 §3.3 优先级（1..=4）将 [`ExecError`] 映射为唯一状态码与可选已清洗详情。
pub fn classify_exec_error(err: &ExecError) -> (MonitorStatus, Option<String>) {
    match err {
        ExecError::Closed => (MonitorStatus::Disconnected, None),
        ExecError::Rejected(msg) => (
            MonitorStatus::ExecRejected,
            Some(sanitize_kbd_text(msg, MAX_DETAIL_CHARS)),
        ),
        ExecError::Timeout => (MonitorStatus::Timeout, None),
        ExecError::OutputLimit => (MonitorStatus::OutputLimit, None),
        ExecError::Transport(_) => (
            MonitorStatus::ExecRejected,
            Some(String::from("transport error")),
        ),
    }
}

/// 按设计 §3.3 优先级（5..=10）解析探测命令 `stdout`。
pub fn parse_probe_output(stdout: &[u8]) -> ProbeParseOutcome {
    if stdout.is_empty() {
        return ProbeParseOutcome::UnsupportedOs {
            os_label: None,
            detail: sanitize_kbd_text("empty exec output", MAX_DETAIL_CHARS),
        };
    }

    let text = String::from_utf8_lossy(stdout);
    let lines: Vec<&str> = text.lines().map(|l| l.trim_end_matches('\r')).collect();

    // 优先级 6：必须存在独占行 __TKMON_V1_OS__。
    let Some(idx_os) = lines.iter().position(|&l| l == MARKER_OS) else {
        return ProbeParseOutcome::UnsupportedOs {
            os_label: None,
            detail: sanitize_kbd_text("missing probe header", MAX_DETAIL_CHARS),
        };
    };

    // 优先级 7：OS 标记后首行经 sanitize_kbd_text(32) 清洗后非 "Linux" → unsupported_os。
    let raw_os = lines
        .get(idx_os + 1)
        .copied()
        .filter(|&l| !is_section_marker(l))
        .unwrap_or("");
    let os_label = sanitize_kbd_text(raw_os, MAX_OS_LABEL_CHARS);
    if os_label != "Linux" {
        return ProbeParseOutcome::UnsupportedOs {
            os_label: if os_label.is_empty() {
                None
            } else {
                Some(os_label)
            },
            detail: sanitize_kbd_text("unsupported operating system", MAX_DETAIL_CHARS),
        };
    }

    // 优先级 8：Linux 必需段标记齐全且严格有序。
    let required = [
        MARKER_STAT,
        MARKER_MEM,
        MARKER_LOAD,
        MARKER_NET,
        MARKER_DF,
        MARKER_END,
    ];
    let mut positions = [0usize; 6];
    let mut search_from = idx_os + 1;
    for (slot, &marker) in required.iter().enumerate() {
        let found_after = lines[search_from..]
            .iter()
            .position(|&l| l == marker)
            .map(|offset| search_from + offset);
        let Some(pos) = found_after else {
            let out_of_order = lines[idx_os + 1..search_from].contains(&marker);
            let detail = if out_of_order {
                format!("out-of-order section marker: {marker}")
            } else {
                format!("missing section marker: {marker}")
            };
            return ProbeParseOutcome::ParseError {
                detail: sanitize_kbd_text(&detail, MAX_DETAIL_CHARS),
            };
        };
        positions[slot] = pos;
        search_from = pos + 1;
    }

    let [idx_stat, idx_mem, idx_load, idx_net, idx_df, idx_end] = positions;
    let stat_lines = &lines[idx_stat + 1..idx_mem];
    let mem_lines = &lines[idx_mem + 1..idx_load];
    let load_lines = &lines[idx_load + 1..idx_net];
    let net_lines = &lines[idx_net + 1..idx_df];
    let df_lines = &lines[idx_df + 1..idx_end];

    // 优先级 9：核心段 /proc/stat 与 /proc/meminfo 必须有效。
    let Some(cpu_raw) = parse_proc_stat(stat_lines) else {
        return ProbeParseOutcome::ParseError {
            detail: sanitize_kbd_text("invalid /proc/stat cpu line", MAX_DETAIL_CHARS),
        };
    };
    let Some(memory) = parse_meminfo(mem_lines) else {
        return ProbeParseOutcome::ParseError {
            detail: sanitize_kbd_text("invalid /proc/meminfo MemTotal", MAX_DETAIL_CHARS),
        };
    };

    // 优先级 10：可选/可隔离段允许优雅降级。
    let load = parse_loadavg(load_lines);
    let net_raw = parse_net_dev(net_lines);
    let (disks, disk_unavailable) = parse_df_kp(df_lines);

    ProbeParseOutcome::Ok(ParsedProbe {
        os_label,
        cpu_raw,
        memory,
        load,
        disks,
        disk_unavailable,
        net_raw,
    })
}

/// 基于本地单调时钟 `Instant` 计算本帧与上一帧的 CPU/网络差值。
///
/// - 整帧 `dt > 60s`（`window_expired`）或 `dt < 200ms`（`too_short`）重置整帧基准；
/// - `dt` 合法时 CPU 与网络**独立判定**：网卡集变化或单卡回绕仅置 `network: None` 与
///   `net_baseline_reason`，绝不连坐 CPU。
pub fn compute_monitor_sample(
    prev: Option<&MonitorPrevRaw>,
    curr: &ParsedProbe,
    now: Instant,
) -> (MonitorSnapshot, MonitorPrevRaw) {
    let next_prev = MonitorPrevRaw {
        sampled_at: now,
        cpu: curr.cpu_raw,
        net: curr.net_raw.clone(),
    };

    let Some(prev_raw) = prev else {
        let net_reason = curr.net_raw.as_ref().map(|_| NetBaselineReason::Initial);
        return (
            MonitorSnapshot {
                os_label: curr.os_label.clone(),
                baseline_pending: true,
                baseline_reason: Some(BaselineReason::Initial),
                net_baseline_reason: net_reason,
                disk_unavailable: curr.disk_unavailable,
                cpu: None,
                memory: Some(curr.memory),
                load: curr.load,
                disks: curr.disks.clone(),
                network: None,
            },
            next_prev,
        );
    };

    let dt = now.saturating_duration_since(prev_raw.sampled_at);
    if dt > MONITOR_MAX_DELTA_WINDOW {
        let net_reason = curr
            .net_raw
            .as_ref()
            .map(|_| NetBaselineReason::WindowExpired);
        return (
            MonitorSnapshot {
                os_label: curr.os_label.clone(),
                baseline_pending: true,
                baseline_reason: Some(BaselineReason::WindowExpired),
                net_baseline_reason: net_reason,
                disk_unavailable: curr.disk_unavailable,
                cpu: None,
                memory: Some(curr.memory),
                load: curr.load,
                disks: curr.disks.clone(),
                network: None,
            },
            next_prev,
        );
    }

    if dt < MONITOR_MIN_DELTA_WINDOW {
        let net_reason = curr.net_raw.as_ref().map(|_| NetBaselineReason::TooShort);
        return (
            MonitorSnapshot {
                os_label: curr.os_label.clone(),
                baseline_pending: true,
                baseline_reason: Some(BaselineReason::TooShort),
                net_baseline_reason: net_reason,
                disk_unavailable: curr.disk_unavailable,
                cpu: None,
                memory: Some(curr.memory),
                load: curr.load,
                disks: curr.disks.clone(),
                network: None,
            },
            next_prev,
        );
    }

    let (cpu, baseline_pending, baseline_reason) = compute_cpu_delta(&prev_raw.cpu, &curr.cpu_raw);
    let (network, net_baseline_reason) =
        compute_net_delta(prev_raw.net.as_deref(), curr.net_raw.as_deref(), dt);

    (
        MonitorSnapshot {
            os_label: curr.os_label.clone(),
            baseline_pending,
            baseline_reason,
            net_baseline_reason,
            disk_unavailable: curr.disk_unavailable,
            cpu,
            memory: Some(curr.memory),
            load: curr.load,
            disks: curr.disks.clone(),
            network,
        },
        next_prev,
    )
}

/// 将 [`ProbeParseOutcome`] 转换为完整的 [`MonitorSampleOutcome`] 与待缓存基准。
pub fn sample_outcome_from_parse(
    outcome: ProbeParseOutcome,
    prev: Option<&MonitorPrevRaw>,
    now: Instant,
) -> (MonitorSampleOutcome, Option<MonitorPrevRaw>) {
    match outcome {
        ProbeParseOutcome::Ok(parsed) => {
            let (snapshot, next_prev) = compute_monitor_sample(prev, &parsed, now);
            (MonitorSampleOutcome::ok(snapshot), Some(next_prev))
        }
        ProbeParseOutcome::UnsupportedOs { os_label, detail } => (
            MonitorSampleOutcome::from_status(
                MonitorStatus::UnsupportedOs,
                os_label.as_deref(),
                Some(&detail),
            ),
            None,
        ),
        ProbeParseOutcome::ParseError { detail } => (
            MonitorSampleOutcome::from_status(MonitorStatus::ParseError, None, Some(&detail)),
            None,
        ),
    }
}

fn is_section_marker(line: &str) -> bool {
    matches!(
        line,
        MARKER_OS
            | MARKER_STAT
            | MARKER_MEM
            | MARKER_LOAD
            | MARKER_NET
            | MARKER_DF
            | MARKER_DF_ERR
            | MARKER_END
    )
}

fn clamp_pct(value: f64) -> f64 {
    if !value.is_finite() {
        0.0
    } else {
        value.clamp(0.0, 100.0)
    }
}

fn finite_non_neg(value: f64) -> f64 {
    if !value.is_finite() || value < 0.0 {
        0.0
    } else {
        value
    }
}

/// 解析 `/proc/stat`：精确匹配首个空白分隔 token `== "cpu"`（严禁误匹配 `cpu0`）。
fn parse_proc_stat(lines: &[&str]) -> Option<CpuRaw> {
    for &line in lines {
        let mut tokens = line.split_whitespace();
        if tokens.next() != Some("cpu") {
            continue;
        }
        let user = tokens.next()?.parse::<u64>().ok()?;
        let nice = tokens.next()?.parse::<u64>().ok()?;
        let system = tokens.next()?.parse::<u64>().ok()?;
        let idle = tokens.next()?.parse::<u64>().ok()?;
        let iowait = tokens
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let irq = tokens
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let softirq = tokens
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let steal = tokens
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        // guest 与 guest_nice 已包含在 user/nice 中，不重复累加。

        let user_nice = user.saturating_add(nice);
        let sys_all = system
            .saturating_add(irq)
            .saturating_add(softirq)
            .saturating_add(steal);
        let idle_total = idle.saturating_add(iowait);
        let total = user_nice.saturating_add(sys_all).saturating_add(idle_total);

        return Some(CpuRaw {
            user_nice,
            sys_all,
            idle_total,
            iowait,
            total,
        });
    }
    None
}

fn compute_cpu_delta(prev: &CpuRaw, curr: &CpuRaw) -> (Option<CpuSample>, bool, Option<BaselineReason>) {
    let (Some(d_total), Some(d_user), Some(d_sys), Some(d_iowait), Some(d_idle_total)) = (
        curr.total.checked_sub(prev.total),
        curr.user_nice.checked_sub(prev.user_nice),
        curr.sys_all.checked_sub(prev.sys_all),
        curr.iowait.checked_sub(prev.iowait),
        curr.idle_total.checked_sub(prev.idle_total),
    ) else {
        return (None, true, Some(BaselineReason::CounterWrap));
    };

    if d_total == 0 {
        return (None, true, Some(BaselineReason::ZeroDelta));
    }

    // 口径注记：totalPct 不含 iowait（iowaitPct 独立展示）。
    let d_busy = d_total.saturating_sub(d_idle_total);
    let denom = d_total as f64;
    let sample = CpuSample {
        total_pct: clamp_pct(d_busy as f64 / denom * 100.0),
        user_pct: clamp_pct(d_user as f64 / denom * 100.0),
        sys_pct: clamp_pct(d_sys as f64 / denom * 100.0),
        iowait_pct: clamp_pct(d_iowait as f64 / denom * 100.0),
    };
    (Some(sample), false, None)
}

/// 解析 `/proc/meminfo`：优先 `MemAvailable`，缺失时回退 `MemFree + Buffers + Cached`。
fn parse_meminfo(lines: &[&str]) -> Option<MemorySample> {
    let mut mem_total: Option<u64> = None;
    let mut mem_available: Option<u64> = None;
    let mut mem_free: u64 = 0;
    let mut buffers: u64 = 0;
    let mut cached: u64 = 0;
    let mut swap_total: u64 = 0;
    let mut swap_free: u64 = 0;

    for &line in lines {
        let Some((key, rest)) = line.split_once(':') else {
            continue;
        };
        let mut parts = rest.split_whitespace();
        let Some(val_str) = parts.next() else {
            continue;
        };
        let Ok(val_kb) = val_str.parse::<u64>() else {
            continue;
        };
        if let Some(unit) = parts.next()
            && !unit.eq_ignore_ascii_case("kB")
        {
            continue;
        }
        let Some(bytes) = val_kb.checked_mul(1024) else {
            continue;
        };
        match key.trim() {
            "MemTotal" => mem_total = Some(bytes),
            "MemAvailable" => mem_available = Some(bytes),
            "MemFree" => mem_free = bytes,
            "Buffers" => buffers = bytes,
            "Cached" => cached = bytes,
            "SwapTotal" => swap_total = bytes,
            "SwapFree" => swap_free = bytes,
            _ => {}
        }
    }

    let total_bytes = mem_total.filter(|&t| t > 0)?;
    let available_bytes = mem_available
        .unwrap_or_else(|| {
            mem_free
                .saturating_add(buffers)
                .saturating_add(cached)
        })
        .min(total_bytes);
    let used_bytes = total_bytes.saturating_sub(available_bytes);
    let used_pct = clamp_pct(used_bytes as f64 / total_bytes as f64 * 100.0);
    let swap_used_bytes = swap_total.saturating_sub(swap_free);

    Some(MemorySample {
        total_bytes,
        used_bytes,
        available_bytes,
        used_pct,
        swap_total_bytes: swap_total,
        swap_used_bytes,
    })
}

/// 解析 `/proc/loadavg` 前 3 个有限非负浮点数。
fn parse_loadavg(lines: &[&str]) -> Option<LoadSample> {
    let line = lines.iter().find(|l| !l.trim().is_empty())?;
    let mut parts = line.split_whitespace();
    let load1 = parts.next()?.parse::<f64>().ok()?;
    let load5 = parts.next()?.parse::<f64>().ok()?;
    let load15 = parts.next()?.parse::<f64>().ok()?;
    if !(load1.is_finite()
        && load5.is_finite()
        && load15.is_finite()
        && load1 >= 0.0
        && load5 >= 0.0
        && load15 >= 0.0)
    {
        return None;
    }
    Some(LoadSample {
        load1,
        load5,
        load15,
    })
}

/// 解析 POSIX `df -kP`（固定 6 列：`source blocks_1k used_1k avail_1k capacity mountpoint`）。
///
/// 若检测到独占行 `__TKMON_V1_DF_ERR__`，仅返回 `(vec![], true)`，不拖垮其余指标。
fn parse_df_kp(lines: &[&str]) -> (Vec<DiskSample>, bool) {
    if lines.contains(&MARKER_DF_ERR) {
        return (Vec::new(), true);
    }

    let mut non_empty = lines.iter().copied().filter(|l| !l.trim().is_empty());
    // 跳过表头行。
    let _header = non_empty.next();

    let mut disks = Vec::new();
    let mut seen_mounts = HashSet::new();

    for line in non_empty {
        if disks.len() >= MONITOR_MAX_DISKS {
            break;
        }
        let Some((source, blocks_str, used_str, avail_str, cap_str, mp_raw)) =
            split_df_kp_row(line)
        else {
            continue;
        };
        if !is_valid_capacity_pct(cap_str) {
            continue;
        }
        let (Ok(blocks_1k), Ok(used_1k), Ok(avail_1k)) = (
            blocks_str.parse::<u64>(),
            used_str.parse::<u64>(),
            avail_str.parse::<u64>(),
        ) else {
            continue;
        };
        if blocks_1k == 0 {
            continue;
        }
        let filesystem = sanitize_kbd_text(source, MAX_FILESYSTEM_CHARS);
        let mount_point = sanitize_kbd_text(mp_raw, MAX_MOUNT_POINT_CHARS);
        if mount_point.is_empty()
            || is_ignored_df_source(&filesystem)
            || is_ignored_df_mount(&mount_point)
            || !seen_mounts.insert(mount_point.clone())
        {
            continue;
        }
        let (Some(total_bytes), Some(used_bytes), Some(avail_bytes)) = (
            blocks_1k.checked_mul(1024),
            used_1k.checked_mul(1024),
            avail_1k.checked_mul(1024),
        ) else {
            continue;
        };

        // 口径注记：ext4 等预留约 5% 块给 root，此处统一采用 used_bytes / total_bytes。
        let used_pct = clamp_pct(used_bytes as f64 / total_bytes as f64 * 100.0);
        disks.push(DiskSample {
            mount_point,
            filesystem,
            total_bytes,
            used_bytes,
            avail_bytes,
            used_pct,
        });
    }

    (disks, false)
}

fn split_df_kp_row(line: &str) -> Option<(&str, &str, &str, &str, &str, &str)> {
    let mut s = line.trim_start();
    let mut fields = [""; 5];
    for field in &mut fields {
        if s.is_empty() {
            return None;
        }
        let end = s.find(char::is_whitespace)?;
        *field = &s[..end];
        s = s[end..].trim_start();
    }
    let mount_point = s.trim();
    if mount_point.is_empty() {
        return None;
    }
    Some((
        fields[0],
        fields[1],
        fields[2],
        fields[3],
        fields[4],
        mount_point,
    ))
}

fn is_valid_capacity_pct(cap: &str) -> bool {
    let Some(num) = cap.strip_suffix('%') else {
        return false;
    };
    if num.is_empty() || !num.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    num.parse::<u8>().is_ok_and(|pct| pct <= 100)
}

fn is_ignored_df_source(source: &str) -> bool {
    let lower = source.to_ascii_lowercase();
    IGNORED_DF_SOURCES.contains(&lower.as_str())
}

/// 严格按 `/` 边界过滤虚拟挂载点，绝不误杀 `/devdata`、`/develop`、`/system`。
fn is_ignored_df_mount(mp: &str) -> bool {
    mp == "/proc"
        || mp.starts_with("/proc/")
        || mp == "/sys"
        || mp.starts_with("/sys/")
        || mp == "/dev"
        || mp.starts_with("/dev/")
        || mp.starts_with("/run/user/")
}

/// 解析 `/proc/net/dev`：使用 `split_once(':')`（兼容 `eth0:12345` 无空格格式），过滤 `lo`。
fn parse_net_dev(lines: &[&str]) -> Option<Vec<NetIfaceRaw>> {
    if lines.len() < 2 {
        return None;
    }
    let mut ifaces = Vec::new();
    let mut seen = HashSet::new();

    for &line in &lines[2..] {
        if ifaces.len() >= MONITOR_MAX_NET_IFACES {
            break;
        }
        let Some((raw_name, rest)) = line.split_once(':') else {
            continue;
        };
        let name = sanitize_kbd_text(raw_name.trim(), MAX_IFACE_NAME_CHARS);
        if name.is_empty() || name == "lo" || !seen.insert(name.clone()) {
            continue;
        }
        let fields: Vec<&str> = rest.split_whitespace().collect();
        if fields.len() < 9 {
            continue;
        }
        let (Ok(rx_bytes), Ok(tx_bytes)) = (fields[0].parse::<u64>(), fields[8].parse::<u64>())
        else {
            continue;
        };
        ifaces.push(NetIfaceRaw {
            name,
            rx_bytes,
            tx_bytes,
        });
    }

    Some(ifaces)
}

fn compute_net_delta(
    prev: Option<&[NetIfaceRaw]>,
    curr: Option<&[NetIfaceRaw]>,
    dt: Duration,
) -> (Option<NetworkSample>, Option<NetBaselineReason>) {
    let Some(curr_ifaces) = curr else {
        return (None, None);
    };
    let Some(prev_ifaces) = prev else {
        return (None, Some(NetBaselineReason::Initial));
    };

    let prev_map: BTreeMap<&str, &NetIfaceRaw> =
        prev_ifaces.iter().map(|i| (i.name.as_str(), i)).collect();
    let curr_map: BTreeMap<&str, &NetIfaceRaw> =
        curr_ifaces.iter().map(|i| (i.name.as_str(), i)).collect();

    if prev_map.len() != curr_map.len()
        || !prev_map.keys().all(|k| curr_map.contains_key(k))
    {
        return (None, Some(NetBaselineReason::NetIfaceChanged));
    }

    let dt_secs = dt.as_secs_f64();
    if !dt_secs.is_finite() || dt_secs <= 0.0 {
        return (None, Some(NetBaselineReason::TooShort));
    }

    let mut total_rx: u64 = 0;
    let mut total_tx: u64 = 0;
    let mut per_iface = Vec::with_capacity(curr_map.len());

    for (name, c) in curr_map {
        let p = prev_map[name];
        let (Some(d_rx), Some(d_tx)) = (
            c.rx_bytes.checked_sub(p.rx_bytes),
            c.tx_bytes.checked_sub(p.tx_bytes),
        ) else {
            return (None, Some(NetBaselineReason::CounterWrap));
        };
        total_rx = total_rx.saturating_add(d_rx);
        total_tx = total_tx.saturating_add(d_tx);
        per_iface.push(NetInterfaceSample {
            name: c.name.clone(),
            rx_bytes_per_sec: finite_non_neg(d_rx as f64 / dt_secs),
            tx_bytes_per_sec: finite_non_neg(d_tx as f64 / dt_secs),
        });
    }

    per_iface.sort_by(|a, b| {
        let total_a = a.rx_bytes_per_sec + a.tx_bytes_per_sec;
        let total_b = b.rx_bytes_per_sec + b.tx_bytes_per_sec;
        total_b
            .partial_cmp(&total_a)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.name.cmp(&b.name))
    });
    per_iface.truncate(MONITOR_MAX_NET_TOP_INTERFACES);

    (
        Some(NetworkSample {
            rx_bytes_per_sec: finite_non_neg(total_rx as f64 / dt_secs),
            tx_bytes_per_sec: finite_non_neg(total_tx as f64 / dt_secs),
            interfaces: per_iface,
        }),
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::SshExecClient;

    fn build_linux_probe(
        stat: &str,
        mem: &str,
        load: &str,
        net: &str,
        df: &str,
    ) -> String {
        format!(
            "{MARKER_OS}\nLinux\n{MARKER_STAT}\n{stat}\n{MARKER_MEM}\n{mem}\n{MARKER_LOAD}\n{load}\n{MARKER_NET}\n{net}\n{MARKER_DF}\n{df}\n{MARKER_END}\n"
        )
    }

    const SAMPLE_STAT: &str = "cpu  1000 100 300 5000 200 50 50 100 40 10";
    const SAMPLE_MEM: &str = "\
MemTotal:       8192000 kB
MemFree:        2048000 kB
MemAvailable:   4096000 kB
Buffers:         512000 kB
Cached:         1024000 kB
SwapTotal:      2097152 kB
SwapFree:       1048576 kB";
    const SAMPLE_LOAD: &str = "0.52 0.38 0.24 1/240 12345";
    const SAMPLE_NET: &str = "\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999999 100 0 0 0 0 0 0 9999999 100 0 0 0 0 0 0
  eth0: 100000 10 0 0 0 0 0 0 200000 10 0 0 0 0 0 0
  wlan0:50000 5 0 0 0 0 0 0 80000 5 0 0 0 0 0 0";
    const SAMPLE_DF: &str = "\
Filesystem     1024-blocks     Used Available Capacity Mounted on
/dev/sda1        100000000 40000000  55000000      43% /
tmpfs              4096000     1024   4094976       1% /run
overlay           50000000 10000000  40000000      20% /var/lib/docker/overlay2/abc
/dev/sdb1         20000000  5000000  15000000      25% /mnt/my data disk";

    #[test]
    fn reuse_sanitize_kbd_text_preserves_chinese_0x9c_and_strips_c1_and_trailing_esc() {
        // '服' UTF-8 字节为 [0xE6, 0x9C, 0x8D]，含 0x9C 续字节，绝不可被当成 OSC ST 截断。
        let input = "服务器\u{009B}31m监控\u{009D}0;evil\u{009C}正常\u{202E}\u{200B}\x1b";
        let cleaned = sanitize_kbd_text(input, 64);
        assert_eq!(cleaned, "服务器监控正常");

        // 超长 200 字符挂载点截断至 MAX_MOUNT_POINT_CHARS (128)。
        let long_mp = format!("/{}", "服".repeat(200));
        let truncated = sanitize_kbd_text(&long_mp, MAX_MOUNT_POINT_CHARS);
        assert_eq!(truncated.chars().count(), MAX_MOUNT_POINT_CHARS);
        assert!(truncated.starts_with("/服"));
    }

    #[test]
    fn probe_command_is_single_line_posix_without_backslash_continuation() {
        assert!(!MONITOR_PROBE_COMMAND.contains('\n'));
        assert!(!MONITOR_PROBE_COMMAND.contains('\r'));
        // 仅允许 printf 转义 `\n`，绝不允许 `\` 续行。
        let mut chars = MONITOR_PROBE_COMMAND.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                assert_eq!(
                    chars.next(),
                    Some('n'),
                    "unexpected backslash escape in probe command"
                );
            }
        }
        assert!(MONITOR_PROBE_COMMAND.contains("timeout 2 df -kP"));
        assert!(MONITOR_PROBE_COMMAND.contains("df -kPl"));
        assert!(MONITOR_PROBE_COMMAND.contains(MARKER_DF_ERR));
        assert!(MONITOR_PROBE_COMMAND.contains("head -n 129"));
        for marker in [
            MARKER_OS,
            MARKER_STAT,
            MARKER_MEM,
            MARKER_LOAD,
            MARKER_NET,
            MARKER_DF,
            MARKER_END,
        ] {
            assert!(
                MONITOR_PROBE_COMMAND.contains(marker),
                "missing marker {marker}"
            );
        }
    }

    #[test]
    fn parse_valid_linux_probe_full_sample() {
        let raw = build_linux_probe(SAMPLE_STAT, SAMPLE_MEM, SAMPLE_LOAD, SAMPLE_NET, SAMPLE_DF);
        let ProbeParseOutcome::Ok(parsed) = parse_probe_output(raw.as_bytes()) else {
            panic!("expected Ok");
        };
        assert_eq!(parsed.os_label, "Linux");
        assert!(!parsed.disk_unavailable);
        assert_eq!(parsed.disks.len(), 2);
        assert_eq!(parsed.disks[0].mount_point, "/");
        // used_bytes / total_bytes 口径（40_000_000 / 100_000_000 = 40.0%，低于 df 的 43%）。
        assert!((parsed.disks[0].used_pct - 40.0).abs() < 1e-6);
        assert_eq!(parsed.disks[1].mount_point, "/mnt/my data disk");
        assert!((parsed.disks[1].used_pct - 25.0).abs() < 1e-6);

        let net = parsed.net_raw.expect("net parsed");
        assert_eq!(net.len(), 2);
        assert!(net.iter().all(|n| n.name != "lo"));

        let load = parsed.load.expect("load parsed");
        assert!((load.load1 - 0.52).abs() < 1e-6);
        assert!((load.load5 - 0.38).abs() < 1e-6);
        assert!((load.load15 - 0.24).abs() < 1e-6);

        assert_eq!(parsed.memory.total_bytes, 8_192_000 * 1024);
        assert_eq!(parsed.memory.available_bytes, 4_096_000 * 1024);
        assert_eq!(parsed.memory.used_bytes, 4_096_000 * 1024);
        assert!((parsed.memory.used_pct - 50.0).abs() < 1e-6);
        assert_eq!(parsed.memory.swap_total_bytes, 2_097_152 * 1024);
        assert_eq!(parsed.memory.swap_used_bytes, 1_048_576 * 1024);
    }

    #[test]
    fn parse_df_err_sets_disk_unavailable_without_failing_other_metrics() {
        let raw = build_linux_probe(
            SAMPLE_STAT,
            SAMPLE_MEM,
            SAMPLE_LOAD,
            SAMPLE_NET,
            MARKER_DF_ERR,
        );
        let ProbeParseOutcome::Ok(parsed) = parse_probe_output(raw.as_bytes()) else {
            panic!("expected Ok even when df failed");
        };
        assert!(parsed.disk_unavailable);
        assert!(parsed.disks.is_empty());
        assert_eq!(parsed.memory.total_bytes, 8_192_000 * 1024);
        assert!(parsed.load.is_some());
        assert!(parsed.net_raw.is_some());
    }

    #[test]
    fn parse_df_preserves_devdata_develop_system_and_rejects_bad_capacity_col() {
        let df = "\
Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/sda1 1000 500 500 50% /devdata
/dev/sda2 1000 200 800 20% /develop
/dev/sda3 1000 300 700 30% /system
devtmpfs 1000 0 1000 0% /dev
/dev/sda4 1000 100 900 10% /dev/shm
/dev/sda5 1000 100 900 10% /proc/bus
/dev/sda6 1000 100 900 10% /sys/fs/cgroup
/dev/sda7 1000 100 900 10% /run/user/1000
/dev/sda8 1000 100 900 badpct /broken
/dev/sda9 1000 100 900 101% /over
/dev/sda10 1000 100 900 % /empty
/dev/sda1 1000 900 100 90% /devdata
squashfs 1000 1000 0 100% /snap/core";

        let raw = build_linux_probe(SAMPLE_STAT, SAMPLE_MEM, SAMPLE_LOAD, SAMPLE_NET, df);
        let ProbeParseOutcome::Ok(parsed) = parse_probe_output(raw.as_bytes()) else {
            panic!("expected Ok");
        };
        let mounts: Vec<&str> = parsed.disks.iter().map(|d| d.mount_point.as_str()).collect();
        assert_eq!(mounts, vec!["/devdata", "/develop", "/system"]);
        // 重复 /devdata 仅保留首条（50%）。
        assert!((parsed.disks[0].used_pct - 50.0).abs() < 1e-6);
    }

    #[test]
    fn parse_df_sanitizes_before_ignore_filter_and_dedup() {
        let df = "\
Filesystem 1024-blocks Used Available Capacity Mounted on
\x1b[0mtmpfs 1000 100 900 10% /tmp-ansi
\x1b[31moverlay 1000 100 900 10% /var/lib/overlay-ansi
/dev/sda1 1000 100 900 10% \x1b[0m/proc/sys
/dev/sda2 1000 100 900 10% \x1b[32m/dev/shm
/dev/sda3 1000 200 800 20% /data
/dev/sda3 1000 800 200 80% \x1b[0m/data";

        let raw = build_linux_probe(SAMPLE_STAT, SAMPLE_MEM, SAMPLE_LOAD, SAMPLE_NET, df);
        let ProbeParseOutcome::Ok(parsed) = parse_probe_output(raw.as_bytes()) else {
            panic!("expected Ok");
        };
        let mounts: Vec<&str> = parsed.disks.iter().map(|d| d.mount_point.as_str()).collect();
        assert_eq!(mounts, vec!["/data"]);
        assert!((parsed.disks[0].used_pct - 20.0).abs() < 1e-6);
    }

    #[test]
    fn is_section_marker_includes_df_err() {
        assert!(is_section_marker(MARKER_DF_ERR));
        assert!(is_section_marker(MARKER_OS));
        assert!(is_section_marker(MARKER_END));
        assert!(!is_section_marker("Linux"));
    }

    #[test]
    fn parse_df_truncates_at_monitor_max_disks() {
        let mut df = String::from("Filesystem 1024-blocks Used Available Capacity Mounted on\n");
        for i in 0..(MONITOR_MAX_DISKS + 10) {
            df.push_str(&format!("/dev/vd{i} 1000 100 900 10% /mnt/d{i}\n"));
        }
        let raw = build_linux_probe(SAMPLE_STAT, SAMPLE_MEM, SAMPLE_LOAD, SAMPLE_NET, &df);
        let ProbeParseOutcome::Ok(parsed) = parse_probe_output(raw.as_bytes()) else {
            panic!("expected Ok");
        };
        assert_eq!(parsed.disks.len(), MONITOR_MAX_DISKS);
    }

    #[test]
    fn parse_meminfo_fallback_without_memavailable() {
        let mem = "\
MemTotal:  1000 kB
MemFree:    100 kB
Buffers:    200 kB
Cached:     300 kB
SwapTotal:    0 kB
SwapFree:     0 kB";
        let raw = build_linux_probe(SAMPLE_STAT, mem, SAMPLE_LOAD, SAMPLE_NET, SAMPLE_DF);
        let ProbeParseOutcome::Ok(parsed) = parse_probe_output(raw.as_bytes()) else {
            panic!("expected Ok");
        };
        assert_eq!(parsed.memory.available_bytes, 600 * 1024);
        assert_eq!(parsed.memory.used_bytes, 400 * 1024);
        assert!((parsed.memory.used_pct - 40.0).abs() < 1e-6);
        assert_eq!(parsed.memory.swap_total_bytes, 0);
        assert_eq!(parsed.memory.swap_used_bytes, 0);
    }

    #[test]
    fn parse_proc_stat_matches_exact_cpu_token_not_cpu0() {
        let stat = "cpu0 9999 9999 9999 9999\ncpu  10 20 30 40 50 60 70 80";
        let raw = build_linux_probe(stat, SAMPLE_MEM, SAMPLE_LOAD, SAMPLE_NET, SAMPLE_DF);
        let ProbeParseOutcome::Ok(parsed) = parse_probe_output(raw.as_bytes()) else {
            panic!("expected Ok");
        };
        assert_eq!(parsed.cpu_raw.user_nice, 30);
        assert_eq!(parsed.cpu_raw.sys_all, 30 + 60 + 70 + 80);
        assert_eq!(parsed.cpu_raw.idle_total, 40 + 50);

        let only_cpu0 = "cpu0 1 2 3 4";
        let raw_bad = build_linux_probe(only_cpu0, SAMPLE_MEM, SAMPLE_LOAD, SAMPLE_NET, SAMPLE_DF);
        assert!(matches!(
            parse_probe_output(raw_bad.as_bytes()),
            ProbeParseOutcome::ParseError { .. }
        ));
    }

    #[test]
    fn parse_proc_net_dev_handles_no_space_after_colon() {
        let net = "\
Inter-| Receive | Transmit
 face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed
eth0:12345 1 0 0 0 0 0 0 67890 1 0 0 0 0 0 0
lo:111 1 0 0 0 0 0 0 222 1 0 0 0 0 0 0";
        let raw = build_linux_probe(SAMPLE_STAT, SAMPLE_MEM, SAMPLE_LOAD, net, SAMPLE_DF);
        let ProbeParseOutcome::Ok(parsed) = parse_probe_output(raw.as_bytes()) else {
            panic!("expected Ok");
        };
        let ifaces = parsed.net_raw.expect("net parsed");
        assert_eq!(ifaces.len(), 1);
        assert_eq!(ifaces[0].name, "eth0");
        assert_eq!(ifaces[0].rx_bytes, 12345);
        assert_eq!(ifaces[0].tx_bytes, 67890);
    }

    #[test]
    fn parse_empty_stdout_and_missing_header_map_to_unsupported_os() {
        assert_eq!(
            parse_probe_output(b""),
            ProbeParseOutcome::UnsupportedOs {
                os_label: None,
                detail: "empty exec output".into(),
            }
        );

        let ps_err = b"printf : The term 'printf' is not recognized as the name of a cmdlet.";
        assert!(matches!(
            parse_probe_output(ps_err),
            ProbeParseOutcome::UnsupportedOs { os_label: None, detail } if detail == "missing probe header"
        ));
    }

    #[test]
    fn parse_non_linux_and_missing_markers_classify_uniquely() {
        let darwin = format!("{MARKER_OS}\nDarwin\x1b[31m\n{MARKER_END}\n");
        assert!(matches!(
            parse_probe_output(darwin.as_bytes()),
            ProbeParseOutcome::UnsupportedOs {
                os_label: Some(ref os),
                ..
            } if os == "Darwin"
        ));

        let freebsd = format!("{MARKER_OS}\nFreeBSD\n");
        assert!(matches!(
            parse_probe_output(freebsd.as_bytes()),
            ProbeParseOutcome::UnsupportedOs {
                os_label: Some(ref os),
                ..
            } if os == "FreeBSD"
        ));

        // 缺少 __TKMON_V1_END__ → parse_error。
        let no_end = format!(
            "{MARKER_OS}\nLinux\n{MARKER_STAT}\n{SAMPLE_STAT}\n{MARKER_MEM}\n{SAMPLE_MEM}\n{MARKER_LOAD}\n{SAMPLE_LOAD}\n{MARKER_NET}\n{SAMPLE_NET}\n{MARKER_DF}\n{SAMPLE_DF}\n"
        );
        assert!(matches!(
            parse_probe_output(no_end.as_bytes()),
            ProbeParseOutcome::ParseError { ref detail } if detail.contains(MARKER_END)
        ));

        // 顺序错乱：MEM 在 STAT 之前 → parse_error。
        let bad_order = format!(
            "{MARKER_OS}\nLinux\n{MARKER_MEM}\n{SAMPLE_MEM}\n{MARKER_STAT}\n{SAMPLE_STAT}\n{MARKER_LOAD}\n{SAMPLE_LOAD}\n{MARKER_NET}\n{SAMPLE_NET}\n{MARKER_DF}\n{SAMPLE_DF}\n{MARKER_END}\n"
        );
        assert!(matches!(
            parse_probe_output(bad_order.as_bytes()),
            ProbeParseOutcome::ParseError { .. }
        ));

        // MemTotal = 0 → parse_error。
        let zero_mem = build_linux_probe(
            SAMPLE_STAT,
            "MemTotal: 0 kB\nMemFree: 0 kB",
            SAMPLE_LOAD,
            SAMPLE_NET,
            SAMPLE_DF,
        );
        assert!(matches!(
            parse_probe_output(zero_mem.as_bytes()),
            ProbeParseOutcome::ParseError { .. }
        ));
    }

    #[test]
    fn delta_first_sample_and_cpu_breakdown_without_iowait_in_total() {
        let t0 = Instant::now();
        let raw1 = build_linux_probe(
            "cpu  100 0 50 700 100 0 0 50 999 999",
            SAMPLE_MEM,
            SAMPLE_LOAD,
            SAMPLE_NET,
            SAMPLE_DF,
        );
        let ProbeParseOutcome::Ok(p1) = parse_probe_output(raw1.as_bytes()) else {
            panic!("p1 ok");
        };
        let (snap1, prev1) = compute_monitor_sample(None, &p1, t0);
        assert!(snap1.baseline_pending);
        assert_eq!(snap1.baseline_reason, Some(BaselineReason::Initial));
        assert_eq!(snap1.net_baseline_reason, Some(NetBaselineReason::Initial));
        assert!(snap1.cpu.is_none());
        assert!(snap1.network.is_none());

        // Δuser=10, Δsys=5+5(steal)=10, Δidle=60, Δiowait=20, Δtotal=100 (guest 重复计入已忽略)
        // d_idle_total = 60 + 20 = 80, d_busy = 100 - 80 = 20 (不含 iowait！)
        let raw2 = build_linux_probe(
            "cpu  110 0 55 760 120 0 0 55 1500 1500",
            SAMPLE_MEM,
            SAMPLE_LOAD,
            "\
Inter-| Receive | Transmit
 face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed
  eth0: 102000 10 0 0 0 0 0 0 204000 10 0 0 0 0 0 0
  wlan0:51000 5 0 0 0 0 0 0 82000 5 0 0 0 0 0 0",
            SAMPLE_DF,
        );
        let ProbeParseOutcome::Ok(p2) = parse_probe_output(raw2.as_bytes()) else {
            panic!("p2 ok");
        };
        let (snap2, _prev2) = compute_monitor_sample(Some(&prev1), &p2, t0 + Duration::from_secs(2));
        assert!(!snap2.baseline_pending);
        assert_eq!(snap2.baseline_reason, None);
        assert_eq!(snap2.net_baseline_reason, None);
        let cpu = snap2.cpu.expect("cpu computed");
        assert!((cpu.total_pct - 20.0).abs() < 1e-6);
        assert!((cpu.user_pct - 10.0).abs() < 1e-6);
        assert!((cpu.sys_pct - 10.0).abs() < 1e-6);
        assert!((cpu.iowait_pct - 20.0).abs() < 1e-6);

        let net = snap2.network.expect("net computed");
        // (2000 + 1000) / 2s = 1500 B/s RX; (4000 + 2000) / 2s = 3000 B/s TX
        assert!((net.rx_bytes_per_sec - 1500.0).abs() < 1e-6);
        assert!((net.tx_bytes_per_sec - 3000.0).abs() < 1e-6);
        assert_eq!(net.interfaces[0].name, "eth0");
    }

    #[test]
    fn delta_window_expired_and_too_short_reset_full_baseline() {
        let t0 = Instant::now();
        let raw = build_linux_probe(SAMPLE_STAT, SAMPLE_MEM, SAMPLE_LOAD, SAMPLE_NET, SAMPLE_DF);
        let ProbeParseOutcome::Ok(p) = parse_probe_output(raw.as_bytes()) else {
            panic!("ok");
        };
        let (_, prev) = compute_monitor_sample(None, &p, t0);

        let (expired, _) =
            compute_monitor_sample(Some(&prev), &p, t0 + MONITOR_MAX_DELTA_WINDOW + Duration::from_secs(1));
        assert!(expired.baseline_pending);
        assert_eq!(expired.baseline_reason, Some(BaselineReason::WindowExpired));
        assert_eq!(
            expired.net_baseline_reason,
            Some(NetBaselineReason::WindowExpired)
        );
        assert!(expired.cpu.is_none());
        assert!(expired.network.is_none());

        let (short, _) = compute_monitor_sample(Some(&prev), &p, t0 + Duration::from_millis(50));
        assert!(short.baseline_pending);
        assert_eq!(short.baseline_reason, Some(BaselineReason::TooShort));
        assert_eq!(short.net_baseline_reason, Some(NetBaselineReason::TooShort));
        assert!(short.cpu.is_none());
        assert!(short.network.is_none());

        // d_total == 0
        let (zero, _) = compute_monitor_sample(Some(&prev), &p, t0 + Duration::from_secs(2));
        assert!(zero.baseline_pending);
        assert_eq!(zero.baseline_reason, Some(BaselineReason::ZeroDelta));
        assert!(zero.cpu.is_none());

        // CPU counter wrap
        let wrapped_raw = build_linux_probe(
            "cpu  10 0 10 10 0 0 0 0",
            SAMPLE_MEM,
            SAMPLE_LOAD,
            SAMPLE_NET,
            SAMPLE_DF,
        );
        let ProbeParseOutcome::Ok(p_wrap) = parse_probe_output(wrapped_raw.as_bytes()) else {
            panic!("ok");
        };
        let (wrap, _) = compute_monitor_sample(Some(&prev), &p_wrap, t0 + Duration::from_secs(2));
        assert!(wrap.baseline_pending);
        assert_eq!(wrap.baseline_reason, Some(BaselineReason::CounterWrap));
        assert!(wrap.cpu.is_none());
    }

    #[test]
    fn delta_net_wrap_and_iface_change_do_not_clobber_cpu() {
        let t0 = Instant::now();
        let raw1 = build_linux_probe(
            "cpu  100 0 50 750 0 0 0 0",
            SAMPLE_MEM,
            SAMPLE_LOAD,
            SAMPLE_NET,
            SAMPLE_DF,
        );
        let ProbeParseOutcome::Ok(p1) = parse_probe_output(raw1.as_bytes()) else {
            panic!("ok");
        };
        let (_, prev1) = compute_monitor_sample(None, &p1, t0);

        // 单卡回绕 → network: None + CounterWrap，但 CPU 照常正常！
        let raw_wrap = build_linux_probe(
            "cpu  120 0 60 820 0 0 0 0",
            SAMPLE_MEM,
            SAMPLE_LOAD,
            "\
Inter-| Receive | Transmit
 face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed
  eth0: 500 1 0 0 0 0 0 0 200000 10 0 0 0 0 0 0
  wlan0:60000 5 0 0 0 0 0 0 90000 5 0 0 0 0 0 0",
            SAMPLE_DF,
        );
        let ProbeParseOutcome::Ok(p_wrap) = parse_probe_output(raw_wrap.as_bytes()) else {
            panic!("ok");
        };
        let (snap_wrap, prev_wrap) =
            compute_monitor_sample(Some(&prev1), &p_wrap, t0 + Duration::from_secs(2));
        assert!(!snap_wrap.baseline_pending);
        assert_eq!(snap_wrap.baseline_reason, None);
        assert!(snap_wrap.cpu.is_some());
        assert!((snap_wrap.cpu.unwrap().total_pct - 30.0).abs() < 1e-6);
        assert!(snap_wrap.network.is_none());
        assert_eq!(
            snap_wrap.net_baseline_reason,
            Some(NetBaselineReason::CounterWrap)
        );

        // 网卡集合变化 → network: None + NetIfaceChanged，但 CPU 照常正常！
        let raw_iface = build_linux_probe(
            "cpu  130 0 70 900 0 0 0 0",
            SAMPLE_MEM,
            SAMPLE_LOAD,
            "\
Inter-| Receive | Transmit
 face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed
  eth0: 1000 1 0 0 0 0 0 0 205000 10 0 0 0 0 0 0",
            SAMPLE_DF,
        );
        let ProbeParseOutcome::Ok(p_iface) = parse_probe_output(raw_iface.as_bytes()) else {
            panic!("ok");
        };
        let (snap_iface, _) =
            compute_monitor_sample(Some(&prev_wrap), &p_iface, t0 + Duration::from_secs(4));
        assert!(!snap_iface.baseline_pending);
        assert!(snap_iface.cpu.is_some());
        assert!((snap_iface.cpu.unwrap().total_pct - 20.0).abs() < 1e-6);
        assert!(snap_iface.network.is_none());
        assert_eq!(
            snap_iface.net_baseline_reason,
            Some(NetBaselineReason::NetIfaceChanged)
        );
    }

    #[test]
    fn ssh_exec_client_is_send_sync_and_clone() {
        fn assert_traits<T: Send + Sync + Clone>() {}
        assert_traits::<SshExecClient>();
    }

    #[test]
    fn classify_exec_error_maps_all_variants() {
        assert_eq!(
            classify_exec_error(&ExecError::Closed),
            (MonitorStatus::Disconnected, None)
        );
        assert_eq!(
            classify_exec_error(&ExecError::Timeout),
            (MonitorStatus::Timeout, None)
        );
        assert_eq!(
            classify_exec_error(&ExecError::OutputLimit),
            (MonitorStatus::OutputLimit, None)
        );
        let (status, detail) =
            classify_exec_error(&ExecError::Rejected("refused\x1b[31m".into()));
        assert_eq!(status, MonitorStatus::ExecRejected);
        assert_eq!(detail.as_deref(), Some("refused"));

        let (t_status, t_detail) =
            classify_exec_error(&ExecError::Transport("connect 10.0.0.1:22 /tmp/sock".into()));
        assert_eq!(t_status, MonitorStatus::ExecRejected);
        assert_eq!(t_detail.as_deref(), Some("transport error"));
    }
}
