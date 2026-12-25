//! CommandHistorySection 单测：默认关闭、诚实敏感规则声明、损坏态 ConfirmDialog 备份重置、清空历史「不可撤销」ConfirmDialog。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import CommandHistorySection from '../CommandHistorySection'
import { useDataConsolidationStore } from '../../dataConsolidation/settingsStore'
import { useAppLockStore } from '../../appLock/appLockStore'
import { createUnlockedFallbackStatus } from '../../appLock/api'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

beforeEach(() => {
  ;(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
  useAppLockStore.getState().resetForTest()
  useAppLockStore.getState().applyStatus(createUnlockedFallbackStatus())
  useDataConsolidationStore.getState().resetForTest()
  invokeMock.mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('CommandHistorySection', () => {
  it('默认关闭采集与同步，并展示敏感规则诚实声明', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'command_history_get_config') {
        return {
          state: 'missing',
          config: { enabled: false, syncEnabled: false, retentionDays: 30, maxEntries: 500 },
          clearedAtUnixMs: null,
          entryCount: 0,
          unsupportedVersion: null,
        }
      }
      if (cmd === 'command_history_list') {
        return { state: 'missing', entries: [], totalCount: 0, clearedAtUnixMs: null, unsupportedVersion: null }
      }
      return undefined
    })

    render(<CommandHistorySection />)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('command_history_get_config')
    })

    const enabledToggle = screen.getByTestId('command-history-enabled-toggle') as HTMLInputElement
    const syncToggle = screen.getByTestId('command-history-sync-toggle') as HTMLInputElement
    expect(enabledToggle.classList.contains('settings-switch-input')).toBe(true)
    expect(syncToggle.classList.contains('settings-switch-input')).toBe(true)
    expect(enabledToggle.checked).toBe(false)
    expect(syncToggle.checked).toBe(false)
    expect(screen.getByTestId('command-history-honest-notice').textContent).toContain(
      '不能保证 100% 检出秘密',
    )
    expect(screen.getByTestId('command-history-empty')).toBeTruthy()
  })

  it('损坏态 fail-closed 禁用开关，并经 ConfirmDialog 备份并重置', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'command_history_get_config') {
        return {
          state: 'corrupt',
          config: { enabled: false, syncEnabled: false, retentionDays: 30, maxEntries: 500 },
          clearedAtUnixMs: null,
          entryCount: 0,
          unsupportedVersion: null,
        }
      }
      if (cmd === 'command_history_list') {
        return { state: 'corrupt', entries: [], totalCount: 0, clearedAtUnixMs: null, unsupportedVersion: null }
      }
      if (cmd === 'command_history_reset_corrupt') {
        return {
          backupFile: 'command_history.json.bak-corrupt-123',
          config: {
            state: 'ok',
            config: { enabled: false, syncEnabled: false, retentionDays: 30, maxEntries: 500 },
            clearedAtUnixMs: null,
            entryCount: 0,
            unsupportedVersion: null,
          },
        }
      }
      return undefined
    })

    render(<CommandHistorySection />)
    await screen.findByTestId('command-history-banner-corrupt')
    expect(
      (screen.getByTestId('command-history-enabled-toggle') as HTMLInputElement).disabled,
    ).toBe(true)

    fireEvent.click(screen.getByTestId('command-history-reset-corrupt-btn'))
    const dialog = await screen.findByRole('alertdialog')
    const confirmButtons = screen.getAllByRole('button', { name: '备份并重置' })
    const inDialog = confirmButtons.find((btn) => dialog.contains(btn))!
    fireEvent.click(inDialog)

    await screen.findByTestId('command-history-backup-created')
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(invokeMock).toHaveBeenCalledWith('command_history_reset_corrupt')
  })

  it('清空全部历史弹出「不可撤销」ConfirmDialog', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'command_history_get_config') {
        return {
          state: 'ok',
          config: { enabled: true, syncEnabled: false, retentionDays: 30, maxEntries: 500 },
          clearedAtUnixMs: null,
          entryCount: 1,
          unsupportedVersion: null,
        }
      }
      if (cmd === 'command_history_list') {
        return {
          state: 'ok',
          entries: [
            {
              id: 'cmd-1',
              bookmarkId: null,
              command: 'ls -la',
              createdAtUnixMs: 1_700_000_000_000,
              sourceKind: 'ssh',
            },
          ],
          totalCount: 1,
          clearedAtUnixMs: null,
          unsupportedVersion: null,
        }
      }
      if (cmd === 'command_history_clear') {
        return {
          state: 'ok',
          config: { enabled: true, syncEnabled: false, retentionDays: 30, maxEntries: 500 },
          clearedAtUnixMs: 1_700_000_001_000,
          entryCount: 0,
          unsupportedVersion: null,
        }
      }
      return undefined
    })

    render(<CommandHistorySection />)
    await screen.findByTestId('command-history-row-cmd-1')

    fireEvent.click(screen.getByTestId('command-history-clear-all'))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('不可撤销')

    const confirmBtn = screen
      .getAllByRole('button', { name: '清空全部历史' })
      .find((btn) => dialog.contains(btn))!
    fireEvent.click(confirmBtn)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('command_history_clear', { bookmarkId: null })
    })
  })

  it('F4：阻塞态跳过 command_history_list 且非 UUID 主机筛选不发送 IPC、不误报 io', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'command_history_get_config') {
        return {
          state: 'corrupt',
          config: { enabled: false, syncEnabled: false, retentionDays: 30, maxEntries: 500 },
          clearedAtUnixMs: null,
          entryCount: 0,
          unsupportedVersion: null,
        }
      }
      return undefined
    })

    render(<CommandHistorySection />)
    await screen.findByTestId('command-history-banner-corrupt')
    expect(invokeMock).not.toHaveBeenCalledWith('command_history_list', expect.anything())
    expect(
      (screen.getByTestId('command-history-clear-all') as HTMLButtonElement).disabled,
    ).toBe(true)

    fireEvent.change(screen.getByTestId('command-history-host-filter'), {
      target: { value: 'not-a-uuid' },
    })
    fireEvent.click(screen.getByTestId('command-history-filter-apply'))
    expect(
      screen.getAllByRole('alert').some((el) => el.textContent?.includes('UUID')),
    ).toBe(true)
    expect(invokeMock).not.toHaveBeenCalledWith('command_history_list', expect.anything())
    expect(screen.queryByTestId('command-history-error')).toBeNull()
  })

  it('Bug#2：筛选框残留非法 UUID 时删除单条或切换开关不传非法 UUID、不报 io 且列表实时更新', async () => {
    let entries = [
      {
        id: 'cmd-1',
        bookmarkId: null,
        command: 'echo ok',
        createdAtUnixMs: 1_700_000_000_000,
        sourceKind: 'ssh' as const,
      },
    ]
    let enabled = true
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'command_history_get_config') {
        return {
          state: 'ok',
          config: { enabled, syncEnabled: false, retentionDays: 30, maxEntries: 500 },
          clearedAtUnixMs: null,
          entryCount: entries.length,
          unsupportedVersion: null,
        }
      }
      if (cmd === 'command_history_set_config') {
        const cfg = (args as { config: { enabled: boolean; syncEnabled: boolean; retentionDays: number; maxEntries: number } }).config
        enabled = cfg.enabled
        return {
          state: 'ok',
          config: cfg,
          clearedAtUnixMs: null,
          entryCount: entries.length,
          unsupportedVersion: null,
        }
      }
      if (cmd === 'command_history_remove') {
        const id = (args as { id: string }).id
        entries = entries.filter((e) => e.id !== id)
        return {
          state: 'ok',
          config: { enabled, syncEnabled: false, retentionDays: 30, maxEntries: 500 },
          clearedAtUnixMs: null,
          entryCount: entries.length,
          unsupportedVersion: null,
        }
      }
      if (cmd === 'command_history_list') {
        const bookmarkId = (args as { bookmarkId: string | null }).bookmarkId
        if (bookmarkId !== null && !/^[0-9a-f-]{36}$/i.test(bookmarkId)) {
          throw { code: 'io', message: 'invalid uuid' }
        }
        return {
          state: 'ok',
          entries,
          totalCount: entries.length,
          clearedAtUnixMs: null,
          unsupportedVersion: null,
        }
      }
      return undefined
    })

    render(<CommandHistorySection />)
    await screen.findByTestId('command-history-row-cmd-1')

    fireEvent.change(screen.getByTestId('command-history-host-filter'), {
      target: { value: 'not-a-uuid' },
    })

    // 切换开关：不得传 'not-a-uuid' 给 command_history_list，不得报 io。
    fireEvent.click(screen.getByTestId('command-history-enabled-toggle'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('command_history_set_config', expect.anything())
    })
    expect(
      invokeMock.mock.calls.some(
        ([cmd, args]) =>
          cmd === 'command_history_list' &&
          (args as { bookmarkId?: string | null })?.bookmarkId === 'not-a-uuid',
      ),
    ).toBe(false)
    expect(screen.queryByTestId('command-history-error')).toBeNull()

    // 删除单条：实时刷新为 0 条且无伪 io 错误。
    fireEvent.click(screen.getByTestId('command-history-remove-cmd-1'))
    await screen.findByTestId('command-history-empty')
    expect(screen.getByText('已记录命令（共 0 条）')).toBeTruthy()
    expect(screen.queryByTestId('command-history-error')).toBeNull()
    expect(
      screen.getAllByRole('alert').some((el) => el.textContent?.includes('UUID')),
    ).toBe(true)
    expect(
      invokeMock.mock.calls.some(
        ([cmd, args]) =>
          cmd === 'command_history_list' &&
          (args as { bookmarkId?: string | null })?.bookmarkId === 'not-a-uuid',
      ),
    ).toBe(false)
  })
})
