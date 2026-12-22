//! 多选与批量文件操作测试（F4 Task 1/2，TDD）：
//!
//! - 选择栏：选择模式开关、逐行复选框（文件与目录均可勾选）、全选
//!   （文件 + 目录）、清空、已选数量与 aria；
//! - 选择按 contextKey 隔离并写回 sftpViewContext；导航换路径清空本侧；
//! - peerPath：DualPane 汇总两侧 onPathChange，本地收到远端当前路径、
//!   远端收到本地当前路径；
//! - 批量上传/下载：只对选中的条目运行；文件逐项、目录递归展开为
//!   “父目录先建 + 文件任务”，目标为对侧当前路径；汇总目录/文件数、
//!   queued/skipped/符号链接/超限/冲突未处理/结果异常/失败；完成后清空
//!   选择并刷新对侧列表、登记队列；
//! - 批量删除（远端）：应用内 ConfirmDialog（数量 + 路径）；仅文件逐项
//!   remote_remove(isDir=false)；部分失败保留失败项选中并刷新；目录
//!   选择不参与删除且保留；
//! - 禁用态：空选择、peerPath 不可用、会话无效。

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
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { homeDir } from '@tauri-apps/api/path'
import DualPane from '../DualPane'
import LocalBrowser from '../LocalBrowser'
import RemoteBrowser from '../RemoteBrowser'
import {
  createLocalDirectory,
  enqueueTransferWithConflict,
  listLocalDirectory,
  listRemoteDirectory,
  listTransfers,
  mkdirRemote,
  remotePathExists,
  removeRemote,
  type EnqueueResolution,
  type LocalEntry,
  type RemoteEntry,
  type TransferJob,
} from '../transferApi'
import { useTransferStore } from '../transferStore'
import {
  getSftpViewContext,
  updateSftpViewContext,
  useSftpViewContextStore,
} from '../sftpViewContext'
import '../../../i18n'

vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn() }))
const hoistedLocal = vi.hoisted(() => {
  const listLocalDirectory = vi.fn()
  return {
    listLocalDirectory,
    listLocalDirectoryWithPartial: async (path: string) => ({
      entries: await listLocalDirectory(path),
      partial: false,
      skippedCount: 0,
    }),
  }
})

vi.mock('../transferApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../transferApi')>()
  return {
    ...actual,
    addTransfers: vi.fn(),
    cancelTransfer: vi.fn(),
    listTransfers: vi.fn(),
    pauseTransfer: vi.fn(),
    resumeTransfer: vi.fn(),
    retryTransfer: vi.fn(),
    watchTransfer: vi.fn(),
    listLocalDirectory: hoistedLocal.listLocalDirectory,
    listLocalDirectoryWithPartial: hoistedLocal.listLocalDirectoryWithPartial,
    listRemoteDirectory: vi.fn(),
    enqueueTransferWithConflict: vi.fn(),
    remotePathExists: vi.fn(),
    mkdirRemote: vi.fn(),
    renameRemote: vi.fn(),
    removeRemote: vi.fn(),
    createLocalDirectory: vi.fn(),
  }
})

const homeMock = vi.mocked(homeDir)
const localListMock = vi.mocked(listLocalDirectory)
const remoteListMock = vi.mocked(listRemoteDirectory)
const listTransfersMock = vi.mocked(listTransfers)
const enqueueMock = vi.mocked(enqueueTransferWithConflict)
const removeMock = vi.mocked(removeRemote)
const mkdirMock = vi.mocked(mkdirRemote)
const existsMock = vi.mocked(remotePathExists)
const createLocalMock = vi.mocked(createLocalDirectory)

const HOME = '/home/user'
const SESSION_ID = 7

let nextTransferId = 1

function dirEntry(name: string, path = `${HOME}/${name}`): LocalEntry {
  return { name, path, is_dir: true, is_file: false, size: 0 }
}

function fileEntry(
  name: string,
  size = 1,
  path = `${HOME}/${name}`,
): LocalEntry {
  return { name, path, is_dir: false, is_file: true, size }
}

function remoteDir(name: string, path = `/${name}`): RemoteEntry {
  return { name, path, is_dir: true, size: 0 }
}

function remoteFile(name: string, path = `/${name}`, size = 10): RemoteEntry {
  return { name, path, is_dir: false, size }
}

function renderLocal(
  props: Partial<ComponentProps<typeof LocalBrowser>> = {},
) {
  return render(
    <LocalBrowser hostId="bm-1" sessionId={SESSION_ID} {...props} />,
  )
}

function renderRemote(
  props: Partial<ComponentProps<typeof RemoteBrowser>> = {},
) {
  return render(
    <RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} {...props} />,
  )
}

function selectedPaths(contextKey = 'default'): readonly string[] {
  return getSftpViewContext(contextKey).localSelectedPaths
}

function remoteSelectedPaths(contextKey = 'default'): readonly string[] {
  return getSftpViewContext(contextKey).remoteSelectedPaths
}

/** 手动控制 promise 的 resolve/reject（批量期间导航竞态断言用）。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 确保处于选择模式（rerender 后模式可能已保持开启；可限定栏范围）。 */
function enterSelectionMode(scope: HTMLElement = document.body): void {
  const button = within(scope).getByRole('button', { name: '选择' })
  if (button.getAttribute('aria-pressed') !== 'true') {
    fireEvent.click(button)
  }
}

/** 勾选文件（已勾选时保持，不反向取消）。 */
function selectFile(name: string): void {
  const checkbox = screen.getByRole('checkbox', {
    name: `选择文件 ${name}`,
  }) as HTMLInputElement
  if (!checkbox.checked) fireEvent.click(checkbox)
}

function css(): string {
  return readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
    'utf-8',
  )
}

beforeEach(() => {
  window.localStorage.clear()
  homeMock.mockReset()
  homeMock.mockResolvedValue(HOME)
  localListMock.mockReset()
  localListMock.mockResolvedValue([])
  remoteListMock.mockReset()
  remoteListMock.mockResolvedValue([])
  listTransfersMock.mockReset()
  listTransfersMock.mockResolvedValue([])
  removeMock.mockReset()
  removeMock.mockResolvedValue(undefined)
  mkdirMock.mockReset()
  mkdirMock.mockResolvedValue(undefined)
  existsMock.mockReset()
  existsMock.mockResolvedValue(false)
  createLocalMock.mockReset()
  createLocalMock.mockResolvedValue(undefined)
  nextTransferId = 1
  enqueueMock.mockReset()
  enqueueMock.mockImplementation(async () => ({
    outcome: 'queued',
    results: [{ id: nextTransferId++ }],
  }))
  useSftpViewContextStore.getState().reset()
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
  cleanup()
})

describe('选择模式与工具栏', () => {
  it('选择模式显示每行复选框；目录可勾选；全选包含文件与目录、清空与数量正确', async () => {
    localListMock.mockResolvedValueOnce([
      dirEntry('docs'),
      fileEntry('a.txt'),
      fileEntry('b.txt'),
    ])
    renderLocal({ peerPath: '/remote' })
    await screen.findByTestId('local-entry-a.txt')

    // 默认浏览态不出现复选框，避免压缩常规列表。
    expect(screen.queryByRole('checkbox')).toBeNull()
    enterSelectionMode()
    // I2：动作组独立存在（窄栏换行时仍可见可点）。
    expect(
      screen.getByRole('toolbar').querySelector('.sftp-select-actions'),
    ).toBeTruthy()

    // F4 Task 2：目录行复选框启用，选择后进入批量递归范围。
    const dirCheckbox = screen.getByRole('checkbox', {
      name: '选择目录 docs',
    }) as HTMLInputElement
    expect(dirCheckbox.disabled).toBe(false)
    const aCheckbox = screen.getByRole('checkbox', {
      name: '选择文件 a.txt',
    }) as HTMLInputElement
    expect(aCheckbox.checked).toBe(false)
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 0 项')

    fireEvent.click(dirCheckbox)
    expect(selectedPaths()).toEqual([`${HOME}/docs`])
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')
    expect(
      screen.getByTestId('local-entry-docs').className,
    ).toContain('selected')
    // 选择模式下点击目录行是勾选，不导航。
    fireEvent.click(screen.getByTestId('local-entry-docs'))
    expect(selectedPaths()).toEqual([])
    expect(
      screen.getByTestId('local-browser').getAttribute('data-path'),
    ).toBe(HOME)

    fireEvent.click(aCheckbox)
    expect(selectedPaths()).toEqual([`${HOME}/a.txt`])
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')
    expect(
      screen.getByTestId('local-entry-a.txt').className,
    ).toContain('selected')

    // 全选：文件 + 目录。
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(selectedPaths()).toEqual([
      `${HOME}/a.txt`,
      `${HOME}/b.txt`,
      `${HOME}/docs`,
    ])
    expect(
      (screen.getByRole('checkbox', { name: '选择文件 b.txt' }) as HTMLInputElement)
        .checked,
    ).toBe(true)
    expect(
      (screen.getByRole('checkbox', { name: '选择目录 docs' }) as HTMLInputElement)
        .checked,
    ).toBe(true)
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 3 项')

    fireEvent.click(screen.getByRole('button', { name: '清空' }))
    expect(selectedPaths()).toEqual([])
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 0 项')

    // M5 低成本统一：选择模式下点击文件行本身也可切换选择。
    fireEvent.click(screen.getByTestId('local-entry-a.txt'))
    expect(selectedPaths()).toEqual([`${HOME}/a.txt`])
  })

  it('导航换路径清空本侧选择；选择按 contextKey 隔离', async () => {
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [dirEntry('sub'), fileEntry('a.txt')]
      if (path === `${HOME}/sub`) return [fileEntry('inside.txt', 1, `${HOME}/sub/inside.txt`)]
      return []
    })
    renderLocal({ contextKey: 'select-nav', peerPath: '/remote' })
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()
    fireEvent.click(
      screen.getByRole('checkbox', { name: '选择文件 a.txt' }),
    )
    expect(selectedPaths('select-nav')).toEqual([`${HOME}/a.txt`])

    // 选择模式下目录行只切换选择；导航经面包屑根完成（路径变化清空选择）。
    fireEvent.click(screen.getByRole('button', { name: '/' }))
    await screen.findByTestId('local-empty')
    expect(selectedPaths('select-nav')).toEqual([])
    // 另一上下文从未写入，读取默认空选择。
    expect(selectedPaths('other-context')).toEqual([])
  })

  it('选择栏窄栏换行（不靠横向滚动）；选择控件/动作分组；选中样式走 token', () => {
    const styles = css()
    expect(styles).toMatch(/\.sftp-selectbar\s*\{[^}]*display:\s*flex/)
    expect(styles).toMatch(/\.sftp-selectbar\s*\{[^}]*flex-wrap:\s*wrap/)
    expect(styles).not.toMatch(/\.sftp-selectbar\s*\{[^}]*overflow-x:\s*auto/)
    expect(styles).toMatch(/\.sftp-select-group,\s*\n?\.sftp-select-actions\s*\{[^}]*flex-wrap:\s*wrap/)
    expect(styles).toMatch(/\.sftp-select-actions\s*\{[^}]*margin-left:\s*auto/)
    expect(styles).toMatch(/\.sftp-select-btn\s*\{[^}]*flex-shrink:\s*0/)
    expect(styles).toMatch(/\.sftp-row\.selected\s*\{[^}]*var\(--accent\)/)
    expect(styles).toMatch(/\.sftp-row\.selecting\s*\{[^}]*grid-template-columns/)
  })
})

describe('peerPath（DualPane 汇总两侧路径）', () => {
  it('本地收到远端当前路径、远端收到本地当前路径；导航后同步更新', async () => {
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [fileEntry('a.txt')]
      return []
    })
    remoteListMock.mockImplementation(async (_sessionId, path) => {
      if (path === '/') return [remoteDir('sub')]
      if (path === '/sub') return [remoteFile('x.txt', '/sub/x.txt')]
      return []
    })
    render(<DualPane hostId="bm-1" sessionId={SESSION_ID} />)

    await screen.findByTestId('local-entry-a.txt')
    await screen.findByTestId('remote-entry-sub')
    await waitFor(() => {
      expect(
        screen.getByTestId('local-browser').getAttribute('data-peer-path'),
      ).toBe('/')
    })
    expect(
      screen.getByTestId('remote-browser').getAttribute('data-peer-path'),
    ).toBe(HOME)

    fireEvent.click(screen.getByTestId('remote-entry-sub'))
    await screen.findByTestId('remote-entry-x.txt')
    await waitFor(() => {
      expect(
        screen.getByTestId('local-browser').getAttribute('data-peer-path'),
      ).toBe('/sub')
    })
  })

  it('批量上传完成后通知远端栏刷新（刷新信号不改变远端上下文）', async () => {
    localListMock.mockResolvedValue([fileEntry('a.txt')])
    remoteListMock.mockResolvedValue([])
    render(<DualPane hostId="bm-1" sessionId={SESSION_ID} />)
    await screen.findByTestId('local-entry-a.txt')
    await screen.findByTestId('remote-empty')
    await waitFor(() => expect(remoteListMock).toHaveBeenCalledTimes(1))

    enterSelectionMode(screen.getByTestId('local-browser'))
    selectFile('a.txt')
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(remoteListMock.mock.calls.length).toBeGreaterThanOrEqual(2),
    )
    expect(
      screen.getByTestId('remote-browser').getAttribute('data-path'),
    ).toBe('/')
  })
})

describe('批量上传（本地选中文件 → 远端 current path）', () => {
  it('逐文件入队到 peerPath，汇总入队数量、登记队列并清空选择、刷新对侧列表', async () => {
    localListMock.mockResolvedValue([
      dirEntry('docs'),
      fileEntry('a.txt', 10),
      fileEntry('b.txt', 20),
    ])
    const onConflict = vi.fn(async () => 'overwrite' as const)
    renderLocal({ peerPath: '/target', onConflict })
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    selectFile('b.txt')
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(2))
    // 冲突处理沿用上层注入的 onConflict（整批共用一个批处理包装器）。
    const handlers = enqueueMock.mock.calls.map((call) => call[1])
    expect(handlers.every((handler) => typeof handler === 'function')).toBe(true)
    expect(handlers[0]).toBe(handlers[1])
    const jobs = enqueueMock.mock.calls.map(([job]) => job as TransferJob)
    expect(jobs).toEqual([
      {
        session_id: SESSION_ID,
        direction: 'upload',
        local_path: `${HOME}/a.txt`,
        remote_path: '/target/a.txt',
      },
      {
        session_id: SESSION_ID,
        direction: 'upload',
        local_path: `${HOME}/b.txt`,
        remote_path: '/target/b.txt',
      },
    ])

    await waitFor(() =>
      expect(useTransferStore.getState().items).toHaveLength(2),
    )
    await waitFor(() =>
      expect(screen.getByTestId('local-batch-notice').textContent).toContain(
        '批量上传：已入队 2',
      ),
    )
    expect(screen.getByTestId('local-batch-notice').getAttribute('role')).toBe(
      'status',
    )
    expect(selectedPaths()).toEqual([])
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 0 项')

    // M6：导航/切换目录清除批量结果条，结果不串到新目录。
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByTestId('local-entry-docs'))
    await waitFor(() =>
      expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(
        `${HOME}/docs`,
      ),
    )
    expect(screen.queryByTestId('local-batch-notice')).toBeNull()
  })

  it('直选特殊文件：跳过并计数，不调用入队（R2 I4）', async () => {
    localListMock.mockResolvedValue([
      fileEntry('ok.txt', 5),
      { name: 'fifo', path: `${HOME}/fifo`, is_dir: false, is_file: false, size: 0 },
      {
        name: 'link.txt',
        path: `${HOME}/link.txt`,
        is_dir: false,
        is_file: true,
        is_symlink: true,
        size: 1,
      },
    ])
    renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-ok.txt')
    enterSelectionMode()
    selectFile('ok.txt')
    selectFile('fifo')
    selectFile('link.txt')
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    const job = enqueueMock.mock.calls[0][0] as TransferJob
    expect(job.local_path).toBe(`${HOME}/ok.txt`)
    const notice = await screen.findByTestId('local-batch-notice')
    await waitFor(() =>
      expect(notice.textContent).toContain('批量上传：已入队 1'),
    )
    const detail = notice.getAttribute('title') ?? ''
    expect(detail).toContain('跳过特殊文件 1')
    expect(detail).toContain('符号链接 1')
    // 特殊文件与链接作为已处理项移出选择；不进入失败色。
    expect(notice.getAttribute('role')).toBe('status')
    expect(selectedPaths()).toEqual([])
  })

  it('冲突跳过/冲突未处理/结果异常逐项汇总，不静默覆盖', async () => {
    localListMock.mockResolvedValue([
      fileEntry('a.txt'),
      fileEntry('b.txt'),
      fileEntry('c.txt'),
      fileEntry('d.txt'),
    ])
    enqueueMock
      .mockResolvedValueOnce({ outcome: 'queued', results: [{ id: 11 }] })
      .mockResolvedValueOnce({ outcome: 'skipped' })
      .mockResolvedValueOnce({ outcome: 'conflict-unhandled' })
      .mockResolvedValueOnce({ outcome: 'invalid-result' })
    renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    const notice = await screen.findByTestId('local-batch-notice')
    await waitFor(() =>
      expect(notice.textContent).toContain('批量上传：已入队 1'),
    )
    // M1：主行压缩为入队/目录/文件/失败；详细指标在 title。
    expect(notice.textContent).toContain('失败 2')
    const detail = notice.getAttribute('title') ?? ''
    expect(detail).toContain('跳过 1')
    expect(detail).toContain('冲突未处理 1')
    expect(detail).toContain('不安全名称 0')
    expect(detail).toContain('结果异常 1')
    expect(detail).toContain('失败 0')
    expect(notice.className).toContain('partial')
    // M4：跳过项视为已处理并移出选择；未处理/异常项保留选中。
    expect(selectedPaths()).toEqual([`${HOME}/c.txt`, `${HOME}/d.txt`])
  })

  it('仅冲突跳过不计入失败色：主行失败 0，跳过数在 title（M1）', async () => {
    localListMock.mockResolvedValue([fileEntry('a.txt')])
    enqueueMock.mockResolvedValueOnce({ outcome: 'skipped' })
    renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    const notice = await screen.findByTestId('local-batch-notice')
    await waitFor(() => expect(notice.textContent).toContain('失败 0'))
    expect(notice.getAttribute('role')).toBe('status')
    expect(notice.className).toContain('success')
    expect(notice.getAttribute('title')).toContain('跳过 1')
    // 用户跳过视为已处理：移出选择。
    expect(selectedPaths()).toEqual([])
  })

  it('入队 IPC 失败计入失败并保留原始错误 title', async () => {
    localListMock.mockResolvedValue([fileEntry('a.txt')])
    enqueueMock.mockRejectedValueOnce(new Error('transfer_add denied'))
    renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    const notice = await screen.findByTestId('local-batch-notice')
    await waitFor(() => expect(notice.textContent).toContain('失败 1'))
    expect(notice.getAttribute('title')).toContain('transfer_add denied')
    expect(notice.getAttribute('role')).toBe('alert')
    expect(notice.className).toContain('partial')
    // M4：失败项保持选中，便于原选择重试。
    expect(selectedPaths()).toEqual([`${HOME}/a.txt`])
  })

  it('不安全文件名（分隔符/..）不发起入队并保留选中（C1/M4）', async () => {
    const unsafePaths = [`${HOME}/bad/name`, `${HOME}/bad\\name`, `${HOME}/..`]
    localListMock.mockResolvedValue([
      fileEntry('ok.txt'),
      fileEntry('bad/name', 1, `${HOME}/bad/name`),
      fileEntry('bad\\name', 1, `${HOME}/bad\\name`),
      fileEntry('..', 1, `${HOME}/..`),
    ])
    renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-ok.txt')
    enterSelectionMode()
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    const notice = await screen.findByTestId('local-batch-notice')
    await waitFor(() =>
      expect(notice.textContent).toContain('失败 3'),
    )
    expect(notice.getAttribute('title')).toContain('不安全名称 3')
    // 只有安全名称入队；不安全名称不得参与拼接远端目标路径。
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0]?.[0]).toEqual({
      session_id: SESSION_ID,
      direction: 'upload',
      local_path: `${HOME}/ok.txt`,
      remote_path: '/target/ok.txt',
    })
    expect(selectedPaths().length).toBe(3)
    expect(selectedPaths()).toEqual(expect.arrayContaining(unsafePaths))
  })

  it('批量上传期间锁定选择控件；导航后完成不覆盖新目录选择与结果条（M3/I3）', async () => {
    const pending = deferred<EnqueueResolution>()
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [dirEntry('sub'), fileEntry('a.txt')]
      if (path === '/') return [fileEntry('root.txt', 1, '/root.txt')]
      return []
    })
    enqueueMock.mockReturnValueOnce(pending.promise)
    renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))

    // 批量未完成：选择模式/全选/清空/逐行复选框均锁定；行点击不改选择。
    const modeButton = screen.getByRole('button', { name: '选择' })
    expect((modeButton as HTMLButtonElement).disabled).toBe(true)
    expect(
      (screen.getByRole('button', { name: '全选' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: '清空' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    const aCheckbox = screen.getByRole('checkbox', {
      name: '选择文件 a.txt',
    }) as HTMLInputElement
    expect(aCheckbox.disabled).toBe(true)
    expect(aCheckbox.title).toBe('批量操作进行中，请稍候')
    fireEvent.click(modeButton)
    fireEvent.click(screen.getByTestId('local-entry-a.txt'))
    fireEvent.click(screen.getByTestId('local-entry-sub'))
    expect(modeButton.getAttribute('aria-pressed')).toBe('true')
    expect(selectedPaths()).toEqual([`${HOME}/a.txt`])
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)

    // 导航经面包屑根继续可用；路径变化清空选择（导航保护仍生效）。
    fireEvent.click(screen.getByRole('button', { name: '/' }))
    await screen.findByTestId('local-entry-root.txt')
    expect(selectedPaths()).toEqual([])
    // 模拟外部（如恢复）写入新目录选择：旧批量收尾不得覆盖。
    act(() => {
      updateSftpViewContext('default', {
        localSelectedPaths: ['/root.txt'],
      })
    })

    await act(async () => {
      pending.resolve({ outcome: 'queued', results: [{ id: 99 }] })
      await pending.promise
    })
    await waitFor(() =>
      expect(useTransferStore.getState().items).toHaveLength(1),
    )
    expect(screen.queryByTestId('local-batch-notice')).toBeNull()
    expect(selectedPaths()).toEqual(['/root.txt'])
    // 批量结束：选择控件恢复可用。
    expect((modeButton as HTMLButtonElement).disabled).toBe(false)
    expect(
      (screen.getByRole('button', { name: '全选' }) as HTMLButtonElement).disabled,
    ).toBe(false)
    expect(
      (screen.getByRole('checkbox', {
        name: '选择文件 root.txt',
      }) as HTMLInputElement).checked,
    ).toBe(true)
  })

  it('空选择 / peerPath 不可用 / 会话无效时按钮禁用并说明原因', async () => {
    localListMock.mockResolvedValue([fileEntry('a.txt')])
    const view = renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()

    const button = (): HTMLButtonElement =>
      screen.getByRole('button', { name: '上传选中' }) as HTMLButtonElement
    expect(button().disabled).toBe(true)
    expect(button().title).toBe('请先选择文件或目录')
    // M5：禁用原因进入 aria-describedby 的读屏说明。
    const describedBy = button().getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy as string)?.textContent).toBe(
      '请先选择文件或目录',
    )
    fireEvent.click(button())
    expect(enqueueMock).not.toHaveBeenCalled()

    // peerPath 缺失：已选择也不能上传。
    view.rerender(
      <LocalBrowser hostId="bm-1" sessionId={SESSION_ID} />,
    )
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    expect(button().disabled).toBe(true)
    expect(button().title).toBe('远端当前路径不可用，无法上传')

    // 会话无效：上传依赖远端会话。
    view.rerender(
      <LocalBrowser hostId="bm-1" sessionId={0} peerPath="/target" />,
    )
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    expect(button().disabled).toBe(true)
    expect(button().title).toBe('会话已断开，无法上传选中文件')
    fireEvent.click(button())
    expect(enqueueMock).not.toHaveBeenCalled()
  })
})

describe('批量下载（远端选中文件 → 本地 current path）', () => {
  it('逐文件以本地 peerPath 为目标入队，汇总并清空选择', async () => {
    remoteListMock.mockResolvedValue([
      remoteDir('docs'),
      remoteFile('a.txt', '/a.txt', 10),
      remoteFile('b.txt', '/b.txt', 20),
    ])
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    selectFile('b.txt')
    fireEvent.click(screen.getByRole('button', { name: '下载选中' }))

    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(2))
    const jobs = enqueueMock.mock.calls.map(([job]) => job as TransferJob)
    expect(jobs).toEqual([
      {
        session_id: SESSION_ID,
        direction: 'download',
        local_path: `${HOME}/a.txt`,
        remote_path: '/a.txt',
      },
      {
        session_id: SESSION_ID,
        direction: 'download',
        local_path: `${HOME}/b.txt`,
        remote_path: '/b.txt',
      },
    ])
    await waitFor(() =>
      expect(screen.getByTestId('remote-batch-notice').textContent).toContain(
        '批量下载：已入队 2',
      ),
    )
    expect(remoteSelectedPaths()).toEqual([])
  })

  it('不安全远端名称（分隔符/..）不拼本地路径、不发起入队并保留选中（C1/M4）', async () => {
    remoteListMock.mockResolvedValue([
      remoteFile('ok.txt'),
      remoteFile('bad/name', '/bad/name'),
      remoteFile('bad\\name', '/bad\\name'),
      remoteFile('..', '/..'),
    ])
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-ok.txt')
    enterSelectionMode()
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    fireEvent.click(screen.getByRole('button', { name: '下载选中' }))

    const notice = await screen.findByTestId('remote-batch-notice')
    await waitFor(() =>
      expect(notice.textContent).toContain('失败 3'),
    )
    expect(notice.getAttribute('title')).toContain('不安全名称 3')
    // 不安全名称不得参与本地路径拼接，也不得进入冲突/入队流程。
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0]?.[0]).toEqual({
      session_id: SESSION_ID,
      direction: 'download',
      local_path: `${HOME}/ok.txt`,
      remote_path: '/ok.txt',
    })
    expect(remoteSelectedPaths().length).toBe(3)
    expect(remoteSelectedPaths()).toEqual(
      expect.arrayContaining(['/bad/name', '/bad\\name', '/..']),
    )
  })

  it('下载入队失败项保留选中，成功项移出选择（M4）', async () => {
    remoteListMock.mockResolvedValue([
      remoteFile('a.txt', '/a.txt'),
      remoteFile('b.txt', '/b.txt'),
    ])
    enqueueMock
      .mockResolvedValueOnce({ outcome: 'queued', results: [{ id: 21 }] })
      .mockRejectedValueOnce(new Error('download denied'))
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    selectFile('b.txt')
    fireEvent.click(screen.getByRole('button', { name: '下载选中' }))

    const notice = await screen.findByTestId('remote-batch-notice')
    await waitFor(() =>
      expect(notice.textContent).toContain('批量下载：已入队 1'),
    )
    expect(notice.textContent).toContain('失败 1')
    expect(notice.getAttribute('title')).toContain('download denied')
    expect(remoteSelectedPaths()).toEqual(['/b.txt'])
  })

  it('批量下载期间锁定选择控件，完成后恢复', async () => {
    const pending = deferred<EnqueueResolution>()
    remoteListMock.mockResolvedValue([
      remoteFile('a.txt', '/a.txt'),
      remoteFile('b.txt', '/b.txt'),
    ])
    enqueueMock.mockReturnValueOnce(pending.promise)
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    fireEvent.click(screen.getByRole('button', { name: '下载选中' }))
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))

    const modeButton = screen.getByRole('button', { name: '选择' })
    expect((modeButton as HTMLButtonElement).disabled).toBe(true)
    expect(
      (screen.getByRole('button', { name: '全选' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: '清空' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    const aCheckbox = screen.getByRole('checkbox', {
      name: '选择文件 a.txt',
    }) as HTMLInputElement
    expect(aCheckbox.disabled).toBe(true)
    fireEvent.click(modeButton)
    fireEvent.click(screen.getByTestId('remote-entry-a.txt'))
    expect(modeButton.getAttribute('aria-pressed')).toBe('true')
    expect(remoteSelectedPaths()).toEqual(['/a.txt'])

    await act(async () => {
      pending.resolve({ outcome: 'queued', results: [{ id: 41 }] })
      await pending.promise
    })
    await screen.findByTestId('remote-batch-notice')
    expect(remoteSelectedPaths()).toEqual([])
    expect((modeButton as HTMLButtonElement).disabled).toBe(false)
    expect(
      (screen.getByRole('button', { name: '全选' }) as HTMLButtonElement).disabled,
    ).toBe(false)
    expect(
      (screen.getByRole('checkbox', {
        name: '选择文件 b.txt',
      }) as HTMLInputElement).disabled,
    ).toBe(false)
  })

  it('空选择 / peerPath 不可用 / 会话无效禁用下载', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    const view = renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()

    const button = (): HTMLButtonElement =>
      screen.getByRole('button', { name: '下载选中' }) as HTMLButtonElement
    expect(button().disabled).toBe(true)
    expect(button().title).toBe('请先选择文件或目录')
    // M5：禁用原因可读。
    const describedBy = button().getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy as string)?.textContent).toBe(
      '请先选择文件或目录',
    )

    view.rerender(
      <RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />,
    )
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    expect(button().disabled).toBe(true)
    expect(button().title).toBe('本地当前路径不可用，无法下载')

    view.rerender(
      <RemoteBrowser hostId="bm-1" sessionId={0} peerPath={HOME} />,
    )
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    expect(button().disabled).toBe(true)
    expect(button().title).toBe('会话已断开，无法下载选中文件')
    fireEvent.click(button())
    expect(enqueueMock).not.toHaveBeenCalled()
  })
})

describe('目录递归上传（F4 Task 2）', () => {
  it('父目录先建、空目录建、文件按相对结构入队、符号链接跳过', async () => {
    const root = `${HOME}/项目 目录`
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [dirEntry('项目 目录')]
      if (path === root) {
        return [
          fileEntry('a.txt', 5, `${root}/a.txt`),
          { name: '空 目录', path: `${root}/空 目录`, is_dir: true, size: 0 },
          // F5 R2：特殊文件（FIFO/设备）不得进入递归文件计划。
          {
            name: '设备',
            path: `${root}/设备`,
            is_dir: false,
            is_file: false,
            size: 0,
          },
          // Windows junction/mount point 由后端标记 is_symlink=true，前端一视同仁
          // 视为链接类目录/文件并跳过，不进入递归。
          {
            name: '链接',
            path: `${root}/链接`,
            is_dir: true,
            size: 0,
            is_symlink: true,
          },
          {
            name: '链接文件',
            path: `${root}/链接文件`,
            is_dir: false,
            size: 2,
            is_symlink: true,
          },
          { name: '子 目录', path: `${root}/子 目录`, is_dir: true, size: 0 },
        ]
      }
      if (path === `${root}/空 目录`) return []
      if (path === `${root}/子 目录`) {
        return [fileEntry('b.txt', 7, `${root}/子 目录/b.txt`)]
      }
      return []
    })
    renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-项目 目录')
    enterSelectionMode()
    fireEvent.click(
      screen.getByRole('checkbox', { name: '选择目录 项目 目录' }),
    )
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(2))
    // 父目录先建（BFS）：根、空目录、子目录各一次；空目录也创建。
    expect(mkdirMock.mock.calls.map(([, path]) => path)).toEqual([
      '/target/项目 目录',
      '/target/项目 目录/空 目录',
      '/target/项目 目录/子 目录',
    ])
    expect(existsMock).toHaveBeenCalledTimes(3)
    expect(enqueueMock.mock.calls.map(([job]) => job)).toEqual([
      {
        session_id: SESSION_ID,
        direction: 'upload',
        local_path: `${root}/a.txt`,
        remote_path: '/target/项目 目录/a.txt',
      },
      {
        session_id: SESSION_ID,
        direction: 'upload',
        local_path: `${root}/子 目录/b.txt`,
        remote_path: '/target/项目 目录/子 目录/b.txt',
      },
    ])
    const notice = await screen.findByTestId('local-batch-notice')
    await waitFor(() =>
      expect(notice.textContent).toContain('批量上传：已入队 2'),
    )
    expect(notice.textContent).toContain('目录 3')
    expect(notice.textContent).toContain('文件 2')
    expect(notice.textContent).toContain('失败 0')
    expect(notice.getAttribute('title')).toContain('符号链接 2')
    expect(notice.getAttribute('title')).toContain('跳过特殊文件 1')
    // 符号链接/跳过不进入失败色：本批入队成功仍为 success。
    expect(notice.getAttribute('role')).toBe('status')
    // 成功的目录整体移出选择。
    expect(selectedPaths()).toEqual([])
  })

  it('目录创建失败：跳过其下文件、保留选中目录并汇总失败原因', async () => {
    const root = `${HOME}/docs`
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [dirEntry('docs')]
      if (path === root) {
        return [
          fileEntry('a.txt', 1, `${root}/a.txt`),
          { name: 'sub', path: `${root}/sub`, is_dir: true, size: 0 },
        ]
      }
      if (path === `${root}/sub`) return [fileEntry('b.txt', 1, `${root}/sub/b.txt`)]
      return []
    })
    existsMock.mockImplementation(
      async (_sessionId, target) => target === '/target/docs',
    )
    mkdirMock.mockRejectedValue(new Error('mkdir denied'))
    renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-docs')
    enterSelectionMode()
    fireEvent.click(screen.getByRole('checkbox', { name: '选择目录 docs' }))
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    const notice = await screen.findByTestId('local-batch-notice')
    await waitFor(() => expect(notice.textContent).toContain('失败 2'))
    // 只入队根目录文件；失败目录下的文件不发起入队。
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0]?.[0]).toMatchObject({
      local_path: `${root}/a.txt`,
      remote_path: '/target/docs/a.txt',
    })
    expect(notice.getAttribute('title')).toContain('mkdir denied')
    expect(notice.className).toContain('partial')
    expect(selectedPaths()).toEqual([root])
  })

  it('超过深度上限：中止该目录、不产生部分入队并保留选择', async () => {
    const root = `${HOME}/deep`
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [dirEntry('deep')]
      const depth = path.slice(root.length).split('/').filter(Boolean).length
      if (depth > 33) return []
      return [{ name: `d${depth}`, path: `${path}/d${depth}`, is_dir: true, size: 0 }]
    })
    renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-deep')
    enterSelectionMode()
    fireEvent.click(screen.getByRole('checkbox', { name: '选择目录 deep' }))
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    const notice = await screen.findByTestId('local-batch-notice')
    await waitFor(() => expect(notice.textContent).toContain('失败 1'))
    expect(notice.textContent).toContain('已入队 0')
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(mkdirMock).not.toHaveBeenCalled()
    expect(notice.getAttribute('title')).toContain('超限 1')
    expect(notice.getAttribute('title')).toContain('目录层级超过 32 层上限')
    expect(selectedPaths()).toEqual([root])
  })

  it('每批上传创建独立冲突包装器，不跨批复用', async () => {
    localListMock.mockResolvedValue([fileEntry('a.txt'), fileEntry('b.txt')])
    const onConflict = vi.fn(async () => 'skip' as const)
    renderLocal({ peerPath: '/target', onConflict })
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    const firstHandler = enqueueMock.mock.calls[0]?.[1]

    selectFile('b.txt')
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(2))
    const secondHandler = enqueueMock.mock.calls[1]?.[1]
    expect(typeof firstHandler).toBe('function')
    expect(typeof secondHandler).toBe('function')
    expect(firstHandler).not.toBe(secondHandler)
  })
})

describe('目录递归下载（F4 Task 2）', () => {
  it('远端目录结构映射到本地 peerPath：父目录先建、空目录建、中文/空格保留', async () => {
    remoteListMock.mockImplementation(async (_sessionId, path) => {
      if (path === '/') return [remoteDir('docs')]
      if (path === '/docs') {
        return [
          remoteFile('a b.txt', '/docs/a b.txt'),
          remoteDir('空 目录', '/docs/空 目录'),
          remoteDir('子', '/docs/子'),
        ]
      }
      if (path === '/docs/子') return [remoteFile('中文.txt', '/docs/子/中文.txt')]
      return []
    })
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-docs')
    enterSelectionMode()
    fireEvent.click(screen.getByRole('checkbox', { name: '选择目录 docs' }))
    fireEvent.click(screen.getByRole('button', { name: '下载选中' }))

    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(2))
    expect(createLocalMock.mock.calls.map(([path]) => path)).toEqual([
      `${HOME}/docs`,
      `${HOME}/docs/空 目录`,
      `${HOME}/docs/子`,
    ])
    expect(enqueueMock.mock.calls.map(([job]) => job)).toEqual([
      {
        session_id: SESSION_ID,
        direction: 'download',
        local_path: `${HOME}/docs/a b.txt`,
        remote_path: '/docs/a b.txt',
      },
      {
        session_id: SESSION_ID,
        direction: 'download',
        local_path: `${HOME}/docs/子/中文.txt`,
        remote_path: '/docs/子/中文.txt',
      },
    ])
    const notice = await screen.findByTestId('remote-batch-notice')
    await waitFor(() =>
      expect(notice.textContent).toContain('批量下载：已入队 2'),
    )
    expect(notice.textContent).toContain('目录 3')
    expect(notice.textContent).toContain('文件 2')
    expect(remoteSelectedPaths()).toEqual([])
  })

  it('本地建目录失败：失败目录下的文件不入队、保留选中并汇总', async () => {
    remoteListMock.mockImplementation(async (_sessionId, path) => {
      if (path === '/') return [remoteDir('docs')]
      if (path === '/docs') {
        return [
          remoteFile('a.txt', '/docs/a.txt'),
          remoteDir('sub', '/docs/sub'),
        ]
      }
      if (path === '/docs/sub') return [remoteFile('b.txt', '/docs/sub/b.txt')]
      return []
    })
    createLocalMock.mockImplementation(async (path) => {
      if (path.endsWith('/sub')) throw new Error('mkdir denied')
    })
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-docs')
    enterSelectionMode()
    fireEvent.click(screen.getByRole('checkbox', { name: '选择目录 docs' }))
    fireEvent.click(screen.getByRole('button', { name: '下载选中' }))

    const notice = await screen.findByTestId('remote-batch-notice')
    await waitFor(() => expect(notice.textContent).toContain('失败 2'))
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0]?.[0]).toMatchObject({
      local_path: `${HOME}/docs/a.txt`,
      remote_path: '/docs/a.txt',
    })
    expect(notice.getAttribute('title')).toContain('mkdir denied')
    expect(remoteSelectedPaths()).toEqual(['/docs'])
  })

  it('批量删除仍只处理选中文件，目录选择保留', async () => {
    remoteListMock.mockImplementation(async (_sessionId, path) => {
      if (path === '/') return [remoteDir('docs'), remoteFile('a.txt', '/a.txt')]
      return []
    })
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()
    fireEvent.click(screen.getByRole('checkbox', { name: '选择目录 docs' }))
    selectFile('a.txt')
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }))

    const dialog = screen.getByRole('alertdialog')
    expect(dialog.textContent).toContain('删除选中的 1 个文件')
    expect(dialog.textContent).not.toContain('/docs')
    fireEvent.click(
      within(dialog).getByRole('button', { name: '删除' }),
    )
    await waitFor(() => expect(removeMock).toHaveBeenCalledTimes(1))
    expect(removeMock.mock.calls[0]).toEqual([SESSION_ID, '/a.txt', false])
    expect(remoteSelectedPaths()).toEqual(['/docs'])
    expect(screen.getByTestId('remote-selection-count').textContent).toBe('已选 1 项')
  })
})

describe('批量删除（远端选中文件）', () => {
  it('应用内确认展示数量与路径；取消不变更，确认后逐项 remote_remove 并刷新', async () => {
    remoteListMock.mockResolvedValue([
      remoteDir('docs'),
      remoteFile('a.txt', '/a.txt'),
      remoteFile('b.txt', '/b.txt'),
    ])
    const nativeConfirm = vi.spyOn(window, 'confirm')
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    selectFile('b.txt')
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }))

    const dialog = screen.getByRole('alertdialog')
    expect(dialog.textContent).toContain('删除选中的 2 个文件')
    expect(dialog.textContent).toContain('/a.txt')
    expect(dialog.textContent).toContain('/b.txt')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(removeMock).not.toHaveBeenCalled()
    expect(remoteSelectedPaths()).toEqual(['/a.txt', '/b.txt'])

    const listCallsBefore = remoteListMock.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }))
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', {
        name: '删除',
      }),
    )

    await waitFor(() => expect(removeMock).toHaveBeenCalledTimes(2))
    expect(removeMock.mock.calls).toEqual([
      [SESSION_ID, '/a.txt', false],
      [SESSION_ID, '/b.txt', false],
    ])
    const notice = await screen.findByTestId('remote-batch-notice')
    await waitFor(() =>
      expect(notice.textContent).toContain('批量删除：已删除 2，失败 0'),
    )
    expect(notice.getAttribute('role')).toBe('status')
    expect(remoteSelectedPaths()).toEqual([])
    await waitFor(() =>
      expect(remoteListMock.mock.calls.length).toBeGreaterThan(listCallsBefore),
    )
    expect(nativeConfirm).not.toHaveBeenCalled()

    // M6：切换目录清除批量结果条（先退出选择模式，目录行恢复导航）。
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(await screen.findByTestId('remote-entry-docs'))
    await waitFor(() =>
      expect(screen.getByTestId('remote-browser').getAttribute('data-path')).toBe(
        '/docs',
      ),
    )
    expect(screen.queryByTestId('remote-batch-notice')).toBeNull()
  })

  it('部分失败：汇总失败数量与原因，仅保留失败项选中并刷新', async () => {
    remoteListMock.mockResolvedValue([
      remoteFile('a.txt', '/a.txt'),
      remoteFile('b.txt', '/b.txt'),
    ])
    removeMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('permission denied'))
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    selectFile('b.txt')
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }))
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', {
        name: '删除',
      }),
    )

    const notice = await screen.findByTestId('remote-batch-notice')
    await waitFor(() =>
      expect(notice.textContent).toContain('批量删除：已删除 1，失败 1'),
    )
    expect(notice.getAttribute('role')).toBe('alert')
    expect(notice.className).toContain('partial')
    expect(notice.getAttribute('title')).toContain('/b.txt: permission denied')
    expect(remoteSelectedPaths()).toEqual(['/b.txt'])
    // 刷新后失败项仍保持选中，成功项已取消。
    await waitFor(() => {
      expect(
        (screen.getByRole('checkbox', {
          name: '选择文件 b.txt',
        }) as HTMLInputElement).checked,
      ).toBe(true)
    })
    expect(
      (screen.getByRole('checkbox', {
        name: '选择文件 a.txt',
      }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(screen.getByTestId('remote-selection-count').textContent).toBe('已选 1 项')
  })

  it('会话无效时批量删除按钮禁用并说明原因', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    render(<RemoteBrowser hostId="bm-1" sessionId={0} peerPath={HOME} />)
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()
    selectFile('a.txt')
    const button = screen.getByRole('button', {
      name: '删除选中',
    }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.title).toBe('会话已断开，无法删除选中文件')
    // M5：删除按钮禁用原因同样可读。
    const describedBy = button.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy as string)?.textContent).toBe(
      '会话已断开，无法删除选中文件',
    )
    fireEvent.click(button)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})