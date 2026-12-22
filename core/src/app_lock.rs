//! 本地应用锁 / 锁屏核心模型、PBKDF2 口令哈希与校验、阶梯退避与原子持久化（M3 B4 / M3b-1）。
//!
//! - 密码学原语：复用已锁定的 `ring = "0.17"`（`SystemRandom` + `PBKDF2_HMAC_SHA256`）
//!   与 `base64 = "0.23"`，零新增第三方依赖。
//! - 迭代策略（R-LOCK-1）：生产 API [`hash_passphrase`] 恒定使用
//!   [`APP_LOCK_PBKDF2_ITERATIONS`]（600,000 次）；仅 `#[cfg(test)]` 内部暴露
//!   `*_with_iterations` 辅助函数供快速单元测试，并保留 1 条真实 600,000 次迭代烟测。
//! - 输入卫生（M4）：口令按原始 UTF-8 字节处理，**不做静默 `trim()` 或 Unicode 归一化**；
//!   长度须在 `6..=128`（`chars().count()`），拒绝任何控制字符（`char::is_control`）与全空白串。
//! - 秘密与错误卫生：[`AppLockFile`] 与 [`AppLockDigest`] 手写脱敏 [`fmt::Debug`]（输出
//!   `"<redacted>"`）；[`AppLockError`] 全为固定短语，严禁回显口令、盐、哈希、文件内容或路径。
//! - 持久化契约（C3 / M1）：写入端严禁落盘 `enabled: false`（关闭时删除文件），读取到
//!   `enabled: false` 视同未启用；统一复用 [`crate::credentials::write_atomic`]
//!   （临时文件模板 `{file_name}.{pid}.{seq}.tmp`）；备份使用 `create_new(true)` + `sync_all`，
//!   备份失败立即中止移除原文件。
//! - 时钟边界（M3）：[`AppLockThrottle`] 在进程内以单调时钟 [`Instant`] 为权威；跨重启以
//!   `cooldown_until_unix_ms` 兜底并在加载时夹紧 `<= now + 300_000`。**向后拨动系统时钟可能使
//!   跨重启的壁钟退避提前过期**（进程内仍受 `Instant` 保护），该取舍符合非管理员防肩窥威胁模型。

use std::fmt;
use std::io::{self, Read};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::credentials::constant_time_eq;

/// 当前 `app_lock.json` 格式版本。
pub const APP_LOCK_SCHEMA_VERSION: u32 = 1;
/// 生产环境 PBKDF2-HMAC-SHA256 恒定迭代次数（R-LOCK-1）。
pub const APP_LOCK_PBKDF2_ITERATIONS: u32 = 600_000;
/// 加载/保存允许的 PBKDF2 迭代下界（防弱哈希）。
pub const APP_LOCK_MIN_ITERATIONS: u32 = 100_000;
/// 加载/保存允许的 PBKDF2 迭代上界（防 CPU DoS）。
pub const APP_LOCK_MAX_ITERATIONS: u32 = 2_000_000;
/// 随机盐字节长度。
pub const APP_LOCK_SALT_LEN: usize = 16;
/// 派生摘要字节长度。
pub const APP_LOCK_HASH_LEN: usize = 32;
/// 锁屏口令最小长度（按 Unicode 标量值 `chars().count()`）。
pub const APP_LOCK_MIN_CHARS: usize = 6;
/// 锁屏口令最大长度（按 Unicode 标量值 `chars().count()`）。
pub const APP_LOCK_MAX_CHARS: usize = 128;
/// 启用应用锁时的默认空闲自动锁定分钟数。
pub const APP_LOCK_DEFAULT_IDLE_TIMEOUT_MINUTES: u32 = 15;
/// 允许的空闲自动锁定档位（分钟）；`0` 表示关闭。
pub const ALLOWED_IDLE_TIMEOUTS_MINUTES: [u32; 5] = [0, 5, 15, 30, 60];
/// 触发阶梯退避前的免等待连续失败次数上限。
pub const APP_LOCK_FREE_ATTEMPTS: u32 = 4;
/// 阶梯退避封顶秒数（绝不永久锁死）。
pub const APP_LOCK_MAX_COOLDOWN_SECS: u64 = 300;
/// 阶梯退避封顶毫秒数（跨重启壁钟加载夹紧上界）。
pub const APP_LOCK_MAX_COOLDOWN_MS: u64 = APP_LOCK_MAX_COOLDOWN_SECS * 1000;
/// `app_lock.json` 允许的最大字节数（64 KiB，防异常大文件引发内存膨胀/OOM）。
pub const MAX_APP_LOCK_FILE_BYTES: u64 = 64 * 1024;

/// 允许的备份隔离标签白名单。
const ALLOWED_BACKUP_TAGS: [&str; 2] = ["corrupt", "reset"];
/// 备份文件名冲突最大尝试次数。
const MAX_BACKUP_ATTEMPTS: u32 = 10_000;

/// 应用锁密钥派生算法标识（固定 `pbkdf2-hmac-sha256`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum AppLockKdf {
    #[default]
    #[serde(rename = "pbkdf2-hmac-sha256")]
    Pbkdf2HmacSha256,
}

impl AppLockKdf {
    /// 返回规范化算法标识字符串。
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pbkdf2HmacSha256 => "pbkdf2-hmac-sha256",
        }
    }
}

/// 本地应用锁错误（固定短语、零回显，严禁泄露口令/盐/哈希/文件内容/路径）。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AppLockError {
    #[error("app lock: bad passphrase")]
    BadPassphrase,
    #[error("app lock: weak passphrase")]
    WeakPassphrase,
    #[error("app lock: invalid config")]
    InvalidConfig,
    #[error("app lock: file is corrupt")]
    Corrupt,
    #[error("app lock: unsupported schema version")]
    UnsupportedVersion,
    #[error("app lock: io error")]
    Io,
}

/// PBKDF2 口令派生结果（手写脱敏 `Debug`，不回显盐或摘要）。
#[derive(Clone)]
pub struct AppLockDigest {
    pub iterations: u32,
    pub salt_b64: String,
    pub hash_b64: String,
}

impl PartialEq for AppLockDigest {
    fn eq(&self, other: &Self) -> bool {
        self.iterations == other.iterations
            && constant_time_eq(self.salt_b64.as_bytes(), other.salt_b64.as_bytes())
            && constant_time_eq(self.hash_b64.as_bytes(), other.hash_b64.as_bytes())
    }
}

impl Eq for AppLockDigest {}

impl fmt::Debug for AppLockDigest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppLockDigest")
            .field("iterations", &self.iterations)
            .field("salt_b64", &"<redacted>")
            .field("hash_b64", &"<redacted>")
            .finish()
    }
}

/// `<app_data_dir>/app_lock.json` 持久化模型（100% 本地专属，严禁同步或导出）。
///
/// 写入端强制 `enabled == true`（关闭应用锁时删除文件）；读取端遇到 `enabled == false`
/// 视同未启用（`Ok(None)`）。
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppLockFile {
    pub schema_version: u32,
    pub enabled: bool,
    pub kdf: AppLockKdf,
    pub iterations: u32,
    pub salt_b64: String,
    pub hash_b64: String,
    pub idle_timeout_minutes: u32,
    pub lock_on_startup: bool,
    pub lock_vault_on_lock: bool,
    pub updated_at_unix_ms: u64,
    #[serde(default)]
    pub failed_attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_until_unix_ms: Option<u64>,
}

impl fmt::Debug for AppLockFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppLockFile")
            .field("schema_version", &self.schema_version)
            .field("enabled", &self.enabled)
            .field("kdf", &self.kdf)
            .field("iterations", &self.iterations)
            .field("salt_b64", &"<redacted>")
            .field("hash_b64", &"<redacted>")
            .field("idle_timeout_minutes", &self.idle_timeout_minutes)
            .field("lock_on_startup", &self.lock_on_startup)
            .field("lock_vault_on_lock", &self.lock_vault_on_lock)
            .field("updated_at_unix_ms", &self.updated_at_unix_ms)
            .field("failed_attempts", &self.failed_attempts)
            .field("cooldown_until_unix_ms", &self.cooldown_until_unix_ms)
            .finish()
    }
}

impl PartialEq for AppLockFile {
    fn eq(&self, other: &Self) -> bool {
        self.schema_version == other.schema_version
            && self.enabled == other.enabled
            && self.kdf == other.kdf
            && self.iterations == other.iterations
            && constant_time_eq(self.salt_b64.as_bytes(), other.salt_b64.as_bytes())
            && constant_time_eq(self.hash_b64.as_bytes(), other.hash_b64.as_bytes())
            && self.idle_timeout_minutes == other.idle_timeout_minutes
            && self.lock_on_startup == other.lock_on_startup
            && self.lock_vault_on_lock == other.lock_vault_on_lock
            && self.updated_at_unix_ms == other.updated_at_unix_ms
            && self.failed_attempts == other.failed_attempts
            && self.cooldown_until_unix_ms == other.cooldown_until_unix_ms
    }
}

impl Eq for AppLockFile {}

impl AppLockFile {
    /// 以生产恒定迭代次数（600,000）构造一份已启用的 [`AppLockFile`]。
    pub fn new_enabled(
        pass: &str,
        idle_timeout_minutes: u32,
        lock_on_startup: bool,
        lock_vault_on_lock: bool,
        now_unix_ms: u64,
    ) -> Result<Self, AppLockError> {
        if !ALLOWED_IDLE_TIMEOUTS_MINUTES.contains(&idle_timeout_minutes) {
            return Err(AppLockError::InvalidConfig);
        }
        let digest = hash_passphrase(pass)?;
        Ok(Self {
            schema_version: APP_LOCK_SCHEMA_VERSION,
            enabled: true,
            kdf: AppLockKdf::Pbkdf2HmacSha256,
            iterations: digest.iterations,
            salt_b64: digest.salt_b64,
            hash_b64: digest.hash_b64,
            idle_timeout_minutes,
            lock_on_startup,
            lock_vault_on_lock,
            updated_at_unix_ms: now_unix_ms,
            failed_attempts: 0,
            cooldown_until_unix_ms: None,
        })
    }

    /// 校验结构体字段合法性（用于加载路径）。
    pub fn validate(&self) -> Result<(), AppLockError> {
        validate_app_lock_file(self, false)
    }
}

/// 校验锁屏口令强度与字符边界（M4）。
///
/// - 长度必须在 `6..=128`（按 Unicode 标量值 `chars().count()`）；
/// - 拒绝任何控制字符（`ch.is_control()`）；
/// - 拒绝全空白串（`pass.chars().all(char::is_whitespace)`）；
/// - **不做**静默 `trim()` 或 Unicode 归一化，保留原始 UTF-8 字节。
pub fn validate_lock_passphrase(pass: &str) -> Result<(), AppLockError> {
    let char_count = pass.chars().count();
    if !(APP_LOCK_MIN_CHARS..=APP_LOCK_MAX_CHARS).contains(&char_count) {
        return Err(AppLockError::WeakPassphrase);
    }
    if pass.chars().any(char::is_control) {
        return Err(AppLockError::WeakPassphrase);
    }
    if pass.chars().all(char::is_whitespace) {
        return Err(AppLockError::WeakPassphrase);
    }
    Ok(())
}

/// 使用生产恒定迭代次数（600,000）与 `ring::rand::SystemRandom` 随机盐派生口令摘要。
pub fn hash_passphrase(pass: &str) -> Result<AppLockDigest, AppLockError> {
    hash_passphrase_inner(pass, APP_LOCK_PBKDF2_ITERATIONS)
}

/// 使用 `ring::pbkdf2::verify`（常量时间比较）校验口令与 [`AppLockFile`]。
///
/// 按原始 UTF-8 字节比对，不做 `trim()` 或 Unicode 归一化。
pub fn verify_passphrase(pass: &str, file: &AppLockFile) -> Result<(), AppLockError> {
    file.validate()?;
    verify_passphrase_inner(pass, &file.salt_b64, &file.hash_b64, file.iterations)
}

#[cfg(test)]
pub(crate) fn hash_passphrase_with_iterations(
    pass: &str,
    iterations: u32,
) -> Result<AppLockDigest, AppLockError> {
    hash_passphrase_inner(pass, iterations)
}

#[cfg(test)]
pub(crate) fn verify_passphrase_with_iterations(
    pass: &str,
    salt_b64: &str,
    hash_b64: &str,
    iterations: u32,
) -> Result<(), AppLockError> {
    verify_passphrase_inner(pass, salt_b64, hash_b64, iterations)
}

fn hash_passphrase_inner(pass: &str, iterations: u32) -> Result<AppLockDigest, AppLockError> {
    validate_lock_passphrase(pass)?;
    let iter = NonZeroU32::new(iterations).ok_or(AppLockError::InvalidConfig)?;
    let rng = SystemRandom::new();
    let mut salt = [0u8; APP_LOCK_SALT_LEN];
    rng.fill(&mut salt).map_err(|_| AppLockError::Io)?;
    let mut hash = Zeroizing::new([0u8; APP_LOCK_HASH_LEN]);
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        iter,
        &salt,
        pass.as_bytes(),
        hash.as_mut(),
    );
    Ok(AppLockDigest {
        iterations,
        salt_b64: STANDARD.encode(salt),
        hash_b64: STANDARD.encode(hash.as_ref()),
    })
}

fn verify_passphrase_inner(
    pass: &str,
    salt_b64: &str,
    hash_b64: &str,
    iterations: u32,
) -> Result<(), AppLockError> {
    let salt = decode_fixed_b64(salt_b64, APP_LOCK_SALT_LEN).map_err(|_| AppLockError::Corrupt)?;
    let expected =
        decode_fixed_b64(hash_b64, APP_LOCK_HASH_LEN).map_err(|_| AppLockError::Corrupt)?;
    let iter = NonZeroU32::new(iterations).ok_or(AppLockError::Corrupt)?;
    pbkdf2::verify(
        pbkdf2::PBKDF2_HMAC_SHA256,
        iter,
        &salt,
        pass.as_bytes(),
        &expected,
    )
    .map_err(|_| AppLockError::BadPassphrase)
}

fn decode_fixed_b64(encoded: &str, expected_len: usize) -> Result<Vec<u8>, ()> {
    let bytes = STANDARD.decode(encoded.as_bytes()).map_err(|_| ())?;
    if bytes.len() != expected_len {
        return Err(());
    }
    Ok(bytes)
}

fn validate_app_lock_file(file: &AppLockFile, for_save: bool) -> Result<(), AppLockError> {
    let err_kind = if for_save {
        AppLockError::InvalidConfig
    } else {
        AppLockError::Corrupt
    };
    if file.schema_version != APP_LOCK_SCHEMA_VERSION {
        return Err(if for_save {
            AppLockError::InvalidConfig
        } else {
            AppLockError::UnsupportedVersion
        });
    }
    if for_save && !file.enabled {
        return Err(AppLockError::InvalidConfig);
    }
    if !(APP_LOCK_MIN_ITERATIONS..=APP_LOCK_MAX_ITERATIONS).contains(&file.iterations) {
        return Err(err_kind);
    }
    if !ALLOWED_IDLE_TIMEOUTS_MINUTES.contains(&file.idle_timeout_minutes) {
        return Err(err_kind);
    }
    if decode_fixed_b64(&file.salt_b64, APP_LOCK_SALT_LEN).is_err() {
        return Err(err_kind);
    }
    if decode_fixed_b64(&file.hash_b64, APP_LOCK_HASH_LEN).is_err() {
        return Err(err_kind);
    }
    Ok(())
}

/// 根据连续失败次数计算阶梯退避秒数：`1..=4 -> 0s`，`5 -> 15s`，`6 -> 30s`，
/// `7 -> 60s`，`8 -> 120s`，`>= 9 -> 300s` 封顶（绝不永久锁死）。
pub fn cooldown_secs_for_attempts(failed_attempts: u32) -> u64 {
    match failed_attempts {
        0..=APP_LOCK_FREE_ATTEMPTS => 0,
        5 => 15,
        6 => 30,
        7 => 60,
        8 => 120,
        _ => APP_LOCK_MAX_COOLDOWN_SECS,
    }
}

/// 应用锁阶梯退避纯逻辑（全校验入口共享同一槽位）。
///
/// - 进程内以单调时钟 [`Instant`] 为权威（系统时间前拨或回拨均不影响当前进程内的退避时长）。
/// - 跨重启通过 `cooldown_until_unix_ms` 兜底，加载时夹紧 `<= now + 300_000` 防止前拨时钟导致
///   永久锁死；**已知非管理员边界（M3）**：跨重启向后拨动系统时钟可能使壁钟退避提前过期。
#[derive(Clone, Debug, Default)]
pub struct AppLockThrottle {
    failed_attempts: u32,
    cooldown_until_instant: Option<Instant>,
    cooldown_until_unix_ms: Option<u64>,
}

impl AppLockThrottle {
    /// 构造无失败历史的初始退避器。
    pub fn new() -> Self {
        Self::default()
    }

    /// 从持久化状态恢复退避器，并将壁钟截止时间夹紧到 `<= now_unix_ms + 300_000`。
    ///
    /// 注意：向后拨动系统时钟可能使跨重启的壁钟退避提前过期（符合非管理员防肩窥威胁模型）。
    pub fn from_persisted(
        failed_attempts: u32,
        cooldown_until_unix_ms: Option<u64>,
        now_instant: Instant,
        now_unix_ms: u64,
    ) -> Self {
        let (cooldown_until_instant, clamped_unix_ms) = match cooldown_until_unix_ms {
            Some(until_ms) if until_ms > now_unix_ms => {
                let remaining_ms = (until_ms - now_unix_ms).min(APP_LOCK_MAX_COOLDOWN_MS);
                let clamped_until = now_unix_ms.saturating_add(remaining_ms);
                (
                    Some(now_instant + Duration::from_millis(remaining_ms)),
                    Some(clamped_until),
                )
            }
            _ => (None, None),
        };
        Self {
            failed_attempts,
            cooldown_until_instant,
            cooldown_until_unix_ms: clamped_unix_ms,
        }
    }

    /// 当前连续失败次数。
    pub fn failed_attempts(&self) -> u32 {
        self.failed_attempts
    }

    /// 当前用于跨重启持久化的壁钟截止时间戳（Unix ms）。
    pub fn cooldown_until_unix_ms(&self) -> Option<u64> {
        self.cooldown_until_unix_ms
    }

    /// 返回进程内单调时钟口径下剩余退避时长。
    pub fn remaining_cooldown(&self, now_instant: Instant) -> Duration {
        match self.cooldown_until_instant {
            Some(until) => until.saturating_duration_since(now_instant),
            None => Duration::ZERO,
        }
    }

    /// 返回向上取整的剩余等待秒数（`0` 表示当前可立即重试）。
    pub fn retry_after_secs(&self, now_instant: Instant) -> u64 {
        let rem = self.remaining_cooldown(now_instant);
        if rem.is_zero() {
            0
        } else {
            rem.as_secs() + u64::from(rem.subsec_nanos() > 0)
        }
    }

    /// 当前是否处于退避冷却期内。
    pub fn is_throttled(&self, now_instant: Instant) -> bool {
        !self.remaining_cooldown(now_instant).is_zero()
    }

    /// 记录一次口令校验失败，并返回新触发的退避时长。
    pub fn record_failure(&mut self, now_instant: Instant, now_unix_ms: u64) -> Duration {
        self.failed_attempts = self.failed_attempts.saturating_add(1);
        let secs = cooldown_secs_for_attempts(self.failed_attempts);
        if secs > 0 {
            let dur = Duration::from_secs(secs);
            self.cooldown_until_instant = Some(now_instant + dur);
            self.cooldown_until_unix_ms = Some(now_unix_ms.saturating_add(secs * 1000));
            dur
        } else {
            self.cooldown_until_instant = None;
            self.cooldown_until_unix_ms = None;
            Duration::ZERO
        }
    }

    /// 校验成功或合法重置后清零失败计数与退避截止时间。
    pub fn reset(&mut self) {
        self.failed_attempts = 0;
        self.cooldown_until_instant = None;
        self.cooldown_until_unix_ms = None;
    }

    /// 将当前退避状态同步到待落盘的 [`AppLockFile`]。
    pub fn apply_to_file(&self, file: &mut AppLockFile) {
        file.failed_attempts = self.failed_attempts;
        file.cooldown_until_unix_ms = self.cooldown_until_unix_ms;
    }
}

/// 仅探测 `schema_version`，避免未来版本因新增字段先被 `deny_unknown_fields` 误报为 `Corrupt`。
#[derive(Deserialize)]
struct VersionProbe {
    schema_version: Option<u32>,
}

/// 读取并严格校验 `app_lock.json`。
///
/// - 文件不存在或 `enabled == false`（且通过结构与参数校验）→ `Ok(None)`；
/// - `schema_version != 1` → `Err(AppLockError::UnsupportedVersion)`；
/// - 符号链接/非普通文件/超过 [`MAX_APP_LOCK_FILE_BYTES`]/JSON 损坏/未知字段/非法参数 → `Err(AppLockError::Corrupt)`；
/// - IO 错误 → `Err(AppLockError::Io)`。
pub fn load_app_lock(path: &Path) -> Result<Option<AppLockFile>, AppLockError> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(AppLockError::Corrupt);
            }
            if meta.len() > MAX_APP_LOCK_FILE_BYTES {
                return Err(AppLockError::Corrupt);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(AppLockError::Io),
    }
    let file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(AppLockError::Io),
    };
    let mut bytes = Vec::new();
    // 以 take(MAX + 1) 读取，防止 symlink_metadata 与读取之间文件竞态膨胀引发 OOM。
    file.take(MAX_APP_LOCK_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| AppLockError::Io)?;
    if bytes.len() as u64 > MAX_APP_LOCK_FILE_BYTES {
        return Err(AppLockError::Corrupt);
    }
    let probe: VersionProbe = serde_json::from_slice(&bytes).map_err(|_| AppLockError::Corrupt)?;
    let Some(version) = probe.schema_version else {
        return Err(AppLockError::Corrupt);
    };
    if version != APP_LOCK_SCHEMA_VERSION {
        return Err(AppLockError::UnsupportedVersion);
    }
    let file: AppLockFile = serde_json::from_slice(&bytes).map_err(|_| AppLockError::Corrupt)?;
    file.validate()?;
    if !file.enabled {
        return Ok(None);
    }
    Ok(Some(file))
}

/// 原子写入 `app_lock.json`（强制拒绝 `enabled == false` 与非法字段）。
///
/// 复用 [`crate::credentials::write_atomic`]（同目录 `{file_name}.{pid}.{seq}.tmp` +
/// `sync_all` + `rename`，失败自动清理 `.tmp` 且不毁坏旧文件）。
pub fn save_app_lock_atomic(path: &Path, file: &AppLockFile) -> Result<(), AppLockError> {
    validate_app_lock_file(file, true)?;
    if path.file_name().is_none() {
        return Err(AppLockError::InvalidConfig);
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(AppLockError::InvalidConfig);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(AppLockError::Io),
    }
    let bytes = serde_json::to_vec_pretty(file).map_err(|_| AppLockError::InvalidConfig)?;
    crate::credentials::write_atomic(path, &bytes).map_err(|_| AppLockError::Io)
}

/// 将原文件流式原样备份为 `{file_name}.bak-{tag}-{unix_ms}[-<n>]`（`create_new(true)` +
/// `sync_all`），仅在备份成功后移除原文件；备份失败清理半截备份并中止移除。
///
/// `tag` 严格限定为白名单 `"corrupt"` 或 `"reset"`（防路径穿越与非法文件名）。
pub fn backup_and_remove_app_lock(path: &Path, tag: &str) -> Result<PathBuf, AppLockError> {
    backup_and_remove_app_lock_with(path, tag, |src, dst| {
        io::copy(src, dst).and_then(|_| dst.sync_all())
    })
}

/// 可注入流式复制步骤的备份移除实现（供测试验证备份失败时清理半截文件且不移除原文件）。
pub fn backup_and_remove_app_lock_with<F>(
    path: &Path,
    tag: &str,
    write_fn: F,
) -> Result<PathBuf, AppLockError>
where
    F: FnOnce(&mut std::fs::File, &mut std::fs::File) -> std::io::Result<()>,
{
    let unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    backup_and_remove_app_lock_at_with(path, tag, unix_ms, write_fn)
}

fn backup_and_remove_app_lock_at_with<F>(
    path: &Path,
    tag: &str,
    unix_ms: u128,
    write_fn: F,
) -> Result<PathBuf, AppLockError>
where
    F: FnOnce(&mut std::fs::File, &mut std::fs::File) -> std::io::Result<()>,
{
    if !ALLOWED_BACKUP_TAGS.contains(&tag) {
        return Err(AppLockError::InvalidConfig);
    }
    let file_name = path.file_name().ok_or(AppLockError::InvalidConfig)?;
    let meta = std::fs::symlink_metadata(path).map_err(|_| AppLockError::Io)?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(AppLockError::InvalidConfig);
    }
    let mut src = std::fs::File::open(path).map_err(|_| AppLockError::Io)?;
    let base_name = format!("{}.bak-{tag}-{unix_ms}", file_name.to_string_lossy());
    let mut write_fn = Some(write_fn);
    for attempt in 0..MAX_BACKUP_ATTEMPTS {
        let candidate_name = if attempt == 0 {
            base_name.clone()
        } else {
            format!("{base_name}-{attempt}")
        };
        let candidate_path = path.with_file_name(candidate_name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate_path)
        {
            Ok(mut dst) => {
                let write_res =
                    write_fn.take().expect("write_fn invoked once")(&mut src, &mut dst);
                drop(dst);
                // Windows 下移除原文件前必须关闭源文件句柄，避免共享冲突。
                drop(src);
                if write_res.is_err() {
                    let _ = std::fs::remove_file(&candidate_path);
                    return Err(AppLockError::Io);
                }
                std::fs::remove_file(path).map_err(|_| AppLockError::Io)?;
                return Ok(candidate_path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(AppLockError::Io),
        }
    }
    Err(AppLockError::Io)
}

/// 删除 `app_lock.json`（关闭应用锁时调用）；文件不存在返回 `Ok(false)`；
/// 符号链接或非普通文件返回 `Err(AppLockError::InvalidConfig)`。
pub fn delete_app_lock(path: &Path) -> Result<bool, AppLockError> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(AppLockError::InvalidConfig);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(AppLockError::Io),
    }
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(AppLockError::Io),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    const FAST_ITERS: u32 = 1_000;

    fn make_temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_app_lock_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sample_valid_file(enabled: bool) -> AppLockFile {
        let salt = [7u8; APP_LOCK_SALT_LEN];
        let hash = [9u8; APP_LOCK_HASH_LEN];
        AppLockFile {
            schema_version: APP_LOCK_SCHEMA_VERSION,
            enabled,
            kdf: AppLockKdf::Pbkdf2HmacSha256,
            iterations: APP_LOCK_PBKDF2_ITERATIONS,
            salt_b64: STANDARD.encode(salt),
            hash_b64: STANDARD.encode(hash),
            idle_timeout_minutes: APP_LOCK_DEFAULT_IDLE_TIMEOUT_MINUTES,
            lock_on_startup: true,
            lock_vault_on_lock: false,
            updated_at_unix_ms: 1_700_000_000_000,
            failed_attempts: 0,
            cooldown_until_unix_ms: None,
        }
    }

    #[test]
    fn passphrase_validation_boundaries_and_raw_utf8() {
        // 长度边界（Unicode 标量值）。
        assert_eq!(validate_lock_passphrase(""), Err(AppLockError::WeakPassphrase));
        assert_eq!(
            validate_lock_passphrase("12345"),
            Err(AppLockError::WeakPassphrase)
        );
        assert!(validate_lock_passphrase("123456").is_ok());
        assert!(validate_lock_passphrase(&"a".repeat(128)).is_ok());
        assert_eq!(
            validate_lock_passphrase(&"a".repeat(129)),
            Err(AppLockError::WeakPassphrase)
        );
        // 6 个 emoji = 6 chars（24 UTF-8 bytes）。
        assert!(validate_lock_passphrase("🔐🔑🔒🗝🛡✨").is_ok());

        // 拒绝全空白串（ASCII / 全角空格）。
        assert_eq!(
            validate_lock_passphrase("      "),
            Err(AppLockError::WeakPassphrase)
        );
        assert_eq!(
            validate_lock_passphrase("\u{3000}\u{3000}\u{3000}\u{3000}\u{3000}\u{3000}"),
            Err(AppLockError::WeakPassphrase)
        );

        // 拒绝任何控制字符（含 \t / \n / \r / \0 / DEL / C1）。
        for ch in ['\0', '\t', '\n', '\r', '\u{001b}', '\u{007f}', '\u{0085}'] {
            let s = format!("abc{ch}def");
            assert_eq!(
                validate_lock_passphrase(&s),
                Err(AppLockError::WeakPassphrase),
                "control char {:?} should be rejected",
                ch
            );
        }

        // 保留前后空格：不做静默 trim。
        let padded = "  ab  ";
        assert!(validate_lock_passphrase(padded).is_ok());
        let d_pad = hash_passphrase_with_iterations(padded, FAST_ITERS).unwrap();
        assert!(verify_passphrase_with_iterations(
            padded,
            &d_pad.salt_b64,
            &d_pad.hash_b64,
            FAST_ITERS
        )
        .is_ok());
        assert_eq!(
            verify_passphrase_with_iterations(
                "ab",
                &d_pad.salt_b64,
                &d_pad.hash_b64,
                FAST_ITERS
            ),
            Err(AppLockError::BadPassphrase)
        );
        assert_eq!(
            verify_passphrase_with_iterations(
                " ab ",
                &d_pad.salt_b64,
                &d_pad.hash_b64,
                FAST_ITERS
            ),
            Err(AppLockError::BadPassphrase)
        );

        // 不做 Unicode NFC/NFD 归一化。
        let nfc = "caf\u{00e9}12"; // 6 chars
        let nfd = "cafe\u{0301}12"; // 7 chars
        assert!(validate_lock_passphrase(nfc).is_ok());
        assert!(validate_lock_passphrase(nfd).is_ok());
        let d_nfc = hash_passphrase_with_iterations(nfc, FAST_ITERS).unwrap();
        assert!(verify_passphrase_with_iterations(
            nfc,
            &d_nfc.salt_b64,
            &d_nfc.hash_b64,
            FAST_ITERS
        )
        .is_ok());
        assert_eq!(
            verify_passphrase_with_iterations(
                nfd,
                &d_nfc.salt_b64,
                &d_nfc.hash_b64,
                FAST_ITERS
            ),
            Err(AppLockError::BadPassphrase)
        );
    }

    #[test]
    fn pbkdf2_fast_matrix_and_tamper_rejection() {
        let pass = "S3cur3-P@ss!";
        let d1 = hash_passphrase_with_iterations(pass, FAST_ITERS).unwrap();
        let d2 = hash_passphrase_with_iterations(pass, FAST_ITERS).unwrap();
        // 随机盐每次不同。
        assert_ne!(d1.salt_b64, d2.salt_b64);
        assert_ne!(d1.hash_b64, d2.hash_b64);

        assert!(verify_passphrase_with_iterations(
            pass,
            &d1.salt_b64,
            &d1.hash_b64,
            FAST_ITERS
        )
        .is_ok());
        assert_eq!(
            verify_passphrase_with_iterations(
                "wrong-pass",
                &d1.salt_b64,
                &d1.hash_b64,
                FAST_ITERS
            ),
            Err(AppLockError::BadPassphrase)
        );

        // 篡改盐。
        let mut salt = STANDARD.decode(&d1.salt_b64).unwrap();
        salt[0] ^= 0x01;
        assert_eq!(
            verify_passphrase_with_iterations(
                pass,
                &STANDARD.encode(salt),
                &d1.hash_b64,
                FAST_ITERS
            ),
            Err(AppLockError::BadPassphrase)
        );

        // 篡改哈希。
        let mut hash = STANDARD.decode(&d1.hash_b64).unwrap();
        hash[APP_LOCK_HASH_LEN - 1] ^= 0x80;
        assert_eq!(
            verify_passphrase_with_iterations(
                pass,
                &d1.salt_b64,
                &STANDARD.encode(hash),
                FAST_ITERS
            ),
            Err(AppLockError::BadPassphrase)
        );

        // 错误长度或非 base64 拒为 Corrupt。
        assert_eq!(
            verify_passphrase_with_iterations(pass, "not-b64!!", &d1.hash_b64, FAST_ITERS),
            Err(AppLockError::Corrupt)
        );
        assert_eq!(
            verify_passphrase_with_iterations(
                pass,
                &STANDARD.encode([0u8; 15]),
                &d1.hash_b64,
                FAST_ITERS
            ),
            Err(AppLockError::Corrupt)
        );
        assert_eq!(
            verify_passphrase_with_iterations(
                pass,
                &d1.salt_b64,
                &STANDARD.encode([0u8; 31]),
                FAST_ITERS
            ),
            Err(AppLockError::Corrupt)
        );
        assert_eq!(
            verify_passphrase_with_iterations(pass, &d1.salt_b64, &d1.hash_b64, 0),
            Err(AppLockError::Corrupt)
        );
    }

    #[test]
    fn pbkdf2_production_600k_smoke() {
        let pass = "SmokeTest-600k!";
        let file = AppLockFile::new_enabled(pass, 15, true, false, 1_700_000_000_000)
            .expect("new_enabled with 600k iterations");
        assert_eq!(file.iterations, APP_LOCK_PBKDF2_ITERATIONS);
        assert_eq!(file.iterations, 600_000);
        assert_eq!(file.schema_version, APP_LOCK_SCHEMA_VERSION);
        assert!(file.enabled);
        assert_eq!(file.kdf, AppLockKdf::Pbkdf2HmacSha256);
        assert!(verify_passphrase(pass, &file).is_ok());
        assert_eq!(
            verify_passphrase("SmokeTest-Wrong", &file),
            Err(AppLockError::BadPassphrase)
        );
    }

    #[test]
    fn load_and_save_validation_rules() {
        let dir = make_temp_dir("validation");
        let path = dir.join("app_lock.json");

        // 不存在视为未启用。
        assert!(matches!(load_app_lock(&path), Ok(None)));

        // 写入 enabled: false 必须被拒绝且不创建文件。
        let disabled = sample_valid_file(false);
        assert_eq!(
            save_app_lock_atomic(&path, &disabled),
            Err(AppLockError::InvalidConfig)
        );
        assert!(!path.exists());

        // 读取合法 enabled: false 视同未启用。
        std::fs::write(&path, serde_json::to_vec(&disabled).unwrap()).unwrap();
        assert!(matches!(load_app_lock(&path), Ok(None)));

        // schema_version = 0 / 2（含未知未来字段）均返回 UnsupportedVersion。
        let v0 = serde_json::json!({
            "schema_version": 0,
            "enabled": true
        });
        std::fs::write(&path, serde_json::to_vec(&v0).unwrap()).unwrap();
        assert_eq!(load_app_lock(&path), Err(AppLockError::UnsupportedVersion));

        let v2 = serde_json::json!({
            "schema_version": 2,
            "enabled": true,
            "future_field": "abc"
        });
        std::fs::write(&path, serde_json::to_vec(&v2).unwrap()).unwrap();
        assert_eq!(load_app_lock(&path), Err(AppLockError::UnsupportedVersion));

        // 未知字段（schema_version = 1）拒载。
        let mut unknown = serde_json::to_value(sample_valid_file(true)).unwrap();
        unknown
            .as_object_mut()
            .unwrap()
            .insert("unexpected".into(), serde_json::json!(true));
        std::fs::write(&path, serde_json::to_vec(&unknown).unwrap()).unwrap();
        assert_eq!(load_app_lock(&path), Err(AppLockError::Corrupt));

        // 非规范 kdf 拒载。
        let mut bad_kdf = serde_json::to_value(sample_valid_file(true)).unwrap();
        bad_kdf["kdf"] = serde_json::json!("argon2id");
        std::fs::write(&path, serde_json::to_vec(&bad_kdf).unwrap()).unwrap();
        assert_eq!(load_app_lock(&path), Err(AppLockError::Corrupt));

        // 非规范 iterations（DoS 上下界）拒载。
        for bad_iter in [0u32, 99_999, 2_000_001, u32::MAX] {
            let mut f = sample_valid_file(true);
            f.iterations = bad_iter;
            std::fs::write(&path, serde_json::to_vec(&f).unwrap()).unwrap();
            assert_eq!(
                load_app_lock(&path),
                Err(AppLockError::Corrupt),
                "iterations={bad_iter}"
            );
            assert_eq!(
                save_app_lock_atomic(&path, &f),
                Err(AppLockError::InvalidConfig)
            );
        }

        // 盐/哈希长度错误拒载。
        let mut bad_salt = sample_valid_file(true);
        bad_salt.salt_b64 = STANDARD.encode([1u8; 15]);
        std::fs::write(&path, serde_json::to_vec(&bad_salt).unwrap()).unwrap();
        assert_eq!(load_app_lock(&path), Err(AppLockError::Corrupt));

        let mut bad_hash = sample_valid_file(true);
        bad_hash.hash_b64 = STANDARD.encode([1u8; 33]);
        std::fs::write(&path, serde_json::to_vec(&bad_hash).unwrap()).unwrap();
        assert_eq!(load_app_lock(&path), Err(AppLockError::Corrupt));

        // 空闲超时白名单校验。
        for ok_min in ALLOWED_IDLE_TIMEOUTS_MINUTES {
            let mut f = sample_valid_file(true);
            f.idle_timeout_minutes = ok_min;
            save_app_lock_atomic(&path, &f).expect("valid idle timeout");
            let loaded = load_app_lock(&path).unwrap().unwrap();
            assert_eq!(loaded.idle_timeout_minutes, ok_min);
        }
        let mut bad_idle = sample_valid_file(true);
        bad_idle.idle_timeout_minutes = 10;
        std::fs::write(&path, serde_json::to_vec(&bad_idle).unwrap()).unwrap();
        assert_eq!(load_app_lock(&path), Err(AppLockError::Corrupt));
        assert_eq!(
            save_app_lock_atomic(&path, &bad_idle),
            Err(AppLockError::InvalidConfig)
        );

        // 超大文件（> 64 KiB）拒载且不改动原文件。
        let oversized = vec![b' '; (MAX_APP_LOCK_FILE_BYTES + 1) as usize];
        std::fs::write(&path, &oversized).unwrap();
        assert_eq!(load_app_lock(&path), Err(AppLockError::Corrupt));
        assert_eq!(
            std::fs::metadata(&path).unwrap().len(),
            MAX_APP_LOCK_FILE_BYTES + 1
        );

        // 目录目标与父目录不存在行为。
        let dir_target = dir.join("subdir_as_file.json");
        std::fs::create_dir(&dir_target).unwrap();
        assert_eq!(load_app_lock(&dir_target), Err(AppLockError::Corrupt));
        let missing_parent_path = dir.join("does_not_exist").join("app_lock.json");
        assert_eq!(load_app_lock(&missing_parent_path), Ok(None));

        // AppLockFile 常量时间 PartialEq / Eq 语义。
        let f1 = sample_valid_file(true);
        let f2 = f1.clone();
        assert_eq!(f1, f2);
        let mut f_diff_hash = f1.clone();
        let mut raw_hash = STANDARD.decode(&f_diff_hash.hash_b64).unwrap();
        raw_hash[0] ^= 0x01;
        f_diff_hash.hash_b64 = STANDARD.encode(raw_hash);
        assert_ne!(f1, f_diff_hash);
        let mut f_diff_salt = f1.clone();
        let mut raw_salt = STANDARD.decode(&f_diff_salt.salt_b64).unwrap();
        raw_salt[0] ^= 0x01;
        f_diff_salt.salt_b64 = STANDARD.encode(raw_salt);
        assert_ne!(f1, f_diff_salt);
        let mut f_diff_idle = f1.clone();
        f_diff_idle.idle_timeout_minutes = 30;
        assert_ne!(f1, f_diff_idle);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn throttle_ladder_clamping_and_monotonic_authority() {
        let ladder: Vec<u64> = (1..=10).map(cooldown_secs_for_attempts).collect();
        assert_eq!(ladder, vec![0, 0, 0, 0, 15, 30, 60, 120, 300, 300]);

        let t0 = Instant::now();
        let wall0 = 1_700_000_000_000u64;
        let mut throttle = AppLockThrottle::new();

        for i in 1..=4 {
            let dur = throttle.record_failure(t0, wall0);
            assert_eq!(dur, Duration::ZERO, "attempt {i}");
            assert!(!throttle.is_throttled(t0));
            assert_eq!(throttle.retry_after_secs(t0), 0);
            assert_eq!(throttle.cooldown_until_unix_ms(), None);
        }

        let expected = [15u64, 30, 60, 120, 300, 300];
        for (idx, secs) in expected.iter().enumerate() {
            let now = t0 + Duration::from_secs(idx as u64);
            let dur = throttle.record_failure(now, wall0 + (idx as u64) * 1000);
            assert_eq!(dur, Duration::from_secs(*secs));
            assert!(throttle.is_throttled(now));
            assert_eq!(throttle.retry_after_secs(now), *secs);
            assert_eq!(
                throttle.retry_after_secs(now + Duration::from_millis(100)),
                *secs
            );
            assert_eq!(
                throttle.retry_after_secs(now + Duration::from_secs(*secs)),
                0
            );
        }

        // 重启时壁钟前拨：夹紧 <= now + 300_000（绝不永久锁死）。
        let far_future = wall0 + 999_999_999;
        let restored = AppLockThrottle::from_persisted(6, Some(far_future), t0, wall0);
        assert_eq!(restored.failed_attempts(), 6);
        assert_eq!(
            restored.cooldown_until_unix_ms(),
            Some(wall0 + APP_LOCK_MAX_COOLDOWN_MS)
        );
        assert_eq!(restored.retry_after_secs(t0), APP_LOCK_MAX_COOLDOWN_SECS);
        assert_eq!(
            restored.retry_after_secs(t0 + Duration::from_secs(300)),
            0
        );

        // 进程内单调时钟权威：即使 persisted 壁钟已过期，未到 Instant 仍保持退避。
        let mut live = AppLockThrottle::new();
        for _ in 0..5 {
            live.record_failure(t0, wall0);
        }
        let mut file = sample_valid_file(true);
        live.apply_to_file(&mut file);
        assert_eq!(file.failed_attempts, 5);
        assert_eq!(file.cooldown_until_unix_ms, Some(wall0 + 15_000));
        // 进程内模拟时间仅过 5s（忽略系统壁钟被回拨），仍然处于退避中。
        assert!(live.is_throttled(t0 + Duration::from_secs(5)));
        assert_eq!(live.retry_after_secs(t0 + Duration::from_secs(5)), 10);

        // reset 清零。
        live.reset();
        assert_eq!(live.failed_attempts(), 0);
        assert_eq!(live.cooldown_until_unix_ms(), None);
        assert!(!live.is_throttled(t0));

        // u32::MAX / u64::MAX 饱和边界。
        assert_eq!(
            cooldown_secs_for_attempts(u32::MAX),
            APP_LOCK_MAX_COOLDOWN_SECS
        );
        let mut sat = AppLockThrottle::from_persisted(u32::MAX, Some(u64::MAX), t0, wall0);
        assert_eq!(sat.failed_attempts(), u32::MAX);
        assert_eq!(
            sat.cooldown_until_unix_ms(),
            Some(wall0 + APP_LOCK_MAX_COOLDOWN_MS)
        );
        assert_eq!(sat.retry_after_secs(t0), APP_LOCK_MAX_COOLDOWN_SECS);
        let dur_sat = sat.record_failure(t0, u64::MAX);
        assert_eq!(dur_sat, Duration::from_secs(APP_LOCK_MAX_COOLDOWN_SECS));
        assert_eq!(sat.failed_attempts(), u32::MAX);
        assert_eq!(sat.cooldown_until_unix_ms(), Some(u64::MAX));

        // wall clock 已到 u64::MAX 边界时无溢出。
        let near_max = AppLockThrottle::from_persisted(5, Some(u64::MAX), t0, u64::MAX - 1000);
        assert_eq!(near_max.cooldown_until_unix_ms(), Some(u64::MAX));
        assert_eq!(near_max.retry_after_secs(t0), 1);
        let at_max = AppLockThrottle::from_persisted(u32::MAX, Some(u64::MAX), t0, u64::MAX);
        assert_eq!(at_max.cooldown_until_unix_ms(), None);
        assert!(!at_max.is_throttled(t0));
    }

    #[test]
    fn atomic_write_failure_preserves_old_file_and_leaves_no_tmp() {
        let dir = make_temp_dir("atomic");
        let path = dir.join("app_lock.json");
        let valid = sample_valid_file(true);
        save_app_lock_atomic(&path, &valid).expect("initial save");
        let before = std::fs::read(&path).unwrap();

        // 传入非法配置：失败且不改动旧文件、不留 .tmp。
        let invalid = sample_valid_file(false);
        assert_eq!(
            save_app_lock_atomic(&path, &invalid),
            Err(AppLockError::InvalidConfig)
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);

        // 目标为目录：write_atomic 失败且清理 .tmp。
        let target_dir = dir.join("as_dir.json");
        std::fs::create_dir(&target_dir).unwrap();
        assert_eq!(
            save_app_lock_atomic(&target_dir, &valid),
            Err(AppLockError::InvalidConfig)
        );
        // 直接调用底层 write_atomic 模拟 rename 覆盖目录失败，验证无 .tmp 残留。
        assert!(crate::credentials::write_atomic(&target_dir, b"{}").is_err());

        // 检查目录下无 .tmp 残留。
        for entry in std::fs::read_dir(&dir).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(!name.ends_with(".tmp"), "unexpected leftover tmp: {name}");
        }

        // delete_app_lock 对目录返回 InvalidConfig 且不删除。
        assert_eq!(delete_app_lock(&target_dir), Err(AppLockError::InvalidConfig));
        assert!(target_dir.is_dir());

        // delete_app_lock 幂等。
        assert_eq!(delete_app_lock(&path), Ok(true));
        assert_eq!(delete_app_lock(&path), Ok(false));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_collision_and_failure_abort_and_tag_whitelist() {
        let dir = make_temp_dir("backup");
        let path = dir.join("app_lock.json");
        let raw_bytes = b"{\"schema_version\":1,\"corrupt\":true";
        std::fs::write(&path, raw_bytes).unwrap();

        // 非白名单标签一律拒绝，原文件不受影响。
        for bad_tag in ["", "other", "../corrupt", "corrupt/a", "corrupt\\a", "bak"] {
            assert_eq!(
                backup_and_remove_app_lock(&path, bad_tag),
                Err(AppLockError::InvalidConfig),
                "bad tag {bad_tag:?} must be rejected"
            );
            assert!(path.exists());
        }

        // 备份写入失败：清理半截备份并中止移除原文件（流式接口）。
        assert_eq!(
            backup_and_remove_app_lock_with(&path, "corrupt", |src, dst| {
                let mut prefix = [0u8; 4];
                src.read_exact(&mut prefix)?;
                dst.write_all(&prefix)?;
                Err(std::io::Error::other("simulated disk full"))
            }),
            Err(AppLockError::Io)
        );
        assert_eq!(std::fs::read(&path).unwrap(), raw_bytes);
        let bak_count = std::fs::read_dir(&dir)
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .contains(".bak-")
            })
            .count();
        assert_eq!(bak_count, 0, "partial backup must be removed on failure");

        // 目录目标与父目录不存在行为。
        let dir_target = dir.join("dir_target.json");
        std::fs::create_dir(&dir_target).unwrap();
        assert_eq!(
            backup_and_remove_app_lock(&dir_target, "corrupt"),
            Err(AppLockError::InvalidConfig)
        );
        assert!(dir_target.is_dir());
        let missing_parent_path = dir.join("missing_parent").join("app_lock.json");
        assert_eq!(
            backup_and_remove_app_lock(&missing_parent_path, "corrupt"),
            Err(AppLockError::Io)
        );

        // 确定性注入时间戳验证碰撞回退 `-1`（消除墙钟窗口依赖）。
        const FIXED_MS: u128 = 1_700_000_000_123;
        let clash = dir.join(format!("app_lock.json.bak-corrupt-{FIXED_MS}"));
        std::fs::write(&clash, b"preexisting").unwrap();
        let backup_path =
            backup_and_remove_app_lock_at_with(&path, "corrupt", FIXED_MS, |src, dst| {
                io::copy(src, dst).and_then(|_| dst.sync_all())
            })
            .expect("backup ok");
        let backup_name = backup_path.file_name().unwrap().to_string_lossy();
        assert_eq!(
            backup_name,
            format!("app_lock.json.bak-corrupt-{FIXED_MS}-1")
        );
        assert_eq!(std::fs::read(&clash).unwrap(), b"preexisting");
        assert_eq!(std::fs::read(&backup_path).unwrap(), raw_bytes);
        assert!(!path.exists(), "original must be removed after backup");

        // reset 标签同样允许。
        std::fs::write(&path, b"reset-me").unwrap();
        let reset_bak = backup_and_remove_app_lock(&path, "reset").expect("reset backup ok");
        assert!(reset_bak
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("app_lock.json.bak-reset-"));
        assert!(!path.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn debug_redaction_and_zero_echo_errors() {
        let digest = hash_passphrase_with_iterations("MySuperSecret!9", FAST_ITERS).unwrap();
        let digest_dbg = format!("{digest:?}");
        assert!(digest_dbg.contains("<redacted>"));
        assert!(!digest_dbg.contains(&digest.salt_b64));
        assert!(!digest_dbg.contains(&digest.hash_b64));

        let file = AppLockFile {
            schema_version: APP_LOCK_SCHEMA_VERSION,
            enabled: true,
            kdf: AppLockKdf::Pbkdf2HmacSha256,
            iterations: APP_LOCK_PBKDF2_ITERATIONS,
            salt_b64: digest.salt_b64.clone(),
            hash_b64: digest.hash_b64.clone(),
            idle_timeout_minutes: 15,
            lock_on_startup: true,
            lock_vault_on_lock: false,
            updated_at_unix_ms: 42,
            failed_attempts: 0,
            cooldown_until_unix_ms: None,
        };
        let file_dbg = format!("{file:?}");
        assert!(file_dbg.contains("<redacted>"));
        assert!(!file_dbg.contains(&file.salt_b64));
        assert!(!file_dbg.contains(&file.hash_b64));

        let secret_sentinel = "UltraSecretToken_XYZ";
        let errs = [
            AppLockError::BadPassphrase,
            AppLockError::WeakPassphrase,
            AppLockError::InvalidConfig,
            AppLockError::Corrupt,
            AppLockError::UnsupportedVersion,
            AppLockError::Io,
        ];
        for err in errs {
            let msg = err.to_string();
            assert!(!msg.contains(secret_sentinel));
            assert!(!msg.contains(&file.salt_b64));
            assert!(!msg.contains(&file.hash_b64));
        }

        // 文件内容包含敏感标记时，Corrupt 错误不回显标记。
        let dir = make_temp_dir("no_echo");
        let path = dir.join("app_lock.json");
        let poisoned = format!("{{\"schema_version\":1,\"{secret_sentinel}\":\"leaked\"}}");
        std::fs::write(&path, poisoned).unwrap();
        let err = load_app_lock(&path).unwrap_err();
        assert_eq!(err, AppLockError::Corrupt);
        assert!(!err.to_string().contains(secret_sentinel));
        assert!(!err.to_string().contains("leaked"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
