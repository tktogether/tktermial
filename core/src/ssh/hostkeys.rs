//! 主机指纹确认与 known_hosts 文件存储。
//!
//! - 文件格式：每行一条 `<host>:<port> <指纹>`，`#` 开头为注释；指纹为
//!   OpenSSH 形态的 `SHA256:<base64>`。
//! - 首连（无记录）经 [`HostKeyConfirm`] 策略确认后写入指纹；
//! - 已存记录与服务器指纹不一致 → [`SshError::HostKeyChanged`]，拒绝继续。

use std::future::Future;
use std::io;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};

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
/// - [`HostKeyConfirm::observe`]：只观测不落盘——无记录放行且不写，匹配放行，
///   变更报错（"测试连接"等不得建立信任的探测路径）。
/// - 三种模式下，已存指纹不匹配时一律报 [`SshError::HostKeyChanged`]。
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

    /// 询问模式：首连经 `prompt` 向上层确认指纹，确认通过才记录。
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
    ///
    /// 落盘为原子写（同目录临时文件 + 刷盘 + rename 覆盖，与凭证库/store 层
    /// 同款）：进程中断不留半截文件，防护栏不会因半写而静默失效。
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
        write_atomic(&self.path, buf.as_bytes())
    }
}

/// known_hosts 行键：`<host>:<port>`（端口恒写出，避免解析歧义）。
fn entry_key(host: &str, port: u16) -> String {
    format!("{host}:{port}")
}

/// 进程内自增序号，保证同一次调用使用独占的临时文件名。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 原子写入（与 credentials::write_atomic 同款）：先写同目录临时文件并刷盘，
/// 再 rename 覆盖目标文件（同目录保证同一卷，rename 在 Windows 上亦可覆盖
/// 既有文件）。
fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let file_name = path.file_name().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "known_hosts path has no file name")
    })?;
    let tmp = path.with_file_name(format!(
        "{}.{}.tmp",
        file_name.to_string_lossy(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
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
/// - 已存指纹不匹配 → [`SshError::HostKeyChanged`]（携带旧/新指纹）；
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
        Some(stored) => Err(SshError::HostKeyChanged {
            stored,
            presented: fingerprint,
        }),
        None if !confirm.trust_new => Ok(true),
        None => {
            let accepted = match &mut confirm.prompt {
                Some(prompt) => prompt(fingerprint.clone()).await,
                None => true,
            };
            if accepted {
                known.record(host, port, &fingerprint)?;
                Ok(true)
            } else {
                // 上层拒绝信任（Round 10）：握手中止并给出明确错误文案；
                // known_hosts 不写入（下次连接仍按首连处理）。
                Err(SshError::Connect("user rejected host key".into()))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        fingerprint_of, HostKeyConfirm, HostKeyPrompt, KnownHosts, read_entries, verify_host_key,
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

    fn prompted_confirm(path: &std::path::Path, accept: bool) -> HostKeyConfirm {
        let prompt: HostKeyPrompt = Box::new(move |_fingerprint: String| {
            Box::pin(async move { accept })
        });
        HostKeyConfirm::prompted(path, prompt)
    }
    use std::io::ErrorKind;
    use std::path::PathBuf;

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
        let mut confirm = prompted_confirm(&path, true);
        let accepted = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect("accept path returns Ok(true)");
        assert!(accepted, "accept path returns true");
        let stored = KnownHosts::new(&path).lookup("host1", 22).unwrap();
        assert!(stored.is_some(), "fingerprint recorded after accept");
        assert!(stored.unwrap().starts_with("SHA256:"), "OpenSSH fingerprint form");
        std::fs::remove_file(&path).unwrap();
    }

    /// Round 10：拒绝信任 → 明确错误文案，known_hosts 不写入（下次仍按首连）。
    #[test]
    fn prompted_reject_errors_without_recording() {
        let path = temp_path("prompt-reject");
        let mut confirm = prompted_confirm(&path, false);
        let err = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect_err("reject must error");
        assert!(matches!(err, SshError::Connect(ref m) if m.contains("user rejected host key")), "got {err}");
        assert!(KnownHosts::new(&path).lookup("host1", 22).unwrap().is_none(), "nothing recorded");
        assert!(!path.exists(), "known_hosts file not created on reject");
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
    /// [`SshError::Io`]，连接失败关闭（不得在未记录的情况下放行）。
    /// 该分支属于 prompted/auto 的建信任路径；observe 本身不写盘。
    #[test]
    fn prompted_accept_write_failure_fails_closed() {
        let base = temp_path("write-fail");
        let path = base.join("missing-dir").join("known_hosts");
        let mut confirm = prompted_confirm(&path, true);
        let err = futures_block(verify_host_key(&mut confirm, "host1", 22, &presented()))
            .expect_err("write failure must fail closed");
        match err {
            SshError::Io(e) => assert_eq!(e.kind(), std::io::ErrorKind::NotFound),
            other => panic!("expected SshError::Io(NotFound), got {other}"),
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
