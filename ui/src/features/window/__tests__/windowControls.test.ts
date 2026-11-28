//! windowControls 窗口控制平台层（F3 新增部分）测试：
//! - `setTrayEnabled`：非 Tauri 环境（无 __TAURI_INTERNALS__）无操作并视为
//!   成功；Tauri 环境经 `tray_set_enabled` 命令透传布尔；调用失败不抛错，
//!   返回 false 供「托盘不可用则不隐藏窗口」的调用方降级。
//! `@tauri-apps/api/core` mock 隔离 IPC，其余函数沿用既有实现语义
//! （非 Tauri 环境无操作）由既有 App 级测试间接覆盖。

import { afterEach, describe, expect, it, vi } from 'vitest'

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))

import {
  destroyWindow,
  hideWindow,
  setTrayEnabled,
} from '../../../platform/windowControls'

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
})

describe('setTrayEnabled 托盘开关同步（F3）', () => {
  it('非 Tauri 环境（无 __TAURI_INTERNALS__）：无操作、不抛错、视为成功', async () => {
    await expect(setTrayEnabled(true)).resolves.toBe(true)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('Tauri 环境：透传 tray_set_enabled 布尔参数并返回成功', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    invokeMock.mockResolvedValue(undefined)
    await expect(setTrayEnabled(true)).resolves.toBe(true)
    expect(invokeMock).toHaveBeenCalledWith('tray_set_enabled', { enabled: true })
    await expect(setTrayEnabled(false)).resolves.toBe(true)
    expect(invokeMock).toHaveBeenLastCalledWith('tray_set_enabled', { enabled: false })
  })

  it('命令失败不抛错、返回 false（调用方据此决定是否隐藏窗口）', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    invokeMock.mockRejectedValue(new Error('backend unavailable'))
    await expect(setTrayEnabled(true)).resolves.toBe(false)
  })
})

describe('hideWindow/destroyWindow 非 Tauri 守卫（F3）', () => {
  it('无 __TAURI_INTERNALS__ 时无操作、不抛错', async () => {
    await expect(hideWindow()).resolves.toBeUndefined()
    await expect(destroyWindow()).resolves.toBeUndefined()
    expect(invokeMock).not.toHaveBeenCalled()
  })
})
