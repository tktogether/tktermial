//! M3 B4（M3b-1）本地应用锁前端 store（zustand）。
//!
//! 职责：
//! - 镜像后端权威 `AppLockStatusDto`（严禁落盘到 localStorage）；
//! - 单调递增 `statusSeq` 防止 `refreshStatus()` 乱序晚到覆盖较新状态（评审 I-1）；
//! - 仅在 `!hydrated` 时将读取失败置为阻断式 `loadError: true`，已挂载锁屏/恢复界面期间
//!   后台偶发刷新失败绝不卸载用户正在输入的界面（评审 I-1）；
//! - 维护共享退避倒计时 `retryAfterSecs`（驱动锁屏与设置页统一禁用与 aria-live 播报）；
//! - 委托 `sensitiveClipboard.ts` 维护 60s 窗口自有 TOTP 剪贴板标记（评审 I-2）；
//! - 提供 15s 节流用户活动上报监听（不含纯 `mousemove`）。

import { create } from 'zustand'
import { clearClipboardText } from '../terminal/clipboard'
import {
  createUnlockedFallbackStatus,
  fetchAppLockStatus,
  isAppLockStatusDto,
  reportAppLockActivity,
  type AppLockStatusDto,
} from './api'
import {
  SENSITIVE_CLIPBOARD_TTL_MS,
  clearSensitiveClipboardOwned as clearSharedSensitiveClipboard,
  consumeSensitiveClipboardOwned,
  markSensitiveClipboardOwned as markSharedSensitiveClipboard,
} from './sensitiveClipboard'

export { SENSITIVE_CLIPBOARD_TTL_MS }
/** 用户活动上报节流间隔（15s）。 */
export const APP_LOCK_ACTIVITY_THROTTLE_MS = 15_000

function hasTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export interface AppLockStoreState {
  status: AppLockStatusDto | null
  hydrated: boolean
  loadError: boolean
  retryDeadlineMs: number | null
  retryAfterSecs: number

  applyStatus: (dto: AppLockStatusDto) => void
  applyThrottle: (retryAfterSecs: number, failedAttempts?: number) => void
  tickCountdown: () => void
  clearThrottle: () => void
  refreshStatus: () => Promise<AppLockStatusDto | null>
  markSensitiveClipboardOwned: (ttlMs?: number) => void
  clearOwnedSensitiveClipboardIfNeeded: () => Promise<boolean>
  resetForTest: () => void
}

let countdownTimer: ReturnType<typeof setInterval> | null = null
/** 单调递增状态代际：拦截晚到的旧 `refreshStatus()` 响应覆盖较新权威状态（I-1）。 */
let statusSeq = 0

function stopCountdownTimer(): void {
  if (countdownTimer !== null) {
    clearInterval(countdownTimer)
    countdownTimer = null
  }
}

function ensureCountdownTimer(tick: () => void): void {
  if (countdownTimer !== null) return
  countdownTimer = setInterval(() => {
    tick()
  }, 1000)
}

export const useAppLockStore = create<AppLockStoreState>((set, get) => ({
  status: null,
  hydrated: false,
  loadError: false,
  retryDeadlineMs: null,
  retryAfterSecs: 0,

  applyStatus: (dto) => {
    statusSeq += 1
    const secs = Math.max(0, Math.ceil(dto.retryAfterSecs || 0))
    const deadline = secs > 0 ? Date.now() + secs * 1000 : null
    set({
      status: dto,
      hydrated: true,
      loadError: false,
      retryDeadlineMs: deadline,
      retryAfterSecs: secs,
    })
    if (secs > 0) {
      ensureCountdownTimer(() => get().tickCountdown())
    } else {
      stopCountdownTimer()
    }
  },

  applyThrottle: (retryAfterSecs, failedAttempts) => {
    const secs = Math.max(0, Math.ceil(retryAfterSecs))
    const deadline = secs > 0 ? Date.now() + secs * 1000 : null
    set((state) => ({
      retryDeadlineMs: deadline,
      retryAfterSecs: secs,
      status:
        state.status !== null && failedAttempts !== undefined
          ? {
              ...state.status,
              failedAttempts,
              retryAfterSecs: secs,
            }
          : state.status,
    }))
    if (secs > 0) {
      ensureCountdownTimer(() => get().tickCountdown())
    } else {
      stopCountdownTimer()
    }
  },

  tickCountdown: () => {
    const deadline = get().retryDeadlineMs
    if (deadline === null) {
      stopCountdownTimer()
      if (get().retryAfterSecs !== 0) set({ retryAfterSecs: 0 })
      return
    }
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    if (remaining <= 0) {
      stopCountdownTimer()
      set((state) => ({
        retryDeadlineMs: null,
        retryAfterSecs: 0,
        status:
          state.status !== null
            ? { ...state.status, retryAfterSecs: 0 }
            : state.status,
      }))
    } else if (remaining !== get().retryAfterSecs) {
      set({ retryAfterSecs: remaining })
    }
  },

  clearThrottle: () => {
    stopCountdownTimer()
    set((state) => ({
      retryDeadlineMs: null,
      retryAfterSecs: 0,
      status:
        state.status !== null
          ? { ...state.status, failedAttempts: 0, retryAfterSecs: 0 }
          : state.status,
    }))
  },

  refreshStatus: async () => {
    const seq = ++statusSeq
    try {
      const raw = await fetchAppLockStatus()
      // 期间已有更新的 applyStatus（事件/写操作）或新的 refreshStatus：丢弃过期响应。
      if (seq !== statusSeq) return get().status
      if (isAppLockStatusDto(raw)) {
        get().applyStatus(raw)
        return raw
      }
      if (hasTauriRuntime()) {
        // 仅首次未水合时置阻断式 loadError；已水合时保留既有权威状态不卸载界面。
        if (!get().hydrated) {
          set({ hydrated: true, loadError: true })
        }
        return get().status
      }
      const fallback = createUnlockedFallbackStatus()
      get().applyStatus(fallback)
      return fallback
    } catch {
      if (seq !== statusSeq) return get().status
      if (hasTauriRuntime()) {
        if (!get().hydrated) {
          set({ hydrated: true, loadError: true })
        }
        return get().status
      }
      const fallback = createUnlockedFallbackStatus()
      get().applyStatus(fallback)
      return fallback
    }
  },

  markSensitiveClipboardOwned: (ttlMs = SENSITIVE_CLIPBOARD_TTL_MS) => {
    markSharedSensitiveClipboard(ttlMs)
  },

  clearOwnedSensitiveClipboardIfNeeded: async () => {
    if (!consumeSensitiveClipboardOwned()) return false
    return clearClipboardText()
  },

  resetForTest: () => {
    statusSeq += 1
    stopCountdownTimer()
    clearSharedSensitiveClipboard()
    set({
      status: null,
      hydrated: false,
      loadError: false,
      retryDeadlineMs: null,
      retryAfterSecs: 0,
    })
  },
}))

/**
 * 在捕获阶段监听真实用户交互（`pointerdown` / `keydown` / `wheel` / `touchstart`，
 * 不含纯 `mousemove`），仅在 `enabled && !locked` 时以 15s 节流上报 `app_lock_activity`。
 */
export function installAppLockActivityReporter(): () => void {
  if (typeof window === 'undefined') return () => {}
  let lastSentAt = 0
  const onActivity = (): void => {
    const status = useAppLockStore.getState().status
    if (!status || !status.enabled || status.locked) return
    const now = Date.now()
    if (now - lastSentAt < APP_LOCK_ACTIVITY_THROTTLE_MS) return
    lastSentAt = now
    void reportAppLockActivity().catch(() => {})
  }
  const events: readonly string[] = ['pointerdown', 'keydown', 'wheel', 'touchstart']
  for (const name of events) {
    window.addEventListener(name, onActivity, { capture: true, passive: true })
  }
  return () => {
    for (const name of events) {
      window.removeEventListener(name, onActivity, { capture: true })
    }
  }
}
