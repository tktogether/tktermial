# Phase 3（局域网自动发现与 6 位配对码直连同步 `ReplicaKind::Lan`）隔离真机验收报告

- 日期：2026-12-26
- 批次：Phase 3 Task 4（`LAN-W1..LAN-W8` 双隔离真实 WebView2 窗口回环验收 + 抓包验证 + 全量门禁 + 视觉审查；含 Round 1 缺陷发现与 **Round 2 复测闭环**）
- 计划依据：[2026-12-26-phase3-lan-sync.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-26-phase3-lan-sync.md)（Rev.2）
- 参考报告：[2026-12-26-phase2c-gist-report.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-26-phase2c-gist-report.md)
- 最终结论：**Round 2 复测 `LAN-W1..LAN-W8` 全部 `PASS`（`8/8 PASS`）！Round 1 发现的 `BUG-1`（High）、`UI-1`（Low）与 `key_epoch` 断词问题均已通过真实 WebView2 窗口 + 截图目视复核完全闭环；全量本地门禁全绿（Rust `962/0/13`、Clippy `0`、Vitest `148/2286`、`tsc -b 0`、`oxlint 0/12`、`build 613ms`、`Cargo.lock = 722`、`app_lock = 10/159/169`、秘密扫描全 `0`）。**
  - **真机捕获 UDP 组播信标**：在 Windows 本机 loopback（`allow_loopback_test = true`）下**真实捕获**到 `64B` `TKLAN1\0\0` 组播信标（`239.255.77.84:37971`），`version=1`、`flags=2`、`reserved=0`、`tcp_port=37971`、`plaintext_leaks=0`；
  - **Task 3 `[C-1]` 鼠标交互修复验证**：发起弹窗 `.lan-pin-display` `userSelect='all'` 经真实鼠标点击选中全部 6 位配对码；加入弹窗 `lan-join-pin-input` 经真实鼠标点击成功聚焦并输入 6 位码；
  - **外部物理环境 `LAN-EXT`**：**`BLOCKED`**（两台独立物理 Windows 机器、真实 Wi-Fi/路由器/防火墙「专用网络」放行弹窗/公共 Wi-Fi 客户端隔离/休眠恢复）；**Android** 归属 Phase 4 / Phase 5。
- 安全与红线遵守：**Task 4 两轮验收均未修改任何源码文件**（`core/`、`src-tauri/`、`ui/`、`Cargo.toml`、`Cargo.lock`、`ui/package.json`、`src-tauri/tauri.conf.json` 零改动），未执行 `git commit` / `git push`，真实 `%APPDATA%\com.tktermial.app` 三文件前后 SHA-256 字节零变化。

---

## 1. Round 1 发现与 Round 2 闭环台账

| 编号 | 级别 | Round 1 现象与根因 | Round 2 闭环实证 | 状态 |
|---|---|---|---|---|
| **`BUG-1`** | **High** | 配对发起方 A（监听 `43946`）与入站同步方把对端 B（监听 `43947`）的 TCP **临时出站源端口**写入 `last_known_addr`（配对后为 `127.0.0.1:34785`，B→A 入站同步后又被覆盖为 `127.0.0.1:39993`），导致 A 点击「立即同步」恒报 `lan_unreachable`。根因：`lan_sync_commands.rs:1814`、`4080-4082`、`4113-4116`、`4631`；原单测仅测 `B -> A`。留存 Round 1 现场截图 `lan_w5_bug_a_to_b_ephemeral_port.png`。 | 加密隧道 `P4`/`P5`/`AuthPayload` 显式传递 `listen_port` 且入站严禁写入 ephemeral port。**Round 2 实测**：① 配对确认后 A 保存的 B `last_known_addr` **精确等于 `127.0.0.1:37972`**（B 真实监听端口，见 `lan_w3_paired_a.png`）；② A **直接点击 UI「立即同步」推送至 B 成功**（`lan_w5_vault_locked_skipped.png`）；③ 反向 `B -> A` 同步后 A 中 B 的 `last_known_addr` **依然保持 `127.0.0.1:37972`**（见 `lan_w5_converged_a.png`）。 | **已闭环** |
| **`UI-1`** | **Low** | 连续 3 次错配对码触发销毁后，弹窗虽已清空配对码（`—`）并显示销毁错误，但仍残留 `剩余有效期：04:59`、`正在等待对方输入配对码并建立加密核验通道……` 与按钮文案 `取消`。 | **Round 2 实测**：`ui1_countdown_hidden=true`、`ui1_waiting_hint_hidden=true`、`ui1_button_label="关闭"`，经 `read_file` 目视确认 `lan_w4_exhausted_a.png` 干净整洁。 | **已闭环** |
| **断词修缮** | Minor | Round 1 `lan_w7_revoke_confirm.png` 中 `key_epoch` 跨行断词（`key_e`/`poch`）。 | **Round 2 实测**：经 `read_file` 目视确认 `lan_w7_revoke_confirm.png` 中 `（key_epoch）` 完整同词同行展示，零断词。 | **已闭环** |

### 1.1 非阻塞轻微观察（供后续参考）
1. **服务端 Phase C 异步落盘时序（`LAN-W5` 观测）**：因双方在 `Close(Normal)` 后各自执行本地 `commit_lan_phase_c`，当 A→B 推送凭证后 A 的 `lan_sync_now` 返回 `success` 时，B 仍在执行 `vault.json` 加密写盘（debug 构建实测耗时约 `1.679s`），随后完整落地（`binding_state="legacy_unconfirmed"`、`bound_target=null`、`has_totp=true`），零数据丢失。
2. 轻微视觉打磨：`lan_w3_sas_confirm_*.png` 琥珀色提示框末字 `对。` 孤字换行、`lan_w7_revoke_confirm.png` 末行 `间）。` 孤字换行、`保存设置` 按钮在 `监听端口` 右侧垂直略偏中、亮色模式开态开关滑块对比度（延续 Phase 2c 全局 CSS polish 项）。
3. `LAN-W4` 说明：会话销毁后再次用正确配对码连接返回 `network`（因无活跃会话时服务端静默断开 TCP、不泄露会话状态，属安全 fail-closed 行为）。

### 1.2 验收脚本修正记录（非产品问题）
1. 初版脚本调用不存在的 `vault_lock` / `transfer_history_list` IPC 及 `settings_get.transferHistoryRetentionDays`；已修正为重启 B 保持锁库、`transfer_history_get` 与 `settings_get["file"]["transferHistoryRetentionDays"]`。
2. Round 2 针对服务端 `Close(Normal)` 后 `commit_lan_phase_c` 增加最长 `5s` 轮询等待。

---

## 2. 隔离环境与安全基线证明

### 2.1 构建与运行环境
- OS / Runtime：Windows + WebView2 + Python（`websocket-client`）
- 隔离配置（未改动 `src-tauri/tauri.conf.json`）：
  - 设备 A：`D:\dev-env\tmp\tk-accept-p3-20261226\tauri-isolated-a.json`（`identifier = "com.tktermial.app.acceptp3a"`，`WEBVIEW2_USER_DATA_FOLDER = ...\wv2-a`，CDP `9271`）
  - 设备 B：`D:\dev-env\tmp\tk-accept-p3-20261226\tauri-isolated-b.json`（`identifier = "com.tktermial.app.acceptp3b"`，`WEBVIEW2_USER_DATA_FOLDER = ...\wv2-b`，CDP `9272`）
- Round 2 隔离重建：`$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'`；`node node_modules\@tauri-apps\cli\tauri.js build --debug --no-bundle --config ...`（**`EXIT_A=0`, `EXIT_B=0`**，耗时 `1m3s`，日志 `build-isolated-r2.log`；产物均 `49,200,128 B`）。
- 验收证据目录：`D:\dev-env\tmp\tk-accept-p3-20261226\`
  - `tauri-isolated-a.json`、`tauri-isolated-b.json`、`accept_p3.py`、`results.json`、`accept_p3.log`、`build-isolated.log`、`build-isolated-r2.log`、`rust-gates.log`、`rust-gates-r2.log`、`ui-gates.log`、`ui-gates-r2.log`、`ui-vitest.log`、`ui-vitest-r2.log`
  - `shots\`（共 **25 张 PNG**：Round 2 完整 23 张 + Round 1 缺陷证据 `lan_w5_bug_a_to_b_ephemeral_port.png` 与 `lan_w5_b_vault_locked_overlay.png`）
- 进程、端口与隔离目录清理：
  - Round 2 启动的全部精确 PID `[38056, 33544, 37020, 42988, 43296, 30568]` 均已按精确 PID 终止；
  - 端口 `9271` / `9272` 复核完全空闲；
  - 4 个隔离目录（`%APPDATA%` 与 `%LOCALAPPDATA%` 下 `com.tktermial.app.acceptp3a` / `com.tktermial.app.acceptp3b`）均已清除（`exists=False`）。

### 2.2 真实 `%APPDATA%\com.tktermial.app` 前后 SHA-256 零变化证明

| 文件 | 运行前大小 | 运行前 SHA-256 | 运行后大小 | 运行后 SHA-256 | 结论 |
|---|---:|---|---:|---|---|
| `bookmarks.json` | 10365 B | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 10365 B | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 字节零变化 |
| `known_hosts` | 1769 B | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 1769 B | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 字节零变化 |
| `vault.json` | 4630 B | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 4630 B | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 字节零变化 |

---

## 3. Round 2 `LAN-W1..LAN-W8` 逐项验收矩阵（`8/8 PASS`）

| 编号 | 状态 | Round 2 关键实测证据 | 对应截图 |
|---|---|---|---|
| **LAN-W1** | **PASS** | 默认关闭态：`enabled=false`、`tcpListening=false`、`udpListening=false`、`listenAddrs=[]`；`netstat -ano` 复核双进程 PID 拥有零 TCP/UDP 监听端口；UI 正确展示默认关闭与防火墙「专用网络」/VPN 手动 `IP:port` 提示。 | `lan_w1_default_closed.png` |
| **LAN-W2** | **PASS** | 双方开启 `allow_loopback_test=true` + 独立随机高端口（`PORT_A=37971`、`PORT_B=37972`），`tcpListening=true`、`udpListening=true`；**在 `239.255.77.84:37971` 真实捕获 `64B` `TKLAN1\0\0` 组播信标**（`version=1`、`flags=2`、`tcp_port=37971`、`reserved=0`、`plaintext_leaks=0`）；注入 `reserved=1` 伪造 64B 包被丢弃。 | `lan_w2_enabled_listening.png` |
| **LAN-W3** | **PASS** | `[C-1]` 实测通过（发起弹窗 `.lan-pin-display` `userSelect='all'` 鼠标选中全部 6 位码；加入弹窗 `lan-join-pin-input` 真实鼠标点击聚焦输入）；`lan_sync_status` 零回显 `pairingCode`；双屏 SAS 完全一致；取消与单方确认阶段 `lan_peers.json` 零落盘；双方确认后 **`a_saved_addr_for_b="127.0.0.1:37972"`、`b_saved_addr_for_a="127.0.0.1:37971"`**，`lan_config_epoch` 均 `1 -> 2`。 | `lan_w3_initiator_pin.png`、`lan_w3_join_form_b.png`、`lan_w3_sas_confirm_a.png`、`lan_w3_sas_confirm_b.png`、`lan_w3_paired_a.png`、`lan_w3_paired_b.png` |
| **LAN-W4** | **PASS** | 3 次错码序列 `["pairing_invalid_code", "pairing_invalid_code", "pairing_exhausted"]`；发起端清空配对码（`—`）、停止轮询、展示销毁错误，**且 `ui1_countdown_hidden=true`、`ui1_waiting_hint_hidden=true`、按钮文案精确为 `"关闭"`**；再提交正确码被拒（`network`）；重新 `lan_pairing_start` 恢复成功。 | `lan_w4_exhausted_a.png` |
| **LAN-W5** | **PASS** | **`BUG-1` 已闭环**：① A **主动点击「立即同步」直连 B**（B 处于锁库态），成功返 `推送 4` + `凭据库当前已锁定，已跳过凭据同步并保留原有凭据数据。`（主机/分组/设置 `45`/传输历史往返一致且零误删）；② 解锁 B 后 A→B 再同步确认 `host-owned` 凭证（+TOTP）强置 `binding_state="legacy_unconfirmed"` 与 `bound_target=null`；③ 反向 `B -> A` 同步成功后 A 中 B 的 `last_known_addr` **仍为 `127.0.0.1:37972`**（未被临时端口覆盖）；④ 新增增量主机 `BM_INC` 后 A→B 同步收敛。 | `lan_w5_vault_locked_skipped.png`、`lan_w5_converged_a.png`、`lan_w5_converged_b.png` |
| **LAN-W6** | **PASS** | 配对弹窗打开且填写 `manualAddr` 与显示 `pairingCode` 时触发锁屏：`on_app_lock` 非阻塞耗时 **`0.022s`**，`AppLockOverlay` 覆盖，**10/10** 条 `lan_*` IPC 全返 `app_locked`，TCP/UDP 监听立即停止（`udp_sockets_while_locked=[]`）；解锁后弹窗关闭、`manualAddr` 清空、`pairing.stage="idle"`、`storage_secret_hits=0`。 | `lan_w6_locked_overlay.png` |
| **LAN-W7** | **PASS** | 吊销确认框含完整 `（key_epoch）`（零断词）与不可撤销提示；确认后双写 `monotone_revoked_devices` + `manifest.revoked_devices`，A→B 与 B→A 重连均返 `peer_revoked`；`lan_peers_prune_revoked` 清理列表且完整保留 `monotone_revoked_devices` 与 `manifest.revoked_devices`。 | `lan_w7_revoke_confirm.png`、`lan_w7_revoked.png`、`lan_w7_pruned.png` |
| **LAN-W8** | **PASS** | 不可达地址 `10.255.255.1:47890` 在 **`5.014s`** 内明确失败返回 `lan_unreachable`；损坏 JSON 触发 `corrupt` 横幅并经 `RESET` 备份为 `lan_peers.json.bak-corrupt-1798304204483` 且吊销未解除；`schema_version: 2` 触发 `unsupported_version` 只读保护硬禁保存与重置；亮/暗 × `1440×900` / `1024×680` 四组截图零溢出（`638 == 638`）、零裁切、术语严格为「主机」、`console_errors=[]`、`exceptions=[]`。 | `lan_w8_corrupt_banner.png`、`lan_w8_corrupt_reset_done.png`、`lan_w8_unsupported_readonly.png`、`lan_w8_dark_1440x900.png`、`lan_w8_dark_1024x680.png`、`lan_w8_light_1440x900.png`、`lan_w8_light_1024x680.png` |

---

## 4. Round 2 关键更新截图 `read_file` 目视复核

`D:\dev-env\tmp\tk-accept-p3-20261226\shots\`（共 25 张 PNG）：
- `lan_w3_paired_a.png`（84,135 B）：A 端精确显示 `P3-Device-B 已知地址: 127.0.0.1:37972`（`BUG-1` 修复目视确认）。
- `lan_w4_exhausted_a.png`（76,666 B）：红框销毁提示清晰、配对码清空为 `—`、无倒计时、无等待提示、按钮文案为 `关闭`（`UI-1` 修复目视确认）。
- `lan_w5_vault_locked_skipped.png`（90,042 B）：A 端直连推送成功，绿标 `已完成 · 推送 4 · 拉取 0 · 冲突 0 · 失败 0` + 琥珀提示 `凭据库当前已锁定，已跳过凭据同步并保留原有凭据数据。`。
- `lan_w5_converged_a.png`（83,170 B）：反向 B→A 同步后 A 端依然保留 `127.0.0.1:37972`，且无错误。
- `lan_w5_converged_b.png`（96,855 B）：B 端显示 A 地址 `127.0.0.1:37971`，侧边栏已收敛 `p3-group-alpha (1)` / `p3-prod-app-host`。
- `lan_w7_revoke_confirm.png`（106,448 B）：`（key_epoch）` 完整无断词。
- `lan_w8_dark_1440x900.png`（121,715 B）、`lan_w8_dark_1024x680.png`（94,807 B）、`lan_w8_light_1440x900.png`（125,659 B）、`lan_w8_light_1024x680.png`（98,085 B）：双主题双视口零溢出、零裁切、术语严格使用「主机」。
- 其余 Round 1 截图已在首轮全量逐张目视确认完毕（含 Round 1 留存历史证据 `lan_w5_bug_a_to_b_ephemeral_port.png` 85,215 B、`lan_w5_b_vault_locked_overlay.png` 32,333 B）。

---

## 5. 最终全量本地门禁实测结果（Round 2）

| 门禁命令 | 退出码 | 实测结果 |
|---|---:|---|
| `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'; cargo test --workspace --offline --quiet` | **`0`** | **`962 passed; 0 failed; 13 ignored`**（24 suites；较 Round 1 `961` 净增 **+1**，即 `tktermial_lib` `423 -> 424`） |
| `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'; cargo clippy --workspace --all-targets --offline -- -D warnings` | **`0`** | 零 error / 零 warning |
| `npm --prefix ui test` | **`0`** | **Test Files `148 passed (148)` / Tests `2286 passed (2286)`**（`Duration 68.18s`） |
| `Push-Location ui; npx tsc -b; Pop-Location` | **`0`** | 零类型错误 |
| `npm --prefix ui run lint` | **`0`** | **`0 errors / 12 pre-existing warnings`**（`297 files`, `116 rules`, `1.7s`） |
| `npm --prefix ui run build` | **`0`** | `vite v8.3.8`，`2415 modules transformed`，`built in 613ms` |
| `(Select-String -Path Cargo.lock -Pattern '^\[\[package\]\]$').Count` | **`0`** | 精确 **`722`** |
| `app_lock` 静态门禁 | 静态核对通过 | `src-tauri/src/app_lock.rs:1142,1143,1149` 与 `src-tauri/src/commands.rs:19524` 严格保持 **`10 / 159 / 169`** |
| 秘密扫描（证据目录、`git diff` 新增行、未追踪源码） | **`0`** | **`SECRET_HITS_EVIDENCE=0`**、**`SECRET_HITS_GIT_DIFF_ADDED=0`**、**`UNTRACKED_HITS=0`** |

---

## 6. 诚实 `BLOCKED` 项

| 编号 | 场景 | 状态 |
|---|---|---|
| **`LAN-EXT`** | 两台独立物理 Windows 机器跨真实 Wi-Fi/路由器自动发现、配对、Windows 防火墙「专用网络」放行弹窗、公共 Wi-Fi 客户端隔离实测、系统休眠/唤醒恢复 | **`BLOCKED`**（无第二物理机与真实跨机网络环境） |
| **Android 行为** | Android 本地网络/组播权限、Doze/后台限制、二维码扫码配对、移动端 UI | **归属 Phase 4 / Phase 5** |

---

## 7. 结论

- **Round 2 全部 `LAN-W1..LAN-W8` 回环真实 WebView2 验收 `PASS`（`8/8`），Round 1 发现的 `BUG-1`、`UI-1`、`key_epoch` 断词全部闭环，全量本地门禁全绿，安全基线与隔离清理复核通过。**
- 本 Runner 全程未修改任何源码文件，亦未执行 `git commit` / `git push`；建议主控进入 Phase 3 独立终审与收口。
