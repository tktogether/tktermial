//! 鼠标晃动高亮设置（F4）。
//!
//! 开关键 `tk-cursor-highlight` ∈ `"on" | "off"`（design F4 固定，非 JSON
//! 包装）；默认 `"on"`；读取失败/空值/非法值回退 `"on"`；写盘失败静默但
//! 内存生效。不含秘密；无导出/迁移；卸载随 WebView 数据清除。
//!
//! 首次提示标记键 `tk-cursor-hint-v1`：键存在 = 轻提示已显示过（只显示
//! 一次；值不承载语义，固定写 "1"）。读取失败按未显示处理——只影响提示
//! 是否重现，不影响功能。
//!
//! 订阅：沿用仓库既有轻量 store 模式（zustand，参照 closeSettings.ts）——
//! 设置页写 `setEnabled`，CursorBeacon 订阅 `enabled` 即时挂载/移除
//! pointermove 监听（开关变化即时生效）。
//!
//! 纪律：本模块不 import 任何 Tauri API，保持可单测。

import { create } from 'zustand'

/** 晃动高亮持久化键（design F4 固定）。 */
export const CURSOR_HIGHLIGHT_STORAGE_KEY = 'tk-cursor-highlight'

/** 首次提示"已显示"标记键（design F4 固定，v1 后缀留演进余地）。 */
export const CURSOR_HINT_SEEN_STORAGE_KEY = 'tk-cursor-hint-v1'

/** 默认开启（design F4）。 */
export const DEFAULT_CURSOR_HIGHLIGHT = true

/** 开关持久化值：开 / 关。 */
export type CursorHighlightValue = 'on' | 'off'

/** 全部合法值（顺序即存档校验的集合）。 */
const CURSOR_HIGHLIGHT_VALUES: readonly CursorHighlightValue[] = ['on', 'off']

/** 是否为合法持久化值。 */
export function isCursorHighlightValue(value: unknown): value is CursorHighlightValue {
  return (
    typeof value === 'string' &&
    (CURSOR_HIGHLIGHT_VALUES as readonly string[]).includes(value)
  )
}

/** 解析持久化载荷：非法值回退 `"on"`（design F4）。 */
export function parseCursorHighlightValue(value: unknown): CursorHighlightValue {
  return isCursorHighlightValue(value) ? value : 'on'
}

/** 读取开关键（读失败/空值/非法值 → 默认开启）。 */
export function readCursorHighlightValue(): CursorHighlightValue {
  try {
    const raw = window.localStorage.getItem(CURSOR_HIGHLIGHT_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return 'on'
    return parseCursorHighlightValue(raw)
  } catch {
    return 'on'
  }
}

/** 首次提示是否已显示过（键存在即视为已显示；读失败按未显示）。 */
export function readCursorHintSeen(): boolean {
  try {
    return window.localStorage.getItem(CURSOR_HINT_SEEN_STORAGE_KEY) !== null
  } catch {
    return false
  }
}

/** 标记首次提示已显示（写失败静默——只影响提示是否重现，不阻断功能）。 */
export function markCursorHintSeen(): void {
  try {
    window.localStorage.setItem(CURSOR_HINT_SEEN_STORAGE_KEY, '1')
  } catch {
    // 持久化不可用不阻断信标功能。
  }
}

export interface CursorHighlightSettingsState {
  /** 当前是否启用晃动高亮（信标据此挂载/移除监听）。 */
  enabled: boolean
  /** 设置开关：仅接受布尔值；相同值不重复写盘。 */
  setEnabled(enabled: boolean): void
}

export const useCursorHighlightSettings = create<CursorHighlightSettingsState>()(
  (set, get) => ({
    enabled: readCursorHighlightValue() === 'on',

    setEnabled(enabled) {
      if (typeof enabled !== 'boolean') return
      if (get().enabled === enabled) return
      set({ enabled })
      try {
        window.localStorage.setItem(
          CURSOR_HIGHLIGHT_STORAGE_KEY,
          enabled ? 'on' : 'off',
        )
      } catch {
        // 持久化不可用不阻断设置生效（本会话内存值仍生效）。
      }
    },
  }),
)
