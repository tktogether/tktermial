//! 传输 IPC 绑定层（M2a Task 5）：A4 命令（`transfer_add` / `transfer_list` /
//! `transfer_pause|resume|cancel|retry`、`remote_list` / `remote_stat_exists` /
//! `local_list_dir`）与事件（`transfer://progress/{id}`、
//! `transfer://done/{id}`）的前端唯一封装。
//!
//! 线格式纪律：
//! - 顶层命令参数按 Tauri 约定用 camelCase（`sessionId` / `remotePath`）；
//! - 嵌套 `TransferJob` 是 serde 直通结构，字段保持 snake_case
//!   （`session_id` / `local_path` / `remote_path`）；
//! - 事件载荷保持后端字段名（`bytes_done` / `size` / `speed_bps`），由
//!   store 的 `applyProgress/applyDone` 负责映射到视图字段。

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

/** 传输方向（与后端 `Direction` 的 serde 小写线格式一致）。 */
export type TransferDirection = 'upload' | 'download'

/** 冲突策略（与后端 `ConflictStrategy` 的小写线格式一致）。 */
export type ConflictStrategy = 'overwrite' | 'skip' | 'rename'

const CONFLICT_STRATEGIES: readonly ConflictStrategy[] = [
  'overwrite',
  'skip',
  'rename',
]

/** 后端队列状态（restore-pending 只存在于前端视图，不在线格式中）。 */
export type TransferState = 'queued' | 'running' | 'paused' | 'done' | 'failed'

/** 源文件续传指纹（与后端 `TransferFingerprint` 线格式一致）。 */
export interface TransferFingerprint {
  size: number
  /** 修改时间（Unix 秒）；服务器/平台无法提供时为缺省或 null。 */
  mtime_secs?: number | null
}

/** `transfer_add` 单项入队请求（字段名与后端 serde 结构一一对应）。 */
export interface TransferJob {
  session_id: number
  direction: TransferDirection
  local_path: string
  remote_path: string
  /** 缺省时先做冲突预判（存在则返回 conflict=true，不入队）。 */
  conflict?: ConflictStrategy
  /** 恢复续传：旧进程创建、后端校验属于目标的 `.part` 路径。 */
  part_path?: string
  /** 旧进度元数据；实际 offset 以后端 `.part` 长度为权威。 */
  offset?: number
  /** 跨会话续传凭据：旧任务源指纹；不一致时后端首次尝试立即失败。 */
  source_fingerprint?: TransferFingerprint
}

/** `transfer_add` 单项结果；Skip 策略与冲突预判时 id 缺省。 */
export interface TransferAddResult {
  id?: number
  conflict?: boolean
  rename_candidate?: string
}

/** `transfer_list` 行。 */
export interface TransferItemDto {
  id: number
  session_id: number
  direction: TransferDirection
  local_path: string
  remote_path: string
  size: number
  bytes_done: number
  state: TransferState
  /** 本次任务创建的 `.part` 路径；前端持久化后供重启恢复复用。 */
  part_path: string
  error?: string
  /** 源续传凭据（首次尝试捕获/重绑带入）；前端持久化后供后续恢复/重绑。 */
  fingerprint?: TransferFingerprint
}

/** 远端目录条目（`remote_list` 行）。 */
export interface RemoteEntry {
  name: string
  path: string
  is_dir: boolean
  size: number
  /** 修改时间（Unix 秒）；服务器未提供时缺省。 */
  mtime?: number
  /** POSIX 权限位（含类型位，如 0o100644）；服务器未提供时缺省。
   * 只用于展示与权限对话框初始值，chmod 只提交 0..=0o7777。 */
  mode?: number
  /** 是否为符号链接（不跟随目标）；旧载荷/测试夹具可缺省，视为非链接。 */
  is_symlink?: boolean
  /** 属主用户 id；服务器未提供时缺省（只展示，不提供 chown）。 */
  uid?: number
  /** 属主组 id；服务器未提供时缺省（只展示，不提供 chgrp）。 */
  gid?: number
}

/** 本地目录条目（`local_list_dir` 行）。 */
export interface LocalEntry {
  name: string
  path: string
  is_dir: boolean
  /** 是否为普通文件（F5 Task 3 R1）：特殊文件（FIFO/设备）为 false；
   * 旧载荷/测试夹具可缺省，按普通文件处理（远端 DTO 无此字段）。 */
  is_file?: boolean
  size: number
  /** 修改时间（Unix 秒）；无法读取或早于 Unix 纪元时缺省。 */
  mtime_secs?: number
  /** 是否为链接类条目（符号链接；Windows 另含 junction/mount point 等
   * reparse point；递归传输跳过）。旧载荷/测试夹具可缺省，视为非链接。 */
  is_symlink?: boolean
  /** 是否隐藏条目（F5 Task 1）：名称以 `.` 开头，或 Windows 上带
   * HIDDEN/SYSTEM 属性。旧载荷/测试夹具可缺省，前端按点文件兜底。 */
  is_hidden?: boolean
  /** 是否只读（F5 Task 4）：Windows 为只读文件属性；非 Windows 为无写位。
   * 旧载荷/测试夹具可缺省，视为可写。 */
  is_readonly?: boolean
}

/** 本地目录列表结果（`local_list_dir` 返回值）：保留可读条目并上报部分失败。 */
export interface LocalDirListing {
  entries: LocalEntry[]
  partial: boolean
  skippedCount: number
}

/** 本地根（`local_list_roots` 行）：Windows 盘符或 POSIX `/`。 */
export interface LocalRoot {
  /** 根短名（Windows `C:`；POSIX `/`）。 */
  name: string
  /** 根路径（Windows `C:\`；POSIX `/`）。 */
  path: string
}

/** 系统拖入条目（`local_probe_entry` 行）：后端复核后的真实本地路径。 */
export interface LocalProbeEntry {
  /** 条目名（单层文件名，用于远端目标拼接与显示）。 */
  name: string
  /** 条目完整路径（入参原样回传）。 */
  path: string
  /** 是否为目录（链接类条目恒为 false：不跟随）。 */
  is_dir: boolean
  /** 是否为普通文件（F5 Task 3 R1）：特殊文件由命令以
   * `unsupported-file-type` 拒绝，不会以正常条目返回。 */
  is_file: boolean
  /** 文件大小（字节）；目录为 0。 */
  size: number
  /** 链接类条目（符号链接/junction/reparse point）：跳过、不传输。 */
  is_symlink: boolean
}

/** `transfer://progress/{id}` 载荷。 */
export interface TransferProgressPayload {
  bytes_done: number
  size: number
  speed_bps: number
}

/** `transfer://done/{id}` 载荷。 */
export interface TransferDonePayload {
  ok: boolean
  error?: string
}

/** 传输事件处理器（`watchTransfer` 用）。 */
export interface TransferEventHandlers {
  onProgress: (payload: TransferProgressPayload) => void
  onDone: (payload: TransferDonePayload) => void
}

/** 后端任务 id 为 u64 正整数；非法 id 不发起 IPC。 */
function toTransferId(id: number): number {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`invalid transfer id: "${id}"`)
  }
  return id
}

/** `transfer://progress/{id}` 事件名（与后端 `progress_event_name` 一致）。 */
export function progressEventName(id: number): string {
  return `transfer://progress/${toTransferId(id)}`
}

/** `transfer://done/{id}` 事件名（与后端 `done_event_name` 一致）。 */
export function doneEventName(id: number): string {
  return `transfer://done/${toTransferId(id)}`
}

// —— 队列命令 ——

/** 入队一批传输（两阶段：任一源校验/冲突预判失败则整批不入队）。 */
export async function addTransfers(jobs: TransferJob[]): Promise<TransferAddResult[]> {
  return invoke<TransferAddResult[]>('transfer_add', { jobs })
}

/** 冲突决策：字符串策略（单文件兼容形态）或携带“本批剩余冲突同策略”。 */
export interface ConflictDecision {
  strategy: ConflictStrategy
  /** 用户勾选“对本次批量剩余冲突应用同一策略”（缺省/单文件为 false）。 */
  applyToAll?: boolean
}

/** 冲突请求元数据：批量操作要求对话框展示“剩余冲突同策略”复选框。 */
export interface ConflictRequestOptions {
  allowApplyToAll?: boolean
}

/** 冲突处理回调（Task 9 契约）：由上层以对话框注入，A10 接入实现。
 * 返回字符串保持既有单文件语义；返回 `ConflictDecision` 可携带 applyToAll。 */
export type ConflictHandler = (
  job: TransferJob,
  renameCandidate?: string,
  options?: ConflictRequestOptions,
) => Promise<ConflictStrategy | ConflictDecision>

/** 归一冲突决策：字符串视为 applyToAll=false；非法策略拒绝（不做静默降级）。 */
export function normalizeConflictDecision(
  decision: ConflictStrategy | ConflictDecision,
): Required<ConflictDecision> {
  const strategy =
    typeof decision === 'string' ? decision : decision?.strategy
  if (!CONFLICT_STRATEGIES.includes(strategy)) {
    throw new Error(`invalid conflict strategy: "${String(strategy)}"`)
  }
  return {
    strategy,
    applyToAll:
      typeof decision === 'object' && decision !== null && decision.applyToAll === true,
  }
}

/**
 * 批量冲突包装器（F4 Task 2）：首次冲突交上层对话框并允许勾选 applyToAll；
 * 勾选后本批剩余冲突直接复用该策略（不再弹窗）。包装器实例即批次边界：
 * 每批新建，策略不跨批/跨操作泄漏；未勾选时逐条询问。
 */
export function createBatchConflictHandler(onConflict: ConflictHandler): ConflictHandler {
  let applyAll: ConflictStrategy | null = null
  return async (job, renameCandidate) => {
    if (applyAll !== null) return { strategy: applyAll, applyToAll: true }
    const decision = normalizeConflictDecision(
      await onConflict(job, renameCandidate, { allowApplyToAll: true }),
    )
    if (decision.applyToAll) applyAll = decision.strategy
    return decision
  }
}

/** 单项入队结果：已入队 / 按用户选择跳过 / 冲突但无处理入口 / 响应无效。 */
export type EnqueueOutcome =
  | 'queued'
  | 'skipped'
  | 'conflict-unhandled'
  | 'invalid-result'

/** 入队解析结果：`results` 仅在 `queued` 时存在，供调用方登记 store。 */
export interface EnqueueResolution {
  outcome: EnqueueOutcome
  /** 成功入队时最终一次 `transfer_add` 的逐项结果（含 id/rename_candidate）。 */
  results?: TransferAddResult[]
}

/** `transfer_add` 成功入队必须返回后端任务 id（u64 正整数）。 */
function hasTransferId(result: TransferAddResult | undefined): boolean {
  return (
    result !== undefined &&
    typeof result.id === 'number' &&
    Number.isSafeInteger(result.id) &&
    result.id > 0
  )
}

/**
 * 单项入队（Task 9）：先无策略预判冲突；目标已存在时由 `onConflict`
 * 决定策略后带 `conflict` 字段重入队。skip 不入队；未注入回调时返回
 * `conflict-unhandled`（调用方必须提示，不得静默覆盖/跳过）；回调拒绝
 * 原样上抛（调用方提示后可继续操作）；空/缺 id 结果返回
 * `invalid-result`，不得当作成功。成功时 `results` 携带后端最终结果，
 * 供调用方以 `trackEnqueued` 登记队列（Task 10 评审 I1）。
 */
export async function enqueueTransferWithConflict(
  job: TransferJob,
  onConflict?: ConflictHandler,
): Promise<EnqueueResolution> {
  const first = (await addTransfers([job]))[0]
  if (first !== undefined && first.conflict === true) {
    if (onConflict === undefined) return { outcome: 'conflict-unhandled' }
    const decision = normalizeConflictDecision(
      await onConflict(job, first.rename_candidate),
    )
    if (decision.strategy === 'skip') return { outcome: 'skipped' }
    // overwrite/rename 由后端在指定策略下选目标（rename 用后端空闲候选名）。
    const confirmed = (await addTransfers([
      { ...job, conflict: decision.strategy },
    ]))[0]
    if (confirmed !== undefined && confirmed.conflict === true) {
      return { outcome: 'conflict-unhandled' }
    }
    return hasTransferId(confirmed)
      ? { outcome: 'queued', results: [confirmed] }
      : { outcome: 'invalid-result' }
  }
  return hasTransferId(first)
    ? { outcome: 'queued', results: [first] }
    : { outcome: 'invalid-result' }
}

/** 队列快照（按任务 id 升序）。 */
export async function listTransfers(): Promise<TransferItemDto[]> {
  return invoke<TransferItemDto[]>('transfer_list')
}

/** 暂停任务（保留 `.part` 与 offset）。 */
export async function pauseTransfer(id: number): Promise<void> {
  await invoke('transfer_pause', { id: toTransferId(id) })
}

/** 恢复暂停任务（后端复核会话存活与源指纹）。 */
export async function resumeTransfer(id: number): Promise<void> {
  await invoke('transfer_resume', { id: toTransferId(id) })
}

/** 取消任务。返回早于 `.part` 清理完成：前端按事件/队列列表收敛。 */
export async function cancelTransfer(id: number): Promise<void> {
  await invoke('transfer_cancel', { id: toTransferId(id) })
}

/** 重试失败任务（后端复核会话存活与源指纹）。 */
export async function retryTransfer(id: number): Promise<void> {
  await invoke('transfer_retry', { id: toTransferId(id) })
}

// —— SFTP 浏览命令 ——

/** 列出远端目录。 */
export async function listRemoteDirectory(
  sessionId: number,
  path: string,
): Promise<RemoteEntry[]> {
  return invoke<RemoteEntry[]>('remote_list', { sessionId, path })
}

/** 远端路径是否存在（上传前显式冲突检查）。 */
export async function remotePathExists(
  sessionId: number,
  remotePath: string,
): Promise<boolean> {
  return invoke<boolean>('remote_stat_exists', { sessionId, remotePath })
}

/** 创建远端目录（Task 1 `SftpSession::mkdir` 的薄封装，单层不建父目录）。 */
export async function mkdirRemote(sessionId: number, remotePath: string): Promise<void> {
  await invoke('remote_mkdir', { sessionId, remotePath })
}

/**
 * 重命名远端文件或目录。
 *
 * `overwrite` 默认 false（严格 rename：目标出现即失败，不静默覆盖）；
 * 用户完成覆盖确认后才传 true，由后端走安全三阶段替换（目标为目录拒绝）。
 */
export async function renameRemote(
  sessionId: number,
  fromPath: string,
  toPath: string,
  overwrite = false,
): Promise<void> {
  await invoke('remote_rename', { sessionId, fromPath, toPath, overwrite })
}

/** 删除远端文件或目录（目录按递归删除语义，由后端执行）。 */
export async function removeRemote(
  sessionId: number,
  remotePath: string,
  isDir: boolean,
): Promise<void> {
  await invoke('remote_remove', { sessionId, remotePath, isDir })
}

/**
 * 修改远端权限位（F5 Task 4）：只接受 0..=0o7777（含 setuid/setgid/
 * sticky）。客户端先拒绝越界值，后端 core 再次校验；不提供 chown。
 */
export async function chmodRemote(
  sessionId: number,
  remotePath: string,
  mode: number,
): Promise<void> {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new Error(
      `invalid permission mode: ${String(mode)} (allowed 0..=0o7777)`,
    )
  }
  await invoke('remote_chmod', { sessionId, remotePath, mode })
}

/** 列出本地目录（含部分失败标记与跳过计数）。 */
export async function listLocalDirectoryWithPartial(
  path: string,
): Promise<LocalDirListing> {
  return invoke<LocalDirListing>('local_list_dir', { path })
}

/** 列出本地目录（不存在/不可读以错误返回，不当作空目录）。 */
export async function listLocalDirectory(path: string): Promise<LocalEntry[]> {
  const listing = await listLocalDirectoryWithPartial(path)
  if (
    typeof listing !== 'object' ||
    listing === null ||
    !Array.isArray(listing.entries)
  ) {
    throw new TypeError('invalid local_list_dir response')
  }
  return listing.entries
}

/**
 * 枚举本地根（Windows `GetLogicalDrives` 已分配盘符；非 Windows `/`）。
 *
 * 失败时由盘符菜单展示原因并提供重试；只枚举盘符，不读取任何盘符内容，
 * 也不影响当前目录列表。
 */
export async function listLocalRoots(): Promise<LocalRoot[]> {
  return invoke<LocalRoot[]>('local_list_roots')
}

/** 创建本地目录（递归创建父目录；已存在视为成功）。 */
export async function createLocalDirectory(path: string): Promise<void> {
  await invoke('local_create_dir', { path })
}

/**
 * 切换本地条目只读属性（F5 Task 4）。
 *
 * Windows 设置/清除只读文件属性；非 Windows 由后端明确返回不支持错误。
 * 链接类条目由后端拒绝（不跟随目标）。失败时调用方必须恢复原状态并提示。
 */
export async function setLocalReadonly(
  path: string,
  readonly: boolean,
): Promise<void> {
  await invoke('local_set_readonly', { path, readonly })
}

/**
 * 读取系统拖入的本地条目元数据（F5 Task 3）：后端校验绝对路径、存在性与
 * 链接类型，不跟随链接。错误为稳定错误码字符串（`invalid-path` /
 * `not-found` / `probe-failed: …`），调用方据此显示 i18n 提示且不发起入队。
 */
export async function probeLocalEntry(path: string): Promise<LocalProbeEntry> {
  return invoke<LocalProbeEntry>('local_probe_entry', { path })
}

/**
 * 在系统资源管理器中选中本地路径（拖出替代入口）。Windows 为
 * `explorer.exe /select,`；非 Windows 以后端错误码 `unsupported-platform`
 * 拒绝。`.part` 临时文件、不存在与非法路径均拒绝。
 */
export async function revealLocalPath(path: string): Promise<void> {
  await invoke('local_reveal_path', { path })
}

// —— 事件 ——

/**
 * 绑定单个传输任务的进度/完成事件。返回的解绑函数同时注销两个监听；
 * 第二个监听注册失败时先注销第一个再上抛，避免悬挂监听。
 */
export async function watchTransfer(
  id: number,
  handlers: TransferEventHandlers,
): Promise<UnlistenFn> {
  const transferId = toTransferId(id)
  const unlistenProgress = await listen<TransferProgressPayload>(
    progressEventName(transferId),
    (event) => handlers.onProgress(event.payload),
  )
  let unlistenDone: UnlistenFn
  try {
    unlistenDone = await listen<TransferDonePayload>(doneEventName(transferId), (event) =>
      handlers.onDone(event.payload),
    )
  } catch (error) {
    unlistenProgress()
    throw error
  }
  return () => {
    unlistenProgress()
    unlistenDone()
  }
}
