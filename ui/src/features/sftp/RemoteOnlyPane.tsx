//! 侧栏远端单栏（F5 Task 5b）：主窗文件栏只保留远端浏览器。
//!
//! - 不渲染 LocalBrowser、不订阅内部 Pointer 对侧高亮；文件行拖拽由
//!   `internalDragEnabled={false}` 关闭（系统资源管理器拖入仍保留）；
//! - 下载目录：`useDownloadSettingsStore` 的自定义目录优先，`null` 时解析
//!   系统下载目录；候选目录经后端 `local_check_writable_dir` 探测后才作为
//!   `peerPath`（下载 local_path 根）。校验中禁用下载但不报错；失败/无法
//!   解析时禁用下载并显示应用内 notice + 打开设置入口，不静默改系统目录、
//!   不创建目录、不自动下载；设置变化重新探测，旧异步结果丢弃；
//! - 直接下载（F5 Task 5b R1）：`directDownloadEnabled` 在浏览态为每个
//!   文件/目录行提供下载动作、右键“下载”与文件双击下载；无需选择模式，
//!   不改变选择集；下载目录未就绪/不可用时入口禁用并说明原因；
//! - 系统拖入：复用 `subscribeSystemDragDrop` / `resolveSystemDropTarget` /
//!   `decideSystemDrop`；落点只接受本 pane 的 remote，上传目标固定为当前
//!   远端路径（不按目录行），空路径/栏外/目标未就绪/处理器未登记显示既有
//!   notice，不自动传输；本组件是单栏唯一的窗口级拖入订阅；
//! - 外层保持 `file-pane` 容器（`container-type: inline-size`），280px
//!   侧栏的行降级由 CSS 容器查询承接。

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import RemoteBrowser from './RemoteBrowser'
import {
  resolveSystemDownloadDir,
  useDownloadSettingsStore,
} from '../settings/downloadSettings'
import type { DropNotice } from './dragDrop'
import {
  decideSystemDrop,
  resolveSystemDropTarget,
  sanitizeSystemPaths,
  subscribeSystemDragDrop,
  type DragPoint,
} from './systemDrag'
import type { ConflictHandler } from './transferApi'

/** 系统拖入上传处理器（RemoteBrowser 提供；目标目录已固定为当前远端路径）。 */
type SystemUploadHandler = (paths: string[], targetDir: string) => void

/** 系统下载目录在探测结果键中的占位（与实际路径区分，避免同值误判）。 */
const SYSTEM_DOWNLOAD_DIR_KEY = '\u0000system-download-dir'

/** 下载目录探测结果：键 = 发起探测时的设置值（旧结果按此丢弃）。 */
interface DownloadDirResult {
  key: string
  status: 'ready' | 'unavailable'
  path: string | null
}

export interface RemoteOnlyPaneProps {
  /** 视图上下文键（主窗 `tabId:paneId`）。 */
  contextKey: string
  /** 传输 store 的主机身份（书签 uuid；本地/未知为 null）。 */
  hostId: string | null
  /** 后端 u64 会话号（SftpPanel 已校验为正安全整数）。 */
  sessionId: number
  /** 冲突处理回调（由 SftpContent 注入）。 */
  onConflict?: ConflictHandler
  /** 下载目录不可用时的设置入口（主窗透传；popout 不渲染单栏）。 */
  onOpenSettings?: () => void
  /** 保留与双栏一致的远端 reveal 门控（单栏默认 false）。 */
  disableRemoteReveal?: boolean
}

export default function RemoteOnlyPane({
  contextKey,
  hostId,
  sessionId,
  onConflict,
  onOpenSettings,
  disableRemoteReveal = false,
}: RemoteOnlyPaneProps) {
  const { t } = useTranslation()
  const downloadDirSetting = useDownloadSettingsStore(
    (state) => state.settings.downloadDir,
  )
  const downloadDirKey = downloadDirSetting ?? SYSTEM_DOWNLOAD_DIR_KEY
  const [downloadDirResult, setDownloadDirResult] =
    useState<DownloadDirResult | null>(null)
  const [remotePath, setRemotePath] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  // 系统拖入路由提示（栏外/空路径/目标未就绪；不自动传输）。
  const [systemNotice, setSystemNotice] = useState<DropNotice | null>(null)
  // 远端栏登记的系统上传处理器（系统拖入仅在落点为本栏时调用）。
  const systemUploadRef = useRef<SystemUploadHandler | null>(null)
  // 最新渲染值快照：窗口事件订阅只建立一次，处理器读取 ref 避免过期闭包。
  const stateRef = useRef({ remotePath, sessionId })
  useEffect(() => {
    stateRef.current = { remotePath, sessionId }
  })

  const handleRemotePathChange = useCallback((next: string | null) => {
    setRemotePath(next)
  }, [])
  const handleSystemUploadReady = useCallback(
    (handler: SystemUploadHandler | null) => {
      systemUploadRef.current = handler
    },
    [],
  )

  // 下载目录解析/探测：设置变化（含恢复系统目录）重新发起；卸载或设置
  // 再次变化后旧结果丢弃，不覆盖新值，也不弹旧失败。
  useEffect(() => {
    let active = true
    const probe = async (): Promise<void> => {
      let candidate = downloadDirSetting
      if (candidate === null) candidate = await resolveSystemDownloadDir()
      if (!active) return
      if (candidate === null) {
        setDownloadDirResult({
          key: downloadDirKey,
          status: 'unavailable',
          path: null,
        })
        return
      }
      try {
        await invoke('local_check_writable_dir', { path: candidate })
      } catch {
        if (!active) return
        setDownloadDirResult({
          key: downloadDirKey,
          status: 'unavailable',
          path: null,
        })
        return
      }
      if (!active) return
      setDownloadDirResult({
        key: downloadDirKey,
        status: 'ready',
        path: candidate,
      })
    }
    void probe()
    return () => {
      active = false
    }
  }, [downloadDirSetting, downloadDirKey])

  const currentDownloadDir =
    downloadDirResult !== null && downloadDirResult.key === downloadDirKey
      ? downloadDirResult
      : null
  const peerPath =
    currentDownloadDir?.status === 'ready'
      ? (currentDownloadDir.path ?? undefined)
      : undefined
  const downloadUnavailable = currentDownloadDir?.status === 'unavailable'
  // 校验中不显示错误条，只在下载按钮说明中提示“正在检查”。
  const downloadReason = downloadUnavailable
    ? t('sftp.sidebarDownloadDirUnavailable')
    : t('sftp.sidebarDownloadDirChecking')

  // 系统拖入：窗口级事件只订阅一次（单栏是唯一订阅者）；落点只接受本栏。
  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | null = null

    const positionOf = (
      position: DragPoint,
    ): ReturnType<typeof resolveSystemDropTarget> =>
      resolveSystemDropTarget(position, window.devicePixelRatio || 1)

    void subscribeSystemDragDrop({
      onEnter: (paths, position) => {
        if (disposed) return
        setSystemNotice(null)
        // 空/相对路径不属于系统文件拖入：不参与路由，也不点亮落点。
        if (sanitizeSystemPaths(paths).length === 0) {
          setDragOver(false)
          return
        }
        setDragOver(positionOf(position).side === 'remote')
      },
      onOver: (position) => {
        if (disposed) return
        setDragOver(positionOf(position).side === 'remote')
      },
      onLeave: () => {
        if (disposed) return
        setDragOver(false)
      },
      onDrop: (paths, position) => {
        if (disposed) return
        setDragOver(false)
        const target = positionOf(position)
        const decision = decideSystemDrop({
          paths,
          side: target.side,
          remotePath: stateRef.current.remotePath,
          sessionId: stateRef.current.sessionId,
          hasUploadHandler: systemUploadRef.current !== null,
        })
        if (decision.kind === 'notice') {
          setSystemNotice({ message: t(decision.key) })
          return
        }
        // 系统拖入固定上传到当前远端路径（F5 R1 I1）。
        setSystemNotice(null)
        systemUploadRef.current?.(decision.paths, decision.targetDir)
      },
    }).then((stop) => {
      if (disposed) stop?.()
      else unlisten = stop ?? null
    })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [t])

  return (
    <div
      className="remote-only-pane"
      data-testid="remote-only-pane"
      data-side="remote"
      data-drag-over={dragOver ? '1' : '0'}
      aria-label={t('sftp.remotePane')}
    >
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
      {downloadUnavailable && (
        <div
          className="sftp-action-error sftp-download-dir-notice"
          data-testid="download-dir-notice"
          role="alert"
        >
          <span>{t('sftp.sidebarDownloadDirUnavailable')}</span>
          {onOpenSettings !== undefined && (
            <button
              type="button"
              className="btn sftp-download-dir-open"
              onClick={onOpenSettings}
            >
              {t('sftp.openSettings')}
            </button>
          )}
        </div>
      )}
      <RemoteBrowser
        contextKey={contextKey}
        hostId={hostId}
        sessionId={sessionId}
        onConflict={onConflict}
        peerPath={peerPath}
        peerPathUnavailableReason={downloadReason}
        onPathChange={handleRemotePathChange}
        onSystemUploadReady={handleSystemUploadReady}
        internalDragEnabled={false}
        directDownloadEnabled
        disableRemoteReveal={disableRemoteReveal}
      />
    </div>
  )
}