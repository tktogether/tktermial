//! 下载设置 store（F5 Task 5-1a）。
//!
//! 键 `tk-download-settings`，值 `{downloadDir: string | null}`；`null` 表示
//! 跟随系统下载目录。空串/纯空白一律归一为 `null`，不得把解析出的系统路径
//! 写入设置（系统目录变化后仍应跟随）。
//!
//! 纪律：
//! - 只保存用户输入的原字符串（去首尾空白），不做平台绝对路径判断：存在性、
//!   是否为目录、可写性由设置页 UI 与后端 `local_check_writable_dir` 判定；
//! - 坏 JSON/非对象载荷/非字符串字段回退 `null`；写盘失败静默但内存生效；
//! - 不新建 `tk-settings` 大对象；不创建传输并发/带宽/SHA256 键。

import { create } from 'zustand'
import { downloadDir } from '@tauri-apps/api/path'

/** 下载设置持久化键（brief 固定）。 */
export const DOWNLOAD_SETTINGS_STORAGE_KEY = 'tk-download-settings'

/** 下载设置默认值：跟随系统下载目录。 */
export const DEFAULT_DOWNLOAD_SETTINGS: DownloadSettings = {
  downloadDir: null,
}

/** 下载设置。 */
export interface DownloadSettings {
  /** 自定义下载目录；`null` 表示系统下载目录。 */
  downloadDir: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 归一化目录值：非字符串/空串/纯空白 → null；其余去首尾空白后保留。 */
export function normalizeDownloadDir(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/** 解析持久化载荷：非法形态回退 `null`（系统默认）。 */
export function parseDownloadSettings(value: unknown): DownloadSettings {
  if (!isRecord(value)) return { ...DEFAULT_DOWNLOAD_SETTINGS }
  return { downloadDir: normalizeDownloadDir(value.downloadDir) }
}

/** 读取持久化设置（读失败/坏 JSON/非法形态 → 系统默认）。 */
export function readDownloadSettings(): DownloadSettings {
  try {
    const raw = window.localStorage.getItem(DOWNLOAD_SETTINGS_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return { ...DEFAULT_DOWNLOAD_SETTINGS }
    return parseDownloadSettings(JSON.parse(raw) as unknown)
  } catch {
    return { ...DEFAULT_DOWNLOAD_SETTINGS }
  }
}

/** 写入设置（失败静默：持久化不可用不阻断本会话生效）。 */
function persistDownloadSettings(settings: DownloadSettings): void {
  try {
    window.localStorage.setItem(DOWNLOAD_SETTINGS_STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // 持久化不可用不阻断设置生效。
  }
}

export interface DownloadSettingsStoreState {
  settings: DownloadSettings
  /** 重新读取持久化值（测试与外部写入同步用）。 */
  load(): void
  /**
   * 设置下载目录：trim 后空串 → `null`（系统默认）；非字符串 → `null`。
   * 其余原样保存（不做平台绝对路径判断）。相同值不重复写盘。
   */
  setDownloadDir(downloadDir: string | null): void
}

export const useDownloadSettingsStore = create<DownloadSettingsStoreState>()((set, get) => ({
  settings: readDownloadSettings(),

  load() {
    set({ settings: readDownloadSettings() })
  },

  setDownloadDir(downloadDir) {
    const normalized = normalizeDownloadDir(downloadDir)
    if (get().settings.downloadDir === normalized) return
    const settings: DownloadSettings = { downloadDir: normalized }
    set({ settings })
    persistDownloadSettings(settings)
  },
}))

/**
 * 解析系统下载目录（`@tauri-apps/api/path` 的 `downloadDir()`）。
 *
 * 返回值去首尾空白；空值/非字符串/异常（插件不可用、路径服务失败）返回
 * `null`，由设置页显示“无法解析”，不阻塞空输入，也不把空输入判为错误。
 */
export async function resolveSystemDownloadDir(): Promise<string | null> {
  try {
    const resolved: unknown = await downloadDir()
    return normalizeDownloadDir(resolved)
  } catch {
    return null
  }
}
