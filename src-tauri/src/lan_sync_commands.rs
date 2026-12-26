//! Phase 3 局域网自动发现与 6 位配对码直连同步运行时与受控 IPC（精确 10 个命令）。
//!
//! 关键安全与架构约束（严格对齐 Rev.2 设计 §4.3、§5.3–5.5、§6、§7、§8）：
//! - 全部 10 个命令均纳入 `APP_LOCK_GATED_COMMANDS`（`10 / 159 / 169`），入口与关键阶段显式 `ensure_unlocked()`；
//! - [`LanSyncRuntime::on_app_lock`] **严格非阻塞**：仅触发 `watch::Sender::send_replace(true)` 与独立叶子同步短锁
//!   显式调用 `PairingInitiatorSession::destroy()`、丢弃 `PendingPairing` 与临时会话密钥、向活跃 TCP 会话发
//!   `Close(AppLocked)`；**严禁** `.await` `peers_file_lock`、`lan_lifecycle_lock`、`pairing_op_lock` 或任何 `JoinHandle`；
//! - 全局锁序：`sync_lock -> peers_file_lock -> lan_lifecycle_lock`（严禁跨网络 `.await` 持有）。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::State;
use tk_core::command_history::{self, COMMAND_HISTORY_FILE_NAME, CommandHistoryEntry, is_sensitive_command};
use tk_core::credentials::HostBinding;
use tk_core::model::{Bookmark, Group};
use tk_core::settings::{self, SETTINGS_FILE_NAME};
use tk_core::store::{BookmarkStore, GroupStore, write_bytes_atomic};
use tk_core::sync::crypto::{
    KEY_LEN, derive_lan_discovery_key, encrypt_record, random_bytes,
};
use tk_core::sync::engine::{
    self, DeviceManifestBody, DeviceRecordRef, decode_device_manifest, encode_device_manifest,
    merge_space_manifests, open_record_object, seal_record_object, validate_device_record_ref,
};
use tk_core::sync::lan::discovery::{
    BEACON_FLAG_PAIRING_OPEN, BEACON_FLAG_SYNC_READY, BEACON_RECV_BUF_LEN,
    BEACON_STEADY_INTERVAL_SECS, BEACON_STEADY_JITTER_SECS, BeaconRateLimiter, DiscoveryCache,
    MULTICAST_V4_ADDR, MULTICAST_V6_ADDR, beacon_window_id, bind_multicast_v4, bind_multicast_v6,
    decode_and_verify_beacon, encode_beacon, leave_multicast_v4, leave_multicast_v6,
    validate_beacon_send_target,
};
use tk_core::sync::lan::exchange::{
    MAX_RECORD_BATCH_SIZE, RecordBatchReq, SyncDone, decode_device_manifest_frame,
    decode_record_batch_req, decode_record_missing, decode_record_object_resp,
    decode_space_manifest_frame, decode_sync_done, encode_device_manifest_frame,
    encode_record_batch_req, encode_record_missing, encode_record_object_resp,
    encode_space_manifest_frame, encode_sync_done, filter_credential_refs_for_locked_vault,
};
use tk_core::sync::lan::pairing::{
    PAIR_PIN_LEN, PairingError, PairingIdentity, PairingInitiatorSession, PairingRole,
    PendingPairing, initiator_accept_p1_to_p5, responder_run_p1_to_p5,
};
use tk_core::sync::lan::peers::{
    LAN_PEERS_FILE_NAME, LanConfig, LanPeerEntry, LanPeersError, LanPeersFile, LanPeersLoadState,
    lan_peer_replica_key,
};
use tk_core::sync::lan::transport::{
    AuthenticatedSession, CloseReason, HELLO_MODE_PAIR, HELLO_MODE_SYNC, HandshakeContext,
    InboundLimiter, InboundSlotKind, MSG_CLOSE, MSG_DEVICE_MANIFEST, MSG_RECORD_BATCH_REQ,
    MSG_RECORD_MISSING, MSG_RECORD_OBJECT_RESP, MSG_SPACE_MANIFEST, MSG_SYNC_DONE,
    TransportError, client_handshake_sync, glare_should_keep_outbound, read_initial_hello_frame,
    server_handshake_sync,
};
use tk_core::sync::lan::{is_allowed_lan_ip, is_valid_lan_port, unix_now_ms, unix_now_secs};
use tk_core::sync::merge::{
    CredentialPayload, MergeInputRecord, MergeOutcome, allowed_resolutions_for, merge_record,
    should_accept_transfer_event,
};
use tk_core::sync::model::{
    ConflictEntry, ConflictResolution, DeviceId, LocalRecordMeta, RecordId,
    RecordKind, RevokedDeviceEntry, Revision, SpaceManifest, SyncModelError, compute_content_hash,
    decode_manifest_envelope, encode_base64_standard, encode_manifest_envelope,
};
use tk_core::sync::replicas::{ReplicaStoreError, SyncReplicasStore};
use tk_core::transfer_history::{self, TRANSFER_HISTORY_FILE_NAME, TransferHistoryRecord};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::app_lock::AppLockController;
use crate::commands::{AppState, VaultSlot, path_exists_no_follow, write_backup_new};
use crate::sync_commands::{
    SNAPSHOT_BACKUP_INFIX, SyncIpcError, SyncIpcErrorCode, apply_setting_value,
    clamp_remote_setting_ts, collect_live_records_snapshot_parts,
    ensure_command_history_load_ok, ensure_settings_load_ok, ensure_sync_not_running,
    ensure_transfer_history_load_ok, format_target_hint, is_reset_confirm_valid, is_setting_default,
    load_index_required, now_unix_ms_i64, now_unix_ms_u128, read_existing_file_snapshot,
    resolve_setting_local_revision, sync_index_path, sync_replicas_path,
    unique_snapshot_backup_suffix, unseal_device_keypair, unseal_root_key_for_epoch,
};

const BOOKMARKS_FILE_NAME: &str = "bookmarks.json";
const VAULT_FILE_NAME: &str = "vault.json";

/// 自动同步防抖与冷却常量（Rev.2 §5.5）。
pub const AUTO_SYNC_LOCAL_DEBOUNCE: Duration = Duration::from_secs(10);
pub const AUTO_SYNC_PEER_COOLDOWN: Duration = Duration::from_secs(30);
pub const AUTO_SYNC_BACKOFF_INITIAL: Duration = Duration::from_secs(5);
pub const AUTO_SYNC_BACKOFF_MAX: Duration = Duration::from_secs(300);
pub const LAN_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
pub const LAN_FRAME_TIMEOUT: Duration = Duration::from_secs(30);
pub const LAN_PAIR_CONFIRM_TTL_MS: i64 = 120_000;

/// 局域网同步脱敏错误码（严格匹配设计 §7.3）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LanSyncErrorCode {
    // 14 个新增局域网错误码
    PairingInvalidCode,
    PairingExhausted,
    PairingExpired,
    PairingBusy,
    PairingSasMismatch,
    SpaceMismatch,
    SelfPairingForbidden,
    PubkeyMismatch,
    PeersLimitReached,
    LanUnreachable,
    LanPortInUse,
    LanDisabled,
    PeerRevoked,
    PeerBusy,
    // 复用既有错误码
    AppLocked,
    Busy,
    NotInitialized,
    VaultLocked,
    KeyEpochUpgradeRequired,
    EpochRollback,
    Corrupt,
    UnsupportedVersion,
    ConfirmationMismatch,
    Network,
    Aborted,
    Io,
    // 运行期校验与并发冲突
    Conflict,
    InvalidInput,
    ReparsePoint,
    PayloadTooLarge,
    Internal,
}

impl LanSyncErrorCode {
    pub const fn fixed_message(self) -> &'static str {
        match self {
            Self::PairingInvalidCode => "invalid pairing code",
            Self::PairingExhausted => "pairing session destroyed after too many attempts",
            Self::PairingExpired => "pairing session expired",
            Self::PairingBusy => "another pairing attempt is in progress",
            Self::PairingSasMismatch => "pairing verification failed",
            Self::SpaceMismatch => "peer belongs to a different sync space",
            Self::SelfPairingForbidden => "cannot pair device with itself",
            Self::PubkeyMismatch => "paired device public key mismatch",
            Self::PeersLimitReached => "paired peers limit (64) reached",
            Self::LanUnreachable => "peer unreachable or isolated on network",
            Self::LanPortInUse => "lan listen port is already in use",
            Self::LanDisabled => "lan sync is disabled",
            Self::PeerRevoked => "peer device has been revoked",
            Self::PeerBusy => "peer is currently syncing",
            Self::AppLocked => "application is locked",
            Self::Busy => "another sync operation is in progress",
            Self::NotInitialized => "sync space is not initialized",
            Self::VaultLocked => "credential vault must be unlocked",
            Self::KeyEpochUpgradeRequired => {
                "remote key epoch is newer; update keys or rejoin space"
            }
            Self::EpochRollback => "remote key epoch rollback rejected",
            Self::Corrupt => "lan peers or store file is corrupt",
            Self::UnsupportedVersion => "unsupported file or schema version",
            Self::ConfirmationMismatch => "confirmation phrase does not match",
            Self::Network => "sync network error",
            Self::Aborted => "sync aborted",
            Self::Io => "sync io error",
            Self::Conflict => "sync state changed concurrently; please retry",
            Self::InvalidInput => "invalid lan sync request",
            Self::ReparsePoint => "symlink or reparse point rejected",
            Self::PayloadTooLarge => "file exceeds maximum allowed size",
            Self::Internal => "sync internal error",
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PairingInvalidCode => "pairing_invalid_code",
            Self::PairingExhausted => "pairing_exhausted",
            Self::PairingExpired => "pairing_expired",
            Self::PairingBusy => "pairing_busy",
            Self::PairingSasMismatch => "pairing_sas_mismatch",
            Self::SpaceMismatch => "space_mismatch",
            Self::SelfPairingForbidden => "self_pairing_forbidden",
            Self::PubkeyMismatch => "pubkey_mismatch",
            Self::PeersLimitReached => "peers_limit_reached",
            Self::LanUnreachable => "lan_unreachable",
            Self::LanPortInUse => "lan_port_in_use",
            Self::LanDisabled => "lan_disabled",
            Self::PeerRevoked => "peer_revoked",
            Self::PeerBusy => "peer_busy",
            Self::AppLocked => "app_locked",
            Self::Busy => "busy",
            Self::NotInitialized => "not_initialized",
            Self::VaultLocked => "vault_locked",
            Self::KeyEpochUpgradeRequired => "key_epoch_upgrade_required",
            Self::EpochRollback => "epoch_rollback",
            Self::Corrupt => "corrupt",
            Self::UnsupportedVersion => "unsupported_version",
            Self::ConfirmationMismatch => "confirmation_mismatch",
            Self::Network => "network",
            Self::Aborted => "aborted",
            Self::Io => "io",
            Self::Conflict => "conflict",
            Self::InvalidInput => "invalid_input",
            Self::ReparsePoint => "reparse_point",
            Self::PayloadTooLarge => "payload_too_large",
            Self::Internal => "internal",
        }
    }
}

/// 局域网同步脱敏 IPC 错误载荷（零秘密/零路径/零堆栈回显）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSyncError {
    pub code: LanSyncErrorCode,
    pub message: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_suffix: Option<String>,
}

impl LanSyncError {
    pub const fn new(code: LanSyncErrorCode) -> Self {
        Self {
            code,
            message: code.fixed_message(),
            backup_suffix: None,
        }
    }

    pub const fn app_locked() -> Self {
        Self::new(LanSyncErrorCode::AppLocked)
    }

    pub fn with_backup_suffix(code: LanSyncErrorCode, suffix: String) -> Self {
        Self {
            code,
            message: code.fixed_message(),
            backup_suffix: Some(suffix),
        }
    }
}

impl fmt::Display for LanSyncError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

impl From<SyncIpcError> for LanSyncError {
    fn from(err: SyncIpcError) -> Self {
        let code = match err.code {
            SyncIpcErrorCode::AppLocked => LanSyncErrorCode::AppLocked,
            SyncIpcErrorCode::Busy => LanSyncErrorCode::Busy,
            SyncIpcErrorCode::NotInitialized => LanSyncErrorCode::NotInitialized,
            SyncIpcErrorCode::VaultLocked => LanSyncErrorCode::VaultLocked,
            SyncIpcErrorCode::KeyEpochUpgradeRequired => LanSyncErrorCode::KeyEpochUpgradeRequired,
            SyncIpcErrorCode::EpochRollback => LanSyncErrorCode::EpochRollback,
            SyncIpcErrorCode::Corrupt => LanSyncErrorCode::Corrupt,
            SyncIpcErrorCode::UnsupportedVersion => LanSyncErrorCode::UnsupportedVersion,
            SyncIpcErrorCode::ConfirmationMismatch => LanSyncErrorCode::ConfirmationMismatch,
            SyncIpcErrorCode::Network => LanSyncErrorCode::Network,
            SyncIpcErrorCode::Aborted => LanSyncErrorCode::Aborted,
            SyncIpcErrorCode::Io => LanSyncErrorCode::Io,
            SyncIpcErrorCode::Conflict => LanSyncErrorCode::Conflict,
            SyncIpcErrorCode::ReparsePoint => LanSyncErrorCode::ReparsePoint,
            SyncIpcErrorCode::PayloadTooLarge => LanSyncErrorCode::PayloadTooLarge,
            SyncIpcErrorCode::InvalidInput => LanSyncErrorCode::InvalidInput,
            _ => LanSyncErrorCode::Internal,
        };
        match err.backup_suffix {
            Some(s) => Self::with_backup_suffix(code, s),
            None => Self::new(code),
        }
    }
}

impl From<SyncModelError> for LanSyncError {
    fn from(err: SyncModelError) -> Self {
        Self::from(SyncIpcError::from(err))
    }
}

impl From<ReplicaStoreError> for LanSyncError {
    fn from(err: ReplicaStoreError) -> Self {
        Self::from(SyncIpcError::from(err))
    }
}

impl From<LanPeersError> for LanSyncError {
    fn from(err: LanPeersError) -> Self {
        let code = match err {
            LanPeersError::Corrupt => LanSyncErrorCode::Corrupt,
            LanPeersError::UnsupportedVersion => LanSyncErrorCode::UnsupportedVersion,
            LanPeersError::PayloadTooLarge => LanSyncErrorCode::PayloadTooLarge,
            LanPeersError::ReparsePoint => LanSyncErrorCode::ReparsePoint,
            LanPeersError::LimitReached => LanSyncErrorCode::PeersLimitReached,
            LanPeersError::PubkeyMismatch => LanSyncErrorCode::PubkeyMismatch,
            LanPeersError::PeerRevoked => LanSyncErrorCode::PeerRevoked,
            LanPeersError::SelfPairingForbidden => LanSyncErrorCode::SelfPairingForbidden,
            LanPeersError::SpaceMismatch => LanSyncErrorCode::SpaceMismatch,
            LanPeersError::InvalidPeer | LanPeersError::InvalidConfig => {
                LanSyncErrorCode::InvalidInput
            }
            LanPeersError::Io => LanSyncErrorCode::Io,
        };
        Self::new(code)
    }
}

impl From<PairingError> for LanSyncError {
    fn from(err: PairingError) -> Self {
        let code = match err {
            PairingError::InvalidCode => LanSyncErrorCode::PairingInvalidCode,
            PairingError::Exhausted => LanSyncErrorCode::PairingExhausted,
            PairingError::Expired => LanSyncErrorCode::PairingExpired,
            PairingError::Busy => LanSyncErrorCode::PairingBusy,
            PairingError::SasMismatch | PairingError::ProtocolError | PairingError::Crypto => {
                LanSyncErrorCode::PairingSasMismatch
            }
            PairingError::SpaceMismatch => LanSyncErrorCode::SpaceMismatch,
            PairingError::SelfPairingForbidden => LanSyncErrorCode::SelfPairingForbidden,
            PairingError::PubkeyMismatch => LanSyncErrorCode::PubkeyMismatch,
            PairingError::PeerRevoked => LanSyncErrorCode::PeerRevoked,
            PairingError::KeyEpochMismatch => LanSyncErrorCode::KeyEpochUpgradeRequired,
            PairingError::UnsupportedVersion => LanSyncErrorCode::UnsupportedVersion,
            PairingError::Timeout => LanSyncErrorCode::LanUnreachable,
            PairingError::Io => LanSyncErrorCode::Network,
        };
        Self::new(code)
    }
}

impl From<TransportError> for LanSyncError {
    fn from(err: TransportError) -> Self {
        let code = match err {
            TransportError::DisallowedAddress | TransportError::InvalidPort => {
                LanSyncErrorCode::InvalidInput
            }
            TransportError::Timeout => LanSyncErrorCode::LanUnreachable,
            TransportError::RemoteClosed(CloseReason::Busy) => LanSyncErrorCode::PeerBusy,
            TransportError::RemoteClosed(CloseReason::AppLocked) => LanSyncErrorCode::AppLocked,
            TransportError::RemoteClosed(CloseReason::VaultLocked) => LanSyncErrorCode::VaultLocked,
            TransportError::RemoteClosed(CloseReason::Revoked) => LanSyncErrorCode::PeerRevoked,
            TransportError::RemoteClosed(CloseReason::SpaceMismatch) => {
                LanSyncErrorCode::SpaceMismatch
            }
            TransportError::RemoteClosed(CloseReason::KeyEpochMismatch) => {
                LanSyncErrorCode::KeyEpochUpgradeRequired
            }
            TransportError::KeyEpochUpgradeRequired => LanSyncErrorCode::KeyEpochUpgradeRequired,
            TransportError::EpochRollback => LanSyncErrorCode::EpochRollback,
            TransportError::KeyEpochMismatch => LanSyncErrorCode::KeyEpochUpgradeRequired,
            TransportError::PeerRevoked => LanSyncErrorCode::PeerRevoked,
            TransportError::PubkeyMismatch => LanSyncErrorCode::PubkeyMismatch,
            TransportError::SpaceMismatch => LanSyncErrorCode::SpaceMismatch,
            TransportError::SelfConnection => LanSyncErrorCode::SelfPairingForbidden,
            TransportError::UnsupportedVersion => LanSyncErrorCode::UnsupportedVersion,
            _ => LanSyncErrorCode::Network,
        };
        Self::new(code)
    }
}

// —— DTO 定义（camelCase；`lan_sync_status` 绝不包含 pairingCode / 私钥 / 会话密钥） ——

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanConfigDto {
    pub enabled: bool,
    pub auto_sync: bool,
    pub listen_port: u16,
    pub allow_loopback_test: bool,
}

impl From<&LanConfig> for LanConfigDto {
    fn from(c: &LanConfig) -> Self {
        Self {
            enabled: c.enabled,
            auto_sync: c.auto_sync,
            listen_port: c.listen_port,
            allow_loopback_test: c.allow_loopback_test,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPeerDto {
    pub device_id: String,
    pub space_id: String,
    pub display_name: String,
    pub paired_at_unix_ms: i64,
    pub last_sync_at_unix_ms: Option<i64>,
    pub last_known_addr: Option<String>,
    pub last_error_code: Option<String>,
    pub revoked: bool,
    pub revoked_at_unix_ms: Option<i64>,
}

impl From<&LanPeerEntry> for LanPeerDto {
    fn from(p: &LanPeerEntry) -> Self {
        Self {
            device_id: p.device_id.hyphenated().to_string(),
            space_id: p.space_id.hyphenated().to_string(),
            display_name: p.display_name.clone(),
            paired_at_unix_ms: p.paired_at_unix_ms,
            last_sync_at_unix_ms: p.last_sync_at_unix_ms,
            last_known_addr: p.last_known_addr.clone(),
            last_error_code: p.last_error_code.clone(),
            revoked: p.revoked,
            revoked_at_unix_ms: p.revoked_at_unix_ms,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanDiscoveredPeerDto {
    pub addr: String,
    pub source_ip: String,
    pub tcp_port: u16,
    pub pairing_open: bool,
    pub sync_ready: bool,
    pub last_seen_unix_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LanPairingStageDto {
    Idle,
    WaitingPeer,
    AwaitingConfirm,
}

/// 配对阶段摘要（**严禁**包含 `pairingCode`、私钥或会话密钥！）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPairingStatusSummaryDto {
    pub stage: LanPairingStageDto,
    pub session_id: Option<String>,
    pub role: Option<String>,
    pub expires_at_unix_ms: Option<i64>,
    pub failed_pin_attempts: u8,
    pub sas_code: Option<String>,
    pub sas_words: Option<[String; 4]>,
    pub peer_display_name: Option<String>,
    pub peer_device_id: Option<String>,
}

/// `lan_sync_status` 返回载荷（零 `pairingCode` / 零私钥 / 零会话密钥）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSyncStatusDto {
    pub load_state: LanPeersLoadState,
    pub unsupported_version: Option<String>,
    pub lan_config_epoch: u64,
    pub config: LanConfigDto,
    pub tcp_listening: bool,
    pub udp_listening: bool,
    pub listen_addrs: Vec<String>,
    pub sync_running: bool,
    pub global_paused: bool,
    pub discovered_peers: Vec<LanDiscoveredPeerDto>,
    pub peers: Vec<LanPeerDto>,
    pub pairing: LanPairingStatusSummaryDto,
    pub last_error_code: Option<String>,
}

/// `lan_pairing_start` 一次性返回载荷（`Debug` 脱敏 `pairing_code`）。
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPairingStartResultDto {
    pub session_id: String,
    pub pairing_code: String,
    pub expires_at_unix_ms: i64,
    pub listen_addrs: Vec<String>,
}

impl fmt::Debug for LanPairingStartResultDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LanPairingStartResultDto")
            .field("session_id", &self.session_id)
            .field("pairing_code", &"<redacted>")
            .field("expires_at_unix_ms", &self.expires_at_unix_ms)
            .field("listen_addrs", &self.listen_addrs)
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPairingJoinResultDto {
    pub session_id: String,
    pub sas_code: String,
    pub sas_words: [String; 4],
    pub peer_display_name: String,
    pub peer_device_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPairingConfirmResultDto {
    pub peer: LanPeerDto,
    pub lan_config_epoch: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPeerRevokeResultDto {
    pub device_id: String,
    pub revoked_at_unix_ms: i64,
    pub lan_config_epoch: u64,
    pub disconnected_active_session: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPeersResetResultDto {
    pub backup_suffix: String,
    pub lan_config_epoch: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPeersPruneResultDto {
    pub pruned_count: usize,
    pub lan_config_epoch: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LanSyncRunStatusDto {
    Success,
    PartialSuccess,
    VaultLocked,
    Aborted,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSyncPeerResultDto {
    pub peer_device_id: String,
    pub status: LanSyncRunStatusDto,
    pub pushed_count: usize,
    pub pulled_count: usize,
    pub conflict_count: usize,
    pub failed_count: usize,
    pub missing_or_corrupt_count: usize,
    pub vault_locked_skipped_credentials: bool,
    pub error_code: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSyncRunResultDto {
    pub status: LanSyncRunStatusDto,
    pub peer_results: Vec<LanSyncPeerResultDto>,
    pub pushed_count: usize,
    pub pulled_count: usize,
    pub conflict_count: usize,
    pub failed_count: usize,
    pub vault_locked_skipped_credentials: bool,
    pub error_code: Option<String>,
}

// —— 运行时内部结构 ——

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ActiveSessionDirection {
    Outbound,
    Inbound,
}

struct ActiveSessionHandle {
    direction: ActiveSessionDirection,
    cancel_tx: watch::Sender<Option<CloseReason>>,
}

struct PendingPairingSlot {
    session_id: Uuid,
    role: PairingRole,
    pending: PendingPairing,
    stream: TcpStream,
    sas_code: String,
    sas_words: [String; 4],
    peer_display_name: String,
    peer_device_id: DeviceId,
    expires_at_unix_ms: i64,
}

#[derive(Default)]
struct LanEphemeralSecrets {
    initiator_session: Option<PairingInitiatorSession>,
    pending_pairing: Option<PendingPairingSlot>,
    active_sessions: HashMap<DeviceId, ActiveSessionHandle>,
}

#[derive(Clone, Debug)]
struct RetryBackoff {
    failures: u32,
    next_allowed_at: Instant,
}

impl RetryBackoff {
    fn new_failure(now: Instant) -> Self {
        Self {
            failures: 1,
            next_allowed_at: now + AUTO_SYNC_BACKOFF_INITIAL,
        }
    }

    fn record_failure(&mut self, now: Instant) {
        self.failures = self.failures.saturating_add(1).min(16);
        let shift = self.failures.saturating_sub(1).min(10);
        let secs = AUTO_SYNC_BACKOFF_INITIAL
            .as_secs()
            .saturating_mul(1u64 << shift)
            .min(AUTO_SYNC_BACKOFF_MAX.as_secs());
        self.next_allowed_at = now + Duration::from_secs(secs);
    }

    fn record_glare_backoff(&mut self, now: Instant) {
        let jitter_ms = glare_jitter_ms();
        self.next_allowed_at = now + Duration::from_millis(jitter_ms);
    }

    fn can_retry(&self, now: Instant) -> bool {
        now >= self.next_allowed_at
    }
}

fn glare_jitter_ms() -> u64 {
    let raw = random_bytes::<2>().unwrap_or([0, 0]);
    1_000 + (u16::from_be_bytes(raw) as u64 % 2_001)
}

#[derive(Default)]
struct LanRuntimeStatus {
    tcp_listening: bool,
    udp_listening: bool,
    actual_tcp_port: Option<u16>,
    listen_addrs: Vec<String>,
    discovery_cache: DiscoveryCache,
    last_auto_sync_by_peer: HashMap<DeviceId, Instant>,
    backoff_by_peer: HashMap<DeviceId, RetryBackoff>,
    local_change_debounce_deadline: Option<Instant>,
    last_error_code: Option<String>,
}

#[derive(Default)]
struct LanListenerTasks {
    tcp_task: Option<JoinHandle<()>>,
    udp_task: Option<JoinHandle<()>>,
    udp_v6_task: Option<JoinHandle<()>>,
    auto_sync_task: Option<JoinHandle<()>>,
}

/// 局域网同步生命周期控制器（挂于 `AppState::lan_sync`）。
pub struct LanSyncRuntime {
    /// `lan_peers.json` 专用写串行锁（锁序：`sync_lock -> peers_file_lock -> lan_lifecycle_lock`）。
    pub peers_file_lock: Arc<tokio::sync::Mutex<()>>,
    /// 独立短锁：仅串行化监听启停与重配置，**严禁跨网络 `.await` 持有**。
    pub lan_lifecycle_lock: Arc<tokio::sync::Mutex<()>>,
    /// 配对会话串行化锁（Task 1 `M-6`）。
    pairing_op_lock: Arc<tokio::sync::Mutex<()>>,
    /// 监听器与活跃会话取消广播通道（`true` = 取消）。
    cancel_tx: watch::Sender<bool>,
    /// 配对会话专用取消广播通道（`true` = 取消）。
    pairing_cancel_tx: watch::Sender<bool>,
    /// `sync_run_in_flight` 释放通知（供 glare 破僵低 `device_id` 方有界等待接管）。
    sync_run_notify: Arc<tokio::sync::Notify>,
    /// 独立叶子同步短锁：承载配对码 / `PairingInitiatorSession` / `PendingPairing` / 活跃会话取消句柄。
    secrets: Mutex<LanEphemeralSecrets>,
    /// 独立叶子同步短锁：承载发现缓存、监听状态与退避信息。
    status: Mutex<LanRuntimeStatus>,
    /// 独立叶子同步短锁：保存后台任务句柄（**`on_app_lock` 严禁 await**）。
    tasks: Mutex<LanListenerTasks>,
    /// TCP 入站并发上限控制器（全局 8 / 单 IP 2）。
    inbound_limiter: InboundLimiter,
}

impl Default for LanSyncRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl LanSyncRuntime {
    pub fn new() -> Self {
        let (cancel_tx, _) = watch::channel(false);
        let (pairing_cancel_tx, _) = watch::channel(false);
        Self {
            peers_file_lock: Arc::new(tokio::sync::Mutex::new(())),
            lan_lifecycle_lock: Arc::new(tokio::sync::Mutex::new(())),
            pairing_op_lock: Arc::new(tokio::sync::Mutex::new(())),
            cancel_tx,
            pairing_cancel_tx,
            sync_run_notify: Arc::new(tokio::sync::Notify::new()),
            secrets: Mutex::new(LanEphemeralSecrets::default()),
            status: Mutex::new(LanRuntimeStatus::default()),
            tasks: Mutex::new(LanListenerTasks::default()),
            inbound_limiter: InboundLimiter::new(),
        }
    }

    /// **严格非阻塞**锁屏钩子（供 `perform_app_lock` 调用）：
    /// - 仅允许 `watch::Sender::send_replace(true)` + 独立叶子同步短锁擦除内存敏感状态；
    /// - 严禁 `.await` `peers_file_lock`、`lan_lifecycle_lock`、`pairing_op_lock` 或任何 `JoinHandle`！
    pub fn on_app_lock(&self) {
        let _ = self.cancel_tx.send_replace(true);
        let _ = self.pairing_cancel_tx.send_replace(true);
        {
            let mut sec = self.secrets.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut session) = sec.initiator_session.take() {
                session.destroy();
            }
            drop(sec.pending_pairing.take());
            for (_, handle) in sec.active_sessions.drain() {
                let _ = handle.cancel_tx.send_replace(Some(CloseReason::AppLocked));
            }
        }
        {
            let mut st = self.status.lock().unwrap_or_else(|e| e.into_inner());
            st.tcp_listening = false;
            st.udp_listening = false;
            st.actual_tcp_port = None;
            st.listen_addrs.clear();
            st.discovery_cache = DiscoveryCache::new();
            st.last_auto_sync_by_peer.clear();
            st.local_change_debounce_deadline = None;
        }
    }

    /// 非阻塞启动/解锁恢复钩子：仅在 `!app_lock.is_locked()` 且 `lan_peers.json` 合法且 `enabled == true` 时恢复监听；
    /// `Missing` / `Corrupt` / `UnsupportedVersion` 保持静默，绝不崩溃或覆写原文件。
    pub(crate) fn ensure_started_if_enabled(ctx: LanSyncCtx) {
        if ctx.app_lock.is_locked() {
            return;
        }
        tauri::async_runtime::spawn(async move {
            if ctx.app_lock.is_locked() {
                return;
            }
            let _peers_guard = ctx.lan_sync.peers_file_lock.lock().await;
            if ctx.app_lock.is_locked() {
                return;
            }
            let Ok(Some(file)) = LanPeersFile::load_strict(&ctx.lan_peers_path()) else {
                return;
            };
            ctx.mirror_lan_epoch(file.lan_config_epoch);
            if file.config.enabled {
                let _ = apply_listener_lifecycle(&ctx, &file.config).await;
            }
        });
    }

    /// 通知本地可同步数据发生变更（合并 `10s` 防抖窗口，供 `auto_sync` 使用）。
    pub fn notify_local_change(&self) {
        let mut st = self.status.lock().unwrap_or_else(|e| e.into_inner());
        st.local_change_debounce_deadline = Some(Instant::now() + AUTO_SYNC_LOCAL_DEBOUNCE);
    }

    /// 停止监听任务并清理配对会话（非锁屏场景下调用方在异步上下文中可执行）。
    pub fn stop_listeners_nonblocking(&self) {
        self.on_app_lock();
        let (tcp, udp, udp_v6, auto_sync) = {
            let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            (
                tasks.tcp_task.take(),
                tasks.udp_task.take(),
                tasks.udp_v6_task.take(),
                tasks.auto_sync_task.take(),
            )
        };
        if let Some(h) = tcp {
            h.abort();
        }
        if let Some(h) = udp {
            h.abort();
        }
        if let Some(h) = udp_v6 {
            h.abort();
        }
        if let Some(h) = auto_sync {
            h.abort();
        }
    }

    fn reset_cancel_signals(&self) -> watch::Receiver<bool> {
        let _ = self.cancel_tx.send_replace(false);
        self.cancel_tx.subscribe()
    }

    fn reset_pairing_cancel_signal(&self) -> watch::Receiver<bool> {
        let _ = self.pairing_cancel_tx.send_replace(false);
        self.pairing_cancel_tx.subscribe()
    }

    fn current_listen_port(&self) -> Option<u16> {
        let st = self.status.lock().unwrap_or_else(|e| e.into_inner());
        if st.tcp_listening {
            st.actual_tcp_port.filter(|p| *p != 0)
        } else {
            None
        }
    }

    fn is_pairing_open(&self, now_ms: i64) -> bool {
        let sec = self.secrets.lock().unwrap_or_else(|e| e.into_inner());
        sec.initiator_session
            .as_ref()
            .is_some_and(|s| s.ensure_usable(now_ms).is_ok())
    }

    fn register_active_session(
        &self,
        peer_id: DeviceId,
        direction: ActiveSessionDirection,
    ) -> watch::Receiver<Option<CloseReason>> {
        let (tx, rx) = watch::channel(None);
        let mut sec = self.secrets.lock().unwrap_or_else(|e| e.into_inner());
        sec.active_sessions
            .insert(peer_id, ActiveSessionHandle { direction, cancel_tx: tx });
        rx
    }

    fn unregister_active_session(&self, peer_id: DeviceId, direction: ActiveSessionDirection) {
        let mut sec = self.secrets.lock().unwrap_or_else(|e| e.into_inner());
        if sec
            .active_sessions
            .get(&peer_id)
            .is_some_and(|h| h.direction == direction)
        {
            sec.active_sessions.remove(&peer_id);
        }
    }

    fn disconnect_peer_sessions(&self, peer_id: DeviceId, reason: CloseReason) -> bool {
        let mut sec = self.secrets.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = sec.active_sessions.remove(&peer_id) {
            let _ = handle.cancel_tx.send_replace(Some(reason));
            return true;
        }
        false
    }

    fn has_outbound_session(&self, peer_id: DeviceId) -> bool {
        let sec = self.secrets.lock().unwrap_or_else(|e| e.into_inner());
        sec.active_sessions
            .get(&peer_id)
            .is_some_and(|h| h.direction == ActiveSessionDirection::Outbound)
    }

    fn set_last_error(&self, code: Option<String>) {
        let mut st = self.status.lock().unwrap_or_else(|e| e.into_inner());
        st.last_error_code = code;
    }

    fn pairing_summary(&self, now_ms: i64) -> LanPairingStatusSummaryDto {
        let mut sec = self.secrets.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pending) = &sec.pending_pairing {
            if now_ms >= pending.expires_at_unix_ms {
                drop(sec.pending_pairing.take());
            } else {
                return LanPairingStatusSummaryDto {
                    stage: LanPairingStageDto::AwaitingConfirm,
                    session_id: Some(pending.session_id.hyphenated().to_string()),
                    role: Some(match pending.role {
                        PairingRole::Initiator => String::from("initiator"),
                        PairingRole::Responder => String::from("responder"),
                    }),
                    expires_at_unix_ms: Some(pending.expires_at_unix_ms),
                    failed_pin_attempts: 0,
                    sas_code: Some(pending.sas_code.clone()),
                    sas_words: Some(pending.sas_words.clone()),
                    peer_display_name: Some(pending.peer_display_name.clone()),
                    peer_device_id: Some(pending.peer_device_id.hyphenated().to_string()),
                };
            }
        }
        if let Some(session) = &mut sec.initiator_session {
            if session.is_destroyed() || now_ms >= session.expires_at_unix_ms() {
                session.destroy();
                sec.initiator_session = None;
            } else {
                return LanPairingStatusSummaryDto {
                    stage: LanPairingStageDto::WaitingPeer,
                    session_id: Some(session.session_id().hyphenated().to_string()),
                    role: Some(String::from("initiator")),
                    expires_at_unix_ms: Some(session.expires_at_unix_ms()),
                    failed_pin_attempts: session.failed_pin_attempts(),
                    sas_code: None,
                    sas_words: None,
                    peer_display_name: None,
                    peer_device_id: None,
                };
            }
        }
        LanPairingStatusSummaryDto {
            stage: LanPairingStageDto::Idle,
            session_id: None,
            role: None,
            expires_at_unix_ms: None,
            failed_pin_attempts: 0,
            sas_code: None,
            sas_words: None,
            peer_display_name: None,
            peer_device_id: None,
        }
    }

    /// 供测试检查当前活跃的配对会话是否已彻底擦除。
    #[cfg(test)]
    pub fn has_any_pairing_state(&self) -> bool {
        let sec = self.secrets.lock().unwrap_or_else(|e| e.into_inner());
        sec.initiator_session.is_some() || sec.pending_pairing.is_some()
    }

    /// 供测试检查活跃 TCP 会话表是否为空。
    #[cfg(test)]
    pub fn active_session_count(&self) -> usize {
        let sec = self.secrets.lock().unwrap_or_else(|e| e.into_inner());
        sec.active_sessions.len()
    }
}

/// 供后台 TCP/UDP/自动同步任务持有的共享上下文。
#[derive(Clone)]
pub(crate) struct LanSyncCtx {
    pub data_dir: PathBuf,
    pub bookmarks: Arc<BookmarkStore>,
    pub groups: Arc<GroupStore>,
    pub credential_reference_gate: Arc<RwLock<()>>,
    pub vault: Arc<Mutex<VaultSlot>>,
    pub vault_session_gen: Arc<AtomicU64>,
    pub sync_lock: Arc<tokio::sync::Mutex<()>>,
    pub settings_lock: Arc<tokio::sync::Mutex<()>>,
    pub transfer_history_lock: Arc<tokio::sync::Mutex<()>>,
    pub command_history_lock: Arc<tokio::sync::Mutex<()>>,
    pub sync_kdf_in_flight: Arc<AtomicBool>,
    pub sync_run_in_flight: Arc<AtomicBool>,
    pub sync_run_abort: Arc<AtomicBool>,
    pub replica_config_epoch: Arc<AtomicU64>,
    pub lan_config_epoch: Arc<AtomicU64>,
    pub app_lock: Arc<AppLockController>,
    pub lan_sync: Arc<LanSyncRuntime>,
}

impl LanSyncCtx {
    pub(crate) fn from_state(state: &AppState) -> Self {
        Self {
            data_dir: state.data_dir.clone(),
            bookmarks: Arc::clone(&state.bookmarks),
            groups: Arc::clone(&state.groups),
            credential_reference_gate: Arc::clone(&state.credential_reference_gate),
            vault: Arc::clone(&state.vault),
            vault_session_gen: Arc::clone(&state.vault_session_gen),
            sync_lock: Arc::clone(&state.sync_lock),
            settings_lock: Arc::clone(&state.settings_lock),
            transfer_history_lock: Arc::clone(&state.transfer_history_lock),
            command_history_lock: Arc::clone(&state.command_history_lock),
            sync_kdf_in_flight: Arc::clone(&state.sync_kdf_in_flight),
            sync_run_in_flight: Arc::clone(&state.sync_run_in_flight),
            sync_run_abort: Arc::clone(&state.sync_run_abort),
            replica_config_epoch: Arc::clone(&state.replica_config_epoch),
            lan_config_epoch: Arc::clone(&state.lan_config_epoch),
            app_lock: Arc::clone(&state.app_lock),
            lan_sync: Arc::clone(&state.lan_sync),
        }
    }

    fn ensure_unlocked(&self) -> Result<(), LanSyncError> {
        self.app_lock
            .ensure_unlocked()
            .map_err(|_| LanSyncError::app_locked())
    }

    fn lan_peers_path(&self) -> PathBuf {
        self.data_dir.join(LAN_PEERS_FILE_NAME)
    }

    fn effective_lan_epoch(&self, file_epoch: u64) -> u64 {
        self.lan_config_epoch
            .load(Ordering::Acquire)
            .max(file_epoch)
    }

    fn mirror_lan_epoch(&self, file_epoch: u64) -> u64 {
        let cur = self.lan_config_epoch.load(Ordering::Acquire);
        let next = cur.max(file_epoch);
        self.lan_config_epoch.store(next, Ordering::Release);
        next
    }

    fn effective_replica_epoch(&self, store_epoch: u64, idx_epoch: u64) -> u64 {
        self.replica_config_epoch
            .load(Ordering::Acquire)
            .max(store_epoch)
            .max(idx_epoch)
    }

    fn is_global_paused(&self) -> bool {
        let rep_path = sync_replicas_path(&self.data_dir);
        SyncReplicasStore::load_or_default_strict(&rep_path)
            .map(|s| s.paused)
            .unwrap_or(false)
    }
}

struct LanSyncRunGuard {
    in_flight: Arc<AtomicBool>,
    abort: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

impl Drop for LanSyncRunGuard {
    fn drop(&mut self) {
        self.abort.store(false, Ordering::Release);
        self.in_flight.store(false, Ordering::Release);
        self.notify.notify_waiters();
    }
}

fn try_acquire_run_nonblocking(
    in_flight: &Arc<AtomicBool>,
    abort: &Arc<AtomicBool>,
    kdf_in_flight: &Arc<AtomicBool>,
    notify: &Arc<tokio::sync::Notify>,
) -> Option<LanSyncRunGuard> {
    if kdf_in_flight.load(Ordering::Acquire) {
        return None;
    }
    in_flight
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .ok()
        .and_then(|_| {
            if kdf_in_flight.load(Ordering::Acquire) {
                in_flight.store(false, Ordering::Release);
                return None;
            }
            abort.store(false, Ordering::Release);
            Some(LanSyncRunGuard {
                in_flight: Arc::clone(in_flight),
                abort: Arc::clone(abort),
                notify: Arc::clone(notify),
            })
        })
}

/// 仅当 `rx` 的值实际变为 `true` 时才返回，防止 `true -> false` 重置误唤醒取消分支（`M-2`）。
async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

/// 探测可用 IPv6 链路本地/ULA 地址（零发包，失败优雅降级）。
fn detect_local_lan_ipv6(allow_loopback_test: bool) -> Option<Ipv6Addr> {
    if allow_loopback_test {
        return Some(Ipv6Addr::LOCALHOST);
    }
    if let Ok(sock) = std::net::UdpSocket::bind("[::]:0")
        && sock.connect("[fc00::1]:1").is_ok()
        && let Ok(SocketAddr::V6(local)) = sock.local_addr()
    {
        let ip = *local.ip();
        if is_allowed_lan_ip(IpAddr::V6(ip), false) {
            return Some(ip);
        }
    }
    None
}

fn lan_peers_path(data_dir: &Path) -> PathBuf {
    data_dir.join(LAN_PEERS_FILE_NAME)
}

fn detect_local_lan_ipv4(allow_loopback_test: bool) -> Option<Ipv4Addr> {
    if allow_loopback_test {
        return Some(Ipv4Addr::LOCALHOST);
    }
    // 零网络发包：UDP connect 到私网目标仅查询内核本地出口路由 IP（绝不触达公网 IP）。
    for probe in ["192.168.0.1:1", "10.255.255.255:1", "172.16.0.1:1"] {
        if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0")
            && sock.connect(probe).is_ok()
            && let Ok(SocketAddr::V4(local)) = sock.local_addr()
        {
            let ip = *local.ip();
            if is_allowed_lan_ip(IpAddr::V4(ip), false) {
                return Some(ip);
            }
        }
    }
    None
}

fn build_listen_addrs(actual_port: u16, allow_loopback_test: bool) -> Vec<String> {
    let mut addrs = Vec::new();
    if let Some(ip) = detect_local_lan_ipv4(allow_loopback_test) {
        addrs.push(format!("{ip}:{actual_port}"));
    }
    if allow_loopback_test && !addrs.iter().any(|a| a.starts_with("127.0.0.1:")) {
        addrs.push(format!("127.0.0.1:{actual_port}"));
    }
    addrs
}

fn build_pairing_identity(
    ctx: &LanSyncCtx,
) -> Result<(PairingIdentity, LanPeersFile), LanSyncError> {
    let idx = load_index_required(&sync_index_path(&ctx.data_dir))?;
    let peers_file = LanPeersFile::load_strict(&ctx.lan_peers_path())?.unwrap_or_default();
    let kp = unseal_device_keypair(&idx)?;
    let manifest_revoked: BTreeSet<DeviceId> = idx
        .manifest
        .revoked_devices
        .iter()
        .map(|r| r.device_id)
        .collect();
    let identity = PairingIdentity {
        space_id: idx.space_id,
        key_epoch: idx.key_epoch,
        device_id: idx.device_id,
        display_name: idx.device_display_name.clone(),
        device_keypair: kp,
        paired_peers: peers_file.peers.clone(),
        monotone_revoked: idx.monotone_revoked_devices.clone(),
        manifest_revoked,
        listen_port: ctx.lan_sync.current_listen_port(),
    };
    Ok((identity, peers_file))
}

fn build_handshake_context(
    ctx: &LanSyncCtx,
) -> Result<(HandshakeContext, LanPeersFile), LanSyncError> {
    let idx = load_index_required(&sync_index_path(&ctx.data_dir))?;
    let peers_file = LanPeersFile::load_strict(&ctx.lan_peers_path())?.unwrap_or_default();
    let root_key = unseal_root_key_for_epoch(&idx, idx.key_epoch)?;
    let discovery_key = derive_lan_discovery_key(&root_key, idx.space_id, idx.key_epoch)
        .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;
    let device_keypair = unseal_device_keypair(&idx)?;
    let manifest_revoked: BTreeSet<DeviceId> = idx
        .manifest
        .revoked_devices
        .iter()
        .map(|r| r.device_id)
        .collect();
    let hs_ctx = HandshakeContext {
        self_device_id: idx.device_id,
        space_id: idx.space_id,
        key_epoch: idx.key_epoch,
        root_key,
        discovery_key,
        device_keypair,
        paired_peers: peers_file.peers.clone(),
        manifest_device_registry: idx.manifest.device_registry.clone(),
        monotone_revoked: idx.monotone_revoked_devices.clone(),
        manifest_revoked,
        listen_port: ctx.lan_sync.current_listen_port(),
    };
    Ok((hs_ctx, peers_file))
}

/// 纯判断函数：检查是否满足自动同步触发条件（Rev.2 §5.5）。
pub(crate) fn should_trigger_auto_sync(
    enabled: bool,
    auto_sync: bool,
    global_paused: bool,
    app_locked: bool,
    last_attempt: Option<Instant>,
    backoff_ready: bool,
    now: Instant,
) -> bool {
    if !enabled || !auto_sync || global_paused || app_locked || !backoff_ready {
        return false;
    }
    match last_attempt {
        Some(prev) => now.saturating_duration_since(prev) >= AUTO_SYNC_PEER_COOLDOWN,
        None => true,
    }
}

/// 依据 `LanConfig` 启停 TCP 监听、UDP 发现与自动同步防抖任务（严禁跨网络 `.await` 持锁）。
pub(crate) async fn apply_listener_lifecycle(
    ctx: &LanSyncCtx,
    config: &LanConfig,
) -> Result<Vec<String>, LanSyncError> {
    let _lc = ctx.lan_sync.lan_lifecycle_lock.lock().await;
    // 先终止旧任务并重置状态。
    let old_tasks = {
        let _ = ctx.lan_sync.cancel_tx.send_replace(true);
        let mut tasks = ctx.lan_sync.tasks.lock().unwrap_or_else(|e| e.into_inner());
        (
            tasks.tcp_task.take(),
            tasks.udp_task.take(),
            tasks.auto_sync_task.take(),
        )
    };
    if let Some(h) = old_tasks.0 {
        h.abort();
    }
    if let Some(h) = old_tasks.1 {
        h.abort();
    }
    if let Some(h) = old_tasks.2 {
        h.abort();
    }
    {
        let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
        st.tcp_listening = false;
        st.udp_listening = false;
        st.listen_addrs.clear();
    }

    if !config.enabled || ctx.app_lock.is_locked() {
        return Ok(Vec::new());
    }
    config.validate()?;

    let bind_addr = if config.allow_loopback_test {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), config.listen_port)
    } else {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), config.listen_port)
    };
    let listener = TcpListener::bind(bind_addr).await.map_err(|e| {
        if e.kind() == io::ErrorKind::AddrInUse {
            LanSyncError::new(LanSyncErrorCode::LanPortInUse)
        } else {
            LanSyncError::new(LanSyncErrorCode::Io)
        }
    })?;
    let actual_port = listener
        .local_addr()
        .map(|a| a.port())
        .unwrap_or(config.listen_port);
    let listen_addrs = build_listen_addrs(actual_port, config.allow_loopback_test);
    let cancel_rx = ctx.lan_sync.reset_cancel_signals();

    // 启动受控 TCP 监听任务。
    let tcp_ctx = ctx.clone();
    let tcp_allow_lo = config.allow_loopback_test;
    let mut tcp_cancel = cancel_rx.clone();
    let tcp_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = tcp_cancel.changed() => {
                    if *tcp_cancel.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    let Ok((stream, peer_addr)) = accept_res else {
                        break;
                    };
                    if tcp_ctx.app_lock.is_locked()
                        || !is_allowed_lan_ip(peer_addr.ip(), tcp_allow_lo)
                    {
                        drop(stream);
                        continue;
                    }
                    let Some(guard) = tcp_ctx.lan_sync.inbound_limiter.try_acquire_pre_auth(peer_addr.ip()) else {
                        drop(stream);
                        continue;
                    };
                    let conn_ctx = tcp_ctx.clone();
                    let conn_cancel = tcp_cancel.clone();
                    tokio::spawn(async move {
                        handle_inbound_tcp(conn_ctx, stream, peer_addr, guard, conn_cancel).await;
                    });
                }
            }
        }
    });

    // 尽力启动受控 UDP 组播发现任务（若虚拟网卡/环境无可用私网接口则优雅降级，仍保留手动 IP:port TCP 同步）。
    let mut udp_listening = false;
    let udp_task = if let Some(bind_ip) = detect_local_lan_ipv4(config.allow_loopback_test) {
        if let Ok(udp) = bind_multicast_v4(bind_ip, config.listen_port, config.allow_loopback_test) {
            udp_listening = true;
            let udp_ctx = ctx.clone();
            let udp_allow_lo = config.allow_loopback_test;
            let udp_port = config.listen_port;
            let udp_cancel = cancel_rx.clone();
            Some(tokio::spawn(async move {
                run_udp_discovery_loop(
                    udp_ctx,
                    udp,
                    bind_ip,
                    udp_port,
                    actual_port,
                    udp_allow_lo,
                    udp_cancel,
                )
                .await;
            }))
        } else {
            None
        }
    } else {
        None
    };

    // 启动自动同步防抖工作协程（监听 10s 本地变更防抖与退避重试）。
    let auto_ctx = ctx.clone();
    let mut auto_cancel = cancel_rx;
    let auto_sync_task = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        loop {
            tokio::select! {
                _ = wait_cancelled(&mut auto_cancel) => break,
                _ = interval.tick() => {
                    if auto_ctx.app_lock.is_locked() {
                        break;
                    }
                    let should_fire = {
                        let mut st = auto_ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(deadline) = st.local_change_debounce_deadline
                            && Instant::now() >= deadline
                        {
                            st.local_change_debounce_deadline = None;
                            !st.discovery_cache.is_empty()
                        } else {
                            false
                        }
                    };
                    if should_fire {
                        trigger_auto_sync_if_eligible(&auto_ctx, None).await;
                    }
                }
            }
        }
    });

    {
        let mut tasks = ctx.lan_sync.tasks.lock().unwrap_or_else(|e| e.into_inner());
        // 尽力启动受控 IPv6 组播发现任务（若系统无可用 IPv6 接口则静默降级）。
        let udp_v6_task = if let Some(bind_ip6) = detect_local_lan_ipv6(config.allow_loopback_test) {
            if let Ok(udp6) =
                bind_multicast_v6(bind_ip6, 0, config.listen_port, config.allow_loopback_test)
            {
                udp_listening = true;
                let udp_ctx = ctx.clone();
                let udp_allow_lo = config.allow_loopback_test;
                let udp_port = config.listen_port;
                let udp_cancel = ctx.lan_sync.cancel_tx.subscribe();
                Some(tokio::spawn(async move {
                    run_udp_discovery_loop_v6(
                        udp_ctx,
                        udp6,
                        0,
                        udp_port,
                        actual_port,
                        udp_allow_lo,
                        udp_cancel,
                    )
                    .await;
                }))
            } else {
                None
            }
        } else {
            None
        };
        tasks.tcp_task = Some(tcp_task);
        tasks.udp_task = udp_task;
        tasks.udp_v6_task = udp_v6_task;
        tasks.auto_sync_task = Some(auto_sync_task);
    }
    {
        let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
        st.tcp_listening = true;
        st.udp_listening = udp_listening;
        st.actual_tcp_port = Some(actual_port);
        st.listen_addrs = listen_addrs.clone();
    }
    Ok(listen_addrs)
}

async fn run_udp_discovery_loop(
    ctx: LanSyncCtx,
    udp: tokio::net::UdpSocket,
    bind_ip: Ipv4Addr,
    discovery_port: u16,
    tcp_port: u16,
    allow_loopback_test: bool,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let target = SocketAddr::new(IpAddr::V4(MULTICAST_V4_ADDR), discovery_port);
    let mut rate_limiter = BeaconRateLimiter::new(Instant::now());
    let mut recv_buf = [0u8; BEACON_RECV_BUF_LEN];
    let mut burst_remaining: u8 = 3;
    let mut send_timer = tokio::time::interval(Duration::from_secs(1));

    loop {
        tokio::select! {
            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() {
                    break;
                }
            }
            _ = send_timer.tick() => {
                if ctx.app_lock.is_locked() {
                    break;
                }
                if let Ok(idx) = load_index_required(&sync_index_path(&ctx.data_dir))
                    && let Ok(rk) = unseal_root_key_for_epoch(&idx, idx.key_epoch)
                    && let Ok(dk) = derive_lan_discovery_key(&rk, idx.space_id, idx.key_epoch)
                    && validate_beacon_send_target(target, allow_loopback_test).is_ok()
                {
                    let now_ms = unix_now_ms();
                    let mut flags = BEACON_FLAG_SYNC_READY;
                    if ctx.lan_sync.is_pairing_open(now_ms) {
                        flags |= BEACON_FLAG_PAIRING_OPEN;
                    }
                    let win = beacon_window_id(unix_now_secs());
                    if let Ok(beacon) = encode_beacon(&dk, idx.device_id, flags, tcp_port, win, allow_loopback_test) {
                        let _ = udp.send_to(&beacon, target).await;
                    }
                }
                if burst_remaining > 0 {
                    burst_remaining -= 1;
                    if burst_remaining == 0 {
                        let jitter = random_bytes::<1>().map(|b| (b[0] % 5) as i64 - 2).unwrap_or(0);
                        let secs = (BEACON_STEADY_INTERVAL_SECS as i64 + jitter)
                            .max(BEACON_STEADY_INTERVAL_SECS as i64 - BEACON_STEADY_JITTER_SECS as i64)
                            as u64;
                        send_timer = tokio::time::interval(Duration::from_secs(secs));
                        send_timer.tick().await;
                    }
                }
            }
            recv_res = udp.recv_from(&mut recv_buf) => {
                let Ok((len, src)) = recv_res else {
                    break;
                };
                if ctx.app_lock.is_locked() {
                    break;
                }
                if !is_allowed_lan_ip(src.ip(), allow_loopback_test) {
                    continue;
                }
                if !rate_limiter.allow(src.ip(), Instant::now()) {
                    continue;
                }
                let Ok(idx) = load_index_required(&sync_index_path(&ctx.data_dir)) else {
                    continue;
                };
                let Ok(rk) = unseal_root_key_for_epoch(&idx, idx.key_epoch) else {
                    continue;
                };
                let Ok(dk) = derive_lan_discovery_key(&rk, idx.space_id, idx.key_epoch) else {
                    continue;
                };
                let Ok(Some(beacon)) = decode_and_verify_beacon(
                    &recv_buf[..len],
                    &dk,
                    idx.device_id,
                    unix_now_secs(),
                    allow_loopback_test,
                ) else {
                    continue;
                };
                let became_online = {
                    let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
                    st.discovery_cache.upsert(
                        src.ip(),
                        beacon.tcp_port,
                        beacon.peer_hint,
                        beacon.flags,
                        unix_now_ms(),
                    )
                };
                if became_online {
                    let trigger_ctx = ctx.clone();
                    let peer_addr = SocketAddr::new(src.ip(), beacon.tcp_port);
                    tokio::spawn(async move {
                        trigger_auto_sync_if_eligible(&trigger_ctx, Some(peer_addr)).await;
                    });
                }
            }
        }
    }

    leave_multicast_v4(&udp, bind_ip);
    drop(udp);
}

async fn run_udp_discovery_loop_v6(
    ctx: LanSyncCtx,
    udp: tokio::net::UdpSocket,
    iface_index: u32,
    discovery_port: u16,
    tcp_port: u16,
    allow_loopback_test: bool,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let target = SocketAddr::new(IpAddr::V6(MULTICAST_V6_ADDR), discovery_port);
    let mut rate_limiter = BeaconRateLimiter::new(Instant::now());
    let mut recv_buf = [0u8; BEACON_RECV_BUF_LEN];
    let mut send_timer = tokio::time::interval(Duration::from_secs(BEACON_STEADY_INTERVAL_SECS));

    loop {
        tokio::select! {
            _ = wait_cancelled(&mut cancel_rx) => break,
            _ = send_timer.tick() => {
                if ctx.app_lock.is_locked() {
                    break;
                }
                if let Ok(idx) = load_index_required(&sync_index_path(&ctx.data_dir))
                    && let Ok(rk) = unseal_root_key_for_epoch(&idx, idx.key_epoch)
                    && let Ok(dk) = derive_lan_discovery_key(&rk, idx.space_id, idx.key_epoch)
                    && validate_beacon_send_target(target, allow_loopback_test).is_ok()
                {
                    let now_ms = unix_now_ms();
                    let mut flags = BEACON_FLAG_SYNC_READY;
                    if ctx.lan_sync.is_pairing_open(now_ms) {
                        flags |= BEACON_FLAG_PAIRING_OPEN;
                    }
                    let win = beacon_window_id(unix_now_secs());
                    if let Ok(beacon) = encode_beacon(&dk, idx.device_id, flags, tcp_port, win, allow_loopback_test) {
                        let _ = udp.send_to(&beacon, target).await;
                    }
                }
            }
            recv_res = udp.recv_from(&mut recv_buf) => {
                let Ok((len, src)) = recv_res else {
                    break;
                };
                if ctx.app_lock.is_locked() || !is_allowed_lan_ip(src.ip(), allow_loopback_test) {
                    continue;
                }
                if !rate_limiter.allow(src.ip(), Instant::now()) {
                    continue;
                }
                let Ok(idx) = load_index_required(&sync_index_path(&ctx.data_dir)) else {
                    continue;
                };
                let Ok(rk) = unseal_root_key_for_epoch(&idx, idx.key_epoch) else {
                    continue;
                };
                let Ok(dk) = derive_lan_discovery_key(&rk, idx.space_id, idx.key_epoch) else {
                    continue;
                };
                let Ok(Some(beacon)) = decode_and_verify_beacon(
                    &recv_buf[..len],
                    &dk,
                    idx.device_id,
                    unix_now_secs(),
                    allow_loopback_test,
                ) else {
                    continue;
                };
                let became_online = {
                    let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
                    st.discovery_cache.upsert(
                        src.ip(),
                        beacon.tcp_port,
                        beacon.peer_hint,
                        beacon.flags,
                        unix_now_ms(),
                    )
                };
                if became_online {
                    let trigger_ctx = ctx.clone();
                    let peer_addr = SocketAddr::new(src.ip(), beacon.tcp_port);
                    tokio::spawn(async move {
                        trigger_auto_sync_if_eligible(&trigger_ctx, Some(peer_addr)).await;
                    });
                }
            }
        }
    }

    leave_multicast_v6(&udp, iface_index);
    drop(udp);
}

async fn trigger_auto_sync_if_eligible(ctx: &LanSyncCtx, discovered_addr: Option<SocketAddr>) {
    if ctx.app_lock.is_locked() || ctx.is_global_paused() {
        return;
    }
    let Ok(Some(peers_file)) = LanPeersFile::load_strict(&ctx.lan_peers_path()) else {
        return;
    };
    if !peers_file.config.enabled || !peers_file.config.auto_sync {
        return;
    }
    let now = Instant::now();

    if let Some(addr) = discovered_addr {
        if !is_allowed_lan_ip(addr.ip(), peers_file.config.allow_loopback_test) {
            return;
        }
        let addr_str = addr.to_string();
        let matched_peer = peers_file
            .peers
            .iter()
            .find(|p| !p.revoked && p.last_known_addr.as_deref() == Some(addr_str.as_str()))
            .map(|p| p.device_id);
        if let Some(pid) = matched_peer {
            let eligible = {
                let st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
                let last = st.last_auto_sync_by_peer.get(&pid).copied();
                let backoff_ok = st
                    .backoff_by_peer
                    .get(&pid)
                    .is_none_or(|b| b.can_retry(now));
                should_trigger_auto_sync(
                    peers_file.config.enabled,
                    peers_file.config.auto_sync,
                    false,
                    ctx.app_lock.is_locked(),
                    last,
                    backoff_ok,
                    now,
                )
            };
            if eligible {
                {
                    let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
                    st.last_auto_sync_by_peer.insert(pid, now);
                }
                update_auto_sync_backoff(
                    ctx,
                    pid,
                    run_outbound_sync_to_peer(
                        ctx,
                        pid,
                        addr,
                        peers_file.config.allow_loopback_test,
                        true,
                    )
                    .await,
                    now,
                );
            }
        } else {
            let _ = run_outbound_sync_to_unknown_addr(
                ctx,
                addr,
                peers_file.config.allow_loopback_test,
                true,
            )
            .await;
        }
        return;
    }

    for peer in peers_file.peers {
        if peer.revoked {
            continue;
        }
        let Some(addr) = peer
            .last_known_addr
            .as_deref()
            .and_then(|s| s.parse::<SocketAddr>().ok())
        else {
            continue;
        };
        if !is_allowed_lan_ip(addr.ip(), peers_file.config.allow_loopback_test) {
            continue;
        }
        let eligible = {
            let st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
            let last = st.last_auto_sync_by_peer.get(&peer.device_id).copied();
            let backoff_ok = st
                .backoff_by_peer
                .get(&peer.device_id)
                .is_none_or(|b| b.can_retry(now));
            should_trigger_auto_sync(
                peers_file.config.enabled,
                peers_file.config.auto_sync,
                false,
                ctx.app_lock.is_locked(),
                last,
                backoff_ok,
                now,
            )
        };
        if !eligible {
            continue;
        }
        {
            let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
            st.last_auto_sync_by_peer.insert(peer.device_id, now);
        }
        update_auto_sync_backoff(
            ctx,
            peer.device_id,
            run_outbound_sync_to_peer(
                ctx,
                peer.device_id,
                addr,
                peers_file.config.allow_loopback_test,
                true,
            )
            .await,
            now,
        );
    }
}

fn update_auto_sync_backoff(
    ctx: &LanSyncCtx,
    peer_id: DeviceId,
    outcome: Result<LanSyncPeerResultDto, LanSyncError>,
    now: Instant,
) {
    match outcome {
        Ok(res) if res.status == LanSyncRunStatusDto::Success => {
            let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
            st.backoff_by_peer.remove(&peer_id);
        }
        Err(err) if err.code == LanSyncErrorCode::PeerBusy => {
            let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
            let entry = st
                .backoff_by_peer
                .entry(peer_id)
                .or_insert_with(|| RetryBackoff::new_failure(now));
            entry.record_glare_backoff(now);
        }
        _ => {
            let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
            let entry = st
                .backoff_by_peer
                .entry(peer_id)
                .or_insert_with(|| RetryBackoff::new_failure(now));
            entry.record_failure(now);
        }
    }
}

async fn handle_inbound_tcp(
    ctx: LanSyncCtx,
    mut stream: TcpStream,
    peer_addr: SocketAddr,
    mut guard: tk_core::sync::lan::transport::InboundGuard,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let _ = stream.set_nodelay(true);
    let hello_res = tokio::select! {
        _ = cancel_rx.changed() => return,
        r = read_initial_hello_frame(&mut stream) => r,
    };
    let Ok((mode, frame)) = hello_res else {
        return;
    };

    match mode {
        HELLO_MODE_PAIR => {
            if !ctx
                .lan_sync
                .inbound_limiter
                .try_promote(&mut guard, InboundSlotKind::Pair)
            {
                return;
            }
            handle_inbound_pairing(ctx, stream, &frame, peer_addr, cancel_rx).await;
        }
        HELLO_MODE_SYNC => {
            if !ctx
                .lan_sync
                .inbound_limiter
                .try_promote(&mut guard, InboundSlotKind::Sync)
            {
                return;
            }
            handle_inbound_sync(ctx, stream, &frame, peer_addr, cancel_rx).await;
        }
        _ => {}
    }
}

async fn handle_inbound_pairing(
    ctx: LanSyncCtx,
    mut stream: TcpStream,
    p1_bytes: &[u8],
    peer_addr: SocketAddr,
    mut cancel_rx: watch::Receiver<bool>,
) {
    if ctx.app_lock.is_locked() {
        return;
    }
    let _pair_op = ctx.lan_sync.pairing_op_lock.lock().await;
    let (identity, _peers_file) = match build_pairing_identity(&ctx) {
        Ok(v) => v,
        Err(err) => {
            ctx.lan_sync
                .set_last_error(Some(err.code.as_str().to_string()));
            return;
        }
    };
    let (mut session, mut pairing_cancel_rx) = {
        let mut sec = ctx.lan_sync.secrets.lock().unwrap_or_else(|e| e.into_inner());
        // [Minor 1] 在 secrets 锁内侧复核锁屏态，与 start/join 对齐。
        if ctx.app_lock.is_locked() {
            if let Some(mut s) = sec.initiator_session.take() {
                s.destroy();
            }
            return;
        }
        let Some(s) = sec.initiator_session.take() else {
            return;
        };
        (s, ctx.lan_sync.pairing_cancel_tx.subscribe())
    };
    let now_ms = unix_now_ms();
    if session.ensure_usable(now_ms).is_err() {
        session.destroy();
        return;
    }
    if *pairing_cancel_rx.borrow() || *cancel_rx.borrow() || ctx.app_lock.is_locked() {
        session.destroy();
        return;
    }

    // [BUG-1] 入站配对严禁传入 TCP 临时源端口；pairing.rs 仅从 AEAD 隧道 p4.listen_port 解析。
    let outcome = tokio::select! {
        _ = cancel_rx.changed() => {
            session.destroy();
            return;
        }
        _ = pairing_cancel_rx.changed() => {
            if *pairing_cancel_rx.borrow() {
                session.destroy();
                return;
            }
            return;
        }
        res = initiator_accept_p1_to_p5(
            &mut stream,
            p1_bytes,
            peer_addr.ip(),
            &mut session,
            &identity,
            None,
        ) => res,
    };

    match outcome {
        Ok(pending) => {
            let sid = session.session_id();
            session.destroy();
            if *cancel_rx.borrow() || *pairing_cancel_rx.borrow() || ctx.app_lock.is_locked() {
                return;
            }
            let sas_code = pending.sas.formatted_code();
            let sas_words = pending.sas.words.clone();
            let peer_display_name = pending.peer_entry.display_name.clone();
            let peer_device_id = pending.peer_entry.device_id;
            let mut sec = ctx.lan_sync.secrets.lock().unwrap_or_else(|e| e.into_inner());
            sec.pending_pairing = Some(PendingPairingSlot {
                session_id: sid,
                role: PairingRole::Initiator,
                pending,
                stream,
                sas_code,
                sas_words,
                peer_display_name,
                peer_device_id,
                expires_at_unix_ms: unix_now_ms().saturating_add(LAN_PAIR_CONFIRM_TTL_MS),
            });
            ctx.lan_sync.set_last_error(None);
        }
        Err(err) => {
            ctx.lan_sync
                .set_last_error(Some(err.as_code().to_string()));
            if session.is_destroyed()
                || unix_now_ms() >= session.expires_at_unix_ms()
                || *cancel_rx.borrow()
                || *pairing_cancel_rx.borrow()
                || ctx.app_lock.is_locked()
            {
                session.destroy();
            } else {
                let mut sec = ctx.lan_sync.secrets.lock().unwrap_or_else(|e| e.into_inner());
                if sec.initiator_session.is_none() && sec.pending_pairing.is_none() {
                    sec.initiator_session = Some(session);
                } else {
                    session.destroy();
                }
            }
        }
    }
}

async fn handle_inbound_sync(
    ctx: LanSyncCtx,
    mut stream: TcpStream,
    client_hello: &[u8],
    peer_addr: SocketAddr,
    cancel_rx: watch::Receiver<bool>,
) {
    if ctx.app_lock.is_locked() {
        return;
    }
    let Ok((hs_ctx, peers_file)) = build_handshake_context(&ctx) else {
        return;
    };
    let allow_lo = peers_file.config.allow_loopback_test;
    let self_id = hs_ctx.self_device_id;
    let mut run_guard_slot: Option<LanSyncRunGuard> = None;
    let mut glare_yielded = false;

    let session_res = server_handshake_sync(
        &mut stream,
        client_hello,
        &hs_ctx,
        unix_now_secs(),
        |peer_id| {
            if ctx.app_lock.is_locked() {
                return Some(CloseReason::AppLocked);
            }
            if ctx.lan_sync.has_outbound_session(peer_id) {
                if glare_should_keep_outbound(self_id, peer_id) {
                    return Some(CloseReason::Busy);
                }
                let _ = ctx
                    .lan_sync
                    .disconnect_peer_sessions(peer_id, CloseReason::Busy);
                glare_yielded = true;
                return None;
            }
            match try_acquire_run_nonblocking(
                &ctx.sync_run_in_flight,
                &ctx.sync_run_abort,
                &ctx.sync_kdf_in_flight,
                &ctx.lan_sync.sync_run_notify,
            ) {
                Some(guard) => {
                    run_guard_slot = Some(guard);
                    None
                }
                None => Some(CloseReason::Busy),
            }
        },
    )
    .await;

    let Ok(mut session) = session_res else {
        return;
    };
    if run_guard_slot.is_none() && glare_yielded {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            if ctx.app_lock.is_locked() {
                let _ = session
                    .cipher
                    .send_close(&mut stream, CloseReason::AppLocked)
                    .await;
                return;
            }
            // [Minor 2] 在 try_acquire 前构造 notified()，消除理论 lost-wakeup。
            let notified = ctx.lan_sync.sync_run_notify.notified();
            tokio::pin!(notified);
            if let Some(guard) = try_acquire_run_nonblocking(
                &ctx.sync_run_in_flight,
                &ctx.sync_run_abort,
                &ctx.sync_kdf_in_flight,
                &ctx.lan_sync.sync_run_notify,
            ) {
                run_guard_slot = Some(guard);
                break;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                let _ = session
                    .cipher
                    .send_close(&mut stream, CloseReason::Busy)
                    .await;
                return;
            }
            let _ = timeout(remaining, notified).await;
        }
    }
    let Some(_run_guard) = run_guard_slot else {
        let _ = session
            .cipher
            .send_close(&mut stream, CloseReason::Busy)
            .await;
        return;
    };

    let peer_id = session.peer_device_id;
    // [BUG-1] 入站同步仅当对端在 AEAD 握手内声明合法 listen_port 时才更新 last_known_addr，
    // 严禁用入站 TCP 临时源端口覆写！
    let advertised_peer_addr = session
        .peer_listen_port
        .filter(|p| is_valid_lan_port(*p, allow_lo))
        .map(|p| SocketAddr::new(peer_addr.ip(), p));
    let peer_cancel_rx = ctx
        .lan_sync
        .register_active_session(peer_id, ActiveSessionDirection::Inbound);
    let _ = execute_lan_sync_session(
        &ctx,
        stream,
        session,
        false,
        false,
        advertised_peer_addr,
        cancel_rx,
        peer_cancel_rx,
    )
    .await;
    ctx.lan_sync
        .unregister_active_session(peer_id, ActiveSessionDirection::Inbound);
}

// —— Phase A / B / C 局域网同步核心引擎 ——

#[derive(Clone, Debug, PartialEq, Eq)]
struct LanEpochSnapshot {
    space_id: Uuid,
    device_id: DeviceId,
    key_epoch: u64,
    credential_sync_enabled: bool,
    replica_config_epoch: u64,
    lan_config_epoch: u64,
    vault_session_gen: Option<u64>,
}

type LocalPlaintextEntry = (
    RecordKind,
    String,
    Revision,
    [u8; 32],
    bool,
    i64,
    Zeroizing<Vec<u8>>,
);

struct LanPhaseASnapshot {
    epoch: LanEpochSnapshot,
    root_key: Zeroizing<[u8; KEY_LEN]>,
    space_manifest: SpaceManifest,
    space_manifest_bytes: Vec<u8>,
    device_manifest_bytes: Vec<u8>,
    self_manifest_seq: u64,
    self_vault_locked: bool,
    local_refs_by_path: HashMap<String, DeviceRecordRef>,
    local_plaintexts_by_path: HashMap<String, LocalPlaintextEntry>,
    peer_last_seq: Option<u64>,
    peer_last_hash: Option<[u8; 32]>,
    peer_pubkey: [u8; 32],
    monotone_revoked: BTreeSet<DeviceId>,
    local_idx_records: BTreeMap<RecordId, LocalRecordMeta>,
    local_live_hashes: BTreeMap<RecordId, ([u8; 32], bool)>,
    advertised_pushes: Vec<(RecordId, RecordKind, Revision, [u8; 32], bool)>,
}

struct LanWireExchangeResult {
    merged_manifest: SpaceManifest,
    peer_device_manifest_seq: u64,
    peer_device_manifest_hash: [u8; 32],
    pulled: Vec<(DeviceRecordRef, Zeroizing<Vec<u8>>)>,
    served_record_ids: BTreeSet<RecordId>,
    pushed_count: usize,
    missing_or_corrupt_count: usize,
    failed_count: usize,
    vault_locked_skipped_credentials: bool,
    peer_vault_locked: bool,
    clean_close: bool,
}

async fn run_outbound_sync_to_unknown_addr(
    ctx: &LanSyncCtx,
    target_addr: SocketAddr,
    allow_loopback_test: bool,
    is_auto_sync: bool,
) -> Result<LanSyncPeerResultDto, LanSyncError> {
    ctx.ensure_unlocked()?;
    let Some(_run_guard) = try_acquire_run_nonblocking(
        &ctx.sync_run_in_flight,
        &ctx.sync_run_abort,
        &ctx.sync_kdf_in_flight,
        &ctx.lan_sync.sync_run_notify,
    ) else {
        return Err(LanSyncError::new(LanSyncErrorCode::Busy));
    };
    let (hs_ctx, _peers_file) = build_handshake_context(ctx)?;
    if !is_allowed_lan_ip(target_addr.ip(), allow_loopback_test)
        || !is_valid_lan_port(target_addr.port(), allow_loopback_test)
    {
        return Err(LanSyncError::new(LanSyncErrorCode::InvalidInput));
    }
    let mut cancel_rx = ctx.lan_sync.cancel_tx.subscribe();
    let mut stream = tokio::select! {
        _ = wait_cancelled(&mut cancel_rx) => {
            return Err(LanSyncError::app_locked());
        }
        r = timeout(LAN_CONNECT_TIMEOUT, TcpStream::connect(target_addr)) => {
            r.map_err(|_| LanSyncError::new(LanSyncErrorCode::LanUnreachable))?
                .map_err(|_| LanSyncError::new(LanSyncErrorCode::LanUnreachable))?
        }
    };
    let _ = stream.set_nodelay(true);
    let session = client_handshake_sync(&mut stream, &hs_ctx, unix_now_secs()).await?;
    let peer_id = session.peer_device_id;
    let peer_cancel_rx = ctx
        .lan_sync
        .register_active_session(peer_id, ActiveSessionDirection::Outbound);
    let res = execute_lan_sync_session(
        ctx,
        stream,
        session,
        true,
        is_auto_sync,
        Some(target_addr),
        cancel_rx,
        peer_cancel_rx,
    )
    .await;
    ctx.lan_sync
        .unregister_active_session(peer_id, ActiveSessionDirection::Outbound);
    res
}

async fn run_outbound_sync_to_peer(
    ctx: &LanSyncCtx,
    peer_device_id: DeviceId,
    target_addr: SocketAddr,
    allow_loopback_test: bool,
    is_auto_sync: bool,
) -> Result<LanSyncPeerResultDto, LanSyncError> {
    ctx.ensure_unlocked()?;
    let Some(_run_guard) = try_acquire_run_nonblocking(
        &ctx.sync_run_in_flight,
        &ctx.sync_run_abort,
        &ctx.sync_kdf_in_flight,
        &ctx.lan_sync.sync_run_notify,
    ) else {
        return Err(LanSyncError::new(LanSyncErrorCode::Busy));
    };

    let (hs_ctx, _peers_file) = build_handshake_context(ctx)?;
    if !is_allowed_lan_ip(target_addr.ip(), allow_loopback_test)
        || !is_valid_lan_port(target_addr.port(), allow_loopback_test)
    {
        return Err(LanSyncError::new(LanSyncErrorCode::InvalidInput));
    }

    let mut peer_cancel_rx = ctx
        .lan_sync
        .register_active_session(peer_device_id, ActiveSessionDirection::Outbound);
    let mut cancel_rx = ctx.lan_sync.cancel_tx.subscribe();

    let connect_res = tokio::select! {
        _ = wait_cancelled(&mut cancel_rx) => {
            ctx.lan_sync.unregister_active_session(peer_device_id, ActiveSessionDirection::Outbound);
            return Err(LanSyncError::app_locked());
        }
        _ = peer_cancel_rx.changed() => {
            ctx.lan_sync.unregister_active_session(peer_device_id, ActiveSessionDirection::Outbound);
            return Err(LanSyncError::new(LanSyncErrorCode::PeerBusy));
        }
        r = timeout(LAN_CONNECT_TIMEOUT, TcpStream::connect(target_addr)) => r,
    };
    let mut stream = match connect_res {
        Ok(Ok(s)) => s,
        _ => {
            ctx.lan_sync
                .unregister_active_session(peer_device_id, ActiveSessionDirection::Outbound);
            return Err(LanSyncError::new(LanSyncErrorCode::LanUnreachable));
        }
    };
    let _ = stream.set_nodelay(true);

    let session = match client_handshake_sync(&mut stream, &hs_ctx, unix_now_secs()).await {
        Ok(s) => s,
        Err(err) => {
            ctx.lan_sync
                .unregister_active_session(peer_device_id, ActiveSessionDirection::Outbound);
            if matches!(err, TransportError::RemoteClosed(CloseReason::Busy))
                && !glare_should_keep_outbound(hs_ctx.self_device_id, peer_device_id)
            {
                let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
                let entry = st
                    .backoff_by_peer
                    .entry(peer_device_id)
                    .or_insert_with(|| RetryBackoff::new_failure(Instant::now()));
                entry.record_glare_backoff(Instant::now());
            }
            return Err(err.into());
        }
    };
    if session.peer_device_id != peer_device_id {
        ctx.lan_sync
            .unregister_active_session(peer_device_id, ActiveSessionDirection::Outbound);
        let mut cipher = session.cipher;
        let _ = cipher
            .send_close(&mut stream, CloseReason::ProtocolError)
            .await;
        return Err(LanSyncError::new(LanSyncErrorCode::PubkeyMismatch));
    }

    let res = execute_lan_sync_session(
        ctx,
        stream,
        session,
        true,
        is_auto_sync,
        Some(target_addr),
        cancel_rx,
        peer_cancel_rx,
    )
    .await;
    ctx.lan_sync
        .unregister_active_session(peer_device_id, ActiveSessionDirection::Outbound);
    res
}

#[allow(clippy::too_many_arguments)]
async fn execute_lan_sync_session(
    ctx: &LanSyncCtx,
    mut stream: TcpStream,
    mut session: AuthenticatedSession,
    is_client: bool,
    is_auto_sync: bool,
    peer_addr: Option<SocketAddr>,
    mut cancel_rx: watch::Receiver<bool>,
    mut peer_cancel_rx: watch::Receiver<Option<CloseReason>>,
) -> Result<LanSyncPeerResultDto, LanSyncError> {
    let peer_id = session.peer_device_id;

    let phase_a = match capture_lan_phase_a(ctx, peer_id, session.peer_pubkey).await {
        Ok(snap) => snap,
        Err(err) => {
            let reason = if err.code == LanSyncErrorCode::AppLocked {
                CloseReason::AppLocked
            } else {
                CloseReason::Internal
            };
            let _ = session.cipher.send_close(&mut stream, reason).await;
            return Err(err);
        }
    };

    let wire_res = run_lan_wire_exchange(
        ctx,
        &mut stream,
        &mut session.cipher,
        is_client,
        is_auto_sync,
        peer_id,
        &phase_a,
        &mut cancel_rx,
        &mut peer_cancel_rx,
    )
    .await;
    let wire = match wire_res {
        Ok(w) => w,
        Err(err) => {
            let update_addr = !matches!(
                err.code,
                LanSyncErrorCode::PubkeyMismatch
                    | LanSyncErrorCode::SelfPairingForbidden
                    | LanSyncErrorCode::SpaceMismatch
                    | LanSyncErrorCode::PeerRevoked
            );
            record_lan_peer_sync_result(
                ctx,
                peer_id,
                peer_addr,
                update_addr,
                Some(err.code.as_str()),
            )
            .await;
            return Err(err);
        }
    };

    let result = commit_lan_phase_c(ctx, peer_id, peer_addr, &phase_a, wire).await;
    if let Err(ref err) = result {
        record_lan_peer_sync_result(ctx, peer_id, peer_addr, false, Some(err.code.as_str())).await;
    }
    result
}

async fn capture_lan_phase_a(
    ctx: &LanSyncCtx,
    peer_id: DeviceId,
    peer_pubkey: [u8; 32],
) -> Result<LanPhaseASnapshot, LanSyncError> {
    let _sync_guard = ctx.sync_lock.lock().await;
    let _peers_guard = ctx.lan_sync.peers_file_lock.lock().await;
    let _settings_guard = ctx.settings_lock.lock().await;
    let _th_guard = ctx.transfer_history_lock.lock().await;
    let _ch_guard = ctx.command_history_lock.lock().await;
    ctx.ensure_unlocked()?;

    let _gate = ctx
        .credential_reference_gate
        .read()
        .expect("credential reference gate poisoned");
    let (vault_store_opt, vault_tok) = {
        let slot = ctx.vault.lock().expect("vault slot poisoned");
        match &*slot {
            VaultSlot::Unlocked { store, .. } => (
                Some(Arc::clone(store)),
                Some(ctx.vault_session_gen.load(Ordering::Acquire)),
            ),
            VaultSlot::Missing | VaultSlot::Locked => (None, None),
        }
    };

    let rep_path = sync_replicas_path(&ctx.data_dir);
    let idx_path = sync_index_path(&ctx.data_dir);
    let store = SyncReplicasStore::load_or_default_strict(&rep_path)?;
    let peers_file = LanPeersFile::load_strict(&ctx.lan_peers_path())?.unwrap_or_default();
    let mut idx = load_index_required(&idx_path)?;

    let self_vault_locked = idx.manifest.credential_sync_enabled && vault_store_opt.is_none();
    let include_creds = idx.manifest.credential_sync_enabled && vault_store_opt.is_some();
    let live_snap = collect_live_records_snapshot_parts(
        &ctx.data_dir,
        &ctx.bookmarks,
        &ctx.groups,
        vault_store_opt.as_deref(),
        include_creds,
    )?;

    let diff_index_records: BTreeMap<RecordId, LocalRecordMeta> = idx
        .records
        .iter()
        .filter(|(_, meta)| match meta.kind {
            RecordKind::Credential => include_creds,
            RecordKind::CommandEvent => live_snap.command_sync_active,
            RecordKind::ConnectionEvent => false,
            _ => true,
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let diff_plan = engine::compute_full_diff(&live_snap.records, &diff_index_records);

    let is_joining_device = idx.records.is_empty() && idx.manifest.device_registry.len() > 1;
    let should_hold_back_setting = |rec: &engine::LocalLiveRecord| -> bool {
        if rec.kind != RecordKind::Setting || idx.records.contains_key(&rec.id) {
            return false;
        }
        let Some(key) = rec.id.strip_prefix("setting:") else {
            return false;
        };
        let has_ts = live_snap.settings_field_updated_at.contains_key(key);
        let is_default = is_setting_default(&live_snap.settings_values, key);
        (!has_ts && is_default) || (is_joining_device && !has_ts)
    };

    let root_key = unseal_root_key_for_epoch(&idx, idx.key_epoch)?;
    let device_kp = unseal_device_keypair(&idx)?;

    let mut next_counter = idx.lamport_clock;
    let now_ms = now_unix_ms_i64();
    let mut refs = Vec::new();
    let mut local_refs_by_path = HashMap::new();
    let mut local_plaintexts_by_path = HashMap::new();
    let mut advertised_pushes = Vec::new();
    let mut live_by_id: HashMap<RecordId, &engine::LocalLiveRecord> = HashMap::new();
    let mut local_live_hashes: BTreeMap<RecordId, ([u8; 32], bool)> = BTreeMap::new();

    for rec in &live_snap.records {
        live_by_id.insert(rec.id.clone(), rec);
        local_live_hashes.insert(rec.id.clone(), (rec.content_hash, false));
    }

    // 1. 需要新建或更新的本地记录。
    for rec in diff_plan.to_upsert {
        if should_hold_back_setting(&rec) {
            continue;
        }
        next_counter = next_counter.saturating_add(1);
        let rev = Revision {
            counter: next_counter,
            device_id: idx.device_id,
        };
        let rel_path = engine::record_object_rel_path(rec.kind, &rec.id, rev, &rec.content_hash)
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;
        let dref = DeviceRecordRef {
            id: rec.id.clone(),
            kind: rec.kind,
            revision: rev,
            content_hash: rec.content_hash,
            deleted: false,
            updated_at_unix_ms: rec.updated_at_unix_ms,
            key_epoch: idx.key_epoch,
            object_rel_path: rel_path.clone(),
        };
        validate_device_record_ref(&dref)
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;
        advertised_pushes.push((rec.id.clone(), rec.kind, rev, rec.content_hash, false));
        local_plaintexts_by_path.insert(
            rel_path.clone(),
            (
                rec.kind,
                rec.id.clone(),
                rev,
                rec.content_hash,
                false,
                rec.updated_at_unix_ms,
                rec.plaintext,
            ),
        );
        local_refs_by_path.insert(rel_path, dref.clone());
        refs.push(dref);
    }

    // 2. 已未变化的索引记录（供新配对或落后对端拉取）。
    for (id, meta) in &diff_index_records {
        if advertised_pushes.iter().any(|(pid, _, _, _, _)| pid == id) {
            continue;
        }
        let Ok(rel_path) =
            engine::record_object_rel_path(meta.kind, id, meta.revision, &meta.content_hash)
        else {
            continue;
        };
        let dref = DeviceRecordRef {
            id: id.clone(),
            kind: meta.kind,
            revision: meta.revision,
            content_hash: meta.content_hash,
            deleted: meta.deleted,
            updated_at_unix_ms: now_ms,
            key_epoch: idx.key_epoch,
            object_rel_path: rel_path.clone(),
        };
        if validate_device_record_ref(&dref).is_err() {
            continue;
        }
        let plain = if meta.deleted {
            Zeroizing::new(Vec::new())
        } else if let Some(live) = live_by_id.get(id) {
            if live.content_hash != meta.content_hash {
                continue;
            }
            live.plaintext.clone()
        } else {
            continue;
        };
        local_plaintexts_by_path.insert(
            rel_path.clone(),
            (
                meta.kind,
                id.clone(),
                meta.revision,
                meta.content_hash,
                meta.deleted,
                now_ms,
                plain,
            ),
        );
        local_refs_by_path.insert(rel_path, dref.clone());
        refs.push(dref);
    }

    // 3. 已删除的墓碑记录。
    for (id, kind) in diff_plan.to_tombstone {
        if kind == RecordKind::Setting {
            continue;
        }
        next_counter = next_counter.saturating_add(1);
        let rev = Revision {
            counter: next_counter,
            device_id: idx.device_id,
        };
        let empty = Zeroizing::new(Vec::new());
        let hash = compute_content_hash(&empty);
        let rel_path = engine::record_object_rel_path(kind, &id, rev, &hash)
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;
        let dref = DeviceRecordRef {
            id: id.clone(),
            kind,
            revision: rev,
            content_hash: hash,
            deleted: true,
            updated_at_unix_ms: now_ms,
            key_epoch: idx.key_epoch,
            object_rel_path: rel_path.clone(),
        };
        advertised_pushes.push((id.clone(), kind, rev, hash, true));
        local_plaintexts_by_path.insert(rel_path.clone(), (kind, id, rev, hash, true, now_ms, empty));
        local_refs_by_path.insert(rel_path, dref.clone());
        refs.push(dref);
    }

    // 单调递增并持久化 self_manifest_seq（防止重启后 seq 回退触发对端 ManifestFork）。
    let replica_key = lan_peer_replica_key(peer_id);
    let rep_state = idx.replica_states.get(&replica_key);
    let next_seq = idx
        .self_manifest_seq
        .max(rep_state.map(|s| s.self_manifest_seq).unwrap_or(0))
        .saturating_add(1);
    idx.self_manifest_seq = next_seq;
    idx.lamport_clock = next_counter;
    idx.save_atomic(&idx_path)?;

    let peer_last_seq = rep_state.and_then(|s| s.device_manifest_seqs.get(&peer_id).copied());
    let peer_last_hash = rep_state.and_then(|s| s.device_manifest_hashes.get(&peer_id).copied());

    let space_manifest_bytes = encode_manifest_envelope(&idx.manifest, &root_key)?;
    let dev_body = DeviceManifestBody {
        updated_at_unix_ms: now_ms,
        device_display_name: idx.device_display_name.clone(),
        auto_replica_fingerprints: Vec::new(),
        delayed_replica_fingerprints: Vec::new(),
        records: refs,
    };
    let device_manifest_bytes = encode_device_manifest(
        &root_key,
        &device_kp,
        idx.space_id,
        idx.device_id,
        idx.key_epoch,
        next_seq,
        &dev_body,
    )
    .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;

    let epoch = LanEpochSnapshot {
        space_id: idx.space_id,
        device_id: idx.device_id,
        key_epoch: idx.key_epoch,
        credential_sync_enabled: idx.manifest.credential_sync_enabled,
        replica_config_epoch: ctx.effective_replica_epoch(
            store.replica_config_epoch,
            idx.replica_config_epoch,
        ),
        lan_config_epoch: ctx.effective_lan_epoch(peers_file.lan_config_epoch),
        vault_session_gen: vault_tok,
    };

    Ok(LanPhaseASnapshot {
        epoch,
        root_key,
        space_manifest: idx.manifest,
        space_manifest_bytes,
        device_manifest_bytes,
        self_manifest_seq: next_seq,
        self_vault_locked,
        local_refs_by_path,
        local_plaintexts_by_path,
        peer_last_seq,
        peer_last_hash,
        peer_pubkey,
        monotone_revoked: idx.monotone_revoked_devices,
        local_idx_records: idx.records,
        local_live_hashes,
        advertised_pushes,
    })
}

async fn recv_frame_with_cancel(
    ctx: &LanSyncCtx,
    stream: &mut TcpStream,
    cipher: &mut tk_core::sync::lan::transport::FramedCipher,
    is_auto_sync: bool,
    cancel_rx: &mut watch::Receiver<bool>,
    peer_cancel_rx: &mut watch::Receiver<Option<CloseReason>>,
) -> Result<(u8, Vec<u8>), LanSyncError> {
    if is_auto_sync && ctx.is_global_paused() {
        let _ = cipher.send_close(stream, CloseReason::Normal).await;
        return Err(LanSyncError::new(LanSyncErrorCode::Aborted));
    }
    tokio::select! {
        _ = wait_cancelled(cancel_rx) => {
            let _ = cipher.send_close(stream, CloseReason::AppLocked).await;
            Err(LanSyncError::app_locked())
        }
        _ = peer_cancel_rx.changed() => {
            let reason = peer_cancel_rx.borrow().unwrap_or(CloseReason::Revoked);
            let _ = cipher.send_close(stream, reason).await;
            let code = match reason {
                CloseReason::AppLocked => LanSyncErrorCode::AppLocked,
                CloseReason::Revoked => LanSyncErrorCode::PeerRevoked,
                CloseReason::Busy => LanSyncErrorCode::PeerBusy,
                _ => LanSyncErrorCode::Aborted,
            };
            Err(LanSyncError::new(code))
        }
        res = cipher.recv_frame_timeout(stream, LAN_FRAME_TIMEOUT) => {
            res.map_err(Into::into)
        }
    }
}

async fn serve_record_batches(
    ctx: &LanSyncCtx,
    stream: &mut TcpStream,
    cipher: &mut tk_core::sync::lan::transport::FramedCipher,
    is_auto_sync: bool,
    phase_a: &LanPhaseASnapshot,
    cancel_rx: &mut watch::Receiver<bool>,
    peer_cancel_rx: &mut watch::Receiver<Option<CloseReason>>,
) -> Result<(usize, BTreeSet<RecordId>), LanSyncError> {
    let mut served_count = 0usize;
    let mut served_record_ids = BTreeSet::new();
    let mut served_paths: HashSet<String> = HashSet::new();
    loop {
        if is_auto_sync && ctx.is_global_paused() {
            let _ = cipher.send_close(stream, CloseReason::Normal).await;
            return Err(LanSyncError::new(LanSyncErrorCode::Aborted));
        }
        let (msg_type, payload) = recv_frame_with_cancel(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        if msg_type == MSG_CLOSE {
            return Err(LanSyncError::new(LanSyncErrorCode::Aborted));
        }
        if msg_type != MSG_RECORD_BATCH_REQ {
            let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
            return Err(LanSyncError::new(LanSyncErrorCode::Network));
        }
        let req = decode_record_batch_req(&payload)
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Network))?;
        if req.paths.is_empty() {
            break;
        }
        let mut seen_in_batch: HashSet<String> = HashSet::new();
        for path in req.paths {
            // [M-4] 去重同一批次重复路径，杜绝虚增 pushed_count。
            if !seen_in_batch.insert(path.clone()) || !served_paths.insert(path.clone()) {
                continue;
            }
            // Task 1 M-4：校验请求的 rel_path 精确匹配本方已广播并验真的 DeviceRecordRef。
            let Some(dref) = phase_a.local_refs_by_path.get(&path) else {
                let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
                return Err(LanSyncError::new(LanSyncErrorCode::Network));
            };
            if validate_device_record_ref(dref).is_err() {
                let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
                return Err(LanSyncError::new(LanSyncErrorCode::Network));
            }
            if let Some((kind, id, rev, hash, deleted, updated_ms, plain)) =
                phase_a.local_plaintexts_by_path.get(&path)
            {
                let (sealed_ref, env_bytes) = seal_record_object(
                    &phase_a.root_key,
                    phase_a.epoch.space_id,
                    phase_a.epoch.key_epoch,
                    id,
                    *kind,
                    *rev,
                    *hash,
                    *deleted,
                    *updated_ms,
                    plain,
                )
                .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;
                if sealed_ref.object_rel_path != path {
                    let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
                    return Err(LanSyncError::new(LanSyncErrorCode::Network));
                }
                let frame = encode_record_object_resp(&path, &env_bytes)
                    .map_err(|_| LanSyncError::new(LanSyncErrorCode::PayloadTooLarge))?;
                cipher
                    .send_frame(stream, MSG_RECORD_OBJECT_RESP, &frame)
                    .await?;
                served_count += 1;
                // [C-1] 仅在 0x13 帧实际发送成功后登记 served_record_ids。
                served_record_ids.insert(id.clone());
            } else {
                let frame = encode_record_missing(&path)
                    .map_err(|_| LanSyncError::new(LanSyncErrorCode::Network))?;
                cipher.send_frame(stream, MSG_RECORD_MISSING, &frame).await?;
            }
        }
    }
    Ok((served_count, served_record_ids))
}

#[allow(clippy::too_many_arguments)]
async fn pull_record_batches(
    ctx: &LanSyncCtx,
    stream: &mut TcpStream,
    cipher: &mut tk_core::sync::lan::transport::FramedCipher,
    is_auto_sync: bool,
    space_id: Uuid,
    root_key: &[u8; KEY_LEN],
    wanted_refs: &[DeviceRecordRef],
    cancel_rx: &mut watch::Receiver<bool>,
    peer_cancel_rx: &mut watch::Receiver<Option<CloseReason>>,
) -> Result<(Vec<(DeviceRecordRef, Zeroizing<Vec<u8>>)>, usize), LanSyncError> {
    let mut pulled = Vec::new();
    let mut missing_or_corrupt = 0usize;

    for chunk in wanted_refs.chunks(MAX_RECORD_BATCH_SIZE) {
        if is_auto_sync && ctx.is_global_paused() {
            let _ = cipher.send_close(stream, CloseReason::Normal).await;
            return Err(LanSyncError::new(LanSyncErrorCode::Aborted));
        }
        let mut pending: HashMap<String, &DeviceRecordRef> = HashMap::with_capacity(chunk.len());
        let mut paths = Vec::with_capacity(chunk.len());
        for dref in chunk {
            validate_device_record_ref(dref)
                .map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?;
            if pending.insert(dref.object_rel_path.clone(), dref).is_none() {
                paths.push(dref.object_rel_path.clone());
            }
        }
        let req_bytes = encode_record_batch_req(&RecordBatchReq { paths })
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;
        cipher
            .send_frame(stream, MSG_RECORD_BATCH_REQ, &req_bytes)
            .await?;

        while !pending.is_empty() {
            let (msg_type, payload) = recv_frame_with_cancel(
                ctx,
                stream,
                cipher,
                is_auto_sync,
                cancel_rx,
                peer_cancel_rx,
            )
            .await?;
            match msg_type {
                MSG_RECORD_OBJECT_RESP => {
                    let resp = decode_record_object_resp(&payload)
                        .map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?;
                    let Some(dref) = pending.remove(&resp.rel_path) else {
                        let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
                        return Err(LanSyncError::new(LanSyncErrorCode::Network));
                    };
                    if dref.object_rel_path != resp.rel_path
                        || validate_device_record_ref(dref).is_err()
                    {
                        let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
                        return Err(LanSyncError::new(LanSyncErrorCode::Network));
                    }
                    match open_record_object(dref, &resp.envelope_bytes, space_id, root_key) {
                        Ok(plain) => pulled.push((dref.clone(), plain)),
                        Err(_) => missing_or_corrupt += 1,
                    }
                }
                MSG_RECORD_MISSING => {
                    let missing_path = decode_record_missing(&payload)
                        .map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?;
                    if pending.remove(&missing_path).is_none() {
                        let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
                        return Err(LanSyncError::new(LanSyncErrorCode::Network));
                    }
                    missing_or_corrupt += 1;
                }
                MSG_CLOSE => {
                    return Err(LanSyncError::new(LanSyncErrorCode::Aborted));
                }
                _ => {
                    let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
                    return Err(LanSyncError::new(LanSyncErrorCode::Network));
                }
            }
        }
    }

    let done_bytes = encode_record_batch_req(&RecordBatchReq { paths: Vec::new() })
        .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;
    cipher
        .send_frame(stream, MSG_RECORD_BATCH_REQ, &done_bytes)
        .await?;
    Ok((pulled, missing_or_corrupt))
}

#[allow(clippy::too_many_arguments)]
async fn run_lan_wire_exchange(
    ctx: &LanSyncCtx,
    stream: &mut TcpStream,
    cipher: &mut tk_core::sync::lan::transport::FramedCipher,
    is_client: bool,
    is_auto_sync: bool,
    expected_peer_device_id: DeviceId,
    phase_a: &LanPhaseASnapshot,
    cancel_rx: &mut watch::Receiver<bool>,
    peer_cancel_rx: &mut watch::Receiver<Option<CloseReason>>,
) -> Result<LanWireExchangeResult, LanSyncError> {
    // 1. 交换 0x10 SpaceManifest。
    let local_sm_frame = encode_space_manifest_frame(&phase_a.space_manifest_bytes)
        .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;
    let peer_sm_bytes = if is_client {
        cipher
            .send_frame(stream, MSG_SPACE_MANIFEST, &local_sm_frame)
            .await?;
        let (mt, pl) = recv_frame_with_cancel(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        if mt != MSG_SPACE_MANIFEST {
            return Err(LanSyncError::new(LanSyncErrorCode::Network));
        }
        decode_space_manifest_frame(&pl).map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?
    } else {
        let (mt, pl) = recv_frame_with_cancel(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        if mt != MSG_SPACE_MANIFEST {
            return Err(LanSyncError::new(LanSyncErrorCode::Network));
        }
        let b = decode_space_manifest_frame(&pl)
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?;
        cipher
            .send_frame(stream, MSG_SPACE_MANIFEST, &local_sm_frame)
            .await?;
        b
    };
    let peer_space_manifest = decode_manifest_envelope(&peer_sm_bytes, &phase_a.root_key)
        .map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?;
    let mut monotone = phase_a.monotone_revoked.clone();
    let merge_outcome = merge_space_manifests(
        &phase_a.space_manifest,
        &peer_space_manifest,
        &mut monotone,
        phase_a.epoch.key_epoch,
        Some(phase_a.epoch.credential_sync_enabled),
    )
    .map_err(|e| LanSyncError::from(SyncIpcError::from(e)))?;

    // 2. 交换 0x11 DeviceManifest（显式携带 vault_locked）。
    let local_dm_frame =
        encode_device_manifest_frame(phase_a.self_vault_locked, &phase_a.device_manifest_bytes)
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;
    let peer_dm_frame = if is_client {
        cipher
            .send_frame(stream, MSG_DEVICE_MANIFEST, &local_dm_frame)
            .await?;
        let (mt, pl) = recv_frame_with_cancel(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        if mt != MSG_DEVICE_MANIFEST {
            return Err(LanSyncError::new(LanSyncErrorCode::Network));
        }
        decode_device_manifest_frame(&pl)
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?
    } else {
        let (mt, pl) = recv_frame_with_cancel(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        if mt != MSG_DEVICE_MANIFEST {
            return Err(LanSyncError::new(LanSyncErrorCode::Network));
        }
        let f = decode_device_manifest_frame(&pl)
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?;
        cipher
            .send_frame(stream, MSG_DEVICE_MANIFEST, &local_dm_frame)
            .await?;
        f
    };

    let peer_device_id = {
        let hdr = tk_core::sync::crypto::parse_device_manifest_header(&peer_dm_frame.envelope_bytes)
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?;
        if hdr.device_id != expected_peer_device_id {
            let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
            return Err(LanSyncError::new(LanSyncErrorCode::PubkeyMismatch));
        }
        hdr.device_id
    };
    let root_key_copy = *phase_a.root_key;
    let peer_decoded = decode_device_manifest(
        &peer_dm_frame.envelope_bytes,
        |ep| {
            if ep == phase_a.epoch.key_epoch {
                Some(root_key_copy)
            } else {
                None
            }
        },
        phase_a.epoch.space_id,
        peer_device_id,
        &phase_a.peer_pubkey,
        &monotone,
        phase_a.peer_last_seq,
        phase_a.peer_last_hash,
    )
    .map_err(|e| LanSyncError::from(SyncIpcError::from(e)))?;

    let filtered_peer_refs = filter_credential_refs_for_locked_vault(
        &peer_decoded.body.records,
        peer_dm_frame.vault_locked,
    );
    let mut vault_locked_skipped_credentials =
        phase_a.self_vault_locked || peer_dm_frame.vault_locked;
    let mut wanted_refs = Vec::new();
    for dref in filtered_peer_refs {
        if dref.kind == RecordKind::Credential && phase_a.self_vault_locked {
            vault_locked_skipped_credentials = true;
            continue;
        }
        let already_same = phase_a
            .local_idx_records
            .get(&dref.id)
            .is_some_and(|m| m.content_hash == dref.content_hash && m.deleted == dref.deleted)
            || phase_a
                .local_live_hashes
                .get(&dref.id)
                .is_some_and(|h| *h == (dref.content_hash, dref.deleted));
        if !already_same {
            wanted_refs.push(dref);
        }
    }

    // 3. 分阶段双向拉取。
    let (pulled, missing_or_corrupt_count, pushed_count, served_record_ids) = if is_client {
        let (pulled, missing) = pull_record_batches(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            phase_a.epoch.space_id,
            &phase_a.root_key,
            &wanted_refs,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        let (pushed, served_ids) = serve_record_batches(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            phase_a,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        (pulled, missing, pushed, served_ids)
    } else {
        let (pushed, served_ids) = serve_record_batches(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            phase_a,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        let (pulled, missing) = pull_record_batches(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            phase_a.epoch.space_id,
            &phase_a.root_key,
            &wanted_refs,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        (pulled, missing, pushed, served_ids)
    };

    // 4. 交换 0x15 SyncDone。
    let my_done = SyncDone {
        pushed_count: pushed_count as u64,
        pulled_count: pulled.len() as u64,
        failed_count: missing_or_corrupt_count as u64,
        vault_locked_skipped_credentials,
    };
    let my_done_bytes =
        encode_sync_done(&my_done).map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?;
    let peer_done = if is_client {
        cipher
            .send_frame(stream, MSG_SYNC_DONE, &my_done_bytes)
            .await?;
        let (mt, pl) = recv_frame_with_cancel(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        if mt != MSG_SYNC_DONE {
            return Err(LanSyncError::new(LanSyncErrorCode::Network));
        }
        decode_sync_done(&pl).map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?
    } else {
        let (mt, pl) = recv_frame_with_cancel(
            ctx,
            stream,
            cipher,
            is_auto_sync,
            cancel_rx,
            peer_cancel_rx,
        )
        .await?;
        if mt != MSG_SYNC_DONE {
            return Err(LanSyncError::new(LanSyncErrorCode::Network));
        }
        let d = decode_sync_done(&pl).map_err(|_| LanSyncError::new(LanSyncErrorCode::Corrupt))?;
        cipher
            .send_frame(stream, MSG_SYNC_DONE, &my_done_bytes)
            .await?;
        d
    };
    vault_locked_skipped_credentials |= peer_done.vault_locked_skipped_credentials;

    // 5. [I-1] 对称严格校验 0xFF Close(Normal)（任何非 Normal 理由码或提前 EOF 均置 clean_close = false）。
    let clean_close = if is_client {
        let recv_ok = matches!(
            timeout(Duration::from_secs(2), cipher.recv_frame(stream)).await,
            Ok(Ok((MSG_CLOSE, ref pl))) if pl.len() == 1 && pl[0] == CloseReason::Normal.as_u8()
        );
        let send_ok = cipher.send_close(stream, CloseReason::Normal).await.is_ok();
        recv_ok && send_ok
    } else {
        let send_ok = cipher.send_close(stream, CloseReason::Normal).await.is_ok();
        let recv_ok = matches!(
            cipher
                .recv_close_after_send(stream, Duration::from_secs(2))
                .await,
            Ok(CloseReason::Normal)
        );
        send_ok && recv_ok
    };

    Ok(LanWireExchangeResult {
        merged_manifest: merge_outcome.merged,
        peer_device_manifest_seq: peer_decoded.header.manifest_seq,
        peer_device_manifest_hash: peer_decoded.envelope_sha256,
        pulled,
        served_record_ids,
        pushed_count,
        missing_or_corrupt_count,
        failed_count: peer_done.failed_count as usize,
        vault_locked_skipped_credentials,
        peer_vault_locked: peer_dm_frame.vault_locked,
        clean_close,
    })
}

async fn commit_lan_phase_c(
    ctx: &LanSyncCtx,
    peer_id: DeviceId,
    peer_addr: Option<SocketAddr>,
    phase_a: &LanPhaseASnapshot,
    wire: LanWireExchangeResult,
) -> Result<LanSyncPeerResultDto, LanSyncError> {
    let _sync_guard = ctx.sync_lock.lock().await;
    let _peers_guard = ctx.lan_sync.peers_file_lock.lock().await;
    let _settings_guard = ctx.settings_lock.lock().await;
    let _th_guard = ctx.transfer_history_lock.lock().await;
    let _ch_guard = ctx.command_history_lock.lock().await;
    ctx.ensure_unlocked()?;

    let _gate = ctx
        .credential_reference_gate
        .write()
        .expect("credential reference gate poisoned");

    let rep_path = sync_replicas_path(&ctx.data_dir);
    let idx_path = sync_index_path(&ctx.data_dir);
    let store = SyncReplicasStore::load_or_default_strict(&rep_path)?;
    let peers_path = ctx.lan_peers_path();
    let mut peers_file = LanPeersFile::load_strict(&peers_path)?.unwrap_or_default();
    let mut idx = load_index_required(&idx_path)?;

    // Phase C 强制复核完整 7 元代数元组（任一变化放弃拉取返回 Conflict！）。
    let cur_rep_epoch = ctx.effective_replica_epoch(
        store.replica_config_epoch,
        idx.replica_config_epoch,
    );
    let cur_lan_epoch = ctx.effective_lan_epoch(peers_file.lan_config_epoch);
    if idx.space_id != phase_a.epoch.space_id
        || idx.device_id != phase_a.epoch.device_id
        || idx.key_epoch != phase_a.epoch.key_epoch
        || idx.manifest.credential_sync_enabled != phase_a.epoch.credential_sync_enabled
        || cur_rep_epoch != phase_a.epoch.replica_config_epoch
        || cur_lan_epoch != phase_a.epoch.lan_config_epoch
    {
        return Err(LanSyncError::new(LanSyncErrorCode::Conflict));
    }

    let (vault_store_opt, cur_vault_gen) = {
        let slot = ctx.vault.lock().expect("vault slot poisoned");
        match &*slot {
            VaultSlot::Unlocked { store, .. } => (
                Some(Arc::clone(store)),
                Some(ctx.vault_session_gen.load(Ordering::Acquire)),
            ),
            VaultSlot::Missing | VaultSlot::Locked => (None, None),
        }
    };
    let vault_changed = cur_vault_gen != phase_a.epoch.vault_session_gen;
    let mut vault_locked_skipped_credentials =
        wire.vault_locked_skipped_credentials || phase_a.self_vault_locked || vault_changed;
    let can_write_creds =
        idx.manifest.credential_sync_enabled && !vault_changed && vault_store_opt.is_some();

    let live_snap_c = collect_live_records_snapshot_parts(
        &ctx.data_dir,
        &ctx.bookmarks,
        &ctx.groups,
        vault_store_opt.as_deref(),
        can_write_creds,
    )?;
    let live_map_c = live_snap_c.map;
    let command_sync_active = live_snap_c.command_sync_active;
    let settings_field_updated_at_c = live_snap_c.settings_field_updated_at;
    let now_ms_c = now_unix_ms_u128() as u64;

    let bm_path = ctx.data_dir.join(BOOKMARKS_FILE_NAME);
    let settings_path = ctx.data_dir.join(SETTINGS_FILE_NAME);
    let th_path = ctx.data_dir.join(TRANSFER_HISTORY_FILE_NAME);
    let ch_path = ctx.data_dir.join(COMMAND_HISTORY_FILE_NAME);
    let vault_path = ctx.data_dir.join(VAULT_FILE_NAME);
    let vault_file_exists = path_exists_no_follow(&vault_path);

    let (mut bms_next, mut grps_next) = (ctx.bookmarks.list(), ctx.groups.list());
    let mut bms_changed = false;
    let s_loaded = settings::load(&settings_path);
    ensure_settings_load_ok(s_loaded.state)?;
    let mut settings_next = s_loaded.file;
    let mut settings_changed = false;
    let th_loaded = transfer_history::load(&th_path);
    ensure_transfer_history_load_ok(th_loaded.state)?;
    let mut th_next = th_loaded.file;
    let mut th_changed = false;
    let ch_loaded = command_history::load(&ch_path);
    ensure_command_history_load_ok(ch_loaded.state)?;
    let mut ch_next = ch_loaded.file;
    let mut ch_changed = false;
    let prev_vault_snap = vault_store_opt.as_ref().map(|s| s.document_snapshot());
    let mut next_creds_state = prev_vault_snap.clone();
    let mut vault_changed_flag = false;

    let is_first_sync = idx.records.is_empty();
    let mut applied_pulled_ids: BTreeSet<RecordId> = BTreeSet::new();
    let mut merged_meta_updates: Vec<(RecordId, LocalRecordMeta)> = Vec::new();
    let mut conflicts_to_upsert: Vec<ConflictEntry> = Vec::new();
    let mut conflict_added_count = 0usize;
    let mut missing_or_corrupt_total = wire.missing_or_corrupt_count;
    let mut max_lamport = idx.lamport_clock;
    let root_key = unseal_root_key_for_epoch(&idx, idx.key_epoch)?;

    for (entry, plaintext) in wire.pulled {
        max_lamport = max_lamport.max(entry.revision.counter);
        if entry.kind == RecordKind::Credential && !can_write_creds {
            vault_locked_skipped_credentials = true;
            continue;
        }
        if entry.kind == RecordKind::CommandEvent && !command_sync_active {
            continue;
        }
        if entry.kind == RecordKind::Setting && entry.deleted {
            missing_or_corrupt_total += 1;
            continue;
        }
        if entry.kind == RecordKind::ConnectionEvent {
            continue;
        }

        let (remote_is_host_owned, remote_has_totp, remote_hint) =
            if !entry.deleted && entry.kind == RecordKind::Credential {
                match serde_json::from_slice::<CredentialPayload>(&plaintext) {
                    Ok(cp) => (
                        cp.is_host_owned,
                        cp.totp.is_some(),
                        format_target_hint(&cp),
                    ),
                    Err(_) => {
                        missing_or_corrupt_total += 1;
                        continue;
                    }
                }
            } else {
                (false, false, None)
            };

        let remote_input = MergeInputRecord {
            id: entry.id.clone(),
            kind: entry.kind,
            revision: entry.revision,
            content_hash: entry.content_hash,
            deleted: entry.deleted,
            is_host_owned: remote_is_host_owned,
            has_totp: remote_has_totp,
            remote_target_hint: remote_hint.clone(),
            invalid_reason: None,
        };

        let idx_meta = idx.records.get(&entry.id);
        let live_opt = live_map_c.get(&entry.id);
        let (local_input_opt, local_ct_b64, local_deleted_flag) = match (idx_meta, live_opt) {
            (Some(meta), Some(live))
                if live.content_hash != meta.content_hash || meta.deleted =>
            {
                let bumped_rev = Revision {
                    counter: meta.revision.counter.max(max_lamport).saturating_add(1),
                    device_id: idx.device_id,
                };
                max_lamport = max_lamport.max(bumped_rev.counter);
                let ct = encrypt_record(
                    &root_key,
                    idx.space_id,
                    idx.key_epoch,
                    live.kind.as_u8(),
                    false,
                    bumped_rev.counter,
                    bumped_rev.device_id,
                    &live.content_hash,
                    &entry.id,
                    &live.plaintext,
                )
                .map(|b| encode_base64_standard(&b))
                .unwrap_or_default();
                // 强制复用 resolve_setting_local_revision（Phase 2a I-1 修复）！
                let effective_rev = if entry.kind == RecordKind::Setting
                    && let Some(key) = entry.id.strip_prefix("setting:")
                {
                    resolve_setting_local_revision(
                        key,
                        &settings_field_updated_at_c,
                        entry.revision,
                        entry.updated_at_unix_ms,
                        idx.device_id,
                        false,
                        true,
                        now_ms_c,
                        bumped_rev,
                    )
                } else {
                    bumped_rev
                };
                (
                    Some(MergeInputRecord {
                        id: entry.id.clone(),
                        kind: live.kind,
                        revision: effective_rev,
                        content_hash: live.content_hash,
                        deleted: false,
                        is_host_owned: live.is_host_owned,
                        has_totp: live.has_totp,
                        remote_target_hint: live.remote_target_hint.clone(),
                        invalid_reason: None,
                    }),
                    ct,
                    false,
                )
            }
            (Some(meta), None) if !meta.deleted => {
                let bumped_rev = Revision {
                    counter: meta.revision.counter.max(max_lamport).saturating_add(1),
                    device_id: idx.device_id,
                };
                max_lamport = max_lamport.max(bumped_rev.counter);
                (
                    Some(MergeInputRecord {
                        id: entry.id.clone(),
                        kind: meta.kind,
                        revision: bumped_rev,
                        content_hash: compute_content_hash(&[]),
                        deleted: true,
                        is_host_owned: false,
                        has_totp: false,
                        remote_target_hint: None,
                        invalid_reason: None,
                    }),
                    String::new(),
                    true,
                )
            }
            (Some(meta), Some(live)) => {
                let ct = encrypt_record(
                    &root_key,
                    idx.space_id,
                    idx.key_epoch,
                    live.kind.as_u8(),
                    false,
                    meta.revision.counter,
                    meta.revision.device_id,
                    &live.content_hash,
                    &entry.id,
                    &live.plaintext,
                )
                .map(|b| encode_base64_standard(&b))
                .unwrap_or_default();
                let effective_rev = if entry.kind == RecordKind::Setting
                    && let Some(key) = entry.id.strip_prefix("setting:")
                {
                    resolve_setting_local_revision(
                        key,
                        &settings_field_updated_at_c,
                        entry.revision,
                        entry.updated_at_unix_ms,
                        idx.device_id,
                        false,
                        false,
                        now_ms_c,
                        meta.revision,
                    )
                } else {
                    meta.revision
                };
                (
                    Some(MergeInputRecord {
                        id: entry.id.clone(),
                        kind: meta.kind,
                        revision: effective_rev,
                        content_hash: meta.content_hash,
                        deleted: false,
                        is_host_owned: live.is_host_owned,
                        has_totp: live.has_totp,
                        remote_target_hint: live.remote_target_hint.clone(),
                        invalid_reason: None,
                    }),
                    ct,
                    false,
                )
            }
            (Some(meta), None) => (
                Some(MergeInputRecord {
                    id: entry.id.clone(),
                    kind: meta.kind,
                    revision: meta.revision,
                    content_hash: meta.content_hash,
                    deleted: meta.deleted,
                    is_host_owned: false,
                    has_totp: false,
                    remote_target_hint: None,
                    invalid_reason: None,
                }),
                String::new(),
                meta.deleted,
            ),
            (None, Some(live)) => {
                let rev = Revision {
                    counter: entry.revision.counter.max(max_lamport).saturating_add(1),
                    device_id: idx.device_id,
                };
                max_lamport = max_lamport.max(rev.counter);
                let ct = encrypt_record(
                    &root_key,
                    idx.space_id,
                    idx.key_epoch,
                    live.kind.as_u8(),
                    false,
                    rev.counter,
                    rev.device_id,
                    &live.content_hash,
                    &entry.id,
                    &live.plaintext,
                )
                .map(|b| encode_base64_standard(&b))
                .unwrap_or_default();
                let same_content = live.content_hash == entry.content_hash && !entry.deleted;
                if !same_content
                    && !matches!(entry.kind, RecordKind::Setting | RecordKind::TransferEvent)
                {
                    let is_ho = live.is_host_owned || remote_is_host_owned;
                    let mut allowed = allowed_resolutions_for(entry.kind, is_ho);
                    if entry.deleted {
                        allowed.retain(|r| *r != ConflictResolution::KeepBoth);
                    }
                    let remote_ct_b64 = encode_base64_standard(
                        &encrypt_record(
                            &root_key,
                            idx.space_id,
                            idx.key_epoch,
                            entry.kind.as_u8(),
                            entry.deleted,
                            entry.revision.counter,
                            entry.revision.device_id,
                            &entry.content_hash,
                            &entry.id,
                            &plaintext,
                        )
                        .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?,
                    );
                    conflicts_to_upsert.push(ConflictEntry {
                        record_id: entry.id.clone(),
                        kind: entry.kind,
                        is_host_owned: is_ho,
                        has_totp: live.has_totp || remote_has_totp,
                        remote_target_hint: remote_hint.clone(),
                        invalid_reason: None,
                        local_revision: rev,
                        remote_revision: entry.revision,
                        remote_content_hash: Some(entry.content_hash),
                        remote_deleted: entry.deleted,
                        local_deleted: false,
                        key_epoch: idx.key_epoch,
                        local_ciphertext_b64: ct,
                        remote_ciphertext_b64: remote_ct_b64,
                        detected_at_unix_ms: now_unix_ms_i64(),
                    });
                    conflict_added_count += 1;
                    continue;
                }
                let local_rev = if entry.kind == RecordKind::Setting
                    && let Some(key) = entry.id.strip_prefix("setting:")
                {
                    resolve_setting_local_revision(
                        key,
                        &settings_field_updated_at_c,
                        entry.revision,
                        entry.updated_at_unix_ms,
                        idx.device_id,
                        true,
                        false,
                        now_ms_c,
                        Revision {
                            counter: entry.revision.counter,
                            device_id: idx.device_id,
                        },
                    )
                } else {
                    Revision {
                        counter: entry.revision.counter,
                        device_id: idx.device_id,
                    }
                };
                (
                    Some(MergeInputRecord {
                        id: entry.id.clone(),
                        kind: live.kind,
                        revision: local_rev,
                        content_hash: live.content_hash,
                        deleted: false,
                        is_host_owned: live.is_host_owned,
                        has_totp: live.has_totp,
                        remote_target_hint: live.remote_target_hint.clone(),
                        invalid_reason: None,
                    }),
                    ct,
                    false,
                )
            }
            (None, None) => (None, String::new(), false),
        };

        let outcome = merge_record(local_input_opt.as_ref(), &remote_input, is_first_sync)
            .map_err(|e| LanSyncError::from(SyncIpcError::from(e)))?;
        match outcome {
            MergeOutcome::NoOp => {
                merged_meta_updates.push((
                    entry.id,
                    LocalRecordMeta {
                        kind: entry.kind,
                        revision: entry.revision,
                        content_hash: entry.content_hash,
                        deleted: entry.deleted,
                        conflict_state: false,
                    },
                ));
            }
            MergeOutcome::KeepLocal => {}
            MergeOutcome::Conflict(mc) => {
                let remote_ct_b64 = encode_base64_standard(
                    &encrypt_record(
                        &root_key,
                        idx.space_id,
                        idx.key_epoch,
                        entry.kind.as_u8(),
                        entry.deleted,
                        entry.revision.counter,
                        entry.revision.device_id,
                        &entry.content_hash,
                        &entry.id,
                        &plaintext,
                    )
                    .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?,
                );
                conflicts_to_upsert.push(ConflictEntry {
                    record_id: mc.record_id,
                    kind: mc.kind,
                    is_host_owned: mc.is_host_owned,
                    has_totp: mc.has_totp,
                    remote_target_hint: mc.remote_target_hint,
                    invalid_reason: mc.invalid_reason,
                    local_revision: mc.local_revision,
                    remote_revision: mc.remote_revision,
                    remote_content_hash: Some(entry.content_hash),
                    remote_deleted: entry.deleted,
                    local_deleted: local_deleted_flag,
                    key_epoch: idx.key_epoch,
                    local_ciphertext_b64: local_ct_b64,
                    remote_ciphertext_b64: remote_ct_b64,
                    detected_at_unix_ms: now_unix_ms_i64(),
                });
                conflict_added_count += 1;
            }
            MergeOutcome::AcceptRemote => {
                let applied = match entry.kind {
                    RecordKind::Bookmark => {
                        if entry.deleted {
                            if let Some(id_str) = entry.id.strip_prefix("bookmark:")
                                && let Ok(bm_id) = Uuid::parse_str(id_str)
                            {
                                if next_creds_state.is_none() && vault_file_exists {
                                    vault_locked_skipped_credentials = true;
                                    false
                                } else {
                                    let has_owner_ref =
                                        next_creds_state.as_ref().is_some_and(|(_, bindings, _)| {
                                            bindings.values().any(|b| b.owner_bookmark_id == bm_id)
                                        });
                                    if has_owner_ref {
                                        missing_or_corrupt_total += 1;
                                        false
                                    } else {
                                        bms_next.retain(|b| b.id != bm_id);
                                        bms_changed = true;
                                        true
                                    }
                                }
                            } else {
                                false
                            }
                        } else if let Ok(bm) = serde_json::from_slice::<Bookmark>(&plaintext) {
                            // [I-7] 校验 entry.id 与 payload 主键精确一致。
                            if entry.id != format!("bookmark:{}", bm.id) {
                                missing_or_corrupt_total += 1;
                                false
                            } else {
                                if let Some(pos) = bms_next.iter().position(|b| b.id == bm.id) {
                                    bms_next[pos] = bm;
                                } else {
                                    bms_next.push(bm);
                                }
                                bms_changed = true;
                                true
                            }
                        } else {
                            missing_or_corrupt_total += 1;
                            false
                        }
                    }
                    RecordKind::Group => {
                        if entry.deleted {
                            if let Some(id_str) = entry.id.strip_prefix("group:")
                                && let Ok(gid) = Uuid::parse_str(id_str)
                            {
                                grps_next.retain(|g| g.id != gid);
                                bms_changed = true;
                                true
                            } else {
                                false
                            }
                        } else if let Ok(grp) = serde_json::from_slice::<Group>(&plaintext) {
                            if entry.id != format!("group:{}", grp.id) {
                                missing_or_corrupt_total += 1;
                                false
                            } else {
                                if let Some(pos) = grps_next.iter().position(|g| g.id == grp.id) {
                                    grps_next[pos] = grp;
                                } else {
                                    grps_next.push(grp);
                                }
                                bms_changed = true;
                                true
                            }
                        } else {
                            missing_or_corrupt_total += 1;
                            false
                        }
                    }
                    RecordKind::Setting => {
                        if let Some(key) = entry.id.strip_prefix("setting:")
                            && let Ok(val) = serde_json::from_slice::<serde_json::Value>(&plaintext)
                            && apply_setting_value(&mut settings_next, key, &val)
                        {
                            let clamped_ts =
                                clamp_remote_setting_ts(entry.updated_at_unix_ms, now_ms_c);
                            if clamped_ts > 0 {
                                settings_next
                                    .field_updated_at_unix_ms
                                    .insert(key.to_string(), clamped_ts);
                            }
                            settings_changed = true;
                            true
                        } else {
                            missing_or_corrupt_total += 1;
                            false
                        }
                    }
                    RecordKind::TransferEvent => {
                        if entry.deleted {
                            if let Some(hkey) = entry.id.strip_prefix("transfer:") {
                                let removed_meta = th_next
                                    .records
                                    .iter()
                                    .find(|r| r.history_key == hkey)
                                    .map(|r| (r.id, r.finished_at_unix_ms));
                                th_next.records.retain(|r| r.history_key != hkey);
                                if !th_next.tombstones.iter().any(|t| t.history_key == hkey) {
                                    let (tid, fin) =
                                        removed_meta.unwrap_or((0, now_unix_ms_u128() as u64));
                                    th_next.tombstones.push(
                                        tk_core::transfer_history::TransferHistoryTombstone {
                                            history_key: hkey.to_string(),
                                            id: tid,
                                            finished_at_unix_ms: fin,
                                        },
                                    );
                                }
                                th_changed = true;
                                true
                            } else {
                                false
                            }
                        } else if let Ok(tr) =
                            serde_json::from_slice::<TransferHistoryRecord>(&plaintext)
                        {
                            if entry.id != format!("transfer:{}", tr.history_key) {
                                missing_or_corrupt_total += 1;
                                false
                            } else {
                                let tomb_keys: HashSet<String> = th_next
                                    .tombstones
                                    .iter()
                                    .map(|t| t.history_key.clone())
                                    .collect();
                                match should_accept_transfer_event(
                                    &tr.history_key,
                                    tr.finished_at_unix_ms,
                                    th_next.cleared_at_unix_ms,
                                    &tomb_keys,
                                ) {
                                    Ok(true) => {
                                        if let Some(pos) = th_next
                                            .records
                                            .iter()
                                            .position(|r| r.history_key == tr.history_key)
                                        {
                                            th_next.records[pos] = tr;
                                        } else {
                                            th_next.records.push(tr);
                                        }
                                        th_changed = true;
                                        true
                                    }
                                    Ok(false) => true,
                                    Err(_) => {
                                        missing_or_corrupt_total += 1;
                                        false
                                    }
                                }
                            }
                        } else {
                            missing_or_corrupt_total += 1;
                            false
                        }
                    }
                    RecordKind::CommandEvent => {
                        if entry.deleted {
                            if let Some(id_str) = entry.id.strip_prefix("command:")
                                && let Ok(cid) = Uuid::parse_str(id_str)
                            {
                                ch_next.entries.retain(|e| e.id != cid);
                                if !ch_next.tombstones.iter().any(|t| t.id == cid) {
                                    ch_next.tombstones.push(
                                        tk_core::command_history::CommandHistoryTombstone {
                                            id: cid,
                                            deleted_at_unix_ms: now_unix_ms_u128() as u64,
                                        },
                                    );
                                }
                                ch_changed = true;
                                true
                            } else {
                                false
                            }
                        } else if let Ok(ce) =
                            serde_json::from_slice::<CommandHistoryEntry>(&plaintext)
                        {
                            if entry.id != format!("command:{}", ce.id) {
                                missing_or_corrupt_total += 1;
                                false
                            } else {
                                if !is_sensitive_command(&ce.command) {
                                    if let Some(pos) =
                                        ch_next.entries.iter().position(|e| e.id == ce.id)
                                    {
                                        ch_next.entries[pos] = ce;
                                    } else {
                                        ch_next.entries.push(ce);
                                    }
                                    ch_changed = true;
                                }
                                true
                            }
                        } else {
                            missing_or_corrupt_total += 1;
                            false
                        }
                    }
                    RecordKind::Credential => {
                        if let Some((creds, bindings, owned)) = next_creds_state.as_mut() {
                            if entry.deleted {
                                if let Some(id_str) = entry.id.strip_prefix("credential:")
                                    && let Ok(cid) = Uuid::parse_str(id_str)
                                {
                                    creds.retain(|c| c.id != cid);
                                    bindings.remove(&cid);
                                    owned.remove(&cid);
                                    vault_changed_flag = true;
                                    true
                                } else {
                                    false
                                }
                            } else if let Ok(cp) =
                                serde_json::from_slice::<CredentialPayload>(&plaintext)
                            {
                                if entry.id != format!("credential:{}", cp.id) {
                                    missing_or_corrupt_total += 1;
                                    false
                                } else {
                                    match cp.to_credential() {
                                        Ok(mut cred) => {
                                            cred.id = cp.id;
                                            if cp.is_host_owned {
                                                // SEC-1 硬红线：远端 host-owned 强置 LegacyUnconfirmed + bound_target = null！
                                                let Some(owner) = cp.owner_bookmark_id else {
                                                    missing_or_corrupt_total += 1;
                                                    continue;
                                                };
                                                if !bms_next.iter().any(|b| b.id == owner) {
                                                    missing_or_corrupt_total += 1;
                                                    continue;
                                                }
                                                bindings.insert(cred.id, HostBinding::legacy(owner));
                                                owned.insert(cred.id);
                                            } else {
                                                bindings.remove(&cred.id);
                                                owned.remove(&cred.id);
                                            }
                                            if let Some(pos) = creds.iter().position(|c| c.id == cred.id)
                                            {
                                                creds[pos] = cred;
                                            } else {
                                                creds.push(cred);
                                            }
                                            vault_changed_flag = true;
                                            true
                                        }
                                        Err(_) => {
                                            missing_or_corrupt_total += 1;
                                            false
                                        }
                                    }
                                }
                            } else {
                                missing_or_corrupt_total += 1;
                                false
                            }
                        } else {
                            vault_locked_skipped_credentials = true;
                            false
                        }
                    }
                    RecordKind::ConnectionEvent => false,
                };
                if applied {
                    applied_pulled_ids.insert(entry.id.clone());
                    merged_meta_updates.push((
                        entry.id,
                        LocalRecordMeta {
                            kind: entry.kind,
                            revision: entry.revision,
                            content_hash: entry.content_hash,
                            deleted: entry.deleted,
                            conflict_state: false,
                        },
                    ));
                }
            }
        }
    }

    // 预备份 + 固定顺序原子写 + 逆序回滚。
    struct LanPlannedWrite {
        file_name: &'static str,
        path: PathBuf,
        existed: bool,
        old_bytes: Zeroizing<Vec<u8>>,
        new_bytes: Zeroizing<Vec<u8>>,
        is_vault: bool,
    }
    let mut planned: Vec<LanPlannedWrite> = Vec::new();
    let mut next_bm_mem: Option<(Vec<Bookmark>, Vec<Group>)> = None;

    if bms_changed {
        let (existed, old_bytes) = read_existing_file_snapshot(&bm_path)?;
        let bms_clone = bms_next.clone();
        let grps_clone = grps_next.clone();
        let prepared = ctx
            .bookmarks
            .prepare_snapshot_doc(|bms, grps| {
                *bms = bms_clone;
                *grps = grps_clone;
            })
            .map_err(|_| LanSyncError::new(LanSyncErrorCode::Io))?;
        next_bm_mem = Some((prepared.next_bookmarks, prepared.next_groups));
        planned.push(LanPlannedWrite {
            file_name: BOOKMARKS_FILE_NAME,
            path: bm_path,
            existed,
            old_bytes,
            new_bytes: Zeroizing::new(prepared.encoded_bytes),
            is_vault: false,
        });
    }
    if settings_changed {
        let (existed, old_bytes) = read_existing_file_snapshot(&settings_path)?;
        let bytes = Zeroizing::new(
            serde_json::to_vec_pretty(&settings_next)
                .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?,
        );
        planned.push(LanPlannedWrite {
            file_name: SETTINGS_FILE_NAME,
            path: settings_path,
            existed,
            old_bytes,
            new_bytes: bytes,
            is_vault: false,
        });
    }
    if th_changed {
        let (existed, old_bytes) = read_existing_file_snapshot(&th_path)?;
        let bytes = Zeroizing::new(
            serde_json::to_vec_pretty(&th_next)
                .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?,
        );
        planned.push(LanPlannedWrite {
            file_name: TRANSFER_HISTORY_FILE_NAME,
            path: th_path,
            existed,
            old_bytes,
            new_bytes: bytes,
            is_vault: false,
        });
    }
    if ch_changed {
        let (existed, old_bytes) = read_existing_file_snapshot(&ch_path)?;
        let bytes = Zeroizing::new(
            serde_json::to_vec_pretty(&ch_next)
                .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?,
        );
        planned.push(LanPlannedWrite {
            file_name: COMMAND_HISTORY_FILE_NAME,
            path: ch_path,
            existed,
            old_bytes,
            new_bytes: bytes,
            is_vault: false,
        });
    }
    let mut vault_commit_info = None;
    if vault_changed_flag
        && let (Some(store_v), Some((next_c, next_b, next_o))) =
            (vault_store_opt.clone(), next_creds_state)
    {
        let (existed, old_bytes) = read_existing_file_snapshot(&vault_path)?;
        let bytes = Zeroizing::new(
            store_v
                .encode_document_bytes(&next_c, &next_b, &next_o)
                .map_err(|_| LanSyncError::new(LanSyncErrorCode::Internal))?,
        );
        vault_commit_info = Some((store_v, next_c, next_b, next_o));
        planned.push(LanPlannedWrite {
            file_name: VAULT_FILE_NAME,
            path: vault_path,
            existed,
            old_bytes,
            new_bytes: bytes,
            is_vault: true,
        });
    }

    if !planned.is_empty() {
        let file_names: Vec<&str> = planned.iter().map(|p| p.file_name).collect();
        let suffix =
            unique_snapshot_backup_suffix(&ctx.data_dir, &file_names, now_unix_ms_u128());
        let mut created_backups = Vec::new();
        for p in &planned {
            if p.existed {
                let bak = ctx
                    .data_dir
                    .join(format!("{}{SNAPSHOT_BACKUP_INFIX}{suffix}", p.file_name));
                if write_backup_new(&bak, &p.old_bytes).is_err() {
                    for b in created_backups {
                        let _ = std::fs::remove_file(b);
                    }
                    return Err(LanSyncError::new(LanSyncErrorCode::Io));
                }
                created_backups.push(bak);
            }
        }
        let mut written = Vec::new();
        let mut failed = false;
        for (i, p) in planned.iter().enumerate() {
            if write_bytes_atomic(&p.path, &p.new_bytes).is_err() {
                failed = true;
                break;
            }
            written.push(i);
        }
        if failed {
            let mut rollback_failed = false;
            let mut vault_involved = false;
            for i in written.into_iter().rev() {
                let p = &planned[i];
                if p.is_vault {
                    vault_involved = true;
                }
                let rb = if p.existed {
                    write_bytes_atomic(&p.path, &p.old_bytes)
                } else {
                    match std::fs::remove_file(&p.path) {
                        Ok(()) => Ok(()),
                        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                        Err(e) => Err(e),
                    }
                };
                if rb.is_err() {
                    rollback_failed = true;
                }
            }
            if rollback_failed && vault_involved {
                let mut slot = ctx.vault.lock().expect("vault slot poisoned");
                *slot = VaultSlot::Locked;
                ctx.vault_session_gen.fetch_add(1, Ordering::AcqRel);
            }
            return Err(LanSyncError::with_backup_suffix(LanSyncErrorCode::Io, suffix));
        }

        if let Some((nb, ng)) = next_bm_mem {
            ctx.bookmarks.replace_collections_in_memory(nb, ng, true);
        }
        if let Some((store_v, next_c, next_b, next_o)) = vault_commit_info {
            if store_v
                .restore_document(next_c.clone(), next_b, next_o)
                .is_err()
            {
                let mut slot = ctx.vault.lock().expect("vault slot poisoned");
                *slot = VaultSlot::Locked;
                ctx.vault_session_gen.fetch_add(1, Ordering::AcqRel);
                return Err(LanSyncError::new(LanSyncErrorCode::Io));
            }
            store_v.mark_schema_current();
            let mut slot = ctx.vault.lock().expect("vault slot poisoned");
            if let VaultSlot::Unlocked { index, .. } = &mut *slot {
                *index = next_c;
            }
        }
    }

    // 更新索引元数据、冲突队列与 `replica_states["lan:<peer_device_id>"]`。
    idx.lamport_clock = max_lamport;
    idx.self_manifest_seq = idx.self_manifest_seq.max(phase_a.self_manifest_seq);
    if wire.merged_manifest.key_epoch >= idx.key_epoch {
        idx.manifest.device_registry = wire.merged_manifest.device_registry;
        idx.manifest.revoked_devices = wire.merged_manifest.revoked_devices;
        idx.manifest.transfer_history_cleared_at_unix_ms =
            wire.merged_manifest.transfer_history_cleared_at_unix_ms;
        idx.manifest.command_history_cleared_at_unix_ms =
            wire.merged_manifest.command_history_cleared_at_unix_ms;
        for r in &idx.manifest.revoked_devices {
            idx.monotone_revoked_devices.insert(r.device_id);
        }
    }

    let replica_key = lan_peer_replica_key(peer_id);
    let rep_state = idx.replica_states.entry(replica_key).or_default();
    rep_state.self_manifest_seq = rep_state.self_manifest_seq.max(phase_a.self_manifest_seq);
    let cur_peer_seq = rep_state.device_manifest_seqs.entry(peer_id).or_insert(0);
    if wire.peer_device_manifest_seq >= *cur_peer_seq {
        *cur_peer_seq = wire.peer_device_manifest_seq;
        rep_state
            .device_manifest_hashes
            .insert(peer_id, wire.peer_device_manifest_hash);
    }
    rep_state.known_active_devices.insert(peer_id);
    idx.known_active_devices.insert(peer_id);

    let mut conflicted_ids: BTreeSet<RecordId> = BTreeSet::new();
    for (rid, meta) in merged_meta_updates {
        idx.dirty_queue.remove(&rid);
        idx.records.insert(rid, meta);
    }
    for c in conflicts_to_upsert {
        let c_id = c.record_id.clone();
        conflicted_ids.insert(c_id.clone());
        let c_kind = c.kind;
        let c_rev = c.local_revision;
        let c_del = c.local_deleted;
        let c_hash = live_map_c
            .get(&c_id)
            .map(|l| l.content_hash)
            .or(c.remote_content_hash)
            .unwrap_or([0u8; 32]);
        if let Some(pos) = idx.conflicts.iter().position(|e| e.record_id == c.record_id) {
            idx.conflicts[pos] = c;
        } else {
            idx.conflicts.push(c);
        }
        if let Some(meta) = idx.records.get_mut(&c_id) {
            meta.conflict_state = true;
        } else {
            idx.records.insert(
                c_id,
                LocalRecordMeta {
                    kind: c_kind,
                    revision: c_rev,
                    content_hash: c_hash,
                    deleted: c_del,
                    conflict_state: true,
                },
            );
        }
    }
    // [C-1] 严禁以 pushed_count > 0 盲推全部 advertised_pushes！
    // 仅推进：实际出现在 served_record_ids 中、未因锁库跳过、未被 AcceptRemote 或冲突覆写、且仍匹配 live 的记录。
    for (id, kind, rev, hash, deleted) in &phase_a.advertised_pushes {
        if (vault_changed || wire.peer_vault_locked) && *kind == RecordKind::Credential {
            continue;
        }
        if !wire.served_record_ids.contains(id) {
            continue;
        }
        if applied_pulled_ids.contains(id) || conflicted_ids.contains(id) {
            continue;
        }
        let still_live = match live_map_c.get(id) {
            Some(l) => !*deleted && l.kind == *kind && l.content_hash == *hash,
            None => *deleted,
        };
        if still_live {
            let keep_conflict = idx.conflicts.iter().any(|c| c.record_id == *id);
            idx.records.insert(
                id.clone(),
                LocalRecordMeta {
                    kind: *kind,
                    revision: *rev,
                    content_hash: *hash,
                    deleted: *deleted,
                    conflict_state: keep_conflict,
                },
            );
            idx.dirty_queue.remove(id);
            rep_state.pushed_hashes.insert(id.clone(), (*hash, *deleted));
        }
    }
    idx.save_atomic(&idx_path)?;

    let pulled_count = applied_pulled_ids.len();
    let total_issues = wire.failed_count + missing_or_corrupt_total;
    let status = if !wire.clean_close || total_issues > 0 {
        LanSyncRunStatusDto::PartialSuccess
    } else if vault_locked_skipped_credentials && wire.pushed_count == 0 && pulled_count == 0 {
        LanSyncRunStatusDto::VaultLocked
    } else {
        LanSyncRunStatusDto::Success
    };
    let error_code = if status == LanSyncRunStatusDto::PartialSuccess {
        Some(String::from("network"))
    } else {
        None
    };

    if let Some(peer) = peers_file.find_peer_mut(peer_id) {
        peer.last_sync_at_unix_ms = Some(now_unix_ms_i64());
        peer.last_error_code = error_code.clone();
        if let Some(addr) = peer_addr {
            peer.last_known_addr = Some(addr.to_string());
        }
        let _ = peers_file.save_atomic(&peers_path);
    }

    Ok(LanSyncPeerResultDto {
        peer_device_id: peer_id.hyphenated().to_string(),
        status,
        pushed_count: wire.pushed_count,
        pulled_count,
        conflict_count: conflict_added_count,
        failed_count: wire.failed_count,
        missing_or_corrupt_count: missing_or_corrupt_total,
        vault_locked_skipped_credentials,
        error_code,
    })
}

async fn record_lan_peer_sync_result(
    ctx: &LanSyncCtx,
    peer_id: DeviceId,
    peer_addr: Option<SocketAddr>,
    update_addr: bool,
    error_code: Option<&str>,
) {
    let _peers_guard = ctx.lan_sync.peers_file_lock.lock().await;
    let path = ctx.lan_peers_path();
    if let Ok(Some(mut file)) = LanPeersFile::load_strict(&path)
        && let Some(peer) = file.find_peer_mut(peer_id)
    {
        peer.last_error_code = error_code.map(String::from);
        if update_addr
            && let Some(addr) = peer_addr
        {
            peer.last_known_addr = Some(addr.to_string());
        }
        let _ = file.save_atomic(&path);
    }
}

// —— 10 个命令内部实现（供 IPC 与单测直接调用） ——

pub(crate) async fn lan_sync_status_impl(state: &AppState) -> Result<LanSyncStatusDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    let ctx = LanSyncCtx::from_state(state);
    let loaded = LanPeersFile::load(&ctx.lan_peers_path());
    let (config, lan_config_epoch, peers) = match &loaded.file {
        Some(f) => (
            LanConfigDto::from(&f.config),
            ctx.effective_lan_epoch(f.lan_config_epoch),
            f.peers.iter().map(LanPeerDto::from).collect(),
        ),
        None => (
            LanConfigDto::from(&LanConfig::default()),
            ctx.effective_lan_epoch(0),
            Vec::new(),
        ),
    };
    let now_ms = unix_now_ms();
    let (tcp_listening, udp_listening, listen_addrs, discovered_peers, last_error_code) = {
        let mut st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
        let disc = st
            .discovery_cache
            .list(now_ms)
            .into_iter()
            .map(|p| LanDiscoveredPeerDto {
                addr: format!("{}:{}", p.source_ip, p.tcp_port),
                source_ip: p.source_ip.to_string(),
                tcp_port: p.tcp_port,
                pairing_open: (p.flags & BEACON_FLAG_PAIRING_OPEN) != 0,
                sync_ready: (p.flags & BEACON_FLAG_SYNC_READY) != 0,
                last_seen_unix_ms: p.last_seen_unix_ms,
            })
            .collect();
        (
            st.tcp_listening,
            st.udp_listening,
            st.listen_addrs.clone(),
            disc,
            st.last_error_code.clone(),
        )
    };
    let pairing = ctx.lan_sync.pairing_summary(now_ms);
    let sync_running = ctx.sync_run_in_flight.load(Ordering::Acquire);
    let global_paused = ctx.is_global_paused();

    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    Ok(LanSyncStatusDto {
        load_state: loaded.state,
        unsupported_version: loaded.unsupported_version,
        lan_config_epoch,
        config,
        tcp_listening,
        udp_listening,
        listen_addrs,
        sync_running,
        global_paused,
        discovered_peers,
        peers,
        pairing,
        last_error_code,
    })
}

pub(crate) async fn lan_sync_set_config_impl(
    state: &AppState,
    enabled: bool,
    auto_sync: bool,
    listen_port: u16,
    allow_loopback_test: bool,
) -> Result<LanSyncStatusDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    let ctx = LanSyncCtx::from_state(state);
    let new_cfg = LanConfig {
        enabled,
        auto_sync,
        listen_port,
        allow_loopback_test,
    };
    new_cfg.validate()?;

    // [I-2] 在 peers_file_lock 内完成 lan_peers.json 落盘与本地监听生命周期变更（锁序：peers_file_lock -> lan_lifecycle_lock）。
    {
        let _peers_guard = ctx.lan_sync.peers_file_lock.lock().await;
        state
            .ensure_unlocked()
            .map_err(|_| LanSyncError::app_locked())?;
        let path = ctx.lan_peers_path();
        let mut file = LanPeersFile::load_strict(&path)?.unwrap_or_default();
        file.config = new_cfg.clone();
        let epoch = file.bump_epoch();
        file.save_atomic(&path)?;
        ctx.mirror_lan_epoch(epoch);

        if let Err(err) = apply_listener_lifecycle(&ctx, &new_cfg).await {
            ctx.lan_sync.set_last_error(Some(err.code.as_str().to_string()));
            return Err(err);
        }
    }
    ctx.lan_sync.set_last_error(None);
    lan_sync_status_impl(state).await
}

pub(crate) async fn lan_pairing_start_impl(
    state: &AppState,
) -> Result<LanPairingStartResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    let ctx = LanSyncCtx::from_state(state);
    // 须已初始化同步空间。
    let _idx = load_index_required(&sync_index_path(&ctx.data_dir))?;
    let file = LanPeersFile::load_strict(&ctx.lan_peers_path())?.unwrap_or_default();
    if !file.config.enabled {
        return Err(LanSyncError::new(LanSyncErrorCode::LanDisabled));
    }

    let is_listening = {
        let st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
        st.tcp_listening
    };
    let listen_addrs = if is_listening {
        let st = ctx.lan_sync.status.lock().unwrap_or_else(|e| e.into_inner());
        st.listen_addrs.clone()
    } else {
        apply_listener_lifecycle(&ctx, &file.config).await?
    };

    let _pair_op = ctx.lan_sync.pairing_op_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;

    let now_ms = unix_now_ms();
    let session = PairingInitiatorSession::start(now_ms)?;
    let session_id = session.session_id().hyphenated().to_string();
    let pairing_code = session.pin_secret().to_string();
    let expires_at_unix_ms = session.expires_at_unix_ms();

    {
        let mut sec = ctx.lan_sync.secrets.lock().unwrap_or_else(|e| e.into_inner());
        // [I-8] 在 secrets 锁内二次确认未锁屏，若已锁定立即 destroy() 并返 AppLocked。
        if ctx.app_lock.is_locked() {
            let mut s = session;
            s.destroy();
            return Err(LanSyncError::app_locked());
        }
        if let Some(mut prev) = sec.initiator_session.take() {
            prev.destroy();
        }
        drop(sec.pending_pairing.take());
        let _ = ctx.lan_sync.reset_pairing_cancel_signal();
        sec.initiator_session = Some(session);
    }
    ctx.lan_sync.set_last_error(None);

    Ok(LanPairingStartResultDto {
        session_id,
        pairing_code,
        expires_at_unix_ms,
        listen_addrs,
    })
}

pub(crate) async fn lan_pairing_join_impl(
    state: &AppState,
    addr: String,
    pairing_code: String,
) -> Result<LanPairingJoinResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    let ctx = LanSyncCtx::from_state(state);
    // 须已初始化同步空间。
    let (identity, peers_file) = build_pairing_identity(&ctx)?;

    let target: SocketAddr = addr
        .trim()
        .parse()
        .map_err(|_| LanSyncError::new(LanSyncErrorCode::InvalidInput))?;
    if !is_allowed_lan_ip(target.ip(), peers_file.config.allow_loopback_test)
        || !is_valid_lan_port(target.port(), peers_file.config.allow_loopback_test)
    {
        return Err(LanSyncError::new(LanSyncErrorCode::InvalidInput));
    }
    let clean_pin = Zeroizing::new(pairing_code.trim().to_string());
    if clean_pin.len() != PAIR_PIN_LEN || !clean_pin.bytes().all(|b| b.is_ascii_digit()) {
        return Err(LanSyncError::new(LanSyncErrorCode::PairingInvalidCode));
    }

    let _pair_op = ctx.lan_sync.pairing_op_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;

    let mut pairing_cancel_rx = {
        let mut sec = ctx.lan_sync.secrets.lock().unwrap_or_else(|e| e.into_inner());
        if ctx.app_lock.is_locked() {
            return Err(LanSyncError::app_locked());
        }
        // [M-5] 若已有活跃未过期配对会话，拒绝静默覆盖并返回 PairingBusy。
        let now_ms = unix_now_ms();
        let has_active_initiator = sec
            .initiator_session
            .as_ref()
            .is_some_and(|s| s.ensure_usable(now_ms).is_ok());
        let has_active_pending = sec
            .pending_pairing
            .as_ref()
            .is_some_and(|p| now_ms < p.expires_at_unix_ms);
        if has_active_initiator || has_active_pending {
            return Err(LanSyncError::new(LanSyncErrorCode::PairingBusy));
        }
        if let Some(mut expired) = sec.initiator_session.take() {
            expired.destroy();
        }
        drop(sec.pending_pairing.take());
        ctx.lan_sync.reset_pairing_cancel_signal()
    };
    let mut cancel_rx = ctx.lan_sync.cancel_tx.subscribe();

    // [I-8] TcpStream::connect 包入 select! 响应取消与锁屏。
    let mut stream = tokio::select! {
        _ = wait_cancelled(&mut pairing_cancel_rx) => {
            return Err(LanSyncError::new(LanSyncErrorCode::Aborted));
        }
        _ = wait_cancelled(&mut cancel_rx) => {
            return Err(LanSyncError::app_locked());
        }
        r = timeout(LAN_CONNECT_TIMEOUT, TcpStream::connect(target)) => {
            r.map_err(|_| LanSyncError::new(LanSyncErrorCode::LanUnreachable))?
                .map_err(|_| LanSyncError::new(LanSyncErrorCode::LanUnreachable))?
        }
    };
    let _ = stream.set_nodelay(true);

    let pending_res = tokio::select! {
        _ = wait_cancelled(&mut pairing_cancel_rx) => {
            return Err(LanSyncError::new(LanSyncErrorCode::Aborted));
        }
        _ = wait_cancelled(&mut cancel_rx) => {
            return Err(LanSyncError::app_locked());
        }
        r = responder_run_p1_to_p5(&mut stream, &clean_pin, &identity, Some(target.to_string())) => r,
    };

    let pending = match pending_res {
        Ok(p) => p,
        Err(err) => {
            ctx.lan_sync
                .set_last_error(Some(err.as_code().to_string()));
            return Err(err.into());
        }
    };

    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;

    let session_id = Uuid::new_v4();
    let sas_code = pending.sas.formatted_code();
    let sas_words = pending.sas.words.clone();
    let peer_display_name = pending.peer_entry.display_name.clone();
    let peer_device_id = pending.peer_entry.device_id;

    {
        let mut sec = ctx.lan_sync.secrets.lock().unwrap_or_else(|e| e.into_inner());
        // [I-8] 在 secrets 锁内二次确认未锁屏。
        if ctx.app_lock.is_locked() {
            drop(pending);
            drop(stream);
            return Err(LanSyncError::app_locked());
        }
        sec.pending_pairing = Some(PendingPairingSlot {
            session_id,
            role: PairingRole::Responder,
            pending,
            stream,
            sas_code: sas_code.clone(),
            sas_words: sas_words.clone(),
            peer_display_name: peer_display_name.clone(),
            peer_device_id,
            expires_at_unix_ms: unix_now_ms().saturating_add(LAN_PAIR_CONFIRM_TTL_MS),
        });
    }
    ctx.lan_sync.set_last_error(None);

    Ok(LanPairingJoinResultDto {
        session_id: session_id.hyphenated().to_string(),
        sas_code,
        sas_words,
        peer_display_name,
        peer_device_id: peer_device_id.hyphenated().to_string(),
    })
}

pub(crate) async fn lan_pairing_confirm_impl(
    state: &AppState,
    session_id: String,
) -> Result<LanPairingConfirmResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    let wanted_id = Uuid::parse_str(session_id.trim())
        .map_err(|_| LanSyncError::new(LanSyncErrorCode::InvalidInput))?;
    let ctx = LanSyncCtx::from_state(state);
    let _pair_op = ctx.lan_sync.pairing_op_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;

    let (slot, mut pairing_cancel_rx) = {
        let mut sec = ctx.lan_sync.secrets.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut s) = sec.initiator_session.take() {
            s.destroy();
        }
        let Some(taken) = sec.pending_pairing.take() else {
            return Err(LanSyncError::new(LanSyncErrorCode::PairingExpired));
        };
        if taken.session_id != wanted_id {
            sec.pending_pairing = Some(taken);
            return Err(LanSyncError::new(LanSyncErrorCode::PairingSasMismatch));
        }
        if unix_now_ms() >= taken.expires_at_unix_ms {
            drop(taken);
            return Err(LanSyncError::new(LanSyncErrorCode::PairingExpired));
        }
        (taken, ctx.lan_sync.pairing_cancel_tx.subscribe())
    };

    let mut cancel_rx = ctx.lan_sync.cancel_tx.subscribe();
    let PendingPairingSlot {
        pending,
        mut stream,
        ..
    } = slot;

    let finish_res = tokio::select! {
        _ = wait_cancelled(&mut pairing_cancel_rx) => {
            return Err(LanSyncError::new(LanSyncErrorCode::Aborted));
        }
        _ = wait_cancelled(&mut cancel_rx) => {
            return Err(LanSyncError::app_locked());
        }
        r = pending.confirm_and_finish(&mut stream) => r,
    };
    drop(stream);
    let peer_entry = finish_res?;

    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;

    let _peers_guard = ctx.lan_sync.peers_file_lock.lock().await;
    let idx = load_index_required(&sync_index_path(&ctx.data_dir))?;
    if idx.monotone_revoked_devices.contains(&peer_entry.device_id) {
        return Err(LanSyncError::new(LanSyncErrorCode::PeerRevoked));
    }
    let path = ctx.lan_peers_path();
    let mut file = LanPeersFile::load_strict(&path)?.unwrap_or_default();
    let mut sanitized_entry = peer_entry.clone();
    // [BUG-1] 复核对端声明地址端口合法性，非法则置 None。
    if let Some(ref addr_str) = sanitized_entry.last_known_addr {
        let valid = addr_str
            .parse::<SocketAddr>()
            .is_ok_and(|sa| is_allowed_lan_ip(sa.ip(), file.config.allow_loopback_test)
                && is_valid_lan_port(sa.port(), file.config.allow_loopback_test));
        if !valid {
            sanitized_entry.last_known_addr = None;
        }
    }
    file.upsert_paired_peer(sanitized_entry.clone(), idx.device_id, idx.space_id)?;
    let epoch = file.lan_config_epoch;
    file.save_atomic(&path)?;
    ctx.mirror_lan_epoch(epoch);
    ctx.lan_sync.set_last_error(None);

    Ok(LanPairingConfirmResultDto {
        peer: LanPeerDto::from(&sanitized_entry),
        lan_config_epoch: epoch,
    })
}

pub(crate) async fn lan_pairing_cancel_impl(
    state: &AppState,
    session_id: Option<String>,
) -> Result<(), LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    let wanted_id = match session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(
            Uuid::parse_str(raw).map_err(|_| LanSyncError::new(LanSyncErrorCode::InvalidInput))?,
        ),
        None => None,
    };
    let ctx = LanSyncCtx::from_state(state);
    {
        let mut sec = ctx.lan_sync.secrets.lock().unwrap_or_else(|e| e.into_inner());
        // [M-5] 若指定 session_id 且与当前活跃会话不匹配，拒绝误取消其他会话。
        if let Some(wanted) = wanted_id {
            let active_id = sec
                .pending_pairing
                .as_ref()
                .map(|p| p.session_id)
                .or_else(|| sec.initiator_session.as_ref().map(|s| s.session_id()));
            if let Some(active) = active_id
                && active != wanted
            {
                return Err(LanSyncError::new(LanSyncErrorCode::PairingSasMismatch));
            }
        }
        let _ = ctx.lan_sync.pairing_cancel_tx.send_replace(true);
        if let Some(mut session) = sec.initiator_session.take() {
            session.destroy();
        }
        drop(sec.pending_pairing.take());
    }
    Ok(())
}

pub(crate) async fn lan_peer_revoke_impl(
    state: &AppState,
    device_id: String,
) -> Result<LanPeerRevokeResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    let peer_id = Uuid::parse_str(device_id.trim())
        .map_err(|_| LanSyncError::new(LanSyncErrorCode::InvalidInput))?;
    let ctx = LanSyncCtx::from_state(state);

    let _sync_guard = ctx.sync_lock.lock().await;
    let _peers_guard = ctx.lan_sync.peers_file_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;

    let peers_path = ctx.lan_peers_path();
    let idx_path = sync_index_path(&ctx.data_dir);
    let mut peers_file = LanPeersFile::load_strict(&peers_path)?.unwrap_or_default();
    let mut idx = load_index_required(&idx_path)?;

    let Some(peer_pubkey_b64) = peers_file
        .find_peer(peer_id)
        .map(|p| p.ed25519_pubkey_b64.clone())
    else {
        return Err(LanSyncError::new(LanSyncErrorCode::InvalidInput));
    };

    let now_ms = unix_now_ms();
    let newly_revoked = peers_file.revoke_peer(peer_id, now_ms);
    // 双写：monotone_revoked_devices AND manifest.revoked_devices（便于云端传播吊销！）。
    idx.monotone_revoked_devices.insert(peer_id);
    if !idx
        .manifest
        .revoked_devices
        .iter()
        .any(|r| r.device_id == peer_id)
    {
        idx.manifest.revoked_devices.push(RevokedDeviceEntry {
            device_id: peer_id,
            ed25519_pubkey_b64: peer_pubkey_b64,
            revoked_at_unix_ms: now_ms,
        });
    }
    let epoch = if newly_revoked {
        peers_file.lan_config_epoch
    } else {
        peers_file.bump_epoch()
    };

    idx.save_atomic(&idx_path)?;
    peers_file.save_atomic(&peers_path)?;
    ctx.mirror_lan_epoch(epoch);

    let disconnected_active_session = ctx
        .lan_sync
        .disconnect_peer_sessions(peer_id, CloseReason::Revoked);

    Ok(LanPeerRevokeResultDto {
        device_id: peer_id.hyphenated().to_string(),
        revoked_at_unix_ms: now_ms,
        lan_config_epoch: epoch,
        disconnected_active_session,
    })
}

pub(crate) async fn lan_sync_now_impl(
    state: &AppState,
    peer_device_id: Option<String>,
) -> Result<LanSyncRunResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    let ctx = LanSyncCtx::from_state(state);
    let _idx = load_index_required(&sync_index_path(&ctx.data_dir))?;
    let peers_file = LanPeersFile::load_strict(&ctx.lan_peers_path())?.unwrap_or_default();
    if !peers_file.config.enabled {
        return Err(LanSyncError::new(LanSyncErrorCode::LanDisabled));
    }

    let filter_id = match peer_device_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(
            Uuid::parse_str(raw).map_err(|_| LanSyncError::new(LanSyncErrorCode::InvalidInput))?,
        ),
        None => None,
    };

    let targets: Vec<(DeviceId, SocketAddr)> = peers_file
        .peers
        .iter()
        .filter(|p| !p.revoked && filter_id.is_none_or(|wanted| p.device_id == wanted))
        .filter_map(|p| {
            let addr = p
                .last_known_addr
                .as_deref()
                .and_then(|s| s.parse::<SocketAddr>().ok())?;
            Some((p.device_id, addr))
        })
        .collect();

    if targets.is_empty() {
        if let Some(wanted) = filter_id {
            if peers_file.find_peer(wanted).is_some_and(|p| p.revoked) {
                return Err(LanSyncError::new(LanSyncErrorCode::PeerRevoked));
            }
            return Err(LanSyncError::new(LanSyncErrorCode::LanUnreachable));
        }
        return Ok(LanSyncRunResultDto {
            status: LanSyncRunStatusDto::Success,
            peer_results: Vec::new(),
            pushed_count: 0,
            pulled_count: 0,
            conflict_count: 0,
            failed_count: 0,
            vault_locked_skipped_credentials: false,
            error_code: None,
        });
    }

    let mut peer_results = Vec::with_capacity(targets.len());
    let mut pushed_count = 0usize;
    let mut pulled_count = 0usize;
    let mut conflict_count = 0usize;
    let mut failed_count = 0usize;
    let mut vault_locked_skipped_credentials = false;
    let mut last_error: Option<String> = None;
    let mut any_ok = false;
    let mut any_fail = false;

    for (pid, addr) in targets {
        match run_outbound_sync_to_peer(&ctx, pid, addr, peers_file.config.allow_loopback_test, false).await {
            Ok(res) => {
                pushed_count += res.pushed_count;
                pulled_count += res.pulled_count;
                conflict_count += res.conflict_count;
                failed_count += res.failed_count;
                vault_locked_skipped_credentials |= res.vault_locked_skipped_credentials;
                if let Some(ref c) = res.error_code {
                    last_error = Some(c.clone());
                }
                match res.status {
                    LanSyncRunStatusDto::Success => any_ok = true,
                    LanSyncRunStatusDto::PartialSuccess => {
                        any_ok = true;
                        any_fail = true;
                    }
                    LanSyncRunStatusDto::VaultLocked => {
                        vault_locked_skipped_credentials = true;
                    }
                    _ => any_fail = true,
                }
                peer_results.push(res);
            }
            Err(err) => {
                if peer_results.is_empty() && filter_id.is_some() {
                    return Err(err);
                }
                any_fail = true;
                failed_count += 1;
                last_error = Some(err.code.as_str().to_string());
                peer_results.push(LanSyncPeerResultDto {
                    peer_device_id: pid.hyphenated().to_string(),
                    status: LanSyncRunStatusDto::Failed,
                    pushed_count: 0,
                    pulled_count: 0,
                    conflict_count: 0,
                    failed_count: 1,
                    missing_or_corrupt_count: 0,
                    vault_locked_skipped_credentials: false,
                    error_code: Some(err.code.as_str().to_string()),
                });
            }
        }
    }

    let status = if any_ok && any_fail {
        LanSyncRunStatusDto::PartialSuccess
    } else if any_fail {
        LanSyncRunStatusDto::Failed
    } else if vault_locked_skipped_credentials && pushed_count == 0 && pulled_count == 0 {
        LanSyncRunStatusDto::VaultLocked
    } else {
        LanSyncRunStatusDto::Success
    };

    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    Ok(LanSyncRunResultDto {
        status,
        peer_results,
        pushed_count,
        pulled_count,
        conflict_count,
        failed_count,
        vault_locked_skipped_credentials,
        error_code: last_error,
    })
}

pub(crate) async fn lan_peers_reset_corrupt_impl(
    state: &AppState,
    confirmation: String,
) -> Result<LanPeersResetResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    if !is_reset_confirm_valid(&confirmation) {
        return Err(LanSyncError::new(LanSyncErrorCode::ConfirmationMismatch));
    }
    // 强制先校验 ensure_sync_not_running！
    ensure_sync_not_running(state)?;
    let _peers_guard = state.lan_sync.peers_file_lock.lock().await;
    // 停用 LAN 监听与配对会话。
    state.lan_sync.stop_listeners_nonblocking();

    let path = lan_peers_path(&state.data_dir);
    let backup_path = LanPeersFile::reset_corrupt_with_backup(&path)?;
    // 注意：绝不清除 local_sync_index.json 中的 monotone_revoked_devices 吊销集合！
    let next_epoch = state.lan_config_epoch.fetch_add(1, Ordering::AcqRel) + 1;
    let backup_suffix = backup_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("lan_peers.json.bak-corrupt")
        .to_string();

    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    Ok(LanPeersResetResultDto {
        backup_suffix,
        lan_config_epoch: next_epoch,
    })
}

/// 清理已吊销且已在 `local_sync_index.json.monotone_revoked_devices` 确认的历史条目
/// （绝不修改 `monotone_revoked_devices`，锁序 `sync_lock -> peers_file_lock`）。
pub(crate) async fn lan_peers_prune_revoked_impl(
    state: &AppState,
) -> Result<LanPeersPruneResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    let ctx = LanSyncCtx::from_state(state);
    let _sync_guard = ctx.sync_lock.lock().await;
    let _peers_guard = ctx.lan_sync.peers_file_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;

    let idx = load_index_required(&sync_index_path(&ctx.data_dir))?;
    let path = ctx.lan_peers_path();
    let Some(mut file) = LanPeersFile::load_strict(&path)? else {
        return Ok(LanPeersPruneResultDto {
            pruned_count: 0,
            lan_config_epoch: ctx.effective_lan_epoch(0),
        });
    };
    let pruned_count = file.prune_revoked_confirmed(&idx.monotone_revoked_devices);
    let epoch = if pruned_count > 0 {
        file.save_atomic(&path)?;
        ctx.mirror_lan_epoch(file.lan_config_epoch)
    } else {
        ctx.effective_lan_epoch(file.lan_config_epoch)
    };
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    Ok(LanPeersPruneResultDto {
        pruned_count,
        lan_config_epoch: epoch,
    })
}

// —— 精确 10 个 Tauri IPC 命令（全部纳入 APP_LOCK_GATED_COMMANDS，入口显式调用 ensure_unlocked()） ——

#[tauri::command]
pub async fn lan_sync_status(state: State<'_, AppState>) -> Result<LanSyncStatusDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    lan_sync_status_impl(&state).await
}

#[tauri::command]
pub async fn lan_sync_set_config(
    state: State<'_, AppState>,
    enabled: bool,
    auto_sync: bool,
    listen_port: u16,
    allow_loopback_test: bool,
) -> Result<LanSyncStatusDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    lan_sync_set_config_impl(&state, enabled, auto_sync, listen_port, allow_loopback_test).await
}

#[tauri::command]
pub async fn lan_pairing_start(
    state: State<'_, AppState>,
) -> Result<LanPairingStartResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    lan_pairing_start_impl(&state).await
}

#[tauri::command]
pub async fn lan_pairing_join(
    state: State<'_, AppState>,
    addr: String,
    pairing_code: String,
) -> Result<LanPairingJoinResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    lan_pairing_join_impl(&state, addr, pairing_code).await
}

#[tauri::command]
pub async fn lan_pairing_confirm(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<LanPairingConfirmResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    lan_pairing_confirm_impl(&state, session_id).await
}

#[tauri::command]
pub async fn lan_pairing_cancel(
    state: State<'_, AppState>,
    session_id: Option<String>,
) -> Result<(), LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    lan_pairing_cancel_impl(&state, session_id).await
}

#[tauri::command]
pub async fn lan_peer_revoke(
    state: State<'_, AppState>,
    device_id: String,
) -> Result<LanPeerRevokeResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    lan_peer_revoke_impl(&state, device_id).await
}

#[tauri::command]
pub async fn lan_sync_now(
    state: State<'_, AppState>,
    peer_device_id: Option<String>,
) -> Result<LanSyncRunResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    lan_sync_now_impl(&state, peer_device_id).await
}

#[tauri::command]
pub async fn lan_peers_reset_corrupt(
    state: State<'_, AppState>,
    confirmation: String,
) -> Result<LanPeersResetResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    lan_peers_reset_corrupt_impl(&state, confirmation).await
}

#[tauri::command]
pub async fn lan_peers_prune_revoked(
    state: State<'_, AppState>,
) -> Result<LanPeersPruneResultDto, LanSyncError> {
    state
        .ensure_unlocked()
        .map_err(|_| LanSyncError::app_locked())?;
    lan_peers_prune_revoked_impl(&state).await
}

// —— Task 2 完整测试套件（零空壳，全部真实回环/磁盘/锁屏验证） ——

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_lock::{APP_LOCK_ALLOWLIST, APP_LOCK_GATED_COMMANDS};
    use tk_core::app_lock::{
        APP_LOCK_PBKDF2_ITERATIONS, APP_LOCK_SCHEMA_VERSION, AppLockFile, AppLockKdf,
        save_app_lock_atomic,
    };
    use tk_core::credentials::CredentialStore;
    use tk_core::model::Bookmark;
    use tk_core::settings::{SettingsFile, ThemeSetting};
    use tk_core::sync::crypto::{
        DeviceKeypair, KdfParams, default_key_protector, random_bytes, random_space_id,
        wrap_root_key_verified, WrapPurpose,
    };
    use tk_core::sync::model::{
        DeviceEntry, LOCAL_SYNC_INDEX_SCHEMA_VERSION, LocalSyncIndex, SPACE_PROTOCOL_VERSION,
        SpaceManifest,
    };
    use tk_core::sync::replicas::{SYNC_REPLICAS_FILE_NAME, SYNC_REPLICAS_SCHEMA_VERSION};

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "tktermial-lan-task2-{label}-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn init_locked_app(state: &AppState) {
        let file = AppLockFile {
            schema_version: APP_LOCK_SCHEMA_VERSION,
            enabled: true,
            kdf: AppLockKdf::Pbkdf2HmacSha256,
            idle_timeout_minutes: 15,
            lock_on_startup: false,
            lock_vault_on_lock: false,
            salt_b64: encode_base64_standard(&[7u8; 16]),
            hash_b64: encode_base64_standard(&[9u8; 32]),
            iterations: APP_LOCK_PBKDF2_ITERATIONS,
            updated_at_unix_ms: 1_700_000_000_000,
            failed_attempts: 0,
            cooldown_until_unix_ms: None,
        };
        save_app_lock_atomic(&state.data_dir.join("app_lock.json"), &file).expect("save app_lock");
        state.app_lock.seed_file_for_test(file, true, false);
    }

    struct SpaceSeed {
        space_id: Uuid,
        root_key: [u8; KEY_LEN],
        salt: [u8; 16],
        kdf_params: KdfParams,
        pw_wrapped: Vec<u8>,
        rec_wrapped: Vec<u8>,
    }

    fn create_space_seed() -> SpaceSeed {
        let space_id = random_space_id().expect("space_id");
        let root_key = random_bytes::<KEY_LEN>().expect("root_key");
        let salt = random_bytes::<16>().expect("salt");
        let kdf_params = KdfParams::default_production();
        let kek_pw = random_bytes::<KEY_LEN>().expect("kek_pw");
        let kek_rec = random_bytes::<KEY_LEN>().expect("kek_rec");
        let pw_wrapped =
            wrap_root_key_verified(&kek_pw, &root_key, space_id, WrapPurpose::Passphrase, 1)
                .expect("wrap pw");
        let rec_wrapped =
            wrap_root_key_verified(&kek_rec, &root_key, space_id, WrapPurpose::Recovery, 1)
                .expect("wrap rec");
        SpaceSeed {
            space_id,
            root_key,
            salt,
            kdf_params,
            pw_wrapped: pw_wrapped.to_vec(),
            rec_wrapped: rec_wrapped.to_vec(),
        }
    }

    fn seed_device_index(data_dir: &Path, seed: &SpaceSeed, display_name: &str) -> (DeviceId, [u8; 32]) {
        let device_id = Uuid::new_v4();
        let kp = DeviceKeypair::generate().expect("generate keypair");
        let pubkey = kp.public_key();
        let pkcs8 = kp.pkcs8_bytes();
        let protector = default_key_protector();
        let sealed_rk = protector.seal(&seed.root_key).expect("seal rk");
        let sealed_pk = protector.seal(pkcs8).expect("seal pk");
        let device_pubkey_b64 = encode_base64_standard(&pubkey);
        let manifest = SpaceManifest {
            space_id: seed.space_id,
            protocol_version: SPACE_PROTOCOL_VERSION,
            key_epoch: 1,
            kdf_params: seed.kdf_params.clone(),
            salt: seed.salt,
            passphrase_wrapped_root_key: seed.pw_wrapped.clone(),
            recovery_wrapped_root_key: seed.rec_wrapped.clone(),
            created_at_unix_ms: 1_700_000_000_000,
            credential_sync_enabled: true,
            device_registry: vec![DeviceEntry {
                device_id,
                display_name: display_name.to_string(),
                ed25519_pubkey_b64: device_pubkey_b64.clone(),
                added_at_unix_ms: 1_700_000_000_000,
            }],
            revoked_devices: Vec::new(),
            transfer_history_cleared_at_unix_ms: None,
            command_history_cleared_at_unix_ms: None,
        };
        let idx = LocalSyncIndex {
            schema_version: LOCAL_SYNC_INDEX_SCHEMA_VERSION,
            space_id: seed.space_id,
            device_id,
            device_display_name: display_name.to_string(),
            device_pubkey_b64,
            key_epoch: 1,
            sealed_root_key_b64: encode_base64_standard(&sealed_rk),
            previous_sealed_root_keys: BTreeMap::new(),
            sealed_device_privkey_b64: encode_base64_standard(&sealed_pk),
            manifest,
            lamport_clock: 0,
            self_manifest_seq: 0,
            space_etag: None,
            self_manifest_etag: None,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            records: BTreeMap::new(),
            replica_cursors: BTreeMap::new(),
            dirty_queue: BTreeSet::new(),
            conflicts: Vec::new(),
            replica_config_epoch: 0,
            replica_states: BTreeMap::new(),
            remote_device_fingerprints: BTreeMap::new(),
            remote_device_fingerprints_updated_at: BTreeMap::new(),
            last_sync_error: None,
        };
        idx.save_atomic(&sync_index_path(data_dir)).expect("save idx");
        (device_id, pubkey)
    }

    fn pick_free_port() -> u16 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        drop(listener);
        port
    }

    #[tokio::test]
    async fn all_10_lan_commands_reject_when_app_locked() {
        let dir = make_temp_dir("locked-gate");
        let state = AppState::init(&dir).expect("init state");
        init_locked_app(&state);

        assert_eq!(APP_LOCK_ALLOWLIST.len(), 10);
        assert_eq!(APP_LOCK_GATED_COMMANDS.len(), 159);
        for name in [
            "lan_sync_status",
            "lan_sync_set_config",
            "lan_pairing_start",
            "lan_pairing_join",
            "lan_pairing_confirm",
            "lan_pairing_cancel",
            "lan_peer_revoke",
            "lan_sync_now",
            "lan_peers_reset_corrupt",
            "lan_peers_prune_revoked",
        ] {
            assert!(APP_LOCK_GATED_COMMANDS.contains(&name), "missing {name}");
        }

        assert_eq!(
            lan_sync_status_impl(&state).await.unwrap_err().code,
            LanSyncErrorCode::AppLocked
        );
        assert_eq!(
            lan_sync_set_config_impl(&state, true, true, 47890, false)
                .await
                .unwrap_err()
                .code,
            LanSyncErrorCode::AppLocked
        );
        assert_eq!(
            lan_pairing_start_impl(&state).await.unwrap_err().code,
            LanSyncErrorCode::AppLocked
        );
        assert_eq!(
            lan_pairing_join_impl(&state, "127.0.0.1:47890".into(), "123456".into())
                .await
                .unwrap_err()
                .code,
            LanSyncErrorCode::AppLocked
        );
        assert_eq!(
            lan_pairing_confirm_impl(&state, Uuid::new_v4().to_string())
                .await
                .unwrap_err()
                .code,
            LanSyncErrorCode::AppLocked
        );
        assert_eq!(
            lan_pairing_cancel_impl(&state, None).await.unwrap_err().code,
            LanSyncErrorCode::AppLocked
        );
        assert_eq!(
            lan_peer_revoke_impl(&state, Uuid::new_v4().to_string())
                .await
                .unwrap_err()
                .code,
            LanSyncErrorCode::AppLocked
        );
        assert_eq!(
            lan_sync_now_impl(&state, None).await.unwrap_err().code,
            LanSyncErrorCode::AppLocked
        );
        assert_eq!(
            lan_peers_reset_corrupt_impl(&state, "RESET".into())
                .await
                .unwrap_err()
                .code,
            LanSyncErrorCode::AppLocked
        );
        assert_eq!(
            lan_peers_prune_revoked_impl(&state)
                .await
                .unwrap_err()
                .code,
            LanSyncErrorCode::AppLocked
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn status_never_echoes_pairing_code_and_on_app_lock_destroys_state() {
        let dir = make_temp_dir("status-no-pin");
        let state = AppState::init(&dir).expect("init state");
        let seed = create_space_seed();
        seed_device_index(&dir, &seed, "Alpha");
        let port = pick_free_port();

        lan_sync_set_config_impl(&state, true, true, port, true)
            .await
            .expect("enable lan");
        let start = lan_pairing_start_impl(&state).await.expect("start pairing");
        assert_eq!(start.pairing_code.len(), 6);
        assert!(!format!("{start:?}").contains(&start.pairing_code));

        let status = lan_sync_status_impl(&state).await.expect("status");
        let json = serde_json::to_string(&status).expect("serialize status");
        assert!(!json.contains("pairingCode"));
        assert!(!json.contains(&start.pairing_code));
        assert_eq!(status.pairing.stage, LanPairingStageDto::WaitingPeer);
        assert!(state.lan_sync.has_any_pairing_state());

        // 注册一个模拟活跃 TCP 会话并触发非阻塞 on_app_lock()。
        let peer_id = Uuid::new_v4();
        let mut peer_rx = state
            .lan_sync
            .register_active_session(peer_id, ActiveSessionDirection::Outbound);
        assert_eq!(state.lan_sync.active_session_count(), 1);

        let before = Instant::now();
        state.lan_sync.on_app_lock();
        assert!(before.elapsed() < Duration::from_millis(200));
        assert!(!state.lan_sync.has_any_pairing_state());
        assert_eq!(state.lan_sync.active_session_count(), 0);
        assert_eq!(*peer_rx.borrow_and_update(), Some(CloseReason::AppLocked));
        assert!(*state.lan_sync.cancel_tx.borrow());

        state.lan_sync.stop_listeners_nonblocking();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn pairing_sync_end_to_end_vault_locked_and_setting_i1() {
        let dir_a = make_temp_dir("e2e-a");
        let dir_b = make_temp_dir("e2e-b");
        let state_a = AppState::init(&dir_a).expect("init a");
        let state_b = AppState::init(&dir_b).expect("init b");
        let seed = create_space_seed();
        let (dev_a, _pk_a) = seed_device_index(&dir_a, &seed, "Desk-A");
        let (dev_b, _pk_b) = seed_device_index(&dir_b, &seed, "Desk-B");

        // A 放一个书签、一个非默认设置（含时间戳）、并开启解锁态凭证库。
        let bm = Bookmark {
            id: Uuid::new_v4(),
            name: String::from("Prod-SSH"),
            group_id: None,
            host: String::from("10.0.0.5"),
            port: 22,
            username: String::from("root"),
            credential_id: None,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        };
        state_a.bookmarks.upsert(bm.clone()).expect("upsert bm");
        let mut settings_a = SettingsFile::default();
        settings_a.values.theme = ThemeSetting::Light;
        settings_a
            .field_updated_at_unix_ms
            .insert(String::from("theme"), now_unix_ms_u128() as u64);
        write_bytes_atomic(
            &dir_a.join(SETTINGS_FILE_NAME),
            &serde_json::to_vec_pretty(&settings_a).unwrap(),
        )
        .expect("write settings a");
        let cred_store_a = CredentialStore::create_machine(&dir_a.join("vault.json"))
            .expect("create vault a");
        {
            let mut slot = state_a.vault.lock().unwrap();
            *slot = VaultSlot::Unlocked {
                store: Arc::new(cred_store_a),
                index: Vec::new(),
            };
        }
        // B 保持 vault 锁库态（vault.json 存在但 VaultSlot::Locked）。
        std::fs::write(dir_b.join("vault.json"), b"{}").expect("seed locked vault file b");
        {
            let mut slot = state_b.vault.lock().unwrap();
            *slot = VaultSlot::Locked;
        }

        let port_a = pick_free_port();
        let port_b = pick_free_port();
        lan_sync_set_config_impl(&state_a, true, false, port_a, true)
            .await
            .expect("enable a");
        lan_sync_set_config_impl(&state_b, true, false, port_b, true)
            .await
            .expect("enable b");

        // 1. 配对流程：A start -> B join -> 双端 await confirm。
        let start = lan_pairing_start_impl(&state_a).await.expect("start a");
        let join = match lan_pairing_join_impl(
            &state_b,
            format!("127.0.0.1:{port_a}"),
            start.pairing_code.clone(),
        )
        .await
        {
            Ok(j) => j,
            Err(err) => {
                let st_a = lan_sync_status_impl(&state_a).await.ok();
                panic!("join b failed: {err:?}; st_a={st_a:?}");
            }
        };
        // 等待 A 侧进入 AwaitingConfirm。
        for _ in 0..50 {
            let st_a = lan_sync_status_impl(&state_a).await.unwrap();
            if st_a.pairing.stage == LanPairingStageDto::AwaitingConfirm {
                assert_eq!(st_a.pairing.sas_code.as_deref(), Some(join.sas_code.as_str()));
                assert_eq!(st_a.pairing.sas_words.as_ref(), Some(&join.sas_words));
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // 配对确认前双端 lan_peers.json 均零落盘该对端！
        let before_a = LanPeersFile::load_strict(&lan_peers_path(&dir_a)).unwrap().unwrap();
        let before_b = LanPeersFile::load_strict(&lan_peers_path(&dir_b)).unwrap().unwrap();
        assert!(before_a.peers.is_empty());
        assert!(before_b.peers.is_empty());

        let (confirm_a, confirm_b) = tokio::join!(
            lan_pairing_confirm_impl(&state_a, start.session_id.clone()),
            lan_pairing_confirm_impl(&state_b, join.session_id.clone()),
        );
        let confirm_a = confirm_a.expect("confirm a");
        let confirm_b = confirm_b.expect("confirm b");
        assert_eq!(confirm_a.peer.device_id, dev_b.hyphenated().to_string());
        assert_eq!(confirm_b.peer.device_id, dev_a.hyphenated().to_string());
        assert!(!state_a.lan_sync.has_any_pairing_state());
        assert!(!state_b.lan_sync.has_any_pairing_state());

        // [BUG-1] 断言 A 保存的 B.last_known_addr 精确等于 B 的真实监听端口 127.0.0.1:<port_b>（而非随机临时源端口！）。
        let expected_b_addr = format!("127.0.0.1:{port_b}");
        let expected_a_addr = format!("127.0.0.1:{port_a}");
        let after_pair_a = LanPeersFile::load_strict(&lan_peers_path(&dir_a)).unwrap().unwrap();
        let after_pair_b = LanPeersFile::load_strict(&lan_peers_path(&dir_b)).unwrap().unwrap();
        assert_eq!(
            after_pair_a.find_peer(dev_b).unwrap().last_known_addr.as_deref(),
            Some(expected_b_addr.as_str())
        );
        assert_eq!(
            after_pair_b.find_peer(dev_a).unwrap().last_known_addr.as_deref(),
            Some(expected_a_addr.as_str())
        );

        // 2a. [BUG-1] A 主动向 B 发起 A -> B 同步（之前因存了临时源端口恒报 lan_unreachable！）。
        let sync_a_to_b = lan_sync_now_impl(&state_a, Some(dev_b.hyphenated().to_string()))
            .await
            .expect("sync a->b");
        assert_eq!(sync_a_to_b.status, LanSyncRunStatusDto::Success);
        assert!(sync_a_to_b.pushed_count >= 2);
        // 等待 B 侧入站 Phase C 事务提交落盘并更新内存（A 收到 Close(Normal) 返回时 B 可能仍在写盘）。
        let mut b_committed = false;
        for _ in 0..100 {
            if state_b.bookmarks.list().iter().any(|b| b.id == bm.id)
                && settings::load(&dir_b.join(SETTINGS_FILE_NAME)).file.values.theme
                    == ThemeSetting::Light
            {
                b_committed = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(b_committed, "expected B inbound Phase C to commit bookmark and Light theme");
        // 等待 B 释放 sync_run_in_flight 后再发起反向 B -> A 同步。
        for _ in 0..100 {
            if !state_b.sync_run_in_flight.load(Ordering::Acquire) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // 2b. 反向 B -> A 同步（B 锁库态）并确认 A 中 B 的 last_known_addr 仍为 127.0.0.1:<port_b>！
        let sync_b_to_a = lan_sync_now_impl(&state_b, Some(dev_a.hyphenated().to_string()))
            .await
            .expect("sync b->a");
        assert_eq!(sync_b_to_a.peer_results.len(), 1);
        assert!(sync_b_to_a.vault_locked_skipped_credentials);
        let after_sync_a = LanPeersFile::load_strict(&lan_peers_path(&dir_a)).unwrap().unwrap();
        assert_eq!(
            after_sync_a.find_peer(dev_b).unwrap().last_known_addr.as_deref(),
            Some(expected_b_addr.as_str())
        );

        // 验证 replica_states 键格式冻结为 "lan:<peer_device_id>" 且 self_manifest_seq 单调递增。
        let idx_b = LocalSyncIndex::load_strict(&sync_index_path(&dir_b)).unwrap().unwrap();
        let expected_key = format!("lan:{}", dev_a.hyphenated());
        assert!(idx_b.replica_states.contains_key(&expected_key));
        assert!(idx_b.self_manifest_seq >= 1);

        // 3. 吊销 A：验证双写 monotone_revoked_devices + manifest.revoked_devices 且重连被拒。
        let rev = lan_peer_revoke_impl(&state_b, dev_a.hyphenated().to_string())
            .await
            .expect("revoke a on b");
        assert_eq!(rev.device_id, dev_a.hyphenated().to_string());
        let idx_b_after = LocalSyncIndex::load_strict(&sync_index_path(&dir_b)).unwrap().unwrap();
        assert!(idx_b_after.monotone_revoked_devices.contains(&dev_a));
        assert!(
            idx_b_after
                .manifest
                .revoked_devices
                .iter()
                .any(|r| r.device_id == dev_a)
        );
        let err = lan_sync_now_impl(&state_b, Some(dev_a.hyphenated().to_string()))
            .await
            .unwrap_err();
        assert_eq!(err.code, LanSyncErrorCode::PeerRevoked);

        state_a.lan_sync.stop_listeners_nonblocking();
        state_b.lan_sync.stop_listeners_nonblocking();
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn inbound_busy_and_glare_tiebreaker() {
        let dir_s = make_temp_dir("busy-s");
        let dir_c = make_temp_dir("busy-c");
        let state_s = AppState::init(&dir_s).expect("init s");
        let state_c = AppState::init(&dir_c).expect("init c");
        let seed = create_space_seed();
        let (dev_s, pk_s) = seed_device_index(&dir_s, &seed, "Srv");
        let (dev_c, pk_c) = seed_device_index(&dir_c, &seed, "Cli");

        // 预配对双方。
        let port_s = pick_free_port();
        let mut peers_s = LanPeersFile::default_new();
        peers_s.config = LanConfig {
            enabled: true,
            auto_sync: false,
            listen_port: port_s,
            allow_loopback_test: true,
        };
        peers_s
            .upsert_paired_peer(
                LanPeerEntry::new_paired(dev_c, seed.space_id, pk_c, "Cli".into(), 100, None),
                dev_s,
                seed.space_id,
            )
            .unwrap();
        peers_s.save_atomic(&lan_peers_path(&dir_s)).unwrap();

        let mut peers_c = LanPeersFile::default_new();
        peers_c.config = LanConfig {
            enabled: true,
            auto_sync: false,
            listen_port: pick_free_port(),
            allow_loopback_test: true,
        };
        peers_c
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    dev_s,
                    seed.space_id,
                    pk_s,
                    "Srv".into(),
                    100,
                    Some(format!("127.0.0.1:{port_s}")),
                ),
                dev_c,
                seed.space_id,
            )
            .unwrap();
        peers_c.save_atomic(&lan_peers_path(&dir_c)).unwrap();

        let ctx_s = LanSyncCtx::from_state(&state_s);
        apply_listener_lifecycle(&ctx_s, &peers_s.config)
            .await
            .expect("listen s");

        // 占用服务端 sync_run_in_flight，模拟正在进行同步。
        state_s.sync_run_in_flight.store(true, Ordering::Release);
        let err = lan_sync_now_impl(&state_c, Some(dev_s.hyphenated().to_string()))
            .await
            .unwrap_err();
        assert_eq!(err.code, LanSyncErrorCode::PeerBusy);
        state_s.sync_run_in_flight.store(false, Ordering::Release);

        // 验证 glare 破僵方向确定性。
        let (low, high) = if dev_s.as_bytes() < dev_c.as_bytes() {
            (dev_s, dev_c)
        } else {
            (dev_c, dev_s)
        };
        assert!(glare_should_keep_outbound(high, low));
        assert!(!glare_should_keep_outbound(low, high));

        state_s.lan_sync.stop_listeners_nonblocking();
        state_c.lan_sync.stop_listeners_nonblocking();
        let _ = std::fs::remove_dir_all(&dir_s);
        let _ = std::fs::remove_dir_all(&dir_c);
    }

    #[tokio::test]
    async fn reset_corrupt_checks_sync_not_running_preserves_revoked_and_rejects_unsupported() {
        let dir = make_temp_dir("reset-corrupt");
        let state = AppState::init(&dir).expect("init");
        let seed = create_space_seed();
        let (_self_id, _pk) = seed_device_index(&dir, &seed, "Self");
        let revoked_id = Uuid::new_v4();

        // 在 local_sync_index.json 写入一条已吊销设备。
        let mut idx = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        idx.monotone_revoked_devices.insert(revoked_id);
        idx.save_atomic(&sync_index_path(&dir)).unwrap();

        // 写入损坏的 lan_peers.json。
        std::fs::write(lan_peers_path(&dir), b"{not valid json").unwrap();

        // 确认词错误 -> confirmation_mismatch。
        assert_eq!(
            lan_peers_reset_corrupt_impl(&state, "WRONG".into())
                .await
                .unwrap_err()
                .code,
            LanSyncErrorCode::ConfirmationMismatch
        );

        // sync_run_in_flight == true -> 必须返回 busy！
        state.sync_run_in_flight.store(true, Ordering::Release);
        assert_eq!(
            lan_peers_reset_corrupt_impl(&state, "RESET".into())
                .await
                .unwrap_err()
                .code,
            LanSyncErrorCode::Busy
        );
        state.sync_run_in_flight.store(false, Ordering::Release);

        // 正常重置 -> 备份 .bak-corrupt-* 且保留 monotone_revoked_devices！
        let res = lan_peers_reset_corrupt_impl(&state, "重置".into())
            .await
            .expect("reset corrupt");
        assert!(res.backup_suffix.contains("lan_peers.json.bak-corrupt-"));
        assert!(!lan_peers_path(&dir).exists());
        assert!(dir.join(&res.backup_suffix).exists());
        let idx_after = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(idx_after.monotone_revoked_devices.contains(&revoked_id));

        // UnsupportedVersion 硬拒重置！
        std::fs::write(
            lan_peers_path(&dir),
            br#"{"schema_version":99,"lan_config_epoch":0,"config":{"enabled":false,"auto_sync":true,"listen_port":47890,"allow_loopback_test":false},"peers":[]}"#,
        )
        .unwrap();
        assert_eq!(
            lan_peers_reset_corrupt_impl(&state, "RESET".into())
                .await
                .unwrap_err()
                .code,
            LanSyncErrorCode::UnsupportedVersion
        );
        assert!(lan_peers_path(&dir).exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn phase_c_toctou_detects_lan_config_epoch_change_and_returns_conflict() {
        let dir = make_temp_dir("toctou-epoch");
        let state = AppState::init(&dir).expect("init");
        let seed = create_space_seed();
        let (_self_id, _pk) = seed_device_index(&dir, &seed, "Self");
        let peer_id = Uuid::new_v4();
        let peer_kp = DeviceKeypair::generate().unwrap();
        let ctx = LanSyncCtx::from_state(&state);

        let phase_a = capture_lan_phase_a(&ctx, peer_id, peer_kp.public_key())
            .await
            .expect("capture phase a");
        // 模拟 Phase B 期间 lan_config_epoch 变更（如配置修改/吊销/配对成功）。
        state.lan_config_epoch.fetch_add(1, Ordering::AcqRel);

        let idx = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        let wire = LanWireExchangeResult {
            merged_manifest: idx.manifest,
            peer_device_manifest_seq: 1,
            peer_device_manifest_hash: [0u8; 32],
            pulled: Vec::new(),
            served_record_ids: BTreeSet::new(),
            pushed_count: 0,
            missing_or_corrupt_count: 0,
            failed_count: 0,
            vault_locked_skipped_credentials: false,
            peer_vault_locked: false,
            clean_close: true,
        };
        let err = commit_lan_phase_c(&ctx, peer_id, None, &phase_a, wire)
            .await
            .unwrap_err();
        assert_eq!(err.code, LanSyncErrorCode::Conflict);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn c1_served_record_ids_and_dirty_queue_precise_advance() {
        let dir = make_temp_dir("c1-served");
        let state = AppState::init(&dir).expect("init");
        let seed = create_space_seed();
        let (self_id, _pk) = seed_device_index(&dir, &seed, "Self");
        let peer_id = Uuid::new_v4();
        let peer_kp = DeviceKeypair::generate().unwrap();

        let bm_accepted = Bookmark {
            id: Uuid::new_v4(),
            name: String::from("BM-Accept"),
            group_id: None,
            host: String::from("10.0.0.1"),
            port: 22,
            username: String::from("u"),
            credential_id: None,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        };
        let bm_served = Bookmark {
            id: Uuid::new_v4(),
            name: String::from("BM-Served"),
            group_id: None,
            host: String::from("10.0.0.2"),
            port: 22,
            username: String::from("u"),
            credential_id: None,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        };
        state.bookmarks.upsert(bm_accepted.clone()).unwrap();
        state.bookmarks.upsert(bm_served.clone()).unwrap();

        // 模拟本地已有 credential 脏记录待推，但对端 vault_locked == true。
        let cred_id = format!("credential:{}", Uuid::new_v4());
        let mut idx = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        idx.dirty_queue.insert(format!("bookmark:{}", bm_served.id));
        idx.dirty_queue.insert(cred_id.clone());
        idx.records.insert(
            format!("bookmark:{}", bm_accepted.id),
            LocalRecordMeta {
                kind: RecordKind::Bookmark,
                revision: Revision {
                    counter: 1,
                    device_id: self_id,
                },
                content_hash: compute_content_hash(&serde_json::to_vec(&bm_accepted).unwrap()),
                deleted: false,
                conflict_state: false,
            },
        );
        idx.save_atomic(&sync_index_path(&dir)).unwrap();

        let ctx = LanSyncCtx::from_state(&state);
        let mut phase_a = capture_lan_phase_a(&ctx, peer_id, peer_kp.public_key())
            .await
            .expect("phase a");
        // 往 advertised_pushes 中放入未发送的 credential 及已被远端更新的 bm_accepted。
        phase_a.advertised_pushes.push((
            cred_id.clone(),
            RecordKind::Credential,
            Revision {
                counter: 9,
                device_id: self_id,
            },
            [5u8; 32],
            false,
        ));
        let bm_accepted_id = format!("bookmark:{}", bm_accepted.id);
        phase_a.advertised_pushes.push((
            bm_accepted_id.clone(),
            RecordKind::Bookmark,
            Revision {
                counter: 2,
                device_id: self_id,
            },
            [1u8; 32],
            false,
        ));

        // 远端下发更高修订的新版本 bm_accepted。
        let mut remote_bm = bm_accepted.clone();
        remote_bm.name = String::from("BM-Accept-Remote");
        let remote_plain = Zeroizing::new(serde_json::to_vec(&remote_bm).unwrap());
        let remote_hash = compute_content_hash(&remote_plain);
        let remote_rev = Revision {
            counter: 50,
            device_id: peer_id,
        };
        let remote_ref = DeviceRecordRef {
            id: bm_accepted_id.clone(),
            kind: RecordKind::Bookmark,
            revision: remote_rev,
            content_hash: remote_hash,
            deleted: false,
            updated_at_unix_ms: now_unix_ms_i64(),
            key_epoch: 1,
            object_rel_path: engine::record_object_rel_path(
                RecordKind::Bookmark,
                &bm_accepted_id,
                remote_rev,
                &remote_hash,
            )
            .unwrap(),
        };

        let mut served_record_ids = BTreeSet::new();
        served_record_ids.insert(format!("bookmark:{}", bm_served.id));
        served_record_ids.insert(bm_accepted_id.clone());

        let idx_cur = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        let wire = LanWireExchangeResult {
            merged_manifest: idx_cur.manifest,
            peer_device_manifest_seq: 1,
            peer_device_manifest_hash: [0u8; 32],
            pulled: vec![(remote_ref, remote_plain)],
            served_record_ids,
            pushed_count: 2,
            missing_or_corrupt_count: 0,
            failed_count: 0,
            vault_locked_skipped_credentials: true,
            peer_vault_locked: true,
            clean_close: true,
        };
        commit_lan_phase_c(&ctx, peer_id, None, &phase_a, wire)
            .await
            .expect("phase c");

        let idx_after = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        // (a) AcceptRemote 记录必须保留远端新 rev/hash，不被 served_record_ids 的旧值回写！
        let accepted_meta = idx_after.records.get(&bm_accepted_id).expect("accepted meta");
        assert_eq!(accepted_meta.revision, remote_rev);
        assert_eq!(accepted_meta.content_hash, remote_hash);
        // bm_served 已实际推送 -> 从 dirty_queue 移除。
        assert!(!idx_after.dirty_queue.contains(&format!("bookmark:{}", bm_served.id)));
        // (b) 对端 vault_locked 跳过的凭证绝不推进 idx.records / pushed_hashes，且仍留在 dirty_queue！
        assert!(!idx_after.records.contains_key(&cred_id));
        assert!(idx_after.dirty_queue.contains(&cred_id));
        let rep_state = idx_after
            .replica_states
            .get(&lan_peer_replica_key(peer_id))
            .unwrap();
        assert!(!rep_state.pushed_hashes.contains_key(&cred_id));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn c2_discovery_edge_never_pollutes_other_peer_addr_or_backoff() {
        let dir = make_temp_dir("c2-multi-peer");
        let state = AppState::init(&dir).expect("init");
        let seed = create_space_seed();
        let (self_id, _pk) = seed_device_index(&dir, &seed, "Self");
        let (peer_a, pk_a) = (Uuid::new_v4(), DeviceKeypair::generate().unwrap().public_key());
        let (peer_b, pk_b) = (Uuid::new_v4(), DeviceKeypair::generate().unwrap().public_key());

        let addr_a: SocketAddr = format!("127.0.0.1:{}", pick_free_port()).parse().unwrap();
        let mut peers = LanPeersFile::default_new();
        peers.config = LanConfig {
            enabled: true,
            auto_sync: true,
            listen_port: pick_free_port(),
            allow_loopback_test: true,
        };
        peers
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    peer_a,
                    seed.space_id,
                    pk_a,
                    "Peer-A".into(),
                    100,
                    Some(addr_a.to_string()),
                ),
                self_id,
                seed.space_id,
            )
            .unwrap();
        peers
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    peer_b,
                    seed.space_id,
                    pk_b,
                    "Peer-B".into(),
                    100,
                    None,
                ),
                self_id,
                seed.space_id,
            )
            .unwrap();
        peers.save_atomic(&lan_peers_path(&dir)).unwrap();

        let ctx = LanSyncCtx::from_state(&state);
        // 仅收到 Peer A 地址的上线边沿（且不可达导致失败进入退避）。
        trigger_auto_sync_if_eligible(&ctx, Some(addr_a)).await;

        let after = LanPeersFile::load_strict(&lan_peers_path(&dir)).unwrap().unwrap();
        let entry_b = after.find_peer(peer_b).unwrap();
        assert!(entry_b.last_known_addr.is_none());
        let st = state.lan_sync.status.lock().unwrap();
        assert!(st.backoff_by_peer.contains_key(&peer_a));
        assert!(!st.backoff_by_peer.contains_key(&peer_b));
        drop(st);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn i1_non_normal_close_reason_marks_partial_success() {
        let dir_s = make_temp_dir("i1-close-s");
        let dir_c = make_temp_dir("i1-close-c");
        let state_s = AppState::init(&dir_s).expect("init s");
        let state_c = AppState::init(&dir_c).expect("init c");
        let seed = create_space_seed();
        let (dev_s, pk_s) = seed_device_index(&dir_s, &seed, "Srv");
        let (dev_c, pk_c) = seed_device_index(&dir_c, &seed, "Cli");

        let mut peers_s = LanPeersFile::default_new();
        peers_s
            .upsert_paired_peer(
                LanPeerEntry::new_paired(dev_c, seed.space_id, pk_c, "Cli".into(), 100, None),
                dev_s,
                seed.space_id,
            )
            .unwrap();
        peers_s.save_atomic(&lan_peers_path(&dir_s)).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut peers_c = LanPeersFile::default_new();
        peers_c.config = LanConfig {
            enabled: true,
            auto_sync: false,
            listen_port: pick_free_port(),
            allow_loopback_test: true,
        };
        peers_c
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    dev_s,
                    seed.space_id,
                    pk_s,
                    "Srv".into(),
                    100,
                    Some(addr.to_string()),
                ),
                dev_c,
                seed.space_id,
            )
            .unwrap();
        peers_c.save_atomic(&lan_peers_path(&dir_c)).unwrap();

        let ctx_s = LanSyncCtx::from_state(&state_s);
        let server_task = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let (_mode, hello) = read_initial_hello_frame(&mut s).await.unwrap();
            let (hs_ctx, _) = build_handshake_context(&ctx_s).unwrap();
            let mut session = server_handshake_sync(&mut s, &hello, &hs_ctx, unix_now_secs(), |_| None)
                .await
                .unwrap();
            let phase_a = capture_lan_phase_a(&ctx_s, dev_c, pk_c).await.unwrap();
            // 0x10 SpaceManifest
            let _ = session.cipher.recv_frame(&mut s).await.unwrap();
            let sm = encode_space_manifest_frame(&phase_a.space_manifest_bytes).unwrap();
            session.cipher.send_frame(&mut s, MSG_SPACE_MANIFEST, &sm).await.unwrap();
            // 0x11 DeviceManifest
            let _ = session.cipher.recv_frame(&mut s).await.unwrap();
            let dm = encode_device_manifest_frame(false, &phase_a.device_manifest_bytes).unwrap();
            session.cipher.send_frame(&mut s, MSG_DEVICE_MANIFEST, &dm).await.unwrap();
            // Empty 0x12 from client, then empty 0x12 from server.
            let _ = session.cipher.recv_frame(&mut s).await.unwrap();
            let empty_req = encode_record_batch_req(&RecordBatchReq { paths: Vec::new() }).unwrap();
            session.cipher.send_frame(&mut s, MSG_RECORD_BATCH_REQ, &empty_req).await.unwrap();
            // 0x15 SyncDone
            let _ = session.cipher.recv_frame(&mut s).await.unwrap();
            let done = encode_sync_done(&SyncDone {
                pushed_count: 0,
                pulled_count: 0,
                failed_count: 0,
                vault_locked_skipped_credentials: false,
            })
            .unwrap();
            session.cipher.send_frame(&mut s, MSG_SYNC_DONE, &done).await.unwrap();
            // 故意发送非 Normal 的 Close(ProtocolError)！
            let _ = session.cipher.send_close(&mut s, CloseReason::ProtocolError).await;
        });

        let res = lan_sync_now_impl(&state_c, Some(dev_s.hyphenated().to_string()))
            .await
            .expect("sync returns PartialSuccess instead of hanging");
        server_task.await.unwrap();
        assert_eq!(res.status, LanSyncRunStatusDto::PartialSuccess);

        let _ = std::fs::remove_dir_all(&dir_s);
        let _ = std::fs::remove_dir_all(&dir_c);
    }

    #[tokio::test]
    async fn i2_concurrent_set_config_keeps_monotonic_epoch() {
        let dir = make_temp_dir("i2-peers-lock");
        let state = Arc::new(AppState::init(&dir).expect("init"));
        let s1 = Arc::clone(&state);
        let s2 = Arc::clone(&state);
        let port1 = pick_free_port();
        let port2 = pick_free_port();
        let (r1, r2) = tokio::join!(
            lan_sync_set_config_impl(&s1, false, true, port1, true),
            lan_sync_set_config_impl(&s2, false, false, port2, true),
        );
        r1.expect("cfg 1");
        r2.expect("cfg 2");
        let file = LanPeersFile::load_strict(&lan_peers_path(&dir)).unwrap().unwrap();
        assert_eq!(file.lan_config_epoch, 2);
        assert_eq!(state.lan_config_epoch.load(Ordering::Acquire), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn i7_rejects_mismatched_entry_id_and_payload_id() {
        let dir = make_temp_dir("i7-id-mismatch");
        let state = AppState::init(&dir).expect("init");
        let seed = create_space_seed();
        seed_device_index(&dir, &seed, "Self");
        let cred_store = CredentialStore::create_machine(&dir.join("vault.json")).unwrap();
        {
            let mut slot = state.vault.lock().unwrap();
            *slot = VaultSlot::Unlocked {
                store: Arc::new(cred_store),
                index: Vec::new(),
            };
        }
        let peer_id = Uuid::new_v4();
        let peer_kp = DeviceKeypair::generate().unwrap();
        let ctx = LanSyncCtx::from_state(&state);
        let phase_a = capture_lan_phase_a(&ctx, peer_id, peer_kp.public_key())
            .await
            .expect("phase a");

        // 构造 entry.id = credential:<A> 但 payload id = <B> 的篡改载荷！
        let id_a = Uuid::new_v4();
        let id_b = Uuid::new_v4();
        let fake_payload = CredentialPayload {
            id: id_b,
            name: String::from("Spoof"),
            kind: tk_core::sync::merge::CredentialPayloadKind::Password {
                secret_b64: encode_base64_standard(b"secret"),
            },
            totp: None,
            is_host_owned: false,
            owner_bookmark_id: None,
            remote_target_hint: None,
        };
        let plain = Zeroizing::new(serde_json::to_vec(&fake_payload).unwrap());
        let hash = compute_content_hash(&plain);
        let rev = Revision {
            counter: 10,
            device_id: peer_id,
        };
        let bad_entry_id = format!("credential:{id_a}");
        let bad_ref = DeviceRecordRef {
            id: bad_entry_id.clone(),
            kind: RecordKind::Credential,
            revision: rev,
            content_hash: hash,
            deleted: false,
            updated_at_unix_ms: now_unix_ms_i64(),
            key_epoch: 1,
            object_rel_path: engine::record_object_rel_path(
                RecordKind::Credential,
                &bad_entry_id,
                rev,
                &hash,
            )
            .unwrap(),
        };
        let idx_cur = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        let wire = LanWireExchangeResult {
            merged_manifest: idx_cur.manifest,
            peer_device_manifest_seq: 1,
            peer_device_manifest_hash: [0u8; 32],
            pulled: vec![(bad_ref, plain)],
            served_record_ids: BTreeSet::new(),
            pushed_count: 0,
            missing_or_corrupt_count: 0,
            failed_count: 0,
            vault_locked_skipped_credentials: false,
            peer_vault_locked: false,
            clean_close: true,
        };
        let res = commit_lan_phase_c(&ctx, peer_id, None, &phase_a, wire)
            .await
            .expect("phase c");
        assert_eq!(res.pulled_count, 0);
        assert_eq!(res.missing_or_corrupt_count, 1);
        assert_eq!(res.status, LanSyncRunStatusDto::PartialSuccess);
        let idx_after = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(!idx_after.records.contains_key(&bad_entry_id));
        assert!(!idx_after.records.contains_key(&format!("credential:{id_b}")));
        let slot = state.vault.lock().unwrap();
        if let VaultSlot::Unlocked { store, .. } = &*slot {
            assert!(store.all().is_empty());
        } else {
            panic!("vault should remain unlocked");
        }
        drop(slot);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn prune_revoked_and_m5_pairing_busy() {
        let dir = make_temp_dir("prune-m5");
        let state = AppState::init(&dir).expect("init");
        let seed = create_space_seed();
        let (self_id, _pk) = seed_device_index(&dir, &seed, "Self");
        let active_peer = Uuid::new_v4();
        let revoked_confirmed = Uuid::new_v4();
        let revoked_unconfirmed = Uuid::new_v4();

        let mut idx = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        idx.monotone_revoked_devices.insert(revoked_confirmed);
        idx.save_atomic(&sync_index_path(&dir)).unwrap();

        let mut peers = LanPeersFile::default_new();
        peers.config = LanConfig {
            enabled: true,
            auto_sync: false,
            listen_port: pick_free_port(),
            allow_loopback_test: true,
        };
        peers
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    active_peer,
                    seed.space_id,
                    DeviceKeypair::generate().unwrap().public_key(),
                    "Active".into(),
                    1,
                    None,
                ),
                self_id,
                seed.space_id,
            )
            .unwrap();
        peers
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    revoked_confirmed,
                    seed.space_id,
                    DeviceKeypair::generate().unwrap().public_key(),
                    "RevConfirmed".into(),
                    1,
                    None,
                ),
                self_id,
                seed.space_id,
            )
            .unwrap();
        peers
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    revoked_unconfirmed,
                    seed.space_id,
                    DeviceKeypair::generate().unwrap().public_key(),
                    "RevUnconfirmed".into(),
                    1,
                    None,
                ),
                self_id,
                seed.space_id,
            )
            .unwrap();
        peers.revoke_peer(revoked_confirmed, 2);
        peers.revoke_peer(revoked_unconfirmed, 2);
        peers.save_atomic(&lan_peers_path(&dir)).unwrap();

        let pruned = lan_peers_prune_revoked_impl(&state).await.expect("prune");
        assert_eq!(pruned.pruned_count, 1);
        let after_peers = LanPeersFile::load_strict(&lan_peers_path(&dir)).unwrap().unwrap();
        assert!(after_peers.find_peer(active_peer).is_some());
        assert!(after_peers.find_peer(revoked_unconfirmed).is_some());
        assert!(after_peers.find_peer(revoked_confirmed).is_none());
        // 绝不得从 monotone_revoked_devices 移除！
        let after_idx = LocalSyncIndex::load_strict(&sync_index_path(&dir)).unwrap().unwrap();
        assert!(after_idx.monotone_revoked_devices.contains(&revoked_confirmed));

        // [M-5] 已有活跃配对会话时 lan_pairing_join 须返 PairingBusy 且不覆盖原会话。
        let start = lan_pairing_start_impl(&state).await.expect("start");
        let join_err = lan_pairing_join_impl(
            &state,
            "127.0.0.1:47899".into(),
            "123456".into(),
        )
        .await
        .unwrap_err();
        assert_eq!(join_err.code, LanSyncErrorCode::PairingBusy);
        assert!(
            lan_pairing_cancel_impl(&state, Some(Uuid::new_v4().to_string()))
                .await
                .is_err()
        );
        lan_pairing_cancel_impl(&state, Some(start.session_id))
            .await
            .expect("cancel matching session");
        assert!(!state.lan_sync.has_any_pairing_state());

        state.lan_sync.stop_listeners_nonblocking();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn i4_glare_handoff_low_id_yields_to_high_id_inbound() {
        let dir_a = make_temp_dir("i4-glare-a");
        let dir_b = make_temp_dir("i4-glare-b");
        let state_a = AppState::init(&dir_a).expect("init a");
        let state_b = AppState::init(&dir_b).expect("init b");
        let seed = create_space_seed();
        let (dev_a, pk_a) = seed_device_index(&dir_a, &seed, "DevA");
        let (dev_b, pk_b) = seed_device_index(&dir_b, &seed, "DevB");

        let (low_state, low_id, low_dir, high_state, high_id, high_dir, low_pk, high_pk) =
            if dev_a.as_bytes() < dev_b.as_bytes() {
                (state_a, dev_a, dir_a, state_b, dev_b, dir_b, pk_a, pk_b)
            } else {
                (state_b, dev_b, dir_b, state_a, dev_a, dir_a, pk_b, pk_a)
            };

        let port_low = pick_free_port();
        let port_high = pick_free_port();

        let mut peers_low = LanPeersFile::default_new();
        peers_low.config = LanConfig {
            enabled: true,
            auto_sync: false,
            listen_port: port_low,
            allow_loopback_test: true,
        };
        peers_low
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    high_id,
                    seed.space_id,
                    high_pk,
                    "High".into(),
                    1,
                    Some(format!("127.0.0.1:{port_high}")),
                ),
                low_id,
                seed.space_id,
            )
            .unwrap();
        peers_low.save_atomic(&lan_peers_path(&low_dir)).unwrap();

        let mut peers_high = LanPeersFile::default_new();
        peers_high.config = LanConfig {
            enabled: true,
            auto_sync: false,
            listen_port: port_high,
            allow_loopback_test: true,
        };
        peers_high
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    low_id,
                    seed.space_id,
                    low_pk,
                    "Low".into(),
                    1,
                    Some(format!("127.0.0.1:{port_low}")),
                ),
                high_id,
                seed.space_id,
            )
            .unwrap();
        peers_high.save_atomic(&lan_peers_path(&high_dir)).unwrap();

        // 在 low 侧放入一条真实书签，证明 glare 让出后高 device_id 侧完整完成同步（非双杀）。
        let glare_bm = Bookmark {
            id: Uuid::new_v4(),
            name: String::from("Glare-Synced"),
            group_id: None,
            host: String::from("10.0.0.99"),
            port: 22,
            username: String::from("ops"),
            credential_id: None,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        };
        low_state.bookmarks.upsert(glare_bm.clone()).unwrap();

        let ctx_low = LanSyncCtx::from_state(&low_state);
        let ctx_high = LanSyncCtx::from_state(&high_state);
        apply_listener_lifecycle(&ctx_low, &peers_low.config)
            .await
            .expect("listen low");
        apply_listener_lifecycle(&ctx_high, &peers_high.config)
            .await
            .expect("listen high");

        // 模拟 low 侧持有出站意图与 sync_run_in_flight；high 主动连入 low -> low 须让出并释放让 high 完成同步（非双杀）。
        let low_out_rx = low_state
            .lan_sync
            .register_active_session(high_id, ActiveSessionDirection::Outbound);
        let low_guard = try_acquire_run_nonblocking(
            &low_state.sync_run_in_flight,
            &low_state.sync_run_abort,
            &low_state.sync_kdf_in_flight,
            &low_state.lan_sync.sync_run_notify,
        )
        .expect("low acquires run");
        let releaser = tokio::spawn(async move {
            let mut rx = low_out_rx;
            let _ = rx.changed().await;
            drop(low_guard);
        });

        let high_res = lan_sync_now_impl(&high_state, Some(low_id.hyphenated().to_string()))
            .await
            .expect("high completes sync after low yields glare");
        releaser.await.unwrap();
        assert_eq!(high_res.status, LanSyncRunStatusDto::Success);
        assert!(high_state.bookmarks.list().iter().any(|b| b.id == glare_bm.id));

        low_state.lan_sync.stop_listeners_nonblocking();
        high_state.lan_sync.stop_listeners_nonblocking();
        let _ = std::fs::remove_dir_all(&low_dir);
        let _ = std::fs::remove_dir_all(&high_dir);
    }

    #[tokio::test]
    async fn bug1_inbound_without_listen_port_never_overwrites_last_known_addr() {
        let dir_a = make_temp_dir("bug1-a");
        let dir_b = make_temp_dir("bug1-b");
        let state_a = AppState::init(&dir_a).expect("init a");
        let state_b = AppState::init(&dir_b).expect("init b");
        let seed = create_space_seed();
        let (dev_a, pk_a) = seed_device_index(&dir_a, &seed, "Srv-A");
        let (dev_b, pk_b) = seed_device_index(&dir_b, &seed, "Cli-B");

        let port_a = pick_free_port();
        let known_b_addr = String::from("127.0.0.1:45678");
        let mut peers_a = LanPeersFile::default_new();
        peers_a.config = LanConfig {
            enabled: true,
            auto_sync: false,
            listen_port: port_a,
            allow_loopback_test: true,
        };
        peers_a
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    dev_b,
                    seed.space_id,
                    pk_b,
                    "Cli-B".into(),
                    100,
                    Some(known_b_addr.clone()),
                ),
                dev_a,
                seed.space_id,
            )
            .unwrap();
        peers_a.save_atomic(&lan_peers_path(&dir_a)).unwrap();

        // B 未开启监听（current_listen_port() == None），但已配对 A。
        let mut peers_b = LanPeersFile::default_new();
        peers_b.config = LanConfig {
            enabled: true,
            auto_sync: false,
            listen_port: pick_free_port(),
            allow_loopback_test: true,
        };
        peers_b
            .upsert_paired_peer(
                LanPeerEntry::new_paired(
                    dev_a,
                    seed.space_id,
                    pk_a,
                    "Srv-A".into(),
                    100,
                    Some(format!("127.0.0.1:{port_a}")),
                ),
                dev_b,
                seed.space_id,
            )
            .unwrap();
        peers_b.save_atomic(&lan_peers_path(&dir_b)).unwrap();

        let ctx_a = LanSyncCtx::from_state(&state_a);
        apply_listener_lifecycle(&ctx_a, &peers_a.config)
            .await
            .expect("listen a");
        assert!(state_b.lan_sync.current_listen_port().is_none());

        // B 以 listen_port = None 主动入站同步 A。
        let _ = lan_sync_now_impl(&state_b, Some(dev_a.hyphenated().to_string()))
            .await
            .expect("b syncs a without listen_port");

        // A 中 B 的 last_known_addr 绝不得被 B 的临时 TCP 源端口覆写！
        let after_a = LanPeersFile::load_strict(&lan_peers_path(&dir_a)).unwrap().unwrap();
        assert_eq!(
            after_a.find_peer(dev_b).unwrap().last_known_addr.as_deref(),
            Some(known_b_addr.as_str())
        );

        state_a.lan_sync.stop_listeners_nonblocking();
        state_b.lan_sync.stop_listeners_nonblocking();
        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[test]
    fn setting_i1_future_skew_clamped_and_unindexed_default_accepted() {
        let dev_id = Uuid::new_v4();
        let now_ms = 1_790_000_000_000u64;
        let mut local_ts = BTreeMap::new();
        local_ts.insert(String::from("theme"), now_ms - 10_000);
        let fallback = Revision {
            counter: 5,
            device_id: dev_id,
        };
        let remote_future = Revision {
            counter: 4,
            device_id: Uuid::new_v4(),
        };
        // 超过 +5min 未来偏移的远端时间戳回退至 fallback_rev，绝不压制本地修改。
        let resolved = resolve_setting_local_revision(
            "theme",
            &local_ts,
            remote_future,
            (now_ms + 3_600_000) as i64,
            dev_id,
            false,
            true,
            now_ms,
            fallback,
        );
        assert_eq!(resolved, fallback);

        // 未索引且无本地时间戳 -> counter = 0，确定性 AcceptRemote。
        let empty_ts = BTreeMap::new();
        let unindexed = resolve_setting_local_revision(
            "theme",
            &empty_ts,
            remote_future,
            now_ms as i64,
            dev_id,
            true,
            false,
            now_ms,
            fallback,
        );
        assert_eq!(unindexed.counter, 0);
    }

    #[test]
    fn auto_sync_paused_and_cooldown_rules() {
        let t0 = Instant::now();
        assert!(should_trigger_auto_sync(true, true, false, false, None, true, t0));
        assert!(!should_trigger_auto_sync(false, true, false, false, None, true, t0));
        assert!(!should_trigger_auto_sync(true, false, false, false, None, true, t0));
        assert!(!should_trigger_auto_sync(true, true, true, false, None, true, t0));
        assert!(!should_trigger_auto_sync(true, true, false, true, None, true, t0));
        assert!(!should_trigger_auto_sync(
            true,
            true,
            false,
            false,
            Some(t0),
            true,
            t0 + Duration::from_secs(10)
        ));
        assert!(should_trigger_auto_sync(
            true,
            true,
            false,
            false,
            Some(t0),
            true,
            t0 + Duration::from_secs(30)
        ));
        assert!(!should_trigger_auto_sync(true, true, false, false, None, false, t0));
        let _ = SYNC_REPLICAS_FILE_NAME;
        let _ = SYNC_REPLICAS_SCHEMA_VERSION;
        let _ = SyncReplicasStore::default();
    }
}
