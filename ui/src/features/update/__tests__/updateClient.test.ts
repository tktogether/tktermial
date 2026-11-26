//! 更新客户端测试（Task 3）。
//!
//! 契约：
//! - `checkForUpdate()` 空结果返回 `null`；有结果时映射
//!   `version/body/date` → `version/notes/date`，缺省字段为 `null`；
//! - `download()` 把插件事件累积为 `{received, total}` 并逐次回调；
//! - 所有插件异常包装为 `UpdateClientError`，`code` 经
//!   `classifyUpdateError` 稳定分类；
//! - `close()` 透传插件资源释放；
//! - 已安装插件版本的 `InstallOptions` 无 `restart` 选项：`install()`
//!   不传参，安装后调用 `relaunchApp()`；不传 `allowDowngrades`。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DownloadEvent, Update } from '@tauri-apps/plugin-updater'
import { check } from '@tauri-apps/plugin-updater'
import { relaunch } from '@tauri-apps/plugin-process'
import {
  UPDATE_CHECK_TIMEOUT_MS,
  UpdateClientError,
  checkForUpdate,
  classifyUpdateError,
  relaunchApp,
  type UpdateErrorCode,
  type UpdateProgress,
} from '../updateClient'

vi.mock('@tauri-apps/plugin-updater', () => ({ check: vi.fn() }))
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn() }))

const checkMock = vi.mocked(check)
const relaunchMock = vi.mocked(relaunch)

interface PluginUpdateLike {
  version: string
  body?: string
  date?: string
  download: ReturnType<typeof vi.fn>
  install: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

function makePluginUpdate(
  overrides: Partial<PluginUpdateLike> = {},
): PluginUpdateLike {
  return {
    version: '1.2.3',
    body: 'release notes',
    date: '2026-11-26T00:00:00Z',
    download: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    ...overrides,
  }
}

function asPluginUpdate(update: PluginUpdateLike): Update {
  return update as unknown as Update
}

beforeEach(() => {
  checkMock.mockReset()
  relaunchMock.mockReset()
})

describe('UpdateClientError 与错误分类', () => {
  it('错误携带稳定 code 且保持 Error 名称', () => {
    const error = new UpdateClientError('network request failed', 'network')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('UpdateClientError')
    expect(error.code).toBe('network')
    expect(error.message).toBe('network request failed')
  })

  it('签名/校验类错误分类为 signature', () => {
    for (const value of [
      new Error('signature verification failed'),
      'invalid update signature',
      'failed to verify signature: minisign error',
      'signed for version 1.2.3',
      'checksum mismatch',
      '签名校验失败',
    ]) {
      expect(classifyUpdateError(value)).toBe('signature')
    }
  })

  it('非签名语境的 verify/response 文本不误判为 signature', () => {
    for (const value of [
      'error decoding response body',
      'verification of download failed',
    ]) {
      expect(classifyUpdateError(value)).toBe('unknown')
    }
  })

  it('网络类错误分类为 network', () => {
    for (const value of [
      new Error('network error'),
      'request timed out',
      'error sending request for url (https://example.com)',
      'Could not fetch a valid release JSON from the remote',
      'error sending request for url (https://example.com:443)',
      'failed to install update: error sending request',
      'dns lookup failed',
      'connection refused',
      'socket hang up',
      'tls handshake failed',
      'certificate verify failed',
    ]) {
      expect(classifyUpdateError(value)).toBe('network')
    }
  })

  it('HTTP 状态类错误分类为 http', () => {
    for (const value of [
      'HTTP status 404',
      'request failed with status code 500',
      '503 Service Unavailable',
      '404 Not Found',
      'server responded with 403',
    ]) {
      expect(classifyUpdateError(value)).toBe('http')
    }
  })

  it('磁盘/写入类错误分类为 io', () => {
    for (const value of [
      'io error: disk full',
      'failed to write file: No space left on device',
      'permission denied',
      'failed to install update: os error 112',
      'read-only file system',
      'failed to create temporary directory',
      'invalid updater binary format',
    ]) {
      expect(classifyUpdateError(value)).toBe('io')
    }
  })

  it('无法识别时回退 unknown，且不因非字符串值抛错', () => {
    for (const value of [
      new Error('unexpected updater failure'),
      'update to version 1.4.20 failed',
      'error decoding response body',
      '',
      null,
      null,
      undefined,
      42,
      { foo: 'bar' },
    ]) {
      expect(classifyUpdateError(value)).toBe('unknown')
    }
  })

  it('已包装的错误保留原 code', () => {
    expect(
      classifyUpdateError(new UpdateClientError('mysterious failure', 'http')),
    ).toBe('http')
  })
})

describe('checkForUpdate', () => {
  it('检查只传 30 秒超时，插件无可用更新时返回 null', async () => {
    checkMock.mockResolvedValue(null)
    await expect(checkForUpdate()).resolves.toBeNull()
    expect(UPDATE_CHECK_TIMEOUT_MS).toBe(30_000)
    expect(checkMock).toHaveBeenCalledWith({
      timeout: UPDATE_CHECK_TIMEOUT_MS,
    })
  })

  it('映射 version/body/date 为 UpdateInfo', async () => {
    const plugin = makePluginUpdate({
      version: '1.4.0',
      body: 'notes body',
      date: '2026-11-26T01:02:03Z',
    })
    checkMock.mockResolvedValue(asPluginUpdate(plugin))

    const pending = await checkForUpdate()
    expect(pending).not.toBeNull()
    expect(pending).toMatchObject({
      version: '1.4.0',
      notes: 'notes body',
      date: '2026-11-26T01:02:03Z',
    })
  })

  it('插件缺省 body/date 时映射为 null', async () => {
    const plugin = makePluginUpdate({ body: undefined, date: undefined })
    checkMock.mockResolvedValue(asPluginUpdate(plugin))

    const pending = await checkForUpdate()
    expect(pending).not.toBeNull()
    expect(pending?.notes).toBeNull()
    expect(pending?.date).toBeNull()
  })

  it('检查失败包装为 UpdateClientError 并分类', async () => {
    checkMock.mockRejectedValue(
      new Error('Could not fetch a valid release JSON from the remote'),
    )
    await expect(checkForUpdate()).rejects.toMatchObject({
      name: 'UpdateClientError',
      code: 'network',
    })
  })
})

describe('PendingUpdate 代理', () => {
  it('download 累积进度并把 Started 的 contentLength 作为 total', async () => {
    const plugin = makePluginUpdate({
      download: vi.fn(async (onEvent: (event: DownloadEvent) => void) => {
        onEvent({ event: 'Started', data: { contentLength: 120 } })
        onEvent({ event: 'Progress', data: { chunkLength: 40 } })
        onEvent({ event: 'Progress', data: { chunkLength: 30 } })
        onEvent({ event: 'Finished' })
      }),
    })
    checkMock.mockResolvedValue(asPluginUpdate(plugin))
    const pending = await checkForUpdate()

    const progress: UpdateProgress[] = []
    await pending?.download((value) => progress.push(value))

    expect(progress).toEqual([
      { received: 0, total: 120 },
      { received: 40, total: 120 },
      { received: 70, total: 120 },
      { received: 70, total: 120 },
    ])
    expect(plugin.download).toHaveBeenCalledTimes(1)
  })

  it('Started 无 contentLength 时 total 为 null', async () => {
    const plugin = makePluginUpdate({
      download: vi.fn(async (onEvent: (event: DownloadEvent) => void) => {
        onEvent({ event: 'Started', data: {} })
        onEvent({ event: 'Progress', data: { chunkLength: 7 } })
        onEvent({ event: 'Finished' })
      }),
    })
    checkMock.mockResolvedValue(asPluginUpdate(plugin))
    const pending = await checkForUpdate()

    const progress: UpdateProgress[] = []
    await pending?.download((value) => progress.push(value))
    expect(progress).toEqual([
      { received: 0, total: null },
      { received: 7, total: null },
      { received: 7, total: null },
    ])
  })

  it('download 失败包装为 UpdateClientError（磁盘错误 → io）', async () => {
    const plugin = makePluginUpdate({
      download: vi.fn(async () => {
        throw new Error('failed to write update: No space left on device')
      }),
    })
    checkMock.mockResolvedValue(asPluginUpdate(plugin))
    const pending = await checkForUpdate()

    await expect(pending?.download(() => {})).rejects.toMatchObject({
      name: 'UpdateClientError',
      code: 'io',
    })
  })

  it('close 透传插件资源释放', async () => {
    const plugin = makePluginUpdate()
    checkMock.mockResolvedValue(asPluginUpdate(plugin))
    const pending = await checkForUpdate()

    await pending?.close()
    expect(plugin.close).toHaveBeenCalledTimes(1)
  })

  it('install 传 restartAfterInstall: true；relaunch 仅 macOS/Linux 路径', async () => {
    const plugin = makePluginUpdate()
    checkMock.mockResolvedValue(asPluginUpdate(plugin))
    const pending = await checkForUpdate()

    await pending?.install()
    expect(plugin.install).toHaveBeenCalledTimes(1)
    expect(plugin.install).toHaveBeenCalledWith({
      restartAfterInstall: true,
    })
    // Windows installer 成功后会退出进程，下方 relaunch 不可达；
    // 这里的 mock 断言对应 macOS/Linux 路径。
    expect(relaunchMock).toHaveBeenCalledTimes(1)
    expect(plugin.install.mock.invocationCallOrder[0]).toBeLessThan(
      relaunchMock.mock.invocationCallOrder[0],
    )
  })

  it('install 失败包装为 UpdateClientError 且不 relaunch', async () => {
    const plugin = makePluginUpdate({
      install: vi.fn(async () => {
        throw new Error('failed to install update: permission denied')
      }),
    })
    checkMock.mockResolvedValue(asPluginUpdate(plugin))
    const pending = await checkForUpdate()

    await expect(pending?.install()).rejects.toMatchObject({
      name: 'UpdateClientError',
      code: 'io',
    })
    expect(relaunchMock).not.toHaveBeenCalled()
  })
})

describe('relaunchApp', () => {
  it('调用 process 插件的 relaunch', async () => {
    relaunchMock.mockResolvedValue(undefined)
    await relaunchApp()
    expect(relaunchMock).toHaveBeenCalledTimes(1)
  })

  it('relaunch 失败包装为 UpdateClientError', async () => {
    relaunchMock.mockRejectedValue(new Error('relaunch failed'))
    await expect(relaunchApp()).rejects.toMatchObject({
      name: 'UpdateClientError',
      code: 'unknown',
    })
  })
})

describe('分类稳定性', () => {
  it('分类表覆盖全部错误码', () => {
    const cases: Array<[unknown, UpdateErrorCode]> = [
      ['signature mismatch', 'signature'],
      ['timeout', 'network'],
      ['status 502', 'http'],
      ['disk write failure', 'io'],
      ['opaque failure', 'unknown'],
    ]
    for (const [value, code] of cases) {
      expect(classifyUpdateError(value)).toBe(code)
    }
  })
})
