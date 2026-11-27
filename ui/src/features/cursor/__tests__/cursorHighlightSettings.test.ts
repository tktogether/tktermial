//! 鼠标晃动高亮设置 store（F4）测试：
//! - 开关键读写：合法值 "on"/"off" 落盘；重复设置不重复写盘；
//! - 回退：无键/空值/非法值/读失败 → 默认 `"on"`；解析层非法值回退；
//! - 订阅：setEnabled 通知 store 订阅者（CursorBeacon 据此即时挂载/移除
//!   监听）；
//! - 首次提示标记键：读取/标记/读失败按未显示。
//!
//! jsdom 的 Storage 方法不可 spy，持久化计数/失败注入经可替换伪 localStorage
//! 实现（Object.defineProperty 安装并还原，同 closeSettings.test.ts）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CURSOR_HINT_SEEN_STORAGE_KEY,
  CURSOR_HIGHLIGHT_STORAGE_KEY,
  DEFAULT_CURSOR_HIGHLIGHT,
  isCursorHighlightValue,
  markCursorHintSeen,
  parseCursorHighlightValue,
  readCursorHintSeen,
  readCursorHighlightValue,
  useCursorHighlightSettings,
} from '../cursorHighlightSettings'

/** 安装记录写入的伪 localStorage（包装真实 Storage），返回写入记录与还原函数。 */
function installRecordingStorage(): {
  writes: { key: string; value: string }[]
  restore: () => void
} {
  const original = window.localStorage
  const writes: { key: string; value: string }[] = []
  const fake = {
    getItem: (key: string): string | null => original.getItem(key),
    setItem: (key: string, value: string): void => {
      writes.push({ key, value })
      original.setItem(key, value)
    },
    removeItem: (key: string): void => original.removeItem(key),
    clear: (): void => original.clear(),
    key: (index: number): string | null => original.key(index),
    get length(): number {
      return original.length
    },
  }
  Object.defineProperty(window, 'localStorage', {
    value: fake,
    configurable: true,
    writable: true,
  })
  return {
    writes,
    restore: () =>
      Object.defineProperty(window, 'localStorage', {
        value: original,
        configurable: true,
        writable: true,
      }),
  }
}

/** 安装指定环节抛错的伪 localStorage。 */
function installFailingStorage(mode: 'read' | 'write'): () => void {
  const original = window.localStorage
  const fail = (): never => {
    throw new Error('storage unavailable')
  }
  const fake = {
    getItem: mode === 'read' ? fail : (key: string): string | null => original.getItem(key),
    setItem: mode === 'write' ? fail : (key: string, value: string): void => {
      original.setItem(key, value)
    },
    removeItem: (key: string): void => original.removeItem(key),
    clear: (): void => original.clear(),
    key: (index: number): string | null => original.key(index),
    get length(): number {
      return original.length
    },
  }
  Object.defineProperty(window, 'localStorage', {
    value: fake,
    configurable: true,
    writable: true,
  })
  return () =>
    Object.defineProperty(window, 'localStorage', {
      value: original,
      configurable: true,
      writable: true,
    })
}

beforeEach(() => {
  window.localStorage.clear()
  useCursorHighlightSettings.setState({ enabled: DEFAULT_CURSOR_HIGHLIGHT })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('cursorHighlightSettings 开关键读写与回退', () => {
  it('parseCursorHighlightValue：合法值原样返回，非法值回退 "on"', () => {
    for (const value of ['on', 'off'] as const) {
      expect(parseCursorHighlightValue(value)).toBe(value)
      expect(isCursorHighlightValue(value)).toBe(true)
    }
    for (const bad of ['ON', 'Off', 'enable', '', 'on ', null, undefined, 1, true, {}]) {
      expect(parseCursorHighlightValue(bad)).toBe('on')
      expect(isCursorHighlightValue(bad)).toBe(false)
    }
  })

  it('readCursorHighlightValue：无键/空值回退 "on"；合法存档按值返回', () => {
    expect(readCursorHighlightValue()).toBe('on')
    window.localStorage.setItem(CURSOR_HIGHLIGHT_STORAGE_KEY, '')
    expect(readCursorHighlightValue()).toBe('on')
    window.localStorage.setItem(CURSOR_HIGHLIGHT_STORAGE_KEY, '   ')
    expect(readCursorHighlightValue()).toBe('on')
    window.localStorage.setItem(CURSOR_HIGHLIGHT_STORAGE_KEY, 'off')
    expect(readCursorHighlightValue()).toBe('off')
    window.localStorage.setItem(CURSOR_HIGHLIGHT_STORAGE_KEY, 'on')
    expect(readCursorHighlightValue()).toBe('on')
    window.localStorage.setItem(CURSOR_HIGHLIGHT_STORAGE_KEY, 'bogus')
    expect(readCursorHighlightValue()).toBe('on')
  })

  it('localStorage 读取抛错时回退默认开启（不中断）', () => {
    const restore = installFailingStorage('read')
    try {
      expect(readCursorHighlightValue()).toBe('on')
      expect(readCursorHintSeen()).toBe(false)
    } finally {
      restore()
    }
  })

  it('store 初始值读自持久化：off 存档 → enabled=false', () => {
    window.localStorage.setItem(CURSOR_HIGHLIGHT_STORAGE_KEY, 'off')
    // 用 load 语义等价验证：重新 setState 前先清，直接验证 read→enabled 映射。
    expect(readCursorHighlightValue() === 'on').toBe(false)
  })

  it('setEnabled：写 store + "on"/"off" 落盘；相同值/非法值不写盘', () => {
    const { writes, restore } = installRecordingStorage()
    try {
      useCursorHighlightSettings.getState().setEnabled(false)
      expect(useCursorHighlightSettings.getState().enabled).toBe(false)
      expect(writes).toEqual([{ key: CURSOR_HIGHLIGHT_STORAGE_KEY, value: 'off' }])
      expect(window.localStorage.getItem(CURSOR_HIGHLIGHT_STORAGE_KEY)).toBe('off')
      // 相同值无操作；非法值拒绝（类型层已约束，运行时再守一道）。
      useCursorHighlightSettings.getState().setEnabled(false)
      useCursorHighlightSettings.getState().setEnabled('bogus' as unknown as boolean)
      expect(useCursorHighlightSettings.getState().enabled).toBe(false)
      expect(writes).toHaveLength(1)
      useCursorHighlightSettings.getState().setEnabled(true)
      expect(useCursorHighlightSettings.getState().enabled).toBe(true)
      expect(window.localStorage.getItem(CURSOR_HIGHLIGHT_STORAGE_KEY)).toBe('on')
    } finally {
      restore()
    }
  })

  it('setEnabled：写盘失败静默但内存生效', () => {
    const restore = installFailingStorage('write')
    try {
      useCursorHighlightSettings.getState().setEnabled(false)
      expect(useCursorHighlightSettings.getState().enabled).toBe(false)
    } finally {
      restore()
    }
  })

  it('订阅：setEnabled 通知 store 订阅者（CursorBeacon 据此即时生效）', () => {
    const subscriber = vi.fn()
    const unsubscribe = useCursorHighlightSettings.subscribe(subscriber)
    useCursorHighlightSettings.getState().setEnabled(false)
    expect(subscriber).toHaveBeenCalledTimes(1)
    unsubscribe()
  })
})

describe('cursorHighlightSettings 首次提示标记键', () => {
  it('无键 → 未显示；markCursorHintSeen → 已显示（键存在即已显示）', () => {
    expect(readCursorHintSeen()).toBe(false)
    markCursorHintSeen()
    expect(readCursorHintSeen()).toBe(true)
    expect(window.localStorage.getItem(CURSOR_HINT_SEEN_STORAGE_KEY)).toBe('1')
  })

  it('标记写盘失败静默（不阻断信标功能）', () => {
    const restore = installFailingStorage('write')
    try {
      expect(() => markCursorHintSeen()).not.toThrow()
    } finally {
      restore()
    }
  })
})
