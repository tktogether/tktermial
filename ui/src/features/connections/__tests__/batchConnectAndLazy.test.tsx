//! Track B Task B1 + Task B2 App 级综合集成测试：
//! - OverlayErrorBoundary 异常降级关闭不崩主界面与 resetKey 复位；
//! - 5 个 React.lazy 重型覆盖层（SettingsDialog / TransferOverview /
//!   QuickCommandManager / QuickCommandPanel / ImportPreviewDialog）加载、
//!   QuickCommandPanel 快捷键防穿透（I-2）、聚焦搜索框与发送回焦终端；
//! - 台账多选批量接通：双击复选框不误连（C-3）、全可连多签并开、多签并发
//!   失败独立隔离、混选（含 missingCredential 与 SEC-1 legacy_unconfirmed）
//!   ConfirmDialog 跳过与 TOCTOU 二次 assertConnectable 复检（I-4）；
//! - 应用锁屏与凭证库自动锁回双路径清空 pendingBatchConnect 与 latencyStore；
//! - ConnectionForm 未保存改地址测试不污染 latencyStore、saveBookmark 改地址
//!   清除旧样本、SSH dial progress 写入 latencyStore 并在 TitleBlock 展示；
//! - shell_probe 返回 undefined/抛错守卫（I-1）及 openExternal/setTrayEnabled
//!   非 Tauri 环境不调 invoke。

import { useRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import OverlayErrorBoundary from '../../../components/OverlayErrorBoundary'
import { useModalFocusTrap } from '../../../components/useModalFocusTrap'
import { openExternal } from '../../../platform/openExternal'
import { setTrayEnabled } from '../../../platform/windowControls'
import { useAppLockStore } from '../../appLock/appLockStore'
import { useLatencyStore } from '../../../stores/latencyStore'
import { useWorkspace } from '../../../stores/workspace'
import ConnectionForm from '../ConnectionForm'
import type { Bookmark, CredentialSummary, Group } from '../store'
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
    textarea: HTMLTextAreaElement | null = null
    loadAddon = vi.fn()
    open = vi.fn((container: HTMLElement) => {
      const ta = document.createElement('textarea')
      ta.className = 'xterm-helper-textarea'
      container.appendChild(ta)
      this.textarea = ta
    })
    focus = vi.fn(() => {
      this.textarea?.focus()
    })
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

type TestEvent = { event: string; id: number; payload: unknown }
const eventListeners = new Map<string, Array<(event: TestEvent) => void>>()

function emitEvent(name: string, payload: unknown): void {
  const list = eventListeners.get(name) ?? []
  for (const fn of [...list]) {
    fn({ event: name, id: 0, payload })
  }
}

const GROUPS: Group[] = [{ id: 'g1', name: '生产机', parent_id: null }]

function makeBookmark(overrides: Partial<Bookmark> & { id: string; name: string }): Bookmark {
  return {
    group_id: 'g1',
    host: '10.0.0.10',
    port: 22,
    username: 'ops',
    credential_id: 'cred-shared',
    color: null,
    favorite: false,
    last_connected_at: null,
    ...overrides,
  }
}

interface MockBackend {
  vaultStatus: 'unlocked' | 'locked'
  bookmarks: Bookmark[]
  credentials: CredentialSummary[]
  shellProbeReturn?: string | undefined | 'THROW'
  quickCommands?: Array<{
    id: string
    name: string
    command: string
    description: string | null
    sort_order: number
  }>
  onSessionOpen?: (args: { kind: unknown; progressToken?: string }) => Promise<number>
}

function installBackend(state: MockBackend): void {
  let nextSessionId = 100
  invokeMock.mockImplementation(async (command: string, rawArgs?: unknown) => {
    const args = (rawArgs ?? {}) as Record<string, unknown>
    switch (command) {
      case 'vault_status':
        return { status: state.vaultStatus, key_source: 'passphrase' }
      case 'bookmarks_list':
        return state.bookmarks
      case 'groups_list':
        return GROUPS
      case 'credentials_list':
        return state.credentials
      case 'known_hosts_list':
        return []
      case 'shell_probe':
        if (state.shellProbeReturn === 'THROW') {
          throw new Error('shell probe failed')
        }
        return state.shellProbeReturn
      case 'transfer_list':
      case 'transfer_history_list':
        return []
      case 'app_lock_status':
        return {
          enabled: true,
          locked: false,
          idleTimeoutMinutes: 15,
          lockOnStartup: false,
          lockVaultOnLock: false,
          failedAttempts: 0,
          retryAfterSecs: 0,
          hasVaultMaster: true,
          vaultState: 'unlocked',
          vaultCorrupt: false,
          recoveryMode: 'vault_master',
          corrupt: false,
        }
      case 'quick_commands_status':
        return { schemaVersion: 1, readOnly: false }
      case 'quick_commands_list':
        return state.quickCommands ?? []
      case 'session_open': {
        if (state.onSessionOpen !== undefined) {
          return await state.onSessionOpen({
            kind: args.kind,
            progressToken: typeof args.progressToken === 'string' ? args.progressToken : undefined,
          })
        }
        nextSessionId += 1
        return nextSessionId
      }
      case 'session_write':
      case 'session_close':
        return undefined
      case 'bookmarks_upsert': {
        const incoming = args.bookmark as Bookmark | undefined
        if (incoming !== undefined) {
          const idx = state.bookmarks.findIndex((b) => b.id === incoming.id)
          if (idx >= 0) {
            state.bookmarks = state.bookmarks.map((b, i) => (i === idx ? incoming : b))
          } else {
            state.bookmarks = [...state.bookmarks, incoming]
          }
        }
        return undefined
      }
      case 'pick_import_file':
        return 'C:\\tmp\\hosts-import.json'
      case 'import_bookmarks_preview':
        return {
          schemaVersion: 1,
          exportedAt: '2026-12-29T00:00:00Z',
          previewToken: 'tok-1',
          vaultState: 'unlocked',
          groups: [],
          bookmarks: [],
          existingInvalidGroupIds: [],
          summary: {
            groupsTotal: 0,
            groupsReused: 0,
            groupsCreated: 0,
            groupsAmbiguous: 0,
            existingInvalidGroups: 0,
            bookmarksTotal: 0,
            bookmarksNew: 0,
            bookmarksConflict: 0,
            bookmarksAmbiguousExisting: 0,
            bookmarksSec1Blocked: 0,
            tunnelsTotal: 0,
            credentialsMatched: 0,
            credentialsUnmatched: 0,
            credentialsAmbiguous: 0,
            credentialsHostOwnedBlocked: 0,
          },
        }
      default:
        return undefined
    }
  })
}

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

beforeEach(() => {
  eventListeners.clear()
  window.localStorage.clear()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useLatencyStore.getState().clearAll()
  useAppLockStore.getState().resetForTest()
  invokeMock.mockReset()
  listenMock.mockReset()
  listenMock.mockImplementation((async (event: string, cb: (e: TestEvent) => void) => {
    const arr = eventListeners.get(event) ?? []
    arr.push(cb)
    eventListeners.set(event, arr)
    return () => {
      const current = eventListeners.get(event)
      if (current !== undefined) {
        eventListeners.set(
          event,
          current.filter((item) => item !== cb),
        )
      }
    }
  }) as never)
  getVersionMock.mockReset()
  getVersionMock.mockResolvedValue('0.2.3')
  downloadDirMock.mockReset()
  downloadDirMock.mockResolvedValue('C:\\Users\\test\\Downloads')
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
  useLatencyStore.getState().clearAll()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useAppLockStore.getState().resetForTest()
  window.localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('B1：OverlayErrorBoundary、非 Tauri 平台守卫与 shell_probe 异步兼容', () => {
  it('OverlayErrorBoundary 捕获渲染异常并可关闭/按 resetKey 复位，不崩主界面', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onClose = vi.fn()

    function Exploding({ shouldThrow }: { shouldThrow: boolean }) {
      if (shouldThrow) throw new Error('chunk load exploded')
      return <div data-testid="overlay-healthy">ok</div>
    }

    const view = render(
      <div>
        <div data-testid="live-terminal">still-alive</div>
        <OverlayErrorBoundary resetKey="k1" onClose={onClose}>
          <Exploding shouldThrow />
        </OverlayErrorBoundary>
      </div>,
    )

    expect(screen.getByTestId('live-terminal')).toBeTruthy()
    const fallback = screen.getByTestId('overlay-error-boundary')
    expect(fallback.getAttribute('role')).toBe('alertdialog')
    expect(fallback.textContent).toContain('面板加载失败')

    // 点击关闭调用 onClose。
    fireEvent.click(within(fallback).getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)

    // resetKey 变化自动清除错误态，恢复正常子组件。
    view.rerender(
      <div>
        <div data-testid="live-terminal">still-alive</div>
        <OverlayErrorBoundary resetKey="k2" onClose={onClose}>
          <Exploding shouldThrow={false} />
        </OverlayErrorBoundary>
      </div>,
    )
    expect(screen.getByTestId('overlay-healthy')).toBeTruthy()
    consoleErrorSpy.mockRestore()
  })

  it('openExternal 与 setTrayEnabled 在无 __TAURI_INTERNALS__ 环境不调用 invoke', async () => {
    expect('__TAURI_INTERNALS__' in window).toBe(false)
    const opened = await openExternal('https://example.com')
    const trayOk = await setTrayEnabled(true)
    expect(opened).toBe(false)
    expect(trayOk).toBe(true)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('shell_probe 返回 undefined 或抛错时应用不崩溃（I-1 兼容 Vitest vi.fn）', async () => {
    const state: MockBackend = {
      vaultStatus: 'unlocked',
      bookmarks: [makeBookmark({ id: 'b1', name: 'web-01' })],
      credentials: [{ id: 'cred-shared', name: '共享口令', kind: 'password' }],
      shellProbeReturn: undefined,
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')

    cleanup()
    state.shellProbeReturn = 'THROW'
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')
  })
})

describe('B1：5 个 React.lazy 覆盖层加载与 QuickCommandPanel 聚焦/回焦/防穿透', () => {
  it('依次打开 SettingsDialog / TransferOverview / QuickCommandManager / ImportPreviewDialog 均可懒加载渲染', async () => {
    const state: MockBackend = {
      vaultStatus: 'unlocked',
      bookmarks: [makeBookmark({ id: 'b1', name: 'web-01' })],
      credentials: [{ id: 'cred-shared', name: '共享口令', kind: 'password' }],
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')

    // 1. SettingsDialog
    fireEvent.click(screen.getByTestId('settings-open'))
    expect(await screen.findByRole('dialog', { name: '设置' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull())

    // 2. TransferOverview（条件挂载）
    fireEvent.click(screen.getByTestId('transfer-overview-open'))
    expect(await screen.findByRole('dialog', { name: '传输总览' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭传输总览' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '传输总览' })).toBeNull())

    // 3. QuickCommandManager
    fireEvent.click(screen.getByTestId('quick-commands-open'))
    expect(await screen.findByRole('dialog', { name: '快捷命令' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭快捷命令' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '快捷命令' })).toBeNull())

    // 4. ImportPreviewDialog
    fireEvent.click(screen.getByTestId('import-hosts-btn'))
    expect(await screen.findByRole('dialog', { name: '导入主机预览' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭导入预览' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '导入主机预览' })).toBeNull())
  })

  it('QuickCommandPanel 打开后搜索框自动聚焦、期间背景快捷键不穿透（I-2）、发送后回焦活动终端', async () => {
    const state: MockBackend = {
      vaultStatus: 'unlocked',
      bookmarks: [
        makeBookmark({ id: 'b1', name: 'web-01' }),
        makeBookmark({ id: 'b2', name: 'web-02' }),
      ],
      credentials: [{ id: 'cred-shared', name: '共享口令', kind: 'password' }],
      quickCommands: [
        { id: 'qc-1', name: '查看负载', command: 'uptime', description: null, sort_order: 0 },
      ],
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')

    // 打开 2 个页签（便于测 Ctrl+Tab 守卫与发送后终端回焦）。
    fireEvent.click(screen.getByTestId('ledger-check-b1'))
    fireEvent.click(screen.getByTestId('ledger-check-b2'))
    fireEvent.click(screen.getByTestId('ledger-batch-connect'))
    await waitFor(() => {
      expect(useWorkspace.getState().tabs).toHaveLength(2)
      expect(useWorkspace.getState().tabs.every((t) => t.panes[0].status === 'established')).toBe(
        true,
      )
    })
    const activeTabBefore = useWorkspace.getState().activeTabId

    // 打开命令面板。
    fireEvent.click(screen.getByTestId('quick-command-palette-open'))

    // 立即发送 Ctrl+N 与 Ctrl+Tab：paletteOpen 守卫必须阻断穿透（即使异步 chunk 尚未落地）。
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })
    expect(screen.queryByLabelText('主机')).toBeNull()
    fireEvent.keyDown(window, { key: 'Tab', ctrlKey: true })
    expect(useWorkspace.getState().activeTabId).toBe(activeTabBefore)

    // 面板挂载后搜索框自动聚焦。
    const searchInput = await screen.findByLabelText('搜索快捷命令')
    await waitFor(() => expect(document.activeElement).toBe(searchInput))

    // 选中并 Enter 发送快捷命令 → 面板关闭，session_write 调用，焦点回到活动终端。
    await screen.findByText('查看负载')
    fireEvent.keyDown(searchInput, { key: 'Enter' })
    await waitFor(() => {
      const writeCall = invokeMock.mock.calls.find(([cmd]) => cmd === 'session_write')
      expect(writeCall).toBeDefined()
      const payload = writeCall![1] as { id: number; data: number[] }
      const decoded = new TextDecoder().decode(new Uint8Array(payload.data))
      expect(decoded).toContain('uptime')
    })
    await waitFor(() => expect(screen.queryByLabelText('搜索快捷命令')).toBeNull())
    await waitFor(() => {
      expect(document.activeElement?.classList.contains('xterm-helper-textarea')).toBe(true)
    })
  })
})

describe('B2.2：台账多选批量接通、SEC-1 混选跳过、TOCTOU 复检、并发失败隔离与双锁清理', () => {
  it('双击复选框不误连（C-3）；多签并发失败各 pane 独立隔离', async () => {
    const state: MockBackend = {
      vaultStatus: 'unlocked',
      bookmarks: [
        makeBookmark({ id: 'b1', name: 'web-01' }),
        makeBookmark({ id: 'b2', name: 'web-02' }),
      ],
      credentials: [{ id: 'cred-shared', name: '共享口令', kind: 'password' }],
      onSessionOpen: async ({ kind }) => {
        const ssh = (kind as { Ssh?: { bookmark_id: string } }).Ssh
        if (ssh?.bookmark_id === 'b1') {
          throw new Error('ssh connect failed: connection refused')
        }
        return 202
      },
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')

    // 双击复选框绝不触发 session_open。
    const check1 = screen.getByTestId('ledger-check-b1')
    fireEvent.doubleClick(check1)
    expect(useWorkspace.getState().tabs).toHaveLength(0)

    // 勾选两台并批量接通：b1 失败仅标在 b1 的 pane，b2 正常建立。
    fireEvent.click(check1)
    fireEvent.click(screen.getByTestId('ledger-check-b2'))
    fireEvent.click(screen.getByTestId('ledger-batch-connect'))

    await waitFor(() => {
      const tabs = useWorkspace.getState().tabs
      expect(tabs).toHaveLength(2)
      const p1 = tabs.find((t) => t.panes[0].bookmarkId === 'b1')?.panes[0]
      const p2 = tabs.find((t) => t.panes[0].bookmarkId === 'b2')?.panes[0]
      expect(p1?.status).toBe('failed')
      expect(p2?.status).toBe('established')
      expect(p2?.sessionId).toBe('202')
    })
  })

  it('混选（含 missingCredential + SEC-1 legacy_unconfirmed）弹确认跳过，且确认前 TOCTOU 二次复检生效', async () => {
    const state: MockBackend = {
      vaultStatus: 'unlocked',
      bookmarks: [
        makeBookmark({ id: 'b-ok-1', name: 'ok-01', credential_id: 'cred-shared' }),
        makeBookmark({ id: 'b-ok-2', name: 'ok-02', credential_id: 'cred-2' }),
        makeBookmark({ id: 'b-missing', name: 'no-cred', credential_id: null }),
        makeBookmark({ id: 'b-legacy', name: 'legacy-host', credential_id: 'cred-legacy' }),
      ],
      credentials: [
        { id: 'cred-shared', name: '共享口令', kind: 'password' },
        { id: 'cred-2', name: '次共享口令', kind: 'password' },
        {
          id: 'cred-legacy',
          name: 'legacy-host',
          kind: 'password',
          scope: 'host',
          owner_bookmark_id: 'b-legacy',
          binding_state: 'legacy_unconfirmed',
        },
      ],
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b-ok-1')

    // 全选 4 台（2 台可连 + 1 台缺失凭证 + 1 台 SEC-1 legacy_unconfirmed）。
    fireEvent.click(screen.getByTestId('ledger-select-all'))
    fireEvent.click(screen.getByTestId('ledger-batch-connect'))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('所选 4 台主机中有 2 台凭证未配置或绑定异常')
    expect(dialog.textContent).toContain('接通其余 2 台主机')

    // TOCTOU 演练：确认前模拟 b-ok-2 的凭证从后端被删，并经收藏刷新使前端拿到最新快照。
    state.credentials = state.credentials.filter((c) => c.id !== 'cred-2')
    // 触发一次收藏切换带动 refresh()，刷新最新 credentials 快照而保留 ConfirmDialog。
    const row1 = screen.getByTestId('ledger-b-ok-1')
    fireEvent.click(within(row1).getByRole('button', { name: '收藏' }))
    await waitFor(() => {
      // b-ok-2 认证列已变成「凭证已删除」，说明最新快照已落地到 App state。
      expect(screen.getByTestId('ledger-b-ok-2').textContent).toContain('凭证已删除')
    })

    // 点击确认接通：二次 assertConnectable 拦截掉已悬空的 b-ok-2，仅打开 b-ok-1！
    fireEvent.click(within(dialog).getByRole('button', { name: '接通其余 2 台主机' }))
    await waitFor(() => {
      const openedIds = useWorkspace.getState().tabs.map((t) => t.panes[0].bookmarkId)
      expect(openedIds).toEqual(['b-ok-1'])
    })
  })

  it('多台全部不可连弹确认框，点击「编辑主机」打开首台异常主机表单且不创建页签', async () => {
    const state: MockBackend = {
      vaultStatus: 'unlocked',
      bookmarks: [
        makeBookmark({ id: 'b-bad-1', name: 'bad-01', credential_id: null }),
        makeBookmark({ id: 'b-bad-2', name: 'bad-02', credential_id: 'cred-legacy' }),
      ],
      credentials: [
        {
          id: 'cred-legacy',
          name: 'bad-02',
          kind: 'password',
          scope: 'host',
          owner_bookmark_id: 'b-bad-2',
          binding_state: 'legacy_unconfirmed',
        },
      ],
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b-bad-1')

    fireEvent.click(screen.getByTestId('ledger-select-all'))
    fireEvent.click(screen.getByTestId('ledger-batch-connect'))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('所选 2 台主机均凭证未配置或绑定异常')
    fireEvent.click(within(dialog).getByRole('button', { name: '编辑主机' }))

    expect(await screen.findByText('编辑主机')).toBeTruthy()
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('bad-01')
    expect(useWorkspace.getState().tabs).toHaveLength(0)
  })

  it('应用锁屏与凭证库自动锁回均清空 pendingBatchConnect 与 latencyStore（I-4 & I-5）', async () => {
    const state: MockBackend = {
      vaultStatus: 'unlocked',
      bookmarks: [
        makeBookmark({ id: 'b1', name: 'ok-01', credential_id: 'cred-shared' }),
        makeBookmark({ id: 'b2', name: 'no-cred', credential_id: null }),
      ],
      credentials: [{ id: 'cred-shared', name: '共享口令', kind: 'password' }],
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')

    // 写入延迟样本并打开批量接通确认框。
    act(() => {
      useLatencyStore.getState().recordLatency('b1', 45, 'connect')
    })
    fireEvent.click(screen.getByTestId('ledger-select-all'))
    fireEvent.click(screen.getByTestId('ledger-batch-connect'))
    expect(await screen.findByRole('alertdialog')).toBeTruthy()
    expect(useLatencyStore.getState().samples.b1).toBeDefined()

    // 路径 1：触发应用锁屏 → pendingBatchConnect 与 latencyStore 全部清零。
    act(() => {
      useAppLockStore.getState().applyStatus({
        enabled: true,
        locked: true,
        idleTimeoutMinutes: 15,
        lockOnStartup: false,
        lockVaultOnLock: false,
        failedAttempts: 0,
        retryAfterSecs: 0,
        hasVaultMaster: true,
        vaultState: 'unlocked',
        vaultCorrupt: false,
        recoveryMode: 'vault_master',
        corrupt: false,
      })
    })
    await waitFor(() => {
      expect(useLatencyStore.getState().samples).toEqual({})
      expect(screen.queryByText('批量接通确认')).toBeNull()
    })

    // 解锁后演练路径 2：凭证库自动锁回（经 SettingsDialog 关闭触发 refreshVaultStatus）。
    act(() => {
      useAppLockStore.getState().applyStatus({
        enabled: true,
        locked: false,
        idleTimeoutMinutes: 15,
        lockOnStartup: false,
        lockVaultOnLock: false,
        failedAttempts: 0,
        retryAfterSecs: 0,
        hasVaultMaster: true,
        vaultState: 'unlocked',
        vaultCorrupt: false,
        recoveryMode: 'vault_master',
        corrupt: false,
      })
    })
    await screen.findByTestId('ledger-b1')
    act(() => {
      useLatencyStore.getState().recordLatency('b1', 88, 'test')
    })
    // 解锁后若选区已存在批量操作栏直接点击，否则先全选。
    if (screen.queryByTestId('ledger-batch-connect') === null) {
      fireEvent.click(screen.getByTestId('ledger-select-all'))
    }
    fireEvent.click(screen.getByTestId('ledger-batch-connect'))
    expect(await screen.findByRole('alertdialog')).toBeTruthy()

    // 打开设置并关闭前将后端凭证库置为 locked，关闭触发 refreshVaultStatus 锁回清零。
    fireEvent.click(screen.getByTestId('settings-open'))
    expect(await screen.findByRole('dialog', { name: '设置' })).toBeTruthy()
    state.vaultStatus = 'locked'
    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }))
    await waitFor(() => {
      expect(useLatencyStore.getState().samples).toEqual({})
      expect(screen.queryByText('批量接通确认')).toBeNull()
    })
  })
})

describe('B2.3：ConnectionForm 测试写入守卫、saveBookmark 改地址清除与 SSH dial 延迟展示', () => {
  it('ConnectionForm 未保存改地址测试不写入 latencyStore；一致地址测试写入 latencyStore', async () => {
    const existing = makeBookmark({ id: 'b-edit', name: 'web-01', host: '10.0.0.1', port: 22 })
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'connection_test') {
        return { ok: true, elapsed_ms: 142, error: null, hostKey: { state: 'matched' } }
      }
      return undefined
    })

    render(
      <ConnectionForm
        bookmark={existing}
        groups={GROUPS}
        credentials={[{ id: 'cred-shared', name: '共享口令', kind: 'password' }]}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    // 修改未保存的 host → 测试连接仅表单内联展示，不污染 latencyStore。
    const hostInput = screen.getByLabelText('主机') as HTMLInputElement
    fireEvent.change(hostInput, { target: { value: '10.9.9.9' } })
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    expect(await screen.findByTestId('form-test-latency')).toBeTruthy()
    expect(screen.getByTestId('form-test-latency').textContent).toBe('142ms')
    expect(useLatencyStore.getState().samples['b-edit']).toBeUndefined()

    // 改回原已保存地址 → 测试连接写入 latencyStore。
    fireEvent.change(hostInput, { target: { value: '10.0.0.1' } })
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    await waitFor(() => {
      expect(useLatencyStore.getState().samples['b-edit']).toMatchObject({
        ms: 142,
        source: 'test',
      })
    })
  })

  it('SSH dial progress 写入 latencyStore 并在 TitleBlock 展示；saveBookmark 改地址清除旧样本', async () => {
    const state: MockBackend = {
      vaultStatus: 'unlocked',
      bookmarks: [makeBookmark({ id: 'b1', name: 'web-01', host: '10.0.0.1', port: 22 })],
      credentials: [{ id: 'cred-shared', name: '共享口令', kind: 'password' }],
      onSessionOpen: async ({ progressToken }) => {
        if (progressToken !== undefined) {
          emitEvent(`session://progress/${progressToken}`, { stage: 'dial', ms: 64 })
        }
        return 301
      },
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')

    // 发起连接触发 session://progress dial -> TitleBlock 展示 64ms 徽标。
    fireEvent.doubleClick(screen.getByTestId('ledger-b1'))
    const badge = await screen.findByTestId('titleblock-latency')
    expect(badge.textContent).toBe('64ms')
    expect(badge.className).toContain('latency-good')
    expect(useLatencyStore.getState().samples.b1).toMatchObject({ ms: 64, source: 'connect' })

    // 编辑主机修改 host 并保存 -> saveBookmark 自动清除旧地址延迟样本。
    const treeRow = screen.getByTestId('bookmark-b1')
    fireEvent.click(within(treeRow).getByRole('button', { name: '编辑' }))
    const hostInput = await screen.findByLabelText('主机')
    fireEvent.change(hostInput, { target: { value: '10.0.0.99' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(useLatencyStore.getState().samples.b1).toBeUndefined()
      expect(screen.queryByTestId('titleblock-latency')).toBeNull()
    })
  })
})

describe('B3 真机回归修复：双 role="dialog" 焦点陷阱防爆栈与命令面板/管理弹窗互斥', () => {
  it('同时挂载两个 useModalFocusTrap 对话框并在两者间切换焦点：零 RangeError 且顶层对话框接管焦点', () => {
    function TrappedDialog({ id, label }: { id: string; label: string }) {
      const panelRef = useRef<HTMLDivElement>(null)
      const btnRef = useRef<HTMLButtonElement>(null)
      useModalFocusTrap({
        open: true,
        panelRef,
        initialFocusRef: btnRef,
      })
      return (
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-label={label}
          tabIndex={-1}
          data-testid={`modal-${id}`}
        >
          <button ref={btnRef} type="button" data-testid={`modal-${id}-btn1`}>
            {label}-1
          </button>
          <button type="button" data-testid={`modal-${id}-btn2`}>
            {label}-2
          </button>
        </div>
      )
    }

    render(
      <>
        <TrappedDialog id="lower" label="下层对话框" />
        <TrappedDialog id="upper" label="上层对话框" />
      </>,
    )

    const lowerBtn1 = screen.getByTestId('modal-lower-btn1')
    const upperBtn1 = screen.getByTestId('modal-upper-btn1')
    const upperBtn2 = screen.getByTestId('modal-upper-btn2')

    // 初始焦点归 DOM 中最后一个可见的顶层 dialog。
    expect(document.activeElement).toBe(upperBtn1)

    // 尝试将焦点切到下层对话框或外部 body：不得触发 RangeError 爆栈，且焦点由顶层接管。
    expect(() => {
      lowerBtn1.focus()
      fireEvent.focusIn(lowerBtn1)
    }).not.toThrow()
    expect(document.activeElement).toBe(upperBtn1)

    // 在顶层对话框内按 Tab 正常在顶层内部循环，不被下层干扰。
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(upperBtn2)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(upperBtn1)
  })

  it('QuickCommandManager 打开时点击打开 QuickCommandPanel：无爆栈且两者互斥（反之亦然）', async () => {
    const state: MockBackend = {
      vaultStatus: 'unlocked',
      bookmarks: [makeBookmark({ id: 'b1', name: 'web-01' })],
      credentials: [{ id: 'cred-shared', name: '共享口令', kind: 'password' }],
      quickCommands: [
        { id: 'qc-1', name: '查看负载', command: 'uptime', description: null, sort_order: 0 },
      ],
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')

    // 先打开快捷命令管理器。
    fireEvent.click(screen.getByTestId('quick-commands-open'))
    expect(await screen.findByRole('dialog', { name: '快捷命令' })).toBeTruthy()

    // 在管理器打开状态下点击文件头「命令面板」按钮：不爆栈，管理器关闭、命令面板打开并聚焦搜索框。
    expect(() => {
      fireEvent.click(screen.getByTestId('quick-command-palette-open'))
    }).not.toThrow()
    const searchInput = await screen.findByLabelText('搜索快捷命令')
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '快捷命令' })).toBeNull()
      expect(document.activeElement).toBe(searchInput)
    })

    // 再从命令面板打开状态下点击文件头「快捷命令」管理按钮：命令面板关闭、管理器打开，互不重叠。
    expect(() => {
      fireEvent.click(screen.getByTestId('quick-commands-open'))
    }).not.toThrow()
    expect(await screen.findByRole('dialog', { name: '快捷命令' })).toBeTruthy()
    await waitFor(() => {
      expect(screen.queryByLabelText('搜索快捷命令')).toBeNull()
    })
  })
})
