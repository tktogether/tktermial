//! M2b 端口转发前端领域类型与格式化工具。
//!
//! - 规则持久化类型 `TunnelKind` / `TunnelRule` 复用 `connections/store`；
//! - 运行时快照与 `"tunnel://status"` 事件载荷与后端 `src-tauri/src/tunnels.rs`
//!   的 `camelCase` 字段一一对应。

import type { TunnelKind, TunnelRule } from '../connections/store'

export type { TunnelKind, TunnelRule }

/** 单一全局 Tauri 事件名（与后端 `TUNNEL_STATUS_EVENT` 一致）。 */
export const TUNNEL_STATUS_EVENT = 'tunnel://status'

/** 隧道运行时状态（snake_case）。 */
export type TunnelState = 'stopped' | 'connecting' | 'listening' | 'failed'

/** 稳定脱敏错误码（snake_case）。 */
export type TunnelErrorCode =
  | 'non_loopback_bind'
  | 'address_in_use'
  | 'permission_denied'
  | 'invalid_rule'
  | 'bind_failed'
  | 'server_denied'
  | 'session_closed'

/** 隧道状态快照与 `"tunnel://status"` 事件载荷（camelCase）。 */
export interface TunnelStatusSnapshot {
  sessionId: number
  /** 每会话单调递增版本号：用于丢弃旧 `tunnel_list` 响应或乱序事件。 */
  revision: number
  ruleId: string
  kind: TunnelKind
  state: TunnelState
  bindHost: string
  bindPort: number
  effectiveHost: string | null
  effectivePort: number | null
  targetHost: string
  targetPort: number
  enabled: boolean
  activeConnections: number
  errorCode: TunnelErrorCode | null
  errorMessage: string | null
}

/** 格式化地址:端口；裸 IPv6（含冒号且无方括号）自动包裹 `[...]`。 */
export function formatEndpoint(host: string, port: number): string {
  const trimmed = host.trim()
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]:${port}`
  }
  return `${trimmed}:${port}`
}

/** 将会话 ID 字符串解析为后端正安全整数 SessionId（失败返回 null）。 */
export function parseSessionId(raw: string | null | undefined): number | null {
  if (raw == null || raw === '') return null
  const num = Number(raw)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}
