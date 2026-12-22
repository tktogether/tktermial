//! M3 B4 设置页「应用锁」分区单元测试（含 Task 2 I-3 `lock_vault_on_lock: true -> false`）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import AppLockSettingsSection from '../AppLockSettingsSection'
import { useAppLockStore } from '../appLockStore'
import {
  appLockErrorMessageKey,
  settingsChangeRequiresPassphrase,
  type AppLockErrorCode,
  type AppLockStatusDto,
} from '../api'
import '../../../i18n'
import i18n from '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
const invokeMock = vi.mocked(invoke)

function makeStatus(overrides: Partial<AppLockStatusDto> = {}): AppLockStatusDto {
  return {
    enabled: false,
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

describe('AppLockSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAppLockStore.getState().resetForTest()
  })

  afterEach(() => {
    cleanup()
  })

  it('未启用态：校验口令规则并按原始字符启用应用锁', async () => {
    const initial = makeStatus({ enabled: false })
    const enabledDto = makeStatus({ enabled: true, idleTimeoutMinutes: 30, lockOnStartup: true, lockVaultOnLock: false })
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'app_lock_status') return initial
      if (cmd === 'app_lock_enable') return enabledDto
      return undefined
    })

    render(<AppLockSettingsSection />)
    await waitFor(() => {
      expect(screen.getByTestId('settings-app-lock-enable-form')).toBeTruthy()
    })

    fireEvent.change(screen.getByTestId('settings-app-lock-enable-pass'), {
      target: { value: '12345' },
    })
    fireEvent.change(screen.getByTestId('settings-app-lock-enable-confirm'), {
      target: { value: '12345' },
    })
    fireEvent.submit(screen.getByTestId('settings-app-lock-enable-form'))
    expect(screen.getByTestId('settings-app-lock-error').textContent).toContain('6')

    // 原始前后空格不被 trim
    fireEvent.change(screen.getByTestId('settings-app-lock-enable-pass'), {
      target: { value: ' abc123 ' },
    })
    fireEvent.change(screen.getByTestId('settings-app-lock-enable-confirm'), {
      target: { value: ' abc123 ' },
    })
    fireEvent.change(screen.getByTestId('settings-app-lock-enable-timeout'), {
      target: { value: '30' },
    })
    await act(async () => {
      fireEvent.submit(screen.getByTestId('settings-app-lock-enable-form'))
    })
    expect(invokeMock).toHaveBeenCalledWith('app_lock_enable', {
      passphrase: ' abc123 ',
      idleTimeoutMinutes: 30,
      lockOnStartup: true,
      lockVaultOnLock: false,
    })
  })

  it('已启用态：收紧策略即时生效；放宽策略（含 lockVaultOnLock: true->false）强制验旧', async () => {
    const enabled = makeStatus({
      enabled: true,
      idleTimeoutMinutes: 15,
      lockOnStartup: true,
      lockVaultOnLock: true,
    })
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'app_lock_status') return enabled
      if (cmd === 'app_lock_update_settings') return { ...enabled, idleTimeoutMinutes: 5 }
      return undefined
    })

    render(<AppLockSettingsSection />)
    await waitFor(() => {
      expect(screen.getByTestId('settings-app-lock-policy-form')).toBeTruthy()
    })

    // 收紧（15 -> 5 分钟）无需口令框
    fireEvent.change(screen.getByTestId('settings-app-lock-timeout'), { target: { value: '5' } })
    expect(screen.queryByTestId('settings-app-lock-policy-pass-block')).toBeNull()

    await act(async () => {
      fireEvent.submit(screen.getByTestId('settings-app-lock-policy-form'))
    })
    expect(invokeMock).toHaveBeenCalledWith('app_lock_update_settings', {
      idleTimeoutMinutes: 5,
      lockOnStartup: true,
      lockVaultOnLock: true,
    })

    // I-3：关闭 lockVaultOnLock (true -> false) 必须展示当前锁屏口令校验框！
    fireEvent.change(screen.getByTestId('settings-app-lock-timeout'), { target: { value: '15' } })
    const vaultCheckbox = screen.getByTestId('settings-app-lock-vault') as HTMLInputElement
    expect(vaultCheckbox.checked).toBe(true)
    fireEvent.click(vaultCheckbox)
    expect(screen.getByTestId('settings-app-lock-policy-pass-block')).toBeTruthy()

    // 未输入口令直接提交报错
    fireEvent.submit(screen.getByTestId('settings-app-lock-policy-form'))
    expect(screen.getByTestId('settings-app-lock-error').textContent).toContain('当前锁屏口令')

    fireEvent.change(screen.getByTestId('settings-app-lock-policy-pass'), {
      target: { value: 'current-pass' },
    })
    await act(async () => {
      fireEvent.submit(screen.getByTestId('settings-app-lock-policy-form'))
    })
    expect(invokeMock).toHaveBeenCalledWith('app_lock_update_settings', {
      idleTimeoutMinutes: 15,
      lockOnStartup: true,
      lockVaultOnLock: false,
      currentPassphrase: 'current-pass',
    })
  })

  it('settingsChangeRequiresPassphrase 与后端规则完全镜像（含 lockVaultOnLock: true->false）', () => {
    const base = { idleTimeoutMinutes: 15, lockOnStartup: true, lockVaultOnLock: false }
    expect(settingsChangeRequiresPassphrase(base, { ...base, idleTimeoutMinutes: 5 })).toBe(false)
    expect(settingsChangeRequiresPassphrase(base, { ...base, idleTimeoutMinutes: 30 })).toBe(true)
    expect(settingsChangeRequiresPassphrase(base, { ...base, idleTimeoutMinutes: 0 })).toBe(true)
    expect(settingsChangeRequiresPassphrase(base, { ...base, lockOnStartup: false })).toBe(true)
    expect(settingsChangeRequiresPassphrase(base, { ...base, lockVaultOnLock: true })).toBe(false)
    expect(
      settingsChangeRequiresPassphrase(
        { ...base, lockVaultOnLock: true },
        { ...base, lockVaultOnLock: false },
      ),
    ).toBe(true)
  })

  it('共享退避倒计时同时禁用放宽策略、改密与关闭提交按钮，且关闭无原生 confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    const enabled = makeStatus({
      enabled: true,
      idleTimeoutMinutes: 15,
      lockOnStartup: true,
      lockVaultOnLock: false,
      retryAfterSecs: 20,
      failedAttempts: 5,
    })
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'app_lock_status') return enabled
      return undefined
    })

    render(<AppLockSettingsSection />)
    await waitFor(() => {
      expect(screen.getByTestId('settings-app-lock-cooldown').textContent).toContain('20')
    })

    // 放宽策略按钮禁用
    fireEvent.click(screen.getByTestId('settings-app-lock-startup'))
    expect(
      (screen.getByTestId('settings-app-lock-policy-save') as HTMLButtonElement).disabled,
    ).toBe(true)

    // 改密按钮禁用
    fireEvent.click(screen.getByTestId('settings-app-lock-change-toggle'))
    expect(
      (screen.getByTestId('settings-app-lock-change-submit') as HTMLButtonElement).disabled,
    ).toBe(true)

    // 关闭按钮禁用（内联确认，无 window.confirm）
    fireEvent.click(screen.getByTestId('settings-app-lock-disable-toggle'))
    expect(
      (screen.getByTestId('settings-app-lock-disable-submit') as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(confirmSpy).not.toHaveBeenCalled()
    confirmSpy.mockRestore()
  })

  it('全部 12 个后端错误码均有本地化文案键且非空', () => {
    const codes: AppLockErrorCode[] = [
      'locked',
      'bad_passphrase',
      'weak_passphrase',
      'throttled',
      'busy',
      'corrupt',
      'invalid_state',
      'vault_locked',
      'vault_corrupt',
      'bad_vault_master',
      'confirm_mismatch',
      'io',
    ]
    for (const code of codes) {
      const key = appLockErrorMessageKey(code)
      const text = i18n.t(key, { seconds: 15 })
      expect(text).not.toBe(key)
      expect(text.length).toBeGreaterThan(0)
    }
  })

  it('status === null 显示加载态而非误显启用表单（I-4）', () => {
    invokeMock.mockImplementation(() => new Promise(() => {}))
    render(<AppLockSettingsSection />)
    expect(screen.getByTestId('settings-app-lock-loading')).toBeTruthy()
    expect(screen.queryByTestId('settings-app-lock-enable-form')).toBeNull()
  })

  it('新 status 对象（策略标量不变）不重置脏草稿；切换子表单与放宽归零清空临时口令（I-4 / M-3）', async () => {
    const enabled = makeStatus({
      enabled: true,
      idleTimeoutMinutes: 15,
      lockOnStartup: true,
      lockVaultOnLock: false,
    })
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'app_lock_status') return enabled
      return undefined
    })

    render(<AppLockSettingsSection />)
    await waitFor(() => {
      expect(screen.getByTestId('settings-app-lock-policy-form')).toBeTruthy()
    })

    // 编辑草稿：15 -> 30 分钟（放宽）并键入临时校验口令
    const timeoutSelect = screen.getByTestId('settings-app-lock-timeout') as HTMLSelectElement
    fireEvent.change(timeoutSelect, { target: { value: '30' } })
    const policyPass = screen.getByTestId('settings-app-lock-policy-pass') as HTMLInputElement
    fireEvent.change(policyPass, { target: { value: 'my-temp-pass' } })

    // M-3：policyPass 显隐按钮可用且回焦
    fireEvent.click(screen.getByTestId('settings-app-lock-policy-pass-toggle'))
    expect(policyPass.type).toBe('text')
    expect(document.activeElement).toBe(policyPass)

    // 传入相同标量的新对象引用（如 focus 刷新）：绝不丢弃用户正在编辑的草稿！
    await act(async () => {
      useAppLockStore.getState().applyStatus({ ...enabled })
    })
    expect(timeoutSelect.value).toBe('30')
    expect(policyPass.value).toBe('my-temp-pass')

    // 改回 15（policyNeedsPassphrase 归零）后再放宽到 30：旧口令必须已被清空
    fireEvent.change(timeoutSelect, { target: { value: '15' } })
    fireEvent.change(timeoutSelect, { target: { value: '30' } })
    expect((screen.getByTestId('settings-app-lock-policy-pass') as HTMLInputElement).value).toBe('')

    // 切换改密 -> 关闭应用锁 -> 切回改密：旧口令必须已清空；M-3 关闭表单显隐可用
    fireEvent.click(screen.getByTestId('settings-app-lock-change-toggle'))
    fireEvent.change(screen.getByTestId('settings-app-lock-change-current'), {
      target: { value: 'old-pass-1' },
    })
    fireEvent.click(screen.getByTestId('settings-app-lock-disable-toggle'))
    const disableInput = screen.getByTestId('settings-app-lock-disable-current') as HTMLInputElement
    fireEvent.change(disableInput, { target: { value: 'disable-pass' } })
    fireEvent.click(screen.getByTestId('settings-app-lock-disable-pass-toggle'))
    expect(disableInput.type).toBe('text')
    expect(document.activeElement).toBe(disableInput)

    fireEvent.click(screen.getByTestId('settings-app-lock-change-toggle'))
    expect((screen.getByTestId('settings-app-lock-change-current') as HTMLInputElement).value).toBe('')
  })
})
