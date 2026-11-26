//! 更新设置 store（Task 3）。
//!
//! 键 `tk-update-settings`，值 `{autoCheck: boolean, skippedVersion: string |
//! null}`。`autoCheck` 默认开启；`skippedVersion` 仅接受三段数字版本（可带
//! prerelease/build 后缀）。坏 JSON/非对象载荷整包回退，非法字段逐项回退；
//! 写盘失败静默但内存生效。
//!
//! 纪律：
//! - 本模块不 import 任何 Tauri 插件；更新检查/下载/安装全部经
//!   `updateClient.ts`；
//! - 跳过版本只影响自动检查是否弹提示（`updateStore` 读取本模块），不影响
//!   设置页展示可用更新。

import { create } from 'zustand'

/** 更新设置持久化键（brief 固定）。 */
export const UPDATE_SETTINGS_STORAGE_KEY = 'tk-update-settings'

/** 更新设置默认值：自动检查开启、无跳过版本。 */
export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  autoCheck: true,
  skippedVersion: null,
}

/** 更新设置。 */
export interface UpdateSettings {
  /** 启动后自动检查更新。 */
  autoCheck: boolean
  /** 用户跳过的版本；`null` 表示未跳过。 */
  skippedVersion: string | null
}

/** 语义化版本（三段数字 + 可选 prerelease/build 后缀）。 */
const SKIPPED_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 是否为可持久化的跳过版本。 */
export function isValidSkippedVersion(value: unknown): value is string {
  return typeof value === 'string' && SKIPPED_VERSION_PATTERN.test(value)
}

/** 解析持久化载荷：非法字段逐项回退默认。 */
export function parseUpdateSettings(value: unknown): UpdateSettings {
  if (!isRecord(value)) return { ...DEFAULT_UPDATE_SETTINGS }
  return {
    autoCheck:
      typeof value.autoCheck === 'boolean'
        ? value.autoCheck
        : DEFAULT_UPDATE_SETTINGS.autoCheck,
    skippedVersion: isValidSkippedVersion(value.skippedVersion)
      ? value.skippedVersion
      : null,
  }
}

/** 读取持久化设置（读失败/坏 JSON/非法形态 → 默认）。 */
export function readUpdateSettings(): UpdateSettings {
  try {
    const raw = window.localStorage.getItem(UPDATE_SETTINGS_STORAGE_KEY)
    if (raw === null || raw.trim() === '') {
      return { ...DEFAULT_UPDATE_SETTINGS }
    }
    return parseUpdateSettings(JSON.parse(raw) as unknown)
  } catch {
    return { ...DEFAULT_UPDATE_SETTINGS }
  }
}

/** 写入设置（失败静默：持久化不可用不阻断本会话生效）。 */
function persistUpdateSettings(settings: UpdateSettings): void {
  try {
    window.localStorage.setItem(
      UPDATE_SETTINGS_STORAGE_KEY,
      JSON.stringify(settings),
    )
  } catch {
    // 持久化不可用不阻断设置生效。
  }
}

export interface UpdateSettingsStoreState {
  autoCheck: boolean
  skippedVersion: string | null
  /**
   * 设置自动检查开关：仅接受布尔值；非法值/相同值无操作。
   * 始终保留 `skippedVersion`。
   */
  setAutoCheck(autoCheck: boolean): void
  /**
   * 跳过版本：仅接受合法版本字符串；非法值无操作。
   * 始终保留 `autoCheck`。
   */
  skipVersion(version: string): void
  /** 清除跳过版本；已是 `null` 时不重复写盘。 */
  clearSkippedVersion(): void
}

export const useUpdateSettings = create<UpdateSettingsStoreState>()(
  (set, get) => ({
    ...readUpdateSettings(),

    setAutoCheck(autoCheck) {
      if (typeof autoCheck !== 'boolean') return
      if (get().autoCheck === autoCheck) return
      const settings: UpdateSettings = {
        autoCheck,
        skippedVersion: get().skippedVersion,
      }
      set({ autoCheck })
      persistUpdateSettings(settings)
    },

    skipVersion(version) {
      if (!isValidSkippedVersion(version)) return
      if (get().skippedVersion === version) return
      const settings: UpdateSettings = {
        autoCheck: get().autoCheck,
        skippedVersion: version,
      }
      set({ skippedVersion: version })
      persistUpdateSettings(settings)
    },

    clearSkippedVersion() {
      if (get().skippedVersion === null) return
      const settings: UpdateSettings = {
        autoCheck: get().autoCheck,
        skippedVersion: null,
      }
      set({ skippedVersion: null })
      persistUpdateSettings(settings)
    },
  }),
)
