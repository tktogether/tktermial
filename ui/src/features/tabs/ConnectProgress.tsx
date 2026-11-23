//! 连接过程条（Round 4：页签行与终端之间的可折叠阶段条）。
//!
//! - 具体（默认展开）：SSH 连接各阶段列表——阶段名 + 耗时 + 状态点
//!   （完成=绿、失败落点=danger）；失败时保留已到达阶段 + 错误行
//!   （错误落点 = 最后一个已收阶段的下一阶段，摘要来自 pane.failure）。
//! - 简略：完成单行"已接通 · N.Ns"（总耗时 = 各阶段之和）；
//! - 折叠开关持久化 localStorage（tk-connect-detail，默认展开=具体）；
//! - 本机会话（ConPTY）不展示该条（由 SplitPane 按 pane.kind 判定）。

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { Pane, PaneProgressMark } from '../../stores/workspace'
import { failureSummary } from '../terminal/session'

/** 折叠开关持久化键（具体='1' / 简略='0'）。 */
const CONNECT_DETAIL_KEY = 'tk-connect-detail'

/** 读取折叠开关（缺省=具体展开；非法值回退展开；组件内联——组件文件
 * 仅导出组件的 fast-refresh 约束）。 */
function readConnectDetail(): boolean {
  try {
    return window.localStorage.getItem(CONNECT_DETAIL_KEY) !== '0'
  } catch {
    return true
  }
}

const STAGE_ORDER = ['dial', 'handshake', 'auth', 'pty', 'shell'] as const

/** 单条过程行：阶段名 + 耗时 + 状态点。 */
function StageRow(props: { stage: string; ms?: number; failed: boolean }) {
  const { t } = useTranslation()
  const dotClass = props.failed ? 'status-danger' : 'status-green'
  return (
    <div className="connect-stage">
      <span className={`ledger-status-dot ${dotClass}`} aria-hidden="true" />
      <span className="connect-stage-name">{t(`connect.stage${props.stage.charAt(0).toUpperCase()}${props.stage.slice(1)}`)}</span>
      {/* Round 10 E：0ms（本地即完成/桩环境）不显示耗时，以 "—" 占位。 */}
      {props.ms !== undefined && (
        <span className="connect-stage-ms">{props.ms > 0 ? `${props.ms}ms` : '—'}</span>
      )}
    </div>
  )
}

export default function ConnectProgress({ pane }: { pane: Pane }) {
  const { t } = useTranslation()
  const [detail, setDetail] = useState(readConnectDetail)

  const toggle = (): void => {
    const next = !detail
    setDetail(next)
    try {
      window.localStorage.setItem(CONNECT_DETAIL_KEY, next ? '1' : '0')
    } catch {
      // 持久化失败不影响本会话内的开关。
    }
  }

  const failed = pane.status === 'failed'
  // 错误落点：最后一个已收阶段的下一阶段（阶段按固定顺序推进）。
  const reached = pane.progress.length
  const nextStage = STAGE_ORDER[Math.min(reached, STAGE_ORDER.length - 1)]
  const totalMs = pane.progress.reduce((sum, m: PaneProgressMark) => sum + m.ms, 0)

  return (
    <div className="connect-progress" data-testid={`connect-progress-${pane.id}`}>
      <button
        type="button"
        className="connect-toggle"
        aria-expanded={detail}
        title={t('connect.detail')}
        onClick={(e) => {
          e.stopPropagation()
          toggle()
        }}
      >
        {detail ? <ChevronDown size={12} strokeWidth={1.5} /> : <ChevronRight size={12} strokeWidth={1.5} />}
        <span className="connect-title">
          {failed
            ? t('connect.failed')
            : pane.status === 'established'
              ? t('connect.done', { seconds: (totalMs / 1000).toFixed(1) })
              : t('connect.running')}
        </span>
      </button>
      {detail && (
        <div className="connect-stages">
          {pane.progress.map((mark, i) => (
            <StageRow key={`${mark.stage}-${i}`} stage={mark.stage} ms={mark.ms} failed={false} />
          ))}
          {failed && (
            <>
              <StageRow stage={nextStage} failed />
              {/* S6：错误行显示本地化摘要（按失败码），原文 detail 在 title。 */}
              <div
                className="connect-error"
                title={pane.failure?.detail ?? ''}
              >
                {pane.failure === null ? '' : failureSummary(t, pane.failure)}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
