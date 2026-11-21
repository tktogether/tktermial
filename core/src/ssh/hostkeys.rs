//! 主机指纹确认与 known_hosts 文件存储。
//!
//! - 文件格式：每行一条 `<host>:<port> <指纹>`，`#` 开头为注释；指纹为
//!   OpenSSH 形态的 `SHA256:<base64>`。
//! - 首连（无记录）经 [`HostKeyConfirm`] 策略确认后写入指纹；
//! - 已存记录与服务器指纹不一致 → [`SshError::HostKeyChanged`]，拒绝继续。

use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;

use russh::keys::{HashAlg, PublicKeyOrCertificate};
use russh::keys::ssh_key::PublicKey;

use super::SshError;

/// 首连主机指纹确认回调：输入指纹字符串（`SHA256:<base64>`），返回是否信任
/// 该主机。上层通常弹出确认对话框等待用户选择，因此为异步回调。
pub type HostKeyPrompt = Box<dyn Fn(String) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

/// 主机指纹确认策略：known_hosts 文件路径 + 可选的首连确认回调。
///
/// - [`HostKeyConfirm::auto`]：首连自动信任并记录指纹（自动化/集成测试用）。
/// - [`HostKeyConfirm::prompted`]：首连经回调向上层确认指纹（交互场景）。
/// - 两种模式下，已存指纹不匹配时一律报 [`SshError::HostKeyChanged`]。
pub struct HostKeyConfirm {
    known_hosts: PathBuf,
    prompt: Option<HostKeyPrompt>,
}

impl HostKeyConfirm {
    /// 自动信任模式：首连直接记录指纹，此后按记录校验。
    pub fn auto(known_hosts: impl Into<PathBuf>) -> Self {
        Self {
            known_hosts: known_hosts.into(),
            prompt: None,
        }
    }

    /// 询问模式：首连经 `prompt` 向上层确认指纹，确认通过才记录。
    pub fn prompted(known_hosts: impl Into<PathBuf>, prompt: HostKeyPrompt) -> Self {
        Self {
            known_hosts: known_hosts.into(),
            prompt: Some(prompt),
        }
    }
}

/// known_hosts 文件存取（`<host>:<port> <指纹>` 行格式）。
pub struct KnownHosts {
    path: PathBuf,
}

impl KnownHosts {
    /// 指向 known_hosts 文件的存取器（文件按需创建）。
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// 读取主机的已存指纹；无记录或文件尚不存在 → `None`。
    pub fn lookup(&self, host: &str, port: u16) -> io::Result<Option<String>> {
        let key = entry_key(host, port);
        Ok(read_entries(&self.path)?
            .into_iter()
            .find(|(k, _)| k == &key)
            .map(|(_, fp)| fp))
    }

    /// 写入主机指纹；同主机旧记录被替换，其余记录保留。
    pub fn record(&self, host: &str, port: u16, fingerprint: &str) -> io::Result<()> {
        let key = entry_key(host, port);
        let mut entries = read_entries(&self.path)?;
        entries.retain(|(k, _)| k != &key);
        entries.push((key, fingerprint.to_string()));

        let mut buf = String::from("# TKtermial known hosts: <host>:<port> <sha256 fingerprint>\n");
        for (k, fp) in entries {
            buf.push_str(&k);
            buf.push(' ');
            buf.push_str(&fp);
            buf.push('\n');
        }
        std::fs::write(&self.path, buf)
    }
}

/// known_hosts 行键：`<host>:<port>`（端口恒写出，避免解析歧义）。
fn entry_key(host: &str, port: u16) -> String {
    format!("{host}:{port}")
}

/// 读取文件中的全部 `(键, 指纹)` 记录；文件不存在视为空集合。
fn read_entries(path: &Path) -> io::Result<Vec<(String, String)>> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut entries = Vec::new();
    for line in String::from_utf8_lossy(&bytes).lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((key, fingerprint)) = line.split_once(' ') {
            entries.push((key.to_string(), fingerprint.to_string()));
        }
    }
    Ok(entries)
}

/// 公钥的 SHA-256 指纹（OpenSSH 形态 `SHA256:<base64>`）。
fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

/// 从 russh 握手回调提取主机公钥并计算指纹；证书取其内层主机公钥
/// （TOFU 锚定内层键：同一主机键重签证书指纹不变，主机键更换才告警）。
fn fingerprint_of(presented: &PublicKeyOrCertificate) -> String {
    match presented {
        PublicKeyOrCertificate::PublicKey { key, .. } => fingerprint(key),
        PublicKeyOrCertificate::Certificate(cert) => {
            fingerprint(&PublicKey::from(cert.public_key().clone()))
        }
    }
}

/// TOFU 校验：
/// - 已存指纹匹配 → 信任；
/// - 已存指纹不匹配 → [`SshError::HostKeyChanged`]；
/// - 无记录 → 经确认策略（回调或自动信任）同意后写入指纹并信任。
pub(super) async fn verify_host_key(
    confirm: &mut HostKeyConfirm,
    host: &str,
    port: u16,
    presented: &PublicKeyOrCertificate,
) -> Result<bool, SshError> {
    let fingerprint = fingerprint_of(presented);
    let known = KnownHosts::new(&confirm.known_hosts);
    match known.lookup(host, port)? {
        Some(stored) if stored == fingerprint => Ok(true),
        Some(_) => Err(SshError::HostKeyChanged),
        None => {
            let accepted = match &mut confirm.prompt {
                Some(prompt) => prompt(fingerprint.clone()).await,
                None => true,
            };
            if accepted {
                known.record(host, port, &fingerprint)?;
                Ok(true)
            } else {
                // 上层拒绝信任：握手中止（russh 以 UnknownKey 报错结束连接）。
                Ok(false)
            }
        }
    }
}
