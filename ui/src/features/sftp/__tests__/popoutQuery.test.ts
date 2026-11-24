//! 弹出窗口启动上下文解析测试（F1 Task 2，TDD）：
//!
//! - Rust 命令通过 initialization_script 注入 `{sessionId, hostId, label}`
//!   （全局对象），URL query 仅作为等价兜底；两条来源都必须严格校验；
//! - 仅接受正安全整数 session、受限长度且无控制字符的 host/label；
//!   非法值标记 invalid（前端显示错误 + 关闭按钮，不发起文件命令）；
//! - 非 popout 上下文（无注入、无 query / 非 sftp 标记）视为 main；
//! - 注入存在时以注入为权威（不回落 query，避免半旧参数）。

import { describe, expect, it } from 'vitest'
import {
  POPOUT_HOST_ID_MAX_CHARS,
  POPOUT_LABEL_MAX_CHARS,
  parsePopoutPayload,
  parsePopoutSearch,
  resolvePopoutBootstrap,
} from '../popoutQuery'

describe('注入载荷解析（initialization_script）', () => {
  it('合法载荷 → popout 上下文（数字 session、host/label 原样）', () => {
    expect(
      parsePopoutPayload({ sessionId: 42, hostId: 'bm-1', label: 'web-01' }),
    ).toEqual({
      kind: 'popout',
      context: { sessionId: 42, hostId: 'bm-1', label: 'web-01' },
    })
  })

  it('十进制字符串 session 与缺省/空 host → 归一化', () => {
    expect(
      parsePopoutPayload({ sessionId: '42', label: 'web-01' }),
    ).toEqual({
      kind: 'popout',
      context: { sessionId: 42, hostId: null, label: 'web-01' },
    })
    expect(
      parsePopoutPayload({ sessionId: 42, hostId: '', label: 'web-01' }),
    ).toEqual({
      kind: 'popout',
      context: { sessionId: 42, hostId: null, label: 'web-01' },
    })
  })

  it.each([
    ['sessionId 缺失', { hostId: 'bm-1', label: 'web-01' }],
    ['sessionId=0', { sessionId: 0, label: 'web-01' }],
    ['sessionId 负数', { sessionId: -1, label: 'web-01' }],
    ['sessionId 小数', { sessionId: 1.5, label: 'web-01' }],
    ['sessionId 非数字', { sessionId: 'abc', label: 'web-01' }],
    ['sessionId 超过安全整数', { sessionId: Number.MAX_SAFE_INTEGER + 1, label: 'web-01' }],
    ['label 缺失', { sessionId: 42 }],
    ['label 空白', { sessionId: 42, label: '   ' }],
    ['label 非字符串', { sessionId: 42, label: 7 }],
    ['label 超长', { sessionId: 42, label: 'x'.repeat(POPOUT_LABEL_MAX_CHARS + 1) }],
    ['label 含控制字符', { sessionId: 42, label: 'web\u0000-01' }],
    ['host 超长', { sessionId: 42, hostId: 'h'.repeat(POPOUT_HOST_ID_MAX_CHARS + 1), label: 'web' }],
    ['host 含控制字符', { sessionId: 42, hostId: 'bm\n-1', label: 'web' }],
    ['载荷非对象', 'popout=sftp'],
    ['载荷为 null', null],
  ])('%s → invalid', (_name, payload) => {
    expect(parsePopoutPayload(payload)).toMatchObject({ kind: 'invalid' })
  })

  it('label 长度恰好等于上限可用', () => {
    const label = 'x'.repeat(POPOUT_LABEL_MAX_CHARS)
    const parsed = parsePopoutPayload({ sessionId: 42, label })
    expect(parsed.kind).toBe('popout')
    if (parsed.kind === 'popout') expect(parsed.context.label).toBe(label)
  })
})

describe('URL query 兜底解析（dev/prod 同一纯函数）', () => {
  it('无 popout 标记 → main（主窗口正常工作，不受无关 query 影响）', () => {
    expect(parsePopoutSearch('')).toEqual({ kind: 'main' })
    expect(parsePopoutSearch('?foo=bar')).toEqual({ kind: 'main' })
    expect(parsePopoutSearch('?popout=other&session=42')).toEqual({ kind: 'main' })
  })

  it('popout=sftp + 合法参数 → popout（label 解码）', () => {
    expect(
      parsePopoutSearch('?popout=sftp&session=42&host=bm-1&label=web%2001'),
    ).toEqual({
      kind: 'popout',
      context: { sessionId: 42, hostId: 'bm-1', label: 'web 01' },
    })
  })

  it('host 缺省 → null；session 只接受十进制正整数', () => {
    expect(parsePopoutSearch('?popout=sftp&session=42&label=web')).toEqual({
      kind: 'popout',
      context: { sessionId: 42, hostId: null, label: 'web' },
    })
    for (const session of ['0', '-1', '1.5', 'abc', '', '1e3']) {
      expect(
        parsePopoutSearch(`?popout=sftp&session=${encodeURIComponent(session)}&label=web`),
      ).toMatchObject({ kind: 'invalid' })
    }
  })

  it('缺失/超长 label 与超长 host → invalid', () => {
    expect(parsePopoutSearch('?popout=sftp&session=42')).toMatchObject({ kind: 'invalid' })
    expect(
      parsePopoutSearch(
        `?popout=sftp&session=42&label=${'x'.repeat(POPOUT_LABEL_MAX_CHARS + 1)}`,
      ),
    ).toMatchObject({ kind: 'invalid' })
    expect(
      parsePopoutSearch(
        `?popout=sftp&session=42&host=${'h'.repeat(POPOUT_HOST_ID_MAX_CHARS + 1)}&label=web`,
      ),
    ).toMatchObject({ kind: 'invalid' })
  })
})

describe('来源优先级', () => {
  it('注入存在时以注入为权威：注入合法 + query 非法 → popout', () => {
    expect(
      resolvePopoutBootstrap(
        { sessionId: 42, hostId: 'bm-1', label: 'web' },
        '?popout=sftp&session=0&label=',
      ),
    ).toMatchObject({ kind: 'popout', context: { sessionId: 42 } })
  })

  it('注入存在但非法 → invalid（不回落到 query）', () => {
    expect(
      resolvePopoutBootstrap(
        { sessionId: 0, label: 'web' },
        '?popout=sftp&session=42&label=web',
      ),
    ).toMatchObject({ kind: 'invalid' })
  })

  it('无注入 → 使用 query', () => {
    expect(resolvePopoutBootstrap(undefined, '?popout=sftp&session=42&label=web')).toMatchObject({
      kind: 'popout',
    })
    expect(resolvePopoutBootstrap(undefined, '')).toEqual({ kind: 'main' })
  })
})