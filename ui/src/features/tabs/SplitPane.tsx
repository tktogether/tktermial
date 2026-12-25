//! 主区分屏渲染（design-spec §3/§9：页签与分屏，T12）。
//!
//! - 全部页签常驻挂载，仅活动页签可见（display 切换）——终端实例与 xterm
//!   回放区不因页签切换重建，各页签滚动位置得以保持；
//! - 分屏 = CSS grid 二分（vertical=左右两列 / horizontal=上下两行），
//!   比例来自 workspace store（只存内存），分隔条拖动按指针位置回传新比例
//!   （边界夹紧在 store）；
//! - 分屏时两半区各带迷你图签行（§3）：状态点 + 会话名 + 主机:端口 + 关闭位；
//!   单 pane 不渲染迷你行（88px 图签栏承担）；
//! - pane 点击即激活（图签/页签状态点跟随活动 pane）；pane 会话退出经
//!   onSessionClosed 上抛，会话生命周期仍归 App 层簿记。
//! - 右栏（M2a Task 6）：活动页签右侧挂一个页签级 SftpPanel（单实例，
//!   随该页签的 activePaneId 切换远端上下文）；收起时只占窄条按钮宽度。

import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import TerminalView from '../terminal/TerminalView'
import ConnectProgress from './ConnectProgress'
import SftpPanel from '../sftp/SftpPanel'
import { failureSummary, type SessionFailure } from '../terminal/session'
import { paneDotClass, type SplitDir, type Tab } from '../../stores/workspace'

export interface SplitPaneProps {
  tabs: Tab[]
  activeTabId: string | null
  onActivatePane: (tabId: string, paneId: string) => void
  onClosePane: (tabId: string, paneId: string) => void
  /** pane 会话退出（session://closed，TerminalView 上抛的结构化失败）。 */
  onSessionClosed: (tabId: string, paneId: string, failure: SessionFailure) => void
  /** 分隔条拖动回传的新比例（0–1 原值，夹紧在 store）。 */
  onRatioChange: (tabId: string, ratio: number) => void
  /** 终端内重连成功（新 sessionId）：上层回写 pane.sessionId（文件栏随
   * 新会话重挂载重拉）。缺省时保持既有仅 TerminalView 内部换绑行为。 */
  onSessionReplaced?: (tabId: string, paneId: string, sessionId: string) => void
  /** 终端内"重连"统一入口（R1 C3）：由上层做凭证预检并重开，禁止终端
   * 组件绕过预检直接 session_open。 */
  onReconnectPane?: (tabId: string, paneId: string) => void
  /** 用户主动"断开连接"（Task 14）：上层按 sessionId 标记，避免自动重连。 */
  onUserDisconnect?: (tabId: string, paneId: string, sessionId: string) => void
  /** 主动断开时 closeSession 失败上报（N1）：App 记入关闭失败错误条。 */
  onCloseFailed?: (sessionId: string, label: string) => void
  /** 文件栏下载目录不可用时的设置入口（F5 Task 5b；App 透传）。 */
  onOpenSettings?: () => void
}

export default function SplitPane({
  tabs,
  activeTabId,
  onActivatePane,
  onClosePane,
  onSessionClosed,
  onRatioChange,
  onSessionReplaced,
  onReconnectPane,
  onUserDisconnect,
  onCloseFailed,
  onOpenSettings,
}: SplitPaneProps) {
  const { t } = useTranslation()
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null

  /** 分隔条拖动：pointermove 期间按指针相对主区位置回传比例，pointerup
   * 解除监听。 */
  const startDrag = (tabId: string, dir: SplitDir, e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const parent = e.currentTarget.parentElement
    if (parent === null) return
    const rect = parent.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return
    const move = (ev: PointerEvent): void => {
      const ratio =
        dir === 'vertical' ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height
      if (Number.isFinite(ratio)) onRatioChange(tabId, ratio)
    }
    const stop = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
  }

  return (
    <div className="split-shell">
      {tabs.map((tab) => {
        const active = tab.id === activeTabId
        const split = tab.panes.length === 2
        const dir = tab.splitDir ?? 'vertical'
        const ratio = tab.splitRatio
        const gridStyle =
          dir === 'vertical'
            ? { gridTemplateColumns: `${ratio}fr 4px ${1 - ratio}fr` }
            : { gridTemplateRows: `${ratio}fr 4px ${1 - ratio}fr` }
        return (
          <div
            key={tab.id}
            id={`tabpanel-${tab.id}`}
            role="tabpanel"
            aria-labelledby={`tab-${tab.id}`}
            data-testid={`tab-body-${tab.id}`}
            className="tab-body"
            style={{
              display: active ? (split ? 'grid' : 'flex') : 'none',
              ...(split ? gridStyle : {}),
            }}
          >
            {tab.panes.map((pane, index) => (
              <Fragment key={pane.id}>
                {index === 1 && (
                  <div
                    className="split-divider"
                    data-testid={`split-divider-${tab.id}`}
                    role="separator"
                    aria-orientation={dir === 'vertical' ? 'vertical' : 'horizontal'}
                    onPointerDown={(e) => startDrag(tab.id, dir, e)}
                  />
                )}
                <div
                  className="pane"
                  data-testid={`pane-${pane.id}`}
                  onClick={() => onActivatePane(tab.id, pane.id)}
                >
                  {split && (
                    <div className="pane-minibar" data-testid={`pane-minibar-${pane.id}`}>
                      <span
                        className={`ledger-status-dot ${paneDotClass(pane.status)}`}
                        aria-hidden="true"
                      />
                      <span className="pane-minibar-title">{pane.title}</span>
                      <span className="pane-minibar-host">{pane.hostPort}</span>
                      <button
                        type="button"
                        className="tab-close"
                        aria-label={t('session.closePane')}
                        onClick={(e) => {
                          e.stopPropagation()
                          onClosePane(tab.id, pane.id)
                        }}
                      >
                        <X size={14} strokeWidth={1.5} />
                      </button>
                    </div>
                  )}
                  {/* 连接过程条（Round 4）：页签行与终端之间；本机会话
                   * （ConPTY）无阶段可报，不展示。 */}
                  {'Ssh' in pane.kind && <ConnectProgress pane={pane} />}
                  {pane.sessionId !== null ? (
                    <div className="pane-terminal" data-testid={`pane-terminal-${pane.id}`}>
                      <TerminalView
                        sessionId={pane.sessionId}
                        paneId={pane.id}
                        bookmarkId={pane.bookmarkId ?? null}
                        kind={pane.kind}
                        active={active}
                        onClose={(failure) => onSessionClosed(tab.id, pane.id, failure)}
                        onSessionReplaced={
                          onSessionReplaced === undefined
                            ? undefined
                            : (sessionId) => onSessionReplaced(tab.id, pane.id, sessionId)
                        }
                        onReconnect={
                          onReconnectPane === undefined
                            ? undefined
                            : () => onReconnectPane(tab.id, pane.id)
                        }
                        onUserDisconnect={
                          onUserDisconnect === undefined
                            ? undefined
                            : (sessionId) => onUserDisconnect(tab.id, pane.id, sessionId)
                        }
                        onCloseFailed={onCloseFailed}
                        closeLabel={
                          pane.title.trim().length > 0
                            ? pane.title
                            : pane.hostPort.trim().length > 0
                              ? pane.hostPort
                              : t('tabs.untitled')
                        }
                      />
                    </div>
                  ) : (
                    <div
                      className="session-placeholder"
                      // S6：失败占位显示本地化摘要（按失败码取 i18n）；原始
                      // detail 在 title 与图签备注 title（去重）。pre-session
                      // 失败不得显示"连接已断开"。
                      title={pane.status === 'failed' ? (pane.failure?.detail ?? undefined) : undefined}
                    >
                      {pane.status === 'failed' && pane.failure !== null
                        ? failureSummary(t, pane.failure)
                        : t('session.negotiating')}
                    </div>
                  )}
                </div>
              </Fragment>
            ))}
          </div>
        )
      })}
      {activeTab !== null && (
        <SftpPanel
          tabId={activeTab.id}
          activePaneId={activeTab.activePaneId}
          onClosePane={onClosePane}
          onOpenSettings={onOpenSettings}
        />
      )}
    </div>
  )
}
