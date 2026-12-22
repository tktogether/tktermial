//! 本地浏览器 / 双栏测试（M2a Task 8/T15，TDD）：
//!
//! - 本地列表：`homeDir()` 起始路径 + `local_list_dir` 拉取；行 = 图标 +
//!   名称（单行 ellipsis + title 全名）+ 大小（目录占位）+ 修改时间
//!   （缺失 `—`，与远端同列样式）；
//! - 排序（Task 15）：默认名称升序（大小写不敏感自然序，目录与文件混排）；
//!   名称/修改时间升降序控件可访问，mtime 缺失固定末尾；两侧状态独立；
//!   导航/刷新保留排序状态；
//! - 导航：点击目录进入、`..` 返回上级、根路径上级按钮禁用；
//! - 状态：loading 骨架、empty（此目录为空）、error（分类 i18n 原因 +
//!   原始错误 title + 重试）；`homeDir()` 失败显示可重试错误且不静默空列表；
//! - 拖拽源（Task 9 / F5 Task 3）：行不再使用 HTML5 draggable，内部拖拽为
//!   Pointer Events；目录拖动越过阈值提示不支持；
//! - DualPane：左本地右远端固定 50/50 结构，两侧 `data-drag-over` 钩子
//!   由内部拖拽/系统拖入状态驱动。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { homeDir } from '@tauri-apps/api/path'
import DualPane from '../DualPane'
import LocalBrowser from '../LocalBrowser'
import {
  listLocalDirectory,
  listLocalDirectoryWithPartial,
  listLocalRoots,
  listRemoteDirectory,
  type LocalEntry,
} from '../transferApi'
import { deleteLocalParts, protectedPartPaths, scanLocalParts } from '../partCleanup'
import { useSftpViewContextStore } from '../sftpViewContext'
import UpdateDialog from '../../update/UpdateDialog'
import { useUpdateStore } from '../../update/updateStore'
import { ALERT_DIALOG_OPEN_EVENT } from '../../../components/alertDialogStack'
import { QUICK_COMMAND_PALETTE_OPEN_EVENT } from '../../../components/quickCommandPaletteGuard'
import '../../../i18n'

const hoistedMocks = vi.hoisted(() => {
  const listLocalDirectory = vi.fn()
  return {
    listLocalDirectory,
    listLocalDirectoryWithPartial: vi.fn(async (path: string) => ({
      entries: await listLocalDirectory(path),
      partial: false,
      skippedCount: 0,
    })),
  }
})

vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn() }))
vi.mock('../transferApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../transferApi')>()
  return {
    ...actual,
    listLocalDirectory: hoistedMocks.listLocalDirectory,
    listLocalDirectoryWithPartial: hoistedMocks.listLocalDirectoryWithPartial,
    listLocalRoots: vi.fn(),
    listRemoteDirectory: vi.fn(),
  }
})
vi.mock('../partCleanup', () => ({
  PART_DELETE_BATCH_LIMIT: 2000,
  scanLocalParts: vi.fn(),
  deleteLocalParts: vi.fn(),
  scanRemoteParts: vi.fn(),
  deleteRemoteParts: vi.fn(),
  protectedPartPaths: vi.fn(),
}))

const homeMock = vi.mocked(homeDir)
const localListMock = vi.mocked(listLocalDirectory)
const localListPartialMock = vi.mocked(listLocalDirectoryWithPartial)
const localRootsMock = vi.mocked(listLocalRoots)
const remoteListMock = vi.mocked(listRemoteDirectory)
const scanPartsMock = vi.mocked(scanLocalParts)
const deletePartsMock = vi.mocked(deleteLocalParts)
const protectedPathsMock = vi.mocked(protectedPartPaths)

const HOME = '/home/user'

function dirEntry(
  name: string,
  path = `${HOME}/${name}`,
  size = 0,
  mtimeSecs?: number,
): LocalEntry {
  return {
    name,
    path,
    is_dir: true,
    is_file: false,
    size,
    ...(mtimeSecs === undefined ? {} : { mtime_secs: mtimeSecs }),
  }
}

function fileEntry(
  name: string,
  size: number,
  path = `${HOME}/${name}`,
  mtimeSecs?: number,
): LocalEntry {
  return {
    name,
    path,
    is_dir: false,
    is_file: true,
    size,
    ...(mtimeSecs === undefined ? {} : { mtime_secs: mtimeSecs }),
  }
}

function renderLocal() {
  return render(<LocalBrowser sessionId={7} />)
}

function pathInput(): HTMLInputElement {
  return screen.getByTestId('local-path-input') as HTMLInputElement
}

/** 聚焦路径输入、写入值并按 Enter（F5 Task 0 的提交路径）。 */
function submitLocalPath(value: string): void {
  const input = pathInput()
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

function rootButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: '选择盘符（此电脑）' }) as HTMLButtonElement
}

function rowOf(name: string): HTMLElement {
  return screen.getByTestId(`local-entry-${name}`)
}

function css(): string {
  return readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
    'utf-8',
  )
}

/** 面包屑纯文本（排除工具栏 `..` 按钮；用于直接断言分隔符不重复）。 */
function breadcrumbText(): string {
  const nav = screen.getByRole('navigation', { name: '本地路径' })
  return Array.from(nav.children)
    .filter((node) => !node.classList.contains('sftp-parent'))
    .map((node) => node.textContent ?? '')
    .join('')
}

/** 手动控制 promise 的 resolve/reject（晚到响应丢弃断言用）。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  // 视图上下文为模块级内存状态：测试间复位，避免默认 contextKey 串用。
  useSftpViewContextStore.getState().reset()
  homeMock.mockReset()
  homeMock.mockResolvedValue(HOME)
  localListMock.mockReset()
  localListMock.mockResolvedValue([])
  localListPartialMock.mockReset()
  localListPartialMock.mockImplementation(async (path: string) => ({
    entries: await localListMock(path),
    partial: false,
    skippedCount: 0,
  }))
  localRootsMock.mockReset()
  localRootsMock.mockResolvedValue([
    { name: 'C:', path: 'C:\\' },
    { name: 'D:', path: 'D:\\' },
  ])
  remoteListMock.mockReset()
  remoteListMock.mockResolvedValue([])
  scanPartsMock.mockReset()
  scanPartsMock.mockResolvedValue([])
  deletePartsMock.mockReset()
  deletePartsMock.mockResolvedValue({ deleted: [], failed: [] })
  protectedPathsMock.mockReset()
  protectedPathsMock.mockReturnValue([])
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  act(() => {
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
  })
})

describe('本地列表渲染（默认名称升序，目录与文件混排）', () => {
  it('自然名称升序渲染；名称 ellipsis + title 全名；文件大小格式化、目录占位；修改时间列', async () => {
    localListMock.mockResolvedValueOnce([
      dirEntry('docs'),
      fileEntry('zeta.txt', 1536),
      fileEntry('alpha.txt', 1024),
    ])
    renderLocal()

    // 起始读 homeDir，再按该路径拉取目录。
    expect(screen.getByTestId('local-loading')).toBeTruthy()
    expect(await screen.findByTestId('local-entry-docs')).toBeTruthy()
    expect(homeMock).toHaveBeenCalledTimes(1)
    expect(localListMock).toHaveBeenCalledWith(HOME)

    // 后端目录置顶顺序被前端名称升序取代：alpha.txt < docs < zeta.txt。
    const rows = Array.from(screen.getByTestId('local-list').querySelectorAll('.sftp-row'))
    expect(rows.map((row) => row.querySelector('.sftp-name')?.textContent)).toEqual([
      'alpha.txt',
      'docs',
      'zeta.txt',
    ])
    expect(rows[0].getAttribute('data-is-dir')).toBe('0')
    expect(rows[1].getAttribute('data-is-dir')).toBe('1')

    // 显示完整优先：名称单行 ellipsis 由名称元素承载 title 全名。
    expect(rows[1].querySelector('.sftp-name')?.getAttribute('title')).toBe('docs')
    expect(rows[2].querySelector('.sftp-name')?.getAttribute('title')).toBe('zeta.txt')
    // 大小：文件格式化，目录以占位符呈现。
    expect(rows[1].querySelector('.sftp-size')?.textContent).toBe('—')
    expect(rows[2].querySelector('.sftp-size')?.textContent).toBe('1.5 KB')
    expect(rows[0].querySelector('.sftp-size')?.textContent).toBe('1 KB')
    // 修改时间列与远端同一样式；缺失显示占位符。
    expect(rows[0].querySelector('.sftp-mtime')?.textContent).toBe('—')
    expect(rows[1].querySelector('.sftp-mtime')?.textContent).toBe('—')
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
  })

  it('修改时间列：有值按本地完整日期格式化，目录同样显示 mtime', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 22, 12, 0, 0))
    const mtime = new Date(2026, 10, 22, 9, 5, 0).getTime() / 1000
    localListMock.mockResolvedValueOnce([
      fileEntry('a.txt', 10, `${HOME}/a.txt`, mtime),
      dirEntry('docs', `${HOME}/docs`, 0, mtime),
    ])
    renderLocal()

    await screen.findByTestId('local-entry-a.txt')
    const rows = Array.from(screen.getByTestId('local-list').querySelectorAll('.sftp-row'))
    expect(rows.map((row) => row.querySelector('.sftp-mtime')?.textContent)).toEqual([
      '11-22 09:05',
      '11-22 09:05',
    ])
  })

  it('链接类条目（symlink/junction）显示可见标识与不参与传输 title', async () => {
    localListMock.mockResolvedValueOnce([
      {
        ...dirEntry('link-dir'),
        is_symlink: true,
      },
      {
        ...fileEntry('link.txt', 7),
        is_symlink: true,
      },
    ])
    renderLocal()

    const dirRow = await screen.findByTestId('local-entry-link-dir')
    expect(dirRow.textContent).toContain('链接目录')
    expect(
      dirRow.querySelector('.sftp-name')?.getAttribute('title'),
    ).toBe('链接目录（不参与传输）：link-dir')
    expect(
      dirRow.querySelector('.sftp-link-badge')?.getAttribute('title'),
    ).toBe('链接目录（不参与传输）：link-dir')

    const fileRow = screen.getByTestId('local-entry-link.txt')
    expect(fileRow.textContent).toContain('链接')
    expect(
      fileRow.querySelector('.sftp-name')?.getAttribute('title'),
    ).toBe('符号链接（不参与传输）：link.txt')
    // 名称仍由内部文本节点承担 ellipsis，标识固定可见。
    expect(
      fileRow.querySelector('.sftp-name-text')?.textContent,
    ).toBe('link.txt')
  })
})

describe('排序控件（本地侧：名称/修改时间，独立状态）', () => {
  const SORT_ENTRIES: LocalEntry[] = [
    dirEntry('zeta', `${HOME}/zeta`, 0, 300),
    fileEntry('file10.txt', 10, `${HOME}/file10.txt`, 200),
    fileEntry('file2.txt', 20, `${HOME}/file2.txt`, 100),
    fileEntry('Alpha.txt', 30, `${HOME}/Alpha.txt`, 100),
    fileEntry('Missing.txt', 40, `${HOME}/Missing.txt`),
    fileEntry('zMissing.txt', 50, `${HOME}/zMissing.txt`),
  ]

  function names(): string[] {
    return Array.from(screen.getByTestId('local-list').querySelectorAll('.sftp-row')).map(
      (row) => row.querySelector('.sftp-name')?.textContent ?? '',
    )
  }

  function sortButton(key: 'name' | 'mtime'): HTMLElement {
    return screen.getByTestId(`local-sort-${key}`)
  }

  it('默认名称升序（自然序、大小写不敏感、文件夹参与）；控件可见并标注升序', async () => {
    localListMock.mockResolvedValueOnce(SORT_ENTRIES)
    renderLocal()
    await screen.findByTestId('local-entry-Alpha.txt')

    expect(names()).toEqual([
      'Alpha.txt',
      'file2.txt',
      'file10.txt',
      'Missing.txt',
      'zeta',
      'zMissing.txt',
    ])
    const nameButton = sortButton('name')
    const mtimeButton = sortButton('mtime')
    expect(nameButton.getAttribute('aria-pressed')).toBe('true')
    expect(mtimeButton.getAttribute('aria-pressed')).toBe('false')
    expect(nameButton.getAttribute('aria-label')).toContain('名称')
    expect(nameButton.getAttribute('aria-label')).toContain('升序')
    expect(nameButton.textContent).toContain('↑')
    // 文件夹与文件不分组：目录 zeta 按名称排在中部而非置顶。
    expect(rowOf('zeta').getAttribute('data-is-dir')).toBe('1')
  })

  it('名称降序；切换修改时间后按 mtime 升降序（同值名称次级、缺失固定末尾）', async () => {
    localListMock.mockResolvedValue(SORT_ENTRIES)
    renderLocal()
    await screen.findByTestId('local-entry-Alpha.txt')

    fireEvent.click(sortButton('name'))
    expect(names()).toEqual([
      'zMissing.txt',
      'zeta',
      'Missing.txt',
      'file10.txt',
      'file2.txt',
      'Alpha.txt',
    ])
    expect(sortButton('name').getAttribute('aria-pressed')).toBe('true')
    expect(sortButton('name').getAttribute('aria-label')).toContain('降序')
    expect(sortButton('name').textContent).toContain('↓')

    // 切换排序键默认升序：Alpha/file2 同为 mtime=100，按名称升序；
    // 两个缺失 mtime 的条目固定末尾且彼此按名称升序。
    fireEvent.click(sortButton('mtime'))
    expect(names()).toEqual([
      'Alpha.txt',
      'file2.txt',
      'file10.txt',
      'zeta',
      'Missing.txt',
      'zMissing.txt',
    ])
    expect(sortButton('mtime').getAttribute('aria-pressed')).toBe('true')
    expect(sortButton('name').getAttribute('aria-pressed')).toBe('false')
    expect(sortButton('mtime').getAttribute('aria-label')).toContain('修改时间')
    expect(sortButton('mtime').getAttribute('aria-label')).toContain('升序')
    expect(sortButton('mtime').textContent).toContain('↑')

    // 再点同一键：降序；缺失 mtime 仍固定末尾，不随方向反转。
    fireEvent.click(sortButton('mtime'))
    expect(names()).toEqual([
      'zeta',
      'file10.txt',
      'Alpha.txt',
      'file2.txt',
      'Missing.txt',
      'zMissing.txt',
    ])
    expect(sortButton('mtime').getAttribute('aria-label')).toContain('降序')
    expect(sortButton('mtime').textContent).toContain('↓')
  })

  it('导航进入子目录后保留排序状态并重新应用', async () => {
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) {
        return [
          dirEntry('sub', `${HOME}/sub`, 0, 10),
          fileEntry('a.txt', 1, `${HOME}/a.txt`, 20),
          fileEntry('b.txt', 1, `${HOME}/b.txt`, 30),
        ]
      }
      if (path === `${HOME}/sub`) {
        return [
          fileEntry('y.txt', 1, `${HOME}/sub/y.txt`, 40),
          fileEntry('z.txt', 1, `${HOME}/sub/z.txt`, 50),
        ]
      }
      return []
    })
    renderLocal()
    await screen.findByTestId('local-entry-sub')

    fireEvent.click(sortButton('mtime'))
    fireEvent.click(sortButton('mtime'))
    expect(names()).toEqual(['b.txt', 'a.txt', 'sub'])

    fireEvent.click(rowOf('sub'))
    await screen.findByTestId('local-entry-z.txt')
    expect(names()).toEqual(['z.txt', 'y.txt'])
    expect(sortButton('mtime').getAttribute('aria-pressed')).toBe('true')
    expect(sortButton('mtime').getAttribute('aria-label')).toContain('降序')
  })

  it('双栏两侧排序状态独立：本地切 mtime 不影响远端名称升序', async () => {
    localListMock.mockResolvedValueOnce([
      fileEntry('a.txt', 1, `${HOME}/a.txt`, 2),
      fileEntry('b.txt', 1, `${HOME}/b.txt`, 1),
    ])
    remoteListMock.mockResolvedValueOnce([
      { name: 'x.txt', path: '/x.txt', is_dir: false, size: 1, mtime: 2 },
      { name: 'y.txt', path: '/y.txt', is_dir: false, size: 1, mtime: 1 },
    ])
    render(<DualPane hostId="bm-1" sessionId={7} />)
    await screen.findByTestId('local-entry-a.txt')
    await screen.findByTestId('remote-entry-x.txt')

    const localSide = screen.getByTestId('dual-pane-local')
    const remoteSide = screen.getByTestId('dual-pane-remote')
    fireEvent.click(within(localSide).getByTestId('local-sort-mtime'))

    const localNames = Array.from(
      within(localSide).getByTestId('local-list').querySelectorAll('.sftp-row'),
    ).map((row) => row.querySelector('.sftp-name')?.textContent)
    const remoteNames = Array.from(
      within(remoteSide).getByTestId('remote-list').querySelectorAll('.sftp-row'),
    ).map((row) => row.querySelector('.sftp-name')?.textContent)
    // 本地 mtime 升序：b(1) < a(2)；远端仍为名称升序 x < y。
    expect(localNames).toEqual(['b.txt', 'a.txt'])
    expect(remoteNames).toEqual(['x.txt', 'y.txt'])
    expect(
      within(localSide).getByTestId('local-sort-mtime').getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      within(remoteSide).getByTestId('remote-sort-name').getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      within(remoteSide).getByTestId('remote-sort-mtime').getAttribute('aria-pressed'),
    ).toBe('false')
  })
})

describe('加载 / 空 / 错误状态', () => {
  it('空目录显示 i18n 空态与当前路径', async () => {
    renderLocal()
    await screen.findByTestId('local-empty')
    expect(screen.getByText('此目录为空')).toBeTruthy()
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
    expect(breadcrumbText()).toBe(HOME)
    expect(screen.queryByTestId('local-loading')).toBeNull()
  })

  it('目录读取失败：i18n 原因 + 原始错误 title；重试重新拉取并恢复列表', async () => {
    localListMock.mockRejectedValueOnce(new Error('access denied'))
    localListMock.mockResolvedValueOnce([dirEntry('docs')])
    renderLocal()

    const errorBox = await screen.findByTestId('local-error')
    expect(within(errorBox).getByText('本地目录读取失败：access denied')).toBeTruthy()
    expect(errorBox.querySelector('.sftp-error-text')?.getAttribute('title')).toBe('access denied')

    fireEvent.click(within(errorBox).getByRole('button', { name: '重试' }))
    expect(await screen.findByTestId('local-entry-docs')).toBeTruthy()
    expect(screen.queryByTestId('local-error')).toBeNull()
    expect(localListMock).toHaveBeenCalledTimes(2)
    expect(localListMock.mock.calls).toEqual([[HOME], [HOME]])
  })

  it('homeDir 失败：显示可重试错误，不静默空列表；重试成功后进入目录', async () => {
    homeMock.mockRejectedValueOnce(new Error('home unavailable'))
    renderLocal()

    const errorBox = await screen.findByTestId('local-error')
    expect(
      within(errorBox).getByText('无法确定用户主目录：home unavailable'),
    ).toBeTruthy()
    expect(errorBox.querySelector('.sftp-error-text')?.getAttribute('title')).toBe(
      'home unavailable',
    )
    // 失败不得被当作空目录。
    expect(screen.queryByTestId('local-empty')).toBeNull()
    expect(localListMock).not.toHaveBeenCalled()

    localListMock.mockResolvedValueOnce([dirEntry('docs')])
    fireEvent.click(within(errorBox).getByRole('button', { name: '重试' }))
    expect(await screen.findByTestId('local-entry-docs')).toBeTruthy()
    expect(homeMock).toHaveBeenCalledTimes(2)
    expect(localListMock).toHaveBeenCalledWith(HOME)
  })
})

describe('路径导航（点击进入 / 返回上级 / 根不可再上）', () => {
  it('进入目录才拉取；.. 返回上级；根路径上级按钮禁用；面包屑逐级可点', async () => {
    const listings: Record<string, LocalEntry[]> = {
      [HOME]: [dirEntry('docs')],
      '/home/user/docs': [dirEntry('notes', '/home/user/docs/notes')],
      '/home': [],
      '/': [],
    }
    localListMock.mockImplementation(async (path) => listings[path] ?? [])
    renderLocal()

    await screen.findByTestId('local-entry-docs')
    expect(localListMock).toHaveBeenCalledTimes(1)

    fireEvent.click(rowOf('docs'))
    await screen.findByTestId('local-entry-notes')
    expect(localListMock.mock.calls).toEqual([[HOME], ['/home/user/docs']])

    // 面包屑：根 / 与路径段（home、user）逐级可点；点击 user 回到 HOME。
    const nav = screen.getByRole('navigation', { name: '本地路径' })
    expect(within(nav).getByRole('button', { name: '/' })).toBeTruthy()
    expect(within(nav).getByRole('button', { name: 'home' })).toBeTruthy()
    expect(within(nav).getByRole('button', { name: 'user' })).toBeTruthy()
    // POSIX 面包屑文本：根已含 `/`，段间只渲染一个分隔符（评审 I1）。
    expect(breadcrumbText()).toBe('/home/user/docs')
    const seps = nav.querySelectorAll('.sftp-crumb-sep')
    expect(Array.from(seps).map((sep) => sep.textContent)).toEqual(['/', '/'])
    // 当前段/根 aria-current 正确（评审 M6 的 POSIX 基线）。
    expect(
      within(nav).getByRole('button', { name: 'docs' }).getAttribute('aria-current'),
    ).toBe('page')
    expect(
      within(nav).getByRole('button', { name: 'user' }).getAttribute('aria-current'),
    ).toBeNull()
    expect(within(nav).getByRole('button', { name: '/' }).getAttribute('aria-current')).toBeNull()
    fireEvent.click(within(nav).getByRole('button', { name: 'user' }))
    await screen.findByTestId('local-entry-docs')
    expect(localListMock.mock.calls.at(-1)).toEqual([HOME])

    // .. 上级：/home/user/docs → /home/user。
    fireEvent.click(rowOf('docs'))
    await screen.findByTestId('local-entry-notes')
    fireEvent.click(within(nav).getByRole('button', { name: '上级目录' }))
    await screen.findByTestId('local-entry-docs')
    expect(localListMock.mock.calls.at(-1)).toEqual([HOME])

    // 连续上两级到根 `/`；根处上级按钮禁用。
    fireEvent.click(within(nav).getByRole('button', { name: '上级目录' }))
    await waitFor(() => expect(localListMock.mock.calls.at(-1)).toEqual(['/home']))
    fireEvent.click(within(nav).getByRole('button', { name: '上级目录' }))
    await waitFor(() => expect(localListMock.mock.calls.at(-1)).toEqual(['/']))
    expect(
      (within(nav).getByRole('button', { name: '上级目录' }) as HTMLButtonElement).disabled,
    ).toBe(true)

    // 根处不再显示路径段（仅根按钮）。
    expect(within(nav).queryByRole('button', { name: 'home' })).toBeNull()
  })
})

describe('Windows 路径导航与尾分隔符（评审 I2 / M6）', () => {
  it('盘符根 C:\\：上级禁用、面包屑文本与 aria-current', async () => {
    homeMock.mockResolvedValue('C:\\')
    renderLocal()

    await screen.findByTestId('local-empty')
    expect(localListMock).toHaveBeenCalledWith('C:\\')
    expect(breadcrumbText()).toBe('C:\\')
    const nav = screen.getByRole('navigation', { name: '本地路径' })
    expect(
      within(nav).getByRole('button', { name: 'C:\\' }).getAttribute('aria-current'),
    ).toBe('page')
    expect(
      (within(nav).getByRole('button', { name: '上级目录' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('盘符根 C:/（尾分隔符归一化）：C:/Users/ → C:/Users，上级回到 C:/ 并禁用', async () => {
    homeMock.mockResolvedValue('C:/Users/')
    localListMock.mockImplementation(async (path) => {
      if (path === 'C:/Users') {
        return [{ name: 'Docs', path: 'C:/Users/Docs', is_dir: true, size: 0 }]
      }
      return []
    })
    renderLocal()

    await screen.findByTestId('local-entry-Docs')
    // 尾分隔符在发起请求前已裁剪。
    expect(localListMock).toHaveBeenCalledWith('C:/Users')
    expect(breadcrumbText()).toBe('C:/Users')
    const nav = screen.getByRole('navigation', { name: '本地路径' })
    expect(
      within(nav).getByRole('button', { name: 'Users' }).getAttribute('aria-current'),
    ).toBe('page')
    expect(
      within(nav).getByRole('button', { name: 'C:/' }).getAttribute('aria-current'),
    ).toBeNull()

    fireEvent.click(within(nav).getByRole('button', { name: '上级目录' }))
    await waitFor(() => expect(localListMock.mock.calls.at(-1)).toEqual(['C:/']))
    expect(breadcrumbText()).toBe('C:/')
    expect(
      within(nav).getByRole('button', { name: 'C:/' }).getAttribute('aria-current'),
    ).toBe('page')
    expect(
      (within(nav).getByRole('button', { name: '上级目录' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('Windows 尾分隔符 C:\\Users\\：面包屑文本、段分隔符、上级与根禁用', async () => {
    homeMock.mockResolvedValue('C:\\Users\\')
    localListMock.mockImplementation(async (path) => {
      if (path === 'C:\\Users') {
        return [{ name: 'Docs', path: 'C:\\Users\\Docs', is_dir: true, size: 0 }]
      }
      return []
    })
    renderLocal()

    await screen.findByTestId('local-entry-Docs')
    expect(localListMock).toHaveBeenCalledWith('C:\\Users')
    expect(breadcrumbText()).toBe('C:\\Users')
    const nav = screen.getByRole('navigation', { name: '本地路径' })
    expect(
      within(nav).getByRole('button', { name: 'Users' }).getAttribute('aria-current'),
    ).toBe('page')

    // 进入子目录：Windows 面包屑段间只有一个 `\` 分隔符。
    fireEvent.click(rowOf('Docs'))
    await screen.findByTestId('local-empty')
    expect(breadcrumbText()).toBe('C:\\Users\\Docs')
    const seps = nav.querySelectorAll('.sftp-crumb-sep')
    expect(Array.from(seps).map((sep) => sep.textContent)).toEqual(['\\'])
    expect(
      within(nav).getByRole('button', { name: 'Docs' }).getAttribute('aria-current'),
    ).toBe('page')
    expect(
      within(nav).getByRole('button', { name: 'C:\\' }).getAttribute('aria-current'),
    ).toBeNull()

    // C:\Users\Docs → C:\Users → C:\；根处上级禁用。
    fireEvent.click(within(nav).getByRole('button', { name: '上级目录' }))
    await screen.findByTestId('local-entry-Docs')
    expect(localListMock.mock.calls.at(-1)).toEqual(['C:\\Users'])
    fireEvent.click(within(nav).getByRole('button', { name: '上级目录' }))
    await waitFor(() => expect(localListMock.mock.calls.at(-1)).toEqual(['C:\\']))
    expect(breadcrumbText()).toBe('C:\\')
    expect(
      within(nav).getByRole('button', { name: 'C:\\' }).getAttribute('aria-current'),
    ).toBe('page')
    expect(
      (within(nav).getByRole('button', { name: '上级目录' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })
})

describe('晚到响应丢弃（评审 M2）', () => {
  it('目录 A 请求未返回时切到根目录：A 晚到结果不得覆盖 B', async () => {
    const pendingA = deferred<LocalEntry[]>()
    const aPath = `${HOME}/a`
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [dirEntry('a')]
      if (path === aPath) return pendingA.promise
      return [dirEntry('root-item', '/root-item')]
    })
    renderLocal()

    await screen.findByTestId('local-entry-a')
    fireEvent.click(rowOf('a'))
    expect(screen.getByTestId('local-loading')).toBeTruthy()

    // A 未返回时经面包屑切到根目录（B）。
    const nav = screen.getByRole('navigation', { name: '本地路径' })
    fireEvent.click(within(nav).getByRole('button', { name: '/' }))
    expect(await screen.findByTestId('local-entry-root-item')).toBeTruthy()

    await act(async () => {
      pendingA.resolve([dirEntry('stale', `${aPath}/stale`)])
      await pendingA.promise
    })
    expect(screen.getByTestId('local-entry-root-item')).toBeTruthy()
    expect(screen.queryByTestId('local-entry-stale')).toBeNull()
    expect(screen.queryByTestId('local-loading')).toBeNull()
  })

  it('homeDir 晚到（组件已卸载）：不再发起目录请求', async () => {
    const pendingHome = deferred<string>()
    homeMock.mockReturnValueOnce(pendingHome.promise)
    const view = renderLocal()
    expect(screen.getByTestId('local-loading')).toBeTruthy()

    view.unmount()
    await act(async () => {
      pendingHome.resolve(HOME)
      await pendingHome.promise
    })
    expect(localListMock).not.toHaveBeenCalled()
  })
})

describe('拖拽源（F5 Task 3 Pointer Events）', () => {
  it('行不再声明 HTML5 draggable；目录拖动越过阈值提示不支持', async () => {
    localListMock.mockResolvedValueOnce([dirEntry('docs'), fileEntry('zeta.txt', 1536)])
    renderLocal()
    await screen.findByTestId('local-entry-docs')

    const dirRow = rowOf('docs')
    const fileRow = rowOf('zeta.txt')
    expect(dirRow.getAttribute('draggable')).toBeNull()
    expect(fileRow.getAttribute('draggable')).toBeNull()

    // 目录拖拽 v1 不支持：越过 4px 阈值即提示并取消（不产生落点动作）。
    fireEvent.pointerDown(dirRow, {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 20, clientY: 20 })
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 20, clientY: 20 })
    expect(screen.getByTestId('local-drop-notice').textContent).toContain(
      '目录拖拽暂不支持，请勾选目录后使用批量上传/下载',
    )

    // 文件拖拽但无落点（jsdom 无 elementFromPoint）：静默取消，无新提示。
    fireEvent.pointerDown(fileRow, {
      button: 0,
      pointerId: 2,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 2, clientX: 20, clientY: 20 })
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 20, clientY: 20 })
    expect(screen.queryByTestId('local-drop-notice')).toBeNull()
  })
})

describe('DualPane（左本地右远端，固定 50/50 v1）', () => {
  it('左右结构、dragover 钩子与 50/50 样式', async () => {
    localListMock.mockResolvedValueOnce([dirEntry('docs')])
    render(<DualPane hostId="bm-1" sessionId={7} />)

    const dual = screen.getByTestId('dual-pane')
    expect(dual).toBeTruthy()
    expect(dual.getAttribute('data-split')).toBe('50-50')

    const localSide = screen.getByTestId('dual-pane-local')
    const remoteSide = screen.getByTestId('dual-pane-remote')
    expect(localSide.getAttribute('data-side')).toBe('local')
    expect(remoteSide.getAttribute('data-side')).toBe('remote')
    expect(within(localSide).getByTestId('local-browser')).toBeTruthy()
    expect(within(remoteSide).getByTestId('remote-browser')).toBeTruthy()
    expect(within(remoteSide).getByTestId('remote-browser').getAttribute('data-session-id')).toBe(
      '7',
    )

    // T9 预留：两侧均暴露 dragover 状态钩子（默认未高亮）。
    expect(localSide.getAttribute('data-drag-over')).toBe('0')
    expect(remoteSide.getAttribute('data-drag-over')).toBe('0')

    // DOM 顺序 = 左本地、右远端（固定两栏）。
    const sides = Array.from(document.querySelectorAll('.dual-pane-side'))
    expect(sides).toHaveLength(2)
    expect(sides[0].getAttribute('data-side')).toBe('local')
    expect(sides[1].getAttribute('data-side')).toBe('remote')

    // 50/50 结构：两侧等分（flex 1 1 50%），高亮钩子走 accent 描边。
    const styles = css()
    expect(styles).toMatch(/\.dual-pane\s*\{[^}]*display:\s*flex/)
    expect(styles).toMatch(/\.dual-pane-side\s*\{[^}]*flex:\s*1 1 50%/)
    expect(styles).toMatch(/\.dual-pane-side\[data-drag-over="1"\]\s*\{[^}]*var\(--accent\)/)

    // 本地起始路径同样走 homeDir。
    await screen.findByTestId('local-entry-docs')
  })

  it('本地浏览器 CSS：行高沿用 36px，名称 ellipsis，mtime 与远端同列且悬停保持可见', () => {
    const styles = css()
    expect(styles).toMatch(/\.local-browser\s*\{[^}]*display:\s*flex/)
    // 本地行与远端同网格：图标 + 名称 + 大小 + 修改时间。
    expect(styles).toMatch(
      /\.local-browser\s+\.sftp-row\s*\{[^}]*grid-template-columns:\s*16px minmax\(0, 1fr\) 64px auto/,
    )
    // 本地行无悬停动作区：悬停时大小与 mtime 不得被远端规则隐藏。
    expect(styles).toMatch(
      /\.local-browser\s+\.sftp-row:hover\s+\.sftp-size\s*\{[^}]*visibility:\s*visible/,
    )
    expect(styles).toMatch(
      /\.local-browser\s+\.sftp-row:hover\s+\.sftp-mtime\s*\{[^}]*visibility:\s*visible/,
    )
    // 行高沿用远端 36px 紧凑语法（用例标题的直接断言）。
    expect(styles).toMatch(/\.sftp-row\s*\{[^}]*height:\s*36px/)
    // F5 Task 5a R1：名称格 flex + 文本格 ellipsis（只读/链接标记不被裁剪）。
    expect(styles).toMatch(/\.sftp-name\s*\{[^}]*display:\s*flex/)
    expect(styles).toMatch(/\.sftp-name\s*\{[^}]*min-width:\s*0/)
    expect(styles).toMatch(/\.sftp-name-text\s*\{[^}]*text-overflow:\s*ellipsis/)
    // 排序栏独立一行，路径工具行不被挤压。
    expect(styles).toMatch(/\.sftp-sortbar\s*\{[^}]*display:\s*flex/)
  })

  it('F5 窄栏 280px：路径栏允许换行，路径输入保留可用基准宽度', () => {
    const styles = css()
    // 根按钮 + 长 UNC 标签无法与输入同排时，输入换到下一行并占满宽度。
    expect(styles).toMatch(/\.sftp-pathbar\s*\{[^}]*flex-wrap:\s*wrap/)
    expect(styles).toMatch(/\.sftp-pathbar\s*\{[^}]*min-height:\s*36px/)
    expect(styles).toMatch(/\.sftp-path-input\s*\{[^}]*flex:\s*1 1 140px/)
    expect(styles).toMatch(/\.sftp-path-input\s*\{[^}]*min-width:\s*0/)
    // 盘符按钮仍限制宽度，不挤出路径栏。
    expect(styles).toMatch(/\.sftp-root-btn\s*\{[^}]*max-width:\s*104px/)
  })

  it('F5 Task 5a 容器查询：每侧 ≤260px 时行网格降为图标+名称并隐藏元数据', () => {
    const styles = css()
    // 每侧为容器：280px 面板每侧 140px，640px 面板每侧 320px。
    expect(styles).toMatch(
      /\.dual-pane-side\s*\{[^}]*container-type:\s*inline-size/,
    )
    expect(styles).toMatch(/\.dual-pane-side\s*\{[^}]*container-name:\s*file-pane/)
    // 窄容器内：浏览态 图标+名称，选择态 图标+复选框+名称。
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*260px\)\s*\{/,
    )
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*260px\)\s*\{[\s\S]*?\.sftp-row\s*\{[^}]*grid-template-columns:\s*16px minmax\(0, 1fr\)/,
    )
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*260px\)\s*\{[\s\S]*?\.sftp-row\.selecting\s*\{[^}]*grid-template-columns:\s*16px 16px minmax\(0, 1fr\)/,
    )
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*260px\)\s*\{[\s\S]*?\.local-browser\s+\.sftp-row\s*\{[^}]*grid-template-columns:\s*16px minmax\(0, 1fr\)/,
    )
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*260px\)\s*\{[\s\S]*?\.local-browser\s+\.sftp-row\.selecting\s*\{[^}]*grid-template-columns:\s*16px 16px minmax\(0, 1fr\)/,
    )
    // 元数据列与骨架多余列隐藏；只读徽标属于状态入口，不隐藏。
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*260px\)\s*\{[\s\S]*?\.sftp-size,\s*\.sftp-mtime,\s*\.sftp-perms\s*\{[^}]*display:\s*none/,
    )
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*260px\)\s*\{[\s\S]*?\.sftp-row\.skeleton\s+\.sftp-skel-meta\s*\{[^}]*display:\s*none/,
    )
    // M1：窄栏不再为 84px 动作区预留 padding（接受动作区覆盖名称尾部）。
    expect(styles).toMatch(
      /@container\s+file-pane\s*\(max-width:\s*260px\)\s*\{[\s\S]*?\.remote-browser\s+\.sftp-row:hover\s+\.sftp-name[^{]*\{[^}]*padding-right:\s*0/,
    )
  })
})

describe('临时文件清理入口（F2b Task 2）', () => {
  it('目录就绪后按钮可用；打开对话框扫描当前目录（保护快照），删除后刷新列表并显示数量', async () => {
    localListMock.mockResolvedValue([fileEntry('a.2.part', 1024)])
    protectedPathsMock.mockReturnValue([`${HOME}/busy.1.part`])
    scanPartsMock.mockResolvedValueOnce([
      { name: 'a.2.part', path: `${HOME}/a.2.part`, size: 1024 },
    ])
    deletePartsMock.mockResolvedValueOnce({ deleted: ['a.2.part'], failed: [] })
    renderLocal()

    await screen.findByTestId('local-entry-a.2.part')
    const button = screen.getByRole('button', { name: '清理临时文件' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect(button.title).toBe('清理临时文件')

    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog', { name: '清理临时文件' })
    expect(protectedPathsMock).toHaveBeenCalledTimes(1)
    expect(scanPartsMock).toHaveBeenCalledWith(HOME, [`${HOME}/busy.1.part`])

    fireEvent.click(within(dialog).getByRole('button', { name: /删除选中/ }))
    await waitFor(() =>
      expect(deletePartsMock).toHaveBeenCalledWith(
        HOME,
        ['a.2.part'],
        [`${HOME}/busy.1.part`],
      ),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // 删除后刷新当前目录。
    await waitFor(() => expect(localListMock).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('local-cleanup-notice').textContent).toContain(
      '已清理 1 个临时文件',
    )
  })

  it('部分失败：对话框保留失败项，浏览器提示已清理与未删除数量', async () => {
    localListMock.mockResolvedValue([
      fileEntry('a.2.part', 1024),
      fileEntry('b.3.part', 2048),
    ])
    protectedPathsMock.mockReturnValue([])
    scanPartsMock.mockResolvedValueOnce([
      { name: 'a.2.part', path: `${HOME}/a.2.part`, size: 1024 },
      { name: 'b.3.part', path: `${HOME}/b.3.part`, size: 2048 },
    ])
    deletePartsMock.mockResolvedValueOnce({
      deleted: ['a.2.part'],
      failed: [{ name: 'b.3.part', error: 'protected: busy.1.part' }],
    })
    renderLocal()

    await screen.findByTestId('local-entry-a.2.part')
    fireEvent.click(screen.getByRole('button', { name: '清理临时文件' }))
    const dialog = await screen.findByRole('dialog', { name: '清理临时文件' })
    fireEvent.click(within(dialog).getByRole('button', { name: /删除选中/ }))

    const notice = await screen.findByTestId('local-cleanup-notice')
    expect(notice.textContent).toContain('已清理 1 个，1 个未删除')
    expect(notice.className).toContain('partial')
    expect(notice.getAttribute('role')).toBe('alert')
    // 部分失败保留对话框与失败原因。
    expect(screen.getByRole('dialog', { name: '清理临时文件' })).toBeTruthy()
    expect(within(dialog).getByText('protected: busy.1.part')).toBeTruthy()
  })

  it('全部失败：浏览器提示未删除数量，对话框保留失败项', async () => {
    localListMock.mockResolvedValue([fileEntry('a.2.part', 1024)])
    protectedPathsMock.mockReturnValue([])
    scanPartsMock.mockResolvedValueOnce([
      { name: 'a.2.part', path: `${HOME}/a.2.part`, size: 1024 },
    ])
    deletePartsMock.mockResolvedValueOnce({
      deleted: [],
      failed: [{ name: 'a.2.part', error: 'protected: busy.1.part' }],
    })
    renderLocal()

    await screen.findByTestId('local-entry-a.2.part')
    fireEvent.click(screen.getByRole('button', { name: '清理临时文件' }))
    const dialog = await screen.findByRole('dialog', { name: '清理临时文件' })
    fireEvent.click(within(dialog).getByRole('button', { name: /删除选中/ }))

    const notice = await screen.findByTestId('local-cleanup-notice')
    expect(notice.textContent).toContain('清理未完成：1 个临时文件未删除')
    expect(notice.className).toContain('partial')
    expect(screen.getByRole('dialog', { name: '清理临时文件' })).toBeTruthy()
  })

  it('homeDir 失败（当前路径未就绪）：清理按钮禁用并提供原因 title', async () => {
    homeMock.mockRejectedValueOnce(new Error('home unavailable'))
    renderLocal()

    await screen.findByTestId('local-error')
    const button = screen.getByRole('button', { name: '清理临时文件' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.title).toBe('当前目录尚未就绪，无法清理临时文件')
  })
})

describe('盘符菜单与路径输入（F5 Task 0）', () => {
  it('盘符入口打开时拉取 roots；选择 D: 导航到根；根级上级禁用；重开标记当前盘并可刷新', async () => {
    localListMock.mockImplementation(async (path) => {
      if (path === 'D:\\') {
        return [fileEntry('d.txt', 5, 'D:\\d.txt')]
      }
      return []
    })
    renderLocal()
    await screen.findByTestId('local-empty')

    fireEvent.click(rootButton())
    const menu = await screen.findByTestId('local-root-menu')
    expect(within(menu).getByText('此电脑')).toBeTruthy()
    expect(localRootsMock).toHaveBeenCalledTimes(1)
    expect(within(menu).getByTestId('local-root-item-C:')).toBeTruthy()
    expect(within(menu).getByTestId('local-root-item-D:')).toBeTruthy()

    fireEvent.click(within(menu).getByTestId('local-root-item-D:'))
    expect(await screen.findByTestId('local-entry-d.txt')).toBeTruthy()
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe('D:\\')
    expect(pathInput().value).toBe('D:\\')
    expect(screen.queryByTestId('local-root-menu')).toBeNull()
    // 盘符根：上级按钮禁用（根级不再向上）。
    expect(
      (screen.getByRole('button', { name: '上级目录' }) as HTMLButtonElement).disabled,
    ).toBe(true)

    // 再次打开即刷新；当前盘条目标记 aria-current。
    fireEvent.click(rootButton())
    const reopened = await screen.findByTestId('local-root-menu')
    expect(localRootsMock).toHaveBeenCalledTimes(2)
    await waitFor(() =>
      expect(
        within(reopened).getByTestId('local-root-item-D:').getAttribute('aria-current'),
      ).toBe('true'),
    )
    fireEvent.click(within(reopened).getByTestId('local-roots-refresh'))
    await waitFor(() => expect(localRootsMock).toHaveBeenCalledTimes(3))
  })

  it('路径输入合法：D:/Work/ 归一化后 Enter 导航，写回当前上下文，并清空错误', async () => {
    renderLocal()
    await screen.findByTestId('local-empty')
    expect(pathInput().value).toBe(HOME)

    submitLocalPath('D:/Work/')
    await waitFor(() =>
      expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(
        'D:/Work',
      ),
    )
    // 预检列表成功后直接采用该结果，不重复拉取一次。
    expect(localListMock.mock.calls).toEqual([[HOME], ['D:/Work']])
    expect(pathInput().value).toBe('D:/Work')
    expect(screen.queryByTestId('local-path-error')).toBeNull()
    expect(useSftpViewContextStore.getState().contexts.default?.localPath).toBe(
      'D:/Work',
    )
    // 面包屑按输入路径重建：D:/ 根 + Work 段。
    expect(breadcrumbText()).toBe('D:/Work')
  })

  it('空/盘符相对/相对路径：行内错误、目录与选择均保持不变', async () => {
    localListMock.mockResolvedValue([fileEntry('a.txt', 3)])
    renderLocal()
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '选择文件 a.txt' }))
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')
    const callCount = localListMock.mock.calls.length

    submitLocalPath('   ')
    expect((await screen.findByTestId('local-path-error')).textContent).toBe(
      '路径不能为空',
    )

    submitLocalPath('D:foo')
    await waitFor(() =>
      expect(screen.getByTestId('local-path-error').textContent).toContain(
        '盘符相对路径不受支持',
      ),
    )

    submitLocalPath('relative\\dir')
    await waitFor(() =>
      expect(screen.getByTestId('local-path-error').textContent).toContain(
        '请输入绝对路径',
      ),
    )

    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
    expect(screen.getByTestId('local-entry-a.txt')).toBeTruthy()
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')
    expect(
      (screen.getByRole('checkbox', { name: '选择文件 a.txt' }) as HTMLInputElement)
        .checked,
    ).toBe(true)
    // 纯校验失败不触发后端读取，也不改写上下文路径。
    expect(localListMock.mock.calls.length).toBe(callCount)
    expect(useSftpViewContextStore.getState().contexts.default?.localPath).toBe(HOME)
  })

  it('不可读路径：先列出失败再提示，保留当前目录/列表/选择；Esc 恢复当前路径并清除错误', async () => {
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [fileEntry('a.txt', 3)]
      throw new Error('access denied')
    })
    renderLocal()
    await screen.findByTestId('local-entry-a.txt')
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '选择文件 a.txt' }))

    submitLocalPath('D:\\missing')
    const error = await screen.findByTestId('local-path-error')
    expect(error.textContent).toBe('无法打开此路径：access denied')
    expect(error.getAttribute('title')).toBe('无法打开此路径：access denied')
    expect(localListMock.mock.calls.at(-1)).toEqual(['D:\\missing'])
    // 失败不切换路径、不清空列表、不丢选择；输入保留用户刚提交的值。
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
    expect(screen.getByTestId('local-entry-a.txt')).toBeTruthy()
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')
    expect(pathInput().value).toBe('D:\\missing')

    fireEvent.keyDown(pathInput(), { key: 'Escape' })
    expect(pathInput().value).toBe(HOME)
    expect(screen.queryByTestId('local-path-error')).toBeNull()
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')
  })

  it('UNC：合法 \\\\server\\share 读取失败时保留当前目录；缺 share 的路径直接拒绝且不发起读取', async () => {
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [fileEntry('a.txt', 3)]
      throw new Error('unreachable')
    })
    renderLocal()
    await screen.findByTestId('local-entry-a.txt')

    submitLocalPath('\\\\server\\share')
    const error = await screen.findByTestId('local-path-error')
    expect(error.textContent).toBe('无法打开此路径：unreachable')
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
    expect(localListMock.mock.calls.at(-1)).toEqual(['\\\\server\\share'])

    const callCount = localListMock.mock.calls.length
    submitLocalPath('\\\\server')
    await waitFor(() =>
      expect(screen.getByTestId('local-path-error').textContent).toContain(
        '网络路径格式无效',
      ),
    )
    expect(localListMock.mock.calls.length).toBe(callCount)
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)

    // 正斜杠形态缺少 share 同样按无效 UNC 拒绝。
    submitLocalPath('//server')
    await waitFor(() =>
      expect(screen.getByTestId('local-path-error').textContent).toContain(
        '网络路径格式无效',
      ),
    )
    expect(localListMock.mock.calls.length).toBe(callCount)
  })

  it('UNC 成功：//server/share 归一为 \\\\server\\share，共享根为面包屑根、上级禁用', async () => {
    const share = '\\\\server\\share'
    const sub = `${share}\\docs`
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return []
      if (path === share) return [dirEntry('docs', sub)]
      return []
    })
    renderLocal()
    await screen.findByTestId('local-empty')

    // Windows 常见输入形态 `//server/share`：入口归一为 UNC 反斜杠形态。
    submitLocalPath('//server/share')
    expect(await screen.findByTestId('local-entry-docs')).toBeTruthy()
    expect(localListMock.mock.calls).toEqual([[HOME], [share]])
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(share)
    expect(pathInput().value).toBe(share)
    expect(breadcrumbText()).toBe(share)
    const nav = screen.getByRole('navigation', { name: '本地路径' })
    expect(
      within(nav).getByRole('button', { name: share }).getAttribute('aria-current'),
    ).toBe('page')
    expect(
      (within(nav).getByRole('button', { name: '上级目录' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)

    fireEvent.click(rowOf('docs'))
    await waitFor(() =>
      expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(sub),
    )
    expect(breadcrumbText()).toBe(sub)
    fireEvent.click(within(nav).getByRole('button', { name: '上级目录' }))
    await waitFor(() =>
      expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(share),
    )
    expect(
      (within(nav).getByRole('button', { name: '上级目录' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
  })

  it('盘符列表加载失败：菜单内显示原因与唯一刷新入口，当前列表不被阻塞；刷新成功后列出 roots', async () => {
    localListMock.mockResolvedValue([fileEntry('a.txt', 3)])
    localRootsMock.mockRejectedValueOnce(new Error('enum failed'))
    localRootsMock.mockResolvedValueOnce([
      { name: 'C:', path: 'C:\\' },
      { name: 'D:', path: 'D:\\' },
    ])
    renderLocal()
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.click(rootButton())
    const menu = await screen.findByTestId('local-root-menu')
    expect((await screen.findByTestId('local-roots-error')).textContent).toContain(
      '盘符列表读取失败：enum failed',
    )
    // 当前列表仍在，不被盘符枚举失败清空。
    expect(screen.getByTestId('local-entry-a.txt')).toBeTruthy()
    // 错误态只有一个刷新入口（不再混入“重试”按钮），且为 menuitem。
    expect(within(menu).getAllByTestId('local-roots-refresh')).toHaveLength(1)
    expect(
      within(menu).getByTestId('local-roots-refresh').getAttribute('role'),
    ).toBe('menuitem')
    expect(within(menu).queryByRole('button', { name: '重试' })).toBeNull()

    fireEvent.click(within(menu).getByTestId('local-roots-refresh'))
    expect(await screen.findByTestId('local-root-item-D:')).toBeTruthy()
    expect(localRootsMock).toHaveBeenCalledTimes(2)
  })

  it('R1-I1：输入法组合期间的 Enter/Esc 不提交、不取消草稿', async () => {
    renderLocal()
    await screen.findByTestId('local-empty')
    const input = pathInput()
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'D:/Work' } })
    fireEvent(
      input,
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
    )
    expect(localListMock.mock.calls).toEqual([[HOME]])
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)

    fireEvent.change(input, { target: { value: 'D:/Work2' } })
    fireEvent(
      input,
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
    )
    expect(input.value).toBe('D:/Work2')
    // 组合结束后的真实 Esc 才恢复当前路径。
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input.value).toBe(HOME)
  })

  it('R1-I2：菜单打开聚焦首项，方向键/Home/End 循环，Esc/选择回焦，Tab/外点关闭', async () => {
    renderLocal()
    await screen.findByTestId('local-empty')
    const trigger = rootButton()
    fireEvent.click(trigger)
    const menu = await screen.findByTestId('local-root-menu')
    const first = within(menu).getByTestId('local-root-item-C:')
    const second = within(menu).getByTestId('local-root-item-D:')
    const refresh = within(menu).getByTestId('local-roots-refresh')
    await waitFor(() => expect(document.activeElement).toBe(first))

    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(second)
    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(refresh)
    fireEvent.keyDown(menu, { key: 'Home' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(refresh)

    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByTestId('local-root-menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // 选择盘符后关闭并回焦触发按钮。
    fireEvent.click(trigger)
    const selected = await screen.findByTestId('local-root-menu')
    fireEvent.click(within(selected).getByTestId('local-root-item-D:'))
    await waitFor(() =>
      expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(
        'D:\\',
      ),
    )
    expect(screen.queryByTestId('local-root-menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // Tab 关闭（不抢回焦点）；外部点击关闭。
    fireEvent.click(trigger)
    const tabMenu = await screen.findByTestId('local-root-menu')
    fireEvent.keyDown(tabMenu, { key: 'Tab' })
    expect(screen.queryByTestId('local-root-menu')).toBeNull()
    expect(document.activeElement).toBe(pathInput())

    fireEvent.click(trigger)
    await screen.findByTestId('local-root-menu')
    fireEvent.mouseDown(document.body)
    expect(screen.queryByTestId('local-root-menu')).toBeNull()
  })

  it('命令面板打开事件关闭盘符菜单并回焦触发按钮（M2c Task 3 复审）', async () => {
    renderLocal()
    await screen.findByTestId('local-empty')
    const trigger = rootButton()
    fireEvent.click(trigger)
    await screen.findByTestId('local-root-menu')

    act(() => {
      window.dispatchEvent(new CustomEvent(QUICK_COMMAND_PALETTE_OPEN_EVENT))
    })

    expect(screen.queryByTestId('local-root-menu')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('R1-M8：盘符加载中保留当前列表；空列表与格式错误有专用状态', async () => {
    localListMock.mockResolvedValue([fileEntry('a.txt', 3)])
    const pendingRoots = deferred<Array<{ name: string; path: string }>>()
    localRootsMock.mockReturnValueOnce(pendingRoots.promise)
    renderLocal()
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.click(rootButton())
    const menu = await screen.findByTestId('local-root-menu')
    expect((await screen.findByTestId('local-roots-loading')).textContent).toBe(
      '正在读取盘符…',
    )
    expect(within(menu).queryByTestId('local-root-item-C:')).toBeNull()
    expect(screen.getByTestId('local-entry-a.txt')).toBeTruthy()

    await act(async () => {
      pendingRoots.resolve([{ name: 'C:', path: 'C:\\' }])
      await pendingRoots.promise
    })
    expect(await screen.findByTestId('local-root-item-C:')).toBeTruthy()
    fireEvent.keyDown(menu, { key: 'Escape' })

    // 空列表。
    localRootsMock.mockResolvedValueOnce([])
    fireEvent.click(rootButton())
    expect((await screen.findByTestId('local-roots-empty')).textContent).toBe(
      '未发现可用盘符',
    )
    fireEvent.keyDown(screen.getByTestId('local-root-menu'), { key: 'Escape' })

    // 线格式错误：专用“盘符列表”文案，不复用目录列表文案。
    localRootsMock.mockResolvedValueOnce([{ name: '', path: '' }])
    fireEvent.click(rootButton())
    const invalid = await screen.findByTestId('local-roots-error')
    expect(invalid.textContent).toContain('盘符列表返回格式异常')
    expect(invalid.textContent).not.toContain('目录列表返回格式异常')
  })

  it('R1-M7：刷新失败保留上次成功盘符并标记过期，只保留一个刷新入口', async () => {
    renderLocal()
    await screen.findByTestId('local-empty')
    fireEvent.click(rootButton())
    const menu = await screen.findByTestId('local-root-menu')
    expect(await screen.findByTestId('local-root-item-C:')).toBeTruthy()
    fireEvent.keyDown(menu, { key: 'Escape' })

    localRootsMock.mockRejectedValueOnce(new Error('enum failed'))
    fireEvent.click(rootButton())
    const reopened = await screen.findByTestId('local-root-menu')
    const error = await screen.findByTestId('local-roots-error')
    expect(error.textContent).toContain('盘符列表读取失败：enum failed')
    expect(
      within(reopened).getByTestId('local-root-item-C:'),
    ).toBeTruthy()
    expect(
      within(reopened).getByTestId('local-roots-stale').textContent,
    ).toBe('当前显示上次成功读取的盘符')
    expect(within(reopened).getAllByTestId('local-roots-refresh')).toHaveLength(1)

    localRootsMock.mockResolvedValueOnce([{ name: 'E:', path: 'E:\\' }])
    fireEvent.click(within(reopened).getByTestId('local-roots-refresh'))
    expect(await within(reopened).findByTestId('local-root-item-E:')).toBeTruthy()
    expect(within(reopened).queryByTestId('local-roots-error')).toBeNull()
    expect(within(reopened).queryByTestId('local-root-item-C:')).toBeNull()
  })

  it('R1-M3：预检中 Esc 取消，晚到成功不导航、不回写草稿', async () => {
    const pending = deferred<LocalEntry[]>()
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return []
      return pending.promise
    })
    renderLocal()
    await screen.findByTestId('local-empty')
    submitLocalPath('D:\\slow')
    expect(pathInput().getAttribute('aria-busy')).toBe('true')

    fireEvent.keyDown(pathInput(), { key: 'Escape' })
    expect(pathInput().value).toBe(HOME)
    expect(pathInput().getAttribute('aria-busy')).toBe('false')

    await act(async () => {
      pending.resolve([fileEntry('late', 9, 'D:\\slow\\late')])
      await pending.promise
    })
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
    expect(screen.queryByTestId('local-entry-late')).toBeNull()
    expect(pathInput().value).toBe(HOME)
  })

  it('R1-M3：预检中修改草稿使旧请求失效，晚到结果不覆盖输入', async () => {
    const pending = deferred<LocalEntry[]>()
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return []
      return pending.promise
    })
    renderLocal()
    await screen.findByTestId('local-empty')
    submitLocalPath('D:\\slow')
    fireEvent.change(pathInput(), { target: { value: 'D:\\typed' } })

    await act(async () => {
      pending.resolve([fileEntry('late', 9, 'D:\\slow\\late')])
      await pending.promise
    })
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
    expect(screen.queryByTestId('local-entry-late')).toBeNull()
    expect(pathInput().value).toBe('D:\\typed')
  })

  it('R1-M3：预检进行中重复 Enter 不重复发起读取', async () => {
    const pending = deferred<LocalEntry[]>()
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return []
      return pending.promise
    })
    renderLocal()
    await screen.findByTestId('local-empty')
    submitLocalPath('D:\\slow')
    const callCount = localListMock.mock.calls.length
    fireEvent.keyDown(pathInput(), { key: 'Enter' })
    expect(localListMock.mock.calls.length).toBe(callCount)

    fireEvent.keyDown(pathInput(), { key: 'Escape' })
    await act(async () => {
      pending.resolve([])
      await pending.promise
    })
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
  })

  it('R1-M8：预检中切换目录后，旧目录结果不覆盖新目录', async () => {
    const pending = deferred<LocalEntry[]>()
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [dirEntry('docs')]
      if (path === `${HOME}/docs`) return []
      return pending.promise
    })
    renderLocal()
    await screen.findByTestId('local-entry-docs')
    submitLocalPath('D:\\slow')
    fireEvent.click(rowOf('docs'))
    await waitFor(() =>
      expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(
        `${HOME}/docs`,
      ),
    )
    expect(screen.getByTestId('local-empty')).toBeTruthy()

    await act(async () => {
      pending.resolve([fileEntry('late', 9, 'D:\\slow\\late')])
      await pending.promise
    })
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(
      `${HOME}/docs`,
    )
    expect(screen.queryByTestId('local-entry-late')).toBeNull()
  })

  it('R1-M8：预检未返回时卸载，晚到结果不产生导航或状态写入', async () => {
    const pending = deferred<LocalEntry[]>()
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return []
      return pending.promise
    })
    const view = renderLocal()
    await screen.findByTestId('local-empty')
    submitLocalPath('D:\\slow')
    view.unmount()

    await act(async () => {
      pending.resolve([])
      await pending.promise
    })
    expect(localListMock.mock.calls).toEqual([[HOME], ['D:\\slow']])
  })

  it('R2-I1：预检 pending 时选择盘符取消旧请求、重新读取并以触发按钮为焦点', async () => {
    const pending = deferred<LocalEntry[]>()
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return []
      if (path === 'D:\\') return [fileEntry('d.txt', 5, 'D:\\d.txt')]
      return pending.promise
    })
    renderLocal()
    await screen.findByTestId('local-empty')
    submitLocalPath('D:\\slow')
    expect(pathInput().getAttribute('aria-busy')).toBe('true')

    // 打开菜单即取消慢预检；选择 D: 必须重新读取，不能被 busy 静默丢弃。
    fireEvent.click(rootButton())
    const menu = await screen.findByTestId('local-root-menu')
    expect(pathInput().getAttribute('aria-busy')).toBe('false')
    fireEvent.click(within(menu).getByTestId('local-root-item-D:'))
    expect(await screen.findByTestId('local-entry-d.txt')).toBeTruthy()
    expect(localListMock.mock.calls).toEqual([
      [HOME],
      ['D:\\slow'],
      ['D:\\'],
    ])

    // 旧预检晚到：不得导航、不得覆盖 D: 列表。
    await act(async () => {
      pending.resolve([fileEntry('late', 9, 'D:\\slow\\late')])
      await pending.promise
    })
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe('D:\\')
    expect(screen.queryByTestId('local-entry-late')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(rootButton()))
  })

  it('R2-I2：//?/ 与 //./ 归一后仍按设备命名空间拒绝，不发起读取', async () => {
    renderLocal()
    await screen.findByTestId('local-empty')
    const callCount = localListMock.mock.calls.length

    submitLocalPath('//?/C:/Windows')
    await waitFor(() =>
      expect(screen.getByTestId('local-path-error').textContent).toContain(
        '网络路径格式无效',
      ),
    )
    expect(localListMock.mock.calls.length).toBe(callCount)

    submitLocalPath('//./PhysicalDrive0')
    await waitFor(() =>
      expect(screen.getByTestId('local-path-error').textContent).toContain(
        '网络路径格式无效',
      ),
    )
    expect(localListMock.mock.calls.length).toBe(callCount)
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
  })

  it('R2-Minor3：role=menu 只包含 menuitem，加载/错误状态位于菜单外壳', async () => {
    const pendingRoots = deferred<Array<{ name: string; path: string }>>()
    localRootsMock.mockReturnValueOnce(pendingRoots.promise)
    renderLocal()
    await screen.findByTestId('local-empty')
    fireEvent.click(rootButton())
    await screen.findByTestId('local-root-menu')

    const menuRole = screen.getByRole('menu', { name: '选择盘符（此电脑）' })
    expect(within(menuRole).queryByTestId('local-roots-loading')).toBeNull()
    expect(within(menuRole).queryByRole('status')).toBeNull()
    expect(within(menuRole).getAllByRole('menuitem')).toHaveLength(1)
    expect(screen.getByTestId('local-roots-loading')).toBeTruthy()

    await act(async () => {
      pendingRoots.reject(new Error('enum failed'))
      await pendingRoots.promise.catch(() => {})
    })
    expect(await screen.findByTestId('local-roots-error')).toBeTruthy()
    expect(within(menuRole).queryByTestId('local-roots-error')).toBeNull()
    expect(within(menuRole).queryByRole('alert')).toBeNull()
    expect(within(menuRole).queryByRole('status')).toBeNull()
    expect(within(menuRole).getAllByRole('menuitem')).toHaveLength(1)
  })

  it('R2-Minor4：刷新期间焦点保留在刷新项，不跳回首项', async () => {
    renderLocal()
    await screen.findByTestId('local-empty')
    fireEvent.click(rootButton())
    const menu = await screen.findByTestId('local-root-menu')
    expect(await screen.findByTestId('local-root-item-C:')).toBeTruthy()
    const refresh = within(menu).getByTestId('local-roots-refresh')
    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(refresh)

    const pendingRefresh = deferred<Array<{ name: string; path: string }>>()
    localRootsMock.mockReturnValueOnce(pendingRefresh.promise)
    fireEvent.click(refresh)
    expect(refresh.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(refresh)

    await act(async () => {
      pendingRefresh.resolve([{ name: 'E:', path: 'E:\\' }])
      await pendingRefresh.promise
    })
    expect(await within(menu).findByTestId('local-root-item-E:')).toBeTruthy()
    expect(refresh.getAttribute('aria-disabled')).toBeNull()
    expect(document.activeElement).toBe(refresh)
  })

  it('R2-Minor5：外点关闭不抢回触发按钮，Shift+Tab 回触发按钮', async () => {
    renderLocal()
    await screen.findByTestId('local-empty')
    const trigger = rootButton()
    fireEvent.click(trigger)
    let menu = await screen.findByTestId('local-root-menu')
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(menu).getByTestId('local-root-item-C:'),
      ),
    )
    const external = pathInput()
    external.focus()
    fireEvent.mouseDown(external)
    expect(screen.queryByTestId('local-root-menu')).toBeNull()
    expect(document.activeElement).toBe(external)

    fireEvent.click(trigger)
    menu = await screen.findByTestId('local-root-menu')
    fireEvent.keyDown(menu, { key: 'Tab', shiftKey: true })
    expect(screen.queryByTestId('local-root-menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('输入路径按 contextKey 隔离：另一上下文保持 home，切回后恢复已输入路径', async () => {
    const first = render(<LocalBrowser sessionId={7} contextKey="tab-a:1" />)
    await screen.findByTestId('local-empty')
    submitLocalPath('D:/Work')
    await waitFor(() =>
      expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(
        'D:/Work',
      ),
    )
    first.unmount()

    const second = render(<LocalBrowser sessionId={7} contextKey="tab-b:1" />)
    await screen.findByTestId('local-empty')
    expect(pathInput().value).toBe(HOME)
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
    second.unmount()

    render(<LocalBrowser sessionId={7} contextKey="tab-a:1" />)
    await screen.findByTestId('local-empty')
    expect(pathInput().value).toBe('D:/Work')
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe('D:/Work')
    // 有保存路径直接加载，不再解析 homeDir。
    expect(homeMock).toHaveBeenCalledTimes(2)
    expect(localListMock.mock.calls.at(-1)).toEqual(['D:/Work'])
  })
})

describe('本地右键菜单（N-06/N-09/N-10）', () => {
  it('alertdialog 打开时关闭菜单并回焦来源行（N-10）', async () => {
    localListMock.mockResolvedValueOnce([fileEntry('a.txt', 10)])
    const { container } = renderLocal()
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.contextMenu(rowOf('a.txt'))
    expect(container.querySelector('.ctx-menu')).toBeTruthy()

    act(() => {
      window.dispatchEvent(
        new CustomEvent(ALERT_DIALOG_OPEN_EVENT, { detail: { kind: null } }),
      )
    })

    expect(container.querySelector('.ctx-menu')).toBeNull()
    expect(document.activeElement).toBe(rowOf('a.txt'))
  })

  it('命令面板打开事件关闭菜单并回焦来源行（M2c Task 3 F1）', async () => {
    localListMock.mockResolvedValueOnce([fileEntry('a.txt', 10)])
    const { container } = renderLocal()
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.contextMenu(rowOf('a.txt'))
    expect(container.querySelector('.ctx-menu')).toBeTruthy()

    act(() => {
      window.dispatchEvent(new CustomEvent(QUICK_COMMAND_PALETTE_OPEN_EVENT))
    })

    expect(container.querySelector('.ctx-menu')).toBeNull()
    expect(document.activeElement).toBe(rowOf('a.txt'))
  })

  it('CloseAsk 登记（kind=closeAsk）同样关闭菜单并回焦来源行（N-10）', async () => {
    localListMock.mockResolvedValueOnce([fileEntry('a.txt', 10)])
    const { container } = renderLocal()
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.contextMenu(rowOf('a.txt'))
    expect(container.querySelector('.ctx-menu')).toBeTruthy()

    act(() => {
      window.dispatchEvent(
        new CustomEvent(ALERT_DIALOG_OPEN_EVENT, {
          detail: { kind: 'closeAsk' },
        }),
      )
    })

    expect(container.querySelector('.ctx-menu')).toBeNull()
    expect(document.activeElement).toBe(rowOf('a.txt'))
  })

  it('更新提示打开时关闭菜单并回焦来源行；提示关闭后来源仍是焦点（N-09）', async () => {
    localListMock.mockResolvedValueOnce([fileEntry('a.txt', 10)])
    const { container } = render(
      <>
        <LocalBrowser sessionId={7} />
        <UpdateDialog />
      </>,
    )
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.contextMenu(rowOf('a.txt'))
    expect(container.querySelector('.ctx-menu')).toBeTruthy()

    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: {
          version: '1.4.0',
          notes: null,
          date: null,
          download: async () => {},
          install: async () => {},
          close: async () => {},
        },
        progress: null,
        error: null,
        lastCheckedAt: null,
        lastResult: null,
        manual: true,
        promptOpen: true,
      })
    })
    await screen.findByRole('dialog', { name: '软件更新' })

    // 菜单与提示不并存；提示拥有的焦点在关闭后回落到来源行。
    expect(container.querySelector('.ctx-menu')).toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull(),
    )
    expect(document.activeElement).toBe(rowOf('a.txt'))
  })

  it('更新提示已打开时本地菜单不打开（打开即关闭，N-09）', async () => {
    localListMock.mockResolvedValueOnce([fileEntry('a.txt', 10)])
    const { container } = render(
      <>
        <LocalBrowser sessionId={7} />
        <UpdateDialog />
      </>,
    )
    await screen.findByTestId('local-entry-a.txt')

    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: {
          version: '1.4.0',
          notes: null,
          date: null,
          download: async () => {},
          install: async () => {},
          close: async () => {},
        },
        progress: null,
        error: null,
        lastCheckedAt: null,
        lastResult: null,
        manual: true,
        promptOpen: true,
      })
    })
    await screen.findByRole('dialog', { name: '软件更新' })

    fireEvent.contextMenu(rowOf('a.txt'))
    await waitFor(() => expect(container.querySelector('.ctx-menu')).toBeNull())
  })
})

describe('本地目录部分读取失败提示（F5 Task 2）', () => {
  it('partial=true 时显示无障碍警告条并保留可读条目；导航或刷新返回 partial=false 后清除', async () => {
    localListPartialMock.mockResolvedValueOnce({
      entries: [dirEntry('docs'), fileEntry('ok.txt', 12)],
      partial: true,
      skippedCount: 2,
    })
    renderLocal()

    const notice = await screen.findByTestId('local-partial-notice')
    expect(notice.getAttribute('role')).toBe('status')
    expect(notice.getAttribute('aria-live')).toBe('polite')
    expect(notice.textContent).toBe('部分条目无法读取，已跳过 2 项（可重试或检查权限）。')
    expect(screen.getByTestId('local-entry-docs')).toBeTruthy()
    expect(screen.getByTestId('local-entry-ok.txt')).toBeTruthy()

    // 导航到其他目录且返回 partial=false 后提示清除。
    localListPartialMock.mockResolvedValueOnce({
      entries: [fileEntry('inside.txt', 4, `${HOME}/docs/inside.txt`)],
      partial: false,
      skippedCount: 0,
    })
    fireEvent.click(rowOf('docs'))
    expect(await screen.findByTestId('local-entry-inside.txt')).toBeTruthy()
    expect(screen.queryByTestId('local-partial-notice')).toBeNull()

    // 返回上级目录若返回 partial=false，提示保持隐藏。
    localListPartialMock.mockResolvedValueOnce({
      entries: [dirEntry('docs'), fileEntry('ok.txt', 12)],
      partial: false,
      skippedCount: 0,
    })
    fireEvent.click(screen.getByRole('button', { name: '上级目录' }))
    expect(await screen.findByTestId('local-entry-ok.txt')).toBeTruthy()
    expect(screen.queryByTestId('local-partial-notice')).toBeNull()
  })

  it('partial=false 时不显示部分失败提示', async () => {
    localListPartialMock.mockResolvedValueOnce({
      entries: [fileEntry('ok.txt', 12)],
      partial: false,
      skippedCount: 0,
    })
    renderLocal()

    expect(await screen.findByTestId('local-entry-ok.txt')).toBeTruthy()
    expect(screen.queryByTestId('local-partial-notice')).toBeNull()
  })

  it('路径跳转预检返回 partial=true 时显示提示，刷新返回 partial=false 后清除', async () => {
    const { rerender } = render(<LocalBrowser sessionId={7} refreshSignal={0} />)
    await screen.findByTestId('local-empty')

    localListPartialMock.mockResolvedValueOnce({
      entries: [fileEntry('readable.txt', 9, '/mnt/share/readable.txt')],
      partial: true,
      skippedCount: 3,
    })
    submitLocalPath('/mnt/share')

    const notice = await screen.findByTestId('local-partial-notice')
    expect(notice.textContent).toBe('部分条目无法读取，已跳过 3 项（可重试或检查权限）。')
    expect(screen.getByTestId('local-entry-readable.txt')).toBeTruthy()

    // 外部刷新信号触发重拉且返回 partial=false 时提示清除。
    localListPartialMock.mockResolvedValueOnce({
      entries: [fileEntry('readable.txt', 9, '/mnt/share/readable.txt')],
      partial: false,
      skippedCount: 0,
    })
    rerender(<LocalBrowser sessionId={7} refreshSignal={1} />)
    await waitFor(() =>
      expect(screen.queryByTestId('local-partial-notice')).toBeNull(),
    )
    expect(screen.getByTestId('local-entry-readable.txt')).toBeTruthy()
  })
})
