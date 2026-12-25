//! WindowCloseController（F3）App 级接线测试：
//! - 挂载即按当前模式同步 `tray_set_enabled`（tray=true，其余 false）；
//! - 模式变更时再次同步（幂等由后端保证，前端只透传布尔）；
//! - 三态 onCloseRequested：exit 不拦截（@tauri-apps/api 包装层放行 → destroy）；
//!   tray preventDefault + hide；ask preventDefault + 打开询问对话框
//!   （Esc 取消后窗口保留，可再次询问）；
//! - 非 Tauri 环境（无 __TAURI_INTERNALS__）不注册监听、不调托盘开关。
//!
//! `@tauri-apps/api/window`（动态 import）与 windowControls 窗口动作全部
//! mock，不触碰真实 Tauri IPC；App.tsx 其余依赖按仓库 App 级测试惯例桩化
//! （参照 connections appHostFilter）。

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WindowCloseController } from '../../../App'
import ConfirmDialog from '../../../components/ConfirmDialog'
import {
  WINDOW_CLOSE_STORAGE_KEY,
  useWindowCloseSettings,
} from '../closeSettings'
import { useUpdateStore } from '../../update/updateStore'
import { useSessionRestoreStore } from '../../sessionRestore/sessionRestoreStore'
import type { PendingUpdate } from '../../update/updateClient'
import '../../../i18n'

const { destroyWindowApiMock, onCloseRequestedMock } = vi.hoisted(() => ({
  destroyWindowApiMock: vi.fn(async () => {}),
  onCloseRequestedMock: vi.fn(),
}))

/** onCloseRequested 注册记录：handler 供测试按三态驱动。 */
type CloseRequestedHandler = (event: { preventDefault(): void }) => void
const registeredHandlers: CloseRequestedHandler[] = []

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onCloseRequested: onCloseRequestedMock,
    // @tauri-apps/api 包装层语义：handler 未 preventDefault 时由它调 destroy。
    destroy: destroyWindowApiMock,
    hide: vi.fn(async () => {}),
  }),
}))

vi.mock('../../../platform/windowControls', () => ({
  closeWindow: vi.fn(async () => {}),
  minimizeWindow: vi.fn(async () => {}),
  toggleMaximizeWindow: vi.fn(async () => null),
  useWindowMaximized: vi.fn(() => false),
  hideWindow: vi.fn(async () => {}),
  destroyWindow: vi.fn(async () => {}),
  // 新契约：返回是否同步成功；默认成功，失败用例改 mock 实现/拒绝。
  setTrayEnabled: vi.fn(async () => true),
}))

vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn(),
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

import { destroyWindow, hideWindow, setTrayEnabled } from '../../../platform/windowControls'

const setTrayEnabledMock = vi.mocked(setTrayEnabled)
const hideWindowMock = vi.mocked(hideWindow)
const destroyWindowMock = vi.mocked(destroyWindow)

/**
 * 按 @tauri-apps/api 包装层语义驱动一次关闭请求：执行注册的 handler；
 * 未 preventDefault 时调 window.destroy（Rust Destroyed → 退出）。
 * handler 内含 setState（打开对话框），经 act 包裹保证提交。
 */
async function fireCloseRequest(): Promise<{ preventDefault: ReturnType<typeof vi.fn> }> {
  const preventDefault = vi.fn()
  const handler = registeredHandlers[registeredHandlers.length - 1]
  await act(async () => {
    await handler({ preventDefault })
    if (preventDefault.mock.calls.length === 0) {
      await destroyWindowApiMock()
    }
  })
  return { preventDefault }
}

beforeEach(() => {
  registeredHandlers.length = 0
  // WindowCloseController 以 __TAURI_INTERNALS__ 判别 Tauri 环境；jsdom 测试
  // 显式注入（非 Tauri 用例自行删除）。
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  onCloseRequestedMock.mockImplementation(async (handler: CloseRequestedHandler) => {
    registeredHandlers.push(handler)
    return () => {}
  })
  window.localStorage.clear()
  useSessionRestoreStore.getState().clearOnLock()
  useWindowCloseSettings.setState({ mode: 'ask' })
  useUpdateStore.setState({
    phase: 'idle',
    promptOpen: false,
    info: null,
    progress: null,
    error: null,
  })
  setTrayEnabledMock.mockReset()
  setTrayEnabledMock.mockResolvedValue(true)
  hideWindowMock.mockClear()
  destroyWindowMock.mockClear()
  destroyWindowApiMock.mockClear()
  onCloseRequestedMock.mockClear()
})

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  cleanup()
})

describe('WindowCloseController 关闭拦截与托盘同步', () => {
  it('挂载（ask 默认）不启用托盘；切到 tray 同步 true；切到 exit/ask 同步 false', async () => {
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    await waitFor(() => expect(setTrayEnabledMock).toHaveBeenCalledWith(false))
    expect(setTrayEnabledMock).toHaveBeenCalledTimes(1)

    act(() => useWindowCloseSettings.getState().setMode('tray'))
    await waitFor(() => expect(setTrayEnabledMock).toHaveBeenLastCalledWith(true))
    expect(setTrayEnabledMock).toHaveBeenCalledTimes(2)

    act(() => useWindowCloseSettings.getState().setMode('exit'))
    await waitFor(() => expect(setTrayEnabledMock).toHaveBeenLastCalledWith(false))

    act(() => useWindowCloseSettings.getState().setMode('ask'))
    await waitFor(() => expect(setTrayEnabledMock).toHaveBeenLastCalledWith(false))
    expect(setTrayEnabledMock).toHaveBeenCalledTimes(4)
  })

  it('exit 模式：不拦截，包装层放行走 destroy（→ Rust Destroyed 退出）', async () => {
    act(() => useWindowCloseSettings.getState().setMode('exit'))
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    const { preventDefault } = await fireCloseRequest()
    expect(preventDefault).not.toHaveBeenCalled()
    expect(destroyWindowApiMock).toHaveBeenCalledTimes(1)
    expect(hideWindowMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('tray 模式：先启用托盘再 hide；不打开对话框、不销毁窗口', async () => {
    act(() => useWindowCloseSettings.getState().setMode('tray'))
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    // 等挂载同步 effect 完成，再清空调用记录，只观察关闭动作。
    await waitFor(() => expect(setTrayEnabledMock).toHaveBeenCalledWith(true))
    setTrayEnabledMock.mockClear()
    const { preventDefault } = await fireCloseRequest()
    expect(preventDefault).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(hideWindowMock).toHaveBeenCalledTimes(1))
    expect(setTrayEnabledMock).toHaveBeenCalledWith(true)
    expect(setTrayEnabledMock.mock.invocationCallOrder[0]).toBeLessThan(
      hideWindowMock.mock.invocationCallOrder[0],
    )
    expect(destroyWindowApiMock).not.toHaveBeenCalled()
    expect(destroyWindowMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('tray 模式托盘启用失败（返回 false）：不 hide，窗口保留', async () => {
    act(() => useWindowCloseSettings.getState().setMode('tray'))
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    await waitFor(() => expect(setTrayEnabledMock).toHaveBeenCalledWith(true))
    setTrayEnabledMock.mockClear()
    setTrayEnabledMock.mockResolvedValue(false)
    const { preventDefault } = await fireCloseRequest()
    expect(preventDefault).toHaveBeenCalledTimes(1)
    await act(async () => {
      await Promise.resolve()
    })
    // 启动/设置同步时托盘创建失败后，tray 模式关闭仍不得隐藏（同症状残余）。
    expect(setTrayEnabledMock).toHaveBeenCalledWith(true)
    expect(hideWindowMock).not.toHaveBeenCalled()
    expect(destroyWindowApiMock).not.toHaveBeenCalled()
  })

  it('ask 模式：preventDefault + 打开询问对话框；Esc 取消后窗口保留可再问', async () => {
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    const { preventDefault } = await fireCloseRequest()
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(hideWindowMock).not.toHaveBeenCalled()
    expect(destroyWindowApiMock).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toBeTruthy()

    // Esc = 取消本次关闭：对话框关闭，窗口保留，未 hide/destroy。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(hideWindowMock).not.toHaveBeenCalled()
    expect(destroyWindowApiMock).not.toHaveBeenCalled()

    // 再次关闭 → 再次询问（未勾选「记住」不落档）。
    await fireCloseRequest()
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    expect(window.localStorage.getItem(WINDOW_CLOSE_STORAGE_KEY)).toBeNull()
  })

  it('ask 模式选「最小化到系统托盘」（未勾选记住）：先启用托盘再 hide，设置不变', async () => {
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    await fireCloseRequest()
    fireEvent.click(screen.getByRole('button', { name: '最小化到系统托盘' }))
    await waitFor(() => expect(hideWindowMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // 用户实测缺陷回归：未勾选时同样必须创建托盘（否则窗口隐藏后无入口找回）。
    expect(setTrayEnabledMock).toHaveBeenCalledWith(true)
    const enableIndex = setTrayEnabledMock.mock.calls.findIndex(([enabled]) => enabled === true)
    expect(enableIndex).toBeGreaterThanOrEqual(0)
    expect(setTrayEnabledMock.mock.invocationCallOrder[enableIndex]).toBeLessThan(
      hideWindowMock.mock.invocationCallOrder[0],
    )
    expect(useWindowCloseSettings.getState().mode).toBe('ask')
    expect(window.localStorage.getItem(WINDOW_CLOSE_STORAGE_KEY)).toBeNull()
  })

  it('ask 模式勾选记住选「最小化到系统托盘」：写 tray 模式、先启用托盘再 hide', async () => {
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    await fireCloseRequest()
    fireEvent.click(screen.getByTestId('close-ask-remember'))
    fireEvent.click(screen.getByRole('button', { name: '最小化到系统托盘' }))
    await waitFor(() => expect(hideWindowMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(useWindowCloseSettings.getState().mode).toBe('tray')
    expect(window.localStorage.getItem(WINDOW_CLOSE_STORAGE_KEY)).toBe('tray')
    expect(setTrayEnabledMock).toHaveBeenCalledWith(true)
    // 显式启用托盘调用（非模式 effect 的重复同步）先于 hide。
    const enableIndex = setTrayEnabledMock.mock.calls.findIndex(([enabled]) => enabled === true)
    expect(enableIndex).toBeGreaterThanOrEqual(0)
    expect(setTrayEnabledMock.mock.invocationCallOrder[enableIndex]).toBeLessThan(
      hideWindowMock.mock.invocationCallOrder[0],
    )
  })

  it('托盘创建失败（返回 false，真实契约）：不隐藏窗口、不写记住设置', async () => {
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    await waitFor(() => expect(setTrayEnabledMock).toHaveBeenCalledWith(false))
    await fireCloseRequest()
    setTrayEnabledMock.mockClear()
    setTrayEnabledMock.mockResolvedValue(false)
    fireEvent.click(screen.getByTestId('close-ask-remember'))
    fireEvent.click(screen.getByRole('button', { name: '最小化到系统托盘' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => {
      await Promise.resolve()
    })
    // 真实契约（setTrayEnabled 命令失败返回 false）同样保持窗口可见。
    expect(setTrayEnabledMock).toHaveBeenCalledWith(true)
    expect(hideWindowMock).not.toHaveBeenCalled()
    expect(useWindowCloseSettings.getState().mode).toBe('ask')
    expect(window.localStorage.getItem(WINDOW_CLOSE_STORAGE_KEY)).toBeNull()
  })

  it('托盘创建失败（reject，防御性）：不隐藏窗口、不写记住设置', async () => {
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    await fireCloseRequest()
    // 仅拒绝 true（启用）调用；挂载同步的 false 调用不受影响。
    setTrayEnabledMock.mockImplementation(async (enabled) => {
      if (enabled) throw new Error('tray unavailable')
      return true
    })
    fireEvent.click(screen.getByTestId('close-ask-remember'))
    fireEvent.click(screen.getByRole('button', { name: '最小化到系统托盘' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => {
      await Promise.resolve()
    })
    // 托盘不可用 → 保持窗口可见，避免用户无处可找回。
    expect(setTrayEnabledMock).toHaveBeenCalledWith(true)
    expect(hideWindowMock).not.toHaveBeenCalled()
    expect(useWindowCloseSettings.getState().mode).toBe('ask')
    expect(window.localStorage.getItem(WINDOW_CLOSE_STORAGE_KEY)).toBeNull()
  })

  it('ask 模式对话框勾选记住选「退出」：写 exit 设置、关托盘并销毁窗口', async () => {
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    await fireCloseRequest()
    fireEvent.click(screen.getByTestId('close-ask-remember'))
    // 只观察退出动作本身（挂载同步的 false 调用已发生）。
    setTrayEnabledMock.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '退出 TKtermial' }))
    await waitFor(() => expect(destroyWindowMock).toHaveBeenCalledTimes(1))
    expect(useWindowCloseSettings.getState().mode).toBe('exit')
    expect(window.localStorage.getItem(WINDOW_CLOSE_STORAGE_KEY)).toBe('exit')
    // 先关托盘再销毁（避免幽灵托盘图标）。
    expect(setTrayEnabledMock).toHaveBeenLastCalledWith(false)
    expect(setTrayEnabledMock.mock.invocationCallOrder[0]).toBeLessThan(
      destroyWindowMock.mock.invocationCallOrder[0],
    )
    expect(hideWindowMock).not.toHaveBeenCalled()
    expect(destroyWindowApiMock).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('共存（评审 I-1）：vault 覆盖层打开时询问仍打开可交互，且 z(60+栈序) 高于 vault(50)', async () => {
    // App 真实结构中 Controller 挂载于 AppShell 之外，vault 早退分支仍渲染；
    // 此处以 DOM 前置的 vault 覆盖层（真实类名 + CSS z=50 内联模拟）共存。
    render(
      <>
        <div className="vault-overlay" style={{ zIndex: 50 }} />
        <WindowCloseController />
      </>,
    )
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    await fireCloseRequest()
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    // 背板 z 高于 vault 覆盖层：60+栈序 > 50（jsdom 不做视觉堆叠，断言数值）。
    const backdropZ = Number(
      (document.querySelector('.overlay-backdrop') as HTMLElement).style.zIndex,
    )
    expect(backdropZ).toBeGreaterThanOrEqual(60)
    expect(backdropZ).toBeGreaterThan(50)
    // 共存状态下两按钮与复选框可交互：选「最小化到系统托盘」正常生效。
    fireEvent.click(screen.getByTestId('close-ask-remember'))
    fireEvent.click(screen.getByRole('button', { name: '最小化到系统托盘' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(hideWindowMock).toHaveBeenCalledTimes(1)
    expect(useWindowCloseSettings.getState().mode).toBe('tray')
    expect(window.localStorage.getItem(WINDOW_CLOSE_STORAGE_KEY)).toBe('tray')
  })

  it('共存（评审 I-1）：更新提示打开时关闭仍走询问，对话框可交互、Esc 归询问对话框', async () => {
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    // 更新提示层打开（available + promptOpen）。
    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        promptOpen: true,
        info: {
          version: '0.2.0',
          currentVersion: '0.1.0',
          notes: '',
          date: null,
          close: vi.fn(async () => {}),
        } as unknown as PendingUpdate,
      })
    })
    await fireCloseRequest()
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    const backdropZ = Number(
      (document.querySelector('.overlay-backdrop') as HTMLElement).style.zIndex,
    )
    expect(backdropZ).toBeGreaterThanOrEqual(60)
    expect(backdropZ).toBeGreaterThan(40)
    // 提示层打开期间对话框按钮可点；Esc 只取消询问对话框（窗口保留），
    // 不改更新 store 状态。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(useUpdateStore.getState().promptOpen).toBe(true)
    expect(useUpdateStore.getState().phase).toBe('available')
    expect(hideWindowMock).not.toHaveBeenCalled()
  })

  it('alertdialog 打开时关闭 CloseAsk（按取消处理，不托盘/不退出，N-06）', async () => {
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    await fireCloseRequest()
    expect(
      screen.getByRole('alertdialog', { name: '关闭主窗口' }),
    ).toBeTruthy()

    render(
      <ConfirmDialog
        open
        title="删除确认"
        message="删除这台主机？"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    await waitFor(() =>
      expect(screen.queryByRole('alertdialog', { name: '关闭主窗口' })).toBeNull(),
    )
    expect(screen.getByRole('alertdialog', { name: '删除确认' })).toBeTruthy()
    expect(hideWindowMock).not.toHaveBeenCalled()
    expect(destroyWindowMock).not.toHaveBeenCalled()
    expect(destroyWindowApiMock).not.toHaveBeenCalled()
  })

  it('alertdialog 打开时收到关闭请求：不叠加 CloseAsk（按取消，窗口保留，N-06）', async () => {
    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))
    render(
      <ConfirmDialog
        open
        title="删除确认"
        message="删除这台主机？"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    const { preventDefault } = await fireCloseRequest()
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog', { name: '关闭主窗口' })).toBeNull()
    expect(screen.getByRole('alertdialog', { name: '删除确认' })).toBeTruthy()
    expect(hideWindowMock).not.toHaveBeenCalled()
    expect(destroyWindowApiMock).not.toHaveBeenCalled()
  })

  it('非 Tauri 环境（无 __TAURI_INTERNALS__）：不注册关闭监听（托盘开关守卫另测）', async () => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    render(<WindowCloseController />)
    // 等待一轮微任务，确认动态 import 守卫直接返回。
    await act(async () => {
      await Promise.resolve()
    })
    expect(registeredHandlers).toHaveLength(0)
    // 注：windowControls 已整体 mock（不含环境守卫），tray 开关的环境守卫
    // 在 windowControls.test.ts 以真实模块覆盖。
  })

  it('I-3: flush/setTrayEnabled/destroyWindow 抛错时不卡死，finally 复位允许后续关闭', async () => {
    act(() => useWindowCloseSettings.getState().setMode('exit'))
    useSessionRestoreStore.getState().setPersistCache(true, 'ok')
    const flushSpy = vi
      .spyOn(useSessionRestoreStore.getState(), 'flushActiveSnapshotsForExit')
      .mockRejectedValueOnce(new Error('flush boom'))
      .mockResolvedValueOnce(undefined)
    setTrayEnabledMock.mockImplementation(async (enabled) => {
      if (!enabled) throw new Error('tray boom')
      return true
    })
    destroyWindowMock
      .mockRejectedValueOnce(new Error('destroy boom'))
      .mockResolvedValueOnce(undefined)

    render(<WindowCloseController />)
    await waitFor(() => expect(registeredHandlers).toHaveLength(1))

    // 第一次关闭：flush、setTrayEnabled、destroyWindow 全抛错，仍完整执行到 destroy 并复位锁位
    const first = await fireCloseRequest()
    expect(first.preventDefault).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(destroyWindowMock).toHaveBeenCalledTimes(1))
    expect(flushSpy).toHaveBeenCalledTimes(1)

    // 第二次关闭：未被永久拦截，正常再次调用 flush 与 destroyWindow
    const second = await fireCloseRequest()
    expect(second.preventDefault).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(destroyWindowMock).toHaveBeenCalledTimes(2))
    expect(flushSpy).toHaveBeenCalledTimes(2)
    flushSpy.mockRestore()
  })
})
