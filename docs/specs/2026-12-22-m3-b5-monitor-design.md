# M3 B5（M3b-2）：SSH exec 监控面板细化设计文档

- 日期：2026-12-22（**Rev.2**：已闭环独立双门禁评审全部 1 项 Critical `C-1`、5 项 Important `I-1..I-5` 及 3 项 Minor `M-1..M-3`）
- 状态：已闭环评审意见，待 scoped re-review / 可进实施
- 批次定位：M3 **B5（M3b-2：SSH exec 监控面板）** — 见 [2026-11-28-m3-roadmap.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-28-m3-roadmap.md)、[2026-11-24-m3-m4-scope-review.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-24-m3-m4-scope-review.md)
- 实施计划：[2026-12-22-m3-b5-monitor.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b5-monitor.md)
- 约束声明：本文档仅做设计与计划冻结，不修改任何 `core/`、`src-tauri/`、`ui/` 源码，不执行 git 提交/暂存；**零新增第三方依赖**（`Cargo.toml`/`Cargo.lock`/`ui/package.json` 零改动），**监控数据纯内存瞬态、永不落盘、永不同步、永不导出**。

---

## 0. 关键架构决策（`D-MON-1..D-MON-5`）

| 编号 | 决策主题 | 最终方案 | 核心理由 |
|---|---|---|---|
| **D-MON-1** | 传输模型：推送 vs 受控轮询 | **前端 `setTimeout` 串行受控轮询 + 单一 IPC 命令 `monitor_sample(session_id)`**（零 `monitor://sample` 后台推送事件源）。 | ① 天然零后台泄漏：切 tab / 收起 / 最小化 / 锁屏 / 关闭页签 / 卸载即停，无需维护 `subscribe/unsubscribe` 引用计数与崩溃泄漏；② 天然零乱序与背压：上次 resolve/reject 后才排下次，单会话绝不堆积并发 `exec` 打爆 OpenSSH `MaxSessions`；③ M3 B4 锁屏联动最简且零事件泄漏面：纳入 `APP_LOCK_GATED_COMMANDS`（入口 + 返回前双 `ensure_unlocked()?`），**零新增 `app.emit` 源**，彻底消除锁屏瞬间的后台事件 TOCTOU；④ 仅增加 **1 个** IPC 命令（98 → 99，门禁 88 → 89），攻击面最小。详见 §2.1 完整对比。 |
| **D-MON-2** | SSH 采集通道与并发隔离 | 在 `core/src/ssh/mod.rs` 效仿 `SshTunnelClient` 新增轻量可 `Clone` 的 **`SshExecClient`**（直接持有 `Arc<Handle<SessionHandler>>`，编译期已断言 `Send + Sync`），走独立 `channel_open_session` + `exec`；**不持有 `ssh.session` 异步互斥锁**，绝不干扰交互式 PTY 或阻塞 `sftp()` / `disconnect()`。 | `core/src/ssh/mod.rs:358-361` 已保证 `Handle<SessionHandler>: Send + Sync`；独立 `exec` 通道无回显、不污染终端缓冲、不依赖用户 shell 提示符或环境变量。超时与超限分支均主动执行短超时 `channel.close().await`，绝不泄漏远端通道槽位（`I-1`）。 |
| **D-MON-3** | 只读静态合并命令与安全边界 | Linux 主路径**真单行分号 POSIX 合并只读静态 `exec` 命令**（无 `\` 续行、零用户输入拼接）；`df` 段带 **`timeout 2` / `-kPl` 本地文件系统降级**防 stale NFS/CIFS/FUSE 挂死拖垮整帧（`C-1`）；单次采集总截止时间 **5s**；分配前检查有界上限 **stdout ≤ 256 KiB、stderr ≤ 16 KiB**；全部远端返回文本**直接复用 `crate::ssh::sanitize_kbd_text`**（`I-2`）。 | 单次合并采样把每轮 RTT 与 `MaxSessions` 占用压到 1 条通道/1 次往返；防挂死、防大包预分配与复用经审清洗器保证健壮性与安全性。 |
| **D-MON-4** | 差值基准、反溢出与诚实降级 | 后端 `MonitorService` 按 `SessionId` 维护**纯内存上一帧原始计数**（使用本地单调时钟 `std::time::Instant`，绝不信任远端/前端壁钟）；首次采样、重连后（新 `SessionId`）、休眠/锁屏/暂停超窗（`dt > 60s`）、过短间隔（`dt < 200ms`）或 CPU 计数器回绕时置 `baselinePending: true`；网络单网卡回绕或网卡集变化**仅置 `network: null` + `netBaselineReason`（不连坐 CPU）**（`I-3`）。非 Linux、拒绝 `exec`、超时、断开、输出超限、解析失败均返回唯一归属的结构化状态。 | 规避首帧 0% 误导、NTP 时钟跳变尖峰、计数器回绕溢出、长暂停均值失真、CPU/网络相互连坐及跨平台静默报错。 |
| **D-MON-5** | 面板入口、快捷键与零依赖可视化 | 复用现有 [SftpPanel.tsx](file:///e:/Projects/TKtermial/ui/src/features/sftp/SftpPanel.tsx) WAI-ARIA `tablist`/`tabpanel`，新增第 3 个 tab **「监控」**（与「文件」「隧道」同级）；快捷键 **`Ctrl+Shift+M`**（全局确认零冲突，在 `SftpPanel.tsx` 与 `TerminalView.tsx` 双拦截，严格保留纯 `Ctrl+M` CR）；图表采用**纯内联响应式 SVG + `tokens.css` CSS 变量**（深浅主题自适应、零硬编码色值、无 `backdrop-filter`，状态文字统一 `--green-text`），零新增前端依赖。 | 与现有右侧栏心智模型一致，无新窗口或冗余布局；SVG 曲线轻量化、可直接走 `tokens.css` 语义色并适配 `1024×680` 与 `280px` 最小侧栏宽度（含隧道 badge）。 |

---

## 1. 目标、非目标与已核验代码基线

### 1.1 目标
1. 为已建立的 SSH 会话提供轻量、只读、无侵入的实时系统监控面板（CPU 使用率/分项、内存与 Swap、系统负载、磁盘挂载使用率、网络 RX/TX 速率）。
2. 在慢链路、stale NFS 挂死、受限 shell、`MaxSessions` 耗尽、非 Linux 主机、断线重连及系统休眠场景下诚实降级与自动恢复，不阻塞交互式终端、SFTP 或端口转发。
3. 与 M3 B4 本地应用锁 100% 联动：锁定时停采、拒绝 IPC、隐藏敏感指标并清理在途结果（含 `clearEpoch` 防竞态）；解锁后若面板仍可见自动重建基准并恢复。
4. 零新增第三方依赖，零落盘持久化，零跨端同步/导出。

### 1.2 非目标（Expected-but-Missing 明确排除）
- **不做** 历史监控数据持久化、导出 CSV/JSON、告警通知或跨端同步（[2026-11-24-m3-m4-scope-review.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-24-m3-m4-scope-review.md) §5 第 5 条明确排除）。
- **不做** 远端进程列表、`kill`、服务启停、自定义监控脚本或用户输入拼接命令（违背只读无侵入与防注入红线）。
- **不做** 远端 Agent 注入/上传二进制采集器。
- **不做** macOS / FreeBSD / Windows OpenSSH 远端完整指标解析（首版仅主路径支持 Linux `/proc` + `df -kP`，非 Linux 返回清晰 `unsupported_os` 诚实降级，后续按需增量扩展）。
- **不做** 本地 PTY 会话的本机监控（与现有「文件」「隧道」本地禁用语义一致）。
- **不做** 独立弹出窗口（`SftpPopout` 仍专注双栏文件传输，不承载监控）。

### 1.3 已核验的代码与依赖基线

| 文件 / 证据 | 已核验事实 | 对本设计的约束 |
|---|---|---|
| [core/Cargo.toml](file:///e:/Projects/TKtermial/core/Cargo.toml) & [ui/package.json](file:///e:/Projects/TKtermial/ui/package.json) | `core`（lib 名 **`tk_core`**）已有 `tokio`、`serde`、`serde_json`、`thiserror`、`russh`；`ui` 已有 React 19、`zustand`、`lucide-react`、`i18next`、`vitest`。 | **零新增第三方依赖**，`Cargo.toml`/`Cargo.lock`/`ui/package.json` 零修改。 |
| [core/src/ssh/mod.rs](file:///e:/Projects/TKtermial/core/src/ssh/mod.rs) & [two_factor.rs](file:///e:/Projects/TKtermial/core/src/ssh/two_factor.rs) | `Handle<SessionHandler>` 已断言 `Send + Sync`（L358-361）；`SshTunnelClient`（L574-662）直接持 `Arc<Handle<SessionHandler>>`；`two_factor.rs:135` 已有并重导出 `pub fn sanitize_kbd_text(input: &str, max_chars: usize) -> String`（含 `strip_ansi_sequences` L203 与 `truncate_chars` L164）。 | 效仿 `SshTunnelClient` 新增 `SshExecClient`；文本清洗**直接复用 `crate::ssh::sanitize_kbd_text`**，严禁重造轮子（`I-2`）。 |
| [src-tauri/src/session.rs](file:///e:/Projects/TKtermial/src-tauri/src/session.rs) | `SshIo`（L757-765）持 `tunnel_client`；`SessionService::tunnel_client`（L971）无锁返回；`close`（L1029）/ `close_all`（L1061）管理会话销毁；重连分配新自增 `SessionId`（L1085）。 | `SshIo` 同步缓存 `exec_client`；新增 `SessionService::exec_client(id)`；新 `SessionId` 天然隔离重连基准。 |
| [src-tauri/src/lib.rs](file:///e:/Projects/TKtermial/src-tauri/src/lib.rs) | `generate_handler!` 当前注册 **98 项** IPC 命令（L79-207）。 | 新增 1 项 `commands::monitor_sample`（总计 **99 项**）。 |
| [src-tauri/src/app_lock.rs](file:///e:/Projects/TKtermial/src-tauri/src/app_lock.rs) | `APP_LOCK_ALLOWLIST`（10 项，L47）+ `APP_LOCK_GATED_COMMANDS`（88 项，L61）；静态测试 `static_handler_classification_covers_all_98_commands`（L1054）硬断言 `10 / 88 / 98`。 | 将 `"monitor_sample"` 加入 `APP_LOCK_GATED_COMMANDS`，同步更新测试断言为 `10 / 89 / 99`。 |
| [src-tauri/src/commands.rs](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs) | `AppState`（L634）含 `app_lock`、`tunnels`、`transfers`；`AppState::lock_vault_and_teardown` 在 **L888**；`spawn_emitter` 在 **L4520**、`SessionEvent::Closed` 在 **L4542**；静态测试 `static_source_audit_for_gates_upgrades_and_emit_suppression`（L18623）硬断言 `APP_LOCK_GATED_COMMANDS.len() == 88`。 | 精准接线 `Closed`（`monitor.clear_session(id)`）与 `lock_vault_and_teardown`（`monitor.clear_all()`）（`I-4`）；静态断言更新为 `89`；`monitor_sample` 入口与返回前双校验 `ensure_unlocked()?`。 |
| [ui/src/features/sftp/SftpPanel.tsx](file:///e:/Projects/TKtermial/ui/src/features/sftp/SftpPanel.tsx) | 现有 `mode: 'files' \| 'tunnels'`；全局快捷键在 **L165**（目前**尚无** `.app-lock-overlay` 守卫！）、`Escape` 在 **L167**、`Ctrl+Shift+F`/`U` 在 **L183/L193**、`handleTabKeyDown` 在 **L284**、收起按钮 `aria-label`/`title` 在 **L420/L425**、内容区分支在 **L434/L467**。 | 全部三模式同步改造，并补加 `.app-lock-overlay` 守卫（`I-4`/`I-5`）。 |
| [ui/src/features/terminal/TerminalView.tsx](file:///e:/Projects/TKtermial/ui/src/features/terminal/TerminalView.tsx) | `attachCustomKeyEventHandler`（L404-449）已拦截 `Ctrl+Shift+P`、`Ctrl+Shift+U`、`Ctrl+Shift+L`、`Ctrl+Tab`。 | 镜像拦截 `Ctrl+Shift+M`（`ctrlKey && shiftKey && !altKey && !metaKey && !isComposing`），防止误发 CR `0x0D` 或 `M`；保留纯 `Ctrl+M`。 |
| 全局快捷键检索（`ui/src/`） | `Ctrl+Shift+M` / `key === 'm'` 在 `ui/src/` 中 **0 命中**。 | 确认 **`Ctrl+Shift+M` 零冲突**，可安全冻结。 |
| [ui/src/styles/tokens.css](file:///e:/Projects/TKtermial/ui/src/styles/tokens.css) & [components.css](file:///e:/Projects/TKtermial/ui/src/styles/components.css) | 暗/浅双主题 key 集合完全一致；`.sftp-panel-header` 原 `padding: 0 4px 0 10px; gap: 8px`；`--green-text` 满足正文对比度 ≥4.5:1，`--green` 用于图形/填充。 | 零新增 token、零硬编码色值、零 `backdrop-filter`；状态文字统一 `--green-text`（`I-5`）。 |
| [ui/src/i18n/zh-CN.json](file:///e:/Projects/TKtermial/ui/src/i18n/zh-CN.json) | 唯一语言文件，已有 `sftp`、`tunnels`、`appLock` 命名空间。 | 新增顶层 `monitor` 命名空间，术语严格使用「主机」。 |

---

## 2. 传输模型裁定与生命周期设计（`D-MON-1`）

### 2.1 推送（`monitor://sample`）vs 前端受控轮询（`monitor_sample`）对比

| 维度 | 方案 A：后端推送（`monitor://sample`） | 方案 B：前端串行受控轮询（`monitor_sample`）✅ 推荐 |
|---|---|---|
| 后台泄漏风险 | 需维护 `session_id → (订阅计数, CancellationToken, JoinHandle)`；WebView 崩溃/热刷新/漏调 `unsubscribe` 易产生远端空采僵尸任务。 | **零泄漏**：定时器归 `MonitorPanel` 组件生命周期持有；卸载/切 tab/收起/最小化/锁屏立即 `clearTimeout`。 |
| 并发重叠与背压 | 需额外处理订阅切换与定时器滞后堆积。 | **天然串行**：`setTimeout` 仅在上一次 `monitor_sample` 完成后排期 + 后端每会话 `Semaphore(1).try_acquire()` 双保险。 |
| 乱序与跨会话串扰 | 需为事件载荷附加 `generation`/`revision` 防旧事件覆盖新会话。 | 前端递增 `reqSeqRef` + `activeSessionRef` + `useMonitorStore.clearEpoch` 三重核验（`I-4`）。 |
| M3 B4 应用锁联动 | 需额外改造 `locked_flag.load(Ordering::Acquire)` 事件停发与静态源码审计白名单，仍存在极短 emit TOCTOU 窗口。 | **最简 fail-closed**：直接注册进 `APP_LOCK_GATED_COMMANDS`；入口校验 + exec 返回前二次 `ensure_unlocked()?`；**零新增后台事件源**。 |
| IPC 往返开销 | 单向 emit（约 0.1ms）。 | 每 2s/5s/10s 多一次本地 invoke（<0.5ms），相对 SSH exec（20–300ms）可忽略。 |
| 多窗口复用需求 | 仅在多窗口同时展示同一会话监控时有优势。 | **当前无此需求**：`SftpPanel` 是页签级单实例，且 `SftpPopout` 不包含监控。 |

**裁定结论**：采用 **方案 B（前端 `setTimeout` 串行受控轮询 + 单一命令 `monitor_sample`）**。

### 2.2 采样调度与状态机规则

仅当以下条件**全部为真**时调度下一轮 `monitor_sample`：
1. 右侧面板展开（`open === true`）且处于「监控」页签（`effectiveMode === 'monitor'`）；
2. 当前活动 pane 为已建立的 SSH 会话（`phase === 'ready' && sessionId !== null`）；
3. 本地应用锁未锁定（`!appLocked`）；
4. 窗口/文档可见（`document.visibilityState === 'visible'`）；
5. 用户未手动暂停（`!paused`）。

任一条件变为假 → 立即 `clearTimeout`，并使 `reqSeqRef.current += 1`（丢弃所有在途返回）。
- **采样间隔**：可选 `2000ms`（默认）、`5000ms`、`10000ms`（纯内存，默认 `2s`，零 `localStorage` 写入）。
- **手动刷新**：暂停态下也可单次触发（在途时禁用防重叠）。
- **断线即停**：`pane.status === 'disconnected'` 或后端返回 `status: "disconnected"` 时立即停采，展示断开提示与「关闭分屏」入口（不显示陈旧数值冒充实时态）。
- **重连自动恢复**：重连分配新 `SessionId` 且面板仍可见时，自动重置错误状态并重建基准恢复轮询。
- **窗口切回可见 / 解锁恢复**：若 5 条件重新全部满足则立即采样；若 `dt > 60s`，后端自动重置基准并返回 `baselinePending: true`。

### 2.3 M3 B4 应用锁深度联动契约

1. **后端门禁**：`"monitor_sample"` 注册进 [app_lock.rs](file:///e:/Projects/TKtermial/src-tauri/src/app_lock.rs) 的 `APP_LOCK_GATED_COMMANDS`（88 → 89，总命令 98 → 99）。
2. **双点校验（防执行途中锁屏）**：
   - 入口：`state.ensure_unlocked()?;`（立即拒绝锁定态调用，绝不打开 SSH 通道）。
   - 返回前：exec 完成后再次 `state.ensure_unlocked()?;`；若执行期间发生锁定，丢弃结果并调用 `state.monitor.clear_session(session_id)`，返回 `Err(AppError::Locked)`，确保零指标/主机名回传前端。
3. **前端联动与 `clearEpoch` 防竞态（`I-4`）**：
   - `useMonitorStore` 维护单调递增 `clearEpoch: number`，每次 `clearAll()` 时自增（`clearEpoch += 1`）并清空 `historyBySession` / `latestBySession`；
   - 发起采样前快照 `epoch = useMonitorStore.getState().clearEpoch` 与 `seq = ++reqSeqRef.current`；
   - 响应返回后**仅当** `mountedRef.current && reqSeqRef.current === seq && activeSessionRef.current === targetSessionId && !useAppLockStore.getState().status?.locked && useMonitorStore.getState().clearEpoch === epoch` 时才允许写入 store，彻底封死在途晚到响应污染锁屏后空态的竞态！
   - 静默吞掉 `isAppLockedError(err)`（绝不弹错误提示，对齐 M3 B4 I3 规范）。
   - `SftpPanel.tsx:165` 全局快捷键（`Ctrl+Shift+F`/`U`/`M`）补加 `document.querySelector('.app-lock-overlay') !== null` 守卫（`I-4`）。
4. **静态护栏同步**：同步更新 `app_lock.rs:1054`（`10 / 89 / 99`）与 `commands.rs:18644`（`89`）的硬编码计数测试。

---

## 3. 安全只读采集与解析设计（`core/src/monitor.rs`）

### 3.1 `SshExecClient`（`core/src/ssh/mod.rs`，`I-1` 闭环）

```rust
/// 单次 exec 执行结果（已按字节上限有界截断）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_status: Option<u32>,
    pub exit_signal: Option<String>,
    pub stderr_truncated: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum ExecError {
    #[error("ssh session closed")]
    Closed,
    #[error("ssh exec request rejected: {0}")]
    Rejected(String),
    #[error("ssh exec timed out")]
    Timeout,
    #[error("ssh exec output limit exceeded")]
    OutputLimit,
    #[error("ssh exec failed: {0}")]
    Transport(String),
}
```

`SshExecClient::exec_bounded(&self, command: &str, timeout: Duration, max_stdout: usize, max_stderr: usize) -> Result<ExecOutput, ExecError>` **必须严格遵守以下实现契约**：
1. **统一总截止时间 `deadline = tokio::time::Instant::now() + timeout`（5s）**：覆盖 `channel_open_session()`、`channel.exec(true, command)` 请求与整个读取循环（严禁只在读取阶段计时导致握手/开通道永久悬挂！）。
2. **禁止直接把读循环包在 `tokio::time::timeout` 里导致 `channel` drop 泄漏远端通道槽位**：
   - 外层显式持有 `mut channel = ...`；
   - 定义异步辅助 `close_channel_best_effort(&mut channel)`：执行 `let _ = tokio::time::timeout(Duration::from_millis(500), channel.close()).await;`；
   - **打开通道映射**：`channel_open_session()` 若返回 `russh::Error::ChannelOpenFailure(reason)`（对齐 `russh 0.65.2`），映射为 `ExecError::Rejected(format!("channel open failed: {reason:?}"))`；若会话已关则映射 `ExecError::Closed`。
   - **读取循环**：使用 `tokio::select! { msg = channel.wait() => ..., _ = tokio::time::sleep_until(deadline) => { close_channel_best_effort(&mut channel).await; return Err(ExecError::Timeout); } }`；
3. **预分配前拦截（防恶性大包瞬间分配内存）**：
   - `ChannelMsg::Data { data }`：先检查 `if stdout.len().saturating_add(data.len()) > max_stdout { close_channel_best_effort(&mut channel).await; return Err(ExecError::OutputLimit); }`，**通过后**再 `stdout.extend_from_slice(&data)`；
   - `ChannelMsg::ExtendedData { data, ext: 1 }`：先检查 `let remain = max_stderr.saturating_sub(stderr.len());` 若 `data.len() > remain`，仅追加 `&data[..remain]` 并置 `stderr_truncated = true`（不抛错、不超界分配）。
4. **完整 `russh 0.65.2` `ChannelMsg` 分支**：
   - `ChannelMsg::Success`：标记 `exec_accepted = true`；
   - `ChannelMsg::Failure`：`close_channel_best_effort(&mut channel).await; return Err(ExecError::Rejected("exec request refused".into()));`
   - `ChannelMsg::WindowAdjusted { .. }`：忽略继续；
   - `ChannelMsg::OpenFailure(reason)`：`return Err(ExecError::Rejected(format!("channel open failure: {reason:?}")));`
   - `ChannelMsg::ExitStatus { exit_status }`：记录 `Some(exit_status)`（不立即退出，等 EOF/Close 收齐缓冲）；
   - `ChannelMsg::ExitSignal { signal_name, .. }`：记录 `exit_signal = Some(format!("{signal_name:?}"))`（经 `sanitize_kbd_text` 清洗）；
   - `ChannelMsg::Eof | ChannelMsg::Close | None`：结束循环；
   - 其他非预期消息：忽略。
5. **收尾唯一口径**：
   - 若退出循环时 `!exec_accepted && stdout.is_empty()`（未收到 `Success` 且无数据）：若会话已关闭返回 `ExecError::Closed`，否则返回 `ExecError::Rejected("exec closed without confirmation".into())`；
   - 若收到 `Success` 但 **`stdout` 为空**：`exec_bounded` 返回 `Ok(ExecOutput { stdout: Vec::new(), .. })`，由上层 `parse_probe_output` **统一分类为 `UnsupportedOs`**（`detail: "empty exec output"`）。
6. **常量**：
   - `MONITOR_EXEC_TIMEOUT = Duration::from_secs(5)`
   - `MONITOR_CLOSE_GRACE = Duration::from_millis(500)`
   - `MONITOR_MAX_STDOUT_BYTES = 256 * 1024`（256 KiB）
   - `MONITOR_MAX_STDERR_BYTES = 16 * 1024`（16 KiB）
   - `MONITOR_MAX_DELTA_WINDOW = Duration::from_secs(60)`
   - `MONITOR_MIN_DELTA_WINDOW = Duration::from_millis(200)`
   - `MONITOR_MAX_DISKS = 64`
   - `MONITOR_MAX_NET_IFACES = 32`
   - `MONITOR_MAX_HISTORY_POINTS = 60`

> **安全红线**：监控业务路径**只允许向 `exec_bounded` 传入编译期常量 `MONITOR_PROBE_COMMAND`**，严禁拼入任何用户输入或主机字段。

### 3.2 Linux 主路径真单行合并只读静态命令（`C-1` 闭环）

采用**真单行分号 POSIX `/bin/sh` 命令**（**无 `\` 续行**，兼容 Debian/Ubuntu/Alpine BusyBox/RHEL/CentOS）：

```sh
printf '__TKMON_V1_OS__\n'; uname -s 2>/dev/null || printf 'UNKNOWN\n'; printf '__TKMON_V1_STAT__\n'; [ -r /proc/stat ] && head -n 1 /proc/stat || true; printf '__TKMON_V1_MEM__\n'; [ -r /proc/meminfo ] && cat /proc/meminfo || true; printf '__TKMON_V1_LOAD__\n'; [ -r /proc/loadavg ] && cat /proc/loadavg || true; printf '__TKMON_V1_NET__\n'; [ -r /proc/net/dev ] && cat /proc/net/dev || true; printf '__TKMON_V1_DF__\n'; if command -v timeout >/dev/null 2>&1; then (LC_ALL=C timeout 2 df -kP -x tmpfs -x devtmpfs -x squashfs -x overlay -x aufs 2>/dev/null || LC_ALL=C timeout 2 df -kPl 2>/dev/null || printf '__TKMON_V1_DF_ERR__\n'); else (LC_ALL=C df -kPl 2>/dev/null || printf '__TKMON_V1_DF_ERR__\n'); fi | head -n 129; printf '__TKMON_V1_END__\n'
```

> **防 stale NFS/CIFS/FUSE 挂死设计（`C-1`）**：
> - 若远端存在 `timeout`（GNU coreutils 与大多数 BusyBox 均内置），先尝试 `timeout 2 df -kP -x ...`；失败/超时则回退 `timeout 2 df -kPl`（仅本地文件系统）；仍失败则输出独占行 `__TKMON_V1_DF_ERR__`。
> - 若远端无 `timeout`，直接执行 `df -kPl`（避开远程挂载点挂死！）；失败输出 `__TKMON_V1_DF_ERR__`。
> - 当 Rust 解析器在 `DF` 段检测到 `__TKMON_V1_DF_ERR__` 时，**仅置 `disks: []` 与 `diskUnavailable: true`，CPU / 内存 / Swap / 负载 / 网络照常正常返回与渲染！**
> - `head -n 129` 对输出行数硬封顶（表头 + 最多 128 行），叠加 Rust 侧 `256 KiB` 字节上限双重保护。

### 3.3 唯一结构化分类判定表（`C-1` 消除一切歧义）

分段标记必须**独占整行**（`line.trim_end_matches('\r') == MARKER`）。按下列严格优先级唯一归类：

| 优先级 | 条件 | 归类 `MonitorStatus` | 附加字段 |
|---|---|---|---|
| 1 | `exec` 返回 `ExecError::Closed` 或会话已移除 | `disconnected` | — |
| 2 | `exec` 返回 `ExecError::Rejected`（`OpenFailure` / `ChannelMsg::Failure` / 未确认关闭） | `exec_rejected` | `detail`（已清洗，≤160） |
| 3 | `exec` 返回 `ExecError::Timeout` | `timeout` | — |
| 4 | `exec` 返回 `ExecError::OutputLimit` | `output_limit` | — |
| 5 | `stdout` 为空（`exec` 成功但 0 字节） | `unsupported_os` | `detail: "empty exec output"` |
| 6 | **无** `__TKMON_V1_OS__` 独占行（如 Windows `cmd`/PowerShell 报错、受限 banner） | `unsupported_os` | `detail: "missing probe header"` |
| 7 | 有 `__TKMON_V1_OS__` 独占行，且其下首行经 `sanitize_kbd_text(32)` 清洗后非 `"Linux"` | `unsupported_os` | `osLabel`（已清洗，≤32） |
| 8 | `OS == "Linux"`，但缺失 `STAT`/`MEM`/`LOAD`/`NET`/`DF`/`END` 任一独占行标记（或顺序错乱） | `parse_error` | `detail`（缺失标记名） |
| 9 | `OS == "Linux"` 标记齐全，但 `/proc/stat` 首行无有效 `cpu` 记录或 `/proc/meminfo` 无有效 `MemTotal > 0` | `parse_error` | `detail`（具体字段） |
| 10 | 其余全部合法（允许 `DF` 段为 `__TKMON_V1_DF_ERR__` → `diskUnavailable: true`；允许 `/proc/loadavg` 或 `/proc/net/dev` 缺行降级为 `null`） | `ok` | 见 §4.2 |

### 3.4 指标解析、单调时钟差值与边界规则（`I-3` 闭环）

#### (1) CPU（`/proc/stat`）
- 逐行扫描，**精确匹配首个空白分隔 token `== "cpu"`**（**严禁** `starts_with("cpu")`，避免误匹配 `cpu0`/`cpu1`）；至少 4 个整数列（`user nice system idle [iowait irq softirq steal guest guest_nice]`）。
- 内核语义：`user` 与 `nice` 已包含 `guest` / `guest_nice`，不重复累加。
- 全部累加使用 `saturating_add`：
  - `user_nice = user.saturating_add(nice)`
  - `sys_all = system.saturating_add(irq).saturating_add(softirq).saturating_add(steal)`
  - `idle_total = idle.saturating_add(iowait)`
  - `total = user_nice.saturating_add(sys_all).saturating_add(idle_total)`
- 差值计算（全用 `checked_sub`）：
  - `d_total = curr.total.checked_sub(prev.total)`
  - `d_user = curr.user_nice.checked_sub(prev.user_nice)`
  - `d_sys = curr.sys_all.checked_sub(prev.sys_all)`
  - `d_iowait = curr.iowait.checked_sub(prev.iowait)`
  - `d_idle_total = curr.idle_total.checked_sub(prev.idle_total)`
  - 若任一 `checked_sub` 为 `None` → `baselinePending = true`、`baselineReason = "counter_wrap"`、`cpu = null`；
  - 若 `d_total == 0` → `baselinePending = true`、`baselineReason = "zero_delta"`、`cpu = null`；
  - **`d_busy = d_total.saturating_sub(d_idle_total)`**；
  - **口径注记**：`totalPct` **不含 `iowait`**（即 `userPct + sysPct ≈ totalPct`，`iowaitPct` 作为独立参考分量展示，四项均夹紧 `0.0..=100.0` 且拒绝 `NaN`/`Inf`）。

#### (2) 内存与 Swap（`/proc/meminfo`）
- 解析单位 `kB` 的条目（`checked_mul(1024)` 得字节）；`MemTotal > 0` 必需。
- `available = MemAvailable`；缺失时（老内核）回退 `MemFree + Buffers + Cached`（夹紧 `<= total`）。
- `used = total.saturating_sub(available)`；`usedPct = (used as f64 / total as f64 * 100.0).clamp(0.0, 100.0)`。
- `swapTotal = SwapTotal`、`swapFree = SwapFree`、`swapUsed = swapTotal.saturating_sub(swapFree)`。

#### (3) 系统负载（`/proc/loadavg`）
- 解析前 3 个有限非负浮点数：`load1`、`load5`、`load15`（缺失或非有限值时 `load = null`，不阻塞其余指标）。

#### (4) 磁盘挂载（`df -kP`，`C-1` + `I-3` 闭环）
- 若 `DF` 段含独占行 `__TKMON_V1_DF_ERR__` → `disks = []`、`diskUnavailable = true`，其余指标照常返回。
- 跳过表头行；POSIX `df -kP` **固定只有 6 列**（无 `fs_type` 列！）：`source blocks_1k used_1k avail_1k capacity mountpoint`。
- 严格校验：按空白切分前 5 个字段，剩余整段 `.trim()` 作 `mountPoint`；**校验第 5 列符合百分比格式**（长度 ≥ 2、以 `'%'` 结尾、前缀全 ASCII 数字且 `0..=100`），否则跳过该行（防止挂载点含换行拆行造成误解析！）；校验 `blocks_1k`/`used_1k`/`avail_1k` 为 `u64` 且 `blocks_1k > 0`（`checked_mul(1024)` 转字节）。
- **过滤规则（仅按第 1 列 `source` 与第 6 列 `mountPoint`）**：
  - 忽略 `source`（小写比较）等于 `tmpfs`、`devtmpfs`、`udev`、`overlay`、`squashfs`、`none`、`shm`、`cgmfs`、`nsfs`、`proc`、`sysfs`、`cgroup`、`cgroup2`、`debugfs`、`tracefs`、`securityfs`、`fusectl`、`mqueue`、`hugetlbfs`、`pstore`、`efivarfs`；
  - 忽略虚拟挂载点（**必须带 `/` 边界**，严禁误杀 `/devdata`、`/develop`、`/system`！）：
    - `mp == "/proc" || mp.starts_with("/proc/")`
    - `mp == "/sys" || mp.starts_with("/sys/")`
    - `mp == "/dev" || mp.starts_with("/dev/")`
    - `mp.starts_with("/run/user/")`
  - 同一 `mountPoint` 重复出现仅保留首条；硬上限 `MONITOR_MAX_DISKS = 64`。
- **预留块口径注记**：ext4 等文件系统默认保留约 5% 块给 `root`，故真实字节比 **`used_bytes / total_bytes`**（本面板唯一权威计算口径）会比 `df` 命令输出的 `Use%`（`used / (used + avail)`）低约 5 个百分点，属于正常文件系统语义，非计算错误。

#### (5) 网络速率（`/proc/net/dev`，`I-3` 闭环）
- 跳过前 2 行表头；每行使用 **`line.split_once(':')`**（**兼容冒号后无空格的 `eth0:12345` 格式**！）。
- 网卡名经 `sanitize_kbd_text(raw_name.trim(), 32)` 清洗；过滤 `lo` 及空名；冒号后空白分隔取至少 9 个整数（`fields[0]` = `rx_bytes`，`fields[8]` = `tx_bytes`）；上限 `MONITOR_MAX_NET_IFACES = 32`。
- **唯一收口契约（不连坐 CPU！）**：
  - 时间窗由整帧单调时钟 `dt = now.duration_since(prev.sampled_at)` 决定：若 `dt > 60s`（`window_expired`）或 `dt < 200ms`（`too_short`），则整帧重置基准，`cpu = null` 且 `network = null`。
  - 当 `dt` 合法（`200ms..=60s`）时，**CPU 与网络各自独立判定**：
    - 若网卡集合与上一帧不一致 → **仅**置 `network = null`、`netBaselineReason = Some("net_iface_changed")`，**CPU 指标照常输出**；
    - 若任意在列网卡发生 `checked_sub` 下溢（回绕） → **仅**置 `network = null`、`netBaselineReason = Some("counter_wrap")`，**CPU 指标照常输出**；
    - 否则按 `bytes / dt_secs` 聚合总 `rxBytesPerSec` / `txBytesPerSec`（`saturating_add`），并返回按总速率降序的前 4 个活跃网卡明细。

### 3.5 远端文本清洗（`I-2` 闭环）

**直接复用 [core/src/ssh/two_factor.rs:135](file:///e:/Projects/TKtermial/core/src/ssh/two_factor.rs#L135) 已有的 `crate::ssh::sanitize_kbd_text(input, max_chars)`**（内部已包含 `strip_ansi_sequences` 与 `truncate_chars`，零重复实现，彻底规避重演 B3 `0x9C` UTF-8 续字节误吞陷阱）：
- `osLabel`：`sanitize_kbd_text(raw, 32)`
- `mountPoint`：`sanitize_kbd_text(raw, 128)`
- `filesystem`：`sanitize_kbd_text(raw, 64)`
- `iface`：`sanitize_kbd_text(raw, 32)`
- `detail`：`sanitize_kbd_text(raw, 160)`

---

## 4. IPC 契约与结构化状态码

### 4.1 单一 IPC 命令

```rust
#[tauri::command]
pub async fn monitor_sample(
    session_id: SessionId,
    state: State<'_, AppState>,
) -> Result<MonitorSampleDto, AppError>
```

- 锁定时（入口或返回前二次校验）返回 `Err(AppError::Locked)`（线格式 `"app_locked"`）。
- 会话不存在或已关闭返回 `Ok(MonitorSampleDto::disconnected(session_id))`；非 SSH 本地会话返回 `Ok(MonitorSampleDto::unsupported_os(session_id, None, Some("local session")))`。

### 4.2 `MonitorSampleDto`（`#[serde(rename_all = "camelCase")]`）

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MonitorStatus {
    Ok,
    UnsupportedOs,
    ExecRejected,
    Timeout,
    Disconnected,
    OutputLimit,
    ParseError,
    Busy,
}
```

字段一览（全部 `camelCase`，零秘密、零主机名、零用户名）：
- `sessionId: number`
- `sampledAtMs: number`（仅内存，前端图表 X 轴用）
- `status: MonitorStatus`
- `baselinePending: boolean`（整帧/CPU 基准待建立）
- `baselineReason?: "initial" | "window_expired" | "too_short" | "counter_wrap" | "zero_delta"`
- `netBaselineReason?: "initial" | "window_expired" | "too_short" | "counter_wrap" | "net_iface_changed"`（网络独立差值原因；非空时 `network` 为 `null`，**不影响 `cpu` 展示**）
- `diskUnavailable: boolean`（`df` 超时/失败时为 `true`，`disks` 为 `[]`，**不影响其余指标**）
- `osLabel?: string`（≤ 32 chars）
- `detail?: string`（≤ 160 chars；UI 优先按 `status` 展示 `zh-CN.json` 文案，`detail` 仅进 `title`）
- `cpu?: { totalPct: number; userPct: number; sysPct: number; iowaitPct: number }`（注：`totalPct` 不含 `iowait`）
- `memory?: { totalBytes: number; usedBytes: number; availableBytes: number; usedPct: number; swapTotalBytes: number; swapUsedBytes: number }`
- `load?: { load1: number; load5: number; load15: number }`
- `disks: Array<{ mountPoint: string; filesystem: string; totalBytes: number; usedBytes: number; availBytes: number; usedPct: number }>`
- `network?: { rxBytesPerSec: number; txBytesPerSec: number; interfaces: Array<{ name: string; rxBytesPerSec: number; txBytesPerSec: number }> }`

---

## 5. UI / UX 设计与窄窗演算

### 5.1 入口与 WAI-ARIA 结构

复用 [SftpPanel.tsx](file:///e:/Projects/TKtermial/ui/src/features/sftp/SftpPanel.tsx)：
- **展开态 Tablist**：`文件` | `隧道` | `监控`（`role="tablist"`，`aria-label={t('tunnels.panelModeLabel')}`）。
  - 键盘导航：`ArrowLeft` / `ArrowRight` 三项循环并移动焦点；`Home` → `文件`；`End` → `监控`。
  - `mode === 'files'` 时保留「弹出大窗口」按钮；`tunnels`/`monitor` 模式隐藏弹出按钮。
  - `mode === 'monitor'` 支持 `Escape`（焦点在面板内且无子覆盖层时收起）。
- **折叠态窄条（`.sftp-panel.collapsed`，`32px` 宽）**：第 3 个图标按钮（`Activity` from `lucide-react`，`size={16} strokeWidth={1.5}`，`height: 44px`），`title` 为 `展开监控栏（Ctrl+Shift+M）`，仅非本机 pane 显示。
- **快捷键**：`Ctrl+Shift+M`（仅远程 SSH pane；`SftpPanel.tsx:165` 统一加 `.app-lock-overlay` 守卫，`TerminalView.tsx` 镜像拦截并保留纯 `Ctrl+M` CR）。

### 5.2 监控面板信息架构与色彩规范（`I-5` 闭环）

1. **工具条**：
   - 状态指示点（图形填充 `--green` / `--warn` / `--danger-text` / `--dim`）+ 状态文字（**统一使用 `--green-text`** / `--warn` / `--danger-text` / `--dim-strong`，确保深浅主题文字对比度均 ≥4.5:1！）。
   - 采样间隔选择器（`2s` / `5s` / `10s`）+ 暂停/恢复按钮 + 手动刷新按钮（在途禁用，最小高度 `32px`）。
2. **总览指标卡（2×2 响应式网格）**：CPU（含用户/系统/IO 等待注记，无基准时「等待基准差值」）、内存、负载（`1m/5m/15m`）、Swap（无 Swap 显示 `未启用`）。
3. **纯内联响应式 SVG 趋势图（最多 60 点环缓冲）**：
   - 图表 1：CPU %（`var(--accent)`）与内存 %（`var(--green)`）双折线，0–100% 固定 Y 轴，细网格 `var(--line)`；
   - 图表 2：网络 RX（`var(--green-text)`）与 TX（`var(--accent)`）双折线，动态 Y 轴（下限 `1 KiB/s`）；
   - 带 `role="img"` + 动态 `aria-label`；零硬编码 hex，零 `backdrop-filter`。
4. **磁盘挂载列表**：
   - `diskUnavailable === true` 时显示「磁盘信息暂不可用（可能存在无响应挂载）」，不影响其余卡片与曲线；
   - 正常列表进度条轨道 `var(--bg)` + `1px solid var(--line)`，填充色 `< 75%` → `var(--green)`，`75%–89%` → `var(--warn)`，`≥ 90%` → `var(--danger-text)`；
   - 文字使用 `used_bytes / total_bytes` 口径（`title` 可提示文件系统预留块可能导致与 `df` 略有差异）。
5. **异常与降级态 UI（零虚假 `0%`）**：
   - `local` / `pending` / `disconnected`（含「关闭分屏」按钮）；
   - `unsupported_os` / `exec_rejected` / `output_limit` 首次即自动暂停轮询并给「重试」按钮；
   - `timeout` / `parse_error` 连续 `3` 次自动暂停轮询并给「重试」按钮；
   - `network === null && netBaselineReason` 时仅在网络图区显示「等待网络基准差值」/「网卡变化，正在重新基准」，CPU 曲线不受影响。

### 5.3 `1024×680` 与 `280px` 最小宽度精确核算（`I-5` 闭环）

- **`1024×680` 主窗**：左侧主栏约 `220px`，右侧容器可用约 `804px`；`resolvePanelWidth(320, 804) = 320px`，终端保留 **`484px ≥ 480px`**。
- **`280px` 最小宽度标题栏精确演算**：
  - 原 `.sftp-panel-header` 为 `padding: 0 4px 0 10px`（`14px`）+ `gap: 8px`（3 个间隔 `24px`）= `38px`（偏紧）；
  - **修订方案**：在多 tab 态给 `.sftp-panel-header.has-tabs` 收紧 **`gap: 4px`**（3 个间隔 = `12px`，加 `padding: 14px` = **`26px`**），`.sftp-panel-tab` 收紧为 **`padding: 0 6px`**（3 tab 总宽约 `112px`，含隧道数字 badge 时约 `132px`），收起按钮 `32px`：
    - `monitor` / `tunnels` 模式（无弹出按钮）：`280 - 26 - 112 - 32 =` **`110px`**（含隧道 badge 时 **`90px`**）留给 `.sftp-panel-host` 省略显示；
    - `files` 模式（有弹出按钮 `32px`）：`280 - 26 - 112 - 64 =` **`78px`**（含隧道 badge 时 **`58px`**）留给 `.sftp-panel-host` 省略显示；
    - 绝不溢出或换行，并在 `MON-W8` 中以 **`280px` 含隧道 badge 真实截图**实测核验。
- **监控内容区 `280px`**：左右 `padding: 10px`，可用 `260px`；2 列指标卡每卡 ~`126px`；SVG `viewBox="0 0 260 88"` 等比缩放，无横向滚动条。
- **触控热区说明**：折叠态窄条沿用现有 `32×44px`；展开态监控按钮最小高度 `32px` 并保留清晰 `focus-visible` 描边。

---

## 6. Data-Operation 矩阵（严格零持久化 / 零同步承诺）

| 资产 / 数据项 | 存储位置与格式 | 创建/更新操作 | 读取/展示 | 删除/清理 | 磁盘写路径 | 失败与异常行为 | 隐私 / 安全边界 | 同步 / 导出 / 兼容 |
|---|---|---|---|---|---|---|---|---|
| 单会话采样基准（`PrevRaw`: CPU jiffies、网卡 RX/TX 字节、`Instant`） | Rust 进程内存 `AppState.monitor: MonitorService`（`HashMap<SessionId, Arc<SessionMonitorSlot>>`） | `monitor_sample` 采样成功后更新 | 仅后端 `monitor_sample` 计算下次差值 | `SessionEvent::Closed`（`commands.rs:4542`）、`lock_vault_and_teardown`（`commands.rs:888`）、`session_close`、返回前二次 `ensure_unlocked` 失败 | **N/A（纯内存，零落盘）** | 锁屏/超时/回绕/关闭均丢弃旧基准 | 不含主机名、用户名、口令或终端输出；不写日志 | **永不同步、永不导出**；无 schema 迁移 |
| 单会话趋势环缓冲（≤60 点）+ `clearEpoch` | 前端进程内存 Zustand `useMonitorStore` | `monitor_sample` 返回 `Ok` 且校验 `epoch/reqSeq/!locked` 通过时追加 | `MonitorPanel` 渲染卡片与内联 SVG | 页签/pane 关闭、会话替换、`appLocked === true` 时 `clearAll()`（自增 `clearEpoch`） | **N/A（纯内存，零 `localStorage`）** | 过期/并发/锁屏后晚到响应一律丢弃 | 锁定态立即清空，防内存与 UI 留存 | **永不同步、永不导出**；零 `bookmarks.json`/`vault.json` 改动 |
| 采样间隔 / 暂停态 UI 偏好 | React 组件内存 state（默认 `2000ms` / 未暂停） | 用户切换 `2s`/`5s`/`10s` 或暂停 | `MonitorPanel` 调度器 | 组件卸载即重置 | **N/A（纯内存，零 `localStorage`）** | 无效值回退 `2000ms` | 无敏感信息 | **永不同步、永不导出** |
| 远端监控 stdout/stderr 原始字节 | 临时堆缓冲（≤ 256 KiB / ≤ 16 KiB，预分配前拦截） | `SshExecClient::exec_bounded` 接收 | 当次调用内立即交 `tk_core::monitor::parse_probe_output` | 函数返回即 `drop` | **N/A（不落盘、不写终端回放、不打原文日志）** | 超限/超时均短超时 `channel.close().await` | 全字段复用 `sanitize_kbd_text` | 不进入会话日志或任何导出 |

---

## 7. 关键风险与缓解矩阵

| 风险 | 严重度 | 缓解设计 |
|---|---|---|
| 远端 stale NFS/CIFS/FUSE 挂载导致 `df` 挂死拖垮整帧 | 高 | `timeout 2 df -kP ...` / 无 `timeout` 回退 `df -kPl` + `__TKMON_V1_DF_ERR__` 隔离，仅置 `diskUnavailable: true`（`C-1`）。 |
| 超时或超限直接 drop channel 泄漏远端 `MaxSessions` 槽位 | 高 | 外层显式持 `channel` + `tokio::select!` + 500ms 短超时 `channel.close().await`；`extend_from_slice` 前拦截大包（`I-1`）。 |
| 自写 ANSI 清洗误吞 UTF-8 续字节（B3 `0x9C` 陷阱） | 高 | 直接复用 `crate::ssh::sanitize_kbd_text` 并补 `'服'` / `U+009B` / `U+009D` / 尾随 `\x1b` 单测（`I-2`）。 |
| `/dev` 前缀误杀、`/proc/stat` 匹配 `cpu0`、网络变化连坐 CPU | 中 | 严格 `/` 边界、精确 token `== "cpu"`、`split_once(':')`、网络独立 `netBaselineReason`（`I-3`）。 |
| 锁屏途中 `exec` 返回或前端晚到响应写入已清空 store | 高 | 后端双 `ensure_unlocked()?` + `lock_vault_and_teardown` `clear_all()` + 前端 `clearEpoch` + `SftpPanel.tsx:165` `.app-lock-overlay` 守卫（`I-4`）。 |
| `Ctrl+M`（CR 回车）被误吞 | 高 | 严格 `ctrlKey && shiftKey && !altKey && !metaKey && !isComposing`，单测保护纯 `Ctrl+M` 放行。 |
| `280px` 标题栏拥挤 / `--green` 文字对比度不足 | 中 | `.sftp-panel-header.has-tabs` `gap: 4px` + tab `padding: 0 6px` + 状态文字统一 `--green-text` + `280px` 含 badge 真机截图核验（`I-5`）。 |
| 真实外部 Linux 主机未测 | 中 | `paramiko` loopback 覆盖 `MON-W1..MON-W8`，外部 Linux 如不可达则诚实标注 `MON-EXT` 为 `EXTERNAL/PENDING`。 |

---

## 8. 验收用例总览（`MON-W1..MON-W8` + `MON-EXT`）

| 编号 | 场景 | 通过判据 |
|---|---|---|
| **MON-W1** | 默认入口、折叠/展开与 `Ctrl+Shift+M` | 三 tab（「文件」「隧道」「监控」）WAI-ARIA 键盘导航正常；折叠窄条可见监控按钮；`Ctrl+Shift+M` 开关与切 tab 生效且不向终端写入 CR/`M`；纯 `Ctrl+M` 仍为回车。 |
| **MON-W2** | 首帧等待基准与后续动态 SVG 趋势 | 首帧内存/Swap/负载/磁盘立即显示，CPU/网络显示「等待基准差值」（非 `0%`/`0 B/s`）；第 2 帧起展示真实差值与内联 SVG 趋势线（无硬编码色值）。 |
| **MON-W3** | 间隔切换、暂停/恢复与手动刷新 | `2s`/`5s`/`10s` 生效；暂停后停止发起 `monitor_sample`；手动刷新单次触发；切至「文件」/「隧道」或收起后停止轮询。 |
| **MON-W4** | 跨平台 / 拒绝 / 超时 / 超限诚实降级（含 `M-1`） | 模拟 `Darwin` → `unsupported_os`；拒绝 `exec` → `exec_rejected` 自动暂停；挂起 >5s → `timeout`；**stdout > 256 KiB → `output_limit` 自动暂停**；无崩溃、无假 `0%`。 |
| **MON-W5** | 恶意控制字符 / 超长挂载点清洗 | 含 `\x1b[31m`、OSC、Bidi、中文 `'服'` 与 200 字符挂载点 → UI 安全纯文本截断展示、无溢出、无误吞汉字。 |
| **MON-W6** | 断线即停与重连自动恢复 | 远端断开 → 停采并展示断开态 + 「关闭分屏」按钮；重连新 `SessionId` → 自动重建基准恢复趋势。 |
| **MON-W7** | M3 B4 应用锁深度联动（含 `M-1` 途中锁定） | 锁定后 `monitor_sample` 返回 `app_locked`，停采并清空趋势；**`exec` 延迟 2s 期间触发锁定 → 丢弃返回、零敏感指标回显、零错误 toast**；解锁后若面板可见自动重建基准恢复采样。 |
| **MON-W8** | `1024×680` 深浅主题 + `280px` 含 badge 截图（含 `M-1`） | 深色与浅色 `1024×680` 截图无裁切/无重叠/无横向滚动条；**另附 `280px` 最小宽 + 隧道 badge 共存截图**验证标题栏无溢出；磁盘 75%/90% 警示色与 `--green-text` 对比度清晰。 |
| **MON-EXT** | 真实外部 Linux 主机兼容烟测 | 连接真实 Linux（Debian/Ubuntu/Alpine 等）核验真实 `/proc` 与 `df -kP`（无外部主机时诚实标注 `EXTERNAL/PENDING`）。 |
