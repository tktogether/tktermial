//! 页签溢出样式门禁（2026-12-04 计划 Step 1 tabsStyles）：
//! 条带横向滚动/隐藏滚动条、页签 120–220 收缩、标题 ellipsis、溢出面板
//! fixed + z-index 30（低于 overlay 40）+ 列表内部滚动。宽度夹紧由组件内联
//! 样式在 tabOverflow 用例断言。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(
  join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
  'utf-8',
)

describe('页签条带与溢出面板 CSS', () => {
  it('tab-strip：flex:1 + 横向滚动 + 隐藏滚动条', () => {
    expect(css).toMatch(
      /\.tab-strip\s*\{[^}]*flex:\s*1\b[^}]*overflow-x:\s*auto[^}]*scrollbar-width:\s*none/,
    )
    expect(css).toMatch(/\.tab-strip::-webkit-scrollbar\s*\{\s*display:\s*none/)
  })

  it('页签宽度 120–220 且先收缩后滚动；标题 ellipsis', () => {
    expect(css).toMatch(
      /\.session-tab\s*\{[^}]*flex:\s*0 1 220px[^}]*min-width:\s*120px[^}]*max-width:\s*220px/,
    )
    expect(css).toMatch(/\.tab-label\s*\{[^}]*text-overflow:\s*ellipsis/)
    expect(css).toMatch(/\.tab-overflow-title\s*\{[^}]*text-overflow:\s*ellipsis/)
  })

  it('aria-live 空态用视觉隐藏（clip）而非 display:none（N3）', () => {
    const rule = css.match(/\.tab-overflow-empty:empty\s*\{[^}]*\}/)?.[0] ?? ''
    expect(rule).not.toContain('display: none')
    expect(rule).toContain('clip:')
  })

  it('溢出面板：fixed、z-index 30（低于 overlay 40）、列表内部滚动', () => {
    const panelRule = css.match(/\.tab-overflow-panel\s*\{[^}]*\}/)?.[0] ?? ''
    expect(panelRule).toContain('position: fixed')
    expect(panelRule).toMatch(/z-index:\s*30/)
    expect(panelRule).not.toMatch(/z-index:\s*60/)
    expect(css).toMatch(/\.tab-overflow-list\s*\{[^}]*flex:\s*1[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/)
  })
})
