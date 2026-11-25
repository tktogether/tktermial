//! 图签栏测试（fix wave 补充；micro-fix 补 CSS 内容断言）：
//! - A5 状态格翻转：phase 变化挂 `flash` 类 200ms 后移除（首挂不闪）；
//!   keyframes 首帧 accent 底、to 帧回落透明（micro-fix，spec §7.2/§8）；
//! - B3 失败态落位：状态格只放短词"失败"；本地化摘要入备注格，原文进 title；
//! - C1 新开按钮：已建立态动作位为描边普通按钮（.btn），状态恢复类动作
//!   （接通/重试/重连）保持主按钮（.btn.btn-primary）；
//! - C3 动作位文案带 ↵（接通↵/新开↵/重试↵/重连↵；协商中禁用无 ↵）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import TitleBlock, { type TitleBlockFields, type TitlePhase } from '../TitleBlock'
import '../../../i18n'

const FIELDS: TitleBlockFields = {
  name: 'web-01',
  hostPort: '10.0.0.1:22022',
  authLabel: '口令',
  fingerprint: '—',
  lastSession: '—',
  note: '—',
}

function renderBlock(phase: TitlePhase, overrides: Partial<TitleBlockFields> = {}) {
  return render(<TitleBlock fields={{ ...FIELDS, ...overrides }} phase={phase} onAction={vi.fn()} />)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('TitleBlock 图签栏', () => {
  it('A5/micro-fix 状态格 keyframes：首帧 accent 底，to 帧回落透明（§7.2 闪 200ms 回落）', () => {
    // jsdom 不解析 CSS：直接读 components.css 断言 keyframes 内容
    //（micro-fix：首帧由 --sel 改 --accent，§8 全页唯一 accent 面积变化）。
    const css = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
      'utf-8',
    ).replace(/\/\*[\s\S]*?\*\//g, '')
    const match = css.match(/@keyframes status-flash\s*\{([\s\S]*?)\n\}/)
    expect(match).not.toBeNull()
    expect(match![1]).toMatch(/from\s*\{\s*background:\s*var\(--accent\)/)
    expect(match![1]).toMatch(/to\s*\{\s*background:\s*transparent/)
  })

  it('名称/主机格布局：host 独立类 + 两格保底 120px（本地会话名称不再竖排）', () => {
    renderBlock('unverified')
    const cells = document.querySelectorAll('.titleblock .tb-cell')
    expect(cells[0].className).toContain('grow')
    expect(cells[1].className).toContain('host')
    const css = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
      'utf-8',
    ).replace(/\/\*[\s\S]*?\*\//g, '')
    const grow = css.match(/\.tb-cell\.grow\s*\{([^}]*)\}/)
    const host = css.match(/\.tb-cell\.host\s*\{([^}]*)\}/)
    expect(grow).not.toBeNull()
    expect(host).not.toBeNull()
    expect(grow![1]).toMatch(/flex:\s*1 1 160px/)
    expect(grow![1]).toMatch(/min-width:\s*120px/)
    expect(host![1]).toMatch(/flex:\s*1 1 0/)
    expect(host![1]).toMatch(/min-width:\s*120px/)
  })

  it('A5 状态格翻转：phase 变化挂 flash 类，200ms 后移除；首挂不闪', () => {
    const view = renderBlock('negotiating')
    const cell = () => document.querySelector('.tb-cell.status')!
    expect(cell().className).not.toContain('flash')

    // 状态变化：未校验 → 协商中之外的另一状态（挂 flash）。
    view.rerender(<TitleBlock fields={FIELDS} phase="established" onAction={vi.fn()} />)
    expect(cell().className).toContain('flash')

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(cell().className).not.toContain('flash')
  })

  it('B3 失败态落位：状态格只有短词"失败"，摘要入备注格、原文入 title', () => {
    renderBlock('failed', {
      note: '网络不可达',
      noteTitle: 'ssh error: ssh connect failed: 由于目标计算机积极拒绝，无法连接。(os error 10061)',
    })

    const statusValue = document.querySelector('.tb-cell.status .tb-value')!
    expect(statusValue.textContent).toBe('失败')
    // 原因不再挤进状态格（旧形态"失败 · ssh error: …"截断）。
    expect(statusValue.textContent).not.toContain('ssh error')
    const noteValue = document.querySelectorAll('.tb-cell')[6].querySelector('.tb-value')!
    expect(noteValue.textContent).toBe('网络不可达')
    expect(noteValue.getAttribute('title')).toContain('os error 10061')
    // 动作位转重试。
    expect(screen.getByRole('button', { name: '重试↵' })).toBeTruthy()
  })

  it('C1 新开按钮：已建立态动作位为描边普通按钮（非主按钮），未校验态为主按钮', () => {
    const view = renderBlock('established')
    const button = () => screen.getByRole('button')!
    expect(button().className).toBe('btn')

    view.rerender(<TitleBlock fields={FIELDS} phase="unverified" onAction={vi.fn()} />)
    expect(button().className).toBe('btn btn-primary')
    expect(button().textContent).toBe('接通↵')
  })

  it('C3 动作位文案随态带 ↵：接通↵/新开↵/重试↵/重连↵；协商中禁用且无 ↵', () => {
    const view = renderBlock('unverified')
    const cases: Array<[TitlePhase, string]> = [
      ['established', '新开↵'],
      ['failed', '重试↵'],
      ['disconnected', '重连↵'],
    ]
    for (const [phase, label] of cases) {
      view.rerender(<TitleBlock fields={FIELDS} phase={phase} onAction={vi.fn()} />)
      expect(screen.getByRole('button', { name: label })).toBeTruthy()
    }

    view.rerender(<TitleBlock fields={FIELDS} phase="negotiating" onAction={vi.fn()} />)
    const button = screen.getByRole('button') as HTMLButtonElement
    expect(button.textContent).toBe('协商中…')
    expect(button.disabled).toBe(true)
    // 全程不渲染原始 key。
    expect(document.body.textContent).not.toContain('titleblock.')
  })
})

describe('Round 10：指纹格回传真实指纹', () => {
  it('fingerprint 显示 SHA256 尾段，title 为完整指纹；空值 "—"', () => {
    const fields = {
      ...FIELDS,
      fingerprint: 'SHA256:…AbCdEf0123',
      fingerprintFull: 'SHA256:AbCdEf0123456789+/xyz=',
    }
    render(<TitleBlock fields={fields} phase="established" onAction={vi.fn()} />)
    const cells = document.querySelectorAll('.titleblock .tb-cell')
    const fpCell = cells[3]
    expect(fpCell.querySelector('.tb-label')!.textContent).toBe('指纹')
    const value = fpCell.querySelector('.tb-value') as HTMLElement
    expect(value.textContent).toBe('SHA256:…AbCdEf0123')
    expect(value.getAttribute('title')).toBe('SHA256:AbCdEf0123456789+/xyz=')
    cleanup()
    // 未连接/无名：显示 "—"。
    render(<TitleBlock fields={FIELDS} phase="unverified" onAction={vi.fn()} />)
    const fp2 = document.querySelectorAll('.titleblock .tb-cell')[3].querySelector('.tb-value')!
    expect(fp2.textContent).toBe('—')
  })
})
