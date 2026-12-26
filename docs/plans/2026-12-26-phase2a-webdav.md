# Phase 2a 实施计划：适配器总接口 + 副本凭据存储 + 同步编排 + WebDAV 适配器

- 日期：2026-12-26
- 版本：**Rev.2**（闭环独立双门禁审查 12 项 finding）
- 状态：待复审通过及用户确认高影响默认决策后启动 TDD
- 设计基准：[2026-12-26-phase2-cloud-backends-design.md](../specs/2026-12-26-phase2-cloud-backends-design.md)（Rev.2）
- 代码基线：`039835a`（`Cargo.lock` **722** 包、`app_lock` 门禁 **`10 / 141 / 151`**、MSRV **`1.90`**）
- 硬性门禁：
  - **`Cargo.lock` 零新增 `[[package]]`**（全任务前后均精确为 **722**）；
  - **`app_lock` 门禁从 `10 / 141 / 151` 演进为 `10 / 149 / 159`**（同步更新 `app_lock.rs` 与 **`commands.rs:19491`**）；
  - 全程不修改真实 `%APPDATA%`；不弱化任何既有安全门禁；严禁跳过 TLS 校验。

### Rev.1 → Rev.2 变更摘要

| Finding | 变更内容 | 闭环位置 |
|---|---|---|
| `F-PROTO-1` | Task 1/3 增加 `space.enc` 并发 `412` 合并、`revoked_devices` 只增不减、`key_epoch` 只升不降、吊销须配轮换风险提示与远端异常态 UI | Task 1、Task 3、Task 4 |
| `F-PROTO-2` | Task 1 冻结 `TKREC1\0\0` 与 `TKDEV1\0`（AAD + HKDF `salt=nonce` + Ed25519 签名范围），为 `LocalSyncIndex` 增加 `#[serde(default)]` 防回放字段与旧 v1 JSON 兼容测试 | Task 1 |
| `F-CONC-1` | Task 1/2 补齐 Phase A→B→C 代数复核（`space_id`/`device_id`/`key_epoch`/`credential_sync_enabled`/`replica_config_epoch`/`vault_session_gen`）、重读 live 合并、`(rev, hash)` CAS 移除 `dirty_queue` 与 `sync_run_in_flight` 互斥测试 | Task 1、Task 2 |
| `F-LOCK-1` | 移除错误文件引用 `data_commands.rs`（实际为 `data_consolidation.rs`）；放弃同步钩子抢 `sync_lock`，改由 Phase A 全序锁全量哈希 diff 覆盖增删改与墓碑 | Task 1、Task 2 |
| `F-GATE-1` | Task 2 显式增补更新 `src-tauri/src/commands.rs:19491`（`141 → 149`）及 `commands.rs:13608-13624` `backup_kind_for` 豁免测试数组（增补 `sync_replicas.json.bak-corrupt-1790000000000`） | §0.1、Task 2 |
| `F-NET-1` | Task 1 强制使用 `reqwest::ClientBuilder::resolve_to_addrs` 锁定已校验 loopback IP 防 DNS rebinding，显式测 `[::1]` 与 `localhost.` | Task 1 |
| `F-PROTO-3` | Task 1 增加 `object_rel_path` 全字段匹配、`TKREC1.key_epoch == entry.key_epoch`、`404` 与失踪活跃设备进 `PartialSuccess` 告警测试 | Task 1 |
| `F-NET-2` | Task 1 增加 `303` 禁改 `PUT`/`PROPFIND`/`MKCOL` 为 `GET`、异常/控制字符/穿越/跨前缀 `Location` 拒收、同源跳转后 Digest 用最终 URI 重算 | Task 1 |
| `F-NET-3` | Task 1 增加 Digest 禁 `qop=auth-int` 与禁降级 `Basic`、`WWW-Authenticate` `4 KiB` 上限/禁重复参数/禁 CR/LF、注明 `md5 0.8.1` `md5::compute`/`md5::Context` API | §0.2、Task 1 |
| `F-NET-4` | Task 1 改为无条件拒收全部 `Event::DocType`、受限/拒收 `Event::GeneralRef`、`<D:href>` 解码防双重编码/`%2f`/`%5c`/`%00`/`\`/`..`/`.`/禁用字符及空间前缀校验 | Task 1 |
| `F-PROTO-4` | Task 1 给 `ConflictEntry` 新增 `#[serde(default)] remote_deleted: bool`，Task 2 修复 `src-tauri/src/sync_commands.rs:2844` 硬编码 `deleted = false` 并补墓碑冲突单测 | Task 1、Task 2 |
| `F-DOC-1` | 修正 `Cargo.lock` 已含 `mime_guess 2.0.5`；`auth_mode=none` 清除 `sealed_credentials_b64`；Task 3 展示 `backup_file` 与打开数据目录；强调 `rustls` provider 在 `build_client` 与 `core` 测试入口幂等安装；补崩溃幂等重传测试 | §0.2、Task 1、Task 2、Task 3 |

---

## 0. 门禁计数与依赖核验清单

### 0.1 新增 IPC 清单（+8 条，全部纳入 `APP_LOCK_GATED_COMMANDS`）

| # | 命令名 | 职责 | 锁屏门禁 |
|---|---|---|---|
| 1 | `sync_replicas_list` | 返回 `sync_replicas.json` 加载态、`paused`、调度器状态、共同自动副本告警、脱敏副本列表与最近同步摘要 | `ensure_unlocked()`（前 600 字符内 + 返回前） |
| 2 | `sync_replica_upsert` | 新增/编辑副本配置（2a 仅允许 `webdav`；DPAPI 封装凭据；编辑留空保留原凭据；`auth_mode=none` 强制清空 `sealed_credentials_b64`） | 同上 |
| 3 | `sync_replica_set_enabled` | 启停指定副本并重算共同自动副本告警 | 同上 |
| 4 | `sync_replica_delete` | 删除本地副本配置（显式不删云端数据；运行中返 `Busy`） | 同上 |
| 5 | `sync_replica_test_connection` | 只读探测（`OPTIONS`/`PROPFIND Depth: 0`），返回能力与脱敏错误类别 | 同上（网络前+后） |
| 6 | `sync_run_now` | 单飞手动同步（可选指定 `replica_id`，默认全部启用副本） | 同上（入口+每请求前+Phase C） |
| 7 | `sync_set_paused` | 暂停/恢复同步调度（原子落盘 `paused`，协作中止在途 Phase B） | 同上 |
| 8 | `sync_replicas_reset_corrupt` | 仅限 `Corrupt` 态 + 确认词 `RESET`/`重置`，备份 `.bak-corrupt-*` 后移除并返回 `{ backupFile }`（运行中返 `Busy`） | 同上 |

- 门禁演进：`APP_LOCK_ALLOWLIST = 10`（不变），`APP_LOCK_GATED_COMMANDS = 141 + 8 = 149`，总注册命令 `= 151 + 8 = 159`。
- 必须同步更新两处静态断言：
  1. `src-tauri/src/app_lock.rs`：`static_handler_classification_covers_all_159_commands`（`10 / 149 / 159`）
  2. **`src-tauri/src/commands.rs:19491`**：`assert_eq!(crate::app_lock::APP_LOCK_GATED_COMMANDS.len(), 149);`

### 0.2 依赖变更精确清单（`core/Cargo.toml`，零新增 `[[package]]`）

```toml
# Phase 2a：WebDAV HTTP 客户端（严格关闭默认特性，避免拉入 aws-lc-rs / encoding_rs / h2 等未锁定包；
# 注：Cargo.lock 已含 mime_guess 2.0.5，但仍不启用 multipart）
reqwest = { version = "0.13", default-features = false, features = ["rustls-no-provider", "json", "stream", "system-proxy"] }
rustls = { version = "0.23", default-features = false, features = ["ring", "std", "tls12"] }
quick-xml = { version = "0.42", default-features = false }
percent-encoding = "2.3"
md5 = "0.8" # 仅用于 RFC 7616 HTTP Digest Auth MD5/MD5-sess；API 为 md5::compute / md5::Context（非 Digest trait）
```

> 必做核验：修改后立即运行 `cargo tree -p core` 与检查 `Cargo.lock` `[[package]]` 总数，必须精确等于 **722**；确认 `aws-lc-rs`/`aws-lc-sys`/`encoding_rs`/`h2`/`cookie_store`/`serde_urlencoded` 均未出现在 `Cargo.lock`。

---

## Task 1（`core/`）：副本凭据存储 + 异步适配器 + WebDAV + 同步编排引擎

**涉及文件**：
- 修改：`core/Cargo.toml`
- 修改：`core/src/sync/mod.rs`（导出新子模块）
- 修改：`core/src/sync/model.rs`：
  - `EXCLUDED_EXACT_OR_PREFIXES` 新增 `"sync_replicas"`、`"sync_replicas.json"`；
  - `ConflictEntry` 新增 `#[serde(default)] pub remote_deleted: bool`（可选 `local_deleted: bool`）；
  - `LocalSyncIndex` 新增 `#[serde(default)]` 字段：`self_manifest_seq: u64`、`device_manifest_seqs: BTreeMap<DeviceId, u64>`、`known_active_devices: BTreeSet<DeviceId>`、`remote_device_fingerprints: BTreeMap<DeviceId, DeviceReplicaFingerprints>`、`monotone_revoked_devices: BTreeSet<DeviceId>`、`space_etag: Option<String>`、`self_manifest_etag: Option<String>`、`replica_config_epoch: u64`。
- 修改：`core/src/sync/crypto.rs`（新增冻结 HKDF #6 `derive_device_manifest_key` 与 `TKDEV1\0` 签名/验签辅助，先随机生成 24B nonce 再派生密钥，不改既有 5 个 HKDF 域）
- 修改：`core/src/sync/scheduler.rs`（演进 `SyncReplicaAdapter` 为零新依赖 `BoxFuture` 异步 trait + `SyncAdapterError` + `ReplicaCapabilities`）
- 新增：`core/src/sync/replicas.rs`（`sync_replicas.json` schema v1、`deny_unknown_fields`、`probe_schema_version_object`、DPAPI 独立域熵 `b"TKtermial/sync/replica-credentials/v1"`、`ReplicaCredentialProtector`、`Zeroizing` 凭据 DTO、`auth_mode=none` 清除密文、损坏 `.bak-corrupt-*` 与只读 `UnsupportedVersion`）
- 新增：`core/src/sync/webdav.rs`（`WebDavAdapter`、`PROPFIND`/`MKCOL`/`PUT`/`GET`/`OPTIONS`、`ETag`/`If-Match`/`If-None-Match` 条件写探测与不可变对象降级、Basic + RFC 7616 Digest auth、`https://` 强制 + `allow_insecure_http_loopback` + `resolve_to_addrs` 防 rebinding + 手工受限重定向器 + 超时/流式上限 + `quick-xml` 严格防护）
- 新增：`core/src/sync/engine.rs`（`TKREC1\0\0` 记录信封与 `TKDEV1\0` 设备清单编解码、路径全字段校验、Phase A 全量内容哈希 diff、`space.enc` 合并与单调保护、`404`/失踪活跃设备 fail-closed、SEC-1 `HostBinding::legacy`、凭证库锁定跳过凭证、共同自动副本检测、脱敏摘要）
- 新增集成测试：`core/tests/webdav_sync_loopback.rs`（基于 `tokio::net::TcpListener` 的真实进程内 HTTP WebDAV loopback server）

**TDD 步骤**：
1. **红灯**：先写以下单元与集成测试：
   - `model.rs`：旧 Phase 1b `local_sync_index.json` v1（缺失全部新 `#[serde(default)]` 字段）与旧 `ConflictEntry`（缺 `remote_deleted`）反序列化兼容测试；
   - `replicas.rs`：DPAPI 往返、域熵隔离（`local-root-key/v1` 解密必败）、`Debug` 脱敏、`deny_unknown_fields`、`auth_mode=none` 强制清空 `sealed_credentials_b64`、`Corrupt` 备份重置、`UnsupportedVersion` 禁重置、重解析点拒收；
   - `crypto.rs`：`derive_device_manifest_key` 向量与域分离、`TKDEV1\0` AAD 篡改与偏移 `0..(61+ct_len)` Ed25519 验签失败；
   - `webdav.rs` URL 与 DNS rebinding：拒公网/私网 `http://`、`0.0.0.0`、`user:pass@`、`?query`、`#frag`、`..` 前缀；放行 `[::1]`、`127.0.0.1`、`localhost.` 且验证通过 **`ClientBuilder::resolve_to_addrs`** 锁定地址；
   - `webdav.rs` 重定向：拒跨源 `302`（`Authorization` 不发往第二端口）、拒 HTTPS→HTTP 降级、拒 `303` 将 `PUT`/`PROPFIND`/`MKCOL` 改为 `GET`、拒空/含控制字符/穿越 `..`/跨空间前缀 `Location`、验证同源重定向后 Digest **使用最终 URI 重算**；
   - `webdav.rs` Digest Auth（`md5::compute`/`md5::Context` + `sha2`）：RFC 7616 `MD5`/`MD5-sess`/`SHA-256`/`SHA-256-sess` 向量、`qop=auth`、`stale=true` 最多重试 1 次、拒 `qop=auth-int`、用户选 `digest` 收到 `Basic` 返 `Auth`（禁降级）、拒 `WWW-Authenticate` 超 `4 KiB`/重复参数/CR/LF；
   - `webdav.rs` XML 与 `<D:href>`：无条件拒收全部 `Event::DocType`、拒收未知/自定义 `Event::GeneralRef`（仅允许预定义实体与合法数字字符引用）、`4 MiB` / `50,000` 节点 / 深度 `16` 上限；`<D:href>` 拒双重编码（`%252e%252e`）、`%2f`、`%5c`、`%00`、`\`、`..`、`.`、禁用字符与跨空间前缀；
   - `engine.rs`：`TKREC1\0\0` 零明文扫描（含无 `record_id`/`setting_key`/`historyKey`）、`object_rel_path` 全字段匹配、`TKREC1.key_epoch == entry.key_epoch`、`manifest_seq` 防回放、`monotone_revoked_devices` 只增不减、`key_epoch` 只升不降、`space.enc` `412` 重读并集、已签名引用 `404` / 失踪已知活跃设备进 `PartialSuccess`、已 PUT 对象但未更新 manifest 时的幂等重传。
2. **绿灯（最小实现）**：
   - 在 `WebDavAdapter::build_client`（以及 `core` 集成/单元测试初始化入口）幂等执行 `let _ = rustls::crypto::ring::default_provider().install_default();`；
   - `reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(30))`，回环 HTTP 场景必须调用 `resolve_to_addrs`；
   - 实现 `send_with_safe_redirect`、`read_body_bounded`（`response.chunk().await`）、只读 `test_connection`、`ensure_collection_chain`、`PROPFIND` 严格流式解析、RFC 7616 Digest、以及 `engine.rs` 全链路编排。
3. **真实进程内 WebDAV Loopback 集成测试**（`core/tests/webdav_sync_loopback.rs`）：
   - 覆盖双模拟设备 A/B 端到端收敛、云端字节零明文抽查、SEC-1 `LegacyUnconfirmed` + `target == None`、凭证并发冲突与 `host-owned` 禁 `keep_both`、条件写忽略降级不可变对象、Basic/Digest/`401`/`403`/`429`/断连恢复、跨源 `302`/`303` 拒收、`DocType`/`GeneralRef`/双重编码 `<href>` 拒收、`404`/失踪设备告警、`space.enc` `412` 合并与崩溃后幂等重传。
4. **局部校验**：
   - `cargo test -p core --lib sync`
   - `cargo test -p core --test webdav_sync_loopback`

---

## Task 2（`src-tauri/`）：8 条受控 IPC + Phase A/C 代数复核 + 墓碑冲突修复

**涉及文件**：
- 修改：`src-tauri/src/commands.rs`：
  - `AppState` 新增 `sync_run_in_flight: Arc<AtomicBool>` 与叶子短锁 `sync_runtime_state: Arc<Mutex<SyncRuntimeState>>`；
  - **`commands.rs:19491`** 门禁静态断言：`assert_eq!(crate::app_lock::APP_LOCK_GATED_COMMANDS.len(), 141);` → **`149`**；
  - **`commands.rs:13608-13624`** `backup_kind_for` 豁免回归数组增补 `"sync_replicas.json.bak-corrupt-1790000000000"`。
- 修改：`src-tauri/src/sync_commands.rs`：
  - 新增 8 条 IPC 实现与 `#[tauri::command]` 封装、`SyncRuntimeState`、`SyncRunGuard` RAII、脱敏 DTO 与扩展固定短语错误码；
  - **Phase A** 持全序锁对 live 业务库与 `local_sync_index.records` 做全量内容哈希 diff 生成待推送与墓碑（**绝不修改 `store_commands.rs` 或 `data_consolidation.rs` 抢 `sync_lock`**）；
  - **Phase C** 重取全序锁后强制复核 `ensure_unlocked()`、`vault_session_gen` 及 `(space_id, device_id, key_epoch, credential_sync_enabled, replica_config_epoch)`；不一致丢弃拉取返 `Conflict`；重读 live 业务库合并；仅在 `pushed (rev, hash) == live_local (rev, hash)` 时 CAS 移除 `dirty_queue`；
  - `sync_leave_local_space`、`sync_reset_corrupt_index`、`sync_rotate_passphrase_or_key`、`sync_set_credential_sync`、`sync_replica_upsert`、`sync_replica_delete`、`sync_replicas_reset_corrupt` 在 `sync_run_in_flight == true` 时返 `Busy`；
  - **修复 `sync_commands.rs:2844`**：将 `decrypt_record(..., false, ...)` 改为使用 `entry.remote_deleted`，打通墓碑冲突裁决。
- 修改：`src-tauri/src/app_lock.rs`（`APP_LOCK_GATED_COMMANDS` 由 `141` 扩为 **`149`**，更新测试断言 **`10 / 149 / 159`**）
- 修改：`src-tauri/src/lib.rs`（注册 8 条新命令，总计 **159**）

**TDD 步骤**：
1. 写单测：`app_lock` 门禁 `10 / 149 / 159` + `commands.rs:19491` 同步通过、`backup_kind_for` 豁免 `sync_replicas.json.bak-corrupt-1790000000000`、锁定态全 8 条 IPC 返 `app_locked`、DTO 零密码回显、`auth_mode=none` 清除密文、`sync_replicas_reset_corrupt` 拒 `UnsupportedVersion`；
2. 专项并发/TOCTOU 测试：Phase B 途中锁屏取消、Phase B 途中 `vault_session_gen` 变更跳凭证、Phase B 途中空间/纪元/`replica_config_epoch` 变更丢弃返 `Conflict`、Phase B 途中业务库二次编辑不误删 `dirty_queue`、`sync_run_in_flight` 并发调 `sync_run_now`/`sync_rotate_passphrase_or_key`/`sync_leave_local_space`/`sync_replica_delete` 返 `Busy`；
3. 墓碑冲突裁决单测：修复 `sync_commands.rs:2844` 后验证 `remote_deleted = true` 的 `ConflictEntry` 经 `sync_conflict_resolve(KeepRemote)` 正确验真 AAD 并应用墓碑。
4. 最小实现并跑通：
   - `cargo test -p tktermial --lib app_lock`
   - `cargo test -p tktermial --lib sync_commands`
   - `cargo test -p tktermial --lib commands::`（覆盖 `commands.rs:13608` 与 `19491`）

---

## Task 3（`ui/`）：「云端同步副本（WebDAV）」设置页交互

**涉及文件**：
- 修改：`ui/src/features/sync/api.ts`（新增 8 条 IPC 强类型封装、DTO 与新错误码映射，零 `localStorage`/`sessionStorage`）
- 修改：`ui/src/features/sync/syncStore.ts`（新增纯内存 `replicasSnapshot`、`syncRunning` 瞬态；`clearTransientOnLock()` 清空副本列表与草稿并递增 `lockEpoch`）
- 修改：`ui/src/features/settings/SyncAndBackupSection.tsx`（新增「云端同步副本（WebDAV）」分区）
- 修改：`ui/src/i18n/zh-CN.json`（术语严格使用「主机」）
- 新增/修改 CSS：复用既有 `.sync-card` / `.sync-banner` / `.settings-switch-input` / `--color-*` token（无原生弹窗、无硬编码明暗色）
- 新增单测：`ui/src/features/sync/__tests__/webdavReplicas.test.tsx`

**UI 必备要素**：
- 顶部状态徽标（语义色 + 图标 + 文本）：空闲 / 同步中 / **部分成功（绝不显示「已同步」）** / 失败 / 等待网络 / 凭证库未解锁 / 已暂停；
- 无共同自动副本告警横幅（「仅局域网或快照可迁移」）；
- **远端 `space.enc` 异常态提示**：缺失/损坏/未来协议版本只读保护 + 吊销设备须配合轮换根密钥的风险说明 + 索引损坏重置后可重加空间重建指引；
- 副本列表：名称、WebDAV、启用开关（`settings-switch-input`）、认证方式、`hasCredentials`、最后同步时间、能力标签（条件写 / 仅不可变对象）、最近脱敏错误类别；操作：测试连接、编辑、删除（确认框明示仅删本机配置）；
- 添加/编辑表单：名称、WebDAV 地址（`https://`）、前缀、认证方式（自动/Basic/Digest/无；切为「无」明确提示将清除已保存凭据）、用户名、密码（留空保持不变）、**显式开关 `允许本机回环明文 HTTP（仅限 localhost / 127.0.0.1 / ::1）`**（默认关）；
- 主操作栏：「立即同步」「暂停 / 恢复」；`sync_replicas.json` 为 `corrupt` 时提供确认词 `RESET`/`重置` 备份重置，**重置成功后展示 `backupFile`（`.bak-corrupt-*` 文件名）与「打开数据目录」按钮指引**（对齐 Phase 1b `sync_commands.rs`）；`unsupported_version` 只读禁重置；
- 锁屏立即清零密码草稿与内存快照，全部异步回调与 `finally` 校验 `isGuardValid(startEpoch)`。

**校验**：
- `npm --prefix ui run test`
- `npm --prefix ui run typecheck`

---

## Task 4：全量门禁 + 真实 WebView2 + 独立 Python WebDAV 回环验收矩阵

### 4.1 静态与构建门禁
1. `Cargo.lock` 校验：`[[package]]` 数量精确等于 **722**（无 `aws-lc-rs`/`encoding_rs`/`h2`）。
2. `cargo test --workspace`（全绿，零新增 warning）。
3. `cargo clippy --workspace --all-targets -- -D warnings`。
4. `npm --prefix ui run lint`、`npm --prefix ui run typecheck`、`npm --prefix ui run test`、`npm --prefix ui run build`。
5. 门禁确认：`app_lock.rs` 与 `commands.rs:19491` 均为 **`10 / 149 / 159`**，且 `commands.rs:13608` 豁免 `sync_replicas.json.bak-corrupt-*`。

### 4.2 隔离真实 WebView2 端到端验收矩阵（`WD-W1..WD-W8`）

使用两个独立隔离临时数据目录（独立 `WEBVIEW2_USER_DATA_FOLDER`）+ 独立 Python WebDAV 回环服务，**严禁触碰真实 `%APPDATA%`**：

| 用例 | 验证内容 | 通过标准 |
|---|---|---|
| `WD-W1` | 添加 WebDAV（`allow_insecure_http_loopback=true`）、测试连接、保存；非回环 `http://` 拒绝；切 `auth_mode=none` 清除凭据 | 只读探测成功且零业务写入；公网/私网 `http://` 报错；`sync_replicas.json` 中 `sealed_credentials_b64` 清空 |
| `WD-W2` | 双隔离设备经同一 WebDAV 推拉收敛（主机、分组、设置、传输历史、凭证+TOTP） | 两端一致，状态/计数/时间正确；**云端字节抽查零明文**（无主机名、用户名、密码、TOTP secret、`setting:`、`historyKey`、`record_id`） |
| `WD-W3` | SEC-1 与冲突/墓碑语义：`host-owned` 凭证 + TOTP 导入；双端并发改同一凭证；墓碑冲突 `KeepRemote` | 导入端 `legacy_unconfirmed` + `target == None`；并发出冲突无「应用到全部」，`host-owned` 禁 `keep_both`；墓碑冲突正常裁决 |
| `WD-W4` | Basic / Digest auth + 故障矩阵（`401`/`403`/`429`/断连恢复/`404`/失踪设备） | 错误分类精确、脱敏无密码/URL；`404`/失踪设备必标 `partial_success` 绝不显示「已同步」；恢复后收敛 |
| `WD-W5` | 条件写不支持降级 + `space.enc` `412` 合并 + 远端未来版本提示 | 降级不可变对象无丢写；并发不丢设备注册；未来版本只读禁写 |
| `WD-W6` | `app_lock` 锁屏拦截与 TOCTOU 恢复 | 锁屏清草稿、IPC 全返 `app_locked`、在途同步取消不落盘；并发 `rotate`/`leave` 返 `busy` |
| `WD-W7` | 凭证库未解锁行为 + 损坏 `sync_replicas.json` 重置指引 | 锁库跳过凭证保留非凭证并提示 `vault_locked`；损坏态确认重置后展示 `.bak-corrupt-*` 文件名与打开数据目录按钮 |
| `WD-W8` | 亮/暗双主题、`1024×680` 窄窗目视、`%APPDATA%` 零变化、截图审查 | 无截断/溢出/重叠、标准 `settings-switch-input`、术语全「主机」、真实 `%APPDATA%` 零变化 |

### 4.3 真实环境收尾提示

按上位规范 §12.3 门禁：自动化与隔离回环 WebView2 验收通过后，仍需在**用户自有真实 HTTPS WebDAV 服务器**上完成 TLS、路径前缀、条件写、权限错误与恢复实测，方可判定 WebDAV 后端正式通过。
