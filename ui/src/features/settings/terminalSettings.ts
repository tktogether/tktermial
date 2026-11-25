//! 终端设置 store（F5 Task 5-1a）。
//!
//! 键 `tk-terminal-settings`，值 `{fontSize, cursorBlink}`。默认 13px、光标
//! 闪烁开；字号只接受 12–18 的整数。
//!
//! 纪律：
//! - 持久化值按字段独立校验：坏 JSON/非对象载荷整体回退默认；单个字段非法
//!   只回退该字段（不因光标字段损坏丢弃已保存字号，反之亦然）；
//! - setter 只接受合法值：非法字号/非布尔光标为 no-op（不写内存、不写盘），
//!   边界夹取由调用方（设置页步进器）负责；
//! - 写盘失败静默（隐私模式等），内存状态仍生效；
//! - 不新建 `tk-settings` 大对象，不触碰主题键 `tk-theme`。

import { create } from 'zustand'

/** 终端设置持久化键（brief 固定）。 */
export const TERMINAL_SETTINGS_STORAGE_KEY = 'tk-terminal-settings'

/** 终端字号下限（px）。 */
export const TERMINAL_FONT_SIZE_MIN = 12

/** 终端字号上限（px）。 */
export const TERMINAL_FONT_SIZE_MAX = 18

/** 终端设置默认值（brief 固定）：13px、光标闪烁开。 */
export const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
  fontSize: 13,
  cursorBlink: true,
}

/** 终端设置。 */
export interface TerminalSettings {
  /** 字号（12–18 的整数，px）。 */
  fontSize: number
  /** 光标是否闪烁。 */
  cursorBlink: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 字号是否合法（有限整数且在 12–18 内）。 */
export function isValidTerminalFontSize(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= TERMINAL_FONT_SIZE_MIN &&
    value <= TERMINAL_FONT_SIZE_MAX
  )
}

/** 合法字号返回原值，其余（非有限/小数/越界/非数字）回退默认 13。 */
function normalizeFontSize(value: unknown): number {
  return isValidTerminalFontSize(value) ? value : DEFAULT_TERMINAL_SETTINGS.fontSize
}

/** 布尔返回原值，其余回退默认 true。 */
function normalizeCursorBlink(value: unknown): boolean {
  return typeof value === 'boolean' ? value : DEFAULT_TERMINAL_SETTINGS.cursorBlink
}

/** 解析持久化载荷：逐字段回退默认。 */
export function parseTerminalSettings(value: unknown): TerminalSettings {
  if (!isRecord(value)) return { ...DEFAULT_TERMINAL_SETTINGS }
  return {
    fontSize: normalizeFontSize(value.fontSize),
    cursorBlink: normalizeCursorBlink(value.cursorBlink),
  }
}

/** 读取持久化设置（读失败/坏 JSON/非法形态 → 默认值）。 */
export function readTerminalSettings(): TerminalSettings {
  try {
    const raw = window.localStorage.getItem(TERMINAL_SETTINGS_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return { ...DEFAULT_TERMINAL_SETTINGS }
    return parseTerminalSettings(JSON.parse(raw) as unknown)
  } catch {
    return { ...DEFAULT_TERMINAL_SETTINGS }
  }
}

/** 写入设置（失败静默：持久化不可用不阻断本会话生效）。 */
function persistTerminalSettings(settings: TerminalSettings): void {
  try {
    window.localStorage.setItem(TERMINAL_SETTINGS_STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // 持久化不可用不阻断设置生效。
  }
}

export interface TerminalSettingsStoreState {
  settings: TerminalSettings
  /** 重新读取持久化值（测试与外部写入同步用）。 */
  load(): void
  /** 设置字号；非法值（非整数/越界/非有限）为 no-op。 */
  setFontSize(fontSize: number): void
  /** 设置光标闪烁；非布尔为 no-op。 */
  setCursorBlink(cursorBlink: boolean): void
}

export const useTerminalSettingsStore = create<TerminalSettingsStoreState>()((set, get) => ({
  settings: readTerminalSettings(),

  load() {
    set({ settings: readTerminalSettings() })
  },

  setFontSize(fontSize) {
    if (!isValidTerminalFontSize(fontSize)) return
    const current = get().settings
    if (current.fontSize === fontSize) return
    const settings = { ...current, fontSize }
    set({ settings })
    persistTerminalSettings(settings)
  },

  setCursorBlink(cursorBlink) {
    if (typeof cursorBlink !== 'boolean') return
    const current = get().settings
    if (current.cursorBlink === cursorBlink) return
    const settings = { ...current, cursorBlink }
    set({ settings })
    persistTerminalSettings(settings)
  },
}))
