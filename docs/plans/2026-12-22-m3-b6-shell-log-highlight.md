# M3 B6（M3b-3）：Shell 集成 / 命令块 / 会话日志 / 自定义高亮规则 实施计划

- 日期：2026-12-22（**Rev.2**：已闭环独立评审全部 `C-1..C-6`、`I-1..I-5`、`M-1..M-4`）
- 设计依据：[2026-12-22-m3-b6-shell-log-highlight-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-12-22-m3-b6-shell-log-highlight-design.md)
- 路线索引：[2026-11-28-m3-roadmap.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-28-m3-roadmap.md)
- 执行铁律：**严格 TDD（先写失败测试 → 最小实现转绿 → 重构）**；**零新增第三方依赖**（`core/Cargo.toml`、`src-tauri/Cargo.toml`、`Cargo.lock`、`ui/package.json` 零修改）；每任务完成独立评审后再进下一任务。

---

## 任务总览

| 任务 | 层级 | 交付范围 | 关键验收 |
|---|---|---|---|
| **Task 1** | `core` | `core/src/fs_guard.rs`（共享 reparse/symlink + 备份 helper）+ `core/src/highlight.rs` + `core/src/session_log.rs` + `app_lock.rs` 复用 `fs_guard` + `core/src/lib.rs` | `cargo test -p core` 全绿；完整 `StringSeq`/`Charset` ANSI 状态机、`'服'` `0x9C`、50 MiB UTF-8 回退与预留尾行、Windows 保留名/ADS/reparse、分段匹配 `<50ms` 预算、损坏备份 |
| **Task 2** | `src-tauri` | `src-tauri/src/session_log.rs` + `file_picker.rs`（无 `OFN_OVERWRITEPROMPT` 日志选择器）+ `commands.rs`（锁外旁路/`stop_once`/排空 `JoinHandle`/9 IPC 双 `ensure_unlocked()`）+ `app_lock.rs`（`10/98/108`）+ `lib.rs` | `cargo test -p tktermial` 全绿；`static_handler_classification_covers_all_108_commands` 与 `static_source_audit`（含新增文件扫描）全通过 |
| **Task 3** | `ui` | `shellIntegration.ts`（alt buffer 守卫）+ `highlightRenderer.ts`（`getCell` 列宽映射 + 分段匹配 + 步数预算 + 12 组 `#RRGGBB` ≥4.72:1）+ `sessionLog.ts` + `highlightStore.ts` + `CommandBlocksPopover.tsx`（打开态 `Ctrl+Shift+ArrowUp/Down`）+ `TerminalEnhanceSection.tsx`（备份定位 + 目录兜底）+ `TerminalView.tsx` + `zh-CN.json` + `components.css` | `npm test` / `tsc -b` / `oxlint` / `vite build` 全绿 |
| **Task 4** | 门禁与真机 | 全量固定门禁 + 零依赖 diff + 隔离真机 `com.tktermial.app.acceptb6`（`SH-W1..SH-W8`）+ 更新 `sync-and-android-design.md` + 撰写 `2026-12-22-m3-b6-report.md` | 门禁全绿 + `SH-W1..SH-W8` 真实窗口证据齐全 |

---

## Task 1：`core` 共享守卫与核心模块

### 目标文件
- 新建：`core/src/fs_guard.rs`（共享 symlink + Windows `FILE_ATTRIBUTE_REPARSE_POINT` `0x0400` 校验 + `backup_and_remove_file_with`，`I-3`）
- 修改：`core/src/app_lock.rs`（改为复用 `crate::fs_guard`，保持既有测试 100% 绿）
- 新建：`core/src/highlight.rs`
- 新建：`core/src/session_log.rs`
- 修改：`core/src/lib.rs`（导出 `fs_guard`、`highlight`、`session_log`）

### 严格 TDD 步骤

#### 1.1 `core/src/fs_guard.rs`
- `ensure_not_reparse_file(path: &Path)`：不存在放行；存在则 `symlink_metadata` 拒绝 symlink、Windows `file_attributes() & 0x0400 != 0`（reparse point）及非普通文件。
- `ensure_not_reparse_dir(path: &Path)`：必须存在、`symlink_metadata` 确认普通目录且非 symlink/reparse point。
- `backup_and_remove_file_with(path, tag, allowed_tags, unix_ms, write_fn)`：`create_new(true)` + `sync_all()` + 撞名递增 `-{n}`，备份失败清半截文件且不移除原文件。
- 测试：普通文件/目录通过、目录充当文件拒绝、备份撞名递增 `-1`、注入写入失败不删原文件且无残留。

#### 1.2 `core/src/highlight.rs`
- 常量：`HIGHLIGHT_FILE_NAME = "highlight_rules.json"`、`HIGHLIGHT_SCHEMA_VERSION = 1`、`HIGHLIGHT_MAX_FILE_BYTES = 64 * 1024`、`HIGHLIGHT_MAX_RULES = 64`、`HIGHLIGHT_MAX_NAME_CHARS = 64`、`HIGHLIGHT_MAX_PATTERN_CHARS = 128`、`HIGHLIGHT_MAX_OPS_PER_FRAME = 50_000`。
- 枚举（均 `#[serde(rename_all = "snake_case")]`）：`HighlightMatchKind { Literal, Wildcard }`、`HighlightTone { Info, Success, Warning, Danger, Accent, Muted }`、`HighlightLoadState { Ok, Missing, Corrupt, UnsupportedVersion, Io }`（`I-3`）。
- 核心逻辑：
  - `normalize_wildcard_pattern(pattern: &str) -> String`：合并连续未转义 `**` → `*`（保留 `\*`、`C-6`）；
  - `validate_rules`：ID 唯一、数量/长度上限、禁用全部 **`0x00..=0x1F`、`0x7F`、`0x80..=0x9F`** 及 `is_forbidden_target_char`（含 Bidi 覆写与零宽字符，`M-2`）、拒绝末尾孤立 `\`；
  - `load_highlight_rules`：调用 `fs_guard::ensure_not_reparse_file`、>64 KiB/损坏/未知版本 fail closed 且不改原字节；
  - `save_highlight_rules_atomic`：规范化合并 `**` → 校验 → 复用 `crate::credentials::write_atomic`；
  - `backup_and_reset_highlight_rules`：`Missing` 时直接 `write_atomic` 空 v1 并返回 `backup_path: None`（`M-1`）；存在时调 `fs_guard::backup_and_remove_file_with(..., "corrupt", ...)` 再 `write_atomic` 空 v1 并返回 `Some(backup_path)`（`I-5`）；
  - `find_matches(line: &str, rule: &HighlightRule, max_hits: usize, ops_budget: &mut usize) -> Vec<(usize, usize)>`：按未转义 `*` 分段字面量贪心首次命中（严格 `O(N+M)`，`C-6`）。
- 必测用例：
  1. 缺失返回 `Missing` + 空规则；`reset` 对 `Missing` 返回 `backup_path: None`；
  2. 合法 v1 round-trip（6 档 tone、2 种 match_kind）；连续 `**` 合并为 `*`；
  3. 未知字段/坏 JSON/`schema_version: 0|2`/超 64 KiB fail closed 原字节不变；
  4. `backup_and_reset` 生成 `.bak-corrupt-*` 并撞名递增 `-1`，注入备份失败不覆写原文件；
  5. 65 条拒、129 字符拒、重复 UUID 拒、末尾孤立 `\` 拒、**全部控制符 `0x00..=0x1F`、`0x7F`、`0x80..=0x9F` 与 Bidi `\u{202E}` 拒**；
  6. **最坏性能预算单测（`C-6`）**：64 条最坏通配（`*a*a*a*a*b`）× 200 行 × 500 个 `'a'`，耗时 `< 50ms` 且步数预算正确截断；
  7. 目录目标拒绝写入且无 `.tmp` 残留。

#### 1.3 `core/src/session_log.rs`
- 常量：`SESSION_LOG_DIR_NAME = "session-logs"`、`SESSION_LOG_MAX_BYTES = 50 * 1024 * 1024`、`SESSION_LOG_MAX_LABEL_CHARS = 48`、`SESSION_LOG_MAX_CSI_BYTES = 64`、`SESSION_LOG_MAX_OSC_BYTES = 4096`、`CAP_NOTICE_PLAIN = "\r\n[会话日志已达到 50 MiB 上限，已自动停止]\r\n"`。
- 核心 API：
  - `StreamingAnsiStripper`（`C-1`）：完整状态 `Normal` / `Esc` / `Charset` / `Csi { len }` / `StringSeq { kind: Osc|Dcs|Apc|Pm|Sos, len, saw_esc, saw_c2 }` + `utf8_pending`；**无冗余 `OscEsc` 状态**；`finish()` 冲刷残缺 UTF-8 为 `U+FFFD` 并丢弃残缺 ESC/序列尾；
  - `apply_log_quota_plain(written, max_bytes, chunk) -> (&[u8], bool)` 与 `apply_log_quota_raw(written, max_bytes, chunk) -> (&[u8], bool)`（`C-2`：`plain` 预留 `CAP_NOTICE_PLAIN.len()` 并按 **UTF-8 字符边界向下回退**，绝不切断多字节汉字）；
  - `sanitize_log_label`（`C-3`）：禁 `/`、`\`、`:`、`*`、`?`、`"`、`<`、`>`、`|`、`\\.\`、`\\?\`、控制/Bidi/零宽、`..`、尾点空格；保留名（含 `CON.log`、`nul.raw.log`）自动前置 `log-`；
  - `validate_log_delete_file_name`（`C-3`）：单段文件名，拒 `/`、`\`、`..`、`:`（ADS）、保留名（含带扩展名）、控制/Bidi；
  - `validate_custom_log_path`（`C-3`）：绝对路径、拒 `\\.\`/`\\?\`、仅盘符允许 `:`、拒 `.part`、拒保留名（含带扩展名）、父目录经 `fs_guard::ensure_not_reparse_dir`、目标不存在。
- 必测用例：
  1. `StreamingAnsiStripper` 1-byte chunk 与随机分块：
     - CSI SGR、`ESC ( B` / `ESC ) 0` 字符集、单字符 `ESC =` / `ESC >` / `ESC 7` / `ESC 8` / `ESC c` / `ESC M`；
     - `Osc`（BEL/`ESC \`/`0xC2 0x9C`）、`Dcs`/`Apc`/`Pm`/`Sos`（`ESC \`/`0xC2 0x9C`，注意 `BEL` 仅闭合 `Osc`）；
     - **合法 UTF-8 `'服'`（`[0xE6, 0x9C, 0x8D]`）跨 chunk 拆分（`[0xE6, 0x9C]` + `[0x8D]`）完整保留**；
     - **`Osc`/`Dcs`/`Apc` 体内含 `'服'` 不提前误闭合**；
     - 未闭合 `4096B` `StringSeq` 与 `64B` `Csi` 自动复位不吞后续中文；
     - `Esc` 态遇意外字节回 `Normal` 不吞正文；
     - `finish()` 吐出合法尾部中文、残缺尾字节输出 `U+FFFD`；
  2. `apply_log_quota_plain`（`C-2`）：含中文 `'服'`（3 字节）恰好落在配额边界时向下回退不截断字符，追加 `CAP_NOTICE_PLAIN` 后 **`total_written <= max_bytes`**；极小配额 `< CAP_NOTICE_PLAIN.len()` 不超额；
  3. `sanitize_log_label` / `validate_custom_log_path` / `validate_log_delete_file_name`：覆盖 `CON.log`、`nul.txt`、`COM1`、`C:\foo.log:ads`、`\\.\NUL`、`\\?\C:\a.log`、Bidi `\u{202E}`、`.part`、已存在目标、相对路径。

### 验证命令
```powershell
cargo test -p core
```

---

## Task 2：`src-tauri` 运行时服务、排空关句柄、选择器与 IPC 门禁

### 目标文件
- 新建：`src-tauri/src/session_log.rs`
- 修改：`src-tauri/src/file_picker.rs`（参数化 `build_filter_wide`/`build_default_ext_wide`；新增独立 **`SAVE_LOG_DIALOG_FLAGS`（不含 `OFN_OVERWRITEPROMPT`，`C-3`）** 与 `pick_session_log_file`，保持既有 `SAVE_DIALOG_FLAGS` 与导出单测不变）
- 修改：`src-tauri/src/lib.rs`（新增 `pub mod session_log;`，注册 9 新 IPC：99 → 108）
- 修改：`src-tauri/src/app_lock.rs`（`APP_LOCK_GATED_COMMANDS` 89 → 98；更新头部注释 `89 项 → 98 项`；将 `static_handler_classification_covers_all_99_commands` 重命名为 **`static_handler_classification_covers_all_108_commands`**，`M-3`）
- 修改：`src-tauri/src/commands.rs`：
  - `AppState` 新增 `pub session_log: Arc<SessionLogService>` 与 `highlight_write_lock: Mutex<()>`（`I-4`）；
  - `spawn_emitter` 增 `session_log: Option<Arc<SessionLogService>>`：`Output` 锁外 `try_enqueue_output`、`Closed` 锁外 spawn `stop_session` 排空；
  - `session_close` 调 `state.session_log.stop_session(id).await`；
  - `lock_vault_and_teardown` 调 `self.session_log.stop_all().await`；
  - 实现 9 个 `#[tauri::command]`：**全部入口 + 异步文件 IO 返回前双 `ensure_unlocked()?`（`I-3`）**；`session_log_list` 先 `create_dir_all` 确保目录存在（`I-2`）；`highlight_rules_save` 在 `highlight_write_lock` 内先重读判错 fail closed（`I-4`）；`highlight_rules_reset` 返回 `backupPath`（`I-5`/`M-1`）；
  - 更新 `static_source_audit_for_gates_upgrades_and_emit_suppression`（断言 `98`、扫描范围纳入新增 `session_log.rs` 等文件、`I-3`）。

### 严格 TDD 步骤（先写失败测试，再实现）
1. `src-tauri/src/session_log.rs` 单测：
   - plain/raw 开启 → 跨 chunk `'服'` + ANSI 写入 → `stop_session().await` **确认返回时写任务已退出、文件已 `flush`+`sync_all`+关句柄**（Windows 上立即 `remove_file` 成功证明句柄已释放，`C-4`）；
   - 注入小配额触发 `stopped_cap_reached`，校验文件含 `CAP_NOTICE_PLAIN` 且字节数 `<= max_bytes`、无半截 UTF-8（`C-2`）；
   - 模拟 `mpsc(256)` 溢满触发 **`stop_once` 一次性转移**（只发 1 次 `session-log://status`、`error: "backpressure_overflow"`、**立即移出活跃 map 后可立刻重新开启新日志不会卡在 `already_active`**，`C-4`）；
   - `list` 自动创建空目录、跳过 symlink/reparse；`delete` 拒穿越/ADS/保留名/活跃文件、删已停文件成功；
   - `locked_flag == true` 时后台仍续写（`lock_vault_on_lock: false`）且 **0 事件发射**；
   - `stop_all().await` 排空并关闭多个并发会话日志；
   - `highlight_rules_save` 在磁盘为损坏/未来版本时即使前端传新规则仍被拒绝且原字节不变（`I-4`）；
   - `highlight_rules_reset` 对 `Missing` 返回 `backupPath: None`，对损坏返回 `Some(backup_path)`（`I-5`/`M-1`）；
   - `file_picker` 单测：`SAVE_LOG_DIALOG_FLAGS & OFN_OVERWRITEPROMPT == 0` 且既有 `SAVE_DIALOG_FLAGS` 不变（`C-3`）。
2. 实现并接线；验证 `static_handler_classification_covers_all_108_commands` 与 `static_source_audit` 全绿。

### 验证命令
```powershell
cargo test -p tktermial
```

---

## Task 3：`ui` 前端模块与设置页「终端增强」

### 目标文件
- 新建：`ui/src/features/terminal/shellIntegration.ts`（`OSC 133` 解析 + **alt buffer 守卫** + 200 块环缓冲 + 密码摘要脱敏 + 4 只读片段）
- 新建：`ui/src/features/terminal/highlightRenderer.ts`（合并 `**` + 分段字面量 `O(N+M)` + `MAX_OPS_PER_FRAME` + **`IBufferLine.getCell(col)` 列宽映射** + **alt buffer 守卫** + §5.3 冻结 12 组 `#RRGGBB` 混色公式）
- 新建：`ui/src/features/terminal/sessionLog.ts`（9 个新 IPC 封装 + `session-log://status` 监听）
- 新建：`ui/src/features/terminal/highlightStore.ts`（zustand 缓存 + 损坏态 + `backupPath`）
- 新建：`ui/src/features/terminal/CommandBlocksPopover.tsx`（弹出层，跳转/`sensitive: true` 复制；**打开态 `Ctrl+Shift+ArrowUp/Down` 同样跳块并保持/回焦终端，`M-4`**）
- 新建：`ui/src/features/settings/TerminalEnhanceSection.tsx`（集成片段、日志「在资源管理器中显示日志目录」+ 列表删除、高亮规则 CRUD + 损坏重置显示 `backupPath` 与「在资源管理器中显示」按钮、`I-2`/`I-5`）
- 修改：`ui/src/features/terminal/TerminalView.tsx`、`ui/src/features/settings/SettingsDialog.tsx`、`ui/src/i18n/zh-CN.json`、`ui/src/styles/components.css`

### 严格 TDD 步骤（先写 Vitest 用例再实现）
1. `shellIntegration.test.ts`：`A/B/C/D` 状态机、**alt buffer 跳过不注册 marker**（`C-5`）、200 块淘汰 `marker.dispose()`、密码提示脱敏、`clear()` 释放、4 只读片段。
2. `highlightRenderer.test.ts`：
   - 分段字面量匹配 + 连续 `**` 规范化 + **64 条 `*a*a*a*a*b` × 200 行 × 500 `'a'` 性能预算测试**（`C-6`）；
   - **宽字符/emoji `getCell(col)` 映射测试**：如 `"中文ERROR测试"` 与 `"🚀WARN"` 返回精确 `x`/`width`（非 JS string 下标！`C-5`）；
   - **alt buffer 守卫测试**：切 `alternate` 清空装饰，回 `normal` 恢复（`C-5`）；
   - **§5.3 全部 12 组 `#RRGGBB` 配对 WCAG 2.1 ≥4.5:1 自动化校验**（`I-1`）。
3. `CommandBlocksPopover.test.tsx`：列表/跳转/`{ sensitive: true }` 复制/`Esc`/锁屏关闭、**打开态 `Ctrl+Shift+ArrowUp/Down` 跳块并回焦（`M-4`）**。
4. `TerminalEnhanceSection.test.tsx`：片段切换复制、日志目录打开前调 `session_log_list` 确保存在 + 「在资源管理器中显示日志目录」文案、删除二次确认、高亮 CRUD、损坏横幅重置后显示备份文件名与「在资源管理器中显示」按钮。
5. `TerminalView.test.tsx` 增量用例：快捷键不写 PTY、右键日志菜单、无增强零额外高度、锁屏清空、主题切换刷新 `#RRGGBB`。

### 验证命令
```powershell
cd ui; npm test; npm run build; npm run lint
```

---

## Task 4：全量固定门禁、隔离真机验收（`SH-W1..SH-W8`）与收口

### 4.1 固定门禁与零依赖核查
```powershell
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cd ui; npm test; npx tsc -b; npm run lint; npm run build
git diff -- core/Cargo.toml src-tauri/Cargo.toml Cargo.lock ui/package.json ui/package-lock.json
```
最后一条 `git diff` 必须**输出为空**。

### 4.2 隔离真机验收矩阵（`com.tktermial.app.acceptb6`）

| 编号 | 验收场景 | 通过标准 |
|---|---|---|
| **SH-W1** | 被动 `OSC 133` 命令块与 alt buffer | loopback SSH 发 `echo ok`（`D;0`）、`false`（`D;1`）与进入 alt buffer 序列；状态条与退出码正确，alt buffer 不产生幽灵块 |
| **SH-W2** | 命令块跳转、列表、弹出态快捷键与敏感复制 | `Ctrl+Shift+ArrowUp/Down` 在关闭与打开弹出层两种状态下均可跳转 marker；复制后锁屏验证 60s 剪贴板清理 |
| **SH-W3** | 会话日志默认关闭 & 开启 & 流式剥离 | 默认无句柄；开启 plain 日志后发送分块 `'服'` + CSI/OSC/DCS/APC；停止后读磁盘文件无转义且中文完整无乱码、句柄已释放 |
| **SH-W4** | 日志目录定位/50 MiB 配额/删除/已存在拒覆盖 | 首次未开日志点击「在资源管理器中显示日志目录」无 `not-found`；拒覆盖已有文件（返回 `already_exists`）；满额无半截 UTF-8；活跃文件拒删、停止后可删 |
| **SH-W5** | 高亮规则 + 中文/emoji 对齐 + 暗/浅主题截图 | 添加 `ERROR`（`danger`）与 `WARN*`（`warning`），打印含中文前缀与 emoji 行；暗/浅双主题截图验证 WebGL 高亮列对齐精准、对比度可读、不遮挡选区 |
| **SH-W6** | M3 B4 应用锁联动 | `Ctrl+Shift+L` 锁屏：命令块清空、弹出层关闭；9 新 IPC 均返回 `app_locked`；`lock_vault_on_lock: false` 后台续写且零事件泄漏；`true` 干净 `await` 关句柄 |
| **SH-W7** | `1024×680` 窄窗与 10k 行高速输出 | 无裁切/无横向滚动；输出 10,000 行终端不卡死、高亮受步数预算保护不阻塞输入 |
| **SH-W8** | 损坏 `highlight_rules.json` fail closed 与重置定位 | 写入非法 JSON 及 `schema_version: 99` 重启：正常启动、原字节不变、拒绝直接保存；点「备份并重置」生成 `.bak-corrupt-*`，UI 显示备份名并可「在资源管理器中显示」 |

### 4.3 同步承诺与收口文档
1. 更新 [2026-11-24-sync-and-android-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-11-24-sync-and-android-design.md) §2 / §4.2（永久排除终端输出/scrollback/命令块/会话日志；高亮规则 v1 纯本地）。
2. 更新 [2026-11-28-m3-roadmap.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-28-m3-roadmap.md) B6 状态。
3. 撰写 `docs/plans/2026-12-22-m3-b6-report.md` 归档门禁输出与 `SH-W1..SH-W8` 证据截图。
