//! 图签栏（常驻状态栏，design-spec §3/§9）：七格（名称/主机:端口/认证/指纹/
//! 上次会话/状态/备注）+ 动作位；动作语义随会话状态切换（§7.3）：
//! 未校验=[接通↵] 协商中=禁用 已建立=[新开↵] 失败=[重试↵] 断开=[重连↵]。
//! 字段由上层按两态规则填充（未连接=选中行；已连接=活动会话）。

import { useTranslation } from 'react-i18next'

/** 图签会话状态（§6 状态格着色语义）。 */
export type TitlePhase = 'unverified' | 'negotiating' | 'established' | 'failed' | 'disconnected'

export interface TitleBlockFields {
  name: string
  hostPort: string
  authLabel: string
  fingerprint: string
  lastSession: string
  note: string
}

export interface TitleBlockProps {
  fields: TitleBlockFields
  phase: TitlePhase
  /** 状态格覆写文本（如"已建立 + HH:mm:ss"、"失败 · 原因"）；缺省按 phase 取 i18n 文案。 */
  statusText?: string
  /** 动作位点击（接通/新开/重试/重连；协商中禁用）。 */
  onAction: () => void
  /** 无选中且无会话时动作位禁用。 */
  actionDisabled?: boolean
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

export default function TitleBlock({ fields, phase, statusText, onAction, actionDisabled }: TitleBlockProps) {
  const { t } = useTranslation()
  const statusValue = statusText ?? t(STATUS_KEY_BY_PHASE[phase])
  const cell = (label: string, value: string, grow = false): React.ReactNode => (
    <div className={`tb-cell${grow ? ' grow' : ''}`}>
      <span className="tb-label">{label}</span>
      <span className="tb-value" title={value}>
        {value}
      </span>
    </div>
  )

  return (
    <footer className="titleblock" aria-label={t('titleblock.title')}>
      {cell(t('titleblock.name'), fields.name, true)}
      {cell(t('titleblock.host'), fields.hostPort)}
      {cell(t('titleblock.auth'), fields.authLabel)}
      {cell(t('titleblock.fingerprint'), fields.fingerprint)}
      {cell(t('titleblock.lastSession'), fields.lastSession)}
      <div className="tb-cell status grow">
        <span className="tb-label">{t('titleblock.status')}</span>
        <span className={`tb-value ${phase}`}>{statusValue}</span>
      </div>
      {cell(t('titleblock.note'), fields.note, true)}
      <div className="tb-action">
        <button
          type="button"
          className="btn btn-primary"
          onClick={onAction}
          disabled={phase === 'negotiating' || actionDisabled === true}
        >
          {t(ACTION_KEY_BY_PHASE[phase])}
        </button>
      </div>
    </footer>
  )
}
