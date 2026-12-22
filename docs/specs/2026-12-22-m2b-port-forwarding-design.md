# M2b 端口转发细化设计文档

- 日期：2026-12-22（Rev.2：已闭环独立评审全部 17 项意见与 5 项裁定）
- 状态：已闭环评审意见，待复审 / 可进实施
- 上游设计：[2026-11-22-tktermial-m2-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-11-22-tktermial-m2-design.md) §4.1–4.3、§6.1
- 上游计划：[2026-11-24-m2b-port-forwarding.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-24-m2b-port-forwarding.md)
- 实施计划：[2026-12-22-m2b-port-forwarding.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m2b-port-forwarding.md)
- 前置完成状态：M2b Task 1（数据模型与校验 + 导入导出）**已完成**——[`core/src/model.rs`](file:///e:/Projects/TKtermial/core/src/model.rs#L62-L224) 已实现 `TunnelKind`、`TunnelRule`、`Bookmark.tunnels`（`#[serde(default)]`）及 `validate_tunnel_rules`；[`core/src/import_export.rs`](file:///e:/Projects/TKtermial/core/src/import_export.rs#L125-L258) 已实现 `ExportTunnel` 导出/导入与校验；[`ui/src/features/connections/save.ts`](file:///e:/Projects/TKtermial/ui/src/features/connections/save.ts#L314) 已保真透传 `tunnels`。

---

## 0. 已拍板 5 项关键裁定（Ratified Rulings）

| # | 裁定项 | 最终裁定 |
|---|---|---|
| R1 | 运行时停止命令 `tunnel_stop` | **纳入** `tunnel_stop(session_id, rule_id)`（幂等）：排障/释放占用端口刚需，无需关闭整个 SSH 会话或修改主机配置。仅影响当前会话，不改写书签 `enabled: true`。 |
| R2 | 活跃会话编辑规则语义 | **下次连接 / 重连生效**（next-connect semantics）：运行中会话保留启动时的规则快照；通过 `bookmarks_upsert` 或 `import_bookmarks_commit` 修改/导入规则**绝不**热重载或静默拆毁当前隧道。`ConnectionForm` 与隧道面板均须给出简短提示。 |
| R3 | `russh 0.65.2` 服务器主动开通道回调 | **全部 3 个默认 accept 回调必须覆写**：`server_channel_open_forwarded_tcpip`（查本会话活跃注册表，默认拒绝）、`server_channel_open_forwarded_streamlocal`（无条件拒绝）、`server_channel_open_agent_forward`（无条件拒绝），统一使用 `ChannelOpenFailure::AdministrativelyProhibited`。`connect_no_auth` 同样挂载空 fail-closed 注册表。 |
| R4 | `localhost` 解析与绑定规则 | 5s 解析超时（超时 → `bind_failed`）；返回列表中**任一** IP `!is_loopback()` 即整体 fail-closed（`non_loopback_bind`）；优先 IPv4 `127.0.0.1`，仅 IPv6 时用 `[::1]`；`AddrInUse` **不静默跨协议族回退**；Windows 监听器**显式禁止 `SO_REUSEADDR`**。 |
| R5 | 事件竞态与连接数节流 | 快照与 `"tunnel://status"` 事件携带每会话单调递增 `revision: u64`（丢弃旧 `tunnel_list` / 迟到事件）；状态切换（`connecting`/`listening`/`failed`/`stopped`）即时发送；`activeConnections` 变更采用 **100ms leading + trailing 合并节流**，确保最终归零（`0`）永不丢失。 |

---

## 1. 目标、非目标与已验证基线

### 1.1 目标
在主机（`Bookmark`）上配置并持久化本地（`-L`）、远程（`-R`）、动态 SOCKS5（`-D`）三类端口转发规则；SSH 会话进入已建立态后自动启动所有 `enabled = true` 的规则，在会话右侧面板实时展示状态/实际绑定地址与端口/连接数/错误原因并支持单条停止与重启；会话断开或关闭时立即停止该会话全部隧道并释放本机端口与远端监听；重连创建新 SSH 会话时自动重启启用规则。

### 1.2 非目标
- **不做**脱离终端页签的独立后台隧道守护服务（上游裁定 §6.1 已明确为远期扩展）。
- **不做**活跃会话隧道规则热重载（见裁定 R2）。
- **不做** SOCKS5 用户名/口令认证、`BIND`（`0x02`）、`UDP ASSOCIATE`（`0x03`）或客户端侧远程域名 DNS 解析。
- **不做**对非回环地址开放本地/动态转发（严禁 `0.0.0.0`、`::`、LAN IP、`127.0.0.2`、`::ffff:127.0.0.1`、`[::1]`、`localhost.`）。
- **不新增**任何第三方依赖（包括 SOCKS5 crate 与 `tokio-util`）。
- **不改变**终端、SFTP、传输队列、凭证库的既有语义，隧道不计入 `last_connected_at` / `connect_count` / 传输历史。

### 1.3 已验证的既有代码与 `russh 0.65.2` 契约

经核对 `core/Cargo.toml`（`russh = { version = "0.65", default-features = false, features = ["ring", "rsa"] }`，实际解析版本 `0.65.2`，`D:\dev-env\cargo\registry\src\rsproxy.cn-e3de039b2554c837\russh-0.65.2`）：

| 组件 / API | 精确签名或现状 | 关键发现 |
|---|---|---|
| `SessionId` ([`session.rs:45`](file:///e:/Projects/TKtermial/src-tauri/src/session.rs#L45)) | `pub type SessionId = u64;` | **运行时会话 ID 是 `u64`（与 `TransferService` 一致），不是 `Uuid`**；`TunnelRule.id` 是 `Uuid`。 |
| `Handle::channel_open_direct_tcpip` (`client/mod.rs:887`) | `pub async fn channel_open_direct_tcpip<A: Into<String>, B: Into<String>>(&self, host_to_connect: A, port_to_connect: u32, originator_address: B, originator_port: u32) -> Result<Channel<Msg>, russh::Error>` | 接收 `&self`；目标端口类型为 `u32`（传入 `u32::from(target_port)`）。 |
| `Handle::tcpip_forward` (`client/mod.rs:934`) | `pub async fn tcpip_forward<A: Into<String>>(&self, address: A, port: u32) -> Result<u32, russh::Error>` | `port == 0` 时返回服务器分配端口；否则返回 `0`；被拒返回 `Err(russh::Error::RequestDenied)`。 |
| `Handle::cancel_tcpip_forward` (`client/mod.rs:960`) | `pub async fn cancel_tcpip_forward<A: Into<String>>(&self, address: A, port: u32) -> Result<(), russh::Error>` | 被拒返回 `Err(russh::Error::RequestDenied)`；断连返回 `Err(russh::Error::Disconnect)`。 |
| `Handle::is_closed` / `disconnect` (`client/mod.rs:331,1034`) | 均接收 `&self` | `Handle<H>` 本身 **不是 `Clone`**（含 `UnboundedReceiver<Reply>` 与 `JoinHandle`）。 |
| `Channel::into_stream` (`channels/mod.rs:663`) + `ChannelTx::poll_shutdown` (`channels/io/tx.rs:183`) | 返回 `ChannelStream<Msg>`（实现 `AsyncRead + AsyncWrite`） | `poll_shutdown` 发送 `ChannelMsg::Eof`，天然支持 `tokio::io::copy_bidirectional` 半关闭语义。 |
| **`Handler::server_channel_open_forwarded_tcpip`** (`client/mod.rs:2921`) | 接受 `channel, connected_address, connected_port, originator_address, originator_port, reply, session` | **高危默认 accept**：默认实现调用 `reply.accept().await; Ok(())`；必须覆写为查本会话活跃注册表，未命中立即 `reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await`。 |
| **`Handler::server_channel_open_forwarded_streamlocal`** (`client/mod.rs:2943`) | 接受 `channel, socket_path, reply, session` | **高危默认 accept**：默认实现调用 `reply.accept().await; Ok(())`；必须覆写为无条件 `reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await`。 |
| **`Handler::server_channel_open_agent_forward`** (`client/mod.rs:2962`) | 接受 `channel, reply, session` | **高危默认 accept**：默认实现调用 `reply.accept().await; Ok(())`；必须覆写为无条件 `reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await`。 |
| `SshSession::connect_no_auth` ([`core/src/ssh/mod.rs:304`](file:///e:/Projects/TKtermial/core/src/ssh/mod.rs#L304)) | 构造独立 `SessionHandler` | 必须同步挂载空 fail-closed `ForwardedTcpIpRegistry`（不得因测试连接路径绕过拒绝策略）。 |
| `russh::ChannelOpenFailure` (`lib_inner.rs:411`) | `AdministrativelyProhibited` / `ConnectFailed` / `UnknownChannelType` / `ResourceShortage` / `Other { code, reason }` | `ChannelOpenHandle`（`ChannelOpenHandleInner<Msg>`）若被 drop 且未调用 `accept`/`reject`，自动向服务器发 `AdministrativelyProhibited`。 |
| `russh::server` (`lib_inner.rs:70`) | `pub mod server;` 无条件导出（无需额外 feature） | `server::Handler` 含 `channel_open_direct_tcpip`、`tcpip_forward`、`cancel_tcpip_forward`；`server::Session::channel_open_forwarded_tcpip` (`server/session.rs:331`) 可直接用于 **进程内回环 Mock SSH 测试**，零新依赖。 |
| 取消原语 | `core/Cargo.toml`、`src-tauri/Cargo.toml` 均**无** `tokio-util` | 用 `tokio::sync::watch::channel(false)` 封装轻量 `CancelToken`（与 [`session.rs`](file:///e:/Projects/TKtermial/src-tauri/src/session.rs#L240) `ConnectDeadline` / 输出闸门同款模式），零新依赖。 |
| `BookmarkStore` 校验链 ([`commands.rs:1737,1827`](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs#L1737)) | `upsert_bookmark_validated` 和 `bookmarks_upsert_confirmed_target` 目前未调用 `validate_tunnel_rules` | 须在两个入口同步加上 `validate_tunnel_rules(&bookmark.tunnels)`；`bookmarks_upsert_confirmed_target` 须在 **Stage 1（弹出 Win32 确认框之前）** 校验。 |
| `core/src/model.rs` 校验缺口（Task 1 Minor #3） | `Dynamic` 当前判断 `!rule.target_host.trim().is_empty()`（放行纯空白 `"  "`），单测 [`model.rs:442-444`](file:///e:/Projects/TKtermial/core/src/model.rs#L442-L444) 亦断言 `assert_ok`；未检查 `is_forbidden_target_char`、UTF-16 长度与内部空白 | Task 1 收紧校验并同步更新 `model.rs:442-444` 为 `assert_err`。 |
| `ui` 现有右栏与快捷键 | [`SplitPane.tsx:200`](file:///e:/Projects/TKtermial/ui/src/features/tabs/SplitPane.tsx#L200) 挂载 `SftpPanel`；[`panel.test.tsx:320,322,328`](file:///e:/Projects/TKtermial/ui/src/features/sftp/__tests__/panel.test.tsx#L320-L328) 断言折叠态**无可见 `"文件"` 文本**且按钮名为 `展开文件栏` / `收起文件栏`；[`TerminalView.tsx:404-413`](file:///e:/Projects/TKtermial/ui/src/features/terminal/TerminalView.tsx#L404-L413) 显式拦截 `Ctrl+Shift+P` | 保持折叠态无可见 `"文件"` 文本及原按钮可访问名；在 `TerminalView.tsx` 对齐 `Ctrl+Shift+P` 模式拦截 `Ctrl+Shift+U`；在 `SftpPanel.tsx` 增加 `!e.altKey && !e.isComposing` 守卫。 |

---

## 2. 安全设计（强制不变量，零新第三方依赖）

### 2.1 `validate_tunnel_rules` 收紧（闭合 Task 1 Minor #3 与评审 #6/#7/#17）
在 [`core/src/model.rs`](file:///e:/Projects/TKtermial/core/src/model.rs#L103-L224) 中收紧：
1. `TunnelKind::Dynamic`：将 `if !rule.target_host.trim().is_empty()` 改为 `if !rule.target_host.is_empty()`，拒绝任何非空值（含纯空白 `"  "`）。同步更新既有单测 [`core/src/model.rs:442-444`](file:///e:/Projects/TKtermial/core/src/model.rs#L442-L444)（`dynamic_rule_requires_loopback_and_empty_target` 的 `blank_target` 用例）为 `assert_err`。
2. `checked_tunnel_host`：
   - trim 后非空；
   - `trimmed.chars().count() <= MAX_TUNNEL_HOST_CHARS` **且** `trimmed.encode_utf16().count() <= MAX_TUNNEL_HOST_CHARS`；
   - 拒绝任意 `c.is_whitespace()`（trim 后不得含内部空白）；
   - 调用 [`crate::credential_target::is_forbidden_target_char`](file:///e:/Projects/TKtermial/core/src/credential_target.rs#L56) 拦截 C0/C1 控制字符、Bidi 字符、零宽/不可见格式字符，与 `import_export.rs` 口径完全一致。
3. `is_loopback_tunnel_host(host: &str) -> bool`：
   ```rust
   host == "127.0.0.1" || host == "::1" || host.eq_ignore_ascii_case("localhost")
   ```
   严格拒绝 `localhost.`（带尾点）、`127.0.0.2`、`::ffff:127.0.0.1`、`[::1]`、`0.0.0.0`、`::` 与任何 LAN/公网地址。
4. `src-tauri` 入口校验：
   - `AppState::upsert_bookmark_validated` 校验 `validate_tunnel_rules(&bookmark.tunnels)`。
   - `AppState::bookmarks_upsert_confirmed_target`（[`commands.rs:1827`](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs#L1827)）**必须在 Stage 1 锁内预检（弹出 Win32 原生确认框之前）**校验 `validate_tunnel_rules(&bookmark.tunnels)`，失败立即返回 `AppError::Store`（脱敏且不弹框）。
5. **运行时统一 trim 归一化**（闭合评审 #4）：无论规则来自存储还是 IPC，运行时在调用 `TcpListener::bind`、`lookup_host`、`tcpip_forward`、`cancel_tcpip_forward`、`TcpStream::connect`、以及生成 `active_forwards` key 之前，**一律执行 `let bind_host = rule.bind_host.trim(); let target_host = rule.target_host.trim();`**（注册表 key 额外 `.to_ascii_lowercase()`）。

### 2.2 本地/动态转发：回环强制绑定与 hosts 文件防欺骗（闭合裁定 R4 / 评审 #8）
1. `bind_host = rule.bind_host.trim()` 必须满足 `is_loopback_tunnel_host(bind_host)`；否则立即置 `failed`（`non_loopback_bind`），**绝不调用 `TcpListener::bind`**。
2. 解析策略（通过内部 `HostResolver` trait 抽象，便于单测确定性注入超时与非回环 IP）：
   - `"127.0.0.1"` → 直接构造 `SocketAddr::from((Ipv4Addr::LOCALHOST, bind_port))`（不经过 DNS/hosts）。
   - `"::1"` → 直接构造 `SocketAddr::from((Ipv6Addr::LOCALHOST, bind_port))`（不经过 DNS/hosts）。
   - `eq_ignore_ascii_case("localhost")` → 调用 `tokio::time::timeout(Duration::from_secs(5), resolver.lookup_host("localhost", bind_port)).await`：
     - **超时或解析错误 / 空结果** → `failed`（`bind_failed`）。
     - **逐条校验 `addr.ip().is_loopback()`**：只要返回列表中存在**任意一条**非回环地址（防止 OS `hosts` 文件或 DNS 投毒将 `localhost` 指向 LAN/公网 IP），立即 fail-closed 置 `failed`（`non_loopback_bind`）。
     - 优先绑定 IPv4 `127.0.0.1`，若返回列表仅含 IPv6 则绑定 `[::1]`（避免 Windows 上意外只绑 IPv6）。
     - **禁止跨协议族静默回退**：若首选 `127.0.0.1:port` 返回 `AddrInUse`，直接报 `failed`（`address_in_use`），**绝不**静默改绑 `[::1]:port`。
3. **禁止端口劫持复用**：使用 `TcpListener::bind`（在 Windows 上**显式禁止设置 `SO_REUSEADDR`**；如需通过 `socket2` 创建 socket，明确不调用 `set_reuse_address(true)`）。
4. 绑定成功后立即读取 `listener.local_addr()`，再次断言 `local_addr.ip().is_loopback()`，并记录实际 `effective_host`（`"127.0.0.1"` 或 `"::1"`）与 `effective_port`。

### 2.3 动态转发：最小 RFC 1928 SOCKS5 服务端（进程内自实现，~200 行，闭合评审 #11）
严格子集，零新依赖，直接基于裸 `tokio::net::TcpStream` 使用 `AsyncReadExt::read_exact` / `AsyncWriteExt::write_all`（**禁止包 `BufReader`**，避免预读吞噬握手后首个应用字节）：
- **握手总超时**：`SOCKS5_HANDSHAKE_TIMEOUT = Duration::from_secs(10)` 包裹**整个**握手过程——包括协商读取、协商回复 `write_all`、请求读取、以及**最终状态回复 `write_all`**（`CONNECT` 的 SSH `direct-tcpip` 打开另受 `OPEN_DIRECT_TCPIP_TIMEOUT = Duration::from_secs(10)` 约束）。
- **方法协商**：
  - `read_exact` 读取 `[VER, NMETHODS]`：要求 `VER == 0x05` 且 `1 <= NMETHODS <= 255`；否则直接断开。
  - `read_exact` 读取 `NMETHODS` 字节方法列表：仅当包含 `0x00`（NO AUTH）时回复 `[0x05, 0x00]`；否则回复 `[0x05, 0xFF]` 并关闭。
- **请求解析**：
  - `read_exact` 读取 `[VER, CMD, RSV, ATYP]`：要求 `VER == 0x05`、`RSV == 0x00`；否则关闭。
  - `CMD` 仅接受 `0x01`（`CONNECT`）；对 `0x02`（`BIND`）、`0x03`（`UDP ASSOCIATE`）或其他值回复 `[0x05, 0x07, 0x00, 0x01, 0,0,0,0, 0,0]`（Command not supported）并关闭。
  - `ATYP`：
    - `0x01`（IPv4）：读 4 字节 → `Ipv4Addr::to_string()`。
    - `0x03`（Domain）：读 1 字节 `len`；拒绝 `len == 0`（`u8` 天然 `<= 255`）；读 `len` 字节并校验为合法 UTF-8/ASCII、无空白与 `is_forbidden_target_char`；**不在客户端做 DNS 解析**，直接把域名字符串传给 SSH `direct-tcpip`（零客户端 DNS 泄漏）。
    - `0x04`（IPv6）：读 16 字节 → `Ipv6Addr::to_string()`（SSH `direct-tcpip` `host_to_connect` 传**无方括号**裸地址 `::1`；UI 展示时用 `[::1]:port` 格式化）。
    - 其他 `ATYP`：回复 `[0x05, 0x08, 0x00, 0x01, 0,0,0,0, 0,0]`（Address type not supported）并关闭。
  - 读 2 字节大端 `port: u16`；拒绝 `port == 0`（回复 `0x01` General failure 并关闭）。
- **连接源地址兜底**：调用 `stream.peer_addr()` 获取 `(originator_addr, originator_port)`；失败时安全回退 `("127.0.0.1", 0)`，不因此中止转发。
- **连接远端目标**：
  - `direct-tcpip(target_host, target_port, originator_addr, originator_port)`（10s 超时）。
  - 失败映射：被拒/连接失败 → 回复 `0x05`（Connection refused）；不可达 → `0x04`；超时/其他 → `0x01`；随后关闭 TCP 流。
  - 成功 → 回复 `[0x05, 0x00, 0x00, 0x01, 0,0,0,0, 0,0]`（`BND.ADDR = 0.0.0.0:0`），进入双向拷贝。

### 2.4 远程转发（`tcpip-forward` / `forwarded-tcpip`）与全部 3 个回调防线（闭合裁定 R3 / 评审 #3/#4/#5/#11/#15）
1. **覆写全部 3 个 `russh 0.65.2` 默认接受回调**（[`core/src/ssh/mod.rs`](file:///e:/Projects/TKtermial/core/src/ssh/mod.rs#L153-L172) `SessionHandler`，且 `connect_with_progress` 与 `connect_no_auth` 均挂载同一 fail-closed 结构）：
   - `server_channel_open_forwarded_streamlocal` → **无条件** `reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await; Ok(())`。
   - `server_channel_open_agent_forward` → **无条件** `reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await; Ok(())`。
   - `server_channel_open_forwarded_tcpip` → 咨询本会话 `Arc<ForwardedTcpIpRegistry>`（初始为空映射）：
     - 若 `connected_port` 不能转换为 `1..=65535` 的 `u16` → 立即 `reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await`。
     - 规范化 `key = (connected_address.trim().to_ascii_lowercase(), port_u16)`，在该会话专属的 `active_forwards` 映射中**精确查找** → 未命中立即 `reply.reject(ChannelOpenFailure::AdministrativelyProhibited).await`，并执行**限频 warn 日志**（例如每会话首条立即打印，后续按 60s 窗口汇总打印计数，防止恶意服务器刷日志打爆磁盘）。
     - **亚毫秒 `bind_port == 0` 到达窗口说明**（评审 #15）：`tcpip_forward(addr, 0)` 返回后到 `active_forwards` 插入前的亚毫秒窗口内，若远端立即推来 `forwarded-tcpip`，将因尚未注册而按 fail-closed 拒绝（`AdministrativelyProhibited`），这是预期安全行为。
     - 尝试获取该规则 `Semaphore::try_acquire_owned()`（及会话全局信号量）→ 已达上限立即 `reply.reject(ChannelOpenFailure::ResourceShortage).await`。
     - **目标地址只取自用户保存并 trim 后的 `TunnelRule`（`target_host.trim()`, `target_port`）**，绝不使用服务器传入的任何目标信息。
     - **不阻塞 SSH 主事件循环**：回调内仅做快速内存查找与 `try_acquire_owned()`，随后 `tokio::spawn` 独立任务执行本地拨号（`REMOTE_DIAL_TIMEOUT = Duration::from_secs(10)`，与规则 `CancelToken` `select!`）→ 拨号失败 `reply.reject(ChannelOpenFailure::ConnectFailed).await`；拨号成功后才 `reply.accept().await` 并进入双向拷贝。`ChannelOpenHandle` 随该任务持有，取消/drop 时自动 reject。
2. **重复远程 `(bind_host, bind_port)` 保护**（闭合评审 #3）：
   - 归一化 `bind_host = rule.bind_host.trim()`、`key_host = bind_host.to_ascii_lowercase()`。
   - **当 `rule.bind_port > 0`**：在调用 `tcpip_forward` **之前**，必须先在 `active_forwards` 中原子占位检查 `(key_host, rule.bind_port)`（`entry().vacant()`）：
     - 若已被另一条规则占用（无论处于 `connecting` 还是 `listening`），立即将该规则置 `failed`（`address_in_use`），**绝不**覆盖或杀掉先注册的规则 1！
     - 若 `tcpip_forward` 随后失败或取消，立即移除占位。
   - **当 `rule.bind_port == 0`**：先调用 `tcpip_forward(bind_host, 0).await` 获取 `assigned`（校验在 `1..=65535`，否则 `server_denied`）；拿到端口后用 `entry((key_host, assigned)).vacant()` 原子插入：
     - 若意外碰撞（已有活跃规则占用了该端口），立即调用 `cancel_tcpip_forward(bind_host, assigned)`（3s 超时）并置该规则 `failed`（`address_in_use`）。
   - `effective_host = Some(bind_host.to_string())`、`effective_port = Some(effective_port)` 回填至状态与事件。
3. **停止时序**：**先**从 `active_forwards` 移除 `(key_host, effective_port)` 并触发规则 `CancelToken`，**再**调用 `cancel_tcpip_forward(bind_host, effective_port)`（`CANCEL_FORWARD_TIMEOUT = Duration::from_secs(3)`，即使远端 SSH 半死也不卡死）。
4. **并发连接上限**：
   - 单条规则最大并发连接：`MAX_CONNS_PER_RULE = 64`。
   - 单会话隧道总最大并发连接：`MAX_CONNS_PER_SESSION = 256`。

### 2.5 SEC-1 交互、降级风险与零秘密边界
- **SEC-1 校验核对**（闭合评审 #17）：
  - [`save.ts:314`](file:///e:/Projects/TKtermial/ui/src/features/connections/save.ts#L314) 已有 `tunnels: previous?.tunnels ?? []`；配合 [`ConnectionForm.tsx:45-57`](file:///e:/Projects/TKtermial/ui/src/features/connections/ConnectionForm.tsx#L45-L57) `BookmarkFormInput` 新增 `tunnels?: TunnelRule[]`，`save.ts` 改为 `tunnels: input.tunnels ?? previous?.tunnels ?? []`。
  - `hostOwnedNeedsConfirmationBeforeUpdate` ([`save.ts:186`](file:///e:/Projects/TKtermial/ui/src/features/connections/save.ts#L186)) 仅比较 `host` / `port` / `username`，因此**仅修改 `tunnels` 时不会触发 Win32 目标确认弹窗**。
  - 当 `(host, port, username)` 同时变更时，`bookmarks_upsert_confirmed_target` 接收完整 `Bookmark`（含新 `tunnels`），在 **Stage 1 弹窗前**先执行 `validate_tunnel_rules(&bookmark.tunnels)`；确认通过后完整落盘不丢规则；预检失败或用户取消时均不写盘。
- **`StoreDoc` 降级提示**（闭合评审 #16）：既有 `bookmarks.json` 无顶层 `schema_version` 且不保留未知字段；若用户**降级回 M2b 之前的旧版本**并保存任何书签，旧版本反序列化会丢弃 `tunnels` 字段并在重存时将其抹除。在文档与发布说明中登记此限制（不引入 schema 破坏性改造）。
- **零秘密与日志脱敏**：
  - `TunnelRule`、运行时状态、`tunnel://status` 事件均不含凭证、口令、私钥、令牌或目标载荷字节。
  - 未请求 `forwarded-tcpip` 的拒绝日志限频；所有日志只含 `session_id`、`rule_id`、`kind`、`error_code`、`active_connections`、`effective_host`/`effective_port`（控制字符已过滤/截断）。
  - 面向前端的 `errorMessage` 仅返回脱敏结构化原因文本，不透传系统敏感路径或内部栈信息。

---

## 3. 核心架构、并发与生命周期

### 3.1 `core/src/ssh/mod.rs` 原语与无锁阻塞策略
因为 `russh::client::Handle` 不是 `Clone`，且 `SshSession::sftp(&mut self)` 当前通过 `SshIo.session: tokio::sync::Mutex<SshSession>` 保护：
- **死锁/卡顿风险**：若 `direct-tcpip` 打开时长时间持有 `ssh.session` 的 `tokio::sync::Mutex`，一旦某条隧道目标黑洞挂起 10 秒，`session_close` 调用 `disconnect()` 和 SFTP 浏览都会被阻塞 10 秒。
- **设计裁定**：
  1. Task 1 编译期检查 `russh::client::Handle<SessionHandler>` 是否满足 `Send + Sync`（`fn assert_send_sync<T: Send + Sync>() {}`）。
  2. **首选方案（若 `Handle: Sync`）**：`SshSession` 内部改为 `handle: Arc<Handle<SessionHandler>>`，新增 `SshTunnelClient`（轻量 `Clone` 句柄，持有 `Arc<Handle<SessionHandler>>` + `Arc<ForwardedTcpIpRegistry>`），`SshSession::sftp` 改为 `&self`，`disconnect` 改为 `&self`。打开 `direct-tcpip`、`tcpip_forward`、`cancel_tcpip_forward` 完全无锁并发执行，`disconnect()` 永不被挂起隧道阻塞。
  3. **备选方案（若 `Handle: !Sync`）**：将 `Handle` 移入每会话独立的 `tokio::spawn` 控制 actor，并通过 `SshTunnelClient`（`mpsc::Sender` 请求通道）暴露完全相同的异步方法签名，确保不阻塞 `disconnect`。
- 新增公共原语（从 `tk_core::ssh` 重导出）：
  - `SshTunnelClient`：`open_direct_tcpip(&self, target_host: &str, target_port: u16, originator_addr: &str, originator_port: u16) -> Result<SshChannelStream, SshError>`、`tcpip_forward(&self, bind_host: &str, bind_port: u16) -> Result<u16, SshError>`、`cancel_tcpip_forward(&self, bind_host: &str, bind_port: u16) -> Result<(), SshError>`、`is_closed(&self) -> bool`、`forwarded_registry(&self) -> Arc<ForwardedTcpIpRegistry>`。
  - `ForwardedTcpIpRegistry`：线程安全（`std::sync::Mutex<HashMap<(String, u16), ForwardedTcpIpCallback>>`），锁内只做查表和 `clone Arc`，**绝不跨 `.await` 持锁**。
  - `SshChannelStream`：类型别名 `russh::ChannelStream<russh::client::Msg>`（`AsyncRead + AsyncWrite`）。

### 3.2 `src-tauri/src/tunnels.rs`：`TunnelManager`（镜像 `TransferService` 架构）
不直接依赖 Tauri 运行时，通过注入 `TunnelEventEmitter` 发事件，同时内置最小内部测试接缝（闭合评审 #13）：
- `HostResolver` trait（默认真实 `tokio::net::lookup_host`）：用于确定性测试 `localhost` 5s 超时、多地址混合非回环 IP fail-closed、IPv4 优先与纯 IPv6 回退。
- `TunnelTransport` trait（默认包装 `SshTunnelClient`）：用于确定性测试 `cancel_tcpip_forward` 悬挂 3s 超时、`tcpip_forward` port-0 碰撞回收、未请求通道拒绝与并发上限。

- **数据结构**：
  - `sessions: Mutex<HashMap<SessionId, SessionTunnels>>`（键是 `session.rs` 的 `SessionId = u64`）。
  - `SessionTunnels`：持有 `session_cancel: CancelToken`、`revision: u64`（每会话单调递增，每次状态快照变化加 1）、`transport: Arc<dyn TunnelTransport>`、`session_sem: Arc<Semaphore>`（上限 256）、`entries: HashMap<Uuid, TunnelEntry>`、`order: Vec<Uuid>`（保留配置顺序）。
  - `TunnelEntry`：持有 `rule: TunnelRule`、`state: TunnelState`、`effective_host: Option<String>`、`effective_port: Option<u16>`、`active_connections: Arc<AtomicUsize>`、`conn_emitter: CoalescedConnEmitter`（100ms leading+trailing）、`error_code: Option<TunnelErrorCode>`、`error_message: Option<String>`、`cancel: Option<CancelToken>`、`task: Option<JoinHandle<()>>`、`remote_registered: Option<(String, u16)>`（存储 `(key_host_lowercase, effective_port)` 与原始 trimmed `bind_host`）、`generation: u64`（防旧任务状态覆盖新一轮重启）。
  - **关键竞态防护**：
    1. `entry.generation`：每次 `start`/`restart`/`stop` 递增；旧任务状态回写核对不匹配直接丢弃。
    2. `SessionTunnels.revision`：每次产出快照或发射事件时递增并写入 payload；前端仅接受 `snapshot.revision >= currentRevision`（同一会话 `tunnel_list` 返回的旧快照绝不覆盖较新的推送事件）。

- **状态枚举**（`#[serde(rename_all = "snake_case")]`）：
  - `stopped` / `connecting` / `listening` / `failed`

- **稳定错误码 `TunnelErrorCode`**（`#[serde(rename_all = "snake_case")]`）：
  - `non_loopback_bind` / `address_in_use` / `permission_denied` / `invalid_rule` / `bind_failed` / `server_denied` / `session_closed`

- **零依赖 `CancelToken`**：`tokio::sync::watch::channel(false)`（`cancel()` / `is_cancelled()` / `cancelled()`）。

- **双向拷贝与背压 / 半关闭**：
  - `tokio::io::copy_bidirectional(&mut local_stream, &mut ssh_stream)` 与 `rule_cancel.cancelled()` 置于 `tokio::select! { biased; ... }`。
  - `ChannelStream::poll_shutdown` 发送 `ChannelMsg::Eof`，双向半关闭完整保真。
  - 任务退出用 RAII guard 递减 `active_connections` 并触发 **100ms leading + trailing 合并节流**通知：首次变化立即发，窗口内多次变化合并，窗口结束必发最新值（确保最终归 `0` 永不丢失）；状态切换（`connecting`/`listening`/`failed`/`stopped`）始终**即时**发射并取消待发的连接数 trailing 定时器（附最新 `activeConnections`）。

- **生命周期钩子与时序（闭合评审 #1/#2）**：
  1. `AppState` 新增 `tunnels: RwLock<Option<Arc<TunnelManager>>>`，在 `lib.rs` `setup` 中调用 `state.install_tunnels(app.handle().clone())`。
  2. **`session_open`（[`commands.rs:4057-4106`](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs#L4057-L4106)）防竞态时序**：
     - 在把 `kind` move 进 `service.open_with(kind, ...)` **之前**，先提取 `let ssh_bookmark_id = match &kind { SessionKind::Ssh { bookmark_id } => Some(*bookmark_id), SessionKind::Local { .. } => None };`。
     - `service.open_with(...)` 成功返回 `(id, rx)` 后，**在调用 `spawn_emitter` 之前**：
       - 若 `ssh_bookmark_id` 为 `Some(bm_id)` 且 `state.tunnels()` 已装配，从 `state.bookmarks.list()` 查找该书签（若连接期间书签已被删除，记录 `info` 并跳过启动，不使已建立 SSH 会话报错）；对找到的 `bookmark.tunnels` 做 `validate_tunnel_rules` 防御复核后，**同步**调用 `tunnels.start_session(id, tunnel_client, bookmark.tunnels)`（在锁内写入 `SessionTunnels` 与初始条目，异步 spawn 各启用规则任务，**立即返回**，不阻塞终端首帧）。
     - 最后再调用 `spawn_emitter(app, id, rx, transfers, tunnels)`。
     - 由此彻底消除「连接刚建立即断开时 `Closed` 先于 `start_session` 到达」的竞态。
  3. **`session_close`（[`commands.rs:4217-4224`](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs#L4217-L4224)）严格关闭顺序**：
     - **必须先调用** `tunnels.stop_session(id).await`（内部触发 `CancelToken` abort 全部监听/代理任务、释放本地 socket，并带单条 3s 超时并行发送 `cancel_tcpip_forward`），**再调用** `service.close(id).await` 断开 SSH 连接！
     - 若反过来先断开 SSH，`cancel_tcpip_forward` 将永远无法送达服务器。
  4. **`spawn_emitter` 收到 `SessionEvent::Closed`（[`commands.rs:4022`](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs#L4022)）**：作为意外断线的幂等兜底，用 `tauri::async_runtime::spawn` 调用 `tunnels.stop_session(id).await`（不阻塞 `session://closed/{id}` 发射；若 `session_close` 已先执行 `sessions.remove(&id)`，此处直接无操作返回）。
  5. **多会话隔离**：`sessions` 按 `SessionId` 独立键控；关 A 不影响 B。

### 3.3 IPC 命令与事件契约

**事件名**：单一全局事件 `"tunnel://status"`（Tauri v2 合法字符，避免 32×N 监听器抖动）。

**事件载荷 `TunnelStatusSnapshot`**（`#[serde(rename_all = "camelCase")]`，闭合评审 #10/#14）：
```ts
export type TunnelState = 'stopped' | 'connecting' | 'listening' | 'failed'
export type TunnelErrorCode =
  | 'non_loopback_bind'
  | 'address_in_use'
  | 'permission_denied'
  | 'invalid_rule'
  | 'bind_failed'
  | 'server_denied'
  | 'session_closed'

export interface TunnelStatusSnapshot {
  sessionId: number
  /** 每会话单调递增版本号：用于丢弃旧 tunnel_list 响应或乱序事件。 */
  revision: number
  ruleId: string
  kind: TunnelKind
  state: TunnelState
  /** 规则配置的绑定主机（trim 后） */
  bindHost: string
  /** 规则配置的绑定端口（远程可为 0） */
  bindPort: number
  /** 实际生效主机：local/dynamic 绑定 localhost 时显式区分 127.0.0.1 与 ::1；未监听时为 null。 */
  effectiveHost: string | null
  /** 实际生效端口（listening 时非空；远程 port 0 显示服务器分配端口） */
  effectivePort: number | null
  targetHost: string
  targetPort: number
  enabled: boolean
  activeConnections: number
  errorCode: TunnelErrorCode | null
  errorMessage: string | null
}
```

**新增 IPC 命令**（`src-tauri/src/commands.rs` 定义，`src-tauri/src/lib.rs` 注册）：
1. `tunnel_list(session_id: SessionId) -> Result<Vec<TunnelStatusSnapshot>, AppError>`
2. `tunnel_restart(session_id: SessionId, rule_id: Uuid) -> Result<(), AppError>`
3. `tunnel_stop(session_id: SessionId, rule_id: Uuid) -> Result<(), AppError>`（裁定 R1：幂等停止并释放端口/远端转发，不修改持久化规则 `enabled`）

> 规则 CRUD 继续复用 `bookmarks_upsert` / `bookmarks_upsert_confirmed_target`（裁定 R2：下次连接/重连生效）。

---

## 4. UI / UX 设计

### 4.1 主机表单规则编辑区（`ConnectionForm.tsx`）
- 放置位置：认证材料区之后、测试连接结果区之前，**默认折叠**（摘要显示如「端口转发（2 条，1 条已启用）」）。
- 在 [`ConnectionForm.tsx:45-57`](file:///e:/Projects/TKtermial/ui/src/features/connections/ConnectionForm.tsx#L45-L57) 的 `BookmarkFormInput` 新增 `tunnels?: TunnelRule[]`。
- 交互能力：
  - 新增规则（默认 `local`、`127.0.0.1`、`bind_port = ""`、`target_host = ""`、`target_port = ""`、`enabled = true`）。
  - 切换类型（`本地 -L` / `远程 -R` / `动态 SOCKS5 -D`）：切到 `dynamic` 清空并隐藏/禁用目标字段；切到 `remote` 提示「端口填 0 由服务器自动分配」；`local`/`dynamic` 提示「仅允许本机回环地址（127.0.0.1 / ::1 / localhost）」。
  - 规则区固定提示（裁定 R2）：**「修改端口转发规则将在下次连接或重连后生效」**。
  - 实时校验对齐 `core::model::validate_tunnel_rules`（数量 ≤ 32、端口范围、回环约束、Dynamic 目标为空、无控制字符/内部空白、UTF-8 & UTF-16 长度 ≤ 255），无原生 `alert/confirm/prompt`。
  - `save.ts`：`tunnels: input.tunnels ?? previous?.tunnels ?? []`；仅改隧道不触发 SEC-1 原生目标确认。

### 4.2 运行时状态面板（复用现有右侧栏 `SftpPanel` 容器，闭合评审 #12）
- **严格兼容既有测试选择器**：
  - 折叠态 `.sftp-panel.collapsed` 中**不得出现可见文本 `"文件"`**，且原按钮可访问名严格保持 **`展开文件栏`**；展开态原折叠按钮可访问名严格保持 **`收起文件栏`**（保护 [`panel.test.tsx:320,322,328`](file:///e:/Projects/TKtermial/ui/src/features/sftp/__tests__/panel.test.tsx#L320-L328) 不回退！）。
  - 折叠态 32px 窄条（`.sftp-panel-rail`）在 `展开文件栏` 按钮下方新增仅图标的隧道按钮（`aria-label="展开隧道栏"`，带失败红点 `--danger-text` / 监听绿数 `--green` 徽标，**无可见文字标签干扰既有断言**）。
  - 展开态头部在 `文件` / `隧道` 模式间切换（不破坏 `收起文件栏` 按钮语义或隧道模式对应 `收起隧道栏`），复用既有 resizer、`tk-sftppanel-width` 宽度记忆与 `480px` 终端最小宽度保留夹取。
- **快捷键防穿透**（闭合评审 #12）：
  - `SftpPanel.tsx`：`Ctrl+Shift+F` 与 `Ctrl+Shift+U` 监听统一加上 `!e.altKey && !e.isComposing` 守卫（与 `App.tsx` 纪律一致），且覆盖层/对话框打开时不接管。
  - `TerminalView.tsx`：对齐 [`TerminalView.tsx:404-413`](file:///e:/Projects/TKtermial/ui/src/features/terminal/TerminalView.tsx#L404-L413) 拦截 `Ctrl+Shift+P` 的写法，显式拦截 **`Ctrl+Shift+U`**（`e.preventDefault(); return false;`），防止字母 `U` 或控制序列误写入 PTY。
  - `Esc`：焦点在隧道面板内且无子覆盖层时折叠面板。
- **隧道面板内容（`TunnelPanel.tsx`）**：
  - 本机会话禁用提示；协商中/断开态清晰提示（断开态不展示陈旧“监听中”）。
  - 已建立态顶部附简短提示「规则变更在重连后生效」；列表每条规则展示类型、状态徽标、实际绑定地址（使用 `effectiveHost ?? bindHost` 与 `effectivePort ?? bindPort`，IPv6 格式化为 `[::1]:port`，远程 `bind_port=0` 突出显示服务器实际分配端口）、目标地址（动态显示 `SOCKS5`）、活跃连接数、脱敏失败原因（`--danger-text`）、**重启 / 启动** 与 **停止** 按钮（操作中防重入 + 应用内 `role="alert"`）。
  - 前端状态层 `ui/src/features/tunnels/store.ts`：单次 `listen('tunnel://status')`，按 `sessionId` 缓存并比较 **`revision`** 防止 `tunnel_list` 返回的旧快照覆盖较新的实时事件；会话关闭清理缓存。
- **样式与无障碍**：仅使用 [`ui/src/styles/tokens.css`](file:///e:/Projects/TKtermial/ui/src/styles/tokens.css) 暗/浅双主题变量；严格使用术语**「主机」**；仅修改 `ui/src/i18n/zh-CN.json`；完整 ARIA 与 `focus-visible`。

---

## 5. 测试与隔离实机验收策略

### 5.1 单元测试与集成测试
1. **`core`**：
   - `model.rs`：更新 [`model.rs:442-444`](file:///e:/Projects/TKtermial/core/src/model.rs#L442-L444) `blank_target` 为 `assert_err`；新增 UTF-16 长度超限、内部空白、控制/Bidi/零宽字符拒绝、`LOCALHOST` 放行、`localhost.`/`127.0.0.2`/`::ffff:127.0.0.1`/`[::1]` 拒绝测试。
   - `ssh/mod.rs`：进程内 `russh::server` 回环 SSH Server 验证：
     - `open_direct_tcpip` 双向字节与半关闭；
     - `tcpip_forward`（固定端口 + 端口 `0`）与 `cancel_tcpip_forward`（含 `RequestDenied`）；
     - **全部 3 个回调 fail-closed**：未注册 `forwarded-tcpip`（含 `connect_no_auth` 路径）、`forwarded-streamlocal`、`agent-forward` 均返回 `AdministrativelyProhibited`；已注册规则通流；移除注册后迟到通道被拒。
2. **`src-tauri`（`tunnels.rs` + `commands.rs`）**：
   - 通过 `HostResolver` / `TunnelTransport` 注入测试替身确定性覆盖：
     - `localhost` 5s 超时 → `bind_failed`；
     - `localhost` 返回 `[127.0.0.1, 192.168.1.5]` 混合非回环 → `non_loopback_bind`；
     - `localhost` 优先 IPv4、仅 IPv6 时绑 `[::1]`、IPv4 `AddrInUse` **不**跨族回退 IPv6；
     - `cancel_tcpip_forward` 悬挂 3s 超时不卡死；
     - 远程 `bind_port > 0` 重复规则不覆盖规则 1（报 `address_in_use`）；`bind_port == 0` 碰撞时立即 cancel 并失败；
     - `bind_host`/`target_host` 带前后空白时正确 trim；
     - `revision` 单调递增与 100ms leading+trailing 合并（最终 `activeConnections == 0` 必发）；
     - `generation` 竞态（快速 restart 不被旧任务覆盖）。
   - 真实 TCP + `russh::server` 集成测试：
     - SOCKS5 RFC 1928 矩阵（裸 `TcpStream::read_exact` 无预读粘包、no-auth/缺 `0x00` 拒绝 `0xFF`/`CONNECT` IPv4/IPv6/Domain 零 DNS 泄漏/`BIND`/`UDP` 拒绝 `0x07`/坏 `VER`/`RSV`/`ATYP` `0x08`/零长域名/零端口/回复写入也受 10s 超时约束/`peer_addr` 回退/半关闭）；
     - 并发上限（64/规则，256/会话）；
     - 关闭后立即重绑（无 `SO_REUSEADDR` 污染）；
     - 多会话隔离；
     - `session_close` 先 `stop_session` 再 `service.close`；
     - `session_open` 同步 `start_session` 早于 `spawn_emitter` 且处理连接期间书签已删除；
     - `upsert_bookmark_validated` 与 `bookmarks_upsert_confirmed_target`（Stage 1 弹窗前）拒绝非法规则；
     - 未请求 `forwarded-tcpip` 限频日志。
3. **`ui`（vitest + RTL）**：
   - `ConnectionForm` 规则 CRUD、类型联动、实时校验、重连生效提示、`BookmarkFormInput.tunnels` 透传、SEC-1 仅改隧道不触发确认弹窗。
   - `TunnelPanel` + `SftpPanel`：既有 [`panel.test.tsx`](file:///e:/Projects/TKtermial/ui/src/features/sftp/__tests__/panel.test.tsx) 全绿（折叠态无 `"文件"` 文本、保留 `展开文件栏`/`收起文件栏`）、折叠态失败徽标、`effectiveHost`+`effectivePort`（`localhost`→`127.0.0.1`/`::1`、IPv6 `[::1]:port`、remote port `0`）、`revision` 防旧响应覆盖、重启/停止动作、空/本机/断开态、`Ctrl+Shift+U` 拦截（含 `TerminalView`）与 `!altKey && !isComposing`、`Esc` 折叠、ARIA、术语无「书签」、无原生弹窗、1024px 窄窗。

### 5.2 隔离实机验收（真实窗口 + 真实协议字节）
- 隔离临时 `APPDATA` / 进程 PID 定向 / 禁止注入 emulation。
- 本机回环真实 SSH Server（`paramiko` 或独立 `russh::server`）+ 本机测试 HTTP/Echo 服务覆盖：`-L` 本地转发、`-D` SOCKS5（`--socks5-hostname` 域名 + IPv4）、`-R` 远程转发（固定端口 + `bind_port=0` 分配端口回填）、端口占用 `failed`、停止/重启、关闭释放可重绑、重连自动重启、双会话隔离、暗/浅双主题与 1024px 窄窗截图。
- 外部主机 B 边界：若无可达外部 SSH 主机 B（`AllowTcpForwarding yes`），本机回环实测覆盖完整协议字节，外部主机 B 实网行如实标记 `BLOCKED`，不得虚报 PASS。

---

## 6. 门禁清单

### 6.1 操作链韧性 A–E

| 维度 | 设计对策 |
|---|---|
| **A. 防重入 / 竞态** | `TunnelEntry.generation` 防旧任务覆盖新启动；`SessionTunnels.revision` 防旧 `tunnel_list` / 乱序事件回滚 UI；`session_open` 先同步 `start_session` 再 `spawn_emitter`；远程重复 `(bind_host, bind_port)` 在 `tcpip_forward` 前原子占位防覆盖；`stop_session` 经 `sessions.remove(&id)` 幂等；UI 按钮在途禁用。 |
| **B. 超时 / 悬挂** | `localhost` 解析 5s 超时；SOCKS5 握手（含状态回复 `write_all`）10s 超时；`direct-tcpip` 打开 10s 超时；远程本地拨号 10s 超时；`cancel_tcpip_forward` 3s 超时；`session_close` **先** `stop_session` **再** `service.close`；`Handle: Sync` 无锁并发（或控制 actor 备选）避免阻塞 `disconnect`。 |
| **C. 部分失败 / 隔离** | 单条规则失败仅置该规则 `failed`，不阻断会话/其他规则；书签连接期被删跳过隧道启动不影响 SSH 会话；`localhost` 含任一非回环 IP 即整体 fail-closed；禁止跨族静默回退；单连接失败/超上限不推倒监听。 |
| **D. 资源清理 / 可恢复** | 触发 `CancelToken` abort 监听与拷贝任务并立即释放 socket（禁 Windows `SO_REUSEADDR`）；先移除 `active_forwards` 再发 `cancel_tcpip_forward`；`bind_port == 0` 碰撞即 cancel；全部 3 个 `russh` 默认 accept 回调 fail-closed（`ChannelOpenHandle` drop 自动 reject）；支持 `tunnel_stop`/`tunnel_restart` 恢复。 |
| **E. 状态一致 / 可观测** | 全局 `"tunnel://status"` + `revision` 单调递增；状态切换即时推送，`activeConnections` 100ms leading+trailing 合并保证最终 `0` 不丢；`effectiveHost` + `effectivePort` 完整回填；折叠态徽标暴露失败规则；未请求 `forwarded-tcpip` 日志限频且全程脱敏零秘密。 |

### 6.2 Foundation Checklist（已闭环评审意见）
- [x] 复用 `tk_core::model`、`BookmarkStore`、`SshSession`、`TransferService` 事件解耦模式与 `SftpPanel` 右栏容器。
- [x] 零新第三方依赖（无 SOCKS5 crate、无 `tokio-util`）。
- [x] 对齐真实 `SessionId = u64` 与 `russh 0.65.2` 全部 API 签名。
- [x] 覆写 `russh 0.65.2` **全部 3 个**默认 accept 回调（`forwarded_tcpip`、`forwarded_streamlocal`、`agent_forward`），且 `connect_no_auth` 同步挂空 fail-closed 注册表。
- [x] 保护既有 `SftpPanel` 测试选择器与 `TerminalView` `Ctrl+Shift+U` 拦截。
- [x] `HostResolver` / `TunnelTransport` 内部测试接缝确保超时/非回环/悬挂路径可确定性验证。
- [x] `zh-CN.json` 单语言、术语严格「主机」、暗/浅双主题 CSS token。

### 6.3 Data-Operation Checklist（已闭环评审意见）
- [x] 持久化位置：`bookmarks.json` 内 `Bookmark.tunnels`（既有 `BookmarkStore` 原子写盘与失败回滚）。
- [x] 向后兼容：旧 `bookmarks.json` 缺 `tunnels` 字段由 `#[serde(default)]` 默认为 `[]`。
- [x] 降级提示已登记：`StoreDoc` 无顶层 `schema_version` / 未知字段保真，降级回 M2b 之前旧版本并保存书签会丢弃 `tunnels`。
- [x] 零秘密：规则、运行时状态、事件、日志均不含密码/私钥/令牌；`import_export.rs` 零秘密。
- [x] 写入防线：`upsert_bookmark_validated` 与 `bookmarks_upsert_confirmed_target`（**Stage 1 弹窗前**）均调用 `validate_tunnel_rules`；`save.ts` + `BookmarkFormInput.tunnels` 保真透传；运行中会话不受规则编辑影响（R2 下次连接生效）。
