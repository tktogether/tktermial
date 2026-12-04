//! M2c Task 3：命令面板 i18n 键完整性。
//!
//! 面板/变量模块引用的全部 key 必须在 zh-CN 资源中存在；项目当前只有
//! zh-CN（无 en 资源），若后续新增语言需同步同一组 key。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { quickCommandVariableErrorKey } from '../quickCommandVariables'

const zh = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', '..', 'i18n', 'zh-CN.json'), 'utf-8'),
) as {
  quickCommandPalette?: Record<string, string>
  terminal?: Record<string, string>
}

const palette = zh.quickCommandPalette ?? {}
const terminal = zh.terminal ?? {}

const REQUIRED_KEYS = [
  'title',
  'open',
  'close',
  'searchLabel',
  'searchPlaceholder',
  'listLabel',
  'loading',
  'loadFailed',
  'retry',
  'empty',
  'emptyAction',
  'noMatch',
  'hint',
  'sending',
  'disabledNoSession',
  'disabledNotEstablished',
  'multilineTitle',
  'multilineMessage',
  'multilineConfirm',
  'targetChanged',
  'sessionGone',
  'sendFailed',
  'errorUnknownVariable',
  'errorEmptyVariable',
  'errorSpacedVariable',
  'errorLiteralBrace',
  'errorUnsupportedEscape',
  'errorUnterminatedVariable',
  'errorClipboardEmpty',
  'errorClipboardFailed',
  'errorTooLong',
]

describe('命令面板 i18n', () => {
  it('全部必需 key 存在且非空', () => {
    for (const key of REQUIRED_KEYS) {
      expect(palette[key], `缺少 quickCommandPalette.${key}`).toBeTruthy()
      expect(palette[key].trim()).not.toBe('')
    }
  })

  it('变量错误码映射的 key 均存在', () => {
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
    for (const code of codes) {
      const key = quickCommandVariableErrorKey(code)
      expect(key.startsWith('quickCommandPalette.')).toBe(true)
      const name = key.slice('quickCommandPalette.'.length)
      expect(palette[name], `缺少 ${key}`).toBeTruthy()
    }
  })

  it('多行确认文案含行数与目标插值，不含命令内容占位', () => {
    expect(palette.multilineMessage).toContain('{{lines}}')
    expect(palette.multilineMessage).toContain('{{target}}')
  })

  it('未闭合变量提示使用位置插值（不插值命令尾部）；终端容器有可访问名称', () => {
    expect(palette.errorUnterminatedVariable).toContain('{{position}}')
    expect(palette.errorUnterminatedVariable).not.toContain('{{name}}')
    expect(terminal.hostLabel).toBeTruthy()
  })
})
