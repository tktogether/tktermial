//! 关闭主窗口设置（F3：关闭后台常驻）。
//!
//! 键 `tk-window-close`，值为三态字符串 `"ask" | "tray" | "exit"`（design F3
//! 固定，非 JSON 包装）；默认 `"ask"`；读取失败/空值/非法值回退 `"ask"`；
//! 写盘失败静默但内存生效。不含秘密；无导出/迁移；卸载随 WebView 数据清除。
//!
//! 订阅：沿用仓库既有轻量 store 模式（zustand，参照 updateSettings）——
//! 设置页写 `setMode`，App 壳订阅同步 `tray_set_enabled` 与关闭拦截读取
//! 最新模式（拦截回调内用 `getState()`，避免闭包过期）。
//!
//! 纪律：本模块不 import 任何 Tauri API；`applyWindowCloseRequest` 只接收
//! 注入的窗口动作（hide 回调与询问回调），保持可单测。

import { create } from 'zustand'

/** 关闭行为持久化键（design F3 固定）。 */
export const WINDOW_CLOSE_STORAGE_KEY = 'tk-window-close'

/** 默认行为：每次关闭都询问（design F3）。 */
export const DEFAULT_WINDOW_CLOSE_MODE: WindowCloseMode = 'ask'

/** 关闭主窗口行为：每次询问 / 最小化到系统托盘 / 直接退出。 */
export type WindowCloseMode = 'ask' | 'tray' | 'exit'

/** 全部合法模式（顺序即设置页与存档校验的集合）。 */
const WINDOW_CLOSE_MODES: readonly WindowCloseMode[] = ['ask', 'tray', 'exit']

/** 是否为合法模式值。 */
export function isWindowCloseMode(value: unknown): value is WindowCloseMode {
  return (
    typeof value === 'string' &&
    (WINDOW_CLOSE_MODES as readonly string[]).includes(value)
  )
}

/** 解析持久化载荷：非法值回退默认（design F3）。 */
export function parseWindowCloseMode(value: unknown): WindowCloseMode {
  return isWindowCloseMode(value) ? value : DEFAULT_WINDOW_CLOSE_MODE
}

/** 读取持久化设置（读失败/空值/非法值 → 默认 `"ask"`）。 */
export function readWindowCloseMode(): WindowCloseMode {
  try {
    const raw = window.localStorage.getItem(WINDOW_CLOSE_STORAGE_KEY)
    if (raw === null || raw.trim() === '') {
      return DEFAULT_WINDOW_CLOSE_MODE
    }
    return parseWindowCloseMode(raw)
  } catch {
    return DEFAULT_WINDOW_CLOSE_MODE
  }
}

export interface WindowCloseSettingsState {
  /** 当前生效的关闭行为。 */
  mode: WindowCloseMode
  /** 设置关闭行为：仅接受合法值；相同值不重复写盘。 */
  setMode(mode: WindowCloseMode): void
}

export const useWindowCloseSettings = create<WindowCloseSettingsState>()(
  (set, get) => ({
    mode: readWindowCloseMode(),

    setMode(mode) {
      if (!isWindowCloseMode(mode)) return
      if (get().mode === mode) return
      set({ mode })
      try {
        window.localStorage.setItem(WINDOW_CLOSE_STORAGE_KEY, mode)
      } catch {
        // 持久化不可用不阻断设置生效（本会话内存值仍生效）。
      }
    },
  }),
)

/** 关闭请求的窗口动作（由调用方注入，隔离 Tauri API 便于测试）。 */
export interface WindowCloseActions {
  /** 隐藏窗口到托盘（模式 `"tray"`）。异步实现先确保托盘可用；托盘不可用
   * 时返回 false 且不隐藏（窗口保持可见，由注入实现负责）。 */
  hide(): Promise<boolean> | void
  /** 打开关闭询问对话框（模式 `"ask"`）。 */
  onAsk(): void
}

/**
 * 关闭请求三态决策（design F3；`onCloseRequested` 处理核心）。
 *
 * - `"exit"`：不拦截——核心自动 prevent 后由 JS 层放行（`destroy()`），
 *   窗口销毁触发 Rust `Destroyed` → 应用退出；
 * - `"tray"`：拦截并在托盘可用时隐藏窗口（进程与会话保留）；托盘创建
 *   失败则不隐藏，窗口保持可见；
 * - `"ask"`：拦截并打开询问对话框（窗口保留，由用户决定托盘/退出/取消）。
 *
 * 在读取模式之后、打开对话框之前同步调用 `preventDefault`：JS 层在处理
 * 器返回后才检查 `isPreventDefault()`，全程无需阻塞。
 */
export function applyWindowCloseRequest(
  event: { preventDefault(): void },
  actions: WindowCloseActions,
): void {
  const mode = useWindowCloseSettings.getState().mode
  if (mode === 'exit') {
    // 不拦截：允许关闭 → destroy → Rust Destroyed → 应用退出。
    return
  }
  event.preventDefault()
  if (mode === 'tray') {
    // hide 可为异步（先创建/确认托盘再隐藏）；失败路径由注入实现保持窗口
    // 可见，这里不阻塞关闭事件处理（preventDefault 已同步执行）。
    void actions.hide()
    return
  }
  actions.onAsk()
}
