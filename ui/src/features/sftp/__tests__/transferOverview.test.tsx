//! F3 Task 2：全局传输总览（TDD）。
//!
//! - `TransferQueue mode="overview"`：始终展开、无抽屉开关；聚合所有主机的
//!   活动/历史；`hostFilter`（全部/具体主机/未知主机）与 `hostLabel` 行标签；
//! - 全局清空只删 done 历史（history.clear）并在确认文案中明确所有主机；
//!   failed/paused/restore-pending 与 `tk-transfers` 不受影响；抽屉仍走
//!   当前主机 `clearScoped`（既有 queue.test 覆盖）；
//! - `TransferOverview` 模态：主机筛选（全部/有任务的主机/未知主机）、
//!   主机映射（bookmark 名称；未知显示“未知主机 / 会话 <id>”）、打开时
//!   reconcile、共享冲突队列 + ConflictDialog、Esc/初始焦点/aria/背板；
//! - App 主窗 header 入口；弹出窗口无入口；关闭总览不影响页签/传输。

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import App from '../../../App'
import TransferOverview from '../TransferOverview'
import TransferQueue from '../TransferQueue'
import UpdateDialog from '../../update/UpdateDialog'
import { useUpdateStore } from '../../update/updateStore'
import {
  TRANSFER_STORAGE_KEY,
  useTransferStore,
  type TransferItemView,
} from '../transferStore'
import {
  DEFAULT_TRANSFER_HISTORY_SETTINGS,
  TRANSFER_HISTORY_STORAGE_KEY,
  useTransferHistoryStore,
  type TransferHistoryRecord,
} from '../transferHistory'
import { useWorkspace } from '../../../stores/workspace'
import type { Bookmark } from '../../connections/store'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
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

/** 原始动作引用（部分用例以 spy 替换 action，用例间复位）。 */
const ORIGINAL_ACTIONS = {
  pause: useTransferStore.getState().pause,
  resume: useTransferStore.getState().resume,
  cancel: useTransferStore.getState().cancel,
  retry: useTransferStore.getState().retry,
  restore: useTransferStore.getState().restore,
  reconcile: useTransferStore.getState().reconcile,
}

const HISTORY_NOW = new Date(2026, 4, 20, 10, 30).getTime()

function viewItem(patch: Partial<TransferItemView> = {}): TransferItemView {
  return {
    id: 1,
    sessionId: 7,
    hostId: 'host-a',
    direction: 'upload',
    localPath: 'C:\\tmp\\a.bin',
    remotePath: '/home/user/a.bin',
    state: 'queued',
    bytesDone: 0,
    size: 1000,
    speedBps: 0,
    ...patch,
  }
}

function historyRecord(
  patch: Partial<TransferHistoryRecord> = {},
): TransferHistoryRecord {
  return {
    historyKey: 'hk-1',
    id: 1,
    sessionId: 7,
    hostId: 'host-a',
    direction: 'upload',
    localPath: 'C:\\tmp\\a.bin',
    remotePath: '/home/user/a.bin',
    size: 1024,
    result: 'done',
    finishedAt: HISTORY_NOW,
    ...patch,
  }
}

function seed(
  items: TransferItemView[],
  activeHostSessions: Record<string, number[]> = {},
): void {
  act(() => {
    useTransferStore.setState({
      items,
      activeHostSessions,
      pendingProgress: {},
      pendingDone: {},
      retiredIds: [],
      busyIds: [],
    })
  })
}

function seedHistory(records: TransferHistoryRecord[] = []): void {
  act(() => {
    useTransferHistoryStore.setState({
      records,
      settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
      tombstones: [],
      clearedAt: null,
      processKeys: {},
      persistenceEnabled: true,
    })
  })
}

function openHistoryTab(): void {
  fireEvent.click(screen.getByTestId('transfer-view-tab-history'))
}

function rowEl(id: number): HTMLElement {
  return screen.getByTestId(`transfer-row-${id}`)
}

function overviewDialog(): HTMLElement {
  return screen.getByRole('dialog', { name: '传输总览' })
}

function bookmark(id: string, name: string): Bookmark {
  return {
    id,
    name,
    group_id: null,
    host: '10.0.0.8',
    port: 22,
    username: 'root',
    credential_id: null,
    color: null,
    favorite: false,
    last_connected_at: null,
  }
}

/** 读取组件样式表并返回指定选择器规则体（支持逗号选择器组；CSS 断言用）。 */
function cssRule(selector: string): string {
  const styles = readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
    'utf-8',
  ).replace(/\/\*[\s\S]*?\*\//g, '')
  for (const match of styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map((entry) => entry.trim())
    if (selectors.includes(selector)) return match[2]
  }
  throw new Error(`CSS rule not found: ${selector}`)
}

beforeEach(() => {
  invokeMock.mockReset()
  invokeMock.mockImplementation(async (command: string) => {
    if (command === 'transfer_list') return []
    if (command === 'remote_list') return []
    if (command === 'local_list_dir') return { entries: [], partial: false, skippedCount: 0 }
    return undefined
  })
  listenMock.mockReset()
  listenMock.mockImplementation((async () => () => {}) as never)
  window.localStorage.clear()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useTransferStore.setState({
    items: [],
    activeHostSessions: {},
    pendingProgress: {},
    pendingDone: {},
    retiredIds: [],
    busyIds: [],
    ...ORIGINAL_ACTIONS,
  })
  useTransferHistoryStore.setState({
    records: [],
    settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
    tombstones: [],
    clearedAt: null,
    processKeys: {},
    persistenceEnabled: true,
  })
})

afterEach(() => {
  cleanup()
  delete (window as Window & { __TK_SFTP_POPOUT__?: unknown }).__TK_SFTP_POPOUT__
})

describe('TransferQueue overview 模式：始终展开与全主机聚合', () => {
  it('不渲染抽屉开关、始终展开；活动/历史聚合所有主机', () => {
    seed([
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'running' }),
      viewItem({ id: 2, hostId: 'host-b', sessionId: 8, state: 'queued' }),
      viewItem({ id: 3, hostId: null, sessionId: 9, state: 'paused' }),
      viewItem({
        id: 4,
        hostId: 'host-b',
        sessionId: 8,
        state: 'failed',
        error: 'boom',
        finishedAt: HISTORY_NOW,
      }),
    ])
    seedHistory([
      historyRecord({ historyKey: 'hk-a', id: 5, hostId: 'host-a' }),
      historyRecord({
        historyKey: 'hk-null',
        id: 6,
        hostId: null,
        sessionId: 9,
        finishedAt: HISTORY_NOW - 1000,
      }),
    ])

    render(<TransferQueue mode="overview" />)

    expect(screen.queryByTestId('transfer-queue-toggle')).toBeNull()
    expect(screen.getByTestId('transfer-queue').getAttribute('data-open')).toBe('1')
    expect(screen.getByTestId('transfer-queue').getAttribute('data-mode')).toBe(
      'overview',
    )
    const list = screen.getByTestId('transfer-queue-list')
    for (const id of [1, 2, 3]) {
      expect(within(list).getByTestId(`transfer-row-${id}`)).toBeTruthy()
    }
    expect(screen.queryByTestId('transfer-row-4')).toBeNull()
    expect(screen.getByTestId('transfer-tab-activity-count').textContent).toBe('3')
    expect(screen.getByTestId('transfer-tab-history-count').textContent).toBe('3')

    openHistoryTab()
    expect(screen.getByTestId('transfer-row-4')).toBeTruthy()
    expect(screen.getByTestId('transfer-history-row-hk-a')).toBeTruthy()
    expect(screen.getByTestId('transfer-history-row-hk-null')).toBeTruthy()
  })

  it('hostFilter：具体主机、未知主机、未设置（全部）分别过滤活动与历史', () => {
    seed([
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'queued' }),
      viewItem({ id: 2, hostId: 'host-b', sessionId: 8, state: 'running' }),
      viewItem({ id: 3, hostId: null, sessionId: 9, state: 'paused' }),
    ])
    seedHistory([
      historyRecord({ historyKey: 'hk-a', id: 5, hostId: 'host-a' }),
      historyRecord({
        historyKey: 'hk-b',
        id: 6,
        hostId: 'host-b',
        sessionId: 8,
        finishedAt: HISTORY_NOW - 1000,
      }),
      historyRecord({
        historyKey: 'hk-null',
        id: 7,
        hostId: null,
        sessionId: 9,
        finishedAt: HISTORY_NOW - 2000,
      }),
    ])

    const view = render(
      <TransferQueue mode="overview" hostFilter="host-a" />,
    )
    let list = screen.getByTestId('transfer-queue-list')
    expect(within(list).getByTestId('transfer-row-1')).toBeTruthy()
    expect(screen.queryByTestId('transfer-row-2')).toBeNull()
    expect(screen.queryByTestId('transfer-row-3')).toBeNull()
    expect(screen.getByTestId('transfer-tab-activity-count').textContent).toBe('1')
    openHistoryTab()
    expect(screen.getByTestId('transfer-history-row-hk-a')).toBeTruthy()
    expect(screen.queryByTestId('transfer-history-row-hk-b')).toBeNull()
    expect(screen.queryByTestId('transfer-history-row-hk-null')).toBeNull()

    view.rerender(<TransferQueue mode="overview" hostFilter="unknown" />)
    fireEvent.click(screen.getByTestId('transfer-view-tab-activity'))
    list = screen.getByTestId('transfer-queue-list')
    expect(within(list).getByTestId('transfer-row-3')).toBeTruthy()
    expect(screen.queryByTestId('transfer-row-1')).toBeNull()
    expect(screen.queryByTestId('transfer-row-2')).toBeNull()
    openHistoryTab()
    expect(screen.getByTestId('transfer-history-row-hk-null')).toBeTruthy()
    expect(screen.queryByTestId('transfer-history-row-hk-a')).toBeNull()

    view.rerender(<TransferQueue mode="overview" />)
    fireEvent.click(screen.getByTestId('transfer-view-tab-activity'))
    list = screen.getByTestId('transfer-queue-list')
    expect(list.children).toHaveLength(3)

    view.rerender(<TransferQueue mode="overview" hostFilter={null} />)
    list = screen.getByTestId('transfer-queue-list')
    expect(list.children).toHaveLength(3)
  })

  it('hostLabel：活动、失败、已完成行显示主机标签', () => {
    seed([
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'running' }),
      viewItem({
        id: 4,
        hostId: null,
        sessionId: 8,
        state: 'failed',
        error: 'boom',
        finishedAt: HISTORY_NOW,
      }),
    ])
    seedHistory([historyRecord({ historyKey: 'hk-a', id: 5, hostId: 'host-a' })])

    render(
      <TransferQueue
        mode="overview"
        hostLabel={(hostId, sessionId) =>
          hostId === null ? `未知:${sessionId}` : `主机:${hostId}`
        }
      />,
    )

    expect(screen.getByTestId('transfer-host-1').textContent).toBe('主机:host-a')
    openHistoryTab()
    expect(screen.getByTestId('transfer-host-4').textContent).toBe('未知:8')
    expect(screen.getByTestId('history-host-hk-a').textContent).toBe('主机:host-a')
  })
it('hostFilter 非空且无匹配时显示主机筛选空态，不回退全局空态', () => {
    render(<TransferQueue mode="overview" hostFilter="host-a" />)
    expect(screen.getByTestId('transfer-queue-empty').textContent).toBe(
      '该主机暂无传输任务',
    )
    openHistoryTab()
    expect(screen.getByTestId('transfer-history-empty').textContent).toBe(
      '该主机暂无传输历史',
    )
  })

  it('hostFilter 变化时清除上一筛选下的动作错误条', async () => {
    const retry = vi.fn(async () => {
      throw new Error('retry failed')
    })
    useTransferStore.setState({ retry })
    seed(
      [
        viewItem({
          id: 4,
          hostId: 'host-a',
          state: 'failed',
          error: 'boom',
        }),
      ],
      { 'host-a': [7] },
    )
    const view = render(<TransferQueue mode="overview" />)
    openHistoryTab()
    fireEvent.click(within(rowEl(4)).getByRole('button', { name: '重试' }))
    expect(await screen.findByTestId('transfer-queue-error')).toBeTruthy()

    view.rerender(<TransferQueue mode="overview" hostFilter="host-b" />)
    await waitFor(() => {
      expect(screen.queryByTestId('transfer-queue-error')).toBeNull()
    })
  })
})

describe('TransferQueue overview 模式：全局清空', () => {
  it('确认明确所有主机；只清 done 历史，失败/暂停/待恢复与 tk-transfers 不受影响', () => {
    const items = [
      viewItem({
        id: 4,
        hostId: 'host-a',
        state: 'failed',
        error: 'boom',
        finishedAt: HISTORY_NOW,
      }),
      viewItem({ id: 5, hostId: 'host-b', sessionId: 8, state: 'paused' }),
      viewItem({
        id: -1,
        hostId: 'host-a',
        state: 'restore-pending',
        bytesDone: 100,
      }),
    ]
    seed(items)
    seedHistory([
      historyRecord({ historyKey: 'hk-a', id: 6, hostId: 'host-a' }),
      historyRecord({
        historyKey: 'hk-b',
        id: 7,
        hostId: 'host-b',
        sessionId: 8,
        finishedAt: HISTORY_NOW - 1000,
      }),
      historyRecord({
        historyKey: 'hk-null',
        id: 8,
        hostId: null,
        sessionId: 9,
        finishedAt: HISTORY_NOW - 2000,
      }),
    ])
    const stored = JSON.stringify([{ sentinel: true }])
    window.localStorage.setItem(TRANSFER_STORAGE_KEY, stored)

    render(<TransferQueue mode="overview" />)
    openHistoryTab()

    const clear = screen.getByTestId('history-clear') as HTMLButtonElement
    expect(clear.disabled).toBe(false)
    expect(clear.textContent).toBe('清空所有主机已完成')
    expect(clear.getAttribute('title')).toBe('清空所有主机已完成历史')

    fireEvent.click(clear)
    const dialog = screen.getByRole('alertdialog', {
      name: '清空所有主机已完成历史',
    })
    expect(within(dialog).getByText(/将删除所有主机/)).toBeTruthy()
    expect(within(dialog).getByText(/不影响失败、暂停或待恢复任务/)).toBeTruthy()
    expect(
      within(dialog).getByRole('button', { name: '清空所有主机' }),
    ).toBeTruthy()

    // 取消不清空。
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(useTransferHistoryStore.getState().records).toHaveLength(3)

    fireEvent.click(screen.getByTestId('history-clear'))
    fireEvent.click(
      within(
        screen.getByRole('alertdialog', { name: '清空所有主机已完成历史' }),
      ).getByRole('button', { name: '清空所有主机' }),
    )

    expect(useTransferHistoryStore.getState().records).toEqual([])
    expect(useTransferStore.getState().items).toEqual(items)
    expect(window.localStorage.getItem(TRANSFER_STORAGE_KEY)).toBe(stored)
    expect(screen.queryByTestId('transfer-history-row-hk-a')).toBeNull()
    expect(rowEl(4)).toBeTruthy()
    // failed 仍计入历史 tab；done 记录已清空。
    expect(screen.getByTestId('transfer-tab-history-count').textContent).toBe('1')
    expect(
      (screen.getByTestId('history-clear') as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('总览内嵌清空确认 + 更新提示：更新提示接管焦点/Esc（N-05/N-07）', async () => {
    seedHistory([historyRecord({ historyKey: 'hk-a', id: 6, hostId: 'host-a' })])
    render(
      <>
        <TransferQueue mode="overview" />
        <UpdateDialog />
      </>,
    )
    openHistoryTab()
    fireEvent.click(screen.getByTestId('history-clear'))
    const confirmDialog = screen.getByRole('alertdialog', {
      name: '清空所有主机已完成历史',
    })
    const cancelButton = within(confirmDialog).getByRole('button', {
      name: '取消',
    })
    expect(document.activeElement).toBe(cancelButton)

    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: {
          version: '1.4.0',
          notes: null,
          date: null,
          download: async () => {},
          install: async () => {},
          close: async () => {},
        },
        progress: null,
        error: null,
        lastCheckedAt: null,
        lastResult: null,
        manual: true,
        promptOpen: true,
      })
    })
    const updateDialog = await screen.findByRole('dialog', { name: '软件更新' })
    const download = within(updateDialog).getByRole('button', {
      name: '下载并安装',
    })
    expect(document.activeElement).toBe(download)
    expect((updateDialog.parentElement as HTMLElement).style.zIndex).toBe('55')
    expect((confirmDialog.parentElement as HTMLElement).style.zIndex).toBe('45')

    fireEvent.keyDown(window, { key: 'Tab' })
    expect(updateDialog.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull(),
    )
    expect(
      screen.getByRole('alertdialog', { name: '清空所有主机已完成历史' }),
    ).toBeTruthy()
    await waitFor(() =>
      expect(confirmDialog.contains(document.activeElement)).toBe(true),
    )

    fireEvent.click(within(confirmDialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})

describe('总览长路径横向约束（F3 Task 4）', () => {
  // 110+ 字符文件名（Task 3 实机触发溢出的压力用例）。
  const LONG_NAME = `${'very-long-file-name-'.repeat(7)}payload.bin`
  const LONG_REMOTE = `/srv/${'nested-directory/'.repeat(4)}${LONG_NAME}`
  const LONG_LOCAL = `C:\\Users\\tester\\Downloads\\${LONG_NAME}`

  it('长名称行保留完整 title 与 ellipsis；队列/body/列表/行/名称列可收缩且不横向滚动', () => {
    seed([
      viewItem({
        id: 1,
        state: 'running',
        remotePath: LONG_REMOTE,
        localPath: LONG_LOCAL,
      }),
    ])
    seedHistory([
      historyRecord({
        historyKey: 'hk-long',
        id: 2,
        remotePath: LONG_REMOTE,
        localPath: LONG_LOCAL,
      }),
    ])

    render(<TransferQueue mode="overview" />)
    expect(screen.getByTestId('transfer-queue').getAttribute('data-mode')).toBe(
      'overview',
    )

    const fullTitle = `${LONG_LOCAL} → ${LONG_REMOTE}`
    const activeName = screen.getByTestId('transfer-name-1')
    expect(activeName.className).toContain('transfer-name')
    expect(activeName.textContent).toBe(LONG_NAME)
    expect(activeName.getAttribute('title')).toBe(fullTitle)

    openHistoryTab()
    const historyName = screen.getByTestId('history-name-hk-long')
    expect(historyName.className).toContain('transfer-name')
    expect(historyName.textContent).toBe(LONG_NAME)
    expect(historyName.getAttribute('title')).toBe(fullTitle)

    // 收缩链：总览 body → 队列 → body → 列表/滚动区 → 行 → 名称列。
    for (const selector of [
      '.transfer-overview-body',
      '.transfer-queue',
      '.transfer-queue[data-mode="overview"]',
      '.transfer-queue-body',
      '.transfer-queue-list',
      '.transfer-queue-scroll',
      '.transfer-queue-history',
      '.transfer-history-list',
      '.transfer-row',
      '.transfer-row-main',
      '.transfer-row-meta',
      '.transfer-name',
    ]) {
      expect(cssRule(selector), selector).toMatch(/min-width:\s*0/)
    }
    // 容器裁剪横向溢出；列表不出现横向滚动条。
    expect(cssRule('.transfer-overview-body')).toMatch(/overflow:\s*hidden/)
    expect(cssRule('.transfer-queue')).toMatch(/max-width:\s*100%/)
    expect(cssRule('.transfer-queue').replace(/\s+/g, ' ')).toMatch(
      /overflow: hidden/,
    )
    expect(cssRule('.transfer-queue-list')).toMatch(/overflow-x:\s*hidden/)
    expect(cssRule('.transfer-queue-scroll')).toMatch(/overflow-x:\s*hidden/)
    expect(cssRule('.transfer-row')).toMatch(/overflow:\s*hidden/)
    // 名称列单行 ellipsis，完整路径由 title 保留。
    expect(cssRule('.transfer-name')).toMatch(/overflow:\s*hidden/)
    expect(cssRule('.transfer-name')).toMatch(/text-overflow:\s*ellipsis/)
    expect(cssRule('.transfer-name').replace(/\s+/g, ' ')).toMatch(
      /white-space: nowrap/,
    )
    // 历史工具栏在窄窗可换行/收缩，不撑宽模态。
    expect(cssRule('.transfer-history-toolbar')).toMatch(/flex-wrap:\s*wrap/)
    expect(cssRule('.transfer-history-toolbar')).toMatch(/max-width:\s*100%/)
    expect(cssRule('.transfer-history-actions')).toMatch(/max-width:\s*100%/)
    expect(cssRule('.transfer-filter-group')).toMatch(/flex-wrap:\s*wrap/)
  })
})

describe('TransferOverview 模态：聚合、筛选与主机映射', () => {
  it('open=false 不渲染；打开后 aria/初始焦点/主机选项与行标签正确', () => {
    seed([
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'running' }),
      viewItem({ id: 2, hostId: 'host-b', sessionId: 8, state: 'queued' }),
      viewItem({ id: 3, hostId: null, sessionId: 9, state: 'paused' }),
      viewItem({ id: 5, hostId: 'host-c', sessionId: 10, state: 'queued' }),
    ])
    seedHistory([
      historyRecord({ historyKey: 'hk-a', id: 6, hostId: 'host-a' }),
      historyRecord({
        historyKey: 'hk-null',
        id: 7,
        hostId: null,
        sessionId: 9,
        finishedAt: HISTORY_NOW - 1000,
      }),
    ])

    const onClose = vi.fn()
    const view = render(
      <TransferOverview open={false} onClose={onClose} bookmarks={[]} />,
    )
    expect(screen.queryByTestId('transfer-overview')).toBeNull()

    view.rerender(
      <TransferOverview
        open
        onClose={onClose}
        bookmarks={[bookmark('host-a', 'Web'), bookmark('host-b', 'DB')]}
      />,
    )

    const dialog = overviewDialog()
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-labelledby')).toBeTruthy()
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: '关闭传输总览' }),
    )
    const select = screen.getByTestId(
      'transfer-overview-host-filter',
    ) as HTMLSelectElement
    expect(
      within(select).getByRole('option', { name: '全部主机' }),
    ).toBeTruthy()
    expect(within(select).getByRole('option', { name: 'Web' })).toBeTruthy()
    expect(within(select).getByRole('option', { name: 'DB' })).toBeTruthy()
    // 无任务书签不出现在筛选列表。
    expect(within(select).queryByRole('option', { name: 'Backup' })).toBeNull()
    expect(
      within(select).getByRole('option', { name: '未知主机（无归属）' }),
    ).toBeTruthy()

    const list = screen.getByTestId('transfer-queue-list')
    expect(list.children).toHaveLength(4)
    // bookmark 映射 + 未知 hostId / hostId=null 的会话号兜底。
    expect(screen.getByTestId('transfer-host-1').textContent).toBe('Web')
    expect(screen.getByTestId('transfer-host-2').textContent).toBe('DB')
    expect(screen.getByTestId('transfer-host-3').textContent).toBe(
      '未知主机 / 会话 9',
    )
    expect(screen.getByTestId('transfer-host-5').textContent).toBe(
      '未知主机 / 会话 10',
    )

    openHistoryTab()
    expect(screen.getByTestId('history-host-hk-a').textContent).toBe('Web')
    expect(screen.getByTestId('history-host-hk-null').textContent).toBe(
      '未知主机 / 会话 9',
    )
  })

  it('同名书签筛选选项追加短 id；未知主机选项不与真实书签重名', () => {
    seed([
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'running' }),
      viewItem({ id: 2, hostId: 'host-b', sessionId: 8, state: 'queued' }),
      viewItem({ id: 3, hostId: 'host-c', sessionId: 9, state: 'queued' }),
      viewItem({ id: 4, hostId: null, sessionId: 10, state: 'queued' }),
    ])
    render(
      <TransferOverview
        open
        onClose={vi.fn()}
        bookmarks={[
          bookmark('host-a', 'Web'),
          bookmark('host-b', 'Web'),
          bookmark('host-c', '未知主机（无归属）'),
        ]}
      />,
    )

    const select = screen.getByTestId(
      'transfer-overview-host-filter',
    ) as HTMLSelectElement
    expect(
      within(select).getByRole('option', { name: 'Web · host-a' }),
    ).toBeTruthy()
    expect(
      within(select).getByRole('option', { name: 'Web · host-b' }),
    ).toBeTruthy()
    // 与未知主机哨兵同名的书签追加短 id，避免不可区分。
    expect(
      within(select).getByRole('option', {
        name: '未知主机（无归属） · host-c',
      }),
    ).toBeTruthy()
    expect(
      within(select).getByRole('option', { name: '未知主机（无归属）' }),
    ).toBeTruthy()
  })

  it('主机筛选切换（具体/未知/全部）过滤活动与历史', () => {
    seed([
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'running' }),
      viewItem({ id: 2, hostId: 'host-b', sessionId: 8, state: 'queued' }),
      viewItem({ id: 3, hostId: null, sessionId: 9, state: 'paused' }),
    ])
    seedHistory([
      historyRecord({ historyKey: 'hk-a', id: 6, hostId: 'host-a' }),
      historyRecord({
        historyKey: 'hk-b',
        id: 7,
        hostId: 'host-b',
        sessionId: 8,
        finishedAt: HISTORY_NOW - 1000,
      }),
      historyRecord({
        historyKey: 'hk-null',
        id: 8,
        hostId: null,
        sessionId: 9,
        finishedAt: HISTORY_NOW - 2000,
      }),
    ])
    render(
      <TransferOverview
        open
        onClose={vi.fn()}
        bookmarks={[bookmark('host-a', 'Web'), bookmark('host-b', 'DB')]}
      />,
    )

    const select = screen.getByTestId(
      'transfer-overview-host-filter',
    ) as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'host:host-b' } })
    let list = screen.getByTestId('transfer-queue-list')
    expect(within(list).getByTestId('transfer-row-2')).toBeTruthy()
    expect(screen.queryByTestId('transfer-row-1')).toBeNull()
    expect(screen.queryByTestId('transfer-row-3')).toBeNull()
    openHistoryTab()
    expect(screen.getByTestId('transfer-history-row-hk-b')).toBeTruthy()
    expect(screen.queryByTestId('transfer-history-row-hk-a')).toBeNull()
    expect(screen.queryByTestId('transfer-history-row-hk-null')).toBeNull()

    fireEvent.change(select, { target: { value: 'unknown' } })
    fireEvent.click(screen.getByTestId('transfer-view-tab-activity'))
    list = screen.getByTestId('transfer-queue-list')
    expect(within(list).getByTestId('transfer-row-3')).toBeTruthy()
    expect(screen.queryByTestId('transfer-row-1')).toBeNull()
    openHistoryTab()
    expect(screen.getByTestId('transfer-history-row-hk-null')).toBeTruthy()
    expect(screen.queryByTestId('transfer-history-row-hk-b')).toBeNull()

    fireEvent.change(select, { target: { value: 'all' } })
    fireEvent.click(screen.getByTestId('transfer-view-tab-activity'))
    list = screen.getByTestId('transfer-queue-list')
    expect(list.children).toHaveLength(3)
  })

  it('受控 hostFilter/onHostFilterChange：值由外部决定，变更只上抛', () => {
    seed([
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'running' }),
      viewItem({ id: 2, hostId: 'host-b', sessionId: 8, state: 'queued' }),
    ])
    const onHostFilterChange = vi.fn()
    render(
      <TransferOverview
        open
        onClose={vi.fn()}
        bookmarks={[bookmark('host-a', 'Web'), bookmark('host-b', 'DB')]}
        hostFilter="host-b"
        onHostFilterChange={onHostFilterChange}
      />,
    )

    const select = screen.getByTestId(
      'transfer-overview-host-filter',
    ) as HTMLSelectElement
    expect(select.value).toBe('host:host-b')
    expect(screen.getByTestId('transfer-row-2')).toBeTruthy()
    expect(screen.queryByTestId('transfer-row-1')).toBeNull()

    fireEvent.change(select, { target: { value: 'unknown' } })
    expect(onHostFilterChange).toHaveBeenCalledWith('unknown')
    // 受控值未变化：视图保持 host-b，不做内部切换。
    expect(select.value).toBe('host:host-b')
    expect(screen.getByTestId('transfer-row-2')).toBeTruthy()
  })

  it('空态：无任务与无历史分别显示空文案', () => {
    render(
      <TransferOverview open onClose={vi.fn()} bookmarks={[]} />,
    )
    expect(screen.getByTestId('transfer-queue-empty').textContent).toBe(
      '暂无传输任务',
    )
    openHistoryTab()
    expect(
      screen.getByTestId('transfer-history-list').textContent,
    ).toContain('暂无传输历史')
  })

  it('打开（挂载）时 reconcile 一次', async () => {
    const reconcile = vi.fn(async () => [])
    useTransferStore.setState({ reconcile })
    const view = render(
      <TransferOverview open={false} onClose={vi.fn()} bookmarks={[]} />,
    )
    expect(reconcile).not.toHaveBeenCalled()

    view.rerender(<TransferOverview open onClose={vi.fn()} bookmarks={[]} />)
    await waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1))
  })
})

describe('TransferOverview 模态：关闭、键盘与冲突', () => {
  it('Esc 关闭；背板需按下与释放都在层外才关闭', () => {
    const onClose = vi.fn()
    render(<TransferOverview open onClose={onClose} bookmarks={[]} />)
    const dialog = overviewDialog()
    const backdrop = dialog.parentElement
    expect(backdrop).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    onClose.mockClear()
    fireEvent.mouseDown(dialog)
    fireEvent.mouseUp(backdrop as HTMLElement)
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(backdrop as HTMLElement)
    fireEvent.mouseUp(backdrop as HTMLElement)
    expect(onClose).toHaveBeenCalledTimes(1)

    // 关闭按钮同样上抛关闭。
    onClose.mockClear()
    fireEvent.click(
      within(dialog).getByRole('button', { name: '关闭传输总览' }),
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Tab 循环限制在模态内：首尾回绕，焦点落到 body 后回到面板', () => {
    render(<TransferOverview open onClose={vi.fn()} bookmarks={[]} />)
    const dialog = overviewDialog()
    const close = within(dialog).getByRole('button', { name: '关闭传输总览' })
    expect(document.activeElement).toBe(close)

    // 首端 Shift+Tab → 最后一个可聚焦控件（反向回绕）。
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(close)

    // 尾端 Tab → 回到关闭按钮（正向回绕）。
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(close)

    // 失焦到 body 后立即回到面板内（focusout 守卫）。
    ;(document.activeElement as HTMLElement).blur()
    expect(dialog.contains(document.activeElement)).toBe(true)

    // 程序化聚焦面板外元素同样被 focusin 守卫收回。
    const outside = document.createElement('button')
    outside.type = 'button'
    document.body.append(outside)
    outside.focus()
    expect(dialog.contains(document.activeElement)).toBe(true)
    outside.remove()
  })

  it('确认对话框打开时 Esc 不关闭总览（归确认对话框）', () => {
    seedHistory([historyRecord({ historyKey: 'hk-a', id: 6, hostId: 'host-a' })])
    const onClose = vi.fn()
    render(<TransferOverview open onClose={onClose} bookmarks={[]} />)
    openHistoryTab()
    fireEvent.click(screen.getByTestId('history-clear'))
    expect(
      screen.getByRole('alertdialog', { name: '清空所有主机已完成历史' }),
    ).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('关闭时卸载冲突队列：关闭后到达的冲突按 skip 收尾，不留悬挂动作', async () => {
    seed(
      [
        viewItem({
          id: -1,
          hostId: 'host-a',
          sessionId: 7,
          state: 'restore-pending',
          bytesDone: 100,
          size: 500,
        }),
      ],
      { 'host-a': [7] },
    )
    let resolveAdd: ((value: unknown) => void) | undefined
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'transfer_add') {
        return new Promise((resolve) => {
          resolveAdd = resolve
        })
      }
      if (command === 'transfer_list') return []
      return undefined
    })

    const view = render(
      <TransferOverview
        open
        onClose={vi.fn()}
        bookmarks={[bookmark('host-a', 'Web')]}
      />,
    )
    fireEvent.click(within(rowEl(-1)).getByRole('button', { name: '恢复' }))
    await waitFor(() => {
      expect(useTransferStore.getState().busyIds).toEqual([-1])
    })

    // 冲突尚未返回时关闭总览：内部对话框/冲突队列卸载。
    view.rerender(
      <TransferOverview
        open={false}
        onClose={vi.fn()}
        bookmarks={[bookmark('host-a', 'Web')]}
      />,
    )
    expect(screen.queryByTestId('transfer-overview')).toBeNull()

    act(() => {
      resolveAdd?.([{ conflict: true, rename_candidate: 'a (1).bin' }])
    })
    await waitFor(() => {
      expect(useTransferStore.getState().busyIds).toEqual([])
    })
    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: -1,
      state: 'restore-pending',
    })
  })

  it('逐项动作沿用门控；冲突经共享 ConflictDialog 处理', async () => {
    const restore = ORIGINAL_ACTIONS.restore
    seed(
      [
        viewItem({
          id: -1,
          hostId: 'host-a',
          sessionId: 7,
          state: 'restore-pending',
          bytesDone: 100,
          size: 500,
        }),
      ],
      { 'host-a': [7] },
    )
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'transfer_add') {
        return [{ conflict: true, rename_candidate: 'a (1).bin' }]
      }
      if (command === 'transfer_list') return []
      return undefined
    })

    render(
      <TransferOverview
        open
        onClose={vi.fn()}
        bookmarks={[bookmark('host-a', 'Web')]}
      />,
    )
    expect(restore).toBe(useTransferStore.getState().restore)

    const button = within(rowEl(-1)).getByRole('button', {
      name: '恢复',
    }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    fireEvent.click(button)

    const conflict = await screen.findByTestId('conflict-dialog')
    expect(within(conflict).getByTestId('conflict-target').textContent).toBe(
      '/home/user/a.bin',
    )
    // M4：冲突对话框只读主机标签（会话 → 活跃 host → bookmark 名称）。
    expect(within(conflict).getByTestId('conflict-host').textContent).toBe(
      'Web',
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByTestId('conflict-dialog')).toBeNull()
    })
    const error = await screen.findByTestId('transfer-queue-error')
    expect(error.textContent).toBe('已跳过恢复，该任务保持待恢复。')
    expect(useTransferStore.getState().items[0]).toMatchObject({
      id: -1,
      state: 'restore-pending',
    })
  })
})

describe('App 主窗总览入口', () => {
  function installAppBackend(): void {
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked' }
        case 'bookmarks_list':
          return [{ ...bookmark('host-a', 'Web'), credential_id: 'cred-1' }]
        case 'groups_list':
          return []
        case 'credentials_list':
          return [{ id: 'cred-1', name: '主机凭证', kind: 'password' }]
        case 'known_hosts_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        case 'transfer_list':
          return []
        default:
          return undefined
      }
    })
  }

  it('header 入口打开总览；关闭后页签/传输保持不变', async () => {
    const items = [
      viewItem({ id: 1, hostId: 'host-a', sessionId: 7, state: 'running' }),
    ]
    seed(items, { 'host-a': [7] })
    installAppBackend()

    render(<App />)

    const entry = await screen.findByRole('button', { name: '传输总览' })
    fireEvent.click(entry)

    const dialog = await screen.findByRole('dialog', { name: '传输总览' })
    expect(within(dialog).getByTestId('transfer-row-1')).toBeTruthy()
    expect(screen.getByTestId('transfer-host-1').textContent).toBe('Web')

    fireEvent.click(
      within(dialog).getByRole('button', { name: '关闭传输总览' }),
    )
    expect(screen.queryByTestId('transfer-overview')).toBeNull()
    expect(screen.getByRole('button', { name: '传输总览' })).toBeTruthy()
    expect(useWorkspace.getState().tabs).toEqual([])
    expect(useTransferStore.getState().items).toEqual(items)
  })

  it('总览打开时 Ctrl+N/T/W/\\、Enter 不穿透；关闭后 Enter 恢复', async () => {
    installAppBackend()
    render(<App />)

    const entry = await screen.findByRole('button', { name: '传输总览' })
    // 选中台账行，关闭总览后 Enter 应能接通选中主机。
    fireEvent.click(await screen.findByTestId('ledger-host-a'))
    fireEvent.click(entry)
    expect(overviewDialog()).toBeTruthy()

    const sessionOpenCalls = (): number =>
      invokeMock.mock.calls.filter(([command]) => command === 'session_open')
        .length
    expect(sessionOpenCalls()).toBe(0)

    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })
    expect(screen.queryByRole('form', { name: '新建主机' })).toBeNull()

    fireEvent.keyDown(window, { key: 't', ctrlKey: true })
    expect(useWorkspace.getState().tabs).toEqual([])

    fireEvent.keyDown(window, { key: 'w', ctrlKey: true })
    expect(useWorkspace.getState().tabs).toEqual([])

    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    expect(useWorkspace.getState().tabs).toEqual([])

    fireEvent.keyDown(window, { key: 'Enter' })
    expect(sessionOpenCalls()).toBe(0)

    fireEvent.click(
      within(overviewDialog()).getByRole('button', { name: '关闭传输总览' }),
    )
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.keyDown(window, { key: 'Enter' })
    await waitFor(() => expect(sessionOpenCalls()).toBe(1))
  })

  it('总览打开时 Ctrl+W/\\ 不改变页签；关闭后 Ctrl+W 恢复', async () => {
    installAppBackend()
    useWorkspace.setState({
      tabs: [
        {
          id: 'tab-1',
          panes: [
            {
              id: 'pane-1',
              sessionId: null,
              bookmarkId: null,
              kind: { Local: { shell: null } },
              title: '本机',
              hostPort: '—',
              authLabel: '—',
              status: 'negotiating',
              failure: null,
              startedAt: null,
              fingerprint: null,
              targetHost: null,
              targetPort: null,
              progress: [],
            },
          ],
          activePaneId: 'pane-1',
          splitDir: null,
          splitRatio: 0.5,
        },
      ],
      activeTabId: 'tab-1',
    })
    render(<App />)

    const entry = await screen.findByRole('button', { name: '传输总览' })
    fireEvent.click(entry)

    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    expect(useWorkspace.getState().tabs[0]?.panes).toHaveLength(1)
    fireEvent.keyDown(window, { key: 'w', ctrlKey: true })
    expect(useWorkspace.getState().tabs).toHaveLength(1)

    fireEvent.click(
      within(overviewDialog()).getByRole('button', { name: '关闭传输总览' }),
    )
    fireEvent.keyDown(window, { key: 'w', ctrlKey: true })
    expect(useWorkspace.getState().tabs).toEqual([])
  })

  it('异步指纹提示渲染在总览之上且焦点归指纹对话框', async () => {
    const hostkeyListeners = new Map<
      string,
      (event: { event: string; id: number; payload: unknown }) => void
    >()
    listenMock.mockImplementation((async (
      name: string,
      handler: (event: { event: string; id: number; payload: unknown }) => void,
    ) => {
      hostkeyListeners.set(name, handler)
      return () => {
        hostkeyListeners.delete(name)
      }
    }) as never)
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked' }
        case 'bookmarks_list':
          return [{ ...bookmark('host-a', 'Web'), credential_id: 'cred-1' }]
        case 'groups_list':
          return []
        case 'credentials_list':
          return [{ id: 'cred-1', name: '主机凭证', kind: 'password' }]
        case 'known_hosts_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        case 'transfer_list':
          return []
        case 'session_open':
          // 连接保持挂起，等待 hostkey 事件。
          return new Promise(() => {})
        default:
          return undefined
      }
    })

    render(<App />)
    const ledger = await screen.findByTestId('ledger-host-a')
    fireEvent.click(within(ledger).getByRole('button', { name: '连接' }))

    let hostkeyEvent: string | undefined
    await waitFor(() => {
      hostkeyEvent = [...hostkeyListeners.keys()].find((name) =>
        name.startsWith('session://hostkey/'),
      )
      expect(hostkeyEvent).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: '传输总览' }))
    expect(overviewDialog()).toBeTruthy()

    act(() => {
      hostkeyListeners.get(hostkeyEvent as string)?.({
        event: hostkeyEvent as string,
        id: 0,
        payload: {
          host: '10.0.0.8',
          port: 22,
          fingerprint: 'SHA256:test',
          needs_confirm: true,
          kind: 'first',
        },
      })
    })

    const hostkey = await screen.findByRole('alertdialog')
    const overview = screen.getByTestId('transfer-overview')
    // 指纹提示必须在总览之后（同 z-index 下后绘制者在上）。
    expect(
      overview.compareDocumentPosition(hostkey) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0)
    expect(hostkey.contains(document.activeElement)).toBe(true)
  })

  it('弹出窗口不显示总览入口', async () => {
    ;(window as Window & { __TK_SFTP_POPOUT__?: unknown }).__TK_SFTP_POPOUT__ = {
      sessionId: 42,
      hostId: 'host-a',
      label: 'web-01',
    }
    render(<App />)

    expect(await screen.findByTestId('sftp-popout')).toBeTruthy()
    expect(screen.queryByTestId('transfer-overview-open')).toBeNull()
    expect(
      screen.queryByRole('button', { name: '传输总览' }),
    ).toBeNull()
    expect(
      window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY),
    ).toBeNull()
  })
})

describe('CSS 规格（R3 运行性文字）', () => {
  it('传输 tab 计数与失败计数为 12px/16px（行高保持 16px）', () => {
    for (const selector of ['.transfer-tab-count', '.transfer-tab-danger']) {
      const rule = cssRule(selector)
      expect(rule, selector).toContain('font: 12px/16px var(--font-mono)')
      expect(rule, selector).not.toContain('font: 10px')
    }
  })
})
