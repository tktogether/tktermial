//! 首次配对状态机（`mode=0x02`）：每连接新鲜 Ephemeral X25519 + Commit-Reveal +
//! AEAD 隧道内长期身份与 6 位 CSPRNG 配对码校验 + 双屏 6 位数字 + 4 词 SAS 核验。
//!
//! 安全不变量（严格闭环 Rev.2 `H-1` / `H-2` / `M-1`）：
//! 1. [`PairingInitiatorSession`] **严禁存储** `(sk_A, e_A, n_A)`；每次入站 `P1` 必须现场重新生成！
//! 2. `P1..P3` 明文仅交换 `c_b`、`e_*`、`n_*`，长期身份（`ik_*`/`dev_*`/`disp_*`/`space_id`）全部在
//!    `pair_c2s`/`pair_s2c` AEAD 隧道（`P4`/`P5`）内传递；
//! 3. **仅当 `P4` 成功通过 AEAD 解密且 PIN 不匹配时**计入全局 3 次失败上限；未解密垃圾包仅做单槽位/短超时/IP 退避；
//! 4. `confirm_mac_key`（HKDF #10 `purpose = 0x04`）真实用于 `pin_ok_mac`、`ack_mac_a` 与 `ack_mac_b`；
//! 5. 强校验 `space_id`、`key_epoch`、`peer_device_id != self_device_id`、未吊销、既有 `device_id` 公钥一致；
//! 6. 双方各自在“用户确认”且“收到并验签通过对方合法 `P6`”后才返回 [`LanPeerEntry`] 供落盘 `lan_peers.json`。

use std::collections::{BTreeSet, HashMap};
use std::fmt;
use std::net::IpAddr;
use std::time::{Duration, Instant};

use ring::agreement::{
    EphemeralPrivateKey, UnparsedPublicKey as AgreementPublicKey, X25519, agree_ephemeral,
};
use ring::rand::SystemRandom;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::timeout;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::credentials::constant_time_eq;
use crate::sync::crypto::{
    DeviceKeypair, KEY_LEN, derive_lan_pairing_keys, random_bytes, verify_signature,
};
use crate::sync::lan::peers::{LanPeerEntry, truncate_display_name};
use crate::sync::lan::transport::{
    FramedCipher, HELLO_MAGIC, HELLO_MODE_PAIR, HELLO_VERSION, MAX_HANDSHAKE_FRAME_BYTES,
    MSG_PAIR_P4, MSG_PAIR_P5, MSG_PAIR_P6A, MSG_PAIR_P6B, read_raw_frame, write_raw_frame,
};
use crate::sync::lan::{LAN_PROTOCOL_VERSION, hmac_sha256_parts, sha256_parts, unix_now_ms};
use crate::sync::model::{DeviceId, decode_base64_standard, encode_base64_standard};

/// 精确线长度常量。
pub const PAIR_P1_LEN: usize = 44;
pub const PAIR_P2_LEN: usize = 64;
pub const PAIR_P3_LEN: usize = 64;
pub const PAIR_JSON_MAX_BYTES: usize = 4 * 1024;

/// 会话与步骤超时。
pub const PAIR_SESSION_TTL_MS: i64 = 5 * 60 * 1000;
pub const PAIR_CONFIRM_TIMEOUT: Duration = Duration::from_secs(120);
pub const PAIR_STEP_TIMEOUT: Duration = Duration::from_secs(5);
pub const PAIR_MAX_PIN_ATTEMPTS: u8 = 3;
pub const PAIR_PIN_LEN: usize = 6;
pub const MAX_IP_BACKOFF_ENTRIES: usize = 256;

/// 冻结域分离前缀（Rev.2 §4.2）。
const COMMIT_CB_PREFIX: &[u8] = b"TKLAN-CB\0";
const PAIRING_HS_HASH_PREFIX: &[u8] = b"TKLAN-PHS1\0";
const TRANSCRIPT_HASH_PREFIX: &[u8] = b"TKLAN-PT1\0";
const SIG_B_INIT_PREFIX: &[u8] = b"TKLAN-PAIR-B-INIT\0";
const MAC_PIN_OK_PREFIX: &[u8] = b"TKLAN-PIN-OK\0";
const SIG_A_SAS_PREFIX: &[u8] = b"TKLAN-PAIR-A-SAS\0";
const MAC_ACK_A_PREFIX: &[u8] = b"TKLAN-ACK-A\0";
const SIG_A_ACK_PREFIX: &[u8] = b"TKLAN-PAIR-ACK-A\0";
const MAC_ACK_B_PREFIX: &[u8] = b"TKLAN-ACK-B\0";
const SIG_B_ACK_PREFIX: &[u8] = b"TKLAN-PAIR-ACK-B\0";
const ROLE_INITIATOR: &[u8] = b"role:initiator";
const ROLE_RESPONDER: &[u8] = b"role:responder";

/// 内置 256 词助记表（零外部文件依赖；索引 `0..=255` 唯一、短小易读、无混淆词）。
pub const SAS_WORDS: [&str; 256] = [
    "acorn", "agate", "alder", "amber", "anchor", "anise", "apple", "apron",
    "arbor", "arrow", "aspen", "atlas", "aurora", "avocado", "badge", "baker",
    "bamboo", "banjo", "barge", "basil", "basin", "beacon", "beech", "berry",
    "birch", "bison", "blade", "bloom", "bluff", "bough", "breeze", "brick",
    "bridge", "brine", "brook", "brush", "bubble", "buckle", "buffalo", "buoy",
    "cabin", "cactus", "cairn", "camel", "canal", "candle", "canoe", "canyon",
    "capers", "carol", "carpet", "castle", "cedar", "celery", "chalk", "cherry",
    "chime", "cider", "citrus", "clam", "cliff", "clock", "cloud", "clover",
    "cobalt", "cocoa", "comet", "compass", "copper", "coral", "cornet", "cotton",
    "cradle", "crane", "creek", "crest", "crown", "crystal", "cubit", "cypress",
    "dagger", "daisy", "dawn", "delta", "desert", "dewdrop", "dial", "diode",
    "dolphin", "domino", "dove", "drift", "drum", "dune", "dusk", "eagle",
    "easel", "echo", "ember", "emerald", "fable", "falcon", "fennel", "fern",
    "fiddle", "fig", "finch", "fjord", "flame", "flint", "flora", "flute",
    "forest", "fossil", "fox", "frost", "gable", "garden", "garnet", "gate",
    "gazebo", "gecko", "ginger", "glade", "glen", "globe", "goose", "gorge",
    "grain", "granite", "grape", "gravel", "grove", "gull", "harbor", "harp",
    "haven", "hazel", "heath", "hemlock", "heron", "hickory", "hill", "hollow",
    "honey", "horizon", "hound", "igloo", "indigo", "ink", "inlet", "iris",
    "iron", "island", "ivory", "ivy", "jacket", "jade", "jasmine", "jay",
    "jewel", "jigsaw", "juniper", "kayak", "kelp", "kettle", "kestrel", "kite",
    "knoll", "koala", "ladder", "lagoon", "larch", "lark", "laurel", "lavender",
    "leaf", "ledge", "lemon", "lichen", "lilac", "lily", "linen", "lizard",
    "locket", "locust", "loft", "lotus", "lute", "lynx", "magpie", "maple",
    "marble", "marsh", "meadow", "melon", "mesa", "mill", "mint", "mirror",
    "mist", "monarch", "moon", "moss", "moth", "mulch", "myrtle", "nebula",
    "nectar", "needle", "nest", "newt", "nickel", "nimbus", "nutmeg", "oak",
    "oasis", "ochre", "olive", "onion", "onyx", "opal", "orbit", "orchid",
    "oriole", "osprey", "otter", "owl", "paddle", "palm", "panda", "pansy",
    "papaya", "parrot", "path", "peach", "pebble", "pecan", "pelican", "peony",
    "pepper", "perch", "petal", "pewter", "pine", "plover", "plum", "poplar",
    "poppy", "portal", "prairie", "prism", "puffin", "quartz", "quail", "quince",
];

/// 配对错误（固定短语与脱敏错误码对齐 §7.3）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum PairingError {
    #[error("invalid pairing code")]
    InvalidCode,
    #[error("pairing session destroyed after too many attempts")]
    Exhausted,
    #[error("pairing session expired")]
    Expired,
    #[error("another pairing attempt is in progress")]
    Busy,
    #[error("pairing verification failed")]
    SasMismatch,
    #[error("peer belongs to a different sync space")]
    SpaceMismatch,
    #[error("cannot pair device with itself")]
    SelfPairingForbidden,
    #[error("paired device public key mismatch")]
    PubkeyMismatch,
    #[error("peer device has been revoked")]
    PeerRevoked,
    #[error("key epoch mismatch")]
    KeyEpochMismatch,
    #[error("unsupported protocol version")]
    UnsupportedVersion,
    #[error("pairing protocol error")]
    ProtocolError,
    #[error("pairing timeout")]
    Timeout,
    #[error("pairing io error")]
    Io,
    #[error("pairing crypto error")]
    Crypto,
}

impl PairingError {
    /// 返回 §7.3 冻结的脱敏错误码。
    pub fn as_code(self) -> &'static str {
        match self {
            Self::InvalidCode => "pairing_invalid_code",
            Self::Exhausted => "pairing_exhausted",
            Self::Expired => "pairing_expired",
            Self::Busy => "pairing_busy",
            Self::SasMismatch => "pairing_sas_mismatch",
            Self::SpaceMismatch => "space_mismatch",
            Self::SelfPairingForbidden => "self_pairing_forbidden",
            Self::PubkeyMismatch => "pubkey_mismatch",
            Self::PeerRevoked => "peer_revoked",
            Self::KeyEpochMismatch => "key_epoch_mismatch",
            Self::UnsupportedVersion => "unsupported_version",
            Self::ProtocolError => "pairing_sas_mismatch",
            Self::Timeout => "lan_unreachable",
            Self::Io => "network",
            Self::Crypto => "pairing_sas_mismatch",
        }
    }

    fn from_wire_code(code: &str) -> Self {
        match code {
            "pairing_invalid_code" => Self::InvalidCode,
            "pairing_exhausted" => Self::Exhausted,
            "pairing_expired" => Self::Expired,
            "pairing_busy" => Self::Busy,
            "space_mismatch" => Self::SpaceMismatch,
            "self_pairing_forbidden" => Self::SelfPairingForbidden,
            "pubkey_mismatch" => Self::PubkeyMismatch,
            "peer_revoked" => Self::PeerRevoked,
            "key_epoch_mismatch" => Self::KeyEpochMismatch,
            "unsupported_version" => Self::UnsupportedVersion,
            _ => Self::SasMismatch,
        }
    }
}

/// 双屏核验 SAS（6 位数字 + 4 词助记指纹）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PairingSas {
    pub code: String,
    pub words: [String; 4],
}

impl PairingSas {
    /// 由 HKDF #10 `sas_bytes (16B)` 格式化 SAS。
    pub fn from_sas_bytes(sas_bytes: &[u8; 16]) -> Self {
        let num = u32::from_be_bytes([sas_bytes[0], sas_bytes[1], sas_bytes[2], sas_bytes[3]])
            % 1_000_000;
        let code = format!("{num:06}");
        let words = [
            SAS_WORDS[usize::from(sas_bytes[4])].to_string(),
            SAS_WORDS[usize::from(sas_bytes[5])].to_string(),
            SAS_WORDS[usize::from(sas_bytes[6])].to_string(),
            SAS_WORDS[usize::from(sas_bytes[7])].to_string(),
        ];
        Self { code, words }
    }

    /// 以 `XXX XXX` 形式展示 6 位核验数字。
    pub fn formatted_code(&self) -> String {
        if self.code.len() == 6 {
            format!("{} {}", &self.code[..3], &self.code[3..])
        } else {
            self.code.clone()
        }
    }
}

/// 均匀分布的 6 位 CSPRNG 配对码（拒绝采样消除取模偏差）。
pub fn generate_pairing_pin() -> Result<Zeroizing<String>, PairingError> {
    const LIMIT: u32 = 4_294_000_000;
    loop {
        let raw = random_bytes::<4>().map_err(|_| PairingError::Crypto)?;
        let val = u32::from_be_bytes(raw);
        if val < LIMIT {
            return Ok(Zeroizing::new(format!("{:06}", val % 1_000_000)));
        }
    }
}

/// 本地配对身份上下文（`Debug` 脱敏）。
pub struct PairingIdentity {
    pub space_id: Uuid,
    pub key_epoch: u64,
    pub device_id: DeviceId,
    pub display_name: String,
    pub device_keypair: DeviceKeypair,
    pub paired_peers: Vec<LanPeerEntry>,
    pub monotone_revoked: BTreeSet<DeviceId>,
    pub manifest_revoked: BTreeSet<DeviceId>,
    /// 本机实际 TCP 监听端口（仅在 AEAD 隧道 `P4`/`P5` 内传递；`None` 表示未监听）。
    pub listen_port: Option<u16>,
}

impl fmt::Debug for PairingIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairingIdentity")
            .field("space_id", &self.space_id)
            .field("key_epoch", &self.key_epoch)
            .field("device_id", &self.device_id)
            .field("display_name_len", &self.display_name.len())
            .field("paired_peer_count", &self.paired_peers.len())
            .field("revoked_count", &self.monotone_revoked.len())
            .finish()
    }
}

#[derive(Clone, Copy, Debug)]
struct IpBackoffState {
    failures: u8,
    blocked_until: Instant,
}

/// 发起端 5 分钟配对会话状态。
///
/// **安全红线**：本结构体**不保存**任何 ephemeral X25519 `(sk_A, e_A)` 或 `n_A`！
/// 每条入站 `P1` 连接都在 [`initiator_accept_p1_to_p5`] 内重新生成全新 `(sk_A, e_A, n_A)`。
pub struct PairingInitiatorSession {
    session_id: Uuid,
    pin: Zeroizing<String>,
    expires_at_unix_ms: i64,
    failed_pin_attempts: u8,
    destroyed: bool,
    active_conn: bool,
    ip_backoff: HashMap<IpAddr, IpBackoffState>,
}

impl fmt::Debug for PairingInitiatorSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PairingInitiatorSession")
            .field("session_id", &self.session_id)
            .field("pin", &"<redacted>")
            .field("expires_at_unix_ms", &self.expires_at_unix_ms)
            .field("failed_pin_attempts", &self.failed_pin_attempts)
            .field("destroyed", &self.destroyed)
            .field("active_conn", &self.active_conn)
            .finish()
    }
}

impl PairingInitiatorSession {
    /// 创建一个新的 5 分钟一次性配对会话。
    pub fn start(now_unix_ms: i64) -> Result<Self, PairingError> {
        let pin = generate_pairing_pin()?;
        Ok(Self {
            session_id: Uuid::new_v4(),
            pin,
            expires_at_unix_ms: now_unix_ms.saturating_add(PAIR_SESSION_TTL_MS),
            failed_pin_attempts: 0,
            destroyed: false,
            active_conn: false,
            ip_backoff: HashMap::new(),
        })
    }

    pub fn session_id(&self) -> Uuid {
        self.session_id
    }

    /// 一次性读取 6 位配对码（调用方**严禁**回显到 `lan_sync_status` 或日志！）。
    pub fn pin_secret(&self) -> &str {
        &self.pin
    }

    pub fn expires_at_unix_ms(&self) -> i64 {
        self.expires_at_unix_ms
    }

    pub fn failed_pin_attempts(&self) -> u8 {
        self.failed_pin_attempts
    }

    pub fn is_destroyed(&self) -> bool {
        self.destroyed
    }

    /// 显式销毁会话并立即清零 PIN。
    pub fn destroy(&mut self) {
        self.destroyed = true;
        self.pin.zeroize();
        self.active_conn = false;
    }

    /// 检查配对会话当前是否可用（未销毁、未过期、无并发配对连接）。
    pub fn ensure_usable(&self, now_unix_ms: i64) -> Result<(), PairingError> {
        if self.destroyed {
            return Err(PairingError::Exhausted);
        }
        if now_unix_ms >= self.expires_at_unix_ms {
            return Err(PairingError::Expired);
        }
        if self.active_conn {
            return Err(PairingError::Busy);
        }
        Ok(())
    }

    fn is_ip_backed_off(&self, ip: IpAddr, now: Instant) -> bool {
        self.ip_backoff
            .get(&ip)
            .is_some_and(|st| now < st.blocked_until)
    }

    fn record_pre_pin_failure(&mut self, ip: IpAddr, now: Instant) {
        if !self.ip_backoff.contains_key(&ip) && self.ip_backoff.len() >= MAX_IP_BACKOFF_ENTRIES {
            self.ip_backoff.retain(|_, st| now < st.blocked_until);
            if self.ip_backoff.len() >= MAX_IP_BACKOFF_ENTRIES
                && let Some(oldest) = self
                    .ip_backoff
                    .iter()
                    .min_by_key(|(_, st)| st.blocked_until)
                    .map(|(k, _)| *k)
            {
                self.ip_backoff.remove(&oldest);
            }
        }
        let entry = self.ip_backoff.entry(ip).or_insert(IpBackoffState {
            failures: 0,
            blocked_until: now,
        });
        entry.failures = entry.failures.saturating_add(1).min(3);
        let delay_secs = match entry.failures {
            1 => 1,
            2 => 4,
            _ => 16,
        };
        entry.blocked_until = now + Duration::from_secs(delay_secs);
    }

    /// 仅在 AEAD 解密 `P4` 成功且 PIN 错误时调用，满 3 次立即销毁整个会话。
    fn record_decrypted_wrong_pin(&mut self) -> PairingError {
        self.failed_pin_attempts = self.failed_pin_attempts.saturating_add(1);
        if self.failed_pin_attempts >= PAIR_MAX_PIN_ATTEMPTS {
            self.destroy();
            PairingError::Exhausted
        } else {
            PairingError::InvalidCode
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct P4Payload {
    pin_6digit: String,
    protocol_version: u16,
    space_id_b: Uuid,
    key_epoch_b: u64,
    device_id_b: DeviceId,
    ed25519_pubkey_b_b64: String,
    display_name_b: String,
    sig_b_init_b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    listen_port: Option<u16>,
}

impl fmt::Debug for P4Payload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("P4Payload")
            .field("pin_6digit", &"<redacted>")
            .field("protocol_version", &self.protocol_version)
            .field("space_id_b", &self.space_id_b)
            .field("key_epoch_b", &self.key_epoch_b)
            .field("device_id_b", &self.device_id_b)
            .field("pubkey_b_len", &self.ed25519_pubkey_b_b64.len())
            .field("display_name_b_len", &self.display_name_b.len())
            .field("sig_b_init_len", &self.sig_b_init_b64.len())
            .finish()
    }
}

impl Drop for P4Payload {
    fn drop(&mut self) {
        self.pin_6digit.zeroize();
    }
}

/// RAII 活跃配对槽位守卫：无论正常返回、错误返回还是 future 被取消/drop，均自动释放 `active_conn`。
struct ActiveConnGuard<'a> {
    session: &'a mut PairingInitiatorSession,
}

impl<'a> ActiveConnGuard<'a> {
    fn acquire(session: &'a mut PairingInitiatorSession) -> Self {
        session.active_conn = true;
        Self { session }
    }
}

impl Drop for ActiveConnGuard<'_> {
    fn drop(&mut self) {
        self.session.active_conn = false;
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct P5OkPayload {
    status: String,
    protocol_version: u16,
    space_id_a: Uuid,
    key_epoch_a: u64,
    device_id_a: DeviceId,
    ed25519_pubkey_a_b64: String,
    display_name_a: String,
    pin_ok_mac_b64: String,
    sig_a_sas_b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    listen_port: Option<u16>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct P5ErrPayload {
    status: String,
    code: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct P6aPayload {
    ack_mac_a_b64: String,
    sig_a_ack_b64: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct P6bPayload {
    ack_mac_b_b64: String,
    sig_b_ack_b64: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PairingRole {
    Initiator,
    Responder,
}

/// 已完成 `P1..P5`、等待双方用户核对双屏 SAS 并点击确认的挂起配对会话（**尚未落盘**）。
pub struct PendingPairing {
    role: PairingRole,
    cipher: FramedCipher,
    confirm_mac_key: Zeroizing<[u8; KEY_LEN]>,
    sas_bytes: Zeroizing<[u8; 16]>,
    transcript_hash: [u8; 32],
    self_keypair: DeviceKeypair,
    peer_pubkey: [u8; 32],
    pub sas: PairingSas,
    pub peer_entry: LanPeerEntry,
    /// 当次连接发起端生成的 ephemeral 公钥（供测试断言每次入站连接 `e_A` 严格不同）。
    pub ephemeral_pub_a: [u8; 32],
    /// 当次连接发起端生成的 nonce `n_A`（供测试断言每次入站连接 `n_A` 严格不同）。
    pub nonce_a: [u8; 32],
}

impl fmt::Debug for PendingPairing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PendingPairing")
            .field("role", &self.role)
            .field("peer_device_id", &self.peer_entry.device_id)
            .field("confirm_mac_key", &"<redacted>")
            .field("sas_bytes", &"<redacted>")
            .finish()
    }
}

impl PendingPairing {
    /// 用户显式确认后发送本方 `P6` 并验证对方合法 `P6`。
    ///
    /// **仅在双方合法 `P6` 校验通过后**才返回 [`LanPeerEntry`] 供上层原子写入 `lan_peers.json`。
    pub async fn confirm_and_finish<S: AsyncRead + AsyncWrite + Unpin>(
        mut self,
        stream: &mut S,
    ) -> Result<LanPeerEntry, PairingError> {
        let res = timeout(PAIR_CONFIRM_TIMEOUT, async {
            let ack_mac_a = hmac_sha256_parts(
                &*self.confirm_mac_key,
                &[MAC_ACK_A_PREFIX, &self.transcript_hash, &*self.sas_bytes],
            );
            let ack_mac_b = hmac_sha256_parts(
                &*self.confirm_mac_key,
                &[MAC_ACK_B_PREFIX, &self.transcript_hash, &*self.sas_bytes],
            );

            match self.role {
                PairingRole::Initiator => {
                    let sig_a_msg = build_ack_sig_msg(
                        SIG_A_ACK_PREFIX,
                        &self.transcript_hash,
                        &self.sas_bytes,
                        &ack_mac_a,
                        ROLE_INITIATOR,
                    );
                    let sig_a_ack = self
                        .self_keypair
                        .sign(&sig_a_msg)
                        .map_err(|_| PairingError::Crypto)?;
                    let p6a = P6aPayload {
                        ack_mac_a_b64: encode_base64_standard(&ack_mac_a),
                        sig_a_ack_b64: encode_base64_standard(&sig_a_ack),
                    };
                    let bytes =
                        serde_json::to_vec(&p6a).map_err(|_| PairingError::ProtocolError)?;
                    self.cipher
                        .send_frame(stream, MSG_PAIR_P6A, &bytes)
                        .await
                        .map_err(|_| PairingError::Io)?;

                    let (msg_type, resp) = self
                        .cipher
                        .recv_frame(stream)
                        .await
                        .map_err(|_| PairingError::Io)?;
                    if msg_type != MSG_PAIR_P6B || resp.len() > PAIR_JSON_MAX_BYTES {
                        return Err(PairingError::ProtocolError);
                    }
                    let p6b: P6bPayload =
                        serde_json::from_slice(&resp).map_err(|_| PairingError::ProtocolError)?;
                    let got_mac = decode_base64_standard(&p6b.ack_mac_b_b64)
                        .map_err(|_| PairingError::SasMismatch)?;
                    if !constant_time_eq(&got_mac, &ack_mac_b) {
                        return Err(PairingError::SasMismatch);
                    }
                    let got_sig = decode_base64_standard(&p6b.sig_b_ack_b64)
                        .map_err(|_| PairingError::SasMismatch)?;
                    let sig_b_msg = build_ack_sig_msg(
                        SIG_B_ACK_PREFIX,
                        &self.transcript_hash,
                        &self.sas_bytes,
                        &ack_mac_b,
                        ROLE_RESPONDER,
                    );
                    verify_signature(&self.peer_pubkey, &sig_b_msg, &got_sig)
                        .map_err(|_| PairingError::SasMismatch)?;
                }
                PairingRole::Responder => {
                    let sig_b_msg = build_ack_sig_msg(
                        SIG_B_ACK_PREFIX,
                        &self.transcript_hash,
                        &self.sas_bytes,
                        &ack_mac_b,
                        ROLE_RESPONDER,
                    );
                    let sig_b_ack = self
                        .self_keypair
                        .sign(&sig_b_msg)
                        .map_err(|_| PairingError::Crypto)?;
                    let p6b = P6bPayload {
                        ack_mac_b_b64: encode_base64_standard(&ack_mac_b),
                        sig_b_ack_b64: encode_base64_standard(&sig_b_ack),
                    };
                    let bytes =
                        serde_json::to_vec(&p6b).map_err(|_| PairingError::ProtocolError)?;
                    self.cipher
                        .send_frame(stream, MSG_PAIR_P6B, &bytes)
                        .await
                        .map_err(|_| PairingError::Io)?;

                    let (msg_type, resp) = self
                        .cipher
                        .recv_frame(stream)
                        .await
                        .map_err(|_| PairingError::Io)?;
                    if msg_type != MSG_PAIR_P6A || resp.len() > PAIR_JSON_MAX_BYTES {
                        return Err(PairingError::ProtocolError);
                    }
                    let p6a: P6aPayload =
                        serde_json::from_slice(&resp).map_err(|_| PairingError::ProtocolError)?;
                    let got_mac = decode_base64_standard(&p6a.ack_mac_a_b64)
                        .map_err(|_| PairingError::SasMismatch)?;
                    if !constant_time_eq(&got_mac, &ack_mac_a) {
                        return Err(PairingError::SasMismatch);
                    }
                    let got_sig = decode_base64_standard(&p6a.sig_a_ack_b64)
                        .map_err(|_| PairingError::SasMismatch)?;
                    let sig_a_msg = build_ack_sig_msg(
                        SIG_A_ACK_PREFIX,
                        &self.transcript_hash,
                        &self.sas_bytes,
                        &ack_mac_a,
                        ROLE_INITIATOR,
                    );
                    verify_signature(&self.peer_pubkey, &sig_a_msg, &got_sig)
                        .map_err(|_| PairingError::SasMismatch)?;
                }
            }
            Ok(self.peer_entry)
        })
        .await;
        match res {
            Ok(v) => v,
            Err(_) => Err(PairingError::Timeout),
        }
    }
}

fn generate_ephemeral_x25519() -> Result<(EphemeralPrivateKey, [u8; 32]), PairingError> {
    let rng = SystemRandom::new();
    let sk = EphemeralPrivateKey::generate(&X25519, &rng).map_err(|_| PairingError::Crypto)?;
    let pk_bytes = sk.compute_public_key().map_err(|_| PairingError::Crypto)?;
    let pk: [u8; 32] = pk_bytes
        .as_ref()
        .try_into()
        .map_err(|_| PairingError::Crypto)?;
    Ok((sk, pk))
}

fn x25519_agree(
    sk: EphemeralPrivateKey,
    peer_pub: &[u8; 32],
) -> Result<Zeroizing<[u8; KEY_LEN]>, PairingError> {
    let peer = AgreementPublicKey::new(&X25519, peer_pub);
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    agree_ephemeral(sk, &peer, |shared| {
        if shared.len() != KEY_LEN {
            return Err(PairingError::Crypto);
        }
        out.copy_from_slice(shared);
        Ok(())
    })
    .map_err(|_| PairingError::Crypto)??;
    Ok(out)
}

fn compute_commit_cb(e_b: &[u8; 32], n_b: &[u8; 32]) -> [u8; 32] {
    sha256_parts(&[COMMIT_CB_PREFIX, e_b, n_b])
}

fn compute_pairing_hs_hash(
    p1: &[u8; PAIR_P1_LEN],
    e_a: &[u8; 32],
    n_a: &[u8; 32],
    e_b: &[u8; 32],
    n_b: &[u8; 32],
) -> [u8; 32] {
    sha256_parts(&[PAIRING_HS_HASH_PREFIX, p1, e_a, n_a, e_b, n_b])
}

#[allow(clippy::too_many_arguments)]
fn compute_transcript_hash(
    pairing_hs_hash: &[u8; 32],
    c_b: &[u8; 32],
    space_id_a: Uuid,
    key_epoch_a: u64,
    dev_a: DeviceId,
    ik_a: &[u8; 32],
    space_id_b: Uuid,
    key_epoch_b: u64,
    dev_b: DeviceId,
    ik_b: &[u8; 32],
    protocol_version: u16,
) -> [u8; 32] {
    let epoch_a_be = key_epoch_a.to_be_bytes();
    let epoch_b_be = key_epoch_b.to_be_bytes();
    let ver_be = protocol_version.to_be_bytes();
    sha256_parts(&[
        TRANSCRIPT_HASH_PREFIX,
        pairing_hs_hash,
        c_b,
        space_id_a.as_bytes(),
        &epoch_a_be,
        dev_a.as_bytes(),
        ik_a,
        space_id_b.as_bytes(),
        &epoch_b_be,
        dev_b.as_bytes(),
        ik_b,
        &ver_be,
    ])
}

#[allow(clippy::too_many_arguments)]
fn build_sig_b_init_msg(
    pairing_hs_hash: &[u8; 32],
    c_b: &[u8; 32],
    protocol_version: u16,
    space_id_b: Uuid,
    key_epoch_b: u64,
    dev_b: DeviceId,
    ik_b: &[u8; 32],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(SIG_B_INIT_PREFIX.len() + 32 + 32 + 2 + 16 + 8 + 16 + 32 + 14);
    out.extend_from_slice(SIG_B_INIT_PREFIX);
    out.extend_from_slice(pairing_hs_hash);
    out.extend_from_slice(c_b);
    out.extend_from_slice(&protocol_version.to_be_bytes());
    out.extend_from_slice(space_id_b.as_bytes());
    out.extend_from_slice(&key_epoch_b.to_be_bytes());
    out.extend_from_slice(dev_b.as_bytes());
    out.extend_from_slice(ik_b);
    out.extend_from_slice(ROLE_RESPONDER);
    out
}

fn build_sig_a_sas_msg(
    transcript_hash: &[u8; 32],
    sas_bytes: &[u8; 16],
    pin_ok_mac: &[u8; 32],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(SIG_A_SAS_PREFIX.len() + 32 + 16 + 32 + 14);
    out.extend_from_slice(SIG_A_SAS_PREFIX);
    out.extend_from_slice(transcript_hash);
    out.extend_from_slice(sas_bytes);
    out.extend_from_slice(pin_ok_mac);
    out.extend_from_slice(ROLE_INITIATOR);
    out
}

fn build_ack_sig_msg(
    prefix: &[u8],
    transcript_hash: &[u8; 32],
    sas_bytes: &[u8; 16],
    ack_mac: &[u8; 32],
    role: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(prefix.len() + 32 + 16 + 32 + role.len());
    out.extend_from_slice(prefix);
    out.extend_from_slice(transcript_hash);
    out.extend_from_slice(sas_bytes);
    out.extend_from_slice(ack_mac);
    out.extend_from_slice(role);
    out
}

fn validate_peer_common(
    local: &PairingIdentity,
    peer_version: u16,
    peer_space_id: Uuid,
    peer_key_epoch: u64,
    peer_device_id: DeviceId,
    peer_pubkey_b64: &str,
) -> Result<[u8; 32], PairingError> {
    if peer_version != LAN_PROTOCOL_VERSION {
        return Err(PairingError::UnsupportedVersion);
    }
    if peer_device_id == local.device_id {
        return Err(PairingError::SelfPairingForbidden);
    }
    if peer_space_id != local.space_id {
        return Err(PairingError::SpaceMismatch);
    }
    if peer_key_epoch != local.key_epoch {
        return Err(PairingError::KeyEpochMismatch);
    }
    if local.monotone_revoked.contains(&peer_device_id)
        || local.manifest_revoked.contains(&peer_device_id)
    {
        return Err(PairingError::PeerRevoked);
    }
    let peer_pk_vec =
        decode_base64_standard(peer_pubkey_b64).map_err(|_| PairingError::ProtocolError)?;
    let peer_pk: [u8; 32] = peer_pk_vec
        .try_into()
        .map_err(|_| PairingError::ProtocolError)?;
    if let Some(existing) = local
        .paired_peers
        .iter()
        .find(|p| p.device_id == peer_device_id)
    {
        if existing.revoked {
            return Err(PairingError::PeerRevoked);
        }
        let existing_pk = existing
            .pubkey_bytes()
            .map_err(|_| PairingError::PubkeyMismatch)?;
        if !constant_time_eq(&existing_pk, &peer_pk) {
            return Err(PairingError::PubkeyMismatch);
        }
    }
    Ok(peer_pk)
}

async fn send_p5_error<S: AsyncRead + AsyncWrite + Unpin>(
    cipher: &mut FramedCipher,
    stream: &mut S,
    err: PairingError,
) {
    let payload = P5ErrPayload {
        status: String::from("error"),
        code: String::from(err.as_code()),
    };
    if let Ok(bytes) = serde_json::to_vec(&payload) {
        let _ = cipher.send_frame(stream, MSG_PAIR_P5, &bytes).await;
    }
}

/// 发起端（A）处理一条入站 `P1` 并执行 `P1..P5`（**每次调用现场重新生成 `(sk_A, e_A, n_A)`！**）。
pub async fn initiator_accept_p1_to_p5<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    p1_bytes: &[u8],
    peer_ip: IpAddr,
    session: &mut PairingInitiatorSession,
    local: &PairingIdentity,
    peer_last_known_addr: Option<String>,
) -> Result<PendingPairing, PairingError> {
    let now_ms = unix_now_ms();
    let now_instant = Instant::now();
    session.ensure_usable(now_ms)?;
    if session.is_ip_backed_off(peer_ip, now_instant) {
        return Err(PairingError::Busy);
    }

    let p1: &[u8; PAIR_P1_LEN] = match p1_bytes.try_into() {
        Ok(v) => v,
        Err(_) => {
            session.record_pre_pin_failure(peer_ip, now_instant);
            return Err(PairingError::ProtocolError);
        }
    };
    if &p1[0..8] != HELLO_MAGIC
        || u16::from_be_bytes([p1[8], p1[9]]) != HELLO_VERSION
        || p1[10] != HELLO_MODE_PAIR
        || p1[11] != 0
    {
        session.record_pre_pin_failure(peer_ip, now_instant);
        return Err(PairingError::ProtocolError);
    }
    let c_b: [u8; 32] = p1[12..44].try_into().expect("fixed slice 32");

    let guard = ActiveConnGuard::acquire(session);
    initiator_inner(
        stream,
        p1,
        &c_b,
        peer_ip,
        guard.session,
        local,
        peer_last_known_addr,
        now_ms,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn initiator_inner<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    p1: &[u8; PAIR_P1_LEN],
    c_b: &[u8; 32],
    peer_ip: IpAddr,
    session: &mut PairingInitiatorSession,
    local: &PairingIdentity,
    peer_last_known_addr: Option<String>,
    now_ms: i64,
) -> Result<PendingPairing, PairingError> {
    // 强制每条入站连接重新生成全新 ephemeral X25519 (sk_A, e_A) 与 n_A（彻底封堵跨连接刷 SAS！）。
    let (sk_a, e_a) = generate_ephemeral_x25519()?;
    let n_a = random_bytes::<32>().map_err(|_| PairingError::Crypto)?;

    let mut p2 = [0u8; PAIR_P2_LEN];
    p2[0..32].copy_from_slice(&e_a);
    p2[32..64].copy_from_slice(&n_a);
    write_raw_frame(stream, &p2, MAX_HANDSHAKE_FRAME_BYTES)
        .await
        .map_err(|_| PairingError::Io)?;

    let p3 = match timeout(
        PAIR_STEP_TIMEOUT,
        read_raw_frame(stream, MAX_HANDSHAKE_FRAME_BYTES),
    )
    .await
    {
        Ok(Ok(v)) => v,
        _ => {
            session.record_pre_pin_failure(peer_ip, Instant::now());
            return Err(PairingError::Timeout);
        }
    };
    if p3.len() != PAIR_P3_LEN {
        session.record_pre_pin_failure(peer_ip, Instant::now());
        return Err(PairingError::ProtocolError);
    }
    let e_b: [u8; 32] = p3[0..32].try_into().expect("fixed slice 32");
    let n_b: [u8; 32] = p3[32..64].try_into().expect("fixed slice 32");

    // 校验 Commit-Reveal：C_B == SHA256("TKLAN-CB\0" || e_B || n_B)。
    let expected_cb = compute_commit_cb(&e_b, &n_b);
    if !constant_time_eq(&expected_cb, c_b) {
        session.record_pre_pin_failure(peer_ip, Instant::now());
        return Err(PairingError::SasMismatch);
    }

    let pairing_hs_hash = compute_pairing_hs_hash(p1, &e_a, &n_a, &e_b, &n_b);
    let dh_ss = x25519_agree(sk_a, &e_b)?;
    let pair_keys =
        derive_lan_pairing_keys(&dh_ss, &pairing_hs_hash).map_err(|_| PairingError::Crypto)?;

    let mut cipher = FramedCipher::new(
        *pair_keys.pair_c2s,
        *pair_keys.pair_s2c,
        false,
        MAX_HANDSHAKE_FRAME_BYTES,
    );

    // 接收并解密 P4（使用 Zeroizing 缓冲；AEAD 解密失败不消耗 3 次 PIN 配额！）。
    let (msg_type, p4_bytes) = match cipher
        .recv_frame_zeroizing_timeout(stream, PAIR_STEP_TIMEOUT)
        .await
    {
        Ok(v) => v,
        Err(_) => {
            session.record_pre_pin_failure(peer_ip, Instant::now());
            return Err(PairingError::SasMismatch);
        }
    };
    if msg_type != MSG_PAIR_P4 || p4_bytes.len() > PAIR_JSON_MAX_BYTES {
        session.record_pre_pin_failure(peer_ip, Instant::now());
        return Err(PairingError::ProtocolError);
    }
    let mut p4: P4Payload = match serde_json::from_slice(&p4_bytes) {
        Ok(v) => v,
        Err(_) => {
            session.record_pre_pin_failure(peer_ip, Instant::now());
            return Err(PairingError::ProtocolError);
        }
    };

    // 仅在 AEAD 解密成功后校验 PIN；错 PIN 计入全局 3 次销毁计数。
    if !constant_time_eq(p4.pin_6digit.as_bytes(), session.pin.as_bytes()) {
        let err = session.record_decrypted_wrong_pin();
        send_p5_error(&mut cipher, stream, err).await;
        return Err(err);
    }

    // PIN 正确后再校验空间/纪元/自配对/吊销/既有公钥/签名（出错零泄露本机显示名/space_id）。
    let peer_pk = match validate_peer_common(
        local,
        p4.protocol_version,
        p4.space_id_b,
        p4.key_epoch_b,
        p4.device_id_b,
        &p4.ed25519_pubkey_b_b64,
    ) {
        Ok(pk) => pk,
        Err(err) => {
            send_p5_error(&mut cipher, stream, err).await;
            return Err(err);
        }
    };
    let sig_b_vec = match decode_base64_standard(&p4.sig_b_init_b64) {
        Ok(v) => v,
        Err(_) => {
            send_p5_error(&mut cipher, stream, PairingError::SasMismatch).await;
            return Err(PairingError::SasMismatch);
        }
    };
    let sig_b_msg = build_sig_b_init_msg(
        &pairing_hs_hash,
        c_b,
        p4.protocol_version,
        p4.space_id_b,
        p4.key_epoch_b,
        p4.device_id_b,
        &peer_pk,
    );
    if verify_signature(&peer_pk, &sig_b_msg, &sig_b_vec).is_err() {
        send_p5_error(&mut cipher, stream, PairingError::SasMismatch).await;
        return Err(PairingError::SasMismatch);
    }

    let ik_a = local.device_keypair.public_key();
    let transcript_hash = compute_transcript_hash(
        &pairing_hs_hash,
        c_b,
        local.space_id,
        local.key_epoch,
        local.device_id,
        &ik_a,
        p4.space_id_b,
        p4.key_epoch_b,
        p4.device_id_b,
        &peer_pk,
        LAN_PROTOCOL_VERSION,
    );
    let pin_ok_mac = hmac_sha256_parts(
        &*pair_keys.confirm_mac_key,
        &[MAC_PIN_OK_PREFIX, &transcript_hash, &*pair_keys.sas_bytes],
    );
    let sig_a_msg = build_sig_a_sas_msg(&transcript_hash, &pair_keys.sas_bytes, &pin_ok_mac);
    let sig_a_sas = local
        .device_keypair
        .sign(&sig_a_msg)
        .map_err(|_| PairingError::Crypto)?;

    let p5 = P5OkPayload {
        status: String::from("ok"),
        protocol_version: LAN_PROTOCOL_VERSION,
        space_id_a: local.space_id,
        key_epoch_a: local.key_epoch,
        device_id_a: local.device_id,
        ed25519_pubkey_a_b64: encode_base64_standard(&ik_a),
        display_name_a: truncate_display_name(&local.display_name),
        pin_ok_mac_b64: encode_base64_standard(&pin_ok_mac),
        sig_a_sas_b64: encode_base64_standard(&sig_a_sas),
        listen_port: local.listen_port.filter(|p| *p != 0),
    };
    let p5_bytes = serde_json::to_vec(&p5).map_err(|_| PairingError::ProtocolError)?;
    cipher
        .send_frame(stream, MSG_PAIR_P5, &p5_bytes)
        .await
        .map_err(|_| PairingError::Io)?;

    // [BUG-1] 入站配对严禁把 TCP 临时源端口写入 last_known_addr；仅采信 AEAD 隧道内声明的 listen_port。
    let _ = peer_last_known_addr;
    let resolved_peer_addr = p4
        .listen_port
        .filter(|p| *p != 0)
        .map(|p| std::net::SocketAddr::new(peer_ip, p).to_string());

    let sas = PairingSas::from_sas_bytes(&pair_keys.sas_bytes);
    let peer_entry = LanPeerEntry::new_paired(
        p4.device_id_b,
        p4.space_id_b,
        peer_pk,
        std::mem::take(&mut p4.display_name_b),
        now_ms,
        resolved_peer_addr,
    );
    Ok(PendingPairing {
        role: PairingRole::Initiator,
        cipher,
        confirm_mac_key: pair_keys.confirm_mac_key,
        sas_bytes: pair_keys.sas_bytes,
        transcript_hash,
        self_keypair: local.device_keypair.clone(),
        peer_pubkey: peer_pk,
        sas,
        peer_entry,
        ephemeral_pub_a: e_a,
        nonce_a: n_a,
    })
}

/// 响应端（B）执行 `P1..P5` 并返回等待双屏 SAS 确认的 [`PendingPairing`]（**零落盘**）。
pub async fn responder_run_p1_to_p5<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    pin_6digit: &str,
    local: &PairingIdentity,
    peer_last_known_addr: Option<String>,
) -> Result<PendingPairing, PairingError> {
    if pin_6digit.len() != PAIR_PIN_LEN || !pin_6digit.bytes().all(|b| b.is_ascii_digit()) {
        return Err(PairingError::InvalidCode);
    }
    let now_ms = unix_now_ms();
    let (sk_b, e_b) = generate_ephemeral_x25519()?;
    let n_b = random_bytes::<32>().map_err(|_| PairingError::Crypto)?;
    let c_b = compute_commit_cb(&e_b, &n_b);

    let mut p1 = [0u8; PAIR_P1_LEN];
    p1[0..8].copy_from_slice(HELLO_MAGIC);
    p1[8..10].copy_from_slice(&HELLO_VERSION.to_be_bytes());
    p1[10] = HELLO_MODE_PAIR;
    p1[11] = 0;
    p1[12..44].copy_from_slice(&c_b);
    write_raw_frame(stream, &p1, MAX_HANDSHAKE_FRAME_BYTES)
        .await
        .map_err(|_| PairingError::Io)?;

    let p2 = timeout(
        PAIR_STEP_TIMEOUT,
        read_raw_frame(stream, MAX_HANDSHAKE_FRAME_BYTES),
    )
    .await
    .map_err(|_| PairingError::Timeout)?
    .map_err(|_| PairingError::Io)?;
    if p2.len() != PAIR_P2_LEN {
        return Err(PairingError::ProtocolError);
    }
    let e_a: [u8; 32] = p2[0..32].try_into().expect("fixed slice 32");
    let n_a: [u8; 32] = p2[32..64].try_into().expect("fixed slice 32");

    let mut p3 = [0u8; PAIR_P3_LEN];
    p3[0..32].copy_from_slice(&e_b);
    p3[32..64].copy_from_slice(&n_b);
    write_raw_frame(stream, &p3, MAX_HANDSHAKE_FRAME_BYTES)
        .await
        .map_err(|_| PairingError::Io)?;

    let pairing_hs_hash = compute_pairing_hs_hash(&p1, &e_a, &n_a, &e_b, &n_b);
    let dh_ss = x25519_agree(sk_b, &e_a)?;
    let pair_keys =
        derive_lan_pairing_keys(&dh_ss, &pairing_hs_hash).map_err(|_| PairingError::Crypto)?;

    let mut cipher = FramedCipher::new(
        *pair_keys.pair_c2s,
        *pair_keys.pair_s2c,
        true,
        MAX_HANDSHAKE_FRAME_BYTES,
    );

    let ik_b = local.device_keypair.public_key();
    let sig_b_msg = build_sig_b_init_msg(
        &pairing_hs_hash,
        &c_b,
        LAN_PROTOCOL_VERSION,
        local.space_id,
        local.key_epoch,
        local.device_id,
        &ik_b,
    );
    let sig_b_init = local
        .device_keypair
        .sign(&sig_b_msg)
        .map_err(|_| PairingError::Crypto)?;

    let p4 = P4Payload {
        pin_6digit: pin_6digit.to_string(),
        protocol_version: LAN_PROTOCOL_VERSION,
        space_id_b: local.space_id,
        key_epoch_b: local.key_epoch,
        device_id_b: local.device_id,
        ed25519_pubkey_b_b64: encode_base64_standard(&ik_b),
        display_name_b: truncate_display_name(&local.display_name),
        sig_b_init_b64: encode_base64_standard(&sig_b_init),
        listen_port: local.listen_port.filter(|p| *p != 0),
    };
    let p4_bytes = Zeroizing::new(
        serde_json::to_vec(&p4).map_err(|_| PairingError::ProtocolError)?,
    );
    drop(p4);
    cipher
        .send_frame(stream, MSG_PAIR_P4, &p4_bytes)
        .await
        .map_err(|_| PairingError::Io)?;

    let (msg_type, p5_bytes) = cipher
        .recv_frame_timeout(stream, PAIR_STEP_TIMEOUT)
        .await
        .map_err(|_| PairingError::SasMismatch)?;
    if msg_type != MSG_PAIR_P5 || p5_bytes.len() > PAIR_JSON_MAX_BYTES {
        return Err(PairingError::ProtocolError);
    }

    // 区分 status == "error" 与 status == "ok"。
    let raw_val: serde_json::Value =
        serde_json::from_slice(&p5_bytes).map_err(|_| PairingError::ProtocolError)?;
    let status = raw_val
        .get("status")
        .and_then(|v| v.as_str())
        .ok_or(PairingError::ProtocolError)?;
    if status == "error" {
        let err_p5: P5ErrPayload =
            serde_json::from_value(raw_val).map_err(|_| PairingError::ProtocolError)?;
        return Err(PairingError::from_wire_code(&err_p5.code));
    }
    if status != "ok" {
        return Err(PairingError::ProtocolError);
    }

    let p5: P5OkPayload =
        serde_json::from_value(raw_val).map_err(|_| PairingError::ProtocolError)?;
    let peer_pk = validate_peer_common(
        local,
        p5.protocol_version,
        p5.space_id_a,
        p5.key_epoch_a,
        p5.device_id_a,
        &p5.ed25519_pubkey_a_b64,
    )?;

    let transcript_hash = compute_transcript_hash(
        &pairing_hs_hash,
        &c_b,
        p5.space_id_a,
        p5.key_epoch_a,
        p5.device_id_a,
        &peer_pk,
        local.space_id,
        local.key_epoch,
        local.device_id,
        &ik_b,
        LAN_PROTOCOL_VERSION,
    );
    let expected_pin_ok_mac = hmac_sha256_parts(
        &*pair_keys.confirm_mac_key,
        &[MAC_PIN_OK_PREFIX, &transcript_hash, &*pair_keys.sas_bytes],
    );
    let got_mac =
        decode_base64_standard(&p5.pin_ok_mac_b64).map_err(|_| PairingError::SasMismatch)?;
    if !constant_time_eq(&got_mac, &expected_pin_ok_mac) {
        return Err(PairingError::SasMismatch);
    }
    let got_sig =
        decode_base64_standard(&p5.sig_a_sas_b64).map_err(|_| PairingError::SasMismatch)?;
    let sig_a_msg =
        build_sig_a_sas_msg(&transcript_hash, &pair_keys.sas_bytes, &expected_pin_ok_mac);
    verify_signature(&peer_pk, &sig_a_msg, &got_sig).map_err(|_| PairingError::SasMismatch)?;

    let sas = PairingSas::from_sas_bytes(&pair_keys.sas_bytes);
    let peer_entry = LanPeerEntry::new_paired(
        p5.device_id_a,
        p5.space_id_a,
        peer_pk,
        p5.display_name_a,
        now_ms,
        peer_last_known_addr,
    );
    Ok(PendingPairing {
        role: PairingRole::Responder,
        cipher,
        confirm_mac_key: pair_keys.confirm_mac_key,
        sas_bytes: pair_keys.sas_bytes,
        transcript_hash,
        self_keypair: local.device_keypair.clone(),
        peer_pubkey: peer_pk,
        sas,
        peer_entry,
        ephemeral_pub_a: e_a,
        nonce_a: n_a,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn p4_payload_debug_redacts_pin() {
        let secret_pin = "847291";
        let p4 = P4Payload {
            pin_6digit: secret_pin.to_string(),
            protocol_version: LAN_PROTOCOL_VERSION,
            space_id_b: Uuid::new_v4(),
            key_epoch_b: 1,
            device_id_b: Uuid::new_v4(),
            ed25519_pubkey_b_b64: String::from("AAAA"),
            display_name_b: String::from("Bob"),
            sig_b_init_b64: String::from("BBBB"),
            listen_port: Some(47890),
        };
        let dbg = format!("{p4:?}");
        assert!(dbg.contains("<redacted>"));
        assert!(!dbg.contains(secret_pin));
    }
}
