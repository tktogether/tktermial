//! 更新状态 store 测试（Task 3）。
//!
//! 契约：
//! - `check(false)` 遇到已跳过版本仍保持 `phase='available'`，但不弹提示；
//! - `check(true)` 忽略跳过，始终弹提示；
//! - 自动检查失败静默（`promptOpen=false`），手动失败弹提示；
//! - 检查/下载/安装期间并发 `check()` 或 `downloadAndInstall()` 为 no-op；
//! - `downloadAndInstall()` 先 download 累积进度，再安装；失败保留 `info`
//!   供重试；安装阶段不可关闭；
//! - `dismiss`/`skip` 释放未安装的 `PendingUpdate`；安装成功后不调用
//!   `close`。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useUpdateSettings } from '../updateSettings'
import {
  UpdateClientError,
  type PendingUpdate,
  type UpdateProgress,
} from '../updateClient'
import { useUpdateStore } from '../updateStore'

const checkForUpdateMock = vi.hoisted(() => vi.fn())

vi.mock('../updateClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../updateClient')>()
  return { ...actual, checkForUpdate: checkForUpdateMock }
})

interface PendingFixture {
  info: PendingUpdate
  download: ReturnType<typeof vi.fn>
  install: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

function makePendingUpdate(version = '1.2.3'): PendingFixture {
  const download = vi.fn(
    async (onProgress: (progress: UpdateProgress) => void) => {
      onProgress({ received: 40, total: 100 })
      onProgress({ received: 100, total: 100 })
    },
  )
  const install = vi.fn(async () => {})
  const close = vi.fn(async () => {})
  const info: PendingUpdate = {
    version,
    notes: null,
    date: null,
    download,
    install,
    close,
  }
  return { info, download, install, close }
}

function resetStore(): void {
  useUpdateStore.setState({
    phase: 'idle',
    info: null,
    progress: null,
    error: null,
    lastCheckedAt: null,
    lastResult: null,
    manual: false,
    promptOpen: false,
  })
}

beforeEach(() => {
  checkForUpdateMock.mockReset()
  window.localStorage.clear()
  useUpdateSettings.setState({ autoCheck: true, skippedVersion: null })
  resetStore()
})

describe('check：自动与手动', () => {
  it('自动检查无更新 → up-to-date，记录检查时间且不弹提示', async () => {
    checkForUpdateMock.mockResolvedValue(null)
    await useUpdateStore.getState().check(false)

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('up-to-date')
    expect(state.info).toBeNull()
    expect(state.progress).toBeNull()
    expect(state.error).toBeNull()
    expect(state.manual).toBe(false)
    expect(state.promptOpen).toBe(false)
    expect(state.lastCheckedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('自动检查有更新 → available，打开提示', async () => {
    const { info } = makePendingUpdate('1.4.0')
    checkForUpdateMock.mockResolvedValue(info)

    await useUpdateStore.getState().check(false)

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('available')
    expect(state.info).toBe(info)
    expect(state.manual).toBe(false)
    expect(state.promptOpen).toBe(true)
    expect(state.error).toBeNull()
  })

  it('自动检查命中跳过版本 → 仍 available，但不打开提示', async () => {
    const { info, close } = makePendingUpdate('1.2.3')
    useUpdateSettings.getState().skipVersion('1.2.3')
    checkForUpdateMock.mockResolvedValue(info)

    await useUpdateStore.getState().check(false)

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('available')
    expect(state.info).toBe(info)
    expect(state.promptOpen).toBe(false)
    expect(close).not.toHaveBeenCalled()
  })

  it('手动检查忽略跳过版本并打开提示', async () => {
    const { info } = makePendingUpdate('1.2.3')
    useUpdateSettings.getState().skipVersion('1.2.3')
    checkForUpdateMock.mockResolvedValue(info)

    await useUpdateStore.getState().check(true)

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('available')
    expect(state.info).toBe(info)
    expect(state.manual).toBe(true)
    expect(state.promptOpen).toBe(true)
  })

  it('手动检查无更新不弹提示', async () => {
    checkForUpdateMock.mockResolvedValue(null)
    await useUpdateStore.getState().check(true)

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('up-to-date')
    expect(state.manual).toBe(true)
    expect(state.promptOpen).toBe(false)
  })
})

describe('check：错误与并发', () => {
  it('自动检查失败静默，错误码来自分类', async () => {
    checkForUpdateMock.mockRejectedValue(
      new UpdateClientError('network request failed', 'network'),
    )

    await useUpdateStore.getState().check(false)

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('error')
    expect(state.error).toEqual({
      code: 'network',
      message: 'network request failed',
    })
    expect(state.promptOpen).toBe(false)
    expect(state.manual).toBe(false)
    expect(state.lastCheckedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('手动检查失败打开提示，未包装错误也按字符串分类', async () => {
    checkForUpdateMock.mockRejectedValue(new Error('status 404'))

    await useUpdateStore.getState().check(true)

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('error')
    expect(state.error).toEqual({ code: 'http', message: 'status 404' })
    expect(state.info).toBeNull()
    expect(state.promptOpen).toBe(true)
    expect(state.manual).toBe(true)
  })

  it('检查挂起后超时 reject → error 并记录时间', async () => {
    let rejectCheck: (reason: unknown) => void = () => {}
    checkForUpdateMock.mockReturnValue(
      new Promise<PendingUpdate | null>((_resolve, reject) => {
        rejectCheck = reject
      }),
    )

    const run = useUpdateStore.getState().check(false)
    expect(useUpdateStore.getState().phase).toBe('checking')

    rejectCheck(new UpdateClientError('update check timed out', 'network'))
    await run

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('error')
    expect(state.error).toEqual({
      code: 'network',
      message: 'update check timed out',
    })
    expect(state.info).toBeNull()
    expect(state.promptOpen).toBe(false)
    expect(state.lastCheckedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('已有 available 后检查失败 → 关闭并清空旧 info', async () => {
    const old = makePendingUpdate('1.2.3')
    checkForUpdateMock.mockResolvedValue(old.info)
    await useUpdateStore.getState().check(false)
    expect(useUpdateStore.getState().info).toBe(old.info)

    checkForUpdateMock.mockRejectedValue(new Error('network error'))
    await useUpdateStore.getState().check(false)

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('error')
    expect(state.info).toBeNull()
    expect(state.error?.code).toBe('network')
    expect(old.close).toHaveBeenCalledTimes(1)
  })

  it('检查进行中再次 check 为 no-op，不改变 manual', async () => {
    let resolveCheck: (value: PendingUpdate | null) => void = () => {}
    checkForUpdateMock.mockReturnValue(
      new Promise<PendingUpdate | null>((resolve) => {
        resolveCheck = resolve
      }),
    )

    const first = useUpdateStore.getState().check(false)
    const second = useUpdateStore.getState().check(true)

    expect(checkForUpdateMock).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().phase).toBe('checking')
    expect(useUpdateStore.getState().manual).toBe(false)

    resolveCheck(null)
    await Promise.all([first, second])
    expect(useUpdateStore.getState().phase).toBe('up-to-date')
  })

  it('重新检查成功时释放旧的未安装更新', async () => {
    const old = makePendingUpdate('1.2.3')
    checkForUpdateMock.mockResolvedValue(old.info)
    await useUpdateStore.getState().check(false)

    const next = makePendingUpdate('1.4.0')
    checkForUpdateMock.mockResolvedValue(next.info)
    await useUpdateStore.getState().check(false)

    expect(old.close).toHaveBeenCalledTimes(1)
    expect(next.close).not.toHaveBeenCalled()
    expect(useUpdateStore.getState().info).toBe(next.info)
  })

  it('download 或 install 阶段 check 为 no-op', async () => {
    const fixture = makePendingUpdate()
    for (const phase of ['downloading', 'installing'] as const) {
      useUpdateStore.setState({
        phase,
        info: fixture.info,
        progress: { received: 1, total: 2 },
        promptOpen: true,
      })
      await useUpdateStore.getState().check(false)
      expect(checkForUpdateMock).not.toHaveBeenCalled()
      const state = useUpdateStore.getState()
      expect(state.phase).toBe(phase)
      expect(state.info).toBe(fixture.info)
      expect(fixture.close).not.toHaveBeenCalled()
    }
  })
})

describe('downloadAndInstall', () => {
  it('先下载、再安装；下载期间累积进度，安装期间不可关闭', async () => {
    const fixture = makePendingUpdate()
    let resolveDownload: () => void = () => {}
    let emitProgress: (progress: UpdateProgress) => void = () => {}
    fixture.download.mockImplementation(
      (onProgress: (progress: UpdateProgress) => void) =>
        new Promise<void>((resolve) => {
          emitProgress = onProgress
          resolveDownload = resolve
        }),
    )
    let resolveInstall: () => void = () => {}
    fixture.install.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveInstall = resolve
        }),
    )
    checkForUpdateMock.mockResolvedValue(fixture.info)
    await useUpdateStore.getState().check(false)

    const run = useUpdateStore.getState().downloadAndInstall()
    expect(useUpdateStore.getState().phase).toBe('downloading')
    expect(useUpdateStore.getState().progress).toEqual({
      received: 0,
      total: null,
    })

    emitProgress({ received: 40, total: 100 })
    emitProgress({ received: 100, total: 100 })
    resolveDownload()

    await vi.waitFor(() => {
      expect(useUpdateStore.getState().phase).toBe('installing')
    })
    expect(fixture.install).toHaveBeenCalledTimes(1)
    expect(fixture.install.mock.invocationCallOrder[0]).toBeGreaterThan(
      fixture.download.mock.invocationCallOrder[0],
    )
    expect(useUpdateStore.getState().progress).toEqual({
      received: 100,
      total: 100,
    })

    useUpdateStore.getState().dismiss()
    useUpdateStore.getState().skip()
    expect(fixture.close).not.toHaveBeenCalled()
    expect(useUpdateStore.getState().phase).toBe('installing')

    resolveInstall()
    await run

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('idle')
    expect(state.info).toBeNull()
    expect(state.progress).toBeNull()
    expect(state.promptOpen).toBe(false)
    expect(fixture.close).not.toHaveBeenCalled()
  })

  it('下载期间重复调用为 no-op', async () => {
    const fixture = makePendingUpdate()
    let resolveDownload: () => void = () => {}
    fixture.download.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveDownload = resolve
        }),
    )
    checkForUpdateMock.mockResolvedValue(fixture.info)
    await useUpdateStore.getState().check(false)

    const run = useUpdateStore.getState().downloadAndInstall()
    expect(useUpdateStore.getState().phase).toBe('downloading')
    await useUpdateStore.getState().downloadAndInstall()
    expect(fixture.download).toHaveBeenCalledTimes(1)
    expect(fixture.install).not.toHaveBeenCalled()

    resolveDownload()
    await run
    expect(fixture.install).toHaveBeenCalledTimes(1)
  })

  it('下载失败进入 error、保留 info 供重试、打开提示且不安装', async () => {
    const fixture = makePendingUpdate()
    fixture.download.mockRejectedValueOnce(
      new UpdateClientError('download failed', 'http'),
    )
    checkForUpdateMock.mockResolvedValue(fixture.info)
    await useUpdateStore.getState().check(false)

    await useUpdateStore.getState().downloadAndInstall()

    let state = useUpdateStore.getState()
    expect(state.phase).toBe('error')
    expect(state.error).toEqual({ code: 'http', message: 'download failed' })
    expect(state.info).toBe(fixture.info)
    expect(state.promptOpen).toBe(true)
    expect(fixture.install).not.toHaveBeenCalled()
    expect(fixture.close).not.toHaveBeenCalled()

    await useUpdateStore.getState().downloadAndInstall()
    state = useUpdateStore.getState()
    expect(state.phase).toBe('idle')
    expect(fixture.install).toHaveBeenCalledTimes(1)
  })

  it('安装失败进入 error、保留 info 供重试且不 relaunch 至成功', async () => {
    const fixture = makePendingUpdate()
    fixture.install.mockRejectedValueOnce(
      new Error('failed to install update: permission denied'),
    )
    checkForUpdateMock.mockResolvedValue(fixture.info)
    await useUpdateStore.getState().check(false)

    await useUpdateStore.getState().downloadAndInstall()

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('error')
    expect(state.error).toEqual({
      code: 'io',
      message: 'failed to install update: permission denied',
    })
    expect(state.info).toBe(fixture.info)
    expect(fixture.close).not.toHaveBeenCalled()
  })

  it('无可用更新或安装中调用下载为 no-op', async () => {
    checkForUpdateMock.mockResolvedValue(null)
    await useUpdateStore.getState().check(false)
    await useUpdateStore.getState().downloadAndInstall()
    expect(useUpdateStore.getState().phase).toBe('up-to-date')
  })
})

describe('dismiss 与 skip', () => {
  it('dismiss 释放未安装的更新并回到 idle', async () => {
    const fixture = makePendingUpdate()
    checkForUpdateMock.mockResolvedValue(fixture.info)
    await useUpdateStore.getState().check(false)

    useUpdateStore.getState().dismiss()

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('idle')
    expect(state.info).toBeNull()
    expect(state.progress).toBeNull()
    expect(state.error).toBeNull()
    expect(state.promptOpen).toBe(false)
    expect(fixture.close).toHaveBeenCalledTimes(1)
  })

  it('下载中 dismiss 不改变 phase、不释放资源', async () => {
    const fixture = makePendingUpdate()
    let resolveDownload: () => void = () => {}
    fixture.download.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveDownload = resolve
        }),
    )
    checkForUpdateMock.mockResolvedValue(fixture.info)
    await useUpdateStore.getState().check(false)

    const run = useUpdateStore.getState().downloadAndInstall()
    expect(useUpdateStore.getState().phase).toBe('downloading')

    useUpdateStore.getState().dismiss()

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('downloading')
    expect(state.info).toBe(fixture.info)
    expect(state.promptOpen).toBe(true)
    expect(fixture.close).not.toHaveBeenCalled()

    resolveDownload()
    await run
  })

  it('dismiss 可清除无 info 的检查错误提示', async () => {
    checkForUpdateMock.mockRejectedValue(new Error('network error'))
    await useUpdateStore.getState().check(true)

    useUpdateStore.getState().dismiss()

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('idle')
    expect(state.error).toBeNull()
    expect(state.promptOpen).toBe(false)
  })

  it('close() reject 被静默，dismiss 仍完成状态复位', async () => {
    const fixture = makePendingUpdate()
    fixture.close.mockRejectedValue(new Error('close failed'))
    checkForUpdateMock.mockResolvedValue(fixture.info)
    await useUpdateStore.getState().check(false)

    expect(() => useUpdateStore.getState().dismiss()).not.toThrow()
    expect(fixture.close).toHaveBeenCalledTimes(1)

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('idle')
    expect(state.info).toBeNull()
    expect(state.error).toBeNull()
    // 让 close 的 reject 走完 catch，避免测试结束时留下未处理拒绝。
    await Promise.resolve()
  })

  it('skip 持久化跳过版本、释放更新并回到 idle', async () => {
    const fixture = makePendingUpdate('2.0.0')
    checkForUpdateMock.mockResolvedValue(fixture.info)
    await useUpdateStore.getState().check(false)

    useUpdateStore.getState().skip()

    const state = useUpdateStore.getState()
    expect(state.phase).toBe('idle')
    expect(state.info).toBeNull()
    expect(state.promptOpen).toBe(false)
    expect(fixture.close).toHaveBeenCalledTimes(1)
    expect(useUpdateSettings.getState().skippedVersion).toBe('2.0.0')
    expect(
      JSON.parse(
        window.localStorage.getItem('tk-update-settings') ?? 'null',
      ),
    ).toEqual({ autoCheck: true, skippedVersion: '2.0.0' })
  })

  it('非 available 状态 skip 为 no-op', async () => {
    useUpdateStore.getState().skip()
    expect(useUpdateSettings.getState().skippedVersion).toBeNull()
    expect(useUpdateStore.getState().phase).toBe('idle')
  })
})

describe('lastResult：最近检查结果', () => {
  it('有更新 → available + version；dismiss 后保留', async () => {
    const fixture = makePendingUpdate('1.4.0')
    checkForUpdateMock.mockResolvedValue(fixture.info)
    await useUpdateStore.getState().check(false)

    expect(useUpdateStore.getState().lastResult).toEqual({
      status: 'available',
      version: '1.4.0',
    })

    useUpdateStore.getState().dismiss()

    expect(useUpdateStore.getState().phase).toBe('idle')
    expect(useUpdateStore.getState().lastResult).toEqual({
      status: 'available',
      version: '1.4.0',
    })
    expect(useUpdateStore.getState().lastCheckedAt).not.toBeNull()
  })

  it('无更新 → up-to-date；dismiss 后保留', async () => {
    checkForUpdateMock.mockResolvedValue(null)
    await useUpdateStore.getState().check(false)

    expect(useUpdateStore.getState().lastResult).toEqual({
      status: 'up-to-date',
    })
    useUpdateStore.getState().dismiss()
    expect(useUpdateStore.getState().lastResult).toEqual({
      status: 'up-to-date',
    })
  })

  it('检查失败 → error + code；dismiss 后保留', async () => {
    checkForUpdateMock.mockRejectedValue(
      new UpdateClientError('network request failed', 'network'),
    )
    await useUpdateStore.getState().check(true)

    expect(useUpdateStore.getState().lastResult).toEqual({
      status: 'error',
      code: 'network',
    })
    useUpdateStore.getState().dismiss()
    expect(useUpdateStore.getState().phase).toBe('idle')
    expect(useUpdateStore.getState().error).toBeNull()
    expect(useUpdateStore.getState().lastResult).toEqual({
      status: 'error',
      code: 'network',
    })
  })
})
