# Phase 2c 实施计划：GitHub Gist 包级分片适配器 + 多后端组合矩阵 + Phase 2 里程碑收口

- 日期：2026-12-26
- 版本：**Rev.2**（闭环独立双门禁审查全部 8 项 finding：`F-1..F-8`，并内嵌完整 Data-Operation 门禁表）
- 状态：修订完成（待复审通过及用户确认高影响默认决策 §6 `D-1..D-9` 后启动 TDD）
- 设计基准：[2026-12-26-phase2-cloud-backends-design.md](../specs/2026-12-26-phase2-cloud-backends-design.md)（Rev.2 §1、§2、§3.1–3.3、§4、§5、§6.4、§7）
- 参考标准：[2026-12-26-phase2b-s3.md](./2026-12-26-phase2b-s3.md)（Rev.2）与 [2026-12-26-phase2b-s3-report.md](./2026-12-26-phase2b-s3-report.md)（终审 §7）
- 代码基线：`2c5842d`（Phase 2b S3 + AWS SigV4 双门禁终审通过；Phase 2a WebDAV 基线 `03c4408`）
- 硬性门禁：
  - **`Cargo.lock` 零新增 `[[package]]`**（修改前后均精确为 **`722`**）；
  - **`app_lock` 门禁严格保持 `10 / 149 / 159` 不变**（零新增 IPC，复用 Phase 2a/2b 既有 8 条副本 IPC）；
  - **MSRV `1.90` / Rust Edition `2024`**（对齐 `src-tauri/Cargo.toml:8-9` 与 `core/Cargo.toml:4`）；
  - 全程不修改真实 `%APPDATA%`；不弱化既有安全门禁；严禁提供跳过 TLS 证书校验的开关；严禁向公开 Gist（`public: true`）写入同步数据；严禁逐记录高频调用 GitHub Gist API。

### Rev.1 → Rev.2 变更摘要

| Finding | 严重度 | 修订要点 | 闭环位置 |
|---|---|---|---|
| `F-1` | Critical | 彻底解决增量 `pending_pushes` vs 单包覆写矛盾：冻结「基于本次 `GET` 读取的旧本机包 + 本轮 `pending_pushes` 合并后重打包」；远端旧包缺失（`Ok(None)`）时允许使用 `SyncRoundInput` 可选 `full_live_fallback` 建包/重建；远端旧包损坏必 fail-closed；`vault_locked == true` 原样保留旧包 `sealed_cred_section`；同 `record_id` 按 `BTreeMap` 互斥替换（零双存/零旧 `key_epoch` 残留）；新增 `SyncAdapterError::PayloadTooLarge` 映射既有 `SyncIpcErrorCode::PayloadTooLarge` 处理超限 | Task 1 §1.1/§1.3/§1.4、§1.5、§4、`D-4`/`D-9` |
| `F-2` | Critical | 冻结 `tk_space.b64` 写入条件（仅 `GET` 成功 + `public == false` + 未吊销 + 缺失或 `needs_upload`）与无 `If-Match` 残余 LWW 风险；撕裂读有界重读重试最多 **1 次 `GET`**（仍失败不推进 `device_manifest_seqs`/`hashes`）；废弃尾片 `null` 清理锁死白名单：**仅从本次 `GET` 返回文件键中**匹配 `^tk_dev_<self_hex32>_p\d{3}\.b64$` 且序号 `>= new_total_chunks`，绝对禁碰他人/非 `tk_*`/`tk_space.b64` | Task 1 §1.3/§1.4、§1.5、`GI-W2`、`D-6` |
| `F-3` | Critical | `TKGSTB1\0` AAD 纳入 `version(u16 BE)`；补全 `outer`/`inner`/`expected` 的 `space_id`/`device_id` 全等校验；`plain_section` `deny_unknown_fields` + 禁重复 `id` + 硬禁 `Credential` + 硬禁 `Setting && deleted`；`sealed_cred_section` 仅允许 `Credential`；两者并集与 `TKDEV1\0` `body.records` 一一精确匹配；唯一冻结 `device_manifest_hashes` 存 **`TKGST1\0` `idx` SHA-256**（副本隔离不污染 WebDAV/S3）；解密按 `root_key_for_epoch(outer.key_epoch)`；区分压缩后/解压后长度、禁不可信 `Vec::with_capacity`、硬限 `MAX_DEV_MANIFEST_BYTES`/`MAX_RECORD_ENVELOPE_BYTES` 与零尾随；**`4 KiB` 桶填充改为覆盖整个 `outer_plain`**（彻底遮蔽凭证微幅波动） | Task 1 §1.3、§1.5、`D-3` |
| `F-4` | Critical | `sync_replica_test_connection_impl` 全路径防换 `gist_id` 复用旧 PAT：**无论 `endpoint_url` 是否为 `None`**，先归一化有效 `api_base_url`（默认 `https://api.github.com`）、有效 `gist_id`（ignore case）与有效 `allow_insecure_http_loopback` 与已存配置比对，任一变更且未提供新 `access_token` 必返 `MissingCredentials`（零解封/零外发）；`sync_replica_upsert_impl` 同口径并严守先清 `idx.replica_states[id]` 原子写索引再写 `sync_replicas.json`（对齐 `T2-M2`、`sync_commands.rs:4747-4755`） | Task 2、`GI-W3`、`D-7` |
| `F-5` | High | 修复 `sync_commands.rs:5976` 用最后副本覆盖 `overlap_status` 的 bug：Phase C 收口统一调用 `compute_overlap_from_store_and_index(&store, Some(&idx))`；明确多副本 `remote_device_fingerprints` 按最新 `updated_at_unix_ms` 合并（不回退覆盖）；明确 `Gist` 纳入 `all_enabled_replica_ids`（`sync_commands.rs:6945-6951`），启用 `WebDAV + Gist` 时需两副本均提交才清 `dirty_queue` | Task 2、`GI-W5` |
| `F-6` | High | 补齐全部遗漏代码精确清单：`api.ts` 精确 **5 处** + 校准 `L640-697` 与 `L307` 注释；`WebDavReplicasPanel.tsx` 补列 `L249`/`L338`/`L602`/`L1476-1479`（新增 `replicaAuthBearerPat` 防误显「无认证」）/`L1548`/`L1617`；`sync_commands.rs` 修正 `fixed_message` `L172-224`、补列 `L4409` `normalize_path_prefix` 策略、`L5320-5328` `replica_id()`、`L5330-5343` `build_replica_adapter`、实测 **43 处** DTO 字面量（`Upsert` 31 + `Test` 12）；`scheduler.rs:414-425` 补 `PublicGistRejected` 与 `PayloadTooLarge` 单测 | Task 1、Task 2、Task 3 |
| `F-7` | High | 严格细化 `403` 限流/`X-RateLimit-Reset`/`Retry-After`/`422`：仅依响应头判定（零正文解析/零回显），`X-RateLimit-Reset` 过去时间归零且上限 `300s`，`Retry-After` 非法/空值仍判 `RateLimited`，`422` 仅返固定码 `corrupt` 零正文回显 | Task 1 §1.4、§1.5、`GI-W4` |
| `F-8` | High | 内嵌完整 **§4 Data-Operation 门禁表**（资产表/操作矩阵/写路径与锁序/预期但缺失操作清单/兼容表）；明确复用 `Setting` 禁墓碑、`should_hold_back_setting`、`monotone_revoked_devices`、`known_active_devices` 失踪告警、`remote_space_issue` 四态与 `is_aborted()`；明确 `validate_gist_id` `[a-zA-Z0-9]{1,64}` 与直接导入 `http_client` 常量；补齐全部 7 条必测项 | §4、Task 1 §1.5、Task 2、Task 3、`GI-W1..GI-W8` |

---

## 0. 约束、依赖核验、IPC 门禁与兼容性

### 0.1 `Cargo.lock` 零新增 `[[package]]` 核验表（基线精确 `722`）

| crate | `Cargo.lock` 锁定版本 | 位置 / 引入方 | 实测 Edition / MSRV | 依赖核验 | Phase 2c 拟用方式 | 新增 `[[package]]` |
|---|---|---|---|---|---|---|
| `flate2` | **`1.1.11`** | `Cargo.lock:1735-1744`（`png`、`tauri-plugin-updater`、`tiff`） | `2018` / **`1.67.0`** | 依赖已全部锁定：`crc32fast 1.5.5`、`miniz_oxide 0.9.1`（配 `adler2 2.0.1`、`simd-adler32 0.3.10`）、`zlib-rs 0.6.8`；`rust_backend = ["miniz_oxide", "any_impl"]`（纯 Rust，零 C 依赖） | `core/Cargo.toml` 新增 **`flate2 = { version = "1.1", default-features = false, features = ["rust_backend"] }`** | **0** |
| `base64` | **`0.23.1`**（另有 `0.21.7`） | `core/Cargo.toml:18` 直连 / `Cargo.lock:379` | 兼容 `1.90` | 既有直连依赖 | 复用 `core::sync::model::{encode_base64_standard, decode_base64_standard}`（`model.rs:387-396`） | **0** |
| `chacha20poly1305` | `0.10` | `core/Cargo.toml:19` 直连 | 兼容 `1.90` | 既有直连依赖 | 外层 `TKGST1\0` 包级 AEAD 加密 | **0** |
| `hkdf` | `0.13` | `core/Cargo.toml:23` 直连 | 兼容 `1.90` | 既有直连依赖 | 新增冻结 **HKDF #7** `derive_gist_bundle_key` | **0** |
| `sha2` | **`0.11.1`** | `core/Cargo.toml:42` 直连 | `2024` / `1.88` | 既有直连依赖 | 分片 SHA-256、整包 SHA-256、副本指纹 | **0** |
| `ring` | `0.17` | `core/Cargo.toml:32` 直连 | 兼容 `1.90` | 既有直连依赖 | `TKGST1\0` CSPRNG 24B nonce 与 Ed25519 签名/验签 | **0** |
| `reqwest` | **`0.13.5`** | `core/Cargo.toml:31` 直连 | `2021` / `1.85.0` | `default-features = false, features = ["rustls-no-provider", "json", "stream", "system-proxy"]` | 复用 `http_client::build_hardened_client`（`Policy::none()`、`.no_proxy()`、`resolve_to_addrs`、流式 `chunk()`） | **0** |
| `rustls` | **`0.23.46`** | `core/Cargo.toml:33` 直连 | `2021` / `1.71` | `default-features = false, features = ["ring", "std", "tls12"]` | 复用 `ensure_rustls_ring_provider()` | **0** |
| `zeroize` | **`1.9.2`** | `core/Cargo.toml:46`、`Cargo.lock:7725` | 兼容 `1.90` | 既有直连依赖 | 包裹 `access_token`、`Bearer` 头值与派生密钥 | **0** |

> **`core/Cargo.toml` 精确增量（仅 +1 依赖行）**：
> ```toml
> # Phase 2c：Gist 包级 gzip 压缩/解压（纯 Rust miniz_oxide 后端，零 C 依赖、零新增 [[package]]）。
> flate2 = { version = "1.1", default-features = false, features = ["rust_backend"] }
> ```
> 每次修改依赖后必核：`(Select-String -Path Cargo.lock -Pattern '^\[\[package\]\]$').Count == 722`。

### 0.2 IPC 门禁核查结论：**零新增 IPC，严格维持 `10 / 149 / 159`**

| # | 现有 IPC | Phase 2c 复用方式 | 是否需新增 |
|---|---|---|---|
| 1 | `sync_replicas_list` | `SyncReplicaDto` 增补可选 `gistId`（`endpointUrl` 承载 `api_base_url`，默认 `https://api.github.com`）；复用 `overlapStatus` | 否 |
| 2 | `sync_replica_upsert` | 放行 `ReplicaKind::Gist`（仅余 `ReplicaKind::Lan` 返 `ReplicaKindUnsupported`）；独立分支校验 PAT 与换源隔离 | 否 |
| 3 | `sync_replica_set_enabled` | 已按 `entry.id` 通用启停，零改动 | 否 |
| 4 | `sync_replica_delete` | 已按 `entry.id` 通用删除并清 `replica_states`（不删远端 Gist），零改动 | 否 |
| 5 | `sync_replica_test_connection` | 扩展 `kind = "gist"`、`gistId`、`accessToken` 与只读 `GET /gists/<id>` 探测（强检 `public == false`） | 否 |
| 6 | `sync_run_now` | 扩展 `PreparedReplicaAdapterConfig::Gist`；`Gist` 分发至包级 `gist::run_gist_sync_round`（WebDAV/S3 走 `engine::run_replica_sync_round` 零改动） | 否 |
| 7 | `sync_set_paused` | 全局协作中止开关，零改动 | 否 |
| 8 | `sync_replicas_reset_corrupt` | 文件级重置，零改动 | 否 |

- **门禁维持**：`APP_LOCK_ALLOWLIST = 10`（`src-tauri/src/app_lock.rs:1131`），`APP_LOCK_GATED_COMMANDS = 149`（`app_lock.rs:1132` 与 `src-tauri/src/commands.rs:19509`），总注册命令 `= 159`（`app_lock.rs:1138`）。**上述断言均原封不动。**

### 0.3 Phase 2b Task 4 遗留轻微视觉观察处置

| 观察项（源自 `phase2b-s3-report.md` §4） | Phase 2c 处置 |
|---|---|
| ① 摘要行 `uncommi / tted=0` 词中断行 | Task 3 可选顺手收口（`overflow-wrap: break-word` / `white-space: nowrap` 于键值单元） |
| ② 失败态同一错误文案在 `panelError` / `lastError` / 卡片三处重复 | Task 3 可选顺手收口（保留既有 `data-testid` 前提下弱化卡片重复文） |
| ③ 亮色模式 `.settings-switch-track::after` 滑块对比度 | 延后独立 CSS polish（避免波及全局设置开关） |
| ④ 在途锁屏中止后 `lastErrorCode` 更新但旧 `lastRedactedSummary` 未标注 | Task 3 可选顺手收口（`lastErrorCode === 'app_locked'` 时附注「上次已完成摘要」） |

---

## Task 1（`core/`）：`GistReplicaConfig` 加固 + HKDF #7 + `TKGST1\0` 包级分片 + `GistAdapter`

**涉及文件**：
- 修改：`core/Cargo.toml`（仅新增 `flate2 = { version = "1.1", default-features = false, features = ["rust_backend"] }`）
- 修改：`core/src/sync/mod.rs`（导出 `pub mod gist;`）
- 修改：`core/src/sync/crypto.rs`：
  - 新增 `const HKDF_INFO_GIST_BUNDLE: &[u8] = b"tktermial/v1/gist-bundle\0";`
  - 新增冻结 **HKDF #7**：
    `derive_gist_bundle_key(root_key, nonce, space_id, key_epoch, device_id) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError>`
    - **先** `random_bytes::<NONCE_LEN>()` 生成随机 `nonce(24B)`，**再**以 `salt = nonce(24B)` 派生：
      `info = b"tktermial/v1/gist-bundle\0" || space_id(16B) || key_epoch(u64 BE) || device_id(16B)`。
    - **严禁改动既有 HKDF #1–#6。**
- 修改：`core/src/sync/scheduler.rs`：
  - `SyncAdapterError` 新增两个变体（均复用既有固定脱敏短语规范，零新增 IPC 错误码）：
    - `PublicGistRejected`（`#[error("sync adapter: public gist rejected")]`，`as_code() => "public_gist_rejected"`）
    - `PayloadTooLarge`（`#[error("sync adapter: payload too large")]`，`as_code() => "payload_too_large"`）
  - **更新 `scheduler.rs:414-425` 单测 `replica_kind_and_error_codes_are_fixed_and_redacted`**：将 `PublicGistRejected` 与 `PayloadTooLarge` 加入 `all_errs` 断言（闭环 `F-6`）。
- 修改：`core/src/sync/replicas.rs`：
  - `GistReplicaConfig`（L363-368）保留 `gist_id: Option<String>` 与 `api_base_url: Option<String>`（空时默认 `"https://api.github.com"`），新增 `#[serde(default)] pub allow_insecure_http_loopback: bool`；
  - 新增常量与校验函数：
    - `pub const DEFAULT_GITHUB_GIST_API_BASE_URL: &str = "https://api.github.com";`
    - `pub const MAX_GIST_TOKEN_BYTES: usize = 4096;`
    - `pub const MAX_GIST_ID_LEN: usize = 64;`
    - `validate_gist_id(raw: &str) -> Result<String, ReplicaStoreError>`：trim 后非空、长度 `1..=64`、仅 ASCII `[a-zA-Z0-9]`（拒绝 `/`、`\`、`..`、`%`、`?`、`#`、空白、控制与 Bidi 字符），返回 `to_ascii_lowercase()`；**注明 `[a-zA-Z0-9]{1,64}` 兼容 GitHub 32 位 hex、旧版纯数字、GHES 与测试 ID**（`F-8`）；
    - `validate_gist_token(raw: &str) -> Result<(), ReplicaStoreError>`：拒空、全空白、ASCII 控制字符 `b < 0x20 || b == 0x7F`、长度 `> 4096` B；
  - `ReplicaEntry::apply_credentials_update`（L526-567）：新增 `ReplicaCredentials::Gist { access_token }` 分支校验 `validate_gist_token(access_token)`；
  - `ReplicaEntry::fingerprint()`（L515-518）：新增共享 `canonical_gist_fingerprint(api_base_url, gist_id)`，将归一化 `api_base_url`（默认 `https://api.github.com`）与小写 `gist_id` 一并哈希，防止跨 GHES / loopback 同 `gist_id` 碰撞。
- 新增：`core/src/sync/gist.rs`（**直接从 `crate::sync::http_client` 导入** `CONNECT_TIMEOUT_SECS`、`REQUEST_TIMEOUT_SECS`、`PROBE_TIMEOUT_SECS`、`MAX_RETRY_AFTER_SECS`、`MAX_RECORD_ENVELOPE_BYTES`、`build_hardened_client`、`extract_etag`、`hex_lower`、`map_http_status`、`map_reqwest_error`、`normalize_host_for_policy`、`parse_retry_after_secs`、`read_body_bounded`、`validate_endpoint_url`、`validate_rel_path` 等既有原语，`F-8`）。

### 1.1 常量与容量硬边界

| 常量 | 值 | 说明 |
|---|---|---|
| `GIST_API_VERSION` | `"2022-11-28"` | `X-GitHub-Api-Version` 固定请求头 |
| `GIST_USER_AGENT` | `"TKtermial-Sync/1.0"` | GitHub REST API 强制要求的 `User-Agent` |
| `GIST_SPACE_FILE_NAME` | `"tk_space.b64"` | `TKMAN1\0` Base64（raw ≤ `65,553` B → Base64 ≤ `87,404` chars） |
| `GIST_CHUNK_RAW_BYTES` | `525 * 1024`（`525 KiB`） | 单分片原始密文上限 → Base64 ≤ **`700 KiB`**（**安全低于 GitHub `1 MiB` 截断线**） |
| `GIST_MAX_CHUNKS` | `32` | 单设备最大分片数（外层密文 raw 上限 **`16.8 MiB`** / Base64 ≤ `22.4 MiB`） |
| `GIST_MAX_BUNDLE_RAW_BYTES` | `32 * GIST_CHUNK_RAW_BYTES` | 外层密文整包硬上限（压缩后 + `tkdev1` + 凭证密文 + 桶填充 + AEAD 开销） |
| `GIST_MAX_UNCOMPRESSED_BYTES` | `16 * 1024 * 1024`（`16 MiB`） | `plain_section` **解压后**硬上限（`GzDecoder::take(MAX + 1)` 严格防 zip bomb） |
| `GIST_MAX_RESPONSE_BYTES` | `32 * 1024 * 1024`（`32 MiB`） | 单次 `GET /gists/<id>` 流式响应体硬上限（不信任 `Content-Length`） |
| `GIST_PAD_BUCKET_BYTES` | `4096`（`4 KiB`） | **整帧 `outer_plain`** 加密前长度桶填充粒度 |
| `GIST_MAX_ERROR_BODY_BYTES` | `64 * 1024`（`64 KiB`） | 错误响应丢弃上限（严禁解析/回显正文） |

> **超限策略（`F-1`）**：打包前/分片前若 `plain_section` 未压缩 `> 16 MiB`、或 `outer_plain`（含整帧填充）/`bundle_ct` `> GIST_MAX_BUNDLE_RAW_BYTES`、或分片数 `> 32`，立即中止返 **`SyncAdapterError::PayloadTooLarge`**（映射既有 `SyncIpcErrorCode::PayloadTooLarge`），**不发 `PATCH`、不覆写远端、保留 `dirty_queue` 与全部本地数据**，UI 明确提示切换 WebDAV 或 S3。

### 1.2 扁平安全文件名约定与废弃分片清理白名单（闭环 `F-2`）

- 空间清单：`tk_space.b64`
- 设备分片索引头：`tk_dev_<dev_id_hex32>_idx.b64`（`dev_id_hex32` 为小写无连字符 32 位 UUID hex）
- 设备包分片：`tk_dev_<dev_id_hex32>_p000.b64` .. `tk_dev_<dev_id_hex32>_p031.b64`
- **零明文红线**：全部文件名不含 `record_id`、`setting` 键名、`historyKey`、主机名、用户名或路径明文。
- **废弃尾片 `null` 清理严格白名单（`F-2`）**：
  - 辅助函数 `collect_stale_self_chunk_deletions(remote_files, self_hex32, new_total_chunks) -> Vec<String>`；
  - **数据来源唯一限制**：只能从本次 `GET /gists/<id>` **实际返回的远端文件键集合**中筛选；
  - **匹配规则（精确等价 `^tk_dev_<self_hex32>_p\d{3}\.b64$`）**：
    1. 精确以 `format!("tk_dev_{self_hex32}_p")` 开头；
    2. 精确以 `".b64"` 结尾；
    3. 中间部分**精确长度 `3` 且全为 ASCII 数字** `0..=9`；
    4. 解析出的序号 `idx >= new_total_chunks`。
  - **绝对禁止**对 `tk_dev_<other>_*`、非 `tk_*` 用户文件、`tk_dev_<self_hex32>_idx.b64` 或 `tk_space.b64` 置 `null`！

### 1.3 包级分片格式 `TKGST1\0`、防 CRIME/BREACH 整帧填充与防 OOM 冻结（闭环 `F-1` / `F-3`）

- **增量合并与重打包规则（闭环 `F-1`）**：
  1. 若本次 `GET` 返回了远端既有本机包（`tk_dev_<self>_idx.b64`）：先严格验真并解包为 `base_plain: BTreeMap<RecordId, GistPlainRecord>` 与 `base_creds: BTreeMap<RecordId, (DeviceRecordRef, Vec<u8>)>`（含已存在的墓碑条目！）；
     - 若远端既有本机包损坏 / 验签失败 / 篡改 / 截断 / 分片撕裂（重读 1 次后仍失败）→ **立即 fail-closed 返 `Failed` / `corrupt`，严禁盲写覆盖！**
  2. 若远端既有本机包完全缺失（`Ok(None)`）：从 `SyncRoundInput.full_live_fallback: Option<&[LocalLiveRecord]>`（仅在启用 `Gist` 副本时由 Phase A 快照注入，WebDAV/S3 零开销）结合 `pending_pushes` 构建首包，确保新建或重绑 Gist 时零数据遗漏；若 `full_live_fallback` 为 `None`（纯单测场景）则退回仅使用 `pending_pushes`。
  3. **合并 `input.pending_pushes`（互斥替换、零双存、零旧 `key_epoch` 残留）**：
     - 对每条 `item`：
       - 若 `item.kind == RecordKind::Setting && item.deleted` → 跳过（复用 `Setting` 严禁墓碑红线，`F-8`）；
       - 若 `item.kind == RecordKind::Credential`：
         - 当 `input.vault_locked == true` → 置 `vault_locked_skipped_credentials = true`，**跳过覆盖并原样保留 `base_creds` 中全部既有 `TKREC1\0\0` 帧（绝不误删远端凭证！）**；
         - 当 `!manifest.credential_sync_enabled` → 跳过；
         - 否则封装新 `TKREC1\0\0` 帧，执行 `base_plain.remove(&item.id)` 与 `base_creds.insert(item.id, (entry, tkrec1_bytes))`；
       - 若 `item.kind != RecordKind::Credential`：
         - 执行 `base_creds.remove(&item.id)` 与 `base_plain.insert(item.id, GistPlainRecord { entry, plaintext_b64 })`（墓碑为 `deleted: true, plaintext_b64: ""`）。
     - 同一 `record_id` 严格只存在于 `base_plain` **或** `base_creds` 之一，修改/墓碑化直接覆写旧版本与旧 `key_epoch`。
     - 若本轮无新推送且远端已有合法本机包且 `space_needs_upload == false` → **0 次 `PATCH`**（绝不刷 Gist revision）。

- **分段隔离压缩 + 整帧 `4 KiB` 桶填充（闭环 `F-3`、`D-3`）**：
  1. `plain_section`（**仅非凭证记录**）：序列化规范 JSON（`#[serde(deny_unknown_fields)]`）→ `flate2::write::GzEncoder::new(Vec::new(), Compression::new(6))` **先压缩**（严格限定压缩后长度 `<= GIST_MAX_BUNDLE_RAW_BYTES`）；
  2. `sealed_cred_section`（**仅 `RecordKind::Credential`**）：**严禁进入 gzip 流！** 逐条封装为既有 `TKREC1\0\0` 独立密文帧（彻底消除凭证与任意其他字段共享 DEFLATE 字典的 CRIME/BREACH 旁路）；
  3. **`outer_plain` 拼接与整帧 `4 KiB` 桶填充**（相比仅填充 `gz` 段，**整帧填充可彻底遮蔽单条凭证增删与长度微小波动**；残余风险：跨 `4 KiB` 桶边界的体量变化仍可观测，属低频包级同步固有权衡）：
     ```text
     inner_frame = b"TKGSTP1\0"(8B)
                 || u32_be(gz_len) || gz_bytes
                 || u32_be(tkdev1_len) || tkdev1_bytes
                 || u32_be(cred_count) || [u32_be(cred_len) || tkrec1_bytes]*
     padded_len  = ceil_multiple(4 + inner_frame.len(), GIST_PAD_BUCKET_BYTES)
     outer_plain = u32_be(inner_frame.len()) || inner_frame || 0x00 * (padded_len - 4 - inner_frame.len())
     ```
     - 若 `padded_len > GIST_MAX_BUNDLE_RAW_BYTES` → 返 `SyncAdapterError::PayloadTooLarge`；
  4. **外层 AEAD 加密（HKDF #7，`AAD` 纳入 `version(u16 BE)`，`F-3`）**：
     - 先 `random_bytes::<24>()` 生成 `nonce`，再经 **HKDF #7** `derive_gist_bundle_key` 派生密钥；
     - `AAD = b"TKGSTB1\0"(8B) || version(u16 BE = 1) || space_id(16B) || device_id(16B) || key_epoch(u64 BE) || manifest_seq(u64 BE)`；
     - `bundle_ct = nonce(24B) || XChaCha20-Poly1305_ct || tag(16B)`。
  5. **分片与 `TKGST1\0` 已签名索引头**（存放于 `tk_dev_<dev_hex32>_idx.b64`）：
     | 偏移 | 长度 | 字段 | 说明 |
     |---|---|---|---|
     | `0` | `7B` | `magic` | 固定 `b"TKGST1\0"` |
     | `7` | `2B` | `version` | `u16 BE = 1` |
     | `9` | `16B` | `space_id` | UUID 原始字节 |
     | `25` | `16B` | `device_id` | UUID 原始字节 |
     | `41` | `8B` | `key_epoch` | `u64 BE` |
     | `49` | `8B` | `manifest_seq` | `u64 BE`（与内层 `TKDEV1\0` 精确一致） |
     | `57` | `4B` | `total_chunks` | `u32 BE`（`1..=32`） |
     | `61` | `4B` | `raw_encrypted_len` | `u32 BE`（`>= 40 && <= GIST_MAX_BUNDLE_RAW_BYTES`） |
     | `65` | `32B` | `bundle_sha256` | 重组后 `bundle_ct` 完整 SHA-256 |
     | `97` | `32 * total_chunks` | `chunk_sha256s` | 每片原始密文 `SHA-256` |
     | `97 + 32*N` | `64B` | `ed25519_sig` | 覆盖 `0..(97 + 32*N)` 全部字节的设备 Ed25519 签名 |

- **`device_manifest_hashes` 唯一口径（`F-3`）**：
  - 在 `Gist` 副本下，**`device_manifest_hashes[device_id]` 唯一存储外层 `TKGST1\0` `idx` 原始解码字节的 `SHA-256`**（由于 `replica_states[replica_id]` 按副本严格隔离，绝不污染 WebDAV/S3 的 `TKDEV1\0` 哈希口径）。

- **读取验真与防 OOM 严格顺序（闭环 `F-3`）**：
  1. 解析 `TKGST1\0` 魔数/版本/长度无尾随/`total_chunks ∈ 1..=32`；断言 `outer.space_id == expected_space_id`、`outer.device_id == expected_device_id`；
  2. 查验设备未在 `monotone_revoked_devices` 中；
  3. 对照 `SpaceManifest.device_registry` 取 `ed25519_pubkey` 验证 `ed25519_sig`；
  4. 校验 `manifest_seq >= device_manifest_seqs[device_id]`（同 `seq` 不同 `idx` SHA-256 报 `ManifestFork`）；
  5. 检查分片连续性：`p000`..`p{total_chunks-1}` 全部存在、无 `truncated: true`、无多余异常 `p{>=total_chunks}`；解码每片并逐片 `constant_time_eq(chunk_sha256[i])`，拼接校验 `total_len == raw_encrypted_len` 与 `constant_time_eq(bundle_sha256)`；若步骤 5 任一失败 → 触发**最多 1 次 `GET /gists/<id>` 撕裂读重试**（`F-2`），仍失败返 `Corrupt` 且绝不推进 `device_manifest_seqs` / `device_manifest_hashes`；
  6. 使用 **`root_key_for_epoch(outer.key_epoch)`** 查表密钥与包含 `version(u16 BE)` 的 `TKGSTB1\0` AAD 解密 `bundle_ct`；
  7. 校验 `outer_plain` 长度 `>= 4` 且为 `4 KiB` 倍数；读 `content_len = u32_be(outer_plain[0..4])`，断言 `content_len <= outer_plain.len() - 4` 且**尾填充字节全为 `0x00`**；切片出 `inner_frame`（**绝不对不可信 `u32` 直接 `Vec::with_capacity`！**）；
  8. 校验魔数 `b"TKGSTP1\0"`；读 `gz_len`（断言 `<= remaining && <= GIST_MAX_BUNDLE_RAW_BYTES`）；
  9. **防 gzip bomb**：使用 `flate2::read::GzDecoder::new(gz_bytes).take((GIST_MAX_UNCOMPRESSED_BYTES + 1) as u64)` 流式读取；**若读取字节数 `> GIST_MAX_UNCOMPRESSED_BYTES (16 MiB)` 立即中止返 `Err(SyncAdapterError::Corrupt)`**；
  10. 读 `tkdev1_len`（断言 `<= MAX_DEV_MANIFEST_BYTES (8 MiB) && <= remaining`）；读 `cred_count`（断言 `cred_count <= remaining / (4 + REC_HEADER_LEN + MIN_RECORD_CT_LEN)`，禁预分配炸弹！），循环读取每条 `cred_len`（断言 `<= MAX_RECORD_ENVELOPE_BYTES (16 MiB) && <= remaining`）；**断言游标精确抵达 `inner_frame.len()`（零尾随字节！）**；
  11. 解码并验签内层 `TKDEV1\0`，强制断言 **`inner.header.space_id == outer.space_id`、`inner.header.device_id == outer.device_id`、`inner.header.key_epoch == outer.key_epoch`、`inner.header.manifest_seq == outer.manifest_seq`**；
  12. 反序列化 `plain_section`（`#[serde(deny_unknown_fields)]`）：禁重复 `entry.id`、**硬禁 `RecordKind::Credential`**、硬禁 `RecordKind::Setting && deleted`、`entry.key_epoch <= outer.key_epoch`、校验 `validate_device_record_ref` 与 `constant_time_eq(&compute_content_hash(&plain), &entry.content_hash)`；
  13. 逐条解包 `sealed_cred_section`（`open_record_object`）：**仅允许 `RecordKind::Credential`**、`entry.key_epoch <= outer.key_epoch`、禁重复 `entry.id`；
  14. **一一精确匹配校验**：断言 `plain_ids ∩ cred_ids == ∅`，且 `(plain_entries ∪ cred_entries)` 与内层 `TKDEV1\0` `body.records` 逐字段精确相等（**零幽灵记录、零漏记录**）！

### 1.4 GitHub REST API 严格适配、并发写/限流/错误映射与编排（闭环 `F-2` / `F-7` / `F-8`）

- **端点与固定请求头**：
  - `api_base_url` 默认 `"https://api.github.com"`，经 `http_client::validate_endpoint_url` 校验（支持 GHES 非空 `base_url.path()` 如 `/api/v3`）；
  - `Accept: application/vnd.github+json`、`X-GitHub-Api-Version: 2022-11-28`、`User-Agent: TKtermial-Sync/1.0`、`Authorization: Bearer <token>`（`Zeroizing`，`HeaderValue::set_sensitive(true)`）；
  - 固定 **`redirect::Policy::none()`**：任意 `3xx` 一律拒收返 **`SyncAdapterError::Unsupported`**，绝不转发 PAT。
- **`public: false` 与 `truncated: true` 硬边界**：
  - `GET /gists/<id>` 返回 JSON 必须存在 `public` 且精确等于布尔 `false`；否则立即 fail-closed 返 **`SyncAdapterError::PublicGistRejected`**，禁发任何 `PATCH`；
  - 任一 `tk_*` 文件返回 `truncated: true` → 一律 fail-closed 返 **`SyncAdapterError::Corrupt`**，绝不解析残缺 `content`，绝不请求 `raw_url`（`gist.githubusercontent.com`）。
- **限流与错误映射（闭环 `F-7`，全部仅依响应头判定，零正文解析/零回显）**：
  - `401` → `Auth`
  - `403` → 若响应头 **`X-RateLimit-Remaining` trim 后等于 `"0"`** 或存在 **`Retry-After` 头**：
    - 映射为 **`RateLimited`**；
    - 退避秒数计算：若 `X-RateLimit-Reset` 存在且解析为 Unix 秒 `reset`，`now >= reset` 时归 `0`，否则 `(reset - now).min(MAX_RETRY_AFTER_SECS = 300)`；若 `Retry-After` 存在则优先尝试 `parse_retry_after_secs`（**值非法/空仍判 `RateLimited`，回退默认退避**）；
    - 否则 → **`Permission`**（权限不足 / 缺 `gist` scope）。
  - `404` → `NotFound`
  - `422` → 固定码 **`Corrupt`**（**零响应正文解析/回显**）
  - `429` / `503` → **`RateLimited`**（`Retry-After` 非法/空仍判 `RateLimited`）
  - `3xx` → `Unsupported`
  - TLS / 非回环 HTTP → `Tls`
  - `public != false` → `PublicGistRejected`
  - 容量超限 → `PayloadTooLarge`
  - 超限 / 畸形 JSON / 截断 / 损坏 / gzip bomb → `Corrupt`
- **`tk_space.b64` 写入条件与残余并发风险（闭环 `F-2`）**：
  - 仅当本轮 `GET` 成功、`public == false`、`!monotone_revoked_devices.contains(&self)`、且（远端缺失 `tk_space.b64` 或 `merge_space_manifests` 返回 `needs_upload == true`）时才在原子 `PATCH` 中写入 `tk_space.b64`；
  - 若 `GET` 失败、远端 `tk_space.b64` 损坏/未来版本/`EpochRollback`/`KeyEpochUpgradeRequired` → **一律 fail-closed 禁写 `PATCH`** 并准确透出 `remote_space_issue` 四态；
  - 因 GitHub Gist API 不支持 `PATCH` `If-Match`，`tk_space.b64` 存在极低频（仅设备加入/吊销/显式开关切换）LWW 并发覆写残余风险；`PATCH` 响应体若返回更新后 JSON 则顺便复核 `tk_space.b64` 并集，否则下一轮自动收敛。
- **复用既有引擎不变量与协作中止（闭环 `F-8`）**：
  - `run_gist_sync_round` 在每次网络请求前后及解包循环前调用 `is_aborted()`（锁屏/暂停协作中止）；
  - 复用 `merge_space_manifests`（`monotone_revoked_devices` 只增不减、`key_epoch` 只升不降）、`known_active_devices` 失踪设备告警（进 `PartialSuccess` 绝不静默移除）、`Setting` 严禁墓碑、`detect_replica_overlap` 与 `format_redacted_summary`；
  - 可选 `If-None-Match` 条件 GET（无待推送变更时返 `304 Not Modified` 零消耗主限流）；
  - `test_connection` 严格**只读**（1 次 `GET /gists/<id>`，强检 `public == false` 与无截断，能力：`supports_conditional_write: false, supports_etag: true, supports_pagination: false, supports_rate_limit_hint: true, supports_directory_listing: false, binary_safe: false, auth_schemes: ["bearer"]`）。

### 1.5 新增集成测试：`core/tests/gist_sync_loopback.rs`（涵盖审查 §4.7 必测项）

1. **两轮增量合并 + `vault_locked` 保留旧凭证帧**（`F-1`）：第 1 轮推送书签 A + 凭证 C1；第 2 轮在 **`vault_locked = true`** 下仅推增量书签 B → 断言第 2 轮包中 **A、B、C1 全部完好保留**；第 3 轮修改 A 并墓碑化 B → 零双条目、零旧 `key_epoch` 残留；
2. **远端旧本机包缺失（`Ok(None)`）走 `full_live_fallback` 重建 + 损坏旧包 fail-closed 禁覆写**（`F-1`）；
3. **容量超限（未压缩 `> 16 MiB` / 分片 `> 32`）** → 返 `PayloadTooLarge`、`patch_count == 0`（`F-1`）；
4. **撕裂读最多重读 1 次 `GET` + 不推进 `device_manifest_seqs`/`hashes` + 废弃尾片 `null` 清理白名单**（`F-2`）：注入 `tk_dev_<other>_p005.b64`、`notes.md`、`tk_space.b64`、`tk_dev_<self>_pabc.b64` → 缩小包后断言**仅** `tk_dev_<self>_p002.b64` 等合法尾片被置 `null`，其余 4 类文件完好无损；
5. **`F-3` 全量负向测试**：`Credential` 混入 `plain_section`、`plain_section` 与 `TKDEV1\0` 不一致/幽灵记录、`outer.space_id` 错配、`inner.manifest_seq` 错配、尾填充非零、`inner_frame` 尾随字节、伪造巨大 `cred_count`/`tkdev1_len`、`key_epoch` 查表旧纪元、gzip bomb（`> 16 MiB`）、回放/分叉、整帧 `4 KiB` 桶对齐验证；
6. **CRIME/BREACH 隔离测试**：验证 `Credential` 记录不在 gzip 流内（独立 `TKREC1\0\0` 帧）；
7. **`public: true` / 缺失 `public` 硬拒**（`PublicGistRejected`，`patch_count == 0`）与 **`truncated: true` 硬拒**（`raw_url` 陷阱端口 `0` 请求）；
8. **`403` `X-RateLimit-Remaining: 0`（含过去与未来 `X-RateLimit-Reset`）vs `403` 权限不足、`Retry-After` 空/非法值仍判 `RateLimited`、`422` 零正文 canary 回显、`401`/`404`/`429`、`3xx` 陷阱端口 `0` 请求**（`F-7`）；
9. **双设备 A/B 端到端收敛 + `> 1 MiB` 多分片拆分重组（严格 `patch_count == 1`）+ 零明文全扫描 + 多后端 `overlap_status` 矩阵**。

**局部校验**：`cargo test -p core --lib sync`、`cargo test -p core --test webdav_sync_loopback`、`cargo test -p core --test s3_sync_loopback`、`cargo test -p core --test gist_sync_loopback`。

---

## Task 2（`src-tauri/`）：复用 8 条 IPC 扩展 Gist + 全路径换源隔离 + 多后端 `overlap_status` 收口

**涉及文件**：
- 修改：`src-tauri/src/sync_commands.rs`（**逐点精准清单，闭环 `F-4` / `F-5` / `F-6`**）：
  1. **错误码与 `fixed_message`（L118-167, `L172-224`, L299-315）**：
     - `SyncIpcErrorCode` 新增 `PublicGistRejected`（`"public_gist_rejected"`）；
     - `fixed_message`（L172-224）新增 `Self::PublicGistRejected => "public gist is rejected for privacy; use a secret gist"`；
     - `From<SyncAdapterError>`（L299-315）新增：
       - `SyncAdapterError::PublicGistRejected => SyncIpcErrorCode::PublicGistRejected`
       - `SyncAdapterError::PayloadTooLarge => SyncIpcErrorCode::PayloadTooLarge`（复用既有 `L135` / `L190`）。
  2. **DTO 扩展 + `Debug` 脱敏 + `Drop` 零化（L733-937）**：
     - `SyncReplicaDto`（L733-759）新增 `#[serde(default)] pub gist_id: Option<String>`；
     - `SyncReplicaUpsertRequestDto`（L786-817）与 `SyncReplicaTestRequestDto`（L864-895）新增 `#[serde(default)] pub gist_id: Option<String>`、`#[serde(default)] pub access_token: Option<String>`（`Debug` 仅打印 `has_access_token: bool`，`Drop` 执行 `.zeroize()`）；
     - **全文件 43 处 DTO 字面量同步补齐** `gist_id: None, access_token: None`（实测：`SyncReplicaUpsertRequestDto` **31 处** + `SyncReplicaTestRequestDto` **12 处** = **43 处**）。
  3. **`replica_entry_to_dto`（`L1055-1065`）**：
     - `ReplicaBackendConfig::Gist(cfg)` 输出 `endpoint_url: cfg.api_base_url.clone().unwrap_or_else(|| String::from(DEFAULT_GITHUB_GIST_API_BASE_URL))`、`allow_insecure_http_loopback: cfg.allow_insecure_http_loopback`、`gist_id: cfg.gist_id.clone()`。
  4. **`sync_replica_upsert_impl`（L4395-4755，`F-4` + `F-6`）**：
     - 放行 `matches!(request.kind, ReplicaKind::WebDav | ReplicaKind::S3 | ReplicaKind::Gist)`（仅 `ReplicaKind::Lan` 返 `ReplicaKindUnsupported`）；
     - **`L4409` `normalize_path_prefix` 策略**：仅在 `WebDav | S3` 分支调用 `normalize_path_prefix`；`Gist` 分支强制忽略/`""`（不因空或无效路径前缀误伤）；
     - 严格按 `request.kind` 分支（**严禁 Gist 走 `auth_mode == None`**）；
     - `Gist` 校验：`api_base_url` 空归一化为 `DEFAULT_GITHUB_GIST_API_BASE_URL` 并走 `validate_endpoint_url`；`gist_id` 必选走 `validate_gist_id`；`access_token` 非空走 `validate_gist_token`；新增 Gist 必提供 PAT；
     - **换源 / 换 `gist_id` / 换 `allow_insecure_http_loopback` 禁复用旧 PAT**：编辑态任一变更且未提供新 `access_token` 必返 `MissingCredentials`；
     - **严守 `T2-M2` 原子落盘顺序（`L4747-4755`）**：先清 `idx.replica_states.remove(&entry.id)` + 推进 `idx.replica_config_epoch` 并 `idx.save_atomic(&idx_path)`，**再** `store.save_atomic(&rep_path)`。
  5. **`sync_replica_test_connection_impl`（L4865-5177，闭环 `F-4`）**：
     - 放行 `ReplicaKind::Gist`（仅 `Lan` 返 `ReplicaKindUnsupported`）；
     - **全路径防换 `gist_id` 复用旧 PAT**：**无论 `request.endpoint_url` 是否为 `None`**，计算有效 `api_base_url`（`request.endpoint_url` → `saved.api_base_url` → `DEFAULT_GITHUB_GIST_API_BASE_URL`）、有效 `gist_id`（`request.gist_id` → `saved.gist_id`）、有效 `allow_insecure_http_loopback`（`request.allow_insecure_http_loopback` → `saved.allow_insecure_http_loopback`）；只要 **`!same_normalized_origin || !old_gist_id.eq_ignore_ascii_case(&eff_gist_id) || old_allow_lo != eff_allow_lo`** 且未提供新 `access_token`，一律返 **`MissingCredentials`（零解封/零外发）**！
     - 锁外构造 `GistAdapter` 执行只读 `test_connection()`（强检 `public == false`），前后双检 `ensure_unlocked()`。
  6. **`PreparedReplicaAdapterConfig` 与 `build_replica_adapter`（`L5315-5343`）**：
     - 新增 `PreparedReplicaAdapterConfig::Gist(GistAdapterConfig)`；
     - 同步更新 `PreparedReplicaAdapterConfig::replica_id()`（**`L5320-5328`**）与 `build_replica_adapter`（**`L5330-5343`**）。
  7. **`sync_run_now_with_factory`（L5418-6050, L6945-6951，闭环 `F-1` / `F-5`）**：
     - Phase A（`L5632`）：收集启用的 `Gist` 目标并解封 DPAPI PAT，**同时将 Gist 目标 ID 加入 `all_enabled_replica_ids`**（显式锁定 `dirty_queue` 语义：`WebDAV + Gist` 同时启用时须全部启用副本提交同一 `(content_hash, deleted)` 才清 `dirty_queue`，避免延迟副本漏备份！）；
     - 仅在存在启用的 `Gist` 目标时，在 Phase A 携带 `full_live_fallback`（复用 `live_snap.records` 与 `should_hold_back_setting` `I-1` 过滤结果）；
     - Phase B：`WebDav`/`S3` 仍调用 `engine::run_replica_sync_round`（零改动）；`Gist` 调用 `gist::run_gist_sync_round`；
     - **Phase C 修复 `overlap_status`（`L5976`，闭环 `F-5`）**：删除循环内 `overlap_status = out.overlap_status;`（修复最后一个副本覆盖 bug！），在 `for (rep_id, _kind, out) in round_outputs` 循环结束后**统一调用 `compute_overlap_from_store_and_index(&store, Some(&idx))`**，保证与 `sync_replicas_list` 100% 一致；
     - **多副本 `remote_device_fingerprints` 合并口径（`F-5`）**：新增 `idx.remote_device_fingerprints_updated_at: BTreeMap<DeviceId, i64>`（`#[serde(default)]` 向后兼容旧 v1 索引），仅当远端已验签清单的 `body.updated_at_unix_ms >=` 既有记录时才覆盖该设备指纹，避免多副本旧快照来回覆盖抖动！
  8. **迁移 2 处旧单测**（精确行号）：
     - `src-tauri/src/sync_commands.rs:9111`：`[ReplicaKind::Gist, ReplicaKind::Lan]` → `[ReplicaKind::Lan]`；
     - `src-tauri/src/sync_commands.rs:11030`：`[ReplicaKind::Gist, ReplicaKind::Lan]` → `[ReplicaKind::Lan]`。
- **不改动**：`src-tauri/src/app_lock.rs`、`src-tauri/src/lib.rs`、`src-tauri/src/commands.rs:19509`（严格保持 **`10 / 149 / 159`**）。

**TDD 新增单测（闭环审查 §4.7）**：
- `endpoint_url: None` 且仅换 `gist_id` 时 `sync_replica_test_connection_impl` 拒 `MissingCredentials`（零解封/零外发，`F-4`）；
- `upsert` 换 `origin` / 换 `gist_id` / 换 `allow_insecure_http_loopback` 禁复用旧 PAT 并先清 `idx.replica_states[id]`（`F-4`）；
- `Gist` 旧 v1 JSON 缺失 `allow_insecure_http_loopback` 反序列化兼容（`F-8`）；
- `overlap_status` 在 `WebDAV + S3 + Gist` 多副本下与 `sync_replicas_list` 严格一致，以及 `WebDAV + Gist` 启用时 `Gist` 失败不误清 `dirty_queue`（`F-5`）；
- `app_lock` 锁屏双检与 `Busy` 互斥、DTO 零 PAT 回显与 `Debug` 脱敏。

---

## Task 3（`ui/`）：扩展副本面板支持 GitHub 私密 Gist + 组合矩阵横幅 + 轻微打磨

**策略**：原地扩展 `ui/src/features/settings/WebDavReplicasPanel.tsx`（保持 `SyncAndBackupSection.tsx` 引用与既有 `webdavReplicas.test.tsx` / `s3Replicas.test.tsx` 零破坏）。

**涉及文件**：
- 修改：`ui/src/features/sync/api.ts`（**精确 5 处，闭环 `F-6`**）：
  1. `SyncIpcErrorCode`（`L83-132`）新增 `'public_gist_rejected'`；
  2. `SYNC_IPC_ERROR_CODES`（`L134-184`）新增 `'public_gist_rejected'`；
  3. `syncErrorMessageKey`（`L536-637`）新增 `case 'public_gist_rejected': return 'syncBackup.errPublicGistRejected'`；
  4. `syncAdapterErrorMessageKey`（**`L640-697`**）新增 `case 'public_gist_rejected': return 'syncBackup.errPublicGistRejected'`；
  5. 扩展 `SyncReplicaDto`、`SyncReplicaUpsertRequestDto`、`SyncReplicaTestRequestDto` 可选字段 `gistId?: string | null`、`accessToken?: string | null`，并更新 **`L307`** 注释为 `WebDAV / S3 / Gist`。
- 修改：`ui/src/i18n/zh-CN.json`：
  - 更新既有键：`replicasTitle`（`L1886` → `云端同步副本（WebDAV / S3 / Gist）`）、`errAuth`（`L2051` → 兼容 PAT 失效/过期）、`errPermission`（`L2052` → 补充 GitHub `gist` scope 权限不足）、`errRateLimited`（`L2053` → 补充 GitHub API 限流重置等待）、`errMissingCredentials`（`L2063` → 兼容 WebDAV / S3 / Gist PAT）；
  - 新增键：`replicaKindGistOption`（`GitHub 私密 Gist（延迟同步 / 低频备份）`）、`replicaDelayedBadge`（`延迟副本`）、`replicaAuthBearerPat`（`Bearer PAT`）、`replicaCapBase64`（`Base64 文本编码`）、`replicaCapRateLimitHint`（`限流感知`）、`errPublicGistRejected`（`检测到公开 Gist（public=true），出于隐私与元数据安全已拒绝使用；请改用 Secret（私密）Gist。`）、Gist 表单/校验/说明键（`gistId`、API Base URL 默认 `https://api.github.com`、PAT 仅需 `gist` scope、换源/换 `gist_id` 重填 PAT、无 `If-Match` 提示、`truncated`/容量 `16 MiB` 引导切换 WebDAV/S3、启用 Gist 时须与自动副本共同提交后才清除待推队列说明）；
  - 既有横幅键：`replicaAlertOverlapGistDelayed`（`L1909`）、`replicaAlertOverlapNoCommon`（`L1910`）；术语严格使用**「主机」**。
- 修改：`ui/src/features/settings/WebDavReplicasPanel.tsx`（**精确行号清单，闭环 `F-6`**）：
  - **`L249` `CapabilityTags`**：当 `!caps.binary_safe` 时渲染 `syncBackup.replicaCapBase64` 徽章；当 `caps.supports_rate_limit_hint` 时渲染 `syncBackup.replicaCapRateLimitHint` 徽章；
  - **`L338`**：`formKind` 状态类型扩展为 `'web_dav' | 's3' | 'gist'`（同步新增 `editingGistId`、`gistId`、`accessTokenDraft` 状态及 `wipeSensitiveInputs()` 清空逻辑）；
  - **`L602`**：`openEdit` 适配 `replica.kind === 'gist'` 回填 `gistId`、`endpointUrl`、`allowLoopback`、`editingGistId`；
  - **`L1476-1479`**：卡片认证方式展示补齐 `replica.kind === 'gist' ? t('syncBackup.replicaAuthBearerPat') : ...`（**严禁误显「无认证」**！），并在卡片头部为 `gist` 增加 `延迟副本` 徽章、`gistId` 字段；
  - **`L1548`**：确保 Gist 卡片操作区（测试/编辑/启用/删除）与既有逻辑兼容；
  - **`L1617`**：`sync-replica-kind-select` `onChange` 断言扩展为 `'web_dav' | 's3' | 'gist'` 并添加 `<option value="gist">{t('syncBackup.replicaKindGistOption')}</option>`（编辑态锁定类型）；
  - 新增 Gist 表单区（`displayName`、`gistId`、`apiBaseUrl` 默认 `https://api.github.com`、`allowLoopback`、`accessToken` `type="password"`、`autoComplete="new-password"`），编辑态变更 `origin` / `gistId`（ignore case）/ `allowLoopback` 留空 PAT 时即时琥珀告警并阻断保存/探测；
  - 可选最小打磨：修复 `sync-replicas-summary-counts` 词中断行与 `app_locked` 中止后「上次已完成摘要」语境注记；
  - 零硬编码 hex、零 `window.alert/confirm/prompt`、零 `localStorage`/`sessionStorage`。
- 新增单测：`ui/src/features/sync/__tests__/gistReplicas.test.tsx`。

**校验**：`npm --prefix ui run test`、`Push-Location ui; npx tsc -b; Pop-Location`、`npm --prefix ui run lint`（`0 errors / <= 12 pre-existing warnings`）。

---

## §4 完整 Data-Operation 门禁表（闭环 `F-8`）

### 4.1 资产表

| 资产 | 存储位置 | 是否同步 | 秘密保护 / 排除红线 |
|---|---|---|---|
| 书签 / 分组 | `bookmarks.json` | 是（`plain_section` 先压缩再加密） | `TKGST1\0` 整帧 `4 KiB` 桶填充 + HKDF #7 AEAD；文件名零明文 |
| 可同步设置（6 项白名单） | `settings.json` | 是（`plain_section`） | 严禁墓碑；复用 `I-1` `should_hold_back_setting` 与确定性时间戳 LWW |
| 传输 / 命令历史元数据 | `transfer_history.json` / `command_history.json` | 是 / 可选（`plain_section`） | 命令历史默认关、跳敏感命令 |
| 凭证（含 TOTP / SEC-1 绑定） | `vault.json` | 可开关（`sealed_cred_section`） | **严禁入 gzip 流**；独立 `TKREC1\0\0` 帧；导入强置 `LegacyUnconfirmed` + `target: None` |
| 本地同步索引 | `local_sync_index.json` | **永不同步** | 根密钥/设备私钥 DPAPI `local-root-key/v1`；`replica_states` 按副本严格隔离 |
| 副本配置与 PAT | `sync_replicas.json` | **永不同步** | PAT 经 DPAPI `replica-credentials/v1` 封装；只写不读；`Debug` 脱敏、`Drop` 清零 |

### 4.2 操作矩阵

| 操作 | 锁屏门禁 | 并发互斥 | 远端副作用 | 失败语义 |
|---|---|---|---|---|
| 添加/编辑/启停/删除 Gist 副本 | `ensure_unlocked` | `sync_run_in_flight` 保护返 `Busy` | 无（不删远端 Gist） | 换 `origin`/`gist_id`/`allow_lo` 留空 PAT 返 `missing_credentials`；先清索引再写配置 |
| 测试连接（`sync_replica_test_connection`） | `ensure_unlocked` | 独立短超时 `15s` | **只读**（1 次 `GET /gists/<id>`） | `public != false` 返 `public_gist_rejected`；`truncated` 返 `corrupt` |
| 手动同步（`sync_run_now`） | `ensure_unlocked`（入口+每请求前+Phase C） | 单飞 + 避让 `sync_kdf_in_flight` | `1 GET` + 至多 `1 PATCH`（无变更 `0 PATCH`） | 超限 `payload_too_large` 禁写；撕裂读最多重读 `1` 次；尾片仅白名单置 `null` |
| 暂停 / 恢复（`sync_set_paused`） | `ensure_unlocked` | 立即置位 `is_aborted()` 协作中止 | 无 | 原子写 `paused` |
| 重置损坏副本配置（`sync_replicas_reset_corrupt`） | `ensure_unlocked` + `RESET`/`重置` | `Busy` 保护 | 无 | 仅限 `Corrupt` 备份 `.bak-corrupt-*`；`UnsupportedVersion` 硬拒 |

### 4.3 写路径与锁序表

沿用既有 Phase 1b / 2a / 2b 全序锁（**严禁逆序、严禁持锁 `.await` 网络**）：
`sync_lock -> settings_lock -> transfer_history_lock -> command_history_lock -> credential_reference_gate -> vault -> SHARED_DOCS`；叶子短锁 `sync_runtime_state`；原子单飞守卫 `sync_kdf_in_flight` / `sync_run_in_flight`。

### 4.4 预期但暂不实现 / 缺失操作清单（诚实披露）

| 项目 | 说明 / 归属 |
|---|---|
| 清理远端其他设备残留 `tk_dev_<other>_*` | 常规同步严禁删除他人文件；仅预留未来显式 GC/重建工具 |
| Gist 历史版本（Revision）浏览器与一键回滚恢复 | Phase 2c 仅依赖单最新状态与 `TKGST1\0` 防回放；历史版本手动恢复留待后续增强 |
| 接近 `16 MiB` 容量阈值的主动预警条 | 本阶段在超限时 fail-closed 报 `payload_too_large` 并提示切换 WebDAV/S3；预警条可后续迭代 |
| `PATCH` 网络超时/崩溃中断恢复 | 因 `tk_dev_<self>_*` 写入幂等且旧包未破坏，下次同步重试覆盖并对齐 `manifest_seq`；`dirty_queue` 仅在提交确认后清除 |
| 局域网自动发现与直连（`ReplicaKind::Lan`） | Phase 3 |
| Android UI / Keystore / WorkManager | Phase 4/5 |

### 4.5 向后与降级兼容表

| 场景 | 行为 |
|---|---|
| Phase 2c 读取 Phase 2a/2b `sync_replicas.json` v1 | 100% 兼容（`allow_insecure_http_loopback` 为 `#[serde(default)]`） |
| Phase 2c 读取旧 `local_sync_index.json` v1 | 100% 兼容（新增 `remote_device_fingerprints_updated_at` 为 `#[serde(default)]`） |
| 旧版本降级读取含新字段 `GistReplicaConfig` 的 `sync_replicas.json` | 因 `#[serde(deny_unknown_fields)]`，旧版进 **`Corrupt` 只读保护**（不覆写、不丢数据）；升级回 Phase 2c 自动恢复 |
| 既有 `TKREC1\0\0`、`TKDEV1\0`、`TKMAN1\0` 与 HKDF #1–#6 | 100% 不变 |

---

## Task 5（验收与收口）：全量门禁 + `GI-W1..GI-W8` 三后端同场真实 WebView2 验收 + `G-P2`

### 5.1 静态与构建门禁
1. `Cargo.lock` 精确 **`722`** `[[package]]`（无 `aws-lc-rs`/`encoding_rs`/`h2`/`libz-sys`/`libz-ng-sys`）。
2. `cargo test --workspace --offline`（全绿，含 `webdav_sync_loopback`、`s3_sync_loopback`、`gist_sync_loopback`）。
3. `cargo clippy --workspace --all-targets --offline -- -D warnings`。
4. `npm --prefix ui run lint`、`npx tsc -b`、`npm --prefix ui run test`、`npm --prefix ui run build`。
5. `app_lock.rs:1131-1138` 与 `commands.rs:19509` 严格保持 **`10 / 149 / 159`**。
6. `git diff` 与证据目录 `SECRET_HITS=0`。

### 5.2 隔离真实 WebView2 三后端同场验收矩阵（`GI-W1..GI-W8`）

三套轻量 Python loopback 服务端同场联调（GitHub Gist 随机端口 + 跨源 `3xx`/`raw_url` 陷阱第二端口 + 既有 WebDAV + 既有 S3，零秘密日志，零触碰真实 `%APPDATA%`）：

| 用例 | 验证内容 | 通过标准 |
|---|---|---|
| `GI-W1` | 添加 Gist（回环 HTTP + `allow_insecure_http_loopback=true`）、只读探测、保存；非法 `gist_id` 与非回环 HTTP 拒收；`public: true` 硬拒 | 只读探测仅发 `1 GET`（`writes_count=0`），必备请求头齐全；`public: true` 报 `public_gist_rejected`；`hasCredentials=true`，DTO/DOM 零 PAT 回显，认证方式显示 **`Bearer PAT`** |
| `GI-W2` | **双设备多轮增量收敛（`F-1`）+ `> 1 MiB` 多分片拆分重组 + 尾片白名单清理（`F-2`）** | 第 1 轮推书签+凭证，第 2 轮锁库下仅推增量书签 → **两轮记录与旧凭证全完好保留**；单轮严格 `PATCH == 1`；注入他人/非 `tk_*` 文件缩小包后仅清理合法自身尾片；全量 **`plaintext_hits=0`** |
| `GI-W3` | 编辑态锁定类型 + **PAT 轮换**（填入新 PAT 验证服务端收到新值）+ **`origin`/`gist_id`/`allowLoopback` 变更（含 `endpoint_url: None` 仅换 `gist_id`）留空 PAT 阻断** + 留空改名保留 PAT | 换源/换 `gist_id` 时 UI 告警阻断，后端 `upsert`/`test_connection` 均返 `missing_credentials`；PAT 轮换后旧 PAT 失效、新 PAT 正常收敛 |
| `GI-W4` | 故障矩阵：`401`、`403`（`X-RateLimit-Remaining: 0` + 过去/未来 `Reset` vs 无头权限不足）、`404`、`422` 含 canary、`429`+空/非法 `Retry-After`、`truncated: true` + `raw_url` 陷阱、`302` 陷阱、gzip bomb | 全部精准脱敏（零正文泄漏），`403` 区分 `rate_limited` vs `permission`；两陷阱端口均 **`0` 请求**；gzip bomb 返 `corrupt` |
| `GI-W5` | **多后端组合矩阵 + `dirty_queue` 语义（`F-5`）**：① `WebDAV+S3+Gist` 三副本共存；② A(`WebDAV+Gist`) + B(`S3+Gist`) → **`gist_delayed_only`**；③ A(`WebDAV`) + B(`S3`) → **`no_common_auto_replica`**；④ A(`WebDAV+S3`) + B(`S3`) → **`ok`**；⑤ `WebDAV+Gist` 下 Gist 注入失败时验证 `dirty_queue` 不被误清 | `overlap_status` 在 `sync_run_now` 与 `sync_replicas_list` 间 100% 一致；横幅清晰准确；Gist 失败保留待推队列 |
| `GI-W6` | `app_lock` 锁屏拦截与在途互斥 | 锁屏清空 PAT 草稿与 DOM；全 `sync_*` IPC 返 `app_locked`；在途并发删/改返 `busy`；解锁无幽灵 `syncing` |
| `GI-W7` | 删除本地 Gist 副本确认 | 明示「仅删除本机配置，不会删除云端密文。」；确认后 Python Gist 服务端文件数与内容零变化（`PATCH`/`DELETE == 0`） |
| `GI-W8` | 亮/暗双主题 × `1440×900` / `1024×680` 全截图目视审查、术语「主机」、真实 `%APPDATA%` 三文件 SHA-256 零变化 | 零溢出/裁切/报错/异常；`storage_secret_hits=0`；真实数据字节零变化 |

### 5.3 `G-P2` Phase 2 里程碑收口与诚实 `BLOCKED` 标注

产出 `docs/plans/2026-12-26-phase2c-gist-report.md`，汇总 Phase 2a（WebDAV）+ 2b（S3）+ 2c（Gist + 多后端组合矩阵）：
- **诚实 `BLOCKED` 清单**：真实外部 HTTPS GitHub Gist API / 真实 PAT、真实外部 HTTPS WebDAV、真实外部 HTTPS S3/R2/MinIO/OSS、两台独立物理机联调。
- 经独立只读双门禁终审通过后执行本地提交（不 `git push`）。

---

## 6. 高影响安全决策清单（默认保守策略，供用户确认）

| # | 决策项 | 拟采用安全保守默认 | 备选 / 风险说明 |
|---|---|---|---|
| `D-1` | `public: true`（或缺失 `public`）Gist | **fail-closed 拒收（`PublicGistRejected`），严禁写入** | 仅允许 Secret（`public: false`）Gist，防公开暴露体量/设备 UUID/频率 |
| `D-2` | `truncated: true` 文件处理 | **一律 fail-closed 返 `Corrupt`，绝不跟随 `raw_url`** | 单分片 ≤ `700 KiB` Base64，正常不触发；拒跟异源 `raw_url` 消除 PAT 泄漏与 SSRF |
| `D-3` | 压缩与加密顺序 + 填充范围（`F-3`） | **非凭证先 gzip、凭证独立 `TKREC1\0\0` 不进 gzip；`4 KiB` 桶填充覆盖整帧 `outer_plain`** | 零跨记录 CRIME/BREACH 且遮蔽单凭证微幅波动；解压硬限 `16 MiB` 防 zip bomb |
| `D-4` | 单设备分片上限与超限码 | **`525 KiB` raw（`700 KiB` Base64）× `32` 分片（`16.8 MiB`）；超限返 `PayloadTooLarge`** | 低于 GitHub `1 MiB` 截断线与 `300` 文件上限；超限禁写并提示切 WebDAV/S3 |
| `D-5` | 任意 `3xx` 重定向 | **一律拒收返 `Unsupported`（`Policy::none()`）** | 防止向重定向目标转发 `Authorization: Bearer <token>` |
| `D-6` | 无 `If-Match` 与尾片清理白名单（`F-2`） | **仅 `GET` 成功 + 需要时写 `tk_space.b64`；尾片 `null` 清理严格匹配本次 `GET` 的 `^tk_dev_<self_hex32>_p\d{3}\.b64$` 且 `>= new_total_chunks`** | 明确披露 `tk_space.b64` 低频 LWW 残余竞态；绝不误删用户或其他设备文件 |
| `D-7` | 指纹归一化与全路径换源隔离（`F-4`） | **指纹含归一化 `api_base_url` + 小写 `gist_id`；`upsert`/`test_connection` 无论 `endpoint_url` 是否为 `None` 均校验 `origin`/`gist_id`/`allow_lo`** | 防跨 GHES/loopback 碰撞与换 `gist_id` 静默发送旧 PAT |
| `D-8` | 包级编排解耦与 `dirty_queue`（`F-5`） | **新增 `run_gist_sync_round` 与 HKDF #7；Gist 纳入 `all_enabled_replica_ids`** | WebDAV/S3 零回归；多副本未全部提交前不误清待推队列 |
| `D-9` | 增量同步合并旧包与锁库保凭证（`F-1`） | **`GET` 旧本机包 + `pending_pushes` 合并重打包；`vault_locked` 保留旧 `sealed_cred_section`；缺失旧包用 `full_live_fallback`** | 彻底消除第 2 轮增量丢失第 1 轮记录或锁库误删远端凭证的致命风险 |
