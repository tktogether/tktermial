//! M3 B3（M3a）前端 TOTP 与交互式 2FA 领域类型（与后端 serde 契约一一对应）。
//!
//! 秘密纪律：
//! - `CredentialSummary` / `TotpUriMetadata` 绝不包含共享秘密；
//! - `TotpInput` 仅一次性上行提交至后端，禁止在前端日志/快照中回显或持久化。

/** TOTP 哈希算法（RFC 6238；与后端 `TotpAlgorithm` 小写 serde 一致）。 */
export type TotpAlgorithm = 'sha1' | 'sha256' | 'sha512'

/** TOTP 位数（RFC 4226 / RFC 6238）。 */
export type TotpDigits = 6 | 8

/**
 * 上行 TOTP 变更载荷（与后端 `store_commands::TotpInput` 一一对应）。
 * - `credentials_add` 中 `keep` / `clear` 应省略（UI 传 `undefined`）；
 * - `credentials_update` 缺省按 `keep` 处理。
 */
export type TotpInput =
  | { mode: 'keep' }
  | { mode: 'clear' }
  | { mode: 'uri'; uri: string }
  | {
      mode: 'base32'
      secretB32: string
      issuer?: string
      account?: string
      algorithm?: TotpAlgorithm
      digits?: TotpDigits
      period?: number
    }

/** `totp_parse_uri` 返回的非秘密元数据（camelCase；绝不含 secret）。 */
export interface TotpUriMetadata {
  issuer: string | null
  account: string | null
  algorithm: TotpAlgorithm
  digits: number
  period: number
  bitLength: number
  weakSecretWarning: boolean
}

/** `totp_preview_code` 返回的一次性预览结果（camelCase）。 */
export interface TotpPreviewResult {
  code: string
  remainingSeconds: number
  period: number
  algorithm: TotpAlgorithm
  digits: number
  bindingWarning: boolean
}

/** 服务端 `keyboard-interactive` 提示分类（与后端 `KbdPromptKind` 一致）。 */
export type KbdPromptKind = 'password' | 'otp' | 'unknown'

/** `session://2fa/{token}` 事件的单条提示项（后端已清洗/截断）。 */
export interface TwoFactorPromptItem {
  index: number
  prompt: string
  echo: boolean
  kind: KbdPromptKind
}

/** `session://2fa/{token}` 事件载荷（camelCase；零秘密）。 */
export interface TwoFactorPromptPayload {
  token: string
  challengeId: number
  host: string
  port: number
  name: string
  instructions: string
  prompts: TwoFactorPromptItem[]
  hasSavedTotp: boolean
  allowSavedTotpSlots: number[]
  autoAttemptFailed: boolean
  timeoutSecs: number
}

/** 2FA 挑战答复回调（`responses: null` 表示取消）。 */
export type TwoFactorResponder = (
  responses: string[] | null,
  useSavedTotpIndex?: number | null,
) => void
