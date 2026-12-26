//! Phase 2c GitHub 私密 Gist 包级分片异步同步适配器与 `TKGST1\0` 编解码实现。
//!
//! 安全边界（严格闭环 Rev.2 `F-1` / `F-2` / `F-3` / `F-7` / `F-8`）：
//! - 仅允许 Secret（`public: false`）Gist；缺失/非布尔/`true` 一律 fail-closed 返 `PublicGistRejected` 且禁写；
//! - 任一 `tk_*` 文件返回 `truncated: true`（或非布尔）一律 fail-closed 返 `Corrupt`，绝不请求 `raw_url`；
//! - 固定 `redirect::Policy::none()`（通过 `http_client::build_hardened_client`），任意 `3xx` 拒收返 `Unsupported`；
//! - `Authorization: Bearer <token>` 经 `Zeroizing` 包裹与 `set_sensitive(true)`，`Debug` 严格脱敏；
//! - 错误响应（含 `403` / `422` / `429`）仅依状态码与响应头判定，零正文解析、零正文回显；
//! - **CRIME/BREACH 防护**：`plain_section`（仅非凭证）先 gzip 压缩；`sealed_cred_section`（仅凭证）
//!   独立 `TKREC1\0\0` 帧绝不入 gzip 流；整帧 `outer_plain` 按 `4 KiB` 桶零填充遮蔽单凭证微幅波动；
//! - 外层 `TKGST1\0` 经冻结 **HKDF #7** + 含 `version(u16 BE)` 的 `TKGSTB1\0` AAD 加密并按 `525 KiB` 分片；
//! - 增量同步基于本次 `GET` 旧本机包 + `pending_pushes` 合并重打包；`vault_locked == true` 保留全部旧凭证帧；
//! - 废弃尾片 `null` 清理严格白名单：仅匹配本次 `GET` 返回键中的 `^tk_dev_<self_hex32>_p\d{3}\.b64$`
//!   且序号 `>= new_total_chunks`，绝不碰他人/非 `tk_*`/`tk_space.b64`。

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read as _;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use reqwest::header::{self, HeaderMap, HeaderValue};
use reqwest::{Client, Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::credentials::constant_time_eq;
use crate::sync::crypto::{
    DEV_MAN_HEADER_LEN, DeviceKeypair, KEY_LEN, MAX_DEV_MANIFEST_BYTES, MIN_RECORD_CT_LEN,
    NONCE_LEN, aead_decrypt_with_nonce, aead_encrypt_with_nonce, derive_gist_bundle_key,
    random_bytes, verify_signature,
};
use crate::sync::engine::{
    DeviceManifestBody, DeviceRecordRef, PulledRecord, PushedRecordInfo, REC_HEADER_LEN,
    RemoteSpaceManifestIssue, SyncEngineError, SyncRoundInput, SyncRoundOutput,
    SyncRunOutcomeStatus, decode_device_manifest, decode_pubkey_32, decode_record_envelope,
    encode_device_manifest, format_redacted_summary, merge_space_manifests, open_record_object,
    record_object_rel_path, seal_record_object, validate_device_record_ref,
};
use crate::sync::http_client::{
    MAX_RECORD_ENVELOPE_BYTES, MAX_RETRY_AFTER_SECS, PROBE_TIMEOUT_SECS, REQUEST_TIMEOUT_SECS,
    build_hardened_client, extract_etag, hex_lower, parse_retry_after_secs, read_body_bounded,
    validate_endpoint_url,
};
use crate::sync::model::{
    DeviceId, DeviceReplicaFingerprints, RecordId, RecordKind, Revision, SpaceManifest,
    SyncModelError, compute_content_hash, decode_base64_standard, decode_manifest_envelope,
    encode_base64_standard, encode_manifest_envelope,
};
use crate::sync::replicas::{
    DEFAULT_GITHUB_GIST_API_BASE_URL, canonical_gist_fingerprint, validate_gist_id,
    validate_gist_token,
};
use crate::sync::scheduler::{
    ReplicaCapabilities, ReplicaKind, ReplicaProbeResult, SyncAdapterError,
};

/// GitHub REST API 固定版本头。
pub const GIST_API_VERSION: &str = "2022-11-28";
/// GitHub REST API 固定 `User-Agent`。
pub const GIST_USER_AGENT: &str = "TKtermial-Sync/1.0";
/// 空间清单文件名（Base64 编码的 `TKMAN1\0`）。
pub const GIST_SPACE_FILE_NAME: &str = "tk_space.b64";
/// 单分片原始密文上限（`525 KiB` → Base64 `<= 700 KiB`，安全低于 GitHub `1 MiB` 截断线）。
pub const GIST_CHUNK_RAW_BYTES: usize = 525 * 1024;
/// 单设备最大分片数（外层密文 raw 上限 `16.8 MiB`）。
pub const GIST_MAX_CHUNKS: usize = 32;
/// 外层密文整包硬上限（`32 * 525 KiB = 16.8 MiB`）。
pub const GIST_MAX_BUNDLE_RAW_BYTES: usize = GIST_MAX_CHUNKS * GIST_CHUNK_RAW_BYTES;
/// `plain_section` 解压后硬上限（`16 MiB`，防 zip bomb）。
pub const GIST_MAX_UNCOMPRESSED_BYTES: usize = 16 * 1024 * 1024;
/// 单次 `GET /gists/<id>` 流式响应体硬上限（`32 MiB`）。
pub const GIST_MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
/// 整帧 `outer_plain` 桶填充粒度（`4 KiB`）。
pub const GIST_PAD_BUCKET_BYTES: usize = 4096;
/// 错误响应丢弃上限（`64 KiB`；严禁解析/回显正文）。
pub const GIST_MAX_ERROR_BODY_BYTES: usize = 64 * 1024;

/// `TKGST1\0` 外层已签名分片索引头魔数（7 字节）。
pub const GIST_BUNDLE_MAGIC: &[u8; 7] = b"TKGST1\0";
/// `TKGST1\0` 外层分片索引头版本。
pub const GIST_BUNDLE_VERSION: u16 = 1;
/// `TKGST1\0` 固定头长度：`7 + 2 + 16 + 16 + 8 + 8 + 4 + 4 + 32 = 97`。
pub const GIST_BUNDLE_HEADER_FIXED_LEN: usize = 7 + 2 + 16 + 16 + 8 + 8 + 4 + 4 + 32;
/// `TKGST1\0` Ed25519 签名长度。
pub const GIST_SIG_LEN: usize = 64;
/// 外层 AEAD AAD 前缀（8 字节）。
pub const GIST_BUNDLE_AAD_MAGIC: &[u8; 8] = b"TKGSTB1\0";
/// `inner_frame` 魔数（8 字节）。
pub const GIST_PLAIN_MAGIC: &[u8; 8] = b"TKGSTP1\0";

const GIST_ACCEPT_HEADER: &str = "application/vnd.github+json";
const GIST_HEADER_API_VERSION: &str = "x-github-api-version";
const GIST_HEADER_RATELIMIT_REMAINING: &str = "x-ratelimit-remaining";
const GIST_HEADER_RATELIMIT_RESET: &str = "x-ratelimit-reset";
const GIST_BUNDLE_AAD_LEN: usize = 8 + 2 + 16 + 16 + 8 + 8;

/// 返回 Gist 副本固定能力声明。
pub fn gist_capabilities() -> ReplicaCapabilities {
    ReplicaCapabilities {
        supports_conditional_write: false,
        supports_etag: true,
        supports_pagination: false,
        supports_rate_limit_hint: true,
        supports_directory_listing: false,
        binary_safe: false,
        auth_schemes: vec![String::from("bearer")],
    }
}

/// 生成设备分片索引头文件名：`tk_dev_<dev_hex32>_idx.b64`。
pub fn gist_device_idx_file_name(device_id: DeviceId) -> String {
    format!("tk_dev_{}_idx.b64", hex_lower(device_id.as_bytes()))
}

/// 生成设备分片文件名：`tk_dev_<dev_hex32>_pNNN.b64`。
pub fn gist_device_chunk_file_name(device_id: DeviceId, chunk_idx: usize) -> String {
    format!(
        "tk_dev_{}_p{chunk_idx:03}.b64",
        hex_lower(device_id.as_bytes())
    )
}

fn is_lower_hex_32(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse_device_idx_file_name(name: &str) -> Option<DeviceId> {
    let rest = name.strip_prefix("tk_dev_")?;
    let hex = rest.strip_suffix("_idx.b64")?;
    if !is_lower_hex_32(hex) {
        return None;
    }
    Uuid::parse_str(hex).ok()
}

fn parse_device_chunk_index(name: &str, dev_hex32: &str) -> Option<usize> {
    let prefix = format!("tk_dev_{dev_hex32}_p");
    let rest = name.strip_prefix(&prefix)?;
    let digits = rest.strip_suffix(".b64")?;
    if digits.len() != 3 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<usize>().ok()
}

/// 废弃尾片 `null` 清理严格白名单（闭环 `F-2`）：
/// 仅从本次 `GET /gists/<id>` 实际返回的文件键集合中筛选精确匹配
/// `^tk_dev_<self_hex32>_p\d{3}\.b64$` 且序号 `>= new_total_chunks` 的键；
/// 绝不触碰他人分片、非 `tk_*` 用户文件、`idx` 或 `tk_space.b64`。
pub fn collect_stale_self_chunk_deletions(
    remote_files: &BTreeSet<String>,
    self_hex32: &str,
    new_total_chunks: usize,
) -> Vec<String> {
    if !is_lower_hex_32(self_hex32) {
        return Vec::new();
    }
    let mut out = Vec::new();
    for key in remote_files {
        if let Some(idx) = parse_device_chunk_index(key, self_hex32)
            && idx >= new_total_chunks
        {
            out.push(key.clone());
        }
    }
    out
}

/// 构建 `TKGSTB1\0` 外层 AEAD AAD（纳入 `version(u16 BE)`，`F-3`）。
pub fn build_gist_bundle_aad(
    version: u16,
    space_id: Uuid,
    device_id: DeviceId,
    key_epoch: u64,
    manifest_seq: u64,
) -> [u8; GIST_BUNDLE_AAD_LEN] {
    let mut aad = [0u8; GIST_BUNDLE_AAD_LEN];
    aad[0..8].copy_from_slice(GIST_BUNDLE_AAD_MAGIC);
    aad[8..10].copy_from_slice(&version.to_be_bytes());
    aad[10..26].copy_from_slice(space_id.as_bytes());
    aad[26..42].copy_from_slice(device_id.as_bytes());
    aad[42..50].copy_from_slice(&key_epoch.to_be_bytes());
    aad[50..58].copy_from_slice(&manifest_seq.to_be_bytes());
    aad
}

/// `plain_section` 单条非凭证记录（`deny_unknown_fields`，`Debug` 脱敏明文）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GistPlainRecord {
    pub entry: DeviceRecordRef,
    pub plaintext_b64: String,
}

impl std::fmt::Debug for GistPlainRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GistPlainRecord")
            .field("entry", &self.entry)
            .field("plaintext_b64_len", &self.plaintext_b64.len())
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct GistPlainSection {
    records: Vec<GistPlainRecord>,
}

/// 已解析的 `TKGST1\0` 外层分片索引头。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedGistBundleHeader {
    pub version: u16,
    pub space_id: Uuid,
    pub device_id: DeviceId,
    pub key_epoch: u64,
    pub manifest_seq: u64,
    pub total_chunks: usize,
    pub raw_encrypted_len: usize,
    pub bundle_sha256: [u8; 32],
    pub chunk_sha256s: Vec<[u8; 32]>,
}

/// 已编码并签名的 `TKGST1\0` 整包分片产物。
#[derive(Clone, Debug)]
pub struct EncodedGistBundle {
    pub idx_bytes: Vec<u8>,
    pub idx_sha256: [u8; 32],
    pub chunks: Vec<Vec<u8>>,
    pub manifest_seq: u64,
}

/// 已验签、重组并解密的 `TKGST1\0` 整包内容（`Debug` 脱敏明文与凭据）。
pub struct DecodedGistBundle {
    pub header: ParsedGistBundleHeader,
    pub idx_sha256: [u8; 32],
    pub inner_body: DeviceManifestBody,
    pub plain_records: BTreeMap<RecordId, GistPlainRecord>,
    pub sealed_creds: BTreeMap<RecordId, (DeviceRecordRef, Vec<u8>)>,
    pub opened_creds: BTreeMap<RecordId, (DeviceRecordRef, Zeroizing<Vec<u8>>)>,
}

impl std::fmt::Debug for DecodedGistBundle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DecodedGistBundle")
            .field("header", &self.header)
            .field("plain_record_count", &self.plain_records.len())
            .field("sealed_cred_count", &self.sealed_creds.len())
            .field("opened_cred_count", &self.opened_creds.len())
            .field("payloads", &"<redacted>")
            .finish()
    }
}

/// 计算向上对齐到 `GIST_PAD_BUCKET_BYTES` 的长度。
fn ceil_pad_bucket(len: usize) -> Option<usize> {
    let rem = len % GIST_PAD_BUCKET_BYTES;
    if rem == 0 {
        Some(len)
    } else {
        len.checked_add(GIST_PAD_BUCKET_BYTES - rem)
    }
}

/// 解析 `TKGST1\0` 外层分片索引头（严格长度与无尾随校验）。
pub fn parse_gist_bundle_header(bytes: &[u8]) -> Result<ParsedGistBundleHeader, SyncAdapterError> {
    let min_len = GIST_BUNDLE_HEADER_FIXED_LEN + 32 + GIST_SIG_LEN;
    let max_len = GIST_BUNDLE_HEADER_FIXED_LEN + GIST_MAX_CHUNKS * 32 + GIST_SIG_LEN;
    if bytes.len() < min_len || bytes.len() > max_len {
        return Err(SyncAdapterError::Corrupt);
    }
    if &bytes[0..7] != GIST_BUNDLE_MAGIC {
        return Err(SyncAdapterError::Corrupt);
    }
    let version = u16::from_be_bytes([bytes[7], bytes[8]]);
    if version != GIST_BUNDLE_VERSION {
        return Err(SyncAdapterError::Unsupported);
    }
    let space_id = Uuid::from_slice(&bytes[9..25]).map_err(|_| SyncAdapterError::Corrupt)?;
    let device_id = Uuid::from_slice(&bytes[25..41]).map_err(|_| SyncAdapterError::Corrupt)?;
    let key_epoch = u64::from_be_bytes(
        bytes[41..49]
            .try_into()
            .map_err(|_| SyncAdapterError::Corrupt)?,
    );
    let manifest_seq = u64::from_be_bytes(
        bytes[49..57]
            .try_into()
            .map_err(|_| SyncAdapterError::Corrupt)?,
    );
    let total_chunks = u32::from_be_bytes(
        bytes[57..61]
            .try_into()
            .map_err(|_| SyncAdapterError::Corrupt)?,
    ) as usize;
    if !(1..=GIST_MAX_CHUNKS).contains(&total_chunks) {
        return Err(SyncAdapterError::Corrupt);
    }
    let expected_len = GIST_BUNDLE_HEADER_FIXED_LEN
        .checked_add(total_chunks.checked_mul(32).ok_or(SyncAdapterError::Corrupt)?)
        .and_then(|n| n.checked_add(GIST_SIG_LEN))
        .ok_or(SyncAdapterError::Corrupt)?;
    // 严格拒绝截断或尾随字节。
    if bytes.len() != expected_len {
        return Err(SyncAdapterError::Corrupt);
    }
    let raw_encrypted_len = u32::from_be_bytes(
        bytes[61..65]
            .try_into()
            .map_err(|_| SyncAdapterError::Corrupt)?,
    ) as usize;
    if !(MIN_RECORD_CT_LEN..=GIST_MAX_BUNDLE_RAW_BYTES).contains(&raw_encrypted_len) {
        return Err(SyncAdapterError::Corrupt);
    }
    if raw_encrypted_len.div_ceil(GIST_CHUNK_RAW_BYTES) != total_chunks {
        return Err(SyncAdapterError::Corrupt);
    }
    let mut bundle_sha256 = [0u8; 32];
    bundle_sha256.copy_from_slice(&bytes[65..97]);
    let mut chunk_sha256s = Vec::with_capacity(total_chunks);
    let mut cursor = 97usize;
    for _ in 0..total_chunks {
        let mut h = [0u8; 32];
        h.copy_from_slice(&bytes[cursor..cursor + 32]);
        chunk_sha256s.push(h);
        cursor += 32;
    }
    Ok(ParsedGistBundleHeader {
        version,
        space_id,
        device_id,
        key_epoch,
        manifest_seq,
        total_chunks,
        raw_encrypted_len,
        bundle_sha256,
        chunk_sha256s,
    })
}

/// 验签并执行 `space_id`/`device_id`/吊销/防回放/防分叉校验（哈希口径唯一为外层 `TKGST1\0` `idx` SHA-256）。
#[allow(clippy::too_many_arguments)]
pub fn verify_gist_bundle_header(
    idx_bytes: &[u8],
    expected_space_id: Uuid,
    expected_device_id: DeviceId,
    pubkey: &[u8; 32],
    revoked_devices: &BTreeSet<DeviceId>,
    last_accepted_seq: Option<u64>,
    last_accepted_idx_hash: Option<[u8; 32]>,
) -> Result<(ParsedGistBundleHeader, [u8; 32]), SyncEngineError> {
    if revoked_devices.contains(&expected_device_id) {
        return Err(SyncEngineError::DeviceRevoked);
    }
    let header = parse_gist_bundle_header(idx_bytes).map_err(|_| SyncEngineError::Corrupt)?;
    if header.space_id != expected_space_id || header.device_id != expected_device_id {
        return Err(SyncEngineError::SpaceMismatch);
    }
    let signed_end = idx_bytes
        .len()
        .checked_sub(GIST_SIG_LEN)
        .ok_or(SyncEngineError::Corrupt)?;
    verify_signature(pubkey, &idx_bytes[..signed_end], &idx_bytes[signed_end..])?;
    let idx_sha256 = compute_content_hash(idx_bytes);
    if let Some(prev_seq) = last_accepted_seq {
        if header.manifest_seq < prev_seq {
            return Err(SyncEngineError::ManifestReplay);
        }
        if header.manifest_seq == prev_seq
            && let Some(prev_hash) = last_accepted_idx_hash
            && !constant_time_eq(&idx_sha256, &prev_hash)
        {
            return Err(SyncEngineError::ManifestFork);
        }
    }
    Ok((header, idx_sha256))
}

/// 编码并签名 `TKGST1\0` 整包分片（非凭证先 gzip、凭证独立 `TKREC1\0\0` 禁入 gzip、整帧 `4 KiB` 桶填充）。
#[allow(clippy::too_many_arguments)]
pub fn encode_gist_bundle(
    root_key: &[u8; KEY_LEN],
    keypair: &DeviceKeypair,
    space_id: Uuid,
    device_id: DeviceId,
    key_epoch: u64,
    manifest_seq: u64,
    device_display_name: &str,
    local_fingerprints: &DeviceReplicaFingerprints,
    now_unix_ms: i64,
    plain_records: &BTreeMap<RecordId, GistPlainRecord>,
    sealed_creds: &BTreeMap<RecordId, (DeviceRecordRef, Vec<u8>)>,
) -> Result<EncodedGistBundle, SyncAdapterError> {
    let mut union_refs: BTreeMap<RecordId, DeviceRecordRef> = BTreeMap::new();
    let mut plain_vec = Vec::with_capacity(plain_records.len());

    for (id, rec) in plain_records {
        if rec.entry.id != *id {
            return Err(SyncAdapterError::Corrupt);
        }
        if rec.entry.kind == RecordKind::Credential {
            return Err(SyncAdapterError::Corrupt);
        }
        if rec.entry.kind == RecordKind::Setting && rec.entry.deleted {
            return Err(SyncAdapterError::Corrupt);
        }
        if rec.entry.key_epoch > key_epoch {
            return Err(SyncAdapterError::Corrupt);
        }
        validate_device_record_ref(&rec.entry).map_err(|_| SyncAdapterError::Corrupt)?;
        if union_refs.insert(id.clone(), rec.entry.clone()).is_some() {
            return Err(SyncAdapterError::Corrupt);
        }
        plain_vec.push(rec.clone());
    }

    let mut cred_frames: Vec<&[u8]> = Vec::with_capacity(sealed_creds.len());
    for (id, (entry, frame)) in sealed_creds {
        if entry.id != *id || entry.kind != RecordKind::Credential {
            return Err(SyncAdapterError::Corrupt);
        }
        if entry.key_epoch > key_epoch {
            return Err(SyncAdapterError::Corrupt);
        }
        validate_device_record_ref(entry).map_err(|_| SyncAdapterError::Corrupt)?;
        decode_record_envelope(frame, entry.key_epoch).map_err(|_| SyncAdapterError::Corrupt)?;
        if union_refs.insert(id.clone(), entry.clone()).is_some() {
            // plain_section 与 sealed_cred_section 必须严格互斥。
            return Err(SyncAdapterError::Corrupt);
        }
        cred_frames.push(frame.as_slice());
    }

    // 1. plain_section 序列化与硬上限检查（仅非凭证）。
    let plain_section = GistPlainSection { records: plain_vec };
    let plain_json =
        Zeroizing::new(serde_json::to_vec(&plain_section).map_err(|_| SyncAdapterError::Corrupt)?);
    if plain_json.len() > GIST_MAX_UNCOMPRESSED_BYTES {
        return Err(SyncAdapterError::PayloadTooLarge);
    }

    // 2. 非凭证先 gzip 压缩（凭证严禁进入 gzip 流）。
    let mut encoder = GzEncoder::new(Vec::new(), Compression::new(6));
    std::io::Write::write_all(&mut encoder, &plain_json).map_err(|_| SyncAdapterError::Corrupt)?;
    let gz_bytes = encoder.finish().map_err(|_| SyncAdapterError::Corrupt)?;
    if gz_bytes.len() > GIST_MAX_BUNDLE_RAW_BYTES {
        return Err(SyncAdapterError::PayloadTooLarge);
    }

    // 3. 编码内层 TKDEV1\0 设备清单。
    let inner_body = DeviceManifestBody {
        updated_at_unix_ms: now_unix_ms,
        device_display_name: device_display_name.to_string(),
        auto_replica_fingerprints: local_fingerprints.auto.iter().cloned().collect(),
        delayed_replica_fingerprints: local_fingerprints.delayed.iter().cloned().collect(),
        records: union_refs.into_values().collect(),
    };
    let tkdev1_bytes = encode_device_manifest(
        root_key,
        keypair,
        space_id,
        device_id,
        key_epoch,
        manifest_seq,
        &inner_body,
    )
    .map_err(|e| match e {
        SyncEngineError::Crypto => SyncAdapterError::PayloadTooLarge,
        _ => SyncAdapterError::Corrupt,
    })?;
    if tkdev1_bytes.len() > MAX_DEV_MANIFEST_BYTES {
        return Err(SyncAdapterError::PayloadTooLarge);
    }

    // 4. 校验 inner_frame 与整帧 4 KiB 桶填充总长度。
    let mut inner_len = GIST_PLAIN_MAGIC
        .len()
        .checked_add(4)
        .and_then(|n| n.checked_add(gz_bytes.len()))
        .and_then(|n| n.checked_add(4))
        .and_then(|n| n.checked_add(tkdev1_bytes.len()))
        .and_then(|n| n.checked_add(4))
        .ok_or(SyncAdapterError::PayloadTooLarge)?;
    for frame in &cred_frames {
        if frame.len() > MAX_RECORD_ENVELOPE_BYTES {
            return Err(SyncAdapterError::PayloadTooLarge);
        }
        inner_len = inner_len
            .checked_add(4)
            .and_then(|n| n.checked_add(frame.len()))
            .ok_or(SyncAdapterError::PayloadTooLarge)?;
    }
    let unpadded_outer = 4usize
        .checked_add(inner_len)
        .ok_or(SyncAdapterError::PayloadTooLarge)?;
    let padded_len =
        ceil_pad_bucket(unpadded_outer).ok_or(SyncAdapterError::PayloadTooLarge)?;
    let expected_ct_len = padded_len
        .checked_add(MIN_RECORD_CT_LEN)
        .ok_or(SyncAdapterError::PayloadTooLarge)?;
    if expected_ct_len > GIST_MAX_BUNDLE_RAW_BYTES {
        return Err(SyncAdapterError::PayloadTooLarge);
    }

    let inner_len_u32 = u32::try_from(inner_len).map_err(|_| SyncAdapterError::PayloadTooLarge)?;
    let gz_len_u32 = u32::try_from(gz_bytes.len()).map_err(|_| SyncAdapterError::PayloadTooLarge)?;
    let tkdev1_len_u32 =
        u32::try_from(tkdev1_bytes.len()).map_err(|_| SyncAdapterError::PayloadTooLarge)?;
    let cred_count_u32 =
        u32::try_from(cred_frames.len()).map_err(|_| SyncAdapterError::PayloadTooLarge)?;

    let mut outer_plain = Zeroizing::new(Vec::with_capacity(padded_len));
    outer_plain.extend_from_slice(&inner_len_u32.to_be_bytes());
    outer_plain.extend_from_slice(GIST_PLAIN_MAGIC);
    outer_plain.extend_from_slice(&gz_len_u32.to_be_bytes());
    outer_plain.extend_from_slice(&gz_bytes);
    outer_plain.extend_from_slice(&tkdev1_len_u32.to_be_bytes());
    outer_plain.extend_from_slice(&tkdev1_bytes);
    outer_plain.extend_from_slice(&cred_count_u32.to_be_bytes());
    for frame in &cred_frames {
        let flen = u32::try_from(frame.len()).map_err(|_| SyncAdapterError::PayloadTooLarge)?;
        outer_plain.extend_from_slice(&flen.to_be_bytes());
        outer_plain.extend_from_slice(frame);
    }
    debug_assert_eq!(outer_plain.len(), unpadded_outer);
    outer_plain.resize(padded_len, 0x00);

    // 5. 先 CSPRNG 生成 24B nonce，再以 HKDF #7 派生外层密钥并 AEAD 加密。
    let nonce = random_bytes::<NONCE_LEN>().map_err(|_| SyncAdapterError::Corrupt)?;
    let key = derive_gist_bundle_key(root_key, &nonce, space_id, key_epoch, device_id)
        .map_err(|_| SyncAdapterError::Corrupt)?;
    let aad = build_gist_bundle_aad(
        GIST_BUNDLE_VERSION,
        space_id,
        device_id,
        key_epoch,
        manifest_seq,
    );
    let ct_and_tag = aead_encrypt_with_nonce(&key, &nonce, &aad, &outer_plain)
        .map_err(|_| SyncAdapterError::Corrupt)?;

    let mut bundle_ct = Vec::with_capacity(NONCE_LEN + ct_and_tag.len());
    bundle_ct.extend_from_slice(&nonce);
    bundle_ct.extend_from_slice(&ct_and_tag);
    if bundle_ct.len() > GIST_MAX_BUNDLE_RAW_BYTES {
        return Err(SyncAdapterError::PayloadTooLarge);
    }

    // 6. 分片与构造 TKGST1\0 索引头并 Ed25519 签名。
    let total_chunks = bundle_ct.len().div_ceil(GIST_CHUNK_RAW_BYTES);
    if !(1..=GIST_MAX_CHUNKS).contains(&total_chunks) {
        return Err(SyncAdapterError::PayloadTooLarge);
    }
    let bundle_sha256 = compute_content_hash(&bundle_ct);
    let mut chunks = Vec::with_capacity(total_chunks);
    let mut chunk_sha256s = Vec::with_capacity(total_chunks);
    for slice in bundle_ct.chunks(GIST_CHUNK_RAW_BYTES) {
        chunk_sha256s.push(compute_content_hash(slice));
        chunks.push(slice.to_vec());
    }

    let raw_len_u32 =
        u32::try_from(bundle_ct.len()).map_err(|_| SyncAdapterError::PayloadTooLarge)?;
    let total_chunks_u32 =
        u32::try_from(total_chunks).map_err(|_| SyncAdapterError::PayloadTooLarge)?;

    let idx_total_len = GIST_BUNDLE_HEADER_FIXED_LEN + total_chunks * 32 + GIST_SIG_LEN;
    let mut idx_bytes = Vec::with_capacity(idx_total_len);
    idx_bytes.extend_from_slice(GIST_BUNDLE_MAGIC);
    idx_bytes.extend_from_slice(&GIST_BUNDLE_VERSION.to_be_bytes());
    idx_bytes.extend_from_slice(space_id.as_bytes());
    idx_bytes.extend_from_slice(device_id.as_bytes());
    idx_bytes.extend_from_slice(&key_epoch.to_be_bytes());
    idx_bytes.extend_from_slice(&manifest_seq.to_be_bytes());
    idx_bytes.extend_from_slice(&total_chunks_u32.to_be_bytes());
    idx_bytes.extend_from_slice(&raw_len_u32.to_be_bytes());
    idx_bytes.extend_from_slice(&bundle_sha256);
    for h in &chunk_sha256s {
        idx_bytes.extend_from_slice(h);
    }
    let sig = keypair
        .sign(&idx_bytes)
        .map_err(|_| SyncAdapterError::Corrupt)?;
    idx_bytes.extend_from_slice(&sig);
    debug_assert_eq!(idx_bytes.len(), idx_total_len);

    let idx_sha256 = compute_content_hash(&idx_bytes);
    Ok(EncodedGistBundle {
        idx_bytes,
        idx_sha256,
        chunks,
        manifest_seq,
    })
}

/// 分片重组结果（区分可重试撕裂读与不可重试格式错误）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReassembleError {
    TornRead,
}

fn reassemble_gist_chunks(
    header: &ParsedGistBundleHeader,
    tk_files: &BTreeMap<String, String>,
    dev_hex32: &str,
) -> Result<Vec<u8>, ReassembleError> {
    // 检查是否存在超出 total_chunks 的异常多余分片。
    for key in tk_files.keys() {
        if let Some(idx) = parse_device_chunk_index(key, dev_hex32)
            && idx >= header.total_chunks
        {
            return Err(ReassembleError::TornRead);
        }
    }

    let mut bundle_ct = Vec::with_capacity(header.raw_encrypted_len);
    for i in 0..header.total_chunks {
        let name = format!("tk_dev_{dev_hex32}_p{i:03}.b64");
        let Some(b64) = tk_files.get(&name) else {
            return Err(ReassembleError::TornRead);
        };
        let raw = decode_base64_standard(b64).map_err(|_| ReassembleError::TornRead)?;
        if raw.len() > GIST_CHUNK_RAW_BYTES {
            return Err(ReassembleError::TornRead);
        }
        let h = compute_content_hash(&raw);
        if !constant_time_eq(&h, &header.chunk_sha256s[i]) {
            return Err(ReassembleError::TornRead);
        }
        if bundle_ct.len().saturating_add(raw.len()) > header.raw_encrypted_len {
            return Err(ReassembleError::TornRead);
        }
        bundle_ct.extend_from_slice(&raw);
    }

    if bundle_ct.len() != header.raw_encrypted_len {
        return Err(ReassembleError::TornRead);
    }
    let full_hash = compute_content_hash(&bundle_ct);
    if !constant_time_eq(&full_hash, &header.bundle_sha256) {
        return Err(ReassembleError::TornRead);
    }
    Ok(bundle_ct)
}

fn read_u32_be(buf: &[u8], cursor: &mut usize) -> Result<usize, SyncAdapterError> {
    let end = cursor.checked_add(4).ok_or(SyncAdapterError::Corrupt)?;
    let slice = buf.get(*cursor..end).ok_or(SyncAdapterError::Corrupt)?;
    *cursor = end;
    Ok(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]) as usize)
}

/// 解密、解压并严格验真 `TKGST1\0` 整包（闭环 `F-3`：防 zip bomb、防 OOM、零尾随、双层全等与一一精确匹配）。
#[allow(clippy::too_many_arguments)]
pub fn open_gist_bundle(
    header: &ParsedGistBundleHeader,
    idx_sha256: [u8; 32],
    bundle_ct: &[u8],
    pubkey: &[u8; 32],
    revoked_devices: &BTreeSet<DeviceId>,
    root_key_for_epoch: impl Fn(u64) -> Option<[u8; KEY_LEN]>,
    open_credentials: bool,
) -> Result<DecodedGistBundle, SyncAdapterError> {
    if bundle_ct.len() != header.raw_encrypted_len || bundle_ct.len() < MIN_RECORD_CT_LEN {
        return Err(SyncAdapterError::Corrupt);
    }
    if !constant_time_eq(&compute_content_hash(bundle_ct), &header.bundle_sha256) {
        return Err(SyncAdapterError::Corrupt);
    }

    // Step 6: 使用 root_key_for_epoch(outer.key_epoch) 派生 HKDF #7 密钥并解密。
    let outer_rk = root_key_for_epoch(header.key_epoch).ok_or(SyncAdapterError::Corrupt)?;
    let nonce: &[u8; NONCE_LEN] = bundle_ct[..NONCE_LEN]
        .try_into()
        .map_err(|_| SyncAdapterError::Corrupt)?;
    let key = derive_gist_bundle_key(
        &outer_rk,
        nonce,
        header.space_id,
        header.key_epoch,
        header.device_id,
    )
    .map_err(|_| SyncAdapterError::Corrupt)?;
    let aad = build_gist_bundle_aad(
        header.version,
        header.space_id,
        header.device_id,
        header.key_epoch,
        header.manifest_seq,
    );
    let outer_plain = aead_decrypt_with_nonce(&key, nonce, &aad, &bundle_ct[NONCE_LEN..])
        .map_err(|_| SyncAdapterError::Corrupt)?;

    // Step 7: 校验整帧 4 KiB 桶对齐、content_len 边界与尾填充全零。
    if outer_plain.len() < 4 || !outer_plain.len().is_multiple_of(GIST_PAD_BUCKET_BYTES) {
        return Err(SyncAdapterError::Corrupt);
    }
    let content_len = u32::from_be_bytes([
        outer_plain[0],
        outer_plain[1],
        outer_plain[2],
        outer_plain[3],
    ]) as usize;
    let payload_cap = outer_plain.len() - 4;
    if content_len > payload_cap {
        return Err(SyncAdapterError::Corrupt);
    }
    let inner_end = 4 + content_len;
    if !outer_plain[inner_end..].iter().all(|&b| b == 0) {
        return Err(SyncAdapterError::Corrupt);
    }
    let inner_frame = &outer_plain[4..inner_end];

    // Step 8: 校验 TKGSTP1\0 魔数与 gz_len（禁不可信 Vec::with_capacity）。
    if inner_frame.len() < GIST_PLAIN_MAGIC.len()
        || &inner_frame[..GIST_PLAIN_MAGIC.len()] != GIST_PLAIN_MAGIC
    {
        return Err(SyncAdapterError::Corrupt);
    }
    let mut cursor = GIST_PLAIN_MAGIC.len();
    let gz_len = read_u32_be(inner_frame, &mut cursor)?;
    let remaining = inner_frame.len().saturating_sub(cursor);
    if gz_len > remaining || gz_len > GIST_MAX_BUNDLE_RAW_BYTES {
        return Err(SyncAdapterError::Corrupt);
    }
    let gz_bytes = &inner_frame[cursor..cursor + gz_len];
    cursor += gz_len;

    // Step 9: 防 gzip bomb（严格限制解压后 <= 16 MiB）。
    let mut decompressed = Zeroizing::new(Vec::new());
    let mut decoder = GzDecoder::new(gz_bytes).take((GIST_MAX_UNCOMPRESSED_BYTES + 1) as u64);
    decoder
        .read_to_end(&mut decompressed)
        .map_err(|_| SyncAdapterError::Corrupt)?;
    if decompressed.len() > GIST_MAX_UNCOMPRESSED_BYTES {
        return Err(SyncAdapterError::Corrupt);
    }

    // Step 10: 读取 tkdev1_len 与 sealed_cred_section（反除防预分配炸弹 + 零尾随字节）。
    let tkdev1_len = read_u32_be(inner_frame, &mut cursor)?;
    let remaining = inner_frame.len().saturating_sub(cursor);
    if !(DEV_MAN_HEADER_LEN..=MAX_DEV_MANIFEST_BYTES).contains(&tkdev1_len)
        || tkdev1_len > remaining
    {
        return Err(SyncAdapterError::Corrupt);
    }
    let tkdev1_bytes = &inner_frame[cursor..cursor + tkdev1_len];
    cursor += tkdev1_len;

    let cred_count = read_u32_be(inner_frame, &mut cursor)?;
    let remaining = inner_frame.len().saturating_sub(cursor);
    let min_cred_item = 4 + REC_HEADER_LEN + MIN_RECORD_CT_LEN;
    if cred_count > remaining / min_cred_item {
        return Err(SyncAdapterError::Corrupt);
    }
    let mut raw_cred_frames: Vec<&[u8]> = Vec::with_capacity(cred_count);
    for _ in 0..cred_count {
        let flen = read_u32_be(inner_frame, &mut cursor)?;
        let rem = inner_frame.len().saturating_sub(cursor);
        if !(REC_HEADER_LEN + MIN_RECORD_CT_LEN..=MAX_RECORD_ENVELOPE_BYTES).contains(&flen)
            || flen > rem
        {
            return Err(SyncAdapterError::Corrupt);
        }
        raw_cred_frames.push(&inner_frame[cursor..cursor + flen]);
        cursor += flen;
    }
    if cursor != inner_frame.len() {
        return Err(SyncAdapterError::Corrupt);
    }

    // Step 11: 解码并验签内层 TKDEV1\0，强制 outer/inner 四元全等。
    let inner = decode_device_manifest(
        tkdev1_bytes,
        &root_key_for_epoch,
        header.space_id,
        header.device_id,
        pubkey,
        revoked_devices,
        None,
        None,
    )
    .map_err(|_| SyncAdapterError::Corrupt)?;
    if inner.header.space_id != header.space_id
        || inner.header.device_id != header.device_id
        || inner.header.key_epoch != header.key_epoch
        || inner.header.manifest_seq != header.manifest_seq
    {
        return Err(SyncAdapterError::Corrupt);
    }

    // Step 12: 严格反序列化 plain_section 并校验每条记录。
    let plain_section: GistPlainSection =
        serde_json::from_slice(&decompressed).map_err(|_| SyncAdapterError::Corrupt)?;
    let mut plain_records: BTreeMap<RecordId, GistPlainRecord> = BTreeMap::new();
    for rec in plain_section.records {
        if rec.entry.kind == RecordKind::Credential {
            return Err(SyncAdapterError::Corrupt);
        }
        if rec.entry.kind == RecordKind::Setting && rec.entry.deleted {
            return Err(SyncAdapterError::Corrupt);
        }
        if rec.entry.key_epoch > header.key_epoch {
            return Err(SyncAdapterError::Corrupt);
        }
        validate_device_record_ref(&rec.entry).map_err(|_| SyncAdapterError::Corrupt)?;
        let decoded_plain =
            decode_base64_standard(&rec.plaintext_b64).map_err(|_| SyncAdapterError::Corrupt)?;
        if !constant_time_eq(&compute_content_hash(&decoded_plain), &rec.entry.content_hash) {
            return Err(SyncAdapterError::Corrupt);
        }
        if plain_records.insert(rec.entry.id.clone(), rec).is_some() {
            return Err(SyncAdapterError::Corrupt);
        }
    }

    // Step 13 & 14: 互斥并集与 TKDEV1\0 body.records 一一精确匹配（零幽灵记录、零漏记录）。
    let mut inner_plain_refs: BTreeMap<RecordId, DeviceRecordRef> = BTreeMap::new();
    let mut inner_cred_refs: BTreeMap<RecordId, DeviceRecordRef> = BTreeMap::new();
    for entry in &inner.body.records {
        if entry.key_epoch > header.key_epoch {
            return Err(SyncAdapterError::Corrupt);
        }
        if entry.kind == RecordKind::Credential {
            inner_cred_refs.insert(entry.id.clone(), entry.clone());
        } else {
            inner_plain_refs.insert(entry.id.clone(), entry.clone());
        }
    }

    if plain_records.len() != inner_plain_refs.len() {
        return Err(SyncAdapterError::Corrupt);
    }
    for (id, plain_rec) in &plain_records {
        let Some(expected_ref) = inner_plain_refs.get(id) else {
            return Err(SyncAdapterError::Corrupt);
        };
        if &plain_rec.entry != expected_ref {
            return Err(SyncAdapterError::Corrupt);
        }
        if inner_cred_refs.contains_key(id) {
            return Err(SyncAdapterError::Corrupt);
        }
    }

    if raw_cred_frames.len() != inner_cred_refs.len() {
        return Err(SyncAdapterError::Corrupt);
    }

    let mut sealed_creds: BTreeMap<RecordId, (DeviceRecordRef, Vec<u8>)> = BTreeMap::new();
    let mut opened_creds: BTreeMap<RecordId, (DeviceRecordRef, Zeroizing<Vec<u8>>)> =
        BTreeMap::new();
    for ((id, cred_entry), frame) in inner_cred_refs.into_iter().zip(raw_cred_frames) {
        if plain_records.contains_key(&id) {
            return Err(SyncAdapterError::Corrupt);
        }
        validate_device_record_ref(&cred_entry).map_err(|_| SyncAdapterError::Corrupt)?;
        decode_record_envelope(frame, cred_entry.key_epoch)
            .map_err(|_| SyncAdapterError::Corrupt)?;
        if open_credentials {
            let rk =
                root_key_for_epoch(cred_entry.key_epoch).ok_or(SyncAdapterError::Corrupt)?;
            let plain = open_record_object(&cred_entry, frame, header.space_id, &rk)
                .map_err(|_| SyncAdapterError::Corrupt)?;
            opened_creds.insert(id.clone(), (cred_entry.clone(), plain));
        }
        sealed_creds.insert(id, (cred_entry, frame.to_vec()));
    }

    Ok(DecodedGistBundle {
        header: header.clone(),
        idx_sha256,
        inner_body: inner.body,
        plain_records,
        sealed_creds,
        opened_creds,
    })
}

/// Gist 适配器构建参数（PAT 以 `Zeroizing` 包裹且 `Debug` 严格脱敏）。
#[derive(Clone)]
pub struct GistAdapterConfig {
    pub replica_id: String,
    pub gist_id: String,
    pub api_base_url: Option<String>,
    pub space_id: Uuid,
    pub access_token: Zeroizing<String>,
    pub allow_insecure_http_loopback: bool,
    pub request_timeout: Option<Duration>,
}

impl std::fmt::Debug for GistAdapterConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GistAdapterConfig")
            .field("replica_id", &self.replica_id)
            .field("has_gist_id", &!self.gist_id.trim().is_empty())
            .field("has_access_token", &!self.access_token.is_empty())
            .field(
                "allow_insecure_http_loopback",
                &self.allow_insecure_http_loopback,
            )
            .finish()
    }
}

/// `GET /gists/<id>` 严格解析后的快照。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GistSnapshot {
    pub etag: Option<String>,
    /// 本次 `GET` 实际返回的全部文件键（含非 `tk_*` 用户文件，用于白名单审计）。
    pub all_file_names: BTreeSet<String>,
    /// 所有 `tk_*` 文件的 `content` 字符串（已保证 `truncated != true`）。
    pub tk_files: BTreeMap<String, String>,
}

/// `GET /gists/<id>` 结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GistGetResult {
    NotModified,
    Snapshot(GistSnapshot),
}

/// `PATCH /gists/<id>` 结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GistPatchResult {
    pub etag: Option<String>,
    pub snapshot: Option<GistSnapshot>,
}

/// 计算 GitHub Gist API 限流退避秒数（仅依响应头；过去时间归零且上限 `300s`）。
pub fn compute_gist_retry_after_secs(headers: &HeaderMap, now_unix_secs: u64) -> Option<u64> {
    if let Some(secs) = parse_retry_after_secs(headers) {
        return Some(secs);
    }
    let raw_reset = headers
        .get(GIST_HEADER_RATELIMIT_RESET)?
        .to_str()
        .ok()?
        .trim();
    let reset = raw_reset.parse::<u64>().ok()?;
    if now_unix_secs >= reset {
        Some(0)
    } else {
        Some((reset - now_unix_secs).min(MAX_RETRY_AFTER_SECS))
    }
}

/// 将 GitHub Gist REST API HTTP 状态码映射为固定脱敏错误码（闭环 `F-7`：零正文解析/零回显）。
pub fn map_gist_http_error(
    status: StatusCode,
    headers: &HeaderMap,
    now_unix_secs: u64,
) -> (SyncAdapterError, Option<u64>) {
    match status.as_u16() {
        300..=399 => (SyncAdapterError::Unsupported, None),
        401 => (SyncAdapterError::Auth, None),
        403 => {
            let remaining_zero = headers
                .get(GIST_HEADER_RATELIMIT_REMAINING)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                == Some("0");
            let has_retry_after = headers.contains_key(header::RETRY_AFTER);
            if remaining_zero || has_retry_after {
                (
                    SyncAdapterError::RateLimited,
                    compute_gist_retry_after_secs(headers, now_unix_secs),
                )
            } else {
                (SyncAdapterError::Permission, None)
            }
        }
        404 => (SyncAdapterError::NotFound, None),
        422 => (SyncAdapterError::Corrupt, None),
        429 | 503 => (
            SyncAdapterError::RateLimited,
            compute_gist_retry_after_secs(headers, now_unix_secs),
        ),
        _ => (SyncAdapterError::Network, None),
    }
}

/// 严格解析 GitHub Gist API JSON 响应（`public != false` 硬拒；`tk_*` `truncated: true` 硬拒）。
pub fn parse_gist_response(
    bytes: &[u8],
    etag: Option<String>,
) -> Result<GistSnapshot, SyncAdapterError> {
    let val: Value = serde_json::from_slice(bytes).map_err(|_| SyncAdapterError::Corrupt)?;
    // 严格要求 public 精确等于布尔 false（缺失 / true / 非布尔一律 PublicGistRejected）。
    if val.get("public") != Some(&Value::Bool(false)) {
        return Err(SyncAdapterError::PublicGistRejected);
    }
    let Some(files) = val.get("files").and_then(Value::as_object) else {
        return Err(SyncAdapterError::Corrupt);
    };
    let mut all_file_names = BTreeSet::new();
    let mut tk_files = BTreeMap::new();
    for (name, file_val) in files {
        all_file_names.insert(name.clone());
        if name.starts_with("tk_") {
            let Some(file_obj) = file_val.as_object() else {
                return Err(SyncAdapterError::Corrupt);
            };
            // 任何 tk_* 文件缺失 truncated 或 truncated != false -> fail-closed Corrupt，绝不跟 raw_url。
            if file_obj.get("truncated") != Some(&Value::Bool(false)) {
                return Err(SyncAdapterError::Corrupt);
            }
            let Some(content) = file_obj.get("content").and_then(Value::as_str) else {
                return Err(SyncAdapterError::Corrupt);
            };
            tk_files.insert(name.clone(), content.to_string());
        }
    }
    Ok(GistSnapshot {
        etag,
        all_file_names,
        tk_files,
    })
}

fn current_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 硬化 GitHub 私密 Gist REST API 适配器。
pub struct GistAdapter {
    replica_id: String,
    fingerprint: String,
    gist_url: Url,
    auth_header: HeaderValue,
    client: Client,
    probe_client: Client,
    last_retry_after_secs: Mutex<Option<u64>>,
}

impl std::fmt::Debug for GistAdapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GistAdapter")
            .field("replica_id", &self.replica_id)
            .field("fingerprint", &self.fingerprint)
            .field("auth_header", &"<redacted>")
            .finish()
    }
}

impl GistAdapter {
    /// 校验配置并构建硬化 Gist 适配器（默认强制 HTTPS；仅白名单回环显式放行明文 HTTP）。
    pub async fn new(config: GistAdapterConfig) -> Result<Self, SyncAdapterError> {
        let normalized_gist_id =
            validate_gist_id(&config.gist_id).map_err(|_| SyncAdapterError::Unsupported)?;
        validate_gist_token(&config.access_token).map_err(|_| SyncAdapterError::Auth)?;
        let raw_base = config
            .api_base_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_GITHUB_GIST_API_BASE_URL);
        let (base_url, clean_host, is_loopback_http) =
            validate_endpoint_url(raw_base, config.allow_insecure_http_loopback)?;

        let mut path = base_url.path().trim_end_matches('/').to_string();
        path.push_str("/gists/");
        path.push_str(&normalized_gist_id);
        let mut gist_url = base_url.clone();
        gist_url.set_path(&path);

        let fingerprint =
            canonical_gist_fingerprint(Some(raw_base), Some(&normalized_gist_id));

        let bearer = Zeroizing::new(format!("Bearer {}", config.access_token.as_str()));
        let mut auth_header =
            HeaderValue::from_str(&bearer).map_err(|_| SyncAdapterError::Auth)?;
        auth_header.set_sensitive(true);

        let timeout = config
            .request_timeout
            .unwrap_or(Duration::from_secs(REQUEST_TIMEOUT_SECS));
        let client = build_hardened_client(&base_url, &clean_host, is_loopback_http, timeout).await?;
        let probe_client = build_hardened_client(
            &base_url,
            &clean_host,
            is_loopback_http,
            Duration::from_secs(PROBE_TIMEOUT_SECS),
        )
        .await?;

        Ok(Self {
            replica_id: config.replica_id,
            fingerprint,
            gist_url,
            auth_header,
            client,
            probe_client,
            last_retry_after_secs: Mutex::new(None),
        })
    }

    pub fn replica_id(&self) -> &str {
        &self.replica_id
    }

    pub fn replica_kind(&self) -> ReplicaKind {
        ReplicaKind::Gist
    }

    pub fn replica_fingerprint(&self) -> &str {
        &self.fingerprint
    }

    /// 返回最近一次限流响应计算出的退避秒数（若有）。
    pub fn last_retry_after_secs(&self) -> Option<u64> {
        *self
            .last_retry_after_secs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn apply_common_headers(&self, mut req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        req = req
            .header(header::ACCEPT, HeaderValue::from_static(GIST_ACCEPT_HEADER))
            .header(
                GIST_HEADER_API_VERSION,
                HeaderValue::from_static(GIST_API_VERSION),
            )
            .header(
                header::USER_AGENT,
                HeaderValue::from_static(GIST_USER_AGENT),
            )
            .header(header::AUTHORIZATION, self.auth_header.clone());
        req
    }

    fn record_retry_after(&self, secs: Option<u64>) {
        *self
            .last_retry_after_secs
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = secs;
    }

    async fn send_get(
        &self,
        client: &Client,
        if_none_match: Option<&str>,
    ) -> Result<GistGetResult, SyncAdapterError> {
        self.record_retry_after(None);
        let mut req = self.apply_common_headers(client.request(Method::GET, self.gist_url.clone()));
        let mut sent_if_none_match = false;
        if let Some(etag) = if_none_match
            && !etag.trim().is_empty()
            && !etag.bytes().any(|b| b < 0x20 || b == 0x7F)
        {
            req = req.header(header::IF_NONE_MATCH, etag.trim());
            sent_if_none_match = true;
        }
        let resp = req
            .send()
            .await
            .map_err(|e| crate::sync::http_client::map_reqwest_error(&e))?;
        let status = resp.status();
        // 仅在真正发出 If-None-Match 时才将 304 视作 NotModified，避免无条件 GET 误判成功。
        if status == StatusCode::NOT_MODIFIED && sent_if_none_match {
            return Ok(GistGetResult::NotModified);
        }
        if !status.is_success() {
            let (err, retry_after) =
                map_gist_http_error(status, resp.headers(), current_unix_secs());
            self.record_retry_after(retry_after);
            let _ = read_body_bounded(resp, GIST_MAX_ERROR_BODY_BYTES).await;
            return Err(err);
        }
        let etag = extract_etag(resp.headers());
        let body = read_body_bounded(resp, GIST_MAX_RESPONSE_BYTES).await?;
        parse_gist_response(&body, etag).map(GistGetResult::Snapshot)
    }

    /// 读取远端 Gist 快照（可选 `If-None-Match`）。
    pub async fn get_gist(
        &self,
        if_none_match: Option<&str>,
    ) -> Result<GistGetResult, SyncAdapterError> {
        self.send_get(&self.client, if_none_match).await
    }

    /// 原子更新 Gist 文件（`Some(content)` 写入/替换，`None` 置 `null` 删除）。
    pub async fn patch_gist_files(
        &self,
        files: BTreeMap<String, Option<String>>,
    ) -> Result<GistPatchResult, SyncAdapterError> {
        self.record_retry_after(None);
        let mut files_map = serde_json::Map::with_capacity(files.len());
        for (name, content_opt) in files {
            match content_opt {
                Some(content) => {
                    let mut entry = serde_json::Map::with_capacity(1);
                    entry.insert(String::from("content"), Value::String(content));
                    files_map.insert(name, Value::Object(entry));
                }
                None => {
                    files_map.insert(name, Value::Null);
                }
            }
        }
        let mut root = serde_json::Map::with_capacity(1);
        root.insert(String::from("files"), Value::Object(files_map));
        let payload = serde_json::to_vec(&Value::Object(root)).map_err(|_| SyncAdapterError::Corrupt)?;

        let req = self
            .apply_common_headers(self.client.request(Method::PATCH, self.gist_url.clone()))
            .header(header::CONTENT_TYPE, HeaderValue::from_static("application/json"))
            .body(payload);
        let resp = req
            .send()
            .await
            .map_err(|e| crate::sync::http_client::map_reqwest_error(&e))?;
        let status = resp.status();
        if !status.is_success() {
            let (err, retry_after) =
                map_gist_http_error(status, resp.headers(), current_unix_secs());
            self.record_retry_after(retry_after);
            let _ = read_body_bounded(resp, GIST_MAX_ERROR_BODY_BYTES).await;
            return Err(err);
        }
        let etag = extract_etag(resp.headers());
        let body = read_body_bounded(resp, GIST_MAX_RESPONSE_BYTES).await?;
        if body.is_empty() {
            return Ok(GistPatchResult {
                etag,
                snapshot: None,
            });
        }
        let snap = parse_gist_response(&body, etag.clone())?;
        Ok(GistPatchResult {
            etag,
            snapshot: Some(snap),
        })
    }

    /// 探测能力（固定声明）。
    pub async fn probe_capabilities(&self) -> Result<ReplicaCapabilities, SyncAdapterError> {
        Ok(gist_capabilities())
    }

    /// 严格只读连接探测（1 次 `GET /gists/<id>`，强检 `public == false` 与无截断）。
    pub async fn test_connection(&self) -> Result<ReplicaProbeResult, SyncAdapterError> {
        match self.send_get(&self.probe_client, None).await? {
            GistGetResult::Snapshot(snap) => Ok(ReplicaProbeResult {
                reachable: true,
                has_space_manifest: snap.tk_files.contains_key(GIST_SPACE_FILE_NAME),
                capabilities: gist_capabilities(),
            }),
            GistGetResult::NotModified => Err(SyncAdapterError::Corrupt),
        }
    }
}

struct RoundState {
    manifest: SpaceManifest,
    space_etag: Option<String>,
    self_manifest_seq: u64,
    self_manifest_etag: Option<String>,
    manifest_uploaded: bool,
    device_manifest_seqs: BTreeMap<DeviceId, u64>,
    device_manifest_hashes: BTreeMap<DeviceId, [u8; 32]>,
    known_active_devices: BTreeSet<DeviceId>,
    monotone_revoked_devices: BTreeSet<DeviceId>,
    remote_device_fingerprints: BTreeMap<DeviceId, DeviceReplicaFingerprints>,
    remote_device_fingerprints_updated_at: BTreeMap<DeviceId, i64>,
    pushed: Vec<PushedRecordInfo>,
    pulled: Vec<PulledRecord>,
    missing_or_corrupt_count: usize,
    missing_device_count: usize,
    failed_count: usize,
    vault_locked_skipped_credentials: bool,
    credential_sync_remote_override: bool,
    remote_space_issue: RemoteSpaceManifestIssue,
}

impl RoundState {
    fn finalize(
        mut self,
        status: SyncRunOutcomeStatus,
        err_code: Option<&'static str>,
        start: Instant,
        local_fingerprints: &DeviceReplicaFingerprints,
    ) -> SyncRoundOutput {
        let mut uncommitted = 0usize;
        if !self.manifest_uploaded && !self.pushed.is_empty() {
            uncommitted = self.pushed.len();
            self.pushed.clear();
        }
        let overlap_status = crate::sync::engine::detect_replica_overlap(
            &local_fingerprints.auto,
            &local_fingerprints.delayed,
            &self.remote_device_fingerprints,
            &self.monotone_revoked_devices,
        );
        let summary = format_redacted_summary(
            ReplicaKind::Gist.as_str(),
            status,
            self.pushed.len(),
            self.pulled.len(),
            self.failed_count + self.missing_or_corrupt_count + self.missing_device_count,
            err_code,
            start.elapsed().as_millis(),
        );
        SyncRoundOutput {
            status,
            error_code: err_code,
            remote_space_issue: self.remote_space_issue,
            manifest: self.manifest,
            space_etag: self.space_etag,
            self_manifest_seq: self.self_manifest_seq,
            self_manifest_etag: self.self_manifest_etag,
            manifest_uploaded: self.manifest_uploaded,
            uncommitted_uploaded_count: uncommitted,
            device_manifest_seqs: self.device_manifest_seqs,
            device_manifest_hashes: self.device_manifest_hashes,
            known_active_devices: self.known_active_devices,
            monotone_revoked_devices: self.monotone_revoked_devices,
            remote_device_fingerprints: self.remote_device_fingerprints,
            remote_device_fingerprints_updated_at: self.remote_device_fingerprints_updated_at,
            pushed: self.pushed,
            pulled: self.pulled,
            missing_or_corrupt_count: self.missing_or_corrupt_count,
            missing_device_count: self.missing_device_count,
            failed_count: self.failed_count,
            vault_locked_skipped_credentials: self.vault_locked_skipped_credentials,
            credential_sync_remote_override: self.credential_sync_remote_override,
            overlap_status,
            redacted_summary: summary,
        }
    }
}

/// 合并并验证 `tk_space.b64`（返回 `Ok(space_needs_upload)` 或失败错误码）。
fn process_space_manifest(
    snapshot: &GistSnapshot,
    state: &mut RoundState,
    input: &SyncRoundInput<'_>,
    root_lookup: &impl Fn(u64) -> Option<[u8; KEY_LEN]>,
) -> Result<bool, &'static str> {
    match snapshot.tk_files.get(GIST_SPACE_FILE_NAME) {
        None => {
            if state.monotone_revoked_devices.contains(&input.device_id) {
                return Err("device_revoked");
            }
            Ok(true)
        }
        Some(b64) => {
            let raw = match decode_base64_standard(b64) {
                Ok(b) => b,
                Err(_) => {
                    state.remote_space_issue = RemoteSpaceManifestIssue::CorruptOrWrongKey;
                    return Err("corrupt");
                }
            };
            let remote_man = match decode_manifest_envelope(&raw, &input.root_key) {
                Ok(m) => m,
                Err(SyncModelError::UnsupportedVersion) => {
                    state.remote_space_issue = RemoteSpaceManifestIssue::UnsupportedVersion;
                    return Err("unsupported_version");
                }
                Err(_) => {
                    state.remote_space_issue = RemoteSpaceManifestIssue::CorruptOrWrongKey;
                    return Err("corrupt");
                }
            };
            match merge_space_manifests(
                &state.manifest,
                &remote_man,
                &mut state.monotone_revoked_devices,
                input.key_epoch,
                input.explicit_local_credential_sync,
            ) {
                Ok(outcome) => {
                    state.manifest = outcome.merged;
                    state.credential_sync_remote_override |=
                        outcome.credential_sync_remote_override;
                    if state.monotone_revoked_devices.contains(&input.device_id) {
                        return Err("device_revoked");
                    }
                    if state.manifest.key_epoch > input.key_epoch
                        && root_lookup(state.manifest.key_epoch).is_none()
                    {
                        state.remote_space_issue =
                            RemoteSpaceManifestIssue::KeyEpochUpgradeRequired;
                        return Err("key_epoch_upgrade_required");
                    }
                    Ok(outcome.needs_upload)
                }
                Err(SyncEngineError::EpochRollback) => {
                    state.remote_space_issue = RemoteSpaceManifestIssue::EpochRollback;
                    Err("epoch_rollback")
                }
                Err(SyncEngineError::UnsupportedVersion) => {
                    state.remote_space_issue = RemoteSpaceManifestIssue::UnsupportedVersion;
                    Err("unsupported_version")
                }
                Err(_) => {
                    state.remote_space_issue = RemoteSpaceManifestIssue::CorruptOrWrongKey;
                    Err("corrupt")
                }
            }
        }
    }
}

/// 撕裂读重试时统一重新 `GET` 并复核 `tk_space.b64`（拦截新增吊销 / `epoch_rollback` / 升级必需 / 损坏）。
async fn refetch_and_revalidate_space(
    adapter: &GistAdapter,
    state: &mut RoundState,
    input: &SyncRoundInput<'_>,
    root_lookup: &impl Fn(u64) -> Option<[u8; KEY_LEN]>,
) -> Result<(GistSnapshot, bool), &'static str> {
    match adapter.get_gist(None).await {
        Ok(GistGetResult::Snapshot(snap)) => {
            state.space_etag = snap.etag.clone();
            let needs_upload = process_space_manifest(&snap, state, input, root_lookup)?;
            Ok((snap, needs_upload))
        }
        Ok(GistGetResult::NotModified) => Err("corrupt"),
        Err(err) => Err(err.as_code()),
    }
}

/// 尝试读取、验真并解包某个设备的 `TKGST1\0` 包。
enum FetchBundleOutcome {
    Missing,
    TornRead,
    Decoded(Box<DecodedGistBundle>),
    Rejected(&'static str),
}

#[allow(clippy::too_many_arguments)]
fn try_decode_device_bundle(
    snapshot: &GistSnapshot,
    space_id: Uuid,
    device_id: DeviceId,
    pubkey: &[u8; 32],
    revoked_devices: &BTreeSet<DeviceId>,
    last_seq: Option<u64>,
    last_idx_hash: Option<[u8; 32]>,
    root_lookup: &impl Fn(u64) -> Option<[u8; KEY_LEN]>,
    open_credentials: bool,
) -> FetchBundleOutcome {
    let idx_name = gist_device_idx_file_name(device_id);
    let Some(idx_b64) = snapshot.tk_files.get(&idx_name) else {
        return FetchBundleOutcome::Missing;
    };
    let Ok(idx_bytes) = decode_base64_standard(idx_b64) else {
        return FetchBundleOutcome::Rejected("corrupt");
    };
    let (header, idx_sha256) = match verify_gist_bundle_header(
        &idx_bytes,
        space_id,
        device_id,
        pubkey,
        revoked_devices,
        last_seq,
        last_idx_hash,
    ) {
        Ok(pair) => pair,
        Err(SyncEngineError::ManifestReplay | SyncEngineError::ManifestFork) => {
            return FetchBundleOutcome::Rejected("replay_or_fork");
        }
        Err(SyncEngineError::DeviceRevoked) => {
            return FetchBundleOutcome::Rejected("device_revoked");
        }
        Err(_) => return FetchBundleOutcome::Rejected("corrupt"),
    };
    let dev_hex = hex_lower(device_id.as_bytes());
    let bundle_ct = match reassemble_gist_chunks(&header, &snapshot.tk_files, &dev_hex) {
        Ok(b) => b,
        Err(ReassembleError::TornRead) => return FetchBundleOutcome::TornRead,
    };
    match open_gist_bundle(
        &header,
        idx_sha256,
        &bundle_ct,
        pubkey,
        revoked_devices,
        root_lookup,
        open_credentials,
    ) {
        Ok(decoded) => FetchBundleOutcome::Decoded(Box::new(decoded)),
        Err(_) => FetchBundleOutcome::Rejected("corrupt"),
    }
}

/// 执行单轮 GitHub 私密 Gist 包级同步编排（`1 GET` + 至多 `1 PATCH`；无变更 `0 PATCH`）。
pub async fn run_gist_sync_round<F>(
    adapter: &GistAdapter,
    input: SyncRoundInput<'_>,
    is_aborted: F,
) -> SyncRoundOutput
where
    F: Fn() -> bool,
{
    let start = Instant::now();
    let local_fps = input.local_fingerprints.clone();
    let mut state = RoundState {
        manifest: input.manifest.clone(),
        space_etag: input.space_etag.clone(),
        self_manifest_seq: input.self_manifest_seq,
        self_manifest_etag: input.self_manifest_etag.clone(),
        manifest_uploaded: false,
        device_manifest_seqs: input.device_manifest_seqs.clone(),
        device_manifest_hashes: input.device_manifest_hashes.clone(),
        known_active_devices: input.known_active_devices.clone(),
        monotone_revoked_devices: input.monotone_revoked_devices.clone(),
        remote_device_fingerprints: BTreeMap::new(),
        remote_device_fingerprints_updated_at: BTreeMap::new(),
        pushed: Vec::new(),
        pulled: Vec::new(),
        missing_or_corrupt_count: 0,
        missing_device_count: 0,
        failed_count: 0,
        vault_locked_skipped_credentials: false,
        credential_sync_remote_override: false,
        remote_space_issue: RemoteSpaceManifestIssue::None,
    };

    let root_lookup = |epoch: u64| -> Option<[u8; KEY_LEN]> {
        if epoch == input.key_epoch {
            Some(input.root_key)
        } else {
            input.previous_root_keys.get(&epoch).copied()
        }
    };

    if is_aborted() {
        return state.finalize(SyncRunOutcomeStatus::Aborted, Some("aborted"), start, &local_fps);
    }

    // 1. 单次 GET /gists/<id>（空闲无推送时带 If-None-Match 节省限流配额）。
    let can_conditional_get = input.pending_pushes.is_empty()
        && input.explicit_local_credential_sync.is_none()
        && state.space_etag.is_some();
    let if_none_match = if can_conditional_get {
        state.space_etag.as_deref()
    } else {
        None
    };

    let mut snapshot = match adapter.get_gist(if_none_match).await {
        Ok(GistGetResult::NotModified) => {
            if state.monotone_revoked_devices.contains(&input.device_id) {
                state.failed_count += 1;
                return state.finalize(
                    SyncRunOutcomeStatus::Failed,
                    Some("device_revoked"),
                    start,
                    &local_fps,
                );
            }
            state.manifest_uploaded = true;
            return state.finalize(SyncRunOutcomeStatus::Success, None, start, &local_fps);
        }
        Ok(GistGetResult::Snapshot(snap)) => {
            state.space_etag = snap.etag.clone();
            snap
        }
        Err(err) => {
            state.failed_count += 1;
            return state.finalize(
                SyncRunOutcomeStatus::Failed,
                Some(err.as_code()),
                start,
                &local_fps,
            );
        }
    };

    // 2. 校验并合并 tk_space.b64（fail-closed：损坏/回滚/未来版本/吊销均禁写 PATCH）。
    let mut space_needs_upload = match process_space_manifest(&snapshot, &mut state, &input, &root_lookup) {
        Ok(v) => v,
        Err(code) => {
            state.failed_count += 1;
            return state.finalize(SyncRunOutcomeStatus::Failed, Some(code), start, &local_fps);
        }
    };

    // 3. 读取并验证远端既有本机包（若撕裂读最多重读 1 次 GET；仍损坏 fail-closed 禁覆写）。
    let self_hex32 = hex_lower(input.device_id.as_bytes());
    let self_pubkey = input.device_keypair.public_key();
    let mut torn_retries_used = 0usize;

    let remote_self_exists: bool;
    let mut base_plain: BTreeMap<RecordId, GistPlainRecord> = BTreeMap::new();
    let mut base_creds: BTreeMap<RecordId, (DeviceRecordRef, Vec<u8>)> = BTreeMap::new();

    loop {
        if is_aborted() {
            return state.finalize(
                SyncRunOutcomeStatus::Aborted,
                Some("aborted"),
                start,
                &local_fps,
            );
        }
        let self_last_seq = (input.self_manifest_seq > 0).then_some(input.self_manifest_seq);
        match try_decode_device_bundle(
            &snapshot,
            input.space_id,
            input.device_id,
            &self_pubkey,
            &state.monotone_revoked_devices,
            self_last_seq,
            None,
            &root_lookup,
            !input.vault_locked,
        ) {
            FetchBundleOutcome::Missing => {
                remote_self_exists = false;
                break;
            }
            FetchBundleOutcome::Decoded(decoded) => {
                remote_self_exists = true;
                if decoded.header.manifest_seq > state.self_manifest_seq {
                    state.self_manifest_seq = decoded.header.manifest_seq;
                }
                base_plain = decoded.plain_records;
                base_creds = decoded.sealed_creds;
                break;
            }
            FetchBundleOutcome::TornRead if torn_retries_used < 1 => {
                torn_retries_used += 1;
                if is_aborted() {
                    return state.finalize(
                        SyncRunOutcomeStatus::Aborted,
                        Some("aborted"),
                        start,
                        &local_fps,
                    );
                }
                match refetch_and_revalidate_space(adapter, &mut state, &input, &root_lookup).await
                {
                    Ok((snap, needs_upload)) => {
                        snapshot = snap;
                        space_needs_upload = needs_upload;
                        continue;
                    }
                    Err(code) => {
                        state.failed_count += 1;
                        return state.finalize(
                            SyncRunOutcomeStatus::Failed,
                            Some(code),
                            start,
                            &local_fps,
                        );
                    }
                }
            }
            FetchBundleOutcome::Rejected(code) => {
                // 远端既有本机包被回滚 / 吊销 / 损坏：fail-closed 严禁盲写覆盖！
                state.missing_or_corrupt_count += 1;
                return state.finalize(
                    SyncRunOutcomeStatus::Failed,
                    Some(code),
                    start,
                    &local_fps,
                );
            }
            FetchBundleOutcome::TornRead => {
                // 远端既有本机包损坏/撕裂：fail-closed 严禁盲写覆盖！
                state.missing_or_corrupt_count += 1;
                return state.finalize(
                    SyncRunOutcomeStatus::Failed,
                    Some("corrupt"),
                    start,
                    &local_fps,
                );
            }
        }
    }

    // 4. 远端旧本机包缺失（Ok(None)）时使用 full_live_fallback 建包（保留 existing_records[id].revision）。
    let pending_ids: BTreeSet<&str> = input
        .pending_pushes
        .iter()
        .map(|p| p.id.as_str())
        .collect();
    if !remote_self_exists
        && let Some(fallback_records) = input.full_live_fallback
    {
        for rec in fallback_records {
            if is_aborted() {
                return state.finalize(
                    SyncRunOutcomeStatus::Aborted,
                    Some("aborted"),
                    start,
                    &local_fps,
                );
            }
            if pending_ids.contains(rec.id.as_str()) {
                continue;
            }
            let revision = match input.existing_records.get(&rec.id) {
                Some(meta) if meta.deleted => continue,
                Some(meta) => meta.revision,
                None => Revision {
                    counter: 1,
                    device_id: input.device_id,
                },
            };
            if rec.kind == RecordKind::Credential {
                if input.vault_locked {
                    state.vault_locked_skipped_credentials = true;
                    continue;
                }
                if !state.manifest.credential_sync_enabled {
                    continue;
                }
                match seal_record_object(
                    &input.root_key,
                    input.space_id,
                    input.key_epoch,
                    &rec.id,
                    rec.kind,
                    revision,
                    rec.content_hash,
                    false,
                    rec.updated_at_unix_ms,
                    &rec.plaintext,
                ) {
                    Ok((entry, frame)) => {
                        base_plain.remove(&rec.id);
                        base_creds.insert(rec.id.clone(), (entry, frame));
                    }
                    Err(_) => {
                        state.failed_count += 1;
                        return state.finalize(
                            SyncRunOutcomeStatus::Failed,
                            Some("corrupt"),
                            start,
                            &local_fps,
                        );
                    }
                }
            } else {
                let rel_path = match record_object_rel_path(
                    rec.kind,
                    &rec.id,
                    revision,
                    &rec.content_hash,
                ) {
                    Ok(p) => p,
                    Err(_) => {
                        state.failed_count += 1;
                        return state.finalize(
                            SyncRunOutcomeStatus::Failed,
                            Some("corrupt"),
                            start,
                            &local_fps,
                        );
                    }
                };
                let entry = DeviceRecordRef {
                    id: rec.id.clone(),
                    kind: rec.kind,
                    revision,
                    content_hash: rec.content_hash,
                    deleted: false,
                    updated_at_unix_ms: rec.updated_at_unix_ms,
                    key_epoch: input.key_epoch,
                    object_rel_path: rel_path,
                };
                base_creds.remove(&rec.id);
                base_plain.insert(
                    rec.id.clone(),
                    GistPlainRecord {
                        entry,
                        plaintext_b64: encode_base64_standard(&rec.plaintext),
                    },
                );
            }
        }
    }

    // 5. 合并本轮 pending_pushes（互斥替换、Setting 禁墓碑、vault_locked 保留旧凭证帧）。
    for item in &input.pending_pushes {
        if is_aborted() {
            return state.finalize(
                SyncRunOutcomeStatus::Aborted,
                Some("aborted"),
                start,
                &local_fps,
            );
        }
        if item.kind == RecordKind::Setting && item.deleted {
            continue;
        }
        if item.kind == RecordKind::Credential {
            if input.vault_locked {
                state.vault_locked_skipped_credentials = true;
                // 原样保留 base_creds 中的全部既有 TKREC1\0\0 帧！
                continue;
            }
            if !state.manifest.credential_sync_enabled {
                continue;
            }
            match seal_record_object(
                &input.root_key,
                input.space_id,
                input.key_epoch,
                &item.id,
                item.kind,
                item.revision,
                item.content_hash,
                item.deleted,
                item.updated_at_unix_ms,
                &item.plaintext,
            ) {
                Ok((entry, frame)) => {
                    base_plain.remove(&item.id);
                    base_creds.insert(item.id.clone(), (entry, frame));
                    state.pushed.push(PushedRecordInfo {
                        id: item.id.clone(),
                        kind: item.kind,
                        revision: item.revision,
                        content_hash: item.content_hash,
                        deleted: item.deleted,
                    });
                }
                Err(_) => {
                    state.failed_count += 1;
                    return state.finalize(
                        SyncRunOutcomeStatus::Failed,
                        Some("corrupt"),
                        start,
                        &local_fps,
                    );
                }
            }
        } else {
            let rel_path = match record_object_rel_path(
                item.kind,
                &item.id,
                item.revision,
                &item.content_hash,
            ) {
                Ok(p) => p,
                Err(_) => {
                    state.failed_count += 1;
                    return state.finalize(
                        SyncRunOutcomeStatus::Failed,
                        Some("corrupt"),
                        start,
                        &local_fps,
                    );
                }
            };
            let entry = DeviceRecordRef {
                id: item.id.clone(),
                kind: item.kind,
                revision: item.revision,
                content_hash: item.content_hash,
                deleted: item.deleted,
                updated_at_unix_ms: item.updated_at_unix_ms,
                key_epoch: input.key_epoch,
                object_rel_path: rel_path,
            };
            let plaintext_b64 = if item.deleted {
                String::new()
            } else {
                encode_base64_standard(&item.plaintext)
            };
            base_creds.remove(&item.id);
            base_plain.insert(
                item.id.clone(),
                GistPlainRecord {
                    entry,
                    plaintext_b64,
                },
            );
            state.pushed.push(PushedRecordInfo {
                id: item.id.clone(),
                kind: item.kind,
                revision: item.revision,
                content_hash: item.content_hash,
                deleted: item.deleted,
            });
        }
    }

    // 6. 单轮至多 1 次原子 PATCH（无变更 0 PATCH）。
    let need_bundle_upload = !state.pushed.is_empty() || !remote_self_exists;
    if need_bundle_upload || space_needs_upload {
        let mut patch_files: BTreeMap<String, Option<String>> = BTreeMap::new();
        if space_needs_upload {
            let Some(encode_key) = root_lookup(state.manifest.key_epoch) else {
                state.remote_space_issue = RemoteSpaceManifestIssue::KeyEpochUpgradeRequired;
                state.failed_count += 1;
                return state.finalize(
                    SyncRunOutcomeStatus::Failed,
                    Some("key_epoch_upgrade_required"),
                    start,
                    &local_fps,
                );
            };
            let env = match encode_manifest_envelope(&state.manifest, &encode_key) {
                Ok(b) => b,
                Err(_) => {
                    state.remote_space_issue = RemoteSpaceManifestIssue::CorruptOrWrongKey;
                    state.failed_count += 1;
                    return state.finalize(
                        SyncRunOutcomeStatus::Failed,
                        Some("corrupt"),
                        start,
                        &local_fps,
                    );
                }
            };
            patch_files.insert(
                String::from(GIST_SPACE_FILE_NAME),
                Some(encode_base64_standard(&env)),
            );
        }

        let mut next_seq_opt = None;
        if need_bundle_upload {
            let next_seq = state.self_manifest_seq.saturating_add(1);
            let encoded = match encode_gist_bundle(
                &input.root_key,
                input.device_keypair,
                input.space_id,
                input.device_id,
                input.key_epoch,
                next_seq,
                &input.device_display_name,
                &local_fps,
                input.now_unix_ms,
                &base_plain,
                &base_creds,
            ) {
                Ok(b) => b,
                Err(err) => {
                    state.pushed.clear();
                    state.failed_count += 1;
                    return state.finalize(
                        SyncRunOutcomeStatus::Failed,
                        Some(err.as_code()),
                        start,
                        &local_fps,
                    );
                }
            };
            let total_chunks = encoded.chunks.len();
            patch_files.insert(
                gist_device_idx_file_name(input.device_id),
                Some(encode_base64_standard(&encoded.idx_bytes)),
            );
            for (i, chunk) in encoded.chunks.iter().enumerate() {
                patch_files.insert(
                    gist_device_chunk_file_name(input.device_id, i),
                    Some(encode_base64_standard(chunk)),
                );
            }
            // 严格白名单清理本机多余旧尾片（绝不碰他人/非 tk_*/tk_space.b64）。
            for stale_key in
                collect_stale_self_chunk_deletions(&snapshot.all_file_names, &self_hex32, total_chunks)
            {
                patch_files.insert(stale_key, None);
            }
            next_seq_opt = Some(next_seq);
        }

        if is_aborted() {
            state.pushed.clear();
            return state.finalize(
                SyncRunOutcomeStatus::Aborted,
                Some("aborted"),
                start,
                &local_fps,
            );
        }

        match adapter.patch_gist_files(patch_files).await {
            Ok(patch_res) => {
                if let Some(next_seq) = next_seq_opt {
                    state.self_manifest_seq = next_seq;
                }
                if patch_res.etag.is_some() {
                    state.space_etag = patch_res.etag;
                }
                if let Some(updated_snap) = patch_res.snapshot {
                    snapshot = updated_snap;
                }
                state.manifest_uploaded = true;
            }
            Err(err) => {
                state.failed_count += 1;
                return state.finalize(
                    SyncRunOutcomeStatus::Failed,
                    Some(err.as_code()),
                    start,
                    &local_fps,
                );
            }
        }
    } else {
        state.manifest_uploaded = true;
    }

    // 7. 发现其他设备并检测 known_active_devices 失踪告警。
    let remote_ids: BTreeSet<DeviceId> = snapshot
        .tk_files
        .keys()
        .filter_map(|name| parse_device_idx_file_name(name))
        .collect();
    let mut last_error_code: Option<&'static str> = None;

    for known_dev in &state.known_active_devices {
        if *known_dev == input.device_id || state.monotone_revoked_devices.contains(known_dev) {
            continue;
        }
        if !remote_ids.contains(known_dev) {
            state.missing_device_count += 1;
            last_error_code = Some("missing_device");
        }
    }

    // 8. 逐设备拉取并解包其他未吊销设备（撕裂读最多重读 1 次 GET；仍失败绝不推进 seq/hash）。
    let open_creds = !input.vault_locked && state.manifest.credential_sync_enabled;
    for dev_id in remote_ids {
        if dev_id == input.device_id || state.monotone_revoked_devices.contains(&dev_id) {
            continue;
        }
        if is_aborted() {
            return state.finalize(
                SyncRunOutcomeStatus::Aborted,
                Some("aborted"),
                start,
                &local_fps,
            );
        }
        let Some(pubkey_b64) = state
            .manifest
            .device_registry
            .iter()
            .find(|d| d.device_id == dev_id)
            .map(|d| d.ed25519_pubkey_b64.as_str())
        else {
            state.missing_or_corrupt_count += 1;
            last_error_code = Some("unknown_device");
            continue;
        };
        let Ok(pubkey) = decode_pubkey_32(pubkey_b64) else {
            state.missing_or_corrupt_count += 1;
            last_error_code = Some("corrupt");
            continue;
        };

        let decoded = loop {
            match try_decode_device_bundle(
                &snapshot,
                input.space_id,
                dev_id,
                &pubkey,
                &state.monotone_revoked_devices,
                state.device_manifest_seqs.get(&dev_id).copied(),
                state.device_manifest_hashes.get(&dev_id).copied(),
                &root_lookup,
                open_creds,
            ) {
                FetchBundleOutcome::Missing => break None,
                FetchBundleOutcome::Decoded(d) => break Some(d),
                FetchBundleOutcome::TornRead if torn_retries_used < 1 => {
                    torn_retries_used += 1;
                    if is_aborted() {
                        return state.finalize(
                            SyncRunOutcomeStatus::Aborted,
                            Some("aborted"),
                            start,
                            &local_fps,
                        );
                    }
                    match refetch_and_revalidate_space(adapter, &mut state, &input, &root_lookup)
                        .await
                    {
                        Ok((snap, _)) => {
                            snapshot = snap;
                            continue;
                        }
                        Err(code) => {
                            state.failed_count += 1;
                            return state.finalize(
                                SyncRunOutcomeStatus::Failed,
                                Some(code),
                                start,
                                &local_fps,
                            );
                        }
                    }
                }
                FetchBundleOutcome::TornRead => {
                    state.missing_or_corrupt_count += 1;
                    last_error_code = Some("corrupt");
                    break None;
                }
                FetchBundleOutcome::Rejected(code) => {
                    state.missing_or_corrupt_count += 1;
                    last_error_code = Some(code);
                    break None;
                }
            }
        };

        let Some(decoded) = decoded else {
            continue;
        };

        // 唯一冻结口径：device_manifest_hashes 存外层 TKGST1\0 idx SHA-256。
        state
            .device_manifest_seqs
            .insert(dev_id, decoded.header.manifest_seq);
        state
            .device_manifest_hashes
            .insert(dev_id, decoded.idx_sha256);
        state.known_active_devices.insert(dev_id);
        state.remote_device_fingerprints.insert(
            dev_id,
            DeviceReplicaFingerprints {
                auto: decoded
                    .inner_body
                    .auto_replica_fingerprints
                    .into_iter()
                    .collect(),
                delayed: decoded
                    .inner_body
                    .delayed_replica_fingerprints
                    .into_iter()
                    .collect(),
            },
        );
        state
            .remote_device_fingerprints_updated_at
            .insert(dev_id, decoded.inner_body.updated_at_unix_ms);

        for (_id, plain_rec) in decoded.plain_records {
            if let Some(meta) = input.existing_records.get(&plain_rec.entry.id)
                && meta.content_hash == plain_rec.entry.content_hash
                && meta.deleted == plain_rec.entry.deleted
            {
                continue;
            }
            let Ok(plain_bytes) = decode_base64_standard(&plain_rec.plaintext_b64) else {
                state.missing_or_corrupt_count += 1;
                last_error_code = Some("corrupt");
                continue;
            };
            state.pulled.push(PulledRecord {
                entry: plain_rec.entry,
                plaintext: Zeroizing::new(plain_bytes),
            });
        }

        if input.vault_locked {
            if !decoded.sealed_creds.is_empty() {
                state.vault_locked_skipped_credentials = true;
            }
        } else if state.manifest.credential_sync_enabled {
            for (_id, (cred_entry, plain)) in decoded.opened_creds {
                if let Some(meta) = input.existing_records.get(&cred_entry.id)
                    && meta.content_hash == cred_entry.content_hash
                    && meta.deleted == cred_entry.deleted
                {
                    continue;
                }
                state.pulled.push(PulledRecord {
                    entry: cred_entry,
                    plaintext: plain,
                });
            }
        }
    }

    let total_issues =
        state.failed_count + state.missing_or_corrupt_count + state.missing_device_count;
    let status = if total_issues > 0 {
        SyncRunOutcomeStatus::PartialSuccess
    } else if state.vault_locked_skipped_credentials
        && state.pushed.is_empty()
        && state.pulled.is_empty()
    {
        SyncRunOutcomeStatus::VaultLocked
    } else {
        SyncRunOutcomeStatus::Success
    };

    state.finalize(status, last_error_code, start, &local_fps)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_chunk_whitelist_is_strict() {
        let self_id = Uuid::from_bytes([0xab; 16]);
        let other_id = Uuid::from_bytes([0xcd; 16]);
        let self_hex = hex_lower(self_id.as_bytes());
        let other_hex = hex_lower(other_id.as_bytes());

        let mut remote = BTreeSet::new();
        remote.insert(String::from(GIST_SPACE_FILE_NAME));
        remote.insert(String::from("notes.md"));
        remote.insert(gist_device_idx_file_name(self_id));
        remote.insert(gist_device_chunk_file_name(self_id, 0));
        remote.insert(gist_device_chunk_file_name(self_id, 1));
        remote.insert(gist_device_chunk_file_name(self_id, 2));
        remote.insert(gist_device_chunk_file_name(self_id, 12));
        remote.insert(gist_device_chunk_file_name(other_id, 5));
        remote.insert(format!("tk_dev_{self_hex}_pabc.b64"));
        remote.insert(format!("tk_dev_{self_hex}_p12.b64"));
        remote.insert(format!("tk_dev_{self_hex}_p0001.b64"));
        remote.insert(format!("tk_dev_{self_hex}_p005.txt"));
        remote.insert(format!("tk_dev_{other_hex}_idx.b64"));

        let del = collect_stale_self_chunk_deletions(&remote, &self_hex, 2);
        assert_eq!(
            del,
            vec![
                gist_device_chunk_file_name(self_id, 2),
                gist_device_chunk_file_name(self_id, 12),
            ]
        );
    }

    #[test]
    fn gist_http_error_mapping_and_retry_after_bounds() {
        let mut h = HeaderMap::new();
        h.insert(
            GIST_HEADER_RATELIMIT_REMAINING,
            HeaderValue::from_static("0"),
        );
        h.insert(
            GIST_HEADER_RATELIMIT_RESET,
            HeaderValue::from_static("2000"),
        );
        assert_eq!(
            map_gist_http_error(StatusCode::FORBIDDEN, &h, 1950),
            (SyncAdapterError::RateLimited, Some(50))
        );
        // 过去时间归零。
        assert_eq!(
            map_gist_http_error(StatusCode::FORBIDDEN, &h, 2500),
            (SyncAdapterError::RateLimited, Some(0))
        );
        // 超过 300s 截断上限。
        assert_eq!(
            map_gist_http_error(StatusCode::FORBIDDEN, &h, 1000),
            (SyncAdapterError::RateLimited, Some(MAX_RETRY_AFTER_SECS))
        );

        // Retry-After 空/非法仍判 RateLimited。
        let mut h_bad_ra = HeaderMap::new();
        h_bad_ra.insert(header::RETRY_AFTER, HeaderValue::from_static("not-a-number"));
        assert_eq!(
            map_gist_http_error(StatusCode::FORBIDDEN, &h_bad_ra, 1000),
            (SyncAdapterError::RateLimited, None)
        );
        let mut h_empty_ra = HeaderMap::new();
        h_empty_ra.insert(header::RETRY_AFTER, HeaderValue::from_static(""));
        assert_eq!(
            map_gist_http_error(StatusCode::TOO_MANY_REQUESTS, &h_empty_ra, 1000),
            (SyncAdapterError::RateLimited, None)
        );

        // 无头 403 -> Permission；422 -> Corrupt；3xx -> Unsupported。
        let empty = HeaderMap::new();
        assert_eq!(
            map_gist_http_error(StatusCode::FORBIDDEN, &empty, 1000),
            (SyncAdapterError::Permission, None)
        );
        assert_eq!(
            map_gist_http_error(StatusCode::UNPROCESSABLE_ENTITY, &empty, 1000),
            (SyncAdapterError::Corrupt, None)
        );
        assert_eq!(
            map_gist_http_error(StatusCode::FOUND, &empty, 1000),
            (SyncAdapterError::Unsupported, None)
        );
    }

    #[test]
    fn parse_gist_response_rejects_public_and_truncated_tk_files() {
        assert_eq!(
            parse_gist_response(br#"{"public":true,"files":{}}"#, None),
            Err(SyncAdapterError::PublicGistRejected)
        );
        assert_eq!(
            parse_gist_response(br#"{"files":{}}"#, None),
            Err(SyncAdapterError::PublicGistRejected)
        );
        assert_eq!(
            parse_gist_response(br#"{"public":"false","files":{}}"#, None),
            Err(SyncAdapterError::PublicGistRejected)
        );
        assert_eq!(
            parse_gist_response(
                br#"{"public":false,"files":{"tk_space.b64":{"truncated":true,"content":"AA==","raw_url":"http://127.0.0.1:9/evil"}}}"#,
                None
            ),
            Err(SyncAdapterError::Corrupt)
        );
        // tk_* 缺失 truncated 字段同样 fail-closed 拒收。
        assert_eq!(
            parse_gist_response(
                br#"{"public":false,"files":{"tk_space.b64":{"content":"AA=="}}}"#,
                None
            ),
            Err(SyncAdapterError::Corrupt)
        );
        // 非 tk_* 用户文件 truncated: true 不影响同步。
        let ok = parse_gist_response(
            br#"{"public":false,"files":{"notes.md":{"truncated":true,"content":"x"},"tk_space.b64":{"truncated":false,"content":"AA=="}}}"#,
            Some(String::from("\"e1\"")),
        )
        .expect("valid snapshot");
        assert!(ok.all_file_names.contains("notes.md"));
        assert_eq!(ok.tk_files.get("tk_space.b64").map(String::as_str), Some("AA=="));
    }
}
