//! 文件栏双栏布局（M2a Task 8）：左本地、右远端，固定 50/50（v1）。
//!
//! - 仅远端会话挂载（本机会话由 SftpPanel 直接显示禁用提示，spec §6.5）；
//! - `sessionId` 变化由 SftpPanel 以 key 重挂载，路径状态回到起始路径；
//! - 两侧 section 暴露 `data-drag-over`（默认 "0"）与对应 accent 描边样式
//!   钩子，Task 9 的跨栏拖拽只改状态，不改容器结构。

import { useTranslation } from 'react-i18next'
import LocalBrowser from './LocalBrowser'
import RemoteBrowser from './RemoteBrowser'

export interface DualPaneProps {
  /** 传输 store 的主机身份（远端上下文）。 */
  hostId: string | null
  /** 后端 u64 会话号（SftpPanel 已校验为正安全整数）。 */
  sessionId: number
}

export default function DualPane({ hostId, sessionId }: DualPaneProps) {
  const { t } = useTranslation()
  return (
    <div className="dual-pane" data-testid="dual-pane" data-split="50-50">
      <section
        className="dual-pane-side"
        data-testid="dual-pane-local"
        data-side="local"
        // Task 9 预留：拖拽入栏时置 "1" 触发 accent 描边（本任务不实现 drop）。
        data-drag-over="0"
        aria-label={t('sftp.localPane')}
      >
        <LocalBrowser />
      </section>
      <section
        className="dual-pane-side"
        data-testid="dual-pane-remote"
        data-side="remote"
        data-drag-over="0"
        aria-label={t('sftp.remotePane')}
      >
        <RemoteBrowser hostId={hostId} sessionId={sessionId} />
      </section>
    </div>
  )
}
