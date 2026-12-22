//! M3 B4 评审 I-2 回归：真实 `writeClipboardText` 与 60s 自有敏感剪贴板标记联动测试。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeClipboardText } from '../../terminal/clipboard'
import { useAppLockStore } from '../appLockStore'
import { getSensitiveClipboardSnapshot } from '../sensitiveClipboard'

describe('sensitiveClipboard + writeClipboardText 联动（I-2）', () => {
  const writeTextMock = vi.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    useAppLockStore.getState().resetForTest()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: writeTextMock,
        readText: vi.fn().mockResolvedValue(''),
      },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('TOTP 敏感复制后 60s 内执行普通复制，锁屏绝不清空新复制的非敏感文本', async () => {
    const okSensitive = await writeClipboardText('123456', { sensitive: true })
    expect(okSensitive).toBe(true)
    expect(getSensitiveClipboardSnapshot().owned).toBe(true)

    // 用户随后在应用内复制了普通文本（例如主机地址）
    const okNormal = await writeClipboardText('10.0.0.8:22')
    expect(okNormal).toBe(true)
    expect(getSensitiveClipboardSnapshot().owned).toBe(false)

    writeTextMock.mockClear()
    const cleared = await useAppLockStore.getState().clearOwnedSensitiveClipboardIfNeeded()
    expect(cleared).toBe(false)
    expect(writeTextMock).not.toHaveBeenCalled()
  })

  it('TOTP 敏感复制后 60s 内未发生普通复制，锁屏覆写清空一次', async () => {
    await writeClipboardText('654321', { sensitive: true })
    expect(getSensitiveClipboardSnapshot().owned).toBe(true)

    writeTextMock.mockClear()
    const cleared = await useAppLockStore.getState().clearOwnedSensitiveClipboardIfNeeded()
    expect(cleared).toBe(true)
    expect(writeTextMock).toHaveBeenCalledWith('')
    expect(getSensitiveClipboardSnapshot().owned).toBe(false)
  })
})
