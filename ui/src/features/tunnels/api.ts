//! M2b 端口转发 IPC 与事件订阅封装（后端命令唯一入口）。

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { TUNNEL_STATUS_EVENT, type TunnelStatusSnapshot } from './types'

/** 查询指定 SSH 会话的当前全部隧道规则状态快照。 */
export async function listTunnels(sessionId: number): Promise<TunnelStatusSnapshot[]> {
  return invoke<TunnelStatusSnapshot[]>('tunnel_list', { sessionId })
}

/** 重启（或重新启动已停止/失败的）单条隧道规则。 */
export async function restartTunnel(sessionId: number, ruleId: string): Promise<void> {
  await invoke('tunnel_restart', { sessionId, ruleId })
}

/** 幂等停止单条隧道规则（仅影响当前会话，不改写主机配置）。 */
export async function stopTunnel(sessionId: number, ruleId: string): Promise<void> {
  await invoke('tunnel_stop', { sessionId, ruleId })
}

/** 订阅全局 `"tunnel://status"` 状态事件。 */
export async function subscribeTunnelStatus(
  handler: (snapshot: TunnelStatusSnapshot) => void,
): Promise<UnlistenFn> {
  return listen<TunnelStatusSnapshot>(TUNNEL_STATUS_EVENT, (event) => {
    handler(event.payload)
  })
}
