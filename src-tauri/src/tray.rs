//! 系统托盘常驻（F3：关闭后台常驻）。
//!
//! 行为：
//! - 默认不创建托盘；`tray_set_enabled(true)`（前端「最小化到系统托盘」模式
//!   时调用）按需创建，`false` 移除；重复调用幂等（见 [`tray_action`]）。
//! - 左键单击（释放）= 显示并聚焦主窗，与单实例回调一致：unminimize →
//!   show → set_focus（`show_menu_on_left_click(false)` 使左键不弹菜单，
//!   右键弹菜单为 muda 平台默认）。
//! - 右键菜单：「打开主窗口」同左键；「退出 TKtermial」先移除托盘再
//!   `app.exit(0)`——不留幽灵托盘图标，且退出即销毁全部窗口（连带
//!   popout），与主窗 Destroyed 路径语义一致。
//!
//! 实现决策：
//! - 图标：`include_image!` 在编译期把 `icons/32x32.png` 解码为 RGBA 内嵌进
//!   二进制（PNG 解码由构建依赖 tauri-codegen 完成，运行时零文件 IO、不
//!   依赖安装目录，比运行时按路径加载更可靠）。
//! - 菜单文案：应用当前仅提供 zh-CN（前端语言由 localStorage 偏好驱动，
//!   托盘属于系统 UI 无法读取前端语言状态），故使用 Rust 常量；未来支持
//!   多语言时可改为命令传参。
//! - 线程语义：菜单/托盘构建内部把实际创建派发到主线程并阻塞等待
//!   （run_main_thread!），因此 `tray_set_enabled` 必须是 async 命令——
//!   async 命令跑在 tokio 工作线程；sync 命令在 Windows 上随 IPC 在主线程
//!   执行，会与主线程派发互相等待造成死锁。

use tauri::{AppHandle, Runtime};
#[cfg(desktop)]
use tauri::{
  Manager,
  menu::{Menu, MenuItem},
  tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

/// 托盘标识（create/remove 按 id 幂等）。
pub const TRAY_ID: &str = "tktermial-tray";

/// 菜单项 id。
pub const MENU_OPEN_ID: &str = "open-main";
pub const MENU_LOCK_ID: &str = "lock-app";
pub const MENU_EXIT_ID: &str = "exit-app";

/// 右键菜单文案（zh-CN 常量，见模块注释）。
pub const MENU_OPEN_LABEL: &str = "打开主窗口";
pub const MENU_LOCK_LABEL: &str = "锁定应用";
pub const MENU_EXIT_LABEL: &str = "退出 TKtermial";

/// 托盘悬浮提示。
#[cfg(desktop)]
const TRAY_TOOLTIP: &str = "TKtermial";

/// 当前托盘状态与请求合并后的动作（[`sync_tray`] 的可测决策核心）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
  /// 当前无托盘且请求启用 → 创建。
  Create,
  /// 当前有托盘且请求停用 → 移除。
  Remove,
  /// 状态一致 → 无操作（重复调用幂等，不重建）。
  Noop,
}

/// 由当前状态与请求状态计算动作。
pub fn tray_action(currently_enabled: bool, requested: bool) -> TrayAction {
  match (currently_enabled, requested) {
    (false, true) => TrayAction::Create,
    (true, false) => TrayAction::Remove,
    (true, true) | (false, false) => TrayAction::Noop,
  }
}

/// 由应用锁状态快照计算托盘「锁定应用」菜单项是否可点击。
/// 仅在已启用且未锁定时允许点击；未启用或已锁定时置灰可见。
pub fn lock_menu_enabled(app_lock_enabled: bool, app_locked: bool) -> bool {
  app_lock_enabled && !app_locked
}

/// 按请求开关同步托盘：创建/移除/幂等 no-op。
///
/// 创建托盘时使用调用方预先采集的 `app_lock_enabled` / `app_locked` 快照
/// 初始化 `MENU_LOCK_ID` 的启用态；严禁在调用本函数时持有 `app_lock` 内部锁。
#[cfg(desktop)]
pub fn sync_tray(
  app: &AppHandle,
  enabled: bool,
  lock_enabled: bool,
) -> Result<(), String> {
  let exists = app.tray_by_id(TRAY_ID).is_some();
  match tray_action(exists, enabled) {
    TrayAction::Create => build_tray(app, lock_enabled).map_err(|error| error.to_string()),
    TrayAction::Remove => {
      remove_tray(app);
      Ok(())
    }
    TrayAction::Noop => {
      if exists {
        sync_tray_lock_item(app, lock_enabled);
      }
      Ok(())
    }
  }
}

/// 非桌面平台无系统托盘，显式返回 `unsupported-platform`。
#[cfg(not(desktop))]
pub fn sync_tray(
  app: &AppHandle,
  enabled: bool,
  lock_enabled: bool,
) -> Result<(), String> {
  let _ = (app, enabled, lock_enabled);
  Err(String::from("unsupported-platform"))
}

/// 动态更新托盘右键菜单中「锁定应用」的启用态（托盘不存在时安全 no-op）。
///
/// 严禁在持有 `app_lock` 内部锁时调用本函数（避免与 `muda` 主线程派发死锁）。
#[cfg(desktop)]
pub fn sync_tray_lock_item(app: &AppHandle, lock_item_enabled: bool) {
  use tauri::Manager as _;
  if let Some(item) = app
    .try_state::<TrayLockItem>()
    .and_then(|holder| holder.0.lock().ok().and_then(|g| g.clone()))
  {
    let _ = item.set_enabled(lock_item_enabled);
  }
}

/// 非桌面平台无托盘菜单项，安全 no-op。
#[cfg(not(desktop))]
pub fn sync_tray_lock_item(app: &AppHandle, lock_item_enabled: bool) {
  let _ = (app, lock_item_enabled);
}

/// 保存托盘「锁定应用」菜单项句柄供锁状态切换时动态置灰/恢复。
#[cfg(desktop)]
#[derive(Default)]
pub struct TrayLockItem(std::sync::Mutex<Option<MenuItem<tauri::Wry>>>);

/// 显示并聚焦主窗（托盘左键与「打开主窗口」共用；与单实例回调一致）。
#[cfg(desktop)]
pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
  if let Some(main) = app.get_webview_window("main") {
    // 与弹出窗口聚焦流程一致：先还原最小化，再显示并聚焦。
    let _ = main.unminimize();
    let _ = main.show();
    let _ = main.set_focus();
  }
}

/// 非桌面平台无多窗口聚焦/最小化还原语义，安全 no-op。
#[cfg(not(desktop))]
pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
  let _ = app;
}

/// 「退出 TKtermial」菜单路径：先移除托盘再退出进程，不留幽灵图标。
#[cfg(desktop)]
pub fn exit_from_tray<R: Runtime>(app: &AppHandle<R>) {
  remove_tray(app);
  app.exit(0);
}

/// 移除托盘（存在才移除；释放返回的 TrayIcon 即销毁系统托盘图标）。
#[cfg(desktop)]
fn remove_tray<R: Runtime>(app: &AppHandle<R>) {
  if let Some(holder) = app.try_state::<TrayLockItem>()
    && let Ok(mut guard) = holder.0.lock()
  {
    *guard = None;
  }
  if let Some(tray) = app.remove_tray_by_id(TRAY_ID) {
    drop(tray);
  }
}

/// 创建托盘（图标/菜单/事件绑定；调用方已保证当前无同 id 托盘）。
#[cfg(desktop)]
fn build_tray(app: &AppHandle, lock_item_enabled: bool) -> tauri::Result<()> {
  let open_item = MenuItem::with_id(app, MENU_OPEN_ID, MENU_OPEN_LABEL, true, None::<&str>)?;
  let lock_item = MenuItem::with_id(
    app,
    MENU_LOCK_ID,
    MENU_LOCK_LABEL,
    lock_item_enabled,
    None::<&str>,
  )?;
  let exit_item = MenuItem::with_id(app, MENU_EXIT_ID, MENU_EXIT_LABEL, true, None::<&str>)?;
  let menu = Menu::with_items(app, &[&open_item, &lock_item, &exit_item])?;
  TrayIconBuilder::with_id(TRAY_ID)
    .icon(tauri::include_image!("icons/32x32.png"))
    .tooltip(TRAY_TOOLTIP)
    .menu(&menu)
    // 左键单击用于还原主窗，不弹菜单；右键菜单为平台默认行为。
    .show_menu_on_left_click(false)
    .on_menu_event(|app, event| match event.id().as_ref() {
      MENU_OPEN_ID => show_main_window(app),
      MENU_LOCK_ID => {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
          let state = app.state::<crate::commands::AppState>();
          let _ = crate::commands::perform_app_lock_from_tray(&app, state.inner()).await;
        });
      }
      MENU_EXIT_ID => exit_from_tray(app),
      _ => {}
    })
    .on_tray_icon_event(|tray, event| {
      // 左键释放 = 显示并聚焦主窗（与单实例回调一致）。
      if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
      } = event
      {
        show_main_window(tray.app_handle());
      }
    })
    .build(app)?;
  // M-1：仅在托盘创建成功后保存句柄，避免 build 失败残留失效菜单项。
  if let Some(holder) = app.try_state::<TrayLockItem>()
    && let Ok(mut guard) = holder.0.lock()
  {
    *guard = Some(lock_item);
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::{
    MENU_EXIT_ID, MENU_EXIT_LABEL, MENU_LOCK_ID, MENU_LOCK_LABEL, MENU_OPEN_ID, MENU_OPEN_LABEL,
    TRAY_ID, TrayAction, lock_menu_enabled, tray_action,
  };

  /// 四象限矩阵：请求与当前状态一致时不动作（幂等），不一致时创建/移除。
  #[test]
  fn tray_action_matrix_is_idempotent_for_repeated_calls() {
    assert_eq!(tray_action(false, true), TrayAction::Create);
    assert_eq!(tray_action(true, false), TrayAction::Remove);
    // 重复启用/停用：不重建、不重复移除。
    assert_eq!(tray_action(true, true), TrayAction::Noop);
    assert_eq!(tray_action(false, false), TrayAction::Noop);
  }

  /// 重建路径：停用（Remove）之后再次启用必须回到 Create。
  #[test]
  fn tray_action_recreates_after_remove() {
    let disabled = tray_action(true, false);
    assert_eq!(disabled, TrayAction::Remove);
    let re_enabled = tray_action(false, true);
    assert_eq!(re_enabled, TrayAction::Create);
  }

  /// 菜单文案契约（design F3 + M3 B4 I6）：zh-CN 固定三项，未启用/已锁定置灰。
  #[test]
  fn tray_menu_labels_and_lock_initial_state_follow_design() {
    assert_eq!(MENU_OPEN_ID, "open-main");
    assert_eq!(MENU_LOCK_ID, "lock-app");
    assert_eq!(MENU_EXIT_ID, "exit-app");
    assert_eq!(MENU_OPEN_LABEL, "打开主窗口");
    assert_eq!(MENU_LOCK_LABEL, "锁定应用");
    assert_eq!(MENU_EXIT_LABEL, "退出 TKtermial");
    assert!(!TRAY_ID.is_empty());

    // 未启用或已锁定时置灰（false）；仅已启用且未锁定时可点击（true）。
    assert!(!lock_menu_enabled(false, false));
    assert!(!lock_menu_enabled(false, true));
    assert!(!lock_menu_enabled(true, true));
    assert!(lock_menu_enabled(true, false));
  }
}
