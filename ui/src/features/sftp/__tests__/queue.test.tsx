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
import ConflictDialog, { CONFLICT_ARM_WINDOW_MS } from '../ConflictDialog'
import SftpPanel from '../SftpPanel'
import { useWorkspace, type PaneInit } from '../../../stores/workspace'
import {
  useTransferStore,
  type TransferItemView,
} from '../transferStore'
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
})

afterEach(() => {
  cleanup()
})

describe('传输队列抽屉：聚合头与展开/收起', () => {
  it('收起态显示 running/queued 计数；点击展开逐行渲染，再点收起', () => {
    seed([
      viewItem({ id: 1, state: 'running' }),
      viewItem({ id: 2, state: 'queued' }),
      viewItem({ id: 3, state: 'queued' }),
      viewItem({ id: 4, state: 'paused' }),
      viewItem({ id: 5, state: 'failed', error: 'connection lost' }),
      viewItem({ id: 6, state: 'restore-pending' }),
      viewItem({ id: 7, state: 'done' }),
    ])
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
    const list = screen.getByTestId('transfer-queue-list')
    expect(list.children).toHaveLength(7)
    for (const id of [1, 2, 3, 4, 5, 6, 7]) {
      expect(within(list).getByTestId(`transfer-row-${id}`)).toBeTruthy()
    }

    toggleDrawer()
    expect(queueEl().getAttribute('data-open')).toBe('0')
    expect(screen.queryByTestId('transfer-queue-list')).toBeNull()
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
    openDrawer()

    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))
    const error = await screen.findByTestId('transfer-queue-error')
    expect(error.textContent).toContain('操作失败：retry failed')

    // 队列只剩其他主机行：过滤后为空，错误条不回退、不泄露其他主机行。
    act(() => {
      useTransferStore.setState({
        items: [viewItem({ id: 5, hostId: 'host-b', sessionId: 8, state: 'queued' })],
      })
    })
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
    openDrawer()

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

    // failed：状态 + 错误摘要；title 保存原文。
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
    openDrawer()

    const error = within(rowEl(8)).getByTestId('transfer-error-8')
    expect(error.textContent).not.toBe(detail)
    expect(error.textContent?.endsWith('…')).toBe(true)
    expect((error.textContent ?? '').length).toBeLessThanOrEqual(81)
    expect(error.getAttribute('title')).toBe(detail)
  })
})

describe('传输队列抽屉：按状态分派操作', () => {
  it('queued/running→暂停+取消，paused→恢复+取消，failed→重试+取消，done 无操作', () => {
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
        viewItem({ id: 4, state: 'failed', error: 'boom' }),
        viewItem({ id: 5, state: 'done' }),
      ],
      // paused 行恢复需要其 session 仍活跃（评审 I2 门控）。
      { 'host-a': [7] },
    )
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

    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))
    expect(retry).toHaveBeenCalledWith(4)
    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '取消' }))
    expect(cancel).toHaveBeenCalledWith(4)

    expect(within(rowEl(5)).queryAllByRole('button')).toHaveLength(0)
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
    openDrawer()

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
    openDrawer()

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
    openDrawer()

    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))
    const error = await screen.findByTestId('transfer-queue-error')
    expect(error.textContent).toBe('会话已断开：打开主机后可重试')
  })

  it('retry 返回 restarted：提示续传凭据缺失、已从头开始', async () => {
    const retry = vi.fn(async () => 'restarted' as const)
    useTransferStore.setState({ retry })
    seed([viewItem({ id: 4, state: 'failed', error: 'boom' })], { 'host-a': [7] })
    render(<TransferQueue />)
    openDrawer()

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
    openDrawer()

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
