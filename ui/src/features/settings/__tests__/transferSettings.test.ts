//! 传输设置 store 测试（F5 Task 5-2）。
//!
//! 契约：
//! - 键固定为 `tk-transfer-settings`，值 `{concurrency: number}`；默认 3；
//! - 仅接受 1–5 的整数；损坏/越界逐字段回退默认 3；
//! - `setConcurrency` 对非法值无操作，相同值不重复写盘，写盘失败静默；
//! - `applyTransferConcurrency()` 调用 `transfer_set_concurrency`，失败抛出；
//!   模块级 promise chain 串行化调用，避免启动时旧值覆盖刚改的新值。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import {
  DEFAULT_TRANSFER_SETTINGS,
  TRANSFER_SETTINGS_STORAGE_KEY,
  applyTransferConcurrency,
  parseTransferSettings,
  readTransferSettings,
  useTransferSettingsStore,
} from '../transferSettings'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

function seed(raw: string | null): void {
  if (raw === null) {
    window.localStorage.removeItem(TRANSFER_SETTINGS_STORAGE_KEY)
  } else {
    window.localStorage.setItem(TRANSFER_SETTINGS_STORAGE_KEY, raw)
  }
}

function stored(): unknown {
  const raw = window.localStorage.getItem(TRANSFER_SETTINGS_STORAGE_KEY)
  return raw === null ? null : JSON.parse(raw)
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  window.localStorage.clear()
  useTransferSettingsStore.setState({
    settings: { ...DEFAULT_TRANSFER_SETTINGS },
  })
  invokeMock.mockReset()
  invokeMock.mockResolvedValue(undefined)
})

describe('持久化键与默认值', () => {
  it('键名固定为 tk-transfer-settings，默认并发 3', () => {
    expect(TRANSFER_SETTINGS_STORAGE_KEY).toBe('tk-transfer-settings')
    expect(DEFAULT_TRANSFER_SETTINGS).toEqual({ concurrency: 3 })
  })

  it('无持久化值时 load() 得到默认 3', () => {
    seed(null)
    useTransferSettingsStore.getState().load()
    expect(useTransferSettingsStore.getState().settings).toEqual({ concurrency: 3 })
  })
})

describe('解析与损坏回退', () => {
  it('接受 1–5 的整数', () => {
    for (const concurrency of [1, 2, 3, 4, 5]) {
      expect(parseTransferSettings({ concurrency })).toEqual({ concurrency })
    }
  })

  it('越界/非整数/非数字逐字段回退默认', () => {
    for (const concurrency of [0, 6, -1, 1.5, 3.5, Number.NaN, Number.POSITIVE_INFINITY, '3', true, null, undefined]) {
      expect(parseTransferSettings({ concurrency })).toEqual({ concurrency: 3 })
    }
  })

  it('非对象/空字段载荷回退默认', () => {
    for (const value of [null, undefined, 42, 'x', [], {}, { other: 4 }]) {
      expect(parseTransferSettings(value)).toEqual({ concurrency: 3 })
    }
  })

  it('持久化坏 JSON / 越界值 → 3', () => {
    for (const raw of ['{bad', 'null', '[]', '"3"', '42', '{"concurrency":0}', '{"concurrency":6}', '{"concurrency":"4"}']) {
      seed(raw)
      useTransferSettingsStore.getState().load()
      expect(useTransferSettingsStore.getState().settings).toEqual({
        concurrency: 3,
      })
    }
  })

  it('读取合法持久化值', () => {
    seed(JSON.stringify({ concurrency: 5 }))
    expect(readTransferSettings()).toEqual({ concurrency: 5 })
    useTransferSettingsStore.getState().load()
    expect(useTransferSettingsStore.getState().settings).toEqual({ concurrency: 5 })
  })
})

describe('setConcurrency', () => {
  it('合法值写入内存并持久化', () => {
    useTransferSettingsStore.getState().setConcurrency(4)
    expect(useTransferSettingsStore.getState().settings).toEqual({
      concurrency: 4,
    })
    expect(stored()).toEqual({ concurrency: 4 })
  })

  it('非法值无操作（0/6/1.5/非整数）', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    for (const invalid of [0, 6, -1, 1.5, Number.NaN]) {
      useTransferSettingsStore.getState().setConcurrency(invalid)
      expect(useTransferSettingsStore.getState().settings).toEqual({
        concurrency: 3,
      })
    }
    expect(setItem).not.toHaveBeenCalled()
    setItem.mockRestore()
  })

  it('相同值不重复写盘', () => {
    useTransferSettingsStore.getState().setConcurrency(3)
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    useTransferSettingsStore.getState().setConcurrency(3)
    expect(setItem).not.toHaveBeenCalled()
    setItem.mockRestore()
  })

  it('写盘失败静默但内存生效', () => {
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota exceeded')
      })
    expect(() =>
      useTransferSettingsStore.getState().setConcurrency(2),
    ).not.toThrow()
    expect(useTransferSettingsStore.getState().settings).toEqual({
      concurrency: 2,
    })
    setItem.mockRestore()
  })
})

describe('applyTransferConcurrency', () => {
  it('调用 transfer_set_concurrency 并传 {limit}', async () => {
    await applyTransferConcurrency(4)
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith('transfer_set_concurrency', {
      limit: 4,
    })
  })

  it('失败向上抛出（供设置页显示错误）', async () => {
    invokeMock.mockRejectedValueOnce(new Error('backend rejected'))
    await expect(applyTransferConcurrency(4)).rejects.toThrow('backend rejected')
  })

  it('串行化调用：前一个完成后才发下一个，顺序保持', async () => {
    const first = deferred<undefined>()
    invokeMock.mockReset()
    invokeMock.mockImplementationOnce(() => first.promise)

    const firstCall = applyTransferConcurrency(2)
    const secondCall = applyTransferConcurrency(4)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'transfer_set_concurrency', {
      limit: 2,
    })

    first.resolve(undefined)
    await firstCall
    await secondCall
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'transfer_set_concurrency', {
      limit: 4,
    })
  })

  it('一次失败不阻塞后续调用', async () => {
    invokeMock.mockRejectedValueOnce(new Error('boom'))
    const first = applyTransferConcurrency(2)
    const second = applyTransferConcurrency(5)
    await expect(first).rejects.toThrow('boom')
    await expect(second).resolves.toBeUndefined()
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'transfer_set_concurrency', {
      limit: 5,
    })
  })
})