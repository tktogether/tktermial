//! 更新设置 store 测试（Task 3）。
//!
//! 契约：
//! - 键固定为 `tk-update-settings`，值 `{autoCheck: boolean,
//!   skippedVersion: string | null}`；
//! - `autoCheck` 默认开启；非布尔值回退 `true`；
//! - `skippedVersion` 仅接受 `/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/`
//!   的版本字符串，其余回退 `null`；
//! - 坏 JSON/非对象载荷回退默认值；逐字段回退，合法字段保留；
//! - setter 保留另一字段并写盘，非法输入无操作。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_UPDATE_SETTINGS,
  UPDATE_SETTINGS_STORAGE_KEY,
  isValidSkippedVersion,
  parseUpdateSettings,
  readUpdateSettings,
  useUpdateSettings,
} from '../updateSettings'

function seed(raw: string | null): void {
  if (raw === null) {
    window.localStorage.removeItem(UPDATE_SETTINGS_STORAGE_KEY)
  } else {
    window.localStorage.setItem(UPDATE_SETTINGS_STORAGE_KEY, raw)
  }
}

function stored(): unknown {
  const raw = window.localStorage.getItem(UPDATE_SETTINGS_STORAGE_KEY)
  return raw === null ? null : JSON.parse(raw)
}

beforeEach(() => {
  window.localStorage.clear()
  useUpdateSettings.setState({ autoCheck: true, skippedVersion: null })
})

describe('持久化键与默认值', () => {
  it('键名固定为 tk-update-settings，默认自动检查开启且无跳过版本', () => {
    expect(UPDATE_SETTINGS_STORAGE_KEY).toBe('tk-update-settings')
    expect(DEFAULT_UPDATE_SETTINGS).toEqual({
      autoCheck: true,
      skippedVersion: null,
    })
  })

  it('无持久化值时读取默认值', () => {
    seed(null)
    expect(readUpdateSettings()).toEqual(DEFAULT_UPDATE_SETTINGS)
  })
})

describe('isValidSkippedVersion', () => {
  it('接受三段数字版本及可选 prerelease/build 后缀', () => {
    for (const version of [
      '0.0.0',
      '1.2.3',
      '10.20.30',
      '1.2.3-beta.1',
      '1.2.3-0',
      '1.2.3+build.5',
      '1.2.3-x-y.z',
    ]) {
      expect(isValidSkippedVersion(version)).toBe(true)
    }
  })

  it('拒绝非三段版本、前缀、缺失后缀内容与非字符串', () => {
    for (const version of [
      '',
      '1.2',
      '1.2.3.4',
      'v1.2.3',
      ' 1.2.3',
      '1.2.3 ',
      '1.2.3-',
      '1.2.3+',
      '1.2.3-beta+build',
      'latest',
      '1.2.3.4-beta',
    ]) {
      expect(isValidSkippedVersion(version)).toBe(false)
    }
    for (const version of [null, undefined, 123, true, { version: '1.2.3' }]) {
      expect(isValidSkippedVersion(version)).toBe(false)
    }
  })
})

describe('parseUpdateSettings 逐字段回退', () => {
  it('保留合法字段', () => {
    expect(
      parseUpdateSettings({ autoCheck: false, skippedVersion: '1.2.3-rc.1' }),
    ).toEqual({ autoCheck: false, skippedVersion: '1.2.3-rc.1' })
    expect(parseUpdateSettings({})).toEqual(DEFAULT_UPDATE_SETTINGS)
  })

  it('非法 autoCheck 回退 true，非法 skippedVersion 回退 null', () => {
    expect(
      parseUpdateSettings({ autoCheck: 'no', skippedVersion: 5 }),
    ).toEqual({ autoCheck: true, skippedVersion: null })
    expect(
      parseUpdateSettings({ autoCheck: null, skippedVersion: 'v1.2.3' }),
    ).toEqual({ autoCheck: true, skippedVersion: null })
  })

  it('非对象载荷回退默认值，且每次返回新对象', () => {
    for (const value of [null, undefined, '1.2.3', 42, true, [], ['1.2.3']]) {
      expect(parseUpdateSettings(value)).toEqual(DEFAULT_UPDATE_SETTINGS)
    }
    const settings = parseUpdateSettings({})
    settings.autoCheck = false
    expect(DEFAULT_UPDATE_SETTINGS.autoCheck).toBe(true)
  })
})

describe('readUpdateSettings 损坏回退', () => {
  it('坏 JSON/空串/纯空白/非对象载荷回退默认值', () => {
    for (const raw of ['{bad', '', '   ', 'null', '[]', '"1.2.3"', '42']) {
      seed(raw)
      expect(readUpdateSettings()).toEqual(DEFAULT_UPDATE_SETTINGS)
    }
  })

  it('恢复合法设置并逐字段丢弃非法字段', () => {
    seed(
      JSON.stringify({ autoCheck: false, skippedVersion: '1.2.3-beta.2' }),
    )
    expect(readUpdateSettings()).toEqual({
      autoCheck: false,
      skippedVersion: '1.2.3-beta.2',
    })

    seed(JSON.stringify({ autoCheck: false, skippedVersion: 'bad' }))
    expect(readUpdateSettings()).toEqual({
      autoCheck: false,
      skippedVersion: null,
    })
  })
})

describe('useUpdateSettings', () => {
  it('setAutoCheck 保留 skippedVersion 并写盘', () => {
    useUpdateSettings.getState().skipVersion('1.2.3')
    useUpdateSettings.getState().setAutoCheck(false)
    expect(useUpdateSettings.getState()).toMatchObject({
      autoCheck: false,
      skippedVersion: '1.2.3',
    })
    expect(stored()).toEqual({ autoCheck: false, skippedVersion: '1.2.3' })
  })

  it('setAutoCheck 拒绝非布尔值，相同值不重复写盘', () => {
    useUpdateSettings
      .getState()
      .setAutoCheck('false' as unknown as boolean)
    expect(useUpdateSettings.getState().autoCheck).toBe(true)

    useUpdateSettings.getState().setAutoCheck(true)
    expect(stored()).toBeNull()
  })

  it('skipVersion 接受合法版本、保留 autoCheck 并写盘', () => {
    useUpdateSettings.getState().setAutoCheck(false)
    useUpdateSettings.getState().skipVersion('2.0.0-rc.1')
    expect(useUpdateSettings.getState()).toMatchObject({
      autoCheck: false,
      skippedVersion: '2.0.0-rc.1',
    })
    expect(stored()).toEqual({
      autoCheck: false,
      skippedVersion: '2.0.0-rc.1',
    })
  })

  it('skipVersion 拒绝非法版本，不改变现有值', () => {
    useUpdateSettings.getState().skipVersion('1.2.3')
    for (const version of ['v1.2.3', '1.2.3.4', '']) {
      useUpdateSettings.getState().skipVersion(version)
      expect(useUpdateSettings.getState().skippedVersion).toBe('1.2.3')
    }
    expect(stored()).toEqual({ autoCheck: true, skippedVersion: '1.2.3' })
  })

  it('clearSkippedVersion 置 null、保留 autoCheck 并写盘', () => {
    useUpdateSettings.getState().setAutoCheck(false)
    useUpdateSettings.getState().skipVersion('1.2.3')
    useUpdateSettings.getState().clearSkippedVersion()
    expect(useUpdateSettings.getState()).toMatchObject({
      autoCheck: false,
      skippedVersion: null,
    })
    expect(stored()).toEqual({ autoCheck: false, skippedVersion: null })

    useUpdateSettings.getState().clearSkippedVersion()
    expect(stored()).toEqual({ autoCheck: false, skippedVersion: null })
  })

  it('写盘失败静默，本会话内存值仍生效', () => {
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota exceeded')
      })
    try {
      useUpdateSettings.getState().setAutoCheck(false)
      useUpdateSettings.getState().skipVersion('1.2.3')
      expect(useUpdateSettings.getState()).toMatchObject({
        autoCheck: false,
        skippedVersion: '1.2.3',
      })
    } finally {
      setItem.mockRestore()
    }
  })

  it('重复/并发同类点击不产生重复写盘', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    try {
      useUpdateSettings.getState().setAutoCheck(false)
      useUpdateSettings.getState().setAutoCheck(false)
      expect(setItem).toHaveBeenCalledTimes(1)

      useUpdateSettings.getState().skipVersion('1.2.3')
      useUpdateSettings.getState().skipVersion('1.2.3')
      useUpdateSettings.getState().skipVersion('1.2.3')
      expect(setItem).toHaveBeenCalledTimes(2)

      useUpdateSettings.getState().clearSkippedVersion()
      useUpdateSettings.getState().clearSkippedVersion()
      expect(setItem).toHaveBeenCalledTimes(3)
      expect(stored()).toEqual({ autoCheck: false, skippedVersion: null })
    } finally {
      setItem.mockRestore()
    }
  })

  it('跳过版本跨会话读取：新读盘结果与写盘一致', () => {
    useUpdateSettings.getState().setAutoCheck(false)
    useUpdateSettings.getState().skipVersion('2.0.0')
    // 模拟重启：直接按持久化载荷读取（store 初始值与 readUpdateSettings 同源）。
    expect(readUpdateSettings()).toEqual({
      autoCheck: false,
      skippedVersion: '2.0.0',
    })
    expect(stored()).toEqual({ autoCheck: false, skippedVersion: '2.0.0' })
  })
})
