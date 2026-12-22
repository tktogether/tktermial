# M2b 端口转发实施计划

- 日期：2026-12-22（Rev.2：已闭环独立评审全部 17 项意见与 5 项裁定）
- 状态：已闭环评审意见，待复审 / 可进实施
- 细化设计：[2026-12-22-m2b-port-forwarding-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-12-22-m2b-port-forwarding-design.md)
- 上游设计：[2026-11-22-tktermial-m2-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-11-22-tktermial-m2-design.md) §4.1–4.3、§6.1
- 上游计划：[2026-11-24-m2b-port-forwarding.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-24-m2b-port-forwarding.md)

## Goal

完成 M2b 端口转发的校验收紧、协议原语、运行时管理器（本地/动态 SOCKS5/远程）、IPC 与状态事件、主机表单规则编辑 UI、会话右侧隧道状态面板，并通过单测/集成测试与隔离实机端到端验收。

## Global Constraints & Ratified Rulings

1. **零新第三方依赖**（无 SOCKS5 crate，无 `tokio-util`；取消令牌用 `tokio::sync::watch::channel(false)`）。
2. **回环强制（R4）**：local/dynamic 仅允许 `127.0.0.1` / `::1` / `localhost`（大小写不敏感，拒 `localhost.`/`127.0.0.2`/`::ffff:127.0.0.1`/`[::1]`）；`localhost` 解析 5s 超时、任一结果 `!is_loopback()` 即 fail-closed、优先 IPv4、**禁跨族静默回退**、**禁 Windows `SO_REUSEADDR`**。
3. **最小 SOCKS5**：仅 NO-AUTH (`0x00`) + `CONNECT` (`0x01`)；裸 `TcpStream::read_exact`（禁 `BufReader`）；10s 握手超时覆盖最终回复 `write_all`；`peer_addr()` 失败回退 `("127.0.0.1", 0)`；域名 `ATYP=0x03` 零客户端 DNS 泄漏。
4. **全部 3 个 `russh 0.65.2` 默认接受回调必须覆写（R3）**：`server_channel_open_forwarded_tcpip`（查活跃注册表，未命中 `AdministrativelyProhibited` + 限频 warn）、`server_channel_open_forwarded_streamlocal`（无条件拒绝）、`server_channel_open_agent_forward`（无条件拒绝）。`connect_no_auth` 同步挂空 fail-closed 注册表。
5. **统一 trim 与并发防护**：`bind_host`/`target_host` 在所有绑定/拨号/`tcpip_forward`/`cancel_tcpip_forward`/注册 key 前必须 `.trim()`；远程 `bind_port > 0` 调用前先原子占位防覆盖，`bind_port == 0` 碰撞即 cancel；并发上限 64/规则、256/会话。
6. **关闭/打开时序**：`session_open` 提取 `bookmark_id` 后同步 `start_session` **早于** `spawn_emitter`（容忍连接期书签删除）；`session_close` **先** `tunnels.stop_session(id).await` **再** `service.close(id).await`。
7. **规则编辑语义（R2）与 `tunnel_stop`（R1）**：编辑/导入规则仅在下次连接/重连生效；包含幂等 `tunnel_stop(session_id, rule_id)`。
8. **事件与节流（R5）**：`TunnelStatusSnapshot` 含 `effectiveHost: string | null` 与每会话单调递增 `revision: u64`；状态切换即时推送，`activeConnections` 100ms leading+trailing 合并节流。
9. **类型与 UI 纪律**：运行时 `SessionId = u64`，规则 ID 为 `Uuid`；保护 [`panel.test.tsx:320,322,328`](file:///e:/Projects/TKtermial/ui/src/features/sftp/__tests__/panel.test.tsx#L320-L328)（折叠态无可见 `"文件"` 文本、保留 `展开文件栏`/`收起文件栏`）；`TerminalView.tsx` 显式拦截 `Ctrl+Shift+U`；无原生弹窗；仅 `zh-CN.json`；术语严格「主机」；仅用 `tokens.css` 变量。

---

## Task 0（已完成）: 隧道模型、校验与导入导出

- 状态：**DONE**（不重复实现）。
- 已完成文件：[`core/src/model.rs`](file:///e:/Projects/TKtermial/core/src/model.rs)、[`core/src/import_export.rs`](file:///e:/Projects/TKtermial/core/src/import_export.rs)、[`ui/src/features/connections/save.ts:314`](file:///e:/Projects/TKtermial/ui/src/features/connections/save.ts#L314)。
- 遗留小项（并入 Task 1）：收紧 `Dynamic` 纯空白 `target_host`（含同步更新 [`model.rs:442-444`](file:///e:/Projects/TKtermial/core/src/model.rs#L442-L444)）、UTF-16 长度、内部空白与 `is_forbidden_target_char`。

---

## Task 1: `core` 校验收紧与 SSH 隧道协议原语

**涉及文件：**
- `core/src/model.rs`
- `core/src/ssh/mod.rs`
- `core/src/ssh/sftp.rs`（若 `Handle: Sync`，将 `sftp(&mut self)` 改为 `sftp(&self)`）

**实施内容：**
1. `core/src/model.rs`：
   - `TunnelKind::Dynamic`：改为 `!rule.target_host.is_empty()`（拒绝纯空白）；**同步更新既有测试 [`core/src/model.rs:442-444`](file:///e:/Projects/TKtermial/core/src/model.rs#L442-L444) `blank_target` 为 `assert_err`**。
   - `checked_tunnel_host`：补 `encode_utf16().count() > MAX_TUNNEL_HOST_CHARS`、拒绝 `c.is_whitespace()`、校验 `crate::credential_target::is_forbidden_target_char`。
   - `is_loopback_tunnel_host`：`host == "127.0.0.1" || host == "::1" || host.eq_ignore_ascii_case("localhost")`。
2. `core/src/ssh/mod.rs`：
   - 编译期验证 `russh::client::Handle<SessionHandler>: Send + Sync`（首选 `Arc<Handle>` 无锁并发 `SshTunnelClient`；备选每会话控制 actor）。
   - 新增 `ForwardedTcpIpRegistry`（`std::sync::Mutex`，绝不跨 `.await` 持锁）与 `SessionHandler` 挂载；**在 `connect_with_progress` 与 `connect_no_auth`（`:304`）均挂载 fail-closed 注册表**。
   - 覆写**全部 3 个**默认 accept 回调：
     - `server_channel_open_forwarded_tcpip`：port 越界或未命中注册表即 `AdministrativelyProhibited` 拒绝（限频 warn 日志：首条 + 周期汇总）；命中则将 `(channel, reply, meta)` 交给回调（回调内 `tokio::spawn` 拨号与 accept/reject，绝不阻塞 russh 主循环）。
     - `server_channel_open_forwarded_streamlocal`：无条件 `AdministrativelyProhibited`。
     - `server_channel_open_agent_forward`：无条件 `AdministrativelyProhibited`。
   - 暴露 `SshTunnelClient::{open_direct_tcpip, tcpip_forward, cancel_tcpip_forward, is_closed, forwarded_registry}` 与 `pub type SshChannelStream = russh::ChannelStream<russh::client::Msg>`。
3. **测试（进程内 `russh::server` 回环 SSH server，零新依赖）**：
   - `model.rs`：`blank_target` 断言 `assert_err`、UTF-16 长度超限、内部空白、控制/Bidi/零宽字符拒绝、`LOCALHOST` 放行、`localhost.`/`127.0.0.2`/`::ffff:127.0.0.1`/`[::1]` 拒绝。
   - `ssh`：`open_direct_tcpip` 双向字节与半关闭；`tcpip_forward`（固定端口 + 端口 `0`）与 `cancel_tcpip_forward`（含 `RequestDenied`）；**全部 3 个回调**（未注册 `forwarded-tcpip` 含 `connect_no_auth` 路径、`forwarded-streamlocal`、`agent-forward`）均被 `AdministrativelyProhibited` 拒绝；已注册规则双向通流；移除注册后迟到通道被拒绝。

**门禁：** `cargo test -p core` 全绿；独立评审重点检查 3 个回调无默认 accept、无跨 `.await` 持锁。

**Commit：** `feat(core): harden tunnel validation and add ssh forwarding primitives`

---

## Task 2: `src-tauri` 运行时管理器、本地/动态 SOCKS5 与远程转发 + IPC

**涉及文件：**
- `src-tauri/src/tunnels.rs`（新增：零 Tauri 依赖，可单测）
- `src-tauri/src/session.rs`（暴露 `SessionService::tunnel_client(&self, id: SessionId) -> Result<SshTunnelClient, AppError>`，`AppError::Tunnel`）
- `src-tauri/src/commands.rs`（`AppState.tunnels`、`install_tunnels`、`session_open` / `session_close` / `spawn_emitter` 时序、`upsert_bookmark_validated` & `bookmarks_upsert_confirmed_target` Stage 1 校验、新增 `tunnel_list` / `tunnel_restart` / `tunnel_stop`）
- `src-tauri/src/lib.rs`（`pub mod tunnels;`、`install_tunnels`、注册 3 个新命令）

**实施内容：**
1. `src-tauri/src/tunnels.rs`：
   - 零依赖 `CancelToken`（`tokio::sync::watch`）；内置最小测试接缝 **`HostResolver` / `TunnelTransport` traits**（默认真实实现）。
   - `TunnelManager` 按 `SessionId (u64) -> SessionTunnels -> HashMap<Uuid, TunnelEntry>` 管理，维护每会话单调递增 **`revision: u64`** 与每规则 **`generation: u64`**；状态切换即时发射，**`activeConnections` 100ms leading+trailing 合并节流**（确保最终 `0` 必发）；快照新增 **`effectiveHost: Option<String>`**；并发上限 64/规则、256/会话。
   - **所有运行时地址先执行 `.trim()`**（注册表 key 另 `.to_ascii_lowercase()`）。
   - **本地转发**：回环白名单 + `localhost` 5s 解析超时 + 全量 `is_loopback()` 复核（任一非回环 fail-closed）+ 优先 IPv4 + 禁跨族回退 + 禁 Windows `SO_REUSEADDR` → `TcpListener::bind` → `direct-tcpip`（10s 超时）→ `copy_bidirectional`（随 `CancelToken` 中止，支持半关闭）。
   - **动态 SOCKS5**：同回环监听 + 裸 `TcpStream::read_exact`（禁 `BufReader`）+ 最小 RFC 1928（NO-AUTH `0x00`、仅 `CONNECT` `0x01`、拒 `BIND`/`UDP`/缺失 `0x00`/坏 `VER`/`RSV`/`ATYP`/零长域名/控制字符/零端口；10s 握手超时覆盖最终回复 `write_all`；`peer_addr()` 失败回退 `("127.0.0.1", 0)`；`ATYP=0x03` 零客户端 DNS 泄漏；IPv6 裸地址传 `direct-tcpip`）。
   - **远程转发**：`bind_port > 0` 在 `tcpip_forward` 前先原子占位防覆盖（冲突 → `address_in_use`）；`bind_port == 0` 返回后 `entry().vacant()` 原子插入（碰撞即 3s 超时 cancel 并失败；亚毫秒到达窗口 fail-closed 拒绝并限频日志）；独立 `tokio::spawn` 拨号 trim 后 `target_host:target_port`（10s 超时）→ 成功再 `accept`、失败 `ConnectFailed`、超上限 `ResourceShortage`；停止时先移除注册表并触发 `CancelToken`，再 3s 超时 `cancel_tcpip_forward`。
   - 生命周期：`start_session` 同步插入 `SessionTunnels` 并异步启动启用规则；`stop_session` 幂等清理；`restart_rule` 先停后启并递增 `generation`；`stop_rule` 幂等停止。
2. `commands.rs`：
   - `upsert_bookmark_validated` 和 **`bookmarks_upsert_confirmed_target`（Stage 1 弹窗前）** 调用 `validate_tunnel_rules(&bookmark.tunnels)`。
   - `session_open`：move `kind` 前先提取 `ssh_bookmark_id`；`open_with` 成功后**在 `spawn_emitter` 之前**同步调用 `tunnels.start_session(...)`（若连接期间书签已被删除则记录 info 并跳过）。
   - `session_close`：**先** `tunnels.stop_session(id).await` **再** `service.close(id).await`。
   - `spawn_emitter`（`SessionEvent::Closed`）：异步幂等调用 `tunnels.stop_session(id).await` 作为意外断线兜底。
   - IPC：`tunnel_list(session_id)`、`tunnel_restart(session_id, rule_id)`、`tunnel_stop(session_id, rule_id)`；事件 `"tunnel://status"`。
3. **测试（`src-tauri` `cargo test`）**：
   - `HostResolver` / `TunnelTransport` 注入测试：`localhost` 5s 超时、混合非回环 fail-closed、IPv4 优先/仅 IPv6/禁跨族回退、`cancel_tcpip_forward` 3s 超时不卡死、远程重复 `bind_port > 0` 不覆盖规则 1、`bind_port == 0` 碰撞即 cancel、前后空白 trim、`revision` 单调递增 + 100ms leading+trailing（最终 `0` 必发）、`generation` 竞态、未请求 `forwarded-tcpip` 限频日志。
   - 真实 TCP + `russh::server` 集成测试：SOCKS5 全矩阵（含裸流无预读粘包、回复 `write_all` 10s 超时、`peer_addr` 回退、半关闭）、并发上限 64/256、关闭即重绑、多会话隔离、`session_close` 顺序、`session_open` 早于 `spawn_emitter` 与连接期删书签、两个 `bookmarks_upsert*` 拒绝非法规则（弹窗前拦截）。

**门禁：** `cargo test --workspace` 全绿；附韧性 A–E 验证记录；独立评审复核全部安全与时序不变量。

**Commit：** `feat(app): tunnel manager with local, socks5, and remote forwarding`

---

## Task 3: 规则编辑 UI 与会话隧道状态面板

**涉及文件：**
- `ui/src/features/connections/ConnectionForm.tsx`（`BookmarkFormInput` 新增 `tunnels?: TunnelRule[]` + 折叠式「端口转发」规则编辑区 + 下次连接生效提示）
- `ui/src/features/connections/save.ts`（`tunnels: input.tunnels ?? previous?.tunnels ?? []`）
- `ui/src/features/tunnels/store.ts`（zustand + 单次 `"tunnel://status"` 监听 + **`revision` 去陈旧** + `tunnel_list`/`restart`/`stop`）
- `ui/src/features/tunnels/TunnelPanel.tsx`（展示 `effectiveHost`/`effectivePort`、状态、连接数、脱敏错误、重启/停止、重连生效提示）
- `ui/src/features/tunnels/validation.ts`（对齐 `core::model::validate_tunnel_rules`）
- `ui/src/features/sftp/SftpPanel.tsx`（双模式切换、折叠态徽标、**兼容 `panel.test.tsx:320,322,328`**、`!e.altKey && !e.isComposing`、`Ctrl+Shift+U`、`Esc`）
- `ui/src/features/terminal/TerminalView.tsx`（对齐 `:404-413` 显式拦截 `Ctrl+Shift+U`）
- `ui/src/i18n/zh-CN.json`（仅此语言文件，术语严格「主机」）
- `ui/src/styles/components.css`（仅用 `tokens.css` 变量，零硬编码色）

**实施内容：**
1. `ConnectionForm.tsx`：折叠区规则 CRUD、类型联动、回环/remote `0` 提示、**「修改规则在下次连接或重连后生效」**提示、实时校验、`BookmarkFormInput.tunnels` 上行；仅改隧道不触发 SEC-1 确认。
2. `SftpPanel.tsx` + `TunnelPanel.tsx` + `tunnels/store.ts`：
   - 折叠态**不渲染可见 `"文件"` 文本**，保留 **`展开文件栏`** / **`收起文件栏`** 可访问名；窄条新增仅图标按钮 `展开隧道栏`（带失败红点 / 监听绿数徽标）。
   - `Ctrl+Shift+F` / `Ctrl+Shift+U` 均带 `!e.altKey && !e.isComposing`；`TerminalView.tsx` 拦截 `Ctrl+Shift+U` 防写入 PTY。
   - IPv6 用 `[::1]:port`；`localhost` 显示 `effectiveHost`（`127.0.0.1` / `::1`）；远程 `bind_port=0` 突出 `effectivePort`；`revision` 防旧 `tunnel_list` 覆盖；操作防重入 + 应用内 `role="alert"`。
3. **测试（vitest + RTL）**：
   - `ConnectionForm` 规则 CRUD/联动/校验/提示/SEC-1 透传与不弹窗。
   - 既有 `panel.test.tsx` 全绿（无回归）；`TunnelPanel` 状态徽标、`effectiveHost`/`effectivePort`、`revision` 乱序保护、重启/停止、空/本机/断开态、`Ctrl+Shift+U`（含 `TerminalView` 拦截测试）与 `!altKey && !isComposing`、`Esc`、ARIA、术语无「书签」、无原生弹窗、1024px 窄窗。

**门禁：** `npm test` 与 `npm run build`（`ui/`）全绿；UI 审查暗/浅双主题与 1024px 窄窗。

**Commit：** `feat(ui): tunnel rule editor and session runtime status panel`

---

## Task 4: 隔离实机端到端验收与报告

**输出文件：** `docs/plans/2026-12-22-m2b-report.md`

**验收矩阵（隔离临时实例 + PID 定向 + 禁注入 emulation）：**
1. **本地转发（-L）**：真实 SSH `direct-tcpip` → 本机测试 HTTP/Echo 服务返回预期字节。
2. **动态转发（-D SOCKS5）**：`curl --socks5-hostname` 域名（`ATYP=0x03`）与 IPv4（`ATYP=0x01`）→ 真实 SSH → 预期响应。
3. **远程转发（-R）**：固定端口及 `bind_port=0`（UI 显示服务器分配端口 `effectivePort`）→ SSH 服务端连接 → `forwarded-tcpip` → 本机 Echo/HTTP 服务。
4. **失败与生命周期**：端口占用 `failed`、单条 `tunnel_stop` 释放与重启恢复、运行中改规则不影响当前会话且重连后生效、关闭页签立即释放可重绑、双会话隔离、暗/浅双主题与 1024px 窄窗截图。
5. **外部主机 B 边界**：若无可达外部 SSH 主机 B（`AllowTcpForwarding yes`），本机回环实测覆盖协议字节，外部主机 B 实网项如实标记 `BLOCKED`，不得虚报 PASS。

**退出门禁：** 实机证据齐备、报告经独立评审核实后，方可标记 M2b 完成；同步提示 `StoreDoc` 降级限制。
