//! M2c Task 2：快捷命令管理样式门禁。
//!
//! 断言面板尺寸/滚动、列表行密度与 ellipsis、行内动作 32px 与
//! aria-disabled 语气、损坏/只读提示条使用 token、表单等宽输入与焦点描边；
//! 并检查该段样式全部使用 token（无硬编码十六进制颜色）。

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

const sectionStart = css.indexOf('===== 快捷命令管理（M2c Task 2）')
const section = sectionStart === -1 ? '' : css.slice(sectionStart)

function tokenNames(block: string): Set<string> {
  return new Set(
    Array.from(block.matchAll(/(--[a-z0-9-]+)\s*:/g), (match) => match[1]),
  )
}

describe('快捷命令管理样式', () => {
  it('面板宽高按视口约束、零内边距、内部滚动', () => {
    expect(section).not.toBe('')
    const rule =
      section.match(/\.overlay-panel\.quick-commands-dialog\s*\{[^}]*\}/)?.[0] ?? ''
    expect(rule).toContain('width: min(680px, calc(100vw - 48px))')
    expect(rule).toContain('height: min(680px, calc(100vh - 96px))')
    expect(rule).toContain('padding: 0')
    expect(rule).toContain('overflow: hidden')
    expect(rule).toContain('border-radius: 0')
  })

  it('1024×640 视口：面板 680×544、表单宽 560（QC-06）', () => {
    const dialogRule =
      section.match(/\.overlay-panel\.quick-commands-dialog\s*\{[^}]*\}/)?.[0] ?? ''
    const width = dialogRule.match(
      /width:\s*min\((\d+)px, calc\(100vw - (\d+)px\)\)/,
    )
    const height = dialogRule.match(
      /height:\s*min\((\d+)px, calc\(100vh - (\d+)px\)\)/,
    )
    expect(width).not.toBeNull()
    expect(height).not.toBeNull()
    // 1024 宽下 100vw-48=976 > 680；640 高下 100vh-96=544 < 680。
    expect(Math.min(Number(width?.[1]), 1024 - Number(width?.[2]))).toBe(680)
    expect(Math.min(Number(height?.[1]), 640 - Number(height?.[2]))).toBe(544)

    const formRule =
      section.match(/\.overlay-panel\.quick-command-form\s*\{[^}]*\}/)?.[0] ?? ''
    const formWidth = formRule.match(
      /width:\s*min\((\d+)px, calc\(100vw - (\d+)px\)\)/,
    )
    expect(formWidth).not.toBeNull()
    expect(Math.min(Number(formWidth?.[1]), 1024 - Number(formWidth?.[2]))).toBe(560)
  })

  it('深浅主题：该段引用的每个 token 在两套主题均有定义（QC-06）', () => {
    const darkBlock = tokensCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
    const lightBlock =
      tokensCss.match(/\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
    const dark = tokenNames(darkBlock)
    const light = tokenNames(lightBlock)
    expect(dark.size).toBeGreaterThan(10)
    expect(light.size).toBeGreaterThan(10)

    const used = new Set(
      Array.from(
        section.matchAll(/var\((--[a-z0-9-]+)\)/g),
        (match) => match[1],
      ),
    )
    expect(used.size).toBeGreaterThan(5)
    for (const token of used) {
      expect(dark.has(token), `暗色缺少 ${token}`).toBe(true)
      expect(light.has(token), `浅色缺少 ${token}`).toBe(true)
    }
  })

  it('新建按钮 32px；aria-disabled 使用禁用面/文字 token', () => {
    expect(section).toMatch(/\.quick-commands-new\s*\{[^}]*height:\s*32px/)
    const disabled =
      section.match(/\.quick-commands-new\[aria-disabled='true'\]\s*\{[^}]*\}/)?.[0] ??
      ''
    expect(disabled).toContain('var(--disabled-surface)')
    expect(disabled).toContain('var(--disabled-text)')
  })

  it('只读/损坏提示条使用 --warn 与 --text，不使用硬编码颜色', () => {
    const banner =
      section.match(/\.quick-commands-banner\s*\{[^}]*\}/)?.[0] ?? ''
    expect(banner).toContain('border-left: 3px solid var(--warn)')
    expect(banner).toContain('color: var(--text)')
    expect(banner).toContain('background: var(--panel)')
  })

  it('列表行分隔线、名称/命令/描述 ellipsis，命令走等宽字体', () => {
    expect(section).toMatch(
      /\.quick-commands-row\s*\{[^}]*border-bottom:\s*1px solid var\(--line\)/,
    )
    expect(section).toMatch(
      /\.quick-commands-name\s*\{[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/,
    )
    expect(section).toMatch(
      /\.quick-commands-command\s*\{[^}]*text-overflow:\s*ellipsis[^}]*font:\s*12px\/1\.5 var\(--font-mono\)/,
    )
    expect(section).toMatch(
      /\.quick-commands-description\s*\{[^}]*text-overflow:\s*ellipsis/,
    )
  })

  it('行内动作 32px；aria-disabled 保持禁用文字色且无悬停底色（QC-03）', () => {
    expect(section).toMatch(
      /\.quick-commands-actions \.row-btn\s*\{[^}]*width:\s*32px[^}]*height:\s*32px/,
    )
    const disabled =
      section.match(
        /\.quick-commands-actions \.row-btn\[aria-disabled='true'\]\s*\{[^}]*\}/,
      )?.[0] ?? ''
    expect(disabled).toContain('var(--disabled-text)')
    const disabledHover =
      section.match(
        /\.quick-commands-actions \.row-btn\[aria-disabled='true'\]:hover\s*\{[^}]*\}/,
      )?.[0] ?? ''
    expect(disabledHover).toContain('background: transparent')
    // 删除钮悬停 danger 色只作用于启用态；禁用态保持禁用文字色。
    expect(disabledHover).toContain('color: var(--disabled-text)')
    expect(disabledHover).not.toContain('var(--danger-text)')
    expect(section).toMatch(
      /\.quick-commands-actions \.quick-command-delete:hover\s*\{[^}]*color:\s*var\(--danger-text\)/,
    )
  })

  it('写入进行中右上关闭锁定为禁用色（QC-04）', () => {
    expect(section).toMatch(
      /\.quick-commands-dialog \.settings-dialog-close\[aria-disabled='true'\]\s*\{[^}]*color:\s*var\(--disabled-text\)/,
    )
    expect(section).toMatch(
      /\.quick-commands-dialog \.settings-dialog-close\[aria-disabled='true'\]:hover\s*\{[^}]*background:\s*transparent/,
    )
  })

  it('表单：命令等宽 textarea 可纵向调整、描述回 UI 字体、焦点描边 token', () => {
    expect(section).toMatch(
      /\.quick-command-textarea\s*\{[^}]*resize:\s*vertical[^}]*font:\s*12px\/1\.6 var\(--font-mono\)/,
    )
    expect(section).toMatch(
      /\.quick-command-textarea\.quick-command-description-input\s*\{[^}]*var\(--font-ui\)/,
    )
    expect(section).toMatch(
      /\.quick-command-form \.btn:focus\s*\{[^}]*outline:\s*1px solid var\(--focus-ring\)/,
    )
  })

  it('该段样式无硬编码十六进制颜色', () => {
    expect(section).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })

  it('components.css 末尾无多余空行（git diff --check）（QC-06）', () => {
    expect(css.endsWith('\n')).toBe(true)
    expect(css.endsWith('\n\n')).toBe(false)
  })
})
