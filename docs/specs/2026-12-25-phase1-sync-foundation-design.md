# TKtermial Phase 1（数据收口 + 同步地基 + E2E 加密快照）架构设计

- 日期：2026-12-25
- 版本：Rev.2（闭环独立双门禁审查 C1–C4 / I1–I5 / M1–M4；待用户确认高影响决策后进入 Phase 1a TDD 实施）
- 状态：设计完成，未改动任何生产代码 / `Cargo.toml` / `Cargo.lock` / `ui/package.json` / `src-tauri/tauri.conf.json`
- 基线提交：`HEAD` `c52b126`（M3 B3–B7 全部收口通过 [G-M3 终审报告](../plans/2026-12-25-g-m3-final-review-report.md)）
- 上位规范：[2026-11-24-sync-and-android-design.md](./2026-11-24-sync-and-android-design.md)、[2026-11-24-phase-1-sync-foundation.md](../plans/2026-11-24-phase-1-sync-foundation.md)
- 平台范围：Windows（当前交付与真机验收）+ 平台抽象预留 Android；不涉及 Linux / Apple 生态 / Web
- MSRV 约束：`1.90`（`src-tauri/Cargo.toml` 声明 `rust-version = "1.90"`）
- 零新增依赖约束：`Cargo.lock`（当前 **722** 个 `[[package]]`）**零新增 `[[package]]`**；`ui/package.json` 与 `src-tauri/tauri.conf.json` 零新增依赖与权限

> [!IMPORTANT]
> 本设计严格将 Phase 1 拆分为两个可独立审查、独立提交、独立隔离真机验收的子批：
> - **Phase 1a**：数据收口与 Schema 版本化（无加密算法、无同步引擎、无快照 UI）
> - **Phase 1b**：同步引擎核心 + 端到端加密 + E2E 快照与最小 UI（离线/仅引擎，不接 WebDAV / S3 / Gist / 局域网发现）

---

## 1. 基线对齐与硬性约束

### 1.1 M3 收口基线（`HEAD` `c52b126`）

| 维度 | 当前基线事实（代码核实） | Phase 1 对齐约束 |
|---|---|---|
| IPC 锁屏门禁分类 | `src-tauri/src/app_lock.rs:47-169`：`APP_LOCK_ALLOWLIST` **10** 项、`APP_LOCK_GATED_COMMANDS` **105** 项、`generate_handler!` **115** 项 | 静态测试 `static_handler_classification_covers_all_115_commands` 同步更新为精确新计数；Phase 1a 全部 20 项新 IPC 归入门禁（**`10 / 125 / 135`**），绝不扩张白名单 |
| 凭证库格式 | `core/src/credentials.rs:51,258-269`：`VaultDocument` `VAULT_SCHEMA_VERSION = 3`，含 `credentials`、`host_bindings`、`host_owned`；`#[serde(deny_unknown_fields)]` | 严格保持 v3 兼容；`ensure_upgrade_backup_with`（v1 → `.bak-sec1-*`，v2 → `.bak-totp-*`）作为 schema 升级备份范本 |
| SEC-1 绑定不变量 | `core/src/credential_target.rs:103-118` 与 `core/src/credentials.rs:297-302`：`HostBindingState::Confirmed` 必须有 `target: Some(_)`；`HostBindingState::LegacyUnconfirmed` **必须**为 `target: None` | **关键约束**：同步/快照导入的待确认 `host-owned` 记录落地 `vault.json` v3 时一律置 `LegacyUnconfirmed` + `target: None` + `confirmed_at_unix_ms: None`，绝不把远端未确认目标写入 `HostBinding.target` |
| TOTP 格式冻结 | `core/src/totp.rs:22-65`：`data_encoding::BASE32_NOPAD`、`algorithm` ∈ `"sha1"\|"sha256"\|"sha512"`、`digits` ∈ `{6, 8}`、`period` ∈ `15..=120`、秘密字节 `10..=128`（`10..=15` 返回弱密钥提示） | 同步解密载荷中 `"totp"` 完全遵循该编码；零明文日志；导入 `host-owned` 含 `totp` 记录一律 fail-closed |
| 共享文件守卫 | `core/src/fs_guard.rs`：`is_reparse_point`、`ensure_not_reparse_file`、`ensure_not_reparse_dir`、`ensure_no_reparse_ancestors`、`backup_and_remove_file`、`is_windows_reserved_device_name`、`has_ntfs_ads_colon`、`has_windows_device_prefix` | Phase 1 全部新落盘文件（`settings.json`、`transfer_history.json`、`command_history.json`、`local_sync_index.json`、快照文件）统一经 `fs_guard` 校验；补一个共享 **copy-backup** 辅助函数（不移除原文件）供 schema 升级备份复用 |
| 既有存储基线 | `core/src/store/mod.rs:138-144`：`StoreDoc` **无**顶层 `schema_version` 与未知字段保真；`core/src/store/quick_commands.rs:35`：`quick_commands.json` 已有 `schema_version = 1` + 未来版本只读保护；`core/src/app_lock.rs:37`：`app_lock.json` v1；`core/src/highlight.rs:25`：`highlight_rules.json` v1；`core/src/session_restore.rs:31`：`session-restore/` v1 | Phase 1a 收口 `StoreDoc` v2（关闭 G-M3 Minor #3）；`app_lock.json`、`highlight_rules.json` v1、`session-restore/` 保持纯本地，绝不进入同步/快照 |
| 永久排除红线 | `2026-11-24-sync-and-android-design.md` §2/§4.2：终端输出、scrollback、命令块、会话日志、`session-restore/`、`highlight_rules.json` v1、后端凭据、同步密钥、设备私钥、恢复码 | 任何同步记录种类、白名单键或快照导出范围严禁包含上述数据 |

### 1.2 阶段拆分与依赖关系

```mermaid
flowchart LR
  M3["M3 收口基线 (c52b126)"] --> P1A["Phase 1a：数据收口与 Schema 版本化"]
  P1A --> GATE1A["1a 门禁：Cargo/UI/Clippy + DC-W1..DC-W8 隔离真机验收"]
  GATE1A --> P1B["Phase 1b：同步引擎 + E2E 加密 + 快照与最小 UI"]
  P1B --> GATE1B["1b 门禁：向量/篡改/合并/快照往返 + Windows 实机验收"]
  GATE1B --> P2["Phase 2：WebDAV / S3 / Gist 适配器（后续独立设计）"]
```

---

## 2. Phase 1a：数据收口与 Schema 版本化

### 2.1 `StoreDoc` v2（`bookmarks.json`）

当前实现：`core/src/store/mod.rs:138-144`：

```rust
#[derive(Default, Serialize, Deserialize)]
struct StoreDoc {
    #[serde(default)]
    bookmarks: Collection<Bookmark>,
    #[serde(default)]
    groups: Collection<Group>,
}
```

升级目标（`STORE_SCHEMA_VERSION = 2`）：

1. **顶层字段与 `StoreDocState` 共享包装（闭环 C1）**：
   ```rust
   pub const STORE_SCHEMA_VERSION: u32 = 2;

   fn default_store_schema_version() -> u32 { 1 }

   #[derive(Default, Serialize, Deserialize)]
   struct StoreDoc {
       #[serde(default = "default_store_schema_version")]
       schema_version: u32,
       #[serde(default)]
       bookmarks: Collection<Bookmark>,
       #[serde(default)]
       groups: Collection<Group>,
       /// 顶层未知字段保真（避免未来小版本新增顶层字段被静默丢弃）。
       #[serde(default, flatten)]
       extra: serde_json::Map<String, serde_json::Value>,
   }

   /// 共享文档运行态：统一登记进 SHARED_DOCS（Arc<Mutex<StoreDocState>>）。
   struct StoreDocState {
       doc: StoreDoc,
       read_only: bool,
       /// 若存在非法/未来版本，保留其脱敏文本表示（仅用于 UI 提示，不写日志秘密）。
       unsupported_version: Option<serde_json::Value>,
       loaded_schema_version: u32,
       upgrade_backup_done: bool,
       upgrade_backup_file: Option<String>,
   }
   ```
   - **单一工厂函数（闭环 C1）**：新增 `pub fn load_shared_stores(path: &Path) -> Result<(BookmarkStore, GroupStore), StoreError>`；`AppState::init`（`src-tauri/src/commands.rs:726-745`）**仅读盘一次**并让 `BookmarkStore` 与 `GroupStore` 共享同一个 `Arc<Mutex<StoreDocState>>`，彻底杜绝 `GroupStore::load` 二次读盘报错阻塞启动！
   - `extra` 序列化时透传原值；反序列化后若原文件缺 `schema_version`，按 `1` 识别（不写入 `extra`）。
   - **条目级未知字段评估**：`Bookmark` 与 `Group`（`core/src/model.rs:10-43`）当前用于 IPC 与前端严格 DTO，若直接加 `extra` 需同步调整 `PartialEq` 与 `import_export.rs` 零秘密校验。Phase 1a **仅做顶层 `StoreDoc.extra` 保真**；条目级前向兼容保留至同步记录信封层（`SyncRecord` 按版本演进），避免 `import_export` 与未知秘密字段穿透风险。
2. **`serde_json::Value` 顶层版本探测与 fail-closed（闭环 C2）**：
   - **废除** `StoreVersionProbe { schema_version: Option<u32> }`（会因 `"3"`/`3.0`/`true`/`null`/溢出反序列化报错而误走损坏隔离！）。
   - 统一改为 **`serde_json::Value` 顶层对象探测**：
     1. 原始字节 `serde_json::from_slice::<serde_json::Value>(&bytes)` 失败，或根节点不是 `Value::Object` → `StoreError::Corrupt`（维持既有 `isolate_corrupt_bookmarks`）。
     2. 根节点是对象，检查 `obj.get("schema_version")`：
        - 不存在 → 视为 legacy v1（`loaded_schema_version = 1`）；
        - `Some(v)` 且 `v.as_u64()` 为精确无符号整数 `1` → legacy v1（`loaded_schema_version = 1`）；
        - `Some(v)` 且 `v.as_u64()` 为精确无符号整数 `2` → 正常 v2（`loaded_schema_version = 2`）；
        - **其他任何情形**（含 `0`、`>= 3`、字符串 `"3"`、浮点 `3.0`、布尔 `true`、`null`、负数、溢出 `u64::MAX`）→ **一律进入 `UnsupportedVersion` 只读降级态**（`read_only = true`、内存空集合、**绝不触发 `isolate_corrupt_bookmarks`、绝不覆写原文件**）。
     3. 版本合法（`1` 或 `2`）后再反序列化为 `StoreDoc`；若业务字段损坏则返回 `StoreError::Corrupt`。
   - 三份新存储（`settings.json` / `transfer_history.json` / `command_history.json`）采用**同一 `serde_json::Value` 探测规则**（仅接受缺省—仅用于明确允许时—或精确无符号整数 `1`；其余一律 `UnsupportedVersion` 只读保护，绝不误判为 `Corrupt`）。
3. **写入口全收口与升级前 `.bak-schema-*` 备份（闭环 C3）**：
   - 核实 `core/src/store/` 全部 **10** 个真实写入口（`BookmarkStore` 7 个 + `GroupStore` 3 个，注：复核源码较初审“9 个”多出 1 个，全部列齐）：
     - `BookmarkStore::{upsert, delete, clear_credential, clear_all_credential_references, touch_last_connected, transact_import, save}`
     - `GroupStore::{upsert, delete, save}`
   - **`read_only` 拒写检查与 `ensure_upgrade_backup_copy`（`.bak-schema-<unix_ms>[-<n>]`）统一收口到 `write_doc_atomic` 内部**（持有 `SHARED_DOCS` 锁内原子完成；`create_new(true)` + `sync_all()`；失败清理半截备份并中止写盘、回滚内存）。
   - **`transact_import` 顺序保证**：入口持锁后**最先**检查 `if state.read_only { return Err(StoreError::ReadOnly.into()); }`；在非空待导入集合确认、且 `plan` 内部写入 `.bak-import-*` **之前**先执行 `.bak-schema-*` 备份（通过向 `transact_import` 传入或拆分的回调保证 `.bak-schema-*` 先于 `.bak-import-*` 及业务写盘；任一备份失败均回滚内存并中止写入；空导入集合不写盘、不产生多余备份）。
   - `schema_version == 2` 时正常读写，不产生升级备份。
4. **重解析点守卫**：读写 `bookmarks.json` 前均调用 `fs_guard::ensure_not_reparse_file`；`ReparsePoint` 拒绝且不覆盖目标。

### 2.2 全量 `localStorage` 键盘点表（源码逐行核实）

经全仓库 `ui/src/**/*.{ts,tsx}`（排除测试文件）扫描核实：
- `localStorage` 持久化键共 **19** 个，分布在 **15** 个模块（另含 `App.tsx`、`CursorBeacon.tsx`、`ThemeProvider.tsx`、`SftpPopout.tsx` 调用方）。
- `sessionStorage`：生产代码 **0** 处使用。
- `indexedDB`：生产代码 **0** 处使用。
- `i18nextLng`：生产代码 **0** 处使用（当前无持久化语言切换键）。

| # | 精确 key | 常量名 & 读写文件（行号） | 形态与默认值 | 归类 | Phase 1a 是否迁 Rust | 目标存储 / 字段 | 稳定 `RecordId` |
|---|---|---|---|---|---|---|---|
| 1 | `tk-theme` | `THEME_STORAGE_KEY` — `ui/src/theme/theme-utils.ts:17,52`；`ThemeProvider.tsx:17` | 裸串 `'dark' \| 'light'`，默认 `'dark'` | **可同步白名单** | **是** | `settings.json` → `theme` | `setting:theme` |
| 2 | `tk-cursor-highlight` | `CURSOR_HIGHLIGHT_STORAGE_KEY` — `ui/src/features/cursor/cursorHighlightSettings.ts:20,50,92` | 裸串 `'on' \| 'off'`，默认 `'on'` | **可同步白名单** | **是** | `settings.json` → `cursor_highlight` | `setting:cursor_highlight` |
| 3 | `tk-terminal-settings` | `TERMINAL_SETTINGS_STORAGE_KEY` — `ui/src/features/settings/terminalSettings.ts:17,75,86` | JSON `{fontSize: 12..18, cursorBlink: bool}`，默认 `{13, true}` | **字段拆分**：`cursorBlink` **可同步白名单**；`fontSize` **仅本地**（DPI/屏幕尺寸差异） | **部分迁**（仅 `cursorBlink` 迁 Rust；`fontSize` 留本机 `localStorage`） | `settings.json` → `terminal_cursor_blink`（`fontSize` 仍留 `tk-terminal-settings`） | `setting:terminal_cursor_blink` |
| 4 | `tk-transfer-settings` | `TRANSFER_SETTINGS_STORAGE_KEY` — `ui/src/features/settings/transferSettings.ts:23,101,114` | JSON `{concurrency: 1..5, bandwidthKBps: 0\|64..1048576, verifySha256: bool}`，默认 `{3, 0, false}` | **字段拆分**：`verifySha256` **可同步白名单**；`concurrency`/`bandwidthKBps` **仅本地**（设备网络/移动流量差异） | **部分迁**（仅 `verifySha256` 迁 Rust；`concurrency`/`bandwidthKBps` 留本机 `localStorage`） | `settings.json` → `transfer_verify_sha256` | `setting:transfer_verify_sha256` |
| 5 | `tk-transfer-history-settings` | `TRANSFER_HISTORY_SETTINGS_KEY` — `ui/src/features/sftp/transferHistory.ts:38,249,328` | JSON `{retentionDays: 1..3650, retentionCount: 1..5000}`，默认 `{30, 200}` | **可同步白名单** | **是** | `settings.json` → `transfer_history_retention_days`、`transfer_history_retention_count` | `setting:transfer_history_retention_days`、`setting:transfer_history_retention_count` |
| 6 | `tk-transfer-history` | `TRANSFER_HISTORY_STORAGE_KEY` — `ui/src/features/sftp/transferHistory.ts:35,261,298` | JSON `TransferHistoryRecord[]` | **可同步（历史记录）** | **是** | `transfer_history.json` → `records` | `transfer:<historyKey>` |
| 7 | `tk-transfer-history-tombstones` | `TRANSFER_HISTORY_TOMBSTONES_KEY` — `ui/src/features/sftp/transferHistory.ts:41,273,308` | JSON `TransferHistoryTombstone[]` | **可同步（历史墓碑）** | **是** | `transfer_history.json` → `tombstones` | `transfer:<historyKey>`（`deleted=true`） |
| 8 | `tk-transfer-history-cleared-at` | `TRANSFER_HISTORY_CLEARED_AT_KEY` — `ui/src/features/sftp/transferHistory.ts:44,285,318` | JSON `number`（Unix ms）或空 | **可同步（清空水位）** | **是** | `transfer_history.json` → `cleared_at_unix_ms` | `SpaceManifest.transfer_history_cleared_at_unix_ms`（单一权威同步水位，不再使用 `setting:*`） |
| 9 | `tk-download-settings` | `DOWNLOAD_SETTINGS_STORAGE_KEY` — `ui/src/features/settings/downloadSettings.ts:17,50,61` | JSON `{downloadDir: string \| null}`，默认 `{null}` | **仅本地**（OS 路径与设备存储差异，§4.2 固化） | 否 | 保留 `localStorage` | — |
| 10 | `tk-update-settings` | `UPDATE_SETTINGS_STORAGE_KEY` — `ui/src/features/update/updateSettings.ts:17,62,75` | JSON `{autoCheck: bool, skippedVersion: string \| null}`，默认 `{true, null}` | **仅本地**（桌面更新策略，Android 走不同分发） | 否 | 保留 `localStorage` | — |
| 11 | `tk-window-close` | `WINDOW_CLOSE_STORAGE_KEY` — `ui/src/features/window/closeSettings.ts:17,44,70` | 裸串 `'ask' \| 'tray' \| 'exit'`，默认 `'ask'` | **仅本地**（桌面托盘常驻语义，Android 无） | 否 | 保留 `localStorage` | — |
| 12 | `tk-cursor-hint-v1` | `CURSOR_HINT_SEEN_STORAGE_KEY` — `ui/src/features/cursor/cursorHighlightSettings.ts:23,61,70`；`CursorBeacon.tsx:34` | 裸串 `'1'`（存在即已提示） | **仅本地**（一次性 UI 轻提示标记） | 否 | 保留 `localStorage` | — |
| 13 | `tk-connect-detail` | `CONNECT_DETAIL_KEY` — `ui/src/features/tabs/ConnectProgress.tsx:17,23,55` | 裸串 `'1' \| '0'`，默认 `'1'` | **仅本地**（临时视图展开/折叠态） | 否 | 保留 `localStorage` | — |
| 14 | `tk-workspace-state` | `WORKSPACE_PREFS_KEY` — `ui/src/features/connections/workspace-prefs.ts:19`；`App.tsx:786,2181` | JSON `{groupFilterId, collapsedIds}` | **仅本地**（工作区停留视图状态） | 否 | 保留 `localStorage` | — |
| 15 | `tk-sidebar` | `SIDEBAR_KEY` — `ui/src/features/connections/workspace-prefs.ts:29`；`App.tsx:788,2124` | 裸串 `'1' \| '0'`，默认展开 | **仅本地**（面板收起状态） | 否 | 保留 `localStorage` | — |
| 16 | `tk-sidebar-width` | `SIDEBAR_WIDTH_KEY` — `ui/src/features/connections/workspace-prefs.ts:50`；`App.tsx:783,791,803,2148,2152` | 数字串 `180..=400`，默认 `200` | **仅本地**（窗口布局宽度，§4.2 固化） | 否 | 保留 `localStorage` | — |
| 17 | `tk-sftppanel-width` | `WIDTH_STORAGE_KEY` — `ui/src/features/sftp/SftpPanel.tsx:47,109,141`（界限见 `panelWidth.ts:15-21`） | 数字串 `280..=640`，默认 `320` | **仅本地**（面板宽度，§4.2 固化） | 否 | 保留 `localStorage` | — |
| 18 | `tk-sftp-popout-view` | `POPOUT_VIEW_STORAGE_KEY` — `ui/src/features/sftp/sftpViewContext.ts:46,109` | JSON `Record<string, SftpViewContext>`（仅 `popout:*`；主窗启动清空） | **仅本地**（弹出窗本地/远端路径、排序、过滤、滚动） | 否 | 保留 `localStorage` | — |
| 19 | `tk-transfers` | `TRANSFER_STORAGE_KEY` — `ui/src/features/sftp/transferStore.ts:69,404,1284` | JSON `PersistedTransferItem[]`（含 `partPath`、`fingerprint`、`restore-pending`） | **仅本地**（传输运行时状态、`.part` 路径、断点游标，§4.2 固化） | 否 | 保留 `localStorage` | — |

**统计汇总**：共 **19** 键 = **6** 键整键迁移（#1, #2, #5, #6, #7, #8）+ **2** 键字段级拆分迁移（#3 `cursorBlink`、#4 `verifySha256`）+ **11** 键纯本地保留（#9–#19）。
> 校验：`6 + 2 + 11 = 19` 键，100% 精确闭合！

> [!NOTE]
> 对 #3 `tk-terminal-settings` 与 #4 `tk-transfer-settings` 采用**字段拆分迁移**而非整键迁入 `settings.json`：迁移后仍保留本机字段于原 `localStorage` 键中（UI 启动时从 `settings.json` 读可同步字段、从原键读本机字段），避免把 `fontSize` / `concurrency` / `bandwidthKBps` 错误标记为可同步或污染 `settings.json` 白名单。

### 2.3 规范 Rust 存储模型（`core` 新增三模块）

所有新文件统一落于 `<app_data_dir>/`，统一遵循：
- 原子写：复用 `core/src/store/mod.rs::write_bytes_atomic`（同目录 PID+序号 `create_new` + `sync_all` + `rename`）。
- 安全守卫：读写前调用 `fs_guard::ensure_not_reparse_file` + `ensure_no_reparse_ancestors`（针对 `<app_data_dir>` 父目录）。
- 大小上限：防畸形大文件 OOM。
- 版本探测：统一采用 **`serde_json::Value` 顶层对象探测**（闭环 C2），仅接受精确无符号整数 `1`；其余任何值（含 `0`、`>= 2`、`"1"`、`1.0`、`true`、`null`、溢出）均进入 `UnsupportedVersion` **fail-closed 只读**（绝不自动覆写或隔离）；JSON 语法损坏或合法版本内字段非法时进入 `Corrupt` 态（**不自动覆盖原字节**），仅用户显式点击「重置并备份」时先流式备份 `.bak-corrupt-<unix_ms>[-<n>]` 再写入默认 v1。
- **重置后防复活（闭环 C4）**：`settings_reset_corrupt` 与 `transfer_history_reset_corrupt` 写回默认 v1 时**必须置 `legacy_migrated = true`**（`legacy_migrated_at_unix_ms = Some(now)`），防止下次启动旧 `localStorage` 静默复活覆盖用户重置；如需从旧 `localStorage` 重新导入，须经独立显式用户确认（不在自动迁移中发生）。
- **备份生命周期闭环（闭环 C4）**：
  - `bookmarks.json.bak-schema-*`：在 `src-tauri/src/commands.rs:4264-4276` 的 `backup_kind_for` 中将 `bookmarks.json.bak-schema-` 与 `bookmarks.json.bak-` 显式区分——`vault_delete_backup` 对 `.bak-schema-*` 豁免误删（或独立归类为 `BookmarksSchemaUpgrade` 并注明「schema 升级备份」）；
  - `settings.json.bak-corrupt-*` / `transfer_history.json.bak-corrupt-*` / `command_history.json.bak-corrupt-*`：Phase 1a 通过 `DataStorageSection` 清晰文案指引用户经「在资源管理器中显示」人工管理与清理，应用内备份管理列表/一键清理暂不实现（同步列入 §5.6「预期但暂不包含」）。
- 写盘失败回滚：先写盘成功，再提交内存变更（与 `BookmarkStore` 一致）。

#### A. `settings.json` v1（可同步白名单设置规范存储）

- 路径：`<app_data_dir>/settings.json`；字节上限 `64 KiB`。
- 结构：
  ```rust
  pub const SETTINGS_SCHEMA_VERSION: u32 = 1;

  #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
  pub struct SettingsFile {
      pub schema_version: u32,
      /// 标记一次性 localStorage 迁移已完成（防止已修改的 Rust 值被旧 localStorage 覆盖）。
      pub legacy_migrated: bool,
      pub legacy_migrated_at_unix_ms: Option<u64>,
      /// 可同步白名单字段（每项映射独立 setting:<key> 同步记录）。
      pub theme: ThemeSetting,                                // "dark" | "light"
      pub cursor_highlight: bool,                             // 默认 true
      pub terminal_cursor_blink: bool,                        // 默认 true
      pub transfer_verify_sha256: bool,                       // 默认 false
      pub transfer_history_retention_days: u32,               // 1..=3650，默认 30
      pub transfer_history_retention_count: u32,              // 1..=5000，默认 200
      /// 每项最近本地更新时间（Unix ms），仅用于迁移冲突与审计，不替代 Lamport revision。
      #[serde(default)]
      pub field_updated_at_unix_ms: BTreeMap<String, u64>,
      /// 顶层未知字段保真。
      #[serde(default, flatten)]
      pub extra: serde_json::Map<String, serde_json::Value>,
  }
  ```
- 白名单校验：所有字段均做严格域校验；未知白名单字段名拒绝写入 `settings_patch`。
- **绝不存储**：`downloadDir`、`fontSize`、`concurrency`、`bandwidthKBps`、`windowClose`、`updateSettings`、`sidebar*`、`sftppanel-width`、秘密、路径、代理或本地 shell。

#### B. `transfer_history.json` v1（传输历史规范存储）

- 路径：`<app_data_dir>/transfer_history.json`；字节上限 `16 MiB`（`5000` 条最大策略安全裕度充足）。
- 结构：
  ```rust
  pub const TRANSFER_HISTORY_SCHEMA_VERSION: u32 = 1;

  #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
  pub struct TransferHistoryFile {
      pub schema_version: u32,
      pub legacy_migrated: bool,
      pub legacy_migrated_at_unix_ms: Option<u64>,
      pub cleared_at_unix_ms: Option<u64>,
      pub records: Vec<TransferHistoryRecord>,
      pub tombstones: Vec<TransferHistoryTombstone>,
      #[serde(default, flatten)]
      pub extra: serde_json::Map<String, serde_json::Value>,
  }
  ```
- `TransferHistoryRecord` 字段严格对齐 `ui/src/features/sftp/transferHistory.ts:47-60`：`history_key`（非空稳定键，UUID 或确定性指纹键；**硬约束 `1..=128` 字符且不含控制/Bidi/不可见字符，闭环 M3**）、`id: u64`（`> 0`）、`session_id: u64`（`> 0`）、`host_id: Option<String>`、`direction: "upload" | "download"`、`local_path: String`（非空）、`remote_path: String`（非空）、`size: u64`、`result: "done"`、`finished_at_unix_ms: u64`。
- **不含**：`error`、凭证、指纹、`partPath` 等运行时或秘密字段。
- **隐私提示**：`local_path` 与 `remote_path` 可能含敏感文件名/路径，进入同步与快照时**必须随记录密文加密**；日志绝不打印路径或文件名。
- **裁剪与墓碑（闭环 I3）**：
  - 与既有前端逻辑一致：先按 `retention_days`（`finished_at >= now - days * 86_400_000`，边界保留），再按 `retention_count`（按 `finished_at` 降序取最近 N 条）。
  - **Rust 层墓碑抑制仅按 `history_key` 精确匹配**（**严禁**照抄旧前端 `|| tombstone.id === record.id`，避免后端进程重启复用 `id` 时误杀新记录！）。
  - 前端一次性迁移读取缺 `historyKey` 的旧记录时，必须生成**确定性指纹键**（基于 `id|sessionId|finishedAt|direction|size|localPath|remotePath` 的稳定 SHA-256 前缀/编码，而非随机 `crypto.randomUUID()`），确保迁移失败重试完全幂等、不重复入库。
  - 单条删除/作用域清空写 `tombstones`（上限 `10_000` 条，按时间淘汰最旧墓碑并可清理不晚于 `cleared_at` 的冗余墓碑）；全局清空推进 `cleared_at_unix_ms` 并清空 `records`；清空线抑制 `finished_at <= cleared_at` 的旧完成复活。
- **`settings.json` 与 `transfer_history.json` 联动锁序**：修改 `retention_days`/`retention_count` 时按固定无环锁序 `settings_lock → transfer_history_lock` 先校验/写盘设置再触发裁剪。

#### C. `command_history.json` v1（命令历史规范存储）

> [!WARNING]
> **高影响隐私设计**（详见 §5 待定问题 #2）：命令行文本极易包含 `--password=...`、API Token、内网 URL 或敏感参数。本设计采用 **“默认关闭采集 + 默认关闭同步 + 显式风险提示 + 保守脱敏”** 的安全默认值。

- 路径：`<app_data_dir>/command_history.json`；字节上限 `8 MiB`。
- 结构：
  ```rust
  pub const COMMAND_HISTORY_SCHEMA_VERSION: u32 = 1;
  pub const DEFAULT_COMMAND_HISTORY_MAX_ENTRIES: u32 = 500;
  pub const COMMAND_HISTORY_MAX_ENTRIES_LIMIT: u32 = 5_000;
  pub const DEFAULT_COMMAND_HISTORY_RETENTION_DAYS: u32 = 30;
  pub const COMMAND_HISTORY_RETENTION_DAYS_LIMIT: u32 = 365;
  pub const MAX_COMMAND_TEXT_CHARS: usize = 2_048;

  #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
  pub struct CommandHistoryConfig {
      pub enabled: bool,                  // 默认 false（高影响项待用户确认）
      pub sync_enabled: bool,             // 默认 false（高影响项待用户确认）
      pub retention_days: u32,            // 1..=365，默认 30
      pub max_entries: u32,               // 10..=5000，默认 500
  }

  #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
  pub struct CommandHistoryEntry {
      pub id: Uuid,                       // 稳定 SyncRecord ID：command:<uuid>
      pub bookmark_id: Option<Uuid>,      // 关联主机书签 UUID（本地终端为 None）
      pub command: String,                // 清洗后命令文本（仅用户输入，不含输出！）
      pub created_at_unix_ms: u64,
      pub source_kind: CommandSourceKind, // "ssh" | "local" | "quick_command"
  }
  ```
- **采集与隐私边界（严格红线）**：
  - **仅当 `enabled == true` 且明确为命令行提交时记录**（Phase 1a 仅提供受控存储/管理/清除/追加 API 与 UI，**不**在无回显检测可靠前抓取原始 PTY 击键字节流；如从快捷命令面板执行或经明确命令行提交入口才追加）。
  - 传入 `is_sensitive = true`（如检测到口令提示、隐藏回显模式、sudo 提示）时**硬拒绝且不落盘**。
  - 清洗规则：剔除 C0/C1/Bidi 控制字符（复用 `is_forbidden_target_char`）、去首尾换行、截断检查（超 `2048` 字符拒收，不静默存残缺命令）；对常见敏感模式执行**大小写不敏感跳过不落盘并返回 `{ recorded: false, reason: "redacted" }`**，规则集包含（闭环 I4）：
    - 键值/参数：`password=`, `passwd=`, `token=`, `secret=`, `api_key=`, `aws_secret_access_key`, `pgpassword=`, `mysql_pwd=`, `export .*key=`
    - 请求头/私钥：`authorization:`, `x-api-key:`, `-----BEGIN `
    - CLI 口令与 URL 内嵌凭据：`sshpass -p`, `curl -u`, `://user:pass@`（即方案前缀后含 `[^/\s:@]+:[^/\s@]+@`）
    - **UI 诚实声明**：自动跳过仅为辅助防线，不能保证 100% 检出秘密，请勿在命令中直接输入明文口令/密钥。
  - **与 `session-restore/` 和 `OSC 133` 命令块严格隔离**：命令历史绝不包含终端输出、scrollback 或退出码正文；`session-restore/` 与 `OSC 133` 永不同步。
  - **清除语义**：支持单条删除、按 `bookmark_id` 清除、全局清空；删除后写本地墓碑（供 Phase 1b 传播；上限 `10_000`）；关闭 `enabled` 不自动擦除既有记录，界面提供独立「立即清空」按钮。
  - **日志卫生**：任何日志、错误消息、DTO `Debug` 绝不输出 `command` 正文。

### 2.4 幂等 `localStorage → Rust` 一次性迁移协议

```mermaid
flowchart TD
  Boot["主窗口启动且 !appLocked"] --> ReadRust["并行调用 settings_get / transfer_history_get"]
  ReadRust --> Check{"legacy_migrated == true 或 status != Ok/Missing?"}
  Check -- "是（已完成 / 损坏 / 未来版本）" --> UseRust["直接使用 Rust 状态；绝不覆盖、绝不删 localStorage"]
  Check -- "否（Missing 或未迁移）" --> ReadLS["读取对应 localStorage 旧键（只读，不删）"]
  ReadLS --> Empty{"全部旧键缺失或空?"}
  Empty -- "是" --> MarkDone["调用 migrate 写 legacy_migrated=true（保持默认）"]
  Empty -- "否" --> CallMig["提交 legacy 载荷至 Rust 原子校验与合并"]
  CallMig --> Res{"IPC 返回 Ok?"}
  Res -- "Ok" --> Apply["UI 切换到 Rust 返回值；保留原 localStorage 键（标记可选 backup/不删）"]
  Res -- "Err / 锁定 / IO" --> Fallback["保持内存可读旧值，绝不删原 localStorage；下次启动/解锁后幂等重试"]
```

核心不变量：
1. **失败不删原数据**：迁移成功与否，Phase 1a 均**不删除** `localStorage` 原键（供回滚/旧版本降级安全保留，且避免误删用户未迁字段如 `fontSize`/`concurrency`/`bandwidthKBps`）。
2. **不覆盖较新 Rust 数据**：`settings_migrate_from_legacy` 与 `transfer_history_migrate_from_legacy` 在持锁后检查 `legacy_migrated`——若已为 `true` 则直接返回当前 Rust 状态（幂等 no-op）；若 Rust 端已有部分通过新接口写入的字段（`field_updated_at_unix_ms` 有值）或同 `historyKey` 记录，Rust 端优先保留，绝不用旧 `localStorage` 回滚。
3. **部分损坏处理**：前端逐键 `JSON.parse` 容错、后端逐条校验（`transfer_history` 坏条目逐条丢弃并计入 `skipped_corrupt_count`），不因单条坏数据阻断其余有效记录迁移。
4. **单实例 / 多窗口防竞态**：
   - 应用已注册 `tauri_plugin_single_instance`（`src-tauri/src/lib.rs:27`），无跨进程多实例写竞争。
   - **`SftpPopout` 单写者适配（闭环 I1）**：`SftpPopout.tsx` 挂载时维持 `setPersistenceEnabled(false)`，**绝不**触发 `settings_migrate_from_legacy` / `transfer_history_migrate_from_legacy`；且 `transferStore.ts:636,1075` 等处调用 `recordDone` 时**同样禁止发出任何写 IPC**（`transfer_history_record_done` / `remove` / `clear*` / `settings_patch`），popout 为严格只读内存视图（仅调 `*_get` 或接收主窗事件）。
   - **主题与拆分键不反写旧键（闭环 I2）**：切换为 Rust 权威后，`applyTheme` 仅更新 `<html data-theme>`，不再默认写回 `localStorage.setItem('tk-theme', theme)`（保持旧键原样用于回滚/降级与 `DC-W2` 验收）；`terminalSettings` / `transferSettings` 更新本机字段（`fontSize` / `concurrency` / `bandwidthKBps`）采用读-改-写，不再把 `cursorBlink` / `verifySha256` 作为权威源回写 `localStorage`。
5. **锁屏兼容**：`appLocked == true` 时绝不发起迁移；解锁（`wasLocked && !appLocked`）后自动触发一次迁移检查并重载缓存。

### 2.5 Phase 1a 新增 IPC 清单与 `app_lock` 门禁增量预算

基于当前基线 `src-tauri/src/app_lock.rs:47-169`：**`10` 白名单 / `105` 门禁 / `115` 总计**。

| 分组 | 命令名（精确） | 锁 | 分类 | 说明 |
|---|---|---|---|---|
| 书签状态 (1) | `bookmarks_store_status` | 无（只读快照） | Gated | 返回 `schema_version`、`read_only`、`unsupported_version`、`upgrade_backup_file` |
| 设置 (4) | `settings_get` | `settings_lock` | Gated | 读取 `SettingsFile` + 加载状态 |
| | `settings_patch` | `settings_lock`（改保留策略时加 `transfer_history_lock`） | Gated | 局部更新白名单字段；同步触发历史裁剪 |
| | `settings_reset_corrupt` | `settings_lock` | Gated | 仅 `Corrupt` 态先 `.bak-corrupt-*` 再写默认 v1 |
| | `settings_migrate_from_legacy` | `settings_lock` | Gated | 幂等一次性迁移 |
| 传输历史 (7) | `transfer_history_get` | `transfer_history_lock` | Gated | 读取记录/墓碑/清空线 + 状态 |
| | `transfer_history_record_done` | `settings_lock → transfer_history_lock` | Gated | 按 `historyKey` upsert；遵守墓碑/清空线并按当前策略裁剪 |
| | `transfer_history_remove` | `transfer_history_lock` | Gated | 按 `historyKey` 删除并写墓碑 |
| | `transfer_history_clear_scoped` | `transfer_history_lock` | Gated | 按 `host_id`（或 `null + session_id`）清空并逐条写墓碑 |
| | `transfer_history_clear_all` | `transfer_history_lock` | Gated | 全局清空并推进 `cleared_at_unix_ms` |
| | `transfer_history_reset_corrupt` | `transfer_history_lock` | Gated | 仅 `Corrupt` 态先 `.bak-corrupt-*` 再写默认 v1 |
| | `transfer_history_migrate_from_legacy` | `settings_lock → transfer_history_lock` | Gated | 幂等并集迁移，返回 `{ imported, skippedCorrupt, deduplicated, pruned }` |
| 命令历史 (7) | `command_history_get_config` | `command_history_lock` | Gated | 读取配置与加载状态 |
| | `command_history_set_config` | `command_history_lock` | Gated | 修改开关/保留/上限（缩小上限即裁剪） |
| | `command_history_list` | `command_history_lock` | Gated | 按可选 `bookmark_id` + 有界 `limit` 查询 |
| | `command_history_append` | `command_history_lock` | Gated | 仅 `enabled == true` 且非敏感时清洗追加 |
| | `command_history_remove` | `command_history_lock` | Gated | 单条删除并写墓碑 |
| | `command_history_clear` | `command_history_lock` | Gated | 可选 `bookmark_id` 或全局清空并写墓碑/清空线 |
| | `command_history_reset_corrupt` | `command_history_lock` | Gated | 仅 `Corrupt` 态先 `.bak-corrupt-*` 再写默认 v1 |
| 安全目录定位 (1) | `data_store_reveal_target` | 无 | Gated | 入参为固定枚举 `"data_dir" \| "bookmarks" \| "settings" \| "transfer_history" \| "command_history"`；服务端解析并经 `fs_guard` 检查后在 Explorer 高亮；**若目标文件 `Missing` 则回退定位 `data_dir`（闭环 M2）** |

- **双门禁纪律（闭环 M1）**：全部 20 项命令（含 `bookmarks_store_status`）入口第一句**显式**写 `state.ensure_unlocked()?` 以通过 `static_source_audit`；全部异步磁盘命令将磁盘 I/O 放 `tokio::task::spawn_blocking`，并在持有串行锁后及 I/O 返回前再次执行 `state.ensure_unlocked()?`（对齐 B7 `src-tauri/src/session_restore.rs`）。
- **无环锁序**：`settings_lock → transfer_history_lock`；`command_history_lock` 独立无嵌套；均**严禁**与 `app_lock.runtime` 或 `emit_gate` 交叉持锁。
- **新门禁计数预算**：
  - `APP_LOCK_ALLOWLIST`：**`10`**（`+0`）
  - `APP_LOCK_GATED_COMMANDS`：**`125`**（`105 + 20`）
  - `generate_handler!`：**`135`**（`115 + 20`）

---

## 3. Phase 1b：同步引擎核心 + 加密 + E2E 快照与最小 UI

> 说明：Phase 1b 将单独产出细化实施计划（待 Phase 1a 完成并验收后启动）；本节冻结其核心契约，确保 Phase 1a 的存储模型与 ID 映射一次到位、零返工。

### 3.1 `SyncRecord` / `Revision` / `SpaceManifest` / 本地同步索引

```rust
pub type RecordId = String;   // bookmark:<uuid> | group:<uuid> | credential:<uuid>
                              // | setting:<key> | transfer:<historyKey> | command:<uuid> | conn:<uuid>
pub type DeviceId = Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Revision {
    pub counter: u64,         // Lamport 逻辑时钟（单调递增）
    pub device_id: DeviceId,  // 决胜位（字典序）
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
#[serde(rename_all = "snake_case")]
pub enum RecordKind {
    Bookmark = 1,
    Group = 2,
    Credential = 3,
    Setting = 4,
    ConnectionEvent = 5,
    CommandEvent = 6,
    TransferEvent = 7,
}

/// 固定 kind_u8 枚举映射表（AAD / HKDF info 冻结编码，永不复用旧编号）：
/// 1=Bookmark, 2=Group, 3=Credential, 4=Setting,
/// 5=ConnectionEvent, 6=CommandEvent, 7=TransferEvent。

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncRecord {
    pub id: RecordId,
    pub kind: RecordKind,
    pub revision: Revision,
    pub content_hash: [u8; 32], // SHA-256(canonical_plaintext_bytes)
    pub deleted: bool,          // 墓碑标记
    pub ciphertext: Vec<u8>,    // nonce(24B) || XChaCha20-Poly1305 ct+tag(16B)
    pub updated_at_unix_ms: i64,
}
```

- **不可变性**：云端/快照中对象键为 `<id>/<counter>-<device_id>-<hash_hex>.enc`；同 `revision` 不同 `content_hash` 必判定为冲突，绝不静默覆盖。
- **本地同步索引（`<app_data_dir>/local_sync_index.json`）**：与业务存储完全分离，**永不同步、永不进入快照**；保存：`space_id`、本机 `device_id`、设备公钥、Lamport 本地时钟、记录元数据表（`id → { kind, revision, content_hash, deleted, conflict_state }`）、每副本游标（Phase 2/3 使用）、待推送脏队列。
- **`SpaceManifest`（加密，闭环 I5）**：保存：
  - `space_id: Uuid`、`protocol_version: u16`、`key_epoch: u64`
  - `kdf_params: { alg: "argon2id", v: 19, m_kib, t, p }`、`salt: [u8; 16]`
  - `passphrase_wrapped_root_key: Vec<u8>`（口令派生 KEK 包裹的 `root_key`）
  - `recovery_wrapped_root_key: Vec<u8>`（恢复码派生 KEK 包裹的 `root_key`）
  - `created_at_unix_ms: i64`、`credential_sync_enabled: bool`
  - `device_registry: Vec<DeviceEntry>`（`device_id`, `ed25519_pubkey`, `display_name`, `added_at_unix_ms`）
  - `revoked_devices: Vec<RevokedDeviceEntry>`（`device_id`, `ed25519_pubkey`, `revoked_at_unix_ms`）
  - `transfer_history_cleared_at_unix_ms: Option<u64>`、`command_history_cleared_at_unix_ms: Option<u64>`（历史全局清空单一权威同步水位，闭环 I5）

### 3.2 加密方案与 `Cargo.lock` 零新增包核验

经直接核查 `E:\Projects\TKtermial\core\Cargo.toml` 与 `E:\Projects\TKtermial\Cargo.lock`（共 **722** 个 `[[package]]`）：

| 原语用途 | 选定 Crate & 精确锁定版本 | `core/Cargo.toml` 声明方式（Phase 1b 才改） | `Cargo.lock` 中依赖链核实 | 新增 `[[package]]` |
|---|---|---|---|---|
| 口令 KDF（Argon2id） | `argon2 0.6.0`（MSRV `1.85`；由 `ssh-key 0.7.0-rc.12` 引入） | `argon2 = { version = "0.6", default-features = false, features = ["alloc", "zeroize"] }` | `base64ct 1.8.3`、`blake2 0.11.0`、`cpufeatures 0.3.1`、`zeroize 1.9.2` **全部已锁定** | **0** |
| 子密钥派生（HKDF-SHA256） | `hkdf 0.13.0`（MSRV `1.85`；由 `elliptic-curve 0.14.3` 引入） | `hkdf = "0.13"` | `hmac 0.13.0`、`digest 0.11.3`（与既有直接依赖 `sha2 0.11.1` 同代匹配）**全部已锁定** | **0** |
| 记录/快照 AEAD（XChaCha20-Poly1305） | `chacha20poly1305 0.10.1`（由 `age 0.11.5` / `age-core 0.11.0` 引入） | `chacha20poly1305 = { version = "0.10", default-features = false, features = ["alloc"] }` | `aead 0.5.2`、`chacha20 0.9.1`、`cipher 0.4.4`、`poly1305 0.8.0`、`zeroize 1.9.2` **全部已锁定**；导出 `XChaCha20Poly1305` 与 24B `XNonce` | **0** |
| CSPRNG & 设备 Ed25519 签名 | `ring 0.17.14`（已在 `core/Cargo.toml`） | 无需改动 | 直接使用 `ring::rand::SystemRandom`（生成 salt / 24B nonce / 恢复码 / `space_id`）与 `ring::signature::Ed25519KeyPair`（不新增 `ed25519-dalek`） | **0** |
| Base32 / Base64 编码 | `data-encoding 2.11.1`、`base64 0.23.1`（均已在 `core/Cargo.toml`） | 无需改动 | 恢复码用 `BASE32_NOPAD` | **0** |
| 内存清零 | `zeroize 1.9.2`（已在 `core/Cargo.toml`） | 无需改动 | 根密钥、子密钥、口令、解密明文缓冲全量 `Zeroizing<[u8; 32]>` / `Zeroizing<Vec<u8>>` | **0** |
| Windows DPAPI 封装 | `windows-sys 0.61.2`（已在 `core/Cargo.toml`，含 `Win32_Security_Cryptography`） | 无需改动 | 复用 `CryptProtectData` / `CryptUnprotectData` | **0** |

**核验结论**：Phase 1b 可在 **`Cargo.lock` 零新增 `[[package]]`**、兼容 MSRV **`1.90`** 的前提下完整实现 `Argon2id + HKDF-SHA256 + XChaCha20-Poly1305 + Ed25519`！
（注：`argon2` 启用 `zeroize` feature 会在 `Cargo.lock` 中**新增** `argon2 → zeroize` 依赖边，但仍**零新增 `[[package]]`**；禁用 `argon2` 默认 `password-hash`/`getrandom` 与 `chacha20poly1305` 默认 `getrandom`，盐与 nonce 显式由 `ring::rand::SystemRandom` 填充。）

#### 密码学参数与信封契约

1. **Argon2id 参数**（`Algorithm::Argon2id`, `Version::V0x13`）：
   - 默认参数：`m_cost = 65_536` KiB（64 MiB）、`t_cost = 3`、`p_cost = 1`、输出 `32` 字节根密钥（`root_key`）。
   - 解析远端/快照参数时的安全下限（防降级攻击）：`m_cost >= 19_456` KiB（19 MiB）、`t_cost >= 2`、`p_cost >= 1`、`m_cost <= 1_048_576` KiB（1 GiB，防 DoS OOM）。
   - 盐：`16` 字节 `SystemRandom`。
   - **必须**在 `tokio::task::spawn_blocking` 中运行，绝不阻塞 UI 或 Tokio worker。
2. **HKDF-SHA256 子密钥派生**：
   - 每条记录派生独立 32B CEK：`info = "tktermial/v1/record-key\0" || space_id(16B) || kind_u8(1B) || record_id_utf8`，`salt = record_nonce(24B)`（每次加密随机生成 `SystemRandom`）。
   - `SpaceManifest` 密钥：`info = "tktermial/v1/space-manifest\0" || space_id(16B)`。
   - 快照密钥：直接使用独立口令 + 独立盐经 Argon2id 派生的 `snapshot_root_key`，再按 `info = "tktermial/v1/snapshot-v1\0" || file_id(16B)` 派生 CEK。
3. **XChaCha20-Poly1305 Nonce 与 AAD**：
   - Nonce：`24` 字节随机（`SystemRandom`），绝不复用。
   - **硬校验（闭环 I5）**：构造 AAD 前强制校验 `record_id.len() <= u16::MAX`（且非空、无控制字符），超限直接拒绝加解密。
   - 规范化二进制 AAD（长度前缀大端编码，防拼接歧义）：
     `b"TKSYNC1\0" || space_id(16B) || kind_u8(1B) || deleted_u8(1B) || revision.counter(u64 BE) || revision.device_id(16B) || content_hash(32B) || len(record_id)(u16 BE) || record_id_utf8`。
   - 任何元数据篡改（含改 `deleted`、改 `revision`、跨记录挪用密文、改 `kind`）均导致 AEAD Tag 验证失败。
4. **恢复码**：
   - 256-bit 随机熵（32 字节 `SystemRandom`）+ 2 字节截断校验（`SHA-256("tktermial/v1/recovery-checksum\0" || raw_32)[..2]`），共 34 字节 → `BASE32_NOPAD`（55 字符）→ 按 5 字符分组展示。
   - 用途：以 HKDF 派生的恢复包装密钥独立包裹一份 `root_key` 副本（`recovery_wrapped_root_key` 存放在 `SpaceManifest`）；改同步口令仅重包 `passphrase_wrapped_root_key`，无需重加密全部记录；**丢失同步口令且无恢复码时云端密文不可恢复**；应用不落盘明文恢复码，仅在创建同步空间时展示一次。
5. **本地主密钥封装与平台抽象**：
   ```rust
   pub trait LocalKeyProtector: Send + Sync {
       fn seal(&self, plaintext: &[u8]) -> Result<Vec<u8>, SyncCryptoError>;
       fn unseal(&self, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError>;
   }
   ```
   - Windows 实现：`DpapiKeyProtector`（`CryptProtectData` CurrentUser + 固定应用熵），封装本地 `root_key` 与设备 Ed25519 私钥。
   - Android 预留：`AndroidKeystoreProtector` trait 实现位（Phase 4/5 对接 Keystore，禁止进系统备份）。
6. **改密 / 轮换 / 吊销边界**：
   - **改同步口令**：使用新口令重包 `root_key`（快速，不重传全量记录）；不驱逐已拥有 `root_key` 的设备。
   - **密钥轮换**：生成全新 `root_key`（新 `key_epoch`），用新密钥重加密新写入/全量记录；旧设备无法解密新 epoch 密文（历史密文仍可能被已泄露旧密钥解密，须在 UI 明确告知）。
   - **设备吊销**：将目标 `device_id` 公钥写入 `SpaceManifest.revoked_devices`；Phase 2/3 据此拒绝其局域网连接与后续同步，不承诺远程擦除已下载副本。

### 3.3 SEC-1 目标绑定 + B3 `"totp"` 同步与导入 fail-closed 契约

1. **前置条件**：凭证同步/导出/导入时**必须**满足本地凭证库已解锁且应用锁未锁定；否则返回 `vault_locked` / `app_locked`，绝不读取或绕过。
2. **解密后凭证同步 JSON 载荷**（仅存在于 `Zeroizing<Vec<u8>>` 内存与 AEAD 密文中）：
   ```json
   {
     "id": "<uuid>",
     "name": "<string>",
     "kind": { "...": "password | key (pem + optional passphrase)" },
     "totp": {
       "secret_b32": "JBSWY3DPEHPK3PXP",
       "issuer": "ProdSSH",
       "account": "ops@prod",
       "algorithm": "sha1",
       "digits": 6,
       "period": 30
     },
     "host_owned": true,
     "owner_bookmark_id": "<uuid-or-null>",
     "bound_target": { "host": "example.com", "port": 22, "username": "ops" },
     "binding_state": "confirmed",
     "confirmed_at_unix_ms": 1766675525000
   }
   ```
   - `totp` 缺省/`null` 按 `None` 读取；出现时严格校验 `BASE32_NOPAD`、`algorithm` ∈ `"sha1"|"sha256"|"sha512"`、`digits` ∈ `{6, 8}`、`period` ∈ `15..=120`、秘密解码长度 `10..=128` 字节。
   - 任何非法字段整条记录拒收（不回显秘密与元数据）。
3. **导入 fail-closed 强约束（对齐 `core/src/credentials.rs:297-302` 真实不变量！）**：
   - 在当前 `VaultDocument` v3 中，`HostBindingState::LegacyUnconfirmed` **必须**满足 `target: None`（否则反序列化/校验报 `PAYLOAD_PARSE_FAILED`）。
   - 因此，导入端落盘规则冻结为：
     - **凡新增/变更 `host-owned` 目标绑定**，或 **缺少绑定目标（`legacy_unconfirmed` / `missing`）**，或 **携带 `totp` 的 `host-owned` 记录**：一律调用 `HostBinding::legacy_unconfirmed(owner_bookmark_id)`（即 `state = LegacyUnconfirmed`, `target = None`, `confirmed_at_unix_ms = None`）写入本机 `vault.json` v3！
     - 远端载荷中的 `bound_target` **仅**用于导入预览 UI 提示「需在本机确认的目标」，**绝不**直接写入 `HostBinding.target`。
     - 导入后的 `host-owned` 凭证在用户经本机原生可信确认弹窗（Windows `MessageBoxW`；Android 方案待 Phase 4/5）针对本机书签重新确认后，方转为 `Confirmed`。
     - 同步导入绝不把 `host-owned` 静默降级为 `shared`；始终同步写入 `host_owned` 集合。
4. **冲突规则**：凭证记录（含 `totp` 变更）**绝不自动合并**；并发修改产生冲突副本由用户逐项选择（保留本地 / 保留远端 / 两者都保留），**绝不提供「应用到全部」**。

### 3.4 合并与冲突规则

| 记录类型 | 合并策略 | 删除/墓碑语义 |
|---|---|---|
| 主机（`Bookmark`） | 记录级合并；并发修改（不可比较 revision 或同 revision 不同 `content_hash`）生成冲突副本 | 删除写墓碑；不推断“本地缺失 = 删除” |
| 分组（`Group`） | 记录级合并；并发修改生成冲突副本，**不自动迁移子主机** | 删除写墓碑 |
| 凭证（`Credential` + `totp` + SEC-1） | **绝不自动合并**；并发修改生成冲突副本，无「应用到全部」 | 继承「先解除主机引用、后删除」既有语义，再写墓碑 |
| 白名单设置（`Setting`） | 逐项 `setting:<key>` 记录级合并；并发修改生成冲突副本 | 不可删除，仅覆盖新 revision |
| 连接历史（`ConnectionEvent`） | 追加合并，按事件 ID 去重 | 支持墓碑 |
| 命令历史（`CommandEvent`） | 追加合并，按 `command:<uuid>` 去重（仅 `command_history.sync_enabled == true` 时参与） | 单条墓碑 + 全局清空水位 |
| 传输历史（`TransferEvent`） | 追加合并，按 `historyKey` 去重 | 单条删除墓碑 + `cleared_at_unix_ms` 清空水位（抑制旧完成复活） |

- **首次启用同步**：取本地与远端**并集**，绝不根据“本地缺失”推断删除。
- **离线删除**：首次启用同步后，即使无网络，删除仍写入本地同步索引墓碑，恢复连接后传播。
- **冲突副本**：保留原始 `record_id` 与来源 `device_id`、`updated_at_unix_ms`；冲突解决前绝不覆写任何一侧。

### 3.5 快照文件格式（`.tksnap`）

- **文件二进制布局（全流式/内存操作，严禁将明文写入临时文件）**：
  1. 魔数：`b"TKSNAP1\0"`（8 字节）
  2. 版本：`u16 BE = 1`（2 字节）
  3. 公开头长度：`u32 BE`（硬上限 `64 KiB`）
  4. 公开头 JSON（UTF-8，含：`file_id` UUID、`created_at_unix_ms`、`scope`: `["config"|"credentials"|"history"]`、`kdf`: `{ alg: "argon2id", v: 19, m_kib, t, p }`、`salt_b64` (16B)、`nonce_b64` (24B)、`record_count: u64`；**严禁在公开头放置 `plaintext_sha256_hex`**，防止泄露明文摘要与低熵猜测，闭环 I5）
  5. 密文长度：`u64 BE`（硬上限 `128 MiB`）
  6. 密文：`XChaCha20-Poly1305` 密文 + 16B Tag（AAD = `magic || version || header_len || header_bytes`）；**解密后的内部载荷信封携带 `plaintext_sha256_hex` 与 `records`**，供解密后二次完整性核验。
- **导出范围与保护**：
  - `config`：主机（含隧道规则）、分组、白名单设置（不含 `command_history`）。
  - `credentials`：需凭证库已解锁 + **应用内二次确认**；携带 SEC-1 与 `totp` 完整字段。
  - `history`：传输历史元数据（含墓碑/清空线）与（仅当用户开启且勾选时）命令历史。
  - **永久排除**：终端输出、scrollback、命令块、会话日志、`session-restore/`、`highlight_rules.json` v1、`app_lock.json`、后端凭据、同步密钥、恢复码、`local_sync_index.json`。
- **口令策略**：独立快照口令 + 独立盐（见 §5 待定问题 #11）；导入时先解密校验 `plaintext_sha256` → **生成预览**（新增 / 修改 / 冲突 / 待本机确认凭证计数，零秘密回显）→ 用户确认 → 强制生成本地 `.bak-snapshot-<unix_ms>[-<n>]`（含 `bookmarks.json`、`settings.json`、`transfer_history.json`、及按范围 `vault.json`）→ 按记录合并（不整库覆盖）→ 任一步骤失败回滚且不破坏既有数据。

### 3.6 调度器基础抽象与 Windows 最小 UI

- **调度器抽象（离线/仅引擎）**：定义 `ReplicaAdapter` trait（`probe`, `pull_manifest`, `pull_records`, `push_records`, `push_manifest`）与单飞状态机（`Idle | Syncing | PartialSuccess | Failed | WaitingNetwork | VaultLocked`）+ 指数退避；Phase 1b 仅接入 `SnapshotAdapter`（本地文件），不接 WebDAV/S3/Gist/LAN。
- **Windows 最小 UI 入口**：
  - 设置页新增「同步与备份」分区（含：创建/加入同步空间、一次性展示恢复码、凭证同步开关、状态条、快照导出范围勾选与二次确认、快照导入预览与冲突解决中心）。
  - **零原生弹窗**（唯一例外为既有 SEC-1 `MessageBoxW` 原生目标确认）。
  - 锁屏时同步与快照全部状态/表单在前端瞬态清零。

---

## 4. `2026-11-24` §14 待定问题 Phase 1 裁定表

| §14 编号 | 问题 | 推荐默认裁定 | 影响级别 |
|---|---|---|---|
| **#2** | 命令历史具体字段、保留上限与是否默认同步 | 字段见 §2.3C（`id`/`bookmark_id`/`command`/`created_at_unix_ms`/`source_kind`，绝不含输出）；默认 `max_entries = 500`（`10..=5000`）、`retention_days = 30`（`1..=365`）；**默认 `enabled = false` 且 `sync_enabled = false`**，含敏感模式自动跳过 | **高影响 · 须用户确认** |
| **#3** | 主机指纹（`known_hosts`）是否同步 | **默认不同步**（新设备首次连接重新确认指纹，避免把单机被污染的指纹扩散至全设备） | 既定推荐，直接推进 |
| **#4** | 可同步设置白名单最终清单 | 严格冻结为 §2.2 表中 **6 个键/字段**对应的 6 项逻辑设置：`theme`、`cursor_highlight`、`terminal_cursor_blink`、`transfer_verify_sha256`、`transfer_history_retention_days`、`transfer_history_retention_count`；其余 11 键及 `fontSize`/`concurrency`/`bandwidthKBps` 一律仅本地 | **高影响 · 须用户确认** |
| **#5** | 凭证同步是否默认开启；关闭后的新设备录入流程 | 同步空间建立时**默认开启**（遵循上位规范 §8.1 已确认文字），但用户可按空间关闭；关闭后新设备主机引用凭证进入「缺少本地凭证」提示，由用户本机重新录入或显式启用凭证同步 | **高影响 · 须用户确认** |
| **#11** | 快照口令策略：独立口令是否强制 | **强制独立口令**（不提供「一键复用同步口令」默认项，校验最小长度 >= 12 字符并提示勿与同步口令/凭证库主口令相同） | **高影响 · 须用户确认** |
| **#13** | 冲突副本清理与保留期限 | 未解决冲突副本永久保留直到用户手动处置（**永不自动过期删除**）；已解决记录进入历史审计仅保留元数据 30 天，不保留未采用侧凭证秘密明文 | 既定推荐，直接推进 |
| **#14** | 传输历史路径脱敏选项 | Phase 1 传输历史**原样加密同步**（按 §4.1 强制随密文加密）；日志/诊断包零路径；可选“仅同步文件名哈希/掩码”留待 Phase 2 评估 | 既定推荐，直接推进 |
| #1, #6–#10, #12 | M3 范围、Gist/S3/Android/LAN/后端切换 | M3 已于 `c52b126` 全部收口；#6–#10, #12 属于 Phase 2–5，不在 Phase 1 范围 | — |

---

## 5. 完整 Data-Operation 矩阵

### 5.1 资产表

| 资产 / 文件 | 位置 | 格式与版本 | 同步范围 | 快照范围 | 写路径 |
|---|---|---|---|---|---|
| `bookmarks.json` | `<app_data_dir>/bookmarks.json` | JSON `StoreDoc` **v2** + 顶层 `extra` | 主机、分组（**是**） | `config` | `tk_core::store` 单锁 + 原子写 + 升级前 `.bak-schema-*` |
| `quick_commands.json` | `<app_data_dir>/quick_commands.json` | JSON v1 | 待后续裁定（当前不入 1a/1b 默认） | 待定 | `QuickCommandStore`（既有） |
| `vault.json` | `<app_data_dir>/vault.json` | age/DPAPI 信封 + `VaultDocument` **v3** | 凭证 + `totp` + SEC-1（按空间开关） | `credentials`（二次确认） | `CredentialStore`（既有） |
| `settings.json` | `<app_data_dir>/settings.json` | JSON **v1** + 顶层 `extra` | 白名单 6 项（**是**） | `config` | `settings_lock` + `write_bytes_atomic` |
| `transfer_history.json` | `<app_data_dir>/transfer_history.json` | JSON **v1** + 顶层 `extra` | 元数据/墓碑/清空线（**是**） | `history` | `transfer_history_lock` + `write_bytes_atomic` |
| `command_history.json` | `<app_data_dir>/command_history.json` | JSON **v1** + 顶层 `extra` | 默认关；显式开启时同步 | `history`（需显式开启） | `command_history_lock` + `write_bytes_atomic` |
| `known_hosts` | `<app_data_dir>/known_hosts` | 既有 | **否**（默认不同步） | **否** | 既有 |
| `local_sync_index.json` | `<app_data_dir>/local_sync_index.json` | JSON v1（Phase 1b） | **永不同步** | **否** | 独立同步锁 + 原子写 |
| `*.tksnap` | 用户自选路径 | 二进制信封 `TKSNAP1\0` v1（Phase 1b） | 手动副本（手动导入导出） | 本身 | 内存加密 + 原子写（禁明文临时文件） |
| `app_lock.json` | `<app_data_dir>/app_lock.json` | JSON v1 | **永不同步** | **否** | 既有（B4） |
| `highlight_rules.json` | `<app_data_dir>/highlight_rules.json` | JSON v1 | **永不同步**（v1 纯本地） | **否** | 既有（B6） |
| `session-restore/` | `<app_data_dir>/session-restore/` | `config.json` v1 + `snapshots/*.json` v1 | **永不同步** | **否** | 既有（B7） |
| 会话日志 / 终端输出 / scrollback / 命令块 | 用户路径 / 内存 | 原生/内存 | **永不同步** | **否** | 既有（B6） |
| 后端凭据 / 同步密钥 / 设备私钥 / 恢复码 | DPAPI / Keystore / 用户离线 | 密文信封 | **永不同步** | **否** | `LocalKeyProtector` |
| 11 项仅本地 `localStorage` 键 + 拆分本机字段 | WebView2 `localStorage` | 既有 | **永不同步** | **否** | 前端各自 store（既有） |

### 5.2 操作矩阵

| 操作 | 锁屏态 | 凭证库锁定态 | 重解析点保护 | 原子性与备份 |
|---|---|---|---|---|
| 读写 `bookmarks.json` v2 | 拒绝（`app_locked`） | 允许 | `ensure_not_reparse_file` | v1 首次写前 `.bak-schema-*`；原子写失败回滚内存 |
| 读写 `settings.json` / `transfer_history.json` / `command_history.json` | 拒绝（`app_locked`） | 允许 | `ensure_no_reparse_ancestors` + `ensure_not_reparse_file` | 原子写；损坏 fail-closed，显式重置先 `.bak-corrupt-*` |
| `localStorage → Rust` 一次性迁移 | **不触发**（解锁后触发） | 允许 | 同上 | 失败不删原键；不覆盖较新 Rust 数据；坏条目逐条跳过 |
| 同步/快照含凭证导出 | 拒绝 | 拒绝（`vault_locked`） | 是 | 二次确认；零明文临时文件 |
| 快照导入 | 拒绝 | 含凭证时拒绝 | 是 | 解密预览后强制 `.bak-snapshot-*`；失败回滚 |

### 5.3 失败与回滚矩阵

| 故障场景 | 预期行为 | 原数据是否保全 |
|---|---|---|
| `bookmarks.json` 读到 `schema_version = 0` 或 `>= 3` | 只读降级加载，所有写入返回 `store_read_only`，**不隔离** | **100% 保全** |
| `bookmarks.json` v1 首次写时 `.bak-schema-*` 创建失败 | 清理半截备份并中止写入，返回 `Io` 错误 | **100% 保全** |
| `settings.json` / `transfer_history.json` / `command_history.json` JSON 损坏 | 返回 `Corrupt` 态，绝不自动覆盖；仅显式重置先 `.bak-corrupt-*` 再建默认 v1 | **100% 保全** |
| `localStorage → Rust` 迁移中途进程崩溃/磁盘满 | `legacy_migrated` 未置位，原 `localStorage` 未删除；下次启动幂等重跑 | **100% 保全** |
| 快照口令错误 / 密文或 AAD 篡改 / 截断 | AEAD 校验失败，预览阶段即中止，不写业务存储与备份 | **100% 保全** |
| 快照导入中途写盘失败 | 从内存/预备份 `.bak-snapshot-*` 回滚，返回结构化错误 | **100% 保全** |
| KDF 参数低于安全下限或内存超 1 GiB | 拒载并提示无效/不支持的参数，防降级与 DoS | **100% 保全** |

### 5.4 秘密保护矩阵

| 秘密类别 | 落盘形态 | 内存形态 | 日志/错误/诊断输出 |
|---|---|---|---|
| SSH 凭证 / TOTP 秘密 / 密钥口令 | `vault.json` v3 或 `SyncRecord.ciphertext` / `.tksnap` 密文 | `Zeroizing<Vec<u8>>` | **零回显**（手写脱敏 `Debug`） |
| 同步口令 / 快照口令 / 根密钥 / 恢复码 | 绝不落盘明文（本地根密钥经 DPAPI 封装） | `Zeroizing` | **零回显** |
| 命令历史可能含敏感参数 | `enabled=false` 默认关；敏感模式直接跳过不落盘 | 有界 `String` | **零正文回显** |
| 传输历史路径 | `transfer_history.json` 本地明文；同步/快照**必须加密** | `String` | 日志/错误**零路径回显** |

### 5.5 兼容、升级、降级与卸载保留

- **升级**：老版本无 `settings.json`/`transfer_history.json`/`command_history.json` 且 `bookmarks.json` 无 `schema_version` → 自动按 v1 读、首次写升级 v2 并留 `.bak-schema-*`；WebView `localStorage` 自动幂等迁入并保留原键。
- **降级（闭环 M3）**：新版本写入 `schema_version = 2` 的 `bookmarks.json` 或新 `settings.json`；若用户回退旧版本，旧版本仍可忽略未知字段读 `bookmarks.json`——**注意：若旧版本再次写回 `bookmarks.json`，会丢失 `schema_version` 与顶层 `extra` 字段**（可从升级前保留的 `.bak-schema-*` 手动恢复）；未来更高版本文件（`>= 3` / `>= 2`）被当前版本只读保护，绝不破坏。
- **卸载保留**：与既有 NSIS 行为一致，`<app_data_dir>` 下全部 JSON 与 `.bak-*` 保留（不随程序卸载 silently wipe）；Phase 1b 文档与 UI 提醒用户在重装/换机前导出加密快照并妥善保存恢复码。

### 5.6 预期但暂不包含清单（Phase 1 明确不做）

- WebDAV / S3 / Gist 适配器与云端上传/下载（Phase 2）。
- 局域网 mDNS/UDP 发现、配对与直连同步（Phase 3）。
- Android 界面与 Keystore/SAF 真实集成（Phase 4–5；仅预留 trait）。
- `quick_commands.json` 同步（待后续明确是否纳入同步范围）。
- 终端输出、scrollback、命令块、会话日志、`session-restore/`、`highlight_rules.json` v1、`app_lock.json` 同步（**永久排除**）。
- 自动抓取未区分回显模式的原始 PTY 击键作为命令历史。
- `settings.json` / `transfer_history.json` / `command_history.json` 的 `.bak-corrupt-*` 应用内备份列表与一键清理 UI（Phase 1a 仅提供「在资源管理器中显示」人工管理指引，闭环 C4）。
- 远程擦除、云端账号系统、密钥托管。

---

## 6. Rev.2 修订变更摘要（闭环独立审查）

| 编号 | 修订内容 | 对应章节 |
|---|---|---|
| C1 | 引入 `StoreDocState` + 单一工厂 `load_shared_stores`，`AppState::init` 仅读盘一次避免 `GroupStore::load` 阻塞启动 | §2.1 |
| C2 | 废除 `StoreVersionProbe`，全量统一 `serde_json::Value` 顶层对象探测（非整数/非法版本一律 `UnsupportedVersion` 只读，不误走损坏隔离） | §2.1, §2.3 |
| C3 | 列出全部 10 个真实写入口（`BookmarkStore` 7 + `GroupStore` 3），收口 `read_only` 检查与 `.bak-schema-*` 到 `write_doc_atomic`；`transact_import` 保证 `.bak-schema-*` 先于 `.bak-import-*` | §2.1 |
| C4 | `settings`/`transfer_history` `reset_corrupt` 强制置 `legacy_migrated = true`；`backup_kind_for` 豁免 `.bak-schema-*` 误删；`.bak-corrupt-*` 明确资源管理器人工管理并在 §5.6 诚实声明 | §2.3, §5.6 |
| I1 | `SftpPopout`（`persistenceEnabled === false`）严禁发出全部写 IPC（含 `transferStore.ts:636,1075` 经 `recordDone` 的写调用） | §2.4 |
| I2 | `applyTheme` 停止反写 `localStorage['tk-theme']`；拆分键本机写入采用读-改-写不覆盖 Rust 权威字段 | §2.4 |
| I3 | Rust 墓碑抑制仅按 `history_key` 精确匹配；前端迁移缺键记录生成确定性指纹键确保幂等 | §2.3B |
| I4 | 扩充 `command_history` 敏感模式规则集（`sshpass -p`、`curl -u`、`://user:pass@` 等）并增加 UI 诚实风险声明 | §2.3C |
| I5 | `.tksnap` `plaintext_sha256_hex` 移入密文载荷；补齐 `SpaceManifest` 全部字段与 `kind_u8` 映射表；AAD 校验 `record_id.len() <= u16::MAX`；统一 `transfer_history_cleared_at_unix_ms` 单一权威水位；注明 `argon2` `zeroize` feature 会改写 `Cargo.lock` 依赖边（仍零新增 `[[package]]`） | §2.2, §3.1, §3.2, §3.5 |
| M1–M4 | `bookmarks_store_status` 入口显式 `ensure_unlocked()`；`data_store_reveal_target` 缺失回退 `data_dir`；`history_key` 长度/控制字符校验与降级丢字段说明 | §2.3B, §2.5, §5.5 |
