//! M2b 主机表单「端口转发」折叠式规则编辑区。
//!
//! - 默认折叠，摘要展示总条数与启用条数；
//! - 支持新增/编辑/删除本地（-L）、远程（-R）、动态 SOCKS5（-D）规则；
//! - 切换类型自动联动默认值：切到 `dynamic` 清空并隐藏目标地址/端口；
//! - 展示 R2 生效时机提示（「下次连接/重连生效」）与回环安全提示；
//! - 全程无原生 alert/confirm/prompt；错误走应用内文本提示。

import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react'
import type { TunnelKind, TunnelRule } from './types'
import { MAX_TUNNEL_RULES, type TunnelRuleErrors } from './validation'

export interface TunnelRulesEditorProps {
  rules: TunnelRule[]
  onChange: (rules: TunnelRule[]) => void
  errorsByRuleId: Record<string, TunnelRuleErrors>
  formError: string | null
  /** 提交校验失败时递增，用于可靠重展开（即便用户此前手动折叠）。 */
  expandRequestId?: number
}

function createDefaultRule(): TunnelRule {
  return {
    id: crypto.randomUUID(),
    kind: 'local',
    bind_host: '127.0.0.1',
    bind_port: 0,
    target_host: '',
    target_port: 0,
    enabled: true,
  }
}

type PortField = 'bind_port' | 'target_port'

function parsePortDraft(raw: string): number {
  const trimmed = raw.trim()
  if (trimmed === '') return Number.NaN
  if (!/^-?\d+$/.test(trimmed)) return Number.NaN
  return Number(trimmed)
}

function defaultPortDisplay(rule: TunnelRule, field: PortField): string {
  const port = rule[field]
  if (Number.isNaN(port)) return ''
  if (port === 0) {
    return field === 'bind_port' && rule.kind === 'remote' ? '0' : ''
  }
  return String(port)
}

export default function TunnelRulesEditor({
  rules,
  onChange,
  errorsByRuleId,
  formError,
  expandRequestId = 0,
}: TunnelRulesEditorProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  // Important #3：保留每条规则的原始端口输入草稿，避免清空 remote bind_port
  // 回弹为 '0' 或输入 '1.5'/'abc' 时被静默抹空。
  const [portDrafts, setPortDrafts] = useState<
    Record<string, { bind_port?: string; target_port?: string }>
  >({})
  const panelId = useId()

  useEffect(() => {
    if (expandRequestId > 0) {
      // oxlint-disable-next-line react/set-state-in-effect -- 提交校验失败需展开规则区暴露字段错误
      setExpanded(true)
    }
  }, [expandRequestId])

  const enabledCount = rules.filter((r) => r.enabled).length
  const summaryLabel =
    rules.length === 0
      ? t('tunnels.editorTitle')
      : t('tunnels.editorTitleCount', { count: rules.length, enabled: enabledCount })

  const updateRule = (ruleId: string, patch: Partial<TunnelRule>): void => {
    onChange(rules.map((rule) => (rule.id === ruleId ? { ...rule, ...patch } : rule)))
  }

  const handlePortChange = (ruleId: string, field: PortField, raw: string): void => {
    setPortDrafts((prev) => ({
      ...prev,
      [ruleId]: { ...prev[ruleId], [field]: raw },
    }))
    updateRule(ruleId, { [field]: parsePortDraft(raw) })
  }

  const getPortDisplay = (rule: TunnelRule, field: PortField): string => {
    const draft = portDrafts[rule.id]?.[field]
    return draft !== undefined ? draft : defaultPortDisplay(rule, field)
  }

  const handleKindChange = (rule: TunnelRule, nextKind: TunnelKind): void => {
    if (nextKind === 'dynamic') {
      setPortDrafts((prev) => {
        const entry = prev[rule.id]
        if (entry === undefined) return prev
        const nextEntry = { ...entry }
        delete nextEntry.target_port
        return { ...prev, [rule.id]: nextEntry }
      })
      updateRule(rule.id, {
        kind: 'dynamic',
        bind_host: rule.bind_host.trim() === '' ? '127.0.0.1' : rule.bind_host,
        target_host: '',
        target_port: 0,
      })
      return
    }
    if (nextKind === 'local') {
      updateRule(rule.id, {
        kind: 'local',
        bind_host: rule.bind_host.trim() === '' ? '127.0.0.1' : rule.bind_host,
      })
      return
    }
    updateRule(rule.id, {
      kind: 'remote',
      bind_host: rule.bind_host.trim() === '' ? '127.0.0.1' : rule.bind_host,
    })
  }

  const handleAdd = (): void => {
    if (rules.length >= MAX_TUNNEL_RULES) return
    const nextRule = createDefaultRule()
    setPortDrafts((prev) => ({
      ...prev,
      [nextRule.id]: { bind_port: '', target_port: '' },
    }))
    onChange([...rules, nextRule])
    setExpanded(true)
  }

  const handleDelete = (ruleId: string): void => {
    setPortDrafts((prev) => {
      if (!(ruleId in prev)) return prev
      const next = { ...prev }
      delete next[ruleId]
      return next
    })
    onChange(rules.filter((rule) => rule.id !== ruleId))
  }

  const atLimit = rules.length >= MAX_TUNNEL_RULES

  return (
    <section className="tunnel-editor" aria-label={t('tunnels.editorTitle')}>
      <button
        type="button"
        className="tunnel-editor-toggle"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((prev) => !prev)}
      >
        {expanded ? (
          <ChevronDown size={14} strokeWidth={1.5} aria-hidden="true" />
        ) : (
          <ChevronRight size={14} strokeWidth={1.5} aria-hidden="true" />
        )}
        <span className="tunnel-editor-summary">{summaryLabel}</span>
      </button>

      {expanded && (
        <div id={panelId} className="tunnel-editor-body">
          <div className="form-note">{t('tunnels.nextConnectHint')}</div>
          <div className="form-note">{t('tunnels.loopbackHint')}</div>

          {formError !== null && (
            <div className="form-error" role="alert">
              {t(`tunnels.${formError}`, { max: MAX_TUNNEL_RULES })}
            </div>
          )}

          {rules.length === 0 ? (
            <div className="tunnel-editor-empty">{t('tunnels.editorEmpty')}</div>
          ) : (
            <div className="tunnel-editor-list">
              {rules.map((rule, index) => {
                const errs = errorsByRuleId[rule.id] ?? {}
                const idPrefix = `${panelId}-${index}`
                const isDynamic = rule.kind === 'dynamic'
                const isRemote = rule.kind === 'remote'
                return (
                  <div
                    key={rule.id}
                    className={`tunnel-rule-card${rule.enabled ? '' : ' disabled'}`}
                    data-testid={`tunnel-rule-card-${index}`}
                  >
                    <div className="tunnel-rule-head">
                      <span className="tunnel-rule-index">#{index + 1}</span>
                      <label className="visually-hidden" htmlFor={`${idPrefix}-kind`}>
                        {t('tunnels.fieldKind')}
                      </label>
                      <select
                        id={`${idPrefix}-kind`}
                        className="input tunnel-rule-kind"
                        aria-label={t('tunnels.ruleKindLabel', { index: index + 1 })}
                        value={rule.kind}
                        onChange={(e) => handleKindChange(rule, e.target.value as TunnelKind)}
                      >
                        <option value="local">{t('tunnels.kindLocalOption')}</option>
                        <option value="remote">{t('tunnels.kindRemoteOption')}</option>
                        <option value="dynamic">{t('tunnels.kindDynamicOption')}</option>
                      </select>
                      <label className="checkbox-item tunnel-rule-enabled">
                        <input
                          type="checkbox"
                          checked={rule.enabled}
                          aria-label={t('tunnels.ruleEnabledLabel', { index: index + 1 })}
                          onChange={(e) => updateRule(rule.id, { enabled: e.target.checked })}
                        />
                        {t('tunnels.enabled')}
                      </label>
                      <button
                        type="button"
                        className="tunnel-rule-delete"
                        aria-label={t('tunnels.deleteRuleLabel', { index: index + 1 })}
                        title={t('tunnels.deleteRule')}
                        onClick={() => handleDelete(rule.id)}
                      >
                        <Trash2 size={14} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                    </div>

                    <div className="tunnel-rule-grid">
                      <div className="field">
                        <label className="field-label" htmlFor={`${idPrefix}-bind-host`}>
                          {t('tunnels.bindHost')}
                        </label>
                        <input
                          id={`${idPrefix}-bind-host`}
                          className="input"
                          value={rule.bind_host}
                          placeholder={isRemote ? '127.0.0.1' : '127.0.0.1 / ::1 / localhost'}
                          onChange={(e) => updateRule(rule.id, { bind_host: e.target.value })}
                        />
                        {errs.bind_host !== undefined && (
                          <span className="field-error" role="alert">
                            {t(`tunnels.${errs.bind_host}`)}
                          </span>
                        )}
                      </div>

                      <div className="field">
                        <label className="field-label" htmlFor={`${idPrefix}-bind-port`}>
                          {t('tunnels.bindPort')}
                        </label>
                        <input
                          id={`${idPrefix}-bind-port`}
                          className="input"
                          type="text"
                          inputMode="numeric"
                          placeholder={isRemote ? t('tunnels.remoteBindPortPlaceholder') : '1–65535'}
                          value={getPortDisplay(rule, 'bind_port')}
                          onChange={(e) => handlePortChange(rule.id, 'bind_port', e.target.value)}
                        />
                        {isRemote && (
                          <span className="form-note">{t('tunnels.remotePortZeroHint')}</span>
                        )}
                        {errs.bind_port !== undefined && (
                          <span className="field-error" role="alert">
                            {t(`tunnels.${errs.bind_port}`)}
                          </span>
                        )}
                      </div>

                      {!isDynamic && (
                        <>
                          <div className="field">
                            <label className="field-label" htmlFor={`${idPrefix}-target-host`}>
                              {t('tunnels.targetHost')}
                            </label>
                            <input
                              id={`${idPrefix}-target-host`}
                              className="input"
                              value={rule.target_host}
                              placeholder="127.0.0.1"
                              onChange={(e) => updateRule(rule.id, { target_host: e.target.value })}
                            />
                            {errs.target_host !== undefined && (
                              <span className="field-error" role="alert">
                                {t(`tunnels.${errs.target_host}`)}
                              </span>
                            )}
                          </div>

                          <div className="field">
                            <label className="field-label" htmlFor={`${idPrefix}-target-port`}>
                              {t('tunnels.targetPort')}
                            </label>
                            <input
                              id={`${idPrefix}-target-port`}
                              className="input"
                              type="text"
                              inputMode="numeric"
                              placeholder="1–65535"
                              value={getPortDisplay(rule, 'target_port')}
                              onChange={(e) =>
                                handlePortChange(rule.id, 'target_port', e.target.value)
                              }
                            />
                            {errs.target_port !== undefined && (
                              <span className="field-error" role="alert">
                                {t(`tunnels.${errs.target_port}`)}
                              </span>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          <div className="tunnel-editor-actions">
            <button
              type="button"
              className="btn tunnel-add-btn"
              disabled={atLimit}
              onClick={handleAdd}
            >
              <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
              {t('tunnels.addRule')}
            </button>
            {atLimit && (
              <span className="form-note">{t('tunnels.errMaxRules', { max: MAX_TUNNEL_RULES })}</span>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
