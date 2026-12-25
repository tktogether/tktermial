# M3 B7（M3b-4）：会话恢复（Session Restore）隔离真机验收报告

- 日期：2026-12-25
- 批次：M3 B7（M3b-4：会话恢复，Task 4 隔离真机验收）
- 依据计划：[2026-12-25-m3-b7-session-restore.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-25-m3-b7-session-restore.md)
- 设计依据：[2026-12-25-m3-b7-session-restore-design.md](file:///E:/Projects/TKtermial/docs/specs/2026-12-25-m3-b7-session-restore-design.md)
- 同步排除承诺更新：[2026-11-24-sync-and-android-design.md](file:///E:/Projects/TKtermial/docs/specs/2026-11-24-sync-and-android-design.md)
- 总体结论：**`SR-W1..SR-W8` 全部 `PASS`（零生产 Bug、零控制台错误、零未捕获异常；物理/外部不可自动化项诚实标 `BLOCKED`）**
- 约束遵守：零修改生产代码（`core/`、`src-tauri/`、`ui/`、`Cargo.toml`、`Cargo.lock`、`ui/package.json`、`ui/package-lock.json`、`src-tauri/tauri.conf.json` 零改动）、零新增第三方依赖、零 `git commit` / `git push`。

---

## 1. 隔离环境与安全铁律证明

### 1.1 构建与运行环境
- OS / Runtime：Windows + WebView2（CDP 端口 `9237`）+ Python 3.14（`paramiko`、`websocket-client`）
- 隔离配置：`D:\dev-env\tmp\tk-accept-b7-20261225\tauri-isolated.json`（覆盖 `identifier = "com.tktermial.app.acceptb7"`、`productName = "TKTERMINAL-ACCEPT-B7"`）
- 隔离构建：`$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'`；在 `ui/` 执行 `npx tsc -b; npm run build`（`vite v8.3.8`，`580ms`）；通过 `tauri.js build --debug --no-bundle --config D:\dev-env\tmp\tk-accept-b7-20261225\tauri-isolated.json` 完成隔离构建（`34.76s`），产物复制为 `D:\dev-env\tmp\tk-accept-b7-20261225\tktermial-accept-b7.exe`（`40,558,592` bytes，完整日志见 `build-isolated.log`）。
- 测试脚本：`D:\dev-env\tmp\tk-accept-b7-20261225\mock_ssh_b7_server.py`、`D:\dev-env\tmp\tk-accept-b7-20261225\accept_b7.py`
- 原始证据 JSON：`D:\dev-env\tmp\tk-accept-b7-20261225\results.json`
- 运行日志：`D:\dev-env\tmp\tk-accept-b7-20261225\accept_b7.log`
- 进程安全：运行前确认无预存 `tktermial` 进程；全过程仅启动并终止脚本自身记录 PID 的进程（终轮 `8936` 常规关窗 `rc=0` 正常退出、`19516` 脚本收尾终止；前两轮中间调试 PID `31372`/`24824`/`24072` 均已正常退出或按 PID 终止）；收尾复核 `RESIDUAL_PROCS=NONE`。
- 收尾清理：已删除 `%APPDATA%\com.tktermial.app.acceptb7`（`exists=False`）与 `%LOCALAPPDATA%\com.tktermial.app.acceptb7`（`exists=False`）；保留 `D:\dev-env\tmp\tk-accept-b7-20261225\` 证据目录与 22 张截图供终审独立核查。

### 1.2 真实 `%APPDATA%\com.tktermial.app` 前后 SHA-256 零变化证明

| 文件 | 运行前大小 | 运行前 SHA-256 | 运行后大小 | 运行后 SHA-256 | 结论 |
|---|---:|---|---:|---|---|
| `bookmarks.json` | 10365 | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 10365 | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 字节零变化 |
| `known_hosts` | 1769 | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 1769 | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 字节零变化 |
| `vault.json` | 4630 | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 4630 | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 字节零变化 |

### 1.3 静态与安全复核摘要
- **零新增依赖与零改动 `tauri.conf.json`**：`git diff --stat -- core/Cargo.toml src-tauri/Cargo.toml Cargo.lock ui/package.json ui/package-lock.json src-tauri/tauri.conf.json` 输出为空。
- **秘密扫描**：对 `D:\dev-env\tmp\tk-accept-b7-20261225\` 下全部 `*.json`、`*.log`、`*.py` 扫描私钥头、`sk-`/`ghp_`/`AKIA`/`xoxb-` 模式，`SECRET_HITS=0`。
- **独立双门禁终审全量门禁（2026-12-25，`f13855e5-cd9e-44fe-9f3d-1028e14493f4`，提交 `2a0bc9e`）**：**`Code & Loopback Real-Window Approved / Overall M3 B7 pending deferred physical checks`**；`cargo test --workspace` **774/0/13**、`cargo clippy --workspace --all-targets -- -D warnings` **0**、Vitest **139 文件 / 2206 用例**、`npx tsc -b` **0**、`npm run lint` **0 error / 12 既有 warn**、`npm run build` **1.44s**、`git diff --check` **0**、零新依赖、`EVIDENCE_SECRET_HITS=0`、`CODE_SECRET_HITS=0`、14/14 代表性 PNG 独立目视通过、Data-Operation **PASS**。
- **WebView Console / 异常**：`console_errors=[]`、`exceptions=[]`。

---

## 2. 逐项验收结果矩阵（`SR-W1..SR-W8`）

| 编号 | 状态 | 关键实测证据 | 对应截图 |
|---|---|---|---|
| **SR-W1** | **PASS** | 发送精确 39B 参数组合 RGB+修饰 SGR（`\x1b[1;3;4;38;2;255;255;255;48;2;255;255;255m`，参数长度 `39`）、高对比度 RGB+修饰 SGR（金黄粗斜下划线+深蓝底含中文 `'服'`）及长中文软折行；断线出现横幅（`连接已断开 · 远端通道已关闭` + `重连` + `清空输出`）；点击「重连」真实卸载/重挂载 `<TerminalView>` 后旧输出、颜色、中文 `'服'` 与软折行完整保留，分隔线 `── 会话已重新连接，以下为新输出 ──` 清晰，顶部 `session-restore-notice` 显示 `已恢复上次滚动内容` + `清空`。点击「清空」后提示条消失（`notice_after_clear=false`），再次断线重连不再出现旧历史（`notice_after_clear_reconnect=false`，实证 `clearedByUserRef`）。 | `sr_w1_before_disconnect.png`、`sr_w1_disconnect_banner.png`、`sr_w1_reconnected_dark.png`、`sr_w1_after_clear_reconnect.png` |
| **SR-W2** | **PASS** | 输出 260 行（`SRW2-LINE-001..260`）后通过 CDP `mouseWheel` 上滚停在中部（`SRW2-LINE-176..201`，虚拟滚动条 `sliderTop='263px'` / 贴底 `352px`，比例 `0.747`）；断线重连后视口精准停在对应历史位置（`SRW2-LINE-179..202`，因顶部增加 `28px` 状态条终端高度 `401→373`，`sliderTop='245px'` / 贴底 `328px`，比例 `0.747`）；滚回底部重连后保持贴底（`vp_bot_pre2.sliderTop='328px'` → `vp_bot_after.sliderTop='328px'`）。 | `sr_w2_before_disconnect_mid.png`、`sr_w2_after_reconnect_mid.png`、`sr_w2_after_reconnect_bottom.png` |
| **SR-W3** | **PASS** | 在 normal buffer 输出 `NORMAL-SHELL-BEFORE-ALT-2026` 后发送 `\x1b[?1049h\x1b[2J\x1b[H` 模拟全屏 TUI 并输出红底白字 `ALT-BUFFER-VIM-SENTINEL-DO-NOT-RESTORE-9999` 与 18 行 `FULLSCREEN-TUI-LINE-ALT-BUFFER-ONLY`；保持 alt buffer 断线重连后，目视确认完整恢复底层 `NORMAL-SHELL-BEFORE-ALT-2026`、`normal$ ls -la` 与历史记录，**绝无任何 alt buffer 残影**。 | `sr_w3_in_alt_buffer.png`、`sr_w3_after_reconnect_normal.png` |
| **SR-W4** | **PASS** | ① 重连恢复后：真实 `OSC 133` 命令块计数由 `命令块 (1)` 归零（`blocks_after_reconnect=''`），远端 loopback PTY 收到 `0` 字节；<br>② 开启会话日志与持久化后，直接篡改磁盘快照 JSON 的 `content_ansi` 注入 `\x1b[6n\x1b[c\x1b[>c\x1b]52;c;YQ==\x07\x1b]133;A\x07$ \x1b]133;B\x07echo fake-cmd\x1b]133;C\x07\x1b]133;D;0\x07SAFE-AFTER-POISON-2026\r\n`：后端 `session_restore_load` 返回 `'$ echo fake-cmdSAFE-AFTER-POISON-2026\r\n'`（全部控制序列已剥离，仅留普通文本）；通过设置页「恢复」回放后，SSH server 收到 **`0` 字节**（`pty_after_poison_bytes=0`）、系统剪贴板保持 `'CLIPBOARD-SENTINEL-B7'` 未被篡改、无假命令块（`blocks_after_poison=''`）、停止日志后 `.log` 文件不含回放历史（`poison_in_log2=false`）。 | `sr_w4_after_poison_restore.png` |
| **SR-W5** | **PASS** | 全新启动默认关闭态：`config.json` 未创建（`cfg_exists=False`）、`snapshots/` 零文件（`snaps=[]`）、开关 `checked=False`；UI 诚实声明明文存储、永不同步、不进导出以及 `托盘退出`/`强杀`/`系统关机`/`崩溃` 不自动保存与 `卸载` 保留目录（6 项 `honest_checks` 全 `True`）。开启开关并右键点击「保存恢复快照」反馈 `已保存当前会话恢复快照`（1 个快照）；继续输出 `RESTART-EXIT-FLUSH-2026-SRW5` 后在 `closeMode === 'exit'` 下点击窗口「关闭窗口」，进程干净退出（`exited_clean=True`, `rc=0`）并自动写入第 2 个快照（含 `RESTART-EXIT-FLUSH-2026-SRW5`）。检查磁盘 JSON 字段白名单仅含 12 个规定字段（`bookmark_id`、`label` 等，零地址/端口/口令/密钥，`forbidden_fields_found=[]`）。重启并连接 SSH 后绝不自动灌入（`auto_notice_after_restart=false`）；手动在设置页点击「恢复」后安全回放并显示 `已恢复上次滚动内容 · 清空`。 | `sr_w5_default_off_settings.png`、`sr_w5_restarted_no_auto_replay.png`、`sr_w5_after_manual_restore.png` |
| **SR-W6** | **PASS** | 连续保存 12 个快照（`FIFO-01..12`），按 `(saved_at_unix_ms, id)` 全序仅留最新 10 个（`FIFO-12..FIFO-03`）。注入 1 个损坏快照与损坏 `config.json`：① 直调 `session_restore_set_enabled(true)` 返回 `config_corrupt` 且原损坏字节 SHA-256 零变化（`corrupt_sha_preserved=true`）；② 设置页显示损坏横幅、`已跳过 1 个损坏的快照文件`、开关禁用、目录定位按钮存在且 `local_reveal_path` 返回 `ok: true`、「清除全部恢复快照」仍可用（`clearAllDisabled=false`）；③ 点「备份并重置配置」弹出 `ConfirmDialog`（`role="alertdialog"`），确认后生成 `config.json.bak-corrupt-1798201507557`（SHA-256 与原损坏字节完全一致，`backup_sha_match=true`）并展示备份文件名；④ 关闭态（`persistEnabled=false`）与损坏态直调 `session_restore_clear_all` 均成功返回 `ok: true`；⑤ `localStorage`/`sessionStorage` 扫描零终端输出（`hits=[]`）；⑥ 在 `snapshots/` 下创建 NTFS 目录 junction `junction-probe` 后 `session_restore_get_config` 安全跳过（不跟随、不报错；祖先/自身 `reparse_point` 拒绝由 Rust 单测覆盖）。 | `sr_w6_corrupt_banner.png`、`sr_w6_reset_confirm.png`、`sr_w6_after_reset.png` |
| **SR-W7** | **PASS** | 启用应用锁并锁屏后显示全屏不透明 `AppLockOverlay`；锁定态直调全部 **7 个 `session_restore_*` IPC**（`get_config`、`set_enabled`、`reset_config`、`save`、`load`、`delete`、`clear_all`）**全部返回 `code: 'app_locked'`**；解锁后无恢复提示条/内存残留（`notice_after_unlock=false`）。 | `sr_w7_locked_overlay.png` |
| **SR-W8** | **PASS** | ① 暗/浅双主题「终端增强 → 会话恢复」配色协调清晰、零溢出（`scrollOverflow=false`）、术语严格「主机」（`hasHostTerm=true`, `hasServerTerm=false`）；<br>② **分屏手动恢复 `I-1` 核验**：通过 `Ctrl+\` 创建左右分屏（`paneCount=2`）并聚焦右侧 pane 后从设置页手动恢复 `SplitRestore-I1`，**仅右侧目标 pane** 收到绿色粗体 `SPLIT-TARGET-ONLY-I1-2026`、分隔线与顶部 `已恢复上次滚动内容 · 清空`（`noticeCount=1`），左侧 pane 纹丝不动、零双回放；<br>③ **`1024×680` 窄窗**：浅/深双主题含分屏 + 顶部恢复提示条 + 分隔线 + 右侧断线横幅均无横向溢出（`overflow_ok_light=true`, `overflow_ok_dark=true`）。 | `sr_w8_settings_dark.png`、`sr_w8_settings_light.png`、`sr_w8_split_manual_restore.png`、`sr_w8_1024x680_light.png`、`sr_w8_1024x680_dark.png` |

---

## 3. 全部 22 张截图清单与 `read_file` 目视核查结论

全部 PNG 位于 `D:\dev-env\tmp\tk-accept-b7-20261225\shots\`，均已逐张通过 `read_file` 亲自目视核查：

| 文件名 | 大小（bytes） | 目视结论 |
|---|---:|---|
| `sr_w1_before_disconnect.png` | 55,718 | 39B 白底白字矩形条、金黄粗斜下划线+深蓝底含中文 `'服'`、长中文软折行与哨兵显示清晰正确。 |
| `sr_w1_disconnect_banner.png` | 60,609 | 断线横幅 `连接已断开 · 远端通道已关闭` + `重连` + `清空输出` 对比度清晰、对齐整齐。 |
| `sr_w1_reconnected_dark.png` | 63,861 | 重连后旧历史、39B SGR、`'服'` 与软折行完整保留，分隔线清晰，顶部 `已恢复上次滚动内容 · 清空` 正常。 |
| `sr_w1_after_clear_reconnect.png` | 46,159 | 清空后再重连仅显示全新 `shell #3`，无旧历史与提示条残留。 |
| `sr_w2_before_disconnect_mid.png` | 110,654 | 断线前上滚停在 `SRW2-LINE-176..201`，滚动滑块位于中下部。 |
| `sr_w2_after_reconnect_mid.png` | 108,132 | 重连后顶部增加状态条（`28px`），画面精准停在 `SRW2-LINE-179..202`，相对比例保持一致。 |
| `sr_w2_after_reconnect_bottom.png` | 99,865 | 贴底重连后保持底部可见 `Welcome to B7 loopback shell #5`。 |
| `sr_w3_in_alt_buffer.png` | 81,542 | 满屏红底白字 `ALT-BUFFER-VIM-SENTINEL-DO-NOT-RESTORE-9999` 与 18 行 TUI 占位清晰可见。 |
| `sr_w3_after_reconnect_normal.png` | 94,291 | 重连后完整恢复底层 `NORMAL-SHELL-BEFORE-ALT-2026` 与 shell 历史，**绝无 alt buffer 残影**。 |
| `sr_w4_after_poison_restore.png` | 84,757 | 篡改快照安全回放为普通文本 `$ echo fake-cmdSAFE-AFTER-POISON-2026`，零假命令块、零异常输出。 |
| `sr_w5_default_off_settings.png` | 126,305 | 默认关闭态开关未勾、常驻「在资源管理器中显示目录」、诚实隐私/退出边界/卸载保留文案完整清晰。 |
| `sr_w5_restarted_no_auto_replay.png` | 46,424 | 重启连上 SSH 后仅显示全新 `shell #8`，无自动灌入旧历史与提示条。 |
| `sr_w5_after_manual_restore.png` | 76,761 | 手动恢复后完整回放 `RESTART-MANUAL-SNAP-2026-SRW5` 与 `RESTART-EXIT-FLUSH-2026-SRW5`，分隔线与顶部提示条清晰。 |
| `sr_w6_corrupt_banner.png` | 159,936 | 红色损坏告警横幅、`备份并重置配置`、黄色 `已跳过 1 个损坏的快照文件`、开关禁用、FIFO-12..09 列表均清晰。 |
| `sr_w6_reset_confirm.png` | 154,356 | 脚本 0 延迟抓拍在 `ConfirmDialog` 入场动画半透明帧（抓拍时机问题，非层级 Bug，确认操作正常）。 |
| `sr_w6_after_reset.png` | 113,372 | 重置后设置页滚动条跳至顶部「外观」（非阻塞 Minor；DOM 与磁盘 SHA-256 已核验备份提示与文件）。 |
| `sr_w7_locked_overlay.png` | 28,615 | 全屏不透明 `AppLockOverlay` 完整遮蔽终端与设置，零泄露。 |
| `sr_w8_settings_dark.png` | 149,740 | 暗色「会话恢复」区块排版整洁、对比度清晰、`主机` 标签术语一致。 |
| `sr_w8_settings_light.png` | 156,643 | 浅色「会话恢复」区块清爽高对比度、无溢出裁切、危险按钮清晰。 |
| `sr_w8_split_manual_restore.png` | 83,654 | 左右分屏仅右侧目标 pane 收到绿色粗体 `SPLIT-TARGET-ONLY-I1-2026`、分隔线与提示条，左侧 pane 无双回放（**`I-1` 实证**）。 |
| `sr_w8_1024x680_light.png` | 82,985 | `1024×680` 浅色窄窗分屏 + 恢复提示条 + 右侧断线横幅清晰无横向溢出（垂直紧凑处横幅边线贴近终端但无遮挡）。 |
| `sr_w8_1024x680_dark.png` | 78,535 | `1024×680` 深色窄窗分屏 + 恢复提示条 + 分隔线清晰无横向溢出（左下底栏长主机名换行属既有外壳布局）。 |

---

## 4. 非阻塞观察与诚实 `BLOCKED` 项

### 4.1 非阻塞 Minor 观察
1. `sr_w6_after_reset.png`：点击重置配置确认后设置页滚动位置跳至顶部「外观」（与 B6 `sh_w7_after_reset.png` 一致，不影响功能与数据完整性）。
2. `sr_w6_reset_confirm.png`：抓拍在 `ConfirmDialog` 入场动画帧（脚本未等动画落稳，非生产 Bug）。
3. `sr_w8_1024x680_dark.png`：窄窗左下角底栏 `b7-loopback.inte/rnal` 换行属既有外壳布局，非 B7 新增。
4. `SR-W6` `junction_test`：本次在 `snapshots/` 下创建了 NTFS directory junction 子项验证 `session_restore_get_config` 安全跳过且不越界；**祖先或自身目录**为 `reparse_point` 时的硬拒绝已由 `core/src/session_restore.rs` Rust 单测覆盖（本轮未替换隔离根 `session-restore` 目录本身）。
5. `SR-W8` `results.json` 中 `noticeHostIndices: [-1]` 是测试脚本 JS DOM 查询 `.closest('.split-cell, [data-pane-id]')` 未命中实际容器类名导致返回 `-1`，实际归属（仅右侧 pane 存在提示条与回放内容）已由 `sr_w8_split_manual_restore.png` 目视实锤确认。

### 4.2 诚实 `BLOCKED` 补测项（物理/外部环境边界）
1. **物理 Explorer 窗口前台视觉聚焦与定位**（`SR-W6`）：自动化已验证「在资源管理器中显示目录」按钮常驻且 `local_reveal_path` 返回 `ok: true`，物理窗口弹出聚焦需人工目视确认。
2. **真实 `exit_from_tray`、任务管理器强杀、系统关机与崩溃退出路径**（`SR-W5`）：设计文档 §3.3.1 与 UI 文案已诚实声明这些路径不自动保存快照，需人工按预期确认。
3. **真实 NSIS 安装包卸载保留 `<app_data_dir>/session-restore/` 验证**：隔离真机无安装包卸载环境，UI 已提示卸载前可手动点击「清除全部恢复快照」。
4. **真实外部 Linux `vim`/`less`/`tmux` 会话交互及 512 KiB / 2000 行满额边界滚动体感压测**：本轮已以 loopback `\x1b[?1049h` 合成 alt buffer 序列与 Rust/TS 单测覆盖边界，真实终端应用长时间交互待人工复核。
