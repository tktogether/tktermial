//! DataStorageSection 单测：四份存储健康展示、只读保护、损坏 ConfirmDialog 备份重置（含 legacy_migrated=true 说明）、异常态与常驻定位按钮。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import DataStorageSection from '../DataStorageSection'
import { useDataConsolidationStore } from '../../dataConsolidation/settingsStore'
import { useCursorHighlightSettings } from '../../cursor/cursorHighlightSettings'
import { useTerminalSettingsStore } from '../terminalSettings'
import { useTransferSettingsStore } from '../transferSettings'
import { useTransferHistoryStore } from '../../sftp/transferHistory'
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

describe('DataStorageSection', () => {
  it('展示只读保护、超限、重解析点、IO 全部异常状态与常驻定位按钮', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case 'bookmarks_store_status':
          return {
            schemaVersion: 2,
            readOnly: true,
            unsupportedVersion: '99',
            upgradeBackupFile: 'bookmarks.json.bak-schema-123',
          }
        case 'settings_get':
          return { state: 'payload_too_large', file: null, unsupportedVersion: null }
        case 'transfer_history_get':
          return { state: 'reparse_point', file: null, unsupportedVersion: null }
        case 'command_history_get_config':
          return {
            state: 'io',
            config: { enabled: false, syncEnabled: false, retentionDays: 30, maxEntries: 500 },
            clearedAtUnixMs: null,
            entryCount: 0,
            unsupportedVersion: null,
          }
        case 'data_store_reveal_target':
          return { target: 'data_dir', fellBackToDataDir: false }
        default:
          return undefined
      }
    })

    render(<DataStorageSection />)

    await screen.findByTestId('data-store-bookmarks-readonly')
    expect(screen.getByTestId('data-store-bookmarks-readonly').textContent).toContain('99')
    expect(screen.getByTestId('data-store-bookmarks-backup').textContent).toContain(
      'bookmarks.json.bak-schema-123',
    )
    expect(screen.getByTestId('data-store-banner-settings').textContent).toContain('大小上限')
    expect(screen.getByTestId('data-store-banner-transfer_history').textContent).toContain(
      '重解析点',
    )
    expect(screen.getByTestId('data-store-banner-command_history').textContent).toContain(
      '读写异常',
    )
    expect(screen.getByTestId('data-store-honest-notice').textContent).toContain('不可撤销')

    fireEvent.click(screen.getByTestId('data-store-reveal-dir'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('data_store_reveal_target', {
        target: 'data_dir',
      })
    })
  })

  it('损坏态 ConfirmDialog 备份重置并注明 legacy_migrated = true 防旧值复活', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case 'bookmarks_store_status':
          return { schemaVersion: 2, readOnly: false, unsupportedVersion: null, upgradeBackupFile: null }
        case 'settings_get':
          return { state: 'corrupt', file: null, unsupportedVersion: null }
        case 'settings_reset_corrupt':
          return {
            backupFile: 'settings.json.bak-corrupt-999',
            file: {
              schemaVersion: 1,
              legacyMigrated: true,
              legacyMigratedAtUnixMs: 999,
              theme: 'dark',
              cursorHighlight: true,
              terminalCursorBlink: true,
              transferVerifySha256: false,
              transferHistoryRetentionDays: 30,
              transferHistoryRetentionCount: 200,
              fieldUpdatedAtUnixMs: {},
            },
          }
        case 'transfer_history_get':
          return { state: 'missing', file: null, unsupportedVersion: null }
        case 'command_history_get_config':
          return {
            state: 'missing',
            config: { enabled: false, syncEnabled: false, retentionDays: 30, maxEntries: 500 },
            clearedAtUnixMs: null,
            entryCount: 0,
            unsupportedVersion: null,
          }
        default:
          return undefined
      }
    })

    render(<DataStorageSection />)
    await screen.findByTestId('data-store-reset-settings')

    fireEvent.click(screen.getByTestId('data-store-reset-settings'))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('legacy_migrated = true')

    const confirmBtn = screen
      .getAllByRole('button', { name: '备份并重置' })
      .find((btn) => dialog.contains(btn))!
    fireEvent.click(confirmBtn)

    await screen.findByTestId('data-store-backup-notice')
    expect(screen.getByTestId('data-store-backup-notice').textContent).toContain(
      'settings.json.bak-corrupt-999',
    )
    expect(invokeMock).toHaveBeenCalledWith('settings_reset_corrupt')
    // F3：损坏重置后完整水合全部前端内存 store。
    expect(useCursorHighlightSettings.getState().enabled).toBe(true)
    expect(useTerminalSettingsStore.getState().settings.cursorBlink).toBe(true)
    expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(false)
    expect(useTransferHistoryStore.getState().settings).toEqual({
      retentionDays: 30,
      retentionCount: 200,
    })
    expect(useDataConsolidationStore.getState().settingsHydratedRevision).toBeGreaterThan(0)
  })
})
