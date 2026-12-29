//! 图签栏（常驻状态栏，design-spec §3/§9）：七格（名称/主机:端口/认证/指纹/
//! 上次会话/状态/备注）+ 动作位；动作语义随会话状态切换（§7.3）：
//! 未校验=[接通↵] 协商中=禁用 已建立=[新开↵] 失败=[重试↵] 断开=[重连↵]。
//! 字段由上层按两态规则填充（未连接=选中行；已连接=活动会话）。
//!
//! 样式语义（fix wave C1）：状态恢复类动作（接通/重试/重连）走主按钮
//! （accent-strong 面）；[新开] 是常规/安全动作（原会话保持、另开一签），
//! 用普通描边按钮语法——同时与"禁用=灰实心"形态区分开（禁用歧义是
//! 验收截图 04 的问题来源）。
//!
//! 状态格翻转（fix wave A5，spec §8）：状态值变化时格底 accent 闪 200ms
//! 回落——phase 变更时挂 `flash` 类 200ms 后移除（CSS keyframes 承载闪落）。

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  classifyLatency,
  formatLatencyMs,
  type HostLatencySample,
} from '../../stores/latencyStore'

/** 图签会话状态（§6 状态格着色语义）。 */
export type TitlePhase = 'unverified' | 'negotiating' | 'established' | 'failed' | 'disconnected'

export interface TitleBlockFields {
  name: string
  hostPort: string
  authLabel: string
  fingerprint: string
  /** 指纹完整值（title 提示；空则 title 用 fingerprint 值）。 */
  fingerprintFull?: string
  /** 指纹格 title 覆写（读取失败时承载错误摘要）。 */
  fingerprintTitle?: string
  lastSession: string
  note: string
  /** 备注格 title（S6：失败原文 detail；缺省用 note 值）。 */
  noteTitle?: string
}

export interface TitleBlockProps {
  fields: TitleBlockFields
  phase: TitlePhase
  /** 状态格覆写文本（如"已建立 + HH:mm:ss"）；缺省按 phase 取 i18n 文案。 */
  statusText?: string
  /** 动作位点击（接通/新开/重试/重连；协商中禁用）。 */
  onAction: () => void
  /** 动作位覆盖（S6：按失败码切换为编辑主机/主机指纹；缺省按 phase 取文案）。 */
  actionOverride?: { label: string; onClick: () => void }
  /** 无选中且无会话时动作位禁用。 */
  actionDisabled?: boolean
  /** 指纹格可操作（有可查看的指纹记录/会话指纹）：渲染为按钮，
   * Enter/Space 打开详情小面板（S5）。 */
  fingerprintInteractive?: boolean
  onFingerprintActivate?: () => void
  /** 当前主机实测连接/建连延迟样本（纯内存，窄窗 @container 自动隐藏）。 */
  latencySample?: HostLatencySample | null
}

const ACTION_KEY_BY_PHASE: Record<TitlePhase, string> = {
  unverified: 'titleblock.actionConnect',
  negotiating: 'titleblock.actionNegotiating',
  established: 'titleblock.actionNew',
  failed: 'titleblock.actionRetry',
  disconnected: 'titleblock.actionReconnect',
}

const STATUS_KEY_BY_PHASE: Record<TitlePhase, string> = {
  unverified: 'titleblock.statusUnverified',
  negotiating: 'titleblock.statusNegotiating',
  established: 'titleblock.statusEstablished',
  failed: 'titleblock.statusFailed',
  disconnected: 'titleblock.statusDisconnected',
}

/** 状态格翻转闪落时长（ms，spec §8 状态变更提示）。 */
const STATUS_FLASH_MS = 200

export default function TitleBlock({ fields, phase, statusText, onAction, actionOverride, actionDisabled, fingerprintInteractive, onFingerprintActivate, latencySample }: TitleBlockProps) {
  const { t } = useTranslation()
  const statusValue = statusText ?? t(STATUS_KEY_BY_PHASE[phase])
  const latencyTier = latencySample != null ? classifyLatency(latencySample.ms) : null
  const latencyText = latencySample != null ? formatLatencyMs(latencySample.ms) : null

  // 状态格翻转（A5）：仅 phase 变化时挂 flash 类，STATUS_FLASH_MS 后移除
  // （清理函数保证快速连续变化不叠加计时器）。首次挂载不闪。
  const [flash, setFlash] = useState(false)
  const prevPhaseRef = useRef(phase)
  useEffect(() => {
    if (prevPhaseRef.current === phase) return
    prevPhaseRef.current = phase
    setFlash(true)
    const timer = window.setTimeout(() => setFlash(false), STATUS_FLASH_MS)
    return () => window.clearTimeout(timer)
  }, [phase])

  /** 常驻详情格（Round 5 续 显示完整第一原则）：名称/备注两行换行优先，
   * 超长再省略（-webkit-line-clamp 2）+ title 承载完整值；其余格单行
   * ellipsis（值域短：认证/指纹/时间）。 */
  /** 窄窗压缩优先级（Round 10 F，design-spec 由决策人同步）：备注格最先
   * 压缩（最多 1 行 ellipsis，见 .tb-cell.note）；其次上次会话（.tb-cell.last
   * 单行 ellipsis 可收缩）；状态格永不截断（flex-shrink 0 + nowrap）。 */
  const cell = (
    label: string,
    value: string,
    opts: {
      grow?: boolean
      wrap2?: boolean
      kind?: 'note' | 'last' | 'fingerprint' | 'host'
      title?: string
      /** 提供时值渲染为按钮（Enter/Space 原生激活）。 */
      onActivate?: () => void
      actionLabel?: string
    } = {},
  ): React.ReactNode => {
    const valueClass = `tb-value${opts.wrap2 ? ' wrap2' : ''}${opts.kind === 'note' ? ' clamp1' : ''}`
    return (
      <div className={`tb-cell${opts.grow ? ' grow' : ''}${opts.kind !== undefined ? ` ${opts.kind}` : ''}`}>
        <span className="tb-label">{label}</span>
        {opts.onActivate !== undefined ? (
          <button
            type="button"
            className={`${valueClass} tb-value-action`}
            title={opts.title ?? value}
            aria-label={opts.actionLabel}
            onClick={opts.onActivate}
            onKeyDown={(e) => {
              // Enter 激活本按钮即打开详情；阻断冒泡避免 App 全局 Enter
              // 同时执行图签动作位（E1 双触发）。
              if (e.key === 'Enter') e.stopPropagation()
            }}
          >
            {value}
          </button>
        ) : (
          <span className={valueClass} title={opts.title ?? value}>
            {value}
          </span>
        )}
      </div>
    )
  }

  return (
    <footer className="titleblock" aria-label={t('titleblock.title')}>
      {cell(t('titleblock.name'), fields.name, { grow: true, wrap2: true })}
      {cell(t('titleblock.host'), fields.hostPort, { kind: 'host' })}
      {cell(t('titleblock.auth'), fields.authLabel)}
      {cell(t('titleblock.fingerprint'), fields.fingerprint, {
        kind: 'fingerprint',
        title: fields.fingerprintTitle ?? fields.fingerprintFull ?? fields.fingerprint,
        onActivate: fingerprintInteractive === true && onFingerprintActivate !== undefined
          ? onFingerprintActivate
          : undefined,
        actionLabel: t('titleblock.fingerprintOpen'),
      })}
      {cell(t('titleblock.lastSession'), fields.lastSession, { kind: 'last' })}
      <div className={`tb-cell status${flash ? ' flash' : ''}`}>
        <span className="tb-label">{t('titleblock.status')}</span>
        <span className="tb-status-line">
          <span className={`tb-value ${phase}`}>{statusValue}</span>
          {latencySample != null && latencyTier !== null && latencyText !== null && (
            <span
              className={`latency-badge latency-${latencyTier}`}
              data-testid="titleblock-latency"
              title={t(
                latencySample.source === 'test'
                  ? 'latency.tooltipTest'
                  : 'latency.tooltipConnect',
                { ms: latencyText },
              )}
            >
              {latencyTier === 'warn' && <span className="latency-dot" aria-hidden="true" />}
              {latencyText}
            </span>
          )}
        </span>
      </div>
      {cell(t('titleblock.note'), fields.note, {
        kind: 'note',
        wrap2: true,
        title: fields.noteTitle ?? fields.note,
      })}
      <div className="tb-action">
        <button
          type="button"
          className={phase === 'established' ? 'btn' : 'btn btn-primary'}
          onClick={actionOverride?.onClick ?? onAction}
          disabled={phase === 'negotiating' || actionDisabled === true}
        >
          {actionOverride?.label ?? t(ACTION_KEY_BY_PHASE[phase])}
        </button>
      </div>
    </footer>
  )
}
