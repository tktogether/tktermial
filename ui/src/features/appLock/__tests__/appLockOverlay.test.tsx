//! M3 B4 `AppLockOverlay` 单元测试（C2 / C3 / I5 / R-LOCK-5）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import AppLockOverlay from '../AppLockOverlay'
import { useAppLockStore } from '../appLockStore'
import type { AppLockStatusDto } from '../api'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const minimizeMock = vi.fn().mockResolvedValue(undefined)
const closeMock = vi.fn().mockResolvedValue(undefined)
vi.mock('../../../platform/windowControls', () => ({
  minimizeWindow: () => minimizeMock(),
  closeWindow: () => closeMock(),
}))

const invokeMock = vi.mocked(invoke)

function makeStatus(overrides: Partial<AppLockStatusDto> = {}): AppLockStatusDto {
  return {
    enabled: true,
    locked: true,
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

describe('AppLockOverlay', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAppLockStore.getState().resetForTest()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('使用 role="dialog" aria-modal="true"（严禁 alertdialog），零敏感信息且显隐按钮可切换', () => {
    useAppLockStore.getState().applyStatus(makeStatus())
    render(<AppLockOverlay variant="main" />)

    const overlay = screen.getByTestId('app-lock-overlay')
    expect(overlay.getAttribute('role')).toBe('dialog')
    expect(overlay.getAttribute('aria-modal')).toBe('true')
    expect(overlay.getAttribute('role')).not.toBe('alertdialog')
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()

    const input = screen.getByTestId('app-lock-passphrase-input') as HTMLInputElement
    expect(input.type).toBe('password')
    expect(input.getAttribute('autocomplete')).toBe('off')
    expect(input.getAttribute('spellcheck')).toBe('false')
    expect(document.activeElement).toBe(input)

    const toggle = screen.getByTestId('app-lock-toggle-visibility')
    expect(toggle.className).toContain('app-lock-vis-btn')
    fireEvent.click(toggle)
    expect(input.type).toBe('text')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(toggle)
    expect(input.type).toBe('password')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
  })

  it('IME isComposing 期间按 Enter 不触发解锁提交', () => {
    useAppLockStore.getState().applyStatus(makeStatus())
    render(<AppLockOverlay variant="main" />)

    const input = screen.getByTestId('app-lock-passphrase-input')
    fireEvent.change(input, { target: { value: 'secret123' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('口令错误后清空输入并回焦，触发退避时 aria-live="polite" 播报并禁用提交', async () => {
    useAppLockStore.getState().applyStatus(makeStatus())
    invokeMock.mockRejectedValueOnce({ code: 'bad_passphrase', failedAttempts: 1 })

    render(<AppLockOverlay variant="main" />)
    const input = screen.getByTestId('app-lock-passphrase-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'wrong-pass' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => {
      expect(screen.getByTestId('app-lock-error').textContent).toContain('不正确')
    })
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)

    // 第 5 次错误触发退避倒计时
    invokeMock.mockRejectedValueOnce({
      code: 'throttled',
      retryAfterSecs: 15,
      failedAttempts: 5,
    })
    fireEvent.change(input, { target: { value: 'wrong-again' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => {
      const cooldown = screen.getByTestId('app-lock-cooldown')
      expect(cooldown.getAttribute('aria-live')).toBe('polite')
      expect(cooldown.textContent).toContain('15')
    })
    const submitBtn = screen.getByTestId('app-lock-unlock-submit') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)
  })

  it('模式 A 主口令重置支持降级到模式 B（含 vault_corrupt 错误引导）', async () => {
    useAppLockStore.getState().applyStatus(makeStatus({ hasVaultMaster: true, vaultCorrupt: false }))
    render(<AppLockOverlay variant="main" />)

    fireEvent.click(screen.getByTestId('app-lock-forgot-btn'))
    expect(screen.getByTestId('app-lock-master-input')).toBeTruthy()
    expect(screen.getByTestId('app-lock-fallback-destructive')).toBeTruthy()

    invokeMock.mockRejectedValueOnce({ code: 'vault_corrupt' })
    fireEvent.change(screen.getByTestId('app-lock-master-input'), {
      target: { value: 'MasterPass1234' },
    })
    fireEvent.submit(screen.getByTestId('app-lock-master-input').closest('form')!)

    await waitFor(() => {
      expect(screen.getByTestId('app-lock-error').textContent).toContain('无法校验')
    })
    const fallbackBtn = screen.getByTestId('app-lock-fallback-destructive')
    expect(fallbackBtn.className).toContain('is-danger')

    fireEvent.click(fallbackBtn)
    expect(screen.getByTestId('app-lock-reset-ack')).toBeTruthy()
    expect(screen.getByTestId('app-lock-reset-confirm')).toBeTruthy()
  })

  it('模式 B / Missing 需勾选确认并输入 RESET 或 重置 才能提交', async () => {
    useAppLockStore.getState().applyStatus(
      makeStatus({
        hasVaultMaster: false,
        vaultState: 'missing',
        recoveryMode: 'destructive',
      }),
    )
    invokeMock.mockResolvedValueOnce(makeStatus({ enabled: false, locked: false, vaultState: 'missing' }))

    render(<AppLockOverlay variant="main" />)
    fireEvent.click(screen.getByTestId('app-lock-forgot-btn'))

    expect(screen.getByText(/创建凭证库流程/)).toBeTruthy()
    const submitBtn = screen.getByTestId('app-lock-destructive-submit') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    fireEvent.click(screen.getByTestId('app-lock-reset-ack'))
    expect(submitBtn.disabled).toBe(true)

    fireEvent.change(screen.getByTestId('app-lock-reset-confirm'), { target: { value: 'wrong' } })
    expect(submitBtn.disabled).toBe(true)

    fireEvent.change(screen.getByTestId('app-lock-reset-confirm'), { target: { value: '重置' } })
    expect(submitBtn.disabled).toBe(false)

    await act(async () => {
      fireEvent.submit(submitBtn.closest('form')!)
    })
    expect(invokeMock).toHaveBeenCalledWith('app_lock_reset_destructive', {
      confirmText: '重置',
    })
  })

  it('损坏态（corrupt: true）显式提示 fail-closed 且直达恢复视图', () => {
    useAppLockStore.getState().applyStatus(
      makeStatus({
        corrupt: true,
        reason: 'corrupt',
        hasVaultMaster: false,
        vaultState: 'unlocked',
        recoveryMode: 'destructive',
      }),
    )
    render(<AppLockOverlay variant="main" />)

    expect(screen.getByTestId('app-lock-corrupt-banner').textContent).toContain('.bak-corrupt-')
    expect(screen.getByTestId('app-lock-destructive-submit')).toBeTruthy()
    expect(screen.queryByTestId('app-lock-passphrase-input')).toBeNull()
  })

  it('variant="popout" 精简态包含最小化/关闭与聚焦主窗口，零主机名', async () => {
    useAppLockStore.getState().applyStatus(makeStatus())
    invokeMock.mockResolvedValueOnce(undefined)

    render(<AppLockOverlay variant="popout" />)
    expect(screen.getByTestId('app-lock-overlay').getAttribute('role')).toBe('dialog')

    fireEvent.click(screen.getByTestId('app-lock-popout-minimize'))
    expect(minimizeMock).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('app-lock-popout-close'))
    expect(closeMock).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('app-lock-focus-main'))
    expect(invokeMock).toHaveBeenCalledWith('app_lock_focus_main')
  })

  it('refreshStatus() 晚到的旧 unlocked 响应不得覆盖较新的 locked 状态，且已水合时刷新失败不替换锁屏（I-1）', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    })
    try {
      let resolveSlow!: (v: AppLockStatusDto) => void
      const slowPromise = new Promise<AppLockStatusDto>((resolve) => {
        resolveSlow = resolve
      })
      invokeMock.mockImplementationOnce(() => slowPromise)

      const pendingRefresh = useAppLockStore.getState().refreshStatus()
      // 期间收到较新的 app-lock://changed { locked: true }
      useAppLockStore.getState().applyStatus(makeStatus({ locked: true }))
      expect(useAppLockStore.getState().status?.locked).toBe(true)

      // 慢请求返回旧 { locked: false }，必须被 statusSeq 丢弃
      await act(async () => {
        resolveSlow(makeStatus({ locked: false }))
        await pendingRefresh
      })
      expect(useAppLockStore.getState().status?.locked).toBe(true)

      // 已水合时偶发刷新失败，不得置 loadError 卸载当前锁屏界面
      render(<AppLockOverlay variant="main" />)
      expect(screen.getByTestId('app-lock-passphrase-input')).toBeTruthy()
      invokeMock.mockRejectedValueOnce(new Error('transient ipc failure'))
      await act(async () => {
        await useAppLockStore.getState().refreshStatus()
      })
      expect(useAppLockStore.getState().loadError).toBe(false)
      expect(useAppLockStore.getState().status?.locked).toBe(true)
      expect(screen.getByTestId('app-lock-passphrase-input')).toBeTruthy()
    } finally {
      delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    }
  })

  it('corrupt 跃迁清空暂态 passphrase/showPass/errorText（I-6）且新口令显隐回焦（M-4）', async () => {
    useAppLockStore.getState().applyStatus(makeStatus({ corrupt: false, hasVaultMaster: true }))
    invokeMock.mockRejectedValueOnce({ code: 'bad_passphrase' })

    render(<AppLockOverlay variant="main" />)
    const passInput = screen.getByTestId('app-lock-passphrase-input') as HTMLInputElement
    fireEvent.click(screen.getByTestId('app-lock-toggle-visibility'))
    expect(passInput.type).toBe('text')
    fireEvent.change(passInput, { target: { value: 'temp-pass' } })
    fireEvent.submit(passInput.closest('form')!)
    await waitFor(() => {
      expect(screen.getByTestId('app-lock-error')).toBeTruthy()
    })

    // 后端广播 corrupt: true 跃迁到恢复视图
    await act(async () => {
      useAppLockStore.getState().applyStatus(makeStatus({ corrupt: true, hasVaultMaster: true }))
    })
    expect(screen.getByTestId('app-lock-corrupt-banner')).toBeTruthy()
    expect(screen.queryByTestId('app-lock-error')).toBeNull()
    expect(screen.queryByTestId('app-lock-passphrase-input')).toBeNull()

    // M-4：模式 A 新口令显隐按钮点击后回焦输入框
    const newPinInput = screen.getByTestId('app-lock-new-pin-input') as HTMLInputElement
    fireEvent.click(screen.getByTestId('app-lock-toggle-new-pin-visibility'))
    expect(newPinInput.type).toBe('text')
    expect(document.activeElement).toBe(newPinInput)
  })
})
