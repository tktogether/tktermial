//! Tauri 命令层：[`SessionService`] 的薄封装（`State<AppState>` → 服务方法
//! + 事件转发）。业务逻辑一律在 session.rs，本层不新增语义。
//!
//! 事件面（前端唯一入口，Task 9 消费）：
//! - `session://output/{id}`，payload `Vec<u8>`（固定 256 KiB 分块）；
//! - `session://closed/{id}`，payload `String`（退出原因）。
//!
//! 启动握手：ConPTY 在 `session_open` 返回后数毫秒即发 DSR 探测，早于前端
//! 监听注册——前端须在注册完事件监听后调用 [`session_attach`] 放行输出闸门，
//! 此前的输出按序冲刷（详见 session.rs `forward_until_attach`）。

use std::path::Path;
use std::sync::Arc;

use tauri::{AppHandle, Emitter, State};
use tk_core::credentials::CredentialStore;
use tk_core::store::BookmarkStore;
use tokio::sync::mpsc;

use crate::session::{AppError, SessionEvent, SessionId, SessionKind, SessionService};

/// Tauri 管理的应用状态。
pub struct AppState {
    /// 统一会话服务（书签/凭证库已装配）。
    pub service: SessionService,
}

impl AppState {
    /// 以应用数据目录装配服务：书签库必载；凭证库以空主口令占位
    /// （口令解锁交互随连接管理 UI——计划 Task 11 引入后替换）。
    pub fn init(data_dir: &Path) -> Result<Self, AppError> {
        std::fs::create_dir_all(data_dir)?;
        let bookmarks = Arc::new(
            BookmarkStore::load(&data_dir.join("bookmarks.json"))
                .map_err(|e| AppError::Store(e.to_string()))?,
        );
        let vault = data_dir.join("vault.json");
        let credentials = Arc::new(if vault.exists() {
            CredentialStore::open(&vault, "")
        } else {
            CredentialStore::create(&vault, "")
        }
        .map_err(|e| AppError::Store(e.to_string()))?);
        Ok(Self {
            service: SessionService::new(bookmarks, credentials, data_dir.join("known_hosts")),
        })
    }
}

/// 把会话事件通道转发为 Tauri 事件；`Closed` 事件后停止。
fn spawn_emitter(app: AppHandle, id: SessionId, mut rx: mpsc::Receiver<SessionEvent>) {
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                SessionEvent::Output(data) => {
                    let _ = app.emit(&format!("session://output/{id}"), data);
                }
                SessionEvent::Closed(reason) => {
                    let _ = app.emit(&format!("session://closed/{id}"), reason);
                    break;
                }
            }
        }
    });
}

/// 打开会话（Local 或 Ssh），返回会话 id；输出经事件流转发。
#[tauri::command]
pub async fn session_open(
    app: AppHandle,
    kind: SessionKind,
    state: State<'_, AppState>,
) -> Result<SessionId, AppError> {
    let (id, rx) = state.service.open(kind).await?;
    spawn_emitter(app, id, rx);
    Ok(id)
}

/// 放行会话输出闸门：前端注册完 `session://output/{id}` / `session://closed/{id}`
/// 监听后调用；此前产生的输出（ConPTY 启动 DSR 探测等）按序冲刷。会话不存在
/// 时为无操作（幂等）。
#[tauri::command]
pub async fn session_attach(id: SessionId, state: State<'_, AppState>) -> Result<(), AppError> {
    state.service.attach(id);
    Ok(())
}

/// 向会话写入输入字节。
#[tauri::command]
pub async fn session_write(id: SessionId, data: Vec<u8>, state: State<'_, AppState>) -> Result<(), AppError> {
    state.service.write(id, data).await
}

/// 调整会话终端尺寸。
#[tauri::command]
pub async fn session_resize(
    id: SessionId,
    cols: u16,
    rows: u16,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.service.resize(id, cols, rows).await
}

/// 关闭会话（幂等）。
#[tauri::command]
pub async fn session_close(id: SessionId, state: State<'_, AppState>) -> Result<(), AppError> {
    state.service.close(id).await
}
