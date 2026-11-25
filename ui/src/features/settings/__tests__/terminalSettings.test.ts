//! 终端设置 store 测试（F5 Task 5-1a）。
//!
//! 契约：
//! - 键固定为 `tk-terminal-settings`，值 `{fontSize, cursorBlink}`；
//! - 默认 13px / 光标闪烁开；字号只接受 12–18 的整数；
//! - 持久化值损坏/字段非法时逐字段回退默认（不因一个坏字段丢弃另一个）；
//! - setter 只接受合法值，非法输入不落地（内存与 localStorage 均不变）；
//! - 写盘失败静默但内存生效；load() 可重新读取持久化值。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TERMINAL_SETTINGS,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_SETTINGS_STORAGE_KEY,
  useTerminalSettingsStore,
} from '../terminalSettings'

const KEY = 'tk-terminal-settings'

function seed(raw: string | null): void {
  if (raw === null) {
    window.localStorage.removeItem(TERMINAL_SETTINGS_STORAGE_KEY)
  } else {
    window.localStorage.setItem(TERMINAL_SETTINGS_STORAGE_KEY, raw)
  }
}

function stored(): unknown {
  const raw = window.localStorage.getItem(TERMINAL_SETTINGS_STORAGE_KEY)
  return raw === null ? null : JSON.parse(raw)
}

beforeEach(() => {
  window.localStorage.clear()
  useTerminalSettingsStore.setState({ settings: { ...DEFAULT_TERMINAL_SETTINGS } })
})

describe('持久化键与默认值', () => {
  it('键名固定为 tk-terminal-settings，默认 13px / 光标闪烁开', () => {
    expect(TERMINAL_SETTINGS_STORAGE_KEY).toBe(KEY)
    expect(TERMINAL_FONT_SIZE_MIN).toBe(12)
    expect(TERMINAL_FONT_SIZE_MAX).toBe(18)
    expect(DEFAULT_TERMINAL_SETTINGS).toEqual({ fontSize: 13, cursorBlink: true })
  })

  it('无持久化值时 load() 保持默认值', () => {
    seed(null)
    useTerminalSettingsStore.getState().load()
    expect(useTerminalSettingsStore.getState().settings).toEqual({
      fontSize: 13,
      cursorBlink: true,
    })
  })

  it('恢复合法持久化值', () => {
    seed(JSON.stringify({ fontSize: 16, cursorBlink: false }))
    useTerminalSettingsStore.getState().load()
    expect(useTerminalSettingsStore.getState().settings).toEqual({
      fontSize: 16,
      cursorBlink: false,
    })
  })

  it('空字符串持久化值回退默认', () => {
    seed('   ')
    useTerminalSettingsStore.getState().load()
    expect(useTerminalSettingsStore.getState().settings).toEqual({
      fontSize: 13,
      cursorBlink: true,
    })
  })
})

describe('损坏与非法持久化值逐字段回退', () => {
  it('坏 JSON 整体回退默认', () => {
    seed('{not-json')
    useTerminalSettingsStore.getState().load()
    expect(useTerminalSettingsStore.getState().settings).toEqual({
      fontSize: 13,
      cursorBlink: true,
    })
  })

  it('非对象载荷回退默认', () => {
    for (const raw of ['null', '[]', '"13"', '42']) {
      seed(raw)
      useTerminalSettingsStore.getState().load()
      expect(useTerminalSettingsStore.getState().settings).toEqual({
        fontSize: 13,
        cursorBlink: true,
      })
    }
  })

  it('字号非有限/小数/越界/非数字回退 13，保留合法光标字段', () => {
    const invalidFontSizes = [11, 19, 13.5, 0, -13, null, '14', true, Number.POSITIVE_INFINITY]
    for (const fontSize of invalidFontSizes) {
      seed(JSON.stringify({ fontSize, cursorBlink: false }))
      useTerminalSettingsStore.getState().load()
      expect(useTerminalSettingsStore.getState().settings).toEqual({
        fontSize: 13,
        cursorBlink: false,
      })
    }
  })

  it('光标字段非布尔回退 true，保留合法字号', () => {
    for (const cursorBlink of ['yes', 1, 0, null, undefined]) {
      seed(JSON.stringify({ fontSize: 17, cursorBlink }))
      useTerminalSettingsStore.getState().load()
      expect(useTerminalSettingsStore.getState().settings).toEqual({
        fontSize: 17,
        cursorBlink: true,
      })
    }
  })

  it('边界 12 与 18 视为合法', () => {
    for (const fontSize of [12, 18]) {
      seed(JSON.stringify({ fontSize, cursorBlink: true }))
      useTerminalSettingsStore.getState().load()
      expect(useTerminalSettingsStore.getState().settings.fontSize).toBe(fontSize)
    }
  })
})

describe('setter 持久化与非法值拒绝', () => {
  it('setFontSize 更新内存并写盘', () => {
    useTerminalSettingsStore.getState().setFontSize(15)
    expect(useTerminalSettingsStore.getState().settings).toEqual({
      fontSize: 15,
      cursorBlink: true,
    })
    expect(stored()).toEqual({ fontSize: 15, cursorBlink: true })
  })

  it('setFontSize 接受边界 12 / 18', () => {
    useTerminalSettingsStore.getState().setFontSize(12)
    expect(useTerminalSettingsStore.getState().settings.fontSize).toBe(12)
    expect(stored()).toEqual({ fontSize: 12, cursorBlink: true })
    useTerminalSettingsStore.getState().setFontSize(18)
    expect(useTerminalSettingsStore.getState().settings.fontSize).toBe(18)
    expect(stored()).toEqual({ fontSize: 18, cursorBlink: true })
  })

  it('setFontSize 拒绝非整数/越界/非有限值：内存与写盘均不变', () => {
    useTerminalSettingsStore.getState().setFontSize(16)
    const before = useTerminalSettingsStore.getState().settings
    for (const invalid of [11, 19, 13.5, Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      useTerminalSettingsStore.getState().setFontSize(invalid)
      expect(useTerminalSettingsStore.getState().settings).toBe(before)
    }
    expect(stored()).toEqual({ fontSize: 16, cursorBlink: true })
  })

  it('setCursorBlink(false) 更新内存并写盘；非布尔忽略', () => {
    useTerminalSettingsStore.getState().setCursorBlink(false)
    expect(useTerminalSettingsStore.getState().settings).toEqual({
      fontSize: 13,
      cursorBlink: false,
    })
    expect(stored()).toEqual({ fontSize: 13, cursorBlink: false })

    const before = useTerminalSettingsStore.getState().settings
    for (const invalid of ['false', 0, null, undefined]) {
      useTerminalSettingsStore
        .getState()
        .setCursorBlink(invalid as unknown as boolean)
      expect(useTerminalSettingsStore.getState().settings).toBe(before)
    }
    expect(stored()).toEqual({ fontSize: 13, cursorBlink: false })
  })

  it('相同值重复设置不产生新对象、不重复写盘', () => {
    const before = useTerminalSettingsStore.getState().settings
    const setItem = vi.spyOn(window.localStorage, 'setItem')
    useTerminalSettingsStore.getState().setFontSize(13)
    useTerminalSettingsStore.getState().setCursorBlink(true)
    expect(useTerminalSettingsStore.getState().settings).toBe(before)
    expect(setItem).not.toHaveBeenCalled()
    setItem.mockRestore()
  })
})

describe('写盘失败静默', () => {
  it('localStorage.setItem 抛错时内存仍然生效', () => {
    const setItem = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded')
    })
    try {
      useTerminalSettingsStore.getState().setFontSize(17)
      useTerminalSettingsStore.getState().setCursorBlink(false)
      expect(useTerminalSettingsStore.getState().settings).toEqual({
        fontSize: 17,
        cursorBlink: false,
      })
    } finally {
      setItem.mockRestore()
    }
  })
})