//! 主机指纹确认与 known_hosts 文件存储。
//!
//! - 文件格式：每行一条 `<host>:<port> <指纹>`，`#` 开头为注释；指纹为
//!   OpenSSH 形态的 `SHA256:<base64>`。
//! - 首连（无记录）经 [`HostKeyConfirm`] 策略确认后写入指纹；
//! - 已存记录与服务器指纹不一致 → 交互策略经确认后以 CAS
//!   （[`KnownHosts::replace`]）更新记录（拒绝报 [`SshError::HostKeyRejected`]）；
//!   非交互策略报 [`SshError::HostKeyChanged`] 拒绝继续。

use std::future::Future;
use std::io;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};

use russh::keys::{HashAlg, PublicKeyOrCertificate};
use russh::keys::ssh_key::PublicKey;

use super::SshError;

/// 主机指纹确认请求：首连时 `stored=None`；已记录指纹与本次出示不一致
/// （变更）时 `stored` 为已记录值、`presented` 为服务器本次出示值。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct HostKeyPromptInfo {
    /// 主机名或 IP。
    pub host: String,
    /// 端口。
    pub port: u16,
    /// known_hosts 已记录指纹（首连为 `None`）。
    pub stored: Option<String>,
    /// 服务器本次出示指纹（OpenSSH 形态 `SHA256:<base64>`）。
    pub presented: String,
}

/// 主机指纹确认结果（S4）：上层等待用户答复时可区分“同意/拒绝/确认期限
/// 到达”。`Timeout` 由确认方（会话层独立 5 分钟期限）产生，core 据此返回
/// [`SshError::HostKeyPromptTimeout`]，不得降级为用户拒绝或自动信任。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKeyDecision {
    /// 用户确认信任（首连记录 / 变更 CAS 更新后继续）。
    Accept,
    /// 用户拒绝（连接中止，known_hosts 不写入）。
    Reject,
    /// 确认等待超过独立期限（连接中止，known_hosts 不写入）。
    Timeout,
}

/// 主机指纹确认回调：返回确认结果。上层通常弹出确认对话框等待用户选择，
/// 因此为异步回调；`Timeout` 表示确认期限到达。变更场景的接受结果由 core
/// 以 CAS 方式落盘。
pub type HostKeyPrompt =
    Box<dyn Fn(HostKeyPromptInfo) -> Pin<Box<dyn Future<Output = HostKeyDecision> + Send>> + Send + Sync>;

/// CAS 更新结果：旧值匹配=已替换；旧值已被其他写入改变/记录不存在=冲突
/// （文件不被修改）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplaceOutcome {
    Replaced,
    Conflict,
}

/// 一条 known_hosts 记录。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct KnownHostEntry {
    pub host: String,
    pub port: u16,
    pub fingerprint: String,
}

/// 主机指纹确认策略：known_hosts 文件路径 + 可选的指纹确认回调。
///
/// - [`HostKeyConfirm::auto`]：首连自动信任并记录指纹（自动化/集成测试用）；
///   已存指纹不匹配时报 [`SshError::HostKeyChanged`]。
/// - [`HostKeyConfirm::prompted`]：首连与**指纹变更**均经回调向上层确认
///   （交互场景）；变更接受后以 CAS 更新记录，拒绝报
///   [`SshError::HostKeyRejected`]。
/// - [`HostKeyConfirm::observe`]：只观测不落盘——无记录放行且不写，匹配放行，
///   变更报 [`SshError::HostKeyChanged`]（"测试连接"等不得建立信任的探测路径）。
pub struct HostKeyConfirm {
    known_hosts: PathBuf,
    prompt: Option<HostKeyPrompt>,
    /// 无记录时是否建立信任（写入指纹）；`observe` 恒为 `false`。
    trust_new: bool,
}

impl HostKeyConfirm {
    /// 自动信任模式：首连直接记录指纹，此后按记录校验。
    pub fn auto(known_hosts: impl Into<PathBuf>) -> Self {
        Self {
            known_hosts: known_hosts.into(),
            prompt: None,
            trust_new: true,
        }
    }

    /// 询问模式：首连与指纹变更均经 `prompt` 向上层确认。首连确认通过才
    /// 记录；变更确认通过后以 CAS（`replace`）更新记录，拒绝则中止。
    pub fn prompted(known_hosts: impl Into<PathBuf>, prompt: HostKeyPrompt) -> Self {
        Self {
            known_hosts: known_hosts.into(),
            prompt: Some(prompt),
            trust_new: true,
        }
    }

    /// 观测模式：无记录 → 放行且**不写** known_hosts；匹配 → 放行；变更 →
    /// [`SshError::HostKeyChanged`]（携带旧/新指纹）。用于"测试连接"等不得
    /// 建立信任的探测路径，正式接通仍由 `prompted`/`auto` 建立记录。
    pub fn observe(known_hosts: impl Into<PathBuf>) -> Self {
        Self {
            known_hosts: known_hosts.into(),
            prompt: None,
            trust_new: false,
        }
    }
}

/// known_hosts 文件存取（`<host>:<port> <指纹>` 行格式）。
///
/// 所有读改写经进程内专用锁串行化（[`KNOWN_HOSTS_LOCK`]）：并发会话不会
/// 因交叉读改写而互相覆盖记录。CAS 的"读旧值 → 比较 → 写新值"是一次加锁
/// 内完成的原子操作（跨进程并发由原子 rename 与旧值校验兜底）。
pub struct KnownHosts {
    path: PathBuf,
}

/// known_hosts 专属进程内互斥锁（所有实例共享；只覆盖文件读改写，不跨 await）。
static KNOWN_HOSTS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl KnownHosts {
    /// 指向 known_hosts 文件的存取器（文件按需创建）。
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// 读取主机的已存指纹；无记录或文件尚不存在 → `None`。
    pub fn lookup(&self, host: &str, port: u16) -> io::Result<Option<String>> {
        let _guard = KNOWN_HOSTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        self.lookup_locked(host, port)
    }

    /// 锁内版本的 lookup（供本模块的 CAS/验证路径复用，避免二次加锁）。
    fn lookup_locked(&self, host: &str, port: u16) -> io::Result<Option<String>> {
        let key = entry_key(host, port);
        Ok(read_entries(&self.path)?
            .into_iter()
            .find(|(k, _)| k == &key)
            .map(|(_, fp)| fp))
    }

    /// 列出全部记录（按文件顺序）；文件不存在视为空集合，损坏行报错。
    pub fn list(&self) -> io::Result<Vec<KnownHostEntry>> {
        let _guard = KNOWN_HOSTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries = Vec::new();
        for (key, fingerprint) in read_entries(&self.path)? {
            let (host, port) = parse_entry_key(&key)?;
            entries.push(KnownHostEntry {
                host,
                port,
                fingerprint,
            });
        }
        Ok(entries)
    }

    /// 写入主机指纹；同主机旧记录被替换，其余记录保留。
    ///
    /// 落盘为原子写（同目录临时文件 + 刷盘 + rename 覆盖，与凭证库/store 层
    /// 同款）：进程中断不留半截文件，防护栏不会因半写而静默失效。
    pub fn record(&self, host: &str, port: u16, fingerprint: &str) -> io::Result<()> {
        let _guard = KNOWN_HOSTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let key = entry_key(host, port);
        let mut entries = read_entries(&self.path)?;
        entries.retain(|(k, _)| k != &key);
        entries.push((key, fingerprint.to_string()));
        self.write_entries(&entries)
    }

    /// CAS 更新：仅当当前记录等于 `expected_old` 时替换为 `new`；否则返回
    /// [`ReplaceOutcome::Conflict`] 且不修改文件。记录不存在同样视为冲突。
    pub fn replace(
        &self,
        host: &str,
        port: u16,
        expected_old: &str,
        new: &str,
    ) -> io::Result<ReplaceOutcome> {
        let _guard = KNOWN_HOSTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let key = entry_key(host, port);
        let mut entries = read_entries(&self.path)?;
        let Some(current) = entries
            .iter()
            .find(|(k, _)| k == &key)
            .map(|(_, fp)| fp.clone())
        else {
            return Ok(ReplaceOutcome::Conflict);
        };
        if current != expected_old {
            return Ok(ReplaceOutcome::Conflict);
        }
        entries.retain(|(k, _)| k != &key);
        entries.push((key, new.to_string()));
        self.write_entries(&entries)?;
        Ok(ReplaceOutcome::Replaced)
    }

    /// 移除主机的已存指纹；返回是否实际删除。无记录时不重写文件（幂等）。
    pub fn forget(&self, host: &str, port: u16) -> io::Result<bool> {
        let _guard = KNOWN_HOSTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let key = entry_key(host, port);
        let mut entries = read_entries(&self.path)?;
        let before = entries.len();
        entries.retain(|(k, _)| k != &key);
        if entries.len() == before {
            return Ok(false);
        }
        self.write_entries(&entries)?;
        // 审计：用户显式清除信任记录（下次接通重新首连确认）。
        log::info!(
            "known_hosts_forget host={host} port={port} at_unix_ms={}",
            now_unix_millis()
        );
        Ok(true)
    }

    /// 重建记录文件：原子写回仅含注释头的空文件（不解析原内容）。
    ///
    /// 损坏文件使 [`list`](Self::list)/[`lookup`](Self::lookup) 失败关闭，
    /// 本方法是显式恢复入口——调用方须在 UI 中确认后执行。成功后所有主机
    /// 均回到"未记录"状态，下次接通重新按首连确认。
    pub fn reset(&self) -> io::Result<()> {
        let _guard = KNOWN_HOSTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        self.write_entries(&[])?;
        // 审计：重建记录文件（清空全部指纹记录）。
        log::info!("known_hosts_reset at_unix_ms={}", now_unix_millis());
        Ok(())
    }

    /// 锁内版本：把 `(键, 指纹)` 集合按文件契约原子落盘。
    fn write_entries(&self, entries: &[(String, String)]) -> io::Result<()> {
        let mut buf = String::from("# TKtermial known hosts: <host>:<port> <sha256 fingerprint>\n");
        for (k, fp) in entries {
            buf.push_str(k);
            buf.push(' ');
            buf.push_str(fp);
            buf.push('\n');
        }
        write_atomic(&self.path, buf.as_bytes())
    }
}

/// known_hosts 行键解析：`<host>:<port>` → (host, port)。IPv6 等含冒号主机
/// 名按最后一个 `:` 分隔；端口非法视为文件损坏（fail closed）。
fn parse_entry_key(key: &str) -> io::Result<(String, u16)> {
    let Some((host, port)) = key.rsplit_once(':') else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("malformed known_hosts key: {key:?}"),
        ));
    };
    let port = port.parse::<u16>().map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("malformed known_hosts port: {key:?}"),
        )
    })?;
    Ok((host.to_string(), port))
}

/// known_hosts 行键：`<host>:<port>`（端口恒写出，避免解析歧义）。
fn entry_key(host: &str, port: u16) -> String {
    format!("{host}:{port}")
}

/// 当前 epoch 毫秒（审计日志用；时钟异常回退 0）。
fn now_unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 进程内自增序号，保证同一次调用使用独占的临时文件名。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 同目录唯一临时路径：文件名 + 进程 id + 进程内序号（并发写不互撞）。
fn unique_tmp_path(path: &Path) -> io::Result<PathBuf> {
    let file_name = path.file_name().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "known_hosts path has no file name")
    })?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    Ok(path.with_file_name(format!(
        "{}.{}.{}.tmp",
        file_name.to_string_lossy(),
        std::process::id(),
        seq
    )))
}

/// 原子写入（与 credentials::write_atomic 同款）：`create_new` 写同目录唯一
/// 临时文件并刷盘，再 rename 覆盖目标文件（同目录保证同一卷，rename 在
/// Windows 上亦可覆盖既有文件）。任一失败都尽力删除本次创建的 `.tmp`。
fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = unique_tmp_path(path)?;
    write_atomic_to_tmp(path, &tmp, bytes)
}

/// 以指定临时文件完成原子写（测试可固定临时名验证 `create_new` 不覆盖）。
fn write_atomic_to_tmp(path: &Path, tmp: &Path, bytes: &[u8]) -> io::Result<()> {
    // 临时名已被占用时直接失败（不覆盖他人文件，也无需清理）。
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(tmp)?;
    let mut result = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    if result.is_ok() {
        result = std::fs::rename(tmp, path);
    }
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
}

/// 读取文件中的全部 `(键, 指纹)` 记录；文件不存在视为空集合。
///
/// 解析纪律：注释（`#` 开头）与空行跳过；其余任何不含 `<键> <指纹>` 分隔的
/// 行视为文件损坏，返回 `InvalidData` 错误（连接失败并暴露给用户），而不是
/// 静默丢弃——静默重置防护会让中间人替换指纹后"看起来一切正常"。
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
        match line.split_once(' ') {
            Some((key, fingerprint))
                if !key.is_empty() && !fingerprint.trim().is_empty() =>
            {
                entries.push((key.to_string(), fingerprint.trim().to_string()));
            }
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("malformed known_hosts line: {line:?}"),
                ));
            }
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
pub(super) fn fingerprint_of(presented: &PublicKeyOrCertificate) -> String {
    match presented {
        PublicKeyOrCertificate::PublicKey { key, .. } => fingerprint(key),
        PublicKeyOrCertificate::Certificate(cert) => {
            fingerprint(&PublicKey::from(cert.public_key().clone()))
        }
    }
}

/// TOFU 校验：
/// - 已存指纹匹配 → 信任；
/// - 已存指纹不匹配 → 非交互策略直接 [`SshError::HostKeyChanged`]（携带旧/
///   新指纹）；交互策略（`prompted`）先经确认回调展示变更，接受后以 CAS
///   （旧值必须仍等于已记录值）更新记录，冲突/写失败分别报
///   [`SshError::HostKeyRecordConflict`] / [`SshError::HostKeyWriteFailed`]；
/// - 无记录 → 信任策略（`trust_new`）下经确认回调（或自动）同意后写入指纹；
///   `observe` 策略（`trust_new = false`）直接放行且不写文件。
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
        Some(stored) => {
            // 变更：交互策略可确认新指纹并 CAS 更新；拒绝=HostKeyRejected。
            let Some(prompt) = &mut confirm.prompt else {
                return Err(SshError::HostKeyChanged {
                    stored,
                    presented: fingerprint,
                });
            };
            let decision = prompt(HostKeyPromptInfo {
                host: host.to_string(),
                port,
                stored: Some(stored.clone()),
                presented: fingerprint.clone(),
            })
            .await;
            match decision {
                HostKeyDecision::Accept => {}
                HostKeyDecision::Reject => return Err(SshError::HostKeyRejected),
                HostKeyDecision::Timeout => return Err(SshError::HostKeyPromptTimeout),
            }
            match known.replace(host, port, &stored, &fingerprint) {
                Ok(ReplaceOutcome::Replaced) => {
                    // E2：CAS 成功即记结果。此处位于握手校验阶段（认证之前），
                    // 后续认证失败/超时不会吞掉“记录已更新”的审计事实。
                    log::info!(
                        "hostkey_changed_replaced host={host} port={port} stored={stored} presented={fingerprint} at_unix_ms={}",
                        now_unix_millis()
                    );
                    Ok(true)
                }
                Ok(ReplaceOutcome::Conflict) => Err(SshError::HostKeyRecordConflict),
                Err(e) => Err(SshError::HostKeyWriteFailed(e.to_string())),
            }
        }
        None if !confirm.trust_new => Ok(true),
        None => {
            let decision = match &mut confirm.prompt {
                Some(prompt) => {
                    prompt(HostKeyPromptInfo {
                        host: host.to_string(),
                        port,
                        stored: None,
                        presented: fingerprint.clone(),
                    })
                    .await
                }
                None => HostKeyDecision::Accept,
            };
            match decision {
                HostKeyDecision::Accept => {
                    known.record(host, port, &fingerprint).map_err(|e| {
                        SshError::HostKeyWriteFailed(e.to_string())
                    })?;
                    Ok(true)
                }
                HostKeyDecision::Reject => {
                    // 上层拒绝信任（Round 10）：握手中止；known_hosts 不写入
                    // （下次连接仍按首连处理）。
                    Err(SshError::HostKeyRejected)
                }
                HostKeyDecision::Timeout => Err(SshError::HostKeyPromptTimeout),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        fingerprint_of, read_entries, unique_tmp_path, verify_host_key, write_atomic,
        write_atomic_to_tmp,
        HostKeyConfirm, HostKeyDecision, HostKeyPrompt, HostKeyPromptInfo, KnownHosts,
    };
    use crate::ssh::SshError;
    use russh::keys::PublicKeyOrCertificate;

    /// 固定测试公钥（OpenSSH ed25519，与本机 known_hosts 无关；只为计算指纹）。
    const TEST_PUBKEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFmK4i12YcSFZ9itKKe4jlOWXS22XgUDppSdXArkMHWU";

    fn presented() -> PublicKeyOrCertificate {
        let key = russh::keys::PublicKey::from_openssh(TEST_PUBKEY).expect("parse test key");
        PublicKeyOrCertificate::from(key)
    }

    fn prompted_confirm(path: &std::path::Path, decision: HostKeyDecision) -> HostKeyConfirm {
        let prompt: HostKeyPrompt = Box::new(move |_info: HostKeyPromptInfo| {
            Box::pin(async move { decision })
        });
        HostKeyConfirm::prompted(path, prompt)
    }
    use std::io::ErrorKind;
    use std::path::PathBuf;
    use std::sync::{Mutex, Once};

    /// 审计日志捕获（E2 用）：进程内一次性安装，测试按唯一 host 过滤记录。
    struct CaptureLogger;

    static CAPTURE_LOGGER: CaptureLogger = CaptureLogger;
    static CAPTURED_LOGS: Mutex<Vec<String>> = Mutex::new(Vec::new());
    static CAPTURE_LOGGER_INIT: Once = Once::new();

    impl log::Log for CaptureLogger {
        fn enabled(&self, _metadata: &log::Metadata<'_>) -> bool {
            true
        }

        fn log(&self, record: &log::Record<'_>) {
            CAPTURED_LOGS
                .lock()
                .expect("capture log lock poisoned")
                .push(record.args().to_string());
        }

        fn flush(&self) {}
    }

    fn init_capture_logger() {
        CAPTURE_LOGGER_INIT.call_once(|| {
            let _ = log::set_logger(&CAPTURE_LOGGER);
            log::set_max_level(log::LevelFilter::Info);
        });
    }

    /// 每个用例独占的临时文件路径（uuid 命名，进程内唯一）。
    fn temp_path(tag: &str) -> PathBuf {
        let mut dir = std::env::temp_dir();
        dir.push(format!(
            "tk-known-hosts-{}-{}.txt",
            tag,
            uuid::Uuid::new_v4()
        ));
        dir
    }

    /// A2 修复：无分隔符的损坏行不再静默跳过——lookup 返回 InvalidData 错误，
    /// 让连接失败而非静默重置防护。
    #[test]
    fn corrupted_line_is_an_error_not_silently_skipped() {
        let path = temp_path("corrupt");
        std::fs::write(
            &path,
            "# comment line\n\nhost1:22 SHA256:AAAA\nbroken-line-without-separator\n",
        )
        .unwrap();
        let hosts = KnownHosts::new(&path);
        let err = hosts.lookup("host1", 22).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::InvalidData);
        assert!(err.to_string().contains("malformed known_hosts line"));
        // 用例隔离：清掉临时文件。
        std::fs::remove_file(&path).unwrap();
    }

    /// A2 修复：record 走原子写——往返一致；同主机替换、异主机保留，
    /// 全程文件内只有完整行（无半截内容）。
    #[test]
    fn record_roundtrip_and_replacement_via_atomic_write() {
        let path = temp_path("atomic");
        let hosts = KnownHosts::new(&path);
        hosts.record("host1", 22, "SHA256:AAAA").unwrap();
        hosts.record("host2", 2200, "SHA256:BBBB").unwrap();
        hosts.record("host1", 22, "SHA256:CCCC").unwrap();

        // 往返：读回的记录与写入一致。
        assert_eq!(hosts.lookup("host1", 22).unwrap().as_deref(), Some("SHA256:CCCC"));
        assert_eq!(hosts.lookup("host2", 2200).unwrap().as_deref(), Some("SHA256:BBBB"));
        assert_eq!(hosts.lookup("host3", 22).unwrap(), None);

        // 文件内容契约：注释头 + 两条记录，无临时文件残留。
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("# TKtermial known hosts:"));
        assert_eq!(text.lines().count(), 3);
        let stale = path.with_file_name(format!(
            "{}.tmp",
            path.file_name().unwrap().to_string_lossy()
        ));
        assert!(!stale.exists());
        std::fs::remove_file(&path).unwrap();
    }

    /// 严格解析的正向面：空文件/纯注释文件 = 空集合（非错误）。
    #[test]
    fn empty_and_comment_only_files_are_empty_sets() {
        let path = temp_path("comments");
        std::fs::write(&path, "# only comments\n\n# another\n").unwrap();
        assert_eq!(read_entries(&path).unwrap(), Vec::new());
        std::fs::remove_file(&path).unwrap();
    }

    /// Round 10：首连经 prompted 回调确认——回调收到 SHA256 指纹；接受 →
    /// 记录 known_hosts 并信任。
    #[test]
    fn prompted_accept_records_fingerprint() {
        let path = temp_path("prompt-accept");
        let mut confirm = prompted_confirm(&path, HostKeyDecision::Accept);
        let accepted = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect("accept path returns Ok(true)");
        assert!(accepted, "accept path returns true");
        let stored = KnownHosts::new(&path).lookup("host1", 22).unwrap();
        assert!(stored.is_some(), "fingerprint recorded after accept");
        assert!(stored.unwrap().starts_with("SHA256:"), "OpenSSH fingerprint form");
        std::fs::remove_file(&path).unwrap();
    }

    /// Round 10/S3：拒绝信任 → 专用错误 HostKeyRejected，known_hosts 不写入
    /// （下次仍按首连）。
    #[test]
    fn prompted_reject_errors_without_recording() {
        let path = temp_path("prompt-reject");
        let mut confirm = prompted_confirm(&path, HostKeyDecision::Reject);
        let err = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect_err("reject must error");
        assert!(matches!(err, SshError::HostKeyRejected), "got {err}");
        assert!(KnownHosts::new(&path).lookup("host1", 22).unwrap().is_none(), "nothing recorded");
        assert!(!path.exists(), "known_hosts file not created on reject");
    }

    /// S3：指纹变更经确认接受 → CAS 替换记录（旧值保留给 CAS 核对），
    /// 回调收到 host/port/已记录/本次出示。
    #[test]
    fn prompted_changed_accept_replaces_record() {
        let path = temp_path("prompt-changed-accept");
        std::fs::write(&path, "# keep\nhost1:22 SHA256:old-record\nhost2:22 SHA256:other\n")
            .unwrap();
        let presented_fp = fingerprint_of(&presented());
        let expected = presented_fp.clone();
        let prompt: HostKeyPrompt = Box::new(move |info: HostKeyPromptInfo| {
            let expected = expected.clone();
            Box::pin(async move {
                assert_eq!(info.host, "host1");
                assert_eq!(info.port, 22);
                assert_eq!(info.stored.as_deref(), Some("SHA256:old-record"));
                assert_eq!(info.presented, expected);
                HostKeyDecision::Accept
            })
        });
        let mut confirm = HostKeyConfirm::prompted(&path, prompt);
        let accepted = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect("changed accept connects");
        assert!(accepted, "changed accept returns true");
        assert_eq!(
            KnownHosts::new(&path).lookup("host1", 22).unwrap().as_deref(),
            Some(presented_fp.as_str()),
            "record replaced with presented fingerprint"
        );
        assert_eq!(
            KnownHosts::new(&path).lookup("host2", 22).unwrap().as_deref(),
            Some("SHA256:other"),
            "other entries preserved"
        );
        std::fs::remove_file(&path).unwrap();
    }

    /// E2：CAS 替换成功时**立即**写结果审计（hostkey_changed_replaced），
    /// 不依赖后续认证/连接成功。此处是握手校验阶段，认证发生在其后，因此
    /// 认证失败不会丢失“记录已更新”的审计事实。
    #[test]
    fn changed_accept_logs_replaced_result_at_cas_stage() {
        init_capture_logger();
        let path = temp_path("prompt-changed-audit");
        let host = format!("audit-{}.example", uuid::Uuid::new_v4());
        std::fs::write(&path, format!("{host}:22 SHA256:old-record\n")).unwrap();
        let presented_fp = fingerprint_of(&presented());
        let prompt: HostKeyPrompt =
            Box::new(|_info: HostKeyPromptInfo| {
                Box::pin(async move { HostKeyDecision::Accept })
            });
        let mut confirm = HostKeyConfirm::prompted(&path, prompt);
        let accepted = futures_block(verify_host_key(&mut confirm, &host, 22, &presented()))
            .expect("changed accept connects");
        assert!(accepted, "changed accept returns true");
        assert_eq!(
            KnownHosts::new(&path).lookup(&host, 22).unwrap().as_deref(),
            Some(presented_fp.as_str()),
            "record replaced before authentication"
        );

        let logs = CAPTURED_LOGS.lock().expect("capture log lock poisoned");
        assert!(
            logs.iter().any(|line| {
                line.contains("hostkey_changed_replaced")
                    && line.contains(&format!("host={host}"))
                    && line.contains("port=22")
                    && line.contains(&presented_fp)
            }),
            "replaced audit emitted at CAS stage; captured: {logs:?}"
        );
        drop(logs);
        std::fs::remove_file(&path).unwrap();
    }

    /// S3：指纹变更拒绝 → HostKeyRejected，记录保持原样（不更新）。
    #[test]
    fn prompted_changed_reject_keeps_record_and_errors() {
        let path = temp_path("prompt-changed-reject");
        std::fs::write(&path, "host1:22 SHA256:old-record\n").unwrap();
        let before = std::fs::read(&path).unwrap();
        let mut confirm = prompted_confirm(&path, HostKeyDecision::Reject);
        let err = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect_err("changed reject must error");
        assert!(matches!(err, SshError::HostKeyRejected), "got {err}");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            before,
            "reject must not update known_hosts"
        );
        std::fs::remove_file(&path).unwrap();
    }

    /// S3 信任边界竞态：用户接受期间另一连接已更新记录 → CAS 冲突；
    /// 本次不覆盖（文件保持另一连接写入值），返回 HostKeyRecordConflict。
    #[test]
    fn prompted_changed_accept_conflict_does_not_overwrite() {
        let path = temp_path("prompt-changed-conflict");
        std::fs::write(&path, "host1:22 SHA256:old-record\n").unwrap();
        let path_for_prompt = path.clone();
        let prompt: HostKeyPrompt = Box::new(move |_info: HostKeyPromptInfo| {
            let path = path_for_prompt.clone();
            Box::pin(async move {
                // 模拟确认框打开期间另一会话更新了同一主机指纹。
                KnownHosts::new(&path)
                    .record("host1", 22, "SHA256:concurrent-writer")
                    .expect("simulate concurrent writer");
                HostKeyDecision::Accept
            })
        });
        let mut confirm = HostKeyConfirm::prompted(&path, prompt);
        let err = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect_err("stale expected_old must conflict");
        assert!(matches!(err, SshError::HostKeyRecordConflict), "got {err}");
        assert_eq!(
            KnownHosts::new(&path).lookup("host1", 22).unwrap().as_deref(),
            Some("SHA256:concurrent-writer"),
            "conflicting write must not be overwritten"
        );
        std::fs::remove_file(&path).unwrap();
    }

    /// S0：observe 策略对无记录主机放行且**不写** known_hosts——文件不存在
    /// 时不创建，已有其他记录时字节级保持不变。
    #[test]
    fn observe_unrecorded_host_passes_without_writing() {
        // 已存在但无本机记录：内容必须原样保留。
        let path = temp_path("observe-unrecorded");
        std::fs::write(&path, "# existing\nhost2:22 SHA256:EXISTING\n").unwrap();
        let before = std::fs::read(&path).unwrap();
        let mut confirm = HostKeyConfirm::observe(&path);
        let accepted = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect("observe unrecorded host passes");
        assert!(accepted, "unrecorded host is accepted");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            before,
            "observe must not write known_hosts"
        );
        std::fs::remove_file(&path).unwrap();

        // 文件不存在：放行后仍不存在（不隐式创建）。
        let missing = temp_path("observe-missing");
        let mut confirm = HostKeyConfirm::observe(&missing);
        let accepted = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect("observe unrecorded host passes");
        assert!(accepted, "unrecorded host is accepted");
        assert!(!missing.exists(), "observe must not create known_hosts");
    }

    /// R30 (F-5): 锁定 `HostKeyConfirm::observe` 风险边界——无记录主机在
    /// `connection_test` 的观测模式下仍返回 `Ok(true)`（允许继续认证发送秘密）
    /// 且不写盘；已记录但指纹变更时返回 `SshError::HostKeyChanged` 阻断。
    #[test]
    fn r30_observe_allows_unrecorded_and_blocks_changed_hostkey() {
        let missing = temp_path("r30-observe-unrecorded");
        let mut observe_new = HostKeyConfirm::observe(&missing);
        let allowed = futures_block(verify_host_key(
            &mut observe_new,
            "unrecorded.example",
            22,
            &presented(),
        ))
        .expect("F-5 boundary: observe lets unrecorded hosts proceed to auth");
        assert!(allowed);
        assert!(!missing.exists(), "observe must not record unrecorded host");

        let changed = temp_path("r30-observe-changed");
        std::fs::write(&changed, "recorded.example:22 SHA256:old-fingerprint\n").unwrap();
        let mut observe_changed = HostKeyConfirm::observe(&changed);
        let err = futures_block(verify_host_key(
            &mut observe_changed,
            "recorded.example",
            22,
            &presented(),
        ))
        .expect_err("changed host key must be blocked in observe mode");
        assert!(matches!(err, SshError::HostKeyChanged { .. }), "got {err}");
        std::fs::remove_file(&changed).unwrap();
    }

    /// S0：observe 策略对已记录且匹配的主机放行，且不重写记录文件。
    #[test]
    fn observe_matching_record_passes_without_rewriting() {
        let path = temp_path("observe-match");
        let fingerprint = fingerprint_of(&presented());
        KnownHosts::new(&path)
            .record("host1", 22, &fingerprint)
            .unwrap();
        let before = std::fs::read(&path).unwrap();
        let mut confirm = HostKeyConfirm::observe(&path);
        let accepted = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect("matching record passes");
        assert!(accepted, "matching stored fingerprint is accepted");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            before,
            "observe must not rewrite known_hosts"
        );
        std::fs::remove_file(&path).unwrap();
    }

    /// S0：observe 策略对已记录但不匹配的主机返回错误，并携带旧/新指纹。
    #[test]
    fn observe_changed_record_reports_stored_and_presented() {
        let path = temp_path("observe-changed");
        std::fs::write(&path, "host1:22 SHA256:old-record\n").unwrap();
        let expected_presented = fingerprint_of(&presented());
        let mut confirm = HostKeyConfirm::observe(&path);
        let err = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect_err("changed fingerprint must error");
        match err {
            SshError::HostKeyChanged { stored, presented } => {
                assert_eq!(
                    stored, "SHA256:old-record",
                    "stored fingerprint is reported"
                );
                assert_eq!(
                    presented, expected_presented,
                    "presented fingerprint is reported"
                );
            }
            other => panic!("expected HostKeyChanged, got {other}"),
        }
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "host1:22 SHA256:old-record\n",
            "observe must not rewrite known_hosts on mismatch"
        );
        std::fs::remove_file(&path).unwrap();
    }

    /// 信任边界写失败：known_hosts 所在目录不存在时记录写入报
    /// [`SshError::HostKeyWriteFailed`]，连接失败关闭（不得在未记录的情况下
    /// 放行）。该分支属于 prompted/auto 的建信任路径；observe 本身不写盘。
    #[test]
    fn prompted_accept_write_failure_fails_closed() {
        let base = temp_path("write-fail");
        let path = base.join("missing-dir").join("known_hosts");
        let mut confirm = prompted_confirm(&path, HostKeyDecision::Accept);
        let err = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect_err("write failure must fail closed");
        match err {
            SshError::HostKeyWriteFailed(detail) => {
                assert!(!detail.is_empty(), "write failure carries detail");
            }
            other => panic!("expected SshError::HostKeyWriteFailed, got {other}"),
        }
        assert!(!path.exists(), "no fingerprint file after failed write");
    }

    /// S0 失败态：known_hosts 读取失败（损坏行）时 observe 必须失败关闭，
    /// 不得把解析失败当作"无记录"而放行。
    #[test]
    fn observe_corrupt_known_hosts_fails_closed() {
        let path = temp_path("observe-corrupt");
        std::fs::write(&path, "broken-line-without-separator\n").unwrap();
        let mut confirm = HostKeyConfirm::observe(&path);
        let err = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect_err("corrupt known_hosts must fail closed");
        match err {
            SshError::Io(e) => assert_eq!(e.kind(), std::io::ErrorKind::InvalidData),
            other => panic!("expected SshError::Io(InvalidData), got {other}"),
        }
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "broken-line-without-separator\n",
            "observe must leave corrupt file untouched"
        );
        std::fs::remove_file(&path).unwrap();
    }

    /// S4：确认等待独立期限到达（上层以 `HostKeyDecision::Timeout` 回报）→
    /// 专用错误 `HostKeyPromptTimeout`，首连不写入任何记录。
    #[test]
    fn prompted_first_timeout_errors_without_recording() {
        let path = temp_path("prompt-first-timeout");
        let mut confirm = prompted_confirm(&path, HostKeyDecision::Timeout);
        let err = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect_err("timeout must error");
        assert!(matches!(err, SshError::HostKeyPromptTimeout), "got {err}");
        assert!(
            KnownHosts::new(&path).lookup("host1", 22).unwrap().is_none(),
            "timeout must not record"
        );
        assert!(!path.exists(), "known_hosts file not created on timeout");
    }

    /// S4：变更确认超时与“用户拒绝”区分：返回 `HostKeyPromptTimeout` 而非
    /// `HostKeyRejected`，已记录指纹保持原样（不更新）。
    #[test]
    fn prompted_changed_timeout_keeps_record_and_reports_prompt_timeout() {
        let path = temp_path("prompt-changed-timeout");
        std::fs::write(&path, "host1:22 SHA256:old-record\n").unwrap();
        let before = std::fs::read(&path).unwrap();
        let mut confirm = prompted_confirm(&path, HostKeyDecision::Timeout);
        let err = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect_err("changed timeout must error");
        assert!(matches!(err, SshError::HostKeyPromptTimeout), "got {err}");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            before,
            "timeout must not update known_hosts"
        );
        std::fs::remove_file(&path).unwrap();
    }

    /// S5：`list` 按文件顺序返回完整记录（host/port/fingerprint）；损坏文件
    /// 返回 `InvalidData` 错误而不是空集合（空集合会被界面误报为"尚无记录"）。
    #[test]
    fn list_returns_entries_and_errors_on_corrupt_file() {
        let path = temp_path("s5-list");
        std::fs::write(
            &path,
            "# comment\n\nhost1:22 SHA256:AAAA\n10.0.0.8:2200 SHA256:BBBB\n",
        )
        .unwrap();
        let entries = KnownHosts::new(&path).list().expect("valid file lists");
        assert_eq!(entries.len(), 2, "all records listed");
        assert_eq!(entries[0].host, "host1");
        assert_eq!(entries[0].port, 22);
        assert_eq!(entries[0].fingerprint, "SHA256:AAAA");
        assert_eq!(entries[1].host, "10.0.0.8");
        assert_eq!(entries[1].port, 2200);
        assert_eq!(entries[1].fingerprint, "SHA256:BBBB");
        std::fs::remove_file(&path).unwrap();

        let corrupt = temp_path("s5-list-corrupt");
        std::fs::write(&corrupt, "broken-line-without-separator\n").unwrap();
        let err = KnownHosts::new(&corrupt).list().unwrap_err();
        assert_eq!(err.kind(), ErrorKind::InvalidData);
        assert!(
            !std::fs::read_to_string(&corrupt)
                .unwrap()
                .is_empty(),
            "corrupt file preserved for recovery"
        );
        std::fs::remove_file(&corrupt).unwrap();
    }

    /// S5：`forget` 只删除目标主机记录，其余记录与注释头保留；无记录幂等返回
    /// false 且不重写文件。损坏文件不得被当作"无记录"静默成功——返回错误。
    #[test]
    fn forget_removes_single_entry_and_fails_closed_on_corrupt_file() {
        let path = temp_path("s5-forget");
        std::fs::write(
            &path,
            "# keep\nhost1:22 SHA256:AAAA\nhost2:2200 SHA256:BBBB\n",
        )
        .unwrap();
        let hosts = KnownHosts::new(&path);
        assert!(hosts.forget("host1", 22).expect("forget existing"), "removed");
        assert_eq!(hosts.lookup("host1", 22).unwrap(), None, "target removed");
        assert_eq!(
            hosts.lookup("host2", 2200).unwrap().as_deref(),
            Some("SHA256:BBBB"),
            "other record preserved"
        );
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("# TKtermial known hosts:"), "comment header kept");
        assert!(!hosts.forget("host1", 22).expect("idempotent forget"), "nothing to remove");
        std::fs::remove_file(&path).unwrap();

        let corrupt = temp_path("s5-forget-corrupt");
        std::fs::write(&corrupt, "broken-line-without-separator\n").unwrap();
        let before = std::fs::read(&corrupt).unwrap();
        let err = KnownHosts::new(&corrupt)
            .forget("host1", 22)
            .expect_err("corrupt file must not be silently treated as empty");
        assert_eq!(err.kind(), ErrorKind::InvalidData);
        assert_eq!(std::fs::read(&corrupt).unwrap(), before, "corrupt file untouched");
        std::fs::remove_file(&corrupt).unwrap();
    }

    /// S5：`reset` 是损坏文件的显式恢复入口——不解析原内容，原子重写为
    /// 仅含注释头的空文件；随后 list 为空、record 可继续工作。文件不存在时
    /// reset 同样建立空记录文件。
    #[test]
    fn reset_rebuilds_corrupt_file_and_restores_usable_empty_store() {
        let path = temp_path("s5-reset");
        std::fs::write(&path, "broken-line-without-separator\n").unwrap();
        let hosts = KnownHosts::new(&path);
        assert!(hosts.list().is_err(), "corrupt file unreadable before reset");
        hosts.reset().expect("reset rewrites file without parsing");
        assert_eq!(hosts.list().expect("list after reset"), Vec::new(), "reset empties records");
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("# TKtermial known hosts:"), "empty file keeps comment header");
        assert_eq!(text.lines().count(), 1, "only the comment header line remains");
        hosts
            .record("host1", 22, "SHA256:AAAA")
            .expect("record works after reset");
        assert_eq!(
            hosts.lookup("host1", 22).unwrap().as_deref(),
            Some("SHA256:AAAA"),
            "store usable after reset"
        );
        std::fs::remove_file(&path).unwrap();

        let missing = temp_path("s5-reset-missing");
        KnownHosts::new(&missing).reset().expect("reset creates empty store");
        assert!(missing.exists(), "reset creates the record file");
        assert_eq!(KnownHosts::new(&missing).list().unwrap(), Vec::new());
        std::fs::remove_file(&missing).unwrap();
    }

    // —— G1-09：known_hosts 原子写临时名/清理 ——

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "tk-known-hosts-g1-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn tmp_entries(dir: &std::path::Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("read temp dir")
            .map(|entry| {
                entry
                    .expect("dir entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .filter(|name| name.ends_with(".tmp"))
            .collect()
    }

    /// 临时名含进程 id 且进程内唯一；仅命名不创建文件。
    #[test]
    fn atomic_temp_names_are_unique_and_include_pid() {
        let dir = temp_dir("tmp-names");
        let target = dir.join("known_hosts");
        let pid = std::process::id().to_string();
        let mut seen = std::collections::HashSet::new();
        for _ in 0..64 {
            let tmp = unique_tmp_path(&target).expect("unique temp path");
            let name = tmp
                .file_name()
                .expect("temp file name")
                .to_string_lossy()
                .into_owned();
            assert!(name.contains(&pid), "临时名必须含进程 id: {name}");
            assert!(seen.insert(name.clone()), "临时名不得重复: {name}");
        }
        assert!(tmp_entries(&dir).is_empty(), "仅命名不得创建文件");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `create_new`：预留的临时名已存在时拒绝写入，不覆盖既有文件、不删它。
    #[test]
    fn atomic_create_new_never_overwrites_reserved_tmp() {
        let dir = temp_dir("tmp-reserved");
        let target = dir.join("known_hosts");
        let reserved = dir.join("known_hosts.reserved.tmp");
        std::fs::write(&reserved, b"keep").expect("reserve temp path");

        let err = write_atomic_to_tmp(&target, &reserved, b"record")
            .expect_err("create_new must refuse an existing temp file");
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(
            std::fs::read(&reserved).expect("read reserved"),
            b"keep",
            "不得覆盖既有临时文件"
        );
        assert!(!target.exists(), "目标不得被替换");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 原子写失败（目标被目录占用）清理本次 `.tmp`；恢复后写成功。
    #[test]
    fn atomic_write_failure_leaves_no_tmp_files() {
        let dir = temp_dir("tmp-failure");
        let target = dir.join("known_hosts");
        std::fs::create_dir(&target).expect("block target with directory");

        assert!(write_atomic(&target, b"record").is_err());
        assert!(tmp_entries(&dir).is_empty(), "失败后不得遗留 .tmp");

        std::fs::remove_dir(&target).expect("unblock target");
        write_atomic(&target, b"record").expect("write recovers");
        assert!(tmp_entries(&dir).is_empty(), "成功后不得遗留 .tmp");
        assert_eq!(std::fs::read(&target).expect("read target"), b"record");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 并发原子写：全部成功、最终内容为某一次完整写入、无 `.tmp` 残留。
    #[test]
    fn concurrent_atomic_writes_leave_no_tmp() {
        use std::sync::{Arc, Barrier};

        let dir = temp_dir("tmp-concurrent");
        let target = dir.join("known_hosts");
        let payloads: Vec<Vec<u8>> = (0..4)
            .map(|i| format!("host{i}:22 SHA256:{}
", "A".repeat(256)).into_bytes())
            .collect();
        let barrier = Arc::new(Barrier::new(payloads.len()));
        let mut handles = Vec::new();
        for payload in payloads.clone() {
            let target = target.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                write_atomic(&target, &payload)
            }));
        }
        for handle in handles {
            handle.join().expect("writer thread").expect("atomic write");
        }

        let content = std::fs::read(&target).expect("read final file");
        assert!(payloads.contains(&content), "最终文件必须是某一次完整写入");
        assert!(tmp_entries(&dir).is_empty(), "并发写后不得遗留 .tmp");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 最小 async 驱动（测试环境无 tokio feature 依赖时用）：轮询阻塞等待。
    fn futures_block<F: std::future::Future>(mut fut: F) -> F::Output {
        use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
        fn noop(_: *const ()) {}
        fn clone(p: *const ()) -> RawWaker {
            RawWaker::new(p, &VTABLE)
        }
        static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
        let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
        let mut cx = Context::from_waker(&waker);
        let mut fut = unsafe { std::pin::Pin::new_unchecked(&mut fut) };
        loop {
            if let Poll::Ready(out) = fut.as_mut().poll(&mut cx) {
                return out;
            }
            std::thread::yield_now();
        }
    }
}
