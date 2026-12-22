# M2c B2-B2：主机与分组导入导出（不含秘密）设计

- 日期：2026-12-21（修订：2026-12-21 对抗评审闭环 F1–F14，D-IE-1..D-IE-4 已裁定）
- 状态：**已裁定（D-IE-1 = A 已获用户书面批准；D-IE-2..D-IE-4 已裁定；F1–F14 已逐项闭环，待 scoped 独立复审后开工 Task 1）**
- 范围：Windows 当前交付；Android 后续对齐（Phase 4 接入 SAF 文件选择器）
- 上游依据：
  - `docs/plans/2026-11-24-m2c-quick-commands.md`（Task 3 范围与 Global Constraints）
  - `docs/specs/2026-12-04-sec1-host-target-binding-design.md`（SEC-1 host-owned 目标绑定不变量）
  - `docs/specs/2026-11-22-interaction-recovery-ux-review.md` §2.8（导入导出与凭证匹配规则）
  - `docs/ops/operation-chain-resilience-review.md`（操作链路韧性与 A-E 审查）
  - `docs/ops/client-security-checklist.md`（输入校验、秘密与数据操作清单）
  - `docs/ops/review-checklist.md` E（数据操作完整性门禁）
- 目标读者：实现代理、独立评审代理、验收代理、用户

## 1. 结论摘要与真实仓库现状

1. **零秘密契约**：导出文档为显式版本化 JSON（`schema_version: 1`、`exported_at`、`groups`、`bookmarks`、`tunnels`），**严禁包含任何凭证秘密（口令/私钥/密钥口令）、`credential_id`、后端令牌、同步密钥、恢复码或本地路径**。主机仅可选携带 `credential_name`，仅用于导入时按名称匹配**共享凭证（shared）**；**严禁按名称匹配 `host-owned` 凭证**。
2. **与真实存储架构对齐（D-IE-4 已裁定）**：核查 `core/src/store/mod.rs` 确认，当前 `BookmarkStore` 与 `GroupStore` **共用同一个 JSON 文件 `bookmarks.json`**（结构为 `{"bookmarks": [...], "groups": [...]}`），并在同进程内通过 `Arc<Mutex<StoreDoc>>` 共享同一内存文档与锁；**仓库中不存在独立的 `groups.json` 文件**。因此维持单文件 `StoreDoc`：
   - 导入前强制备份为 **`bookmarks.json.bak-import-<unix_ms>[-<n>]`**（采用 **`.tmp + sync_all + rename`** 原子创建，复用 `write_backup_new` 模式 + `path_exists_no_follow` 冲突后缀，绝不覆盖既有备份，崩溃不留截断终名文件；F7），自动匹配既有 `BOOKMARKS_BACKUP_PREFIX = "bookmarks.json.bak-"`（`src-tauri/src/commands.rs:3543`），可被 `vault_list_backups`（凭证库未解锁时仍可用）/ `vault_delete_backup` 识别管理；
   - **不存在 `groups.json.bak-import-*`**。
3. **与 SEC-1 强耦合（fail closed，F3/F4/F5）**：`overwrite` 冲突命中带 `host-owned` 凭证绑定的既有主机时，导入**绝不**静默修改 `vault.json` 内的目标绑定、**绝不**在批量导入期间弹窗触发 Win32 `MessageBoxW` 确认风暴、**绝不**把既有 `host-owned` 凭证静默绑到新目标：
   - 保留既有 `host-owned` 原引用必须**严格复用 `binding_allows_bookmark` 语义**（F3）：① `index` 中存在该凭证；② `binding.owner_bookmark_id == B.id`；③ `binding.state == Confirmed`；④ `bound_target.validate().is_ok()`；⑤ `bound_target.matches_parts(import_host, import_port, import_username)`（且 `B.credential_id == Some(cred_id)`）。
   - 任一不满足 → fail closed（预览显式标注 SEC-1 风险，禁止普通 `overwrite`，默认选中 **`skip`** [D-IE-3]，若用户显式选择 `overwrite_strip_credential` 则剥离 `credential_id = None`，原凭证留在库内为孤儿，提示用户编辑主机重绑或经诊断入口清理）。
   - `overwrite` 命中引用**共享凭证 `Some(S_old)`** 的既有主机且导入项 `credential_name` 为 `null`/`unmatched`/`host_owned_blocked` 时，**默认保留 `Some(S_old)`**（预览显式提供「保留原共享凭证（默认）/ 解除为未配置」，避免“未解锁导出 → 已解锁回导”静默清空绑定；F4）。
   - 存在多条同 `(host, port, username)` 既有主机（`ambiguous_existing_host`）时，后端**硬拒绝 `overwrite` 与 `overwrite_strip_credential`**，仅允许 `skip` / `keep_both`（F5）。
4. **单锁原子事务提交与锁序（F1）**：在 `core/src/store/` 新增单一锁内事务方法 `BookmarkStore::transact_import(&self, f)`：持 `self.doc.lock()` 期间依次完成「提供快照 → 复核 `preview_token` → 执行写前备份回调 → 应用全量变更 → 单次 `write_doc_atomic` → 写盘失败完整回滚 `groups` 与 `bookmarks` 双集合」。命令层锁序严格统一为 `credential_reference_gate (read) → vault (Mutex) → StoreDoc (Mutex)`，导入**不写入 `vault.json`**。消除预览复核与写盘之间的并发 TOCTOU 窗口与锁重入死锁。
5. **文件选择器策略（D-IE-1 = A 已获用户书面批准）**：核查 `src-tauri/Cargo.toml`、`ui/package.json` 与 `src-tauri/capabilities/default.json` 确认，当前项目未安装 `tauri-plugin-dialog` / `@tauri-apps/plugin-dialog` / `rfd`。采用 **方案 A**：零新增第三方依赖，仅给既有 `windows-sys = "0.61"` 启用 `Win32_UI_Controls_Dialogs` 调用 Win32 `GetOpenFileNameW` / `GetSaveFileNameW`（Android Phase 4 另接 SAF）。
6. **导出覆盖确认与路径防护（D-IE-2 / F2）**：系统保存对话框启用原生 `OFN_OVERWRITEPROMPT`，同时后端签名强制为 `export_bookmarks_to_path(path, overwrite: bool)`（未传/`false` 时目标存在即拒绝，防 IPC 绕过误覆盖）。后端规范化并硬拒绝 `<app_data_dir>` 及其任何子路径、非 `.json` 扩展名、Windows ADS 与保留设备名、父目录或目标路径 `is_link_like`。
7. **无原生消息框约束**：本功能遵循全局“无原生消息框”约束——系统文件选择器仅用于选择导入/导出路径；所有预览、冲突策略、错误、恢复提示一律使用应用内 UI 对话框，**不扩张** SEC-1 D1（Win32 `MessageBoxW`）的 3 类安全例外范围。

## 2. 源码现状核对

以下均为编写/修订本设计前已核查的真实仓库事实：

| 文件 | 现状要点 | 对本设计的影响 |
|---|---|---|
| `core/Cargo.toml` | 已依赖 `sha2 = "0.11"`（line 26） | `preview_token` 的 SHA-256 计算辅助函数直接放在 `tk_core`，零新依赖（F6） |
| `core/src/model.rs` | `Bookmark { id, name, group_id, host, port, username, credential_id, color, favorite, last_connected_at, tunnels }`；`Group { id, name, parent_id }`；`TunnelRule`；`validate_tunnel_rules`（上限 32、id 唯一、主机 trim 后 1–255 字符、local/dynamic 回环绑定、remote 允许端口 0） | 导出须使用独立 DTO（绝不直接序列化 `Bookmark`）；导入复用 `validate_tunnel_rules` 并叠加字符安全校验 |
| `core/src/credential_target.rs` | `MAX_TARGET_FIELD_LEN = 255`；`CredentialTarget`；`pub fn is_forbidden_target_char(c: char) -> bool`；`pub fn binding_allows_bookmark(...)`（line 285） | 导入校验复用 `is_forbidden_target_char`；SEC-1 保留原引用复用 `binding_allows_bookmark` 语义（F3） |
| `core/src/store/mod.rs` | `bookmarks.json` 单文件共载 `StoreDoc { bookmarks, groups }`；私有 `write_bytes_atomic`（line 203）、`write_doc_atomic`（line 228） | 须新增 `BookmarkStore::transact_import` 并在 `store/mod.rs` 将 `write_bytes_atomic` 改为 `pub` 供导出/原子备份复用（F1/F10） |
| `core/src/store/bookmarks.rs` | `list` / `upsert` / `delete` / `clear_credential` / `clear_all_credential_references` / `touch_last_connected` / `save` | 新增 `transact_import` 单锁事务 API；导入禁止循环调用 `upsert` |
| `core/src/store/groups.rs` | `list` / `upsert` / `delete` / `save` | 导入禁止循环调用 `groups.upsert` |
| `core/src/store/quick_commands.rs` | `QUICK_COMMANDS_SCHEMA_VERSION`、结构化错误码 `snake_case`、脱敏不回传原文/路径 | 错误码与校验错误风格对齐该模块（F9） |
| `core/src/credentials.rs` | `binding_of`、`owner_of`、`is_host_owned`、`binding_for_owner`、`bindings_snapshot`、`host_owned_snapshot` | 仅筛选 `!is_host_owned(c.id)` 的共享凭证；SEC-1 复查上述方法 |
| `src-tauri/src/commands.rs` | `AppState`（`credential_reference_gate`、`vault`、`bookmarks`、`groups`、`data_dir`）；`vault_list_backups`（line 1379，不依赖 vault 解锁）；`local_reveal_path`（line 7064）；`BOOKMARKS_BACKUP_PREFIX = "bookmarks.json.bak-"`（line 3543）；`backup_kind_for`（line 3709）；`path_exists_no_follow`（line 3739）；私有 `write_backup_new`（line 3764，`.tmp + sync_all + rename`） | 将 `BOOKMARKS_BACKUP_PREFIX`、`path_exists_no_follow`、`write_backup_new` 改为 `pub(crate)` 供导入备份复用（F7/F10）；导入导出**禁止**调用 `store_error()`（F9）；备份定位复用 `vault_list_backups` + `local_reveal_path`（F9） |
| `src-tauri/src/local_fs.rs` | 私有 `fn is_link_like(metadata: &Metadata) -> bool`（line 79，检测 symlink + Windows `FILE_ATTRIBUTE_REPARSE_POINT` 0x400） | 改为 `pub(crate) fn is_link_like`，供导入读取/导出目标/备份源校验复用（F2/F7/F10） |
| `src-tauri/src/store_commands.rs` | `bookmarks_*`、`groups_*`、`credentials_*` | 导入导出命令独立成 `src-tauri/src/import_export_commands.rs` 并于 `lib.rs` 注册 |
| `src-tauri/Cargo.toml` | `windows-sys = "0.61"`（无 `Win32_UI_Controls_Dialogs`）；无 `tauri-plugin-dialog`/`rfd` | 按 **D-IE-1 = A** 仅增 `Win32_UI_Controls_Dialogs` 特性 |
| `src-tauri/capabilities/default.json` | 无 `dialog:*` 权限 | 保持不变（D-IE-1 = A 零新增 capability） |
| `ui/package.json` | 无 `@tauri-apps/plugin-dialog` | 保持不变（D-IE-1 = A 零新增 npm 包） |
| `ui/src/i18n/` | **仅 `index.ts` 与 `zh-CN.json`**（无英文资源；F11） | 文案仅维护 `ui/src/i18n/zh-CN.json`，统一术语“主机” |
| `ui/src/features/connections/store.ts` | `Bookmark`、`Group`、`TunnelRule`、`CredentialSummary` | 前端类型严格对齐 |

## 3. 导出 JSON Schema（v1）

### 3.1 顶层结构（`ExportDocumentV1`）

```json
{
  "schema_version": 1,
  "exported_at": "2026-12-21T15:30:00Z",
  "groups": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "name": "生产环境",
      "parent_id": null
    }
  ],
  "bookmarks": [
    {
      "id": "22222222-2222-4222-8222-222222222222",
      "name": "prod-web-01",
      "group_id": "11111111-1111-4111-8111-111111111111",
      "host": "10.0.0.8",
      "port": 22,
      "username": "ops",
      "credential_name": "ops-shared-key",
      "color": "#4f8cff",
      "favorite": true
    }
  ],
  "tunnels": [
    {
      "id": "33333333-3333-4333-8333-333333333333",
      "bookmark_id": "22222222-2222-4222-8222-222222222222",
      "kind": "local",
      "bind_host": "127.0.0.1",
      "bind_port": 8080,
      "target_host": "127.0.0.1",
      "target_port": 80,
      "enabled": true
    }
  ]
}
```

### 3.2 字段说明与严格白名单

所有导出/导入 DTO 均标记 `#[serde(deny_unknown_fields)]`，确保无法夹带秘密字段（`password`、`private_key`、`passphrase`、`credential_id`、`token`、`sync_key`、`recovery_code`）。

| 层级 | 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|---|
| 顶层 | `schema_version` | `u32` | 是 | 固定 `1`；导入时 `0` 或 `>= 2` 一律拒绝 |
| 顶层 | `exported_at` | `String` | 是 | UTC RFC 3339 时间戳（如 `2026-12-21T15:30:00Z`），最长 64 字符 |
| 顶层 | `groups` | `Vec<ExportGroup>` | 是 | 允许为空数组 |
| 顶层 | `bookmarks` | `Vec<ExportBookmark>` | 是 | 允许为空数组 |
| 顶层 | `tunnels` | `Vec<ExportTunnel>` | 是 | 允许为空数组（独立顶层数组，通过 `bookmark_id` 关联到主机） |
| `ExportGroup` | `id` | `Uuid` | 是 | 分组 ID（仅用于文档内引用与重映射） |
| `ExportGroup` | `name` | `String` | 是 | 1–100 字符且 ≤ 100 UTF-16，禁危险字符 |
| `ExportGroup` | `parent_id` | `Option<Uuid>` | 否（默认 `null`） | 必须指向同文档内存在的分组，且无环 |
| `ExportBookmark` | `id` | `Uuid` | 是 | 主机 ID（仅用于文档内隧道引用；导入不直接覆写既有他机 ID） |
| `ExportBookmark` | `name` | `String` | 是 | 1–100 字符且 ≤ 100 UTF-16，禁危险字符 |
| `ExportBookmark` | `group_id` | `Option<Uuid>` | 否（默认 `null`） | `null` 或指向同文档内存在的分组 |
| `ExportBookmark` | `host` | `String` | 是 | 1–255 字符且 ≤ 255 UTF-16，禁危险字符（不静默 trim） |
| `ExportBookmark` | `port` | `u16` | 是 | 必须 `1..=65535` |
| `ExportBookmark` | `username` | `String` | 是 | 1–255 字符且 ≤ 255 UTF-16，禁危险字符（不静默 trim） |
| `ExportBookmark` | `credential_name` | `Option<String>` | 否（默认 `null`） | **仅当所引用凭证为 `shared` 时导出名称**；`host-owned` 或未解锁 → `null` |
| `ExportBookmark` | `color` | `Option<String>` | 否（默认 `null`） | 最长 32 字符，禁危险字符；非空须匹配 `#RGB`/`#RRGGBB`/`#RRGGBBAA` |
| `ExportBookmark` | `favorite` | `bool` | 否（默认 `false`） | 收藏星标 |
| `ExportTunnel` | `id` | `Uuid` | 是 | 隧道规则 ID（文档内唯一） |
| `ExportTunnel` | `bookmark_id` | `Uuid` | 是 | 必须指向同文档 `bookmarks[].id` |
| `ExportTunnel` | `kind` | `TunnelKind` | 是 | `"local" \| "remote" \| "dynamic"` |
| `ExportTunnel` | `bind_host` | `String` | 是 | 复用 `validate_tunnel_rules` + 禁危险字符 |
| `ExportTunnel` | `bind_port` | `u16` | 是 | local/dynamic `1..=65535`；remote 允许 `0` |
| `ExportTunnel` | `target_host` | `String` | 是 | dynamic 为空；其余复用 `validate_tunnel_rules` + 禁危险字符 |
| `ExportTunnel` | `target_port` | `u16` | 是 | dynamic 为 `0`；其余 `1..=65535` |
| `ExportTunnel` | `enabled` | `bool` | 是 | 是否随会话启用 |

### 3.3 明确禁止导出的内容（零秘密清单）

- **禁止**导出 `credential_id`、任何凭证秘密（口令/PEM/密钥口令）、`host-owned` 凭证名称（`credential_name: null`）、`last_connected_at`、后端令牌、同步密钥、恢复码、`vault.json` 内容、`known_hosts` 指纹、本机路径。
- **导出锁策略**：在 `credential_reference_gate (read) → vault → StoreDoc` 锁下一次性读取 `bookmarks`、`groups` 与共享凭证（`!store.is_host_owned(id)`）名称映射；若凭证库未解锁，仍允许导出且所有 `credential_name` 为 `null`，UI 附注提示。

## 4. 路径安全与导入全量校验限制（不可信输入）

### 4.1 导出目标路径硬门禁（F2）

`export_bookmarks_to_path(path: String, overwrite: bool)` 在写任何字节或 `.tmp` 前，必须通过以下校验：

1. 非空、不含危险控制字符（复用 `is_forbidden_target_char`）。
2. 必须是绝对路径，拒绝 `..` 父目录穿越组件。
3. **禁止非 `.json` 扩展名**（按 ASCII 大小写不敏感校验，必须以 `.json` 结尾）。
4. **拒绝 Windows ADS 与保留设备名**：除盘符前缀 `X:\` 外禁止任何 `:` 字符；每个路径组件去扩展名与尾随点/空格后，禁止匹配 `CON`/`PRN`/`AUX`/`NUL`/`COM1..=COM9`/`LPT1..=LPT9`（大小写不敏感）。
5. **拒绝 `<app_data_dir>` 及其任何子路径**：将 `data_dir` 与目标父目录分别 `canonicalize` 后（Windows 下剥离 `\\?\` 前缀并按大小写不敏感比较），若目标位于 `data_dir` 内（防覆写 `vault.json`、`bookmarks.json`、`quick_commands.json`、`known_hosts` 及备份），立即拒绝 `unsafe_path`。
6. **父目录与目标链接防护**：校验父目录存在、为真实目录且 `!is_link_like(symlink_metadata(parent))`；若目标已存在，校验 `!is_link_like(symlink_metadata(target))` 且 `metadata.is_file()`（拒绝目录、符号链接、junction/reparse point、命名管道/设备）。
7. **显式覆盖开关（D-IE-2）**：若目标已存在且 `overwrite == false`，立即返回 `target_exists`（不依赖前端对话框或 IPC 绕过）。

### 4.2 导入文件读取安全与全量校验上限（F8/F9）

| 校验项 | 限制 / 规则 | 错误码（`snake_case`） |
|---|---|---|
| 文件存在、扩展名与特殊文件 | 拒绝对不存在、目录、符号链接/junction/reparse point（`symlink_metadata` + `is_link_like`），且**必须 `metadata.is_file()`**（拒命名管道/设备/FIFO；F8）；拒绝 ADS 与 Windows 保留设备名 | `file_not_found` / `unsafe_path` |
| 最大文件字节数 | `MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024`（10 MiB）；**流式 `take(limit + 1)` 读取**，禁无上限 `std::fs::read` | `file_too_large` |
| UTF-8 与 JSON 解析 | 合法 UTF-8 与 JSON；禁尾随垃圾数据；`deny_unknown_fields`；**严禁透传 `serde_json::Error::to_string()`**，统一返回固定短语 `PAYLOAD_PARSE_FAILED`（F9） | `invalid_utf8` / `invalid_json` / `unknown_field` |
| Schema 版本 | 仅支持 `schema_version == 1`；缺省、`0` 或 `>= 2` 拒绝 | `unsupported_version` |
| `exported_at` | 非空、≤ 64 chars、禁危险字符、轻量纯函数 RFC 3339 校验（无新依赖） | `invalid_field` |
| 最大分组 / 主机 / 隧道条数 | 分组 `500`；主机 `2000`；总隧道 `10000`；单主机隧道 `32`（`model.rs` `MAX_TUNNEL_RULES`） | `too_many_groups` / `too_many_bookmarks` / `too_many_tunnels` |
| 最终合并后总条数上限 | 既有 + 新增后分组 ≤ `1000`、主机 ≤ `5000` | `store_limit_exceeded` |
| 字段长度 | `group.name`/`bookmark.name`：trim 后非空、≤ 100 chars & UTF-16；`host`/`username`：trim 后非空、≤ 255 chars & UTF-16（不静默 trim）；`credential_name`：非空时 ≤ 100 chars；`color`：非空时 ≤ 32 chars 且 `#RGB`/`#RRGGBB`/`#RRGGBBAA` | `invalid_field` |
| 危险字符 | 所有字符串字段复用 `tk_core::credential_target::is_forbidden_target_char` | `forbidden_char` |
| 端口范围 | `bookmark.port` ∈ `1..=65535`；隧道复用 `validate_tunnel_rules` | `invalid_port` / `invalid_tunnel` |
| ID 唯一性 | 文档内 `groups[].id`、`bookmarks[].id`、`tunnels[].id` 各自唯一 | `duplicate_group_id` / `duplicate_bookmark_id` / `duplicate_tunnel_id` |
| 分组引用 / 成环 / 深度 / 重名 | `parent_id` 悬空拒；自引用/成环（拓扑/visited）拒；深度 `> 16` 拒；同级（trim 后精确）重名拒 | `dangling_group_parent` / `group_cycle` / `group_depth_exceeded` / `duplicate_group_name` |
| 主机分组 / 隧道引用 / 重复键 | `group_id` 悬空拒；`tunnels[].bookmark_id` 悬空拒；文件内重复 `(host, port, username)`（精确匹配）拒 | `dangling_bookmark_group` / `dangling_tunnel_bookmark` / `duplicate_import_host` |
| **脱敏错误不变量（F9）** | 载荷 `{ code, field?, index?, id?, detail? }`，**严禁调用 `store_error()`**、**严禁透传 `serde_json::Error` / `io::Error` 原文**；不回显 host/username/`credential_name`/文件路径/JSON 片段 | 安全不变量 |

## 5. 导入预览、冲突策略、分组映射与 SEC-1 耦合

### 5.1 两阶段流程与单锁事务（F1/F6）

1. **Stage 1：只读预览（`import_bookmarks_preview`）**
   - 先完成 §4.2 流式读取与全量校验，再按 `credential_reference_gate (read) → vault → StoreDoc` 采集快照后立即释放锁，**不写盘、不建备份、不弹窗**。
   - 使用 **`tk_core` 内的 SHA-256 辅助函数**（复用 `core/Cargo.toml:26` 的 `sha2 = "0.11"`，零新依赖；F6）计算确定性 **`preview_token`**：
     - 导入文件原始字节 SHA-256；
     - 当前 `StoreDoc` 全量字段（所有 `groups` 按 `id` 排序 + 所有 `bookmarks` 按 `id` 排序，**完整包含 `id`/`name`/`group_id`/`host`/`port`/`username`/`credential_id`/`color`/`favorite`/`last_connected_at`/`tunnels`**；F6）；
     - 当前 `VaultSlot` **三态区分标签**（`missing` / `locked` / `unlocked`），解锁态下附加所有存活凭证按 `id` 排序的 `(id, name, is_host_owned, owner_bookmark_id, binding_state, target)` 与 `host_owned` 标记集合（F6）。
   - 返回分组映射、主机分类/冲突/凭证匹配/SEC-1 状态、统计摘要与 `preview_token`。
2. **Stage 2：单锁原子提交（`import_bookmarks_commit`）**
   - 前端提交 `path`、`preview_token`、冲突决策与显式凭证/共享凭证保留选择。
   - 后端先流式读取并全量校验导入文件（**锁外完成重 IO**）。
   - 按固定锁序加锁：`credential_reference_gate.read()` → `self.vault.lock()` → **`self.bookmarks.transact_import(|doc| { ... })`**（持 `StoreDoc` 锁贯穿复核、备份、提交全过程，彻底消除复核与提交间的并发 TOCTOU 窗口与锁重入死锁；F1）。
   - `transact_import` 闭包内按序执行：
     1. 用当前 `doc` + 已持锁的 `vault` + 导入原始字节重算 `preview_token`，不一致 → 返回 `preview_stale`（零备份、零写盘）；
     2. 校验全部提交决策（§5.2–§5.4，含 `ambiguous_existing_host` 硬拒绝与候选共享凭证存在性/非 `host-owned` 复核）；
     3. 若本次实际产生至少 1 条分组或主机变更，执行写前原子备份回调（§6.2，失败即返回 `backup_failed`，零修改）；
     4. 返回 `(groups_to_upsert, bookmarks_to_upsert)` 交由 `transact_import` 在**同一锁内**快照双集合、应用变更并调用一次 `write_doc_atomic`；写盘失败则完整恢复 `doc.groups` 与 `doc.bookmarks` 并返回 `io`（F1）。

### 5.2 分组映射规则（防环与歧义；F8）

- 构建**既有分组**路径表时必须使用 **`visited` 防环集合**与深度上限防护：
  - 若既有 `groups` 中某分组自身成环或存在悬空 `parent_id` → **不静默复用**该异常分支（标记 `existing_group_invalid`，不引发无限递归/栈溢出），新导入分组生成独立新 ID 并可正常导入；
  - 若既有 `groups` 中存在**两条或以上相同完整路径**的分组（历史同级重名）→ 标记 `ambiguous_existing_group`，**不静默复用未知哪条**，改在预览显式提示并在提交时为导入分组分配新路径 ID 或拒绝挂载歧义父组（若仅导入组自身无父引用冲突，分配新 UUID 并提示重名，绝不猜 ID）。
- 正常唯一路径匹配（每段按 `trim()` 精确比较，区分大小写）：命中则**复用既有分组 ID**；未命中则分配**新 `Uuid::new_v4()`**。
- 合并后最终深度 > `16` 或分组总数 > `1000` → 拒绝整个导入。

### 5.3 主机冲突匹配键与策略（F4/F5）

- **冲突匹配键**：精确三元组 **`(host, port, username)`**（不做 trim、不做大小写/DNS 归一）。
- **既有同键多条主机（`ambiguous_existing_host`）硬门禁（F5）**：预览标注 `ambiguous_existing_host`，UI 与后端**硬拒绝** `overwrite` 与 `overwrite_strip_credential`（返回 `ambiguous_existing_host`），**仅允许 `skip`（默认）或 `keep_both`**。
- **单条命中策略**：

| 策略 | 行为 | `last_connected_at` | `id` | `credential_id` |
|---|---|---|---|---|
| `skip` | 跳过，既有主机完全不变 | 保持既有 | 保持既有 | 保持既有 |
| `overwrite` | 更新 `name`/`group_id`/`color`/`favorite`/`tunnels`（重发隧道 UUID） | **保留既有** | **保持既有** | 见 §5.4（默认保护既有共享/`Confirmed` `host-owned` 凭证） |
| `overwrite_strip_credential` | 仅异常 `host-owned` 态可用；同 `overwrite` 但强制剥离 `credential_id = None` | **保留既有** | **保持既有** | **`None`**（原 `host-owned` 凭证留作孤儿） |
| `keep_both` | 既有不动；新增一条独立主机（重名时建议 `<name> (导入)`） | 新主机 `None` | **新 UUID** | 仅来自 §5.4 A 共享凭证匹配 |

### 5.4 与 SEC-1 耦合的凭证处理规则（硬门禁；F3/F4）

#### A. 按 `credential_name` 匹配（仅限共享凭证）

| 情况 | 匹配结果 | 新增/`keep_both` 的 `credential_id` | `overwrite`（既有为共享 `S_old` 或未绑定）默认行为（F4） |
|---|---|---|---|
| `credential_name` 为 `null`/缺省 | `none` | `None` | **保留 `Some(S_old)`**（预览提供「保留原共享凭证 / 解除为未配置」） |
| 凭证库未解锁 | `vault_locked` | `None`（不阻断导入） | 若既有 `credential_id.is_some()` → **禁止 `overwrite`**（见表 B） |
| 仅存在同名 **`host-owned`** 凭证 | `host_owned_blocked` | **`None`**（严禁匹配） | **保留 `Some(S_old)`**，并提示不会匹配同名随主机凭证 |
| 共享凭证 0 条匹配 | `unmatched` | `None` | **保留 `Some(S_old)`**，并提示未找到同名共享凭证 |
| 共享凭证 1 条匹配 `S_new` | `matched(S_new)` | `Some(S_new)` | 预览可选「切换为 `S_new`（默认）」或「保留原 `S_old`」 |
| 共享凭证 ≥2 条同名 | `ambiguous(candidates)` | 默认 `None`，用户可显式选候选 | 默认保留 `Some(S_old)`；用户可显式选候选 `S_new` |

> 提交阶段二次校验：用户选择的任何候选 `cred_id` 必须在锁内复核 `index.iter().any(|c| c.id == cred_id) && !store.is_host_owned(cred_id)`；否则拒绝 `invalid_credential_selection`。

#### B. `overwrite` 命中带 `host-owned` 绑定的既有主机（严格复用 `binding_allows_bookmark`；F3）

设既有主机 `B` 当前 `B.credential_id = Some(C)` 且 `store.is_host_owned(C) == true`。允许保留原引用 `Some(C)` 当且仅当以下 **5 项全部为真**（与 `core/src/credential_target.rs:285` `binding_allows_bookmark` 语义完全一致 + 索引存在性）：

1. `index.iter().any(|c| c.id == C)`（凭证在已解锁库索引中存在）；
2. `binding.owner_bookmark_id == B.id`（**防跨 owner 旁路**）；
3. `binding.state == HostBindingState::Confirmed`；
4. `binding.target.as_ref().is_some_and(|t| t.validate().is_ok())`；
5. `bound_target.matches_parts(&imported.host, imported.port, &imported.username)`（且 `B.credential_id == Some(C)`）。

| 状态判定 | 允许策略 | `credential_id` 结果 | 副作用与提示 |
|---|---|---|---|
| **全部 5 项满足**（`Confirmed` 且同 owner 且同目标且存在） | `overwrite`（默认） | 导入无命中共享凭证 → **默认保留 `Some(C)`**（F4）；若导入匹配共享 `S` → 预览默认保留 `Some(C)`，用户可显式选切换为 `Some(S)` | 保留原绑定完全满足 SEC-1 不变量；切走时 `C` 保留在库内为孤儿 |
| **任一项不满足**（跨 owner / 目标变化 / 目标非法 / 索引缺失 / `LegacyUnconfirmed` / `missing`） | **`skip`（默认，D-IE-3）**、`keep_both` 或 **`overwrite_strip_credential`** | **`None`**（严禁保留 `Some(C)`！） | 不改 `vault.json`、不弹原生确认框；`C` 保留为孤儿，结果摘要提示编辑主机重绑或诊断清理 |
| **凭证库未解锁**且既有主机 `B.credential_id.is_some()` | **仅 `skip`（默认）或 `keep_both`**；**禁止 `overwrite` / `overwrite_strip_credential`** | — | **fail closed**：未解锁时无法判定既有引用是共享还是 `host-owned` |

## 6. 原子批量提交、写前备份与回滚

### 6.1 导出原子写

1. 通过系统保存对话框（方案 A，`OFN_OVERWRITEPROMPT`）选定目标路径 → 调用 `export_bookmarks_to_path(path, overwrite)`（D-IE-2）。
2. 执行 §4.1 全部路径与链接安全校验。
3. 复用 `tk_core::store::write_bytes_atomic`（`create_new` 同目录唯一 `.tmp` + `write_all` + `sync_all` + `rename`），失败清理 `.tmp`，原文件无损。

### 6.2 导入写前原子备份（F7）

- 仅当本次提交至少产生 1 项实际写入（非全 `skip` 且非空导入）且 `<data_dir>/bookmarks.json` 存在时执行。
- 备份前校验源 `bookmarks.json`：**`symlink_metadata` 确认 `!is_link_like && metadata.is_file()`**（防跟随链接备份任意文件）。
- 读取源字节后，以 **`.tmp + sync_all + rename`** 原子方式新建备份（复用 `commands.rs` 的 `write_backup_new` 模式 + `path_exists_no_follow` 冲突后缀 `-<n>`，前缀 `bookmarks.json.bak-import-`），绝不覆盖既有备份、崩溃不留截断终名文件。
- 备份失败立即中止事务，内存与磁盘零改动，返回 `backup_failed`。
- **备份定位与恢复入口（F9）**：导入结果摘要与设置页均提供可点击 **「定位备份」** 按钮（调用既有 `vault_list_backups` + `local_reveal_path`——**凭证库未解锁时同样可用**），帮助用户快速找到 `bookmarks.json.bak-import-*` 并按 runbook 停机手工拷回恢复。

### 6.3 单锁原子事务 API（`core/src/store/bookmarks.rs`；F1）

```rust
/// 在单次 StoreDoc 锁内完成复核、写前备份回调与原子批量提交（M2c 导入）。
///
/// 闭包 `plan` 在持有文档锁期间接收当前 `(groups, bookmarks)` 只读切片，
/// 可安全执行 `preview_token` TOCTOU 复核与写前备份；返回待写入集合后，
/// 本方法快照双集合、应用全部变更并执行一次 `write_doc_atomic`。
/// 闭包返回 `Err` 或写盘失败均保证内存与磁盘零半导入状态。
pub fn transact_import<E, F>(&self, plan: F) -> Result<(), E>
where
    F: FnOnce(&[Group], &[Bookmark]) -> Result<(Vec<Group>, Vec<Bookmark>), E>,
    E: From<StoreError>,
```

## 7. 文件选择器方案（D-IE-1 = A 已批准）与 UI 入口

### 7.1 方案 A：Win32 `GetOpenFileNameW` / `GetSaveFileNameW`（F14）

- **依赖变更**：零新增第三方 crate、零新 npm 包、零新 capability；仅在 `src-tauri/Cargo.toml` 为既有 `windows-sys = "0.61"` 启用特性 **`Win32_UI_Controls_Dialogs`**（Android Phase 4 另接 SAF）。
- **实现要求（`src-tauri/src/file_picker.rs`，F14）**：
  - 定义 `pub trait FilePicker: Send + Sync`（测试注入 `FakeFilePicker`）；
  - 须在 `tauri::async_runtime::spawn_blocking` 中调用，避免阻塞异步运行时；
  - 获取有效主窗 owner `HWND`（`hwnd != 0` 且窗口未销毁；无效返回 `unavailable`，不回退 NULL）；加单飞防重入 `AtomicBool` + RAII 复位（防并发双开）与主窗销毁守卫；
  - 设置 `OFN_NOCHANGEDIR`（防修改进程 CWD）、`OFN_EXPLORER | OFN_PATHMUSTEXIST`；导入另加 `OFN_FILEMUSTEXIST`；导出另加 `OFN_OVERWRITEPROMPT`（D-IE-2）；
  - 设置 **`lpstrDefExt = "json"`**（用户省略扩展名时自动补 `.json`）；
  - 使用 **双 null 结尾**的 `lpstrFilter` 与 **32768 UTF-16 码元**的 `lpstrFile` 缓冲区（防长路径截断）；
  - 用户取消（`CommDlgExtendedError() == 0`）→ `Cancelled`；其他非零错误 → `Unavailable`（不泄露路径/OS 原文）。

### 7.2 UI 入口、无障碍与性能约束（F11/F13）

- **可见入口**（默认浏览态可见）：连接中心工具栏 + 设置页（`SettingsDialog`）“数据”分区，均提供 `导出主机` / `导入主机` / `定位备份`（复用 `vault_list_backups` + `local_reveal_path`）。
- **i18n（F11）**：仓库仅维护 `ui/src/i18n/index.ts` 与 `ui/src/i18n/zh-CN.json`（无英文资源）；全部文案写入 `zh-CN.json`，统一使用术语“主机”。
- **导入预览对话框（F13）**：
  - `role="dialog"`、**`aria-modal="true"`**、**`aria-labelledby`**、打开焦点落首交互元素、焦点陷阱、**关闭时焦点归还触发按钮**；
  - 状态提示与错误摘要使用 **`aria-live="polite"`**（错误可 `assertive`）；
  - 支持 **2000 条主机预览**：**固定顶栏（汇总/筛选/搜索/全局策略）+ 可滚动主体列表 + 固定底栏（提示/取消/确认导入）**，窄栏与深/浅主题下均不截断操作按钮；
  - 提交中按钮禁用防重入且 Esc 不关闭；非提交态 Esc/取消零副作用。

## 8. 数据操作完整性审查（强制，按 `data-operations.md`）

### 8.1 资产表

| 资产 | 格式/schema | 位置 | 加密 | 权限 | 写入者 | 保留 | 备份 | 同步 | 版本 |
|---|---|---|---|---|---|---|---|---|---|
| 主机与分组主库 | JSON `StoreDoc { bookmarks, groups }` | `<app_data_dir>/bookmarks.json` | 无（不含秘密） | 当前用户 | `BookmarkStore` / `GroupStore`（含 `transact_import`） | 持久 | `bookmarks.json.bak-import-<unix_ms>[-<n>]` | 预留 Phase 1 | 既有 `StoreDoc` |
| 导出文件 | JSON `ExportDocumentV1` | 用户所选 `.json`（禁 `<app_data_dir>`） | 无（零秘密） | 用户目录 | `export_bookmarks_to_path`（原子写） | 用户自管 | 用户自管 | 手动导出 | `schema_version: 1` |
| 导入源文件 | JSON `ExportDocumentV1` | 用户所选普通文件（≤10 MiB） | 无 | 只读 | 外部/用户（不可信） | 用户自管 | 不改源文件 | — | 仅 `1` |
| 导入前备份 | 原样 `bookmarks.json` | `<app_data_dir>/bookmarks.json.bak-import-<unix_ms>[-<n>]` | 无 | 当前用户 | `write_backup_new`（`.tmp+sync_all+rename`） | 持久 | 本身即备份 | 不同步 | 同源 |
| 凭证库（关联只读） | `VaultDocument` v2 | `<app_data_dir>/vault.json` | age/DPAPI | 当前用户 | **导入导出不写入** | 持久 | SEC-1 备份 | Phase 1 | v1/v2 |
| 临时文件 `.tmp` | JSON 缓冲 | 目标同目录 | 无 | 同目标 | `write_bytes_atomic` / `write_backup_new` | 成功后 rename，失败删 | 无 | 不同步 | — |

### 8.2 操作矩阵

| 操作 | 应有 | 本任务状态 | 入口 | 门禁 | 确认 | 写路径 | 原子性/回滚 | 失败后状态 | 恢复入口 |
|---|---|---|---|---|---|---|---|---|---|
| `create` / `update` / `merge`（导入） | 是 | 本任务 | 导入预览确认 | §4.2 + §5.4 + `preview_token` | 应用内预览 | `bak-import-*` → `bookmarks.json` | `transact_import` 单锁单写 | 零改动 | 修正/重新预览/定位备份 |
| `read`（预览/导出） | 是 | 本任务 | `import_bookmarks_preview` / `export_bookmarks_to_path` | 特殊文件/链接/上限/版本 | 无 | 只读 | 无写 | 原数据不变 | 重选文件 |
| `delete` | 是 | 既有 | `bookmarks_delete` / `groups_delete` | 既有 | 既有 | `bookmarks.json` | 既有 | 既有 | — |
| `import` | 是 | **本任务** | 连接中心 / 设置页 | §4.2 + §5.4 + F1/F3/F5 | 应用内预览 | `bak-import-*` → `bookmarks.json` | 单锁事务 + 原子备份 | 原样未改 | 重试/定位备份 |
| `export` | 是 | **本任务** | 连接中心 / 设置页 | §4.1 路径门禁 + `overwrite: bool` | 系统 Save + 后端 `overwrite` | 用户路径 `.tmp` → `rename` | 原子写，失败清 `.tmp` | 原文件未改 | 重选路径重试 |
| `migrate` | N/A | — | 无 schema 迁移 | — | — | — | — | — | — |
| `rotate` | N/A | — | 不含秘密/主口令 | — | — | — | — | — | — |
| `backup` | 是 | **本任务** | 导入提交自动 | 非空且实际写入且源为普通非链接文件 | 自动 | `bookmarks.json.bak-import-*` | `.tmp + sync_all + rename` | 中止导入 | 释放空间/修权限重试 |
| `restore` | 是 | 既有+定位入口强化 | `vault_list_backups` + `local_reveal_path`（未解锁可用）+ 手工恢复 runbook | Stop app + SEC-1 核对 | runbook | 覆盖 `bookmarks.json` | SEC-1 重启重校验 | 目标不一致 fail closed | 编辑主机重新确认 |
| `rebuild` / `cleanup` | 是 | 既有 | `vault_rebuild` / `vault_delete_backup` / `cleanup_orphan_host_bindings` | 既有 | 既有 | 既有 | 既有 | 既有 | — |
| `sync` | 预留 | Phase 1 | 不在范围 | — | — | — | — | — | — |
| `upgrade` / `uninstall` | 是 | 既有 Task 8 | 未知导出版本拒绝；卸载保留 `%APPDATA%` 与用户导出文件 | — | — | — | — | — | — |
| `crash-recovery` | 是 | 本任务 | 重启读 `bookmarks.json`（忽略残留 `.tmp`） | rename 原子性 | — | 启动只读 | 全旧或全新 | 不产生半截终名备份/主库 | 必要时恢复 `bak-import-*` |

### 8.3 写路径表

| 写路径 | 触发 | 单写者/锁序 | 临时文件唯一性 | 原子性 | 崩溃窗口 | 多实例 |
|---|---|---|---|---|---|---|
| 导出文件 | `export_bookmarks_to_path` | 仅用户路径（校验不在 `data_dir`） | `unique_tmp_path`（PID + 序号 + `create_new`） | `write_all + sync_all + rename` | 仅 rename 前（旧）或后（新）；失败删 `.tmp` | 单实例 + 唯一 tmp |
| 导入前备份 | `transact_import` 回调 | `credential_reference_gate.read → vault → StoreDoc` | `write_backup_new`（唯一 `.tmp` + `create_new` + `-<n>` 后缀） | `.tmp + sync_all + rename`（`path_exists_no_follow` 防覆盖） | 崩溃不留截断终名备份；失败删 `.tmp` 并中止 | 同进程锁 + `create_new` |
| 导入主库 | `BookmarkStore::transact_import` | 同上（单 `Arc<Mutex<StoreDoc>>`） | `unique_tmp_path`（PID + 序号 + `create_new`） | `write_doc_atomic` 一次 rename | 仅 rename 前（旧）或后（新）；失败回滚双集合 | 单写者锁 + 桌面单实例 |

### 8.4 失败矩阵

| 步骤 | 失败模式 | 停在哪个状态 | 恢复入口（具体操作） | 可审计性 | 重试安全性 |
|---|---|---|---|---|---|
| 文件选择器 | 取消 / `unavailable` / 主窗无效 / 并发 | 无变化 | 重新点击或切到前台主窗 | 取消静默；异常结构化错误码 | 安全 |
| 导出路径校验 | `data_dir` 内 / 非 `.json` / ADS / 保留名 / 链接 / 未授权覆盖 | 原目标未改，无 `.tmp` | 更换外部合法 `.json` 路径或确认覆盖 | 结构化错误码（无路径） | 安全 |
| 导出写盘 | 磁盘满 / 权限拒绝 | 原目标未改，`.tmp` 已清理 | 换可写目录/释放空间后重试 | 结构化错误码（无 OS 原文） | 安全 |
| 导出未解锁 | `VaultSlot::Locked` | 成功，`credential_name=null` | 解锁后再导出（如需共享凭证名称提示） | UI 明确附注 | 安全 |
| 导入读取 | 非普通文件（管道/设备）/ 链接 / 超 10 MiB / 不存在 | 无变化、无备份 | 选普通 `.json` 小于 10 MiB 文件 | 结构化错误码 | 安全 |
| 导入校验 | 坏 JSON / 未知字段 / 版本≠1 / 成环 / 深度>16 / 危险字符 / 悬空 / 重复 ID / 隧道非法 | 无变化、无备份 | 按错误码/字段/序号修正后重导 | 固定短语 `PAYLOAD_PARSE_FAILED` + 错误码（无原文） | 安全 |
| 事务复核 | `preview_stale` / `ambiguous_existing_host` / `invalid_credential_selection` | 无变化、无备份 | 点击「重新预览」核对后提交 | 结构化错误码 | 安全 |
| 写前备份 | 源为链接/非普通文件 / 磁盘满 / 权限不足 | 内存与主库未改，无截断备份 | 修权限/释放空间后重试 | `backup_failed` | 安全 |
| 主库原子写 | `write_doc_atomic` 失败 | 双集合内存已回滚；磁盘原样；备份已留存 | 修磁盘/权限后重试；可点「定位备份」 | 结构化错误码 `io` | 安全 |
| 导入含未匹配/解绑 | 共享未命中 / `host-owned` 剥离 | 新配置已提交，`vault.json` 未改 | 结果摘要指引「编辑主机」/「定位备份」/诊断清理 | 结果计数摘要 | 安全 |

### 8.5 秘密、数据丢失与兼容表

- **秘密**：独立 `ExportBookmark` DTO（零秘密、零 `credential_id`、零 `host-owned` 名称）、`deny_unknown_fields`、全程禁调 `CredentialStore::secret`、禁止 `store_error()` 与 `serde_json::Error` 原文透传（F9）。
- **数据丢失防护**：导出禁写入 `data_dir`（F2）；导出要求显式 `overwrite: bool`（D-IE-2）；`overwrite` 默认保留既有共享凭证与符合 5 项条件的 `Confirmed` `host-owned` 凭证（F4）；`ambiguous_existing_host` 硬拒覆盖（F5）；单锁原子事务 + `.tmp + sync_all + rename` 备份 + 失败双集合回滚（F1/F7）；未解锁可「定位备份」（F9）。
- **兼容**：仅支持导入 `schema_version: 1`；缺省/`0`/`>= 2` 拒绝；`bookmarks.json` 格式不变（向后兼容缺 `favorite`/`last_connected_at`/`tunnels`）；导出统一 UTF-8 + RFC 3339 + LF 便于未来 Android 互通。
- **预期但缺失操作**：① 导入/导出与备份定位 UI（本任务 Task 4 实现）；② 应用内一键恢复 `bookmarks.json.bak-import-*`（延续 SEC-1 §12.3 策略，提供「定位备份」+ 手工恢复 runbook + 恢复后 SEC-1 自动重校验）；③ 快捷命令导出导入（独立任务）；④ 含秘密加密备份（非目标）。

## 9. A-E 操作链路韧性与恢复审查

- **A. 审查范围**：M2c B2-B2 导出（路径防护→脱敏快照→原子写）与导入（流式读→校验→预览 `preview_token`→单锁 `transact_import` 复核/原子备份/批量提交）全链路及 SEC-1 耦合。
- **B. 异常矩阵**：见 §8.4。
- **C. 致命缺陷清单（全部已在本修订闭环）**：
  1. F1（Critical）：独立复核与 `apply_import_batch` 分锁存在 TOCTOU/死锁风险 → 已改为单锁 `transact_import`。
  2. F2（Critical）：导出无 `data_dir`/扩展名/ADS/保留名/父目录链接校验 → 已补 §4.1 硬门禁。
  3. F3（Critical）：保留既有 `host-owned` 引用缺 `owner == B.id`、`target.validate()` 与索引存在性校验 → 已严格复用 `binding_allows_bookmark` 语义（§5.4 B）。
  4. F4–F9（Important）：共享凭证默认保留、歧义既有主机硬拒覆盖、`preview_token` 确定性全字段与 `tk_core` `sha2`、备份改 `.tmp+sync_all+rename` + 源普通文件校验、导入 `is_file()` + 分组 `visited`/歧义处理、禁 `store_error()`/`serde_json::Error` 原文 + 未解锁「定位备份」入口 → 均已逐项闭环。
- **D. 技能映射**：安全/数据操作→`docs/ops/client-security-checklist.md`；恢复审查→`docs/ops/operation-chain-resilience-review.md`；门禁块→`foundation-gate-block.txt` & `data-operation-gate-block.txt`。
- **E. 放行条件**：scoped 独立复审确认 F1–F14 闭环 → 按计划 TDD 实施 Task 1–5 → 五门禁全绿 + `IE-C1..C17` / `IE-R1..R15` / `IE-U1..U11` 通过 + **隔离真机 `IE-W1..W8` 全项 PASS（未实机项标 `BLOCKED`，不得宣称 B2-B2 完成）** → 独立评审附 A-E 与两份门禁块。

## 10. 决策项闭环记录（D-IE-1..D-IE-4）

| 编号 | 裁定结论 | 状态 | 生效位置 |
|---|---|---|---|
| **D-IE-1** | **方案 A**：零新第三方依赖，仅给既有 `windows-sys = "0.61"` 启用 `Win32_UI_Controls_Dialogs` 调用 `GetOpenFileNameW` / `GetSaveFileNameW`（Android Phase 4 另接 SAF） | **用户已书面批准**（2026-12-21） | §7.1、计划 Task 3 |
| **D-IE-2** | 系统保存对话框原生 `OFN_OVERWRITEPROMPT` **+** 后端 `export_bookmarks_to_path(path, overwrite: bool)`（未传/`false` 且目标存在即拒绝） | **已裁定**（2026-12-21） | §4.1、§7.1、计划 Task 2/3 |
| **D-IE-3** | `overwrite` 命中异常 `host-owned`（跨 owner/目标变化/legacy/missing/索引缺失）时默认选中 **`skip`** | **已裁定**（2026-12-21） | §5.4 B、计划 Task 4 |
| **D-IE-4** | 维持单文件 `StoreDoc`（`bookmarks.json`）+ 单份原子备份 `bookmarks.json.bak-import-<unix_ms>[-<n>]` | **已裁定**（2026-12-21） | §1、§6.2、§8 |
