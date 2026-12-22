//! 跨栏拖拽互传测试（M2a Task 9；F5 Task 3 改为 Pointer Events，TDD）：
//!
//! - 本地→远端 = Upload：远端栏接收本地文件载荷；目标目录取落点目录行
//!   路径，文件行/列表空白取当前远端路径；job 的 `remote_path` 由目标目录 +
//!   名称拼接；
//! - 远端→本地 = Download：本地栏接收远端文件载荷；目标规则同上（本地路径
//!   形态），job 的 `local_path` 由目标目录 + 名称拼接；
//! - 目录拖拽 v1 不支持：本地目录行越过阈值即提示并取消，不入队；远端目录
//!   行不可拖拽；
//! - 冲突流程：先 `transfer_add`；`conflict=true` 时调用 `onConflict`
//!   获取策略；skip 不入队，overwrite/rename 带 conflict 字段重入队；
//!   未注入回调或回调拒绝时显示提示且不入队；
//! - 高亮：仅悬停对侧栏触发 `data-drag-over="1"`；同侧悬停、Escape/stdout
//!   取消归零；拖拽结束的一次 click 被吞掉（不触发源行导航）；
//! - 落点未就绪（homeDir 未返回）提示且不入队；
//! - 评审 I1：窗口 `dragDropEnabled=true`（系统拖入需要真实路径；Windows 上
//!   HTML5 DnD 因此不可用，内部拖拽已改为 Pointer Events）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { homeDir } from '@tauri-apps/api/path'
import DualPane from '../DualPane'
import { joinLocalPath, isLocalDragPayload, isRemoteDragPayload } from '../dragDrop'
import { cancelInternalDrag } from '../pointerDrag'
import { useSftpViewContextStore } from '../sftpViewContext'
import type {
  ConflictHandler,
  ConflictStrategy,
  LocalEntry,
  RemoteEntry,
  TransferAddResult,
  TransferJob,
} from '../transferApi'
import '../../../i18n'

vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const homeMock = vi.mocked(homeDir)
const invokeMock = vi.mocked(invoke)

const HOME = '/home/user'
const SESSION_ID = 7

let localEntries: LocalEntry[] = [
  { name: 'inbox', path: `${HOME}/inbox`, is_dir: true, is_file: false, size: 0 },
  { name: 'local.txt', path: `${HOME}/local.txt`, is_dir: false, is_file: true, size: 12 },
]

let remoteEntries: RemoteEntry[] = [
  { name: 'archive', path: '/archive', is_dir: true, size: 0 },
  { name: 'remote.txt', path: '/remote.txt', is_dir: false, size: 34 },
]

/** `transfer_add` 批次响应：数组为逐项结果，Error 表示该次调用拒绝。 */
type TransferResponse = TransferAddResult[] | Error

/** 下一次起 `transfer_add` 依次返回的响应（队列为空时返回成功入队）。 */
let transferResponses: TransferResponse[] = []

/** 当前 `elementFromPoint` 返回值（jsdom 无布局：由用例显式指定落点）。 */
let dropTarget: Element | null = null
const elementFromPoint = vi.fn((_x: number, _y: number): Element | null => dropTarget)

beforeEach(() => {
  vi.clearAllMocks()
  useSftpViewContextStore.getState().reset()
  localEntries = [
    { name: 'inbox', path: `${HOME}/inbox`, is_dir: true, is_file: false, size: 0 },
    { name: 'local.txt', path: `${HOME}/local.txt`, is_dir: false, is_file: true, size: 12 },
  ]
  remoteEntries = [
    { name: 'archive', path: '/archive', is_dir: true, size: 0 },
    { name: 'remote.txt', path: '/remote.txt', is_dir: false, size: 34 },
  ]
  transferResponses = []
  dropTarget = null
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: elementFromPoint,
  })
  homeMock.mockResolvedValue(HOME)
  invokeMock.mockImplementation(async (command: string) => {
    if (command === 'local_list_dir') return { entries: localEntries, partial: false, skippedCount: 0 }
    if (command === 'remote_list') return remoteEntries
    if (command === 'transfer_add') {
      const next = transferResponses.shift()
      if (next instanceof Error) throw next
      return next ?? [{ id: 1 }]
    }
    throw new Error(`unexpected command: ${command}`)
  })
})

afterEach(() => {
  cancelInternalDrag()
  cleanup()
  delete (document as { elementFromPoint?: unknown }).elementFromPoint
})

/** `transfer_add` 调用参数（断言 job 线格式用）。 */
type AddCallArgs = { jobs: TransferJob[] }

function addCalls(): AddCallArgs[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'transfer_add')
    .map(([, args]) => args as AddCallArgs)
}

function localRow(name: string): HTMLElement {
  return screen.getByTestId(`local-entry-${name}`)
}

function remoteRow(name: string): HTMLElement {
  return screen.getByTestId(`remote-entry-${name}`)
}

/** 在源行按下并拖到指定落点（默认越过 4px 阈值后释放）。 */
function dragRow(
  row: HTMLElement,
  target: Element | null,
  options: { release?: boolean } = {},
): void {
  dropTarget = target
  fireEvent.pointerDown(row, {
    button: 0,
    pointerId: 1,
    clientX: 10,
    clientY: 10,
  })
  fireEvent.pointerMove(window, { buttons: 1, pointerId: 1,
    clientX: 40,
    clientY: 40,
  })
  if (options.release !== false) {
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 40, clientY: 40 })
  }
}

async function renderPane(onConflict?: ConflictHandler) {
  render(<DualPane hostId="bm-1" sessionId={SESSION_ID} onConflict={onConflict} />)
  await screen.findByTestId('local-entry-local.txt')
  await screen.findByTestId('remote-entry-remote.txt')
}

describe('本地→远端（Upload）', () => {
  it('拖到列表空白/文件行：目标为当前远端路径，job 字段与路径拼接正确', async () => {
    await renderPane()

    // 列表空白（remote-list）→ 目标目录 = 当前远端路径 `/`。
    dragRow(localRow('local.txt'), screen.getByTestId('remote-list'))
    await waitFor(() => expect(addCalls()).toHaveLength(1))
    expect(addCalls()[0]).toEqual({
      jobs: [
        {
          session_id: SESSION_ID,
          direction: 'upload',
          local_path: `${HOME}/local.txt`,
          remote_path: '/local.txt',
        },
      ],
    })

    // 文件行（remote.txt）→ 同样落在当前远端路径。
    dragRow(localRow('local.txt'), remoteRow('remote.txt'))
    await waitFor(() => expect(addCalls()).toHaveLength(2))
    expect(addCalls()[1]).toEqual({
      jobs: [
        {
          session_id: SESSION_ID,
          direction: 'upload',
          local_path: `${HOME}/local.txt`,
          remote_path: '/local.txt',
        },
      ],
    })
  })

  it('拖到目录行：目标目录为该行路径，remote_path = 目录 + 名称', async () => {
    await renderPane()
    dragRow(localRow('local.txt'), remoteRow('archive'))

    await waitFor(() => expect(addCalls()).toHaveLength(1))
    expect(addCalls()[0]).toEqual({
      jobs: [
        {
          session_id: SESSION_ID,
          direction: 'upload',
          local_path: `${HOME}/local.txt`,
          remote_path: '/archive/local.txt',
        },
      ],
    })
  })
})

describe('远端→本地（Download）', () => {
  it('拖到列表空白/文件行：目标为当前本地路径；拖到目录行为该目录', async () => {
    await renderPane()

    dragRow(remoteRow('remote.txt'), screen.getByTestId('local-list'))
    await waitFor(() => expect(addCalls()).toHaveLength(1))
    expect(addCalls()[0]).toEqual({
      jobs: [
        {
          session_id: SESSION_ID,
          direction: 'download',
          local_path: `${HOME}/remote.txt`,
          remote_path: '/remote.txt',
        },
      ],
    })

    dragRow(remoteRow('remote.txt'), localRow('inbox'))
    await waitFor(() => expect(addCalls()).toHaveLength(2))
    expect(addCalls()[1]).toEqual({
      jobs: [
        {
          session_id: SESSION_ID,
          direction: 'download',
          local_path: `${HOME}/inbox/remote.txt`,
          remote_path: '/remote.txt',
        },
      ],
    })
  })
})

describe('目录拖拽 v1 不支持', () => {
  it('本地目录行越过阈值：提示且不入队', async () => {
    await renderPane()
    dragRow(localRow('inbox'), screen.getByTestId('remote-list'))

    expect(screen.getByTestId('local-drop-notice').textContent).toContain(
      '目录拖拽暂不支持，请勾选目录后使用批量上传/下载',
    )
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('远端目录行不登记拖拽源：拖到本地栏不入队', async () => {
    await renderPane()
    dragRow(remoteRow('archive'), screen.getByTestId('local-list'))
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })
})

describe('拖拽高亮（data-drag-over）', () => {
  it('悬停对侧栏置 1；同侧悬停不亮；释放归零', async () => {
    await renderPane()
    const localSide = screen.getByTestId('dual-pane-local')
    const remoteSide = screen.getByTestId('dual-pane-remote')

    dragRow(localRow('local.txt'), screen.getByTestId('remote-list'), {
      release: false,
    })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('1')
    expect(localSide.getAttribute('data-drag-over')).toBe('0')

    // 同侧悬停：高亮归零（不能落到源栏）。
    dragRow(localRow('local.txt'), screen.getByTestId('local-list'), {
      release: false,
    })
    expect(localSide.getAttribute('data-drag-over')).toBe('0')
    expect(remoteSide.getAttribute('data-drag-over')).toBe('0')

    // 释放后归零。
    dropTarget = screen.getByTestId('remote-list')
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 40, clientY: 40 })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('1')
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 40, clientY: 40 })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('0')
  })

  it('Escape 取消：高亮归零且不落点入队', async () => {
    await renderPane()
    const remoteSide = screen.getByTestId('dual-pane-remote')
    dragRow(localRow('local.txt'), screen.getByTestId('remote-list'), {
      release: false,
    })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('1')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('0')
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('拖拽结束吞掉同一任务内紧随的 click（源行不响应点击）', async () => {
    await renderPane()
    dropTarget = screen.getByTestId('remote-list')
    fireEvent.pointerDown(localRow('local.txt'), {
      button: 0,
      pointerId: 3,
      clientX: 10,
      clientY: 10,
    })
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 3, clientX: 40, clientY: 40 })
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 40, clientY: 40 })

    // pointerup 后同一任务内紧随的 click 被捕获阶段 preventDefault。
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    expect(window.dispatchEvent(click)).toBe(false)
    expect(click.defaultPrevented).toBe(true)

    // 下一次 pointerdown 立即兜底移除捕获器；后续 click 恢复正常。
    fireEvent.pointerDown(document.body, {
      button: 0,
      pointerId: 4,
      clientX: 0,
      clientY: 0,
    })
    const next = new MouseEvent('click', { bubbles: true, cancelable: true })
    expect(window.dispatchEvent(next)).toBe(true)
    await waitFor(() => expect(addCalls()).toHaveLength(1))
  })

  it('复选框上的按下不启动拖拽（选择模式勾选可用）', async () => {
    await renderPane()
    fireEvent.click(
      within(screen.getByTestId('local-browser')).getByText('选择'),
    )
    const checkbox = screen.getAllByRole('checkbox')[0]
    dragRow(checkbox, screen.getByTestId('remote-list'))
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })
})

describe('冲突流程（onConflict 契约）', () => {
  const conflictResult: TransferAddResult = {
    conflict: true,
    rename_candidate: 'local (1).txt',
  }

  it('skip：回调收到 job 与候选名，仅一次入队请求', async () => {
    transferResponses = [[conflictResult]]
    const onConflict = vi.fn<ConflictHandler>(async () => 'skip' as ConflictStrategy)
    await renderPane(onConflict)
    dragRow(localRow('local.txt'), screen.getByTestId('remote-list'))

    await waitFor(() => expect(onConflict).toHaveBeenCalledTimes(1))
    expect(onConflict).toHaveBeenCalledWith(
      {
        session_id: SESSION_ID,
        direction: 'upload',
        local_path: `${HOME}/local.txt`,
        remote_path: '/local.txt',
      },
      'local (1).txt',
    )
    expect(addCalls()).toHaveLength(1)
  })

  it.each<[ConflictStrategy]>([['overwrite'], ['rename']])(
    '%s：以 conflict 字段重新入队，参数完整',
    async (strategy) => {
      transferResponses = [[conflictResult], [{ id: 9 }]]
      const onConflict = vi.fn<ConflictHandler>(async () => strategy)
      await renderPane(onConflict)
      dragRow(localRow('local.txt'), screen.getByTestId('remote-list'))

      await waitFor(() => expect(addCalls()).toHaveLength(2))
      expect(addCalls()[0].jobs[0].conflict).toBeUndefined()
      expect(addCalls()[1]).toEqual({
        jobs: [
          {
            session_id: SESSION_ID,
            direction: 'upload',
            local_path: `${HOME}/local.txt`,
            remote_path: '/local.txt',
            conflict: strategy,
          },
        ],
      })
      expect(onConflict).toHaveBeenCalledWith(addCalls()[0].jobs[0], 'local (1).txt')
    },
  )

  it('未注入回调：显示提示且仅一次入队请求（不静默覆盖/跳过）', async () => {
    transferResponses = [[conflictResult]]
    await renderPane()
    dragRow(localRow('local.txt'), screen.getByTestId('remote-list'))

    const notice = await screen.findByTestId('remote-drop-notice')
    expect(notice.textContent).toContain(
      '目标已存在，未提供冲突处理入口，本次拖拽未加入传输队列',
    )
    expect(addCalls()).toHaveLength(1)
  })

  it('回调拒绝：显示可恢复错误提示且不入队', async () => {
    transferResponses = [[conflictResult]]
    const onConflict = vi.fn<ConflictHandler>(async () => {
      throw new Error('conflict dialog cancelled')
    })
    await renderPane(onConflict)
    dragRow(localRow('local.txt'), screen.getByTestId('remote-list'))

    const notice = await screen.findByTestId('remote-drop-notice')
    expect(notice.textContent).toContain('加入传输队列失败：conflict dialog cancelled')
    expect(notice.getAttribute('title')).toBe('conflict dialog cancelled')
    expect(addCalls()).toHaveLength(1)

    // 下一次拖拽可继续（错误条在动作起点清空，不阻塞后续操作）。
    dropTarget = screen.getByTestId('remote-list')
    fireEvent.pointerDown(localRow('local.txt'), {
      button: 0,
      pointerId: 2,
      clientX: 10,
      clientY: 10,
    })
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 2, clientX: 40, clientY: 40 })
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(2))
    await waitFor(() => expect(screen.queryByTestId('remote-drop-notice')).toBeNull())
  })
})

describe('评审 I1：窗口原生拖放配置', () => {
  it('dragDropEnabled=true（系统拖入需要真实路径）；内部拖拽走 Pointer Events', () => {
    interface TauriConfig {
      app?: { windows?: Array<Record<string, unknown>> }
    }
    const raw = readFileSync(
      join(import.meta.dirname, '..', '..', '..', '..', '..', 'src-tauri', 'tauri.conf.json'),
      'utf-8',
    )
    const config = JSON.parse(raw) as TauriConfig
    const windows = config.app?.windows ?? []
    expect(windows.length).toBeGreaterThan(0)
    for (const window of windows) {
      expect(window.dragDropEnabled).toBe(true)
    }
  })
})

describe('评审 M1：目标未就绪与落点恢复', () => {
  it('本地路径未就绪：提示目标不可用，就绪后下一次拖拽成功', async () => {
    let resolveHome!: (value: string) => void
    homeMock.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveHome = resolve
      }),
    )
    render(<DualPane hostId="bm-1" sessionId={SESSION_ID} />)
    await screen.findByTestId('remote-entry-remote.txt')

    // homeDir 未返回：本地当前路径为 null，drop 必须提示而非静默丢弃。
    dragRow(remoteRow('remote.txt'), screen.getByTestId('local-browser'))

    const notice = await screen.findByTestId('local-drop-notice')
    expect(notice.textContent).toContain('目标路径尚未就绪，未加入传输队列')
    expect(addCalls()).toHaveLength(0)

    await act(async () => {
      resolveHome(HOME)
      await Promise.resolve()
    })
    await screen.findByTestId('local-entry-local.txt')

    dragRow(remoteRow('remote.txt'), screen.getByTestId('local-list'))
    await waitFor(() => expect(addCalls()).toHaveLength(1))
    await waitFor(() => expect(screen.queryByTestId('local-drop-notice')).toBeNull())
  })
})

describe('评审 M4：补充覆盖', () => {
  it('下载方向冲突：回调收到 download job，skip 仅一次入队请求', async () => {
    transferResponses = [[{ conflict: true, rename_candidate: 'remote (1).txt' }]]
    const onConflict = vi.fn<ConflictHandler>(async () => 'skip' as ConflictStrategy)
    await renderPane(onConflict)

    dragRow(remoteRow('remote.txt'), screen.getByTestId('local-list'))

    await waitFor(() => expect(onConflict).toHaveBeenCalledTimes(1))
    expect(onConflict).toHaveBeenCalledWith(
      {
        session_id: SESSION_ID,
        direction: 'download',
        local_path: `${HOME}/remote.txt`,
        remote_path: '/remote.txt',
      },
      'remote (1).txt',
    )
    expect(addCalls()).toHaveLength(1)
  })

  it('Windows 反斜杠与 POSIX 路径拼接', () => {
    expect(joinLocalPath('C:\\Users', 'a.txt')).toBe('C:\\Users\\a.txt')
    expect(joinLocalPath('C:\\', 'a.txt')).toBe('C:\\a.txt')
    expect(joinLocalPath('/home/user', 'a.txt')).toBe('/home/user/a.txt')
    expect(joinLocalPath('/', 'a.txt')).toBe('/a.txt')
  })

  it('重入队失败：提示原始错误，下一次拖拽可恢复', async () => {
    transferResponses = [
      [{ conflict: true, rename_candidate: 'local (1).txt' }],
      new Error('requeue failed'),
    ]
    const onConflict = vi.fn<ConflictHandler>(async () => 'overwrite' as ConflictStrategy)
    await renderPane(onConflict)
    dragRow(localRow('local.txt'), screen.getByTestId('remote-list'))

    const notice = await screen.findByTestId('remote-drop-notice')
    expect(notice.textContent).toContain('加入传输队列失败：requeue failed')
    expect(notice.getAttribute('title')).toBe('requeue failed')
    expect(addCalls()).toHaveLength(2)

    dropTarget = screen.getByTestId('remote-list')
    fireEvent.pointerDown(localRow('local.txt'), {
      button: 0,
      pointerId: 2,
      clientX: 10,
      clientY: 10,
    })
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 2, clientX: 40, clientY: 40 })
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(3))
    await waitFor(() => expect(screen.queryByTestId('remote-drop-notice')).toBeNull())
  })
})

describe('评审 M5：空/缺 id 入队结果按失败处理', () => {
  it.each<[string, TransferAddResult[]]>([
    ['空数组', []],
    ['缺 id 项', [{}]],
  ])('%s：提示入队结果异常且不入队', async (_label, response) => {
    transferResponses = [response]
    await renderPane()
    dragRow(localRow('local.txt'), screen.getByTestId('remote-list'))

    const notice = await screen.findByTestId('remote-drop-notice')
    expect(notice.textContent).toContain('入队结果异常，未加入传输队列')
    expect(addCalls()).toHaveLength(1)
  })
})
describe('内部 Pointer 指针安全（R1 C1）', () => {
  /** 从源行按下并越过阈值；默认保持按住（由用例决定释放/取消）。 */
  function startDrag(
    row: HTMLElement,
    target: Element | null,
    pointerId = 1,
  ): void {
    dropTarget = target
    fireEvent.pointerDown(row, {
      button: 0,
      pointerId,
      clientX: 10,
      clientY: 10,
    })
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId,
      clientX: 40,
      clientY: 40,
    })
  }

  function remoteSide(): HTMLElement {
    return screen.getByTestId('dual-pane-remote')
  }

  it('对拖拽源 setPointerCapture，结束时 releasePointerCapture', async () => {
    await renderPane()
    const row = localRow('local.txt')
    const setCapture = vi.fn()
    const releaseCapture = vi.fn()
    const hasCapture = vi.fn(() => true)
    Object.defineProperties(row, {
      setPointerCapture: { configurable: true, value: setCapture },
      releasePointerCapture: { configurable: true, value: releaseCapture },
      hasPointerCapture: { configurable: true, value: hasCapture },
    })

    startDrag(row, screen.getByTestId('remote-list'))
    expect(setCapture).toHaveBeenCalledWith(1)
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    expect(releaseCapture).toHaveBeenCalledWith(1)
    await waitFor(() => expect(addCalls()).toHaveLength(1))
  })

  it('pointercancel：高亮归零且释放后不落点', async () => {
    await renderPane()
    startDrag(localRow('local.txt'), screen.getByTestId('remote-list'))
    expect(remoteSide().getAttribute('data-drag-over')).toBe('1')

    fireEvent.pointerCancel(window, { pointerId: 1 })
    expect(remoteSide().getAttribute('data-drag-over')).toBe('0')
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('lostpointercapture：取消并清理，不保留陈旧载荷', async () => {
    await renderPane()
    const row = localRow('local.txt')
    const releaseCapture = vi.fn()
    Object.defineProperties(row, {
      setPointerCapture: { configurable: true, value: vi.fn() },
      releasePointerCapture: { configurable: true, value: releaseCapture },
      hasPointerCapture: { configurable: true, value: vi.fn(() => true) },
    })
    startDrag(row, screen.getByTestId('remote-list'))
    expect(remoteSide().getAttribute('data-drag-over')).toBe('1')

    fireEvent.lostPointerCapture(row, { pointerId: 1 })
    expect(remoteSide().getAttribute('data-drag-over')).toBe('0')
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('窗口失焦（blur）：取消且不落点', async () => {
    await renderPane()
    startDrag(localRow('local.txt'), screen.getByTestId('remote-list'))
    fireEvent.blur(window)
    expect(remoteSide().getAttribute('data-drag-over')).toBe('0')
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('指针离开窗口（pointerout relatedTarget=null / documentElement pointerleave）：取消', async () => {
    await renderPane()
    startDrag(localRow('local.txt'), screen.getByTestId('remote-list'))
    fireEvent.pointerOut(document.body, { pointerId: 1, relatedTarget: null })
    expect(remoteSide().getAttribute('data-drag-over')).toBe('0')
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))

    startDrag(localRow('local.txt'), screen.getByTestId('remote-list'))
    expect(remoteSide().getAttribute('data-drag-over')).toBe('1')
    fireEvent.pointerLeave(document.documentElement, { pointerId: 1 })
    expect(remoteSide().getAttribute('data-drag-over')).toBe('0')
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('移动超出窗口边界：取消且不落点', async () => {
    await renderPane()
    startDrag(localRow('local.txt'), screen.getByTestId('remote-list'))
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 1,
      clientX: window.innerWidth + 50,
      clientY: 40,
    })
    expect(remoteSide().getAttribute('data-drag-over')).toBe('0')
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('buttons===0 的移动：取消，后续释放不得落点', async () => {
    await renderPane()
    startDrag(localRow('local.txt'), screen.getByTestId('remote-list'))
    fireEvent.pointerMove(window, {
      buttons: 0,
      pointerId: 1,
      clientX: 40,
      clientY: 40,
    })
    expect(remoteSide().getAttribute('data-drag-over')).toBe('0')
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('右键释放不得触发 drop；同一 pointerId 也只认主键', async () => {
    await renderPane()
    startDrag(localRow('local.txt'), screen.getByTestId('remote-list'))
    fireEvent.pointerUp(window, { button: 2, pointerId: 1, clientX: 40, clientY: 40 })
    expect(remoteSide().getAttribute('data-drag-over')).toBe('0')
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('pointerId 不匹配的 pointerup 忽略；第二指针按下取消旧拖拽', async () => {
    await renderPane()
    startDrag(localRow('local.txt'), screen.getByTestId('remote-list'))

    // 第二指针按下：旧拖拽取消，旧 pointerId 的释放不得落点。
    fireEvent.pointerDown(document.body, {
      button: 0,
      pointerId: 2,
      clientX: 20,
      clientY: 20,
    })
    expect(remoteSide().getAttribute('data-drag-over')).toBe('0')
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))

    // 新拖拽使用指针 2；指针 1 的释放同样不得落点。
    startDrag(localRow('local.txt'), screen.getByTestId('remote-list'), 2)
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))
    fireEvent.pointerUp(window, { button: 0, pointerId: 2, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(1))
  })

  it('拖拽期间同一 pointerId 的新按下也取消（R2 Minor 2）', async () => {
    await renderPane()
    startDrag(localRow('local.txt'), screen.getByTestId('remote-list'))
    expect(remoteSide().getAttribute('data-drag-over')).toBe('1')

    // 同一指针再次按下（右键/系统重复按下）：旧拖拽立即取消。
    fireEvent.pointerDown(document.body, {
      button: 2,
      pointerId: 1,
      clientX: 20,
      clientY: 20,
    })
    expect(remoteSide().getAttribute('data-drag-over')).toBe('0')
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 40, clientY: 40 })
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('阈值 <4px：不进入拖拽、不落点、不吞 click', async () => {
    await renderPane()
    dropTarget = screen.getByTestId('remote-list')
    fireEvent.pointerDown(localRow('local.txt'), {
      button: 0,
      pointerId: 1,
      clientX: 10,
      clientY: 10,
    })
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 1,
      clientX: 12,
      clientY: 12,
    })
    fireEvent.pointerUp(window, { button: 0, pointerId: 1, clientX: 12, clientY: 12 })

    await waitFor(() => expect(addCalls()).toHaveLength(0))
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    expect(window.dispatchEvent(click)).toBe(true)
  })

  it('取消后释放在空白/工具栏/目录行：均不落点（陈旧载荷不生效）', async () => {
    await renderPane()
    const targets = [
      screen.getByTestId('remote-list'),
      screen.getByTestId('remote-browser'),
      screen.getByTestId('remote-entry-archive'),
    ]
    for (const target of targets) {
      startDrag(localRow('local.txt'), target)
      fireEvent.pointerCancel(window, { pointerId: 1 })
      fireEvent.pointerUp(window, {
        button: 0,
        pointerId: 1,
        clientX: 40,
        clientY: 40,
      })
    }
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('同侧释放：不落点、不传输', async () => {
    await renderPane()
    dragRow(localRow('local.txt'), screen.getByTestId('local-list'))
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('目录 rejected 拖拽同样吞掉同一任务内的 click（Minor 11）', async () => {
    await renderPane()
    dragRow(localRow('inbox'), screen.getByTestId('remote-list'))
    expect(screen.getByTestId('local-drop-notice').textContent).toContain(
      '目录拖拽暂不支持',
    )
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    expect(window.dispatchEvent(click)).toBe(false)
  })
})

describe('恶意/非法名称（R1 I5 恢复）', () => {
  it('本地源名称含分隔符：远端拒绝且不入队', async () => {
    localEntries = [
      ...localEntries,
      {
        name: 'evil\\name.txt',
        path: `${HOME}/evil\\name.txt`,
        is_dir: false,
        size: 1,
      },
    ]
    await renderPane()
    dragRow(
      screen.getByTestId('local-entry-evil\\name.txt'),
      screen.getByTestId('remote-list'),
    )

    const notice = await screen.findByTestId('remote-drop-notice')
    expect(notice.textContent).toContain('拖拽内容无效')
    expect(addCalls()).toHaveLength(0)
  })

  it('远端源名称含分隔符/..：本地拒绝且不入队', async () => {
    remoteEntries = [
      ...remoteEntries,
      {
        name: '..\\evil.txt',
        path: '/..\\evil.txt',
        is_dir: false,
        size: 1,
      },
    ]
    await renderPane()
    dragRow(
      screen.getByTestId('remote-entry-..\\evil.txt'),
      screen.getByTestId('local-list'),
    )

    const notice = await screen.findByTestId('local-drop-notice')
    expect(notice.textContent).toContain('拖拽内容无效')
    expect(addCalls()).toHaveLength(0)
  })
})

describe('特殊文件/链接拖拽拒绝（R2 I4）', () => {
  it('本地特殊文件（is_file=false）：源侧提示且不入队', async () => {
    localEntries = [
      ...localEntries,
      {
        name: 'fifo',
        path: `${HOME}/fifo`,
        is_dir: false,
        is_file: false,
        size: 0,
      },
    ]
    await renderPane()
    dragRow(screen.getByTestId('local-entry-fifo'), screen.getByTestId('remote-list'))

    expect(screen.getByTestId('local-drop-notice').textContent).toContain(
      '特殊文件或链接不支持拖拽',
    )
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('本地链接文件（is_symlink=true）：源侧提示且不入队', async () => {
    localEntries = [
      ...localEntries,
      {
        name: 'link.txt',
        path: `${HOME}/link.txt`,
        is_dir: false,
        is_file: true,
        is_symlink: true,
        size: 1,
      },
    ]
    await renderPane()
    dragRow(
      screen.getByTestId('local-entry-link.txt'),
      screen.getByTestId('remote-list'),
    )

    expect(screen.getByTestId('local-drop-notice').textContent).toContain(
      '特殊文件或链接不支持拖拽',
    )
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('远端链接文件：源侧提示且不入队', async () => {
    remoteEntries = [
      ...remoteEntries,
      {
        name: 'rlink.txt',
        path: '/rlink.txt',
        is_dir: false,
        size: 1,
        is_symlink: true,
      },
    ]
    await renderPane()
    dragRow(
      screen.getByTestId('remote-entry-rlink.txt'),
      screen.getByTestId('local-list'),
    )

    expect(screen.getByTestId('remote-drop-notice').textContent).toContain(
      '特殊文件或链接不支持拖拽',
    )
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })

  it('载荷守卫：特殊/链接拒绝，旧载荷 undefined 兼容', () => {
    expect(
      isLocalDragPayload({ path: '/a', name: 'a.txt', isDir: false }),
    ).toBe(true)
    expect(
      isLocalDragPayload({
        path: '/a',
        name: 'a.txt',
        isDir: false,
        isFile: false,
      }),
    ).toBe(false)
    expect(
      isLocalDragPayload({
        path: '/a',
        name: 'a.txt',
        isDir: false,
        isSymlink: true,
      }),
    ).toBe(false)
    expect(
      isLocalDragPayload({
        path: '/a',
        name: 'a.txt',
        isDir: false,
        isFile: 'yes',
      }),
    ).toBe(false)

    expect(
      isRemoteDragPayload({ path: '/a', name: 'a.txt', is_dir: false }),
    ).toBe(true)
    expect(
      isRemoteDragPayload({
        path: '/a',
        name: 'a.txt',
        is_dir: false,
        is_file: false,
      }),
    ).toBe(false)
    expect(
      isRemoteDragPayload({
        path: '/a',
        name: 'a.txt',
        is_dir: false,
        is_symlink: true,
      }),
    ).toBe(false)
  })
})
