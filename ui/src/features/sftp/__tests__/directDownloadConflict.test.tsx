//! F5 Task 5b R3：单栏浏览态直接下载的冲突闭环（真实 enqueueTransferWithConflict）。
//!
//! 覆盖评审 I3：
//! - 首次 transfer_add 返回 conflict 时，直接下载分支必须调用注入的
//!   onConflict，并原样传入 job 与后端 rename_candidate；
//! - skip 不入队（仅一次 transfer_add）；
//! - overwrite / rename 后带 conflict 字段重入队；
//! - 目录递归下载中的子文件冲突同样逐项询问（不做静默覆盖/跳过）。
//!
//! 测试不 mock enqueueTransferWithConflict：只桩 invoke 的 transfer_add 响应，
//! 保证断言落在真实冲突判定与重入队路径上。

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { downloadDir, homeDir } from '@tauri-apps/api/path'
import RemoteBrowser from '../RemoteBrowser'
import RemoteOnlyPane from '../RemoteOnlyPane'
import { useTransferStore } from '../transferStore'
import { useSftpViewContextStore } from '../sftpViewContext'
import { useDownloadSettingsStore } from '../../settings/downloadSettings'
import type {
  ConflictHandler,
  ConflictStrategy,
  RemoteEntry,
  TransferAddResult,
  TransferJob,
} from '../transferApi'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  homeDir: vi.fn(),
  downloadDir: vi.fn(),
}))
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async () => () => {},
  }),
}))

const homeMock = vi.mocked(homeDir)
const downloadDirMock = vi.mocked(downloadDir)
const invokeMock = vi.mocked(invoke)

const HOME = '/home/user'
const SESSION_ID = 7
/** 后端对冲突给出的空闲候选名（随首次 transfer_add 返回）。 */
const RENAME_CANDIDATE = `${HOME}/a (1).txt`

function remoteFile(name: string): RemoteEntry {
  return { name, path: `/${name}`, is_dir: false, size: 10 }
}

function remoteDir(name: string): RemoteEntry {
  return { name, path: `/${name}`, is_dir: true, size: 0 }
}

/** 每次 transfer_add 依次消费的响应；队列空时返回成功入队。 */
let addResponses: TransferAddResult[][] = []

type AddCallArgs = { jobs: TransferJob[] }

function addCalls(): AddCallArgs[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'transfer_add')
    .map(([, args]) => args as AddCallArgs)
}

function renderDirect(onConflict?: ConflictHandler): ReturnType<typeof render> {
  return render(
    <RemoteBrowser
      hostId="bm-1"
      sessionId={SESSION_ID}
      peerPath={HOME}
      directDownloadEnabled
      onConflict={onConflict}
    />,
  )
}

beforeEach(() => {
  window.localStorage.clear()
  useSftpViewContextStore.getState().reset()
  useDownloadSettingsStore.setState({ settings: { downloadDir: null } })
  useTransferStore.setState({
    items: [],
    activeHostSessions: {},
    retiredIds: [],
    busyIds: [],
    pendingProgress: {},
    pendingDone: {},
  })
  addResponses = []
  homeMock.mockReset()
  homeMock.mockResolvedValue(HOME)
  downloadDirMock.mockReset()
  downloadDirMock.mockResolvedValue(`${HOME}/Downloads`)
  invokeMock.mockReset()
  invokeMock.mockImplementation(async (command: string, args?: unknown) => {
    if (command === 'remote_list') {
      const path = (args as { path?: string } | undefined)?.path
      return path === '/' ? [remoteFile('a.txt')] : []
    }
    if (command === 'transfer_add') {
      return addResponses.shift() ?? [{ id: 1 }]
    }
    return undefined
  })
})

afterEach(() => {
  cleanup()
})

describe('单栏直接下载冲突闭环', () => {
  it('首次返回 conflict：onConflict 收到 job/renameCandidate；overwrite 后再次入队', async () => {
    addResponses = [[{ conflict: true, rename_candidate: RENAME_CANDIDATE }], [{ id: 11 }]]
    const onConflict = vi.fn<ConflictHandler>(async () => 'overwrite' as ConflictStrategy)
    renderDirect(onConflict)

    const row = await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(
      within(row).getByRole('button', { name: '下载 a.txt' }),
    )

    await waitFor(() => expect(addCalls()).toHaveLength(2))
    const job: TransferJob = {
      session_id: SESSION_ID,
      direction: 'download',
      local_path: `${HOME}/a.txt`,
      remote_path: '/a.txt',
    }
    expect(onConflict).toHaveBeenCalledTimes(1)
    expect(onConflict.mock.calls[0]?.[0]).toEqual(job)
    expect(onConflict.mock.calls[0]?.[1]).toBe(RENAME_CANDIDATE)
    // 直接下载逐项询问：不启用批量 applyToAll 选项。
    expect(onConflict.mock.calls[0]?.[2]).toBeUndefined()
    expect(addCalls()[0]).toEqual({ jobs: [job] })
    expect(addCalls()[1]).toEqual({ jobs: [{ ...job, conflict: 'overwrite' }] })
    await waitFor(() =>
      expect(screen.getByTestId('remote-batch-notice').textContent).toContain(
        '已入队 1',
      ),
    )
  })

  it('skip 决策：只询问一次，不再发起 transfer_add', async () => {
    addResponses = [[{ conflict: true, rename_candidate: RENAME_CANDIDATE }]]
    const onConflict = vi.fn<ConflictHandler>(async () => 'skip' as ConflictStrategy)
    renderDirect(onConflict)

    const row = await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(
      within(row).getByRole('button', { name: '下载 a.txt' }),
    )

    await waitFor(() => expect(onConflict).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByTestId('remote-batch-notice').textContent).toContain(
        '已入队 0',
      ),
    )
    expect(addCalls()).toHaveLength(1)
    expect(addCalls()[0]?.jobs[0]).toMatchObject({
      local_path: `${HOME}/a.txt`,
      remote_path: '/a.txt',
    })
  })

  it.each(['overwrite', 'rename'] as const)(
    'rename/overwrite（%s）：带冲突策略重入队',
    async (strategy) => {
      addResponses = [
        [{ conflict: true, rename_candidate: RENAME_CANDIDATE }],
        [{ id: 21 }],
      ]
      const onConflict = vi.fn<ConflictHandler>(async () => strategy)
      renderDirect(onConflict)

      const row = await screen.findByTestId('remote-entry-a.txt')
      fireEvent.click(
        within(row).getByRole('button', { name: '下载 a.txt' }),
      )

      await waitFor(() => expect(addCalls()).toHaveLength(2))
      expect(onConflict.mock.calls[0]?.[1]).toBe(RENAME_CANDIDATE)
      expect(addCalls()[1]?.jobs[0]).toMatchObject({
        local_path: `${HOME}/a.txt`,
        remote_path: '/a.txt',
        conflict: strategy,
      })
    },
  )

  it('目录递归中的子文件冲突：按子文件 job 询问并重入队', async () => {
    addResponses = [
      [{ conflict: true, rename_candidate: `${HOME}/docs/a b (1).txt` }],
      [{ id: 31 }],
    ]
    // 根目录为 docs；docs 内一个含空格名称的文件。
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'remote_list') {
        const path = (args as { path?: string } | undefined)?.path
        if (path === '/') return [remoteDir('docs')]
        if (path === '/docs') {
          return [{ name: 'a b.txt', path: '/docs/a b.txt', is_dir: false, size: 5 }]
        }
        return []
      }
      if (command === 'transfer_add') {
        return addResponses.shift() ?? [{ id: 1 }]
      }
      return undefined
    })
    const onConflict = vi.fn<ConflictHandler>(async () => 'rename' as ConflictStrategy)
    renderDirect(onConflict)

    const row = await screen.findByTestId('remote-entry-docs')
    fireEvent.click(within(row).getByRole('button', { name: '下载 docs' }))

    await waitFor(() => expect(addCalls()).toHaveLength(2))
    expect(onConflict).toHaveBeenCalledTimes(1)
    expect(onConflict.mock.calls[0]?.[0]).toEqual({
      session_id: SESSION_ID,
      direction: 'download',
      local_path: `${HOME}/docs/a b.txt`,
      remote_path: '/docs/a b.txt',
    } satisfies TransferJob)
    expect(onConflict.mock.calls[0]?.[1]).toBe(`${HOME}/docs/a b (1).txt`)
    expect(addCalls()[1]?.jobs[0]).toEqual({
      session_id: SESSION_ID,
      direction: 'download',
      local_path: `${HOME}/docs/a b.txt`,
      remote_path: '/docs/a b.txt',
      conflict: 'rename',
    })
    // 本地父目录在建文件前创建（递归结构）。
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'local_create_dir'),
    ).toEqual([['local_create_dir', { path: `${HOME}/docs` }]])
  })
})
describe('RemoteOnlyPane 冲突透传', () => {
  it('单栏下载冲突经 RemoteOnlyPane 注入的 onConflict 上抛并重入队', async () => {
    addResponses = [[{ conflict: true, rename_candidate: RENAME_CANDIDATE }], [{ id: 11 }]]
    const onConflict = vi.fn<ConflictHandler>(
      async () => 'overwrite' as ConflictStrategy,
    )
    render(
      <RemoteOnlyPane
        contextKey="single-conflict"
        hostId="bm-1"
        sessionId={SESSION_ID}
        onConflict={onConflict}
      />,
    )

    const row = await screen.findByTestId('remote-entry-a.txt')
    await waitFor(() =>
      expect(
        screen.getByTestId('remote-browser').getAttribute('data-peer-path'),
      ).toBe(`${HOME}/Downloads`),
    )
    fireEvent.click(within(row).getByRole('button', { name: '下载 a.txt' }))

    await waitFor(() => expect(onConflict).toHaveBeenCalledTimes(1))
    expect(onConflict.mock.calls[0]?.[0]).toEqual({
      session_id: SESSION_ID,
      direction: 'download',
      local_path: `${HOME}/Downloads/a.txt`,
      remote_path: '/a.txt',
    } satisfies TransferJob)
    expect(onConflict.mock.calls[0]?.[1]).toBe(RENAME_CANDIDATE)
    await waitFor(() => expect(addCalls()).toHaveLength(2))
    expect(addCalls()[1]?.jobs[0]).toMatchObject({ conflict: 'overwrite' })
  })
})
