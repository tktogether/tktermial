use commands::AppState;
use tauri::Manager;

pub mod commands;
pub mod session;
pub mod store_commands;
pub mod transfers;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_clipboard_manager::init())
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      // 应用状态：书签/分组/凭证（口令覆盖层交互）落在应用数据目录；
      // 会话服务在凭证库解锁/创建后装配（Task 11）。
      let state = AppState::init(&app.path().app_data_dir()?)?;
      app.manage(state);
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      // 会话（Task 8）
      commands::session_open,
      commands::session_attach,
      commands::session_write,
      commands::session_resize,
      commands::session_close,
      // 首连指纹确认答复（Round 10）
      commands::session_hostkey_respond,
      // 本机 shell 探测（Round 10 D）
      commands::shell_probe,
      // 凭证库口令交互（Task 11）
      commands::vault_status,
      commands::vault_unlock,
      commands::vault_create,
      // 测试连接（Round 4：表单内联连通性验证）
      commands::connection_test,
      // 台账/目录/凭证库（Task 11）
      store_commands::bookmarks_list,
      store_commands::bookmarks_upsert,
      store_commands::bookmarks_delete,
      store_commands::groups_list,
      store_commands::groups_upsert,
      store_commands::groups_delete,
      store_commands::credentials_list,
      store_commands::credentials_add,
      store_commands::credentials_delete,
    ])
    .run(tauri::generate_context!())
    .expect("error while building tauri application");
}
