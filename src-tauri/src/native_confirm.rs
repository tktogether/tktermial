//! 原生目标绑定确认（SEC-1 §10）：位于 WebView 之外的 Win32 `MessageBoxW`
//! 确认封装、无截断文本构造、单飞守卫、前台门禁与审计日志脱敏。
//!
//! 严格安全约束（D1/D6/F-1/F-2）：
//! - 仅限 3 类 host-owned 敏感操作：`Rebind`、`ConfirmLegacy`、`ConvertShared`；
//! - 严禁使用双按钮确认框，必须使用 `MB_YESNOCANCEL | MB_ICONWARNING |
//!   MB_DEFBUTTON2 | MB_APPLMODAL | MB_SETFOREGROUND`；
//! - 禁止对 `host`/`port`/`username` 做任何静默截断；含危险 Unicode 字符或
//!   超出 [`MAX_MESSAGE_BOX_UTF16`]（不含逐字符注记）时 fail closed 返回
//!   [`TargetConfirmationOutcome::TargetNotDisplayable`]；
//! - 必须提供有效 owner `HWND`（非 `0`）；绝不回退 `HWND = NULL`；
//! - 默认非 Windows 或未装配窗口句柄时恒返回 `Unavailable`。
//!
//! 声明边界（F-3）：在当前 `session_open(Local)` 可指定任意 shell 的前提下，
//! 本模块仅关闭 A0 攻击者经应用凭证/书签 IPC 改目标的数据流，不构成 A1 下的
//! 完整可信边界。

use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tk_core::credential_target::is_forbidden_target_char;
use tk_core::credentials::CredentialTarget;
use uuid::Uuid;

/// 凭证名称在原生确认框中的独立 UTF-16 码元上限（超限显式标省略，防止挤占目标）。
pub const MAX_CREDENTIAL_NAME_UTF16: usize = 128;

/// 原生确认对话框整段文本的 UTF-16 码元上限（不含逐字符注记仍超出则拒弹）。
pub const MAX_MESSAGE_BOX_UTF16: usize = 2048;

/// 原生确认对话框标题（纯 ASCII/固定中文，不含目标或秘密）。
pub const CONFIRMATION_DIALOG_TITLE: &str = "TKtermial 安全确认";

/// 触发原生目标确认的 3 类操作。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetConfirmationAction {
    Rebind,
    ConfirmLegacy,
    ConvertShared,
}

/// 原生目标确认请求（不含任何秘密）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TargetConfirmationRequest {
    pub action: TargetConfirmationAction,
    pub credential_id: Uuid,
    pub credential_name: String,
    pub owner_bookmark_id: Uuid,
    pub old_target: Option<CredentialTarget>,
    pub new_target: CredentialTarget,
}

/// 原生目标确认结果。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetConfirmationOutcome {
    Accepted,
    Rejected,
    Busy,
    Unavailable,
    RequiresForeground,
    TargetNotDisplayable,
}

/// 目标无法安全完整显示时的错误（F-1 fail closed）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TargetNotDisplayable;

impl fmt::Display for TargetNotDisplayable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("target cannot be safely displayed for confirmation")
    }
}

impl std::error::Error for TargetNotDisplayable {}

/// 原生确认后端抽象（生产为 Win32 `MessageBoxW`，测试可注入 `FakeConfirmation`）。
pub trait TargetConfirmation: Send + Sync {
    fn confirm(&self, request: &TargetConfirmationRequest) -> TargetConfirmationOutcome;
}

/// 单飞守卫：Drop 时复位 `in_flight`（即使后端 panic 也不永久卡在 `Busy`）。
struct InFlightGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

/// 进程内单飞原生确认服务。
pub struct ConfirmationService {
    backend: Arc<dyn TargetConfirmation>,
    in_flight: Arc<AtomicBool>,
}

impl ConfirmationService {
    pub fn new(backend: Arc<dyn TargetConfirmation>) -> Self {
        Self {
            backend,
            in_flight: Arc::new(AtomicBool::new(false)),
        }
    }

    /// 恒返回 `Unavailable` 的 fail-closed 默认服务（非 Windows / 未装配主窗 / 测试默认）。
    pub fn unavailable() -> Self {
        Self::new(Arc::new(UnavailableConfirmation))
    }

    /// 同步调用入口（单飞 + 拒弹不可显示目标）。
    pub fn confirm(&self, request: &TargetConfirmationRequest) -> TargetConfirmationOutcome {
        let Some(_guard) = self.try_acquire() else {
            return TargetConfirmationOutcome::Busy;
        };
        if build_confirmation_text(request).is_err() {
            return TargetConfirmationOutcome::TargetNotDisplayable;
        }
        self.backend.confirm(request)
    }

    /// 异步调用入口：在 `tauri::async_runtime::spawn_blocking` 中执行阻塞确认框，
    /// 并把单飞 RAII 守卫移入阻塞闭包，确保 future 取消时对话框未关闭前不会叠加。
    /// `JoinError`/panic 一律映射为 `Unavailable`（fail closed）。
    pub async fn confirm_async(
        &self,
        request: TargetConfirmationRequest,
    ) -> TargetConfirmationOutcome {
        let Some(guard) = self.try_acquire() else {
            return TargetConfirmationOutcome::Busy;
        };
        if build_confirmation_text(&request).is_err() {
            return TargetConfirmationOutcome::TargetNotDisplayable;
        }
        let backend = Arc::clone(&self.backend);
        match tauri::async_runtime::spawn_blocking(move || {
            let _guard = guard;
            backend.confirm(&request)
        })
        .await
        {
            Ok(outcome) => outcome,
            Err(err) => {
                log::warn!("native_confirm blocking task failed: {err}");
                TargetConfirmationOutcome::Unavailable
            }
        }
    }

    /// 当前是否有原生确认对话框（`MessageBoxW`）正在阻塞展示中。
    /// 用于本地应用锁空闲巡检暂缓自动锁屏（不阻断手动锁定）。
    pub fn is_in_flight(&self) -> bool {
        self.in_flight.load(Ordering::Acquire)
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

/// 始终返回 `Unavailable` 的平台兜底/测试默认实现。
pub struct UnavailableConfirmation;

impl TargetConfirmation for UnavailableConfirmation {
    fn confirm(&self, _request: &TargetConfirmationRequest) -> TargetConfirmationOutcome {
        TargetConfirmationOutcome::Unavailable
    }
}

/// 校验单个目标字段并拒绝禁用字符或空串（与 `core::credential_target` 共用字符集）。
fn target_is_displayable(target: &CredentialTarget) -> bool {
    if target.port == 0 {
        return false;
    }
    if target.host.trim().is_empty() || target.username.trim().is_empty() {
        return false;
    }
    if target.host.chars().any(is_forbidden_target_char)
        || target.username.chars().any(is_forbidden_target_char)
    {
        return false;
    }
    true
}

/// 清洗凭证名（控制/bidi/零宽/填充转 `\u{XXXX}`）并独立限 `MAX_CREDENTIAL_NAME_UTF16` UTF-16 码元。
fn sanitize_credential_name(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if is_forbidden_target_char(ch) {
            escaped.push_str(&format!("\\u{{{:04X}}}", ch as u32));
        } else {
            escaped.push(ch);
        }
    }
    let total_chars = escaped.chars().count();
    let mut kept = String::new();
    let mut utf16_used = 0usize;
    let mut kept_chars = 0usize;
    for ch in escaped.chars() {
        let len = ch.len_utf16();
        if utf16_used + len > MAX_CREDENTIAL_NAME_UTF16 {
            break;
        }
        kept.push(ch);
        utf16_used += len;
        kept_chars += 1;
    }
    let omitted = total_chars.saturating_sub(kept_chars);
    if omitted > 0 {
        kept.push_str(&format!("（已省略 {omitted} 字符）"));
    }
    kept
}

/// 收集非 ASCII 字符信息（同时覆盖 `host` 与 `username`，含旧+新目标）。
fn collect_non_ascii_chars(req: &TargetConfirmationRequest) -> Vec<char> {
    let mut out = Vec::new();
    let mut push_from = |s: &str| {
        for ch in s.chars() {
            if !ch.is_ascii() {
                out.push(ch);
            }
        }
    };
    if let Some(old) = &req.old_target {
        push_from(&old.host);
        push_from(&old.username);
    }
    push_from(&req.new_target.host);
    push_from(&req.new_target.username);
    out
}

/// 纯函数：构造无截断的原生确认文本（F-1 / I-1）。
///
/// - `host`/`port`/`username` 分字段独立成行且 100% 完整显示，严禁静默截断；
/// - 凭证名清洗并独立限 128 UTF-16 码元（超限显式标省略）；
/// - 危险字符或端口 `0` 立即返回 `Err(TargetNotDisplayable)`；
/// - 若任一目标的 `host`/`username` 含非 ASCII 字符，附加同形警示与逐字符码点注记；
///   若总 UTF-16 超过 `MAX_MESSAGE_BOX_UTF16`，丢弃逐字符注记、保留完整目标与汇总警示；
///   若不含逐字符注记仍超过 `MAX_MESSAGE_BOX_UTF16`，返回 `Err(TargetNotDisplayable)`。
pub fn build_confirmation_text(
    req: &TargetConfirmationRequest,
) -> Result<String, TargetNotDisplayable> {
    if let Some(old) = &req.old_target
        && !target_is_displayable(old)
    {
        return Err(TargetNotDisplayable);
    }
    if !target_is_displayable(&req.new_target) {
        return Err(TargetNotDisplayable);
    }

    let sanitized_name = sanitize_credential_name(&req.credential_name);

    let mut header = String::new();
    header.push_str(CONFIRMATION_DIALOG_TITLE);
    header.push_str("\n\n");
    header.push_str(&format!("凭证：{sanitized_name}\n"));
    if let Some(old) = &req.old_target {
        header.push_str("当前绑定目标：\n");
        header.push_str(&format!("  主机：{}\n", old.host));
        header.push_str(&format!("  端口：{}\n", old.port));
        header.push_str(&format!("  用户名：{}\n", old.username));
    }
    header.push_str("新目标：\n");
    header.push_str(&format!("  主机：{}\n", req.new_target.host));
    header.push_str(&format!("  端口：{}\n", req.new_target.port));
    header.push_str(&format!("  用户名：{}\n", req.new_target.username));

    let footer = match req.action {
        TargetConfirmationAction::Rebind => concat!(
            "\n确认后，保存的认证秘密将可用于新目标；旧目标将不再可用。\n",
            "目标变更不会自动信任新的 SSH 主机指纹，首次连接仍会按指纹流程确认。\n",
            "如果不是你本人修改该主机，请选择“否”或按 Esc 取消。",
        ),
        TargetConfirmationAction::ConfirmLegacy => concat!(
            "\n确认后该凭证的目标将固定为此主机。\n",
            "目标确认不会自动信任新的 SSH 主机指纹，首次连接仍会按指纹流程确认。\n",
            "如果不是你本人确认该主机，请选择“否”或按 Esc 取消。",
        ),
        TargetConfirmationAction::ConvertShared => concat!(
            "\n该共享凭证将转为仅此主机使用。\n",
            "确认后该凭证的目标将固定为此主机，其他主机将不能再使用该凭证。\n",
            "如果不是你本人执行此操作，请选择“否”或按 Esc 取消。",
        ),
    };

    let non_ascii = collect_non_ascii_chars(req);
    if non_ascii.is_empty() {
        let text = format!("{header}{footer}");
        if text.encode_utf16().count() <= MAX_MESSAGE_BOX_UTF16 {
            return Ok(text);
        }
        return Err(TargetNotDisplayable);
    }

    let count = non_ascii.len();
    let codepoints = non_ascii
        .iter()
        .map(|c| format!("U+{:04X}", *c as u32))
        .collect::<Vec<_>>()
        .join(" ");
    let with_annotations = format!(
        "{header}\n注意：主机名或用户名包含非 ASCII 字符（可能存在同形字符风险），请逐字核对。\n非 ASCII 字符码点（{count}）：{codepoints}\n{footer}"
    );
    if with_annotations.encode_utf16().count() <= MAX_MESSAGE_BOX_UTF16 {
        return Ok(with_annotations);
    }

    let with_summary_only = format!(
        "{header}\n注意：主机名或用户名包含非 ASCII 字符（可能存在同形字符风险）；含 {count} 个非 ASCII 字符，已省略逐字符码点注记，请逐字核对。\n{footer}"
    );
    if with_summary_only.encode_utf16().count() <= MAX_MESSAGE_BOX_UTF16 {
        return Ok(with_summary_only);
    }
    Err(TargetNotDisplayable)
}

/// 把文本编码为以 `\0` 结尾的 Win32 UTF-16 宽字符缓冲区。
pub fn format_message_box_wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// `MessageBoxW` 返回值 → [`TargetConfirmationOutcome`]（纯函数，F-2）。
///
/// - `IDYES` (6) → `Accepted`
/// - `IDNO` (7) / `IDCANCEL` (2，含取消按钮、Esc、关闭 ×) → `Rejected`
/// - `0`（API 失败）或其他任意值 → `Unavailable`（fail closed）
pub fn map_message_box_result(code: i32) -> TargetConfirmationOutcome {
    match code {
        6 => TargetConfirmationOutcome::Accepted,
        7 | 2 => TargetConfirmationOutcome::Rejected,
        _ => TargetConfirmationOutcome::Unavailable,
    }
}

/// 审计动作（SEC-1 §9.5，严禁写入目标/凭证名/秘密）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetBindingAuditAction {
    Create,
    Convert,
    Rebind,
    ConfirmLegacy,
}

impl TargetBindingAuditAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Convert => "convert",
            Self::Rebind => "rebind",
            Self::ConfirmLegacy => "confirm_legacy",
        }
    }
}

/// 审计结果（SEC-1 §9.5）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetBindingAuditResult {
    Ok,
    Denied,
    Cancelled,
    Failed,
    Stale,
    NotDisplayable,
}

impl TargetBindingAuditResult {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Denied => "denied",
            Self::Cancelled => "cancelled",
            Self::Failed => "failed",
            Self::Stale => "stale",
            Self::NotDisplayable => "not_displayable",
        }
    }
}

/// 格式化结构化脱敏 `target_binding` 审计日志行（不含 host/port/username/凭证名/秘密）。
pub fn format_target_binding_audit(
    action: TargetBindingAuditAction,
    result: TargetBindingAuditResult,
    credential_id: Uuid,
    owner: Uuid,
    target_changed: bool,
    at_unix_ms: u64,
) -> String {
    format!(
        "target_binding action={} result={} credential_id={credential_id} owner={owner} target_changed={target_changed} at_unix_ms={at_unix_ms}",
        action.as_str(),
        result.as_str()
    )
}

/// 输出 `target_binding` 审计日志（`log::info!`）。
pub fn log_target_binding_audit(
    action: TargetBindingAuditAction,
    result: TargetBindingAuditResult,
    credential_id: Uuid,
    owner: Uuid,
    target_changed: bool,
    at_unix_ms: u64,
) {
    log::info!(
        "{}",
        format_target_binding_audit(
            action,
            result,
            credential_id,
            owner,
            target_changed,
            at_unix_ms
        )
    );
}

/// Win32 原生确认生产实现（`MessageBoxW` + `MB_YESNOCANCEL`）。
///
/// 窗口可见性、最小化与实时前台校验均通过 Win32 API（`IsWindowVisible` /
/// `IsIconic` / `GetForegroundWindow` / `GetAncestor(GA_ROOTOWNER)` /
/// `GetWindowThreadProcessId` / `GetCurrentProcessId`）执行，
/// 避免 `tao::Window::is_focused()` 缓存状态在 WebView2 子窗口持有焦点时误判，
/// 并确保前台窗口与当前进程同 PID（纵深防御）；
/// 不持有裸指针，跨线程仅传递经非零校验的 `isize`。
#[cfg(windows)]
pub mod win32 {
    use super::*;
    use tauri::Manager;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GA_ROOTOWNER, GetAncestor, GetForegroundWindow, GetWindowThreadProcessId, IDCANCEL, IDNO,
        IDYES, IsIconic, IsWindowVisible, MB_APPLMODAL, MB_DEFBUTTON2, MB_ICONWARNING,
        MB_SETFOREGROUND, MB_YESNOCANCEL, MESSAGEBOX_STYLE, MessageBoxW,
    };

    /// 严格固定标志组合（F-2）：`MB_YESNOCANCEL`（禁用双按钮确认框），默认“否”。
    pub const CONFIRM_DIALOG_FLAGS: MESSAGEBOX_STYLE =
        MB_YESNOCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_APPLMODAL | MB_SETFOREGROUND;

    /// 将 Win32 `MessageBoxW` 返回值映射到确认结果（与跨平台常量保持一致）。
    pub fn map_win32_code(code: i32) -> TargetConfirmationOutcome {
        match code {
            IDYES => TargetConfirmationOutcome::Accepted,
            IDNO | IDCANCEL => TargetConfirmationOutcome::Rejected,
            _ => TargetConfirmationOutcome::Unavailable,
        }
    }

    /// 判断 OS 实时前台窗口句柄是否属于主窗本身或其附属/子窗口，且前台窗口与当前进程同 PID（纯函数）。
    pub fn is_owner_foreground(
        owner_hwnd: isize,
        fg_hwnd: isize,
        fg_root_owner: isize,
        fg_pid: u32,
        current_pid: u32,
    ) -> bool {
        owner_hwnd != 0
            && fg_hwnd != 0
            && fg_pid != 0
            && fg_pid == current_pid
            && (fg_hwnd == owner_hwnd || fg_root_owner == owner_hwnd)
    }

    /// 综合可见/非最小化、OS 实时前台句柄、同进程 PID 与 owner `HWND` 校验（纯函数）。
    pub fn check_live_window_preconditions(
        raw_hwnd: isize,
        is_window_visible: bool,
        is_iconic: bool,
        fg_hwnd: isize,
        fg_root_owner: isize,
        fg_pid: u32,
        current_pid: u32,
    ) -> Result<isize, TargetConfirmationOutcome> {
        if raw_hwnd == 0 {
            return Err(TargetConfirmationOutcome::Unavailable);
        }
        let is_visible = is_window_visible && !is_iconic;
        let is_fg = is_owner_foreground(raw_hwnd, fg_hwnd, fg_root_owner, fg_pid, current_pid);
        check_window_preconditions(is_visible, is_fg, raw_hwnd)
    }

    /// 前台门禁 + owner `HWND` 校验（纯函数，供 R21 单测）。
    pub fn check_window_preconditions(
        is_visible: bool,
        is_focused: bool,
        raw_hwnd: isize,
    ) -> Result<isize, TargetConfirmationOutcome> {
        if !(is_visible && is_focused) {
            return Err(TargetConfirmationOutcome::RequiresForeground);
        }
        if raw_hwnd == 0 {
            return Err(TargetConfirmationOutcome::Unavailable);
        }
        Ok(raw_hwnd)
    }

    /// Tauri 主窗口 Win32 `MessageBoxW` 确认后端。
    pub struct Win32MessageBoxConfirmation {
        app: tauri::AppHandle,
    }

    impl Win32MessageBoxConfirmation {
        pub fn new(app: tauri::AppHandle) -> Self {
            Self { app }
        }
    }

    impl TargetConfirmation for Win32MessageBoxConfirmation {
        fn confirm(&self, request: &TargetConfirmationRequest) -> TargetConfirmationOutcome {
            let text = match build_confirmation_text(request) {
                Ok(t) => t,
                Err(_) => return TargetConfirmationOutcome::TargetNotDisplayable,
            };
            let Some(main) = self.app.get_webview_window("main") else {
                return TargetConfirmationOutcome::Unavailable;
            };
            let raw_hwnd = main.hwnd().map(|h| h.0 as isize).unwrap_or(0);
            if raw_hwnd == 0 {
                return TargetConfirmationOutcome::Unavailable;
            }
            let owner = raw_hwnd as HWND;
            // SAFETY: owner 已确认非零，仅查询只读窗口可见/最小化/前台状态与进程 PID，不修改窗口状态。
            let (is_window_visible, is_iconic, fg_hwnd, fg_root_owner, fg_pid, current_pid) =
                unsafe {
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
                        visible,
                        iconic,
                        fg as isize,
                        root_owner,
                        pid,
                        GetCurrentProcessId(),
                    )
                };
            let owner_hwnd = match check_live_window_preconditions(
                raw_hwnd,
                is_window_visible,
                is_iconic,
                fg_hwnd,
                fg_root_owner,
                fg_pid,
                current_pid,
            ) {
                Ok(h) => h,
                Err(outcome) => return outcome,
            };
            let text_wide = format_message_box_wide(&text);
            let title_wide = format_message_box_wide(CONFIRMATION_DIALOG_TITLE);
            // SAFETY: text_wide 与 title_wide 均为以 NUL 结尾的 UTF-16 缓冲，生命周期覆盖整个调用；
            // owner_hwnd 已确认非零，绝不传 NULL。真实 GUI 模态/Esc/×/销毁竞态由 Task 6 W1–W8 实机验证。
            let code = unsafe {
                MessageBoxW(
                    owner_hwnd as HWND,
                    text_wide.as_ptr(),
                    title_wide.as_ptr(),
                    CONFIRM_DIALOG_FLAGS,
                )
            };
            map_win32_code(code)
        }
    }
}

#[cfg(windows)]
pub use win32::Win32MessageBoxConfirmation;

/// 可注入测试替身（记录每次请求、返回预设结果、或执行回调模拟 TOCTOU 并发修改）。
#[cfg(test)]
pub struct FakeConfirmation {
    requests: std::sync::Mutex<Vec<TargetConfirmationRequest>>,
    handler: Arc<dyn Fn(&TargetConfirmationRequest) -> TargetConfirmationOutcome + Send + Sync>,
}

#[cfg(test)]
impl FakeConfirmation {
    pub fn fixed(outcome: TargetConfirmationOutcome) -> Arc<Self> {
        Arc::new(Self {
            requests: std::sync::Mutex::new(Vec::new()),
            handler: Arc::new(move |_| outcome),
        })
    }

    pub fn with_handler<F>(handler: F) -> Arc<Self>
    where
        F: Fn(&TargetConfirmationRequest) -> TargetConfirmationOutcome + Send + Sync + 'static,
    {
        Arc::new(Self {
            requests: std::sync::Mutex::new(Vec::new()),
            handler: Arc::new(handler),
        })
    }

    pub fn requests(&self) -> Vec<TargetConfirmationRequest> {
        self.requests.lock().expect("fake requests poisoned").clone()
    }
}

#[cfg(test)]
impl TargetConfirmation for FakeConfirmation {
    fn confirm(&self, request: &TargetConfirmationRequest) -> TargetConfirmationOutcome {
        self.requests
            .lock()
            .expect("fake requests poisoned")
            .push(request.clone());
        (self.handler)(request)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(host: &str, port: u16, username: &str) -> CredentialTarget {
        CredentialTarget {
            host: String::from(host),
            port,
            username: String::from(username),
        }
    }

    fn base_request(
        action: TargetConfirmationAction,
        old_target: Option<CredentialTarget>,
        new_target: CredentialTarget,
    ) -> TargetConfirmationRequest {
        TargetConfirmationRequest {
            action,
            credential_id: Uuid::new_v4(),
            credential_name: String::from("prod-key"),
            owner_bookmark_id: Uuid::new_v4(),
            old_target,
            new_target,
        }
    }

    /// R31: 无截断、分字段换行、凭证名独立 128 UTF-16 省略、禁用字符拒弹、
    /// 非 ASCII 同形警示（host + username）、超 2048 丢注记保完整目标、
    /// 不含注记仍超 2048 拒弹、>=200 字符长前缀碰撞完整显示。
    #[test]
    fn r31_build_confirmation_text_all_boundaries() {
        // 1. 分字段独立成行，不拼单行 host:port/username。
        let req = base_request(
            TargetConfirmationAction::Rebind,
            Some(target("10.0.0.8", 22, "ops")),
            target("10.0.0.9", 2222, "admin"),
        );
        let text = build_confirmation_text(&req).expect("valid request builds text");
        assert!(text.contains("主机：10.0.0.8\n"));
        assert!(text.contains("端口：22\n"));
        assert!(text.contains("用户名：ops\n"));
        assert!(text.contains("主机：10.0.0.9\n"));
        assert!(text.contains("端口：2222\n"));
        assert!(text.contains("用户名：admin\n"));
        assert!(!text.contains("10.0.0.8:22/ops"));

        // 2. 宽字符缓冲结尾含 NUL。
        let wide = format_message_box_wide(&text);
        assert_eq!(wide.last().copied(), Some(0));
        assert_eq!(wide.len(), text.encode_utf16().count() + 1);

        // 3. 长前缀碰撞（>=200 字符相同前缀仅尾部不同）必须 100% 完整显示无省略。
        let prefix = "a".repeat(210);
        let old_host = format!("{prefix}-prod-a.example.com");
        let new_host = format!("{prefix}-evil-b.example.com");
        let req = base_request(
            TargetConfirmationAction::Rebind,
            Some(target(&old_host, 22, "root")),
            target(&new_host, 22, "root"),
        );
        let text = build_confirmation_text(&req).expect("long prefix fits inside 2048 UTF-16");
        assert!(text.contains(&old_host), "old host truncated");
        assert!(text.contains(&new_host), "new host truncated");
        assert!(!text.contains("..."));

        // 4. 超长凭证名独立限 128 UTF-16 并显式标注省略，且不挤占目标字段。
        let mut req = base_request(
            TargetConfirmationAction::ConfirmLegacy,
            None,
            target("10.0.0.42", 22, "deploy"),
        );
        req.credential_name = "N".repeat(200);
        let text = build_confirmation_text(&req).expect("long name truncated independently");
        assert!(text.contains("已省略 72 字符"), "got: {text}");
        assert!(text.contains("主机：10.0.0.42\n"));
        assert!(text.contains("用户名：deploy\n"));

        // 凭证名含危险字符应被转义为 \u{XXXX} 而不是拒弹或静默丢弃。
        req.credential_name = String::from("key\u{202E}name");
        let text = build_confirmation_text(&req).expect("bidi in name escaped");
        assert!(text.contains("\\u{202E}"), "got: {text}");
        assert!(!text.contains('\u{202E}'));

        // 5. 端口 0 与空 host/username 拒弹。
        let bad_port = base_request(
            TargetConfirmationAction::ConvertShared,
            None,
            target("10.0.0.8", 0, "ops"),
        );
        assert_eq!(build_confirmation_text(&bad_port), Err(TargetNotDisplayable));
        let empty_host = base_request(
            TargetConfirmationAction::ConvertShared,
            None,
            target("   ", 22, "ops"),
        );
        assert_eq!(build_confirmation_text(&empty_host), Err(TargetNotDisplayable));

        // 6. 控制/bidi/零宽/填充字符（含 U+034F、U+2061..=U+2064、U+3164、U+E0000..=U+E007F）拒弹。
        let forbidden = [
            '\u{0000}', '\u{000A}', '\u{001F}', '\u{007F}', '\u{0085}', '\u{009F}',
            '\u{061C}', '\u{200E}', '\u{200F}', '\u{202A}', '\u{202E}', '\u{2066}', '\u{2069}',
            '\u{00AD}', '\u{034F}', '\u{200B}', '\u{200C}', '\u{200D}', '\u{2060}', '\u{2061}',
            '\u{2062}', '\u{2063}', '\u{2064}', '\u{3164}', '\u{FEFF}', '\u{E0000}', '\u{E0041}',
            '\u{E007F}',
        ];
        for ch in forbidden {
            let r_new_host = base_request(
                TargetConfirmationAction::Rebind,
                Some(target("10.0.0.8", 22, "ops")),
                target(&format!("h{ch}ost"), 22, "ops"),
            );
            assert_eq!(
                build_confirmation_text(&r_new_host),
                Err(TargetNotDisplayable),
                "new host U+{:04X} must reject",
                ch as u32
            );
            let r_new_user = base_request(
                TargetConfirmationAction::Rebind,
                Some(target("10.0.0.8", 22, "ops")),
                target("10.0.0.9", 22, &format!("u{ch}ser")),
            );
            assert_eq!(
                build_confirmation_text(&r_new_user),
                Err(TargetNotDisplayable),
                "new username U+{:04X} must reject",
                ch as u32
            );
            let r_old_host = base_request(
                TargetConfirmationAction::Rebind,
                Some(target(&format!("old{ch}host"), 22, "ops")),
                target("10.0.0.9", 22, "ops"),
            );
            assert_eq!(
                build_confirmation_text(&r_old_host),
                Err(TargetNotDisplayable),
                "old host U+{:04X} must reject",
                ch as u32
            );
        }

        // 7. 非 ASCII 同形警示覆盖 host 与 username（含西里尔字符），短目标带逐字符码点注记。
        let homograph_user = base_request(
            TargetConfirmationAction::Rebind,
            Some(target("10.0.0.8", 22, "root")),
            target("10.0.0.8", 22, "r\u{043E}\u{043E}t"),
        );
        let text = build_confirmation_text(&homograph_user).expect("homograph warns");
        assert!(text.contains("非 ASCII"), "missing homograph warning: {text}");
        assert!(text.contains("U+043E"), "missing codepoint annotation: {text}");

        let homograph_host = base_request(
            TargetConfirmationAction::Rebind,
            Some(target("example.com", 22, "ops")),
            target("\u{0435}xample.com", 22, "ops"),
        );
        let text = build_confirmation_text(&homograph_host).expect("homograph host warns");
        assert!(text.contains("非 ASCII"), "missing homograph warning: {text}");
        assert!(text.contains("U+0435"), "missing codepoint annotation: {text}");

        // 8. 码点注记导致总 UTF-16 > 2048：丢弃逐字符注记，保留 100% 完整目标 + 汇总警示。
        let non_ascii_host = "\u{0430}".repeat(250);
        let non_ascii_user = "\u{0435}".repeat(250);
        let req = base_request(
            TargetConfirmationAction::Rebind,
            Some(target(&non_ascii_host, 22, &non_ascii_user)),
            target(&non_ascii_host, 2222, &non_ascii_user),
        );
        let text = build_confirmation_text(&req).expect("fallback keeps full targets");
        assert!(text.encode_utf16().count() <= MAX_MESSAGE_BOX_UTF16);
        assert!(text.contains(&non_ascii_host), "full non-ascii host preserved");
        assert!(text.contains(&non_ascii_user), "full non-ascii user preserved");
        assert!(text.contains("已省略逐字符码点注记"), "got: {text}");
        assert!(!text.contains("U+0430"), "per-char annotations must be dropped");

        // 9. 不含逐字符注记仍 > 2048：拒弹 TargetNotDisplayable。
        let giant_host = "x".repeat(900);
        let giant_user = "y".repeat(900);
        let req = base_request(
            TargetConfirmationAction::Rebind,
            Some(target(&giant_host, 22, &giant_user)),
            target(&giant_host, 22, &giant_user),
        );
        assert_eq!(build_confirmation_text(&req), Err(TargetNotDisplayable));
    }

    /// R20: 并发两次确认 → 第二次返回 Busy，不叠加，完成后复位可继续。
    #[test]
    fn r20_confirmation_service_single_flight() {
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let release_rx = std::sync::Mutex::new(Some(release_rx));
        let fake = FakeConfirmation::with_handler(move |_| {
            let rx = release_rx.lock().expect("release_rx poisoned").take();
            if let Some(rx) = rx {
                let _ = entered_tx.send(());
                rx.recv_timeout(std::time::Duration::from_secs(5))
                    .expect("first confirm must be released");
            }
            TargetConfirmationOutcome::Accepted
        });
        let service = Arc::new(ConfirmationService::new(fake.clone()));
        let req = base_request(
            TargetConfirmationAction::Rebind,
            Some(target("10.0.0.8", 22, "ops")),
            target("10.0.0.9", 22, "ops"),
        );

        let svc1 = Arc::clone(&service);
        let req1 = req.clone();
        let t1 = std::thread::spawn(move || svc1.confirm(&req1));

        entered_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("first confirm must enter backend");
        let second = service.confirm(&req);
        assert_eq!(second, TargetConfirmationOutcome::Busy);
        release_tx.send(()).expect("release first confirm");

        assert_eq!(t1.join().unwrap(), TargetConfirmationOutcome::Accepted);
        assert_eq!(fake.requests().len(), 1, "busy call must not invoke backend");

        // 结束后复位，第三次可正常执行。
        let after = service.confirm(&req);
        assert_eq!(after, TargetConfirmationOutcome::Accepted);
        assert_eq!(fake.requests().len(), 2);

        // M-T3-2: confirm_async 后端 panic → JoinError 映射为 Unavailable 且 in_flight 复位。
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");
        let panicking = FakeConfirmation::with_handler(|_| panic!("simulated dialog panic"));
        let panic_service = ConfirmationService::new(panicking);
        let outcome = rt.block_on(panic_service.confirm_async(req.clone()));
        assert_eq!(outcome, TargetConfirmationOutcome::Unavailable);
        assert!(
            panic_service.try_acquire().is_some(),
            "in_flight flag must reset after blocking task panic"
        );
    }

    /// R21: 前台门禁、无有效 owner HWND、MB_YESNOCANCEL 返回值映射。
    #[test]
    fn r21_foreground_hwnd_and_messagebox_result_mapping() {
        assert_eq!(map_message_box_result(6), TargetConfirmationOutcome::Accepted); // IDYES
        assert_eq!(map_message_box_result(7), TargetConfirmationOutcome::Rejected); // IDNO
        assert_eq!(map_message_box_result(2), TargetConfirmationOutcome::Rejected); // IDCANCEL
        assert_eq!(map_message_box_result(0), TargetConfirmationOutcome::Unavailable);
        assert_eq!(map_message_box_result(99), TargetConfirmationOutcome::Unavailable);

        #[cfg(windows)]
        {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                IDCANCEL, IDNO, IDYES, MB_APPLMODAL, MB_DEFBUTTON2, MB_ICONWARNING,
                MB_SETFOREGROUND, MB_YESNOCANCEL,
            };
            assert_eq!(
                win32::CONFIRM_DIALOG_FLAGS,
                MB_YESNOCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_APPLMODAL | MB_SETFOREGROUND
            );
            assert_eq!(win32::map_win32_code(IDYES), TargetConfirmationOutcome::Accepted);
            assert_eq!(win32::map_win32_code(IDNO), TargetConfirmationOutcome::Rejected);
            assert_eq!(win32::map_win32_code(IDCANCEL), TargetConfirmationOutcome::Rejected);
            assert_eq!(win32::map_win32_code(0), TargetConfirmationOutcome::Unavailable);
            assert_eq!(win32::map_win32_code(-1), TargetConfirmationOutcome::Unavailable);

            assert_eq!(
                win32::check_window_preconditions(false, true, 0x1234),
                Err(TargetConfirmationOutcome::RequiresForeground)
            );
            assert_eq!(
                win32::check_window_preconditions(true, false, 0x1234),
                Err(TargetConfirmationOutcome::RequiresForeground)
            );
            assert_eq!(
                win32::check_window_preconditions(true, true, 0),
                Err(TargetConfirmationOutcome::Unavailable)
            );
            assert_eq!(
                win32::check_window_preconditions(true, true, 0x1234),
                Ok(0x1234)
            );

            // OS 实时前台句柄与同进程 PID 判定（规避 tao::Window::is_focused() 缓存失真与跨进程伪造 owner）。
            assert!(win32::is_owner_foreground(0x1234, 0x1234, 0x1234, 4242, 4242)); // 同句柄同进程
            assert!(win32::is_owner_foreground(0x1234, 0x5678, 0x1234, 4242, 4242)); // 子/附属窗口同进程
            assert!(!win32::is_owner_foreground(0x1234, 0x1234, 0x1234, 9999, 4242)); // 跨进程伪造 owner
            assert!(!win32::is_owner_foreground(0x1234, 0x5678, 0x1234, 9999, 4242)); // 跨进程伪造 root owner
            assert!(!win32::is_owner_foreground(0x1234, 0x1234, 0x1234, 0, 4242)); // 空前台 PID
            assert!(!win32::is_owner_foreground(0x1234, 0x9999, 0x9999, 4242, 4242)); // 其他窗口
            assert!(!win32::is_owner_foreground(0x1234, 0, 0, 0, 4242)); // 空前台句柄
            assert!(!win32::is_owner_foreground(0, 0, 0, 0, 4242)); // 空 owner 句柄

            assert_eq!(
                win32::check_live_window_preconditions(0, true, false, 0, 0, 0, 4242),
                Err(TargetConfirmationOutcome::Unavailable)
            );
            assert_eq!(
                win32::check_live_window_preconditions(
                    0x1234, false, false, 0x1234, 0x1234, 4242, 4242
                ),
                Err(TargetConfirmationOutcome::RequiresForeground)
            );
            assert_eq!(
                win32::check_live_window_preconditions(
                    0x1234, true, true, 0x1234, 0x1234, 4242, 4242
                ),
                Err(TargetConfirmationOutcome::RequiresForeground)
            );
            assert_eq!(
                win32::check_live_window_preconditions(
                    0x1234, true, false, 0x9999, 0x9999, 4242, 4242
                ),
                Err(TargetConfirmationOutcome::RequiresForeground)
            );
            assert_eq!(
                win32::check_live_window_preconditions(
                    0x1234, true, false, 0x1234, 0x1234, 9999, 4242
                ),
                Err(TargetConfirmationOutcome::RequiresForeground)
            );
            assert_eq!(
                win32::check_live_window_preconditions(
                    0x1234, true, false, 0x1234, 0x1234, 0, 4242
                ),
                Err(TargetConfirmationOutcome::RequiresForeground)
            );
            assert_eq!(
                win32::check_live_window_preconditions(0x1234, true, false, 0, 0, 0, 4242),
                Err(TargetConfirmationOutcome::RequiresForeground)
            );
            assert_eq!(
                win32::check_live_window_preconditions(
                    0x1234, true, false, 0x1234, 0x1234, 4242, 4242
                ),
                Ok(0x1234)
            );
            assert_eq!(
                win32::check_live_window_preconditions(
                    0x1234, true, false, 0x5678, 0x1234, 4242, 4242
                ),
                Ok(0x1234)
            );
        }
    }

    /// 审计日志脱敏测试：target_binding 审计行不含 host/port/username/凭证名/秘密。
    #[test]
    fn target_binding_audit_format_is_redacted() {
        let cred_id = Uuid::new_v4();
        let owner = Uuid::new_v4();
        let line = format_target_binding_audit(
            TargetBindingAuditAction::Rebind,
            TargetBindingAuditResult::Ok,
            cred_id,
            owner,
            true,
            1_790_000_000_123,
        );
        assert_eq!(
            line,
            format!(
                "target_binding action=rebind result=ok credential_id={cred_id} owner={owner} target_changed=true at_unix_ms=1790000000123"
            )
        );
        assert!(!line.contains("host="));
        assert!(!line.contains("port="));
        assert!(!line.contains("username="));
        assert!(!line.contains("name="));
        assert!(!line.contains("secret"));
    }
}
