use commands::AppState;
use tauri::Manager;

pub mod commands;
pub mod session;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      // 会话服务状态：书签/凭证/known_hosts 落在应用数据目录。
      let state = AppState::init(&app.path().app_data_dir()?)?;
      app.manage(state);
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      commands::session_open,
      commands::session_attach,
      commands::session_write,
      commands::session_resize,
      commands::session_close,
    ])
    .run(tauri::generate_context!())
    .expect("error while building tauri application");
}
