//! S5 主机指纹展示/详情/清除（App 级）：
//! - 图签指纹格三态：缓存有记录=短指纹（title 全值）、无记录="未记录"、
//!   读取失败="读取失败"（损坏文件错误不得降级为空集合）；
//! - 指纹格可聚焦（按钮的 Enter/Space 原生语义）打开详情小面板：host:port/
//!   完整指纹/共用说明/[复制]/[清除记录]/[关闭]；
//! - 清除走 danger ConfirmDialog，初始焦点取消；确认后调用 known_hosts_forget
//!   精确参数并刷新缓存；失败保留详情与记录并显示恢复错误；
//! - 目录附录"主机指纹"入口：记录列表覆盖层，空态/读取错误摘要/重建记录
//!   文件（known_hosts_reset，danger 确认）恢复为空缓存。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import App from '../../../App'
import type { Bookmark, CredentialSummary, KnownHostRecord } from '../../connections/store'
import { useWorkspace } from '../../../stores/workspace'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

type KnownHostsSource = KnownHostRecord[] | { error: string }

interface BackendState {
  bookmarks: Bookmark[]
  credentials: CredentialSummary[]
  knownHosts: KnownHostsSource
  forgetError?: string
  resetError?: string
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

const RECORD: KnownHostRecord = {
  host: '10.0.0.8',
  port: 22,
  fingerprint: 'SHA256:AbCdEf0123456789+/xyz=',
}
const SHORT = `SHA256:…${RECORD.fingerprint.slice(-10)}`

function installBackend(state: BackendState): void {
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    const params = (args ?? {}) as Record<string, unknown>
    switch (command) {
      case 'vault_status':
        return Promise.resolve({ status: 'unlocked' })
      case 'bookmarks_list':
        return Promise.resolve(state.bookmarks)
      case 'groups_list':
        return Promise.resolve([])
      case 'credentials_list':
        return Promise.resolve(state.credentials)
      case 'shell_probe':
        return Promise.resolve('pwsh')
      case 'known_hosts_list':
        return Array.isArray(state.knownHosts)
          ? Promise.resolve(state.knownHosts)
          : Promise.reject(state.knownHosts.error)
      case 'known_hosts_forget': {
        if (state.forgetError !== undefined) return Promise.reject(state.forgetError)
        const host = String(params.host)
        const port = Number(params.port)
        let removed = false
        if (Array.isArray(state.knownHosts)) {
          const before = state.knownHosts.length
          state.knownHosts = state.knownHosts.filter(
            (entry) => !(entry.host === host && entry.port === port),
          )
          removed = state.knownHosts.length < before
        }
        return Promise.resolve(removed)
      }
      case 'known_hosts_reset':
        if (state.resetError !== undefined) return Promise.reject(state.resetError)
        state.knownHosts = []
        return Promise.resolve(undefined)
      default:
        return Promise.resolve(undefined)
    }
  })
}

function forgetCalls(): unknown[][] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'known_hosts_forget')
    .map(([, args]) => args as unknown[])
}

function resetCalls(): unknown[][] {
  return invokeMock.mock.calls
    .filter(([command]) => command === 'known_hosts_reset')
    .map(([, args]) => args as unknown[])
}

function fingerprintValue(): string {
  const cell = document.querySelectorAll('.titleblock .tb-cell')[3]
  return cell?.querySelector('.tb-value')?.textContent ?? ''
}

function fingerprintTitle(): string | null {
  const cell = document.querySelectorAll('.titleblock .tb-cell')[3]
  return cell?.querySelector('.tb-value')?.getAttribute('title') ?? null
}

/** 选中台账主机（未连接态：图签指纹格按 host:port 查缓存）。 */
async function selectBookmark(): Promise<void> {
  const row = await screen.findByTestId('ledger-b1')
  fireEvent.click(row)
}

beforeEach(() => {
  vi.clearAllMocks()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  window.localStorage.clear()
  invokeMock.mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  })
})

afterEach(() => {
  cleanup()
})

describe('S5 图签指纹格三态', () => {
  it('未连接选中主机：缓存有记录=短指纹，title 为完整指纹，可打开详情', async () => {
    installBackend({ bookmarks: [bookmark()], credentials: [credential()], knownHosts: [RECORD] })
    render(<App />)
    await selectBookmark()

    await waitFor(() => expect(fingerprintValue()).toBe(SHORT))
    expect(fingerprintTitle()).toBe(RECORD.fingerprint)
    expect(screen.getByRole('button', { name: '查看指纹详情' })).toBeTruthy()
  })

  it('未连接选中主机：无记录="未记录"，指纹格不可聚焦', async () => {
    installBackend({ bookmarks: [bookmark()], credentials: [credential()], knownHosts: [] })
    render(<App />)
    await selectBookmark()

    await waitFor(() => expect(fingerprintValue()).toBe('未记录'))
    expect(screen.queryByRole('button', { name: '查看指纹详情' })).toBeNull()
  })

  it('读取失败="读取失败"（损坏文件错误不被当作空集合），不提供详情入口', async () => {
    installBackend({
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: { error: 'io error: malformed known_hosts line: "broken"' },
    })
    render(<App />)
    await selectBookmark()

    await waitFor(() => expect(fingerprintValue()).toBe('读取失败'))
    expect(fingerprintTitle()).toContain('malformed known_hosts line')
    expect(screen.queryByRole('button', { name: '查看指纹详情' })).toBeNull()
  })
})

describe('S5 指纹详情与清除', () => {
  async function openDetail(state: BackendState): Promise<HTMLElement> {
    installBackend(state)
    render(<App />)
    await selectBookmark()
    await waitFor(() => expect(fingerprintValue()).toBe(SHORT))
    fireEvent.click(screen.getByRole('button', { name: '查看指纹详情' }))
    return screen.getByRole('dialog', { name: '主机指纹详情' })
  }

  it('详情显示 host:port/完整指纹/共用说明；复制写入完整指纹', async () => {
    const panel = await openDetail({
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD],
    })
    expect(within(panel).getByText('10.0.0.8:22')).toBeTruthy()
    expect(within(panel).getByText(RECORD.fingerprint)).toBeTruthy()
    expect(
      within(panel).getByText('该记录按主机:端口保存，供所有指向该地址的主机共用'),
    ).toBeTruthy()

    fireEvent.click(within(panel).getByRole('button', { name: '复制' }))
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(RECORD.fingerprint),
    )
    await waitFor(() => expect(within(panel).getByRole('button', { name: '已复制' })).toBeTruthy())
  })

  it('清除记录走 danger 确认（初始焦点取消）；确认后按 host/port 清除并刷新缓存', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD],
    }
    const panel = await openDetail(state)

    fireEvent.click(within(panel).getByRole('button', { name: '清除记录' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }))
    expect(dialog.textContent).toContain('下次接通将重新按首次连接确认')
    expect(within(dialog).getByRole('button', { name: '清除记录' }).className).toContain(
      'btn-danger',
    )

    // 取消：不调用命令，详情与记录保持。
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(forgetCalls()).toEqual([])
    expect(screen.getByRole('dialog', { name: '主机指纹详情' })).toBeTruthy()

    fireEvent.click(within(panel).getByRole('button', { name: '清除记录' }))
    const confirmDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '清除记录' }))
    await waitFor(() => expect(forgetCalls()).toEqual([{ host: '10.0.0.8', port: 22 }]))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '主机指纹详情' })).toBeNull())
    await waitFor(() => expect(fingerprintValue()).toBe('未记录'))
  })

  it('清除失败：显示恢复错误，详情与缓存记录保持（不以成功关闭）', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD],
      forgetError: 'io error: permission denied',
    }
    const panel = await openDetail(state)

    fireEvent.click(within(panel).getByRole('button', { name: '清除记录' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清除记录' }))

    await waitFor(() =>
      expect(within(panel).getByText('清除主机指纹记录失败：io error: permission denied')).toBeTruthy(),
    )
    expect(screen.getByRole('dialog', { name: '主机指纹详情' })).toBeTruthy()
    expect(fingerprintValue()).toBe(SHORT)
  })
})

describe('S5 全局主机指纹列表', () => {
  async function openList(): Promise<HTMLElement> {
    fireEvent.click(screen.getByText('主机指纹'))
    return screen.findByRole('dialog', { name: '主机指纹' })
  }

  it('空态显示"尚无记录"；关闭返回', async () => {
    installBackend({ bookmarks: [bookmark()], credentials: [credential()], knownHosts: [] })
    render(<App />)
    await screen.findByTestId('ledger-b1')
    const panel = await openList()
    await waitFor(() => expect(within(panel).getByText('尚无记录')).toBeTruthy())
    fireEvent.click(within(panel).getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog', { name: '主机指纹' })).toBeNull()
  })

  it('记录列表：每行 host:port/短指纹，[清除] 确认后只删目标并刷新列表', async () => {
    const other: KnownHostRecord = { host: '10.0.0.9', port: 2200, fingerprint: 'SHA256:Other9876543210+/=' }
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: [RECORD, other],
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')
    const panel = await openList()

    const row = within(panel).getByText('10.0.0.8:22').closest('.knownhost-row') as HTMLElement
    expect(row.textContent).toContain(`SHA256:…${RECORD.fingerprint.slice(-10)}`)
    fireEvent.click(within(row).getByRole('button', { name: '清除' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清除记录' }))
    await waitFor(() => expect(forgetCalls()).toEqual([{ host: '10.0.0.8', port: 22 }]))
    await waitFor(() => expect(within(panel).queryByText('10.0.0.8:22')).toBeNull())
    expect(within(panel).getByText('10.0.0.9:2200')).toBeTruthy()
  })

  it('读取错误：显示错误摘要 + 重建记录文件 danger 确认；成功后缓存为空、错误消失', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: { error: 'io error: malformed known_hosts line: "broken"' },
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')
    const panel = await openList()

    await waitFor(() =>
      expect(
        within(panel).getByText(
          '读取主机指纹记录失败：io error: malformed known_hosts line: "broken"',
        ),
      ).toBeTruthy(),
    )

    // 取消重建：不调用 reset，错误保持。
    fireEvent.click(
      within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' }),
    )
    const cancelDialog = await screen.findByRole('alertdialog')
    expect(document.activeElement).toBe(within(cancelDialog).getByRole('button', { name: '取消' }))
    fireEvent.click(within(cancelDialog).getByRole('button', { name: '取消' }))
    expect(resetCalls()).toEqual([])

    // 确认重建：known_hosts_reset → 重新读取为空 → 空态与错误消失。
    fireEvent.click(
      within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' }),
    )
    const resetDialog = await screen.findByRole('alertdialog')
    expect(resetDialog.textContent).toContain('清空全部指纹记录')
    fireEvent.click(within(resetDialog).getByRole('button', { name: '重建记录文件' }))
    await waitFor(() => expect(resetCalls()).toHaveLength(1))
    await waitFor(() => expect(within(panel).getByText('尚无记录')).toBeTruthy())
    expect(within(panel).queryByText('读取主机指纹记录失败', { exact: false })).toBeNull()
  })

  it('重建失败：显示恢复错误，错误摘要保持（可再次重建）', async () => {
    const state: BackendState = {
      bookmarks: [bookmark()],
      credentials: [credential()],
      knownHosts: { error: 'io error: malformed known_hosts line: "broken"' },
      resetError: 'io error: permission denied',
    }
    installBackend(state)
    render(<App />)
    await screen.findByTestId('ledger-b1')
    const panel = await openList()
    await waitFor(() => expect(within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' })).toBeTruthy())

    fireEvent.click(
      within(panel).getByRole('button', { name: '重建记录文件（清空全部指纹记录）' }),
    )
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '重建记录文件' }))
    await waitFor(() =>
      expect(within(panel).getByText('重建主机指纹记录文件失败：io error: permission denied')).toBeTruthy(),
    )
    expect(within(panel).queryByText('尚无记录')).toBeNull()
  })
})
