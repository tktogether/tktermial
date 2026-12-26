//! 远端权限/属主/链接展示与 chmod 对话框（F5 Task 4）：
//!
//! - 行内展示 rwx 权限串；八进制与属主 id 在 title/权限对话框展示（只展示，
//!   不实现 chown）；
//! - 权限对话框接受八进制与 9 位权限串，非法值在客户端拒绝且不发 IPC；
//!   服务器拒绝保留对话框与原错误；成功后关闭并刷新列表；
//! - 链接条目（is_symlink=true）不提供权限修改（不跟随链接）；目录树与
//!   批量下载跳过远端链接（树过滤/递归下载不穿透）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RemoteBrowser from '../RemoteBrowser'
import {
  chmodRemote,
  enqueueTransferWithConflict,
  listRemoteDirectory,
  listTransfers,
  removeRemote,
  type RemoteEntry,
  type TransferJob,
} from '../transferApi'
import { useSftpViewContextStore } from '../sftpViewContext'
import '../../../i18n'

vi.mock('../transferApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../transferApi')>()
  return {
    ...actual,
    listRemoteDirectory: vi.fn(),
    chmodRemote: vi.fn(),
    removeRemote: vi.fn(),
    enqueueTransferWithConflict: vi.fn(),
    listTransfers: vi.fn(),
  }
})

const listMock = vi.mocked(listRemoteDirectory)
const chmodMock = vi.mocked(chmodRemote)
const removeMock = vi.mocked(removeRemote)
const enqueueMock = vi.mocked(enqueueTransferWithConflict)
const listTransfersMock = vi.mocked(listTransfers)

const SESSION_ID = 7

function fileEntry(
  name: string,
  overrides: Partial<RemoteEntry> = {},
): RemoteEntry {
  return {
    name,
    path: `/${name}`,
    is_dir: false,
    size: 10,
    ...overrides,
  }
}

function dirEntry(name: string, overrides: Partial<RemoteEntry> = {}): RemoteEntry {
  return { name, path: `/${name}`, is_dir: true, size: 0, ...overrides }
}

function renderBrowser() {
  return render(
    <RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} peerPath="C:/tmp" />,
  )
}

beforeEach(() => {
  // jsdom 不实现 scrollIntoView：目录树 reveal 完成后会滚动选中节点。
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  })
  useSftpViewContextStore.getState().reset()
  listMock.mockReset()
  listMock.mockResolvedValue([])
  chmodMock.mockReset()
  chmodMock.mockResolvedValue(undefined)
  removeMock.mockReset()
  removeMock.mockResolvedValue(undefined)
  enqueueMock.mockReset()
  enqueueMock.mockResolvedValue({ outcome: 'queued', results: [{ id: 1 }] })
  listTransfersMock.mockReset()
  listTransfersMock.mockResolvedValue([])
})

afterEach(() => {
  cleanup()
})

describe('远端权限/属主/链接展示', () => {
  it('行内展示 rwx 权限串；八进制与 uid:gid 在 title；类型位不参与展示', async () => {
    listMock.mockResolvedValue([
      fileEntry('a.txt', {
        mode: 0o100644,
        is_symlink: false,
        uid: 1000,
        gid: 100,
      }),
      dirEntry('docs', { mode: 0o40755, is_symlink: false, uid: 0, gid: 0 }),
    ])
    renderBrowser()

    const file = await screen.findByTestId('remote-entry-a.txt')
    expect(file.getAttribute('data-mode')).toBe(String(0o100644))
    expect(file.getAttribute('data-uid')).toBe('1000')
    expect(file.getAttribute('data-gid')).toBe('100')
    expect(file.getAttribute('data-is-symlink')).toBe('0')
    const mode = within(file).getByTestId('remote-mode-a.txt')
    expect(mode.textContent).toBe('rw-r--r--')
    const hint = mode.getAttribute('title') ?? ''
    expect(hint).toContain('rw-r--r--')
    expect(hint).toContain('0644')
    expect(hint).toContain('1000:100')

    const dir = screen.getByTestId('remote-entry-docs')
    expect(within(dir).getByTestId('remote-mode-docs').textContent).toBe('rwxr-xr-x')
    expect(within(dir).getByTestId('remote-mode-docs').getAttribute('title')).toContain(
      '0755',
    )
  })

  it('服务器未提供 mode 不渲染权限徽标；属主缺失显示“属主未知”', async () => {
    listMock.mockResolvedValue([fileEntry('legacy.txt')])
    renderBrowser()
    const row = await screen.findByTestId('remote-entry-legacy.txt')
    expect(within(row).queryByTestId('remote-mode-legacy.txt')).toBeNull()
    expect(row.getAttribute('data-mode')).toBeNull()
    // 权限对话框仍可打开：当前值未知，属主显示占位文案（不伪造 uid:gid）。
    fireEvent.click(within(row).getByRole('button', { name: '权限' }))
    const mode = await screen.findByTestId('permission-current-mode')
    expect(mode.textContent).toBe('—')
    expect(screen.getByTestId('permission-owner').textContent).toBe('属主未知')
    expect((screen.getByTestId('permission-input') as HTMLInputElement).value).toBe('')
  })

  it('链接条目：展示链接徽标，权限入口禁用（不跟随链接）', async () => {
    listMock.mockResolvedValue([
      fileEntry('link', { is_symlink: true, mode: 0o120777, uid: 1, gid: 1 }),
    ])
    renderBrowser()

    const row = await screen.findByTestId('remote-entry-link')
    expect(row.getAttribute('data-is-symlink')).toBe('1')
    expect(row.textContent).toContain('链接')
    const button = within(row).getByRole('button', { name: '权限' })
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(button.getAttribute('title')).toContain('不跟随链接')
    fireEvent.click(button)
    expect(screen.queryByTestId('remote-permission-dialog')).toBeNull()

    // 右键菜单同样禁用并说明原因。
    fireEvent.contextMenu(row)
    const menuItem = screen.getByText('权限', { selector: '.ctx-item' })
    expect(menuItem.hasAttribute('disabled')).toBe(true)
    expect(menuItem.getAttribute('title')).toContain('不跟随链接')
  })

  it('链接目录统一使用“链接”文案（lstat 语义下不存在链接目录分支）', async () => {
    listMock.mockResolvedValue([
      // 兼容夹具：即使 is_dir=true（部分服务器/旧载荷），链接仍按链接文案。
      dirEntry('link-dir', { is_dir: true, is_symlink: true, mode: 0o120777 }),
    ])
    renderBrowser()
    const row = await screen.findByTestId('remote-entry-link-dir')
    expect(row.textContent).toContain('链接')
    expect(row.textContent).not.toContain('链接目录')
    // 名称 title 使用统一链接提示（不写“链接目录”）。
    const name = row.querySelector('.sftp-name')
    expect(name?.getAttribute('title')).toContain('符号链接')
    expect(name?.getAttribute('title')).not.toContain('链接目录')
  })
})

describe('权限修改对话框', () => {
  async function openPermissionDialog(entry: RemoteEntry): Promise<HTMLElement> {
    listMock.mockResolvedValue([entry])
    renderBrowser()
    const row = await screen.findByTestId(`remote-entry-${entry.name}`)
    fireEvent.click(within(row).getByRole('button', { name: '权限' }))
    return screen.findByTestId('remote-permission-dialog')
  }

  it('展示当前权限/属主；八进制保存调用 remote_chmod 并关闭刷新', async () => {
    const dialog = await openPermissionDialog(
      fileEntry('a.txt', { mode: 0o100644, uid: 1000, gid: 100 }),
    )
    expect(screen.getByTestId('permission-current-mode').textContent).toBe('rw-r--r--')
    expect(screen.getByTestId('permission-current-octal').textContent).toBe('0644')
    expect(screen.getByTestId('permission-owner').textContent).toBe('1000:100')
    expect((screen.getByTestId('permission-input') as HTMLInputElement).value).toBe('0644')

    const input = screen.getByTestId('permission-input')
    fireEvent.change(input, { target: { value: '755' } })
    fireEvent.click(screen.getByTestId('permission-save'))

    await waitFor(() =>
      expect(chmodMock).toHaveBeenCalledWith(SESSION_ID, '/a.txt', 0o755),
    )
    await waitFor(() =>
      expect(screen.queryByTestId('remote-permission-dialog')).toBeNull(),
    )
    expect(await screen.findByTestId('remote-batch-notice')).toBeTruthy()
    // 保存后刷新当前目录（remote_list('/') 至少两次：初始 + 刷新）。
    await waitFor(() =>
      expect(listMock.mock.calls.filter(([, path]) => path === '/').length).toBeGreaterThanOrEqual(2),
    )
    expect(dialog.isConnected).toBe(false)
    // 保存成功会刷新列表（行可能重挂载）：焦点回退到工具栏刷新按钮。
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: '刷新' }),
      ),
    )
  })

  it('接受 9 位权限串与 setuid 特殊位', async () => {
    await openPermissionDialog(fileEntry('a.txt', { mode: 0o755 }))
    fireEvent.change(screen.getByTestId('permission-input'), {
      target: { value: 'rwsr-xr-x' },
    })
    fireEvent.click(screen.getByTestId('permission-save'))
    await waitFor(() =>
      expect(chmodMock).toHaveBeenCalledWith(SESSION_ID, '/a.txt', 0o4755),
    )
  })

  it('非法输入/超范围：显示明确错误且不发 IPC，对话框保留', async () => {
    await openPermissionDialog(fileEntry('a.txt', { mode: 0o644 }))
    const input = screen.getByTestId('permission-input')

    fireEvent.change(input, { target: { value: '999' } })
    fireEvent.click(screen.getByTestId('permission-save'))
    expect(screen.getByTestId('permission-input-error').textContent).toContain(
      '权限值无效',
    )
    expect(chmodMock).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '10000' } })
    fireEvent.click(screen.getByTestId('permission-save'))
    expect(screen.getByTestId('permission-input-error').textContent).toContain(
      '权限超出范围',
    )
    expect(chmodMock).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByTestId('permission-save'))
    expect(screen.getByTestId('permission-input-error').textContent).toContain(
      '请输入权限值',
    )
    expect(chmodMock).not.toHaveBeenCalled()
    expect(screen.getByTestId('remote-permission-dialog')).toBeTruthy()
  })

  it('服务器拒绝：保留对话框并展示原始错误，可修改后重试', async () => {
    chmodMock.mockRejectedValueOnce(new Error('Operation not permitted'))
    await openPermissionDialog(fileEntry('a.txt', { mode: 0o644 }))
    fireEvent.change(screen.getByTestId('permission-input'), {
      target: { value: '755' },
    })
    fireEvent.click(screen.getByTestId('permission-save'))

    const error = await screen.findByTestId('permission-save-error')
    expect(error.textContent).toContain('修改权限失败')
    expect(error.textContent).toContain('Operation not permitted')
    expect(screen.getByTestId('remote-permission-dialog')).toBeTruthy()

    // 再次保存成功：对话框关闭并刷新。
    fireEvent.click(screen.getByTestId('permission-save'))
    await waitFor(() => expect(chmodMock).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(screen.queryByTestId('remote-permission-dialog')).toBeNull(),
    )
  })

  it('保存中所有控件禁用：焦点落在对话框面板，Tab 不逃逸', async () => {
    let resolve: (() => void) | undefined
    chmodMock.mockReturnValueOnce(
      new Promise<void>((res) => {
        resolve = res
      }),
    )
    const dialog = await openPermissionDialog(fileEntry('a.txt', { mode: 0o644 }))
    fireEvent.change(screen.getByTestId('permission-input'), {
      target: { value: '755' },
    })
    const save = screen.getByTestId('permission-save')
    save.focus()
    fireEvent.click(save)
    await waitFor(() => expect(chmodMock).toHaveBeenCalled())

    // 输入/取消/保存全部 disabled：面板自身可聚焦并保持 Tab 陷阱。
    expect(document.activeElement).toBe(dialog)
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(document.activeElement).toBe(dialog)
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(dialog)

    resolve?.()
    await waitFor(() =>
      expect(screen.queryByTestId('remote-permission-dialog')).toBeNull(),
    )
  })

  it('取消/Esc 关闭、焦点归还触发按钮；进行中不响应 Esc', async () => {
    listMock.mockResolvedValue([fileEntry('a.txt', { mode: 0o644 })])
    renderBrowser()
    const row = await screen.findByTestId('remote-entry-a.txt')
    const trigger = within(row).getByRole('button', { name: '权限' })
    trigger.focus()
    fireEvent.click(trigger)
    await screen.findByTestId('remote-permission-dialog')

    // 焦点陷阱：最后可聚焦元素 Tab 回到输入框。
    const save = screen.getByTestId('permission-save')
    save.focus()
    fireEvent.keyDown(save, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByTestId('permission-input'))

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByTestId('remote-permission-dialog')).toBeNull(),
    )
    expect(chmodMock).not.toHaveBeenCalled()
    // 关闭后焦点归还触发按钮。
    await waitFor(() => expect(document.activeElement).toBe(trigger))

    // 进行中（未 resolve）：Esc 不关闭，避免丢失提交上下文。
    let resolve: (() => void) | undefined
    chmodMock.mockReturnValueOnce(
      new Promise<void>((res) => {
        resolve = res
      }),
    )
    fireEvent.click(trigger)
    fireEvent.click(screen.getByTestId('permission-save'))
    await waitFor(() => expect(chmodMock).toHaveBeenCalled())
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('remote-permission-dialog')).toBeTruthy()
    resolve?.()
    await waitFor(() =>
      expect(screen.queryByTestId('remote-permission-dialog')).toBeNull(),
    )
  })
})

describe('远端链接不跟随（目录树/批量下载）', () => {
  it('目录树过滤链接目录；链接不进入树且不请求其子目录', async () => {
    listMock.mockImplementation(async (_sessionId, path) => {
      if (path === '/') {
        return [
          dirEntry('real', { is_symlink: false }),
          // 后端对 LNK 类型返回 is_dir=false + is_symlink=true；此处按防御
          // 语义同时置 is_dir=true 验证树仍以 is_symlink 优先过滤。
          dirEntry('link-dir', { is_symlink: true }),
        ]
      }
      return []
    })
    renderBrowser()
    await screen.findByTestId('remote-entry-real')
    fireEvent.click(screen.getByRole('button', { name: '目录树' }))

    const panel = await screen.findByTestId('remote-tree-panel')
    await within(panel).findByText('real')
    expect(within(panel).queryByText('link-dir')).toBeNull()
    expect(listMock.mock.calls.some(([, path]) => path === '/link-dir')).toBe(false)
  })

  it('批量下载跳过链接目录/文件：不发入队、不递归链接路径', async () => {
    listMock.mockImplementation(async (_sessionId, path) => {
      if (path === '/') {
        return [
          dirEntry('link-dir', { is_symlink: true }),
          fileEntry('link.txt', { is_symlink: true }),
          fileEntry('ok.txt'),
        ]
      }
      return []
    })
    renderBrowser()
    await screen.findByTestId('remote-entry-ok.txt')
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    fireEvent.click(screen.getByRole('button', { name: '下载选中' }))

    await waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1))
    const job = enqueueMock.mock.calls[0][0] as TransferJob
    expect(job.remote_path).toBe('/ok.txt')
    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.getAttribute('title') ?? '').toContain('符号链接 2')
    expect(listMock.mock.calls.some(([, path]) => path === '/link-dir')).toBe(false)
  })

  it('CSS：权限/只读徽标与对账/权限对话框 token 样式存在（窄窗口收缩）', () => {
    const css = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
      'utf-8',
    )
    // R3 M3：运行性小字 11px → 12px，行高保持 14px（不改变行盒高度）。
    for (const [selector, family] of [
      ['.sftp-link-badge', '--font-ui'],
      ['.sftp-perms', '--font-mono'],
      ['.sftp-readonly-badge', '--font-ui'],
    ] as const) {
      expect(css, selector).toMatch(
        new RegExp(
          `${selector.replace('.', '\\.')}\\s*\\{[^}]*font:\\s*12px/14px[^}]*var\\(${family}\\)`,
        ),
      )
    }
    expect(css).not.toMatch(/font:\s*10px/)
    expect(css).toMatch(/\.sftp-readonly-badge\s*\{[^}]*cursor:\s*pointer/)
    expect(css).toMatch(/\.permission-dialog\s*\{[^}]*width:\s*min\(480px,\s*calc\(100vw\s*-\s*32px\)\)/)
    expect(css).toMatch(/\.delete-reconcile-list\s*\{[^}]*max-height:\s*160px[^}]*overflow:\s*auto/)
    // 动作按钮出现时为名称/权限串预留空间，不覆盖可读内容。
    expect(css).toMatch(
      /\.remote-browser \.sftp-row:hover \.sftp-name[^{]*\{[^}]*padding-right:\s*84px/,
    )
    expect(css).toMatch(/\.sftp-batch-notice\.info\s*\{[^}]*color:\s*var\(--text\)/)
    expect(css).toMatch(
      /@media \(max-width: 520px\)[\s\S]*\.permission-dialog[\s\S]*width:\s*calc\(100vw - 24px\)/,
    )
  })
})