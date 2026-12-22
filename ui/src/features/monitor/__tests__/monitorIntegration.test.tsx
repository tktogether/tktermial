import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import SftpPanel from '../../sftp/SftpPanel'
import TerminalView from '../../terminal/TerminalView'
import { useWorkspace, type PaneInit } from '../../../stores/workspace'
import { useTunnelStore } from '../../tunnels/store'
import { useMonitorStore } from '../monitorStore'
import { useAppLockStore } from '../../appLock/appLockStore'
import { createUnlockedFallbackStatus } from '../../appLock/api'
import '../../../i18n'

const harness = vi.hoisted(() => ({
  keyHandlers: [] as Array<(e: KeyboardEvent) => boolean>,
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    cols = 80
    rows = 24
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    attachCustomKeyEventHandler = vi.fn((fn: (e: KeyboardEvent) => boolean) => {
      harness.keyHandlers.push(fn)
    })
    hasSelection = vi.fn().mockReturnValue(false)
    getSelection = vi.fn().mockReturnValue('')
    clearSelection = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
    proposeDimensions = vi.fn().mockReturnValue({ cols: 80, rows: 24 })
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
const SSH_KIND: PaneInit['kind'] = { Ssh: { bookmark_id: 'bm-1' } }

describe('M3 B5 SftpPanel 三 tab 整合与锁屏守卫', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'monitor_sample') {
        return {
          sessionId: 101,
          sampledAtMs: 1000,
          status: 'ok',
          baselinePending: true,
          baselineReason: 'initial',
          netBaselineReason: 'initial',
          diskUnavailable: false,
          osLabel: 'Linux',
          disks: [],
        }
      }
      if (cmd === 'tunnel_list' || cmd === 'remote_list') return []
      return undefined
    })
    useWorkspace.setState({ tabs: [], activeTabId: null })
    useTunnelStore.getState().resetAll()
    useMonitorStore.getState().clearAll()
    useAppLockStore.getState().resetForTest()
    useAppLockStore.getState().applyStatus(createUnlockedFallbackStatus())
  })

  afterEach(() => {
    cleanup()
    document.querySelectorAll('.app-lock-overlay').forEach((el) => el.remove())
  })

  it('三 tab WAI-ARIA 键盘循环、折叠态 Activity 按钮、Escape 收起、隐藏弹出按钮', async () => {
    const { tabId, paneId } = useWorkspace.getState().openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: 'bm-1',
      kind: SSH_KIND,
    })
    useWorkspace.getState().setPaneSession(tabId, paneId, '101')

    render(<SftpPanel tabId={tabId} activePaneId={paneId} />)
    expect(screen.getByTestId('monitor-panel-rail-btn')).toBeTruthy()

    fireEvent.click(screen.getByTestId('monitor-panel-rail-btn'))
    expect(screen.getByTestId('sftp-panel').getAttribute('data-open')).toBe('1')
    expect(screen.getByRole('tab', { name: '监控' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByRole('button', { name: /弹出大窗口/ })).toBeNull()

    const tablist = screen.getByRole('tablist', { name: '右侧栏视图' })
    const filesTab = screen.getByRole('tab', { name: '文件' })
    const tunnelsTab = screen.getByRole('tab', { name: '隧道' })
    const monitorTab = screen.getByRole('tab', { name: '监控' })

    monitorTab.focus()
    fireEvent.keyDown(tablist, { key: 'ArrowRight' })
    expect(filesTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(filesTab)

    fireEvent.keyDown(tablist, { key: 'ArrowRight' })
    expect(tunnelsTab.getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(tablist, { key: 'ArrowRight' })
    expect(monitorTab.getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(tablist, { key: 'Home' })
    expect(filesTab.getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(tablist, { key: 'End' })
    expect(monitorTab.getAttribute('aria-selected')).toBe('true')

    // Escape 收起监控面板
    screen.getByRole('button', { name: '收起监控栏' }).focus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('sftp-panel').getAttribute('data-open')).toBe('0')
  })

  it('.app-lock-overlay 存在时阻断 Ctrl+Shift+F/U/M 全局快捷键', () => {
    const { tabId, paneId } = useWorkspace.getState().openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: 'bm-1',
      kind: SSH_KIND,
    })
    useWorkspace.getState().setPaneSession(tabId, paneId, '101')
    render(<SftpPanel tabId={tabId} activePaneId={paneId} />)

    const lockOverlay = document.createElement('div')
    lockOverlay.className = 'app-lock-overlay'
    document.body.appendChild(lockOverlay)

    for (const key of ['f', 'u', 'm']) {
      fireEvent.keyDown(window, { key, ctrlKey: true, shiftKey: true })
      expect(screen.getByTestId('sftp-panel').getAttribute('data-open')).toBe('0')
    }

    lockOverlay.remove()
    fireEvent.keyDown(window, { key: 'm', ctrlKey: true, shiftKey: true })
    expect(screen.getByTestId('sftp-panel').getAttribute('data-open')).toBe('1')
    expect(screen.getByRole('tab', { name: '监控' }).getAttribute('aria-selected')).toBe('true')
  })
})

describe('TerminalView Ctrl+Shift+M 拦截与纯 Ctrl+M 保留', () => {
  const originalResizeObserver = globalThis.ResizeObserver

  beforeAll(() => {
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver
  })

  afterAll(() => {
    globalThis.ResizeObserver = originalResizeObserver
  })

  beforeEach(() => {
    harness.keyHandlers.length = 0
    invokeMock.mockReset()
    invokeMock.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
  })

  it('拦截 Ctrl+Shift+M 返回 false 且不写 PTY；纯 Ctrl+M 正常放行', () => {
    render(<TerminalView sessionId="101" onClose={vi.fn()} />)
    const handler = harness.keyHandlers[0]

    const ctrlShiftM = {
      type: 'keydown',
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      isComposing: false,
      key: 'M',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent
    expect(handler(ctrlShiftM)).toBe(false)
    expect(ctrlShiftM.preventDefault).toHaveBeenCalledTimes(1)
    expect(invokeMock).not.toHaveBeenCalledWith('session_write', expect.anything())

    const plainCtrlM = {
      type: 'keydown',
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      isComposing: false,
      key: 'm',
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent
    expect(handler(plainCtrlM)).toBe(true)
    expect(plainCtrlM.preventDefault).not.toHaveBeenCalled()
  })
})

describe('App.tsx 锁屏联动静态断言与 store 清理', () => {
  it('App.tsx 在 appLocked && !wasLocked 时调用 useMonitorStore.getState().clearAll()', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const appSrc = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'App.tsx'), 'utf-8')
    const idx = appSrc.indexOf('if (appLocked && !wasLocked)')
    expect(idx).toBeGreaterThan(-1)
    expect(appSrc.slice(idx, idx + 300)).toContain('useMonitorStore.getState().clearAll()')
    // 确认关闭/断开/替换会话同步清理监控 store
    expect(appSrc.match(/useMonitorStore\.getState\(\)\.clearSession\(/g)?.length ?? 0).toBeGreaterThanOrEqual(4)
  })

  it('useMonitorStore.clearAll 清空历史且递增 clearEpoch', () => {
    const before = useMonitorStore.getState().clearEpoch
    act(() => {
      useMonitorStore.getState().pushSample({
        sessionId: 9,
        sampledAtMs: 1000,
        status: 'ok',
        baselinePending: false,
        diskUnavailable: false,
        cpu: { totalPct: 12, userPct: 10, sysPct: 2, iowaitPct: 0 },
        disks: [],
      })
      useMonitorStore.getState().clearAll()
    })
    expect(useMonitorStore.getState().clearEpoch).toBe(before + 1)
    expect(useMonitorStore.getState().historyBySession[9]).toBeUndefined()
  })
})
