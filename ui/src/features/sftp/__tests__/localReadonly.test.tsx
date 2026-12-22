//! 本地只读属性（F5 Task 4）：徽标展示、右键/徽标切换、失败恢复原状。
//!
//! 只读属性由后端 `is_readonly` 透传（Windows 只读文件属性）；切换命令
//! 失败时前端必须恢复原状态并显示原因，不把失败当成已切换。

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { homeDir } from '@tauri-apps/api/path'
import LocalBrowser from '../LocalBrowser'
import {
  listLocalDirectory,
  setLocalReadonly,
  type LocalEntry,
} from '../transferApi'
import { useSftpViewContextStore } from '../sftpViewContext'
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
    setLocalReadonly: vi.fn(),
  }
})

const homeMock = vi.mocked(homeDir)
const listMock = vi.mocked(listLocalDirectory)
const setReadonlyMock = vi.mocked(setLocalReadonly)

const HOME = '/home/user'
const SESSION_ID = 7

function fileEntry(
  name: string,
  overrides: Partial<LocalEntry> = {},
): LocalEntry {
  return {
    name,
    path: `${HOME}/${name}`,
    is_dir: false,
    is_file: true,
    size: 10,
    ...overrides,
  }
}

function renderBrowser() {
  return render(<LocalBrowser sessionId={SESSION_ID} hostId="bm-1" />)
}

beforeEach(() => {
  useSftpViewContextStore.getState().reset()
  homeMock.mockReset()
  homeMock.mockResolvedValue(HOME)
  listMock.mockReset()
  listMock.mockResolvedValue([])
  setReadonlyMock.mockReset()
  setReadonlyMock.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
})

describe('本地只读属性展示与切换', () => {
  it('只读条目显示徽标；点击徽标清除只读（乐观更新）', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt', { is_readonly: true })])
    renderBrowser()

    const row = await screen.findByTestId('local-entry-a.txt')
    expect(row.getAttribute('data-readonly')).toBe('1')
    const badge = within(row).getByTestId('local-readonly-badge-a.txt')
    expect(badge.textContent).toBe('只读')
    expect(badge.getAttribute('title')).toContain('清除只读')

    fireEvent.click(badge)
    expect(setReadonlyMock).toHaveBeenCalledWith(`${HOME}/a.txt`, false)
    await waitFor(() =>
      expect(screen.queryByTestId('local-readonly-badge-a.txt')).toBeNull(),
    )
    expect(screen.getByTestId('local-entry-a.txt').getAttribute('data-readonly')).toBe(
      '0',
    )
  })

  it('右键菜单“设为只读”：成功显示徽标；失败恢复可写并提示原因', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt')])
    renderBrowser()
    const row = await screen.findByTestId('local-entry-a.txt')
    expect(row.getAttribute('data-readonly')).toBe('0')
    expect(within(row).queryByTestId('local-readonly-badge-a.txt')).toBeNull()

    // 失败：徽标不保留，错误条展示原始原因。
    setReadonlyMock.mockRejectedValueOnce(new Error('access denied'))
    fireEvent.contextMenu(row)
    const item = screen.getByTestId('local-readonly-item')
    expect(item.textContent).toBe('设为只读')
    fireEvent.click(item)

    const error = await screen.findByTestId('local-readonly-error')
    expect(error.textContent).toContain('修改只读属性失败')
    expect(error.textContent).toContain('access denied')
    await waitFor(() =>
      expect(within(row).queryByTestId('local-readonly-badge-a.txt')).toBeNull(),
    )
    expect(row.getAttribute('data-readonly')).toBe('0')

    // 成功：徽标出现，菜单文案变为“取消只读”。
    fireEvent.contextMenu(row)
    fireEvent.click(screen.getByTestId('local-readonly-item'))
    await waitFor(() =>
      expect(within(row).getByTestId('local-readonly-badge-a.txt')).toBeTruthy(),
    )
    expect(setReadonlyMock.mock.calls).toEqual([
      [`${HOME}/a.txt`, true],
      [`${HOME}/a.txt`, true],
    ])
    fireEvent.contextMenu(row)
    expect(screen.getByTestId('local-readonly-item').textContent).toBe('取消只读')
  })

  it('清除只读失败：恢复只读徽标与原状态', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt', { is_readonly: true })])
    renderBrowser()
    const row = await screen.findByTestId('local-entry-a.txt')
    const badge = within(row).getByTestId('local-readonly-badge-a.txt')

    setReadonlyMock.mockRejectedValueOnce(new Error('device is write protected'))
    fireEvent.click(badge)

    const error = await screen.findByTestId('local-readonly-error')
    expect(error.textContent).toContain('device is write protected')
    expect(within(row).getByTestId('local-readonly-badge-a.txt')).toBeTruthy()
    expect(row.getAttribute('data-readonly')).toBe('1')
  })

  it('链接条目不提供只读切换（不跟随链接）', async () => {
    listMock.mockResolvedValue([
      fileEntry('link', {
        is_symlink: true,
        is_readonly: true,
      }),
    ])
    renderBrowser()
    const row = await screen.findByTestId('local-entry-link')
    // 链接自身只读标记仍展示，但切换按钮禁用。
    const badge = within(row).getByTestId('local-readonly-badge-link')
    expect(badge.hasAttribute('disabled')).toBe(true)

    fireEvent.contextMenu(row)
    const item = screen.getByTestId('local-readonly-item')
    expect(item.hasAttribute('disabled')).toBe(true)
    expect(item.getAttribute('title')).toContain('不跟随链接')
    fireEvent.click(item)
    expect(setReadonlyMock).not.toHaveBeenCalled()
  })

  it('旧载荷缺少 is_readonly：视为可写，不显示徽标', async () => {
    listMock.mockResolvedValue([
      { name: 'legacy.txt', path: `${HOME}/legacy.txt`, is_dir: false, size: 1 },
    ])
    renderBrowser()
    const row = await screen.findByTestId('local-entry-legacy.txt')
    expect(row.getAttribute('data-readonly')).toBe('0')
    expect(within(row).queryByTestId('local-readonly-badge-legacy.txt')).toBeNull()
  })
})