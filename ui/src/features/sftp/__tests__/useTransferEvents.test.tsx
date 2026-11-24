//! F2 Task 4：传输事件监听注册窗口的补偿对账（TDD）。
//!
//! 竞态：`transfer_add` 返回后行已登记，但 `watchTransfer` 的异步监听尚未
//! 生效；快速任务在此期间完成时 done 事件丢失，行停在 running 且历史缺记，
//! 只有再次展开/收起队列触发 reconcile 才恢复。`useTransferEvents` 在每次
//! 新监听注册完成（或失败）后安排一次短延迟 `reconcile()`：以
//! `transfer_list` 快照收敛终态并归档历史。
//!
//! 覆盖：
//! - 注册窗口内后端已完成（list 返回 done）：注册完成 + 计时器触发后行
//!   done、历史归档，无需手动 reconcile；
//! - 批量新增监听只产生一次补偿对账；已有监听不重复调度；
//! - 卸载清理计时器（之后不再对账）；
//! - 注册失败仍有一次补偿且不重试/不重复；补偿对账本身失败不产生未处理
//!   rejection，后续显式 reconcile 仍可收敛。

import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useTransferStore, type TransferItemView } from '../transferStore'
import {
  DEFAULT_TRANSFER_HISTORY_SETTINGS,
  useTransferHistoryStore,
} from '../transferHistory'
import type { TransferItemDto } from '../transferApi'
import { useTransferEvents } from '../useTransferEvents'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

/** 越过实现延迟（150ms）的推进量。 */
const COMPENSATION_WINDOW_MS = 200

type TestHandler = (event: { event: string; id: number; payload: unknown }) => void

/** 事件名 → 监听集合（与真实 listen 封装同样的可解绑语义）。 */
const listeners = new Map<string, Set<TestHandler>>()

function listenerCount(name: string): number {
  return listeners.get(name)?.size ?? 0
}

function EventsHarness() {
  useTransferEvents()
  return null
}

function viewItem(patch: Partial<TransferItemView> = {}): TransferItemView {
  return {
    id: 1,
    sessionId: 7,
    hostId: 'host-a',
    direction: 'download',
    localPath: 'C:/tmp/a.bin',
    remotePath: '/home/user/a.bin',
    state: 'running',
    bytesDone: 0,
    size: 10,
    speedBps: 0,
    ...patch,
  }
}

/** 后端已完成行（`transfer_list` 快照）。 */
function doneRow(id: number): TransferItemDto {
  return {
    id,
    session_id: 7,
    direction: 'download',
    local_path: `C:/tmp/${id}.bin`,
    remote_path: `/home/user/${id}.bin`,
    size: 10,
    bytes_done: 10,
    state: 'done',
    part_path: '',
  }
}

function seed(items: TransferItemView[]): void {
  act(() => {
    useTransferStore.setState({
      items,
      activeHostSessions: {},
      pendingProgress: {},
      pendingDone: {},
      retiredIds: [],
      busyIds: [],
      persistenceEnabled: true,
    })
  })
}

/** 冲刷监听注册的微任务链（两个 listen + watchTransfer + then）。 */
async function flushRegistration(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** 推进补偿计时器并冲刷其异步 reconcile。 */
async function advanceCompensationWindow(ms = COMPENSATION_WINDOW_MS): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    await Promise.resolve()
  })
}

function listCalls(): number {
  return invokeMock.mock.calls.filter(([command]) => command === 'transfer_list').length
}

beforeEach(() => {
  vi.clearAllMocks()
  listeners.clear()
  window.localStorage.clear()
  useTransferStore.setState({
    items: [],
    activeHostSessions: {},
    pendingProgress: {},
    pendingDone: {},
    retiredIds: [],
    busyIds: [],
    persistenceEnabled: true,
  })
  useTransferHistoryStore.setState({
    records: [],
    settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
    tombstones: [],
    clearedAt: null,
    processKeys: {},
    persistenceEnabled: true,
  })
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockImplementation(async (event: string, handler: TestHandler) => {
    const set = listeners.get(event) ?? new Set<TestHandler>()
    set.add(handler)
    listeners.set(event, set)
    return () => {
      set.delete(handler)
      if (set.size === 0 && listeners.get(event) === set) listeners.delete(event)
    }
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useTransferEvents 监听注册窗口补偿对账', () => {
  it('注册窗口内后端已完成：计时器触发后行 done、历史归档，无需手动 reconcile', async () => {
    vi.useFakeTimers()
    invokeMock.mockImplementation(async (command: string) =>
      command === 'transfer_list' ? [doneRow(11)] : undefined,
    )
    seed([viewItem({ id: 11, state: 'running', bytesDone: 0, size: 10 })])

    render(<EventsHarness />)
    await flushRegistration()

    // 监听已生效（done 事件若到达会被处理），但后端此时已完成、事件丢失。
    expect(listenerCount('transfer://progress/11')).toBe(1)
    expect(listenerCount('transfer://done/11')).toBe(1)
    expect(useTransferStore.getState().items[0]?.state).toBe('running')
    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(listCalls()).toBe(0)

    await advanceCompensationWindow()

    const item = useTransferStore.getState().items[0]
    expect(item).toMatchObject({ id: 11, state: 'done', bytesDone: 10 })
    expect(typeof item?.finishedAt).toBe('number')
    const records = useTransferHistoryStore.getState().records
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ id: 11, result: 'done', size: 10 })
    expect(listCalls()).toBe(1)

    // 已有监听（或已注销的 done 行）不重复调度补偿对账。
    act(() => {
      useTransferStore.setState((state) => ({
        items: state.items.map((current) => ({ ...current, size: 10 })),
      }))
    })
    await advanceCompensationWindow()
    expect(listCalls()).toBe(1)
  })

  it('批量新增监听合并为一次补偿 reconcile', async () => {
    vi.useFakeTimers()
    invokeMock.mockImplementation(async (command: string) =>
      command === 'transfer_list' ? [doneRow(21), doneRow(22), doneRow(23)] : undefined,
    )
    seed([
      viewItem({ id: 21, state: 'running' }),
      viewItem({ id: 22, state: 'running' }),
      viewItem({ id: 23, state: 'running' }),
    ])

    render(<EventsHarness />)
    await flushRegistration()
    expect(listenerCount('transfer://progress/21')).toBe(1)
    expect(listenerCount('transfer://progress/22')).toBe(1)
    expect(listenerCount('transfer://progress/23')).toBe(1)

    await advanceCompensationWindow()

    expect(listCalls()).toBe(1)
    for (const id of [21, 22, 23]) {
      expect(useTransferStore.getState().items.find((item) => item.id === id)?.state).toBe('done')
    }
    expect(useTransferHistoryStore.getState().records.map((record) => record.id).sort()).toEqual([
      21, 22, 23,
    ])
  })

  it('卸载清理补偿计时器：之后不再对账', async () => {
    vi.useFakeTimers()
    invokeMock.mockImplementation(async (command: string) =>
      command === 'transfer_list' ? [doneRow(31)] : undefined,
    )
    seed([viewItem({ id: 31, state: 'running' })])

    const { unmount } = render(<EventsHarness />)
    await flushRegistration()
    expect(listenerCount('transfer://progress/31')).toBe(1)

    unmount()
    expect(listenerCount('transfer://progress/31')).toBe(0)

    await advanceCompensationWindow(COMPENSATION_WINDOW_MS * 5)
    expect(listCalls()).toBe(0)
    expect(useTransferStore.getState().items[0]?.state).toBe('running')
  })

  it('注册失败仍安排一次补偿对账；不重试注册、不重复对账', async () => {
    vi.useFakeTimers()
    invokeMock.mockImplementation(async (command: string) =>
      command === 'transfer_list' ? [doneRow(41)] : undefined,
    )
    listenMock.mockRejectedValueOnce(new Error('listen failed'))
    seed([viewItem({ id: 41, state: 'running' })])

    render(<EventsHarness />)
    await flushRegistration()
    // 首个 listen 失败即拒绝，watchTransfer 不再注册 done 监听。
    expect(listenerCount('transfer://progress/41')).toBe(0)
    expect(listenerCount('transfer://done/41')).toBe(0)

    await advanceCompensationWindow()
    expect(useTransferStore.getState().items[0]).toMatchObject({ id: 41, state: 'done' })
    expect(useTransferHistoryStore.getState().records.map((record) => record.id)).toEqual([41])
    expect(listCalls()).toBe(1)

    // 再推进更久：不重试注册、不产生第二次对账。
    await advanceCompensationWindow(COMPENSATION_WINDOW_MS * 5)
    expect(listCalls()).toBe(1)
    expect(listenMock).toHaveBeenCalledTimes(1)
  })

  it('补偿对账失败不产生未处理 rejection；后续显式 reconcile 仍可收敛', async () => {
    vi.useFakeTimers()
    let fail = true
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== 'transfer_list') return undefined
      if (fail) throw new Error('transfer_list failed')
      return [doneRow(51)]
    })
    seed([viewItem({ id: 51, state: 'running' })])

    render(<EventsHarness />)
    await flushRegistration()
    await advanceCompensationWindow()

    // 补偿对账已执行但失败：行保持 running，无未处理 rejection 中断测试。
    expect(listCalls()).toBe(1)
    expect(useTransferStore.getState().items[0]?.state).toBe('running')

    fail = false
    await act(async () => {
      await useTransferStore.getState().reconcile()
    })
    expect(useTransferStore.getState().items[0]?.state).toBe('done')
    expect(useTransferHistoryStore.getState().records.map((record) => record.id)).toEqual([51])
  })
})