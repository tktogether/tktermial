//! 跨栏拖拽互传测试（M2a Task 9，TDD）：
//!
//! - 本地→远端 = Upload：远端侧消费 `application/x-tk-local`；目标目录
//!   取 drop 所在目录行路径，文件行/列表空白取当前远端路径；job 的
//!   `remote_path` 由目标目录 + 名称拼接；
//! - 远端→本地 = Download：本地侧消费 `application/x-tk-remote`；目标目录
//!   规则同上（本地路径形态），job 的 `local_path` 由目标目录 + 名称拼接；
//! - 目录拖拽 v1 不支持：目录行 dragstart 直接阻止并提示；drop 端收到
//!   isDir 载荷同样拒绝且不入队；
//! - 冲突流程：先 `transfer_add`；`conflict=true` 时调用 `onConflict`
//!   获取策略；skip 不入队，overwrite/rename 带 conflict 字段重入队；
//!   未注入回调或回调拒绝时显示提示且不入队；
//! - 拖拽高亮：仅对应侧的兼容 MIME 触发 `data-drag-over="1"`，enter/leave
//!   计数避免子元素抖动，drop/leave 归零；不兼容或未知 MIME 完全忽略。

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { homeDir } from '@tauri-apps/api/path'
import DualPane from '../DualPane'
import type {
  ConflictHandler,
  ConflictStrategy,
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
const LOCAL_MIME = 'application/x-tk-local'
const REMOTE_MIME = 'application/x-tk-remote'

const localEntries = [
  { name: 'inbox', path: `${HOME}/inbox`, is_dir: true, size: 0 },
  { name: 'local.txt', path: `${HOME}/local.txt`, is_dir: false, size: 12 },
]

const remoteEntries = [
  { name: 'archive', path: '/archive', is_dir: true, size: 0 },
  { name: 'remote.txt', path: '/remote.txt', is_dir: false, size: 34 },
]

/** 下一次起 `transfer_add` 依次返回的结果（队列为空时返回成功入队）。 */
let transferResults: TransferAddResult[] = []

beforeEach(() => {
  vi.clearAllMocks()
  transferResults = []
  homeMock.mockResolvedValue(HOME)
  invokeMock.mockImplementation(async (command: string) => {
    if (command === 'local_list_dir') return localEntries
    if (command === 'remote_list') return remoteEntries
    if (command === 'transfer_add') return [transferResults.shift() ?? { id: 1 }]
    throw new Error(`unexpected command: ${command}`)
  })
})

afterEach(() => {
  cleanup()
})

/** `transfer_add` 调用参数（断言 job 线格式用）。 */
type AddCallArgs = { jobs: TransferJob[] }

function addCalls(): AddCallArgs[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'transfer_add')
    .map(([, args]) => args as AddCallArgs)
}

/** 可控 DataTransfer 假件：setData 写回 store，types 同步追加。 */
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

function dataTransferWith(mime: string, payload: unknown): DataTransfer {
  const dataTransfer = makeDataTransfer([mime])
  dataTransfer.setData(mime, JSON.stringify(payload))
  return dataTransfer
}

function localRow(name: string): HTMLElement {
  return screen.getByTestId(`local-entry-${name}`)
}

function remoteRow(name: string): HTMLElement {
  return screen.getByTestId(`remote-entry-${name}`)
}

function localRowDataTransfer(name: string): DataTransfer {
  const dataTransfer = makeDataTransfer()
  fireEvent.dragStart(localRow(name), { dataTransfer })
  return dataTransfer
}

function remoteRowDataTransfer(name: string): DataTransfer {
  const dataTransfer = makeDataTransfer()
  fireEvent.dragStart(remoteRow(name), { dataTransfer })
  return dataTransfer
}

async function renderPane(onConflict?: ConflictHandler) {
  render(<DualPane hostId="bm-1" sessionId={SESSION_ID} onConflict={onConflict} />)
  await screen.findByTestId('local-entry-local.txt')
  await screen.findByTestId('remote-entry-remote.txt')
}

describe('本地→远端（Upload）', () => {
  it('拖到列表空白/文件行：目标为当前远端路径，job 字段与路径拼接正确', async () => {
    await renderPane()
    const dataTransfer = localRowDataTransfer('local.txt')

    // 列表空白（remote-list）→ 目标目录 = 当前远端路径 `/`。
    fireEvent.drop(screen.getByTestId('remote-list'), { dataTransfer })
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
    const second = localRowDataTransfer('local.txt')
    fireEvent.drop(remoteRow('remote.txt'), { dataTransfer: second })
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
    const dataTransfer = localRowDataTransfer('local.txt')
    fireEvent.drop(remoteRow('archive'), { dataTransfer })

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
    const dataTransfer = remoteRowDataTransfer('remote.txt')

    fireEvent.drop(screen.getByTestId('local-list'), { dataTransfer })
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

    const second = remoteRowDataTransfer('remote.txt')
    fireEvent.drop(localRow('inbox'), { dataTransfer: second })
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
  it('本地目录行 dragstart 被阻止且提示；不写入拖拽载荷', async () => {
    await renderPane()
    const dataTransfer = makeDataTransfer()
    const notPrevented = fireEvent.dragStart(localRow('inbox'), { dataTransfer })

    expect(notPrevented).toBe(false)
    expect(dataTransfer.setData as unknown as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
    expect(screen.getByTestId('local-drop-notice').textContent).toContain(
      '目录拖拽暂不支持，请拖拽文件',
    )
  })

  it('drop 端收到 isDir 载荷：拒绝并提示，不入队', async () => {
    await renderPane()
    const dataTransfer = dataTransferWith(LOCAL_MIME, {
      path: `${HOME}/inbox`,
      name: 'inbox',
      isDir: true,
      size: 0,
    })
    fireEvent.drop(screen.getByTestId('remote-list'), { dataTransfer })

    await screen.findByTestId('remote-drop-notice')
    expect(screen.getByTestId('remote-drop-notice').textContent).toContain(
      '目录拖拽暂不支持，请拖拽文件',
    )
    await waitFor(() => expect(addCalls()).toHaveLength(0))
  })
})

describe('拖拽高亮（data-drag-over）', () => {
  it('兼容 MIME 在对应侧置 1；enter/leave 计数不抖动；drop 与 leave 归零', async () => {
    await renderPane()
    const localSide = screen.getByTestId('dual-pane-local')
    const remoteSide = screen.getByTestId('dual-pane-remote')
    const remoteBrowser = within(remoteSide).getByTestId('remote-browser')

    const dataTransfer = makeDataTransfer([LOCAL_MIME])
    fireEvent.dragEnter(remoteBrowser, { dataTransfer })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('1')
    expect(localSide.getAttribute('data-drag-over')).toBe('0')

    // 进入子元素（列表）再离开父容器：计数仍 > 0，高亮保持。
    fireEvent.dragEnter(screen.getByTestId('remote-list'), { dataTransfer })
    fireEvent.dragLeave(remoteBrowser, { dataTransfer })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('1')

    fireEvent.dragOver(screen.getByTestId('remote-list'), { dataTransfer })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('1')

    fireEvent.dragLeave(screen.getByTestId('remote-list'), { dataTransfer })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('0')

    // drop 同样清零。
    fireEvent.dragEnter(remoteBrowser, { dataTransfer })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('1')
    fireEvent.drop(screen.getByTestId('remote-list'), { dataTransfer })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('0')

    // 不兼容 MIME：远端侧不接受远端源 MIME。
    const remoteTransfer = makeDataTransfer([REMOTE_MIME])
    fireEvent.dragEnter(remoteBrowser, { dataTransfer: remoteTransfer })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('0')
  })

  it('未知 MIME 忽略：不高亮、不入队', async () => {
    await renderPane()
    const remoteBrowser = screen.getByTestId('remote-browser')
    const dataTransfer = makeDataTransfer(['text/plain'])

    fireEvent.dragEnter(remoteBrowser, { dataTransfer })
    expect(screen.getByTestId('dual-pane-remote').getAttribute('data-drag-over')).toBe('0')
    fireEvent.drop(screen.getByTestId('remote-list'), { dataTransfer })

    await waitFor(() => expect(addCalls()).toHaveLength(0))
    expect(screen.queryByTestId('remote-drop-notice')).toBeNull()
  })
})

describe('冲突流程（onConflict 契约）', () => {
  const conflictResult: TransferAddResult = {
    conflict: true,
    rename_candidate: '/local (1).txt',
  }

  it('skip：回调收到 job 与候选名，仅一次入队请求', async () => {
    transferResults = [conflictResult]
    const onConflict = vi.fn<ConflictHandler>(async () => 'skip' as ConflictStrategy)
    await renderPane(onConflict)
    const dataTransfer = localRowDataTransfer('local.txt')
    fireEvent.drop(screen.getByTestId('remote-list'), { dataTransfer })

    await waitFor(() => expect(onConflict).toHaveBeenCalledTimes(1))
    expect(onConflict).toHaveBeenCalledWith(
      {
        session_id: SESSION_ID,
        direction: 'upload',
        local_path: `${HOME}/local.txt`,
        remote_path: '/local.txt',
      },
      '/local (1).txt',
    )
    expect(addCalls()).toHaveLength(1)
  })

  it.each<[ConflictStrategy]>([['overwrite'], ['rename']])(
    '%s：以 conflict 字段重新入队，参数完整',
    async (strategy) => {
      transferResults = [conflictResult, { id: 9 }]
      const onConflict = vi.fn<ConflictHandler>(async () => strategy)
      await renderPane(onConflict)
      const dataTransfer = localRowDataTransfer('local.txt')
      fireEvent.drop(screen.getByTestId('remote-list'), { dataTransfer })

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
      expect(onConflict).toHaveBeenCalledWith(addCalls()[0].jobs[0], '/local (1).txt')
    },
  )

  it('未注入回调：显示提示且仅一次入队请求（不静默覆盖/跳过）', async () => {
    transferResults = [conflictResult]
    await renderPane()

    const dataTransfer = localRowDataTransfer('local.txt')
    fireEvent.drop(screen.getByTestId('remote-list'), { dataTransfer })

    const notice = await screen.findByTestId('remote-drop-notice')
    expect(notice.textContent).toContain('目标已存在，未提供冲突处理入口，本次拖拽未加入传输队列')
    expect(addCalls()).toHaveLength(1)
  })

  it('回调拒绝：显示可恢复错误提示且不入队', async () => {
    transferResults = [conflictResult]
    const onConflict = vi.fn<ConflictHandler>(async () => {
      throw new Error('conflict dialog cancelled')
    })
    await renderPane(onConflict)

    const dataTransfer = localRowDataTransfer('local.txt')
    fireEvent.drop(screen.getByTestId('remote-list'), { dataTransfer })

    const notice = await screen.findByTestId('remote-drop-notice')
    expect(notice.textContent).toContain('加入传输队列失败：conflict dialog cancelled')
    expect(notice.getAttribute('title')).toBe('conflict dialog cancelled')
    expect(addCalls()).toHaveLength(1)

    // 下一次拖拽可继续（错误条在动作起点清空，不阻塞后续操作）。
    fireEvent.drop(screen.getByTestId('remote-list'), {
      dataTransfer: localRowDataTransfer('local.txt'),
    })
    await waitFor(() => expect(addCalls()).toHaveLength(2))
    await waitFor(() => expect(screen.queryByTestId('remote-drop-notice')).toBeNull())
  })
})
