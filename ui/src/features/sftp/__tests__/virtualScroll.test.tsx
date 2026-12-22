//! 大目录虚拟滚动（F5 Task 2，TDD）：
//!
//! - 1k/10k 条目只渲染视口 + overscan（jsdom 视口回退 50 行 → 58 行），
//!   总高度恒为 行数 × 36px；
//! - 滚动到尾部：末行进入 DOM，窗口 start/end 按完整列表索引计算；
//! - 选择/全选基于完整列表：已选但滚出窗口的条目不丢失；全选选中全部
//!   1000 项而不是渲染切片；
//! - 刷新（重挂载）保留滚动位置；过滤后总高度变小按 clamp 回顶部；
//! - 远端 10k 同样窗口化，滚动到尾部可见末行。

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { homeDir } from '@tauri-apps/api/path'
import LocalBrowser from '../LocalBrowser'
import RemoteBrowser from '../RemoteBrowser'
import {
  listLocalDirectory,
  listLocalRoots,
  listRemoteDirectory,
  type LocalEntry,
  type RemoteEntry,
} from '../transferApi'
import { getSftpViewContext, useSftpViewContextStore } from '../sftpViewContext'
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
    listLocalRoots: vi.fn(),
    listRemoteDirectory: vi.fn(),
  }
})

const homeMock = vi.mocked(homeDir)
const localListMock = vi.mocked(listLocalDirectory)
const localRootsMock = vi.mocked(listLocalRoots)
const remoteListMock = vi.mocked(listRemoteDirectory)

const HOME = '/home/user'
const ROW_HEIGHT = 36
const FALLBACK_VIEWPORT_ROWS = 50

/** 本地文件条目：名称定宽数字段，自然序与字典序一致，便于断言首末行。 */
function localFiles(count: number): LocalEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const name = `item-${String(index).padStart(4, '0')}.txt`
    return {
      name,
      path: `${HOME}/${name}`,
      is_dir: false,
      size: index + 1,
    }
  })
}

/** 远端文件条目（10k 用 5 位数字段）。 */
function remoteFiles(count: number): RemoteEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const name = `item-${String(index).padStart(5, '0')}.txt`
    return {
      name,
      path: `/${name}`,
      is_dir: false,
      size: index + 1,
    }
  })
}

function rowsOf(listTestId: string): HTMLElement[] {
  return Array.from(screen.getByTestId(listTestId).querySelectorAll('.sftp-row'))
}

function windowOf(testId: string): HTMLElement {
  return screen.getByTestId(testId)
}

function renderLocal(refreshSignal?: number) {
  return render(<LocalBrowser sessionId={7} refreshSignal={refreshSignal} />)
}

beforeEach(() => {
  useSftpViewContextStore.getState().reset()
  homeMock.mockReset()
  homeMock.mockResolvedValue(HOME)
  localListMock.mockReset()
  localListMock.mockResolvedValue([])
  localRootsMock.mockReset()
  localRootsMock.mockResolvedValue([])
  remoteListMock.mockReset()
  remoteListMock.mockResolvedValue([])
})

afterEach(() => {
  cleanup()
})

describe('本地 1k 目录：窗口化渲染与总高度', () => {
  it('只渲染视口 + overscan（58 行），总高度 36000px，行带完整索引', async () => {
    localListMock.mockResolvedValueOnce(localFiles(1000))
    renderLocal()
    await screen.findByTestId('local-entry-item-0000.txt')

    const rows = rowsOf('local-list')
    expect(rows.length).toBe(FALLBACK_VIEWPORT_ROWS + 8)
    expect(rows.length).toBeLessThan(1000)
    expect(windowOf('local-list-window').getAttribute('data-total-count')).toBe('1000')
    expect(windowOf('local-list-window').getAttribute('data-total-height')).toBe(
      String(1000 * ROW_HEIGHT),
    )
    expect(windowOf('local-list-window').getAttribute('data-virtual-start')).toBe('0')
    expect(windowOf('local-list-window').getAttribute('data-virtual-end')).toBe('58')
    // 行高由 JS 常量驱动，行 index 对应完整列表位置。
    expect(rows[0].style.height).toBe(`${ROW_HEIGHT}px`)
    expect(rows[0].getAttribute('data-index')).toBe('0')
    expect(rows[1].getAttribute('data-index')).toBe('1')
    // 不可见条目没有进入 DOM；排序仍从首项开始。
    expect(screen.queryByTestId('local-entry-item-0500.txt')).toBeNull()
  })

  it('滚动到尾部：末行渲染，窗口 start/end 按完整索引 clamp', async () => {
    localListMock.mockResolvedValueOnce(localFiles(1000))
    renderLocal()
    await screen.findByTestId('local-entry-item-0000.txt')

    const list = screen.getByTestId('local-list')
    list.scrollTop = 1000 * ROW_HEIGHT - FALLBACK_VIEWPORT_ROWS * ROW_HEIGHT
    fireEvent.scroll(list)

    expect(await screen.findByTestId('local-entry-item-0999.txt')).toBeTruthy()
    expect(windowOf('local-list-window').getAttribute('data-virtual-start')).toBe(
      String(1000 - 58),
    )
    expect(windowOf('local-list-window').getAttribute('data-virtual-end')).toBe('1000')
    expect(rowsOf('local-list').length).toBe(58)
    expect(screen.queryByTestId('local-entry-item-0000.txt')).toBeNull()
  })

  it('选择基于完整列表：滚出窗口不丢失；全选 1000 项而非渲染切片', async () => {
    localListMock.mockResolvedValueOnce(localFiles(1000))
    renderLocal()
    await screen.findByTestId('local-entry-item-0000.txt')

    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    const firstRow = screen.getByTestId('local-entry-item-0000.txt')
    fireEvent.click(within(firstRow).getByRole('checkbox'))
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')

    // 滚到尾部：首行被窗口卸载，但选择集与计数保持。
    const list = screen.getByTestId('local-list')
    list.scrollTop = 1000 * ROW_HEIGHT - FALLBACK_VIEWPORT_ROWS * ROW_HEIGHT
    fireEvent.scroll(list)
    await screen.findByTestId('local-entry-item-0999.txt')
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1 项')
    expect(getSftpViewContext('default').localSelectedPaths).toEqual([
      `${HOME}/item-0000.txt`,
    ])

    // 滚回顶部：首行复选框仍是选中态。
    list.scrollTop = 0
    fireEvent.scroll(list)
    const restored = await screen.findByTestId('local-entry-item-0000.txt')
    expect(
      (within(restored).getByRole('checkbox') as HTMLInputElement).checked,
    ).toBe(true)

    // 全选：完整 1000 项（渲染切片只有 58 行）。
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(screen.getByTestId('local-selection-count').textContent).toBe('已选 1000 项')
    expect(getSftpViewContext('default').localSelectedPaths).toHaveLength(1000)
  })

  it('排序切换保留滚动位置（总高度不变，窗口索引不跳回顶部）', async () => {
    // mtime 与名称顺序一致，切换排序只改变比较键，不改变总高度。
    localListMock.mockResolvedValueOnce(
      localFiles(1000).map((entry, index) => ({ ...entry, mtime_secs: index + 1 })),
    )
    renderLocal()
    await screen.findByTestId('local-entry-item-0000.txt')

    const list = screen.getByTestId('local-list')
    list.scrollTop = 500 * ROW_HEIGHT
    fireEvent.scroll(list)
    expect(windowOf('local-list-window').getAttribute('data-virtual-start')).toBe(
      String(500 - 8),
    )

    fireEvent.click(screen.getByTestId('local-sort-mtime'))
    // 排序不重置滚动：DOM 位置与窗口起点保持（mtime 升序与名称升序一致）。
    expect(list.scrollTop).toBe(500 * ROW_HEIGHT)
    expect(windowOf('local-list-window').getAttribute('data-virtual-start')).toBe(
      String(500 - 8),
    )
    expect(screen.getByTestId('local-entry-item-0500.txt')).toBeTruthy()
  })

  it('刷新重挂载保留滚动位置；过滤后总高度变小按 clamp 回到顶部', async () => {
    localListMock.mockResolvedValue(localFiles(1000))
    const view = renderLocal(0)
    await screen.findByTestId('local-entry-item-0000.txt')

    const list = screen.getByTestId('local-list')
    list.scrollTop = 1000 * ROW_HEIGHT - FALLBACK_VIEWPORT_ROWS * ROW_HEIGHT
    fireEvent.scroll(list)
    expect(getSftpViewContext('default').localScrollTop).toBe(
      1000 * ROW_HEIGHT - FALLBACK_VIEWPORT_ROWS * ROW_HEIGHT,
    )
    await screen.findByTestId('local-entry-item-0999.txt')

    // 刷新信号（对侧批量上传完成）：loading 卸载列表后重挂载，滚动保持。
    view.rerender(<LocalBrowser sessionId={7} refreshSignal={1} />)
    await screen.findByTestId('local-loading')
    await waitFor(() => {
      expect(screen.getByTestId('local-list').scrollTop).toBe(
        1000 * ROW_HEIGHT - FALLBACK_VIEWPORT_ROWS * ROW_HEIGHT,
      )
    })
    expect(screen.getByTestId('local-entry-item-0999.txt')).toBeTruthy()

    // 过滤到 1 项：总高度 36px，旧 scrollTop 被 clamp，窗口回到唯一行。
    fireEvent.change(screen.getByTestId('local-filter-input'), {
      target: { value: 'item-0999' },
    })
    await waitFor(() => {
      expect(windowOf('local-list-window').getAttribute('data-total-count')).toBe('1')
    })
    expect(windowOf('local-list-window').getAttribute('data-virtual-start')).toBe('0')
    expect(windowOf('local-list-window').getAttribute('data-virtual-end')).toBe('1')
    expect(screen.getByTestId('local-entry-item-0999.txt')).toBeTruthy()
    expect(rowsOf('local-list').length).toBe(1)
  })
})

describe('远端 10k 目录：窗口化渲染与滚动尾部', () => {
  it('只渲染 58 行，总高度 360000px；滚到尾部可见末行', async () => {
    remoteListMock.mockResolvedValueOnce(remoteFiles(10_000))
    render(<RemoteBrowser hostId="bm-1" sessionId={7} />)
    await screen.findByTestId('remote-entry-item-00000.txt')

    expect(rowsOf('remote-list').length).toBe(58)
    expect(rowsOf('remote-list').length).toBeLessThan(10_000)
    expect(windowOf('remote-list-window').getAttribute('data-total-count')).toBe('10000')
    expect(windowOf('remote-list-window').getAttribute('data-total-height')).toBe(
      String(10_000 * ROW_HEIGHT),
    )

    const list = screen.getByTestId('remote-list')
    list.scrollTop = 10_000 * ROW_HEIGHT - FALLBACK_VIEWPORT_ROWS * ROW_HEIGHT
    fireEvent.scroll(list)

    expect(await screen.findByTestId('remote-entry-item-09999.txt')).toBeTruthy()
    expect(windowOf('remote-list-window').getAttribute('data-virtual-start')).toBe(
      String(10_000 - 58),
    )
    expect(windowOf('remote-list-window').getAttribute('data-virtual-end')).toBe('10000')
    expect(rowsOf('remote-list').length).toBe(58)
    expect(screen.queryByTestId('remote-entry-item-00000.txt')).toBeNull()
  })
})