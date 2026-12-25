# M3 B6（M3b-3）：Shell 集成 / 命令块 / 会话日志 / 自定义高亮规则 隔离真机验收报告

- 日期：2026-12-25
- 批次：M3 B6（M3b-3：Shell 集成 / 命令块 / 会话日志 / 自定义高亮规则，Task 4 隔离真机验收）
- 依据计划：[2026-12-22-m3-b6-shell-log-highlight.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b6-shell-log-highlight.md)
- 设计依据：[2026-12-22-m3-b6-shell-log-highlight-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-12-22-m3-b6-shell-log-highlight-design.md)
- 同步排除承诺更新：[2026-11-24-sync-and-android-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-11-24-sync-and-android-design.md)（§2 与 §4.2 已固化：终端输出、scrollback、命令块、会话日志**永不同步**；高亮规则 `highlight_rules.json` **v1 纯本地**）
- 总体结论：**`SH-W1..SH-W8` 全部 `PASS`（Round 2 复验已闭环 Round 1 捕获的全部 3 个真实生产 Bug！）**
  - **Round 1（首轮真机发现）**：`SH-W1/W2/W4/W6/W7` `PASS`；实锤 **3 个真实生产 Bug**（Bug #1 `allowProposedApi: true` 缺失、Bug #2 状态条「停止」按钮永久 `disabled`、Bug #3 切主题当帧 chip 滞后读旧深色变量），导致 `SH-W3`/`SH-W5`/`SH-W8` 判 `FAIL`。
  - **Round 2（修复后真机复验）**：重新构建隔离二进制并复验 **`SH-W3`、`SH-W5`、`SH-W8`**，全部 **`PASS`**，零控制台错误、零异常。
  - **物理/外部补测项**：物理 Explorer 聚焦、物理键盘 `Ctrl+Shift+ArrowUp/Down`、真实外部 Linux bash/zsh/fish/PowerShell 集成片段交互及 50 MiB/10k 行压测诚实标 **`BLOCKED`**，已登记至 [2026-12-22-deferred-physical-acceptance.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-deferred-physical-acceptance.md)。
- 约束遵守：零修改生产代码（`core/`、`src-tauri/`、`ui/`、`Cargo.toml`、`Cargo.lock`、`package.json` 零改动）、零修改仓库内 `src-tauri/tauri.conf.json`、零新增第三方依赖、零 `git commit`。

---

## 1. 隔离环境与安全铁律证明

### 1.1 构建与运行环境
- OS / Runtime：Windows + WebView2（CDP 端口 `9236`）+ Python 3.14.7（`paramiko`、`websocket-client`）
- 隔离配置：`D:\dev-env\tmp\tk-accept-b6-20261225\tauri-isolated.json`（覆盖 `identifier = "com.tktermial.app.acceptb6"`、`productName = "TKTERMINAL-ACCEPT-B6"`）
- 隔离构建：`$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'`，产物 `D:\dev-env\tmp\tk-accept-b6-20261225\tktermial-accept-b6.exe`（`40,083,456` bytes，见 `build-isolated.log`）
- 测试脚本：`mock_ssh_b6_server.py`、`accept_b6.py`（`SH-W1..W4` + 设置页截图）、`accept_b6_part2.py`（`SH-W4` 静止复拍 + `SH-W5..W8`）
- 原始证据 JSON：`D:\dev-env\tmp\tk-accept-b6-20261225\results.json`（Round 1 首段）、`results_part2.json`（Round 1 `SH-W5..W8`）、`results_r2.json`（Round 2 `SH-W3`）与 `results_r2_w5.json`（Round 2 `SH-W5`/`SH-W8`）；全部日志见 `accept_b6.log`（注：`results_r2.json` 末尾留有中途拆分记录 `_error`，`SH-W5`/`SH-W8` 已由 `results_r2_w5.json` 完整闭环）。
- 收尾清理：已删除 `%APPDATA%\com.tktermial.app.acceptb6` 与 `%LOCALAPPDATA%\com.tktermial.app.acceptb6`（均确认 `exists=False`）；保留 `D:\dev-env\tmp\tk-accept-b6-20261225\` 供终审与修复复验独立核查。
- 进程安全：运行前确认无预存 `tktermial` 进程；全过程仅终止脚本自身启动的验收 PID（`27700`、`10212`、`19804`、`3760`、`22284`、`20780`、`23804`、`460`、`24176`、`7064`、`5408`）。

### 1.2 真实 `%APPDATA%\com.tktermial.app` 前后 SHA-256 零变化证明

| 文件 | 运行前大小 | 运行前 SHA-256 | 运行后大小 | 运行后 SHA-256 | 结论 |
|---|---:|---|---:|---|---|
| `bookmarks.json` | 10365 | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 10365 | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 字节零变化 |
| `known_hosts` | 1769 | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 1769 | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 字节零变化 |
| `vault.json` | 4630 | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 4630 | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 字节零变化 |

### 1.3 门禁与静态核查摘要
- **依赖零新增**：`git diff -- core/Cargo.toml src-tauri/Cargo.toml Cargo.lock ui/package.json ui/package-lock.json` 输出为空。
- **秘密扫描**：对 `D:\dev-env\tmp\tk-accept-b6-20261225\` 下 `*.json`、`*.log`、`*.py` 扫描私钥头、`sk-`/`ghp_`/`AKIA`/`xoxb-` 模式，`SECRET_HITS=0`。
- **隔离构建**：`tsc -b && vite build`（`591ms`）与 `cargo` debug 构建零错误（`tktermial-accept-b6.exe`）。
- **WebView console**：Round 2 `results_r2_w5.json` `console_errors=[]`、`exceptions=[]`（Round 1 Bug #1 异常被旧版 `catch` 静默吞掉；修复后已增一次性 `console.warn`）。
- **独立双门禁终审结论（2026-12-25，`5fc16bb6-7bd2-4460-9420-6bf3d905a435`）**：**`Code & Loopback Real-Window Approved / Overall M3 B6 pending deferred physical checks`**；复跑固定门禁全部退出码 `0`（`cargo test --workspace` **757/0/13**、`clippy -D warnings` 0、`ui lint` **0 error / 12 既有 warn**、`tsc` 0、`vitest` **135 文件 / 2179 用例**、`build` 3.04s、`diff --check` 0、零新依赖、`tauri.conf.json` 未改）；7/7 `r2_*.png` 截图独立目视通过、Data-Operation **PASS**、真实 `%APPDATA%` SHA-256 零变化。

---

## 2. Round 1 捕获并已于 Round 2 复验闭环的 3 个真实生产 Bug

> **状态**：Bug #1 / #2 / #3 均已由 Task 3 UI Implementer 修复（UI 门禁 135/135 文件、2179/2179 用例 EXIT=0、`tsc` 0、`build` 601ms），并于 **Round 2 隔离真机复验全部闭环 `PASS`**。以下完整保留 Round 1 缺陷发现记录以备追溯。

### Bug #1（Critical — `SH-W5` / `SH-W8`）：`Terminal` 未启用 `allowProposedApi: true`，自定义高亮在真实终端 100% 不渲染
- **实测现象**：创建并持久化 6 条规则（含 `ERROR` / `WARN*` / `OK` / `INFO` / `ACCENT` / `MUTED`）并重启直接连接 SSH 后，发送混合中文/全角/emoji 输出行，终端中**零高亮色块/变色**，`document.querySelectorAll('.xterm-decoration').length === 0`。
- **根因定位**：
  - [TerminalView.tsx](file:///e:/Projects/TKtermial/ui/src/features/terminal/TerminalView.tsx#L412-L417) 调用 `new Terminal({ ... })` **未传入 `allowProposedApi: true`**。
  - 在 `@xterm/xterm@6.0.0` 中 `registerDecoration` 属 proposed API，未开启 `allowProposedApi` 时抛出异常；而 [highlightRenderer.ts](file:///e:/Projects/TKtermial/ui/src/features/terminal/highlightRenderer.ts#L378-L380) 的 `try { ... } catch { marker.dispose() }` 静默吞掉了异常。
- **证据截图**：`sh_w5_highlight_dark.png`、`sh_w5_highlight_light.png`、`sh_w8_1024x680_dark.png`、`sh_w8_1024x680_light.png`。
- **修复建议**：在 `TerminalView.tsx` `new Terminal` 中开启 `allowProposedApi: true`（或评估其他非 proposed 方案），并在修复后重跑真机截图核验 `@xterm/addon-webgl@0.19.0` 下 `layer: 'bottom'` 的 `#RRGGBB` 渲染与中文/全角/emoji 列对齐。

### Bug #2（Critical — `SH-W3`）：状态条「停止」日志按钮在开启日志后永久 `disabled`
- **实测现象**：通过右键菜单「开始记录会话日志」后，右上角出现 `记录中 · 0 B` 与「停止」按钮，但该按钮 `disabled === true`，点击无反应（后端状态保持 `active`）；必须改走右键菜单「停止记录会话日志」才能停记。
- **最小复现输出**：
  - `STOP_BTN_INFO_AFTER_START: {'exists': True, 'disabled': True, 'text': '停止'}`
  - `BACKEND_STATUS_BEFORE_CLICK: { ..., 'state': 'active' }`
  - `BACKEND_STATUS_AFTER_CLICK: { ..., 'state': 'active' }`
  - `BACKEND_STATUS_AFTER_CTX_STOP: { ..., 'state': 'stopped' }`
- **根因定位**：
  - [session_log.rs](file:///e:/Projects/TKtermial/src-tauri/src/session_log.rs) 的 `start_session()` 在返回 DTO **之前**即发射 `session-log://status`（`state: 'active'`）；`stop_session()` 在排空返回前亦提前发射 `stopped`。
  - [sessionLogStore.ts](file:///e:/Projects/TKtermial/ui/src/features/sessionLog/sessionLogStore.ts) 的 `startSession()` 在 `await sessionLogStart()` 前设置 `busyBySession[sessionId] = true` 并保存 `seq`，随后 `applyStatusEvent` 收到 `active` 事件时**递增了 `statusSeqBySession[sessionId]`**（且未重置 `busyBySession`），导致 `sessionLogStart` resolve 后 `isStatusTokenCurrent()` 返回 `false` 并提前 `return null`，**使 `busyBySession[sessionId]` 永久卡死在 `true`**。`stopSession()` 存在同款竞态。
- **证据截图**：`sh_w3_log_active.png`（可见右上角「停止」按钮置灰）。
- **修复建议**：将 `busyBySession` 生命周期与 `statusSeqBySession` 解耦（例如在 `finally` 或独立 `busySeq` 令牌中清理 `busy`），并在 `applyStatusEvent` 收到终态时或独立单飞令牌内正确复位 `busy`；补充模拟“事件先于 Promise resolve 到达”的 Vitest 单测。

### Bug #3（Important — `SH-W5` / `SH-W8`）：设置页切换主题当帧，6 档高亮规则 chip 颜色滞后读取旧主题变量
- **实测现象**：在设置页点击「浅色」后，整个对话框切到浅色背景（`data-theme="light"`、`--bg: #f2f4f1`），但 6 个 `.enhance-preset-chip`（「错误」「告警」「成功」「信息」「强调」「弱化」）仍呈现**深色背景**；关闭并重新打开设置页后才变成正确浅色配色。
- **实测数据对比**：
  - 刚点击浅色按钮后 `0.5s`（`CHIPS_LIGHT_AFTER_CLICK`）：`错误` 为 `fg: rgb(224,122,135), bg: rgb(42,37,36)`（浅色 `10%` 比例混入了旧深色 `--danger-text #E07A87` 与 `--bg #161C19`！）。
  - 重新打开设置页后（`CHIPS_LIGHT_FRESH_OPEN`）：`错误` 为 `fg: rgb(156,51,66), bg: rgb(233,225,224)`（与 §5.3 冻结色表完全一致）。
- **根因定位**：[TerminalEnhanceSection.tsx](file:///e:/Projects/TKtermial/ui/src/features/settings/TerminalEnhanceSection.tsx) 在 React render 阶段同步调用 `resolvePresetColors(rule.preset, themeMode)`（内部读取 `getComputedStyle(document.documentElement)`），早于 `ThemeProvider` 的 `useEffect` 更新 `<html data-theme="...">` 属性的时机。
- **证据截图**：`sh_w8_settings_light.png`。
- **修复建议**：`TerminalEnhanceSection` 预览色直接依赖 `VERIFIED_HIGHLIGHT_PALETTE[themeMode]` 或改用 `[data-theme]` CSS 变量/在 `useEffect` 中监听 `data-theme` 提交后再读 `getComputedStyle`；同时核查 `TerminalView.tsx` 主题切换刷新 `highlightRenderer` 是否存在同款时序竞争。

---

## 3. 逐项验收结果矩阵（`SH-W1..SH-W8`）

| 编号 | 状态 | 关键实测证据 | 对应截图 |
|---|---|---|---|
| **SH-W1** | **PASS** | 无 `OSC 133` 时 `terminal-enhance-bar` 未渲染（`plain_bar_rendered=False`，零高度损失）；发 `D;0` 后出现 `28px` 状态条与 `exit 0`（`tone-ok`）；发 `D;2` 后变 `exit 2`（`tone-fail`）；`A→B→C→A` 无 `D` 中断块立即计入第 3 块（`exit —`）；alt buffer（`\x1b[?1049h`）内发 `OSC 133;A/B/C/D;9` 块数保持 `3` 无幽灵块。 | `sh_w1_plain_no_bar.png`、`sh_w1_blocks_bar.png` |
| **SH-W2** | **PASS** | `command-blocks-popover` 展示 5 块；`sudo password: SuperSecretValue` 块脱敏为 `[敏感提示，已隐去命令摘要]`（`copyDisabled=True`，无秘密泄漏）；打开态与关闭态合成 `Ctrl+Shift+ArrowUp/Down` 均可跳转（`item-6 → item-5 → item-6`）且 PTY 零泄漏（`''`）；复制 `$ echo final-b6-ok` 后 `app_lock_lock` 剪贴板立即被清空为 `''`（实证 `sensitive: true` 60s 标记生效）；解锁后命令块已清空（`bar_after_unlock=False`）。 | `sh_w2_popover_dark.png` |
| **SH-W3** | **PASS（R2 复验闭环；R1 FAIL）** | **Round 1**：plain 剥离与句柄释放通过，但状态条「停止」按钮永久 `disabled`（Bug #2）。<br>**Round 2**：首轮 `stop_btn_first_cycle={'exists': True, 'disabled': False, 'text': '停止'}` → **实际点击状态条「停止」按钮**后状态条消失且后端转为 `state='stopped'`，磁盘 `.log` 内容纯净（`CSI-RED PLAIN-CHECK-服-OK-2026`，零 ESC/DCS/APC/OSC/U+FFFD）且 `os.rename` 成功证句柄释放；**第二轮重开日志**同样 `disabled=False` 并经状态条按钮成功停止。 | `sh_w3_log_active.png`（R1 Bug 铁证）、`r2_sh_w3_log_active.png`（R2 修复） |
| **SH-W4** | **PASS** | 活跃中直接调 `session_log_delete` 返回 `in_use`、UI 删除按钮 `disabled=True`；删已停 `raw` 文件弹出 `ConfirmDialog`（`role="alertdialog"`，`window.__tkConfirmCalled=False`），确认后磁盘文件已删除；`customPath` 拒已存在文件（`already_exists`）与保留设备名 `CON.log`/`nul.raw.log`（`invalid_path`）；「在资源管理器中显示日志目录」按钮存在且 `local_reveal_path` 返回 `ok: true`。（物理 Explorer 窗口前台视觉聚焦标 `BLOCKED`。） | `sh_w4_delete_confirm.png`（入场动画帧）、`sh_w4_delete_confirm_settled.png`（静止 500ms 正常） |
| **SH-W5** | **PASS（R2 复验闭环；R1 FAIL）** | **Round 1**：6 档 CRUD 与启动加载通过，但终端零高亮渲染（Bug #1）。<br>**Round 2**：重启**不打开设置页**直连 SSH，发送混合中文/全角空格 `\u3000`/emoji 行（`'中文前缀 服务 ERROR 2026 WARN_X OK INFO ACCENT MUTED'`、`🚀WARN_01`、`'全角测试　ERROR　WARN_中文　服OK'`），**`dec_dark.count=14`、`dec_light.count=14`**（`hasWebglCanvas=true`）；深/浅截图核查 6 档语义色精准对齐无中文列宽错位、对比度清晰。 | `sh_w5_highlight_dark.png` / `sh_w5_highlight_light.png`（R1）、`r2_sh_w5_highlight_dark.png` / `r2_sh_w5_highlight_light.png`（R2 修复） |
| **SH-W6** | **PASS** | `lock_vault_on_lock: false` 锁定态直调全部 9 个新 IPC 均返回 `app_locked`；锁屏期间发送 `LOCKED-SILENT-LOG-SENTINEL-2026`，零 `session-log://status` 事件泄漏（`events_during_lock=[]`）；解锁后命令块已清空（`command_blocks_cleared=True`）、高亮规则自动重载（`6` 条）；停记后读磁盘 `.log` 同时含 `BEFORE-LOCK-SENTINEL` 与 `LOCKED-SILENT-LOG-SENTINEL-2026`。 | `sh_w6_locked_overlay.png` |
| **SH-W7** | **PASS** | ① 截断 JSON `highlight_rules.json` 重启 fail closed（`corrupt`），原文件 SHA-256 `D7F0568E...` 在直调 `highlight_rules_save` 拒写后零变化、`highlight-add-btn` 禁用；点击「备份并重置」留 `highlight_rules.json.bak-corrupt-1798197641401`（SHA-256 一致），UI 显示备份文件名、「在资源管理器中显示」、常驻「在资源管理器中显示配置目录」与手动恢复指引文案。<br>② `schema_version: 2` 重启 fail closed（`unsupported_version`），原文件 SHA-256 `D20F487D...` 零变化、直调保存被拒、显示版本不支持横幅。 | `sh_w7_corrupt_banner.png`、`sh_w7_after_reset.png`、`sh_w7_unsupported_version.png` |
| **SH-W8** | **PASS（R2 复验闭环；R1 FAIL）** | **Round 1**：4 套片段、术语「主机」、`1024×680` 无溢出均通过，但浅色切换当帧 chip 呈深色底（Bug #3）且窄窗无高亮（Bug #1）。<br>**Round 2**：设置页从深色点击切换至浅色**不重开设置页立即检查**，6 个 `.enhance-preset-chip` 当帧精确变为浅色 RGB（如「错误」`fg: rgb(156,51,66), bg: rgb(233,225,224)`），切回深色亦立即恢复；`1024×680` 深/浅窄窗含 `CommandBlocksBar` + 全部 6 档真实高亮无横向溢出（`overflow_ok_light=True`、`overflow_ok_dark=True`）。 | `sh_w8_settings_top_dark.png`、`sh_w8_settings_mid_dark.png`、`sh_w8_settings_bottom_dark.png`、`sh_w8_settings_light.png`（R1）、`r2_sh_w8_settings_light.png`、`r2_sh_w8_settings_dark.png`、`r2_sh_w8_1024x680_light.png`、`r2_sh_w8_1024x680_dark.png`（R2 修复） |

---

## 4. 截图清单与 `read_file` 目视核查结论

全部 18 张 PNG 位于 `D:\dev-env\tmp\tk-accept-b6-20261225\shots\`，均已通过 `read_file` 亲自目视核查：

| 文件名 | 大小（bytes） | 目视结论 |
|---|---:|---|
| `sh_w1_plain_no_bar.png` | 46,295 | 无 `OSC 133` 普通终端无状态条，零高度损失，干净整洁。 |
| `sh_w1_blocks_bar.png` | 54,636 | `28px` 顶部状态条展示上下按钮、红色 `exit 2`、`命令块 (3)`，布局紧凑清晰。 |
| `sh_w2_popover_dark.png` | 72,947 | 弹出层 5 条命令块清晰：`final-b6-ok` 选中橘框、密码行脱敏文案+禁复制、`sleep-interrupted` 显示 `exit —`。 |
| `sh_w3_log_active.png` | 73,673 | 右上角红点 `记录中 · 0 B` 旁「停止」按钮明显置灰禁用（**Bug #2 铁证**）。 |
| `sh_w4_delete_confirm.png` | 128,520 | 零延迟抓在入场动画帧呈半透明叠加（脚本抓拍时机问题，非层级 Bug）。 |
| `sh_w4_delete_confirm_settled.png` | 91,674 | 静止 500ms 后遮罩与「删除会话日志」确认框层级正确、清晰可读。 |
| `sh_w5_highlight_dark.png` | 59,958 | 暗色终端输出 `中文前缀 服务 ERROR 2026` 等行 **无任何高亮底色/变色（Bug #1 铁证）**；另可见 `🚀` 与紧随 `WARN_01`、`🚀🔥` 与 `ERROR` 存在轻度字形重叠。 |
| `sh_w5_highlight_light.png` | 59,512 | 浅色终端同样 **无任何高亮底色/变色（Bug #1 铁证）**。 |
| `sh_w6_locked_overlay.png` | 28,235 | `AppLockOverlay` 全屏不透明遮蔽，零命令块/日志/高亮泄漏。 |
| `sh_w7_corrupt_banner.png` | 109,137 | 红色损坏告警横幅、「备份并重置」、恢复指引、「+ 新建规则」禁用、「在资源管理器中显示配置目录」均清晰齐全。 |
| `sh_w7_after_reset.png` | 85,793 | 重置后设置页滚动位置跳至顶部「外观」（非阻塞 Minor），DOM 断言已验证备份通知、文件名、SHA-256 与定位按钮。 |
| `sh_w7_unsupported_version.png` | 111,962 | 明确显示「版本不受当前版本支持（非 v1 文件不会自动降级）」横幅，按钮状态正确。 |
| `sh_w8_settings_top_dark.png` | 127,301 | 「Shell 集成片段」4 选项卡、`Bash` 只读代码框与「会话日志」目录显示均无溢出/乱码。 |
| `sh_w8_settings_mid_dark.png` | 128,663 | 活跃日志行禁用删除（带红框 `记录中`）、已停日志行可删除，下方高亮列表整齐。 |
| `sh_w8_settings_bottom_dark.png` | 115,320 | 6 档预设高亮规则列表深色配色对比度清晰，按钮单行对齐无裁切。 |
| `sh_w8_settings_light.png` | 119,805 | 浅色设置页整体清爽，但 **6 个预设 chip 仍为深色底色（Bug #3 铁证）**。 |
| `sh_w8_1024x680_light.png` | 63,211 | `1024×680` 浅色窄窗含状态条 `exit 0` / `命令块 (1)` 无溢出；无高亮（Bug #1）；底栏既有 `b6-loopback.internal` 换行与省略号。 |
| `sh_w8_1024x680_dark.png` | 63,664 | `1024×680` 深色窄窗含状态条无溢出；无高亮（R1 Bug #1）；底栏既有窄宽换行。 |

### Round 2 复验新增截图（7 张 `r2_*.png`，全部经 `read_file` 目视核查）

| 文件名 | 大小（bytes） | 目视结论 |
|---|---:|---|
| `r2_sh_w3_log_active.png` | 50,979 | 右上角 `记录中 · 0 B` 旁「停止」按钮清晰可用（非禁用态，**Bug #2 闭环**），点击后成功停记。 |
| `r2_sh_w8_settings_light.png` | 92,933 | 从深色切至浅色**未重开设置页**，6 个预设 chip 当帧即精确呈现浅色高对比度配色（**Bug #3 闭环**）。 |
| `r2_sh_w8_settings_dark.png` | 89,262 | 切回深色后 6 个预设 chip 当帧即恢复深色配色。 |
| `r2_sh_w5_highlight_dark.png` | 61,094 | F-1 重启未开设置页直连终端：暗色下 `ERROR`/`WARN_X`/`OK`/`INFO`/`ACCENT`/`MUTED` 6 档语义色精准对齐中文宽字符与全角空格 `\u3000` 及 `'服'` 紧邻 `OK`（**Bug #1 闭环**）。 |
| `r2_sh_w5_highlight_light.png` | 60,815 | 浅色下 6 档语义色清晰可读、列对齐精准、零深色残留。 |
| `r2_sh_w8_1024x680_light.png` | 66,651 | `1024×680` 浅色窄窗含 `CommandBlocksBar`（`exit 0`、`命令块 (1)`）+ 全部 6 档真实高亮，无横向溢出。 |
| `r2_sh_w8_1024x680_dark.png` | 67,054 | `1024×680` 深色窄窗含 `CommandBlocksBar` + 全部 6 档真实高亮，无横向溢出。 |

---

## 5. 已知边界与诚实 `BLOCKED` 补测项

### 5.1 已知边界
1. **`WindowEvent::Destroyed` 强退未显式 `stop_all()`**：[src-tauri/src/lib.rs](file:///e:/Projects/TKtermial/src-tauri/src/lib.rs#L74-L81) 主窗口销毁时直接调用 `window.app_handle().exit(0)`，未显式等待 `session_log.stop_all().await`（活跃日志在进程强退时依赖最后一次 500ms/64 KiB 周期 flush；后续收口可评估显式排空）。
2. **`M-D` 交接语义（已闭环）**：`sessionLogStore.ts` 已在 Round 2 将 `opSeqBySession` 与 `statusSeqBySession` 解耦，Bug #2 已修复并经 Round 2 `SH-W3` 真机两轮复验通过。
3. **非阻塞 Minor 观察（含终审补充）**：
   - `shellIntegration.ts:92` 只读 Bash 片段 `PS1="\\${PS1}..."` 每次执行 `precmd` 会重复追加 `OSC 133;B`，PowerShell 片段未发 `OSC 133;C`（仅只读手动片段，将在外部真实 Shell 补测前修正为幂等写法）；
   - `sh_w3_log_active.png` 中 `记录中 · 0 B` 在日志持续写入期间未实时更新字节数（仅依赖低频状态事件）；
   - `sh_w5_highlight_dark.png` 中 emoji（`🚀`、`🔥`）在等宽字体下与后续 ASCII 存在轻度字形重叠（修复 Bug #1 后须复核高亮色块与字形对齐）；
   - `sh_w7_after_reset.png` 重置后设置页滚动条跳至顶部「外观」；
   - `1024×680` 既有底栏 `主机:端口`/`认证` 省略号与长主机名换行（属既有外壳布局，非 B6 新增）。

### 5.2 诚实 `BLOCKED` 补测项（已追加登记至 [2026-12-22-deferred-physical-acceptance.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-deferred-physical-acceptance.md)）
1. **物理 Explorer 前台聚焦与高亮定位**（`SH-W4` 日志目录、`SH-W7` 备份文件与配置目录）：自动化已验证按钮存在且 `local_reveal_path` 返回 `ok: true`，物理窗口弹出聚焦需人工目视确认。
2. **物理键盘 `Ctrl+Shift+ArrowUp/Down`**（`SH-W2`）：自动化已通过 WebView2 CDP `Input.dispatchKeyEvent` 验证弹出层打开/关闭双态跳块与零 PTY 泄漏，物理按键与中文 IME 组合态仍需人工复核。
3. **真实外部 Linux bash / zsh / fish / PowerShell `OSC 133` 集成片段端到端交互**：loopback 参数化字节序列无法替代真实 shell 启动文件加载、复杂 prompt 与多行命令交互。
4. **50 MiB 满额物理大文件写入 + 真实高速 10k 行输出体感**：本轮未在隔离测试中写入 50 MiB 大文件（`core` 与 `src-tauri` 单测已覆盖注入小配额 UTF-8 边界回退与尾行预留）。
