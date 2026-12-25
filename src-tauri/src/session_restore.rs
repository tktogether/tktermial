//! 会话恢复（Session Restore）Tauri IPC 命令层（M3 B7 / M3b-4）。
//!
//! 关键约束：
//! - 零新增第三方依赖；核心校验、白名单 ANSI 清洗、头部裁剪、全序 FIFO 淘汰与
//!   `fs_guard` / `write_atomic` 全部复用 `tk_core::session_restore`。
//! - 全部 7 个命令均为 `async fn`，磁盘 I/O 统一放 `tokio::task::spawn_blocking`，
//!   并统一持有 `state.session_restore_lock.lock().await` 串行化读写删操作。
//! - 全部 7 个命令严格执行双重门禁：入口第一句 `state.ensure_unlocked()?`，
//!   持有串行锁后及异步 I/O 返回前再次 `state.ensure_unlocked()?`，绝不向锁屏前端泄漏数据或成功回执。
//! - 错误载荷为结构化 `{ code, message }`，`code` 为 `snake_case`，`message` 为编译期固定短语，
//!   零路径、零正文、零秘密回显。
//! - `delete` 与 `clear_all` 在 `persist_enabled == false` 与 `config_corrupt` 状态下均放行。

use std::fmt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::State;
use tk_core::fs_guard::{self, FsGuardError};
use tk_core::session_restore::{
    SaveSessionRestoreSnapshotInput, SessionRestoreConfigLoadState,
    SessionRestoreError as CoreSessionRestoreError, SessionRestoreKind,
    SessionRestoreSnapshotFile, SessionRestoreSnapshotMeta, clear_all_snapshots,
    delete_snapshot, list_snapshot_metas, load_config, load_snapshot, reset_config_with_backup,
    restore_dir, save_config_atomic, save_snapshot_atomic_and_prune,
};

use crate::commands::AppState;

/// 会话恢复 IPC 错误码（前后端统一 `snake_case`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionRestoreErrorCode {
    AppLocked,
    Disabled,
    InvalidId,
    InvalidPayload,
    PayloadTooLarge,
    ConfigCorrupt,
    NotFound,
    Corrupt,
    ReparsePoint,
    Io,
}

impl SessionRestoreErrorCode {
    /// 编译期固定短语，零路径、零正文、零秘密回显。
    pub const fn fixed_message(self) -> &'static str {
        match self {
            Self::AppLocked => "application is locked",
            Self::Disabled => "session restore persistence is disabled",
            Self::InvalidId => "invalid snapshot id",
            Self::InvalidPayload => "invalid session restore payload",
            Self::PayloadTooLarge => "session restore payload too large",
            Self::ConfigCorrupt => "session restore config is corrupt",
            Self::NotFound => "session restore snapshot not found",
            Self::Corrupt => "session restore snapshot is corrupt",
            Self::ReparsePoint => "session restore reparse point rejected",
            Self::Io => "session restore io error",
        }
    }
}

/// 会话恢复 IPC 结构化错误载荷（`camelCase`，零路径/正文/秘密回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRestoreError {
    pub code: SessionRestoreErrorCode,
    pub message: &'static str,
}

impl SessionRestoreError {
    pub const fn new(code: SessionRestoreErrorCode) -> Self {
        Self {
            code,
            message: code.fixed_message(),
        }
    }

    pub const fn app_locked() -> Self {
        Self::new(SessionRestoreErrorCode::AppLocked)
    }

    pub const fn io() -> Self {
        Self::new(SessionRestoreErrorCode::Io)
    }
}

impl fmt::Display for SessionRestoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

impl From<CoreSessionRestoreError> for SessionRestoreError {
    fn from(err: CoreSessionRestoreError) -> Self {
        let code = match err {
            CoreSessionRestoreError::Disabled => SessionRestoreErrorCode::Disabled,
            CoreSessionRestoreError::InvalidId => SessionRestoreErrorCode::InvalidId,
            CoreSessionRestoreError::InvalidPayload => SessionRestoreErrorCode::InvalidPayload,
            CoreSessionRestoreError::PayloadTooLarge => SessionRestoreErrorCode::PayloadTooLarge,
            CoreSessionRestoreError::ConfigCorrupt => SessionRestoreErrorCode::ConfigCorrupt,
            CoreSessionRestoreError::NotFound => SessionRestoreErrorCode::NotFound,
            CoreSessionRestoreError::Corrupt => SessionRestoreErrorCode::Corrupt,
            CoreSessionRestoreError::ReparsePoint => SessionRestoreErrorCode::ReparsePoint,
            CoreSessionRestoreError::Io => SessionRestoreErrorCode::Io,
        };
        Self::new(code)
    }
}

/// 会话恢复快照元数据 DTO（`camelCase`，不含 `contentAnsi`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRestoreMetaDto {
    pub id: String,
    pub kind: SessionRestoreKind,
    pub bookmark_id: Option<String>,
    pub label: String,
    pub cols: u16,
    pub rows: u16,
    pub saved_at_unix_ms: u64,
    pub scroll_offset_from_bottom: u32,
    pub line_count: u32,
    pub truncated: bool,
}

impl From<SessionRestoreSnapshotMeta> for SessionRestoreMetaDto {
    fn from(meta: SessionRestoreSnapshotMeta) -> Self {
        Self {
            id: meta.id,
            kind: meta.kind,
            bookmark_id: meta.bookmark_id,
            label: meta.label,
            cols: meta.cols,
            rows: meta.rows,
            saved_at_unix_ms: meta.saved_at_unix_ms,
            scroll_offset_from_bottom: meta.scroll_offset_from_bottom,
            line_count: meta.line_count,
            truncated: meta.truncated,
        }
    }
}

/// 单条快照完整 DTO（`camelCase`，手写 `Debug` 脱敏 `content_ansi`）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRestoreSnapshotDto {
    pub id: String,
    pub kind: SessionRestoreKind,
    pub bookmark_id: Option<String>,
    pub label: String,
    pub cols: u16,
    pub rows: u16,
    pub saved_at_unix_ms: u64,
    pub scroll_offset_from_bottom: u32,
    pub line_count: u32,
    pub truncated: bool,
    pub content_ansi: String,
}

impl fmt::Debug for SessionRestoreSnapshotDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionRestoreSnapshotDto")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("bookmark_id", &self.bookmark_id)
            .field("label", &self.label)
            .field("cols", &self.cols)
            .field("rows", &self.rows)
            .field("saved_at_unix_ms", &self.saved_at_unix_ms)
            .field("scroll_offset_from_bottom", &self.scroll_offset_from_bottom)
            .field("line_count", &self.line_count)
            .field("truncated", &self.truncated)
            .field(
                "content_ansi",
                &format_args!("<redacted len={}>", self.content_ansi.len()),
            )
            .finish()
    }
}

impl From<SessionRestoreSnapshotFile> for SessionRestoreSnapshotDto {
    fn from(file: SessionRestoreSnapshotFile) -> Self {
        Self {
            id: file.id,
            kind: file.kind,
            bookmark_id: file.bookmark_id,
            label: file.label,
            cols: file.cols,
            rows: file.rows,
            saved_at_unix_ms: file.saved_at_unix_ms,
            scroll_offset_from_bottom: file.scroll_offset_from_bottom,
            line_count: file.line_count,
            truncated: file.truncated,
            content_ansi: file.content_ansi,
        }
    }
}

/// `session_restore_get_config` / `session_restore_set_enabled` 返回载荷（不含 `contentAnsi`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRestoreConfigDto {
    pub persist_enabled: bool,
    pub config_state: SessionRestoreConfigLoadState,
    pub snapshots: Vec<SessionRestoreMetaDto>,
    pub skipped_corrupt_count: u32,
    pub dir_path: String,
}

/// `session_restore_reset_config` 返回载荷。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRestoreResetResultDto {
    pub backup_path: Option<String>,
    pub config: SessionRestoreConfigDto,
}

/// `session_restore_save` 输入载荷（`camelCase`，手写 `Debug` 脱敏 `content_ansi`）。
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSessionRestoreInput {
    pub kind: SessionRestoreKind,
    pub bookmark_id: Option<String>,
    pub label: String,
    pub cols: u16,
    pub rows: u16,
    pub scroll_offset_from_bottom: u32,
    pub content_ansi: String,
}

impl fmt::Debug for SaveSessionRestoreInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SaveSessionRestoreInput")
            .field("kind", &self.kind)
            .field("bookmark_id", &self.bookmark_id)
            .field("label", &self.label)
            .field("cols", &self.cols)
            .field("rows", &self.rows)
            .field("scroll_offset_from_bottom", &self.scroll_offset_from_bottom)
            .field(
                "content_ansi",
                &format_args!("<redacted len={}>", self.content_ansi.len()),
            )
            .finish()
    }
}

impl From<SaveSessionRestoreInput> for SaveSessionRestoreSnapshotInput {
    fn from(input: SaveSessionRestoreInput) -> Self {
        Self {
            kind: input.kind,
            bookmark_id: input.bookmark_id,
            label: input.label,
            cols: input.cols,
            rows: input.rows,
            scroll_offset_from_bottom: input.scroll_offset_from_bottom,
            content_ansi: input.content_ansi,
        }
    }
}

fn ensure_restore_dir_for_reveal(data_dir: &Path) -> Result<PathBuf, SessionRestoreError> {
    let rdir = restore_dir(data_dir);
    match fs_guard::ensure_no_reparse_ancestors(data_dir) {
        Ok(()) => {}
        Err(FsGuardError::NotFound) => return Ok(rdir),
        Err(FsGuardError::ReparsePoint) => {
            return Err(SessionRestoreError::new(
                SessionRestoreErrorCode::ReparsePoint,
            ));
        }
        Err(_) => return Err(SessionRestoreError::io()),
    }
    match std::fs::symlink_metadata(&rdir) {
        Ok(meta) => {
            if fs_guard::is_reparse_point(&meta) {
                return Err(SessionRestoreError::new(
                    SessionRestoreErrorCode::ReparsePoint,
                ));
            }
            if !meta.is_dir() {
                return Err(SessionRestoreError::io());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(&rdir).map_err(|_| SessionRestoreError::io())?;
        }
        Err(_) => return Err(SessionRestoreError::io()),
    }
    Ok(rdir)
}

fn read_config_dto(data_dir: PathBuf) -> Result<SessionRestoreConfigDto, SessionRestoreError> {
    let rdir = ensure_restore_dir_for_reveal(&data_dir)?;
    let cfg = load_config(&data_dir);
    // 显式透传 ReparsePoint / Io 错误，严禁吞成空列表。
    let listed = list_snapshot_metas(&data_dir)?;
    Ok(SessionRestoreConfigDto {
        persist_enabled: cfg.persist_enabled,
        config_state: cfg.state,
        snapshots: listed.snapshots.into_iter().map(Into::into).collect(),
        skipped_corrupt_count: listed.skipped_corrupt_count,
        dir_path: rdir.to_string_lossy().into_owned(),
    })
}

fn set_enabled_op(
    data_dir: PathBuf,
    enabled: bool,
) -> Result<SessionRestoreConfigDto, SessionRestoreError> {
    save_config_atomic(&data_dir, enabled)?;
    read_config_dto(data_dir)
}

fn reset_config_op(
    data_dir: PathBuf,
) -> Result<SessionRestoreResetResultDto, SessionRestoreError> {
    let result = reset_config_with_backup(&data_dir)?;
    let config = read_config_dto(data_dir)?;
    Ok(SessionRestoreResetResultDto {
        backup_path: result.backup_path.map(|p| p.to_string_lossy().into_owned()),
        config,
    })
}

fn save_op(
    data_dir: PathBuf,
    input: SaveSessionRestoreInput,
) -> Result<SessionRestoreMetaDto, SessionRestoreError> {
    let meta = save_snapshot_atomic_and_prune(&data_dir, input.into())?;
    Ok(meta.into())
}

fn load_op(
    data_dir: PathBuf,
    id: String,
) -> Result<SessionRestoreSnapshotDto, SessionRestoreError> {
    let doc = load_snapshot(&data_dir, &id)?;
    Ok(doc.into())
}

fn delete_op(data_dir: PathBuf, id: String) -> Result<(), SessionRestoreError> {
    delete_snapshot(&data_dir, &id)?;
    Ok(())
}

fn clear_all_op(data_dir: PathBuf) -> Result<u32, SessionRestoreError> {
    let removed = clear_all_snapshots(&data_dir)?;
    Ok(removed)
}

async fn run_serialized<T, F>(state: &AppState, op: F) -> Result<T, SessionRestoreError>
where
    T: Send + 'static,
    F: FnOnce(PathBuf) -> Result<T, SessionRestoreError> + Send + 'static,
{
    let _guard = state.session_restore_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let data_dir = state.data_dir.clone();
    let value = tokio::task::spawn_blocking(move || op(data_dir))
        .await
        .map_err(|_| SessionRestoreError::io())??;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(value)
}

#[cfg(test)]
async fn run_serialized_with_hook<T, F, H, Fut>(
    state: &AppState,
    op: F,
    after_io: H,
) -> Result<T, SessionRestoreError>
where
    T: Send + 'static,
    F: FnOnce(PathBuf) -> Result<T, SessionRestoreError> + Send + 'static,
    H: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let _guard = state.session_restore_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let data_dir = state.data_dir.clone();
    let value = tokio::task::spawn_blocking(move || op(data_dir))
        .await
        .map_err(|_| SessionRestoreError::io())??;
    after_io().await;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(value)
}

/// 读取会话恢复配置、快照元数据列表与安全目录路径（不创建/覆写 `config.json`）。
#[tauri::command]
pub async fn session_restore_get_config(
    state: State<'_, AppState>,
) -> Result<SessionRestoreConfigDto, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let dto = run_serialized(&state, read_config_dto).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(dto)
}

/// 更新本地磁盘快照持久化开关（损坏/未知版本拒 `config_corrupt`）。
#[tauri::command]
pub async fn session_restore_set_enabled(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<SessionRestoreConfigDto, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let dto = run_serialized(&state, move |dir| set_enabled_op(dir, enabled)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(dto)
}

/// 备份并重置损坏或现有的 `config.json` 为默认 `persist_enabled: false`。
#[tauri::command]
pub async fn session_restore_reset_config(
    state: State<'_, AppState>,
) -> Result<SessionRestoreResetResultDto, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let res = run_serialized(&state, reset_config_op).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(res)
}

/// 保存一条会话恢复快照（串行化写盘与 FIFO 淘汰至 10 个）。
#[tauri::command]
pub async fn session_restore_save(
    input: SaveSessionRestoreInput,
    state: State<'_, AppState>,
) -> Result<SessionRestoreMetaDto, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let meta = run_serialized(&state, move |dir| save_op(dir, input)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(meta)
}

/// 读取单条快照（后端二次 `sanitize_restore_ansi`）。
#[tauri::command]
pub async fn session_restore_load(
    id: String,
    state: State<'_, AppState>,
) -> Result<SessionRestoreSnapshotDto, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let snap = run_serialized(&state, move |dir| load_op(dir, id)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(snap)
}

/// 删除单条快照（在 `persist_enabled == false` 与 `config_corrupt` 态均放行）。
#[tauri::command]
pub async fn session_restore_delete(
    id: String,
    state: State<'_, AppState>,
) -> Result<(), SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    run_serialized(&state, move |dir| delete_op(dir, id)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(())
}

/// 清除全部快照（在 `persist_enabled == false` 与 `config_corrupt` 态均放行）。
#[tauri::command]
pub async fn session_restore_clear_all(
    state: State<'_, AppState>,
) -> Result<u32, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let removed = run_serialized(&state, clear_all_op).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(removed)
}

// 供单测与内部调用复用的 `*_with_state` 核心入口。
pub async fn session_restore_get_config_with_state(
    state: &AppState,
) -> Result<SessionRestoreConfigDto, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let dto = run_serialized(state, read_config_dto).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(dto)
}

pub async fn session_restore_set_enabled_with_state(
    state: &AppState,
    enabled: bool,
) -> Result<SessionRestoreConfigDto, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let dto = run_serialized(state, move |dir| set_enabled_op(dir, enabled)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(dto)
}

pub async fn session_restore_reset_config_with_state(
    state: &AppState,
) -> Result<SessionRestoreResetResultDto, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let res = run_serialized(state, reset_config_op).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(res)
}

pub async fn session_restore_save_with_state(
    state: &AppState,
    input: SaveSessionRestoreInput,
) -> Result<SessionRestoreMetaDto, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let meta = run_serialized(state, move |dir| save_op(dir, input)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(meta)
}

pub async fn session_restore_load_with_state(
    state: &AppState,
    id: String,
) -> Result<SessionRestoreSnapshotDto, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let snap = run_serialized(state, move |dir| load_op(dir, id)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(snap)
}

pub async fn session_restore_delete_with_state(
    state: &AppState,
    id: String,
) -> Result<(), SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    run_serialized(state, move |dir| delete_op(dir, id)).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(())
}

pub async fn session_restore_clear_all_with_state(
    state: &AppState,
) -> Result<u32, SessionRestoreError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    let removed = run_serialized(state, clear_all_op).await?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionRestoreError::app_locked())?;
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tk_core::session_restore::{
        MAX_RAW_CONTENT_BYTES, MAX_SNAPSHOTS, config_path, snapshots_dir,
    };
    use tokio::sync::Notify;

    fn make_temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_tauri_session_restore_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sample_input(label: &str, content: &str) -> SaveSessionRestoreInput {
        SaveSessionRestoreInput {
            kind: SessionRestoreKind::Local,
            bookmark_id: None,
            label: label.to_owned(),
            cols: 120,
            rows: 36,
            scroll_offset_from_bottom: 3,
            content_ansi: content.to_owned(),
        }
    }

    #[test]
    fn debug_redacts_content_ansi_and_error_json_uses_fixed_snake_case() {
        let secret = "SECRET_TOKEN_SHOULD_NOT_APPEAR";
        let input = sample_input("demo", secret);
        assert!(!format!("{input:?}").contains(secret));
        assert!(format!("{input:?}").contains("<redacted len="));

        let snap = SessionRestoreSnapshotDto {
            id: "550e8400-e29b-41d4-a716-446655440000".to_owned(),
            kind: SessionRestoreKind::Local,
            bookmark_id: None,
            label: "demo".to_owned(),
            cols: 80,
            rows: 24,
            saved_at_unix_ms: 1,
            scroll_offset_from_bottom: 0,
            line_count: 1,
            truncated: false,
            content_ansi: secret.to_owned(),
        };
        assert!(!format!("{snap:?}").contains(secret));
        assert!(format!("{snap:?}").contains("<redacted len="));

        let err_json = serde_json::to_string(&SessionRestoreError::new(
            SessionRestoreErrorCode::PayloadTooLarge,
        ))
        .unwrap();
        assert_eq!(
            err_json,
            r#"{"code":"payload_too_large","message":"session restore payload too large"}"#
        );
    }

    #[tokio::test]
    async fn all_seven_commands_reject_when_locked_at_entry() {
        let dir = make_temp_dir("locked-entry");
        let state = AppState::init(&dir).expect("init app state");
        state.app_lock.set_locked_for_test(true, true);

        let valid_id = "550e8400-e29b-41d4-a716-446655440000".to_owned();
        assert_eq!(
            session_restore_get_config_with_state(&state).await.err(),
            Some(SessionRestoreError::app_locked())
        );
        assert_eq!(
            session_restore_set_enabled_with_state(&state, true)
                .await
                .err(),
            Some(SessionRestoreError::app_locked())
        );
        assert_eq!(
            session_restore_reset_config_with_state(&state).await.err(),
            Some(SessionRestoreError::app_locked())
        );
        assert_eq!(
            session_restore_save_with_state(&state, sample_input("a", "hi"))
                .await
                .err(),
            Some(SessionRestoreError::app_locked())
        );
        assert_eq!(
            session_restore_load_with_state(&state, valid_id.clone())
                .await
                .err(),
            Some(SessionRestoreError::app_locked())
        );
        assert_eq!(
            session_restore_delete_with_state(&state, valid_id)
                .await
                .err(),
            Some(SessionRestoreError::app_locked())
        );
        assert_eq!(
            session_restore_clear_all_with_state(&state).await.err(),
            Some(SessionRestoreError::app_locked())
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn config_corrupt_rejects_set_enabled_and_reset_returns_backup_path() {
        let dir = make_temp_dir("config-corrupt");
        let state = AppState::init(&dir).expect("init app state");

        // 首次 get_config 不创建 config.json，但返回 dirPath 且序列化不含 contentAnsi。
        let initial = session_restore_get_config_with_state(&state)
            .await
            .expect("get initial config");
        assert!(!initial.persist_enabled);
        assert_eq!(initial.config_state, SessionRestoreConfigLoadState::Missing);
        assert_eq!(initial.skipped_corrupt_count, 0);
        assert_eq!(
            PathBuf::from(&initial.dir_path),
            restore_dir(&dir)
        );
        assert!(!config_path(&dir).exists());
        let json = serde_json::to_string(&initial).unwrap();
        assert!(!json.contains("contentAnsi"));

        // Missing 下 reset 返回 backupPath: None。
        let reset_missing = session_restore_reset_config_with_state(&state)
            .await
            .expect("reset missing");
        assert_eq!(reset_missing.backup_path, None);
        assert_eq!(
            reset_missing.config.config_state,
            SessionRestoreConfigLoadState::Ok
        );
        assert!(!reset_missing.config.persist_enabled);

        // 写入损坏配置：set_enabled 拒 config_corrupt 且原字节不动。
        let cfg = config_path(&dir);
        let bad_bytes = b"{broken-config-bytes";
        std::fs::write(&cfg, bad_bytes).unwrap();
        assert_eq!(
            session_restore_set_enabled_with_state(&state, true)
                .await
                .err(),
            Some(SessionRestoreError::new(
                SessionRestoreErrorCode::ConfigCorrupt
            ))
        );
        assert_eq!(std::fs::read(&cfg).unwrap(), bad_bytes);

        // reset_config 留 .bak-corrupt-* 并恢复默认 false。
        let reset = session_restore_reset_config_with_state(&state)
            .await
            .expect("reset corrupt");
        let backup = reset.backup_path.expect("backup path expected");
        assert!(backup.contains("config.json.bak-corrupt-"));
        assert_eq!(std::fs::read(&backup).unwrap(), bad_bytes);
        assert_eq!(reset.config.config_state, SessionRestoreConfigLoadState::Ok);
        assert!(!reset.config.persist_enabled);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn save_disabled_payload_too_large_concurrent_twelve_and_load_sanitizes() {
        let dir = make_temp_dir("concurrent-save");
        let state = Arc::new(AppState::init(&dir).expect("init app state"));

        // 默认关闭：save 拒 disabled。
        assert_eq!(
            session_restore_save_with_state(&state, sample_input("off", "hi"))
                .await
                .err(),
            Some(SessionRestoreError::new(SessionRestoreErrorCode::Disabled))
        );

        // 开启持久化。
        let enabled = session_restore_set_enabled_with_state(&state, true)
            .await
            .expect("enable persist");
        assert!(enabled.persist_enabled);

        // 原始超 576 KiB 拒 payload_too_large。
        assert_eq!(
            session_restore_save_with_state(
                &state,
                sample_input("huge", &"a".repeat(MAX_RAW_CONTENT_BYTES + 1)),
            )
            .await
            .err(),
            Some(SessionRestoreError::new(
                SessionRestoreErrorCode::PayloadTooLarge
            ))
        );

        // 并发 12 次保存，串行化不撞名且仅留最新 10 个。
        let mut handles = Vec::new();
        for i in 0..12 {
            let st = Arc::clone(&state);
            handles.push(tokio::spawn(async move {
                session_restore_save_with_state(
                    &st,
                    sample_input(&format!("snap-{i}"), &format!("body-{i}\x1b[6n\x1b]52;c;YQ==\x07")),
                )
                .await
            }));
        }
        let mut saved_ids = std::collections::BTreeSet::new();
        for h in handles {
            let meta = h.await.expect("join").expect("save succeeds");
            assert!(saved_ids.insert(meta.id));
            assert_eq!(meta.cols, 120);
            assert_eq!(meta.rows, 36);
            assert_eq!(meta.scroll_offset_from_bottom, 3);
        }
        assert_eq!(saved_ids.len(), 12);

        let cfg = session_restore_get_config_with_state(&state)
            .await
            .expect("get config after concurrent saves");
        assert_eq!(cfg.snapshots.len(), MAX_SNAPSHOTS);
        let cfg_json = serde_json::to_string(&cfg).unwrap();
        assert!(!cfg_json.contains("contentAnsi"));

        // load 返回二次清洗后的正文。
        let loaded = session_restore_load_with_state(&state, cfg.snapshots[0].id.clone())
            .await
            .expect("load snapshot");
        assert!(!loaded.content_ansi.contains("\x1b[6n"));
        assert!(!loaded.content_ansi.contains("\x1b]52;"));
        assert!(loaded.content_ansi.starts_with("body-"));

        // 写入一个损坏快照，确认 skippedCorruptCount == 1。
        std::fs::write(
            snapshots_dir(&dir).join("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json"),
            b"{bad",
        )
        .unwrap();
        let cfg_with_corrupt = session_restore_get_config_with_state(&state)
            .await
            .expect("get config with corrupt snapshot");
        assert_eq!(cfg_with_corrupt.snapshots.len(), MAX_SNAPSHOTS);
        assert_eq!(cfg_with_corrupt.skipped_corrupt_count, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn delete_and_clear_all_allowed_when_disabled_and_config_corrupt() {
        let dir = make_temp_dir("privacy-exit");
        let state = AppState::init(&dir).expect("init app state");

        session_restore_set_enabled_with_state(&state, true)
            .await
            .expect("enable");
        let s1 = session_restore_save_with_state(&state, sample_input("s1", "line1"))
            .await
            .expect("save s1");
        let _s2 = session_restore_save_with_state(&state, sample_input("s2", "line2"))
            .await
            .expect("save s2");

        // 关闭态仍可 delete。
        session_restore_set_enabled_with_state(&state, false)
            .await
            .expect("disable");
        session_restore_delete_with_state(&state, s1.id.clone())
            .await
            .expect("delete while disabled");
        assert_eq!(
            session_restore_delete_with_state(&state, s1.id)
                .await
                .err(),
            Some(SessionRestoreError::new(SessionRestoreErrorCode::NotFound))
        );

        // 配置损坏态仍可 clear_all。
        std::fs::write(config_path(&dir), b"{broken").unwrap();
        let removed = session_restore_clear_all_with_state(&state)
            .await
            .expect("clear_all while corrupt");
        assert_eq!(removed, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn get_config_surfaces_reparse_point_instead_of_empty_list() {
        use std::process::Command;

        let dir = make_temp_dir("reparse-get-config");
        let data_dir = dir.join("app_data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let state = AppState::init(&data_dir).expect("init app state");

        let rdir = restore_dir(&data_dir);
        std::fs::create_dir_all(&rdir).unwrap();
        let external = dir.join("external_snapshots");
        std::fs::create_dir_all(&external).unwrap();
        let sdir = snapshots_dir(&data_dir);
        let status = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &sdir.to_string_lossy(),
                &external.to_string_lossy(),
            ])
            .status();
        if !matches!(status, Ok(s) if s.success()) {
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        assert_eq!(
            session_restore_get_config_with_state(&state).await.err(),
            Some(SessionRestoreError::new(
                SessionRestoreErrorCode::ReparsePoint
            ))
        );

        let _ = Command::new("cmd")
            .args(["/C", "rmdir", &sdir.to_string_lossy()])
            .status();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtime_double_lock_intercepts_all_seven_ops_when_locked_during_io() {
        use std::sync::atomic::AtomicBool;

        let dir = make_temp_dir("runtime-double-lock");
        let state = Arc::new(AppState::init(&dir).expect("init app state"));
        session_restore_set_enabled_with_state(&state, true)
            .await
            .expect("enable");
        let saved = session_restore_save_with_state(&state, sample_input("base", "hello"))
            .await
            .expect("seed snapshot");

        let ops: [&str; 7] = [
            "get_config",
            "set_enabled",
            "reset_config",
            "save",
            "load",
            "delete",
            "clear_all",
        ];

        for name in ops {
            state.app_lock.set_locked_for_test(true, false);
            if name == "save" {
                session_restore_set_enabled_with_state(&state, true)
                    .await
                    .expect("re-enable before save");
            }
            let io_ran = Arc::new(AtomicBool::new(false));
            let io_ran_inner = Arc::clone(&io_ran);
            let started = Arc::new(Notify::new());
            let locked = Arc::new(Notify::new());
            let st_lock = Arc::clone(&state);
            let started_wait = Arc::clone(&started);
            let locked_send = Arc::clone(&locked);

            let locker = tokio::spawn(async move {
                started_wait.notified().await;
                st_lock.app_lock.set_locked_for_test(true, true);
                locked_send.notify_one();
            });

            let hook = || async {
                started.notify_one();
                locked.notified().await;
            };

            let res: Result<(), SessionRestoreError> = match name {
                "get_config" => run_serialized_with_hook(
                    &state,
                    move |d| {
                        io_ran_inner.store(true, Ordering::Release);
                        read_config_dto(d)
                    },
                    hook,
                )
                .await
                .map(|_| ()),
                "set_enabled" => run_serialized_with_hook(
                    &state,
                    move |d| {
                        io_ran_inner.store(true, Ordering::Release);
                        set_enabled_op(d, true)
                    },
                    hook,
                )
                .await
                .map(|_| ()),
                "reset_config" => run_serialized_with_hook(
                    &state,
                    move |d| {
                        io_ran_inner.store(true, Ordering::Release);
                        reset_config_op(d)
                    },
                    hook,
                )
                .await
                .map(|_| ()),
                "save" => run_serialized_with_hook(
                    &state,
                    move |d| {
                        io_ran_inner.store(true, Ordering::Release);
                        save_op(d, sample_input("mid-lock", "body"))
                    },
                    hook,
                )
                .await
                .map(|_| ()),
                "load" => {
                    let id = saved.id.clone();
                    run_serialized_with_hook(
                        &state,
                        move |d| {
                            io_ran_inner.store(true, Ordering::Release);
                            load_op(d, id)
                        },
                        hook,
                    )
                    .await
                    .map(|_| ())
                }
                "delete" => {
                    let id = saved.id.clone();
                    run_serialized_with_hook(
                        &state,
                        move |d| {
                            io_ran_inner.store(true, Ordering::Release);
                            delete_op(d, id)
                        },
                        hook,
                    )
                    .await
                }
                "clear_all" => run_serialized_with_hook(
                    &state,
                    move |d| {
                        io_ran_inner.store(true, Ordering::Release);
                        clear_all_op(d)
                    },
                    hook,
                )
                .await
                .map(|_| ()),
                _ => unreachable!(),
            };
            let _ = locker.await;
            assert!(
                io_ran.load(Ordering::Acquire),
                "op {name} should have completed blocking io before pre-return lock check"
            );
            assert_eq!(
                res,
                Err(SessionRestoreError::app_locked()),
                "op {name} must return app_locked when locked during io"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
