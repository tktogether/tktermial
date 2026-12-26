//! M3 B3（M3a）共享「两步验证（TOTP）」折叠编辑区。
//!
//! 复用于凭证库（`CredentialForm`）与主机表单（`ConnectionForm`，仅新建或
//! 编辑本机 `host-owned` 凭证时挂载）。
//!
//! 安全纪律：
//! - 既有已配置 TOTP 绝不回显 secret，仅展示非秘密元数据徽章；
//! - `otpauth://` URI 与 Base32 密钥输入默认掩码（`type="password"`）并带显隐切换；
//! - 「预览验证码」仅由用户显式点击触发，绝不自动轮询；折叠、切换凭证、
//!   切换为「清除」或 `previewResetToken` 变更（如凭证库锁定）时立即清空内存态验证码；
//! - 「复制验证码」强制复用既有 `writeClipboardText`（严禁裸调 `navigator.clipboard`）；
//! - `bindingState === 'legacy_unconfirmed'` 或预览结果 `bindingWarning === true` 时
//!   必须显式展示「目标绑定尚未确认，远端自动填充已禁用」；
//! - 全部错误通过 `totpErrorMessageKey` 映射为本地化中文文案，绝不回显秘密或 URI。

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight, Copy, Eye, EyeOff } from 'lucide-react'
import { writeClipboardText } from '../terminal/clipboard'
import type { CredentialSummary } from '../connections/store'
import {
  TOTP_DEFAULT_ALGORITHM,
  TOTP_DEFAULT_DIGITS,
  TOTP_DEFAULT_PERIOD,
  TOTP_MAX_PERIOD,
  TOTP_MIN_PERIOD,
  formatTotpBadge,
  parseTotpUri,
  previewTotpCode,
  totpErrorMessageKey,
} from './api'
import type {
  TotpAlgorithm,
  TotpDigits,
  TotpInput,
  TotpPreviewResult,
  TotpUriMetadata,
} from './types'

export interface TotpEditorSectionProps {
  value: TotpInput
  onChange: (next: TotpInput) => void
  /** 既有凭证摘要（仅非秘密元数据；新建传 null/undefined）。 */
  credential?: CredentialSummary | null
  /** host-owned 绑定状态（由 ConnectionForm 传入，用于 legacy_unconfirmed 警示）。 */
  bindingState?: 'shared' | 'confirmed' | 'legacy_unconfirmed' | 'missing' | null
  /** 外部表单提交校验错误（i18n key 或已本地化文案）。 */
  error?: string | null
  /** 提交校验失败时递增，强制展开编辑区以暴露错误。 */
  expandRequestId?: number
  /** 外部令牌变化时立即清空预览验证码内存态（如凭证库锁回）。 */
  previewResetToken?: number
}

function defaultBase32(): TotpInput {
  return {
    mode: 'base32',
    secretB32: '',
    issuer: '',
    account: '',
    algorithm: TOTP_DEFAULT_ALGORITHM,
    digits: TOTP_DEFAULT_DIGITS,
    period: TOTP_DEFAULT_PERIOD,
  }
}

export default function TotpEditorSection({
  value,
  onChange,
  credential = null,
  bindingState = null,
  error = null,
  expandRequestId = 0,
  previewResetToken = 0,
}: TotpEditorSectionProps) {
  const { t } = useTranslation()
  const panelId = useId()
  const hasSavedTotp = credential?.has_totp === true
  const credentialId = credential?.id ?? null

  const [expanded, setExpanded] = useState(false)
  const [lastExpandRequestId, setLastExpandRequestId] = useState(expandRequestId)
  if (lastExpandRequestId !== expandRequestId) {
    setLastExpandRequestId(expandRequestId)
    if (expandRequestId > 0) setExpanded(true)
  }

  // 替换子方式记忆（用于既有 TOTP 切换「替换」单选时的默认方式）
  const [replaceKind, setReplaceKind] = useState<'uri' | 'base32'>('base32')
  const [showUri, setShowUri] = useState(false)
  const [showSecret, setShowSecret] = useState(false)

  // URI 解析非秘密元数据状态
  const [parsing, setParsing] = useState(false)
  const [parsedMeta, setParsedMeta] = useState<TotpUriMetadata | null>(null)
  const [parseErrorKey, setParseErrorKey] = useState<string | null>(null)

  // 一次性预览验证码内存态（严禁自动轮询；收起/切换凭证/锁定/清除即清空）
  const [previewLoading, setPreviewLoading] = useState(false)
  const [preview, setPreview] = useState<TotpPreviewResult | null>(null)
  const [previewErrorKey, setPreviewErrorKey] = useState<string | null>(null)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const previewScopeKey = `${credentialId ?? ''}|${previewResetToken}`
  const [lastPreviewScopeKey, setLastPreviewScopeKey] = useState(previewScopeKey)
  if (lastPreviewScopeKey !== previewScopeKey) {
    setLastPreviewScopeKey(previewScopeKey)
    setPreview(null)
    setPreviewErrorKey(null)
    setCopyState('idle')
    setPreviewLoading(false)
    setParsing(false)
    setParsedMeta(null)
    setParseErrorKey(null)
  }

  const activeScopeRef = useRef(previewScopeKey)
  const previewRequestGenRef = useRef(0)
  const parseRequestGenRef = useRef(0)
  const copyRequestGenRef = useRef(0)

  // 凭证或外部重置令牌切换时同步递增全部异步请求代际，杜绝跨凭证串显与陈旧回调回写
  useLayoutEffect(() => {
    activeScopeRef.current = previewScopeKey
    previewRequestGenRef.current += 1
    parseRequestGenRef.current += 1
    copyRequestGenRef.current += 1
  }, [previewScopeKey])

  const invalidateParse = (): void => {
    parseRequestGenRef.current += 1
    setParsing(false)
  }

  const invalidateCopy = (): void => {
    copyRequestGenRef.current += 1
    setCopyState('idle')
  }

  const clearPreviewState = (): void => {
    copyRequestGenRef.current += 1
    setPreview(null)
    setPreviewErrorKey(null)
    setCopyState('idle')
  }

  const handleToggle = (): void => {
    setExpanded((prev) => {
      const next = !prev
      if (!next) {
        previewRequestGenRef.current += 1
        setPreviewLoading(false)
        invalidateParse()
        clearPreviewState()
      }
      return next
    })
  }

  const handleSelectKeep = (): void => {
    invalidateParse()
    invalidateCopy()
    setParseErrorKey(null)
    setParsedMeta(null)
    onChange({ mode: 'keep' })
  }

  const handleSelectReplace = (kind: 'uri' | 'base32'): void => {
    setReplaceKind(kind)
    invalidateParse()
    invalidateCopy()
    setParseErrorKey(null)
    setParsedMeta(null)
    if (kind === 'uri') {
      onChange({ mode: 'uri', uri: '' })
    } else {
      onChange(defaultBase32())
    }
  }

  const handleToggleClear = (checked: boolean): void => {
    invalidateParse()
    setParseErrorKey(null)
    setParsedMeta(null)
    if (checked) {
      previewRequestGenRef.current += 1
      setPreviewLoading(false)
      clearPreviewState()
      onChange({ mode: 'clear' })
    } else {
      onChange({ mode: 'keep' })
    }
  }

  const handleParseUri = (): void => {
    if (value.mode !== 'uri' || parsing) return
    const trimmed = value.uri.trim()
    if (trimmed.length === 0) {
      setParsedMeta(null)
      setParseErrorKey('totp.errUriRequired')
      return
    }
    const gen = parseRequestGenRef.current + 1
    const reqScopeKey = previewScopeKey
    parseRequestGenRef.current = gen
    setParsing(true)
    setParseErrorKey(null)
    setParsedMeta(null)
    void parseTotpUri(trimmed)
      .then((meta) => {
        if (
          !mountedRef.current ||
          activeScopeRef.current !== reqScopeKey ||
          parseRequestGenRef.current !== gen
        ) {
          return
        }
        setParsedMeta(meta)
        setParseErrorKey(null)
      })
      .catch((err: unknown) => {
        if (
          !mountedRef.current ||
          activeScopeRef.current !== reqScopeKey ||
          parseRequestGenRef.current !== gen
        ) {
          return
        }
        setParsedMeta(null)
        setParseErrorKey(totpErrorMessageKey(err))
      })
      .finally(() => {
        if (
          mountedRef.current &&
          activeScopeRef.current === reqScopeKey &&
          parseRequestGenRef.current === gen
        ) {
          setParsing(false)
        }
      })
  }

  const handlePreviewCode = (): void => {
    if (credentialId === null || !hasSavedTotp || previewLoading) return
    const gen = previewRequestGenRef.current + 1
    const reqScopeKey = previewScopeKey
    previewRequestGenRef.current = gen
    invalidateCopy()
    setPreviewLoading(true)
    setPreviewErrorKey(null)
    void previewTotpCode(credentialId)
      .then((result) => {
        if (
          !mountedRef.current ||
          activeScopeRef.current !== reqScopeKey ||
          previewRequestGenRef.current !== gen
        ) {
          return
        }
        setPreview(result)
        setPreviewErrorKey(null)
      })
      .catch((err: unknown) => {
        if (
          !mountedRef.current ||
          activeScopeRef.current !== reqScopeKey ||
          previewRequestGenRef.current !== gen
        ) {
          return
        }
        setPreview(null)
        setPreviewErrorKey(totpErrorMessageKey(err))
      })
      .finally(() => {
        if (
          mountedRef.current &&
          activeScopeRef.current === reqScopeKey &&
          previewRequestGenRef.current === gen
        ) {
          setPreviewLoading(false)
        }
      })
  }

  const handleCopyCode = (): void => {
    if (preview === null || preview.code.length === 0) return
    const gen = copyRequestGenRef.current + 1
    const reqScopeKey = previewScopeKey
    copyRequestGenRef.current = gen
    void writeClipboardText(preview.code, { sensitive: true }).then((ok) => {
      if (
        !mountedRef.current ||
        activeScopeRef.current !== reqScopeKey ||
        copyRequestGenRef.current !== gen
      ) {
        return
      }
      setCopyState(ok ? 'copied' : 'failed')
    })
  }

  const isReplacing = value.mode === 'uri' || value.mode === 'base32'
  const isClearing = value.mode === 'clear'
  const showBindingWarning =
    bindingState === 'legacy_unconfirmed' || preview?.bindingWarning === true

  return (
    <section className="totp-editor" aria-label={t('totp.sectionTitle')}>
      <button
        type="button"
        className="totp-editor-toggle"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={handleToggle}
      >
        {expanded ? (
          <ChevronDown size={14} strokeWidth={1.5} aria-hidden="true" />
        ) : (
          <ChevronRight size={14} strokeWidth={1.5} aria-hidden="true" />
        )}
        <span className="totp-editor-summary">{t('totp.sectionTitle')}</span>
        {hasSavedTotp && (
          <span className="totp-cred-badges">
            <span className="totp-badge">{formatTotpBadge(credential)}</span>
            {credential.totp_weak_secret === true && (
              <span className="totp-badge totp-badge-weak">{t('totp.weakSecretBadge')}</span>
            )}
          </span>
        )}
      </button>

      {expanded && (
        <div id={panelId} className="totp-editor-body">
          {hasSavedTotp && (
            <>
              <div className="totp-meta-row">
                <span>{t('totp.configuredKeepNote')}</span>
                <span className="totp-badge">{formatTotpBadge(credential)}</span>
                {credential.totp_algorithm != null && (
                  <span className="totp-badge">{credential.totp_algorithm.toUpperCase()}</span>
                )}
                {credential.totp_issuer != null && credential.totp_issuer.length > 0 && (
                  <span className="totp-meta-text">
                    {t('totp.metaIssuer', { issuer: credential.totp_issuer })}
                  </span>
                )}
                {credential.totp_account != null && credential.totp_account.length > 0 && (
                  <span className="totp-meta-text">
                    {t('totp.metaAccount', { account: credential.totp_account })}
                  </span>
                )}
              </div>

              {credential.totp_weak_secret === true && (
                <div className="form-warning" role="note">
                  {t('totp.weakSecretWarning')}
                </div>
              )}

              {showBindingWarning && (
                <div className="form-warning" role="note">
                  {t('totp.bindingUnconfirmedWarning')}
                </div>
              )}

              <div className="inline-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={previewLoading || isClearing}
                  onClick={handlePreviewCode}
                >
                  {previewLoading ? t('totp.previewLoading') : t('totp.previewBtn')}
                </button>
                {preview !== null && (
                  <button
                    type="button"
                    className="btn"
                    onClick={clearPreviewState}
                  >
                    {t('totp.previewHide')}
                  </button>
                )}
              </div>

              {previewErrorKey !== null && (
                <div className="form-error" role="alert">
                  {t(previewErrorKey)}
                </div>
              )}

              {preview !== null && (
                <div className="totp-preview-box">
                  <span className="totp-preview-code" data-testid="totp-preview-code">
                    {preview.code}
                  </span>
                  <span className="totp-preview-meta">
                    {t('totp.previewRemaining', {
                      remaining: preview.remainingSeconds,
                      period: preview.period,
                    })}
                  </span>
                  <button
                    type="button"
                    className="btn"
                    onClick={handleCopyCode}
                  >
                    <Copy size={13} strokeWidth={1.5} aria-hidden="true" />
                    {' '}
                    {copyState === 'copied'
                      ? t('totp.copiedCode')
                      : copyState === 'failed'
                        ? t('totp.copyFailed')
                        : t('totp.copyCode')}
                  </button>
                </div>
              )}

              <label className="checkbox-item">
                <input
                  type="checkbox"
                  checked={isClearing}
                  onChange={(e) => handleToggleClear(e.target.checked)}
                />
                {t('totp.clearCheckbox')}
              </label>

              <div className="radio-row" role="radiogroup" aria-label={t('totp.sectionTitle')}>
                <label className="radio-item">
                  <input
                    type="radio"
                    name={`${panelId}-mode`}
                    checked={value.mode === 'keep'}
                    disabled={isClearing}
                    onChange={handleSelectKeep}
                  />
                  {t('totp.modeKeep')}
                </label>
                <label className="radio-item">
                  <input
                    type="radio"
                    name={`${panelId}-mode`}
                    checked={isReplacing}
                    disabled={isClearing}
                    onChange={() => handleSelectReplace(replaceKind)}
                  />
                  {t('totp.modeReplace')}
                </label>
              </div>

              {isReplacing && !isClearing && (
                <div className="radio-row" role="radiogroup" aria-label={t('totp.modeReplace')}>
                  <label className="radio-item">
                    <input
                      type="radio"
                      name={`${panelId}-replace-kind`}
                      checked={value.mode === 'base32'}
                      onChange={() => handleSelectReplace('base32')}
                    />
                    {t('totp.modeBase32')}
                  </label>
                  <label className="radio-item">
                    <input
                      type="radio"
                      name={`${panelId}-replace-kind`}
                      checked={value.mode === 'uri'}
                      onChange={() => handleSelectReplace('uri')}
                    />
                    {t('totp.modeUri')}
                  </label>
                </div>
              )}
            </>
          )}

          {!hasSavedTotp && (
            <div className="radio-row" role="radiogroup" aria-label={t('totp.sectionTitle')}>
              <label className="radio-item">
                <input
                  type="radio"
                  name={`${panelId}-mode`}
                  checked={value.mode === 'keep' || value.mode === 'clear'}
                  onChange={handleSelectKeep}
                />
                {t('totp.modeNone')}
              </label>
              <label className="radio-item">
                <input
                  type="radio"
                  name={`${panelId}-mode`}
                  checked={value.mode === 'uri'}
                  onChange={() => handleSelectReplace('uri')}
                />
                {t('totp.modeUri')}
              </label>
              <label className="radio-item">
                <input
                  type="radio"
                  name={`${panelId}-mode`}
                  checked={value.mode === 'base32'}
                  onChange={() => handleSelectReplace('base32')}
                />
                {t('totp.modeBase32')}
              </label>
            </div>
          )}

          {value.mode === 'uri' && !isClearing && (
            <div className="field">
              <label className="field-label" htmlFor={`${panelId}-uri`}>
                {t('totp.uriLabel')}
              </label>
              <div className="totp-input-row">
                <input
                  id={`${panelId}-uri`}
                  className="input"
                  type={showUri ? 'text' : 'password'}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t('totp.uriPlaceholder')}
                  value={value.uri}
                  onChange={(e) => {
                    invalidateParse()
                    setParsedMeta(null)
                    setParseErrorKey(null)
                    onChange({ mode: 'uri', uri: e.target.value })
                  }}
                />
                <button
                  type="button"
                  className="totp-icon-btn"
                  aria-label={t(showUri ? 'totp.hideSecret' : 'totp.showSecret')}
                  title={t(showUri ? 'totp.hideSecret' : 'totp.showSecret')}
                  onClick={() => setShowUri((prev) => !prev)}
                >
                  {showUri ? (
                    <EyeOff size={14} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <Eye size={14} strokeWidth={1.5} aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={parsing}
                  onClick={handleParseUri}
                >
                  {parsing ? t('totp.parsingUri') : t('totp.parseUri')}
                </button>
              </div>
              {parseErrorKey !== null && (
                <div className="form-error" role="alert">
                  {t(parseErrorKey)}
                </div>
              )}
              {parsedMeta !== null && (
                <div className="totp-parsed-card" data-testid="totp-parsed-meta">
                  <div className="totp-meta-row">
                    <strong>{t('totp.parsedSummary')}</strong>
                    <span className="totp-badge">{parsedMeta.algorithm.toUpperCase()}</span>
                    <span className="totp-badge">
                      {t('totp.parsedBadge', { digits: parsedMeta.digits, period: parsedMeta.period })}
                    </span>
                    <span className="totp-badge">
                      {t('totp.parsedBitLength', { bits: parsedMeta.bitLength })}
                    </span>
                  </div>
                  {parsedMeta.issuer !== null && parsedMeta.issuer.length > 0 && (
                    <div>{t('totp.metaIssuer', { issuer: parsedMeta.issuer })}</div>
                  )}
                  {parsedMeta.account !== null && parsedMeta.account.length > 0 && (
                    <div>{t('totp.metaAccount', { account: parsedMeta.account })}</div>
                  )}
                  {parsedMeta.weakSecretWarning && (
                    <div className="form-warning" role="note">
                      {t('totp.weakSecretWarning')}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {value.mode === 'base32' && !isClearing && (
            <>
              <div className="field">
                <label className="field-label" htmlFor={`${panelId}-secret`}>
                  {t('totp.secretLabel')}
                </label>
                <div className="totp-input-row">
                  <input
                    id={`${panelId}-secret`}
                    className="input"
                    type={showSecret ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t('totp.secretPlaceholder')}
                    value={value.secretB32}
                    onChange={(e) => onChange({ ...value, secretB32: e.target.value })}
                  />
                  <button
                    type="button"
                    className="totp-icon-btn"
                    aria-label={t(showSecret ? 'totp.hideSecret' : 'totp.showSecret')}
                    title={t(showSecret ? 'totp.hideSecret' : 'totp.showSecret')}
                    onClick={() => setShowSecret((prev) => !prev)}
                  >
                    {showSecret ? (
                      <EyeOff size={14} strokeWidth={1.5} aria-hidden="true" />
                    ) : (
                      <Eye size={14} strokeWidth={1.5} aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              <div className="totp-param-grid">
                <div className="field">
                  <label className="field-label" htmlFor={`${panelId}-algorithm`}>
                    {t('totp.algorithmLabel')}
                  </label>
                  <select
                    id={`${panelId}-algorithm`}
                    className="input"
                    value={value.algorithm ?? TOTP_DEFAULT_ALGORITHM}
                    onChange={(e) =>
                      onChange({ ...value, algorithm: e.target.value as TotpAlgorithm })
                    }
                  >
                    <option value="sha1">SHA-1</option>
                    <option value="sha256">SHA-256</option>
                    <option value="sha512">SHA-512</option>
                  </select>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor={`${panelId}-digits`}>
                    {t('totp.digitsLabel')}
                  </label>
                  <select
                    id={`${panelId}-digits`}
                    className="input"
                    value={String(value.digits ?? TOTP_DEFAULT_DIGITS)}
                    onChange={(e) =>
                      onChange({ ...value, digits: Number(e.target.value) as TotpDigits })
                    }
                  >
                    <option value="6">{t('totp.digitsOption', { count: 6 })}</option>
                    <option value="8">{t('totp.digitsOption', { count: 8 })}</option>
                  </select>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor={`${panelId}-period`}>
                    {t('totp.periodLabel')}
                  </label>
                  <input
                    id={`${panelId}-period`}
                    className="input"
                    type="number"
                    min={TOTP_MIN_PERIOD}
                    max={TOTP_MAX_PERIOD}
                    value={
                      value.period === undefined
                        ? TOTP_DEFAULT_PERIOD
                        : Number.isFinite(value.period)
                          ? value.period
                          : ''
                    }
                    onChange={(e) => {
                      const raw = e.target.value
                      const parsed = raw === '' ? Number.NaN : Number(raw)
                      onChange({ ...value, period: parsed })
                    }}
                  />
                </div>
              </div>
              <div className="form-note">{t('totp.periodHint')}</div>

              <div className="totp-param-grid">
                <div className="field">
                  <label className="field-label" htmlFor={`${panelId}-issuer`}>
                    {t('totp.issuerLabel')}
                  </label>
                  <input
                    id={`${panelId}-issuer`}
                    className="input"
                    value={value.issuer ?? ''}
                    onChange={(e) => onChange({ ...value, issuer: e.target.value })}
                  />
                </div>

                <div className="field">
                  <label className="field-label" htmlFor={`${panelId}-account`}>
                    {t('totp.accountLabel')}
                  </label>
                  <input
                    id={`${panelId}-account`}
                    className="input"
                    value={value.account ?? ''}
                    onChange={(e) => onChange({ ...value, account: e.target.value })}
                  />
                </div>
              </div>
            </>
          )}

          {error !== null && (
            <div className="form-error" role="alert">
              {error}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
