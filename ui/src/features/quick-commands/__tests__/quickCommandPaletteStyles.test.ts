//! M2c Task 3：命令面板样式门禁。
//!
//! 断言面板宽度/高度按视口约束（1024 宽可用）、顶部对齐、内部滚动、
//! 名称/命令/描述 ellipsis、当前项与禁用态 token 语法；并检查该段样式
//! 全部使用 token（无硬编码十六进制颜色，深浅主题均有定义）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(
  join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
  'utf-8',
)
const tokensCss = readFileSync(
  join(import.meta.dirname, '..', '..', '..', 'styles', 'tokens.css'),
  'utf-8',
)

const sectionStart = css.indexOf('===== 命令面板（M2c Task 3）')
const section = sectionStart === -1 ? '' : css.slice(sectionStart)

function tokenNames(block: string): Set<string> {
  return new Set(
    Array.from(block.matchAll(/(--[a-z0-9-]+)\s*:/g), (match) => match[1]),
  )
}

describe('命令面板样式', () => {
  it('面板宽度/高度按视口约束，1024 宽视口为 600px；顶部对齐、内部滚动', () => {
    expect(section).not.toBe('')
    const rule =
      section.match(/\.overlay-panel\.quick-command-palette\s*\{[^}]*\}/)?.[0] ?? ''
    expect(rule).toContain('width: min(600px, calc(100vw - 48px))')
    expect(rule).toContain('max-height: calc(100vh - 144px)')
    expect(rule).toContain('padding: 0')
    expect(rule).toContain('overflow: hidden')
    expect(rule).toContain('border-radius: 0')
    expect(rule).toContain('align-self: flex-start')

    const width = rule.match(/width:\s*min\((\d+)px, calc\(100vw - (\d+)px\)\)/)
    expect(width).not.toBeNull()
    expect(Math.min(Number(width?.[1]), 1024 - Number(width?.[2]))).toBe(600)
  })

  it('内容区内部滚动，标题/搜索/底栏固定；错误位于滚动区外的底栏（F2）', () => {
    expect(section).toMatch(
      /\.quick-command-palette-body\s*\{[^}]*overflow-y:\s*auto/,
    )
    expect(section).toMatch(
      /\.quick-command-palette-footer\s*\{[^}]*border-top:\s*1px solid var\(--line\)/,
    )
    const hintRule =
      section.match(/\.quick-command-palette-hint\s*\{[^}]*\}/)?.[0] ?? ''
    expect(hintRule).not.toContain('border-top')
    expect(section).toMatch(
      /\.quick-command-palette-search\s*\{[^}]*border-bottom:\s*1px solid var\(--line\)/,
    )
  })

  it('搜索行有可见焦点环（F3）；关闭按钮 44px（Minor 4）', () => {
    const focusRule =
      section.match(/\.quick-command-palette-search:focus-within\s*\{[^}]*\}/)?.[0] ??
      ''
    expect(focusRule).toContain('outline: 1px solid var(--focus-ring)')
    expect(focusRule).toContain('outline-offset: -1px')
    expect(section).toMatch(
      /\.quick-command-palette-close\s*\{[^}]*width:\s*44px[^}]*height:\s*44px/,
    )
  })

  it('名称/命令/描述 ellipsis；命令走等宽字体', () => {
    expect(section).toMatch(
      /\.quick-command-palette-name\s*\{[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/,
    )
    expect(section).toMatch(
      /\.quick-command-palette-command\s*\{[^}]*text-overflow:\s*ellipsis[^}]*font:\s*12px\/1\.5 var\(--font-mono\)/,
    )
    expect(section).toMatch(
      /\.quick-command-palette-description\s*\{[^}]*text-overflow:\s*ellipsis/,
    )
  })

  it('当前项与禁用态使用 token；禁用态悬停无底色', () => {
    expect(section).toMatch(
      /\.quick-command-palette-option\[aria-current='true'\]\s*\{[^}]*border-color:\s*var\(--focus-ring\)/,
    )
    const disabled =
      section.match(
        /\.quick-command-palette-option\[aria-disabled='true'\]\s*\{[^}]*\}/,
      )?.[0] ?? ''
    expect(disabled).toContain('var(--disabled-text)')
    const disabledHover =
      section.match(
        /\.quick-command-palette-option\[aria-disabled='true'\]:hover\s*\{[^}]*\}/,
      )?.[0] ?? ''
    expect(disabledHover).toContain('background: transparent')
  })

  it('深浅主题：该段引用的每个 token 在两套主题均有定义', () => {
    const darkBlock = tokensCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
    const lightBlock =
      tokensCss.match(/\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
    const dark = tokenNames(darkBlock)
    const light = tokenNames(lightBlock)
    expect(dark.size).toBeGreaterThan(10)
    expect(light.size).toBeGreaterThan(10)

    const used = new Set(
      Array.from(section.matchAll(/var\((--[a-z0-9-]+)\)/g), (match) => match[1]),
    )
    expect(used.size).toBeGreaterThan(5)
    for (const token of used) {
      expect(dark.has(token), `暗色缺少 ${token}`).toBe(true)
      expect(light.has(token), `浅色缺少 ${token}`).toBe(true)
    }
  })

  it('该段样式无硬编码十六进制颜色', () => {
    expect(section).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })

  it('components.css 末尾无多余空行（git diff --check）', () => {
    expect(css.endsWith('\n')).toBe(true)
    expect(css.endsWith('\n\n')).toBe(false)
  })
})
