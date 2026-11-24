//! 全局 Enter（图签动作位）守卫（F4 实机验收 D-FAIL-1）：
//! 目录树节点/面板内的 Enter 归树处理（只导航），不得触发“新开/接通”；
//! 原生/自定义按钮的既有排除保持不变。

import { describe, expect, it } from 'vitest'
import { shouldIgnoreTitleAction } from '../globalEnter'

function treeTargets(): {
  panel: HTMLElement
  item: HTMLElement
  name: HTMLElement
} {
  const panel = document.createElement('div')
  panel.className = 'sftp-tree-panel'
  panel.setAttribute('role', 'dialog')
  const item = document.createElement('div')
  item.setAttribute('role', 'treeitem')
  item.tabIndex = 0
  const name = document.createElement('span')
  name.className = 'sftp-tree-name'
  item.appendChild(name)
  panel.appendChild(item)
  return { panel, item, name }
}

describe('全局 Enter 守卫（F4 D-FAIL-1）', () => {
  it('目录树 treeitem 及其子元素、树面板内的目标不触发图签动作位', () => {
    const { panel, item, name } = treeTargets()
    expect(shouldIgnoreTitleAction(item, null)).toBe(true)
    expect(shouldIgnoreTitleAction(name, null)).toBe(true)
    expect(shouldIgnoreTitleAction(panel, null)).toBe(true)
  })

  it('原生/自定义按钮保持既有排除；普通区域仍触发图签动作位', () => {
    const button = document.createElement('button')
    button.type = 'button'
    const roleButton = document.createElement('div')
    roleButton.setAttribute('role', 'button')
    roleButton.tabIndex = 0
    const plain = document.createElement('div')
    plain.className = 'sftp-row'

    expect(shouldIgnoreTitleAction(button, button)).toBe(true)
    expect(shouldIgnoreTitleAction(roleButton, roleButton)).toBe(true)
    expect(shouldIgnoreTitleAction(plain, plain)).toBe(false)
    expect(shouldIgnoreTitleAction(window, null)).toBe(false)
  })
})