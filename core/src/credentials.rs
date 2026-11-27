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
//!   无法解密（[`CredError::MachineKeyUnavailable`]）。内部 `VaultDoc`（含
//!   schema_version=1 契约）与口令库完全一致，仅外层信封不同。
//! - 集合语义：`add` 按调用方给定 id 追加并返回该 id；`delete` 对不存在的 id 为无操作
//!   并返回 `false`（实际删除返回 `true`；与 store 层语义一致）；`secret` 对不存在的 id 返回 [`CredError::Io`]
//!   （`ErrorKind::NotFound`，如书签引用了已删除的凭证）；`update` 对不存在的 id
//!   同样返回 NotFound。
//! - 更新语义（S1 凭证更新面）：`kind=None` 保留原秘密；同类型密钥以空/
//!   空白 PEM 表示保留原私钥，`passphrase=None` 表示保留原密钥口令；
//!   `clear_key_passphrase` 优先于新口令并将密钥口令置空；跨类型切换必须携带
//!   非空新秘密（空材料返回 `InvalidInput`，内存集合不变）。
//! - 归属语义（H2 host-owned secret）：`host_bindings` 记录
//!   credential_id → owner_bookmark_id；有绑定即 host-owned（随主机管理，
//!   凭证明文仍只在本库加密保存，不进入书签）。同一 owner 至多绑定一条凭证；
//!   旧库缺该字段默认空（全部 shared），不自动迁移。绑定属于凭证库文档，
//!   `save` 与凭证集合一并原子落盘。

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use age::secrecy::{ExposeSecret, SecretString};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

/// 当前凭证库文档格式版本；读到更高版本即拒绝（避免旧客户端静默丢字段）。
const VAULT_SCHEMA_VERSION: u32 = 1;

/// 机器信封 JSON 解析失败的固定短语（T2-M2）：serde 错误文本会回显文件中的
/// 字段名（构造文件可借错误信息向日志/UI 注入内容），故解析失败一律以此
/// 固定短语进入 [`CredError::Corrupt`]，不回显任何文件内容。
pub const ENVELOPE_PARSE_FAILED: &str = "vault envelope parse failed";

/// 解密后载荷 JSON 解析失败的固定短语：明文同样源自文件内容，解析失败的
/// serde 文本（未知字段名/位置）不得回显，一律以此固定短语进入
/// [`CredError::Corrupt`]。
pub const PAYLOAD_PARSE_FAILED: &str = "vault payload parse failed";

fn default_schema_version() -> u32 {
    VAULT_SCHEMA_VERSION
}

/// 单条凭证：名称与认证材料。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Credential {
    pub id: uuid::Uuid,
    pub name: String,
    pub kind: CredentialKind,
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

/// `Zeroizing<Vec<u8>>` 的 JSON 编解码（字节数组形态）。
mod serde_zeroing_bytes {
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

/// 整库 JSON 文档（加密前的明文形态）；具名字段便于后续扩展。
///
/// `deny_unknown_fields`：v1 契约之外出现未知字段即拒绝（旧客户端不得静默
/// 读入并丢弃未知字段，迁移也不得把它们静默抹掉）。
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct VaultDoc {
    /// 文档格式版本；旧文档缺字段按 1 处理，保存时写 1。
    #[serde(default = "default_schema_version")]
    schema_version: u32,
    #[serde(default)]
    credentials: Vec<Credential>,
    /// host-owned 绑定：credential_id → owner_bookmark_id。旧库无此字段时
    /// 默认空（全部凭证按 shared 处理），读取即可兼容、无需重写。
    #[serde(default)]
    host_bindings: HashMap<uuid::Uuid, uuid::Uuid>,
}

/// 版本校验：仅接受 1..=当前版本（缺字段已由 serde 默认 1）；
/// 0 与 >1 均拒绝为损坏库（message 含版本说明，供命令层映射）。
fn ensure_supported_schema_version(version: u32) -> Result<(), CredError> {
    if !(1..=VAULT_SCHEMA_VERSION).contains(&version) {
        return Err(unsupported_version(version));
    }
    Ok(())
}

/// 读到不支持的文档版本：拒绝为损坏库。
fn unsupported_version(version: u32) -> CredError {
    CredError::Corrupt(format!("unsupported vault version {version}"))
}

// —— 机器绑定加密（F2 免主口令）：DPAPI 信封 ——

/// 机器库 JSON 信封的格式标识（磁盘契约；发布后不可更改）。
const MACHINE_ENVELOPE_FORMAT: &str = "tktermial-vault";
/// 机器库信封版本：口令库内部 VaultDoc 仍是 schema_version=1，信封自身为 2；
/// 读到更高版本（≥3）拒绝为损坏库（不支持降级使用，见设计 D5）。
const MACHINE_ENVELOPE_SCHEMA_VERSION: u32 = 2;
/// 机器库密钥来源标识；唯一取值（DPAPI CurrentUser）。
const MACHINE_ENVELOPE_KEY_SOURCE: &str = "dpapi";

/// 机器绑定加密库的磁盘信封（JSON；首字节 `{`，凭此与 age 口令库嗅探区分）。
///
/// `blob = base64(CryptProtectData(VaultDoc JSON, 应用熵))`：信封内只有 DPAPI
/// 密文，不含明文秘密。`deny_unknown_fields` 与 `VaultDoc` 同款严格契约。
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

    /// 应用熵 blob（`pbData` 指向常量数据，DPAPI 只读）。
    fn entropy_blob() -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB {
            cbData: APP_ENTROPY.len() as u32,
            pbData: APP_ENTROPY.as_ptr() as *mut u8,
        }
    }

    /// DPAPI 保护（CurrentUser）：返回密文副本；DPAPI 输出缓冲按字节清零后释放。
    pub(super) fn protect(plaintext: &[u8]) -> Result<Vec<u8>, CredError> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: plaintext.len() as u32,
            pbData: plaintext.as_ptr() as *mut u8,
        };
        let entropy = entropy_blob();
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

    /// DPAPI 解密（CurrentUser + 应用熵）：明文副本以 [`Zeroizing`] 包裹；
    /// DPAPI 输出缓冲按字节清零后释放。
    pub(super) fn unprotect(blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, CredError> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: blob.len() as u32,
            pbData: blob.as_ptr() as *mut u8,
        };
        let entropy = entropy_blob();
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
}

/// 非 Windows 目标：机器库创建/解锁/保存一律返回明确错误（无 DPAPI）。
#[cfg(not(windows))]
mod dpapi {
    use super::CredError;
    use zeroize::Zeroizing;

    const UNSUPPORTED: &str = "machine-bound encryption requires Windows DPAPI";

    pub(super) fn protect(_plaintext: &[u8]) -> Result<Vec<u8>, CredError> {
        Err(CredError::MachineKeyUnavailable(UNSUPPORTED.to_owned()))
    }

    pub(super) fn unprotect(_blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, CredError> {
        Err(CredError::MachineKeyUnavailable(UNSUPPORTED.to_owned()))
    }
}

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
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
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
    /// 凭证集合；`&self` 方法经 `Mutex` 获得内部可变性，Tauri 命令层可跨线程共享。
    vault: Mutex<Vec<Credential>>,
    /// host-owned 绑定（credential_id → owner_bookmark_id）。锁序固定为
    /// `vault` → `host_bindings`：需要两把锁的方法一律先取 `vault`。
    host_bindings: Mutex<HashMap<uuid::Uuid, uuid::Uuid>>,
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
        let store = Self::from_decrypted(path, master, Vec::new(), HashMap::new());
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
        let store = Self::from_decrypted_machine(path, Vec::new(), HashMap::new());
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

    /// 共用解析尾段：JSON 解析 + 文档版本校验 + 按给定密钥状态构造 store。
    fn parse_vault_doc(path: &Path, plaintext: &[u8], key: VaultKey) -> Result<Self, CredError> {
        // 载荷解析失败 → 固定短语（明文源自文件内容，serde 文本会回显未知字段名）。
        let VaultDoc {
            schema_version,
            credentials,
            host_bindings,
        } = serde_json::from_slice(plaintext)
            .map_err(|_| CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)))?;
        ensure_supported_schema_version(schema_version)?;
        Ok(Self {
            path: path.to_path_buf(),
            key: Mutex::new(key),
            write_lock: Mutex::new(()),
            vault: Mutex::new(credentials),
            host_bindings: Mutex::new(host_bindings),
        })
    }

    /// 由已解密文档直接构造 store（迁移路径）：不读盘、不重新做 KDF。
    /// 版本校验由调用方在解密后完成。
    pub fn from_decrypted(
        path: &Path,
        master: &str,
        credentials: Vec<Credential>,
        host_bindings: HashMap<uuid::Uuid, uuid::Uuid>,
    ) -> Self {
        Self {
            path: path.to_path_buf(),
            key: Mutex::new(VaultKey::Passphrase(SecretString::from(master.to_owned()))),
            write_lock: Mutex::new(()),
            vault: Mutex::new(credentials),
            host_bindings: Mutex::new(host_bindings),
        }
    }

    /// 由已解密文档直接构造**机器绑定** store（重建按机器格式创建的入口）：
    /// 不读盘；首次 [`Self::save`] 以 DPAPI 信封落盘（非 Windows 平台 save
    /// 返回 [`CredError::MachineKeyUnavailable`]）。
    pub fn from_decrypted_machine(
        path: &Path,
        credentials: Vec<Credential>,
        host_bindings: HashMap<uuid::Uuid, uuid::Uuid>,
    ) -> Self {
        Self {
            path: path.to_path_buf(),
            key: Mutex::new(VaultKey::Machine),
            write_lock: Mutex::new(()),
            vault: Mutex::new(credentials),
            host_bindings: Mutex::new(host_bindings),
        }
    }

    /// 当前库是否为机器绑定（无主口令）形态（命令层状态门禁/status 用）。
    pub fn is_machine_bound(&self) -> bool {
        matches!(
            &*self.key.lock().expect("credential key poisoned"),
            VaultKey::Machine
        )
    }

    /// 追加共享凭证，返回其 id。
    pub fn add(&self, c: Credential) -> Result<uuid::Uuid, CredError> {
        let id = c.id;
        self.vault.lock().expect("credential vault poisoned").push(c);
        Ok(id)
    }

    /// 追加 host-owned 凭证并绑定 owner，返回其 id。
    ///
    /// owner 已被其他凭证占用时拒绝且不改变集合；同一凭证 id 已有绑定时
    /// 拒绝（宿主凭证在创建时即为新 id）。与 `add` 一致，不自动落盘。
    pub fn add_host_owned(
        &self,
        c: Credential,
        owner: uuid::Uuid,
    ) -> Result<uuid::Uuid, CredError> {
        let id = c.id;
        let mut vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        if bindings.contains_key(&id) {
            return Err(credential_already_host_owned(id));
        }
        if bindings.values().any(|bound| *bound == owner) {
            return Err(host_owner_taken());
        }
        bindings.insert(id, owner);
        vault.push(c);
        Ok(id)
    }

    /// 凭证的 owner 主机（host-owned）；shared/未知 id 返回 None。
    pub fn owner_of(&self, id: uuid::Uuid) -> Option<uuid::Uuid> {
        self.host_bindings
            .lock()
            .expect("credential host bindings poisoned")
            .get(&id)
            .copied()
    }

    /// 凭证是否 host-owned。
    pub fn is_host_owned(&self, id: uuid::Uuid) -> bool {
        self.owner_of(id).is_some()
    }

    /// owner 主机对应的凭证 id（同一 owner 至多一条）。
    pub fn credential_for_owner(&self, owner: uuid::Uuid) -> Option<uuid::Uuid> {
        self.host_bindings
            .lock()
            .expect("credential host bindings poisoned")
            .iter()
            .find(|(_, bound)| **bound == owner)
            .map(|(id, _)| *id)
    }

    /// 全部绑定的快照（命令层生成 summary 用；不含秘密）。
    pub fn bindings_snapshot(&self) -> HashMap<uuid::Uuid, uuid::Uuid> {
        self.host_bindings
            .lock()
            .expect("credential host bindings poisoned")
            .clone()
    }

    /// 把既有共享凭证转为 host-owned：只加绑定，不复制秘密、不改 id。
    ///
    /// - 凭证不存在 → NotFound；
    /// - 已绑定同一 owner → 幂等成功；
    /// - 已绑定其他 owner → 拒绝；
    /// - owner 已被其他凭证占用 → 拒绝。
    pub fn convert_to_host(&self, id: uuid::Uuid, owner: uuid::Uuid) -> Result<(), CredError> {
        let vault = self.vault.lock().expect("credential vault poisoned");
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        if !vault.iter().any(|c| c.id == id) {
            return Err(credential_not_found(id));
        }
        match bindings.get(&id) {
            Some(existing) if *existing == owner => return Ok(()),
            Some(_) => return Err(credential_already_host_owned(id)),
            None => {}
        }
        if bindings.values().any(|bound| *bound == owner) {
            return Err(host_owner_taken());
        }
        bindings.insert(id, owner);
        Ok(())
    }

    /// 直接写入绑定（命令层保存失败后的回滚入口）；不自动落盘。
    ///
    /// 凭证必须存在；owner 不得被其他凭证占用；凭证已有其他 owner 时拒绝。
    pub fn bind_owner(&self, id: uuid::Uuid, owner: uuid::Uuid) -> Result<(), CredError> {
        let vault = self.vault.lock().expect("credential vault poisoned");
        if !vault.iter().any(|c| c.id == id) {
            return Err(credential_not_found(id));
        }
        let mut bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        match bindings.get(&id) {
            Some(existing) if *existing == owner => return Ok(()),
            Some(_) => return Err(credential_already_host_owned(id)),
            None => {}
        }
        if bindings.values().any(|bound| *bound == owner) {
            return Err(host_owner_taken());
        }
        bindings.insert(id, owner);
        Ok(())
    }

    /// 移除绑定（命令层回滚入口）；返回原 owner。不自动落盘。
    pub fn unbind(&self, id: uuid::Uuid) -> Option<uuid::Uuid> {
        self.host_bindings
            .lock()
            .expect("credential host bindings poisoned")
            .remove(&id)
    }

    /// 按 id 取回认证材料（含秘密）的克隆；id 不存在时返回 `CredError::Io`（NotFound）。
    pub fn secret(&self, id: uuid::Uuid) -> Result<CredentialKind, CredError> {
        let vault = self.vault.lock().expect("credential vault poisoned");
        vault.iter().find(|c| c.id == id).map(|c| c.kind.clone()).ok_or_else(|| {
            CredError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("credential not found: {id}"),
            ))
        })
    }

    /// 全量凭证（含秘密）克隆——命令层凭证索引（credentials_list）数据源。
    /// Round 4 解锁性能：解锁路径只在 `open` 做一次 scrypt 推导，内存集合
    /// 由此取得，**不再整库重读盘/重解密**（T6 只消费 `secret`，不受影响）。
    pub fn all(&self) -> Vec<Credential> {
        self.vault.lock().expect("credential vault poisoned").clone()
    }

    /// 按 id 删除凭证并移除其 host-owned 绑定；id 不存在时为无操作
    /// （与 store 层语义一致）。返回是否实际删除了一条凭证
    /// （S2：删除结果需区分“已删除”与“本就不存在”）。
    pub fn delete(&self, id: uuid::Uuid) -> Result<bool, CredError> {
        let mut vault = self.vault.lock().expect("credential vault poisoned");
        let removed = vault.iter().any(|c| c.id == id);
        vault.retain(|c| c.id != id);
        self.host_bindings
            .lock()
            .expect("credential host bindings poisoned")
            .remove(&id);
        Ok(removed)
    }

    /// 按 id 更新凭证：名称总是替换；材料按 `kind`/`clear_key_passphrase` 合并。
    ///
    /// - `kind=None`：保留原秘密（`clear_key_passphrase` 仅对密钥生效）。
    /// - 同类型口令：`Some(Password)` 直接替换口令秘密。
    /// - 同类型密钥：空 PEM 表示保留原私钥；`passphrase=None` 表示保留原口令；
    ///   `clear_key_passphrase=true` 优先，把密钥口令置空。
    /// - 跨类型（口令 ↔ 密钥）：必须携带非空新秘密，否则拒绝且不改变内存集合。
    ///
    /// 与 `add`/`delete` 一致，本方法只改内存集合；落盘由调用方 `save` 完成。
    pub fn update(
        &self,
        id: uuid::Uuid,
        name: String,
        kind: Option<CredentialKind>,
        clear_key_passphrase: bool,
    ) -> Result<(), CredError> {
        let mut vault = self.vault.lock().expect("credential vault poisoned");
        let position = vault.iter().position(|c| c.id == id).ok_or_else(|| {
            CredError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("credential not found: {id}"),
            ))
        })?;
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
        vault[position].name = name;
        vault[position].kind = next_kind;
        Ok(())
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
        let (credentials, host_bindings) = {
            // 锁序固定：vault → host_bindings。
            let vault = self.vault.lock().expect("credential vault poisoned");
            let bindings = self
                .host_bindings
                .lock()
                .expect("credential host bindings poisoned");
            (vault.clone(), bindings.clone())
        };
        let doc = VaultDoc {
            schema_version: VAULT_SCHEMA_VERSION,
            credentials,
            host_bindings,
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
    fn read_machine_disk_doc(&self) -> Result<VaultDoc, CredError> {
        let bytes = std::fs::read(&self.path)?;
        let plaintext = decode_machine_envelope(&bytes)?;
        let doc: VaultDoc = serde_json::from_slice(&plaintext)
            .map_err(|_| CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)))?;
        ensure_supported_schema_version(doc.schema_version)?;
        Ok(doc)
    }

    /// 重新读取并用当前口令解密磁盘口令库（[`Self::remove_master`] 覆盖前验证；
    /// 真实 KDF）。
    fn read_passphrase_disk_doc(&self, password: &str) -> Result<VaultDoc, CredError> {
        let ciphertext = std::fs::read(&self.path)?;
        let plaintext = Zeroizing::new(age::decrypt(
            &age::scrypt::Identity::new(SecretString::from(password.to_owned())),
            &ciphertext,
        )
        .map_err(map_decrypt_error)?);
        let doc: VaultDoc = serde_json::from_slice(&plaintext)
            .map_err(|_| CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)))?;
        ensure_supported_schema_version(doc.schema_version)?;
        Ok(doc)
    }

    /// 磁盘文档与内存集合/绑定一致性（G1-04 同款语义，转换覆盖前必须一致）：
    /// 凭证按 id 排序后序列化逐字节比较（不得只比数量）；绑定按
    /// `(credential_id, owner)` 排序比较；序列化失败按不一致处理（fail closed）。
    fn ensure_disk_matches_memory(&self, disk: &VaultDoc) -> Result<(), CredError> {
        let vault = self.vault.lock().expect("credential vault poisoned");
        let bindings = self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned");
        let mut disk_credentials: Vec<&Credential> = disk.credentials.iter().collect();
        let mut memory_credentials: Vec<&Credential> = vault.iter().collect();
        disk_credentials.sort_by_key(|credential| credential.id);
        memory_credentials.sort_by_key(|credential| credential.id);
        let mut disk_bindings: Vec<(uuid::Uuid, uuid::Uuid)> = disk
            .host_bindings
            .iter()
            .map(|(credential_id, owner)| (*credential_id, *owner))
            .collect();
        let mut memory_bindings: Vec<(uuid::Uuid, uuid::Uuid)> = bindings
            .iter()
            .map(|(credential_id, owner)| (*credential_id, *owner))
            .collect();
        disk_bindings.sort_unstable();
        memory_bindings.sort_unstable();
        let matches = disk_bindings == memory_bindings
            && match (
                serde_json::to_vec(&disk_credentials),
                serde_json::to_vec(&memory_credentials),
            ) {
                (Ok(disk), Ok(memory)) => disk == memory,
                _ => false,
            };
        if !matches {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "credential vault on disk does not match the unlocked state; unlock again",
            )));
        }
        Ok(())
    }

    /// 以完整文档快照覆盖内存集合与绑定（保存失败的回滚入口；不落盘）。
    ///
    /// 快照必须自洽：凭证 id 不得重复，绑定只能指向存在的凭证，且 owner 唯一；
    /// 否则拒绝且不改变内存（fail closed，避免把半恢复状态当作成功）。
    pub fn restore_document(
        &self,
        credentials: Vec<Credential>,
        host_bindings: HashMap<uuid::Uuid, uuid::Uuid>,
    ) -> Result<(), CredError> {
        let mut present = HashSet::with_capacity(credentials.len());
        for credential in &credentials {
            if !present.insert(credential.id) {
                return Err(CredError::Corrupt(format!(
                    "snapshot has duplicate credential id {}",
                    credential.id
                )));
            }
        }
        let mut owners = HashSet::new();
        for (credential_id, owner) in &host_bindings {
            if !present.contains(credential_id) {
                return Err(CredError::Corrupt(
                    "snapshot binding references unknown credential".into(),
                ));
            }
            if !owners.insert(*owner) {
                return Err(CredError::Corrupt(
                    "snapshot has duplicate host owners".into(),
                ));
            }
        }
        *self.vault.lock().expect("credential vault poisoned") = credentials;
        *self
            .host_bindings
            .lock()
            .expect("credential host bindings poisoned") = host_bindings;
        Ok(())
    }
}

/// 口令比较（避免长度不同时的短路差异；比较内容仍为内存字符串）。
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}
