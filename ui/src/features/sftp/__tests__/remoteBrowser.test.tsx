//! 远端浏览器测试（M2a Task 7/T15）：
//!
//! - 列表：`remote_list` 拉取当前路径；行 = 图标 + 名称（单行 ellipsis +
//!   title 全名）+ 大小（等宽 dim，右对齐）+ 修改时间（完整日期，dim）；
//! - 排序（Task 15）：默认名称升序（大小写不敏感自然序，目录与文件混排）；
//!   名称/修改时间升降序控件可访问，mtime 缺失固定末尾、同值按名称升序；
//!   导航/刷新保留排序状态；
//! - 懒加载：进入目录才拉取子内容，无预取；
//! - 面包屑：`/` 根、路径段逐级、`..` 上级按钮；当前路径由组件维护；
//! - 管理动作：新建目录/重命名走应用内输入对话框（非空/不含 `/` 校验）；
//!   重命名目标存在时先预检并二次确认；删除走 ConfirmDialog（完整路径、
//!   文件/目录分别措辞）；目录删除前复核父目录条目类型；
//! - 状态：loading 骨架、empty、error（分类 i18n 原因 + 原始错误 title +
//!   重试 + 工具栏跳转路径）；动作失败可经工具栏刷新对账；
//! - 拖拽源：文件行 draggable 且 `application/x-tk-remote` 携带
//!   `{path,name,is_dir,size}`；目录行 v1 禁止拖拽并以 title 提示。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RemoteBrowser from '../RemoteBrowser'
import {
  listRemoteDirectory,
  mkdirRemote,
  remotePathExists,
  removeRemote,
  renameRemote,
  type RemoteEntry,
} from '../transferApi'
import { deleteRemoteParts, protectedPartPaths, scanRemoteParts } from '../partCleanup'
import {
  DEFAULT_CONTEXT_KEY,
  updateSftpViewContext,
  useSftpViewContextStore,
} from '../sftpViewContext'
import '../../../i18n'

vi.mock('../transferApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../transferApi')>()
  return {
    ...actual,
    listRemoteDirectory: vi.fn(),
    mkdirRemote: vi.fn(),
    renameRemote: vi.fn(),
    removeRemote: vi.fn(),
    remotePathExists: vi.fn(),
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

const listMock = vi.mocked(listRemoteDirectory)
const mkdirMock = vi.mocked(mkdirRemote)
const existsMock = vi.mocked(remotePathExists)
const renameMock = vi.mocked(renameRemote)
const removeMock = vi.mocked(removeRemote)
const scanPartsMock = vi.mocked(scanRemoteParts)
const deletePartsMock = vi.mocked(deleteRemoteParts)
const protectedPathsMock = vi.mocked(protectedPartPaths)

const SESSION_ID = 7

function dirEntry(name: string, path = `/${name}`, mtime?: number): RemoteEntry {
  return { name, path, is_dir: true, size: 0, ...(mtime === undefined ? {} : { mtime }) }
}

function fileEntry(name: string, size: number, mtime?: number, path = `/${name}`): RemoteEntry {
  return { name, path, is_dir: false, size, ...(mtime === undefined ? {} : { mtime }) }
}

function renderBrowser() {
  return render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
}

/** 手动控制 promise 的 resolve/reject（loading 态断言用）。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function rowOf(name: string): HTMLElement {
  return screen.getByTestId(`remote-entry-${name}`)
}

function css(): string {
  return readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
    'utf-8',
  )
}

// jsdom 不实现 scrollIntoView：目录树 reveal 完成后会滚动选中节点，统一 mock。
let scrollIntoViewMock: ReturnType<typeof vi.fn>
const scrollIntoViewTargets: string[] = []

beforeEach(() => {
  scrollIntoViewTargets.length = 0
  scrollIntoViewMock = vi.fn(function (this: Element) {
    scrollIntoViewTargets.push(this.getAttribute('data-tree-path') ?? '')
  })
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: scrollIntoViewMock,
  })
  // 视图上下文为模块级内存状态：测试间复位，避免默认 contextKey 串用。
  useSftpViewContextStore.getState().reset()
  listMock.mockReset()
  listMock.mockResolvedValue([])
  mkdirMock.mockReset()
  mkdirMock.mockResolvedValue(undefined)
  existsMock.mockReset()
  existsMock.mockResolvedValue(false)
  renameMock.mockReset()
  renameMock.mockResolvedValue(undefined)
  removeMock.mockReset()
  removeMock.mockResolvedValue(undefined)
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
})

describe('远端列表渲染（默认名称升序，目录与文件混排）', () => {
  it('图标/名称（ellipsis + title 全名）/大小（等宽右对齐）/修改时间；自然名称升序', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 22, 12, 0, 0))
    const mtime = new Date(2026, 10, 22, 9, 5, 0).getTime() / 1000
    // 后端给出目录优先的顺序；前端默认名称升序重新排列（alpha < docs < zeta）。
    listMock.mockResolvedValueOnce([
      dirEntry('docs'),
      fileEntry('zeta.txt', 1536, mtime),
      fileEntry('alpha.txt', 1024),
    ])
    renderBrowser()

    await screen.findByTestId('remote-entry-docs')
    const rows = Array.from(screen.getByTestId('remote-list').querySelectorAll('.sftp-row'))
    expect(rows.map((row) => row.querySelector('.sftp-name')?.textContent)).toEqual([
      'alpha.txt',
      'docs',
      'zeta.txt',
    ])
    expect(rows[0].getAttribute('data-is-dir')).toBe('0')
    expect(rows[1].getAttribute('data-is-dir')).toBe('1')

    // 名称单行 ellipsis 由名称元素承载 title 全名。
    expect(rows[2].querySelector('.sftp-name')?.getAttribute('title')).toBe('zeta.txt')
    // 大小：文件格式化为字节文本，目录以占位符呈现；修改时间显示完整日期
    // （同日 MM-DD HH:mm，跨年 YYYY-MM-DD HH:mm），不再显示裸时刻。
    expect(rows[2].querySelector('.sftp-size')?.textContent).toBe('1.5 KB')
    expect(rows[1].querySelector('.sftp-size')?.textContent).toBe('—')
    expect(rows[2].querySelector('.sftp-mtime')?.textContent).toBe('11-22 09:05')
    expect(rows[0].querySelector('.sftp-mtime')?.textContent).toBe('—')
  })

  it('CSS：行高 36px、悬停 --sel、名称单行 ellipsis', () => {
    const styles = css()
    expect(styles).toMatch(/\.sftp-row\s*\{[^}]*height:\s*36px/)
    expect(styles).toMatch(/\.sftp-row:hover\s*\{[^}]*background:\s*var\(--sel\)/)
    // F5 Task 5a R1：名称格为单行 flex（标记不撑破行），省略号由文本格承担。
    expect(styles).toMatch(/\.sftp-name\s*\{[^}]*display:\s*flex/)
    expect(styles).toMatch(/\.sftp-name\s*\{[^}]*min-width:\s*0/)
    expect(styles).toMatch(/\.sftp-name\s*\{[^}]*overflow:\s*hidden/)
    expect(styles).toMatch(/\.sftp-name-text\s*\{[^}]*text-overflow:\s*ellipsis/)
    expect(styles).toMatch(/\.sftp-name-text\s*\{[^}]*white-space:\s*nowrap/)
  })
})

describe('排序控件（远端侧：名称/修改时间）', () => {
  const SORT_ENTRIES: RemoteEntry[] = [
    dirEntry('zeta', '/zeta', 300),
    fileEntry('file10.txt', 10, 200),
    fileEntry('file2.txt', 20, 100),
    fileEntry('Alpha.txt', 30, 100),
    fileEntry('Missing.txt', 40),
    fileEntry('zMissing.txt', 50),
  ]

  function names(): string[] {
    return Array.from(screen.getByTestId('remote-list').querySelectorAll('.sftp-row')).map(
      (row) => row.querySelector('.sftp-name')?.textContent ?? '',
    )
  }

  function sortButton(key: 'name' | 'mtime'): HTMLElement {
    return screen.getByTestId(`remote-sort-${key}`)
  }

  it('默认名称升序（自然序、大小写不敏感、文件夹参与）；控件可见并标注升序', async () => {
    listMock.mockResolvedValueOnce(SORT_ENTRIES)
    renderBrowser()
    await screen.findByTestId('remote-entry-Alpha.txt')

    expect(names()).toEqual([
      'Alpha.txt',
      'file2.txt',
      'file10.txt',
      'Missing.txt',
      'zeta',
      'zMissing.txt',
    ])
    expect(sortButton('name').getAttribute('aria-pressed')).toBe('true')
    expect(sortButton('mtime').getAttribute('aria-pressed')).toBe('false')
    expect(sortButton('name').getAttribute('aria-label')).toContain('名称')
    expect(sortButton('name').getAttribute('aria-label')).toContain('升序')
    expect(sortButton('name').textContent).toContain('↑')
    expect(rowOf('zeta').getAttribute('data-is-dir')).toBe('1')
  })

  it('名称降序；切换修改时间后按 mtime 升降序（同值名称次级、缺失固定末尾）', async () => {
    listMock.mockResolvedValue(SORT_ENTRIES)
    renderBrowser()
    await screen.findByTestId('remote-entry-Alpha.txt')

    fireEvent.click(sortButton('name'))
    expect(names()).toEqual([
      'zMissing.txt',
      'zeta',
      'Missing.txt',
      'file10.txt',
      'file2.txt',
      'Alpha.txt',
    ])
    expect(sortButton('name').getAttribute('aria-label')).toContain('降序')
    expect(sortButton('name').textContent).toContain('↓')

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

  it('工具栏刷新保留排序状态并重新应用', async () => {
    listMock.mockResolvedValue(SORT_ENTRIES)
    renderBrowser()
    await screen.findByTestId('remote-entry-Alpha.txt')

    fireEvent.click(sortButton('mtime'))
    fireEvent.click(sortButton('mtime'))
    expect(names()).toEqual([
      'zeta',
      'file10.txt',
      'Alpha.txt',
      'file2.txt',
      'Missing.txt',
      'zMissing.txt',
    ])

    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(names()).toHaveLength(6))
    expect(names()).toEqual([
      'zeta',
      'file10.txt',
      'Alpha.txt',
      'file2.txt',
      'Missing.txt',
      'zMissing.txt',
    ])
    expect(sortButton('mtime').getAttribute('aria-pressed')).toBe('true')
    expect(sortButton('mtime').getAttribute('aria-label')).toContain('降序')
  })

  it('导航进入子目录后保留排序状态并重新应用', async () => {
    listMock.mockImplementation(async (_sessionId, path) => {
      if (path === '/') {
        return [
          dirEntry('sub', '/sub', 10),
          fileEntry('a.txt', 1, 20, '/a.txt'),
          fileEntry('b.txt', 1, 30, '/b.txt'),
        ]
      }
      if (path === '/sub') {
        return [
          fileEntry('y.txt', 1, 40, '/sub/y.txt'),
          fileEntry('z.txt', 1, 50, '/sub/z.txt'),
        ]
      }
      return []
    })
    renderBrowser()
    await screen.findByTestId('remote-entry-sub')

    fireEvent.click(sortButton('mtime'))
    fireEvent.click(sortButton('mtime'))
    expect(names()).toEqual(['b.txt', 'a.txt', 'sub'])

    fireEvent.click(rowOf('sub'))
    await screen.findByTestId('remote-entry-z.txt')
    expect(names()).toEqual(['z.txt', 'y.txt'])
    expect(sortButton('mtime').getAttribute('aria-pressed')).toBe('true')
    expect(sortButton('mtime').getAttribute('aria-label')).toContain('降序')
  })
})

describe('加载 / 空 / 错误状态', () => {
  it('loading 先显示骨架行，拉取完成后空目录显示 i18n 空态', async () => {
    const pending = deferred<RemoteEntry[]>()
    listMock.mockReturnValueOnce(pending.promise)
    renderBrowser()

    expect(screen.getByTestId('remote-loading')).toBeTruthy()
    expect(screen.getByTestId('remote-browser').getAttribute('aria-busy')).toBe('true')

    await act(async () => {
      pending.resolve([])
      await pending.promise
    })
    expect(await screen.findByTestId('remote-empty')).toBeTruthy()
    expect(screen.getByText('此目录为空')).toBeTruthy()
    expect(screen.queryByTestId('remote-loading')).toBeNull()
  })

  it('error 显示 i18n 失败原因 + 原始错误 title；重试重新拉取并恢复列表', async () => {
    listMock.mockRejectedValueOnce(new Error('connection reset'))
    listMock.mockResolvedValueOnce([dirEntry('docs')])
    renderBrowser()

    const errorBox = await screen.findByTestId('remote-error')
    expect(within(errorBox).getByText('目录读取失败：connection reset')).toBeTruthy()
    expect(errorBox.querySelector('.sftp-error-text')?.getAttribute('title')).toBe(
      'connection reset',
    )

    fireEvent.click(within(errorBox).getByRole('button', { name: '重试' }))
    expect(await screen.findByTestId('remote-entry-docs')).toBeTruthy()
    expect(screen.queryByTestId('remote-error')).toBeNull()
    expect(listMock).toHaveBeenCalledTimes(2)
    expect(listMock.mock.calls).toEqual([
      [SESSION_ID, '/'],
      [SESSION_ID, '/'],
    ])
  })

  it('初始路径权限拒绝：显示非重试文案；经工具栏跳转路径仍可进入可读目录', async () => {
    listMock.mockRejectedValueOnce('Permission denied')
    listMock.mockResolvedValueOnce([dirEntry('home', '/home')])
    renderBrowser()

    const errorBox = await screen.findByTestId('remote-error')
    expect(errorBox.textContent).toContain('无权读取此目录')
    expect(errorBox.textContent).not.toBe('目录读取失败：Permission denied')
    expect(errorBox.querySelector('.sftp-error-text')?.getAttribute('title')).toBe(
      'Permission denied',
    )

    // 工具栏可编辑路径入口（应用内对话框，预填当前路径）。
    fireEvent.click(screen.getByRole('button', { name: '跳转路径' }))
    const dialog = screen.getByRole('dialog')
    const input = within(dialog).getByRole('textbox') as HTMLInputElement
    expect(input.value).toBe('/')
    fireEvent.change(input, { target: { value: '/home' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }))

    expect(await screen.findByTestId('remote-entry-home')).toBeTruthy()
    expect(screen.queryByTestId('remote-error')).toBeNull()
    expect(listMock.mock.calls).toEqual([
      [SESSION_ID, '/'],
      [SESSION_ID, '/home'],
    ])
  })
})

describe('面包屑与懒加载导航', () => {
  it('进入目录才拉取；面包屑逐级可点、.. 上级可用（根禁用）', async () => {
    const listings: Record<string, RemoteEntry[]> = {
      '/': [dirEntry('home', '/home'), fileEntry('root.txt', 10)],
      '/home': [dirEntry('user', '/home/user')],
      '/home/user': [fileEntry('a.txt', 5)],
    }
    listMock.mockImplementation(async (_sessionId, path) => listings[path] ?? [])
    renderBrowser()

    await screen.findByTestId('remote-entry-home')
    expect(listMock).toHaveBeenCalledTimes(1)
    fireEvent.click(rowOf('home'))
    await screen.findByTestId('remote-entry-user')
    expect(listMock).toHaveBeenCalledTimes(2)
    fireEvent.click(rowOf('user'))
    await screen.findByTestId('remote-entry-a.txt')
    expect(listMock).toHaveBeenCalledTimes(3)
    expect(listMock.mock.calls).toEqual([
      [SESSION_ID, '/'],
      [SESSION_ID, '/home'],
      [SESSION_ID, '/home/user'],
    ])

    const nav = screen.getByRole('navigation', { name: '路径' })
    expect(within(nav).getByRole('button', { name: '/' })).toBeTruthy()
    expect(within(nav).getByRole('button', { name: 'home' })).toBeTruthy()
    expect(within(nav).getByRole('button', { name: 'user' })).toBeTruthy()
    expect(
      (within(nav).getByRole('button', { name: '上级目录' }) as HTMLButtonElement).disabled,
    ).toBe(false)

    // 面包屑路径段逐级导航：/home/user → /home。
    fireEvent.click(within(nav).getByRole('button', { name: 'home' }))
    await screen.findByTestId('remote-entry-user')
    expect(listMock.mock.calls.at(-1)).toEqual([SESSION_ID, '/home'])
    expect(within(nav).queryByRole('button', { name: 'user' })).toBeNull()

    // .. 上级：/home → /；根处上级按钮禁用。
    fireEvent.click(within(nav).getByRole('button', { name: '上级目录' }))
    await screen.findByTestId('remote-entry-home')
    expect(listMock.mock.calls.at(-1)).toEqual([SESSION_ID, '/'])
    expect(within(nav).getByRole('button', { name: '上级目录' })).toBeTruthy()
    expect(
      (within(nav).getByRole('button', { name: '上级目录' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(within(nav).queryByRole('button', { name: 'home' })).toBeNull()
  })
})

describe('管理动作（应用内对话框，禁止原生 prompt/confirm）', () => {
  it('新建目录：对话框校验非空/不含 /，按当前路径拼接调用 remote_mkdir 并刷新', async () => {
    const nativePrompt = vi.spyOn(window, 'prompt')
    listMock.mockResolvedValue([dirEntry('home', '/home')])
    renderBrowser()

    await screen.findByTestId('remote-entry-home')
    fireEvent.click(rowOf('home'))
    await screen.findByTestId('remote-entry-home')

    fireEvent.click(screen.getByRole('button', { name: '新建目录' }))
    const dialog = screen.getByRole('dialog')
    const input = within(dialog).getByRole('textbox') as HTMLInputElement
    expect(input.value).toBe('')

    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }))
    expect(within(dialog).getByText('名称不能为空')).toBeTruthy()
    expect(mkdirMock).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'bad/name' } })
    expect(within(dialog).queryByText('名称不能为空')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }))
    expect(within(dialog).getByText('名称不能包含 /')).toBeTruthy()
    expect(mkdirMock).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'newdir' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(mkdirMock).toHaveBeenCalledTimes(1)
    expect(mkdirMock.mock.calls[0]).toEqual([SESSION_ID, '/home/newdir'])
    // 成功后刷新当前目录（/home 第二次拉取）。
    await waitFor(() =>
      expect(listMock.mock.calls.filter(([, path]) => path === '/home')).toHaveLength(2),
    )
    expect(nativePrompt).not.toHaveBeenCalled()
  })

  it('重命名：对话框预填当前名；目标不存在预检通过后调用 remote_rename 并刷新', async () => {
    listMock.mockResolvedValue([dirEntry('docs', '/docs'), fileEntry('a.txt', 10)])
    renderBrowser()

    await screen.findByTestId('remote-entry-docs')
    fireEvent.click(within(rowOf('docs')).getByRole('button', { name: '重命名' }))
    const dialog = screen.getByRole('dialog')
    const input = within(dialog).getByRole('textbox') as HTMLInputElement
    expect(input.value).toBe('docs')

    fireEvent.change(input, { target: { value: 'manual' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(existsMock).toHaveBeenCalledWith(SESSION_ID, '/manual'))
    expect(renameMock).toHaveBeenCalledTimes(1)
    expect(renameMock.mock.calls[0]).toEqual([SESSION_ID, '/docs', '/manual', false])
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
  })

  it('重命名目标已存在：仅弹覆盖确认（显示源/目标完整路径），未确认不调用 rename', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt', 10)])
    existsMock.mockResolvedValueOnce(true)
    renderBrowser()

    await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(within(rowOf('a.txt')).getByRole('button', { name: '重命名' }))
    const prompt = screen.getByRole('dialog')
    fireEvent.change(within(prompt).getByRole('textbox'), { target: { value: 'b.txt' } })
    fireEvent.click(within(prompt).getByRole('button', { name: '确定' }))

    await waitFor(() => expect(existsMock).toHaveBeenCalledWith(SESSION_ID, '/b.txt'))
    expect(renameMock).not.toHaveBeenCalled()
    const overwrite = screen.getByRole('alertdialog')
    expect(overwrite.textContent).toContain('目标「/b.txt」已存在')
    expect(overwrite.textContent).toContain('/a.txt')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('覆盖确认 → 以源/目标精确路径与 overwrite=true 调用 remote_rename', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt', 10)])
    existsMock.mockResolvedValueOnce(true)
    renderBrowser()

    await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(within(rowOf('a.txt')).getByRole('button', { name: '重命名' }))
    const prompt = screen.getByRole('dialog')
    fireEvent.change(within(prompt).getByRole('textbox'), { target: { value: 'b.txt' } })
    fireEvent.click(within(prompt).getByRole('button', { name: '确定' }))
    const overwrite = await screen.findByRole('alertdialog')
    fireEvent.click(within(overwrite).getByRole('button', { name: '覆盖' }))

    await waitFor(() => expect(renameMock).toHaveBeenCalledTimes(1))
    expect(renameMock.mock.calls[0]).toEqual([SESSION_ID, '/a.txt', '/b.txt', true])
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
    expect(existsMock).toHaveBeenCalledTimes(1)
  })

  it('覆盖确认后的替换失败：错误显示在 action-error（含回滚残留路径）', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt', 10)])
    existsMock.mockResolvedValueOnce(true)
    renameMock.mockRejectedValueOnce(
      'ssh error: ssh io error: sftp: Failure: Failure; rollback incomplete; ' +
        'source "/a.txt" is empty, content remains at ' +
        '"/b.txt.tktermial-token.rename-tmp" (.rename-tmp, rollback error: sftp: Failure)',
    )
    renderBrowser()

    await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(within(rowOf('a.txt')).getByRole('button', { name: '重命名' }))
    const prompt = screen.getByRole('dialog')
    fireEvent.change(within(prompt).getByRole('textbox'), { target: { value: 'b.txt' } })
    fireEvent.click(within(prompt).getByRole('button', { name: '确定' }))
    const overwrite = await screen.findByRole('alertdialog')
    fireEvent.click(within(overwrite).getByRole('button', { name: '覆盖' }))

    const bar = await screen.findByTestId('remote-action-error')
    expect(bar.textContent).toContain('操作失败')
    expect(bar.textContent).toContain('rollback incomplete')
    expect(bar.textContent).toContain('.rename-tmp')
    expect(bar.getAttribute('title')).toContain('/b.txt.tktermial-token.rename-tmp')
  })

  it('重命名目标预检失败：不发起重命名并显示错误条', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt', 10)])
    existsMock.mockRejectedValueOnce('stat failed')
    renderBrowser()

    await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(within(rowOf('a.txt')).getByRole('button', { name: '重命名' }))
    const prompt = screen.getByRole('dialog')
    fireEvent.change(within(prompt).getByRole('textbox'), { target: { value: 'b.txt' } })
    fireEvent.click(within(prompt).getByRole('button', { name: '确定' }))

    const bar = await screen.findByTestId('remote-action-error')
    expect(bar.textContent).toContain('操作失败：stat failed')
    expect(renameMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('删除：文件/目录分别措辞（含完整路径）；确认后调用 remote_remove，取消不调用', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm')
    listMock.mockResolvedValue([dirEntry('docs', '/docs'), fileEntry('a.txt', 10)])
    renderBrowser()

    await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(within(rowOf('a.txt')).getByRole('button', { name: '删除' }))
    const fileDialog = screen.getByRole('alertdialog')
    expect(within(fileDialog).getByText('删除文件「/a.txt」？')).toBeTruthy()
    fireEvent.click(within(fileDialog).getByRole('button', { name: '取消' }))
    expect(removeMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()

    fireEvent.click(within(rowOf('docs')).getByRole('button', { name: '删除' }))
    const dirDialog = screen.getByRole('alertdialog')
    expect(
      within(dirDialog).getByText('删除目录「/docs」及其全部内容？此操作不可撤销。'),
    ).toBeTruthy()
    fireEvent.click(within(dirDialog).getByRole('button', { name: '删除' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // 目录删除前复核父目录条目类型（remote_list('/')）。
    await waitFor(() =>
      expect(listMock.mock.calls.some(([, path]) => path === '/')).toBe(true),
    )
    await waitFor(() => expect(removeMock).toHaveBeenCalledTimes(1))
    expect(removeMock.mock.calls[0]).toEqual([SESSION_ID, '/docs', true])
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(3))
    expect(nativeConfirm).not.toHaveBeenCalled()
  })

  it('目录删除前复核类型：顶层已变为非目录（如 symlink 替换）→ 拒绝递归删除', async () => {
    listMock
      .mockResolvedValueOnce([dirEntry('docs', '/docs')])
      .mockResolvedValueOnce([
        { name: 'docs', path: '/docs', is_dir: false, size: 10 },
      ])
    renderBrowser()

    await screen.findByTestId('remote-entry-docs')
    fireEvent.click(within(rowOf('docs')).getByRole('button', { name: '删除' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除' }))

    const bar = await screen.findByTestId('remote-action-error')
    expect(bar.textContent).toContain('目标类型已变化')
    expect(bar.textContent).toContain('/docs')
    expect(removeMock).not.toHaveBeenCalled()
    expect(listMock.mock.calls).toHaveLength(2)
  })

  it('动作失败后工具栏刷新对账：列表反映真实状态且错误条保留', async () => {
    listMock.mockResolvedValue([])
    mkdirMock.mockRejectedValueOnce(new Error('mkdir denied'))
    renderBrowser()
    await screen.findByTestId('remote-empty')

    fireEvent.click(screen.getByRole('button', { name: '新建目录' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'x' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }))
    const bar = await screen.findByTestId('remote-action-error')

    // 动作结果不确定（如目录实际已创建）：显式刷新后列表反映真实状态；
    // 刷新不复位动作错误条（对账信息保留）。
    listMock.mockResolvedValueOnce([dirEntry('created', '/created')])
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))

    expect(await screen.findByTestId('remote-entry-created')).toBeTruthy()
    expect(screen.getByTestId('remote-action-error')).toBeTruthy()
    expect(bar.textContent).toContain('操作失败：mkdir denied')
  })

  it('右键菜单：行内提供重命名/删除；列表空白区提供新建目录；外部点击关闭', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt', 10)])
    renderBrowser()
    await screen.findByTestId('remote-entry-a.txt')

    fireEvent.contextMenu(rowOf('a.txt'))
    const rowMenu = document.querySelector('.ctx-menu') as HTMLElement
    expect(within(rowMenu).getByText('重命名')).toBeTruthy()
    expect(within(rowMenu).getByText('删除')).toBeTruthy()
    expect(within(rowMenu).queryByText('新建目录')).toBeNull()

    fireEvent.click(window)
    expect(document.querySelector('.ctx-menu')).toBeNull()

    fireEvent.contextMenu(screen.getByTestId('remote-list'))
    const blankMenu = document.querySelector('.ctx-menu') as HTMLElement
    expect(within(blankMenu).getByText('新建目录')).toBeTruthy()
    fireEvent.click(within(blankMenu).getByText('新建目录'))
    expect(document.querySelector('.ctx-menu')).toBeNull()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('管理动作失败：显示 i18n 错误条并保留原始错误 title', async () => {
    listMock.mockResolvedValue([])
    mkdirMock.mockRejectedValueOnce(new Error('mkdir denied'))
    renderBrowser()
    await screen.findByTestId('remote-empty')

    fireEvent.click(screen.getByRole('button', { name: '新建目录' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'x' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '确定' }))

    const bar = await screen.findByTestId('remote-action-error')
    expect(bar.textContent).toContain('操作失败：mkdir denied')
    expect(bar.getAttribute('title')).toBe('mkdir denied')
  })
})

describe('拖拽源（F5 Task 3 Pointer Events）', () => {
  it('行不再声明 HTML5 draggable；文件行登记内部拖拽，目录行不可拖拽', async () => {
    listMock.mockResolvedValue([dirEntry('docs', '/docs'), fileEntry('a.txt', 10)])
    renderBrowser()
    await screen.findByTestId('remote-entry-a.txt')

    const fileRow = rowOf('a.txt')
    expect(fileRow.getAttribute('draggable')).toBeNull()
    // 文件行按下 + 移动不抛错；无落点（jsdom 无 elementFromPoint）时静默取消。
    fireEvent.pointerDown(fileRow, {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 1, clientX: 20, clientY: 20 })
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 20, clientY: 20 })
    expect(screen.queryByTestId('remote-drop-notice')).toBeNull()

    const dirRow = rowOf('docs')
    expect(dirRow.getAttribute('draggable')).toBeNull()
    expect(dirRow.getAttribute('title')).toBe('目录请使用复选框选择后批量传输')
    // 目录行不登记拖拽源：按下移动不产生提示或动作。
    fireEvent.pointerDown(dirRow, {
      button: 0,
      pointerId: 2,
      clientX: 0,
      clientY: 0,
    })
    fireEvent.pointerMove(window, { buttons: 1, pointerId: 2, clientX: 20, clientY: 20 })
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 20, clientY: 20 })
    expect(screen.queryByTestId('remote-drop-notice')).toBeNull()
  })
})

describe('临时文件清理入口（F2b Task 2）', () => {
  it('有效会话按钮可用；打开对话框扫描当前路径（保护快照），删除后刷新列表并显示数量', async () => {
    listMock.mockResolvedValue([fileEntry('a.2.part', 1024)])
    protectedPathsMock.mockReturnValue(['/busy.1.part'])
    scanPartsMock.mockResolvedValueOnce([
      { name: 'a.2.part', path: '/a.2.part', size: 1024 },
    ])
    deletePartsMock.mockResolvedValueOnce({ deleted: ['a.2.part'], failed: [] })
    renderBrowser()

    await screen.findByTestId('remote-entry-a.2.part')
    const button = screen.getByRole('button', { name: '清理临时文件' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect(button.title).toBe('清理临时文件')

    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog', { name: '清理临时文件' })
    expect(protectedPathsMock).toHaveBeenCalledTimes(1)
    expect(scanPartsMock).toHaveBeenCalledWith(SESSION_ID, '/', ['/busy.1.part'])

    fireEvent.click(within(dialog).getByRole('button', { name: /删除选中/ }))
    await waitFor(() =>
      expect(deletePartsMock).toHaveBeenCalledWith(
        SESSION_ID,
        '/',
        ['a.2.part'],
        ['/busy.1.part'],
      ),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // 删除后刷新当前目录。
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('remote-cleanup-notice').textContent).toContain(
      '已清理 1 个临时文件',
    )
  })

  it('无效会话（无会话）：清理按钮禁用，title 说明会话已断开且不打开对话框', async () => {
    listMock.mockResolvedValue([])
    render(<RemoteBrowser hostId="bm-1" sessionId={0} />)
    await screen.findByTestId('remote-empty')

    const button = screen.getByRole('button', { name: '清理临时文件' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.title).toBe('会话已断开，无法清理临时文件')
    fireEvent.click(button)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(scanPartsMock).not.toHaveBeenCalled()
  })
})

describe('远端目录树（F4 Task 3：懒加载、导航与键盘）', () => {
  async function openTree(): Promise<HTMLElement> {
    fireEvent.click(screen.getByRole('button', { name: '目录树' }))
    return screen.findByTestId('remote-tree-panel')
  }

  function treeItem(name: string): HTMLElement {
    return screen.getByRole('treeitem', { name })
  }

  it('打开只拉取根目录、仅显示目录；展开懒加载一次，折叠再展开不重复请求', async () => {
    const listings: Record<string, RemoteEntry[]> = {
      '/': [dirEntry('docs'), dirEntry('empty'), fileEntry('a.txt', 10)],
      '/docs': [
        dirEntry('sub', '/docs/sub'),
        fileEntry('x.txt', 1, undefined, '/docs/x.txt'),
      ],
      '/docs/sub': [],
    }
    listMock.mockImplementation(async (_sessionId, path) => listings[path] ?? [])
    renderBrowser()
    await screen.findByTestId('remote-entry-a.txt')

    await openTree()
    await screen.findByRole('treeitem', { name: 'docs' })
    // 仅目录进入树；文件行不出现；展开前不请求子目录（不预取）。
    expect(screen.queryByRole('treeitem', { name: 'a.txt' })).toBeNull()
    expect(screen.queryByRole('treeitem', { name: 'x.txt' })).toBeNull()
    expect(listMock.mock.calls.filter(([, path]) => path === '/docs')).toHaveLength(0)

    const docs = treeItem('docs')
    fireEvent.click(within(docs).getByTitle('展开 docs'))
    await screen.findByRole('treeitem', { name: 'sub' })
    expect(screen.queryByRole('treeitem', { name: 'x.txt' })).toBeNull()
    expect(listMock.mock.calls.filter(([, path]) => path === '/docs')).toHaveLength(1)

    fireEvent.click(within(docs).getByTitle('收起 docs'))
    expect(screen.queryByRole('treeitem', { name: 'sub' })).toBeNull()
    fireEvent.click(within(docs).getByTitle('展开 docs'))
    expect(await screen.findByRole('treeitem', { name: 'sub' })).toBeTruthy()
    expect(listMock.mock.calls.filter(([, path]) => path === '/docs')).toHaveLength(1)
  })

  it('当前路径祖先自动展开并选中；当前路径自身展开；未涉及分支不请求', async () => {
    updateSftpViewContext(DEFAULT_CONTEXT_KEY, { remotePath: '/home/user' })
    const listings: Record<string, RemoteEntry[]> = {
      '/': [dirEntry('home', '/home'), dirEntry('srv', '/srv')],
      '/home': [dirEntry('user', '/home/user')],
      '/home/user': [],
    }
    listMock.mockImplementation(async (_sessionId, path) => listings[path] ?? [])
    renderBrowser()
    await screen.findByTestId('remote-empty')

    await openTree()
    const user = await screen.findByRole('treeitem', { name: 'user' })
    expect(user.getAttribute('aria-selected')).toBe('true')
    expect(treeItem('/').getAttribute('aria-expanded')).toBe('true')
    expect(treeItem('home').getAttribute('aria-expanded')).toBe('true')
    expect(user.getAttribute('aria-expanded')).toBe('true')
    // 仅当前路径链上的目录被拉取；兄弟分支不预取。
    expect(listMock.mock.calls.filter(([, path]) => path === '/home')).toHaveLength(1)
    expect(listMock.mock.calls.filter(([, path]) => path === '/srv')).toHaveLength(0)
    expect(screen.getByTestId('remote-tree-empty').textContent).toBe('空目录')
    // reveal 完成后选中节点滚入视口（block: nearest）。
    await waitFor(() =>
      expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: 'nearest' }),
    )
    expect(scrollIntoViewTargets).toContain('/home/user')
  })

  it('空态区分：仅含文件的目录显示“无子目录”而非“空目录”', async () => {
    const listings: Record<string, RemoteEntry[]> = {
      '/': [dirEntry('filesonly')],
      '/filesonly': [fileEntry('a.txt', 1, undefined, '/filesonly/a.txt')],
    }
    listMock.mockImplementation(async (_sessionId, path) => listings[path] ?? [])
    renderBrowser()
    await screen.findByTestId('remote-entry-filesonly')

    await openTree()
    const filesonly = await screen.findByRole('treeitem', { name: 'filesonly' })
    fireEvent.click(within(filesonly).getByTitle('展开 filesonly'))
    const noSubdirs = await screen.findByTestId('remote-tree-no-subdirs')
    expect(noSubdirs.textContent).toBe('无子目录')
    expect(noSubdirs.getAttribute('role')).toBe('status')
    expect(noSubdirs.getAttribute('aria-live')).toBe('polite')
    expect(within(filesonly).queryByTestId('remote-tree-empty')).toBeNull()
    expect(screen.queryByRole('treeitem', { name: 'a.txt' })).toBeNull()
  })

  it('roving tabindex：聚焦子节点后仅该节点 tabIndex=0，根节点 -1；方向键仍可移动', async () => {
    listMock.mockImplementation(async (_sessionId, path) =>
      path === '/' ? [dirEntry('docs'), dirEntry('other')] : [],
    )
    renderBrowser()
    await screen.findByTestId('remote-entry-docs')
    await openTree()
    await screen.findByRole('treeitem', { name: 'docs' })
    await waitFor(() => expect(document.activeElement).toBe(treeItem('/')))

    act(() => treeItem('docs').focus())
    expect(treeItem('docs').tabIndex).toBe(0)
    expect(treeItem('/').tabIndex).toBe(-1)

    fireEvent.keyDown(treeItem('docs'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(treeItem('other'))
    expect(treeItem('other').tabIndex).toBe(0)
    expect(treeItem('docs').tabIndex).toBe(-1)
  })

  it('过滤链接条目与不安全名称：只保留普通目录', async () => {
    const linkDir: RemoteEntry = { ...dirEntry('linkdir'), is_symlink: true }
    listMock.mockImplementation(async (_sessionId, path) =>
      path === '/'
        ? [
            dirEntry('normal'),
            linkDir,
            dirEntry('.', '/.'),
            dirEntry('..', '/..'),
            dirEntry('bad/name', '/bad/name'),
            dirEntry('bad\\name', '/bad\\name'),
          ]
        : [],
    )
    renderBrowser()
    await screen.findByTestId('remote-entry-normal')
    await openTree()
    await screen.findByRole('treeitem', { name: 'normal' })
    expect(
      screen
        .getAllByRole('treeitem')
        .map((item) => item.getAttribute('aria-label')),
    ).toEqual(['/', 'normal'])
    expect(screen.queryByRole('treeitem', { name: 'linkdir' })).toBeNull()
    expect(listMock.mock.calls.filter(([, path]) => path === '/linkdir')).toHaveLength(0)
  })

  it('路径深度超过上限时停止加入并显示上限提示', async () => {
    const segments = Array.from({ length: 65 }, (_, index) => `d${index + 1}`)
    updateSftpViewContext(DEFAULT_CONTEXT_KEY, {
      remotePath: `/${segments.join('/')}`,
    })
    listMock.mockImplementation(async (_sessionId, path) => {
      const depth = path.split('/').filter((segment) => segment !== '').length
      const next = `d${depth + 1}`
      return [dirEntry(next, path === '/' ? `/${next}` : `${path}/${next}`)]
    })
    renderBrowser()
    await screen.findByTestId('remote-entry-d66')

    await openTree()
    const limit = await screen.findByTestId('remote-tree-limit', undefined, {
      timeout: 5000,
    })
    expect(limit.textContent).toBe('目录树已达展开上限，部分目录未显示')
    // 根 + 深度 1..64，共 65 个节点；深度 65 的路径未加入。
    expect(screen.getAllByRole('treeitem')).toHaveLength(65)
  })

  it('关闭后旧路径链不再继续请求祖先；重开按新会话重新加载', async () => {
    updateSftpViewContext(DEFAULT_CONTEXT_KEY, { remotePath: '/a/b' })
    const rootGate = deferred<RemoteEntry[]>()
    let rootCalls = 0
    listMock.mockImplementation((_sessionId, path) => {
      if (path === '/') {
        rootCalls += 1
        return rootCalls === 1
          ? rootGate.promise
          : Promise.resolve([dirEntry('a', '/a')])
      }
      return Promise.resolve([])
    })
    renderBrowser()
    await screen.findByTestId('remote-empty')

    await openTree()
    const loading = await screen.findByTestId('remote-tree-loading')
    expect(loading.getAttribute('role')).toBe('status')
    expect(loading.getAttribute('aria-live')).toBe('polite')
    expect(listMock.mock.calls.filter(([, path]) => path === '/a')).toHaveLength(0)

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('remote-tree-panel')).toBeNull())

    await act(async () => {
      rootGate.resolve([dirEntry('a', '/a')])
      for (let index = 0; index < 5; index += 1) await Promise.resolve()
    })
    // 已取消的旧循环在 await 后停止：关闭期间不得请求祖先 /a。
    expect(listMock.mock.calls.filter(([, path]) => path === '/a')).toHaveLength(0)

    await openTree()
    await screen.findByRole('treeitem', { name: 'a' })
    await waitFor(() =>
      expect(listMock.mock.calls.filter(([, path]) => path === '/a')).toHaveLength(1),
    )
  })

  it('点击树节点导航当前路径，选中态与面包屑/列表同步', async () => {
    const listings: Record<string, RemoteEntry[]> = {
      '/': [dirEntry('docs')],
      '/docs': [dirEntry('sub', '/docs/sub'), fileEntry('a.txt', 1)],
      '/docs/sub': [fileEntry('deep.txt', 2, undefined, '/docs/sub/deep.txt')],
    }
    listMock.mockImplementation(async (_sessionId, path) => listings[path] ?? [])
    renderBrowser()
    await screen.findByTestId('remote-entry-docs')

    await openTree()
    const docs = await screen.findByRole('treeitem', { name: 'docs' })
    fireEvent.click(within(docs).getByTitle('展开 docs'))
    const sub = await screen.findByRole('treeitem', { name: 'sub' })

    fireEvent.click(sub)
    await waitFor(() =>
      expect(screen.getByTestId('remote-browser').getAttribute('data-path')).toBe(
        '/docs/sub',
      ),
    )
    expect(await screen.findByTestId('remote-entry-deep.txt')).toBeTruthy()
    expect(treeItem('sub').getAttribute('aria-selected')).toBe('true')
    expect(treeItem('docs').getAttribute('aria-selected')).toBe('false')
    const nav = screen.getByRole('navigation', { name: '路径' })
    expect(within(nav).getByRole('button', { name: 'sub' })).toBeTruthy()
  })

  it('空目录显示空态；读取失败显示错误与重试，重试成功后加载子目录', async () => {
    let brokenCalls = 0
    listMock.mockImplementation(async (_sessionId, path) => {
      if (path === '/') return [dirEntry('empty'), dirEntry('broken')]
      if (path === '/empty') return []
      if (path === '/broken') {
        brokenCalls += 1
        if (brokenCalls === 1) throw new Error('listing failed')
        return [dirEntry('fixed', '/broken/fixed')]
      }
      return []
    })
    renderBrowser()
    await screen.findByTestId('remote-entry-empty')

    await openTree()
    const empty = await screen.findByRole('treeitem', { name: 'empty' })
    fireEvent.click(within(empty).getByTitle('展开 empty'))
    const emptyState = await screen.findByTestId('remote-tree-empty')
    expect(emptyState.textContent).toBe('空目录')

    const broken = treeItem('broken')
    fireEvent.click(within(broken).getByTitle('展开 broken'))
    const errorBox = await screen.findByTestId('remote-tree-error')
    expect(errorBox.textContent).toContain('目录读取失败：listing failed')
    expect(errorBox.getAttribute('title')).toBe('listing failed')
    expect(errorBox.getAttribute('role')).toBe('status')
    expect(errorBox.getAttribute('aria-live')).toBe('polite')

    fireEvent.click(within(errorBox).getByRole('button', { name: '重试' }))
    expect(await screen.findByRole('treeitem', { name: 'fixed' })).toBeTruthy()
    expect(screen.queryByTestId('remote-tree-error')).toBeNull()
    expect(listMock.mock.calls.filter(([, path]) => path === '/broken')).toHaveLength(2)
  })

  it('sessionId 变化重置树并重新按新会话加载根目录', async () => {
    listMock.mockImplementation(async (sessionId, path) => {
      if (path !== '/') return []
      return sessionId === SESSION_ID
        ? [dirEntry('alpha', '/alpha')]
        : [dirEntry('beta', '/beta')]
    })
    const view = render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await screen.findByTestId('remote-entry-alpha')
    await openTree()
    await screen.findByRole('treeitem', { name: 'alpha' })

    view.rerender(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID + 1} />)
    expect(await screen.findByRole('treeitem', { name: 'beta' })).toBeTruthy()
    expect(screen.queryByRole('treeitem', { name: 'alpha' })).toBeNull()
    expect(screen.getByTestId('remote-tree-panel')).toBeTruthy()
    expect(
      listMock.mock.calls.some(
        ([sessionId, path]) => sessionId === SESSION_ID + 1 && path === '/',
      ),
    ).toBe(true)
  })

  it('Esc/点外/关闭按钮关闭面板，焦点返回目录树按钮', async () => {
    renderBrowser()
    await screen.findByTestId('remote-empty')
    const trigger = screen.getByRole('button', { name: '目录树' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')

    await openTree()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    await waitFor(() => expect(document.activeElement).toBe(treeItem('/')))

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('remote-tree-panel')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    await openTree()
    // 点面板外：jsdom 不模拟 mousedown 默认聚焦，显式聚焦外部按钮模拟
    // 浏览器默认行为覆盖同步 focus（D-FAIL-2 的实机现象）。
    const outside = screen.getByRole('button', { name: '刷新' })
    fireEvent.mouseDown(outside)
    outside.focus()
    await waitFor(() => expect(screen.queryByTestId('remote-tree-panel')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))

    await openTree()
    fireEvent.click(screen.getByRole('button', { name: '关闭目录树' }))
    await waitFor(() => expect(screen.queryByTestId('remote-tree-panel')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('Enter/Space 在树节点上只导航，不冒泡到全局键位；方向键不受影响', async () => {
    const globalKeys: string[] = []
    const onGlobalKey = (event: KeyboardEvent): void => {
      if (event.key === 'Enter' || event.key === ' ') globalKeys.push(event.key)
    }
    window.addEventListener('keydown', onGlobalKey)
    try {
      const listings: Record<string, RemoteEntry[]> = {
        '/': [dirEntry('docs'), dirEntry('other')],
        '/docs': [],
        '/other': [],
      }
      listMock.mockImplementation(async (_sessionId, path) => listings[path] ?? [])
      renderBrowser()
      await screen.findByTestId('remote-entry-docs')

      await openTree()
      await screen.findByRole('treeitem', { name: 'docs' })

      fireEvent.keyDown(treeItem('docs'), { key: 'Enter' })
      await waitFor(() =>
        expect(screen.getByTestId('remote-browser').getAttribute('data-path')).toBe(
          '/docs',
        ),
      )
      expect(globalKeys).toEqual([])

      fireEvent.keyDown(treeItem('docs'), { key: ' ' })
      await waitFor(() =>
        expect(screen.getByTestId('remote-browser').getAttribute('data-path')).toBe(
          '/docs',
        ),
      )
      expect(globalKeys).toEqual([])

      // 方向键仍正常移动，且不触发 Enter/Space 全局动作。
      fireEvent.keyDown(treeItem('docs'), { key: 'ArrowDown' })
      expect(document.activeElement).toBe(treeItem('other'))
      expect(globalKeys).toEqual([])
    } finally {
      window.removeEventListener('keydown', onGlobalKey)
    }
  })

  it('键盘：方向键移动/展开折叠，Enter 与 Space 导航', async () => {
    const listings: Record<string, RemoteEntry[]> = {
      '/': [dirEntry('docs'), dirEntry('other')],
      '/docs': [dirEntry('sub', '/docs/sub')],
      '/docs/sub': [],
      '/other': [],
    }
    listMock.mockImplementation(async (_sessionId, path) => listings[path] ?? [])
    renderBrowser()
    await screen.findByTestId('remote-entry-docs')

    await openTree()
    await screen.findByRole('treeitem', { name: 'docs' })
    await waitFor(() => expect(document.activeElement).toBe(treeItem('/')))

    fireEvent.keyDown(treeItem('/'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(treeItem('docs'))

    fireEvent.keyDown(treeItem('docs'), { key: 'ArrowRight' })
    expect(treeItem('docs').getAttribute('aria-expanded')).toBe('true')
    await screen.findByRole('treeitem', { name: 'sub' })
    fireEvent.keyDown(treeItem('docs'), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(treeItem('sub'))

    fireEvent.keyDown(treeItem('sub'), { key: 'Enter' })
    await waitFor(() =>
      expect(screen.getByTestId('remote-browser').getAttribute('data-path')).toBe(
        '/docs/sub',
      ),
    )
    // 当前路径自身自动展开；ArrowLeft 先折叠，再按一次回到父节点。
    await waitFor(() => expect(treeItem('sub').getAttribute('aria-expanded')).toBe('true'))
    fireEvent.keyDown(treeItem('sub'), { key: 'ArrowLeft' })
    expect(treeItem('sub').getAttribute('aria-expanded')).toBe('false')
    fireEvent.keyDown(treeItem('sub'), { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(treeItem('docs'))
    fireEvent.keyDown(treeItem('docs'), { key: 'ArrowLeft' })
    expect(treeItem('docs').getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('treeitem', { name: 'sub' })).toBeNull()

    fireEvent.keyDown(treeItem('docs'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(treeItem('other'))
    fireEvent.keyDown(treeItem('other'), { key: ' ' })
    await waitFor(() =>
      expect(screen.getByTestId('remote-browser').getAttribute('data-path')).toBe(
        '/other',
      ),
    )
  })

  it('CSS：面板绝对定位（不占窄栏宽度）、token 描边、宽度自适应', () => {
    const styles = css()
    expect(styles).toMatch(/\.remote-browser\s*\{[^}]*position:\s*relative/)
    expect(styles).toMatch(/\.sftp-tree-panel\s*\{[^}]*position:\s*absolute/)
    expect(styles).toMatch(
      /\.sftp-tree-panel\s*\{[^}]*width:\s*min\(320px,\s*calc\(100%\s*-\s*8px\)\)/,
    )
    expect(styles).toMatch(/\.sftp-tree-panel\s*\{[^}]*border:\s*1px solid var\(--line\)/)
    expect(styles).toMatch(
      /\.sftp-tree-node:focus-visible\s*>\s*\.sftp-tree-row\s*\{[^}]*outline:\s*1px solid var\(--focus-ring\)/,
    )
    // 焦点描边不得再围住整个 treeitem（展开后会框住整棵子树）。
    expect(styles).not.toMatch(/\.sftp-tree-node:focus-visible\s*\{/)
    expect(styles).toMatch(/\.sftp-tree-node\[aria-selected="true"\][^{]*\{[^}]*var\(--sel\)/)
  })
})

describe('H1 R4：菜单关闭（M2）与键盘入口', () => {
  it('菜单打开时点击行内 stopPropagation 按钮：捕获监听关闭菜单且按钮动作执行', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt', 10)])
    renderBrowser()
    await screen.findByTestId('remote-entry-a.txt')

    fireEvent.contextMenu(rowOf('a.txt'))
    expect(document.querySelector('.ctx-menu')).toBeTruthy()
    // 行内动作按钮的 click 会 stopPropagation；共享 ContextMenu 在 window
    // 捕获阶段关闭，不受影响。
    const rename = within(rowOf('a.txt')).getByRole('button', { name: '重命名' })
    fireEvent.pointerDown(rename)
    fireEvent.click(rename)
    expect(document.querySelector('.ctx-menu')).toBeNull()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('外部按钮关闭后菜单焦点不残留；行菜单首项聚焦、Esc 回焦行（真实焦点路径）', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt', 10)])
    renderBrowser()
    await screen.findByTestId('remote-entry-a.txt')
    const row = rowOf('a.txt')

    // 行可聚焦（roving：首行 Tab 停靠），Shift+F10 打开行菜单。
    expect(row.tabIndex).toBe(0)
    row.focus()
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true })
    const menu = screen.getByRole('menu', { name: '文件操作' })
    expect(document.activeElement).toBe(
      within(menu).getByRole('menuitem', { name: '在资源管理器中显示' }),
    )
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(document.activeElement).toBe(row)

    // 外部普通按钮（无 stopPropagation）同样关闭。
    fireEvent.contextMenu(row)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.pointerDown(screen.getByRole('button', { name: '刷新' }))
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
