//! 当前会话弹出窗口（F1 Task 2）：固定标签 `sftp-popout` 的独立系统窗口。
//!
//! - 由 Rust 命令 `sftp_popout_open` 创建（无边框 1200×800、最小 720×480、
//!   dragDrop 关闭）；启动上下文经 initialization_script 注入，App 顶层
//!   路由到本组件，不加载主工作区/Vault 覆盖层；
//! - 系统资源管理器拖入（F5 Task 3）：本窗口构建调用
//!   `disable_drag_drop_handler()`，不接收 Tauri 拖放事件，因此 popout
//!   不支持 OS 拖入（内部跨栏拖拽为 Pointer Events，仍可用）；主窗口
//!   `dragDropEnabled: true`。该限制记录在 F5 Task 3 报告与计划中。
//! - 独立标题栏：`data-tauri-drag-region` 拖拽区 + 文件标识 + 主机/会话名
//!   + 最小化/最大化/关闭（复用 windowControls，不显示凭证）；
//! - 内容复用 SftpContent（双栏 + 冲突队列 + 按当前主机过滤的传输队列）；
//! - 视图上下文（F3 Task 1/4）：独立 key `popout:${sessionId}`，不继承主
//!   窗口路径/排序/滚动；本窗口关闭会销毁 JS 上下文，故挂载时从
//!   localStorage `tk-sftp-popout-view` 恢复同 key 快照（路径/排序/滚动），
//!   之后的更新由 store 自动写回；以新会话重开即新 key，不继承旧上下文；
//!   跨应用重启的旧批次由主窗启动清理，本窗口不清理；滚动写盘节流，窗口
//!   pagehide/卸载前 flush；
//! - 挂载时订阅传输进度/完成事件、登记 hostId→sessionId、reconcile 后端
//!   快照；`session://closed/{id}` 只显示断开态与关闭窗口入口，不自动重连
//!   （重连由主窗口负责，重新弹出由用户再次触发）；
//! - 两窗口前端 store 独立：关闭本窗口不回写主窗口状态（跨窗口实时同步
//!   留给 F3 全局总览；本任务只保证后端传输服务为权威）。

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { listen } from '@tauri-apps/api/event'
import { Maximize2, Minus, Minimize2, X } from 'lucide-react'
import SftpContent from './SftpContent'
import type { SftpPopoutContext } from './popoutQuery'
import { hydratePopoutViewContext, flushPopoutViewPersistence } from './sftpViewContext'
import { notifyTransferSessionClosed, registerTransferHostSession } from './transferSession'
import { useTransferStore } from './transferStore'
import { useTransferHistoryStore } from './transferHistory'
import { useTransferEvents } from './useTransferEvents'
import {
  closeWindow,
  minimizeWindow,
  toggleMaximizeWindow,
  useWindowMaximized,
} from '../../platform/windowControls'
import { useRestoreRepaint } from '../../platform/terminalRestore'
import type { SessionFailure } from '../terminal/session'
import AppLockOverlay from '../appLock/AppLockOverlay'
import { APP_LOCK_CHANGED_EVENT, isAppLockStatusDto, type AppLockStatusDto } from '../appLock/api'
import { installAppLockActivityReporter, useAppLockStore } from '../appLock/appLockStore'

/** 弹出窗口不接收 Tauri 拖放事件：仅对含 `Files` 的 HTML5 拖放阻止默认
 * 导航（避免把 WebView 导航到 file://），不拦截文本/URL 拖放；F5 R2，
 * Task 6 验证。 */
function usePopoutDropGuard(): void {
  useEffect(() => {
    const preventFileDrop = (event: DragEvent): void => {
      const types = event.dataTransfer?.types
      if (types === undefined) return
      if (!Array.from(types as ArrayLike<string>).includes('Files')) return
      event.preventDefault()
    }
    window.addEventListener('dragover', preventFileDrop)
    window.addEventListener('drop', preventFileDrop)
    return () => {
      window.removeEventListener('dragover', preventFileDrop)
      window.removeEventListener('drop', preventFileDrop)
    }
  }, [])
}

export interface SftpPopoutProps {
  /** App 顶层解析出的合法启动上下文。 */
  context: SftpPopoutContext
}

/** 弹出窗口标题栏（合法弹窗与非法参数错误态共用；label 缺省只显示标识）。 */
function PopoutHeader({ label }: { label?: string }) {
  const { t } = useTranslation()
  const maximized = useWindowMaximized()
  return (
    <header className="app-header popout-header" data-tauri-drag-region>
      <span className="product" data-tauri-drag-region>
        {t('sftp.panelTitle')}
      </span>
      {label !== undefined && (
        <span className="meta popout-label" data-tauri-drag-region title={label}>
          {label}
        </span>
      )}
      <span className="titlebar-drag" data-tauri-drag-region />
      <div className="header-actions">
        <div className="window-controls">
          <button
            type="button"
            className="win-btn"
            aria-label={t('app.windowMinimize')}
            title={t('app.windowMinimize')}
            onClick={() => void minimizeWindow()}
          >
            <Minus size={16} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="win-btn"
            aria-label={maximized ? t('app.windowRestore') : t('app.windowMaximize')}
            title={maximized ? t('app.windowRestore') : t('app.windowMaximize')}
            onClick={() => void toggleMaximizeWindow()}
          >
            {maximized ? (
              <Minimize2 size={16} strokeWidth={1.5} />
            ) : (
              <Maximize2 size={16} strokeWidth={1.5} />
            )}
          </button>
          <button
            type="button"
            className="win-btn win-btn-close"
            aria-label={t('app.windowClose')}
            title={t('app.windowClose')}
            onClick={() => void closeWindow()}
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </div>
      </div>
    </header>
  )
}

export default function SftpPopout({ context }: SftpPopoutProps) {
  const { t } = useTranslation()
  const { sessionId, hostId, label } = context
  const appLockStatus = useAppLockStore((s) => s.status)
  const appLockHydrated = useAppLockStore((s) => s.hydrated)
  const appLockLoadError = useAppLockStore((s) => s.loadError)
  const appLocked = appLockStatus?.locked === true
  const prevLockedRef = useRef(appLocked)
  const hasTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
  // 系统拖放兜底：popout 不接收 Tauri 拖放事件，HTML5 默认导航必须阻止。
  usePopoutDropGuard()
  // 弹出窗口独立视图上下文：不继承主窗口；同一窗口的会话号决定 key。
  const contextKey = `popout:${sessionId}`
  // 真实窗口关闭会销毁本 WebView 的 store；在子组件（DualPane/浏览器）
  // 首次 render 读取上下文之前，用 useState 初始化器一次性 hydrate 当前
  // key（React 在首次 render 内同步执行，早于子组件；StrictMode 双调用时
  // hydrate 幂等，不在 render 体内做其他写操作）。窗口生命周期内 session
  // 固定（新会话即新窗口），初始化器覆盖当前 key 即可。主窗键不落盘也不
  // 在此恢复。
  useState(() => {
    hydratePopoutViewContext(contextKey)
  })
  const [disconnected, setDisconnected] = useState<SessionFailure | null>(null)

  // 本窗口独立订阅传输事件：进度/完成落位本窗口 store（与主窗口互不共享）。
  useTransferEvents()
  // 弹出窗口最小化→还原的首帧重绘防御（与 AppShell 同一钩子）。
  useRestoreRepaint()

  // M3 B4（C2）：挂载即查询应用锁状态（防闪现主机名），订阅变更事件与前台对账，
  // 并在未锁定时 15s 节流上报交互活动。
  useEffect(() => {
    const store = useAppLockStore.getState()
    void store.refreshStatus()
    const stopActivity = installAppLockActivityReporter()

    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        void useAppLockStore.getState().refreshStatus()
      }
    }
    const onFocus = (): void => {
      void useAppLockStore.getState().refreshStatus()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)

    let disposed = false
    let unlistenLock: (() => void) | null = null
    void listen<AppLockStatusDto>(APP_LOCK_CHANGED_EVENT, (event) => {
      if (isAppLockStatusDto(event.payload)) {
        useAppLockStore.getState().applyStatus(event.payload)
      }
    })
      .then((fn) => {
        if (disposed) fn()
        else unlistenLock = fn
      })
      .catch(() => {})

    return () => {
      disposed = true
      unlistenLock?.()
      stopActivity()
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // 解锁后恢复显示并主动调用 transfer_list 对账（I4）。
  useEffect(() => {
    const wasLocked = prevLockedRef.current
    prevLockedRef.current = appLocked
    if (wasLocked && !appLocked) {
      void useTransferStore.getState().reconcile()
    }
  }, [appLocked])

  // 滚动持久化为 leading+trailing 节流；窗口关闭/隐藏前补写最后一次滚动
  // 位置，避免丢失关闭前 100ms 内的滚动。卸载清理同样 flush（测试与路由
  // 切换）。
  useEffect(() => {
    const flush = (): void => flushPopoutViewPersistence()
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
      flush()
    }
  }, [])

  useEffect(() => {
    // 单写者（评审 I1）：本窗口 store 只改内存，禁用 localStorage 持久化；
    // 否则首次 reconcile 的后端快照（hostId=null）会覆写主窗口的
    // tk-transfers，丢失 hostId/restore-pending 恢复信息。跨重启恢复由主
    // 窗口/F3 负责，这是 F1 接受边界。
    useTransferStore.getState().setPersistenceEnabled(false)
    // F2 Task 1：历史同样单写者——popout 不 load/不写 tk-transfer-history，
    // 只在内存在 reconcile 时记录 done（历史 UI 在 Task 2 只读展示）。
    useTransferHistoryStore.getState().setPersistenceEnabled(false)
    // 恢复/重试门控需要本窗口登记 host 活跃会话；本地上下文（hostId 空）跳过。
    if (hostId !== null && hostId !== '') {
      registerTransferHostSession(hostId, String(sessionId))
    }
    // 后端传输服务为权威：挂载即对账，捕获已有任务/终态。
    void useTransferStore.getState().reconcile()

    let disposed = false
    let unlisten: (() => void) | null = null
    void listen<SessionFailure>(`session://closed/${sessionId}`, (event) => {
      // 会话结束：解除登记并把该会话运行中任务本地置暂停；弹窗只进入
      // 断开态，不自动重连（避免绕过主窗口的凭证预检与 hostkey 流程）。
      notifyTransferSessionClosed(String(sessionId))
      setDisconnected(event.payload)
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {
        // 监听失败不阻断文件浏览：断开态由主窗口会话状态兜底。
      })

    return () => {
      disposed = true
      unlisten?.()
      // 关闭弹窗只注销本窗口订阅，不触碰主窗口会话或传输服务。
    }
  }, [hostId, sessionId])

  if (hasTauri && !appLockHydrated) {
    return (
      <div
        className="app-lock-overlay is-popout"
        role="status"
        aria-live="polite"
        data-testid="sftp-popout-loading"
      >
        <span className="vault-drag-strip" data-tauri-drag-region aria-hidden="true" />
        <div className="vault-window-controls">
          <button
            type="button"
            className="icon-btn app-lock-win-btn"
            aria-label={t('app.windowMinimize')}
            title={t('app.windowMinimize')}
            onClick={() => void minimizeWindow()}
          >
            <Minus size={16} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="icon-btn app-lock-win-btn"
            aria-label={t('app.windowClose')}
            title={t('app.windowClose')}
            onClick={() => void closeWindow()}
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </div>
      </div>
    )
  }

  if (hasTauri && appLockLoadError) {
    return (
      <div
        className="app-lock-overlay is-popout"
        role="dialog"
        aria-modal="true"
        data-testid="app-lock-overlay"
      >
        <span className="vault-drag-strip" data-tauri-drag-region aria-hidden="true" />
        <div className="vault-window-controls">
          <button
            type="button"
            className="icon-btn app-lock-win-btn"
            aria-label={t('app.windowMinimize')}
            title={t('app.windowMinimize')}
            onClick={() => void minimizeWindow()}
          >
            <Minus size={16} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="icon-btn app-lock-win-btn"
            aria-label={t('app.windowClose')}
            title={t('app.windowClose')}
            onClick={() => void closeWindow()}
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </div>
        <div className="app-lock-card is-popout">
          <p className="app-lock-subtitle">{t('appLock.statusLoadError')}</p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void useAppLockStore.getState().refreshStatus()}
          >
            {t('appLock.statusRetry')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <>
      <div
        className="popout-root"
        data-testid="sftp-popout"
        inert={appLocked || undefined}
        aria-hidden={appLocked ? 'true' : undefined}
        style={appLocked ? { visibility: 'hidden' } : undefined}
      >
        <PopoutHeader label={label} />
        <div className="popout-body">
          <SftpContent
            contextKey={contextKey}
            hostId={hostId}
            sessionId={sessionId}
            phase={disconnected === null ? 'ready' : 'disconnected'}
            disconnectDetail={disconnected?.detail ?? undefined}
            disconnectedText={t('sftp.popoutDisconnected')}
            closeLabel={t('sftp.popoutCloseAction')}
            onClosePane={() => void closeWindow()}
            readOnlyHistory
            disableRemoteReveal
          />
        </div>
      </div>
      {appLocked && <AppLockOverlay variant="popout" />}
    </>
  )
}

/**
 * 非法启动参数错误态：只渲染错误与关闭入口，不挂载文件内容、不发起任何
 * 文件/传输命令；仍由 ThemeProvider 包裹（App 顶层负责）。
 */
export function SftpPopoutInvalid() {
  const { t } = useTranslation()
  // 非法参数窗口同样阻止 HTML5 文件拖放的默认导航。
  usePopoutDropGuard()
  return (
    <div className="popout-root" data-testid="sftp-popout-invalid">
      <PopoutHeader />
      <div className="popout-error-state">
        <p className="popout-error-message" role="alert">
          {t('sftp.popoutInvalid')}
        </p>
        <p className="popout-error-hint">{t('sftp.popoutInvalidHint')}</p>
        <button type="button" className="btn" onClick={() => void closeWindow()}>
          {t('sftp.popoutCloseAction')}
        </button>
      </div>
    </div>
  )
}
