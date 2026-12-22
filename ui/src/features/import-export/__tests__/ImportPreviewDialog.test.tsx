//! M2c B2-B2 Task 4: 前端导入导出预览对话框、备份定位与无障碍测试（IE-U1..IE-U11）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import SettingsDialog from '../../settings/SettingsDialog'
import { useWorkspace } from '../../../stores/workspace'
import ImportPreviewDialog from '../ImportPreviewDialog'
import type { ImportBookmarkPreviewItem, ImportCommitResult, ImportPreview } from '../api'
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

function makeBookmark(
  overrides: Partial<ImportBookmarkPreviewItem> & { importId: string; name: string },
): ImportBookmarkPreviewItem {
  return {
    host: '10.0.0.1',
    port: 22,
    username: 'ops',
    importGroupId: null,
    tunnelCount: 0,
    existingStatus: 'none',
    existingBookmarkId: null,
    existingBookmarkName: null,
    existingMatchCount: 0,
    existingCredentialStatus: 'none',
    credentialMatchStatus: 'none',
    credentialName: null,
    matchedCredentialId: null,
    credentialCandidates: [],
    allowedPolicies: ['skip', 'keep_both'],
    defaultPolicy: 'keep_both',
    defaultCredentialAction: 'keep_existing',
    ...overrides,
  }
}

function makePreview(overrides?: Partial<ImportPreview>): ImportPreview {
  const bookmarks = overrides?.bookmarks ?? [
    makeBookmark({
      importId: 'b-new',
      name: 'prod-web-01',
      host: '10.0.0.10',
      tunnelCount: 2,
      credentialMatchStatus: 'matched',
      credentialName: 'ops-shared',
      matchedCredentialId: 'cred-shared-1',
    }),
  ]
  return {
    schemaVersion: 1,
    exportedAt: '2026-12-21T15:30:00Z',
    previewToken: 'tok-abc-123',
    vaultState: 'unlocked',
    groups: [
      {
        importId: 'g-reuse',
        name: '生产',
        path: ['生产'],
        status: 'reuse',
        targetGroupId: 'existing-g-1',
        existingMatchCount: 1,
      },
      {
        importId: 'g-create',
        name: '测试',
        path: ['测试'],
        status: 'create',
        targetGroupId: null,
        existingMatchCount: 0,
      },
      {
        importId: 'g-ambig',
        name: '重名组',
        path: ['重名组'],
        status: 'ambiguous_existing_group',
        targetGroupId: null,
        existingMatchCount: 2,
      },
    ],
    bookmarks,
    summary: {
      groupsTotal: 3,
      groupsReused: 1,
      groupsCreated: 1,
      groupsAmbiguous: 1,
      existingInvalidGroups: 1,
      bookmarksTotal: bookmarks.length,
      bookmarksNew: bookmarks.filter((b) => b.existingStatus === 'none').length,
      bookmarksConflict: bookmarks.filter((b) => b.existingStatus === 'single').length,
      bookmarksAmbiguousExisting: bookmarks.filter(
        (b) => b.existingStatus === 'ambiguous_existing_host',
      ).length,
      bookmarksSec1Blocked: bookmarks.filter(
        (b) => b.existingCredentialStatus === 'host_owned_invalid',
      ).length,
      tunnelsTotal: bookmarks.reduce((sum, b) => sum + b.tunnelCount, 0),
      credentialsMatched: bookmarks.filter((b) => b.credentialMatchStatus === 'matched')
        .length,
      credentialsUnmatched: bookmarks.filter((b) => b.credentialMatchStatus === 'unmatched')
        .length,
      credentialsAmbiguous: bookmarks.filter((b) => b.credentialMatchStatus === 'ambiguous')
        .length,
      credentialsHostOwnedBlocked: bookmarks.filter(
        (b) => b.credentialMatchStatus === 'host_owned_blocked',
      ).length,
    },
    existingInvalidGroupIds: ['bad-group-1'],
    ...overrides,
  }
}

function makeCommitResult(overrides?: Partial<ImportCommitResult>): ImportCommitResult {
  return {
    backupFile: 'bookmarks.json.bak-import-1766320000000',
    groupsCreated: 1,
    groupsReused: 1,
    bookmarksCreated: 1,
    bookmarksOverwritten: 0,
    bookmarksStripped: 0,
    bookmarksSkipped: 0,
    tunnelsImported: 2,
    credentialsMatched: 1,
    credentialsUnmatched: 0,
    credentialsHostOwnedBlocked: 0,
    ...overrides,
  }
}

function installAppBackend(
  extra?: (command: string, args?: Record<string, unknown>) => unknown,
): void {
  invokeMock.mockImplementation(async (command: string, args?: unknown) => {
    const rec = args as Record<string, unknown> | undefined
    if (extra !== undefined) {
      const handled = extra(command, rec)
      if (handled !== undefined) return handled
    }
    switch (command) {
      case 'vault_status':
        return { status: 'unlocked', key_source: 'machine' }
      case 'bookmarks_list':
      case 'groups_list':
      case 'credentials_list':
      case 'known_hosts_list':
      case 'transfer_list':
      case 'vault_list_backups':
        return []
      case 'shell_probe':
        return 'pwsh'
      default:
        return undefined
    }
  })
  listenMock.mockResolvedValue(() => {})
  getVersionMock.mockResolvedValue('0.2.3')
  downloadDirMock.mockResolvedValue('/home/user/Downloads')
}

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
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {}
  }
})

beforeEach(() => {
  window.localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
  useWorkspace.setState(useWorkspace.getInitialState(), true)
  invokeMock.mockReset()
  listenMock.mockReset()
  getVersionMock.mockReset()
  downloadDirMock.mockReset()
  installAppBackend()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('M2c B2-B2 导入导出前端（IE-U1..IE-U11）', () => {
  it('IE-U1: 默认浏览态连接中心与设置页均可见「导出主机」「导入主机」「定位备份」按钮', async () => {
    render(<App />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '导出主机' })).toBeTruthy()
      expect(screen.getByRole('button', { name: '导入主机' })).toBeTruthy()
      expect(screen.getByRole('button', { name: '定位备份' })).toBeTruthy()
    })

    cleanup()

    render(
      <SettingsDialog
        open
        onClose={vi.fn()}
        onExportHosts={vi.fn()}
        onImportHosts={vi.fn()}
        onRevealBackup={vi.fn()}
      />,
    )
    const dataSection = screen.getByTestId('settings-section-data')
    expect(within(dataSection).getByRole('button', { name: '导出主机' })).toBeTruthy()
    expect(within(dataSection).getByRole('button', { name: '导入主机' })).toBeTruthy()
    expect(within(dataSection).getByRole('button', { name: '定位备份' })).toBeTruthy()
  })

  it('IE-U2: 导出传 overwrite: true；取消静默；成功示计数；未解锁附注；失败示重试', async () => {
    // 1. Cancel is silent
    installAppBackend((cmd) => {
      if (cmd === 'pick_export_file') return null
      return undefined
    })
    render(<App />)
    const exportBtn = await screen.findByRole('button', { name: '导出主机' })
    fireEvent.click(exportBtn)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('pick_export_file', expect.any(Object))
    })
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === 'export_bookmarks_to_path'),
    ).toBe(false)
    expect(screen.queryByTestId('import-export-notice')).toBeNull()

    // 2. Success with omitted credential names (locked vault export note)
    cleanup()
    invokeMock.mockReset()
    installAppBackend((cmd) => {
      if (cmd === 'pick_export_file') return 'D:\\exports\\hosts.json'
      if (cmd === 'export_bookmarks_to_path') {
        return {
          exportedAt: '2026-12-21T15:30:00Z',
          groupCount: 2,
          bookmarkCount: 5,
          tunnelCount: 3,
          omittedCredentialNames: true,
        }
      }
      return undefined
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '导出主机' }))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('export_bookmarks_to_path', {
        path: 'D:\\exports\\hosts.json',
        overwrite: true,
      })
    })
    const notice = await screen.findByTestId('import-export-notice')
    expect(notice.textContent).toContain('2')
    expect(notice.textContent).toContain('5')
    expect(notice.textContent).toContain('3')
    expect(notice.textContent).toContain('未解锁')

    // 3. Failure on unsafe_path re-opens picker on retry (Minor #8)
    cleanup()
    invokeMock.mockReset()
    let failUnsafeOnce = true
    installAppBackend((cmd) => {
      if (cmd === 'pick_export_file') return 'D:\\exports\\hosts.json'
      if (cmd === 'export_bookmarks_to_path') {
        if (failUnsafeOnce) {
          failUnsafeOnce = false
          throw { code: 'unsafe_path' }
        }
        return {
          exportedAt: '2026-12-21T15:30:00Z',
          groupCount: 1,
          bookmarkCount: 1,
          tunnelCount: 0,
          omittedCredentialNames: false,
        }
      }
      return undefined
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '导出主机' }))
    const errNotice = await screen.findByTestId('import-export-notice')
    expect(errNotice.textContent).toContain('路径')
    fireEvent.click(within(errNotice).getByRole('button', { name: '重试' }))
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.filter(([cmd]) => cmd === 'pick_export_file').length,
      ).toBe(2)
      expect(
        invokeMock.mock.calls.filter(([cmd]) => cmd === 'export_bookmarks_to_path').length,
      ).toBe(2)
    })

    // 4. Transient IO error retries the same path directly without re-opening picker
    cleanup()
    invokeMock.mockReset()
    let failIoOnce = true
    installAppBackend((cmd) => {
      if (cmd === 'pick_export_file') return 'D:\\exports\\retry-same.json'
      if (cmd === 'export_bookmarks_to_path') {
        if (failIoOnce) {
          failIoOnce = false
          throw { code: 'io' }
        }
        return {
          exportedAt: '2026-12-21T15:30:00Z',
          groupCount: 1,
          bookmarkCount: 1,
          tunnelCount: 0,
          omittedCredentialNames: false,
        }
      }
      return undefined
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '导出主机' }))
    const ioErr = await screen.findByTestId('import-export-notice')
    expect(ioErr.textContent).toContain('读写失败')
    fireEvent.click(within(ioErr).getByRole('button', { name: '重试' }))
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.filter(([cmd]) => cmd === 'pick_export_file').length,
      ).toBe(1)
      expect(
        invokeMock.mock.calls.filter(([cmd]) => cmd === 'export_bookmarks_to_path').length,
      ).toBe(2)
    })
  })

  it('IE-U3: 导入预览汇总版本、分组（新增/复用/歧义/异常）、主机、隧道与凭证匹配统计', () => {
    const preview = makePreview({
      bookmarks: [
        makeBookmark({
          importId: 'b1',
          name: 'h1',
          tunnelCount: 3,
          credentialMatchStatus: 'matched',
          credentialName: 'c1',
          matchedCredentialId: 'cid1',
        }),
        makeBookmark({
          importId: 'b2',
          name: 'h2',
          host: '10.0.0.2',
          tunnelCount: 1,
          credentialMatchStatus: 'unmatched',
          credentialName: 'missing-c',
        }),
        makeBookmark({
          importId: 'b3',
          name: 'h3',
          host: '10.0.0.3',
          credentialMatchStatus: 'host_owned_blocked',
          credentialName: 'owned-c',
        }),
      ],
    })
    render(
      <ImportPreviewDialog
        open
        filePath={'D:\\in.json'}
        preview={preview}
        onClose={vi.fn()}
        onPreviewUpdated={vi.fn()}
        onImported={vi.fn()}
      />,
    )
    const summary = screen.getByTestId('import-preview-summary')
    expect(summary.textContent).toContain('v1')
    expect(summary.textContent).toContain('分组')
    expect(summary.textContent).toContain('新增 1')
    expect(summary.textContent).toContain('复用 1')
    expect(summary.textContent).toContain('歧义 1')
    expect(summary.textContent).toContain('异常 1')
    expect(summary.textContent).toContain('主机 3')
    expect(summary.textContent).toContain('隧道 4')
    expect(summary.textContent).toContain('匹配 1')
    expect(summary.textContent).toContain('未匹配 1')
    expect(summary.textContent).toContain('随主机阻断 1')
  })

  it('IE-U4: 全局与单条冲突策略切换；ambiguous_existing_host 禁用覆盖仅允 skip/keep_both', async () => {
    const preview = makePreview({
      bookmarks: [
        makeBookmark({
          importId: 'b-single',
          name: 'single-host',
          host: '10.0.0.10',
          existingStatus: 'single',
          existingBookmarkId: 'ex-1',
          existingBookmarkName: 'single-host-old',
          existingMatchCount: 1,
          existingCredentialStatus: 'none',
          allowedPolicies: ['skip', 'overwrite', 'keep_both'],
          defaultPolicy: 'skip',
        }),
        makeBookmark({
          importId: 'b-ambig',
          name: 'ambig-host',
          host: '10.0.0.20',
          existingStatus: 'ambiguous_existing_host',
          existingMatchCount: 2,
          allowedPolicies: ['skip', 'keep_both'],
          defaultPolicy: 'skip',
        }),
      ],
    })
    invokeMock.mockResolvedValue(makeCommitResult())
    render(
      <ImportPreviewDialog
        open
        filePath={'D:\\in.json'}
        preview={preview}
        onClose={vi.fn()}
        onPreviewUpdated={vi.fn()}
        onImported={vi.fn()}
      />,
    )

    const ambigRow = screen.getByTestId('import-row-b-ambig')
    const ambigSelect = within(ambigRow).getByLabelText(
      /冲突策略/,
    ) as HTMLSelectElement
    const ambigOverwrite = within(ambigSelect).queryByRole('option', {
      name: /覆盖/,
    }) as HTMLOptionElement | null
    expect(ambigOverwrite === null || ambigOverwrite.disabled).toBe(true)

    // Global policy switch to overwrite only updates allowed rows
    const globalSelect = screen.getByTestId('import-global-policy') as HTMLSelectElement
    fireEvent.change(globalSelect, { target: { value: 'overwrite' } })

    const singleSelect = within(screen.getByTestId('import-row-b-single')).getByLabelText(
      /冲突策略/,
    ) as HTMLSelectElement
    expect(singleSelect.value).toBe('overwrite')
    expect(ambigSelect.value).toBe('skip')

    // Per-row change on ambiguous to keep_both
    fireEvent.change(ambigSelect, { target: { value: 'keep_both' } })
    expect(ambigSelect.value).toBe('keep_both')

    fireEvent.click(screen.getByTestId('import-confirm-btn'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('import_bookmarks_commit', {
        request: {
          path: 'D:\\in.json',
          previewToken: 'tok-abc-123',
          decisions: [
            {
              importId: 'b-single',
              policy: 'overwrite',
              credentialAction: 'keep_existing',
            },
            {
              importId: 'b-ambig',
              policy: 'keep_both',
            },
          ],
        },
      })
    })
  })

  it('IE-U5: SEC-1 标注 host_owned_blocked 与异常 host-owned 默认 skip，仅允 skip/keep_both/overwrite_strip_credential', async () => {
    const preview = makePreview({
      bookmarks: [
        makeBookmark({
          importId: 'b-sec1',
          name: 'sec1-host',
          host: '10.0.0.30',
          existingStatus: 'single',
          existingBookmarkId: 'ex-sec1',
          existingMatchCount: 1,
          existingCredentialStatus: 'host_owned_invalid',
          existingCredentialReason: 'owner_mismatch',
          credentialMatchStatus: 'host_owned_blocked',
          credentialName: 'my-owned-key',
          allowedPolicies: ['skip', 'keep_both', 'overwrite_strip_credential'],
          defaultPolicy: 'skip',
        }),
      ],
    })
    invokeMock.mockResolvedValue(makeCommitResult({ bookmarksStripped: 1 }))
    render(
      <ImportPreviewDialog
        open
        filePath={'D:\\in.json'}
        preview={preview}
        onClose={vi.fn()}
        onPreviewUpdated={vi.fn()}
        onImported={vi.fn()}
      />,
    )

    const row = screen.getByTestId('import-row-b-sec1')
    expect(row.textContent).toContain('不会匹配同名随主机凭证')
    expect(row.textContent).toContain('归属不匹配')
    const select = within(row).getByLabelText(/冲突策略/) as HTMLSelectElement
    expect(select.value).toBe('skip')
    const regularOverwrite = within(select).queryByRole('option', {
      name: /^覆盖$/,
    }) as HTMLOptionElement | null
    expect(regularOverwrite === null || regularOverwrite.disabled).toBe(true)

    fireEvent.change(select, { target: { value: 'overwrite_strip_credential' } })
    fireEvent.click(screen.getByTestId('import-confirm-btn'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('import_bookmarks_commit', {
        request: {
          path: 'D:\\in.json',
          previewToken: 'tok-abc-123',
          decisions: [
            {
              importId: 'b-sec1',
              policy: 'overwrite_strip_credential',
            },
          ],
        },
      })
    })
  })

  it('IE-U6: overwrite 命中共享凭证且导入未命中时默认「保留原共享凭证」，可切「解除为未配置」', async () => {
    const preview = makePreview({
      bookmarks: [
        makeBookmark({
          importId: 'b-shared',
          name: 'shared-host',
          host: '10.0.0.40',
          existingStatus: 'single',
          existingBookmarkId: 'ex-shared',
          existingMatchCount: 1,
          existingCredentialStatus: 'shared',
          credentialMatchStatus: 'unmatched',
          credentialName: 'missing-shared',
          allowedPolicies: ['skip', 'overwrite', 'keep_both'],
          defaultPolicy: 'overwrite',
          defaultCredentialAction: 'keep_existing',
        }),
      ],
    })
    invokeMock.mockResolvedValue(makeCommitResult({ bookmarksOverwritten: 1 }))
    render(
      <ImportPreviewDialog
        open
        filePath={'D:\\in.json'}
        preview={preview}
        onClose={vi.fn()}
        onPreviewUpdated={vi.fn()}
        onImported={vi.fn()}
      />,
    )

    const row = screen.getByTestId('import-row-b-shared')
    const credActionSelect = within(row).getByLabelText(
      /原凭证处理/,
    ) as HTMLSelectElement
    expect(credActionSelect.value).toBe('keep_existing')
    expect(
      within(credActionSelect).getByRole('option', { name: /保留原共享凭证/ }),
    ).toBeTruthy()
    expect(
      within(credActionSelect).getByRole('option', { name: /解除为未配置/ }),
    ).toBeTruthy()

    fireEvent.change(credActionSelect, { target: { value: 'strip' } })
    fireEvent.click(screen.getByTestId('import-confirm-btn'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('import_bookmarks_commit', {
        request: {
          path: 'D:\\in.json',
          previewToken: 'tok-abc-123',
          decisions: [
            {
              importId: 'b-shared',
              policy: 'overwrite',
              credentialAction: 'strip',
            },
          ],
        },
      })
    })
  })

  it('IE-U7: 未解锁时冲突项禁用所有 overwrite；共享凭证歧义下拉默认「留空」', async () => {
    const lockedBookmarks = [
      makeBookmark({
        importId: 'b-locked',
        name: 'locked-conflict',
        host: '10.0.0.50',
        existingStatus: 'single',
        existingBookmarkId: 'ex-locked',
        existingMatchCount: 1,
        existingCredentialStatus: 'vault_locked',
        credentialMatchStatus: 'vault_locked',
        allowedPolicies: ['skip', 'keep_both'],
        defaultPolicy: 'skip',
      }),
    ]
    const lockedBase = makePreview({
      vaultState: 'locked',
      bookmarks: lockedBookmarks,
    })
    const lockedPreview = makePreview({
      vaultState: 'locked',
      bookmarks: lockedBookmarks,
      // 模拟后端将 vault_locked 与 host_owned_invalid 一并计入 bookmarksSec1Blocked
      summary: {
        ...lockedBase.summary,
        bookmarksSec1Blocked: 1,
      },
    })
    render(
      <ImportPreviewDialog
        open
        filePath={'D:\\in.json'}
        preview={lockedPreview}
        onClose={vi.fn()}
        onPreviewUpdated={vi.fn()}
        onImported={vi.fn()}
      />,
    )
    const lockedSummary = screen.getByTestId('import-preview-summary')
    expect(lockedSummary.textContent).toContain('未解锁禁覆盖 1')
    expect(lockedSummary.textContent).toContain('SEC-1 拦截 0')

    const lockedRow = screen.getByTestId('import-row-b-locked')
    expect(lockedRow.textContent).toContain('未解锁禁覆盖')
    expect(lockedRow.textContent).not.toContain('SEC-1 拦截')
    const lockedSelect = within(lockedRow).getByLabelText(
      /冲突策略/,
    ) as HTMLSelectElement
    const owOpts = within(lockedSelect)
      .queryAllByRole('option')
      .filter((o) => o.getAttribute('value')?.startsWith('overwrite'))
    for (const opt of owOpts) {
      expect((opt as HTMLOptionElement).disabled).toBe(true)
    }

    // 切到 sec1 筛选不应包含 vault_locked 行（仅匹配 host_owned_invalid）
    const statusFilter = screen.getByTestId('import-status-filter') as HTMLSelectElement
    fireEvent.change(statusFilter, { target: { value: 'sec1' } })
    expect(screen.queryByTestId('import-row-b-locked')).toBeNull()
    fireEvent.change(statusFilter, { target: { value: 'locked_blocked' } })
    expect(screen.getByTestId('import-row-b-locked')).toBeTruthy()

    cleanup()

    const ambigCredPreview = makePreview({
      bookmarks: [
        makeBookmark({
          importId: 'b-ambig-cred',
          name: 'ambig-cred-host',
          host: '10.0.0.60',
          existingStatus: 'none',
          credentialMatchStatus: 'ambiguous',
          credentialName: 'dup-shared',
          credentialCandidates: [
            { id: 'c1', name: 'dup-shared' },
            { id: 'c2', name: 'dup-shared' },
          ],
        }),
      ],
    })
    render(
      <ImportPreviewDialog
        open
        filePath={'D:\\in.json'}
        preview={ambigCredPreview}
        onClose={vi.fn()}
        onPreviewUpdated={vi.fn()}
        onImported={vi.fn()}
      />,
    )
    const candSelect = within(
      screen.getByTestId('import-row-b-ambig-cred'),
    ).getByLabelText(/选择共享凭证/) as HTMLSelectElement
    expect(candSelect.value).toBe('')
    expect(within(candSelect).getByRole('option', { name: '留空' })).toBeTruthy()

    // Overwrite + use_import + ambiguous with empty candidate blocks submit with count;
    // keep_existing / strip omit selectedCredentialId in IPC request payload.
    cleanup()
    invokeMock.mockReset()
    invokeMock.mockResolvedValue(makeCommitResult())
    const owAmbigPreview = makePreview({
      bookmarks: [
        makeBookmark({
          importId: 'b-ow-ambig',
          name: 'ow-ambig',
          host: '10.0.0.61',
          existingStatus: 'single',
          existingBookmarkId: 'ex-61',
          existingMatchCount: 1,
          existingCredentialStatus: 'shared',
          credentialMatchStatus: 'ambiguous',
          credentialName: 'dup-shared',
          credentialCandidates: [
            { id: 'c1', name: 'dup-shared' },
            { id: 'c2', name: 'dup-shared' },
          ],
          allowedPolicies: ['skip', 'overwrite', 'keep_both'],
          defaultPolicy: 'overwrite',
          defaultCredentialAction: 'keep_existing',
        }),
      ],
    })
    render(
      <ImportPreviewDialog
        open
        filePath={'D:\\in.json'}
        preview={owAmbigPreview}
        onClose={vi.fn()}
        onPreviewUpdated={vi.fn()}
        onImported={vi.fn()}
      />,
    )
    const owRow = screen.getByTestId('import-row-b-ow-ambig')
    const actionSel = within(owRow).getByLabelText(/原凭证处理/) as HTMLSelectElement
    fireEvent.change(actionSel, { target: { value: 'use_import' } })
    fireEvent.click(screen.getByTestId('import-confirm-btn'))
    const errAlert = await screen.findByTestId('import-preview-error')
    expect(errAlert.textContent).toContain('1 项')
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === 'import_bookmarks_commit'),
    ).toBe(false)

    // Switch back to keep_existing and verify selectedCredentialId is omitted
    fireEvent.change(actionSel, { target: { value: 'keep_existing' } })
    fireEvent.click(screen.getByTestId('import-confirm-btn'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('import_bookmarks_commit', {
        request: {
          path: 'D:\\in.json',
          previewToken: 'tok-abc-123',
          decisions: [
            {
              importId: 'b-ow-ambig',
              policy: 'overwrite',
              credentialAction: 'keep_existing',
            },
          ],
        },
      })
    })
    const lastReq = invokeMock.mock.calls[0][1] as {
      request: { decisions: Record<string, unknown>[] }
    }
    expect('selectedCredentialId' in lastReq.request.decisions[0]).toBe(false)
  })

  it('IE-U8: 提交防重入、提交中 Esc 不关；非提交态 Esc/取消零调用；焦点陷阱与关闭焦点归还触发按钮', async () => {
    let resolveCommit!: (value: ImportCommitResult) => void
    const commitPromise = new Promise<ImportCommitResult>((resolve) => {
      resolveCommit = resolve
    })
    invokeMock.mockImplementation(() => commitPromise)

    function Harness() {
      const [open, setOpen] = useState(false)
      const triggerRef = useRef<HTMLButtonElement>(null)
      return (
        <div>
          <button
            ref={triggerRef}
            type="button"
            data-testid="open-import-trigger"
            onClick={() => setOpen(true)}
          >
            打开导入
          </button>
          <ImportPreviewDialog
            open={open}
            filePath={'D:\\in.json'}
            preview={makePreview()}
            onClose={() => setOpen(false)}
            onPreviewUpdated={vi.fn()}
            onImported={vi.fn()}
          />
        </div>
      )
    }

    render(<Harness />)
    const trigger = screen.getByTestId('open-import-trigger')
    trigger.focus()
    fireEvent.click(trigger)
    expect(screen.getByRole('dialog')).toBeTruthy()

    // Non-submitting Esc closes with zero commit calls and restores focus to trigger
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(invokeMock).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger)

    // Escape yields when alertdialog or UpdateDialog is present
    fireEvent.click(trigger)
    const alertProbe = document.createElement('div')
    alertProbe.setAttribute('role', 'alertdialog')
    document.body.appendChild(alertProbe)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    alertProbe.remove()

    const updateProbe = document.createElement('div')
    updateProbe.className = 'update-dialog'
    document.body.appendChild(updateProbe)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    updateProbe.remove()
    const dialog = screen.getByRole('dialog')
    const closeBtn = screen.getByTestId('import-close-btn')
    const confirmBtn = screen.getByTestId('import-confirm-btn')
    confirmBtn.focus()
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(dialog.contains(document.activeElement)).toBe(true)
    closeBtn.focus()
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(dialog.contains(document.activeElement)).toBe(true)

    // Double click submit only invokes once, and Esc does NOT close while submitting
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)
    expect(
      invokeMock.mock.calls.filter(([cmd]) => cmd === 'import_bookmarks_commit').length,
    ).toBe(1)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()

    resolveCommit(makeCommitResult())
    await waitFor(() => {
      expect(screen.getByTestId('import-commit-result')).toBeTruthy()
    })
    const resultDialog = screen.getByRole('dialog')
    const resultTitleId = resultDialog.getAttribute('aria-labelledby')
    expect(resultTitleId).toBeTruthy()
    expect(document.getElementById(resultTitleId!)?.textContent).toBe('导入结果')
  })

  it('IE-U9: aria-modal/aria-labelledby/aria-live 断言与 2000 条预览滚动主体、固定底栏、过滤搜索', () => {
    const manyBookmarks: ImportBookmarkPreviewItem[] = Array.from(
      { length: 2000 },
      (_, idx) =>
        makeBookmark({
          importId: `b-${idx}`,
          name: idx === 1777 ? 'needle-special-host' : `host-${idx}`,
          host: `10.1.${Math.floor(idx / 250)}.${(idx % 250) + 1}`,
        }),
    )
    const preview = makePreview({ bookmarks: manyBookmarks })
    render(
      <ImportPreviewDialog
        open
        filePath={'D:\\big.json'}
        preview={preview}
        onClose={vi.fn()}
        onPreviewUpdated={vi.fn()}
        onImported={vi.fn()}
      />,
    )

    const dialog = screen.getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    const labelledBy = dialog.getAttribute('aria-labelledby')
    expect(labelledBy).toBeTruthy()
    expect(document.getElementById(labelledBy!)?.textContent).toBeTruthy()
    expect(dialog.querySelector('[aria-live]')).toBeTruthy()

    expect(screen.getByTestId('import-preview-body')).toBeTruthy()
    expect(screen.getByTestId('import-preview-footer')).toBeTruthy()
    expect(screen.getByTestId('import-preview-summary').textContent).toContain('2000')

    const search = screen.getByTestId('import-search-input')
    fireEvent.change(search, { target: { value: 'needle-special-host' } })
    expect(screen.getByTestId('import-row-b-1777')).toBeTruthy()
    expect(screen.getByTestId('import-filter-count').textContent).toContain('1')
  })

  it('IE-U10: preview_stale 引导「重新预览」；错误码映射含 PAYLOAD_PARSE_FAILED；结果摘要含可点击「定位备份」（未解锁可用）', async () => {
    const freshPreview = makePreview({ previewToken: 'tok-fresh' })
    const onPreviewUpdated = vi.fn()
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'import_bookmarks_commit') {
        throw { code: 'preview_stale' }
      }
      if (cmd === 'import_bookmarks_preview') {
        return freshPreview
      }
      return undefined
    })

    const { rerender } = render(
      <ImportPreviewDialog
        open
        filePath={'D:\\in.json'}
        preview={makePreview()}
        onClose={vi.fn()}
        onPreviewUpdated={onPreviewUpdated}
        onImported={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('import-confirm-btn'))
    const errBox = await screen.findByTestId('import-preview-error')
    expect(errBox.textContent).toContain('已变化')
    fireEvent.click(screen.getByTestId('import-repreview-btn'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('import_bookmarks_preview', {
        path: 'D:\\in.json',
      })
      expect(onPreviewUpdated).toHaveBeenCalledWith(freshPreview)
    })

    // PAYLOAD_PARSE_FAILED fixed phrase
    invokeMock.mockImplementationOnce(async () => {
      throw { code: 'invalid_json', detail: 'import payload parse failed' }
    })
    fireEvent.click(screen.getByTestId('import-confirm-btn'))
    const parseErr = await screen.findByTestId('import-preview-error')
    expect(parseErr.textContent).toContain('PAYLOAD_PARSE_FAILED')

    // Successful commit while locked shows clickable 定位备份
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'import_bookmarks_commit') {
        return makeCommitResult({
          backupFile: 'bookmarks.json.bak-import-999',
        })
      }
      if (cmd === 'vault_list_backups') {
        return [
          {
            name: 'bookmarks.json.bak-import-999',
            path: 'C:\\data\\bookmarks.json.bak-import-999',
            kind: 'bookmarks',
            modified_at_ms: 999,
          },
        ]
      }
      if (cmd === 'local_reveal_path') return undefined
      return undefined
    })
    rerender(
      <ImportPreviewDialog
        open
        filePath={'D:\\in.json'}
        preview={makePreview({ vaultState: 'locked', bookmarks: [makeBookmark({ importId: 'b1', name: 'h1' })] })}
        onClose={vi.fn()}
        onPreviewUpdated={onPreviewUpdated}
        onImported={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('import-confirm-btn'))
    const resultBox = await screen.findByTestId('import-commit-result')
    expect(resultBox.textContent).toContain('bookmarks.json.bak-import-999')
    fireEvent.click(within(resultBox).getByRole('button', { name: '定位备份' }))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('vault_list_backups')
      expect(invokeMock).toHaveBeenCalledWith('local_reveal_path', {
        path: 'C:\\data\\bookmarks.json.bak-import-999',
      })
    })
  })

  it('IE-U11: 无 window.alert/confirm/prompt，且 zh-CN 面向用户文案不含「书签」', () => {
    const zhRaw = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'i18n', 'zh-CN.json'),
      'utf-8',
    )
    expect(zhRaw).not.toContain('书签')

    const files = [
      join(import.meta.dirname, '..', 'api.ts'),
      join(import.meta.dirname, '..', 'ImportPreviewDialog.tsx'),
    ]
    for (const file of files) {
      const src = readFileSync(file, 'utf-8')
      expect(src).not.toMatch(/window\.(alert|confirm|prompt)\s*\(/)
    }
  })

  it('锁定态 App 入口：VaultOverlay 可导出/导入/定位备份，且导入预览层位于 VaultOverlay(50) 之上(52)', async () => {
    const lockedPreview = makePreview({
      vaultState: 'locked',
      bookmarks: [
        makeBookmark({
          importId: 'b-l1',
          name: 'locked-host',
          existingStatus: 'single',
          existingCredentialStatus: 'vault_locked',
          credentialMatchStatus: 'vault_locked',
          allowedPolicies: ['skip', 'keep_both'],
          defaultPolicy: 'skip',
        }),
      ],
    })
    installAppBackend((cmd) => {
      if (cmd === 'vault_status') {
        return { status: 'locked', key_source: 'passphrase' }
      }
      if (cmd === 'vault_list_backups') {
        return [
          {
            name: 'bookmarks.json.bak-import-1234',
            path: 'D:\\data\\bookmarks.json.bak-import-1234',
            kind: 'bookmarks',
            modified_at_ms: 1234,
          },
        ]
      }
      if (cmd === 'pick_import_file') return 'D:\\in.json'
      if (cmd === 'import_bookmarks_preview') return lockedPreview
      return undefined
    })

    render(<App />)
    const revealBtn = await screen.findByTestId('vault-reveal-backup-btn')
    expect(screen.getByTestId('vault-export-hosts-btn')).toBeTruthy()
    const importBtn = screen.getByTestId('vault-import-hosts-btn')

    // 定位备份在锁定态可用并展示反馈条
    fireEvent.click(revealBtn)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('vault_list_backups')
      expect(invokeMock).toHaveBeenCalledWith('local_reveal_path', {
        path: 'D:\\data\\bookmarks.json.bak-import-1234',
      })
    })
    expect((await screen.findByTestId('import-export-notice')).textContent).toContain(
      'bookmarks.json.bak-import-1234',
    )

    // 导入预览在锁定态以 zIndex=52 渲染于 VaultOverlay(50) 之上
    fireEvent.click(importBtn)
    const dialog = await screen.findByRole('dialog')
    const backdrop = dialog.parentElement as HTMLElement
    expect(Number(backdrop.style.zIndex)).toBe(52)
  })

  it('重新预览：收到新 previewToken 后重置用户已修改的行策略', async () => {
    const initial = makePreview({
      previewToken: 'tok-old',
      bookmarks: [
        makeBookmark({
          importId: 'b-reset',
          name: 'reset-host',
          allowedPolicies: ['skip', 'keep_both'],
          defaultPolicy: 'keep_both',
        }),
      ],
    })
    const fresh = makePreview({
      previewToken: 'tok-new',
      bookmarks: [
        makeBookmark({
          importId: 'b-reset',
          name: 'reset-host',
          allowedPolicies: ['skip', 'keep_both'],
          defaultPolicy: 'keep_both',
        }),
      ],
    })
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'import_bookmarks_commit') throw { code: 'preview_stale' }
      if (cmd === 'import_bookmarks_preview') return fresh
      return undefined
    })

    function RePreviewHarness() {
      const [preview, setPreview] = useState(initial)
      return (
        <ImportPreviewDialog
          open
          filePath={'D:\\in.json'}
          preview={preview}
          onClose={vi.fn()}
          onPreviewUpdated={setPreview}
          onImported={vi.fn()}
        />
      )
    }

    render(<RePreviewHarness />)
    const row = screen.getByTestId('import-row-b-reset')
    expect(within(row).queryByLabelText(/冲突策略/)).toBeNull()
    const sel = within(row).getByLabelText(/导入方式/) as HTMLSelectElement
    expect(sel.value).toBe('keep_both')

    fireEvent.change(sel, { target: { value: 'skip' } })
    expect(sel.value).toBe('skip')

    fireEvent.click(screen.getByTestId('import-confirm-btn'))
    const reBtn = await screen.findByTestId('import-repreview-btn')
    fireEvent.click(reBtn)

    await waitFor(() => {
      expect(sel.value).toBe('keep_both')
    })
  })
})
