//! 传输 store 测试（M2a Task 5，TDD）：事件应用、入队登记、持久化
//! roundtrip（tk-transfers，只含无秘密元数据）、重启 restore-pending 语义
//! 与"对应主机活跃会话"恢复门控、pause/resume/cancel/retry 后端联动。
//!
//! IPC 层 mock 是既有项目缝：store 经 transferApi 调 invoke，测试只 mock
//! `@tauri-apps/api/core` / `@tauri-apps/api/event`。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import {
  TRANSFER_STORAGE_KEY,
  useTransferStore,
  type EnqueueRequest,
  type TransferItemView,
} from '../transferStore'
import {
  DEFAULT_TRANSFER_HISTORY_SETTINGS,
  TRANSFER_HISTORY_STORAGE_KEY,
  useTransferHistoryStore,
} from '../transferHistory'
import type {
  ConflictHandler,
  TransferItemDto,
  TransferJob,
} from '../transferApi'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

const invokeMock = vi.mocked(invoke)

/** 固定时钟（F2 Task 1：终态 finishedAt/createdAt 断言）。 */
const NOW = 1_800_000_000_000

/** 续传源指纹夹具（size + mtime；与后端 `TransferFingerprint` 线格式一致）。 */
const TEST_FINGERPRINT = { size: 100, mtime_secs: 1_700_000_000 }

/** 视图条目构造器（默认一条运行中的上传任务）。 */
function viewItem(patch: Partial<TransferItemView> = {}): TransferItemView {
  return {
    id: 1,
    sessionId: 7,
    hostId: 'host-a',
    direction: 'upload',
    localPath: 'C:/tmp/a.bin',
    remotePath: '/home/user/a.bin',
    state: 'queued',
    bytesDone: 0,
    size: 1000,
    speedBps: 0,
    ...patch,
  }
}

function seed(
  items: TransferItemView[],
  activeHostSessions: Record<string, number[]> = {},
): void {
  useTransferStore.setState({
    items,
    activeHostSessions,
    retiredIds: [],
    busyIds: [],
    pendingProgress: {},
    pendingDone: {},
  })
}

function readStorage(): unknown {
  const raw = window.localStorage.getItem(TRANSFER_STORAGE_KEY)
  return raw === null ? null : JSON.parse(raw)
}

/** 收集 `transfer_add` 的逐项 job（用于断言恢复/重绑请求字段）。 */
function addJobs(): TransferJob[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'transfer_add')
    .map(([, args]) => (args as { jobs: TransferJob[] }).jobs[0])
}

/** 写入一条持久化未完成条目（模拟上一进程遗留）。 */
function writePersisted(records: unknown[]): void {
  window.localStorage.setItem(TRANSFER_STORAGE_KEY, JSON.stringify(records))
}

const RESTORE_RECORD = {
  id: 3,
  sessionId: 7,
  hostId: 'host-a',
  direction: 'download',
  localPath: 'C:/tmp/x.bin',
  remotePath: '/home/user/x.bin',
  state: 'running',
  bytesDone: 512,
  size: 2048,
  partPath: 'C:/tmp/x.bin.3.part',
  fingerprint: TEST_FINGERPRINT,
}

/** 旧版本持久化记录：无源指纹，恢复时只能从头开始。 */
const LEGACY_RESTORE_RECORD = {
  id: 3,
  sessionId: 7,
  hostId: 'host-a',
  direction: 'download',
  localPath: 'C:/tmp/x.bin',
  remotePath: '/home/user/x.bin',
  state: 'running',
  bytesDone: 512,
  size: 2048,
  partPath: 'C:/tmp/x.bin.3.part',
}

beforeEach(() => {
  invokeMock.mockReset()
  // reconcile 的默认快照为空；具体用例按需覆盖单次返回值。
  invokeMock.mockImplementation((command: string) => {
    if (command === 'transfer_list') return Promise.resolve([])
    return Promise.resolve(undefined)
  })
  window.localStorage.clear()
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
  useTransferHistoryStore.setState({
    records: [],
    settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
    tombstones: [],
    clearedAt: null,
    processKeys: {},
    persistenceEnabled: true,
  })
  useTransferStore.setState({
    items: [],
    activeHostSessions: {},
    retiredIds: [],
    busyIds: [],
    pendingProgress: {},
    pendingDone: {},
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('进度/完成事件', () => {
  it('applyProgress 更新 bytes/size/speed，排队项转为 running', () => {
    seed([viewItem({ id: 1, state: 'queued' })])

    useTransferStore.getState().applyProgress(1, {
      bytes_done: 400,
      size: 1000,
      speed_bps: 2048,
    })

    const item = useTransferStore.getState().items[0]
    expect(item.bytesDone).toBe(400)
    expect(item.size).toBe(1000)
    expect(item.speedBps).toBe(2048)
    expect(item.state).toBe('running')
  })

  it('已暂停条目的迟到进度只更新数值，不复活为 running', () => {
    seed([viewItem({ id: 1, state: 'paused', bytesDone: 300 })])

    useTransferStore.getState().applyProgress(1, {
      bytes_done: 350,
      size: 1000,
      speed_bps: 100,
    })

    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('paused')
    expect(item.bytesDone).toBe(350)
  })

  it('applyProgress/applyDone 对未知 id 无操作', () => {
    const before = useTransferStore.getState().items
    useTransferStore.getState().applyProgress(99, { bytes_done: 1, size: 2, speed_bps: 3 })
    useTransferStore.getState().applyDone(99, { ok: true })
    expect(useTransferStore.getState().items).toEqual(before)
  })

  it('applyDone 成功置 done、进度归一为 size、速度归零', () => {
    seed([viewItem({ id: 1, state: 'running', bytesDone: 600, speedBps: 900 })])

    useTransferStore.getState().applyDone(1, { ok: true })

    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('done')
    expect(item.bytesDone).toBe(1000)
    expect(item.speedBps).toBe(0)
    expect(item.error).toBeUndefined()
  })

  it('applyDone 失败置 failed、保留 error 原文、速度归零', () => {
    seed([viewItem({ id: 1, state: 'running', bytesDone: 600, speedBps: 900 })])

    useTransferStore.getState().applyDone(1, { ok: false, error: 'source changed' })

    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toBe('source changed')
    expect(item.bytesDone).toBe(600)
    expect(item.speedBps).toBe(0)
  })
})

describe('终态时间戳与历史归档（F2 Task 1）', () => {
  it('applyDone 成功：finishedAt=当前时间并归档历史；done 行不落 tk-transfers', () => {
    seed([viewItem({ id: 1, state: 'running', bytesDone: 600, size: 1000 })])

    useTransferStore.getState().applyDone(1, { ok: true })

    const item = useTransferStore.getState().items[0]
    expect(item).toMatchObject({ state: 'done', finishedAt: NOW })
    expect(readStorage()).toEqual([])
    const expectedRecord = {
      historyKey: expect.any(String),
      id: 1,
      sessionId: 7,
      hostId: 'host-a',
      direction: 'upload',
      localPath: 'C:/tmp/a.bin',
      remotePath: '/home/user/a.bin',
      size: 1000,
      result: 'done',
      finishedAt: NOW,
    }
    expect(useTransferHistoryStore.getState().records).toEqual([expectedRecord])
    // Phase 1a：历史规范存储已切至 Rust IPC，不再反写 localStorage['tk-transfer-history']。
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBeNull()
  })

  it('applyDone 失败：finishedAt 写入行并随 tk-transfers 持久化；不归档历史', () => {
    seed([viewItem({ id: 1, state: 'running', bytesDone: 600, size: 1000 })])

    useTransferStore.getState().applyDone(1, { ok: false, error: 'source changed' })

    const item = useTransferStore.getState().items[0]
    expect(item).toMatchObject({ state: 'failed', finishedAt: NOW, error: 'source changed' })
    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBeNull()
    expect(readStorage()).toEqual([
      expect.objectContaining({ id: 1, state: 'failed', finishedAt: NOW }),
    ])
  })

  it('失败行 finishedAt 跨重启保留；旧记录缺 finishedAt 仍合法（显示缺省）', () => {
    seed([viewItem({ id: 4, state: 'running', bytesDone: 10 })])
    useTransferStore.getState().applyDone(4, { ok: false, error: 'boom' })

    useTransferStore.setState({
      items: [],
      activeHostSessions: {},
      retiredIds: [],
      busyIds: [],
      pendingProgress: {},
      pendingDone: {},
    })
    expect(useTransferStore.getState().restoreFromStorage()).toBe(1)
    expect(useTransferStore.getState().items[0]?.finishedAt).toBe(NOW)

    // 旧版本失败记录没有 finishedAt：缺省合法（Task 2 显示 —）。
    writePersisted([
      {
        id: 3,
        sessionId: 7,
        hostId: 'host-a',
        direction: 'download',
        localPath: 'C:/tmp/x.bin',
        remotePath: '/home/user/x.bin',
        state: 'failed',
        bytesDone: 512,
        size: 2048,
      },
    ])
    useTransferStore.setState({
      items: [],
      activeHostSessions: {},
      retiredIds: [],
      busyIds: [],
      pendingProgress: {},
      pendingDone: {},
    })
    expect(useTransferStore.getState().restoreFromStorage()).toBe(1)
    expect(useTransferStore.getState().items[0]?.finishedAt).toBeUndefined()
  })

  it('reconcile 新 done 行写入 finishedAt 并归档；重复 reconcile 幂等', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 9,
            session_id: 7,
            direction: 'download',
            local_path: 'C:/tmp/d.bin',
            remote_path: '/srv/d.bin',
            size: 50,
            bytes_done: 50,
            state: 'done',
            part_path: '',
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    await useTransferStore.getState().reconcile()
    const item = useTransferStore.getState().items[0]
    expect(item).toMatchObject({ id: 9, state: 'done', finishedAt: NOW })
    expect(useTransferHistoryStore.getState().records).toEqual([
      expect.objectContaining({
        id: 9,
        sessionId: 7,
        hostId: null,
        direction: 'download',
        localPath: 'C:/tmp/d.bin',
        remotePath: '/srv/d.bin',
        size: 50,
        result: 'done',
        finishedAt: NOW,
      }),
    ])

    await useTransferStore.getState().reconcile()
    expect(useTransferHistoryStore.getState().records).toHaveLength(1)
    expect(useTransferHistoryStore.getState().records[0].finishedAt).toBe(NOW)
  })

  it('reconcile 已知 done 行沿用已有 finishedAt 归档', async () => {
    seed([viewItem({ id: 5, state: 'done', finishedAt: NOW - 5000, bytesDone: 1000 })])
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 5,
            session_id: 7,
            direction: 'upload',
            local_path: 'C:/tmp/a.bin',
            remote_path: '/home/user/a.bin',
            size: 1000,
            bytes_done: 1000,
            state: 'done',
            part_path: '',
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    await useTransferStore.getState().reconcile()

    expect(useTransferStore.getState().items[0]?.finishedAt).toBe(NOW - 5000)
    expect(useTransferHistoryStore.getState().records).toEqual([
      expect.objectContaining({ id: 5, finishedAt: NOW - 5000 }),
    ])
  })

  it('done 事件先于行登记：trackEnqueued 消费缓冲后归档', async () => {
    useTransferStore.getState().applyDone(3, { ok: true })

    await useTransferStore.getState().trackEnqueued(
      [
        {
          hostId: 'host-a',
          sessionId: 7,
          direction: 'upload',
          localPath: 'C:/tmp/a.bin',
          remotePath: '/home/user/a.bin',
          size: 100,
        },
      ],
      [{ id: 3 }],
    )

    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: 3,
      state: 'done',
      finishedAt: NOW,
    })
    expect(useTransferHistoryStore.getState().records).toEqual([
      expect.objectContaining({ id: 3, finishedAt: NOW }),
    ])
  })

  it('失败事件先于行登记：写入 finishedAt、随 tk-transfers 持久化、不归档', async () => {
    useTransferStore.getState().applyDone(3, { ok: false, error: 'boom' })

    await useTransferStore.getState().trackEnqueued(
      [
        {
          hostId: 'host-a',
          sessionId: 7,
          direction: 'upload',
          localPath: 'C:/tmp/a.bin',
          remotePath: '/home/user/a.bin',
          size: 100,
        },
      ],
      [{ id: 3 }],
    )

    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: 3,
      state: 'failed',
      finishedAt: NOW,
    })
    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(readStorage()).toEqual([
      expect.objectContaining({ id: 3, state: 'failed', finishedAt: NOW }),
    ])
  })

  it('createdAt 在入队登记与 reconcile 新行上设置（仅展示）', async () => {
    await useTransferStore.getState().trackEnqueued(
      [
        {
          hostId: 'host-a',
          sessionId: 7,
          direction: 'upload',
          localPath: 'C:/tmp/a.bin',
          remotePath: '/home/user/a.bin',
          size: 100,
        },
      ],
      [{ id: 3 }],
    )
    expect(useTransferStore.getState().items[0]?.createdAt).toBe(NOW)

    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 6,
            session_id: 8,
            direction: 'download',
            local_path: 'C:/tmp/e.bin',
            remote_path: '/srv/e.bin',
            size: 10,
            bytes_done: 0,
            state: 'queued',
            part_path: '',
          },
        ])
      }
      return Promise.resolve(undefined)
    })
    await useTransferStore.getState().reconcile()
    const created = useTransferStore.getState().items.find((item) => item.id === 6)
    expect(created?.createdAt).toBe(NOW)
  })

  it('remove 单条后再次 reconcile 不复活（墓碑抑制、不再写历史键）', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 9,
            session_id: 7,
            direction: 'download',
            local_path: 'C:/tmp/d.bin',
            remote_path: '/srv/d.bin',
            size: 50,
            bytes_done: 50,
            state: 'done',
            part_path: '',
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    await useTransferStore.getState().reconcile()
    const archived = useTransferHistoryStore.getState().records[0]
    expect(archived).toBeDefined()
    useTransferHistoryStore.getState().remove(archived.historyKey)
    expect(useTransferHistoryStore.getState().records).toEqual([])

    const setItemSpy = vi.spyOn(window.localStorage, 'setItem')
    await useTransferStore.getState().reconcile()

    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(
      setItemSpy.mock.calls.some(([key]) => key === TRANSFER_HISTORY_STORAGE_KEY),
    ).toBe(false)
    // done 行仍留在 items（Task 2 过滤），历史不复活。
    expect(useTransferStore.getState().items[0]).toMatchObject({ id: 9, state: 'done' })
  })

  it('clear 后再次 reconcile 不复活已清空历史', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 9,
            session_id: 7,
            direction: 'upload',
            local_path: 'C:/tmp/a.bin',
            remote_path: '/home/user/a.bin',
            size: 100,
            bytes_done: 100,
            state: 'done',
            part_path: '',
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    await useTransferStore.getState().reconcile()
    expect(useTransferHistoryStore.getState().records).toHaveLength(1)
    useTransferHistoryStore.getState().clear()
    expect(useTransferHistoryStore.getState().records).toEqual([])

    await useTransferStore.getState().reconcile()
    expect(useTransferHistoryStore.getState().records).toEqual([])
  })

  it('clear 后新完成的 done 正常归档（finishedAt 晚于清空线）', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 9,
            session_id: 7,
            direction: 'upload',
            local_path: 'C:/tmp/old.bin',
            remote_path: '/srv/old.bin',
            size: 10,
            bytes_done: 10,
            state: 'done',
            part_path: '',
          },
        ])
      }
      return Promise.resolve(undefined)
    })
    await useTransferStore.getState().reconcile()
    useTransferHistoryStore.getState().clear()

    seed([viewItem({ id: 10, state: 'done', finishedAt: NOW + 1000 })])
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 10,
            session_id: 7,
            direction: 'download',
            local_path: 'C:/tmp/new.bin',
            remote_path: '/srv/new.bin',
            size: 20,
            bytes_done: 20,
            state: 'done',
            part_path: '',
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    await useTransferStore.getState().reconcile()

    expect(useTransferHistoryStore.getState().records).toEqual([
      expect.objectContaining({ id: 10, finishedAt: NOW + 1000 }),
    ])
  })
})

describe('入队登记与持久化', () => {
  it('trackEnqueued 按请求+结果登记 queued 视图；冲突/跳过项不入列', async () => {
    const requests: EnqueueRequest[] = [
      {
        hostId: 'host-a',
        sessionId: 7,
        direction: 'upload',
        localPath: 'C:/tmp/a.bin',
        remotePath: '/home/user/a.bin',
        size: 100,
      },
      {
        hostId: 'host-b',
        sessionId: 8,
        direction: 'download',
        localPath: 'C:/tmp/b.bin',
        remotePath: '/home/user/b.bin',
        size: 200,
      },
      {
        hostId: 'host-b',
        sessionId: 8,
        direction: 'download',
        localPath: 'C:\\tmp\\c.bin',
        remotePath: '/home/user/c.bin',
        size: 300,
      },
    ]

    const ids = await useTransferStore.getState().trackEnqueued(requests, [
      { id: 3 },
      { conflict: true, rename_candidate: 'b (1).bin' },
      { id: 4, rename_candidate: 'c (1).bin' },
    ])

    expect(ids).toEqual([3, 4])
    const items = useTransferStore.getState().items
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      id: 3,
      sessionId: 7,
      hostId: 'host-a',
      state: 'queued',
      bytesDone: 0,
      size: 100,
      speedBps: 0,
      remotePath: '/home/user/a.bin',
    })
    // Rename 候选名是裸文件名：拼回原目标父目录（下载改本地、上传改远端）。
    expect(items[1]).toMatchObject({
      id: 4,
      hostId: 'host-b',
      localPath: 'C:\\tmp\\c (1).bin',
      remotePath: '/home/user/c.bin',
    })

    // 持久化只含无秘密元数据。
    const persisted = readStorage() as Array<Record<string, unknown>>
    expect(persisted.map((record) => record.id)).toEqual([3, 4])
    expect(persisted[0].hostId).toBe('host-a')
    expect(JSON.stringify(persisted)).not.toMatch(/secret|password|passphrase|token/i)
  })

  it('rename_candidate 裸名按原目标父目录拼接（上传改远端、下载改本地）', async () => {
    const requests: EnqueueRequest[] = [
      {
        hostId: 'host-a',
        sessionId: 7,
        direction: 'upload',
        localPath: 'C:\\src\\a.txt',
        remotePath: '/srv/docs/a.txt',
        size: 10,
      },
      {
        hostId: 'host-b',
        sessionId: 8,
        direction: 'download',
        localPath: 'C:\\Users\\me\\b.txt',
        remotePath: '/srv/b.txt',
        size: 20,
      },
    ]
    await useTransferStore.getState().trackEnqueued(requests, [
      { id: 7, rename_candidate: 'a (1).txt' },
      { id: 8, rename_candidate: 'b (1).txt' },
    ])

    const items = useTransferStore.getState().items
    expect(items[0]).toMatchObject({
      remotePath: '/srv/docs/a (1).txt',
      localPath: 'C:\\src\\a.txt',
    })
    expect(items[1]).toMatchObject({
      remotePath: '/srv/b.txt',
      localPath: 'C:\\Users\\me\\b (1).txt',
    })

    // 随后的 transfer_list 对账快照与拼接结果一致时不改写目标。
    invokeMock.mockResolvedValueOnce([
      {
        id: 7,
        session_id: 7,
        direction: 'upload',
        local_path: 'C:\\src\\a.txt',
        remote_path: '/srv/docs/a (1).txt',
        size: 10,
        bytes_done: 0,
        state: 'queued',
        part_path: '',
      },
      {
        id: 8,
        session_id: 8,
        direction: 'download',
        local_path: 'C:\\Users\\me\\b (1).txt',
        remote_path: '/srv/b.txt',
        size: 20,
        bytes_done: 0,
        state: 'queued',
        part_path: '',
      },
    ])
    await useTransferStore.getState().reconcile()
    const reconciled = useTransferStore.getState().items
    expect(reconciled[0].remotePath).toBe('/srv/docs/a (1).txt')
    expect(reconciled[1].localPath).toBe('C:\\Users\\me\\b (1).txt')
  })

  it('持久化 roundtrip：done 不落盘、failed 保留；重启后置 restore-pending', async () => {
    await useTransferStore.getState().trackEnqueued(
      [
        {
          hostId: 'host-a',
          sessionId: 7,
          direction: 'upload',
          localPath: 'C:/tmp/a.bin',
          remotePath: '/home/user/a.bin',
          size: 100,
        },
        {
          hostId: 'host-b',
          sessionId: 8,
          direction: 'download',
          localPath: 'C:/tmp/b.bin',
          remotePath: '/home/user/b.bin',
          size: 200,
        },
      ],
      [{ id: 3 }, { id: 4 }],
    )
    useTransferStore.getState().applyProgress(4, { bytes_done: 50, size: 200, speed_bps: 10 })
    // 完成任务是终态，不应进入重启恢复；失败任务保留（.part 可续/可重试）。
    useTransferStore.getState().applyDone(3, { ok: true })
    useTransferStore.getState().applyDone(4, { ok: false, error: 'connection lost' })

    const persisted = readStorage() as Array<Record<string, unknown>>
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toMatchObject({
      id: 4,
      sessionId: 8,
      hostId: 'host-b',
      direction: 'download',
      localPath: 'C:/tmp/b.bin',
      remotePath: '/home/user/b.bin',
      state: 'failed',
      bytesDone: 50,
    })
    expect(JSON.stringify(persisted)).not.toMatch(/secret|password|passphrase|token/i)

    // 模拟进程重启：内存清空 + restoreFromStorage。
    useTransferStore.setState({
      items: [],
      activeHostSessions: {},
      retiredIds: [],
      busyIds: [],
      pendingProgress: {},
      pendingDone: {},
    })
    expect(useTransferStore.getState().restoreFromStorage()).toBe(1)
    const restored = useTransferStore.getState().items[0]
    expect(restored.state).toBe('restore-pending')
    expect(restored.hostId).toBe('host-b')
    expect(restored.sessionId).toBe(8)
    expect(restored.direction).toBe('download')
    expect(restored.localPath).toBe('C:/tmp/b.bin')
    expect(restored.remotePath).toBe('/home/user/b.bin')
    expect(restored.size).toBe(200)
    expect(restored.bytesDone).toBe(50)
    expect(restored.speedBps).toBe(0)
    expect(restored.error).toBeUndefined()
  })

  it('源指纹随失败点落盘并在重启恢复行保留（续传凭据）', async () => {
    seed([viewItem({ id: 4, state: 'running', fingerprint: TEST_FINGERPRINT })])
    useTransferStore.getState().applyDone(4, { ok: false, error: 'boom' })

    const persisted = readStorage() as Array<Record<string, unknown>>
    expect(persisted).toEqual([
      expect.objectContaining({
        id: 4,
        state: 'failed',
        fingerprint: TEST_FINGERPRINT,
      }),
    ])

    useTransferStore.setState({
      items: [],
      activeHostSessions: {},
      retiredIds: [],
      busyIds: [],
      pendingProgress: {},
      pendingDone: {},
    })
    expect(useTransferStore.getState().restoreFromStorage()).toBe(1)
    expect(useTransferStore.getState().items[0]?.fingerprint).toEqual(TEST_FINGERPRINT)
  })

  it('进度事件不实时落盘（设计规范：仅在暂停/失败点持久化）', async () => {
    await useTransferStore.getState().trackEnqueued(
      [
        {
          hostId: 'host-a',
          sessionId: 7,
          direction: 'upload',
          localPath: 'C:/tmp/a.bin',
          remotePath: '/home/user/a.bin',
          size: 100,
        },
      ],
      [{ id: 3 }],
    )
    useTransferStore.getState().applyProgress(3, { bytes_done: 80, size: 100, speed_bps: 10 })

    const persisted = readStorage() as Array<Record<string, unknown>>
    expect(persisted[0]).toMatchObject({ state: 'queued', bytesDone: 0 })
  })

  it('恢复行使用独立本地 id：重启后新任务的同号进度不会串到恢复行', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    const restoredId = useTransferStore.getState().items[0].id
    expect(restoredId).toBeLessThan(0)

    await useTransferStore.getState().trackEnqueued(
      [
        {
          hostId: 'host-a',
          sessionId: 22,
          direction: 'download',
          localPath: 'C:/tmp/new.bin',
          remotePath: '/home/user/new.bin',
          size: 10,
        },
      ],
      [{ id: 3 }],
    )
    useTransferStore.getState().applyProgress(3, { bytes_done: 5, size: 10, speed_bps: 1 })

    const items = useTransferStore.getState().items
    const restored = items.find((item) => item.id === restoredId)
    const live = items.find((item) => item.id === 3)
    expect(restored).toMatchObject({ state: 'restore-pending', bytesDone: 512 })
    expect(live).toMatchObject({ state: 'running', bytesDone: 5 })
  })

  it('多次重启不丢行：恢复行（负 id）与新任务同号各自保留', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    await useTransferStore.getState().trackEnqueued(
      [
        {
          hostId: 'host-a',
          sessionId: 22,
          direction: 'download',
          localPath: 'C:/tmp/new.bin',
          remotePath: '/home/user/new.bin',
          size: 10,
        },
      ],
      [{ id: 3 }],
    )

    const persisted = readStorage() as Array<Record<string, unknown>>
    const restoredRow = persisted.find((record) => record.state === 'restore-pending')
    const liveRow = persisted.find((record) => record.state === 'queued')
    expect(restoredRow?.id).toBeLessThan(0)
    expect(liveRow?.id).toBe(3)

    // 第二次重启：恢复行重新编号，与新进程 id 不冲突，两条都在。
    useTransferStore.setState({
      items: [],
      activeHostSessions: {},
      pendingProgress: {},
      pendingDone: {},
    })
    expect(useTransferStore.getState().restoreFromStorage()).toBe(2)
    const ids = useTransferStore.getState().items.map((item) => item.id)
    expect(new Set(ids).size).toBe(2)
    expect(ids.every((id) => id < 0)).toBe(true)
  })

  it('存档损坏或字段非法时不恢复任何条目', () => {
    window.localStorage.setItem(TRANSFER_STORAGE_KEY, 'not-json{')
    expect(useTransferStore.getState().restoreFromStorage()).toBe(0)
    expect(useTransferStore.getState().items).toEqual([])

    writePersisted([
      { ...RESTORE_RECORD, state: 'done' },
      { ...RESTORE_RECORD, direction: 'sideways' },
      { ...RESTORE_RECORD, hostId: 42 },
      { ...RESTORE_RECORD, sessionId: -1 },
      { ...RESTORE_RECORD, partPath: '' },
    ])
    expect(useTransferStore.getState().restoreFromStorage()).toBe(0)
    expect(useTransferStore.getState().items).toEqual([])
  })
})

describe('reconcile 与迟到终态', () => {
  it('入队后 reconcile 从 transfer_list 捕获 partPath 并持久化', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 3,
            session_id: 7,
            direction: 'upload',
            local_path: 'C:/tmp/a.bin',
            remote_path: '/home/user/a.bin',
            size: 100,
            bytes_done: 0,
            state: 'queued',
            part_path: '/home/user/a.bin.3.part',
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    await useTransferStore.getState().trackEnqueued(
      [
        {
          hostId: 'host-a',
          sessionId: 7,
          direction: 'upload',
          localPath: 'C:/tmp/a.bin',
          remotePath: '/home/user/a.bin',
          size: 100,
        },
      ],
      [{ id: 3 }],
    )

    const item = useTransferStore.getState().items[0]
    expect(item.partPath).toBe('/home/user/a.bin.3.part')
    expect(readStorage()).toEqual([
      expect.objectContaining({
        id: 3,
        state: 'queued',
        partPath: '/home/user/a.bin.3.part',
      }),
    ])
  })

  it('reconcile 捕获后端源指纹供后续持久化/跨会话续传', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 7,
            session_id: 7,
            direction: 'download',
            local_path: 'C:/tmp/f.bin',
            remote_path: '/home/user/f.bin',
            size: 2048,
            bytes_done: 512,
            state: 'paused',
            part_path: 'C:/tmp/f.bin.7.part',
            fingerprint: TEST_FINGERPRINT,
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    await useTransferStore.getState().reconcile()
    const item = useTransferStore.getState().items[0]
    expect(item).toMatchObject({
      id: 7,
      state: 'paused',
      fingerprint: TEST_FINGERPRINT,
    })
  })

  it('本地 paused 不被后端 queued/running 快照复活；显式恢复后才接受 queued', async () => {
    seed(
      [
        viewItem({
          id: 7,
          state: 'paused',
          bytesDone: 53,
          partPath: 'C:/tmp/f.bin.7.part',
        }),
      ],
      // 旧会话仍活跃：显式 resume 走后端 transfer_resume。
      { 'host-a': [7] },
    )
    let snapshotState: 'queued' | 'running' = 'queued'
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 7,
            session_id: 7,
            direction: 'upload',
            local_path: 'C:/tmp/f.bin',
            remote_path: '/home/user/f.bin',
            size: 1000,
            bytes_done: 53,
            state: snapshotState,
            part_path: 'C:/tmp/f.bin.7.part',
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    // 后端会话关闭只暂停 Running；排队任务可能仍报 Queued——不得复活本地 paused。
    await useTransferStore.getState().reconcile()
    expect(useTransferStore.getState().items[0]?.state).toBe('paused')
    snapshotState = 'running'
    await useTransferStore.getState().reconcile()
    expect(useTransferStore.getState().items[0]?.state).toBe('paused')
    // 暂停点进度仍以后端快照更新，但状态保持 paused。
    expect(useTransferStore.getState().items[0]?.bytesDone).toBe(53)

    // 用户显式恢复后本地为 queued，随后后端 queued 快照可继续保持 queued。
    snapshotState = 'queued'
    expect(await useTransferStore.getState().resume(7)).toBe('queued')
    expect(useTransferStore.getState().items[0]?.state).toBe('queued')
    await useTransferStore.getState().reconcile()
    expect(useTransferStore.getState().items[0]?.state).toBe('queued')
  })

  it('done/failed 终态仍可覆盖本地 paused', async () => {
    seed([
      viewItem({ id: 7, state: 'paused', bytesDone: 53, partPath: 'C:/tmp/f.bin.7.part' }),
    ])
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 7,
            session_id: 7,
            direction: 'upload',
            local_path: 'C:/tmp/f.bin',
            remote_path: '/home/user/f.bin',
            size: 1000,
            bytes_done: 100,
            state: 'failed',
            part_path: 'C:/tmp/f.bin.7.part',
            error: 'boom',
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    await useTransferStore.getState().reconcile()
    expect(useTransferStore.getState().items[0]).toMatchObject({
      state: 'failed',
      error: 'boom',
    })
  })

  it('done 失败原因不被旧 failed 快照覆盖（评审 M5）', async () => {
    seed([viewItem({ id: 7, state: 'failed', error: 'old failure' })])
    // 事件先带来新的失败原因，随后对账返回事件前的旧 failed 快照。
    useTransferStore.getState().applyDone(7, { ok: false, error: 'source changed' })
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_list') {
        return Promise.resolve([
          {
            id: 7,
            session_id: 7,
            direction: 'upload',
            local_path: 'C:/tmp/f.bin',
            remote_path: '/home/user/f.bin',
            size: 1000,
            bytes_done: 0,
            state: 'failed',
            part_path: 'C:/tmp/f.bin.7.part',
            error: 'old failure',
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    await useTransferStore.getState().reconcile()

    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toBe('source changed')
  })

  it('done 先于行到达：缓冲后 reconcile 补齐行且状态正确', async () => {
    // 事件先到（store 尚无该 id 的行）。
    useTransferStore.getState().applyDone(9, { ok: true })
    expect(useTransferStore.getState().items).toEqual([])
    expect(useTransferStore.getState().pendingDone[9]).toEqual({ ok: true })

    // 抽屉打开/入队后对账：后端快照补行（hostId 未知为 null）。
    invokeMock.mockResolvedValueOnce([
      {
        id: 9,
        session_id: 7,
        direction: 'download',
        local_path: 'C:/tmp/done.bin',
        remote_path: '/home/user/done.bin',
        size: 100,
        bytes_done: 100,
        state: 'done',
        part_path: 'C:/tmp/done.bin.9.part',
      },
    ])
    await useTransferStore.getState().reconcile()

    const item = useTransferStore.getState().items.find((row) => row.id === 9)
    expect(item).toMatchObject({
      state: 'done',
      bytesDone: 100,
      size: 100,
      speedBps: 0,
      partPath: 'C:/tmp/done.bin.9.part',
    })
    expect(useTransferStore.getState().pendingDone[9]).toBeUndefined()
  })

  it('reconcile 先建行、随后登记不重复且保留终态并补 hostId', async () => {
    invokeMock.mockResolvedValueOnce([
      {
        id: 3,
        session_id: 7,
        direction: 'upload',
        local_path: 'C:/tmp/a.bin',
        remote_path: '/home/user/a.bin',
        size: 10,
        bytes_done: 10,
        state: 'done',
        part_path: '/home/user/a.bin.3.part',
      },
    ])
    await useTransferStore.getState().reconcile()
    expect(useTransferStore.getState().items).toHaveLength(1)
    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: 3,
      hostId: null,
      state: 'done',
    })

    await useTransferStore.getState().trackEnqueued(
      [
        {
          hostId: 'host-a',
          sessionId: 7,
          direction: 'upload',
          localPath: 'C:/tmp/a.bin',
          remotePath: '/home/user/a.bin',
          size: 10,
        },
      ],
      [{ id: 3 }],
    )
    const items = useTransferStore.getState().items
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ id: 3, hostId: 'host-a', state: 'done' })
  })

  it('行登记时消费缓冲终态（快速失败任务不会永久 queued）', async () => {
    useTransferStore.getState().applyDone(7, { ok: false, error: 'boom' })

    await useTransferStore.getState().trackEnqueued(
      [
        {
          hostId: 'host-a',
          sessionId: 7,
          direction: 'upload',
          localPath: 'C:/tmp/fast.bin',
          remotePath: '/home/user/fast.bin',
          size: 10,
        },
      ],
      [{ id: 7 }],
    )

    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toBe('boom')
    expect(useTransferStore.getState().pendingDone[7]).toBeUndefined()
  })
})

describe('restore-pending 会话门控与恢复', () => {
  it('恢复按钮仅在对应主机存在活跃会话时可用；同主机多会话按任一存活判定', () => {
    writePersisted([
      RESTORE_RECORD,
      { ...RESTORE_RECORD, id: 4, hostId: 'host-b' },
    ])
    useTransferStore.getState().restoreFromStorage()
    const [itemA, itemB] = useTransferStore.getState().items
    expect(itemA.id).toBeLessThan(0)
    expect(itemB.id).toBeLessThan(0)
    expect(itemA.id).not.toBe(itemB.id)

    expect(useTransferStore.getState().canRestore(itemA.id)).toBe(false)
    expect(useTransferStore.getState().canRestore(itemB.id)).toBe(false)

    useTransferStore.getState().registerHostSession('host-a', 21)
    expect(useTransferStore.getState().canRestore(itemA.id)).toBe(true)
    expect(useTransferStore.getState().canRestore(itemB.id)).toBe(false)

    // 同主机的第二个会话打开；关闭其中一个仍可恢复。
    useTransferStore.getState().registerHostSession('host-a', 22)
    useTransferStore.getState().unregisterSession(21)
    expect(useTransferStore.getState().canRestore(itemA.id)).toBe(true)

    useTransferStore.getState().unregisterSession(22)
    expect(useTransferStore.getState().canRestore(itemA.id)).toBe(false)
  })

  it('旧持久化记录缺指纹：restore 丢弃 part/offset 从头入队并返回 restarted', async () => {
    writePersisted([LEGACY_RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') return Promise.resolve([{ id: 41 }])
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })

    const result = await useTransferStore.getState().restore(restoredId)

    expect(result).toBe('restarted')
    expect(invokeMock).toHaveBeenCalledWith('transfer_add', {
      jobs: [
        {
          session_id: 22,
          direction: 'download',
          local_path: 'C:/tmp/x.bin',
          remote_path: '/home/user/x.bin',
        },
      ],
    })
    const item = useTransferStore.getState().items[0]
    expect(item).toMatchObject({
      id: 41,
      sessionId: 22,
      hostId: 'host-a',
      state: 'queued',
      direction: 'download',
      localPath: 'C:/tmp/x.bin',
      remotePath: '/home/user/x.bin',
      size: 2048,
      bytesDone: 0,
      speedBps: 0,
    })
    expect(item.partPath).toBeUndefined()
    expect(readStorage()).toEqual([
      expect.objectContaining({
        id: 41,
        sessionId: 22,
        state: 'queued',
      }),
    ])
  })

  it('旧持久化记录无指纹仍可加载为 restore-pending（part/offset 暂存供门控）', () => {
    writePersisted([LEGACY_RESTORE_RECORD])
    expect(useTransferStore.getState().restoreFromStorage()).toBe(1)
    const item = useTransferStore.getState().items[0]
    expect(item).toMatchObject({
      state: 'restore-pending',
      bytesDone: 512,
      partPath: 'C:/tmp/x.bin.3.part',
    })
    expect(item.fingerprint).toBeUndefined()
  })

  it('旧记录缺指纹 + 目标冲突 overwrite：仍从头入队且不携带 part/offset', async () => {
    writePersisted([LEGACY_RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    let addCalls = 0
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') {
        addCalls += 1
        return Promise.resolve(
          addCalls === 1
            ? [{ conflict: true, rename_candidate: 'x (1).bin' }]
            : [{ id: 41 }],
        )
      }
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })
    const handler: ConflictHandler = async () => 'overwrite'

    expect(await useTransferStore.getState().restore(restoredId, handler)).toBe('restarted')
    expect(addJobs()[1]).toEqual({
      session_id: 22,
      direction: 'download',
      local_path: 'C:/tmp/x.bin',
      remote_path: '/home/user/x.bin',
      conflict: 'overwrite',
    })
    expect(addJobs()[1]).not.toHaveProperty('part_path')
    expect(addJobs()[1]).not.toHaveProperty('offset')
    expect(addJobs()[1]).not.toHaveProperty('source_fingerprint')
    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: 41,
      state: 'queued',
      bytesDone: 0,
    })
    expect(useTransferStore.getState().items[0]?.partPath).toBeUndefined()
  })

  it('restore-pending 行 resume 复用恢复流；旧记录缺指纹返回 restarted', async () => {
    writePersisted([LEGACY_RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    invokeMock.mockResolvedValueOnce([{ id: 41 }])

    expect(await useTransferStore.getState().resume(restoredId)).toBe('restarted')
    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: 41,
      sessionId: 22,
      state: 'queued',
      bytesDone: 0,
    })
  })

  it('restore-pending 行 resume 无活跃会话：返回 unavailable 并保持待恢复', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    const restoredId = useTransferStore.getState().items[0].id

    expect(await useTransferStore.getState().resume(restoredId)).toBe('unavailable')
    expect(invokeMock).not.toHaveBeenCalled()
    expect(useTransferStore.getState().items[0]?.state).toBe('restore-pending')
  })

  it('restore 携带持久化指纹供后端复核，新行保留指纹', async () => {
    const record = { ...RESTORE_RECORD, fingerprint: TEST_FINGERPRINT }
    writePersisted([record])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') return Promise.resolve([{ id: 41 }])
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })

    expect(await useTransferStore.getState().restore(restoredId)).toBe(41)
    const addCall = invokeMock.mock.calls.find(([command]) => command === 'transfer_add')
    if (addCall === undefined) throw new Error('transfer_add was not called')
    const job = (addCall[1] as { jobs: Array<Record<string, unknown>> }).jobs[0]
    expect(job).toMatchObject({
      session_id: 22,
      part_path: 'C:/tmp/x.bin.3.part',
      offset: 512,
      source_fingerprint: TEST_FINGERPRINT,
    })
    expect(useTransferStore.getState().items[0]?.fingerprint).toEqual(TEST_FINGERPRINT)
  })

  it('并发 restore 只产生一次 transfer_add（local id in-flight guard）', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    let addCalls = 0
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') {
        addCalls += 1
        return Promise.resolve([{ id: 41 }])
      }
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })

    const first = useTransferStore.getState().restore(restoredId)
    const second = useTransferStore.getState().restore(restoredId)

    expect(await second).toBeNull()
    expect(await first).toBe(41)
    expect(addCalls).toBe(1)
  })

  it('restore 等待 transfer_add 期间 reconcile 先建 newId 行：合并为一行且 partPath 保留', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    let addStarted = false
    let resolveAdd: ((value: unknown) => void) | undefined
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_add') {
        addStarted = true
        return new Promise((resolve) => {
          resolveAdd = resolve
        })
      }
      if (command === 'transfer_list') {
        // 模拟抽屉打开触发的并发 reconcile：后端已分配 newId 41。
        return Promise.resolve([
          {
            id: 41,
            session_id: 22,
            direction: 'download',
            local_path: 'C:/tmp/x.bin',
            remote_path: '/home/user/x.bin',
            size: 2048,
            bytes_done: 600,
            state: 'running',
            part_path: 'C:/tmp/x.bin.3.part',
          },
        ])
      }
      return Promise.resolve(undefined)
    })

    const restoring = useTransferStore.getState().restore(restoredId)
    expect(addStarted).toBe(true)

    // add 等待期间并发对账：newId 行先被创建，旧负 id 行仍在。
    await useTransferStore.getState().reconcile()
    expect(
      useTransferStore.getState().items.filter((item) => item.id === 41),
    ).toHaveLength(1)
    expect(useTransferStore.getState().items.some((item) => item.id === restoredId)).toBe(true)

    resolveAdd?.([{ id: 41 }])
    expect(await restoring).toBe(41)

    const rows = useTransferStore.getState().items
    expect(rows.filter((item) => item.id === 41)).toHaveLength(1)
    expect(rows.some((item) => item.id === restoredId)).toBe(false)
    expect(rows[0]).toMatchObject({
      id: 41,
      hostId: 'host-a',
      state: 'running',
      bytesDone: 600,
      partPath: 'C:/tmp/x.bin.3.part',
    })
    const persisted = readStorage() as Array<Record<string, unknown>>
    expect(persisted.filter((record) => record.id === 41)).toHaveLength(1)
    expect(persisted.some((record) => typeof record.id === 'number' && record.id < 0)).toBe(false)
  })

  it('restore 无活跃会话时不发 IPC 并保持 restore-pending', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    const restoredId = useTransferStore.getState().items[0].id

    expect(await useTransferStore.getState().restore(restoredId)).toBeNull()
    expect(invokeMock).not.toHaveBeenCalled()
    expect(useTransferStore.getState().items[0].state).toBe('restore-pending')
  })

  it('restore 后端返回冲突（无 id）时保持 restore-pending，等待用户策略', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    useTransferStore.getState().registerHostSession('host-a', 22)
    const restoredId = useTransferStore.getState().items[0].id
    invokeMock.mockResolvedValueOnce([{ conflict: true, rename_candidate: 'x (1).bin' }])

    expect(await useTransferStore.getState().restore(restoredId)).toBeNull()
    expect(useTransferStore.getState().items[0].state).toBe('restore-pending')
  })

  it('restore-pending 行取消只移除本地视图，不调用后端 transfer_cancel', async () => {
    writePersisted([RESTORE_RECORD])
    useTransferStore.getState().restoreFromStorage()
    const restoredId = useTransferStore.getState().items[0].id

    expect(await useTransferStore.getState().cancel(restoredId)).toBe('canceled')
    expect(invokeMock).not.toHaveBeenCalled()
    expect(useTransferStore.getState().items).toEqual([])
    expect(readStorage()).toEqual([])
  })
})

describe('任务动作联动后端', () => {
  it('pause 调用 transfer_pause 并置 paused、速度归零、暂停点落盘进度', async () => {
    seed([viewItem({ id: 5, state: 'running', bytesDone: 400, speedBps: 500 })])
    invokeMock.mockResolvedValueOnce(undefined)

    expect(await useTransferStore.getState().pause(5)).toBe(true)

    expect(invokeMock).toHaveBeenCalledWith('transfer_pause', { id: 5 })
    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('paused')
    expect(item.speedBps).toBe(0)
    expect(readStorage()).toEqual([
      expect.objectContaining({ id: 5, state: 'paused', bytesDone: 400 }),
    ])
  })

  it('resume 调用 transfer_resume 并重新排队、清除错误', async () => {
    seed([viewItem({ id: 5, state: 'paused', error: 'session closed' })], {
      'host-a': [7],
    })
    invokeMock.mockResolvedValueOnce(undefined)

    expect(await useTransferStore.getState().resume(5)).toBe('queued')

    expect(invokeMock).toHaveBeenCalledWith('transfer_resume', { id: 5 })
    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('queued')
    expect(item.error).toBeUndefined()
  })

  it('cancel 调用 transfer_cancel 并移除条目、清理持久化', async () => {
    seed([viewItem({ id: 5, state: 'running' })])
    window.localStorage.setItem(TRANSFER_STORAGE_KEY, JSON.stringify([{ id: 5 }]))
    invokeMock.mockResolvedValueOnce(undefined)

    expect(await useTransferStore.getState().cancel(5)).toBe('canceled')

    expect(invokeMock).toHaveBeenCalledWith('transfer_cancel', { id: 5 })
    expect(useTransferStore.getState().items).toEqual([])
    expect(readStorage()).toEqual([])
  })

  it('retry 调用 transfer_retry 并重新排队、清除错误', async () => {
    seed([viewItem({ id: 5, state: 'failed', error: 'boom' })], { 'host-a': [7] })
    invokeMock.mockResolvedValueOnce(undefined)

    expect(await useTransferStore.getState().retry(5)).toBe('queued')

    expect(invokeMock).toHaveBeenCalledWith('transfer_retry', { id: 5 })
    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('queued')
    expect(item.error).toBeUndefined()
  })

  it('并发 resume 只发一次 transfer_resume', async () => {
    seed([viewItem({ id: 5, state: 'paused' })], { 'host-a': [7] })
    let resumeCalls = 0
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_resume') resumeCalls += 1
      return Promise.resolve(undefined)
    })

    const first = useTransferStore.getState().resume(5)
    const second = useTransferStore.getState().resume(5)

    expect(await second).toBe('in-flight')
    expect(await first).toBe('queued')
    expect(resumeCalls).toBe(1)
  })

  it('状态不允许的动作不发 IPC', async () => {
    seed([viewItem({ id: 5, state: 'paused' })])
    expect(await useTransferStore.getState().pause(5)).toBe(false)
    expect(await useTransferStore.getState().retry(5)).toBe('invalid')
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('后端拒绝时上抛且本地状态不变（不乐观改态）', async () => {
    seed([viewItem({ id: 5, state: 'failed', error: 'boom' })], { 'host-a': [7] })
    invokeMock.mockRejectedValueOnce(new Error('cannot retry'))

    await expect(useTransferStore.getState().retry(5)).rejects.toThrow('cannot retry')

    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toBe('boom')
  })

  /** 后端 transfer_list 行夹具（同一 id 的重试/恢复结果）。 */
  function backendRow(patch: Partial<TransferItemDto>): TransferItemDto {
    return {
      id: 5,
      session_id: 7,
      direction: 'upload',
      local_path: 'C:/tmp/a.bin',
      remote_path: '/home/user/a.bin',
      size: 100,
      bytes_done: 0,
      state: 'queued',
      part_path: 'C:/tmp/a.bin.5.part',
      ...patch,
    }
  }

  it('retry：命令返回时后端已因源指纹变化失败 → 行立即 failed+原因，不停留 queued', async () => {
    seed(
      [
        viewItem({
          id: 5,
          state: 'failed',
          error: 'old failure',
          fingerprint: TEST_FINGERPRINT,
          partPath: 'C:/tmp/a.bin.5.part',
        }),
      ],
      { 'host-a': [7] },
    )
    const reason =
      'source changed since first attempt (fingerprint mismatch); resume refused'
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_retry') return Promise.resolve(undefined)
      if (command === 'transfer_list') {
        return Promise.resolve([
          backendRow({ state: 'failed', error: reason, bytes_done: 0 }),
        ])
      }
      return Promise.resolve(undefined)
    })

    expect(await useTransferStore.getState().retry(5)).toBe('failed')

    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toContain('fingerprint mismatch')
    expect(item.error).toBe(reason)
    expect(useTransferStore.getState().busyIds).not.toContain(5)
    expect(readStorage()).toEqual([
      expect.objectContaining({ id: 5, state: 'failed' }),
    ])
  })

  it('retry：后端 done 事件先于命令返回 → 命令返回后不得覆盖为 queued', async () => {
    seed([viewItem({ id: 5, state: 'failed', error: 'old failure' })], { 'host-a': [7] })
    let resolveRetry: (() => void) | undefined
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_retry') {
        return new Promise<void>((resolve) => {
          resolveRetry = resolve
        })
      }
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })

    const pending = useTransferStore.getState().retry(5)
    expect(resolveRetry).toBeDefined()
    // 后端异步尝试在命令返回前就因指纹不匹配失败。
    useTransferStore
      .getState()
      .applyDone(5, { ok: false, error: 'source changed; retry refused' })
    resolveRetry?.()

    expect(await pending).toBe('failed')
    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toBe('source changed; retry refused')
  })

  it('retry：done 事件在命令返回后、reconcile 期间到达 → 行保持 failed', async () => {
    seed([viewItem({ id: 5, state: 'failed', error: 'old failure' })], { 'host-a': [7] })
    let resolveList: ((rows: TransferItemDto[]) => void) | undefined
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_retry') return Promise.resolve(undefined)
      if (command === 'transfer_list') {
        return new Promise<TransferItemDto[]>((resolve) => {
          resolveList = resolve
        })
      }
      return Promise.resolve(undefined)
    })

    const pending = useTransferStore.getState().retry(5)
    // 等命令返回并进入命令后的即时 reconcile。
    await Promise.resolve()
    await Promise.resolve()
    expect(resolveList).toBeDefined()
    useTransferStore
      .getState()
      .applyDone(5, { ok: false, error: 'source changed; retry refused' })
    resolveList?.([backendRow({ state: 'queued' })])

    expect(await pending).toBe('failed')
    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toBe('source changed; retry refused')
  })

  it('resume：后端 done 事件先于命令返回 → 命令返回后不得覆盖为 queued', async () => {
    seed([viewItem({ id: 5, state: 'paused', error: 'old failure' })], { 'host-a': [7] })
    let resolveResume: (() => void) | undefined
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_resume') {
        return new Promise<void>((resolve) => {
          resolveResume = resolve
        })
      }
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })

    const pending = useTransferStore.getState().resume(5)
    expect(resolveResume).toBeDefined()
    useTransferStore
      .getState()
      .applyDone(5, { ok: false, error: 'source changed; resume refused' })
    resolveResume?.()

    expect(await pending).toBe('failed')
    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toBe('source changed; resume refused')
    expect(useTransferStore.getState().busyIds).not.toContain(5)
  })

  it('retry：同文案 done 失败与 reconcile queued 快照交错 → 行保持 failed', async () => {
    const reason =
      'source changed since first attempt (fingerprint mismatch); resume refused'
    seed([viewItem({ id: 5, state: 'failed', error: reason })], { 'host-a': [7] })
    let resolveList: ((rows: TransferItemDto[]) => void) | undefined
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_retry') return Promise.resolve(undefined)
      if (command === 'transfer_list') {
        return new Promise<TransferItemDto[]>((resolve) => {
          resolveList = resolve
        })
      }
      return Promise.resolve(undefined)
    })

    const pending = useTransferStore.getState().retry(5)
    await Promise.resolve()
    await Promise.resolve()
    expect(resolveList).toBeDefined()
    // 与旧错误完全同文案的失败事件：不得因文案未变而被 queued 快照覆盖。
    useTransferStore.getState().applyDone(5, { ok: false, error: reason })
    resolveList?.([backendRow({ state: 'queued' })])

    expect(await pending).toBe('failed')
    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toBe(reason)
  })

  it('retry：同文案 done 失败先于命令返回 → 行保持 failed', async () => {
    const reason =
      'source changed since first attempt (fingerprint mismatch); resume refused'
    seed([viewItem({ id: 5, state: 'failed', error: reason })], { 'host-a': [7] })
    let resolveRetry: (() => void) | undefined
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_retry') {
        return new Promise<void>((resolve) => {
          resolveRetry = resolve
        })
      }
      if (command === 'transfer_list') return Promise.resolve([])
      return Promise.resolve(undefined)
    })

    const pending = useTransferStore.getState().retry(5)
    expect(resolveRetry).toBeDefined()
    useTransferStore.getState().applyDone(5, { ok: false, error: reason })
    resolveRetry?.()

    expect(await pending).toBe('failed')
    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toBe(reason)
  })

  it('retry：无 done 事件且快照 running → 正常落 running 并返回 queued', async () => {
    seed([viewItem({ id: 5, state: 'failed', error: 'old failure' })], { 'host-a': [7] })
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_retry') return Promise.resolve(undefined)
      if (command === 'transfer_list') {
        return Promise.resolve([
          backendRow({ state: 'running', bytes_done: 100 }),
        ])
      }
      return Promise.resolve(undefined)
    })

    expect(await useTransferStore.getState().retry(5)).toBe('queued')
    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('running')
    expect(item.bytesDone).toBe(100)
    expect(item.error).toBeUndefined()
  })

  it('resume：后端以指纹不匹配拒绝 → 命令上抛但行即时 failed+原因', async () => {
    seed(
      [
        viewItem({
          id: 5,
          state: 'paused',
          error: 'session closed',
          fingerprint: TEST_FINGERPRINT,
        }),
      ],
      { 'host-a': [7] },
    )
    const reason =
      'source changed since first attempt (fingerprint mismatch); resume refused'
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_resume') return Promise.reject(new Error(reason))
      if (command === 'transfer_list') {
        return Promise.resolve([backendRow({ state: 'failed', error: reason })])
      }
      return Promise.resolve(undefined)
    })

    await expect(useTransferStore.getState().resume(5)).rejects.toThrow(
      'fingerprint mismatch',
    )

    const item = useTransferStore.getState().items[0]
    expect(item.state).toBe('failed')
    expect(item.error).toBe(reason)
    expect(useTransferStore.getState().busyIds).not.toContain(5)
    expect(readStorage()).toEqual([
      expect.objectContaining({ id: 5, state: 'failed' }),
    ])
  })
})
