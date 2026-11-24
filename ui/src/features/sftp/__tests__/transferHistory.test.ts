//! 传输历史 store 测试（F2 Task 1 + 评审轮次 1）：
//!
//! - 只归档 done 行（failed/queued/running/restore-pending 不进入历史）；
//! - 稳定 `historyKey`：同进程同后端 id 复用同一 key；重启（进程 key 缓存
//!   清空）后同 id 新任务生成新 key，与旧历史共存；
//! - 记录只含路径/大小/时间/主机/会话/方向/结果，不含 error/指纹/partPath；
//! - 单条删除写墓碑、clear 写清空线、clearScoped 只清当前主机并写墓碑；
//!   recordDone 跳过被覆盖的 done，避免 reconcile 复活已删除/已清空记录；
//!   clear 后新完成记录仍归档；
//! - 墓碑/清空线持久化，重启后仍生效；旧记录无 historyKey 时迁移生成 key；
//! - 加载与设置变更均裁剪：先 retentionDays（默认 30 天，边界保留），再
//!   retentionCount（默认 200 条）；加载裁剪后回写一次历史键；
//! - 完全相同的 done 归档不重复写盘；
//! - remove/clearScoped/clear 只作用于历史键，绝不改动 `tk-transfers`；
//! - persistenceEnabled=false（popout 单写者）时只改内存不写 localStorage。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TRANSFER_HISTORY_SETTINGS,
  TRANSFER_HISTORY_CLEARED_AT_KEY,
  TRANSFER_HISTORY_SETTINGS_KEY,
  TRANSFER_HISTORY_STORAGE_KEY,
  TRANSFER_HISTORY_TOMBSTONES_KEY,
  useTransferHistoryStore,
  type TransferHistoryRecord,
} from '../transferHistory'
import { TRANSFER_STORAGE_KEY, type TransferItemView } from '../transferStore'

const NOW = 1_800_000_000_000
const DAY_MS = 86_400_000

function doneItem(patch: Partial<TransferItemView> = {}): TransferItemView {
  return {
    id: 7,
    sessionId: 3,
    hostId: 'host-a',
    direction: 'download',
    localPath: 'C:\\tmp\\a.bin',
    remotePath: '/srv/a.bin',
    state: 'done',
    bytesDone: 100,
    size: 100,
    speedBps: 0,
    ...patch,
  }
}

function record(patch: Partial<TransferHistoryRecord> = {}): TransferHistoryRecord {
  const id = patch.id ?? 7
  return {
    historyKey: `key-${id}`,
    id,
    sessionId: 3,
    hostId: 'host-a',
    direction: 'download',
    localPath: 'C:\\tmp\\a.bin',
    remotePath: '/srv/a.bin',
    size: 100,
    result: 'done',
    finishedAt: NOW,
    ...patch,
  }
}

function seedHistory(records: unknown[]): void {
  window.localStorage.setItem(TRANSFER_HISTORY_STORAGE_KEY, JSON.stringify(records))
}

function seedSettings(settings: unknown): void {
  window.localStorage.setItem(TRANSFER_HISTORY_SETTINGS_KEY, JSON.stringify(settings))
}

function storedHistory(): unknown {
  return parseStored(TRANSFER_HISTORY_STORAGE_KEY)
}

function storedSettings(): unknown {
  return parseStored(TRANSFER_HISTORY_SETTINGS_KEY)
}

function storedTombstones(): unknown {
  return parseStored(TRANSFER_HISTORY_TOMBSTONES_KEY)
}

function storedClearedAt(): unknown {
  return parseStored(TRANSFER_HISTORY_CLEARED_AT_KEY)
}

function parseStored(key: string): unknown {
  const raw = window.localStorage.getItem(key)
  return raw === null ? null : JSON.parse(raw)
}

function ids(): number[] {
  return useTransferHistoryStore.getState().records.map((entry) => entry.id)
}

/** 历史键写入次数（排除 tk-transfers/settings 等其它键）。 */
function historyWrites(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter(([key]) => key === TRANSFER_HISTORY_STORAGE_KEY).length
}

/** 模拟进程重启：清空全部内存状态（含进程内 id→historyKey 缓存）。 */
function simulateRestart(): void {
  useTransferHistoryStore.setState({
    records: [],
    settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
    tombstones: [],
    clearedAt: null,
    processKeys: {},
    persistenceEnabled: true,
  })
}

beforeEach(() => {
  window.localStorage.clear()
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
  simulateRestart()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('recordDone 归档与稳定 historyKey', () => {
  it('done 行归档为历史记录并按 historyKey upsert（同 id 覆盖）', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem(), NOW - 1000)

    let records = useTransferHistoryStore.getState().records
    expect(records).toHaveLength(1)
    const historyKey = records[0].historyKey
    expect(historyKey).toEqual(expect.any(String))
    expect(historyKey.length).toBeGreaterThan(0)
    expect(records[0]).toEqual(record({ historyKey, finishedAt: NOW - 1000 }))
    expect(storedHistory()).toEqual(records)

    // 同进程同 id 再次完成：复用同一 key 覆盖，不产生重复行。
    store.recordDone(doneItem({ size: 2048, localPath: 'C:\\tmp\\b.bin' }), NOW)
    records = useTransferHistoryStore.getState().records
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      historyKey,
      id: 7,
      size: 2048,
      localPath: 'C:\\tmp\\b.bin',
      finishedAt: NOW,
    })
    expect(storedHistory()).toEqual(records)
  })

  it('同进程同 id 重复 done 事件不新增记录且完全相同时不重复写盘', () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    const store = useTransferHistoryStore.getState()

    store.recordDone(doneItem(), NOW)
    store.recordDone(doneItem(), NOW)

    expect(useTransferHistoryStore.getState().records).toHaveLength(1)
    expect(historyWrites(setItemSpy)).toBe(1)
  })

  it('非 done 行不归档（failed/queued/running/restore-pending）', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ state: 'failed', error: 'boom' }), NOW)
    store.recordDone(doneItem({ state: 'queued' }), NOW)
    store.recordDone(doneItem({ state: 'running' }), NOW)
    store.recordDone(doneItem({ state: 'restore-pending' }), NOW)

    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBeNull()
  })

  it('历史记录只含约定字段（不含 error/指纹/partPath 等）', () => {
    useTransferHistoryStore.getState().recordDone(
      doneItem({
        error: 'secret-error',
        partPath: 'C:\\tmp\\a.bin.7.part',
        fingerprint: { size: 100, mtime_secs: 1 },
        createdAt: NOW - 5000,
      }),
      NOW,
    )

    const [entry] = useTransferHistoryStore.getState().records
    expect(Object.keys(entry).sort()).toEqual(
      [
        'direction',
        'finishedAt',
        'historyKey',
        'hostId',
        'id',
        'localPath',
        'remotePath',
        'result',
        'sessionId',
        'size',
      ].sort(),
    )
    expect(JSON.stringify(entry)).not.toMatch(/secret|fingerprint|partPath|error/i)
  })

  it('重启后同 id 新任务生成新 key，与旧历史共存', () => {
    // 旧进程留下的历史：id=1 已存在（旧 key）。
    seedHistory([record({ id: 1, historyKey: 'old-key', finishedAt: NOW - 5000 })])
    useTransferHistoryStore.getState().load()

    // 模拟重启：进程内 id→key 缓存清空，随后新任务复用后端 id=1 完成。
    simulateRestart()
    useTransferHistoryStore.getState().load()
    useTransferHistoryStore.getState().recordDone(doneItem({ id: 1 }), NOW)

    const records = useTransferHistoryStore.getState().records
    expect(records).toHaveLength(2)
    expect(records.map((entry) => entry.historyKey)).toContain('old-key')
    const fresh = records.find((entry) => entry.historyKey !== 'old-key')
    expect(fresh).toMatchObject({ id: 1, finishedAt: NOW })
  })

  it('同 id 旧历史不被新记录误抑制（旧记录未删除）', () => {
    seedHistory([
      record({ id: 1, historyKey: 'old-key', finishedAt: NOW - 5000 }),
    ])
    useTransferHistoryStore.getState().load()

    useTransferHistoryStore.getState().recordDone(doneItem({ id: 1 }), NOW)

    const records = useTransferHistoryStore.getState().records
    expect(records.map((entry) => entry.historyKey)).toContain('old-key')
    expect(records).toHaveLength(2)
  })
})

describe('load 与跨重启加载', () => {
  it('读取合法记录并按完成时间倒序；非法条目逐条丢弃', () => {
    seedHistory([
      record({ id: 1, finishedAt: NOW - 2000 }),
      record({ id: 2, finishedAt: NOW }),
      null,
      { ...record({ id: 3 }), direction: 'sideways' },
      { ...record({ id: 4 }), result: 'failed' },
      { ...record({ id: 5 }), sessionId: 0 },
      { ...record({ id: 6 }), finishedAt: -1 },
      { ...record({ id: 7 }), finishedAt: NOW + 1000 },
    ])

    useTransferHistoryStore.getState().load()

    expect(ids()).toEqual([7, 2, 1])
    expect(useTransferHistoryStore.getState().records[0]).toEqual(
      record({ id: 7, finishedAt: NOW + 1000 }),
    )
  })

  it('旧记录无 historyKey 时迁移生成 key 并回写历史键一次', () => {
    seedHistory([
      {
        id: 3,
        sessionId: 7,
        hostId: 'host-a',
        direction: 'download',
        localPath: 'C:\\tmp\\legacy.bin',
        remotePath: '/legacy.bin',
        size: 12,
        result: 'done',
        finishedAt: NOW,
      },
    ])
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    useTransferHistoryStore.getState().load()

    const [entry] = useTransferHistoryStore.getState().records
    expect(entry.historyKey).toEqual(expect.any(String))
    expect(entry.historyKey.length).toBeGreaterThan(0)
    const stored = storedHistory() as Array<Record<string, unknown>>
    expect(stored).toEqual([entry])
    expect(historyWrites(setItemSpy)).toBe(1)
  })

  it('坏 JSON / 非数组 / 非法 settings 降级为空与默认值，并清理坏历史键', () => {
    window.localStorage.setItem(TRANSFER_HISTORY_STORAGE_KEY, 'not-json{')
    window.localStorage.setItem(TRANSFER_HISTORY_SETTINGS_KEY, 'not-json{')

    expect(() => useTransferHistoryStore.getState().load()).not.toThrow()
    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(useTransferHistoryStore.getState().settings).toEqual(
      DEFAULT_TRANSFER_HISTORY_SETTINGS,
    )
    expect(storedHistory()).toEqual([])

    window.localStorage.setItem(TRANSFER_HISTORY_STORAGE_KEY, JSON.stringify({ records: [] }))
    useTransferHistoryStore.getState().load()
    expect(useTransferHistoryStore.getState().records).toEqual([])
  })

  it('settings 跨重启加载（正整数校验）', () => {
    seedSettings({ retentionDays: 7, retentionCount: 50 })
    useTransferHistoryStore.getState().load()
    expect(useTransferHistoryStore.getState().settings).toEqual({
      retentionDays: 7,
      retentionCount: 50,
    })

    seedSettings({ retentionDays: '30', retentionCount: 200 })
    useTransferHistoryStore.getState().load()
    expect(useTransferHistoryStore.getState().settings).toEqual(
      DEFAULT_TRANSFER_HISTORY_SETTINGS,
    )

    seedSettings({ retentionDays: 30, retentionCount: 0 })
    useTransferHistoryStore.getState().load()
    expect(useTransferHistoryStore.getState().settings).toEqual(
      DEFAULT_TRANSFER_HISTORY_SETTINGS,
    )
  })
})

describe('保留策略裁剪', () => {
  it('默认 30 天：边界保留、超过一天丢弃', () => {
    seedHistory([
      record({ id: 1, finishedAt: NOW - 30 * DAY_MS }),
      record({ id: 2, finishedAt: NOW - 30 * DAY_MS - 1 }),
      record({ id: 3, finishedAt: NOW }),
    ])

    useTransferHistoryStore.getState().load()

    expect(ids()).toEqual([3, 1])
  })

  it('默认 200 条：只保留最近 N 条', () => {
    const seeded = Array.from({ length: 205 }, (_, index) =>
      record({ id: index + 1, finishedAt: NOW - index * 1000 }),
    )
    seedHistory(seeded)

    useTransferHistoryStore.getState().load()

    const records = useTransferHistoryStore.getState().records
    expect(records).toHaveLength(200)
    expect(records[0].id).toBe(1)
    expect(records[199].id).toBe(200)
    expect(records.some((entry) => entry.id > 200)).toBe(false)
  })

  it('先按时间再按数量裁剪，裁剪后回写一次历史键', () => {
    seedSettings({ retentionDays: 30, retentionCount: 2 })
    seedHistory([
      record({ id: 1, finishedAt: NOW - 31 * DAY_MS }),
      record({ id: 2, finishedAt: NOW - 1000 }),
      record({ id: 3, finishedAt: NOW - 2000 }),
      record({ id: 4, finishedAt: NOW }),
    ])

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    useTransferHistoryStore.getState().load()

    expect(ids()).toEqual([4, 2])
    expect(storedHistory()).toEqual(useTransferHistoryStore.getState().records)
    // 裁剪后只回写一次；再 load 内容已规范，不再重复写盘。
    expect(historyWrites(setItemSpy)).toBe(1)
    setItemSpy.mockClear()
    useTransferHistoryStore.getState().load()
    expect(historyWrites(setItemSpy)).toBe(0)
  })

  it('setSettings 变更立即裁剪并持久化 settings 与 records', () => {
    const store = useTransferHistoryStore.getState()
    for (let index = 0; index < 5; index += 1) {
      store.recordDone(doneItem({ id: index + 1 }), NOW - index * 1000)
    }

    store.setSettings({ retentionCount: 2 })

    expect(useTransferHistoryStore.getState().settings).toEqual({
      retentionDays: 30,
      retentionCount: 2,
    })
    expect(ids()).toEqual([1, 2])
    expect(storedSettings()).toEqual({ retentionDays: 30, retentionCount: 2 })
    expect(storedHistory()).toEqual(useTransferHistoryStore.getState().records)
  })

  it('setSettings 拒绝非法值（0/负数/非整数/NaN）并保留原设置', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem(), NOW)

    store.setSettings({ retentionDays: 0, retentionCount: -1 })
    expect(useTransferHistoryStore.getState().settings).toEqual(
      DEFAULT_TRANSFER_HISTORY_SETTINGS,
    )

    store.setSettings({ retentionDays: 2.5, retentionCount: Number.NaN })
    expect(useTransferHistoryStore.getState().settings).toEqual(
      DEFAULT_TRANSFER_HISTORY_SETTINGS,
    )
    // 非法设置不得触发额外裁剪（记录仍在）。
    expect(useTransferHistoryStore.getState().records).toHaveLength(1)
  })

  it('setSettings 修改保留天数后立即按新窗口裁剪', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW - 2 * DAY_MS)
    store.recordDone(doneItem({ id: 2 }), NOW)

    store.setSettings({ retentionDays: 1 })

    expect(ids()).toEqual([2])
  })
})

describe('remove 墓碑与 clear 清空线', () => {
  it('remove 按 historyKey 删除并持久化墓碑；其它记录不受影响', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW - 1000)
    store.recordDone(doneItem({ id: 2 }), NOW)
    const first = useTransferHistoryStore.getState().records.find((entry) => entry.id === 1)
    expect(first).toBeDefined()

    store.remove(first!.historyKey)

    expect(ids()).toEqual([2])
    const records = useTransferHistoryStore.getState().records
    expect(storedHistory()).toEqual(records)
    const tombstones = useTransferHistoryStore.getState().tombstones
    expect(tombstones).toEqual([
      { historyKey: first!.historyKey, id: 1, finishedAt: NOW - 1000 },
    ])
    expect(storedTombstones()).toEqual(tombstones)
  })

  it('remove 后再次 recordDone 同 id 同完成时间不复活（墓碑抑制）', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW)
    const key = useTransferHistoryStore.getState().records[0].historyKey
    store.remove(key)

    store.recordDone(doneItem({ id: 1 }), NOW)

    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(storedHistory()).toEqual([])
  })

  it('remove 后同 id 新完成任务（重启新 key）可重新归档', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW)
    const key = useTransferHistoryStore.getState().records[0].historyKey
    store.remove(key)

    // 重启后同 id 新任务：进程 key 缓存清空，finishedAt 更晚。
    useTransferHistoryStore.setState({ processKeys: {} })
    store.recordDone(doneItem({ id: 1 }), NOW + 5000)

    const records = useTransferHistoryStore.getState().records
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ id: 1, finishedAt: NOW + 5000 })
    expect(records[0].historyKey).not.toBe(key)
  })

  it('remove 后同 id 更晚完成（同 key）不被墓碑误抑制', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW)
    const key = useTransferHistoryStore.getState().records[0].historyKey
    store.remove(key)

    // 不模拟重启（进程 key 缓存保留）：更晚的完成属于新记录，正常归档。
    store.recordDone(doneItem({ id: 1 }), NOW + 5000)

    const records = useTransferHistoryStore.getState().records
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      historyKey: key,
      id: 1,
      finishedAt: NOW + 5000,
    })
  })

  it('重启后墓碑仍生效（清空进程 key 缓存后同 id 同完成时间不复活）', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW)
    const key = useTransferHistoryStore.getState().records[0].historyKey
    store.remove(key)

    simulateRestart()
    useTransferHistoryStore.getState().load()
    expect(useTransferHistoryStore.getState().tombstones).toHaveLength(1)

    useTransferHistoryStore.getState().recordDone(doneItem({ id: 1 }), NOW)
    expect(useTransferHistoryStore.getState().records).toEqual([])
  })

  it('clear 清空记录、墓碑与清空线并持久化', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW - 1000)
    store.recordDone(doneItem({ id: 2 }), NOW)
    store.remove(useTransferHistoryStore.getState().records[0].historyKey)

    store.clear()

    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(useTransferHistoryStore.getState().tombstones).toEqual([])
    expect(useTransferHistoryStore.getState().clearedAt).toBe(NOW)
    expect(storedHistory()).toEqual([])
    expect(storedTombstones()).toEqual([])
    expect(storedClearedAt()).toBe(NOW)
  })

  it('clear 后旧 done（finishedAt <= clearedAt）被抑制，新 done 正常归档', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW - 1000)

    store.clear()
    store.recordDone(doneItem({ id: 1 }), NOW - 1000)
    expect(useTransferHistoryStore.getState().records).toEqual([])

    store.recordDone(doneItem({ id: 2 }), NOW + 1000)
    expect(ids()).toEqual([2])
  })

  it('重启后清空线仍生效：旧完成抑制、晚于清空线的新完成归档', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW - 1000)
    store.clear()

    simulateRestart()
    useTransferHistoryStore.getState().load()
    expect(useTransferHistoryStore.getState().clearedAt).toBe(NOW)

    useTransferHistoryStore.getState().recordDone(doneItem({ id: 1 }), NOW - 1000)
    expect(useTransferHistoryStore.getState().records).toEqual([])

    useTransferHistoryStore.getState().recordDone(doneItem({ id: 3 }), NOW + 1000)
    expect(ids()).toEqual([3])
  })

  it('remove/clearScoped/clear/setSettings 不改动 tk-transfers（failed/paused/restore-pending 保留）', () => {
    const transfers = JSON.stringify([
      {
        id: -1,
        sessionId: 3,
        hostId: 'host-a',
        direction: 'upload',
        localPath: 'C:\\tmp\\a.bin',
        remotePath: '/srv/a.bin',
        state: 'restore-pending',
        bytesDone: 1,
        size: 2,
      },
      {
        id: 5,
        sessionId: 3,
        hostId: 'host-a',
        direction: 'download',
        localPath: 'C:\\tmp\\b.bin',
        remotePath: '/srv/b.bin',
        state: 'failed',
        bytesDone: 1,
        size: 2,
        finishedAt: NOW,
      },
    ])
    window.localStorage.setItem(TRANSFER_STORAGE_KEY, transfers)
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1, hostId: 'host-a' }), NOW)
    store.recordDone(doneItem({ id: 2, hostId: 'host-b' }), NOW)
    const keyForHostB = useTransferHistoryStore
      .getState()
      .records.find((entry) => entry.id === 2)!.historyKey

    store.clearScoped('host-a', 3)
    store.remove(keyForHostB)
    store.clear()
    store.setSettings({ retentionCount: 10 })

    expect(window.localStorage.getItem(TRANSFER_STORAGE_KEY)).toBe(transfers)
  })

  it('persistenceEnabled=false 时只改内存、不写任何历史键（popout 单写者）', () => {
    const sentinel = '[{"sentinel":true}]'
    window.localStorage.setItem(TRANSFER_HISTORY_STORAGE_KEY, sentinel)
    const store = useTransferHistoryStore.getState()
    store.setPersistenceEnabled(false)

    store.recordDone(doneItem(), NOW)
    expect(useTransferHistoryStore.getState().records).toHaveLength(1)
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBe(sentinel)

    const key = useTransferHistoryStore.getState().records[0].historyKey
    store.remove(key)
    store.clear()
    store.setSettings({ retentionCount: 10 })
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBe(sentinel)
    expect(window.localStorage.getItem(TRANSFER_HISTORY_SETTINGS_KEY)).toBeNull()
    expect(window.localStorage.getItem(TRANSFER_HISTORY_TOMBSTONES_KEY)).toBeNull()
    expect(window.localStorage.getItem(TRANSFER_HISTORY_CLEARED_AT_KEY)).toBeNull()
  })
})

describe('clearScoped 主机作用域清空（评审轮次 1 I1）', () => {
  it('只删除当前主机与 hostId=null 同会话记录；其他主机保留；写墓碑不写清空线', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1, hostId: 'host-a', sessionId: 3 }), NOW - 3000)
    store.recordDone(doneItem({ id: 2, hostId: 'host-b', sessionId: 4 }), NOW - 2000)
    store.recordDone(doneItem({ id: 3, hostId: null, sessionId: 3 }), NOW - 1000)
    store.recordDone(doneItem({ id: 4, hostId: null, sessionId: 4 }), NOW)

    store.clearScoped('host-a', 3)

    expect(ids().sort()).toEqual([2, 4])
    const tombstones = useTransferHistoryStore.getState().tombstones
    expect(tombstones).toHaveLength(2)
    expect(tombstones.map((entry) => entry.id).sort()).toEqual([1, 3])
    expect(tombstones.find((entry) => entry.id === 1)?.finishedAt).toBe(NOW - 3000)
    expect(tombstones.find((entry) => entry.id === 3)?.finishedAt).toBe(NOW - 1000)
    expect(useTransferHistoryStore.getState().clearedAt).toBeNull()
    expect(storedClearedAt()).toBeNull()
    expect(storedHistory()).toEqual(useTransferHistoryStore.getState().records)
    expect(storedTombstones()).toEqual(tombstones)
  })

  it('清空后同一完成再次 recordDone 不复活（模拟 reconcile 快照）', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW)
    store.clearScoped('host-a', 3)

    // reconcile 再次看到同一 done 行（相同 finishedAt）时不得复活。
    store.recordDone(doneItem({ id: 1 }), NOW)

    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(storedHistory()).toEqual([])
  })

  it('清空后同 id 更晚完成仍可归档（新任务不被旧墓碑误抑制）', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW)
    store.clearScoped('host-a', 3)

    store.recordDone(doneItem({ id: 1 }), NOW + 5000)

    const records = useTransferHistoryStore.getState().records
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ id: 1, finishedAt: NOW + 5000 })
  })

  it.each<[string, string | null | undefined]>([
    ['null', null],
    ['空字符串', ''],
    ['undefined', undefined],
  ])('hostId 为 %s 时 no-op，不触发跨主机删除', (_label, hostId) => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1, hostId: 'host-a' }), NOW)
    store.recordDone(doneItem({ id: 2, hostId: 'host-b' }), NOW)

    store.clearScoped(hostId, 3)

    expect(ids().sort()).toEqual([1, 2])
    expect(useTransferHistoryStore.getState().tombstones).toEqual([])
  })

  it('无匹配记录时 no-op（不写历史/墓碑键）', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 2, hostId: 'host-b', sessionId: 4 }), NOW)
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    setItemSpy.mockClear()

    store.clearScoped('host-a', 3)

    expect(ids()).toEqual([2])
    expect(
      setItemSpy.mock.calls.filter(([key]) => key === TRANSFER_HISTORY_STORAGE_KEY),
    ).toHaveLength(0)
    expect(
      setItemSpy.mock.calls.filter(([key]) => key === TRANSFER_HISTORY_TOMBSTONES_KEY),
    ).toHaveLength(0)
    setItemSpy.mockRestore()
  })

  it('clearScoped 后全局 clear 仍清空全部主机并写清空线', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1, hostId: 'host-a' }), NOW - 1000)
    store.recordDone(doneItem({ id: 2, hostId: 'host-b' }), NOW)

    store.clearScoped('host-a', 3)
    expect(ids()).toEqual([2])

    store.clear()

    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(useTransferHistoryStore.getState().tombstones).toEqual([])
    expect(useTransferHistoryStore.getState().clearedAt).toBe(NOW)
    expect(storedClearedAt()).toBe(NOW)
  })

  it('persistenceEnabled=false 时 clearScoped 只改内存，不写历史/墓碑键', () => {
    const sentinel = '[{"sentinel":true}]'
    window.localStorage.setItem(TRANSFER_HISTORY_STORAGE_KEY, sentinel)
    const store = useTransferHistoryStore.getState()
    store.setPersistenceEnabled(false)
    store.recordDone(doneItem({ id: 1 }), NOW)

    store.clearScoped('host-a', 3)

    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(useTransferHistoryStore.getState().tombstones).toHaveLength(1)
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBe(sentinel)
    expect(window.localStorage.getItem(TRANSFER_HISTORY_TOMBSTONES_KEY)).toBeNull()
  })
})