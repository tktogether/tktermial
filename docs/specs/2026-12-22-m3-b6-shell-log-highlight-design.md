# M3 B6（M3b-3）：Shell 集成 / 命令块 / 会话日志 / 自定义高亮规则 细化设计文档

- 日期：2026-12-22（**Rev.2**：已闭环独立双门禁评审全部 **6 项 Critical `C-1..C-6`、5 项 Important `I-1..I-5`、4 项 Minor `M-1..M-4`** 及 `.tmp` 启动残留说明）
- 状态：已闭环评审意见，待 scoped re-review / 可进严格 TDD 实施
- 批次定位：M3 **B6（M3b-3：Shell 集成 / 命令块 / 会话日志 / 自定义高亮规则）** — 见 [2026-11-28-m3-roadmap.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-28-m3-roadmap.md)、[2026-11-24-m3-m4-scope-review.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-24-m3-m4-scope-review.md)
- 实施计划：[2026-12-22-m3-b6-shell-log-highlight.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b6-shell-log-highlight.md)
- 约束声明：本文档仅做设计与计划冻结，不修改任何 `core/`、`src-tauri/`、`ui/` 源码，不执行 git 提交/暂存；**零新增第三方依赖**（`core/Cargo.toml`、`src-tauri/Cargo.toml`、`Cargo.lock`、`ui/package.json` 零修改）。

---

## 0. 关键架构决策（`D-SH-1..D-SH-6`）

| 编号 | 决策主题 | 最终方案 | 核心理由 |
|---|---|---|---|
| **D-SH-1** | 零新增依赖与真线性高亮匹配 | **`Cargo.toml` / `Cargo.lock` / `ui/package.json` 零修改**。高亮规则采用 **`literal` + 受限安全 `wildcard`**（仅 `*`/`?` 及 `\*`/`\?`/`\\` 转义；保存时合并连续 `**` → `*`）；子串检索采用**按 `*` 分段字面量锚点 greedy/first-match 切分 + 单帧总操作步数预算 `MAX_OPS_PER_FRAME`**（绝不在每个起始位重跑 `O(N·M)` 退化为 `O(N²·M)`，`C-6`）。 | `core/Cargo.toml` 与 `src-tauri/Cargo.toml` 均未声明 `regex`（`Cargo.lock` 中 `regex 1.13.2` 为传递依赖）。本方案保持零 manifest 改动、Rust/TS 100% 同构、彻底免疫 ReDoS 与多通配退化。 |
| **D-SH-2** | Shell 集成方式（被动 `OSC 133`） | **默认零侵入**：绝不自动修改远端启动文件。在 `TerminalView.tsx` 挂载 `term.parser.registerOscHandler(133, ...)`（**守卫 `term.buffer.active.type === 'normal'`**，`C-5`）被动识别 `A`/`B`/`C`/`D;<exitCode>`；设置页「终端增强」仅提供 bash/zsh/fish/PowerShell 只读可复制片段。 | 无 `OSC 133` 时零报错零损耗；alt buffer（vim/tmux/less）下不污染命令块与 marker。 |
| **D-SH-3** | 命令块存储、UI 与快捷键 | **纯内存环缓冲**（单会话上限 **200 块**，永不落盘、永不同步、锁屏/断连/关闭即清），不保存输出全文进 DOM。按需渲染 `28px` 状态条；复制命令走 `writeClipboardText(cmd, { sensitive: true })`。块跳转快捷键冻结为 **`Ctrl+Shift+ArrowUp` / `Ctrl+Shift+ArrowDown`**（弹出层打开期间按该键同样跳块并保持/回焦终端，`M-4`）。 | `ui/src/` 检索 `Ctrl+Shift+ArrowUp/Down` **0 命中**，不冲突 `Ctrl+Shift+P/U/L/M/F/C/V/Tab`，不破坏 vim/tmux/bash；`sensitive: true` 对齐 60s 锁屏剪贴板清理。 |
| **D-SH-4** | 会话日志旁路写入与原子停机 | **默认关闭，用户显式开启**。`src-tauri/src/session_log.rs`（`SessionLogService`）托管文件句柄，**零前端逐行 IPC 写文件**。`spawn_emitter` 在 **`emit_gate.lock().await` 之外**经有界 `mpsc(256)` **`try_send`** 旁路投递；默认格式 `.log`（完整 `StreamingAnsiStripper` 剥离且保 `'服'` 等 `0x9C` 续字节，`C-1`），可选 `.raw.log`。单文件配额 **50 MiB**（UTF-8 边界回退 + 预留尾行，`C-2`）。停止/断连/锁库通过 **`drop(tx)` + `await JoinHandle`** 确保排空 `finish()` + `flush()` + `sync_all()` + 关句柄，错误/溢出经 **`AtomicBool::compare_exchange`** 一次性转移并立即释放 map 占位（`C-4`）。 | 绝不阻塞 PTY 读取、绝不在 `emit_gate` 锁内 I/O（零锁序死锁）；杜绝句柄未关、静默丢字节与 `already_active` 永久卡死。 |
| **D-SH-5** | 锁屏期间（`lock_vault_on_lock: false`）日志策略 | 后台会话存活时**日志继续静默落盘**，但：① 全部 9 个新增 IPC 均在 `APP_LOCK_GATED_COMMANDS` 内强制拒绝（异步文件 IO 入口+返回前双 `ensure_unlocked()?`，`I-3`）；② 锁屏期间**零 `session-log://status` 事件发射**（前置 `locked_flag.load(Ordering::Acquire)`）；③ 前端锁屏清空命令块并关闭弹出层/草稿。`lock_vault_on_lock == true` 时 `lock_vault_and_teardown()` 立即 `stop_all().await`。 | 短时自动锁屏不制造排查日志断档；50 MiB 上限与零 UI/事件泄漏双重兜底。 |
| **D-SH-6** | 自定义高亮渲染、列宽映射与色板契约 | `<app_data_dir>/highlight_rules.json`（`schema_version: 1`、`deny_unknown_fields`、≤64 KiB、≤64 条 × ≤128 字符、损坏/未来版本 fail closed，**服务端写串行 `Mutex` 内重读判错**防绕过覆盖，`I-4`）。渲染复用 xterm 6.0.0 `term.registerDecoration`（`layer: 'bottom'`），**守卫 `alt buffer`**，**经 `IBufferLine.getCell(col)` 构建 `codepointIndex -> cellX` 映射**（处理全角 2 列与 surrogate pair，`C-5`）。6 档语义色板冻结精确 `tokens.css` 混色公式，**全部 12 组对比度 ≥4.72:1**（`I-1`）。 | 杜绝 JS 下标错位、alt buffer 污染与浅色/暗色低对比度不可读。 |

---

## 1. 目标、非目标与已核验代码基线

### 1.1 目标
1. **被动 Shell Integration + 命令块**：在支持 `OSC 133` 的 shell 上无侵入识别命令边界、退出码、耗时与跳转 marker；无 `OSC 133` 或 alt buffer 下零干扰。
2. **受控会话日志**：默认关闭，显式开启时由 Rust 后端旁路落盘，流式剥离全类 ANSI 控制/字符串序列（保 UTF-8 `'服'` 等 `0x9C` 续字节），支持默认目录 `<app_data_dir>/session-logs/` 或 Win32 新建路径选择器，严格 Windows 文件/重解析点安全边界，50 MiB 边界安全停记，原子排空关句柄。
3. **安全自定义高亮规则**：本地 JSON 持久化，真线性分段匹配 + 单帧步数预算，双主题 12 组 ≥4.5:1 语义色板，cell 列宽精确映射，损坏/未知版本 fail closed 并支持带 `backupPath` 的备份重置。
4. **100% 接入 M3 B4 应用锁** 与 **同步排除承诺固化**：9 个新增 IPC 全门禁（入口 + 返回前双 `ensure_unlocked()?`）并通过静态审计；Task 4 更新 [2026-11-24-sync-and-android-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-11-24-sync-and-android-design.md)。

### 1.2 非目标（Expected-but-Missing 明确排除）
- **不做** 自动注入或篡改远端 shell 启动文件。
- **不做** `@xterm/addon-search` 或 `@xterm/addon-serialize`（属 B7）。
- **不做** 高亮规则、命令块、会话日志、终端输出的跨端同步或 M2c 导入导出（高亮规则 v1 纯本地；输出/scrollback/命令块/会话日志**永久排除同步**）。
- **不做** 任意 PCRE/回溯正则；**不做** 命令输出全文缓存进 DOM 或磁盘；**不做** 自动删旧覆盖；**不做** 非 Windows 原生文件选择器。

### 1.3 已核验的依赖与源码基线

| 核查点 | 真实仓库核验结果 | 对本设计的约束 |
|---|---|---|
| [core/Cargo.toml](file:///e:/Projects/TKtermial/core/Cargo.toml) & [src-tauri/Cargo.toml](file:///e:/Projects/TKtermial/src-tauri/Cargo.toml) | **均未声明 `regex`**。`core` 的 `windows-sys` 仅含 `Win32_Foundation`、`Win32_Security_Cryptography`（无 `Win32_Storage_FileSystem`）。 | 零改 `Cargo.toml`；Windows `FILE_ATTRIBUTE_REPARSE_POINT`（`0x0400`）直接用标准库 `std::os::windows::fs::MetadataExt::file_attributes()` 检查（`C-3`）。 |
| `Cargo.lock` | 已存在传递依赖 `regex 1.13.2`（L4527，`regex-automata 0.4.19` L4539，`regex-syntax 0.8.12` L4550）。 | 保持 `Cargo.lock` **零修改**，使用分段字面量线性匹配（`D-SH-1`）。 |
| [ui/package.json](file:///e:/Projects/TKtermial/ui/package.json) | `@xterm/xterm: 6.0.0`、`addon-fit: 0.11.0`、`addon-web-links: 0.12.0`、`addon-webgl: 0.19.0`。 | 零改 `ui/package.json`。 |
| `ui/node_modules/@xterm/xterm/typings/xterm.d.ts` | `registerOscHandler`（L1864）、`registerMarker`（L1147）、`registerDecoration`（L1157）、`scrollToLine`（L1233）。`IDecorationOptions.backgroundColor/foregroundColor`（L584-597）**仅接受 `#RRGGBB`**；`registerDecoration` 标 `(EXPERIMENTAL)`。 | 运行时按 `tokens.css` 解析 `#RRGGBB`（主题切换热更新），`layer: 'bottom'`；真机验证 WebGL + DOM。 |
| [core/src/credentials.rs](file:///e:/Projects/TKtermial/core/src/credentials.rs) | `pub(crate) fn write_atomic(path: &Path, bytes: &[u8])`（L707）复用 `unique_tmp_path`（L691），失败自动清 `.tmp`。 | 共享复用；若进程崩溃遗留 `highlight_rules.json.*.tmp`，启动不读取、仅下次保存生成新唯一临时文件（无自动删野文件副作用）。 |
| [core/src/ssh/two_factor.rs](file:///e:/Projects/TKtermial/core/src/ssh/two_factor.rs) | `sanitize_kbd_text`（L135）已 `pub` 并重导出；`skip_csi`/`skip_osc`/`strip_ansi_sequences` 为私有 `fn`。 | `core/src/session_log.rs` 新建流式状态机 `StreamingAnsiStripper`；单字符串清洗复用 `sanitize_kbd_text`。 |
| [core/src/app_lock.rs](file:///e:/Projects/TKtermial/core/src/app_lock.rs) | L536-599 实现 `symlink_metadata` 检查 + `bak-{tag}-{unix_ms}[-<n>]`（`create_new(true)` + `sync_all`）。 | 抽取共享 helper `core/src/fs_guard.rs`（`ensure_not_reparse_or_non_file`、`backup_and_remove_file_with`），供 `app_lock.rs` 与 `highlight.rs` 复用，消除复制（`I-3`）。 |
| [src-tauri/src/file_picker.rs](file:///e:/Projects/TKtermial/src-tauri/src/file_picker.rs) | 既有 `SAVE_DIALOG_FLAGS`（L509）含 `OFN_OVERWRITEPROMPT`（L784 单测锁定），`build_filter_wide`/`build_default_ext_wide`（L279-289）硬编码 `*.json`。 | 参数化滤镜辅助函数；新增独立 `SAVE_LOG_DIALOG_FLAGS = OFN_NOCHANGEDIR \| OFN_EXPLORER \| OFN_PATHMUSTEXIST`（**不含 `OFN_OVERWRITEPROMPT`**）供 `pick_session_log_file` 使用（`C-3`），保持既有导出对话框行为与测试不变。 |
| [src-tauri/src/local_fs.rs](file:///e:/Projects/TKtermial/src-tauri/src/local_fs.rs) | `reveal_in_file_manager`（L863-883）调用 `explorer.exe /select,<path>`（定位并选中目标，非打开目录内部）。 | UI 按钮文案诚实写为「在资源管理器中显示日志目录」/「在资源管理器中显示」（`I-2`）。 |
| [src-tauri/src/commands.rs](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs) | `AppState`（L635）、`lock_vault_and_teardown`（L892）、`spawn_emitter`（L4525，仅 L4722 调用）、`session_close`（L5008）、`local_reveal_path`（L8053）、`perform_app_lock`（L16305）、`static_source_audit_for_gates_upgrades_and_emit_suppression`（L18687，断言 `89`）。 | `spawn_emitter` 锁外旁路；静态审计扫描范围含新增模块并断言 `98` + 双 `ensure_unlocked()`（`I-3`）。 |
| [src-tauri/src/app_lock.rs](file:///e:/Projects/TKtermial/src-tauri/src/app_lock.rs) & [lib.rs](file:///e:/Projects/TKtermial/src-tauri/src/lib.rs) | `10 / 89 / 99`；`static_handler_classification_covers_all_99_commands`（L1056）。 | 新增 9 项全门禁 IPC → **`10 / 98 / 108`**；测试重命名为 `static_handler_classification_covers_all_108_commands` 并更新头部注释 `89 项 → 98 项`（`M-3`）。 |
| [ui/src/styles/tokens.css](file:///e:/Projects/TKtermial/ui/src/styles/tokens.css) | 暗/浅双主题 key 集合一致；无 `--info` token，已核验全部基础 hex（见 §5.3）。 | 零新增 token；冻结 12 组混色公式与实测对比度 ≥4.72:1（`I-1`）。 |
| [ui/src/features/terminal/clipboard.ts](file:///e:/Projects/TKtermial/ui/src/features/terminal/clipboard.ts) | `writeClipboardText(text, { sensitive?: boolean })`（L53）。 | 复制命令块传入 `{ sensitive: true }`。 |

---

## 2. 模块 A：Shell Integration（被动 `OSC 133` 解析）

### 2.1 解析契约与 `alt buffer` 守卫
在 `ui/src/features/terminal/shellIntegration.ts` 实现纯 TS 控制器 `ShellIntegrationController`，通过 `term.parser.registerOscHandler(133, handler)` 挂载：
- **`alt buffer` 守卫（`C-5`）**：若 `term.buffer.active.type !== 'normal'`（vim / tmux / less / man 等全屏替代缓冲区），handler 仍返回 `true` 消费序列但不创建/修改命令块、不调用 `term.registerMarker()`。
- **识别序列**：
  - `133;A`（可选 `;aid=...`）：Prompt Start；若上一块仍在 `running`，先收尾（`exitCode: null`），记录 `promptMarker = term.registerMarker(0)`。
  - `133;B`：Prompt End / Command Start；进入 `editing`，记录输入起点。
  - `133;C`（可选扩展参数忽略防注入）：Command Executed / Output Start；读取 `B..C` 缓冲区文本清洗截断（并做密码提示脱敏），记录 `startedAt = Date.now()` 与 `outputMarker = term.registerMarker(0)`。
  - `133;D` 或 `133;D;<exitCode>`：Command Finished；仅接受 `-128..=255` 或 `0..=65535` 十进制整数，其余按 `null`；计算 `durationMs = max(0, finishedAt - startedAt)` 并入环缓冲。
- **异常与内存边界**：未知子指令、超长 payload（`> 4096` 字符丢弃，**注意 xterm 内部 parser 默认 10 MB 缓冲风险，见 §8 `I-4`**）、乱序序列一律幂等忽略绝不抛错；无 `OSC 133` 时 `blocks.length === 0`。
- **环缓冲**：单会话上限 **`MAX_COMMAND_BLOCKS = 200`** 块；超限 FIFO 淘汰最旧块并立即 `marker.dispose()`；`clear()` / 卸载 / 重连 / `APP_LOCK_UI_CLOSE_EVENT` 清空全部块并 `dispose()` 全部 marker。绝不存输出全文进命令块或 DOM。

### 2.2 命令摘要清洗与敏感输入诚实边界
- 过滤全部 C0/C1（`0x00..=0x1F`、`0x7F`、`0x80..=0x9F`）、Bidi 覆写与零宽字符，折叠空白并按 **Unicode codepoint** 截断至 `MAX_SUMMARY_CHARS = 256`。
- `C..D` 输出期绝不读取；`B..C` 行内若匹配密码提示守卫（`password:` / `passphrase:` / `密码:` / `口令:` 不区分大小写）置 `summary = ''`、`summaryRedacted = true`。
- 诚实声明：被动 `OSC 133` 无法区分用户主动明文键入的敏感参数（如 `export TOKEN=...`）；命令块纯内存、锁屏即清、复制走 `writeClipboardText(cmd, { sensitive: true })`。

### 2.3 只读可复制的集成片段
设置页「终端增强」提供 **bash / zsh / fish / PowerShell** 四套只读片段与一键复制按钮（非敏感 `{ sensitive: false }`），绝不自动写远端启动文件。

---

## 3. 模块 B：命令块（Command Blocks）UI 与快捷键

### 3.1 轻量状态条与弹出层
- 在 `TerminalView.tsx` 按需渲染 `28px` `.terminal-enhance-bar`（仅 `blocks.length > 0 || logStatus.active || logStatus.error !== null` 时显示，普通会话零额外高度）。
- 左：上一块 / 下一块 / 最近退出码（`0` 用 `--green-text`，非 `0` 用 `--danger-text`，未知用 `--dim-strong`）/ 「命令块 (N)」按钮。
- 右：会话日志状态指示（录制中 `--danger-text` 圆点 + 字节数 + 停止；满额/报错徽章 + 「在资源管理器中显示日志目录」）。
- 终端右键菜单新增「开始会话日志 / 停止会话日志」。
- `.command-blocks-popover`：`role="dialog"`，最大尺寸 `min(420px, calc(100vw - 32px))` × `min(360px, 60vh)`，适配 `1024×680`；展示摘要/脱敏占位、退出码、耗时、「跳转」（`scrollToLine(Math.max(0, marker.line - 1))` 并回焦）、「复制」（`{ sensitive: true }`）；`Esc` 与各类系统/锁屏事件关闭。

### 3.2 快捷键冻结与冲突核验
| 快捷键 | 用途 | 冲突与弹出层语义 |
|---|---|---|
| `Ctrl+Shift+ArrowUp` | 跳转到上一个命令块 | `ui/src/` **0 命中**；保留 `Ctrl+Up`/`Alt+Up`/`Up` 透传 PTY；**`commandBlocksPopover` 打开期间按该键同样跳块并保持/回焦终端（`M-4`）** |
| `Ctrl+Shift+ArrowDown` | 跳转到下一个命令块 | 同上 |

守卫：`e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && !e.isComposing`。

---

## 4. 模块 C：会话日志（Session Logging）

### 4.1 完整流式 ANSI 剥离状态机（`core/src/session_log.rs`，`C-1`）
`StreamingAnsiStripper` 彻底消除冗余状态、覆盖全部常见控制/字符串序列，并严格防 UTF-8 `0x9C` 误判：

| 状态 | 触发条件与转移 | 上限 / 复位策略 |
|---|---|---|
| `Normal` | • `0x1B` → `Esc`<br>• 解码完整 UTF-8 字符：若为 `U+009B` (`0xC2 0x9B`) → `Csi { len: 0 }`；若为 `U+009D` (`0xC2 0x9D`) → `StringSeq { kind: Osc, len: 0, saw_esc: false, saw_c2: false }`；`U+0090` → `Dcs`、`U+009F` → `Apc`、`U+009E` → `Pm`、`U+0098` → `Sos`<br>• 末尾 1..=3 字节为合法未完整 UTF-8 前缀（如 `'服'` `[0xE6, 0x9C]`）→ 暂存 `utf8_pending`<br>• 其余字符原样输出（**`'服'` `[0xE6, 0x9C, 0x8D]` 的 `0x9C` 续字节 100% 保留**） | — |
| `Esc` | • `b'['` → `Csi { len: 0 }`<br>• `b']'` → `StringSeq { kind: Osc, .. }`<br>• `b'P'` → `StringSeq { kind: Dcs, .. }`<br>• `b'_'` → `StringSeq { kind: Apc, .. }`<br>• `b'^'` → `StringSeq { kind: Pm, .. }`<br>• `b'X'` → `StringSeq { kind: Sos, .. }`<br>• `b'(' \| b')' \| b'*' \| b'+'` → `Charset`（吞下后续 1 个字符集指定字节）<br>• 单字符终结符 `b'=' \| b'>' \| b'7' \| b'8' \| b'c' \| b'D' \| b'E' \| b'M' \| b'H' \| b'N' \| b'O' \| b'Z' \| b'\\'` → 直接回 `Normal`<br>• 其余意外字节：丢弃 `ESC`，按当前字节重入 `Normal` 正常处理（避免吞正文） | — |
| `Charset` | 消费 1 字节（ASCII 范围 `0x20..=0x7E`；若非则回 `Normal` 并重处理该字节）→ `Normal` | 1 字节 |
| `Csi { len }` | 消费参数/中间字节 `0x20..=0x3F`，遇终结字节 `0x40..=0x7E` → `Normal`；遇 `0x1B` → `Esc`；遇非 CSI 字节（如直接跟中文）→ 复位 `Normal` 并重处理该字节 | `len >= 64` 强制复位 `Normal` |
| `StringSeq { kind, len, saw_esc, saw_c2 }` | • 若 `saw_esc`：仅当字节为 `b'\\'` 时结束回 `Normal`；若再次为 `0x1B` 维持 `saw_esc = true`；否则清 `saw_esc = false` 并继续<br>• 若 `saw_c2`：仅当字节为 `0x9C`（即完整双字节 UTF-8 C1 ST `0xC2 0x9C`）时结束回 `Normal`；若再次为 `0xC2` 维持 `saw_c2 = true`；否则清 `saw_c2 = false` 并继续<br>• 普通分支：`0x07`（BEL）仅当 `kind == Osc` 结束回 `Normal`；`0x1B` → `saw_esc = true`；`0xC2` → `saw_c2 = true`；**绝不单独匹配 `0x9C`**（因此字符串序列内含 `'服'` `[0xE6, 0x9C, 0x8D]` 绝不提前误闭合！） | `len >= 4096` 强制复位 `Normal`（防恶意未闭合吞噬后续日志 / OOM） |

- `finish()`：若 `utf8_pending` 非空，输出 UTF-8 替换符 `U+FFFD`；若处于未闭合 `Esc`/`Charset`/`Csi`/`StringSeq`，直接丢弃不完整尾序列并回 `Normal`。
- `raw` 模式：完全绕过剥离器，原样写字节流。

### 4.2 50 MiB 配额截断与尾行计数契约（`C-2`）
- `SESSION_LOG_MAX_BYTES = 50 * 1024 * 1024`（52,428,800 字节，支持测试注入小配额）。
- 固定满额提示尾行：
  - `plain` 模式：`CAP_NOTICE_PLAIN = "\r\n[会话日志已达到 50 MiB 上限，已自动停止]\r\n"`（固定字节数 `L_NOTICE`）
  - `raw` 模式：不向原始字节流注入非远端伪造文本（保持 `.raw.log` 纯净字节忠实性），仅在状态 DTO 与 UI 提示满额停记。
- **预留配额语义（严格保证 `bytes_written <= max_bytes`！）**：
  - `plain` 模式下正文配额上限 `body_limit = max_bytes.saturating_sub(L_NOTICE as u64)`；写入前按 **`floor_char_boundary(remaining)` 向下回退到合法 UTF-8 字符边界**，绝不切断 2/3/4 字节中文（如 `'服'` `[0xE6, 0x9C, 0x8D]`）！触发满额时，追加写 `CAP_NOTICE_PLAIN`（若 `max_bytes >= L_NOTICE`，恒满足 `bytes_written <= max_bytes`；测试极小配额 `< L_NOTICE` 时不写尾行并仅置 `stopped_cap_reached`）。
  - `raw` 模式下正文配额 `body_limit = max_bytes`，直接按剩余字节截断写入，恒满足 `bytes_written <= max_bytes`。

### 4.3 Windows 全安全路径与重解析点校验（`C-3`）
- **共享文件/重解析点守卫（`core/src/fs_guard.rs`，`I-3`）**：
  - 检查 `std::fs::symlink_metadata(path)`；
  - 除 `meta.file_type().is_symlink()` 外，Windows 下额外检查 `std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x0400 != 0`（**`FILE_ATTRIBUTE_REPARSE_POINT`**，全面拦截 NTFS junction / 目录联接点 / 挂载点！）。
- **文件名与路径统一黑名单**：
  - 禁止设备前缀 `\\.\`、`\\?\`（含大小写与正斜杠变体）；
  - 禁止 NTFS ADS 备用数据流冒号 `:`（**仅 `custom_path` 盘符如 `C:\` 的第 2 字符允许 `:`**，单段文件名与其余任何位置一律拒绝 `:`）；
  - 禁止控制/Bidi/零宽字符（全部 `0x00..=0x1F`、`0x7F`、`0x80..=0x9F` 及 `is_forbidden_target_char`）；
  - 禁止 Windows 保留设备名（`CON`/`PRN`/`AUX`/`NUL`/`COM1..9`/`LPT1..9`，大小写不敏感且**剥离首个 `.` 后仍命中时同样拒绝**，如 `CON.log`、`nul.raw.log`）：`sanitize_log_label` 自动前置 `log-`，`validate_custom_log_path` 与 `validate_log_delete_file_name` 直接拒绝！
- **`custom_path` 校验**：必须绝对路径、非 `.part`、无上述非法前缀/ADS/保留名、父目录存在且通过 `ensure_not_reparse_dir`（普通目录且非 symlink/junction）、目标不存在（`OpenOptions::new().write(true).create_new(true)`）。
- **`file_picker.rs` 对齐**：`pick_session_log_file` 使用独立 **`SAVE_LOG_DIALOG_FLAGS = OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_PATHMUSTEXIST`（去掉 `OFN_OVERWRITEPROMPT`）**；若用户仍键入已存在文件名，后端 `create_new(true)` 拒覆盖并返回 `already_exists` + 清晰 UI 提示「目标文件已存在，请选择新文件名」。
- **`session_log_delete(file_name)`**：仅接受单段文件名（禁 `/`、`\`、`..`、`:`、保留名、控制/Bidi），拼接 `<app_data_dir>/session-logs/` 后校验非 symlink/reparse 普通文件且非活跃写入中。
- **打开目录兜底（`I-2`）**：`session_log_list`（以及前端点「在资源管理器中显示日志目录」前）先确保 `<app_data_dir>/session-logs/` 经 `create_dir_all` 创建（若路径为 symlink/reparse 则拒绝），避免首次未开日志时调 `local_reveal_path` 报 `not-found`。

### 4.4 后端运行时、原子错误转移与锁序（`C-4`）
- `ActiveLogEntry` 结构（每会话单实例，存于 `Mutex<HashMap<SessionId, ActiveLogEntry>>`，**绝不跨 `.await` 持锁**）：
  - `tx: Option<mpsc::Sender<Vec<u8>>>`（有界容量 **`256`**）
  - `stop_once: Arc<AtomicBool>`（**一次性原子状态转移**：`compare_exchange(false, true, AcqRel, Acquire)`，保证溢出、写盘错误、手动停止、断连、锁库中仅首次触发清理与单次 `session-log://status` 事件！）
  - `done_rx: tokio::sync::watch::Receiver<bool>` / 共享完成句柄 `Arc<tokio::sync::Notify>` + `join: Option<tokio::task::JoinHandle<SessionLogStatusDto>>`
  - `shared_state: Arc<Mutex<SessionLogRuntimeState>>`（仅存字节数、状态、错误码、文件名——纯内存纳秒读写）
- **状态枚举统一命名（消除冲突，`I-3`）**：
  - `SessionLogState`（`#[serde(rename_all = "snake_case")]`）：`idle` | `active` | `stopped` | `stopped_cap_reached` | `stopped_error`
  - `SessionLogErrorCode`（`#[serde(rename_all = "snake_case")]`）：`app_locked` | `already_active` | `invalid_path` | `already_exists` | `not_found` | `in_use` | `reparse_point` | `backpressure_overflow` | `io` | `unavailable`
- **溢出 / 写盘错误一次性转移**：
  1. `try_enqueue_output` 遇 `TrySendError::Full` 或 `Closed` → 尝试 `stop_once.compare_exchange(false, true, ...)`；
  2. 若由本次调用抢到转移权：置状态 `stopped_error` + `error: Some("backpressure_overflow")`，**立即从活跃 map 移除占位释放 `tx`**（写任务感知 `tx` 丢弃后执行 `flush` + 关句柄，**杜绝永久卡死在 `already_active`**），并在 `!locked_flag.load(Ordering::Acquire)` 时发射单次 `session-log://status`。
  3. 写任务内遇 `write`/`flush`/`sync_all` 失败同样走 `stop_once` 一次性转移、释放 map 占位与 `File` 句柄、单次告警。
- **强制 `JoinHandle` 排空（`C-4`）**：
  - `session_log_stop(id)`、`session_close` 与 `lock_vault_and_teardown` `stop_all()`：在同步短锁内 `take()` 条目（移出 map、丢弃 `tx`、取走 `join`），释放锁后 **`await` 写任务完成 `stripper.finish()` + `flush()` + `sync_all()` + 关 `File` 句柄后才返回**！
  - `spawn_emitter` 的 `SessionEvent::Closed` 分支在 **`emit_gate.lock().await` 之外** spawn 异步排空（调用同一 `stop_session(id).await` 入口，与手动 `session_close` 幂等协同；若已被移除等待完成信号或直接返回最终状态，防重复等待/泄漏）。
- **锁屏策略（`D-SH-5`）**：`lock_vault == false` 不调用 `stop_all()`（后台静默续写直至 50 MiB 或断连），但阻断 `session-log://status` 事件与全部 IPC；`lock_vault == true` 时 `lock_vault_and_teardown` 先 `stop_all().await`。

### 4.5 Data-Operation 矩阵

| 资产 | 操作 | 写路径 | 原子性 / 句柄关闭 | 失败处理（零崩溃） | 升级 / 卸载保留 |
|---|---|---|---|---|---|
| 会话日志（默认目录） | 开启 (`session_log_start`) | `<app_data_dir>/session-logs/{name}.log`（或 `.raw.log`） | `create_new(true)` + 检查 `FILE_ATTRIBUTE_REPARSE_POINT` | 权限/重解析点/已存在 → 结构化错误码，不影响会话 | 保留；永不同步 |
| 会话日志（自选路径） | 选路径 + 开启 | Win32 无 `OFN_OVERWRITEPROMPT` 选择器返回绝对路径 | 同上 `create_new(true)`；父目录禁 symlink/junction | 保留名/ADS/设备前缀/已存在/非 Windows → 明确错误 | 保留；不越权删外部文件 |
| 会话日志 | 持续写入 | `spawn_emitter` 锁外 `try_send(256)` → 专有写任务 | `plain` 预留尾行按 UTF-8 边界回退（≤50 MiB） | 满额/溢出/写盘失败 → `stop_once` 转移、移除 map 占位、关句柄并单次告警 | 已写部分保留 |
| 会话日志 | 停止 / 断连 / 锁库 | 移出 map、`drop(tx)`、**`await JoinHandle`** | `finish()` → `flush()` → `sync_all()` → `drop(File)` | `flush` 失败记脱敏 `warn` 并关句柄 | 完整保留 |
| 会话日志 | 列出 / 定位 | 先 `create_dir_all` 确保默认目录存在，跳过 symlink/reparse | 只读 | 无权限返回 `io` | 保留 |
| 会话日志 | 删除 | 仅 `<app_data_dir>/session-logs/` 单段普通文件 | 拒穿越/ADS/保留名/reparse/活跃文件 | `in_use` / `not_found` | `ConfirmDialog` 二次确认 |
| 高亮规则 | 读取 | `<app_data_dir>/highlight_rules.json` | 拒 reparse/symlink、>64 KiB、损坏/未来版本 fail closed，原字节不动 | 返回空规则 + `HighlightLoadState`；崩溃遗留 `*.tmp` 启动不读、下次覆盖新 tmp | 保留；v1 纯本地 |
| 高亮规则 | 保存 | **进程写串行 `Mutex` 内先重读判错** → 校验/合并 `**` → `write_atomic` | 失败自动清 `.tmp`；原损坏文件绝不覆写 | 损坏/未知版本拒绝保存 | 保留 |
| 高亮规则 | 重置 | `Missing` 直接写空 v1（`backupPath: null`）；存在则先 `bak-corrupt-{unix_ms}[-<n>]`（`create_new`+`sync_all`）再 `write_atomic` | 共享 `fs_guard` helper；备份失败绝不改原文件 | 返回 `io` | 返回 `backupPath` 供定位 |

---

## 5. 模块 D：自定义高亮规则（Highlight Rules）

### 5.1 磁盘契约与服务端串行重读保护（`core/src/highlight.rs`）
文件路径：`<app_data_dir>/highlight_rules.json`（v1 纯本地配置）。
- 结构体：`#[serde(deny_unknown_fields)]`，`schema_version == 1`，`HIGHLIGHT_MAX_FILE_BYTES = 64 KiB`，`HIGHLIGHT_MAX_RULES = 64`，`name` ≤64 字符，`pattern` ≤128 字符。
- `pattern` 禁用控制符（`M-2`）：禁止全部 **`0x00..=0x1F`、`0x7F`、`0x80..=0x9F`** 及 `is_forbidden_target_char`（含 Bidi 覆写与零宽字符）；拒绝末尾孤立 `\`。
- 保存规范化（`C-6`）：`wildcard` 模式在校验后将连续未转义 `**` 合并为单个 `*`（保留 `\*` 字面量）。
- **状态枚举统一命名（`I-3`）**：`HighlightLoadState`（`#[serde(rename_all = "snake_case")]`）：`ok` | `missing` | `corrupt` | `unsupported_version` | `io`。
- **服务端写串行重读（`I-4`）**：`highlight_rules_save` 持有进程内 `highlight_write_lock: Mutex<()>`，**先在锁内重新调用 `load_highlight_rules`**；若为 `corrupt` / `unsupported_version` / `io`（含文件是 symlink/reparse 或 >64 KiB），**一律拒绝保存**，绝不信任前端传入状态！
- **`highlight_rules_reset` 行为（`I-5`/`M-1`）**：在 `highlight_write_lock` 内执行；若磁盘文件 `Missing` 则直接 `write_atomic` 空 v1 并返回 `backupPath: null`；否则先经共享 `fs_guard::backup_and_remove_file_with` 流式备份为 `highlight_rules.json.bak-corrupt-{unix_ms}[-<n>]`，再 `write_atomic` 写空 v1 并返回 `backupPath: Some(完整备份路径)`。UI 展示备份文件名并提供「在资源管理器中显示」按钮（复用 `local_reveal_path`）。

### 5.2 真线性分段字面量匹配算法与步数预算（`C-6`）
彻底杜绝“每起始位重跑 `O(N·M)`”导致的 `O(N²·M)` 退化：
1. **无未转义 `*`（含 `literal` 与仅含 `?` 的 `wildcard`）**：
   - 将模式编译为字面量或固定长度 `?` token 序列；`literal` 直接 `indexOf` 推进；固定短 `?` 模式单次扫描（受 `MAX_OPS_PER_FRAME` 保护）。
2. **含 `*` 的 `wildcard` 模式**：
   - 保存时已合并连续 `**` → `*`。
   - 将模式按未转义 `*` 切分为**有序分段 `[seg_0, seg_1, ..., seg_k]`**（剔除空分段，记录首尾是否锚定），对当前行从 `cursor = 0` 起**按顺序单次贪心首次命中**各分段（`seg_i` 在 `line[cursor..]` 找首个匹配位，推进 `cursor = match_end`）：
     - 若任一分段未找到 → 立即返回无命中；
     - 整条规则在单行上为 **严格 `O(N + M)`**（单行最多扫描 `500` 个 codepoint，单规则每行最多返回 `8` 处命中）！
     - 为确保语义直观，整段模式匹配起点为 `seg_0` 命中处、终点为 `seg_k` 结束处（若模式以 `*` 开头/结尾，仅高亮实际命中跨度，避免整行无意义满涂）。
3. **单帧总操作步数预算**：`MAX_OPS_PER_FRAME = 50_000` 步（字符比较计数）；超限立即中止本帧剩余规则扫描（保持已完成装饰，绝不阻塞 UI 线程）。
4. **Unicode Codepoint 对齐**：Rust 与 TS 均按 **Unicode 标量值数组**（TS 用 `Array.from(line)` 或码点迭代，禁止 UTF-16 `.length` 下标混用）推进，保证增补平面 emoji 与中文 100% 同构。

### 5.3 冻结 `tokens.css` 精确混色比例与 12 组实测 WCAG 对比度表（`I-1`）
运行时由 `highlightRenderer.ts` 读取 `getComputedStyle(document.documentElement)` 中的 `tokens.css` 变量按以下比例线性混合输出 `#RRGGBB`（`layer: 'bottom'`）。以下 12 组已按 `tokens.css` 真实 hex 逐项验算，**全部 ≥4.72:1**：

| 主题 | `tone` | 前景 token / hex | 背景公式 / 实算 hex | 实测 WCAG 2.1 对比度 |
|---|---|---|---|---|
| dark | `info` | `--text` `#CBD3CB` | `mix(var(--line) 70%, var(--bg))` `#2C3630` | **8.18:1** |
| dark | `success` | `--green-text` `#63B57F` | `mix(var(--green-text) 14%, var(--bg))` `#213127` | **5.51:1** |
| dark | `warning` | `--warn` `#B98A3C` | `mix(var(--warn) 12%, var(--bg))` `#2A291D` | **4.72:1** |
| dark | `danger` | `--danger-text` `#E07A87` | `mix(var(--danger-text) 14%, var(--bg))` `#322928` | **4.92:1** |
| dark | `accent` | `--on-accent` `#F2F4F1` | `var(--accent-strong)` `#A8481F` | **5.26:1** |
| dark | `muted` | `--dim-strong` `#97A29A` | `var(--cell)` `#242E28` | **5.31:1** |
| light | `info` | `--text` `#1F2924` | `var(--sel)` `#D5DFD3` | **10.94:1** |
| light | `success` | `--green-text` `#1F6B44` | `mix(var(--green-text) 12%, var(--bg))` `#D9E4DC` | **4.96:1** |
| light | `warning` | `--warn` `#7A5A1A` | `mix(var(--warn) 12%, var(--bg))` `#E4E2D7` | **4.89:1** |
| light | `danger` | `--danger-text` `#9C3342` | `mix(var(--danger-text) 10%, var(--bg))` `#E9E1E0` | **5.50:1** |
| light | `accent` | `--on-accent` `#1F2924` | `var(--accent-strong)` `#DA8662` | **5.40:1** |
| light | `muted` | `--dim-strong` `#46513F` | `var(--cell)` `#DFE5DE` | **6.54:1** |

### 5.4 xterm `IBufferLine` cell 列宽映射与 `alt buffer` 守卫（`C-5`）
- 扫描前检查 `term.buffer.active.type === 'normal'`；若切入 `alternate`（vim/tmux/less），立即清除当前所有装饰并返回。
- 对每条可见行 `line = buf.getLine(y)`：
  - 遍历 `col = 0 .. Math.min(line.length, 500)` 调用 `cell = line.getCell(col)`：
    - 若 `cell.getWidth() === 0`（宽字符占位尾列）跳过；
    - 读取 `ch = cell.getChars()`（空字符串视作 `' '`）；将 `ch` 拆分为 Unicode codepoint（`for (const cp of ch)`），为每个 codepoint 记录其对应的起始 `cellX = col` 与结束 `cellEnd = col + cell.getWidth()`！
  - 匹配器在纯 codepoint 字符串上运行返回 `[startCp, endCp)`，再查表得 **`x = cpStartCol[startCp]`**、`width = cpEndCol[endCp - 1] - x`，确保中文/全角（2 列）与 emoji surrogate pair 高亮位置像素级精准！
- 性能护栏：仅扫描 `viewportY .. min(length, viewportY + rows)`（≤200 行 × 500 列）、100ms 节流 + `requestAnimationFrame`、单帧最多 `200` 装饰与 `50,000` 比较步数。

### 5.5 设置页「终端增强」分区
在 [SettingsDialog.tsx](file:///e:/Projects/TKtermial/ui/src/features/settings/SettingsDialog.tsx) 新增单一分区 `id="terminalEnhance"`（置放于 `terminal` 之后、`data` 之前）：
1. **Shell 集成片段**：bash/zsh/fish/PowerShell 只读 `<pre>` + 一键复制 + 说明“不自动修改远端文件”。
2. **会话日志**：诚实隐私提示 + 「在资源管理器中显示日志目录」按钮（先调 `session_log_list` 确保目录存在再调 `local_reveal_path`）+ 已有日志列表与 `ConfirmDialog` 删除 + 50 MiB 说明。
3. **高亮规则**：纯本地提示、损坏/未知版本 fail-closed 横幅 + 「备份并重置」按钮（成功后展示备份文件名 + 「在资源管理器中显示」按钮）、规则 CRUD（64 条 × 128 字符、6 档语义色预览）。

---

## 6. IPC 接口契约与 M3 B4 应用锁门禁总表

全部 **9 个新增 IPC 命令**注册进 `APP_LOCK_GATED_COMMANDS`（**89 → 98**；白名单维持 **10**；`generate_handler!` **99 → 108**）。**全部 9 个命令入口均先调用 `state.ensure_unlocked()?`，凡涉及异步/文件 IO 者返回前均二次调用 `state.ensure_unlocked()?`（`I-3`）**：

| IPC 命令名 | 参数 | 返回值 | 双重解锁校验 |
|---|---|---|---|
| `session_log_start` | `session_id, label, format, custom_path` | `Result<SessionLogStatusDto, SessionLogError>` | 入口 + 打开文件后返回前 |
| `session_log_stop` | `session_id` | `Result<SessionLogStatusDto, SessionLogError>` | 入口 + `await` 排空后返回前 |
| `session_log_status` | `session_id` | `Result<SessionLogStatusDto, SessionLogError>` | 入口 + 返回前 |
| `session_log_list` | 无 | `Result<SessionLogListDto, SessionLogError>` | 入口 + `read_dir` 后返回前 |
| `session_log_delete` | `file_name` | `Result<(), SessionLogError>` | 入口 + 删除后返回前 |
| `session_log_pick_path` | `suggested_name` | `Result<Option<String>, SessionLogError>` | 入口 + 对话框返回后 |
| `highlight_rules_get` | 无 | `Result<HighlightRulesPayloadDto, HighlightError>` | 入口 + 读盘后返回前 |
| `highlight_rules_save` | `rules` | `Result<HighlightRulesPayloadDto, HighlightError>` | 入口 + 串行写盘后返回前 |
| `highlight_rules_reset` | 无 | `Result<HighlightRulesResetResultDto, HighlightError>`（含 `backupPath: Option<String>`） | 入口 + 备份重置后返回前 |

- **后台事件**：`session-log://status`（仅状态变更/满额/溢出/写盘错误低频发射；发射前必检 `!locked_flag.load(Ordering::Acquire)`）。
- **静态审计同步**：
  - `src-tauri/src/app_lock.rs`：更新顶部注释 `89 项 → 98 项`；测试重命名为 **`static_handler_classification_covers_all_108_commands`**（`10 / 98 / 108`，`M-3`）；
  - `src-tauri/src/commands.rs`：`static_source_audit_for_gates_upgrades_and_emit_suppression` 断言 `len() == 98`，扫描范围涵盖所有命令文件（含新增 `session_log.rs` 等，`I-3`），并校验 `try_enqueue_output` 与 `Closed` 停记位于 `emit_gate.lock().await` 之前、`lock_vault_and_teardown` 调 `stop_all().await`、`session_close` 调 `stop_session(id).await`、`session-log://status` 前置 `locked_flag.load(Ordering::Acquire)`。

---

## 7. 同步排除承诺（Task 4 更新 `sync-and-android-design.md`）

1. **永久排除同步**：终端输出、scrollback、Shell 集成命令块（内存态）、会话日志文件（`.log` / `.raw.log`）**永不进入跨端同步、快照导出或云端副本**。
2. **v1 纯本地配置**：`highlight_rules.json` 在 v1 归属**纯本地数据**，不进入导出或同步。

---

## 8. 风险清单与缓解措施

| 风险 | 影响 | 缓解措施 |
|---|---|---|
| **xterm parser 内部默认最大 OSC payload 为 10 MB（`I-4`）** | 恶意远端发送超大未闭合 `OSC 133` 时，回调函数丢弃 `>4096` 字符无法阻止 xterm 自身先缓冲最多 10 MB | 诚实记录为 xterm 6.0.0 已知内部边界；本端回调在 `data.length > 4096` 立即丢弃且不进入状态机，避免二次复制/DOM 放大。后续如需硬限制可在前端 `term.write` 前评估字节级预检（当前不做过度工程）。 |
| `registerDecoration` 在 WebGL 渲染器下的视觉差异 | 高亮位置偏移或浅色不可读 | Task 4 真机分别截图暗/浅主题（WebGL 默认态 + DOM 回退态）核验；12 组 `#RRGGBB` 对比度单测 ≥4.72:1。 |
| 跨 chunk 拆分 UTF-8 `'服'`（`0x9C`）或 DCS/APC/OSC | 日志乱码或吞噬正文 | 完整 `StreamingAnsiStripper`（`StringSeq` 覆盖 OSC/DCS/APC/PM/SOS、`Charset`、单字符 ESC、`4096B` 上限）+ 逐字节拆分单测。 |
| 高速输出下日志写盘背压或溢出 | PTY 卡顿或静默丢字节 | `emit_gate` 锁外 `try_send(256)` + `stop_once` 一次性转移标记 `backpressure_overflow` 并释放 map 占位。 |
| 宽字符/emoji 导致高亮错位或 alt buffer 污染 | 高亮涂错列或污染 vim/tmux 画面 | `IBufferLine.getCell(col)` 构建 `codepointIndex -> cellX` 映射 + `buffer.active.type === 'normal'` 守卫。 |
| 多通配规则在 200×500 长行下退化 | UI 掉帧 | 合并连续 `**` → `*` + 分段字面量贪心 `O(N+M)` + `MAX_OPS_PER_FRAME = 50_000` 早退 + 性能预算单测。 |
| 损坏 `highlight_rules.json` 被前端竞态覆写 | 原文件丢失 | 进程写串行 `Mutex` 内先重读判错 fail closed，仅 `highlight_rules_reset` 允许先备份再重置。 |
| 崩溃遗留 `highlight_rules.json.*.tmp` | 磁盘残留临时文件 | 启动不读取 `*.tmp`，下次保存使用新唯一临时文件名；不会影响主配置读取。 |
