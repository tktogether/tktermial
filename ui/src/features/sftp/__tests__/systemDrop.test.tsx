//! 系统资源管理器拖入组件测试（F5 Task 3，TDD）：
//!
//! - 窗口拖放事件（mock `getCurrentWebview().onDragDropEvent`）：
//!   enter/over/leave 驱动远端栏高亮；空 paths 不亮；
//! - drop 落点：远端栏 → `local_probe_entry` 复核后上传到当前远端路径或
//!   目录行路径；本地栏/栏外/空路径/相对路径/无效会话 → 明确 notice 且
//!   不发生任何 transfer_add；
//! - 物理坐标按 devicePixelRatio 转 CSS 后调用 `elementFromPoint`；
//! - 目录递归：父目录先建、空目录建、链接类跳过；冲突 applyAll 复用 F4
//!   批量语义（同一批次只询问一次）；
//! - 非 ready 阶段（本机/协商中/断开）：SftpContent 自身提示，不自动传输。

import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { homeDir } from '@tauri-apps/api/path'
import DualPane from '../DualPane'
import SftpContent from '../SftpContent'
import { useSftpViewContextStore } from '../sftpViewContext'
import { useTransferStore } from '../transferStore'
import type {
  ConflictHandler,
  LocalEntry,
  LocalProbeEntry,
  TransferJob,
} from '../transferApi'
import '../../../i18n'

const dragDropState = vi.hoisted(() => ({
  handler: null as ((event: { payload: unknown }) => void) | null,
}))

vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (handler: (event: { payload: unknown }) => void) => {
      dragDropState.handler = handler
      return () => {
        dragDropState.handler = null
      }
    },
  }),
}))

const homeMock = vi.mocked(homeDir)
const invokeMock = vi.mocked(invoke)

const HOME = '/home/user'
const SESSION_ID = 7
const DROP_FILE = '/tmp/dropped/a.txt'
const DROP_DIR = '/tmp/dropped/folder'

const remoteEntries = [
  { name: 'archive', path: '/archive', is_dir: true, size: 0 },
  { name: 'remote.txt', path: '/remote.txt', is_dir: false, size: 34 },
]

type Payload =
  | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
  | { type: 'leave' }

let probes = new Map<string, LocalProbeEntry | Error>()
let listings = new Map<string, LocalEntry[]>()
let dropElement: Element | null = null
const elementFromPoint = vi.fn((_x: number, _y: number): Element | null => dropElement)
let nextId = 100
let addResponses: Array<Array<Record<string, unknown>> | Error> = []
/** transfer_add 闸门（batchBusy 用例：首个入队挂起时触发第二次拖入）。 */
let transferGate: Promise<void> | null = null
/** remote_stat_exists 已存在的远端目录（目录已存在用例）。 */
let existingPaths = new Set<string>()
/** local_list_dir 需要抛错的路径（递归失败详情用例）。 */
let listFailures = new Set<string>()

function probeFile(name: string, path: string, size = 5): LocalProbeEntry {
  return { name, path, is_dir: false, is_file: true, size, is_symlink: false }
}

function probeDir(name: string, path: string): LocalProbeEntry {
  return { name, path, is_dir: true, is_file: false, size: 0, is_symlink: false }
}

function localEntry(
  name: string,
  path: string,
  isDir: boolean,
  size = 0,
  isSymlink = false,
  isFile = !isDir,
): LocalEntry {
  return { name, path, is_dir: isDir, is_file: isFile, size, is_symlink: isSymlink }
}

beforeEach(() => {
  vi.clearAllMocks()
  useSftpViewContextStore.getState().reset()
  useTransferStore.setState({ items: [] })
  dragDropState.handler = null
  probes = new Map()
  listings = new Map()
  listings.set(HOME, [
    localEntry('local.txt', `${HOME}/local.txt`, false, 12),
  ])
  dropElement = null
  nextId = 100
  addResponses = []
  transferGate = null
  existingPaths = new Set()
  listFailures = new Set()
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: elementFromPoint,
  })
  Object.defineProperty(window, 'devicePixelRatio', {
    configurable: true,
    value: 1,
  })
  homeMock.mockResolvedValue(HOME)
  invokeMock.mockImplementation(
    async (command: string, args?: unknown) => {
      const params = (args ?? {}) as Record<string, unknown>
      if (command === 'remote_list') return remoteEntries
      if (command === 'local_list_dir') {
        const path = String(params.path)
        if (listFailures.has(path)) throw new Error('permission denied')
        return { entries: listings.get(path) ?? [], partial: false, skippedCount: 0 }
      }
      if (command === 'local_probe_entry') {
        const value = probes.get(String(params.path))
        if (value instanceof Error) throw value
        if (value === undefined) throw new Error('not-found')
        return value
      }
      if (command === 'remote_stat_exists') {
        return existingPaths.has(String(params.remotePath))
      }
      if (command === 'remote_mkdir') return undefined
      if (command === 'transfer_list') return []
      if (command === 'transfer_add') {
        if (transferGate !== null) await transferGate
        const next = addResponses.shift()
        if (next instanceof Error) throw next
        return next ?? [{ id: nextId++ }]
      }
      throw new Error(`unexpected command: ${command}`)
    },
  )
})

const ORIGINAL_TRACK_ENQUEUED = useTransferStore.getState().trackEnqueued

afterEach(() => {
  cleanup()
  delete (document as { elementFromPoint?: unknown }).elementFromPoint
  Object.defineProperty(window, 'devicePixelRatio', {
    configurable: true,
    value: 1,
  })
  useTransferStore.setState({ trackEnqueued: ORIGINAL_TRACK_ENQUEUED })
})

function emit(payload: Payload): void {
  act(() => {
    dragDropState.handler?.({ payload })
  })
}

function transferCalls(): Array<{ jobs: TransferJob[] }> {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'transfer_add')
    .map(([, args]) => args as { jobs: TransferJob[] })
}

function mkdirCalls(): string[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'remote_mkdir')
    .map(([, args]) => String((args as { remotePath?: unknown }).remotePath))
}

async function renderPane(options: {
  sessionId?: number
  onConflict?: ConflictHandler
} = {}): Promise<void> {
  render(
    <DualPane
      hostId="bm-1"
      sessionId={options.sessionId ?? SESSION_ID}
      onConflict={options.onConflict}
    />,
  )
  await screen.findByTestId('local-entry-local.txt')
  await screen.findByTestId('remote-entry-remote.txt')
  await waitFor(() => expect(dragDropState.handler).not.toBeNull())
}

describe('高亮（enter/over/leave）', () => {
  it('落点为远端栏时高亮；over 保持；leave 归零；落点为本地/空 paths 不亮', async () => {
    await renderPane()
    const remoteSide = screen.getByTestId('dual-pane-remote')
    const localSide = screen.getByTestId('dual-pane-local')

    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'enter', paths: [DROP_FILE], position: { x: 10, y: 10 } })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('1')
    expect(localSide.getAttribute('data-drag-over')).toBe('0')

    dropElement = screen.getByTestId('local-list')
    emit({ type: 'over', position: { x: 20, y: 20 } })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('0')

    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'over', position: { x: 30, y: 30 } })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('1')

    emit({ type: 'leave' })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('0')

    emit({ type: 'enter', paths: [], position: { x: 10, y: 10 } })
    expect(remoteSide.getAttribute('data-drag-over')).toBe('0')
  })
})

describe('远端落点 = 上传', () => {
  it('拖到空白：上传到当前远端路径，并显示批次结果', async () => {
    probes.set(DROP_FILE, probeFile('a.txt', DROP_FILE))
    await renderPane()
    dropElement = screen.getByTestId('remote-list')

    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 10, y: 10 } })

    await waitFor(() => expect(transferCalls()).toHaveLength(1))
    expect(transferCalls()[0].jobs[0]).toEqual({
      session_id: SESSION_ID,
      direction: 'upload',
      local_path: DROP_FILE,
      remote_path: '/a.txt',
    })
    expect(invokeMock).toHaveBeenCalledWith('local_probe_entry', { path: DROP_FILE })
    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.textContent).toContain('批量上传')
    expect(screen.getByTestId('dual-pane-remote').getAttribute('data-drag-over')).toBe('0')
  })

  it('拖到目录行：系统拖入仍使用当前远端路径（R1 I1，不按目录行）', async () => {
    probes.set(DROP_FILE, probeFile('a.txt', DROP_FILE))
    await renderPane()
    dropElement = screen.getByTestId('remote-entry-archive')

    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 10, y: 10 } })
    await waitFor(() => expect(transferCalls()).toHaveLength(1))
    expect(transferCalls()[0].jobs[0].remote_path).toBe('/a.txt')
  })

  it('物理坐标按 devicePixelRatio 转 CSS 后命中落点', async () => {
    probes.set(DROP_FILE, probeFile('a.txt', DROP_FILE))
    Object.defineProperty(window, 'devicePixelRatio', {
      configurable: true,
      value: 2,
    })
    await renderPane()
    dropElement = screen.getByTestId('remote-list')

    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 200, y: 120 } })
    await waitFor(() => expect(transferCalls()).toHaveLength(1))
    expect(elementFromPoint).toHaveBeenLastCalledWith(100, 60)
  })

  it('重复路径去重，只入队一次', async () => {
    probes.set(DROP_FILE, probeFile('a.txt', DROP_FILE))
    await renderPane()
    dropElement = screen.getByTestId('remote-list')

    emit({ type: 'drop', paths: [DROP_FILE, DROP_FILE], position: { x: 1, y: 1 } })
    await waitFor(() => expect(transferCalls()).toHaveLength(1))
  })
})

describe('非远端落点/无效输入 = 明确提示且不传输', () => {
  it('本地栏：提示不会自动传输', async () => {
    await renderPane()
    dropElement = screen.getByTestId('local-list')
    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('system-drop-notice')
    expect(notice.textContent).toContain('外部文件拖到本地栏不会自动传输')
    expect(transferCalls()).toHaveLength(0)
    expect(invokeMock).not.toHaveBeenCalledWith('local_probe_entry', expect.anything())
  })

  it('栏外空白：提示未拖到远端文件栏', async () => {
    await renderPane()
    dropElement = null
    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('system-drop-notice')
    expect(notice.textContent).toContain('未拖到远端文件栏')
    expect(transferCalls()).toHaveLength(0)
  })

  it.each([
    ['空 paths', []],
    ['相对路径', ['relative.txt']],
    ['空字符串', ['']],
  ])('%s：提示未检测到可上传路径', async (_label, paths) => {
    await renderPane()
    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'drop', paths, position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('system-drop-notice')
    expect(notice.textContent).toContain('未检测到可上传的文件路径')
    expect(invokeMock).not.toHaveBeenCalledWith('local_probe_entry', expect.anything())
  })

  it('无效会话（sessionId=0）：提示且不探测/不入队', async () => {
    await renderPane({ sessionId: 0 })
    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('system-drop-notice')
    expect(notice.textContent).toContain('会话不可用')
    expect(invokeMock).not.toHaveBeenCalledWith('local_probe_entry', expect.anything())
    expect(transferCalls()).toHaveLength(0)
  })
})

describe('目录递归与安全', () => {
  it('父目录先建、空目录建、链接类跳过；文件按相对结构入队', async () => {
    probes.set(DROP_DIR, probeDir('folder', DROP_DIR))
    listings.set(DROP_DIR, [
      localEntry('sub', `${DROP_DIR}/sub`, true),
      localEntry('x.txt', `${DROP_DIR}/x.txt`, false, 3),
      localEntry('link', `${DROP_DIR}/link`, false, 0, true),
    ])
    listings.set(`${DROP_DIR}/sub`, [
      localEntry('y.txt', `${DROP_DIR}/sub/y.txt`, false, 4),
    ])
    await renderPane()
    dropElement = screen.getByTestId('remote-entry-archive')

    emit({ type: 'drop', paths: [DROP_DIR], position: { x: 1, y: 1 } })

    await waitFor(() => expect(transferCalls()).toHaveLength(2))
    await waitFor(() => expect(mkdirCalls()).toHaveLength(2))
    // R1 I1：即使落点是目录行，系统拖入仍以当前远端路径 `/` 为目标。
    expect(mkdirCalls()).toEqual(['/folder', '/folder/sub'])
    const remotePaths = transferCalls()
      .map((call) => call.jobs[0].remote_path)
      .sort()
    expect(remotePaths).toEqual([
      '/folder/sub/y.txt',
      '/folder/x.txt',
    ])
    // 链接类条目（is_symlink=true）不跟随、不传输。
    expect(remotePaths.some((path) => path.includes('/link'))).toBe(false)
    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.getAttribute('title')).toContain('符号链接 1')
  })

  it('空目录：只创建目标目录，无文件入队', async () => {
    probes.set(DROP_DIR, probeDir('folder', DROP_DIR))
    listings.set(DROP_DIR, [])
    await renderPane()
    dropElement = screen.getByTestId('remote-list')

    emit({ type: 'drop', paths: [DROP_DIR], position: { x: 1, y: 1 } })

    await waitFor(() => expect(mkdirCalls()).toEqual(['/folder']))
    expect(transferCalls()).toHaveLength(0)
    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.textContent).toContain('批量上传')
  })

  it('根条目为链接（is_symlink）：跳过且不计入入队/建目录', async () => {
    probes.set(DROP_DIR, {
      name: 'folder',
      path: DROP_DIR,
      is_dir: true,
      is_file: false,
      size: 0,
      is_symlink: true,
    })
    await renderPane()
    dropElement = screen.getByTestId('remote-list')

    emit({ type: 'drop', paths: [DROP_DIR], position: { x: 1, y: 1 } })

    await screen.findByTestId('remote-batch-notice')
    expect(mkdirCalls()).toHaveLength(0)
    expect(transferCalls()).toHaveLength(0)
  })

  it('不存在的路径/探测失败：计入失败，不入队', async () => {
    probes.set(DROP_FILE, new Error('not-found'))
    await renderPane()
    dropElement = screen.getByTestId('remote-list')

    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.textContent).toContain('失败 1')
    expect(transferCalls()).toHaveLength(0)
  })
})

describe('冲突与 applyAll', () => {
  it('同一批次勾选 applyAll 后，后续冲突不再询问', async () => {
    const second = '/tmp/dropped/b.txt'
    probes.set(DROP_FILE, probeFile('a.txt', DROP_FILE))
    probes.set(second, probeFile('b.txt', second))
    // A：冲突 → 用户选择 rename+applyAll → 入队；B：冲突 → 直接复用。
    addResponses = [
      [{ conflict: true, rename_candidate: 'a (1).txt' }],
      [{ id: 1 }],
      [{ conflict: true, rename_candidate: 'b (1).txt' }],
      [{ id: 2 }],
    ]
    const onConflict = vi.fn<ConflictHandler>(async () => ({
      strategy: 'rename',
      applyToAll: true,
    }))
    await renderPane({ onConflict })
    dropElement = screen.getByTestId('remote-list')

    emit({ type: 'drop', paths: [DROP_FILE, second], position: { x: 1, y: 1 } })

    await waitFor(() => expect(transferCalls()).toHaveLength(4))
    expect(onConflict).toHaveBeenCalledTimes(1)
    expect(transferCalls()[1].jobs[0].conflict).toBe('rename')
    expect(transferCalls()[3].jobs[0].conflict).toBe('rename')
    expect(useTransferStore.getState().items).toHaveLength(2)
  })
})

describe('系统拖入边界（R1 I3/I4/I5）', () => {
  it('批量进行中再次拖入：提示忙，第二次不入队', async () => {
    const second = '/tmp/dropped/b.txt'
    probes.set(DROP_FILE, probeFile('a.txt', DROP_FILE))
    probes.set(second, probeFile('b.txt', second))
    let release!: () => void
    transferGate = new Promise<void>((resolve) => {
      release = resolve
    })
    await renderPane()
    dropElement = screen.getByTestId('remote-list')

    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })
    await waitFor(() =>
      expect(invokeMock.mock.calls.some(([command]) => command === 'transfer_add')).toBe(
        true,
      ),
    )
    // 首个入队挂起（batchBusy=true）：第二次拖入必须提示且不探测/不入队。
    emit({ type: 'drop', paths: [second], position: { x: 1, y: 1 } })
    const notice = await screen.findByTestId('remote-drop-notice')
    expect(notice.textContent).toContain('批量操作进行中')

    release()
    await waitFor(() => expect(transferCalls()).toHaveLength(1))
  })

  it('首次拖入完成后再次拖入可继续（finally 复位 batchBusy）', async () => {
    const second = '/tmp/dropped/b.txt'
    probes.set(DROP_FILE, probeFile('a.txt', DROP_FILE))
    probes.set(second, probeFile('b.txt', second))
    await renderPane()
    dropElement = screen.getByTestId('remote-list')

    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })
    await waitFor(() => expect(transferCalls()).toHaveLength(1))
    await screen.findByTestId('remote-batch-notice')

    emit({ type: 'drop', paths: [second], position: { x: 1, y: 1 } })
    await waitFor(() => expect(transferCalls()).toHaveLength(2))
  })

  it('未预期异常：提示失败、尝试补登记、finally 复位 busy（R2 Minor 3/6）', async () => {
    probes.set(DROP_FILE, probeFile('a.txt', DROP_FILE))
    const track = vi.fn().mockRejectedValue(new Error('track failed'))
    useTransferStore.setState({ trackEnqueued: track as never })
    await renderPane()
    dropElement = screen.getByTestId('remote-list')

    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })
    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.textContent).toContain('系统拖入处理失败')
    // 成功路径登记一次失败 → catch 补登记一次（两次尝试）。
    await waitFor(() => expect(track).toHaveBeenCalledTimes(2))

    // busy 已复位：第二次拖入会继续探测而不是提示“批量操作进行中”。
    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.filter(([command]) => command === 'local_probe_entry'),
      ).toHaveLength(2),
    )
    expect(screen.queryByTestId('remote-drop-notice')).toBeNull()
  })

  it('探测名称不安全：跳过且不入队', async () => {
    probes.set(DROP_FILE, {
      name: 'bad/name.txt',
      path: DROP_FILE,
      is_dir: false,
      is_file: true,
      size: 1,
      is_symlink: false,
    })
    await renderPane()
    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.getAttribute('title')).toContain('名称不安全')
    expect(transferCalls()).toHaveLength(0)
  })

  it('特殊文件（unsupported-file-type）：跳过并计入特殊文件', async () => {
    probes.set(DROP_FILE, new Error('unsupported-file-type'))
    await renderPane()
    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('remote-batch-notice')
    const detail = notice.getAttribute('title') ?? ''
    expect(detail).toContain('不支持的文件类型')
    expect(detail).toContain('跳过特殊文件 1')
    expect(transferCalls()).toHaveLength(0)
  })

  it('探测返回非目录且非普通文件（防御）：跳过', async () => {
    probes.set(DROP_FILE, {
      name: 'device',
      path: DROP_FILE,
      is_dir: false,
      is_file: false,
      size: 0,
      is_symlink: false,
    })
    await renderPane()
    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.getAttribute('title')).toContain('跳过特殊文件 1')
    expect(transferCalls()).toHaveLength(0)
  })

  it('目录遍历中的特殊文件（is_file=false）：跳过并计数，普通文件入队', async () => {
    probes.set(DROP_DIR, probeDir('folder', DROP_DIR))
    listings.set(DROP_DIR, [
      localEntry('fifo', `${DROP_DIR}/fifo`, false, 0, false, false),
      localEntry('ok.txt', `${DROP_DIR}/ok.txt`, false, 1),
    ])
    await renderPane()
    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'drop', paths: [DROP_DIR], position: { x: 1, y: 1 } })

    await waitFor(() => expect(transferCalls()).toHaveLength(1))
    expect(transferCalls()[0].jobs[0].remote_path).toBe('/folder/ok.txt')
    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.getAttribute('title')).toContain('跳过特殊文件 1')
  })

  it('远端目录已存在：不重复 mkdir，文件仍入队', async () => {
    probes.set(DROP_DIR, probeDir('folder', DROP_DIR))
    listings.set(DROP_DIR, [localEntry('ok.txt', `${DROP_DIR}/ok.txt`, false, 1)])
    existingPaths = new Set(['/folder'])
    await renderPane()
    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'drop', paths: [DROP_DIR], position: { x: 1, y: 1 } })

    await waitFor(() => expect(transferCalls()).toHaveLength(1))
    expect(mkdirCalls()).toHaveLength(0)
  })

  it('递归失败详情使用相对路径，不写本地绝对前缀', async () => {
    probes.set(DROP_DIR, probeDir('folder', DROP_DIR))
    listings.set(DROP_DIR, [localEntry('sub', `${DROP_DIR}/sub`, true)])
    listFailures = new Set([`${DROP_DIR}/sub`])
    await renderPane()
    dropElement = screen.getByTestId('remote-list')
    emit({ type: 'drop', paths: [DROP_DIR], position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('remote-batch-notice')
    const detail = notice.getAttribute('title') ?? ''
    expect(detail).toContain('sub: permission denied')
    expect(detail).not.toContain(DROP_DIR)
  })
})

describe('未就绪阶段（SftpContent）', () => {
  it('本机会话：外部拖入提示不处理', async () => {
    render(
      <SftpContent
        contextKey="tab-1:pane-1"
        hostId={null}
        sessionId={null}
        phase="local"
      />,
    )
    await waitFor(() => expect(dragDropState.handler).not.toBeNull())

    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('system-drop-notice')
    expect(notice.textContent).toContain('本机会话不提供文件栏')
    expect(invokeMock).not.toHaveBeenCalledWith('local_probe_entry', expect.anything())
  })

  it('协商中：提示会话不可用', async () => {
    render(
      <SftpContent
        contextKey="tab-1:pane-1"
        hostId="bm-1"
        sessionId={null}
        phase="pending"
      />,
    )
    await waitFor(() => expect(dragDropState.handler).not.toBeNull())

    emit({ type: 'drop', paths: [DROP_FILE], position: { x: 1, y: 1 } })

    const notice = await screen.findByTestId('system-drop-notice')
    expect(notice.textContent).toContain('会话不可用')
    expect(transferCalls()).toHaveLength(0)
  })
})