//! Phase 1b 同步加密底座：Argon2id、冻结 HKDF-SHA256 域分离、XChaCha20-Poly1305、
//! 定长 72B 根密钥包裹、恢复码、Ed25519 设备签名与本地密钥保护抽象。
//!
//! 安全纪律：
//! - 错误枚举全部使用编译期固定短语，严禁回显口令、恢复码、密文、密钥或路径；
//! - 所有秘密缓冲均以 [`Zeroizing`] 包裹，涉及秘密的结构体手写脱敏 [`fmt::Debug`]；
//! - 所有随机材料（salt、nonce、space_id、file_id、恢复码熵）显式由 `ring::rand::SystemRandom` 填充；
//! - `DpapiKeyProtector` 使用独立域熵 `b"TKtermial/sync/local-root-key/v1"`，与 `vault.json` 隔离。

use std::fmt;

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use data_encoding::BASE32_NOPAD;
use hkdf::Hkdf;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{self, Ed25519KeyPair, KeyPair, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::credentials::constant_time_eq;
#[cfg(windows)]
use crate::credentials::{dpapi_protect_with_entropy, dpapi_unprotect_with_entropy};
use crate::fs_guard;

/// Argon2id 算法标识。
pub const KDF_ALG_ARGON2ID: &str = "argon2id";
/// Argon2 版本号（0x13 = 19）。
pub const KDF_VERSION_V19: u32 = 19;

/// 默认生产 Argon2id 内存开销（64 MiB）。
pub const KDF_DEFAULT_M_KIB: u32 = 65_536;
/// 默认生产 Argon2id 迭代次数。
pub const KDF_DEFAULT_T_COST: u32 = 3;
/// 默认生产 Argon2id 并行度（无 `parallel` 特征，单线程执行）。
pub const KDF_DEFAULT_P_COST: u32 = 1;

/// 反降级下限：内存 19 MiB。
pub const KDF_MIN_M_KIB: u32 = 19_456;
/// 反降级下限：迭代 2 次。
pub const KDF_MIN_T_COST: u32 = 2;
/// 反降级下限：并行度 1。
pub const KDF_MIN_P_COST: u32 = 1;

/// 单线程防 OOM 上限：内存 512 MiB。
pub const KDF_MAX_M_KIB: u32 = 524_288;
/// 防 DoS 上限：迭代 10 次。
pub const KDF_MAX_T_COST: u32 = 10;
/// 防 DoS 上限：并行度 4。
pub const KDF_MAX_P_COST: u32 = 4;

/// 盐字节数。
pub const SALT_LEN: usize = 16;
/// XChaCha20-Poly1305 Nonce 字节数。
pub const NONCE_LEN: usize = 24;
/// 对称密钥字节数。
pub const KEY_LEN: usize = 32;
/// Poly1305 认证标签字节数。
pub const TAG_LEN: usize = 16;
/// 定长包裹根密钥字节数（`24B nonce + 32B ct + 16B tag`）。
pub const WRAPPED_KEY_LEN: usize = NONCE_LEN + KEY_LEN + TAG_LEN;
/// 记录密文最小长度（`24B nonce + 16B tag`）。
pub const MIN_RECORD_CT_LEN: usize = NONCE_LEN + TAG_LEN;

/// 同步/快照口令最小 Unicode 字符数。
pub const PASSPHRASE_MIN_CHARS: usize = 12;
/// 同步/快照口令最大 UTF-8 字节数。
pub const PASSPHRASE_MAX_BYTES: usize = 4_096;

/// 恢复码原始熵字节数。
pub const RECOVERY_RAW_LEN: usize = 32;
/// 恢复码校验和字节数。
pub const RECOVERY_CHECKSUM_LEN: usize = 2;
/// 恢复码 Base32（无填充）字符数：`ceil(34 * 8 / 5) = 55`。
pub const RECOVERY_ENCODED_LEN: usize = 55;
/// 恢复码分组大小（11 组 × 5 字符）。
pub const RECOVERY_GROUP_LEN: usize = 5;

/// 同步层本地根密钥 DPAPI 独立域熵（严禁与 `vault.json` 混用）。
pub const SYNC_DPAPI_ENTROPY: &[u8] = b"TKtermial/sync/local-root-key/v1";

/// 冻结域前缀。
const AAD_RECORD_PREFIX: &[u8] = b"TKSYNC1\0";
const AAD_WRAP_PREFIX: &[u8] = b"TKWRAP1\0";
const HKDF_INFO_RECORD: &[u8] = b"tktermial/v1/record-key\0";
const HKDF_INFO_MANIFEST: &[u8] = b"tktermial/v1/space-manifest\0";
const HKDF_INFO_PASSPHRASE_WRAP: &[u8] = b"tktermial/v1/passphrase-wrap\0";
const HKDF_INFO_RECOVERY_WRAP: &[u8] = b"tktermial/v1/recovery-wrap\0";
const HKDF_INFO_SNAPSHOT: &[u8] = b"tktermial/v1/snapshot-v1\0";
const HKDF_INFO_DEVICE_MANIFEST: &[u8] = b"tktermial/v1/device-manifest\0";
const HKDF_INFO_GIST_BUNDLE: &[u8] = b"tktermial/v1/gist-bundle\0";
const HKDF_INFO_LAN_DISCOVERY_TAG: &[u8] = b"tktermial/v1/lan-discovery-tag\0";
const HKDF_INFO_LAN_SESSION_KEY: &[u8] = b"tktermial/v1/lan-session-key\0";
const HKDF_INFO_LAN_PAIRING_SAS: &[u8] = b"tktermial/v1/lan-pairing-sas\0";
const RECOVERY_CHECKSUM_PREFIX: &[u8] = b"tktermial/v1/recovery-checksum\0";

/// `TKDEV1\0` 设备清单密文信封魔数（7 字节）。
pub const DEV_MAN_MAGIC: &[u8; 7] = b"TKDEV1\0";
/// `TKDEV1\0` 设备清单信封版本。
pub const DEV_MAN_VERSION: u16 = 1;
/// `TKDEV1\0` 固定头字节长度：`7 + 2 + 16 + 16 + 8 + 8 + 4 = 61`。
pub const DEV_MAN_HEADER_LEN: usize = 7 + 2 + 16 + 16 + 8 + 8 + 4;
/// `TKDEV1\0` Ed25519 签名长度。
pub const DEV_MAN_SIG_LEN: usize = 64;
/// `TKDEV1\0` 整个设备清单信封硬上限（8 MiB）。
pub const MAX_DEV_MANIFEST_BYTES: usize = 8 * 1024 * 1024;

/// 加密底座错误（全编译期固定短语，零秘密/零密文/零路径回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SyncCryptoError {
    #[error("sync crypto: invalid passphrase")]
    InvalidPassphrase,
    #[error("sync crypto: passphrase too short")]
    PassphraseTooShort,
    #[error("sync crypto: invalid kdf parameters")]
    InvalidKdfParams,
    #[error("sync crypto: invalid recovery code")]
    InvalidRecoveryCode,
    #[error("sync crypto: invalid record id")]
    InvalidRecordId,
    #[error("sync crypto: invalid nonce")]
    InvalidNonce,
    #[error("sync crypto: invalid wrapped key")]
    InvalidWrappedKey,
    #[error("sync crypto: aead operation failed")]
    AeadFailed,
    #[error("sync crypto: key protector unavailable")]
    KeyProtectorUnavailable,
    #[error("sync crypto: key protector failed")]
    KeyProtectorFailed,
    #[error("sync crypto: rng failed")]
    RngFailed,
    #[error("sync crypto: signature invalid")]
    SignatureInvalid,
    #[error("sync crypto: unsupported version")]
    UnsupportedVersion,
    #[error("sync crypto: internal error")]
    Internal,
}

/// Argon2id 参数描述（落盘与信封公开头共享）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KdfParams {
    pub alg: String,
    pub v: u32,
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
}

impl KdfParams {
    /// 默认生产参数：`64 MiB`, `t = 3`, `p = 1`, Argon2id v19。
    pub fn default_production() -> Self {
        Self {
            alg: String::from(KDF_ALG_ARGON2ID),
            v: KDF_VERSION_V19,
            m_kib: KDF_DEFAULT_M_KIB,
            t: KDF_DEFAULT_T_COST,
            p: KDF_DEFAULT_P_COST,
        }
    }

    /// 仅供单元测试使用的低成本参数。
    #[cfg(test)]
    pub(crate) fn test_kdf_params() -> Self {
        Self {
            alg: String::from(KDF_ALG_ARGON2ID),
            v: KDF_VERSION_V19,
            m_kib: 256,
            t: 1,
            p: 1,
        }
    }
}

/// 严格校验 Argon2id 生产参数范围（防降级 + 防单线程 OOM / DoS）。
pub fn validate_kdf_params(params: &KdfParams) -> Result<(), SyncCryptoError> {
    if params.alg != KDF_ALG_ARGON2ID || params.v != KDF_VERSION_V19 {
        return Err(SyncCryptoError::InvalidKdfParams);
    }
    if !(KDF_MIN_M_KIB..=KDF_MAX_M_KIB).contains(&params.m_kib) {
        return Err(SyncCryptoError::InvalidKdfParams);
    }
    if !(KDF_MIN_T_COST..=KDF_MAX_T_COST).contains(&params.t) {
        return Err(SyncCryptoError::InvalidKdfParams);
    }
    if !(KDF_MIN_P_COST..=KDF_MAX_P_COST).contains(&params.p) {
        return Err(SyncCryptoError::InvalidKdfParams);
    }
    if params.m_kib < params.p.saturating_mul(8) {
        return Err(SyncCryptoError::InvalidKdfParams);
    }
    Ok(())
}

/// 校验生产口令长度（`>= 12` Unicode 字符，`<= 4096` UTF-8 字节）。
pub fn validate_passphrase_len(passphrase: &str) -> Result<(), SyncCryptoError> {
    if passphrase.len() > PASSPHRASE_MAX_BYTES {
        return Err(SyncCryptoError::InvalidPassphrase);
    }
    if passphrase.chars().count() < PASSPHRASE_MIN_CHARS {
        return Err(SyncCryptoError::PassphraseTooShort);
    }
    Ok(())
}

/// 使用 `ring::rand::SystemRandom` 填充固定长度随机字节。
pub fn random_bytes<const N: usize>() -> Result<[u8; N], SyncCryptoError> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; N];
    rng.fill(&mut buf).map_err(|_| SyncCryptoError::RngFailed)?;
    Ok(buf)
}

/// 生成随机 UUID v4（底层由 `uuid` / CSPRNG 提供）。
pub fn random_space_id() -> Result<Uuid, SyncCryptoError> {
    let mut bytes = random_bytes::<16>()?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(Uuid::from_bytes(bytes))
}

fn run_argon2id(
    passphrase: &str,
    salt: &[u8],
    params: &KdfParams,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    if salt.len() != SALT_LEN {
        return Err(SyncCryptoError::InvalidKdfParams);
    }
    let argon_params = Params::new(params.m_kib, params.t, params.p, Some(KEY_LEN))
        .map_err(|_| SyncCryptoError::InvalidKdfParams)?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, argon_params);
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    argon2
        .hash_password_into(passphrase.as_bytes(), salt, &mut *out)
        .map_err(|_| SyncCryptoError::Internal)?;
    Ok(out)
}

/// 生产 Argon2id 密钥派生（强制校验口令长度、盐长度与反降级参数边界）。
pub fn derive_key_argon2id(
    passphrase: &str,
    salt: &[u8],
    params: &KdfParams,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    validate_passphrase_len(passphrase)?;
    validate_kdf_params(params)?;
    run_argon2id(passphrase, salt, params)
}

/// 仅供单元测试调用的低成本 Argon2id 派生入口（非测试构建物理不存在）。
#[cfg(test)]
pub(crate) fn derive_key_with_params_unchecked_for_test(
    passphrase: &str,
    salt: &[u8],
    params: &KdfParams,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    validate_passphrase_len(passphrase)?;
    run_argon2id(passphrase, salt, params)
}

/// 校验记录 ID 语法（非空、UTF-8 字节长 `<= u16::MAX`、无禁止控制/Bidi/不可见字符）。
pub fn validate_record_id_syntax(record_id: &str) -> Result<(), SyncCryptoError> {
    if record_id.is_empty() {
        return Err(SyncCryptoError::InvalidRecordId);
    }
    if record_id.len() > usize::from(u16::MAX) {
        return Err(SyncCryptoError::InvalidRecordId);
    }
    if fs_guard::has_forbidden_path_chars(record_id) {
        return Err(SyncCryptoError::InvalidRecordId);
    }
    Ok(())
}

/// 冻结 HKDF-SHA256 #1：派生单条记录密钥。
///
/// `salt = nonce(24B)`，
/// `info = b"tktermial/v1/record-key\0" || space_id(16B) || key_epoch(u64 BE) || kind_u8(1B) || record_id_utf8`。
pub fn derive_record_key(
    root_key: &[u8; KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    space_id: Uuid,
    key_epoch: u64,
    kind_u8: u8,
    record_id: &str,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    if !(1..=7).contains(&kind_u8) {
        return Err(SyncCryptoError::InvalidRecordId);
    }
    validate_record_id_syntax(record_id)?;
    let hk = Hkdf::<Sha256>::new(Some(nonce.as_slice()), root_key);
    let epoch_be = key_epoch.to_be_bytes();
    let kind_byte = [kind_u8];
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(
        &[
            HKDF_INFO_RECORD,
            space_id.as_bytes().as_slice(),
            &epoch_be,
            &kind_byte,
            record_id.as_bytes(),
        ],
        &mut *out,
    )
    .map_err(|_| SyncCryptoError::Internal)?;
    Ok(out)
}

/// 冻结 HKDF-SHA256 #2：派生空间清单私有体密钥。
///
/// `salt = space_salt(16B)`，
/// `info = b"tktermial/v1/space-manifest\0" || space_id(16B) || key_epoch(u64 BE)`。
pub fn derive_manifest_key(
    root_key: &[u8; KEY_LEN],
    space_salt: &[u8; SALT_LEN],
    space_id: Uuid,
    key_epoch: u64,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(space_salt.as_slice()), root_key);
    let epoch_be = key_epoch.to_be_bytes();
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(
        &[HKDF_INFO_MANIFEST, space_id.as_bytes().as_slice(), &epoch_be],
        &mut *out,
    )
    .map_err(|_| SyncCryptoError::Internal)?;
    Ok(out)
}

/// 冻结 HKDF-SHA256 #3：派生口令包裹根密钥 KEK。
///
/// `salt = space_salt(16B)`，
/// `info = b"tktermial/v1/passphrase-wrap\0" || space_id(16B) || key_epoch(u64 BE)`。
pub fn derive_passphrase_wrap_key(
    pass_derived: &[u8; KEY_LEN],
    space_salt: &[u8; SALT_LEN],
    space_id: Uuid,
    key_epoch: u64,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(space_salt.as_slice()), pass_derived);
    let epoch_be = key_epoch.to_be_bytes();
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(
        &[
            HKDF_INFO_PASSPHRASE_WRAP,
            space_id.as_bytes().as_slice(),
            &epoch_be,
        ],
        &mut *out,
    )
    .map_err(|_| SyncCryptoError::Internal)?;
    Ok(out)
}

/// 冻结 HKDF-SHA256 #4：派生恢复码包裹根密钥 KEK。
///
/// `salt = space_salt(16B)`，
/// `info = b"tktermial/v1/recovery-wrap\0" || space_id(16B) || key_epoch(u64 BE)`。
pub fn derive_recovery_wrap_key(
    recovery_raw: &[u8; RECOVERY_RAW_LEN],
    space_salt: &[u8; SALT_LEN],
    space_id: Uuid,
    key_epoch: u64,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(space_salt.as_slice()), recovery_raw);
    let epoch_be = key_epoch.to_be_bytes();
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(
        &[
            HKDF_INFO_RECOVERY_WRAP,
            space_id.as_bytes().as_slice(),
            &epoch_be,
        ],
        &mut *out,
    )
    .map_err(|_| SyncCryptoError::Internal)?;
    Ok(out)
}

/// 冻结 HKDF-SHA256 #5：派生 `.tksnap` 快照加密密钥。
///
/// `salt = file_id(16B)`，
/// `info = b"tktermial/v1/snapshot-v1\0" || file_id(16B)`。
pub fn derive_snapshot_key(
    snapshot_root_key: &[u8; KEY_LEN],
    file_id: &[u8; SALT_LEN],
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(file_id.as_slice()), snapshot_root_key);
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(&[HKDF_INFO_SNAPSHOT, file_id.as_slice()], &mut *out)
        .map_err(|_| SyncCryptoError::Internal)?;
    Ok(out)
}

/// 冻结 HKDF-SHA256 #6：派生设备清单信封（`TKDEV1\0`）密钥。
///
/// 生成顺序：**先**用 CSPRNG 生成随机 `nonce(24B)`，**再**以 `salt = nonce(24B)` 派生密钥：
/// `info = b"tktermial/v1/device-manifest\0" || space_id(16B) || key_epoch(u64 BE) || device_id(16B)`。
pub fn derive_device_manifest_key(
    root_key: &[u8; KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    space_id: Uuid,
    key_epoch: u64,
    device_id: Uuid,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(nonce.as_slice()), root_key);
    let epoch_be = key_epoch.to_be_bytes();
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(
        &[
            HKDF_INFO_DEVICE_MANIFEST,
            space_id.as_bytes().as_slice(),
            &epoch_be,
            device_id.as_bytes().as_slice(),
        ],
        &mut *out,
    )
    .map_err(|_| SyncCryptoError::Internal)?;
    Ok(out)
}

/// 冻结 HKDF-SHA256 #7：派生 GitHub Gist 外层包级密文信封（`TKGST1\0`）密钥。
///
/// 生成顺序：**先**用 CSPRNG 生成随机 `nonce(24B)`，**再**以 `salt = nonce(24B)` 派生密钥：
/// `info = b"tktermial/v1/gist-bundle\0" || space_id(16B) || key_epoch(u64 BE) || device_id(16B)`。
pub fn derive_gist_bundle_key(
    root_key: &[u8; KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    space_id: Uuid,
    key_epoch: u64,
    device_id: Uuid,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(nonce.as_slice()), root_key);
    let epoch_be = key_epoch.to_be_bytes();
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(
        &[
            HKDF_INFO_GIST_BUNDLE,
            space_id.as_bytes().as_slice(),
            &epoch_be,
            device_id.as_bytes().as_slice(),
        ],
        &mut *out,
    )
    .map_err(|_| SyncCryptoError::Internal)?;
    Ok(out)
}

/// Phase 3 LAN 会话密钥阶段标识（HKDF #9）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum LanSessionStage {
    Handshake = 0x01,
    App = 0x02,
}

/// Phase 3 LAN 会话方向标识（HKDF #9）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum LanSessionDirection {
    ClientToServer = 0x01,
    ServerToClient = 0x02,
}

/// Phase 3 LAN 双向会话密钥（`Debug` 脱敏，`Zeroizing` 承载）。
pub struct LanSessionKeys {
    pub c2s: Zeroizing<[u8; KEY_LEN]>,
    pub s2c: Zeroizing<[u8; KEY_LEN]>,
}

impl fmt::Debug for LanSessionKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LanSessionKeys")
            .field("c2s", &"<redacted>")
            .field("s2c", &"<redacted>")
            .finish()
    }
}

/// Phase 3 LAN 配对派生密钥集合（HKDF #10，`Debug` 脱敏，`Zeroizing` 承载）。
pub struct LanPairingKeys {
    pub pair_c2s: Zeroizing<[u8; KEY_LEN]>,
    pub pair_s2c: Zeroizing<[u8; KEY_LEN]>,
    pub sas_bytes: Zeroizing<[u8; 16]>,
    pub confirm_mac_key: Zeroizing<[u8; KEY_LEN]>,
}

impl fmt::Debug for LanPairingKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LanPairingKeys")
            .field("pair_c2s", &"<redacted>")
            .field("pair_s2c", &"<redacted>")
            .field("sas_bytes", &"<redacted>")
            .field("confirm_mac_key", &"<redacted>")
            .finish()
    }
}

/// 冻结 HKDF-SHA256 #8：派生局域网发现信标与 `space_tag_proof` 密钥。
///
/// `salt = space_id(16B)`，`ikm = root_key(32B)`，
/// `info = b"tktermial/v1/lan-discovery-tag\0" || space_id(16B) || key_epoch(u64 BE)`。
pub fn derive_lan_discovery_key(
    root_key: &[u8; KEY_LEN],
    space_id: Uuid,
    key_epoch: u64,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(space_id.as_bytes().as_slice()), root_key);
    let epoch_be = key_epoch.to_be_bytes();
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(
        &[
            HKDF_INFO_LAN_DISCOVERY_TAG,
            space_id.as_bytes().as_slice(),
            &epoch_be,
        ],
        &mut *out,
    )
    .map_err(|_| SyncCryptoError::Internal)?;
    Ok(out)
}

/// 冻结 HKDF-SHA256 #9：派生局域网双向会话密钥（握手态 / 应用态）。
///
/// - 握手态（`Handshake`）：`salt = h1(32B)`，`ikm = dh_ss(32B)`，`root_key_for_app` 必须为 `None`；
/// - 应用态（`App`）：`salt = h3(32B)`，`ikm = dh_ss(32B) || root_key(32B)`，`root_key_for_app` 必须为 `Some`；
/// - `info = b"tktermial/v1/lan-session-key\0" || stage_u8(1B) || space_id(16B) || key_epoch(u64 BE) || dir_u8(1B)`。
pub fn derive_lan_session_keys(
    stage: LanSessionStage,
    salt_hash: &[u8; 32],
    dh_ss: &[u8; KEY_LEN],
    root_key_for_app: Option<&[u8; KEY_LEN]>,
    space_id: Uuid,
    key_epoch: u64,
) -> Result<LanSessionKeys, SyncCryptoError> {
    let hk = match (stage, root_key_for_app) {
        (LanSessionStage::Handshake, None) => {
            Hkdf::<Sha256>::new(Some(salt_hash.as_slice()), dh_ss.as_slice())
        }
        (LanSessionStage::App, Some(root_key)) => {
            let mut ikm = Zeroizing::new([0u8; KEY_LEN * 2]);
            ikm[..KEY_LEN].copy_from_slice(dh_ss);
            ikm[KEY_LEN..].copy_from_slice(root_key);
            Hkdf::<Sha256>::new(Some(salt_hash.as_slice()), ikm.as_slice())
        }
        _ => return Err(SyncCryptoError::Internal),
    };
    let stage_byte = [stage as u8];
    let epoch_be = key_epoch.to_be_bytes();
    let dir_c2s = [LanSessionDirection::ClientToServer as u8];
    let dir_s2c = [LanSessionDirection::ServerToClient as u8];

    let mut c2s = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(
        &[
            HKDF_INFO_LAN_SESSION_KEY,
            &stage_byte,
            space_id.as_bytes().as_slice(),
            &epoch_be,
            &dir_c2s,
        ],
        &mut *c2s,
    )
    .map_err(|_| SyncCryptoError::Internal)?;

    let mut s2c = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(
        &[
            HKDF_INFO_LAN_SESSION_KEY,
            &stage_byte,
            space_id.as_bytes().as_slice(),
            &epoch_be,
            &dir_s2c,
        ],
        &mut *s2c,
    )
    .map_err(|_| SyncCryptoError::Internal)?;

    Ok(LanSessionKeys { c2s, s2c })
}

/// 冻结 HKDF-SHA256 #10：派生局域网配对隧道密钥、SAS 与确认 MAC 密钥。
///
/// `salt = pairing_hs_hash(32B)`，`ikm = dh_ss(32B)`，
/// `info = b"tktermial/v1/lan-pairing-sas\0" || purpose_u8(1B)`：
/// - `0x01`: `pair_c2s` (32B)
/// - `0x02`: `pair_s2c` (32B)
/// - `0x03`: `sas_bytes` (16B)
/// - `0x04`: `confirm_mac_key` (32B)
pub fn derive_lan_pairing_keys(
    dh_ss: &[u8; KEY_LEN],
    pairing_hs_hash: &[u8; 32],
) -> Result<LanPairingKeys, SyncCryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(pairing_hs_hash.as_slice()), dh_ss.as_slice());

    let mut pair_c2s = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(&[HKDF_INFO_LAN_PAIRING_SAS, &[0x01]], &mut *pair_c2s)
        .map_err(|_| SyncCryptoError::Internal)?;

    let mut pair_s2c = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(&[HKDF_INFO_LAN_PAIRING_SAS, &[0x02]], &mut *pair_s2c)
        .map_err(|_| SyncCryptoError::Internal)?;

    let mut sas_bytes = Zeroizing::new([0u8; 16]);
    hk.expand_multi_info(&[HKDF_INFO_LAN_PAIRING_SAS, &[0x03]], &mut *sas_bytes)
        .map_err(|_| SyncCryptoError::Internal)?;

    let mut confirm_mac_key = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand_multi_info(&[HKDF_INFO_LAN_PAIRING_SAS, &[0x04]], &mut *confirm_mac_key)
        .map_err(|_| SyncCryptoError::Internal)?;

    Ok(LanPairingKeys {
        pair_c2s,
        pair_s2c,
        sas_bytes,
        confirm_mac_key,
    })
}

/// 已解析的 `TKDEV1\0` 固定头部（61 字节）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ParsedDeviceManifestHeader {
    pub version: u16,
    pub space_id: Uuid,
    pub device_id: Uuid,
    pub key_epoch: u64,
    pub manifest_seq: u64,
    pub ct_len: usize,
}

/// 构建 `TKDEV1\0` 偏移 `0..61` 的精确 AEAD AAD 字节数组。
pub fn build_device_manifest_aad(
    space_id: Uuid,
    device_id: Uuid,
    key_epoch: u64,
    manifest_seq: u64,
    ct_len: u32,
) -> [u8; DEV_MAN_HEADER_LEN] {
    let mut aad = [0u8; DEV_MAN_HEADER_LEN];
    aad[0..7].copy_from_slice(DEV_MAN_MAGIC);
    aad[7..9].copy_from_slice(&DEV_MAN_VERSION.to_be_bytes());
    aad[9..25].copy_from_slice(space_id.as_bytes());
    aad[25..41].copy_from_slice(device_id.as_bytes());
    aad[41..49].copy_from_slice(&key_epoch.to_be_bytes());
    aad[49..57].copy_from_slice(&manifest_seq.to_be_bytes());
    aad[57..61].copy_from_slice(&ct_len.to_be_bytes());
    aad
}

/// 解析并校验 `TKDEV1\0` 头部与精确总长度（`61 + ct_len + 64`，拒截断、尾随字节与超限）。
pub fn parse_device_manifest_header(
    bytes: &[u8],
) -> Result<ParsedDeviceManifestHeader, SyncCryptoError> {
    if bytes.len() > MAX_DEV_MANIFEST_BYTES {
        return Err(SyncCryptoError::InvalidWrappedKey);
    }
    if bytes.len() < DEV_MAN_HEADER_LEN + MIN_RECORD_CT_LEN + DEV_MAN_SIG_LEN {
        return Err(SyncCryptoError::AeadFailed);
    }
    if &bytes[0..7] != DEV_MAN_MAGIC {
        return Err(SyncCryptoError::AeadFailed);
    }
    let version = u16::from_be_bytes([bytes[7], bytes[8]]);
    if version != DEV_MAN_VERSION {
        return Err(SyncCryptoError::UnsupportedVersion);
    }
    let space_id = Uuid::from_slice(&bytes[9..25]).map_err(|_| SyncCryptoError::AeadFailed)?;
    let device_id = Uuid::from_slice(&bytes[25..41]).map_err(|_| SyncCryptoError::AeadFailed)?;
    let key_epoch = u64::from_be_bytes(bytes[41..49].try_into().map_err(|_| SyncCryptoError::AeadFailed)?);
    let manifest_seq =
        u64::from_be_bytes(bytes[49..57].try_into().map_err(|_| SyncCryptoError::AeadFailed)?);
    let ct_len = u32::from_be_bytes(bytes[57..61].try_into().map_err(|_| SyncCryptoError::AeadFailed)?)
        as usize;
    if ct_len < MIN_RECORD_CT_LEN {
        return Err(SyncCryptoError::AeadFailed);
    }
    let expected_total = DEV_MAN_HEADER_LEN
        .checked_add(ct_len)
        .and_then(|n| n.checked_add(DEV_MAN_SIG_LEN))
        .ok_or(SyncCryptoError::AeadFailed)?;
    if expected_total > MAX_DEV_MANIFEST_BYTES || bytes.len() != expected_total {
        return Err(SyncCryptoError::AeadFailed);
    }
    Ok(ParsedDeviceManifestHeader {
        version,
        space_id,
        device_id,
        key_epoch,
        manifest_seq,
        ct_len,
    })
}

/// 封装并签名 `TKDEV1\0` 设备清单信封（先随机 24B nonce → HKDF #6 → AEAD → 对 `0..(61+ct_len)` 签名）。
pub fn seal_device_manifest_envelope(
    root_key: &[u8; KEY_LEN],
    keypair: &DeviceKeypair,
    space_id: Uuid,
    device_id: Uuid,
    key_epoch: u64,
    manifest_seq: u64,
    plaintext: &[u8],
) -> Result<Vec<u8>, SyncCryptoError> {
    let ct_len_usize = plaintext
        .len()
        .checked_add(MIN_RECORD_CT_LEN)
        .ok_or(SyncCryptoError::Internal)?;
    let total_len = DEV_MAN_HEADER_LEN
        .checked_add(ct_len_usize)
        .and_then(|n| n.checked_add(DEV_MAN_SIG_LEN))
        .ok_or(SyncCryptoError::Internal)?;
    if total_len > MAX_DEV_MANIFEST_BYTES {
        return Err(SyncCryptoError::InvalidWrappedKey);
    }
    let ct_len_u32 = u32::try_from(ct_len_usize).map_err(|_| SyncCryptoError::Internal)?;
    let nonce = random_bytes::<NONCE_LEN>()?;
    let subkey = derive_device_manifest_key(root_key, &nonce, space_id, key_epoch, device_id)?;
    let aad = build_device_manifest_aad(space_id, device_id, key_epoch, manifest_seq, ct_len_u32);
    let ct_and_tag = aead_encrypt_with_nonce(&subkey, &nonce, &aad, plaintext)?;
    debug_assert_eq!(NONCE_LEN + ct_and_tag.len(), ct_len_usize);

    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(&aad);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct_and_tag);
    let sig = keypair.sign(&out)?;
    out.extend_from_slice(&sig);
    debug_assert_eq!(out.len(), total_len);
    Ok(out)
}

/// 验签 `TKDEV1\0`（严格在解密之前执行，覆盖偏移 `0..(61 + ct_len)`）。
pub fn verify_device_manifest_signature(
    bytes: &[u8],
    pubkey: &[u8; 32],
) -> Result<ParsedDeviceManifestHeader, SyncCryptoError> {
    let header = parse_device_manifest_header(bytes)?;
    let signed_end = DEV_MAN_HEADER_LEN + header.ct_len;
    verify_signature(pubkey, &bytes[..signed_end], &bytes[signed_end..])?;
    Ok(header)
}

/// 在调用方已完成头部校验、吊销检查、验签与 `manifest_seq` 防回放后解密 `TKDEV1\0` 私有体。
pub fn decrypt_device_manifest_body(
    root_key: &[u8; KEY_LEN],
    bytes: &[u8],
) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError> {
    let header = parse_device_manifest_header(bytes)?;
    let sealed_start = DEV_MAN_HEADER_LEN;
    let sealed_end = DEV_MAN_HEADER_LEN + header.ct_len;
    let sealed = &bytes[sealed_start..sealed_end];
    let nonce: &[u8; NONCE_LEN] = sealed[..NONCE_LEN]
        .try_into()
        .map_err(|_| SyncCryptoError::InvalidNonce)?;
    let subkey = derive_device_manifest_key(
        root_key,
        nonce,
        header.space_id,
        header.key_epoch,
        header.device_id,
    )?;
    aead_decrypt_with_nonce(&subkey, nonce, &bytes[..DEV_MAN_HEADER_LEN], &sealed[NONCE_LEN..])
}

/// 规范化记录二进制 AAD（含 `key_epoch(u64 BE)` 封堵跨纪元重放）。
#[allow(clippy::too_many_arguments)]
pub fn build_record_aad(
    space_id: Uuid,
    key_epoch: u64,
    kind_u8: u8,
    deleted: bool,
    rev_counter: u64,
    rev_device_id: Uuid,
    content_hash: &[u8; 32],
    record_id: &str,
) -> Result<Vec<u8>, SyncCryptoError> {
    if !(1..=7).contains(&kind_u8) {
        return Err(SyncCryptoError::InvalidRecordId);
    }
    validate_record_id_syntax(record_id)?;
    let id_len = u16::try_from(record_id.len()).map_err(|_| SyncCryptoError::InvalidRecordId)?;
    let mut aad = Vec::with_capacity(
        AAD_RECORD_PREFIX.len() + 16 + 8 + 1 + 1 + 8 + 16 + 32 + 2 + record_id.len(),
    );
    aad.extend_from_slice(AAD_RECORD_PREFIX);
    aad.extend_from_slice(space_id.as_bytes());
    aad.extend_from_slice(&key_epoch.to_be_bytes());
    aad.push(kind_u8);
    aad.push(u8::from(deleted));
    aad.extend_from_slice(&rev_counter.to_be_bytes());
    aad.extend_from_slice(rev_device_id.as_bytes());
    aad.extend_from_slice(content_hash);
    aad.extend_from_slice(&id_len.to_be_bytes());
    aad.extend_from_slice(record_id.as_bytes());
    Ok(aad)
}

/// 使用 XChaCha20-Poly1305 加密并返回密文与认证标签（不含 nonce 前缀）。
pub fn aead_encrypt_with_nonce(
    key: &[u8; KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, SyncCryptoError> {
    let cipher = XChaCha20Poly1305::new(key.into());
    let xnonce = XNonce::from_slice(nonce);
    cipher
        .encrypt(
            xnonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| SyncCryptoError::AeadFailed)
}

/// 使用 XChaCha20-Poly1305 解密并返回 `Zeroizing<Vec<u8>>`。
pub fn aead_decrypt_with_nonce(
    key: &[u8; KEY_LEN],
    nonce: &[u8; NONCE_LEN],
    aad: &[u8],
    ciphertext_and_tag: &[u8],
) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError> {
    if ciphertext_and_tag.len() < TAG_LEN {
        return Err(SyncCryptoError::AeadFailed);
    }
    let cipher = XChaCha20Poly1305::new(key.into());
    let xnonce = XNonce::from_slice(nonce);
    cipher
        .decrypt(
            xnonce,
            Payload {
                msg: ciphertext_and_tag,
                aad,
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| SyncCryptoError::AeadFailed)
}

/// 使用随机 24B nonce 封装：`nonce(24B) || ct || tag(16B)`。
pub fn aead_seal(
    key: &[u8; KEY_LEN],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, SyncCryptoError> {
    let nonce = random_bytes::<NONCE_LEN>()?;
    let ct = aead_encrypt_with_nonce(key, &nonce, aad, plaintext)?;
    let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// 解封装 `nonce(24B) || ct || tag(16B)`。
pub fn aead_open(
    key: &[u8; KEY_LEN],
    aad: &[u8],
    sealed: &[u8],
) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError> {
    if sealed.len() < MIN_RECORD_CT_LEN {
        return Err(SyncCryptoError::AeadFailed);
    }
    let nonce: &[u8; NONCE_LEN] = sealed[..NONCE_LEN]
        .try_into()
        .map_err(|_| SyncCryptoError::InvalidNonce)?;
    aead_decrypt_with_nonce(key, nonce, aad, &sealed[NONCE_LEN..])
}

/// 加密单条同步记录（输出 `nonce(24B) || ct || tag(16B)`）。
#[allow(clippy::too_many_arguments)]
pub fn encrypt_record(
    root_key: &[u8; KEY_LEN],
    space_id: Uuid,
    key_epoch: u64,
    kind_u8: u8,
    deleted: bool,
    rev_counter: u64,
    rev_device_id: Uuid,
    content_hash: &[u8; 32],
    record_id: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>, SyncCryptoError> {
    let nonce = random_bytes::<NONCE_LEN>()?;
    let subkey = derive_record_key(root_key, &nonce, space_id, key_epoch, kind_u8, record_id)?;
    let aad = build_record_aad(
        space_id,
        key_epoch,
        kind_u8,
        deleted,
        rev_counter,
        rev_device_id,
        content_hash,
        record_id,
    )?;
    let ct = aead_encrypt_with_nonce(&subkey, &nonce, &aad, plaintext)?;
    let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// 解密单条同步记录（校验 `sealed.len() >= 40` 与完整 AAD）。
#[allow(clippy::too_many_arguments)]
pub fn decrypt_record(
    root_key: &[u8; KEY_LEN],
    space_id: Uuid,
    key_epoch: u64,
    kind_u8: u8,
    deleted: bool,
    rev_counter: u64,
    rev_device_id: Uuid,
    content_hash: &[u8; 32],
    record_id: &str,
    sealed: &[u8],
) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError> {
    if sealed.len() < MIN_RECORD_CT_LEN {
        return Err(SyncCryptoError::AeadFailed);
    }
    let nonce: &[u8; NONCE_LEN] = sealed[..NONCE_LEN]
        .try_into()
        .map_err(|_| SyncCryptoError::InvalidNonce)?;
    let subkey = derive_record_key(root_key, nonce, space_id, key_epoch, kind_u8, record_id)?;
    let aad = build_record_aad(
        space_id,
        key_epoch,
        kind_u8,
        deleted,
        rev_counter,
        rev_device_id,
        content_hash,
        record_id,
    )?;
    aead_decrypt_with_nonce(&subkey, nonce, &aad, &sealed[NONCE_LEN..])
}

/// 根密钥包裹用途域区分。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum WrapPurpose {
    Passphrase = 1,
    Recovery = 2,
}

/// 构建定长根密钥包裹 AAD：`b"TKWRAP1\0" || space_id(16B) || purpose_u8(1B) || key_epoch(u64 BE)`。
pub fn build_wrap_aad(space_id: Uuid, purpose: WrapPurpose, key_epoch: u64) -> Vec<u8> {
    let mut aad = Vec::with_capacity(AAD_WRAP_PREFIX.len() + 16 + 1 + 8);
    aad.extend_from_slice(AAD_WRAP_PREFIX);
    aad.extend_from_slice(space_id.as_bytes());
    aad.push(purpose as u8);
    aad.extend_from_slice(&key_epoch.to_be_bytes());
    aad
}

/// 包裹 32B `root_key`，严格返回定长 72B（`24B nonce || 32B ct || 16B tag`）。
pub fn wrap_root_key(
    kek: &[u8; KEY_LEN],
    root_key: &[u8; KEY_LEN],
    space_id: Uuid,
    purpose: WrapPurpose,
    key_epoch: u64,
) -> Result<[u8; WRAPPED_KEY_LEN], SyncCryptoError> {
    let aad = build_wrap_aad(space_id, purpose, key_epoch);
    let sealed = aead_seal(kek, &aad, root_key)?;
    let wrapped: [u8; WRAPPED_KEY_LEN] = sealed
        .try_into()
        .map_err(|_| SyncCryptoError::InvalidWrappedKey)?;
    Ok(wrapped)
}

/// 解包定长 72B `wrapped_root_key`（长度非 72 立即返回 `InvalidWrappedKey`）。
pub fn unwrap_root_key(
    kek: &[u8; KEY_LEN],
    wrapped: &[u8],
    space_id: Uuid,
    purpose: WrapPurpose,
    key_epoch: u64,
) -> Result<Zeroizing<[u8; KEY_LEN]>, SyncCryptoError> {
    if wrapped.len() != WRAPPED_KEY_LEN {
        return Err(SyncCryptoError::InvalidWrappedKey);
    }
    let aad = build_wrap_aad(space_id, purpose, key_epoch);
    let plain = aead_open(kek, &aad, wrapped)?;
    if plain.len() != KEY_LEN {
        return Err(SyncCryptoError::InvalidWrappedKey);
    }
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    out.copy_from_slice(&plain);
    Ok(out)
}

/// 包裹 32B `root_key` 并立即在内存中回解 + `constant_time_eq` 验真（闭环 `F1`）。
pub fn wrap_root_key_verified(
    kek: &[u8; KEY_LEN],
    root_key: &[u8; KEY_LEN],
    space_id: Uuid,
    purpose: WrapPurpose,
    key_epoch: u64,
) -> Result<[u8; WRAPPED_KEY_LEN], SyncCryptoError> {
    let wrapped = wrap_root_key(kek, root_key, space_id, purpose, key_epoch)?;
    let roundtrip = unwrap_root_key(kek, &wrapped, space_id, purpose, key_epoch)
        .map_err(|_| SyncCryptoError::Internal)?;
    if !constant_time_eq(&*roundtrip, root_key) {
        return Err(SyncCryptoError::Internal);
    }
    Ok(wrapped)
}

fn recovery_checksum(raw: &[u8; RECOVERY_RAW_LEN]) -> [u8; RECOVERY_CHECKSUM_LEN] {
    let mut hasher = Sha256::new();
    hasher.update(RECOVERY_CHECKSUM_PREFIX);
    hasher.update(raw);
    let digest = hasher.finalize();
    [digest[0], digest[1]]
}

/// 将 32B 原始恢复熵编码为 55 字符分组 `BASE32_NOPAD`（11 组 × 5 字符，`-` 分隔）。
pub fn format_recovery_code(raw: &[u8; RECOVERY_RAW_LEN]) -> Zeroizing<String> {
    let mut payload = Zeroizing::new([0u8; RECOVERY_RAW_LEN + RECOVERY_CHECKSUM_LEN]);
    payload[..RECOVERY_RAW_LEN].copy_from_slice(raw);
    let csum = recovery_checksum(raw);
    payload[RECOVERY_RAW_LEN..].copy_from_slice(&csum);

    let encoded = Zeroizing::new(BASE32_NOPAD.encode(&*payload));
    let mut grouped = Zeroizing::new(String::with_capacity(RECOVERY_ENCODED_LEN + 10));
    for (idx, ch) in encoded.chars().enumerate() {
        if idx > 0 && idx % RECOVERY_GROUP_LEN == 0 {
            grouped.push('-');
        }
        grouped.push(ch);
    }
    grouped
}

/// 生成随机恢复码：返回 `(32B raw, 55字符分组字符串)`，均以 `Zeroizing` 包裹。
pub fn generate_recovery_code() -> Result<(Zeroizing<[u8; RECOVERY_RAW_LEN]>, Zeroizing<String>), SyncCryptoError> {
    let raw = Zeroizing::new(random_bytes::<RECOVERY_RAW_LEN>()?);
    let formatted = format_recovery_code(&raw);
    Ok((raw, formatted))
}

/// 归一化并恒定时间校验恢复码（剥离空白与 `-`，拒绝非 `A-Z2-7`、错误长度与坏校验和）。
pub fn normalize_and_verify_recovery_code(
    input: &str,
) -> Result<Zeroizing<[u8; RECOVERY_RAW_LEN]>, SyncCryptoError> {
    let mut cleaned = Zeroizing::new(Vec::with_capacity(RECOVERY_ENCODED_LEN));
    for b in input.bytes() {
        if b.is_ascii_whitespace() || b == b'-' {
            continue;
        }
        let upper = b.to_ascii_uppercase();
        if !(upper.is_ascii_uppercase() || (b'2'..=b'7').contains(&upper)) {
            return Err(SyncCryptoError::InvalidRecoveryCode);
        }
        cleaned.push(upper);
    }
    if cleaned.len() != RECOVERY_ENCODED_LEN {
        return Err(SyncCryptoError::InvalidRecoveryCode);
    }
    let decoded_len = BASE32_NOPAD
        .decode_len(cleaned.len())
        .map_err(|_| SyncCryptoError::InvalidRecoveryCode)?;
    let mut decoded = Zeroizing::new(vec![0u8; decoded_len]);
    let written = BASE32_NOPAD
        .decode_mut(&cleaned, &mut decoded)
        .map_err(|_| SyncCryptoError::InvalidRecoveryCode)?;
    if written != RECOVERY_RAW_LEN + RECOVERY_CHECKSUM_LEN {
        return Err(SyncCryptoError::InvalidRecoveryCode);
    }
    let mut raw = Zeroizing::new([0u8; RECOVERY_RAW_LEN]);
    raw.copy_from_slice(&decoded[..RECOVERY_RAW_LEN]);
    let expected = recovery_checksum(&raw);
    if !constant_time_eq(&decoded[RECOVERY_RAW_LEN..written], &expected) {
        return Err(SyncCryptoError::InvalidRecoveryCode);
    }
    Ok(raw)
}

/// Ed25519 设备签名密钥对（PKCS#8 私钥以 `Zeroizing` 包裹，`Debug` 脱敏）。
#[derive(Clone)]
pub struct DeviceKeypair {
    pkcs8: Zeroizing<Vec<u8>>,
    public_key: [u8; 32],
}

impl fmt::Debug for DeviceKeypair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeviceKeypair")
            .field("pkcs8", &"<redacted>")
            .field("public_key_len", &self.public_key.len())
            .finish()
    }
}

impl DeviceKeypair {
    /// 生成新的 Ed25519 设备签名密钥对。
    pub fn generate() -> Result<Self, SyncCryptoError> {
        let rng = SystemRandom::new();
        let doc = Ed25519KeyPair::generate_pkcs8(&rng).map_err(|_| SyncCryptoError::RngFailed)?;
        let pkcs8 = Zeroizing::new(doc.as_ref().to_vec());
        Self::from_pkcs8(&pkcs8)
    }

    /// 从 PKCS#8 字节还原设备签名密钥对。
    pub fn from_pkcs8(pkcs8: &[u8]) -> Result<Self, SyncCryptoError> {
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8).map_err(|_| SyncCryptoError::Internal)?;
        let mut public_key = [0u8; 32];
        public_key.copy_from_slice(pair.public_key().as_ref());
        Ok(Self {
            pkcs8: Zeroizing::new(pkcs8.to_vec()),
            public_key,
        })
    }

    /// 导出 PKCS#8 私钥字节（用于交给 `LocalKeyProtector` 封装落盘）。
    pub fn pkcs8_bytes(&self) -> &[u8] {
        &self.pkcs8
    }

    /// 返回 32B Ed25519 公钥。
    pub fn public_key(&self) -> [u8; 32] {
        self.public_key
    }

    /// 对消息签名，返回 64B Ed25519 签名。
    pub fn sign(&self, message: &[u8]) -> Result<[u8; 64], SyncCryptoError> {
        let pair =
            Ed25519KeyPair::from_pkcs8(&self.pkcs8).map_err(|_| SyncCryptoError::Internal)?;
        let sig = pair.sign(message);
        let mut out = [0u8; 64];
        out.copy_from_slice(sig.as_ref());
        Ok(out)
    }
}

/// 校验 Ed25519 签名。
pub fn verify_signature(
    public_key: &[u8; 32],
    message: &[u8],
    sig: &[u8],
) -> Result<(), SyncCryptoError> {
    let key = UnparsedPublicKey::new(&signature::ED25519, public_key);
    key.verify(message, sig)
        .map_err(|_| SyncCryptoError::SignatureInvalid)
}

/// 本地根密钥与设备私钥保护抽象（Windows DPAPI / 预留 Android Keystore）。
pub trait LocalKeyProtector: Send + Sync {
    fn seal(&self, plaintext: &[u8]) -> Result<Vec<u8>, SyncCryptoError>;
    fn unseal(&self, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError>;
}

/// Windows DPAPI 保护器（独立域熵 `b"TKtermial/sync/local-root-key/v1"`）。
#[cfg(windows)]
#[derive(Clone, Copy, Debug, Default)]
pub struct DpapiKeyProtector;

#[cfg(windows)]
impl LocalKeyProtector for DpapiKeyProtector {
    fn seal(&self, plaintext: &[u8]) -> Result<Vec<u8>, SyncCryptoError> {
        dpapi_protect_with_entropy(plaintext, SYNC_DPAPI_ENTROPY)
            .map_err(|_| SyncCryptoError::KeyProtectorFailed)
    }

    fn unseal(&self, ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError> {
        dpapi_unprotect_with_entropy(ciphertext, SYNC_DPAPI_ENTROPY)
            .map_err(|_| SyncCryptoError::KeyProtectorFailed)
    }
}

/// 非 Windows 平台占位保护器（fail-closed 返回 `KeyProtectorUnavailable`）。
#[derive(Clone, Copy, Debug, Default)]
pub struct UnavailableKeyProtector;

impl LocalKeyProtector for UnavailableKeyProtector {
    fn seal(&self, _plaintext: &[u8]) -> Result<Vec<u8>, SyncCryptoError> {
        Err(SyncCryptoError::KeyProtectorUnavailable)
    }

    fn unseal(&self, _ciphertext: &[u8]) -> Result<Zeroizing<Vec<u8>>, SyncCryptoError> {
        Err(SyncCryptoError::KeyProtectorUnavailable)
    }
}

/// 返回当前平台的默认本地密钥保护器。
pub fn default_key_protector() -> Box<dyn LocalKeyProtector> {
    #[cfg(windows)]
    {
        Box::new(DpapiKeyProtector)
    }
    #[cfg(not(windows))]
    {
        Box::new(UnavailableKeyProtector)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kdf_params_validation_and_argon2id_vector() {
        assert!(validate_kdf_params(&KdfParams::default_production()).is_ok());

        // 边界放行：19 MiB, t=2, p=1 与 512 MiB, t=10, p=4。
        assert!(
            validate_kdf_params(&KdfParams {
                alg: String::from(KDF_ALG_ARGON2ID),
                v: KDF_VERSION_V19,
                m_kib: KDF_MIN_M_KIB,
                t: KDF_MIN_T_COST,
                p: KDF_MIN_P_COST,
            })
            .is_ok()
        );
        assert!(
            validate_kdf_params(&KdfParams {
                alg: String::from(KDF_ALG_ARGON2ID),
                v: KDF_VERSION_V19,
                m_kib: KDF_MAX_M_KIB,
                t: KDF_MAX_T_COST,
                p: KDF_MAX_P_COST,
            })
            .is_ok()
        );

        // 越界 / 降级 / 错误算法或版本均拒绝。
        for bad in [
            KdfParams {
                alg: String::from("argon2i"),
                ..KdfParams::default_production()
            },
            KdfParams {
                v: 16,
                ..KdfParams::default_production()
            },
            KdfParams {
                m_kib: KDF_MIN_M_KIB - 1,
                ..KdfParams::default_production()
            },
            KdfParams {
                m_kib: KDF_MAX_M_KIB + 1,
                ..KdfParams::default_production()
            },
            KdfParams {
                t: 1,
                ..KdfParams::default_production()
            },
            KdfParams {
                t: KDF_MAX_T_COST + 1,
                ..KdfParams::default_production()
            },
            KdfParams {
                p: 0,
                ..KdfParams::default_production()
            },
            KdfParams {
                p: KDF_MAX_P_COST + 1,
                ..KdfParams::default_production()
            },
        ] {
            assert_eq!(validate_kdf_params(&bad), Err(SyncCryptoError::InvalidKdfParams));
        }

        // 口令长度校验。
        assert_eq!(validate_passphrase_len("short123456"), Err(SyncCryptoError::PassphraseTooShort));
        assert!(validate_passphrase_len("123456789012").is_ok());
        assert_eq!(
            validate_passphrase_len(&"a".repeat(PASSPHRASE_MAX_BYTES + 1)),
            Err(SyncCryptoError::InvalidPassphrase)
        );

        // 确定性 Argon2id 测试向量（重复计算输出一致、改变盐或口令输出不同）。
        let params = KdfParams::test_kdf_params();
        let salt = [0x42u8; SALT_LEN];
        let k1 = derive_key_with_params_unchecked_for_test("correct-horse-battery", &salt, &params)
            .expect("kdf 1");
        let k2 = derive_key_with_params_unchecked_for_test("correct-horse-battery", &salt, &params)
            .expect("kdf 2");
        assert_eq!(*k1, *k2);

        let k3 = derive_key_with_params_unchecked_for_test("correct-horse-batterz", &salt, &params)
            .expect("kdf 3");
        assert_ne!(*k1, *k3);

        let mut salt2 = salt;
        salt2[0] ^= 1;
        let k4 = derive_key_with_params_unchecked_for_test("correct-horse-battery", &salt2, &params)
            .expect("kdf 4");
        assert_ne!(*k1, *k4);
    }

    #[test]
    fn hkdf_domain_separation_across_all_five_derivations() {
        let root = [0x11u8; KEY_LEN];
        let salt16 = [0x22u8; SALT_LEN];
        let nonce24 = [0x33u8; NONCE_LEN];
        let space_id = Uuid::from_bytes([0x44u8; 16]);

        let r1 = derive_record_key(&root, &nonce24, space_id, 1, 1, "bookmark:a").unwrap();
        let r2 = derive_record_key(&root, &nonce24, space_id, 2, 1, "bookmark:a").unwrap();
        let r3 = derive_record_key(&root, &nonce24, space_id, 1, 2, "bookmark:a").unwrap();
        let r4 = derive_record_key(&root, &nonce24, space_id, 1, 1, "bookmark:b").unwrap();
        assert_ne!(*r1, *r2);
        assert_ne!(*r1, *r3);
        assert_ne!(*r1, *r4);

        let m = derive_manifest_key(&root, &salt16, space_id, 1).unwrap();
        let p = derive_passphrase_wrap_key(&root, &salt16, space_id, 1).unwrap();
        let rec = derive_recovery_wrap_key(&root, &salt16, space_id, 1).unwrap();
        let snap = derive_snapshot_key(&root, &salt16).unwrap();
        let dev_id = Uuid::from_bytes([0x55u8; 16]);
        let dev_man = derive_device_manifest_key(&root, &nonce24, space_id, 1, dev_id).unwrap();
        let gist_bundle = derive_gist_bundle_key(&root, &nonce24, space_id, 1, dev_id).unwrap();

        let all = [*r1, *m, *p, *rec, *snap, *dev_man, *gist_bundle];
        for i in 0..all.len() {
            for j in (i + 1)..all.len() {
                assert_ne!(all[i], all[j], "hkdf domain collision between {i} and {j}");
            }
        }

        // HKDF #6 对 nonce / space_id / key_epoch / device_id 均域分离。
        let mut nonce2 = nonce24;
        nonce2[0] ^= 1;
        assert_ne!(
            *dev_man,
            *derive_device_manifest_key(&root, &nonce2, space_id, 1, dev_id).unwrap()
        );
        assert_ne!(
            *dev_man,
            *derive_device_manifest_key(&root, &nonce24, Uuid::from_bytes([0x45; 16]), 1, dev_id).unwrap()
        );
        assert_ne!(
            *dev_man,
            *derive_device_manifest_key(&root, &nonce24, space_id, 2, dev_id).unwrap()
        );
        assert_ne!(
            *dev_man,
            *derive_device_manifest_key(&root, &nonce24, space_id, 1, Uuid::from_bytes([0x56; 16])).unwrap()
        );

        // HKDF #7 对 nonce / space_id / key_epoch / device_id 均域分离。
        assert_ne!(
            *gist_bundle,
            *derive_gist_bundle_key(&root, &nonce2, space_id, 1, dev_id).unwrap()
        );
        assert_ne!(
            *gist_bundle,
            *derive_gist_bundle_key(&root, &nonce24, Uuid::from_bytes([0x45; 16]), 1, dev_id).unwrap()
        );
        assert_ne!(
            *gist_bundle,
            *derive_gist_bundle_key(&root, &nonce24, space_id, 2, dev_id).unwrap()
        );
        assert_ne!(
            *gist_bundle,
            *derive_gist_bundle_key(&root, &nonce24, space_id, 1, Uuid::from_bytes([0x56; 16])).unwrap()
        );

        // HKDF #8 / #9 / #10 全 10 域两两分离。
        let lan_disc = derive_lan_discovery_key(&root, space_id, 1).unwrap();
        let hash32 = [0x66u8; 32];
        let dh_ss = [0x77u8; KEY_LEN];
        let lan_hs =
            derive_lan_session_keys(LanSessionStage::Handshake, &hash32, &dh_ss, None, space_id, 1)
                .unwrap();
        let lan_app = derive_lan_session_keys(
            LanSessionStage::App,
            &hash32,
            &dh_ss,
            Some(&root),
            space_id,
            1,
        )
        .unwrap();
        let lan_pair = derive_lan_pairing_keys(&dh_ss, &hash32).unwrap();

        let all_ten = [
            *r1,
            *m,
            *p,
            *rec,
            *snap,
            *dev_man,
            *gist_bundle,
            *lan_disc,
            *lan_hs.c2s,
            *lan_hs.s2c,
            *lan_app.c2s,
            *lan_app.s2c,
            *lan_pair.pair_c2s,
            *lan_pair.pair_s2c,
            *lan_pair.confirm_mac_key,
        ];
        for i in 0..all_ten.len() {
            for j in (i + 1)..all_ten.len() {
                assert_ne!(all_ten[i], all_ten[j], "hkdf 10-domain collision between {i} and {j}");
            }
        }

        // HKDF #8 对 space_id / key_epoch / root_key 敏感。
        assert_ne!(*lan_disc, *derive_lan_discovery_key(&root, Uuid::from_bytes([0x45; 16]), 1).unwrap());
        assert_ne!(*lan_disc, *derive_lan_discovery_key(&root, space_id, 2).unwrap());
        let mut root2 = root;
        root2[0] ^= 1;
        assert_ne!(*lan_disc, *derive_lan_discovery_key(&root2, space_id, 1).unwrap());

        // HKDF #9 参数错配拒绝（Handshake 不接 root_key，App 必接 root_key）。
        assert!(
            derive_lan_session_keys(LanSessionStage::Handshake, &hash32, &dh_ss, Some(&root), space_id, 1)
                .is_err()
        );
        assert!(
            derive_lan_session_keys(LanSessionStage::App, &hash32, &dh_ss, None, space_id, 1)
                .is_err()
        );
        assert_ne!(
            *lan_app.c2s,
            *derive_lan_session_keys(LanSessionStage::App, &hash32, &dh_ss, Some(&root2), space_id, 1)
                .unwrap()
                .c2s
        );

        // HKDF #10 对 dh_ss / pairing_hs_hash 敏感，且 Debug 脱敏。
        let mut dh_ss2 = dh_ss;
        dh_ss2[0] ^= 1;
        let lan_pair2 = derive_lan_pairing_keys(&dh_ss2, &hash32).unwrap();
        assert_ne!(*lan_pair.pair_c2s, *lan_pair2.pair_c2s);
        assert_ne!(*lan_pair.sas_bytes, *lan_pair2.sas_bytes);
        assert_ne!(*lan_pair.confirm_mac_key, *lan_pair2.confirm_mac_key);
        assert!(format!("{lan_hs:?}").contains("<redacted>"));
        assert!(format!("{lan_pair:?}").contains("<redacted>"));
    }

    #[test]
    fn tkdev1_envelope_roundtrip_aad_tamper_and_signature_rejection() {
        let root = [0x99u8; KEY_LEN];
        let kp = DeviceKeypair::generate().expect("kp");
        let other_kp = DeviceKeypair::generate().expect("other kp");
        let space_id = Uuid::from_bytes([0x12; 16]);
        let device_id = Uuid::from_bytes([0x34; 16]);
        let plain = br#"{"updated_at_unix_ms":1,"records":[]}"#;

        let env = seal_device_manifest_envelope(&root, &kp, space_id, device_id, 3, 7, plain)
            .expect("seal ok");
        assert!(env.starts_with(DEV_MAN_MAGIC));
        assert_eq!(
            env.len(),
            DEV_MAN_HEADER_LEN + MIN_RECORD_CT_LEN + plain.len() + DEV_MAN_SIG_LEN
        );

        let hdr = verify_device_manifest_signature(&env, &kp.public_key()).expect("verify ok");
        assert_eq!(hdr.space_id, space_id);
        assert_eq!(hdr.device_id, device_id);
        assert_eq!(hdr.key_epoch, 3);
        assert_eq!(hdr.manifest_seq, 7);

        let opened = decrypt_device_manifest_body(&root, &env).expect("decrypt ok");
        assert_eq!(&*opened, plain);

        // 错误公钥拒绝验签。
        assert_eq!(
            verify_device_manifest_signature(&env, &other_kp.public_key()),
            Err(SyncCryptoError::SignatureInvalid)
        );

        // 篡改头部任一字节（space_id/device_id/key_epoch/manifest_seq/ct_len）必须同时触发验签失败与 AEAD 失败。
        for idx in [10, 26, 48, 56, 60] {
            let mut tampered = env.clone();
            tampered[idx] ^= 0x01;
            assert!(verify_device_manifest_signature(&tampered, &kp.public_key()).is_err());
            assert!(decrypt_device_manifest_body(&root, &tampered).is_err());
        }

        // 篡改密文或签名必须失败。
        let mut tampered_ct = env.clone();
        tampered_ct[DEV_MAN_HEADER_LEN + NONCE_LEN] ^= 0x01;
        assert_eq!(
            verify_device_manifest_signature(&tampered_ct, &kp.public_key()),
            Err(SyncCryptoError::SignatureInvalid)
        );
        assert!(decrypt_device_manifest_body(&root, &tampered_ct).is_err());

        let mut tampered_sig = env.clone();
        let last = tampered_sig.len() - 1;
        tampered_sig[last] ^= 0x01;
        assert_eq!(
            verify_device_manifest_signature(&tampered_sig, &kp.public_key()),
            Err(SyncCryptoError::SignatureInvalid)
        );

        // 尾随字节拒绝。
        let mut trailing = env.clone();
        trailing.push(0);
        assert!(parse_device_manifest_header(&trailing).is_err());
    }

    #[test]
    fn record_aead_roundtrip_and_tamper_rejection() {
        let root = [0x55u8; KEY_LEN];
        let space_id = Uuid::from_bytes([0x66u8; 16]);
        let dev_id = Uuid::from_bytes([0x77u8; 16]);
        let hash = [0x88u8; 32];
        let plain = b"secret-sync-payload";

        let sealed = encrypt_record(
            &root,
            space_id,
            1,
            3,
            false,
            10,
            dev_id,
            &hash,
            "credential:abc",
            plain,
        )
        .expect("encrypt ok");
        assert!(sealed.len() >= MIN_RECORD_CT_LEN + plain.len());

        let opened = decrypt_record(
            &root,
            space_id,
            1,
            3,
            false,
            10,
            dev_id,
            &hash,
            "credential:abc",
            &sealed,
        )
        .expect("decrypt ok");
        assert_eq!(&*opened, plain);

        // 逐字段篡改 AAD 必须全部拒绝（含 key_epoch、kind_u8、deleted、revision、device、hash、record_id）。
        assert!(decrypt_record(&root, Uuid::from_bytes([0x67; 16]), 1, 3, false, 10, dev_id, &hash, "credential:abc", &sealed).is_err());
        assert!(decrypt_record(&root, space_id, 2, 3, false, 10, dev_id, &hash, "credential:abc", &sealed).is_err());
        assert!(decrypt_record(&root, space_id, 1, 1, false, 10, dev_id, &hash, "credential:abc", &sealed).is_err());
        assert!(decrypt_record(&root, space_id, 1, 3, true, 10, dev_id, &hash, "credential:abc", &sealed).is_err());
        assert!(decrypt_record(&root, space_id, 1, 3, false, 11, dev_id, &hash, "credential:abc", &sealed).is_err());
        assert!(decrypt_record(&root, space_id, 1, 3, false, 10, Uuid::from_bytes([0x78; 16]), &hash, "credential:abc", &sealed).is_err());
        let mut bad_hash = hash;
        bad_hash[0] ^= 1;
        assert!(decrypt_record(&root, space_id, 1, 3, false, 10, dev_id, &bad_hash, "credential:abc", &sealed).is_err());
        assert!(decrypt_record(&root, space_id, 1, 3, false, 10, dev_id, &hash, "credential:abd", &sealed).is_err());

        // 篡改密文 / nonce / tag 全部拒绝。
        for pos in [0, NONCE_LEN, sealed.len() - 1] {
            let mut tampered = sealed.clone();
            tampered[pos] ^= 0x01;
            assert!(
                decrypt_record(&root, space_id, 1, 3, false, 10, dev_id, &hash, "credential:abc", &tampered).is_err()
            );
        }

        // 超长 record_id (> u16::MAX) 与空 record_id 均拒绝。
        let too_long = "a".repeat(usize::from(u16::MAX) + 1);
        assert_eq!(
            build_record_aad(space_id, 1, 1, false, 1, dev_id, &hash, &too_long),
            Err(SyncCryptoError::InvalidRecordId)
        );
        assert_eq!(
            build_record_aad(space_id, 1, 1, false, 1, dev_id, &hash, ""),
            Err(SyncCryptoError::InvalidRecordId)
        );
        assert_eq!(
            build_record_aad(space_id, 1, 8, false, 1, dev_id, &hash, "bookmark:x"),
            Err(SyncCryptoError::InvalidRecordId)
        );
    }

    #[test]
    fn wrap_root_key_verified_is_fixed_72_bytes_and_purpose_separated() {
        let kek = [0xAAu8; KEY_LEN];
        let root = [0xBBu8; KEY_LEN];
        let space_id = Uuid::from_bytes([0xCCu8; 16]);

        let wrapped = wrap_root_key_verified(&kek, &root, space_id, WrapPurpose::Passphrase, 1)
            .expect("wrap verified ok");
        assert_eq!(wrapped.len(), WRAPPED_KEY_LEN);
        assert_eq!(WRAPPED_KEY_LEN, 72);

        let unwrapped =
            unwrap_root_key(&kek, &wrapped, space_id, WrapPurpose::Passphrase, 1).expect("unwrap ok");
        assert_eq!(*unwrapped, root);

        // 错 purpose / 错 epoch / 非 72B 均拒绝。
        assert!(unwrap_root_key(&kek, &wrapped, space_id, WrapPurpose::Recovery, 1).is_err());
        assert!(unwrap_root_key(&kek, &wrapped, space_id, WrapPurpose::Passphrase, 2).is_err());
        assert_eq!(
            unwrap_root_key(&kek, &wrapped[..71], space_id, WrapPurpose::Passphrase, 1),
            Err(SyncCryptoError::InvalidWrappedKey)
        );
    }

    #[test]
    fn recovery_code_roundtrip_normalization_and_checksum_rejection() {
        let (raw, formatted) = generate_recovery_code().expect("gen recovery");
        let compact_len = formatted.chars().filter(|&c| c != '-').count();
        assert_eq!(compact_len, RECOVERY_ENCODED_LEN);

        // 容忍小写与空格。
        let messy = format!("  {}  ", formatted.to_ascii_lowercase().replace('-', " "));
        let decoded = normalize_and_verify_recovery_code(&messy).expect("verify ok");
        assert_eq!(*decoded, *raw);

        // 翻转任一有效字符均被校验和拒绝。
        let mut chars: Vec<char> = formatted.chars().collect();
        let idx = chars.iter().position(|&c| c != '-').unwrap();
        chars[idx] = if chars[idx] == 'A' { 'B' } else { 'A' };
        let bad: String = chars.into_iter().collect();
        assert_eq!(
            normalize_and_verify_recovery_code(&bad),
            Err(SyncCryptoError::InvalidRecoveryCode)
        );

        // 非法字符与错误长度拒绝。
        assert_eq!(
            normalize_and_verify_recovery_code("0189"),
            Err(SyncCryptoError::InvalidRecoveryCode)
        );
    }

    #[test]
    fn ed25519_keypair_sign_verify_and_redacted_debug() {
        let kp = DeviceKeypair::generate().expect("gen keypair");
        let dbg = format!("{kp:?}");
        assert!(dbg.contains("<redacted>"));

        let sig = kp.sign(b"manifest-digest").expect("sign");
        assert!(verify_signature(&kp.public_key(), b"manifest-digest", &sig).is_ok());
        assert_eq!(
            verify_signature(&kp.public_key(), b"tampered-digest", &sig),
            Err(SyncCryptoError::SignatureInvalid)
        );
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_key_protector_domain_isolation_from_vault() {
        let protector = DpapiKeyProtector;
        let secret = b"0123456789abcdef0123456789abcdef";

        let sync_sealed = protector.seal(secret).expect("sync seal ok");
        let unsealed = protector.unseal(&sync_sealed).expect("sync unseal ok");
        assert_eq!(&*unsealed, secret);

        // 同步密文不可用 vault 域熵解开。
        const VAULT_ENTROPY: &[u8] = b"TKtermial/credential-vault/machine-binding/v2";
        assert!(dpapi_unprotect_with_entropy(&sync_sealed, VAULT_ENTROPY).is_err());

        // vault 密文不可用同步保护器解开。
        let vault_sealed = dpapi_protect_with_entropy(secret, VAULT_ENTROPY).expect("vault seal ok");
        assert!(protector.unseal(&vault_sealed).is_err());
    }
}
