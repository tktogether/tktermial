//! F5 Task 5b：侧栏远端单栏（TDD）。
//!
//! - 主窗 SftpPanel ready 只渲染远端单栏（无本地栏/双栏），远端列表占满；
//!   单栏外层是 `file-pane` 容器，280px 面板下沿用行降级规则，不横向溢出；
//! - 下载目录：系统目录/自定义目录有效时作为 peerPath（local_path 正确）；
//!   探测失败或无法解析时下载禁用 + 应用内 notice + 打开设置，不改设置/
//!   不创建目录；设置变化重新探测，旧异步结果丢弃；
//! - 系统拖入：单栏落点上传到当前远端路径；栏外/空路径显示既有 notice，
//!   不自动传输；不启动内部 Pointer 拖拽（无本地栏）；
//! - RemoteBrowser internalDragEnabled=false 不产生拖拽载荷/body class；
//!   默认 true 行为不回归；peerPathUnavailableReason 作为下载禁用说明；
//! - SftpContent layout 缺省 dual（popout 双栏回归），remote 单栏。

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
import { downloadDir, homeDir } from '@tauri-apps/api/path'
import SftpPanel from '../SftpPanel'
import SftpContent from '../SftpContent'
import RemoteBrowser from '../RemoteBrowser'
import { useWorkspace, type PaneInit } from '../../../stores/workspace'
import { useTransferStore } from '../transferStore'
import { useDownloadSettingsStore } from '../../settings/downloadSettings'
import { useSftpViewContextStore } from '../sftpViewContext'
import type {
  LocalEntry,
  LocalProbeEntry,
  RemoteEntry,
  TransferJob,
} from '../transferApi'
import '../../../i18n'

const dragDropState = vi.hoisted(() => ({
  handler: null as ((event: { payload: unknown }) => void) | null,
  registrations: 0,
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  homeDir: vi.fn(),
  downloadDir: vi.fn(),
}))
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (handler: (event: { payload: unknown }) => void) => {
      dragDropState.handler = handler
      dragDropState.registrations += 1
      return () => {
        dragDropState.handler = null
      }
    },
  }),
}))

const invokeMock = vi.mocked(invoke)
const homeMock = vi.mocked(homeDir)
const downloadDirMock = vi.mocked(downloadDir)

const HOME = '/home/user'
const SYSTEM_DOWNLOAD_DIR = '/home/user/Downloads'
const SESSION_ID = 7
const SSH_KIND: PaneInit['kind'] = { Ssh: { bookmark_id: 'bm-1' } }
const WIDTH_KEY = 'tk-sftppanel-width'

type DragPayload =
  | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
  | { type: 'leave' }

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type ProbeBehavior = 'ok' | Error | Deferred<void>

let remoteListings: Record<string, RemoteEntry[]> = {}
let localListings: Record<string, LocalEntry[]> = {}
let probes = new Map<string, LocalProbeEntry | Error>()
let writableBehaviors = new Map<string, ProbeBehavior>()
let transferJobs: TransferJob[] = []
let localCreateCalls: string[] = []
let nextId = 100
let dropElement: Element | null = null

function remoteFile(name: string, parent = '/', size = 10): RemoteEntry {
  return {
    name,
    path: parent === '/' ? `/${name}` : `${parent}/${name}`,
    is_dir: false,
    size,
  }
}

function remoteDir(name: string, parent = '/'): RemoteEntry {
  return {
    name,
    path: parent === '/' ? `/${name}` : `${parent}/${name}`,
    is_dir: true,
    size: 0,
  }
}

function openEstablishedTab(
  title = 'web-01',
  sessionId = String(SESSION_ID),
): { tabId: string; paneId: string } {
  const ws = useWorkspace.getState()
  const { tabId, paneId } = ws.openTab({
    title,
    hostPort: '10.0.0.1:22',
    authLabel: '口令',
    bookmarkId: 'bm-1',
    kind: SSH_KIND,
  })
  ws.setPaneSession(tabId, paneId, sessionId)
  return { tabId, paneId }
}

function renderPanel(onOpenSettings?: () => void) {
  const { tabId, paneId } = openEstablishedTab()
  const view = render(
    <SftpPanel
      tabId={tabId}
      activePaneId={paneId}
      onOpenSettings={onOpenSettings}
    />,
  )
  fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true })
  return view
}

function emit(payload: DragPayload): void {
  act(() => {
    dragDropState.handler?.({ payload })
  })
}

async function waitForRemoteEntry(name: string): Promise<HTMLElement> {
  return screen.findByTestId(`remote-entry-${name}`)
}

function downloadButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: '下载选中' }) as HTMLButtonElement
}

async function selectAllAndDownload(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: '全选' }))
  fireEvent.click(downloadButton())
}

function remoteBrowser(): HTMLElement {
  return screen.getByTestId('remote-browser')
}

function css(): string {
  return readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
    'utf-8',
  )
}

beforeEach(() => {
  window.localStorage.clear()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useSftpViewContextStore.getState().reset()
  useTransferStore.setState({
    items: [],
    activeHostSessions: {},
    pendingProgress: {},
    pendingDone: {},
    retiredIds: [],
    busyIds: [],
  })
  useDownloadSettingsStore.setState({ settings: { downloadDir: null } })
  dragDropState.handler = null
  dragDropState.registrations = 0
  remoteListings = {
    '/': [remoteFile('a.txt', '/', 12)],
  }
  localListings = { [HOME]: [] }
  probes = new Map()
  writableBehaviors = new Map()
  transferJobs = []
  localCreateCalls = []
  nextId = 100
  dropElement = null
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: () => dropElement,
  })
  Object.defineProperty(window, 'devicePixelRatio', {
    configurable: true,
    value: 1,
  })
  homeMock.mockReset()
  homeMock.mockResolvedValue(HOME)
  downloadDirMock.mockReset()
  downloadDirMock.mockResolvedValue(SYSTEM_DOWNLOAD_DIR)
  invokeMock.mockReset()
  invokeMock.mockImplementation(
    async (command: string, args?: unknown): Promise<unknown> => {
      const params = (args ?? {}) as Record<string, unknown>
      if (command === 'remote_list') {
        return remoteListings[String(params.path)] ?? []
      }
      if (command === 'local_list_dir') {
        return {
          entries: localListings[String(params.path)] ?? [],
          partial: false,
          skippedCount: 0,
        }
      }
      if (command === 'transfer_list') return []
      if (command === 'transfer_add') {
        const jobs = (params.jobs ?? []) as TransferJob[]
        transferJobs.push(...jobs)
        return jobs.map(() => ({ id: nextId++ }))
      }
      if (command === 'local_probe_entry') {
        const value = probes.get(String(params.path))
        if (value instanceof Error) throw value
        if (value === undefined) throw new Error('not-found')
        return value
      }
      if (command === 'local_check_writable_dir') {
        const behavior = writableBehaviors.get(String(params.path))
        if (behavior instanceof Error) throw behavior
        if (behavior !== undefined && behavior !== 'ok') {
          await behavior.promise
        }
        return undefined
      }
      if (command === 'local_create_dir') {
        localCreateCalls.push(String(params.path))
        return undefined
      }
      throw new Error(`unexpected command: ${command}`)
    },
  )
})

afterEach(() => {
  cleanup()
  delete (document as { elementFromPoint?: unknown }).elementFromPoint
})

describe('侧栏远端单栏（SftpPanel）', () => {
  it('ready 只渲染远端单栏：无本地栏/双栏，远端占满，280px 仍为 file-pane 容器', async () => {
    window.localStorage.setItem(WIDTH_KEY, '280')
    renderPanel()
    await waitForRemoteEntry('a.txt')

    const pane = screen.getByTestId('remote-only-pane')
    expect(pane.getAttribute('data-side')).toBe('remote')
    expect(within(pane).getByTestId('remote-browser')).toBeTruthy()
    expect(screen.queryByTestId('dual-pane')).toBeNull()
    expect(screen.queryByTestId('local-browser')).toBeNull()
    expect(screen.queryByTestId('dual-pane-local')).toBeNull()
    // 侧栏宽度仍走 Task 5a 的 280–640 clamp；单栏占满内容区。
    expect(screen.getByTestId('sftp-panel').style.width).toBe('280px')
    await waitFor(() => {
      expect(remoteBrowser().getAttribute('data-peer-path')).toBe(
        SYSTEM_DOWNLOAD_DIR,
      )
    })
    // 系统拖入只在单栏挂载时订阅一次（SftpContent ready 不重复绑定）。
    expect(dragDropState.registrations).toBe(1)

    // 280px 单栏也是 file-pane 容器；≤300px 的单栏专用行降级仅作用于
    // .remote-only-pane，不改变 popout 双栏的 260px 阈值。
    const styles = css()
    expect(styles).toMatch(
      /\.remote-only-pane\s*\{[^}]*container-type:\s*inline-size/,
    )
    expect(styles).toMatch(
      /\.remote-only-pane\s*\{[^}]*container-name:\s*file-pane/,
    )
    // 既有双栏规则保留。
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*260px\)\s*\{/,
    )
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*300px\)\s*\{[\s\S]*?\.remote-only-pane\s+\.sftp-row\s*\{[^}]*grid-template-columns:\s*16px minmax\(0,\s*1fr\)/,
    )
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*300px\)\s*\{[\s\S]*?\.remote-only-pane\s+\.sftp-row\.selecting\s*\{[^}]*grid-template-columns:\s*16px 16px minmax\(0,\s*1fr\)/,
    )
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*300px\)\s*\{[\s\S]*?\.remote-only-pane\s+\.sftp-size,\s*\.remote-only-pane\s+\.sftp-mtime,\s*\.remote-only-pane\s+\.sftp-perms\s*\{[^}]*display:\s*none/,
    )
  })

  it('系统拖入单栏：落到当前远端路径上传；栏外提示；不启动内部拖拽', async () => {
    remoteListings = {
      '/': [remoteDir('sub'), remoteFile('root.txt')],
      '/sub': [remoteFile('b.txt', '/sub')],
    }
    renderPanel()
    await waitForRemoteEntry('sub')
    fireEvent.click(screen.getByTestId('remote-entry-sub'))
    await waitForRemoteEntry('b.txt')
    await waitFor(() => expect(dragDropState.handler).not.toBeNull())

    probes.set(
      '/tmp/dropped/x.txt',
      { name: 'x.txt', path: '/tmp/dropped/x.txt', is_dir: false, is_file: true, size: 5, is_symlink: false },
    )
    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'enter', paths: ['/tmp/dropped/x.txt'], position: { x: 10, y: 10 } })
    expect(
      screen.getByTestId('remote-only-pane').getAttribute('data-drag-over'),
    ).toBe('1')

    emit({ type: 'drop', paths: ['/tmp/dropped/x.txt'], position: { x: 10, y: 10 } })
    await waitFor(() => expect(transferJobs).toHaveLength(1))
    expect(transferJobs[0]).toMatchObject({
      session_id: SESSION_ID,
      direction: 'upload',
      local_path: '/tmp/dropped/x.txt',
      remote_path: '/sub/x.txt',
    })
    expect(
      screen.getByTestId('remote-only-pane').getAttribute('data-drag-over'),
    ).toBe('0')

    // 空路径：既有提示，不探测/不传输（上传后列表正在刷新，用栏容器作落点）。
    dropElement = screen.getByTestId('remote-only-pane')
    emit({ type: 'drop', paths: [], position: { x: 1, y: 1 } })
    await waitFor(() =>
      expect(screen.getByTestId('system-drop-notice').textContent).toContain(
        '未检测到可上传的文件路径',
      ),
    )
    expect(transferJobs).toHaveLength(1)

    // 栏外落点：提示且不传输。
    dropElement = null
    emit({ type: 'drop', paths: ['/tmp/dropped/x.txt'], position: { x: 1, y: 1 } })
    const notice = await screen.findByTestId('system-drop-notice')
    expect(notice.textContent).toContain('未拖到远端文件栏')
    expect(transferJobs).toHaveLength(1)

    // 单栏没有本地源：文件行按下 + 移动不产生内部拖拽状态。
    const row = screen.getByTestId('remote-entry-b.txt')
    fireEvent.pointerDown(row, {
      button: 0,
      pointerId: 9,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 9,
      clientX: 20,
      clientY: 20,
    })
    expect(document.body.classList.contains('tk-pointer-drag')).toBe(false)
    fireEvent.pointerUp(window, { pointerId: 9, clientX: 20, clientY: 20 })
    expect(screen.queryByTestId('remote-drop-notice')).toBeNull()
  })
})

describe('侧栏下载目录', () => {
  it('系统下载目录有效：peerPath=解析路径，下载 local_path 正确', async () => {
    renderPanel()
    await waitForRemoteEntry('a.txt')
    await waitFor(() => {
      expect(remoteBrowser().getAttribute('data-peer-path')).toBe(
        SYSTEM_DOWNLOAD_DIR,
      )
    })
    expect(invokeMock).toHaveBeenCalledWith('local_check_writable_dir', {
      path: SYSTEM_DOWNLOAD_DIR,
    })
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(downloadButton().disabled).toBe(false)
    fireEvent.click(downloadButton())
    await waitFor(() => expect(transferJobs).toHaveLength(1))
    expect(transferJobs[0]).toEqual({
      session_id: SESSION_ID,
      direction: 'download',
      local_path: `${SYSTEM_DOWNLOAD_DIR}/a.txt`,
      remote_path: '/a.txt',
    })
  })

  it('自定义目录有效：使用自定义目录，不解析系统目录', async () => {
    useDownloadSettingsStore.setState({
      settings: { downloadDir: 'D:\\下载 目录' },
    })
    renderPanel()
    await waitForRemoteEntry('a.txt')
    await waitFor(() => {
      expect(remoteBrowser().getAttribute('data-peer-path')).toBe(
        'D:\\下载 目录',
      )
    })
    expect(downloadDirMock).not.toHaveBeenCalled()
    expect(invokeMock).toHaveBeenCalledWith('local_check_writable_dir', {
      path: 'D:\\下载 目录',
    })

    await selectAllAndDownload()
    await waitFor(() => expect(transferJobs).toHaveLength(1))
    expect(transferJobs[0].local_path).toBe('D:\\下载 目录\\a.txt')
  })

  it('探测失败：下载禁用、notice + 打开设置，不改设置/不创建目录', async () => {
    writableBehaviors.set(SYSTEM_DOWNLOAD_DIR, new Error('not-writable'))
    const onOpenSettings = vi.fn()
    renderPanel(onOpenSettings)
    await waitForRemoteEntry('a.txt')

    const notice = await screen.findByTestId('download-dir-notice')
    expect(notice.textContent).toContain('下载目录不可用，请在设置中检查')
    expect(remoteBrowser().getAttribute('data-peer-path')).toBe('')
    expect(downloadButton().disabled).toBe(true)
    expect(downloadButton().title).toContain('下载目录不可用，请在设置中检查')

    fireEvent.click(within(notice).getByRole('button', { name: '打开设置' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)

    // 不静默改系统目录、不创建目录、不自动下载。
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
    expect(localCreateCalls).toHaveLength(0)
    expect(transferJobs).toHaveLength(0)
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'local_create_dir'),
    ).toBe(false)
  })

  it('系统目录无法解析：下载禁用并提示，不发起可写探测', async () => {
    downloadDirMock.mockRejectedValueOnce(new Error('path-unavailable'))
    renderPanel()
    await waitForRemoteEntry('a.txt')

    expect(await screen.findByTestId('download-dir-notice')).toBeTruthy()
    expect(downloadButton().disabled).toBe(true)
    expect(
      invokeMock.mock.calls.some(
        ([command]) => command === 'local_check_writable_dir',
      ),
    ).toBe(false)
  })

  it('校验中：下载禁用但不报错；探测成功后恢复可用', async () => {
    const probe = deferred()
    writableBehaviors.set(SYSTEM_DOWNLOAD_DIR, probe)
    renderPanel()
    await waitForRemoteEntry('a.txt')

    await waitFor(() =>
      expect(
        invokeMock.mock.calls.some(
          ([command]) => command === 'local_check_writable_dir',
        ),
      ).toBe(true),
    )
    expect(screen.queryByTestId('download-dir-notice')).toBeNull()
    expect(downloadButton().disabled).toBe(true)
    expect(downloadButton().title).toContain('正在检查下载目录')

    await act(async () => {
      probe.resolve()
      await probe.promise
    })
    await waitFor(() => {
      expect(remoteBrowser().getAttribute('data-peer-path')).toBe(
        SYSTEM_DOWNLOAD_DIR,
      )
    })
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(downloadButton().disabled).toBe(false)
  })

  it('设置变化重新探测：旧异步结果不覆盖新目录、不弹旧失败', async () => {
    const probeA = deferred()
    const probeB = deferred()
    writableBehaviors.set('D:\\a', probeA)
    writableBehaviors.set('D:\\b', probeB)
    useDownloadSettingsStore.setState({ settings: { downloadDir: 'D:\\a' } })
    renderPanel()
    await waitForRemoteEntry('a.txt')
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('local_check_writable_dir', {
        path: 'D:\\a',
      }),
    )

    act(() => {
      useDownloadSettingsStore.getState().setDownloadDir('D:\\b')
    })
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('local_check_writable_dir', {
        path: 'D:\\b',
      }),
    )
    await act(async () => {
      probeB.resolve()
      await probeB.promise
    })
    await waitFor(() => {
      expect(remoteBrowser().getAttribute('data-peer-path')).toBe('D:\\b')
    })

    // 旧目录（A）后到的失败必须丢弃：不覆盖新值、不显示错误条。
    await act(async () => {
      probeA.reject(new Error('not-writable'))
      await probeA.promise.catch(() => {})
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(remoteBrowser().getAttribute('data-peer-path')).toBe('D:\\b')
    expect(screen.queryByTestId('download-dir-notice')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(downloadButton().disabled).toBe(false)
  })
})

describe('RemoteBrowser 单栏拖拽与下载说明', () => {
  it('internalDragEnabled=false：pointerdown 不产生拖拽载荷/body class', async () => {
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} internalDragEnabled={false} />)
    await waitForRemoteEntry('a.txt')

    fireEvent.pointerDown(screen.getByTestId('remote-entry-a.txt'), {
      button: 0,
      pointerId: 3,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 3,
      clientX: 20,
      clientY: 20,
    })
    expect(document.body.classList.contains('tk-pointer-drag')).toBe(false)
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 20, clientY: 20 })
  })

  it('internalDragEnabled 缺省 true：越过阈值仍进入内部拖拽', async () => {
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await waitForRemoteEntry('a.txt')

    fireEvent.pointerDown(screen.getByTestId('remote-entry-a.txt'), {
      button: 0,
      pointerId: 4,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 4,
      clientX: 20,
      clientY: 20,
    })
    expect(document.body.classList.contains('tk-pointer-drag')).toBe(true)
    fireEvent.pointerUp(window, { pointerId: 4, clientX: 20, clientY: 20 })
    expect(document.body.classList.contains('tk-pointer-drag')).toBe(false)
  })

  it('peerPathUnavailableReason 作为下载禁用说明', async () => {
    render(
      <RemoteBrowser
        hostId="bm-1"
        sessionId={SESSION_ID}
        peerPathUnavailableReason="下载目录不可用，请在设置中检查"
      />,
    )
    await waitForRemoteEntry('a.txt')
    fireEvent.click(screen.getByRole('button', { name: '全选' }))

    const button = downloadButton()
    expect(button.disabled).toBe(true)
    expect(button.title).toBe('下载目录不可用，请在设置中检查')
    expect(button.getAttribute('aria-describedby')).not.toBeNull()
  })
})

describe('SftpContent layout', () => {
  it('缺省 dual：保留本地/远端双栏；layout=remote 只渲染远端单栏', async () => {
    remoteListings = { '/': [remoteFile('a.txt')] }
    const dual = render(
      <SftpContent
        contextKey="layout-dual"
        hostId="bm-1"
        sessionId={SESSION_ID}
        phase="ready"
      />,
    )
    await waitForRemoteEntry('a.txt')
    expect(screen.getByTestId('dual-pane')).toBeTruthy()
    expect(screen.getByTestId('local-browser')).toBeTruthy()
    expect(screen.queryByTestId('remote-only-pane')).toBeNull()
    dual.unmount()

    render(
      <SftpContent
        contextKey="layout-remote"
        hostId="bm-1"
        sessionId={SESSION_ID}
        phase="ready"
        layout="remote"
      />,
    )
    await waitForRemoteEntry('a.txt')
    expect(screen.getByTestId('remote-only-pane')).toBeTruthy()
    expect(screen.queryByTestId('dual-pane')).toBeNull()
    expect(screen.queryByTestId('local-browser')).toBeNull()
  })
})