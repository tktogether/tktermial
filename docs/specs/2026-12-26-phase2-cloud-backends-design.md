# Phase 2：云端同步后端与多后端组合架构设计

- 日期：2026-12-26
- 版本：**Rev.2**（闭环独立双门禁审查 12 项 finding）
- 状态：修订完成（待复审通过及用户确认高影响默认决策后启动 Phase 2a TDD）
- 适用平台：Windows（优先交付）；核心协议与适配层保持 `core/` 平台无关，为 Phase 4/5 Android 复用预留
- 前置基线：Phase 1b 提交 `039835a`（`Cargo.lock` **722** 包、`app_lock` 门禁 **`10 / 141 / 151`**、MSRV **`1.90`**、Rust edition **`2024`**）
- 上位规范：[2026-11-24-sync-and-android-design.md](./2026-11-24-sync-and-android-design.md)（重点 §5.2–5.5、§6.1–6.4、§7、§8、§11、§12）
- 旧阶段纲要：[2026-11-24-phase-2-cloud-backends.md](../plans/2026-11-24-phase-2-cloud-backends.md)
- 首期实施计划：[2026-12-26-phase2a-webdav.md](../plans/2026-12-26-phase2a-webdav.md)

### Rev.1 → Rev.2 变更摘要

| Finding | 严重度 | 修订要点 | 闭环位置 |
|---|---|---|---|
| `F-PROTO-1` | Critical | 补齐 `space.enc`（`TKMAN1\0`）并发合并（`412` 重读 + `device_registry` 并集）、`revoked_devices` 只增不减、`key_epoch` 只升不降、同纪元吊销须配轮换残余风险、远端 `space.enc` 异常态 UI 与重建指引 | §3.2、§6.3、§7.4 |
| `F-PROTO-2` | Critical | 清除 `TKSREC1` 草稿残留，冻结单一 `TKREC1\0\0` 布局；冻结 `TKDEV1\0` AAD、HKDF `salt`（先随机 24B nonce）与 Ed25519 签名字节范围；修正 `LocalSyncIndex` 兼容声明，显式新增 `#[serde(default)]` 防回放字段 | §3.1、§3.2、§7.6 |
| `F-CONC-1` | Critical | Phase A→B→C 补齐空间/设备/纪元/`credential_sync_enabled`/副本配置代数快照与 Phase C 重读 live 合并；`dirty_queue` 改为按 `(rev, hash)` CAS 移除；明确 `sync_run_in_flight` 与空间管理 IPC 互斥策略 | §6.1、§6.2、§7.3 |
| `F-LOCK-1` | Critical | 修正 `data_commands.rs` → `data_consolidation.rs`；放弃同步钩子抢 `sync_lock`，改用 Phase A 全序锁内全量内容哈希 diff（零漏钩、零锁反转） | §6.1、§7.3 |
| `F-GATE-1` | High | 同步记录 `src-tauri/src/commands.rs:19491` 门禁断言 `141 → 149` 与 `backup_kind_for` 回归数组增补 `sync_replicas.json.bak-corrupt-*` | 实施计划 Task 2 |
| `F-NET-1` | High | `allow_insecure_http_loopback` 校验 loopback IP 后经 `ClientBuilder::resolve_to_addrs` 锁定地址防 DNS rebinding TOCTOU；显式处理 `[::1]` 与 `localhost.` | §5.2 |
| `F-PROTO-3` | High | 校验 `object_rel_path` 规范性与 `DeviceRecordRef` 全字段一致及 `TKREC1.key_epoch == entry.key_epoch`；已签名 manifest 引用的 `404` 或失踪的已知活跃设备严禁视为“已删除/无变更”，须计入失败进 `PartialSuccess` | §6.1、§6.4 |
| `F-NET-2` | Medium | 手工重定向器拒收 `303` 将 `PUT`/`PROPFIND`/`MKCOL` 改为 `GET`；拒收异常/控制字符/穿越/跨前缀 `Location`；同源跳转后 Digest 须用最终 URI 重算 | §5.3 |
| `F-NET-3` | Medium | RFC 7616 Digest 禁 `qop=auth-int` 与静默降级 `Basic`；`WWW-Authenticate` 限长 `4 KiB`、禁重复参数与 CR/LF；`cnonce` 用 CSPRNG、`nc` 递增；标注 `md5 0.8.1` API（`md5::compute`/`md5::Context`） | §2、§5.4 |
| `F-NET-4` | Medium | `quick-xml` 无条件拒收全部 `Event::DocType` 并显式拒收/限制 `Event::GeneralRef`；`<D:href>` 先解码再校验，拒双重编码、`%2f`/`%5c`/`%00`/`\`/`..`/`.` 及禁用字符，强制落在空间前缀内 | §5.5 |
| `F-PROTO-4` | Medium | `ConflictEntry` 新增 `#[serde(default)] remote_deleted: bool`（并说明 `local_deleted`）；同步修复 `sync_commands.rs:2844` 硬编码 `deleted = false` | §6.2、§7.6 |
| `F-DOC-1` | Low | 修正 `Cargo.lock` 已含 `mime_guess 2.0.5`；`auth_mode` 切 `none` 清除 `sealed_credentials_b64`；补充 `rustls::crypto::ring::default_provider().install_default()` 在 `build_client` 与 `core` 测试入口幂等调用；补齐 Phase C 崩溃/未更新 manifest 的幂等重传说明 | §2、§4.2、§6.1、§7.4 |

---

## 1. 目标与阶段拆分

在不引入自建服务器、不破坏既有 Phase 1b 离线同步/快照/应用锁/凭证库语义的前提下，将 Phase 2 拆分为三个可独立验收、渐进交付的子阶段：

| 子阶段 | 核心交付 | 退出门禁 |
|---|---|---|
| **Phase 2a（本轮实施计划）** | 异步 `SyncReplicaAdapter` 总接口、`sync_replicas.json`（DPAPI 独立域熵）本地副本配置与凭据存储、端到端推送/拉取合并编排引擎（含 Phase A 全量 diff、`TKREC1\0\0`/`TKDEV1\0`、TOCTOU 代数复核、墓碑冲突修复）、**WebDAV 适配器**（Basic + RFC 7616 Digest、条件写探测与不可变对象降级、`resolve_to_addrs` 防 rebinding、防跨源重定向泄漏、XML 严格限流）、Windows 设置页「云端同步副本（WebDAV）」面板与手动同步/暂停/恢复 | 进程内 HTTP loopback 集成测试 + 独立 Python WebDAV 回环服务端双设备真实 WebView2 验收矩阵（`WD-W1..WD-W8`）+ `Cargo.lock` 零新增 `[[package]]` + 真实用户自有 HTTPS WebDAV 服务器复测（按 §12.3 门禁，未过真实环境不得宣称云端同步正式完成） |
| **Phase 2b** | **S3 兼容适配器**（`ListObjectsV2` 分页、`PutObject`/`GetObject`、`HeadObject`、AWS SigV4 签名、`endpoint`/`region`/`bucket`/`prefix`/`path-style`、条件写 `If-None-Match: *` / `If-Match` 探测与不可变对象降级）、S3 配置 UI 表单、错误脱敏与限流退避 | 兼容 S3 服务端（MinIO/R2/自建兼容端点）实测分页、条件写探测、认证/权限/429 限流、断网恢复与云端零明文抽查 |
| **Phase 2c** | **Gist 包级分片适配器**（每空间单 Gist、每设备独立 `devices/<device-id>/bundle-<n>.enc`、`flate2` 先压缩再加密 + Base64 文本安全编码、定时/手动同步禁逐记录写入、历史版本与重建提示）、**多后端组合矩阵验收**（单后端、WebDAV+S3、WebDAV+Gist、S3+Gist、三后端、无共同自动副本） | 真实 GitHub Gist 账号分片/限流/历史版本重建验证 + 全部组合矩阵 + 冲突/部分成功/无共同副本全链路验收报告 |

### 1.1 非目标（Phase 2 全阶段不做）

- 不实现局域网自动发现与直连同步（Phase 3）。
- 不实现 Android UI / Keystore / WorkManager（Phase 4/5）。
- 不让 Gist 按单条记录高频写入。
- 不实现自建服务器、账号系统或云端密钥托管。
- 不提供“跳过 TLS 证书校验（insecure / accept invalid certs）”的无警告开关。
- 不删除云端对象以“清理”本地已删除配置（删除后端配置只移除本地配置；记录删除仅写墓碑）。

---

## 2. `Cargo.lock` 零新增 `[[package]]` 核验表

以下全部版本、feature、依赖边与 MSRV 均直接核验自本机真实文件：
- `E:\Projects\TKtermial\Cargo.lock`（当前共 **722** 个 `[[package]]` 条目，基线 `039835a`）
- `D:\dev-env\cargo\registry\src\rsproxy.cn-e3de039b2554c837\<crate>\Cargo.toml`
- Workspace MSRV：`src-tauri/Cargo.toml` 固定 `rust-version = "1.90"`，`edition = "2024"`。

| crate | `Cargo.lock` 锁定版本 | 当前引入方 | 实际 MSRV / Edition | 核验结论与可用 feature（**实测，非臆测**） | Phase 2 拟用方式 | 新增 `[[package]]` |
|---|---|---|---|---|---|---|
| `reqwest` | `0.13.5` | `tauri 2.12.7`、`tauri-plugin-updater 2.14.1` | `1.85.0` / `2021` | `default = ["default-tls", "charset", "http2", "system-proxy"]`；**`default-tls` 会拉入 `aws-lc-rs`/`aws-lc-sys`，`charset` 会拉入 `encoding_rs`，`http2` 会拉入 `h2`，`form`/`query` 会拉入 `serde_urlencoded`，`cookies` 会拉入 `cookie_store`——上述 crate 均不在当前 `Cargo.lock` 中**（注：`Cargo.lock:3245` **已存在 `mime_guess 2.0.5`**，但 Phase 2 仍不启用 `multipart`）。实测 `tauri-plugin-updater 2.14.1` 使用 `default-features = false` + `features = ["json", "stream", "rustls-no-provider", "system-proxy"]`。**`reqwest 0.13.5` 不存在 `digest` 或 `xml` feature！** | `core/Cargo.toml` 添加 `reqwest = { version = "0.13", default-features = false, features = ["rustls-no-provider", "json", "stream", "system-proxy"] }`；复用 `reqwest::{Method, StatusCode, Url, header}`、`Response::chunk()`、`redirect::Policy::none()` 与 `ClientBuilder::resolve_to_addrs` | **0** |
| `rustls` | `0.23.46` | `reqwest`、`hyper-rustls`、`tokio-rustls`、`rustls-platform-verifier`（当前仅依赖 `ring`，无 `aws-lc-rs`） | `1.71` / `2021` | **关键陷阱核实**（`reqwest-0.13.5/src/async_impl/client.rs:2499-2507`）：启用 `rustls-no-provider` 后若未安装 `CryptoProvider`，`Client::builder().build()` 会在运行时 **panic**！`rustls 0.23.46` 具 `ring`、`std`、`tls12` feature | `core/Cargo.toml` 添加 `rustls = { version = "0.23", default-features = false, features = ["ring", "std", "tls12"] }`；在 **`WebDavAdapter::build_client` 与 `core` 集成/单元测试入口**均幂等执行 `let _ = rustls::crypto::ring::default_provider().install_default();` | **0** |
| `quick-xml` | `0.41.0`（`wayland-scanner`）与 **`0.42.0`**（`plist 1.10.4`） | `plist 1.10.4` / `wayland-scanner 0.31.11` | `0.42.0`: `1.86` / `2024`；`0.41.0`: `1.79` / `2021` | 两者均 `default = []`，仅依赖 `memchr`（已在锁文件中）。`0.42.0` 与项目 `edition = "2024"` 一致且为桌面跨平台 `plist` 既有依赖；已核实 `events/mod.rs` 包含 `Event::DocType(BytesText)` 与 `Event::GeneralRef(BytesRef)` | `core/Cargo.toml` 添加 `quick-xml = { version = "0.42", default-features = false }`（流式 `Reader`，无条件拒收 `DocType` 与受限处理/拒收 `GeneralRef`） | **0** |
| `url` | `2.5.9` | `reqwest`、`tower-http`、`urlpattern` | `1.63` / `2018` | 仅依赖 `form_urlencoded`、`idna`、`percent-encoding`、`serde`、`serde_derive` | 直接复用 `reqwest::Url` | **0** |
| `percent-encoding` | `2.3.2` | `reqwest`、`url` | `1.51` / `2018` | 零依赖 | `core/Cargo.toml` 添加 `percent-encoding = "2.3"`（RFC 3986 path 解码/编码校验与 SigV4 canonical URI） | **0** |
| `http` | `1.5.0` | `reqwest`、`hyper`、`hyper-rustls`、`tower-http` | `1.57.0` / `2021` | 已由 `reqwest` 公开重导出 `header`、`Method`、`StatusCode`、`Version` | 通过 `reqwest` 重导出直接使用（`Method::from_bytes(b"PROPFIND")`/`b"MKCOL"`） | **0** |
| `hyper` / `hyper-util` / `hyper-rustls` / `tokio-rustls` | `1.12.0` / `0.1.21` / `0.27.10` / `0.26.6` | `reqwest` | 均兼容 `<= 1.90` | `hyper-rustls 0.27.10` 无 `aws-lc-rs`，依赖 `ring` 后端 `rustls` | 由 `reqwest` 内部驱动 | **0** |
| `sha2` | `0.11.1`（`core` 直连）与 `0.10.9` | `core/Cargo.toml`（`sha2 = "0.11"`） | `1.88` / `2024` | 已有直连依赖 | 复用：`content_hash`、路径分片、`SHA-256`/`SHA-256-sess` Digest auth、SigV4 payload hash | **0** |
| `hmac` | **`0.13.0`**（配 `digest 0.11.3`）与 `0.12.1` | `hkdf 0.13` / `pbkdf2 0.13` / `age` 等 | `1.85` / `2024` | 已锁定，无新依赖 | **Phase 2b** 在 `core/Cargo.toml` 添加 `hmac = "0.13"` 用于 AWS SigV4 | **0** |
| `md5` | `0.8.1` | `russh 0.65.2` | 无 `rust-version` 字段 / `2021` | `default = ["std"]`，**零依赖**；**API 注意**：`md5 0.8.1` 为 `md5::compute(data)` / `md5::Context` API，**不实现 RustCrypto `digest::Digest` trait** | `core/Cargo.toml` 添加 `md5 = "0.8"`，**仅用于兼容 RFC 7616 HTTP Digest Auth `MD5`/`MD5-sess` 挑战响应，严禁用于加密/完整性校验** | **0** |
| `flate2` | `1.1.11` | `png`、`tauri-plugin-updater`、`tiff` | `1.67.0` / `2021` | `default = ["rust_backend", "runtime_detection"]`，依赖 `crc32fast`/`miniz_oxide 0.9.1`/`zlib-rs`（均已在锁中） | **Phase 2c** Gist 包级“先压缩再加密”复用 | **0** |
| `async-trait` | `0.1.92` | `Cargo.lock` 既有 | 兼容 `1.90` | 采用标准库 `BoxFuture<'a, T>` 可连直连过程宏依赖都省掉 | `pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;` | **0** |

> **关键约束**：`core/Cargo.toml` 添加 `reqwest` 时**必须**设置 `default-features = false`，严禁误开 `default-tls`、`rustls`、`charset`、`http2`、`cookies`、`gzip`/`brotli`/`deflate`/`zstd`、`form`/`query`、`multipart`、`hickory-dns` 或 `http3`。每次修改后必须验证 `Cargo.lock` `[[package]]` 总数精确为 **722**。

---

## 3. 统一远端布局、信封冻结与异步适配器接口

### 3.1 统一远端对象布局与 `TKREC1\0\0` 冻结格式

**记录级后端（WebDAV / S3 共用）**：

```text
<prefix>/tktermial/v1/spaces/<space-id>/
  ├── space.enc                                            # .tkman (TKMAN1\0) 空间清单信封
  ├── devices/<device-id>/manifest.enc                     # 设备清单密文（TKDEV1\0，见 §3.2）
  └── records/<kind>/<shard>/<id-hash>/<rev>-<dev>-<hash>.enc
```

路径段约束：
- `<prefix>`：可选用户自定义路径前缀（规范化去除首尾 `/`、拒绝 `..` / `.` / 空段 / `\` / 控制字符 / Bidi 字符）。
- `<space-id>`、`<device-id>`：小写连字符 UUID v4。
- `<kind>`：`bookmark` | `group` | `credential` | `setting` | `connection_event` | `command_event` | `transfer_event`。
- `<shard>`：`hex(SHA-256(record_id_utf8))[0..2]`（256 桶，规避单目录列举上限）。
- `<id-hash>`：**隐私硬化默认方案**：`hex(SHA-256(record_id_utf8))`（64 位小写 hex）。确保远端服务器访问日志与列举结果中**零 `record_id` / 零 `setting` 键 / 零 `historyKey` / 零主机名 / 零路径明文**。
- `<rev>-<dev>-<hash>.enc`：`<rev>` 为 20 位零填充 `u64` 十进制，`<dev>` 为 `revision.device_id` 小写无连字符 32 位 hex，`<hash>` 为 `content_hash` 64 位小写 hex（对象天然不可变、内容寻址、无覆盖）。

**冻结单条记录对象二进制信封 `TKREC1\0\0`**（硬上限 `16 MiB`）：

| 偏移 | 长度 | 字段 | 说明 |
|---|---|---|---|
| `0` | `8B` | `magic` | 固定 `b"TKREC1\0\0"` |
| `8` | `2B` | `version` | `u16 BE = 1` |
| `10` | `8B` | `key_epoch` | `u64 BE`，拉取端必须校验等于 `DeviceRecordRef.key_epoch` |
| `18` | `4B` | `ct_len` | `u32 BE`，必须 `>= MIN_RECORD_CT_LEN (40)` 且文件总长精确等于 `22 + ct_len`（拒截断/尾随字节） |
| `22` | `ct_len` | `sealed_ct` | `nonce(24B) \|\| XChaCha20-Poly1305_ct \|\| tag(16B)`，直接调用既有 `core::sync::crypto::encrypt_record` / `decrypt_record`（零破坏 Phase 1b 冻结 AAD 与 HKDF #1） |

- `sealed_ct` 仅承载规范明文字节，**外层对象头与 URL 路径均不含 `record_id` / `setting_key` / `historyKey` / 主机名 / 用户名 / 路径明文**。
- 权威的 `(id, kind, revision, content_hash, deleted, updated_at_unix_ms, key_epoch, object_rel_path)` 全部存于加密且签名的设备清单 `TKDEV1\0` 内。
- 解密后必须以 `constant_time_eq(&compute_content_hash(&plaintext), &entry.content_hash)` 验真。

**包级后端（Phase 2c Gist）**：

```text
space.enc                                # .tkman 空间清单（Base64 文本安全编码）
devices/<device-id>/bundle-<n>.enc       # flate2 gzip -> XChaCha20-Poly1305 -> Base64
```

### 3.2 设备清单信封 `TKDEV1\0` 与 `space.enc`（`TKMAN1\0`）防篡改约定

**新增冻结 HKDF #6**（**绝不改动** `crypto.rs` 既有 5 个冻结 HKDF info）：
- 函数：`derive_device_manifest_key(root_key, nonce, space_id, key_epoch, device_id)`
- 生成顺序（与 `encrypt_record` 一致）：**先**使用 `ring::rand::SystemRandom` 生成随机 `nonce(24B)`，**再**以 `salt = nonce(24B)` 派生密钥：
  - `info = b"tktermial/v1/device-manifest\0" || space_id(16B) || key_epoch(u64 BE) || device_id(16B)`

**冻结 `TKDEV1\0` 二进制信封布局**（硬上限 `8 MiB`）：

| 偏移 | 长度 | 字段 | 说明 |
|---|---|---|---|
| `0` | `7B` | `magic` | 固定 `b"TKDEV1\0"` |
| `7` | `2B` | `version` | `u16 BE = 1` |
| `9` | `16B` | `space_id` | UUID 原始字节 |
| `25` | `16B` | `device_id` | UUID 原始字节 |
| `41` | `8B` | `key_epoch` | `u64 BE` |
| `49` | `8B` | `manifest_seq` | `u64 BE`（设备本地严格单调递增，防回放） |
| `57` | `4B` | `ct_len` | `u32 BE`（`>= 40`，且总长精确等于 `61 + ct_len + 64`） |
| `61` | `ct_len` | `sealed_ct` | `nonce(24B) \|\| XChaCha20-Poly1305_ct \|\| tag(16B)` |
| `61 + ct_len` | `64B` | `ed25519_sig` | 对偏移 **`0..(61 + ct_len)`** 全部字节（含魔数、版本、`space_id`、`device_id`、`key_epoch`、`manifest_seq`、`ct_len` 与完整 `sealed_ct`）的 Ed25519 签名 |

- **AEAD AAD（偏移 `0..61` 精确字节）**：
  `b"TKDEV1\0" || version(u16 BE) || space_id(16B) || device_id(16B) || key_epoch(u64 BE) || manifest_seq(u64 BE) || ct_len(u32 BE)`
- **验证顺序（先验签后解密）**：
  1. 校验魔数、版本、`space_id`、`device_id` 与 URL 路径一致、文件长度精确无尾随；
  2. 查验设备未在本地单调 `monotone_revoked_devices` 及最新 `SpaceManifest.revoked_devices` 中；
  3. 对照 `SpaceManifest.device_registry` 取该设备 `ed25519_pubkey` 验证 `ed25519_sig` 覆盖 `0..(61 + ct_len)`；
  4. 校验 `manifest_seq >= local.device_manifest_seqs[device_id]`（若 `==` 且密文字节哈希不同则视为恶意分叉/冲突报警；若 `>` 则接受）；
  5. 取 `sealed_ct[..24]` 为 `nonce`，经 HKDF #6 派生密钥并以 `0..61` 为 AAD 执行 AEAD 解密。
- **加密私有体 `DeviceManifestBody`（`deny_unknown_fields`）**：
  - `updated_at_unix_ms: i64`
  - `device_display_name: String`
  - `auto_replica_fingerprints: Vec<String>`（仅包含自动副本如 WebDAV/S3 的 `SHA-256` 前 16 位 hex，零明文 URL）
  - `delayed_replica_fingerprints: Vec<String>`（Phase 2c Gist 延迟副本指纹）
  - `records: Vec<DeviceRecordRef>`（`id`, `kind`, `revision`, `content_hash`, `deleted`, `updated_at_unix_ms`, `key_epoch`, `object_rel_path`）

**`space.enc`（`TKMAN1\0`）说明**：
- Phase 2a 直接复用既有 `core::sync::model::encode_manifest_envelope` / `decode_manifest_envelope`，不破坏 `.tkman` 格式兼容；
- 由于现有 `SpaceManifest`（`core/src/sync/model.rs:310-324`）不含 `manifest_seq` 或设备签名字段，**必须在本地与协议层执行 §6.3 的单调保护与合并规则**，并如实记录残余风险（同纪元旧 `root_key` 持有者在未执行 `key_epoch` 轮换前仍具理论伪造能力）。

### 3.3 异步 `SyncReplicaAdapter` 接口与统一错误分类

保留并升级 `core/src/sync/scheduler.rs`（当前仓库内无外部实现方，采用零新依赖标准库 `BoxFuture`）：

```rust
pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplicaCapabilities {
    pub supports_conditional_write: bool, // If-Match / If-None-Match: *
    pub supports_etag: bool,
    pub supports_pagination: bool,
    pub supports_rate_limit_hint: bool,
    pub supports_directory_listing: bool,
    pub binary_safe: bool,                // Gist 为 false，需 Base64
    pub auth_schemes: Vec<String>,        // 如 ["basic"], ["digest"]（无秘密）
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SyncAdapterError {
    #[error("sync adapter: network error")]
    Network,
    #[error("sync adapter: authentication failed")]
    Auth,
    #[error("sync adapter: permission denied")]
    Permission,
    #[error("sync adapter: rate limited")]
    RateLimited,
    #[error("sync adapter: conflict or precondition failed")]
    Conflict,
    #[error("sync adapter: not found")]
    NotFound,
    #[error("sync adapter: corrupt or invalid response")]
    Corrupt,
    #[error("sync adapter: tls verification failed")]
    Tls,
    #[error("sync adapter: unsupported operation or policy")]
    Unsupported,
}
```

错误分类映射规则（**全部编译期固定短语，严禁回显 URL/用户名/响应正文/OS 报错路径**）：
- `401` → `Auth`（Digest 仅在初次 `401` + 合法 `WWW-Authenticate: Digest` 挑战或 `stale=true` 时最多重试 **1** 次）
- `403` → `Permission`
- `404` → `NotFound`
- `409` / `412` → `Conflict`
- `429` / `503`（解析 `Retry-After`，上限截断 `300s`）→ `RateLimited`
- TLS 证书/主机名/握手/非 HTTPS 被策略拦截 → `Tls`
- 协议/XML 畸形/超限/非法路径/`DocType`/`GeneralRef`/截断 → `Corrupt`
- 超时/DNS/连接拒绝/重置 → `Network`
- 跨源重定向/`303` 改方法/不支持必需能力/认证降级 → `Unsupported`（认证降级返 `Auth`）

核心 trait 方法（对象安全，供 `Box<dyn SyncReplicaAdapter>` 调度）：
- `replica_id(&self) -> &str`、`replica_kind(&self) -> ReplicaKind`、`is_auto_replica(&self) -> bool`
- `probe_capabilities(&self)`、`test_connection(&self)`（**只读，零写入**）
- `get_space_manifest(&self)`、`put_space_manifest(&self, bytes, expected_etag)`
- `list_device_ids(&self)`、`get_device_manifest(&self, device_id)`、`put_device_manifest(&self, device_id, bytes, expected_etag)`
- `list_records(&self, kind, shard, cursor)`、`get_record(&self, rel_path)`、`put_record(&self, rel_path, bytes, if_none_match_star)`
- `delete_object(&self, rel_path)`（仅预留未来显式 GC/重建工具；常规同步删除**只写墓碑，永不调用 `delete_object`**）

---

## 4. 副本配置与凭据存储（纯本地，永不同步）

### 4.1 文件位置与 Schema

- 文件路径：`<app_data_dir>/sync_replicas.json`
- **永久排除红线**：必须同步加入 `core/src/sync/model.rs` 的 `EXCLUDED_EXACT_OR_PREFIXES`（`"sync_replicas"`、`"sync_replicas.json"`），**永不同步、永不进入 `.tksnap`、永不进入主机导入导出**。
- Schema 版本：`schema_version: 1`（`probe_schema_version_object` 仅接受精确无符号整数 `1`；`#[serde(deny_unknown_fields)]`）。
- 损坏与版本保护：
  - `Corrupt` → fail-closed（禁读写/同步），UI 经确认词 `RESET`/`重置` 备份为 `.bak-corrupt-*` 后移除；
  - `UnsupportedVersion` → 只读 fail-closed，**硬禁重置**；
  - 重解析点（`fs_guard`）→ 拒绝；硬上限 `1 MiB`；
  - `backup_kind_for`（`src-tauri/src/commands.rs:4368`）天然大小写不敏感豁免 `sync_replicas.json.bak-*`，且须在回归测试（`commands.rs:13608-13624`）显式增补断言。

### 4.2 DPAPI 独立域熵（零明文落盘）

- 复用 `core::credentials::{dpapi_protect_with_entropy, dpapi_unprotect_with_entropy}`，独立域熵：
  ```rust
  pub const SYNC_REPLICA_DPAPI_ENTROPY: &[u8] = b"TKtermial/sync/replica-credentials/v1";
  ```
  与 `vault.json` 和 `local_sync_index.json`（`b"TKtermial/sync/local-root-key/v1"`）严格分离。
- **凭据只写不读 & `auth_mode: none` 清零语义**：
  - `sealed_credentials_b64` 内密封 `WebDav { username, password }` / `S3 { access_key_id, secret_access_key, session_token }` / `Gist { access_token }`（内存 `Zeroizing` + `Drop` 清零 + 脱敏 `Debug`）；
  - 前端 DTO 永不回传密码/token/secret，仅返回 `hasCredentials: boolean`；编辑提交时密码留空保留原密文；
  - **显式清除规则**：当用户将 `auth_mode` 从 `basic`/`digest`/`auto` 切换为 `none` 并保存时，**必须立即将 `sealed_credentials_b64` 置为 `None`**（避免残留无效旧凭据落盘或误发）。
  - 非 Windows 平台：`ReplicaCredentialProtector` 返回 `KeyProtectorUnavailable`（fail-closed）。

### 4.3 日志脱敏纪律

严禁记录 URL 凭据、完整 URL、主机名、IP、路径前缀、用户名、密码、`Authorization`/`WWW-Authenticate` 原值、token、secret、`record_id`、记录明文或 TOTP 秘密。仅允许固定键值摘要，例如：
`sync_run replica_kind=webdav status=partial_success pushed=3 pulled=2 failed=1 error_code=rate_limited elapsed_ms=842`

---

## 5. HTTPS / SSRF / 重定向 / 认证 / XML 解析安全边界

### 5.1 默认强制 HTTPS
- `https://` 强制系统根证书与主机名校验（`rustls-platform-verifier` + `ring` provider）；**绝不**提供跳过证书校验选项。

### 5.2 显式回环 HTTP 白名单与 DNS Rebinding TOCTOU 防护
- `allow_insecure_http_loopback` 默认 `false`；
- 仅当其为 `true` **且** URL host 归一化后（显式剥离 IPv6 方括号如 `[::1]` → `::1`，并剥离 FQDN 尾部点号如 `localhost.` → `localhost`）严格属于 `127.0.0.1`、`::1` 或 `localhost` 时允许 `http://`；
- 严禁 `0.0.0.0`、私网 IP、公网域名、URL 内嵌 userinfo（`user:pass@`）、`?query`、`#fragment`；
- **防 DNS Rebinding TOCTOU**：若 host 为 `localhost`（或 `localhost.`），先执行异步 DNS 解析并断言**全部返回 IP 均满足 `ip.is_loopback()`**（非空）；随后**必须**调用 **`reqwest::ClientBuilder::resolve_to_addrs(host, &verified_loopback_addrs)`**（已核实 `reqwest-0.13.5/src/async_impl/client.rs:2316`）将已校验地址锁定到该客户端实例，禁止底层连接器发起二次 DNS 解析！

### 5.3 手工受限重定向器
- `reqwest::Client` 固定 `redirect::Policy::none()`，手工实现最大 **3** 次跳转：
  - 仅允许 `301`/`302`/`303`/`307`/`308`；
  - 严禁 HTTPS→HTTP 降级；
  - 严禁跨源（`scheme`/`host`/`effective_port` 任一变化）跳转（直接拒收返 `SyncAdapterError::Unsupported`，杜绝 `Authorization` 泄露与 SSRF）；
  - **`303 See Other` 方法防护**：若原始方法为 `PUT`、`PROPFIND` 或 `MKCOL`，遇到 `303` **直接拒收**（严禁静默改为 `GET`）；
  - **`Location` 严格校验**：缺失、空、含 ASCII 控制字符/CR/LF、含相对穿越 `..`、双重编码或解析后不在 `<prefix>/tktermial/v1/spaces/<space-id>/` 空间前缀内的，一律拒收返回 `Corrupt`/`Unsupported`；
  - **Digest 重算**：同源重定向后若启用 Digest auth，**必须**使用重定向后的最终规范化请求 URI 重新计算 `uri` 与 `response`（严禁复用旧路径签名）。

### 5.4 RFC 7616 Digest Auth 硬化约束
- 手写实现（复用 `md5 0.8.1` 的 `md5::compute` / `md5::Context` + `sha2 0.11.1`），`md5` **仅限 RFC 7616 HTTP Digest 兼容**；
- 支持算法：`MD5`、`MD5-sess`、`SHA-256`、`SHA-256-sess`（首选 `SHA-256`）；
- **禁止 `qop=auth-int`**（若服务端仅提供 `auth-int` 返回 `Unsupported`）；仅允许 `qop=auth`；
- **禁止静默降级**：用户显式配置 `auth_mode = digest` 时若服务端返回 `Basic` 挑战（或无 Digest 挑战），必须拒收并返回 `Auth`；
- **`WWW-Authenticate` 解析硬化**：
  - 响应头总长度上限 **`4 KiB`**，参数个数上限 **`16`**；
  - 拒收控制字符 / CR / LF；
  - 拒收**重复参数**（特别是 `realm`、`nonce`、`algorithm`、`qop`、`opaque`）；
- `cnonce` 必须使用 `ring::rand::SystemRandom` 生成随机字节（hex 编码）；`nc` 从 `00000001` 严格单调递增；仅在初次 `401` 或 `stale=true` 时最多重试 **1** 次（防死循环）。

### 5.5 超时、流式限流与 XML / `<D:href>` 严格防护
- 超时：连接 `10s`，单请求 `30s`，`test_connection` 总超时 `15s`；
- 流式读取（`response.chunk().await`，不信任 `Content-Length`）：`space.enc` `65,553 B`、`manifest.enc` `8 MiB`、记录 `.enc` `16 MiB`、`PROPFIND` XML `4 MiB`；
- **`quick-xml 0.42.0` XXE 与实体放大防护**：
  - 节点总数上限 `50,000`，嵌套深度上限 `16`；
  - **无条件拒收全部 `Event::DocType`**（返回 `SyncAdapterError::Corrupt`）；
  - 显式处理 **`Event::GeneralRef`**（仅允许标准 5 个预定义 XML 实体 `lt`/`gt`/`amp`/`quot`/`apos` 与合法有限数字字符引用，其余未知/自定义实体一律拒收返 `Corrupt`）；
- **`<D:href>` 解码与前缀校验**：
  1. 先按 RFC 3986 解析为相对于请求 URL 的规范 URL（拒绝跨源）；
  2. 执行 **一次** percent-decode；**拒绝双重编码**（解码后若仍含 `%2e`/`%2f`/`%5c` 等编码序列或 `%25` 疑似穿越片段一律拒收）；
  3. 明确拒绝原始或解码后的 `%2f`（路径段内斜杠）、`%5c`、`%00`、`\`、`..`、`.` 以及 `fs_guard::has_forbidden_path_chars` 命中项；
  4. 严格断言最终规范路径以 `<prefix>/tktermial/v1/spaces/<space-id>/` 开头。

---

## 6. 端到端推送 / 拉取合并编排与一致性保证

### 6.1 单轮同步流程（Phase A 全量 diff → Phase B 锁外网络 → Phase C 代数复核与原子提交）

```mermaid
flowchart TD
  A["IPC sync_run_now (ensure_unlocked + SyncRunGuard 单飞)"] --> B["检查 paused / backoff / app_lock / sync_kdf_in_flight"]
  B --> C["Phase A 全序短锁: 快照空间/纪元/副本配置代数 + 对 live 业务库与 local_sync_index.records 执行全量内容哈希 diff 生成待推送与墓碑"]
  C --> D["释放全部锁"]
  D --> E["Phase B 锁外异步网络 (逐副本执行，每请求前查 app_lock.is_locked)"]
  E --> F["1. get_space_manifest: 校验 protocol_version / key_epoch 单调 / revoked_devices 并集 / 必要时 If-Match 合并写回"]
  F --> G["2. 对待推送与墓碑: 构造 TKREC1 密文 -> put_record (不可变对象名)"]
  G --> H["3. 若本轮有变更或缺失: 签名 TKDEV1 manifest.enc -> put_device_manifest (If-Match 412 重读合并)"]
  H --> I["4. list_device_ids + 已知活跃设备完整性校验 -> get_device_manifest (验签+防回放) -> 校验 object_rel_path -> 下载缺失/新/冲突记录 (404 必告警进 PartialSuccess)"]
  I --> J["5. 解密 + content_hash 恒定时间验真 + TOTP/SEC-1 校验"]
  J --> K["Phase C 重取全序锁: 复核 ensure_unlocked + vault_session_gen + space_id/device_id/key_epoch/credential_sync_enabled/replica_config_epoch"]
  K --> L["若代数不一致则丢弃拉取返 Conflict; 否则重读 live 业务库与索引 -> merge_record -> 按 (rev, hash) CAS 移除已推送 dirty_queue -> 原子写业务库 + local_sync_index.json"]
  L --> M["更新叶子锁 SyncRuntimeState (PartialSuccess/Idle/Failed/WaitingNetwork/VaultLocked) + 脱敏摘要"]
```

- **Phase A 全量哈希 diff 代替写路径同步钩子（闭环 `F-LOCK-1`）**：
  - 仅在已初始化同步空间且触发同步时执行；不侵入 `store_commands.rs` / `data_consolidation.rs` 的同步函数与锁序（零死锁、零漏钩）；
  - live 记录集合与 `local_sync_index.records` 对比：`live - index`（新增）、同 ID 不同 `content_hash`（修改）、`index - live`（离线删除 → 自动生成墓碑，`Setting` 跳过墓碑）；
  - 性能边界：桌面端典型规模（数百至数千主机/设置/历史）全量 SHA-256 diff 耗时 `< 20ms`，且不跨网络 I/O；后续若单库规模超 `100,000` 条再考虑独立叶子 `Mutex<BTreeSet<RecordId>>` 增量提示。
- **Phase C 崩溃恢复与幂等重传（闭环 `F-DOC-1`）**：
  - 因为记录对象使用不可变内容寻址路径 `<rev>-<dev>-<hash>.enc`，若 Phase B 已成功 `PUT` 某条记录对象但进程崩溃/网络中断未能更新 `manifest.enc` 或未能提交 Phase C 的 `local_sync_index.json`，下次同步会以相同内容哈希重新计算并安全覆盖/幂等跳过已存在对象（`If-None-Match: *` 返回 `412` 视为已落盘成功！），再补写 `manifest.enc`，**绝不丢数据、绝不损坏远端**。

### 6.2 TOCTOU 防护、空间互斥与墓碑冲突修复

- **Phase C 强制复核元组**：`(space_id, device_id, key_epoch, credential_sync_enabled, replica_config_epoch, vault_session_gen)`；任一变化则放弃本轮拉取应用并返回 `Conflict`（避免退出空间/轮换纪元/切换凭证同步开关/重锁凭证库后的错写与 ABA）。
- **`dirty_queue` CAS 移除**：仅当 `pushed (rev, hash) == live_local (rev, hash)` 时才移除对应条目；若 Phase B 期间用户又修改了该记录，新哈希保留在待推送队列中等待下一轮。
- **`sync_run_in_flight` 互斥策略**：
  - `sync_leave_local_space`、`sync_reset_corrupt_index`、`sync_rotate_passphrase_or_key`、`sync_set_credential_sync`、`sync_replica_delete`、`sync_replica_upsert`（影响运行中副本）在 `sync_run_in_flight == true` 时一律快速返回 `Busy`（用户停止/等待当前同步完成后操作），同时保留代数校验作为双保险；
  - `sync_set_paused` 允许立即置位 `paused`（并令 Phase B 下一请求前协作退出）。
- **凭证库未解锁（`VaultLocked`）**：`credential_sync_enabled == true` 且凭证库锁定时，跳过 `RecordKind::Credential` 推送与拉取合并，保留非凭证记录同步并返回 `vault_locked_skipped_credentials: true`；若仅余凭证变更则状态标 `VaultLocked`。
- **墓碑冲突修复（`F-PROTO-4`）**：`ConflictEntry`（`core/src/sync/model.rs:625-640`）新增 `#[serde(default)] pub remote_deleted: bool`（与可选 `#[serde(default)] pub local_deleted: bool` 说明），并修复 `src-tauri/src/sync_commands.rs:2844` 硬编码 `deleted = false` 的缺陷，使用 `entry.remote_deleted` 参与 `decrypt_record` AAD 验真与墓碑应用。

### 6.3 `space.enc`（`TKMAN1\0`）并发合并、吊销单调保护与异常态恢复

1. **并发写合并**：更新 `space.enc`（如新设备加入或吊销设备）优先带 `If-Match: <space_etag>`；若返回 `412 Conflict`，最多重读合并 **2** 次：`device_registry` 取并集、`revoked_devices` 取并集、`key_epoch` 取最大值、`*_cleared_at_unix_ms` 取最大值；无条件写支持时记录告警并执行重读后合并再写。
2. **本地单调防回放红线**：
   - `local_sync_index.monotone_revoked_devices` **只增不减**：即使远端回放不含某已吊销设备的旧 `space.enc`，本地仍拒绝该设备任何新 `manifest.enc` 与记录；
   - `key_epoch` **只升不降**：若远端 `space.enc.key_epoch < local.key_epoch`，视为疑似回放攻击，fail-closed 报错并进入 `PartialSuccess`/`Failed`（不降级本地密钥）。
3. **残余风险声明（必写入 UI 与文档）**：因为既有 `SpaceManifest`（`TKMAN1\0`）不含 `manifest_seq` 或成员签名字段，**吊销设备必须配合执行 `key_epoch` 轮换（`sync_rotate_passphrase_or_key`）**，才能彻底阻断仍持有旧纪元 `root_key` 的被吊销设备伪造同纪元 `space.enc` 或读取新记录。
4. **远端 `space.enc` 异常态 UI 与恢复指引**：
   - **远端 `space.enc` 缺失**：若本地已初始化空间且为首次推送，允许上传本机 `space.enc`；若本地尚未加入空间则提示“远端未找到同步空间”；
   - **远端 `space.enc` 损坏/解密失败**：fail-closed 不覆盖远端、不破坏本地业务库，提示检查同步口令/纪元或从健康副本恢复；
   - **远端 `space.enc` 为未来 `protocol_version`**：只读保护提示升级客户端，严禁写入覆盖或降级；
   - **本地索引损坏重建流程**：用户经 `sync_reset_corrupt_index`（`RESET`/`重置` 备份 `.bak-corrupt-*`）后，可通过「加入同步空间」（读取 `.tkman` 或从健康云端拉取 `space.enc` 并输入同步口令/恢复码）重建本地同步索引；由于首次并集语义不会因本地缺失推断删除，业务数据安全无损。

### 6.4 远端完整性校验、`404` / 失踪设备 fail-closed 与共同自动副本检测

- **记录引用全字段校验**：下载前校验 `entry.object_rel_path` 符合规范 `records/<kind>/<shard>/<id-hash>/<rev>-<dev>-<hash>.enc`（无 `..`/空段/越界，且 `<kind>`/`<shard>`/`<id-hash>`/`<rev>`/`<dev>`/`<hash>` 与 `DeviceRecordRef` 计算值精确一致）；解析 `TKREC1\0\0` 后强制断言 `header.key_epoch == entry.key_epoch`。
- **严禁静默吞掉 `404` 或失踪设备**：
  - 对已验签 `manifest.enc` 引用的记录对象若服务端返回 `404` → 计入 `missing_or_corrupt_count` 并进入 **`PartialSuccess`** 告警，严禁视作“已删除/无变更”；
  - 对本地已记录 `known_active_devices` 中未吊销的设备，若本次 `list_device_ids()` 中其消失或 `manifest.enc` 返回 `404` → 计入 `missing_device_count` 并进入 **`PartialSuccess`** 告警（显式提示疑似远端被删/隐匿，绝不自动从 `known_active_devices` 移除）。
- **无共同自动副本检测**：对任意未吊销远端设备 `d`，比较本机 `auto_replica_fingerprints` 与 `remote_device_fingerprints[d].auto`；全空且 `delayed`（Gist）交集非空时标 `"gist_delayed_only"`，全空时标 `"no_common_auto_replica"`（提示“仅局域网或快照可迁移”）。
- **SEC-1 与 TOTP 硬不变量**：所有导入的 `host-owned` 凭证一律走 `apply_imported_host_owned_credential`（强置 `LegacyUnconfirmed` + `target: None`）；凭证绝不自动合并；`host-owned` 与 `setting` 双层硬禁 `keep_both`。

---

## 7. 完整 Data-Operation 矩阵

### 7.1 资产表

| 资产 | 存储位置 | 是否同步 | 是否入 `.tksnap` | 秘密保护 |
|---|---|---|---|---|
| 书签 / 分组 | `bookmarks.json` | 是（`bookmark` / `group`） | 是（`config`） | 云端 E2E 加密 |
| 凭证（含 TOTP / SEC-1 绑定） | `vault.json` | 可开关（`credential`） | 是（`credentials`，二次确认） | 本地主口令/DPAPI；导入强置 `LegacyUnconfirmed` |
| 可同步设置（6 项白名单） | `settings.json` | 是（`setting`） | 是（`config`） | 云端 E2E 加密（路径 `SHA-256` 隐匿键名） |
| 传输历史元数据 | `transfer_history.json` | 是（`transfer_event`） | 是（`history`） | 云端 E2E 加密 |
| 命令历史 | `command_history.json` | 默认关（跳敏感命令） | 可选（`history`） | 云端 E2E 加密 |
| 本地同步索引 | `local_sync_index.json` | **永不同步** | **永不导出** | 根密钥/设备私钥经 DPAPI `local-root-key/v1` 封装 |
| **副本配置与凭据** | **`sync_replicas.json`** | **永不同步** | **永不导出** | 凭据经 DPAPI **`replica-credentials/v1`** 封装；只写不读 |
| `app_lock.json` / `highlight_rules.json` / `session-restore/` / `quick_commands.json` / `known_hosts` / 终端输出 / scrollback / 会话日志 | 本地目录 | **永不同步** | **永不导出** | 既有隔离红线不变 |

### 7.2 操作矩阵

| 操作 | 锁屏门禁 | 并发互斥 | 远端副作用 | 失败语义 |
|---|---|---|---|---|
| 添加/编辑/启停/删除本地副本 | `ensure_unlocked` | 编辑/删除受 `sync_run_in_flight` 保护返 `Busy` | 无（不删云端数据） | `sync_replicas.json` 损坏/新版本 fail-closed；`auth_mode=none` 清除密文 |
| 测试连接（`sync_replica_test_connection`） | `ensure_unlocked` | 独立短超时 | **只读**（`OPTIONS`/`PROPFIND Depth: 0`） | 能力探测与脱敏错误类别 |
| 手动同步（`sync_run_now`） | `ensure_unlocked`（入口+每请求前+Phase C） | `sync_run_in_flight` 单飞 + 避让 `sync_kdf_in_flight` | `MKCOL`、`PUT` 不可变对象、`manifest.enc`、必要时合并 `space.enc` | 失败退避、部分失败标 `PartialSuccess` |
| 暂停 / 恢复（`sync_set_paused`） | `ensure_unlocked` | 立即置位协作中止 | 无 | 原子写 `paused` |
| 重置损坏副本配置（`sync_replicas_reset_corrupt`） | `ensure_unlocked` + `RESET`/`重置` | 受 `sync_run_in_flight` 保护返 `Busy` | 无 | 仅限 `Corrupt` 备份 `.bak-corrupt-*`；`UnsupportedVersion` 硬拒 |

### 7.3 写路径与锁序表

既有 Phase 1b 全序锁（**严禁逆序、严禁持锁 `.await` 网络、严禁 `store_commands.rs`/`data_consolidation.rs` 同步路径回调抢 `sync_lock`**）：

```text
sync_lock
  -> settings_lock
    -> transfer_history_lock
      -> command_history_lock
        -> credential_reference_gate (RwLock; 变更书签/凭证引用时取 write())
          -> vault (std::sync::Mutex<VaultSlot>)
            -> SHARED_DOCS
```

独立叶子同步短锁（互不嵌套）：`pending_snapshot_preview`（Phase 1b）、`sync_runtime_state`（Phase 2a）。
原子单飞守卫：`sync_kdf_in_flight`（Phase 1b）、`sync_run_in_flight`（Phase 2a）。
`sync_replicas.json` 读写统一受 `sync_lock` 保护（Phase B 网络期间不持 `sync_lock`）。

### 7.4 失败 / 回滚矩阵

| 故障点 | 结果 | 恢复路径 |
|---|---|---|
| 网络断连 / DNS / 超时 | 本地业务库与 `dirty_queue` 零丢失，状态 `WaitingNetwork`/`Failed` | 退避或手动重试 |
| `401` / `403` / `429` / `303` / 跨源重定向 / Digest 降级 | 停该副本本轮推送，其他副本继续；标 `PartialSuccess`/`Failed` | 修凭据/策略或等退避 |
| 已签名记录 `404` / 已知活跃设备失踪 / 篡改 / wrong `key_epoch` | **绝不当作删除**；跳过坏记录并进 `PartialSuccess` 告警 | 排查远端或补齐密钥纪元 |
| 远端 `space.enc` 缺失 / 损坏 / 未来版本 / 降级 `key_epoch` | fail-closed 不覆盖远端、不降级本地密钥 | 升级客户端或检查口令/副本 |
| Phase B 已 `PUT` 记录但未写 `manifest.enc` / Phase C 崩溃 | 不可变对象幂等保留，下次同步安全重传并补写 `manifest.enc` | 重新触发 `sync_run_now` |
| Phase C 检测到代数变化（退出空间/轮换纪元/锁库/切换凭证开关） | 丢弃本轮拉取并返回 `Conflict`（零错写） | 重新同步 |
| Phase C 写入业务库中途失败 | 复用 Phase 1b 原子写与预备份/回滚；触及凭证则锁回 `VaultSlot::Locked` | 保留 `.bak-*` 人工恢复 |
| 同步途中锁屏 | Phase B 每请求前查 `is_locked()` 取消；Phase C 复核放弃落盘 | 解锁后重试 |
| `sync_replicas.json` 损坏/未知版本 | fail-closed 禁读写 | `Corrupt` 经确认词备份重置并展示 `.bak-corrupt-*`；`UnsupportedVersion` 只读保护 |

### 7.5 秘密保护矩阵

| 秘密 | 落盘形式 | 内存保护 | IPC / UI / 日志 |
|---|---|---|---|
| WebDAV 密码 / S3 Secret Key / Gist Token | DPAPI（`TKtermial/sync/replica-credentials/v1`）密文；`auth_mode=none` 清除 | `Zeroizing<String>`、`Drop` 清零、脱敏 `Debug` | 只写不读，仅回 `hasCredentials`；日志零出现 |
| 同步根密钥 / 设备私钥 | DPAPI（`TKtermial/sync/local-root-key/v1`）密文 | `Zeroizing<[u8; 32]>` | 永不离开 `core`/`src-tauri` |
| 凭证密码/私钥/TOTP | `vault.json`；云端 XChaCha20-Poly1305 密文 | `Zeroizing` + `ZeroizingJson` | 日志/诊断/错误零出现 |

### 7.6 兼容矩阵

| 维度 | Phase 2a 策略 |
|---|---|
| `local_sync_index.json` v1（**显式字段扩展，向后兼容旧 v1**） | `LocalSyncIndex` 含 `#[serde(deny_unknown_fields)]`，本阶段新增均为 `#[serde(default)]`：`self_manifest_seq: u64`、`device_manifest_seqs: BTreeMap<DeviceId, u64>`、`device_manifest_hashes: BTreeMap<DeviceId, [u8; 32]>`、`known_active_devices: BTreeSet<DeviceId>`、`remote_device_fingerprints: BTreeMap<DeviceId, DeviceReplicaFingerprints>`、`monotone_revoked_devices: BTreeSet<DeviceId>`、`space_etag: Option<String>`、`self_manifest_etag: Option<String>`、`replica_config_epoch: u64`。**必须补旧 v1 JSON 缺失上述字段的反序列化兼容测试** |
| `ConflictEntry`（**显式字段扩展，向后兼容旧 v1**） | 新增 `#[serde(default)] pub remote_deleted: bool`（与说明 `#[serde(default)] pub local_deleted: bool`），配合修复 `sync_commands.rs:2844` 硬编码 `deleted = false` |
| 既有 `.tkman` (`TKMAN1\0`) 与 `.tksnap` (`TKSNAP1\0`) | 100% 兼容（`space.enc` 直接复用 `TKMAN1\0`） |
| WebDAV 条件写不支持 | 降级内容寻址不可变对象 + 设备专属 `manifest.enc` |
| 无 `sync_replicas.json` 的升级用户 | 启动正常，显示“未配置云端副本” |

### 7.7 预期但暂不实现清单

| 项目 | 归属阶段 |
|---|---|
| S3 兼容适配器（SigV4、`ListObjectsV2`、条件写探测） | Phase 2b |
| Gist 包级分片适配器（`flate2` 压缩、Base64、历史版本重建工具） | Phase 2c |
| 多后端组合完整矩阵与设备列表 UI/远端吊销按钮 | Phase 2c / Phase 3 前置 |
| 局域网 mDNS / UDP 发现与 Noise/TLS1.3 直连 | Phase 3 |
| 后台定时防抖与网络变更自动触发 | 真实 WebDAV 环境稳定后另行启用 |
| 远端孤立旧版本对象 GC 清理 | 后续版本 |
