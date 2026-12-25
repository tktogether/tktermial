# TKtermial Phase 1b 实施计划：同步引擎核心 + E2E 加密 + `.tksnap` 快照与最小 UI

- 日期：2026-12-25
- 版本：**Rev.2**（已闭环 Rev.1 独立双门禁审查 `F1–F4` Critical 与 `F5–F8` Important；可直接进入 TDD 实施）
- 基线提交：`33650c4`（Phase 1a 收口：`10 / 125 / 135` IPC 门禁、`Cargo.lock` 722 包零新增）
- 上位规范：[2026-12-25-phase1-sync-foundation-design.md](../specs/2026-12-25-phase1-sync-foundation-design.md)（Rev.2 §3、§4、§5、§6）
- 平台范围：Windows（当前交付与真机验收）+ 抽象预留 Android（`LocalKeyProtector` / `SyncReplicaAdapter`）；不涉及 Linux / Apple 生态 / Web
- MSRV 约束：`1.90`（[src-tauri/Cargo.toml](../../src-tauri/Cargo.toml) 声明 `rust-version = "1.90"`）
- 零新增包约束：`Cargo.lock`（当前 **722** 个 `[[package]]`）**零新增 `[[package]]`**；`ui/package.json` 与 `src-tauri/tauri.conf.json` 零新增依赖与权限

> [!IMPORTANT]
> **与真实代码核对后的 4 个关键契约修正（实施前必读）**
> 1. **`HostBinding::legacy` 真实符号**：上位规范 §3.3 简写为 `HostBinding::legacy_unconfirmed(owner_bookmark_id)`；源码 [core/src/credential_target.rs](../../core/src/credential_target.rs#L138-L145) 真实构造函数为 **`HostBinding::legacy(owner_bookmark_id)`**（固定返回 `target: None, state: HostBindingState::LegacyUnconfirmed, confirmed_at_unix_ms: None`）。
> 2. **`CredentialStore` 缺少未确认导入入口**：当前 `CredentialStore::add_host_owned`（[core/src/credentials.rs](../../core/src/credentials.rs#L937-L976)）强制要求 `CredentialTarget` 并构造 `Confirmed`。Task 1 需在 `core/src/credentials.rs` 新增 `add_host_owned_unconfirmed` 与 `replace_host_owned_unconfirmed`，统一调用 `HostBinding::legacy(owner)` 并写入 `host_owned` 集合（锁序 `vault → host_bindings → host_owned`）。
> 3. **DPAPI 熵域隔离**：当前 [core/src/credentials.rs](../../core/src/credentials.rs#L584-L650) 的 `dpapi::protect/unprotect` 为 `pub(super)` 且硬编码 `b"TKtermial/credential-vault/machine-binding/v2"`。Task 1 抽取 `pub(crate) fn dpapi_protect_with_entropy` / `dpapi_unprotect_with_entropy`，同步层 `DpapiKeyProtector` 必须使用独立域熵 **`b"TKtermial/sync/local-root-key/v1"`**，避免与 `vault.json` 机器绑定密文跨上下文混用。
> 4. **AAD 增强携带 `key_epoch`**：在 Rev.2 §3.2 规范化二进制 AAD 基础上显式纳入 **`key_epoch(u64 BE)`**，彻底封堵跨密钥纪元密文重放（详见 §2.2）。

---

## 1. `Cargo.lock` 依赖与 MSRV 核查结论

经直接核查 [core/Cargo.toml](../../core/Cargo.toml)、[Cargo.lock](../../Cargo.lock) 与 `D:\dev-env\cargo\registry\src` 源码清单：

| Crate | `Cargo.lock` 锁定版本 | `core/Cargo.toml` 新增声明 | MSRV | 传递依赖核实 | 新增 `[[package]]` |
|---|---|---|---|---|---|
| `argon2` | `0.6.0` | `argon2 = { version = "0.6", default-features = false, features = ["alloc", "zeroize"] }` | `1.85`（≤ `1.90`） | `base64ct 1.8.3`、`blake2 0.11.0`、`cpufeatures 0.3.1`、`zeroize 1.9.2` **均已锁定**（未开启 `parallel`） | **0** |
| `hkdf` | `0.13.0` | `hkdf = "0.13"` | `1.85`（≤ `1.90`） | `hmac 0.13.0`、`digest 0.11.3`（与 `core` 既有 `sha2 0.11.1`、`blake2 0.11.0` 同代）**均已锁定** | **0** |
| `chacha20poly1305` | `0.10.1` | `chacha20poly1305 = { version = "0.10", default-features = false, features = ["alloc"] }` | 无更高限制（已由 `age 0.11.5` 编译） | `aead 0.5.2`、`chacha20 0.9.1`、`cipher 0.4.4`、`poly1305 0.8.0`、`zeroize 1.9.2` **均已锁定** | **0** |
| `ring` | `0.17.14` | 已直接依赖，零改动 | — | 复用 `SystemRandom` 与 `Ed25519KeyPair` | **0** |
| `data-encoding` / `base64` / `sha2` / `zeroize` / `windows-sys` | 已锁定 | 已直接依赖，零改动 | — | `BASE32_NOPAD`、`STANDARD`、`Sha256`、`Zeroizing`、`CryptProtectData`/`CryptUnprotectData` | **0** |

**特征与锁文件精确说明**：
- `argon2 0.6.0` 关闭默认特征并显式启用 `["alloc", "zeroize"]` 后，`Cargo.lock` 总包数仍严格保持 **722**（**零新增 `[[package]]`**），**仅在 `argon2 0.6.0` 条目新增 `argon2 → zeroize` 依赖边**（`password-hash` 由工作区既有 `ssh-key` 保留）。
- `argon2 0.6.0` **未启用 `parallel` 特征**（纯单线程执行），因此生产参数与上限按单线程防 OOM 与桌面响应收紧（见 §2.2）。
- `chacha20poly1305 0.10.1` 禁用默认 `getrandom`；所有 salt（16B）、nonce（24B）、`space_id`、`file_id`、恢复码原始熵（32B）均显式由 `ring::rand::SystemRandom` 填充。
- Task 1 TDD 第一步先执行 `cargo check -p core --offline` 验证 `argon2::Argon2::hash_password_into` 与 `XChaCha20Poly1305` 导出，并核对 `git diff Cargo.lock` 零新增 `[[package]]`。

---

## 2. Task 1：`core/` 加密底座、记录模型、合并引擎、`.tksnap` 与离线调度抽象

### 2.1 目标文件清单

- 修改：[core/Cargo.toml](../../core/Cargo.toml)（新增上述 3 行最小依赖）
- 修改：[core/src/lib.rs](../../core/src/lib.rs)（导出 `pub mod sync;`）
- 修改：[core/src/credentials.rs](../../core/src/credentials.rs)（抽取 `pub(crate) fn dpapi_protect_with_entropy` / `dpapi_unprotect_with_entropy`；新增 `CredentialStore::add_host_owned_unconfirmed` 与 `replace_host_owned_unconfirmed`）
- 新增：`core/src/sync/mod.rs`
- 新增：`core/src/sync/crypto.rs`
- 新增：`core/src/sync/model.rs`
- 新增：`core/src/sync/merge.rs`
- 新增：`core/src/sync/snapshot.rs`
- 新增：`core/src/sync/scheduler.rs`

### 2.2 `core/src/sync/crypto.rs`（加密底座、定长包裹布局与本地密钥保护）

1. **错误枚举 `SyncCryptoError`**：全编译期固定短语（`InvalidPassphrase` / `PassphraseTooShort` / `InvalidKdfParams` / `InvalidRecoveryCode` / `InvalidRecordId` / `InvalidNonce` / `InvalidWrappedKey` / `AeadFailed` / `KeyProtectorUnavailable` / `KeyProtectorFailed` / `RngFailed` / `SignatureInvalid` / `Internal`），零口令、零恢复码、零密文、零路径回显。
2. **Argon2id（`Algorithm::Argon2id`, `Version::V0x13`，单线程无 `parallel`）**：
   - 默认生产参数 `KdfParams::default_production()`：`m_kib = 65_536`（64 MiB）、`t_cost = 3`、`p_cost = 1`、输出 `32` 字节（`Zeroizing<[u8; 32]>`）。
   - 反降级与防 DoS 硬边界 `validate_kdf_params(&KdfParams)`（较上位规范 §3.2 `1 GiB` 收紧为单线程防 OOM 上限 **`512 MiB`**，闭环 `F6`）：
     - 下限：`m_kib >= 19_456`（19 MiB）、`t_cost >= 2`、`p_cost >= 1`
     - 上限：`m_kib <= 524_288`（512 MiB）、`t_cost <= 16`、`p_cost <= 4`
     - `salt.len() == 16`
   - 单元测试低成本开关：**仅在 `#[cfg(test)]`** 提供 `pub(crate) fn test_kdf_params()`（`m_kib = 256, t_cost = 1, p_cost = 1`）与 `derive_key_with_params_unchecked_for_test`；非测试构建物理不存在绕过下限的入口。
   - 生产口令校验 `validate_passphrase_len(pass: &str)`：最小 `12` Unicode 字符、最大 `4_096` UTF-8 字节。
3. **HKDF-SHA256 子密钥派生（精确冻结 `salt` 与 `info`，闭环 `F6`）**：
   全部复用 `hkdf 0.13` + `sha2::Sha256`，输出一律包裹 `Zeroizing<[u8; 32]>`：

   | 派生函数 | `ikm` | 精确 `salt` | 精确 `info` |
   |---|---|---|---|
   | `derive_record_key` | `root_key (32B)` | `Some(nonce_24)`（24B 随机记录 nonce） | `b"tktermial/v1/record-key\0" \|\| space_id(16B) \|\| key_epoch(u64 BE) \|\| kind_u8(1B) \|\| record_id_utf8` |
   | `derive_manifest_key` | `root_key (32B)` | `Some(space_salt_16)`（16B 空间随机 salt） | `b"tktermial/v1/space-manifest\0" \|\| space_id(16B) \|\| key_epoch(u64 BE)` |
   | `derive_passphrase_wrap_key` | `pass_derived_32` | `Some(space_salt_16)`（16B 空间随机 salt） | `b"tktermial/v1/passphrase-wrap\0" \|\| space_id(16B) \|\| key_epoch(u64 BE)` |
   | `derive_recovery_wrap_key` | `recovery_raw_32` | `Some(space_salt_16)`（16B 空间随机 salt） | `b"tktermial/v1/recovery-wrap\0" \|\| space_id(16B) \|\| key_epoch(u64 BE)` |
   | `derive_snapshot_key` | `snapshot_root_key (32B)` | `Some(file_id_16)`（16B 快照随机 `file_id`） | `b"tktermial/v1/snapshot-v1\0" \|\| file_id(16B)` |

4. **XChaCha20-Poly1305 AEAD & 定长 `72B` 包裹布局（闭环 `F6`）**：
   - Nonce：`24` 字节随机 `XNonce`（`SystemRandom` 填充）。
   - **记录密文布局**：`nonce(24B) || ciphertext || poly1305_tag(16B)`；解密前校验 `ciphertext.len() >= 40`。
   - **规范化二进制 AAD**（硬校验 `!record_id.is_empty()`、`record_id.len() <= u16::MAX`、无禁止控制/Bidi/不可见字符、`kind_u8 ∈ 1..=7`）：
     ```text
     b"TKSYNC1\0"
       || space_id (16B)
       || key_epoch (u64 BE)
       || kind_u8 (1B, 1..=7)
       || deleted_u8 (1B, 0|1)
       || revision.counter (u64 BE)
       || revision.device_id (16B)
       || content_hash (32B)
       || len(record_id) (u16 BE)
       || record_id_utf8
     ```
   - **`*_wrapped_root_key` 定长布局（严格 72 字节）**：
     ```text
     nonce (24B) || wrapped_root_key_ct (32B) || poly1305_tag (16B)  // 总长恒 72B
     ```
     解包前强制校验 `blob.len() == 72`（否则返回 `InvalidWrappedKey`）；固定 AAD：
     `b"TKWRAP1\0" || space_id(16B) || purpose_u8(1=passphrase|2=recovery) || key_epoch(u64 BE)`。
   - **改密内存回解验证（闭环 `F1`）**：提供 `wrap_root_key_verified(...)`——包裹完成后**立即**用同一 KEK 在内存中执行 `unwrap` 并以 `credentials::constant_time_eq` 断言等于原 `root_key`，失败返回 `Internal` 且绝不替换旧字段。
5. **恢复码生成 / 归一化 / 校验**：
   - 32B `SystemRandom` + 2B 截断校验 `SHA-256(b"tktermial/v1/recovery-checksum\0" || raw_32)[..2]` = 34B → `BASE32_NOPAD`（55 字符，`A-Z2-7`，无易混字符 `0`/`1`/`8`/`9`）→ 按 5 字符用 `-` 分组（11 组），返回 `Zeroizing<String>`。
   - 归一化：剥离 ASCII 空白与 `-`，ASCII 小写转大写，拒绝任何非 `A-Z2-7` 字符、长度恒为 `55`；`constant_time_eq` 校验 2B 校验和；临时缓冲全 `Zeroizing`。
6. **Ed25519 设备签名密钥对**（复用 `ring::signature::Ed25519KeyPair`）：PKCS#8 私钥包裹 `Zeroizing<Vec<u8>>` + 32B 公钥。
7. **`LocalKeyProtector` 平台抽象与 Windows DPAPI 实现**：
   - `DpapiKeyProtector`（`#[cfg(windows)]`）：复用 `credentials::dpapi_protect_with_entropy` / `dpapi_unprotect_with_entropy`，固定独立域熵 **`b"TKtermial/sync/local-root-key/v1"`**，`CRYPTPROTECT_UI_FORBIDDEN`，不设 `LOCAL_MACHINE`。
   - 非 Windows 编译期提供 `UnavailableKeyProtector`（fail-closed 返回 `KeyProtectorUnavailable`），为 Phase 4/5 `AndroidKeystoreProtector` 预留实现位。

### 2.3 `core/src/sync/model.rs`（记录模型、`SpaceManifest` 独立信封、`LocalSyncIndex`）

- **`RecordKind`（冻结 `#[repr(u8)]` `1..=7`）**：`Bookmark = 1`、`Group = 2`、`Credential = 3`、`Setting = 4`、`ConnectionEvent = 5`、`CommandEvent = 6`、`TransferEvent = 7`。
- **`Revision`**：`{ counter: u64, device_id: Uuid }`（先比 `counter`，再比 `device_id` 字节序）。
- **`SyncRecord`**：`{ id, kind, revision, content_hash: [u8; 32], deleted, ciphertext, updated_at_unix_ms }`；手写 `Debug` 脱敏。
- **`validate_record_id_for_kind(id, kind)` & `reject_excluded_asset_or_key` 精确作用域（闭环 `F6`）**：
  - 前缀硬校验：`bookmark:<uuid>`、`group:<uuid>`、`credential:<uuid>`、`setting:<6项白名单>`、`conn:<uuid>`、`command:<uuid>`、`transfer:<historyKey>`（经 `transfer_history::validate_history_key`）。
  - **`reject_excluded_asset_or_key` 严格仅作用于 `record_id` / `setting_key` / `kind` / 资产类型标识**，**严禁**对 `Bookmark.name`、`Group.name`、`TransferEvent.local_path` 等用户数据字段做子串拒绝（避免合法主机名为 `app_lock.json` 或路径含 `session-restore` 时被误杀！）。
- **`SpaceManifest` 内部私有体 + 冻结 `TKMAN1\0` 导出信封（闭环 `F2` / `F6`）**：
  - 内部结构：`space_id`, `protocol_version (=1)`, `key_epoch`, `kdf_params`, `salt: [u8; 16]`, `passphrase_wrapped_root_key: Vec<u8>`（恒 72B）, `recovery_wrapped_root_key: Vec<u8>`（恒 72B）, `created_at_unix_ms`, `credential_sync_enabled`（默认 `true`）, `device_registry`, `revoked_devices`, `transfer_history_cleared_at_unix_ms`, `command_history_cleared_at_unix_ms`；手写 `Debug` 脱敏 `salt` 与 `*_wrapped_root_key`。
  - **独立导出/导入文件 `.tkman` 二进制信封布局（硬上限 `64 KiB`）**：
    1. 魔数：`b"TKMAN1\0"`（7 字节）
    2. 版本：`u16 BE = 1`（2 字节，`!= 1` 拒载 `UnsupportedVersion`）
    3. 公开头长度：`u32 BE`（硬上限 `16 * 1024` 字节）
    4. 公开头 JSON（`#[serde(deny_unknown_fields)]`）：`{ space_id, protocol_version, key_epoch, kdf_params, salt_b64 (16B), passphrase_wrapped_root_key_b64 (72B), recovery_wrapped_root_key_b64 (72B) }`
    5. 密文长度：`u32 BE`（硬上限 `48 * 1024` 字节，至少 `40` 字节）
    6. 密文：`nonce(24B) || XChaCha20-Poly1305(manifest_private_json) || tag(16B)`，使用 `derive_manifest_key(root_key, space_id, key_epoch, salt)` 加密；`AAD = magic(7) || version(u16 BE) || header_len(u32 BE) || header_bytes`。
    - 另支持将该 `.tkman` 字节经标准 Base64 编解码用于 UI「粘贴密文包」加入。
- **`LocalSyncIndex`（`<app_data_dir>/local_sync_index.json` v1，独立于业务库、永不同步、永不入快照）**：
  - `schema_version: u32 = 1`（严格 `store::probe_schema_version_object` 探测精确整数 `1`；非法/未来版本进入 `UnsupportedVersion` 只读保护；损坏绝不静默覆写）。
  - `space_id`, `device_id`, `device_display_name`, `device_pubkey`, `sealed_device_privkey_b64`（DPAPI）。
  - `sealed_root_key_b64`（当前 `key_epoch` 的 DPAPI 密文）、`key_epoch`。
  - **`previous_sealed_root_keys: BTreeMap<u64, String>`**（闭环 `F1`：密钥轮换时保留旧纪元 DPAPI 封装根密钥，直至重加密验证完成并显式清理前绝不丢弃旧密钥）。
  - `lamport_clock: u64`、`manifest: SpaceManifest`、`records: BTreeMap<String, LocalRecordMeta>`、`conflicts: Vec<ConflictEntry>`（仅服务于已初始化同步空间的加密持久化冲突队列，闭环 `F4`）、`replica_cursors: BTreeMap<String, String>`、`dirty_queue: BTreeSet<String>`、`last_sync_error: Option<String>`（仅固定错误码）。
  - 原子写复用 `credentials::write_atomic`，读写经 `fs_guard` 校验重解析点与祖先目录；大小硬上限 `32 MiB`。

### 2.4 `core/src/sync/merge.rs`（合并与冲突引擎 + SEC-1 / TOTP fail-closed）

1. **通用记录级合并规则**：
   - 首次同步取并集，绝不推断“本地缺失 = 删除”；同 `content_hash` 幂等无操作。
   - 不同 `content_hash`：非凭证记录较大 `revision` 胜出；同 `revision` 不同 hash 全类型必冲突。
   - **凭证记录（`RecordKind::Credential`）绝不自动合并**：并发修改生成冲突，无「应用到全部」；**`host-owned` 凭证冲突硬禁用 `keep_both`（仅允许 `keep_local` / `keep_remote`，闭环 `F4`，严禁触发 `host_owner_taken()` 或静默降级为 `shared`）**。
   - `Group` 并发修改不自动迁移子主机；`Setting` 禁墓碑；`CommandEvent` 仅当 `sync_enabled == true` 且未命中 `is_sensitive_command` 时参与；`TransferEvent` 严格按 `history_key` 去重并遵守 `tombstones` 与 `transfer_history_cleared_at_unix_ms`。
2. **SEC-1 硬不变量**：导入新增/变更目标、缺失目标或含 `totp` 的 `host-owned` 凭证，**强制调用 `HostBinding::legacy(owner_bookmark_id)`**（`target: None`, `state: LegacyUnconfirmed`, `confirmed_at_unix_ms: None`）；远端 `bound_target` 仅作预览提示 `remote_target_hint`；始终写入 `host_owned` 集合。
3. **TOTP 冻结校验**（复用 [core/src/totp.rs](../../core/src/totp.rs)）：非法 Base32 / 算法 / digits / period / 秘密长度整条拒收（`invalid_totp`），不崩库、不回显秘密。

### 2.5 `core/src/sync/snapshot.rs`（`.tksnap` 二进制编解码）

- **布局**：`b"TKSNAP1\0"` (8B) + `version: u16 BE = 1` + `header_len: u32 BE (<= 64 KiB)` + 公开头 JSON（**`#[serde(deny_unknown_fields)]`，不含 `plaintext_sha256_hex`**，含 `file_id`, `created_at_unix_ms`, `scopes`, `kdf`, `salt_b64`, `nonce_b64`, `record_count`）+ `ct_len: u64 BE (<= 128 MiB)` + `XChaCha20-Poly1305` 密文（含 16B Tag；`AAD = magic || version || header_len || header_bytes`）。
- **密文内信封**（`Zeroizing<Vec<u8>>`）：`{ plaintext_sha256_hex, transfer_history_cleared_at_unix_ms, command_history_cleared_at_unix_ms, records }`。
- **防 DoS 炸弹**：总长上限校验、零尾随字节、`record_count <= 200_000`、`validate_kdf_params`（`19 MiB ..= 512 MiB`）、恒定时间校验 `plaintext_sha256_hex` 与 `record_count`、`scopes` 越界混入拒载。
- **范围过滤**：`config`（`Bookmark`/`Group`/`Setting`）、`credentials`（需 `vault` 解锁）、`history`（`TransferEvent` + 可选且开启中的 `CommandEvent`）。强制独立口令 ≥12 字符。
- **快照冲突一次性裁决（闭环 `F4`）**：`build_snapshot_preview` 返回 `conflicts`（含 `is_host_owned`、`allowed_resolutions`——`host-owned` 凭证恒为 `["keep_local", "keep_remote"]`，不含 `keep_both`！、`remote_target_hint`、`has_totp`、`invalid_reason`）与 `preview_token`；`apply` 要求 `decisions` 覆盖全部冲突项且零未知/重复 ID，**不在未初始化机器留存任何密文冲突**。

### 2.6 `core/src/sync/scheduler.rs`（仅离线核心抽象）

- `SyncReplicaAdapter` trait（`probe`, `pull_manifest`, `pull_records`, `push_records`, `push_manifest`）、单飞状态机 `SyncSchedulerState`（`Idle | Syncing | PartialSuccess | Failed | WaitingNetwork | VaultLocked`）、指数退避 `RetryBackoff`（5s → 300s）。不接 WebDAV/S3/Gist/LAN。

### 2.7 Task 1 TDD 单测清单

- `crypto`：Argon2id 向量与 `19 MiB / 512 MiB` 边界；HKDF-SHA256 RFC 5869 与全部 5 组 `salt`/`info` 域分离；XChaCha20-Poly1305 往返与篡改 nonce/ct/tag/AAD（含 `key_epoch`、`kind_u8`、`deleted`、`revision`、`record_id`）；`record_id.len() > u16::MAX` 拒载；`*_wrapped_root_key` 定长 72B 校验与 `wrap_root_key_verified` 回解校验；恢复码往返/篡改/长度拒绝；Ed25519 验签；`DpapiKeyProtector`（`#[cfg(windows)]`）往返与错域熵拒解。
- `model`：`RecordKind` `1..=7`；`reject_excluded_asset_or_key` 拒排除资产但**放行**主机名含 `app_lock.json` / 路径含 `session-restore`；`TKMAN1\0` `.tkman` 信封往返、错 `root_key`、篡改头、超 64 KiB 拒载；`LocalSyncIndex` `serde_json::Value` 严格版本矩阵 + `previous_sealed_root_keys` 持久化。
- `merge`：首次并集不删；凭证绝不自动合并；**`host-owned` 凭证冲突硬拒 `keep_both`**；SEC-1 `HostBinding::legacy(owner)` 断言；TOTP 冻结校验 fail-closed；`TransferEvent` 按 `history_key` 去重与水位防复活；`add_host_owned_unconfirmed` / `replace_host_owned_unconfirmed` 锁序与标记集合断言。
- `snapshot`：三范围往返、公开头无 `plaintext_sha256_hex`、错口令/损坏/篡改/v2/炸弹/`scopes` 越界全拒载、冲突缺决策/重复 ID/`host-owned` 选 `keep_both` 拒载、`preview_token` TOCTOU。
- `scheduler`：单飞、部分成功、退避边界与成功清零、`VaultLocked`。

---

## 3. Task 2：`src-tauri/` 同步空间 / `.tkman` / `.tksnap` IPC、锁序、事务回滚与 `app_lock` 门禁

### 3.1 最终精确 IPC 清单（共 **16** 项，全部 `APP_LOCK_GATED_COMMANDS`）

新建 `src-tauri/src/sync_commands.rs` 并在 [src-tauri/src/lib.rs](../../src-tauri/src/lib.rs) 注册。全部 `camelCase` DTO、固定短语 `SyncIpcError { code, message }`（`code` 为 `snake_case`，锁定态恒序列化为 `{ "code": "app_locked", "message": "application is locked" }`，直接兼容 [ui/src/features/appLock/api.ts](../../ui/src/features/appLock/api.ts#L136-L152) 的 `isAppLockedError`）、手写脱敏 `Debug`。

| # | 命令名 | 需 `vault` 解锁 | 关键安全与事务契约 |
|---|---|---|---|
| 1 | `sync_status` | 否 | 返回初始化态、加载状态（`ok`/`missing`/`corrupt`/`unsupported_version`）、设备 ID、`key_epoch`、`previous_epoch_count`、凭证同步开关、待推送数、未决冲突数、最后错误码（零秘密/路径） |
| 2 | `sync_create_space` | 否 | `sync_kdf_in_flight` 单飞；口令 ≥12 + 确认；前置拒已存在/损坏/未来版本；`spawn_blocking` Argon2id + Ed25519 + 恢复码；DPAPI 封装落盘 `local_sync_index.json`；**一次性返回恢复码** |
| 3 | `sync_join_space` | 否 | **闭环 `F2`**：验证前与持 `sync_lock` 后**双重检查** `local_sync_index.json`——已存在/损坏/未来版本硬拒（`space_already_exists` / `corrupt` / `unsupported_version`），**绝不静默覆写既有 DPAPI 密钥**；`sync_kdf_in_flight` 单飞；`spawn_blocking` 解析 `.tkman` 文件或粘贴 Base64、`validate_kdf_params`、校验 `protocol_version == 1`、解包 `root_key` 并校验私有体 AAD；复核 `ensure_unlocked()` 后原子落盘 |
| 4 | `sync_set_credential_sync` | 否 | 切换 `credential_sync_enabled` 并更新本地索引（不删既有凭证） |
| 5 | `sync_rotate_passphrase_or_key` | 轮换重加密凭证时**必选** | **闭环 `F1`**：`sync_kdf_in_flight` 单飞 + 限速退避（连续失败节流）；`change_passphrase` 校验旧口令/恢复码 + 新口令 ≥12 与确认 → **内存 `unwrap(wrap(root_key)) == root_key` 回解验真** → 仅更新 `passphrase_wrapped_root_key`（不动 `recovery_wrapped_root_key` 与 `sealed_root_key_b64`）；`rotate_root_key` 先生成 `local_sync_index.json.bak-rotate-<suffix>`（失败中止）→ 旧 `sealed_root_key_b64` 存入 `previous_sealed_root_keys` → 同步用新恢复码（或验证后的原恢复码）重包 `recovery_wrapped_root_key`；新恢复码强制走一次性展示 + 勾选门禁；写盘失败原文件零改动 |
| 6 | `sync_leave_local_space` | 否 | **闭环 `F8`**：持 `sync_lock`；校验确认词（`"LEAVE"`/`"退出"`）；先调用 `fs_guard::backup_and_remove_file` 保留 `local_sync_index.json.bak-leave-<unix_ms>[-<n>]`；清空内存预览；**绝不删除主机/凭证/设置/历史** |
| 7 | `sync_reset_corrupt_index` | 否 | **闭环 `F8`**：仅当 `local_sync_index.json` 为 `Corrupt` 态且确认词匹配（`"RESET"`/`"重置"`）时，经 `fs_guard::backup_and_remove_file` 保留 `.bak-corrupt-<unix_ms>[-<n>]` 并清空预览；`UnsupportedVersion` 只读保护硬拒 |
| 8 | `sync_pick_manifest_path` | 否 | **闭环 `F2`**：参数 `mode: "export" | "import"`，复用 `file_picker.rs` Win32 `GetSaveFileNameW` / `GetOpenFileNameW`（`.tkman` 筛选器、`OFN_NOCHANGEDIR`、owner `HWND` 校验、单飞守卫） |
| 9 | `sync_export_manifest` | 否 | **闭环 `F2` / `F6`**：导出当前空间 `TKMAN1\0` `.tkman` 信封文件；`overwrite: bool` 默认 `false`（存在即拒 `already_exists`）；禁 `<app_data_dir>` 子路径/ADS/保留名/重解析点；零明文 `root_key`/恢复码 |
| 10 | `sync_pick_snapshot_export_path` | 否 | 复用 `file_picker.rs` Win32 `GetSaveFileNameW`（`.tksnap` 筛选器） |
| 11 | `sync_pick_snapshot_import_path` | 否 | 复用 `file_picker.rs` Win32 `GetOpenFileNameW`（`.tksnap` 筛选器） |
| 12 | `sync_snapshot_export` | 含 `credentials` 时**必选** | **闭环 `F6`**：`sync_kdf_in_flight` 单飞；`overwrite: bool` 默认 `false`（存在即拒 `already_exists`）；独立口令 ≥12；含 `credentials` 必校验 `vault` 已解锁（`vault_locked`）且 `confirm_include_credentials == true`；复用 `import_export_commands` 路径守卫；全内存加密 + `write_bytes_atomic` |
| 13 | `sync_snapshot_preview` | 含 `credentials` 时**必选** | **闭环 `F5`**：`sync_kdf_in_flight` 单飞；有界读取 `.tksnap` → `spawn_blocking` Argon2id + AEAD + 密文内 `plaintext_sha256_hex`；含 `credentials` 必校验 `vault` 已解锁；**写预览槽前二次 `state.ensure_unlocked()?` 并复核同一 `vault_session_token`**；记录单调时钟 `Instant::now()`（10 分钟 TTL）；返回零秘密 diff 与冲突清单 |
| 14 | `sync_snapshot_apply` | 含 `credentials` 时**必选** | **闭环 `F3` / `F4` / `F5`**：严格接收 `decisions: Vec<SnapshotDecision>` 一次性裁决全部快照冲突（`host-owned` 禁 `keep_both`）；复核 `preview_token`、**单调 TTL** 与 **`vault_session_token`**（失配即 `preview_stale`）；执行 **4 阶段事务回滚**（见 §3.4）；成功后若已初始化同步空间则推进 `lamport_clock` 并记入 `dirty_queue` |
| 15 | `sync_conflicts_list` | 否 | 仅查询**已初始化同步空间**持久化冲突队列元数据与脱敏提示（`is_host_owned`、`allowed_resolutions`、`remote_target_hint`、`has_totp`、`invalid_reason`；零秘密明文） |
| 16 | `sync_conflict_resolve` | 凭证冲突**必选** | **严格单条**（无 batch 参数）；`host-owned` 凭证禁 `keep_both`；含目标变更或 `totp` 必落 `HostBinding::legacy(owner)` |

### 3.2 `app_lock` 门禁精确计数与静态审计对齐（闭环 `F7`）

| 计数维度 | Phase 1a 基线（`33650c4`） | Phase 1b 增量 | Phase 1b 新精确计数 |
|---|---|---|---|
| `APP_LOCK_ALLOWLIST` | `10` | `+0`（绝不扩张白名单） | **`10`** |
| `APP_LOCK_GATED_COMMANDS` | `125` | `+16` | **`141`** |
| `generate_handler!` | `135` | `+16` | **`151`** |

**强制同步更新**：
1. [src-tauri/src/app_lock.rs](../../src-tauri/src/app_lock.rs#L1094-L1122)：`static_handler_classification_covers_all_135_commands` → `static_handler_classification_covers_all_151_commands`（断言 `10 / 141 / 151`）。
2. [src-tauri/src/commands.rs](../../src-tauri/src/commands.rs#L19348-L19395)：`static_source_audit_for_gates_upgrades_and_emit_suppression`（`125` → `141`；加入 `sync_commands.rs`；**全部 16 条命令** `#[tauri::command]` 函数体前 600 字符内必含 `state.ensure_unlocked()?`，并在剥离注释/字符串后的完整函数体断言入口 + 持锁 + I/O 返回前多重 `ensure_unlocked()`）。
3. [src-tauri/src/commands.rs](../../src-tauri/src/commands.rs#L4306-L4324)：`backup_kind_for` **必须在匹配 `VAULT_BACKUP_PREFIX` 与 `BOOKMARKS_BACKUP_PREFIX` 之前**，使用 `starts_with_ignore_ascii_case` 提前拦截 `bookmarks.json.bak-snapshot-` 与 `vault.json.bak-snapshot-`（与 `.bak-schema-` 同级豁免 `vault_delete_backup` 误删，闭环 `F3`）。

### 3.3 全局无环锁序、`sync_kdf_in_flight` 与 `PendingSnapshotPreview` 生命周期（闭环 `F5` / `F6`）

在 `AppState`（[src-tauri/src/commands.rs](../../src-tauri/src/commands.rs#L644-L705)）新增：
- `pub sync_lock: Arc<tokio::sync::Mutex<()>>`
- `sync_kdf_in_flight: Arc<AtomicBool>`（RAII `SyncKdfGuard` Drop 释放；防并发双 Argon2id OOM）
- `pending_snapshot_preview: Arc<std::sync::Mutex<Option<PendingSnapshotPreview>>>`（**叶子同步短锁**，记录 `created_at: std::time::Instant` 单调 10 分钟 TTL 与 `vault_session_token: Option<usize>` / `Arc::ptr_eq` 身份绑定）
- **全路径清零钩子（闭环 `F5`）**：在 `AppState::cancel_pending_prompts()`（[commands.rs:919](../../src-tauri/src/commands.rs#L919)）、`AppState::lock_vault_and_teardown()`（[commands.rs:938](../../src-tauri/src/commands.rs#L938)）以及 Phase D 回滚锁回 `VaultSlot::Locked` 路径**全部**调用 `self.clear_pending_snapshot_preview()`。

```mermaid
flowchart TD
  subgraph Disjoint["互不相交的独立锁域与单飞守卫"]
    direction TB
    L0["app_lock: verify_in_flight → app_lock_transition → emit_gate → app_lock.runtime"]
    LKDF["sync_kdf_in_flight (AtomicBool + RAII Drop，仅防并发 Argon2id OOM)"]
    LLEAF["pending_snapshot_preview (叶子 std::sync::Mutex，仅存取/全路径清零)"]
  end

  subgraph DataOrder["业务与同步严格全序（禁止逆序、禁止跨 .await 持同步锁）"]
    direction TB
    S1["1. sync_lock (tokio::sync::Mutex)"]
    S2["2. settings_lock (tokio::sync::Mutex)"]
    S3["3. transfer_history_lock (tokio::sync::Mutex)"]
    S4["4. command_history_lock (tokio::sync::Mutex)"]
    S5["5. [spawn_blocking 内部] credential_reference_gate (RwLock)"]
    S6["6. vault (std::sync::Mutex&lt;VaultSlot&gt;; 内序: vault → host_bindings → host_owned)"]
    S7["7. SHARED_DOCS (std::sync::Mutex&lt;StoreDocState&gt;)"]
    S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S7
  end

  S1 -. "纯内存取快照/置空" .-> LLEAF
  L0 -. "cancel_pending_prompts / lock_vault_and_teardown 清零" .-> LLEAF
```

### 3.4 `sync_snapshot_apply` 精确 4 阶段回滚与崩溃语义（闭环 `F3`）

- **Phase A（Pre-flight）**：按 §3.3 全序加锁；校验全部目标文件（`bookmarks.json`、`settings.json`、`transfer_history.json`、可选 `command_history.json`、可选 `vault.json`）均非重解析点、非 `UnsupportedVersion`/`Corrupt`；记录每个文件 `existed: bool` 与旧字节快照（`Zeroizing<Vec<u8>>`）；全内存合并序列化并完成 `vault.json` 加密。**任一失败 → 0 文件改动、0 备份生成。**
- **Phase B（统一后缀全量预备份）**：泛化 `unique_backup_suffix`（[commands.rs:4345](../../src-tauri/src/commands.rs#L4345)）跨全部目标前缀选定唯一 `<unix_ms>[-<n>]`；对全部 `existed == true` 目标创建 `<filename>.bak-snapshot-<suffix>`（`create_new(true)` + `sync_all()`）。**任一失败 → 删除本次已建备份并中止。**
- **Phase C（顺序原子写 + 逆序回滚）**：按固定顺序 `write_bytes_atomic` 并记录 `committed`；若第 `k` 个失败，**逆序**处理前 `k-1` 个（`existed == true` 用旧字节原子写回；`existed == false` 删除新建文件）；同步回滚 `SHARED_DOCS` 与 `CredentialStore` 内存态。
- **Phase D（二次回滚失败 fail-closed）**：若逆序回滚本身失败且涉及 `vault.json`，**立即锁回 `VaultSlot::Locked`、清空 `service` 并清零 `pending_snapshot_preview`**；保留全部 `.bak-snapshot-<suffix>` 并返回含备份后缀的恢复指引错误。
- **崩溃窗口声明**：若进程在第 2→3 个文件原子写之间被强杀（无自动 WAL），依赖同一后缀 `.bak-snapshot-<suffix>` 人工恢复，在 UI 与验收文档中诚实告知。
- **同步索引联动**：若本机已初始化同步空间，全部写入成功后推进 `lamport_clock` 并将变更记录 ID 加入 `dirty_queue`；未初始化时零副作用。

### 3.5 文件选择器与路径守卫复用边界

修改 [src-tauri/src/file_picker.rs](../../src-tauri/src/file_picker.rs)（零新增依赖）：
- 新增 `TKSNAP_FILTER_SPEC`（`.tksnap`）与 `TKMAN_FILTER_SPEC`（`.tkman`）及参数化建议名清洗函数。
- `Win32FilePicker` 复用同一 `GetOpenFileNameW` / `GetSaveFileNameW`、`OFN_NOCHANGEDIR`、owner `HWND` 校验与单飞守卫；导出/导入路径校验复用 [import_export_commands.rs](../../src-tauri/src/import_export_commands.rs#L905-L990) 抽取的 `pub(crate)` 守卫函数。

---

## 4. Task 3：`ui/` 最小 Windows 同步与快照 UI

### 4.1 文件布局

- 新增：`ui/src/features/sync/api.ts`（16 个 IPC 类型化封装、错误码映射、零 `localStorage`/`sessionStorage` 写入）
- 新增：`ui/src/features/sync/SyncAndBackupSection.tsx`（嵌入 [SettingsDialog.tsx](../../ui/src/features/settings/SettingsDialog.tsx)，位于 `DataStorageSection` 之后）
- 修改：[SettingsDialog.tsx](../../ui/src/features/settings/SettingsDialog.tsx)、`ui/src/i18n/` 中文文案（术语严格「**主机**」）、样式复用 [tokens.css](../../ui/src/styles/tokens.css)（**零硬编码 hex、零 `backdrop-filter`**）

### 4.2 交互与安全硬约束

1. **创建同步空间 / 密钥轮换新恢复码**：独立口令 ≥12 + 确认 → 一次性展示 55 字符分组恢复码 → **强制勾选「我已离线保存恢复码，理解丢失口令且无恢复码将无法解密」才可关闭** → 关闭即清内存。
2. **加入同步空间**：支持「选择 `.tkman` 空间文件（Win32 选择器）」与「粘贴密文包」双入口，搭配「同步口令 / 恢复码」切换；若本机已存在索引/损坏/未来版本，提示先退出或修复，绝不静默覆写。
3. **空间状态、导出 `.tkman`、退出与损坏恢复**：展示设备 ID、`key_epoch`、`previous_epoch_count`、凭证同步开关、导出空间配置文件（`overwrite` 默认 `false`）、修改同步口令/密钥轮换（显式提示历史密文风险）；退出本地空间 `ConfirmDialog` **动态展示待推送数与未决冲突数**，警示「若无口令/恢复码/空间配置文件将无法再加入原空间」并说明会保留 `.bak-leave-*` 备份且**不删主机/凭证/设置/历史**；`local_sync_index.json` 为 `Corrupt` 时展示「备份并重置索引」（需 `"RESET"`/`"重置"` 确认），为 `UnsupportedVersion` 时仅提示只读保护、禁用重置。
4. **加密快照导出**：范围复选（配置 / 含凭证 / 含传输历史 / 含命令历史）；独立口令 ≥12 + 确认（提示勿复用）；含凭证需 `ConfirmDialog` 二次确认与凭证库解锁；默认不覆盖已有文件。
5. **加密快照导入（一次性裁决全部冲突）**：Win32 选 `.tksnap` → 口令解密预览 → 逐条选择冲突裁决（**`host-owned` 凭证仅渲染「保留本地 / 保留远端」，禁用「两者都保留」**；凭证类无「应用到全部」）；SEC-1 目标标注「仅作提示，导入后须在本机重新确认」；诚实提示「将自动创建同后缀 `.bak-snapshot-*` 备份，失败逆序回滚；极端强杀中断请按备份后缀人工恢复」。
6. **锁屏清零与零原生弹窗**：监听 `APP_LOCK_UI_CLOSE_EVENT` 立即清空恢复码、全部口令草稿、预览 diff、`preview_token` 与内嵌确认框；严禁 `localStorage`/`sessionStorage` 存秘密；零 `window.alert/confirm/prompt`。

### 4.3 Task 3 前端单测（Vitest）

- 覆盖：恢复码强制勾选、`<12` 口令拦截、`change_passphrase` 与 `rotate_root_key` 区分、`join` 选择 `.tkman` 与粘贴双路径、退出动态显示待推送/冲突数、`corrupt` 重置与 `unsupported_version` 禁重置、含凭证导出二次确认、`host-owned` 冲突无 `keep_both` 且无「应用到全部」、锁屏瞬态清零、零 `localStorage`/`sessionStorage` 写、术语「主机」与零原生弹窗。

---

## 5. Task 4：全量门禁与隔离真机验收矩阵 `SN-W1..SN-W8`

### 5.1 自动化门禁

1. `cargo test -p core`
2. `cargo test -p tktermial`（含 **`10 / 141 / 151`** 分类测试、16 命令双 `ensure_unlocked()` 静态审计、4 阶段回滚与 Phase D 锁库测试）
3. `cargo clippy --workspace --all-targets -- -D warnings`
4. `cd ui; npx tsc --noEmit; npm test; npm run build`
5. `Cargo.lock` 核验：`[[package]]` 总数恒为 **722**（零新增包，仅 `argon2 → zeroize` 边）；`ui/package.json` 与 `src-tauri/tauri.conf.json` 零改动。
6. 秘密扫描：`git diff` 零口令/私钥/恢复码/硬编码 hex/`backdrop-filter`/`window.(alert|confirm|prompt)`。

### 5.2 隔离真机验收矩阵 `SN-W1..SN-W8`（独立测试目录，`%APPDATA%` 零变化）

| 编号 | 验收场景 | 通过判据 |
|---|---|---|
| `SN-W1` | 创建空间 + 导出 `.tkman` + 一次性恢复码 | 口令 `<12` 拒建；恢复码未勾选禁关；`.tkman` 含 `TKMAN1\0` 且零明文 `root_key`；磁盘无明文口令/恢复码 |
| `SN-W2` | DPAPI 重启 + 改密/轮换 + 退出/重加 + 损坏恢复 | 改密回解校验通过且旧恢复码仍有效；轮换生成 `.bak-rotate-*` 并保留 `previous_sealed_root_keys`；已存在空间拒重加覆写；退出留 `.bak-leave-*` 且不删主机/凭证；损坏索引 `.bak-corrupt-*` 重置，`UnsupportedVersion` 禁重置 |
| `SN-W3` | `.tksnap` 三范围往返 + `overwrite=false` 保护 | 三范围无损往返；公开头无 `plaintext_sha256_hex`；目标已存在且 `overwrite=false` 拒写 `already_exists`；零明文临时文件 |
| `SN-W4` | 错口令 / 损坏 / 篡改 / 未来版本 / 炸弹拒载 | 预览阶段全部拒载，原数据 100% 未变更且零多余备份；并发双 Argon2id 返回 `busy` |
| `SN-W5` | SEC-1 + TOTP + `host-owned` 冲突裁决 | 新增/变更目标或含 `totp` 的 `host-owned` 必落 `LegacyUnconfirmed`（`target: None`）；`host-owned` 冲突无 `keep_both` 且无「应用到全部」；未裁决完冲突禁 apply；非法 TOTP 整条拒收 |
| `SN-W6` | 应用锁拦截全部 16 项 IPC & 全路径清零 | 锁定态调用全部 16 项 `sync_*` 均返回 `{ code: "app_locked" }`；锁屏/`vault` 锁定瞬间 `pending_snapshot_preview` 与 UI 敏感草稿全清；重解锁后旧 `preview_token` 返回 `preview_stale` |
| `SN-W7` | 亮暗双主题、`1024×680` 窄窗与备份豁免 | 零硬编码 hex、零 `backdrop-filter`、窄窗无溢出；`.bak-snapshot-*` 对 `bookmarks.json` 与 `vault.json` 均被 `backup_kind_for` 提前豁免防 `vault_delete_backup` 误删 |
| `SN-W8` | 环境隔离、4 阶段回滚演练与秘密零泄露 | 注入写盘失败验证逆序回滚与 Phase D 锁库；真实 `%APPDATA%` 零变化；日志/UI/诊断输出秘密扫描 = 0；拒 `<app_data_dir>` 子路径与重解析点 |

---

## 6. Non-Goals（Phase 1b 明确不做）

- 不接入 WebDAV / S3 / Gist 等云端适配器或网络同步（Phase 2）。
- 不做局域网 mDNS/UDP 发现、配对与直连同步（Phase 3）。
- 不做 Android UI 与 Keystore/SAF 真实集成（Phase 4–5，仅保留 trait）。
- 不做后台定时同步、系统托盘轮询、自动 WAL 跨进程崩溃恢复。
- 不纳入 `quick_commands.json` 同步（待后续裁定）。
- **永久排除红线**：`highlight_rules.json` v1、`session-restore/`、`app_lock.json`、`known_hosts`、会话日志、终端输出、scrollback、OSC 133 命令块、`local_sync_index.json`、同步密钥、设备私钥、恢复码与 11 项仅本地 `localStorage` 键。

---

## 7. Rev.2 修订变更对照表（闭环独立双门禁审查 `F1–F8`）

| 编号 | 级别 | Rev.2 闭环措施 | 对应章节 |
|---|---|---|---|
| `F1` | Critical | `change_passphrase` 强制旧口令/恢复码 + 单飞限速 + 内存回解验真 + 不动恢复包裹；`rotate_root_key` 先 `.bak-rotate-*` + `previous_sealed_root_keys` 保留旧纪元 + 同步重包 `recovery_wrapped_root_key` + 新恢复码一次性勾选门禁 | §2.2, §2.3, §3.1(#5), §4.2 |
| `F2` | Critical | `sync_join_space` 前置与持锁双重状态拒覆写；补齐 `sync_pick_manifest_path` + `sync_export_manifest` 与 UI 文件/粘贴双入口；重算 IPC 精确计数 **`10 / 141 / 151`** | §2.3, §3.1(#3,#8,#9), §3.2, §4.2 |
| `F3` | Critical | 明确 `sync_snapshot_apply` 4 阶段（Pre-flight → 同后缀预备份 → 顺序写/逆序回滚 → Phase D 锁库）；声明强杀无 WAL 恢复指引；`backup_kind_for` 提前豁免 `bookmarks.json.bak-snapshot-` 与 `vault.json.bak-snapshot-`；联动 `lamport_clock` / `dirty_queue` | §3.2, §3.4, §5.2 |
| `F4` | Critical | `sync_snapshot_apply` 接收 `decisions` 一次性裁决全部快照冲突（零密文滞留）；`sync_conflicts_*` 仅服务已初始化空间；**`host-owned` 凭证冲突双层禁用 `keep_both`** | §2.4, §2.5, §3.1(#14–#16), §4.2 |
| `F5` | Important | `cancel_pending_prompts` / `lock_vault_and_teardown` / Phase D 全路径清零 `pending_snapshot_preview`；绑定 `vault_session_token`；写槽前二次 `ensure_unlocked()`；TTL 强制 `std::time::Instant` | §3.1(#13,#14), §3.3 |
| `F6` | Important | 冻结 `TKMAN1\0` `.tkman` 信封（64 KiB 上限）；冻结 5 组 HKDF `salt`/`info` 与 `72B` 定长包裹；新增 `sync_kdf_in_flight` 单飞守卫与单线程 `512 MiB` 上限；明确 `overwrite: bool` 默认 `false`；限定 `reject_excluded_asset_or_key` 仅校验标识符不误伤用户数据 | §1, §2.2, §2.3, §3.1(#9,#12), §3.3 |
| `F7` | Important | 全部 16 条命令前 600 字符含 `state.ensure_unlocked()?` + 完整函数体级双校验；`SyncIpcError` 输出 `{ code: "app_locked", message }` 对齐 `isAppLockedError` | §3.1, §3.2 |
| `F8` | Important | `sync_leave_local_space` 持锁 + 动态显示待推送/冲突数 + `.bak-leave-*` 备份；新增 `sync_reset_corrupt_index`（仅 `Corrupt` 态 `.bak-corrupt-*` 重置，`UnsupportedVersion` 禁重置） | §3.1(#6,#7), §4.2, §5.2 |
