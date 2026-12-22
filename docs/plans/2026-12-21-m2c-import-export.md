# M2c B2-B2 主机与分组导入导出（不含秘密）实施计划

- 日期：2026-12-21（修订：2026-12-21 对抗评审闭环 F1–F14，D-IE-1..D-IE-4 已全部闭环）
- 依据设计：`docs/specs/2026-12-21-m2c-import-export-design.md`
- 上游范围：`docs/plans/2026-11-24-m2c-quick-commands.md` Task 3
- 执行模式：TDD + SDD（每 Task 独立实现 + 独立评审，评审与实现分离）
- 决策前置状态：**D-IE-1 = A（用户书面批准）**、**D-IE-2..D-IE-4（已裁定）** 已全部闭环（F12）；待 scoped 独立复审闭环文档后即可直接开工 Task 1。

## Global Constraints

1. **零秘密契约**：导出 JSON（`schema_version: 1`、`exported_at`、`groups`、`bookmarks`、`tunnels`）**严禁**包含任何凭证秘密、`credential_id`、后端令牌、同步密钥、恢复码、`last_connected_at` 或本机路径；`host-owned` 凭证连名称也不导出（`credential_name: null`）。
2. **SEC-1 强耦合（fail closed，F3/F4/F5）**：
   - 导入禁止按名称匹配任何 `host-owned` 凭证；
   - `overwrite` 保留既有 `host-owned` 原引用必须**严格满足 `binding_allows_bookmark` 全部 5 项条件**（索引存在、`owner_bookmark_id == B.id`、`Confirmed`、`target.validate().is_ok()`、`matches_parts`），任一不满足即默认 `skip`（D-IE-3），仅允许显式 `overwrite_strip_credential` 剥离为 `None`；
   - `overwrite` 命中既有共享凭证或 `Confirmed` `host-owned` 且导入项未命中共享凭证时，**默认保留原引用**（F4）；
   - `ambiguous_existing_host` 后端硬拒绝 `overwrite` 与 `overwrite_strip_credential`（F5）；
   - 凭证库未解锁且既有主机 `credential_id.is_some()` 时禁止任何 `overwrite`；导入**绝不**修改 `vault.json`、**绝不**弹 Win32 `MessageBoxW`。
3. **单锁事务、锁序与原子备份（F1/F7，D-IE-4）**：
   - 维持单文件 `bookmarks.json`（无 `groups.json`）；锁序统一为 `credential_reference_gate (read) → vault (Mutex) → StoreDoc (Mutex)`；
   - 经 `BookmarkStore::transact_import(&self, plan)` 在单次文档锁内完成：`preview_token` 确定性复核（`tk_core` 复用 `sha2 = "0.11"`，F6）→ 写前 `.tmp + sync_all + rename` 原子备份 `bookmarks.json.bak-import-<unix_ms>[-<n>]`（校验源 `!is_link_like && is_file()`，F7）→ 单次 `write_doc_atomic` 提交 → 失败完整回滚 `groups` 与 `bookmarks` 双集合。
4. **路径与不可信输入安全（F2/F8/F9）**：
   - 导出 `export_bookmarks_to_path(path, overwrite: bool)`（D-IE-2）硬拒绝 `<app_data_dir>` 子路径、非 `.json` 扩展名、Windows ADS/保留设备名、父目录或目标 `is_link_like`；
   - 导入流式限 10 MiB、拒非普通文件（`!is_file()`）/链接、`deny_unknown_fields`、复用 `is_forbidden_target_char` 与 `validate_tunnel_rules`；
   - **严禁**调用 `store_error()` 或透传 `serde_json::Error` / `io::Error` 原文，统一固定短语 `PAYLOAD_PARSE_FAILED` + 脱敏结构化错误码。
5. **文件选择器与无原生消息框（D-IE-1 = A，F14）**：仅给既有 `windows-sys = "0.61"` 启用 `Win32_UI_Controls_Dialogs` 调用 `GetOpenFileNameW`/`GetSaveFileNameW`（零新第三方依赖）；除文件选择器外禁止任何原生消息框；UI 文案仅维护 `ui/src/i18n/zh-CN.json`（F11），统一术语“主机”。
6. **强制门禁块**：派发每个涉数据 Task 的评审/审计/验收 prompt **必须原样附入**两份文件全文：
   - `project-lifecycle/references/foundation-gate-block.txt`
   - `project-lifecycle/references/data-operation-gate-block.txt`
   未附视为评审无效。
7. **真机验收即最终门禁**：未完成隔离真机验收 `IE-W1..W8` 前不得宣称 B2-B2 完成/PASS；任一项无法执行须标 **`BLOCKED`** 并记录原因与复查命令。

## 五条固定验证门禁

```powershell
cargo test -p core
cargo test --manifest-path src-tauri/Cargo.toml --lib
npm --prefix ui run build
npm --prefix ui run lint
npm --prefix ui run test
```

---

## Task 1：Core 导出/导入 DTO、全量校验器、`preview_token` 与 `transact_import`

**Files（预期；F10 已补全）**：
- Create: `core/src/import_export.rs`
- Modify: `core/src/lib.rs`（导出 `pub mod import_export;`）
- Modify: `core/src/store/mod.rs`（将 `write_bytes_atomic` 改为 `pub` 供导出原子写复用）
- Modify: `core/src/store/bookmarks.rs`（新增 `transact_import`）
- Create: `core/tests/import_export.rs`

**步骤（TDD）**：
1. 先写失败测试 `IE-C1..IE-C17`：
   - `IE-C1`：导出 DTO 含 `schema_version: 1`、`exported_at`、`groups`、`bookmarks`、`tunnels`，不含 `credential_id`、`last_connected_at` 或秘密字段。
   - `IE-C2`：未知字段（含 `credential_id`/`password`/`private_key`/`token`/`sync_key`/`recovery_code`）拒绝（`unknown_field`），且错误信息不含原文。
   - `IE-C3`：版本边界：缺省、`0`、`2` 均拒绝（`unsupported_version`）。
   - `IE-C4`：字节上限 `10 MiB` 允许、`10 MiB + 1` 拒绝；非法 UTF-8 / 坏 JSON / 尾随字节均拒绝并映射固定短语 `PAYLOAD_PARSE_FAILED`。
   - `IE-C5`：`exported_at` 空/超 64/非 RFC 3339/危险字符拒绝。
   - `IE-C6`：条数上限：分组 500/501、主机 2000/2001、总隧道 10000/10001、单主机隧道 32/33。
   - `IE-C7`：字段长度边界：`name` 100/101、`host`/`username` 255/256（chars & UTF-16，不静默 trim）、`credential_name` 100/101、`color` 白名单。
   - `IE-C8`：危险字符：所有字符串字段覆盖 C0/C1、Bidi、零宽、不可见/填充字符（复用 `is_forbidden_target_char`）。
   - `IE-C9`：主机端口 `0` 拒绝，`1`/`65535` 允许。
   - `IE-C10`：分组 ID 重复、悬空 `parent_id`、自引用、2/3 节点成环拒绝。
   - `IE-C11`：分组嵌套深度 16 允许、17 拒绝；同级重名拒绝，不同父级允许同名。
   - `IE-C12`：主机重复 ID、悬空 `group_id`、同文件重复 `(host, port, username)`（精确比较）拒绝。
   - `IE-C13`：隧道悬空 `bookmark_id`、跨主机重复隧道 ID、local 非回环、dynamic 非空 target、remote 端口 0 合法。
   - `IE-C14`：`compute_preview_token`（复用 `core` 的 `sha2 = "0.11"`）：确定性（输入乱序结果一致）；任一 `StoreDoc` 字段（含 `tunnels`/`last_connected_at`/`credential_id`）、`owner_bookmark_id`、`VaultSlot` 三态或文件字节变化均产生不同 token。
   - `IE-C15`：`BookmarkStore::transact_import` 正向：单锁内完成闭包复核/备份回调并一次写入多个分组与主机。
   - `IE-C16`：`transact_import` 写盘失败（Windows 只读/目录占用）：返回 `Err`，内存 `groups` 与 `bookmarks` **双集合完整回滚**，磁盘原样不变，无 `.tmp` 残留；闭包返回 `Err` 时不写盘。
   - `IE-C17`：`transact_import` 空变更集 no-op（目标只读仍返回 `Ok(())` 且不触发写盘）。
2. 实现最小代码使测试全绿。
3. 验证：`cargo test -p core`。
4. **独立评审**：原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt`。
5. Commit：`feat(core): import/export v1 schema, validation, preview token, and transact_import`.

---

## Task 2：Tauri 命令层、路径防护、SEC-1 耦合、单锁提交与原子备份

**Files（预期；F10 已补全）**：
- Create: `src-tauri/src/import_export_commands.rs`
- Modify: `src-tauri/src/local_fs.rs`（将 `is_link_like` 改为 `pub(crate)`）
- Modify: `src-tauri/src/commands.rs`（将 `BOOKMARKS_BACKUP_PREFIX`、`path_exists_no_follow`、`write_backup_new` 改为 `pub(crate)`；不改变既有语义）
- Modify: `src-tauri/src/lib.rs`（注册模块与命令）

**暴露命令**：
- `export_bookmarks_to_path(path: String, overwrite: bool, state)` → `ExportResult`
- `import_bookmarks_preview(path: String, state)` → `ImportPreview`
- `import_bookmarks_commit(request: ImportCommitRequest, state)` → `ImportCommitResult`

**步骤（TDD）**：
1. 先写失败测试 `IE-R1..IE-R15`：
   - `IE-R1`：已解锁导出：共享写 `credential_name`，`host-owned`（含 `confirmed`/`legacy_unconfirmed`/`missing`）写 `null`；全文不含 `credential_id`、秘密、`last_connected_at`。
   - `IE-R2`：未解锁导出成功，所有 `credential_name` 为 `null`，`omitted_credential_names == true`。
   - `IE-R3`：**导出路径硬防护（F2 / D-IE-2）**：
     - `overwrite = false` 且目标已存在 → 拒绝 `target_exists`；
     - 目标位于 `<app_data_dir>` 内（如 `vault.json`、`bookmarks.json`、子目录文件）→ 拒绝 `unsafe_path`；
     - 非 `.json` 扩展名（`.txt`、无扩展名）→ 拒绝；大写 `.JSON` 允许；
     - Windows ADS（`foo.json:stream`）与保留设备名（`CON.json`、`NUL.json`、`COM1.json`）→ 拒绝；
     - 父目录或目标为链接（Windows 用目录 junction 测试，若无创建 symlink 权限则记录跳过原因并验证 `FILE_ATTRIBUTE_REPARSE_POINT`；F14）；目标为目录 → 拒绝；
     - 写盘失败时原目标无损且无 `.tmp`。
   - `IE-R4`：导入读取拒绝非普通文件（目录、链接/junction）与 `> 10 MiB`（流式 `take(limit + 1)`）（F8）。
   - `IE-R5`：分组映射：唯一路径复用既有 ID；新路径生成新 UUID；既有分组含环/悬空父组（`visited` 防死循环）与既有同路径多组歧义（`ambiguous_existing_group`）不静默复用且不栈溢出（F8）；合并深度 > 16 或总数 > 1000 拒绝。
   - `IE-R6`：冲突策略 `skip`/`overwrite`（保留 `last_connected_at` 与 `id`，新隧道 UUID）/`keep_both`；**`ambiguous_existing_host` 硬拒绝 `overwrite`/`overwrite_strip_credential`**（F5）。
   - `IE-R7`：共享凭证匹配：0→`unmatched`、1→`matched`、≥2→`ambiguous`、未解锁→`vault_locked`（不阻断）；**`overwrite` 命中既有共享凭证且导入为 `null`/`unmatched`/`host_owned_blocked` 时默认保留原共享凭证**（F4），显式选解除才置 `None`。
   - `IE-R8`：**SEC-1**：仅同名 `host-owned` 凭证时返回 `host_owned_blocked`（`None`），绝不匹配。
   - `IE-R9`：**SEC-1 `overwrite` 5 项全校验（F3）**：
     - 5 项全满足（索引存在、`owner == B.id`、`Confirmed`、target 合法、精确相等）：默认保留原 `Some(C)`（F4），匹配共享 `S` 时可显式切走；
     - **跨 owner 伪造引用**（`B.credential_id == Some(C)` 但 `binding.owner_bookmark_id != B.id`）：按异常态拦截，禁普通 `overwrite`；
     - 目标不一致（改写磁盘 `bookmarks.json`）/ target 非法 / 索引缺失 / `LegacyUnconfirmed` / `missing`：禁普通 `overwrite`，仅 `skip`（D-IE-3 默认）/`keep_both`/`overwrite_strip_credential` → `None`，`vault.json` 字节哈希不变；
     - 未解锁且 `B.credential_id.is_some()`：禁任何 `overwrite`。
   - `IE-R10`：**单锁并发 TOCTOU（F1）**：预览后并发修改书签/分组/凭证或导入文件，提交返回 `preview_stale`，零备份、零写入；锁序不发生死锁（多线程压力校验）。
   - `IE-R11`：提交伪造 `host-owned` 或不存在凭证 ID 作为歧义选择 → 拒绝 `invalid_credential_selection`。
   - `IE-R12`：**原子写前备份（F7）**：通过 `.tmp + sync_all + rename` 生成 `bookmarks.json.bak-import-<unix_ms>`；同毫秒冲突 `-<n>` 不覆盖；校验源 `!is_link_like && is_file()`（源为链接则中止）；可被 `vault_list_backups`（**在 `VaultSlot::Locked` 状态下实测**；F9）识别；全 `skip` 不建备份；备份失败中止且原库无损。
   - `IE-R13`：`transact_import` 写盘失败返回 `io`，双集合回滚，备份留存，原文件无损。
   - `IE-R14`：**错误与日志脱敏（F9）**：全文断言未使用 `store_error()` 与 `serde_json::Error::to_string()`；返回错误与日志不含 host/port/username、`credential_name`、完整路径或 JSON 原文；`vault.json` 前后 SHA-256 恒等。
   - `IE-R15`：验证 `vault_list_backups` + `local_reveal_path` 定位 `bookmarks.json.bak-import-*` 在未解锁态可正常返回。
2. 实现最小代码使测试全绿。
3. 验证：`cargo test --manifest-path src-tauri/Cargo.toml --lib`。
4. **独立评审**：原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt`。
5. Commit：`feat(app): import/export IPC with path guards, transact_import, SEC-1 5-point check, and atomic backup`.

---

## Task 3：Win32 文件选择器适配层（D-IE-1 = A，零新增第三方依赖）

**Files（预期）**：
- Modify: `src-tauri/Cargo.toml`（仅给既有 `windows-sys = "0.61"` 增 `Win32_UI_Controls_Dialogs` 特性；**不新增第三方 crate、不改 `ui/package.json`、不改 `capabilities/default.json`**）
- Create: `src-tauri/src/file_picker.rs`
- Modify: `src-tauri/src/lib.rs`（注册 `pick_import_file`、`pick_export_file`）

**实现要求（F14）**：
- `pub trait FilePicker: Send + Sync`（测试注入 `FakeFilePicker`）。
- Windows `Win32FilePicker`：`spawn_blocking` 调用 `GetOpenFileNameW` / `GetSaveFileNameW`；主窗 `hwnd` 非 0 且未销毁（否则 `unavailable`，不回退 NULL）；单飞 `AtomicBool` + RAII 复位；`OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_PATHMUSTEXIST`（导入加 `OFN_FILEMUSTEXIST`；导出加 `OFN_OVERWRITEPROMPT`）；**`lpstrDefExt = "json"`**；**双 null 结尾** `lpstrFilter`；**32768 UTF-16** `lpstrFile` 缓冲；主窗销毁守卫；`CommDlgExtendedError() == 0` 映射 `Cancelled`。
- 建议导出文件名不含秘密（如 `tktermial-hosts-YYYY-MM-DD.json`）。
- 单测覆盖：取消/空路径/不可用平台/扩展名补全/单飞并发拒绝/默认文件名脱敏；另跑 `cargo metadata`/锁文件核对确认无新增第三方依赖。

**验证**：`cargo test --manifest-path src-tauri/Cargo.toml --lib`。
**独立评审**：原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt`。
**Commit**：`feat(app): win32 system file picker adapter without new deps`.

---

## Task 4：前端导入导出预览对话框、备份定位入口、i18n 与无障碍

**Files（预期；F11 已修正）**：
- Create: `ui/src/features/import-export/api.ts`
- Create: `ui/src/features/import-export/ImportPreviewDialog.tsx`
- Create: `ui/src/features/import-export/ImportPreviewDialog.css`
- Modify: `ui/src/App.tsx`、`ui/src/features/settings/SettingsDialog.tsx`（增加 `导出主机`、`导入主机` 与 **「定位备份」** 按钮，后者复用 `vault_list_backups` + `local_reveal_path` 且在未解锁态可用；F9）
- Modify: `ui/src/i18n/zh-CN.json`（仅中文资源，统一术语“主机”；F11）
- Create: `ui/src/features/import-export/__tests__/ImportPreviewDialog.test.tsx`

**步骤（TDD）**：
1. 先写失败测试 `IE-U1..IE-U11`：
   - `IE-U1`：默认浏览态连接中心与设置页均可见“导出主机”/“导入主机”/“定位备份”按钮。
   - `IE-U2`：导出传 `overwrite: true`（仅系统保存对话框确认后调用）；取消静默；成功示计数；未解锁附注；失败示重试。
   - `IE-U3`：导入预览汇总版本、分组（新增/复用/歧义/异常）、主机、隧道、凭证匹配统计。
   - `IE-U4`：全局与单条冲突策略切换；`ambiguous_existing_host` 禁用覆盖仅允 `skip`/`keep_both`（F5）。
   - `IE-U5`：SEC-1 标注：`host_owned_blocked` 明确文案；跨 owner/目标变化/legacy/missing 默认 **`skip`**（D-IE-3），仅允 `skip`/`keep_both`/`overwrite_strip_credential`（F3）。
   - `IE-U6`：`overwrite` 命中共享凭证且导入未命中时默认选中“保留原共享凭证”，可切“解除为未配置”（F4）。
   - `IE-U7`：未解锁时冲突项禁用所有 `overwrite`；共享凭证歧义下拉默认“留空”。
   - `IE-U8`：提交防重入、提交中 Esc 不关；非提交态 Esc/取消零调用；**焦点陷阱 + 关闭焦点归还触发按钮**（F13）。
   - `IE-U9`：`aria-modal="true"`、`aria-labelledby`、`aria-live` 断言；**2000 条预览滚动主体 + 固定底栏 + 过滤搜索**渲染与筛选断言（F13）。
   - `IE-U10`：`preview_stale` 引导「重新预览」；全部错误码映射可读中文文案（含 `PAYLOAD_PARSE_FAILED` 固定短语）；结果摘要含可点击「定位备份」（未解锁同样可用；F9）。
   - `IE-U11`：无 `window.alert/confirm/prompt`；面向用户文案无“书签”术语。
2. 实现最小组件与样式（兼容浅/深主题与窄栏）。
3. 验证：`npm --prefix ui run build`、`npm --prefix ui run lint`、`npm --prefix ui run test`。
4. **独立评审**：含 UX 五态/焦点/无障碍/术语，原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt`。
5. Commit：`feat(ui): host import/export preview dialog, backup reveal, and a11y`.

---

## Task 5：隔离真机验收与报告

**输出报告**：`docs/plans/2026-12-21-m2c-import-export-report.md`（使用 `docs/ops/acceptance-template.md`）。

**真机验收项（`IE-W1..W8`）**：
- `IE-W1`：真实导出含分组、共享/host-owned 凭证主机、隧道的库；脚本扫描确认零秘密、零 `credential_id`、零 `host-owned` 名称、零 `last_connected_at`；实测尝试导出到 `<app_data_dir>` 内被拒。
- `IE-W2`：真实导入空隔离实例，分组/主机/隧道恢复，共享按名称命中，未命中/同名 `host-owned` 为未配置且不阻断。
- `IE-W3`：真实冲突 `skip` / `overwrite`（保留 `last_connected_at` 与未命中共享凭证）/ `keep_both` 验证。
- `IE-W4`：真实 SEC-1 耦合（目标不一致与 `legacy_unconfirmed` 主机）：默认 `skip`，显式 `overwrite_strip_credential` 后 `credential_id = null`、**`vault.json` SHA-256 恒等**、原凭证可由诊断入口发现。
- `IE-W5`：真实 `.tmp + sync_all + rename` 备份 `bookmarks.json.bak-import-<unix_ms>` 生成、未解锁态点击「定位备份」可在资源管理器定位、写盘失败回滚无损、手工恢复重启可用。
- `IE-W6`：真实 Win32 `GetOpenFileNameW` / `GetSaveFileNameW`（无扩展名自动补 `.json`、取消、覆盖提示、无 `MessageBoxW`）。
- `IE-W7`：真实 WebView2 视觉/交互：2000 条预览滚动/搜索/固定底栏、深浅主题、窄栏、Esc/焦点归还截图。
- `IE-W8`：清理隔离实例与临时目录，不触碰真实 `%APPDATA%`/`%LOCALAPPDATA%`；五门禁终跑记录退出码。

**BLOCKED 规则**：
- `IE-W1..W8` 任一项未实机执行即标 **`BLOCKED`** 并记录复查命令与原因；**严禁标 PASS 或宣称 B2-B2 完成**。
- 独立验收/评审必须原样附 `foundation-gate-block.txt` 与 `data-operation-gate-block.txt` 及 A-E 结论。
