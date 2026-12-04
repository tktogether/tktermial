//! M2c Task 3：快捷命令变量解析（纯函数，发送前唯一展开入口）。
//!
//! 固定语法且大小写敏感：{{date}} / {{time}} / {{uuid}} / {{clipboard}}。
//! 拒绝含空格的变量、未知变量、字面大括号与不支持的转义；求值顺序固定为
//! 语法校验 → 读剪贴板（仅必要时一次）→ 展开 → 多行检查 → 超长检查。

import { describe, expect, it, vi } from 'vitest'
import {
  parseQuickCommandVariables,
  quickCommandVariableErrorKey,
  resolveQuickCommandVariables,
} from '../quickCommandVariables'

// 默认剪贴板读取（未注入 options.clipboard 时）：区分空与读取失败。
const clipboardDefault = vi.hoisted(() => ({
  result: { ok: true, text: null } as
    | { ok: true; text: string | null }
    | { ok: false },
}))
vi.mock('../../terminal/clipboard', () => ({
  readClipboardTextResult: vi.fn(async () => clipboardDefault.result),
}))

/** 本地时区固定时刻：date/time 取本地字段，不受运行环境时区影响。 */
const FIXED_NOW = new Date(2026, 11, 4, 9, 5, 7)

describe('语法校验', () => {
  it('接受四个固定变量并保留出现位置', () => {
    const result = parseQuickCommandVariables(
      'echo {{date}} {{time}} {{uuid}} {{clipboard}}',
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.tokens.map((token) => token.name)).toEqual([
      'date',
      'time',
      'uuid',
      'clipboard',
    ])
    expect(result.tokens[0].start).toBe(5)
    expect(result.tokens[0].end).toBe(13)
  })

  it('大小写敏感：{{DATE}} 是未知变量', () => {
    const result = parseQuickCommandVariables('echo {{DATE}}')
    expect(result).toEqual({
      ok: false,
      error: { code: 'unknown_variable', name: 'DATE' },
    })
  })

  it('大小写敏感：{{CLIPBOARD}} 同样拒绝（不读取剪贴板）', async () => {
    const clipboard = vi.fn().mockResolvedValue('secret')
    const result = await resolveQuickCommandVariables('echo {{CLIPBOARD}}', {
      clipboard,
    })
    expect(result).toEqual({
      ok: false,
      error: { code: 'unknown_variable', name: 'CLIPBOARD' },
    })
    expect(clipboard).not.toHaveBeenCalled()
  })

  it('拒绝含空格的变量并携带原样变量名', () => {
    const result = parseQuickCommandVariables('echo {{ date }}')
    expect(result).toEqual({
      ok: false,
      error: { code: 'spaced_variable', name: ' date ' },
    })
  })

  it('拒绝未知变量并携带变量名', () => {
    const result = parseQuickCommandVariables('echo {{host}}')
    expect(result).toEqual({
      ok: false,
      error: { code: 'unknown_variable', name: 'host' },
    })
  })

  it('拒绝空变量名', () => {
    const result = parseQuickCommandVariables('echo {{}}')
    expect(result).toEqual({
      ok: false,
      error: { code: 'empty_variable', name: '' },
    })
  })

  it('拒绝字面大括号', () => {
    expect(parseQuickCommandVariables('echo {')).toEqual({
      ok: false,
      error: { code: 'literal_brace', name: '{' },
    })
    expect(parseQuickCommandVariables('echo }')).toEqual({
      ok: false,
      error: { code: 'literal_brace', name: '}' },
    })
    expect(parseQuickCommandVariables('echo {{{date}}}')).toEqual({
      ok: false,
      error: { code: 'literal_brace', name: '{' },
    })
  })

  it('拒绝未闭合变量：固定占位 + 起始位置，不包含命令尾部', () => {
    expect(parseQuickCommandVariables('echo {{date')).toEqual({
      ok: false,
      error: { code: 'unterminated_variable', name: '{{', position: 6 },
    })
    // 尾部（可能含敏感内容）不得进入错误载荷。
    const sensitive = parseQuickCommandVariables('echo {{token=SECRET-VALUE')
    expect(sensitive).toEqual({
      ok: false,
      error: { code: 'unterminated_variable', name: '{{', position: 6 },
    })
    expect(JSON.stringify(sensitive)).not.toContain('SECRET-VALUE')

    // 位置按码点计数：emoji 前缀记 1 个字符（与 8000 上限语义一致）。
    expect(parseQuickCommandVariables('🚀 {{date')).toEqual({
      ok: false,
      error: { code: 'unterminated_variable', name: '{{', position: 3 },
    })
    expect(parseQuickCommandVariables('中文🚀 {{date')).toEqual({
      ok: false,
      error: { code: 'unterminated_variable', name: '{{', position: 5 },
    })
  })

  it('拒绝不支持的转义', () => {
    expect(parseQuickCommandVariables('echo \\{{date}}')).toEqual({
      ok: false,
      error: { code: 'unsupported_escape', name: '\\{' },
    })
    expect(parseQuickCommandVariables('echo \\}')).toEqual({
      ok: false,
      error: { code: 'unsupported_escape', name: '\\}' },
    })
  })

  it('普通文本中的反斜杠（Windows 路径）不视为转义', () => {
    const result = parseQuickCommandVariables('cd C:\\Users\\me && echo {{date}}')
    expect(result.ok).toBe(true)
  })

  it('emoji 与中文原样保留', () => {
    const result = parseQuickCommandVariables('echo 🚀 日志-{{date}}')
    expect(result.ok).toBe(true)
  })
})

describe('展开求值', () => {
  it('date/time 使用本地时区同一时刻', async () => {
    let calls = 0
    const result = await resolveQuickCommandVariables(
      'echo {{date}} {{time}}',
      {
        now: () => {
          calls += 1
          return FIXED_NOW
        },
      },
    )
    expect(calls).toBe(1)
    expect(result).toEqual({
      ok: true,
      value: {
        text: 'echo 2026-12-04 09:05:07',
        lineCount: 1,
        multiline: false,
      },
    })
  })

  it('uuid 每次出现独立生成（顺序与出现顺序一致）', async () => {
    let counter = 0
    const result = await resolveQuickCommandVariables('{{uuid}} {{uuid}}', {
      uuid: () => {
        counter += 1
        return `uuid-${counter}`
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.text).toBe('uuid-1 uuid-2')
  })

  it('未注入 uuid 时使用 crypto.randomUUID 且两值不同', async () => {
    const result = await resolveQuickCommandVariables('{{uuid}}|{{uuid}}')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const [first, second] = result.value.text.split('|')
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(second).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(first).not.toBe(second)
  })

  it('剪贴板只读取一次，多个变量复用同一值', async () => {
    const clipboard = vi.fn().mockResolvedValue('shared')
    const result = await resolveQuickCommandVariables(
      '{{clipboard}} {{clipboard}}',
      { clipboard },
    )
    expect(clipboard).toHaveBeenCalledTimes(1)
    expect(result).toEqual({
      ok: true,
      value: { text: 'shared shared', lineCount: 1, multiline: false },
    })
  })

  it('无剪贴板变量时不读取剪贴板', async () => {
    const clipboard = vi.fn().mockResolvedValue('never')
    await resolveQuickCommandVariables('echo {{date}}', {
      now: FIXED_NOW,
      clipboard,
    })
    expect(clipboard).not.toHaveBeenCalled()
  })

  it('语法错误先于剪贴板读取（即便变量在前）', async () => {
    const clipboard = vi.fn().mockResolvedValue('never')
    const result = await resolveQuickCommandVariables(
      '{{clipboard}} {{host}}',
      { clipboard },
    )
    expect(result).toEqual({
      ok: false,
      error: { code: 'unknown_variable', name: 'host' },
    })
    expect(clipboard).not.toHaveBeenCalled()
  })

  it('剪贴板为空拒绝', async () => {
    for (const value of ['', null]) {
      const result = await resolveQuickCommandVariables('{{clipboard}}', {
        clipboard: vi.fn().mockResolvedValue(value),
      })
      expect(result).toEqual({
        ok: false,
        error: { code: 'clipboard_empty', name: 'clipboard' },
      })
    }
  })

  it('剪贴板读取抛错拒绝', async () => {
    const result = await resolveQuickCommandVariables('{{clipboard}}', {
      clipboard: vi.fn().mockRejectedValue(new Error('denied')),
    })
    expect(result).toEqual({
      ok: false,
      error: { code: 'clipboard_failed', name: 'clipboard' },
    })
  })

  it('默认读取：空剪贴板与读取失败分别分类', async () => {
    clipboardDefault.result = { ok: true, text: null }
    expect(await resolveQuickCommandVariables('{{clipboard}}')).toEqual({
      ok: false,
      error: { code: 'clipboard_empty', name: 'clipboard' },
    })

    clipboardDefault.result = { ok: false }
    expect(await resolveQuickCommandVariables('{{clipboard}}')).toEqual({
      ok: false,
      error: { code: 'clipboard_failed', name: 'clipboard' },
    })

    clipboardDefault.result = { ok: true, text: 'ok' }
    expect(await resolveQuickCommandVariables('{{clipboard}}')).toEqual({
      ok: true,
      value: { text: 'ok', lineCount: 1, multiline: false },
    })
  })

  it('展开后含换行标记为多行并给出行数', async () => {
    const lf = await resolveQuickCommandVariables('echo {{clipboard}}', {
      clipboard: vi.fn().mockResolvedValue('one\ntwo'),
    })
    expect(lf.ok).toBe(true)
    if (!lf.ok) return
    expect(lf.value.text).toBe('echo one\ntwo')
    expect(lf.value.multiline).toBe(true)
    expect(lf.value.lineCount).toBe(2)

    const crlf = await resolveQuickCommandVariables('echo {{clipboard}}', {
      clipboard: vi.fn().mockResolvedValue('one\r\ntwo\r\nthree'),
    })
    expect(crlf.ok).toBe(true)
    if (!crlf.ok) return
    expect(crlf.value.lineCount).toBe(3)

    // 单独 CR（旧式 Mac 行尾）同样按换行处理。
    const cr = await resolveQuickCommandVariables('echo {{clipboard}}', {
      clipboard: vi.fn().mockResolvedValue('one\rtwo'),
    })
    expect(cr.ok).toBe(true)
    if (!cr.ok) return
    expect(cr.value.text).toBe('echo one\rtwo')
    expect(cr.value.multiline).toBe(true)
    expect(cr.value.lineCount).toBe(2)
  })

  it('展开后超过 8000 字符拒绝，等于上限允许', async () => {
    const over = await resolveQuickCommandVariables('{{clipboard}}', {
      clipboard: vi.fn().mockResolvedValue('x'.repeat(8001)),
    })
    expect(over).toEqual({
      ok: false,
      error: { code: 'expanded_too_long', name: 'clipboard' },
    })

    const exact = await resolveQuickCommandVariables('{{clipboard}}', {
      clipboard: vi.fn().mockResolvedValue('x'.repeat(8000)),
    })
    expect(exact.ok).toBe(true)
  })

  it('超长按 Unicode 字符计数（emoji 不按 UTF-16 双单元放大）', async () => {
    const exact = await resolveQuickCommandVariables('{{clipboard}}', {
      clipboard: vi.fn().mockResolvedValue('🚀'.repeat(8000)),
    })
    expect(exact.ok).toBe(true)

    const over = await resolveQuickCommandVariables('{{clipboard}}', {
      clipboard: vi.fn().mockResolvedValue('🚀'.repeat(8001)),
    })
    expect(over).toEqual({
      ok: false,
      error: { code: 'expanded_too_long', name: 'clipboard' },
    })
  })

  it('未知变量在任何副作用前拒绝，不返回半解析文本', async () => {
    const result = await resolveQuickCommandVariables(
      'echo {{date}} && {{unknown}}',
      { now: FIXED_NOW },
    )
    expect(result).toEqual({
      ok: false,
      error: { code: 'unknown_variable', name: 'unknown' },
    })
  })

  it('每个错误码都有 i18n key', () => {
    const codes = [
      'unknown_variable',
      'empty_variable',
      'spaced_variable',
      'literal_brace',
      'unsupported_escape',
      'unterminated_variable',
      'clipboard_empty',
      'clipboard_failed',
      'expanded_too_long',
    ] as const
    const keys = new Set<string>()
    for (const code of codes) {
      const key = quickCommandVariableErrorKey(code)
      expect(key.startsWith('quickCommandPalette.')).toBe(true)
      keys.add(key)
    }
    expect(keys.size).toBe(codes.length)
  })
})
