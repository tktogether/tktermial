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
//!   顺序逐条弹窗并 resolve（不丢请求、不悬挂 Promise）。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { homeDir } from '@tauri-apps/api/path'
import TransferQueue from '../TransferQueue'
import ConflictDialog from '../ConflictDialog'
import SftpPanel from '../SftpPanel'
import { useWorkspace, type PaneInit } from '../../../stores/workspace'
import {
  useTransferStore,
  type TransferItemView,
} from '../transferStore'
import type { ConflictStrategy, TransferAddResult } from '../transferApi'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn() }))

const invokeMock = vi.mocked(invoke)
const homeMock = vi.mocked(homeDir)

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
    const resume = vi.fn(async () => true)
    const cancel = vi.fn(async () => true)
    const retry = vi.fn(async () => true)
    useTransferStore.setState({ pause, resume, cancel, retry })

    seed([
      viewItem({ id: 1, state: 'queued' }),
      viewItem({ id: 2, state: 'running' }),
      viewItem({ id: 3, state: 'paused' }),
      viewItem({ id: 4, state: 'failed', error: 'boom' }),
      viewItem({ id: 5, state: 'done' }),
    ])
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
    const cancel = vi.fn(async () => true)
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
})

describe('ConflictDialog：三种策略与安全取消', () => {
  const TARGET = '/srv/report.txt'
  const CANDIDATE = '/srv/report (1).txt'

  function renderDialog(
    onResolve: (strategy: ConflictStrategy) => void = vi.fn(),
  ): (strategy: ConflictStrategy) => void {
    render(
      <ConflictDialog
        open
        targetPath={TARGET}
        renameCandidate={CANDIDATE}
        onResolve={onResolve}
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
      />,
    )

    expect(screen.getByTestId('conflict-target').textContent).toBe(TARGET)
    expect(screen.getByTestId('conflict-target').getAttribute('title')).toBe(TARGET)
    expect(screen.getByTestId('conflict-candidate').textContent).toContain(CANDIDATE)
    const renameButton = screen.getByRole('button', { name: /重命名/ })
    expect(renameButton.textContent).toContain('report (1).txt')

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

  it('open=false 不渲染任何内容', () => {
    render(
      <ConflictDialog open={false} targetPath={TARGET} onResolve={vi.fn()} />,
    )
    expect(screen.queryByTestId('conflict-dialog')).toBeNull()
    expect(screen.queryByTestId('conflict-backdrop')).toBeNull()
  })
})

describe('SftpPanel 真实接线：onConflict → ConflictDialog', () => {
  const SSH_KIND: PaneInit['kind'] = { Ssh: { bookmark_id: 'bm-1' } }
  const sessionId = 7
  const addResponses: TransferAddResult[][] = []
  const localEntries = [
    { name: 'a.txt', path: '/home/user/a.txt', is_dir: false, size: 10 },
    { name: 'b.txt', path: '/home/user/b.txt', is_dir: false, size: 20 },
  ]
  const remoteEntries = [{ name: 'archive', path: '/archive', is_dir: true, size: 0 }]

  type AddCallArgs = { jobs: Array<Record<string, unknown>> }

  function addCalls(): AddCallArgs[] {
    return invokeMock.mock.calls
      .filter(([command]) => command === 'transfer_add')
      .map(([, args]) => args as AddCallArgs)
  }

  function openPanel(): { tabId: string; paneId: string } {
    const ws = useWorkspace.getState()
    const { tabId, paneId } = ws.openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: 'bm-1',
      kind: SSH_KIND,
    })
    ws.setPaneSession(tabId, paneId, String(sessionId))
    render(<SftpPanel tabId={tabId} activePaneId={paneId} />)
    fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true })
    return { tabId, paneId }
  }

  beforeEach(() => {
    addResponses.length = 0
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'local_list_dir') return localEntries
      if (command === 'remote_list') return remoteEntries
      if (command === 'transfer_list') return []
      if (command === 'transfer_add') {
        const next = addResponses.shift()
        return next ?? [{ id: 1 }]
      }
      throw new Error(`unexpected command: ${command}`)
    })
  })

  it('连续两个冲突按到达顺序弹窗：首个覆盖、第二个跳过，逐条 resolve', async () => {
    addResponses.push(
      [{ conflict: true, rename_candidate: '/a (1).txt' }],
      [{ conflict: true, rename_candidate: '/b (1).txt' }],
      [{ id: 11 }],
    )
    openPanel()
    expect(screen.getByTestId('transfer-queue')).toBeTruthy()
    await screen.findByTestId('local-entry-a.txt')
    await screen.findByTestId('remote-entry-archive')

    // 第一个冲突：对话框显示目标 /a.txt 与候选名。
    fireEvent.drop(screen.getByTestId('remote-list'), {
      dataTransfer: dragLocalFile('a.txt'),
    })
    await screen.findByTestId('conflict-dialog')
    expect(screen.getByTestId('conflict-target').textContent).toBe('/a.txt')
    expect(screen.getByTestId('conflict-candidate').textContent).toContain('/a (1).txt')

    // 对话框未处理时第二个冲突到达：请求入队，仍只显示第一个。
    fireEvent.drop(screen.getByTestId('remote-list'), {
      dataTransfer: dragLocalFile('b.txt'),
    })
    await waitFor(() => expect(addCalls()).toHaveLength(2))
    expect(screen.getAllByTestId('conflict-dialog')).toHaveLength(1)
    expect(screen.getByTestId('conflict-target').textContent).toBe('/a.txt')

    // 选择覆盖 → 重新入队，队首切换到第二个冲突。
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }))
    await waitFor(() => expect(screen.getByTestId('conflict-target').textContent).toBe('/b.txt'))
    expect(screen.getByTestId('conflict-candidate').textContent).toContain('/b (1).txt')
    await waitFor(() => expect(addCalls()).toHaveLength(3))
    expect(addCalls()[2].jobs[0].conflict).toBe('overwrite')
    expect(addCalls()[2].jobs[0].remote_path).toBe('/a.txt')

    // 第二个选择跳过 → 不入队、对话框关闭、无悬挂请求。
    fireEvent.click(screen.getByRole('button', { name: '跳过' }))
    await waitFor(() => expect(screen.queryByTestId('conflict-dialog')).toBeNull())
    expect(addCalls()).toHaveLength(3)
    expect(addCalls()[2].jobs[0].remote_path).toBe('/a.txt')
  })
})
