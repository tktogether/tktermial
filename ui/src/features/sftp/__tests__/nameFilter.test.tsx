//! 名称过滤与隐藏文件开关测试（F5 Task 1，TDD）：
//!
//! - 过滤输入：大小写不敏感子串、中文、空格（不 trim）、清空按钮与 Esc；
//!   输入法组合期间的 Esc 不清空；
//! - 隐藏开关：本地点文件/`is_hidden` 标记（Windows 属性）、远端点文件；
//!   默认显示隐藏文件，关闭后隐藏；空态区分“无匹配结果”与“无可见文件”；
//! - 呈现规则：过滤先于排序，排序只作用于可见项；过滤不改变真实列表；
//! - 选择：过滤/隐藏变化后清理不可见路径；刷新/重试期间变化在加载完成后
//!   补裁剪；全选只选可见项；批量上传/删除只作用于可见选择；批量进行中
//!   过滤输入/清除/开关禁用；切换目录清空过滤（隐藏开关保留）；
//! - 上下文：过滤/开关按 contextKey 隔离，切回后恢复；
//! - 窄栏：280/520px 下过滤栏样式存在性检查（真实布局由 F5 Task 6 实机
//!   验收，jsdom 不做布局断言）。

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
import LocalBrowser from '../LocalBrowser'
import RemoteBrowser from '../RemoteBrowser'
import {
  enqueueTransferWithConflict,
  listLocalDirectory,
  listRemoteDirectory,
  removeRemote,
  type EnqueueResolution,
  type LocalEntry,
  type RemoteEntry,
} from '../transferApi'
import {
  getSftpViewContext,
  useSftpViewContextStore,
} from '../sftpViewContext'
import '../../../i18n'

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

vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn() }))
vi.mock('../transferApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../transferApi')>()
  return {
    ...actual,
    listLocalDirectory: hoistedLocal.listLocalDirectory,
    listLocalDirectoryWithPartial: hoistedLocal.listLocalDirectoryWithPartial,
    listRemoteDirectory: vi.fn(),
    enqueueTransferWithConflict: vi.fn(),
    removeRemote: vi.fn(),
  }
})

const homeMock = vi.mocked(homeDir)
const localListMock = vi.mocked(listLocalDirectory)
const remoteListMock = vi.mocked(listRemoteDirectory)
const enqueueMock = vi.mocked(enqueueTransferWithConflict)
const removeMock = vi.mocked(removeRemote)

const HOME = '/home/user'
const SESSION_ID = 7

function localFile(
  name: string,
  extra: Partial<LocalEntry> = {},
): LocalEntry {
  return { name, path: `${HOME}/${name}`, is_dir: false, size: 10, ...extra }
}

function localDir(name: string, extra: Partial<LocalEntry> = {}): LocalEntry {
  return { name, path: `${HOME}/${name}`, is_dir: true, size: 0, ...extra }
}

function remoteFile(
  name: string,
  extra: Partial<RemoteEntry> = {},
): RemoteEntry {
  return { name, path: `/${name}`, is_dir: false, size: 10, ...extra }
}

function remoteDir(name: string, extra: Partial<RemoteEntry> = {}): RemoteEntry {
  return { name, path: `/${name}`, is_dir: true, size: 0, ...extra }
}

function renderLocal(props: Partial<ComponentProps<typeof LocalBrowser>> = {}) {
  return render(<LocalBrowser sessionId={SESSION_ID} {...props} />)
}

function renderRemote(
  props: Partial<ComponentProps<typeof RemoteBrowser>> = {},
) {
  return render(
    <RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} {...props} />,
  )
}

/** 手动控制 promise 的 resolve/reject（加载中/批量挂起断言用）。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function localFilterInput(): HTMLInputElement {
  return screen.getByTestId('local-filter-input') as HTMLInputElement
}

function remoteFilterInput(): HTMLInputElement {
  return screen.getByTestId('remote-filter-input') as HTMLInputElement
}

function localRowNames(): string[] {
  const list = screen.queryByTestId('local-list')
  if (list === null) return []
  return Array.from(list.querySelectorAll('.sftp-row')).map(
    (row) => row.querySelector('.sftp-name')?.textContent ?? '',
  )
}

function remoteRowNames(): string[] {
  const list = screen.queryByTestId('remote-list')
  if (list === null) return []
  return Array.from(list.querySelectorAll('.sftp-row')).map(
    (row) => row.querySelector('.sftp-name')?.textContent ?? '',
  )
}

function css(): string {
  return readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
    'utf-8',
  )
}

beforeEach(() => {
  useSftpViewContextStore.getState().reset()
  window.localStorage.clear()
  homeMock.mockReset()
  homeMock.mockResolvedValue(HOME)
  localListMock.mockReset()
  localListMock.mockResolvedValue([])
  remoteListMock.mockReset()
  remoteListMock.mockResolvedValue([])
  enqueueMock.mockReset()
  enqueueMock.mockResolvedValue({
    outcome: 'queued',
    results: [{ id: 1 }],
  } satisfies EnqueueResolution)
  removeMock.mockReset()
  removeMock.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
})

describe('本地：名称过滤（大小写/中文/空格）与排序组合', () => {
  const ENTRIES: LocalEntry[] = [
    localFile('季度报告.md', { mtime_secs: 100 }),
    localFile('报告.txt', { mtime_secs: 200 }),
    localFile('Alpha.TXT', { mtime_secs: 300 }),
    localFile('my notes.txt', { mtime_secs: 50 }),
    localDir('docs', { mtime_secs: 400 }),
  ]

  it('大小写不敏感、中文匹配；过滤先于排序（只排序可见项）', async () => {
    localListMock.mockResolvedValue(ENTRIES)
    renderLocal()
    await screen.findByTestId('local-entry-docs')
    expect(localRowNames()).toEqual([
      'Alpha.TXT',
      'docs',
      'my notes.txt',
      '季度报告.md',
      '报告.txt',
    ])

    // 中文过滤：只保留两个含“报告”的条目，按名称升序。
    fireEvent.change(localFilterInput(), { target: { value: '报告' } })
    expect(localRowNames()).toEqual(['季度报告.md', '报告.txt'])
    expect(localFilterInput().value).toBe('报告')

    // 切到修改时间降序：只对可见项排序（报告.txt 200 > 季度报告.md 100）。
    fireEvent.click(screen.getByTestId('local-sort-mtime'))
    fireEvent.click(screen.getByTestId('local-sort-mtime'))
    expect(localRowNames()).toEqual(['报告.txt', '季度报告.md'])

    // 大小写不敏感：txt 同时匹配 .TXT 与 .txt。
    fireEvent.change(localFilterInput(), { target: { value: 'txt' } })
    expect(localRowNames()).toEqual([
      'Alpha.TXT',
      '报告.txt',
      'my notes.txt',
    ])

    // 空格是有效字符：前导空格匹配“ notes”，尾随空格不 trim。
    fireEvent.change(localFilterInput(), {
      target: { value: ' notes' },
    })
    expect(localRowNames()).toEqual(['my notes.txt'])
    fireEvent.change(localFilterInput(), { target: { value: 'notes ' } })
    expect(localRowNames()).toEqual([])
    expect(screen.getByTestId('local-filter-empty')).toBeTruthy()
  })

  it('清空按钮与 Esc 清除过滤；输入法组合期间的 Esc 不清空', async () => {
    localListMock.mockResolvedValue(ENTRIES)
    renderLocal()
    await screen.findByTestId('local-entry-docs')

    fireEvent.change(localFilterInput(), { target: { value: 'docs' } })
    expect(localRowNames()).toEqual(['docs'])
    fireEvent.click(screen.getByTestId('local-filter-clear'))
    expect(localFilterInput().value).toBe('')
    expect(localRowNames()).toHaveLength(5)
    expect(getSftpViewContext('default').localNameFilter).toBe('')

    fireEvent.change(localFilterInput(), { target: { value: '报告' } })
    fireEvent(
      localFilterInput(),
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
    )
    expect(localFilterInput().value).toBe('报告')
    fireEvent.keyDown(localFilterInput(), { key: 'Escape' })
    expect(localFilterInput().value).toBe('')
    expect(localRowNames()).toHaveLength(5)
    // 清除后焦点仍在过滤输入（可继续输入）。
    expect(document.activeElement).toBe(localFilterInput())
  })
})

describe('本地：隐藏文件开关（点文件与 is_hidden 标记）', () => {
  it('默认显示隐藏；关闭后点文件与后端隐藏标记都不呈现；重开恢复', async () => {
    localListMock.mockResolvedValue([
      localFile('.env'),
      localFile('desktop.ini', { is_hidden: true }),
      localFile('a.txt'),
    ])
    renderLocal()
    await screen.findByTestId('local-entry-a.txt')
    expect(localRowNames()).toEqual(['.env', 'a.txt', 'desktop.ini'])
    const toggle = screen.getByTestId('local-show-hidden')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('local-browser').getAttribute('data-show-hidden')).toBe(
      '1',
    )

    fireEvent.click(toggle)
    expect(localRowNames()).toEqual(['a.txt'])
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(getSftpViewContext('default').localShowHidden).toBe(false)
    expect(screen.getByTestId('local-browser').getAttribute('data-show-hidden')).toBe(
      '0',
    )

    fireEvent.click(toggle)
    expect(localRowNames()).toEqual(['.env', 'a.txt', 'desktop.ini'])
    expect(getSftpViewContext('default').localShowHidden).toBe(true)
  })

  it('仅因隐藏而无可见项：显示“无可见文件”+ 显示隐藏文件动作，不显示目录错误', async () => {
    localListMock.mockResolvedValue([localFile('.env')])
    renderLocal()
    await screen.findByTestId('local-entry-.env')

    fireEvent.click(screen.getByTestId('local-show-hidden'))
    const empty = screen.getByTestId('local-hidden-empty')
    expect(empty.textContent).toContain('无可见文件')
    expect(screen.queryByTestId('local-empty')).toBeNull()
    expect(screen.queryByTestId('local-error')).toBeNull()

    fireEvent.click(screen.getByTestId('local-show-hidden-empty'))
    expect(await screen.findByTestId('local-entry-.env')).toBeTruthy()
    expect(screen.getByTestId('local-show-hidden').getAttribute('aria-pressed')).toBe(
      'true',
    )
  })

  it('过滤无匹配：显示“无匹配结果”+ 清除筛选；真实列表未被改变', async () => {
    localListMock.mockResolvedValue([localFile('a.txt'), localDir('docs')])
    renderLocal()
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.change(localFilterInput(), { target: { value: 'zzz' } })
    const empty = screen.getByTestId('local-filter-empty')
    expect(empty.textContent).toContain('无匹配结果')
    expect(screen.queryByTestId('local-empty')).toBeNull()
    expect(screen.queryByTestId('local-error')).toBeNull()

    fireEvent.click(screen.getByTestId('local-filter-clear-empty'))
    expect(localFilterInput().value).toBe('')
    expect(localRowNames()).toEqual(['a.txt', 'docs'])
    // 清除动作后不重新请求目录（过滤只影响呈现）。
    expect(localListMock).toHaveBeenCalledTimes(1)
  })
})

describe('本地：选择清理、全选与批量目标', () => {
  it('过滤后清理不可见选择；全选只选可见项', async () => {
    localListMock.mockResolvedValue([
      localFile('a.txt'),
      localFile('b.txt'),
      localFile('.env'),
    ])
    renderLocal()
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(getSftpViewContext('default').localSelectedPaths).toEqual([
      `${HOME}/.env`,
      `${HOME}/a.txt`,
      `${HOME}/b.txt`,
    ])
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 3 项')

    // 过滤只留下 a.txt：其余已选项立即从选择集移除。
    fireEvent.change(localFilterInput(), { target: { value: 'a' } })
    expect(getSftpViewContext('default').localSelectedPaths).toEqual([
      `${HOME}/a.txt`,
    ])
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')

    // 清空过滤不会恢复已移除的路径；全选再次只作用于全部可见项。
    fireEvent.change(localFilterInput(), { target: { value: '' } })
    expect(getSftpViewContext('default').localSelectedPaths).toEqual([
      `${HOME}/a.txt`,
    ])
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(getSftpViewContext('default').localSelectedPaths).toHaveLength(3)
  })

  it('关闭隐藏开关后隐藏项移出选择；批量上传只入队可见选择', async () => {
    localListMock.mockResolvedValue([
      localFile('a.txt'),
      localFile('b.txt'),
      localFile('.env'),
    ])
    renderLocal({ peerPath: '/remote' })
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(getSftpViewContext('default').localSelectedPaths).toHaveLength(3)

    fireEvent.click(screen.getByTestId('local-show-hidden'))
    expect(getSftpViewContext('default').localSelectedPaths).toEqual([
      `${HOME}/a.txt`,
      `${HOME}/b.txt`,
    ])
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 2 项')

    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))
    await screen.findByTestId('local-batch-notice')
    expect(enqueueMock).toHaveBeenCalledTimes(2)
    const jobs = enqueueMock.mock.calls.map(
      ([job]) => `${job.local_path} -> ${job.remote_path}`,
    )
    expect(jobs).toEqual([
      `${HOME}/a.txt -> /remote/a.txt`,
      `${HOME}/b.txt -> /remote/b.txt`,
    ])
  })

  it('切换目录清空名称过滤；隐藏开关跨目录保留', async () => {
    localListMock.mockImplementation(async (path) => {
      if (path === HOME) return [localDir('docs'), localFile('a.txt')]
      return [localFile('inside.txt', { path: `${HOME}/docs/inside.txt` })]
    })
    renderLocal()
    await screen.findByTestId('local-entry-docs')

    fireEvent.change(localFilterInput(), { target: { value: 'doc' } })
    fireEvent.click(screen.getByTestId('local-show-hidden'))
    expect(localFilterInput().value).toBe('doc')
    expect(localRowNames()).toEqual(['docs'])

    fireEvent.click(screen.getByTestId('local-entry-docs'))
    expect(await screen.findByTestId('local-entry-inside.txt')).toBeTruthy()
    expect(localFilterInput().value).toBe('')
    expect(getSftpViewContext('default').localNameFilter).toBe('')
    expect(getSftpViewContext('default').localShowHidden).toBe(false)
    expect(screen.getByTestId('local-show-hidden').getAttribute('aria-pressed')).toBe(
      'false',
    )
  })
})

describe('本地：过滤/开关按 contextKey 隔离', () => {
  it('不同上下文互不影响；切回后恢复过滤与隐藏开关', async () => {
    localListMock.mockResolvedValue([localFile('a.txt'), localFile('.env')])
    const first = renderLocal({ contextKey: 'filter-a' })
    await screen.findByTestId('local-entry-a.txt')
    fireEvent.change(localFilterInput(), { target: { value: 'a' } })
    fireEvent.click(screen.getByTestId('local-show-hidden'))
    expect(getSftpViewContext('filter-a')).toMatchObject({
      localNameFilter: 'a',
      localShowHidden: false,
    })
    first.unmount()

    const second = renderLocal({ contextKey: 'filter-b' })
    await screen.findByTestId('local-entry-.env')
    expect(localFilterInput().value).toBe('')
    expect(screen.getByTestId('local-show-hidden').getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect(getSftpViewContext('filter-b').localNameFilter).toBe('')
    second.unmount()

    renderLocal({ contextKey: 'filter-a' })
    await screen.findByTestId('local-entry-a.txt')
    expect(localFilterInput().value).toBe('a')
    expect(screen.getByTestId('local-show-hidden').getAttribute('aria-pressed')).toBe(
      'false',
    )
    expect(localRowNames()).toEqual(['a.txt'])
  })
})

describe('远端：名称过滤、隐藏与空态', () => {
  it('点文件默认可见；关闭隐藏后不呈现；过滤大小写/中文/空格', async () => {
    remoteListMock.mockResolvedValue([
      remoteFile('.bashrc'),
      remoteFile('README.md'),
      remoteDir('logs'),
      remoteFile('my notes.txt'),
      remoteFile('报告.log'),
    ])
    renderRemote()
    await screen.findByTestId('remote-entry-README.md')
    expect(remoteRowNames()).toEqual([
      '.bashrc',
      'logs',
      'my notes.txt',
      'README.md',
      '报告.log',
    ])
    const toggle = screen.getByTestId('remote-show-hidden')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(toggle)
    expect(remoteRowNames()).not.toContain('.bashrc')
    expect(getSftpViewContext('default').remoteShowHidden).toBe(false)
    fireEvent.click(toggle)

    fireEvent.change(remoteFilterInput(), { target: { value: 're' } })
    expect(remoteRowNames()).toEqual(['README.md'])
    fireEvent.change(remoteFilterInput(), { target: { value: '报告' } })
    expect(remoteRowNames()).toEqual(['报告.log'])
    fireEvent.change(remoteFilterInput(), { target: { value: ' notes' } })
    expect(remoteRowNames()).toEqual(['my notes.txt'])
    fireEvent.change(remoteFilterInput(), { target: { value: 'log' } })
    // 目录与文件混合参与过滤；名称升序。
    expect(remoteRowNames()).toEqual(['logs', '报告.log'])
  })

  it('空态：无匹配结果（清除筛选）与无可见文件（显示隐藏文件）', async () => {
    remoteListMock.mockResolvedValue([remoteFile('.bashrc')])
    renderRemote()
    await screen.findByTestId('remote-entry-.bashrc')

    fireEvent.change(remoteFilterInput(), { target: { value: 'zzz' } })
    expect(screen.getByTestId('remote-filter-empty').textContent).toContain(
      '无匹配结果',
    )
    fireEvent.click(screen.getByTestId('remote-filter-clear-empty'))
    expect(remoteRowNames()).toEqual(['.bashrc'])

    fireEvent.click(screen.getByTestId('remote-show-hidden'))
    expect(screen.getByTestId('remote-hidden-empty').textContent).toContain(
      '无可见文件',
    )
    expect(screen.queryByTestId('remote-empty')).toBeNull()
    expect(screen.queryByTestId('remote-error')).toBeNull()
    fireEvent.click(screen.getByTestId('remote-show-hidden-empty'))
    expect(await screen.findByTestId('remote-entry-.bashrc')).toBeTruthy()
  })

  it('M2：过滤非空时直接点击目录导航，导航分支清空过滤并保留隐藏开关', async () => {
    remoteListMock.mockImplementation(async (_sessionId, path) => {
      if (path === '/') {
        return [remoteDir('docs'), remoteFile('a.txt')]
      }
      return [remoteFile('inside.txt', { path: '/docs/inside.txt' })]
    })
    renderRemote()
    await screen.findByTestId('remote-entry-docs')

    fireEvent.change(remoteFilterInput(), { target: { value: 'doc' } })
    fireEvent.click(screen.getByTestId('remote-show-hidden'))
    expect(remoteRowNames()).toEqual(['docs'])
    expect(getSftpViewContext('default').remoteNameFilter).toBe('doc')

    // 不先按 Esc：导航本身必须清空过滤（覆盖 navigate 分支）。
    fireEvent.click(screen.getByTestId('remote-entry-docs'))
    expect(await screen.findByTestId('remote-entry-inside.txt')).toBeTruthy()
    expect(remoteFilterInput().value).toBe('')
    expect(getSftpViewContext('default').remoteNameFilter).toBe('')
    expect(getSftpViewContext('default').remoteShowHidden).toBe(false)
    expect(screen.getByTestId('remote-show-hidden').getAttribute('aria-pressed')).toBe(
      'false',
    )

    // Esc 清除本目录过滤仍可用（新目录输入过滤后按 Esc）。
    fireEvent.change(remoteFilterInput(), { target: { value: 'inside' } })
    expect(remoteRowNames()).toEqual(['inside.txt'])
    fireEvent.keyDown(remoteFilterInput(), { key: 'Escape' })
    expect(remoteFilterInput().value).toBe('')
    expect(getSftpViewContext('default').remoteNameFilter).toBe('')
  })
})

describe('远端：选择清理与批量删除只作用可见选择', () => {
  it('关闭隐藏开关后隐藏项移出选择；删除选中只删除可见项', async () => {
    remoteListMock.mockResolvedValue([
      remoteFile('a.txt'),
      remoteFile('b.txt'),
      remoteFile('.bashrc'),
    ])
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(getSftpViewContext('default').remoteSelectedPaths).toHaveLength(3)

    fireEvent.click(screen.getByTestId('remote-show-hidden'))
    expect(getSftpViewContext('default').remoteSelectedPaths).toEqual([
      '/a.txt',
      '/b.txt',
    ])
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
    await waitFor(() => expect(removeMock).toHaveBeenCalledTimes(2))
    expect(removeMock.mock.calls).toEqual([
      [SESSION_ID, '/a.txt', false],
      [SESSION_ID, '/b.txt', false],
    ])
    // 刷新列表后隐藏项仍未选择。
    expect(getSftpViewContext('default').remoteSelectedPaths).toEqual([])
  })

  it('过滤变化后清理不可见选择；全选只选可见项；context 隔离', async () => {
    remoteListMock.mockResolvedValue([
      remoteFile('a.txt'),
      remoteFile('b.txt'),
      remoteFile('.bashrc'),
    ])
    const first = renderRemote({ contextKey: 'remote-filter-a' })
    await screen.findByTestId('remote-entry-a.txt')

    fireEvent.change(remoteFilterInput(), { target: { value: 'b.txt' } })
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(getSftpViewContext('remote-filter-a').remoteSelectedPaths).toEqual([
      '/b.txt',
    ])

    fireEvent.change(remoteFilterInput(), { target: { value: 'a.txt' } })
    expect(getSftpViewContext('remote-filter-a').remoteSelectedPaths).toEqual([])
    expect(getSftpViewContext('remote-filter-b').remoteNameFilter).toBe('')
    first.unmount()

    const second = renderRemote({ contextKey: 'remote-filter-b' })
    await screen.findByTestId('remote-entry-a.txt')
    expect(remoteFilterInput().value).toBe('')
    expect(remoteRowNames()).toHaveLength(3)
    second.unmount()

    renderRemote({ contextKey: 'remote-filter-a' })
    await screen.findByTestId('remote-entry-a.txt')
    expect(remoteFilterInput().value).toBe('a.txt')
    expect(remoteRowNames()).toEqual(['a.txt'])
  })
})

describe('I1：刷新/重试期间改变过滤或隐藏，加载完成后补裁剪', () => {
  it('本地刷新中改过滤：加载完成后移除不可见选择，批量只入队可见项', async () => {
    localListMock.mockResolvedValue([localFile('a.txt'), localFile('b.txt')])
    const view = renderLocal({ peerPath: '/remote' })
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(getSftpViewContext('default').localSelectedPaths).toHaveLength(2)

    const pending = deferred<LocalEntry[]>()
    localListMock.mockReturnValueOnce(pending.promise)
    view.rerender(
      <LocalBrowser sessionId={SESSION_ID} peerPath="/remote" refreshSignal={1} />,
    )
    expect(await screen.findByTestId('local-loading')).toBeTruthy()

    fireEvent.change(localFilterInput(), { target: { value: 'a' } })
    // 加载中先记录过滤，不在骨架期改写选择。
    expect(getSftpViewContext('default').localSelectedPaths).toHaveLength(2)
    expect(localFilterInput().value).toBe('a')

    await act(async () => {
      pending.resolve([localFile('a.txt'), localFile('b.txt')])
      await pending.promise
    })
    await waitFor(() =>
      expect(getSftpViewContext('default').localSelectedPaths).toEqual([
        `${HOME}/a.txt`,
      ]),
    )
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')
    expect(localRowNames()).toEqual(['a.txt'])

    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))
    await screen.findByTestId('local-batch-notice')
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0][0]).toMatchObject({
      local_path: `${HOME}/a.txt`,
      remote_path: '/remote/a.txt',
    })
  })

  it('远端重试中关闭隐藏：加载完成后移除隐藏项，保留可见选择', async () => {
    remoteListMock.mockResolvedValue([
      remoteFile('a.txt'),
      remoteFile('.bashrc'),
    ])
    const view = renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(getSftpViewContext('default').remoteSelectedPaths).toEqual([
      '/.bashrc',
      '/a.txt',
    ])

    remoteListMock.mockRejectedValueOnce(new Error('boom'))
    view.rerender(
      <RemoteBrowser
        hostId="bm-1"
        sessionId={SESSION_ID}
        peerPath={HOME}
        refreshSignal={1}
      />,
    )
    const errorBox = await screen.findByTestId('remote-error')

    // 错误态改变隐藏开关：先记录，重试成功后再裁剪。
    fireEvent.click(screen.getByTestId('remote-show-hidden'))
    expect(getSftpViewContext('default').remoteSelectedPaths).toHaveLength(2)

    remoteListMock.mockResolvedValueOnce([
      remoteFile('a.txt'),
      remoteFile('.bashrc'),
    ])
    fireEvent.click(within(errorBox).getByRole('button', { name: '重试' }))
    await screen.findByTestId('remote-entry-a.txt')
    await waitFor(() =>
      expect(getSftpViewContext('default').remoteSelectedPaths).toEqual([
        '/a.txt',
      ]),
    )
    expect(screen.getByTestId('remote-selection-count').textContent).toBe('已选 1 项')
    expect(remoteRowNames()).toEqual(['a.txt'])
  })
})

describe('M3：刷新/重试不清空名称过滤', () => {
  it('本地错误重试保留过滤与呈现', async () => {
    localListMock.mockRejectedValueOnce(new Error('boom'))
    localListMock.mockResolvedValueOnce([localFile('a.txt'), localFile('b.txt')])
    renderLocal()
    const errorBox = await screen.findByTestId('local-error')

    fireEvent.change(localFilterInput(), { target: { value: 'a' } })
    expect(getSftpViewContext('default').localNameFilter).toBe('a')

    fireEvent.click(within(errorBox).getByRole('button', { name: '重试' }))
    await screen.findByTestId('local-entry-a.txt')
    await waitFor(() => expect(localRowNames()).toEqual(['a.txt']))
    expect(localFilterInput().value).toBe('a')
    expect(getSftpViewContext('default').localNameFilter).toBe('a')
  })

  it('远端工具栏刷新保留过滤与呈现', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt'), remoteFile('b.txt')])
    renderRemote()
    await screen.findByTestId('remote-entry-a.txt')
    fireEvent.change(remoteFilterInput(), { target: { value: 'a' } })

    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(remoteListMock).toHaveBeenCalledTimes(2))
    await screen.findByTestId('remote-entry-a.txt')
    await waitFor(() => expect(remoteRowNames()).toEqual(['a.txt']))
    expect(remoteFilterInput().value).toBe('a')
    expect(getSftpViewContext('default').remoteNameFilter).toBe('a')
  })
})

describe('M4：批量进行中过滤输入/清除/隐藏开关禁用', () => {
  it('本地上传挂起期间三项控件禁用，完成后恢复', async () => {
    localListMock.mockResolvedValue([localFile('a.txt')])
    const pending = deferred<EnqueueResolution>()
    enqueueMock.mockReturnValueOnce(pending.promise)
    renderLocal({ peerPath: '/remote' })
    await screen.findByTestId('local-entry-a.txt')

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '选择文件 a.txt' }))
    fireEvent.change(localFilterInput(), { target: { value: 'a' } })

    const input = localFilterInput()
    const clear = screen.getByTestId('local-filter-clear') as HTMLButtonElement
    const toggle = screen.getByTestId('local-show-hidden') as HTMLButtonElement
    fireEvent.click(screen.getByRole('button', { name: '上传选中' }))
    await waitFor(() => expect(input.disabled).toBe(true))
    expect(clear.disabled).toBe(true)
    expect(toggle.disabled).toBe(true)
    expect(input.title).toBe('批量操作进行中，请稍候')

    await act(async () => {
      pending.resolve({ outcome: 'queued', results: [{ id: 1 }] })
      await pending.promise
    })
    await screen.findByTestId('local-batch-notice')
    await waitFor(() => expect(input.disabled).toBe(false))
    expect(clear.disabled).toBe(false)
    expect(toggle.disabled).toBe(false)
  })

  it('远端下载挂起期间过滤输入与隐藏开关禁用，完成后恢复', async () => {
    remoteListMock.mockResolvedValue([remoteFile('a.txt')])
    const pending = deferred<EnqueueResolution>()
    enqueueMock.mockReturnValueOnce(pending.promise)
    renderRemote({ peerPath: HOME })
    await screen.findByTestId('remote-entry-a.txt')

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '选择文件 a.txt' }))
    fireEvent.change(remoteFilterInput(), { target: { value: 'a' } })

    const input = remoteFilterInput()
    const clear = screen.getByTestId('remote-filter-clear') as HTMLButtonElement
    const toggle = screen.getByTestId('remote-show-hidden') as HTMLButtonElement
    fireEvent.click(screen.getByRole('button', { name: '下载选中' }))
    await waitFor(() => expect(input.disabled).toBe(true))
    expect(clear.disabled).toBe(true)
    expect(toggle.disabled).toBe(true)

    await act(async () => {
      pending.resolve({ outcome: 'queued', results: [{ id: 1 }] })
      await pending.promise
    })
    await screen.findByTestId('remote-batch-notice')
    await waitFor(() => expect(input.disabled).toBe(false))
    expect(toggle.disabled).toBe(false)
  })
})

describe('窄栏（280/520px）过滤栏布局', () => {
  it('样式存在性：过滤栏允许换行、输入保留基准宽度、开关不收缩（真实布局待 F5 Task 6 实机验收）', () => {
    const styles = css()
    expect(styles).toMatch(/\.sftp-filterbar\s*\{[^}]*display:\s*flex/)
    expect(styles).toMatch(/\.sftp-filterbar\s*\{[^}]*flex-wrap:\s*wrap/)
    expect(styles).toMatch(/\.sftp-filterbar\s*\{[^}]*min-height:\s*30px/)
    expect(styles).not.toMatch(/\.sftp-filterbar\s*\{[^}]*overflow-x:\s*auto/)
    expect(styles).toMatch(/\.sftp-filter-field\s*\{[^}]*flex:\s*1 1 120px/)
    expect(styles).toMatch(/\.sftp-filter-field\s*\{[^}]*min-width:\s*0/)
    expect(styles).toMatch(/\.sftp-filter-input\s*\{[^}]*min-width:\s*0/)
    expect(styles).toMatch(/\.sftp-filter-toggle\s*\{[^}]*white-space:\s*nowrap/)
    // 开关沿用选择按钮的 flex-shrink: 0，窄栏下换行而非压缩。
    expect(styles).toMatch(/\.sftp-select-btn\s*\{[^}]*flex-shrink:\s*0/)
    expect(styles).toMatch(/\.sftp-filter-toggle:disabled\s*\{[^}]*var\(--disabled-text\)/)
  })

  it('过滤与开关控件在本地/远端工具栏均存在且可访问', async () => {
    localListMock.mockResolvedValue([localFile('a.txt')])
    remoteListMock.mockResolvedValue([remoteFile('b.txt')])
    renderLocal()
    renderRemote()
    await screen.findByTestId('local-entry-a.txt')
    await screen.findByTestId('remote-entry-b.txt')

    expect(
      screen.getByTestId('local-filter-input').getAttribute('aria-label'),
    ).toBe('按名称筛选')
    expect(
      screen.getByTestId('remote-filter-input').getAttribute('aria-label'),
    ).toBe('按名称筛选')
    expect(screen.getByTestId('local-show-hidden').getAttribute('aria-label')).toBe(
      '显示隐藏文件',
    )
    expect(screen.getByTestId('remote-show-hidden').getAttribute('aria-label')).toBe(
      '显示隐藏文件',
    )
    // M6：本地点文件+隐藏属性；远端只按点文件，提示不得提“隐藏属性”。
    expect(screen.getByTestId('local-show-hidden').getAttribute('title')).toContain(
      '隐藏属性',
    )
    expect(screen.getByTestId('remote-show-hidden').getAttribute('title')).toBe(
      '显示名称以点开头的条目',
    )
    expect(screen.getByTestId('remote-show-hidden').getAttribute('title')).not.toContain(
      '隐藏属性',
    )
    // 过滤输入有占位说明；清除按钮仅在输入非空时出现。
    expect(
      (screen.getByTestId('local-filter-input') as HTMLInputElement).placeholder,
    ).toBe('输入名称筛选')
    expect(screen.queryByTestId('local-filter-clear')).toBeNull()
    fireEvent.change(screen.getByTestId('local-filter-input'), {
      target: { value: 'a' },
    })
    expect(screen.getByTestId('local-filter-clear')).toBeTruthy()
  })
})

describe('旧载荷兼容（LocalEntry 缺 is_hidden）', () => {
  it('夹具不含 is_hidden 时按点文件判定隐藏，非点名称可见', async () => {
    localListMock.mockResolvedValue([
      { name: '.env', path: `${HOME}/.env`, is_dir: false, size: 1 },
      { name: 'legacy.txt', path: `${HOME}/legacy.txt`, is_dir: false, size: 1 },
    ])
    renderLocal()
    await screen.findByTestId('local-entry-legacy.txt')
    expect(localRowNames()).toEqual(['.env', 'legacy.txt'])
    fireEvent.click(screen.getByTestId('local-show-hidden'))
    expect(localRowNames()).toEqual(['legacy.txt'])
  })
})