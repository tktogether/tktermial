//! SFTP 文件栏外壳（M2a Task 6）：页签级单实例，随焦点 pane 切换上下文。
//!
//! - 挂载：SplitPane 在活动页签右侧挂一个实例（页签级，不是 pane 级）；
//!   `activePaneId` 由 SplitPane 从活动页签的活动 pane 传入，面板内部从
//!   workspace store 取该 pane 的远端上下文；
//! - 身份映射（Task 5/9/10/11 交接契约）：pane.bookmarkId（书签 uuid）→
//!   传输 store 的 hostId；pane.sessionId（后端 u64 的字符串形态）→ 数字
//!   sessionId。Number 解析失败视为无效会话（不进入文件浏览上下文）；
//! - 本机 pane（kind=Local）→ 面板禁用并显示提示，不渲染文件 UI（决策：
//!   本地终端用系统文件管理器）；
//! - Ctrl+Shift+F 全局开关（输入框聚焦时仍生效，与既有页签快捷键一致）；
//!   默认收起，折叠态只留右侧窄条按钮；
//! - 宽度拖拽 280-640px（pointer events + clamp），按父容器可用宽度为终端
//!   预留 480px 后夹取渲染宽度（窗口变宽后恢复期望宽度），
//!   `tk-sftppanel-width` 持久化用户期望宽度，默认 320；
//! - 内容区（Task 8/F1 Task 2；F5 Task 5b）：共享 SftpContent 以
//!   `layout="remote"` 挂远端单栏（无本地栏/内部拖拽；下载目标为设置/系统
//!   下载目录，不可用时提供“打开设置”入口）、冲突队列与传输队列；本机
//!   会话保持禁用提示；大窗口 popout 仍用缺省双栏；
//! - 弹出大窗口入口（F1 Task 2）：仅远端已建立会话可用，命令失败以应用内
//!   action-error 展示（i18n，不用原生弹窗）；窗口创建/聚焦由 Rust 负责；
//! - 主面板保留宽度拖拽/收起/键盘行为；弹出窗口只复用标题栏与内容。
//! - 视图上下文（F3 Task 1）：contextKey = `${tabId}:${activePaneId}`，
//!   传给内容区按页签+pane 隔离路径/排序/滚动；切换页签或活动 pane 由
//!   DualPane 重挂载并恢复各自上下文。

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import { Activity, ArrowLeftRight, ExternalLink, PanelRight } from 'lucide-react'
import { useWorkspace } from '../../stores/workspace'
import SftpContent, { type SftpContentPhase } from './SftpContent'
import type { ConflictHandler } from './transferApi'
import TunnelPanel from '../tunnels/TunnelPanel'
import { useTunnelStore } from '../tunnels/store'
import { parseSessionId } from '../tunnels/types'
import MonitorPanel from '../monitor/MonitorPanel'
import {
  PANEL_WIDTH_DEFAULT,
  PANEL_WIDTH_MIN,
  clampPanelWidth,
  maxPanelWidth,
  resolvePanelWidth,
} from './panelWidth'

/** 宽度持久化键（brief 固定）。 */
const WIDTH_STORAGE_KEY = 'tk-sftppanel-width'

/** 读取持久化宽度（无存档/非法值 → 默认；读写异常静默）。 */
function loadWidth(storage: Storage): number {
  try {
    const raw = storage.getItem(WIDTH_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return PANEL_WIDTH_DEFAULT
    return clampPanelWidth(Number(raw))
  } catch {
    return PANEL_WIDTH_DEFAULT
  }
}

/** 持久化宽度（写失败静默，会话内仍生效）。 */
function saveWidth(storage: Storage, width: number): void {
  try {
    storage.setItem(WIDTH_STORAGE_KEY, String(clampPanelWidth(width)))
  } catch {
    // 隐私模式等写入失败：本会话内仍然生效。
  }
}

/** Tauri 命令错误 → 文本（拒绝值为字符串，前端 Error 取 message）。 */
function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

export interface SftpPanelProps {
  /** 页签 id（页签级单实例的身份）。 */
  tabId: string
  /** 活动 pane id（焦点跟随：该 pane 决定远端会话与主机上下文）。 */
  activePaneId: string
  /** 关闭活动 pane（断开态提供可执行关闭入口；缺省时只显示提示）。 */
  onClosePane?: (tabId: string, paneId: string) => void
  /**
   * 测试/集成诊断缝：冲突处理器就绪时回调（生产不传）。用于在组件卸载
   * 后直接 await 处理器返回的 Promise，验证未决请求按 skip 收尾。
   */
  onConflictHandlerReady?: (handler: ConflictHandler) => void
  /**
   * 打开应用内设置（F5 Task 5b）：单栏下载目录不可用时的 “打开设置”
   * 入口由 App → SplitPane 透传；缺省不渲染该按钮。
   */
  onOpenSettings?: () => void
}

export default function SftpPanel({
  tabId,
  activePaneId,
  onClosePane,
  onConflictHandlerReady,
  onOpenSettings,
}: SftpPanelProps) {
  const { t } = useTranslation()
  // 面板上下文 = 活动 pane；store 后续落位（会话建立/断开）会触发重渲染。
  const pane = useWorkspace((state) => {
    const tab = state.tabs.find((current) => current.id === tabId)
    return tab?.panes.find((current) => current.id === activePaneId) ?? null
  })

  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'files' | 'tunnels' | 'monitor'>('files')
  const [width, setWidth] = useState(() => loadWidth(window.localStorage))
  // 父容器（`.split-shell`）可用宽度：首帧/未测量为 0（上限保持 640）。
  // 渲染宽度 = 期望宽度按可用宽度夹取；持久化仍存用户期望宽度。
  const [availableWidth, setAvailableWidth] = useState(0)
  const asideRef = useRef<HTMLElement>(null)
  const paneReady = pane !== null
  const isLocalPane = pane !== null && 'Local' in pane.kind
  const activeSessionId = pane === null ? null : parseSessionId(pane.sessionId)
  const tunnelSnapshots = useTunnelStore((state) =>
    isLocalPane || activeSessionId === null
      ? undefined
      : state.snapshotsBySession[activeSessionId],
  )
  // 不可用原因的可访问说明（M3：aria-label + aria-describedby，不只靠 title）。
  const popoutHintId = useId()
  const filesTabId = useId()
  const tunnelsTabId = useId()
  const monitorTabId = useId()
  const filesPanelId = useId()
  const tunnelsPanelId = useId()
  const monitorPanelId = useId()
  const filesTabRef = useRef<HTMLButtonElement>(null)
  const tunnelsTabRef = useRef<HTMLButtonElement>(null)
  const monitorTabRef = useRef<HTMLButtonElement>(null)
  // 弹出窗口命令失败（应用内 action-error；不使用原生弹窗）。
  const [popoutError, setPopoutError] = useState<{
    message: string
    detail?: string
  } | null>(null)

  // 宽度变化即写（单键小值；与侧栏宽度持久化同一模式）。
  useEffect(() => {
    saveWidth(window.localStorage, width)
  }, [width])

  // 父容器可用宽度跟随：首次布局测量 + ResizeObserver 跟随侧栏拖宽/收起
  // 与窗口 resize；卸载断开。父容器不可测（0）时保持 640 上限。
  useLayoutEffect(() => {
    if (!paneReady) return
    const parent = asideRef.current?.parentElement ?? null
    if (parent === null) return
    const measure = (): void => setAvailableWidth(parent.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [paneReady])

  // 切换活动 pane → 上一上下文的弹窗失败错误真正清空（切回也不复现）。
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- 活动 pane 切换需清空上一上下文错误
    setPopoutError(null)
  }, [activePaneId])

  // Ctrl+Shift+F / Ctrl+Shift+U / Ctrl+Shift+M 全局开关：输入框聚焦时仍生效（与页签快捷键同一纪律）；
  // 统一加 !altKey && !isComposing 守卫；覆盖层/对话框/应用锁遮蔽期间不接管。
  // Esc 在焦点位于隧道或监控面板内且无子覆盖层时折叠面板。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (
        document.querySelector('[role="alertdialog"], .overlay-backdrop, .app-lock-overlay') !==
        null
      ) {
        return
      }

      if (
        e.key === 'Escape' &&
        open &&
        !isLocalPane &&
        (mode === 'tunnels' || mode === 'monitor')
      ) {
        const active = document.activeElement
        if (asideRef.current !== null && active !== null && asideRef.current.contains(active)) {
          e.preventDefault()
          setOpen(false)
        }
        return
      }

      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey || e.isComposing) return
      const key = e.key.toLowerCase()
      if (key === 'f') {
        e.preventDefault()
        if (!open) {
          setMode('files')
          setOpen(true)
        } else if (mode !== 'files' && !isLocalPane) {
          setMode('files')
        } else {
          setOpen(false)
        }
      } else if (key === 'u' && !isLocalPane) {
        e.preventDefault()
        if (!open) {
          setMode('tunnels')
          setOpen(true)
        } else if (mode !== 'tunnels') {
          setMode('tunnels')
        } else {
          setOpen(false)
        }
      } else if (key === 'm' && !isLocalPane) {
        e.preventDefault()
        if (!open) {
          setMode('monitor')
          setOpen(true)
        } else if (mode !== 'monitor') {
          setMode('monitor')
        } else {
          setOpen(false)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isLocalPane, mode, open])

  // pane 尚不存在（页签关闭的瞬时态）：不渲染（hook 顺序保持不变）。
  if (pane === null) return null

  const local = 'Local' in pane.kind
  // 会话断开：陈旧远端文件列表不可继续显示为可用；给出关闭分屏这一可执行
  // 退出路径（重开由用户在台账/图签重新发起连接）。
  const disconnected = pane.status === 'disconnected'
  // Minor #3：复用顶部解析好的 activeSessionId（避免重复解析）。
  const sessionId = activeSessionId
  const hostId = pane.bookmarkId
  const title = t('sftp.panelTitle')
  const effectiveMode: 'files' | 'tunnels' | 'monitor' = local ? 'files' : mode
  const tunnelFailedCount =
    local || disconnected || tunnelSnapshots === undefined
      ? 0
      : tunnelSnapshots.filter((item) => item.state === 'failed').length
  const tunnelListeningCount =
    local || disconnected || tunnelSnapshots === undefined
      ? 0
      : tunnelSnapshots.filter((item) => item.state === 'listening').length
  const tunnelRailAriaLabel =
    tunnelFailedCount > 0
      ? `${t('tunnels.panelExpand')}（${t('tunnels.badgeFailed', { count: tunnelFailedCount })}）`
      : tunnelListeningCount > 0
        ? `${t('tunnels.panelExpand')}（${t('tunnels.badgeListening', { count: tunnelListeningCount })}）`
        : t('tunnels.panelExpand')
  // 视图上下文键：主窗按页签 + 活动 pane 隔离（同一会话切 pane 也不串用）。
  const contextKey = `${tabId}:${activePaneId}`
  // 与既有内容渲染条件一致（本机 > 断开 > 有效会话 > 未建立）。
  const phase: SftpContentPhase = local
    ? 'local'
    : disconnected
      ? 'disconnected'
      : sessionId !== null
        ? 'ready'
        : 'pending'
  // 弹出大窗口仅远端已建立会话可用（断开/协商中/本机/无效会话禁用）。
  const popoutAvailable = !local && !disconnected && pane.status === 'established' && sessionId !== null
  // 渲染宽度：按父容器可用宽度动态夹取；持久化保存的仍是用户期望宽度。
  const renderedWidth = resolvePanelWidth(width, availableWidth)
  const renderedMaxWidth = maxPanelWidth(availableWidth)

  /** 分隔条拖拽：向右变窄、向左变宽；以当前渲染宽度为基准（不是持久化
   * 期望宽度——小窗被压缩时两者不同），按当前可用上限夹取。 */
  const startResize = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = renderedWidth
    const move = (ev: PointerEvent): void => {
      setWidth(resolvePanelWidth(startWidth + (startX - ev.clientX), availableWidth))
    }
    const stop = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
  }

  /** 弹出当前会话大窗口：Rust 负责单实例（同会话聚焦/不同会话重建）。 */
  const requestPopout = (): void => {
    if (!popoutAvailable || sessionId === null) return
    setPopoutError(null)
    void invoke('sftp_popout_open', {
      sessionId,
      hostId,
      label: pane.title,
    }).catch((reason: unknown) => {
      const detail = errorText(reason)
      setPopoutError({
        message: t('sftp.popoutFailed', { reason: detail }),
        detail,
      })
    })
  }

  /** WAI-ARIA Tabs 键盘导航：ArrowLeft/ArrowRight 三项循环并移动焦点；Home/End 跳首尾。 */
  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    const order: ReadonlyArray<'files' | 'tunnels' | 'monitor'> = ['files', 'tunnels', 'monitor']
    const focusTab = (target: 'files' | 'tunnels' | 'monitor'): void => {
      if (target === 'files') filesTabRef.current?.focus()
      else if (target === 'tunnels') tunnelsTabRef.current?.focus()
      else monitorTabRef.current?.focus()
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      const idx = order.indexOf(effectiveMode)
      const delta = e.key === 'ArrowRight' ? 1 : -1
      const next = order[(idx + delta + order.length) % order.length]
      setMode(next)
      focusTab(next)
    } else if (e.key === 'Home') {
      e.preventDefault()
      setMode('files')
      focusTab('files')
    } else if (e.key === 'End') {
      e.preventDefault()
      setMode('monitor')
      focusTab('monitor')
    }
  }

  return (
    <aside
      ref={asideRef}
      className={`sftp-panel${open ? '' : ' collapsed'}`}
      data-testid="sftp-panel"
      data-open={open ? '1' : '0'}
      data-pane-id={activePaneId}
      data-session-id={sessionId === null ? '' : String(sessionId)}
      data-host-id={hostId ?? ''}
      aria-label={title}
      style={open ? { width: `${renderedWidth}px` } : undefined}
    >
      {open ? (
        <>
          {/* 1px --line 分隔条（9px 命中区，hover accent）。 */}
          <div
            className="sftp-panel-resizer"
            data-testid="sftp-panel-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('sftp.panelResize')}
            aria-valuemin={PANEL_WIDTH_MIN}
            aria-valuenow={renderedWidth}
            aria-valuemax={renderedMaxWidth}
            onPointerDown={startResize}
          />
          <div className="sftp-panel-inner">
            <div className={`sftp-panel-header${local ? '' : ' has-tabs'}`}>
              {local ? (
                <span className="sftp-panel-title">{title}</span>
              ) : (
                <div
                  className="sftp-panel-tabs"
                  role="tablist"
                  aria-label={t('tunnels.panelModeLabel')}
                  onKeyDown={handleTabKeyDown}
                >
                  <button
                    ref={filesTabRef}
                    id={filesTabId}
                    type="button"
                    role="tab"
                    tabIndex={effectiveMode === 'files' ? 0 : -1}
                    aria-selected={effectiveMode === 'files'}
                    aria-controls={filesPanelId}
                    className={`sftp-panel-tab${effectiveMode === 'files' ? ' active' : ''}`}
                    onClick={() => setMode('files')}
                  >
                    {title}
                  </button>
                  <button
                    ref={tunnelsTabRef}
                    id={tunnelsTabId}
                    type="button"
                    role="tab"
                    tabIndex={effectiveMode === 'tunnels' ? 0 : -1}
                    aria-selected={effectiveMode === 'tunnels'}
                    aria-controls={tunnelsPanelId}
                    className={`sftp-panel-tab${effectiveMode === 'tunnels' ? ' active' : ''}`}
                    onClick={() => setMode('tunnels')}
                  >
                    <span>{t('tunnels.panelTitle')}</span>
                    {tunnelFailedCount > 0 && (
                      <span
                        className="sftp-panel-tab-badge failed"
                        aria-hidden="true"
                      >
                        {tunnelFailedCount}
                      </span>
                    )}
                    {tunnelFailedCount === 0 && tunnelListeningCount > 0 && (
                      <span
                        className="sftp-panel-tab-badge listening"
                        aria-hidden="true"
                      >
                        {tunnelListeningCount}
                      </span>
                    )}
                  </button>
                  <button
                    ref={monitorTabRef}
                    id={monitorTabId}
                    type="button"
                    role="tab"
                    tabIndex={effectiveMode === 'monitor' ? 0 : -1}
                    aria-selected={effectiveMode === 'monitor'}
                    aria-controls={monitorPanelId}
                    className={`sftp-panel-tab${effectiveMode === 'monitor' ? ' active' : ''}`}
                    onClick={() => setMode('monitor')}
                  >
                    {t('monitor.panelTitle')}
                  </button>
                </div>
              )}
              <span className="sftp-panel-host" title={pane.hostPort}>
                {pane.title}
              </span>
              {effectiveMode === 'files' && (
                <>
                  <button
                    type="button"
                    className="sftp-panel-collapse"
                    aria-label={
                      popoutAvailable
                        ? t('sftp.popoutOpen')
                        : t('sftp.popoutUnavailableLabel')
                    }
                    title={
                      popoutAvailable ? t('sftp.popoutOpen') : t('sftp.popoutUnavailable')
                    }
                    aria-describedby={popoutAvailable ? undefined : popoutHintId}
                    disabled={!popoutAvailable}
                    onClick={requestPopout}
                  >
                    <ExternalLink size={14} strokeWidth={1.5} />
                  </button>
                  {!popoutAvailable && (
                    <span
                      id={popoutHintId}
                      className="visually-hidden"
                      data-testid="sftp-popout-unavailable-hint"
                    >
                      {t('sftp.popoutUnavailableHint')}
                    </span>
                  )}
                </>
              )}
              <button
                type="button"
                className="sftp-panel-collapse"
                aria-label={
                  effectiveMode === 'tunnels'
                    ? t('tunnels.panelCollapse')
                    : effectiveMode === 'monitor'
                      ? t('monitor.panelCollapse')
                      : t('sftp.panelCollapse')
                }
                title={
                  effectiveMode === 'tunnels'
                    ? t('tunnels.panelCollapse')
                    : effectiveMode === 'monitor'
                      ? t('monitor.panelCollapse')
                      : t('sftp.panelCollapse')
                }
                onClick={() => setOpen(false)}
              >
                <PanelRight size={14} strokeWidth={1.5} />
              </button>
            </div>
            {effectiveMode === 'files' ? (
              <div
                className="sftp-panel-tabpanel"
                role={local ? undefined : 'tabpanel'}
                id={local ? undefined : filesPanelId}
                aria-labelledby={local ? undefined : filesTabId}
              >
                {popoutError !== null && (
                  <div
                    className="sftp-panel-error"
                    data-testid="sftp-popout-error"
                    role="alert"
                    title={popoutError.detail}
                  >
                    {popoutError.message}
                  </div>
                )}
                <SftpContent
                  contextKey={contextKey}
                  hostId={hostId}
                  sessionId={sessionId}
                  phase={phase}
                  disconnectDetail={pane.failure?.detail ?? undefined}
                  layout="remote"
                  onOpenSettings={onOpenSettings}
                  onClosePane={
                    onClosePane === undefined
                      ? undefined
                      : () => onClosePane(tabId, activePaneId)
                  }
                  onConflictHandlerReady={onConflictHandlerReady}
                />
              </div>
            ) : effectiveMode === 'tunnels' ? (
              <div
                className="sftp-panel-tabpanel"
                role="tabpanel"
                id={tunnelsPanelId}
                aria-labelledby={tunnelsTabId}
              >
                <TunnelPanel
                  sessionId={sessionId}
                  phase={phase}
                  onClosePane={
                    onClosePane === undefined
                      ? undefined
                      : () => onClosePane(tabId, activePaneId)
                  }
                />
              </div>
            ) : (
              <div
                className="sftp-panel-tabpanel"
                role="tabpanel"
                id={monitorPanelId}
                aria-labelledby={monitorTabId}
              >
                <MonitorPanel
                  sessionId={sessionId}
                  phase={phase}
                  visible={open && effectiveMode === 'monitor'}
                  onClosePane={
                    onClosePane === undefined
                      ? undefined
                      : () => onClosePane(tabId, activePaneId)
                  }
                />
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="sftp-panel-rail-group">
          <button
            type="button"
            className="sftp-panel-rail"
            aria-label={t('sftp.panelExpand')}
            title={`${t('sftp.panelExpand')}（Ctrl+Shift+F）`}
            onClick={() => {
              setMode('files')
              setOpen(true)
            }}
          >
            <PanelRight size={16} strokeWidth={1.5} />
          </button>
          {!local && (
            <>
              <button
                type="button"
                className="sftp-panel-rail"
                data-testid="tunnel-panel-rail-btn"
                aria-label={tunnelRailAriaLabel}
                title={`${t('tunnels.panelExpand')}（Ctrl+Shift+U）`}
                onClick={() => {
                  setMode('tunnels')
                  setOpen(true)
                }}
              >
                <ArrowLeftRight size={16} strokeWidth={1.5} />
                {tunnelFailedCount > 0 ? (
                  <span
                    className="sftp-panel-rail-badge failed"
                    data-testid="tunnel-rail-badge"
                    aria-hidden="true"
                  >
                    {tunnelFailedCount}
                  </span>
                ) : tunnelListeningCount > 0 ? (
                  <span
                    className="sftp-panel-rail-badge listening"
                    data-testid="tunnel-rail-badge"
                    aria-hidden="true"
                  >
                    {tunnelListeningCount}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                className="sftp-panel-rail"
                data-testid="monitor-panel-rail-btn"
                aria-label={t('monitor.panelExpand')}
                title={`${t('monitor.panelExpand')}（Ctrl+Shift+M）`}
                onClick={() => {
                  setMode('monitor')
                  setOpen(true)
                }}
              >
                <Activity size={16} strokeWidth={1.5} />
              </button>
            </>
          )}
        </div>
      )}
    </aside>
  )
}