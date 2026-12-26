//! Phase 1b 同步记录模型、`.tkman` (`TKMAN1\0`) 二进制信封与 `local_sync_index.json` v1。

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::credentials::write_atomic;
use crate::fs_guard::{self, FsGuardError};
use crate::settings::SYNCABLE_SETTING_KEYS;
use crate::store::{SchemaProbe, format_unsupported_version, probe_schema_version_object};
use crate::sync::crypto::{
    KdfParams, KEY_LEN, NONCE_LEN, SALT_LEN, SyncCryptoError, WRAPPED_KEY_LEN, aead_open,
    aead_seal, derive_manifest_key, validate_kdf_params, validate_record_id_syntax,
};
use crate::transfer_history::validate_history_key;

/// `.tkman` 空间清单信封魔数（7 字节）。
pub const MAN_MAGIC: &[u8; 7] = b"TKMAN1\0";
/// `.tkman` 信封版本。
pub const MAN_ENVELOPE_VERSION: u16 = 1;
/// `.tkman` 公开头字节上限（16 KiB）。
pub const MAX_MAN_HEADER_BYTES: usize = 16 * 1024;
/// `.tkman` 私有密文体字节上限（48 KiB）。
pub const MAX_MAN_CT_BYTES: usize = 48 * 1024;
/// `.tkman` 整个信封硬上限（含魔数 7B + 版本 2B + 头长 4B + 公开头 + 密文长 4B + 密文）。
pub const MAX_MAN_ENVELOPE_BYTES: usize = 7 + 2 + 4 + MAX_MAN_HEADER_BYTES + 4 + MAX_MAN_CT_BYTES;
/// 空间协议版本。
pub const SPACE_PROTOCOL_VERSION: u16 = 1;

/// 本地同步索引文件名（永不同步、永不进入快照）。
pub const LOCAL_SYNC_INDEX_FILE_NAME: &str = "local_sync_index.json";
/// 本地同步索引 schema 版本（仅接受精确无符号整数 1）。
pub const LOCAL_SYNC_INDEX_SCHEMA_VERSION: u32 = 1;
/// 本地同步索引硬上限（32 MiB）。
pub const MAX_LOCAL_SYNC_INDEX_BYTES: u64 = 32 * 1024 * 1024;

/// 同步索引备份标签。
pub const BACKUP_TAG_CORRUPT: &str = "corrupt";
pub const BACKUP_TAG_LEAVE: &str = "leave";
pub const BACKUP_TAG_ROTATE: &str = "rotate";
const INDEX_ALLOWED_BACKUP_TAGS: &[&str] = &[BACKUP_TAG_CORRUPT, BACKUP_TAG_LEAVE, BACKUP_TAG_ROTATE];

/// 同步记录唯一标识（例如 `bookmark:<uuid>`、`setting:theme`、`transfer:<historyKey>`）。
pub type RecordId = String;
/// 设备唯一标识。
pub type DeviceId = Uuid;

/// 同步模型错误（固定短语、零秘密/零路径回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SyncModelError {
    #[error("sync model: invalid record id")]
    InvalidRecordId,
    #[error("sync model: excluded asset or key")]
    ExcludedAssetOrKey,
    #[error("sync model: invalid manifest envelope")]
    InvalidManifestEnvelope,
    #[error("sync model: unsupported version")]
    UnsupportedVersion,
    #[error("sync model: payload too large")]
    PayloadTooLarge,
    #[error("sync model: corrupt index")]
    Corrupt,
    #[error("sync model: reparse point rejected")]
    ReparsePoint,
    #[error("sync model: crypto error")]
    Crypto,
    #[error("sync model: io error")]
    Io,
}

impl From<SyncCryptoError> for SyncModelError {
    fn from(_: SyncCryptoError) -> Self {
        Self::Crypto
    }
}

/// 冻结的同步记录种类（AAD / HKDF info 编号永不复用）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
#[serde(rename_all = "snake_case")]
pub enum RecordKind {
    Bookmark = 1,
    Group = 2,
    Credential = 3,
    Setting = 4,
    ConnectionEvent = 5,
    CommandEvent = 6,
    TransferEvent = 7,
}

impl RecordKind {
    pub fn as_u8(self) -> u8 {
        self as u8
    }

    pub fn try_from_u8(value: u8) -> Option<Self> {
        match value {
            1 => Some(Self::Bookmark),
            2 => Some(Self::Group),
            3 => Some(Self::Credential),
            4 => Some(Self::Setting),
            5 => Some(Self::ConnectionEvent),
            6 => Some(Self::CommandEvent),
            7 => Some(Self::TransferEvent),
            _ => None,
        }
    }
}

/// Lamport 逻辑时钟修订号（先比较 `counter`，再比较 `device_id` 字节序）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Revision {
    pub counter: u64,
    pub device_id: DeviceId,
}

impl Ord for Revision {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.counter
            .cmp(&other.counter)
            .then_with(|| self.device_id.as_bytes().cmp(other.device_id.as_bytes()))
    }
}

impl PartialOrd for Revision {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// 单条同步记录信封（`Debug` 脱敏密文内容）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncRecord {
    pub id: RecordId,
    pub kind: RecordKind,
    pub revision: Revision,
    pub content_hash: [u8; 32],
    pub deleted: bool,
    pub ciphertext: Vec<u8>,
    pub updated_at_unix_ms: i64,
}

impl fmt::Debug for SyncRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SyncRecord")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("revision", &self.revision)
            .field("deleted", &self.deleted)
            .field("ciphertext_len", &self.ciphertext.len())
            .field("updated_at_unix_ms", &self.updated_at_unix_ms)
            .finish()
    }
}

/// 计算规范明文字节的 SHA-256 内容哈希。
pub fn compute_content_hash(canonical_plaintext: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(canonical_plaintext);
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

/// 永久排除红线（精确作用域：仅校验 `record_id` / `setting_key` / 资产类型标识）。
///
/// 严禁对 `Bookmark.name`、`Group.name`、`TransferEvent.local_path` 等用户数据字段调用本函数，
/// 避免合法主机名为 `app_lock.json` 或路径含 `session-restore` 时被误伤！
pub fn reject_excluded_asset_or_key(id_or_key: &str) -> Result<(), SyncModelError> {
    let lower = id_or_key.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return Err(SyncModelError::InvalidRecordId);
    }

    const EXCLUDED_EXACT_OR_PREFIXES: &[&str] = &[
        "highlight_rules",
        "highlight_rules.json",
        "session-restore",
        "session_restore",
        "app_lock",
        "app_lock.json",
        "known_hosts",
        "session_log",
        "session-log",
        "terminal_output",
        "scrollback",
        "osc133",
        "osc_133",
        "local_sync_index",
        "local_sync_index.json",
        "sync_replicas",
        "sync_replicas.json",
        "lan_peers",
        "lan_peers.json",
        "sync_key",
        "device_privkey",
        "recovery_code",
        "root_key",
        "quick_commands",
        "quick_commands.json",
        // 11 项仅本地 localStorage 键
        "tk-download-settings",
        "tk-update-settings",
        "tk-window-close",
        "tk-cursor-hint-v1",
        "tk-connect-detail",
        "tk-workspace-state",
        "tk-sidebar",
        "tk-sidebar-width",
        "tk-sftppanel-width",
        "tk-sftp-popout-view",
        "tk-transfers",
    ];

    for excluded in EXCLUDED_EXACT_OR_PREFIXES {
        if lower == *excluded
            || lower
                .strip_prefix(excluded)
                .is_some_and(|rest| rest.starts_with(':') || rest.starts_with('/'))
        {
            return Err(SyncModelError::ExcludedAssetOrKey);
        }
    }

    if let Some(setting_key) = id_or_key.strip_prefix("setting:")
        && !SYNCABLE_SETTING_KEYS.contains(&setting_key)
    {
        return Err(SyncModelError::ExcludedAssetOrKey);
    }

    Ok(())
}

/// 严格校验 `record_id` 前缀、格式与排除红线是否与 `RecordKind` 匹配。
pub fn validate_record_id_for_kind(id: &str, kind: RecordKind) -> Result<(), SyncModelError> {
    validate_record_id_syntax(id)?;
    reject_excluded_asset_or_key(id)?;
    match kind {
        RecordKind::Bookmark => {
            let raw = id
                .strip_prefix("bookmark:")
                .ok_or(SyncModelError::InvalidRecordId)?;
            Uuid::parse_str(raw).map_err(|_| SyncModelError::InvalidRecordId)?;
        }
        RecordKind::Group => {
            let raw = id
                .strip_prefix("group:")
                .ok_or(SyncModelError::InvalidRecordId)?;
            Uuid::parse_str(raw).map_err(|_| SyncModelError::InvalidRecordId)?;
        }
        RecordKind::Credential => {
            let raw = id
                .strip_prefix("credential:")
                .ok_or(SyncModelError::InvalidRecordId)?;
            Uuid::parse_str(raw).map_err(|_| SyncModelError::InvalidRecordId)?;
        }
        RecordKind::Setting => {
            let key = id
                .strip_prefix("setting:")
                .ok_or(SyncModelError::InvalidRecordId)?;
            if !SYNCABLE_SETTING_KEYS.contains(&key) {
                return Err(SyncModelError::ExcludedAssetOrKey);
            }
        }
        RecordKind::ConnectionEvent => {
            let raw = id
                .strip_prefix("conn:")
                .ok_or(SyncModelError::InvalidRecordId)?;
            Uuid::parse_str(raw).map_err(|_| SyncModelError::InvalidRecordId)?;
        }
        RecordKind::CommandEvent => {
            let raw = id
                .strip_prefix("command:")
                .ok_or(SyncModelError::InvalidRecordId)?;
            Uuid::parse_str(raw).map_err(|_| SyncModelError::InvalidRecordId)?;
        }
        RecordKind::TransferEvent => {
            let key = id
                .strip_prefix("transfer:")
                .ok_or(SyncModelError::InvalidRecordId)?;
            validate_history_key(key).map_err(|_| SyncModelError::InvalidRecordId)?;
        }
    }
    Ok(())
}

/// 已加入同步空间的设备登记条目。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceEntry {
    pub device_id: DeviceId,
    pub ed25519_pubkey_b64: String,
    pub display_name: String,
    pub added_at_unix_ms: i64,
}

/// 已撤销设备条目。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevokedDeviceEntry {
    pub device_id: DeviceId,
    pub ed25519_pubkey_b64: String,
    pub revoked_at_unix_ms: i64,
}

/// 同步空间清单（`Debug` 脱敏 `salt` 与 `*_wrapped_root_key`）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceManifest {
    pub space_id: Uuid,
    pub protocol_version: u16,
    pub key_epoch: u64,
    pub kdf_params: KdfParams,
    pub salt: [u8; SALT_LEN],
    pub passphrase_wrapped_root_key: Vec<u8>,
    pub recovery_wrapped_root_key: Vec<u8>,
    pub created_at_unix_ms: i64,
    pub credential_sync_enabled: bool,
    pub device_registry: Vec<DeviceEntry>,
    pub revoked_devices: Vec<RevokedDeviceEntry>,
    pub transfer_history_cleared_at_unix_ms: Option<u64>,
    pub command_history_cleared_at_unix_ms: Option<u64>,
}

impl fmt::Debug for SpaceManifest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SpaceManifest")
            .field("space_id", &self.space_id)
            .field("protocol_version", &self.protocol_version)
            .field("key_epoch", &self.key_epoch)
            .field("kdf_params", &self.kdf_params)
            .field("salt", &"<redacted>")
            .field(
                "passphrase_wrapped_root_key_len",
                &self.passphrase_wrapped_root_key.len(),
            )
            .field(
                "recovery_wrapped_root_key_len",
                &self.recovery_wrapped_root_key.len(),
            )
            .field("created_at_unix_ms", &self.created_at_unix_ms)
            .field("credential_sync_enabled", &self.credential_sync_enabled)
            .field("device_count", &self.device_registry.len())
            .field("revoked_count", &self.revoked_devices.len())
            .finish()
    }
}

/// `.tkman` 信封公开头（`deny_unknown_fields`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManifestPublicHeader {
    pub space_id: Uuid,
    pub protocol_version: u16,
    pub key_epoch: u64,
    pub kdf_params: KdfParams,
    pub salt_b64: String,
    pub passphrase_wrapped_root_key_b64: String,
    pub recovery_wrapped_root_key_b64: String,
}

/// `.tkman` 信封加密私有体。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ManifestPrivateBody {
    created_at_unix_ms: i64,
    credential_sync_enabled: bool,
    device_registry: Vec<DeviceEntry>,
    revoked_devices: Vec<RevokedDeviceEntry>,
    transfer_history_cleared_at_unix_ms: Option<u64>,
    command_history_cleared_at_unix_ms: Option<u64>,
}

fn build_manifest_aad(header_len: u32, header_bytes: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(MAN_MAGIC.len() + 2 + 4 + header_bytes.len());
    aad.extend_from_slice(MAN_MAGIC);
    aad.extend_from_slice(&MAN_ENVELOPE_VERSION.to_be_bytes());
    aad.extend_from_slice(&header_len.to_be_bytes());
    aad.extend_from_slice(header_bytes);
    aad
}

/// 使用标准 Base64 编码字节（供 `src-tauri` 复用 `core` 既有 `base64` 依赖，零新增依赖）。
pub fn encode_base64_standard(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// 使用标准 Base64 解码文本（供 `src-tauri` 复用 `core` 既有 `base64` 依赖，零新增依赖）。
pub fn decode_base64_standard(input: &str) -> Result<Vec<u8>, SyncModelError> {
    STANDARD
        .decode(input.as_bytes())
        .map_err(|_| SyncModelError::InvalidManifestEnvelope)
}

/// 编码 `.tkman` (`TKMAN1\0`) 二进制信封。
pub fn encode_manifest_envelope(
    manifest: &SpaceManifest,
    root_key: &[u8; KEY_LEN],
) -> Result<Vec<u8>, SyncModelError> {
    if manifest.protocol_version != SPACE_PROTOCOL_VERSION {
        return Err(SyncModelError::UnsupportedVersion);
    }
    validate_kdf_params(&manifest.kdf_params)?;
    if manifest.passphrase_wrapped_root_key.len() != WRAPPED_KEY_LEN
        || manifest.recovery_wrapped_root_key.len() != WRAPPED_KEY_LEN
    {
        return Err(SyncModelError::InvalidManifestEnvelope);
    }

    let header = ManifestPublicHeader {
        space_id: manifest.space_id,
        protocol_version: manifest.protocol_version,
        key_epoch: manifest.key_epoch,
        kdf_params: manifest.kdf_params.clone(),
        salt_b64: STANDARD.encode(manifest.salt),
        passphrase_wrapped_root_key_b64: STANDARD.encode(&manifest.passphrase_wrapped_root_key),
        recovery_wrapped_root_key_b64: STANDARD.encode(&manifest.recovery_wrapped_root_key),
    };
    let header_bytes =
        serde_json::to_vec(&header).map_err(|_| SyncModelError::InvalidManifestEnvelope)?;
    if header_bytes.len() > MAX_MAN_HEADER_BYTES {
        return Err(SyncModelError::PayloadTooLarge);
    }
    let header_len =
        u32::try_from(header_bytes.len()).map_err(|_| SyncModelError::PayloadTooLarge)?;

    let body = ManifestPrivateBody {
        created_at_unix_ms: manifest.created_at_unix_ms,
        credential_sync_enabled: manifest.credential_sync_enabled,
        device_registry: manifest.device_registry.clone(),
        revoked_devices: manifest.revoked_devices.clone(),
        transfer_history_cleared_at_unix_ms: manifest.transfer_history_cleared_at_unix_ms,
        command_history_cleared_at_unix_ms: manifest.command_history_cleared_at_unix_ms,
    };
    let body_bytes =
        serde_json::to_vec(&body).map_err(|_| SyncModelError::InvalidManifestEnvelope)?;
    let aad = build_manifest_aad(header_len, &header_bytes);
    let manifest_key = derive_manifest_key(
        root_key,
        &manifest.salt,
        manifest.space_id,
        manifest.key_epoch,
    )?;
    let ct = aead_seal(&manifest_key, &aad, &body_bytes)?;
    if ct.len() > MAX_MAN_CT_BYTES {
        return Err(SyncModelError::PayloadTooLarge);
    }
    let ct_len = u32::try_from(ct.len()).map_err(|_| SyncModelError::PayloadTooLarge)?;

    let total_len = 7 + 2 + 4 + header_bytes.len() + 4 + ct.len();
    if total_len > MAX_MAN_ENVELOPE_BYTES {
        return Err(SyncModelError::PayloadTooLarge);
    }

    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(MAN_MAGIC);
    out.extend_from_slice(&MAN_ENVELOPE_VERSION.to_be_bytes());
    out.extend_from_slice(&header_len.to_be_bytes());
    out.extend_from_slice(&header_bytes);
    out.extend_from_slice(&ct_len.to_be_bytes());
    out.extend_from_slice(&ct);
    Ok(out)
}

/// 解析 `.tkman` 信封公开头与原始 AAD/密文切片（用于加入空间前先执行 Argon2id 解包 `root_key`）。
pub fn decode_manifest_header(
    bytes: &[u8],
) -> Result<(ManifestPublicHeader, Vec<u8>, Vec<u8>), SyncModelError> {
    if bytes.len() > MAX_MAN_ENVELOPE_BYTES {
        return Err(SyncModelError::PayloadTooLarge);
    }
    if bytes.len() < 7 + 2 + 4 {
        return Err(SyncModelError::InvalidManifestEnvelope);
    }
    if &bytes[..7] != MAN_MAGIC {
        return Err(SyncModelError::InvalidManifestEnvelope);
    }
    let version = u16::from_be_bytes([bytes[7], bytes[8]]);
    if version != MAN_ENVELOPE_VERSION {
        return Err(SyncModelError::UnsupportedVersion);
    }
    let header_len = u32::from_be_bytes([bytes[9], bytes[10], bytes[11], bytes[12]]) as usize;
    if header_len == 0 || header_len > MAX_MAN_HEADER_BYTES {
        return Err(SyncModelError::PayloadTooLarge);
    }
    let header_end = 13 + header_len;
    if bytes.len() < header_end + 4 {
        return Err(SyncModelError::InvalidManifestEnvelope);
    }
    let header_bytes = &bytes[13..header_end];
    let ct_len = u32::from_be_bytes([
        bytes[header_end],
        bytes[header_end + 1],
        bytes[header_end + 2],
        bytes[header_end + 3],
    ]) as usize;
    if ct_len < NONCE_LEN + 16 {
        return Err(SyncModelError::InvalidManifestEnvelope);
    }
    if ct_len > MAX_MAN_CT_BYTES {
        return Err(SyncModelError::PayloadTooLarge);
    }
    let ct_start = header_end + 4;
    let ct_end = ct_start + ct_len;
    if bytes.len() != ct_end {
        // 拒绝截断或尾随字节。
        return Err(SyncModelError::InvalidManifestEnvelope);
    }

    let header: ManifestPublicHeader =
        serde_json::from_slice(header_bytes).map_err(|_| SyncModelError::InvalidManifestEnvelope)?;
    if header.protocol_version != SPACE_PROTOCOL_VERSION {
        return Err(SyncModelError::UnsupportedVersion);
    }
    validate_kdf_params(&header.kdf_params)?;
    let salt_bytes = STANDARD
        .decode(header.salt_b64.as_bytes())
        .map_err(|_| SyncModelError::InvalidManifestEnvelope)?;
    if salt_bytes.len() != SALT_LEN {
        return Err(SyncModelError::InvalidManifestEnvelope);
    }
    let pw_wrapped = STANDARD
        .decode(header.passphrase_wrapped_root_key_b64.as_bytes())
        .map_err(|_| SyncModelError::InvalidManifestEnvelope)?;
    let rec_wrapped = STANDARD
        .decode(header.recovery_wrapped_root_key_b64.as_bytes())
        .map_err(|_| SyncModelError::InvalidManifestEnvelope)?;
    if pw_wrapped.len() != WRAPPED_KEY_LEN || rec_wrapped.len() != WRAPPED_KEY_LEN {
        return Err(SyncModelError::InvalidManifestEnvelope);
    }

    let aad = build_manifest_aad(header_len as u32, header_bytes);
    Ok((header, aad, bytes[ct_start..ct_end].to_vec()))
}

/// 使用已解包的 `root_key` 解密并验证完整 `.tkman` 信封。
pub fn decode_manifest_envelope(
    bytes: &[u8],
    root_key: &[u8; KEY_LEN],
) -> Result<SpaceManifest, SyncModelError> {
    let (header, aad, ct) = decode_manifest_header(bytes)?;
    let salt_vec = STANDARD
        .decode(header.salt_b64.as_bytes())
        .map_err(|_| SyncModelError::InvalidManifestEnvelope)?;
    let salt: [u8; SALT_LEN] = salt_vec
        .try_into()
        .map_err(|_| SyncModelError::InvalidManifestEnvelope)?;
    let passphrase_wrapped_root_key = STANDARD
        .decode(header.passphrase_wrapped_root_key_b64.as_bytes())
        .map_err(|_| SyncModelError::InvalidManifestEnvelope)?;
    let recovery_wrapped_root_key = STANDARD
        .decode(header.recovery_wrapped_root_key_b64.as_bytes())
        .map_err(|_| SyncModelError::InvalidManifestEnvelope)?;

    let manifest_key =
        derive_manifest_key(root_key, &salt, header.space_id, header.key_epoch)?;
    let body_plain = aead_open(&manifest_key, &aad, &ct)?;
    let body: ManifestPrivateBody =
        serde_json::from_slice(&body_plain).map_err(|_| SyncModelError::InvalidManifestEnvelope)?;

    Ok(SpaceManifest {
        space_id: header.space_id,
        protocol_version: header.protocol_version,
        key_epoch: header.key_epoch,
        kdf_params: header.kdf_params,
        salt,
        passphrase_wrapped_root_key,
        recovery_wrapped_root_key,
        created_at_unix_ms: body.created_at_unix_ms,
        credential_sync_enabled: body.credential_sync_enabled,
        device_registry: body.device_registry,
        revoked_devices: body.revoked_devices,
        transfer_history_cleared_at_unix_ms: body.transfer_history_cleared_at_unix_ms,
        command_history_cleared_at_unix_ms: body.command_history_cleared_at_unix_ms,
    })
}

/// 将 `.tkman` 信封编码为标准 Base64（用于 UI「粘贴密文包」加入）。
pub fn encode_manifest_envelope_base64(
    manifest: &SpaceManifest,
    root_key: &[u8; KEY_LEN],
) -> Result<String, SyncModelError> {
    let raw = encode_manifest_envelope(manifest, root_key)?;
    Ok(STANDARD.encode(raw))
}

/// 从标准 Base64 解码 `.tkman` 字节（忽略首尾 ASCII 空白）。
pub fn decode_manifest_envelope_base64(b64: &str) -> Result<Vec<u8>, SyncModelError> {
    let trimmed = b64.trim();
    if trimmed.is_empty() {
        return Err(SyncModelError::InvalidManifestEnvelope);
    }
    let raw = STANDARD
        .decode(trimmed.as_bytes())
        .map_err(|_| SyncModelError::InvalidManifestEnvelope)?;
    if raw.len() > MAX_MAN_ENVELOPE_BYTES {
        return Err(SyncModelError::PayloadTooLarge);
    }
    Ok(raw)
}

/// 冲突裁决方式。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictResolution {
    KeepLocal,
    KeepRemote,
    KeepBoth,
}

/// 本地记录元数据索引条目。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalRecordMeta {
    pub kind: RecordKind,
    pub revision: Revision,
    pub content_hash: [u8; 32],
    pub deleted: bool,
    pub conflict_state: bool,
}

/// 未决加密冲突条目（仅服务于已初始化同步空间的持久化冲突队列；`Debug` 脱敏密文）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConflictEntry {
    pub record_id: RecordId,
    pub kind: RecordKind,
    pub is_host_owned: bool,
    pub has_totp: bool,
    pub remote_target_hint: Option<String>,
    pub invalid_reason: Option<String>,
    pub local_revision: Revision,
    pub remote_revision: Revision,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_content_hash: Option<[u8; 32]>,
    #[serde(default)]
    pub remote_deleted: bool,
    #[serde(default)]
    pub local_deleted: bool,
    pub key_epoch: u64,
    pub local_ciphertext_b64: String,
    pub remote_ciphertext_b64: String,
    pub detected_at_unix_ms: i64,
}

impl fmt::Debug for ConflictEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConflictEntry")
            .field("record_id", &self.record_id)
            .field("kind", &self.kind)
            .field("is_host_owned", &self.is_host_owned)
            .field("has_totp", &self.has_totp)
            .field("remote_deleted", &self.remote_deleted)
            .field("local_deleted", &self.local_deleted)
            .field("key_epoch", &self.key_epoch)
            .field("local_ct_len", &self.local_ciphertext_b64.len())
            .field("remote_ct_len", &self.remote_ciphertext_b64.len())
            .finish()
    }
}

/// 远端设备公开声明的副本指纹摘要（仅含 `SHA-256` 前 16 位 hex，零明文 URL）。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceReplicaFingerprints {
    #[serde(default)]
    pub auto: BTreeSet<String>,
    #[serde(default)]
    pub delayed: BTreeSet<String>,
}

/// 单个副本的独立同步进度与防回放状态（避免多副本间 `device_manifest_seqs` / ETag / 推送确认相互串扰）。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PerReplicaSyncState {
    #[serde(default)]
    pub self_manifest_seq: u64,
    #[serde(default)]
    pub space_etag: Option<String>,
    #[serde(default)]
    pub self_manifest_etag: Option<String>,
    #[serde(default)]
    pub device_manifest_seqs: BTreeMap<DeviceId, u64>,
    #[serde(default)]
    pub device_manifest_hashes: BTreeMap<DeviceId, [u8; 32]>,
    #[serde(default)]
    pub known_active_devices: BTreeSet<DeviceId>,
    /// 该副本已通过 `manifest_uploaded == true` 确认提交的记录 `(content_hash, deleted)`。
    #[serde(default)]
    pub pushed_hashes: BTreeMap<RecordId, ([u8; 32], bool)>,
}

/// `local_sync_index.json` v1（独立于业务库，永不同步、永不进入快照）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LocalSyncIndex {
    pub schema_version: u32,
    pub space_id: Uuid,
    pub device_id: DeviceId,
    pub device_display_name: String,
    pub device_pubkey_b64: String,
    pub sealed_device_privkey_b64: String,
    pub sealed_root_key_b64: String,
    pub key_epoch: u64,
    #[serde(default)]
    pub previous_sealed_root_keys: BTreeMap<u64, String>,
    pub lamport_clock: u64,
    pub manifest: SpaceManifest,
    #[serde(default)]
    pub records: BTreeMap<RecordId, LocalRecordMeta>,
    #[serde(default)]
    pub conflicts: Vec<ConflictEntry>,
    #[serde(default)]
    pub replica_cursors: BTreeMap<String, String>,
    #[serde(default)]
    pub dirty_queue: BTreeSet<RecordId>,
    pub last_sync_error: Option<String>,
    /// 本机已发布的 `TKDEV1\0` 单调递增序号。
    #[serde(default)]
    pub self_manifest_seq: u64,
    /// 各远端设备已接受的最高 `manifest_seq`（防回放）。
    #[serde(default)]
    pub device_manifest_seqs: BTreeMap<DeviceId, u64>,
    /// 各远端设备已接受的最新 `manifest.enc` SHA-256 哈希（同 seq 分叉检测，持久化防重启丢失）。
    #[serde(default)]
    pub device_manifest_hashes: BTreeMap<DeviceId, [u8; 32]>,
    /// 本地已确认活跃且未吊销的已知设备集合（失踪须告警进 `PartialSuccess`）。
    #[serde(default)]
    pub known_active_devices: BTreeSet<DeviceId>,
    /// 各远端设备公开声明的副本指纹（用于共同自动副本检测）。
    #[serde(default)]
    pub remote_device_fingerprints: BTreeMap<DeviceId, DeviceReplicaFingerprints>,
    /// 各远端设备公开声明副本指纹对应的最新清单时间戳（`updated_at_unix_ms`，多副本合并防旧快照回退覆盖）。
    #[serde(default)]
    pub remote_device_fingerprints_updated_at: BTreeMap<DeviceId, i64>,
    /// 本地只增不减的已吊销设备集合（抵御旧 `space.enc` 回放）。
    #[serde(default)]
    pub monotone_revoked_devices: BTreeSet<DeviceId>,
    /// 最近观察到的远端 `space.enc` ETag。
    #[serde(default)]
    pub space_etag: Option<String>,
    /// 最近观察到的本机 `manifest.enc` ETag。
    #[serde(default)]
    pub self_manifest_etag: Option<String>,
    /// 本地副本配置代数（变更副本配置时递增，供 Phase C TOCTOU 复核）。
    #[serde(default)]
    pub replica_config_epoch: u64,
    /// 各副本独立的防回放、ETag 与推送确认状态（Phase 2a `C-1` 隔离修复）。
    #[serde(default)]
    pub replica_states: BTreeMap<String, PerReplicaSyncState>,
}

impl fmt::Debug for LocalSyncIndex {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalSyncIndex")
            .field("schema_version", &self.schema_version)
            .field("space_id", &self.space_id)
            .field("device_id", &self.device_id)
            .field("device_display_name", &self.device_display_name)
            .field("sealed_device_privkey_b64", &"<redacted>")
            .field("sealed_root_key_b64", &"<redacted>")
            .field("key_epoch", &self.key_epoch)
            .field("previous_epoch_count", &self.previous_sealed_root_keys.len())
            .field("lamport_clock", &self.lamport_clock)
            .field("manifest", &"<redacted>")
            .field("record_count", &self.records.len())
            .field("conflict_count", &self.conflicts.len())
            .field("dirty_count", &self.dirty_queue.len())
            .field("self_manifest_seq", &self.self_manifest_seq)
            .field("device_manifest_hash_count", &self.device_manifest_hashes.len())
            .field("known_active_device_count", &self.known_active_devices.len())
            .field(
                "remote_device_fingerprints_updated_at_count",
                &self.remote_device_fingerprints_updated_at.len(),
            )
            .field("monotone_revoked_count", &self.monotone_revoked_devices.len())
            .field("replica_config_epoch", &self.replica_config_epoch)
            .field("replica_state_count", &self.replica_states.len())
            .field("last_sync_error", &self.last_sync_error)
            .finish()
    }
}

/// 索引加载状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalSyncIndexLoadState {
    Ok,
    Missing,
    Corrupt,
    UnsupportedVersion,
    PayloadTooLarge,
    ReparsePoint,
    Io,
}

/// 索引加载快照。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalSyncIndexLoadResult {
    pub state: LocalSyncIndexLoadState,
    pub index: Option<LocalSyncIndex>,
    pub unsupported_version: Option<String>,
}

fn map_fs_guard_error(err: FsGuardError) -> SyncModelError {
    match err {
        FsGuardError::ReparsePoint => SyncModelError::ReparsePoint,
        _ => SyncModelError::Io,
    }
}

fn ensure_path_safe(path: &Path) -> Result<Option<std::fs::Metadata>, SyncModelError> {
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

impl LocalSyncIndex {
    /// 严格读取 `local_sync_index.json` 并返回结构化状态（绝不覆写原文件）。
    pub fn load(path: &Path) -> LocalSyncIndexLoadResult {
        let meta = match ensure_path_safe(path) {
            Ok(meta) => meta,
            Err(e) => {
                let state = match e {
                    SyncModelError::ReparsePoint => LocalSyncIndexLoadState::ReparsePoint,
                    _ => LocalSyncIndexLoadState::Io,
                };
                return LocalSyncIndexLoadResult {
                    state,
                    index: None,
                    unsupported_version: None,
                };
            }
        };
        let Some(meta) = meta else {
            return LocalSyncIndexLoadResult {
                state: LocalSyncIndexLoadState::Missing,
                index: None,
                unsupported_version: None,
            };
        };
        if meta.len() > MAX_LOCAL_SYNC_INDEX_BYTES {
            return LocalSyncIndexLoadResult {
                state: LocalSyncIndexLoadState::PayloadTooLarge,
                index: None,
                unsupported_version: None,
            };
        }
        let bytes = match std::fs::read(path) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return LocalSyncIndexLoadResult {
                    state: LocalSyncIndexLoadState::Missing,
                    index: None,
                    unsupported_version: None,
                };
            }
            Err(_) => {
                return LocalSyncIndexLoadResult {
                    state: LocalSyncIndexLoadState::Io,
                    index: None,
                    unsupported_version: None,
                };
            }
        };
        if bytes.len() as u64 > MAX_LOCAL_SYNC_INDEX_BYTES {
            return LocalSyncIndexLoadResult {
                state: LocalSyncIndexLoadState::PayloadTooLarge,
                index: None,
                unsupported_version: None,
            };
        }

        match probe_schema_version_object(&bytes, &[u64::from(LOCAL_SYNC_INDEX_SCHEMA_VERSION)]) {
            Ok(SchemaProbe::Supported(_)) => {}
            Ok(SchemaProbe::Missing) => {
                return LocalSyncIndexLoadResult {
                    state: LocalSyncIndexLoadState::UnsupportedVersion,
                    index: None,
                    unsupported_version: Some(String::from("missing")),
                };
            }
            Ok(SchemaProbe::Unsupported(raw)) => {
                return LocalSyncIndexLoadResult {
                    state: LocalSyncIndexLoadState::UnsupportedVersion,
                    index: None,
                    unsupported_version: Some(format_unsupported_version(&raw)),
                };
            }
            Err(_) => {
                return LocalSyncIndexLoadResult {
                    state: LocalSyncIndexLoadState::Corrupt,
                    index: None,
                    unsupported_version: None,
                };
            }
        }

        let index: LocalSyncIndex = match serde_json::from_slice(&bytes) {
            Ok(idx) => idx,
            Err(_) => {
                return LocalSyncIndexLoadResult {
                    state: LocalSyncIndexLoadState::Corrupt,
                    index: None,
                    unsupported_version: None,
                };
            }
        };
        if index.manifest.protocol_version != SPACE_PROTOCOL_VERSION {
            return LocalSyncIndexLoadResult {
                state: LocalSyncIndexLoadState::UnsupportedVersion,
                index: None,
                unsupported_version: Some(index.manifest.protocol_version.to_string()),
            };
        }
        // 内部一致性硬校验：space_id / key_epoch / 定长 72B 包裹密钥 / KDF 边界。
        if index.space_id != index.manifest.space_id
            || index.key_epoch != index.manifest.key_epoch
            || index.manifest.passphrase_wrapped_root_key.len() != WRAPPED_KEY_LEN
            || index.manifest.recovery_wrapped_root_key.len() != WRAPPED_KEY_LEN
            || validate_kdf_params(&index.manifest.kdf_params).is_err()
        {
            return LocalSyncIndexLoadResult {
                state: LocalSyncIndexLoadState::Corrupt,
                index: None,
                unsupported_version: None,
            };
        }
        LocalSyncIndexLoadResult {
            state: LocalSyncIndexLoadState::Ok,
            index: Some(index),
            unsupported_version: None,
        }
    }

    /// 严格读取索引（缺失返回 `Ok(None)`）。
    pub fn load_strict(path: &Path) -> Result<Option<Self>, SyncModelError> {
        let res = Self::load(path);
        match res.state {
            LocalSyncIndexLoadState::Ok => Ok(res.index),
            LocalSyncIndexLoadState::Missing => Ok(None),
            LocalSyncIndexLoadState::Corrupt => Err(SyncModelError::Corrupt),
            LocalSyncIndexLoadState::UnsupportedVersion => Err(SyncModelError::UnsupportedVersion),
            LocalSyncIndexLoadState::PayloadTooLarge => Err(SyncModelError::PayloadTooLarge),
            LocalSyncIndexLoadState::ReparsePoint => Err(SyncModelError::ReparsePoint),
            LocalSyncIndexLoadState::Io => Err(SyncModelError::Io),
        }
    }

    /// 原子保存 `local_sync_index.json` v1（经过 `fs_guard` 校验与 32 MiB 硬上限）。
    pub fn save_atomic(&self, path: &Path) -> Result<(), SyncModelError> {
        if self.schema_version != LOCAL_SYNC_INDEX_SCHEMA_VERSION
            || self.manifest.protocol_version != SPACE_PROTOCOL_VERSION
        {
            return Err(SyncModelError::UnsupportedVersion);
        }
        ensure_path_safe(path)?;
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|_| SyncModelError::Io)?;
            fs_guard::ensure_no_reparse_ancestors(parent).map_err(map_fs_guard_error)?;
        }
        let json = serde_json::to_vec_pretty(self).map_err(|_| SyncModelError::Corrupt)?;
        if json.len() as u64 > MAX_LOCAL_SYNC_INDEX_BYTES {
            return Err(SyncModelError::PayloadTooLarge);
        }
        write_atomic(path, &json).map_err(|_| SyncModelError::Io)
    }

    /// 仅在 `Corrupt` 态备份 `.bak-corrupt-*` 并移除原损坏索引（`UnsupportedVersion` 硬拒）。
    pub fn reset_corrupt_with_backup(path: &Path) -> Result<PathBuf, SyncModelError> {
        let loaded = Self::load(path);
        match loaded.state {
            LocalSyncIndexLoadState::Corrupt => {}
            LocalSyncIndexLoadState::UnsupportedVersion => {
                return Err(SyncModelError::UnsupportedVersion);
            }
            LocalSyncIndexLoadState::ReparsePoint => return Err(SyncModelError::ReparsePoint),
            LocalSyncIndexLoadState::PayloadTooLarge => return Err(SyncModelError::PayloadTooLarge),
            LocalSyncIndexLoadState::Ok
            | LocalSyncIndexLoadState::Missing
            | LocalSyncIndexLoadState::Io => return Err(SyncModelError::InvalidManifestEnvelope),
        }
        fs_guard::backup_and_remove_file(path, BACKUP_TAG_CORRUPT, INDEX_ALLOWED_BACKUP_TAGS)
            .map_err(map_fs_guard_error)
    }

    /// 退出本地同步空间：先生成 `.bak-leave-*` 再移除索引文件（绝不触碰业务库）。
    pub fn leave_with_backup(path: &Path) -> Result<PathBuf, SyncModelError> {
        ensure_path_safe(path)?;
        fs_guard::backup_and_remove_file(path, BACKUP_TAG_LEAVE, INDEX_ALLOWED_BACKUP_TAGS)
            .map_err(map_fs_guard_error)
    }

    /// 密钥轮换前保留复制备份 `.bak-rotate-*`（不移除原索引文件）。
    pub fn rotate_backup(path: &Path) -> Result<Option<PathBuf>, SyncModelError> {
        ensure_path_safe(path)?;
        fs_guard::ensure_upgrade_backup_copy(path, BACKUP_TAG_ROTATE, INDEX_ALLOWED_BACKUP_TAGS)
            .map_err(map_fs_guard_error)
    }

    /// 推进并获取下一个 Lamport 时钟值。
    pub fn next_revision(&mut self) -> Revision {
        self.lamport_clock = self.lamport_clock.saturating_add(1);
        Revision {
            counter: self.lamport_clock,
            device_id: self.device_id,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::crypto::{
        DpapiKeyProtector, LocalKeyProtector, WrapPurpose, random_bytes, wrap_root_key_verified,
    };
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_sync_model_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sample_manifest_with_epoch(root_key: &[u8; KEY_LEN], key_epoch: u64) -> SpaceManifest {
        let space_id = Uuid::new_v4();
        let salt = [0x12u8; SALT_LEN];
        let pw_kek = [0x34u8; KEY_LEN];
        let rec_kek = [0x56u8; KEY_LEN];
        let pw_wrapped =
            wrap_root_key_verified(&pw_kek, root_key, space_id, WrapPurpose::Passphrase, key_epoch)
                .expect("wrap pw");
        let rec_wrapped =
            wrap_root_key_verified(&rec_kek, root_key, space_id, WrapPurpose::Recovery, key_epoch)
                .expect("wrap rec");
        SpaceManifest {
            space_id,
            protocol_version: SPACE_PROTOCOL_VERSION,
            key_epoch,
            kdf_params: KdfParams::default_production(),
            salt,
            passphrase_wrapped_root_key: pw_wrapped.to_vec(),
            recovery_wrapped_root_key: rec_wrapped.to_vec(),
            created_at_unix_ms: 1_790_000_000_000,
            credential_sync_enabled: true,
            device_registry: vec![DeviceEntry {
                device_id: Uuid::new_v4(),
                ed25519_pubkey_b64: STANDARD.encode([0x77u8; 32]),
                display_name: String::from("win-dev"),
                added_at_unix_ms: 1_790_000_000_000,
            }],
            revoked_devices: Vec::new(),
            transfer_history_cleared_at_unix_ms: Some(1_790_000_000_000),
            command_history_cleared_at_unix_ms: None,
        }
    }

    #[test]
    fn record_kind_codes_and_excluded_key_rules_do_not_harm_user_data() {
        assert_eq!(RecordKind::Bookmark.as_u8(), 1);
        assert_eq!(RecordKind::Group.as_u8(), 2);
        assert_eq!(RecordKind::Credential.as_u8(), 3);
        assert_eq!(RecordKind::Setting.as_u8(), 4);
        assert_eq!(RecordKind::ConnectionEvent.as_u8(), 5);
        assert_eq!(RecordKind::CommandEvent.as_u8(), 6);
        assert_eq!(RecordKind::TransferEvent.as_u8(), 7);
        assert_eq!(RecordKind::try_from_u8(8), None);

        // 永久排除资产/设置键必须拒绝。
        for excluded in [
            "app_lock.json",
            "app_lock:x",
            "highlight_rules.json",
            "session-restore/tab1",
            "known_hosts",
            "local_sync_index.json",
            "sync_replicas",
            "sync_replicas.json",
            "lan_peers",
            "lan_peers.json",
            "quick_commands.json",
            "tk-download-settings",
            "tk-transfers",
            "setting:fontSize",
            "setting:downloadDir",
        ] {
            assert_eq!(
                reject_excluded_asset_or_key(excluded),
                Err(SyncModelError::ExcludedAssetOrKey),
                "expected excluded: {excluded}"
            );
        }

        // 合法记录 ID（哪怕用户主机名是 `app_lock.json`）仅校验 ID，绝不误伤用户数据！
        let bm_id = format!("bookmark:{}", Uuid::new_v4());
        assert!(validate_record_id_for_kind(&bm_id, RecordKind::Bookmark).is_ok());
        assert!(validate_record_id_for_kind("setting:theme", RecordKind::Setting).is_ok());
        assert!(validate_record_id_for_kind("transfer:abc-123", RecordKind::TransferEvent).is_ok());
        assert_eq!(
            validate_record_id_for_kind("setting:fontSize", RecordKind::Setting),
            Err(SyncModelError::ExcludedAssetOrKey)
        );
    }

    #[test]
    fn manifest_envelope_roundtrip_tamper_wrong_key_and_size_limit() {
        let root_key = random_bytes::<KEY_LEN>().unwrap();
        let manifest = sample_manifest_with_epoch(&root_key, 1);

        let envelope = encode_manifest_envelope(&manifest, &root_key).expect("encode ok");
        assert!(envelope.starts_with(MAN_MAGIC));
        assert!(envelope.len() <= MAX_MAN_ENVELOPE_BYTES);
        assert_eq!(
            MAX_MAN_ENVELOPE_BYTES,
            7 + 2 + 4 + MAX_MAN_HEADER_BYTES + 4 + MAX_MAN_CT_BYTES
        );

        let decoded = decode_manifest_envelope(&envelope, &root_key).expect("decode ok");
        assert_eq!(decoded, manifest);

        // Base64 往返（每次编码生成独立随机 24B nonce，密文不同但解密等价）。
        let b64 = encode_manifest_envelope_base64(&manifest, &root_key).expect("encode b64");
        let raw = decode_manifest_envelope_base64(&format!("  {b64}\n")).expect("decode b64");
        assert_ne!(raw, envelope);
        assert_eq!(
            decode_manifest_envelope(&raw, &root_key).expect("decode raw b64"),
            manifest
        );

        // 错 root_key 拒解。
        let mut wrong_key = root_key;
        wrong_key[0] ^= 0xFF;
        assert!(decode_manifest_envelope(&envelope, &wrong_key).is_err());

        // 篡改公开头 / 密文均拒解。
        let mut tampered_header = envelope.clone();
        tampered_header[20] ^= 1;
        assert!(decode_manifest_envelope(&tampered_header, &root_key).is_err());
        let mut tampered_ct = envelope.clone();
        let last = tampered_ct.len() - 1;
        tampered_ct[last] ^= 1;
        assert!(decode_manifest_envelope(&tampered_ct, &root_key).is_err());

        // 尾随字节拒解。
        let mut trailing = envelope.clone();
        trailing.push(0);
        assert_eq!(
            decode_manifest_header(&trailing),
            Err(SyncModelError::InvalidManifestEnvelope)
        );

        // 未来版本拒解。
        let mut future_ver = envelope.clone();
        future_ver[7] = 0;
        future_ver[8] = 2;
        assert_eq!(
            decode_manifest_header(&future_ver),
            Err(SyncModelError::UnsupportedVersion)
        );

        // 超限拒解。
        let oversized = vec![0u8; MAX_MAN_ENVELOPE_BYTES + 1];
        assert_eq!(
            decode_manifest_header(&oversized),
            Err(SyncModelError::PayloadTooLarge)
        );

        // Debug 脱敏检查。
        let dbg = format!("{manifest:?}");
        assert!(dbg.contains("<redacted>"));
    }

    #[test]
    fn local_sync_index_version_matrix_backups_and_previous_epoch_keys() {
        let dir = temp_dir("index_matrix");
        let path = dir.join(LOCAL_SYNC_INDEX_FILE_NAME);

        // Missing
        assert_eq!(LocalSyncIndex::load(&path).state, LocalSyncIndexLoadState::Missing);

        // 版本探测矩阵（非精确整数 1 全部进入 UnsupportedVersion 只读保护）。
        for raw in [
            serde_json::json!({}),
            serde_json::json!({ "schema_version": 0 }),
            serde_json::json!({ "schema_version": 2 }),
            serde_json::json!({ "schema_version": "1" }),
            serde_json::json!({ "schema_version": 1.0 }),
            serde_json::json!({ "schema_version": true }),
            serde_json::json!({ "schema_version": null }),
            serde_json::json!({ "schema_version": u64::MAX }),
        ] {
            std::fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
            assert_eq!(
                LocalSyncIndex::load(&path).state,
                LocalSyncIndexLoadState::UnsupportedVersion,
                "case: {raw}"
            );
            assert_eq!(
                LocalSyncIndex::reset_corrupt_with_backup(&path),
                Err(SyncModelError::UnsupportedVersion)
            );
        }

        // Corrupt 态允许 `.bak-corrupt-*` 备份重置。
        std::fs::write(&path, b"{bad json").unwrap();
        assert_eq!(LocalSyncIndex::load(&path).state, LocalSyncIndexLoadState::Corrupt);
        let corrupt_bak = LocalSyncIndex::reset_corrupt_with_backup(&path).expect("reset corrupt");
        assert!(corrupt_bak.file_name().unwrap().to_string_lossy().contains(".bak-corrupt-"));
        assert!(!path.exists());

        // 正常保存 + previous_sealed_root_keys + Debug 脱敏。
        let root_v1 = [0x01u8; KEY_LEN];
        let root_v2 = [0x02u8; KEY_LEN];
        let manifest = sample_manifest_with_epoch(&root_v2, 2);
        let mut prev_keys = BTreeMap::new();
        prev_keys.insert(1, STANDARD.encode([0x99u8; 40]));
        let idx = LocalSyncIndex {
            schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
            space_id: manifest.space_id,
            device_id: Uuid::new_v4(),
            device_display_name: String::from("win"),
            device_pubkey_b64: STANDARD.encode([0xAAu8; 32]),
            sealed_device_privkey_b64: STANDARD.encode([0xBBu8; 48]),
            sealed_root_key_b64: STANDARD.encode(root_v2),
            key_epoch: 2,
            previous_sealed_root_keys: prev_keys,
            lamport_clock: 5,
            manifest,
            records: BTreeMap::new(),
            conflicts: Vec::new(),
            replica_cursors: BTreeMap::new(),
            dirty_queue: BTreeSet::new(),
            last_sync_error: None,
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            replica_config_epoch: 0,
            replica_states: BTreeMap::new(),
        };
        idx.save_atomic(&path).expect("save ok");
        let reloaded = LocalSyncIndex::load_strict(&path).expect("load ok").unwrap();
        assert_eq!(reloaded, idx);
        assert!(reloaded.previous_sealed_root_keys.contains_key(&1));
        assert!(format!("{reloaded:?}").contains("<redacted>"));

        // 内部不变量篡改校验（space_id / key_epoch / wrapped_key_len / kdf_params / 未知字段）。
        {
            let mut bad_space = idx.clone();
            bad_space.space_id = Uuid::new_v4();
            std::fs::write(&path, serde_json::to_vec(&bad_space).unwrap()).unwrap();
            assert_eq!(LocalSyncIndex::load(&path).state, LocalSyncIndexLoadState::Corrupt);

            let mut bad_epoch = idx.clone();
            bad_epoch.key_epoch = idx.key_epoch + 1;
            std::fs::write(&path, serde_json::to_vec(&bad_epoch).unwrap()).unwrap();
            assert_eq!(LocalSyncIndex::load(&path).state, LocalSyncIndexLoadState::Corrupt);

            let mut bad_pw_wrap = idx.clone();
            bad_pw_wrap.manifest.passphrase_wrapped_root_key.pop();
            std::fs::write(&path, serde_json::to_vec(&bad_pw_wrap).unwrap()).unwrap();
            assert_eq!(LocalSyncIndex::load(&path).state, LocalSyncIndexLoadState::Corrupt);

            let mut bad_rec_wrap = idx.clone();
            bad_rec_wrap.manifest.recovery_wrapped_root_key.push(0);
            std::fs::write(&path, serde_json::to_vec(&bad_rec_wrap).unwrap()).unwrap();
            assert_eq!(LocalSyncIndex::load(&path).state, LocalSyncIndexLoadState::Corrupt);

            let mut bad_kdf = idx.clone();
            bad_kdf.manifest.kdf_params.m_kib = 128;
            std::fs::write(&path, serde_json::to_vec(&bad_kdf).unwrap()).unwrap();
            assert_eq!(LocalSyncIndex::load(&path).state, LocalSyncIndexLoadState::Corrupt);

            let mut with_unknown = serde_json::to_value(&idx).unwrap();
            with_unknown.as_object_mut().unwrap().insert(String::from("unexpected"), serde_json::json!(1));
            std::fs::write(&path, serde_json::to_vec(&with_unknown).unwrap()).unwrap();
            assert_eq!(LocalSyncIndex::load(&path).state, LocalSyncIndexLoadState::Corrupt);

            // 恢复合法索引用于后续备份测试。
            idx.save_atomic(&path).expect("restore ok");
        }

        // rotate_backup 保留原文件并生成 `.bak-rotate-*`。
        let rot_bak = LocalSyncIndex::rotate_backup(&path).expect("rotate backup").unwrap();
        assert!(rot_bak.file_name().unwrap().to_string_lossy().contains(".bak-rotate-"));
        assert!(path.exists());

        // leave_with_backup 移除原文件并生成 `.bak-leave-*`。
        let leave_bak = LocalSyncIndex::leave_with_backup(&path).expect("leave backup");
        assert!(leave_bak.file_name().unwrap().to_string_lossy().contains(".bak-leave-"));
        assert!(!path.exists());

        // Windows DPAPI 跨纪元解密回归断言。
        #[cfg(windows)]
        {
            let prot = DpapiKeyProtector;
            let s1 = prot.seal(&root_v1).unwrap();
            let s2 = prot.seal(&root_v2).unwrap();
            assert_eq!(&*prot.unseal(&s1).unwrap(), &root_v1);
            assert_eq!(&*prot.unseal(&s2).unwrap(), &root_v2);
        }
        let _ = root_v1;

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn phase1b_legacy_local_sync_index_and_conflict_entry_deserialize_with_defaults() {
        let root_v1 = [0x42u8; KEY_LEN];
        let manifest = sample_manifest_with_epoch(&root_v1, 1);
        let space_id = manifest.space_id;
        let device_id = Uuid::new_v4();

        // 构造缺失全部 Phase 2a 新增字段的旧 Phase 1b ConflictEntry JSON。
        let legacy_conflict = serde_json::json!({
            "record_id": format!("bookmark:{}", Uuid::new_v4()),
            "kind": "bookmark",
            "is_host_owned": false,
            "has_totp": false,
            "remote_target_hint": null,
            "invalid_reason": null,
            "local_revision": { "counter": 1, "device_id": device_id },
            "remote_revision": { "counter": 2, "device_id": Uuid::new_v4() },
            "key_epoch": 1,
            "local_ciphertext_b64": "AAAA",
            "remote_ciphertext_b64": "BBBB",
            "detected_at_unix_ms": 1_790_000_000_000i64
        });
        let parsed_conflict: ConflictEntry =
            serde_json::from_value(legacy_conflict.clone()).expect("legacy conflict deserializes");
        assert!(!parsed_conflict.remote_deleted);
        assert!(!parsed_conflict.local_deleted);

        // 构造缺失全部 Phase 2a 新增 #[serde(default)] 字段的旧 Phase 1b LocalSyncIndex JSON。
        let legacy_idx = serde_json::json!({
            "schema_version": LOCAL_SYNC_INDEX_SCHEMA_VERSION,
            "space_id": space_id,
            "device_id": device_id,
            "device_display_name": "legacy-win",
            "device_pubkey_b64": STANDARD.encode([0xAAu8; 32]),
            "sealed_device_privkey_b64": STANDARD.encode([0xBBu8; 48]),
            "sealed_root_key_b64": STANDARD.encode(root_v1),
            "key_epoch": 1,
            "lamport_clock": 3,
            "manifest": manifest,
            "conflicts": [legacy_conflict],
            "last_sync_error": null
        });
        let dir = temp_dir("legacy_v1_compat");
        let path = dir.join(LOCAL_SYNC_INDEX_FILE_NAME);
        std::fs::write(&path, serde_json::to_vec(&legacy_idx).unwrap()).unwrap();

        let loaded = LocalSyncIndex::load(&path);
        assert_eq!(loaded.state, LocalSyncIndexLoadState::Ok);
        let idx = loaded.index.expect("index present");
        assert_eq!(idx.self_manifest_seq, 0);
        assert!(idx.device_manifest_seqs.is_empty());
        assert!(idx.device_manifest_hashes.is_empty());
        assert!(idx.known_active_devices.is_empty());
        assert!(idx.remote_device_fingerprints.is_empty());
        assert!(idx.remote_device_fingerprints_updated_at.is_empty());
        assert!(idx.monotone_revoked_devices.is_empty());
        assert_eq!(idx.space_etag, None);
        assert_eq!(idx.self_manifest_etag, None);
        assert_eq!(idx.replica_config_epoch, 0);
        assert!(idx.replica_states.is_empty());
        assert_eq!(idx.conflicts.len(), 1);
        assert!(!idx.conflicts[0].remote_deleted);
        assert!(!idx.conflicts[0].local_deleted);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
