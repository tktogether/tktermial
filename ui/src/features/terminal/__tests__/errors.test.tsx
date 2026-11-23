//! S6 错误码与文案收口（Task 7）：
//! - spec §2.9 八个用户可见失败码 → 本地化摘要与动作位；
//! - pre-session 失败（session_open 拒绝）结构化落位，不得显示"连接已断开"；
//! - `session://closed/{id}` 载荷为 `{code,summary,detail}` 对象。
//!
//! App 级渲染以 invoke/listen 桩取代 IPC；xterm 以类桩隔离（jsdom 无 canvas）。

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import App from '../../../App'
import TerminalView from '../TerminalView'
import {
  failureAction,
  failureFromCommandError,
  failureSummary,
  type FailureCode,
  type SessionFailure,
} from '../session'
import type { Bookmark, CredentialSummary } from '../../connections/store'
import { useWorkspace, type Pane } from '../../../stores/workspace'
import i18n from '../../../i18n'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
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

type TestEvent = { event: string; id: number; payload: unknown }
const listeners = new Map<string, (event: TestEvent) => void>()

function emitEvent(name: string, payload: unknown): void {
  const handler = listeners.get(name)
  if (handler === undefined) throw new Error(`no listener for ${name}`)
  handler({ event: name, id: 0, payload })
}

interface BackendState {
  bookmarks: Bookmark[]
  credentials: CredentialSummary[]
  sessionOpenFailure: string | null
  /** 非空时 known_hosts_list 以读取错误拒绝（损坏文件恢复入口）。 */
  knownHostsFailure?: string | null
}

function bookmark(overrides: Partial<Bookmark> = {}): Bookmark {
  return {
    id: 'b1',
    name: 'web-01',
    group_id: null,
    host: '10.0.0.8',
    port: 22,
    username: 'root',
    credential_id: 'c1',
    color: null,
    favorite: false,
    last_connected_at: null,
    ...overrides,
  }
}

function credential(): CredentialSummary {
  return { id: 'c1', name: '主机凭证', kind: 'password' }
}

function installBackend(state: BackendState): void {
  invokeMock.mockImplementation((command: string) => {
    switch (command) {
      case 'vault_status':
        return Promise.resolve({ status: 'unlocked' })
      case 'bookmarks_list':
        return Promise.resolve(state.bookmarks)
      case 'groups_list':
        return Promise.resolve([])
      case 'credentials_list':
        return Promise.resolve(state.credentials)
      case 'known_hosts_list':
        return state.knownHostsFailure != null
          ? Promise.reject(state.knownHostsFailure)
          : Promise.resolve([])
      case 'known_hosts_reset':
        // 重建成功：损坏状态清除，后续读取返回空缓存。
        state.knownHostsFailure = null
        return Promise.resolve(undefined)
      case 'shell_probe':
        return Promise.resolve('pwsh')
      case 'session_open':
        return state.sessionOpenFailure !== null
          ? Promise.reject(state.sessionOpenFailure)
          : Promise.resolve(7)
      default:
        return Promise.resolve(undefined)
    }
  })
}

function pane(): Pane {
  return useWorkspace.getState().tabs[0].panes[0]
}

function sessionOpenCount(): number {
  return invokeMock.mock.calls.filter(([command]) => command === 'session_open').length
}

const failure = (code: FailureCode): SessionFailure => ({
  code,
  summary: 'backend fallback summary',
  detail: 'raw backend detail',
})

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

beforeEach(() => {
  vi.clearAllMocks()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  listeners.clear()
  window.localStorage.clear()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockImplementation(
    async (event: string, handler: (event: TestEvent) => void) => {
      listeners.set(event, handler)
      return () => {
        listeners.delete(event)
      }
    },
  )
})

afterEach(() => {
  cleanup()
})

afterAll(() => {
  vi.restoreAllMocks()
})

describe('spec §2.9 失败码 → 本地化摘要与动作位', () => {
  const cases: Array<[FailureCode, string, 'retry' | 'editHost' | 'openKnownHosts']> = [
    ['hostkey_first_rejected', '已取消主机指纹确认', 'retry'],
    ['hostkey_changed_rejected', '主机指纹变更 · 未信任，记录未更新', 'retry'],
    ['hostkey_prompt_timeout', '指纹确认超时，连接已中止', 'retry'],
    ['hostkey_write_failed', '指纹记录写入失败，连接已中止', 'retry'],
    ['hostkey_record_conflict', '主机指纹记录已被其他连接更新，请重试', 'retry'],
    ['known_hosts_corrupt', '主机指纹记录文件损坏，无法校验', 'openKnownHosts'],
    ['credential_missing', '未配置认证凭证', 'editHost'],
    ['credential_deleted', '引用的凭证已删除', 'editHost'],
  ]

  it('八码各自有本地化摘要与恢复动作位', () => {
    for (const [code, summary, action] of cases) {
      expect(failureSummary((key) => i18n.t(key), failure(code))).toBe(summary)
      expect(failureAction(code)).toBe(action)
    }
  })

  it('M1：pre-session 映射覆盖指纹变更与裸超时文案', () => {
    const cases: Array<[string, FailureCode]> = [
      ['ssh error: ssh host key fingerprint changed', 'hostkey_changed_rejected'],
      ['ssh error: ssh connect failed: timed out', 'timeout'],
      ['timeout', 'timeout'],
      ['connection timeout (30s)', 'timeout'],
      ['ssh error: ssh host key prompt timed out', 'hostkey_prompt_timeout'],
    ]
    for (const [error, code] of cases) {
      expect(failureFromCommandError(error).code).toBe(code)
    }
  })
})

describe('session://closed 结构化载荷', () => {
  it('closed 事件携带 {code,summary,detail}：onClose 收到对象，横幅摘要取本地化 code', async () => {
    const onClose = vi.fn()
    render(<TerminalView sessionId="7" onClose={onClose} />)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
    })

    const payload = {
      code: 'remote_channel_closed' as const,
      summary: 'remote channel closed',
      detail: 'remote channel closed',
    }
    act(() => {
      emitEvent('session://closed/7', payload)
    })

    const banner = screen.getByRole('alert')
    expect(banner.textContent).toContain('连接已断开 · 远端通道已关闭')
    expect(banner.querySelector('.disconnect-label')!.getAttribute('title')).toBe(
      'remote channel closed',
    )
    expect(onClose).toHaveBeenCalledWith(payload)
  })
})

describe('pre-session 失败（session_open 拒绝）', () => {
  it('网络不可达：结构化落位、显示本地化摘要与原文 title，不出现"连接已断开"', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpenFailure: 'ssh error: ssh connect failed: network unreachable',
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(pane().failure?.code).toBe('unreachable')
    expect((await screen.findAllByText('网络不可达')).length).toBeGreaterThanOrEqual(2) // 占位 + 图签备注/过程条
    expect(document.body.textContent).not.toContain('连接已断开')
    // 备注格直接断言：摘要入值、原文入 title（不依赖其他占位元素）。
    const note = document.querySelector('.titleblock .tb-cell.note .tb-value') as HTMLElement
    expect(note.textContent).toBe('网络不可达')
    expect(note.getAttribute('title')).toBe('ssh error: ssh connect failed: network unreachable')
    expect(screen.getByRole('button', { name: '重试↵' })).toBeTruthy()
  })

  it('credential_missing：摘要"未配置认证凭证"，动作位为编辑主机并直通编辑表单', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpenFailure: 'bookmark 3f9d1c7e has no credential',
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(pane().failure?.code).toBe('credential_missing')
    expect(screen.getAllByText('未配置认证凭证').length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toContain('连接已断开')

    // 预检拦截确认框（既有流程）取消后，失败 pane 的动作位直接进入编辑表单。
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    const editAction = screen.getByRole('button', { name: '编辑主机' })
    fireEvent.click(editAction)
    expect(await screen.findByRole('form', { name: '编辑主机' })).toBeTruthy()
  })

  it('M5/I1：known_hosts_corrupt → 重建记录文件成功后清除失败态并重新接通', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpenFailure: 'ssh error: ssh io error: malformed known_hosts line: broken',
      knownHostsFailure: 'io error: malformed known_hosts line: broken',
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(pane().failure?.code).toBe('known_hosts_corrupt')
    expect(sessionOpenCount()).toBe(1)

    // 动作位打开主机指纹恢复入口：读取错误 + 重建记录文件入口。
    fireEvent.click(
      within(document.querySelector('.titleblock') as HTMLElement).getByRole('button', {
        name: '主机指纹',
      }),
    )
    const overlay = await screen.findByRole('dialog', { name: '主机指纹' })
    expect(
      within(overlay).getByText('读取主机指纹记录失败', { exact: false }),
    ).toBeTruthy()
    fireEvent.click(
      within(overlay).getByRole('button', {
        name: '重建记录文件（清空全部指纹记录）',
      }),
    )
    const resetDialog = await screen.findByRole('alertdialog')
    expect(resetDialog.textContent).toContain('重建主机指纹记录文件')

    // 重建成功后连接应可恢复：放行后续 session_open。
    state.sessionOpenFailure = null
    fireEvent.click(within(resetDialog).getByRole('button', { name: '重建记录文件' }))
    await waitFor(() => {
      expect(sessionOpenCount()).toBe(2)
    })
    await waitFor(() => {
      expect(pane().status).toBe('established')
    })
    expect(pane().failure).toBeNull()
    expect(within(overlay).queryByText('读取主机指纹记录失败', { exact: false })).toBeNull()
  })

  it('I1：凭证编辑保存成功 → 匹配的失败 pane 退出失败态并重新接通', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      sessionOpenFailure: 'bookmark b1 has no credential',
    }
    installBackend(state)
    render(<App />)

    const row = await screen.findByTestId('ledger-b1')
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(pane().failure?.code).toBe('credential_missing')
    expect(sessionOpenCount()).toBe(1)

    // 取消预检确认框，点失败动作位进入编辑表单。
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    fireEvent.click(
      within(document.querySelector('.titleblock') as HTMLElement).getByRole('button', {
        name: '编辑主机',
      }),
    )
    const form = await screen.findByRole('form', { name: '编辑主机' })

    // 保存成功后后端已恢复可接通；修复成功即清失败态并重连。
    state.sessionOpenFailure = null
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(sessionOpenCount()).toBe(2)
    })
    await waitFor(() => {
      expect(pane().status).toBe('established')
    })
    expect(pane().failure).toBeNull()
  })

  it('I1：不相关书签保存成功不清理/不重连其他失败 pane', async () => {
    const state: BackendState = {
      bookmarks: [
        bookmark({ id: 'b1', name: 'web-01', credential_id: 'c1' }),
        bookmark({ id: 'b2', name: 'web-02', host: '10.0.0.9', credential_id: 'c2' }),
      ],
      credentials: [credential(), { id: 'c2', name: '主机凭证 2', kind: 'password' }],
      sessionOpenFailure: 'bookmark b2 has no credential',
    }
    installBackend(state)
    render(<App />)

    // 先让 b2 进入 credential_missing 失败态（主动活动 pane = b2）。
    const b2Row = await screen.findByTestId('ledger-b2')
    fireEvent.click(within(b2Row).getByRole('button', { name: '连接' }))
    await waitFor(() => {
      expect(pane().status).toBe('failed')
    })
    expect(pane().bookmarkId).toBe('b2')
    expect(pane().failure?.code).toBe('credential_missing')
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))

    // 编辑并保存不相关的 b1：不得清除 b2 的失败态，也不得发起重连。
    const b1TreeRow = await screen.findByTestId('bookmark-b1')
    fireEvent.click(within(b1TreeRow).getByRole('button', { name: '编辑' }))
    const form = await screen.findByRole('form', { name: '编辑主机' })
    fireEvent.click(within(form).getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(screen.queryByRole('form', { name: '编辑主机' })).toBeNull()
    })

    expect(sessionOpenCount()).toBe(1)
    expect(pane().status).toBe('failed')
    expect(pane().failure?.code).toBe('credential_missing')
    expect(
      within(document.querySelector('.titleblock') as HTMLElement).getByRole('button', {
        name: '编辑主机',
      }),
    ).toBeTruthy()
  })
})
