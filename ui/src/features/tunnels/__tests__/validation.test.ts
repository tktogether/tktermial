//! M2b 隧道规则校验单测：镜像 `core/src/model.rs::validate_tunnel_rules`。

import { describe, expect, it } from 'vitest'
import type { TunnelRule } from '../types'
import {
  MAX_TUNNEL_HOST_CHARS,
  MAX_TUNNEL_RULES,
  isLoopbackTunnelHost,
  normalizeTunnelRulesForSave,
  validateTunnelRule,
  validateTunnelRules,
} from '../validation'

function makeRule(overrides: Partial<TunnelRule> = {}): TunnelRule {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    kind: 'local',
    bind_host: '127.0.0.1',
    bind_port: 8080,
    target_host: '10.0.0.2',
    target_port: 80,
    enabled: true,
    ...overrides,
  }
}

describe('isLoopbackTunnelHost', () => {
  it('允许 127.0.0.1 / ::1 / localhost（ASCII 大小写不敏感）', () => {
    expect(isLoopbackTunnelHost('127.0.0.1')).toBe(true)
    expect(isLoopbackTunnelHost('::1')).toBe(true)
    expect(isLoopbackTunnelHost('localhost')).toBe(true)
    expect(isLoopbackTunnelHost('LOCALHOST')).toBe(true)
    expect(isLoopbackTunnelHost('LocalHost')).toBe(true)
  })

  it('拒绝 localhost. / 127.0.0.2 / ::ffff:127.0.0.1 / [::1] / 0.0.0.0 / :: / LAN', () => {
    for (const host of [
      'localhost.',
      '127.0.0.2',
      '::ffff:127.0.0.1',
      '[::1]',
      '0.0.0.0',
      '::',
      '192.168.1.10',
      'example.com',
    ]) {
      expect(isLoopbackTunnelHost(host), host).toBe(false)
    }
  })
})

describe('validateTunnelRule', () => {
  it('local / remote / dynamic 合法规则通过', () => {
    expect(validateTunnelRule(makeRule())).toEqual({})
    expect(
      validateTunnelRule(
        makeRule({
          kind: 'remote',
          bind_host: '0.0.0.0',
          bind_port: 0,
          target_host: '127.0.0.1',
          target_port: 3000,
        }),
      ),
    ).toEqual({})
    expect(
      validateTunnelRule(
        makeRule({
          kind: 'dynamic',
          bind_host: '  LOCALHOST  ',
          bind_port: 1080,
          target_host: '',
          target_port: 0,
        }),
      ),
    ).toEqual({})
  })

  it('local 与 dynamic 拒绝非回环地址与端口 0', () => {
    expect(validateTunnelRule(makeRule({ bind_host: '0.0.0.0' })).bind_host).toBe('errLoopbackOnly')
    expect(validateTunnelRule(makeRule({ bind_host: 'localhost.' })).bind_host).toBe('errLoopbackOnly')
    expect(validateTunnelRule(makeRule({ bind_host: '127.0.0.2' })).bind_host).toBe('errLoopbackOnly')
    expect(validateTunnelRule(makeRule({ bind_host: '[::1]' })).bind_host).toBe('errLoopbackOnly')
    expect(validateTunnelRule(makeRule({ bind_port: 0 })).bind_port).toBe('errPortRange')
    expect(validateTunnelRule(makeRule({ bind_port: 65536 })).bind_port).toBe('errPortRange')
    expect(
      validateTunnelRule(makeRule({ kind: 'dynamic', bind_port: 0, target_host: '', target_port: 0 }))
        .bind_port,
    ).toBe('errPortRange')
  })

  it('dynamic 拒绝空白或非空 target_host 及非零 target_port', () => {
    expect(
      validateTunnelRule(makeRule({ kind: 'dynamic', target_host: '  ', target_port: 0 }))
        .target_host,
    ).toBe('errDynamicTargetEmpty')
    expect(
      validateTunnelRule(makeRule({ kind: 'dynamic', target_host: '10.0.0.1', target_port: 0 }))
        .target_host,
    ).toBe('errDynamicTargetEmpty')
    expect(
      validateTunnelRule(makeRule({ kind: 'dynamic', target_host: '', target_port: 8080 }))
        .target_port,
    ).toBe('errDynamicTargetPortZero')
  })

  it('remote 允许 bind_port 0，但要求 target_host 非空且 target_port 1–65535', () => {
    expect(
      validateTunnelRule(makeRule({ kind: 'remote', bind_port: 0, target_port: 0 })).target_port,
    ).toBe('errPortRange')
    expect(
      validateTunnelRule(makeRule({ kind: 'remote', bind_port: -1 })).bind_port,
    ).toBe('errRemoteBindPortRange')
    expect(
      validateTunnelRule(makeRule({ kind: 'remote', bind_port: 70000 })).bind_port,
    ).toBe('errRemoteBindPortRange')
  })

  it('拒绝超过 255 UTF-16 码元、内部空白及禁用控制/Bidi/零宽字符', () => {
    // 128 个非 BMP 字符（如 😀）= 128 个码点，但 256 个 UTF-16 码元
    const astral = '😀'.repeat(128)
    expect(astral.length).toBe(256)
    expect(validateTunnelRule(makeRule({ target_host: astral })).target_host).toBe('errHostTooLong')
    expect(
      validateTunnelRule(makeRule({ target_host: 'a'.repeat(MAX_TUNNEL_HOST_CHARS + 1) }))
        .target_host,
    ).toBe('errHostTooLong')
    expect(validateTunnelRule(makeRule({ target_host: '10.0. 0.1' })).target_host).toBe(
      'errHostWhitespace',
    )
    expect(validateTunnelRule(makeRule({ target_host: '10.0.0.1\n' })).target_host).toBe(
      'errHostForbiddenChar',
    )
    expect(validateTunnelRule(makeRule({ target_host: '10.0.0.1\u202e' })).target_host).toBe(
      'errHostForbiddenChar',
    )
    expect(validateTunnelRule(makeRule({ target_host: '10.0.0.1\u200b' })).target_host).toBe(
      'errHostForbiddenChar',
    )
  })

  it('禁用规则仍执行严格校验', () => {
    expect(validateTunnelRule(makeRule({ enabled: false, bind_host: '0.0.0.0' })).bind_host).toBe(
      'errLoopbackOnly',
    )
  })
})

describe('validateTunnelRules & normalizeTunnelRulesForSave', () => {
  it('拒绝超过 32 条与重复 ID', () => {
    const tooMany = Array.from({ length: MAX_TUNNEL_RULES + 1 }, (_, i) =>
      makeRule({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }),
    )
    expect(validateTunnelRules(tooMany).formError).toBe('errMaxRules')

    const dup = [makeRule({ id: 'same' }), makeRule({ id: 'same' })]
    expect(validateTunnelRules(dup).formError).toBe('errDuplicateRuleId')
  })

  it('normalizeTunnelRulesForSave 执行 trim 并强保 dynamic 空目标', () => {
    const normalized = normalizeTunnelRulesForSave([
      makeRule({ bind_host: '  127.0.0.1  ', target_host: '  10.0.0.2  ' }),
      makeRule({ kind: 'dynamic', bind_host: ' ::1 ', target_host: 'x', target_port: 9 }),
    ])
    expect(normalized[0].bind_host).toBe('127.0.0.1')
    expect(normalized[0].target_host).toBe('10.0.0.2')
    expect(normalized[1].bind_host).toBe('::1')
    expect(normalized[1].target_host).toBe('')
    expect(normalized[1].target_port).toBe(0)
  })
})
