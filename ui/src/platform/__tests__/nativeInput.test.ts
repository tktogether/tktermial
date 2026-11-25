//! 原生输入提示治理测试：关闭属性覆盖初始 DOM 与后挂载弹层；已有
//! autocomplete（密码语义）不被覆盖；不改输入值。

import { afterEach, describe, expect, it } from 'vitest'
import {
  hardenNativeInput,
  installNativeInputHardening,
} from '../nativeInput'

afterEach(() => {
  document.body.innerHTML = ''
})

function attributes(element: Element): Record<string, string | null> {
  return {
    autocomplete: element.getAttribute('autocomplete'),
    spellcheck: element.getAttribute('spellcheck'),
    autocorrect: element.getAttribute('autocorrect'),
    autocapitalize: element.getAttribute('autocapitalize'),
  }
}

const OFF_ATTRIBUTES = {
  autocomplete: 'off',
  spellcheck: 'false',
  autocorrect: 'off',
  autocapitalize: 'off',
}

describe('installNativeInputHardening', () => {
  it('未声明 autocomplete 的 input/textarea 全部写入关闭属性', () => {
    document.body.innerHTML =
      '<input id="text" /><textarea id="area"></textarea>'
    const stop = installNativeInputHardening()
    try {
      expect(attributes(document.getElementById('text') as Element)).toEqual(
        OFF_ATTRIBUTES,
      )
      expect(attributes(document.getElementById('area') as Element)).toEqual(
        OFF_ATTRIBUTES,
      )
    } finally {
      stop()
    }
  })

  it('已有 autocomplete 不覆盖（密码 new-password 保持），其余关闭属性仍写入', () => {
    document.body.innerHTML =
      '<input id="password" type="password" autocomplete="new-password" />'
    const stop = installNativeInputHardening()
    try {
      expect(attributes(document.getElementById('password') as Element)).toEqual(
        { ...OFF_ATTRIBUTES, autocomplete: 'new-password' },
      )
    } finally {
      stop()
    }
  })

  it('MutationObserver 覆盖后挂载的弹层输入', async () => {
    const stop = installNativeInputHardening()
    try {
      const layer = document.createElement('div')
      layer.innerHTML = '<input id="late" /><textarea id="late-area"></textarea>'
      document.body.appendChild(layer)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(attributes(document.getElementById('late') as Element)).toEqual(
        OFF_ATTRIBUTES,
      )
      expect(
        attributes(document.getElementById('late-area') as Element),
      ).toEqual(OFF_ATTRIBUTES)
    } finally {
      stop()
    }
  })

  it('stop() 后新插入的输入不再写入关闭属性', async () => {
    const stop = installNativeInputHardening()
    stop()
    const late = document.createElement('input')
    document.body.appendChild(late)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(late.hasAttribute('autocomplete')).toBe(false)
    expect(late.hasAttribute('spellcheck')).toBe(false)
    expect(late.hasAttribute('autocorrect')).toBe(false)
    expect(late.hasAttribute('autocapitalize')).toBe(false)
  })

  it('不改输入值与已绑定事件', () => {
    const input = document.createElement('input')
    input.value = 'keep-me'
    let changes = 0
    input.addEventListener('change', () => {
      changes += 1
    })
    hardenNativeInput(input)
    expect(input.value).toBe('keep-me')
    expect(changes).toBe(0)
    expect(attributes(input)).toEqual(OFF_ATTRIBUTES)
  })

  it('非 input/textarea 元素不写入属性', () => {
    const button = document.createElement('button')
    hardenNativeInput(button)
    expect(button.hasAttribute('autocomplete')).toBe(false)
    expect(button.hasAttribute('spellcheck')).toBe(false)
  })
})