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

/** 后端队列状态（restore-pending 只存在于前端视图，不在线格式中）。 */
export type TransferState = 'queued' | 'running' | 'paused' | 'done' | 'failed'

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
}

/** 远端目录条目（`remote_list` 行）。 */
export interface RemoteEntry {
  name: string
  path: string
  is_dir: boolean
  size: number
  /** 修改时间（Unix 秒）；服务器未提供时缺省。 */
  mtime?: number
}

/** 本地目录条目（`local_list_dir` 行）。 */
export interface LocalEntry {
  name: string
  path: string
  is_dir: boolean
  size: number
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

/** 重命名远端文件或目录。 */
export async function renameRemote(
  sessionId: number,
  fromPath: string,
  toPath: string,
): Promise<void> {
  await invoke('remote_rename', { sessionId, fromPath, toPath })
}

/** 删除远端文件或目录（目录按递归删除语义，由后端执行）。 */
export async function removeRemote(
  sessionId: number,
  remotePath: string,
  isDir: boolean,
): Promise<void> {
  await invoke('remote_remove', { sessionId, remotePath, isDir })
}

/** 列出本地目录（不存在/不可读以错误返回，不当作空目录）。 */
export async function listLocalDirectory(path: string): Promise<LocalEntry[]> {
  return invoke<LocalEntry[]>('local_list_dir', { path })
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
