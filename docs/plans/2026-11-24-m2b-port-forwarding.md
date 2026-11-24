# M2b 端口转发实施计划

## Goal

在书签保存本地/远程/动态端口转发规则；会话建立后自动启动规则、展示运行时状态；会话断开/关闭停止隧道，重连后自动重启；动态转发提供仅本机监听的 SOCKS5。

## Architecture

- **模型**：`Bookmark.tunnels: Vec<TunnelRule>`（serde default 兼容旧文件）。`TunnelRule { id, kind, bind_host, bind_port, target_host, target_port, enabled }`；kind=local/remote/dynamic。
- **校验**：id 唯一；端口 1–65535；local 目标主机+端口必填；remote 目标主机+端口必填；dynamic 目标可空；local/dynamic 的 bind_host 仅允许 loopback（127.0.0.1/::1/localhost），remote bind_host 为服务器侧监听地址；规则数量/主机长度上限。
- **运行时**：新增 `src-tauri/src/tunnels.rs`，按 `sessionId → Vec<TunnelRuntime>` 管理 listener/任务/状态；会话建立后从书签规则自动启动（enabled 且 SSH）；状态事件 `tunnel://status/{sessionId}/{ruleId}`（listening/connecting/failed + reason）；关闭/断线 abort、释放 listener/remote forward；新 session 自动重启。
- **本地转发**：本地 TcpListener 接受连接 → 在会话 SSH 上 `direct-tcpip` 到 target → 双向拷贝；监听失败（端口占用）仅该规则 failed，不影响其他规则。
- **动态转发**：同样本地 TCP listener，实现最小 SOCKS5（仅 no-auth、CONNECT；仅 loopback 监听），按目标域名/IP 打开 direct-tcpip；拒绝非 loopback 绑定与非 CONNECT 命令。
- **远程转发**：服务器侧 `tcpip-forward` 绑定 bind_host:bind_port；SSH Handler 接 `forwarded-tcpip` 通道并按规则目标连接本地 TCP；会话结束 `cancel-tcpip-forward`。端口 0 时使用服务器返回端口并回填状态。
- **IPC**：`tunnel_list(session_id)`、`tunnel_restart(session_id, rule_id)`；规则 CRUD 复用书签 upsert（UI 层）。状态由事件推送，前端 store/面板展示。
- **UI**：连接表单规则编辑（增删改/启停、校验）；会话右侧“隧道”页或状态区展示 listening/failed/connecting、地址、错误与重启；无原生弹窗；术语“主机”。

## Spec

- `docs/specs/2026-11-22-tktermial-m2-design.md` §4.1–4.3、§6.1。
- 既有 `BookmarkStore`/`SshSession`/`SessionService` 架构；不新增第三方 SOCKS5 依赖。
- 术语/UI 规范同既有；秘密不进入隧道规则/状态。

## Global Constraints

1. local/dynamic 仅绑定 loopback；dynamic 仅 SOCKS5 no-auth CONNECT；拒绝外部绑定。
2. 隧道复用当前 SSH 连接；会话关闭/断线立即停止；重连从书签规则重启；规则失败不阻断会话/其他规则。
3. 端口占用/服务器拒绝必须展示 failed + reason；不得静默成功。
4. 不改变传输/SFTP/终端语义；隧道不写入传输历史/凭证。
5. 真实端口转发必须实机验收；单元测试不能替代。

## Review Focus

- 模型兼容/校验/唯一 id/端口 0（remote）/长度；书签编辑不丢规则。
- listener 生命周期/端口释放/重连重启/端口冲突/会话关闭；多会话独立。
- SOCKS5 握手、域名/IPv4、半关闭、并发连接、错误/超时、仅 loopback。
- direct-tcpip 通道打开与双向拷贝背压、断开清理。
- remote forward 注册/取消/端口 0/服务器 forwarded-tcpip、Handler 线程安全。
- UI 表单/状态/键盘/窄栏/深浅主题/错误；无秘密。

## Task 1: 隧道模型、校验与书签兼容

**Files:** `core/src/model.rs`、`core/src/store/*`（如需要）、`core/src/lib.rs` exports、`src-tauri` 复用；测试 core。
- `TunnelKind`/`TunnelRule` serde；Bookmark `#[serde(default)] tunnels`；旧 JSON 兼容。
- `validate_tunnel_rules`（或方法）：id 唯一、端口/主机/loopback/数量上限；remote 允许 port 0；local/dynamic target 规则。
- Commit `feat(core): tunnel rule model and validation`.

## Task 2: 本地/动态运行时与状态 IPC

**Files:** `core/src/ssh/mod.rs`（direct channel 原语）、`src-tauri/src/tunnels.rs`（新）、`src-tauri/src/session.rs`（暴露会话句柄/启动钩子）、`src-tauri/src/commands.rs`、`lib.rs`。
- Runtime 状态、listener、socket→SSH 双向代理、SOCKS5、端口冲突 failed、事件、`tunnel_list/restart`、会话关闭清理。
- 单元/集成（本地 echo/SOCKS5 握手/端口占用/关闭释放）；真实 SSH 在 Task 5。
- Commit `feat(app): local and dynamic tunnel runtime`.

## Task 3: 远程转发

**Files:** `core/src/ssh/mod.rs`（Handler forwarded-tcpip、tcpip_forward/cancel）、`src-tauri/src/tunnels.rs`、`session.rs`。
- 服务器监听注册、端口 0 回填、forwarded-tcpip→本地 target、取消/关闭、状态。
- 单测/本地模拟 + 真实 SSH 验收。
- Commit `feat(app): remote tunnel forwarding`.

## Task 4: 规则编辑与运行时状态 UI

**Files:** connection form、会话状态/右栏隧道面板、i18n/CSS、测试。
- 规则 CRUD（kind/bind/target/port/enabled）、校验、保存到书签；session 隧道状态列表/错误/重启；自动显示；键盘/aria；无原生弹窗。
- UI 加载 ui-polish；Commit `feat(ui): tunnel rules editor and runtime status`.

## Task 5: 实机验收

- 隔离实例/测试主机 B；local 转发到远端服务、dynamic SOCKS5 访问远端 HTTP、remote 转发到本地 echo/HTTP；端口占用 failed、会话断开停止、重连自动重启、关闭释放；多规则/多会话；截图/日志；报告 `docs/plans/2026-11-24-m2b-report.md`。

## 输出与门禁

- 每任务独立实现/评审；安全（loopback/SOCKS5）与生命周期必须附韧性 A-E。
- 实机验收前 M2b 不得 PASS；端口占用/服务器拒绝/断开清理必须有可执行证据。