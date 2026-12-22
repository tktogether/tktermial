//! M3 B3（M3a）前端 TOTP / 2FA IPC 封装与脱敏错误映射。
//!
//! 严禁把后端原始错误文本直接透传给用户（避免任何潜在秘密/URI 泄漏）；
//! 所有错误一律映射为本地化 `totp.err*` 文案键。

import { invoke } from '@tauri-apps/api/core'
import type { TotpInput, TotpPreviewResult, TotpUriMetadata } from './types'

export const TOTP_DEFAULT_ALGORITHM = 'sha1' as const
export const TOTP_DEFAULT_DIGITS = 6 as const
export const TOTP_DEFAULT_PERIOD = 30
export const TOTP_MIN_PERIOD = 15
export const TOTP_MAX_PERIOD = 120

/** 解析 `otpauth://totp/...` URI，仅返回非秘密元数据（不落盘）。 */
export async function parseTotpUri(uri: string): Promise<TotpUriMetadata> {
  return invoke<TotpUriMetadata>('totp_parse_uri', { uri })
}

/** 生成指定凭证的当前一次性 TOTP 预览码（仅显式点击触发，不自动轮询）。 */
export async function previewTotpCode(id: string): Promise<TotpPreviewResult> {
  return invoke<TotpPreviewResult>('totp_preview_code', { id })
}

/** 答复交互式 2FA 挑战（`responses = null` 表示主动取消）。 */
export async function respondTwoFactor(
  token: string,
  challengeId: number,
  responses: string[] | null,
  useSavedTotpIndex: number | null = null,
): Promise<void> {
  await invoke('session_two_factor_respond', {
    token,
    challengeId,
    responses,
    useSavedTotpIndex: useSavedTotpIndex ?? null,
  })
}

function errorText(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null) {
    const msg = (error as { message?: unknown }).message
    if (typeof msg === 'string') return msg
  }
  return ''
}

/** 后端固定错误短语 → i18n 文案键（绝不回显原始文本/秘密/URI）。 */
export function totpErrorMessageKey(error: unknown): string {
  const lower = errorText(error).toLowerCase()
  if (lower.includes('hotp_not_supported')) return 'totp.errHotpNotSupported'
  if (lower.includes('invalid otpauth uri')) return 'totp.errInvalidUri'
  if (lower.includes('totp secret is empty')) return 'totp.errEmptySecret'
  if (lower.includes('totp secret is not valid base32')) return 'totp.errInvalidBase32'
  if (lower.includes('totp secret is too short')) return 'totp.errSecretTooShort'
  if (lower.includes('totp secret is too long')) return 'totp.errSecretTooLong'
  if (lower.includes('unsupported totp algorithm')) return 'totp.errUnsupportedAlgorithm'
  if (lower.includes('totp digits must be 6 or 8')) return 'totp.errInvalidDigits'
  if (lower.includes('totp period must be between 15 and 120')) return 'totp.errInvalidPeriod'
  if (lower.includes('totp metadata is invalid')) return 'totp.errInvalidMetadata'
  if (lower.includes('credential_binding_missing:')) return 'totp.errPreviewBindingMissing'
  if (lower.includes('vault is locked') || lower.includes('vault locked')) return 'totp.errVaultLocked'
  if (lower.includes('totp is not configured')) return 'totp.errNotConfigured'
  if (lower.includes('credential') && lower.includes('not found')) return 'totp.errCredentialNotFound'
  return 'totp.errGeneric'
}

/** 表单提交前校验 TOTP 输入；返回 i18n key 或 null。 */
export function validateTotpInput(input: TotpInput): string | null {
  if (input.mode === 'keep' || input.mode === 'clear') return null
  if (input.mode === 'uri') {
    return input.uri.trim().length === 0 ? 'totp.errUriRequired' : null
  }
  if (input.secretB32.trim().length === 0) return 'totp.errEmptySecret'
  if (
    input.period !== undefined &&
    (!Number.isInteger(input.period) || input.period < TOTP_MIN_PERIOD || input.period > TOTP_MAX_PERIOD)
  ) {
    return 'totp.errInvalidPeriod'
  }
  return null
}

/** 归一化新建凭证时的 `totp` 载荷：`keep`/`clear` 一律省略。 */
export function normalizeTotpInputForAdd(input?: TotpInput): TotpInput | undefined {
  if (input === undefined || input.mode === 'keep' || input.mode === 'clear') return undefined
  if (input.mode === 'uri') {
    return { mode: 'uri', uri: input.uri.trim() }
  }
  const issuer = input.issuer?.trim()
  const account = input.account?.trim()
  return {
    mode: 'base32',
    secretB32: input.secretB32.trim(),
    ...(issuer ? { issuer } : {}),
    ...(account ? { account } : {}),
    algorithm: input.algorithm ?? TOTP_DEFAULT_ALGORITHM,
    digits: input.digits ?? TOTP_DEFAULT_DIGITS,
    period: input.period ?? TOTP_DEFAULT_PERIOD,
  }
}

/** 归一化更新凭证时的 `totp` 载荷：`keep` 一律省略。 */
export function normalizeTotpInputForUpdate(input?: TotpInput): TotpInput | undefined {
  if (input === undefined || input.mode === 'keep') return undefined
  if (input.mode === 'clear') return { mode: 'clear' }
  return normalizeTotpInputForAdd(input)
}

/** 依据非秘密元数据生成简短徽章文本（如 `TOTP 6位/30s`）。 */
export function formatTotpBadge(info: {
  totp_digits?: number | null
  totp_period?: number | null
}): string {
  const digits = info.totp_digits ?? TOTP_DEFAULT_DIGITS
  const period = info.totp_period ?? TOTP_DEFAULT_PERIOD
  return `TOTP ${digits}位/${period}s`
}
