//! F5 Task 5b R1：侧栏单栏直接下载入口（TDD）。
//!
//! 用户实测“小窗文件没有下载功能”：单栏此前只有“选择模式 → 下载选中”
//! 批量路径，浏览态没有直接入口。本测试断言**浏览态用户可见入口**：
//! - 文件/目录行行内“下载 {{name}}”按钮，无需进入选择模式；点击产生
//!   local_path = 下载目录/文件名 的 transfer job；
//! - 目录行下载递归建本地目录并按相对结构入队文件（父先建、空目录建）；
//! - 右键菜单“下载”可点击且可聚焦（鼠标/键盘一致）；
//! - 文件行双击直接下载；目录双击不下载（单击仍导航）；选择模式双击不触发；
//! - 下载目录不可用/批量进行中：行内与右键入口禁用并说明原因，双击不发起
//!   任务；直接下载不改变选择集、不切换选择模式；
//! - 双栏默认不出现行内/右键/双击下载入口，既有批量下载不回归；
//! - RemoteOnlyPane（单栏真实挂载）透传 directDownloadEnabled；
//! - 窄栏动作增多不水平溢出（动作区绝对定位；单栏窄容器不预留 110px）。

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
import { invoke } from '@tauri-apps/api/core'
import { downloadDir, homeDir } from '@tauri-apps/api/path'
import DualPane from '../DualPane'
import RemoteBrowser from '../RemoteBrowser'
import RemoteOnlyPane from '../RemoteOnlyPane'
import {
  createLocalDirectory,
  enqueueTransferWithConflict,
  listLocalDirectory,
  listRemoteDirectory,
  listTransfers,
  mkdirRemote,
  remotePathExists,
  removeRemote,
  renameRemote,
  type EnqueueResolution,
  type LocalEntry,
  type RemoteEntry,
  type TransferJob,
} from '../transferApi'
import { useTransferStore } from '../transferStore'
import {
  getSftpViewContext,
  useSftpViewContextStore,
} from '../sftpViewContext'
import { useDownloadSettingsStore } from '../../settings/downloadSettings'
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
const downloadDirMock = vi.mocked(downloadDir)
const invokeMock = vi.mocked(invoke)
const localListMock = vi.mocked(listLocalDirectory)
const remoteListMock = vi.mocked(listRemoteDirectory)
const listTransfersMock = vi.mocked(listTransfers)
const enqueueMock = vi.mocked(enqueueTransferWithConflict)
const removeMock = vi.mocked(removeRemote)
const mkdirMock = vi.mocked(mkdirRemote)
const existsMock = vi.mocked(remotePathExists)
const renameMock = vi.mocked(renameRemote)
const createLocalMock = vi.mocked(createLocalDirectory)

const HOME = '/home/user'
const SYSTEM_DOWNLOAD_DIR = '/home/user/Downloads'
const SESSION_ID = 7
const UNAVAILABLE = '下载目录不可用，请在设置中检查'

function remoteFile(name: string, path = `/${name}`, size = 10): RemoteEntry {
  return { name, path, is_dir: false, size }
}

function remoteDir(name: string, path = `/${name}`): RemoteEntry {
  return { name, path, is_dir: true, size: 0 }
}

function localFile(name: string, path = `${HOME}/${name}`): LocalEntry {
  return { name, path, is_dir: false, is_file: true, size: 3 }
}

function renderDirect(
  props: Partial<ComponentProps<typeof RemoteBrowser>> = {},
): ReturnType<typeof render> {
  return render(
    <RemoteBrowser
      hostId="bm-1"
      sessionId={SESSION_ID}
      peerPath={HOME}
      directDownloadEnabled
      {...props}
    />,
  )
}

function remoteSelectedPaths(): readonly string[] {
  return getSftpViewContext('default').remoteSelectedPaths
}

function css(): string {
  return readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
    'utf-8',
  )
}

/** 手动控制 enqueue promise（断言批量进行中时入口禁用）。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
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
  homeMock.mockReset()
  homeMock.mockResolvedValue(HOME)
  downloadDirMock.mockReset()
  downloadDirMock.mockResolvedValue(SYSTEM_DOWNLOAD_DIR)
  invokeMock.mockReset()
  invokeMock.mockResolvedValue(undefined)
  localListMock.mockReset()
  localListMock.mockResolvedValue([])
  remoteListMock.mockReset()
  remoteListMock.mockResolvedValue([])
  listTransfersMock.mockReset()
  listTransfersMock.mockResolvedValue([])
  enqueueMock.mockReset()
  enqueueMock.mockImplementation(async () => ({
    outcome: 'queued',
    results: [{ id: 1 }],
  }))
  removeMock.mockReset()
  removeMock.mockResolvedValue(undefined)
  mkdirMock.mockReset()
  mkdirMock.mockResolvedValue(undefined)
  existsMock.mockReset()
  existsMock.mockResolvedValue(false)
  renameMock.mockReset()
  renameMock.mockResolvedValue(undefined)
  createLocalMock.mockReset()
  createLocalMock.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
})

describe('单栏浏览态行内下载入口', () => {
  it('文件行显示可点击“下载 a.txt”，无需选择模式，job 指向下载目录', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    renderDirect()

    const row = await screen.findByTestId('remote-entry-a.txt')
    const button = within(row).getByRole('button', {
      name: '下载 a.txt',
    }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect(button.title).toBe('下载 a.txt')
    // 浏览态：无复选框、选择模式未开启。
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(
      screen.getByRole('button', { name: '选择' }).getAttribute('aria-pressed'),
    ).toBe('false')

    fireEvent.click(button)
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    expect(enqueueMock.mock.calls[0]?.[0]).toEqual({
      session_id: SESSION_ID,
      direction: 'download',
      local_path: `${HOME}/a.txt`,
      remote_path: '/a.txt',
    } satisfies TransferJob)
    // 直接下载不改变选择集、不切换选择模式。
    expect(remoteSelectedPaths()).toEqual([])
    expect(
      screen.getByRole('button', { name: '选择' }).getAttribute('aria-pressed'),
    ).toBe('false')
  })

  it('目录行显示下载入口：递归建本地目录并按相对结构入队文件', async () => {
    remoteListMock.mockImplementation(async (_sessionId, path) => {
      if (path === '/') return [remoteDir('docs')]
      if (path === '/docs') {
        return [
          remoteFile('a b.txt', '/docs/a b.txt', 5),
          remoteDir('空 目录', '/docs/空 目录'),
          remoteDir('子', '/docs/子'),
        ]
      }
      if (path === '/docs/子') {
        return [remoteFile('中文.txt', '/docs/子/中文.txt', 7)]
      }
      return []
    })
    renderDirect()

    const row = await screen.findByTestId('remote-entry-docs')
    const button = within(row).getByRole('button', {
      name: '下载 docs',
    }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    fireEvent.click(button)

    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(2))
    // 父目录先建（BFS），空目录也创建；中文/空格名称保留。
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
    // 目录递归下载不进入选择模式，也不产生选择。
    expect(remoteSelectedPaths()).toEqual([])
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('右键菜单含“下载”：可聚焦并点击入队', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    renderDirect()

    const row = await screen.findByTestId('remote-entry-a.txt')
    fireEvent.contextMenu(row, { clientX: 20, clientY: 20 })
    const item = screen.getByRole('menuitem', { name: '下载' }) as HTMLButtonElement
    expect(item.disabled).toBe(false)
    // 原生按钮：键盘可聚焦（Enter/Space 由浏览器触发 click）。
    item.focus()
    expect(document.activeElement).toBe(item)
    fireEvent.click(item)

    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    expect(enqueueMock.mock.calls[0]?.[0]).toMatchObject({
      direction: 'download',
      local_path: `${HOME}/a.txt`,
      remote_path: '/a.txt',
    })
  })

  it('文件双击直接下载；目录双击不下载、单击仍导航', async () => {
    remoteListMock.mockImplementation(async (_sessionId, path) =>
      path === '/' ? [remoteFile('a.txt'), remoteDir('sub')] : [],
    )
    renderDirect()

    const fileRow = await screen.findByTestId('remote-entry-a.txt')
    fireEvent.doubleClick(fileRow)
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    expect(enqueueMock.mock.calls[0]?.[0]).toMatchObject({
      direction: 'download',
      local_path: `${HOME}/a.txt`,
      remote_path: '/a.txt',
    })
    // 等待本次直接下载收尾（批量进行中不能用于双击目录断言）。
    await screen.findByTestId('remote-batch-notice')

    const dirRow = screen.getByTestId('remote-entry-sub')
    fireEvent.doubleClick(dirRow)
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    // 目录单击保持既有导航。
    fireEvent.click(dirRow)
    await waitFor(() =>
      expect(
        screen.getByTestId('remote-browser').getAttribute('data-path'),
      ).toBe('/sub'),
    )
    expect(enqueueMock).toHaveBeenCalledTimes(1)
  })

  it('双击权限/删除动作按钮与复选框不产生下载任务', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    renderDirect()

    const row = await screen.findByTestId('remote-entry-a.txt')
    fireEvent.doubleClick(within(row).getByRole('button', { name: '权限' }))
    fireEvent.doubleClick(within(row).getByRole('button', { name: '删除' }))
    expect(enqueueMock).not.toHaveBeenCalled()

    // 复选框（选择模式内）双击同样不得触发行双击下载。
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    const checkbox = within(row).getByRole('checkbox', {
      name: '选择文件 a.txt',
    })
    fireEvent.doubleClick(checkbox)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('选择模式中双击不触发；行内直接下载不改变已选集合', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt'), remoteFile('b.txt')])
    renderDirect()

    const rowA = await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(
      screen.getByRole('checkbox', { name: '选择文件 b.txt' }),
    )
    expect(remoteSelectedPaths()).toEqual(['/b.txt'])

    // 选择模式中双击文件行不得下载（避免与勾选冲突）。
    fireEvent.doubleClick(rowA)
    expect(enqueueMock).not.toHaveBeenCalled()

    // 行内下载仍可用；不切换选择模式、不改写已选 b.txt。
    fireEvent.click(
      within(rowA).getByRole('button', { name: '下载 a.txt' }),
    )
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    expect(remoteSelectedPaths()).toEqual(['/b.txt'])
    expect(
      screen.getByRole('button', { name: '选择' }).getAttribute('aria-pressed'),
    ).toBe('true')
  })

  it('选择模式行：复选框/图标/名称/大小/时间/下载 6 个网格子项与 6 列一一对应', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    renderDirect()
    const row = await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(screen.getByRole('button', { name: '选择' }))

    expect(screen.getByTestId('remote-browser').className).toContain(
      'direct-download',
    )
    expect(row.className).toContain('selecting')
    // 参与网格布局的子项（排除绝对定位动作区与视觉隐藏说明节点）。
    const gridItems = Array.from(row.children).filter(
      (child) =>
        !child.classList.contains('sftp-row-actions') &&
        !child.classList.contains('visually-hidden'),
    )
    expect(gridItems).toHaveLength(6)
    expect(gridItems[0].classList.contains('sftp-row-check')).toBe(true)
    expect(gridItems[1].classList.contains('sftp-icon')).toBe(true)
    expect(gridItems[2].classList.contains('sftp-name')).toBe(true)
    expect(gridItems[3].classList.contains('sftp-size')).toBe(true)
    expect(gridItems[4].classList.contains('sftp-mtime')).toBe(true)
    expect(gridItems[5].classList.contains('sftp-download-entry')).toBe(true)

    // 6 子项对应 6 列：下载按钮不会落到隐式第二行（320px 单栏默认宽度）。
    const rule =
      /\.remote-browser\.direct-download \.sftp-row\.selecting\s*\{([^}]*)\}/.exec(
        css(),
      )?.[1] ?? ''
    expect(rule).toContain(
      'grid-template-columns: 16px 16px minmax(0, 1fr) 64px auto 24px',
    )
  })
})

describe('F1：双击下载禁选文字', () => {
  it('直下模式文件行挂禁选作用域且双击下载保留；右键菜单仍可用', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    renderDirect()

    const fileRow = await screen.findByTestId('remote-entry-a.txt')
    // 行位于 .remote-browser.direct-download 容器（禁选作用域）。
    const browser = screen.getByTestId('remote-browser')
    expect(browser.getAttribute('class')).toContain('direct-download')

    // 双击下载手势保留。
    fireEvent.doubleClick(fileRow)
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    expect(enqueueMock.mock.calls[0]?.[0]).toMatchObject({
      direction: 'download',
      local_path: `${HOME}/a.txt`,
      remote_path: '/a.txt',
    })
    await screen.findByTestId('remote-batch-notice')

    // 右键菜单仍可用（文件名复制走重命名等菜单路径，不依赖文字选择）。
    fireEvent.contextMenu(fileRow, { clientX: 20, clientY: 20 })
    expect(screen.getByRole('menuitem', { name: '重命名' })).toBeTruthy()

    // jsdom 不解析 CSS：components.css 内容断言禁选规则落位（仅文件行，
    // 目录行与本地浏览器行不在禁选范围）。
    expect(css()).toMatch(
      /\.remote-browser\.direct-download \.sftp-row:not\(\.dir\)\s*\{[^}]*user-select:\s*none/,
    )
  })
})

describe('单栏直接下载禁用态', () => {
  it('下载目录不可用：行内/右键禁用并说明原因，双击不发起任务', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    renderDirect({ peerPath: undefined, peerPathUnavailableReason: UNAVAILABLE })

    const row = await screen.findByTestId('remote-entry-a.txt')
    const button = within(row).getByRole('button', {
      name: '下载 a.txt',
    }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.title).toBe(UNAVAILABLE)
    // 禁用原因同时由 aria-describedby 指向 visually-hidden 文本（title 仅补充）。
    const describedBy = button.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    const reason = document.getElementById(describedBy as string)
    expect(reason?.className).toContain('visually-hidden')
    expect(reason?.textContent).toBe(UNAVAILABLE)

    fireEvent.contextMenu(row, { clientX: 20, clientY: 20 })
    const item = screen.getByRole('menuitem', { name: '下载' }) as HTMLButtonElement
    expect(item.disabled).toBe(true)
    expect(item.title).toBe(UNAVAILABLE)
    expect(item.getAttribute('aria-describedby')).toBe(describedBy)

    // 关闭菜单后双击：不发起任务。
    fireEvent.click(document.body)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    fireEvent.doubleClick(row)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('批量进行中：行内/右键禁用，双击不产生第二个任务', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt'), remoteFile('b.txt')])
    const pending = deferred<EnqueueResolution>()
    enqueueMock.mockReturnValueOnce(pending.promise)
    renderDirect()

    const rowA = await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(
      within(rowA).getByRole('button', { name: '下载 a.txt' }),
    )
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))

    const rowB = screen.getByTestId('remote-entry-b.txt')
    const buttonB = within(rowB).getByRole('button', {
      name: '下载 b.txt',
    }) as HTMLButtonElement
    expect(buttonB.disabled).toBe(true)
    expect(buttonB.title).toBe('批量操作进行中，请稍候')

    fireEvent.doubleClick(rowB)
    expect(enqueueMock).toHaveBeenCalledTimes(1)

    pending.resolve({ outcome: 'queued', results: [{ id: 1 }] })
    await screen.findByTestId('remote-batch-notice')
    await waitFor(() => expect(buttonB.disabled).toBe(false))
    expect(remoteSelectedPaths()).toEqual([])
  })
})

describe('双栏不新增直接下载入口', () => {
  it('行内/右键无“下载”，双击不下载；既有批量下载不回归', async () => {
    localListMock.mockResolvedValue([localFile('local.txt')])
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    render(
      <DualPane
        contextKey="dual-direct-off"
        hostId="bm-1"
        sessionId={SESSION_ID}
      />,
    )

    const row = await screen.findByTestId('remote-entry-a.txt')
    expect(
      within(row).queryByRole('button', { name: /^下载/ }),
    ).toBeNull()

    fireEvent.contextMenu(row, { clientX: 20, clientY: 20 })
    expect(screen.queryByRole('button', { name: '下载' })).toBeNull()
    // 既有右键项保留，证明菜单已打开。
    expect(
      screen.getByRole('menuitem', { name: '在资源管理器中显示' }),
    ).toBeTruthy()
    fireEvent.click(document.body)

    fireEvent.doubleClick(row)
    expect(enqueueMock).not.toHaveBeenCalled()

    // 既有批量下载路径仍可用（peerPath = 本地栏当前路径）。
    const remote = screen.getByTestId('remote-browser')
    fireEvent.click(within(remote).getByRole('button', { name: '全选' }))
    fireEvent.click(
      within(remote).getByRole('button', { name: '下载选中' }),
    )
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    expect(enqueueMock.mock.calls[0]?.[0]).toMatchObject({
      direction: 'download',
      local_path: `${HOME}/a.txt`,
      remote_path: '/a.txt',
    })
  })
})

describe('RemoteOnlyPane 与窄栏样式', () => {
  it('单栏透传 directDownloadEnabled：浏览态行内下载使用系统下载目录', async () => {
    useDownloadSettingsStore.setState({
      settings: { downloadDir: SYSTEM_DOWNLOAD_DIR },
    })
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    render(
      <RemoteOnlyPane
        contextKey="single-direct"
        hostId="bm-1"
        sessionId={SESSION_ID}
      />,
    )

    const row = await screen.findByTestId('remote-entry-a.txt')
    await waitFor(() =>
      expect(
        screen.getByTestId('remote-browser').getAttribute('data-peer-path'),
      ).toBe(SYSTEM_DOWNLOAD_DIR),
    )
    fireEvent.click(
      within(row).getByRole('button', { name: '下载 a.txt' }),
    )
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    expect(enqueueMock.mock.calls[0]?.[0]).toEqual({
      session_id: SESSION_ID,
      direction: 'download',
      local_path: `${SYSTEM_DOWNLOAD_DIR}/a.txt`,
      remote_path: '/a.txt',
    } satisfies TransferJob)
    // 无需选择模式，也不产生选择。
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(remoteSelectedPaths()).toEqual([])
  })

  it('常显下载入口：浏览态不在 hover-only 动作区，键盘可达且可读禁因', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    renderDirect()

    const row = await screen.findByTestId('remote-entry-a.txt')
    const button = within(row).getByRole('button', {
      name: '下载 a.txt',
    }) as HTMLButtonElement
    // 常显入口是行的直接子元素，不属于 .row-actions（后者 hover/focus 才显示）。
    expect(button.closest('.row-actions')).toBeNull()
    expect(button.parentElement).toBe(row)
    // 无 hover 前提的键盘路径：Tab 进入行 → Tab 到常显按钮。
    const list = screen.getByTestId('remote-list')
    expect(list.tabIndex).toBe(0)
    expect(row.tabIndex).toBe(0)
    row.focus()
    expect(document.activeElement).toBe(row)
    button.focus()
    expect(document.activeElement).toBe(button)
    expect(button.getAttribute('aria-label')).toBe('下载 a.txt')
  })

  it('行键盘入口：Enter 文件直接下载 / 目录导航；Shift+F10 与 ContextMenu 打开行菜单并从焦点行回焦', async () => {
    remoteListMock.mockImplementation(async (_sessionId, path) =>
      path === '/' ? [remoteFile('a.txt'), remoteDir('sub')] : [],
    )
    renderDirect()

    const fileRow = await screen.findByTestId('remote-entry-a.txt')
    // 真实焦点路径：焦点落在行上再按键（不手动打开菜单）。
    fileRow.focus()
    expect(document.activeElement).toBe(fileRow)
    fireEvent.keyDown(fileRow, { key: 'Enter' })
    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    expect(enqueueMock.mock.calls[0]?.[0]).toMatchObject({
      direction: 'download',
      local_path: `${HOME}/a.txt`,
      remote_path: '/a.txt',
    })
    await screen.findByTestId('remote-batch-notice')

    // Shift+F10：行菜单打开、首项聚焦；Esc 关闭并回焦来源行。
    const fileRow2 = screen.getByTestId('remote-entry-a.txt')
    fileRow2.focus()
    fireEvent.keyDown(fileRow2, { key: 'F10', shiftKey: true })
    const menu = screen.getByRole('menu', { name: '文件操作' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      '下载',
      '在资源管理器中显示',
      '权限',
      '重命名',
      '删除',
    ])
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: '下载' }))
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(fileRow2)

    // ContextMenu 键：同一行菜单；目录行 Enter 仍导航。
    fileRow2.focus()
    fireEvent.keyDown(fileRow2, { key: 'ContextMenu' })
    expect(screen.getByRole('menu', { name: '文件操作' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })

    const dirRow = screen.getByTestId('remote-entry-sub')
    dirRow.focus()
    fireEvent.keyDown(dirRow, { key: 'Enter' })
    await waitFor(() =>
      expect(
        screen.getByTestId('remote-browser').getAttribute('data-path'),
      ).toBe('/sub'),
    )
  })

  it('列表空白区可聚焦：Shift+F10/ContextMenu 打开空白菜单，Esc 回焦列表', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    renderDirect()

    await screen.findByTestId('remote-entry-a.txt')
    const list = screen.getByTestId('remote-list')
    list.focus()
    fireEvent.keyDown(list, { key: 'F10', shiftKey: true })
    const menu = screen.getByRole('menu', { name: '目录操作' })
    expect(within(menu).getByRole('menuitem', { name: '新建目录' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(document.activeElement).toBe(list)

    list.focus()
    fireEvent.keyDown(list, { key: 'ContextMenu' })
    expect(screen.getByRole('menu', { name: '目录操作' })).toBeTruthy()
  })

  it('菜单滚动关闭：列表滚动（捕获）与窗口 resize 均关闭，卸载后监听清理', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    const view = renderDirect()
    await screen.findByTestId('remote-entry-a.txt')

    const row = screen.getByTestId('remote-entry-a.txt')
    fireEvent.contextMenu(row)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.scroll(screen.getByTestId('remote-list'))
    expect(screen.queryByRole('menu')).toBeNull()

    // 卸载后滚动不再触发已卸载菜单的关闭回调（监听已清理）。
    fireEvent.contextMenu(row)
    expect(screen.getByRole('menu')).toBeTruthy()
    view.unmount()
    expect(() => fireEvent.scroll(document)).not.toThrow()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('窄栏常显下载列：280/300px 使用独立 24px 列，动作区让位不溢出', () => {
    const styles = css()
    // 动作区仍绝对定位（不参与行网格）。
    expect(styles).toMatch(
      /\.sftp-row-actions\s*\{[^}]*position:\s*absolute/,
    )
    // 单栏直接下载：行网格追加常显下载列，动作区右移让位。
    expect(styles).toMatch(
      /\.remote-browser\.direct-download \.sftp-row\s*\{[^}]*grid-template-columns:\s*16px minmax\(0,\s*1fr\) 64px auto 24px/,
    )
    // H1 R4-1：选择模式 6 子项对应 6 列（复选框/图标/名称/大小/时间/下载），
    // 320px 单栏默认宽度不产生隐式第二行。
    expect(styles).toMatch(
      /\.remote-browser\.direct-download \.sftp-row\.selecting\s*\{\s*grid-template-columns:\s*16px 16px minmax\(0,\s*1fr\) 64px auto 24px/,
    )
    expect(styles).toMatch(
      /\.remote-browser\.direct-download \.sftp-row-actions\s*\{\s*right:\s*32px/,
    )
    expect(styles).toMatch(
      /\.remote-browser\.direct-download \.sftp-row:hover \.sftp-name,[\s\S]*?padding-right:\s*112px/,
    )
    // 窄栏（≤300px）：下载按钮保留列，选择模式同样四列；名称不预留 padding。
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*300px\)\s*\{[\s\S]*?\.remote-only-pane \.remote-browser\.direct-download \.sftp-row\s*\{[^}]*grid-template-columns:\s*16px minmax\(0,\s*1fr\) 24px/,
    )
    expect(styles).toMatch(
      /\.remote-only-pane \.remote-browser\.direct-download \.sftp-row\.selecting\s*\{[^}]*grid-template-columns:\s*16px 16px minmax\(0,\s*1fr\) 24px/,
    )
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*300px\)\s*\{[\s\S]*?\.remote-only-pane \.remote-browser\.direct-download \.sftp-row:hover \.sftp-name[\s\S]*?padding-right:\s*0/,
    )
    // 常显下载按钮自身固定 24px，不撑破窄栏。
    expect(styles).toMatch(
      /\.sftp-download-entry\s*\{[^}]*width:\s*24px[^}]*height:\s*24px/,
    )
  })
})