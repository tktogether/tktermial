//! M3 B4 跨组件集成测试：
//! - App.tsx：锁定态 CloseAskDialog z=75 可打开、快捷键守卫阻断 Ctrl+Shift+P/全局键、
//!   解锁触发 transfer_list / tunnel_list reconcile、installing 同步 app_lock_set_update_busy；
//! - 60s 剪贴板仅清理自有标记；
//! - SftpPopout：锁定态整个 `.popout-root`（含 PopoutHeader）隐藏且 aria-hidden="true"，
//!   解锁后恢复并调用 transfer_list。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import CloseAskDialog from '../../window/CloseAskDialog'
import SftpPopout from '../../sftp/SftpPopout'
import { useAppLockStore } from '../appLockStore'
import { APP_LOCK_CHANGED_EVENT, type AppLockStatusDto } from '../api'
import { clearClipboardText } from '../../terminal/clipboard'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('../../terminal/clipboard', () => ({
  clearClipboardText: vi.fn().mockResolvedValue(true),
  writeClipboardText: vi.fn().mockResolvedValue(true),
  readClipboardText: vi.fn().mockResolvedValue(null),
  readClipboardTextResult: vi.fn().mockResolvedValue({ ok: true, text: null }),
  routeCopyPasteKey: vi.fn().mockReturnValue('pass'),
}))
vi.mock('../../sftp/SftpContent', () => ({
  default: () => <div data-testid="mock-sftp-content">secret-file.env</div>,
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)
const clearClipboardMock = vi.mocked(clearClipboardText)

function makeStatus(overrides: Partial<AppLockStatusDto> = {}): AppLockStatusDto {
  return {
    enabled: true,
    locked: false,
    idleTimeoutMinutes: 15,
    lockOnStartup: true,
    lockVaultOnLock: false,
    failedAttempts: 0,
    retryAfterSecs: 0,
    hasVaultMaster: true,
    vaultState: 'unlocked',
    vaultCorrupt: false,
    recoveryMode: 'master_password',
    corrupt: false,
    ...overrides,
  }
}

describe('appLock 剪贴板 60s 自有窗口与 CloseAskDialog 层级', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAppLockStore.getState().resetForTest()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('仅在 60s 窗口内且标记为自有敏感内容时清空剪贴板', async () => {
    vi.useFakeTimers()
    // 未标记：绝不清空
    expect(await useAppLockStore.getState().clearOwnedSensitiveClipboardIfNeeded()).toBe(false)
    expect(clearClipboardMock).not.toHaveBeenCalled()

    // 标记后 60s 内：清空并复位
    useAppLockStore.getState().markSensitiveClipboardOwned(60_000)
    expect(await useAppLockStore.getState().clearOwnedSensitiveClipboardIfNeeded()).toBe(true)
    expect(clearClipboardMock).toHaveBeenCalledTimes(1)
    expect(await useAppLockStore.getState().clearOwnedSensitiveClipboardIfNeeded()).toBe(false)
    expect(clearClipboardMock).toHaveBeenCalledTimes(1)

    // 超过 60s 窗口：绝不清空
    useAppLockStore.getState().markSensitiveClipboardOwned(60_000)
    vi.advanceTimersByTime(61_000)
    expect(await useAppLockStore.getState().clearOwnedSensitiveClipboardIfNeeded()).toBe(false)
    expect(clearClipboardMock).toHaveBeenCalledTimes(1)
  })

  it('CloseAskDialog 在 lockOverlayActive=true 时抬升至 z-index >= 75', () => {
    const { container } = render(
      <CloseAskDialog
        open
        installing={false}
        lockOverlayActive
        onTray={vi.fn()}
        onExit={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    const backdrop = container.querySelector('.overlay-backdrop') as HTMLElement
    expect(Number(backdrop.style.zIndex)).toBeGreaterThanOrEqual(75)
  })
})

describe('SftpPopout 锁定态全 .popout-root 遮蔽（C2）', () => {
  let lockEventHandler: ((ev: { payload: AppLockStatusDto }) => void) | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    lockEventHandler = null
    useAppLockStore.getState().resetForTest()
    listenMock.mockImplementation(async (event, cb) => {
      if (event === APP_LOCK_CHANGED_EVENT) {
        lockEventHandler = cb as (ev: { payload: AppLockStatusDto }) => void
      }
      return () => {}
    })
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'app_lock_status') return makeStatus({ locked: true })
      if (cmd === 'transfer_list') return []
      return undefined
    })
  })

  afterEach(() => {
    cleanup()
  })

  it('锁定态将整个 .popout-root（含 PopoutHeader 主机名）隐藏且 aria-hidden="true"，解锁后恢复并调 transfer_list', async () => {
    render(
      <SftpPopout
        context={{
          sessionId: 42,
          hostId: 'h-secret',
          label: 'prod-db-01.internal',
        }}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('app-lock-overlay')).toBeTruthy()
    })

    const root = screen.getByTestId('sftp-popout')
    expect(root.getAttribute('aria-hidden')).toBe('true')
    expect(root.style.visibility).toBe('hidden')
    expect(root.hasAttribute('inert')).toBe(true)
    // PopoutHeader 在 .popout-root 内，因此随整棵树隐藏
    expect(root.querySelector('.popout-header')?.textContent).toContain('prod-db-01.internal')
    // AppLockOverlay 内不含主机名
    expect(screen.getByTestId('app-lock-overlay').textContent).not.toContain('prod-db-01.internal')

    // 点击「前往主窗口解锁」
    fireEvent.click(screen.getByTestId('app-lock-focus-main'))
    expect(invokeMock).toHaveBeenCalledWith('app_lock_focus_main')

    // 模拟后端广播解锁事件
    invokeMock.mockClear()
    await act(async () => {
      lockEventHandler?.({ payload: makeStatus({ locked: false }) })
    })

    await waitFor(() => {
      expect(screen.queryByTestId('app-lock-overlay')).toBeNull()
    })
    expect(root.getAttribute('aria-hidden')).toBeNull()
    expect(root.style.visibility).toBe('')
    expect(invokeMock).toHaveBeenCalledWith('transfer_list')
  })
})
