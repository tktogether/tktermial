//! 启动自动检查测试（Task 4，TDD）。
//!
//! 契约：
//! - 解锁后的主界面挂载 `UpdateAutoCheck`，5 秒后读取
//!   `readUpdateSettings().autoCheck`，为真且 store 仍为 idle 时
//!   `check(false)`；
//! - 只调度一次；autoCheck=false 不检查；store 非 idle 不重复检查；
//! - 卸载清定时器；
//! - App 锁定态不挂载/不调度，解锁后挂载。

import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import UpdateAutoCheck, {
  UPDATE_AUTO_CHECK_DELAY_MS,
} from '../UpdateAutoCheck'
import { useUpdateStore } from '../updateStore'
import {
  UPDATE_SETTINGS_STORAGE_KEY,
  useUpdateSettings,
} from '../updateSettings'
import type { PendingUpdate } from '../updateClient'
import { useWorkspace } from '../../../stores/workspace'
import App from '../../../App'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import '../../../i18n'

const checkForUpdateMock = vi.hoisted(() => vi.fn())

vi.mock('../updateClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../updateClient')>()
  return { ...actual, checkForUpdate: checkForUpdateMock }
})
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn().mockResolvedValue('C:\\Users\\me\\Downloads'),
  homeDir: vi.fn().mockResolvedValue('/home/user'),
}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    attachCustomKeyEventHandler = vi.fn()
    hasSelection = vi.fn().mockReturnValue(false)
    getSelection = vi.fn().mockReturnValue('')
    clearSelection = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss = vi.fn()
    dispose = vi.fn()
  },
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)
const downloadDirMock = vi.mocked(downloadDir)
const getVersionMock = vi.mocked(getVersion)

function makePending(): PendingUpdate {
  return {
    version: '1.4.0',
    notes: null,
    date: null,
    download: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
}

function installAppBackend(vaultStatus: 'locked' | 'unlocked'): void {
  invokeMock.mockImplementation(async (command: string) => {
    switch (command) {
      case 'vault_status':
        return { status: vaultStatus }
      case 'bookmarks_list':
      case 'groups_list':
      case 'credentials_list':
      case 'known_hosts_list':
      case 'transfer_list':
        return []
      case 'shell_probe':
        return 'pwsh'
      default:
        return undefined
    }
  })
}

beforeEach(() => {
  checkForUpdateMock.mockReset()
  checkForUpdateMock.mockResolvedValue(null)
  window.localStorage.clear()
  useUpdateSettings.setState({ autoCheck: true, skippedVersion: null })
  act(() => {
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
    useWorkspace.setState({ tabs: [], activeTabId: null })
  })
  invokeMock.mockReset()
  listenMock.mockReset()
  listenMock.mockImplementation((async () => () => {}) as never)
  downloadDirMock.mockReset()
  downloadDirMock.mockResolvedValue('C:\\Users\\me\\Downloads')
  getVersionMock.mockReset()
  getVersionMock.mockResolvedValue('0.1.0')
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  window.localStorage.clear()
})

describe('UpdateAutoCheck 定时', () => {
  it('5 秒后自动检查一次（manual=false），之前不触发', async () => {
    vi.useFakeTimers()
    render(<UpdateAutoCheck />)
    expect(UPDATE_AUTO_CHECK_DELAY_MS).toBe(5000)
    expect(checkForUpdateMock).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(UPDATE_AUTO_CHECK_DELAY_MS - 1)
    })
    expect(checkForUpdateMock).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(1)
      await Promise.resolve()
    })
    expect(checkForUpdateMock).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().manual).toBe(false)
    expect(useUpdateStore.getState().phase).toBe('up-to-date')
  })

  it('autoCheck=false 不检查', async () => {
    vi.useFakeTimers()
    useUpdateSettings.setState({ autoCheck: false })
    window.localStorage.setItem(
      UPDATE_SETTINGS_STORAGE_KEY,
      JSON.stringify({ autoCheck: false, skippedVersion: null }),
    )
    render(<UpdateAutoCheck />)
    await act(async () => {
      vi.advanceTimersByTime(UPDATE_AUTO_CHECK_DELAY_MS * 3)
      await Promise.resolve()
    })
    expect(checkForUpdateMock).not.toHaveBeenCalled()
    expect(useUpdateStore.getState().phase).toBe('idle')
  })

  it('在 5 秒时读取最新持久化值', async () => {
    vi.useFakeTimers()
    useUpdateSettings.setState({ autoCheck: true })
    window.localStorage.setItem(
      UPDATE_SETTINGS_STORAGE_KEY,
      JSON.stringify({ autoCheck: false, skippedVersion: null }),
    )
    render(<UpdateAutoCheck />)
    await act(async () => {
      vi.advanceTimersByTime(UPDATE_AUTO_CHECK_DELAY_MS)
      await Promise.resolve()
    })
    expect(checkForUpdateMock).not.toHaveBeenCalled()
  })

  it('store 非 idle 时不重复触发', async () => {
    vi.useFakeTimers()
    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: makePending(),
        promptOpen: false,
      })
    })
    render(<UpdateAutoCheck />)
    await act(async () => {
      vi.advanceTimersByTime(UPDATE_AUTO_CHECK_DELAY_MS)
      await Promise.resolve()
    })
    expect(checkForUpdateMock).not.toHaveBeenCalled()
  })

  it('只调度一次，触发后不重复', async () => {
    vi.useFakeTimers()
    render(<UpdateAutoCheck />)
    await act(async () => {
      vi.advanceTimersByTime(UPDATE_AUTO_CHECK_DELAY_MS)
      await Promise.resolve()
    })
    await act(async () => {
      vi.advanceTimersByTime(UPDATE_AUTO_CHECK_DELAY_MS * 4)
      await Promise.resolve()
    })
    expect(checkForUpdateMock).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('卸载清定时器，不再检查', async () => {
    vi.useFakeTimers()
    const { unmount } = render(<UpdateAutoCheck />)
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => {
      vi.advanceTimersByTime(UPDATE_AUTO_CHECK_DELAY_MS)
      await Promise.resolve()
    })
    expect(checkForUpdateMock).not.toHaveBeenCalled()
  })
})

describe('App 挂载分支', () => {
  it('凭证库锁定时不调度自动检查', async () => {
    vi.useRealTimers()
    installAppBackend('locked')
    const timeoutSpy = vi.spyOn(window, 'setTimeout')
    render(<App />)
    expect(await screen.findByText('解锁凭证库')).toBeTruthy()
    expect(
      timeoutSpy.mock.calls.some((call) => call[1] === UPDATE_AUTO_CHECK_DELAY_MS),
    ).toBe(false)
    expect(checkForUpdateMock).not.toHaveBeenCalled()
  })

  it('解锁后挂载并调度一次 5 秒检查', async () => {
    vi.useRealTimers()
    installAppBackend('unlocked')
    const timeoutSpy = vi.spyOn(window, 'setTimeout')
    const autoCheckTimers = (): unknown[][] =>
      timeoutSpy.mock.calls.filter(
        (call) => call[1] === UPDATE_AUTO_CHECK_DELAY_MS,
      )
    render(<App />)
    expect(await screen.findByRole('button', { name: '设置' })).toBeTruthy()
    // 主界面元素先于 UpdateAutoCheck 的被动 effect 提交可见：findByRole
    // 通过时 5 秒定时器可能尚未登记（重负载下 effect 刷新更晚）。等待
    // “恰好一次 5000ms 调度”这一具体副作用，而不是在渲染瞬间读 spy。
    await waitFor(() => expect(autoCheckTimers()).toHaveLength(1))
    // 再冲刷一轮 effect/微任务，确认没有第二次挂载造成重复调度。
    await act(async () => {})
    expect(autoCheckTimers()).toHaveLength(1)
  })
})
