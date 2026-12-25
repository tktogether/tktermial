//! Phase 1a 数据收口迁移协调器、单写者守卫与拆分键单测。
//!
//! 覆盖：
//! - 正常迁移 `settings` 6 项 + `transfer_history` 10 字段 `camelCase` 记录 + 3 字段墓碑；
//! - 缺 `historyKey` 旧记录确定性指纹键（两次派生完全一致、长度 ≤ 128、无随机性）；
//! - 迁移失败（IPC 报错 / `app_locked`）绝不删除原 `localStorage` 键；
//! - `legacyMigrated === true` 时幂等跳过、不覆盖较新 Rust 值；
//! - `lockEpoch` 竞态防锁屏后旧异步结果写回；
//! - `SftpPopout`（`__TK_SFTP_POPOUT__` 与 `persistenceEnabled === false`）严格 0 写 IPC；
//! - `applyTheme` 不再调用 `localStorage.setItem('tk-theme', ...)`；
//! - `terminalSettings` / `transferSettings` 拆分键读-改-写不覆盖/不回写 `cursorBlink` / `verifySha256`。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import {
  deriveLegacyHistoryKey,
  normalizeLegacyHistoryKey,
  readLegacyTransferHistoryPayload,
  runDataConsolidationMigration,
} from '../migrationCoordinator'
import { useDataConsolidationStore } from '../settingsStore'
import { useAppLockStore } from '../../appLock/appLockStore'
import { createUnlockedFallbackStatus } from '../../appLock/api'
import { THEME_STORAGE_KEY, applyTheme } from '../../../theme/theme-utils'
import {
  CURSOR_HIGHLIGHT_STORAGE_KEY,
  DEFAULT_CURSOR_HIGHLIGHT,
  useCursorHighlightSettings,
} from '../../cursor/cursorHighlightSettings'
import {
  DEFAULT_TERMINAL_SETTINGS,
  TERMINAL_SETTINGS_STORAGE_KEY,
  useTerminalSettingsStore,
} from '../../settings/terminalSettings'
import {
  DEFAULT_TRANSFER_SETTINGS,
  TRANSFER_SETTINGS_STORAGE_KEY,
  useTransferSettingsStore,
} from '../../settings/transferSettings'
import {
  DEFAULT_TRANSFER_HISTORY_SETTINGS,
  TRANSFER_HISTORY_CLEARED_AT_KEY,
  TRANSFER_HISTORY_SETTINGS_KEY,
  TRANSFER_HISTORY_STORAGE_KEY,
  TRANSFER_HISTORY_TOMBSTONES_KEY,
  useTransferHistoryStore,
} from '../../sftp/transferHistory'
import { useTransferStore } from '../../sftp/transferStore'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

const WRITE_COMMANDS = new Set([
  'settings_patch',
  'settings_reset_corrupt',
  'settings_migrate_from_legacy',
  'transfer_history_record_done',
  'transfer_history_remove',
  'transfer_history_clear_scoped',
  'transfer_history_clear_all',
  'transfer_history_reset_corrupt',
  'transfer_history_migrate_from_legacy',
  'command_history_set_config',
  'command_history_append',
  'command_history_remove',
  'command_history_clear',
  'command_history_reset_corrupt',
])

function makeDefaultSettingsFile(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    legacyMigrated: false,
    legacyMigratedAtUnixMs: null,
    theme: 'dark',
    cursorHighlight: true,
    terminalCursorBlink: true,
    transferVerifySha256: false,
    transferHistoryRetentionDays: 30,
    transferHistoryRetentionCount: 200,
    fieldUpdatedAtUnixMs: {},
    ...overrides,
  }
}

function makeDefaultHistoryFile(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    legacyMigrated: false,
    legacyMigratedAtUnixMs: null,
    clearedAtUnixMs: null,
    records: [],
    tombstones: [],
    ...overrides,
  }
}

function makeDefaultCommandConfig(overrides: Record<string, unknown> = {}) {
  return {
    state: 'missing',
    config: {
      enabled: false,
      syncEnabled: false,
      retentionDays: 30,
      maxEntries: 500,
    },
    clearedAtUnixMs: null,
    entryCount: 0,
    unsupportedVersion: null,
    ...overrides,
  }
}

beforeEach(() => {
  window.localStorage.clear()
  ;(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
  delete (window as Window & { __TK_SFTP_POPOUT__?: unknown }).__TK_SFTP_POPOUT__
  useAppLockStore.getState().resetForTest()
  useAppLockStore.getState().applyStatus(createUnlockedFallbackStatus())
  useDataConsolidationStore.getState().resetForTest()
  useCursorHighlightSettings.setState({ enabled: DEFAULT_CURSOR_HIGHLIGHT })
  useTerminalSettingsStore.setState({ settings: { ...DEFAULT_TERMINAL_SETTINGS } })
  useTransferSettingsStore.setState({ settings: { ...DEFAULT_TRANSFER_SETTINGS } })
  useTransferHistoryStore.setState({
    records: [],
    settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
    tombstones: [],
    clearedAt: null,
    processKeys: {},
    persistenceEnabled: true,
  })
  useTransferStore.setState({
    items: [],
    activeHostSessions: {},
    pendingProgress: {},
    pendingDone: {},
    retiredIds: [],
    busyIds: [],
    persistenceEnabled: true,
  })
  invokeMock.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
  delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  delete (window as Window & { __TK_SFTP_POPOUT__?: unknown }).__TK_SFTP_POPOUT__
})

describe('migrationCoordinator', () => {
  it('正常迁移 settings 6 项 + transfer_history 精确 10 字段记录与 3 字段墓碑，且不删除原 localStorage 键', async () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light')
    window.localStorage.setItem(CURSOR_HIGHLIGHT_STORAGE_KEY, 'off')
    window.localStorage.setItem(
      TERMINAL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ fontSize: 16, cursorBlink: false }),
    )
    window.localStorage.setItem(
      TRANSFER_SETTINGS_STORAGE_KEY,
      JSON.stringify({ concurrency: 4, bandwidthKBps: 512, verifySha256: true }),
    )
    window.localStorage.setItem(
      TRANSFER_HISTORY_SETTINGS_KEY,
      JSON.stringify({ retentionDays: 90, retentionCount: 500 }),
    )
    window.localStorage.setItem(
      TRANSFER_HISTORY_STORAGE_KEY,
      JSON.stringify([
        {
          id: 11,
          sessionId: 22,
          hostId: 'host-1',
          direction: 'upload',
          localPath: 'C:\\a.txt',
          remotePath: '/a.txt',
          size: 123,
          result: 'done',
          finishedAt: 1_700_000_001_000,
        },
      ]),
    )
    window.localStorage.setItem(
      TRANSFER_HISTORY_TOMBSTONES_KEY,
      JSON.stringify([
        { historyKey: 'tomb-1', id: 9, finishedAt: 1_700_000_000_000 },
      ]),
    )
    window.localStorage.setItem(
      TRANSFER_HISTORY_CLEARED_AT_KEY,
      JSON.stringify(1_699_000_000_000),
    )

    const migratedSettings = makeDefaultSettingsFile({
      legacyMigrated: true,
      theme: 'light',
      cursorHighlight: false,
      terminalCursorBlink: false,
      transferVerifySha256: true,
      transferHistoryRetentionDays: 90,
      transferHistoryRetentionCount: 500,
    })

    const expectedKey = deriveLegacyHistoryKey({
      id: 11,
      sessionId: 22,
      finishedAt: 1_700_000_001_000,
      direction: 'upload',
      size: 123,
      localPath: 'C:\\a.txt',
      remotePath: '/a.txt',
    })

    const migratedHistory = makeDefaultHistoryFile({
      legacyMigrated: true,
      clearedAtUnixMs: 1_699_000_000_000,
      records: [
        {
          historyKey: expectedKey,
          id: 11,
          sessionId: 22,
          hostId: 'host-1',
          direction: 'upload',
          localPath: 'C:\\a.txt',
          remotePath: '/a.txt',
          size: 123,
          result: 'done',
          finishedAtUnixMs: 1_700_000_001_000,
        },
      ],
      tombstones: [
        { historyKey: 'tomb-1', id: 9, finishedAtUnixMs: 1_700_000_000_000 },
      ],
    })

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case 'bookmarks_store_status':
          return {
            schemaVersion: 2,
            readOnly: false,
            unsupportedVersion: null,
            upgradeBackupFile: null,
          }
        case 'settings_get':
          return {
            state: 'missing',
            file: makeDefaultSettingsFile(),
            unsupportedVersion: null,
          }
        case 'settings_migrate_from_legacy':
          return {
            migrated: true,
            appliedFields: 6,
            skippedInvalidFields: 0,
            file: migratedSettings,
          }
        case 'transfer_history_get':
          return {
            state: 'missing',
            file: makeDefaultHistoryFile(),
            unsupportedVersion: null,
          }
        case 'transfer_history_migrate_from_legacy':
          return {
            migrated: true,
            imported: 1,
            deduplicated: 0,
            skippedCorrupt: 0,
            pruned: 0,
            file: migratedHistory,
          }
        case 'command_history_get_config':
          return makeDefaultCommandConfig()
        default:
          return undefined
      }
    })

    await runDataConsolidationMigration()

    const settingsCall = invokeMock.mock.calls.find(
      ([cmd]) => cmd === 'settings_migrate_from_legacy',
    )
    expect(settingsCall?.[1]).toEqual({
      legacy: {
        theme: 'light',
        cursorHighlight: false,
        terminalCursorBlink: false,
        transferVerifySha256: true,
        transferHistoryRetentionDays: 90,
        transferHistoryRetentionCount: 500,
      },
    })

    const historyCall = invokeMock.mock.calls.find(
      ([cmd]) => cmd === 'transfer_history_migrate_from_legacy',
    )
    const historyArg = historyCall?.[1] as {
      input: {
        records: Array<Record<string, unknown>>
        tombstones: Array<Record<string, unknown>>
        clearedAtUnixMs: number | null
      }
    }
    expect(historyArg.input.clearedAtUnixMs).toBe(1_699_000_000_000)
    expect(historyArg.input.records).toHaveLength(1)
    expect(Object.keys(historyArg.input.records[0]).sort()).toEqual([
      'direction',
      'finishedAtUnixMs',
      'historyKey',
      'hostId',
      'id',
      'localPath',
      'remotePath',
      'result',
      'sessionId',
      'size',
    ])
    expect(historyArg.input.records[0].historyKey).toBe(expectedKey)
    expect(historyArg.input.tombstones).toHaveLength(1)
    expect(Object.keys(historyArg.input.tombstones[0]).sort()).toEqual([
      'finishedAtUnixMs',
      'historyKey',
      'id',
    ])

    // 所有原 localStorage 键均保留未删。
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light')
    expect(window.localStorage.getItem(CURSOR_HIGHLIGHT_STORAGE_KEY)).toBe('off')
    expect(window.localStorage.getItem(TERMINAL_SETTINGS_STORAGE_KEY)).not.toBeNull()
    expect(window.localStorage.getItem(TRANSFER_SETTINGS_STORAGE_KEY)).not.toBeNull()
    expect(window.localStorage.getItem(TRANSFER_HISTORY_SETTINGS_KEY)).not.toBeNull()
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).not.toBeNull()
    expect(window.localStorage.getItem(TRANSFER_HISTORY_TOMBSTONES_KEY)).not.toBeNull()
    expect(window.localStorage.getItem(TRANSFER_HISTORY_CLEARED_AT_KEY)).not.toBeNull()

    // 内存 store 已切换为 Rust 权威值。
    expect(useCursorHighlightSettings.getState().enabled).toBe(false)
    expect(useTerminalSettingsStore.getState().settings.cursorBlink).toBe(false)
    expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(true)
    expect(useTransferHistoryStore.getState().settings).toEqual({
      retentionDays: 90,
      retentionCount: 500,
    })
  })

  it('缺 historyKey 的旧记录生成确定性指纹键（两次调用完全一致）', () => {
    window.localStorage.setItem(
      TRANSFER_HISTORY_STORAGE_KEY,
      JSON.stringify([
        {
          id: 42,
          sessionId: 7,
          hostId: null,
          direction: 'download',
          localPath: 'D:\\downloads\\report.pdf',
          remotePath: '/var/report.pdf',
          size: 4096,
          result: 'done',
          finishedAt: 1_700_123_456_789,
        },
      ]),
    )
    const first = readLegacyTransferHistoryPayload(window.localStorage)
    const second = readLegacyTransferHistoryPayload(window.localStorage)
    const k1 = first.records[0]?.historyKey
    const k2 = second.records[0]?.historyKey
    expect(k1).toBeTruthy()
    expect(k1).toBe(k2)
    expect(k1!.length).toBeLessThanOrEqual(128)
    expect(k1).toMatch(/^legacy-[0-9a-f]{40}$/)
  })

  it('迁移失败（IPC 报错）绝不删除原 localStorage 键', async () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light')
    window.localStorage.setItem(
      TRANSFER_HISTORY_STORAGE_KEY,
      JSON.stringify([
        {
          historyKey: 'keep-me',
          id: 1,
          sessionId: 2,
          hostId: 'h1',
          direction: 'upload',
          localPath: 'C:\\a',
          remotePath: '/a',
          size: 10,
          result: 'done',
          finishedAt: 1000,
        },
      ]),
    )
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'settings_get') {
        return { state: 'missing', file: makeDefaultSettingsFile(), unsupportedVersion: null }
      }
      if (cmd === 'transfer_history_get') {
        return { state: 'missing', file: makeDefaultHistoryFile(), unsupportedVersion: null }
      }
      if (cmd === 'settings_migrate_from_legacy' || cmd === 'transfer_history_migrate_from_legacy') {
        throw { code: 'io', message: 'data store io error' }
      }
      if (cmd === 'bookmarks_store_status') {
        return { schemaVersion: 2, readOnly: false, unsupportedVersion: null, upgradeBackupFile: null }
      }
      if (cmd === 'command_history_get_config') return makeDefaultCommandConfig()
      return undefined
    })

    await runDataConsolidationMigration()

    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light')
    expect(window.localStorage.getItem(TRANSFER_HISTORY_STORAGE_KEY)).toContain('keep-me')
    expect(useDataConsolidationStore.getState().settingsError).toBe('io')
    expect(useDataConsolidationStore.getState().transferHistoryError).toBe('io')
  })

  it('legacyMigrated === true 时幂等跳过，不覆写较新 Rust 值', async () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light')
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'bookmarks_store_status') {
        return { schemaVersion: 2, readOnly: false, unsupportedVersion: null, upgradeBackupFile: null }
      }
      if (cmd === 'settings_get') {
        return {
          state: 'ok',
          file: makeDefaultSettingsFile({ legacyMigrated: true, theme: 'dark' }),
          unsupportedVersion: null,
        }
      }
      if (cmd === 'transfer_history_get') {
        return {
          state: 'ok',
          file: makeDefaultHistoryFile({ legacyMigrated: true }),
          unsupportedVersion: null,
        }
      }
      if (cmd === 'command_history_get_config') return makeDefaultCommandConfig()
      return undefined
    })

    await runDataConsolidationMigration()

    expect(invokeMock).not.toHaveBeenCalledWith('settings_migrate_from_legacy', expect.anything())
    expect(invokeMock).not.toHaveBeenCalledWith(
      'transfer_history_migrate_from_legacy',
      expect.anything(),
    )
    expect(useDataConsolidationStore.getState().settings?.theme).toBe('dark')
  })

  it('lockEpoch 竞态：锁屏后返回的过期异步结果被丢弃不写回', async () => {
    let resolveSettings!: (value: unknown) => void
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'settings_get') {
        return new Promise((resolve) => {
          resolveSettings = resolve
        })
      }
      if (cmd === 'bookmarks_store_status') {
        return { schemaVersion: 2, readOnly: false, unsupportedVersion: null, upgradeBackupFile: null }
      }
      if (cmd === 'transfer_history_get') {
        return { state: 'ok', file: makeDefaultHistoryFile({ legacyMigrated: true }), unsupportedVersion: null }
      }
      if (cmd === 'command_history_get_config') return makeDefaultCommandConfig()
      return undefined
    })

    const promise = runDataConsolidationMigration()
    useDataConsolidationStore.getState().clearTransientOnLock()
    resolveSettings({
      state: 'ok',
      file: makeDefaultSettingsFile({ legacyMigrated: true, theme: 'light' }),
      unsupportedVersion: null,
    })
    await promise

    expect(useDataConsolidationStore.getState().settings).toBeNull()
  })
})

describe('SftpPopout 严格 0 写 IPC 守卫', () => {
  it('popout 窗口下调用迁移协调器发出 0 次 IPC', async () => {
    ;(window as Window & { __TK_SFTP_POPOUT__?: unknown }).__TK_SFTP_POPOUT__ = {
      sessionId: 1,
      hostId: 'h1',
      label: 'web',
    }
    await runDataConsolidationMigration()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('persistenceEnabled === false 时 transferStore/transferHistory 终态/删除/清空/设置均发出 0 次写 IPC', async () => {
    useTransferStore.setState({
      persistenceEnabled: false,
      items: [
        {
          id: 5,
          sessionId: 9,
          hostId: 'host-a',
          direction: 'upload',
          localPath: 'C:\\a.bin',
          remotePath: '/a.bin',
          state: 'running',
          bytesDone: 50,
          size: 100,
          speedBps: 10,
        },
      ],
    })
    useTransferHistoryStore.setState({ persistenceEnabled: false })
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'transfer_list') {
        return [
          {
            id: 5,
            session_id: 9,
            direction: 'upload',
            local_path: 'C:\\a.bin',
            remote_path: '/a.bin',
            size: 100,
            bytes_done: 100,
            state: 'done',
            part_path: '',
          },
        ]
      }
      return undefined
    })

    await useTransferStore.getState().reconcile()
    useTransferStore.getState().applyDone(5, { ok: true })
    const key = useTransferHistoryStore.getState().records[0]?.historyKey
    expect(key).toBeTruthy()
    useTransferHistoryStore.getState().recordDone(
      {
        id: 6,
        sessionId: 9,
        hostId: 'host-a',
        direction: 'download',
        localPath: 'C:\\b.bin',
        remotePath: '/b.bin',
        state: 'done',
        bytesDone: 10,
        size: 10,
        speedBps: 0,
      },
      1_700_000_002_000,
    )
    useTransferHistoryStore.getState().remove(key!)
    useTransferHistoryStore.getState().clearScoped('host-a', 9)
    useTransferHistoryStore.getState().clear()
    useTransferHistoryStore.getState().setSettings({ retentionDays: 7, retentionCount: 50 })

    const writeCalls = invokeMock.mock.calls.filter(([cmd]) => WRITE_COMMANDS.has(cmd))
    expect(writeCalls).toEqual([])
  })
})

describe('applyTheme 与拆分键读-改-写', () => {
  it('applyTheme 仅更新 html[data-theme]，不再调用 localStorage.setItem(tk-theme)', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem')
    applyTheme('light')
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    expect(spy).not.toHaveBeenCalledWith(THEME_STORAGE_KEY, expect.anything())
  })

  it('terminalSettings.setFontSize 读-改-写不覆盖/不回写 cursorBlink', () => {
    window.localStorage.setItem(
      TERMINAL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ fontSize: 13, cursorBlink: false }),
    )
    useTerminalSettingsStore.setState({ settings: { fontSize: 13, cursorBlink: true } })
    useTerminalSettingsStore.getState().setFontSize(15)
    expect(JSON.parse(window.localStorage.getItem(TERMINAL_SETTINGS_STORAGE_KEY)!)).toEqual({
      fontSize: 15,
      cursorBlink: false,
    })

    // setCursorBlink 不写入 localStorage。
    const spy = vi.spyOn(Storage.prototype, 'setItem')
    useTerminalSettingsStore.getState().setCursorBlink(false)
    expect(spy).not.toHaveBeenCalledWith(TERMINAL_SETTINGS_STORAGE_KEY, expect.anything())
  })

  it('transferSettings 更新 concurrency/bandwidthKBps 读-改-写不覆盖/不回写 verifySha256', () => {
    window.localStorage.setItem(
      TRANSFER_SETTINGS_STORAGE_KEY,
      JSON.stringify({ concurrency: 3, bandwidthKBps: 0, verifySha256: true }),
    )
    useTransferSettingsStore.setState({
      settings: { concurrency: 3, bandwidthKBps: 0, verifySha256: false },
    })
    useTransferSettingsStore.getState().setConcurrency(4)
    expect(JSON.parse(window.localStorage.getItem(TRANSFER_SETTINGS_STORAGE_KEY)!)).toEqual({
      concurrency: 4,
      bandwidthKBps: 0,
      verifySha256: true,
    })

    const spy = vi.spyOn(Storage.prototype, 'setItem')
    useTransferSettingsStore.getState().setVerifySha256(true)
    expect(spy).not.toHaveBeenCalledWith(TRANSFER_SETTINGS_STORAGE_KEY, expect.anything())
  })
})

describe('F1/F2/F5 审查回归单测', () => {
  it('F1：写 IPC 失败时写入错误槽且 transferHistory 回滚内存乐观变更', async () => {
    useTransferHistoryStore.setState({
      records: [
        {
          historyKey: 'hk-1',
          id: 1,
          sessionId: 2,
          hostId: 'h1',
          direction: 'upload',
          localPath: 'C:\\a',
          remotePath: '/a',
          size: 10,
          result: 'done',
          finishedAt: 1000,
        },
      ],
      tombstones: [],
      clearedAt: null,
      persistenceEnabled: true,
    })

    invokeMock.mockRejectedValueOnce({ code: 'corrupt', message: 'corrupt' })
    useTransferHistoryStore.getState().remove('hk-1')
    await vi.waitFor(() => {
      expect(useDataConsolidationStore.getState().transferHistoryError).toBe('corrupt')
    })
    expect(useTransferHistoryStore.getState().records.map((r) => r.historyKey)).toEqual(['hk-1'])

    invokeMock.mockRejectedValueOnce({
      code: 'unsupported_version',
      message: 'unsupported',
    })
    useTransferHistoryStore.getState().clear()
    await vi.waitFor(() => {
      expect(useDataConsolidationStore.getState().transferHistoryError).toBe(
        'unsupported_version',
      )
    })
    expect(useTransferHistoryStore.getState().records.map((r) => r.historyKey)).toEqual(['hk-1'])

    invokeMock.mockRejectedValueOnce({ code: 'io', message: 'io error' })
    const saved = await useTransferHistoryStore
      .getState()
      .setSettings({ retentionDays: 7, retentionCount: 50 })
    expect(saved).toBe(false)
    expect(useDataConsolidationStore.getState().settingsError).toBe('io')
    expect(useTransferHistoryStore.getState().settings).toEqual(
      DEFAULT_TRANSFER_HISTORY_SETTINGS,
    )

    invokeMock.mockRejectedValueOnce({ code: 'io', message: 'io error' })
    useCursorHighlightSettings.getState().setEnabled(false)
    await vi.waitFor(() => {
      expect(useDataConsolidationStore.getState().settingsError).toBe('io')
    })
  })

  it('F2：迁移请求悬空期间用户修改设置/记录 done，回包旧快照不覆盖最新值', async () => {
    let resolveSettings!: (val: unknown) => void
    let resolveHistory!: (val: unknown) => void
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'bookmarks_store_status') {
        return { schemaVersion: 2, readOnly: false, unsupportedVersion: null, upgradeBackupFile: null }
      }
      if (cmd === 'settings_get') {
        return new Promise((resolve) => {
          resolveSettings = resolve
        })
      }
      if (cmd === 'transfer_history_get') {
        return new Promise((resolve) => {
          resolveHistory = resolve
        })
      }
      if (cmd === 'command_history_get_config') return makeDefaultCommandConfig()
      if (cmd === 'settings_patch') return makeDefaultSettingsFile({ legacyMigrated: true })
      if (cmd === 'transfer_history_record_done') {
        const rec = (args as { record: Record<string, unknown> }).record
        return makeDefaultHistoryFile({ legacyMigrated: true, records: [rec] })
      }
      return undefined
    })

    const migrationPromise = runDataConsolidationMigration()
    // 迁移悬空期间用户修改光标高亮并完成一次传输。
    useCursorHighlightSettings.getState().setEnabled(false)
    useTransferHistoryStore.getState().recordDone(
      {
        id: 77,
        sessionId: 9,
        hostId: 'h-live',
        direction: 'download',
        localPath: 'C:\\live.bin',
        remotePath: '/live.bin',
        state: 'done',
        bytesDone: 50,
        size: 50,
        speedBps: 0,
      },
      Date.now(),
    )

    resolveSettings({
      state: 'ok',
      file: makeDefaultSettingsFile({ legacyMigrated: true, cursorHighlight: true }),
      unsupportedVersion: null,
    })
    resolveHistory({
      state: 'ok',
      file: makeDefaultHistoryFile({ legacyMigrated: true, records: [] }),
      unsupportedVersion: null,
    })
    await migrationPromise

    // 旧快照不得覆盖用户并发修改。
    expect(useCursorHighlightSettings.getState().enabled).toBe(false)
    expect(useTransferHistoryStore.getState().records.some((r) => r.id === 77)).toBe(true)
  })

  it('F5：normalizeLegacyHistoryKey 拒收全部 7 类补充禁用 Unicode 码点与纯空白', () => {
    const forbidden = [
      '   ',
      'a\u061cb',
      'a\u00adb',
      'a\u034fb',
      'a\u2060b',
      'a\u2062b',
      'a\u3164b',
      'a\u{e0041}b',
    ]
    for (const key of forbidden) {
      const normalized = normalizeLegacyHistoryKey(key, () => 'fallback-key')
      expect(normalized).not.toBe(key)
      expect(normalized).toMatch(/^legacy-[0-9a-f]{40}$/)
      expect(normalizeLegacyHistoryKey(key, () => 'fallback-key')).toBe(normalized)
    }
    expect(normalizeLegacyHistoryKey('valid-key-123', () => 'fallback-key')).toBe(
      'valid-key-123',
    )
  })
})
