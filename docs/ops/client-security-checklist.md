# 客户端安全、供应链与发布评审（TKtermial）

- 适用：Windows 当前交付；Android 后续首版
- 定位：Tauri + Rust + React 客户端的安全检查；不照搬服务端 API/JWT/多租户清单。
- 关联：`operation-chain-resilience-review.md`（信任/恢复 A-E）、`foundation.md`（平台地基）、`review-checklist.md`（总索引）、技能 `project-lifecycle/references/data-operations.md`（数据操作）。

## 1. 信任边界

| 边界 | 必查 |
|---|---|
| SSH 主机 | 首连指纹确认、指纹变更拒绝 + 显式重新授权、known_hosts 写入/损坏恢复；禁止 accept-new 静默信任 |
| 凭证库 | age 主口令、内存 Zeroizing、错误口令/损坏恢复、凭证删除先解引用后删除 |
| 同步 | E2E 密钥、恢复码、设备吊销/轮换、云端只存密文；同步密钥/后端令牌不进日志/报告 |
| 本地文件 | 路径穿越、盘符相对/ADS、junction/symlink 不穿透、UNC/网络盘失败提示 |
| Tauri IPC | 命令参数类型/范围校验；capabilities 最小权限；不把 WebView 当信任边界 |
| 更新/发布 | 安装包/更新签名、构建哈希、CSP、外部链接/导航限制 |

## 2. 输入与路径

- 所有远端名称、本地路径、导入文件、同步记录、CLI/终端输入视为不可信。
- 路径拼接必须白名单/规范化：拒绝 `..`、绝对路径越界、盘符相对、ADS 冒号、控制字符。
- 递归/批量：不跟随 symlink/junction/reparse point；深度/节点/数量上限。
- 导入：版本、大小、条数、字段长度、坏 JSON、分组循环、凭据引用；全量校验后一次性提交。
- 错误文本不泄露口令、密钥、恢复码、后端 token、内部路径。

## 3. Rust / Tokio

- `unsafe`：全量 grep，逐块 `// SAFETY:` 命名不变量；`unsafe impl Send/Sync` 单独审计；无法解释则移除。
- 异步取消：`select!`/abort/drop 的落败分支不得留下半写文件、丢失锁、未提交状态；取消后清理 `.part`/listener/task。
- 任务生命周期：spawn 不泄漏、不持有非 Send/Sync、不无限增长；会话关闭释放 listener/通道。
- 错误：不吞错、不把失败当空数据；失败路径有恢复入口。
- 并发：共享状态有明确锁/单 writer；避免多写者覆盖 localStorage/JSON。
- 依赖：Cargo.lock diff 人工过；新依赖来源/维护/许可；可用时跑 `cargo audit`/`cargo deny`；不可用则记录 BLOCKED，不假装通过。

## 4. 秘密与日志

- 密码、私钥、TOTP、同步密钥、恢复码、后端 token 不进入日志、报告、截图文件名、测试脚本、localStorage 明文。
- Windows DPAPI / Android Keystore 保护本地密钥；Android 禁止系统备份密钥。
- 诊断包需用户确认并默认脱敏；错误详情只保留必要上下文。
- 测试主机信息只从环境变量读取，报告匿名化；真实 APPDATA/LOCALAPPDATA 不写入。

## 5. Tauri / WebView

- `capabilities` 最小化；不开放不需要的 fs/shell/http 权限。
- CSP 不允许 `unsafe-eval`/任意远端脚本；外部链接走系统浏览器并校验协议。
- IPC 只暴露必要命令；后端再次校验前端传参，不信任 UI 校验。
- 多窗口（如 SFTP popout）共享状态有单写者/同步策略；不复制凭证。

## 6. 发布

- release 构建：strip/去符号，panic 信息不回显给客户端。
- 安装包/更新包签名与哈希校验；更新失败可回退/重试。
- 版本升级不破坏 bookmarks/vault/known_hosts/同步数据；迁移失败保留原数据。
- 发布报告列出安全豁免项与理由；未豁免的高危问题不得发布。

## 7. 不适用

- 服务端 JWT/OAuth、BOLA/BFLA、SQL 参数化、SSRF、CORS、多租户、计价/支付、OpenAPI 契约：当前无自建服务端。
- Go 并发/`-race`/goroutine：项目不是 Go。
- Web/iOS 客户端安全：不在交付范围。

## 8. 输出

- 信任边界与失败恢复结论；
- 路径/输入/秘密检查结果；
- Rust/依赖/发布检查结果与工具是否可用；
- 未豁免风险与阻塞项；
- 不得用“后续优化”替代必修安全项。

## 9. 数据操作生命周期（强制）

凡涉及持久数据、秘密、配置、缓存、备份、同步、升级或卸载，按技能 `project-lifecycle/references/data-operations.md` 输出：

- **资产表**：实体/格式/schema/位置/加密/权限/写入者/保留/备份/同步/版本。
- **操作矩阵**：create/read/update/delete/import/export/migrate/rotate/backup/restore/rebuild/cleanup/merge/sync/upgrade/uninstall/crash-recovery；逐项写入口、门禁、写路径、确认、原子性/回滚、失败后状态、恢复入口、测试。
- **预期但缺失**：从生命周期推导应有操作，不得只审已存在命令；主密钥轮换、备份恢复、损坏修复、旧库迁移确认、卸载保留等缺失即 Finding。
- **写路径**：显式命令 + 自动迁移/启动清理/升级钩子/后台维护/同步导入；检查单写者、锁序、原子写、临时文件唯一性、部分失败、崩溃窗口、多实例（含同名临时文件竞态）。
- **秘密与数据丢失**：加密/清零/日志/错误/备份/临时文件、IPC 回传、CSP/capabilities、轮换/吊销；备份仍是密文；失败不产生半写。
- **兼容**：schema/version、旧数据、升级/降级、卸载保留、跨版本同步；无版本声明即缺口。
- **测试**：成功/校验失败/权限/磁盘/损坏/并发/崩溃注入/升级卸载/真实环境；mock 不能替代真实写路径。

判定：预期操作缺失、破坏性操作无确认/备份/恢复、写路径无原子性、秘密泄露 = Foundation/Critical；不得进 backlog 或标 Minor。涉数据任务评审/审计/验收必须附 `references/data-operation-gate-block.txt`。

## 10. host-owned 凭证目标绑定与已知边界（SEC-1，2026-12-21）

- **已实施检查点（代码级，待 W1–W8 实机闭环）**：
  - `VaultDocument` v2 在加密库内持久化 `host_owned` marker 与 `host_bindings` 目标快照（`host`/`port`/`username`/`state`/`confirmed_at_unix_ms`）；v1 裸 UUID 一律解析为 `legacy_unconfirmed`（fail closed，D2）。
  - 所有将 v1 写为 v2 的写路径（`CredentialStore::save`、`vault_migrate_legacy`、`change_master`/`set_master`/`remove_master`）强制调用 `ensure_v2_upgrade_backup`（`create_new` + `sync_all` → `vault.json.bak-sec1-*`），失败即中止（D3）。
  - `connection_test` 与 `session_open` 在读取/转换秘密之前严格校验 marker/binding/owner/`bookmark.credential_id == Some(id)`（F1-R3）/`Confirmed`/精确目标（F2）；`bookmarks_upsert` 统一 fail closed（含元数据与 `toggleFavorite`）。
  - 原生确认（D1/D6）：仅限 3 类敏感操作，Win32 `MessageBoxW` + `MB_YESNOCANCEL`（禁 `MB_YESNO`）、非空 `HWND`、前台门禁、分字段独立行禁截断、危险字符/超 2048 拒弹。
  - 诊断与清理：`vault_diagnose_bindings`、`cleanup_orphan_host_bindings`、`vault_cleanup_inert_bindings`（`bak-inert-*`）、`vault_delete_missing_owned`（`bak-missing-*`）；失败统一 `document_snapshot()` + `restore_document(3参)` 完整回滚，回滚失败锁回 `VaultSlot::Locked` 并清空 `service`。
  - 错误/日志脱敏：15 个 `CredentialUseDenial` 前缀与 `target_binding` 审计日志均不含 host/port/username、凭证名或秘密。
- **未闭环风险登记（严禁过度声明）**：
  - **SEC-2**：共享凭证无目标绑定，`connection_test` 可无书签调用。
  - **SEC-3**：`session_open(Local)` 可由 IPC 指定任意 shell（A1 等价同账户命令执行）；`vault_delete_backup` 无原生确认。
  - **F-5**：`HostKeyConfirm::observe` 在无记录主机时放行认证阶段（UI 已加风险警示，待 SEC-2 评估禁发秘密）。
  - **D8**：Windows DPAPI CurrentUser 机器绑定库可被同一登录账户下的其他进程解密（UI 已加警示）。
  - **Release 日志**：`src-tauri/src/lib.rs` 仅在 `debug_assertions` 注册 `tauri_plugin_log`，release 构建下 `target_binding` 审计日志当前无落盘去向。
  - **W1–W8**：真实 WebView2/Win32 原生对话框验收未执行前，`foundation.md` 保持 `⚠️`，不得宣称 SEC-1 完成或“可抵御被攻陷 WebView”。