//! 局域网同步交换帧编解码（`0x10..=0x15`）、`0x13` 二进制前缀长度编码与 `vault_locked` 过滤。

use serde::{Deserialize, Serialize};

use crate::sync::crypto::MAX_DEV_MANIFEST_BYTES;
use crate::sync::engine::DeviceRecordRef;
use crate::sync::lan::transport::{
    MAX_DATA_FRAME_BYTES, MSG_DEVICE_MANIFEST, MSG_RECORD_BATCH_REQ, MSG_RECORD_MISSING,
    MSG_RECORD_OBJECT_RESP, MSG_SPACE_MANIFEST, MSG_SYNC_DONE,
};
use crate::sync::model::{MAX_MAN_ENVELOPE_BYTES, RecordKind};
use crate::sync::webdav::MAX_RECORD_ENVELOPE_BYTES;

/// 单批 `0x12 RecordBatchReq` 最大路径条数。
pub const MAX_RECORD_BATCH_SIZE: usize = 32;
/// 相对路径最大 UTF-8 字节数（`0x13`/`0x14`）。
pub const MAX_REL_PATH_BYTES: usize = 256;
/// AEAD tag 长度（16B）+ `msg_type`（1B）。
const FRAME_OVERHEAD_BYTES: usize = 1 + 16;

/// 同步交换帧编解码错误（固定短语）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ExchangeError {
    #[error("lan exchange: invalid frame")]
    InvalidFrame,
    #[error("lan exchange: payload too large")]
    PayloadTooLarge,
    #[error("lan exchange: invalid path")]
    InvalidPath,
    #[error("lan exchange: invalid vault locked flag")]
    InvalidVaultLockedFlag,
    #[error("lan exchange: batch limit exceeded")]
    BatchLimitExceeded,
}

fn validate_rel_path_wire(rel_path: &str) -> Result<(), ExchangeError> {
    if rel_path.is_empty() || rel_path.len() > MAX_REL_PATH_BYTES {
        return Err(ExchangeError::InvalidPath);
    }
    if rel_path.contains("..")
        || rel_path.contains('\\')
        || rel_path.starts_with('/')
        || rel_path.bytes().any(|b| b < 0x20 || b == 0x7F)
    {
        return Err(ExchangeError::InvalidPath);
    }
    Ok(())
}

/// 编码 `0x10 SpaceManifest`：`len(u32 BE) || TKMAN1\0 bytes`（`<= 65,553 B`）。
pub fn encode_space_manifest_frame(bytes: &[u8]) -> Result<Vec<u8>, ExchangeError> {
    if bytes.is_empty() || bytes.len() > MAX_MAN_ENVELOPE_BYTES {
        return Err(ExchangeError::PayloadTooLarge);
    }
    let len = u32::try_from(bytes.len()).map_err(|_| ExchangeError::PayloadTooLarge)?;
    let mut out = Vec::with_capacity(4 + bytes.len());
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(bytes);
    Ok(out)
}

/// 解码 `0x10 SpaceManifest`。
pub fn decode_space_manifest_frame(payload: &[u8]) -> Result<Vec<u8>, ExchangeError> {
    if payload.len() < 4 {
        return Err(ExchangeError::InvalidFrame);
    }
    let len = u32::from_be_bytes(
        payload[0..4]
            .try_into()
            .map_err(|_| ExchangeError::InvalidFrame)?,
    ) as usize;
    if len == 0 || len > MAX_MAN_ENVELOPE_BYTES {
        return Err(ExchangeError::PayloadTooLarge);
    }
    if payload.len() != 4 + len {
        return Err(ExchangeError::InvalidFrame);
    }
    Ok(payload[4..].to_vec())
}

/// `0x11 DeviceManifest` 解码结构（显式携带对方 `vault_locked` 标志）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceManifestFrame {
    pub vault_locked: bool,
    pub envelope_bytes: Vec<u8>,
}

/// 编码 `0x11 DeviceManifest`：`vault_locked(u8: 0/1) || len(u32 BE) || TKDEV1\0 bytes`（`<= 8 MiB`）。
pub fn encode_device_manifest_frame(
    vault_locked: bool,
    bytes: &[u8],
) -> Result<Vec<u8>, ExchangeError> {
    if bytes.is_empty() || bytes.len() > MAX_DEV_MANIFEST_BYTES {
        return Err(ExchangeError::PayloadTooLarge);
    }
    let len = u32::try_from(bytes.len()).map_err(|_| ExchangeError::PayloadTooLarge)?;
    let mut out = Vec::with_capacity(1 + 4 + bytes.len());
    out.push(u8::from(vault_locked));
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(bytes);
    Ok(out)
}

/// 解码 `0x11 DeviceManifest`。
pub fn decode_device_manifest_frame(payload: &[u8]) -> Result<DeviceManifestFrame, ExchangeError> {
    if payload.len() < 5 {
        return Err(ExchangeError::InvalidFrame);
    }
    let vault_locked = match payload[0] {
        0 => false,
        1 => true,
        _ => return Err(ExchangeError::InvalidVaultLockedFlag),
    };
    let len = u32::from_be_bytes(
        payload[1..5]
            .try_into()
            .map_err(|_| ExchangeError::InvalidFrame)?,
    ) as usize;
    if len == 0 || len > MAX_DEV_MANIFEST_BYTES {
        return Err(ExchangeError::PayloadTooLarge);
    }
    if payload.len() != 5 + len {
        return Err(ExchangeError::InvalidFrame);
    }
    Ok(DeviceManifestFrame {
        vault_locked,
        envelope_bytes: payload[5..].to_vec(),
    })
}

/// `0x12 RecordBatchReq`（`<= 32` 条/批）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordBatchReq {
    pub paths: Vec<String>,
}

/// 编码 `0x12 RecordBatchReq`。
pub fn encode_record_batch_req(req: &RecordBatchReq) -> Result<Vec<u8>, ExchangeError> {
    if req.paths.len() > MAX_RECORD_BATCH_SIZE {
        return Err(ExchangeError::BatchLimitExceeded);
    }
    for p in &req.paths {
        validate_rel_path_wire(p)?;
    }
    serde_json::to_vec(req).map_err(|_| ExchangeError::InvalidFrame)
}

/// 解码 `0x12 RecordBatchReq`。
pub fn decode_record_batch_req(payload: &[u8]) -> Result<RecordBatchReq, ExchangeError> {
    if payload.len() > 16 * 1024 {
        return Err(ExchangeError::PayloadTooLarge);
    }
    let req: RecordBatchReq =
        serde_json::from_slice(payload).map_err(|_| ExchangeError::InvalidFrame)?;
    if req.paths.len() > MAX_RECORD_BATCH_SIZE {
        return Err(ExchangeError::BatchLimitExceeded);
    }
    for p in &req.paths {
        validate_rel_path_wire(p)?;
    }
    Ok(req)
}

/// `0x13 RecordObjectResp`（**二进制前缀长度编码，非 JSON Base64**）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordObjectResp {
    pub rel_path: String,
    pub envelope_bytes: Vec<u8>,
}

/// 编码 `0x13 RecordObjectResp`：`path_len(u16 BE) || rel_path_utf8(<=256B) || env_len(u32 BE) || TKREC1\0\0(<=16 MiB)`。
pub fn encode_record_object_resp(
    rel_path: &str,
    envelope_bytes: &[u8],
) -> Result<Vec<u8>, ExchangeError> {
    validate_rel_path_wire(rel_path)?;
    if envelope_bytes.is_empty() || envelope_bytes.len() > MAX_RECORD_ENVELOPE_BYTES {
        return Err(ExchangeError::PayloadTooLarge);
    }
    let payload_len = 2 + rel_path.len() + 4 + envelope_bytes.len();
    if payload_len + FRAME_OVERHEAD_BYTES > MAX_DATA_FRAME_BYTES {
        return Err(ExchangeError::PayloadTooLarge);
    }
    let path_len = u16::try_from(rel_path.len()).map_err(|_| ExchangeError::InvalidPath)?;
    let env_len = u32::try_from(envelope_bytes.len()).map_err(|_| ExchangeError::PayloadTooLarge)?;
    let mut out = Vec::with_capacity(payload_len);
    out.extend_from_slice(&path_len.to_be_bytes());
    out.extend_from_slice(rel_path.as_bytes());
    out.extend_from_slice(&env_len.to_be_bytes());
    out.extend_from_slice(envelope_bytes);
    Ok(out)
}

/// 解码 `0x13 RecordObjectResp`。
pub fn decode_record_object_resp(payload: &[u8]) -> Result<RecordObjectResp, ExchangeError> {
    if payload.len() < 2 + 1 + 4 {
        return Err(ExchangeError::InvalidFrame);
    }
    let path_len = u16::from_be_bytes([payload[0], payload[1]]) as usize;
    if path_len == 0 || path_len > MAX_REL_PATH_BYTES {
        return Err(ExchangeError::InvalidPath);
    }
    let path_end = 2 + path_len;
    if payload.len() < path_end + 4 {
        return Err(ExchangeError::InvalidFrame);
    }
    let rel_path = std::str::from_utf8(&payload[2..path_end])
        .map_err(|_| ExchangeError::InvalidPath)?
        .to_string();
    validate_rel_path_wire(&rel_path)?;
    let env_len = u32::from_be_bytes(
        payload[path_end..path_end + 4]
            .try_into()
            .map_err(|_| ExchangeError::InvalidFrame)?,
    ) as usize;
    if env_len == 0 || env_len > MAX_RECORD_ENVELOPE_BYTES {
        return Err(ExchangeError::PayloadTooLarge);
    }
    let env_start = path_end + 4;
    if payload.len() != env_start + env_len {
        return Err(ExchangeError::InvalidFrame);
    }
    if payload.len() + FRAME_OVERHEAD_BYTES > MAX_DATA_FRAME_BYTES {
        return Err(ExchangeError::PayloadTooLarge);
    }
    Ok(RecordObjectResp {
        rel_path,
        envelope_bytes: payload[env_start..].to_vec(),
    })
}

/// 编码 `0x14 RecordMissing`：`path_len(u16 BE) || rel_path_utf8(<=256B)`。
pub fn encode_record_missing(rel_path: &str) -> Result<Vec<u8>, ExchangeError> {
    validate_rel_path_wire(rel_path)?;
    let path_len = u16::try_from(rel_path.len()).map_err(|_| ExchangeError::InvalidPath)?;
    let mut out = Vec::with_capacity(2 + rel_path.len());
    out.extend_from_slice(&path_len.to_be_bytes());
    out.extend_from_slice(rel_path.as_bytes());
    Ok(out)
}

/// 解码 `0x14 RecordMissing`。
pub fn decode_record_missing(payload: &[u8]) -> Result<String, ExchangeError> {
    if payload.len() < 3 {
        return Err(ExchangeError::InvalidFrame);
    }
    let path_len = u16::from_be_bytes([payload[0], payload[1]]) as usize;
    if path_len == 0 || path_len > MAX_REL_PATH_BYTES || payload.len() != 2 + path_len {
        return Err(ExchangeError::InvalidPath);
    }
    let rel_path = std::str::from_utf8(&payload[2..])
        .map_err(|_| ExchangeError::InvalidPath)?
        .to_string();
    validate_rel_path_wire(&rel_path)?;
    Ok(rel_path)
}

/// `0x15 SyncDone` 汇总帧。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncDone {
    pub pushed_count: u64,
    pub pulled_count: u64,
    pub failed_count: u64,
    pub vault_locked_skipped_credentials: bool,
}

/// 编码 `0x15 SyncDone`。
pub fn encode_sync_done(done: &SyncDone) -> Result<Vec<u8>, ExchangeError> {
    serde_json::to_vec(done).map_err(|_| ExchangeError::InvalidFrame)
}

/// 解码 `0x15 SyncDone`。
pub fn decode_sync_done(payload: &[u8]) -> Result<SyncDone, ExchangeError> {
    if payload.len() > 4 * 1024 {
        return Err(ExchangeError::PayloadTooLarge);
    }
    serde_json::from_slice(payload).map_err(|_| ExchangeError::InvalidFrame)
}

/// 当对端声明 `vault_locked == true` 时，过滤差集中的 `credential:*` 记录，防止误判删除或损坏。
pub fn filter_credential_refs_for_locked_vault(
    refs: &[DeviceRecordRef],
    peer_vault_locked: bool,
) -> Vec<DeviceRecordRef> {
    if !peer_vault_locked {
        return refs.to_vec();
    }
    refs.iter()
        .filter(|r| r.kind != RecordKind::Credential)
        .cloned()
        .collect()
}

/// 按 `msg_type` 返回交换帧类型名称常量（供日志脱敏使用）。
pub fn exchange_msg_name(msg_type: u8) -> &'static str {
    match msg_type {
        MSG_SPACE_MANIFEST => "space_manifest",
        MSG_DEVICE_MANIFEST => "device_manifest",
        MSG_RECORD_BATCH_REQ => "record_batch_req",
        MSG_RECORD_OBJECT_RESP => "record_object_resp",
        MSG_RECORD_MISSING => "record_missing",
        MSG_SYNC_DONE => "sync_done",
        _ => "unknown",
    }
}
