//! 系统文件选择器适配层（M2c B2-B2，`D-IE-1 = A`）。
//!
//! 设计与安全约束：
//! - 零新增第三方依赖：仅在 Windows 复用既有 `windows-sys = "0.61"` 的
//!   `Win32_UI_Controls_Dialogs` 调用 `GetOpenFileNameW` / `GetSaveFileNameW`；
//!   非 Windows 平台 fail closed 返回 [`FilePickerError::Unavailable`]；
//! - 不使用任何原生 `MessageBoxW`，不修改进程当前工作目录（`OFN_NOCHANGEDIR`），
//!   不允许文件多选（不含 `OFN_ALLOWMULTISELECT`）；
//! - 必须在 `tauri::async_runtime::spawn_blocking` 中调用，避免阻塞主线程与异步运行时；
//! - 进程内单飞 `AtomicBool` + RAII 复位守卫，防止并发双开并在 panic 展开时自动释放；
//! - 调用前实时校验主窗 owner `HWND`（非零、`IsWindow`、`IsWindowVisible`、`!IsIconic`、
//!   实时前台句柄与当前进程同 PID），绝不回退 `HWND = NULL`；
//! - 用户取消（`CommDlgExtendedError() == 0`）返回 `Ok(None)`；异常返回脱敏
//!   `{ code }` 结构化错误，绝不泄露路径或 OS 原始错误文本。

use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};
use tk_core::credential_target::is_forbidden_target_char;

/// `OPENFILENAMEW.lpstrFile` 缓冲区长度（UTF-16 码元，防长路径截断）。
pub const FILE_PATH_BUFFER_LEN: usize = 32_768;

/// 导出建议文件名的最大字符数（安全限制，不含目录）。
pub const MAX_SUGGESTED_NAME_LEN: usize = 100;

/// 双 null 结尾的 UTF-16 文件筛选器（仅 `.json`）。
pub const JSON_FILTER_SPEC: &str = "JSON 文件 (*.json)\0*.json\0\0";

/// 默认扩展名（用户省略 `.json` 时由系统对话框补全）。
pub const JSON_DEFAULT_EXT: &str = "json";

/// 双 null 结尾的 UTF-16 会话日志筛选器（`.log` / `.txt`）。
pub const LOG_FILTER_SPEC: &str = "会话日志 (*.log;*.txt)\0*.log;*.txt\0\0";

/// 会话日志默认扩展名。
pub const LOG_DEFAULT_EXT: &str = "log";

/// 双 null 结尾的 UTF-16 `.tkman` 同步空间清单筛选器。
pub const TKMAN_FILTER_SPEC: &str = "TKtermial 空间配置 (*.tkman)\0*.tkman\0\0";

/// 同步空间清单默认扩展名。
pub const TKMAN_DEFAULT_EXT: &str = "tkman";

/// 双 null 结尾的 UTF-16 `.tksnap` 加密快照筛选器。
pub const TKSNAP_FILTER_SPEC: &str = "TKtermial 加密快照 (*.tksnap)\0*.tksnap\0\0";

/// 加密快照默认扩展名。
pub const TKSNAP_DEFAULT_EXT: &str = "tksnap";

/// 打开文件对话框标题（固定中文，不含路径或秘密）。
pub const OPEN_DIALOG_TITLE: &str = "导入主机配置";

/// 保存文件对话框标题（固定中文，不含路径或秘密）。
pub const SAVE_DIALOG_TITLE: &str = "导出主机配置";

/// 会话日志保存路径对话框标题（固定中文，不含路径或秘密）。
pub const SAVE_LOG_DIALOG_TITLE: &str = "选择会话日志保存路径";

/// 同步空间清单打开/保存对话框标题。
pub const OPEN_TKMAN_DIALOG_TITLE: &str = "选择同步空间配置文件";
pub const SAVE_TKMAN_DIALOG_TITLE: &str = "导出同步空间配置文件";

/// 加密快照打开/保存对话框标题。
pub const OPEN_TKSNAP_DIALOG_TITLE: &str = "选择加密快照文件";
pub const SAVE_TKSNAP_DIALOG_TITLE: &str = "导出加密快照文件";

/// 脱敏文件选择器错误（序列化为 `{ "code": "<snake_case>" }`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FilePickerError {
    AppLocked,
    Busy,
    RequiresForeground,
    Unavailable,
    InvalidPath,
    Failed,
}

impl FilePickerError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::AppLocked => "app_locked",
            Self::Busy => "busy",
            Self::RequiresForeground => "requires_foreground",
            Self::Unavailable => "unavailable",
            Self::InvalidPath => "invalid_path",
            Self::Failed => "failed",
        }
    }
}

impl Serialize for FilePickerError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut s = serializer.serialize_struct("FilePickerError", 1)?;
        s.serialize_field("code", self.code())?;
        s.end()
    }
}

impl fmt::Display for FilePickerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for FilePickerError {}

/// 文件选择器后端抽象（生产为 Win32，测试可注入 `FakeFilePicker`）。
pub trait FilePicker: Send + Sync {
    fn pick_import_file(&self, owner: isize) -> Result<Option<String>, FilePickerError>;
    fn pick_export_file(
        &self,
        owner: isize,
        suggested_name: &str,
    ) -> Result<Option<String>, FilePickerError>;
    fn pick_session_log_file(
        &self,
        _owner: isize,
        _suggested_name: &str,
    ) -> Result<Option<String>, FilePickerError> {
        Err(FilePickerError::Unavailable)
    }
    fn pick_custom_file(
        &self,
        _owner: isize,
        _suggested_name: Option<&str>,
        _title: &'static str,
        _filter_spec: &'static str,
        _default_ext: &'static str,
        _is_save: bool,
    ) -> Result<Option<String>, FilePickerError> {
        Err(FilePickerError::Unavailable)
    }
}

/// 单飞守卫：Drop 时复位 `in_flight`（即使阻塞线程 panic 展开也不会永久卡在 `Busy`）。
struct InFlightGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

/// 进程内单飞文件选择器服务。
pub struct FilePickerService {
    backend: Arc<dyn FilePicker>,
    in_flight: Arc<AtomicBool>,
}

impl FilePickerService {
    pub fn new(backend: Arc<dyn FilePicker>) -> Self {
        Self {
            backend,
            in_flight: Arc::new(AtomicBool::new(false)),
        }
    }

    /// 平台默认后端：Windows 使用 Win32 系统对话框，其余平台 fail closed。
    pub fn platform_default() -> Self {
        #[cfg(windows)]
        {
            Self::new(Arc::new(Win32FilePicker))
        }
        #[cfg(not(windows))]
        {
            Self::unavailable()
        }
    }

    /// 恒返回 `Unavailable` 的 fail-closed 服务。
    pub fn unavailable() -> Self {
        Self::new(Arc::new(UnavailableFilePicker))
    }

    /// 异步选择导入文件（`Ok(None)` 表示用户取消）。
    pub async fn pick_import_file_async(
        &self,
        owner: isize,
    ) -> Result<Option<String>, FilePickerError> {
        let Some(guard) = self.try_acquire() else {
            return Err(FilePickerError::Busy);
        };
        if owner == 0 {
            return Err(FilePickerError::Unavailable);
        }
        let backend = Arc::clone(&self.backend);
        match tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            backend.pick_import_file(owner)
        })
        .await
        {
            Ok(result) => result,
            Err(_) => {
                log::warn!("file_picker import blocking task failed");
                Err(FilePickerError::Failed)
            }
        }
    }

    /// 异步选择导出目标文件（`Ok(None)` 表示用户取消）。
    pub async fn pick_export_file_async(
        &self,
        owner: isize,
        suggested_name: String,
    ) -> Result<Option<String>, FilePickerError> {
        let Some(guard) = self.try_acquire() else {
            return Err(FilePickerError::Busy);
        };
        if owner == 0 {
            return Err(FilePickerError::Unavailable);
        }
        let safe_name = sanitize_suggested_export_name(Some(&suggested_name));
        let backend = Arc::clone(&self.backend);
        match tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            backend.pick_export_file(owner, &safe_name)
        })
        .await
        {
            Ok(result) => result,
            Err(_) => {
                log::warn!("file_picker export blocking task failed");
                Err(FilePickerError::Failed)
            }
        }
    }

    /// 异步选择会话日志目标路径（不含 `OFN_OVERWRITEPROMPT`，`Ok(None)` 表示用户取消）。
    pub async fn pick_session_log_file_async(
        &self,
        owner: isize,
        suggested_name: String,
    ) -> Result<Option<String>, FilePickerError> {
        let Some(guard) = self.try_acquire() else {
            return Err(FilePickerError::Busy);
        };
        if owner == 0 {
            return Err(FilePickerError::Unavailable);
        }
        let safe_name = sanitize_suggested_log_name(Some(&suggested_name));
        let backend = Arc::clone(&self.backend);
        match tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            backend.pick_session_log_file(owner, &safe_name)
        })
        .await
        {
            Ok(result) => result,
            Err(_) => {
                log::warn!("file_picker session_log blocking task failed");
                Err(FilePickerError::Failed)
            }
        }
    }

    /// 异步选择自定义扩展名的打开/保存路径（复用同一单飞守卫与 Win32 后端）。
    pub async fn pick_custom_file_async(
        &self,
        owner: isize,
        suggested_name: Option<String>,
        title: &'static str,
        filter_spec: &'static str,
        default_ext: &'static str,
        is_save: bool,
    ) -> Result<Option<String>, FilePickerError> {
        let Some(guard) = self.try_acquire() else {
            return Err(FilePickerError::Busy);
        };
        if owner == 0 {
            return Err(FilePickerError::Unavailable);
        }
        let safe_name = suggested_name.map(|n| sanitize_suggested_ext_name(Some(&n), default_ext));
        let backend = Arc::clone(&self.backend);
        match tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            backend.pick_custom_file(owner, safe_name.as_deref(), title, filter_spec, default_ext, is_save)
        })
        .await
        {
            Ok(result) => result,
            Err(_) => {
                log::warn!("file_picker custom blocking task failed");
                Err(FilePickerError::Failed)
            }
        }
    }

    fn try_acquire(&self) -> Option<InFlightGuard> {
        self.in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| InFlightGuard {
                flag: Arc::clone(&self.in_flight),
            })
    }
}

/// 始终返回 `Unavailable` 的非 Windows / 兜底实现。
pub struct UnavailableFilePicker;

impl FilePicker for UnavailableFilePicker {
    fn pick_import_file(&self, _owner: isize) -> Result<Option<String>, FilePickerError> {
        Err(FilePickerError::Unavailable)
    }

    fn pick_export_file(
        &self,
        _owner: isize,
        _suggested_name: &str,
    ) -> Result<Option<String>, FilePickerError> {
        Err(FilePickerError::Unavailable)
    }
}

fn shared_file_picker() -> &'static FilePickerService {
    static SERVICE: OnceLock<FilePickerService> = OnceLock::new();
    SERVICE.get_or_init(FilePickerService::platform_default)
}

fn main_window_hwnd(app: &tauri::AppHandle) -> isize {
    #[cfg(windows)]
    {
        use tauri::Manager;
        app.get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0)
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        0
    }
}

/// 打开系统文件选择框以选择待导入的 `.json` 文件。
///
/// 返回 `Ok(None)` 表示用户取消；错误序列化为 `{ "code": "..." }`。
#[tauri::command]
pub async fn pick_import_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::commands::AppState>,
) -> Result<Option<String>, FilePickerError> {
    if state.ensure_unlocked().is_err() {
        return Err(FilePickerError::AppLocked);
    }
    let owner = main_window_hwnd(&app);
    shared_file_picker().pick_import_file_async(owner).await
}

/// 打开系统保存对话框以选择导出 `.json` 目标路径。
///
/// 未传入 `suggestedName` 或传入不安全文件名时，自动回退到脱敏默认名
/// `tktermial-hosts-YYYY-MM-DD.json`。
/// 返回 `Ok(None)` 表示用户取消；错误序列化为 `{ "code": "..." }`。
#[tauri::command]
pub async fn pick_export_file(
    app: tauri::AppHandle,
    suggested_name: Option<String>,
    state: tauri::State<'_, crate::commands::AppState>,
) -> Result<Option<String>, FilePickerError> {
    if state.ensure_unlocked().is_err() {
        return Err(FilePickerError::AppLocked);
    }
    let owner = main_window_hwnd(&app);
    let safe_name = sanitize_suggested_export_name(suggested_name.as_deref());
    shared_file_picker()
        .pick_export_file_async(owner, safe_name)
        .await
}

/// 供 `session_log_pick_path` 复用的会话日志保存路径选择入口（不含 `OFN_OVERWRITEPROMPT`）。
pub async fn pick_session_log_file_impl(
    app: &tauri::AppHandle,
    suggested_name: Option<String>,
) -> Result<Option<String>, FilePickerError> {
    let owner = main_window_hwnd(app);
    let safe_name = sanitize_suggested_log_name(suggested_name.as_deref());
    shared_file_picker()
        .pick_session_log_file_async(owner, safe_name)
        .await
}

/// 供 `sync_commands` 复用的 `.tkman` / `.tksnap` 文件选择入口（复用同一 Win32 选择器与单飞守卫）。
pub(crate) async fn pick_sync_file_impl(
    app: &tauri::AppHandle,
    suggested_name: Option<String>,
    title: &'static str,
    filter_spec: &'static str,
    default_ext: &'static str,
    is_save: bool,
) -> Result<Option<String>, FilePickerError> {
    let owner = main_window_hwnd(app);
    let safe_name = if is_save {
        Some(sanitize_suggested_ext_name(suggested_name.as_deref(), default_ext))
    } else {
        None
    };
    shared_file_picker()
        .pick_custom_file_async(owner, safe_name, title, filter_spec, default_ext, is_save)
        .await
}

/// 校验并返回指定扩展名的安全导出建议文件名（如 `tkman` / `tksnap`）。
pub fn sanitize_suggested_ext_name(raw: Option<&str>, ext: &str) -> String {
    let dot_ext = format!(".{ext}");
    let fallback = || format!("tktermial-{}-{}{dot_ext}", ext, today_ymd_utc());
    let Some(raw) = raw else {
        return fallback();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_SUGGESTED_NAME_LEN {
        return fallback();
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.contains("..")
        || trimmed.ends_with('.')
        || trimmed.chars().any(is_forbidden_target_char)
        || trimmed.chars().any(|c| matches!(c, '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return fallback();
    }
    let has_ext = trimmed.len() >= dot_ext.len()
        && trimmed.as_bytes()[trimmed.len() - dot_ext.len()..]
            .eq_ignore_ascii_case(dot_ext.as_bytes());
    let with_ext = if has_ext {
        if trimmed.len() == dot_ext.len() {
            return fallback();
        }
        trimmed.to_owned()
    } else if trimmed.chars().count() + dot_ext.len() <= MAX_SUGGESTED_NAME_LEN {
        format!("{trimmed}{dot_ext}")
    } else {
        return fallback();
    };
    if is_windows_reserved_stem(&with_ext) {
        return fallback();
    }
    with_ext
}

// —— 纯辅助函数（跨平台可单测） ——

/// 构造以双 `\0` 结尾的 `OPENFILENAMEW.lpstrFilter` 宽字符数组（参数化）。
pub fn build_filter_wide_for(spec: &str) -> Vec<u16> {
    spec.encode_utf16().collect()
}

/// 构造以 `\0` 结尾的 `OPENFILENAMEW.lpstrDefExt` 宽字符数组（参数化）。
pub fn build_default_ext_wide_for(ext: &str) -> Vec<u16> {
    ext.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 构造以双 `\0` 结尾的 `OPENFILENAMEW.lpstrFilter` 宽字符数组（JSON）。
pub fn build_filter_wide() -> Vec<u16> {
    build_filter_wide_for(JSON_FILTER_SPEC)
}

/// 构造以 `\0` 结尾的 `OPENFILENAMEW.lpstrDefExt` 宽字符数组（`"json\0"`）。
pub fn build_default_ext_wide() -> Vec<u16> {
    build_default_ext_wide_for(JSON_DEFAULT_EXT)
}

/// 构造以 `\0` 结尾的对话框标题宽字符数组。
pub fn build_wide_z(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 初始化 `FILE_PATH_BUFFER_LEN` 长度的 UTF-16 `lpstrFile` 缓冲。
///
/// 若提供建议文件名，按 Unicode 标量值边界安全截断至最多 `FILE_PATH_BUFFER_LEN - 1`
/// 码元并确保末尾留有 NUL 终止符。
pub fn init_file_buffer(suggested_name: Option<&str>) -> Vec<u16> {
    let mut buf = vec![0u16; FILE_PATH_BUFFER_LEN];
    if let Some(name) = suggested_name {
        let mut cursor = 0usize;
        for ch in name.chars() {
            if ch == '\0' {
                break;
            }
            let mut enc = [0u16; 2];
            let units = ch.encode_utf16(&mut enc);
            if cursor + units.len() >= FILE_PATH_BUFFER_LEN {
                break;
            }
            buf[cursor..cursor + units.len()].copy_from_slice(units);
            cursor += units.len();
        }
        buf[cursor] = 0;
    }
    buf
}

/// 从 `lpstrFile` 缓冲区解码首个 `\0` 之前的 UTF-16 路径。
///
/// 拒绝缺失 NUL 终止符、空串/纯空白、未配对代理项（unpaired surrogate）
/// 与禁止字符（`is_forbidden_target_char`）。
pub fn decode_wide_path(buf: &[u16]) -> Result<String, FilePickerError> {
    let Some(end) = buf.iter().position(|&unit| unit == 0) else {
        return Err(FilePickerError::InvalidPath);
    };
    if end == 0 {
        return Err(FilePickerError::InvalidPath);
    }
    let decoded = String::from_utf16(&buf[..end]).map_err(|_| FilePickerError::InvalidPath)?;
    if decoded.trim().is_empty() || decoded.chars().any(is_forbidden_target_char) {
        return Err(FilePickerError::InvalidPath);
    }
    Ok(decoded)
}

/// 映射 `GetOpenFileNameW` / `GetSaveFileNameW` 返回值与 `CommDlgExtendedError()`。
pub fn map_comm_dlg_result(
    ok: i32,
    comm_dlg_error: u32,
    buf: &[u16],
) -> Result<Option<String>, FilePickerError> {
    if ok != 0 {
        return decode_wide_path(buf).map(Some);
    }
    if comm_dlg_error == 0 {
        Ok(None)
    } else {
        Err(FilePickerError::Failed)
    }
}

/// 生成不含任何秘密、主机名或用户名的默认导出文件名。
///
/// 合法 `YYYY-MM-DD` 返回 `tktermial-hosts-YYYY-MM-DD.json`；
/// 非法日期字符串安全回退到 `tktermial-hosts.json`。
pub fn default_export_filename(date_ymd: &str) -> String {
    if is_valid_ymd(date_ymd) {
        format!("tktermial-hosts-{date_ymd}.json")
    } else {
        String::from("tktermial-hosts.json")
    }
}

/// 校验并返回安全的导出建议文件名（不含目录、ADS、危险字符或保留设备名）。
///
/// 任一校验失败均安全回退为 `default_export_filename(&today_ymd_utc())`。
pub fn sanitize_suggested_export_name(raw: Option<&str>) -> String {
    let fallback = || default_export_filename(&today_ymd_utc());
    let Some(raw) = raw else {
        return fallback();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_SUGGESTED_NAME_LEN {
        return fallback();
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.contains("..")
        || trimmed.ends_with('.')
        || trimmed.chars().any(is_forbidden_target_char)
    {
        return fallback();
    }
    if trimmed.chars().any(|c| matches!(c, '<' | '>' | '"' | '|' | '?' | '*')) {
        return fallback();
    }
    let has_json_ext = trimmed.len() >= 5
        && trimmed.as_bytes()[trimmed.len() - 5..].eq_ignore_ascii_case(b".json");
    let with_ext = if has_json_ext {
        if trimmed.len() == 5 {
            // 仅 ".json" / ".JSON" 无文件名主体，回退默认名。
            return fallback();
        }
        trimmed.to_owned()
    } else if trimmed.chars().count() + 5 <= MAX_SUGGESTED_NAME_LEN {
        format!("{trimmed}.json")
    } else {
        return fallback();
    };
    if is_windows_reserved_stem(&with_ext) {
        return fallback();
    }
    with_ext
}

/// 校验并返回安全的会话日志建议文件名（不含目录、ADS、危险字符或保留设备名）。
pub fn sanitize_suggested_log_name(raw: Option<&str>) -> String {
    let fallback = || String::from("session.log");
    let Some(raw) = raw else {
        return fallback();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_SUGGESTED_NAME_LEN {
        return fallback();
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.contains("..")
        || trimmed.ends_with('.')
        || trimmed.chars().any(is_forbidden_target_char)
        || trimmed.chars().any(|c| matches!(c, '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return fallback();
    }
    let lower = trimmed.to_ascii_lowercase();
    let with_ext = if lower.ends_with(".raw.log") {
        if trimmed.len() == 8 {
            return fallback();
        }
        trimmed.to_owned()
    } else if lower.ends_with(".log") || lower.ends_with(".txt") {
        if trimmed.len() == 4 {
            return fallback();
        }
        trimmed.to_owned()
    } else if trimmed.chars().count() + 4 <= MAX_SUGGESTED_NAME_LEN {
        format!("{trimmed}.log")
    } else {
        return fallback();
    };
    if is_windows_reserved_stem(&with_ext) {
        return fallback();
    }
    with_ext
}

fn is_windows_reserved_stem(filename: &str) -> bool {
    let stem = filename
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches([' ', '.']);
    let upper = stem.to_ascii_uppercase();
    if matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    if let Some(rest) = upper.strip_prefix("COM").or_else(|| upper.strip_prefix("LPT")) {
        return matches!(rest, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9");
    }
    false
}

fn is_valid_ymd(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10
        || !bytes
            .iter()
            .enumerate()
            .all(|(i, b)| if i == 4 || i == 7 { *b == b'-' } else { b.is_ascii_digit() })
    {
        return false;
    }
    let Ok(year) = value[0..4].parse::<i64>() else {
        return false;
    };
    let Ok(month) = value[5..7].parse::<u32>() else {
        return false;
    };
    let Ok(day) = value[8..10].parse::<u32>() else {
        return false;
    };
    if !(1..=9999).contains(&year) || !(1..=12).contains(&month) || day < 1 {
        return false;
    }
    let is_leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap => 29,
        2 => 28,
        _ => return false,
    };
    day <= max_day
}

/// 获取当前 UTC 日期 `YYYY-MM-DD`（零额外依赖）。
pub fn today_ymd_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let days = (secs / 86_400) as i64;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Howard Hinnant's civil-from-days algorithm (epoch 1970-01-01 = day 0).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

// —— Windows 实现 ——

#[cfg(windows)]
pub mod win32 {
    use super::*;
    use crate::native_confirm::win32::is_owner_foreground;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;
    use windows_sys::Win32::UI::Controls::Dialogs::{
        CommDlgExtendedError, GetOpenFileNameW, GetSaveFileNameW, OFN_EXPLORER, OFN_FILEMUSTEXIST,
        OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST, OPENFILENAMEW,
        OPEN_FILENAME_FLAGS,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GA_ROOTOWNER, GetAncestor, GetForegroundWindow, GetWindowThreadProcessId, IsIconic,
        IsWindow, IsWindowVisible,
    };

    /// 导入对话框标志：禁止修改 CWD、现代资源管理器外观、路径及文件必须存在（禁多选）。
    pub const OPEN_DIALOG_FLAGS: OPEN_FILENAME_FLAGS =
        OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_PATHMUSTEXIST | OFN_FILEMUSTEXIST;

    /// 导出对话框标志：禁止修改 CWD、现代资源管理器外观、路径必须存在、原生覆盖确认。
    pub const SAVE_DIALOG_FLAGS: OPEN_FILENAME_FLAGS =
        OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_PATHMUSTEXIST | OFN_OVERWRITEPROMPT;

    /// 会话日志保存路径对话框标志：禁止修改 CWD、现代资源管理器外观、路径必须存在，
    /// **不含 `OFN_OVERWRITEPROMPT`**（后端 `create_new(true)` 严格拒绝覆盖既有文件）。
    pub const SAVE_LOG_DIALOG_FLAGS: OPEN_FILENAME_FLAGS =
        OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_PATHMUSTEXIST;

    /// 综合校验 owner `HWND` 有效性、可见/非最小化、OS 实时前台与同进程 PID（纯函数）。
    #[allow(clippy::too_many_arguments)]
    pub fn check_live_window_preconditions(
        raw_hwnd: isize,
        is_window: bool,
        is_window_visible: bool,
        is_iconic: bool,
        fg_hwnd: isize,
        fg_root_owner: isize,
        fg_pid: u32,
        current_pid: u32,
    ) -> Result<isize, FilePickerError> {
        if raw_hwnd == 0 || !is_window {
            return Err(FilePickerError::Unavailable);
        }
        if !is_window_visible || is_iconic {
            return Err(FilePickerError::RequiresForeground);
        }
        if !is_owner_foreground(raw_hwnd, fg_hwnd, fg_root_owner, fg_pid, current_pid) {
            return Err(FilePickerError::RequiresForeground);
        }
        Ok(raw_hwnd)
    }

    fn verify_live_owner(raw_hwnd: isize) -> Result<HWND, FilePickerError> {
        if raw_hwnd == 0 {
            return Err(FilePickerError::Unavailable);
        }
        let owner = raw_hwnd as HWND;
        // SAFETY: owner 已确认非零，仅执行只读窗口有效性/可见/最小化/前台与 PID 查询。
        let (is_window, visible, iconic, fg_hwnd, fg_root_owner, fg_pid, current_pid) = unsafe {
            let valid = IsWindow(owner) != 0;
            if !valid {
                (false, false, false, 0, 0, 0, 0)
            } else {
                let visible = IsWindowVisible(owner) != 0;
                let iconic = IsIconic(owner) != 0;
                let fg = GetForegroundWindow();
                let (root_owner, pid) = if fg.is_null() {
                    (0, 0)
                } else {
                    let mut fg_pid = 0u32;
                    GetWindowThreadProcessId(fg, &mut fg_pid);
                    (GetAncestor(fg, GA_ROOTOWNER) as isize, fg_pid)
                };
                (
                    true,
                    visible,
                    iconic,
                    fg as isize,
                    root_owner,
                    pid,
                    GetCurrentProcessId(),
                )
            }
        };
        check_live_window_preconditions(
            raw_hwnd,
            is_window,
            visible,
            iconic,
            fg_hwnd,
            fg_root_owner,
            fg_pid,
            current_pid,
        )
        .map(|h| h as HWND)
    }

    fn run_dialog(
        raw_hwnd: isize,
        suggested_name: Option<&str>,
        title: &str,
        filter_spec: &str,
        default_ext: &str,
        flags: OPEN_FILENAME_FLAGS,
        is_save: bool,
    ) -> Result<Option<String>, FilePickerError> {
        let owner_hwnd = verify_live_owner(raw_hwnd)?;
        let filter_wide = build_filter_wide_for(filter_spec);
        let def_ext_wide = build_default_ext_wide_for(default_ext);
        let title_wide = build_wide_z(title);
        let mut file_buf = init_file_buffer(suggested_name);

        // SAFETY: OPENFILENAMEW 是纯 POD 结构体，零初始化合法；所有指针均指向
        // 本函数栈/堆上存活且以正确 NUL（filter 双 NUL）结尾的缓冲，生命周期覆盖整个调用。
        let (ok, err_code) = unsafe {
            // 调用前再次确认窗口未被销毁，缩小并发销毁竞态窗口。
            if IsWindow(owner_hwnd) == 0 {
                return Err(FilePickerError::Unavailable);
            }
            let mut ofn: OPENFILENAMEW = std::mem::zeroed();
            ofn.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
            ofn.hwndOwner = owner_hwnd;
            ofn.lpstrFilter = filter_wide.as_ptr();
            ofn.nFilterIndex = 1;
            ofn.lpstrFile = file_buf.as_mut_ptr();
            ofn.nMaxFile = FILE_PATH_BUFFER_LEN as u32;
            ofn.lpstrTitle = title_wide.as_ptr();
            ofn.lpstrDefExt = def_ext_wide.as_ptr();
            ofn.Flags = flags;

            let ok = if is_save {
                GetSaveFileNameW(&mut ofn)
            } else {
                GetOpenFileNameW(&mut ofn)
            };
            let err_code = if ok == 0 { CommDlgExtendedError() } else { 0 };
            (ok, err_code)
        };
        map_comm_dlg_result(ok, err_code, &file_buf)
    }

    /// 生产 Win32 系统文件选择器（`GetOpenFileNameW` / `GetSaveFileNameW`）。
    pub struct Win32FilePicker;

    impl FilePicker for Win32FilePicker {
        fn pick_import_file(&self, owner: isize) -> Result<Option<String>, FilePickerError> {
            run_dialog(
                owner,
                None,
                OPEN_DIALOG_TITLE,
                JSON_FILTER_SPEC,
                JSON_DEFAULT_EXT,
                OPEN_DIALOG_FLAGS,
                false,
            )
        }

        fn pick_export_file(
            &self,
            owner: isize,
            suggested_name: &str,
        ) -> Result<Option<String>, FilePickerError> {
            let safe = sanitize_suggested_export_name(Some(suggested_name));
            run_dialog(
                owner,
                Some(&safe),
                SAVE_DIALOG_TITLE,
                JSON_FILTER_SPEC,
                JSON_DEFAULT_EXT,
                SAVE_DIALOG_FLAGS,
                true,
            )
        }

        fn pick_session_log_file(
            &self,
            owner: isize,
            suggested_name: &str,
        ) -> Result<Option<String>, FilePickerError> {
            let safe = sanitize_suggested_log_name(Some(suggested_name));
            run_dialog(
                owner,
                Some(&safe),
                SAVE_LOG_DIALOG_TITLE,
                LOG_FILTER_SPEC,
                LOG_DEFAULT_EXT,
                SAVE_LOG_DIALOG_FLAGS,
                true,
            )
        }

        fn pick_custom_file(
            &self,
            owner: isize,
            suggested_name: Option<&str>,
            title: &'static str,
            filter_spec: &'static str,
            default_ext: &'static str,
            is_save: bool,
        ) -> Result<Option<String>, FilePickerError> {
            let flags = if is_save {
                SAVE_LOG_DIALOG_FLAGS
            } else {
                OPEN_DIALOG_FLAGS
            };
            let safe = suggested_name.map(|n| sanitize_suggested_ext_name(Some(n), default_ext));
            run_dialog(
                owner,
                safe.as_deref(),
                title,
                filter_spec,
                default_ext,
                flags,
                is_save,
            )
        }
    }
}

#[cfg(windows)]
pub use win32::Win32FilePicker;

// —— 可注入测试替身 ——

#[cfg(test)]
type ImportHandler = Arc<dyn Fn(isize) -> Result<Option<String>, FilePickerError> + Send + Sync>;

#[cfg(test)]
type ExportHandler =
    Arc<dyn Fn(isize, &str) -> Result<Option<String>, FilePickerError> + Send + Sync>;

#[cfg(test)]
pub struct FakeFilePicker {
    import_handler: ImportHandler,
    export_handler: ExportHandler,
    recorded_export_names: std::sync::Mutex<Vec<String>>,
}

#[cfg(test)]
impl FakeFilePicker {
    pub fn with_handlers<FI, FE>(import_handler: FI, export_handler: FE) -> Arc<Self>
    where
        FI: Fn(isize) -> Result<Option<String>, FilePickerError> + Send + Sync + 'static,
        FE: Fn(isize, &str) -> Result<Option<String>, FilePickerError> + Send + Sync + 'static,
    {
        Arc::new(Self {
            import_handler: Arc::new(import_handler),
            export_handler: Arc::new(export_handler),
            recorded_export_names: std::sync::Mutex::new(Vec::new()),
        })
    }

    pub fn recorded_export_names(&self) -> Vec<String> {
        self.recorded_export_names
            .lock()
            .expect("recorded_export_names poisoned")
            .clone()
    }
}

#[cfg(test)]
impl FilePicker for FakeFilePicker {
    fn pick_import_file(&self, owner: isize) -> Result<Option<String>, FilePickerError> {
        (self.import_handler)(owner)
    }

    fn pick_export_file(
        &self,
        owner: isize,
        suggested_name: &str,
    ) -> Result<Option<String>, FilePickerError> {
        self.recorded_export_names
            .lock()
            .expect("recorded_export_names poisoned")
            .push(suggested_name.to_owned());
        (self.export_handler)(owner, suggested_name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_serializes_as_snake_case_code_without_os_details() {
        assert_eq!(
            serde_json::to_string(&FilePickerError::AppLocked).unwrap(),
            r#"{"code":"app_locked"}"#
        );
        assert_eq!(
            serde_json::to_string(&FilePickerError::Busy).unwrap(),
            r#"{"code":"busy"}"#
        );
        assert_eq!(
            serde_json::to_string(&FilePickerError::RequiresForeground).unwrap(),
            r#"{"code":"requires_foreground"}"#
        );
        assert_eq!(
            serde_json::to_string(&FilePickerError::Unavailable).unwrap(),
            r#"{"code":"unavailable"}"#
        );
        assert_eq!(
            serde_json::to_string(&FilePickerError::InvalidPath).unwrap(),
            r#"{"code":"invalid_path"}"#
        );
        assert_eq!(
            serde_json::to_string(&FilePickerError::Failed).unwrap(),
            r#"{"code":"failed"}"#
        );
    }

    #[test]
    fn filter_def_ext_and_buffer_contract() {
        let filter = build_filter_wide();
        assert!(
            filter.len() >= 4,
            "filter must contain label, pattern, and double NUL"
        );
        assert_eq!(&filter[filter.len() - 2..], &[0, 0]);
        let parts: Vec<String> = filter[..filter.len() - 2]
            .split(|&u| u == 0)
            .map(|s| String::from_utf16(s).expect("valid utf-16"))
            .collect();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[1], "*.json");

        let def_ext = build_default_ext_wide();
        assert_eq!(def_ext, "json\0".encode_utf16().collect::<Vec<u16>>());

        let empty_buf = init_file_buffer(None);
        assert_eq!(empty_buf.len(), FILE_PATH_BUFFER_LEN);
        assert_eq!(empty_buf[0], 0);

        let named_buf = init_file_buffer(Some("tktermial-hosts-2026-12-21.json"));
        assert_eq!(named_buf.len(), FILE_PATH_BUFFER_LEN);
        assert_eq!(
            decode_wide_path(&named_buf).unwrap(),
            "tktermial-hosts-2026-12-21.json"
        );

        // 超长建议名（含 4 字节 UTF-8 / UTF-16 代理对 emoji）必须安全截断且不拆代理对、保留 NUL。
        let huge = "😀".repeat(FILE_PATH_BUFFER_LEN);
        let huge_buf = init_file_buffer(Some(&huge));
        assert_eq!(huge_buf.len(), FILE_PATH_BUFFER_LEN);
        assert_eq!(huge_buf[FILE_PATH_BUFFER_LEN - 1], 0);
        let decoded = decode_wide_path(&huge_buf).expect("truncated surrogate pair must stay valid");
        assert!(decoded.encode_utf16().count() < FILE_PATH_BUFFER_LEN);
        assert_eq!(decoded.encode_utf16().count() % 2, 0);

        #[cfg(windows)]
        {
            use windows_sys::Win32::UI::Controls::Dialogs::{
                OFN_ALLOWMULTISELECT, OFN_EXPLORER, OFN_FILEMUSTEXIST, OFN_NOCHANGEDIR,
                OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST,
            };
            assert_eq!(
                win32::OPEN_DIALOG_FLAGS,
                OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_PATHMUSTEXIST | OFN_FILEMUSTEXIST
            );
            assert_eq!(win32::OPEN_DIALOG_FLAGS & OFN_ALLOWMULTISELECT, 0);
            assert_eq!(
                win32::SAVE_DIALOG_FLAGS,
                OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_PATHMUSTEXIST | OFN_OVERWRITEPROMPT
            );
            assert_eq!(win32::SAVE_DIALOG_FLAGS & OFN_ALLOWMULTISELECT, 0);
        }
    }

    #[test]
    fn log_picker_filter_and_flags_exclude_overwrite_prompt() {
        let filter = build_filter_wide_for(LOG_FILTER_SPEC);
        assert_eq!(&filter[filter.len() - 2..], &[0, 0]);
        let parts: Vec<String> = filter[..filter.len() - 2]
            .split(|&u| u == 0)
            .map(|s| String::from_utf16(s).expect("valid utf-16"))
            .collect();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[1], "*.log;*.txt");

        let def_ext = build_default_ext_wide_for(LOG_DEFAULT_EXT);
        assert_eq!(def_ext, "log\0".encode_utf16().collect::<Vec<u16>>());

        assert_eq!(sanitize_suggested_log_name(None), "session.log");
        assert_eq!(sanitize_suggested_log_name(Some("prod.log")), "prod.log");
        assert_eq!(
            sanitize_suggested_log_name(Some("prod.raw.log")),
            "prod.raw.log"
        );
        assert_eq!(sanitize_suggested_log_name(Some("prod.txt")), "prod.txt");
        assert_eq!(sanitize_suggested_log_name(Some("prod")), "prod.log");
        assert_eq!(sanitize_suggested_log_name(Some("CON.log")), "session.log");
        assert_eq!(
            sanitize_suggested_log_name(Some("../evil.log")),
            "session.log"
        );
        assert_eq!(
            sanitize_suggested_log_name(Some("a:ads.log")),
            "session.log"
        );

        #[cfg(windows)]
        {
            use windows_sys::Win32::UI::Controls::Dialogs::{
                OFN_ALLOWMULTISELECT, OFN_EXPLORER, OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT,
                OFN_PATHMUSTEXIST,
            };
            assert_eq!(
                win32::SAVE_LOG_DIALOG_FLAGS,
                OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_PATHMUSTEXIST
            );
            assert_eq!(win32::SAVE_LOG_DIALOG_FLAGS & OFN_OVERWRITEPROMPT, 0);
            assert_eq!(win32::SAVE_LOG_DIALOG_FLAGS & OFN_ALLOWMULTISELECT, 0);
        }
    }

    #[test]
    fn decode_wide_path_handles_normal_unicode_empty_missing_nul_and_surrogate() {
        // 正常与中文路径
        let cn = build_wide_z(r"D:\备份\主机列表.json");
        assert_eq!(decode_wide_path(&cn).unwrap(), r"D:\备份\主机列表.json");

        // 空串 / 仅空白
        assert_eq!(decode_wide_path(&[0, 0]), Err(FilePickerError::InvalidPath));
        let spaces = build_wide_z("   ");
        assert_eq!(
            decode_wide_path(&spaces),
            Err(FilePickerError::InvalidPath)
        );

        // 缺少 NUL 终止符
        let no_nul: Vec<u16> = "abc.json".encode_utf16().collect();
        assert_eq!(
            decode_wide_path(&no_nul),
            Err(FilePickerError::InvalidPath)
        );

        // 未配对 UTF-16 代理项
        let bad_surrogate = [b'a' as u16, 0xD800, b'.' as u16, 0];
        assert_eq!(
            decode_wide_path(&bad_surrogate),
            Err(FilePickerError::InvalidPath)
        );

        // 含危险控制/Bidi 字符的路径必须拒绝
        let bidi_path = build_wide_z("D:\\a\u{202E}b.json");
        assert_eq!(
            decode_wide_path(&bidi_path),
            Err(FilePickerError::InvalidPath)
        );
        let ctrl_path = build_wide_z("D:\\a\u{000A}b.json");
        assert_eq!(
            decode_wide_path(&ctrl_path),
            Err(FilePickerError::InvalidPath)
        );
    }

    #[test]
    fn map_comm_dlg_result_cancel_vs_error_vs_ok() {
        let valid = build_wide_z(r"C:\tmp\hosts.json");
        assert_eq!(
            map_comm_dlg_result(1, 0, &valid),
            Ok(Some(String::from(r"C:\tmp\hosts.json")))
        );
        // CommDlgExtendedError == 0 → 用户取消（Ok(None)，静默）
        assert_eq!(map_comm_dlg_result(0, 0, &[]), Ok(None));
        // CommDlgExtendedError != 0 → 失败（不泄露 OS 错误码）
        assert_eq!(
            map_comm_dlg_result(0, 0x3002, &[]),
            Err(FilePickerError::Failed)
        );
        // ok != 0 但缓冲为空 → InvalidPath
        assert_eq!(
            map_comm_dlg_result(1, 0, &[0]),
            Err(FilePickerError::InvalidPath)
        );
    }

    #[test]
    fn default_export_filename_and_sanitization_redact_unsafe_inputs() {
        assert_eq!(
            default_export_filename("2026-12-21"),
            "tktermial-hosts-2026-12-21.json"
        );
        // 闰年合法，非闰年 02-29 回退
        assert_eq!(
            default_export_filename("2024-02-29"),
            "tktermial-hosts-2024-02-29.json"
        );
        assert_eq!(default_export_filename("2026-02-29"), "tktermial-hosts.json");
        assert_eq!(default_export_filename("+026-01-01"), "tktermial-hosts.json");
        assert_eq!(default_export_filename("2026-+1-01"), "tktermial-hosts.json");
        assert_eq!(default_export_filename("2026-01-+1"), "tktermial-hosts.json");
        assert_eq!(
            default_export_filename("root@prod.internal"),
            "tktermial-hosts.json"
        );
        assert_eq!(
            default_export_filename("../secret"),
            "tktermial-hosts.json"
        );
        assert_eq!(default_export_filename(""), "tktermial-hosts.json");

        // sanitize_suggested_export_name
        assert_eq!(
            sanitize_suggested_export_name(Some("my-hosts")),
            "my-hosts.json"
        );
        assert_eq!(
            sanitize_suggested_export_name(Some("my-hosts.JSON")),
            "my-hosts.JSON"
        );
        // 多字节 UTF-8（CJK / emoji）不得触发字节切片 panic
        assert_eq!(sanitize_suggested_export_name(Some("备份")), "备份.json");
        assert_eq!(sanitize_suggested_export_name(Some("主机")), "主机.json");
        assert_eq!(
            sanitize_suggested_export_name(Some("主机列表")),
            "主机列表.json"
        );
        assert_eq!(
            sanitize_suggested_export_name(Some("主机.json")),
            "主机.json"
        );
        assert_eq!(sanitize_suggested_export_name(Some("导出")), "导出.json");
        assert_eq!(sanitize_suggested_export_name(Some("my😀")), "my😀.json");
        assert_eq!(
            sanitize_suggested_export_name(Some("my😀.json")),
            "my😀.json"
        );

        let fallback = default_export_filename(&today_ymd_utc());
        assert_eq!(sanitize_suggested_export_name(None), fallback);
        assert_eq!(sanitize_suggested_export_name(Some("")), fallback);
        assert_eq!(sanitize_suggested_export_name(Some(".json")), fallback);
        assert_eq!(sanitize_suggested_export_name(Some(".JSON")), fallback);
        assert_eq!(
            sanitize_suggested_export_name(Some(r"C:\evil\hosts.json")),
            fallback
        );
        assert_eq!(
            sanitize_suggested_export_name(Some("../hosts.json")),
            fallback
        );
        assert_eq!(
            sanitize_suggested_export_name(Some("hosts.json:ads")),
            fallback
        );
        assert_eq!(sanitize_suggested_export_name(Some("CON")), fallback);
        assert_eq!(sanitize_suggested_export_name(Some("nul.json")), fallback);
        assert_eq!(sanitize_suggested_export_name(Some("COM1.json")), fallback);
        assert_eq!(
            sanitize_suggested_export_name(Some("bad\u{202E}name.json")),
            fallback
        );
        assert_eq!(
            sanitize_suggested_export_name(Some(&"a".repeat(MAX_SUGGESTED_NAME_LEN + 1))),
            fallback
        );
    }

    #[test]
    fn unavailable_platform_and_zero_hwnd_are_rejected() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");

        let unavailable = FilePickerService::unavailable();
        assert_eq!(
            rt.block_on(unavailable.pick_import_file_async(0x1234)),
            Err(FilePickerError::Unavailable)
        );
        assert_eq!(
            rt.block_on(unavailable.pick_export_file_async(0x1234, String::from("hosts.json"))),
            Err(FilePickerError::Unavailable)
        );

        let fake = FakeFilePicker::with_handlers(
            |_| Ok(Some(String::from(r"C:\a.json"))),
            |_, _| Ok(Some(String::from(r"C:\b.json"))),
        );
        let svc = FilePickerService::new(fake);
        assert_eq!(
            rt.block_on(svc.pick_import_file_async(0)),
            Err(FilePickerError::Unavailable)
        );
        assert_eq!(
            rt.block_on(svc.pick_export_file_async(0, String::from("hosts.json"))),
            Err(FilePickerError::Unavailable)
        );

        // cancel via FakeFilePicker returns Ok(None)
        let cancel_fake = FakeFilePicker::with_handlers(|_| Ok(None), |_, _| Ok(None));
        let cancel_svc = FilePickerService::new(cancel_fake.clone());
        assert_eq!(rt.block_on(cancel_svc.pick_import_file_async(0x1234)), Ok(None));
        assert_eq!(
            rt.block_on(cancel_svc.pick_export_file_async(0x1234, String::from("C:\\bad\\path"))),
            Ok(None)
        );
        assert_eq!(
            cancel_fake.recorded_export_names(),
            vec![default_export_filename(&today_ymd_utc())]
        );
    }

    #[cfg(windows)]
    #[test]
    fn win32_live_window_preconditions_reject_invalid_hidden_iconic_and_foreign_fg() {
        assert_eq!(
            win32::check_live_window_preconditions(0, true, true, false, 0, 0, 0, 4242),
            Err(FilePickerError::Unavailable)
        );
        assert_eq!(
            win32::check_live_window_preconditions(0x1234, false, true, false, 0x1234, 0x1234, 4242, 4242),
            Err(FilePickerError::Unavailable)
        );
        assert_eq!(
            win32::check_live_window_preconditions(0x1234, true, false, false, 0x1234, 0x1234, 4242, 4242),
            Err(FilePickerError::RequiresForeground)
        );
        assert_eq!(
            win32::check_live_window_preconditions(0x1234, true, true, true, 0x1234, 0x1234, 4242, 4242),
            Err(FilePickerError::RequiresForeground)
        );
        assert_eq!(
            win32::check_live_window_preconditions(0x1234, true, true, false, 0x1234, 0x1234, 9999, 4242),
            Err(FilePickerError::RequiresForeground)
        );
        assert_eq!(
            win32::check_live_window_preconditions(0x1234, true, true, false, 0x9999, 0x9999, 4242, 4242),
            Err(FilePickerError::RequiresForeground)
        );
        assert_eq!(
            win32::check_live_window_preconditions(0x1234, true, true, false, 0x1234, 0x1234, 4242, 4242),
            Ok(0x1234)
        );
        assert_eq!(
            win32::check_live_window_preconditions(0x1234, true, true, false, 0x5678, 0x1234, 4242, 4242),
            Ok(0x1234)
        );
    }

    #[test]
    fn single_flight_rejects_concurrent_and_resets_after_normal_and_panic_unwind() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("build multi-thread runtime");

        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let release_rx = std::sync::Mutex::new(Some(release_rx));

        let fake = FakeFilePicker::with_handlers(
            move |_| {
                if let Some(rx) = release_rx.lock().unwrap().take() {
                    let _ = entered_tx.send(());
                    rx.recv_timeout(std::time::Duration::from_secs(5))
                        .expect("release first picker");
                }
                Ok(Some(String::from(r"C:\ok.json")))
            },
            |_, _| Ok(None),
        );
        let svc = Arc::new(FilePickerService::new(fake));

        rt.block_on(async {
            let svc1 = Arc::clone(&svc);
            let h1 = tokio::spawn(async move { svc1.pick_import_file_async(0x1234).await });

            entered_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .expect("first picker must enter backend");

            let concurrent_import = svc.pick_import_file_async(0x1234).await;
            assert_eq!(concurrent_import, Err(FilePickerError::Busy));
            let concurrent_export = svc
                .pick_export_file_async(0x1234, String::from("hosts.json"))
                .await;
            assert_eq!(concurrent_export, Err(FilePickerError::Busy));

            release_tx.send(()).expect("release first picker");
            assert_eq!(
                h1.await.unwrap(),
                Ok(Some(String::from(r"C:\ok.json")))
            );

            // 正常结束后复位，后续可继续调用
            assert_eq!(
                svc.pick_import_file_async(0x1234).await,
                Ok(Some(String::from(r"C:\ok.json")))
            );
        });

        // panic unwind 复位验证
        let panicking = FakeFilePicker::with_handlers(
            |_| panic!("simulated picker panic"),
            |_, _| panic!("simulated export panic"),
        );
        let panic_svc = FilePickerService::new(panicking);
        assert_eq!(
            rt.block_on(panic_svc.pick_import_file_async(0x1234)),
            Err(FilePickerError::Failed)
        );
        assert!(
            panic_svc.try_acquire().is_some(),
            "in_flight flag must reset after import panic unwind"
        );
        assert_eq!(
            rt.block_on(panic_svc.pick_export_file_async(0x1234, String::from("hosts.json"))),
            Err(FilePickerError::Failed)
        );
        assert!(
            panic_svc.try_acquire().is_some(),
            "in_flight flag must reset after export panic unwind"
        );
    }

    #[test]
    fn civil_from_days_matches_known_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(19_782), (2024, 2, 29));
        let ymd = today_ymd_utc();
        assert!(is_valid_ymd(&ymd), "today_ymd_utc must be valid: {ymd}");
    }
}
