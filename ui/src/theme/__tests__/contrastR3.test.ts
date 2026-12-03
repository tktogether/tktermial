//! 全局浅色/对比度 R3 复审修复的 CSS 结构断言（jsdom 不解析真实样式；
//! 计算样式/裁剪证据由真实 Chromium 探针在任务报告中给出，Task6 复测
//! WebView2）。覆盖：
//! - I1：台账操作列 td 不再裁剪主按钮焦点环；
//! - I2：禁用只读徽标/批量复选框不再用 opacity，改用 disabled token；
//! - I3：四个非 .input 字段 focus/invalid+focus 有 focus-ring；
//! - I4：--danger 仅作实心危险面，正文/图形/边框统一 --danger-text；
//! - M2/M3/M5/M6：数据网格线、12px 运行性文字、对话框焦点说明、次级文字。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const TOKENS = readFileSync(join(import.meta.dirname, '..', '..', 'styles', 'tokens.css'), 'utf-8')
const COMPONENTS_RAW = readFileSync(
  join(import.meta.dirname, '..', '..', 'styles', 'components.css'),
  'utf-8',
)
const COMPONENTS = COMPONENTS_RAW.replace(/\/\*[\s\S]*?\*\//g, '')

function parseBlockVars(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.replace(/\/\*[\s\S]*?\*\//g, '').match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  if (match === null) throw new Error(`缺少 ${selector} 块`)
  const vars: Record<string, string> = {}
  for (const m of match[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[m[1]] = m[2].trim()
  return vars
}

/** 返回包含指定选择器（逗号列表任一）的规则体；选择器精确匹配。 */
function ruleBody(css: string, selector: string): string {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map((entry) => entry.trim())
    if (selectors.includes(selector)) return match[2]
  }
  throw new Error(`CSS rule not found: ${selector}`)
}

function declarationValue(body: string, property: string): string | null {
  const match = body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`))
  return match === null ? null : match[1].trim()
}

function channel(c8: number): number {
  const c = c8 / 255
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

function luminance(hex: string): number {
  const h = hex.replace('#', '')
  return (
    0.2126 * channel(parseInt(h.slice(0, 2), 16)) +
    0.7152 * channel(parseInt(h.slice(2, 4), 16)) +
    0.0722 * channel(parseInt(h.slice(4, 6), 16))
  )
}

function contrast(a: string, b: string): number {
  const l1 = luminance(a)
  const l2 = luminance(b)
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1]
  return (hi + 0.05) / (lo + 0.05)
}

const DARK = parseBlockVars(TOKENS, ':root')
const LIGHT = parseBlockVars(TOKENS, '[data-theme="light"]')

describe('R3 I1：台账操作列焦点环不被 td 裁剪', () => {
  it('操作列 td overflow:visible，主/危险按钮焦点环仍外移 2px', () => {
    expect(ruleBody(COMPONENTS, '.ledger-table td.ledger-ops-cell')).toContain('overflow: visible')
    expect(ruleBody(COMPONENTS, '.ledger-table td')).toContain('overflow: hidden')
    for (const selector of ['.btn-primary:focus-visible', '.btn-danger:focus-visible']) {
      expect(ruleBody(COMPONENTS, selector), selector).toContain('outline-offset: 2px')
    }
    // 不得退回低对比内环。
    expect(ruleBody(COMPONENTS, '.btn-primary:focus-visible')).not.toContain('outline-offset: -1px')
  })
})

describe('R3 I2：禁用态改 token，不再整块 opacity', () => {
  it('只读徽标：disabled 用 disabled-text/line-strong，无 opacity', () => {
    const rule = ruleBody(COMPONENTS, '.sftp-readonly-badge:disabled')
    expect(rule).toContain('color: var(--disabled-text)')
    expect(rule).toContain('border-color: var(--line-strong)')
    expect(rule).not.toContain('opacity')
    const hover = ruleBody(COMPONENTS, '.sftp-readonly-badge:disabled:hover')
    expect(hover).toContain('color: var(--disabled-text)')
    expect(hover).toContain('border-color: var(--line-strong)')
  })

  it('批量复选框：disabled 自绘边框/勾选面，无 opacity', () => {
    const rule = ruleBody(COMPONENTS, ".sftp-row-check input[type='checkbox']:disabled")
    expect(rule).not.toContain('opacity')
    expect(rule).toContain('appearance: none')
    expect(rule).toContain('border: 1px solid var(--line-strong)')
    expect(rule).toContain('background: var(--bg)')
    const checked = ruleBody(COMPONENTS, ".sftp-row-check input[type='checkbox']:disabled:checked")
    expect(checked).toContain('background: var(--disabled-text)')
    expect(checked).toContain('border-color: var(--disabled-text)')
    // 勾线由包装层伪元素绘制（浅色 4.47 / 暗色 5.51 对勾选面）。
    expect(
      ruleBody(
        COMPONENTS,
        ".sftp-row-check:has(input[type='checkbox']:disabled:checked)::after",
      ),
    ).toContain('border: solid var(--bg)')
  })

  it('禁用文字/禁用面两主题对比度 ≥3.5:1', () => {
    for (const [name, vars] of [
      ['dark', DARK],
      ['light', LIGHT],
    ] as const) {
      const text = vars['--disabled-text']
      if (name === 'light') {
        // 浅色禁用面为 --line 与 --cell 26% 混合，按同权重现场计算。
        const mix = (base: string, other: string, weight: number): string => {
          const parse = (hex: string): number[] => {
            const h = hex.replace('#', '')
            return [0, 2, 4].map((start) => parseInt(h.slice(start, start + 2), 16))
          }
          const a = parse(base)
          const b = parse(other)
          return (
            '#' +
            [0, 1, 2]
              .map((i) =>
                Math.round(a[i] * weight + b[i] * (1 - weight))
                  .toString(16)
                  .padStart(2, '0'),
              )
              .join('')
          )
        }
        const surface = mix(vars['--line'], vars['--cell'], 0.26)
        expect(contrast(text, surface), 'light disabled-text/disabled-surface').toBeGreaterThanOrEqual(3.5)
      } else {
        expect(contrast(text, vars['--disabled-surface']), 'dark disabled-text/disabled-surface').toBeGreaterThanOrEqual(3.5)
      }
    }
  })
})

describe('R3 I3：四个非 .input 字段的焦点语言', () => {
  it('focus 均有 1px focus-ring 外描边（offset 1）且边框同色', () => {
    for (const selector of [
      '.transfer-history-input:focus',
      '.sftp-path-input:focus',
      '.transfer-overview-select:focus',
      '.sftp-filter-input:focus',
    ]) {
      const rule = ruleBody(COMPONENTS, selector)
      expect(rule, selector).toContain('outline: 1px solid var(--focus-ring)')
      expect(rule, selector).toContain('outline-offset: 1px')
      expect(rule, selector).toContain('border-color: var(--focus-ring)')
      expect(rule, selector).not.toContain('outline: none')
    }
  })

  it('invalid 规则只改边框为 danger-text，不覆盖 focus outline', () => {
    for (const selector of [
      '.transfer-history-input[aria-invalid="true"]',
      '.sftp-path-input.invalid',
    ]) {
      const rule = ruleBody(COMPONENTS, selector)
      expect(rule, selector).toContain('border-color: var(--danger-text)')
      expect(rule, selector).not.toContain('outline')
    }
    for (const selector of [
      ".settings-bandwidth-input[aria-invalid='true']:focus",
      ".settings-download-input[aria-invalid='true']:focus",
    ]) {
      const rule = ruleBody(COMPONENTS, selector)
      expect(rule, selector).toContain('border-color: var(--danger-text)')
      expect(rule, selector).toContain('outline: 1px solid var(--focus-ring)')
      expect(rule, selector).toContain('outline-offset: 1px')
    }
  })
})

describe('R3 I4：--danger 只作实心危险面，文本/图形/边框用 --danger-text', () => {
  it('--danger 的引用仅剩实心面（按钮底/危险按钮边/窗口关闭 hover 底）', () => {
    const found: string[] = []
    for (const match of COMPONENTS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = match[1].split(',').map((entry) => entry.trim())
      for (const decl of match[2].matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) {
        if (/var\(--danger\)/.test(decl[2])) {
          for (const selector of selectors) found.push(`${selector}:${decl[1]}`)
        }
      }
    }
    expect(found.sort()).toEqual(
      [
        '.btn-danger:background',
        '.btn-danger:border-color',
        '.win-btn-close:hover:background',
      ].sort(),
    )
  })

  it('危险文字/状态点/失败行/无效边框使用 --danger-text', () => {
    const pairs: Array<[string, string, string]> = [
      ['.overlay-hint.hostkey-risk', 'color', 'var(--danger-text)'],
      ['.field-error', 'color', 'var(--danger-text)'],
      ['.overlay-error', 'color', 'var(--danger-text)'],
      ['.app-error-bar', 'color', 'var(--danger-text)'],
      ['.test-result.fail', 'color', 'var(--danger-text)'],
      ['.ctx-item.danger', 'color', 'var(--danger-text)'],
      ['.status-danger', 'background', 'var(--danger-text)'],
      ['.disconnect-dot', 'background', 'var(--danger-text)'],
      ['.disconnect-label', 'color', 'var(--danger-text)'],
      ['.connect-error', 'color', 'var(--danger-text)'],
      ['.sftp-panel-error', 'color', 'var(--danger-text)'],
      ['.transfer-history-input[aria-invalid="true"]', 'border-color', 'var(--danger-text)'],
      ['.sftp-path-input.invalid', 'border-color', 'var(--danger-text)'],
      ['.tb-cell.status .tb-value.failed', 'color', 'var(--danger-text)'],
      ['.tb-cell.status .tb-value.disconnected', 'color', 'var(--danger-text)'],
      ['.form-error', 'color', 'var(--danger-text)'],
    ]
    for (const [selector, property, expected] of pairs) {
      expect(declarationValue(ruleBody(COMPONENTS, selector), property), `${selector}:${property}`).toBe(
        expected,
      )
    }
  })

  it('--danger-text 两主题对四种底色 ≥4.5:1（浅色亦 ≥5.1）', () => {
    for (const [name, vars] of [
      ['dark', DARK],
      ['light', LIGHT],
    ] as const) {
      for (const bg of ['--bg', '--panel', '--cell', '--sel'] as const) {
        expect(
          contrast(vars['--danger-text'], vars[bg]),
          `${name} danger-text/${bg}`,
        ).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})

describe('R3 M2/M3/M6：网格线、字号与次级文字', () => {
  it('台账表头/单元格与图签分格使用 --line-strong', () => {
    expect(ruleBody(COMPONENTS, '.ledger-table th')).toContain('border-bottom: 1px solid var(--line-strong)')
    expect(ruleBody(COMPONENTS, '.ledger-table td')).toContain('border-bottom: 1px solid var(--line-strong)')
    expect(ruleBody(COMPONENTS, '.tb-cell')).toContain('border-right: 1px solid var(--line-strong)')
  })

  it('SFTP 链接/权限/只读徽标与传输 tab 计数为 12px', () => {
    expect(ruleBody(COMPONENTS, '.sftp-link-badge')).toContain('font: 12px/14px')
    expect(ruleBody(COMPONENTS, '.sftp-perms')).toContain('font: 12px/14px')
    expect(ruleBody(COMPONENTS, '.sftp-readonly-badge')).toContain('font: 12px/14px')
    expect(ruleBody(COMPONENTS, '.transfer-tab-count')).toContain('font: 12px/16px')
    expect(ruleBody(COMPONENTS, '.transfer-tab-danger')).toContain('font: 12px/16px')
  })

  it('B2-T1 R-8：主机指纹表头运行性文字用 --font-ui，图签短标签保留 --font-note', () => {
    // 精确到类：仅 .knownhost-header 改为 UI 字体，不再回退仿宋。
    const knownhostHeader = ruleBody(COMPONENTS, '.knownhost-header')
    expect(declarationValue(knownhostHeader, 'font')).toBe('12px/1.3 var(--font-ui)')
    expect(knownhostHeader).not.toContain('--font-note')
    // .tb-label 是图签短标签，保留 --font-note。
    const tbLabel = ruleBody(COMPONENTS, '.tb-label')
    expect(declarationValue(tbLabel, 'font')).toBe('12px/1.2 var(--font-note)')
    expect(tbLabel).not.toContain('--font-ui')
  })

  it('cell/sel 次级文字使用 --dim-strong（暗色 ≥4.5）', () => {
    for (const selector of [
      '.tree-count',
      '.sftp-perms',
      '.transfer-speed',
      '.session-placeholder',
    ]) {
      expect(declarationValue(ruleBody(COMPONENTS, selector), 'color'), selector).toBe(
        'var(--dim-strong)',
      )
    }
  })

  it('R3-1：页签溢出按钮计数 --dim-strong 12px；面板主机/空态次级文字 --dim-strong 两主题对 cell/sel ≥4.5:1', () => {
    expect(declarationValue(ruleBody(COMPONENTS, '.tab-overflow-btn'), 'font')).toBe(
      '12px/1 var(--font-ui)',
    )
    // 计数文字继承按钮 color：--dim 对暗色 --cell 仅 4.47:1，必须为 --dim-strong。
    expect(declarationValue(ruleBody(COMPONENTS, '.tab-overflow-btn'), 'color')).toBe(
      'var(--dim-strong)',
    )
    for (const selector of ['.tab-overflow-host', '.tab-overflow-empty']) {
      expect(declarationValue(ruleBody(COMPONENTS, selector), 'color'), selector).toBe(
        'var(--dim-strong)',
      )
    }
    for (const [name, vars] of [
      ['dark', DARK],
      ['light', LIGHT],
    ] as const) {
      // 计数文字可落在常驻 --cell 或 hover/展开 --sel 两种底色上。
      for (const bg of ['--cell', '--sel'] as const) {
        expect(
          contrast(vars['--dim-strong'], vars[bg]),
          `${name} dim-strong/${bg}`,
        ).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})