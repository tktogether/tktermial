//! `lan_peers.json` schema v1 本地配对设备存储（永不同步、永不进 `.tksnap`）。
//!
//! 安全纪律：
//! - 零秘密落盘（仅保存 TOFU `ed25519_pubkey_b64` 公钥 pin）；
//! - `#[serde(deny_unknown_fields)]`、硬上限 `1 MiB`、`peers` 硬上限 `64` 条（含已吊销条目）；
//! - `fs_guard` 拒绝符号链接/重解析点、`write_atomic` 原子写；
//! - `Corrupt` 经确认备份 `.bak-corrupt-*` 后移除；`UnsupportedVersion` 只读保护硬禁重置；
//! - `lan_config_epoch: u64` 在配置变更、配对成功、吊销、归档清理时递增，供 Phase C TOCTOU 复核。

use std::collections::BTreeSet;
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::credentials::{constant_time_eq, write_atomic};
use crate::fs_guard::{self, FsGuardError};
use crate::store::{SchemaProbe, format_unsupported_version, probe_schema_version_object};
use crate::sync::lan::{LAN_DEFAULT_LISTEN_PORT, is_valid_lan_port};
use crate::sync::model::{
    BACKUP_TAG_CORRUPT, DeviceId, decode_base64_standard, encode_base64_standard,
};

/// 局域网配对配置文件名（永不同步、永不进 `.tksnap`）。
pub const LAN_PEERS_FILE_NAME: &str = "lan_peers.json";
/// `lan_peers.json` schema 版本（仅接受精确无符号整数 1）。
pub const LAN_PEERS_SCHEMA_VERSION: u32 = 1;
/// `lan_peers.json` 硬上限（1 MiB）。
pub const MAX_LAN_PEERS_BYTES: u64 = 1024 * 1024;
/// `peers` 数组硬上限（含已吊销条目）。
pub const MAX_LAN_PEERS_COUNT: usize = 64;
/// 对端显示名最大 UTF-8 字节数。
pub const MAX_PEER_DISPLAY_NAME_BYTES: usize = 128;

const LAN_PEERS_ALLOWED_BACKUP_TAGS: &[&str] = &[BACKUP_TAG_CORRUPT];

/// `lan_peers.json` 存储错误（固定短语、零秘密/零路径回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum LanPeersError {
    #[error("lan peers: corrupt file")]
    Corrupt,
    #[error("lan peers: unsupported schema version")]
    UnsupportedVersion,
    #[error("lan peers: payload too large")]
    PayloadTooLarge,
    #[error("lan peers: reparse point rejected")]
    ReparsePoint,
    #[error("lan peers: paired peers limit reached")]
    LimitReached,
    #[error("lan peers: paired device public key mismatch")]
    PubkeyMismatch,
    #[error("lan peers: peer device has been revoked")]
    PeerRevoked,
    #[error("lan peers: cannot pair device with itself")]
    SelfPairingForbidden,
    #[error("lan peers: peer belongs to a different sync space")]
    SpaceMismatch,
    #[error("lan peers: invalid peer entry")]
    InvalidPeer,
    #[error("lan peers: invalid config")]
    InvalidConfig,
    #[error("lan peers: io error")]
    Io,
}

/// 局域网同步配置。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LanConfig {
    pub enabled: bool,
    pub auto_sync: bool,
    pub listen_port: u16,
    pub allow_loopback_test: bool,
}

impl Default for LanConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            auto_sync: true,
            listen_port: LAN_DEFAULT_LISTEN_PORT,
            allow_loopback_test: false,
        }
    }
}

impl LanConfig {
    /// 校验配置边界（端口非零；非测试态 `>= 1024`）。
    pub fn validate(&self) -> Result<(), LanPeersError> {
        if !is_valid_lan_port(self.listen_port, self.allow_loopback_test) {
            return Err(LanPeersError::InvalidConfig);
        }
        Ok(())
    }
}

/// 单个已配对局域网设备条目（零秘密，仅 TOFU `ed25519_pubkey_b64`）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LanPeerEntry {
    pub device_id: DeviceId,
    pub space_id: Uuid,
    pub ed25519_pubkey_b64: String,
    pub display_name: String,
    pub paired_at_unix_ms: i64,
    pub last_sync_at_unix_ms: Option<i64>,
    pub last_known_addr: Option<String>,
    pub last_error_code: Option<String>,
    pub revoked: bool,
    pub revoked_at_unix_ms: Option<i64>,
}

impl fmt::Debug for LanPeerEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LanPeerEntry")
            .field("device_id", &self.device_id)
            .field("space_id", &self.space_id)
            .field("pubkey_len", &self.ed25519_pubkey_b64.len())
            .field("display_name_len", &self.display_name.len())
            .field("paired_at_unix_ms", &self.paired_at_unix_ms)
            .field("last_sync_at_unix_ms", &self.last_sync_at_unix_ms)
            .field("has_last_known_addr", &self.last_known_addr.is_some())
            .field("last_error_code", &self.last_error_code)
            .field("revoked", &self.revoked)
            .field("revoked_at_unix_ms", &self.revoked_at_unix_ms)
            .finish()
    }
}

impl LanPeerEntry {
    /// 构造新的未吊销已配对条目。
    pub fn new_paired(
        device_id: DeviceId,
        space_id: Uuid,
        ed25519_pubkey: [u8; 32],
        display_name: String,
        paired_at_unix_ms: i64,
        last_known_addr: Option<String>,
    ) -> Self {
        Self {
            device_id,
            space_id,
            ed25519_pubkey_b64: encode_base64_standard(&ed25519_pubkey),
            display_name: truncate_display_name(&display_name),
            paired_at_unix_ms,
            last_sync_at_unix_ms: None,
            last_known_addr,
            last_error_code: None,
            revoked: false,
            revoked_at_unix_ms: None,
        }
    }

    /// 解码并校验 32 字节 Ed25519 公钥。
    pub fn pubkey_bytes(&self) -> Result<[u8; 32], LanPeersError> {
        let raw = decode_base64_standard(&self.ed25519_pubkey_b64)
            .map_err(|_| LanPeersError::InvalidPeer)?;
        raw.try_into().map_err(|_| LanPeersError::InvalidPeer)
    }

    /// 校验条目内部约束。
    pub fn validate(&self) -> Result<(), LanPeersError> {
        let _ = self.pubkey_bytes()?;
        if self.display_name.len() > MAX_PEER_DISPLAY_NAME_BYTES {
            return Err(LanPeersError::InvalidPeer);
        }
        if self.revoked && self.revoked_at_unix_ms.is_none() {
            return Err(LanPeersError::InvalidPeer);
        }
        if let Some(addr) = &self.last_known_addr
            && addr.len() > 128
        {
            return Err(LanPeersError::InvalidPeer);
        }
        if let Some(err_code) = &self.last_error_code
            && err_code.len() > 64
        {
            return Err(LanPeersError::InvalidPeer);
        }
        Ok(())
    }
}

/// 裁剪并清洗对端显示名（过滤控制字符、限长 `128 B`）。
pub fn truncate_display_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.len() <= MAX_PEER_DISPLAY_NAME_BYTES {
        return trimmed.to_string();
    }
    let mut end = MAX_PEER_DISPLAY_NAME_BYTES;
    while !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    trimmed[..end].to_string()
}

/// 冻结 `local_sync_index.json.replica_states` 中的局域网副本键格式。
pub fn lan_peer_replica_key(peer_device_id: DeviceId) -> String {
    format!("lan:{}", peer_device_id.hyphenated())
}

/// `lan_peers.json` 完整文件结构。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LanPeersFile {
    pub schema_version: u32,
    pub lan_config_epoch: u64,
    pub config: LanConfig,
    #[serde(default)]
    pub peers: Vec<LanPeerEntry>,
}

impl fmt::Debug for LanPeersFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LanPeersFile")
            .field("schema_version", &self.schema_version)
            .field("lan_config_epoch", &self.lan_config_epoch)
            .field("config", &self.config)
            .field("peer_count", &self.peers.len())
            .finish()
    }
}

impl Default for LanPeersFile {
    fn default() -> Self {
        Self::default_new()
    }
}

/// `lan_peers.json` 加载状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LanPeersLoadState {
    Ok,
    Missing,
    Corrupt,
    UnsupportedVersion,
    PayloadTooLarge,
    ReparsePoint,
    Io,
}

/// `lan_peers.json` 加载结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LanPeersLoadResult {
    pub state: LanPeersLoadState,
    pub file: Option<LanPeersFile>,
    pub unsupported_version: Option<String>,
}

fn map_fs_guard_error(err: FsGuardError) -> LanPeersError {
    match err {
        FsGuardError::ReparsePoint => LanPeersError::ReparsePoint,
        _ => LanPeersError::Io,
    }
}

fn ensure_path_safe(path: &Path) -> Result<Option<std::fs::Metadata>, LanPeersError> {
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

impl LanPeersFile {
    /// 构造默认关闭状态的空文件。
    pub fn default_new() -> Self {
        Self {
            schema_version: LAN_PEERS_SCHEMA_VERSION,
            lan_config_epoch: 0,
            config: LanConfig::default(),
            peers: Vec::new(),
        }
    }

    /// 校验文件内部不变量（版本、配置、条数上限、无重复 `device_id`、公钥长度）。
    pub fn validate(&self) -> Result<(), LanPeersError> {
        if self.schema_version != LAN_PEERS_SCHEMA_VERSION {
            return Err(LanPeersError::UnsupportedVersion);
        }
        self.config.validate()?;
        if self.peers.len() > MAX_LAN_PEERS_COUNT {
            return Err(LanPeersError::LimitReached);
        }
        let mut seen = BTreeSet::new();
        for peer in &self.peers {
            peer.validate()?;
            if !seen.insert(peer.device_id) {
                return Err(LanPeersError::Corrupt);
            }
        }
        Ok(())
    }

    /// 严格加载 `lan_peers.json` 并返回结构化状态（绝不覆写原文件）。
    pub fn load(path: &Path) -> LanPeersLoadResult {
        let meta = match ensure_path_safe(path) {
            Ok(meta) => meta,
            Err(e) => {
                let state = match e {
                    LanPeersError::ReparsePoint => LanPeersLoadState::ReparsePoint,
                    _ => LanPeersLoadState::Io,
                };
                return LanPeersLoadResult {
                    state,
                    file: None,
                    unsupported_version: None,
                };
            }
        };
        let Some(meta) = meta else {
            return LanPeersLoadResult {
                state: LanPeersLoadState::Missing,
                file: None,
                unsupported_version: None,
            };
        };
        if meta.len() > MAX_LAN_PEERS_BYTES {
            return LanPeersLoadResult {
                state: LanPeersLoadState::PayloadTooLarge,
                file: None,
                unsupported_version: None,
            };
        }
        let bytes = match std::fs::read(path) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return LanPeersLoadResult {
                    state: LanPeersLoadState::Missing,
                    file: None,
                    unsupported_version: None,
                };
            }
            Err(_) => {
                return LanPeersLoadResult {
                    state: LanPeersLoadState::Io,
                    file: None,
                    unsupported_version: None,
                };
            }
        };
        if bytes.len() as u64 > MAX_LAN_PEERS_BYTES {
            return LanPeersLoadResult {
                state: LanPeersLoadState::PayloadTooLarge,
                file: None,
                unsupported_version: None,
            };
        }

        match probe_schema_version_object(&bytes, &[u64::from(LAN_PEERS_SCHEMA_VERSION)]) {
            Ok(SchemaProbe::Supported(_)) => {}
            Ok(SchemaProbe::Missing) => {
                return LanPeersLoadResult {
                    state: LanPeersLoadState::UnsupportedVersion,
                    file: None,
                    unsupported_version: Some(String::from("missing")),
                };
            }
            Ok(SchemaProbe::Unsupported(raw)) => {
                return LanPeersLoadResult {
                    state: LanPeersLoadState::UnsupportedVersion,
                    file: None,
                    unsupported_version: Some(format_unsupported_version(&raw)),
                };
            }
            Err(_) => {
                return LanPeersLoadResult {
                    state: LanPeersLoadState::Corrupt,
                    file: None,
                    unsupported_version: None,
                };
            }
        }

        let file: LanPeersFile = match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            Err(_) => {
                return LanPeersLoadResult {
                    state: LanPeersLoadState::Corrupt,
                    file: None,
                    unsupported_version: None,
                };
            }
        };
        if file.validate().is_err() {
            return LanPeersLoadResult {
                state: LanPeersLoadState::Corrupt,
                file: None,
                unsupported_version: None,
            };
        }

        LanPeersLoadResult {
            state: LanPeersLoadState::Ok,
            file: Some(file),
            unsupported_version: None,
        }
    }

    /// 严格读取（缺失返回 `Ok(None)`）。
    pub fn load_strict(path: &Path) -> Result<Option<Self>, LanPeersError> {
        let res = Self::load(path);
        match res.state {
            LanPeersLoadState::Ok => Ok(res.file),
            LanPeersLoadState::Missing => Ok(None),
            LanPeersLoadState::Corrupt => Err(LanPeersError::Corrupt),
            LanPeersLoadState::UnsupportedVersion => Err(LanPeersError::UnsupportedVersion),
            LanPeersLoadState::PayloadTooLarge => Err(LanPeersError::PayloadTooLarge),
            LanPeersLoadState::ReparsePoint => Err(LanPeersError::ReparsePoint),
            LanPeersLoadState::Io => Err(LanPeersError::Io),
        }
    }

    /// 原子保存 `lan_peers.json` v1。
    pub fn save_atomic(&self, path: &Path) -> Result<(), LanPeersError> {
        self.validate()?;
        ensure_path_safe(path)?;
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|_| LanPeersError::Io)?;
            fs_guard::ensure_no_reparse_ancestors(parent).map_err(map_fs_guard_error)?;
        }
        let json = serde_json::to_vec_pretty(self).map_err(|_| LanPeersError::Corrupt)?;
        if json.len() as u64 > MAX_LAN_PEERS_BYTES {
            return Err(LanPeersError::PayloadTooLarge);
        }
        write_atomic(path, &json).map_err(|_| LanPeersError::Io)
    }

    /// 仅在 `Corrupt` 态备份 `.bak-corrupt-*` 并移除原文件（`UnsupportedVersion` 硬拒）。
    pub fn reset_corrupt_with_backup(path: &Path) -> Result<PathBuf, LanPeersError> {
        let loaded = Self::load(path);
        match loaded.state {
            LanPeersLoadState::Corrupt => {}
            LanPeersLoadState::UnsupportedVersion => {
                return Err(LanPeersError::UnsupportedVersion);
            }
            LanPeersLoadState::ReparsePoint => return Err(LanPeersError::ReparsePoint),
            LanPeersLoadState::PayloadTooLarge => return Err(LanPeersError::PayloadTooLarge),
            LanPeersLoadState::Ok
            | LanPeersLoadState::Missing
            | LanPeersLoadState::Io => return Err(LanPeersError::InvalidConfig),
        }
        fs_guard::backup_and_remove_file(path, BACKUP_TAG_CORRUPT, LAN_PEERS_ALLOWED_BACKUP_TAGS)
            .map_err(map_fs_guard_error)
    }

    /// 查找指定设备条目。
    pub fn find_peer(&self, device_id: DeviceId) -> Option<&LanPeerEntry> {
        self.peers.iter().find(|p| p.device_id == device_id)
    }

    /// 可变查找指定设备条目。
    pub fn find_peer_mut(&mut self, device_id: DeviceId) -> Option<&mut LanPeerEntry> {
        self.peers.iter_mut().find(|p| p.device_id == device_id)
    }

    /// 递增 `lan_config_epoch`。
    pub fn bump_epoch(&mut self) -> u64 {
        self.lan_config_epoch = self.lan_config_epoch.saturating_add(1);
        self.lan_config_epoch
    }

    /// 写入或更新已配对设备（强校验非自配对、同空间、未吊销、既有 `device_id` 公钥一致、64 条上限）。
    pub fn upsert_paired_peer(
        &mut self,
        entry: LanPeerEntry,
        self_device_id: DeviceId,
        expected_space_id: Uuid,
    ) -> Result<(), LanPeersError> {
        if entry.device_id == self_device_id {
            return Err(LanPeersError::SelfPairingForbidden);
        }
        if entry.space_id != expected_space_id {
            return Err(LanPeersError::SpaceMismatch);
        }
        let new_pk = entry.pubkey_bytes()?;
        entry.validate()?;

        if let Some(existing) = self.find_peer_mut(entry.device_id) {
            if existing.revoked {
                return Err(LanPeersError::PeerRevoked);
            }
            let existing_pk = existing.pubkey_bytes()?;
            if !constant_time_eq(&existing_pk, &new_pk) {
                return Err(LanPeersError::PubkeyMismatch);
            }
            if existing.space_id != expected_space_id {
                return Err(LanPeersError::SpaceMismatch);
            }
            existing.display_name = entry.display_name;
            existing.paired_at_unix_ms = entry.paired_at_unix_ms;
            if entry.last_known_addr.is_some() {
                existing.last_known_addr = entry.last_known_addr;
            }
            existing.last_error_code = None;
        } else {
            if self.peers.len() >= MAX_LAN_PEERS_COUNT {
                return Err(LanPeersError::LimitReached);
            }
            self.peers.push(entry);
        }
        self.bump_epoch();
        Ok(())
    }

    /// 标记指定设备已吊销并递增 `lan_config_epoch`。返回是否为新发生的吊销变更。
    pub fn revoke_peer(&mut self, device_id: DeviceId, now_unix_ms: i64) -> bool {
        if let Some(peer) = self.find_peer_mut(device_id)
            && !peer.revoked
        {
            peer.revoked = true;
            peer.revoked_at_unix_ms = Some(now_unix_ms);
            self.bump_epoch();
            return true;
        }
        false
    }

    /// 安全归档清理：仅移除**已吊销且已确认写入 `monotone_revoked_devices`** 的历史条目。
    ///
    /// 调用方**绝不得**从 `monotone_revoked_devices` 移除对应 `device_id`。
    pub fn prune_revoked_confirmed(&mut self, monotone_revoked: &BTreeSet<DeviceId>) -> usize {
        let before = self.peers.len();
        self.peers
            .retain(|p| !(p.revoked && monotone_revoked.contains(&p.device_id)));
        let removed = before - self.peers.len();
        if removed > 0 {
            self.bump_epoch();
        }
        removed
    }
}
