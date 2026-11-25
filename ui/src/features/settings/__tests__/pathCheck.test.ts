//! 下载目录绝对路径前端检查（F5 Task 5-1b）。
//!
//! 契约（task-5-settings-direction §3.2 下载）：
//! - Windows 接受盘符（`D:\` / `D:/`）与 UNC（`\\服务器\共享`）；
//! - 非 Windows 接受 `/` 开头；
//! - 相对路径、盘符相对路径、设备路径（`\\?\` / `\\.\`）一律拒绝；
//! - 本检查只判形态，存在性/目录/可写性由后端探测命令负责。

import { describe, expect, it } from 'vitest'
import { detectPathPlatform, isAbsoluteDirectoryPath } from '../pathCheck'

describe('detectPathPlatform', () => {
  it('Windows 用户代理识别为 windows，其余为 posix', () => {
    expect(
      detectPathPlatform(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      ),
    ).toBe('windows')
    expect(
      detectPathPlatform('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'),
    ).toBe('posix')
    expect(detectPathPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X)')).toBe(
      'posix',
    )
  })
})

describe('Windows 绝对路径', () => {
  it('接受盘符与 UNC 根路径', () => {
    for (const path of [
      'D:\\目录',
      'D:/目录',
      'C:\\',
      '\\\\服务器\\共享',
      '\\\\server\\share\\dir',
    ]) {
      expect(isAbsoluteDirectoryPath(path, 'windows')).toBe(true)
    }
  })

  it('拒绝相对路径、盘符相对路径与设备路径', () => {
    for (const path of [
      '',
      '   ',
      'relative\\dir',
      'D:dir',
      'D:',
      '\\dir',
      '\\\\server',
      '\\\\?\\C:\\temp',
      '\\\\.\\C:\\temp',
      '/posix/dir',
    ]) {
      expect(isAbsoluteDirectoryPath(path, 'windows')).toBe(false)
    }
  })
})

describe('POSIX 绝对路径', () => {
  it('接受 / 开头的路径', () => {
    for (const path of ['/', '/home/user', '/home/user/下载']) {
      expect(isAbsoluteDirectoryPath(path, 'posix')).toBe(true)
    }
  })

  it('拒绝相对路径与 Windows 形式', () => {
    for (const path of ['', '   ', 'relative/dir', '~/dir', 'D:\\目录', '\\\\server\\share']) {
      expect(isAbsoluteDirectoryPath(path, 'posix')).toBe(false)
    }
  })
})
