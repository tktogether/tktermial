//! 鼠标晃动高亮设置（F4；Phase 1a 切换为 Rust `settings.json` 规范存储）。
//!
//! - 开关键 `tk-cursor-highlight` ∈ `"on" | "off"`：仅用于首帧只读兜底与一次性
//!   迁移；`setEnabled` 在主窗口通过 `settings_patch({ cursorHighlight })` 写入
//!   Rust 规范存储，**不再**反写 `localStorage`（保留旧键供回滚）。
//! - 首次提示标记键 `tk-cursor-hint-v1`：纯本机一次性 UI 标记，仍留 `localStorage`。
//!
//! 订阅：沿用仓库既有轻量 store 模式（zustand）——设置页写 `setEnabled`，
//! CursorBeacon 订阅 `enabled` 即时挂载/移除 pointermove 监听。

import { create } from 'zustand'
import {
  isAppLockedError,
  isMainWindowDataConsolidationAllowed,
  parseDataStoreErrorCode,
  settingsPatch,
} from '../dataConsolidation/api'
import { useDataConsolidationStore } from '../dataConsolidation/settingsStore'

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
  /** 仅更新内存值（供 Rust 规范存储水合使用，不触发写 IPC 或写 localStorage）。 */
  hydrateEnabled(enabled: boolean): void
  /** 设置开关：仅接受布尔值；相同值不重复写入；主窗经 `settings_patch` 写 Rust。 */
  setEnabled(enabled: boolean): void
}

export const useCursorHighlightSettings = create<CursorHighlightSettingsState>()(
  (set, get) => ({
    enabled: readCursorHighlightValue() === 'on',

    hydrateEnabled(enabled) {
      if (typeof enabled !== 'boolean') return
      if (get().enabled === enabled) return
      set({ enabled })
    },

    setEnabled(enabled) {
      if (typeof enabled !== 'boolean') return
      if (get().enabled === enabled) return
      useDataConsolidationStore.getState().bumpLocalSettingsDirty()
      set({ enabled })
      if (!isMainWindowDataConsolidationAllowed()) return
      const epoch = useDataConsolidationStore.getState().lockEpoch
      void Promise.resolve(settingsPatch({ cursorHighlight: enabled }))
        .then((file) => {
          if (!file || typeof file !== 'object') return
          if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
          useDataConsolidationStore.getState().applySettingsFile(file, false)
        })
        .catch((error) => {
          if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
          if (!isAppLockedError(error)) {
            useDataConsolidationStore
              .getState()
              .setSettingsError(parseDataStoreErrorCode(error))
          }
        })
    },
  }),
)
