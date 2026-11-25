//! 下载设置 store 测试（F5 Task 5-1a）。
//!
//! 契约：
//! - 键固定为 `tk-download-settings`，值 `{downloadDir: string | null}`；
//! - `null` 表示跟随系统下载目录；空串/纯空白归一为 `null`；
//! - 非字符串/坏 JSON/非对象载荷回退 `null`，不做平台绝对路径判断；
//! - setter 保留原字符串其余内容（仅去首尾空白），写盘失败静默但内存生效；
//! - `resolveSystemDownloadDir()` 经 `@tauri-apps/api/path` 的 `downloadDir()`，
//!   空值/异常返回 `null`。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadDir } from '@tauri-apps/api/path'
import {
  DEFAULT_DOWNLOAD_SETTINGS,
  DOWNLOAD_SETTINGS_STORAGE_KEY,
  resolveSystemDownloadDir,
  useDownloadSettingsStore,
} from '../downloadSettings'

vi.mock('@tauri-apps/api/path', () => ({ downloadDir: vi.fn() }))

const downloadDirMock = vi.mocked(downloadDir)

function seed(raw: string | null): void {
  if (raw === null) {
    window.localStorage.removeItem(DOWNLOAD_SETTINGS_STORAGE_KEY)
  } else {
    window.localStorage.setItem(DOWNLOAD_SETTINGS_STORAGE_KEY, raw)
  }
}

function stored(): unknown {
  const raw = window.localStorage.getItem(DOWNLOAD_SETTINGS_STORAGE_KEY)
  return raw === null ? null : JSON.parse(raw)
}

beforeEach(() => {
  window.localStorage.clear()
  useDownloadSettingsStore.setState({ settings: { ...DEFAULT_DOWNLOAD_SETTINGS } })
  downloadDirMock.mockReset()
})

describe('持久化键与默认值', () => {
  it('键名固定为 tk-download-settings，默认 null（系统下载目录）', () => {
    expect(DOWNLOAD_SETTINGS_STORAGE_KEY).toBe('tk-download-settings')
    expect(DEFAULT_DOWNLOAD_SETTINGS).toEqual({ downloadDir: null })
  })

  it('无持久化值时 load() 得到 null', () => {
    seed(null)
    useDownloadSettingsStore.getState().load()
    expect(useDownloadSettingsStore.getState().settings).toEqual({ downloadDir: null })
  })
})

describe('恢复与损坏回退', () => {
  it('恢复合法自定义目录（保留原字符串）', () => {
    seed(JSON.stringify({ downloadDir: 'D:\\下载' }))
    useDownloadSettingsStore.getState().load()
    expect(useDownloadSettingsStore.getState().settings).toEqual({
      downloadDir: 'D:\\下载',
    })
  })

  it('持久化空串/纯空白归一 null', () => {
    for (const downloadDirValue of ['', '   ', '\t\n']) {
      seed(JSON.stringify({ downloadDir: downloadDirValue }))
      useDownloadSettingsStore.getState().load()
      expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
    }
  })

  it('坏 JSON / 非对象载荷回退 null', () => {
    for (const raw of ['{bad', 'null', '[]', '"D:/x"', '42']) {
      seed(raw)
      useDownloadSettingsStore.getState().load()
      expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
    }
  })

  it('字段非字符串回退 null', () => {
    for (const downloadDirValue of [42, true, null, { path: 'D:/x' }, ['D:/x']]) {
      seed(JSON.stringify({ downloadDir: downloadDirValue }))
      useDownloadSettingsStore.getState().load()
      expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
    }
  })
})

describe('setDownloadDir', () => {
  it('保存自定义目录：首尾空白去除、其余原样保留并写盘', () => {
    useDownloadSettingsStore.getState().setDownloadDir('  D:\\项目 文件  ')
    expect(useDownloadSettingsStore.getState().settings).toEqual({
      downloadDir: 'D:\\项目 文件',
    })
    expect(stored()).toEqual({ downloadDir: 'D:\\项目 文件' })
  })

  it('空串/纯空白归一 null 并写盘', () => {
    useDownloadSettingsStore.getState().setDownloadDir('D:\\下载')
    useDownloadSettingsStore.getState().setDownloadDir('   ')
    expect(useDownloadSettingsStore.getState().settings).toEqual({ downloadDir: null })
    expect(stored()).toEqual({ downloadDir: null })
  })

  it('非字符串输入归一 null', () => {
    useDownloadSettingsStore.getState().setDownloadDir('D:\\下载')
    useDownloadSettingsStore
      .getState()
      .setDownloadDir(42 as unknown as string)
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
  })

  it('相对路径不做平台判断，原样保存（平台校验留给 UI 与后端）', () => {
    useDownloadSettingsStore.getState().setDownloadDir('relative/dir')
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBe('relative/dir')
    expect(stored()).toEqual({ downloadDir: 'relative/dir' })
  })

  it('相同值重复设置不产生新对象、不重复写盘', () => {
    useDownloadSettingsStore.getState().setDownloadDir('D:\\下载')
    const before = useDownloadSettingsStore.getState().settings
    const setItem = vi.spyOn(window.localStorage, 'setItem')
    useDownloadSettingsStore.getState().setDownloadDir(' D:\\下载 ')
    expect(useDownloadSettingsStore.getState().settings).toBe(before)
    expect(setItem).not.toHaveBeenCalled()
    setItem.mockRestore()
  })

  it('写盘失败静默但内存生效', () => {
    const setItem = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded')
    })
    try {
      useDownloadSettingsStore.getState().setDownloadDir('D:\\受限')
      expect(useDownloadSettingsStore.getState().settings.downloadDir).toBe('D:\\受限')
    } finally {
      setItem.mockRestore()
    }
  })
})

describe('resolveSystemDownloadDir', () => {
  it('返回系统下载目录并去除首尾空白', async () => {
    downloadDirMock.mockResolvedValue(' C:\\Users\\me\\Downloads ')
    await expect(resolveSystemDownloadDir()).resolves.toBe('C:\\Users\\me\\Downloads')
    // 5-1b minor：解析结果只用于展示，不得把系统路径写入设置 store。
    expect(useDownloadSettingsStore.getState().settings).toEqual({ downloadDir: null })
  })

  it('空串/纯空白返回 null', async () => {
    downloadDirMock.mockResolvedValue('   ')
    await expect(resolveSystemDownloadDir()).resolves.toBeNull()
    downloadDirMock.mockResolvedValue('')
    await expect(resolveSystemDownloadDir()).resolves.toBeNull()
  })

  it('解析异常返回 null', async () => {
    downloadDirMock.mockRejectedValue(new Error('path plugin unavailable'))
    await expect(resolveSystemDownloadDir()).resolves.toBeNull()
  })

  it('非字符串返回值返回 null', async () => {
    downloadDirMock.mockResolvedValue(undefined as unknown as string)
    await expect(resolveSystemDownloadDir()).resolves.toBeNull()
  })
})