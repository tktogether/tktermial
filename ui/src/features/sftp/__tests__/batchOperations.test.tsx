//! 多选与批量文件操作测试（F4 Task 1，TDD）：
//!
//! - 选择栏：选择模式开关、逐行复选框（目录行禁用并提示）、全选文件
//!   （只选文件）、清空、已选数量与 aria；
//! - 选择按 contextKey 隔离并写回 sftpViewContext；导航换路径清空本侧；
//! - peerPath：DualPane 汇总两侧 onPathChange，本地收到远端当前路径、
//!   远端收到本地当前路径；
//! - 批量上传/下载：只对选中的文件逐文件 enqueueTransferWithConflict，
//!   目标为对侧当前路径；汇总 queued/skipped/冲突未处理/结果异常/失败；
//!   完成后清空选择并刷新对侧列表、登记队列；
//! - 批量删除（远端）：应用内 ConfirmDialog（数量 + 路径）；逐项
//!   remote_remove(isDir=false)；部分失败保留失败项选中并刷新；
//! - 禁用态：空选择、peerPath 不可用、会话无效。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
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
  enqueueTransferWithConflict,
  listLocalDirectory,
  listRemoteDirectory,
  listTransfers,
  removeRemote,
  type LocalEntry,
  type RemoteEntry,
  type TransferJob,
} from '../transferApi'
import { useTransferStore } from '../transferStore'
import {
  getSftpViewContext,
  useSftpViewContextStore,
} from '../sftpViewContext'
import '../../../i18n'

vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn() }))
vi.mock('../transferApi', () => ({
  addTransfers: vi.fn(),
  cancelTransfer: vi.fn(),
  listTransfers: vi.fn(),
  pauseTransfer: vi.fn(),
  resumeTransfer: vi.fn(),
  retryTransfer: vi.fn(),
  watchTransfer: vi.fn(),
  listLocalDirectory: vi.fn(),
  listRemoteDirectory: vi.fn(),
  enqueueTransferWithConflict: vi.fn(),
  remotePathExists: vi.fn(),
  mkdirRemote: vi.fn(),
  renameRemote: vi.fn(),
  removeRemote: vi.fn(),
}))

const homeMock = vi.mocked(homeDir)
const localListMock = vi.mocked(listLocalDirectory)
const remoteListMock = vi.mocked(listRemoteDirectory)
const listTransfersMock = vi.mocked(listTransfers)
const enqueueMock = vi.mocked(enqueueTransferWithConflict)
const removeMock = vi.mocked(removeRemote)

const HOME = '/home/user'
const SESSION_ID = 7

let nextTransferId = 1

function dirEntry(name: string, path = `${HOME}/${name}`): LocalEntry {
  return { name, path, is_dir: true, size: 0 }
}

function fileEntry(
  name: string,
  size = 1,
  path = `${HOME}/${name}`,
): LocalEntry {
  return { name, path, is_dir: false, size }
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
  it('选择模式显示每行复选框；目录禁用并提示；全选只选文件、清空与数量正确', async () => {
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

    const dirCheckbox = screen.getByRole('checkbox', {
      name: '选择目录 docs（目录递归将在后续支持）',
    }) as HTMLInputElement
    expect(dirCheckbox.disabled).toBe(true)
    expect(dirCheckbox.title).toBe('目录递归将在后续支持')
    const aCheckbox = screen.getByRole('checkbox', {
      name: '选择文件 a.txt',
    }) as HTMLInputElement
    expect(aCheckbox.checked).toBe(false)
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 0 项')

    fireEvent.click(aCheckbox)
    expect(selectedPaths()).toEqual([`${HOME}/a.txt`])
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')
    expect(
      screen.getByTestId('local-entry-a.txt').className,
    ).toContain('selected')

    fireEvent.click(screen.getByRole('button', { name: '全选文件' }))
    expect(selectedPaths()).toEqual([`${HOME}/a.txt`, `${HOME}/b.txt`])
    expect(
      (screen.getByRole('checkbox', { name: '选择文件 b.txt' }) as HTMLInputElement)
        .checked,
    ).toBe(true)
    // 目录始终不进入选择。
    expect(
      (screen.getByRole('checkbox', {
        name: '选择目录 docs（目录递归将在后续支持）',
      }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 2 项')

    fireEvent.click(screen.getByRole('button', { name: '清空' }))
    expect(selectedPaths()).toEqual([])
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 0 项')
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

    fireEvent.click(screen.getByTestId('local-entry-sub'))
    await screen.findByTestId('local-entry-inside.txt')
    expect(selectedPaths('select-nav')).toEqual([])
    // 另一上下文从未写入，读取默认空选择。
    expect(selectedPaths('other-context')).toEqual([])
  })

  it('选择栏与行选择样式走既有 token；窄栏可横向滚动不溢出', () => {
    const styles = css()
    expect(styles).toMatch(/\.sftp-selectbar\s*\{[^}]*display:\s*flex/)
    expect(styles).toMatch(/\.sftp-selectbar\s*\{[^}]*overflow-x:\s*auto/)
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
    fireEvent.click(screen.getByRole('button', { name: '全选文件' }))
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(2))
    // 冲突处理沿用上层注入的 onConflict（逐文件询问，不静默覆盖）。
    expect(enqueueMock.mock.calls[0]?.[1]).toBe(onConflict)
    expect(enqueueMock.mock.calls[1]?.[1]).toBe(onConflict)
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
    fireEvent.click(screen.getByRole('button', { name: '全选文件' }))
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    const notice = await screen.findByTestId('local-batch-notice')
    await waitFor(() =>
      expect(notice.textContent).toContain('批量上传：已入队 1'),
    )
    expect(notice.textContent).toContain('跳过 1')
    expect(notice.textContent).toContain('冲突未处理 1')
    expect(notice.textContent).toContain('结果异常 1')
    expect(notice.textContent).toContain('失败 0')
    expect(notice.className).toContain('partial')
    expect(selectedPaths()).toEqual([])
  })

  it('入队 IPC 失败计入失败并保留原始错误 title', async () => {
    localListMock.mockResolvedValue([fileEntry('a.txt')])
    enqueueMock.mockRejectedValueOnce(new Error('transfer_add denied'))
    renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()
    fireEvent.click(screen.getByRole('button', { name: '全选文件' }))
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))

    const notice = await screen.findByTestId('local-batch-notice')
    await waitFor(() => expect(notice.textContent).toContain('失败 1'))
    expect(notice.getAttribute('title')).toContain('transfer_add denied')
    expect(notice.getAttribute('role')).toBe('alert')
    expect(notice.className).toContain('partial')
  })

  it('空选择 / peerPath 不可用 / 会话无效时按钮禁用并说明原因', async () => {
    localListMock.mockResolvedValue([fileEntry('a.txt')])
    const view = renderLocal({ peerPath: '/target' })
    await screen.findByTestId('local-entry-a.txt')
    enterSelectionMode()

    const button = (): HTMLButtonElement =>
      screen.getByRole('button', { name: '上传选中' }) as HTMLButtonElement
    expect(button().disabled).toBe(true)
    expect(button().title).toBe('请先选择文件')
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
    fireEvent.click(screen.getByRole('button', { name: '全选文件' }))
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

  it('空选择 / peerPath 不可用 / 会话无效禁用下载', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    const view = renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')
    enterSelectionMode()

    const button = (): HTMLButtonElement =>
      screen.getByRole('button', { name: '下载选中' }) as HTMLButtonElement
    expect(button().disabled).toBe(true)
    expect(button().title).toBe('请先选择文件')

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
    fireEvent.click(screen.getByRole('button', { name: '全选文件' }))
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
    fireEvent.click(screen.getByRole('button', { name: '全选文件' }))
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
    fireEvent.click(button)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})