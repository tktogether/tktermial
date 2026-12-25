import { describe, expect, it } from 'vitest'
import {
  MAX_HIGHLIGHT_RULES,
  MAX_OPS_PER_FRAME,
  findHighlightMatches,
  normalizeWildcardPattern,
  validateHighlightRule,
  type HighlightRule,
} from '../highlightMatcher'

function makeRule(overrides: Partial<HighlightRule> = {}): HighlightRule {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'test',
    pattern: 'ERROR',
    match_mode: 'literal',
    preset: 'danger',
    case_sensitive: false,
    enabled: true,
    ...overrides,
  }
}

describe('highlightMatcher', () => {
  it('规范化连续未转义 ** 为 * 并保留转义与拒绝孤立尾反斜杠', () => {
    expect(normalizeWildcardPattern('**WARN***foo**')).toBe('*WARN*foo*')
    expect(normalizeWildcardPattern('\\*a\\?b\\\\')).toBe('\\*a\\?b\\\\')
    expect(normalizeWildcardPattern('abc\\')).toBeNull()
  })

  it('校验规则边界与控制字符', () => {
    expect(
      validateHighlightRule({ name: '', pattern: 'ok', match_mode: 'literal' }),
    ).toBe('name_empty')
    expect(
      validateHighlightRule({ name: 'a'.repeat(65), pattern: 'ok', match_mode: 'literal' }),
    ).toBe('name_too_long')
    expect(
      validateHighlightRule({ name: 'ok', pattern: 'a'.repeat(129), match_mode: 'literal' }),
    ).toBe('pattern_too_long')
    expect(
      validateHighlightRule({ name: 'ok', pattern: 'bad\u0007', match_mode: 'literal' }),
    ).toBe('pattern_forbidden')
    expect(
      validateHighlightRule({ name: 'ok', pattern: 'bad\u202E', match_mode: 'literal' }),
    ).toBe('pattern_forbidden')
    expect(
      validateHighlightRule({ name: 'ok', pattern: 'abc\\', match_mode: 'wildcard' }),
    ).toBe('invalid_wildcard_escape')
    expect(
      validateHighlightRule({ name: '错误', pattern: '*ERROR*', match_mode: 'wildcard' }),
    ).toBeNull()
  })

  it('literal / wildcard / 大小写 / 转义匹配与 Rust 同构', () => {
    const budget = { remaining: MAX_OPS_PER_FRAME }
    expect(
      findHighlightMatches('prefix ERROR mid error end', makeRule({ case_sensitive: true }), 8, budget),
    ).toEqual([[7, 12]])
    expect(
      findHighlightMatches('prefix ERROR mid error end', makeRule({ case_sensitive: false }), 8, budget),
    ).toEqual([
      [7, 12],
      [17, 22],
    ])
    expect(
      findHighlightMatches(
        'WARN something TIMEOUT done',
        makeRule({ pattern: 'WARN*TIMEOUT', match_mode: 'wildcard', case_sensitive: true }),
        8,
        budget,
      ),
    ).toEqual([[0, 22]])
    expect(
      findHighlightMatches(
        'literal *a?b\\ here',
        makeRule({ pattern: '\\*a\\?b\\\\', match_mode: 'wildcard', case_sensitive: true }),
        8,
        budget,
      ),
    ).toEqual([[8, 13]])
  })

  it('按 Unicode codepoint 索引处理 emoji 与中文', () => {
    const line = '🚀中文ERROR测试'
    // codepoints: [🚀=0, 中=1, 文=2, E=3, R=4, R=5, O=6, R=7, 测=8, 试=9]
    const hits = findHighlightMatches(
      line,
      makeRule({ pattern: 'ERROR', case_sensitive: true }),
      8,
      { remaining: MAX_OPS_PER_FRAME },
    )
    expect(hits).toEqual([[3, 8]])
  })

  it('64 条最坏 *a*a*a*a*b × 200 行 × 500 个 a 在 50ms 内完成并受预算截断', () => {
    const rules: HighlightRule[] = Array.from({ length: MAX_HIGHLIGHT_RULES }, (_, i) =>
      makeRule({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        pattern: '*a*a*a*a*b',
        match_mode: 'wildcard',
        case_sensitive: true,
      }),
    )
    const lines = Array.from({ length: 200 }, () => 'a'.repeat(500))
    const budget = { remaining: MAX_OPS_PER_FRAME }

    const start = performance.now()
    for (const line of lines) {
      if (budget.remaining <= 0) break
      for (const rule of rules) {
        if (budget.remaining <= 0) break
        const hits = findHighlightMatches(line, rule, 8, budget)
        expect(hits).toEqual([])
      }
    }
    const elapsed = performance.now() - start
    expect(elapsed).toBeLessThan(50)
    expect(budget.remaining).toBeLessThan(MAX_OPS_PER_FRAME)
  })

  it('长单段快速路径按 O(N+M) 扣减预算，不饿死后续规则', () => {
    const line = 'x'.repeat(400) + 'NEEDLE'
    const budget = { remaining: MAX_OPS_PER_FRAME }
    const hits1 = findHighlightMatches(
      line,
      makeRule({ pattern: 'NOT_PRESENT_LONG_SEGMENT', case_sensitive: true }),
      8,
      budget,
    )
    expect(hits1).toEqual([])
    expect(budget.remaining).toBeGreaterThan(MAX_OPS_PER_FRAME - 1000)

    const hits2 = findHighlightMatches(
      line,
      makeRule({ pattern: 'NEEDLE', case_sensitive: true }),
      8,
      budget,
    )
    expect(hits2).toEqual([[400, 406]])
  })
})
