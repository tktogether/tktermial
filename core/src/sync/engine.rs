//! Phase 2a 同步编排引擎：`TKREC1\0\0` / `TKDEV1\0` 信封、Phase A 全量内容哈希 diff、
//! `space.enc` 并发合并与单调保护、`404`/失踪设备 fail-closed、共同自动副本检测与端到端推拉编排。

use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::credentials::constant_time_eq;
use crate::fs_guard;
use crate::sync::crypto::{
    DeviceKeypair, KEY_LEN, MIN_RECORD_CT_LEN, ParsedDeviceManifestHeader, SyncCryptoError,
    decrypt_device_manifest_body, decrypt_record, encrypt_record, seal_device_manifest_envelope,
    verify_device_manifest_signature,
};
use crate::sync::model::{
    DeviceEntry, DeviceId, DeviceReplicaFingerprints, LocalRecordMeta, RecordId, RecordKind,
    RevokedDeviceEntry, Revision, SPACE_PROTOCOL_VERSION, SpaceManifest, SyncModelError,
    compute_content_hash, decode_base64_standard, decode_manifest_envelope,
    encode_manifest_envelope, validate_record_id_for_kind,
};
use crate::sync::scheduler::{SyncAdapterError, SyncReplicaAdapter};
use crate::sync::webdav::MAX_RECORD_ENVELOPE_BYTES;

/// 冻结单条记录对象二进制信封魔数（8 字节）。
pub const REC_MAGIC: &[u8; 8] = b"TKREC1\0\0";
/// 冻结单条记录对象二进制信封版本。
pub const REC_VERSION: u16 = 1;
/// `TKREC1\0\0` 固定头长度：`8 + 2 + 8 + 4 = 22`。
pub const REC_HEADER_LEN: usize = 8 + 2 + 8 + 4;
/// `space.enc` / `manifest.enc` 412 冲突最大重读合并重试次数。
pub const MAX_MANIFEST_CONFLICT_RETRIES: usize = 2;

/// 同步引擎错误（固定短语、零秘密/零明文/零路径回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SyncEngineError {
    #[error("sync engine: invalid record envelope")]
    InvalidRecordEnvelope,
    #[error("sync engine: invalid record path")]
    InvalidRecordPath,
    #[error("sync engine: key epoch mismatch")]
    KeyEpochMismatch,
    #[error("sync engine: key epoch rollback rejected")]
    EpochRollback,
    #[error("sync engine: unsupported protocol version")]
    UnsupportedVersion,
    #[error("sync engine: space id mismatch")]
    SpaceMismatch,
    #[error("sync engine: device revoked")]
    DeviceRevoked,
    #[error("sync engine: manifest replay detected")]
    ManifestReplay,
    #[error("sync engine: manifest fork detected")]
    ManifestFork,
    #[error("sync engine: content hash mismatch")]
    ContentHashMismatch,
    #[error("sync engine: crypto error")]
    Crypto,
    #[error("sync engine: model error")]
    Model,
    #[error("sync engine: corrupt payload")]
    Corrupt,
}

impl From<SyncCryptoError> for SyncEngineError {
    fn from(err: SyncCryptoError) -> Self {
        match err {
            SyncCryptoError::UnsupportedVersion => Self::UnsupportedVersion,
            _ => Self::Crypto,
        }
    }
}

impl From<SyncModelError> for SyncEngineError {
    fn from(err: SyncModelError) -> Self {
        match err {
            SyncModelError::UnsupportedVersion => Self::UnsupportedVersion,
            _ => Self::Model,
        }
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// 返回冻结的 `RecordKind` 远端路径段名称。
pub fn record_kind_path_segment(kind: RecordKind) -> &'static str {
    match kind {
        RecordKind::Bookmark => "bookmark",
        RecordKind::Group => "group",
        RecordKind::Credential => "credential",
        RecordKind::Setting => "setting",
        RecordKind::ConnectionEvent => "connection_event",
        RecordKind::CommandEvent => "command_event",
        RecordKind::TransferEvent => "transfer_event",
    }
}

/// 计算 `record_id` 的 SHA-256 小写 hex（64 字符，用于隐匿远端路径中的 `record_id` / 设置键 / 主机名）。
pub fn record_id_hash_hex(record_id: &str) -> String {
    let mut h = Sha256::new();
    h.update(record_id.as_bytes());
    hex_lower(&h.finalize())
}

/// 构造不可变内容寻址记录对象相对路径：
/// `records/<kind>/<shard>/<id-hash>/<rev20>-<dev32>-<hash64>.enc`。
pub fn record_object_rel_path(
    kind: RecordKind,
    record_id: &str,
    revision: Revision,
    content_hash: &[u8; 32],
) -> Result<String, SyncEngineError> {
    validate_record_id_for_kind(record_id, kind)?;
    let kind_seg = record_kind_path_segment(kind);
    let id_hash = record_id_hash_hex(record_id);
    let shard = &id_hash[..2];
    let dev_hex = hex_lower(revision.device_id.as_bytes());
    let hash_hex = hex_lower(content_hash);
    Ok(format!(
        "records/{kind_seg}/{shard}/{id_hash}/{:020}-{dev_hex}-{hash_hex}.enc",
        revision.counter
    ))
}

/// 编码冻结单条记录信封 `TKREC1\0\0`。
pub fn encode_record_envelope(key_epoch: u64, sealed_ct: &[u8]) -> Result<Vec<u8>, SyncEngineError> {
    if sealed_ct.len() < MIN_RECORD_CT_LEN {
        return Err(SyncEngineError::InvalidRecordEnvelope);
    }
    let total = REC_HEADER_LEN
        .checked_add(sealed_ct.len())
        .ok_or(SyncEngineError::InvalidRecordEnvelope)?;
    if total > MAX_RECORD_ENVELOPE_BYTES {
        return Err(SyncEngineError::InvalidRecordEnvelope);
    }
    let ct_len = u32::try_from(sealed_ct.len()).map_err(|_| SyncEngineError::InvalidRecordEnvelope)?;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(REC_MAGIC);
    out.extend_from_slice(&REC_VERSION.to_be_bytes());
    out.extend_from_slice(&key_epoch.to_be_bytes());
    out.extend_from_slice(&ct_len.to_be_bytes());
    out.extend_from_slice(sealed_ct);
    Ok(out)
}

/// 解码并校验 `TKREC1\0\0` 信封，强制断言 `header.key_epoch == expected_key_epoch` 且无截断/尾随字节。
pub fn decode_record_envelope(
    bytes: &[u8],
    expected_key_epoch: u64,
) -> Result<Vec<u8>, SyncEngineError> {
    if bytes.len() > MAX_RECORD_ENVELOPE_BYTES || bytes.len() < REC_HEADER_LEN + MIN_RECORD_CT_LEN {
        return Err(SyncEngineError::InvalidRecordEnvelope);
    }
    if &bytes[0..8] != REC_MAGIC {
        return Err(SyncEngineError::InvalidRecordEnvelope);
    }
    let version = u16::from_be_bytes([bytes[8], bytes[9]]);
    if version != REC_VERSION {
        return Err(SyncEngineError::UnsupportedVersion);
    }
    let key_epoch = u64::from_be_bytes(
        bytes[10..18]
            .try_into()
            .map_err(|_| SyncEngineError::InvalidRecordEnvelope)?,
    );
    if key_epoch != expected_key_epoch {
        return Err(SyncEngineError::KeyEpochMismatch);
    }
    let ct_len = u32::from_be_bytes(
        bytes[18..22]
            .try_into()
            .map_err(|_| SyncEngineError::InvalidRecordEnvelope)?,
    ) as usize;
    if ct_len < MIN_RECORD_CT_LEN {
        return Err(SyncEngineError::InvalidRecordEnvelope);
    }
    let expected_total = REC_HEADER_LEN
        .checked_add(ct_len)
        .ok_or(SyncEngineError::InvalidRecordEnvelope)?;
    if bytes.len() != expected_total {
        return Err(SyncEngineError::InvalidRecordEnvelope);
    }
    Ok(bytes[REC_HEADER_LEN..expected_total].to_vec())
}

/// 加密并打包单条记录为 `TKREC1\0\0` 字节及其元数据引用。
#[allow(clippy::too_many_arguments)]
pub fn seal_record_object(
    root_key: &[u8; KEY_LEN],
    space_id: Uuid,
    key_epoch: u64,
    id: &str,
    kind: RecordKind,
    revision: Revision,
    content_hash: [u8; 32],
    deleted: bool,
    updated_at_unix_ms: i64,
    plaintext: &[u8],
) -> Result<(DeviceRecordRef, Vec<u8>), SyncEngineError> {
    if kind == RecordKind::Setting && deleted {
        return Err(SyncEngineError::Corrupt);
    }
    let rel_path = record_object_rel_path(kind, id, revision, &content_hash)?;
    let sealed_ct = encrypt_record(
        root_key,
        space_id,
        key_epoch,
        kind.as_u8(),
        deleted,
        revision.counter,
        revision.device_id,
        &content_hash,
        id,
        plaintext,
    )?;
    let envelope = encode_record_envelope(key_epoch, &sealed_ct)?;
    let entry = DeviceRecordRef {
        id: id.to_string(),
        kind,
        revision,
        content_hash,
        deleted,
        updated_at_unix_ms,
        key_epoch,
        object_rel_path: rel_path,
    };
    Ok((entry, envelope))
}

/// 解包、解密并恒定时间校验单条 `TKREC1\0\0` 记录对象。
pub fn open_record_object(
    entry: &DeviceRecordRef,
    envelope_bytes: &[u8],
    space_id: Uuid,
    root_key: &[u8; KEY_LEN],
) -> Result<Zeroizing<Vec<u8>>, SyncEngineError> {
    validate_device_record_ref(entry)?;
    if entry.kind == RecordKind::Setting && entry.deleted {
        return Err(SyncEngineError::Corrupt);
    }
    let sealed_ct = decode_record_envelope(envelope_bytes, entry.key_epoch)?;
    let plaintext = decrypt_record(
        root_key,
        space_id,
        entry.key_epoch,
        entry.kind.as_u8(),
        entry.deleted,
        entry.revision.counter,
        entry.revision.device_id,
        &entry.content_hash,
        &entry.id,
        &sealed_ct,
    )?;
    let computed = compute_content_hash(&plaintext);
    if !constant_time_eq(&computed, &entry.content_hash) {
        return Err(SyncEngineError::ContentHashMismatch);
    }
    Ok(plaintext)
}

/// `TKDEV1\0` 设备清单内的单条记录权威索引引用。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceRecordRef {
    pub id: RecordId,
    pub kind: RecordKind,
    pub revision: Revision,
    pub content_hash: [u8; 32],
    pub deleted: bool,
    pub updated_at_unix_ms: i64,
    pub key_epoch: u64,
    pub object_rel_path: String,
}

/// 严格校验 `DeviceRecordRef.object_rel_path` 与全部字段计算值精确一致。
pub fn validate_device_record_ref(entry: &DeviceRecordRef) -> Result<(), SyncEngineError> {
    if entry.object_rel_path.contains("..")
        || entry.object_rel_path.contains('\\')
        || entry.object_rel_path.starts_with('/')
        || fs_guard::has_forbidden_path_chars(&entry.object_rel_path)
    {
        return Err(SyncEngineError::InvalidRecordPath);
    }
    let expected = record_object_rel_path(
        entry.kind,
        &entry.id,
        entry.revision,
        &entry.content_hash,
    )?;
    if entry.object_rel_path != expected {
        return Err(SyncEngineError::InvalidRecordPath);
    }
    Ok(())
}

/// `TKDEV1\0` 加密私有体（`deny_unknown_fields`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceManifestBody {
    pub updated_at_unix_ms: i64,
    pub device_display_name: String,
    #[serde(default)]
    pub auto_replica_fingerprints: Vec<String>,
    #[serde(default)]
    pub delayed_replica_fingerprints: Vec<String>,
    #[serde(default)]
    pub records: Vec<DeviceRecordRef>,
}

/// 已验签并解密的设备清单结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecodedDeviceManifest {
    pub header: ParsedDeviceManifestHeader,
    pub body: DeviceManifestBody,
    pub envelope_sha256: [u8; 32],
}

/// 编码并签名 `TKDEV1\0` 设备清单信封。
pub fn encode_device_manifest(
    root_key: &[u8; KEY_LEN],
    keypair: &DeviceKeypair,
    space_id: Uuid,
    device_id: DeviceId,
    key_epoch: u64,
    manifest_seq: u64,
    body: &DeviceManifestBody,
) -> Result<Vec<u8>, SyncEngineError> {
    for entry in &body.records {
        validate_device_record_ref(entry)?;
    }
    let plain = serde_json::to_vec(body).map_err(|_| SyncEngineError::Corrupt)?;
    let env = seal_device_manifest_envelope(
        root_key,
        keypair,
        space_id,
        device_id,
        key_epoch,
        manifest_seq,
        &plain,
    )?;
    Ok(env)
}

/// 严格按顺序验证并解密 `TKDEV1\0` 设备清单：
/// 1. 校验魔数/版本/`space_id`/`device_id`/长度无尾随；
/// 2. 校验未出现在 `monotone_revoked` 中；
/// 3. 对照 `pubkey` 执行 Ed25519 验签（覆盖 `0..(61 + ct_len)`）；
/// 4. 校验 `manifest_seq` 防回放（若 `==` 且密文哈希不同则报 `ManifestFork`）；
/// 5. 使用 HKDF #6 与 AAD `0..61` 解密私有体并逐条校验 `object_rel_path`。
#[allow(clippy::too_many_arguments)]
pub fn decode_device_manifest(
    bytes: &[u8],
    root_key_for_epoch: impl Fn(u64) -> Option<[u8; KEY_LEN]>,
    expected_space_id: Uuid,
    expected_device_id: DeviceId,
    pubkey: &[u8; 32],
    revoked_devices: &BTreeSet<DeviceId>,
    last_accepted_seq: Option<u64>,
    last_accepted_ct_hash: Option<[u8; 32]>,
) -> Result<DecodedDeviceManifest, SyncEngineError> {
    if revoked_devices.contains(&expected_device_id) {
        return Err(SyncEngineError::DeviceRevoked);
    }
    let header = verify_device_manifest_signature(bytes, pubkey)?;
    if header.space_id != expected_space_id || header.device_id != expected_device_id {
        return Err(SyncEngineError::SpaceMismatch);
    }
    let envelope_sha256 = compute_content_hash(bytes);
    if let Some(prev_seq) = last_accepted_seq {
        if header.manifest_seq < prev_seq {
            return Err(SyncEngineError::ManifestReplay);
        }
        if header.manifest_seq == prev_seq
            && let Some(prev_hash) = last_accepted_ct_hash
            && !constant_time_eq(&envelope_sha256, &prev_hash)
        {
            return Err(SyncEngineError::ManifestFork);
        }
    }
    let rk = root_key_for_epoch(header.key_epoch).ok_or(SyncEngineError::KeyEpochMismatch)?;
    let plain = decrypt_device_manifest_body(&rk, bytes)?;
    let body: DeviceManifestBody =
        serde_json::from_slice(&plain).map_err(|_| SyncEngineError::Corrupt)?;
    let mut seen_ids = BTreeSet::new();
    for entry in &body.records {
        // 校验记录 ID 唯一且 entry.key_epoch <= header.key_epoch（防止伪造未来纪元引用）。
        if !seen_ids.insert(entry.id.as_str()) {
            return Err(SyncEngineError::Corrupt);
        }
        if entry.key_epoch > header.key_epoch {
            return Err(SyncEngineError::KeyEpochMismatch);
        }
        validate_device_record_ref(entry)?;
    }
    Ok(DecodedDeviceManifest {
        header,
        body,
        envelope_sha256,
    })
}

/// Phase A 全量内容哈希 diff 的本地 live 记录快照。
#[derive(Clone)]
pub struct LocalLiveRecord {
    pub id: RecordId,
    pub kind: RecordKind,
    pub content_hash: [u8; 32],
    pub plaintext: Zeroizing<Vec<u8>>,
    pub updated_at_unix_ms: i64,
}

impl std::fmt::Debug for LocalLiveRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalLiveRecord")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("plaintext_len", &self.plaintext.len())
            .field("updated_at_unix_ms", &self.updated_at_unix_ms)
            .finish()
    }
}

/// Phase A 全量哈希 diff 输出。
#[derive(Clone, Debug, Default)]
pub struct FullDiffPlan {
    pub to_upsert: Vec<LocalLiveRecord>,
    pub to_tombstone: Vec<(RecordId, RecordKind)>,
}

/// Phase A 全序锁内全量内容哈希 diff（零写路径钩子、零锁反转）。
///
/// - `live - index` → 新增推送；
/// - `live` 与 `index` 同 ID 但 `content_hash` 不同（或本地此前为墓碑）→ 更新推送；
/// - `index - live` → 离线删除生成墓碑（`RecordKind::Setting` 严禁墓碑，直接跳过）。
pub fn compute_full_diff(
    live_records: &[LocalLiveRecord],
    index_records: &BTreeMap<RecordId, LocalRecordMeta>,
) -> FullDiffPlan {
    let mut plan = FullDiffPlan::default();
    let mut live_ids = BTreeSet::new();

    for rec in live_records {
        live_ids.insert(rec.id.as_str());
        match index_records.get(&rec.id) {
            None => plan.to_upsert.push(rec.clone()),
            Some(meta) if meta.deleted || meta.content_hash != rec.content_hash => {
                plan.to_upsert.push(rec.clone());
            }
            Some(_) => {}
        }
    }

    for (id, meta) in index_records {
        if !meta.deleted && meta.kind != RecordKind::Setting && !live_ids.contains(id.as_str()) {
            plan.to_tombstone.push((id.clone(), meta.kind));
        }
    }

    plan
}

/// `space.enc` 并发合并结果。
#[derive(Clone, Debug)]
pub struct SpaceMergeOutcome {
    pub merged: SpaceManifest,
    /// 若远端缺失某些本地信息（合并后与远端不同），调用方应写回合并结果。
    pub needs_upload: bool,
    /// 若被动合并采用了远端不同的 `credential_sync_enabled` 值，提示调用方告警（绝不静默切换）。
    pub credential_sync_remote_override: bool,
}

/// 合并本地与远端 `SpaceManifest`（闭环 `F-PROTO-1` 与提醒 #3）：
/// - `protocol_version` 必须等于 `SPACE_PROTOCOL_VERSION`；
/// - `key_epoch` 只升不降（远端低于 `local_key_epoch` 拒收报 `EpochRollback`）；
/// - `device_registry` 取并集；
/// - `revoked_devices` 取并集且同步写入只增不减的 `monotone_revoked`；
/// - `*_cleared_at_unix_ms` 取最大值；
/// - `credential_sync_enabled`：若 `explicit_local_credential_sync` 为 `Some(v)` 则保留显式本地开关意图；
///   若为 `None`（被动合并），采用远端值并在发生变化时置位 `credential_sync_remote_override`。
pub fn merge_space_manifests(
    local: &SpaceManifest,
    remote: &SpaceManifest,
    monotone_revoked: &mut BTreeSet<DeviceId>,
    local_key_epoch: u64,
    explicit_local_credential_sync: Option<bool>,
) -> Result<SpaceMergeOutcome, SyncEngineError> {
    if remote.protocol_version != SPACE_PROTOCOL_VERSION {
        return Err(SyncEngineError::UnsupportedVersion);
    }
    if remote.space_id != local.space_id {
        return Err(SyncEngineError::SpaceMismatch);
    }
    if remote.key_epoch < local_key_epoch {
        return Err(SyncEngineError::EpochRollback);
    }

    // 合并设备登记表并集。
    let mut devices: BTreeMap<DeviceId, DeviceEntry> = BTreeMap::new();
    for entry in &local.device_registry {
        devices.insert(entry.device_id, entry.clone());
    }
    for entry in &remote.device_registry {
        devices
            .entry(entry.device_id)
            .and_modify(|cur| {
                if entry.added_at_unix_ms < cur.added_at_unix_ms {
                    *cur = entry.clone();
                }
            })
            .or_insert_with(|| entry.clone());
    }

    // 合并已吊销设备并集（只增不减）。
    let mut revoked: BTreeMap<DeviceId, RevokedDeviceEntry> = BTreeMap::new();
    for entry in &local.revoked_devices {
        revoked.insert(entry.device_id, entry.clone());
        monotone_revoked.insert(entry.device_id);
    }
    for entry in &remote.revoked_devices {
        revoked
            .entry(entry.device_id)
            .and_modify(|cur| {
                if entry.revoked_at_unix_ms < cur.revoked_at_unix_ms {
                    *cur = entry.clone();
                }
            })
            .or_insert_with(|| entry.clone());
        monotone_revoked.insert(entry.device_id);
    }

    let use_remote_epoch = remote.key_epoch > local.key_epoch;
    let key_epoch = local.key_epoch.max(remote.key_epoch);

    let (kdf_params, salt, pw_wrapped, rec_wrapped) = if use_remote_epoch {
        (
            remote.kdf_params.clone(),
            remote.salt,
            remote.passphrase_wrapped_root_key.clone(),
            remote.recovery_wrapped_root_key.clone(),
        )
    } else {
        (
            local.kdf_params.clone(),
            local.salt,
            local.passphrase_wrapped_root_key.clone(),
            local.recovery_wrapped_root_key.clone(),
        )
    };

    let (credential_sync_enabled, credential_sync_remote_override) =
        match explicit_local_credential_sync {
            Some(explicit) => (explicit, false),
            None => (
                remote.credential_sync_enabled,
                remote.credential_sync_enabled != local.credential_sync_enabled,
            ),
        };

    let max_opt = |a: Option<u64>, b: Option<u64>| match (a, b) {
        (Some(x), Some(y)) => Some(x.max(y)),
        (Some(x), None) | (None, Some(x)) => Some(x),
        (None, None) => None,
    };

    let merged = SpaceManifest {
        space_id: local.space_id,
        protocol_version: SPACE_PROTOCOL_VERSION,
        key_epoch,
        kdf_params,
        salt,
        passphrase_wrapped_root_key: pw_wrapped,
        recovery_wrapped_root_key: rec_wrapped,
        created_at_unix_ms: local.created_at_unix_ms.min(remote.created_at_unix_ms),
        credential_sync_enabled,
        device_registry: devices.into_values().collect(),
        revoked_devices: revoked.into_values().collect(),
        transfer_history_cleared_at_unix_ms: max_opt(
            local.transfer_history_cleared_at_unix_ms,
            remote.transfer_history_cleared_at_unix_ms,
        ),
        command_history_cleared_at_unix_ms: max_opt(
            local.command_history_cleared_at_unix_ms,
            remote.command_history_cleared_at_unix_ms,
        ),
    };

    let needs_upload = &merged != remote;
    Ok(SpaceMergeOutcome {
        merged,
        needs_upload,
        credential_sync_remote_override,
    })
}

/// 共同自动副本检测状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplicaOverlapStatus {
    Ok,
    GistDelayedOnly,
    NoCommonAutoReplica,
}

/// 检测本机与所有未吊销远端设备之间是否存在共同自动副本。
pub fn detect_replica_overlap(
    local_auto: &BTreeSet<String>,
    local_delayed: &BTreeSet<String>,
    remote_fingerprints: &BTreeMap<DeviceId, DeviceReplicaFingerprints>,
    revoked_devices: &BTreeSet<DeviceId>,
) -> ReplicaOverlapStatus {
    let mut saw_no_auto = false;
    let mut saw_delayed_only = false;

    for (dev_id, fps) in remote_fingerprints {
        if revoked_devices.contains(dev_id) {
            continue;
        }
        let has_common_auto = local_auto.iter().any(|fp| fps.auto.contains(fp));
        if !has_common_auto {
            let has_common_delayed = local_delayed.iter().any(|fp| fps.delayed.contains(fp));
            if has_common_delayed {
                saw_delayed_only = true;
            } else {
                saw_no_auto = true;
            }
        }
    }

    if saw_no_auto {
        ReplicaOverlapStatus::NoCommonAutoReplica
    } else if saw_delayed_only {
        ReplicaOverlapStatus::GistDelayedOnly
    } else {
        ReplicaOverlapStatus::Ok
    }
}

/// 本轮推拉编排输入快照（来自 Phase A 全序短锁）。
pub struct SyncRoundInput<'a> {
    pub space_id: Uuid,
    pub device_id: DeviceId,
    pub device_display_name: String,
    pub key_epoch: u64,
    pub root_key: [u8; KEY_LEN],
    pub previous_root_keys: BTreeMap<u64, [u8; KEY_LEN]>,
    pub device_keypair: &'a DeviceKeypair,
    pub manifest: SpaceManifest,
    pub self_manifest_seq: u64,
    pub device_manifest_seqs: BTreeMap<DeviceId, u64>,
    pub device_manifest_hashes: BTreeMap<DeviceId, [u8; 32]>,
    pub known_active_devices: BTreeSet<DeviceId>,
    pub monotone_revoked_devices: BTreeSet<DeviceId>,
    pub space_etag: Option<String>,
    pub self_manifest_etag: Option<String>,
    pub local_fingerprints: DeviceReplicaFingerprints,
    pub existing_records: BTreeMap<RecordId, LocalRecordMeta>,
    pub pending_pushes: Vec<PendingPushItem>,
    /// 远端旧本机包缺失（`Ok(None)`）时供包级适配器（Gist）重建首包的本地 live 快照（WebDAV/S3 忽略）。
    pub full_live_fallback: Option<&'a [LocalLiveRecord]>,
    pub vault_locked: bool,
    pub explicit_local_credential_sync: Option<bool>,
    pub now_unix_ms: i64,
}

/// 待推送单条记录或墓碑。
#[derive(Clone)]
pub struct PendingPushItem {
    pub id: RecordId,
    pub kind: RecordKind,
    pub revision: Revision,
    pub content_hash: [u8; 32],
    pub deleted: bool,
    pub plaintext: Zeroizing<Vec<u8>>,
    pub updated_at_unix_ms: i64,
}

/// 已成功推送的记录凭证（供 Phase C 按 `(rev, hash)` CAS 移除 `dirty_queue`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushedRecordInfo {
    pub id: RecordId,
    pub kind: RecordKind,
    pub revision: Revision,
    pub content_hash: [u8; 32],
    pub deleted: bool,
}

/// 已解密并验真的远端记录。
pub struct PulledRecord {
    pub entry: DeviceRecordRef,
    pub plaintext: Zeroizing<Vec<u8>>,
}

/// 单轮同步状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncRunOutcomeStatus {
    Success,
    PartialSuccess,
    VaultLocked,
    Aborted,
    Failed,
}

impl SyncRunOutcomeStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::PartialSuccess => "partial_success",
            Self::VaultLocked => "vault_locked",
            Self::Aborted => "aborted",
            Self::Failed => "failed",
        }
    }
}

/// 远端 `space.enc` 异常态标记（供 UI 展示精确引导）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteSpaceManifestIssue {
    None,
    CorruptOrWrongKey,
    UnsupportedVersion,
    EpochRollback,
    /// 远端 `key_epoch` 高于本机且本机尚无对应新纪元根密钥，需先更新密钥/重新加入。
    KeyEpochUpgradeRequired,
}

/// 单轮同步输出摘要与变更集合。
pub struct SyncRoundOutput {
    pub status: SyncRunOutcomeStatus,
    pub error_code: Option<&'static str>,
    pub remote_space_issue: RemoteSpaceManifestIssue,
    pub manifest: SpaceManifest,
    pub space_etag: Option<String>,
    pub self_manifest_seq: u64,
    pub self_manifest_etag: Option<String>,
    /// 本轮是否已成功上传/确认本机 `manifest.enc`；为 `false` 时 `pushed` 必为空，调用方严禁移除 `dirty_queue`。
    pub manifest_uploaded: bool,
    /// 若本轮已上传部分不可变记录对象但 `manifest.enc` 写入失败，记录未提交数量供诊断（下次幂等补写）。
    pub uncommitted_uploaded_count: usize,
    pub device_manifest_seqs: BTreeMap<DeviceId, u64>,
    pub device_manifest_hashes: BTreeMap<DeviceId, [u8; 32]>,
    pub known_active_devices: BTreeSet<DeviceId>,
    pub monotone_revoked_devices: BTreeSet<DeviceId>,
    pub remote_device_fingerprints: BTreeMap<DeviceId, DeviceReplicaFingerprints>,
    /// 各远端设备声明副本指纹对应的清单时间戳（`updated_at_unix_ms`，供多副本合并防旧快照回退）。
    pub remote_device_fingerprints_updated_at: BTreeMap<DeviceId, i64>,
    pub pushed: Vec<PushedRecordInfo>,
    pub pulled: Vec<PulledRecord>,
    pub missing_or_corrupt_count: usize,
    pub missing_device_count: usize,
    pub failed_count: usize,
    pub vault_locked_skipped_credentials: bool,
    pub credential_sync_remote_override: bool,
    pub overlap_status: ReplicaOverlapStatus,
    pub redacted_summary: String,
}

pub(crate) fn format_redacted_summary(
    kind_str: &str,
    status: SyncRunOutcomeStatus,
    pushed: usize,
    pulled: usize,
    failed: usize,
    error_code: Option<&'static str>,
    elapsed_ms: u128,
) -> String {
    format!(
        "sync_run replica_kind={kind_str} status={} pushed={pushed} pulled={pulled} failed={failed} error_code={} elapsed_ms={elapsed_ms}",
        status.as_str(),
        error_code.unwrap_or("none")
    )
}

pub(crate) fn decode_pubkey_32(b64: &str) -> Result<[u8; 32], SyncEngineError> {
    let raw = decode_base64_standard(b64)?;
    raw.try_into().map_err(|_| SyncEngineError::Corrupt)
}

/// 执行单副本端到端推拉编排（Phase B，锁外异步执行，每请求前调用 `is_aborted()` 协作退出）。
pub async fn run_replica_sync_round<F>(
    adapter: &dyn SyncReplicaAdapter,
    input: SyncRoundInput<'_>,
    is_aborted: F,
) -> SyncRoundOutput
where
    F: Fn() -> bool,
{
    let start = Instant::now();
    let kind_str = adapter.replica_kind().as_str();
    let mut manifest = input.manifest;
    let mut space_etag = input.space_etag;
    let mut self_manifest_seq = input.self_manifest_seq;
    let mut self_manifest_etag = input.self_manifest_etag;
    let mut device_manifest_seqs = input.device_manifest_seqs;
    let mut device_manifest_hashes = input.device_manifest_hashes;
    let mut known_active_devices = input.known_active_devices;
    let mut monotone_revoked_devices = input.monotone_revoked_devices;
    let mut remote_device_fingerprints: BTreeMap<DeviceId, DeviceReplicaFingerprints> =
        BTreeMap::new();
    let remote_device_fingerprints_updated_at: std::sync::Mutex<BTreeMap<DeviceId, i64>> =
        std::sync::Mutex::new(BTreeMap::new());
    let mut pushed = Vec::new();
    let mut pulled = Vec::new();
    let manifest_uploaded = std::sync::atomic::AtomicBool::new(false);
    let uncommitted_uploaded_count = std::sync::atomic::AtomicUsize::new(0usize);
    let mut missing_or_corrupt_count = 0usize;
    let mut missing_device_count = 0usize;
    let mut failed_count = 0usize;
    let mut vault_locked_skipped_credentials = false;
    let mut credential_sync_remote_override = false;
    let mut remote_space_issue = RemoteSpaceManifestIssue::None;
    let mut last_error_code: Option<&'static str> = None;

    let finalize = |status: SyncRunOutcomeStatus,
                    err_code: Option<&'static str>,
                    issue: RemoteSpaceManifestIssue,
                    manifest: SpaceManifest,
                    space_etag: Option<String>,
                    self_manifest_seq: u64,
                    self_manifest_etag: Option<String>,
                    device_manifest_seqs: BTreeMap<DeviceId, u64>,
                    device_manifest_hashes: BTreeMap<DeviceId, [u8; 32]>,
                    known_active_devices: BTreeSet<DeviceId>,
                    monotone_revoked_devices: BTreeSet<DeviceId>,
                    remote_device_fingerprints: BTreeMap<DeviceId, DeviceReplicaFingerprints>,
                    mut pushed: Vec<PushedRecordInfo>,
                    pulled: Vec<PulledRecord>,
                    missing_or_corrupt_count: usize,
                    missing_device_count: usize,
                    failed_count: usize,
                    vault_locked_skipped_credentials: bool,
                    credential_sync_remote_override: bool| {
        let uploaded_flag = manifest_uploaded.load(std::sync::atomic::Ordering::Relaxed);
        let mut uncommitted =
            uncommitted_uploaded_count.load(std::sync::atomic::Ordering::Relaxed);
        if !uploaded_flag && !pushed.is_empty() {
            uncommitted = uncommitted.max(pushed.len());
            pushed.clear();
        }
        let overlap_status = detect_replica_overlap(
            &input.local_fingerprints.auto,
            &input.local_fingerprints.delayed,
            &remote_device_fingerprints,
            &monotone_revoked_devices,
        );
        let summary = format_redacted_summary(
            kind_str,
            status,
            pushed.len(),
            pulled.len(),
            failed_count + missing_or_corrupt_count + missing_device_count,
            err_code,
            start.elapsed().as_millis(),
        );
        SyncRoundOutput {
            status,
            error_code: err_code,
            remote_space_issue: issue,
            manifest,
            space_etag,
            self_manifest_seq,
            self_manifest_etag,
            manifest_uploaded: uploaded_flag,
            uncommitted_uploaded_count: uncommitted,
            device_manifest_seqs,
            device_manifest_hashes,
            known_active_devices,
            monotone_revoked_devices,
            remote_device_fingerprints,
            remote_device_fingerprints_updated_at: remote_device_fingerprints_updated_at
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
            pushed,
            pulled,
            missing_or_corrupt_count,
            missing_device_count,
            failed_count,
            vault_locked_skipped_credentials,
            credential_sync_remote_override,
            overlap_status,
            redacted_summary: summary,
        }
    };

    let root_lookup = |epoch: u64| -> Option<[u8; KEY_LEN]> {
        if epoch == input.key_epoch {
            Some(input.root_key)
        } else {
            input.previous_root_keys.get(&epoch).copied()
        }
    };

    // 1. 拉取并合并 space.enc（带 If-Match 412 重读合并，最多重试 2 次）。
    if is_aborted() {
        return finalize(
            SyncRunOutcomeStatus::Aborted,
            Some("aborted"),
            remote_space_issue,
            manifest,
            space_etag,
            self_manifest_seq,
            self_manifest_etag,
            device_manifest_seqs,
            device_manifest_hashes,
            known_active_devices,
            monotone_revoked_devices,
            remote_device_fingerprints,
            pushed,
            pulled,
            missing_or_corrupt_count,
            missing_device_count,
            failed_count,
            vault_locked_skipped_credentials,
            credential_sync_remote_override,
        );
    }

    let mut space_synced = false;
    for attempt in 0..=MAX_MANIFEST_CONFLICT_RETRIES {
        if is_aborted() {
            return finalize(
                SyncRunOutcomeStatus::Aborted,
                Some("aborted"),
                remote_space_issue,
                manifest,
                space_etag,
                self_manifest_seq,
                self_manifest_etag,
                device_manifest_seqs,
                device_manifest_hashes,
                known_active_devices,
                monotone_revoked_devices,
                remote_device_fingerprints,
                pushed,
                pulled,
                missing_or_corrupt_count,
                missing_device_count,
                failed_count,
                vault_locked_skipped_credentials,
                credential_sync_remote_override,
            );
        }
        match adapter.get_space_manifest().await {
            Ok(None) => {
                // 本机已被单调吊销时，即便远端 space.enc 缺失也严禁重新上传。
                if monotone_revoked_devices.contains(&input.device_id) {
                    return finalize(
                        SyncRunOutcomeStatus::Failed,
                        Some("device_revoked"),
                        remote_space_issue,
                        manifest,
                        space_etag,
                        self_manifest_seq,
                        self_manifest_etag,
                        device_manifest_seqs,
                        device_manifest_hashes,
                        known_active_devices,
                        monotone_revoked_devices,
                        remote_device_fingerprints,
                        pushed,
                        pulled,
                        missing_or_corrupt_count,
                        missing_device_count,
                        failed_count + 1,
                        vault_locked_skipped_credentials,
                        credential_sync_remote_override,
                    );
                }
                // 首次推送：上传本地 space.enc。
                let env = match encode_manifest_envelope(&manifest, &input.root_key) {
                    Ok(b) => b,
                    Err(_) => {
                        return finalize(
                            SyncRunOutcomeStatus::Failed,
                            Some("corrupt"),
                            RemoteSpaceManifestIssue::CorruptOrWrongKey,
                            manifest,
                            space_etag,
                            self_manifest_seq,
                            self_manifest_etag,
                            device_manifest_seqs,
                            device_manifest_hashes,
                            known_active_devices,
                            monotone_revoked_devices,
                            remote_device_fingerprints,
                            pushed,
                            pulled,
                            missing_or_corrupt_count,
                            missing_device_count,
                            failed_count + 1,
                            vault_locked_skipped_credentials,
                            credential_sync_remote_override,
                        );
                    }
                };
                match adapter.put_space_manifest(env, None).await {
                    Ok(etag) => {
                        space_etag = etag;
                        space_synced = true;
                        break;
                    }
                    Err(SyncAdapterError::Conflict) if attempt < MAX_MANIFEST_CONFLICT_RETRIES => {
                        continue;
                    }
                    Err(err) => {
                        return finalize(
                            SyncRunOutcomeStatus::Failed,
                            Some(err.as_code()),
                            remote_space_issue,
                            manifest,
                            space_etag,
                            self_manifest_seq,
                            self_manifest_etag,
                            device_manifest_seqs,
                            device_manifest_hashes,
                            known_active_devices,
                            monotone_revoked_devices,
                            remote_device_fingerprints,
                            pushed,
                            pulled,
                            missing_or_corrupt_count,
                            missing_device_count,
                            failed_count + 1,
                            vault_locked_skipped_credentials,
                            credential_sync_remote_override,
                        );
                    }
                }
            }
            Ok(Some(blob)) => {
                let remote_man = match decode_manifest_envelope(&blob.bytes, &input.root_key) {
                    Ok(m) => m,
                    Err(SyncModelError::UnsupportedVersion) => {
                        remote_space_issue = RemoteSpaceManifestIssue::UnsupportedVersion;
                        return finalize(
                            SyncRunOutcomeStatus::Failed,
                            Some("unsupported_version"),
                            remote_space_issue,
                            manifest,
                            space_etag,
                            self_manifest_seq,
                            self_manifest_etag,
                            device_manifest_seqs,
                            device_manifest_hashes,
                            known_active_devices,
                            monotone_revoked_devices,
                            remote_device_fingerprints,
                            pushed,
                            pulled,
                            missing_or_corrupt_count,
                            missing_device_count,
                            failed_count + 1,
                            vault_locked_skipped_credentials,
                            credential_sync_remote_override,
                        );
                    }
                    Err(_) => {
                        remote_space_issue = RemoteSpaceManifestIssue::CorruptOrWrongKey;
                        return finalize(
                            SyncRunOutcomeStatus::Failed,
                            Some("corrupt"),
                            remote_space_issue,
                            manifest,
                            space_etag,
                            self_manifest_seq,
                            self_manifest_etag,
                            device_manifest_seqs,
                            device_manifest_hashes,
                            known_active_devices,
                            monotone_revoked_devices,
                            remote_device_fingerprints,
                            pushed,
                            pulled,
                            missing_or_corrupt_count,
                            missing_device_count,
                            failed_count + 1,
                            vault_locked_skipped_credentials,
                            credential_sync_remote_override,
                        );
                    }
                };
                match merge_space_manifests(
                    &manifest,
                    &remote_man,
                    &mut monotone_revoked_devices,
                    input.key_epoch,
                    input.explicit_local_credential_sync,
                ) {
                    Ok(outcome) => {
                        manifest = outcome.merged;
                        credential_sync_remote_override |= outcome.credential_sync_remote_override;
                        // I-5：合并后立即检查本机是否已被远端吊销，严禁继续上传任何对象或 manifest.enc。
                        if monotone_revoked_devices.contains(&input.device_id) {
                            return finalize(
                                SyncRunOutcomeStatus::Failed,
                                Some("device_revoked"),
                                remote_space_issue,
                                manifest,
                                space_etag,
                                self_manifest_seq,
                                self_manifest_etag,
                                device_manifest_seqs,
                                device_manifest_hashes,
                                known_active_devices,
                                monotone_revoked_devices,
                                remote_device_fingerprints,
                                pushed,
                                pulled,
                                missing_or_corrupt_count,
                                missing_device_count,
                                failed_count + 1,
                                vault_locked_skipped_credentials,
                                credential_sync_remote_override,
                            );
                        }
                        // M-8：远端 key_epoch 更高且本机无新纪元根密钥时 fail-closed，严禁用旧纪元强推 manifest.enc。
                        if manifest.key_epoch > input.key_epoch
                            && root_lookup(manifest.key_epoch).is_none()
                        {
                            remote_space_issue = RemoteSpaceManifestIssue::KeyEpochUpgradeRequired;
                            return finalize(
                                SyncRunOutcomeStatus::Failed,
                                Some("key_epoch_upgrade_required"),
                                remote_space_issue,
                                manifest,
                                space_etag,
                                self_manifest_seq,
                                self_manifest_etag,
                                device_manifest_seqs,
                                device_manifest_hashes,
                                known_active_devices,
                                monotone_revoked_devices,
                                remote_device_fingerprints,
                                pushed,
                                pulled,
                                missing_or_corrupt_count,
                                missing_device_count,
                                failed_count + 1,
                                vault_locked_skipped_credentials,
                                credential_sync_remote_override,
                            );
                        }
                        if !outcome.needs_upload {
                            space_etag = blob.etag;
                            space_synced = true;
                            break;
                        }
                        let encode_key = match root_lookup(manifest.key_epoch) {
                            Some(k) => k,
                            None => {
                                remote_space_issue =
                                    RemoteSpaceManifestIssue::KeyEpochUpgradeRequired;
                                return finalize(
                                    SyncRunOutcomeStatus::Failed,
                                    Some("key_epoch_upgrade_required"),
                                    remote_space_issue,
                                    manifest,
                                    space_etag,
                                    self_manifest_seq,
                                    self_manifest_etag,
                                    device_manifest_seqs,
                                    device_manifest_hashes,
                                    known_active_devices,
                                    monotone_revoked_devices,
                                    remote_device_fingerprints,
                                    pushed,
                                    pulled,
                                    missing_or_corrupt_count,
                                    missing_device_count,
                                    failed_count + 1,
                                    vault_locked_skipped_credentials,
                                    credential_sync_remote_override,
                                );
                            }
                        };
                        let env = match encode_manifest_envelope(&manifest, &encode_key) {
                            Ok(b) => b,
                            Err(_) => {
                                return finalize(
                                    SyncRunOutcomeStatus::Failed,
                                    Some("corrupt"),
                                    RemoteSpaceManifestIssue::CorruptOrWrongKey,
                                    manifest,
                                    space_etag,
                                    self_manifest_seq,
                                    self_manifest_etag,
                                    device_manifest_seqs,
                                    device_manifest_hashes,
                                    known_active_devices,
                                    monotone_revoked_devices,
                                    remote_device_fingerprints,
                                    pushed,
                                    pulled,
                                    missing_or_corrupt_count,
                                    missing_device_count,
                                    failed_count + 1,
                                    vault_locked_skipped_credentials,
                                    credential_sync_remote_override,
                                );
                            }
                        };
                        match adapter.put_space_manifest(env, blob.etag).await {
                            Ok(new_etag) => {
                                space_etag = new_etag;
                                space_synced = true;
                                break;
                            }
                            Err(SyncAdapterError::Conflict)
                                if attempt < MAX_MANIFEST_CONFLICT_RETRIES =>
                            {
                                continue;
                            }
                            Err(err) => {
                                return finalize(
                                    SyncRunOutcomeStatus::Failed,
                                    Some(err.as_code()),
                                    remote_space_issue,
                                    manifest,
                                    space_etag,
                                    self_manifest_seq,
                                    self_manifest_etag,
                                    device_manifest_seqs,
                                    device_manifest_hashes,
                                    known_active_devices,
                                    monotone_revoked_devices,
                                    remote_device_fingerprints,
                                    pushed,
                                    pulled,
                                    missing_or_corrupt_count,
                                    missing_device_count,
                                    failed_count + 1,
                                    vault_locked_skipped_credentials,
                                    credential_sync_remote_override,
                                );
                            }
                        }
                    }
                    Err(SyncEngineError::EpochRollback) => {
                        remote_space_issue = RemoteSpaceManifestIssue::EpochRollback;
                        return finalize(
                            SyncRunOutcomeStatus::Failed,
                            Some("epoch_rollback"),
                            remote_space_issue,
                            manifest,
                            space_etag,
                            self_manifest_seq,
                            self_manifest_etag,
                            device_manifest_seqs,
                            device_manifest_hashes,
                            known_active_devices,
                            monotone_revoked_devices,
                            remote_device_fingerprints,
                            pushed,
                            pulled,
                            missing_or_corrupt_count,
                            missing_device_count,
                            failed_count + 1,
                            vault_locked_skipped_credentials,
                            credential_sync_remote_override,
                        );
                    }
                    Err(SyncEngineError::UnsupportedVersion) => {
                        remote_space_issue = RemoteSpaceManifestIssue::UnsupportedVersion;
                        return finalize(
                            SyncRunOutcomeStatus::Failed,
                            Some("unsupported_version"),
                            remote_space_issue,
                            manifest,
                            space_etag,
                            self_manifest_seq,
                            self_manifest_etag,
                            device_manifest_seqs,
                            device_manifest_hashes,
                            known_active_devices,
                            monotone_revoked_devices,
                            remote_device_fingerprints,
                            pushed,
                            pulled,
                            missing_or_corrupt_count,
                            missing_device_count,
                            failed_count + 1,
                            vault_locked_skipped_credentials,
                            credential_sync_remote_override,
                        );
                    }
                    Err(_) => {
                        remote_space_issue = RemoteSpaceManifestIssue::CorruptOrWrongKey;
                        return finalize(
                            SyncRunOutcomeStatus::Failed,
                            Some("corrupt"),
                            remote_space_issue,
                            manifest,
                            space_etag,
                            self_manifest_seq,
                            self_manifest_etag,
                            device_manifest_seqs,
                            device_manifest_hashes,
                            known_active_devices,
                            monotone_revoked_devices,
                            remote_device_fingerprints,
                            pushed,
                            pulled,
                            missing_or_corrupt_count,
                            missing_device_count,
                            failed_count + 1,
                            vault_locked_skipped_credentials,
                            credential_sync_remote_override,
                        );
                    }
                }
            }
            Err(err) => {
                return finalize(
                    SyncRunOutcomeStatus::Failed,
                    Some(err.as_code()),
                    remote_space_issue,
                    manifest,
                    space_etag,
                    self_manifest_seq,
                    self_manifest_etag,
                    device_manifest_seqs,
                    device_manifest_hashes,
                    known_active_devices,
                    monotone_revoked_devices,
                    remote_device_fingerprints,
                    pushed,
                    pulled,
                    missing_or_corrupt_count,
                    missing_device_count,
                    failed_count + 1,
                    vault_locked_skipped_credentials,
                    credential_sync_remote_override,
                );
            }
        }
    }
    if !space_synced {
        return finalize(
            SyncRunOutcomeStatus::Failed,
            Some("conflict"),
            remote_space_issue,
            manifest,
            space_etag,
            self_manifest_seq,
            self_manifest_etag,
            device_manifest_seqs,
            device_manifest_hashes,
            known_active_devices,
            monotone_revoked_devices,
            remote_device_fingerprints,
            pushed,
            pulled,
            missing_or_corrupt_count,
            missing_device_count,
            failed_count + 1,
            vault_locked_skipped_credentials,
            credential_sync_remote_override,
        );
    }

    // 2. 推送待上传记录与墓碑（不可变内容寻址 `TKREC1\0\0` 对象）。
    // C-1：严禁吞掉 get_device_manifest(self) 的网络/权限/损坏错误；仅 Ok(None) 允许按首次创建空清单。
    let mut self_record_refs: BTreeMap<RecordId, DeviceRecordRef> = BTreeMap::new();
    let remote_self_exists: bool;
    if is_aborted() {
        return finalize(
            SyncRunOutcomeStatus::Aborted,
            Some("aborted"),
            remote_space_issue,
            manifest,
            space_etag,
            self_manifest_seq,
            self_manifest_etag,
            device_manifest_seqs,
            device_manifest_hashes,
            known_active_devices,
            monotone_revoked_devices,
            remote_device_fingerprints,
            pushed,
            pulled,
            missing_or_corrupt_count,
            missing_device_count,
            failed_count,
            vault_locked_skipped_credentials,
            credential_sync_remote_override,
        );
    }
    match adapter.get_device_manifest(input.device_id).await {
        Ok(None) => {
            remote_self_exists = false;
        }
        Ok(Some(self_blob)) => {
            self_manifest_etag = self_blob.etag;
            match decode_device_manifest(
                &self_blob.bytes,
                root_lookup,
                input.space_id,
                input.device_id,
                &input.device_keypair.public_key(),
                &monotone_revoked_devices,
                None,
                None,
            ) {
                Ok(decoded) => {
                    remote_self_exists = true;
                    if decoded.header.manifest_seq > self_manifest_seq {
                        self_manifest_seq = decoded.header.manifest_seq;
                    }
                    for r in decoded.body.records {
                        self_record_refs.insert(r.id.clone(), r);
                    }
                }
                Err(_) => {
                    // 远端既有本机 manifest.enc 损坏或验签失败：fail-closed 绝不覆写！
                    return finalize(
                        SyncRunOutcomeStatus::Failed,
                        Some("corrupt"),
                        remote_space_issue,
                        manifest,
                        space_etag,
                        self_manifest_seq,
                        self_manifest_etag,
                        device_manifest_seqs,
                        device_manifest_hashes,
                        known_active_devices,
                        monotone_revoked_devices,
                        remote_device_fingerprints,
                        pushed,
                        pulled,
                        missing_or_corrupt_count + 1,
                        missing_device_count,
                        failed_count,
                        vault_locked_skipped_credentials,
                        credential_sync_remote_override,
                    );
                }
            }
        }
        Err(err) => {
            // 读取远端既有本机 manifest.enc 失败（如 503/429/断网）：fail-closed 绝不以空清单覆盖！
            return finalize(
                SyncRunOutcomeStatus::Failed,
                Some(err.as_code()),
                remote_space_issue,
                manifest,
                space_etag,
                self_manifest_seq,
                self_manifest_etag,
                device_manifest_seqs,
                device_manifest_hashes,
                known_active_devices,
                monotone_revoked_devices,
                remote_device_fingerprints,
                pushed,
                pulled,
                missing_or_corrupt_count,
                missing_device_count,
                failed_count + 1,
                vault_locked_skipped_credentials,
                credential_sync_remote_override,
            );
        }
    }

    for item in &input.pending_pushes {
        if is_aborted() {
            return finalize(
                SyncRunOutcomeStatus::Aborted,
                Some("aborted"),
                remote_space_issue,
                manifest,
                space_etag,
                self_manifest_seq,
                self_manifest_etag,
                device_manifest_seqs,
                device_manifest_hashes,
                known_active_devices,
                monotone_revoked_devices,
                remote_device_fingerprints,
                pushed,
                pulled,
                missing_or_corrupt_count,
                missing_device_count,
                failed_count,
                vault_locked_skipped_credentials,
                credential_sync_remote_override,
            );
        }
        if item.kind == RecordKind::Credential && input.vault_locked {
            vault_locked_skipped_credentials = true;
            continue;
        }
        if item.kind == RecordKind::Credential && !manifest.credential_sync_enabled {
            continue;
        }
        let sealed = match seal_record_object(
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
            Ok(pair) => pair,
            Err(_) => {
                failed_count += 1;
                last_error_code = Some("corrupt");
                continue;
            }
        };
        match adapter
            .put_record(sealed.0.object_rel_path.clone(), sealed.1, true)
            .await
        {
            Ok(_) => {
                self_record_refs.insert(item.id.clone(), sealed.0);
                pushed.push(PushedRecordInfo {
                    id: item.id.clone(),
                    kind: item.kind,
                    revision: item.revision,
                    content_hash: item.content_hash,
                    deleted: item.deleted,
                });
            }
            Err(err) => {
                failed_count += 1;
                last_error_code = Some(err.as_code());
            }
        }
    }

    // 3. 若有新推送记录，或远端缺少本机 manifest.enc，则签发新的 TKDEV1\0 manifest.enc。
    if !pushed.is_empty() || !remote_self_exists {
        if is_aborted() {
            return finalize(
                SyncRunOutcomeStatus::Aborted,
                Some("aborted"),
                remote_space_issue,
                manifest,
                space_etag,
                self_manifest_seq,
                self_manifest_etag,
                device_manifest_seqs,
                device_manifest_hashes,
                known_active_devices,
                monotone_revoked_devices,
                remote_device_fingerprints,
                pushed,
                pulled,
                missing_or_corrupt_count,
                missing_device_count,
                failed_count,
                vault_locked_skipped_credentials,
                credential_sync_remote_override,
            );
        }
        let mut current_seq = self_manifest_seq;
        let mut current_etag = self_manifest_etag.clone();
        let mut uploaded_ok = false;
        let mut last_manifest_err: Option<&'static str> = None;
        for attempt in 0..=MAX_MANIFEST_CONFLICT_RETRIES {
            let next_seq = current_seq.saturating_add(1);
            let body = DeviceManifestBody {
                updated_at_unix_ms: input.now_unix_ms,
                device_display_name: input.device_display_name.clone(),
                auto_replica_fingerprints: input.local_fingerprints.auto.iter().cloned().collect(),
                delayed_replica_fingerprints: input
                    .local_fingerprints
                    .delayed
                    .iter()
                    .cloned()
                    .collect(),
                records: self_record_refs.values().cloned().collect(),
            };
            let env = match encode_device_manifest(
                &input.root_key,
                input.device_keypair,
                input.space_id,
                input.device_id,
                input.key_epoch,
                next_seq,
                &body,
            ) {
                Ok(b) => b,
                Err(_) => {
                    last_manifest_err = Some("corrupt");
                    break;
                }
            };
            match adapter
                .put_device_manifest(input.device_id, env, current_etag.clone())
                .await
            {
                Ok(new_etag) => {
                    self_manifest_seq = next_seq;
                    self_manifest_etag = new_etag;
                    uploaded_ok = true;
                    break;
                }
                Err(SyncAdapterError::Conflict) if attempt < MAX_MANIFEST_CONFLICT_RETRIES => {
                    // C-1：412 重读远端本机 manifest.enc 失败或解码失败必须立即中止重试，绝不盲写覆盖！
                    match adapter.get_device_manifest(input.device_id).await {
                        Ok(Some(remote_self)) => {
                            current_etag = remote_self.etag;
                            match decode_device_manifest(
                                &remote_self.bytes,
                                root_lookup,
                                input.space_id,
                                input.device_id,
                                &input.device_keypair.public_key(),
                                &monotone_revoked_devices,
                                None,
                                None,
                            ) {
                                Ok(decoded) => {
                                    current_seq = current_seq.max(decoded.header.manifest_seq);
                                    for r in decoded.body.records {
                                        self_record_refs.entry(r.id.clone()).or_insert(r);
                                    }
                                    last_manifest_err = Some("conflict");
                                    continue;
                                }
                                Err(_) => {
                                    last_manifest_err = Some("corrupt");
                                    break;
                                }
                            }
                        }
                        Ok(None) => {
                            current_etag = None;
                            last_manifest_err = Some("conflict");
                            continue;
                        }
                        Err(err) => {
                            last_manifest_err = Some(err.as_code());
                            break;
                        }
                    }
                }
                Err(err) => {
                    last_manifest_err = Some(err.as_code());
                    break;
                }
            }
        }
        if uploaded_ok {
            manifest_uploaded.store(true, std::sync::atomic::Ordering::Relaxed);
        } else {
            // I-1：manifest.enc 未提交成功时严禁将已上传对象作为已提交 pushed 返回，避免误清 dirty_queue！
            uncommitted_uploaded_count.store(pushed.len(), std::sync::atomic::Ordering::Relaxed);
            pushed.clear();
            failed_count += 1;
            last_error_code = last_manifest_err.or(Some("conflict"));
        }
    } else {
        // 本轮无新记录且远端已存在有效本机 manifest.enc，无需重复上传。
        manifest_uploaded.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    // 4. 列举远端设备并执行已知活跃设备失踪 fail-closed 检查。
    if is_aborted() {
        return finalize(
            SyncRunOutcomeStatus::Aborted,
            Some("aborted"),
            remote_space_issue,
            manifest,
            space_etag,
            self_manifest_seq,
            self_manifest_etag,
            device_manifest_seqs,
            device_manifest_hashes,
            known_active_devices,
            monotone_revoked_devices,
            remote_device_fingerprints,
            pushed,
            pulled,
            missing_or_corrupt_count,
            missing_device_count,
            failed_count,
            vault_locked_skipped_credentials,
            credential_sync_remote_override,
        );
    }

    let remote_ids: BTreeSet<DeviceId> = match adapter.list_device_ids().await {
        Ok(list) => list.into_iter().collect(),
        Err(err) => {
            return finalize(
                if !pushed.is_empty() {
                    SyncRunOutcomeStatus::PartialSuccess
                } else {
                    SyncRunOutcomeStatus::Failed
                },
                Some(err.as_code()),
                remote_space_issue,
                manifest,
                space_etag,
                self_manifest_seq,
                self_manifest_etag,
                device_manifest_seqs,
                device_manifest_hashes,
                known_active_devices,
                monotone_revoked_devices,
                remote_device_fingerprints,
                pushed,
                pulled,
                missing_or_corrupt_count,
                missing_device_count,
                failed_count + 1,
                vault_locked_skipped_credentials,
                credential_sync_remote_override,
            );
        }
    };

    // 检查本地已知活跃未吊销设备是否神秘消失（严禁静默当作无变更或从 known_active_devices 移除）。
    for known_dev in &known_active_devices {
        if *known_dev == input.device_id || monotone_revoked_devices.contains(known_dev) {
            continue;
        }
        if !remote_ids.contains(known_dev) {
            missing_device_count += 1;
            last_error_code = Some("missing_device");
        }
    }

    let registry_map: BTreeMap<DeviceId, &DeviceEntry> = manifest
        .device_registry
        .iter()
        .map(|d| (d.device_id, d))
        .collect();

    // 5. 拉取每个其他未吊销远端设备的 manifest.enc 与变更记录。
    for dev_id in remote_ids {
        if dev_id == input.device_id || monotone_revoked_devices.contains(&dev_id) {
            continue;
        }
        if is_aborted() {
            return finalize(
                SyncRunOutcomeStatus::Aborted,
                Some("aborted"),
                remote_space_issue,
                manifest,
                space_etag,
                self_manifest_seq,
                self_manifest_etag,
                device_manifest_seqs,
                device_manifest_hashes,
                known_active_devices,
                monotone_revoked_devices,
                remote_device_fingerprints,
                pushed,
                pulled,
                missing_or_corrupt_count,
                missing_device_count,
                failed_count,
                vault_locked_skipped_credentials,
                credential_sync_remote_override,
            );
        }
        let Some(reg_entry) = registry_map.get(&dev_id) else {
            missing_or_corrupt_count += 1;
            last_error_code = Some("unknown_device");
            continue;
        };
        let Ok(pubkey) = decode_pubkey_32(&reg_entry.ed25519_pubkey_b64) else {
            missing_or_corrupt_count += 1;
            last_error_code = Some("corrupt");
            continue;
        };

        let blob = match adapter.get_device_manifest(dev_id).await {
            Ok(Some(b)) => b,
            Ok(None) => {
                if known_active_devices.contains(&dev_id) {
                    missing_device_count += 1;
                    last_error_code = Some("missing_device");
                }
                continue;
            }
            Err(err) => {
                failed_count += 1;
                last_error_code = Some(err.as_code());
                continue;
            }
        };

        let decoded = match decode_device_manifest(
            &blob.bytes,
            root_lookup,
            input.space_id,
            dev_id,
            &pubkey,
            &monotone_revoked_devices,
            device_manifest_seqs.get(&dev_id).copied(),
            device_manifest_hashes.get(&dev_id).copied(),
        ) {
            Ok(d) => d,
            Err(SyncEngineError::ManifestReplay | SyncEngineError::ManifestFork) => {
                missing_or_corrupt_count += 1;
                last_error_code = Some("replay_or_fork");
                continue;
            }
            Err(_) => {
                missing_or_corrupt_count += 1;
                last_error_code = Some("corrupt");
                continue;
            }
        };

        device_manifest_seqs.insert(dev_id, decoded.header.manifest_seq);
        device_manifest_hashes.insert(dev_id, decoded.envelope_sha256);
        known_active_devices.insert(dev_id);
        remote_device_fingerprints.insert(
            dev_id,
            DeviceReplicaFingerprints {
                auto: decoded.body.auto_replica_fingerprints.into_iter().collect(),
                delayed: decoded
                    .body
                    .delayed_replica_fingerprints
                    .into_iter()
                    .collect(),
            },
        );
        remote_device_fingerprints_updated_at
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(dev_id, decoded.body.updated_at_unix_ms);

        for entry in decoded.body.records {
            if is_aborted() {
                return finalize(
                    SyncRunOutcomeStatus::Aborted,
                    Some("aborted"),
                    remote_space_issue,
                    manifest,
                    space_etag,
                    self_manifest_seq,
                    self_manifest_etag,
                    device_manifest_seqs,
                    device_manifest_hashes,
                    known_active_devices,
                    monotone_revoked_devices,
                    remote_device_fingerprints,
                    pushed,
                    pulled,
                    missing_or_corrupt_count,
                    missing_device_count,
                    failed_count,
                    vault_locked_skipped_credentials,
                    credential_sync_remote_override,
                );
            }
            if entry.kind == RecordKind::Credential && input.vault_locked {
                vault_locked_skipped_credentials = true;
                continue;
            }
            if entry.kind == RecordKind::Credential && !manifest.credential_sync_enabled {
                continue;
            }
            // 幂等跳过本地已有且同 hash + 同 deleted 的记录。
            if let Some(meta) = input.existing_records.get(&entry.id)
                && meta.content_hash == entry.content_hash
                && meta.deleted == entry.deleted
            {
                continue;
            }
            let rec_blob = match adapter.get_record(entry.object_rel_path.clone()).await {
                Ok(b) => b,
                Err(SyncAdapterError::NotFound) => {
                    // 已签名 manifest 引用的记录返回 404 严禁视作已删除！
                    missing_or_corrupt_count += 1;
                    last_error_code = Some("missing_record");
                    continue;
                }
                Err(err) => {
                    failed_count += 1;
                    last_error_code = Some(err.as_code());
                    continue;
                }
            };
            let Some(rk) = root_lookup(entry.key_epoch) else {
                missing_or_corrupt_count += 1;
                last_error_code = Some("epoch_mismatch");
                continue;
            };
            match open_record_object(&entry, &rec_blob.bytes, input.space_id, &rk) {
                Ok(plaintext) => pulled.push(PulledRecord { entry, plaintext }),
                Err(_) => {
                    missing_or_corrupt_count += 1;
                    last_error_code = Some("corrupt");
                }
            }
        }
    }

    let total_issues = failed_count + missing_or_corrupt_count + missing_device_count;
    let status = if total_issues > 0 {
        SyncRunOutcomeStatus::PartialSuccess
    } else if vault_locked_skipped_credentials && pushed.is_empty() && pulled.is_empty() {
        SyncRunOutcomeStatus::VaultLocked
    } else {
        SyncRunOutcomeStatus::Success
    };

    finalize(
        status,
        last_error_code,
        remote_space_issue,
        manifest,
        space_etag,
        self_manifest_seq,
        self_manifest_etag,
        device_manifest_seqs,
        device_manifest_hashes,
        known_active_devices,
        monotone_revoked_devices,
        remote_device_fingerprints,
        pushed,
        pulled,
        missing_or_corrupt_count,
        missing_device_count,
        failed_count,
        vault_locked_skipped_credentials,
        credential_sync_remote_override,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::crypto::{KdfParams, SALT_LEN, WrapPurpose, random_bytes, wrap_root_key_verified};
    use crate::sync::model::encode_base64_standard;

    fn make_manifest(space_id: Uuid, key_epoch: u64, dev: DeviceEntry) -> SpaceManifest {
        let root = [0x42u8; KEY_LEN];
        let pw = wrap_root_key_verified(&[1u8; KEY_LEN], &root, space_id, WrapPurpose::Passphrase, key_epoch).unwrap();
        let rec = wrap_root_key_verified(&[2u8; KEY_LEN], &root, space_id, WrapPurpose::Recovery, key_epoch).unwrap();
        SpaceManifest {
            space_id,
            protocol_version: SPACE_PROTOCOL_VERSION,
            key_epoch,
            kdf_params: KdfParams::default_production(),
            salt: [0x11u8; SALT_LEN],
            passphrase_wrapped_root_key: pw.to_vec(),
            recovery_wrapped_root_key: rec.to_vec(),
            created_at_unix_ms: 1_790_000_000_000,
            credential_sync_enabled: true,
            device_registry: vec![dev],
            revoked_devices: Vec::new(),
            transfer_history_cleared_at_unix_ms: Some(100),
            command_history_cleared_at_unix_ms: None,
        }
    }

    #[test]
    fn tkrec1_envelope_zero_plaintext_and_path_validation() {
        let root = random_bytes::<KEY_LEN>().unwrap();
        let space_id = Uuid::new_v4();
        let dev_id = Uuid::new_v4();
        let rev = Revision { counter: 42, device_id: dev_id };
        let plain = br#"{"host":"prod-db.internal","setting":"theme","historyKey":"hk-secret-99"}"#;
        let hash = compute_content_hash(plain);
        let id = "setting:theme";

        let (entry, env) = seal_record_object(
            &root,
            space_id,
            2,
            id,
            RecordKind::Setting,
            rev,
            hash,
            false,
            1_790_000_000_000,
            plain,
        )
        .expect("seal record");

        // 外层路径与信封字节均不得含明文标识。
        assert!(entry.object_rel_path.starts_with("records/setting/"));
        assert!(!entry.object_rel_path.contains("theme"));
        assert!(!entry.object_rel_path.contains("setting:theme"));
        let env_str = String::from_utf8_lossy(&env);
        assert!(!env_str.contains("prod-db.internal"));
        assert!(!env_str.contains("hk-secret-99"));
        assert!(!env_str.contains("setting:theme"));

        // 正常解包。
        let opened = open_record_object(&entry, &env, space_id, &root).expect("open ok");
        assert_eq!(&*opened, plain);

        // key_epoch 不匹配必须拒绝。
        assert_eq!(
            decode_record_envelope(&env, 1),
            Err(SyncEngineError::KeyEpochMismatch)
        );

        // 伪造 object_rel_path 必须拒绝。
        let mut bad_ref = entry.clone();
        bad_ref.object_rel_path = String::from("records/setting/aa/bb/evil.enc");
        assert_eq!(
            validate_device_record_ref(&bad_ref),
            Err(SyncEngineError::InvalidRecordPath)
        );
        let mut traversal_ref = entry.clone();
        traversal_ref.object_rel_path.push_str("/../x");
        assert_eq!(
            validate_device_record_ref(&traversal_ref),
            Err(SyncEngineError::InvalidRecordPath)
        );
    }

    #[test]
    fn tkdev1_replay_fork_and_revocation_enforcement() {
        let root = [0x55u8; KEY_LEN];
        let kp = DeviceKeypair::generate().unwrap();
        let space_id = Uuid::new_v4();
        let dev_id = Uuid::new_v4();
        let body = DeviceManifestBody {
            updated_at_unix_ms: 1000,
            device_display_name: String::from("dev-a"),
            auto_replica_fingerprints: vec![String::from("0123456789abcdef")],
            delayed_replica_fingerprints: Vec::new(),
            records: Vec::new(),
        };
        let env_v2 = encode_device_manifest(&root, &kp, space_id, dev_id, 1, 2, &body).unwrap();
        let decoded = decode_device_manifest(
            &env_v2,
            |e| (e == 1).then_some(root),
            space_id,
            dev_id,
            &kp.public_key(),
            &BTreeSet::new(),
            Some(1),
            None,
        )
        .expect("seq 2 ok");
        assert_eq!(decoded.header.manifest_seq, 2);

        // 回放 seq 1 必拒。
        let env_v1 = encode_device_manifest(&root, &kp, space_id, dev_id, 1, 1, &body).unwrap();
        assert_eq!(
            decode_device_manifest(
                &env_v1,
                |e| (e == 1).then_some(root),
                space_id,
                dev_id,
                &kp.public_key(),
                &BTreeSet::new(),
                Some(2),
                Some(decoded.envelope_sha256),
            ),
            Err(SyncEngineError::ManifestReplay)
        );

        // 同 seq 不同密文哈希视为分叉。
        let env_v2_fork = encode_device_manifest(&root, &kp, space_id, dev_id, 1, 2, &body).unwrap();
        assert_eq!(
            decode_device_manifest(
                &env_v2_fork,
                |e| (e == 1).then_some(root),
                space_id,
                dev_id,
                &kp.public_key(),
                &BTreeSet::new(),
                Some(2),
                Some(decoded.envelope_sha256),
            ),
            Err(SyncEngineError::ManifestFork)
        );

        // 已吊销设备必拒。
        let mut revoked = BTreeSet::new();
        revoked.insert(dev_id);
        assert_eq!(
            decode_device_manifest(
                &env_v2,
                |e| (e == 1).then_some(root),
                space_id,
                dev_id,
                &kp.public_key(),
                &revoked,
                None,
                None,
            ),
            Err(SyncEngineError::DeviceRevoked)
        );

        // M-7：重复 entry.id 与 entry.key_epoch > header.key_epoch 必须拒绝。
        let bm_id = format!("bookmark:{}", Uuid::new_v4());
        let rev = Revision { counter: 1, device_id: dev_id };
        let h = [0x11u8; 32];
        let p = record_object_rel_path(RecordKind::Bookmark, &bm_id, rev, &h).unwrap();
        let entry_ok = DeviceRecordRef {
            id: bm_id.clone(),
            kind: RecordKind::Bookmark,
            revision: rev,
            content_hash: h,
            deleted: false,
            updated_at_unix_ms: 1000,
            key_epoch: 1,
            object_rel_path: p.clone(),
        };
        let dup_body = DeviceManifestBody {
            updated_at_unix_ms: 1000,
            device_display_name: String::from("dev-a"),
            auto_replica_fingerprints: Vec::new(),
            delayed_replica_fingerprints: Vec::new(),
            records: vec![entry_ok.clone(), entry_ok.clone()],
        };
        let env_dup = encode_device_manifest(&root, &kp, space_id, dev_id, 1, 3, &dup_body).unwrap();
        assert_eq!(
            decode_device_manifest(
                &env_dup,
                |e| (e == 1).then_some(root),
                space_id,
                dev_id,
                &kp.public_key(),
                &BTreeSet::new(),
                None,
                None,
            ),
            Err(SyncEngineError::Corrupt)
        );
        let mut future_epoch_entry = entry_ok;
        future_epoch_entry.key_epoch = 2;
        let future_body = DeviceManifestBody {
            updated_at_unix_ms: 1000,
            device_display_name: String::from("dev-a"),
            auto_replica_fingerprints: Vec::new(),
            delayed_replica_fingerprints: Vec::new(),
            records: vec![future_epoch_entry],
        };
        let env_future = encode_device_manifest(&root, &kp, space_id, dev_id, 1, 4, &future_body).unwrap();
        assert_eq!(
            decode_device_manifest(
                &env_future,
                |e| (e == 1).then_some(root),
                space_id,
                dev_id,
                &kp.public_key(),
                &BTreeSet::new(),
                None,
                None,
            ),
            Err(SyncEngineError::KeyEpochMismatch)
        );
    }

    #[test]
    fn space_manifest_merge_monotonicity_and_credential_toggle_semantics() {
        let space_id = Uuid::new_v4();
        let dev_a = DeviceEntry {
            device_id: Uuid::new_v4(),
            ed25519_pubkey_b64: encode_base64_standard(&[1u8; 32]),
            display_name: String::from("a"),
            added_at_unix_ms: 100,
        };
        let dev_b = DeviceEntry {
            device_id: Uuid::new_v4(),
            ed25519_pubkey_b64: encode_base64_standard(&[2u8; 32]),
            display_name: String::from("b"),
            added_at_unix_ms: 200,
        };
        let local = make_manifest(space_id, 2, dev_a.clone());
        let mut remote = make_manifest(space_id, 2, dev_b.clone());
        remote.credential_sync_enabled = false;
        remote.revoked_devices.push(RevokedDeviceEntry {
            device_id: dev_b.device_id,
            ed25519_pubkey_b64: dev_b.ed25519_pubkey_b64.clone(),
            revoked_at_unix_ms: 300,
        });
        remote.transfer_history_cleared_at_unix_ms = Some(500);

        let mut mono = BTreeSet::new();
        // 被动合并（None）：采用远端值并置位 override 告警标志。
        let res = merge_space_manifests(&local, &remote, &mut mono, 2, None).unwrap();
        assert_eq!(res.merged.device_registry.len(), 2);
        assert!(mono.contains(&dev_b.device_id));
        assert!(!res.merged.credential_sync_enabled);
        assert!(res.credential_sync_remote_override);
        assert_eq!(res.merged.transfer_history_cleared_at_unix_ms, Some(500));

        // 显式本地开关变更（Some(true)）：保留显式本地意图！
        let res_explicit = merge_space_manifests(&local, &remote, &mut mono, 2, Some(true)).unwrap();
        assert!(res_explicit.merged.credential_sync_enabled);
        assert!(!res_explicit.credential_sync_remote_override);

        // 远端旧 key_epoch 回放拒收。
        let old_remote = make_manifest(space_id, 1, dev_b);
        assert_eq!(
            merge_space_manifests(&local, &old_remote, &mut mono, 2, None).unwrap_err(),
            SyncEngineError::EpochRollback
        );
    }

    #[test]
    fn phase_a_full_diff_and_replica_overlap_detection() {
        let dev_id = Uuid::new_v4();
        let bm_new = format!("bookmark:{}", Uuid::new_v4());
        let bm_same = format!("bookmark:{}", Uuid::new_v4());
        let bm_mod = format!("bookmark:{}", Uuid::new_v4());
        let bm_del = format!("bookmark:{}", Uuid::new_v4());

        let live = vec![
            LocalLiveRecord {
                id: bm_new.clone(),
                kind: RecordKind::Bookmark,
                content_hash: [0x01; 32],
                plaintext: Zeroizing::new(b"new".to_vec()),
                updated_at_unix_ms: 1,
            },
            LocalLiveRecord {
                id: bm_same.clone(),
                kind: RecordKind::Bookmark,
                content_hash: [0x02; 32],
                plaintext: Zeroizing::new(b"same".to_vec()),
                updated_at_unix_ms: 1,
            },
            LocalLiveRecord {
                id: bm_mod.clone(),
                kind: RecordKind::Bookmark,
                content_hash: [0x09; 32],
                plaintext: Zeroizing::new(b"mod".to_vec()),
                updated_at_unix_ms: 1,
            },
        ];

        let mut idx = BTreeMap::new();
        idx.insert(
            bm_same.clone(),
            LocalRecordMeta {
                kind: RecordKind::Bookmark,
                revision: Revision { counter: 1, device_id: dev_id },
                content_hash: [0x02; 32],
                deleted: false,
                conflict_state: false,
            },
        );
        idx.insert(
            bm_mod.clone(),
            LocalRecordMeta {
                kind: RecordKind::Bookmark,
                revision: Revision { counter: 1, device_id: dev_id },
                content_hash: [0x03; 32],
                deleted: false,
                conflict_state: false,
            },
        );
        idx.insert(
            bm_del.clone(),
            LocalRecordMeta {
                kind: RecordKind::Bookmark,
                revision: Revision { counter: 1, device_id: dev_id },
                content_hash: [0x04; 32],
                deleted: false,
                conflict_state: false,
            },
        );
        idx.insert(
            String::from("setting:theme"),
            LocalRecordMeta {
                kind: RecordKind::Setting,
                revision: Revision { counter: 1, device_id: dev_id },
                content_hash: [0x05; 32],
                deleted: false,
                conflict_state: false,
            },
        );

        let diff = compute_full_diff(&live, &idx);
        let upsert_ids: BTreeSet<&str> = diff.to_upsert.iter().map(|r| r.id.as_str()).collect();
        assert!(upsert_ids.contains(bm_new.as_str()));
        assert!(upsert_ids.contains(bm_mod.as_str()));
        assert!(!upsert_ids.contains(bm_same.as_str()));
        // Setting 严禁生成墓碑！
        assert_eq!(diff.to_tombstone, vec![(bm_del, RecordKind::Bookmark)]);

        // 共同自动副本检测。
        let local_auto: BTreeSet<String> = [String::from("aaaa")].into_iter().collect();
        let local_delayed: BTreeSet<String> = [String::from("gggg")].into_iter().collect();
        let other = Uuid::new_v4();
        let mut remote_fps = BTreeMap::new();
        remote_fps.insert(
            other,
            DeviceReplicaFingerprints {
                auto: [String::from("aaaa")].into_iter().collect(),
                delayed: BTreeSet::new(),
            },
        );
        assert_eq!(
            detect_replica_overlap(&local_auto, &local_delayed, &remote_fps, &BTreeSet::new()),
            ReplicaOverlapStatus::Ok
        );
        remote_fps.insert(
            other,
            DeviceReplicaFingerprints {
                auto: [String::from("bbbb")].into_iter().collect(),
                delayed: [String::from("gggg")].into_iter().collect(),
            },
        );
        assert_eq!(
            detect_replica_overlap(&local_auto, &local_delayed, &remote_fps, &BTreeSet::new()),
            ReplicaOverlapStatus::GistDelayedOnly
        );
        remote_fps.insert(
            other,
            DeviceReplicaFingerprints {
                auto: [String::from("bbbb")].into_iter().collect(),
                delayed: BTreeSet::new(),
            },
        );
        assert_eq!(
            detect_replica_overlap(&local_auto, &local_delayed, &remote_fps, &BTreeSet::new()),
            ReplicaOverlapStatus::NoCommonAutoReplica
        );
    }
}
