//! Phase 1a 幂等一次性 `localStorage -> Rust` 迁移协调器。
//!
//! 硬性不变量：
//! 1. 仅在 **主窗（`!isPopout`）+ `!appLocked` + Tauri 运行时** 下执行；`SftpPopout` 永不调用。
//! 2. 单飞防重入；持 `lockEpoch` 校验，锁屏后返回的历史异步结果一律丢弃。
//! 3. **失败绝不删除原 `localStorage` 键**；成功亦保留原键供回滚与本机拆分键继续使用。
//! 4. 仅当 Rust `state === 'missing' || (state === 'ok' && !legacyMigrated)` 时才触发迁移；
//!    `legacyMigrated === true` 或损坏/未来版本态绝不调用迁移、绝不覆盖 Rust 端较新值。
//! 5. 传输历史旧记录严格映射为 10 字段 `camelCase`、墓碑严格映射为 3 字段 `camelCase`
//!    （匹配后端 `deny_unknown_fields`）；缺 `historyKey` 的旧记录生成**确定性 SHA-256 指纹键**
//!    （`legacy-<40hex>`），严禁随机 UUID，确保失败重试幂等。

import {
  bookmarksStoreStatus,
  commandHistoryGetConfig,
  isAppLockedError,
  isMainWindowDataConsolidationAllowed,
  parseDataStoreErrorCode,
  settingsGet,
  settingsMigrateFromLegacy,
  transferHistoryGet,
  transferHistoryMigrateFromLegacy,
  type SettingsFileDto,
  type SettingsLegacyInputDto,
  type TransferHistoryLegacyInputDto,
  type TransferHistoryRecordDto,
  type TransferHistoryTombstoneDto,
} from './api'
import { useDataConsolidationStore } from './settingsStore'
import { THEME_STORAGE_KEY } from '../../theme/theme-utils'
import {
  CURSOR_HIGHLIGHT_STORAGE_KEY,
  useCursorHighlightSettings,
} from '../cursor/cursorHighlightSettings'
import {
  TERMINAL_SETTINGS_STORAGE_KEY,
  useTerminalSettingsStore,
} from '../settings/terminalSettings'
import {
  TRANSFER_SETTINGS_STORAGE_KEY,
  useTransferSettingsStore,
} from '../settings/transferSettings'
import {
  TRANSFER_HISTORY_CLEARED_AT_KEY,
  TRANSFER_HISTORY_SETTINGS_KEY,
  TRANSFER_HISTORY_STORAGE_KEY,
  TRANSFER_HISTORY_TOMBSTONES_KEY,
  useTransferHistoryStore,
} from '../sftp/transferHistory'

const MAX_HISTORY_KEY_CHARS = 128

// —— 纯同步 SHA-256（无随机性、无异步、兼容 jsdom/WebView2） ——

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  const high = Math.floor(bitLen / 0x100000000)
  const low = bitLen >>> 0
  view.setUint32(paddedLen - 8, high, false)
  view.setUint32(paddedLen - 4, low, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('')
}

function hasForbiddenHistoryKeyChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (
      // C0 / C1 控制字符
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      // Unicode 双向控制字符（Bidi）
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      // 零宽 / 不可见格式与填充字符（与 core/src/credential_target.rs 对齐）
      code === 0x00ad ||
      code === 0x034f ||
      (code >= 0x200b && code <= 0x200d) ||
      code === 0x2060 ||
      (code >= 0x2061 && code <= 0x2064) ||
      code === 0x3164 ||
      code === 0xfeff ||
      (code >= 0xe0000 && code <= 0xe007f)
    ) {
      return true
    }
  }
  return false
}

/** 归一化或从旧记录字段稳定派生 `historyKey`（绝不使用随机 UUID）。 */
export function deriveLegacyHistoryKey(fields: {
  id: number
  sessionId: number
  finishedAt: number
  direction: string
  size: number
  localPath: string
  remotePath: string
}): string {
  const seed = [
    String(fields.id),
    String(fields.sessionId),
    String(fields.finishedAt),
    fields.direction,
    String(fields.size),
    fields.localPath,
    fields.remotePath,
  ].join('|')
  return `legacy-${sha256HexSync(seed).slice(0, 40)}`
}

export function normalizeLegacyHistoryKey(
  rawKey: unknown,
  fallbackSeed: () => string,
): string {
  if (
    typeof rawKey === 'string' &&
    rawKey.trim() !== '' &&
    rawKey.length >= 1 &&
    [...rawKey].length <= MAX_HISTORY_KEY_CHARS &&
    !hasForbiddenHistoryKeyChar(rawKey)
  ) {
    return rawKey
  }
  if (typeof rawKey === 'string' && rawKey.length > 0) {
    return `legacy-${sha256HexSync(rawKey).slice(0, 40)}`
  }
  return fallbackSeed()
}

// —— localStorage 只读解析（绝不删除原键） ——

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function safeReadItem(storage: Storage, key: string): string | null {
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeParseJson(raw: string | null): unknown {
  if (raw === null || raw.trim() === '') return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/** 读取旧 `localStorage` 中 6 项可同步设置（只读，绝不删键）。 */
export function readLegacySettingsPayload(storage: Storage): SettingsLegacyInputDto {
  const legacy: SettingsLegacyInputDto = {}

  const rawTheme = safeReadItem(storage, THEME_STORAGE_KEY)
  if (rawTheme !== null && rawTheme.trim() !== '') {
    legacy.theme = rawTheme.trim()
  }

  const rawCursor = safeReadItem(storage, CURSOR_HIGHLIGHT_STORAGE_KEY)
  if (rawCursor !== null && rawCursor.trim() !== '') {
    const trimmed = rawCursor.trim()
    if (trimmed === 'on') legacy.cursorHighlight = true
    else if (trimmed === 'off') legacy.cursorHighlight = false
    else legacy.cursorHighlight = trimmed
  }

  const terminalObj = safeParseJson(safeReadItem(storage, TERMINAL_SETTINGS_STORAGE_KEY))
  if (isRecord(terminalObj) && 'cursorBlink' in terminalObj) {
    legacy.terminalCursorBlink = terminalObj.cursorBlink
  }

  const transferObj = safeParseJson(safeReadItem(storage, TRANSFER_SETTINGS_STORAGE_KEY))
  if (isRecord(transferObj) && 'verifySha256' in transferObj) {
    legacy.transferVerifySha256 = transferObj.verifySha256
  }

  const historySettingsObj = safeParseJson(
    safeReadItem(storage, TRANSFER_HISTORY_SETTINGS_KEY),
  )
  if (isRecord(historySettingsObj)) {
    if ('retentionDays' in historySettingsObj) {
      legacy.transferHistoryRetentionDays = historySettingsObj.retentionDays
    }
    if ('retentionCount' in historySettingsObj) {
      legacy.transferHistoryRetentionCount = historySettingsObj.retentionCount
    }
  }

  return legacy
}

/**
 * 读取旧 `localStorage` 传输历史并严格投影为 Rust `deny_unknown_fields` 的
 * `camelCase` DTO（10 字段记录 + 3 字段墓碑 + `clearedAtUnixMs`）。
 */
export function readLegacyTransferHistoryPayload(
  storage: Storage,
): TransferHistoryLegacyInputDto {
  const records: Array<TransferHistoryRecordDto | null> = []
  const rawRecords = safeReadItem(storage, TRANSFER_HISTORY_STORAGE_KEY)
  if (rawRecords !== null && rawRecords.trim() !== '') {
    const parsed = safeParseJson(rawRecords)
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!isRecord(item)) {
          records.push(null)
          continue
        }
        const id = item.id
        const sessionId = item.sessionId
        const hostId = item.hostId === undefined ? null : item.hostId
        const direction = item.direction
        const localPath = item.localPath
        const remotePath = item.remotePath
        const size = item.size
        const result = item.result
        const finishedAtRaw =
          item.finishedAtUnixMs !== undefined ? item.finishedAtUnixMs : item.finishedAt

        if (
          !isPositiveSafeInt(id) ||
          !isPositiveSafeInt(sessionId) ||
          (hostId !== null && typeof hostId !== 'string') ||
          (direction !== 'upload' && direction !== 'download') ||
          typeof localPath !== 'string' ||
          localPath === '' ||
          typeof remotePath !== 'string' ||
          remotePath === '' ||
          !isNonNegativeSafeInt(size) ||
          result !== 'done' ||
          !isNonNegativeSafeInt(finishedAtRaw)
        ) {
          records.push(null)
          continue
        }

        const historyKey = normalizeLegacyHistoryKey(item.historyKey, () =>
          deriveLegacyHistoryKey({
            id,
            sessionId,
            finishedAt: finishedAtRaw,
            direction,
            size,
            localPath,
            remotePath,
          }),
        )

        records.push({
          historyKey,
          id,
          sessionId,
          hostId,
          direction,
          localPath,
          remotePath,
          size,
          result: 'done',
          finishedAtUnixMs: finishedAtRaw,
        })
      }
    } else {
      records.push(null)
    }
  }

  const tombstones: Array<TransferHistoryTombstoneDto | null> = []
  const rawTombstones = safeReadItem(storage, TRANSFER_HISTORY_TOMBSTONES_KEY)
  if (rawTombstones !== null && rawTombstones.trim() !== '') {
    const parsed = safeParseJson(rawTombstones)
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!isRecord(item)) {
          tombstones.push(null)
          continue
        }
        const id = item.id
        const finishedAtRaw =
          item.finishedAtUnixMs !== undefined ? item.finishedAtUnixMs : item.finishedAt
        if (
          !isPositiveSafeInt(id) ||
          !isNonNegativeSafeInt(finishedAtRaw) ||
          typeof item.historyKey !== 'string' ||
          item.historyKey === ''
        ) {
          tombstones.push(null)
          continue
        }
        const historyKey = normalizeLegacyHistoryKey(item.historyKey, () =>
          `legacy-${sha256HexSync(`tombstone|${id}|${finishedAtRaw}`).slice(0, 40)}`,
        )
        tombstones.push({
          historyKey,
          id,
          finishedAtUnixMs: finishedAtRaw,
        })
      }
    } else {
      tombstones.push(null)
    }
  }

  const parsedClearedAt = safeParseJson(
    safeReadItem(storage, TRANSFER_HISTORY_CLEARED_AT_KEY),
  )
  const clearedAtUnixMs = isNonNegativeSafeInt(parsedClearedAt) ? parsedClearedAt : null

  return { records, tombstones, clearedAtUnixMs }
}

/** 从 Rust 规范 `settings.json` 快照完整水合全部前端内存 store（供迁移与损坏重置复用）。 */
export function hydrateFrontendStoresFromSettings(file: SettingsFileDto): void {
  useCursorHighlightSettings.getState().hydrateEnabled(file.cursorHighlight)
  useTerminalSettingsStore.getState().hydrateCursorBlink(file.terminalCursorBlink)
  useTransferSettingsStore.getState().hydrateVerifySha256(file.transferVerifySha256)
  useTransferHistoryStore.getState().hydrateRetentionSettings({
    retentionDays: file.transferHistoryRetentionDays,
    retentionCount: file.transferHistoryRetentionCount,
  })
}

function stillValidEpoch(epoch: number): boolean {
  return (
    useDataConsolidationStore.getState().lockEpoch === epoch &&
    isMainWindowDataConsolidationAllowed()
  )
}

// —— 单飞幂等迁移协调器 ——

let inFlightMigration: Promise<void> | null = null

export function runDataConsolidationMigration(): Promise<void> {
  if (!isMainWindowDataConsolidationAllowed()) return Promise.resolve()
  if (inFlightMigration !== null) return inFlightMigration

  const store = useDataConsolidationStore.getState()
  const epoch = store.beginMigration()
  const startSettingsDirtyRev = store.localSettingsDirtyRev
  const startHistoryDirtyRev = store.localTransferHistoryDirtyRev

  const run = (async (): Promise<void> => {
    try {
      const [bookmarksRes, settingsRes, historyRes, cmdConfigRes] = await Promise.allSettled([
        bookmarksStoreStatus(),
        settingsGet(),
        transferHistoryGet(),
        commandHistoryGetConfig(),
      ])

      if (!stillValidEpoch(epoch)) return

      // 1. 书签存储状态
      if (bookmarksRes.status === 'fulfilled') {
        if (isRecord(bookmarksRes.value) && typeof bookmarksRes.value.schemaVersion === 'number') {
          useDataConsolidationStore.getState().setBookmarksStoreStatus(bookmarksRes.value, null)
        }
      } else if (!isAppLockedError(bookmarksRes.reason)) {
        useDataConsolidationStore
          .getState()
          .setBookmarksStoreStatus(null, parseDataStoreErrorCode(bookmarksRes.reason))
      }

      // 2. 设置：仅 Missing 或 Ok && !legacyMigrated 时才迁移（绝不删原 localStorage 键）
      if (settingsRes.status === 'fulfilled') {
        const res = settingsRes.value
        if (isRecord(res) && typeof res.state === 'string') {
          if (
            res.state === 'missing' ||
            (res.state === 'ok' && isRecord(res.file) && !res.file.legacyMigrated)
          ) {
            const legacy = readLegacySettingsPayload(window.localStorage)
            try {
              const report = await settingsMigrateFromLegacy(legacy)
              if (!stillValidEpoch(epoch)) return
              if (isRecord(report) && isRecord(report.file)) {
                const settingsUnchanged =
                  useDataConsolidationStore.getState().localSettingsDirtyRev ===
                  startSettingsDirtyRev
                if (settingsUnchanged) {
                  useDataConsolidationStore
                    .getState()
                    .applySettingsResult('ok', report.file, null, null)
                  hydrateFrontendStoresFromSettings(report.file)
                }
              }
            } catch (error) {
              if (!stillValidEpoch(epoch)) return
              if (!isAppLockedError(error)) {
                useDataConsolidationStore
                  .getState()
                  .applySettingsResult(
                    res.state,
                    res.file ?? null,
                    res.unsupportedVersion ?? null,
                    parseDataStoreErrorCode(error),
                  )
              }
            }
          } else {
            const settingsUnchanged =
              useDataConsolidationStore.getState().localSettingsDirtyRev ===
              startSettingsDirtyRev
            if (settingsUnchanged) {
              useDataConsolidationStore
                .getState()
                .applySettingsResult(
                  res.state,
                  res.file ?? null,
                  res.unsupportedVersion ?? null,
                  null,
                )
              if (res.state === 'ok' && isRecord(res.file)) {
                hydrateFrontendStoresFromSettings(res.file)
              }
            } else if (res.state !== 'ok') {
              useDataConsolidationStore
                .getState()
                .applySettingsResult(
                  res.state,
                  null,
                  res.unsupportedVersion ?? null,
                  null,
                )
            }
          }
        }
      } else if (!isAppLockedError(settingsRes.reason)) {
        useDataConsolidationStore
          .getState()
          .applySettingsResult(
            'io',
            null,
            null,
            parseDataStoreErrorCode(settingsRes.reason),
          )
      }

      if (!stillValidEpoch(epoch)) return

      // 3. 传输历史：仅 Missing 或 Ok && !legacyMigrated 时才迁移（绝不删原 localStorage 键）
      if (historyRes.status === 'fulfilled') {
        const res = historyRes.value
        if (isRecord(res) && typeof res.state === 'string') {
          if (
            res.state === 'missing' ||
            (res.state === 'ok' && isRecord(res.file) && !res.file.legacyMigrated)
          ) {
            const input = readLegacyTransferHistoryPayload(window.localStorage)
            try {
              const report = await transferHistoryMigrateFromLegacy(input)
              if (!stillValidEpoch(epoch)) return
              if (isRecord(report) && isRecord(report.file)) {
                const historyUnchanged =
                  useDataConsolidationStore.getState().localTransferHistoryDirtyRev ===
                  startHistoryDirtyRev
                if (historyUnchanged) {
                  useDataConsolidationStore
                    .getState()
                    .applyTransferHistoryResult('ok', report.file, null, null)
                  useTransferHistoryStore.getState().hydrateFromRust(report.file)
                }
              }
            } catch (error) {
              if (!stillValidEpoch(epoch)) return
              if (!isAppLockedError(error)) {
                useDataConsolidationStore
                  .getState()
                  .applyTransferHistoryResult(
                    res.state,
                    res.file ?? null,
                    res.unsupportedVersion ?? null,
                    parseDataStoreErrorCode(error),
                  )
              }
            }
          } else {
            const historyUnchanged =
              useDataConsolidationStore.getState().localTransferHistoryDirtyRev ===
              startHistoryDirtyRev
            if (historyUnchanged) {
              useDataConsolidationStore
                .getState()
                .applyTransferHistoryResult(
                  res.state,
                  res.file ?? null,
                  res.unsupportedVersion ?? null,
                  null,
                )
              if (res.state === 'ok' && isRecord(res.file)) {
                useTransferHistoryStore.getState().hydrateFromRust(res.file)
              }
            } else if (res.state !== 'ok') {
              useDataConsolidationStore
                .getState()
                .applyTransferHistoryResult(
                  res.state,
                  null,
                  res.unsupportedVersion ?? null,
                  null,
                )
            }
          }
        }
      } else if (!isAppLockedError(historyRes.reason)) {
        useDataConsolidationStore
          .getState()
          .applyTransferHistoryResult(
            'io',
            null,
            null,
            parseDataStoreErrorCode(historyRes.reason),
          )
      }

      if (!stillValidEpoch(epoch)) return

      // 4. 命令历史配置（默认关闭采集与同步，不迁移 localStorage）
      if (cmdConfigRes.status === 'fulfilled') {
        if (isRecord(cmdConfigRes.value) && isRecord(cmdConfigRes.value.config)) {
          useDataConsolidationStore
            .getState()
            .applyCommandHistoryConfigResult(cmdConfigRes.value, null)
        }
      } else if (!isAppLockedError(cmdConfigRes.reason)) {
        useDataConsolidationStore
          .getState()
          .applyCommandHistoryError(parseDataStoreErrorCode(cmdConfigRes.reason))
      }
    } finally {
      inFlightMigration = null
      useDataConsolidationStore.getState().endMigration(epoch)
    }
  })()

  inFlightMigration = run
  return run
}
