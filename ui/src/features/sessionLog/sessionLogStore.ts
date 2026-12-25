//! M3 B6（M3b-3）会话日志前端 zustand store（纯内存瞬态，零持久化）。
//!
//! 关键约束：
//! - `M-D` 交接：`stopSession()` 以 `session_log_stop` **返回值 DTO** 覆盖本地状态，
//!   绝不假设事件必晚于返回；
//! - **忙态与状态写入解耦（Bug #2）**：`opSeqBySession` 独立管理 `busyBySession`，
//!   `start_session` / `stop_session` 返回前到达的 `session-log://status` 事件只递增
//!   `statusSeqBySession`，绝不会阻断 `finally` 中 `busyBySession[sessionId] = false`；
//! - 单调递增 `lockEpoch` / `listSeq` 与 per-session `sessionGen` / `statusSeq` 守卫：
//!   晚到响应绝不回滚已终态（如 `stopped_cap_reached`）、绝不回填已关闭会话或锁屏后瞬态；
//! - 全部 `app_locked` 错误静默吞掉，无 toast / 无错误条；
//! - 解锁转换时通过 `reconcileSessions()` 对账后端状态。

import { create } from 'zustand'
import { isAppLockedError } from '../appLock/api'
import { useAppLockStore } from '../appLock/appLockStore'
import {
  parseSessionLogErrorCode,
  revealLocalPath,
  sessionLogDelete,
  sessionLogList,
  sessionLogPickPath,
  sessionLogStart,
  sessionLogStatus,
  sessionLogStop,
  type SessionLogErrorCode,
  type SessionLogFileDto,
  type SessionLogFormat,
  type SessionLogStatusDto,
} from './api'

export interface SessionLogStoreState {
  readonly statusBySession: Record<number, SessionLogStatusDto>
  readonly errorBySession: Record<number, SessionLogErrorCode | null>
  readonly busyBySession: Record<number, boolean>
  readonly logDirPath: string | null
  readonly files: readonly SessionLogFileDto[]
  readonly listLoading: boolean
  readonly listError: SessionLogErrorCode | null
  readonly revealError: SessionLogErrorCode | null
  readonly lockEpoch: number
  readonly listSeq: number
  readonly sessionGenBySession: Record<number, number>
  readonly statusSeqBySession: Record<number, number>
  readonly opSeqBySession: Record<number, number>

  applyStatusEvent: (dto: SessionLogStatusDto) => void
  startSession: (params: {
    sessionId: number
    label?: string | null
    format: SessionLogFormat
    customPath?: string | null
  }) => Promise<SessionLogStatusDto | null>
  pickAndStartSession: (params: {
    sessionId: number
    label?: string | null
    format: SessionLogFormat
  }) => Promise<SessionLogStatusDto | null>
  stopSession: (sessionId: number) => Promise<SessionLogStatusDto | null>
  fetchStatus: (sessionId: number) => Promise<SessionLogStatusDto | null>
  reconcileSessions: (sessionIds: readonly number[]) => Promise<void>
  loadFiles: () => Promise<string | null>
  deleteFile: (fileName: string) => Promise<boolean>
  revealLogDir: () => Promise<boolean>
  clearSession: (sessionId: number) => void
  clearSessionError: (sessionId: number) => void
  clearTransientOnLock: () => void
}

function removeKey<T>(record: Record<number, T>, key: number): Record<number, T> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

function isStatusTokenCurrent(
  state: SessionLogStoreState,
  sessionId: number,
  epoch: number,
  gen: number,
  seq: number,
): boolean {
  return (
    state.lockEpoch === epoch &&
    (state.sessionGenBySession[sessionId] ?? 0) === gen &&
    (state.statusSeqBySession[sessionId] ?? 0) === seq
  )
}

function isOpTokenCurrent(
  state: SessionLogStoreState,
  sessionId: number,
  epoch: number,
  gen: number,
  opSeq: number,
): boolean {
  return (
    state.lockEpoch === epoch &&
    (state.sessionGenBySession[sessionId] ?? 0) === gen &&
    (state.opSeqBySession[sessionId] ?? 0) === opSeq
  )
}

export const useSessionLogStore = create<SessionLogStoreState>((set, get) => ({
  statusBySession: {},
  errorBySession: {},
  busyBySession: {},
  logDirPath: null,
  files: [],
  listLoading: false,
  listError: null,
  revealError: null,
  lockEpoch: 0,
  listSeq: 0,
  sessionGenBySession: {},
  statusSeqBySession: {},
  opSeqBySession: {},

  applyStatusEvent: (dto) => {
    set((state) => ({
      statusSeqBySession: {
        ...state.statusSeqBySession,
        [dto.sessionId]: (state.statusSeqBySession[dto.sessionId] ?? 0) + 1,
      },
      statusBySession: {
        ...state.statusBySession,
        [dto.sessionId]: dto,
      },
      errorBySession:
        dto.error !== undefined
          ? { ...state.errorBySession, [dto.sessionId]: dto.error }
          : dto.state === 'active' || dto.state === 'idle' || dto.state === 'stopped'
            ? { ...state.errorBySession, [dto.sessionId]: null }
            : state.errorBySession,
    }))
  },

  startSession: async (params) => {
    const { sessionId } = params
    const epoch = get().lockEpoch
    const gen = get().sessionGenBySession[sessionId] ?? 0
    const opSeq = (get().opSeqBySession[sessionId] ?? 0) + 1
    const statusSeq = (get().statusSeqBySession[sessionId] ?? 0) + 1
    set((state) => ({
      opSeqBySession: { ...state.opSeqBySession, [sessionId]: opSeq },
      statusSeqBySession: { ...state.statusSeqBySession, [sessionId]: statusSeq },
      busyBySession: { ...state.busyBySession, [sessionId]: true },
      errorBySession: { ...state.errorBySession, [sessionId]: null },
    }))
    try {
      const dto = await sessionLogStart(params)
      if (!isOpTokenCurrent(get(), sessionId, epoch, gen, opSeq)) return null
      // 若同次 start 期间未收到后续状态事件，则以返回 DTO 落地状态；
      // 若已收到更新的终态事件（如溢满/满额），仅保留该事件状态而绝不回滚。
      if (isStatusTokenCurrent(get(), sessionId, epoch, gen, statusSeq)) {
        set((state) => ({
          statusBySession: { ...state.statusBySession, [sessionId]: dto },
          errorBySession: { ...state.errorBySession, [sessionId]: dto.error ?? null },
        }))
      }
      return dto
    } catch (error) {
      if (!isOpTokenCurrent(get(), sessionId, epoch, gen, opSeq)) return null
      if (isAppLockedError(error)) return null
      if (isStatusTokenCurrent(get(), sessionId, epoch, gen, statusSeq)) {
        const code = parseSessionLogErrorCode(error)
        set((state) => ({
          errorBySession: { ...state.errorBySession, [sessionId]: code },
        }))
      }
      return null
    } finally {
      // Bug #2：无论 session-log://status 事件是否先于返回到达，必须复位 busy。
      if (isOpTokenCurrent(get(), sessionId, epoch, gen, opSeq)) {
        set((state) => ({
          busyBySession: { ...state.busyBySession, [sessionId]: false },
        }))
      }
    }
  },

  pickAndStartSession: async (params) => {
    const { sessionId, label, format } = params
    const epoch = get().lockEpoch
    const gen = get().sessionGenBySession[sessionId] ?? 0
    const suggestedExt = format === 'raw' ? 'raw.log' : 'log'
    const base = (label ?? 'session').trim() || 'session'
    try {
      const picked = await sessionLogPickPath(`${base}.${suggestedExt}`)
      // F-2：pick_path 期间若发生锁屏或会话关闭/替换，立即中止不再调用 startSession。
      if (
        useAppLockStore.getState().status?.locked === true ||
        get().lockEpoch !== epoch ||
        (get().sessionGenBySession[sessionId] ?? 0) !== gen
      ) {
        return null
      }
      if (picked === null || picked.trim().length === 0) return null
      return await get().startSession({
        sessionId,
        label,
        format,
        customPath: picked,
      })
    } catch (error) {
      if (
        useAppLockStore.getState().status?.locked === true ||
        get().lockEpoch !== epoch ||
        (get().sessionGenBySession[sessionId] ?? 0) !== gen
      ) {
        return null
      }
      if (isAppLockedError(error)) return null
      const code = parseSessionLogErrorCode(error)
      set((state) => ({
        errorBySession: { ...state.errorBySession, [sessionId]: code },
      }))
      return null
    }
  },

  stopSession: async (sessionId) => {
    const epoch = get().lockEpoch
    const gen = get().sessionGenBySession[sessionId] ?? 0
    const opSeq = (get().opSeqBySession[sessionId] ?? 0) + 1
    const statusSeq = (get().statusSeqBySession[sessionId] ?? 0) + 1
    set((state) => ({
      opSeqBySession: { ...state.opSeqBySession, [sessionId]: opSeq },
      statusSeqBySession: { ...state.statusSeqBySession, [sessionId]: statusSeq },
      busyBySession: { ...state.busyBySession, [sessionId]: true },
    }))
    try {
      // M-D 交接：以 session_log_stop 返回值 DTO 作为权威排空终态覆盖本地状态，
      // 不因排空过程中先到达的中间事件而丢弃最终 DTO 或卡死 busy。
      const dto = await sessionLogStop(sessionId)
      if (!isOpTokenCurrent(get(), sessionId, epoch, gen, opSeq)) return null
      set((state) => ({
        statusSeqBySession: {
          ...state.statusSeqBySession,
          [sessionId]: (state.statusSeqBySession[sessionId] ?? 0) + 1,
        },
        statusBySession: { ...state.statusBySession, [sessionId]: dto },
        errorBySession: { ...state.errorBySession, [sessionId]: dto.error ?? null },
      }))
      return dto
    } catch (error) {
      if (!isOpTokenCurrent(get(), sessionId, epoch, gen, opSeq)) return null
      if (isAppLockedError(error)) return null
      if (isStatusTokenCurrent(get(), sessionId, epoch, gen, statusSeq)) {
        const code = parseSessionLogErrorCode(error)
        set((state) => ({
          errorBySession: { ...state.errorBySession, [sessionId]: code },
        }))
      }
      return null
    } finally {
      if (isOpTokenCurrent(get(), sessionId, epoch, gen, opSeq)) {
        set((state) => ({
          busyBySession: { ...state.busyBySession, [sessionId]: false },
        }))
      }
    }
  },

  fetchStatus: async (sessionId) => {
    const epoch = get().lockEpoch
    const gen = get().sessionGenBySession[sessionId] ?? 0
    const seq = (get().statusSeqBySession[sessionId] ?? 0) + 1
    set((state) => ({
      statusSeqBySession: { ...state.statusSeqBySession, [sessionId]: seq },
    }))
    try {
      const dto = await sessionLogStatus(sessionId)
      if (!isStatusTokenCurrent(get(), sessionId, epoch, gen, seq)) return null
      if (!dto) return null
      set((state) => ({
        statusBySession: { ...state.statusBySession, [sessionId]: dto },
        errorBySession: { ...state.errorBySession, [sessionId]: dto.error ?? null },
      }))
      return dto
    } catch (error) {
      // 仅作静默对账，非致命；app_locked 与临时查询失败均不打扰用户。
      if (isAppLockedError(error)) return null
      return null
    }
  },

  reconcileSessions: async (sessionIds) => {
    const unique = Array.from(new Set(sessionIds))
    await Promise.all(unique.map((id) => get().fetchStatus(id)))
  },

  loadFiles: async () => {
    const epoch = get().lockEpoch
    const seq = get().listSeq + 1
    set({ listLoading: true, listError: null, listSeq: seq })
    try {
      const dto = await sessionLogList()
      if (get().lockEpoch !== epoch || get().listSeq !== seq) return null
      if (!dto || !Array.isArray(dto.files)) {
        set({ listLoading: false })
        return null
      }
      set({
        logDirPath: dto.dirPath,
        files: dto.files,
        listLoading: false,
        listError: null,
      })
      return dto.dirPath
    } catch (error) {
      if (get().lockEpoch !== epoch || get().listSeq !== seq) return null
      if (isAppLockedError(error)) {
        set({ listLoading: false })
        return null
      }
      set({ listLoading: false, listError: parseSessionLogErrorCode(error) })
      return null
    }
  },

  deleteFile: async (fileName) => {
    const epoch = get().lockEpoch
    const seq = get().listSeq + 1
    set({ listError: null, listSeq: seq })
    try {
      await sessionLogDelete(fileName)
      if (get().lockEpoch !== epoch || get().listSeq !== seq) return false
      await get().loadFiles()
      return true
    } catch (error) {
      if (get().lockEpoch !== epoch || get().listSeq !== seq) return false
      if (isAppLockedError(error)) return false
      set({ listError: parseSessionLogErrorCode(error) })
      return false
    }
  },

  revealLogDir: async () => {
    const epoch = get().lockEpoch
    set({ revealError: null })
    // I-2：打开资源管理器定位前先调用 session_log_list 确保默认目录存在。
    const dirPath = await get().loadFiles()
    if (!dirPath || get().lockEpoch !== epoch) return false
    try {
      await revealLocalPath(dirPath)
      return true
    } catch (error) {
      if (get().lockEpoch !== epoch || isAppLockedError(error)) return false
      set({ revealError: 'io' })
      return false
    }
  },

  clearSession: (sessionId) => {
    set((state) => ({
      sessionGenBySession: {
        ...state.sessionGenBySession,
        [sessionId]: (state.sessionGenBySession[sessionId] ?? 0) + 1,
      },
      statusSeqBySession: {
        ...state.statusSeqBySession,
        [sessionId]: (state.statusSeqBySession[sessionId] ?? 0) + 1,
      },
      opSeqBySession: {
        ...state.opSeqBySession,
        [sessionId]: (state.opSeqBySession[sessionId] ?? 0) + 1,
      },
      statusBySession: removeKey(state.statusBySession, sessionId),
      errorBySession: removeKey(state.errorBySession, sessionId),
      busyBySession: removeKey(state.busyBySession, sessionId),
    }))
  },

  clearSessionError: (sessionId) => {
    set((state) => ({
      errorBySession: removeKey(state.errorBySession, sessionId),
    }))
  },

  clearTransientOnLock: () => {
    set((state) => ({
      lockEpoch: state.lockEpoch + 1,
      listSeq: state.listSeq + 1,
      errorBySession: {},
      busyBySession: {},
      files: [],
      listLoading: false,
      listError: null,
      revealError: null,
    }))
  },
}))
