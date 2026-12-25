//! M3 B6（M3b-3）自定义高亮规则 zustand store 与 IPC 封装。
//!
//! 约束：
//! - 严格使用 `core/src/highlight.rs` 真实线格式（`match_mode` / `preset` / `case_sensitive` / `enabled`）；
//! - 损坏/未来版本/IO 态 fail closed：前端禁止直接保存，仅允许显式备份重置并展示 `backupPath`；
//! - 单调递增 `lockEpoch` + `reqSeq` 守卫：锁屏后或被更新请求超越的晚到响应一律丢弃，
//!   绝不回填 `backupPath` / `rules` / `loadState` / `errorCode`；
//! - `app_locked` 静默吞掉无 toast，错误码本地化映射零回显规则内容或路径。

import { invoke } from '@tauri-apps/api/core'
import { create } from 'zustand'
import { isAppLockedError } from '../appLock/api'
import {
  MAX_HIGHLIGHT_RULES,
  type HighlightErrorCode,
  type HighlightLoadState,
  type HighlightRule,
} from './highlightMatcher'

export interface HighlightRulesPayloadDto {
  state: HighlightLoadState
  rules: HighlightRule[]
}

export interface HighlightRulesResetResultDto {
  state: HighlightLoadState
  rules: HighlightRule[]
  backupPath: string | null
}

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<HighlightErrorCode>([
  'app_locked',
  'invalid_rule',
  'too_many_rules',
  'corrupt',
  'unsupported_version',
  'reparse_point',
  'io',
])

export function parseHighlightErrorCode(error: unknown): HighlightErrorCode {
  if (typeof error === 'object' && error !== null) {
    const code = (error as Record<string, unknown>).code
    if (typeof code === 'string' && KNOWN_ERROR_CODES.has(code)) {
      return code as HighlightErrorCode
    }
  }
  if (typeof error === 'string') {
    const lower = error.toLowerCase()
    if (lower.includes('app_locked')) return 'app_locked'
    if (KNOWN_ERROR_CODES.has(lower)) return lower as HighlightErrorCode
  }
  return 'io'
}

export function highlightErrorMessageKey(code: HighlightErrorCode): string {
  switch (code) {
    case 'app_locked':
      return 'highlight.errAppLocked'
    case 'invalid_rule':
      return 'highlight.errInvalidRule'
    case 'too_many_rules':
      return 'highlight.errTooManyRules'
    case 'corrupt':
      return 'highlight.errCorrupt'
    case 'unsupported_version':
      return 'highlight.errUnsupportedVersion'
    case 'reparse_point':
      return 'highlight.errReparsePoint'
    case 'io':
    default:
      return 'highlight.errIo'
  }
}

export function isHighlightBlockedState(state: HighlightLoadState): boolean {
  return state === 'corrupt' || state === 'unsupported_version' || state === 'io'
}

export interface HighlightStoreState {
  readonly loadState: HighlightLoadState
  readonly rules: readonly HighlightRule[]
  readonly backupPath: string | null
  readonly loading: boolean
  readonly saving: boolean
  readonly errorCode: HighlightErrorCode | null
  readonly loaded: boolean
  readonly lockEpoch: number
  readonly reqSeq: number

  loadRules: () => Promise<void>
  saveRules: (rules: readonly HighlightRule[]) => Promise<boolean>
  resetRules: () => Promise<HighlightRulesResetResultDto | null>
  clearError: () => void
  clearTransientOnLock: () => void
}

export const useHighlightStore = create<HighlightStoreState>((set, get) => ({
  loadState: 'ok',
  rules: [],
  backupPath: null,
  loading: false,
  saving: false,
  errorCode: null,
  loaded: false,
  lockEpoch: 0,
  reqSeq: 0,

  loadRules: async () => {
    const epoch = get().lockEpoch
    const seq = get().reqSeq + 1
    set({ loading: true, errorCode: null, reqSeq: seq })
    try {
      const dto = await invoke<HighlightRulesPayloadDto>('highlight_rules_get')
      if (get().lockEpoch !== epoch || get().reqSeq !== seq) return
      if (!dto || !Array.isArray(dto.rules)) {
        set({ loading: false })
        return
      }
      set({
        loadState: dto.state,
        rules: dto.rules,
        loading: false,
        loaded: true,
        errorCode: null,
      })
    } catch (error) {
      if (get().lockEpoch !== epoch || get().reqSeq !== seq) return
      if (isAppLockedError(error)) {
        set({ loading: false })
        return
      }
      set({
        loading: false,
        errorCode: parseHighlightErrorCode(error),
      })
    }
  },

  saveRules: async (nextRules) => {
    if (isHighlightBlockedState(get().loadState)) {
      set({
        errorCode:
          get().loadState === 'unsupported_version'
            ? 'unsupported_version'
            : get().loadState === 'io'
              ? 'io'
              : 'corrupt',
      })
      return false
    }
    if (nextRules.length > MAX_HIGHLIGHT_RULES) {
      set({ errorCode: 'too_many_rules' })
      return false
    }
    const epoch = get().lockEpoch
    const seq = get().reqSeq + 1
    set({ saving: true, errorCode: null, reqSeq: seq })
    try {
      const dto = await invoke<HighlightRulesPayloadDto>('highlight_rules_save', {
        rules: nextRules,
      })
      if (get().lockEpoch !== epoch || get().reqSeq !== seq) return false
      if (!dto || !Array.isArray(dto.rules)) {
        set({ saving: false })
        return false
      }
      set({
        loadState: dto.state,
        rules: dto.rules,
        saving: false,
        loaded: true,
        errorCode: null,
      })
      return true
    } catch (error) {
      if (get().lockEpoch !== epoch || get().reqSeq !== seq) return false
      if (isAppLockedError(error)) {
        set({ saving: false })
        return false
      }
      const code = parseHighlightErrorCode(error)
      set((state) => ({
        saving: false,
        errorCode: code,
        loadState:
          code === 'corrupt'
            ? 'corrupt'
            : code === 'unsupported_version'
              ? 'unsupported_version'
              : state.loadState,
      }))
      return false
    }
  },

  resetRules: async () => {
    const epoch = get().lockEpoch
    const seq = get().reqSeq + 1
    set({ saving: true, errorCode: null, reqSeq: seq })
    try {
      const dto = await invoke<HighlightRulesResetResultDto>('highlight_rules_reset')
      if (get().lockEpoch !== epoch || get().reqSeq !== seq) return null
      if (!dto || !Array.isArray(dto.rules)) {
        set({ saving: false })
        return null
      }
      set({
        loadState: dto.state,
        rules: dto.rules,
        backupPath: dto.backupPath ?? null,
        saving: false,
        loaded: true,
        errorCode: null,
      })
      return dto
    } catch (error) {
      if (get().lockEpoch !== epoch || get().reqSeq !== seq) return null
      if (isAppLockedError(error)) {
        set({ saving: false })
        return null
      }
      set({
        saving: false,
        errorCode: parseHighlightErrorCode(error),
      })
      return null
    }
  },

  clearError: () => set({ errorCode: null }),

  clearTransientOnLock: () =>
    set((state) => ({
      lockEpoch: state.lockEpoch + 1,
      reqSeq: state.reqSeq + 1,
      errorCode: null,
      backupPath: null,
      saving: false,
      loading: false,
    })),
}))
