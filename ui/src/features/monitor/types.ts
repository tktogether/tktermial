//! M3 B5（M3b-2）SSH 监控面板前端领域类型与常量。
//!
//! 字段名与状态枚举值严格对齐 `src-tauri/src/monitor.rs` 与 `core/src/monitor.rs`：
//! - `MonitorSampleDto` 为 `camelCase`；
//! - `MonitorStatus` / `BaselineReason` / `NetBaselineReason` 为 `snake_case`。

/** 单会话趋势环缓冲最大点数（与设计契约对齐）。 */
export const MONITOR_MAX_HISTORY_POINTS = 60

/** 可选采样间隔（毫秒，纯内存，零 localStorage）。 */
export const MONITOR_INTERVAL_OPTIONS = [2000, 5000, 10000] as const
export type MonitorIntervalMs = (typeof MONITOR_INTERVAL_OPTIONS)[number]
export const MONITOR_DEFAULT_INTERVAL_MS: MonitorIntervalMs = 2000

/** 可恢复错误连续达到该次数后自动暂停轮询。 */
export const MONITOR_FAILURE_PAUSE_THRESHOLD = 3

/** 监控采样唯一结构化状态码（snake_case）。 */
export type MonitorStatus =
  | 'ok'
  | 'unsupported_os'
  | 'exec_rejected'
  | 'timeout'
  | 'disconnected'
  | 'output_limit'
  | 'parse_error'
  | 'busy'

/** 整帧/CPU 基准待建立原因（snake_case）。 */
export type BaselineReason =
  | 'initial'
  | 'window_expired'
  | 'too_short'
  | 'counter_wrap'
  | 'zero_delta'

/** 网络独立基准待建立原因（snake_case；不影响 CPU）。 */
export type NetBaselineReason =
  | 'initial'
  | 'window_expired'
  | 'too_short'
  | 'counter_wrap'
  | 'net_iface_changed'

/** 首次出现即自动暂停后台轮询的不可恢复状态。 */
export const UNRECOVERABLE_MONITOR_STATUSES: ReadonlySet<MonitorStatus> = new Set([
  'unsupported_os',
  'exec_rejected',
  'output_limit',
  'disconnected',
])

/** 计入连续失败次数的可恢复状态。 */
export const RECOVERABLE_FAILURE_STATUSES: ReadonlySet<MonitorStatus> = new Set([
  'timeout',
  'parse_error',
])

export interface CpuSampleDto {
  totalPct: number
  userPct: number
  sysPct: number
  iowaitPct: number
}

export interface MemorySampleDto {
  totalBytes: number
  usedBytes: number
  availableBytes: number
  usedPct: number
  swapTotalBytes: number
  swapUsedBytes: number
}

export interface LoadSampleDto {
  load1: number
  load5: number
  load15: number
}

export interface DiskSampleDto {
  mountPoint: string
  filesystem: string
  totalBytes: number
  usedBytes: number
  availBytes: number
  usedPct: number
}

export interface NetInterfaceSampleDto {
  name: string
  rxBytesPerSec: number
  txBytesPerSec: number
}

export interface NetworkSampleDto {
  rxBytesPerSec: number
  txBytesPerSec: number
  interfaces: NetInterfaceSampleDto[]
}

/** 后端 `MonitorSampleDto`（camelCase，零秘密、零主机名、零用户名）。 */
export interface MonitorSampleDto {
  sessionId: number
  sampledAtMs: number
  status: MonitorStatus
  baselinePending: boolean
  baselineReason?: BaselineReason
  netBaselineReason?: NetBaselineReason
  diskUnavailable: boolean
  osLabel?: string
  detail?: string
  cpu?: CpuSampleDto
  memory?: MemorySampleDto
  load?: LoadSampleDto
  disks: DiskSampleDto[]
  network?: NetworkSampleDto
}

/** 前端趋势图环缓冲单个采样点（纯内存）。 */
export interface MonitorHistoryPoint {
  sampledAtMs: number
  cpuPct: number | null
  memPct: number | null
  rxBytesPerSec: number | null
  txBytesPerSec: number | null
}

export type MonitorPanelPhase = 'local' | 'disconnected' | 'pending' | 'ready'
