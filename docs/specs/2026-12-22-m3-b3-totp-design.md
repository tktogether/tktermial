# M3 B3（M3a）：2FA / TOTP 登录支持细化设计文档

- 日期：2026-12-22（**Rev.2**：已闭环独立评审全部 Critical C1–C5、Important I1–I5、Minor M1–M4 与 5 项裁定）
- 状态：已闭环评审意见，待复审 / 可进实施
- 批次定位：M3 **B3（M3a：同步前置凭证模型冻结项）** — 见 [2026-11-28-m3-roadmap.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-28-m3-roadmap.md)、[2026-11-24-m3-m4-scope-review.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-24-m3-m4-scope-review.md)
- 上游同步设计：[2026-11-24-sync-and-android-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-11-24-sync-and-android-design.md) §5.2–5.4（Task 1 同步回写冻结 `totp` 字段为单一事实源，见 I4）
- 实施计划：[2026-12-22-m3-b3-totp.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b3-totp.md)
- 约束声明：本文档仅做设计与计划冻结，不修改任何 `core/`、`src-tauri/`、`ui/` 源码，不执行 git 提交/暂存。

---

## 0. 关键架构决策与 5 项已拍板裁定

### 0.1 架构决策（`D-TOTP-1..D-TOTP-4`）

| 编号 | 决策主题 | 最终方案 | 核心理由 |
|---|---|---|---|
| **D-TOTP-1** | 加密原语与依赖策略 | `core/Cargo.toml` 直接引用已锁定的 **`ring = "0.17"`** 与 **`data-encoding = "2.11"`**（**0 新下载、0 `Cargo.lock` 新增 crate**） | `russh = { version = "0.65", features = ["ring", "rsa"] }` 已将 `ring 0.17.14` 与 `data-encoding 2.11.1` 拉入 `core` 依赖图；零手写密码学、常量时间 HMAC-SHA1/256/512、严格 RFC 4648 Base32、`decode_len` 预检 + `decode_mut` 直写 `Zeroizing<Vec<u8>>`。 |
| **D-TOTP-2** | 凭证库模型、Schema 版本与同步冻结 | 在 `Credential` 上追加可选 `#[serde(default, skip_serializing_if = "Option::is_none")] pub totp: Option<TotpConfig>`，**将 `VaultDocument.schema_version` 从 `2` 升至 `3`**（外层 `MACHINE_ENVELOPE_SCHEMA_VERSION` 保持 `2`）；首次写 v3 前强制备份（v1 沿用 `.bak-sec1-*`，v2 新建 `.bak-totp-*`，未知版本 fail closed） | `Credential` 未标注 `deny_unknown_fields`，若不升版则旧 v2 二进制会静默打开并**无声丢弃全部 TOTP 秘密**。升至 v3 后旧版 fail closed；1 主机 = 1 凭证 + 可选 TOTP，完全复用 SEC-1 `host_bindings` 无需新凭证类型。 |
| **D-TOTP-3** | SSH 2FA / `keyboard-interactive` 登录流 | 复用 `russh 0.65.2` `authenticate_keyboard_interactive_{start,respond}`，同时支持**严格词边界与负向守卫分类的自动 TOTP 填充**与**手动交互式 2FA 对话框（`TwoFactorPromptDialog`）** | 绝不把 TOTP 或密码盲发给未知/混杂提示；`SshAuth::Key` 失败绝不进 2FA；同一 `(time_step)` 失败后绝不自动重发；复用 `HostKeyPrompt` 的 `ConnectPauseGuard` + `session://2fa/{token}` + `(token, challenge_id)` 原子核销模式，超时 120s、可取消、无原生弹窗。 |
| **D-TOTP-4** | 秘密边界、UI 预览与导入导出 | 秘密永不返回前端；`CredentialSummary` 仅暴露 `has_totp` 与非秘密元数据；`useSavedTotpIndex` 直接消费连接前已通过 SEC-1 校验的**每会话 `Option<TotpConfig>`**；提供显式点击触发的 `totp_preview_code`；M2c B2-B2 导出保持**零秘密**（不含任何 TOTP 字段） | 与现有密码/私钥「留空保持不变、永不回显」纪律完全一致；`host-owned` TOTP 受 SEC-1 五点绑定与 D5 原生确认约束；共享凭证改 TOTP 触发既有 danger `ConfirmDialog`；剪贴板复制复用既有 `writeClipboardText`（`tauri-plugin-clipboard-manager`）。 |

### 0.2 已拍板 5 项裁定（Ratified Rulings）

| 编号 | 裁定项 | 最终裁定 |
|---|---|---|
| **R-TOTP-1** | 纯 `keyboard-interactive` 密码自动回填边界 | **允许**在 `SshAuth::Password` 且 `echo == false`、提示精确匹配 `password:` 或 `password for <exact_username>:`（**校验 `<user>` 精确等于连接 `username`**）且无负面/混杂词时自动回填密码**最多 1 次**；`SshAuth::Key` 返回 `partial_success: false`（含 `keyboard-interactive`）时**一律返回 `SshError::Auth`**，绝不触发 2FA 弹窗（I2）。 |
| **R-TOTP-2** | v2→v3 首次升级触发时机 | **沿用 SEC-1 惰性升级语义**：纯只读解锁不改盘、不弹额外横幅；首次写盘（含 `save` / `change_master` / `migrate_legacy` / `set_master` / `remove_master` / `cleanup_orphan_host_bindings`）前强制创建备份（v1 → `.bak-sec1-*`，v2 → `.bak-totp-*`，v3 → 无操作，0/≥4 → fail closed）（C3）。 |
| **R-TOTP-3** | 80-bit 密钥兼容线 | **拒绝 `< 80 bits`（`< 10B`）与 `> 1024 bits`（`> 128B`）**；允许 `80..=120 bits`（`10..=15B`，兼容 Google Authenticator 16 字符旧种子）并在元数据返回 `weak_secret_warning: true` 供 UI 非阻塞提醒。 |
| **R-TOTP-4** | `totp_preview_code` 对 `legacy_unconfirmed` 的边界 | **允许**已解锁后显式点击本地预览（不向任何远端主机发送秘密），但 UI 必须显式显示 **「目标绑定尚未确认，远端自动填充已禁用」**；`missing` 态与未解锁一律拒绝预览；一切远端 SSH 认证/自动填充/测试连接仍严格由 `ensure_session_credential_binding` 阻断（I3）。 |
| **R-TOTP-5** | `echo: true` OTP 提示自动填充 | **允许**仅在 `prompts.len() == 1`、明确命中词边界 OTP 关键词且**三段负面守卫均未命中**时自动填充 TOTP（兼容 `pam_google_authenticator` 等配置）；手动弹窗输入严格尊重 `echo` 属性。 |

---

## 1. 目标、非目标与已核验代码基线

### 1.1 目标
1. **标准兼容**：完整实现 RFC 4226（HOTP 核心）与 RFC 6238（TOTP），支持 `SHA-1`（默认）/ `SHA-256` / `SHA-512`、`6`（默认）或 `8` 位、`15..=120` 秒周期（默认 `30`），兼容 `otpauth://totp/...` URI 导入解析。
2. **安全存储与同步前置冻结**：TOTP 秘密随 `Credential` 保存在现有 `vault.json`（age 口令信封或 Windows DPAPI 机器信封）内，磁盘零明文；冻结 Phase 1 同步记录字段与冲突/导入 fail-closed 契约，并回写同步主设计为单一事实源（I4）。
3. **真实 SSH 2FA 登录体验**：支持 `password + keyboard-interactive`、`publickey + keyboard-interactive`（`partial_success: true`）以及纯 `keyboard-interactive` 认证服务器（含 PAM 多提示场景）；兼顾已保存 TOTP 自动填充与无 TOTP/自动失败/未知挑战时的手动弹窗输入。
4. **可测与可验收**：通过 RFC 4226/6238 官方测试向量、`otpauth://` 全矩阵、进程内 `russh::server` 2FA 回环 SSH 服务器与隔离真实窗口 WebView2 验收。

### 1.2 非目标（Expected-but-Missing 明确排除）
- **不做** HOTP（`otpauth://hotp/...`）——解析时以稳定错误码 `hotp_not_supported` 拒绝。
- **不做** 摄像头/屏幕截图 QR 码扫描（后续独立迭代）。
- **不做** 恢复码 / 备用码（Recovery Codes）列表存储。
- **不做** 独立于主机的全局「纯 TOTP 验证器 App」列表（TOTP 挂载于 SSH 凭证）。
- **不做** FIDO2 / WebAuthn / YubiKey 硬件触碰协议（`sk-ssh-ed25519`）。
- **不做** 跨端同步引擎实现本身（本批次仅冻结同步记录字段与迁移规则）。
- **不做** `connection_test` 中的交互式 2FA 弹窗（仅自动使用已保存 TOTP，否则结构化返回 `twoFactorRequired: true`）。

### 1.3 已核验的仓库基线与 `russh 0.65.2` / `Cargo.lock` 证据

| 模块 / 文件 | 已核验事实 | 设计约束 |
|---|---|---|
| [Cargo.lock](file:///e:/Projects/TKtermial/Cargo.lock) | `russh 0.65.2`（`core/Cargo.toml:18` 启用 `features = ["ring", "rsa"]`）已传递依赖 `ring = "0.17.14"`、`data-encoding = "2.11.1"`、`hmac = "0.13.0"`、`sha1 = "0.11.0"`、`sha2 = "0.11.1"`、`digest = "0.11.3"`、`subtle = "2.6.1"`；另有一处传递依赖 `hmac = "0.12.1"` 与 `sha2 = "0.10.9"`。 | **零新下载、零 `Cargo.lock` 新 crate**；`core/Cargo.toml` 直接声明 `ring = "0.17"` 与 `data-encoding = "2.11"`。 |
| [core/src/credentials.rs](file:///e:/Projects/TKtermial/core/src/credentials.rs) | `VAULT_SCHEMA_VERSION = 2`（L51）；`MACHINE_ENVELOPE_SCHEMA_VERSION = 2`（L425）；`VaultDocument` 带 `#[serde(deny_unknown_fields)]`（L221）；`Credential` **无** `deny_unknown_fields`（L68-73）；`disk_matches_memory` 临时 `serde_json::to_vec` 缓冲未包裹 `Zeroizing`（L318-324）；陈旧 v2 注释在 L14、L50、L223、L328-329、L423、L837、L842；升级备份 `ensure_v2_upgrade_backup_with`（L356）写 `.bak-sec1-<unix_ms>`。 | 必须将 `VAULT_SCHEMA_VERSION` 升至 `3`；外层信封维持 `2`；保留 v1 `.bak-sec1-*` 文件名契约，为 v2→v3 引入 `.bak-totp-*` 且未知版本 fail closed（C3）；`disk_matches_memory` 缓冲改用 `Zeroizing::new(...)`（M2）；更新全部陈旧 v2 注释（M3）。 |
| [core/src/credential_target.rs](file:///e:/Projects/TKtermial/core/src/credential_target.rs) | `binding_allows_bookmark`（L285）与 `binding_matches_request`（L296）为 SEC-1 五点绑定判定；`is_forbidden_target_char`（L56）过滤 C0/C1、Bidi、零宽/不可见字符。 | TOTP 自动填充、预览（`missing` 态）及服务端提示文本清洗均复用既有函数。 |
| [core/src/import_export.rs](file:///e:/Projects/TKtermial/core/src/import_export.rs) | `ExportDocumentV1` / `ExportBookmark` 严格零秘密（L4-124）；`compute_preview_token`（L732）基于 `PreviewCredentialSnapshot`（不含秘密）。 | 导出 DTO 不得加入任何 TOTP 字段；`PreviewCredentialSnapshot` 维持无秘密语义。 |
| `russh 0.65.2` `src/client/mod.rs` | `Handle::authenticate_keyboard_interactive_start(user, submethods)`（L383）与 `authenticate_keyboard_interactive_respond(responses: Vec<String>)`（L409）返回 `KeyboardInteractiveAuthResponse::{Success, Failure { remaining_methods, partial_success }, InfoRequest { name, instructions, prompts }}`（L279）；`Prompt { prompt: String, echo: bool }`（L296）。 | 已有完整客户端原语，无需升级或 fork `russh`。注意 `responses` 入参为 `Vec<String>`（russh 边界限制，见 §4.4）。 |
| `russh 0.65.2` `src/server/mod.rs` | `Handler::auth_keyboard_interactive`（L349）与 `Auth::{Accept, Reject { proceed_with_methods, partial_success }, Partial { name, instructions, prompts }}`（L175）。 | 测试直接构建进程内回环 2FA SSH 服务器，零新依赖。 |
| [src-tauri/src/session.rs](file:///e:/Projects/TKtermial/src-tauri/src/session.rs) | `SessionService::open_ssh`（L1088）先调 `ensure_session_credential_binding`（L1102）再取秘密；`ConnectDeadline` + `run_hostkey_prompt`（L370）用 `deadline.pause()` 挂起 30s 活动预算。 | 2FA 交互提示完全复用 `deadline.pause()`，独立超时 120s；`totp` 在 binding 校验**之后**一次性读取并闭包捕获进回调（C2）。 |
| [src-tauri/src/commands.rs](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs) | `build_hostkey_reporter`（L321）、`vault_update`（L1641-1645 同步 `index`）、`CredentialSummary`（L3232）、`write_vault_doc` 陈旧 v2 注释（L3673、L3675）、`session_open`（L4087、L4126-4132 `hostkey_pending.remove`）、`session_hostkey_respond`（L4209）、`ConnectionTestResult`（L4508-4514：`elapsed_ms` snake_case + `hostKey` camelCase）、`VAULT_BACKUP_PREFIX = "vault.json.bak-"`（L3572）；既有 v2 断言在 L12786、L12793、L12860（L11544 为 `quick_commands`，不改动）。 | `vault_update` 同步 `entry.totp = new_totp`（C1）；`session_open` 返回时幂等 `two_factor_pending.remove(token)`（C2）；`ConnectionTestResult` 新增 `#[serde(rename = "twoFactorRequired")] pub two_factor_required: bool`（C5）；更新 L3673/3675 注释（M3）与 L12786/12793/12860 测试（C3）。 |
| [ui/src/features/connections/ConnectionForm.tsx](file:///e:/Projects/TKtermial/ui/src/features/connections/ConnectionForm.tsx) | `testUnavailableNote`（L322-345）在未保存的口令/私钥/口令清除改动时禁用「测试连接」。 | 必须扩展：当 `targetIsBound && totpInput.mode !== 'keep'` 时禁用「测试连接」（C5）；`authMode === 'existing' | 'none'` 时仅显示只读 `TOTP` 徽章并引导去凭证库编辑（C5）。 |
| [ui/src/features/terminal/clipboard.ts](file:///e:/Projects/TKtermial/ui/src/features/terminal/clipboard.ts) | 已有 `writeClipboardText(text: string): Promise<boolean>`（L47），在 Tauri 运行时走 `@tauri-apps/plugin-clipboard-manager`，失败不回退 `navigator.clipboard`。 | 「复制验证码」必须复用 `writeClipboardText`，严禁裸调 `navigator.clipboard`（M4）。 |
| [ui/src/components/HostKeyDialog.tsx](file:///e:/Projects/TKtermial/ui/src/components/HostKeyDialog.tsx) | `useAlertDialogFocusTrap` 顶层仲裁、`promptToken` 复位、`pressTokenRef`/`keyGestureTokenRef` 防跨提示误触。 | `TwoFactorPromptDialog.tsx` 沿用同一安全交互模式，并追加 IME `isComposing` 守卫。 |
| [ui/src/i18n/](file:///e:/Projects/TKtermial/ui/src/i18n/) | 仅存在 `zh-CN.json`（含 `terminology.test.ts` 术语测试）。 | 仅更新 `zh-CN.json`，术语严格使用「主机」（禁止「书签」）。 |

---

## 2. 密码学与 `otpauth://` 解析设计（`D-TOTP-1`）

### 2.1 方案对比与选型

| 选项 | `core/Cargo.toml` 变更 | `Cargo.lock` 变更 | 安全性与清零 | Android 交叉编译 | 结论 |
|---|---|---|---|---|---|
| **A（推荐）**：`ring` + `data-encoding` | +2 条（`ring = "0.17"`, `data-encoding = "2.11"`） | **0 新 crate、0 下载** | BoringSSL 同源常量时间 HMAC；`BASE32_NOPAD.decode_len` 预检长度后 `decode_mut` 直写 `Zeroizing<Vec<u8>>`。注意：`ring::hmac::Key` 未暴露 `Zeroize` trait，需立即丢弃并在调用前清零源缓冲。 | 零额外代价（`russh` 已启用 `ring` feature）。 | **采用** |
| B：`hmac 0.13` + `sha1 0.11` + `sha2 0.11` + `data-encoding` | +3 条（已有 `sha2 = "0.11"`） | 0 新 crate（若开 `zeroize` feature 则改锁文件） | 纯 Rust；`hmac 0.13` / `sha1 0.11` / `sha2 0.11` 共享 `digest 0.11.3`；但多 3 个直接依赖且未解决 `ring` 已编译的事实。 | 同样可行 | 备选（未采纳） |
| C：纯 `std` 手写 HMAC + RFC 3174 SHA-1 + Base32 | 0 条 | 0 变更 | **拒绝**：手写密码学原语违反安全纪律，且 SHA-1/HMAC/Base32 已在锁文件中存在成熟审计实现。 | 可行 | 拒绝 |

### 2.2 模块接口：`core/src/totp.rs`

```rust
/// TOTP 哈希算法（RFC 6238）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum TotpAlgorithm {
    #[default]
    Sha1,
    Sha256,
    Sha512,
}

/// 持久化在凭证内的 TOTP 配置（磁盘仅存于 vault.json 密文信封内）。
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TotpConfig {
    /// 解码后的原始共享秘密字节（非 Base32 文本）；Drop 时自动清零。
    #[serde(with = "serde_zeroing_bytes")]
    pub secret: Zeroizing<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issuer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default)]
    pub algorithm: TotpAlgorithm,
    #[serde(default = "default_totp_digits")]
    pub digits: u8,
    #[serde(default = "default_totp_period")]
    pub period: u32,
}

/// 脱敏契约（M1）：以下全部类型均须手写 `impl fmt::Debug`：
/// - `TotpConfig`：secret 输出 `"<redacted>"`（PartialEq 使用 constant_time_eq）；
/// - `TotpCode`：code 输出 `"<redacted>"`；
/// - `ParsedOtpAuth`：secret 输出 `"<redacted>"`；
/// - `TwoFactorDecision`：responses 输出 `len=<n> (<redacted>)`；
/// - IPC `TotpInput`：严禁 derive Debug 后以 `{:?}` 打印。
```

### 2.3 参数约束与校验矩阵（含 I1 加固）

| 字段 | 默认值 | 允许范围 | 拒绝行为（稳定短语，**严禁回显秘密/URI**） |
|---|---|---|---|
| `algorithm` | `Sha1` | 大小写不敏感：`SHA1`/`SHA-1`、`SHA256`/`SHA-256`、`SHA512`/`SHA-512`（I1） | `TotpError::UnsupportedAlgorithm` |
| `digits` | `6` | 纯 ASCII 数字（禁 `+`/`-`/空白），仅限 `6` 或 `8`（I1） | `TotpError::InvalidDigits` |
| `period` | `30` | 纯 ASCII 数字（禁 `+`/`-`/空白），仅限 `15..=120` 秒（I1） | `TotpError::InvalidPeriod` |
| `secret`（Base32） | 必填 | 剥离 ASCII 空白与 `-`；ASCII 小写转大写；**拒绝任何内部 `=`**；末尾 `=` 个数仅限 `{0, 1, 3, 4, 6}`（非 0 时去填充前总长须为 8 的倍数）；剥离合法末尾 `=` 后**必须先调用 `data_encoding::BASE32_NOPAD.decode_len(unpadded.len())` 并在返回 `Err` 时立即返回 `Err(TotpError::InvalidBase32)`**，再按返回值精确分配 `Zeroizing::new(vec![0u8; len])` 调用 `decode_mut`（严防 `data-encoding` 长度不匹配 panic，I1）；`BASE32_NOPAD` 自动拒绝非零未用尾比特；解码后字节长度 **`10..=128`（80..=1024 bits）** | 空 → `EmptySecret`；非法字符/内部 `=`/非法填充/长度错误/非零尾比特 → `InvalidBase32`；`< 10` bytes → `SecretTooShort`；`> 128` bytes → `SecretTooLong` |
| 弱密钥提示 | — | `10..=15` bytes（80..=120 bits） | **允许保存**（R-TOTP-3），元数据返回 `weak_secret_warning: true` 供 UI 非阻塞提醒 |
| `issuer` / `account` | `None` | 非空 trim 后 `chars().count() <= 128` 且 `encode_utf16().count() <= 128`；禁 `is_forbidden_target_char` | `TotpError::InvalidMetadata` |
| `otpauth://` URI | — | 总长度 `<= 2048` 字节；仅限 `otpauth://totp/...`（scheme/host 大小写不敏感）；path `label` 与 query **分开 percent-decode**（I1：`label` 中 `+` 保留为字面量 `+`，query 中按 `application/x-www-form-urlencoded` 或显式约定解码）；拒绝非法 `%ZZ`、截断 `%2`、解码产出 `\0`/C0/C1/Bidi/零宽字符；`label` 按**首个 `:`** 分割为 `(issuer_prefix, account)` | `otpauth://hotp/...` → `HotpNotSupported`；其余 → `InvalidUri` |

### 2.4 RFC 6238 生成与清零规则
- `time_step(unix_secs: u64, period: u32) -> u64`：`unix_secs / u64::from(period)`。
- `generate_hotp(config, counter: u64) -> Result<Zeroizing<String>, TotpError>`：
  1. 复核 `config.validate()`；
  2. `counter.to_be_bytes()`（8 字节大端）；
  3. 使用 `ring::hmac::Key::new(alg, &config.secret)` 计算 `tag`；
  4. RFC 4226 §5.3 动态截断（`offset = tag[len-1] & 0x0f`，取 4 字节大端掩码 `0x7fff_ffff`）；
  5. 模 `10u32.pow(u32::from(digits))`，左补 `'0'` 至 `digits` 位，写入 `Zeroizing<String>`；
  6. 函数返回前 `tag` 为定长栈数组，`Zeroizing<String>` 在丢弃时清零。
- `generate_totp_at(config, unix_secs: u64) -> Result<TotpCode, TotpError>`：返回 `{ code: Zeroizing<String>, step: u64, remaining_seconds: u32, period: u32 }`。
- `remaining_seconds = period - (unix_secs % u64::from(period)) as u32`（取值恒在 `1..=period`）。
- 规范编码辅助函数 `encode_secret_base32(secret: &[u8]) -> Zeroizing<String>`：使用 `data_encoding::BASE32_NOPAD.encode_mut` 直写 `Zeroizing` 缓冲（供 Phase 1 同步记录序列化使用）。
- **`otpauth://` 重复参数与未知参数规则**：
  - 已知参数（`secret`, `algorithm`, `digits`, `period`, `issuer`）出现重复键 → 立即拒绝 `InvalidUri`（防参数污染攻击）。
  - 未知参数（如 `image`, `lock`）安全忽略，且**绝不持久化原始 URI**。
  - 若 `label` 含首个 `:` 且同时存在 query `issuer`，按 Google Authenticator Key URI 规范以 query `issuer` 为准，首个 `:` 后部分为 `account`。

---

## 3. 凭证库模型、Schema 升级与同步记录冻结（`D-TOTP-2`）

### 3.1 `VaultDocument` 与 `Credential` 变更

```rust
pub const VAULT_SCHEMA_VERSION: u32 = 3; // 由 2 升级为 3；读取支持 1..=3，保存统一写 3。

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Credential {
    pub id: uuid::Uuid,
    pub name: String,
    pub kind: CredentialKind,
    /// 可选 TOTP 两步验证配置（M3a）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp: Option<TotpConfig>,
}
```

- **为何必须升级 `VAULT_SCHEMA_VERSION` 至 `3`（防静默丢数据）**：
  - `Credential` 当前无 `#[serde(deny_unknown_fields)]`，如果维持 `schema_version = 2`，旧版二进制会正常打开新版库、静默丢弃 `totp` 字段并在下次保存时**永久抹除用户全部 2FA 秘密**。
  - 升至 `3` 后，旧版二进制读取即触发 `unsupported vault version 3`（fail closed，文件字节完好无损）。
  - `MACHINE_ENVELOPE_SCHEMA_VERSION` **保持 `2`**（外层 DPAPI 信封 JSON 结构未变）。
- **强制升级备份（镜像 SEC-1 D3，C3 fail-closed 加强）**：
  - 将 `ensure_v2_upgrade_backup[_with]` 抽象为 `ensure_upgrade_backup[_with]`（保留 `ensure_v2_upgrade_backup_with` 兼容转发）：
    - `loaded_schema_version == 1` → 同目录 `create_new` 写入 `vault.json.bak-sec1-<unix_ms>[-<n>]`（保持既有 SEC-1 备份测试契约）；
    - `loaded_schema_version == 2` → 同目录 `create_new` 写入 `vault.json.bak-totp-<unix_ms>[-<n>]`；
    - `loaded_schema_version == 3` → 无操作（`Ok(())`）；
    - **`0` 或 `>= 4` → 立即 fail closed 返回 `Err(unsupported_version(loaded_schema_version))`**（严禁当作无操作静默覆写！）；
    - `sync_all()` 成功后才置 `upgrade_backup_done = true`；写入失败立即 `remove_file` 清理半截备份并中止本次保存，磁盘原文件字节不变；
    - `upgrade_pending()` 定义更新为 `self.loaded_schema_version() < VAULT_SCHEMA_VERSION`（v1 或 v2 加载后待升 v3 均为 `true`，首次保存写 v3 后为 `false`）。
  - 备份文件前缀匹配既有 `VAULT_BACKUP_PREFIX = "vault.json.bak-"`，`vault_list_backups` 与 `vault_delete_backup` 无需改动即可管理。
  - **覆盖全部写入口**：`store.save()`（含 `vault_add`/`vault_update`/`vault_delete`/`vault_change_master`/`vault_set_master`/`vault_remove_master`/`cleanup_orphan_host_bindings`）与 `vault_migrate_legacy` 全部经过 `ensure_upgrade_backup_with`；v2+TOTP 库执行 `set_master`/`remove_master`/`cleanup_orphan_host_bindings` 时均须留存单份 `.bak-totp-*` 且完整保留 `totp`（C3）。
- **写入前强校验（I5）**：
  - `CredentialStore::{add, add_host_owned}` 与 `AppState::vault_add` 在修改 `store` / `index` **之前**必须调用 `credential.totp.as_ref().map_or(Ok(()), TotpConfig::validate)`，非法值返回固定短语 `InvalidInput`（**绝不回显秘密**），内存零污染。
- **反序列化校验（`VaultDocument::normalize_and_validate`）**：
  - `ensure_supported_schema_version` 接受 `1..=3`（`0` 与 `>= 4` 拒绝）。
  - 逐条校验 `credential.totp`（若 `Some` 则调用 `totp.validate()`），失败统一映射固定短语 `PAYLOAD_PARSE_FAILED` 进入 `CredError::Corrupt`，**不回显秘密或元数据**。
- **更新语义与内存索引同步（C1）**：
  - 新增 `TotpUpdate` 枚举：`Keep` / `Set(TotpConfig)` / `Clear`（`Set` 须先通过 `validate()`，失败不改内存）。
  - `CredentialStore::update_with_totp(&self, id, name, kind, clear_key_passphrase, totp: TotpUpdate) -> Result<Credential, CredError>` **直接返回更新后的完整 `Credential` 克隆**（含 `kind` 与 `totp`）；原 `update` 委托为 `TotpUpdate::Keep`。
  - **`AppState::vault_update`（`commands.rs:1641-1645`）必须同时更新 `entry.name`、`entry.kind` 与 `entry.totp = updated.totp`**，确保 `credentials_list`、`totp_preview_code` 与 `connection_test` 无需重新解锁即刻生效！
  - 跨类型切换（口令 ↔ 密钥）默认**保留** `totp`（除非调用方显式传 `Clear` 或 `Set`）。
  - 锁序不变：`vault` → `host_bindings` → `host_owned`。
  - `disk_matches_memory`（`core/src/credentials.rs:318-324`）序列化比较临时缓冲必须以 `Zeroizing::new(...)` 包裹（M2）。
- **陈旧注释同步更新（M3）**：
  - `core/src/credentials.rs`: L14, L50, L223, L328-329, L423, L837, L842。
  - `src-tauri/src/commands.rs`: L3673, L3675。

### 3.2 `CredentialSummary`（IPC 出参，零秘密）

```rust
pub struct CredentialSummary {
    pub id: uuid::Uuid,
    pub name: String,
    pub kind: &'static str,
    pub has_passphrase: Option<bool>,
    pub scope: &'static str,
    pub owner_bookmark_id: Option<uuid::Uuid>,
    pub bound_target: Option<CredentialTarget>,
    pub binding_state: Option<&'static str>,
    // M3a 新增（均不含 secret）：
    pub has_totp: bool,
    pub totp_issuer: Option<String>,
    pub totp_account: Option<String>,
    pub totp_algorithm: Option<TotpAlgorithm>,
    pub totp_digits: Option<u8>,
    pub totp_period: Option<u32>,
    pub totp_weak_secret: bool,
}
```

### 3.3 SEC-1 交互契约
1. **最后防线（`open_ssh` / `connection_test`）**：`ensure_session_credential_binding` 必须在读取 `credential.kind` **以及** `credential.totp` 之前执行。绑定为 `legacy_unconfirmed`、`missing`、`owner_mismatch` 或 `target_mismatch` 时，严禁读取或自动发送 TOTP。
2. **变更目标 + 修改 TOTP（D5）**：编辑 `host-owned` 凭证时，只要 `host`/`port`/`username` 与 `bound_target` 不精确相等且同时设置/替换/清除 `totp`，必须经原生 Win32 确认（`bookmarks_upsert_confirmed_target`）确认通过后才允许写入。
3. **共享凭证（`usageCount > 1`）**：修改/替换/清除共享凭证的 `totp` 与修改密码/私钥同级，必须经凭证库表单内的 danger `ConfirmDialog` 确认（默认焦点=取消）；**单主机 `ConnectionForm` 不允许直接修改共享凭证的 TOTP**（C5）。
4. **`totp_preview_code` 边界（R-TOTP-4 / I3）**：要求凭证库已解锁；若凭证为 `host-owned` 且绑定状态为 `missing`（marker-only）则拒绝（fail closed）；`legacy_unconfirmed` 仅允许本机解锁后显式点击预览（不发往任何远端主机），且 UI 必须显示 **「目标绑定尚未确认，远端自动填充已禁用」**；日志仅记录 `credential_id` 与 `status`（`ok | locked | missing | not_found | error`），**严禁记录 `code`/`secret`/`issuer`/`account`**。

### 3.4 Phase 1 同步记录字段冻结（对齐 `2026-11-24-sync-and-android-design.md` §5.2–5.4，I4）

Task 1 同步更新 [2026-11-24-sync-and-android-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-11-24-sync-and-android-design.md#L119) 以保持单一事实源。在 `SyncRecord.ciphertext` 解密后的凭证 JSON 载荷中冻结：

```json
{
  "schema": 1,
  "id": "uuid",
  "name": "prod-root",
  "kind": { "Password": { "...": "..." } },
  "host_owned": true,
  "owner_bookmark_id": "uuid",
  "bound_target": { "host": "10.0.0.8", "port": 22, "username": "ops" },
  "binding_state": "confirmed",
  "confirmed_at_unix_ms": 1790000000000,
  "totp": {
    "secret_b32": "JBSWY3DPEHPK3PXP",
    "issuer": "ProdSSH",
    "account": "ops@prod",
    "algorithm": "sha1",
    "digits": 6,
    "period": 30
  }
}
```

- **可选性**：无 TOTP 时省略 `"totp"` 或置 `null`；旧同步记录缺 `"totp"` 按 `None` 读取。
- **编码冻结**：`secret_b32` 固定为**无填充大写 RFC 4648 Base32**；`algorithm` 固定小写 `"sha1" | "sha256" | "sha512"`；`digits` ∈ `{6, 8}`；`period` ∈ `15..=120`。
- **冲突规则**：继承凭证规则——**绝不自动合并**（生成冲突副本由用户选择，无「应用到全部」）。
- **导入 fail-closed**：导入端对携带 `totp` 的 `host-owned` 记录落地为 `legacy_unconfirmed`，经本机可信确认后方可用于 SSH 认证与自动填充。
- **明文零泄漏**：TOTP 秘密与生成验证码永不出现在日志、诊断包、未确认的快照以及 M2c B2-B2 `export_bookmarks_to_path` 导出的 JSON 中。

---

## 4. SSH 2FA / `keyboard-interactive` 登录流（`D-TOTP-3`）

### 4.1 协议状态机（含 I2 修正）

```mermaid
flowchart TD
    Start["SshSession::connect_with_2fa"] --> HostKey["HostKey 校验 (TOFU/CAS)"]
    HostKey --> Primary["主认证: password 或 publickey"]
    Primary -->|Success| Done["认证完成"]
    Primary -->|"Failure(partial_success=true, remaining含keyboard-interactive)"| KbdStart["authenticate_keyboard_interactive_start"]
    Primary -->|"Failure(partial_success=false, remaining含keyboard-interactive)"| IsPwd{"主认证是 Password?"}
    IsPwd -->|否 (Key 失败)| FailKey["SshError::Auth (绝不弹 2FA)"]
    IsPwd -->|是| KbdStartPure["纯 kbd-interactive 入口 (仅允许精确 password 提示自动填 1 次)"]
    KbdStartPure --> KbdLoop
    KbdStart --> KbdLoop{"KeyboardInteractiveAuthResponse"}
    KbdLoop -->|Success| Done
    KbdLoop -->|"Failure (含 partial_success=true)"| Fail["SshError::Auth (记录脱敏日志, 绝不循环)"]
    KbdLoop -->|"InfoRequest (round <= 6, prompts.len <= 8)"| EmptyCheck{"prompts 为空?"}
    EmptyCheck -->|是| RespondEmpty["respond(vec![])"] --> KbdLoop
    EmptyCheck -->|否| Classify["逐项 classify_kbd_prompt (C4 严格守卫)"]
    Classify --> AutoEligible{"无未知/混杂, 至多1个Password+1个Otp, 未在同 step/会话失败?"}
    AutoEligible -->|是| AutoFill["生成 TOTP (记录 last_auto_totp_step) / 填密码 (标记 used)"]
    AutoFill --> Respond["authenticate_keyboard_interactive_respond"] --> KbdLoop
    AutoEligible -->|否| HasCallback{"有 TwoFactorCallback?"}
    HasCallback -->|否| ErrReq["SshError::TwoFactorRequired"]
    HasCallback -->|是| Pause["pause ConnectDeadline (独立 120s 超时)"]
    Pause --> PromptUI["emit session://2fa/{token} 并 await 答复"]
    PromptUI -->|Cancel| ErrCancel["SshError::TwoFactorCancelled"]
    PromptUI -->|Timeout| ErrTimeout["SshError::TwoFactorTimeout"]
    PromptUI -->|"Respond(responses, use_saved_totp_index)"| ValidateSlot["校验长度/槽位/控制符/≤1024B; 若指定槽位则用闭包内已校验 TotpConfig 计算"]
    ValidateSlot --> Respond
```

### 4.2 文本清洗 `sanitize_kbd_text` 与提示分类器 `classify_kbd_prompt`（C4 加固）

1. **`sanitize_kbd_text(raw, max_chars)`**（先清洗再分类、再展示）：
   - **第一步**：剥离 **ANSI CSI**（`ESC [ ... [@-~]`）与 **OSC**（`ESC ] ... (BEL | ESC \)`）转义序列（防止恶意服务端利用终端控制序列隐藏/伪造提示内容）；
   - **第二步**：过滤/替换 `credential_target::is_forbidden_target_char` 与 `ch.is_control()`（保留普通空格）；
   - **第三步**：按 Unicode 标量值截断（`name`/`prompt` ≤ 256 字符，`instructions` ≤ 512 字符）；`prompts.len() > 8` 立即 fail closed 返回 `SshError::Connect("too many keyboard-interactive prompts")`。
2. **`classify_kbd_prompt(name, instructions, prompt, echo, expected_username)`** → `KbdPromptKind::{Otp, Password, Unknown}`：
   - **三段联合负面守卫（优先判定，命中任一即 `Unknown`，无例外！）**：
     - 对清洗并转小写后的 **`name` + `instructions` + `prompt` 全部三段**检查负面词：
       - `new password` / `old password` / `current password` / `retype` / `confirm` / `yes/no` / `(y/n)` / `新密码` / `旧密码` / `确认密码`；
       - **`passphrase`（无任何例外！）**；
       - **`recovery` / `backup` / `pin` / `恢复码` / `备用码`**；
       - 剥离精确短语 `one-time password` / `one time password` 后若仍含有 **`password`** 且本槽不是合法 `Password` 槽（即拒绝混杂提示如 `"Enter current password and OTP:"`！）。
   - **OTP 提示判定（→ `Otp`）**：
     - **短 ASCII 词必须按词边界匹配**（两侧不得为 `[a-z0-9_-]`，严禁误命中 `hotpatch`、`notepad`、`otp-admin`、`2fa-server`）：`\botp\b`、`\btotp\b`、`\b2fa\b`、`\bmfa\b`；
     - 多词/中文短语匹配：`verification code`、`one-time password`、`one time password`、`authenticator`、`google authenticator`、`duo passcode`、`security code`、`token code`、`验证码`、`动态口令`、`动态码`；
     - 允许在 `prompts.len() == 1` 且未触发任何负面守卫时兼容 `echo == true`（R-TOTP-5）。
   - **Password 提示判定（→ `Password`）**：
     - 仅当 `echo == false`、`SshAuth::Password` 且 `prompt`（trim 后小写）精确匹配以下之一：
       - `password:` / `密码:` / `口令:`
       - `password for <user>:`（**`<user>` 必须精确等于连接 `username`**，否则降级 `Unknown`！）
   - **整份挑战自动填充门槛**：
     - **至多 1 个 `Password` 槽位 + 至多 1 个 `Otp` 槽位**；
     - 若含任一 `Unknown` 槽位、多于 1 个 `Otp` 槽位或多于 1 个 `Password` 槽位，整体降级为手动交互（绝不部分自动填充！）。

### 4.3 防无限循环、每会话 TOTP 绑定与响应校验（C2 / I2）
- **每会话已校验 TOTP 闭包（C2）**：`open_ssh` 在 `ensure_session_credential_binding` 通过后，同步取出 `validated_totp: Option<TotpConfig>`，并将其传入 `SshSession::connect_with_2fa` 与 `TwoFactorReporter` 回调。**回调响应 `useSavedTotpIndex` 时只消费该已校验副本，严禁重新从 `AppState` 未校验读取！**
- **决策枚举（C2 / M1）**：
  ```rust
  pub enum TwoFactorDecision {
      Respond {
          responses: Vec<Zeroizing<String>>,
          use_saved_totp_index: Option<usize>,
      },
      Cancel,
      Timeout,
  }
  // 手写 impl fmt::Debug：严禁打印响应原文。
  ```
- **原子核销与输入校验（C2）**：
  - `session_two_factor_respond` 必须按 **`(token, challenge_id)` 原子核销** `PendingTwoFactor`（`challenge_id` 不匹配时保留当前 pending 项并拒绝旧响应，防串答下一轮）；
  - `session_open` 返回（成败均执行）时幂等调用 `two_factor_pending.remove(token)`（镜像 `hostkey_pending` 于 `commands.rs:4126-4132`）；
  - 校验 `responses.len() == prompts.len()`；
  - 对非 `use_saved_totp_index` 槽位：每条手动响应长度 **`<= 1024` 字节**，且**拒绝 `\r` / `\n` / `\0`**；
  - 若 `use_saved_totp_index == Some(i)`：校验 `i < prompts.len()`、`prompts[i].kind == KbdPromptKind::Otp` 且 `has_saved_totp == true`，后端用闭包内已校验 `TotpConfig` 计算当前验证码并覆盖槽位 `i`（**完全忽略前端在槽位 `i` 传入的任何字符串**）。
- **防循环限制**：
  - 最大交互轮次 `MAX_KBD_ROUNDS = 6`；
  - `last_auto_totp_step: Option<u64>`：同一 `time_step` 自动提交最多 1 次；
  - `password_auto_tried: bool`：纯 kbd-interactive 密码自动提交最多 1 次；
  - 若 `authenticate_keyboard_interactive_respond` 返回 `Failure { partial_success: true, .. }`（I2）：一律返回 `SshError::Auth` 并写脱敏审计日志（绝不进入无限循环）。
- **超时与挂起**：`TWO_FACTOR_PROMPT_TIMEOUT = 120s`，等待期间 `deadline.pause()` 暂停 30s 活动预算；关闭标签页或连接终止时前端主动发 `respondTwoFactor(token, challengeId, null)`（C5），且后端 `PendingTwoFactorGuard::drop` 兜底清理。

### 4.4 `russh` 边界与内存清零诚实说明
- `russh::client::Handle::authenticate_keyboard_interactive_respond` 固定接收 `Vec<String>`。
- 后端在组装/校验阶段统一使用 `Zeroizing<String>`，调用 `russh` 时移交所有权由其内部消费释放（`russh` 未暴露 `Zeroize`）。该第三方边界如实记录；严禁将响应串写入日志/错误/快照。

### 4.5 `connection_test` 行为与 wire 契约（C5）
- `ConnectionTestAuth::Credential { id, bookmark_id }` 在通过 SEC-1 绑定校验后同步读取 `credential.kind` 与 `credential.totp`，无回调运行 `SshSession::connect_with_2fa`。
- `ConnectionTestResult`（`commands.rs:4508-4514`）保持 `elapsed_ms`（snake_case，向后兼容）与 `hostKey`（camelCase），新增：
  ```rust
  #[serde(rename = "twoFactorRequired", default)]
  pub two_factor_required: bool,
  ```
- 前端 TS 接口 `ConnectionTestResult` 严格对齐 `twoFactorRequired?: boolean`（并在 Rust + TS 单测中锁定精确 JSON 键名）。

---

## 5. UI / UX 与 IPC 契约

### 5.1 新增与扩展 IPC / 事件

| 名称 | 类型 | 参数 / 载荷 | 安全约束 |
|---|---|---|---|
| `credentials_add` / `credentials_update` | 扩展 | `totp?: TotpInput`（`{ mode: 'keep' \| 'clear' \| 'base32' \| 'uri', ... }`） | 严禁 `{:?}` 打印 `TotpInput`（M1）；`host-owned` 改目标同时改 TOTP 必须走 `bookmarks_upsert_confirmed_target` |
| `totp_parse_uri` | 新增命令 | `{ uri: string }` → `{ issuer, account, algorithm, digits, period, bitLength, weakSecretWarning }` | 纯校验预览，**不落盘、不回传 `secret`、错误不回显 URI** |
| `totp_preview_code` | 新增命令 | `{ id: uuid::Uuid }` → `{ code, remainingSeconds, period, algorithm, digits }` | 需已解锁；`missing` 态拒绝；`legacy_unconfirmed` 仅本机预览并显式提示（R-TOTP-4 / I3）；**日志仅记 `credential_id` + `status`** |
| `session://2fa/{token}` | 新增事件 | `{ token, challengeId, host, port, name, instructions, prompts: [{ index, prompt, echo, kind }], hasSavedTotp, autoAttemptFailed, timeoutSecs }` | 文本已去 ANSI + 控制/Bidi/零宽并截断；复用 `progress_token` |
| `session_two_factor_respond` | 新增命令 | `{ token, challengeId, responses: string[] \| null, useSavedTotpIndex?: number \| null }` | `null` = 取消；按 `(token, challengeId)` 原子核销；后端校验长度/槽位/控制符/≤1024B；`useSavedTotpIndex` 消费已校验每会话 `TotpConfig` |

### 5.2 凭证编辑与主机表单（`CredentialForm.tsx` / `ConnectionForm.tsx`，C5 / M4）
- **共享组件 `TotpEditorSection.tsx`**：
  - 默认折叠；已配置显示 `TOTP` 徽章。
  - 新建/未配置：`otpauth://` URI 输入（调用 `totp_parse_uri` 填充元数据）或 Base32 密码框（显示/隐藏切换），及 `issuer` / `algorithm` / `digits` / `period`。
  - **已配置编辑态**：**绝不回显原始密钥**；显示「已配置 TOTP（留空保持不变）」+ 参数徽章；「预览验证码」按钮（显式点击调用 `totp_preview_code`，关闭/收起清空 `code`）；**「复制验证码」复用既有 `writeClipboardText`（`ui/src/features/terminal/clipboard.ts`，严禁裸调 `navigator.clipboard`，M4）**；「清除 TOTP」复选框；若 `bindingState === 'legacy_unconfirmed'` 显式提示 **「目标绑定尚未确认，远端自动填充已禁用」**（I3）；若 `totp_weak_secret` 显示弱密钥非阻塞提醒。
- **`ConnectionForm.tsx` 强制规则（C5）**：
  - **`testUnavailableNote`（L322-345）**：当 `targetIsBound && totpInput.mode !== 'keep'` 时禁用「测试连接」（与未保存的密码/私钥口令变更同规则，避免给出误导性结果）。
  - **`authMode === 'existing'`（共享凭证）或 `'none'`**：仅显示只读 `TOTP` 状态徽章与提示「请前往凭证库编辑共享凭证的两步验证设置」，**禁止在单主机表单内修改共享凭证的 TOTP**。
  - 仅在 `authMode === 'password' | 'key'` 且目标为新建或本机 `host-owned` 凭证时挂载可编辑 `TotpEditorSection`。
- **共享凭证编辑**：仅在 `CredentialForm.tsx`（凭证库）编辑；`usageCount > 1` 修改/替换/清除 TOTP 触发既有 danger `ConfirmDialog`。

### 5.3 `TwoFactorPromptDialog.tsx`（含 C5 Tab 关闭联动）
- 完全沿用 `HostKeyDialog.tsx`：`role="alertdialog"`、`aria-modal="true"`、`useAlertDialogFocusTrap` 顶层仲裁、更新弹窗优先让位、背板点击不关闭、Esc = 取消、`promptToken|challengeId` 复位与按压/键盘手势守卫。
- 动态 `prompts`（`echo === false` → `<input type="password" autoComplete="one-time-code">`，`echo === true` → `<input type="text">`）；120s 倒计时；`autoAttemptFailed` 校时提示；`hasSavedTotp` 且存在唯一 OTP 槽位时提供「使用已保存 TOTP」。
- Enter 提交带 **`!e.nativeEvent.isComposing`** 守卫。
- **标签页/分屏关闭清理（C5）**：在关闭连接中标签页/分屏时，若该标签页存在挂起的 2FA 挑战，**立即调用 `respondTwoFactor(token, challengeId, null)`** 通知后端中止认证（绝不让后端挂死 120s）。
- 全部文案写入 `ui/src/i18n/zh-CN.json`，术语严格「主机」，仅使用 `tokens.css` 变量（深色/浅色/1024px）。

---

## 6. 安全、数据操作门禁与 A–E 韧性分析

### 6.1 资产表与操作矩阵

| 资产 | 存储位置 | 明文边界 | 导出 / 同步 |
|---|---|---|---|
| TOTP 共享秘密 (`secret`) | `vault.json`（age/DPAPI 密文信封） | 仅 Rust 解锁态内存（`Zeroizing<Vec<u8>>`）；永不落明文、永不进前端、永不入日志 | 导出：**禁止**；同步：Phase 1 端到端加密记录（独立同步口令） |
| TOTP 元数据 (`issuer`/`account`/`algorithm`/`digits`/`period`) | `vault.json` | 随 `CredentialSummary` 返回前端（无秘密） | 导出：**禁止**；同步：随 `totp` 对象加密同步 |
| 一次性验证码 (`code`) | 内存瞬时值（`Zeroizing<String>`） | 仅用户显式点击预览或手动输入时瞬时存在于内存 | **禁止**落盘、**禁止**日志、**禁止**同步 |
| 服务器 2FA 提示文本 (`name`/`instructions`/`prompt`) | 内存瞬时值 | 去 ANSI + 控制/Bidi/零宽并截断后发 UI | 不落盘、不入日志 |

### 6.2 写路径与失败矩阵

| 写路径 | 原子性与备份 | 失败回滚 | 失败后磁盘状态 |
|---|---|---|---|
| 首次写 v2→v3（`save`/`change_master`/`migrate_legacy`/`set_master`/`remove_master`/`cleanup_orphan_host_bindings`） | 先 `create_new` 写 `vault.json.bak-totp-<unix_ms>[-<n>]` + `sync_all`；再写临时文件 + `sync_all` + `rename` | 备份失败清理半截 `.bak-totp-*` 并中止保存；save 失败 `restore_document` | 原 v2 文件字节**逐字节不变** |
| 首次写 v1→v3 | 保留 `vault.json.bak-sec1-<unix_ms>[-<n>]` | 同上 | 原 v1 文件字节**逐字节不变** |
| 异常 `loaded_schema_version`（`0` 或 `>= 4`） | **fail closed 拒绝写入** | 不生成备份、不触盘 | 原文件字节**逐字节不变** |
| 新增/更新/清除凭证 `totp` | 先 `totp.validate()` → `document_snapshot` → 修改并同步 `index` → `store.save()` | 校验失败零改动；save 失败 `restore_document` + 还原 `index`；回滚失败锁回 `Locked` 并清空 `service` | 旧库完好；内存与磁盘严格一致 |
| `host-owned` 改目标 + 改 `totp` | 先 `bookmarks_upsert_confirmed_target` 原生 Win32 确认 | 确认取消/超时/前台丢失 → 零写入 | 凭证与书签均不变 |

### 6.3 数据丢失与兼容性矩阵

| 场景 | 预期行为 | 是否安全 |
|---|---|---|
| 打开既有 v1 库 | 正常读取（`totp: None`），`upgrade_pending = true`；首次写前生成 `.bak-sec1-*` 并升 v3 | 安全 |
| 打开既有 v2 库（无 TOTP） | 正常读取（`totp: None`），`upgrade_pending = true`；首次写前生成 `.bak-totp-*` 并升 v3 | 安全 |
| v2+TOTP 库执行 `set_master` / `remove_master` / `cleanup_orphan_host_bindings` | 留存单份 `.bak-totp-*` 且完整保留 `totp` | 安全 |
| **旧 v2 客户端**打开新 v3 库 | `unsupported vault version 3` 拒绝（fail closed，文件不被改写） | 安全 |
| 构造含非法 `totp` 的密文载荷 | `normalize_and_validate` 拒绝并报固定短语 `PAYLOAD_PARSE_FAILED` | 安全 |
| M2c B2-B2 `export_bookmarks_to_path` | 完全不包含任何 `totp` 字段 | 安全 |
| 回滚失败 | 槽位锁回 `Locked` 并清空 `SessionService` | 安全 |

### 6.4 A–E 韧性分析

- **A（恶意/异常服务端）**：无限 `InfoRequest`（`MAX_KBD_ROUNDS = 6`）、超大 prompt 数量（`<= 8`）、ANSI CSI/OSC + 控制/Bidi/零宽提示文本（先去 ANSI 再过滤截断）、词边界与三段无例外负面守卫（含 `passphrase`/`recovery`/`backup`/`pin`/混杂提示）、`password for <user>:` 用户名精确核对、单槽唯一自动填充、`Key` 失败绝不弹 2FA、手工响应长度 ≤ 1024B 且拒 `\r`/`\n`/`\0`。
- **B（时钟偏差/边界条件）**：`period` 边界跳秒、自动 TOTP 被拒不重试同 step、降级手动提示并提示校时；80-bit 旧密钥兼容但提示弱密钥。
- **C（并发与竞态）**：`(token, challenge_id)` 原子核销防串答；多会话并行 2FA 弹窗队列隔离；关闭标签页主动发 cancel 中止后端 120s 等待；`session_open` 返回幂等 `two_factor_pending.remove(token)`；`vault_update` 同步 `index.totp`；`write_lock` 串行化防止双备份或旧口令覆盖。
- **D（崩溃/断电/磁盘满）**：升级备份失败清理半截文件且不改原库；原子写（临时文件 + `sync_all` + `rename`）防截断损坏；机器 DPAPI 库与口令库均保持原状。
- **E（权限/锁屏/秘密卫生）**：未解锁拒绝一切预览与编辑；`host-owned` 绑定未确认/不匹配严禁远端使用 `totp`；`useSavedTotpIndex` 仅消费每会话预校验副本；`disk_matches_memory` 临时缓冲 `Zeroizing`；无原生弹窗；全链路零回显秘密/URI/验证码；复制走 `writeClipboardText`。
