//! M3 B5（M3b-2）零依赖纯内联响应式 SVG 趋势折线图。
//!
//! 约束：
//! - 严禁引入任何第三方图表库；
//! - 严禁硬编码色值（全部描边/网格均经 `tokens.css` CSS 变量传入）；
//! - 任意空值 / 单点 / 非有限值（`NaN`/`Infinity`）均安全处理，path 中绝不产生 `NaN`。

import { MONITOR_MAX_HISTORY_POINTS } from './types'

export interface SparklineSeries {
  id: string
  label: string
  /** 与历史点对应的数值序列，`null` 表示该点无有效值（断线跳过）。 */
  values: ReadonlyArray<number | null>
  /** 当前展示值文本（tabular-nums）。 */
  valueText: string
  /** CSS 变量描边色（如 `var(--accent)`、`var(--green)`、`var(--green-text)`）。 */
  stroke: string
}

export interface SparklineChartProps {
  title: string
  ariaLabel: string
  series: ReadonlyArray<SparklineSeries>
  /** 固定 Y 轴上限（如 100）；不传则按全部有限数据动态缩放。 */
  maxValue?: number
  /** 动态缩放时的最小 Y 轴上限（如 1024 B/s）。 */
  minMaxValue?: number
  /** Y 轴上限格式化（默认显示百分比或字节速率由调用方传入）。 */
  maxLabel?: string
  /** 基于图表内部真实 `effectiveMax` 动态格式化 Y 轴上限标签，保证标签与坐标轴单源一致。 */
  formatMaxLabel?: (maxValue: number) => string
  /** 无有效数据点时的居中提示文案。 */
  emptyText?: string
  /** 覆盖提示（如网络等待基准差值时仅覆盖网络图区）。 */
  noticeText?: string
  testId?: string
}

const VIEW_WIDTH = 260
const VIEW_HEIGHT = 76
const PAD_TOP = 6
const PAD_RIGHT = 6
const PAD_BOTTOM = 6
const PAD_LEFT = 6

function isValidNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function buildLinePath(
  values: ReadonlyArray<number | null>,
  capacity: number,
  yMax: number,
): { path: string; points: Array<{ x: number; y: number }>; lastPoint: { x: number; y: number } | null } {
  const plotW = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT
  const plotH = VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM
  const safeMax = Number.isFinite(yMax) && yMax > 0 ? yMax : 1
  const denom = Math.max(1, capacity - 1)
  // 右对齐：最新点始终靠右，不足 60 点时依次向左展开。
  const startIndex = Math.max(0, capacity - values.length)

  const segments: string[] = []
  const points: Array<{ x: number; y: number }> = []
  let penDown = false

  for (let i = 0; i < values.length; i += 1) {
    const raw = values[i]
    if (!isValidNumber(raw)) {
      penDown = false
      continue
    }
    const clamped = Math.max(0, Math.min(safeMax, raw))
    const x = PAD_LEFT + ((startIndex + i) / denom) * plotW
    const y = PAD_TOP + (1 - clamped / safeMax) * plotH
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      penDown = false
      continue
    }
    const rx = Number(x.toFixed(2))
    const ry = Number(y.toFixed(2))
    points.push({ x: rx, y: ry })
    if (!penDown) {
      segments.push(`M ${rx} ${ry}`)
      penDown = true
    } else {
      segments.push(`L ${rx} ${ry}`)
    }
  }

  return {
    path: segments.join(' '),
    points,
    lastPoint: points.length > 0 ? points[points.length - 1] : null,
  }
}

export default function SparklineChart({
  title,
  ariaLabel,
  series,
  maxValue,
  minMaxValue = 1024,
  maxLabel,
  formatMaxLabel,
  emptyText,
  noticeText,
  testId,
}: SparklineChartProps) {
  let computedMax = 0
  let maxLen = 0
  let hasAnyValidPoint = false

  for (const s of series) {
    if (s.values.length > maxLen) maxLen = s.values.length
    for (const v of s.values) {
      if (isValidNumber(v)) {
        hasAnyValidPoint = true
        if (v > computedMax) computedMax = v
      }
    }
  }

  const effectiveMax =
    isValidNumber(maxValue) && maxValue > 0
      ? maxValue
      : Math.max(minMaxValue, computedMax > 0 ? computedMax * 1.15 : minMaxValue)
  const resolvedMaxLabel =
    maxLabel ?? (formatMaxLabel !== undefined ? formatMaxLabel(effectiveMax) : undefined)

  const capacity = Math.max(2, Math.min(MONITOR_MAX_HISTORY_POINTS, Math.max(maxLen, 2)))
  const gridYMid = Number((PAD_TOP + (VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM) / 2).toFixed(2))
  const gridYBottom = VIEW_HEIGHT - PAD_BOTTOM

  return (
    <section className="monitor-chart-card" data-testid={testId}>
      <div className="monitor-chart-head">
        <span className="monitor-chart-title">{title}</span>
        {resolvedMaxLabel !== undefined && (
          <span className="monitor-chart-scale">{resolvedMaxLabel}</span>
        )}
      </div>
      <div className="monitor-chart-legend">
        {series.map((s) => (
          <span key={s.id} className="monitor-chart-legend-item">
            <span
              className="monitor-chart-swatch"
              style={{ background: s.stroke }}
              aria-hidden="true"
            />
            <span className="monitor-chart-legend-label">{s.label}</span>
            <span className="monitor-chart-legend-value">{s.valueText}</span>
          </span>
        ))}
      </div>
      <div className="monitor-chart-canvas">
        <svg
          className="monitor-sparkline-svg"
          viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={ariaLabel}
        >
          <line
            x1={PAD_LEFT}
            y1={PAD_TOP}
            x2={VIEW_WIDTH - PAD_RIGHT}
            y2={PAD_TOP}
            stroke="var(--line)"
            strokeWidth="1"
            strokeDasharray="2 3"
          />
          <line
            x1={PAD_LEFT}
            y1={gridYMid}
            x2={VIEW_WIDTH - PAD_RIGHT}
            y2={gridYMid}
            stroke="var(--line)"
            strokeWidth="1"
            strokeDasharray="2 3"
          />
          <line
            x1={PAD_LEFT}
            y1={gridYBottom}
            x2={VIEW_WIDTH - PAD_RIGHT}
            y2={gridYBottom}
            stroke="var(--line)"
            strokeWidth="1"
          />
          {series.map((s) => {
            const { path, points, lastPoint } = buildLinePath(s.values, capacity, effectiveMax)
            return (
              <g key={s.id}>
                {points.length >= 2 && path.length > 0 && (
                  <path
                    d={path}
                    fill="none"
                    stroke={s.stroke}
                    strokeWidth="1.75"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
                {lastPoint !== null && (
                  <circle
                    cx={lastPoint.x}
                    cy={lastPoint.y}
                    r="2.4"
                    fill={s.stroke}
                    data-testid={testId ? `${testId}-${s.id}-dot` : undefined}
                  />
                )}
              </g>
            )
          })}
        </svg>
        {noticeText !== undefined ? (
          <div className="monitor-chart-overlay" data-testid={testId ? `${testId}-notice` : undefined}>
            {noticeText}
          </div>
        ) : !hasAnyValidPoint && emptyText !== undefined ? (
          <div className="monitor-chart-overlay" data-testid={testId ? `${testId}-empty` : undefined}>
            {emptyText}
          </div>
        ) : null}
      </div>
    </section>
  )
}
