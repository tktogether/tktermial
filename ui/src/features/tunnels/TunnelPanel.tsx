//! M2b 会话右侧「隧道」运行时状态面板（挂载于 `SftpPanel` 右栏容器内）。
//!
//! - 展示当前活动 SSH 会话每条规则的实时状态、实际绑定地址/端口（`effectiveHost` /
//!   `effectivePort`，IPv6 格式化为 `[::1]:port`，远程 `bindPort=0` 标注服务器分配）、
//!   目标地址、活跃连接数及脱敏失败原因；
//! - 支持单条 **重启** / **停止**（操作中禁用防重入，错误通过 `role="alert"` 展示）；
//! - 遵循 R2：提示规则修改请编辑主机，下次重连生效；停止仅作用于当前会话；
//! - 本机/断开/未建立态绝不渲染陈旧「监听中」状态。

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RefreshCw, Square } from 'lucide-react'
import { useTunnelStore } from './store'
import {
  formatEndpoint,
  type TunnelErrorCode,
  type TunnelKind,
  type TunnelState,
  type TunnelStatusSnapshot,
} from './types'

export type TunnelPanelPhase = 'local' | 'disconnected' | 'pending' | 'ready'

export interface TunnelPanelProps {
  sessionId: number | null
  phase: TunnelPanelPhase
  onClosePane?: () => void
}

const ERROR_CODE_KEY: Record<TunnelErrorCode, string> = {
  non_loopback_bind: 'tunnels.errorNonLoopbackBind',
  address_in_use: 'tunnels.errorAddressInUse',
  permission_denied: 'tunnels.errorPermissionDenied',
  invalid_rule: 'tunnels.errorInvalidRule',
  bind_failed: 'tunnels.errorBindFailed',
  server_denied: 'tunnels.errorServerDenied',
  session_closed: 'tunnels.errorSessionClosed',
}

const STATE_KEY: Record<TunnelState, string> = {
  listening: 'tunnels.stateListening',
  connecting: 'tunnels.stateConnecting',
  failed: 'tunnels.stateFailed',
  stopped: 'tunnels.stateStopped',
}

const KIND_KEY: Record<TunnelKind, string> = {
  local: 'tunnels.kindLocal',
  remote: 'tunnels.kindRemote',
  dynamic: 'tunnels.kindDynamic',
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function formatHost(host: string): string {
  const trimmed = host.trim()
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`
  }
  return trimmed
}

export default function TunnelPanel({ sessionId, phase, onClosePane }: TunnelPanelProps) {
  const { t } = useTranslation()
  const snapshots = useTunnelStore((state) =>
    sessionId === null ? undefined : state.snapshotsBySession[sessionId],
  )
  const loading = useTunnelStore((state) =>
    sessionId === null ? false : (state.loadingBySession[sessionId] ?? false),
  )
  const loadError = useTunnelStore((state) =>
    sessionId === null ? null : (state.loadErrorBySession[sessionId] ?? null),
  )

  const [busyRuleId, setBusyRuleId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)

  // Important #4：跨会话/卸载保护——在途 restart/stop resolve 或 reject 时
  // 若已切换会话或组件卸载，绝不写入新会话的提示/错误/busy 状态。
  const mountedRef = useRef(true)
  const opSeqRef = useRef(0)
  const activeSessionRef = useRef<number | null>(sessionId)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      opSeqRef.current += 1
    }
  }, [])

  // 切换会话或打开就绪态面板时主动拉取一次（store 通过 revision 防旧响应回滚）。
  useEffect(() => {
    activeSessionRef.current = sessionId
    opSeqRef.current += 1
    // oxlint-disable-next-line react/set-state-in-effect -- 切换会话上下文时清理上个会话的操作提示
    setActionError(null)
    setStatusNotice(null)
    setBusyRuleId(null)
    if (phase === 'ready' && sessionId !== null) {
      void useTunnelStore.getState().fetchSession(sessionId)
    }
  }, [phase, sessionId])

  if (phase === 'local') {
    return (
      <div className="sftp-panel-note" data-testid="tunnel-panel-disabled">
        {t('tunnels.panelLocalDisabled')}
      </div>
    )
  }

  if (phase === 'disconnected') {
    return (
      <div className="sftp-panel-note sftp-panel-disconnected" data-testid="tunnel-panel-disconnected">
        <span>{t('tunnels.panelDisconnected')}</span>
        {onClosePane !== undefined && (
          <button type="button" className="btn sftp-close-pane" onClick={onClosePane}>
            {t('session.closePane')}
          </button>
        )}
      </div>
    )
  }

  if (phase === 'pending' || sessionId === null) {
    return (
      <div className="sftp-panel-note" data-testid="tunnel-panel-pending">
        {t('tunnels.panelPending')}
      </div>
    )
  }

  const rules = snapshots ?? []

  const handleRestart = async (snap: TunnelStatusSnapshot): Promise<void> => {
    if (busyRuleId !== null) return
    const targetSessionId = sessionId
    const token = ++opSeqRef.current
    const isStale = (): boolean =>
      !mountedRef.current ||
      opSeqRef.current !== token ||
      activeSessionRef.current !== targetSessionId

    setBusyRuleId(snap.ruleId)
    setActionError(null)
    setStatusNotice(null)
    try {
      await useTunnelStore.getState().restartRule(targetSessionId, snap.ruleId)
      if (!isStale()) setStatusNotice(t('tunnels.actionRestarted'))
    } catch (reason) {
      if (!isStale()) {
        setActionError(t('tunnels.actionFailed', { reason: errorText(reason) }))
      }
    } finally {
      if (!isStale()) setBusyRuleId(null)
    }
  }

  const handleStop = async (snap: TunnelStatusSnapshot): Promise<void> => {
    if (busyRuleId !== null || snap.state === 'stopped') return
    const targetSessionId = sessionId
    const token = ++opSeqRef.current
    const isStale = (): boolean =>
      !mountedRef.current ||
      opSeqRef.current !== token ||
      activeSessionRef.current !== targetSessionId

    setBusyRuleId(snap.ruleId)
    setActionError(null)
    setStatusNotice(null)
    try {
      await useTunnelStore.getState().stopRule(targetSessionId, snap.ruleId)
      if (!isStale()) setStatusNotice(t('tunnels.actionStopped'))
    } catch (reason) {
      if (!isStale()) {
        setActionError(t('tunnels.actionFailed', { reason: errorText(reason) }))
      }
    } finally {
      if (!isStale()) setBusyRuleId(null)
    }
  }

  return (
    <div className="tunnel-panel" data-testid="tunnel-panel">
      <div className="tunnel-panel-hint">{t('tunnels.panelNextConnectHint')}</div>

      {loadError !== null && (
        <div className="tunnel-panel-error" role="alert">
          <span>{t('tunnels.loadFailed', { reason: loadError })}</span>
          <button
            type="button"
            className="tunnel-inline-btn"
            onClick={() => void useTunnelStore.getState().fetchSession(sessionId)}
          >
            {t('tunnels.retry')}
          </button>
        </div>
      )}

      {actionError !== null && (
        <div className="tunnel-panel-error" role="alert" data-testid="tunnel-action-error">
          {actionError}
        </div>
      )}

      {statusNotice !== null && (
        <div className="visually-hidden" aria-live="polite">
          {statusNotice}
        </div>
      )}

      {loading && rules.length === 0 ? (
        <div className="sftp-panel-note">{t('tunnels.loading')}</div>
      ) : loadError === null && rules.length === 0 ? (
        <div className="sftp-panel-note" data-testid="tunnel-panel-empty">
          {t('tunnels.empty')}
        </div>
      ) : rules.length === 0 ? null : (
        <ul className="tunnel-list" aria-label={t('tunnels.listLabel')}>
          {rules.map((snap) => {
            const boundHost = snap.effectiveHost ?? snap.bindHost
            const boundPort = snap.effectivePort ?? snap.bindPort
            const isPendingServerAssigned =
              snap.kind === 'remote' && snap.bindPort === 0 && snap.effectivePort === null
            const isServerAssigned =
              snap.kind === 'remote' && snap.bindPort === 0 && snap.effectivePort !== null
            const boundDisplay = isPendingServerAssigned
              ? formatHost(boundHost)
              : formatEndpoint(boundHost, boundPort)
            const isBusy = busyRuleId === snap.ruleId
            const failureText =
              snap.errorCode !== null
                ? t(ERROR_CODE_KEY[snap.errorCode])
                : snap.errorMessage
            const showFailure = snap.state === 'failed' || failureText !== null

            return (
              <li
                key={snap.ruleId}
                className={`tunnel-item tunnel-state-${snap.state}`}
                data-testid={`tunnel-item-${snap.ruleId}`}
              >
                <div className="tunnel-item-head">
                  <span className="tunnel-kind-badge">{t(KIND_KEY[snap.kind])}</span>
                  <span className={`tunnel-state-badge state-${snap.state}`}>
                    <span className="tunnel-state-dot" aria-hidden="true" />
                    {t(STATE_KEY[snap.state])}
                  </span>
                  <span className="tunnel-conn-count">
                    {t('tunnels.activeConnections', { count: snap.activeConnections })}
                  </span>
                </div>

                <div className="tunnel-item-addrs">
                  <div className="tunnel-addr-line">
                    <span className="tunnel-addr-value">{boundDisplay}</span>
                    {isServerAssigned && (
                      <span className="tunnel-assigned-tag">{t('tunnels.serverAssigned')}</span>
                    )}
                    {isPendingServerAssigned && (
                      <span className="tunnel-assigned-tag">
                        {t('tunnels.pendingServerAssigned')}
                      </span>
                    )}
                  </div>
                  <div className="tunnel-addr-line tunnel-addr-target">
                    {snap.kind === 'dynamic'
                      ? t('tunnels.dynamicTargetLabel')
                      : `→ ${formatEndpoint(snap.targetHost, snap.targetPort)}`}
                  </div>
                </div>

                {showFailure && failureText !== null && (
                  <div
                    className="tunnel-item-error"
                    role="alert"
                    title={snap.errorMessage ?? undefined}
                  >
                    {failureText}
                  </div>
                )}

                <div className="tunnel-item-actions">
                  <button
                    type="button"
                    className="tunnel-action-btn"
                    disabled={busyRuleId !== null}
                    aria-busy={isBusy || undefined}
                    onClick={() => void handleRestart(snap)}
                  >
                    <RefreshCw size={12} strokeWidth={1.5} aria-hidden="true" />
                    {isBusy ? t('tunnels.busy') : t('tunnels.restart')}
                  </button>
                  <button
                    type="button"
                    className="tunnel-action-btn"
                    disabled={busyRuleId !== null || snap.state === 'stopped'}
                    title={t('tunnels.stopHint')}
                    onClick={() => void handleStop(snap)}
                  >
                    <Square size={12} strokeWidth={1.5} aria-hidden="true" />
                    {t('tunnels.stop')}
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
