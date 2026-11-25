//! 文件栏双栏布局（M2a Task 8；F5 Task 3 接管窗口级系统拖入路由）：
//! 左本地、右远端，固定 50/50（v1）。
//!
//! - 仅远端会话挂载（本机会话由 SftpPanel 直接显示禁用提示，spec §6.5）；
//! - `sessionId` 与 `contextKey`（页签/pane/popout 视图上下文）变化由上层
//!   以组合 key 重挂载；浏览器按 contextKey 恢复各自路径/排序/滚动；
//! - 两侧 section 暴露 `data-drag-over`（默认 "0"）与 accent 描边钩子；
//!   F5 Task 3 起高亮由双通道驱动：内部 Pointer Events 拖拽（悬停对侧）与
//!   系统资源管理器拖入（落点在远端栏）；
//! - 系统拖入（F5 Task 3）：窗口配置 `dragDropEnabled: true` 时订阅
//!   `getCurrentWebview().onDragDropEvent`，物理坐标按 devicePixelRatio 转
//!   CSS 像素后用 `elementFromPoint` 判定落点。只在落点为远端栏时把路径交给
//!   RemoteBrowser 登记的上传处理器；落点在本地栏/栏外/路径为空/会话不可用
//!   一律显示明确 notice，不自动传输。popout 仍使用
//!   `disable_drag_drop_handler()`：本窗口不支持系统拖入（内部 Pointer 拖拽
//!   在 popout 仍可用），该限制记录在 F5 Task 3 报告与计划中；
//! - 冲突回调由上层注入（T10 接 ConflictDialog）；缺省时浏览器提示且
//!   不入队（安全默认）。
//! - 对侧路径（F4 Task 1）：浏览器经 onPathChange 回传当前路径，DualPane
//!   汇总后把 peerPath 传给对侧（本地批量上传目标=远端路径，远端批量下载
//!   目标=本地路径）；任一侧路径未就绪时对侧按钮禁用。
//! - 批量完成刷新（F4 Task 1）：上传成功后通知远端栏刷新，下载成功后通知
//!   本地栏刷新；刷新信号按侧独立递增，不改变各栏当前路径/排序/选择。

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import LocalBrowser from './LocalBrowser'
import RemoteBrowser from './RemoteBrowser'
import { DEFAULT_CONTEXT_KEY } from './sftpViewContext'
import { dropTargetDirectory, type DropNotice } from './dragDrop'
import { cancelInternalDrag, subscribeInternalDragHover } from './pointerDrag'
import {
  resolveSystemDropTarget,
  sanitizeSystemPaths,
  subscribeSystemDragDrop,
  type DragPoint,
} from './systemDrag'
import type { ConflictHandler } from './transferApi'

/** 系统拖入上传处理器（RemoteBrowser 提供；目标目录已按落点解析）。 */
export type SystemUploadHandler = (paths: string[], targetDir: string) => void

export interface DualPaneProps {
  /** 视图上下文键（主窗 tabId:paneId、popout popout:sessionId；缺省 default）。 */
  contextKey?: string
  /** 传输 store 的主机身份（远端上下文）。 */
  hostId: string | null
  /** 后端 u64 会话号（SftpPanel 已校验为正安全整数）。 */
  sessionId: number
  /** 冲突处理回调（T10 接线；缺省时拖拽冲突只提示不入队）。 */
  onConflict?: ConflictHandler
}

export default function DualPane({
  contextKey = DEFAULT_CONTEXT_KEY,
  hostId,
  sessionId,
  onConflict,
}: DualPaneProps) {
  const { t } = useTranslation()
  const [dragOver, setDragOver] = useState({ local: false, remote: false })
  // 两侧当前路径（浏览器上报）：null 表示尚未就绪/解析失败。
  const [localPath, setLocalPath] = useState<string | null>(null)
  const [remotePath, setRemotePath] = useState<string | null>(null)
  // 批量传输完成后的对侧列表刷新信号（只递增；各栏保持自身上下文）。
  const [localRefreshSignal, setLocalRefreshSignal] = useState(0)
  const [remoteRefreshSignal, setRemoteRefreshSignal] = useState(0)
  // 系统拖入路由提示（落点非远端栏/空路径/目标未就绪；不自动传输）。
  const [systemNotice, setSystemNotice] = useState<DropNotice | null>(null)
  // 远端栏登记的系统上传处理器（系统拖入仅在落点为本栏时调用）。
  const systemUploadRef = useRef<SystemUploadHandler | null>(null)
  // 最新渲染值快照：窗口事件订阅只建立一次，处理器读取 ref 避免过期闭包。
  const stateRef = useRef({ remotePath, sessionId })
  useEffect(() => {
    stateRef.current = { remotePath, sessionId }
  })

  const handleLocalPathChange = useCallback((next: string | null) => {
    setLocalPath(next)
  }, [])
  const handleRemotePathChange = useCallback((next: string | null) => {
    setRemotePath(next)
  }, [])
  const handleBatchUploaded = useCallback(() => {
    setRemoteRefreshSignal((signal) => signal + 1)
  }, [])
  const handleBatchDownloaded = useCallback(() => {
    setLocalRefreshSignal((signal) => signal + 1)
  }, [])
  const handleSystemUploadReady = useCallback(
    (handler: SystemUploadHandler | null) => {
      systemUploadRef.current = handler
    },
    [],
  )
  /** 系统拖入高亮只作用于远端（本地栏不是落点）：值不变时保持原引用，
   * 避免 over 事件每次鼠标移动都重渲染。 */
  const setRemoteDragOver = useCallback((remote: boolean) => {
    setDragOver((previous) =>
      previous.remote === remote && !previous.local
        ? previous
        : { local: false, remote },
    )
  }, [])

  // 内部 Pointer 拖拽悬停：只高亮对侧栏（源侧不显示为可落点）。
  useEffect(() => {
    const unsubscribe = subscribeInternalDragHover((side) => {
      setDragOver({ local: side === 'local', remote: side === 'remote' })
    })
    return () => {
      unsubscribe()
      cancelInternalDrag()
    }
  }, [])

  // 系统拖入：窗口级事件只订阅一次；落点解析与提示读取最新 ref。
  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | null = null

    const positionOf = (position: DragPoint): ReturnType<typeof resolveSystemDropTarget> =>
      resolveSystemDropTarget(position, window.devicePixelRatio || 1)

    const clearNotice = (): void => {
      setSystemNotice(null)
    }

    void subscribeSystemDragDrop({
      onEnter: (paths, position) => {
        if (disposed) return
        clearNotice()
        // 空/相对路径不属于系统文件拖入：不参与路由，也不点亮落点。
        if (sanitizeSystemPaths(paths).length === 0) {
          setRemoteDragOver(false)
          return
        }
        const target = positionOf(position)
        setRemoteDragOver(target.side === 'remote')
      },
      onOver: (position) => {
        if (disposed) return
        const target = positionOf(position)
        setRemoteDragOver(target.side === 'remote')
      },
      onLeave: () => {
        if (disposed) return
        setRemoteDragOver(false)
      },
      onDrop: (paths, position) => {
        if (disposed) return
        setRemoteDragOver(false)
        const filtered = sanitizeSystemPaths(paths)
        if (filtered.length === 0) {
          setSystemNotice({ message: t('sftp.systemDropEmptyPaths') })
          return
        }
        const target = positionOf(position)
        if (target.side === 'local') {
          // 外部文件拖到本地栏：明确提示，不自动传输（本应用不做“从资源管理器
          // 拖入后反向下载”的隐式语义）。
          setSystemNotice({ message: t('sftp.systemDropLocalTarget') })
          return
        }
        if (target.side !== 'remote') {
          setSystemNotice({ message: t('sftp.systemDropOutside') })
          return
        }
        const currentRemotePath = stateRef.current.remotePath
        if (
          !Number.isSafeInteger(stateRef.current.sessionId) ||
          stateRef.current.sessionId <= 0
        ) {
          setSystemNotice({ message: t('sftp.systemDropInvalidSession') })
          return
        }
        if (currentRemotePath === null) {
          setSystemNotice({ message: t('sftp.systemDropTargetUnavailable') })
          return
        }
        const upload = systemUploadRef.current
        if (upload === null) {
          setSystemNotice({ message: t('sftp.systemDropUnavailable') })
          return
        }
        const targetDir = dropTargetDirectory(target.element, currentRemotePath)
        setSystemNotice(null)
        upload(filtered, targetDir)
      },
    }).then((stop) => {
      if (disposed) stop?.()
      else unlisten = stop ?? null
    })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [t, setRemoteDragOver])

  return (
    <div className="dual-pane-wrap">
      {systemNotice !== null && (
        <div
          className="sftp-action-error"
          data-testid="system-drop-notice"
          role="alert"
          title={systemNotice.detail ?? systemNotice.message}
        >
          {systemNotice.message}
        </div>
      )}
      <div className="dual-pane" data-testid="dual-pane" data-split="50-50">
        <section
          className="dual-pane-side"
          data-testid="dual-pane-local"
          data-side="local"
          data-drag-over={dragOver.local ? '1' : '0'}
          aria-label={t('sftp.localPane')}
        >
          <LocalBrowser
            contextKey={contextKey}
            hostId={hostId}
            sessionId={sessionId}
            onConflict={onConflict}
            peerPath={remotePath ?? undefined}
            onPathChange={handleLocalPathChange}
            refreshSignal={localRefreshSignal}
            onBatchUploaded={handleBatchUploaded}
          />
        </section>
        <section
          className="dual-pane-side"
          data-testid="dual-pane-remote"
          data-side="remote"
          data-drag-over={dragOver.remote ? '1' : '0'}
          aria-label={t('sftp.remotePane')}
        >
          <RemoteBrowser
            contextKey={contextKey}
            hostId={hostId}
            sessionId={sessionId}
            onConflict={onConflict}
            peerPath={localPath ?? undefined}
            onPathChange={handleRemotePathChange}
            refreshSignal={remoteRefreshSignal}
            onBatchDownloaded={handleBatchDownloaded}
            onSystemUploadReady={handleSystemUploadReady}
          />
        </section>
      </div>
    </div>
  )
}