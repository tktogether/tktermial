//! 历史保留范围共享模块测试（F5 Task 5-1a）。
//!
//! 常量与解析从 `TransferQueue.tsx` 抽出，供设置页（5-1b）与传输总览共用；
//! 解析规则必须与既有实现一致：纯数字字符串、安全整数、落在 [min, max]。

import { describe, expect, it } from 'vitest'
import {
  RETENTION_COUNT_MAX,
  RETENTION_COUNT_MIN,
  RETENTION_DAYS_MAX,
  RETENTION_DAYS_MIN,
  parseRetentionInput,
} from '../retentionSettings'

describe('范围常量', () => {
  it('天数 1–3650、条数 1–5000', () => {
    expect(RETENTION_DAYS_MIN).toBe(1)
    expect(RETENTION_DAYS_MAX).toBe(3650)
    expect(RETENTION_COUNT_MIN).toBe(1)
    expect(RETENTION_COUNT_MAX).toBe(5000)
  })
})

describe('parseRetentionInput', () => {
  it('空串与纯空白返回 null', () => {
    expect(parseRetentionInput('', 1, 3650)).toBeNull()
    expect(parseRetentionInput('   ', 1, 3650)).toBeNull()
    expect(parseRetentionInput('\t\n', 1, 3650)).toBeNull()
  })

  it('0、负数返回 null', () => {
    expect(parseRetentionInput('0', 1, 3650)).toBeNull()
    expect(parseRetentionInput('-1', 1, 3650)).toBeNull()
    expect(parseRetentionInput('-3650', 1, 3650)).toBeNull()
  })

  it('小数、科学计数法、正号、十六进制返回 null', () => {
    expect(parseRetentionInput('1.5', 1, 3650)).toBeNull()
    expect(parseRetentionInput('1e3', 1, 3650)).toBeNull()
    expect(parseRetentionInput('1E3', 1, 3650)).toBeNull()
    expect(parseRetentionInput('+30', 1, 3650)).toBeNull()
    expect(parseRetentionInput('0x1f', 1, 3650)).toBeNull()
  })

  it('非数字字符与混合内容返回 null', () => {
    expect(parseRetentionInput('abc', 1, 3650)).toBeNull()
    expect(parseRetentionInput('30天', 1, 3650)).toBeNull()
    expect(parseRetentionInput('3 0', 1, 3650)).toBeNull()
    expect(parseRetentionInput('１', 1, 3650)).toBeNull()
  })

  it('超出范围返回 null', () => {
    expect(parseRetentionInput('3651', 1, 3650)).toBeNull()
    expect(parseRetentionInput('5001', 1, 5000)).toBeNull()
    expect(parseRetentionInput('999999999999999999999', 1, 3650)).toBeNull()
  })

  it('合法边界返回对应数值', () => {
    expect(parseRetentionInput('1', 1, 3650)).toBe(1)
    expect(parseRetentionInput('3650', 1, 3650)).toBe(3650)
    expect(parseRetentionInput('5000', 1, 5000)).toBe(5000)
  })

  it('前后空白去除后解析', () => {
    expect(parseRetentionInput(' 30 ', 1, 3650)).toBe(30)
    expect(parseRetentionInput('\t200\n', 1, 5000)).toBe(200)
  })

  it('默认策略值 30 天 / 200 条合法', () => {
    expect(parseRetentionInput('30', RETENTION_DAYS_MIN, RETENTION_DAYS_MAX)).toBe(30)
    expect(parseRetentionInput('200', RETENTION_COUNT_MIN, RETENTION_COUNT_MAX)).toBe(200)
  })
})