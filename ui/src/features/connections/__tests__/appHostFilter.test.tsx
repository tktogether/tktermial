//! 评审 r3 I2：H1 主机单击父组过滤的 App 级回归（真实 App + 隔离 IPC/vault）。
//!
//! 目录树单点测试已有的 Harness 自证了 `groupFilterForBookmark` 的调用，但
//! 未覆盖 App 层把过滤结果写入台账的实际链路。本用例种子嵌套分组与主机：
//! - 单击子组主机 → 台账只显示该直接父组（g-child）的主机，不显示父组
//!   g-root 的主机；当前组 chip 与树内上下文高亮同步变化；
//! - 双击连接 → 发起 session_open（书签 id 正确），分组过滤保持双击前状态。
//!
//! IPC 全部经 invoke 桩隔离；vault_status 返回 unlocked，不触碰真实凭证库。
//!
//! H1 R4 追加（App 真实接线）：
//! - 未分组主机单击 → 底部“新建主机” → 保存载荷 group_id=null（不泄漏
//!   `__ungrouped__` 哨兵）；同主机重复单击保持过滤（不 toggle 解除）；
//! - 树/台账右键菜单与树键盘 Shift+F10 的 App 级接线（编辑表单/连接）。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
describe('H1 R4 App 级：未分组单击与新建归属', () => {
  function upsertPayloads(): Array<Record<string, unknown>> {
    return invokeMock.mock.calls
      .filter(([command]) => command === 'bookmarks_upsert')
      .map(([, args]) => (args as { bookmark: Record<string, unknown> }).bookmark)
  }

  it('未分组主机单击 → 底部新建主机 → 保存载荷 group_id=null（无哨兵）；同主机再点不解除过滤', async () => {
    render(<App />)

    const hostRow = await screen.findByTestId('bookmark-b-none')
    await screen.findByTestId('ledger-b-none')
    fireEvent.click(hostRow)
    await waitFor(() =>
      expect(screen.getByTestId('ledger-group-chip').textContent).toBe(
        '当前组：未分组',
      ),
    )
    expect(storedGroupFilterId()).toBe('__ungrouped__')
    // 台账按未分组过滤：其他分组主机不可见。
    expect(screen.queryByTestId('ledger-b-root')).toBeNull()
    expect(screen.queryByTestId('ledger-b-child')).toBeNull()
    expect(screen.getByTestId('ledger-b-none')).toBeTruthy()

    // 同主机重复单击：仍保持未分组过滤（主机单击不是 toggle）。
    fireEvent.click(hostRow)
    await waitFor(() => expect(storedGroupFilterId()).toBe('__ungrouped__'))
    expect(screen.getByTestId('ledger-b-none')).toBeTruthy()

    // 底部新建主机：归属回落实分组（未分组 → groupId null，不是哨兵）。
    fireEvent.click(screen.getByTestId('tree-new-bookmark'))
    const dialog = await screen.findByRole('form', { name: '新建主机' })
    expect((within(dialog).getByLabelText('归属分组') as HTMLSelectElement).value).toBe('')
    fireEvent.change(within(dialog).getByLabelText('名称'), { target: { value: 'solo-02' } })
    fireEvent.change(within(dialog).getByLabelText('主机'), { target: { value: '10.9.9.9' } })
    fireEvent.change(within(dialog).getByLabelText('用户名'), { target: { value: 'root' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => expect(upsertPayloads()).toHaveLength(1))
    expect(upsertPayloads()[0].group_id).toBeNull()
    expect(upsertPayloads()[0].group_id).not.toBe('__ungrouped__')
  })

  it('真实分组上下文：底部新建主机预置该分组 id（保存载荷 group_id=g-child）', async () => {
    render(<App />)
    const hostRow = await screen.findByTestId('bookmark-b-child')
    fireEvent.click(hostRow)
    await waitFor(() => expect(storedGroupFilterId()).toBe('g-child'))

    fireEvent.click(screen.getByTestId('tree-new-bookmark'))
    const dialog = await screen.findByRole('form', { name: '新建主机' })
    expect((within(dialog).getByLabelText('归属分组') as HTMLSelectElement).value).toBe('g-child')
    fireEvent.change(within(dialog).getByLabelText('名称'), { target: { value: 'web-child-2' } })
    fireEvent.change(within(dialog).getByLabelText('主机'), { target: { value: '10.0.0.9' } })
    fireEvent.change(within(dialog).getByLabelText('用户名'), { target: { value: 'ops' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(upsertPayloads()).toHaveLength(1))
    expect(upsertPayloads()[0].group_id).toBe('g-child')
  })

  it('树/台账右键“编辑”接线：打开对应主机的编辑表单', async () => {
    render(<App />)
    const treeRow = await screen.findByTestId('bookmark-b-child')
    fireEvent.contextMenu(treeRow)
    fireEvent.click(
      within(screen.getByRole('menu', { name: '主机操作' })).getByRole('menuitem', {
        name: '编辑',
      }),
    )
    let dialog = await screen.findByRole('form', { name: '编辑主机' })
    expect((within(dialog).getByLabelText('名称') as HTMLInputElement).value).toBe('web-child')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull())

    // 台账行菜单：第一行 web-root。
    const ledgerRow = await screen.findByTestId('ledger-b-root')
    fireEvent.contextMenu(ledgerRow)
    fireEvent.click(
      within(screen.getByRole('menu', { name: '主机操作' })).getByRole('menuitem', {
        name: '编辑',
      }),
    )
    dialog = await screen.findByRole('form', { name: '编辑主机' })
    expect((within(dialog).getByLabelText('名称') as HTMLInputElement).value).toBe('web-root')
  })

  it('树键盘路径：主机行 Shift+F10 → 行菜单“连接”发起 session_open（全局 Enter 不双开）', async () => {
    render(<App />)
    const treeRow = await screen.findByTestId('bookmark-b-child')
    act(() => treeRow.focus())
    expect(document.activeElement).toBe(treeRow)

    fireEvent.keyDown(treeRow, { key: 'F10', shiftKey: true })
    const menu = screen.getByRole('menu', { name: '主机操作' })
    expect(document.activeElement).toBe(
      within(menu).getByRole('menuitem', { name: '连接' }),
    )
    fireEvent.click(within(menu).getByRole('menuitem', { name: '连接' }))

    await waitFor(() =>
      expect(
        invokeMock.mock.calls.filter(([command]) => command === 'session_open'),
      ).toEqual([
        [
          'session_open',
          {
            kind: { Ssh: { bookmark_id: 'b-child' } },
            progressToken: expect.any(String),
          },
        ],
      ]),
    )
  })
})
