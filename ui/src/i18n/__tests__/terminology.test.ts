//! 术语回归（H2b R3）：面向用户的界面文案统一使用“主机”，不得再出现
//! “书签”。代码注释与内部字段名（bookmark）不受此约束。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import zhCN from '../zh-CN.json'

describe('zh-CN 术语（主机）', () => {
  it('整个语言文件不再出现“书签”', () => {
    const raw = readFileSync(join(import.meta.dirname, '..', 'zh-CN.json'), 'utf-8')
    expect(raw).not.toContain('书签')
  })

  it('凭证库转换与遗留凭证文案使用“主机”表述', () => {
    expect(zhCN.credentials.convertAlreadyHostOwned).toBe(
      '该主机已有随主机凭证（仍被主机引用）',
    )
    expect(zhCN.credentials.orphanNote).toContain('仍被主机引用的条目需先处理对应主机')
    expect(zhCN.credentials.orphanUsage).toBe('无主机引用')
    expect(zhCN.credentials.orphanCleanupConfirmMessage).toBe(
      '凭证「{{name}}」已无任何主机引用，清理后不可恢复。确认清理？',
    )
  })

  it('未保存主机的清理错误条不误写“已保存”', () => {
    expect(zhCN.app.ownedCleanupBlockedFailed).toContain('主机尚未保存')
    expect(zhCN.app.ownedCleanupConflictFailed).toContain('主机尚未保存')
    expect(zhCN.app.ownedCleanupBlockedFailed).not.toContain('已保存')
    expect(zhCN.app.ownedCleanupConflictFailed).not.toContain('已保存')
  })
})