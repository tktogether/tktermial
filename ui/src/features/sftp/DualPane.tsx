//! 文件栏双栏布局（M2a Task 8）：左本地、右远端，固定 50/50（v1）。
//!
//! - 仅远端会话挂载（本机会话由 SftpPanel 直接显示禁用提示，spec §6.5）；
//! - `sessionId` 与 `contextKey`（页签/pane/popout 视图上下文）变化由上层
//!   以组合 key 重挂载；浏览器按 contextKey 恢复各自路径/排序/滚动；
//! - 两侧 section 暴露 `data-drag-over`（默认 "0"）与对应 accent 描边样式
//!   钩子（Task 9 起由浏览器上报的入栏状态驱动，容器结构不变）；
//! - 冲突回调由上层注入（T10 接 ConflictDialog）；缺省时浏览器提示且
//!   不入队（安全默认）。

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import LocalBrowser from './LocalBrowser'
import RemoteBrowser from './RemoteBrowser'
import { DEFAULT_CONTEXT_KEY } from './sftpViewContext'
import type { ConflictHandler } from './transferApi'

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
  return (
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
          onDragOverChange={(over) => setDragOver((state) => ({ ...state, local: over }))}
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
          onDragOverChange={(over) => setDragOver((state) => ({ ...state, remote: over }))}
        />
      </section>
    </div>
  )
}
