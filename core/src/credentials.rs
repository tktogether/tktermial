//! 凭证加密库：age 口令加密整库 JSON，磁盘永不出现明文秘密。
//!
//! - 落盘格式：整库凭证 serde_json 序列化后，经 [`age::Encryptor::with_user_passphrase`]
//!   口令加密整体写入；文件中只有 age 密文与 age 头部（盐/参数），不含任何秘密明文。
//!   落盘与 store 层一致采用原子写（同目录临时文件 + 刷盘 + rename 覆盖）。
//! - 内存秘密：凭证秘密字段为 [`Zeroizing`]（丢弃时清零）；主口令为 age 重导出的
//!   `SecretString`（丢弃时清零）；加密前的 JSON 明文缓冲同样以 [`Zeroizing`] 包裹。
//! - 错误语义：`open` 时口令错误 → [`CredError::BadPassword`]；文件损坏/截断/格式无效
//!   → [`CredError::Corrupt`]；文件读写失败 → [`CredError::Io`]。
//! - 集合语义：`add` 按调用方给定 id 追加并返回该 id；`delete` 对不存在的 id 为无操作
//!   并返回 `false`（实际删除返回 `true`；与 store 层语义一致）；`secret` 对不存在的 id 返回 [`CredError::Io`]
//!   （`ErrorKind::NotFound`，如书签引用了已删除的凭证）；`update` 对不存在的 id
//!   同样返回 NotFound。
//! - 更新语义（S1 凭证更新面）：`kind=None` 保留原秘密；同类型密钥以空/
//!   空白 PEM 表示保留原私钥，`passphrase=None` 表示保留原密钥口令；
//!   `clear_key_passphrase` 优先于新口令并将密钥口令置空；跨类型切换必须携带
//!   非空新秘密（空材料返回 `InvalidInput`，内存集合不变）。

use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use age::secrecy::SecretString;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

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
#[derive(Default, Serialize, Deserialize)]
struct VaultDoc {
    #[serde(default)]
    credentials: Vec<Credential>,
}

/// 进程内自增序号，保证同一次调用使用独占的临时文件名。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 原子写入：先写同目录临时文件并刷盘，再 rename 覆盖目标文件
/// （同目录保证同一卷，rename 在 Windows 上亦可覆盖既有文件）。
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let file_name = path.file_name().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "vault path has no file name")
    })?;
    let tmp = path.with_file_name(format!(
        "{}.{}.tmp",
        file_name.to_string_lossy(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// 口令加密的凭证库。秘密仅在内存存在，落盘永远是 age 密文。
pub struct CredentialStore {
    /// 凭证库文件路径。
    path: PathBuf,
    /// 主口令；`SecretString` 丢弃时清零。
    master: SecretString,
    /// 凭证集合；`&self` 方法经 `Mutex` 获得内部可变性，Tauri 命令层可跨线程共享。
    vault: Mutex<Vec<Credential>>,
}

impl CredentialStore {
    /// 在 `path` 创建新的空凭证库并立即落盘；文件已存在时拒绝（避免静默覆盖既有凭证库）。
    pub fn create(path: &Path, master: &str) -> Result<Self, CredError> {
        if path.exists() {
            return Err(CredError::Io(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                format!("credential vault already exists: {}", path.display()),
            )));
        }
        let store = Self {
            path: path.to_path_buf(),
            master: SecretString::from(master.to_owned()),
            vault: Mutex::new(Vec::new()),
        };
        store.save()?;
        Ok(store)
    }

    /// 打开既有凭证库：读盘 → age 口令解密 → JSON 解析。
    pub fn open(path: &Path, master: &str) -> Result<Self, CredError> {
        let ciphertext = std::fs::read(path)?;
        let plaintext = Zeroizing::new(age::decrypt(
            &age::scrypt::Identity::new(SecretString::from(master.to_owned())),
            &ciphertext,
        )
        .map_err(map_decrypt_error)?);
        let doc: VaultDoc = serde_json::from_slice(&plaintext)?;
        Ok(Self {
            path: path.to_path_buf(),
            master: SecretString::from(master.to_owned()),
            vault: Mutex::new(doc.credentials),
        })
    }

    /// 追加凭证，返回其 id。
    pub fn add(&self, c: Credential) -> Result<uuid::Uuid, CredError> {
        let id = c.id;
        self.vault.lock().expect("credential vault poisoned").push(c);
        Ok(id)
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

    /// 按 id 删除凭证；id 不存在时为无操作（与 store 层语义一致）。
    /// 返回是否实际删除了一条凭证（S2：删除结果需区分“已删除”与“本就不存在”）。
    pub fn delete(&self, id: uuid::Uuid) -> Result<bool, CredError> {
        let mut vault = self.vault.lock().expect("credential vault poisoned");
        let removed = vault.iter().any(|c| c.id == id);
        vault.retain(|c| c.id != id);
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

    /// 把当前凭证集合整体 JSON 序列化 → age 口令加密 → 原子落盘。
    pub fn save(&self) -> Result<(), CredError> {
        let vault = self.vault.lock().expect("credential vault poisoned");
        let doc = VaultDoc {
            credentials: vault.clone(),
        };
        drop(vault);
        // JSON 明文缓冲丢弃时清零；密文无需清零。
        let json = Zeroizing::new(serde_json::to_vec(&doc)?);
        drop(doc);
        let encryptor = age::Encryptor::with_user_passphrase(self.master.clone());
        let mut ciphertext = Vec::with_capacity(json.len());
        let mut writer = encryptor.wrap_output(&mut ciphertext)?;
        writer.write_all(&json)?;
        writer.finish()?;
        write_atomic(&self.path, &ciphertext)?;
        Ok(())
    }
}
