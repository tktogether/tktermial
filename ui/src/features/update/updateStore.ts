//! 更新状态 store（Task 3）：检查 →（可选）下载 → 安装的顺序状态机。
//!
//! 规则：
//! - `check(false)`：若 `readUpdateSettings().skippedVersion` 等于新版本，
//!   仍进入 `available`（供设置页展示）但不打开提示；
//! - `check(true)`：忽略跳过版本，始终打开提示；
//! - 自动检查失败静默（`promptOpen=false`），手动失败打开提示；
//! - 检查/下载/安装进行中并发调用 no-op；
//! - `downloadAndInstall()` 先 `download` 累积进度，再 `install`；下载/安装
//!   失败进入 `error` 并保留 `info` 供重试；下载与安装阶段不可关闭；
//! - `dismiss`/`skip` 对未安装的 `PendingUpdate` 调用 `close()`；安装成功
//!   后不调用 `close`（Windows 上安装已退出进程）；
//! - `lastResult` 记录最近一次检查结果（内存），`dismiss`/`skip` 后保留，
//!   设置页据此显示最近结果而不是“尚未检查”。
//!
//! 纪律：本模块不 import 任何 Tauri 插件，全部经 `updateClient.ts`。

import { create } from 'zustand'
import { useUpdateSettings, readUpdateSettings } from './updateSettings'
import {
  UpdateClientError,
  checkForUpdate,
  classifyUpdateError,
  type PendingUpdate,
  type UpdateErrorCode,
  type UpdateProgress,
} from './updateClient'

/** 更新流程阶段。 */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'up-to-date'
  | 'error'

/** 用户可见的错误快照。 */
export interface UpdateStoreError {
  code: UpdateErrorCode
  message: string
}

/**
 * 最近一次检查结果（内存，不持久化）。
 *
 * `dismiss()` 关闭提示后保留，供设置页继续显示“发现新版本/已是最新/
 * 检查失败”，避免“尚未检查”与“上次检查”并存。下载/安装失败不覆盖它
 * （那是下载结果，不是检查结果）。
 */
export type UpdateLastResult =
  | { status: 'available'; version: string }
  | { status: 'up-to-date' }
  | { status: 'error'; code: UpdateErrorCode }

export interface UpdateStoreState {
  phase: UpdatePhase
  info: PendingUpdate | null
  progress: UpdateProgress | null
  error: UpdateStoreError | null
  lastCheckedAt: string | null
  /** 最近一次检查结果；`dismiss`/`skip` 后保留。 */
  lastResult: UpdateLastResult | null
  /** 最近一次检查是否为用户手动触发。 */
  manual: boolean
  /** 是否显示更新提示层（下载/安装期间保持打开）。 */
  promptOpen: boolean
  /** 检查更新；检查中/下载中/安装中并发调用为 no-op。 */
  check(manual: boolean): Promise<void>
  /** 下载并安装当前可用更新；失败保留 `info` 供重试。 */
  downloadAndInstall(): Promise<void>
  /** 关闭提示并释放未安装的更新；下载/安装阶段 no-op。 */
  dismiss(): void
  /** 跳过当前版本、释放未安装的更新并关闭提示。 */
  skip(): void
}

function toStoreError(error: unknown): UpdateStoreError {
  if (error instanceof UpdateClientError) {
    return { code: error.code, message: error.message }
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string' && error.trim() !== ''
        ? error
        : 'update failed'
  return { code: classifyUpdateError(error), message }
}

/** 释放未安装的更新；失败不阻断状态切换，也不记录内容。 */
function closePending(info: PendingUpdate | null): void {
  if (info === null) return
  try {
    void info.close().catch(() => undefined)
  } catch {
    // 释放失败不影响本地状态复位。
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

const IDLE_STATE = {
  phase: 'idle' as const,
  info: null,
  progress: null,
  error: null,
  promptOpen: false,
}

export const useUpdateStore = create<UpdateStoreState>()((set, get) => ({
  phase: 'idle',
  info: null,
  progress: null,
  error: null,
  lastCheckedAt: null,
  lastResult: null,
  manual: false,
  promptOpen: false,

  async check(manual) {
    const state = get()
    if (
      state.phase === 'checking' ||
      state.phase === 'downloading' ||
      state.phase === 'installing'
    ) {
      return
    }

    set({
      phase: 'checking',
      manual,
      progress: null,
      error: null,
      promptOpen: false,
    })

    let next: PendingUpdate | null
    try {
      next = await checkForUpdate()
    } catch (error) {
      // 检查失败后不得保留旧版本：错误态重试只能针对本次下载/安装失败，
      // 避免用户安装一个已无法确认仍适用的旧更新。
      closePending(get().info)
      const storeError = toStoreError(error)
      set({
        phase: 'error',
        info: null,
        progress: null,
        error: storeError,
        lastCheckedAt: nowIso(),
        lastResult: { status: 'error', code: storeError.code },
        manual,
        promptOpen: manual,
      })
      return
    }

    const previous = get().info
    if (next === null) {
      closePending(previous)
      set({
        phase: 'up-to-date',
        info: null,
        progress: null,
        error: null,
        lastCheckedAt: nowIso(),
        lastResult: { status: 'up-to-date' },
        manual,
        promptOpen: false,
      })
      return
    }

    closePending(previous)
    const skipped = readUpdateSettings().skippedVersion === next.version
    set({
      phase: 'available',
      info: next,
      progress: null,
      error: null,
      lastCheckedAt: nowIso(),
      lastResult: { status: 'available', version: next.version },
      manual,
      // 手动检查忽略跳过；自动检查命中跳过版本只保留 available，不弹提示。
      promptOpen: manual || !skipped,
    })
  },

  async downloadAndInstall() {
    const state = get()
    const info = state.info
    if (info === null) return
    if (
      state.phase === 'checking' ||
      state.phase === 'downloading' ||
      state.phase === 'installing'
    ) {
      return
    }

    set({
      phase: 'downloading',
      progress: { received: 0, total: null },
      error: null,
      promptOpen: true,
    })

    try {
      await info.download((progress) => {
        // 用户已 dismiss/替换更新后不再写回进度。
        if (get().info !== info || get().phase !== 'downloading') return
        set({ progress })
      })

      if (get().info !== info || get().phase !== 'downloading') return
      set({ phase: 'installing' })

      await info.install()

      // 安装成功后不 close（Windows 上安装已退出进程，其他平台亦将重启）。
      if (get().info === info) {
        set({ ...IDLE_STATE })
      }
    } catch (error) {
      if (get().info !== info) return
      set({
        phase: 'error',
        error: toStoreError(error),
        promptOpen: true,
      })
    }
  },

  dismiss() {
    const state = get()
    // 下载/安装进行中不可关闭：close 会释放后端资源，使进行中的流程失败。
    if (state.phase === 'downloading' || state.phase === 'installing') return
    closePending(state.info)
    set({ ...IDLE_STATE })
  },

  skip() {
    const state = get()
    if (state.phase !== 'available' || state.info === null) return
    useUpdateSettings.getState().skipVersion(state.info.version)
    closePending(state.info)
    set({ ...IDLE_STATE })
  },
}))

/**
 * 更新提示层是否打开（非 React 组件/工具读取用）。
 *
 * 下层表单、对话框与全局 Esc/焦点监听必须在处理按键前检查本值：提示层
 * 打开期间下层不得 preventDefault/stopPropagation、不得关闭或丢草稿。
 */
export function isUpdatePromptOpen(): boolean {
  return useUpdateStore.getState().promptOpen
}
