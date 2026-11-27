//! 外部链接打开（F5 终端链接识别）：经 `invoke('open_external')` 交由后端
//! 校验（仅 http/https、长度、控制字符门禁）后 ShellExecuteW 打开。
//! - 非 Tauri 环境（jsdom/浏览器）无操作返回 false（守卫同既有封装模式）；
//! - 失败静默（决策记录）：后端拒绝或 Shell 打开失败返回 false，不弹错误
//!   UI——链接打开失败属罕见环境问题，终端内无全局 toast 通道，不为此引入
//!   新 UI 面；URL 也不进前端日志（CSP/日志纪律）。

/**
 * 请求系统打开外部 URL；返回是否已受理（后端校验通过并接受打开请求）。
 * 非 Tauri 环境直接返回 false，不触碰 invoke。
 */
export async function openExternal(url: string): Promise<boolean> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return false
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('open_external', { url })
    return true
  } catch {
    // 后端拒绝（非法 URL/平台不支持/Shell 失败）：静默，不中断终端交互。
    return false
  }
}
