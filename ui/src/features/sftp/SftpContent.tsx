//! SFTP 共享内容区（F1 Task 2 从 SftpPanel 提取）：文件浏览 + 传输队列
//! + 冲突对话框队列。
//!
//! - 主文件栏（SftpPanel）与系统弹出窗口（SftpPopout）复用同一实现；
//!   主面板保留宽度拖拽/收起/键盘行为，弹出窗口只提供标题栏与本内容区；
//! - 布局（F5 Task 5b）：主窗侧栏传 `layout="remote"` 只挂远端单栏
//!   （RemoteOnlyPane）；popout 缺省 `dual` 保留本地/远端双栏；
//! - 阶段与既有面板语义一致：local=禁用提示、disconnected=断开态（可选
//!   关闭入口）、pending=会话未建立、ready=按 layout 挂文件浏览；
//! - 传输队列始终随内容挂载，并按当前 hostId/sessionId 过滤（F1 Task 1）；
//! - 视图上下文（F3 Task 1）：`contextKey` 透传到 DualPane/RemoteOnlyPane；
//!   以 `${contextKey}:${sessionId}` 作为 key，页签/pane 或会话变化都重挂载
//!   浏览区，浏览器从各自上下文恢复路径/排序/滚动。

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ConflictDialog from './ConflictDialog'
import DualPane from './DualPane'
import RemoteOnlyPane from './RemoteOnlyPane'
import TransferQueue from './TransferQueue'
import { useSftpConflictQueue } from './useSftpConflictQueue'
import { DEFAULT_CONTEXT_KEY } from './sftpViewContext'
import { sanitizeSystemPaths, subscribeSystemDragDrop } from './systemDrag'
import type { ConflictHandler } from './transferApi'

/** 内容区阶段（由面板/弹窗按 pane 状态与 sessionId 推导）。 */
export type SftpContentPhase = 'local' | 'disconnected' | 'pending' | 'ready'

export interface SftpContentProps {
  /** 视图上下文键（主窗 `tabId:paneId`、popout `popout:sessionId`；缺省 default）。 */
  contextKey?: string
  /** 传输 store 的主机身份（书签 uuid；本地/未知为 null）。 */
  hostId: string | null
  /** 后端 u64 会话号（无效会话为 null）。 */
  sessionId: number | null
  phase: SftpContentPhase
  /** 断开原因原文（放 title，不替代本地化摘要）。 */
  disconnectDetail?: string
  /** 断开态正文（弹窗与主面板措辞不同；缺省用主面板文案）。 */
  disconnectedText?: string
  /** 断开态关闭入口文案（主面板=关闭分屏；弹窗=关闭此窗口）。 */
  closeLabel?: string
  /** 断开态关闭入口（缺省时只显示提示）。 */
  onClosePane?: () => void
  /** F2 Task 2：popout 内历史只读（隐藏删除/清空/设置，不写历史键）。 */
  readOnlyHistory?: boolean
  /** popout 不加载主窗历史：禁用远端 reveal（F5 Task 3 R1）。 */
  disableRemoteReveal?: boolean
  /**
   * 文件浏览布局（F5 Task 5b）：主窗侧栏 `remote` 只渲染远端单栏；
   * popout 缺省 `dual` 保留本地/远端双栏、内部拖拽与跨栏传输。
   */
  layout?: 'dual' | 'remote'
  /** 单栏下载目录不可用时打开设置（主窗透传；popout 不传）。 */
  onOpenSettings?: () => void
  /** 测试/集成诊断缝：冲突处理器就绪时回调（生产不传）。 */
  onConflictHandlerReady?: (handler: ConflictHandler) => void
}

export default function SftpContent({
  contextKey = DEFAULT_CONTEXT_KEY,
  hostId,
  sessionId,
  phase,
  disconnectDetail,
  disconnectedText,
  closeLabel,
  onClosePane,
  readOnlyHistory = false,
  disableRemoteReveal = false,
  layout = 'dual',
  onOpenSettings,
  onConflictHandlerReady,
}: SftpContentProps) {
  const { t } = useTranslation()
  const { conflictCurrent, handleConflict, settleConflict } =
    useSftpConflictQueue(onConflictHandlerReady)
  // 系统拖入提示（F5 Task 3）：文件栏未就绪（本机/断开/协商中）时，窗口
  // 拖放事件没有 DualPane 路由，此处明确提示“未处理”，不自动传输。
  // 提示带阶段标记：阶段变化后旧提示不再渲染，无需在 effect 内同步清理。
  const [systemNotice, setSystemNotice] = useState<{
    phase: SftpContentPhase
    message: string
  } | null>(null)

  useEffect(() => {
    if (phase === 'ready') return
    let disposed = false
    let unlisten: (() => void) | null = null
    const unavailable =
      phase === 'local'
        ? t('sftp.systemDropLocalSession')
        : t('sftp.systemDropInvalidSession')
    void subscribeSystemDragDrop({
      onEnter: () => {
        if (!disposed) setSystemNotice(null)
      },
      onOver: () => {},
      onDrop: (paths) => {
        if (disposed) return
        setSystemNotice({
          phase,
          message:
            sanitizeSystemPaths(paths).length === 0
              ? t('sftp.systemDropEmptyPaths')
              : unavailable,
        })
      },
      onLeave: () => {},
    }).then((stop) => {
      if (disposed) stop?.()
      else unlisten = stop ?? null
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [phase, t])

  const visibleSystemNotice =
    systemNotice !== null && systemNotice.phase === phase
      ? systemNotice.message
      : null

  return (
    <>
      <div className="sftp-panel-body">
        {visibleSystemNotice !== null && (
          <div
            className="sftp-action-error"
            data-testid="system-drop-notice"
            role="alert"
          >
            {visibleSystemNotice}
          </div>
        )}
        {phase === 'local' ? (
          <div className="sftp-panel-note" data-testid="sftp-panel-disabled">
            {t('sftp.panelLocalDisabled')}
          </div>
        ) : phase === 'disconnected' ? (
          <div
            className="sftp-panel-note sftp-panel-disconnected"
            data-testid="sftp-panel-disconnected"
            title={disconnectDetail}
          >
            <span>{disconnectedText ?? t('sftp.panelDisconnected')}</span>
            {onClosePane !== undefined && (
              <button type="button" className="btn sftp-close-pane" onClick={onClosePane}>
                {closeLabel ?? t('session.closePane')}
              </button>
            )}
          </div>
        ) : phase === 'ready' && sessionId !== null ? (
          <div
            className="sftp-panel-content"
            data-testid="sftp-panel-content"
            data-layout={layout}
          >
            {/* 会话变化与会话上下文（页签/pane/popout）变化都以组合 key
                重挂载（两侧从各自视图上下文恢复，不跨上下文猜测）；冲突
                请求统一由本内容区弹窗解析。
                主窗侧栏单栏（F5 Task 5b）：只挂远端浏览器（下载目标为
                已探测的下载目录）；popout 缺省双栏不变。 */}
            {layout === 'remote' ? (
              <RemoteOnlyPane
                key={`${contextKey}:${sessionId}`}
                contextKey={contextKey}
                hostId={hostId}
                sessionId={sessionId}
                onConflict={handleConflict}
                onOpenSettings={onOpenSettings}
                disableRemoteReveal={disableRemoteReveal}
              />
            ) : (
              <DualPane
                key={`${contextKey}:${sessionId}`}
                contextKey={contextKey}
                hostId={hostId}
                sessionId={sessionId}
                onConflict={handleConflict}
                disableRemoteReveal={disableRemoteReveal}
              />
            )}
          </div>
        ) : (
          <div className="sftp-panel-note" data-testid="sftp-panel-pending">
            {t('sftp.panelPending')}
          </div>
        )}
        {/* 底部传输队列抽屉：按当前主机过滤；restore/retry/resume 目标冲突
            复用本内容区的 ConflictDialog 队列。popout 传入只读历史（不写
            `tk-transfer-history`，隐藏删除/清空/设置）。 */}
        <TransferQueue
          hostId={hostId}
          sessionId={sessionId}
          onConflict={handleConflict}
          readOnlyHistory={readOnlyHistory}
        />
      </div>
      {conflictCurrent !== null && (
        <ConflictDialog
          key={conflictCurrent.id}
          open
          targetPath={
            conflictCurrent.job.direction === 'upload'
              ? conflictCurrent.job.remote_path
              : conflictCurrent.job.local_path
          }
          renameCandidate={conflictCurrent.renameCandidate}
          allowApplyToAll={conflictCurrent.allowApplyToAll}
          onResolve={(strategy, applyToAll) =>
            settleConflict(conflictCurrent, strategy, applyToAll === true)
          }
        />
      )}
    </>
  )
}