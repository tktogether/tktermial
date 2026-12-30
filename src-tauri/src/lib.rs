use commands::AppState;
use tauri::Manager;

pub mod app_lock;
pub mod commands;
pub mod data_consolidation;
pub mod file_picker;
pub mod import_export_commands;
pub mod lan_sync_commands;
pub mod local_fs;
pub mod monitor;
pub mod native_confirm;
pub mod pty_job;
pub mod session;
pub mod session_log;
pub mod session_restore;
pub mod store_commands;
pub mod sync_commands;
pub mod transfers;
pub mod tray;
pub mod tunnels;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let builder = tauri::Builder::default();
  // 发布工程 Task G4：单实例，必须作为第一个插件注册（官方要求）。
  // 第二实例启动时由首个实例接管：显示并聚焦 main；sftp-popout 等其它
  // 窗口不参与该回调。
  #[cfg(desktop)]
  let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
    if let Some(main) = app.get_webview_window("main") {
      // 与弹出窗口聚焦流程一致：先还原最小化，再显示并聚焦。
      let _ = main.unminimize();
      let _ = main.show();
      let _ = main.set_focus();
    }
  }));
  let builder = builder.plugin(tauri_plugin_clipboard_manager::init());
  // 发布工程 Task 2：自动更新与安装后重启，仅桌面端注册。
  #[cfg(desktop)]
  let builder = builder
    .plugin(tauri_plugin_updater::Builder::new().build())
    .plugin(tauri_plugin_process::init());
  builder
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      // 应用状态：书签/分组/凭证（口令覆盖层交互）落在应用数据目录；
      // Android 11+ Zygote 应用数据隔离挂载命名空间中 `/data/user/0` 为指向 `/data/data` 的
      // 系统符号链接，先规范化应用数据根目录再进入 `fs_guard` 祖先校验（不削弱目录内防链接守卫）。
      // 会话服务在凭证库解锁/创建后装配（Task 11）。
      let data_dir = app.path().app_data_dir()?;
      #[cfg(target_os = "android")]
      let data_dir = std::fs::canonicalize(&data_dir).unwrap_or(data_dir);
      let state = AppState::init(&data_dir)?;
      // 传输服务（M2a Task 4）：需要 AppHandle 转发 transfer:// 事件；钩子
      // 读取会话槽位，凭证库解锁后即可用。
      state.install_transfers(app.handle().clone());
      // 端口转发隧道管理器（M2b）：需要 AppHandle 转发全局 tunnel://status 事件。
      state.install_tunnels(app.handle().clone());
      // 会话日志服务（M3 B6）：需要 AppHandle 转发 session-log://status 事件（受 locked_flag 门控）。
      state.install_session_log(app.handle().clone());
      // 原生目标确认（SEC-1 Task 3）：Windows 装配 Win32 MessageBoxW，非 Windows fail closed。
      state.install_confirmation(app.handle().clone());
      // 托盘「锁定应用」菜单项句柄（M3 B4 I6）：与 app_lock 锁完全解耦。
      #[cfg(desktop)]
      app.manage(tray::TrayLockItem::default());
      // 本地应用锁空闲巡检与状态广播句柄（M3 B4）。
      state.install_app_lock(app.handle().clone());
      // Phase 3：若启动时未锁屏且 lan_peers.json 已启用，后台非阻塞恢复局域网监听。
      if !state.is_app_locked() {
        crate::lan_sync_commands::LanSyncRuntime::ensure_started_if_enabled(
          crate::lan_sync_commands::LanSyncCtx::from_state(&state),
        );
      }
      app.manage(state);
      // 弹出窗口槽位（F1 Task 2）：固定标签窗口当前绑定的 sessionId。
      app.manage(commands::SftpPopoutSlot::default());
      Ok(())
    })
    // 生命周期（F1 Task 2；F3 调整）：主窗口销毁 → 应用退出并连带关闭弹出
    // 窗口，不留下孤立 popout；弹出窗口关闭不触发退出（主会话不受影响）。
    // F3：CloseRequested 不再在此退出——前端注册了 onCloseRequested 监听时
    // 核心会自动阻止默认关闭，由前端按「关闭主窗口时」设置决定 hide（托盘
    // 常驻）、询问或放行（放行走 JS destroy → 本处 Destroyed → 退出）。
    .on_window_event(|window, event| {
      if window.label() != "main" {
        return;
      }
      if matches!(event, tauri::WindowEvent::Destroyed) {
        window.app_handle().exit(0);
      }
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
      // 交互式 2FA 答复与 TOTP 工具命令（M3 B3）
      commands::session_two_factor_respond,
      commands::totp_parse_uri,
      commands::totp_preview_code,
      // 本机 shell 探测（Round 10 D）
      commands::shell_probe,
      // 外部链接打开（F5：终端 Ctrl+点击 URL，校验后 ShellExecuteW）
      commands::open_external,
      // 当前会话弹出大窗口（F1 Task 2）
      commands::sftp_popout_open,
      // 凭证库口令交互（Task 11；G1 结构化错误与显式迁移/主口令轮换；
      // F2：机器库解锁/设置主口令/移除主口令）
      commands::vault_status,
      commands::vault_unlock,
      commands::vault_unlock_machine,
      commands::vault_create,
      commands::vault_migrate_legacy,
      commands::vault_change_master,
      commands::vault_set_master,
      commands::vault_remove_master,
      commands::vault_rebuild,
      commands::vault_list_backups,
      commands::vault_delete_backup,
      // SEC-1 绑定诊断与显式清理 IPC（F-8）
      commands::vault_diagnose_bindings,
      commands::cleanup_orphan_host_bindings,
      commands::vault_cleanup_inert_bindings,
      commands::vault_delete_missing_owned,
      // 启动书签损坏隔离恢复通知（G2-01）
      commands::bookmarks_recovery_notice,
      // 主机指纹记录（S5 展示/清除/损坏文件重建）
      commands::known_hosts_list,
      commands::known_hosts_forget,
      commands::known_hosts_reset,
      // 测试连接（Round 4：表单内联连通性验证）
      commands::connection_test,
      // 传输队列与 SFTP 浏览（M2a Task 4）
      commands::transfer_add,
      commands::transfer_list,
      commands::transfer_pause,
      commands::transfer_resume,
      commands::transfer_cancel,
      commands::transfer_retry,
      commands::transfer_set_concurrency,
      commands::transfer_set_bandwidth,
      // 端口转发隧道（M2b）
      commands::tunnel_list,
      commands::tunnel_restart,
      commands::tunnel_stop,
      // SSH exec 只读监控（M3 B5）
      commands::monitor_sample,
      // 完成 SHA256 校验开关（F5 Task 5-3b）
      commands::transfer_set_sha256,
      commands::remote_list,
      commands::remote_stat_exists,
      // 远端管理动作（M2a Task 7：新建目录/重命名/删除薄封装）
      commands::remote_mkdir,
      commands::remote_rename,
      commands::remote_remove,
      // 远端权限位（F5 Task 4：仅 chmod，不含 chown/chgrp）
      commands::remote_chmod,
      commands::local_list_dir,
      // 本地根/盘符枚举（F5 Task 0：盘符切换与“此电脑”入口）
      commands::local_list_roots,
      // 系统拖入探测与“在资源管理器中显示”（F5 Task 3）
      commands::local_probe_entry,
      commands::local_reveal_path,
      // 本地目录创建（F4 Task 2：递归下载建目录）
      commands::local_create_dir,
      // 下载目录可写探测（F5 Task 5-1a）
      commands::local_check_writable_dir,
      // 托盘常驻开关（F3：关闭后台常驻）
      commands::tray_set_enabled,
      // 本地只读属性切换（F5 Task 4：Windows 文件属性；链接拒绝）
      commands::local_set_readonly,
      // 临时文件（.part）扫描与受保护删除（F2b Task 1）
      commands::local_scan_parts,
      commands::local_delete_parts,
      commands::remote_scan_parts,
      commands::remote_delete_parts,
      // 台账/目录/凭证库（Task 11）
      store_commands::bookmarks_list,
      store_commands::bookmarks_upsert,
      store_commands::bookmarks_upsert_confirmed_target,
      store_commands::bookmarks_delete,
      store_commands::groups_list,
      store_commands::groups_upsert,
      store_commands::groups_delete,
      // 快捷命令（M2c B2-B1）：独立 quick_commands.json
      store_commands::quick_commands_list,
      store_commands::quick_commands_status,
      store_commands::quick_commands_upsert,
      store_commands::quick_commands_delete,
      store_commands::quick_commands_reorder,
      store_commands::credentials_list,
      store_commands::credentials_add,
      store_commands::credentials_update,
      store_commands::credentials_delete,
      store_commands::credentials_delete_with_cleanup,
      store_commands::credentials_convert_to_host,
      store_commands::credentials_delete_owned_for_bookmark,
      // 主机与分组导入导出（M2c B2-B2）：零秘密 v1 DTO + 单锁事务
      import_export_commands::export_bookmarks_to_path,
      import_export_commands::import_bookmarks_preview,
      import_export_commands::import_bookmarks_commit,
      // Win32 系统文件选择器（M2c B2-B2 D-IE-1 = A）：零新第三方依赖
      file_picker::pick_import_file,
      file_picker::pick_export_file,
      // 本地应用锁 / 锁屏（M3 B4 / M3b-1）：12 命令（8 白名单 + 4 门禁配置写）
      commands::app_lock_status,
      commands::app_lock_enable,
      commands::app_lock_unlock,
      commands::app_lock_lock,
      commands::app_lock_activity,
      commands::app_lock_change_passphrase,
      commands::app_lock_disable,
      commands::app_lock_update_settings,
      commands::app_lock_reset_with_vault_master,
      commands::app_lock_reset_destructive,
      commands::app_lock_focus_main,
      commands::app_lock_set_update_busy,
      // 会话日志与自定义高亮规则（M3 B6 / M3b-3）：9 命令（全门禁）
      commands::session_log_start,
      commands::session_log_stop,
      commands::session_log_status,
      commands::session_log_list,
      commands::session_log_delete,
      commands::session_log_pick_path,
      commands::highlight_rules_get,
      commands::highlight_rules_save,
      commands::highlight_rules_reset,
      // 会话恢复（M3 B7 / M3b-4）：7 命令（全门禁）
      session_restore::session_restore_get_config,
      session_restore::session_restore_set_enabled,
      session_restore::session_restore_reset_config,
      session_restore::session_restore_save,
      session_restore::session_restore_load,
      session_restore::session_restore_delete,
      session_restore::session_restore_clear_all,
      // Phase 1a 数据收口与 Schema 状态（20 命令，全门禁）
      store_commands::bookmarks_store_status,
      data_consolidation::settings_get,
      data_consolidation::settings_patch,
      data_consolidation::settings_reset_corrupt,
      data_consolidation::settings_migrate_from_legacy,
      data_consolidation::transfer_history_get,
      data_consolidation::transfer_history_record_done,
      data_consolidation::transfer_history_remove,
      data_consolidation::transfer_history_clear_scoped,
      data_consolidation::transfer_history_clear_all,
      data_consolidation::transfer_history_reset_corrupt,
      data_consolidation::transfer_history_migrate_from_legacy,
      data_consolidation::command_history_get_config,
      data_consolidation::command_history_set_config,
      data_consolidation::command_history_list,
      data_consolidation::command_history_append,
      data_consolidation::command_history_remove,
      data_consolidation::command_history_clear,
      data_consolidation::command_history_reset_corrupt,
      data_consolidation::data_store_reveal_target,
      // Phase 1b 同步空间 / .tkman / .tksnap 快照 / 冲突中心（16 命令，全门禁）
      sync_commands::sync_status,
      sync_commands::sync_create_space,
      sync_commands::sync_join_space,
      sync_commands::sync_set_credential_sync,
      sync_commands::sync_rotate_passphrase_or_key,
      sync_commands::sync_leave_local_space,
      sync_commands::sync_reset_corrupt_index,
      sync_commands::sync_pick_manifest_path,
      sync_commands::sync_export_manifest,
      sync_commands::sync_pick_snapshot_export_path,
      sync_commands::sync_pick_snapshot_import_path,
      sync_commands::sync_snapshot_export,
      sync_commands::sync_snapshot_preview,
      sync_commands::sync_snapshot_apply,
      sync_commands::sync_conflicts_list,
      sync_commands::sync_conflict_resolve,
      // Phase 2a 云端副本（WebDAV）与端到端同步编排（8 命令，全门禁）
      sync_commands::sync_replicas_list,
      sync_commands::sync_replica_upsert,
      sync_commands::sync_replica_set_enabled,
      sync_commands::sync_replica_delete,
      sync_commands::sync_replica_test_connection,
      sync_commands::sync_run_now,
      sync_commands::sync_set_paused,
      sync_commands::sync_replicas_reset_corrupt,
      // Phase 3 局域网自动发现与 6 位配对码直连同步（10 命令，全门禁）
      lan_sync_commands::lan_sync_status,
      lan_sync_commands::lan_sync_set_config,
      lan_sync_commands::lan_pairing_start,
      lan_sync_commands::lan_pairing_join,
      lan_sync_commands::lan_pairing_confirm,
      lan_sync_commands::lan_pairing_cancel,
      lan_sync_commands::lan_peer_revoke,
      lan_sync_commands::lan_sync_now,
      lan_sync_commands::lan_peers_reset_corrupt,
      lan_sync_commands::lan_peers_prune_revoked,
    ])
    .run(tauri::generate_context!())
    .expect("error while building tauri application");
}
