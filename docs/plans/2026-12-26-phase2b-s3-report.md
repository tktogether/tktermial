# Phase 2b（S3 兼容对象存储适配器 + AWS SigV4 签名）隔离真机验收报告

- 日期：2026-12-26
- 批次：Phase 2b Task 4（`S3-W1..S3-W8` 隔离真实 WebView2 窗口验收 + 全量门禁 + 视觉审查）
- 计划依据：[2026-12-26-phase2b-s3.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-26-phase2b-s3.md)（Rev.2）
- 参考报告：[2026-12-26-phase2a-webdav-report.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-26-phase2a-webdav-report.md)
- 总体结论：**`S3-W1..S3-W8` 全部 `PASS`（未发现真实产品 Bug；全量本地门禁全绿，19 张关键 PNG 全部经 `read_file` 目视核查通过！）。**
  - **`S3-W1`..`S3-W8`**：全部 **`PASS`**（独立 Python SigV4 验签器累计 **`59 ok / 0 fail`**，跨源 `302` 第二端口 **`0` 请求**，云端对象与 Key **`plaintext_hits=0`**，控制台错误 **`[]`**，未捕获异常 **`[]`**）；
  - 真实外部 HTTPS **AWS S3 / Cloudflare R2 / MinIO / 阿里云 OSS** 及双独立物理机联调：**`BLOCKED`（无外部账号/桶/凭据与第二物理机）**。
- 安全与红线遵守：**Task 4 验收阶段未修改任何源码文件**（`core/`、`src-tauri/`、`ui/`、`Cargo.toml`、`Cargo.lock`、`ui/package.json`、`src-tauri/tauri.conf.json` 零改动），未执行 `git commit` / `git push`，真实 `%APPDATA%\com.tktermial.app` 三文件前后 SHA-256 字节零变化。

---

## 1. 产品 Bug 与脚本修正说明

- **真实产品 Bug**：**无（0 个）**。
- **验收脚本修正记录（非产品问题）**：
  1. `S3-W4` 初轮通过 `test_connection`（HTTP `HEAD`）测试 `<Error><Code>SignatureDoesNotMatch</Code>` 时返回 `permission`：按 **RFC 9110**，`HEAD` 响应线协议不含响应体，故无 XML `<Code>` 可读而退回 `map_http_status(403) -> permission`。修正脚本改用带响应体的 `GET` / `sync_run_now` 注入并校验全部 7 个 XML `<Error><Code>`（同时保留 `HEAD 403 -> permission` 断言），全部精准通过。
  2. `S3-W5` 初轮等待徽章状态仅匹配 `'failed'`：实际上 `engine.rs:1655-1659` 在 `put_device_manifest` 返回 `Unsupported` 时按设计 fail-closed 保留 `dirty_queue`、记录 `uncommitted_uploaded_count = 1`、设 `last_error_code = "unsupported"`，并因其他步骤未崩而将调度状态置为 `partial_success`。修正脚本同时接受 `failed | partial_success` 后，严格验证 `lastErrorCode == "unsupported"` 且 `manifest.enc` 字节与 ETag 零覆写。
  3. `S3-W6` 锁屏后设置对话框自动关闭，脚本补充 `?? null` 判空与 `open_settings_sync(cdp_a)` 后完整通过。

---

## 2. 隔离环境与安全基线证明

### 2.1 构建与运行环境
- OS / Runtime：Windows + WebView2 + Python `3.14.7`（`websocket-client 1.9.2`）
- 隔离配置（未改动 `src-tauri/tauri.conf.json`）：
  - 设备 A：`D:\dev-env\tmp\tk-accept-p2b-20261226\tauri-isolated.json`（`identifier = "com.tktermial.app.acceptp2b"`，`WEBVIEW2_USER_DATA_FOLDER = ...\wv2-a`，CDP `9251`）
  - 设备 B：`D:\dev-env\tmp\tk-accept-p2b-20261226\tauri-isolated-b.json`（`identifier = "com.tktermial.app.acceptp2b2"`，`WEBVIEW2_USER_DATA_FOLDER = ...\wv2-b`，CDP `9252`）
- 隔离构建：`$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'`；`node node_modules\@tauri-apps\cli\tauri.js build --debug --no-bundle --config ...`（**`EXIT_A=0`, `EXIT_B=0`**，耗时 `1m8s`，日志 `build-isolated.log`）。
- 轻量 Python S3 兼容 loopback 服务端：`D:\dev-env\tmp\tk-accept-p2b-20261226\s3_server.py`（绑定 `127.0.0.1:0` 随机主端口 + 跨源 `302` 陷阱第二端口，**独立完整校验 AWS SigV4 签名**，支持 `HEAD`/`GET`/`PUT`/`DELETE`、`ListObjectsV2` 强制 `max-keys=1` 分页、STS `x-amz-security-token` 必选/禁用校验、`If-None-Match: *` 与 `If-Match` 条件写、非对称 `501`/`400`/`412` 故障注入、XML `<Error><Code>`、`<DocType>` 注入、失踪活跃设备、延迟钩子、对象与 Key 零明文扫描，**严格脱敏零秘密日志**）。共存测试复用 `D:\dev-env\tmp\tk-accept-p2a-20261226\webdav_server.py`（独立随机端口）。
- 验收证据目录：`D:\dev-env\tmp\tk-accept-p2b-20261226\`
  - `s3_server.py`、`accept_p2b.py`、`results.json`、`accept_p2b.log`、`build-isolated.log`、`rust-gates.log`、`ui-gates.log`
  - `shots\`（共 **19 张 PNG**，全部已通过 `read_file` 目视审查）
- 进程、端口与隔离目录清理：
  - 全部启动过的精确 PID（`[10108, 36484, 14984, 28720, 8436, 28228, 35744, 9160, 33960, 33856]`，最终轮为 `[33960, 33856]`）经复核均已停止；
  - 端口 `9251` / `9252` 复核完全空闲（无监听、无 `OwningProcess`）；
  - 4 个隔离目录（`%APPDATA%` 与 `%LOCALAPPDATA%` 下 `com.tktermial.app.acceptp2b` / `com.tktermial.app.acceptp2b2`）均已清除（`exists=False`）。

### 2.2 真实 `%APPDATA%\com.tktermial.app` 前后 SHA-256 零变化证明

| 文件 | 运行前大小 | 运行前 SHA-256 | 运行后大小 | 运行后 SHA-256 | 结论 |
|---|---:|---|---:|---|---|
| `bookmarks.json` | 10365 B | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 10365 B | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 字节零变化 |
| `known_hosts` | 1769 B | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 1769 B | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 字节零变化 |
| `vault.json` | 4630 B | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 4630 B | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 字节零变化 |

---

## 3. `S3-W1..S3-W8` 逐项验收矩阵

| 编号 | 状态 | 关键实测证据 | 对应截图 |
|---|---|---|---|
| **S3-W1** | **PASS** | ① 非回环 `http://public.example.invalid` 被 UI 拒收；RFC1918 私网 `http://192.168.1.10:9000` 被后端拒收（`tls`）；回环 HTTP + `pathStyle=false` 被后端拒收（`unsupported`）；② 勾选回环 HTTP 自动联动强制 **`pathStyle=true` 且禁用取消**（含提示文案）；③ 只读探测服务端仅收 **`["HEAD", "HEAD"]`**，**`writes_count=0`**，独立 **SigV4 验签 `2 ok / 0 fail`**，能力标签含 `SigV4` 与 `分页列举`；④ 输入 `US-EAST-1` 保存后归一化为 **`us-east-1`**，`hasCredentials=true`，DTO/DOM 零 AK/SK/Token 回显；⑤ `.settings-switch-input` 符合 sr-only 规范（开态 `rgb(168, 72, 31)`/`afterLeft=23px`，关态 `rgb(30, 38, 34)`/`afterLeft=3px`）；禁用态编辑名称保留 **`enabled: false`**。 | `s3_w1_form_probe.png`、`s3_w1_replica_added.png` |
| **S3-W2** | **PASS** | ① 双隔离设备 A/B 经 loopback S3（强制 `max-keys=1`）推拉收敛：云端 `8` 对象、`paginated_list_calls=3`、**`sigv4_ok=35 / sigv4_fail=0`**；② **`I-1` 实证**：B 在 A 首推前连续空同步 2 次（期间保持默认 `30`），随后 A 推送并二次同步 → 最终 **`A=45, B=45`**（且前两轮调试中 `device_a < device_b` 如 `74bf3703-... < e9e57405-...` 同样精确收敛为 `45`！）；③ 主机、分组、凭证、TOTP 完整收敛，**SEC-1 `host-owned` 严格保持 `binding_state = "legacy_unconfirmed"` 与 `bound_target = null`**；④ 云端全部对象字节与 Key **`plaintext_hits=0`**。 | `s3_w2_device_a_pushed.png`、`s3_w2_device_b_converged.png` |
| **S3-W3** | **PASS** | ① 编辑表单锁定类型下拉框（`disabled=true` 并显示锁定提示）；② STS `session_token` 保存后列表显示琥珀色 `含临时 Token`，服务端验签确认 `x-amz-security-token` 纳入 SigV4；留空编辑名称保留 `hasSessionToken=true`；③ **先填新 AK/SK 再勾选 `clearSessionToken`：AK/SK DOM 输入完好保留未擦除**，仅 Token 输入清空并禁用；④ 勾选清除并保存后 `hasSessionToken=false`，服务端确认线协议无 `x-amz-security-token`；⑤ HTTPS `virtual-hosted-style` 下含 `.` bucket 显示 TLS 通配证书警告；⑥ **四要素换源**（`origin` / `bucket` / `region` / 同源 `pathStyle`）留空 AK/SK 时 UI 即时告警阻断，后端 `upsert` 与 `test_connection` **8/8 精确返 `missing_credentials`** 且原 `sync_replicas.json` 密文字节未变。 | `s3_w3_sts_badge.png`、`s3_w3_clear_token_preserves_ak_sk.png`、`s3_w3_scope_changed_blocked.png` |
| **S3-W4** | **PASS** | ① XML `<Error><Code>`（经 `GET`/`sync_run_now`）全精准映射且零回显 `<Message>`（`SENSITIVE_LEAK_CANARY` 未泄漏）：`AccessDenied -> permission`、`SignatureDoesNotMatch -> auth`、`InvalidAccessKeyId -> auth`、`ExpiredToken -> auth`、`NoSuchBucket -> not_found`、`SlowDown -> rate_limited`、`RequestTimeTooSkewed -> clock_skew`（UI 显示完整中文校准时钟与 Token 提示）、`HEAD 403 -> permission`；② 跨源 `302` 返 `unsupported` 且第二陷阱端口 **`0` 请求**；③ `<DocType>` Error XML 与 `<DocType>` `ListObjectsV2` XML 均拒收返 **`corrupt`**；④ 失踪活跃设备显示琥珀色 **`⚠ 部分成功`**，不含「已同步」；故障清除后恢复 `idle`。 | `s3_w4_clock_skew.png`、`s3_w4_error_permission.png`、`s3_w4_partial_success.png` |
| **S3-W5** | **PASS** | **非对称条件写（`F-1` / `F-10`）实证**：① 注入 `put_record` `If-None-Match: *` 返回 `501` → 仅降级 `If-None-Match` 并无条件重试成功（`record_put_inm_star_501=3, record_put_retry_without_inm=3`），**紧接着 `manifest.enc` 写入仍发送 `If-Match: <etag>`（`manifest_put_saw_if_match_after_record_501=5`）**；② `manifest.enc` `If-Match` 遇 `501` fail-closed 返 **`unsupported`**，`manifest.enc` 未被覆写（UI 显示 `未提交上传 1` 与 S3 跨区域 `301/307` 提示）；③ `manifest.enc`/`space.enc` `If-Match` 遇 `400` fail-closed 返 **`unsupported`**，未被覆写；④ `If-Match` 单次 `412` 重试合并成功；⑤ `NoSuchKey` 探测返 `reachable=true, hasSpaceManifest=false`，`NoSuchBucket` 返 `not_found`。 | `s3_w5_if_match_fail_closed.png` |
| **S3-W6** | **PASS** | ① 暂停/恢复切换准确更新 `paused` 徽章并禁用「立即同步」；② 锁屏覆盖不透明 `AppLockOverlay`，**全部 24 条 `sync_*` IPC 24/24 返回 `app_locked`**，解锁后表单关闭且 AK/SK/SessionToken 草稿全部清空、无幽灵 `syncing`；③ 在途 `sync_run_now` 阻塞于 S3 `GET` 时并发 `sync_replica_delete` 与 `sync_run_now` 均返 **`busy`**，在途锁屏中止后解锁无幽灵 `syncing`；④ **WebDAV + S3 双副本共存**：列表并存 `[s3, web_dav]`，`overlapStatus="ok"`，独立启用开关互不影响。 | `s3_w6_paused.png`、`s3_w6_locked_overlay.png`、`s3_w6_coexist_webdav_s3.png` |
| **S3-W7** | **PASS** | 删除本地 S3 副本确认框精确明示「确定要移除副本『Local-S3-A』吗？仅删除本机配置，不会删除云端密文。」；确认后本机移除，**Python S3 服务端对象数严格保持 `11 -> 11`（`DELETE` 请求数 `0`）**，共存 WebDAV 副本完好保留。 | `s3_w7_delete_confirm.png` |
| **S3-W8** | **PASS** | 亮/暗双主题 × `1440×900` / `1024×680` 四组截图经 `read_file` 逐张核查：零横向溢出（`scrollWidth == clientWidth == 638`、`cardOverflow=false`）、术语严格使用「主机」（`hasHost=true, hasServer=false`）、`localStorage`/`sessionStorage` **`storage_secret_hits=0`**、`console_errors=[]`、`exceptions=[]`。 | `s3_w8_dark_1440x900.png`、`s3_w8_dark_1024x680.png`、`s3_w8_light_1440x900.png`、`s3_w8_light_1024x680.png` |

---

## 4. 全部 19 张截图清单与 `read_file` 目视审查结论

全部截图位于 `D:\dev-env\tmp\tk-accept-p2b-20261226\shots\`，均已通过 `read_file` 逐张亲眼核查：

- `s3_w1_form_probe.png`（85,178 B）：S3 表单、回环勾选框自动强制并禁用取消 `Path-Style` 寻址（含说明文案）、绿框只读探测成功，零溢出。
- `s3_w1_replica_added.png`（89,508 B）：已保存 S3 副本卡片清晰显示 `S3` / `已保存凭证` / `Path-Style`、`Region: us-east-1`、`认证方式: SigV4`。
- `s3_w2_device_a_pushed.png`（90,679 B）、`s3_w2_device_b_converged.png`（89,772 B）：A 推送 5 / B 拉取 5 摘要精确清晰；仅见既有 monospace 摘要行 `uncommi / tted=0` 词中断行（非阻塞 polish）。
- `s3_w3_sts_badge.png`（90,520 B）：琥珀色 `含临时 Token` 徽章清晰辨识。
- `s3_w3_clear_token_preserves_ak_sk.png`（89,654 B）：勾选清除后 `AK`/`SK` 输入内容完整保留，仅 `Session Token` 输入灰显禁用并清空。
- `s3_w3_scope_changed_blocked.png`（99,934 B）：更改 Bucket 后即时展示琥珀色四要素换源告警并阻断保存/探测。
- `s3_w4_clock_skew.png`（117,204 B）：红色 `× 失败` 徽章与中文时钟校准/Token 过期提示准确完整，零 canary 泄漏。
- `s3_w4_error_permission.png`（99,264 B）：`远端拒绝访问（403 权限不足）。` 清晰准确。
- `s3_w4_partial_success.png`（108,828 B）：琥珀色 `⚠ 部分成功` 徽章醒目，未出现「已同步」。
- `s3_w5_if_match_fail_closed.png`（126,631 B）：琥珀色 `⚠ 部分成功`、`未提交上传 1`、`error_code=unsupported` 与 S3 跨区域 `301/307` 提示完整清晰。
- `s3_w6_paused.png`（93,259 B）：`已暂停` 徽章、「立即同步」灰显禁用、按钮切换为「恢复同步」。
- `s3_w6_locked_overlay.png`（28,615 B）：全屏不透明 `AppLockOverlay` 完整遮蔽界面。
- `s3_w6_coexist_webdav_s3.png`（124,574 B）：`Local-S3-A`（`S3`/`Path-Style`/`SigV4`）与 `Local-WebDAV-Coexist`（`WebDAV`/`Basic`）并存展示清晰整齐（注：在途锁屏中止后 `最近错误` 更新为 `应用已锁定`，下方 `脱敏摘要` 保留上次已完成的 `not_found` 摘要，系未完成轮次所致，非阻塞可观察点）。
- `s3_w7_delete_confirm.png`（102,858 B）：稳态不透明确认框，精确提示「仅删除本机配置，不会删除云端密文。」与红色 `仅删除本机配置` 按钮。
- `s3_w8_dark_1440x900.png`（137,447 B）、`s3_w8_dark_1024x680.png`（104,890 B）、`s3_w8_light_1440x900.png`（142,522 B）、`s3_w8_light_1024x680.png`（108,536 B）：暗色/亮色与窄窗均零溢出/零裁切，术语严格使用「主机」，双副本列表清晰可读。

**非阻塞轻微视觉打磨建议（延续 Phase 2a）**：
1. 摘要行 `uncommi / tted=0` 词中断行；
2. 失败态同一错误文案在 `panelError` / `lastError` / 副本卡片三处重复显示；
3. 亮色模式下开态 `.settings-switch-track::after` 深炭色方块滑块对比度可后续微调；
4. 在途锁屏中止更新 `lastErrorCode` 后，旧 `lastRedactedSummary` 未清空/标注「上次已完成摘要」。

---

## 5. 最终全量本地门禁实测结果

| 门禁命令 | 退出码 | 实测结果 |
|---|---:|---|
| `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'; cargo test --workspace --offline` | **`0`** | **`912 passed; 0 failed; 13 ignored`**（含 `tk_core` 241、`s3_sync_loopback` 7、`webdav_sync_loopback` 8、`tktermial_lib` 402、`session` 10、`transfer_commands` 30、`transfers` 26 等；较 Phase 2a 基线 `887` 净增 **+25**） |
| `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'; cargo clippy --workspace --all-targets --offline -- -D warnings` | **`0`** | 零 error / 零 warning（仅既有依赖 `proc-macro-error2 v2.0` future-incompat 提示） |
| `npm --prefix ui run test` | **`0`** | **Test Files `146 passed (146)` / Tests `2265 passed (2265)`**（较 Phase 2a 基线净增 +1 文件 / +12 测试） |
| `Push-Location ui; npx tsc -b; Pop-Location` | **`0`** | 零类型错误 |
| `npm --prefix ui run lint` | **`0`** | **`0 errors / 12 pre-existing warnings`**（`293 files`, `116 rules`） |
| `npm --prefix ui run build` | **`0`** | `vite v8.3.8`，`2413 modules transformed`，`built in 1.41s` |
| `(Select-String -Path Cargo.lock -Pattern '^\[\[package\]\]$').Count` | **`0`** | 精确 **`722`**（`git diff Cargo.lock` 仅新增既有包依赖边 `"hmac 0.13.0",`；未引入 `aws-lc-rs`/`aws-lc-sys`/`encoding_rs`/`h2`/`cookie_store`/`serde_urlencoded`；注：`chrono`/`time` 为项目既有传递依赖，本轮未新增） |
| `app_lock` 静态门禁 | 静态核对通过 | `src-tauri/src/app_lock.rs:1131-1132` 与 `src-tauri/src/commands.rs:19509` 严格保持 **`10 / 149 / 159`** 未改动 |
| 秘密扫描（`git diff` 与证据目录） | **`0`** | **`SECRET_HITS_EVIDENCE=0`**；`git diff` 命中的 6 处均为合成测试占位符（`AKIANEW2`、`AKIAOLD1`、`AKIASECOND`、`AKIASECRETKEYTEST`、`AKIASECRETKEYTEST123`、`AKIATEST`），未追踪文件为 AWS 官方向量 `AKIAIOSFODNN7EXAMPLE`（`core/src/sync/s3.rs:1481`）与测试占位符 `AKIAEXAMPLE123`（`s3Replicas.test.tsx:192,213`）、`AKIA-LOOPBACK-TEST`（`s3_sync_loopback.rs:50`），**零真实凭据/零真实主机** |

---

## 6. 诚实 `BLOCKED` 项（发版前必补）

以下项目因缺少外部真实账号、存储桶/凭据与第二物理机，本次诚实标为 **`BLOCKED`**：
- **真实外部 HTTPS AWS S3** 联调（TLS 证书链、`virtual-hosted-style`、真实 `If-Match`/`If-None-Match` 语义与错误恢复）；
- **真实外部 HTTPS Cloudflare R2** 联调（`region=auto` 签名、R2 条件写与分页边界）；
- **真实外部 HTTPS MinIO** 联调（`path_style`、子路径前缀、自定义 CA/系统根证书校验）；
- **真实外部 HTTPS 阿里云 OSS** 联调（`virtual-hosted-style`、OSS 条件写兼容与错误 XML 映射）；
- **两台独立物理机端到端同步联调**（跨机真实时钟偏差与网络切换恢复）。

---

## 7. 最终独立双门禁终审结论

- **终审代理**：`3ddabaf9-7625-4c4f-8f4f-840224d28857`（只读独立终审）
- **最终结论**：**`Code & Loopback Real-Window Approved / Overall Phase 2b pending deferred physical & external checks`**
- **Data Operation Gate**：**✅（代码与回环真机范围全项成立；`S3-EXT` 与物理 Explorer 前台聚焦保持 `BLOCKED` / `⚠️`）**
- **Minor `D-1`**：已修正上表秘密扫描行精确占位符列表。

---

## 7. 待后续动作

- 本报告与全部证据已完成；建议由主控进入 **Phase 2b 独立只读终审**，终审通过后再由主控执行本地提交（本 Runner 未执行任何 `git commit` / `git push`）。
