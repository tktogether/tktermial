//! M2b 隧道规则前端校验（严格镜像 `core/src/model.rs::validate_tunnel_rules`
//! 与 `core/src/credential_target.rs::is_forbidden_target_char`）。
//!
//! 返回 i18n key 尾段（`tunnels.<key>`），便于表单与单测直接断言稳定键。

import type { TunnelRule } from './types'

/** 单台主机允许配置的隧道规则上限。 */
export const MAX_TUNNEL_RULES = 32

/** 主机字段（trim 后）Unicode/UTF-16 最大长度。 */
export const MAX_TUNNEL_HOST_CHARS = 255

/** 单条规则字段级校验错误键（对应 `tunnels.<key>`）。 */
export interface TunnelRuleErrors {
  bind_host?: string
  bind_port?: string
  target_host?: string
  target_port?: string
}

/** 整组规则校验结果。 */
export interface TunnelValidationResult {
  /** 规则集级错误键（超上限 / 重复 ID）。 */
  formError: string | null
  /** 按规则 id 索引的字段错误。 */
  byRuleId: Record<string, TunnelRuleErrors>
  /** 是否存在任意错误。 */
  hasErrors: boolean
}

/** 镜像 Rust `credential_target::is_forbidden_target_char`。 */
export function isForbiddenTargetChar(ch: string): boolean {
  const cp = ch.codePointAt(0)
  if (cp === undefined) return false
  return (
    // C0 / C1 控制字符
    (cp >= 0x0000 && cp <= 0x001f) ||
    (cp >= 0x007f && cp <= 0x009f) ||
    // Unicode 双向控制字符（Bidi）
    cp === 0x061c ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    // 零宽 / 不可见格式与填充字符
    cp === 0x00ad ||
    cp === 0x034f ||
    (cp >= 0x200b && cp <= 0x200d) ||
    cp === 0x2060 ||
    (cp >= 0x2061 && cp <= 0x2064) ||
    cp === 0x3164 ||
    cp === 0xfeff ||
    (cp >= 0xe0000 && cp <= 0xe007f)
  )
}

/** 是否包含任意禁用控制/Bidi/零宽字符。 */
function containsForbiddenChar(value: string): boolean {
  for (const ch of value) {
    if (isForbiddenTargetChar(ch)) return true
  }
  return false
}

/** 镜像 Rust `is_loopback_tunnel_host`（仅 ASCII 大小写不敏感 `localhost`）。 */
export function isLoopbackTunnelHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || /^[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]$/.test(host)
}

/** 校验主机字段并返回错误键（无错返回 null）。 */
export function validateTunnelHost(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed.length === 0) return 'errHostRequired'
  // Unicode 码点数与 UTF-16 码元数均不得超过 255（JS `.length` 即 UTF-16 码元数）。
  if (Array.from(trimmed).length > MAX_TUNNEL_HOST_CHARS || trimmed.length > MAX_TUNNEL_HOST_CHARS) {
    return 'errHostTooLong'
  }
  if (containsForbiddenChar(value)) return 'errHostForbiddenChar'
  if (/\s/.test(trimmed)) return 'errHostWhitespace'
  return null
}

function isValidPort(port: number, allowZero: boolean): boolean {
  if (!Number.isInteger(port)) return false
  return allowZero ? port >= 0 && port <= 65535 : port >= 1 && port <= 65535
}

/** 校验单条规则（不因 `enabled = false` 而放宽）。 */
export function validateTunnelRule(rule: TunnelRule): TunnelRuleErrors {
  const errors: TunnelRuleErrors = {}

  if (rule.kind === 'local') {
    const bindErr = validateTunnelHost(rule.bind_host)
    if (bindErr !== null) {
      errors.bind_host = bindErr
    } else if (!isLoopbackTunnelHost(rule.bind_host.trim())) {
      errors.bind_host = 'errLoopbackOnly'
    }
    if (!isValidPort(rule.bind_port, false)) {
      errors.bind_port = 'errPortRange'
    }
    const targetErr = validateTunnelHost(rule.target_host)
    if (targetErr !== null) {
      errors.target_host = targetErr
    }
    if (!isValidPort(rule.target_port, false)) {
      errors.target_port = 'errPortRange'
    }
  } else if (rule.kind === 'dynamic') {
    const bindErr = validateTunnelHost(rule.bind_host)
    if (bindErr !== null) {
      errors.bind_host = bindErr
    } else if (!isLoopbackTunnelHost(rule.bind_host.trim())) {
      errors.bind_host = 'errLoopbackOnly'
    }
    if (!isValidPort(rule.bind_port, false)) {
      errors.bind_port = 'errPortRange'
    }
    if (rule.target_host.length > 0) {
      errors.target_host = 'errDynamicTargetEmpty'
    }
    if (rule.target_port !== 0) {
      errors.target_port = 'errDynamicTargetPortZero'
    }
  } else {
    // remote
    const bindErr = validateTunnelHost(rule.bind_host)
    if (bindErr !== null) {
      errors.bind_host = bindErr
    }
    if (!isValidPort(rule.bind_port, true)) {
      errors.bind_port = 'errRemoteBindPortRange'
    }
    const targetErr = validateTunnelHost(rule.target_host)
    if (targetErr !== null) {
      errors.target_host = targetErr
    }
    if (!isValidPort(rule.target_port, false)) {
      errors.target_port = 'errPortRange'
    }
  }

  return errors
}

/** 校验整组隧道规则（上限 32、ID 唯一、逐条字段校验）。 */
export function validateTunnelRules(rules: TunnelRule[]): TunnelValidationResult {
  let formError: string | null = null
  const byRuleId: Record<string, TunnelRuleErrors> = {}

  if (rules.length > MAX_TUNNEL_RULES) {
    formError = 'errMaxRules'
  } else {
    const seen = new Set<string>()
    for (const rule of rules) {
      if (seen.has(rule.id)) {
        formError = 'errDuplicateRuleId'
        break
      }
      seen.add(rule.id)
    }
  }

  let hasRuleErrors = false
  for (const rule of rules) {
    const ruleErrors = validateTunnelRule(rule)
    if (Object.keys(ruleErrors).length > 0) {
      byRuleId[rule.id] = ruleErrors
      hasRuleErrors = true
    }
  }

  return {
    formError,
    byRuleId,
    hasErrors: formError !== null || hasRuleErrors,
  }
}

/** 将保存前的合法规则做 trim 归一化，dynamic 强保空目标与 0 端口。 */
export function normalizeTunnelRulesForSave(rules: TunnelRule[]): TunnelRule[] {
  return rules.map((rule) =>
    rule.kind === 'dynamic'
      ? {
          ...rule,
          bind_host: rule.bind_host.trim(),
          target_host: '',
          target_port: 0,
        }
      : {
          ...rule,
          bind_host: rule.bind_host.trim(),
          target_host: rule.target_host.trim(),
        },
  )
}
