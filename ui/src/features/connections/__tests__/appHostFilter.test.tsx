//! 评审 r3 I2：H1 主机单击父组过滤的 App 级回归（真实 App + 隔离 IPC/vault）。
//!
//! 目录树单点测试已有的 Harness 自证了 `groupFilterForBookmark` 的调用，但
//! 未覆盖 App 层把过滤结果写入台账的实际链路。本用例种子嵌套分组与主机：
//! - 单击子组主机 → 台账只显示该直接父组（g-child）的主机，不显示父组
//!   g-root 的主机；当前组 chip 与树内上下文高亮同步变化；
//! - 双击连接 → 发起 session_open（书签 id 正确），分组过滤保持双击前状态。
//!
//! IPC 全部经 invoke 桩隔离；vault_status 返回 unlocked，不触碰真实凭证库。

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import { useWorkspace } from '../../../stores/workspace'
import type { Bookmark, CredentialSummary, Group } from '../store'
import { WORKSPACE_PREFS_KEY } from '../workspace-prefs'
import '../../../i18n'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn(),
  homeDir: vi.fn().mockResolvedValue('/home/user'),
}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    attachCustomKeyEventHandler = vi.fn()
    hasSelection = vi.fn().mockReturnValue(false)
    getSelection = vi.fn().mockReturnValue('')
    clearSelection = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss = vi.fn()
    dispose = vi.fn()
  },
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)
const getVersionMock = vi.mocked(getVersion)
const downloadDirMock = vi.mocked(downloadDir)

const GROUPS: Group[] = [
  { id: 'g-root', name: '生产机', parent_id: null },
  { id: 'g-child', name: '华东', parent_id: 'g-root' },
  { id: 'g-other', name: '备份机', parent_id: null },
]

function bookmark(id: string, name: string, groupId: string | null): Bookmark {
  return {
    id,
    name,
    group_id: groupId,
    host: '10.0.0.8',
    port: 22,
    username: 'root',
    credential_id: 'cred-1',
    color: null,
    favorite: false,
    last_connected_at: null,
  }
}

const BOOKMARKS: Bookmark[] = [
  bookmark('b-root', 'web-root', 'g-root'),
  bookmark('b-child', 'web-child', 'g-child'),
  bookmark('b-other', 'backup-01', 'g-other'),
  bookmark('b-none', 'standalone', null),
]

const CREDENTIALS: CredentialSummary[] = [
  { id: 'cred-1', name: '主机凭证', kind: 'password' },
]

function installBackend(): void {
  invokeMock.mockImplementation(async (command: string) => {
    switch (command) {
      case 'vault_status':
        return { status: 'unlocked' }
      case 'bookmarks_list':
        return BOOKMARKS
      case 'groups_list':
        return GROUPS
      case 'credentials_list':
        return CREDENTIALS
      case 'known_hosts_list':
        return []
      case 'shell_probe':
        return 'pwsh'
      case 'transfer_list':
        return []
      case 'session_open':
        return 7
      default:
        return undefined
    }
  })
}

function storedGroupFilterId(): string | null {
  const raw = window.localStorage.getItem(WORKSPACE_PREFS_KEY)
  if (raw === null) return null
  return (JSON.parse(raw) as { groupFilterId?: string | null }).groupFilterId ?? null
}

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

beforeEach(() => {
  window.localStorage.clear()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  invokeMock.mockReset()
  listenMock.mockReset()
  listenMock.mockImplementation((async () => () => {}) as never)
  getVersionMock.mockReset()
  getVersionMock.mockResolvedValue('0.1.0')
  downloadDirMock.mockReset()
  downloadDirMock.mockResolvedValue('/home/user/Downloads')
  installBackend()
  // App 级用例会挂载 TerminalView（双击连接后），jsdom 无 ResizeObserver。
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  )
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.unstubAllGlobals()
})

describe('H1 App 级：目录树主机单击父组过滤', () => {
  it('单击子组主机：台账只显示直接父组主机，当前组标识与树内上下文同步', async () => {
    render(<App />)

    const hostRow = await screen.findByTestId('bookmark-b-child')
    // 初始未过滤：四台主机全部在台账。
    await screen.findByTestId('ledger-b-root')
    expect(screen.getByTestId('ledger-b-child')).toBeTruthy()
    expect(screen.getByTestId('ledger-b-other')).toBeTruthy()
    expect(screen.getByTestId('ledger-b-none')).toBeTruthy()
    expect(screen.queryByTestId('ledger-group-chip')).toBeNull()

    fireEvent.click(hostRow)

    // 直接父组 g-child：只保留 web-child；父组 g-root 的主机被过滤掉。
    await waitFor(() =>
      expect(screen.queryByTestId('ledger-b-root')).toBeNull(),
    )
    expect(screen.getByTestId('ledger-b-child')).toBeTruthy()
    expect(screen.queryByTestId('ledger-b-other')).toBeNull()
    expect(screen.queryByTestId('ledger-b-none')).toBeNull()
    expect(screen.getByTestId('ledger-group-chip').textContent).toBe(
      '当前组：华东',
    )
    expect(storedGroupFilterId()).toBe('g-child')

    // 树内上下文高亮落在直接父组，而不是根组。
    const childGroupRow = screen
      .getByTestId('group-g-child')
      .querySelector(':scope > .tree-row') as HTMLElement
    const rootGroupRow = screen
      .getByTestId('group-g-root')
      .querySelector(':scope > .tree-row') as HTMLElement
    expect(childGroupRow.className).toContain('context')
    expect(rootGroupRow.className).not.toContain('context')
  })

  it('双击连接发起 session_open（书签 id 正确），分组过滤保持双击前状态', async () => {
    render(<App />)

    const hostRow = await screen.findByTestId('bookmark-b-child')
    fireEvent.click(hostRow)
    await waitFor(() =>
      expect(screen.getByTestId('ledger-group-chip').textContent).toBe(
        '当前组：华东',
      ),
    )

    // 真实双击序列：两次 click（单击已切到直接父组）+ dblclick（连接）。
    fireEvent.click(hostRow)
    fireEvent.doubleClick(hostRow)

    await waitFor(() =>
      expect(
        invokeMock.mock.calls.filter(([command]) => command === 'session_open'),
      ).toEqual([
        ['session_open', { kind: { Ssh: { bookmark_id: 'b-child' } }, progressToken: expect.any(String) }],
      ]),
    )
    // 双击连接不改变过滤：存档与树内上下文保持 g-child。
    expect(storedGroupFilterId()).toBe('g-child')
    const childGroupRow = screen
      .getByTestId('group-g-child')
      .querySelector(':scope > .tree-row') as HTMLElement
    expect(childGroupRow.className).toContain('context')
  })
})