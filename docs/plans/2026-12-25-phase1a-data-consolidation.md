# Phase 1a：数据收口与 Schema 版本化实施计划（TDD）

- 日期：2026-12-25
- 版本：Rev.2（闭环独立双门禁审查 C1–C4 / I1–I5 / M1–M4，直接可执行）
- 设计依据：[2026-12-25-phase1-sync-foundation-design.md](../specs/2026-12-25-phase1-sync-foundation-design.md)
- 基线提交：`c52b126`（G-M3 收口通过）
- **硬性约束**：
  - **零新增依赖**：不修改 `Cargo.toml`、`Cargo.lock`（722 包）、`ui/package.json`、`src-tauri/tauri.conf.json`
  - **MSRV `1.90`**：不调用 unstable API，UTF-8 回退沿用字符边界安全方法
  - **门禁计数精准闭合**：`APP_LOCK_ALLOWLIST` 保持 **`10`**，`APP_LOCK_GATED_COMMANDS` **`105 → 125`**，`generate_handler!` **`115 → 135`**
  - **测试隔离**：一切真机验收使用独立临时 `APPDATA`（严禁触碰 `%APPDATA%\com.tktermial.app`），结束清理全部隔离目录与进程
  - **不混入 Phase 1b**：本批不含 Argon2id / HKDF / XChaCha20-Poly1305 / 同步引擎 / 快照导入导出

---

## Task 1：`core` 层 — `StoreDoc` v2、`fs_guard` 复制备份与三份规范存储

### 目标文件
- 修改：`core/src/fs_guard.rs`（新增 `ensure_upgrade_backup_copy`、`ensure_upgrade_backup_copy_with`）
- 修改：`core/src/store/mod.rs`（`StoreDoc` v2、`schema_version` 探测、顶层 `extra` 保真、`StoreError::UnsupportedVersion` / `StoreError::ReadOnly`、只读保护）
- 修改：`core/src/store/bookmarks.rs`、`core/src/store/groups.rs`（首次升级写前调用复制备份；`read_only` 状态拒绝全部写入；暴露 `status()`）
- 新增：`core/src/settings.rs`（`settings.json` v1 规范存储、白名单 6 项校验、幂等迁移规则、损坏 fail-closed + 重置备份）
- 新增：`core/src/transfer_history.rs`（`transfer_history.json` v1 规范存储、墓碑/清空线、裁剪策略、幂等合并迁移、坏条目逐条跳过统计）
- 新增：`core/src/command_history.rs`（`command_history.json` v1 规范存储、默认关、敏感模式跳过、清洗、裁剪、墓碑/清空线）
- 修改：`core/src/lib.rs`（导出 `settings`、`transfer_history`、`command_history`）

### 精确 DTO / Schema / 错误码

1. **`fs_guard.rs`**：
   - `pub fn ensure_upgrade_backup_copy(path: &Path, tag: &str, allowed_tags: &[&str], backup_done: &mut bool) -> Result<Option<PathBuf>, FsGuardError>`
   - 与 `backup_and_remove_file` 区别：**仅流式复制 + `sync_all()` + `create_new(true)` + 撞名递增 `[-<n>]`，绝不删除原文件**；写入失败清理半截备份并中止。
   - 同时检查 `is_reparse_point`，拒绝符号链接/NTFS junction。

2. **`store/mod.rs` (`StoreDoc` v2 + `StoreDocState`，闭环 C1/C2/C3)**：
   - `pub const STORE_SCHEMA_VERSION: u32 = 2;`
   - `StoreError` 新增：`UnsupportedVersion`、`ReadOnly`、`ReparsePoint`。
   - `StoreDocState`：`{ doc: StoreDoc, read_only: bool, unsupported_version: Option<serde_json::Value>, loaded_schema_version: u32, upgrade_backup_done: bool, upgrade_backup_file: Option<String> }`，统一登记进 `SHARED_DOCS`（`Arc<Mutex<StoreDocState>>`）。
   - **单一工厂函数（闭环 C1）**：`pub fn load_shared_stores(path: &Path) -> Result<(BookmarkStore, GroupStore), StoreError>`；仅读盘一次并共享同一个 `Arc<Mutex<StoreDocState>>`，彻底杜绝 `GroupStore::load` 二次读盘阻塞启动。
   - `StoreStatus` DTO：`{ schema_version: u32, read_only: bool, unsupported_version: Option<String>, upgrade_backup_file: Option<String> }`。
   - `StoreDoc`：`schema_version`（缺省按 `1`）、`bookmarks`、`groups`、`#[serde(default, flatten)] extra: serde_json::Map<String, serde_json::Value>`。
   - **`serde_json::Value` 顶层探测（闭环 C2）**：废除 `StoreVersionProbe { schema_version: Option<u32> }`！仅 JSON 语法非法或非顶层对象返回 `Corrupt`；若存在 `schema_version` 键但不是精确无符号整数 `1` 或 `2`（含 `0`、`>= 3`、`"3"`、`3.0`、`true`、`null`、溢出 `u64::MAX`），一律进入 `UnsupportedVersion` + `read_only = true`，**绝不隔离、绝不覆写原文件**。
   - **唯一收口写入口（闭环 C3）**：全部 **10** 个真实写入口（`BookmarkStore::{upsert, delete, clear_credential, clear_all_credential_references, touch_last_connected, transact_import, save}` + `GroupStore::{upsert, delete, save}`）均路由至 `write_doc_atomic`；在 `SHARED_DOCS` 锁内统一检查 `if state.read_only { return Err(StoreError::ReadOnly); }` 并调用 `ensure_upgrade_backup_copy`（`.bak-schema-<unix_ms>[-<n>]`）。`transact_import` 入口先查 `read_only`，且在非空导入集合确认后、执行 `.bak-import-*` 之前先完成 `.bak-schema-*` 备份；任一备份失败均回滚内存并中止写入。

3. **`settings.rs` (`settings.json` v1，闭环 C2/C4)**：
   - `SETTINGS_FILE_NAME = "settings.json"`、`SETTINGS_SCHEMA_VERSION = 1`、`MAX_SETTINGS_FILE_BYTES = 64 * 1024`。
   - 版本探测：同 `store/mod.rs` 采用 `serde_json::Value` 顶层对象探测，仅接受精确无符号整数 `1`。
   - `ThemeSetting`: `Dark | Light`（`snake_case`）。
   - `SettingsValues`: `theme`、`cursor_highlight`、`terminal_cursor_blink`、`transfer_verify_sha256`、`transfer_history_retention_days` (`1..=3650`, 默认 `30`)、`transfer_history_retention_count` (`1..=5000`, 默认 `200`)。
   - `SettingsFile`: `schema_version`、`legacy_migrated`、`legacy_migrated_at_unix_ms`、`#[serde(flatten)] values: SettingsValues`、`field_updated_at_unix_ms: BTreeMap<String, u64>`、`#[serde(default, flatten)] extra`。
   - **`reset_corrupt` 语义（闭环 C4）**：先备份 `.bak-corrupt-*`，写回默认 v1 时**必须置 `legacy_migrated = true`**（`legacy_migrated_at_unix_ms = Some(now)`），防止重启后旧 `localStorage` 静默复活覆盖重置。
   - `SettingsPatch`：全 `Option<_>` 字段；若全空则 no-op。
   - `SettingsLoadState`: `Ok | Missing | Corrupt | UnsupportedVersion | Io`。
   - `SettingsError`: `InvalidValue`、`Corrupt`、`UnsupportedVersion`、`ReparsePoint`、`Io`（全部固定短语，零路径回显）。
   - `stable_setting_record_id(key: &str) -> Option<String>`：映射精确 6 项 `setting:<key>`，非白名单返回 `None`。

4. **`transfer_history.rs` (`transfer_history.json` v1，闭环 C2/C4/I3/M3)**：
   - `TRANSFER_HISTORY_FILE_NAME = "transfer_history.json"`、`MAX_TRANSFER_HISTORY_FILE_BYTES = 16 * 1024 * 1024`、`MAX_TOMBSTONES = 10_000`、`MAX_HISTORY_KEY_CHARS = 128`。
   - 版本探测：同 `serde_json::Value` 顶层对象探测，仅接受精确无符号整数 `1`。
   - `TransferHistoryDirection`: `Upload | Download`（`lowercase`）。
   - `TransferHistoryRecord`: `history_key`（硬校验 `1..=128` 字符且不含控制/Bidi/不可见字符，`M3`）、`id` (`> 0`)、`session_id` (`> 0`)、`host_id: Option<String>`、`direction`、`local_path`、`remote_path`、`size`、`result` (`"done"`)、`finished_at_unix_ms`。
   - `TransferHistoryTombstone`: `history_key`、`id`、`finished_at_unix_ms`。**墓碑匹配严格仅按 `history_key`（严禁 `|| tombstone.id === record.id`，闭环 I3）**。
   - **`reset_corrupt` 语义（闭环 C4）**：先备份 `.bak-corrupt-*`，写回默认 v1 时**必须置 `legacy_migrated = true`**。
   - `TransferHistoryMigrationReport`: `{ migrated: bool, imported: usize, deduplicated: usize, skipped_corrupt: usize, pruned: usize }`。
   - `TransferHistoryError`: `InvalidPayload`、`Corrupt`、`UnsupportedVersion`、`PayloadTooLarge`、`ReparsePoint`、`Io`。

5. **`command_history.rs` (`command_history.json` v1，闭环 C2/I4)**：
   - `COMMAND_HISTORY_FILE_NAME = "command_history.json"`、`MAX_COMMAND_HISTORY_FILE_BYTES = 8 * 1024 * 1024`、`MAX_COMMAND_TEXT_CHARS = 2_048`。
   - 版本探测：同 `serde_json::Value` 顶层对象探测，仅接受精确无符号整数 `1`。
   - `CommandHistoryConfig`: `enabled` (默认 `false`)、`sync_enabled` (默认 `false`)、`retention_days` (`1..=365`, 默认 `30`)、`max_entries` (`10..=5000`, 默认 `500`)。
   - `CommandSourceKind`: `Ssh | Local | QuickCommand`（`snake_case`）。
   - `CommandHistoryEntry`: `id: Uuid`、`bookmark_id: Option<Uuid>`、`command: String`、`created_at_unix_ms: u64`、`source_kind`。
   - `AppendOutcome`: `Recorded(CommandHistoryEntry) | Disabled | SkippedSensitive | SkippedRedacted | Invalid`。
   - 清洗/脱敏（闭环 I4）：拒收控制/Bidi/零宽字符或空/超长；检测 `is_sensitive == true` 返回 `SkippedSensitive`；命中敏感模式（大小写不敏感：`password=`, `passwd=`, `token=`, `secret=`, `api_key=`, `aws_secret_access_key`, `pgpassword=`, `mysql_pwd=`, `export .*key=`, `authorization:`, `x-api-key:`, `-----begin `, `sshpass -p`, `curl -u`, `://user:pass@`）返回 `SkippedRedacted` 且绝不落盘。

### TDD 失败测试清单（先写红灯测试再实现）
- `fs_guard`: `ensure_upgrade_backup_copy` 保留原文件、撞名递增 `-1`、注入写失败清理半截备份且 `backup_done` 保持 `false`、拒绝 symlink/junction。
- `store`:
  - 缺 `schema_version` 的 v1 `bookmarks.json` 读取成功，首次写入前生成 `.bak-schema-*`，落盘 `schema_version == 2`；后续写入不重复备份。
  - 顶层未知字段 `"future_meta": {"a": 1}` 在 `upsert`/`delete` 往返后完好保真。
  - `schema_version` 非法/未来值探测矩阵（闭环 C2）：`"3"`、`3.0`、`true`、`null`、`0`、`99`、`u64::MAX` 均进入 `UnsupportedVersion` 只读保护，原字节未被修改、未生成 `.bak-*`（对 `StoreDoc`、`settings`、`transfer_history`、`command_history` 四份存储全覆盖）。
  - `load_shared_stores` 在 `schema_version = 99` 时返回两个共享同一 `StoreDocState` 的只读 store（闭环 C1）。
  - 全部 10 个写入口在 `read_only` 态均拒写；`transact_import` 保证 `.bak-schema-*` 先于 `.bak-import-*` 及业务写盘，任一备份失败均回滚且中止（闭环 C3）。
  - `.bak-schema-*` 写入失败时中止写盘，内存回滚、原 v1 字节不变。
  - 并发调用 `upsert` 仅产生 **1** 份升级备份。
- `settings`:
  - 默认值往返、白名单域边界校验（`retention_days=0/3651`、`retention_count=0/5001` 拒绝）。
  - 幂等迁移：首次迁入成功置 `legacy_migrated = true`；二次调用不覆盖已通过 `settings_patch` 更新的较新字段；部分非法字段仅回退该字段到默认。
  - 损坏 JSON / 未来版本 fail-closed，原字节不变；`reset_corrupt` 先备份 `.bak-corrupt-*` 再写默认 v1 且 **`legacy_migrated == true`**（闭环 C4）。
  - `stable_setting_record_id` 对 6 项返回 `Some("setting:...")`，对 `fontSize`/`downloadDir`/`concurrency` 等返回 `None`。
- `transfer_history`:
  - 裁剪顺序（先按天边界保留，再按条数取最近 N 条）。
  - 墓碑仅按 `history_key` 精确抑制（同 `id` 不同 `history_key` **不得**被误杀，闭环 I3）+ 清空线抑制（`finished_at <= cleared_at` 拦截，晚于清空线放行）。
  - `history_key` 超 `128` 字符或含控制/Bidi 字符拒收（闭环 M3）。
  - `clear_scoped` 按 `host_id` / `host_id=null && session_id` 精准清空并写墓碑、不动全局清空线。
  - 幂等并集迁移：坏条目逐条跳过并准确返回 `skipped_corrupt`、重复 `history_key` 去重、不覆盖已存在的 Rust 端墓碑/清空线。
  - `reset_corrupt` 写回默认 v1 且 **`legacy_migrated == true`**（闭环 C4）。
- `command_history`:
  - 默认 `enabled == false`、`sync_enabled == false`，未开启时 `append` 返回 `Disabled` 且不落盘。
  - `is_sensitive == true` → `SkippedSensitive`；命中 `token=` / `password=` / `sshpass -p` / `curl -u` / `https://user:pass@host` / `aws_secret_access_key` / `pgpassword=` / `mysql_pwd=` / `x-api-key:` / `export API_KEY=` / `-----BEGIN ` → `SkippedRedacted` 且文件中零出现（闭环 I4）。
  - `Debug` 输出绝不包含命令正文。
  - 单条删除/按 `bookmark_id` 清除/全局清空均写墓碑/清空线；缩小 `max_entries` 立即裁剪。

### 验证命令
```powershell
$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'
cargo test -p core
cargo clippy -p core --all-targets -- -D warnings
```

---

## Task 2：`src-tauri` 层 — 20 项 IPC、串行锁、双门禁与 `app_lock` 计数更新

### 目标文件
- 新增：`src-tauri/src/data_consolidation.rs`（封装 19 项新命令：`settings_*` ×4、`transfer_history_*` ×7、`command_history_*` ×7、`data_store_reveal_target` ×1；结构化错误 `{ code, message }` 全部固定短语零回显）
- 修改：`src-tauri/src/store_commands.rs`（新增 `bookmarks_store_status` ×1，入口显式 `state.ensure_unlocked()?`，闭环 M1）
- 修改：`src-tauri/src/commands.rs`（`AppState` 新增 3 把独立 `Arc<tokio::sync::Mutex<()>>`：`settings_lock`、`transfer_history_lock`、`command_history_lock`；`init` 改调 `load_shared_stores(&bookmarks_path)` 仅读盘一次（闭环 C1）；`backup_kind_for` / `vault_delete_backup` 区分并豁免 `bookmarks.json.bak-schema-*` 误删（闭环 C4）；更新 `static_source_audit_for_gates_upgrades_and_emit_suppression` 覆盖全部 125 项门禁命令）
- 修改：`src-tauri/src/app_lock.rs`（`APP_LOCK_GATED_COMMANDS` `105 → 125`；测试 `static_handler_classification_covers_all_115_commands` → `..._all_135_commands`）
- 修改：`src-tauri/src/lib.rs`（在 `generate_handler!` 注册全部 20 项新命令）

### 关键并发与门禁契约
- **锁序（严格无环）**：`settings_lock → transfer_history_lock`；`command_history_lock` 独立；**严禁**嵌套 `app_lock.runtime` 或 `emit_gate`。
- **双门禁**：全部异步磁盘命令入口第一句 `state.ensure_unlocked()?`，持有串行锁后及 `spawn_blocking` 返回前再次 `state.ensure_unlocked()?`；锁屏时返回 `{ code: "app_locked", message: "application is locked" }` 且绝不泄漏数据或写成功状态。
- **`data_store_reveal_target`（闭环 M2）**：入参固定枚举 `"data_dir" | "bookmarks" | "settings" | "transfer_history" | "command_history"`；服务端拼装路径、经 `fs_guard::ensure_no_reparse_ancestors` / `ensure_not_reparse_file` 校验后复用既有 Win32 资源管理器打开逻辑；**目标文件 `Missing` 时回退定位 `data_dir`（绝不误报错）**；**不接受前端传入任意路径**。

### TDD 失败测试清单
- `app_lock::tests::static_handler_classification_covers_all_135_commands`（精确断言 `allow == 10`、`gated == 125`、`registered == 135`、零重叠、零遗漏、零幽灵）。
- `commands::m3_b4_app_lock_integration_tests::static_source_audit_for_gates_upgrades_and_emit_suppression` 校验全部 20 项新命令入口含 `ensure_unlocked()`。
- 锁屏态集成测试：置 `locked = true` 后逐一调用全部 20 项新命令，均返回 `app_locked`，磁盘零变动。
- `settings_patch` 缩小保留策略与 `transfer_history_record_done` 并发调用无死锁、最终条数符合新策略。
- `bookmarks.json` 未来版本 `schema_version = 99` 启动：`AppState::init` 成功（`BookmarkStore` 与 `GroupStore` 共享同一只读 `StoreDocState`，闭环 C1）、`bookmarks_store_status` 返回 `read_only = true, unsupported_version = "99"`、原文件字节未变、`bookmarks_upsert`/`groups_upsert` 均返回只读错误。
- `vault_delete_backup` 对 `bookmarks.json.bak-schema-*` 拒绝误删（闭环 C4）；`data_store_reveal_target` 对缺失目标文件回退定位 `data_dir`（闭环 M2）；对非白名单枚举值反序列化拒绝。

### 验证命令
```powershell
$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'
cargo test -p tktermial --lib static_ -- --nocapture
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

---

## Task 3：`ui` 层 — 一次性幂等迁移桥接、模块切换、popout 适配与设置页 UI

### 目标文件
- 新增：`ui/src/features/dataConsolidation/dataConsolidationApi.ts`（全部 20 项 IPC 强类型封装 + 错误码映射）
- 新增：`ui/src/features/dataConsolidation/legacyMigration.ts`（一次性幂等迁移协调器：仅主窗口且 `!appLocked` 时运行；只读读取旧键、不删原键、坏条目容错、并发单飞防重入）
- 修改：`ui/src/theme/theme-utils.ts`、`ui/src/theme/ThemeProvider.tsx`（主题读写经 Rust `settings_*`；初始渲染先用 `localStorage` 快速兜底防止白闪，异步就绪后以 Rust 为准；**`applyTheme` 仅更新 `<html data-theme>`，不再反写 `localStorage.setItem('tk-theme', theme)`（闭环 I2）**；顺手更新 `theme-utils.ts` 旧头注释（闭环 M4））
- 修改：`ui/src/features/cursor/cursorHighlightSettings.ts`（`tk-cursor-highlight` 切换至 `settings_*`；`tk-cursor-hint-v1` 留本机）
- 修改：`ui/src/features/settings/terminalSettings.ts`（**拆分，闭环 I2**：`cursorBlink` 走 `settings_*`，`fontSize` 留 `tk-terminal-settings` 且写入采用读-改-写不再把 `cursorBlink` 作为权威源回写）
- 修改：`ui/src/features/settings/transferSettings.ts`（**拆分，闭环 I2**：`verifySha256` 走 `settings_*`，`concurrency`/`bandwidthKBps` 留 `tk-transfer-settings` 且写入采用读-改-写不再把 `verifySha256` 作为权威源回写）
- 修改：`ui/src/features/sftp/transferHistory.ts`、`ui/src/features/sftp/transferStore.ts`（记录/墓碑/清空线/保留策略切换至 `transfer_history_*` & `settings_*`；缺失 `historyKey` 旧记录迁移时生成**确定性指纹键**（闭环 I3）；保持 `persistenceEnabled = false` popout 单写者适配——**popout 下 `transferStore.ts:636,1075` 经 `recordDone` 及 `remove`/`clear*`/`settings_patch` 全部写 IPC 均严禁发出（闭环 I1）**，仅只读拉取或收主窗事件）
- 新增：`ui/src/features/settings/CommandHistorySection.tsx`（命令历史开关、默认关闭风险提示、同步开关占位说明、诚实声明「自动跳过仅为辅助防线，不能保证 100% 检出秘密」（闭环 I4）、保留天数/上限、单条/全部清空「不可撤销」确认（闭环 M4）、损坏备份重置）
- 新增：`ui/src/features/settings/DataStorageSection.tsx`（展示 `bookmarks.json` / `settings.json` / `transfer_history.json` / `command_history.json` 状态与版本、只读警告、损坏备份重置按钮并注明重置后不自动从旧 `localStorage` 复活（闭环 C4）、`.bak-corrupt-*` 资源管理器人工管理说明（闭环 C4）、「在资源管理器中显示」定位按钮）
- 修改：`ui/src/features/settings/SettingsDialog.tsx`（挂载 `CommandHistorySection` 与 `DataStorageSection`）
- 修改：`ui/src/App.tsx`（启动与解锁 `wasLocked && !appLocked` 后触发 `runLegacyMigrationIfNeeded`；锁屏 `appLocked && !wasLocked` 时清空内存中的命令历史与瞬态数据状态）
- 修改：`ui/src/i18n/zh-CN.ts`（全部新增中文文案与错误映射，遵循既有词条规范）

### 关键 UX 与安全纪律
- **无原生弹窗**：损坏重置、清空命令历史等破坏性动作走应用内 `ConfirmDialog`。
- **默认状态零惊吓**：命令历史默认关闭并明示「仅记录显式命令提交，自动跳过敏感口令模式，且默认不同步」。
- **亮暗双主题与窄屏**：新增设置分区沿用既有 `settings-section`、`tokens.css` 变量、44px 控件与 0 圆角规范。
- **不删除原 `localStorage`**：迁移完成后原键完整保留；`tk-terminal-settings` 与 `tk-transfer-settings` 中 `fontSize` / `concurrency` / `bandwidthKBps` 继续独立读写，互不干扰。

### TDD 失败测试清单
- `legacyMigration.test.ts`：
  - 首次迁移（有旧键 + Rust 未迁移）→ 调 `settings_migrate_from_legacy` 与 `transfer_history_migrate_from_legacy`；**原 `localStorage` 键未删除**；UI 切换为 Rust 返回值。
  - 重复启动（Rust `legacy_migrated === true`）→ 不再覆盖 Rust 新值。
  - 模拟 IPC 失败 / `app_locked` → 原 `localStorage` 键完好、静默降级、下次调用可重试。
  - `localStorage` 混入坏 JSON 与非法历史记录 → 合法项正常迁移、坏项跳过不抛异常。
  - `popout` 窗口标记下调用 `runLegacyMigrationIfNeeded` → 零写 IPC。
- `terminalSettings` / `transferSettings` 字段拆分单测：修改 `fontSize` 不发 `settings_patch`；修改 `cursorBlink` 发 `settings_patch` 且不抹除 `localStorage.fontSize`；`verifySha256` 同理。
- `transferHistory` / `transferStore` 单测：popout `persistenceEnabled = false` 时迁移、`recordDone`（含 `transferStore.ts:636,1075` 路径）、`remove`、`clearScoped`、`clearAll`、`settings_patch` 全部 **0** 写 IPC（闭环 I1）；缺 `historyKey` 旧记录两次迁移生成完全一致的确定性指纹键（闭环 I3）；主窗下失败时不改内存。
- `theme-utils` / `terminalSettings` / `transferSettings` 单测：`applyTheme` 不反写 `localStorage['tk-theme']`（闭环 I2）；拆分键更新不回写 Rust 权威字段。
- `CommandHistorySection` / `DataStorageSection` 组件测试：默认关闭态、开启需清晰提示、损坏态展示「备份并重置」、未来版本只读态禁用编辑但保留定位按钮。
- `App` 锁屏联动测试：锁屏清零命令历史内存列表；解锁后重载设置/历史并检查迁移。

### 验证命令
```powershell
cd E:\Projects\TKtermial\ui
npm test
npx tsc --noEmit
npm run build
npm run lint
```

---

## Task 4：全量自动化门禁与隔离真机验收矩阵（`DC-W1..DC-W8`）

### 全量自动化门禁
1. `git diff c52b126..HEAD --stat -- Cargo.lock ui/package.json src-tauri/tauri.conf.json` → **零改动**（`Cargo.lock` 保持 **722** 包）。
2. `git diff c52b126..HEAD --check` → 退出码 `0`。
3. `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'; cargo test --workspace` → 0 fail。
4. `cargo clippy --workspace --all-targets -- -D warnings` → 0 warn / 0 err。
5. `cd ui; npm test; npx tsc --noEmit; npm run build; npm run lint` → 0 err。
6. 秘密扫描：零真实密钥/口令/令牌命中。

### 隔离真机验收矩阵（`APPDATA` 独立临时目录 + loopback 桩环境）

| 编号 | 场景 | 验收断言 |
|---|---|---|
| **DC-W1** | 旧版 v1 `bookmarks.json` + 既有 `localStorage` 升级迁移 | 首次写入书签自动生成 `bookmarks.json.bak-schema-*`，新文件含 `"schema_version": 2` 且顶层未知字段完好；`settings.json` 与 `transfer_history.json` 正确落地且原 `localStorage` 键未删除 |
| **DC-W2** | 迁移幂等与不覆盖较新 Rust 值 | 修改主题/保留策略后篡改 `localStorage` 旧值并重启 → 界面仍显示 Rust 端较新值，未被旧值回滚 |
| **DC-W3** | `localStorage` 部分损坏 + 迁移失败回滚 | 注入坏 JSON 历史条目 + 只读目录触发迁移失败 → 不崩溃、不删原 `localStorage`、恢复目录后重启幂等补迁 |
| **DC-W4** | `bookmarks.json` / `settings.json` / `transfer_history.json` 未来版本只读保护 | 预置 `schema_version: 99` → 应用正常启动、数据存储分区显示只读警告、写入被拒、原文件字节 SHA-256 100% 不变且无 `.bak-*` |
| **DC-W5** | 损坏文件 fail-closed + 备份并重置 | 预置截断 `settings.json` / `command_history.json` → 拒绝静默覆盖；设置页应用内确认重置后生成 `.bak-corrupt-*` 并恢复默认 v1；定位按钮可触发（Explorer 物理聚焦可列 `⚠️` 待人工复核） |
| **DC-W6** | 命令历史隐私与清除 | 默认关闭态不记录；开启后敏感模式与含 `token=` 命令被跳过且文件零出现；单条/全部清空后刷新为空 |
| **DC-W7** | `SftpPopout` 单写者与应用锁联动 | 主窗+popout 同时打开，popout 不触发迁移不覆盖主窗历史；开启应用锁后锁定 → 20 项新 IPC 均拒 `app_locked`，命令历史内存清零；解锁后自动重载恢复 |
| **DC-W8** | 亮/暗双主题 & `1024×680` / `1440×900` 目视终检 | 截图核验设置页新增「命令历史」「数据与存储」分区排版、文字无溢出、对比度合规、零控制台错误 |

### 收尾检查
- 核对真实 `%APPDATA%\com.tktermial.app\{bookmarks.json,known_hosts,vault.json}` 字节数与 SHA-256 与基线 **100% 一致**。
- 清理全部隔离 `accept*` 目录与测试进程，确认零残留。
- 产出 Phase 1a 验收报告并同步更新 `foundation.md` / `deferred-physical-acceptance.md`（若产生物理 Explorer 等 `⚠️` 项）。

---

## Rev.2 修订变更摘要（闭环独立审查）

| 编号 | 修订内容 | 对应章节 |
|---|---|---|
| C1 | Task 1/2 明确 `StoreDocState` + 单一工厂 `load_shared_stores`，`AppState::init` 仅读盘一次并补 `schema_version = 99` 双 store 只读集成测试 | Task 1, Task 2 |
| C2 | 全 4 份 JSON 存储统一 `serde_json::Value` 顶层探测；补 `"3"`、`3.0`、`true`、`null`、`0`、`99`、`u64::MAX` TDD 矩阵 | Task 1 |
| C3 | 补齐全部 10 个写入口（`BookmarkStore` 7 + `GroupStore` 3）；`read_only` 检查与 `.bak-schema-*` 收口至 `write_doc_atomic`；明确 `transact_import` 备份顺序 | Task 1 |
| C4 | `settings`/`transfer_history` `reset_corrupt` 强制置 `legacy_migrated = true`；`vault_delete_backup` 豁免 `.bak-schema-*` 误删；`DataStorageSection` 注明 `.bak-corrupt-*` 经 Explorer 人工管理 | Task 1, Task 2, Task 3 |
| I1 | `SftpPopout`（`persistenceEnabled === false`）严禁发出全部写 IPC，覆盖 `transferStore.ts:636,1075` 路径并补单测 | Task 3 |
| I2 | `applyTheme` 停止反写 `tk-theme`；拆分键更新采用读-改-写不覆盖 Rust 权威字段 | Task 3 |
| I3 | Rust 墓碑抑制仅按 `history_key`；前端迁移缺键记录生成确定性指纹键 | Task 1, Task 3 |
| I4 | 扩充 `command_history` 敏感模式规则集与 UI 诚实声明 | Task 1, Task 3 |
| M1–M4 | `bookmarks_store_status` 显式 `ensure_unlocked()`；`data_store_reveal_target` 缺失回退 `data_dir`；`history_key` 长度/控制字符校验；清空历史「不可撤销」提示与 `theme-utils.ts` 旧注释更新 | Task 1, Task 2, Task 3 |
