# M3 B7（M3b-4）：会话恢复（Session Restore）实施计划

- 日期：2026-12-25（**Rev.2**：已闭环独立评审全部 `C-1..C-3`、`I-1..I-8`、`M-1..M-4` 及卸载/残余 `.tmp`）
- 设计依据：[2026-12-25-m3-b7-session-restore-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-12-25-m3-b7-session-restore-design.md)
- 路线索引：[2026-11-28-m3-roadmap.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-28-m3-roadmap.md)
- 执行铁律：**严格 TDD（先写失败测试 → 最小实现转绿 → 重构）**；**零新增第三方依赖**（`core/Cargo.toml`、`src-tauri/Cargo.toml`、`Cargo.lock`、`ui/package.json` 零修改）；每任务完成独立评审后再进下一任务。

---

## 任务总览

| 任务 | 层级 | 交付范围 | 关键验收 |
|---|---|---|---|
| **Task 1** | `core` | `core/src/session_restore.rs`（白名单 `sanitize_restore_ansi` 64B/16 参数、`config.json` 损坏备份重置、`snapshots/<uuid>.json` 严格校验/头部裁剪/`(ts, id)` 全序 FIFO、`skipped_corrupt_count`、`fs_guard` + `write_atomic`）+ `core/src/lib.rs` | `cargo test -p core` 全绿；共用对抗向量全通过、`'服'` `0x9C` 保留、37B 合法 RGB+修饰 SGR 保留、关闭/损坏态仍可删/清 |
| **Task 2** | `src-tauri` | `src-tauri/src/session_restore.rs`（**7 IPC** + 写串行 `Mutex` + 双 `ensure_unlocked()`）+ `app_lock.rs`（**`10/105/115`**）+ `lib.rs` + `commands.rs`（静态审计增强为完整函数体双 `ensure_unlocked()` 校验） | `cargo test -p tktermial` 全绿；`static_handler_classification_covers_all_115_commands` 与增强版 `static_source_audit` 全绿 |
| **Task 3** | `ui` | `terminalSerializer.ts`（`!== 0`、64B/16 参数、共用对抗向量）+ `sessionRestoreStore.ts`（`peekPending`/`consumePending`、双锁守卫、零 `localStorage`）+ `sessionRestore/api.ts` + `ShellIntegrationController.setReplaying` + `TerminalView.tsx`（`paneId`+`bookmarkId`、`clearedByUserRef`、回放早于 `attachInput`/`attach`）+ `SplitPane.tsx` + `App.tsx`（关 pane/锁屏/`ask`&`exit` 关窗 flush）+ `CommandBlocksBar.tsx`（`restoredNotice !== null`）+ `TerminalEnhanceSection.tsx`（常驻目录定位、损坏重置、隐私退出说明）+ `zh-CN.json` + `components.css` | `npm test` / `tsc -b` / `oxlint` / `vite build` 全绿；含 `<StrictMode>` 双挂载回归测试 |
| **Task 4** | 门禁与真机 | 全量固定门禁 + 零依赖 diff + **更新 `docs/specs/2026-11-24-sync-and-android-design.md` §4.2（`I-6`）** + 隔离真机 `com.tktermial.app.acceptb7`（`SR-W1..SR-W8`）+ 撰写 `docs/plans/2026-12-25-m3-b7-report.md` | 门禁全绿 + 同步文档已更新 + `SR-W1..SR-W8` 真实窗口证据齐全 |

---

## Task 1：`core` 核心模型、白名单清洗与安全磁盘存储

### 目标文件
- 新建：`core/src/session_restore.rs`
- 修改：`core/src/lib.rs`（导出 `pub mod session_restore;`）

### 严格 TDD 步骤

#### 1.1 常量与数据结构
- `SESSION_RESTORE_DIR_NAME = "session-restore"`、`SESSION_RESTORE_SNAPSHOTS_DIR_NAME = "snapshots"`、`SESSION_RESTORE_CONFIG_FILE_NAME = "config.json"`
- `SESSION_RESTORE_SCHEMA_VERSION = 1`
- `MAX_RESTORE_CONFIG_BYTES = 4 * 1024`
- `MAX_RESTORE_RAW_CONTENT_BYTES = 576 * 1024`（原始输入硬上限，超限拒 `PayloadTooLarge`，`I-4`）
- `MAX_RESTORE_CONTENT_BYTES = 512 * 1024`（清洗后上限，超限头部裁截置 `truncated = true`，`I-4`）
- `MAX_RESTORE_SNAPSHOT_FILE_BYTES = 576 * 1024`
- `MAX_RESTORE_LINES = 2000`
- `MAX_RESTORE_SNAPSHOTS = 10`
- `MAX_RESTORE_LABEL_CHARS = 48`
- `MAX_SGR_PARAM_BYTES = 64`、`MAX_SGR_PARAMS = 16`（`I-3`）
- 结构体均 `#[serde(deny_unknown_fields)]`：
  - `SessionRestoreConfigFile { schema_version: u32, persist_enabled: bool }`
  - `SessionRestoreKind { Ssh, Local }`（`#[serde(rename_all = "snake_case")]`）
  - `SessionRestoreSnapshotFile`（`schema_version`, `id`, `kind`, `bookmark_id: Option<String>`, `label`, `cols`, `rows`, `scroll_offset_from_bottom`, `line_count`, `truncated`, `saved_at_unix_ms`, `content_ansi`）
  - `SessionRestoreMeta`（不含 `content_ansi`）
  - `SessionRestoreListResult { snapshots: Vec<SessionRestoreMeta>, skipped_corrupt_count: u32 }`（`I-4`）
  - `ConfigLoadState { Ok, Missing, Corrupt, UnsupportedVersion, Io }`
  - `SessionRestoreCoreError`（固定短语零回显：`Disabled` / `InvalidId` / `InvalidPayload` / `PayloadTooLarge` / `ConfigCorrupt` / `NotFound` / `Corrupt` / `ReparsePoint` / `Io`）

#### 1.2 白名单 `sanitize_restore_ansi(raw: &str) -> String`（`I-3`、`M-4`）
- 放行：
  - 可读 Unicode 字符（完整保留 `'服'` `[0xE6, 0x9C, 0x8D]`，不把孤立 `0x9C` 误作 C1 ST）；
  - `\r\n`（单独 `\n` 归一化为 `\r\n`，单独 `\r` 丢弃）；
  - 安全视觉 SGR `ESC [ <params> m`：**`<params>` 仅含 `[0-9;]`，字节长度 `<= 64` 且 `;` 分隔参数数 `<= 16`**，子指令校验属于安全视觉集合（含 `38;5;N`、`48;5;N`、`38;2;R;G;B`、`48;2;R;G;B`）。
- 完整吞并并剥离：
  - `ESC[6n`/`5n`/`c`/`>c`/`=c`/`?u`/`2J`/`H`/`?1049h`、`ESC Z`；
  - `OSC`（`133`/`52`/`10`/`11`/`12`/`8`，`BEL`/`ESC \`/`U+009C` 终结，上限 `4096B`）；
  - `DCS`/`APC`/`PM`/`SOS`（`ESC \`/`U+009C` 终结，上限 `4096B`，`BEL` 不提前闭合）；
  - 单字符 `ESC`、`Charset`、`BEL`、其余 C0/C1 与 Bidi `\u{202A}..\u{202E}`/`\u{2066}..\u{2069}`/`\u{200E}`/`\u{200F}`。
- `trim_restore_content_head(sanitized: &str, max_lines: usize, max_bytes: usize) -> (String, usize, bool)`（`I-4`）：
  - 先按完整逻辑行（`\r\n` 切分）从头部丢弃超额行；
  - 若单行本身超 `max_bytes`，**手写 MSRV 1.90 兼容 UTF-8 字符边界回退函数**（`while !s.is_char_boundary(idx) { idx += 1; }` 丢弃头部，绝不调用 unstable API！），并置 `truncated = true`。

#### 1.3 安全磁盘操作（复用 `fs_guard` + `write_atomic`）
- `validate_snapshot_uuid(id: &str) -> Result<String, SessionRestoreCoreError>`：仅接受标准 36 字符小写 UUID。
- `validate_kind_and_bookmark(kind: SessionRestoreKind, bookmark_id: Option<&str>) -> Result<Option<String>, SessionRestoreCoreError>`（`C-2`）：
  - `Local` + `Some(_)` → 拒 `InvalidPayload`；
  - `Ssh` + `Some(id)` → 校验合法 UUID；其余放行。
- `load_config(data_dir: &Path) -> (ConfigLoadState, bool)`：逐级 `fs_guard::ensure_no_reparse_ancestors` / `ensure_not_reparse_file`；缺失 `(Missing, false)`；损坏/未知版本/>4 KiB 返回对应错误态 + `false`（原文件不动）。
- `save_config(data_dir: &Path, enabled: bool)`（`C-3`）：**先重读 `load_config`，遇 `Corrupt`/`UnsupportedVersion`/`Io` 拒 `ConfigCorrupt`/`Io`**（绝不静默覆写原损坏文件！）；合法态经 `write_atomic` 写入。
- `reset_config(data_dir: &Path) -> Result<Option<PathBuf>, SessionRestoreCoreError>`（`C-3`）：
  - `Missing` → 直接 `write_atomic` 默认 `persist_enabled: false`，返回 `Ok(None)`；
  - 存在（含 `Corrupt`/`UnsupportedVersion`/`Ok`）→ 调 `fs_guard::backup_and_remove_file_with(..., "corrupt", ...)` 保留 `.bak-corrupt-<unix_ms>[-<n>]`，再 `write_atomic` 默认 `false`，返回 `Ok(Some(backup_path))`。
- `save_snapshot(data_dir: &Path, input)`（`I-4`）：
  - 先重读 `load_config`，非 `persist_enabled == true` 拒 `Disabled`；
  - 校验 `kind` / `bookmark_id`；原始 `content_ansi > 576 KiB` 拒 `PayloadTooLarge`；
  - **后端生成 UUID v4 与 `saved_at_unix_ms`**（忽略前端传入）；
  - `sanitize_restore_ansi` → `trim_restore_content_head`（≤2000 行 / ≤512 KiB，置 `truncated`）；
  - `write_atomic` 写入 `snapshots/<uuid>.json`；
  - `prune_snapshots`：按 **`(saved_at_unix_ms, id)` 升序全序** FIFO 删除超出 `10` 个的最旧合法 `<uuid>.json` 普通文件（跳过 symlink/reparse 与 `*.tmp`）。
- `list_snapshot_metas(data_dir: &Path) -> SessionRestoreListResult`：仅读元数据，跳过 `*.tmp`/reparse/损坏文件并累加 `skipped_corrupt_count`（按 `(saved_at_unix_ms, id)` 降序）。
- `load_snapshot(data_dir: &Path, id: &str)`：校验 UUID、reparse、文件上限 `576 KiB`、`deny_unknown_fields`、**二次执行 `sanitize_restore_ansi`**。
- `delete_snapshot(data_dir: &Path, id: &str)` / `clear_all_snapshots(data_dir: &Path) -> Result<u32, SessionRestoreCoreError>`（`I-5`）：**不检查 `persist_enabled`，在关闭及 `config_corrupt` 状态下均放行**（仍校验 UUID/`fs_guard`）。

#### 1.4 必测单测清单（共用对抗向量 `M-4`）
1. `sanitize_restore_ansi` 对抗向量全通过：
   - 保留 37 字节合法组合 SGR `\x1b[1;3;4;38;2;255;255;255;48;2;255;255;255m`（`I-3`）；
   - 丢弃 `>64` 字节或 `>16` 参数的伪造 SGR；
   - 剥离 `ESC[6n`、`ESC[5n`、`ESC[c`、`ESC[>c`、`ESC[=c`、`ESC[?u`、`ESC Z`、`ESC[2J`、`ESC[H`、`ESC[?1049h`；
   - 剥离 `OSC 133;A`、`OSC 52;c;...`、`OSC 10;?`、`OSC 11;?`、`OSC 12;?`、`OSC 8`、`DCS $q`、`APC`、`PM`、`SOS`；
   - 保留 UTF-8 中文 `'服'`（`[0xE6, 0x9C, 0x8D]`），且 `OSC`/`DCS` 内含 `'服'` 不提前误闭合；
   - 剥离 Bidi `\u{202E}` 与孤立 `\r`；未闭合序列达上限复位不吞正文。
2. `config.json`：`Missing` → `(Missing, false)`；损坏/未知版本下 `save_config` 拒 `ConfigCorrupt` 且原字节不变；`reset_config` 对损坏文件留 `.bak-corrupt-*`（撞名递增 `-1`），对 `Missing` 返回 `None`。
3. `snapshots/`：`local` + `Some(bookmark_id)` 拒 `InvalidPayload`；原始 `>576 KiB` 拒 `PayloadTooLarge`；清洗后 `>512 KiB` / `>2000` 行按头部逻辑行/UTF-8 安全边界裁剪并置 `truncated = true`；同毫秒 12 个快照按 `(saved_at_unix_ms, id)` 全序仅留最新 10 个；损坏快照计入 `skipped_corrupt_count`；`*.tmp` 启动/列举忽略；`persist_enabled == false` 与 `config_corrupt` 下 `delete` / `clear_all` 仍成功。
4. `load_snapshot` 对篡改注入 `\x1b[6n\x1b[c\x1b]52;c;YQ==\x07` 返回时已二次剥离；`fs_guard` 拒 junction/reparse 祖先目录。

### 验证命令
```powershell
cargo test -p core
```

---

## Task 2：`src-tauri` IPC 命令、写串行保护与 M3 B4 门禁

### 目标文件
- 新建：`src-tauri/src/session_restore.rs`（7 个 `#[tauri::command]`）
- 修改：`src-tauri/src/lib.rs`（导出 `pub mod session_restore;`，注册 7 个新 IPC：`108 → 115`）
- 修改：`src-tauri/src/app_lock.rs`（`APP_LOCK_GATED_COMMANDS` `98 → 105`；更新注释；测试重命名为 **`static_handler_classification_covers_all_115_commands`**，`C-3`）
- 修改：`src-tauri/src/commands.rs`：
  - `AppState` 新增 `pub session_restore_lock: Arc<tokio::sync::Mutex<()>>`；
  - 更新 `static_source_audit_for_gates_upgrades_and_emit_suppression`（断言 `len() == 105`，扫描范围纳入 `session_restore.rs`）；
  - **新增函数体级双 `ensure_unlocked()` 静态断言（`I-7`）**：解析 7 个 `session_restore_*` 完整函数体，断言每个函数体内 `ensure_unlocked()` 出现次数 **`>= 2`**（入口 + 异步 I/O 返回前，不依赖旧 600 字符截断）。

### 严格 TDD 步骤
1. 写失败单测：
   - **运行期双锁测试（`I-7`）**：锁定态调用全部 7 个 `session_restore_*` 返回 `app_locked`；模拟“入口解锁 → 异步 I/O 期间置锁”场景，返回前二次 `ensure_unlocked()` 拦截并返回 `app_locked`；
   - `session_restore_set_enabled` 遇损坏配置返回 `config_corrupt`；`session_restore_reset_config` 返回 `backupPath`；
   - `session_restore_save` 并发触发串行化不撞名且总数为 10；`persist_enabled == false` 返回 `disabled`；
   - `session_restore_delete` / `session_restore_clear_all` 在关闭与损坏态仍放行（`I-5`）；
   - `session_restore_get_config` 返回 `dirPath`、`skippedCorruptCount` 且零 `contentAnsi`；
   - `static_handler_classification_covers_all_115_commands` 与增强版 `static_source_audit` 全通过。
2. 最小实现转绿。

### 验证命令
```powershell
cargo test -p tktermial
```

---

## Task 3：`ui` 纯 TS 序列化器、状态 store、重连回放与设置 UI

### 目标文件
- 新建：`ui/src/features/terminal/terminalSerializer.ts`（`serializeNormalBuffer` 用 `!== 0` 转 9 个 `number` 样式标志 `M-1`；`sanitizeRestoreAnsi` 64B/16 参数 `I-3`；`RESTORE_SEPARATOR_LINE`；空白判定 `I-8`）
- 新建：`ui/src/features/sessionRestore/api.ts`（7 个 IPC 薄封装 + 错误码映射 + `isAppLockedError` 透传）
- 新建：`ui/src/features/sessionRestore/sessionRestoreStore.ts`（纯内存 `pendingByPaneId` LRU≤20；**`peekPending` / `consumePending` 分离 `C-1`**；**`savePending` 入口检查 `!locked` `I-1`**；`clearOnLock()`；**零 `localStorage`**）
- 修改：`ui/src/features/terminal/shellIntegration.ts`（新增 `setReplaying(flag: boolean)`，`handleOsc133` 入口守卫）
- 修改：`ui/src/features/terminal/TerminalView.tsx`：
  - 新增可选 props `paneId?: string`、`bookmarkId?: string | null`（`C-2`）；
  - 新增 `clearedByUserRef`（用户点「清空输出」或恢复栏「清空」时置位，跳过后续 `savePending`/cleanup 写回，`I-8`）；
  - 捕获时机：`onClosed`、`onUserDisconnect`、独立 `handleReconnect`、`cleanup`（严守：`!locked && !clearedByUserRef.current && 非空内容` → capture → 最后 `term.dispose()`，`I-1`、`I-8`）；
  - 回放时机：挂载调 **`peekPending(paneId)`** → `shellCtrl?.setReplaying(true)` → `term.write(sanitizeRestoreAnsi(content) + separator, cb)`（带 `2000ms` 超时兜底）→ **仅在 `!disposed && !locked` 时调 `consumePending(paneId)`（`C-1`）** → 恢复 `viewportY` → `shellCtrl?.setReplaying(false)` → 再 `bound.attachInput(term)` 与 `bound.attach()`；
  - 断线横幅新增「清空输出」；右键菜单按条件提供「保存恢复快照」/「恢复上次快照」；
  - 注册活跃快照 getter 供 `ask`/`exit` 关窗尽力 flush（`I-2`）。
- 修改：`ui/src/features/terminal/CommandBlocksBar.tsx`：新增 `restoredNotice` / `onClearRestored` / `onDismissRestored`；**L83 `visible` 守卫加入 `restoredNotice !== null`（`M-3`）**。
- 修改：`ui/src/features/tabs/SplitPane.tsx`：L148-180 向 `<TerminalView>` 透传 **`paneId={pane.id}`** 与 **`bookmarkId={pane.bookmarkId}`（`C-2`）**。
- 修改：`ui/src/App.tsx`：
  - `handleClosePane` / `handleCloseTab` 调 `useSessionRestoreStore.getState().clearPane(paneId)`；
  - `appLocked && !wasLocked`（L3159-3170）调 `useSessionRestoreStore.getState().clearOnLock()`（职责与后端 `commands.rs:908-935` 分离，`M-2`）；
  - `onCloseRequested`（L402）在 `closeMode === 'exit'` 下经防重入标志 `exitFlushingRef` 先 `event.preventDefault()` → 尽力 flush（`1500ms` 超时）→ `destroyWindow()`；`handleCloseAskExit`（L460）同样先尽力 flush（`1500ms` 超时）→ `destroyWindow()`（`I-2`）。
- 修改：`ui/src/features/settings/TerminalEnhanceSection.tsx`：追加第 4 块「会话恢复」（默认关开关 + 诚实明文/退出边界/卸载保留提示 + **常驻「在资源管理器中显示目录」按钮与恢复指引 `C-3`** + `configCorrupt` 横幅与 `ConfirmDialog`「备份并重置配置」+ `skippedCorruptCount` 提示 + 快照列表「恢复/删除」+ `ConfirmDialog`「清除全部恢复快照」）。
- 修改：`ui/src/i18n/zh-CN.json`：新增 `sessionRestore.*`（术语严格「主机」）。
- 修改：`ui/src/styles/components.css`：复用 `tokens.css`（零硬编码色值）。

### 严格 TDD 单测清单（先红后绿）
1. `terminalSerializer.test.ts`：
   - 仅读 `buffer.normal`（`active === alternate` 时仍序列化 `normal`）；
   - 9 个样式方法以 mock 返回 **`0`/`1` 数字** 验证 `!== 0` 转换（`M-1`）；保留 default/256/RGB 颜色与末尾 `ESC[0m`；
   - CJK 全角 2 列（跳过 `width === 0`）、`isWrapped` 软折行无多余 `\r\n`、全空白 buffer 返回 `null`（`I-8`）、尾空行裁剪、`scrollOffsetFromBottom`；
   - 超 `2000` 行 / `512 KiB` 置 `truncated: true` 不切断转义；
   - **与 Rust 共用的全部对抗向量（`M-4`）**：含 `'服'` `0x9C`、37B 合法 RGB+修饰 SGR（`I-3`）、`>64B`/>16 参数丢弃、`ESC[6n/5n/c/>c/=c/?u/Z/2J/H/?1049h`、`OSC 133/52/10/11/12/8`、`DCS`/`APC`/`PM`/`SOS`、Bidi `\u{202E}`、未闭合序列。
2. `sessionRestoreStore.test.ts`：
   - `peekPending` 不删、`consumePending` 才删（`C-1`）；LRU 20；
   - 锁屏态 `savePending` 为 no-op（`I-1`）；`clearPane` / `clearOnLock()` 完全清空；
   - 零触碰 `localStorage` / `sessionStorage`。
3. `TerminalView.restore.test.tsx`：
   - **`<StrictMode>` 双挂载回归测试（`C-1`）**：双挂载后历史完整恢复且不丢失、仅消费一次；
   - 严格调用顺序断言：`term.write(snapshot)` + 回调 **早于 `bound.attachInput(term)` 与 `bound.attach()`**；
   - 注入 `ESC[6n` 与 `OSC 133;A`：`session_write` 0 次调用、命令块数仍为 0；
   - `clearedByUserRef`（`I-8`）：点击「清空输出」或恢复栏「清空」后卸载不重新写回 `savePending`；
   - `viewportY` 恢复与 `2000ms` 超时兜底；
   - 锁屏期间 cleanup 不写回 `savePending`（`I-1`）。
4. `CommandBlocksBar.test.tsx` 增补：无命令块、无日志、仅 `restoredNotice !== null` 时正常渲染（`M-3`）。
5. `TerminalEnhanceSection.restore.test.tsx`：默认关闭与诚实提示（含 `exit_from_tray`/强杀/关机/崩溃与卸载保留说明）；常驻「在资源管理器中显示目录」；损坏态「备份并重置配置」（`ConfirmDialog` + 展示 `backupPath`）；`skippedCorruptCount` 提示；关闭/损坏态仍可点「清除全部恢复快照」（`ConfirmDialog`）。

### 验证命令
```powershell
Set-Location ui; npm test; npx tsc -b; npm run lint; npm run build
```

---

## Task 4：全量门禁、零依赖核验、同步文档更新与隔离真机验收（`SR-W1..SR-W8`）

### 4.1 固定门禁与零依赖 diff
```powershell
cargo test -p core
cargo test -p tktermial
Set-Location ui; npm test; npx tsc -b; npm run lint; npm run build
git diff --stat -- core/Cargo.toml src-tauri/Cargo.toml Cargo.lock ui/package.json ui/package-lock.json
```
（确认 5 个依赖 manifest 文件 **0 行改动**。）

### 4.2 同步排除文档显式落盘（`I-6`）
- 更新 [2026-11-24-sync-and-android-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-11-24-sync-and-android-design.md) §4.2：明文点名 **`session-restore/`（含 `config.json` 与 `snapshots/*.json`）永久排除跨端同步、快照导出与导入导出**。

### 4.3 隔离真机验收矩阵（`com.tktermial.app.acceptb7`）

| 用例 | 场景与步骤 | 预期通过条件 |
|---|---|---|
| **SR-W1** | **断线重连纯内存恢复（真实卸载/重挂载 + 组合 SGR + 中文折行）**：输出 37B 组合 RGB+修饰 SGR、中文全角与折行长行；断线重连 | 旧输出完整保留（颜色/中文/折行正确），分隔线清晰，顶部「已恢复历史 · 清空」可用；清空后再重连不再出现旧历史（`I-8`） |
| **SR-W2** | **滚动位置 `viewportY` 保持**：输出 >200 行后上滚停在中部，断开并重连 | 重连后视口停留在对应相对历史位置；贴底时保持贴底 |
| **SR-W3** | **alt buffer（vim/less/tmux）保护**：打开全屏 `less`/`vim` 后断线重连 | 恢复底层 `normal buffer` shell 历史，绝无全屏 TUI 残影 |
| **SR-W4** | **安全零反写 PTY / 零日志 / 零假命令块**：开启会话日志与 `OSC 133`，重连及恢复含 `ESC[6n`/`ESC[c`/`OSC 133;A`/`OSC 52` 的篡改磁盘快照 | 远端 PTY 收到 **0 字节**查询应答；剪贴板未被篡改；会话日志无重复历史；无假命令块 |
| **SR-W5** | **opt-in 跨重启恢复与关窗 flush**：全新启动确认无快照文件；开启开关 → 手动「保存恢复快照」或常规「退出」关窗 → 重开点击恢复 | 关闭态零落盘；JSON 仅含 `bookmark_id`/`label`（零地址/口令/密钥）；重启后仅手动点击才回放；UI 诚实说明 `exit_from_tray`/强杀/崩溃不自动保存 |
| **SR-W6** | **配额淘汰 + 损坏重置 + 目录定位 + 一键清除**：保存 12 个快照；制造损坏 `config.json` 与 1 个损坏快照；测试目录定位、`set_enabled` 被拒、`reset_config` 留 `.bak-corrupt-*`；最后点「清除全部恢复快照」 | `snapshots/` 按 `(ts, id)` 全序仅留最新 10 个；损坏快照计入提示；「在资源管理器中显示目录」可用；关闭/损坏态仍可通过 `ConfirmDialog` 清空；`localStorage` 零终端输出 |
| **SR-W7** | **应用锁联动（M3 B4）**：启用应用锁后锁屏 | 锁屏立即清空内存快照与 UI 列表且无 teardown 写回；锁定态调用全部 7 个 `session_restore_*` 均返回 `app_locked`；解锁无残留 |
| **SR-W8** | **双主题 + 1024×680 视觉检查**：切换暗/浅主题，检查「终端增强 → 会话恢复」、分隔线、断线横幅与顶部恢复提示条 | 100% `tokens.css`、对比度清晰、无溢出截断、术语统一「主机」 |

### 4.4 报告收口
- 产出 `docs/plans/2026-12-25-m3-b7-report.md`，记录门禁输出、真机截图证据路径、零依赖 diff、同步文档更新 diff 与残余限制。
