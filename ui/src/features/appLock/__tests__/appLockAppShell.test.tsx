//! M3 B4 App 壳级集成测试：
//! - 锁定态 `.app-root` 隐藏且 `inert` / `aria-hidden="true"`；
//! - 锁定态 `.app-lock-overlay` 阻止 `Ctrl+Shift+P` 与全局键；
//! - 锁定态仍可打开 `CloseAskDialog`（`z-index >= 75`）；
//! - 文件头 `Lock` 按钮仅在 `enabled` 时可见；`Ctrl+Shift+L` 触发 `app_lock_lock`；
//! - 解锁触发 `transfer_list` 与 `tunnel_list` reconcile；
//! - `useUpdateStore` `phase === 'installing'` 同步 `app_lock_set_update_busy`；
//! - 2FA 取消遇 `app_locked` 静默无错误 toast。

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import { useAppLockStore } from '../appLockStore'
import { APP_LOCK_CHANGED_EVENT, type AppLockStatusDto } from '../api'
import { useUpdateStore } from '../../update/updateStore'
import { useTunnelStore } from '../../tunnels/store'
import { useWorkspace } from '../../../stores/workspace'
import '../../../i18n'

const winHarness = vi.hoisted(() => ({
  onCloseRequestedHandler: null as null | ((ev: { preventDefault: () => void }) => void),
}))

vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn().mockResolvedValue('0.1.0') }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn().mockResolvedValue('/tmp/downloads'),
  homeDir: vi.fn().mockResolvedValue('/home/user'),
}))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isMaximized: vi.fn().mockResolvedValue(false),
    onResized: vi.fn().mockResolvedValue(() => {}),
    onFocusChanged: vi.fn().mockResolvedValue(() => {}),
    onCloseRequested: vi.fn(async (cb: (ev: { preventDefault: () => void }) => void) => {
      winHarness.onCloseRequestedHandler = cb
      return () => {
        winHarness.onCloseRequestedHandler = null
      }
    }),
    minimize: vi.fn().mockResolvedValue(undefined),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    hide: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
  }),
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
const getVersionMock = vi.mocked(getVersion)
const downloadDirMock = vi.mocked(downloadDir)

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

describe('App.tsx 应用锁集成与模态仲裁', () => {
  let lockEventHandler: ((ev: { payload: AppLockStatusDto }) => void) | null = null
  let currentLockStatus: AppLockStatusDto

  beforeAll(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    })
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver
  })

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    lockEventHandler = null
    winHarness.onCloseRequestedHandler = null
    currentLockStatus = makeStatus({ enabled: true, locked: false })
    useAppLockStore.getState().resetForTest()
    useTunnelStore.getState().resetAll()
    useWorkspace.setState({ tabs: [], activeTabId: null })
    useUpdateStore.setState({ phase: 'idle', promptOpen: false })
    getVersionMock.mockResolvedValue('0.1.0')
    downloadDirMock.mockResolvedValue('/tmp/downloads')
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    })

    listenMock.mockImplementation(async (event, cb) => {
      if (event === APP_LOCK_CHANGED_EVENT) {
        lockEventHandler = cb as (ev: { payload: AppLockStatusDto }) => void
      }
      return () => {}
    })

    invokeMock.mockImplementation(async (cmd) => {
      switch (cmd) {
        case 'app_lock_status':
          return currentLockStatus
        case 'app_lock_lock':
          currentLockStatus = makeStatus({ enabled: true, locked: true })
          return currentLockStatus
        case 'app_lock_set_update_busy':
        case 'app_lock_activity':
          return undefined
        case 'tray_set_enabled':
          return true
        case 'vault_status':
          return { status: 'unlocked', key_source: 'passphrase' }
        case 'bookmarks_list':
        case 'groups_list':
        case 'credentials_list':
        case 'known_hosts_list':
        case 'transfer_list':
        case 'tunnel_list':
        case 'quick_commands_list':
          return []
        case 'bookmarks_recovery_notice':
          return null
        case 'session_two_factor_respond':
          throw 'app_locked'
        default:
          return undefined
      }
    })
  })

  afterEach(() => {
    cleanup()
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  })

  it('文件头锁按钮、Ctrl+Shift+L 锁定、快捷键拦截、CloseAsk z>=75 与解锁对账', async () => {
    // 种子一个 SSH 隧道会话以便验证解锁时调用 tunnel_list reconcile
    useTunnelStore.setState({
      snapshotsBySession: { 77: [] },
    })

    render(<App />)

    await waitFor(() => {
      expect(screen.getByTestId('app-lock-btn')).toBeTruthy()
    })

    // installing 阶段同步 app_lock_set_update_busy(true)，离开时置 false
    await act(async () => {
      useUpdateStore.setState({ phase: 'installing' })
    })
    expect(invokeMock).toHaveBeenCalledWith('app_lock_set_update_busy', { busy: true })
    await act(async () => {
      useUpdateStore.setState({ phase: 'idle' })
    })
    expect(invokeMock).toHaveBeenCalledWith('app_lock_set_update_busy', { busy: false })

    // Ctrl+Shift+L 触发锁定
    await act(async () => {
      fireEvent.keyDown(window, {
        key: 'L',
        ctrlKey: true,
        shiftKey: true,
      })
    })

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('app_lock_lock')
      expect(screen.getByTestId('app-lock-overlay')).toBeTruthy()
    })

    // .app-root 整棵树被隐藏 + inert + aria-hidden
    const appRoot = document.querySelector('.app-root') as HTMLElement
    expect(appRoot.getAttribute('aria-hidden')).toBe('true')
    expect(appRoot.style.visibility).toBe('hidden')
    expect(appRoot.hasAttribute('inert')).toBe(true)

    // 锁定态 Ctrl+Shift+P 与 Ctrl+N 不得穿透打开覆盖层
    fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true })
    expect(document.querySelector('.quick-command-palette')).toBeNull()
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })
    expect(document.querySelector('[aria-label="新建主机"]')).toBeNull()

    // 锁定态点击关闭（ask 模式）：因 AppLockOverlay 用 role="dialog"，CloseAskDialog 正常打开且 z >= 75
    await waitFor(() => {
      expect(winHarness.onCloseRequestedHandler).not.toBeNull()
    })
    await act(async () => {
      winHarness.onCloseRequestedHandler?.({ preventDefault: vi.fn() })
    })
    await waitFor(() => {
      const alertDialog = document.querySelector('[role="alertdialog"]')
      expect(alertDialog).not.toBeNull()
      const backdrop = alertDialog?.closest('.overlay-backdrop') as HTMLElement
      expect(Number(backdrop.style.zIndex)).toBeGreaterThanOrEqual(75)
    })

    // 解锁后触发 transfer_list 与 tunnel_list 对账
    invokeMock.mockClear()
    currentLockStatus = makeStatus({ enabled: true, locked: false })
    await act(async () => {
      lockEventHandler?.({ payload: currentLockStatus })
    })
    await waitFor(() => {
      expect(screen.queryByTestId('app-lock-overlay')).toBeNull()
      expect(invokeMock).toHaveBeenCalledWith('transfer_list')
      expect(invokeMock).toHaveBeenCalledWith('tunnel_list', { sessionId: 77 })
    })
    expect(appRoot.getAttribute('aria-hidden')).toBeNull()
    expect(appRoot.style.visibility).toBe('')
  })

  it('未启用应用锁时不渲染文件头锁按钮', async () => {
    currentLockStatus = makeStatus({ enabled: false, locked: false })
    render(<App />)

    await waitFor(() => {
      expect(screen.getByTestId('settings-open')).toBeTruthy()
    })
    expect(screen.queryByTestId('app-lock-btn')).toBeNull()
  })

  it('2FA 取消遇到 app_locked 时静默吞掉，无错误 toast', async () => {
    const unhandled = vi.fn()
    window.addEventListener('unhandledrejection', unhandled)
    try {
      const { respondTwoFactor } = await import('../../totp/api')
      // 与 session.ts 相同的取消调用路径
      await respondTwoFactor('tok-1', 1, null, null).catch((err) => {
        if (String(err).includes('app_locked')) return
        throw err
      })
      render(<App />)
      await waitFor(() => {
        expect(screen.getByTestId('app-lock-btn')).toBeTruthy()
      })
      currentLockStatus = makeStatus({ enabled: true, locked: true })
      await act(async () => {
        lockEventHandler?.({ payload: currentLockStatus })
      })
      await waitFor(() => {
        expect(screen.getByTestId('app-lock-overlay')).toBeTruthy()
      })
      expect(document.querySelector('[role="alert"]')).toBeNull()
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('unhandledrejection', unhandled)
    }
  })

  it('appLockLoadError 态具备拖拽条与最小化/关闭按钮（I-3）且 installing 卸载复位 update_busy（I-5）', async () => {
    // 1. 首次 app_lock_status 失败 → 进入 statusLoadError
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'app_lock_status') throw new Error('boom')
      if (cmd === 'app_lock_set_update_busy') return undefined
      if (cmd === 'tray_set_enabled') return true
      if (cmd === 'vault_status') return { status: 'unlocked', key_source: 'passphrase' }
      if (
        cmd === 'bookmarks_list' ||
        cmd === 'groups_list' ||
        cmd === 'credentials_list' ||
        cmd === 'known_hosts_list' ||
        cmd === 'transfer_list' ||
        cmd === 'tunnel_list' ||
        cmd === 'quick_commands_list'
      ) {
        return []
      }
      if (cmd === 'bookmarks_recovery_notice') return null
      return undefined
    })

    const errView = render(<App />)
    await waitFor(() => {
      expect(screen.getByTestId('app-lock-load-error-minimize')).toBeTruthy()
      expect(screen.getByTestId('app-lock-load-error-close')).toBeTruthy()
    })
    const dragStrip = document.querySelector('.vault-drag-strip')
    expect(dragStrip).toBeTruthy()
    expect(dragStrip?.hasAttribute('data-tauri-drag-region')).toBe(true)
    errView.unmount()

    // 2. installing 期间卸载 → cleanup 必须调用 app_lock_set_update_busy(false)
    invokeMock.mockClear()
    useAppLockStore.getState().resetForTest()
    useUpdateStore.setState({ phase: 'installing', promptOpen: true })
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'app_lock_status') return makeStatus({ enabled: true, locked: false })
      if (cmd === 'app_lock_set_update_busy') return undefined
      if (cmd === 'tray_set_enabled') return true
      if (cmd === 'vault_status') return { status: 'unlocked', key_source: 'passphrase' }
      return []
    })

    const view = render(<App />)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('app_lock_set_update_busy', { busy: true })
    })
    invokeMock.mockClear()
    view.unmount()
    expect(invokeMock).toHaveBeenCalledWith('app_lock_set_update_busy', { busy: false })
  })

  it('M3 B6 (F-1): 启动非锁屏自动调用 highlight_rules_get；解锁转换无条件重载', async () => {
    currentLockStatus = makeStatus({ enabled: true, locked: false })
    render(<App />)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('highlight_rules_get')
    })

    // 锁屏 → 解锁（即使 loaded 为 false 也必须无条件重载）。
    act(() => {
      lockEventHandler?.({ payload: makeStatus({ enabled: true, locked: true }) })
    })
    invokeMock.mockClear()
    const { useHighlightStore } = await import('../../terminal/highlightStore')
    useHighlightStore.setState({ loaded: false })

    act(() => {
      lockEventHandler?.({ payload: makeStatus({ enabled: true, locked: false }) })
    })
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('highlight_rules_get')
    })
  })
})
