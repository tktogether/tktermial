//! M3 B6（M3b-3）自定义高亮规则模型与真线性匹配器（与 `core/src/highlight.rs` 100% 同构）。
//!
//! 关键约束：
//! - 字段名与 Rust 线格式严格一致：`match_mode` / `preset` / `case_sensitive` / `enabled`，
//!   枚举一律 `snake_case`（绝不使用旧草稿 `tone`）；
//! - Unicode codepoint 对齐：全部索引均基于 `Array.from(str)` 标量值下标；
//! - `**` → `*` 规范化、按未转义 `*` 分段字面量贪心首次命中；
//! - 无 `?` 且大小写敏感的纯字面量段走原生 `indexOf` 真 `O(N+M)` 快速路径，并按实际扫描
//!   字符数扣减预算，防止长单段饿死后续规则；
//! - 单帧总操作步数预算 `MAX_OPS_PER_FRAME = 50_000`。

export const MAX_HIGHLIGHT_RULES = 64
export const MAX_NAME_CHARS = 64
export const MAX_PATTERN_CHARS = 128
export const MAX_OPS_PER_FRAME = 50_000
export const MAX_SCAN_CHARS_PER_LINE = 500
export const MAX_HITS_PER_RULE_PER_LINE = 8

export type HighlightPreset = 'info' | 'success' | 'warning' | 'danger' | 'accent' | 'muted'
export const HIGHLIGHT_PRESETS: readonly HighlightPreset[] = [
  'info',
  'success',
  'warning',
  'danger',
  'accent',
  'muted',
]

export type HighlightMatchMode = 'literal' | 'wildcard'
export type HighlightLoadState = 'ok' | 'missing' | 'corrupt' | 'unsupported_version' | 'io'
export type HighlightErrorCode =
  | 'app_locked'
  | 'invalid_rule'
  | 'too_many_rules'
  | 'corrupt'
  | 'unsupported_version'
  | 'reparse_point'
  | 'io'

/** 与 `core/src/highlight.rs` `HighlightRule` 序列化格式严格一致（snake_case 字段）。 */
export interface HighlightRule {
  id: string
  name: string
  pattern: string
  match_mode: HighlightMatchMode
  preset: HighlightPreset
  case_sensitive: boolean
  enabled: boolean
}

export interface OpsBudget {
  remaining: number
}

type WildToken = { readonly kind: 'char'; readonly value: string } | { readonly kind: 'any' }

function isForbiddenTargetChar(ch: string): boolean {
  const cp = ch.codePointAt(0)
  if (cp === undefined) return false
  if (cp <= 0x1f || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) return true
  if (
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    cp === 0x200e ||
    cp === 0x200f ||
    cp === 0xfeff ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  ) {
    return true
  }
  return false
}

/**
 * 校验并规范化 wildcard 模式：拒绝末尾孤立 `\`，将连续未转义 `**` 合并为单个 `*`
 * （保留 `\*` / `\?` / `\\` 转义）。
 */
export function normalizeWildcardPattern(pattern: string): string | null {
  const cps = Array.from(pattern)
  let out = ''
  let prevUnescapedStar = false
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i]
    if (ch === '\\') {
      if (i + 1 >= cps.length) return null
      out += '\\' + cps[i + 1]
      i++
      prevUnescapedStar = false
    } else if (ch === '*') {
      if (!prevUnescapedStar) {
        out += '*'
        prevUnescapedStar = true
      }
    } else {
      out += ch
      prevUnescapedStar = false
    }
  }
  return out
}

export type RuleValidationIssue =
  | 'name_empty'
  | 'name_too_long'
  | 'name_forbidden'
  | 'pattern_empty'
  | 'pattern_too_long'
  | 'pattern_forbidden'
  | 'invalid_wildcard_escape'

/** 前端校验单条规则（与 Rust `validate_and_normalize_rule` 同步）。 */
export function validateHighlightRule(rule: {
  name: string
  pattern: string
  match_mode: HighlightMatchMode
}): RuleValidationIssue | null {
  const nameCps = Array.from(rule.name)
  if (nameCps.length === 0 || rule.name.trim().length === 0) return 'name_empty'
  if (nameCps.length > MAX_NAME_CHARS) return 'name_too_long'
  if (nameCps.some(isForbiddenTargetChar)) return 'name_forbidden'

  const patternCps = Array.from(rule.pattern)
  if (patternCps.length === 0) return 'pattern_empty'
  if (patternCps.length > MAX_PATTERN_CHARS) return 'pattern_too_long'
  if (patternCps.some(isForbiddenTargetChar)) return 'pattern_forbidden'

  if (rule.match_mode === 'wildcard' && normalizeWildcardPattern(rule.pattern) === null) {
    return 'invalid_wildcard_escape'
  }
  return null
}

function compileSegments(pattern: string, mode: HighlightMatchMode): WildToken[][] {
  if (mode === 'literal') {
    const cps = Array.from(pattern)
    if (cps.length === 0) return []
    return [cps.map((value) => ({ kind: 'char', value }))]
  }

  const cps = Array.from(pattern)
  const segments: WildToken[][] = []
  let current: WildToken[] = []
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i]
    if (ch === '\\') {
      if (i + 1 >= cps.length) return []
      current.push({ kind: 'char', value: cps[i + 1] })
      i++
    } else if (ch === '*') {
      if (current.length > 0) {
        segments.push(current)
        current = []
      }
    } else if (ch === '?') {
      current.push({ kind: 'any' })
    } else {
      current.push({ kind: 'char', value: ch })
    }
  }
  if (current.length > 0) {
    segments.push(current)
  }
  return segments
}

function segmentAsLiteral(seg: readonly WildToken[]): string | null {
  let out = ''
  for (const tok of seg) {
    if (tok.kind === 'any') return null
    out += tok.value
  }
  return out
}

function binarySearchOffset(offsets: readonly number[], target: number): number {
  let lo = 0
  let hi = offsets.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const val = offsets[mid]
    if (val === target) return mid
    if (val < target) lo = mid + 1
    else hi = mid - 1
  }
  return -1
}

function findSegmentLiteralFast(
  lineScan: string,
  cpUtf16Offsets: readonly number[],
  lit: string,
  litCpLen: number,
  startCp: number,
  budget: OpsBudget,
): number | null {
  const totalCps = cpUtf16Offsets.length - 1
  if (lit.length === 0 || litCpLen > totalCps - startCp || budget.remaining <= 0) {
    return null
  }
  const startUtf16 = cpUtf16Offsets[startCp]
  const foundUtf16 = lineScan.indexOf(lit, startUtf16)
  if (foundUtf16 !== -1) {
    const matchCp = binarySearchOffset(cpUtf16Offsets, foundUtf16)
    if (matchCp === -1) return null
    const cost = Math.max(0, matchCp - startCp) + litCpLen
    budget.remaining = Math.max(0, budget.remaining - cost)
    return matchCp
  }
  const cost = Math.max(0, totalCps - startCp) + litCpLen
  budget.remaining = Math.max(0, budget.remaining - cost)
  return null
}

function charsMatch(lineCh: string, patCh: string, caseSensitive: boolean): boolean {
  if (caseSensitive || lineCh === patCh) return lineCh === patCh
  return lineCh.toLowerCase() === patCh.toLowerCase()
}

function findSegmentFrom(
  lineCps: readonly string[],
  seg: readonly WildToken[],
  startCp: number,
  caseSensitive: boolean,
  budget: OpsBudget,
): number | null {
  if (seg.length === 0 || seg.length > lineCps.length - startCp) return null
  const lastStart = lineCps.length - seg.length
  let pos = startCp
  while (pos <= lastStart) {
    if (budget.remaining <= 0) return null
    let matched = true
    for (let offset = 0; offset < seg.length; offset++) {
      if (budget.remaining <= 0) return null
      budget.remaining -= 1
      const tok = seg[offset]
      const ok =
        tok.kind === 'any' || charsMatch(lineCps[pos + offset], tok.value, caseSensitive)
      if (!ok) {
        matched = false
        break
      }
    }
    if (matched) return pos
    pos += 1
  }
  return null
}

/**
 * 在单行文本上按 Unicode codepoint 索引执行分段字面量匹配（无回溯）。
 * 返回 `[startCp, endCp]` 半开区间数组（仅扫描前 `MAX_SCAN_CHARS_PER_LINE` 个 codepoint）。
 */
export function findHighlightMatches(
  line: string,
  rule: HighlightRule,
  maxHits: number = MAX_HITS_PER_RULE_PER_LINE,
  budget: OpsBudget = { remaining: MAX_OPS_PER_FRAME },
): Array<[number, number]> {
  if (!rule.enabled || maxHits <= 0 || budget.remaining <= 0 || rule.pattern.length === 0) {
    return []
  }
  const segments = compileSegments(rule.pattern, rule.match_mode)
  if (segments.length === 0) return []

  const allCps = Array.from(line)
  const lineCps =
    allCps.length > MAX_SCAN_CHARS_PER_LINE
      ? allCps.slice(0, MAX_SCAN_CHARS_PER_LINE)
      : allCps
  if (lineCps.length === 0) return []

  const litSegments = rule.case_sensitive ? segments.map((s) => segmentAsLiteral(s)) : null
  const useFast = litSegments !== null && litSegments.some((s) => s !== null)

  let lineScan = ''
  let cpUtf16Offsets: number[] = []
  if (useFast) {
    cpUtf16Offsets = new Array<number>(lineCps.length + 1)
    let utf16Pos = 0
    for (let i = 0; i < lineCps.length; i++) {
      cpUtf16Offsets[i] = utf16Pos
      utf16Pos += lineCps[i].length
    }
    cpUtf16Offsets[lineCps.length] = utf16Pos
    lineScan = line.slice(0, utf16Pos)
  }

  const hits: Array<[number, number]> = []
  let cursor = 0
  while (hits.length < maxHits && cursor < lineCps.length && budget.remaining > 0) {
    let segCursor = cursor
    let matchStart = 0
    let matchEnd = 0
    let allFound = true

    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx]
      const lit = litSegments !== null ? litSegments[idx] : null
      const found =
        lit !== null
          ? findSegmentLiteralFast(lineScan, cpUtf16Offsets, lit, seg.length, segCursor, budget)
          : findSegmentFrom(lineCps, seg, segCursor, rule.case_sensitive, budget)
      if (found === null) {
        allFound = false
        break
      }
      if (idx === 0) matchStart = found
      segCursor = found + seg.length
      if (idx + 1 === segments.length) matchEnd = segCursor
    }

    if (!allFound || matchEnd <= matchStart) break
    hits.push([matchStart, matchEnd])
    cursor = matchEnd
  }

  return hits
}
