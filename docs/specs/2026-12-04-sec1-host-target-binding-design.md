# SEC-1：host-owned 凭证目标绑定设计

- 日期：2026-12-04（修订：2026-12-21）
- 状态：已裁定（D1–D8 书面批准 2026-12-21；独立对抗评审 F-1..F-18 已逐项闭环，待独立复审后开工 Task 1）
- 范围：Windows 当前交付；Android 后续对齐
- 依据：`docs/plans/2026-12-04-phase0-closeout.md` R-B2-A-13、F1-R3、F2；`docs/ops/client-security-checklist.md`；`docs/ops/operation-chain-resilience-review.md`；`docs/specs/2026-11-22-tktermial-m2-design.md`；`docs/plans/2026-11-25-host-ux-credentials.md`；`docs/specs/2026-11-24-sync-and-android-design.md`
- 目标读者：实现代理、独立评审代理、验收代理、用户

## 1. 结论摘要

1. **已批准方案**：在加密凭证库内持久化 host-owned 目标快照（host/port/username）与 `host_owned` 标记，把 `credential_id → owner_bookmark_id` 升级为 `credential_id → {owner, target, state, confirmed_at}`；`connection_test` 与 `session_open` 在读取秘密前校验 owner、书签引用、绑定状态与目标；`bookmarks_upsert` 禁止静默改目标；目标变更、共享转 host-owned 与遗留绑定首次确认一律经 Rust 侧原生确认（Win32 `MessageBoxW` + `MB_YESNOCANCEL`），确认对话框位于 WebView 之外。
2. **F1-R3 与 F2 并入**：`connection_test` 必须同时要求 `bookmark.credential_id == Some(id)`；目标不匹配 + 索引缺失的顺序用例必须返回 `credential_target_mismatch`，不得先报 `credential not found`。
3. **旧数据策略（D2 已批准）**：v1 `host_bindings` 升级为 `legacy_unconfirmed`，在用户完成一次原生目标确认前，`connection_test`/`session_open`/`bookmarks_upsert` 拒绝使用或修改（fail closed）。不自动冻结当前书签目标。
4. **关键限定（不得省略，F-3）**：当前 `session_open` 允许 WebView 以 `SessionKind::Local` 指定任意 `shell` 并通过 `session_write` 写入任意输入，等价于同一 Windows 账户下的本地命令执行（可读取进程内存、文件并调用 DPAPI 解密机器库）。**因此即使完成 SEC-1，也不得宣称“可抵御被攻陷 WebView”，也不得暗示“A1 下原生确认构成完整可信边界”**。SEC-1 仅关闭“经应用凭证/书签路径改目标将既有 host-owned 秘密发往新主机”这一具体数据流。
5. **共享凭证不在 SEC-1 范围（D4 已批准，F-4）**：`connection_test` 对无绑定的共享凭证不要求书签或目标；SEC-1 完成后该外泄通道仍在，已单列为 **SEC-2**（见 §15.4），阻塞“抵御被攻陷 WebView”声明。
6. **`connection_test` 首连观测仍发送秘密（F-5）**：`HostKeyConfirm::observe`（`core/src/ssh/hostkeys.rs:110`、`verify_host_key:429`）在 `known_hosts` 无记录时返回 `Ok(true)` 继续认证，因此 SEC-1 后 `connection_test` 对**未记录主机**仍会把认证秘密发给未验证对端（见 §9.1、§15.2）。
7. **原生确认安全例外（D1/D6 已批准，F-1/F-2）**：项目“无原生消息框”规则面向常规 UX；仅 3 类 host-owned 凭证目标敏感操作允许 Win32 `MessageBoxW`（`MB_YESNOCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_APPLMODAL | MB_SETFOREGROUND`，不再使用 `MB_YESNO`）。严禁任何对目标字段的静默截断，超出安全显示上限或含危险 Unicode 控制字符时 fail closed（见 §10.3）。

### 1.1 声明边界

| 声明 | SEC-1 完成后是否成立 | 条件 |
|---|---|---|
| A0：仅能调用凭证/书签类 IPC 的攻击者，无法在未经原生确认的情况下改变既有 host-owned 秘密的发送目标 | 成立 | 原生确认不可伪造且无目标截断；绑定快照与 `host_owned` 标记在加密库内；攻击者无本地 shell、不能读进程内存、不能改写 `vault.json` |
| A0/A2：仅改写 `bookmarks.json` 的 host/port/username 后，host-owned 秘密不会发往新目标 | 成立（仅口令库） | 绑定快照/标记在 age 加密库内，攻击者无主口令；书签改写触发 `credential_target_mismatch` |
| A1（含 `session_open(Local)` / `session_write`）下原生确认构成完整可信边界 | **不成立** | A1 等价同账户本地命令执行，可读内存、操控进程/文件、伪造同账户 UI；见 §4.2–§4.3（F-3） |
| 可抵御被攻陷 WebView | **不成立** | 受 SEC-2（共享凭证）与 SEC-3（本地 shell/RCE）阻塞，见 §15.4（F-4） |
| `connection_test` 不向未验证主机发送秘密 | **不成立** | `HostKeyConfirm::observe` 对无记录主机放行继续认证，见 §9.1 与 §15.2（F-5） |
| 机器绑定（DPAPI）凭证库可抵御同账户其他程序 | **不成立** | DPAPI CurrentUser 对同登录会话内任何进程可用；应用熵是二进制常量，不是秘密；UI 必须显示警示（D8） |
| 被攻陷 WebView 无法使用 host-owned 秘密访问其绑定主机 | **不成立** | `session_open` 对绑定主机仍可用；WebView 可向远端写入任意命令 |
| 共享凭证不会被发往攻击者主机 | **不成立** | 共享凭证无目标绑定；`connection_test` 可无书签调用（SEC-2） |
| 凭证秘密在用户输入时不被 WebView 读取 | **不成立** | 表单在 WebView 内；输入期秘密不受保护 |

结论：SEC-1 是必要修复，但不是“WebView 信任边界成立”的证明。验收报告与 `docs/ops/foundation.md` **只能使用第一、二行的窄声明**。

### 1.2 用户裁定记录（D1–D8，2026-12-21）

| 编号 | 裁定内容 | 结论 | 生效范围 |
|---|---|---|---|
| D1 | 批准 Win32 原生确认作为“无原生消息框”规则的安全例外 | **已批准**（2026-12-21） | 仅限 3 类 host-owned 凭证目标敏感操作：改目标、共享转 host-owned、v1 遗留首次确认；常规 UX 仍禁止原生弹窗 |
| D2 | v1 遗留 host-owned 绑定先阻止使用，直到用户完成一次原生目标确认（fail closed） | **已批准**（2026-12-21） | 不自动冻结当前书签目标 |
| D3 | 首次写入 VaultDoc v2 前强制备份（`vault.json.bak-sec1-<unix_ms>`，`create_new`），备份失败中止保存 | **已批准**（2026-12-21） | 覆盖所有将 v1 文档写为 v2 的入口（见 §12.2，F-6） |
| D4 | 共享凭证不纳入 SEC-1，单列 SEC-2 | **已批准**（2026-12-21） | 文档明确不宣称“抵御被攻陷 WebView”（见 §15.4，F-4） |
| D5 | 目标变更即使输入新秘密仍需原生确认 | **已批准**（2026-12-21） | 表单保存路径不做“新秘密跳过确认”快速通道 |
| D6 | 原生对话框 v1 用 `MessageBoxW` + `MB_YESNOCANCEL`（默认“否”`MB_DEFBUTTON2`、`Esc`/关闭/Cancel 均映射取消；不再使用 `MB_YESNO`）并消除截断/长前缀碰撞 | **已批准**（2026-12-21） | 见 §10.3（F-1、F-2） |
| D7 | 遗留确认入口为主机表单保存 + 预检 + 凭证库提示（不做一次性向导） | **已批准**（2026-12-21） | 见 §11.1、§11.3、§11.5 |
| D8 | 在凭证库/设置显示机器绑定库（DPAPI）“同账户程序可解密”警示 | **已批准**（2026-12-21） | 见 §11.5 |

## 2. 背景与缺陷链

### 2.1 已确认缺陷

| 编号 | 缺陷 | 现状 | 后果 |
|---|---|---|---|
| F1-R1/R2 | `bookmarks_upsert` 可改写 owner 书签的 host/port/username；`connection_test` 与 `session_open` 的目标校验只与“当前书签”比较 | `AppState::upsert_bookmark_validated` 只校验凭证存在与 `owner == bookmark.id`，不校验目标；`ensure_connection_test_credential_target` 与 `SessionService::open_ssh` 都以当前书签字段为准 | 多步调用即可把 host-owned 秘密发往攻击者主机 |
| F1-R3 | `connection_test` 未要求 `bookmark.credential_id == Some(id)` | 只要 `bookmark_id == owner` 且目标一致，即使 owner 书签已改指向其他凭证，仍可使用该 host-owned 凭证 | 削弱 owner 与引用的一致性；与 F1-R2 组合可扩大绕过面 |
| F2 | 目标不匹配 + 索引缺失的顺序无回归用例 | 现有测试只分别覆盖目标不匹配与索引缺失 | 后续重构可能先读索引/秘密，再报“not found”，泄露“凭证存在”信息并改变错误语义 |

### 2.2 现有数据与路径（已核对源码）

- `core/src/credentials.rs`
  - `VAULT_SCHEMA_VERSION = 1`（私有常量）
  - `VaultDoc { schema_version: 1, credentials, host_bindings: HashMap<Uuid, Uuid> }`（私有结构体，`deny_unknown_fields`）
  - `MACHINE_ENVELOPE_SCHEMA_VERSION = 2`
  - `add_host_owned`、`convert_to_host`、`bind_owner`、`unbind`、`owner_of`、`is_host_owned`、`credential_for_owner`、`bindings_snapshot`、`restore_document`（现状拒绝引用不存在凭证的绑定）
  - `save` / `save_locked` 与凭证明文同一文档加密落盘（age 口令或 DPAPI 信封）；`change_master`、`set_master`、`remove_master` 均经 `save_locked` 落盘
- `core/src/model.rs`：`Bookmark { id, name, group_id, host, port, username, credential_id, color, favorite, last_connected_at, tunnels }`
- `core/src/store/bookmarks.rs`：`upsert`、`delete`、`clear_credential`、`touch_last_connected`（`last_connected_at` 直接由后端戳记，**不经过** `bookmarks_upsert`）
- `core/src/ssh/hostkeys.rs`：`HostKeyConfirm::observe`（line 110，`trust_new: false, prompt: None`）；`verify_host_key`（line 429，`None if !confirm.trust_new => Ok(true)`）
- `src-tauri/src/commands.rs`
  - `VAULT_SCHEMA_VERSION = 1`、`VaultFileDoc { schema_version, credentials, host_bindings: HashMap<Uuid, Uuid> }`、`decrypt_vault_doc`、`legacy_vault_doc`、`disk_document_matches_memory`（仅比 `(credential_id, owner)`）、`write_vault_doc`
  - `vault_migrate_legacy`（line 740）：直接调用 `write_vault_doc` + `CredentialStore::from_decrypted`，**绕过 `CredentialStore::save`**
  - `vault_change_master`（line 801）：先 `decrypt_vault_doc` + `disk_document_matches_memory`，再调 `store.change_master`（后者经 `save_locked`）
  - `vault_set_master`（line 948）、`vault_remove_master`（line 984）：直接调 core `set_master`/`remove_master`（经 `save_locked`）
  - `vault_rebuild_with_format`（line 1063）：已显式备份 `vault.json.bak-<suffix>` 后重写空库
  - `vault_add`（line 1367）、`vault_update`（line 1398，`restore_document` 未含 `host_owned`）
  - `upsert_bookmark_validated`（line 1521）：凭证存在 + owner 一致性
  - `delete_credential_locked`（line 1551）、`vault_delete_with_cleanup`（line 1592）、`vault_delete_owned_for_bookmark`（line 1816）：保存失败仅通过 `bind_owner` 恢复 owner
  - `cleanup_orphan_host_bindings`（line 1683）：**现状仅为内部 Rust 辅助函数（仅在单元测试调用），`src-tauri/src/lib.rs` 未注册为 Tauri IPC 命令**
  - `vault_convert_to_host`（line 1753）：保存失败仅调用 `unbind`
  - `connection_test_with_state`（line 2912）、`ensure_connection_test_credential_owner`（line 2784）、`ensure_connection_test_credential_target`（line 2802）；调用 `HostKeyConfirm::observe`（line 2976）
- `src-tauri/src/session.rs`
  - `SessionKind::Ssh { bookmark_id }`、`open_ssh`（line 856）、`ensure_credential_owner`（line 499）
  - `open_local`（line 735）：直接使用调用方传入的 `shell` 路径
- `src-tauri/src/store_commands.rs`：`bookmarks_upsert`、`credentials_add/update/convert_to_host/delete/delete_with_cleanup/delete_owned_for_bookmark`
- `src-tauri/src/lib.rs`：已注册 `vault_list_backups`、`vault_delete_backup` 等；**未注册** `cleanup_orphan_host_bindings`
- `src-tauri/Cargo.toml`：`windows-sys = "0.61"` 已启用 `Win32_UI_WindowsAndMessaging`（无需新增第三方依赖）
- `ui/src/features/connections/store.ts`：`Bookmark` 缺 `tunnels` 字段；`CredentialSummary` 无 `bound_target`/`binding_state`
- `ui/src/features/connections/save.ts`：host-owned 创建/更新与书签 upsert 编排；重建 `Bookmark` 未透传 `tunnels`
- `ui/src/features/connections/ConnectionForm.tsx`：`connection_test` 载荷与内联结果
- `ui/src/features/connections/connect-precheck.ts`：接通前凭证预检
- `ui/src/features/terminal/session.ts`：命令错误 → 稳定失败码映射
- `ui/src/App.tsx`：保存/删除/凭证库/失败恢复入口；`toggleFavorite`（line 1669）调用 `void upsertBookmark({ ...bookmark, favorite: !bookmark.favorite }).then(() => refresh())`，**现状无 `.catch(...)` 错误处理**

### 2.3 当前秘密使用路径（全量）

| 路径 | 是否读取秘密 | 备注 |
|---|---|---|
| `connection_test`（`auth=credential`） | 是 | 从已解锁凭证索引取 `CredentialKind`；首连 `observe` 仍发送秘密（见 §9.1） |
| `session_open` → `open_ssh` | 是 | `bookmark.credential_id` → `CredentialStore::secret` |
| 传输/SFTP/远端管理 | 否 | 使用已打开会话的 session id，不读凭证 |
| `vault_*` 管理命令 | 否 | 不向 IPC 回传秘密；`vault_rebuild` 会备份后清空 |
| M2b 端口转发 | 未实现 | `Bookmark.tunnels` 字段存在，但无隧道命令/运行时 |
| 本地终端/`shell_probe` | 否 | 本地 shell 不使用凭证 |

结论：SEC-1 的强制校验点当前为 `connection_test` 与 `session_open`。M2b 实现时必须复用同一绑定校验，并把隧道规则变更视为敏感操作（见 §15.2）。

## 3. 目标与非目标

### 3.1 目标

1. 在加密凭证库内持久化 host-owned 目标快照与 `host_owned` 标记，绑定/标记与凭证同一文档、同一原子写。
2. 所有使用 host-owned 秘密的路径在读取秘密前完成 owner、书签引用、绑定状态与目标校验；任一不满足即 fail closed。
3. 目标变更、共享转 host-owned 与遗留绑定首次确认必须经 WebView 之外的原生确认（Win32 `MessageBoxW` + `MB_YESNOCANCEL`）；禁止目标截断；取消/不可用/超时/无法完整显示均不改写任何文件。
4. `bookmarks_upsert` 统一 fail closed，不允许静默改目标；多步“解绑→改目标→重绑”被拒绝。
5. 提供 v1→v2 迁移与**全写路径强制备份**、损坏/未来版本/备份恢复重新授权、inert/missing 诊断与显式清理恢复入口。
6. 补齐 F1-R3、F2、`bookmarks_upsert` 改写及 schema 边界测试。

### 3.2 非目标

- 不建立完整的 WebView 沙箱/权限边界；不限制 `session_open(Local)` 或 `session_write`（单列 SEC-3）。
- 不保护共享凭证的跨主机使用（单列 SEC-2）。
- 不改变 `connection_test` 的 `HostKeyConfirm::observe` 首连行为（风险显式声明，见 §9.1 / §15.2）。
- 不阻止被攻陷 WebView 对凭证的删除/覆盖、删除备份（完整性/可用性风险），不阻止其使用 host-owned 凭证访问绑定主机。
- 不防御 DNS/网络层重定向、SSH 服务端被攻陷、进程内存抓取、调试器、同账户恶意程序、OS 级恶意软件。
- 不新增 Android 原生确认；Android 上目标变更/转换 fail closed，后续平台任务补齐。
- 不在本设计内实现 M2b 端口转发；只规定其后续必须遵守的校验规则。
- 不改动书签/凭证的导出导入（当前未实现）；同步 Phase 1 的记录字段在 §12.6 规定。

## 4. 威胁模型

### 4.1 资产

| 资产 | 位置 | 保护 |
|---|---|---|
| 凭证秘密（口令、PEM、密钥口令） | `vault.json` 密文 / 解锁后进程内存 | age 口令或 DPAPI；`Zeroizing` |
| 目标绑定快照与 `host_owned` 标记 | `vault.json` 密文内 | 同凭证库 |
| 书签目标（host/port/username） | `bookmarks.json` 明文 | 无加密；可被同账户进程改写 |
| known_hosts 指纹 | `known_hosts` 明文 | 无加密；SSH 信任记录 |
| 原生确认决定 | 进程内存/审计日志 | 不落秘密、不落目标 |

### 4.2 攻击者分级

| 级别 | 能力 | SEC-1 是否有效 | 说明 |
|---|---|---|---|
| A0 | 只能调用凭证/书签类 IPC，不能开本地会话、不能读写文件、不能读内存 | **有效（窄声明）** | 目标绑定 + 无截断原生确认可阻止既有 host-owned 秘密经应用路径发往新目标 |
| A1 | 任意 IPC，含 `session_open(Local)`、`session_write`、`session_attach` | **不成立完整边界（仅提高应用路径门槛）** | A1 等价同账户本地命令执行：可打开 PowerShell/cmd 读取 `bookmarks.json`、`vault.json`、尝试 DPAPI 解密机器库、尝试读取进程内存或操控同账户窗口。**严禁宣称“A1 下原生确认可信边界成立”** |
| A2 | A1 + 可读写应用数据目录（同账户进程/脚本） | 仅“仅改 `bookmarks.json` 且为口令库”子场景有效 | 口令库的绑定快照仍在 age 密文内，仅改书签会被拦截；机器库可被 DPAPI 解密后整体改写 |
| A3 | A2 + 可读进程内存/调试/注入 | 无效 | 解锁后的秘密在进程内存；任何同账户高权限手段都可取得 |
| A4 | OS 级恶意软件/管理员 | 无效 | 不在客户端应用可防御范围 |

### 4.3 信任边界结论

- **WebView 不是信任边界**。当前 IPC 暴露本地终端创建（任意 `shell`）与输入（任意命令），等价于把同账户本地命令执行能力交给 WebView。
- **原生确认在 A1 下不构成可信边界**：虽然对话框本身在 WebView DOM 之外，A0 攻击者无法合成点击或伪造文本，但拥有 `session_open(Local)` 的 A1 攻击者具备同账户进程能力（读内存/伪造窗口/删备份/解密 DPAPI 机器库）。SEC-1 仅关闭“经应用凭证/书签路径改目标发往新主机”的窄数据流。
- 机器绑定凭证库的威胁模型弱于口令库：DPAPI CurrentUser 只隔离其他用户/其他机器，不隔离同一登录会话内的进程。SEC-1 对机器库仅阻止“仅改书签”的路径，不能阻止“解密 vault 后改绑定”。
- 验收与文档声明**严格限定于 A0（且无本地 shell/无内存读取/无文件写入）与 A2 仅改书签（口令库）**。

### 4.4 原生确认能防住什么

能防住（在 A0 范围内）：
- 被攻陷 WebView 直接调用 `bookmarks_upsert`/专用命令改目标；
- 先解绑、再改目标、再重绑的多步路径；
- 共享凭证转 host-owned 时把绑定冻结到攻击者目标；
- 长前缀碰撞/静默截断导致的“用户未看到完整目标却点确认”（因 §10.3 禁止目标截断）；
- 备份恢复/旧数据导致的旧目标与新书签不一致在未确认前被使用。

不能防住：
- A1 攻击者通过 `session_open(Local)` 执行本地命令、读进程内存、解密 DPAPI 机器库、伪造同账户 UI 或删除备份；
- 用户在原生对话框中误点“是”（社会工程/疲劳点击）；
- `connection_test` 对 `known_hosts` 无记录主机通过 `HostKeyConfirm::observe` 发送秘密；
- 共享凭证的无绑定跨主机使用（SEC-2）；
- 使用 host-owned 秘密访问其绑定主机；
- 输入期秘密被 WebView 读取。

## 5. 现状与缺口

| 检查点 | 当前实现 | 缺口 | SEC-1 处理 |
|---|---|---|---|
| `connection_test` owner | `ensure_connection_test_credential_owner`：host-owned 要求 `bookmark_id == owner` | 缺 `is_host_owned` marker 检查与稳定错误码 | 改为基于 marker + binding；错误码化 |
| `connection_test` 目标 | `ensure_connection_test_credential_target`：只比较当前书签 | 书签被改写即失效 | 改为与加密库内绑定快照比较，且要求书签目标等于快照 |
| `connection_test` 引用 | 无 `bookmark.credential_id == Some(id)` 检查 | F1-R3 | 新增，位于索引查找/秘密读取之前 |
| `connection_test` 首连 | `HostKeyConfirm::observe` 无记录放行 | F-5（仍发秘密） | 明确风险边界，不宣称首连安全；列后续加固 |
| `session_open` owner | `ensure_credential_owner` | 缺 `missing`/状态/目标校验 | 补齐完整校验，位于 `secret()` 之前 |
| `bookmarks_upsert` | 凭证存在 + owner 一致性 | 允许静默改目标 | 新增目标守卫；轻量元数据同样 fail closed（见 §8.5） |
| 共享→host 转换 | `vault_convert_to_host` 只加 owner 绑定；失败仅 `unbind` | 无原生确认/目标快照；失败不回滚 marker | 三阶段 + 原生确认 + 完整快照回滚 |
| 旧数据 | `host_bindings` 只有 owner；无 `host_owned` 标记 | 无目标历史、丢失绑定退化 shared | `host_owned` 标记 + 升级为 `legacy_unconfirmed` |
| 升级备份 | 无 | `vault_migrate_legacy` 绕过 `CredentialStore::save`（F-6） | 统一强制备份 helper（D3），覆盖全部 v1→v2 写路径 |
| 创建 host-owned | `credentials_add(owner_bookmark_id)` 无目标 | 无法建立快照 | 输入增加 `target`；owner 有值必填 |
| 回滚路径 | 仅 `bind_owner` 或缺 `host_owned`（F-7） | 丢失 target/state/marker | 全部改为完整 `credentials + host_bindings + host_owned` 快照 |
| inert/missing 清理 | `cleanup_orphan_host_bindings` 未注册 IPC（F-8） | 无诊断与可执行清理入口 | 新增诊断与显式清理 IPC（含确认与备份） |
| 书签 `tunnels` 保真 | UI `Bookmark`/`save.ts` 丢失 `tunnels` | 保存即清空 | 透传 `previous?.tunnels ?? []` |

## 6. 备选方案与推荐（已按 D1/D6 裁定）

| 方案 | 机制 | A0 下的安全性 | UX | 实现成本 | 结论 |
|---|---|---|---|---|---|
| A. 原生确认 + 不可变绑定 | 目标快照在 vault；变更时 Rust 侧 Win32 `MessageBoxW`（`MB_YESNOCANCEL`）确认，禁截断 | 强（仅 A0；A1 有本地 shell 不成立完整边界） | 每次改目标一次原生对话框；显式安全例外 | 中（`windows-sys` 已有） | **已批准 v1（D1/D6）** |
| B. WebView 内重新输入秘密 | 改目标时要求在 WebView 重输秘密 | 弱：WebView 可读输入 | 高 | 低 | 不作为安全控制 |
| C. Rust 一次性令牌 + 原生输入 | 原生输入窗收秘密/确认并签发短时令牌 | 强（A0 下证明用户在场/知识） | 需自定义原生窗口 | 高 | 后续强化 |
| D. 不可变绑定 + 删旧建新 | 改目标必须删除旧凭证并重输秘密建新凭证 | 中：既有秘密不改目标；新秘密仍经 WebView | 密钥/端口变更体验差 | 低 | **D1 回退路径**（若 Win32 spike 受阻或撤回批准，见 §10.4） |
| E. Windows Hello/系统用户在场 | `UserConsentVerifier` 等 | 强 | 依赖硬件/PIN | 高 | 远期 |

## 7. 数据模型

### 7.1 新增类型

建议新增 `core/src/credential_target.rs`，并由 `core/src/credentials.rs` `pub use`，保持既有导入路径：

```rust
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CredentialTarget {
    pub host: String,
    pub port: u16,
    pub username: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum HostBindingState {
    Confirmed,
    #[default]
    LegacyUnconfirmed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct HostBinding {
    pub owner_bookmark_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<CredentialTarget>,
    pub state: HostBindingState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_at_unix_ms: Option<u64>,
}
```

`HostBinding` 自定义 `Deserialize`：
- JSON 字符串 → v1 遗留形态：`owner = uuid`、`target = None`、`state = LegacyUnconfirmed`、`confirmed_at_unix_ms = None`。
- JSON 对象 → v2 形态；字段严格（`deny_unknown_fields`）；`owner_bookmark_id` 必填。
- 对象缺 `state` 按 `LegacyUnconfirmed` 处理（fail closed）；若同时存在 `target`，因 Legacy 不得有目标而拒绝解析。
- `state == Confirmed` 必须有 `target`；`state == LegacyUnconfirmed` 必须无 `target`；不满足即解析失败（外层统一映射为 `PAYLOAD_PARSE_FAILED` 固定短语，不回显字段名/内容）。
- `confirmed_at_unix_ms` 可选；缺失不影响安全判定。

`CredentialTarget` 校验（创建/重绑/加载/恢复均执行）：
- `host`、`username`：
  - `trim()` 后非空；
  - `chars().count() <= 255` **且** `encode_utf16().count() <= 255`（确保完整显示预算与 Win32 UTF-16 安全边界一致，见 §10.3）；
  - 拒绝所有 C0/C1 控制字符（`U+0000..=U+001F`、`U+007F..=U+009F`）；
  - 拒绝所有 Unicode 双向控制字符（`U+061C`、`U+200E`、`U+200F`、`U+202A..=U+202E`、`U+2066..=U+2069`）；
  - 拒绝所有零宽/不可见格式与填充字符（`U+00AD`、`U+034F`、`U+200B..=U+200D`、`U+2060`、`U+2061..=U+2064`、`U+3164`、`U+FEFF`、`U+E0000..=U+E007F`）；
  - 保存原字符串（不自动 trim），比较按保存值精确匹配。
- `port`：`1..=65535`（`u16` 且非 0）。
- 不做 DNS 解析、不做大小写归一；`HOST` 与 `host` 视为不同目标（保守 fail closed）。
- 不把目标当秘密；但默认仍不写日志（见 §9.5）。

### 7.2 VaultDoc v2

```json
{
  "schema_version": 2,
  "credentials": [
    { "id": "…", "name": "…", "kind": { "Password": { "secret": [ … ] } } }
  ],
  "host_owned": ["credential-uuid"],
  "host_bindings": {
    "credential-uuid": {
      "owner_bookmark_id": "bookmark-uuid",
      "target": { "host": "10.0.0.8", "port": 22, "username": "ops" },
      "state": "confirmed",
      "confirmed_at_unix_ms": 1790000000000
    },
    "legacy-credential-uuid": {
      "owner_bookmark_id": "bookmark-uuid",
      "state": "legacy_unconfirmed"
    }
  }
}
```

- `host_owned: BTreeSet<Uuid>` 是**持久化的 host-owned 标记**，与 `host_bindings` 分离：绑定丢失/损坏时仍能知道该凭证“本应是 host-owned”，从而 fail closed（`binding_state=missing`），而不是静默退化为 shared。
- 归一不变量：加载、迁移、轮换、格式切换与 `restore_document` 统一取 `host_owned ∪ host_bindings.keys()` 归一：
  - v1 无 `host_owned` 字段时由 `host_bindings.keys()` 推导；
  - 只有 binding 没有 marker（binding-only）→ 补 marker；
  - 只有 marker 没有 binding（marker-only）→ 保留 marker，进入 `missing` 状态，使用/引用被阻止。
- 公开 `pub const VAULT_SCHEMA_VERSION: u32 = 2` 与 `pub struct VaultDocument`（见 §7.7），供命令层直接复用，消除镜像结构。
- `ensure_supported_schema_version` 接受 `1..=2`；`0` 与 `>=3` 拒绝为 `Corrupt("unsupported vault version N")`。
- 机器信封 `MACHINE_ENVELOPE_SCHEMA_VERSION` 保持 `2`；信封版本与内部载荷 schema 独立（支持信封 v2 × 载荷 v1 读取、写入时统一写信封 v2 × 载荷 v2）。
- 旧客户端读到 v2 会以 `unsupported vault version 2` 拒绝；这是有意的单向升级。降级路径见 §12.3。
- `host_bindings` 键为 credential id；owner 唯一性在**全部绑定（含惰性记录）**之间强制。

### 7.3 为什么存 vault 而不是书签

- `bookmarks.json` 是明文且可被 `bookmarks_upsert`/同账户进程改写；把快照放书签侧等于让攻击者同时改“当前目标”和“绑定目标”。
- vault 与凭证同一文档、同一原子写；绑定/标记和秘密不会出现“凭证已写、绑定未写”的裂缝。
- age 口令库的绑定快照受主口令保护；仅改书签无法通过校验。机器库的局限见 §4.3。

### 7.4 加载校验、`host_owned` 标记与惰性/缺失记录

`CredentialStore::parse_vault_doc` 成功后执行归一与校验：

1. **标记归一**：v1（无 `host_owned` 字段）取 `host_bindings.keys()`；v2 取 `host_owned ∪ host_bindings.keys()`。
2. `Confirmed` 必须有合法 `target`；`LegacyUnconfirmed` 必须无 `target`；否则 `Corrupt(PAYLOAD_PARSE_FAILED)`。
3. 目标字段按 §7.1 校验；非法即 `Corrupt`。
4. **惰性记录**（`binding` 或 `host_owned` 指向不存在的凭证）：保留并允许加载，使用路径忽略（`secret` 本就失败）；记录 `warn`（仅 id/类型，不含文件内容）；可通过显式诊断/清理入口移除（见 §8.6，F-8）。
5. owner 唯一性在**全部绑定（含惰性记录）**之间校验；重复 owner → `Corrupt`（无法判断哪条有效，fail closed）。恢复入口：恢复升级前备份（§12.3）或重建凭证库。
6. **missing 记录**（`host_owned` 含某凭证 id、凭证存在、但无 `host_bindings` 条目）：允许加载；`binding_state=missing`；`connection_test`/`session_open`/`bookmarks_upsert` 引用该凭证一律拒绝（`credential_binding_missing`，fail closed）。恢复入口见 §8.6（F-8）。
7. 孤儿书签（owner 书签不存在）不导致加载失败；使用路径按“书签不存在”拒绝。

`restore_document(credentials, host_bindings, host_owned)`（保存失败回滚入口）与加载规则对齐：
- 允许惰性记录（凭证不存在）与 missing 标记（`host_owned` 无 binding）；
- 拒绝重复凭证 id、重复 owner（全部绑定，含惰性记录）、`Confirmed` 无目标、`LegacyUnconfirmed` 有目标、非法目标；
- `host_owned` 与 `host_bindings.keys()` 取并集归一后再写入内存；
- 校验失败不改变内存。

### 7.5 Store API 变更

| 现状 | 目标 | 说明 |
|---|---|---|
| `bindings_snapshot() -> HashMap<Uuid, Uuid>` | `HashMap<Uuid, HostBinding>` | 所有调用方更新 |
| 无 | `host_owned_snapshot() -> BTreeSet<Uuid>` | 与 `bindings_snapshot` 一并快照，用于所有回滚路径（F-7） |
| 无 | `document_snapshot() -> (Vec<Credential>, HashMap<Uuid, HostBinding>, BTreeSet<Uuid>)` | 锁内原子获取完整快照，供所有失败回滚复用（F-7） |
| `add_host_owned(c, owner)` | `add_host_owned(c, owner, target, at)` | 创建即 `Confirmed`，同时插入 marker 与 binding |
| `convert_to_host(id, owner)` | `convert_to_host(id, owner, target, at)` | 转换即 `Confirmed`，同时插入 marker 与 binding |
| `bind_owner(id, owner)` | **仅过渡期保留**（Task 2），Task 3 收窄为测试/迁移辅助 | 不得用于保存失败回滚（F-7）；生产回滚一律用 `restore_document` 或 `restore_binding` + marker 恢复 |
| 无 | `restore_binding(id, HostBinding)` | 恢复完整绑定并同步插入 marker |
| 无 | `binding_of(id) -> Option<HostBinding>` | 使用路径读取；missing 时为 `None` |
| 无 | `binding_for_owner(owner) -> Option<(Uuid, HostBinding)>` | **仅返回凭证存在的绑定**（安全判定用；惰性记录不参与使用） |
| `credential_for_owner(owner)` | 保持既有语义 | 返回该 owner 的绑定（含惰性记录，供清理入口使用） |
| 无 | `rebind_target(id, owner, target, at)` | 目标变更；不改 owner |
| 无 | `confirm_legacy_binding(id, owner, target, at)` | 仅 `LegacyUnconfirmed` |
| `owner_of`/`is_host_owned`/`unbind`/`delete` | 语义扩展 | `owner_of` 返回 binding owner；`is_host_owned` = `host_owned.contains(id) || host_bindings.contains_key(id)`；`delete` 同时移除 marker 与 binding |
| `restore_document(credentials, bindings)` | `restore_document(credentials, bindings, host_owned)` | 完整快照恢复；并集归一（F-7） |
| 无 | `remove_inert_bindings(ids)` | 仅移除指向不存在凭证的 binding/marker（显式清理入口用，F-8） |
| `ensure_disk_matches_memory` | 完整比较 | 比较凭证 + `(credential_id, owner, target, state, confirmed_at)` + `host_owned` 集合；序列化失败按不一致处理 |
| 无 | `ensure_v2_upgrade_backup(path, loaded_schema_version, backup_done)` | 公共强制备份 helper（D3/F-6）：`pub fn ensure_v2_upgrade_backup(path: &Path, loaded_schema_version: u32, backup_done: &AtomicBool) -> Result<(), CredError>`，写 `vault.json.bak-sec1-<unix_ms>`（冲突追加 `-<n>`，`create_new`）；仅在备份 `sync_all()` 成功后置 `backup_done = true`。`Arc<CredentialStore>` 内部以 `AtomicU32` 存 `loaded_schema_version`、`AtomicBool` 存 `upgrade_backup_done`；`vault_migrate_legacy` 传入独立局部 `AtomicBool::new(false)` |
| `create`/`create_machine` 与 `from_decrypted`/`from_decrypted_machine` | 增加 `host_owned` 与 `loaded_schema_version` | `create`/`create_machine` 与 `vault_rebuild` 显式传 `loaded_schema_version = 2`（`upgrade_backup_done = true`，不重复备份）；`vault_migrate_legacy` 在已备份 v1 并把磁盘写成 v2 之后，同样传 `loaded_schema_version = 2` 与 `upgrade_backup_done = true`（否则 `upgrade_pending` 会误报且下次保存会误写第二份 `bak-sec1-*`） |

锁序：`binding_for_owner`/`is_host_owned`/`document_snapshot` 若需检查凭证存在性，必须按固定锁序 `vault → host_bindings → host_owned` 获取；命令层锁序为 `credential_reference_gate → AppState vault 槽位 → store vault → store host_bindings/host_owned → bookmarks 文档`。

过渡期（F-11）：Task 2 在原生确认落地前，`vault_convert_to_host` **不得**在无原生确认时标记 `Confirmed`——过渡期仅写入 `LegacyUnconfirmed`（`target: None`）+ marker（保存与使用均被阻止，fail closed）；Task 3 接入原生确认后切换为 `convert_to_host(id, owner, target, at)`。SEC-1 必须 Task 1–6 作为一个交付单元整体完成，任何中间状态不得对外宣称完成。

### 7.6 给 UI 的摘要字段

`CredentialSummary` 增加（非秘密）：

```rust
pub bound_target: Option<CredentialTarget>,
pub binding_state: Option<&'static str>, // "confirmed" | "legacy_unconfirmed" | "missing"
```

- shared：`scope="shared"`、`owner_bookmark_id=None`、`bound_target=None`、`binding_state=None`。
- host-owned（marker 或 binding）：`scope="host"`；`binding_state` 为 `"confirmed"`/`"legacy_unconfirmed"`/`"missing"`；`confirmed` 时 `bound_target` 必有值；`missing` 时 `owner_bookmark_id=None`、`bound_target=None`。
- 新增只读状态/诊断字段：
  - `VaultStatus` 增加 `schema_version: Option<u32>` / `upgrade_pending: bool`（已解锁且 `loaded_schema_version == 1` 时为 `true`，供 UI 显示 F-9 升级提示，不阻塞使用非绑定操作）；`CredentialStore::save_locked` 首次把 v1 写成 v2 且原子 `rename` / 落盘成功后，立即将内存 `loaded_schema_version` 更新为 `2`、`upgrade_backup_done = true`，使 `upgrade_pending` 立刻变为 `false`（重启前不误报）；
  - `vault_list` 必须同时读取 `store.bindings_snapshot()` **与** `store.host_owned_snapshot()`（否则 marker-only 的 `missing` 凭证会被误标为 `shared`）；
  - 新增 `VaultBindingIssue`（仅含 `credential_id`、`owner_bookmark_id`、`kind: "inert_binding" | "inert_marker" | "missing_binding"`，不含目标值/秘密），由新命令 `vault_diagnose_bindings` 返回（见 §8.6，F-8）。

### 7.7 消除命令层镜像文档

现状 `src-tauri/src/commands.rs` 另有一份 `VAULT_SCHEMA_VERSION = 1` 与 `VaultFileDoc { schema_version, credentials, host_bindings: HashMap<Uuid, Uuid> }`（用于 `decrypt_vault_doc`、`legacy_vault_doc`、`disk_document_matches_memory`、`write_vault_doc`、`vault_migrate_legacy`、`vault_change_master`）。

SEC-1 采取**单一真相方案**（Task 1 必须完成）：
- 在 `core` 公开 `VAULT_SCHEMA_VERSION = 2`、`VaultDocument { schema_version, credentials, host_bindings: HashMap<Uuid, HostBinding>, host_owned: BTreeSet<Uuid> }`、`VaultDocument::normalize_and_validate()`、`ensure_supported_schema_version(u32)`、`disk_matches_memory(&self, store: &CredentialStore)` 与 `ensure_v2_upgrade_backup(path: &Path, loaded_schema_version: u32, backup_done: &AtomicBool)`；
- 删除 `commands.rs` 中的 `VaultFileDoc`、`VAULT_SCHEMA_VERSION` 私有镜像与 `HashMap<Uuid, Uuid>` 绑定比较逻辑；
- `legacy_vault_doc` 必须先做结构前置校验（`credentials` 为数组、`host_bindings` 缺省或为 object、**`host_owned` 缺省或为数组**），并**在覆写 `doc.schema_version = VAULT_SCHEMA_VERSION` 之前先提取并保留原始 `schema_version`** 一并返回给调用方，供 `vault_migrate_legacy` 传入 `ensure_v2_upgrade_backup`（严禁因提前覆写为 2 而静默跳过 D3 强制备份）；
- `decrypt_vault_doc`、`legacy_vault_doc`、`vault_migrate_legacy`、`vault_change_master` 全部复用 core 的 `VaultDocument` 与归一化校验（F-12），并复用同一强制备份 helper（F-6）。

## 8. 写入与变更

### 8.1 创建

| 场景 | 入口 | 目标来源 | 绑定状态 | 说明 |
|---|---|---|---|---|
| 新建共享凭证 | `credentials_add`（无 owner） | 无 | 无 | `target` 必须为 `None`，否则拒绝 |
| 新建主机 + 随主机保存 | `credentials_add`（有 owner + target） | 表单 host/port/username | `Confirmed` | 不要求书签已存在；随后 `bookmarks_upsert` 校验书签目标等于绑定快照 |
| 编辑既有 host-owned | `credentials_update` | 不传目标 | 保留原绑定 | 只改名称/材料；不能改目标 |
| 既有共享主机切到 host-owned | `credentials_add`（owner + target） | 表单目标 | `Confirmed` | 新秘密由用户输入；不涉及旧 host-owned 秘密 |

`credentials_add` 规则：
- `owner_bookmark_id` 有值 ↔ `target` 必须为 `Some`；否则拒绝（`target_required`），不写入。
- `owner_bookmark_id` 为空时 `target` 必须为 `None`；否则拒绝。
- `CredentialTarget` 校验失败（含非法端口/超长/控制/bidi/零宽字符）→ 拒绝，不创建凭证、不写 marker/binding。
- `vault_add` 保存失败时，用 `store.document_snapshot()` / `restore_document` 完整回滚（同步回滚 `index`），不得残留 marker/binding（F-7）。

### 8.2 共享转 host-owned（`async fn credentials_convert_to_host`）

因需在 `spawn_blocking` 中等待 Win32 原生确认，`store_commands.rs:363` 的 `credentials_convert_to_host` **必须改为 `async fn`**，避免阻塞同步命令线程（I-3）。三阶段流程：
1. 预检（加 `gate.read` + vault 锁，读取快照后立即释放锁）：
   - 凭证存在且 `host_owned` / `host_bindings` 均不含该 id（若 marker 存在但无 binding → `credential_binding_missing`）；
   - 已绑定同一 owner 且 `state == Confirmed` → 幂等直接返回 summary（不弹框）；
   - 已绑定同一 owner 且 `state == LegacyUnconfirmed` → 转入确认流程（补目标并标 `Confirmed`）；
   - 已绑定其他 owner → `credential_owner_mismatch`；
   - `store.credential_for_owner(owner_bookmark_id).is_none()`（owner 已被其他凭证绑定时在弹框前直接拒绝，避免弹完框才在 Stage 3 报 `host_owner_taken`，I-4）；
   - owner 书签存在且 `credential_id == Some(id)`，且引用该凭证的书签总数恰好为 1；
   - 目标从 owner 书签读取并通过 `CredentialTarget` 校验及 §10.3 可显示性检查。
2. 释放所有锁，调用 `ConfirmationService`（`action=ConvertShared`，`old_target=None`，`new_target=<bookmark target>`）。
3. 确认 `Accepted` 后重新加 `gate.write` + vault 锁，TOCTOU 复核（凭证存在性、绑定状态、`credential_for_owner(owner).is_none()`、owner 书签存在且引用该凭证、引用数 == 1、目标未变），任一变化 → `target_confirmation_stale`；否则保存前取 `document_snapshot()`，调用 `convert_to_host(id, owner, target, at)` + `save`；保存失败调用 `restore_document` 完整恢复 `credentials + host_bindings + host_owned`（F-7；若 `restore_document` 本身失败，锁回 `VaultSlot::Locked` 并清空 `service`）。

### 8.3 目标变更与遗留确认（`async fn bookmarks_upsert_confirmed_target`）

新命令 `bookmarks_upsert_confirmed_target` **必须为 `async fn`**（避免 `spawn_blocking` 冻结同步命令线程，I-3），接受与 `bookmarks_upsert` 相同的完整 `Bookmark` 载荷：
1. 预检（取锁快照后释放锁）：
   - 校验书签引用（凭证存在、owner 规则）；
   - 若新书签引用凭证满足 `is_host_owned(id)` 且 `binding_of(id).is_none()` → `credential_binding_missing`；
   - `binding = binding_for_owner(bookmark.id)`；
   - 若 `binding` 不存在，或新书签**不引用** `binding.credential_id`（切换走）→ 无需确认，直接按普通 upsert 校验执行；
   - 若新书签引用该凭证：
     - `Confirmed && target == new_target` → 无需确认（崩溃恢复/同目标保存）；
     - `LegacyUnconfirmed && target == None` → 需确认（`action=ConfirmLegacy`，`old_target=None`）；
     - `Confirmed && target != new_target` → 需确认（`action=Rebind`，`old_target=Some(old)`）；
   - 需要确认时校验目标可完整显示（§10.3），不可显示 → `target_confirmation_target_not_displayable`。
2. 释放锁后调用 `ConfirmationService`；非 `Accepted` 返回对应错误码，不写入。
3. `Accepted` 后加 `gate.write` + vault 锁，TOCTOU 复核（`binding_for_owner` 的 credential_id/owner/state/target 与预检一致；当前书签存在性、`credential_id`、目标与预检一致；凭证引用校验仍通过），否则 `target_confirmation_stale`。
4. **先持久化绑定，后写书签**（授权先于启用）：
   - 写入前取完整快照 `before = store.document_snapshot()`；
   - `rebind_target` 或 `confirm_legacy_binding`，`save`；
   - 保存失败：`store.restore_document(before)` 完整恢复（失败则锁回槽位 fail closed），返回 `target_binding_save_failed`。
5. 持有 `gate.write` 直接调用 `BookmarkStore::upsert`（**不得**递归调用会再取 `gate` 的公共 `upsert_bookmark_validated`，避免死锁）：
   - 成功 → Ok + 审计日志（无目标/秘密）；
   - 失败 → 调用 `store.restore_document(before)` + `save`：
     - 恢复成功 → `target_binding_not_applied`（全旧）；
     - 恢复失败 → `target_binding_recovery_incomplete`（磁盘为“绑定新、书签旧”，使用路径因目标不一致 fail closed；恢复入口：再次保存——此时绑定已 `Confirmed` 且匹配新目标，无需重复确认——或改回旧目标确认）。

#### 守卫命令完整授权矩阵（F-13）

| 命令 | 调用场景 | 当前状态 | 是否弹原生框 | 失败码 | 写顺序 | 回滚态（保存失败） |
|---|---|---|---|---|---|---|
| `bookmarks_upsert_confirmed_target` | 未解锁 / 凭证不存在 / `target` 校验非法 | 任意 | 否 | `vault locked` / `credential not found` / `invalid target` | 不写 | 无变化 |
| `bookmarks_upsert_confirmed_target` | 引用 `missing` 凭证 | marker-only（无 binding） | 否 | `credential_binding_missing:` | 不写 | 无变化 |
| `bookmarks_upsert_confirmed_target` | 跨 owner 引用 | 他机 host-owned | 否 | `credential_owner_mismatch:` | 不写 | 无变化 |
| `bookmarks_upsert_confirmed_target` | 无 owner 绑定 / 切换走不引用旧绑定 | shared 或不引用 `binding.id` | 否 | 既有引用错误 | 仅书签 | 书签原子回滚（无变化） |
| `bookmarks_upsert_confirmed_target` | 崩溃恢复/同目标保存 | `Confirmed` 且 `target == new` | 否 | 书签写错误 | 仅书签 | 绑定已新/书签旧（fail closed） |
| `bookmarks_upsert_confirmed_target` | 改目标（含 D5 输入新秘密） | `Confirmed` 且 `target != new` | **是**（`Rebind`） | `target_confirmation_*` / `target_binding_*` | 绑定先、书签后 | 完整快照回滚（全旧）；回滚失败则绑定新/书签旧 |
| `bookmarks_upsert_confirmed_target` | 遗留确认（同目标或改目标） | `LegacyUnconfirmed`（`target=None`） | **是**（`ConfirmLegacy`） | 同上 | 绑定先、书签后 | 完整快照回滚（仍 `LegacyUnconfirmed`） |
| `bookmarks_upsert_confirmed_target` | 目标含控制/bidi/零宽或超显示上限 | 任意需确认态 | **否（拒弹）** | `target_confirmation_target_not_displayable:` | 不写 | 无变化 |
| `bookmarks_upsert_confirmed_target` | 非 Windows / 无前台 / 无 owner HWND / 并发 | 任意需确认态 | 否 | `unavailable` / `requires_foreground` / `in_progress` | 不写 | 无变化 |
| `bookmarks_upsert_confirmed_target` | 确认期间状态变化 | 任意需确认态 | 已弹 | `target_confirmation_stale:` | 不写 | 无变化 |
| `credentials_convert_to_host` | 未解锁 / 凭证不存在 / `target` 校验非法 | 任意 | 否 | `locked` / `not found` / `invalid target` | 不写 | 无变化 |
| `credentials_convert_to_host` | 引用 `missing` 凭证 | marker-only | 否 | `credential_binding_missing:` | 不写 | 无变化 |
| `credentials_convert_to_host` | 已被其他 owner 绑定或 owner 已被其他凭证占用 | 他机 host-owned / owner taken | 否 | `credential_owner_mismatch:` / `host_owner_taken` | 不写 | 无变化 |
| `credentials_convert_to_host` | 重复转换（已确认） | 同 owner 且 `Confirmed` | 否（幂等） | 无 | 不写 | 保持 `Confirmed` |
| `credentials_convert_to_host` | 重复转换（遗留未确认） | 同 owner 且 `LegacyUnconfirmed` | **是**（`ConfirmLegacy`） | 同守卫错误 | vault 单文档 | 完整快照回滚（仍 `LegacyUnconfirmed`） |
| `credentials_convert_to_host` | 引用数 != 1 或 owner 未引用 | shared | 否 | 拒绝（需恰好 1 引用） | 不写 | 保持 shared |
| `credentials_convert_to_host` | 目标含控制/bidi/零宽或超显示上限 | 任意需确认态 | **否（拒弹）** | `target_confirmation_target_not_displayable:` | 不写 | 保持原状 |
| `credentials_convert_to_host` | 非 Windows / 无前台 / 无 owner HWND / 并发 | 任意需确认态 | 否 | `unavailable` / `requires_foreground` / `in_progress` | 不写 | 保持原状 |
| `credentials_convert_to_host` | 正常共享转 host-owned | shared，恰好 1 引用 | **是**（`ConvertShared`） | `target_confirmation_*` / `save` 错误 | vault 单文档 | 完整快照回滚（移除 marker+binding，保持 shared） |
| `credentials_convert_to_host` | 确认期间引用/目标变化 | shared | 已弹 | `target_confirmation_stale:` | 不写 | 保持 shared |

### 8.4 `bookmarks_upsert` 目标守卫

`upsert_bookmark_validated` 在凭证引用校验后、写入前执行：

前置判定：若新书签引用的 `credential_id` 满足 `store.is_host_owned(id)` 但 `store.binding_of(id).is_none()` → 直接拒绝 `credential_binding_missing:`。

| 新书签是否引用 `binding.credential_id` | 绑定状态 | 新目标 == 绑定目标 | 结果 |
|---|---|---|---|
| 否（切换走/未引用） | 任意 | 任意 | 允许（旧秘密不会被本主机使用；绑定保留给 owner，后续重绑仍拒绝） |
| 是 | `Confirmed` | 是 | 允许 |
| 是 | `Confirmed` | 否 | 拒绝 `target_change_requires_confirmation:` |
| 是 | `LegacyUnconfirmed` | — | 拒绝 `credential_binding_unconfirmed:`（含同目标保存） |
| 是 | `missing` | — | 拒绝 `credential_binding_missing:` |

### 8.5 轻量元数据与普通编辑裁定（F-10）

核对源码后，轻量更新分为两类：
1. **`last_connected_at`**：由 `BookmarkStore::touch_last_connected`（`core/src/store/bookmarks.rs:116`）直接更新，**不经 `bookmarks_upsert`**；且仅在连接已建立后调用，遗留/缺失状态本就被 `session_open` 拦截，不受影响。
2. **经 `bookmarks_upsert` 的元数据更新**：
   - `toggleFavorite`（`ui/src/App.tsx:1669`）：现状为 `void upsertBookmark(...).then(() => refresh())`（**无 `.catch`**）。
   - `name` / `group_id` / `color`：经 `ConnectionForm` → `persistBookmark` → `upsertBookmark`。

**明确裁定**：**保持 `bookmarks_upsert` 统一 fail closed（不为元数据放宽后端守卫）**。理由：保持后端安全不变量单一（不让遗留/损坏绑定绕过守卫持续落盘），避免出现“部分字段可改、部分拒绝”的复杂绕过面。

对应 UI 必须满足：
- **`toggleFavorite` 严禁静默失败、严禁自动升级守卫或弹原生确认框**：补齐 `.catch`，若返回 `credential_binding_unconfirmed:` / `credential_target_mismatch:` / `credential_binding_missing:` / `target_change_requires_confirmation:`，保持原星标状态并显示非阻塞可操作提示条（动作：“编辑主机并确认目标”，`missing` 为“查看恢复说明”）。
- `ConnectionForm` 内改名称/分组/颜色：用户已显式打开主机表单并点击“保存并确认目标”，按 §11.1 升级守卫确认一次后即可恢复正常。
- 更新凭证材料（`credentials_update`）：不传目标，保留原绑定；保存失败用 `document_snapshot()` + `restore_document` 完整回滚（含 `host_owned`，F-7）。

### 8.6 删除、诊断与 inert/missing 显式清理（F-7、F-8）

核对源码：`cleanup_orphan_host_bindings` 目前未注册为 Tauri IPC 命令。SEC-1 明确补齐以下可执行入口：

| 操作 | 入口（IPC） | 行为 | 失败回滚（统一完整快照） |
|---|---|---|---|
| 删除共享凭证 | `credentials_delete_with_cleanup` | 仅共享；host-owned（含 `missing`）拒绝并提示按主机/诊断入口处理 | `document_snapshot()` + `restore_document` |
| 删除 host-owned（按 owner） | `credentials_delete_owned_for_bookmark` | 任一书签仍引用则拒绝；无引用才删除凭证+marker+binding | `document_snapshot()` + `restore_document` |
| UI 删除主机 | 先 `bookmarks_delete`，再 `credentials_delete_owned_for_bookmark` | 清理失败保留可重试错误条；绑定可能残留为孤儿 | 同上 |
| 诊断绑定问题（**新增 IPC**） | `vault_diagnose_bindings`（只读） | 返回 `Vec<VaultBindingIssue>`：`missing_binding`（凭证存在、marker-only）、`inert_binding`（凭证不存在、有 binding）、`inert_marker`（凭证不存在、有 marker）；仅 id/owner，无目标/秘密 | 只读无写入 |
| 清理孤儿 host-owned（**注册 IPC**） | `cleanup_orphan_host_bindings` | 新增 IPC 薄封装按固定锁序 `gate.write → vault` 加锁；仅处理带绑定且无任何书签引用的存活 host-owned；共享不触碰 | `document_snapshot()` + `restore_document`；回滚失败锁回 `Locked` |
| 清理 inert 记录（**新增 IPC**） | `vault_cleanup_inert_bindings(ids)` | `ids` 为空时 no-op 不备份、不写盘；先全量校验所有 `id` 均不在 `credentials` 中（绝不删存活/共享凭证），再触发写前备份：`bak-inert-<unix_ms>`（冲突追加 `-<n>`，`create_new`；v1 另触发 `bak-sec1-*`）；UI 二次确认 | 备份失败中止；保存失败 `restore_document`（失败锁回 `Locked`） |
| 删除 `missing` 凭证（**新增 IPC**） | `vault_delete_missing_owned(id)` | 仅允许 `is_host_owned(id) && binding_of(id).is_none()`；UI 二次确认；写前强制创建 `vault.json.bak-missing-<unix_ms>`（冲突追加 `-<n>`，`create_new`）；先持 `gate.write` 清书签引用，再删凭证+marker | 清引用失败原样返回；清引用成功但删凭证/保存失败复用 `CredentialDeleteResult::ReferencesClearedDeleteFailed` 且 `restore_document` 完整恢复（失败锁回 `Locked`） |
| 重建 `vault_rebuild` | `vault_rebuild` | 备份旧库→新建空 v2 库→清空书签引用 | 既有恢复流程 |

统一回滚兜底（M-2）：上述全部写路径（含 `vault_add`、`delete_credential_locked`、`vault_delete_owned_for_bookmark`、`cleanup_orphan_host_bindings`、`vault_convert_to_host`、`bookmarks_upsert_confirmed_target`、`vault_cleanup_inert_bindings`、`vault_delete_missing_owned`）若 `restore_document` 本身失败，必须与 `vault_update` 一致：**锁回 `VaultSlot::Locked` 并清空 `service`**（fail closed，提示重新解锁）。

### 8.7 书签字段保真（相邻缺陷）

`ui/src/features/connections/save.ts` 重建 `Bookmark` 时未包含 `tunnels`，`ui/src/features/connections/store.ts` 的 `Bookmark` 接口缺 `tunnels`。同一批修复：
- `store.ts` 增加 `tunnels: TunnelRule[]`；
- `save.ts` 透传 `previous?.tunnels ?? []`；
- 新增回归测试（R24、U9）。

## 9. 校验点与失败语义

### 9.1 `connection_test`

`ConnectionTestAuth::Credential { id, bookmark_id }`，先以 `store.is_host_owned(id)`（marker 或 binding）区分 host-owned 与共享：

1. 凭证库已解锁。
2. `is_host_owned(id)` 为假 → 共享凭证：跳过 3–9，直接索引查找、材料转换、连接（**SEC-2 已知外泄通道**）。
3. `owner = store.owner_of(id)`、`binding = store.binding_of(id)`；任一为 `None` → `credential_binding_missing:`（marker-only）。
4. `bookmark_id == Some(owner)`，否则 `credential_owner_mismatch:`。
5. 按 `bookmark_id` 从书签存储加载书签；不存在 → `credential_binding_missing:`（文案说明 owner 书签不存在）。
6. `bookmark.credential_id == Some(id)`，否则 `credential_not_referenced:`（F1-R3）。
7. `binding.state != Confirmed || binding.target.is_none()` → `credential_binding_unconfirmed:`。
8. 命令参数 `(host, port, username)` 必须等于绑定目标，否则 `credential_target_mismatch:`。
9. 书签当前目标必须等于绑定目标，否则 `credential_target_mismatch:`。
10. 索引查找凭证；缺失 → `credential not found`（保持既有“索引缺失”语义）。
11. 材料转换（`SshAuth::try_from`）与连接。

> [!WARNING]
> **F-5 显式边界**：`connection_test` 使用 `HostKeyConfirm::observe(&known_hosts_path)`（`core/src/ssh/hostkeys.rs:110`）。在 `verify_host_key`（line 429）中，`None if !confirm.trust_new => Ok(true)` 导致对**`known_hosts` 尚无记录的新主机**，握手通过后仍继续执行 SSH 认证并发送秘密（无论是共享凭证还是 host-owned 凭证）。SEC-1 **不改变**该行为，亦**不得**宣称“SEC-1 后 `connection_test` 不向未验证主机发秘密”。缓解建议：首次连接先走交互式 `session_open` 完成指纹确认；后续加固项（纳入 SEC-2 或单独任务）可在 `connection_test` 中对无记录主机禁止携带 `auth=credential`。

F2 顺序用例：构造“目标不匹配 + 索引缺失”，断言返回 `credential_target_mismatch:` 而非 `credential not found`。F1-R3 用例：使用非 UTF-8 密钥证明未进入材料转换/连接。

### 9.2 `session_open`

`SessionKind::Ssh { bookmark_id }` → `open_ssh`：
1. 加载书签；不存在 → `BookmarkNotFound`。
2. `credential_id = bookmark.credential_id`；缺失 → `NoCredential`。
3. `store.is_host_owned(credential_id)` 为假 → 共享凭证（SEC-2 候选），跳到第 5 步。
4. host-owned：
   - `owner = owner_of(credential_id)`、`binding = binding_of(credential_id)`；任一为 `None` → `credential_binding_missing:`；
   - `owner == bookmark_id`，否则 `credential_owner_mismatch:`；
   - `binding.state == Confirmed && binding.target.is_some()`，否则 `credential_binding_unconfirmed:`；
   - 书签目标 == 绑定目标，否则 `credential_target_mismatch:`；
   - 断言 `bookmark.credential_id == Some(credential_id)`（F1-R3 防御检查）。
5. 以上全部通过后才调用 `credentials.secret(credential_id)`。
6. 构造 `SshConfig` 并连接；连接阶段不改变绑定。

### 9.3 其他路径

- 传输、远端管理、SFTP、popout：使用 session id，不读凭证。
- M2b 端口转发（未实现）：实现时必须复用同一 `binding_of` + target 校验，并把 `tunnels` 变更视为敏感操作。

### 9.4 错误码契约

采用 `AppError::CredentialUse(CredentialUseDenial)`，`Display` 以稳定前缀开头（不含秘密/目标值）：

| 前缀 | 语义 | UI 处理 |
|---|---|---|
| `credential_owner_mismatch:` | 凭证属于其他主机 | 编辑主机 |
| `credential_binding_missing:` | host-owned 但无绑定（marker-only/owner 不存在） | 编辑主机/诊断删除或恢复备份 |
| `credential_binding_unconfirmed:` | 遗留未确认/无目标快照 | 编辑主机并保存确认 |
| `credential_target_mismatch:` | 参数/书签目标与绑定不一致 | 编辑主机并重新确认 |
| `credential_not_referenced:` | 书签未引用该凭证（F1-R3） | 编辑主机/重新选择凭证 |
| `target_change_requires_confirmation:` | 普通 upsert 试图改目标 | 仅表单保存自动升级守卫 upsert；`toggleFavorite` 提示用户 |
| `target_confirmation_cancelled:` | 用户取消/Esc/关闭对话框 | 表单保持打开，明确“未保存” |
| `target_confirmation_in_progress:` | 已有确认对话框 | 提示先处理已有对话框 |
| `target_confirmation_unavailable:` | 平台不支持/无 owner HWND/`MessageBoxW` 失败 | fail closed |
| `target_confirmation_requires_foreground:` | 主窗未在前台/不可见 | 提示切到前台重试 |
| `target_confirmation_stale:` | 确认期间书签/绑定变化 | 提示重试 |
| `target_confirmation_target_not_displayable:` | 目标含危险 Unicode 控制字符或超过 `MessageBoxW` 安全显示上限（F-1） | **fail closed**，拒绝弹窗；提示检查主机/用户名长度与特殊字符 |
| `target_binding_save_failed:` | 绑定落盘失败（含强制备份失败） | 主机未变，可重试 |
| `target_binding_not_applied:` | 绑定已回滚，书签未写 | 主机未变，可重试 |
| `target_binding_recovery_incomplete:` | 绑定/书签无法自动对账 | 再次保存完成或恢复备份 |

UI 的 `failureFromCommandError` 必须先匹配以上前缀，再匹配既有 `credential not found`/`has no credential`/`decrypt`。跨语言夹具测试（Rust + Vitest）锁定前缀表。

### 9.5 脱敏与日志

- 错误/IPC 返回：只含 credential id、bookmark id、固定短语；不含 host/port/username、凭证名称、秘密。
- 日志：`target_binding action=<create|convert|rebind|confirm_legacy> result=<ok|denied|cancelled|failed|stale|not_displayable> credential_id=<id> owner=<id> target_changed=<bool> at_unix_ms=<ms>`；默认不记录 host/username。
- 解析错误：统一 `PAYLOAD_PARSE_FAILED`/`ENVELOPE_PARSE_FAILED`。

## 10. 原生确认设计

### 10.1 为什么不能用 WebView 内确认（及 A1 边界重申）

WebView 可被 DOM/JS 控制：A0 下攻击者不能操作 WebView 之外的原生弹窗。**再次重申（F-3）**：在当前允许 `session_open(Local)` 的前提下，A1 级攻击者等价同账户本地命令执行，原生确认**不构成 A1 下的完整可信边界**；它只关闭经应用凭证/书签路径改目标的窄声明。

### 10.2 组件（`src-tauri/src/native_confirm.rs`）

```rust
pub struct TargetConfirmationRequest {
    pub action: TargetConfirmationAction, // Rebind | ConfirmLegacy | ConvertShared
    pub credential_name: String,          // 清洗后；独立上限 128 UTF-16
    pub old_target: Option<CredentialTarget>,
    pub new_target: CredentialTarget,
}

pub enum TargetConfirmationOutcome {
    Accepted,
    Rejected,
    Busy,
    Unavailable,
    RequiresForeground,
    TargetNotDisplayable, // F-1：禁止静默截断，fail closed
}

pub trait TargetConfirmation: Send + Sync {
    fn confirm(&self, request: &TargetConfirmationRequest) -> TargetConfirmationOutcome;
}
```

- `ConfirmationService`：进程内单飞（`AtomicBool` + RAII 复位）；并发第二次返回 `Busy`。
- Windows 生产实现：`Win32MessageBoxConfirmation`。
- 非 Windows：`UnavailableConfirmation`（fail closed）。
- 测试：`FakeConfirmation`；`AppState` 测试装配默认注入 fake，避免 CI 挂起。

### 10.3 Win32 实现与无截断安全显示规约（F-1、F-2、D6）

- **模态与按钮标志（F-2，严禁 `MB_YESNO`）**：
  ```rust
  MB_YESNOCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_APPLMODAL | MB_SETFOREGROUND
  ```
  - 必须取得有效主窗 `hwnd`（`WebviewWindow::hwnd()`，非 `0`）；**若 `hwnd` 无效/不可得，返回 `Unavailable`（fail closed），不得回退 `hwnd = NULL`**。
  - 传入有效 owner `hwnd` 时使用 `MB_APPLMODAL`（对主窗模态）；`MB_DEFBUTTON2` 将默认按钮设为“否”（`IDNO`）；`MB_YESNOCANCEL` 原生启用 `Esc` 与标题栏关闭 `×`。
  - **返回值映射**：
    - `IDYES` → `Accepted`
    - `IDNO` → `Rejected`
    - `IDCANCEL`（含“取消”按钮、`Esc`、标题栏 `×`）→ `Rejected`
    - `0`（API 错误）或其他任何值 → `Unavailable`（fail closed）
- 调用放在 `tauri::async_runtime::spawn_blocking`（`credentials_convert_to_host` 与 `bookmarks_upsert_confirmed_target` 均为 `async fn`，避免冻结同步命令线程，I-3）；`JoinError`/panic 按 `Unavailable` 处理。
- **跨线程 owner `HWND` 与窗口销毁竞态（I-3）**：在 Task 3 Win32 spike 中必须实测工作线程携带主窗 owner `HWND` 调用 `MessageBoxW(..., MB_SETFOREGROUND)` 的模态/置前行为，以及对话框打开期间主窗被关闭/销毁（`Destroyed -> exit(0)`）的竞态是否安全无挂起/崩溃。
- **前台门禁**：显示前检查主窗 `is_focused() && is_visible()`；不满足返回 `RequiresForeground`，不强制抢焦点。
- **无截断与防长前缀碰撞规约（F-1）**：
  1. **禁止静默截断目标字段**：`host`、`port`、`username` 在对话框中**必须 100% 完整显示**，严禁使用 `...` 或字节/字符裁切。
  2. **分字段独立成行**：不把 `host:port/username` 拼成易歧义单行（避免 IPv6 `:`、路径 `/` 或空白伪造边界），改用独立字段行：
     ```text
     TKtermial 安全确认

     凭证：<name>（独立上限 128 UTF-16，超长可显式标注省略）
     当前绑定目标：
       主机：<exact old host>
       端口：<old port>
       用户名：<exact old username>
     新目标：
       主机：<exact new host>
       端口：<new port>
       用户名：<exact new username>

     [非 ASCII 同形字符警示：同时检查 host 和 username（如西里尔 rооt）；若任一含非 ASCII 字符，附加“注意：主机名或用户名包含非 ASCII 字符（可能存在同形字符风险），请逐字核对”（不改变原始比较值）]

     确认后，保存的认证秘密将可用于新目标；旧目标将不再可用。
     目标变更不会自动信任新的 SSH 主机指纹，首次连接仍会按指纹流程确认。
     如果不是你本人修改该主机，请选择“否”或按 Esc 取消。
     ```
  3. **危险字符校验（双重防线）**：构建文本前再次校验 `old_target`/`new_target` 的每个字段不含 C0/C1 控制字符、Unicode Bidi 控制字符（`U+061C`、`U+200E`、`U+200F`、`U+202A..=U+202E`、`U+2066..=U+2069`）、零宽/不可见格式与填充字符（`U+00AD`、`U+034F`、`U+200B..=U+200D`、`U+2060`、`U+2061..=U+2064`、`U+3164`、`U+FEFF`、`U+E0000..=U+E007F`）；发现即返回 `TargetNotDisplayable`（fail closed，绝不静默删字符后让用户误认两个不同目标相同）。
  4. **凭证名称独立限量**：凭证名称非安全关键目标，按可见字符清洗（控制/bidi/零宽/填充字符转义为 `\u{XXXX}`）并限制在 **128 个 UTF-16 码元**内（超出时明确追加 `（已省略 N 字符）`），确保攻击者无法用超长凭证名把目标行挤出视野。
  5. **整体显示上限与注记预算策略（I-1，fail closed）**：固定 `MAX_MESSAGE_BOX_UTF16 = 2048` UTF-16 码元。单目标字段约束为 `host ≤ 255 UTF-16`、`port ≤ 5 UTF-16`、`username ≤ 255 UTF-16`（双目标合计 ≤ 1030 UTF-16，远低于 2048）。
     - 若含非 ASCII 字符（`host` 或 `username`），先尝试附加逐字符码点注记（`\u{XXXX}`）；
     - 若附加逐字符码点注记后总 UTF-16 长度 `> 2048`，**丢弃逐字符注记，改为保留 100% 完整未截断的 `host`/`port`/`username` 并附加汇总警示**（“含 N 个非 ASCII 字符，已省略逐字符码点注记，请逐字核对”），避免合法非 ASCII 目标因注记膨胀误撞限；
     - 仅当**不含逐字符注记**的完整文本仍 `> 2048` 时，**拒绝调用 `MessageBoxW` 并返回 `TargetNotDisplayable`**。
  6. **长前缀碰撞保障**：由于两个 ≥200 字符前缀相同、仅尾部不同的合法目标均 ≤255 UTF-16，在 2048 预算内必完整显示且无任何省略；若仍突破 2048，则 fail closed 拒绝确认——不存在“用户看到相同前缀而误点是”的窗口。
  7. **`old_target` 撞限/不可显示的可执行逃生入口（I-1）**：若历史 `old_target` 因含禁用字符或超长导致 `TargetNotDisplayable`，用户不会被死锁——UI 提示用户可在主机表单将该主机“切换走”为其他凭证或无凭证（普通 upsert 走 §8.4“切换走”分支，允许保存），然后经 `credentials_delete_owned_for_bookmark` / `cleanup_orphan_host_bindings` 删除旧 host-owned 凭证，或恢复备份。
  8. **纯函数可测性**：`build_confirmation_text(req) -> Result<String, TargetNotDisplayable>` 与 `format_message_box_wide` 为纯函数，供 Task 3 单测覆盖全部边界（R31）。
  - 遗留确认（`old_target=None`）时改显示“确认后该凭证的目标将固定为此主机”；共享转 host-owned 时增加“该共享凭证将转为仅此主机使用”。
  - 不在对话框显示秘密；不写 `known_hosts`。

### 10.4 安全例外与 D1 回退路径（F-11）

- D1（2026-12-21）已批准 Win32 `MessageBoxW` 作为安全例外（写入 `docs/design/design-spec.md`），仅限 3 类操作；常规 UX 仍禁止原生消息框。
- **回退路径（D1 受阻/撤回时）**：若 Task 3 Win32 spike 发现不可解的模态/句柄/显示问题，或用户撤回 D1 批准：
  - 退回 **方案 D**：改目标/确认遗留/转换改为“删除旧凭证并重新输入秘密建新凭证”；
  - 保留 Task 1/2 的加密绑定校验与 fail-closed 拦截（仍可防静默多步改写）；
  - 同步收缩声明为“不阻止 WebView 读取重输的新秘密，不提供原生确认保护”。

### 10.5 其他确认方案

| 方案 | 说明 | 取舍 |
|---|---|---|
| Win32 `MessageBoxW`（`MB_YESNOCANCEL`） | 最简单、已有依赖、应用模态、支持 Esc/× | **已批准 v1**；视觉不随主题；按钮 OS 本地化 |
| Win32 `TaskDialogIndirect` | 自定义按钮/布局 | 后续可选替换（COM/结构体复杂） |
| OS CredUI | 原生输入口令 | 仅口令凭证 |
| 自定义 Win32 输入窗 | 方案 C 载体 | 成本高，后续强化 |
| 第二 Tauri 窗口 | 仍是 WebView | 不作为安全控制 |

## 11. UI 行为

### 11.1 主机编辑表单

- 认证区显示绑定状态：
  - `已绑定目标：<host>:<port> / <username>`（`confirmed`）；
  - `目标尚未确认`（`legacy_unconfirmed`）；
  - `凭证目标绑定缺失`（`missing`，说明需从诊断入口删除或恢复备份）；
  - `未绑定目标`（shared）。
- 目标变化或遗留未确认时显示内联提示，保存按钮文案切为“保存并确认目标”。
- 保存流程（含 D5 即使输入新秘密仍需确认）：
  1. 正常 `bookmarks_upsert`；
  2. 若返回 `target_change_requires_confirmation:` 或 `credential_binding_unconfirmed:`，自动调用 `bookmarks_upsert_confirmed_target`（同一载荷）；
  3. 取消 / Esc / × → 表单保持打开，显示“目标未确认，主机未保存”；
  4. `target_confirmation_target_not_displayable:` → 显示明确错误说明（检查目标长度或特殊字符）；若系历史 `old_target` 不可显示，提示可执行逃生路径：将该主机切换为其他凭证或无凭证并保存，再清理旧 host-owned 凭证（或恢复备份）（I-1）；
  5. 成功 → 关闭表单并刷新。
- 新建主机：`credentials_add` 传 `target`；正常 upsert 匹配绑定，不弹框。
- 切换走 host-owned（改用共享/不配置）：普通 upsert 允许；成功后既有清理逻辑删除旧 owned 凭证。
- 轻量星标 `toggleFavorite`：见 §8.5（不升级守卫、不弹原生框、不静默失败）。

### 11.2 测试连接

- 表单目标改变且使用已绑定凭证时返回 `credential_target_mismatch:`/`credential_binding_unconfirmed:`，显示具体提示。
- 输入明文新秘密时可对新目标测试；保存时仍需按 D5 确认目标变更。
- 提示风险（F-5）：若测试目标尚无 `known_hosts` 记录，提示“首次测试将向未记录主机发起认证，建议先直接连接确认指纹”。

### 11.3 接通前预检

| 条件 | `ConnectBlockReason` |
|---|---|
| host-owned 且 `binding_state='missing'` | `bindingMissing`（诊断删除或恢复备份） |
| host-owned 且 `binding_state='legacy_unconfirmed'` / 缺 `binding_state` / 缺 `bound_target` | `bindingUnconfirmed` |
| host-owned 且 `bound_target` 与书签目标不一致 | `targetMismatch` |
| 凭证缺失/悬空/跨 owner | `missingCredential`/`danglingCredential` |

预检只用于 UX，后端独立校验。

### 11.4 会话失败

新增 `FailureCode`（Rust + `ui/src/features/terminal/session.ts`）：

| code | 摘要（zh-CN） | 动作 |
|---|---|---|
| `credential_binding_unconfirmed` | 凭证目标尚未确认 | `editHost` |
| `credential_target_mismatch` | 凭证目标与绑定不一致 | `editHost` |
| `credential_not_referenced` | 凭证未被所属主机引用 | `editHost` |
| `credential_binding_missing` | 凭证目标绑定缺失 | `editHost` |

`failureFromCommandError` 先匹配 §9.4 全部前缀（含 `target_confirmation_target_not_displayable:`），再匹配既有文案。

### 11.5 凭证库与设置（D7、D8、F-8、F-9）

- 共享凭证列表不变。
- “遗留随主机凭证”区域显示 `binding_state='legacy_unconfirmed'` 且 owner 存在的条目：点击打开主机表单（D7）。
- “绑定异常与诊断”区域（调用 `vault_diagnose_bindings`，F-8）：
  - `missing_binding`：显示“绑定缺失”，提供“恢复备份说明”与“备份并删除该凭证”（调 `vault_delete_missing_owned`，二次确认）；
  - `inert_binding` / `inert_marker`：显示“孤立绑定记录（对应凭证已不存在）”，提供“备份并清理”（调 `vault_cleanup_inert_bindings`，二次确认）；
  - 既有孤儿存活 host-owned 仍走 `cleanup_orphan_host_bindings`。
- **v1→v2 待升级提示（F-9）**：当 `VaultStatus.upgrade_pending === true` 时，在凭证库顶部显示非阻塞提示：“当前凭证库为 v1 格式。下次任何保存（含共享凭证变更或修改主口令）将先备份为 `vault.json.bak-sec1-<时间戳>` 并单向升级为 v2，升级后旧版本客户端将无法读取。”
- **机器绑定库警示（D8）**：当 `VaultStatus.key_source === 'machine'` 时，在凭证库与设置页显示显著警示：“机器绑定库（Windows DPAPI）仅隔离其他用户/设备，**同一 Windows 账户下的其他程序仍可解密本库**。如需更强保护，请设置主口令。”

## 12. 迁移、备份与回滚

### 12.1 v1→v2 读取与触发条件（F-9）

- v1 文档：`schema_version` 缺省或 1；无 `host_owned`；`host_bindings` 值为 UUID 字符串 → `LegacyUnconfirmed` + `target: None`；`host_owned` 由 `host_bindings.keys()` 推导。
- 解锁只读，不写盘。
- **全局升级触发点（明确告知，F-9）**：任何在 v1 已加载库上执行的**首次写入**都会触发整库 v1→v2 升级——包括添加/更新**共享凭证**、重命名凭证、host-owned 变更、`vault_migrate_legacy`、`vault_change_master`、`vault_set_master`、`vault_remove_master`。
  - 备份失败时该次保存**立即中止**，磁盘维持 v1 不变（不会发生数据锁死或无备份升级）；
  - 备份并写入 v2 成功后，旧 v1 客户端将无法打开 `vault.json`（`unsupported vault version 2`）。

### 12.2 全写路径强制备份（D3、F-6）

所有把磁盘 v1 文档写为 v2 的入口**必须**调用同一个公共 helper `ensure_v2_upgrade_backup(path, loaded_schema_version, backup_done)`：

1. `CredentialStore::save` / `save_locked`（覆盖 `vault_add`、`vault_update`、`vault_delete*`、`vault_convert_to_host`、守卫 upsert、`cleanup_orphan_host_bindings`、**以及** `vault_change_master`、`vault_set_master`、`vault_remove_master`）；
2. `vault_migrate_legacy`（`src-tauri/src/commands.rs:740`，原直接调用 `write_vault_doc` 绕过 `CredentialStore::save` —— **必须**在调用 `write_vault_doc` 前调用同一 helper，且 `write_vault_doc` 写 v2 文档）；
3. `vault_rebuild_with_format`：已显式创建 `vault.json.bak-<suffix>` 后覆盖新空 v2 库，传 `loaded_schema_version = 2`，不重复双备份。

helper 契约：
- 仅当 `loaded_schema_version == 1 && !upgrade_backup_done` 时执行；
- 读取磁盘原样密文，在同目录以 `create_new` 写入 `vault.json.bak-sec1-<unix_ms>`（冲突追加 `-<n>`），刷盘完成后置 `upgrade_backup_done = true`；
- 备份失败立即中止本次写盘并返回 `io`（`target_binding_save_failed:` 或 `VaultErrorCode::Io`），磁盘保持 v1 原样；
- 备份仍为 age 密文或 DPAPI 信封，不含明文秘密。

### 12.3 降级与旧备份回滚重新授权（F-14）

- 旧客户端（v1）读 v2：`unsupported vault version 2` 拒绝解锁。降级步骤：停止应用 → 将 `vault.json.bak-sec1-*` 复制回 `vault.json` → 用旧版打开。
- **恢复旧备份后强制重新授权（禁止静默绕过）**：
  - 恢复 **v1 备份**（`vault.json.bak-sec1-*`）：所有绑定回到 `LegacyUnconfirmed`（`target=None`），使用与 `bookmarks_upsert` 均被阻止，必须重新完成原生目标确认；
  - 恢复 **旧 v2 备份**（`vault.json.bak-*`）：若某 host-owned 绑定目标与当前 `bookmarks.json` 目标不一致，使用路径返回 `credential_target_mismatch:` fail closed；用户可在主机表单查看双方目标后重新原生确认或改回旧目标；
  - 恢复 **旧 `bookmarks.json` 备份**：书签目标与当前 v2 绑定目标不一致 → 同样 fail closed，需重新确认；
  - 应用内不新增“一键恢复备份”命令；`vault_delete_backup` 仍可被 A1 调用，备份是恢复辅助，不是安全边界。

### 12.4 损坏与未来版本

| 情况 | 行为 | 恢复 |
|---|---|---|
| `schema_version` 0 或 ≥3 | `Corrupt("unsupported vault version N")`，不解锁、不写盘 | 升级客户端或恢复备份 |
| 缺必需字段/未知字段 | `Corrupt(PAYLOAD_PARSE_FAILED)`，不回显字段 | 恢复备份/重建 |
| `Confirmed` 无 target / `LegacyUnconfirmed` 有 target | `Corrupt(PAYLOAD_PARSE_FAILED)` | 恢复备份/重建 |
| 非法目标（端口 0/控制/bidi/零宽/超长） | `Corrupt` | 恢复备份/重建 |
| owner 重复（全部绑定，含惰性） | `Corrupt` | 恢复备份/重建 |
| marker-only（`missing`） | 加载成功，`binding_state=missing`；使用/引用拒绝 | 恢复备份或 `vault_delete_missing_owned` |
| binding-only | 加载归一补 marker | 无需操作 |
| 惰性记录（凭证不存在） | 加载成功；使用忽略 | `vault_diagnose_bindings` + `vault_cleanup_inert_bindings` |
| 书签文件损坏 | 既有隔离/备份流程 | 恢复书签备份；不一致则重新确认 |

### 12.5 旧绑定策略（D2 已批准）

采用策略 A：**阻止直到原生确认**（`legacy_unconfirmed`）。不自动冻结当前书签目标。

### 12.6 同步 Phase 1 影响

- 同步凭证记录必须包含 `host_owned`、`owner_bookmark_id`、`bound_target`、`binding_state`、`confirmed_at`。
- 新设备导入 host-owned 凭证时，本地无匹配目标书签须经原生确认。
- 冲突副本不得将同一凭证绑定到两个 owner。

## 13. 数据操作与失败矩阵

### 13.1 资产表

| 资产 | 格式/schema | 位置 | 加密 | 写入者 | 备份 | 同步 | 版本 |
|---|---|---|---|---|---|---|---|
| 凭证+绑定+marker | `VaultDocument` v2 | `vault.json` | age 口令或 DPAPI 信封 | `CredentialStore::save`、`vault_migrate_legacy`、`vault_rebuild` | `vault.json.bak-sec1-*`（强制）、`bak-inert-*`、`bak-missing-*`、`bak-*` | Phase 1 | 1→2 |
| 书签 | `bookmarks.json` | 数据目录 | 无 | `BookmarkStore::upsert/delete/clear_credential/touch_last_connected` | 损坏隔离/重建备份 | Phase 1 | 既有 |
| known_hosts | 文本 | 数据目录 | 无 | `KnownHosts` | 无 | 不同步 | 既有 |
| 原生确认请求 | 内存 | 进程 | 不落盘 | `ConfirmationService` | 无 | 不同步 | 无 |
| 审计日志 | 文本 | 日志 | 无秘密/无目标 | `log` | 无 | 不同步 | 无 |

### 13.2 操作矩阵

| 操作 | 入口 | 门禁 | 写路径 | 确认 | 原子性/回滚（统一完整快照） | 失败后状态 | 恢复入口 |
|---|---|---|---|---|---|---|---|
| 创建共享凭证 | `credentials_add` | 解锁 | vault（v1 触发强制备份） | 无 | `document_snapshot` + `restore_document` | v1 保持/无变化 | 重试 |
| 创建 host-owned | `credentials_add` + target | 解锁；target 合法 | vault（v1 触发强制备份） | 无（新秘密） | `document_snapshot` + `restore_document` | 无变化 | 重试 |
| 转换共享→host | `credentials_convert_to_host` | §8.2/§8.3 矩阵 | vault（v1 触发强制备份） | 原生（禁截断） | `document_snapshot` + `restore_document` | 保持 shared | 重试 |
| 改目标 / 确认遗留 | `bookmarks_upsert_confirmed_target` | §8.3 矩阵 | vault 先、书签后 | 原生（禁截断） | 完整快照回滚 | 全旧或绑定新/书签旧 | 再次保存/恢复备份 |
| 普通保存（含元数据） | `bookmarks_upsert` | §8.4/§8.5（统一 fail closed） | 书签单文件 | 无 | 书签原子写回滚 | 无变化 | 表单保存确认 |
| 星标切换 | `toggleFavorite` → `bookmarks_upsert` | 同上（无自动升级） | 书签单文件 | 无 | 失败回退 UI 并提示 | 无变化 | 点击提示去编辑主机 |
| `last_connected_at` | `touch_last_connected` | 已建会话 | 书签单文件 | 无 | 既有 | 无变化 | 自动 |
| 使用 `connection_test` | IPC | §9.1（含 observe 边界） | 只读 | 无 | 不写 | 拒绝无秘密/无网络 | 编辑主机/确认 |
| 使用 `session_open` | IPC | §9.2 | 只读 | 无 | 不写 | 拒绝无秘密/无网络 | 编辑主机/确认 |
| 删除共享凭证 | `credentials_delete_with_cleanup` | 解锁；非 host-owned | 书签清引用→vault | UI 二次确认 | 完整快照回滚 | 两阶段状态码 | 重试删除 |
| 删除 host-owned | `credentials_delete_owned_for_bookmark` | 解锁；无引用 | vault（v1 触发强制备份） | UI 确认 | 完整快照回滚 | 书签已删/凭证残留 | 重试清理 |
| 孤儿存活清理 | `cleanup_orphan_host_bindings`（注册 IPC） | 解锁；无引用 | vault | UI 确认 | 完整快照回滚 | 原样 | 重试 |
| 诊断绑定 | `vault_diagnose_bindings` | 解锁 | 只读 | 无 | 不写 | 只读 | — |
| 清理 inert 记录 | `vault_cleanup_inert_bindings` | 解锁；仅不存在凭证 | `bak-inert-*`→vault | UI 二次确认 | 备份失败中止；完整快照回滚 | 原样 | 重试/恢复备份 |
| 删除 missing 凭证 | `vault_delete_missing_owned` | 解锁；仅 marker-only | `bak-missing-*`→清引用→vault | UI 二次确认 | 备份失败中止；完整快照回滚 | 原样/引用已清 | 重试/恢复备份 |
| 旧库迁移 | `vault_migrate_legacy` | 空口令可解；新口令 | **强制 `bak-sec1-*`→v2** | UI 二次确认 | 备份失败中止；旧库保留 | Locked（v1） | 重试 |
| 主口令轮换/切换 | `vault_change/set/remove_master` | 磁盘解密+完整一致（含归一） | `save_locked`（**v1 强制 `bak-sec1-*`**）→v2 | UI 二次确认 | 失败恢复旧 key | 旧库保持 | 重试 |
| 备份并重建 | `vault_rebuild` | Locked；新口令 | `bak-*`→新空 v2 库→清引用 | UI 二次确认 | 既有回滚（不双备份） | 旧库或新空库+备份 | 备份恢复 |
| 恢复备份 | 手工复制 | 无 | 覆盖 | runbook | 复制前人工备份 | 按 §12.3 阻止未授权目标 | 原生重新确认 |

### 13.3 失败矩阵

| 步骤 | 失败模式 | 停在哪个状态 | 恢复入口 | 可审计性 | 重试安全性 |
|---|---|---|---|---|---|
| 强制备份（F-6/F-9） | 磁盘满/权限不足/`create_new` 冲突 | v1 原样未改 | 释放空间/修权限后重试 | `io` | 安全 |
| 原生确认 | 用户取消/Esc/×（`MB_YESNOCANCEL`） | 绑定旧、书签旧 | 重新保存 | `cancelled` | 安全 |
| 原生确认 | 无法完整显示/含 bidi/控制/零宽/填充（F-1） | 无变化（拒弹） | 修改/检查目标字符或长度；若 `old_target` 不可显示，先“切换走”凭证保存后清理旧 host-owned 或恢复备份 | `not_displayable` | 安全 |
| 原生确认 | 非 Windows/无前台/无 owner HWND | 无变化 | 切前台/平台支持 | `unavailable`/`requires_foreground` | 安全 |
| 原生确认 | 并发第二次 | 无变化 | 处理已有对话框 | `busy` | 安全 |
| 原生确认 | 确认期间书签/绑定变化 | 无变化 | 重试（显示新目标） | `stale` | 安全 |
| 绑定保存 | vault 写失败 | 完整快照内存回滚、书签未写 | 重试保存 | `save_failed` | 安全 |
| 书签写入 | 书签原子写失败 | 完整快照回滚；若回滚失败则绑定新/书签旧 | 再次保存（无需再确认）或改回旧目标确认 | `not_applied`/`recovery_incomplete` | 安全 |
| `toggleFavorite`（F-10） | 遗留/缺失/目标不一致 | 星标不变 | 点击提示打开表单确认/诊断 | 前端提示 | 安全 |
| 恢复旧 v1 备份（F-14） | 回到 `legacy_unconfirmed` | 使用与修改被阻止 | 表单原生确认 | `unconfirmed` | 安全 |
| 恢复旧 v2/书签备份（F-14） | 目标与当前不一致 | 使用被阻止 | 表单重新确认或改回目标 | `target_mismatch` | 安全 |
| inert/missing 清理（F-8） | 备份失败或写盘失败 | 原样 | 修权限/空间后重试 | `io` | 安全 |
| `vault_migrate_legacy`（F-6） | 备份失败或写盘失败 | v1 保持 Locked | 修权限/空间后重试 | `io` | 安全 |
| `vault_update` 回滚失败 | 内存与磁盘不确定 | 槽位锁回 Locked | 重新解锁 | error 日志 | 安全 |

### 13.4 A-E 韧性审查

- **A. 审查范围**：host-owned 凭证从创建、转换、目标变更、迁移、轮换到使用、诊断清理、备份恢复全链路。
- **B. 异常矩阵**：见 §13.3。
- **C. 致命缺陷清单**：
  1. 未修复前：目标快照缺失，书签改写即外泄（F1-R1/R2）。
  2. 共享凭证无绑定（SEC-2，未闭环）。
  3. WebView 可开本地 shell 等价 RCE（SEC-3，未闭环；A1 下原生确认非可信边界）。
  4. `connection_test` 首连 `observe` 仍发送秘密（F-5，未闭环）。
  5. 机器绑定库 DPAPI 同账户可解密（架构级，D8 警示）。
- **D. 技能映射**：安全/数据操作→`client-security-checklist.md`；恢复审查→`operation-chain-resilience-review.md`；门禁块→`project-lifecycle/references/foundation-gate-block.txt` 与 `data-operation-gate-block.txt`（F-17）。
- **E. 放行条件（F-16）**：五条门禁全绿 + 全部测试 ID 通过 + **W1–W8 全部实机通过（任一项未实机执行即 `BLOCKED`，`foundation.md` 保持 `⚠️`，严禁宣称 SEC-1 完成/PASS）** + 独立评审附两份门禁块且无未闭环 Foundation/Critical。

## 14. 测试矩阵（与计划 1-to-1 对齐，F-18）

### 14.1 Core（Task 1：`core/tests/credentials.rs` + `core/src/credential_target.rs`）

| ID | 场景 | 期望 | 对应 Findings |
|---|---|---|---|
| C1 | v2 创建 host-owned + target，save/open | 绑定 owner/target/state/时间往返一致 | — |
| C2 | v1 文档（缺 `host_owned` + 裸 UUID 绑定） | 解析为 `LegacyUnconfirmed`、`target=None`、推导 marker，可保存为 v2 | F-15 |
| C3 | v2 序列化 | `schema_version=2`、`host_owned` 数组、`host_bindings` 对象、`Confirmed` 带 target、`LegacyUnconfirmed` 无 target | F-15 |
| C4 | 版本边界：`schema_version=0` 与 `schema_version=3` | `Corrupt("unsupported vault version N")`，文件不变 | F-15 |
| C5 | 非法 schema：缺必需字段（如 `owner_bookmark_id`）、顶层/绑定未知字段、`Confirmed` 无 target、`LegacyUnconfirmed` 有 target | `Corrupt(PAYLOAD_PARSE_FAILED)`，不回显字段名/内容 | F-15 |
| C6 | owner 重复（含惰性绑定参与唯一性） | `Corrupt`，不改变内存 | F-15 |
| C7 | 惰性记录（binding 或 marker 指向不存在凭证） | 加载成功、使用忽略、`restore_document` 保留、`remove_inert_bindings` 仅删指定惰性项 | F-8、F-15 |
| C8 | `add_host_owned` 缺/非法 target、重复 owner、重复 id | 拒绝，不留下凭证/marker/binding | — |
| C9 | `convert_to_host` 带 target | 写 marker+binding 且 `Confirmed`；幂等同 owner；其他 owner/missing 拒绝 | — |
| C10 | `rebind_target`/`confirm_legacy_binding` | 仅正确 owner/状态，更新 target/state/时间 | — |
| C11 | `restore_binding`/`restore_document` | 完整 `credentials + host_bindings + host_owned` 恢复；非法快照拒绝 | F-7 |
| C12 | `ensure_disk_matches_memory` | 比较完整绑定 + `host_owned` 集合；目标/状态/marker 不同即不一致；序列化失败按不一致 | F-12 |
| C13 | 首次 v2 保存备份（含无关共享凭证保存触发 v1→v2） | `create_new` 生成 `vault.json.bak-sec1-<unix_ms>`；备份失败中止且 v1 不变；二次保存不重复备份 | F-6、F-9 |
| C14 | 机器信封 v2 × 载荷 v1 与信封 v2 × 载荷 v2；非法信封版本/格式/key_source | v1/v2 载荷往返与升级正常；非法信封拒绝 | F-15 |
| C15 | `change_master`/`set_master`/`remove_master` | v1 归一化 `host_owned ∪ host_bindings.keys()`、触发强制备份、保留完整绑定/目标/marker | F-6、F-12 |
| C16 | `host_owned` 标记 | v2 往返保留；marker-only 为 `missing` 且使用拒绝；binding-only 归一补 marker；`delete` 同时移除 | F-15 |
| C17 | `CredentialTarget` 边界 | 端口 `0`、空/空白、>255 字符或 >255 UTF-16、C0/C1 控制、Bidi 控制、零宽/不可见字符均拒绝；大小写/空白精确比较 | F-1、F-15 |

### 14.2 Rust 命令/会话/原生确认（Task 2 & Task 3）

| ID | 归属 | 场景 | 期望 | 对应 Findings |
|---|---|---|---|---|
| R1 | T2 | `connection_test` owner 矩阵 | 跨 owner 拒绝；owner 匹配通过；共享通过 | — |
| R2 | T2 | `connection_test` 目标矩阵 | 参数/书签任一与绑定不一致 → `credential_target_mismatch:` | — |
| R3 | T2 | F1-R3 | `bookmark.credential_id != Some(id)` → `credential_not_referenced:`，不读索引/秘密 | — |
| R4 | T2 | F2 顺序 | 目标不匹配 + 索引缺失 → `credential_target_mismatch:` | — |
| R5 | T2 | 遗留未确认 | `credential_binding_unconfirmed:`，不读秘密 | — |
| R6 | T2 | 绑定缺失 | `credential_binding_missing:`，不读秘密 | — |
| R7 | T2 | `session_open` 目标不匹配 | `credential_target_mismatch:`（非 UTF-8 密钥证明未转换） | — |
| R8 | T2 | `session_open` 遗留未确认 | `credential_binding_unconfirmed:` | — |
| R9 | T2 | `session_open` 正向 | 匹配目标/绑定 → 进入拨号阶段 | — |
| R10 | T2 | `bookmarks_upsert` 改目标 | `target_change_requires_confirmation:`，书签不变 | — |
| R11 | T2 | 解绑→改目标→重绑 | 重绑拒绝；秘密不使用 | — |
| R12 | T2 | 切换走 + 改目标 | 允许；旧凭证未引用 | — |
| R13 | T2 | 遗留同目标保存与轻量元数据 upsert | 均返回 `credential_binding_unconfirmed:`（含仅改 `favorite`/`name`），书签不变 | F-10 |
| R14 | T3 | 守卫 upsert 接受 | 绑定先持久化、书签后写；目标一致 | — |
| R15 | T3 | 守卫 upsert 拒绝（含 `IDNO`/`IDCANCEL`/Esc/×/`0`） | `IDNO`/`IDCANCEL`→`Rejected` 不写；`0`/异常→`Unavailable` 不写 | F-2 |
| R16 | T3 | 守卫 upsert 陈旧 | 确认期间改书签/绑定 → `target_confirmation_stale:` | — |
| R17 | T3 | 守卫 upsert 绑定保存失败 | 完整快照内存回滚（含 marker+binding）；书签不变 | F-7 |
| R18 | T3 | 守卫 upsert 书签失败 | 完整快照回滚成功 → `target_binding_not_applied:`；失败 → `target_binding_recovery_incomplete:` | F-7 |
| R19 | T3 | `vault_convert_to_host` 授权矩阵 | 接受/拒绝/陈旧/幂等（`Confirmed` 不弹、`LegacyUnconfirmed` 必弹）/missing/多引用/跨 owner；保存失败移除 marker+binding | F-7、F-13 |
| R20 | T3 | 并发两次确认 | 第二次 `Busy`，不叠加 | — |
| R21 | T3 | 前台门禁与 owner HWND | 未聚焦/不可见 → `RequiresForeground`；无有效 `hwnd` → `Unavailable`（不回退 NULL） | F-2 |
| R22 | T2 | `credentials_add` 缺/非法 target、共享带 target | 拒绝不写 | — |
| R23 | T2 | 全路径失败回滚 | `vault_add`、`delete_credential_locked`、`vault_delete_owned_for_bookmark`、`cleanup_orphan_host_bindings`、`vault_update`、`vault_convert_to_host` 均完整恢复 `credentials + host_bindings + host_owned` | F-7 |
| R24 | T2 | 书签字段保真（Rust 侧） | 非空 `tunnels` 经普通/守卫 upsert 往返不丢 | — |
| R25 | T2 | `bookmarks_upsert` 引用 marker-only | `credential_binding_missing:`，书签不写 | — |
| R26 | T2 | 诊断与 inert/missing 显式清理 | `vault_diagnose_bindings` 只返 id/owner；`vault_cleanup_inert_bindings` 拒绝删存活/共享且写前备份；`vault_delete_missing_owned` 仅删 marker-only、清引用+备份+回滚 | F-8 |
| R27 | T1 | 命令层全路径强制备份 | `vault_migrate_legacy`（`legacy_vault_doc` 保留原始版本）、`vault_change_master`（v1 库）与共享凭证保存均走 `ensure_v2_upgrade_backup`；备份失败中止且 v1 不变；`vault_migrate_legacy` 写入后内存 `loaded_schema_version=2` 且 `upgrade_pending=false`；`vault_rebuild` 不双备份 | F-6、F-9 |
| R28 | T1 | 消除镜像与轮换归一化 | 命令层无 `HashMap<Uuid, Uuid>`；目标/状态/marker 外部改写即判定不一致；`vault_migrate_legacy`/`vault_change_master` 执行并集归一并保留绑定；`legacy_vault_doc` 校验 `host_owned` 缺省或为数组 | F-12 |
| R29 | T2 | 旧备份恢复重新授权 | 恢复 v1 备份回 `LegacyUnconfirmed` 阻断；恢复旧 v2/旧书签目标不一致阻断为 `credential_target_mismatch:` | F-14 |
| R30 | T2 | `connection_test` `observe` 边界锁定 | 确认并锁定：无记录主机 `observe` 仍放行认证，`HostKeyChanged` 阻断 | F-5 |
| R31 | T3 | 原生确认无截断与长前缀碰撞 | 分字段换行完整显示；凭证名 ≤128 UTF-16 独立截断；共享 ≥200 字符前缀仅尾部不同均完整可区分；含 `U+034F`/`U+2061..=U+2064`/`U+3164`/`U+E0000..=U+E007F` 等禁用字符拒弹 `TargetNotDisplayable`；非 ASCII 同形警示覆盖 `host` 和 `username`；码点注记超 2048 时丢弃逐字符注记保留完整目标+汇总警示，不含逐字符注记仍 >2048 才拒弹 | F-1 |
| R32 | T3 | 守卫 upsert 完整授权矩阵分支 | `Confirmed` 同目标不弹（崩溃恢复）、切换走不弹、`missing` 拒不弹、`LegacyUnconfirmed` 同目标必弹 | F-13 |
| R33 | T3 | D5 新秘密改目标 | 即使输入新秘密，保存时改目标仍触发原生确认 | D5 |

### 14.3 UI（Task 4 & Task 5：Vitest）

| ID | 归属 | 场景 | 期望 | 对应 Findings |
|---|---|---|---|---|
| U1 | T4 | 新建 host-owned | `credentials_add` 带 target；`bookmarks_upsert` 载荷匹配；无弹窗 | — |
| U2 | T4 | 编辑目标 | 普通 upsert 失败 → 守卫 upsert；取消显示“未保存” | — |
| U3 | T4 | 遗留未确认 | 表单提示；保存升级守卫；取消保持打开 | — |
| U4 | T4 | `connection_test` 目标不一致/未记录 | 显示具体提示；未记录主机附 F-5 警示 | F-5 |
| U5 | T4 | 预检三种新原因 | `bindingUnconfirmed`/`targetMismatch`/`bindingMissing` 阻止建页签并给可操作入口 | — |
| U6 | T4 | 会话失败码 | 四个新 code 与 `target_confirmation_target_not_displayable` 映射摘要/动作 | F-1 |
| U7 | T4/T5 | 凭证库遗留与诊断清理 | 显示待确认（跳表单）、`missing` 恢复/删除、inert 诊断与二次确认清理 | F-8 |
| U8 | T4 | 切换走 + 改目标 | 普通 upsert 成功；旧 owned 清理调用 | — |
| U9 | T4 | 书签 `tunnels` 保真 | 保存 payload 保留原 `tunnels` | — |
| U10 | T4 | 错误前缀优先匹配 | 全部新前缀先于 `credential not found` 匹配 | — |
| U11 | T4 | `toggleFavorite` 遇遗留/缺失/不一致 | 无静默 unhandled rejection、不弹原生框、回退星标并显示可操作提示 | F-10 |
| U12 | T5 | v1 升级提示与机器库警示 | `upgrade_pending` 提示备份与单向升级；`key_source=machine` 显示 DPAPI 同账户可解密警示 | F-9、D8 |

### 14.4 真实窗口验收（Task 6，必须真实 WebView2/原生窗口）

| ID | 场景 | 通过判据 | BLOCKED 规则（F-16） |
|---|---|---|---|
| W1 | 改目标触发原生确认 | `MB_YESNOCANCEL` 原生对话框出现；显示凭证名与分字段旧/新目标；默认“否”；`Esc`/关闭 `×`/取消均映射取消；主窗模态 | 未实机执行/无截图 → **BLOCKED** |
| W2 | 取消（否/取消/Esc/×） | 书签、绑定、凭证材料均未变；表单保持打开并提示“未保存” | 同上 |
| W3 | 确认（是） | 目标变更；测试/接通可用；SSH 指纹仍按首连/变更流程 | 同上 |
| W4 | v1 夹具升级 | 解锁显示 v1 待升级提示且使用被阻止；保存弹确认；接受后可用且生成 `vault.json.bak-sec1-*`；拒绝后仍被阻止 | 无 v1 夹具/未实机 → **BLOCKED** |
| W5 | 备份恢复重新授权 | 恢复 v1 备份回 `LegacyUnconfirmed` 阻断；恢复旧 v2/旧书签目标不一致阻断并可重新确认；无秘密泄露 | 无夹具/未实机 → **BLOCKED** |
| W6 | 并发/前台 | 后台不弹窗；连续调用只一个对话框、第二次 Busy 提示；关闭后可继续 | 无法控制前台 → **BLOCKED** |
| W7 | 密钥凭证改目标 | 无需重新粘贴密钥；确认后连接成功 | 无测试密钥/主机 → **BLOCKED** |
| W8 | 长/特殊字符与长前缀碰撞 | 共享 ≥200 字符前缀仅尾部不同的目标完整显示且可区分（无 `...` 截断）；超长凭证名独立截断不挤占目标；含 bidi/零宽/控制/填充字符拒绝弹窗（fail closed）；非 ASCII 主机或用户名显示同形警示与码点注记（或超 2048 时保留完整目标+汇总警示） | 无夹具/未实机 → **BLOCKED** |

证据合同：HEAD commit、时间、隔离数据目录（`appDirectoriesOverride`）、真实 WebView2/原生窗口截图、文件哈希、清理退出码；严禁 jsdom 替代；**W1–W8 任一项 `BLOCKED` 时，`docs/ops/foundation.md` 必须保持 `⚠️`，严禁宣称 SEC-1 完成或 PASS（F-16）**。

## 15. 裁定状态、未闭环风险与 SEC-2/SEC-3 登记

### 15.1 D1–D8 裁定汇总（全部已于 2026-12-21 批准）

见 §1.2。无悬而未决阻断项，可进入独立复审与 Task 1。

### 15.2 已知未闭环风险

1. **WebView 本地 shell / RCE（SEC-3）**：`session_open(Local)` 可指定任意 `shell` 与 `session_write` 任意输入；A1 等价同账户本地命令执行。**不得宣称 A1 下原生确认可信边界完整成立（F-3）**。
2. **共享凭证外泄（SEC-2）**：无目标绑定；`connection_test` 可无书签调用（F-4）。
3. **`connection_test` 首连 `observe` 发送秘密（F-5）**：无 `known_hosts` 记录时放行继续认证。缓解：先交互连接确认指纹；后续加固纳入 SEC-2 或单独安全项。
4. **机器绑定库**：DPAPI CurrentUser 同账户可解密（D8 已在凭证库/设置加警示）。
5. **破坏性操作**：WebView 可覆盖/删除凭证、删除备份（`vault_delete_backup`）、`vault_rebuild`（Locked）。
6. **DNS/网络层重定向**：逻辑字符串绑定非服务端身份绑定。
7. **M2b 隧道**：未实现；实现时必须纳入目标绑定与敏感操作确认。
8. **同步 Phase 1**：需携带绑定字段并在导入时确认。
9. **原生对话框社会工程**：默认“否”、分字段展示与前台门禁仅降低误点概率。
10. **同账户恶意程序伪造对话框**：原生确认不防 A3（及具备本地 shell 的 A1）。
11. **marker 与绑定同时被外部移除**：口令库 AEAD 阻止外部改写；机器库无法阻止同账户改写。

### 15.3 设计取舍记录

- 目标比较精确匹配，不做 DNS/IP/大小写归一；保守 fail closed。
- 目标字段禁止静默截断（F-1）；超长或含危险 Unicode 字符直接拒弹。
- 原生确认采用 `MB_YESNOCANCEL`（F-2），启用 Esc/× 并默认“否”。
- 目标变更“绑定先持久化、书签后写”，崩溃窗口 fail closed。
- `bookmarks_upsert` 统一 fail closed（F-10），轻量星标在 UI 优雅回退提示。
- 遗留同目标保存与新秘密改目标均要求确认（D2/D5）。
- 创建 host-owned 不要求原生确认。
- 锁定/解锁不触发 v2 写盘；首次写入（含共享凭证/迁移/轮换）统一走强制备份 helper（D3/F-6/F-9）。

### 15.4 关联安全项登记（F-4）

| 编号 | 名称 | 范围 | 阻塞的声明 | 状态 |
|---|---|---|---|---|
| **SEC-2** | 共享凭证目标绑定与 `connection_test` 收敛 | 共享凭证允许目标集合/新目标确认；评估 `connection_test` 对无记录主机禁用 `auth=credential`（F-5） | “共享凭证不会被发往攻击者主机”、“`connection_test` 不向未验证主机发秘密”、“可抵御被攻陷 WebView” | 未立项（D4 裁定单列，**未完成前严禁宣称上述声明**） |
| **SEC-3** | WebView 本地 shell / 文件 IPC 收敛 | `session_open(Local)` 任意 `shell` 与 `session_write` 权限收敛或原生确认；`vault_delete_backup` 等破坏性 IPC 保护 | “可抵御被攻陷 WebView”、“A1 下原生确认构成完整可信边界” | 未立项（建议项，**未完成前严禁宣称上述声明**） |

## 16. 附录

### 16.1 状态机

```text
host-owned 绑定：
  (none) --create(owner,target)--> confirmed
  shared --convert(native accept, no truncation)--> confirmed
  confirmed --rebind(native accept, no truncation)--> confirmed(new target)
  legacy_unconfirmed --confirm(native accept, no truncation)--> confirmed(target=current bookmark)
  confirmed --binding lost/corrupt--> missing（marker 仍在，使用与 upsert 被拒绝）
  missing --restore backup--> confirmed / legacy_unconfirmed
  missing --vault_delete_missing_owned(backup+confirm)--> (none)
  inert(binding/marker, no credential) --vault_cleanup_inert_bindings(backup+confirm)--> (none)
  confirmed / legacy_unconfirmed --delete credential/host cleanup--> (none)

使用路径（connection_test / session_open）：
  is_host_owned? --否--> shared path（SEC-2 范围；不校验目标）
                --是--> owner/binding 存在? -> bookmark? -> bookmark.credential_id == id?
                  -> state==confirmed? -> target match? -> secret read -> network
  任一失败 -> stable code, no secret, no network
```

### 16.2 关键文件索引

| 文件 | 变更 |
|---|---|
| `core/src/credential_target.rs` | 新增 `CredentialTarget`/`HostBinding`/状态/校验（UTF-16+bidi+零宽）/纯判定 |
| `core/src/credentials.rs` | 公开 `VAULT_SCHEMA_VERSION=2`、`VaultDocument`、`ensure_v2_upgrade_backup`、`document_snapshot`、`restore_document(3参)`、`remove_inert_bindings` |
| `core/src/lib.rs` | 导出新类型 |
| `core/tests/credentials.rs` | C1–C17（含全 schema 边界、备份、轮换归一、inert/missing） |
| `src-tauri/src/native_confirm.rs` | 新增 Win32 `MessageBoxW`（`MB_YESNOCANCEL`、禁截断、长前缀防撞、非 ASCII 警示）/fake/单飞/前台 |
| `src-tauri/src/commands.rs` | 移除镜像、复用 `VaultDocument` 与强制备份 helper（含 `vault_migrate_legacy`）、守卫 upsert、转换三阶段、诊断/清理 IPC、完整快照回滚、错误码、`observe` 边界测试 |
| `src-tauri/src/session.rs` | `open_ssh` 绑定校验、新 FailureCode |
| `src-tauri/src/store_commands.rs` | `bookmarks_upsert_confirmed_target`、`CredentialInput.target`、诊断/清理命令薄封装 |
| `src-tauri/src/lib.rs` | 注册新命令（含 `cleanup_orphan_host_bindings`、`vault_diagnose_bindings`、`vault_cleanup_inert_bindings`、`vault_delete_missing_owned`、`bookmarks_upsert_confirmed_target`） |
| `ui/src/features/connections/store.ts` | 类型、`tunnels`、新 IPC 包装 |
| `ui/src/features/connections/save.ts` | `target` 传参、守卫升级、`tunnels` 保真 |
| `ui/src/features/connections/ConnectionForm.tsx` | 绑定提示/测试错误（含 F-5）/保存文案 |
| `ui/src/features/connections/connect-precheck.ts` | 新预检原因 |
| `ui/src/features/terminal/session.ts` | 新失败码/前缀优先映射 |
| `ui/src/App.tsx` | 预检/失败恢复/`toggleFavorite` `.catch`（F-10）/凭证库遗留与诊断清理/v1 升级提示/D8 警示 |
| `ui/src/features/settings/SettingsDialog.tsx` | D8 机器绑定库警示 |
| `ui/src/i18n/zh-CN.json` | 新文案 |
| `docs/design/design-spec.md` | Task 6 记录 D1 原生确认安全例外 |
| `docs/ops/foundation.md` | Task 6 更新（W1–W8 未实机保持 ⚠️） |
| `docs/ops/client-security-checklist.md` | Task 6 新增凭证目标绑定检查项 |
| `docs/specs/2026-11-24-sync-and-android-design.md` | Task 6 更新同步记录字段 |

## 17. 评审 Findings 闭环对照表（F-1..F-18，2026-12-21）

| Finding | 严重度 | 闭环摘要 | 设计文档位置 | 计划文档位置 |
|---|---|---|---|---|
| F-1 | Critical | 禁止目标字段静默截断；UTF-16≤255 + 禁控制/bidi/零宽 + 非 ASCII 同形警示/码点注记 + 分字段换行 + 凭证名≤128 UTF-16 独立限量 + 整体≤2048 UTF-16 超限拒弹 `TargetNotDisplayable` | §7.1、§9.4、§10.3、§14.2（R31）、§14.4（W8） | Task 3（R31）、W8 |
| F-2 | Critical | 禁用 `MB_YESNO`，统一改为 `MB_YESNOCANCEL \| MB_ICONWARNING \| MB_DEFBUTTON2 \| MB_APPLMODAL \| MB_SETFOREGROUND`；强制非空 owner `hwnd`；`IDNO`/`IDCANCEL`（Esc/×）→`Rejected`、`0`/异常→`Unavailable` | §1.2（D6）、§10.3、§14.2（R15/R21）、§14.4（W1/W2） | 全局约束、Task 3（R15/R21）、W1/W2 |
| F-3 | Important | 统一全文声明：A1（含本地 shell）等价本地命令执行，原生确认不构成 A1 可信边界；仅保留 A0/口令库仅改书签的窄声明 | §1、§1.1、§4.2–§4.4、§10.1、§15.2 | 目标、全局约束、验收完成定义 |
| F-4 | Important | 单列 SEC-2（共享凭证）与 SEC-3（本地 shell）登记表，明确阻塞声明 | §1.1、§15.4 | 头部、关联安全项登记、验收完成定义 |
| F-5 | Important | 核实 `HostKeyConfirm::observe`（`core/src/ssh/hostkeys.rs:110`、`verify_host_key:429`）对无记录主机仍发秘密；显式声明风险边界并加提示与测试锁定 | §1.1、§2.2、§9.1、§11.2、§15.2、§14.2（R30） | Task 2（R30）、Task 4（U4） |
| F-6 | Important | 核实 `vault_migrate_legacy` 绕过 `CredentialStore::save`；统一所有 v1→v2 写路径调用公共 `ensure_v2_upgrade_backup`（`create_new`，失败中止） | §1.2（D3）、§2.2、§7.5、§12.2、§13.2、§14.2（R27） | Task 1（C13/R27） |
| F-7 | Important | 全部失败回滚路径统一使用 `document_snapshot()` + `restore_document(credentials, bindings, host_owned)`（不再仅 `bind_owner`/`unbind` 或缺 marker） | §7.5、§8.1–§8.3、§8.6、§13.2、§14.1（C11）、§14.2（R17/R18/R19/R23） | Task 1/2/3 |
| F-8 | Important | 核实 `cleanup_orphan_host_bindings` 未注册 IPC；补齐 `vault_diagnose_bindings`、`cleanup_orphan_host_bindings`、`vault_cleanup_inert_bindings`、`vault_delete_missing_owned`（含确认与写前备份） | §2.2、§7.6、§8.6、§11.5、§13.2、§14.2（R26）、§14.3（U7） | Task 1/2/5（R26/U7） |
| F-9 | Important | 明确任何首次保存（含共享凭证/迁移/轮换）均触发 v1→v2 全局升级；备份失败中止保存；新增 `upgrade_pending` UI 提示 | §7.6、§11.5、§12.1、§12.2、§13.2、§14.1（C13）、§14.3（U12） | Task 1（C13）、Task 5（U12） |
| F-10 | Important | 核实 `touch_last_connected` 不经 `bookmarks_upsert`，而 `toggleFavorite`（`App.tsx:1669`）无 `.catch`；裁定 `bookmarks_upsert` 统一 fail closed，`toggleFavorite` 优雅回退并提示且不弹原生框 | §2.2、§8.5、§13.2、§13.3、§14.2（R13）、§14.3（U11） | Task 2（R13）、Task 4（U11） |
| F-11 | Important | 保留 D1 回退方案 D 说明与声明收缩；明确 Task 2 过渡期 `convert_to_host` 仅写 `LegacyUnconfirmed`，SEC-1 不可分批发布 | §6、§7.5、§10.4 | 全局约束、Task 2、回滚计划 |
| F-12 | Important | 消除命令层 `VaultFileDoc` 镜像；`vault_change_master`/`vault_migrate_legacy`/`set_master`/`remove_master` 全部执行 `host_owned ∪ host_bindings.keys()` 归一与完整校验 | §7.2、§7.7、§12.2、§14.1（C12/C15）、§14.2（R28） | Task 1（C15/R28） |
| F-13 | Important | 补齐 `bookmarks_upsert_confirmed_target` 与 `credentials_convert_to_host` 完整授权矩阵（场景×状态×原生框×失败码×写顺序×回滚态） | §8.3（授权矩阵表）、§14.2（R19/R32） | Task 3（R19/R32） |
| F-14 | Important | 明确恢复 v1 备份回 `LegacyUnconfirmed` 阻断；恢复旧 v2/旧书签目标不一致阻断并引导重新确认 | §12.3、§13.3、§14.2（R29）、§14.4（W5） | Task 2/5（R29）、W5 |
| F-15 | Important | 补全 schema 边界测试：v0、v1 无 `host_owned`、v1 裸 UUID、v2 缺字段/未知字段、`Confirmed` 无 target、`Legacy` 有 target、marker-only、binding-only、重复 owner（含惰性）、非法端口/控制/bidi/零宽/超长、`schema_version=3`、信封 v2 × 载荷 v1/v2 | §14.1（C2–C7、C14、C16、C17） | Task 1（C1–C17） |
| F-16 | Important | 统一写死：W1–W8 任一项未实机执行即 `BLOCKED`，`foundation.md` 保持 `⚠️`，不得宣称 SEC-1 完成/PASS | §13.4、§14.4 | 全局约束、Task 6、真实窗口清单、验收完成定义 |
| F-17 | Important | 涉数据 Task（Task 1/2/3/5）及 Task 6 评审/验收 prompt 必须原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt` 并输出完整数据操作表 | §13.4 | 全局约束、Task 1/2/3/5/6 Gate |
| F-18 | Important | 设计 §14 与计划“任务与测试 ID 对照” 1-to-1 对齐（C1–C17、R1–R33、U1–U12、W1–W8），无悬空引用或漏测 Finding | §14、§17 | 附：任务与测试 ID 对照 |
