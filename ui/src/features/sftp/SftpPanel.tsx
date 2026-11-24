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
//! - 宽度拖拽 280-520px（pointer events + clamp），`tk-sftppanel-width`
//!   持久化，默认 320；
//! - 内容区（Task 8）：远端会话挂 DualPane（左本地/右远端固定 50/50）；
//!   本机会话保持禁用提示；
//! - 底部传输队列抽屉（Task 10）：始终随展开面板挂载，数据来自传输
//!   store；冲突请求在面板内维护队列，逐条经 ConflictDialog 解析后回传
//!   策略给 DualPane 的 onConflict 约定。F1 Task 1 起队列按当前 pane 的
//!   hostId/sessionId 过滤（本地会话 hostId 为空 → 不显示无法归属的远端行）。

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PanelRight } from 'lucide-react'
import { useWorkspace } from '../../stores/workspace'
import ConflictDialog from './ConflictDialog'
import DualPane from './DualPane'
import TransferQueue from './TransferQueue'
import type {
  ConflictHandler,
  ConflictStrategy,
  TransferJob,
} from './transferApi'

/** 文件栏宽度边界与默认值（brief 固定：280-520px，默认 320）。 */
const WIDTH_MIN = 280
const WIDTH_MAX = 520
const WIDTH_DEFAULT = 320

/** 宽度持久化键（brief 固定）。 */
const WIDTH_STORAGE_KEY = 'tk-sftppanel-width'

/** 宽度夹取：非有限值回默认，越界夹到 280-520（取整像素）。 */
function clampWidth(width: number): number {
  if (!Number.isFinite(width)) return WIDTH_DEFAULT
  return Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, Math.round(width)))
}

/** 读取持久化宽度（无存档/非法值 → 默认；读写异常静默）。 */
function loadWidth(storage: Storage): number {
  try {
    const raw = storage.getItem(WIDTH_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return WIDTH_DEFAULT
    return clampWidth(Number(raw))
  } catch {
    return WIDTH_DEFAULT
  }
}

/** 持久化宽度（写失败静默，会话内仍生效）。 */
function saveWidth(storage: Storage, width: number): void {
  try {
    storage.setItem(WIDTH_STORAGE_KEY, String(clampWidth(width)))
  } catch {
    // 隐私模式等写入失败：本会话内仍然生效。
  }
}

/** 面板内待处理冲突请求（Promise 由 ConflictDialog 选择后 resolve）。 */
interface PendingConflict {
  /** 面板内自增请求号（对话框 key：连续冲突逐条重挂载、初始焦点复位）。 */
  id: number
  job: TransferJob
  renameCandidate?: string
  resolve: (strategy: ConflictStrategy) => void
  settled: boolean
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
}

export default function SftpPanel({
  tabId,
  activePaneId,
  onClosePane,
  onConflictHandlerReady,
}: SftpPanelProps) {
  const { t } = useTranslation()
  // 面板上下文 = 活动 pane；store 后续落位（会话建立/断开）会触发重渲染。
  const pane = useWorkspace((state) => {
    const tab = state.tabs.find((current) => current.id === tabId)
    return tab?.panes.find((current) => current.id === activePaneId) ?? null
  })

  const [open, setOpen] = useState(false)
  const [width, setWidth] = useState(() => loadWidth(window.localStorage))

  // 冲突请求队列：并发多个冲突按到达顺序逐条弹窗（队首展示、resolve 后
  // 推进到下一条）；Promise 在面板卸载时按 skip 收尾，避免悬挂入队请求。
  const [conflictCurrent, setConflictCurrent] = useState<PendingConflict | null>(null)
  const conflictQueueRef = useRef<PendingConflict[]>([])
  const conflictIdRef = useRef(0)
  // 卸载守卫（评审 I1）：卸载后到达的冲突（如延迟的恢复探测）没有可展示
  // 的对话框——必须立即按 skip 结算，否则调用方 await 永久悬挂。
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    const queue = conflictQueueRef
    return () => {
      mountedRef.current = false
      for (const request of queue.current) {
        if (request.settled) continue
        request.settled = true
        // 面板关闭/卸载时按安全默认跳过，不静默覆盖目标。
        request.resolve('skip')
      }
      queue.current = []
    }
  }, [])

  /** DualPane/恢复共用冲突回调：登记请求并返回等待用户选择的 Promise。
   * 已卸载时立即返回 skip（不登记、不 setState），保证调用方 Promise 落定。 */
  const handleConflict: ConflictHandler = (job, renameCandidate) => {
    if (!mountedRef.current) return Promise.resolve('skip')
    return new Promise<ConflictStrategy>((resolve) => {
      conflictIdRef.current += 1
      const request: PendingConflict = {
        id: conflictIdRef.current,
        job,
        renameCandidate,
        resolve,
        settled: false,
      }
      conflictQueueRef.current.push(request)
      // 已有展示中的冲突时不抢占（队首保持）。
      setConflictCurrent((current) => current ?? request)
    })
  }

  /** 用户选择（含 Esc/背板 → skip）：resolve 当前请求并推进队首。 */
  const settleConflict = (request: PendingConflict, strategy: ConflictStrategy): void => {
    if (request.settled) return
    request.settled = true
    const index = conflictQueueRef.current.indexOf(request)
    if (index >= 0) conflictQueueRef.current.splice(index, 1)
    request.resolve(strategy)
    setConflictCurrent(conflictQueueRef.current[0] ?? null)
  }

  // 诊断缝：发布当前处理器（每次渲染刷新引用；生产不传则无操作）。
  useEffect(() => {
    onConflictHandlerReady?.(handleConflict)
  })

  // 宽度变化即写（单键小值；与侧栏宽度持久化同一模式）。
  useEffect(() => {
    saveWidth(window.localStorage, width)
  }, [width])

  // Ctrl+Shift+F 全局开关：输入框聚焦时仍生效（与页签快捷键同一纪律）；
  // 覆盖层/对话框打开时不接管（表单优先，与 App 键盘层一致）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey) return
      if (e.key.toLowerCase() !== 'f') return
      if (document.querySelector('[role="alertdialog"], .overlay-backdrop') !== null) return
      e.preventDefault()
      setOpen((previous) => !previous)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  /** 分隔条拖拽：向右变窄、向左变宽；以按下时的宽度为基准夹取。 */
  const startResize = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = width
    const move = (ev: PointerEvent): void => {
      setWidth(clampWidth(startWidth + (startX - ev.clientX)))
    }
    const stop = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
  }

  // pane 尚不存在（页签关闭的瞬时态）：不渲染（hook 顺序保持不变）。
  if (pane === null) return null

  const local = 'Local' in pane.kind
  // 会话断开：陈旧远端文件列表不可继续显示为可用；给出关闭分屏这一可执行
  // 退出路径（重开由用户在台账/图签重新发起连接）。
  const disconnected = pane.status === 'disconnected'
  // pane.sessionId（string）→ 后端 u64；解析失败/非正安全整数 = 无效会话。
  const parsedSession = pane.sessionId === null ? NaN : Number(pane.sessionId)
  const sessionId = Number.isSafeInteger(parsedSession) && parsedSession > 0 ? parsedSession : null
  const hostId = pane.bookmarkId
  const title = t('sftp.panelTitle')

  return (
    <aside
      className={`sftp-panel${open ? '' : ' collapsed'}`}
      data-testid="sftp-panel"
      data-open={open ? '1' : '0'}
      data-pane-id={activePaneId}
      data-session-id={sessionId === null ? '' : String(sessionId)}
      data-host-id={hostId ?? ''}
      aria-label={title}
      style={open ? { width: `${width}px` } : undefined}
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
            onPointerDown={startResize}
          />
          <div className="sftp-panel-inner">
            <div className="sftp-panel-header">
              <span className="sftp-panel-title">{title}</span>
              <span className="sftp-panel-host" title={pane.hostPort}>
                {pane.title}
              </span>
              <button
                type="button"
                className="sftp-panel-collapse"
                aria-label={t('sftp.panelCollapse')}
                title={t('sftp.panelCollapse')}
                onClick={() => setOpen(false)}
              >
                <PanelRight size={14} strokeWidth={1.5} />
              </button>
            </div>
            <div className="sftp-panel-body">
              {local ? (
                <div className="sftp-panel-note" data-testid="sftp-panel-disabled">
                  {t('sftp.panelLocalDisabled')}
                </div>
              ) : disconnected ? (
                <div
                  className="sftp-panel-note sftp-panel-disconnected"
                  data-testid="sftp-panel-disconnected"
                  title={pane.failure?.detail ?? undefined}
                >
                  <span>{t('sftp.panelDisconnected')}</span>
                  {onClosePane !== undefined && (
                    <button
                      type="button"
                      className="btn sftp-close-pane"
                      onClick={() => onClosePane(tabId, activePaneId)}
                    >
                      {t('session.closePane')}
                    </button>
                  )}
                </div>
              ) : sessionId !== null ? (
                <div className="sftp-panel-content" data-testid="sftp-panel-content">
                  {/* Task 8：双栏（左本地/右远端）挂入内容区；焦点切到另一
                      pane 时以 sessionId 重挂载（两侧路径状态回到起始，不做
                      跨会话猜测）。Task 10：冲突请求统一由本面板弹窗解析。 */}
                  <DualPane
                    key={sessionId}
                    hostId={hostId}
                    sessionId={sessionId}
                    onConflict={handleConflict}
                  />
                </div>
              ) : (
                <div className="sftp-panel-note" data-testid="sftp-panel-pending">
                  {t('sftp.panelPending')}
                </div>
              )}
              {/* Task 10：底部传输队列抽屉（数据来自传输 store）。Task 11/13：
                  restore/retry/resume 目标冲突复用本面板的 ConflictDialog 队列。
                  F1 Task 1：按当前 pane 主机过滤（本地会话 hostId 为空 → 不显示
                  无法归属的远端任务）。 */}
              <TransferQueue
                hostId={hostId}
                sessionId={sessionId}
                onConflict={handleConflict}
              />
            </div>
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
              onResolve={(strategy) => settleConflict(conflictCurrent, strategy)}
            />
          )}
        </>
      ) : (
        <button
          type="button"
          className="sftp-panel-rail"
          aria-label={t('sftp.panelExpand')}
          title={`${t('sftp.panelExpand')}（Ctrl+Shift+F）`}
          onClick={() => setOpen(true)}
        >
          <PanelRight size={16} strokeWidth={1.5} />
        </button>
      )}
    </aside>
  )
}
