//! SFTP 传输队列抽屉与冲突对话框测试（M2a Task 10，TDD）：
//!
//! - 抽屉：默认收起只显示聚合头（running/queued 计数）；点击展开逐行渲染
//!   方向图标、文件名（basename 双分隔符 + title 完整路径）、进度百分比
//!   （size=0 不除零）、运行中速度、状态与失败错误摘要（title 原文）；
//! - 操作按状态分派：queued/running→暂停/取消，paused→恢复/取消，
//!   failed→重试/取消，restore-pending→恢复（canRestore 门控）/取消，
//!   done 无操作；动作参数为行 id；
//! - ConflictDialog：覆盖/跳过/重命名三策略、目标路径与 rename_candidate
//!   展示、覆盖 danger、Esc 与背板取消返回 skip；
//! - SftpPanel 真实接线：onConflict 注入 DualPane，连续两个冲突按请求
//!   顺序逐条弹窗并 resolve（不丢请求、不悬挂 Promise）；新实例输入闸门
//!   防止同一坐标快速双击把上一条选择施加到下一条；卸载时未决请求以
//!   skip 收尾；
//! - 入队闭环（评审 I1）：拖拽成功后经 trackEnqueued 登记 store（hostId/
//!   size/方向/路径），聚合头计数与持久化恢复门控可用；失败/未决冲突不登记。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { homeDir } from '@tauri-apps/api/path'
import TransferQueue from '../TransferQueue'
import { formatFinishedAt } from '../format'
import ConflictDialog, { CONFLICT_ARM_WINDOW_MS } from '../ConflictDialog'
import SftpPanel from '../SftpPanel'
import { useWorkspace, type PaneInit } from '../../../stores/workspace'
import {
  TRANSFER_STORAGE_KEY,
  useTransferStore,
  type TransferItemView,
} from '../transferStore'
import {
  DEFAULT_TRANSFER_HISTORY_SETTINGS,
  TRANSFER_HISTORY_SETTINGS_KEY,
  TRANSFER_HISTORY_STORAGE_KEY,
  useTransferHistoryStore,
  type TransferHistoryRecord,
} from '../transferHistory'
import type {
  ConflictHandler,
  ConflictStrategy,
  TransferAddResult,
  TransferJob,
} from '../transferApi'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn() }))

const invokeMock = vi.mocked(invoke)
const homeMock = vi.mocked(homeDir)

/** 等待冲突对话框输入闸门解除（新实例挂载后 armWindow 内忽略指针）。 */
async function armConflictDialog(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, CONFLICT_ARM_WINDOW_MS + 60))
  })
}

/** 原始动作引用（部分用例以 spy 替换 action，用例间复位）。 */
const ORIGINAL_ACTIONS = {
  pause: useTransferStore.getState().pause,
  resume: useTransferStore.getState().resume,
  cancel: useTransferStore.getState().cancel,
  retry: useTransferStore.getState().retry,
  restore: useTransferStore.getState().restore,
}

/** 视图条目构造器（默认一条排队中的上传任务）。 */
function viewItem(patch: Partial<TransferItemView> = {}): TransferItemView {
  return {
    id: 1,
    sessionId: 7,
    hostId: 'host-a',
    direction: 'upload',
    localPath: 'C:\\tmp\\a.bin',
    remotePath: '/home/user/a.bin',
    state: 'queued',
    bytesDone: 0,
    size: 1000,
    speedBps: 0,
    ...patch,
  }
}

/** 注入 store 行（测试不依赖真实入队/IPC）。 */
function seed(
  items: TransferItemView[],
  activeHostSessions: Record<string, number[]> = {},
): void {
  act(() => {
    useTransferStore.setState({
      items,
      activeHostSessions,
      pendingProgress: {},
      pendingDone: {},
      retiredIds: [],
      busyIds: [],
    })
  })
}

/** 历史视图固定时间（本地时区格式由 formatFinishedAt 统一）。 */
const HISTORY_NOW = new Date(2026, 4, 20, 10, 30).getTime()

/** 历史记录构造器（默认 host-a / session 7 的已完成上传）。 */
function historyRecord(
  patch: Partial<TransferHistoryRecord> = {},
): TransferHistoryRecord {
  return {
    historyKey: 'hk-1',
    id: 1,
    sessionId: 7,
    hostId: 'host-a',
    direction: 'upload',
    localPath: 'C:\\tmp\\a.bin',
    remotePath: '/home/user/a.bin',
    size: 1024,
    result: 'done',
    finishedAt: HISTORY_NOW,
    ...patch,
  }
}

/** 注入历史 store（records/settings；不触发持久化）。 */
function seedHistory(
  records: TransferHistoryRecord[] = [],
  settings = DEFAULT_TRANSFER_HISTORY_SETTINGS,
): void {
  act(() => {
    useTransferHistoryStore.setState({
      records,
      settings: { ...settings },
      tombstones: [],
      clearedAt: null,
      processKeys: {},
      persistenceEnabled: true,
    })
  })
}

function openHistory(): void {
  openDrawer()
  fireEvent.click(screen.getByTestId('transfer-view-tab-history'))
}

function queueEl(): HTMLElement {
  return screen.getByTestId('transfer-queue')
}

function toggleDrawer(): void {
  fireEvent.click(screen.getByTestId('transfer-queue-toggle'))
}

function openDrawer(): void {
  if (screen.queryByTestId('transfer-queue-list') === null) toggleDrawer()
}

function rowEl(id: number): HTMLElement {
  return screen.getByTestId(`transfer-row-${id}`)
}

/** 可控 DataTransfer 假件（与 T9 测试同一缝）。 */
function makeDataTransfer(types: string[] = []): DataTransfer {
  const store = new Map<string, string>()
  const dataTransfer = {
    types,
    getData: (type: string) => store.get(type) ?? '',
    setData: vi.fn((type: string, value: string) => {
      store.set(type, value)
      if (!types.includes(type)) types.push(type)
    }),
    clearData: () => {
      store.clear()
      types.length = 0
    },
    dropEffect: 'none',
    effectAllowed: 'all',
  }
  return dataTransfer as unknown as DataTransfer
}

function dragLocalFile(name: string): DataTransfer {
  const dataTransfer = makeDataTransfer()
  fireEvent.dragStart(screen.getByTestId(`local-entry-${name}`), { dataTransfer })
  return dataTransfer
}

function dragRemoteFile(name: string): DataTransfer {
  const dataTransfer = makeDataTransfer()
  fireEvent.dragStart(screen.getByTestId(`remote-entry-${name}`), { dataTransfer })
  return dataTransfer
}

beforeEach(() => {
  invokeMock.mockReset()
  invokeMock.mockImplementation((command: string) => {
    if (command === 'transfer_list') return Promise.resolve([])
    return Promise.resolve(undefined)
  })
  homeMock.mockReset()
  homeMock.mockResolvedValue('/home/user')
  window.localStorage.clear()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useTransferStore.setState({
    items: [],
    activeHostSessions: {},
    pendingProgress: {},
    pendingDone: {},
    retiredIds: [],
    busyIds: [],
    ...ORIGINAL_ACTIONS,
  })
  seedHistory()
})

afterEach(() => {
  cleanup()
})

describe('传输队列抽屉：聚合头与展开/收起', () => {
  it('收起态显示 running/queued 计数；展开活动视图只显示活动行，done/failed 在历史视图', () => {
    seed([
      viewItem({ id: 1, state: 'running' }),
      viewItem({ id: 2, state: 'queued' }),
      viewItem({ id: 3, state: 'queued' }),
      viewItem({ id: 4, state: 'paused' }),
      viewItem({ id: 5, state: 'failed', error: 'connection lost', finishedAt: HISTORY_NOW }),
      viewItem({ id: 6, state: 'restore-pending' }),
      viewItem({ id: 7, state: 'done', finishedAt: HISTORY_NOW }),
    ])
    seedHistory([historyRecord({ historyKey: 'hk-7', id: 7 })])
    render(<TransferQueue />)

    expect(queueEl().getAttribute('data-open')).toBe('0')
    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 1 / 排队 2',
    )
    expect(screen.queryByTestId('transfer-queue-list')).toBeNull()

    toggleDrawer()
    expect(queueEl().getAttribute('data-open')).toBe('1')
    expect(screen.getByTestId('transfer-queue-toggle').getAttribute('aria-expanded')).toBe(
      'true',
    )
    // 活动视图严格排除 done/failed：只保留 queued/running/paused/restore-pending。
    const list = screen.getByTestId('transfer-queue-list')
    expect(list.children).toHaveLength(5)
    for (const id of [1, 2, 3, 4, 6]) {
      expect(within(list).getByTestId(`transfer-row-${id}`)).toBeTruthy()
    }
    expect(screen.queryByTestId('transfer-row-5')).toBeNull()
    expect(screen.queryByTestId('transfer-row-7')).toBeNull()
    expect(screen.getByTestId('transfer-tab-activity-count').textContent).toBe('5')
    expect(screen.getByTestId('transfer-tab-history-count').textContent).toBe('2')

    // 历史视图：当前 failed 行沿用原行；done 记录按 historyKey 渲染（不重复
    // 渲染 store 中的 done item）。
    fireEvent.click(screen.getByTestId('transfer-view-tab-history'))
    expect(screen.queryByTestId('transfer-queue-list')).toBeNull()
    expect(screen.getByTestId('transfer-row-5')).toBeTruthy()
    expect(screen.getByTestId('transfer-history-row-hk-7')).toBeTruthy()
    expect(screen.queryByTestId('transfer-row-7')).toBeNull()

    toggleDrawer()
    expect(queueEl().getAttribute('data-open')).toBe('0')
    expect(screen.queryByTestId('transfer-queue-list')).toBeNull()
    expect(screen.queryByTestId('transfer-history-list')).toBeNull()
    expect(screen.getByTestId('transfer-queue-toggle').getAttribute('aria-expanded')).toBe(
      'false',
    )
  })

  it('空队列：展开显示空态文案', () => {
    render(<TransferQueue />)
    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 0 / 排队 0',
    )
    openDrawer()
    expect(screen.getByTestId('transfer-queue-empty').textContent).toContain('暂无传输任务')
  })
})

describe('传输队列抽屉：当前主机作用域', () => {
  it('只显示当前主机行与同会话过渡行；其他主机隐藏，汇总计数基于过滤后集合', () => {
    seed([
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'running' }),
      viewItem({ id: 2, hostId: 'host-a', sessionId: 7, state: 'queued' }),
      viewItem({ id: 3, hostId: 'host-b', sessionId: 8, state: 'queued' }),
      viewItem({ id: 4, hostId: null, sessionId: 7, state: 'queued' }),
      viewItem({ id: 5, hostId: null, sessionId: 8, state: 'paused' }),
    ])
    render(<TransferQueue hostId="host-a" sessionId={7} />)

    // host-a 自身 running 1 / queued 1，加上 hostId 缺失但 session 匹配的过渡行 1。
    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 1 / 排队 2',
    )
    openDrawer()

    const list = screen.getByTestId('transfer-queue-list')
    expect(list.children).toHaveLength(3)
    for (const id of [1, 2, 4]) {
      expect(within(list).getByTestId(`transfer-row-${id}`)).toBeTruthy()
    }
    expect(screen.queryByTestId('transfer-row-3')).toBeNull()
    expect(screen.queryByTestId('transfer-row-5')).toBeNull()
  })

  it('hostId 缺失但 sessionId 匹配的过渡行在当前主机下可见', () => {
    seed([viewItem({ id: 4, hostId: null, sessionId: 7, state: 'running' })])
    render(<TransferQueue hostId="host-a" sessionId={7} />)

    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 1 / 排队 0',
    )
    openDrawer()
    expect(rowEl(4)).toBeTruthy()
  })

  it.each<string | null>([null, ''])(
    '当前 hostId 为 %s 时不显示无法归属的行',
    (value) => {
      seed([
        viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'queued' }),
        viewItem({ id: 4, hostId: null, sessionId: 7, state: 'queued' }),
      ])
      render(<TransferQueue hostId={value} sessionId={7} />)

      expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
        '传输中 0 / 排队 0',
      )
      openDrawer()
      expect(screen.queryAllByTestId(/^transfer-row-/)).toHaveLength(0)
      expect(screen.getByTestId('transfer-queue-empty').textContent).toBe(
        '当前主机暂无传输任务',
      )
    },
  )

  it('过滤后其余行不渲染，可见行动作仍可用', () => {
    const pause = vi.fn(async () => true)
    const cancel = vi.fn(async () => 'canceled' as const)
    useTransferStore.setState({ pause, cancel })
    seed([
      viewItem({ id: 2, hostId: 'host-a', sessionId: 7, state: 'queued' }),
      viewItem({ id: 3, hostId: 'host-b', sessionId: 8, state: 'queued' }),
    ])
    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openDrawer()

    expect(screen.queryByTestId('transfer-row-3')).toBeNull()
    fireEvent.click(within(rowEl(2)).getByRole('button', { name: '暂停' }))
    expect(pause).toHaveBeenCalledWith(2)
    fireEvent.click(within(rowEl(2)).getByRole('button', { name: '取消' }))
    expect(cancel).toHaveBeenCalledWith(2)
  })

  it('过滤后为空仍显示动作错误条与主机空态', async () => {
    const retry = vi.fn(async () => {
      throw new Error('retry failed')
    })
    useTransferStore.setState({ retry })
    seed([viewItem({ id: 4, hostId: 'host-a', sessionId: 7, state: 'failed', error: 'boom' })], {
      'host-a': [7],
    })
    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openHistory()

    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))
    const error = await screen.findByTestId('transfer-queue-error')
    expect(error.textContent).toContain('操作失败：retry failed')

    // 队列只剩其他主机行：切回活动视图为空，错误条保留、不泄露其他主机行。
    act(() => {
      useTransferStore.setState({
        items: [viewItem({ id: 5, hostId: 'host-b', sessionId: 8, state: 'queued' })],
      })
    })
    fireEvent.click(screen.getByTestId('transfer-view-tab-activity'))
    expect(screen.getByTestId('transfer-queue-error')).toBe(error)
    expect(screen.getByTestId('transfer-queue-empty').textContent).toBe(
      '当前主机暂无传输任务',
    )
    expect(screen.queryByTestId('transfer-row-5')).toBeNull()
  })

  it('未传 hostId 时保持全局模式：所有归属（含未知）行均显示', () => {
    seed([
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'running' }),
      viewItem({ id: 2, hostId: 'host-b', sessionId: 8, state: 'paused' }),
      viewItem({ id: 3, hostId: null, sessionId: 9, state: 'queued' }),
    ])
    render(<TransferQueue />)

    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 1 / 排队 1',
    )
    openDrawer()
    const list = screen.getByTestId('transfer-queue-list')
    expect(list.children).toHaveLength(3)
    for (const id of [1, 2, 3]) {
      expect(within(list).getByTestId(`transfer-row-${id}`)).toBeTruthy()
    }
  })

  it('hostId 非空 + sessionId=null：只显示该主机行，不显示任何无法归属行', () => {
    seed([
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'queued' }),
      // sessionId 恰好等于行内数字也不得显示：会话作用域已缺失。
      viewItem({ id: 4, hostId: null, sessionId: 7, state: 'queued' }),
      viewItem({ id: 5, hostId: 'host-b', sessionId: 8, state: 'queued' }),
    ])
    render(<TransferQueue hostId="host-a" sessionId={null} />)

    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 0 / 排队 1',
    )
    openDrawer()
    expect(rowEl(1)).toBeTruthy()
    expect(screen.queryByTestId('transfer-row-4')).toBeNull()
    expect(screen.queryByTestId('transfer-row-5')).toBeNull()
  })

  it('切换 hostId/sessionId 作用域时重置动作错误条', async () => {
    const retry = vi.fn(async () => {
      throw new Error('retry failed')
    })
    useTransferStore.setState({ retry })
    seed(
      [viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'failed', error: 'boom' })],
      { 'host-a': [7] },
    )
    const view = render(<TransferQueue hostId="host-a" sessionId={7} />)
    openHistory()

    fireEvent.click(within(rowEl(1)).getByRole('button', { name: '重试' }))
    expect(await screen.findByTestId('transfer-queue-error')).toBeTruthy()

    // 面板/弹窗切换会话或主机：旧作用域的错误不得带入新上下文。
    view.rerender(<TransferQueue hostId="host-b" sessionId={8} />)
    await waitFor(() => {
      expect(screen.queryByTestId('transfer-queue-error')).toBeNull()
    })

    // 切回旧作用域同样不复现（真正重置，而非仅按作用域隐藏）。
    view.rerender(<TransferQueue hostId="host-a" sessionId={7} />)
    await waitFor(() => {
      expect(screen.queryByTestId('transfer-queue-error')).toBeNull()
    })
  })
})

describe('传输队列抽屉：行渲染', () => {
  it('方向图标、basename（兼容 / 与 \\）、title 完整路径、进度与速度/状态', () => {
    seed([
      viewItem({
        id: 1,
        direction: 'upload',
        state: 'running',
        localPath: 'C:\\Users\\me\\projects\\report.txt',
        remotePath: '/srv/report.txt',
        bytesDone: 512,
        size: 1024,
        speedBps: 1024,
      }),
      viewItem({
        id: 2,
        direction: 'download',
        state: 'paused',
        localPath: 'C:\\Users\\me\\Downloads\\target.dat',
        remotePath: '/video/sub/source.dat',
        bytesDone: 300,
        size: 1000,
        speedBps: 0,
      }),
      viewItem({
        id: 3,
        state: 'queued',
        size: 0,
        bytesDone: 0,
      }),
      viewItem({
        id: 4,
        state: 'failed',
        error: 'connection lost',
        bytesDone: 100,
        size: 1000,
      }),
    ])
    render(<TransferQueue />)
    openDrawer()

    const upload = rowEl(1)
    expect(within(upload).getByLabelText('上传')).toBeTruthy()
    expect(upload.getAttribute('data-direction')).toBe('upload')
    const uploadName = within(upload).getByTestId('transfer-name-1')
    expect(uploadName.textContent).toBe('report.txt')
    expect(uploadName.getAttribute('title')).toBe(
      'C:\\Users\\me\\projects\\report.txt → /srv/report.txt',
    )
    expect(within(upload).getByTestId('transfer-percent-1').textContent).toBe('50%')
    expect(
      within(upload).getByTestId('transfer-progress-1').getAttribute('aria-valuenow'),
    ).toBe('50')
    expect(within(upload).getByTestId('transfer-speed-1').textContent).toBe('1 KB/s')
    expect(within(upload).getByTestId('transfer-state-1').textContent).toBe('传输中')

    const download = rowEl(2)
    expect(within(download).getByLabelText('下载')).toBeTruthy()
    expect(within(download).getByTestId('transfer-name-2').textContent).toBe('target.dat')
    expect(within(download).getByTestId('transfer-percent-2').textContent).toBe('30%')
    // 非运行态不显示速度。
    expect(within(download).queryByTestId('transfer-speed-2')).toBeNull()
    expect(within(download).getByTestId('transfer-state-2').textContent).toBe('已暂停')

    // size=0 不除零：0%，进度条 aria 值合法。
    const zero = rowEl(3)
    expect(within(zero).getByTestId('transfer-percent-3').textContent).toBe('0%')
    expect(
      within(zero).getByTestId('transfer-progress-3').getAttribute('aria-valuenow'),
    ).toBe('0')

    // failed 行在历史视图：状态 + 错误摘要；title 保存原文。
    openHistory()
    const failed = rowEl(4)
    expect(within(failed).getByTestId('transfer-state-4').textContent).toBe('失败')
    const error = within(failed).getByTestId('transfer-error-4')
    expect(error.textContent).toBe('connection lost')
    expect(error.getAttribute('title')).toBe('connection lost')
  })

  it('failed 长错误显示截断摘要，title 为原文', () => {
    const detail = `source changed: ${'x'.repeat(120)}`
    seed([viewItem({ id: 8, state: 'failed', error: detail })])
    render(<TransferQueue />)
    openHistory()

    const error = within(rowEl(8)).getByTestId('transfer-error-8')
    expect(error.textContent).not.toBe(detail)
    expect(error.textContent?.endsWith('…')).toBe(true)
    expect((error.textContent ?? '').length).toBeLessThanOrEqual(81)
    expect(error.getAttribute('title')).toBe(detail)
  })
})

describe('传输队列抽屉：按状态分派操作', () => {
  it('活动行按状态分派操作；failed 在历史视图重试/取消，done 仅可删除历史', () => {
    const pause = vi.fn(async () => true)
    const resume = vi.fn(async () => 'queued' as const)
    const cancel = vi.fn(async () => 'canceled' as const)
    const retry = vi.fn(async () => 'queued' as const)
    useTransferStore.setState({ pause, resume, cancel, retry })

    seed(
      [
        viewItem({ id: 1, state: 'queued' }),
        viewItem({ id: 2, state: 'running' }),
        viewItem({ id: 3, state: 'paused' }),
        viewItem({ id: 4, state: 'failed', error: 'boom', finishedAt: HISTORY_NOW }),
        viewItem({ id: 5, state: 'done', finishedAt: HISTORY_NOW }),
      ],
      // paused 行恢复需要其 session 仍活跃（评审 I2 门控）。
      { 'host-a': [7] },
    )
    seedHistory([historyRecord({ historyKey: 'hk-5', id: 5 })])
    render(<TransferQueue />)
    openDrawer()

    fireEvent.click(within(rowEl(1)).getByRole('button', { name: '暂停' }))
    expect(pause).toHaveBeenCalledWith(1)
    fireEvent.click(within(rowEl(1)).getByRole('button', { name: '取消' }))
    expect(cancel).toHaveBeenCalledWith(1)

    fireEvent.click(within(rowEl(2)).getByRole('button', { name: '暂停' }))
    expect(pause).toHaveBeenCalledWith(2)
    fireEvent.click(within(rowEl(2)).getByRole('button', { name: '取消' }))
    expect(cancel).toHaveBeenCalledWith(2)

    fireEvent.click(within(rowEl(3)).getByRole('button', { name: '恢复' }))
    expect(resume).toHaveBeenCalledWith(3)
    fireEvent.click(within(rowEl(3)).getByRole('button', { name: '取消' }))
    expect(cancel).toHaveBeenCalledWith(3)

    // done/failed 不在活动视图。
    expect(screen.queryByTestId('transfer-row-4')).toBeNull()
    expect(screen.queryByTestId('transfer-row-5')).toBeNull()

    openHistory()
    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))
    expect(retry).toHaveBeenCalledWith(4)
    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '取消' }))
    expect(cancel).toHaveBeenCalledWith(4)
    // failed 不提供删除；done 历史无重试/取消，仅有删除入口。
    expect(within(rowEl(4)).queryByRole('button', { name: '删除' })).toBeNull()
    const doneRow = screen.getByTestId('transfer-history-row-hk-5')
    expect(within(doneRow).queryByRole('button', { name: '重试' })).toBeNull()
    expect(within(doneRow).queryByRole('button', { name: '取消' })).toBeNull()
    expect(within(doneRow).getByRole('button', { name: '删除' })).toBeTruthy()
  })

  it('restore-pending：恢复按钮仅在 canRestore=true 时可用，不可用有 title 说明', () => {
    const restore = vi.fn(async () => 9)
    const cancel = vi.fn(async () => 'canceled' as const)
    useTransferStore.setState({ restore, cancel })

    const restored = viewItem({
      id: -1,
      direction: 'download',
      hostId: 'host-a',
      state: 'restore-pending',
      bytesDone: 100,
      size: 500,
    })
    seed([restored], {})
    render(<TransferQueue />)
    openDrawer()

    const restoreButton = within(rowEl(-1)).getByRole('button', { name: '恢复' }) as HTMLButtonElement
    expect(restoreButton.disabled).toBe(true)
    expect(restoreButton.getAttribute('title')).toBe('重新打开该主机会话后可恢复')
    fireEvent.click(restoreButton)
    expect(restore).not.toHaveBeenCalled()

    // 该主机会话打开 → canRestore 通过订阅刷新，按钮启用。
    act(() => {
      useTransferStore.setState({ activeHostSessions: { 'host-a': [7] } })
    })
    expect(restoreButton.disabled).toBe(false)
    expect(restoreButton.getAttribute('title')).toBeNull()
    fireEvent.click(restoreButton)
    expect(restore).toHaveBeenCalledWith(-1)

    fireEvent.click(within(rowEl(-1)).getByRole('button', { name: '取消' }))
    expect(cancel).toHaveBeenCalledWith(-1)
  })

  it('store 动作拒绝：显示错误条与原始错误 title', async () => {
    const retry = vi.fn(async () => {
      throw new Error('retry failed')
    })
    useTransferStore.setState({ retry })
    seed([viewItem({ id: 4, state: 'failed', error: 'boom' })], { 'host-a': [7] })
    render(<TransferQueue />)
    openHistory()

    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))
    const error = await screen.findByTestId('transfer-queue-error')
    expect(error.textContent).toContain('操作失败：retry failed')
    expect(error.getAttribute('title')).toBe('retry failed')
  })

  it('retry 后后端已因源指纹变化失败：行即时显示失败原因（无需重开抽屉）', async () => {
    seed([viewItem({ id: 4, state: 'failed', error: 'old failure' })], { 'host-a': [7] })
    const reason =
      'source changed since first attempt (fingerprint mismatch); resume refused'
    let retried = false
    invokeMock.mockImplementation((command: string) => {
      if (command === 'transfer_retry') {
        retried = true
        return Promise.resolve(undefined)
      }
      if (command === 'transfer_list') {
        if (!retried) return Promise.resolve([])
        return Promise.resolve([
          {
            id: 4,
            session_id: 7,
            direction: 'upload',
            local_path: 'C:/tmp/a.bin',
            remote_path: '/home/user/a.bin',
            size: 1000,
            bytes_done: 0,
            state: 'failed',
            part_path: '',
            error: reason,
          },
        ])
      }
      return Promise.resolve(undefined)
    })
    render(<TransferQueue />)
    openHistory()

    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))

    await waitFor(() => expect(rowEl(4).getAttribute('data-state')).toBe('failed'))
    const error = within(rowEl(4)).getByTestId('transfer-error-4')
    expect(error.textContent).toContain('fingerprint mismatch')
    expect(error.getAttribute('title')).toBe(reason)
    // 行仍可操作（闸门已释放），不会卡在“操作进行中”。
    expect(
      within(rowEl(4)).getByRole('button', { name: '取消' }).hasAttribute('disabled'),
    ).toBe(false)
  })

  it('retry 返回 session-closed：提示“打开主机后可重试”', async () => {
    const retry = vi.fn(async () => 'session-closed' as const)
    useTransferStore.setState({ retry })
    seed([viewItem({ id: 4, state: 'failed', error: 'boom' })], { 'host-a': [7] })
    render(<TransferQueue />)
    openHistory()

    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))
    const error = await screen.findByTestId('transfer-queue-error')
    expect(error.textContent).toBe('会话已断开：打开主机后可重试')
  })

  it('retry 返回 restarted：提示续传凭据缺失、已从头开始', async () => {
    const retry = vi.fn(async () => 'restarted' as const)
    useTransferStore.setState({ retry })
    seed([viewItem({ id: 4, state: 'failed', error: 'boom' })], { 'host-a': [7] })
    render(<TransferQueue />)
    openHistory()

    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))
    const error = await screen.findByTestId('transfer-queue-error')
    expect(error.textContent).toBe('跨会话续传凭据缺失，已从头开始传输。')
  })

  it('failed 行跨会话重试冲突 skip：提示已跳过并保持失败', async () => {
    const handler = vi.fn(async (): Promise<ConflictStrategy> => 'skip')
    useTransferStore.setState({
      ...ORIGINAL_ACTIONS,
      items: [
        viewItem({
          id: 4,
          hostId: 'host-a',
          state: 'failed',
          error: 'boom',
          bytesDone: 100,
          partPath: 'C:/tmp/a.bin.4.part',
        }),
      ],
      activeHostSessions: { 'host-a': [22] },
      pendingProgress: {},
      pendingDone: {},
      retiredIds: [],
      busyIds: [],
    })
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'transfer_add') return [{ conflict: true, rename_candidate: 'a (1).bin' }]
      if (command === 'transfer_list') return []
      return undefined
    })
    render(<TransferQueue onConflict={handler} />)
    openHistory()

    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))
    const error = await screen.findByTestId('transfer-queue-error')
    expect(error.textContent).toBe('已跳过重试，该任务保持失败；可取消该行后重新传输。')
    expect(handler).toHaveBeenCalled()
    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: 4,
      state: 'failed',
      partPath: 'C:/tmp/a.bin.4.part',
    })
  })

  it('paused 行旧 session 关闭但 host 有新会话：恢复按钮可用', () => {
    seed(
      [viewItem({ id: 3, sessionId: 7, hostId: 'host-a', state: 'paused' })],
      { 'host-a': [22] },
    )
    render(<TransferQueue />)
    openDrawer()

    const resumeButton = within(rowEl(3)).getByRole('button', { name: '恢复' }) as HTMLButtonElement
    expect(resumeButton.disabled).toBe(false)
    expect(resumeButton.getAttribute('title')).toBeNull()
  })

  it('restore 返回 null（目标冲突/状态变化）：显示恢复未完成的可操作提示', async () => {
    const restore = vi.fn(async () => null)
    useTransferStore.setState({ restore })
    seed(
      [
        viewItem({
          id: -1,
          hostId: 'host-a',
          state: 'restore-pending',
          bytesDone: 100,
          size: 500,
        }),
      ],
      { 'host-a': [7] },
    )
    render(<TransferQueue />)
    openDrawer()

    fireEvent.click(within(rowEl(-1)).getByRole('button', { name: '恢复' }))
    const error = await screen.findByTestId('transfer-queue-error')
    expect(error.textContent).toContain('恢复未完成')
    expect(error.textContent).toContain('取消该行后重新拖拽')
  })

  it('restore 返回 restarted：提示续传凭据缺失、已从头开始', async () => {
    const restore = vi.fn(async () => 'restarted' as const)
    useTransferStore.setState({ restore })
    seed(
      [
        viewItem({
          id: -1,
          hostId: 'host-a',
          state: 'restore-pending',
          bytesDone: 100,
          size: 500,
          partPath: 'C:/tmp/f.bin.3.part',
        }),
      ],
      { 'host-a': [7] },
    )
    render(<TransferQueue />)
    openDrawer()

    fireEvent.click(within(rowEl(-1)).getByRole('button', { name: '恢复' }))
    const error = await screen.findByTestId('transfer-queue-error')
    expect(error.textContent).toBe('跨会话续传凭据缺失，已从头开始传输。')
  })
})

describe('传输队列：历史视图与保留设置', () => {
  it('无历史时展开历史显示空态', () => {
    render(<TransferQueue />)
    openHistory()
    expect(screen.getByTestId('transfer-history-empty').textContent).toBe(
      '暂无传输历史',
    )
    expect(screen.queryByTestId('transfer-tab-history-failed')).toBeNull()
  })

  it('历史 tab 显示 failed 数量（活动视图下也能发现失败）', () => {
    seed([
      viewItem({ id: 4, hostId: 'host-a', sessionId: 7, state: 'failed', error: 'boom' }),
      viewItem({ id: 5, hostId: 'host-a', sessionId: 7, state: 'failed', error: 'boom' }),
      viewItem({ id: 6, hostId: 'host-a', sessionId: 7, state: 'queued' }),
    ])
    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openDrawer()

    const failedBadge = screen.getByTestId('transfer-tab-history-failed')
    expect(failedBadge.textContent).toContain('2')
    expect(failedBadge.getAttribute('title')).toBe('失败 2')
    expect(screen.queryByTestId('transfer-row-4')).toBeNull()
    expect(screen.queryByTestId('transfer-row-5')).toBeNull()
  })

  it('历史已完成行：方向/文件名/大小/结果/时间与路径 title', () => {
    seed([])
    seedHistory([
      historyRecord({
        historyKey: 'hk-done',
        id: 9,
        direction: 'download',
        localPath: 'C:\\Users\\me\\Downloads\\report.txt',
        remotePath: '/srv/report.txt',
        size: 2048,
        finishedAt: HISTORY_NOW,
      }),
    ])
    render(<TransferQueue />)
    openHistory()

    const row = screen.getByTestId('transfer-history-row-hk-done')
    expect(row.getAttribute('data-state')).toBe('done')
    expect(row.getAttribute('data-direction')).toBe('download')
    expect(within(row).getByLabelText('下载')).toBeTruthy()
    const name = within(row).getByTestId('history-name-hk-done')
    expect(name.textContent).toBe('report.txt')
    expect(name.getAttribute('title')).toBe(
      'C:\\Users\\me\\Downloads\\report.txt → /srv/report.txt',
    )
    expect(within(row).getByTestId('history-size-hk-done').textContent).toBe('2 KB')
    expect(within(row).getByTestId('history-result-hk-done').textContent).toBe('已完成')
    expect(within(row).getByTestId('history-time-hk-done').textContent).toBe(
      formatFinishedAt(HISTORY_NOW),
    )
  })

  it('历史失败行沿用动作门禁与失败时间；缺失时间显示 —；不提供删除', () => {
    seed(
      [
        viewItem({
          id: 4,
          hostId: 'host-a',
          sessionId: 7,
          state: 'failed',
          error: 'connection lost',
          finishedAt: HISTORY_NOW,
        }),
        viewItem({ id: 5, hostId: 'host-a', sessionId: 7, state: 'failed', error: 'boom' }),
      ],
      { 'host-a': [7] },
    )
    const retry = vi.fn(async () => 'queued' as const)
    const cancel = vi.fn(async () => 'canceled' as const)
    useTransferStore.setState({ retry, cancel })
    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openHistory()

    const failed = rowEl(4)
    expect(within(failed).getByTestId('transfer-error-4').textContent).toBe('connection lost')
    expect(within(failed).getByTestId('transfer-finished-4').textContent).toBe(
      formatFinishedAt(HISTORY_NOW),
    )
    expect(within(rowEl(5)).getByTestId('transfer-finished-5').textContent).toBe('—')

    fireEvent.click(within(failed).getByRole('button', { name: '重试' }))
    expect(retry).toHaveBeenCalledWith(4)
    fireEvent.click(within(failed).getByRole('button', { name: '取消' }))
    expect(cancel).toHaveBeenCalledWith(4)
    expect(within(failed).queryByRole('button', { name: '删除' })).toBeNull()
  })

  it('历史 done 按 hostId 过滤；hostId 缺失记录按当前 sessionId 回退', () => {
    seed([
      viewItem({
        id: 9,
        hostId: null,
        sessionId: 7,
        state: 'failed',
        error: 'boom',
        finishedAt: HISTORY_NOW,
      }),
    ])
    seedHistory([
      historyRecord({ historyKey: 'hk-host', hostId: 'host-a', sessionId: 7 }),
      historyRecord({ historyKey: 'hk-other', hostId: 'host-b', sessionId: 8, id: 2 }),
      historyRecord({ historyKey: 'hk-fallback', hostId: null, sessionId: 7, id: 3 }),
      historyRecord({ historyKey: 'hk-fallback-other', hostId: null, sessionId: 8, id: 4 }),
    ])
    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openHistory()

    expect(screen.getByTestId('transfer-history-row-hk-host')).toBeTruthy()
    expect(screen.getByTestId('transfer-history-row-hk-fallback')).toBeTruthy()
    expect(screen.queryByTestId('transfer-history-row-hk-other')).toBeNull()
    expect(screen.queryByTestId('transfer-history-row-hk-fallback-other')).toBeNull()
    expect(rowEl(9)).toBeTruthy()
    expect(screen.getByTestId('transfer-tab-history-count').textContent).toBe('3')
  })

  it('hostId 为空：历史不显示无法归属的记录并给空态', () => {
    seed([
      viewItem({ id: 9, hostId: null, sessionId: 7, state: 'failed', error: 'boom' }),
    ])
    seedHistory([historyRecord({ historyKey: 'hk-fallback', hostId: null, sessionId: 7 })])
    render(<TransferQueue hostId="" sessionId={7} />)
    openHistory()

    expect(screen.getByTestId('transfer-history-empty').textContent).toBe(
      '当前主机暂无传输历史',
    )
    expect(screen.queryByTestId('transfer-history-row-hk-fallback')).toBeNull()
  })

  it('结果/方向筛选组合过滤历史 done 与 failed', () => {
    seed([
      viewItem({
        id: 21,
        hostId: 'host-a',
        sessionId: 7,
        direction: 'upload',
        state: 'failed',
        error: 'boom',
        finishedAt: HISTORY_NOW,
      }),
      viewItem({
        id: 22,
        hostId: 'host-a',
        sessionId: 7,
        direction: 'download',
        state: 'failed',
        error: 'boom',
        finishedAt: HISTORY_NOW - 1000,
      }),
    ])
    seedHistory([
      historyRecord({ historyKey: 'hk-up', direction: 'upload' }),
      historyRecord({
        historyKey: 'hk-down',
        id: 2,
        direction: 'download',
        finishedAt: HISTORY_NOW - 2000,
      }),
    ])
    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openHistory()

    // M5：可见分组标签区分两个“全部”。
    const resultGroup = screen
      .getByTestId('history-filter-result-all')
      .closest('[role="group"]') as HTMLElement
    const directionGroup = screen
      .getByTestId('history-filter-direction-all')
      .closest('[role="group"]') as HTMLElement
    expect(within(resultGroup).getByText('结果')).toBeTruthy()
    expect(within(directionGroup).getByText('方向')).toBeTruthy()

    const countRows = (): number =>
      screen.queryAllByTestId(/^transfer-(history-row|row)-/).length
    expect(countRows()).toBe(4)

    fireEvent.click(screen.getByTestId('history-filter-result-done'))
    expect(
      screen.getByTestId('history-filter-result-done').getAttribute('aria-pressed'),
    ).toBe('true')
    expect(countRows()).toBe(2)
    expect(screen.queryByTestId('transfer-row-21')).toBeNull()

    fireEvent.click(screen.getByTestId('history-filter-direction-download'))
    expect(countRows()).toBe(1)
    expect(screen.getByTestId('transfer-history-row-hk-down')).toBeTruthy()

    fireEvent.click(screen.getByTestId('history-filter-result-failed'))
    expect(countRows()).toBe(1)
    expect(rowEl(22)).toBeTruthy()

    fireEvent.click(screen.getByTestId('history-filter-direction-upload'))
    expect(countRows()).toBe(1)
    expect(rowEl(21)).toBeTruthy()
  })

  it('筛选无匹配显示筛选空态', () => {
    seed([])
    seedHistory([historyRecord({ historyKey: 'hk-up', direction: 'upload' })])
    render(<TransferQueue />)
    openHistory()

    fireEvent.click(screen.getByTestId('history-filter-result-failed'))
    expect(screen.getByTestId('transfer-history-empty').textContent).toBe(
      '没有符合筛选条件的历史记录',
    )
  })

  it('单条删除已完成：应用内确认后按 historyKey 删除，取消不删', () => {
    seed([])
    seedHistory([
      historyRecord({ historyKey: 'hk-del', id: 11 }),
      historyRecord({ historyKey: 'hk-keep', id: 12, finishedAt: HISTORY_NOW - 1000 }),
    ])
    render(<TransferQueue />)
    openHistory()

    fireEvent.click(screen.getByTestId('history-delete-hk-del'))
    const dialog = screen.getByRole('alertdialog', { name: '删除历史记录' })
    expect(within(dialog).getByText(/a\.bin/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(
      useTransferHistoryStore.getState().records.map((entry) => entry.historyKey),
    ).toEqual(['hk-del', 'hk-keep'])

    fireEvent.click(screen.getByTestId('history-delete-hk-del'))
    fireEvent.click(
      within(
        screen.getByRole('alertdialog', { name: '删除历史记录' }),
      ).getByRole('button', { name: '删除' }),
    )
    expect(screen.queryByTestId('transfer-history-row-hk-del')).toBeNull()
    expect(
      useTransferHistoryStore.getState().records.map((entry) => entry.historyKey),
    ).toEqual(['hk-keep'])
    const stored: unknown = JSON.parse(
      window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY) ?? '[]',
    )
    expect(Array.isArray(stored) ? stored.length : -1).toBe(1)
  })

  it('清空已完成仅删除当前主机 done 历史；failed/paused/restore-pending 与 tk-transfers 不受影响', () => {
    const items = [
      viewItem({
        id: 4,
        hostId: 'host-a',
        state: 'failed',
        error: 'boom',
        finishedAt: HISTORY_NOW,
      }),
      viewItem({ id: 5, hostId: 'host-a', state: 'paused' }),
      viewItem({ id: -1, hostId: 'host-a', state: 'restore-pending' }),
      viewItem({ id: 6, hostId: 'host-a', state: 'done', finishedAt: HISTORY_NOW }),
    ]
    seed(items)
    seedHistory([
      historyRecord({ historyKey: 'hk-1', id: 6 }),
      historyRecord({ historyKey: 'hk-2', id: 7, finishedAt: HISTORY_NOW - 1000 }),
    ])
    const stored = JSON.stringify([
      {
        id: 4,
        sessionId: 7,
        hostId: 'host-a',
        direction: 'upload',
        localPath: 'C:\\tmp\\a.bin',
        remotePath: '/home/user/a.bin',
        state: 'failed',
        bytesDone: 0,
        size: 1000,
      },
    ])
    window.localStorage.setItem(TRANSFER_STORAGE_KEY, stored)

    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openHistory()

    fireEvent.click(screen.getByTestId('history-clear'))
    const dialog = screen.getByRole('alertdialog', {
      name: '清空当前主机已完成历史',
    })
    expect(
      within(dialog).getByText(/将删除当前主机的已完成传输历史/),
    ).toBeTruthy()
    expect(within(dialog).getByText(/不影响其他主机/)).toBeTruthy()
    expect(within(dialog).getByText(/不影响失败、暂停或待恢复任务/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(useTransferHistoryStore.getState().records).toHaveLength(2)

    fireEvent.click(screen.getByTestId('history-clear'))
    fireEvent.click(
      within(
        screen.getByRole('alertdialog', { name: '清空当前主机已完成历史' }),
      ).getByRole('button', { name: '清空当前主机' }),
    )
    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(useTransferStore.getState().items).toEqual(items)
    expect(window.localStorage.getItem(TRANSFER_STORAGE_KEY)).toBe(stored)
    expect(screen.queryByTestId('transfer-history-row-hk-1')).toBeNull()
    // 当前 failed 行仍可重试/取消，未随清空移除。
    expect(rowEl(4)).toBeTruthy()
    // 当前主机已无可见 done 记录：清空入口禁用。
    expect(
      (screen.getByTestId('history-clear') as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('清空已完成只删除当前主机记录，不影响其他主机', () => {
    seed([])
    seedHistory([
      historyRecord({ historyKey: 'hk-a', id: 1, hostId: 'host-a', sessionId: 7 }),
      historyRecord({
        historyKey: 'hk-b',
        id: 2,
        hostId: 'host-b',
        sessionId: 8,
        finishedAt: HISTORY_NOW - 1000,
      }),
      historyRecord({
        historyKey: 'hk-null-a',
        id: 3,
        hostId: null,
        sessionId: 7,
        finishedAt: HISTORY_NOW - 2000,
      }),
      historyRecord({
        historyKey: 'hk-null-b',
        id: 4,
        hostId: null,
        sessionId: 8,
        finishedAt: HISTORY_NOW - 3000,
      }),
    ])
    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openHistory()

    expect(screen.getByTestId('transfer-history-row-hk-a')).toBeTruthy()
    expect(screen.getByTestId('transfer-history-row-hk-null-a')).toBeTruthy()
    expect(screen.queryByTestId('transfer-history-row-hk-b')).toBeNull()
    expect(screen.queryByTestId('transfer-history-row-hk-null-b')).toBeNull()

    fireEvent.click(screen.getByTestId('history-clear'))
    fireEvent.click(
      within(
        screen.getByRole('alertdialog', { name: '清空当前主机已完成历史' }),
      ).getByRole('button', { name: '清空当前主机' }),
    )

    expect(
      useTransferHistoryStore.getState().records.map((entry) => entry.historyKey),
    ).toEqual(['hk-b', 'hk-null-b'])
    expect(screen.queryByTestId('transfer-history-row-hk-a')).toBeNull()
    expect(screen.queryByTestId('transfer-history-row-hk-null-a')).toBeNull()
    expect(screen.getByTestId('transfer-tab-history-count').textContent).toBe('0')
  })

  it('当前主机无可见记录时清空按钮禁用，不触发跨主机删除', () => {
    seed([])
    seedHistory([
      historyRecord({ historyKey: 'hk-b', id: 2, hostId: 'host-b', sessionId: 8 }),
    ])
    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openHistory()

    const clear = screen.getByTestId('history-clear') as HTMLButtonElement
    expect(clear.disabled).toBe(true)
    fireEvent.click(clear)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(useTransferHistoryStore.getState().records).toHaveLength(1)
  })

  it('保留设置默认 30/200；非法值行内提示、首错聚焦且不保存', () => {
    seed([])
    seedHistory()
    render(<TransferQueue />)
    openHistory()
    fireEvent.click(screen.getByTestId('history-settings-toggle'))

    const days = screen.getByTestId('history-days') as HTMLInputElement
    const count = screen.getByTestId('history-count') as HTMLInputElement
    expect(days.value).toBe('30')
    expect(count.value).toBe('200')

    fireEvent.change(days, { target: { value: '0' } })
    fireEvent.change(count, { target: { value: '5001' } })
    fireEvent.click(screen.getByTestId('history-settings-save'))
    const daysError = screen.getByTestId('history-days-error')
    const countError = screen.getByTestId('history-count-error')
    expect(daysError.textContent).toBe('请输入 1–3650 之间的整数')
    expect(countError.textContent).toBe('请输入 1–5000 之间的整数')
    expect(daysError.getAttribute('role')).toBe('alert')
    expect(countError.getAttribute('role')).toBe('alert')
    expect(days.getAttribute('aria-invalid')).toBe('true')
    expect(count.getAttribute('aria-invalid')).toBe('true')
    // 首错聚焦（M4）：天数优先。
    expect(document.activeElement).toBe(days)
    expect(useTransferHistoryStore.getState().settings).toEqual(
      DEFAULT_TRANSFER_HISTORY_SETTINGS,
    )

    // 修改字段即清除该字段旧错误，另一字段错误保留。
    fireEvent.change(days, { target: { value: '30' } })
    expect(screen.queryByTestId('history-days-error')).toBeNull()
    expect(days.getAttribute('aria-invalid')).toBe('false')
    expect(screen.getByTestId('history-count-error')).toBeTruthy()

    fireEvent.change(days, { target: { value: '3651' } })
    fireEvent.change(count, { target: { value: '' } })
    fireEvent.click(screen.getByTestId('history-settings-save'))
    expect(screen.getByTestId('history-days-error')).toBeTruthy()
    expect(screen.getByTestId('history-count-error')).toBeTruthy()
    expect(document.activeElement).toBe(days)
    expect(useTransferHistoryStore.getState().settings).toEqual(
      DEFAULT_TRANSFER_HISTORY_SETTINGS,
    )
  })

  it('保存合法天数后立即按天裁剪并持久化', () => {
    const now = Date.now()
    seedHistory([
      historyRecord({ historyKey: 'hk-old', id: 1, finishedAt: now - 2 * 86_400_000 }),
      historyRecord({ historyKey: 'hk-new', id: 2, finishedAt: now }),
    ])
    render(<TransferQueue />)
    openHistory()
    fireEvent.click(screen.getByTestId('history-settings-toggle'))
    fireEvent.change(screen.getByTestId('history-days'), { target: { value: '1' } })
    fireEvent.change(screen.getByTestId('history-count'), { target: { value: '200' } })
    fireEvent.click(screen.getByTestId('history-settings-save'))

    expect(useTransferHistoryStore.getState().settings).toEqual({
      retentionDays: 1,
      retentionCount: 200,
    })
    expect(
      useTransferHistoryStore.getState().records.map((entry) => entry.historyKey),
    ).toEqual(['hk-new'])
    expect(window.localStorage.getItem(TRANSFER_HISTORY_SETTINGS_KEY)).toBe(
      JSON.stringify({ retentionDays: 1, retentionCount: 200 }),
    )
    const stored: unknown = JSON.parse(
      window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY) ?? '[]',
    )
    expect(Array.isArray(stored) ? stored.length : -1).toBe(1)
  })

  it('保存合法条数后立即按条数裁剪', () => {
    const now = Date.now()
    seedHistory([
      historyRecord({ historyKey: 'hk-newer', id: 3, finishedAt: now }),
      historyRecord({ historyKey: 'hk-older', id: 2, finishedAt: now - 60_000 }),
    ])
    render(<TransferQueue />)
    openHistory()
    fireEvent.click(screen.getByTestId('history-settings-toggle'))
    fireEvent.change(screen.getByTestId('history-count'), { target: { value: '1' } })
    fireEvent.click(screen.getByTestId('history-settings-save'))

    expect(
      useTransferHistoryStore.getState().records.map((entry) => entry.historyKey),
    ).toEqual(['hk-newer'])
  })

  it('readOnlyHistory：历史可查看，隐藏删除/清空/设置且不写历史键', () => {
    const sentinel = 'sentinel-history'
    window.localStorage.setItem(TRANSFER_HISTORY_STORAGE_KEY, sentinel)
    seed([
      viewItem({
        id: 4,
        hostId: 'host-a',
        sessionId: 7,
        state: 'failed',
        error: 'boom',
        finishedAt: HISTORY_NOW,
      }),
    ])
    seedHistory([historyRecord({ historyKey: 'hk-ro' })])
    render(<TransferQueue readOnlyHistory hostId="host-a" sessionId={7} />)
    openHistory()

    expect(screen.getByTestId('transfer-history-row-hk-ro')).toBeTruthy()
    expect(rowEl(4)).toBeTruthy()
    expect(screen.getByTestId('history-readonly').textContent).toContain(
      '仅显示本窗口期间完成的记录',
    )
    expect(screen.queryByTestId('history-clear')).toBeNull()
    expect(screen.queryByTestId('history-settings-toggle')).toBeNull()
    expect(screen.queryByRole('button', { name: '删除' })).toBeNull()

    fireEvent.click(screen.getByTestId('history-filter-result-done'))
    fireEvent.click(screen.getByTestId('history-filter-result-all'))
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toBe(sentinel)
  })

  it('主窗口历史提供清空与保留设置入口', () => {
    seedHistory([historyRecord({ historyKey: 'hk-1' })])
    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openHistory()

    const clear = screen.getByTestId('history-clear') as HTMLButtonElement
    expect(clear.disabled).toBe(false)
    expect(clear.getAttribute('title')).toBe('清空当前主机已完成历史')
    expect(screen.getByTestId('history-settings-toggle')).toBeTruthy()
    expect(screen.queryByTestId('history-readonly')).toBeNull()
  })

  it('保留设置固定在滚动区之外（M3）', () => {
    seedHistory([historyRecord({ historyKey: 'hk-1' })])
    render(<TransferQueue hostId="host-a" sessionId={7} />)
    openHistory()
    fireEvent.click(screen.getByTestId('history-settings-toggle'))

    const form = screen.getByTestId('history-settings')
    const scroll = screen.getByTestId('transfer-history-scroll')
    expect(scroll.contains(form)).toBe(false)
    expect(
      screen.getByTestId('transfer-queue-body').getAttribute('data-settings-open'),
    ).toBe('1')
  })

  it('活动/历史 tab：方向键切换、焦点跟随、aria 状态正确', () => {
    seed([viewItem({ id: 1, state: 'running' })])
    render(<TransferQueue />)
    openDrawer()

    const activity = screen.getByTestId('transfer-view-tab-activity')
    const history = screen.getByTestId('transfer-view-tab-history')
    expect(activity.getAttribute('role')).toBe('tab')
    expect(activity.getAttribute('aria-selected')).toBe('true')
    expect(history.getAttribute('aria-selected')).toBe('false')
    expect(activity.getAttribute('tabindex')).toBe('0')
    expect(history.getAttribute('tabindex')).toBe('-1')

    activity.focus()
    fireEvent.keyDown(activity, { key: 'ArrowRight' })
    expect(history.getAttribute('aria-selected')).toBe('true')
    expect(history.getAttribute('tabindex')).toBe('0')
    expect(document.activeElement).toBe(history)
    expect(screen.getByTestId('transfer-history-list')).toBeTruthy()

    fireEvent.keyDown(history, { key: 'ArrowLeft' })
    expect(activity.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(activity)
    expect(screen.getByTestId('transfer-queue-list')).toBeTruthy()

    fireEvent.keyDown(activity, { key: 'End' })
    expect(history.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(history)
    fireEvent.keyDown(history, { key: 'Home' })
    expect(activity.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(activity)
  })
})

describe('ConflictDialog：三种策略与安全取消', () => {
  const TARGET = '/srv/report.txt'
  const CANDIDATE = 'report (1).txt'

  function renderDialog(
    onResolve: (strategy: ConflictStrategy) => void = vi.fn(),
  ): (strategy: ConflictStrategy) => void {
    render(
      <ConflictDialog
        open
        targetPath={TARGET}
        renameCandidate={CANDIDATE}
        onResolve={onResolve}
        // 单实例策略语义用 0ms 闸门；跨请求闸门由 SftpPanel 集成用例覆盖。
        armWindowMs={0}
      />,
    )
    return onResolve
  }

  it('显示目标路径与 rename 候选；覆盖为 danger；三按钮返回各自策略', () => {
    const onResolve = vi.fn()
    render(
      <ConflictDialog
        open
        targetPath={TARGET}
        renameCandidate={CANDIDATE}
        onResolve={onResolve}
        armWindowMs={0}
      />,
    )

    expect(screen.getByTestId('conflict-target').textContent).toBe(TARGET)
    expect(screen.getByTestId('conflict-target').getAttribute('title')).toBe(TARGET)
    expect(screen.getByTestId('conflict-candidate').textContent).toContain(CANDIDATE)
    const renameButton = screen.getByRole('button', { name: /重命名/ })
    expect(renameButton.textContent).toContain('report (1).txt')
    // 评审 M1：重命名分支固定说明（从零开始、旧临时文件不自动删除）。
    expect(screen.getByTestId('conflict-rename-note').textContent).toContain(
      '旧临时文件不会自动删除',
    )

    const overwrite = screen.getByRole('button', { name: '覆盖' })
    expect(overwrite.className).toContain('btn-danger')
    fireEvent.click(overwrite)
    expect(onResolve).toHaveBeenCalledWith('overwrite')
  })

  it.each<[string, RegExp, ConflictStrategy]>([
    ['跳过', /跳过/, 'skip'],
    ['重命名', /重命名/, 'rename'],
  ])('%s 按钮返回对应策略', (_label, name, strategy) => {
    const onResolve = renderDialog()
    fireEvent.click(screen.getByRole('button', { name }))
    expect(onResolve).toHaveBeenCalledWith(strategy)
  })

  it('Esc 取消按 skip 返回（安全、不覆盖）', () => {
    const onResolve = renderDialog()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onResolve).toHaveBeenCalledWith('skip')
  })

  it('点击背板取消按 skip 返回', () => {
    const onResolve = renderDialog()
    fireEvent.mouseDown(screen.getByTestId('conflict-backdrop'))
    expect(onResolve).toHaveBeenCalledWith('skip')
  })

  it('输入闸门期内指针/背板激活被拒，Esc 立即 skip', () => {
    const onResolve = vi.fn()
    // 默认 400ms 闸门（不传 armWindowMs=0）。
    render(
      <ConflictDialog
        open
        targetPath={TARGET}
        renameCandidate={CANDIDATE}
        onResolve={onResolve}
      />,
    )
    // 按钮激活统一经 click（Enter/Space 原生激活同样落到 click）。
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }))
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    fireEvent.mouseDown(screen.getByTestId('conflict-backdrop'))
    expect(onResolve).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onResolve).toHaveBeenCalledWith('skip')
  })

  it('open=false 不渲染任何内容', () => {
    render(
      <ConflictDialog open={false} targetPath={TARGET} onResolve={vi.fn()} />,
    )
    expect(screen.queryByTestId('conflict-dialog')).toBeNull()
    expect(screen.queryByTestId('conflict-backdrop')).toBeNull()
  })

  it('allowApplyToAll：复选框仅批量请求展示，勾选后随策略返回 applyToAll', () => {
    const onResolve = vi.fn()
    render(
      <ConflictDialog
        open
        targetPath={TARGET}
        renameCandidate={CANDIDATE}
        allowApplyToAll
        onResolve={onResolve}
        armWindowMs={0}
      />,
    )
    const checkbox = screen.getByRole('checkbox', {
      name: '对本次批量剩余冲突应用同一策略',
    }) as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }))
    expect(onResolve).toHaveBeenCalledWith('overwrite', true)
  })

  it('单文件流程不展示 applyToAll 复选框，回调保持单一策略参数', () => {
    const onResolve = renderDialog()
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    expect(onResolve).toHaveBeenCalledWith('skip')
  })

  it('勾选后 Esc 仅跳过当前冲突，不扩散 applyToAll', () => {
    const onResolve = vi.fn()
    render(
      <ConflictDialog
        open
        targetPath={TARGET}
        allowApplyToAll
        onResolve={onResolve}
        armWindowMs={0}
      />,
    )
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: '对本次批量剩余冲突应用同一策略',
      }),
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onResolve).toHaveBeenCalledTimes(1)
    expect(onResolve).toHaveBeenCalledWith('skip')
    expect(onResolve).not.toHaveBeenCalledWith('skip', true)
  })

  it('勾选后点击背板仅跳过当前冲突，不扩散 applyToAll', () => {
    const onResolve = vi.fn()
    render(
      <ConflictDialog
        open
        targetPath={TARGET}
        allowApplyToAll
        onResolve={onResolve}
        armWindowMs={0}
      />,
    )
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: '对本次批量剩余冲突应用同一策略',
      }),
    )
    fireEvent.mouseDown(screen.getByTestId('conflict-backdrop'))
    expect(onResolve).toHaveBeenCalledTimes(1)
    expect(onResolve).toHaveBeenCalledWith('skip')
    expect(onResolve).not.toHaveBeenCalledWith('skip', true)
  })

  it('勾选后显式按钮仍返回 applyToAll=true（三种策略）', () => {
    for (const [label, strategy] of [
      ['跳过', 'skip'],
      ['重命名', 'rename'],
      ['覆盖', 'overwrite'],
    ] as const) {
      const onResolve = vi.fn()
      const view = render(
        <ConflictDialog
          open
          targetPath={TARGET}
          allowApplyToAll
          onResolve={onResolve}
          armWindowMs={0}
        />,
      )
      fireEvent.click(
        screen.getByRole('checkbox', {
          name: '对本次批量剩余冲突应用同一策略',
        }),
      )
      fireEvent.click(screen.getByRole('button', { name: label }))
      expect(onResolve).toHaveBeenCalledWith(strategy, true)
      view.unmount()
    }
  })
})

describe('SftpPanel 真实接线：onConflict → ConflictDialog 与入队登记', () => {
  const SSH_KIND: PaneInit['kind'] = { Ssh: { bookmark_id: 'bm-1' } }
  const sessionId = 7
  type TransferResponse = TransferAddResult[] | Error
  const addResponses: TransferResponse[] = []
  const localEntries = [
    { name: 'a.txt', path: '/home/user/a.txt', is_dir: false, size: 10 },
    { name: 'b.txt', path: '/home/user/b.txt', is_dir: false, size: 20 },
  ]
  const remoteEntries = [
    { name: 'archive', path: '/archive', is_dir: true, size: 0 },
    { name: 'r.txt', path: '/r.txt', is_dir: false, size: 34 },
  ]

  type AddCallArgs = { jobs: Array<Record<string, unknown>> }

  function addCalls(): AddCallArgs[] {
    return invokeMock.mock.calls
      .filter(([command]) => command === 'transfer_add')
      .map(([, args]) => args as AddCallArgs)
  }

  function openPanel(
    onConflictHandlerReady?: (handler: ConflictHandler) => void,
  ): ReturnType<typeof render> {
    const ws = useWorkspace.getState()
    const { tabId, paneId } = ws.openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: 'bm-1',
      kind: SSH_KIND,
    })
    ws.setPaneSession(tabId, paneId, String(sessionId))
    const view = render(
      <SftpPanel
        tabId={tabId}
        activePaneId={paneId}
        onConflictHandlerReady={onConflictHandlerReady}
      />,
    )
    fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true })
    return view
  }

  async function waitForEntries(): Promise<void> {
    await screen.findByTestId('local-entry-a.txt')
    await screen.findByTestId('remote-entry-archive')
  }

  beforeEach(() => {
    addResponses.length = 0
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'local_list_dir') return localEntries
      if (command === 'remote_list') return remoteEntries
      if (command === 'transfer_list') return []
      if (command === 'transfer_add') {
        const next = addResponses.shift()
        if (next instanceof Error) throw next
        return next ?? [{ id: 1 }]
      }
      throw new Error(`unexpected command: ${command}`)
    })
  })

  it('上传成功 → store 立即登记 hostId/size/路径与计数，持久化后恢复门控可用', async () => {
    addResponses.push([{ id: 5 }])
    openPanel()
    expect(screen.getByTestId('transfer-queue')).toBeTruthy()
    await waitForEntries()

    fireEvent.drop(screen.getByTestId('remote-list'), {
      dataTransfer: dragLocalFile('a.txt'),
    })
    await waitFor(() => expect(useTransferStore.getState().items).toHaveLength(1))
    const item = useTransferStore.getState().items[0]
    expect(item.id).toBe(5)
    expect(item.hostId).toBe('bm-1')
    expect(item.sessionId).toBe(sessionId)
    expect(item.direction).toBe('upload')
    expect(item.localPath).toBe('/home/user/a.txt')
    expect(item.remotePath).toBe('/a.txt')
    expect(item.size).toBe(10)
    expect(item.state).toBe('queued')
    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 0 / 排队 1',
    )

    // 持久化 roundtrip：重启后 restore-pending 保留 hostId，主机会话打开后
    // canRestore 才为真（恢复按钮门控数据链路可用）。
    act(() => {
      useTransferStore.setState({
        items: [],
        activeHostSessions: {},
        pendingProgress: {},
        pendingDone: {},
      })
    })
    expect(useTransferStore.getState().restoreFromStorage()).toBe(1)
    const restored = useTransferStore.getState().items[0]
    expect(restored.state).toBe('restore-pending')
    expect(restored.hostId).toBe('bm-1')
    expect(restored.size).toBe(10)
    expect(useTransferStore.getState().canRestore(restored.id)).toBe(false)
    act(() => {
      useTransferStore.getState().registerHostSession('bm-1', 99)
    })
    expect(useTransferStore.getState().canRestore(restored.id)).toBe(true)
  })

  it('下载成功 → size 来自远端条目，hostId/方向/路径登记', async () => {
    addResponses.push([{ id: 6 }])
    openPanel()
    await waitForEntries()
    await screen.findByTestId('remote-entry-r.txt')

    fireEvent.drop(screen.getByTestId('local-list'), {
      dataTransfer: dragRemoteFile('r.txt'),
    })
    await waitFor(() => expect(useTransferStore.getState().items).toHaveLength(1))
    const item = useTransferStore.getState().items[0]
    expect(item.id).toBe(6)
    expect(item.hostId).toBe('bm-1')
    expect(item.direction).toBe('download')
    expect(item.localPath).toBe('/home/user/r.txt')
    expect(item.remotePath).toBe('/r.txt')
    expect(item.size).toBe(34)
    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 0 / 排队 1',
    )
  })

  it('入队失败：不登记 store，聚合头保持 0', async () => {
    addResponses.push(new Error('upload failed'))
    openPanel()
    await waitForEntries()

    fireEvent.drop(screen.getByTestId('remote-list'), {
      dataTransfer: dragLocalFile('a.txt'),
    })
    const notice = await screen.findByTestId('remote-drop-notice')
    expect(notice.textContent).toContain('加入传输队列失败：upload failed')
    expect(useTransferStore.getState().items).toHaveLength(0)
    expect(screen.getByTestId('transfer-queue-toggle').textContent).toContain(
      '传输中 0 / 排队 0',
    )
  })

  it('冲突选择重命名：按后端 rename_candidate 结果登记最终目标路径', async () => {
    addResponses.push(
      [{ conflict: true, rename_candidate: 'a (1).txt' }],
      [{ id: 13, rename_candidate: 'a (1).txt' }],
    )
    openPanel()
    await waitForEntries()

    fireEvent.drop(screen.getByTestId('remote-list'), {
      dataTransfer: dragLocalFile('a.txt'),
    })
    await screen.findByTestId('conflict-dialog')
    await armConflictDialog()
    fireEvent.click(
      within(screen.getByTestId('conflict-dialog')).getByRole('button', { name: /重命名/ }),
    )

    await waitFor(() => expect(addCalls()).toHaveLength(2))
    expect(addCalls()[1].jobs[0].conflict).toBe('rename')
    await waitFor(() => expect(useTransferStore.getState().items).toHaveLength(1))
    const item = useTransferStore.getState().items[0]
    expect(item.id).toBe(13)
    expect(item.remotePath).toBe('/a (1).txt')
    expect(item.hostId).toBe('bm-1')
    expect(item.size).toBe(10)
  })

  it('连续两个冲突按到达顺序弹窗：首个覆盖、第二个跳过，逐条 resolve 且仅登记已入队项', async () => {
    addResponses.push(
      [{ conflict: true, rename_candidate: 'a (1).txt' }],
      [{ conflict: true, rename_candidate: 'b (1).txt' }],
      [{ id: 11 }],
    )
    openPanel()
    expect(screen.getByTestId('transfer-queue')).toBeTruthy()
    await waitForEntries()

    // 第一个冲突：对话框显示目标 /a.txt 与候选名。
    fireEvent.drop(screen.getByTestId('remote-list'), {
      dataTransfer: dragLocalFile('a.txt'),
    })
    await screen.findByTestId('conflict-dialog')
    expect(screen.getByTestId('conflict-target').textContent).toBe('/a.txt')
    expect(screen.getByTestId('conflict-candidate').textContent).toContain('a (1).txt')

    // 对话框未处理时第二个冲突到达：请求入队，仍只显示第一个。
    fireEvent.drop(screen.getByTestId('remote-list'), {
      dataTransfer: dragLocalFile('b.txt'),
    })
    await waitFor(() => expect(addCalls()).toHaveLength(2))
    expect(screen.getAllByTestId('conflict-dialog')).toHaveLength(1)
    expect(screen.getByTestId('conflict-target').textContent).toBe('/a.txt')
    // 冲突未决不入账。
    expect(useTransferStore.getState().items).toHaveLength(0)

    // 输入闸门解除后选择覆盖 → 重新入队并登记 A，队首切换到第二个冲突。
    await armConflictDialog()
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }))
    await waitFor(() => expect(screen.getByTestId('conflict-target').textContent).toBe('/b.txt'))
    expect(screen.getByTestId('conflict-candidate').textContent).toContain('b (1).txt')
    await waitFor(() => expect(addCalls()).toHaveLength(3))
    expect(addCalls()[2].jobs[0].conflict).toBe('overwrite')
    expect(addCalls()[2].jobs[0].remote_path).toBe('/a.txt')
    await waitFor(() => expect(useTransferStore.getState().items).toHaveLength(1))
    expect(useTransferStore.getState().items[0].remotePath).toBe('/a.txt')
    expect(useTransferStore.getState().items[0].hostId).toBe('bm-1')

    // 第二个选择跳过 → 不入队、不登记、对话框关闭、无悬挂请求。
    await armConflictDialog()
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    await waitFor(() => expect(screen.queryByTestId('conflict-dialog')).toBeNull())
    expect(addCalls()).toHaveLength(3)
    expect(useTransferStore.getState().items).toHaveLength(1)
  })

  it('跨请求双击覆盖：闸门内第二击不作用于下一条冲突，解除后可正常选择', async () => {
    addResponses.push(
      [{ conflict: true, rename_candidate: 'a (1).txt' }],
      [{ conflict: true, rename_candidate: 'b (1).txt' }],
      [{ id: 11 }],
      [{ id: 12 }],
    )
    openPanel()
    await waitForEntries()

    fireEvent.drop(screen.getByTestId('remote-list'), {
      dataTransfer: dragLocalFile('a.txt'),
    })
    await screen.findByTestId('conflict-dialog')
    fireEvent.drop(screen.getByTestId('remote-list'), {
      dataTransfer: dragLocalFile('b.txt'),
    })
    await waitFor(() => expect(addCalls()).toHaveLength(2))
    await armConflictDialog()

    // 第一击（覆盖）解决 A；B 在同一坐标的对话框立刻挂载。
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }))
    await waitFor(() => expect(screen.getByTestId('conflict-target').textContent).toBe('/b.txt'))
    expect(addCalls()).toHaveLength(3)

    // 第二击落在新实例输入闸门内：B 不得被解决（不重入队、对话框仍在）。
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80))
    })
    expect(screen.getByTestId('conflict-target').textContent).toBe('/b.txt')
    expect(addCalls()).toHaveLength(3)
    expect(useTransferStore.getState().items).toHaveLength(1)

    // 闸门解除后可正常选择 B。
    await armConflictDialog()
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }))
    await waitFor(() => expect(addCalls()).toHaveLength(4))
    expect(addCalls()[3].jobs[0].conflict).toBe('overwrite')
    expect(addCalls()[3].jobs[0].remote_path).toBe('/b.txt')
    await waitFor(() => expect(screen.queryByTestId('conflict-dialog')).toBeNull())
    await waitFor(() => expect(useTransferStore.getState().items).toHaveLength(2))
    expect(useTransferStore.getState().items[1].remotePath).toBe('/b.txt')
  })

  it('批量请求（allowApplyToAll）勾选后 resolve 决策对象，单文件保持字符串策略', async () => {
    const captured: { handler: ConflictHandler | null } = { handler: null }
    openPanel((current) => {
      captured.handler = current
    })
    await waitForEntries()
    const handler = captured.handler
    if (handler === null) throw new Error('conflict handler not captured')

    const job: TransferJob = {
      session_id: sessionId,
      direction: 'upload',
      local_path: '/home/user/a.txt',
      remote_path: '/a.txt',
    }
    const batchPromise = handler(job, 'a (1).txt', { allowApplyToAll: true })
    await screen.findByTestId('conflict-dialog')
    const checkbox = screen.getByRole('checkbox', {
      name: '对本次批量剩余冲突应用同一策略',
    }) as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    await armConflictDialog()
    fireEvent.click(checkbox)
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }))
    await expect(batchPromise).resolves.toEqual({
      strategy: 'overwrite',
      applyToAll: true,
    })

    // 单文件请求（无 options）：不展示复选框，resolve 仍为字符串。
    const singlePromise = handler(job, 'a (1).txt')
    await screen.findByTestId('conflict-dialog')
    expect(screen.queryByRole('checkbox')).toBeNull()
    await armConflictDialog()
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    await expect(singlePromise).resolves.toBe('skip')
  })

  it('批量请求勾选后背板跳过当前冲突，下一条冲突仍弹窗询问', async () => {
    const captured: { handler: ConflictHandler | null } = { handler: null }
    openPanel((current) => {
      captured.handler = current
    })
    await waitForEntries()
    const handler = captured.handler
    if (handler === null) throw new Error('conflict handler not captured')

    const job: TransferJob = {
      session_id: sessionId,
      direction: 'upload',
      local_path: '/home/user/a.txt',
      remote_path: '/a.txt',
    }
    const firstPromise = handler(job, 'a (1).txt', { allowApplyToAll: true })
    await screen.findByTestId('conflict-dialog')
    await armConflictDialog()
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: '对本次批量剩余冲突应用同一策略',
      }),
    )
    fireEvent.mouseDown(screen.getByTestId('conflict-backdrop'))
    await expect(firstPromise).resolves.toBe('skip')

    // 未缓存 applyToAll：第二条批量冲突仍需用户选择，且复选框复位未勾选。
    const secondPromise = handler(
      { ...job, remote_path: '/b.txt' },
      'b (1).txt',
      { allowApplyToAll: true },
    )
    await screen.findByTestId('conflict-dialog')
    const checkbox = screen.getByRole('checkbox', {
      name: '对本次批量剩余冲突应用同一策略',
    }) as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    await armConflictDialog()
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    await expect(secondPromise).resolves.toBe('skip')
  })

  it('两个冲突未决时卸载面板：捕获的 Promise 全部以 skip 收尾且不重入队', async () => {
    const captured: { handler: ConflictHandler | null } = { handler: null }
    const view = openPanel((current) => {
      captured.handler = current
    })
    await waitForEntries()
    const handler = captured.handler
    if (handler === null) throw new Error('conflict handler not captured')

    const jobA: TransferJob = {
      session_id: sessionId,
      direction: 'upload',
      local_path: '/home/user/a.txt',
      remote_path: '/a.txt',
    }
    const jobB: TransferJob = {
      session_id: sessionId,
      direction: 'upload',
      local_path: '/home/user/b.txt',
      remote_path: '/b.txt',
    }
    // 直接捕获 SftpPanel 处理器返回的两个 Promise（不依赖浏览器路径）。
    const first = handler(jobA, 'a (1).txt')
    const second = handler(jobB, 'b (1).txt')
    await screen.findByTestId('conflict-dialog')
    expect(screen.getByTestId('conflict-target').textContent).toBe('/a.txt')

    view.unmount()
    // 缺失 cleanup 时这两个 Promise 永不 resolve，await 将超时失败。
    await expect(first).resolves.toBe('skip')
    await expect(second).resolves.toBe('skip')
    // 未按覆盖/重命名推进，因此没有重新 transfer_add。
    expect(addCalls()).toHaveLength(0)
    expect(useTransferStore.getState().items).toHaveLength(0)
  })
})
