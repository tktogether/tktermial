//! 远端权限展示/解析（F5 Task 4）：权限串、八进制、属主与输入校验。

import { describe, expect, it } from 'vitest'
import {
  MAX_PERMISSION_MODE,
  formatModeOctal,
  formatModeString,
  formatOwner,
  parsePermissionInput,
} from '../permissions'

describe('formatModeString（rwx 形态）', () => {
  it('常见权限位：644/755/600/777', () => {
    expect(formatModeString(0o644)).toBe('rw-r--r--')
    expect(formatModeString(0o755)).toBe('rwxr-xr-x')
    expect(formatModeString(0o600)).toBe('rw-------')
    expect(formatModeString(0o777)).toBe('rwxrwxrwx')
    expect(formatModeString(0)).toBe('---------')
  })

  it('忽略类型位，只展示低 12 位权限', () => {
    expect(formatModeString(0o100644)).toBe('rw-r--r--')
    expect(formatModeString(0o40755)).toBe('rwxr-xr-x')
    expect(formatModeString(0o120777)).toBe('rwxrwxrwx')
  })

  it('setuid/setgid/sticky 嵌入执行位（s/S/t/T）', () => {
    expect(formatModeString(0o4755)).toBe('rwsr-xr-x')
    expect(formatModeString(0o4644)).toBe('rwSr--r--')
    expect(formatModeString(0o2750)).toBe('rwxr-s---')
    expect(formatModeString(0o2640)).toBe('rw-r-S---')
    expect(formatModeString(0o1777)).toBe('rwxrwxrwt')
    expect(formatModeString(0o1666)).toBe('rw-rw-rwT')
    expect(formatModeString(0o7777)).toBe('rwsrwsrwt')
  })

  it('缺失/非法数值返回 null（由 UI 显示占位，不伪造权限）', () => {
    expect(formatModeString(undefined)).toBeNull()
    expect(formatModeString(null)).toBeNull()
    expect(formatModeString(Number.NaN)).toBeNull()
    expect(formatModeString(Number.POSITIVE_INFINITY)).toBeNull()
    expect(formatModeString(-1)).toBe('---------')
  })
})

describe('formatModeOctal（4 位八进制）', () => {
  it('补足 4 位并忽略类型位', () => {
    expect(formatModeOctal(0o644)).toBe('0644')
    expect(formatModeOctal(0o755)).toBe('0755')
    expect(formatModeOctal(0o4755)).toBe('4755')
    expect(formatModeOctal(0o7777)).toBe('7777')
    expect(formatModeOctal(0o100644)).toBe('0644')
    expect(formatModeOctal(0)).toBe('0000')
  })

  it('缺失值返回 null', () => {
    expect(formatModeOctal(undefined)).toBeNull()
    expect(formatModeOctal(Number.NaN)).toBeNull()
  })
})

describe('formatOwner（只展示 uid:gid）', () => {
  it('两侧齐全为 uid:gid；单侧缺失以 ? 占位；全缺失为 null', () => {
    expect(formatOwner(1000, 100)).toBe('1000:100')
    expect(formatOwner(0, 0)).toBe('0:0')
    expect(formatOwner(1000, undefined)).toBe('1000:?')
    expect(formatOwner(undefined, 100)).toBe('?:100')
    expect(formatOwner(undefined, undefined)).toBeNull()
    expect(formatOwner(null, null)).toBeNull()
  })
})

describe('parsePermissionInput（八进制 / rwx 字符串）', () => {
  it('八进制输入：1–4 位、可带一个前导零', () => {
    expect(parsePermissionInput('755')).toEqual({ ok: true, mode: 0o755 })
    expect(parsePermissionInput('0755')).toEqual({ ok: true, mode: 0o755 })
    expect(parsePermissionInput('0644')).toEqual({ ok: true, mode: 0o644 })
    expect(parsePermissionInput('0')).toEqual({ ok: true, mode: 0 })
    expect(parsePermissionInput('7777')).toEqual({ ok: true, mode: 0o7777 })
    expect(parsePermissionInput('754')).toEqual({ ok: true, mode: 0o754 })
    // 特殊位 4 位值可再带一个前导 0（04755/07777）。
    expect(parsePermissionInput('04755')).toEqual({ ok: true, mode: 0o4755 })
    expect(parsePermissionInput('07777')).toEqual({ ok: true, mode: 0o7777 })
    expect(parsePermissionInput('0475')).toEqual({ ok: true, mode: 0o475 })
    expect(parsePermissionInput('0999')).toEqual({ ok: false, reason: 'invalid' })
    expect(parsePermissionInput('077777')).toEqual({
      ok: false,
      reason: 'out-of-range',
    })
  })

  it('权限串输入：9 位与带类型前缀的 10 位都接受', () => {
    expect(parsePermissionInput('rwxr-xr-x')).toEqual({ ok: true, mode: 0o755 })
    expect(parsePermissionInput('rw-r--r--')).toEqual({ ok: true, mode: 0o644 })
    expect(parsePermissionInput('-rwxr-xr-x')).toEqual({ ok: true, mode: 0o755 })
    expect(parsePermissionInput('drwxr-xr-x')).toEqual({ ok: true, mode: 0o755 })
  })

  it('特殊位：s/S/t/T 与执行位组合', () => {
    expect(parsePermissionInput('rwsr-xr-x')).toEqual({ ok: true, mode: 0o4755 })
    expect(parsePermissionInput('rwSr--r--')).toEqual({ ok: true, mode: 0o4644 })
    expect(parsePermissionInput('rwxr-s---')).toEqual({ ok: true, mode: 0o2750 })
    expect(parsePermissionInput('rw-r-S---')).toEqual({ ok: true, mode: 0o2640 })
    expect(parsePermissionInput('rwxrwxrwt')).toEqual({ ok: true, mode: 0o1777 })
    expect(parsePermissionInput('rw-rw-rwT')).toEqual({ ok: true, mode: 0o1666 })
  })

  it('往返：任意权限位格式化后再解析保持一致', () => {
    for (const mode of [0, 0o600, 0o644, 0o755, 0o4755, 0o2640, 0o1777, 0o7777]) {
      const text = formatModeString(mode)
      expect(text).not.toBeNull()
      expect(parsePermissionInput(text as string)).toEqual({ ok: true, mode })
    }
  })

  it('空值/非法字符/超范围拒绝，不静默降级', () => {
    expect(parsePermissionInput('')).toEqual({ ok: false, reason: 'empty' })
    expect(parsePermissionInput('   ')).toEqual({ ok: false, reason: 'empty' })
    expect(parsePermissionInput('888')).toEqual({ ok: false, reason: 'invalid' })
    expect(parsePermissionInput('75x')).toEqual({ ok: false, reason: 'invalid' })
    expect(parsePermissionInput('rwxr-xr-')).toEqual({ ok: false, reason: 'invalid' })
    expect(parsePermissionInput('rwxr-xr-xx')).toEqual({ ok: false, reason: 'invalid' })
    expect(parsePermissionInput('10000')).toEqual({ ok: false, reason: 'out-of-range' })
    expect(parsePermissionInput('77777')).toEqual({ ok: false, reason: 'out-of-range' })
    // 4 位上限即 0o7777；不属于八进制的大数按非法处理。
    expect(MAX_PERMISSION_MODE).toBe(0o7777)
  })
})