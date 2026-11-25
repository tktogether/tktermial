//! 传输设置 store 测试（F5 Task 5-2 / 5-3a / 5-3b）。
//!
//! 契约：
//! - 键固定为 `tk-transfer-settings`，值 `{concurrency, bandwidthKBps,
//!   verifySha256}`；默认并发 3、带宽 0（不限）、完成校验关闭；
//! - 并发仅接受 1–5 的整数；带宽仅接受 0 或 64–1_048_576 的整数 KB/s；
//!   完成校验仅接受布尔值；损坏/越界逐字段回退默认；
//! - 各 setter 对非法值无操作，相同值不重复写盘，写盘必须保留其他字段
//!   （5-2 评审 Minor #9）；
//! - `applyTransferConcurrency()` / `applyTransferBandwidth()` /
//!   `applyTransferSha256()` 调对应命令，失败抛出；共用模块级 promise
//!   chain 串行化，避免启动时旧值覆盖新值。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import {
  DEFAULT_TRANSFER_SETTINGS,
  TRANSFER_BANDWIDTH_MAX,
  TRANSFER_BANDWIDTH_MIN,
  TRANSFER_SETTINGS_STORAGE_KEY,
  TRANSFER_VERIFY_SHA256_DEFAULT,
  applyTransferBandwidth,
  applyTransferConcurrency,
  applyTransferSha256,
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
  it('键名固定为 tk-transfer-settings，默认并发 3、带宽 0、校验关闭', () => {
    expect(TRANSFER_SETTINGS_STORAGE_KEY).toBe('tk-transfer-settings')
    expect(DEFAULT_TRANSFER_SETTINGS).toEqual({
      concurrency: 3,
      bandwidthKBps: 0,
      verifySha256: false,
    })
    expect(TRANSFER_BANDWIDTH_MIN).toBe(64)
    expect(TRANSFER_BANDWIDTH_MAX).toBe(1_048_576)
    expect(TRANSFER_VERIFY_SHA256_DEFAULT).toBe(false)
  })

  it('无持久化值时 load() 得到默认值', () => {
    seed(null)
    useTransferSettingsStore.getState().load()
    expect(useTransferSettingsStore.getState().settings).toEqual({
      concurrency: 3,
      bandwidthKBps: 0,
      verifySha256: false,
    })
  })
})

describe('解析与损坏回退', () => {
  it('接受 1–5 的整数并发与 0/64–1048576 的整数带宽', () => {
    for (const concurrency of [1, 2, 3, 4, 5]) {
      expect(
        parseTransferSettings({
          concurrency,
          bandwidthKBps: 0,
          verifySha256: false,
        }),
      ).toEqual({ concurrency, bandwidthKBps: 0, verifySha256: false })
    }
    for (const bandwidthKBps of [0, 64, 512, 1_048_576]) {
      expect(
        parseTransferSettings({
          concurrency: 3,
          bandwidthKBps,
          verifySha256: true,
        }),
      ).toEqual({ concurrency: 3, bandwidthKBps, verifySha256: true })
    }
  })

  it('并发越界/非整数回退 3，其他字段保持有效值', () => {
    for (const concurrency of [
      0,
      6,
      -1,
      1.5,
      3.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '3',
      true,
      null,
      undefined,
    ]) {
      expect(
        parseTransferSettings({
          concurrency,
          bandwidthKBps: 512,
          verifySha256: true,
        }),
      ).toEqual({ concurrency: 3, bandwidthKBps: 512, verifySha256: true })
    }
  })

  it('带宽非法（63/1048577/小数/NaN/非数字）回退 0，其他字段保持有效值', () => {
    for (const bandwidthKBps of [
      1,
      63,
      1_048_577,
      512.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '512',
      true,
      null,
      undefined,
    ]) {
      expect(
        parseTransferSettings({
          concurrency: 5,
          bandwidthKBps,
          verifySha256: true,
        }),
      ).toEqual({ concurrency: 5, bandwidthKBps: 0, verifySha256: true })
    }
  })

  it('完成校验非布尔回退 false，其他字段保持有效值', () => {
    for (const verifySha256 of [
      'true',
      'false',
      1,
      0,
      null,
      undefined,
      {},
      [],
    ]) {
      expect(
        parseTransferSettings({
          concurrency: 4,
          bandwidthKBps: 1024,
          verifySha256,
        }),
      ).toEqual({ concurrency: 4, bandwidthKBps: 1024, verifySha256: false })
    }
  })

  it('非对象/空字段载荷回退默认', () => {
    for (const value of [null, undefined, 42, 'x', [], {}, { other: 4 }]) {
      expect(parseTransferSettings(value)).toEqual({
        concurrency: 3,
        bandwidthKBps: 0,
        verifySha256: false,
      })
    }
  })

  it('逐字段解析：一侧损坏不影响其他字段', () => {
    expect(
      parseTransferSettings({
        concurrency: 0,
        bandwidthKBps: 1024,
        verifySha256: true,
      }),
    ).toEqual({ concurrency: 3, bandwidthKBps: 1024, verifySha256: true })
    expect(
      parseTransferSettings({
        concurrency: 4,
        bandwidthKBps: 63,
        verifySha256: true,
      }),
    ).toEqual({ concurrency: 4, bandwidthKBps: 0, verifySha256: true })
    expect(
      parseTransferSettings({
        concurrency: 4,
        bandwidthKBps: 512,
        verifySha256: 'yes',
      }),
    ).toEqual({ concurrency: 4, bandwidthKBps: 512, verifySha256: false })
  })

  it('持久化坏 JSON / 越界值 → 默认', () => {
    for (const raw of [
      '{bad',
      'null',
      '[]',
      '"3"',
      '42',
      '{"concurrency":0}',
      '{"concurrency":6}',
      '{"concurrency":"4"}',
      '{"bandwidthKBps":63}',
      '{"bandwidthKBps":1048577}',
      '{"verifySha256":"true"}',
      '{"verifySha256":1}',
    ]) {
      seed(raw)
      useTransferSettingsStore.getState().load()
      expect(useTransferSettingsStore.getState().settings).toEqual({
        concurrency: 3,
        bandwidthKBps: 0,
        verifySha256: false,
      })
    }
  })

  it('读取合法持久化值（含三字段）', () => {
    seed(
      JSON.stringify({
        concurrency: 5,
        bandwidthKBps: 2048,
        verifySha256: true,
      }),
    )
    expect(readTransferSettings()).toEqual({
      concurrency: 5,
      bandwidthKBps: 2048,
      verifySha256: true,
    })
    useTransferSettingsStore.getState().load()
    expect(useTransferSettingsStore.getState().settings).toEqual({
      concurrency: 5,
      bandwidthKBps: 2048,
      verifySha256: true,
    })
  })

  it('旧版两字段载荷读取后补全 verifySha256=false', () => {
    seed(JSON.stringify({ concurrency: 2, bandwidthKBps: 128 }))
    expect(readTransferSettings()).toEqual({
      concurrency: 2,
      bandwidthKBps: 128,
      verifySha256: false,
    })
  })
})

describe('setConcurrency', () => {
  it('合法值写入内存并持久化，且保留 bandwidthKBps 与 verifySha256', () => {
    useTransferSettingsStore.getState().setBandwidthKBps(512)
    useTransferSettingsStore.getState().setVerifySha256(true)
    useTransferSettingsStore.getState().setConcurrency(4)
    expect(useTransferSettingsStore.getState().settings).toEqual({
      concurrency: 4,
      bandwidthKBps: 512,
      verifySha256: true,
    })
    expect(stored()).toEqual({
      concurrency: 4,
      bandwidthKBps: 512,
      verifySha256: true,
    })
  })

  it('非法值无操作（0/6/1.5/非整数）', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    for (const invalid of [0, 6, -1, 1.5, Number.NaN]) {
      useTransferSettingsStore.getState().setConcurrency(invalid)
      expect(useTransferSettingsStore.getState().settings).toEqual({
        concurrency: 3,
        bandwidthKBps: 0,
        verifySha256: false,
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
      bandwidthKBps: 0,
      verifySha256: false,
    })
    setItem.mockRestore()
  })
})

describe('setBandwidthKBps', () => {
  it('边界 0/64/1048576 写入内存并持久化，且保留 concurrency 与 verifySha256', () => {
    for (const bandwidthKBps of [0, 64, 1_048_576]) {
      // 每轮从不同的现值开始，保证每次都实际写盘（相同值不重复写）。
      useTransferSettingsStore.setState({
        settings: {
          concurrency: 5,
          bandwidthKBps: bandwidthKBps === 0 ? 128 : 0,
          verifySha256: true,
        },
      })
      useTransferSettingsStore.getState().setBandwidthKBps(bandwidthKBps)
      expect(useTransferSettingsStore.getState().settings).toEqual({
        concurrency: 5,
        bandwidthKBps,
        verifySha256: true,
      })
      expect(stored()).toEqual({
        concurrency: 5,
        bandwidthKBps,
        verifySha256: true,
      })
    }
  })

  it('非法值（1/63/1048577/小数/NaN）无操作', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    for (const invalid of [
      1,
      63,
      1_048_577,
      512.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      useTransferSettingsStore.getState().setBandwidthKBps(invalid)
      expect(useTransferSettingsStore.getState().settings).toEqual({
        concurrency: 3,
        bandwidthKBps: 0,
        verifySha256: false,
      })
    }
    expect(setItem).not.toHaveBeenCalled()
    setItem.mockRestore()
  })

  it('相同值不重复写盘', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    useTransferSettingsStore.getState().setBandwidthKBps(0)
    expect(setItem).not.toHaveBeenCalled()
    setItem.mockRestore()
  })
})

describe('setVerifySha256', () => {
  it('默认关闭；开启后写入内存并持久化，保留并发与带宽', () => {
    useTransferSettingsStore.setState({
      settings: { concurrency: 4, bandwidthKBps: 512, verifySha256: false },
    })
    useTransferSettingsStore.getState().setVerifySha256(true)
    expect(useTransferSettingsStore.getState().settings).toEqual({
      concurrency: 4,
      bandwidthKBps: 512,
      verifySha256: true,
    })
    expect(stored()).toEqual({
      concurrency: 4,
      bandwidthKBps: 512,
      verifySha256: true,
    })
    expect(readTransferSettings().verifySha256).toBe(true)
  })

  it('关闭同样写盘（true → false）', () => {
    useTransferSettingsStore.setState({
      settings: { concurrency: 3, bandwidthKBps: 0, verifySha256: true },
    })
    useTransferSettingsStore.getState().setVerifySha256(false)
    expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(
      false,
    )
    expect(stored()).toEqual({
      concurrency: 3,
      bandwidthKBps: 0,
      verifySha256: false,
    })
  })

  it('非布尔值无操作', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    for (const invalid of ['true', 1, 0, null, undefined, {}, []]) {
      // 类型层禁止，运行时防御（持久化/外部调用可能传入非法值）。
      useTransferSettingsStore
        .getState()
        .setVerifySha256(invalid as unknown as boolean)
      expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(
        false,
      )
    }
    expect(setItem).not.toHaveBeenCalled()
    setItem.mockRestore()
  })

  it('相同值不重复写盘', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    useTransferSettingsStore.getState().setVerifySha256(false)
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
      useTransferSettingsStore.getState().setVerifySha256(true),
    ).not.toThrow()
    expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(true)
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

describe('applyTransferBandwidth', () => {
  it('调用 transfer_set_bandwidth 并传 {kbps}', async () => {
    await applyTransferBandwidth(512)
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith('transfer_set_bandwidth', {
      kbps: 512,
    })
  })

  it('0 表示不限也照常下发', async () => {
    await applyTransferBandwidth(0)
    expect(invokeMock).toHaveBeenCalledWith('transfer_set_bandwidth', {
      kbps: 0,
    })
  })

  it('失败向上抛出（供设置页显示错误）', async () => {
    invokeMock.mockRejectedValueOnce(new Error('backend rejected'))
    await expect(applyTransferBandwidth(512)).rejects.toThrow(
      'backend rejected',
    )
  })

  it('与并发共用串行链：并发调用完成后带宽调用才发出', async () => {
    const first = deferred<undefined>()
    invokeMock.mockReset()
    invokeMock.mockImplementationOnce(() => first.promise)

    const concurrencyCall = applyTransferConcurrency(2)
    const bandwidthCall = applyTransferBandwidth(512)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'transfer_set_concurrency', {
      limit: 2,
    })

    first.resolve(undefined)
    await concurrencyCall
    await bandwidthCall
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'transfer_set_bandwidth', {
      kbps: 512,
    })
  })

  it('失败不阻塞后续调用', async () => {
    invokeMock.mockRejectedValueOnce(new Error('boom'))
    const first = applyTransferBandwidth(512)
    const second = applyTransferBandwidth(0)
    await expect(first).rejects.toThrow('boom')
    await expect(second).resolves.toBeUndefined()
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'transfer_set_bandwidth', {
      kbps: 0,
    })
  })
})

describe('applyTransferSha256', () => {
  it('调用 transfer_set_sha256 并传 {enabled:true}', async () => {
    await applyTransferSha256(true)
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith('transfer_set_sha256', {
      enabled: true,
    })
  })

  it('关闭也照常下发 {enabled:false}', async () => {
    await applyTransferSha256(false)
    expect(invokeMock).toHaveBeenCalledWith('transfer_set_sha256', {
      enabled: false,
    })
  })

  it('失败向上抛出（供设置页显示错误）', async () => {
    invokeMock.mockRejectedValueOnce(new Error('backend rejected'))
    await expect(applyTransferSha256(true)).rejects.toThrow('backend rejected')
  })

  it('与并发/带宽共用串行链：前序完成后才发出', async () => {
    const first = deferred<undefined>()
    invokeMock.mockReset()
    invokeMock.mockImplementationOnce(() => first.promise)

    const concurrencyCall = applyTransferConcurrency(2)
    const bandwidthCall = applyTransferBandwidth(512)
    const shaCall = applyTransferSha256(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(invokeMock).toHaveBeenCalledTimes(1)

    first.resolve(undefined)
    await concurrencyCall
    await bandwidthCall
    await shaCall
    expect(invokeMock).toHaveBeenCalledTimes(3)
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'transfer_set_bandwidth', {
      kbps: 512,
    })
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'transfer_set_sha256', {
      enabled: true,
    })
  })

  it('失败不阻塞后续调用', async () => {
    invokeMock.mockRejectedValueOnce(new Error('boom'))
    const first = applyTransferSha256(true)
    const second = applyTransferSha256(false)
    await expect(first).rejects.toThrow('boom')
    await expect(second).resolves.toBeUndefined()
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'transfer_set_sha256', {
      enabled: false,
    })
  })
})
