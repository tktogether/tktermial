# Phase 2a（适配器总接口 + 副本凭据存储 + 同步编排 + WebDAV 适配器）隔离真机验收报告

- 日期：2026-12-26
- 批次：Phase 2a Task 4（`WD-W1..WD-W8` 隔离真实 WebView2 窗口验收 + 全量门禁 + 视觉审查）
- 计划依据：[2026-12-26-phase2a-webdav.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-26-phase2a-webdav.md)（Rev.2）
- 总体结论：**`WD-W1..WD-W8` 全部 `PASS`（Round 1 检出 2 个真实 P1 产品 Bug，修补后经 Round 2 隔离真实 WebView2 复测全部通过！）。**
  - **`WD-W1`、`WD-W3`、`WD-W5`、`WD-W6`、`WD-W7`、`WD-W8`**：**`PASS`**（Round 1 通过）；
  - **`WD-W2`**：**`PASS（Round 2 复测通过）`**（Round 1 检出 Bug #1 并拦截，修复后 2 轮独立 `device_a < device_b` 首同步均收敛为 `45`）；
  - **`WD-W4`**：**`PASS（Round 2 复测通过）`**（Round 1 检出 Bug #2 并拦截，修复后冷启动 `stale_once`/`stale_forever`/`stale=false` 与全部故障回归均通过）；
  - 真实外部 HTTPS WebDAV 服务端（如 Nextcloud / 坚果云 / Synology 等）与两台独立物理机联调：**`BLOCKED`（无外部账号/凭据与第二物理机）**。
- 安全与红线遵守：**Task 4 验收阶段未修改任何源码文件**（`core/`、`src-tauri/`、`ui/`、`Cargo.toml`、`Cargo.lock`、`ui/package.json`、`src-tauri/tauri.conf.json` 零改动），未执行 `git commit` / `git push`，真实 `%APPDATA%\com.tktermial.app` 三文件字节级零变化，`SECRET_HITS=0`，控制台错误 `[]`，未捕获异常 `[]`。

---

## 1. Round 1 检出的 2 个真实产品 Bug（已修复并经 Round 2 复测关闭）

### Bug #1：`WD-W2` 首同步 `RecordKind::Setting` 按随机 `device_id` 决胜，约 50% 概率不收敛
- **位置**：`src-tauri/src/sync_commands.rs:5482-5490`（及 `5435-5442`）
- **根因**：
  当设备 B 首次加入已有空间并拉取远端设备 A 已修改的可同步设置（如 `setting:transfer_history_retention_days = 45`）时，设备 B 的 `local_sync_index.records` 中尚无该设置元数据（`meta == None`），但新建 `settings.json` 已存在默认值 `30`（`live == Some(30)`）。
  代码在 `5439` 行跳过冲突队列后，于 `5486-5489` 行构造本地 `MergeInputRecord` 的 `revision` 为：
  ```rust
  revision: Revision {
      counter: entry.revision.counter, // 与远端 counter 强行相等！
      device_id: idx.device_id,        // 随机 UUID v4！
  }
  ```
  随后 `merge_record`（`core/src/sync/merge.rs:388`）比较 `(counter, device_id)`，退化为**按两台设备随机 `device_id` 字典序掷硬币**：
  - 本次验收中 `device_a = 6a42dbfb-0770-4325-acce-073fc11e55bb < device_b = 9b9cdb3e-edf8-4d1c-8088-126e2bf705ee` 时，设备 B 保留了未改动的默认值 `30`，**静默未收敛到 `45`**（复现 2 次：`task-131` 与 `task-197`；当 `device_a > device_b` 时如 `task-126`/`task-144`/`task-155` 则碰巧收敛为 `45`）。
- **复现步骤**：
  1. 设备 A 修改 `settings_patch({ transferHistoryRetentionDays: 45 })` 并推送到 WebDAV；
  2. 设备 B 全新启动、加入同一空间、添加同一 WebDAV 副本并执行首次 `sync_run_now`；
  3. 只要 `device_b_id > device_a_id`（50% 概率），设备 B 的 `settings_get().file.transferHistoryRetentionDays` 仍为 `30`。
- **修复建议（供主控评估）**：
  当 `is_first_sync` / `meta == None` 且 `entry.kind == RecordKind::Setting`（本地无显式修改记录、`fieldUpdatedAtUnixMs` 无对应键或 `counter == 0`）时，应赋予本地初始默认值较低的基线 revision（如 `counter: 0` 或仅在本地 `field_updated_at_unix_ms` 存在真实修改时间时参与比对），避免未碰过的默认设置按随机 UUID 压制远端已修改设置。

### Bug #2：`WD-W4` RFC 7616 Digest Auth `stale=true` 重试预算被首次无凭据 `401` 吞掉
- **位置**：`core/src/sync/webdav.rs:1110-1141`
- **根因**：
  每次 IPC 调用（`sync_replica_test_connection` / `sync_run_now`）均会新建 `WebDavAdapter` 实例，`self.digest_state` 初始为 `None`。当服务端支持 Digest Auth 且在首次带凭据请求后因 nonce 轮换返回 `401` + `stale=true` 时：
  1. 第 1 次请求（无 `Authorization`）收到 `401 (nonce1)`；
  2. `1138` 行将 `auth_retried = true` 无条件置位（即使第 1 次请求根本未携带凭据）；
  3. 第 2 次请求（带 `Digest nonce1`）收到 `401 (nonce2, stale=true)`；
  4. `1112` 行 `!auth_retried` 为 `false`，直接放弃重试并返回 `SyncAdapterError::Auth`！
  - 此外，由于每次 `sync_run_now` / `test_connection` 重建适配器且 `digest_state` 不跨请求/方法复用，实测中 **cold `stale=true` 与 warm `stale=true` 均失败**（`wd_w4`: `digest_sha256_cold_stale_retry_ok=false`, `digest_sha256_warm_stale_retry_ok=false`；而无 nonce 轮换的普通 Digest 探测 `digest_sha256_normal_ok=true`）。
- **日志证据**（脱敏，无密码与原始头）：
  - Request 1: `OPTIONS /tk-sync/tktermial/v1/spaces/<id>/ auth_scheme=none -> 401`
  - Request 2: `OPTIONS /tk-sync/tktermial/v1/spaces/<id>/ auth_scheme=Digest -> 401 (stale=true, nonce2)`
  - 无 Request 3，直接返回 `{ reachable: false, errorCode: "auth" }`。
- **修复建议（供主控评估）**：
  将「首次无凭据挑战响应」与「`stale=true` 单次重签重试」拆分为独立标志（如 `challenge_answered: bool` 与 `stale_retried: bool`），仅在收到合法 `Digest` 挑战且 `challenge.stale == true && !stale_retried` 时允许额外重试 **1 次**（同时保留对 `stale_forever` 无限循环的硬上限拦截）。

---

## 2. 隔离环境与安全基线证明

### 2.1 构建与运行环境
- OS / Runtime：Windows + WebView2 + Python `3.14.7`（`websocket-client 1.9.2`）
- 隔离配置：
  - 设备 A：`D:\dev-env\tmp\tk-accept-p2a-20261226\tauri-isolated.json`（`identifier = "com.tktermial.app.acceptp2a"`，`WEBVIEW2_USER_DATA_FOLDER = ...\wv2-a`，CDP `9241`）
  - 设备 B：`D:\dev-env\tmp\tk-accept-p2a-20261226\tauri-isolated-b.json`（`identifier = "com.tktermial.app.acceptp2a2"`，`WEBVIEW2_USER_DATA_FOLDER = ...\wv2-b`，CDP `9242`）
- 隔离构建：`$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'`；`node_modules\@tauri-apps\cli\tauri.js build --debug --no-bundle --config ...`（`EXIT_A=0`, `EXIT_B=0`，日志 `build-isolated.log`）。
- 轻量 Python WebDAV loopback 测试服务：`D:\dev-env\tmp\tk-accept-p2a-20261226\webdav_server.py`（绑定 `127.0.0.1:0` 随机双端口，支持 `OPTIONS`/`PROPFIND (0/1/infinity)`/`MKCOL`/`HEAD`/`GET`/`PUT`/`DELETE`、Basic 与 RFC 7616 Digest Auth、`ETag`/`If-Match`/`If-None-Match: *`、故障注入 `401`/`403`/`429`/`503`/`501`/断连/跨源 `302`/隐藏设备/延迟钩子，**日志严格脱敏不记录明文密码或原始 `Authorization` 头**）。
- 验收脚本与原始证据：
  - `D:\dev-env\tmp\tk-accept-p2a-20261226\accept_p2a.py`
  - `D:\dev-env\tmp\tk-accept-p2a-20261226\webdav_server.py`
  - `D:\dev-env\tmp\tk-accept-p2a-20261226\results.json`
  - `D:\dev-env\tmp\tk-accept-p2a-20261226\accept_p2a.log`
  - `D:\dev-env\tmp\tk-accept-p2a-20261226\ui-gates.log`
  - `D:\dev-env\tmp\tk-accept-p2a-20261226\rust-gates.log`
  - `D:\dev-env\tmp\tk-accept-p2a-20261226\build-isolated.log`
  - `D:\dev-env\tmp\tk-accept-p2a-20261226\shots\`（共 18 张 PNG，已全部经 `read_file` 目视核查）
- 进程与端口清理：本次启动精确 PID `[27696, 36584, 36260, 36396, 36088]`（及前期调试精确 PID）已全部停止；复核 **`PORTS_9241_9242=FREE`**；4 个隔离数据目录 `%APPDATA%/LOCALAPPDATA\com.tktermial.app.acceptp2a*` 均已清理（`exists=False`）。

### 2.2 真实 `%APPDATA%\com.tktermial.app` 前后 SHA-256 零变化证明

| 文件 | 运行前大小 | 运行前 SHA-256 | 运行后大小 | 运行后 SHA-256 | 结论 |
|---|---:|---|---:|---|---|
| `bookmarks.json` | 10365 B | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 10365 B | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 字节零变化 |
| `known_hosts` | 1769 B | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 1769 B | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 字节零变化 |
| `vault.json` | 4630 B | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 4630 B | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 字节零变化 |

> 说明：开工指令文本中 `known_hosts` 参考哈希漏抄了 6 位字符（58 位），磁盘实测 64 位 SHA-256 与 Phase 1b 报告基线（`0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B`）完全一致，且本轮前后字节零变化。

---

## 3. `WD-W1..WD-W8` 逐项验收矩阵

| 编号 | 状态 | 关键实测证据 | 对应截图 |
|---|---|---|---|
| **WD-W1** | **PASS** | ① UI 拒收非回环 `http://public.example.invalid/dav`；后端拒收私网 RFC1918 `http://192.168.1.10/dav`（`tls`）；② 未勾选 `allow_insecure_http_loopback` 时回环 `http://` 被拒；③ 勾选 `.checkbox-item` 后只读探测「测试连接」成功，服务端仅收到 **`["OPTIONS", "PROPFIND"]`**，零写入（`writes_count == 0`）；④ 保存后 `hasCredentials=true`、DTO 与 DOM 均零密码回显；⑤ 开关 `.settings-switch-input` 符合 sr-only 规范（`position: absolute; 1px×1px; clip-path: inset(50%)`），开态 `trackBg=rgb(168, 72, 31)`/`afterLeft=23px`，关态 `trackBg=rgb(30, 38, 34)`/`afterLeft=3px`；⑥ 禁用态编辑名称保留 **`enabled: false`** 与凭据；⑦ 跨源编辑（改端口）留空凭据被拒；⑧ 切 `auth_mode=none` 展示清除提示且保存后磁盘 `sync_replicas.json` 中 `config.auth_mode="none"` 且 **`sealed_credentials_b64` 已清空**。 | `wd_w1_form_probe.png`、`wd_w1_replica_added.png` |
| **WD-W2** | **PASS（Round 2 复测通过）** | Round 1 推送 `12` 条对象（`14` 对象 / `10312` B）零明文但发现 Bug #1（设置按随机 UUID 决胜）。**Round 2 复测（全新隔离 `com.tktermial.app.acceptp2ar2`/`acceptp2ar2b`）**：云端 `11` 对象 / `7702` B **`plaintext_hits=0`**；连续 **2 轮独立 `device_a < device_b`**（`1225cc0e-... < 6ee03710-...` 与 `1225cc0e-... < e20e113e-...`）首同步 + A 二次同步均收敛为 **`A=45, B=45`**；SEC-1 `legacy_unconfirmed` + `bound_target = null` 保持。 | `wd_w2_device_a_pushed.png`、`wd_w2_device_b_pulled.png`、`r2_wd_w2_device_b_converged.png` |
| **WD-W3** | **PASS** | ① SEC-1 实证：设备 B 经 WebDAV 拉取的 `host-owned` 凭证严格保持 **`binding_state = "legacy_unconfirmed"`** 且 **`bound_target = null`**；② 双端并发改同一 `host-owned` 凭证 + 远端删除独立凭证产生墓碑冲突（`remoteDeleted: true`）：UI 无「应用到全部」，`host-owned` 展示 `[随主机凭证]` / `[含 TOTP]` / 远端目标提示并禁用「两者都保留」；墓碑冲突展示红框 **`[远端已删除]`** 并禁用「两者都保留」；③ 点击「保留远端」裁决后两项冲突均清空（`remaining_conflicts_after=0`），被删除凭证已从设备 B 真实移除。 | `wd_w3_conflicts_tombstone.png` |
| **WD-W4** | **PASS（Round 2 复测通过）** | Round 1 发现 Bug #2（冷启动 `stale=true` 重试预算被吞）。**Round 2 复测**：① 真实 UI「测试连接」冷启动 Digest `SHA-256` **`401 (nonce1) → 401 (nonce2, stale=true) → 200 OK`（`OPTIONS` 精确 3 次请求）**；② 真实 UI「立即同步」遇 `stale_once` 收敛 `idle`；③ **`stale_forever` 精确止于 3 次并返 `auth`**；④ **`stale=false`（错密）精确止于 2 次并返 `auth`**；⑤ 回归全过：`401→auth`、`403→permission`、持续 `429→rate_limited`（单次 `429` 自动重试成功）、持续 `503→rate_limited`、断连→`network`、跨源 `302` 第二端口 `0` 请求、`501` 降级 `idle`、失踪设备显示琥珀色 **`⚠ 部分成功`** 绝不含「已同步」、恢复 `idle`。 | `wd_w4_error_403.png`、`wd_w4_partial_success.png`、`r2_wd_w4_digest_stale_ok.png`、`r2_wd_w4_partial_success.png` |
| **WD-W5** | **PASS** | ① `space.enc` `412` 并发重读合并重试路径成功完成；② 远端 `space.enc` 损坏时 UI 显示红色只读保护横幅（`sync-alert-remote-space-corrupt_or_wrong_key`）；③ 本机 `sync_replicas.json` 截断损坏 → 确认词 `重置` 重置后真实生成 `sync_replicas.json.bak-corrupt-1798247782077`，UI 展示文件名与「打开数据目录」按钮；④ `schema_version: 99` → 只读保护横幅、**无重置按钮**、直调 `sync_replicas_reset_corrupt("RESET")` 返回 `unsupported_version` 且原文件 SHA-256 不变。 | `wd_w5_space_corrupt.png`、`wd_w5_replicas_corrupt.png`、`wd_w5_replicas_reset_done.png`、`wd_w5_replicas_unsupported.png` |
| **WD-W6** | **PASS** | ① 暂停/恢复切换后状态徽章准确切换 `paused`（并禁用「立即同步」）；② 锁屏后弹出全屏不透明 `AppLockOverlay`，**全部 24 条 `sync_*` IPC（16 Phase 1b + 8 Phase 2a）24/24 返回 `code: "app_locked"`**；③ 解锁后表单与密码草稿清空、无幽灵 `syncing`；④ 在途 `sync_run_now` 阻塞于 WebDAV `GET` 时并发 `sync_replica_delete` 与 `sync_run_now` 均精确返 **`busy`**，在途锁屏中止后解锁无幽灵 `syncing`。 | `wd_w6_paused_badge.png`、`wd_w6_locked_overlay.png` |
| **WD-W7** | **PASS** | 删除副本确认框明示「确定要移除副本『Local-DAV-A』吗？仅删除本机配置，不会删除云端密文。」；确认删除后本机副本清空，**Python WebDAV 服务端对象数严格保持 `26 → 26` 零删除**。注：WebView2 中凭证库锁定态遮罩层会阻止主设置页交互，锁库跳过凭证路径已由 Rust 单测覆盖（见 §5）。 | `wd_w7_delete_confirm.png` |
| **WD-W8** | **PASS** | 亮/暗双主题 × `1440×900` / `1024×680` 四组截图经 `read_file` 逐张核验：无横向溢出（`scrollWidth == clientWidth == 638`、`cardOverflow=false`）、术语严格使用「主机」（`hasHost=true, hasServer=false`）、`localStorage`/`sessionStorage` `storage_secret_hits=0`、`console_errors=[]`、`exceptions=[]`。轻微视觉打磨点见 §4。 | `wd_w8_dark_1440x900.png`、`wd_w8_dark_1024x680.png`、`wd_w8_light_1440x900.png`、`wd_w8_light_1024x680.png` |

---

## 4. 全部 18 张截图清单与 `read_file` 目视审查结论

全部截图位于 `D:\dev-env\tmp\tk-accept-p2a-20261226\shots\`，均已通过 `read_file` 逐张亲眼核查：

- `wd_w1_form_probe.png`（73,631 B）：添加表单、回环勾选框 `.checkbox-item`、绿框只读探测成功及能力标签（`条件写` `ETag` `目录列举` `BASIC`）排版清晰。
- `wd_w1_replica_added.png`（86,957 B）：已保存副本卡片元信息整齐，开关滑块清晰。
- `wd_w2_device_a_pushed.png`（89,637 B）、`wd_w2_device_b_pulled.png`（88,998 B）：推送/拉取摘要计数准确；仅见 monospace 摘要行 `uncomm / itted=0` 词中断行（非阻塞 polish）。
- `wd_w3_conflicts_tombstone.png`（85,256 B）：`随主机凭证`、`含 TOTP`、`远端目标提示` 与 `远端已删除` 标签清晰，「两者都保留」禁用灰显，无「应用到全部」。
- `wd_w4_error_403.png`（93,309 B）：红色 `× 失败` 徽章与 `远端拒绝访问（403 权限不足）。` 清晰准确，零密码/URL 泄漏。
- `wd_w4_partial_success.png`（105,110 B）：琥珀色 `⚠ 部分成功` 徽章醒目，未出现「已同步」，文案准确说明缺失已知活跃设备清单。
- `wd_w5_space_corrupt.png`（101,210 B）：远端 `space.enc` 损坏只读保护横幅醒目。
- `wd_w5_replicas_corrupt.png`（105,397 B）：损坏态红框含「打开数据目录」与「备份并重置副本配置」。
- `wd_w5_replicas_reset_done.png`（107,939 B）：重置后展示 `.bak-corrupt-*` 文件名与「打开数据目录」按钮（注：`panelNotice` 与绿色横幅同时展示同一备份文件名，略显重复，非阻塞 polish）。
- `wd_w5_replicas_unsupported.png`（102,985 B）：版本 `99` 只读保护横幅，无重置按钮。
- `wd_w6_paused_badge.png`（105,799 B）：`已暂停` 徽章、「立即同步」灰显禁用、按钮切换为「恢复同步」。
- `wd_w6_locked_overlay.png`（28,615 B）：全屏不透明 `AppLockOverlay` 完整遮蔽界⾯。
- `wd_w7_delete_confirm.png`（102,587 B）：稳态不透明确认框，明确提示「仅删除本机配置，不会删除云端密文。」（注：末行孤字「文。」，非阻塞 polish）。
- `wd_w8_dark_1440x900.png`（122,412 B）、`wd_w8_dark_1024x680.png`（91,018 B）、`wd_w8_light_1440x900.png`（126,717 B）、`wd_w8_light_1024x680.png`（94,171 B）：暗色/亮色与窄窗均零溢出/零裁切；**非阻塞亮色对比度打磨建议**：亮色模式下已开启的 `.settings-switch-track::after` 滑块为深炭色方块，建议后续迭代可评估亮色主题下橙轨白滑块以进一步提升辨识度。

---

## 5. 最终全量本地门禁实测结果

| 门禁命令 | 退出码 | 实测结果 |
|---|---:|---|
| `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'; cargo test --workspace --offline` | **`0`** | **887 passed; 0 failed; 13 ignored**（Bug #1/#2 修复后主控复核全量；Round 1 基线为 `883 passed; 0 failed; 13 ignored`） |
| `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'; cargo clippy --workspace --all-targets --offline -- -D warnings` | **`0`** | 零 error / 零 warning（仅既有依赖 `proc-macro-error2` future-incompat 提示） |
| `npm --prefix ui run test` | **`0`** | **Test Files `145 passed (145)` / Tests `2253 passed (2253)`** |
| `Push-Location ui; npx tsc -b; Pop-Location` | **`0`** | 零类型错误 |
| `npm --prefix ui run lint` | **`0`** | **`0 errors / 12 pre-existing warnings`**（`292 files`, `116 rules`） |
| `npm --prefix ui run build` | **`0`** | `vite v8.3.8`，`612ms`（`2413 modules`） |
| `(Select-String -Path Cargo.lock -Pattern '^\[\[package\]\]$').Count` | **`0`** | 精确 **`722`**；未引入 `aws-lc-rs`/`aws-lc-sys`/`encoding_rs`/`h2`/`cookie_store`/`serde_urlencoded` |
| `app_lock` 静态门禁 | 静态核对通过 | `src-tauri/src/app_lock.rs:1132/1138` 与 `src-tauri/src/commands.rs:19509` 均为 **`10 / 149 / 159`**，`commands.rs:13636` 已豁免 `sync_replicas.json.bak-corrupt-1790000000000` |
| 秘密扫描（`git diff` 与证据目录） | **`0`** | **`SECRET_HITS_GIT_DIFF=0`**、**`SECRET_HITS_EVIDENCE=0`** |

---

## 6. 默认安全决策说明与待外部补测（`BLOCKED`）

1. **已落地的默认安全决策**：
   - 默认强制 `https://` 且绝不跳过 TLS 证书校验；明文 HTTP 仅在用户显式勾选 `allow_insecure_http_loopback` 且目标经 `resolve_to_addrs` 锁定为回环地址时放行；
   - 副本凭据仅经独立域熵 DPAPI 本地封装，永不进入同步流、`.tksnap` 快照或日志；`auth_mode=none` 强制清空密文；
   - `partial_success` 徽章绝不显示「已同步」；损坏态与未来版本态严格区分只读保护；删除副本绝不删除云端密文。
2. **诚实 `BLOCKED` 项（发版前必补）**：
   - **真实外部 HTTPS WebDAV 服务端联调**（Nextcloud / 坚果云 / Synology / Apache mod_dav 等）：TLS 证书链、代理、子路径前缀、服务端 `Depth` / 条件写兼容与错误恢复；
   - **两台独立物理机端到端同步联调**（含真实跨机时钟偏移与网络切换恢复）；
   - **`WD-W7` 凭证库锁库状态下主界面触发提示**及物理鼠标点击 Explorer「打开数据目录」聚焦确认。
3. **Round 2 复测证据与收尾核验（`D:\dev-env\tmp\tk-accept-p2a-r2-20261226\`）**：
   - 全新隔离标识：`com.tktermial.app.acceptp2ar2`（CDP `9243`）与 `com.tktermial.app.acceptp2ar2b`（CDP `9244`）；
   - 新增 3 张复测截图（均已 `read_file` 亲眼核查，清晰无异常）：`r2_wd_w2_device_b_converged.png`（88,434 B）、`r2_wd_w4_digest_stale_ok.png`（86,169 B，`连接可达（只读探测成功）` + `[DIGEST]`）、`r2_wd_w4_partial_success.png`（106,471 B，琥珀色 `⚠ 部分成功`）；
   - 精确 PID `[33728, 33676, 260]` 全部停止；端口 `9243`/`9244` 仅余无进程 `TimeWait`（`OwningProcess=0`）；4 个临时 `com.tktermial.app.acceptp2ar2*` 目录均已清理（`exists=False`）；
   - `SECRET_HITS_GIT_DIFF=0`、`SECRET_HITS_EVIDENCE_R2=0`、`console_errors=[]`、`exceptions=[]`、`Cargo.lock = 722`；
   - 真实 `%APPDATA%\com.tktermial.app` 三文件 SHA-256 与基线 100% 字节一致。

---

## 7. 最终独立双门禁终审结论

- **终审代理**：`c876fc66-ebd9-4fdd-ad22-4554bba8415f`（只读独立终审）
- **最终结论**：**`Code & Loopback Real-Window Approved / Overall Phase 2a pending deferred physical & external checks`**
- **Data Operation Gate**：**`PASS (Code & Loopback)`**（0 Critical；`WD-EXT` 外部真实 HTTPS WebDAV & 双物理机及 §一.11 物理 Explorer 聚焦/锁库主 UI 视觉维持 `⚠️` / `BLOCKED`）
- **非阻断后续改进项（记录留痕，拟随 Phase 2b/2c 顺手收口）**：
  - **`I-1` [Important 边界]**：`hold_back_unindexed_settings` 未读取 `settings.json` 已有的 `field_updated_at_unix_ms`（`core/src/settings.rs:136`）；极端场景下若新设备 B 在建空间设备 A 首推前连续同步 2 次，第 1 次会发空清单令 `B.self_manifest_seq = 1`，第 2 次可能推送默认 `30` 并在 A 首推时覆盖 A 的 `45`（`src-tauri/src/sync_commands.rs:4756-4758, 5490-5496`；`core/src/sync/engine.rs:1539`）。
  - **`M-1` [Minor]**：`Auto` 模式 Basic + 同源 `302` 跳转时 fail-closed 不重试（安全无泄漏，`webdav.rs:1214-1219`）。
  - **`M-2` [Minor]**：`select_digest_challenge` 仅匹配 `"digest "`（ASCII SP），不识别非标准 `\t` 分隔（`webdav.rs:393`）。
  - **`M-3` [Minor]**：报告 §4 已记录的 4 项轻量视觉打磨建议（`uncomm/itted=0` 词中断行、重置成功文案重复显示备份文件名、删确认框末行孤字「文。」、亮色开态滑块对比度建议）。
  - **`M-4` [Minor]**：已于本文 L11 明确标注「Task 4 验收阶段」。
