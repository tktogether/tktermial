//! 在资源管理器中显示（拖出替代入口）测试（F5 Task 3，TDD）：
//!
//! - 本地文件/目录：右键菜单调用 `local_reveal_path`；`.part` 临时文件项
//!   禁用（不发起 IPC）；
//! - 远端文件：只有下载历史中存在最近一条 done 记录时才按 localPath 调用；
//!   无本地副本不伪造路径；`.part` 与远端目录只提示；非 Windows
//!   （`unsupported-platform`）明确提示不支持；
//! - 后端错误以行内 notice 呈现（无原生消息框）。

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { homeDir } from '@tauri-apps/api/path'
import DualPane from '../DualPane'
import { useSftpViewContextStore } from '../sftpViewContext'
import { useTransferHistoryStore, type TransferHistoryRecord } from '../transferHistory'
import type { LocalEntry, RemoteEntry } from '../transferApi'
import '../../../i18n'

vi.mock('@tauri-apps/api/path', () => ({ homeDir: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const homeMock = vi.mocked(homeDir)
const invokeMock = vi.mocked(invoke)

const HOME = '/home/user'
const SESSION_ID = 7

let localEntries: LocalEntry[] = []
let remoteEntries: RemoteEntry[] = []
let revealError: string | null = null

function localEntry(name: string, isDir = false): LocalEntry {
  return {
    name,
    path: `${HOME}/${name}`,
    is_dir: isDir,
    is_file: !isDir,
    size: 1,
    is_symlink: false,
  }
}

function remoteEntry(name: string, isDir = false): RemoteEntry {
  return { name, path: `/${name}`, is_dir: isDir, size: 1 }
}

function historyRecord(
  remotePath: string,
  localPath: string,
  hostId: string | null = 'bm-1',
): TransferHistoryRecord {
  return {
    historyKey: `hk-${hostId ?? 'null'}-${remotePath}`,
    id: 1,
    sessionId: SESSION_ID,
    hostId,
    direction: 'download',
    localPath,
    remotePath,
    size: 1,
    result: 'done',
    finishedAt: 1,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useSftpViewContextStore.getState().reset()
  localEntries = [localEntry('local.txt'), localEntry('docs', true)]
  remoteEntries = [remoteEntry('remote.txt'), remoteEntry('archive', true)]
  revealError = null
  useTransferHistoryStore.setState({ records: [] })
  homeMock.mockResolvedValue(HOME)
  invokeMock.mockImplementation(
    async (command: string, args?: unknown) => {
      const params = (args ?? {}) as Record<string, unknown>
      if (command === 'local_list_dir') return { entries: localEntries, partial: false, skippedCount: 0 }
      if (command === 'remote_list') return remoteEntries
      if (command === 'transfer_list') return []
      if (command === 'local_reveal_path') {
        void params
        if (revealError !== null) throw new Error(revealError)
        return undefined
      }
      throw new Error(`unexpected command: ${command}`)
    },
  )
})

afterEach(() => {
  cleanup()
})

function revealCalls(): Array<Record<string, unknown>> {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'local_reveal_path')
    .map(([, args]) => args as Record<string, unknown>)
}

async function renderPane(options: {
  hostId?: string | null
  disableRemoteReveal?: boolean
} = {}): Promise<void> {
  render(
    <DualPane
      hostId={options.hostId === undefined ? 'bm-1' : options.hostId}
      sessionId={SESSION_ID}
      disableRemoteReveal={options.disableRemoteReveal}
    />,
  )
  // 两侧各自列表落位（不同用例使用不同条目集，不能等待固定行）。
  await waitFor(() => {
    expect(screen.getByTestId('local-browser').getAttribute('aria-busy')).toBe('false')
    expect(screen.getByTestId('remote-browser').getAttribute('aria-busy')).toBe('false')
  })
}

describe('本地条目 reveal', () => {
  it('本地文件：右键菜单调用 local_reveal_path 且路径为行路径', async () => {
    await renderPane()
    fireEvent.contextMenu(screen.getByTestId('local-entry-local.txt'))
    fireEvent.click(screen.getByTestId('local-reveal-item'))

    await waitFor(() => expect(revealCalls()).toHaveLength(1))
    expect(revealCalls()[0]).toEqual({ path: `${HOME}/local.txt` })
    expect(screen.queryByTestId('local-reveal-notice')).toBeNull()
  })

  it('本地目录也可 reveal（目录同样允许在资源管理器中定位）', async () => {
    await renderPane()
    fireEvent.contextMenu(screen.getByTestId('local-entry-docs'))
    fireEvent.click(screen.getByTestId('local-reveal-item'))
    await waitFor(() => expect(revealCalls()).toHaveLength(1))
    expect(revealCalls()[0]).toEqual({ path: `${HOME}/docs` })
  })

  it('.part 临时文件：菜单项禁用，不发起 IPC', async () => {
    localEntries = [localEntry('a.2.part')]
    await renderPane()
    fireEvent.contextMenu(screen.getByTestId('local-entry-a.2.part'))

    const item = screen.getByTestId('local-reveal-item') as HTMLButtonElement
    expect(item.disabled).toBe(true)
    expect(item.getAttribute('title')).toContain('临时文件或未完成传输')
    fireEvent.click(item)
    expect(revealCalls()).toHaveLength(0)
  })

  it('非 Windows（unsupported-platform）：行内提示不支持', async () => {
    revealError = 'unsupported-platform'
    await renderPane()
    fireEvent.contextMenu(screen.getByTestId('local-entry-local.txt'))
    fireEvent.click(screen.getByTestId('local-reveal-item'))

    const notice = await screen.findByTestId('local-reveal-notice')
    expect(notice.textContent).toContain('当前平台不支持在资源管理器中显示')
    expect(revealCalls()).toHaveLength(1)
  })

  it('后端失败：保留原始错误在 title', async () => {
    revealError = 'reveal-failed: access denied'
    await renderPane()
    fireEvent.contextMenu(screen.getByTestId('local-entry-local.txt'))
    fireEvent.click(screen.getByTestId('local-reveal-item'))

    const notice = await screen.findByTestId('local-reveal-notice')
    expect(notice.textContent).toContain('无法在资源管理器中显示：reveal-failed: access denied')
    expect(notice.getAttribute('title')).toBe('reveal-failed: access denied')
  })

  it('本地条目不存在：使用本地专用文案（R1 Minor 7）', async () => {
    revealError = 'not-found'
    await renderPane()
    fireEvent.contextMenu(screen.getByTestId('local-entry-local.txt'))
    fireEvent.click(screen.getByTestId('local-reveal-item'))

    const notice = await screen.findByTestId('local-reveal-notice')
    expect(notice.textContent).toContain('文件不存在或已被移动')
    expect(notice.textContent).not.toContain('尚未下载到本地副本')
  })
})

describe('远端条目 reveal（需先有本地副本）', () => {
  async function clickRemoteReveal(name: string): Promise<void> {
    fireEvent.contextMenu(screen.getByTestId(`remote-entry-${name}`))
    fireEvent.click(
      screen.getByRole('menuitem', { name: '在资源管理器中显示' }),
    )
  }

  it('无下载历史：提示尚无本地副本，不调用 reveal', async () => {
    await renderPane()
    await clickRemoteReveal('remote.txt')

    const notice = await screen.findByTestId('remote-reveal-notice')
    expect(notice.textContent).toContain('尚未下载到本地副本')
    expect(revealCalls()).toHaveLength(0)
  })

  it('存在完成下载记录：按历史 localPath 调用 reveal', async () => {
    useTransferHistoryStore.setState({
      records: [historyRecord('/remote.txt', `${HOME}/downloads/remote.txt`)],
    })
    await renderPane()
    await clickRemoteReveal('remote.txt')

    await waitFor(() => expect(revealCalls()).toHaveLength(1))
    expect(revealCalls()[0]).toEqual({ path: `${HOME}/downloads/remote.txt` })
  })

  it('远端目录：只提示没有可定位的本地副本', async () => {
    await renderPane()
    await clickRemoteReveal('archive')

    const notice = await screen.findByTestId('remote-reveal-notice')
    expect(notice.textContent).toContain('远端目录没有可定位的本地副本')
    expect(revealCalls()).toHaveLength(0)
  })

  it('远端 .part 文件：提示临时文件不可显示', async () => {
    remoteEntries = [remoteEntry('x.1.part')]
    await renderPane()
    await clickRemoteReveal('x.1.part')

    const notice = await screen.findByTestId('remote-reveal-notice')
    expect(notice.textContent).toContain('临时文件或未完成传输不能显示')
    expect(revealCalls()).toHaveLength(0)
  })

  it('本地副本不可用（后端 unsupported-platform）：提示不支持', async () => {
    revealError = 'unsupported-platform'
    useTransferHistoryStore.setState({
      records: [historyRecord('/remote.txt', `${HOME}/remote.txt`)],
    })
    await renderPane()
    await clickRemoteReveal('remote.txt')

    const notice = await screen.findByTestId('remote-reveal-notice')
    expect(notice.textContent).toContain('当前平台不支持在资源管理器中显示')
    expect(revealCalls()).toHaveLength(1)
  })

  it('跨主机同路径：不 reveal（R1 I2 主机作用域）', async () => {
    useTransferHistoryStore.setState({
      records: [
        historyRecord('/remote.txt', `${HOME}/other-host.txt`, 'bm-other'),
      ],
    })
    await renderPane({ hostId: 'bm-1' })
    await clickRemoteReveal('remote.txt')

    const notice = await screen.findByTestId('remote-reveal-notice')
    expect(notice.textContent).toContain('尚未下载到本地副本')
    expect(revealCalls()).toHaveLength(0)
  })

  it('hostId=null 同样限定作用域：仅匹配 null 记录', async () => {
    useTransferHistoryStore.setState({
      records: [historyRecord('/remote.txt', `${HOME}/null-host.txt`, null)],
    })
    await renderPane({ hostId: null })
    await clickRemoteReveal('remote.txt')

    await waitFor(() => expect(revealCalls()).toHaveLength(1))
    expect(revealCalls()[0]).toEqual({ path: `${HOME}/null-host.txt` })
  })

  it('popout 禁用 reveal：有本地副本也只提示回主窗（R1 I3）', async () => {
    useTransferHistoryStore.setState({
      records: [historyRecord('/remote.txt', `${HOME}/remote.txt`)],
    })
    await renderPane({ disableRemoteReveal: true })
    await clickRemoteReveal('remote.txt')

    const notice = await screen.findByTestId('remote-reveal-notice')
    expect(notice.textContent).toContain('弹出窗口不支持定位本地副本，请在主窗口操作')
    expect(revealCalls()).toHaveLength(0)
  })
})