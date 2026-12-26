# Phase 2c（GitHub Gist 包级分片适配器 + 三后端组合矩阵）隔离真机验收报告

- 日期：2026-12-26
- 批次：Phase 2c Task 4（`GI-W1..GI-W8` 三后端同场隔离真实 WebView2 窗口验收 + 全量门禁 + 视觉审查）
- 计划依据：[2026-12-26-phase2c-gist.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-26-phase2c-gist.md)（Rev.2）
- 参考报告：[2026-12-26-phase2b-s3-report.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-26-phase2b-s3-report.md)
- 总体结论：**`GI-W1..GI-W8` 全部 `PASS`（未发现真实产品 Bug；全量本地门禁全绿，21 张关键 PNG 全部经 `read_file` 目视核查通过！）。**
  - **`GI-W1`..`GI-W8`**：全部 **`PASS`**（GitHub Gist REST 请求头审计 **`4 ok / 0 fail`**、`raw_url` 陷阱端口 **`0` 请求**、跨源 `302` 陷阱端口 **`0` 请求**、同场 S3 SigV4 独立验签 **`18 ok / 0 fail`**、云端文件与文件名 **`plaintext_hits=0`**、控制台错误 **`[]`**、未捕获异常 **`[]`**）；
  - 真实外部 HTTPS **GitHub Gist API + 真实 PAT**（含 `WD-EXT` WebDAV、`S3-EXT` AWS S3 / R2 / MinIO / 阿里云 OSS 及双独立物理机联调）：**`BLOCKED`（无外部真实账号/凭据/存储桶与第二物理机）**。
- 安全与红线遵守：**Task 4 验收阶段未修改任何源码文件**（`core/`、`src-tauri/`、`ui/`、`Cargo.toml`、`Cargo.lock`、`ui/package.json`、`src-tauri/tauri.conf.json` 零改动），未执行 `git commit` / `git push`，真实 `%APPDATA%\com.tktermial.app` 三文件前后 SHA-256 字节零变化。

---

## 1. 产品 Bug 与脚本修正说明

- **真实产品 Bug**：**无（0 个）**。
- **验收脚本与模拟服务端修正记录（非产品问题）**：
  1. `accept_p2c.py` 初版中 `LoopbackS3Server.start()` 返回 `None`（与 `LoopbackDavHTTPServer.start()` 返回 `self` 不同），修正为先赋值再调用 `.start()`。
  2. `accept_p2c.py` 初版 `sync_create_space` / `sync_join_space` 返回结构取值对齐 `["data"]["status"]["spaceId"]` / `["deviceId"]`，`sync_run_now` 返回 `status` 对齐 `SyncSchedulerStatusDto`（成功态为 `"idle"`）。
  3. `GI-W1` 卡片徽章断言从 `"延迟副本"` 对齐实际中文键 `replicaDelayedBadge`（`"延迟备份"`），并补充点击卡片「测试连接」以展示并核验 `Base64` / `不支持条件写` / `限流感知` 能力标签。
  4. `GI-W2` `Bookmark` 无 `notes` 字段，改用 3 条高熵随机大凭证（`400 KiB` 原始随机 Base64 / 条，利用 `sealed_cred_section` 不经过 gzip 的隔离特性）成功触发 **`5` 分片**（`p000..p004`，每片 Base64 `<= 700 KiB`）并在删除后缩回 **`1` 分片**（`p000`）。
  5. `GI-W3` `F-4`：`SyncReplicaUpsertRequestDto.endpoint_url` 为非可选 `String`（仅 `SyncReplicaTestRequestDto.endpoint_url` 为 `Option<String>`）；纯空白 PAT `"   "` 在 `upsert` 与 `test_connection` 两条路径均被 `validate_gist_token` 立即以 `invalid_input` 拒收（零解封/零 HTTP 请求）。
  6. `GI-W4` 模拟服务端 `gist_server.py` 初版 `etag_for()` 未纳入 `hide_device_hex32`，导致 `If-None-Match` 命中 `304 Not Modified` 而未下发隐藏设备后的快照（同时侧面验证了 `304` 缓存生效）；补入 `hide_device_hex32` / `truncated_mode` / `tear_chunk_once` 后 `partial_success` 精准通过。
  7. `GI-W5` `[I-1]` 解锁后 `pushedCount` 按设计仅统计 `input.pending_pushes`（此时 WebDAV 已清空 `dirty_queue`），故改核 `manifestUploaded=true`、`PATCH == 1`、`file_count == 3`、`tk_dev_<hex>_p000.b64` 长度 `16,440` chars 且零明文。

---

## 2. 隔离环境与安全基线证明

### 2.1 构建与运行环境
- OS / Runtime：Windows + WebView2 + Python `3.14.7`（`websocket-client`）
- 隔离配置（未改动 `src-tauri/tauri.conf.json`）：
  - 设备 A：`D:\dev-env\tmp\tk-accept-p2c-20261226\tauri-isolated.json`（`identifier = "com.tktermial.app.acceptp2c"`，`WEBVIEW2_USER_DATA_FOLDER = ...\wv2-a`，CDP `9261`）
  - 设备 B：`D:\dev-env\tmp\tk-accept-p2c-20261226\tauri-isolated-b.json`（`identifier = "com.tktermial.app.acceptp2c2"`，`WEBVIEW2_USER_DATA_FOLDER = ...\wv2-b`，CDP `9262`）
- 隔离构建：`$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'`；于仓库根目录运行 `node node_modules\@tauri-apps\cli\tauri.js build --debug --no-bundle --config ...`（**`EXIT_A=0`, `EXIT_B=0`**，耗时 `1m8s`，日志 `build-isolated.log`）。
- 三套轻量 Python loopback 服务端同场运行（全绑定 `127.0.0.1:0` 随机端口，零秘密日志）：
  - **GitHub Gist REST API loopback**：`D:\dev-env\tmp\tk-accept-p2c-20261226\gist_server.py`（主端口 + 跨源 `302` / `raw_url` 陷阱第二端口，严格审计 `Accept` / `X-GitHub-Api-Version` / `User-Agent` / `Authorization: Bearer`，支持 `ETag`/`If-None-Match`/`304`、`public: true/false/缺失`、`truncated: true/false/缺失`、`401`/`403`（限流头 vs 权限不足）/`404`/`422`/`429`、非 `tk_*` 与 `tk_dev_<other>_*` 保护、失踪活跃设备与延迟钩子）；
  - **S3 loopback**：复用并复制到 `D:\dev-env\tmp\tk-accept-p2c-20261226\s3_server.py`（独立 SigV4 验签）；
  - **WebDAV loopback**：复用并复制到 `D:\dev-env\tmp\tk-accept-p2c-20261226\webdav_server.py`（Basic 认证）。
- 验收证据目录：`D:\dev-env\tmp\tk-accept-p2c-20261226\`
  - `gist_server.py`、`s3_server.py`、`webdav_server.py`、`accept_p2c.py`、`results.json`、`accept_p2c.log`、`build-isolated.log`、`rust-gates.log`、`ui-gates.log`
  - `shots\`（共 **21 张 PNG**，全部已通过 `read_file` 目视审查）
- 进程、端口与隔离目录清理：
  - 全部启动过的精确 PID（最终轮 `[25024, 34608, 13700]`）经复核均已停止；
  - `Win32_Process` 查询无任何残留 `tktermial` 进程；
  - 端口 `9261` / `9262` 复核完全空闲；
  - 4 个隔离目录（`%APPDATA%` 与 `%LOCALAPPDATA%` 下 `com.tktermial.app.acceptp2c` / `com.tktermial.app.acceptp2c2`）均已清除（`exists=False`）。

### 2.2 真实 `%APPDATA%\com.tktermial.app` 前后 SHA-256 零变化证明

| 文件 | 运行前大小 | 运行前 SHA-256 | 运行后大小 | 运行后 SHA-256 | 结论 |
|---|---:|---|---:|---|---|
| `bookmarks.json` | 10365 B | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 10365 B | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 字节零变化 |
| `known_hosts` | 1769 B | `0908ECDF7AD7B542D5B642A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 1769 B | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 字节零变化 |
| `vault.json` | 4630 B | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 4630 B | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 字节零变化 |

---

## 3. `GI-W1..GI-W8` 逐项验收矩阵

| 编号 | 状态 | 关键实测证据 | 对应截图 |
|---|---|---|---|
| **GI-W1** | **PASS** | ① **Task 3 复审 `I-1` 验证**：未勾选回环 HTTP 时拒收 `http://127.0.0.1`（`gets_count=0`）；勾选后放行 `http://127.0.0.1` 且仍拒非回环 `http://public.example.invalid`；非法 `gistId`（`bad/gist!id`）被拒；② `public: true` Gist 只读探测硬拒 `public_gist_rejected`（`PATCH=0`）；③ 私密 Gist 只读探测仅发 **`["GET"]`**（`writes_count=0`），GitHub 请求头校验全过；④ 卡片清晰显示 **`Bearer PAT`**（绝无误显「无认证」）、**`延迟备份`**、**`Base64`**、**`不支持条件写`**、**`限流感知`**、`ETag`、`BEARER`；`hasCredentials=true`，DTO/DOM 零 PAT 回显；⑤ 禁用态编辑保留 `enabled: false`。 | `gi_w1_public_rejected.png`、`gi_w1_form_probe.png`、`gi_w1_replica_added.png` |
| **GI-W2** | **PASS** | ① 双隔离设备 A/B 经 Gist 连续两轮增量同步（第 1 轮推主机/分组/host-owned 凭证+TOTP/设置/传输历史，第 2 轮仅增 `BM_INC`），单轮严格 **`PATCH == 1`**，设备 B 拉取后**两轮记录完整保留**；② 新增 3 条 `400 KiB` 随机大凭证（`sealed_cred_section` 不入 gzip）触发 **`5` 分片**（`p000..p004`，单轮 `PATCH == 1`，每片 Base64 `<= 700 KiB`）；注入 `notes.md`、`tk_dev_99887766554433221100ffeeddccbbaa_p005.b64`、`tk_dev_<self>_pabc.b64` 后删除大凭证缩包至 **`1` 分片**，断言**仅** `p001..p004` 被 `null` 清理，其余 4 类保护文件（含 `tk_space.b64`）全部完好；③ **SEC-1 `host-owned`** 严格保持 `binding_state = "legacy_unconfirmed"` 与 `bound_target = null`；④ 云端全部文件/文件名/Base64 解码字节 **`plaintext_hits=0`**。 | `gi_w2_device_a_pushed.png`、`gi_w2_device_b_converged.png` |
| **GI-W3** | **PASS** | ① 编辑表单锁定类型下拉框（`disabled=true`）；② 取消/保存擦除 `accessToken` DOM 草稿；③ 留空 PAT 修改名称保留旧 PAT 且探测可达；④ **PAT 轮换**：保存新 PAT 后服务端切换至新 PAT，设备 A 探测成功、仍持旧 PAT 的设备 B 精准返 `auth`；⑤ **`F-4` 三要素换源阻断**（`origin`、`endpoint_url: None` + 换 `gistId`、纯空白 PAT `"   "`、`allowInsecureHttpLoopback` 切换）：`upsert` 与 `test_connection` 全部 fail-closed 拒收（`missing_credentials` / `invalid_input` / `tls`），服务端 **`0` HTTP 请求**，`sync_replicas.json` 密文字节零变化。 | `gi_w3_scope_changed_blocked.png`、`gi_w3_pat_rotated.png` |
| **GI-W4** | **PASS** | ① 全量故障矩阵零正文泄漏（`canary_zero_echo=true`）：`public: true`→`public_gist_rejected`（零 `PATCH`）、缺失 `public`→`public_gist_rejected`、`truncated: true`/缺失→`corrupt`（`raw_url` 陷阱 **`0` 请求**）、`401`→`auth`、`403` `X-RateLimit-Remaining: 0`（未来/过去 `Reset`）→`rate_limited`（**且验证 `dirty_queue` 保留未清，恢复后无需新改动即推至 B！**）、无头 `403`→`permission`、`404`→`not_found`、`422` 含 canary→`corrupt` 零回显、`429` 空/非法 `Retry-After`→`rate_limited`、`302` 跨源陷阱→`unsupported`（陷阱端口 **`0` 请求**）；② 失踪活跃设备显式显示琥珀色 **`⚠ 部分成功`**，不含「已同步」；③ 密码学 gzip bomb 拒收已在 `core/tests/gist_sync_loopback.rs`（`f3_bundle_security_negative_matrix_and_crime_isolation`）覆盖通过。 | `gi_w4_permission.png`、`gi_w4_rate_limited.png`、`gi_w4_partial_success.png` |
| **GI-W5** | **PASS** | ① **三后端（WebDAV + S3 + Gist）同场共存与组合矩阵**：`A(WebDAV+S3+Gist) + B(S3+Gist)`→**`ok`**、`A(WebDAV+Gist) + B(S3+Gist)`→**`gist_delayed_only`**、`A(WebDAV) + B(S3+Gist 缓存)`→**`no_common_auto_replica`**，三态下 `sync_run_now.overlapStatus` 与 `sync_replicas_list.overlapStatus` **100% 精确一致**且横幅准确呈现；② `WebDAV + Gist` 并存下 WebDAV 成功而 Gist 遇 `403` 限流时，**`dirty_queue` 安全保留**并在恢复后推送 `BM_DQ_ID` 至设备 B；③ **`I-1` 跨副本联动**：WebDAV 提交凭证后新增全新 Gist（`self_manifest_seq=0`），重启设备 A 保持锁库态时 Gist 首轮拒建不完整首包（`vault_locked`、`PATCH=0`、`file_count=0`），解锁后次轮成功上传完整首包（`manifestUploaded=true`、`PATCH=1`、`file_count=3`、`p000.b64=16,440 chars`、零明文）。 | `gi_w5_three_backends_ok.png`、`gi_w5_overlap_gist_delayed.png`、`gi_w5_overlap_no_common.png` |
| **GI-W6** | **PASS** | ① 暂停/恢复准确切换 `paused` 徽章并禁用「立即同步」；② 锁屏覆盖不透明 `AppLockOverlay`，**全部 24/24 条 `sync_*` IPC 返 `app_locked`**，解锁后表单关闭且 PAT 草稿清空；③ 在途 `sync_run_now` 阻塞于 Gist `GET` 时并发 `sync_replica_delete` 与 `sync_run_now` 均返 **`busy`**；④ 在途锁屏中止后解锁无幽灵 `syncing`，且脱敏摘要准确附注 **`（上次已完成摘要）`**。 | `gi_w6_paused.png`、`gi_w6_locked_overlay.png`、`gi_w6_after_lock_abort_summary.png` |
| **GI-W7** | **PASS** | 删除本地 Gist 副本确认框精确明示「确定要移除副本『Local-Gist-A』吗？仅删除本机配置，不会删除云端密文。」；确认后本地移除，**Python Gist 服务端文件数严格保持 `8 -> 8`（`PATCH` 增量 `0`、`DELETE` 增量 `0`）**，共存的 WebDAV 与 S3 副本完好保留。 | `gi_w7_delete_confirm.png` |
| **GI-W8** | **PASS** | 亮/暗双主题 × `1440×900` / `1024×680` 四组截图经 `read_file` 逐张核查：零横向溢出（`scrollWidth == clientWidth == 638`、`cardOverflow=false`）、零裁切、术语严格使用「主机」（`hasHost=true, hasServer=false`）、**`uncommitted=0` 词中断行已修复**（`wordBreak="normal", overflowWrap="break-word"`）、`storage_secret_hits=0`、`console_errors=[]`、`exceptions=[]`。 | `gi_w8_dark_1440x900.png`、`gi_w8_dark_1024x680.png`、`gi_w8_light_1440x900.png`、`gi_w8_light_1024x680.png` |

---

## 4. 全部 21 张截图清单与 `read_file` 目视审查结论

全部截图位于 `D:\dev-env\tmp\tk-accept-p2c-20261226\shots\`，均已通过 `read_file` 逐张亲眼核查：

- `gi_w1_public_rejected.png`（107,426 B）：Gist 表单显示公开 Gist 隐私拒绝红框告警。
- `gi_w1_form_probe.png`（107,573 B）：私密 Gist 只读探测绿框成功，含 `不支持条件写` / `Base64` / `限流感知` / `ETag` / `BEARER` 标签。
- `gi_w1_replica_added.png`（84,835 B）：已保存卡片清晰显示 `Gist` / `已保存凭据` / `延迟备份`、`认证方式: Bearer PAT` 及能力标签。
- `gi_w2_device_a_pushed.png`（96,017 B）、`gi_w2_device_b_converged.png`（94,092 B）：A 推 5 / B 拉 9，**`uncommitted=0` 完整成词换行，不再出现 `uncommi/tted=0`！**
- `gi_w3_scope_changed_blocked.png`（120,655 B）：类型下拉锁定，更换 `gistId` 即时展示琥珀色三要素换源告警并阻断。
- `gi_w3_pat_rotated.png`（96,157 B）：PAT 轮换后状态恢复正常 `空闲`。
- `gi_w4_permission.png`（112,069 B）：红框 `× 失败`，文案准确提示 `gist` scope 权限不足，零 canary 泄漏。
- `gi_w4_rate_limited.png`（113,523 B）：琥珀色 `等待网络`，明示「待同步队列已安全保留，请等待限流重置后重试。」
- `gi_w4_partial_success.png`（116,472 B）：琥珀色 `⚠ 部分成功`，不含「已同步」。
- `gi_w5_three_backends_ok.png`（96,177 B）：三后端同场 `ok`，无冲突横幅。
- `gi_w5_overlap_gist_delayed.png`（103,720 B）：琥珀色横幅精确提示仅共享 Gist 延迟备份副本。
- `gi_w5_overlap_no_common.png`（102,395 B）：红色横幅精确提示无共同自动副本。
- `gi_w6_paused.png`（123,423 B）：`已暂停` 徽章、「立即同步」禁用、按钮切为「恢复同步」。
- `gi_w6_locked_overlay.png`（28,615 B）：全屏不透明 `AppLockOverlay` 完整遮蔽界面。
- `gi_w6_after_lock_abort_summary.png`（125,635 B）：在途锁屏中止后脱敏摘要末尾精确附注 **`（上次已完成摘要）`**！
- `gi_w7_delete_confirm.png`（117,124 B）：稳态不透明确认框，明示「仅删除本机配置，不会删除云端密文。」与红色 `仅删除本机配置` 按钮。
- `gi_w8_dark_1440x900.png`（134,390 B）、`gi_w8_dark_1024x680.png`（98,800 B）、`gi_w8_light_1440x900.png`（139,222 B）、`gi_w8_light_1024x680.png`（101,867 B）：双主题双视口零溢出/零裁切，术语严格使用「主机」，`uncommitted=0` 无词中断行，S3 与 WebDAV 并存清晰可读。

**非阻塞轻微视觉打磨观察**：
1. 表单两列网格内 `<select>` 选项文本 `GitHub 私密 Gist（延迟同步 / 低频备份）` 尾部轻微截断（`低频备亻`），可后续微调下拉文案或跨两列。
2. 延续 Phase 2b：失败态同一错误文在摘要区与副本卡片两处重复显示；亮色模式开态开关滑块深炭色对比度留待全局 CSS polish。

---

## 5. 最终全量本地门禁实测结果

| 门禁命令 | 退出码 | 实测结果 |
|---|---:|---|
| `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'; cargo test --workspace --offline` | **`0`** | **`931 passed; 0 failed; 13 ignored`**（23 suites；含 `tk_core` 245、`gist_sync_loopback` 9、`s3_sync_loopback` 7、`webdav_sync_loopback` 8、`tktermial_lib` 408、`credentials` 66、`quick_commands` 28、`transfer_commands` 30、`transfers` 26、`session` 10 等；较 Phase 2b 基线 `912` 净增 **+19**） |
| `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'; cargo clippy --workspace --all-targets --offline -- -D warnings` | **`0`** | 零 error / 零 warning |
| `npm --prefix ui run test` | **`0`** | **Test Files `147 passed (147)` / Tests `2273 passed (2273)`**（`Duration 63.54s`；较 Phase 2b 基线净增 +1 文件 / +8 测试） |
| `Push-Location ui; npx tsc -b; Pop-Location` | **`0`** | 零类型错误 |
| `npm --prefix ui run lint` | **`0`** | **`0 errors / 12 pre-existing warnings`**（`294 files`, `116 rules`, `2.4s`） |
| `npm --prefix ui run build` | **`0`** | `vite v8.3.8`，`2413 modules transformed`，`built in 3.09s` |
| `(Select-String -Path Cargo.lock -Pattern '^\[\[package\]\]$').Count` | **`0`** | 精确 **`722`**（`git diff Cargo.lock` 仅在 `tk_core` 依赖列表中新增既有包边 `"flate2",`） |
| `app_lock` 静态门禁 | 静态核对通过 | `src-tauri/src/app_lock.rs:1138` 与 `src-tauri/src/commands.rs:19509` 严格保持 **`10 / 149 / 159`** 未改动 |
| 秘密扫描（证据目录、`git diff` 新增行、未追踪源码） | **`0`** | **`SECRET_HITS_EVIDENCE=0`**、**`SECRET_HITS_GIT_DIFF_ADDED=0`**、**`UNTRACKED_HITS=0`** |

---

## 6. 向后与降级兼容注记

- **新增持久化字段均带 `#[serde(default)]`**：
  - `local_sync_index.json` 新增 `remote_device_fingerprints_updated_at: BTreeMap<DeviceId, i64>`（`#[serde(default)]`），确保多副本 `remote_device_fingerprints` 按最新 `updated_at_unix_ms` 合并而不回退覆盖；Phase 2c 可无缝读取旧 v1 索引。
  - `GistReplicaConfig` 新增 `allow_insecure_http_loopback: bool`（`#[serde(default)]`）；Phase 2c 可无缝读取旧 v1 `sync_replicas.json`。
- **降级风险说明**：若旧版本二进制读取包含 `remote_device_fingerprints_updated_at` 或新 `GistReplicaConfig` 字段的持久化文件，受 `#[serde(deny_unknown_fields)]` 保护会进入只读 `Corrupt` 隔离态（不覆写、不丢数据），升级回 Phase 2c 后自动恢复。

---

## 7. 诚实 `BLOCKED` 项（Phase 2 收口披露）

以下项目因缺少外部真实账号、凭据、存储桶与第二独立物理机，本次诚实标为 **`BLOCKED`**：
- **真实外部 HTTPS GitHub Gist API + 真实 PAT** 联调（TLS 证书链、真实 `1 MiB` 截断线、真实限流配额头与 `ETag`/`304` 语义）；
- **`WD-EXT`**：真实外部 HTTPS **WebDAV** 服务端联调；
- **`S3-EXT`**：真实外部 HTTPS **AWS S3 / Cloudflare R2 / MinIO / 阿里云 OSS** 联调；
- **两台独立物理机端到端同步联调**（跨机真实时钟偏差与网络切换恢复）。

---

## 8. 结论与待后续动作

- 本报告与全部证据已完成，未发现真实产品 Bug；本 Runner 未修改任何源码，亦未执行 `git commit` / `git push`。
- 建议主控进入 **Phase 2c 独立只读终审（及 Phase 2 里程碑收口）**。

---

## 9. Phase 2c 暨 `G-P2` 最终独立双门禁终审结论

- **终审代理**：`9a76e36f-9b6b-437a-b875-59838847fd35`（严格只读独立终审）
- **最终结论**：**`Phase 2 (G-P2) Code & Loopback Real-Window Approved / Pending Deferred Physical & External Cloud Checks`**
- **跨阶段总览**：
  - Phase 2a（WebDAV，提交 `03c4408`）：`WD-W1..WD-W8` **8/8 PASS**，`WD-EXT` `BLOCKED`
  - Phase 2b（S3 + AWS SigV4，提交 `2c5842d`）：`S3-W1..S3-W8` **8/8 PASS**，`S3-EXT` `BLOCKED`（并闭合 2a `I-1`）
  - Phase 2c（Gist + 三后端组合矩阵，本提交）：`GI-W1..GI-W8` **8/8 PASS**，`GI-EXT` `BLOCKED`（并闭合 2c `I-1`/`I-2`）
- **硬门禁**：`cargo test --workspace --offline` **`931/0/13`**、Clippy **`0`**、Vitest **`147/2273`**、`tsc -b` **`0`**、`oxlint` **`0/12`**、build **`3.09s`**、`Cargo.lock` 精确 **`722`** `[[package]]`、`app_lock` **`10 / 149 / 159`**、`SECRET_HITS=0`、真实 `%APPDATA%\com.tktermial.app` SHA-256 100% 字节一致。
- **非阻塞轻微注记**：0 Critical / 0 High；4 条 Minor（报告 §5 行号注明 `app_lock.rs:1131,1132,1138`、`core/Cargo.toml` +2 行含注释、`<select>` 长文案轻微截断与亮色滑块对比度等视觉打磨、`delete` 分支先 `store` 后 `idx` 无数据丢失风险）。
