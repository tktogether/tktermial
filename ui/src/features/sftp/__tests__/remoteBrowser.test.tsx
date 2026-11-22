//! 远端浏览器测试（M2a Task 7，TDD Step 1）：
//!
//! - 列表：`remote_list` 拉取当前路径；行 = 图标 + 名称（单行 ellipsis +
//!   title 全名）+ 大小（等宽 dim，右对齐）+ 修改时间（dim）；目录优先顺序
//!   由后端给出，前端原序渲染不重排；
//! - 懒加载：进入目录才拉取子内容，无预取；
//! - 面包屑：`/` 根、路径段逐级、`..` 上级按钮；当前路径由组件维护；
//! - 管理动作：新建目录/重命名走应用内输入对话框（非空/不含 `/` 校验），
//!   删除走 ConfirmDialog（文件/目录分别措辞）；全部经 task 1 后端命令；
//! - 状态：loading 骨架、empty、error（i18n 原因 + 原始错误 title + 重试）；
//! - 拖拽源：文件行 draggable 且 `application/x-tk-remote` 携带
//!   `{path,name,is_dir}`；目录行 v1 禁止拖拽并以 title 提示。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RemoteBrowser from '../RemoteBrowser'
import {
  listRemoteDirectory,
  mkdirRemote,
  removeRemote,
  renameRemote,
  type RemoteEntry,
} from '../transferApi'
import { formatLastConnected } from '../../connections/time-format'
import '../../../i18n'

vi.mock('../transferApi', () => ({
  listRemoteDirectory: vi.fn(),
  mkdirRemote: vi.fn(),
  renameRemote: vi.fn(),
  removeRemote: vi.fn(),
}))

const listMock = vi.mocked(listRemoteDirectory)
const mkdirMock = vi.mocked(mkdirRemote)
const renameMock = vi.mocked(renameRemote)
const removeMock = vi.mocked(removeRemote)

const SESSION_ID = 7

function dirEntry(name: string, path = `/${name}`): RemoteEntry {
  return { name, path, is_dir: true, size: 0 }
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

beforeEach(() => {
  listMock.mockReset()
  listMock.mockResolvedValue([])
  mkdirMock.mockReset()
  mkdirMock.mockResolvedValue(undefined)
  renameMock.mockReset()
  renameMock.mockResolvedValue(undefined)
  removeMock.mockReset()
  removeMock.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('远端列表渲染（后端顺序透传，前端不重排）', () => {
  it('图标/名称（ellipsis + title 全名）/大小（等宽右对齐）/修改时间；目录在前顺序原样', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 22, 12, 0, 0))
    const mtime = new Date(2026, 10, 22, 9, 5, 0).getTime() / 1000
    // 后端已保证目录优先，文件按名称序；此处刻意给反字典序的 zeta/alpha，
    // 断言前端完全按后端顺序渲染（不重排）。
    listMock.mockResolvedValueOnce([
      dirEntry('docs'),
      fileEntry('zeta.txt', 1536, mtime),
      fileEntry('alpha.txt', 1024),
    ])
    renderBrowser()

    await screen.findByTestId('remote-entry-docs')
    const rows = Array.from(screen.getByTestId('remote-list').querySelectorAll('.sftp-row'))
    expect(rows.map((row) => row.querySelector('.sftp-name')?.textContent)).toEqual([
      'docs',
      'zeta.txt',
      'alpha.txt',
    ])
    expect(rows[0].getAttribute('data-is-dir')).toBe('1')
    expect(rows[1].getAttribute('data-is-dir')).toBe('0')

    // 名称单行 ellipsis 由名称元素承载 title 全名。
    expect(rows[1].querySelector('.sftp-name')?.getAttribute('title')).toBe('zeta.txt')
    // 大小：文件格式化为字节文本，目录以占位符呈现；修改时间按本地时区。
    expect(rows[1].querySelector('.sftp-size')?.textContent).toBe('1.5 KB')
    expect(rows[0].querySelector('.sftp-size')?.textContent).toBe('—')
    expect(rows[1].querySelector('.sftp-mtime')?.textContent).toBe(formatLastConnected(mtime))
    expect(rows[2].querySelector('.sftp-mtime')?.textContent).toBe('—')
  })

  it('CSS：行高 36px、悬停 --sel、名称单行 ellipsis', () => {
    const styles = css()
    expect(styles).toMatch(/\.sftp-row\s*\{[^}]*height:\s*36px/)
    expect(styles).toMatch(/\.sftp-row:hover\s*\{[^}]*background:\s*var\(--sel\)/)
    expect(styles).toMatch(/\.sftp-name\s*\{[^}]*text-overflow:\s*ellipsis/)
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
    listMock.mockRejectedValueOnce(new Error('permission denied'))
    listMock.mockResolvedValueOnce([dirEntry('docs')])
    renderBrowser()

    const errorBox = await screen.findByTestId('remote-error')
    expect(within(errorBox).getByText('目录读取失败：permission denied')).toBeTruthy()
    expect(errorBox.querySelector('.sftp-error-text')?.getAttribute('title')).toBe(
      'permission denied',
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

  it('重命名：对话框预填当前名；提交调用 remote_rename（当前目录拼接）并刷新', async () => {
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
    expect(renameMock).toHaveBeenCalledTimes(1)
    expect(renameMock.mock.calls[0]).toEqual([SESSION_ID, '/docs', '/manual'])
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
  })

  it('删除：文件/目录分别措辞；ConfirmDialog 确认后调用 remote_remove，取消不调用', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm')
    listMock.mockResolvedValue([dirEntry('docs', '/docs'), fileEntry('a.txt', 10)])
    renderBrowser()

    await screen.findByTestId('remote-entry-a.txt')
    fireEvent.click(within(rowOf('a.txt')).getByRole('button', { name: '删除' }))
    const fileDialog = screen.getByRole('alertdialog')
    expect(within(fileDialog).getByText('删除文件「a.txt」？')).toBeTruthy()
    fireEvent.click(within(fileDialog).getByRole('button', { name: '取消' }))
    expect(removeMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()

    fireEvent.click(within(rowOf('docs')).getByRole('button', { name: '删除' }))
    const dirDialog = screen.getByRole('alertdialog')
    expect(
      within(dirDialog).getByText('删除目录「docs」及其全部内容？此操作不可撤销。'),
    ).toBeTruthy()
    fireEvent.click(within(dirDialog).getByRole('button', { name: '删除' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(removeMock).toHaveBeenCalledTimes(1)
    expect(removeMock.mock.calls[0]).toEqual([SESSION_ID, '/docs', true])
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
    expect(nativeConfirm).not.toHaveBeenCalled()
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

describe('拖拽源（Task 9 交接）', () => {
  it('文件行 draggable，dataTransfer 携带 {path,name,is_dir}；目录行不可拖拽并提示', async () => {
    listMock.mockResolvedValue([dirEntry('docs', '/docs'), fileEntry('a.txt', 10)])
    renderBrowser()
    await screen.findByTestId('remote-entry-a.txt')

    const fileRow = rowOf('a.txt')
    expect(fileRow.getAttribute('draggable')).toBe('true')
    const setData = vi.fn()
    fireEvent.dragStart(fileRow, {
      dataTransfer: { setData } as unknown as DataTransfer,
    })
    expect(setData).toHaveBeenCalledTimes(1)
    const [type, payload] = setData.mock.calls[0] as [string, string]
    expect(type).toBe('application/x-tk-remote')
    expect(JSON.parse(payload)).toEqual({ path: '/a.txt', name: 'a.txt', is_dir: false })

    const dirRow = rowOf('docs')
    expect(dirRow.getAttribute('draggable')).toBe('false')
    expect(dirRow.getAttribute('title')).toBe('目录传输 M2a 之后')
  })
})
