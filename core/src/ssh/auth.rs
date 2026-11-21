//! SSH 认证材料：[`SshAuth`] 定义、russh 密钥加载与认证执行。

use std::fmt;
use std::sync::Arc;

use russh::client::Handle;
use russh::keys::{decode_secret_key, HashAlg, PrivateKey, PrivateKeyWithHashAlg};
use zeroize::Zeroizing;

use super::{SshError, SessionHandler};

/// SSH 认证方式；秘密字段以 [`Zeroizing`] 包裹，丢弃时清零。
#[derive(Clone)]
pub enum SshAuth {
    /// 口令认证。
    Password(Zeroizing<String>),
    /// 密钥认证（OpenSSH PEM），可附带密钥口令。
    Key {
        pem: Zeroizing<Vec<u8>>,
        passphrase: Option<Zeroizing<String>>,
    },
}

impl fmt::Debug for SshAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 秘密永不回显：调试输出只呈现类型与密钥是否带口令。
        match self {
            Self::Password(_) => f.write_str("SshAuth::Password(<redacted>)"),
            Self::Key { passphrase, .. } => f
                .debug_struct("SshAuth::Key")
                .field("pem", &"<redacted>")
                .field("passphrase", &passphrase.is_some())
                .finish(),
        }
    }
}

/// 字节序列转 UTF-8 字符串；失败 → [`SshError::Credential`]。
pub(super) fn utf8_string(bytes: &[u8], label: &str) -> Result<String, SshError> {
    std::str::from_utf8(bytes)
        .map(str::to_owned)
        .map_err(|e| SshError::Credential(format!("{label} is not valid utf-8: {e}")))
}

/// 加载 OpenSSH 私钥 PEM；`passphrase` 用于解密带口令保护的密钥。
/// PEM 非 UTF-8、格式无效或口令错误 → [`SshError::Credential`]。
pub fn load_key(pem: &[u8], passphrase: Option<&str>) -> Result<PrivateKey, SshError> {
    let text = utf8_string(pem, "key pem")?;
    decode_secret_key(&text, passphrase)
        .map_err(|e| SshError::Credential(format!("invalid ssh key: {e}")))
}

/// 在已连接的会话上执行认证；服务器拒绝 → [`SshError::Auth`]。
pub(super) async fn authenticate(
    handle: &mut Handle<SessionHandler>,
    username: &str,
    auth: &SshAuth,
) -> Result<(), SshError> {
    match auth {
        SshAuth::Password(password) => {
            let result = handle
                .authenticate_password(username, password.as_str())
                .await?;
            if !result.success() {
                return Err(SshError::Auth);
            }
        }
        SshAuth::Key { pem, passphrase } => {
            let key = load_key(pem, passphrase.as_deref().map(String::as_str))?;
            // RSA 需要显式签名哈希（SHA-256，避免 SHA-1 旧签名）；其余算法忽略该值。
            let key = PrivateKeyWithHashAlg::new(Arc::new(key), Some(HashAlg::Sha256));
            let result = handle.authenticate_publickey(username, key).await?;
            if !result.success() {
                return Err(SshError::Auth);
            }
        }
    }
    Ok(())
}
