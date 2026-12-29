//! 纯本地副本配置与凭据存储（`sync_replicas.json` schema v1）。
//!
//! 安全纪律：
//! - 永久排除于同步、`.tksnap` 与主机导入导出之外；
//! - 凭据经 DPAPI 独立域熵 `b"TKtermial/sync/replica-credentials/v1"` 封装，与 `vault.json` 和
//!   `local_sync_index.json`（`b"TKtermial/sync/local-root-key/v1"`）严格隔离；
//! - `auth_mode == None` 保存时强制清空 `sealed_credentials_b64`；
//! - 全部敏感字段以 `Zeroizing` 包裹并实现脱敏 `Debug`；
//! - 损坏态（`Corrupt`）仅经确认备份 `.bak-corrupt-*` 后移除；`UnsupportedVersion` 只读保护硬禁重置。

use std::collections::BTreeSet;
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::credentials::write_atomic;
#[cfg(windows)]
use crate::credentials::{dpapi_protect_with_entropy, dpapi_unprotect_with_entropy};
use crate::fs_guard::{self, FsGuardError};
use crate::store::{SchemaProbe, format_unsupported_version, probe_schema_version_object};
use crate::sync::crypto::SyncCryptoError;
use crate::sync::model::{
    BACKUP_TAG_CORRUPT, DeviceReplicaFingerprints, decode_base64_standard, encode_base64_standard,
};
use crate::sync::scheduler::{ReplicaCapabilities, ReplicaKind};

/// 本地副本配置文件名（永不同步、永不进入快照）。
pub const SYNC_REPLICAS_FILE_NAME: &str = "sync_replicas.json";
/// 本地副本配置 schema 版本（仅接受精确无符号整数 1）。
pub const SYNC_REPLICAS_SCHEMA_VERSION: u32 = 1;
/// 本地副本配置硬上限（1 MiB）。
pub const MAX_SYNC_REPLICAS_BYTES: u64 = 1024 * 1024;
/// 副本凭据 DPAPI 独立域熵（严禁与 `vault.json` 或 `local_sync_index.json` 混用）。
pub const SYNC_REPLICA_DPAPI_ENTROPY: &[u8] = b"TKtermial/sync/replica-credentials/v1";
/// S3 凭据单字段（Access Key / Secret Key / Session Token）硬上限（4096 字节）。
pub const MAX_S3_CREDENTIAL_FIELD_BYTES: usize = 4096;
/// GitHub REST API 默认 Gist 基础地址。
pub const DEFAULT_GITHUB_GIST_API_BASE_URL: &str = "https://api.github.com";
/// GitHub Gist PAT 最大 UTF-8 字节数（4096 字节）。
pub const MAX_GIST_TOKEN_BYTES: usize = 4096;
/// GitHub Gist ID 最大字符数。
pub const MAX_GIST_ID_LEN: usize = 64;

/// 校验并归一化 GitHub Gist ID（兼容 GitHub 32 位 hex、旧版纯数字、GHES 与测试 ID：`[a-zA-Z0-9]{1,64}`）。
pub fn validate_gist_id(raw: &str) -> Result<String, ReplicaStoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_GIST_ID_LEN {
        return Err(ReplicaStoreError::InvalidConfig);
    }
    if !trimmed.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(ReplicaStoreError::InvalidConfig);
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// 校验 GitHub Gist PAT（拒绝空/全空白、ASCII 控制字符及 `> 4096` 字节）。
pub fn validate_gist_token(raw: &str) -> Result<(), ReplicaStoreError> {
    if raw.is_empty() || raw.trim().is_empty() {
        return Err(ReplicaStoreError::InvalidConfig);
    }
    if raw.len() > MAX_GIST_TOKEN_BYTES {
        return Err(ReplicaStoreError::InvalidConfig);
    }
    if raw.bytes().any(|b| b < 0x20 || b == 0x7F) {
        return Err(ReplicaStoreError::InvalidConfig);
    }
    Ok(())
}

/// 校验 S3 凭据字段（拒绝空必需项、ASCII 控制字符及 `> 4096` 字节）。
pub fn validate_s3_credential_field(raw: &str, allow_empty: bool) -> Result<(), ReplicaStoreError> {
    if raw.is_empty() {
        return if allow_empty {
            Ok(())
        } else {
            Err(ReplicaStoreError::InvalidConfig)
        };
    }
    if !allow_empty && raw.trim().is_empty() {
        return Err(ReplicaStoreError::InvalidConfig);
    }
    if raw.len() > MAX_S3_CREDENTIAL_FIELD_BYTES {
        return Err(ReplicaStoreError::InvalidConfig);
    }
    if raw.bytes().any(|b| b < 0x20 || b == 0x7F) {
        return Err(ReplicaStoreError::InvalidConfig);
    }
    Ok(())
}

const REPLICAS_ALLOWED_BACKUP_TAGS: &[&str] = &[BACKUP_TAG_CORRUPT];

/// 副本配置存储错误（固定短语、零秘密/零路径回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ReplicaStoreError {
    #[error("sync replicas: corrupt config")]
    Corrupt,
    #[error("sync replicas: unsupported schema version")]
    UnsupportedVersion,
    #[error("sync replicas: payload too large")]
    PayloadTooLarge,
    #[error("sync replicas: reparse point rejected")]
    ReparsePoint,
    #[error("sync replicas: invalid replica config")]
    InvalidConfig,
    #[error("sync replicas: credential kind mismatch")]
    CredentialMismatch,
    #[error("sync replicas: crypto error")]
    Crypto,
    #[error("sync replicas: key protector unavailable")]
    KeyProtectorUnavailable,
    #[error("sync replicas: io error")]
    Io,
}

impl From<SyncCryptoError> for ReplicaStoreError {
    fn from(err: SyncCryptoError) -> Self {
        match err {
            SyncCryptoError::KeyProtectorUnavailable => Self::KeyProtectorUnavailable,
            _ => Self::Crypto,
        }
    }
}

fn map_fs_guard_error(err: FsGuardError) -> ReplicaStoreError {
    match err {
        FsGuardError::ReparsePoint => ReplicaStoreError::ReparsePoint,
        _ => ReplicaStoreError::Io,
    }
}

fn ensure_path_safe(path: &Path) -> Result<Option<std::fs::Metadata>, ReplicaStoreError> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        match fs_guard::ensure_no_reparse_ancestors(parent) {
            Ok(()) | Err(FsGuardError::NotFound) => {}
            Err(e) => return Err(map_fs_guard_error(e)),
        }
    }
    fs_guard::ensure_not_reparse_file_meta(path).map_err(map_fs_guard_error)
}

/// 副本凭据保护抽象（Windows DPAPI / 预留 Android Keystore）。
pub trait ReplicaCredentialProtector: Send + Sync {
    fn seal(&self, plaintext: &[u8]) -> Result<Vec<u8>, SyncCryptoError>;
    fn unseal(&self, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError>;
}

/// Windows DPAPI 副本凭据保护器（独立域熵 `b"TKtermial/sync/replica-credentials/v1"`）。
#[cfg(windows)]
#[derive(Clone, Copy, Debug, Default)]
pub struct DpapiReplicaCredentialProtector;

#[cfg(windows)]
impl ReplicaCredentialProtector for DpapiReplicaCredentialProtector {
    fn seal(&self, plaintext: &[u8]) -> Result<Vec<u8>, SyncCryptoError> {
        dpapi_protect_with_entropy(plaintext, SYNC_REPLICA_DPAPI_ENTROPY)
            .map_err(|_| SyncCryptoError::KeyProtectorFailed)
    }

    fn unseal(&self, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError> {
        dpapi_unprotect_with_entropy(ciphertext, SYNC_REPLICA_DPAPI_ENTROPY)
            .map_err(|_| SyncCryptoError::KeyProtectorFailed)
    }
}

/// 非 Windows 平台占位保护器（fail-closed 返回 `KeyProtectorUnavailable`）。
#[derive(Clone, Copy, Debug, Default)]
pub struct UnavailableReplicaCredentialProtector;

impl ReplicaCredentialProtector for UnavailableReplicaCredentialProtector {
    fn seal(&self, _plaintext: &[u8]) -> Result<Vec<u8>, SyncCryptoError> {
        Err(SyncCryptoError::KeyProtectorUnavailable)
    }

    fn unseal(&self, _ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError> {
        Err(SyncCryptoError::KeyProtectorUnavailable)
    }
}

/// 返回当前平台的默认副本凭据保护器。
pub fn default_replica_credential_protector() -> Box<dyn ReplicaCredentialProtector> {
    #[cfg(windows)]
    {
        Box::new(DpapiReplicaCredentialProtector)
    }
    #[cfg(not(windows))]
    {
        Box::new(UnavailableReplicaCredentialProtector)
    }
}

/// HTTP/后端认证模式。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplicaAuthMode {
    #[default]
    Auto,
    Basic,
    Digest,
    None,
}

/// 内存中的敏感副本凭据（所有秘密均以 `Zeroizing` 包裹，`Debug` 脱敏）。
#[derive(Clone)]
pub enum ReplicaCredentials {
    WebDav {
        username: Zeroizing<String>,
        password: Zeroizing<String>,
    },
    S3 {
        access_key_id: Zeroizing<String>,
        secret_access_key: Zeroizing<String>,
        session_token: Option<Zeroizing<String>>,
    },
    Gist {
        access_token: Zeroizing<String>,
    },
}

impl fmt::Debug for ReplicaCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::WebDav { .. } => f
                .debug_struct("ReplicaCredentials::WebDav")
                .field("username", &"<redacted>")
                .field("password", &"<redacted>")
                .finish(),
            Self::S3 { session_token, .. } => f
                .debug_struct("ReplicaCredentials::S3")
                .field("access_key_id", &"<redacted>")
                .field("secret_access_key", &"<redacted>")
                .field("has_session_token", &session_token.is_some())
                .finish(),
            Self::Gist { .. } => f
                .debug_struct("ReplicaCredentials::Gist")
                .field("access_token", &"<redacted>")
                .finish(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum SerializedReplicaCredentials {
    Webdav {
        username: String,
        password: String,
    },
    S3 {
        access_key_id: String,
        secret_access_key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_token: Option<String>,
    },
    Gist {
        access_token: String,
    },
}

impl Drop for SerializedReplicaCredentials {
    fn drop(&mut self) {
        match self {
            Self::Webdav { username, password } => {
                username.zeroize();
                password.zeroize();
            }
            Self::S3 {
                access_key_id,
                secret_access_key,
                session_token,
            } => {
                access_key_id.zeroize();
                secret_access_key.zeroize();
                if let Some(tok) = session_token {
                    tok.zeroize();
                }
            }
            Self::Gist { access_token } => {
                access_token.zeroize();
            }
        }
    }
}

impl ReplicaCredentials {
    /// 判断凭据是否与副本类型匹配。
    pub fn matches_kind(&self, kind: ReplicaKind) -> bool {
        matches!(
            (self, kind),
            (Self::WebDav { .. }, ReplicaKind::WebDav)
                | (Self::S3 { .. }, ReplicaKind::S3)
                | (Self::Gist { .. }, ReplicaKind::Gist)
        )
    }

    /// 密封为 Base64 DPAPI 密文（中间明文缓冲立即零化）。
    pub fn seal_b64(
        &self,
        protector: &dyn ReplicaCredentialProtector,
    ) -> Result<String, ReplicaStoreError> {
        let ser = match self {
            Self::WebDav { username, password } => SerializedReplicaCredentials::Webdav {
                username: (**username).clone(),
                password: (**password).clone(),
            },
            Self::S3 {
                access_key_id,
                secret_access_key,
                session_token,
            } => SerializedReplicaCredentials::S3 {
                access_key_id: (**access_key_id).clone(),
                secret_access_key: (**secret_access_key).clone(),
                session_token: session_token.as_ref().map(|s| (**s).clone()),
            },
            Self::Gist { access_token } => SerializedReplicaCredentials::Gist {
                access_token: (**access_token).clone(),
            },
        };
        let json = Zeroizing::new(serde_json::to_vec(&ser).map_err(|_| ReplicaStoreError::Corrupt)?);
        drop(ser);
        let sealed = protector.seal(&json)?;
        Ok(encode_base64_standard(&sealed))
    }

    /// 从 Base64 DPAPI 密文解封为内存 `Zeroizing` 凭据。
    pub fn unseal_b64(
        sealed_b64: &str,
        protector: &dyn ReplicaCredentialProtector,
    ) -> Result<Self, ReplicaStoreError> {
        let raw = decode_base64_standard(sealed_b64).map_err(|_| ReplicaStoreError::Corrupt)?;
        let plain = protector.unseal(&raw)?;
        let ser: SerializedReplicaCredentials =
            serde_json::from_slice(&plain).map_err(|_| ReplicaStoreError::Corrupt)?;
        let out = match &ser {
            SerializedReplicaCredentials::Webdav { username, password } => Self::WebDav {
                username: Zeroizing::new(username.clone()),
                password: Zeroizing::new(password.clone()),
            },
            SerializedReplicaCredentials::S3 {
                access_key_id,
                secret_access_key,
                session_token,
            } => Self::S3 {
                access_key_id: Zeroizing::new(access_key_id.clone()),
                secret_access_key: Zeroizing::new(secret_access_key.clone()),
                session_token: session_token.as_ref().map(|s| Zeroizing::new(s.clone())),
            },
            SerializedReplicaCredentials::Gist { access_token } => Self::Gist {
                access_token: Zeroizing::new(access_token.clone()),
            },
        };
        drop(ser);
        Ok(out)
    }
}

/// WebDAV 副本非敏感配置。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebDavReplicaConfig {
    pub endpoint_url: String,
    #[serde(default)]
    pub path_prefix: String,
    #[serde(default)]
    pub auth_mode: ReplicaAuthMode,
    #[serde(default)]
    pub allow_insecure_http_loopback: bool,
}

/// S3 兼容副本非敏感配置（Phase 2b）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct S3ReplicaConfig {
    pub endpoint_url: String,
    pub region: String,
    pub bucket: String,
    #[serde(default)]
    pub path_prefix: String,
    #[serde(default)]
    pub path_style: bool,
    #[serde(default)]
    pub allow_insecure_http_loopback: bool,
    #[serde(default)]
    pub has_session_token: bool,
}

/// Gist 副本非敏感配置（Phase 2c）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GistReplicaConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gist_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_base_url: Option<String>,
    #[serde(default)]
    pub allow_insecure_http_loopback: bool,
}

/// 各后端配置联合体。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "backend", rename_all = "snake_case", deny_unknown_fields)]
pub enum ReplicaBackendConfig {
    WebDav(WebDavReplicaConfig),
    S3(S3ReplicaConfig),
    Gist(GistReplicaConfig),
}

impl ReplicaBackendConfig {
    pub fn kind(&self) -> ReplicaKind {
        match self {
            Self::WebDav(_) => ReplicaKind::WebDav,
            Self::S3(_) => ReplicaKind::S3,
            Self::Gist(_) => ReplicaKind::Gist,
        }
    }

    pub fn auth_mode(&self) -> Option<ReplicaAuthMode> {
        match self {
            Self::WebDav(cfg) => Some(cfg.auth_mode),
            Self::S3(_) | Self::Gist(_) => None,
        }
    }
}

/// 生成仅含 `SHA-256` 前 16 位 hex 的副本指纹（绝不含明文 URL / 主机 / 前缀）。
pub fn compute_replica_fingerprint(kind: ReplicaKind, canonical_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"tktermial/v1/replica-fp\0");
    hasher.update(kind.as_str().as_bytes());
    hasher.update(b"\0");
    hasher.update(canonical_key.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

/// 单条本地副本配置记录（`Debug` 脱敏 `sealed_credentials_b64`）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplicaEntry {
    pub id: String,
    pub display_name: String,
    pub enabled: bool,
    pub config: ReplicaBackendConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_credentials_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sync_at_unix_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_capabilities: Option<ReplicaCapabilities>,
    pub created_at_unix_ms: i64,
    pub updated_at_unix_ms: i64,
}

impl fmt::Debug for ReplicaEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReplicaEntry")
            .field("id", &self.id)
            .field("display_name", &self.display_name)
            .field("enabled", &self.enabled)
            .field("kind", &self.config.kind())
            .field("has_credentials", &self.sealed_credentials_b64.is_some())
            .field("last_sync_at_unix_ms", &self.last_sync_at_unix_ms)
            .field("last_error_code", &self.last_error_code)
            .finish()
    }
}

/// 归一化 endpoint URL（小写 scheme/host、剥离 FQDN 尾点、省略默认 `:443`/`:80` 端口、去尾 `/`）。
fn normalize_endpoint_for_fingerprint(raw_url: &str) -> String {
    let trimmed = raw_url.trim().trim_end_matches('/');
    if let Ok(url) = reqwest::Url::parse(trimmed)
        && let Some(host_raw) = url.host_str()
    {
        let scheme = url.scheme().to_ascii_lowercase();
        let clean_host = if let Some(inner) = host_raw.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            format!("[{}]", inner.trim_end_matches('.').to_ascii_lowercase())
        } else {
            host_raw.trim_end_matches('.').to_ascii_lowercase()
        };
        let port_suffix = match (scheme.as_str(), url.port()) {
            ("https", Some(443)) | ("http", Some(80)) | (_, None) => String::new(),
            (_, Some(p)) => format!(":{p}"),
        };
        let path = url.path().trim_end_matches('/');
        return format!("{scheme}://{clean_host}{port_suffix}{path}");
    }
    trimmed.to_ascii_lowercase()
}

/// 构造归一化 S3 副本指纹（供 `ReplicaEntry::fingerprint` 与 `S3Adapter` 共享同源口径）。
pub fn canonical_s3_fingerprint(
    endpoint_url: &str,
    region: &str,
    bucket: &str,
    path_prefix: &str,
    path_style: bool,
) -> String {
    let style = if path_style { "path" } else { "vhost" };
    let canonical = format!(
        "{}/{}/{}/{}/{}",
        normalize_endpoint_for_fingerprint(endpoint_url),
        region.trim().to_ascii_lowercase(),
        bucket.trim(),
        path_prefix.trim_matches('/'),
        style
    );
    compute_replica_fingerprint(ReplicaKind::S3, &canonical)
}

/// 构造归一化 Gist 副本指纹（含归一化 `api_base_url` 与小写 `gist_id`，防止跨 GHES / loopback 碰撞）。
pub fn canonical_gist_fingerprint(api_base_url: Option<&str>, gist_id: Option<&str>) -> String {
    let base = api_base_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_GITHUB_GIST_API_BASE_URL);
    let id = gist_id
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let canonical = format!("{}/{id}", normalize_endpoint_for_fingerprint(base));
    compute_replica_fingerprint(ReplicaKind::Gist, &canonical)
}

impl ReplicaEntry {
    pub fn kind(&self) -> ReplicaKind {
        self.config.kind()
    }

    pub fn has_credentials(&self) -> bool {
        self.sealed_credentials_b64.is_some()
    }

    /// 计算该副本的公开脱敏指纹（归一化默认端口与 `localhost.` 尾点）。
    pub fn fingerprint(&self) -> String {
        match &self.config {
            ReplicaBackendConfig::WebDav(cfg) => {
                let canonical = format!(
                    "{}/{}",
                    normalize_endpoint_for_fingerprint(&cfg.endpoint_url),
                    cfg.path_prefix.trim_matches('/')
                );
                compute_replica_fingerprint(self.kind(), &canonical)
            }
            ReplicaBackendConfig::S3(cfg) => canonical_s3_fingerprint(
                &cfg.endpoint_url,
                &cfg.region,
                &cfg.bucket,
                &cfg.path_prefix,
                cfg.path_style,
            ),
            ReplicaBackendConfig::Gist(cfg) => {
                canonical_gist_fingerprint(cfg.api_base_url.as_deref(), cfg.gist_id.as_deref())
            }
        }
    }

    /// 更新认证模式与凭据密文：
    /// - 当 `auth_mode == None` 时**强制清空 `sealed_credentials_b64`**；
    /// - 若为 S3，先校验凭据字段无控制字符与超长（`> 4096` B），并**单点维护 `cfg.has_session_token`**；
    /// - 若留空且 `sealed_credentials_b64` 已空，强制将 S3 `cfg.has_session_token` 置 `false`。
    pub fn apply_credentials_update(
        &mut self,
        new_credentials: Option<&ReplicaCredentials>,
        protector: &dyn ReplicaCredentialProtector,
    ) -> Result<(), ReplicaStoreError> {
        if self.config.auth_mode() == Some(ReplicaAuthMode::None) {
            self.sealed_credentials_b64 = None;
            return Ok(());
        }
        if let Some(creds) = new_credentials {
            if !creds.matches_kind(self.kind()) {
                return Err(ReplicaStoreError::CredentialMismatch);
            }
            if let ReplicaCredentials::S3 {
                access_key_id,
                secret_access_key,
                session_token,
            } = creds
            {
                validate_s3_credential_field(access_key_id, false)?;
                validate_s3_credential_field(secret_access_key, false)?;
                if let Some(tok) = session_token {
                    validate_s3_credential_field(tok, true)?;
                }
            } else if let ReplicaCredentials::Gist { access_token } = creds {
                validate_gist_token(access_token)?;
            }
            self.sealed_credentials_b64 = Some(creds.seal_b64(protector)?);
            if let ReplicaBackendConfig::S3(ref mut cfg) = self.config {
                cfg.has_session_token = matches!(
                    creds,
                    ReplicaCredentials::S3 {
                        session_token: Some(t),
                        ..
                    } if !t.is_empty()
                );
            }
        } else if self.sealed_credentials_b64.is_none()
            && let ReplicaBackendConfig::S3(ref mut cfg) = self.config
        {
            cfg.has_session_token = false;
        }
        Ok(())
    }

    /// 解封副本凭据；若 `auth_mode == None` 或无密文则返回 `Ok(None)`。
    pub fn unseal_credentials(
        &self,
        protector: &dyn ReplicaCredentialProtector,
    ) -> Result<Option<ReplicaCredentials>, ReplicaStoreError> {
        if self.config.auth_mode() == Some(ReplicaAuthMode::None) {
            return Ok(None);
        }
        let Some(ref b64) = self.sealed_credentials_b64 else {
            return Ok(None);
        };
        let creds = ReplicaCredentials::unseal_b64(b64, protector)?;
        if !creds.matches_kind(self.kind()) {
            return Err(ReplicaStoreError::CredentialMismatch);
        }
        Ok(Some(creds))
    }
}

/// 副本配置加载状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncReplicasLoadState {
    Ok,
    Missing,
    Corrupt,
    UnsupportedVersion,
    PayloadTooLarge,
    ReparsePoint,
    Io,
}

/// 副本配置加载结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyncReplicasLoadResult {
    pub state: SyncReplicasLoadState,
    pub store: Option<SyncReplicasStore>,
    pub unsupported_version: Option<String>,
}

/// `sync_replicas.json` v1（纯本地副本配置，永不同步、永不进入快照）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncReplicasStore {
    pub schema_version: u32,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub replica_config_epoch: u64,
    #[serde(default)]
    pub replicas: Vec<ReplicaEntry>,
}

impl Default for SyncReplicasStore {
    fn default() -> Self {
        Self::new()
    }
}

impl SyncReplicasStore {
    pub fn new() -> Self {
        Self {
            schema_version: SYNC_REPLICAS_SCHEMA_VERSION,
            paused: false,
            replica_config_epoch: 0,
            replicas: Vec::new(),
        }
    }

    /// 严格读取 `sync_replicas.json` 并返回结构化状态（绝不覆写原文件）。
    pub fn load(path: &Path) -> SyncReplicasLoadResult {
        let meta = match ensure_path_safe(path) {
            Ok(meta) => meta,
            Err(e) => {
                let state = match e {
                    ReplicaStoreError::ReparsePoint => SyncReplicasLoadState::ReparsePoint,
                    _ => SyncReplicasLoadState::Io,
                };
                return SyncReplicasLoadResult {
                    state,
                    store: None,
                    unsupported_version: None,
                };
            }
        };
        let Some(meta) = meta else {
            return SyncReplicasLoadResult {
                state: SyncReplicasLoadState::Missing,
                store: None,
                unsupported_version: None,
            };
        };
        if meta.len() > MAX_SYNC_REPLICAS_BYTES {
            return SyncReplicasLoadResult {
                state: SyncReplicasLoadState::PayloadTooLarge,
                store: None,
                unsupported_version: None,
            };
        }
        let bytes = match std::fs::read(path) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return SyncReplicasLoadResult {
                    state: SyncReplicasLoadState::Missing,
                    store: None,
                    unsupported_version: None,
                };
            }
            Err(_) => {
                return SyncReplicasLoadResult {
                    state: SyncReplicasLoadState::Io,
                    store: None,
                    unsupported_version: None,
                };
            }
        };
        if bytes.len() as u64 > MAX_SYNC_REPLICAS_BYTES {
            return SyncReplicasLoadResult {
                state: SyncReplicasLoadState::PayloadTooLarge,
                store: None,
                unsupported_version: None,
            };
        }

        match probe_schema_version_object(&bytes, &[u64::from(SYNC_REPLICAS_SCHEMA_VERSION)]) {
            Ok(SchemaProbe::Supported(_)) => {}
            Ok(SchemaProbe::Missing) => {
                return SyncReplicasLoadResult {
                    state: SyncReplicasLoadState::UnsupportedVersion,
                    store: None,
                    unsupported_version: Some(String::from("missing")),
                };
            }
            Ok(SchemaProbe::Unsupported(raw)) => {
                return SyncReplicasLoadResult {
                    state: SyncReplicasLoadState::UnsupportedVersion,
                    store: None,
                    unsupported_version: Some(format_unsupported_version(&raw)),
                };
            }
            Err(_) => {
                return SyncReplicasLoadResult {
                    state: SyncReplicasLoadState::Corrupt,
                    store: None,
                    unsupported_version: None,
                };
            }
        }

        let store: SyncReplicasStore = match serde_json::from_slice(&bytes) {
            Ok(s) => s,
            Err(_) => {
                return SyncReplicasLoadResult {
                    state: SyncReplicasLoadState::Corrupt,
                    store: None,
                    unsupported_version: None,
                };
            }
        };

        // 校验副本 ID 唯一且非空。
        let mut seen = BTreeSet::new();
        for entry in &store.replicas {
            if entry.id.trim().is_empty() || !seen.insert(entry.id.as_str()) {
                return SyncReplicasLoadResult {
                    state: SyncReplicasLoadState::Corrupt,
                    store: None,
                    unsupported_version: None,
                };
            }
        }

        SyncReplicasLoadResult {
            state: SyncReplicasLoadState::Ok,
            store: Some(store),
            unsupported_version: None,
        }
    }

    /// 严格读取（缺失返回默认空配置）。
    pub fn load_or_default_strict(path: &Path) -> Result<Self, ReplicaStoreError> {
        let res = Self::load(path);
        match res.state {
            SyncReplicasLoadState::Ok => Ok(res.store.unwrap_or_default()),
            SyncReplicasLoadState::Missing => Ok(Self::new()),
            SyncReplicasLoadState::Corrupt => Err(ReplicaStoreError::Corrupt),
            SyncReplicasLoadState::UnsupportedVersion => Err(ReplicaStoreError::UnsupportedVersion),
            SyncReplicasLoadState::PayloadTooLarge => Err(ReplicaStoreError::PayloadTooLarge),
            SyncReplicasLoadState::ReparsePoint => Err(ReplicaStoreError::ReparsePoint),
            SyncReplicasLoadState::Io => Err(ReplicaStoreError::Io),
        }
    }

    /// 原子保存 `sync_replicas.json` v1（受 `fs_guard` 与 `1 MiB` 硬上限保护）。
    pub fn save_atomic(&self, path: &Path) -> Result<(), ReplicaStoreError> {
        if self.schema_version != SYNC_REPLICAS_SCHEMA_VERSION {
            return Err(ReplicaStoreError::UnsupportedVersion);
        }
        ensure_path_safe(path)?;
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|_| ReplicaStoreError::Io)?;
            fs_guard::ensure_no_reparse_ancestors(parent).map_err(map_fs_guard_error)?;
        }
        let json = serde_json::to_vec_pretty(self).map_err(|_| ReplicaStoreError::Corrupt)?;
        if json.len() as u64 > MAX_SYNC_REPLICAS_BYTES {
            return Err(ReplicaStoreError::PayloadTooLarge);
        }
        write_atomic(path, &json).map_err(|_| ReplicaStoreError::Io)
    }

    /// 仅在 `Corrupt` 态备份 `.bak-corrupt-*` 并移除原损坏配置（`UnsupportedVersion` 硬拒）。
    pub fn reset_corrupt_with_backup(path: &Path) -> Result<PathBuf, ReplicaStoreError> {
        let loaded = Self::load(path);
        match loaded.state {
            SyncReplicasLoadState::Corrupt => {}
            SyncReplicasLoadState::UnsupportedVersion => {
                return Err(ReplicaStoreError::UnsupportedVersion);
            }
            SyncReplicasLoadState::ReparsePoint => return Err(ReplicaStoreError::ReparsePoint),
            SyncReplicasLoadState::PayloadTooLarge => {
                return Err(ReplicaStoreError::PayloadTooLarge);
            }
            SyncReplicasLoadState::Ok
            | SyncReplicasLoadState::Missing
            | SyncReplicasLoadState::Io => return Err(ReplicaStoreError::InvalidConfig),
        }
        fs_guard::backup_and_remove_file(path, BACKUP_TAG_CORRUPT, REPLICAS_ALLOWED_BACKUP_TAGS)
            .map_err(map_fs_guard_error)
    }

    /// 递增配置代数（供 Phase C TOCTOU 复核）。
    pub fn bump_config_epoch(&mut self) -> u64 {
        self.replica_config_epoch = self.replica_config_epoch.saturating_add(1);
        self.replica_config_epoch
    }

    /// 收集当前启用的自动副本与延迟副本脱敏指纹集合。
    pub fn local_fingerprints(&self) -> DeviceReplicaFingerprints {
        let mut out = DeviceReplicaFingerprints::default();
        for entry in &self.replicas {
            if !entry.enabled {
                continue;
            }
            let fp = entry.fingerprint();
            if entry.kind().is_auto_replica() {
                out.auto.insert(fp);
            } else {
                out.delayed.insert(fp);
            }
        }
        out
    }

    /// 生成新副本 ID（小写 UUID v4）。
    pub fn new_replica_id() -> String {
        Uuid::new_v4().to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::crypto::SYNC_DPAPI_ENTROPY;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_sync_replicas_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    struct FakeProtector {
        tag: u8,
    }

    impl ReplicaCredentialProtector for FakeProtector {
        fn seal(&self, plaintext: &[u8]) -> Result<Vec<u8>, SyncCryptoError> {
            let mut out = Vec::with_capacity(plaintext.len() + 1);
            out.push(self.tag);
            out.extend(plaintext.iter().map(|b| b ^ self.tag));
            Ok(out)
        }

        fn unseal(&self, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError> {
            let (&first, rest) = ciphertext.split_first().ok_or(SyncCryptoError::KeyProtectorFailed)?;
            if first != self.tag {
                return Err(SyncCryptoError::KeyProtectorFailed);
            }
            Ok(Zeroizing::new(rest.iter().map(|b| b ^ self.tag).collect()))
        }
    }

    fn sample_webdav_entry(auth_mode: ReplicaAuthMode) -> ReplicaEntry {
        ReplicaEntry {
            id: SyncReplicasStore::new_replica_id(),
            display_name: String::from("Home NAS"),
            enabled: true,
            config: ReplicaBackendConfig::WebDav(WebDavReplicaConfig {
                endpoint_url: String::from("https://dav.example.test/remote.php/dav"),
                path_prefix: String::from("tktermial"),
                auth_mode,
                allow_insecure_http_loopback: false,
            }),
            sealed_credentials_b64: None,
            last_sync_at_unix_ms: None,
            last_error_code: None,
            last_capabilities: None,
            created_at_unix_ms: 1_790_000_000_000,
            updated_at_unix_ms: 1_790_000_000_000,
        }
    }

    #[test]
    fn credentials_debug_redacted_and_auth_mode_none_clears_sealed_blob() {
        let prot = FakeProtector { tag: 0x5A };
        let creds = ReplicaCredentials::WebDav {
            username: Zeroizing::new(String::from("alice-secret-user")),
            password: Zeroizing::new(String::from("super-secret-pass-999")),
        };
        let dbg = format!("{creds:?}");
        assert!(!dbg.contains("alice-secret-user"));
        assert!(!dbg.contains("super-secret-pass-999"));
        assert!(dbg.contains("<redacted>"));

        let mut entry = sample_webdav_entry(ReplicaAuthMode::Digest);
        entry.apply_credentials_update(Some(&creds), &prot).expect("seal ok");
        assert!(entry.sealed_credentials_b64.is_some());
        let entry_dbg = format!("{entry:?}");
        assert!(!entry_dbg.contains(entry.sealed_credentials_b64.as_deref().unwrap()));

        // 编辑留空保留原凭据。
        entry.apply_credentials_update(None, &prot).expect("keep existing");
        assert!(entry.sealed_credentials_b64.is_some());
        let opened = entry.unseal_credentials(&prot).expect("unseal ok").unwrap();
        match opened {
            ReplicaCredentials::WebDav { username, password } => {
                assert_eq!(username.as_str(), "alice-secret-user");
                assert_eq!(password.as_str(), "super-secret-pass-999");
            }
            _ => panic!("expected webdav creds"),
        }

        // 切换 auth_mode 为 None 时强制清除 sealed_credentials_b64！
        if let ReplicaBackendConfig::WebDav(ref mut cfg) = entry.config {
            cfg.auth_mode = ReplicaAuthMode::None;
        }
        entry.apply_credentials_update(Some(&creds), &prot).expect("clear ok");
        assert_eq!(entry.sealed_credentials_b64, None);
        assert!(entry.unseal_credentials(&prot).unwrap().is_none());
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_replica_entropy_is_isolated_from_local_root_key_and_vault() {
        let prot = DpapiReplicaCredentialProtector;
        let payload = br#"{"kind":"webdav","username":"u","password":"p"}"#;
        let sealed = prot.seal(payload).expect("seal ok");
        let opened = prot.unseal(&sealed).expect("unseal ok");
        assert_eq!(&*opened, payload);

        // 不能用 local_sync_index 域熵解开。
        assert!(dpapi_unprotect_with_entropy(&sealed, SYNC_DPAPI_ENTROPY).is_err());

        // local_sync_index 密文也不能用副本凭据域熵解开。
        let sync_sealed = dpapi_protect_with_entropy(payload, SYNC_DPAPI_ENTROPY).unwrap();
        assert!(prot.unseal(&sync_sealed).is_err());

        // 不能用 vault 域熵解开。
        const VAULT_ENTROPY: &[u8] = b"TKtermial/credential-vault/machine-binding/v2";
        assert!(dpapi_unprotect_with_entropy(&sealed, VAULT_ENTROPY).is_err());
    }

    #[test]
    fn unavailable_protector_fails_closed() {
        let prot = UnavailableReplicaCredentialProtector;
        assert_eq!(prot.seal(b"secret"), Err(SyncCryptoError::KeyProtectorUnavailable));
        assert_eq!(
            prot.unseal(b"cipher"),
            Err(SyncCryptoError::KeyProtectorUnavailable)
        );
    }

    #[test]
    fn store_schema_versions_deny_unknown_fields_corrupt_reset_and_fingerprints() {
        let dir = temp_dir("matrix");
        let path = dir.join(SYNC_REPLICAS_FILE_NAME);

        // Missing
        assert_eq!(SyncReplicasStore::load(&path).state, SyncReplicasLoadState::Missing);

        // Version probe matrix
        for raw in [
            serde_json::json!({}),
            serde_json::json!({ "schema_version": 0 }),
            serde_json::json!({ "schema_version": 2 }),
            serde_json::json!({ "schema_version": "1" }),
            serde_json::json!({ "schema_version": 1.0 }),
            serde_json::json!({ "schema_version": true }),
        ] {
            std::fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
            assert_eq!(
                SyncReplicasStore::load(&path).state,
                SyncReplicasLoadState::UnsupportedVersion,
                "raw={raw}"
            );
            assert_eq!(
                SyncReplicasStore::reset_corrupt_with_backup(&path),
                Err(ReplicaStoreError::UnsupportedVersion)
            );
        }

        // Corrupt 备份重置。
        std::fs::write(&path, b"{broken").unwrap();
        assert_eq!(SyncReplicasStore::load(&path).state, SyncReplicasLoadState::Corrupt);
        let bak = SyncReplicasStore::reset_corrupt_with_backup(&path).expect("reset ok");
        assert!(bak.file_name().unwrap().to_string_lossy().contains(".bak-corrupt-"));
        assert!(!path.exists());

        // 正常保存 + 未知字段拒收 + 指纹零明文。
        let mut store = SyncReplicasStore::new();
        let entry = sample_webdav_entry(ReplicaAuthMode::Basic);
        let fp = entry.fingerprint();
        assert_eq!(fp.len(), 16);
        assert!(!fp.contains("dav.example.test"));
        // 默认端口与尾点归一化一致性。
        let mut with_port_dot = entry.clone();
        if let ReplicaBackendConfig::WebDav(ref mut cfg) = with_port_dot.config {
            cfg.endpoint_url = String::from("https://DAV.EXAMPLE.TEST.:443/remote.php/dav/");
        }
        assert_eq!(with_port_dot.fingerprint(), fp);
        store.replicas.push(entry);
        store.bump_config_epoch();
        store.save_atomic(&path).expect("save ok");

        let reloaded = SyncReplicasStore::load_or_default_strict(&path).expect("load ok");
        assert_eq!(reloaded, store);
        let fps = reloaded.local_fingerprints();
        assert!(fps.auto.contains(&fp));
        assert!(fps.delayed.is_empty());

        let mut with_unknown = serde_json::to_value(&store).unwrap();
        with_unknown
            .as_object_mut()
            .unwrap()
            .insert(String::from("extra"), serde_json::json!(true));
        std::fs::write(&path, serde_json::to_vec(&with_unknown).unwrap()).unwrap();
        assert_eq!(SyncReplicasStore::load(&path).state, SyncReplicasLoadState::Corrupt);

        // 重复 ID 拒收。
        let mut dup_store = store.clone();
        dup_store.replicas.push(store.replicas[0].clone());
        std::fs::write(&path, serde_json::to_vec(&dup_store).unwrap()).unwrap();
        assert_eq!(SyncReplicasStore::load(&path).state, SyncReplicasLoadState::Corrupt);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn store_rejects_junction_reparse_point() {
        use std::process::Command;

        let dir = temp_dir("junc");
        let real = dir.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = dir.join("junc");
        let status = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &real.to_string_lossy(),
            ])
            .status();
        if !matches!(status, Ok(s) if s.success()) {
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        let target = link.join(SYNC_REPLICAS_FILE_NAME);
        assert_eq!(
            SyncReplicasStore::load(&target).state,
            SyncReplicasLoadState::ReparsePoint
        );
        assert_eq!(
            SyncReplicasStore::new().save_atomic(&target),
            Err(ReplicaStoreError::ReparsePoint)
        );
        let _ = Command::new("cmd")
            .args(["/C", "rmdir", &link.to_string_lossy()])
            .status();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn s3_legacy_v1_compat_session_token_single_write_point_validation_and_fingerprint() {
        let prot = FakeProtector { tag: 0x33 };

        // 1. 旧 v1 S3 JSON（不含 allow_insecure_http_loopback / has_session_token）100% 向后兼容。
        let legacy_json = serde_json::json!({
            "schema_version": 1,
            "paused": false,
            "replica_config_epoch": 1,
            "replicas": [
                {
                    "id": "11111111-1111-4111-8111-111111111111",
                    "display_name": "Legacy S3",
                    "enabled": true,
                    "config": {
                        "backend": "s3",
                        "endpoint_url": "https://s3.us-east-1.amazonaws.com",
                        "region": "us-east-1",
                        "bucket": "my-bucket",
                        "path_prefix": "tk",
                        "path_style": false
                    },
                    "created_at_unix_ms": 1000,
                    "updated_at_unix_ms": 1000
                }
            ]
        });
        let dir = temp_dir("s3_legacy");
        let path = dir.join(SYNC_REPLICAS_FILE_NAME);
        std::fs::write(&path, serde_json::to_vec(&legacy_json).unwrap()).unwrap();
        let loaded = SyncReplicasStore::load(&path);
        assert_eq!(loaded.state, SyncReplicasLoadState::Ok);
        let mut store = loaded.store.unwrap();
        let mut entry = store.replicas.pop().unwrap();
        match &entry.config {
            ReplicaBackendConfig::S3(cfg) => {
                assert!(!cfg.allow_insecure_http_loopback);
                assert!(!cfg.has_session_token);
            }
            _ => panic!("expected s3"),
        }

        // 2. apply_credentials_update 单点维护 has_session_token + Debug 脱敏。
        let creds_with_tok = ReplicaCredentials::S3 {
            access_key_id: Zeroizing::new(String::from("AKIASECRETKEYTEST")),
            secret_access_key: Zeroizing::new(String::from("SECRETVALUETEST123")),
            session_token: Some(Zeroizing::new(String::from("SESSIONTOKENTEST999"))),
        };
        let dbg = format!("{creds_with_tok:?}");
        assert!(!dbg.contains("AKIASECRETKEYTEST"));
        assert!(!dbg.contains("SECRETVALUETEST123"));
        assert!(!dbg.contains("SESSIONTOKENTEST999"));
        assert!(dbg.contains("has_session_token: true"));

        entry
            .apply_credentials_update(Some(&creds_with_tok), &prot)
            .expect("seal s3 with token");
        assert!(matches!(
            &entry.config,
            ReplicaBackendConfig::S3(cfg) if cfg.has_session_token
        ));

        // 留空保留原有 session_token 与状态位。
        entry
            .apply_credentials_update(None, &prot)
            .expect("keep s3 creds");
        assert!(matches!(
            &entry.config,
            ReplicaBackendConfig::S3(cfg) if cfg.has_session_token
        ));

        // 替换为无 session_token 凭据 -> 自动置 false。
        let creds_no_tok = ReplicaCredentials::S3 {
            access_key_id: Zeroizing::new(String::from("AKIASECOND")),
            secret_access_key: Zeroizing::new(String::from("SECRETSECOND")),
            session_token: None,
        };
        entry
            .apply_credentials_update(Some(&creds_no_tok), &prot)
            .expect("seal s3 without token");
        assert!(matches!(
            &entry.config,
            ReplicaBackendConfig::S3(cfg) if !cfg.has_session_token
        ));

        // 若 sealed_credentials_b64 为 None，apply_credentials_update(None) 强置 has_session_token=false。
        if let ReplicaBackendConfig::S3(ref mut cfg) = entry.config {
            cfg.has_session_token = true;
        }
        entry.sealed_credentials_b64 = None;
        entry
            .apply_credentials_update(None, &prot)
            .expect("reconcile cleared state");
        assert!(matches!(
            &entry.config,
            ReplicaBackendConfig::S3(cfg) if !cfg.has_session_token
        ));

        // 3. 控制字符 / 空必需项 / > 4096 B 拒收。
        assert_eq!(
            validate_s3_credential_field("", false),
            Err(ReplicaStoreError::InvalidConfig)
        );
        assert_eq!(
            validate_s3_credential_field("   ", false),
            Err(ReplicaStoreError::InvalidConfig)
        );
        assert_eq!(validate_s3_credential_field("", true), Ok(()));
        assert_eq!(
            validate_s3_credential_field("abc\r\ndef", false),
            Err(ReplicaStoreError::InvalidConfig)
        );
        assert_eq!(
            validate_s3_credential_field("abc\0def", true),
            Err(ReplicaStoreError::InvalidConfig)
        );
        let too_long = "a".repeat(MAX_S3_CREDENTIAL_FIELD_BYTES + 1);
        assert_eq!(
            validate_s3_credential_field(&too_long, false),
            Err(ReplicaStoreError::InvalidConfig)
        );
        let exact_max = "a".repeat(MAX_S3_CREDENTIAL_FIELD_BYTES);
        assert_eq!(validate_s3_credential_field(&exact_max, false), Ok(()));

        // 4. S3 指纹归一化（region 大小写、默认端口、尾点、path_style 区分）。
        let fp_vhost = entry.fingerprint();
        let mut norm_variant = entry.clone();
        if let ReplicaBackendConfig::S3(ref mut cfg) = norm_variant.config {
            cfg.endpoint_url = String::from("https://S3.US-EAST-1.AMAZONAWS.COM.:443/");
            cfg.region = String::from("US-EAST-1");
            cfg.path_prefix = String::from("/tk/");
        }
        assert_eq!(norm_variant.fingerprint(), fp_vhost);

        let mut path_style_variant = entry.clone();
        if let ReplicaBackendConfig::S3(ref mut cfg) = path_style_variant.config {
            cfg.path_style = true;
        }
        assert_ne!(path_style_variant.fingerprint(), fp_vhost);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn gist_legacy_v1_compat_validation_and_fingerprint_normalization() {
        let prot = FakeProtector { tag: 0x44 };

        // 1. 旧 v1 Gist JSON（不含 allow_insecure_http_loopback）100% 向后兼容。
        let legacy_json = serde_json::json!({
            "schema_version": 1,
            "paused": false,
            "replica_config_epoch": 2,
            "replicas": [
                {
                    "id": "22222222-2222-4222-8222-222222222222",
                    "display_name": "Legacy Gist",
                    "enabled": true,
                    "config": {
                        "backend": "gist",
                        "gist_id": "0123456789ABCDEF0123456789abcdef"
                    },
                    "created_at_unix_ms": 1000,
                    "updated_at_unix_ms": 1000
                }
            ]
        });
        let dir = temp_dir("gist_legacy");
        let path = dir.join(SYNC_REPLICAS_FILE_NAME);
        std::fs::write(&path, serde_json::to_vec(&legacy_json).unwrap()).unwrap();
        let loaded = SyncReplicasStore::load(&path);
        assert_eq!(loaded.state, SyncReplicasLoadState::Ok);
        let mut entry = loaded.store.unwrap().replicas.pop().unwrap();
        match &entry.config {
            ReplicaBackendConfig::Gist(cfg) => {
                assert!(!cfg.allow_insecure_http_loopback);
                assert_eq!(cfg.api_base_url, None);
            }
            _ => panic!("expected gist"),
        }

        // 2. validate_gist_id（兼容 32-hex / 数字 / GHES / 测试 ID，拒非法字符与超长）。
        assert_eq!(
            validate_gist_id("  0123456789ABCDEF0123456789abcdef  ").unwrap(),
            "0123456789abcdef0123456789abcdef"
        );
        assert_eq!(validate_gist_id("123456").unwrap(), "123456");
        assert_eq!(validate_gist_id("TestGist01").unwrap(), "testgist01");
        for bad in ["", "   ", "../abc", "a/b", "a\\b", "a%20b", "a?x=1", "a#frag", "a b", "a\0b"] {
            assert_eq!(validate_gist_id(bad), Err(ReplicaStoreError::InvalidConfig), "bad={bad:?}");
        }
        assert_eq!(
            validate_gist_id(&"a".repeat(MAX_GIST_ID_LEN + 1)),
            Err(ReplicaStoreError::InvalidConfig)
        );
        assert!(validate_gist_id(&"a".repeat(MAX_GIST_ID_LEN)).is_ok());

        // 3. validate_gist_token 与 apply_credentials_update 校验 + Debug 脱敏。
        assert!(validate_gist_token("ghp_validToken123").is_ok());
        for bad in ["", "   ", "ghp_bad\r\n", "ghp_bad\0", "ghp_bad\x7f"] {
            assert_eq!(validate_gist_token(bad), Err(ReplicaStoreError::InvalidConfig));
        }
        assert_eq!(
            validate_gist_token(&"t".repeat(MAX_GIST_TOKEN_BYTES + 1)),
            Err(ReplicaStoreError::InvalidConfig)
        );
        let creds = ReplicaCredentials::Gist {
            access_token: Zeroizing::new(String::from("ghp_secret_canary_value")),
        };
        assert!(!format!("{creds:?}").contains("ghp_secret_canary_value"));
        entry.apply_credentials_update(Some(&creds), &prot).expect("seal gist token");
        assert!(entry.sealed_credentials_b64.is_some());

        let bad_creds = ReplicaCredentials::Gist {
            access_token: Zeroizing::new(String::from("ghp_bad\nline")),
        };
        assert_eq!(
            entry.apply_credentials_update(Some(&bad_creds), &prot),
            Err(ReplicaStoreError::InvalidConfig)
        );

        // 4. 指纹包含归一化 api_base_url + 小写 gist_id（防跨 GHES / loopback 同 gist_id 碰撞）。
        let fp_default = entry.fingerprint();
        let fp_explicit = canonical_gist_fingerprint(
            Some("HTTPS://API.GITHUB.COM.:443/"),
            Some("0123456789abcdef0123456789abcdef"),
        );
        assert_eq!(fp_default, fp_explicit);
        let fp_ghes = canonical_gist_fingerprint(
            Some("https://ghe.example.test/api/v3"),
            Some("0123456789abcdef0123456789abcdef"),
        );
        assert_ne!(fp_default, fp_ghes);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
