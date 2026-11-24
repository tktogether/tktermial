//! 传输历史 store 测试（F2 Task 1，TDD）：
//!
//! - 只归档 done 行（failed/queued/running/restore-pending 不进入历史）；
//! - 同 id upsert（重试成功覆盖旧记录）；记录只含路径/大小/时间/主机/
//!   会话/方向/结果，不含 error/指纹/partPath 等秘密或临时元数据；
//! - 持久化键 `tk-transfer-history` / `tk-transfer-history-settings`；
//!   坏 JSON、非法条目、非法设置降级丢弃，不崩溃；
//! - 加载与设置变更均裁剪：先按 retentionDays（默认 30 天，边界保留），
//!   再按 retentionCount（默认 200 条，取最近 N 条）；
//! - remove/clear 只作用于历史键，绝不改动 `tk-transfers` 的 failed/
//!   paused/restore-pending 行；
//! - persistenceEnabled=false（popout 单写者）时只改内存不写 localStorage。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_TRANSFER_HISTORY_SETTINGS,
  TRANSFER_HISTORY_SETTINGS_KEY,
  TRANSFER_HISTORY_STORAGE_KEY,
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
  return {
    id: 7,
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
  const raw = window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)
  return raw === null ? null : JSON.parse(raw)
}

function storedSettings(): unknown {
  const raw = window.localStorage.getItem(TRANSFER_HISTORY_SETTINGS_KEY)
  return raw === null ? null : JSON.parse(raw)
}

function ids(): number[] {
  return useTransferHistoryStore.getState().records.map((entry) => entry.id)
}

beforeEach(() => {
  window.localStorage.clear()
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
  useTransferHistoryStore.setState({
    records: [],
    settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
    persistenceEnabled: true,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('recordDone 归档', () => {
  it('done 行归档为历史记录并按 id upsert（同 id 覆盖）', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem(), NOW - 1000)

    expect(useTransferHistoryStore.getState().records).toEqual([
      record({ finishedAt: NOW - 1000 }),
    ])
    expect(storedHistory()).toEqual(useTransferHistoryStore.getState().records)

    // 同 id 重试成功后 done 覆盖旧记录（不产生重复行）。
    store.recordDone(doneItem({ size: 2048, localPath: 'C:\\tmp\\b.bin' }), NOW)
    const records = useTransferHistoryStore.getState().records
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      id: 7,
      size: 2048,
      localPath: 'C:\\tmp\\b.bin',
      finishedAt: NOW,
    })
    expect(storedHistory()).toEqual(records)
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

  it('坏 JSON / 非数组 / 非法 settings 降级为空与默认值，不抛错', () => {
    window.localStorage.setItem(TRANSFER_HISTORY_STORAGE_KEY, 'not-json{')
    window.localStorage.setItem(TRANSFER_HISTORY_SETTINGS_KEY, 'not-json{')

    expect(() => useTransferHistoryStore.getState().load()).not.toThrow()
    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(useTransferHistoryStore.getState().settings).toEqual(
      DEFAULT_TRANSFER_HISTORY_SETTINGS,
    )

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

  it('先按时间再按数量裁剪', () => {
    seedSettings({ retentionDays: 30, retentionCount: 2 })
    seedHistory([
      record({ id: 1, finishedAt: NOW - 31 * DAY_MS }),
      record({ id: 2, finishedAt: NOW - 1000 }),
      record({ id: 3, finishedAt: NOW - 2000 }),
      record({ id: 4, finishedAt: NOW }),
    ])

    useTransferHistoryStore.getState().load()

    expect(ids()).toEqual([4, 2])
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

describe('remove / clear / 单写者', () => {
  it('remove 单条删除、clear 清空并写回空数组', () => {
    const store = useTransferHistoryStore.getState()
    store.recordDone(doneItem({ id: 1 }), NOW - 1000)
    store.recordDone(doneItem({ id: 2 }), NOW)

    store.remove(1)
    expect(ids()).toEqual([2])
    expect(storedHistory()).toEqual([record({ id: 2 })])

    store.clear()
    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(storedHistory()).toEqual([])
  })

  it('remove/clear/setSettings 不改动 tk-transfers（failed/paused/restore-pending 保留）', () => {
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
    store.recordDone(doneItem({ id: 1 }), NOW)

    store.remove(1)
    store.clear()
    store.setSettings({ retentionCount: 10 })

    expect(window.localStorage.getItem(TRANSFER_STORAGE_KEY)).toBe(transfers)
  })

  it('persistenceEnabled=false 时只改内存、不写历史键（popout 单写者）', () => {
    const sentinel = '[{"sentinel":true}]'
    window.localStorage.setItem(TRANSFER_HISTORY_STORAGE_KEY, sentinel)
    const store = useTransferHistoryStore.getState()
    store.setPersistenceEnabled(false)

    store.recordDone(doneItem(), NOW)
    expect(useTransferHistoryStore.getState().records).toHaveLength(1)
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBe(sentinel)

    store.remove(7)
    store.clear()
    store.setSettings({ retentionCount: 10 })
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBe(sentinel)
    expect(window.localStorage.getItem(TRANSFER_HISTORY_SETTINGS_KEY)).toBeNull()
  })
})