//! 凭证加密库：age 口令加密整库 JSON，磁盘永不出现明文秘密。
//!
//! - 落盘格式：整库凭证 serde_json 序列化后，经 [`age::Encryptor::with_user_passphrase`]
//!   口令加密整体写入；文件中只有 age 密文与 age 头部（盐/参数），不含任何秘密明文。
//!   落盘与 store 层一致采用原子写（同目录临时文件 + 刷盘 + rename 覆盖）。
//! - 内存秘密：凭证秘密字段为 [`Zeroizing`]（丢弃时清零）；主口令为 age 重导出的
//!   `SecretString`（丢弃时清零）；加密前的 JSON 明文缓冲同样以 [`Zeroizing`] 包裹。
//! - 错误语义：`open` 时口令错误 → [`CredError::BadPassword`]；文件损坏/截断/格式无效
//!   → [`CredError::Corrupt`]；文件读写失败 → [`CredError::Io`]。
//! - 机器绑定加密（F2 免主口令）：除口令库外支持 Windows DPAPI CurrentUser 机器库——
//!   整库 JSON 经 `CryptProtectData`（固定应用熵）保护后以 JSON 信封落盘（首字节
//!   `{`，凭此与 age 口令库嗅探区分）；打开免口令，文件复制到其他电脑/账户后
//!   无法解密（[`CredError::MachineKeyUnavailable`]）。内部 [`VaultDocument`]
//!   （读取支持 `1..=3`，保存写 `schema_version=3`）与口令库完全一致，仅外层信封不同。
//! - 集合语义：`add` 按调用方给定 id 追加并返回该 id；`delete` 对不存在的 id 为无操作
//!   并返回 `false`（实际删除返回 `true`；与 store 层语义一致）；`secret` 对不存在的 id 返回 [`CredError::Io`]
//!   （`ErrorKind::NotFound`，如书签引用了已删除的凭证）；`update` 对不存在的 id
//!   同样返回 NotFound。
//! - 更新语义（S1 凭证更新面）：`kind=None` 保留原秘密；同类型密钥以空/
//!   空白 PEM 表示保留原私钥，`passphrase=None` 表示保留原密钥口令；
//!   `clear_key_passphrase` 优先于新口令并将密钥口令置空；跨类型切换必须携带
//!   非空新秘密（空材料返回 `InvalidInput`，内存集合不变）。
//! - 归属语义（SEC-1 / H2 host-owned secret）：`host_owned` 持久化全部 host-owned
//!   凭证标记，`host_bindings` 记录 credential_id → [`HostBinding`]（含 owner、
//!   精确目标快照、确认状态与确认时间戳）。v1 文档缺 `host_owned` 且绑定为裸 UUID
//!   字符串，读取时统一升级为 `legacy_unconfirmed`（`target: None`）并由
//!   `host_bindings.keys()` 推导标记；首次写入 v3 前强制调用
//!   [`ensure_upgrade_backup`] 生成备份（v1 → `vault.json.bak-sec1-<unix_ms>`，
//!   v2 → `vault.json.bak-totp-<unix_ms>`，未知版本 fail closed）。
//!   绑定与标记属于凭证库文档，`save` 与凭证集合一并原子落盘。

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use age::secrecy::{ExposeSecret, SecretString};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

pub use crate::credential_target::{
    binding_allows_bookmark, binding_matches_request, CredentialTarget, HostBinding,
    HostBindingState,
};
use crate::totp::TotpConfig;

/// 当前凭证库文档格式版本；读取支持 `1..=3`，读到 `0` 或 `>=4` 即拒绝。
pub const VAULT_SCHEMA_VERSION: u32 = 3;

/// 机器信封 JSON 解析失败的固定短语（T2-M2）：serde 错误文本会回显文件中的
/// 字段名（构造文件可借错误信息向日志/UI 注入内容），故解析失败一律以此
/// 固定短语进入 [`CredError::Corrupt`]，不回显任何文件内容。
pub const ENVELOPE_PARSE_FAILED: &str = "vault envelope parse failed";

/// 解密后载荷 JSON 解析失败的固定短语：明文同样源自文件内容，解析失败的
/// serde 文本（未知字段名/位置）不得回显，一律以此固定短语进入
/// [`CredError::Corrupt`]。
pub const PAYLOAD_PARSE_FAILED: &str = "vault payload parse failed";

fn default_schema_version() -> u32 {
    1
}

/// 单条凭证：名称、认证材料与可选 TOTP 配置（M3a / v3）。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Credential {
    pub id: uuid::Uuid,
    pub name: String,
    pub kind: CredentialKind,
    /// 可选 TOTP 两步验证配置；`None` 时省略字段以保持紧凑载荷。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp: Option<TotpConfig>,
}

/// 更新凭证时对 TOTP 配置的变更意图。
#[derive(Clone)]
pub enum TotpUpdate {
    /// 保持既有 TOTP 配置不变（含跨类型切换时默认保留）。
    Keep,
    /// 设置或替换 TOTP 配置（写入前必须通过校验）。
    Replace(TotpConfig),
    /// 清除既有 TOTP 配置。
    Clear,
}

impl fmt::Debug for TotpUpdate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Keep => f.write_str("TotpUpdate::Keep"),
            Self::Replace(cfg) => f.debug_tuple("TotpUpdate::Replace").field(cfg).finish(),
            Self::Clear => f.write_str("TotpUpdate::Clear"),
        }
    }
}

/// 认证材料类型；秘密字段以 [`Zeroizing`] 包裹，JSON 中序列化为字节数组。
#[derive(Clone, Serialize, Deserialize)]
pub enum CredentialKind {
    /// 口令认证。
    Password {
        #[serde(with = "serde_zeroing_bytes")]
        secret: Zeroizing<Vec<u8>>,
    },
    /// 密钥认证（OpenSSH PEM），可附带密钥口令。
    Key {
        #[serde(with = "serde_zeroing_bytes")]
        pem: Zeroizing<Vec<u8>>,
        #[serde(default, with = "serde_zeroing_bytes_option")]
        passphrase: Option<Zeroizing<Vec<u8>>>,
    },
}

impl fmt::Debug for CredentialKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 秘密永不回显：调试输出只呈现类型与密钥是否带口令，不呈现任何秘密内容。
        match self {
            Self::Password { .. } => f.write_str("CredentialKind::Password(<redacted>)"),
            Self::Key { passphrase, .. } => f
                .debug_struct("CredentialKind::Key")
                .field("pem", &"<redacted>")
                .field("passphrase", &passphrase.is_some())
                .finish(),
        }
    }
}

/// 凭证库错误。
#[derive(Debug, thiserror::Error)]
pub enum CredError {
    /// 主口令错误（口令加密的文件钥匙解包失败）。
    #[error("credential vault: bad passphrase")]
    BadPassword,
    /// 凭证库文件损坏（截断、格式无效、载荷校验失败、JSON 解析失败）。
    #[error("credential vault is corrupt: {0}")]
    Corrupt(String),
    /// 机器绑定密钥不可用：DPAPI 解密失败（库文件复制自其他电脑/账户、
    /// 用户配置损坏）或当前平台不支持 DPAPI。文件未被改动，重试安全；
    /// 文案为固定短语，不含 OS 错误码/路径等内部细节。
    #[error("credential vault: machine key unavailable ({0})")]
    MachineKeyUnavailable(String),
    /// 凭证库文件读写失败，或凭证 id 不存在。
    #[error("credential vault io error: {0}")]
    Io(#[from] std::io::Error),
}

impl From<serde_json::Error> for CredError {
    fn from(e: serde_json::Error) -> Self {
        Self::Corrupt(e.to_string())
    }
}

/// 跨类型更新缺少新材料（拒绝且不改变集合）。
fn new_material_required(from: &str, to: &str) -> CredError {
    CredError::Io(std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        format!("credential type switch {from} -> {to} requires new material"),
    ))
}

/// PEM 是否为空或仅空白（视为“未提供材料”，保留原私钥）。
fn pem_is_blank(pem: &[u8]) -> bool {
    pem.iter().all(u8::is_ascii_whitespace)
}

/// 凭证 id 不存在（`ErrorKind::NotFound`，与既有 `secret`/`update` 一致）。
fn credential_not_found(id: uuid::Uuid) -> CredError {
    CredError::Io(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        format!("credential not found: {id}"),
    ))
}

/// owner 已被其他凭证占用（host-owned 唯一性）。
fn host_owner_taken() -> CredError {
    CredError::Io(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "host owner is already bound to another credential",
    ))
}

/// 凭证已是 host-owned（不允许再绑定其他主机）。
fn credential_already_host_owned(id: uuid::Uuid) -> CredError {
    CredError::Io(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        format!("credential {id} is already host-owned"),
    ))
}

/// age 解密错误 → 凭证库错误。
fn map_decrypt_error(e: age::DecryptError) -> CredError {
    match e {
        // 文件是本库口令加密的单收件人（scrypt）age 文件：文件钥匙 AEAD 解包失败
        // 即口令错误；载荷完整性失败不走此分支（见 Io 分支）。
        age::DecryptError::DecryptionFailed => CredError::BadPassword,
        // 解密输入是内存切片：Io 只可能来自载荷 MAC/EOF 校验失败，属于内容损坏。
        age::DecryptError::Io(e) => CredError::Corrupt(format!("payload decrypt failed: {e}")),
        other => CredError::Corrupt(other.to_string()),
    }
}

/// 校验可选 TOTP 配置；非法值返回 `InvalidInput`（固定短语、零回显）。
fn validate_optional_totp(totp: Option<&TotpConfig>) -> Result<(), CredError> {
    if let Some(cfg) = totp {
        cfg.validate().map_err(|e| {
            CredError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e))
        })?;
    }
    Ok(())
}

/// `Zeroizing<Vec<u8>>` 的 JSON 编解码（字节数组形态）。
pub(crate) mod serde_zeroing_bytes {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use zeroize::Zeroizing;

    pub fn serialize<S: Serializer>(v: &Zeroizing<Vec<u8>>, s: S) -> Result<S::Ok, S::Error> {
        v.as_slice().serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Zeroizing<Vec<u8>>, D::Error> {
        Ok(Zeroizing::new(Vec::<u8>::deserialize(d)?))
    }
}

/// `Option<Zeroizing<Vec<u8>>>` 的 JSON 编解码。
mod serde_zeroing_bytes_option {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use zeroize::Zeroizing;

    pub fn serialize<S: Serializer>(
        v: &Option<Zeroizing<Vec<u8>>>,
        s: S,
    ) -> Result<S::Ok, S::Error> {
        match v {
            Some(bytes) => bytes.as_slice().serialize(s),
            None => s.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        d: D,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, D::Error> {
        Ok(Option::<Vec<u8>>::deserialize(d)?.map(Zeroizing::new))
    }
}

/// 整库 JSON 文档（加密前的明文形态）；v2 起公开供命令层直接复用（消除镜像）。
///
/// `deny_unknown_fields`：契约之外出现未知字段即拒绝（旧客户端不得静默
/// 读入并丢弃未知字段，迁移也不得把它们静默抹掉）。
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultDocument {
    /// 文档格式版本；旧文档缺字段按 1 处理，保存时写 3。
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub credentials: Vec<Credential>,
    /// host-owned 绑定：credential_id → [`HostBinding`]（兼容 v1 裸 UUID 字符串）。
    #[serde(default)]
    pub host_bindings: HashMap<uuid::Uuid, HostBinding>,
    /// 持久化的 host-owned 标记集合（与 `host_bindings` 分离，防止绑定丢失退化为 shared）。
    #[serde(default)]
    pub host_owned: BTreeSet<uuid::Uuid>,
}

impl VaultDocument {
    /// 版本校验、并集归一（`host_owned ∪ host_bindings.keys()`）、目标/状态校验与
    /// 全部绑定（含惰性记录）owner 唯一性校验。
    ///
    /// 保留惰性记录（绑定或标记指向不存在的凭证）与 missing 标记（只有标记无绑定），
    /// 仅记录不含目标/秘密的 `warn`。
    pub fn normalize_and_validate(&mut self) -> Result<(), CredError> {
        ensure_supported_schema_version(self.schema_version)?;
        let mut present = HashSet::with_capacity(self.credentials.len());
        for credential in &self.credentials {
            if !present.insert(credential.id) {
                return Err(CredError::Corrupt(format!(
                    "vault has duplicate credential id {}",
                    credential.id
                )));
            }
            if let Some(totp) = &credential.totp {
                // 校验失败映射固定短语，不回显秘密或元数据。
                totp.validate()
                    .map_err(|_| CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)))?;
            }
        }
        // 并集归一：v1 无 host_owned 字段时由 host_bindings.keys() 推导；
        // v2 binding-only 补 marker；marker-only 保留进入 missing 状态。
        self.host_owned.extend(self.host_bindings.keys().copied());

        let mut owners = HashSet::with_capacity(self.host_bindings.len());
        for (&credential_id, binding) in &self.host_bindings {
            match (binding.state, &binding.target) {
                (HostBindingState::Confirmed, None)
                | (HostBindingState::LegacyUnconfirmed, Some(_)) => {
                    return Err(CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)));
                }
                _ => {}
            }
            binding.validate().map_err(CredError::Corrupt)?;
            if !owners.insert(binding.owner_bookmark_id) {
                return Err(CredError::Corrupt(String::from(
                    "vault has duplicate host owners",
                )));
            }
            if !present.contains(&credential_id) {
                log::warn!("vault_inert_binding credential_id={credential_id}");
            }
        }
        for &credential_id in &self.host_owned {
            if !present.contains(&credential_id) && !self.host_bindings.contains_key(&credential_id)
            {
                log::warn!("vault_inert_marker credential_id={credential_id}");
            }
        }
        Ok(())
    }

    /// 完整比较磁盘解密文档与内存 store 是否一致（凭证字节 + 完整绑定 + `host_owned` 集合）。
    /// 序列化失败按不一致处理（fail closed）。
    pub fn disk_matches_memory(&self, store: &CredentialStore) -> bool {
        // 锁序固定：vault → host_bindings → host_owned。
        let vault = store.vault.lock().expect("credential vault poisoned");
        let bindings = store
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let owned = store
            .host_owned
            .lock()
            .expect("credential host owned poisoned");

        if self.host_owned != *owned {
            return false;
        }

        let mut disk_bindings: Vec<(uuid::Uuid, &HostBinding)> =
            self.host_bindings.iter().map(|(id, b)| (*id, b)).collect();
        let mut memory_bindings: Vec<(uuid::Uuid, &HostBinding)> =
            bindings.iter().map(|(id, b)| (*id, b)).collect();
        disk_bindings.sort_by_key(|(id, _)| *id);
        memory_bindings.sort_by_key(|(id, _)| *id);
        if disk_bindings != memory_bindings {
            return false;
        }

        let mut disk_credentials: Vec<&Credential> = self.credentials.iter().collect();
        let mut memory_credentials: Vec<&Credential> = vault.iter().collect();
        disk_credentials.sort_by_key(|credential| credential.id);
        memory_credentials.sort_by_key(|credential| credential.id);

        match (
            serde_json::to_vec(&disk_credentials).map(Zeroizing::new),
            serde_json::to_vec(&memory_credentials).map(Zeroizing::new),
        ) {
            (Ok(disk), Ok(memory)) => *disk == *memory,
            _ => false,
        }
    }
}

/// 版本校验：仅接受 `1..=VAULT_SCHEMA_VERSION`（`1..=3`；缺字段已由 serde 默认 1）；
/// `0` 与 `>=4` 均拒绝为损坏库（message 含版本说明，供命令层映射）。
pub fn ensure_supported_schema_version(version: u32) -> Result<(), CredError> {
    if !(1..=VAULT_SCHEMA_VERSION).contains(&version) {
        return Err(unsupported_version(version));
    }
    Ok(())
}

/// 首次把旧版文档升级写为当前 v3 前强制备份（SEC-1 D3 / M3a C3）。
///
/// - `loaded_schema_version == 1` → 同目录 `create_new` 写入 `vault.json.bak-sec1-<unix_ms>[-<n>]`；
/// - `loaded_schema_version == 2` → 同目录 `create_new` 写入 `vault.json.bak-totp-<unix_ms>[-<n>]`；
/// - `loaded_schema_version == 3` → 无操作；
/// - `0` 或 `>= 4` → 立即 fail closed 返回 [`CredError::Corrupt`]；
/// - 仅在 `sync_all()` 成功后将 `backup_done` 置为 `true`；
/// - 备份失败清理半截文件并立即中止本次保存，磁盘原文件字节不变。
pub fn ensure_upgrade_backup(
    path: &Path,
    loaded_schema_version: u32,
    backup_done: &AtomicBool,
) -> Result<(), CredError> {
    ensure_upgrade_backup_with(path, loaded_schema_version, backup_done, |file, bytes| {
        file.write_all(bytes).and_then(|()| file.sync_all())
    })
}

/// 可注入写入步骤的强制升级备份实现（供调用方/测试真实走过 `create_new`
/// 与失败清理路径，不绕开 helper）。
pub fn ensure_upgrade_backup_with<F>(
    path: &Path,
    loaded_schema_version: u32,
    backup_done: &AtomicBool,
    write_fn: F,
) -> Result<(), CredError>
where
    F: FnOnce(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
{
    let backup_tag = match loaded_schema_version {
        1 => "bak-sec1",
        2 => "bak-totp",
        VAULT_SCHEMA_VERSION => return Ok(()),
        other => return Err(unsupported_version(other)),
    };
    if backup_done.load(Ordering::Acquire) {
        return Ok(());
    }
    let bytes = std::fs::read(path)?;
    let file_name = path.file_name().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "vault path has no file name",
        )
    })?;
    let unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let base_name = format!("{}.{backup_tag}-{unix_ms}", file_name.to_string_lossy());
    const MAX_ATTEMPTS: u32 = 10_000;
    let mut write_fn = Some(write_fn);
    for attempt in 0..MAX_ATTEMPTS {
        let candidate_name = if attempt == 0 {
            base_name.clone()
        } else {
            format!("{base_name}-{attempt}")
        };
        let candidate_path = path.with_file_name(candidate_name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate_path)
        {
            Ok(mut file) => {
                let write_res = write_fn.take().expect("write_fn invoked once")(&mut file, &bytes);
                drop(file);
                if let Err(e) = write_res {
                    let _ = std::fs::remove_file(&candidate_path);
                    return Err(CredError::Io(e));
                }
                backup_done.store(true, Ordering::Release);
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(CredError::Io(e)),
        }
    }
    Err(CredError::Io(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "unable to allocate unique upgrade backup file name",
    )))
}

/// 兼容转发：委托给 [`ensure_upgrade_backup`]。
pub fn ensure_v2_upgrade_backup(
    path: &Path,
    loaded_schema_version: u32,
    backup_done: &AtomicBool,
) -> Result<(), CredError> {
    ensure_upgrade_backup(path, loaded_schema_version, backup_done)
}

/// 兼容转发：委托给 [`ensure_upgrade_backup_with`]。
pub fn ensure_v2_upgrade_backup_with<F>(
    path: &Path,
    loaded_schema_version: u32,
    backup_done: &AtomicBool,
    write_fn: F,
) -> Result<(), CredError>
where
    F: FnOnce(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
{
    ensure_upgrade_backup_with(path, loaded_schema_version, backup_done, write_fn)
}

/// 读到不支持的文档版本：拒绝为损坏库。
fn unsupported_version(version: u32) -> CredError {
    CredError::Corrupt(format!("unsupported vault version {version}"))
}

// —— 机器绑定加密（F2 免主口令）：DPAPI 信封 ——

/// 机器库 JSON 信封的格式标识（磁盘契约；发布后不可更改）。
const MACHINE_ENVELOPE_FORMAT: &str = "tktermial-vault";
/// 机器库信封版本：内部 [`VaultDocument`] 支持 `1..=3`（保存写 `3`），外层信封自身保持 `2`；
/// 读到非 2 版本拒绝为损坏库（不支持降级使用，见设计 D5）。
const MACHINE_ENVELOPE_SCHEMA_VERSION: u32 = 2;
/// 机器库密钥来源标识；唯一取值（DPAPI CurrentUser）。
const MACHINE_ENVELOPE_KEY_SOURCE: &str = "dpapi";

/// 机器绑定加密库的磁盘信封（JSON；首字节 `{`，凭此与 age 口令库嗅探区分）。
///
/// `blob = base64(CryptProtectData(VaultDocument JSON, 应用熵))`：信封内只有 DPAPI
/// 密文，不含明文秘密。`deny_unknown_fields` 与 [`VaultDocument`] 同款严格契约。
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct MachineEnvelope {
    format: String,
    schema_version: u32,
    key_source: String,
    blob: String,
}

/// 磁盘形态嗅探：首字节 `{` → 机器信封；其余（age 头为 ASCII 文本）按
/// 口令库解析。空文件按口令库处理（open 报 Corrupt，既有语义）。
fn looks_like_machine_envelope(bytes: &[u8]) -> bool {
    bytes.first() == Some(&b'{')
}

/// 校验机器信封字段并解出受保护载荷（base64 解码 + DPAPI 解密）。
///
/// 字段缺失/未知 format/key_source/信封版本 → [`CredError::Corrupt`]；
/// DPAPI 解密失败（复制自他机/账户、配置损坏、平台不支持）
/// → [`CredError::MachineKeyUnavailable`]。返回的明文 JSON 缓冲丢弃时清零。
fn decode_machine_envelope(bytes: &[u8]) -> Result<Zeroizing<Vec<u8>>, CredError> {
    // 信封 JSON 解析失败（语法错误/缺字段/未知字段）→ 固定短语，不回显文件
    // 内容（serde 错误文本会带出文件中的未知字段名，见 [`ENVELOPE_PARSE_FAILED`]）。
    let envelope: MachineEnvelope = serde_json::from_slice(bytes)
        .map_err(|_| CredError::Corrupt(String::from(ENVELOPE_PARSE_FAILED)))?;
    // format/key_source 不回显文件内容（固定短语，防构造文件向日志注入字符串）。
    if envelope.format != MACHINE_ENVELOPE_FORMAT {
        return Err(CredError::Corrupt(String::from(
            "unsupported vault envelope format",
        )));
    }
    if envelope.key_source != MACHINE_ENVELOPE_KEY_SOURCE {
        return Err(CredError::Corrupt(String::from(
            "unsupported vault key source",
        )));
    }
    if envelope.schema_version != MACHINE_ENVELOPE_SCHEMA_VERSION {
        return Err(CredError::Corrupt(format!(
            "unsupported vault envelope version {}",
            envelope.schema_version
        )));
    }
    let blob = STANDARD
        .decode(envelope.blob.as_bytes())
        .map_err(|e| CredError::Corrupt(format!("invalid machine envelope blob: {e}")))?;
    dpapi::unprotect(&blob)
}

/// 把整库 JSON 文档按机器信封形态序列化（DPAPI 每次重新保护；密文无需清零）。
fn encode_machine_envelope(json: &[u8]) -> Result<Vec<u8>, CredError> {
    let envelope = MachineEnvelope {
        format: MACHINE_ENVELOPE_FORMAT.to_owned(),
        schema_version: MACHINE_ENVELOPE_SCHEMA_VERSION,
        key_source: MACHINE_ENVELOPE_KEY_SOURCE.to_owned(),
        blob: STANDARD.encode(dpapi::protect(json)?),
    };
    Ok(serde_json::to_vec(&envelope)?)
}

/// Windows 数据保护 API（DPAPI）封装：CurrentUser 作用域 + 固定应用熵。
///
/// - 应用熵是编译进二进制的常量字节（**非秘密**）：把本应用的 blob 与其他
///   应用/用途的 blob 隔离；一经发布**不可更改**，否则既有机器库永久不可解密。
/// - `protect` 失败 → [`CredError::Io`]（加密失败不改盘，旧文件保留，重试安全）；
///   `unprotect` 失败 → [`CredError::MachineKeyUnavailable`]。两者均不携带
///   OS 错误码等内部细节。
/// - `CRYPTPROTECT_UI_FORBIDDEN` 全程禁止弹窗；不设 `LOCAL_MACHINE` 标志
///   即 CurrentUser 作用域（同 Windows 账户才可解密）。
#[cfg(windows)]
mod dpapi {
    use std::ptr;

    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    use super::CredError;
    use zeroize::Zeroizing;

    /// 固定应用熵（二进制常量，非秘密；发布后不可更改）。
    const APP_ENTROPY: &[u8] = b"TKtermial/credential-vault/machine-binding/v2";

    /// DPAPI 保护（CurrentUser + 调用方显式域熵）：返回密文副本；DPAPI 输出缓冲按字节清零后释放。
    pub(crate) fn protect_with_entropy(
        plaintext: &[u8],
        entropy_bytes: &[u8],
    ) -> Result<Vec<u8>, CredError> {
        let plain_len = u32::try_from(plaintext.len())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "dpapi input too large"))?;
        let entropy_len = u32::try_from(entropy_bytes.len())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "dpapi entropy too large"))?;
        let input = CRYPT_INTEGER_BLOB {
            cbData: plain_len,
            pbData: plaintext.as_ptr() as *mut u8,
        };
        let entropy = CRYPT_INTEGER_BLOB {
            cbData: entropy_len,
            pbData: entropy_bytes.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        // SAFETY：输入/熵缓冲在调用期间有效；UI 禁止标志避免任何提示弹窗；
        // 失败时输出 blob 不分配。返回值 0 = 失败（BOOL）。
        let ok = unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                &entropy,
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::other("dpapi protect failed").into());
        }
        // SAFETY：成功后 output 由 DPAPI 以 LocalAlloc 分配，cbData/pbData 有效。
        let copied =
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
        // 秘密纪律：DPAPI 输出缓冲按字节清零后再释放（可行清零）。
        unsafe { ptr::write_bytes(output.pbData, 0, output.cbData as usize) };
        unsafe { LocalFree(output.pbData.cast()) };
        Ok(copied)
    }

    /// DPAPI 解密（CurrentUser + 调用方显式域熵）：明文副本以 [`Zeroizing`] 包裹；
    /// DPAPI 输出缓冲按字节清零后释放。
    pub(crate) fn unprotect_with_entropy(
        blob: &[u8],
        entropy_bytes: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, CredError> {
        let blob_len = u32::try_from(blob.len()).map_err(|_| {
            CredError::MachineKeyUnavailable(String::from("dpapi decrypt failed"))
        })?;
        let entropy_len = u32::try_from(entropy_bytes.len()).map_err(|_| {
            CredError::MachineKeyUnavailable(String::from("dpapi decrypt failed"))
        })?;
        let input = CRYPT_INTEGER_BLOB {
            cbData: blob_len,
            pbData: blob.as_ptr() as *mut u8,
        };
        let entropy = CRYPT_INTEGER_BLOB {
            cbData: entropy_len,
            pbData: entropy_bytes.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        // SAFETY：输入/熵缓冲只读；ppszdatadescr 传空（不取描述串）。
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                &entropy,
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            // 固定短语：不泄露 OS 错误码/路径等内部细节。
            return Err(CredError::MachineKeyUnavailable(String::from(
                "dpapi decrypt failed",
            )));
        }
        // SAFETY：成功后 output 由 DPAPI 以 LocalAlloc 分配，cbData/pbData 有效。
        let copied = Zeroizing::new(
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec(),
        );
        unsafe { ptr::write_bytes(output.pbData, 0, output.cbData as usize) };
        unsafe { LocalFree(output.pbData.cast()) };
        Ok(copied)
    }

    /// DPAPI 保护（CurrentUser + vault 固定应用熵）。
    pub(super) fn protect(plaintext: &[u8]) -> Result<Vec<u8>, CredError> {
        protect_with_entropy(plaintext, APP_ENTROPY)
    }

    /// DPAPI 解密（CurrentUser + vault 固定应用熵）。
    pub(super) fn unprotect(blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, CredError> {
        unprotect_with_entropy(blob, APP_ENTROPY)
    }
}

/// 非 Windows 目标：机器库创建/解锁/保存一律返回明确错误（无 DPAPI）。
#[cfg(not(windows))]
mod dpapi {
    use super::CredError;
    use zeroize::Zeroizing;

    const UNSUPPORTED: &str = "machine-bound encryption requires Windows DPAPI";

    pub(crate) fn protect_with_entropy(
        _plaintext: &[u8],
        _entropy: &[u8],
    ) -> Result<Vec<u8>, CredError> {
        Err(CredError::MachineKeyUnavailable(UNSUPPORTED.to_owned()))
    }

    pub(crate) fn unprotect_with_entropy(
        _blob: &[u8],
        _entropy: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, CredError> {
        Err(CredError::MachineKeyUnavailable(UNSUPPORTED.to_owned()))
    }

    pub(super) fn protect(_plaintext: &[u8]) -> Result<Vec<u8>, CredError> {
        protect_with_entropy(_plaintext, &[])
    }

    pub(super) fn unprotect(_blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, CredError> {
        unprotect_with_entropy(_blob, &[])
    }
}

#[cfg(windows)]
pub(crate) use dpapi::{
    protect_with_entropy as dpapi_protect_with_entropy,
    unprotect_with_entropy as dpapi_unprotect_with_entropy,
};

/// 进程内自增序号，保证同一次调用使用独占的临时文件名。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 同目录唯一临时路径：文件名 + 进程 id + 进程内序号（并发写入不互撞）。
fn unique_tmp_path(path: &Path) -> std::io::Result<PathBuf> {
    let file_name = path.file_name().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "vault path has no file name")
    })?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    Ok(path.with_file_name(format!(
        "{}.{}.{}.tmp",
        file_name.to_string_lossy(),
        std::process::id(),
        seq
    )))
}

/// 原子写入：先以 `create_new` 写同目录唯一临时文件并刷盘，再 rename 覆盖目标
/// （同目录保证同一卷，rename 在 Windows 上亦可覆盖既有文件）。任一失败都尽力
/// 删除本次创建的临时文件，磁盘不留 `.tmp` 残留。
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = unique_tmp_path(path)?;
    // 临时名已被占用时直接失败（不覆盖他人文件，也无需清理）。
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let mut result = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    if result.is_ok() {
        result = std::fs::rename(&tmp, path);
    }
    if result.is_err() {
        // 尽力清理本次创建的临时文件；清理错误不遮蔽原始错误。
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// 库的密钥状态（内存态；决定 `save` 的落盘格式与打开方式）。
enum VaultKey {
    /// age 口令加密（既有格式，磁盘为 age 密文）。
    Passphrase(SecretString),
    /// DPAPI 机器绑定（F2 免主口令，磁盘为 JSON 信封；无主口令）。
    Machine,
}

/// 口令加密的凭证库。秘密仅在内存存在，落盘永远是 age 密文或 DPAPI 信封。
pub struct CredentialStore {
    /// 凭证库文件路径。
    path: PathBuf,
    /// 密钥状态（`Mutex` 内部可变：`change_master`/`set_master`/`remove_master`
    /// 需在 `&self` 上切换）；`SecretString` 丢弃时清零。
    key: Mutex<VaultKey>,
    /// 保存/轮换主口令的串行化锁：`save` 与 `change_master` 互斥，
    /// 避免“轮换中途被并发保存写入旧口令密文”。
    write_lock: Mutex<()>,
    /// 解锁/加载时的文档格式版本（首次 v1/v2 → v3 写盘成功后立即更新为 3）。
    loaded_schema_version: AtomicU32,
    /// 本次加载生命周期内是否已完成升级前强制备份。
    upgrade_backup_done: AtomicBool,
    /// 凭证集合；`&self` 方法经 `Mutex` 获得内部可变性，Tauri 命令层可跨线程共享。
    vault: Mutex<Vec<Credential>>,
    /// host-owned 绑定（credential_id → [`HostBinding`]）。
    /// 锁序固定为 `vault` → `host_bindings` → `host_owned`。
    host_bindings: Mutex<HashMap<uuid::Uuid, HostBinding>>,
    /// 持久化的 host-owned 标记集合（与 `host_bindings` 分离防丢失退化为 shared）。
    host_owned: Mutex<BTreeSet<uuid::Uuid>>,
}

impl CredentialStore {
    /// 在 `path` 创建新的空凭证库并立即落盘；文件已存在时拒绝（避免静默覆盖既有凭证库）。
    pub fn create(path: &Path, master: &str) -> Result<Self, CredError> {
        if path.exists() {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "credential vault already exists",
            )));
        }
        let store = Self::from_decrypted(
            path,
            master,
            Vec::new(),
            HashMap::new(),
            BTreeSet::new(),
            VAULT_SCHEMA_VERSION,
            true,
        );
        store.save()?;
        Ok(store)
    }

    /// 在 `path` 创建新的空机器绑定凭证库（F2 免主口令）并立即落盘。
    ///
    /// 与 [`Self::create`] 同款拒绝已存在文件；落盘为 DPAPI 信封（唯一 tmp +
    /// create_new + flush + rename）。非 Windows 平台返回
    /// [`CredError::MachineKeyUnavailable`]（无 DPAPI），不写盘。
    pub fn create_machine(path: &Path) -> Result<Self, CredError> {
        if path.exists() {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "credential vault already exists",
            )));
        }
        let store = Self::from_decrypted_machine(
            path,
            Vec::new(),
            HashMap::new(),
            BTreeSet::new(),
            VAULT_SCHEMA_VERSION,
            true,
        );
        store.save()?;
        Ok(store)
    }

    /// 打开既有凭证库：读盘 → 首字节嗅探分派（`{` → 机器信封，忽略 `master`；
    /// 否则 age 口令解密）→ JSON 解析 → 版本校验。
    pub fn open(path: &Path, master: &str) -> Result<Self, CredError> {
        let file_bytes = std::fs::read(path)?;
        if looks_like_machine_envelope(&file_bytes) {
            // 机器库无主口令：master 参数忽略（调用方传任意值均可）。
            return Self::parse_machine_envelope(path, &file_bytes);
        }
        let plaintext = Zeroizing::new(age::decrypt(
            &age::scrypt::Identity::new(SecretString::from(master.to_owned())),
            &file_bytes,
        )
        .map_err(map_decrypt_error)?);
        Self::parse_vault_doc(path, &plaintext, VaultKey::Passphrase(SecretString::from(master.to_owned())))
    }

    /// 打开机器绑定凭证库（F2）：无口令参数；文件不是机器信封时明确拒绝
    /// （口令库应走 [`Self::open`]）。
    pub fn open_machine(path: &Path) -> Result<Self, CredError> {
        let file_bytes = std::fs::read(path)?;
        if !looks_like_machine_envelope(&file_bytes) {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "credential vault is not machine-encrypted",
            )));
        }
        Self::parse_machine_envelope(path, &file_bytes)
    }

    /// 解析机器信封：字段校验 + DPAPI 解密 + JSON 解析 + 版本校验。
    fn parse_machine_envelope(path: &Path, bytes: &[u8]) -> Result<Self, CredError> {
        let plaintext = decode_machine_envelope(bytes)?;
        Self::parse_vault_doc(path, &plaintext, VaultKey::Machine)
    }

    /// 共用解析尾段：JSON 解析 + 文档版本校验 + 归一与绑定校验 + 按给定密钥状态构造 store。
    fn parse_vault_doc(path: &Path, plaintext: &[u8], key: VaultKey) -> Result<Self, CredError> {
        // 载荷解析失败 → 固定短语（明文源自文件内容，serde 文本会回显未知字段名）。
        let mut doc: VaultDocument = serde_json::from_slice(plaintext)
            .map_err(|_| CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)))?;
        let loaded_schema_version = doc.schema_version;
        doc.normalize_and_validate()?;
        let upgrade_backup_done = loaded_schema_version >= VAULT_SCHEMA_VERSION;
        Ok(Self {
            path: path.to_path_buf(),
            key: Mutex::new(key),
            write_lock: Mutex::new(()),
            loaded_schema_version: AtomicU32::new(loaded_schema_version),
            upgrade_backup_done: AtomicBool::new(upgrade_backup_done),
            vault: Mutex::new(doc.credentials),
            host_bindings: Mutex::new(doc.host_bindings),
            host_owned: Mutex::new(doc.host_owned),
        })
    }

    /// 由已解密文档直接构造 store（迁移/重建路径）：不读盘、不重新做 KDF。
    /// 版本校验由调用方在解密后完成；显式传入 `loaded_schema_version` 与
    /// `upgrade_backup_done`，避免新建/重建/迁移后误触发重复备份。
    pub fn from_decrypted(
        path: &Path,
        master: &str,
        credentials: Vec<Credential>,
        host_bindings: HashMap<uuid::Uuid, HostBinding>,
        mut host_owned: BTreeSet<uuid::Uuid>,
        loaded_schema_version: u32,
        upgrade_backup_done: bool,
    ) -> Self {
        host_owned.extend(host_bindings.keys().copied());
        Self {
            path: path.to_path_buf(),
            key: Mutex::new(VaultKey::Passphrase(SecretString::from(master.to_owned()))),
            write_lock: Mutex::new(()),
            loaded_schema_version: AtomicU32::new(loaded_schema_version),
            upgrade_backup_done: AtomicBool::new(upgrade_backup_done),
            vault: Mutex::new(credentials),
            host_bindings: Mutex::new(host_bindings),
            host_owned: Mutex::new(host_owned),
        }
    }

    /// 由已解密文档直接构造**机器绑定** store（重建按机器格式创建的入口）：
    /// 不读盘；首次 [`Self::save`] 以 DPAPI 信封落盘（非 Windows 平台 save
    /// 返回 [`CredError::MachineKeyUnavailable`]）。
    pub fn from_decrypted_machine(
        path: &Path,
        credentials: Vec<Credential>,
        host_bindings: HashMap<uuid::Uuid, HostBinding>,
        mut host_owned: BTreeSet<uuid::Uuid>,
        loaded_schema_version: u32,
        upgrade_backup_done: bool,
    ) -> Self {
        host_owned.extend(host_bindings.keys().copied());
        Self {
            path: path.to_path_buf(),
            key: Mutex::new(VaultKey::Machine),
            write_lock: Mutex::new(()),
            loaded_schema_version: AtomicU32::new(loaded_schema_version),
            upgrade_backup_done: AtomicBool::new(upgrade_backup_done),
            vault: Mutex::new(credentials),
            host_bindings: Mutex::new(host_bindings),
            host_owned: Mutex::new(host_owned),
        }
    }

    /// 解锁/加载时的文档格式版本；首次将 v1/v2 保存为 v3 成功后立即更新为 `3`。
    pub fn loaded_schema_version(&self) -> u32 {
        self.loaded_schema_version.load(Ordering::Acquire)
    }

    /// 当前是否处于旧版待升级态（v1 下次保存触发 `bak-sec1-*`，v2 触发 `bak-totp-*`，统一写 v3）。
    pub fn upgrade_pending(&self) -> bool {
        self.loaded_schema_version() < VAULT_SCHEMA_VERSION
    }

    /// 当前库是否为机器绑定（无主口令）形态（命令层状态门禁/status 用）。
    pub fn is_machine_bound(&self) -> bool {
        matches!(
            &*self.key.lock().expect("credential key poisoned"),
            VaultKey::Machine
        )
    }

    /// 追加共享凭证，返回其 id。写入前强校验可选 `totp`（非法值不改内存）。
    pub fn add(&self, c: Credential) -> Result<uuid::Uuid, CredError> {
        validate_optional_totp(c.totp.as_ref())?;
        let id = c.id;
        self.vault.lock().expect("credential vault poisoned").push(c);
        Ok(id)
    }

    /// 追加 host-owned 凭证并写入已确认绑定与标记，返回其 id。
    ///
    /// 可选 `totp` 非法、目标非法、owner 已被其他凭证占用或同一凭证 id 已有绑定/标记时拒绝且不改变内存。
    /// 与 `add` 一致，不自动落盘。
    pub fn add_host_owned(
        &self,
        c: Credential,
        owner: uuid::Uuid,
        target: CredentialTarget,
        confirmed_at_unix_ms: Option<u64>,
    ) -> Result<uuid::Uuid, CredError> {
        validate_optional_totp(c.totp.as_ref())?;
        target
            .validate()
            .map_err(|e| CredError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e)))?;
        let binding = HostBinding::confirmed(owner, target, confirmed_at_unix_ms)
            .map_err(|e| CredError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e)))?;
        let id = c.id;
        // 锁序固定：vault → host_bindings → host_owned。
        let mut vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        if bindings.contains_key(&id) || owned.contains(&id) {
            return Err(credential_already_host_owned(id));
        }
        if bindings.values().any(|bound| bound.owner_bookmark_id == owner) {
            return Err(host_owner_taken());
        }
        if vault.iter().any(|existing| existing.id == id) {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                format!("credential {id} already exists"),
            )));
        }
        bindings.insert(id, binding);
        owned.insert(id);
        vault.push(c);
        Ok(id)
    }

    /// 同步/快照导入入口（SEC-1）：追加 host-owned 凭证并强制置为 `LegacyUnconfirmed`
    /// （`target: None`、`confirmed_at_unix_ms: None`）。
    ///
    /// 可选 `totp` 非法、owner 已被其他凭证占用或同一凭证 id 已有绑定/标记/凭证时拒绝且不改变内存。
    /// 锁序固定：`vault → host_bindings → host_owned`。
    pub fn add_host_owned_unconfirmed(
        &self,
        c: Credential,
        owner: uuid::Uuid,
    ) -> Result<uuid::Uuid, CredError> {
        validate_optional_totp(c.totp.as_ref())?;
        let binding = HostBinding::legacy(owner);
        let id = c.id;
        // 锁序固定：vault → host_bindings → host_owned。
        let mut vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        if bindings.contains_key(&id) || owned.contains(&id) {
            return Err(credential_already_host_owned(id));
        }
        if bindings.values().any(|bound| bound.owner_bookmark_id == owner) {
            return Err(host_owner_taken());
        }
        if vault.iter().any(|existing| existing.id == id) {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                format!("credential {id} already exists"),
            )));
        }
        bindings.insert(id, binding);
        owned.insert(id);
        vault.push(c);
        Ok(id)
    }

    /// 同步/快照覆盖导入入口（SEC-1）：写入或替换 host-owned 凭证并强制置为
    /// `LegacyUnconfirmed`（`target: None`、`confirmed_at_unix_ms: None`）。
    ///
    /// 始终写入 `host_bindings` 与 `host_owned`，绝不静默降级为共享凭证；
    /// 若 `id` 已绑定至其他 owner 或 `owner` 已被其他凭证占用则拒绝且不改变内存。
    /// 锁序固定：`vault → host_bindings → host_owned`。
    pub fn replace_host_owned_unconfirmed(
        &self,
        c: Credential,
        owner: uuid::Uuid,
    ) -> Result<(), CredError> {
        validate_optional_totp(c.totp.as_ref())?;
        let binding = HostBinding::legacy(owner);
        let id = c.id;
        // 锁序固定：vault → host_bindings → host_owned。
        let mut vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        if let Some(existing) = bindings.get(&id)
            && existing.owner_bookmark_id != owner
        {
            return Err(credential_already_host_owned(id));
        }
        if bindings
            .iter()
            .any(|(other_id, bound)| *other_id != id && bound.owner_bookmark_id == owner)
        {
            return Err(host_owner_taken());
        }
        if let Some(pos) = vault.iter().position(|existing| existing.id == id) {
            vault[pos] = c;
        } else {
            vault.push(c);
        }
        bindings.insert(id, binding);
        owned.insert(id);
        Ok(())
    }

    /// 凭证的完整绑定记录；missing（仅 marker）或 shared/未知 id 返回 None。
    pub fn binding_of(&self, id: uuid::Uuid) -> Option<HostBinding> {
        self.host_bindings
            .lock()
            .expect("credential host bindings poisoned")
            .get(&id)
            .cloned()
    }

    /// 凭证的 owner 主机（来自绑定记录）；missing/shared/未知 id 返回 None。
    pub fn owner_of(&self, id: uuid::Uuid) -> Option<uuid::Uuid> {
        self.host_bindings
            .lock()
            .expect("credential host bindings poisoned")
            .get(&id)
            .map(|b| b.owner_bookmark_id)
    }

    /// 凭证是否 host-owned（`host_owned.contains(id) || host_bindings.contains_key(id)`）。
    pub fn is_host_owned(&self, id: uuid::Uuid) -> bool {
        // 锁序固定：host_bindings → host_owned。
        let bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        if bindings.contains_key(&id) {
            return true;
        }
        let owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        owned.contains(&id)
    }

    /// 安全判定用：返回 owner 对应的绑定（仅当凭证存在于 `vault` 中；惰性记录忽略）。
    pub fn binding_for_owner(&self, owner: uuid::Uuid) -> Option<(uuid::Uuid, HostBinding)> {
        // 锁序固定：vault → host_bindings。
        let vault = self.vault.lock().expect("credential vault poisoned");
        let bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        bindings
            .iter()
            .find(|(id, bound)| {
                bound.owner_bookmark_id == owner && vault.iter().any(|c| c.id == **id)
            })
            .map(|(id, bound)| (*id, bound.clone()))
    }

    /// owner 主机对应的凭证 id（同一 owner 至多一条；含惰性记录，供清理入口使用）。
    pub fn credential_for_owner(&self, owner: uuid::Uuid) -> Option<uuid::Uuid> {
        self.host_bindings
            .lock()
            .expect("credential host bindings poisoned")
            .iter()
            .find(|(_, bound)| bound.owner_bookmark_id == owner)
            .map(|(id, _)| *id)
    }

    /// 全部绑定的快照（命令层生成 summary/诊断用；不含秘密）。
    pub fn bindings_snapshot(&self) -> HashMap<uuid::Uuid, HostBinding> {
        self.host_bindings
            .lock()
            .expect("credential host bindings poisoned")
            .clone()
    }

    /// 全部 host-owned 标记的快照（不含秘密）。
    pub fn host_owned_snapshot(&self) -> BTreeSet<uuid::Uuid> {
        self.host_owned
            .lock()
            .expect("credential host owned poisoned")
            .clone()
    }

    /// 锁内原子获取完整文档快照（`credentials + host_bindings + host_owned`），
    /// 供全部写入路径失败回滚复用（F-7）。
    pub fn document_snapshot(
        &self,
    ) -> (Vec<Credential>, HashMap<uuid::Uuid, HostBinding>, BTreeSet<uuid::Uuid>) {
        // 锁序固定：vault → host_bindings → host_owned。
        let vault = self.vault.lock().expect("credential vault poisoned");
        let bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        (vault.clone(), bindings.clone(), owned.clone())
    }

    /// 把既有共享凭证转为 host-owned（写入已确认绑定与标记；不复制秘密、不改 id）。
    ///
    /// - 凭证不存在 → NotFound；
    /// - 已有 marker 但无 binding（missing）→ 拒绝；
    /// - 已绑定同一 owner 且 `Confirmed` → 幂等成功；
    /// - 已绑定同一 owner 且 `LegacyUnconfirmed` → 补目标并升级为 `Confirmed`；
    /// - 已绑定其他 owner → 拒绝；
    /// - owner 已被其他凭证占用 → 拒绝。
    pub fn convert_to_host(
        &self,
        id: uuid::Uuid,
        owner: uuid::Uuid,
        target: CredentialTarget,
        confirmed_at_unix_ms: Option<u64>,
    ) -> Result<(), CredError> {
        target
            .validate()
            .map_err(|e| CredError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e)))?;
        let confirmed = HostBinding::confirmed(owner, target, confirmed_at_unix_ms)
            .map_err(|e| CredError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e)))?;
        // 锁序固定：vault → host_bindings → host_owned。
        let vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        if !vault.iter().any(|c| c.id == id) {
            return Err(credential_not_found(id));
        }
        match bindings.get(&id) {
            Some(existing)
                if existing.owner_bookmark_id == owner
                    && existing.state == HostBindingState::Confirmed =>
            {
                owned.insert(id);
                return Ok(());
            }
            Some(existing) if existing.owner_bookmark_id == owner => {
                // 同一 owner 的 LegacyUnconfirmed 升级为 Confirmed。
                bindings.insert(id, confirmed);
                owned.insert(id);
                return Ok(());
            }
            Some(_) => return Err(credential_already_host_owned(id)),
            None if owned.contains(&id) => {
                return Err(CredError::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "credential binding is missing",
                )));
            }
            None => {}
        }
        if bindings.values().any(|bound| bound.owner_bookmark_id == owner) {
            return Err(host_owner_taken());
        }
        bindings.insert(id, confirmed);
        owned.insert(id);
        Ok(())
    }

    /// 过渡期辅助：写入 `LegacyUnconfirmed`（`target: None`）+ `host_owned` 标记。
    ///
    /// 在 Task 3 原生确认落地前，无确认路径只能调用本方法（fail closed），
    /// 不得绕过原生确认直接标记 `Confirmed`。已对同一 owner 绑定（含 `Confirmed`）
    /// 时幂等返回且不降级。
    pub fn bind_owner_legacy(&self, id: uuid::Uuid, owner: uuid::Uuid) -> Result<(), CredError> {
        let vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        if !vault.iter().any(|c| c.id == id) {
            return Err(credential_not_found(id));
        }
        match bindings.get(&id) {
            Some(existing) if existing.owner_bookmark_id == owner => {
                owned.insert(id);
                return Ok(());
            }
            Some(_) => return Err(credential_already_host_owned(id)),
            None if owned.contains(&id) => {
                return Err(CredError::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "credential binding is missing",
                )));
            }
            None => {}
        }
        if bindings.values().any(|bound| bound.owner_bookmark_id == owner) {
            return Err(host_owner_taken());
        }
        bindings.insert(id, HostBinding::legacy(owner));
        owned.insert(id);
        Ok(())
    }

    /// 目标变更：仅允许已确认（`Confirmed`）且 owner 匹配的绑定更新目标与时间戳。
    pub fn rebind_target(
        &self,
        id: uuid::Uuid,
        owner: uuid::Uuid,
        target: CredentialTarget,
        confirmed_at_unix_ms: Option<u64>,
    ) -> Result<(), CredError> {
        target
            .validate()
            .map_err(|e| CredError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e)))?;
        let next = HostBinding::confirmed(owner, target, confirmed_at_unix_ms)
            .map_err(|e| CredError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e)))?;
        let vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        if !vault.iter().any(|c| c.id == id) {
            return Err(credential_not_found(id));
        }
        let Some(existing) = bindings.get(&id) else {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "credential binding is missing",
            )));
        };
        if existing.owner_bookmark_id != owner {
            return Err(credential_already_host_owned(id));
        }
        if existing.state != HostBindingState::Confirmed {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "cannot rebind unconfirmed credential binding",
            )));
        }
        bindings.insert(id, next);
        owned.insert(id);
        Ok(())
    }

    /// 确认遗留绑定：仅允许 `LegacyUnconfirmed` 且 owner 匹配的绑定升级为 `Confirmed`。
    pub fn confirm_legacy_binding(
        &self,
        id: uuid::Uuid,
        owner: uuid::Uuid,
        target: CredentialTarget,
        confirmed_at_unix_ms: Option<u64>,
    ) -> Result<(), CredError> {
        target
            .validate()
            .map_err(|e| CredError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e)))?;
        let next = HostBinding::confirmed(owner, target, confirmed_at_unix_ms)
            .map_err(|e| CredError::Io(std::io::Error::new(std::io::ErrorKind::InvalidInput, e)))?;
        let vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        if !vault.iter().any(|c| c.id == id) {
            return Err(credential_not_found(id));
        }
        let Some(existing) = bindings.get(&id) else {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "credential binding is missing",
            )));
        };
        if existing.owner_bookmark_id != owner {
            return Err(credential_already_host_owned(id));
        }
        if existing.state != HostBindingState::LegacyUnconfirmed {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "credential binding is already confirmed",
            )));
        }
        bindings.insert(id, next);
        owned.insert(id);
        Ok(())
    }

    /// 恢复完整绑定记录并同步插入 `host_owned` 标记（校验不变量与 owner 唯一）。
    pub fn restore_binding(&self, id: uuid::Uuid, binding: HostBinding) -> Result<(), CredError> {
        match (binding.state, &binding.target) {
            (HostBindingState::Confirmed, None)
            | (HostBindingState::LegacyUnconfirmed, Some(_)) => {
                return Err(CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)));
            }
            _ => {}
        }
        binding.validate().map_err(CredError::Corrupt)?;
        let vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        if !vault.iter().any(|c| c.id == id) {
            return Err(credential_not_found(id));
        }
        if bindings
            .iter()
            .any(|(other_id, bound)| *other_id != id && bound.owner_bookmark_id == binding.owner_bookmark_id)
        {
            return Err(host_owner_taken());
        }
        bindings.insert(id, binding);
        owned.insert(id);
        Ok(())
    }

    /// 仅移除指向不存在凭证的惰性绑定/标记（显式清理入口用，F-8）。
    ///
    /// 若 `ids` 中任一 id 对应凭证仍存在，全量拒绝且不改变内存。
    pub fn remove_inert_bindings(&self, ids: &[uuid::Uuid]) -> Result<usize, CredError> {
        let vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        for id in ids {
            if vault.iter().any(|c| c.id == *id) {
                return Err(CredError::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!("cannot remove binding for existing credential {id}"),
                )));
            }
        }
        let mut removed = 0usize;
        for id in ids {
            let had_binding = bindings.remove(id).is_some();
            let had_marker = owned.remove(id);
            if had_binding || had_marker {
                removed += 1;
            }
        }
        Ok(removed)
    }

    /// 移除绑定与标记；返回原绑定。不自动落盘。
    pub fn unbind(&self, id: uuid::Uuid) -> Option<HostBinding> {
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        owned.remove(&id);
        bindings.remove(&id)
    }

    /// 按 id 取回认证材料（含秘密）的克隆；id 不存在时返回 `CredError::Io`（NotFound）。
    pub fn secret(&self, id: uuid::Uuid) -> Result<CredentialKind, CredError> {
        let vault = self.vault.lock().expect("credential vault poisoned");
        vault
            .iter()
            .find(|c| c.id == id)
            .map(|c| c.kind.clone())
            .ok_or_else(|| credential_not_found(id))
    }

    /// 按 id 取回可选 TOTP 配置（含秘密）的克隆；id 不存在时返回 `CredError::Io`（NotFound）。
    pub fn totp(&self, id: uuid::Uuid) -> Result<Option<TotpConfig>, CredError> {
        let vault = self.vault.lock().expect("credential vault poisoned");
        vault
            .iter()
            .find(|c| c.id == id)
            .map(|c| c.totp.clone())
            .ok_or_else(|| credential_not_found(id))
    }

    /// 全量凭证（含秘密）克隆——命令层凭证索引（credentials_list）数据源。
    /// Round 4 解锁性能：解锁路径只在 `open` 做一次 scrypt 推导，内存集合
    /// 由此取得，**不再整库重读盘/重解密**（T6 只消费 `secret`，不受影响）。
    pub fn all(&self) -> Vec<Credential> {
        self.vault.lock().expect("credential vault poisoned").clone()
    }

    /// 按 id 删除凭证并同步移除其 host-owned 绑定与标记；id 不存在时为无操作
    /// （与 store 层语义一致）。返回是否实际删除了一条凭证
    /// （S2：删除结果需区分“已删除”与“本就不存在”）。
    pub fn delete(&self, id: uuid::Uuid) -> Result<bool, CredError> {
        // 锁序固定：vault → host_bindings → host_owned。
        let mut vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        let removed = vault.iter().any(|c| c.id == id);
        vault.retain(|c| c.id != id);
        bindings.remove(&id);
        owned.remove(&id);
        Ok(removed)
    }

    /// 按 id 更新凭证（含可选 TOTP 变更），返回更新后的完整 [`Credential`] 克隆。
    ///
    /// - `totp = TotpUpdate::Keep`：保留原 TOTP（含跨类型切换时默认保留）；
    /// - `totp = TotpUpdate::Replace(cfg)`：先校验 `cfg`，失败不改内存；
    /// - `totp = TotpUpdate::Clear`：清除原 TOTP。
    ///
    /// 与 `add`/`delete` 一致，本方法只改内存集合；落盘由调用方 `save` 完成。
    pub fn update_with_totp(
        &self,
        id: uuid::Uuid,
        name: String,
        kind: Option<CredentialKind>,
        clear_key_passphrase: bool,
        totp: TotpUpdate,
    ) -> Result<Credential, CredError> {
        if let TotpUpdate::Replace(ref cfg) = totp {
            validate_optional_totp(Some(cfg))?;
        }
        let mut vault = self.vault.lock().expect("credential vault poisoned");
        let position = vault
            .iter()
            .position(|c| c.id == id)
            .ok_or_else(|| credential_not_found(id))?;
        // 先求新材料（借旧材料做合并），验证通过后才写入，保证失败不改变集合。
        let next_kind = {
            let existing = &vault[position];
            match (kind, &existing.kind) {
                (None, CredentialKind::Key { pem, .. }) => {
                    if clear_key_passphrase {
                        CredentialKind::Key { pem: pem.clone(), passphrase: None }
                    } else {
                        existing.kind.clone()
                    }
                }
                (None, CredentialKind::Password { .. }) => existing.kind.clone(),
                (
                    Some(CredentialKind::Password { secret }),
                    CredentialKind::Password { .. },
                ) => CredentialKind::Password { secret },
                (
                    Some(CredentialKind::Key { pem, passphrase }),
                    CredentialKind::Key {
                        pem: existing_pem,
                        passphrase: existing_passphrase,
                    },
                ) => {
                    let pem = if pem_is_blank(&pem) { existing_pem.clone() } else { pem };
                    let passphrase = if clear_key_passphrase {
                        None
                    } else {
                        passphrase.or_else(|| existing_passphrase.clone())
                    };
                    CredentialKind::Key { pem, passphrase }
                }
                (Some(CredentialKind::Password { secret }), CredentialKind::Key { .. }) => {
                    if secret.is_empty() {
                        return Err(new_material_required("key", "password"));
                    }
                    CredentialKind::Password { secret }
                }
                (Some(CredentialKind::Key { pem, passphrase }), CredentialKind::Password { .. }) => {
                    if pem_is_blank(&pem) {
                        return Err(new_material_required("password", "key"));
                    }
                    CredentialKind::Key {
                        pem,
                        passphrase: if clear_key_passphrase { None } else { passphrase },
                    }
                }
            }
        };
        let next_totp = match totp {
            TotpUpdate::Keep => vault[position].totp.clone(),
            TotpUpdate::Replace(cfg) => Some(cfg),
            TotpUpdate::Clear => None,
        };
        vault[position].name = name;
        vault[position].kind = next_kind;
        vault[position].totp = next_totp;
        Ok(vault[position].clone())
    }

    /// 按 id 更新凭证：名称总是替换；材料按 `kind`/`clear_key_passphrase` 合并；
    /// TOTP 配置保持不变（委托给 [`Self::update_with_totp`]）。
    pub fn update(
        &self,
        id: uuid::Uuid,
        name: String,
        kind: Option<CredentialKind>,
        clear_key_passphrase: bool,
    ) -> Result<(), CredError> {
        self.update_with_totp(id, name, kind, clear_key_passphrase, TotpUpdate::Keep)
            .map(|_| ())
    }

    /// 把当前凭证集合与 host-owned 绑定整体 JSON 序列化 → age 口令加密 →
    /// 原子落盘（两者在同一文档内，不会出现“凭证已写、绑定未写”的裂缝）。
    /// 与 [`Self::change_master`] 经 `write_lock` 串行化。
    pub fn save(&self) -> Result<(), CredError> {
        let _write = self.write_lock.lock().expect("credential write lock poisoned");
        self.save_locked()
    }

    /// 已持有 `write_lock` 的保存实现：序列化整个文档 → 按当前密钥状态加密 →
    /// 原子写。口令库走 age；机器库走 DPAPI 信封——**每次保存重新保护**（不缓存
    /// 受保护 blob：blob 与文档内容一一对应，缓存复用会在并发修改下写出与文档
    /// 不一致的陈旧 blob，重新保护实现简单且无陈旧风险）。
    fn save_locked(&self) -> Result<(), CredError> {
        self.save_locked_with_backup(|file, bytes| {
            file.write_all(bytes).and_then(|()| file.sync_all())
        })
    }

    fn save_locked_with_backup<F>(&self, write_backup: F) -> Result<(), CredError>
    where
        F: FnOnce(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
    {
        // SEC-1 D3 / M3a C3：v1 → .bak-sec1-*，v2 → .bak-totp-*，0/>=4 fail closed。
        ensure_upgrade_backup_with(
            &self.path,
            self.loaded_schema_version.load(Ordering::Acquire),
            &self.upgrade_backup_done,
            write_backup,
        )?;
        let (credentials, host_bindings, host_owned) = {
            // 锁序固定：vault → host_bindings → host_owned。
            let vault = self.vault.lock().expect("credential vault poisoned");
            let bindings = self
                .host_bindings
                .lock()
                .expect("credential host bindings poisoned");
            let owned = self
                .host_owned
                .lock()
                .expect("credential host owned poisoned");
            (vault.clone(), bindings.clone(), owned.clone())
        };
        let doc = VaultDocument {
            schema_version: VAULT_SCHEMA_VERSION,
            credentials,
            host_bindings,
            host_owned,
        };
        // JSON 明文缓冲丢弃时清零；密文无需清零。
        let json = Zeroizing::new(serde_json::to_vec(&doc)?);
        drop(doc);
        match &*self.key.lock().expect("credential key poisoned") {
            VaultKey::Passphrase(master) => {
                let encryptor = age::Encryptor::with_user_passphrase(master.clone());
                let mut ciphertext = Vec::with_capacity(json.len());
                let mut writer = encryptor.wrap_output(&mut ciphertext)?;
                writer.write_all(&json)?;
                writer.finish()?;
                write_atomic(&self.path, &ciphertext)?;
            }
            VaultKey::Machine => {
                let envelope = encode_machine_envelope(&json)?;
                write_atomic(&self.path, &envelope)?;
            }
        }
        // 原子落盘成功后立即推进内存版本与备份标记，避免 upgrade_pending 误报或二次备份。
        self.loaded_schema_version
            .store(VAULT_SCHEMA_VERSION, Ordering::Release);
        self.upgrade_backup_done.store(true, Ordering::Release);
        Ok(())
    }

    /// 轮换主口令：当前口令与内存 master 比较（错误 → [`CredError::BadPassword`]），
    /// 设置新 master 后整库以新口令重新加密落盘；保存失败恢复旧 master。
    ///
    /// 仅口令库可调（机器库无主口令 → InvalidInput，应走 [`Self::set_master`]）。
    /// 新口令策略由调用方（命令层）校验；本方法只负责一致性。
    /// `&self`（store 被 `Arc` 与 `SessionService` 共享，不能要求独占借用）。
    pub fn change_master(&self, current: &str, new: &str) -> Result<(), CredError> {
        let _write = self.write_lock.lock().expect("credential write lock poisoned");
        let previous = {
            let mut key = self.key.lock().expect("credential key poisoned");
            let VaultKey::Passphrase(master) = &*key else {
                return Err(CredError::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "credential vault is not passphrase-encrypted",
                )));
            };
            if !constant_time_eq(master.expose_secret().as_bytes(), current.as_bytes()) {
                return Err(CredError::BadPassword);
            }
            std::mem::replace(&mut *key, VaultKey::Passphrase(SecretString::from(new.to_owned())))
        };
        match self.save_locked() {
            Ok(()) => Ok(()),
            Err(e) => {
                // 恢复旧密钥状态（`previous` 内的旧口令在赋值处被丢弃并清零）。
                *self.key.lock().expect("credential key poisoned") = previous;
                Err(e)
            }
        }
    }

    /// 设置主口令（F2：机器库 → 口令库）。
    ///
    /// 顺序固定（覆盖前验证，失败不落盘）：
    /// 1. 仅机器库可调（口令库 → InvalidInput，应走 [`Self::change_master`]）；
    /// 2. 重新读取磁盘信封并 DPAPI 解密成功（环境仍可解密才允许覆盖）；
    /// 3. 磁盘文档与内存集合/绑定一致（外部替换/修改拒绝，G1-04 同款语义）；
    /// 4. 切换为口令状态并按 age 原子覆盖；写失败恢复机器状态（磁盘仍是机器库）。
    ///
    /// 新口令策略（≥12）由调用方（命令层）校验；本方法只负责一致性。
    pub fn set_master(&self, new: &str) -> Result<(), CredError> {
        let _write = self.write_lock.lock().expect("credential write lock poisoned");
        if !matches!(
            &*self.key.lock().expect("credential key poisoned"),
            VaultKey::Machine
        ) {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "credential vault is not machine-encrypted",
            )));
        }
        // 覆盖前验证：DPAPI 解密磁盘成功 + 内容与内存一致。
        let disk_doc = self.read_machine_disk_doc()?;
        self.ensure_disk_matches_memory(&disk_doc)?;
        // 切换密钥状态并按 age 落盘；失败恢复机器状态（磁盘信封未被改动）。
        let previous = {
            let mut key = self.key.lock().expect("credential key poisoned");
            std::mem::replace(
                &mut *key,
                VaultKey::Passphrase(SecretString::from(new.to_owned())),
            )
        };
        if let Err(e) = self.save_locked() {
            *self.key.lock().expect("credential key poisoned") = previous;
            return Err(e);
        }
        Ok(())
    }

    /// 移除主口令（F2：口令库 → 机器库）。
    ///
    /// 顺序固定（覆盖前验证，失败不落盘）：
    /// 1. 仅口令库可调（机器库 → InvalidInput，应走 [`Self::open_machine`]）；
    /// 2. 当前口令先与内存 master 常数时间比较（快速失败）；
    /// 3. 再以磁盘 age 解密验证（真实 KDF，不得只比较内存字符串）；
    /// 4. 磁盘文档与内存一致（G1-04 同款语义）；
    /// 5. 切换为机器状态并按 DPAPI 信封原子覆盖；写失败恢复口令状态（磁盘仍是口令库）。
    pub fn remove_master(&self, current: &str) -> Result<(), CredError> {
        let _write = self.write_lock.lock().expect("credential write lock poisoned");
        {
            let key = self.key.lock().expect("credential key poisoned");
            let VaultKey::Passphrase(master) = &*key else {
                return Err(CredError::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "credential vault is not passphrase-encrypted",
                )));
            };
            if !constant_time_eq(master.expose_secret().as_bytes(), current.as_bytes()) {
                return Err(CredError::BadPassword);
            }
        }
        // 覆盖前验证：磁盘口令解密成功 + 内容与内存一致。
        let disk_doc = self.read_passphrase_disk_doc(current)?;
        self.ensure_disk_matches_memory(&disk_doc)?;
        // 切换密钥状态并按信封落盘；失败恢复口令状态（磁盘 age 文件未被改动）。
        let previous = {
            let mut key = self.key.lock().expect("credential key poisoned");
            std::mem::replace(&mut *key, VaultKey::Machine)
        };
        if let Err(e) = self.save_locked() {
            *self.key.lock().expect("credential key poisoned") = previous;
            return Err(e);
        }
        Ok(())
    }

    /// 重新读取并 DPAPI 解密磁盘机器信封（[`Self::set_master`] 覆盖前验证）。
    fn read_machine_disk_doc(&self) -> Result<VaultDocument, CredError> {
        let bytes = std::fs::read(&self.path)?;
        let plaintext = decode_machine_envelope(&bytes)?;
        let mut doc: VaultDocument = serde_json::from_slice(&plaintext)
            .map_err(|_| CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)))?;
        doc.normalize_and_validate()?;
        Ok(doc)
    }

    /// 重新读取并用当前口令解密磁盘口令库（[`Self::remove_master`] 覆盖前验证；
    /// 真实 KDF）。
    fn read_passphrase_disk_doc(&self, password: &str) -> Result<VaultDocument, CredError> {
        let ciphertext = std::fs::read(&self.path)?;
        let plaintext = Zeroizing::new(age::decrypt(
            &age::scrypt::Identity::new(SecretString::from(password.to_owned())),
            &ciphertext,
        )
        .map_err(map_decrypt_error)?);
        let mut doc: VaultDocument = serde_json::from_slice(&plaintext)
            .map_err(|_| CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)))?;
        doc.normalize_and_validate()?;
        Ok(doc)
    }

    /// 磁盘文档与内存集合/完整绑定/`host_owned` 标记一致性（G1-04 + F-12）。
    fn ensure_disk_matches_memory(&self, disk: &VaultDocument) -> Result<(), CredError> {
        if !disk.disk_matches_memory(self) {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "credential vault on disk does not match the unlocked state; unlock again",
            )));
        }
        Ok(())
    }

    /// 将给定文档快照序列化并按当前密钥状态加密为磁盘字节（不写盘，供多文件快照事务 Phase A 预加密使用）。
    pub fn encode_document_bytes(
        &self,
        credentials: &[Credential],
        host_bindings: &HashMap<uuid::Uuid, HostBinding>,
        host_owned: &BTreeSet<uuid::Uuid>,
    ) -> Result<Vec<u8>, CredError> {
        #[derive(Serialize)]
        struct VaultDocRef<'a> {
            schema_version: u32,
            credentials: &'a [Credential],
            host_bindings: &'a HashMap<uuid::Uuid, HostBinding>,
            host_owned: &'a BTreeSet<uuid::Uuid>,
        }
        let doc_ref = VaultDocRef {
            schema_version: VAULT_SCHEMA_VERSION,
            credentials,
            host_bindings,
            host_owned,
        };
        let json = Zeroizing::new(serde_json::to_vec(&doc_ref)?);
        match &*self.key.lock().expect("credential key poisoned") {
            VaultKey::Passphrase(master) => {
                let encryptor = age::Encryptor::with_user_passphrase(master.clone());
                let mut ciphertext = Vec::with_capacity(json.len());
                let mut writer = encryptor.wrap_output(&mut ciphertext)?;
                writer.write_all(&json)?;
                writer.finish()?;
                Ok(ciphertext)
            }
            VaultKey::Machine => encode_machine_envelope(&json),
        }
    }

    /// 原子落盘成功后更新内存 schema 版本与升级备份完成标记（供多文件快照事务 Phase C 提交后使用）。
    pub fn mark_schema_current(&self) {
        self.loaded_schema_version
            .store(VAULT_SCHEMA_VERSION, Ordering::Release);
        self.upgrade_backup_done.store(true, Ordering::Release);
    }

    /// 以完整文档快照覆盖内存集合、绑定与 `host_owned` 标记（保存失败的回滚入口；不落盘）。
    ///
    /// 允许惰性记录（凭证不存在）与 missing 标记（只有标记无绑定）；
    /// 拒绝重复凭证 id、重复 owner（含惰性记录）、`Confirmed` 无目标、`LegacyUnconfirmed` 有目标与非法目标。
    /// 校验通过后执行 `host_owned ∪ host_bindings.keys()` 归一再原子写入内存；校验失败不改变内存。
    pub fn restore_document(
        &self,
        credentials: Vec<Credential>,
        host_bindings: HashMap<uuid::Uuid, HostBinding>,
        host_owned: BTreeSet<uuid::Uuid>,
    ) -> Result<(), CredError> {
        let mut doc = VaultDocument {
            schema_version: VAULT_SCHEMA_VERSION,
            credentials,
            host_bindings,
            host_owned,
        };
        doc.normalize_and_validate()?;
        // 锁序固定：vault → host_bindings → host_owned。
        let mut vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut owned = self
            .host_owned
            .lock()
            .expect("credential host owned poisoned");
        *vault = doc.credentials;
        *bindings = doc.host_bindings;
        *owned = doc.host_owned;
        Ok(())
    }
}

/// 口令比较（避免长度不同时的短路差异；比较内容仍为内存字符串）。
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod backup_abort_tests {
    use super::*;

    /// C13 补充（真实 `save_locked` 路径）：v1 备份写入失败时中止保存、
    /// 清理半截 `.bak-sec1-*`、保留原 v1 字节，且 `loaded_schema_version == 1`、
    /// `upgrade_pending == true`、`upgrade_backup_done == false`。
    #[test]
    fn save_locked_aborts_and_keeps_v1_state_when_backup_write_fails() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-save-backup-abort-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        let path = dir.join("vault.json");
        let master = "test-master-passphrase";
        let v1_json = br#"{"schema_version":1,"credentials":[]}"#;
        let encryptor =
            age::Encryptor::with_user_passphrase(SecretString::from(master.to_owned()));
        let mut v1_bytes = Vec::new();
        let mut writer = encryptor.wrap_output(&mut v1_bytes).expect("wrap");
        writer.write_all(v1_json).expect("write");
        writer.finish().expect("finish");
        std::fs::write(&path, &v1_bytes).expect("seed v1");

        let store = CredentialStore::open(&path, master).expect("open v1");
        assert_eq!(store.loaded_schema_version(), 1);
        assert!(store.upgrade_pending());
        assert!(!store.upgrade_backup_done.load(Ordering::Acquire));

        let err = {
            let _write = store.write_lock.lock().expect("write lock");
            store
                .save_locked_with_backup(|file, _bytes| {
                    file.write_all(b"partial-backup")?;
                    Err(std::io::Error::other("simulated disk full"))
                })
                .expect_err("save must abort on backup failure")
        };
        assert!(matches!(err, CredError::Io(_)), "got {err:?}");
        assert_eq!(
            std::fs::read(&path).expect("read v1"),
            v1_bytes,
            "v1 file bytes must remain unchanged"
        );
        assert_eq!(store.loaded_schema_version(), 1);
        assert!(store.upgrade_pending());
        assert!(!store.upgrade_backup_done.load(Ordering::Acquire));
        let leftover: Vec<_> = std::fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".bak-sec1-"))
            .collect();
        assert!(leftover.is_empty(), "partial backup must be cleaned up: {leftover:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// M3a C3 补充（真实 `save_locked` 路径）：v2 备份写入失败时中止保存、
    /// 清理半截 `.bak-totp-*`、保留原 v2 字节，且 `loaded_schema_version == 2`、
    /// `upgrade_pending == true`、`upgrade_backup_done == false`。
    #[test]
    fn save_locked_aborts_and_keeps_v2_state_when_backup_write_fails() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-save-v2-backup-abort-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        let path = dir.join("vault.json");
        let master = "test-master-passphrase";
        let v2_json = br#"{"schema_version":2,"credentials":[]}"#;
        let encryptor =
            age::Encryptor::with_user_passphrase(SecretString::from(master.to_owned()));
        let mut v2_bytes = Vec::new();
        let mut writer = encryptor.wrap_output(&mut v2_bytes).expect("wrap");
        writer.write_all(v2_json).expect("write");
        writer.finish().expect("finish");
        std::fs::write(&path, &v2_bytes).expect("seed v2");

        let store = CredentialStore::open(&path, master).expect("open v2");
        assert_eq!(store.loaded_schema_version(), 2);
        assert!(store.upgrade_pending());
        assert!(!store.upgrade_backup_done.load(Ordering::Acquire));

        let err = {
            let _write = store.write_lock.lock().expect("write lock");
            store
                .save_locked_with_backup(|file, _bytes| {
                    file.write_all(b"partial-totp-backup")?;
                    Err(std::io::Error::other("simulated disk full"))
                })
                .expect_err("save must abort on backup failure")
        };
        assert!(matches!(err, CredError::Io(_)), "got {err:?}");
        assert_eq!(
            std::fs::read(&path).expect("read v2"),
            v2_bytes,
            "v2 file bytes must remain unchanged"
        );
        assert_eq!(store.loaded_schema_version(), 2);
        assert!(store.upgrade_pending());
        assert!(!store.upgrade_backup_done.load(Ordering::Acquire));
        let leftover: Vec<_> = std::fs::read_dir(&dir)
            .expect("read dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".bak-totp-"))
            .collect();
        assert!(leftover.is_empty(), "partial backup must be cleaned up: {leftover:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn host_owned_unconfirmed_add_and_replace_enforce_legacy_and_owner_uniqueness() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "tktermial-ho-unconfirmed-{}-{nanos}.json",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let store = CredentialStore::create(&path, "test-master-passphrase").expect("create");
        let owner1 = uuid::Uuid::new_v4();
        let owner2 = uuid::Uuid::new_v4();
        let cred1_id = uuid::Uuid::new_v4();
        let cred2_id = uuid::Uuid::new_v4();

        let cred1 = Credential {
            id: cred1_id,
            name: String::from("h1"),
            kind: CredentialKind::Password {
                secret: Zeroizing::new(b"pw1".to_vec()),
            },
            totp: None,
        };
        assert_eq!(
            store.add_host_owned_unconfirmed(cred1.clone(), owner1).expect("add ok"),
            cred1_id
        );
        let b = store.binding_of(cred1_id).expect("binding present");
        assert_eq!(b.owner_bookmark_id, owner1);
        assert_eq!(b.state, HostBindingState::LegacyUnconfirmed);
        assert_eq!(b.target, None);
        assert_eq!(b.confirmed_at_unix_ms, None);
        assert!(store.is_host_owned(cred1_id));

        // 重复 id / 重复 owner 均拒绝。
        assert!(store.add_host_owned_unconfirmed(cred1.clone(), owner2).is_err());
        let cred2 = Credential {
            id: cred2_id,
            name: String::from("h2"),
            kind: CredentialKind::Password {
                secret: Zeroizing::new(b"pw2".to_vec()),
            },
            totp: None,
        };
        assert!(store.add_host_owned_unconfirmed(cred2.clone(), owner1).is_err());

        // replace 绑定至不同 owner 或抢占其他凭证 owner 均拒绝。
        assert!(store.replace_host_owned_unconfirmed(cred1.clone(), owner2).is_err());
        assert!(store.replace_host_owned_unconfirmed(cred2, owner1).is_err());

        // replace 同 owner 更新内容且保持 LegacyUnconfirmed + host_owned。
        let cred1_updated = Credential {
            id: cred1_id,
            name: String::from("h1-new"),
            kind: CredentialKind::Password {
                secret: Zeroizing::new(b"pw1-new".to_vec()),
            },
            totp: None,
        };
        store
            .replace_host_owned_unconfirmed(cred1_updated, owner1)
            .expect("replace ok");
        let b2 = store.binding_of(cred1_id).expect("binding kept");
        assert_eq!(b2.state, HostBindingState::LegacyUnconfirmed);
        assert_eq!(b2.target, None);
        assert!(store.is_host_owned(cred1_id));

        // 非法 TOTP 拒收且不改动内存。
        let bad_totp = Credential {
            id: uuid::Uuid::new_v4(),
            name: String::from("bad"),
            kind: CredentialKind::Password {
                secret: Zeroizing::new(b"pw".to_vec()),
            },
            totp: Some(TotpConfig {
                secret: Zeroizing::new(vec![1u8; 4]),
                issuer: None,
                account: None,
                algorithm: crate::totp::TotpAlgorithm::Sha1,
                digits: 6,
                period: 30,
            }),
        };
        assert!(store.add_host_owned_unconfirmed(bad_totp.clone(), owner2).is_err());
        assert!(store.secret(bad_totp.id).is_err());

        let _ = std::fs::remove_file(&path);
    }
}
