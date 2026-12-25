//! 传输队列前端 store（M2a Task 5）：队列视图、事件应用、
//! 命令联动与重启恢复语义。
//!
//! 持久化（localStorage `tk-transfers`）纪律：
//! - 只落盘未完成/可重试条目的无秘密元数据（方向/本地/远端路径/size/
//!   sessionId/hostId/id/state/bytesDone/partPath/fingerprint）；凭证、口令
//!   等秘密从不进入传输条目；
//! - 进度按设计规范只在暂停/失败点落盘（不随 100ms 进度事件逐条写）；
//! - done 不落盘；failed 落盘（`.part` 保留，重启后可恢复/重试）；
//! - 重启 `restoreFromStorage()` 把所有未完成条目置 `restore-pending`。
//!   恢复按钮仅在条目所属 hostId（书签 uuid）存在活跃会话时可用；restore
//!   以旧任务元数据 + 该主机的新 sessionId 重新 `transfer_add`；实际 offset
//!   由后端按旧 `.part` 长度裁定。行有 fingerprint 时才复用旧
//!   `.part`/offset 并随请求回传复核；旧记录缺指纹时丢弃旧进度、全新入队。
//! - 恢复目标已存在时经注入的 `onConflict`（ConflictDialog 队列契约）选择
//!   overwrite/skip/rename：skip 保持 restore-pending；overwrite 续用旧
//!   `.part`/offset；rename 换目标后全新入队（旧 `.part` 不属于新目标）。
//! - 会话关闭（`onSessionClosed`）：解除 host 登记，并把该会话 running/
//!   queued 行本地置 paused（speed=0、落盘）；终态与 restore-pending 不动。
//!
//! 跨会话重绑（Task 13）：failed 行的 `retry` 与 paused 行的 `resume` 先看
//! 原 sessionId：仍活跃则沿用后端 `transfer_retry`/`transfer_resume`；旧
//! 会话已关闭但该 hostId 有活跃新会话时，以新 sessionId + 原路径重新
//! `transfer_add`（仅行有 fingerprint 时携带原 `part_path`/offset 与
//! `source_fingerprint`；缺指纹则丢弃旧进度全新入队），目标冲突同样经
//! `onConflict` 三策略；成功后旧行替换为后端新 id 行。
//! 无活跃 host 会话返回 `session-closed`（UI 禁用并提示）；retry/resume/
//! restore 共用单行 in-flight 闸门，禁止双入队。旧失败后端任务不会自行
//! 出队，重绑成功后其 id 记入 `retiredIds`，`reconcile` 跳过以免重建孤儿行。
//!
//! 同会话 retry/resume（旧 session 活跃路径）：命令返回后立即以
//! `transfer_list` 收敛，不先乐观置 queued；后端异步/同步拒绝（源指纹
//! 变化等）直接让行落 failed 并显示原因，无需重开抽屉。跨会话重绑路径
//! 保持 Task 13 语义不变。
//!
//! 终态同步：后端在 `transfer_add` 返回前就可能完成（快速任务），事件可能
//! 先于 store 行到达。`reconcile()` 用 `transfer_list` 按 id 合并状态/错误/
//! partPath；未知 id 的 progress/done 事件先入 pending 缓冲，行登记或
//! reconcile 时消费，避免行永久停在 queued。
//!
//! 行身份：后端任务 id 是进程内自增的，重启后新任务可能复用旧 id。恢复行
//! 因此使用独立的负数本地 id（-1、-2…），进度/完成事件不会串到恢复行；
//! 旧 id 不参与恢复（重新 `transfer_add` 由后端分配新 id），恢复成功时替换
//! 为后端返回的新 id。持久化按行 id 原样落盘（负数行下一次重启重新编号）。

import { create } from 'zustand'
import { joinLocalPath, joinRemotePath } from './dragDrop'
import { useTransferHistoryStore } from './transferHistory'
import {
  addTransfers,
  cancelTransfer,
  listTransfers,
  normalizeConflictDecision,
  pauseTransfer,
  resumeTransfer,
  retryTransfer,
  type ConflictHandler,
  type TransferAddResult,
  type TransferDirection,
  type TransferDonePayload,
  type TransferFingerprint,
  type TransferItemDto,
  type TransferJob,
  type TransferProgressPayload,
  type TransferState,
} from './transferApi'

/** localStorage 持久化键（brief 固定）。 */
export const TRANSFER_STORAGE_KEY = 'tk-transfers'

/** 视图状态：后端状态 + 仅前端存在的 restore-pending。 */
export type TransferStateView = TransferState | 'restore-pending'

/** 恢复结果：成功返回后端新 id；`restarted` 表示行缺源指纹、已丢弃旧
 * part/offset 从头入队（仍有新任务）；用户选择跳过为 `skipped`；不可恢复
 * （无活跃会话/状态变化/冲突未处理/响应无效）为 `null`。 */
export type RestoreResult = number | 'skipped' | 'restarted' | null

/** 队列动作（retry/resume）明确结果：`queued` 成功重新入队；`failed`
 * 动作已执行但后端立即拒绝（源指纹变化等），行落失败并显示原因；
 * `restarted` 跨会话续传凭据缺失，已丢弃旧 part/offset 从头入队；`skipped`
 * 用户跳过冲突（行保持原状态）；`conflict-unhandled` 冲突但无处理器；
 * `session-closed` 无活跃 host 会话；`unavailable` 恢复流未完成（无会话/
 * 冲突未处理/响应无效）；`invalid` 行状态不允许；`in-flight` 单行闸门拦截
 * 的重复点击。 */
export type TransferActionOutcome =
  | 'queued'
  | 'failed'
  | 'restarted'
  | 'skipped'
  | 'conflict-unhandled'
  | 'session-closed'
  | 'unavailable'
  | 'invalid'
  | 'in-flight'

/** 取消结果：`canceled` 已执行（后端任务已取消/本地待恢复行已移除）；
 * `in-flight` 同行 retry/resume/restore 正在执行（未发后端取消）；`invalid`
 * 行不存在或已完成。 */
export type CancelOutcome = 'canceled' | 'in-flight' | 'invalid'

/** 跨会话重绑结果（restore/retry/resume 共用 helper）。 */
type RebindOutcome =
  | 'queued'
  | 'restarted'
  | 'skipped'
  | 'conflict-unhandled'
  | 'session-closed'

/** 队列行视图（Task 10 消费）。hostId 为书签 uuid（恢复门控依据）。 */
export interface TransferItemView {
  id: number
  sessionId: number
  hostId: string | null
  direction: TransferDirection
  localPath: string
  remotePath: string
  state: TransferStateView
  bytesDone: number
  size: number
  speedBps: number
  /** 后端为该任务分配的 `.part` 路径（经 transfer_list 捕获；恢复时回传）。 */
  partPath?: string
  /** 源续传凭据（经 transfer_list 捕获；跨会话重绑/重启恢复时回传复核）。 */
  fingerprint?: TransferFingerprint
  /** 入队登记时间（ms，仅展示；F2 Task 1）。 */
  createdAt?: number
  /** 终态完成时间（ms；done/failed 写入，失败行随 `tk-transfers` 持久化）。 */
  finishedAt?: number
  error?: string
}

/** 入队请求：UI 已知的会话/主机/路径/尺寸（后端 `transfer_add` 校验源）。 */
export interface EnqueueRequest {
  hostId: string | null
  sessionId: number
  direction: TransferDirection
  localPath: string
  remotePath: string
  size: number
}

/** 持久化条目（不含秘密；state=restore-pending 表示上一次重启遗留）。 */
interface PersistedTransferItem {
  id: number
  sessionId: number
  hostId: string | null
  direction: TransferDirection
  localPath: string
  remotePath: string
  state: TransferStateView
  bytesDone: number
  size: number
  partPath?: string
  fingerprint?: TransferFingerprint
  /** 失败行完成时间（ms）；旧记录缺省合法。 */
  finishedAt?: number
}

export interface TransferStoreState {
  items: TransferItemView[]
  /** hostId（书签 uuid）→ 当前活跃会话 id 列表（进程内，不持久化）。
   * 同主机可多会话（分屏/多页签），任一存活即可恢复。 */
  activeHostSessions: Record<string, number[]>
  /** 已成功跨会话重绑、从视图移除的旧后端任务 id（进程内，不持久化）。
   * 后端 failed/paused 记录仍留在 `transfer_list`，reconcile/迟到事件按此
   * 跳过，避免旧行被重建为孤儿。条目数随重绑次数增长，量级受用户传输行
   * 数约束，进程重启即清空。 */
  retiredIds: number[]
  /** retry/resume/restore 正在执行的行 id（UI 据此禁用取消；动作落定后恢复）。 */
  busyIds: number[]
  /** 行登记前到达的未知 id 进度（只保留最新一条）。 */
  pendingProgress: Record<number, TransferProgressPayload>
  /** 行登记前到达的未知 id 完成事件。 */
  pendingDone: Record<number, TransferDonePayload>
  /** localStorage 持久化开关（F1 Task 2 评审 I1 单写者）：默认 true（主
   * 窗口）；弹出窗口挂载时置 false，reconcile/动作只改内存，避免用独立
   * store 覆写主窗口的 `tk-transfers`（restore-pending/hostId 记录不得被
   * 清空或降级为 hostId=null）。 */
  persistenceEnabled: boolean
  /** 切换本窗口的持久化开关（弹窗挂载时关闭；测试可显式复位）。 */
  setPersistenceEnabled(enabled: boolean): void
  /** 登记后端入队结果：有 id 的项进入队列视图（冲突/跳过项忽略），消费
   * 缓冲事件，并立即 `transfer_list` 对账（捕获 partPath/终态）。 */
  trackEnqueued(requests: EnqueueRequest[], results: TransferAddResult[]): Promise<number[]>
  /** 以 `transfer_list` 按 id 合并后端状态/partPath/错误（抽屉打开时亦可调）。
   * 返回本次后端快照（对账失败/响应无效为 null），供 retry/resume 命令
   * 返回后立即收敛；调用方可忽略返回值。 */
  reconcile(): Promise<TransferItemDto[] | null>
  /** `transfer://progress/{id}`：更新字节/尺寸/速度；排队项转 running。 */
  applyProgress(id: number, payload: TransferProgressPayload): void
  /** `transfer://done/{id}`：成功置 done、失败置 failed。 */
  applyDone(id: number, payload: TransferDonePayload): void
  pause(id: number): Promise<boolean>
  /** 恢复暂停行：原 session 活跃→`transfer_resume`；旧会话关闭但主机有
   * 活跃新会话→跨会话重绑（新 session + 原 part/offset，冲突三策略）。
   * 不可执行/重复点击按 `TransferActionOutcome` 明确返回。 */
  resume(id: number, onConflict?: ConflictHandler): Promise<TransferActionOutcome>
  /** 取消：同行 retry/resume/restore 在途时返回 `in-flight` 且不发后端取消；
   * 只有空闲行才执行取消/移除。 */
  cancel(id: number): Promise<CancelOutcome>
  /** 重试失败行：原 session 活跃→`transfer_retry`；旧会话关闭但主机有
   * 活跃新会话→跨会话重绑（新 session + 原 part/offset，冲突三策略）。
   * 不可执行/重复点击按 `TransferActionOutcome` 明确返回。 */
  retry(id: number, onConflict?: ConflictHandler): Promise<TransferActionOutcome>
  /** 恢复 restore-pending 行：以新会话重新入队，返回后端新 id（不可恢复时 null）。
   * `onConflict` 提供时，目标已存在经该处理器选择 overwrite/skip/rename：
   * skip 保持 restore-pending 并返回 `skipped`；overwrite 续用旧 `.part`；
   * rename 换目标后全新入队（旧 `.part` 不属于新目标，后端会拒绝）。
   * 行缺源指纹时丢弃旧 part/offset 从头入队，成功返回 `restarted`。 */
  restore(id: number, onConflict?: ConflictHandler): Promise<RestoreResult>
  /** 启动时载入持久化未完成条目并置 restore-pending；返回恢复条数。 */
  restoreFromStorage(): number
  /** 主机会话打开：登记 hostId → sessionId（恢复按钮门控）。 */
  registerHostSession(hostId: string, sessionId: number): void
  /** 会话关闭：解除 host 登记，并把该会话 running/queued 行本地置 paused
   * （speed=0、落盘）；done/failed/restore-pending 不动；幂等。 */
  onSessionClosed(sessionId: number): void
  /** 会话关闭：从所有 hostId 的活跃列表移除该 sessionId（不暂停任务）。 */
  unregisterSession(sessionId: number): void
  /** 恢复按钮可用性：restore-pending 且对应 hostId 有活跃会话。 */
  canRestore(id: number): boolean
  /** 重试按钮可用性：failed 且（旧 session 活跃或对应 host 有活跃会话）。 */
  canRetry(id: number): boolean
  /** 恢复按钮可用性：paused 且（旧 session 活跃或对应 host 有活跃会话）。 */
  canResume(id: number): boolean
  /** 该 hostId 是否有活跃会话（跨会话重绑门控）。 */
  hasActiveHostSession(hostId: string | null): boolean
  /** 该行是否有 retry/resume/restore 在途（UI 取消按钮门控）。 */
  isActionInFlight(id: number): boolean
  /** 任务所属会话是否仍活跃（断线后 paused 行的恢复按钮门控；旧 id 在
   * 重连后仍视为不活跃——后端任务仍绑定已关闭的会话）。 */
  isSessionActive(sessionId: number): boolean
}

function findItem(items: TransferItemView[], id: number): TransferItemView | undefined {
  return items.find((item) => item.id === id)
}

/**
 * 目标路径的父目录（同时接受 `/` 与 `\`；POSIX 根/Windows 盘符根保持）。
 * Rename 候选名是裸文件名，需要拼回原目标父目录。
 */
function parentDirectory(path: string): string {
  if (path === '/' || path === '\\' || /^[A-Za-z]:[\\/]$/.test(path)) return path
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  if (index < 0) return ''
  if (index === 0) return path[0]
  const parent = path.slice(0, index)
  // `C:\a.txt` 的父目录是盘符根 `C:\`，而不是 `C:`。
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}${path[index]}`
  return parent
}

function patchItem(
  items: TransferItemView[],
  id: number,
  patch: (item: TransferItemView) => TransferItemView,
): TransferItemView[] {
  return items.map((item) => (item.id === id ? patch(item) : item))
}

/**
 * Rename 恢复：目标换成后端候选名（裸文件名拼回原目标父目录），旧 `.part`
 * 不再属于新目标，进度归零并从持久化元数据中移除 partPath。
 */
function renamedRestoreItem(
  item: TransferItemView,
  candidate: string | undefined,
): TransferItemView {
  const localPath =
    item.direction === 'download' && candidate !== undefined
      ? joinLocalPath(parentDirectory(item.localPath), candidate)
      : item.localPath
  const remotePath =
    item.direction === 'upload' && candidate !== undefined
      ? joinRemotePath(parentDirectory(item.remotePath), candidate)
      : item.remotePath
  return {
    ...item,
    localPath,
    remotePath,
    bytesDone: 0,
    partPath: undefined,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRestorableState(value: unknown): value is TransferStateView {
  return (
    value === 'queued' ||
    value === 'running' ||
    value === 'paused' ||
    value === 'failed' ||
    value === 'restore-pending'
  )
}

/** 持久化/DTO 指纹形态校验；`mtime_secs` 缺省或 null 归一为缺省。 */
function parseFingerprint(value: unknown): TransferFingerprint | null {
  if (!isRecord(value)) return null
  const { size, mtime_secs } = value
  if (!isNonNegativeInteger(size)) return null
  if (
    mtime_secs !== undefined &&
    mtime_secs !== null &&
    !isNonNegativeInteger(mtime_secs)
  ) {
    return null
  }
  return mtime_secs === undefined || mtime_secs === null
    ? { size }
    : { size, mtime_secs }
}

/** 持久化值的形态校验（存档可能来自旧版本/被篡改；非法条目丢弃）。 */
function parsePersistedItem(value: unknown): PersistedTransferItem | null {
  if (!isRecord(value)) return null
  const {
    id,
    sessionId,
    hostId,
    direction,
    localPath,
    remotePath,
    state,
    bytesDone,
    size,
    partPath,
    fingerprint,
    finishedAt,
  } = value
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id === 0) return null
  if (!isPositiveInteger(sessionId)) return null
  if (hostId !== null && typeof hostId !== 'string') return null
  if (direction !== 'upload' && direction !== 'download') return null
  if (typeof localPath !== 'string' || localPath === '') return null
  if (typeof remotePath !== 'string' || remotePath === '') return null
  if (!isRestorableState(state)) return null
  if (!isNonNegativeInteger(bytesDone) || !isNonNegativeInteger(size)) return null
  if (partPath !== undefined && (typeof partPath !== 'string' || partPath === '')) return null
  if (finishedAt !== undefined && !isNonNegativeInteger(finishedAt)) return null
  let parsedFingerprint: TransferFingerprint | undefined
  if (fingerprint !== undefined) {
    const parsed = parseFingerprint(fingerprint)
    if (parsed === null) return null
    parsedFingerprint = parsed
  }
  return {
    id,
    sessionId,
    hostId,
    direction,
    localPath,
    remotePath,
    state,
    bytesDone,
    size,
    ...(partPath === undefined ? {} : { partPath }),
    ...(parsedFingerprint === undefined ? {} : { fingerprint: parsedFingerprint }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
  }
}

function toPersistedItem(item: TransferItemView): PersistedTransferItem | null {
  if (item.state === 'done') return null
  return {
    id: item.id,
    sessionId: item.sessionId,
    hostId: item.hostId,
    direction: item.direction,
    localPath: item.localPath,
    remotePath: item.remotePath,
    state: item.state,
    bytesDone: item.bytesDone,
    size: item.size,
    ...(item.partPath === undefined ? {} : { partPath: item.partPath }),
    ...(item.fingerprint === undefined ? {} : { fingerprint: item.fingerprint }),
    ...(item.finishedAt === undefined ? {} : { finishedAt: item.finishedAt }),
  }
}

/** 写入 localStorage（隐私模式等失败静默：内存状态仍然生效）。 */
function persist(items: TransferItemView[]): void {
  // 单写者（F1 Task 2 评审 I1）：弹出窗口关闭持久化后，reconcile/动作只改
  // 内存，绝不用独立视图覆写主窗口拥有的 tk-transfers。
  if (!useTransferStore.getState().persistenceEnabled) return
  try {
    const records = items.flatMap((item) => {
      const record = toPersistedItem(item)
      return record === null ? [] : [record]
    })
    window.localStorage.setItem(TRANSFER_STORAGE_KEY, JSON.stringify(records))
  } catch {
    // 持久化不可用不阻断会话内状态。
  }
}

/** 主机当前活跃会话（取最后一个登记值作为恢复目标）。 */
function sessionForHost(
  activeHostSessions: Record<string, number[]>,
  hostId: string | null,
): number | null {
  if (hostId === null || hostId === '') return null
  const sessions = activeHostSessions[hostId]
  if (sessions === undefined || sessions.length === 0) return null
  return sessions[sessions.length - 1]
}

/** 后端队列行 → 视图行（reconcile 发现 store 未登记的 id 时创建）。 */
function viewFromDto(dto: TransferItemDto): TransferItemView {
  const fingerprint =
    dto.fingerprint === undefined ? undefined : parseFingerprint(dto.fingerprint)
  return {
    id: dto.id,
    sessionId: dto.session_id,
    hostId: null,
    direction: dto.direction,
    localPath: dto.local_path,
    remotePath: dto.remote_path,
    state: dto.state,
    bytesDone: dto.bytes_done,
    size: dto.size,
    speedBps: 0,
    // 入队/对账发现时间（仅展示；历史记录用 finishedAt）。
    createdAt: Date.now(),
    ...(dto.part_path === '' ? {} : { partPath: dto.part_path }),
    ...(fingerprint === null || fingerprint === undefined ? {} : { fingerprint }),
    ...(dto.error === undefined ? {} : { error: dto.error }),
  }
}

/** 以后端快照合并既有视图行；store 已收到的终态（done/failed）不被旧快照
 * 降级；本地 paused 不被后端 queued/running 快照复活（后端会话关闭只暂停
 * Running，排队任务可能仍是 Queued；落位 paused 也需保持到用户显式恢复）。
 * 同为 failed 时采用后端快照的错误原因（重试/恢复后源指纹变化等新的失败
 * 必须覆盖旧错误）。 */
function mergeDto(item: TransferItemView, dto: TransferItemDto): TransferItemView {
  const terminal = item.state === 'done' || item.state === 'failed'
  const keepPaused =
    item.state === 'paused' && (dto.state === 'queued' || dto.state === 'running')
  const state = terminal ? item.state : keepPaused ? 'paused' : dto.state
  // DTO 指纹缺省时保留行内既有凭据（避免入队后首次探测前 reconcile 清空）。
  const fingerprint =
    dto.fingerprint === undefined ? undefined : parseFingerprint(dto.fingerprint)
  // 同为 failed 时默认采用后端快照原因（重试/恢复后的新失败）；但若行内
  // 原因来自已应用的 done 事件，则保持事件原因——快照可能请求于事件之前，
  // 不得用旧错误覆盖新事件错误（评审 M5）。更新的事件到达后会再覆盖。
  const latestDone = doneEventRecords.get(item.id)
  const latestEventError =
    latestDone !== undefined && !latestDone.payload.ok
      ? latestDone.payload.error
      : undefined
  const eventErrorApplied =
    item.error !== undefined &&
    latestEventError !== undefined &&
    item.error === latestEventError
  const error =
    state === 'failed'
      ? dto.state === 'failed'
        ? eventErrorApplied
          ? item.error
          : (dto.error ?? item.error)
        : item.error
      : dto.error
  return {
    ...item,
    sessionId: dto.session_id,
    direction: dto.direction,
    localPath: dto.local_path,
    remotePath: dto.remote_path,
    size: dto.size,
    bytesDone: dto.bytes_done,
    state,
    speedBps: state === 'running' ? item.speedBps : 0,
    error,
    ...(dto.part_path === '' ? {} : { partPath: dto.part_path }),
    ...(fingerprint === null || fingerprint === undefined ? {} : { fingerprint }),
  }
}

function omitKey<T>(record: Record<number, T>, key: number): Record<number, T> {
  const next = { ...record }
  delete next[key]
  return next
}

/**
 * 同一会话 retry/resume 命令返回后的即时收敛：后端命令成功返回不代表任务
 * 已真正重新入队（源指纹复核在尝试启动时执行，可能在命令返回前/后立即
 * 失败）。先 reconcile 后端快照；后端已失败（或等待期间 done 事件更新了
 * 错误）时行落 failed 并保留原因，不得再乐观改回 queued。仅当后端没有
 * 给出该行的失败态时，才按动作成功落 queued（清旧错误）；快照已显示
 * paused（会话在动作后关闭）时保持 paused。
 *
 * 返回 `'failed'` 表示动作已被后端拒绝；`'queued'` 表示任务已重新入队
 * （含已运行/完成）。跨会话重绑不经过此路径（沿用 T13 语义）。
 */
async function settleActionFromBackend(
  get: () => TransferStoreState,
  set: (partial: Partial<TransferStoreState>) => void,
  id: number,
  before: TransferItemView,
  beforeDoneRevision: number,
): Promise<'queued' | 'failed'> {
  const rows = await get().reconcile()
  const snapshot = rows?.find((row) => row.id === id)
  const current = findItem(get().items, id)
  if (current === undefined) return 'queued'
  // 动作期间到达 done 事件（包括与旧错误同文案的失败）：事件终态与原因是
  // 权威，覆盖 reconcile 合并出的 queued/running 或旧错误。
  if (doneEventRevision(id) > beforeDoneRevision) {
    const event = doneEventRecords.get(id)
    if (event !== undefined) {
      const next = archiveDoneItems(
        patchItem(get().items, id, (item) =>
          applyDonePayload(item, event.payload, Date.now()),
        ),
      )
      set({
        items: next,
        pendingProgress: omitKey(get().pendingProgress, id),
        pendingDone: omitKey(get().pendingDone, id),
      })
      persist(next)
      return event.payload.ok ? 'queued' : 'failed'
    }
  }
  if (current.state === 'done') return 'queued'
  // 后端快照失败：以快照状态/原因落定（快照是权威；即使行已是 failed，
  // 也可能需要更新为本次拒绝的失败原因）。
  if (snapshot?.state === 'failed') {
    const failed = patchItem(get().items, id, (item) =>
      item.state === 'done'
        ? item
        : {
            ...item,
            state: 'failed',
            speedBps: 0,
            error: snapshot.error ?? item.error,
          },
    )
    set({ items: failed })
    persist(failed)
    return 'failed'
  }
  // 等待 reconcile 期间到达的 done 事件已更新失败原因：保持失败。
  if (current.state === 'failed' && current.error !== before.error) return 'failed'
  if (snapshot?.state === 'paused') {
    // 动作执行后会话立即关闭：保持后端 paused，避免行被复活为 queued。
    const paused = patchItem(get().items, id, (item) =>
      item.state === 'done'
        ? item
        : { ...item, state: 'paused', speedBps: 0 },
    )
    set({ items: paused })
    persist(paused)
    return 'queued'
  }
  // 动作成功：清除旧失败/暂停错误；后端已运行则保持 running。
  const landing: TransferState =
    current.state === 'running' || snapshot?.state === 'running'
      ? 'running'
      : 'queued'
  const next = patchItem(get().items, id, (item) =>
    item.state === 'done'
      ? item
      : { ...item, state: landing, speedBps: 0, error: undefined, finishedAt: undefined },
  )
  set({ items: next })
  persist(next)
  return 'queued'
}

/** 每个后端正 id 的最近一次 done 事件（修订号单调递增，进程内）。
 *
 * retry/resume 在命令发出前捕获修订号，settle 时若修订变化则采用 done 事件
 * 的终态与原因：即便失败文案与旧错误完全相同，也不得被 reconcile 的
 * queued 快照或旧错误覆盖。 */
interface DoneEventRecord {
  revision: number
  payload: TransferDonePayload
}

const doneEventRecords = new Map<number, DoneEventRecord>()
let doneEventSequence = 0

function recordDoneEvent(id: number, payload: TransferDonePayload): void {
  doneEventSequence += 1
  doneEventRecords.set(id, { revision: doneEventSequence, payload })
}

function doneEventRevision(id: number): number {
  return doneEventRecords.get(id)?.revision ?? 0
}

/** 应用 done 事件到视图行（成功置 done 满进度，失败置 failed 并保留原因；
 * 终态写入 finishedAt，失败行随 tk-transfers 持久化）。 */
function applyDonePayload(
  item: TransferItemView,
  payload: TransferDonePayload,
  finishedAt: number,
): TransferItemView {
  return {
    ...item,
    state: payload.ok ? 'done' : 'failed',
    bytesDone: payload.ok ? item.size : item.bytesDone,
    speedBps: 0,
    error: payload.ok ? undefined : payload.error,
    finishedAt,
  }
}

/**
 * done 行统一归档（F2 Task 1）：缺失 finishedAt 的行补当前时间，并按后端
 * 任务 id upsert 历史。重复调用幂等；failed/paused 等行不进入历史。
 */
function archiveDoneItems(items: TransferItemView[]): TransferItemView[] {
  const now = Date.now()
  const next = items.map((item) =>
    item.state === 'done' && item.finishedAt === undefined
      ? { ...item, finishedAt: now }
      : item,
  )
  const history = useTransferHistoryStore.getState()
  const allowPersist = useTransferStore.getState().persistenceEnabled
  for (const item of next) {
    if (item.state !== 'done' || item.finishedAt === undefined) continue
    history.recordDone(item, item.finishedAt, { allowPersist })
  }
  return next
}

/** 消费未知 id 缓冲事件（progress 先于 done；done 终态覆盖）。 */
function consumePendingEvents(
  items: TransferItemView[],
  pendingProgress: Record<number, TransferProgressPayload>,
  pendingDone: Record<number, TransferDonePayload>,
): {
  items: TransferItemView[]
  pendingProgress: Record<number, TransferProgressPayload>
  pendingDone: Record<number, TransferDonePayload>
} {
  let nextItems = items
  let progress = pendingProgress
  let done = pendingDone
  for (const item of items) {
    const progressEvent = progress[item.id]
    if (progressEvent !== undefined) {
      nextItems = patchItem(nextItems, item.id, (current) => ({
        ...current,
        bytesDone: progressEvent.bytes_done,
        size: progressEvent.size,
        speedBps: progressEvent.speed_bps,
        state: current.state === 'queued' ? 'running' : current.state,
      }))
      progress = omitKey(progress, item.id)
    }
    const doneEvent = done[item.id]
    if (doneEvent !== undefined) {
      nextItems = patchItem(nextItems, item.id, (current) =>
        applyDonePayload(current, doneEvent, Date.now()),
      )
      done = omitKey(done, item.id)
    }
  }
  return { items: nextItems, pendingProgress: progress, pendingDone: done }
}

/**
 * restore / retry / resume 换 id 落位：处理并发 reconcile 已在 newId 建行的竞态。
 *
 * - newId 行已存在（reconcile 从 transfer_list 先建）：保留该行的后端快照
 *   状态/进度/partPath，补旧行的 hostId，并移除旧行（只留一行）；非终态行
 *   按 `landingState` 落位（落位前会话关闭时不得显示 queued）。
 * - newId 行不存在：把旧行原地改为 newId，状态按 `landingState`。
 * - 旧行在 await 期间被移除：按旧元数据补一行，避免后端任务无对应视图。
 */
function placeRestoredRow(
  items: TransferItemView[],
  localId: number,
  newId: number,
  restored: TransferItemView,
  sessionId: number,
  landingState: 'queued' | 'paused' = 'queued',
): TransferItemView[] {
  const existing = items.find((item) => item.id === newId)
  if (existing !== undefined) {
    const terminal = existing.state === 'done' || existing.state === 'failed'
    return items
      .filter((item) => item.id !== localId)
      .map((item) =>
        item.id === newId
          ? {
              ...item,
              // reconcile 行可能没有 hostId（入队登记尚未发生），从恢复行补齐。
              hostId: item.hostId ?? restored.hostId,
              sessionId,
              ...(terminal
                ? {}
                : {
                    state: landingState,
                    speedBps: 0,
                    error: undefined,
                    finishedAt: undefined,
                  }),
              ...(item.partPath === undefined && restored.partPath !== undefined
                ? { partPath: restored.partPath }
                : {}),
            }
          : item,
      )
  }
  const local = items.find((item) => item.id === localId)
  if (local !== undefined) {
    // 恢复元数据（rename 后的目标/进度/partPath 清空）整体落位；行身份与
    // 状态覆写为正 id + landingState。
    const { partPath, ...restoredRest } = restored
    return patchItem(items, localId, (current) => {
      const next: TransferItemView = {
        ...current,
        ...restoredRest,
        id: newId,
        sessionId,
        state: landingState,
        speedBps: 0,
        error: undefined,
        finishedAt: undefined,
      }
      if (partPath === undefined) delete next.partPath
      else next.partPath = partPath
      return next
    })
  }
  return [
    ...items,
    {
      ...restored,
      id: newId,
      sessionId,
      state: landingState,
      speedBps: 0,
      error: undefined,
      finishedAt: undefined,
    },
  ]
}

/**
 * 跨会话重绑（restore/retry/resume 共用）：以该行 hostId 的当前活跃会话
 * + 原 local/remote 路径 + 原 `part_path`/offset 重新 `transfer_add`。
 *
 * - 目标冲突经 `onConflict` 三策略：skip 保持原行状态；overwrite 带策略
 *   重入队并续用旧 part/offset；rename 按候选名换目标、丢弃旧 part/offset。
 * - 成功后旧行替换为后端新 id 行（旧 id 记入 `retiredIds`，reconcile 不再
 *   重建）；失败/无处理器时保持原行状态。
 * - 无活跃 host 会话返回 `session-closed`（不发 IPC）。
 */
async function rebindAcrossSession(
  get: () => TransferStoreState,
  set: (partial: Partial<TransferStoreState>) => void,
  item: TransferItemView,
  onConflict?: ConflictHandler,
): Promise<RebindOutcome> {
  const sessionId = sessionForHost(get().activeHostSessions, item.hostId)
  if (sessionId === null) return 'session-closed'
  // 续传凭据：仅当行有源指纹时才复用旧 `.part`/offset 并携带指纹复核；
  // 缺指纹时旧 part/offset 不可信，按全新传输入队（避免续错源内容）。
  const hasFingerprint = item.fingerprint !== undefined
  const discardedProgress =
    !hasFingerprint && (item.partPath !== undefined || item.bytesDone > 0)
  const job: TransferJob = {
    session_id: sessionId,
    direction: item.direction,
    local_path: item.localPath,
    remote_path: item.remotePath,
  }
  if (hasFingerprint) {
    job.offset = item.bytesDone
    if (item.partPath !== undefined) job.part_path = item.partPath
    job.source_fingerprint = item.fingerprint
  }
  // 新行元数据：无指纹时进度归零并清 part；rename 再按候选名换目标。
  const baseRebound: TransferItemView = hasFingerprint
    ? item
    : { ...item, bytesDone: 0, partPath: undefined }
  // 会话在 add 返回后可能已关闭：落位前复检，失效则落 paused 而非 queued。
  const sessionStillActive = (): boolean => get().isSessionActive(sessionId)

  const first = (await addTransfers([job]))[0]
  let newId: number | undefined
  let rebound = baseRebound
  if (first?.conflict === true) {
    // 目标已存在：由上层 ConflictDialog/onConflict 队列决定策略。
    if (onConflict === undefined) return 'conflict-unhandled'
    const { strategy } = normalizeConflictDecision(
      await onConflict(job, first.rename_candidate),
    )
    if (strategy === 'skip') {
      // 用户选择跳过：不重入队，行保持原状态（可提示后取消重拖）。
      return 'skipped'
    }
    // 冲突确认期间会话可能关闭：不再以已关闭会话发起第二次入队。
    if (!sessionStillActive()) return 'session-closed'
    const confirmedJob: TransferJob = { ...job, conflict: strategy }
    if (strategy === 'rename') {
      // 重命名后目标改变：旧 `.part` 属于旧目标，按新目标全新入队。
      delete confirmedJob.part_path
      delete confirmedJob.offset
    }
    const confirmed = (await addTransfers([confirmedJob]))[0]
    newId = confirmed?.id
    if (!isPositiveInteger(newId)) {
      // 策略确认后仍冲突/响应无效：保持原状态。
      return 'conflict-unhandled'
    }
    if (strategy === 'rename') {
      // 以后端最终结果为准（目标可能在探测后消失，此时路径保持原目标）。
      rebound = renamedRestoreItem(baseRebound, confirmed?.rename_candidate)
    }
  } else {
    newId = first?.id
    if (!isPositiveInteger(newId)) return 'conflict-unhandled'
  }

  const oldId = item.id
  // 后端旧 failed/paused 任务仍留在 transfer_list：记入 retiredIds，避免
  // reconcile 把已替换的旧行重建为孤儿（进程重启即清空）。
  if (isPositiveInteger(oldId) && !get().retiredIds.includes(oldId)) {
    set({ retiredIds: [...get().retiredIds, oldId] })
  }
  // 先对账再落位：捕获新 id 的后端快照/partPath；landingState 在落位时
  // 强制生效，避免 reconcile 把“落位前会话关闭”的 paused 行显示回 queued。
  await get().reconcile()
  const landingState = sessionStillActive() ? 'queued' : 'paused'
  // 并发 reconcile 可能已为 newId 建行：合并元数据并移除旧行，保证内存/
  // 持久化只有一行、不共用同一 partPath 双任务。
  const next = placeRestoredRow(
    get().items,
    oldId,
    newId,
    rebound,
    sessionId,
    landingState,
  )
  // 新 id 的 done/progress 事件可能已先于本次登记到达：先消费缓冲。
  const consumed = consumePendingEvents(
    next,
    get().pendingProgress,
    get().pendingDone,
  )
  // 乱序到达的 done 事件同样归档历史。
  const items = archiveDoneItems(consumed.items)
  set({
    items,
    pendingProgress: consumed.pendingProgress,
    pendingDone: consumed.pendingDone,
  })
  persist(items)
  return discardedProgress ? 'restarted' : 'queued'
}

/** restore/retry/resume 共用的单行动作 in-flight 闸门（以行 id 为键）：
 * 并发第二次动作直接返回，禁止同一行双入队。 */
const actionInFlight = new Set<number>()

/** 进入动作：登记模块级闸门并同步响应式 busyIds（UI 取消按钮据此禁用）。 */
function beginAction(
  get: () => TransferStoreState,
  set: (partial: Partial<TransferStoreState>) => void,
  id: number,
): void {
  actionInFlight.add(id)
  if (!get().busyIds.includes(id)) {
    set({ busyIds: [...get().busyIds, id] })
  }
}

/** 动作落定：释放闸门并移除 busyIds（重复调用安全）。 */
function endAction(
  get: () => TransferStoreState,
  set: (partial: Partial<TransferStoreState>) => void,
  id: number,
): void {
  actionInFlight.delete(id)
  if (get().busyIds.includes(id)) {
    set({ busyIds: get().busyIds.filter((current) => current !== id) })
  }
}

export const useTransferStore = create<TransferStoreState>()((set, get) => ({
  items: [],
  activeHostSessions: {},
  retiredIds: [],
  busyIds: [],
  pendingProgress: {},
  pendingDone: {},
  persistenceEnabled: true,

  setPersistenceEnabled(enabled) {
    set({ persistenceEnabled: enabled })
  },

  async trackEnqueued(requests, results) {
    let next = [...get().items]
    const known = new Set(next.map((item) => item.id))
    const ids: number[] = []
    requests.forEach((request, index) => {
      const result = results[index]
      const id = result?.id
      if (!isPositiveInteger(id)) return
      // Rename 策略下候选名是**裸文件名**（后端 `{name} ({n})`）：上传改
      // 远端目标、下载改本地目标；按原目标父目录拼回完整路径，不假设
      // candidate 含目录（Windows/POSIX 分隔符由 join 逻辑保持）。
      const renamed = result?.rename_candidate
      const targetLocal =
        request.direction === 'download' && renamed !== undefined
          ? joinLocalPath(parentDirectory(request.localPath), renamed)
          : request.localPath
      const targetRemote =
        request.direction === 'upload' && renamed !== undefined
          ? joinRemotePath(parentDirectory(request.remotePath), renamed)
          : request.remotePath
      if (known.has(id)) {
        // reconcile 可能先于登记创建了该行：补 hostId/会话/尺寸，保留终态。
        next = patchItem(next, id, (current) => ({
          ...current,
          sessionId: request.sessionId,
          hostId: request.hostId,
          direction: request.direction,
          localPath: targetLocal,
          remotePath: targetRemote,
          size: request.size,
        }))
      } else {
        next.push({
          id,
          sessionId: request.sessionId,
          hostId: request.hostId,
          direction: request.direction,
          localPath: targetLocal,
          remotePath: targetRemote,
          state: 'queued',
          bytesDone: 0,
          size: request.size,
          speedBps: 0,
          // 入队登记时间（仅展示；历史记录用 finishedAt）。
          createdAt: Date.now(),
        })
        known.add(id)
      }
      ids.push(id)
    })
    // 先消费行登记前到达的事件（快速任务 done 先于 add 返回）。
    const consumed = consumePendingEvents(
      next,
      get().pendingProgress,
      get().pendingDone,
    )
    // done 缓冲事件同样归档历史（事件可能早于行登记）。
    const items = archiveDoneItems(consumed.items)
    set({
      items,
      pendingProgress: consumed.pendingProgress,
      pendingDone: consumed.pendingDone,
    })
    persist(items)
    // 后端在 add 返回前可能已完成：立即对账捕获终态/partPath。
    await get().reconcile()
    return ids
  },

  async reconcile() {
    let rows: TransferItemDto[]
    try {
      rows = await listTransfers()
    } catch {
      // 对账失败不阻断入队/抽屉：内存状态仍可用，下次重试。
      return null
    }
    if (!Array.isArray(rows)) return null
    let next = get().items
    const known = new Set(next.map((item) => item.id))
    const retired = new Set(get().retiredIds)
    for (const dto of rows) {
      if (!isPositiveInteger(dto.id)) continue
      // 已成功换绑的旧后端任务仍在 list 中：不重建孤儿行。
      if (retired.has(dto.id)) continue
      if (known.has(dto.id)) {
        next = patchItem(next, dto.id, (item) => mergeDto(item, dto))
      } else {
        next = [...next, viewFromDto(dto)]
        known.add(dto.id)
      }
    }
    const consumed = consumePendingEvents(
      next,
      get().pendingProgress,
      get().pendingDone,
    )
    // reconcile 新/已知 done 行（含缓冲 done 事件）归档历史并补 finishedAt；
    // 重复调用按 id 幂等。
    const items = archiveDoneItems(consumed.items)
    set({
      items,
      pendingProgress: consumed.pendingProgress,
      pendingDone: consumed.pendingDone,
    })
    persist(items)
    return rows
  },

  applyProgress(id, payload) {
    // 已换绑的旧后端任务：迟到事件不建行、不缓存。
    if (get().retiredIds.includes(id)) return
    const item = findItem(get().items, id)
    if (item === undefined) {
      // 行尚未登记：缓存最新进度，登记/对账时消费（仅后端正 id）。
      if (isPositiveInteger(id)) {
        set((state) => ({
          pendingProgress: { ...state.pendingProgress, [id]: payload },
        }))
      }
      return
    }
    const next = patchItem(get().items, id, (current) => ({
      ...current,
      bytesDone: payload.bytes_done,
      size: payload.size,
      speedBps: payload.speed_bps,
      // 迟到进度不得把已暂停/待恢复条目复活为 running。
      state: current.state === 'queued' ? 'running' : current.state,
    }))
    set({ items: next })
    // 不在此落盘：设计规范要求进度只在暂停/失败点持久化（10Hz 电平不写盘）。
  },

  applyDone(id, payload) {
    // 已换绑的旧后端任务：迟到终态不建行、不缓存。
    if (get().retiredIds.includes(id)) return
    // 记录修订号：retry/resume 的 settle 依据它识别动作期间到达的终态。
    if (isPositiveInteger(id)) recordDoneEvent(id, payload)
    const item = findItem(get().items, id)
    if (item === undefined) {
      // 行尚未登记：缓存终态，登记/对账时消费，避免行永久停在 queued。
      if (isPositiveInteger(id)) {
        set((state) => ({ pendingDone: { ...state.pendingDone, [id]: payload } }))
      }
      return
    }
    const finishedAt = Date.now()
    const next = patchItem(get().items, id, (current) =>
      applyDonePayload(current, payload, finishedAt),
    )
    set({
      items: next,
      pendingProgress: omitKey(get().pendingProgress, id),
      pendingDone: omitKey(get().pendingDone, id),
    })
    persist(next)
    // 成功终态归档历史（失败由 tk-transfers 的 items 承载，不写历史）。
    if (payload.ok) {
      const done = findItem(next, id)
      if (done !== undefined) {
        useTransferHistoryStore
          .getState()
          .recordDone(done, finishedAt, { allowPersist: get().persistenceEnabled })
      }
    }
  },

  async pause(id) {
    const item = findItem(get().items, id)
    if (item === undefined || (item.state !== 'queued' && item.state !== 'running')) {
      return false
    }
    await pauseTransfer(id)
    const next = patchItem(get().items, id, (current) => ({
      ...current,
      state: 'paused',
      speedBps: 0,
    }))
    set({ items: next })
    persist(next)
    return true
  },

  async resume(id, onConflict) {
    // 单行闸门（restore/retry/resume 共用）：并发第二次直接返回。
    if (actionInFlight.has(id)) return 'in-flight'
    const item = findItem(get().items, id)
    if (item === undefined) return 'invalid'
    if (item.state === 'restore-pending') {
      // 恢复流：旧任务元数据 + 该主机的活跃新会话重新入队（restore 自持
      // 同一闸门，此处不预先占用）。
      const restored = await get().restore(id, onConflict)
      if (typeof restored === 'number') return 'queued'
      if (restored === 'skipped') return 'skipped'
      if (restored === 'restarted') return 'restarted'
      // 无活跃会话/冲突未处理/响应无效：区别于“行状态不允许”的 invalid。
      return 'unavailable'
    }
    if (item.state !== 'paused') return 'invalid'
    beginAction(get, set, id)
    try {
      if (get().isSessionActive(item.sessionId)) {
        const beforeDoneRevision = doneEventRevision(id)
        try {
          await resumeTransfer(id)
        } catch (reason) {
          // 后端同步拒绝（如源指纹变化）已把任务置 Failed：先对账再上抛，
          // 行即时显示失败原因，无需重新展开抽屉。
          await get().reconcile()
          throw reason
        }
        return await settleActionFromBackend(get, set, id, item, beforeDoneRevision)
      }
      // 旧会话已关闭：对应主机有活跃新会话时以新 sessionId 重绑。
      return await rebindAcrossSession(get, set, item, onConflict)
    } finally {
      endAction(get, set, id)
    }
  },

  async cancel(id) {
    // 同行 retry/resume/restore 在途：拒绝取消，避免旧 `.part` 正被新任务
    // 复用/替换时后端 cancel 把它删除（清理与新任务竞态）。
    if (actionInFlight.has(id)) return 'in-flight'
    // 取消自身也占用闸门：并发 retry/resume 不得在取消清理期间入队。
    actionInFlight.add(id)
    try {
      const item = findItem(get().items, id)
      if (item === undefined || item.state === 'done') return 'invalid'
      if (item.state === 'restore-pending') {
        // 旧进程的队列条目已不存在，不能 transfer_cancel；仅移除本地行。
        const next = get().items.filter((current) => current.id !== id)
        set({ items: next })
        persist(next)
        return 'canceled'
      }
      await cancelTransfer(id)
      // 取消后行被移除：即便此 id 曾被重绑退休，也不再需要额外标记。
      const next = get().items.filter((current) => current.id !== id)
      set({ items: next })
      persist(next)
      return 'canceled'
    } finally {
      actionInFlight.delete(id)
    }
  },

  async retry(id, onConflict) {
    // 单行闸门（restore/retry/resume 共用）：并发第二次直接返回。
    if (actionInFlight.has(id)) return 'in-flight'
    beginAction(get, set, id)
    try {
      const item = findItem(get().items, id)
      if (item === undefined || item.state !== 'failed') return 'invalid'
      if (get().isSessionActive(item.sessionId)) {
        const beforeDoneRevision = doneEventRevision(id)
        try {
          await retryTransfer(id)
        } catch (reason) {
          // 后端同步拒绝：先对账捕捉失败态/原因，再上抛给错误条。
          await get().reconcile()
          throw reason
        }
        return await settleActionFromBackend(get, set, id, item, beforeDoneRevision)
      }
      // 旧会话已关闭：对应主机有活跃新会话时以新 sessionId 重绑。
      return await rebindAcrossSession(get, set, item, onConflict)
    } finally {
      endAction(get, set, id)
    }
  },

  async restore(id, onConflict) {
    // in-flight guard：retry/resume/restore 共用，并发第二次直接返回。
    if (actionInFlight.has(id)) return null
    beginAction(get, set, id)
    try {
      const item = findItem(get().items, id)
      if (item === undefined || item.state !== 'restore-pending') return null
      const sessionId = sessionForHost(get().activeHostSessions, item.hostId)
      if (sessionId === null) return null
      // 续传凭据规则与跨会话重绑一致：仅当行有源指纹时才复用旧 `.part`/
      // offset 并携带指纹复核；旧持久化记录缺指纹时丢弃 part/offset，按
      // 全新任务入队（避免绕过源变化复核）。
      const hasFingerprint = item.fingerprint !== undefined
      const discardedProgress =
        !hasFingerprint && (item.partPath !== undefined || item.bytesDone > 0)
      const baseRestored: TransferItemView = hasFingerprint
        ? item
        : { ...item, bytesDone: 0, partPath: undefined }
      const job: TransferJob = {
        session_id: sessionId,
        direction: item.direction,
        local_path: item.localPath,
        remote_path: item.remotePath,
      }
      if (hasFingerprint) {
        job.offset = item.bytesDone
        if (item.partPath !== undefined) job.part_path = item.partPath
        job.source_fingerprint = item.fingerprint
      }

      const first = (await addTransfers([job]))[0]
      let newId: number | undefined
      let restored = baseRestored
      if (first?.conflict === true) {
        // 目标已存在：由上层 ConflictDialog/onConflict 队列决定策略。
        // 无处理器时保持 restore-pending，等待用户下一次显式操作。
        if (onConflict === undefined) return null
        const { strategy } = normalizeConflictDecision(
          await onConflict(job, first.rename_candidate),
        )
        if (strategy === 'skip') {
          // 用户选择跳过：不重入队，行保持 restore-pending（可提示）。
          return 'skipped'
        }
        const confirmedJob: TransferJob = { ...job, conflict: strategy }
        if (strategy === 'rename') {
          // 重命名后目标路径改变：旧 `.part` 属于旧目标（后端契约校验会
          // 拒绝），故按新目标全新入队，进度从零开始。
          delete confirmedJob.part_path
          delete confirmedJob.offset
        }
        const confirmed = (await addTransfers([confirmedJob]))[0]
        newId = confirmed?.id
        if (!isPositiveInteger(newId)) {
          // 策略确认后仍冲突/响应无效：保持 restore-pending。
          return null
        }
        if (strategy === 'rename') {
          // 以后端最终结果为准：目标若在两次探测之间消失，后端会按原目标
          // 入队且不再返回候选名，此时行路径保持原目标。
          restored = renamedRestoreItem(baseRestored, confirmed?.rename_candidate)
        }
      } else {
        newId = first?.id
        if (!isPositiveInteger(newId)) {
          // 目标冲突且无策略（或响应无效）：保持 restore-pending。
          return null
        }
      }
      // 并发 reconcile 可能已为 newId 建行：合并元数据并移除旧负 id 行，
      // 保证内存/持久化只有一行、不共用同一 partPath 双任务。
      const next = placeRestoredRow(get().items, id, newId, restored, sessionId)
      // 新 id 的 done/progress 事件可能已先于本次登记到达：先消费缓冲。
      const consumed = consumePendingEvents(
        next,
        get().pendingProgress,
        get().pendingDone,
      )
      // 乱序到达的 done 事件同样归档历史。
      const items = archiveDoneItems(consumed.items)
      set({
        items,
        pendingProgress: consumed.pendingProgress,
        pendingDone: consumed.pendingDone,
      })
      persist(items)
      await get().reconcile()
      // 缺指纹丢弃了旧进度：以明确结果提示用户已从头开始。
      return discardedProgress ? 'restarted' : newId
    } finally {
      endAction(get, set, id)
    }
  },

  restoreFromStorage() {
    // 启动语义：只在空队列时载入，避免覆盖本进程已在跑的任务。
    if (get().items.length > 0) return 0
    let raw: string | null
    try {
      raw = window.localStorage.getItem(TRANSFER_STORAGE_KEY)
    } catch {
      return 0
    }
    if (raw === null || raw.trim() === '') return 0
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return 0
    }
    if (!Array.isArray(parsed)) return 0

    const restored: TransferItemView[] = []
    for (const value of parsed) {
      const record = parsePersistedItem(value)
      if (record === null) continue
      restored.push({
        // 恢复行独立负 id：旧后端 id 不参与恢复（见文件头“行身份”注释）。
        id: -(restored.length + 1),
        sessionId: record.sessionId,
        hostId: record.hostId,
        direction: record.direction,
        localPath: record.localPath,
        remotePath: record.remotePath,
        state: 'restore-pending',
        bytesDone: record.bytesDone,
        size: record.size,
        speedBps: 0,
        ...(record.partPath === undefined ? {} : { partPath: record.partPath }),
        ...(record.fingerprint === undefined ? {} : { fingerprint: record.fingerprint }),
        // 失败行完成时间随旧记录恢复（旧记录缺省合法，Task 2 显示 —）。
        ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }),
      })
    }
    set({ items: restored })
    return restored.length
  },

  registerHostSession(hostId, sessionId) {
    if (hostId === '') return
    set((state) => {
      const sessions = state.activeHostSessions[hostId] ?? []
      if (sessions.includes(sessionId)) return {}
      return {
        activeHostSessions: {
          ...state.activeHostSessions,
          [hostId]: [...sessions, sessionId],
        },
      }
    })
  },

  unregisterSession(sessionId) {
    set((state) => {
      let changed = false
      const next: Record<string, number[]> = {}
      for (const [hostId, sessions] of Object.entries(state.activeHostSessions)) {
        const remaining = sessions.filter((current) => current !== sessionId)
        if (remaining.length !== sessions.length) changed = true
        if (remaining.length > 0) next[hostId] = remaining
      }
      return changed ? { activeHostSessions: next } : {}
    })
  },

  onSessionClosed(sessionId) {
    // 先解除主机登记（恢复按钮门控），再把该会话未完成任务本地置 paused
    //（后端已在会话结束时暂停；无需 transfer_pause IPC）。终态与待恢复行不动。
    get().unregisterSession(sessionId)
    const items = get().items
    let changed = false
    const next = items.map((item) => {
      if (
        item.sessionId !== sessionId ||
        (item.state !== 'running' && item.state !== 'queued')
      ) {
        return item
      }
      changed = true
      return { ...item, state: 'paused' as const, speedBps: 0 }
    })
    if (!changed) return
    set({ items: next })
    persist(next)
  },

  canRestore(id) {
    const item = findItem(get().items, id)
    return (
      item !== undefined &&
      item.state === 'restore-pending' &&
      sessionForHost(get().activeHostSessions, item.hostId) !== null
    )
  },

  hasActiveHostSession(hostId) {
    return sessionForHost(get().activeHostSessions, hostId) !== null
  },

  isActionInFlight(id) {
    return get().busyIds.includes(id)
  },

  canRetry(id) {
    const item = findItem(get().items, id)
    if (item === undefined || item.state !== 'failed') return false
    // 旧 session 活跃→transfer_retry；否则该主机有活跃新会话→跨会话重绑。
    return get().isSessionActive(item.sessionId) || get().hasActiveHostSession(item.hostId)
  },

  canResume(id) {
    const item = findItem(get().items, id)
    if (item === undefined || item.state !== 'paused') return false
    return get().isSessionActive(item.sessionId) || get().hasActiveHostSession(item.hostId)
  },

  isSessionActive(sessionId) {
    return Object.values(get().activeHostSessions).some((sessions) =>
      sessions.includes(sessionId),
    )
  },
}))
