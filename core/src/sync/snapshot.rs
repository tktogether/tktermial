//! Phase 1b `.tksnap` 加密快照二进制编解码、范围过滤与一次性冲突裁决校验。
//!
//! 冻结布局：
//! - 魔数：`b"TKSNAP1\0"`（8B）
//! - 版本：`u16 BE = 1`（2B）
//! - 公开头长度：`u32 BE`（硬上限 `64 KiB`）
//! - 公开头 JSON（`#[serde(deny_unknown_fields)]`，**严禁包含 `plaintext_sha256_hex`**）
//! - 密文长度：`u64 BE`（硬上限 `128 MiB`）
//! - 密文：`XChaCha20-Poly1305`（含 16B Tag；`AAD = magic || version || header_len || header_bytes`）
//! - 密文内封装：`plaintext_sha256_hex`、历史清空水位与 `records`（`record_count <= 200_000`）。

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, Zeroizing};

use crate::credentials::constant_time_eq;
use crate::sync::crypto::{
    KdfParams, NONCE_LEN, SALT_LEN, SyncCryptoError, TAG_LEN, aead_decrypt_with_nonce,
    aead_encrypt_with_nonce, derive_key_argon2id, derive_snapshot_key, random_bytes,
    validate_kdf_params, validate_passphrase_len,
};
use crate::sync::merge::{allowed_resolutions_for, validate_conflict_resolution};
use crate::sync::model::{
    ConflictResolution, RecordId, RecordKind, SyncModelError, validate_record_id_for_kind,
};

#[cfg(test)]
use crate::sync::crypto::derive_key_with_params_unchecked_for_test;

/// `.tksnap` 二进制魔数（8B）。
pub const SNAPSHOT_MAGIC: &[u8; 8] = b"TKSNAP1\0";
/// `.tksnap` 格式版本。
pub const SNAPSHOT_VERSION: u16 = 1;
/// 公开头字节上限（64 KiB）。
pub const MAX_SNAPSHOT_HEADER_BYTES: usize = 64 * 1024;
/// 密文体字节上限（128 MiB）。
pub const MAX_SNAPSHOT_CT_BYTES: u64 = 128 * 1024 * 1024;
/// 快照最大记录数（防 DoS 炸弹）。
pub const MAX_SNAPSHOT_RECORD_COUNT: usize = 200_000;
/// 最小快照固定头长：`8 + 2 + 4 + 8 = 22`。
const SNAPSHOT_PREFIX_LEN: usize = 8 + 2 + 4;

/// 快照错误（全编译期固定短语，零秘密/零路径回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SnapshotError {
    #[error("snapshot: passphrase too short")]
    PassphraseTooShort,
    #[error("snapshot: invalid passphrase or corrupted ciphertext")]
    DecryptFailed,
    #[error("snapshot: invalid format")]
    InvalidFormat,
    #[error("snapshot: unsupported version")]
    UnsupportedVersion,
    #[error("snapshot: payload too large")]
    PayloadTooLarge,
    #[error("snapshot: invalid kdf parameters")]
    InvalidKdfParams,
    #[error("snapshot: scope violation")]
    ScopeViolation,
    #[error("snapshot: integrity check failed")]
    IntegrityFailed,
    #[error("snapshot: invalid decision set")]
    InvalidDecisions,
    #[error("snapshot: host-owned credential forbids keep_both")]
    HostOwnedKeepBothForbidden,
    #[error("snapshot: crypto error")]
    Crypto,
}

impl From<SyncCryptoError> for SnapshotError {
    fn from(e: SyncCryptoError) -> Self {
        match e {
            SyncCryptoError::PassphraseTooShort => Self::PassphraseTooShort,
            SyncCryptoError::InvalidKdfParams => Self::InvalidKdfParams,
            SyncCryptoError::AeadFailed => Self::DecryptFailed,
            _ => Self::Crypto,
        }
    }
}

impl From<SyncModelError> for SnapshotError {
    fn from(e: SyncModelError) -> Self {
        match e {
            SyncModelError::ExcludedAssetOrKey => Self::ScopeViolation,
            SyncModelError::UnsupportedVersion => Self::UnsupportedVersion,
            SyncModelError::PayloadTooLarge => Self::PayloadTooLarge,
            _ => Self::InvalidFormat,
        }
    }
}

/// 快照导出/导入范围枚举。
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotScope {
    Config,
    Credentials,
    History,
}

/// 校验记录类型是否属于给定快照范围（防越界混入）。
pub fn record_kind_in_scopes(kind: RecordKind, scopes: &[SnapshotScope]) -> bool {
    match kind {
        RecordKind::Bookmark | RecordKind::Group | RecordKind::Setting => {
            scopes.contains(&SnapshotScope::Config)
        }
        RecordKind::Credential => scopes.contains(&SnapshotScope::Credentials),
        RecordKind::TransferEvent | RecordKind::CommandEvent | RecordKind::ConnectionEvent => {
            scopes.contains(&SnapshotScope::History)
        }
    }
}

/// `.tksnap` 公开头（`deny_unknown_fields`，严禁出现 `plaintext_sha256_hex`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SnapshotPublicHeader {
    pub file_id_b64: String,
    pub created_at_unix_ms: i64,
    pub scopes: Vec<SnapshotScope>,
    pub kdf: KdfParams,
    pub salt_b64: String,
    pub nonce_b64: String,
    pub record_count: usize,
}

/// 单条快照记录（`Debug` 脱敏载荷）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SnapshotRecord {
    pub id: RecordId,
    pub kind: RecordKind,
    pub deleted: bool,
    pub content_hash_hex: String,
    pub payload: serde_json::Value,
    #[serde(default)]
    pub is_host_owned: bool,
    #[serde(default)]
    pub has_totp: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_target_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invalid_reason: Option<String>,
}

/// 递归清零 JSON 载荷内的字符串缓冲（避免快照记录/临时克隆 Drop 后在堆上残留秘密）。
pub fn zeroize_json_value(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::String(s) => s.zeroize(),
        serde_json::Value::Array(items) => {
            for item in items {
                zeroize_json_value(item);
            }
        }
        serde_json::Value::Object(map) => {
            for v in map.values_mut() {
                zeroize_json_value(v);
            }
        }
        serde_json::Value::Null | serde_json::Value::Bool(_) | serde_json::Value::Number(_) => {}
    }
}

impl Drop for SnapshotRecord {
    fn drop(&mut self) {
        zeroize_json_value(&mut self.payload);
    }
}

impl fmt::Debug for SnapshotRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SnapshotRecord")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("deleted", &self.deleted)
            .field("is_host_owned", &self.is_host_owned)
            .field("has_totp", &self.has_totp)
            .field("payload", &"<redacted>")
            .finish()
    }
}

#[derive(Serialize)]
struct SnapshotEnvelopeBody<'a> {
    transfer_history_cleared_at_unix_ms: Option<u64>,
    command_history_cleared_at_unix_ms: Option<u64>,
    records: &'a [SnapshotRecord],
}

/// `.tksnap` 解密后的私有信封（`plaintext_sha256_hex` 仅存在于密文内）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SnapshotPlainEnvelope {
    pub plaintext_sha256_hex: String,
    pub transfer_history_cleared_at_unix_ms: Option<u64>,
    pub command_history_cleared_at_unix_ms: Option<u64>,
    pub records: Vec<SnapshotRecord>,
}

impl fmt::Debug for SnapshotPlainEnvelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SnapshotPlainEnvelope")
            .field("record_count", &self.records.len())
            .field(
                "transfer_history_cleared_at_unix_ms",
                &self.transfer_history_cleared_at_unix_ms,
            )
            .field(
                "command_history_cleared_at_unix_ms",
                &self.command_history_cleared_at_unix_ms,
            )
            .finish()
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn compute_body_sha256_hex(
    transfer_cleared_at: Option<u64>,
    command_cleared_at: Option<u64>,
    records: &[SnapshotRecord],
) -> Result<String, SnapshotError> {
    let body = SnapshotEnvelopeBody {
        transfer_history_cleared_at_unix_ms: transfer_cleared_at,
        command_history_cleared_at_unix_ms: command_cleared_at,
        records,
    };
    let canonical = Zeroizing::new(serde_json::to_vec(&body).map_err(|_| SnapshotError::InvalidFormat)?);
    Ok(sha256_hex(&canonical))
}

fn build_snapshot_aad(header_len: u32, header_bytes: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(SNAPSHOT_MAGIC.len() + 2 + 4 + header_bytes.len());
    aad.extend_from_slice(SNAPSHOT_MAGIC);
    aad.extend_from_slice(&SNAPSHOT_VERSION.to_be_bytes());
    aad.extend_from_slice(&header_len.to_be_bytes());
    aad.extend_from_slice(header_bytes);
    aad
}

fn normalize_scopes(scopes: &[SnapshotScope]) -> Result<Vec<SnapshotScope>, SnapshotError> {
    if scopes.is_empty() {
        return Err(SnapshotError::ScopeViolation);
    }
    let set: BTreeSet<SnapshotScope> = scopes.iter().copied().collect();
    Ok(set.into_iter().collect())
}

fn validate_records_against_scopes(
    records: &[SnapshotRecord],
    scopes: &[SnapshotScope],
) -> Result<(), SnapshotError> {
    if records.len() > MAX_SNAPSHOT_RECORD_COUNT {
        return Err(SnapshotError::PayloadTooLarge);
    }
    let mut seen_ids = BTreeSet::new();
    for rec in records {
        validate_record_id_for_kind(&rec.id, rec.kind)?;
        if rec.kind == RecordKind::Setting && rec.deleted {
            return Err(SnapshotError::InvalidFormat);
        }
        if !record_kind_in_scopes(rec.kind, scopes) {
            return Err(SnapshotError::ScopeViolation);
        }
        if !seen_ids.insert(rec.id.as_str()) {
            return Err(SnapshotError::InvalidFormat);
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn encode_snapshot_inner(
    derived_root_key: &[u8; 32],
    kdf: KdfParams,
    salt: [u8; SALT_LEN],
    scopes: &[SnapshotScope],
    records: Vec<SnapshotRecord>,
    transfer_cleared_at: Option<u64>,
    command_cleared_at: Option<u64>,
    created_at_unix_ms: i64,
) -> Result<Vec<u8>, SnapshotError> {
    let scopes = normalize_scopes(scopes)?;
    validate_records_against_scopes(&records, &scopes)?;

    let file_id = random_bytes::<SALT_LEN>()?;
    let nonce = random_bytes::<NONCE_LEN>()?;
    let snap_key = derive_snapshot_key(derived_root_key, &file_id)?;

    let plaintext_sha256_hex =
        compute_body_sha256_hex(transfer_cleared_at, command_cleared_at, &records)?;
    let envelope = SnapshotPlainEnvelope {
        plaintext_sha256_hex,
        transfer_history_cleared_at_unix_ms: transfer_cleared_at,
        command_history_cleared_at_unix_ms: command_cleared_at,
        records,
    };
    let record_count = envelope.records.len();
    let plain_bytes =
        Zeroizing::new(serde_json::to_vec(&envelope).map_err(|_| SnapshotError::InvalidFormat)?);

    let header = SnapshotPublicHeader {
        file_id_b64: STANDARD.encode(file_id),
        created_at_unix_ms,
        scopes,
        kdf,
        salt_b64: STANDARD.encode(salt),
        nonce_b64: STANDARD.encode(nonce),
        record_count,
    };
    let header_bytes = serde_json::to_vec(&header).map_err(|_| SnapshotError::InvalidFormat)?;
    if header_bytes.len() > MAX_SNAPSHOT_HEADER_BYTES {
        return Err(SnapshotError::PayloadTooLarge);
    }
    let header_len =
        u32::try_from(header_bytes.len()).map_err(|_| SnapshotError::PayloadTooLarge)?;
    let aad = build_snapshot_aad(header_len, &header_bytes);

    let ct = aead_encrypt_with_nonce(&snap_key, &nonce, &aad, &plain_bytes)?;
    if ct.len() as u64 > MAX_SNAPSHOT_CT_BYTES {
        return Err(SnapshotError::PayloadTooLarge);
    }
    let ct_len = ct.len() as u64;

    let mut out = Vec::with_capacity(SNAPSHOT_PREFIX_LEN + header_bytes.len() + 8 + ct.len());
    out.extend_from_slice(SNAPSHOT_MAGIC);
    out.extend_from_slice(&SNAPSHOT_VERSION.to_be_bytes());
    out.extend_from_slice(&header_len.to_be_bytes());
    out.extend_from_slice(&header_bytes);
    out.extend_from_slice(&ct_len.to_be_bytes());
    out.extend_from_slice(&ct);
    Ok(out)
}

/// 导出生产 `.tksnap` 加密快照（强制口令 `>= 12` 字符与默认 Argon2id 参数）。
#[allow(clippy::too_many_arguments)]
pub fn export_snapshot(
    passphrase: &str,
    scopes: &[SnapshotScope],
    records: Vec<SnapshotRecord>,
    transfer_cleared_at: Option<u64>,
    command_cleared_at: Option<u64>,
    created_at_unix_ms: i64,
) -> Result<Vec<u8>, SnapshotError> {
    validate_passphrase_len(passphrase)?;
    let kdf = KdfParams::default_production();
    let salt = random_bytes::<SALT_LEN>()?;
    let derived = derive_key_argon2id(passphrase, &salt, &kdf)?;
    encode_snapshot_inner(
        &derived,
        kdf,
        salt,
        scopes,
        records,
        transfer_cleared_at,
        command_cleared_at,
        created_at_unix_ms,
    )
}

/// 仅供单元测试使用的低成本快照导出入口。
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn export_snapshot_with_kdf_for_test(
    passphrase: &str,
    kdf: KdfParams,
    scopes: &[SnapshotScope],
    records: Vec<SnapshotRecord>,
    transfer_cleared_at: Option<u64>,
    command_cleared_at: Option<u64>,
    created_at_unix_ms: i64,
) -> Result<Vec<u8>, SnapshotError> {
    validate_passphrase_len(passphrase)?;
    let salt = random_bytes::<SALT_LEN>()?;
    let derived = derive_key_with_params_unchecked_for_test(passphrase, &salt, &kdf)?;
    encode_snapshot_inner(
        &derived,
        kdf,
        salt,
        scopes,
        records,
        transfer_cleared_at,
        command_cleared_at,
        created_at_unix_ms,
    )
}

fn parse_snapshot_frame(bytes: &[u8]) -> Result<(SnapshotPublicHeader, Vec<u8>, &[u8]), SnapshotError> {
    if bytes.len() < SNAPSHOT_PREFIX_LEN + 8 {
        return Err(SnapshotError::InvalidFormat);
    }
    if &bytes[..8] != SNAPSHOT_MAGIC {
        return Err(SnapshotError::InvalidFormat);
    }
    let version = u16::from_be_bytes([bytes[8], bytes[9]]);
    if version != SNAPSHOT_VERSION {
        return Err(SnapshotError::UnsupportedVersion);
    }
    let header_len = u32::from_be_bytes([bytes[10], bytes[11], bytes[12], bytes[13]]) as usize;
    if header_len == 0 || header_len > MAX_SNAPSHOT_HEADER_BYTES {
        return Err(SnapshotError::PayloadTooLarge);
    }
    let header_end = SNAPSHOT_PREFIX_LEN
        .checked_add(header_len)
        .ok_or(SnapshotError::PayloadTooLarge)?;
    if bytes.len() < header_end + 8 {
        return Err(SnapshotError::InvalidFormat);
    }
    let header_bytes = &bytes[SNAPSHOT_PREFIX_LEN..header_end];
    let ct_len = u64::from_be_bytes([
        bytes[header_end],
        bytes[header_end + 1],
        bytes[header_end + 2],
        bytes[header_end + 3],
        bytes[header_end + 4],
        bytes[header_end + 5],
        bytes[header_end + 6],
        bytes[header_end + 7],
    ]);
    if ct_len < TAG_LEN as u64 {
        return Err(SnapshotError::InvalidFormat);
    }
    if ct_len > MAX_SNAPSHOT_CT_BYTES {
        return Err(SnapshotError::PayloadTooLarge);
    }
    let ct_start = header_end + 8;
    let ct_len_usize = usize::try_from(ct_len).map_err(|_| SnapshotError::PayloadTooLarge)?;
    let ct_end = ct_start
        .checked_add(ct_len_usize)
        .ok_or(SnapshotError::PayloadTooLarge)?;
    if bytes.len() != ct_end {
        // 拒绝截断或尾随字节。
        return Err(SnapshotError::InvalidFormat);
    }

    let header: SnapshotPublicHeader =
        serde_json::from_slice(header_bytes).map_err(|_| SnapshotError::InvalidFormat)?;
    if header.scopes.is_empty() {
        return Err(SnapshotError::ScopeViolation);
    }
    if header.record_count > MAX_SNAPSHOT_RECORD_COUNT {
        return Err(SnapshotError::PayloadTooLarge);
    }
    let aad = build_snapshot_aad(header_len as u32, header_bytes);
    Ok((header, aad, &bytes[ct_start..ct_end]))
}

fn decrypt_snapshot_inner(
    bytes: &[u8],
    passphrase: &str,
    enforce_kdf_bounds: bool,
) -> Result<(SnapshotPublicHeader, SnapshotPlainEnvelope), SnapshotError> {
    validate_passphrase_len(passphrase)?;
    let (header, aad, ct) = parse_snapshot_frame(bytes)?;
    if enforce_kdf_bounds {
        validate_kdf_params(&header.kdf)?;
    }

    let file_id_vec = STANDARD
        .decode(header.file_id_b64.as_bytes())
        .map_err(|_| SnapshotError::InvalidFormat)?;
    let file_id: [u8; SALT_LEN] = file_id_vec
        .try_into()
        .map_err(|_| SnapshotError::InvalidFormat)?;
    let salt_vec = STANDARD
        .decode(header.salt_b64.as_bytes())
        .map_err(|_| SnapshotError::InvalidFormat)?;
    let salt: [u8; SALT_LEN] = salt_vec
        .try_into()
        .map_err(|_| SnapshotError::InvalidFormat)?;
    let nonce_vec = STANDARD
        .decode(header.nonce_b64.as_bytes())
        .map_err(|_| SnapshotError::InvalidFormat)?;
    let nonce: [u8; NONCE_LEN] = nonce_vec
        .try_into()
        .map_err(|_| SnapshotError::InvalidFormat)?;

    let derived = if enforce_kdf_bounds {
        derive_key_argon2id(passphrase, &salt, &header.kdf)?
    } else {
        #[cfg(test)]
        {
            derive_key_with_params_unchecked_for_test(passphrase, &salt, &header.kdf)?
        }
        #[cfg(not(test))]
        {
            derive_key_argon2id(passphrase, &salt, &header.kdf)?
        }
    };
    let snap_key = derive_snapshot_key(&derived, &file_id)?;
    let plain_bytes = aead_decrypt_with_nonce(&snap_key, &nonce, &aad, ct)?;

    let envelope: SnapshotPlainEnvelope =
        serde_json::from_slice(&plain_bytes).map_err(|_| SnapshotError::InvalidFormat)?;
    if envelope.records.len() != header.record_count {
        return Err(SnapshotError::IntegrityFailed);
    }
    let expected_hex = compute_body_sha256_hex(
        envelope.transfer_history_cleared_at_unix_ms,
        envelope.command_history_cleared_at_unix_ms,
        &envelope.records,
    )?;
    if !constant_time_eq(
        expected_hex.as_bytes(),
        envelope.plaintext_sha256_hex.as_bytes(),
    ) {
        return Err(SnapshotError::IntegrityFailed);
    }
    validate_records_against_scopes(&envelope.records, &header.scopes)?;

    Ok((header, envelope))
}

/// 解密并完整校验 `.tksnap` 快照（强制生产 KDF 参数边界）。
pub fn decrypt_and_verify_snapshot(
    bytes: &[u8],
    passphrase: &str,
) -> Result<(SnapshotPublicHeader, SnapshotPlainEnvelope), SnapshotError> {
    decrypt_snapshot_inner(bytes, passphrase, true)
}

/// 仅供单元测试使用的低成本 KDF 快照解密校验入口。
#[cfg(test)]
pub(crate) fn decrypt_and_verify_snapshot_unchecked_kdf_for_test(
    bytes: &[u8],
    passphrase: &str,
) -> Result<(SnapshotPublicHeader, SnapshotPlainEnvelope), SnapshotError> {
    decrypt_snapshot_inner(bytes, passphrase, false)
}

/// 本地现有记录摘要（用于生成快照 diff 预览）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SnapshotLocalSummary {
    pub id: RecordId,
    pub kind: RecordKind,
    pub content_hash_hex: String,
    pub is_host_owned: bool,
    pub has_totp: bool,
}

/// 快照冲突项（`host-owned` 凭证 `allowed_resolutions` 绝不包含 `keep_both`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotConflict {
    pub record_id: RecordId,
    pub kind: RecordKind,
    pub is_host_owned: bool,
    pub allowed_resolutions: Vec<ConflictResolution>,
    pub has_totp: bool,
    pub remote_target_hint: Option<String>,
    pub invalid_reason: Option<String>,
}

/// 快照应用阶段的用户单条冲突裁决。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotDecision {
    pub record_id: RecordId,
    pub resolution: ConflictResolution,
}

/// 快照预览结果（零秘密明文）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotPreview {
    pub preview_token: String,
    pub created_at_unix_ms: i64,
    pub scopes: Vec<SnapshotScope>,
    pub added: Vec<RecordId>,
    pub modified: Vec<RecordId>,
    pub unchanged_count: usize,
    pub conflicts: Vec<SnapshotConflict>,
    pub invalid_records: Vec<RecordId>,
}

/// 根据本地摘要与已解密快照生成零秘密 diff 预览与冲突列表。
pub fn build_snapshot_preview(
    local_records: &[SnapshotLocalSummary],
    envelope: &SnapshotPlainEnvelope,
    scopes: &[SnapshotScope],
    created_at_unix_ms: i64,
) -> Result<SnapshotPreview, SnapshotError> {
    let scopes = normalize_scopes(scopes)?;
    let local_map: BTreeMap<&str, &SnapshotLocalSummary> =
        local_records.iter().map(|r| (r.id.as_str(), r)).collect();

    let mut added = Vec::new();
    let mut modified = Vec::new();
    let mut unchanged_count = 0usize;
    let mut conflicts = Vec::new();
    let mut invalid_records = Vec::new();

    for rec in &envelope.records {
        if !record_kind_in_scopes(rec.kind, &scopes) {
            return Err(SnapshotError::ScopeViolation);
        }
        if rec.invalid_reason.is_some() {
            invalid_records.push(rec.id.clone());
            continue;
        }
        let Some(local) = local_map.get(rec.id.as_str()) else {
            added.push(rec.id.clone());
            continue;
        };
        if local.content_hash_hex == rec.content_hash_hex {
            unchanged_count += 1;
            continue;
        }
        if rec.kind == RecordKind::Credential {
            let is_host_owned = local.is_host_owned || rec.is_host_owned;
            conflicts.push(SnapshotConflict {
                record_id: rec.id.clone(),
                kind: rec.kind,
                is_host_owned,
                allowed_resolutions: allowed_resolutions_for(rec.kind, is_host_owned),
                has_totp: local.has_totp || rec.has_totp,
                remote_target_hint: rec.remote_target_hint.clone(),
                invalid_reason: rec.invalid_reason.clone(),
            });
        } else {
            modified.push(rec.id.clone());
        }
    }

    let token_bytes = random_bytes::<16>()?;
    let preview_token = STANDARD.encode(token_bytes);
    Ok(SnapshotPreview {
        preview_token,
        created_at_unix_ms,
        scopes,
        added,
        modified,
        unchanged_count,
        conflicts,
        invalid_records,
    })
}

/// 严格校验快照应用的冲突裁决集合：
/// - 必须覆盖 `preview.conflicts` 中的全部冲突项；
/// - 严禁未知 `record_id` 与重复 `record_id`；
/// - 严禁 `host-owned` 凭证选择 `keep_both`（返回 `HostOwnedKeepBothForbidden`）。
pub fn validate_snapshot_decisions(
    preview: &SnapshotPreview,
    decisions: &[SnapshotDecision],
) -> Result<BTreeMap<RecordId, ConflictResolution>, SnapshotError> {
    let expected: BTreeMap<&str, &SnapshotConflict> = preview
        .conflicts
        .iter()
        .map(|c| (c.record_id.as_str(), c))
        .collect();
    let mut resolved = BTreeMap::new();

    for decision in decisions {
        let Some(conflict) = expected.get(decision.record_id.as_str()) else {
            return Err(SnapshotError::InvalidDecisions);
        };
        if resolved.contains_key(&decision.record_id) {
            return Err(SnapshotError::InvalidDecisions);
        }
        validate_conflict_resolution(conflict.kind, conflict.is_host_owned, decision.resolution)
            .map_err(|e| match e {
                crate::sync::merge::MergeError::HostOwnedKeepBothForbidden => {
                    SnapshotError::HostOwnedKeepBothForbidden
                }
                _ => SnapshotError::InvalidDecisions,
            })?;
        resolved.insert(decision.record_id.clone(), decision.resolution);
    }

    if resolved.len() != expected.len() {
        return Err(SnapshotError::InvalidDecisions);
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn sample_bm_record() -> SnapshotRecord {
        SnapshotRecord {
            id: format!("bookmark:{}", Uuid::new_v4()),
            kind: RecordKind::Bookmark,
            deleted: false,
            content_hash_hex: sha256_hex(b"bm"),
            payload: serde_json::json!({ "name": "app_lock.json" }),
            is_host_owned: false,
            has_totp: false,
            remote_target_hint: None,
            invalid_reason: None,
        }
    }

    fn sample_cred_record(is_host_owned: bool) -> SnapshotRecord {
        SnapshotRecord {
            id: format!("credential:{}", Uuid::new_v4()),
            kind: RecordKind::Credential,
            deleted: false,
            content_hash_hex: sha256_hex(b"cred"),
            payload: serde_json::json!({ "name": "prod" }),
            is_host_owned,
            has_totp: true,
            remote_target_hint: Some(String::from("ops@10.0.0.1:22")),
            invalid_reason: None,
        }
    }

    fn sample_xfer_record() -> SnapshotRecord {
        SnapshotRecord {
            id: String::from("transfer:hk-001"),
            kind: RecordKind::TransferEvent,
            deleted: false,
            content_hash_hex: sha256_hex(b"xfer"),
            payload: serde_json::json!({ "path": "/tmp/session-restore/file" }),
            is_host_owned: false,
            has_totp: false,
            remote_target_hint: None,
            invalid_reason: None,
        }
    }

    #[test]
    fn snapshot_roundtrip_three_scopes_and_no_plaintext_hash_in_public_header() {
        let pass = "snapshot-passphrase-123";
        let kdf = KdfParams::test_kdf_params();
        let all_records = vec![sample_bm_record(), sample_cred_record(true), sample_xfer_record()];
        let all_scopes = [
            SnapshotScope::Config,
            SnapshotScope::Credentials,
            SnapshotScope::History,
        ];

        let blob = export_snapshot_with_kdf_for_test(
            pass,
            kdf.clone(),
            &all_scopes,
            all_records.clone(),
            Some(12345),
            None,
            1_790_000_000_000,
        )
        .expect("export ok");

        // 公开头字节扫描断言：绝不含 plaintext_sha256_hex！
        let header_len = u32::from_be_bytes([blob[10], blob[11], blob[12], blob[13]]) as usize;
        let header_bytes = &blob[SNAPSHOT_PREFIX_LEN..SNAPSHOT_PREFIX_LEN + header_len];
        let header_str = std::str::from_utf8(header_bytes).expect("utf8 header");
        assert!(!header_str.contains("plaintext_sha256_hex"));

        let (hdr, env) =
            decrypt_and_verify_snapshot_unchecked_kdf_for_test(&blob, pass).expect("decrypt ok");
        assert_eq!(hdr.record_count, 3);
        assert_eq!(env.records, all_records);
        assert_eq!(env.transfer_history_cleared_at_unix_ms, Some(12345));

        // 越界 scope 混入拒绝。
        assert_eq!(
            export_snapshot_with_kdf_for_test(
                pass,
                kdf.clone(),
                &[SnapshotScope::Config],
                vec![sample_cred_record(false)],
                None,
                None,
                0,
            ),
            Err(SnapshotError::ScopeViolation)
        );

        // Setting 墓碑拒绝。
        let setting_tomb = SnapshotRecord {
            id: String::from("setting:theme"),
            kind: RecordKind::Setting,
            deleted: true,
            content_hash_hex: sha256_hex(b"setting-tomb"),
            payload: serde_json::json!({}),
            is_host_owned: false,
            has_totp: false,
            remote_target_hint: None,
            invalid_reason: None,
        };
        assert_eq!(
            export_snapshot_with_kdf_for_test(
                pass,
                kdf,
                &[SnapshotScope::Config],
                vec![setting_tomb],
                None,
                None,
                0,
            ),
            Err(SnapshotError::InvalidFormat)
        );
    }

    #[test]
    fn snapshot_rejects_wrong_pass_tamper_future_version_and_bomb_headers() {
        let pass = "snapshot-passphrase-123";
        let blob = export_snapshot_with_kdf_for_test(
            pass,
            KdfParams::test_kdf_params(),
            &[SnapshotScope::Config],
            vec![sample_bm_record()],
            None,
            None,
            0,
        )
        .expect("export ok");

        // 错口令拒绝。
        assert_eq!(
            decrypt_and_verify_snapshot_unchecked_kdf_for_test(&blob, "wrong-passphrase-999"),
            Err(SnapshotError::DecryptFailed)
        );

        // 生产校验拒绝低成本测试 KDF（防降级）。
        assert_eq!(
            decrypt_and_verify_snapshot(&blob, pass),
            Err(SnapshotError::InvalidKdfParams)
        );

        // 篡改密文 / 头均拒绝。
        let mut bad_ct = blob.clone();
        let last = bad_ct.len() - 1;
        bad_ct[last] ^= 1;
        assert!(decrypt_and_verify_snapshot_unchecked_kdf_for_test(&bad_ct, pass).is_err());
        let mut bad_hdr = blob.clone();
        bad_hdr[20] ^= 1;
        assert!(decrypt_and_verify_snapshot_unchecked_kdf_for_test(&bad_hdr, pass).is_err());

        // 未来版本拒绝。
        let mut v2 = blob.clone();
        v2[8] = 0;
        v2[9] = 2;
        assert_eq!(
            decrypt_and_verify_snapshot_unchecked_kdf_for_test(&v2, pass),
            Err(SnapshotError::UnsupportedVersion)
        );

        // 公开头 record_count 炸弹拒绝。
        let bomb_header = serde_json::json!({
            "file_id_b64": STANDARD.encode([0u8; 16]),
            "created_at_unix_ms": 0,
            "scopes": ["config"],
            "kdf": KdfParams::default_production(),
            "salt_b64": STANDARD.encode([0u8; 16]),
            "nonce_b64": STANDARD.encode([0u8; 24]),
            "record_count": MAX_SNAPSHOT_RECORD_COUNT + 1,
        });
        let bh = serde_json::to_vec(&bomb_header).unwrap();
        let mut bomb = Vec::new();
        bomb.extend_from_slice(SNAPSHOT_MAGIC);
        bomb.extend_from_slice(&SNAPSHOT_VERSION.to_be_bytes());
        bomb.extend_from_slice(&(bh.len() as u32).to_be_bytes());
        bomb.extend_from_slice(&bh);
        bomb.extend_from_slice(&32u64.to_be_bytes());
        bomb.extend_from_slice(&[0u8; 32]);
        assert_eq!(
            decrypt_and_verify_snapshot(&bomb, pass),
            Err(SnapshotError::PayloadTooLarge)
        );

        // 尾随字节拒绝。
        let mut trailing = blob.clone();
        trailing.push(0xAA);
        assert_eq!(
            decrypt_and_verify_snapshot_unchecked_kdf_for_test(&trailing, pass),
            Err(SnapshotError::InvalidFormat)
        );
    }

    #[test]
    fn snapshot_preview_and_decisions_enforce_completeness_and_forbid_host_owned_keep_both() {
        let ho = sample_cred_record(true);
        let shared = sample_cred_record(false);
        let bm = sample_bm_record();
        let env = SnapshotPlainEnvelope {
            plaintext_sha256_hex: String::new(),
            transfer_history_cleared_at_unix_ms: None,
            command_history_cleared_at_unix_ms: None,
            records: vec![ho.clone(), shared.clone(), bm.clone()],
        };
        let local = vec![
            SnapshotLocalSummary {
                id: ho.id.clone(),
                kind: RecordKind::Credential,
                content_hash_hex: sha256_hex(b"local-ho"),
                is_host_owned: true,
                has_totp: false,
            },
            SnapshotLocalSummary {
                id: shared.id.clone(),
                kind: RecordKind::Credential,
                content_hash_hex: sha256_hex(b"local-shared"),
                is_host_owned: false,
                has_totp: false,
            },
        ];

        let preview = build_snapshot_preview(
            &local,
            &env,
            &[SnapshotScope::Config, SnapshotScope::Credentials],
            100,
        )
        .expect("preview ok");
        assert_eq!(preview.added, vec![bm.id.clone()]);
        assert_eq!(preview.conflicts.len(), 2);

        // 缺决策拒绝。
        assert_eq!(
            validate_snapshot_decisions(
                &preview,
                &[SnapshotDecision {
                    record_id: ho.id.clone(),
                    resolution: ConflictResolution::KeepLocal,
                }],
            ),
            Err(SnapshotError::InvalidDecisions)
        );

        // 重复决策拒绝。
        assert_eq!(
            validate_snapshot_decisions(
                &preview,
                &[
                    SnapshotDecision {
                        record_id: ho.id.clone(),
                        resolution: ConflictResolution::KeepLocal,
                    },
                    SnapshotDecision {
                        record_id: ho.id.clone(),
                        resolution: ConflictResolution::KeepRemote,
                    },
                ],
            ),
            Err(SnapshotError::InvalidDecisions)
        );

        // 未知 ID 拒绝。
        assert_eq!(
            validate_snapshot_decisions(
                &preview,
                &[
                    SnapshotDecision {
                        record_id: ho.id.clone(),
                        resolution: ConflictResolution::KeepLocal,
                    },
                    SnapshotDecision {
                        record_id: shared.id.clone(),
                        resolution: ConflictResolution::KeepBoth,
                    },
                    SnapshotDecision {
                        record_id: String::from("credential:unknown"),
                        resolution: ConflictResolution::KeepLocal,
                    },
                ],
            ),
            Err(SnapshotError::InvalidDecisions)
        );

        // host-owned 选 keep_both 硬拒。
        assert_eq!(
            validate_snapshot_decisions(
                &preview,
                &[
                    SnapshotDecision {
                        record_id: ho.id.clone(),
                        resolution: ConflictResolution::KeepBoth,
                    },
                    SnapshotDecision {
                        record_id: shared.id.clone(),
                        resolution: ConflictResolution::KeepBoth,
                    },
                ],
            ),
            Err(SnapshotError::HostOwnedKeepBothForbidden)
        );

        // 完整合法裁决通过。
        let ok = validate_snapshot_decisions(
            &preview,
            &[
                SnapshotDecision {
                    record_id: ho.id.clone(),
                    resolution: ConflictResolution::KeepRemote,
                },
                SnapshotDecision {
                    record_id: shared.id.clone(),
                    resolution: ConflictResolution::KeepBoth,
                },
            ],
        )
        .expect("decisions valid");
        assert_eq!(ok.len(), 2);
    }
}
