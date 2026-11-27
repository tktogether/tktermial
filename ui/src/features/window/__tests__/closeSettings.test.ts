//! 关闭主窗口设置 store（F3）测试：
//! - 三态读写：合法值持久化为裸字符串；重复设置不重复写盘；
//! - 回退：无键/空值/非法值/读失败 → 默认 `"ask"`；解析层非法值回退；
//! - 关闭请求三态决策：`exit` 不拦截；`tray` 拦截并隐藏；`ask` 拦截并询问；
//!   决策读取 store 最新值（不依赖闭包）。
//!
//! jsdom 的 Storage 方法不可 spy，持久化计数/失败注入经可替换伪 localStorage
//! 实现（Object.defineProperty 安装并还原）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_WINDOW_CLOSE_MODE,
  WINDOW_CLOSE_STORAGE_KEY,
  applyWindowCloseRequest,
  isWindowCloseMode,
  parseWindowCloseMode,
  readWindowCloseMode,
  useWindowCloseSettings,
  type WindowCloseMode,
} from '../closeSettings'

function makeActions() {
  return {
    hide: vi.fn(),
    onAsk: vi.fn(),
  }
}

/** 构造可断言 preventDefault 的关闭请求事件。 */
function makeEvent() {
  return { preventDefault: vi.fn() }
}

/** 安装记录写入的伪 localStorage（包装真实 Storage），返回写入记录与还原函数。 */
function installRecordingStorage(): {
  writes: { key: string; value: string }[]
  restore: () => void
} {
  const original = window.localStorage
  const writes: { key: string; value: string }[] = []
  const fake = {
    getItem: (key: string): string | null => original.getItem(key),
    setItem: (key: string, value: string): void => {
      writes.push({ key, value })
      original.setItem(key, value)
    },
    removeItem: (key: string): void => original.removeItem(key),
    clear: (): void => original.clear(),
    key: (index: number): string | null => original.key(index),
    get length(): number {
      return original.length
    },
  }
  Object.defineProperty(window, 'localStorage', {
    value: fake,
    configurable: true,
    writable: true,
  })
  return {
    writes,
    restore: () =>
      Object.defineProperty(window, 'localStorage', {
        value: original,
        configurable: true,
        writable: true,
      }),
  }
}

/** 安装指定环节抛错的伪 localStorage。 */
function installFailingStorage(mode: 'read' | 'write'): () => void {
  const original = window.localStorage
  const fail = (): never => {
    throw new Error('storage unavailable')
  }
  const fake = {
    getItem: mode === 'read' ? fail : (key: string): string | null => original.getItem(key),
    setItem: mode === 'write' ? fail : (key: string, value: string): void => {
      original.setItem(key, value)
    },
    removeItem: (key: string): void => original.removeItem(key),
    clear: (): void => original.clear(),
    key: (index: number): string | null => original.key(index),
    get length(): number {
      return original.length
    },
  }
  Object.defineProperty(window, 'localStorage', {
    value: fake,
    configurable: true,
    writable: true,
  })
  return () =>
    Object.defineProperty(window, 'localStorage', {
      value: original,
      configurable: true,
      writable: true,
    })
}

beforeEach(() => {
  window.localStorage.clear()
  useWindowCloseSettings.setState({ mode: DEFAULT_WINDOW_CLOSE_MODE })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('closeSettings 三态读写与回退', () => {
  it('parseWindowCloseMode：合法三态原样返回，非法值回退 ask', () => {
    for (const mode of ['ask', 'tray', 'exit'] as const) {
      expect(parseWindowCloseMode(mode)).toBe(mode)
      expect(isWindowCloseMode(mode)).toBe(true)
    }
    for (const bad of ['Ask', 'TRAY', 'minimize', '', 'ask ', null, undefined, 1, {}]) {
      expect(parseWindowCloseMode(bad)).toBe('ask')
      expect(isWindowCloseMode(bad)).toBe(false)
    }
  })

  it('readWindowCloseMode：无键/空值回退默认；合法存档按值返回', () => {
    expect(readWindowCloseMode()).toBe('ask')
    window.localStorage.setItem(WINDOW_CLOSE_STORAGE_KEY, '')
    expect(readWindowCloseMode()).toBe('ask')
    window.localStorage.setItem(WINDOW_CLOSE_STORAGE_KEY, '   ')
    expect(readWindowCloseMode()).toBe('ask')
    window.localStorage.setItem(WINDOW_CLOSE_STORAGE_KEY, 'tray')
    expect(readWindowCloseMode()).toBe('tray')
    window.localStorage.setItem(WINDOW_CLOSE_STORAGE_KEY, 'exit')
    expect(readWindowCloseMode()).toBe('exit')
    window.localStorage.setItem(WINDOW_CLOSE_STORAGE_KEY, 'bogus')
    expect(readWindowCloseMode()).toBe('ask')
  })

  it('localStorage 读取抛错时回退默认（不中断）', () => {
    const restore = installFailingStorage('read')
    try {
      expect(readWindowCloseMode()).toBe('ask')
    } finally {
      restore()
    }
  })

  it('setMode：写 store + 裸字符串落盘；相同值/非法值不写盘', () => {
    const { writes, restore } = installRecordingStorage()
    try {
      useWindowCloseSettings.getState().setMode('tray')
      expect(useWindowCloseSettings.getState().mode).toBe('tray')
      expect(writes).toEqual([{ key: WINDOW_CLOSE_STORAGE_KEY, value: 'tray' }])
      expect(window.localStorage.getItem(WINDOW_CLOSE_STORAGE_KEY)).toBe('tray')
      // 相同值无操作；非法值拒绝（类型层已约束，运行时再守一道）。
      useWindowCloseSettings.getState().setMode('tray')
      useWindowCloseSettings.getState().setMode('bogus' as WindowCloseMode)
      expect(useWindowCloseSettings.getState().mode).toBe('tray')
      expect(writes).toHaveLength(1)
      useWindowCloseSettings.getState().setMode('exit')
      expect(useWindowCloseSettings.getState().mode).toBe('exit')
      expect(writes).toEqual([
        { key: WINDOW_CLOSE_STORAGE_KEY, value: 'tray' },
        { key: WINDOW_CLOSE_STORAGE_KEY, value: 'exit' },
      ])
    } finally {
      restore()
    }
  })

  it('setMode：写盘失败静默但内存生效', () => {
    const restore = installFailingStorage('write')
    try {
      useWindowCloseSettings.getState().setMode('tray')
      expect(useWindowCloseSettings.getState().mode).toBe('tray')
    } finally {
      restore()
    }
  })

  it('订阅：setMode 通知 store 订阅者（App 壳据此同步 tray_set_enabled）', () => {
    const subscriber = vi.fn()
    const unsubscribe = useWindowCloseSettings.subscribe(subscriber)
    useWindowCloseSettings.getState().setMode('tray')
    expect(subscriber).toHaveBeenCalledTimes(1)
    unsubscribe()
  })
})

describe('applyWindowCloseRequest 关闭请求三态', () => {
  it('exit 模式：不拦截（允许关闭 → destroy → Rust Destroyed 退出）', () => {
    useWindowCloseSettings.setState({ mode: 'exit' })
    const actions = makeActions()
    const event = makeEvent()
    applyWindowCloseRequest(event, actions)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(actions.hide).not.toHaveBeenCalled()
    expect(actions.onAsk).not.toHaveBeenCalled()
  })

  it('tray 模式：preventDefault + hide（进程与会话保留）', () => {
    useWindowCloseSettings.setState({ mode: 'tray' })
    const actions = makeActions()
    const event = makeEvent()
    applyWindowCloseRequest(event, actions)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(actions.hide).toHaveBeenCalledTimes(1)
    expect(actions.onAsk).not.toHaveBeenCalled()
  })

  it('ask 模式：preventDefault + 打开询问对话框', () => {
    useWindowCloseSettings.setState({ mode: 'ask' })
    const actions = makeActions()
    const event = makeEvent()
    applyWindowCloseRequest(event, actions)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(actions.onAsk).toHaveBeenCalledTimes(1)
    expect(actions.hide).not.toHaveBeenCalled()
  })

  it('决策实时读取 store 最新模式（注册一次的监听不携带过期闭包）', () => {
    const actions = makeActions()
    const first = makeEvent()
    useWindowCloseSettings.setState({ mode: 'ask' })
    applyWindowCloseRequest(first, actions)
    expect(actions.onAsk).toHaveBeenCalledTimes(1)
    // 运行中切到 tray：同一 actions 再次触发走 hide 而不是询问。
    useWindowCloseSettings.getState().setMode('tray')
    const second = makeEvent()
    applyWindowCloseRequest(second, actions)
    expect(second.preventDefault).toHaveBeenCalledTimes(1)
    expect(actions.hide).toHaveBeenCalledTimes(1)
    expect(actions.onAsk).toHaveBeenCalledTimes(1)
  })
})
