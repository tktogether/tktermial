# SEC-1：host-owned 凭证目标绑定实施计划

- 日期：2026-12-04（修订：2026-12-21）
- 状态：D1–D8 已书面裁定（2026-12-21）；F-1..F-18 已逐项闭环，待独立复审后开工 Task 1
- 设计依据：`docs/specs/2026-12-04-sec1-host-target-binding-design.md`（下称“设计”）
- 触发：`docs/plans/2026-12-04-phase0-closeout.md` R-B2-A-13（Foundation，阻塞 M3 完成）；F1-R3、F2 并入
- 执行方式：每任务独立实现代理 + 独立只读评审 + 修复轮；**涉数据任务评审/验收 prompt 必须原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt` 并输出完整数据操作表（F-17）**；真实窗口验收独立执行
- 本计划不包含：共享凭证绑定（**SEC-2**）、WebView 本地 shell 收敛（**SEC-3**）、M2b 隧道实现、同步 Phase 1 实现

## 目标

关闭“仅能调用凭证/书签类 IPC 的攻击者（A0）改写 owner 书签 host/port/username，使 `connection_test`/`session_open` 把既有 host-owned 秘密发往攻击者主机”的具体缺陷链；建立加密库内目标快照与 `host_owned` 标记、无截断 Win32 原生确认（`MB_YESNOCANCEL`）、失败关闭、全写路径强制备份、诊断/清理与迁移恢复；补齐 F1-R3、F2、`bookmarks_upsert` 改写及全 schema 边界回归。

> **声明边界（F-3、F-4、F-5）**：本计划**不**宣称“可抵御被攻陷 WebView”，**不**宣称“A1（含 `session_open(Local)` 任意 shell）下原生确认构成完整可信边界”，**不**宣称“`connection_test` 不向未记录主机发送秘密”（`HostKeyConfirm::observe` 在无记录时放行认证）。上述缺口分别登记为 SEC-2、SEC-3 与 F-5 风险项。

## 架构

1. `core` 公开 `VAULT_SCHEMA_VERSION = 2` 与 `VaultDocument`（含 `host_owned: BTreeSet<Uuid>` 与 `host_bindings: HashMap<Uuid, HostBinding>`）；命令层删除 `VaultFileDoc` 镜像并直接复用（F-12）。
2. 所有 host-owned 秘密使用路径在读取秘密前校验 owner、`bookmark.credential_id == Some(id)`、绑定状态与目标。
3. `bookmarks_upsert` 统一 fail closed（含元数据更新，F-10）；目标变更/遗留确认/共享转 host 走 Rust 侧 Win32 `MessageBoxW`（`MB_YESNOCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_APPLMODAL | MB_SETFOREGROUND`，禁截断、分字段换行、超限拒弹 `TargetNotDisplayable`），绑定先落盘、书签后写。
4. v1 绑定升级为 `legacy_unconfirmed`，确认前 fail closed；**所有**将 v1 写为 v2 的入口统一调用强制备份 helper `ensure_v2_upgrade_backup`（F-6/F-9）。
5. 全部失败回滚路径统一使用 `document_snapshot()` + `restore_document(credentials, bindings, host_owned)`（F-7）。

## 全局约束

- 只改源码与文档；不提交、不发布；真实窗口/原生对话框验收由独立代理执行。
- 秘密：不落日志、不进 IPC 回传、不进错误文案、不进截图文件名；目标值默认不写日志。
- 失败 fail closed：任何校验/确认/显示/备份/保存失败都不得把秘密用于新目标，不得静默截断目标字段（F-1）。
- 原生确认安全例外（D1/D6）：仅限 3 类 host-owned 敏感操作（改目标、共享转 host-owned、v1 遗留首次确认）；**严禁使用 `MB_YESNO`**，必须使用 `MB_YESNOCANCEL`（F-2）。若实现受阻退回方案 D 并收缩声明（F-11）。
- **评审门禁（F-17）**：Task 1、2、3、5、6 派发独立评审/审计/验收时，prompt **必须原样附技能 `project-lifecycle/references/foundation-gate-block.txt` 与 `data-operation-gate-block.txt`**，并要求评审报告输出完整数据操作表；未附视为无效评审。
- **真实窗口门禁（F-16）**：W1–W8 任一项未实机执行即标 `BLOCKED`，`docs/ops/foundation.md` 保持 `⚠️`，**严禁宣称 SEC-1 完成/PASS**；不得用 jsdom 替代真实 WebView2/原生对话框截图。
- 构建目录在仓库外：`CARGO_TARGET_DIR` 指向仓库外；不在 E 盘生成 target。
- 测试隔离：真实窗口使用 `appDirectoriesOverride` 隔离数据目录；不写入真实 APPDATA/LOCALAPPDATA。
- 五条固定门禁：`pnpm --filter ui lint`、`pnpm --filter ui test`、`pnpm --filter ui build`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`。
- **SEC-1 不可分批发布（F-11）**：Task 1–6 作为一个交付单元；Task 2 过渡期 `vault_convert_to_host` 不得标记 `Confirmed`（仅写 `LegacyUnconfirmed` 且使用被阻止），直至 Task 3 原生确认落地。

## 用户裁定记录（D1–D8，2026-12-21 全部已批准）

| 编号 | 裁定内容 | 结论 |
|---|---|---|
| D1 | 批准 Win32 原生确认作为“无原生消息框”规则的安全例外（仅限 3 类 host-owned 目标敏感操作） | **已批准**（2026-12-21） |
| D2 | v1 遗留 host-owned 绑定阻止使用，直到用户完成一次原生目标确认（fail closed） | **已批准**（2026-12-21） |
| D3 | 首次写入 VaultDoc v2 前强制备份（`vault.json.bak-sec1-<unix_ms>`，`create_new`），失败中止保存 | **已批准**（2026-12-21） |
| D4 | 共享凭证不纳入 SEC-1，单列 SEC-2（不宣称“抵御被攻陷 WebView”） | **已批准**（2026-12-21） |
| D5 | 目标变更即使输入新秘密仍需原生确认 | **已批准**（2026-12-21） |
| D6 | 原生对话框 v1 用 `MessageBoxW` + `MB_YESNOCANCEL`（默认“否”`MB_DEFBUTTON2`、`Esc`/关闭/Cancel 映射取消；不再用 `MB_YESNO`）并消除截断/长前缀碰撞 | **已批准**（2026-12-21） |
| D7 | 遗留确认入口为主机表单保存 + 预检 + 凭证库提示（不做一次性向导） | **已批准**（2026-12-21） |
| D8 | 在凭证库/设置显示机器绑定库（DPAPI）“同账户程序可解密”警示 | **已批准**（2026-12-21） |

## 关联安全项登记（F-4）

| 编号 | 范围 | 阻塞的声明 | 状态 |
|---|---|---|---|
| **SEC-2** | 共享凭证目标绑定；评估 `connection_test` 对无记录主机禁用 `auth=credential`（F-5） | “共享凭证不会被发往攻击者主机”、“`connection_test` 不向未验证主机发秘密”、“可抵御被攻陷 WebView” | 未立项（单列） |
| **SEC-3** | WebView 本地 shell（`session_open(Local)`）/破坏性 IPC 收敛 | “可抵御被攻陷 WebView”、“A1 下原生确认构成完整可信边界” | 未立项（建议项） |

## 依赖顺序与门禁

```text
Task 0（已完成：D1–D8 批准与契约冻结）
  -> Task 1（core v2 + 强制备份 helper + 移除命令层镜像）
    -> Task 2（命令/会话校验 + 诊断/清理 IPC + 完整回滚）
      -> Task 3（Win32 无截断原生确认 + 守卫 upsert/转换）
        -> Task 4（UI 集成 + toggleFavorite 回退提示）
          -> Task 5（迁移/v1 升级提示/诊断清理 UX/D8 警示）
            -> Task 6（全量门禁/真实窗口 W1–W8/文档/独立评审）
```

- Task 1/2 不得并行改同一文件；每个 Task 先写失败测试再实现。
- Foundation/Critical 未闭环不得进入下一 Task；Important 必修或明确绕过并记录。

---

## Task 0：决策与契约冻结（已闭环，待复审确认）

- [x] D1–D8 全部获得用户书面批准（2026-12-21）。
- [x] 冻结 v2 `VaultDocument` / `HostBinding` JSON 形态（设计 §7.2）。
- [x] 冻结错误前缀表（设计 §9.4，含 `target_confirmation_target_not_displayable:`）与 UI `FailureCode` 映射。
- [x] 冻结守卫 upsert 与转换完整授权矩阵（设计 §8.3，F-13）。
- [x] 冻结无截断 `MessageBoxW` + `MB_YESNOCANCEL` 规约（设计 §10.3，F-1/F-2）。
- [x] 冻结 F-1..F-18 闭环对照（设计 §17）。
- [ ] 独立复审代理确认两份文档无残留冲突/过度声明后放行 Task 1。

---

## Task 1：core v2 绑定模型、强制备份与消除镜像

**Files**
- Add：`core/src/credential_target.rs`
- Modify：`core/src/credentials.rs`、`core/src/lib.rs`
- Modify：`src-tauri/src/commands.rs`（删除 `VaultFileDoc`/`VAULT_SCHEMA_VERSION` 镜像，复用 core `VaultDocument` 与 `ensure_v2_upgrade_backup`；更新 `vault_migrate_legacy`、`vault_change_master`、`vault_set_master`、`vault_remove_master`、`vault_rebuild_with_format`）
- Modify：`core/tests/credentials.rs`
- Tests：`src-tauri/src/commands.rs`（R27、R28）

**Interfaces**
- `CredentialTarget { host, port, username }` + `validate()`（端口 1..=65535、`chars().count() ≤ 255` 且 UTF-16 `≤ 255`、拒 C0/C1 控制/Bidi/零宽字符）+ 精确比较。
- `HostBinding` / `HostBindingState { Confirmed, LegacyUnconfirmed }`。
- 公开 `VAULT_SCHEMA_VERSION = 2` 与 `VaultDocument { schema_version, credentials, host_bindings: HashMap<Uuid, HostBinding>, host_owned: BTreeSet<Uuid> }` + `normalize_and_validate()` + `disk_matches_memory(&CredentialStore)`。
- 公开 `ensure_v2_upgrade_backup(path: &Path, loaded_schema_version: u32, backup_done: &AtomicBool) -> Result<(), CredError>`（`create_new` 写 `vault.json.bak-sec1-<unix_ms>`，冲突追加 `-<n>`，仅 `sync_all()` 成功后置 `backup_done = true`，失败中止）。
- Store：`binding_of`、`binding_for_owner`、`bindings_snapshot`、`host_owned_snapshot`、`document_snapshot`、`add_host_owned`、`convert_to_host`、`rebind_target`、`confirm_legacy_binding`、`restore_binding`、`restore_document(3参)`、`remove_inert_bindings`、`create`/`create_machine`/`from_decrypted`（显式传 `loaded_schema_version` 与 `upgrade_backup_done`；`save_locked` 升级 v2 成功后立即置内存 `loaded_schema_version = 2`）。

**Steps（TDD）**
- [ ] 先写失败测试 **C1–C17**（设计 §14.1，含 F-15 全 schema 边界）与 **R27–R28**（命令层备份/镜像/轮换归一）。
- [ ] 实现 `credential_target.rs` 与 `VaultDocument` 公开类型。
- [ ] 更新 `CredentialStore` 内存结构、`parse_vault_doc`（并集归一、惰性/missing）、`save_locked`（调用 `ensure_v2_upgrade_backup`）、`ensure_disk_matches_memory`（含 marker 与完整绑定）。
- [ ] **F-6/F-12**：删除 `commands.rs` 镜像 `VaultFileDoc`/`HashMap<Uuid, Uuid>`；`legacy_vault_doc` 校验 `host_owned` 缺省或为数组，并**在覆写版本前保留原始 `schema_version`**；`vault_migrate_legacy` 在 `write_vault_doc` 前调用同一 `ensure_v2_upgrade_backup` 并写 v2，完成后向 `from_decrypted` 传 `loaded_schema_version = 2` 与 `upgrade_backup_done = true`；`vault_change_master`/`vault_set_master`/`vault_remove_master` 走同一归一与备份；`vault_rebuild_with_format` 与 `create`/`create_machine` 传 `loaded_schema_version = 2` 避免双备份。
- [ ] **F-7**：更新 `commands.rs` 内 `vault_add`、`vault_update`、`delete_credential_locked`、`vault_delete_owned_for_bookmark`、`cleanup_orphan_host_bindings`、`vault_convert_to_host` 使用 `document_snapshot()` + `restore_document(3参)`（若 `restore_document` 自身失败则统一锁回 `VaultSlot::Locked` 并清空 `service`）。
- [ ] 更新 `core/tests/credentials.rs` 既有测试。

**Acceptance**
- C1–C17、R27–R28 全绿；`cargo test -p core` 与 clippy 通过。
- 命令层零 `HashMap<Uuid, Uuid>` 绑定镜像残留。
- 所有 v1→v2 写路径（含无关共享凭证保存与 `vault_migrate_legacy`）备份失败即中止且 v1 不变。

**Gate（F-17）**
- `cargo test -p core` + `cargo clippy --workspace --all-targets -- -D warnings`。
- 派发独立评审 prompt **必须原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt`**，并输出完整数据操作表。

---

## Task 2：命令/会话校验、诊断清理 IPC 与完整回滚

**Files**
- Modify：`src-tauri/src/commands.rs`、`src-tauri/src/session.rs`、`src-tauri/src/store_commands.rs`、`src-tauri/src/lib.rs`
- Tests：`src-tauri/src/commands.rs`、`src-tauri/src/session.rs`

**Interfaces**
- `AppError::CredentialUse(CredentialUseDenial)`，完整前缀见设计 §9.4（含 `target_confirmation_target_not_displayable:`）。
- `credentials_add` 增加 `target: Option<CredentialTarget>`；`vault_add` 传 `Option<(Uuid, CredentialTarget)>`。
- `VaultStatus` 增加 `upgrade_pending: bool`、`schema_version: Option<u32>`（F-9）。
- `CredentialSummary` 增加 `bound_target`、`binding_state`（`"confirmed" | "legacy_unconfirmed" | "missing"`）。
- 新增/注册 IPC（F-8）：`vault_diagnose_bindings`、`cleanup_orphan_host_bindings`、`vault_cleanup_inert_bindings(ids)`、`vault_delete_missing_owned(id)`。

**Steps（TDD）**
- [ ] 先写失败测试 **R1–R13、R22–R26、R29–R30**（设计 §14.2）。
- [ ] `connection_test` 按设计 §9.1 重排校验顺序；锁序严格为 `vault → bookmarks`；写 `R30` 锁定 `observe` 首连行为风险边界（F-5）。
- [ ] `open_ssh` 按设计 §9.2 校验（在 `secret()` 之前）。
- [ ] `upsert_bookmark_validated` 增加设计 §8.4 守卫（统一 fail closed，含轻量元数据 `favorite`/`name`，F-10）。
- [ ] `credentials_add` 校验 `owner ↔ target` 与 `CredentialTarget`。
- [ ] **F-11 过渡约束**：`vault_convert_to_host` 在 Task 2 过渡期仅写 `LegacyUnconfirmed`（`target: None`）+ marker，**绝不**无确认标 `Confirmed`。
- [ ] **F-7**：确认所有失败回滚路径（`vault_add`、`vault_update`、`delete_credential_locked`、`vault_delete_owned_for_bookmark`、`cleanup_orphan_host_bindings`、`vault_convert_to_host`）均通过 `document_snapshot()` + `restore_document(3参)` 恢复完整快照。
- [ ] `vault_list` 同时读取 `store.bindings_snapshot()` 与 `store.host_owned_snapshot()`（防 `missing` 误标 `shared`）。
- [ ] **F-8**：实现并注册 `vault_diagnose_bindings`、`cleanup_orphan_host_bindings`（新增薄封装按 `gate.write → vault` 加锁）、`vault_cleanup_inert_bindings`（空 `ids` no-op 不备份；先全量校验再 `bak-inert-*` 冲突后缀备份；拒绝删存活/共享）、`vault_delete_missing_owned`（`bak-missing-*` 冲突后缀备份；仅删 marker-only；清引用成功但删凭证失败复用 `CredentialDeleteResult::ReferencesClearedDeleteFailed`）。
- [ ] 实现 **R29** 验证旧 v1/v2/书签备份恢复后阻断并需重新确认（F-14）。
- [ ] `session.rs` 增加纯函数 `ensure_session_credential_binding` 与新 `FailureCode`。

**Acceptance**
- R1–R13、R22–R30 全绿；`cargo test --workspace` + clippy 通过。
- 所有拒绝均在 `secret()`/材料转换/网络 I/O 之前；错误仅含 id。

**Gate（F-17）**
- `cargo test --workspace` + `cargo clippy --workspace --all-targets -- -D warnings`。
- 派发独立评审 prompt **必须原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt`**，并输出完整数据操作表。

---

## Task 3：Win32 无截断原生确认与守卫命令

**Files**
- Add：`src-tauri/src/native_confirm.rs`
- Modify：`src-tauri/src/commands.rs`、`src-tauri/src/store_commands.rs`、`src-tauri/src/lib.rs`
- Tests：`native_confirm.rs`、`commands.rs`

**Interfaces**
- `TargetConfirmationRequest`、`TargetConfirmationOutcome`（含 `TargetNotDisplayable`）、`TargetConfirmation` trait（设计 §10.2）。
- `ConfirmationService` 单飞 + 前台检查 + owner `hwnd` 非空检查。
- 新命令：`async fn bookmarks_upsert_confirmed_target(bookmark: Bookmark, state: State<'_, AppState>) -> Result<(), AppError>`。
- `credentials_convert_to_host`（`store_commands.rs:363`）改为 **`async fn`**，切换为三阶段 + 原生确认 + `convert_to_host(id, owner, target, at)`（I-3）。

**Steps（TDD）**
- [ ] **Win32 spike（不改生产代码）**：验证 `WebviewWindow::hwnd()`、`spawn_blocking`、`MessageBoxW` 与 `MB_YESNOCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_APPLMODAL | MB_SETFOREGROUND` 的模态/Esc/× 行为、跨线程 owner `HWND` 下 `MB_SETFOREGROUND` 与主窗销毁（`Destroyed -> exit(0)`）竞态（I-3）及长字符串渲染效果。**若不可行，停机回到 D1 回退方案 D（F-11）**。
- [ ] 先写失败测试 **R14–R21、R31–R33**（设计 §14.2）。
- [ ] 实现 `native_confirm.rs`：
  - **F-1 / I-1**：纯函数 `build_confirmation_text` 分字段换行（`主机`/`端口`/`用户名`）；禁止静默截断目标；凭证名独立限 128 UTF-16（标省略数）；目标含控制/bidi/零宽/填充字符（含 `U+034F`、`U+2061..=U+2064`、`U+3164`、`U+E0000..=U+E007F`）拒弹 `TargetNotDisplayable`；非 ASCII 同形警示同时覆盖 `host` 和 `username`（码点注记超 2048 时丢弃逐字符注记并保留完整目标+汇总警示；不含逐字符注记仍 `> 2048` 才拒弹）。
  - **F-2**：严禁 `MB_YESNO`；使用 `MB_YESNOCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_APPLMODAL | MB_SETFOREGROUND`；无有效 `hwnd` → `Unavailable`；`IDYES`→`Accepted`，`IDNO`/`IDCANCEL`→`Rejected`，`0`/其他→`Unavailable`。
- [ ] 实现 `bookmarks_upsert_confirmed_target`（完整授权矩阵见设计 §8.3，含未解锁/不存在/非法 target 前置拒绝，F-13/I-4）：预检无锁弹窗 → `Accepted` 后 `gate.write` TOCTOU 复核 → 完整快照 `before` → 绑定先 `save` → 直接调 `BookmarkStore::upsert`（防死锁）→ 书签失败完整快照回滚。
- [ ] 实现 `vault_convert_to_host` 三阶段（Stage 1 预检补 `credential_for_owner(owner).is_none()`；完整授权矩阵含 `TargetNotDisplayable` 与平台/前台/HWND/并发，见设计 §8.3，F-13/I-4；`Confirmed` 同 owner 幂等，`LegacyUnconfirmed` 同 owner 必弹）。
- [ ] `AppState` 装配生产 Win32 / 测试 fake。

**Acceptance**
- R14–R21、R31–R33 全绿；`cargo test --workspace` + clippy 通过。
- 全仓搜索确认零 `MB_YESNO` 残留。
- 目标超过显示上限或含危险字符时 fail closed（`TargetNotDisplayable`），无任何静默截断。

**Gate（F-17）**
- `cargo test --workspace` + clippy + Windows 构建。
- 派发独立评审 prompt **必须原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt`**，并输出完整数据操作表。

---

## Task 4：UI 集成（含 `toggleFavorite` 修复）

**Files**
- Modify：`ui/src/features/connections/store.ts`、`save.ts`、`ConnectionForm.tsx`、`connect-precheck.ts`
- Modify：`ui/src/features/terminal/session.ts`、`ui/src/App.tsx`、`ui/src/i18n/zh-CN.json`
- Tests：`form.test.tsx`、`credentialsLibrary.test.tsx`、`errors.test.tsx`、新增 `targetBinding.test.tsx`

**Steps（TDD）**
- [ ] 先写失败测试 **U1–U11**（设计 §14.3）。
- [ ] `store.ts`：补充 `bound_target`/`binding_state`/`target`/`tunnels`、`upsertBookmarkConfirmedTarget`、`vault_diagnose_bindings`/`vault_cleanup_inert_bindings`/`vault_delete_missing_owned`/`cleanup_orphan_host_bindings`。
- [ ] `save.ts`：新建传 `target`；普通 upsert 报 `target_change_requires_confirmation:`/`credential_binding_unconfirmed:` 时升级守卫 upsert；透传 `previous?.tunnels ?? []`。
- [ ] `ConnectionForm.tsx`：绑定状态提示、“保存并确认目标”文案、`connection_test` 新错误提示与 **F-5** 未记录主机警示。
- [ ] `connect-precheck.ts` 与 `session.ts`：新增预检原因与 `FailureCode`；`failureFromCommandError` 优先匹配 §9.4 全部前缀（含 `target_confirmation_target_not_displayable:`）。
- [ ] **F-10**：修复 `ui/src/App.tsx:1669` `toggleFavorite` 缺失的 `.catch(...)`——遇到绑定拒绝错误时不自动升级守卫、不弹原生框，回退星标状态并显示可操作提示（编辑主机/查看恢复说明）。
- [ ] i18n 文案与既有夹具更新。

**Acceptance**
- U1–U11 全绿；`pnpm --filter ui lint/test/build` 全绿。
- 取消原生确认不误报“已保存”；`tunnels` 不再被清空。

**Gate**
- UI 三条门禁 + 独立 UI 评审（键盘/焦点/主题/窄栏/i18n/aria）。

---

## Task 5：迁移提示、诊断清理 UX 与机器库警示

**Files**
- Modify：`ui/src/features/connections/ConnectionForm.tsx`、`ui/src/App.tsx`、`ui/src/features/settings/SettingsDialog.tsx`、`ui/src/i18n/zh-CN.json`
- Tests：`credentialsLibrary.test.tsx`、迁移/恢复补充测试（U7、U12）

**Steps（TDD）**
- [ ] 先写/补全失败测试：**U7**（遗留提示 + `missing`/inert 诊断与清理确认）与 **U12**（`upgrade_pending` v1 升级提示 + D8 机器库警示）。
- [ ] 凭证库“遗留随主机凭证”区域（D7）：点击打开主机表单完成确认。
- [ ] **F-8**：凭证库“绑定异常与诊断”区域（调 `vault_diagnose_bindings`）：`missing_binding` 提示备份恢复或二次确认调用 `vault_delete_missing_owned`；`inert_binding`/`inert_marker` 二次确认调用 `vault_cleanup_inert_bindings`；孤儿存活 host-owned 调用 `cleanup_orphan_host_bindings`。
- [ ] **F-9**：`VaultStatus.upgrade_pending === true` 时显示非阻塞升级警示（含备份文件名 `vault.json.bak-sec1-<时间戳>` 与旧客户端不可读说明）。
- [ ] **D8**：`VaultStatus.key_source === 'machine'` 时在凭证库与设置页显示“DPAPI 同账户程序可解密”警示。
- [ ] **F-14**：备份恢复导致 `legacy_unconfirmed` / `target_mismatch` 时的表单指引文案（显示当前目标与绑定目标，引导重新确认或改回）。

**Acceptance**
- U7、U12 与 UI 三门禁全绿。
- 所有异常/备份恢复态均有可执行 UI 入口；窄栏/深浅主题可读。

**Gate（F-17）**
- UI 三命令 + Rust 迁移/清理测试（R26–R29）。
- 派发独立评审 prompt **必须原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt`**，并输出完整数据操作表。

---

## Task 6：全量验证、真实窗口 W1–W8 与文档收口

**Files**
- Modify：`docs/ops/foundation.md`、`docs/plans/2026-12-04-phase0-closeout.md`、`docs/ops/client-security-checklist.md`、`docs/design/design-spec.md`（D1 安全例外）、`docs/specs/2026-11-24-sync-and-android-design.md`
- Add：验收报告（含 HEAD/证据/截图清单）

**Steps**
- [ ] 跑五条固定门禁，记录 HEAD、`git status`、命令、退出码、耗时。
- [ ] 跑定向安全测试：C1–C17、R1–R33、U1–U12。
- [ ] 独立执行真实窗口验收 **W1–W8**（隔离 `appDirectoriesOverride`）。
- [ ] 派发独立只读评审（原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt`，F-17），复核攻击序列、数据操作表与声明边界（F-3/F-4/F-5）。
- [ ] 更新 foundation / closeout / checklist / design-spec / sync 文档与 release note（v2 单向升级、强制备份、`vault.json.bak-sec1-*`、D8 机器库、F-5 `observe`、SEC-2/SEC-3）。

**Acceptance & Gate（F-16、F-17）**
- 五条门禁全绿；无 clippy warning。
- **W1–W8 任一项未实机执行即标 `BLOCKED`，`docs/ops/foundation.md` 保持 `⚠️`，严禁宣称 SEC-1 完成或 PASS**。
- 独立评审附两份门禁块且无未闭环 Foundation/Critical。
- 全文无“可抵御被攻陷 WebView”或“A1 下原生确认可信边界成立”的过度声明。
- 未提交/未发布（除非用户另行指示）。

---

## 真实窗口验收清单（Task 6 执行，F-16）

| 项 | 操作 | 判据 | 证据 |
|---|---|---|---|
| W1 | 编辑 host-owned 目标并保存 | `MB_YESNOCANCEL` 原生对话框出现；凭证名与分字段旧/新目标完整显示；默认“否”；Esc/关闭 `×`/取消均映射取消；主窗模态 | 截图 + 文本 + 时间 |
| W2 | 取消 W1（否/取消/Esc/×） | 书签、绑定、凭证材料未变；表单保持打开并提示“未保存” | 截图 + 文件哈希 |
| W3 | 确认 W1（是） | 目标变更；测试/接通可用；SSH 指纹仍按首连/变更流程 | 截图 + 连接结果 |
| W4 | v1 夹具升级 | 解锁显示待升级提示且使用被阻止；保存弹确认；接受后可用且生成 `vault.json.bak-sec1-*`；拒绝后仍阻止 | 夹具哈希 + 截图 + 备份文件 |
| W5 | 备份恢复重新授权 | 恢复 v1 备份回 `LegacyUnconfirmed` 阻断；恢复旧 v2/旧书签目标不一致阻断并可重新确认；无秘密泄露 | 备份文件 + 截图 |
| W6 | 后台/并发确认 | 后台不弹；连续调用只一个对话框、第二次 Busy 提示；关闭后可继续 | 截图/日志时间线 |
| W7 | 密钥凭证改目标 | 无需重新粘贴密钥；确认后连接成功 | 截图 + 连接结果 |
| W8 | 长/特殊字符与长前缀碰撞 | 共享 ≥200 字符前缀仅尾部不同的目标完整显示且可区分（无 `...` 截断）；超长凭证名独立截断不挤占目标；含 bidi/零宽/控制/填充字符拒弹（fail closed）；非 ASCII 主机或用户名显示同形警示与码点注记（或超 2048 时保留完整目标+汇总警示） | 截图 |

未实机执行项必须写 `BLOCKED`，foundation 保持 `⚠️`（F-16）。

## 回滚计划

1. 代码回滚：按 Task 顺序 revert；若 v2 已写，旧客户端无法读取，必须先恢复 `vault.json.bak-sec1-*`。
2. 数据回滚：停止应用 → 将 `vault.json.bak-sec1-<ts>` 复制回 `vault.json`（v1 恢复后回到 `LegacyUnconfirmed` 需重新确认，F-14）→ 重启解锁。
3. 原生确认受阻/撤回（F-11）：回退 Task 3 至方案 D（删旧建新），保留 Task 1/2 绑定校验，同步收缩声明。
4. 声明回滚：W1–W8 或独立评审未全部闭环前，`foundation.md` 保持 `⚠️`，严禁写“SEC-1 完成”。

## 验收完成定义

- 五条门禁全绿 + **W1–W8 全部实机 PASS**（有 `BLOCKED` 则不能宣称完成，F-16）+ 独立评审附两份门禁块通过（F-17）。
- C1–C17、R1–R33、U1–U12 全绿。
- 文档声明严格限定窄范围；SEC-2、SEC-3 与 F-5 风险显式登记，未宣称“可抵御被攻陷 WebView”。

## 附：任务与测试 ID 对照（1-to-1 对齐设计 §14，F-18）

| Task | 测试 ID | 覆盖的关键 Findings |
|---|---|---|
| Task 1 | C1–C17、R27–R28 | F-6、F-7、F-9、F-12、F-15 |
| Task 2 | R1–R13、R22–R26、R29–R30 | F-5、F-7、F-8、F-10、F-11、F-14 |
| Task 3 | R14–R21、R31–R33 | F-1、F-2、F-7、F-13、D5、D6 |
| Task 4 | U1–U11 | F-1、F-5、F-8、F-10 |
| Task 5 | U7、U12（+ 依赖 R26–R29） | F-8、F-9、F-14、D7、D8 |
| Task 6 | W1–W8 + 五条固定门禁 | F-1、F-2、F-3、F-4、F-16、F-17、F-18 |

完整 Findings 闭环对照表（F-1..F-18）见设计文档 §17。
