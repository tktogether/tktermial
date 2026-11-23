//! 本地浏览器 / 双栏测试（M2a Task 8，TDD）：
//!
//! - 本地列表：`homeDir()` 起始路径 + `local_list_dir` 拉取；行 = 图标 +
//!   名称（单行 ellipsis + title 全名）+ 大小（目录占位）；目录优先顺序由
//!   后端给出，前端原序渲染不重排；
//! - 导航：点击目录进入、`..` 返回上级、根路径上级按钮禁用；
//! - 状态：loading 骨架、empty（此目录为空）、error（分类 i18n 原因 +
//!   原始错误 title + 重试）；`homeDir()` 失败显示可重试错误且不静默空列表；
//! - 拖拽源（Task 9 交接）：文件与目录行都为 draggable，
//!   `application/x-tk-local` 携带 JSON `{path,name,isDir,size}`；
//! - DualPane：左本地右远端固定 50/50 结构，两侧预留 `data-drag-over`
//!   钩子（本任务不实现跨栏 drop）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { homeDir } from '@tauri-apps/api/path'
import DualPane from '../DualPane'
import LocalBrowser, { LOCAL_DRAG_MIME } from '../LocalBrowser'
import { listLocalDirectory, listRemoteDirectory, type LocalEntry } from '../transferApi'
import '../../../i18n'

vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn() }))
vi.mock('../transferApi', () => ({
  listLocalDirectory: vi.fn(),
  listRemoteDirectory: vi.fn(),
}))

const homeMock = vi.mocked(homeDir)
const localListMock = vi.mocked(listLocalDirectory)
const remoteListMock = vi.mocked(listRemoteDirectory)

const HOME = '/home/user'

function dirEntry(name: string, path = `${HOME}/${name}`, size = 0): LocalEntry {
  return { name, path, is_dir: true, size }
}

function fileEntry(name: string, size: number, path = `${HOME}/${name}`): LocalEntry {
  return { name, path, is_dir: false, size }
}

function renderLocal() {
  return render(<LocalBrowser />)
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

beforeEach(() => {
  homeMock.mockReset()
  homeMock.mockResolvedValue(HOME)
  localListMock.mockReset()
  localListMock.mockResolvedValue([])
  remoteListMock.mockReset()
  remoteListMock.mockResolvedValue([])
})

afterEach(() => {
  cleanup()
})

describe('本地列表渲染（homeDir 起始，后端顺序透传）', () => {
  it('目录优先顺序原样渲染；名称 ellipsis + title 全名；文件大小格式化、目录占位', async () => {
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

    const rows = Array.from(screen.getByTestId('local-list').querySelectorAll('.sftp-row'))
    expect(rows.map((row) => row.querySelector('.sftp-name')?.textContent)).toEqual([
      'docs',
      'zeta.txt',
      'alpha.txt',
    ])
    expect(rows[0].getAttribute('data-is-dir')).toBe('1')
    expect(rows[1].getAttribute('data-is-dir')).toBe('0')

    // 显示完整优先：名称单行 ellipsis 由名称元素承载 title 全名。
    expect(rows[0].querySelector('.sftp-name')?.getAttribute('title')).toBe('docs')
    expect(rows[1].querySelector('.sftp-name')?.getAttribute('title')).toBe('zeta.txt')
    // 大小：文件格式化，目录以占位符呈现。
    expect(rows[0].querySelector('.sftp-size')?.textContent).toBe('—')
    expect(rows[1].querySelector('.sftp-size')?.textContent).toBe('1.5 KB')
    expect(rows[2].querySelector('.sftp-size')?.textContent).toBe('1 KB')
    expect(screen.getByTestId('local-browser').getAttribute('data-path')).toBe(HOME)
  })
})

describe('加载 / 空 / 错误状态', () => {
  it('空目录显示 i18n 空态与当前路径', async () => {
    renderLocal()
    await screen.findByTestId('local-empty')
    expect(screen.getByText('此目录为空')).toBeTruthy()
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

describe('拖拽源（Task 9 交接）', () => {
  it('文件与目录行都可拖拽，application/x-tk-local 携带 {path,name,isDir,size}', async () => {
    localListMock.mockResolvedValueOnce([dirEntry('docs'), fileEntry('zeta.txt', 1536)])
    renderLocal()
    await screen.findByTestId('local-entry-docs')

    const dirRow = rowOf('docs')
    const fileRow = rowOf('zeta.txt')
    expect(dirRow.getAttribute('draggable')).toBe('true')
    expect(fileRow.getAttribute('draggable')).toBe('true')

    const dirSetData = vi.fn()
    fireEvent.dragStart(dirRow, {
      dataTransfer: { setData: dirSetData } as unknown as DataTransfer,
    })
    const [dirType, dirPayload] = dirSetData.mock.calls[0] as [string, string]
    expect(dirType).toBe(LOCAL_DRAG_MIME)
    expect(LOCAL_DRAG_MIME).toBe('application/x-tk-local')
    expect(JSON.parse(dirPayload)).toEqual({
      path: `${HOME}/docs`,
      name: 'docs',
      isDir: true,
      size: 0,
    })

    const fileSetData = vi.fn()
    fireEvent.dragStart(fileRow, {
      dataTransfer: { setData: fileSetData } as unknown as DataTransfer,
    })
    const [fileType, filePayload] = fileSetData.mock.calls[0] as [string, string]
    expect(fileType).toBe(LOCAL_DRAG_MIME)
    expect(JSON.parse(filePayload)).toEqual({
      path: `${HOME}/zeta.txt`,
      name: 'zeta.txt',
      isDir: false,
      size: 1536,
    })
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

  it('本地浏览器 CSS：行高沿用 36px，名称 ellipsis（本地无修改时间列）', () => {
    const styles = css()
    expect(styles).toMatch(/\.local-browser\s*\{[^}]*display:\s*flex/)
    expect(styles).toMatch(
      /\.local-browser\s+\.sftp-row\s*\{[^}]*grid-template-columns:\s*16px minmax\(0, 1fr\) 64px/,
    )
    // 本地行无悬停动作区：悬停时大小不得被远端规则隐藏。
    expect(styles).toMatch(
      /\.local-browser\s+\.sftp-row:hover\s+\.sftp-size\s*\{[^}]*visibility:\s*visible/,
    )
  })
})
