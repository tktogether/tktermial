//! M3 B5（M3b-2）会话右侧「监控」面板（挂载于 `SftpPanel` 右栏容器内）。
//!
//! 关键工程契约：
//! - 严格采用 `setTimeout` 串行受控轮询（上次 `await sampleMonitor` 完成后再排下次，绝不使用 `setInterval`）；
//! - 仅在 `visible && phase === 'ready' && sessionId !== null && !appLocked && !docHidden && !paused && !autoPaused` 时调度；
//! - 写入 store 前四重核验：`mountedRef && reqSeq === seq && activeSession === targetId && !appLocked && clearEpoch === capturedEpoch`；
//! - 静默吞掉 `app_locked`（绝不弹 toast、不计失败、不报 parse_error）；
//! - `busy` 跳过当前帧不覆盖既有指标；不可恢复错误（`unsupported_os`/`exec_rejected`/`output_limit`/`disconnected`）
//!   首次自动暂停；可恢复错误（`timeout`/`parse_error`）连续 3 次自动暂停；
//! - `baselinePending` 诚实展示「等待基准差值」（绝无虚假 `0%`）；网络异常仅影响网络卡不连坐 CPU；
//! - `diskUnavailable` 独立提示不影响其余指标；全部数值 `tabular-nums`，状态文字统一 `--green-text`。

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Pause, Play, RefreshCw } from 'lucide-react'
import { isAppLockedError } from '../appLock/api'
import { useAppLockStore } from '../appLock/appLockStore'
import {
  diskLevelClass,
  formatBytes,
  formatLoad,
  formatPercent,
  formatRate,
  sampleMonitor,
} from './api'
import { useMonitorStore } from './monitorStore'
import SparklineChart from './SparklineChart'
import {
  MONITOR_DEFAULT_INTERVAL_MS,
  MONITOR_FAILURE_PAUSE_THRESHOLD,
  MONITOR_INTERVAL_OPTIONS,
  RECOVERABLE_FAILURE_STATUSES,
  UNRECOVERABLE_MONITOR_STATUSES,
  type MonitorIntervalMs,
  type MonitorPanelPhase,
  type MonitorStatus,
} from './types'

export interface MonitorPanelProps {
  sessionId: number | null
  phase: MonitorPanelPhase
  /** 面板是否展开且处于监控 tab（默认 true；折叠/切 tab 时为 false 停止轮询）。 */
  visible?: boolean
  /** 关闭活动 pane（断开态提供可执行关闭入口）。 */
  onClosePane?: () => void
}

function getDocumentVisible(): boolean {
  if (typeof document === 'undefined') return true
  return !document.hidden && document.visibilityState !== 'hidden'
}

export default function MonitorPanel({
  sessionId,
  phase,
  visible = true,
  onClosePane,
}: MonitorPanelProps) {
  const { t } = useTranslation()
  const appLocked = useAppLockStore((state) => state.status?.locked === true)
  const latest = useMonitorStore((state) =>
    sessionId === null ? undefined : state.latestBySession[sessionId],
  )
  const history = useMonitorStore((state) =>
    sessionId === null ? undefined : state.historyBySession[sessionId],
  )

  const [intervalMs, setIntervalMs] = useState<MonitorIntervalMs>(MONITOR_DEFAULT_INTERVAL_MS)
  const [paused, setPaused] = useState(false)
  const [autoPaused, setAutoPaused] = useState(false)
  const [docVisible, setDocVisible] = useState<boolean>(getDocumentVisible)
  const [inFlight, setInFlight] = useState(false)
  const [consecutiveFailures, setConsecutiveFailures] = useState(0)
  const [lastError, setLastError] = useState<{
    sessionId: number | null
    status: MonitorStatus
    detail?: string
  } | null>(null)

  const mountedRef = useRef(true)
  const reqSeqRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeSessionRef = useRef<number | null>(sessionId)
  const inFlightRef = useRef(false)
  const consecutiveFailuresRef = useRef(0)
  const intervalMsRef = useRef<MonitorIntervalMs>(intervalMs)
  const pausedRef = useRef(paused)
  const autoPausedRef = useRef(autoPaused)
  const visibleRef = useRef(visible)
  const phaseRef = useRef(phase)
  const docVisibleRef = useRef(docVisible)
  const appLockedRef = useRef(appLocked)
  const prevAppLockedRef = useRef(appLocked)
  const prevSessionRef = useRef<number | null>(sessionId)
  const prevVisibleRef = useRef<boolean>(visible)

  const clearScheduledTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const cancelInFlight = useCallback(
    (updateState = true): void => {
      reqSeqRef.current += 1
      clearScheduledTimer()
      inFlightRef.current = false
      if (updateState && mountedRef.current) {
        setInFlight(false)
      }
    },
    [clearScheduledTimer],
  )

  // 同步最新引用供异步回调零陈旧读取。
  useEffect(() => {
    intervalMsRef.current = intervalMs
    pausedRef.current = paused
    autoPausedRef.current = autoPaused
    visibleRef.current = visible
    phaseRef.current = phase
    docVisibleRef.current = docVisible
    appLockedRef.current = appLocked
    activeSessionRef.current = sessionId
  }, [appLocked, autoPaused, docVisible, intervalMs, paused, phase, sessionId, visible])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelInFlight(false)
    }
  }, [cancelInFlight])

  // 监听文档可见性变化：切到后台立即停采、取消定时器并复位 inFlight（避免切回前台死锁）。
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onVisibility = (): void => {
      const nextVisible = getDocumentVisible()
      docVisibleRef.current = nextVisible
      setDocVisible(nextVisible)
      if (!nextVisible) {
        cancelInFlight(true)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [cancelInFlight])

  // 外部 visible prop 从 true → false 时同样丢弃在途并复位 inFlight，杜绝同构死锁。
  useEffect(() => {
    const wasVisible = prevVisibleRef.current
    prevVisibleRef.current = visible
    if (!visible && wasVisible) {
      cancelInFlight(true)
    }
  }, [cancelInFlight, visible])

  // 切换会话（如重连生成新 SessionId）时重置错误/自动暂停状态并丢弃旧在途响应。
  useEffect(() => {
    if (prevSessionRef.current === sessionId) return
    prevSessionRef.current = sessionId
    cancelInFlight(true)
    consecutiveFailuresRef.current = 0
    autoPausedRef.current = false
    // oxlint-disable-next-line react/set-state-in-effect -- 切换会话上下文需重置状态
    setConsecutiveFailures(0)
    setAutoPaused(false)
    setLastError(null)
  }, [cancelInFlight, sessionId])

  // 应用锁状态转换：锁定立即停采并清空；解锁若可见且未手动暂停则恢复自动采样。
  useEffect(() => {
    const wasLocked = prevAppLockedRef.current
    prevAppLockedRef.current = appLocked
    if (appLocked && !wasLocked) {
      cancelInFlight(true)
      consecutiveFailuresRef.current = 0
      // oxlint-disable-next-line react/set-state-in-effect -- 锁屏立即中止采样状态
      setConsecutiveFailures(0)
      setLastError(null)
      useMonitorStore.getState().clearAll()
    } else if (!appLocked && wasLocked) {
      if (!pausedRef.current && autoPausedRef.current) {
        autoPausedRef.current = false
        // oxlint-disable-next-line react/set-state-in-effect -- 解锁自动重建基准恢复
        setAutoPaused(false)
        setLastError(null)
        consecutiveFailuresRef.current = 0
        setConsecutiveFailures(0)
      }
    }
  }, [appLocked, cancelInFlight])

  const canScheduleNext = useCallback((): boolean => {
    return (
      mountedRef.current &&
      visibleRef.current &&
      phaseRef.current === 'ready' &&
      activeSessionRef.current !== null &&
      !appLockedRef.current &&
      useAppLockStore.getState().status?.locked !== true &&
      docVisibleRef.current &&
      !pausedRef.current &&
      !autoPausedRef.current
    )
  }, [])

  const runSampleRef = useRef<(isManual: boolean) => Promise<void>>(async () => {})

  const scheduleNext = useCallback((): void => {
    clearScheduledTimer()
    if (!canScheduleNext()) return
    const delay = intervalMsRef.current
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      void runSampleRef.current(false)
    }, delay)
  }, [canScheduleNext, clearScheduledTimer])

  const runSample = useCallback(
    async (isManual: boolean): Promise<void> => {
      const targetSessionId = activeSessionRef.current
      if (targetSessionId === null || phaseRef.current !== 'ready' || !visibleRef.current) return
      if (appLockedRef.current || useAppLockStore.getState().status?.locked === true) return
      if (!isManual && (!docVisibleRef.current || pausedRef.current || autoPausedRef.current)) return
      if (inFlightRef.current) return

      clearScheduledTimer()
      const seq = ++reqSeqRef.current
      const capturedEpoch = useMonitorStore.getState().clearEpoch
      inFlightRef.current = true
      setInFlight(true)

      const isStale = (): boolean =>
        !mountedRef.current ||
        reqSeqRef.current !== seq ||
        activeSessionRef.current !== targetSessionId ||
        useAppLockStore.getState().status?.locked === true ||
        useMonitorStore.getState().clearEpoch !== capturedEpoch

      let shouldContinue = true
      try {
        const dto = await sampleMonitor(targetSessionId)
        if (isStale()) {
          shouldContinue = false
          return
        }

        if (dto.status === 'busy') {
          // 跳过本帧，不覆盖既有指标、不计入失败计数。
          return
        }

        if (dto.status === 'ok') {
          const accepted = useMonitorStore.getState().pushSample(dto, capturedEpoch)
          if (!accepted) {
            shouldContinue = false
            return
          }
          consecutiveFailuresRef.current = 0
          setConsecutiveFailures(0)
          setLastError(null)
          return
        }

        // 非 ok 结构化状态：写入 store 供状态展示（disconnected/unsupported_os 等）。
        useMonitorStore.getState().pushSample(dto, capturedEpoch)
        setLastError({ sessionId: targetSessionId, status: dto.status, detail: dto.detail })

        if (UNRECOVERABLE_MONITOR_STATUSES.has(dto.status)) {
          autoPausedRef.current = true
          setAutoPaused(true)
          shouldContinue = false
          return
        }

        if (RECOVERABLE_FAILURE_STATUSES.has(dto.status)) {
          const nextFail = consecutiveFailuresRef.current + 1
          consecutiveFailuresRef.current = nextFail
          setConsecutiveFailures(nextFail)
          if (nextFail >= MONITOR_FAILURE_PAUSE_THRESHOLD) {
            autoPausedRef.current = true
            setAutoPaused(true)
            shouldContinue = false
          }
        }
      } catch (err) {
        if (isStale()) {
          shouldContinue = false
          return
        }
        // M3 B4 铁律：静默吞掉 app_locked，不弹错误 toast、不递增失败计数、不报 parse_error。
        if (isAppLockedError(err)) {
          shouldContinue = false
          return
        }
        const detail = err instanceof Error ? err.message : String(err)
        const nextFail = consecutiveFailuresRef.current + 1
        consecutiveFailuresRef.current = nextFail
        setConsecutiveFailures(nextFail)
        setLastError({ sessionId: targetSessionId, status: 'parse_error', detail })
        if (nextFail >= MONITOR_FAILURE_PAUSE_THRESHOLD) {
          autoPausedRef.current = true
          setAutoPaused(true)
          shouldContinue = false
        }
      } finally {
        if (reqSeqRef.current === seq) {
          inFlightRef.current = false
          if (mountedRef.current) setInFlight(false)
          if (shouldContinue && !isManual) {
            scheduleNext()
          } else if (shouldContinue && isManual && canScheduleNext()) {
            scheduleNext()
          }
        }
      }
    },
    [canScheduleNext, clearScheduledTimer, scheduleNext],
  )

  useEffect(() => {
    runSampleRef.current = runSample
  }, [runSample])

  // 主调度 effect：条件满足时立即采样（随后串行排下次），任意条件不满足立刻清定时器。
  useEffect(() => {
    if (!visible || phase !== 'ready' || sessionId === null || appLocked || !docVisible || paused || autoPaused) {
      clearScheduledTimer()
      return
    }
    if (inFlightRef.current) {
      return
    }
    // 立即发起首帧采样（之后在 finally 里串行排下次 setTimeout）。
    void runSample(false)
    return () => {
      clearScheduledTimer()
    }
  }, [appLocked, autoPaused, clearScheduledTimer, docVisible, intervalMs, paused, phase, runSample, sessionId, visible])

  const handleTogglePause = (): void => {
    if (autoPaused) {
      autoPausedRef.current = false
      pausedRef.current = false
      consecutiveFailuresRef.current = 0
      setAutoPaused(false)
      setPaused(false)
      setConsecutiveFailures(0)
      setLastError(null)
      return
    }
    setPaused((prev) => {
      const next = !prev
      pausedRef.current = next
      if (next) clearScheduledTimer()
      return next
    })
  }

  const handleRetry = (): void => {
    autoPausedRef.current = false
    pausedRef.current = false
    consecutiveFailuresRef.current = 0
    setAutoPaused(false)
    setPaused(false)
    setConsecutiveFailures(0)
    setLastError(null)
    void runSample(true)
  }

  const handleManualRefresh = (): void => {
    if (inFlightRef.current) return
    void runSample(true)
  }

  const handleIntervalChange = (next: MonitorIntervalMs): void => {
    intervalMsRef.current = next
    setIntervalMs(next)
  }

  const scopedError = lastError !== null && lastError.sessionId === sessionId ? lastError : null
  const lastErrorStatus = scopedError?.status ?? null
  const lastErrorDetail = scopedError?.detail

  if (phase === 'local') {
    return (
      <div className="sftp-panel-note" data-testid="monitor-panel-disabled">
        {t('monitor.panelLocalDisabled')}
      </div>
    )
  }

  if (phase === 'disconnected' || lastErrorStatus === 'disconnected' || latest?.status === 'disconnected') {
    return (
      <div className="sftp-panel-note sftp-panel-disconnected" data-testid="monitor-panel-disconnected">
        <span>{t('monitor.statusDisconnected')}</span>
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
      <div className="sftp-panel-note" data-testid="monitor-panel-pending">
        {t('monitor.panelPending')}
      </div>
    )
  }

  const activeStatus: MonitorStatus | null =
    lastErrorStatus ?? (latest && latest.status !== 'ok' ? latest.status : null)
  const historyPoints = history ?? []
  const cpuValues = historyPoints.map((p) => p.cpuPct)
  const memValues = historyPoints.map((p) => p.memPct)
  const rxValues = historyPoints.map((p) => p.rxBytesPerSec)
  const txValues = historyPoints.map((p) => p.txBytesPerSec)

  const okSample = latest && latest.status === 'ok' ? latest : undefined
  const cpu = okSample?.cpu
  const memory = okSample?.memory
  const load = okSample?.load
  const disks = okSample?.disks ?? []
  const network = okSample?.network
  const cpuBaselinePending = !cpu
  const netNotice =
    okSample && !network && okSample.netBaselineReason
      ? okSample.netBaselineReason === 'net_iface_changed'
        ? t('monitor.netIfaceChanged')
        : t('monitor.netBaselinePending')
      : undefined

  const renderStatusText = (): { label: string; tone: 'ok' | 'warn' | 'danger' | 'idle' } => {
    if (appLocked) return { label: t('monitor.statePaused'), tone: 'idle' }
    if (autoPaused) return { label: t('monitor.stateAutoPaused'), tone: 'danger' }
    if (paused) return { label: t('monitor.statePaused'), tone: 'idle' }
    if (!docVisible) return { label: t('monitor.stateHidden'), tone: 'idle' }
    if (activeStatus !== null) {
      if (UNRECOVERABLE_MONITOR_STATUSES.has(activeStatus)) {
        return { label: t('monitor.stateError'), tone: 'danger' }
      }
      return { label: t('monitor.stateRetrying'), tone: 'warn' }
    }
    if (inFlight && !okSample) return { label: t('monitor.stateSampling'), tone: 'warn' }
    if (okSample) return { label: t('monitor.stateLive'), tone: 'ok' }
    return { label: t('monitor.stateSampling'), tone: 'idle' }
  }

  const statusMeta = renderStatusText()

  const statusBannerMessage = (status: MonitorStatus): string => {
    switch (status) {
      case 'unsupported_os':
        return latest?.osLabel
          ? t('monitor.statusUnsupportedOsWithLabel', { os: latest.osLabel })
          : t('monitor.statusUnsupportedOs')
      case 'exec_rejected':
        return t('monitor.statusExecRejected')
      case 'timeout':
        return t('monitor.statusTimeout')
      case 'output_limit':
        return t('monitor.statusOutputLimit')
      case 'parse_error':
        return t('monitor.statusParseError')
      case 'disconnected':
        return t('monitor.statusDisconnected')
      default:
        return t('monitor.statusParseError')
    }
  }

  return (
    <div className="monitor-panel" data-testid="monitor-panel">
      {/* 控制工具条 */}
      <div className="monitor-toolbar">
        <div className="monitor-status">
          <span
            className={`monitor-status-dot tone-${statusMeta.tone}`}
            aria-hidden="true"
          />
          <span
            className={`monitor-status-text tone-${statusMeta.tone}`}
            data-testid="monitor-status-text"
          >
            {statusMeta.label}
          </span>
        </div>
        <div className="monitor-controls">
          <div className="monitor-interval-group" role="group" aria-label={t('monitor.intervalLabel')}>
            {MONITOR_INTERVAL_OPTIONS.map((ms) => (
              <button
                key={ms}
                type="button"
                className={`monitor-interval-btn${intervalMs === ms ? ' active' : ''}`}
                aria-pressed={intervalMs === ms}
                onClick={() => handleIntervalChange(ms)}
              >
                {ms / 1000}s
              </button>
            ))}
          </div>
          <button
            type="button"
            className="monitor-icon-btn"
            data-testid="monitor-pause-btn"
            aria-label={paused || autoPaused ? t('monitor.resume') : t('monitor.pause')}
            title={paused || autoPaused ? t('monitor.resume') : t('monitor.pause')}
            onClick={handleTogglePause}
          >
            {paused || autoPaused ? <Play size={14} strokeWidth={1.5} /> : <Pause size={14} strokeWidth={1.5} />}
          </button>
          <button
            type="button"
            className="monitor-icon-btn"
            data-testid="monitor-refresh-btn"
            aria-label={t('monitor.refresh')}
            title={t('monitor.refresh')}
            disabled={inFlight}
            onClick={handleManualRefresh}
          >
            <RefreshCw size={14} strokeWidth={1.5} className={inFlight ? 'monitor-spin' : undefined} />
          </button>
        </div>
      </div>

      <div className="monitor-scroll">
        {/* 状态/错误横幅 */}
        {activeStatus !== null && (
          <div
            className={`monitor-banner tone-${UNRECOVERABLE_MONITOR_STATUSES.has(activeStatus) || autoPaused ? 'danger' : 'warn'}`}
            role="alert"
            data-testid="monitor-error-banner"
            title={lastErrorDetail ?? latest?.detail}
          >
            <div className="monitor-banner-text">
              <span>{statusBannerMessage(activeStatus)}</span>
              {autoPaused && consecutiveFailures >= MONITOR_FAILURE_PAUSE_THRESHOLD && (
                <span className="monitor-banner-sub">
                  {t('monitor.autoPausedHint', { count: consecutiveFailures })}
                </span>
              )}
            </div>
            <button
              type="button"
              className="monitor-retry-btn"
              data-testid="monitor-retry-btn"
              onClick={handleRetry}
            >
              {t('monitor.retry')}
            </button>
          </div>
        )}

        {/* 总览指标卡 2x2 */}
        <div className="monitor-kpi-grid">
          <div className="monitor-kpi-card" data-testid="monitor-kpi-cpu">
            <span className="monitor-kpi-label">{t('monitor.cpuLabel')}</span>
            {cpuBaselinePending ? (
              <span className="monitor-kpi-pending" data-testid="monitor-cpu-pending">
                {okSample ? t('monitor.baselinePending') : '—'}
              </span>
            ) : (
              <>
                <span className="monitor-kpi-value">{formatPercent(cpu.totalPct)}</span>
                <span
                  className="monitor-kpi-sub"
                  title={t('monitor.cpuBreakdownNote')}
                >
                  {t('monitor.cpuSub', {
                    user: cpu.userPct.toFixed(1),
                    sys: cpu.sysPct.toFixed(1),
                    io: cpu.iowaitPct.toFixed(1),
                  })}
                </span>
              </>
            )}
          </div>

          <div className="monitor-kpi-card" data-testid="monitor-kpi-mem">
            <span className="monitor-kpi-label">{t('monitor.memoryLabel')}</span>
            {memory ? (
              <>
                <span className="monitor-kpi-value">{formatPercent(memory.usedPct)}</span>
                <span className="monitor-kpi-sub">
                  {formatBytes(memory.usedBytes)} / {formatBytes(memory.totalBytes)}
                </span>
              </>
            ) : (
              <span className="monitor-kpi-pending">—</span>
            )}
          </div>

          <div className="monitor-kpi-card" data-testid="monitor-kpi-load">
            <span className="monitor-kpi-label">{t('monitor.loadLabel')}</span>
            {load ? (
              <>
                <span className="monitor-kpi-value monitor-kpi-load-value">
                  {formatLoad(load.load1)}
                </span>
                <span className="monitor-kpi-sub">
                  {formatLoad(load.load5)} · {formatLoad(load.load15)}
                </span>
              </>
            ) : (
              <span className="monitor-kpi-pending">—</span>
            )}
          </div>

          <div className="monitor-kpi-card" data-testid="monitor-kpi-swap">
            <span className="monitor-kpi-label">{t('monitor.swapLabel')}</span>
            {memory ? (
              memory.swapTotalBytes > 0 ? (
                <>
                  <span className="monitor-kpi-value">
                    {formatPercent((memory.swapUsedBytes / memory.swapTotalBytes) * 100)}
                  </span>
                  <span className="monitor-kpi-sub">
                    {formatBytes(memory.swapUsedBytes)} / {formatBytes(memory.swapTotalBytes)}
                  </span>
                </>
              ) : (
                <span className="monitor-kpi-pending">{t('monitor.swapDisabled')}</span>
              )
            ) : (
              <span className="monitor-kpi-pending">—</span>
            )}
          </div>
        </div>

        {/* 3 组纯内联 SVG 趋势图 */}
        <div className="monitor-charts">
          <SparklineChart
            testId="monitor-chart-cpu"
            title={t('monitor.cpuChartTitle')}
            ariaLabel={t('monitor.cpuChartAria', {
              value: cpu ? formatPercent(cpu.totalPct) : t('monitor.baselinePending'),
            })}
            maxValue={100}
            maxLabel="100%"
            emptyText={okSample?.baselinePending ? t('monitor.baselinePending') : t('monitor.chartEmpty')}
            series={[
              {
                id: 'cpu',
                label: t('monitor.cpuSeries'),
                values: cpuValues,
                valueText: cpu ? formatPercent(cpu.totalPct) : t('monitor.pendingShort'),
                stroke: 'var(--accent)',
              },
            ]}
          />

          <SparklineChart
            testId="monitor-chart-mem"
            title={t('monitor.memoryChartTitle')}
            ariaLabel={t('monitor.memoryChartAria', {
              value: memory ? formatPercent(memory.usedPct) : '—',
            })}
            maxValue={100}
            maxLabel="100%"
            emptyText={t('monitor.chartEmpty')}
            series={[
              {
                id: 'mem',
                label: t('monitor.memorySeries'),
                values: memValues,
                valueText: memory ? formatPercent(memory.usedPct) : '—',
                stroke: 'var(--green)',
              },
            ]}
          />

          <SparklineChart
            testId="monitor-chart-net"
            title={t('monitor.netChartTitle')}
            ariaLabel={t('monitor.netChartAria', {
              rx: network ? formatRate(network.rxBytesPerSec) : t('monitor.pendingShort'),
              tx: network ? formatRate(network.txBytesPerSec) : t('monitor.pendingShort'),
            })}
            minMaxValue={1024}
            formatMaxLabel={formatRate}
            noticeText={netNotice}
            emptyText={t('monitor.chartEmpty')}
            series={[
              {
                id: 'rx',
                label: t('monitor.netRx'),
                values: rxValues,
                valueText: network ? formatRate(network.rxBytesPerSec) : t('monitor.pendingShort'),
                stroke: 'var(--green-text)',
              },
              {
                id: 'tx',
                label: t('monitor.netTx'),
                values: txValues,
                valueText: network ? formatRate(network.txBytesPerSec) : t('monitor.pendingShort'),
                stroke: 'var(--accent)',
              },
            ]}
          />

          {network && network.interfaces.length > 0 && (
            <div className="monitor-net-ifaces" data-testid="monitor-net-ifaces">
              {network.interfaces.map((iface) => (
                <div key={iface.name} className="monitor-net-iface-row">
                  <span className="monitor-net-iface-name" title={iface.name}>
                    {iface.name}
                  </span>
                  <span className="monitor-net-iface-rate rx">
                    ↓ {formatRate(iface.rxBytesPerSec)}
                  </span>
                  <span className="monitor-net-iface-rate tx">
                    ↑ {formatRate(iface.txBytesPerSec)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 磁盘挂载列表 */}
        <section className="monitor-section" data-testid="monitor-disks-section">
          <div className="monitor-section-head">
            <span className="monitor-section-title">{t('monitor.diskTitle')}</span>
            <span className="monitor-section-note" title={t('monitor.diskExt4Note')}>
              {t('monitor.diskNoteShort')}
            </span>
          </div>
          {okSample?.diskUnavailable ? (
            <div className="monitor-disk-unavailable" data-testid="monitor-disk-unavailable">
              {t('monitor.diskUnavailable')}
            </div>
          ) : disks.length === 0 ? (
            <div className="monitor-empty-hint">{t('monitor.diskEmpty')}</div>
          ) : (
            <ul className="monitor-disk-list">
              {disks.map((disk) => {
                const level = diskLevelClass(disk.usedPct)
                const pct = Number.isFinite(disk.usedPct)
                  ? Math.min(100, Math.max(0, disk.usedPct))
                  : 0
                return (
                  <li key={disk.mountPoint} className="monitor-disk-item">
                    <div className="monitor-disk-row">
                      <span className="monitor-disk-mount" title={`${disk.mountPoint} (${disk.filesystem})`}>
                        {disk.mountPoint}
                      </span>
                      <span className={`monitor-disk-pct level-${level}`}>
                        {formatPercent(disk.usedPct)}
                      </span>
                    </div>
                    <div
                      className="monitor-disk-bar"
                      role="progressbar"
                      aria-valuenow={Math.round(pct)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={t('monitor.diskProgressAria', {
                        mount: disk.mountPoint,
                        pct: formatPercent(disk.usedPct),
                      })}
                    >
                      <div
                        className={`monitor-disk-bar-fill level-${level}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <div className="monitor-disk-meta">
                      <span className="monitor-disk-fs" title={disk.filesystem}>
                        {disk.filesystem}
                      </span>
                      <span className="monitor-disk-bytes" title={t('monitor.diskExt4Note')}>
                        {formatBytes(disk.usedBytes)} / {formatBytes(disk.totalBytes)}
                      </span>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}
