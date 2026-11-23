//! SFTP 文件传输（协议层）。
//!
//! - [`SshSession::sftp`]：在已认证会话上申请会话通道、请求 `sftp` 子系统并
//!   完成 SFTP 版本握手，返回 [`SftpSession`]；
//! - [`SftpSession::upload`] / [`SftpSession::download`]：顺序分块读写——
//!   本地按固定块读入、逐块 `write_all` 到远端（或反向），返回传输字节数；
//!   块内报文拆分与流水线确认由 russh-sftp 按 SFTP 包上限处理；
//! - [`SftpSession::upload_offset`] / [`SftpSession::download_offset`]：断点
//!   续传原语——源与目标 `.part` 均从指定偏移定位读写（无 append 语义），
//!   每块回调增量；[`source_fingerprint`] 提供本地源文件的大小与 mtime 续传
//!   凭据。收尾（`.part` → 目标名）由上层调用 [`SftpSession::rename`]；
//! - [`SftpSession::list_dir`] / [`SftpSession::mkdir`] /
//!   [`SftpSession::rename`] / [`SftpSession::remove_dir_recursive`] /
//!   [`SftpSession::stat`]：远端目录浏览与管理（列表按目录优先、名称
//!   大小写不敏感升序稳定排序；stat 对不存在的路径返回 `None`）；
//! - 错误统一归入 [`SshError`]：远端 `NoSuchFile` / `PermissionDenied` 映射为
//!   [`SshError::Io`]（保留 `NotFound` / `PermissionDenied` 错误类别，调用方可
//!   区分），其余远端状态与传输/协议异常归入 [`SshError::Connect`]；
//! - [`SftpSession::remove_file`] / [`SftpSession::close`]：远端文件清理与
//!   SFTP 会话显式关闭（关闭前等待全部在途写入确认）；连接断开仍由上层
//!   [`SshSession::disconnect`] 负责。

use std::fmt;
use std::io::{ErrorKind, SeekFrom};
use std::path::Path;

use russh_sftp::client::{Config as SftpConfig, SftpSession as RusshSftpSession};
use russh_sftp::protocol::{OpenFlags, Status, StatusCode};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use super::SshError;

/// SFTP 客户端管线配置：为高延迟广域链路抬高在途请求数与写包粒度。
///
/// russh-sftp 默认值（写 16×32KiB ≈ 512KiB 在途）在 ~300ms RTT 下封顶约
/// 1.5 MiB/s，实测恰好压住上传吞吐；本配置将写管线抬到 64×64KiB（4MiB
/// 在途）、读保持大粒度 256KiB×24（6MiB 在途），使吞吐由链路带宽而非
/// 往返延迟决定。全部为客户端侧上限，对服务器无协议要求。
fn sftp_pipeline_config() -> SftpConfig {
    SftpConfig {
        max_concurrent_writes: 64,
        max_write_packet_len: 65536,
        max_concurrent_reads: 24,
        ..SftpConfig::default()
    }
}

/// 本地分块大小：每次从本地文件读入、写入远端的字节数。
///
/// 取 256 KiB——远端单包拆分由 russh-sftp 按 SFTP 包上限完成，此处只需
/// 覆盖常见包上限，避免每块一次系统调用带来的本地读开销。
const CHUNK_SIZE: usize = 256 * 1024;

impl From<russh_sftp::client::error::Error> for SshError {
    fn from(e: russh_sftp::client::error::Error) -> Self {
        match e {
            // 远端状态码里可对应本地 IO 语义的两类，保留错误类别供调用方区分。
            russh_sftp::client::error::Error::Status(Status { status_code, error_message, .. }) => {
                match status_code {
                    StatusCode::NoSuchFile => {
                        SshError::Io(std::io::Error::new(ErrorKind::NotFound, error_message))
                    }
                    StatusCode::PermissionDenied => SshError::Io(std::io::Error::new(
                        ErrorKind::PermissionDenied,
                        error_message,
                    )),
                    // 其余远端状态（Failure/BadMessage/NoConnection 等）与
                    // 传输层异常（超时、异常报文、协议不合规）都是连接/协议族。
                    _ => SshError::Connect(format!("sftp: {status_code}: {error_message}")),
                }
            }
            other => SshError::Connect(format!("sftp: {other}")),
        }
    }
}

/// SFTP 路径编码：远端路径在协议上是 UTF-8 字符串，`Path` 无法无损表达
/// （非 UTF-8）时报错。
fn remote_path(path: &Path) -> Result<String, SshError> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| SshError::Io(std::io::Error::new(
            ErrorKind::InvalidData,
            format!("remote path is not valid utf-8: {}", path.display()),
        )))
}

/// 远端路径的条目名：POSIX 路径最后一段（忽略末尾 `/`；根路径保留 `/`）。
fn entry_name(path: &str) -> String {
    match path.rsplit('/').find(|component| !component.is_empty()) {
        Some(name) => name.to_owned(),
        None => path.to_owned(),
    }
}

/// 目录列表排序：目录优先，其后按名称大小写不敏感字典序升序；稳定排序
/// 使大小写不敏感比较相等的条目保持服务器返回顺序。
fn sort_entries(entries: &mut [RemoteEntry]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

/// 本地源文件指纹（续传凭据）：大小与修改时间（秒）。
///
/// 续传前重新计算并与队列元数据中的记录比对；任一字段变化即视为源文件
/// 已变更，不得继续使用旧 offset。跨进程恢复/跨会话重绑经 IPC 传递，
/// 故直接参与 serde 线格式（`{size, mtime_secs}`；mtime 缺省为 `None`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferFingerprint {
    /// 文件大小（字节）。
    pub size: u64,
    /// 修改时间（自 Unix 纪元起的秒数）；时间早于纪元或平台无法提供时为 `None`。
    #[serde(default)]
    pub mtime_secs: Option<u64>,
}

/// 读取本地源文件指纹（跟随符号链接，与 `std::fs::metadata` 语义一致）。
pub fn source_fingerprint(path: &Path) -> std::io::Result<TransferFingerprint> {
    let metadata = std::fs::metadata(path)?;
    let mtime_secs = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs());
    Ok(TransferFingerprint {
        size: metadata.len(),
        mtime_secs,
    })
}

/// 校验续传偏移未越过源文件大小（允许 0 与文件尾）。
fn validate_offset_within_source(source_size: u64, offset: u64) -> Result<(), SshError> {
    if offset > source_size {
        return Err(SshError::Io(std::io::Error::new(
            ErrorKind::InvalidInput,
            format!("resume offset {offset} exceeds source size {source_size}"),
        )));
    }
    Ok(())
}

/// 校验续传点与既有 `.part` 长度一致。
///
/// 长度不符意味着记录的 offset 与落盘内容不一致（空洞或残留尾部），继续
/// 写入会产生静默损坏，因此在此拒绝。
fn validate_part_length(part_size: u64, offset: u64) -> Result<(), SshError> {
    if part_size != offset {
        return Err(SshError::Io(std::io::Error::new(
            ErrorKind::InvalidData,
            format!("resume offset {offset} does not match existing part size {part_size}"),
        )));
    }
    Ok(())
}

impl super::SshSession {
    /// 在当前会话上打开 SFTP 子系统。
    ///
    /// 依次申请会话通道、请求 `sftp` 子系统（确认在本方法内等待并消费，与
    /// [`super::SshSession::shell_channel`] 一致，服务器拒绝时立即报错），
    /// 最后完成 SFTP 版本握手。
    ///
    /// 与 shell_channel 相同：确认等待期间服务器可能插发流控消息
    /// （实测 OpenSSH 在确认前后发送 WindowAdjusted），就地消费不丢字节；
    /// 其余非预期消息视为异常报错。
    pub async fn sftp(&mut self) -> Result<SftpSession, SshError> {
        let mut channel = self.handle.channel_open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        loop {
            match channel.wait().await {
                Some(russh::ChannelMsg::Success) => break,
                Some(russh::ChannelMsg::Failure) => {
                    return Err(SshError::Connect(
                        "server rejected sftp subsystem request".into(),
                    ));
                }
                Some(russh::ChannelMsg::WindowAdjusted { .. }) => continue,
                Some(other) => {
                    return Err(SshError::Connect(format!(
                        "unexpected message while confirming sftp subsystem request: {other:?}"
                    )));
                }
                None => {
                    return Err(SshError::Connect(
                        "channel closed while confirming sftp subsystem request".into(),
                    ));
                }
            }
        }
        let inner = RusshSftpSession::new_with_config(channel.into_stream(), sftp_pipeline_config())
            .await?;
        Ok(SftpSession { inner })
    }
}

/// 远端目录中的一个条目（列表行与 stat 结果的统一形态）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteEntry {
    /// 条目名（不含父目录）。
    pub name: String,
    /// 条目完整远端路径（POSIX `/` 分隔，与 `read_dir` 入参拼接）。
    pub path: String,
    /// 是否为目录。
    pub is_dir: bool,
    /// 文件大小（字节）；服务器未提供时为 0。
    pub size: u64,
    /// 修改时间（自 Unix 纪元起的秒数）；服务器未提供时为 `None`。
    pub mtime: Option<u64>,
}

/// 一条就绪的 SFTP 会话。
///
/// 由 [`SshSession::sftp`] 建立；持有 SFTP 协议会话与其底层通道，丢弃前建议
/// 显式 [`SftpSession::close`]（关闭会等待全部在途写入确认），连接本身的
/// 断开由 [`SshSession::disconnect`] 负责。
pub struct SftpSession {
    inner: RusshSftpSession,
}

impl fmt::Debug for SftpSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // SFTP 会话不持有敏感材料；调试输出只呈现类型标识。
        f.debug_struct("SftpSession").finish()
    }
}

impl SftpSession {
    /// 上传本地文件到远端路径（覆盖写）。
    ///
    /// 顺序分块：本地按 [`CHUNK_SIZE`] 逐块读入、逐块 `write_all`，返回传输
    /// 字节数。本地文件打开失败与远端打开/写入失败均返回 [`SshError`]。
    pub async fn upload(&self, local: &Path, remote: &Path) -> Result<u64, SshError> {
        // 先校验远端路径编码，再开本地文件，保证纯输入错误不依赖主机即可复现。
        let remote = remote_path(remote)?;
        let mut file = tokio::fs::File::open(local).await?;
        let mut remote_file = self.inner.create(&remote).await?;

        let mut buf = vec![0u8; CHUNK_SIZE];
        let mut total = 0u64;
        loop {
            let n = file.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            remote_file.write_all(&buf[..n]).await?;
            total += n as u64;
        }
        // 显式 close：等待全部在途写入与关闭确认，丢包在此处显式报错。
        remote_file.shutdown().await?;
        Ok(total)
    }

    /// 下载远端文件到本地路径（覆盖写）。
    ///
    /// 顺序分块：远端按 [`CHUNK_SIZE`] 对应的读取粒度逐块读出、逐块写盘，
    /// 返回传输字节数。
    pub async fn download(&self, remote: &Path, local: &Path) -> Result<u64, SshError> {
        let remote = remote_path(remote)?;
        let mut remote_file = self.inner.open(&remote).await?;
        let mut file = tokio::fs::File::create(local).await?;

        let mut buf = vec![0u8; CHUNK_SIZE];
        let mut total = 0u64;
        loop {
            let n = remote_file.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n]).await?;
            total += n as u64;
        }
        file.flush().await?;
        Ok(total)
    }

    /// 续传上传：从本地 `offset` 起读，远端 `.part` 从 `offset` 定位写。
    ///
    /// `remote` 由调用方传入 `.part` 路径（core 不拼接后缀）。`offset == 0`
    /// 时重建远端文件（截断）；`offset > 0` 时要求远端文件已存在且长度恰为
    /// `offset`——写入按定位进行，不依赖 append 语义。每写入一块回调
    /// `on_progress(块字节数)`，返回本次从 `offset` 起复制的字节数。
    ///
    /// `offset > 本地文件大小` 返回 `Io(InvalidInput)`；既有 `.part` 长度与
    /// `offset` 不符返回 `Io(InvalidData)`。
    pub async fn upload_offset(
        &self,
        local: &Path,
        remote: &str,
        offset: u64,
        on_progress: impl Fn(u64) + Send + Sync,
    ) -> Result<u64, SshError> {
        let mut file = tokio::fs::File::open(local).await?;
        let source_size = file.metadata().await?.len();
        validate_offset_within_source(source_size, offset)?;

        let mut remote_file = if offset == 0 {
            // 从零开始：截断既有 .part，避免旧内容尾部残留。
            self.inner.create(remote).await?
        } else {
            // 续写：不创建、不截断；定位写入前要求 .part 长度与 offset 一致。
            let remote_file = self.inner.open_with_flags(remote, OpenFlags::WRITE).await?;
            let part_size = remote_file.metadata().await?.size.unwrap_or(0);
            validate_part_length(part_size, offset)?;
            remote_file
        };

        file.seek(SeekFrom::Start(offset)).await?;
        remote_file.seek(SeekFrom::Start(offset)).await?;

        let mut buf = vec![0u8; CHUNK_SIZE];
        let mut total = 0u64;
        loop {
            let n = file.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            remote_file.write_all(&buf[..n]).await?;
            total += n as u64;
            on_progress(n as u64);
        }
        // 显式 close：等待全部在途写入与关闭确认，丢包在此处显式报错。
        remote_file.shutdown().await?;
        Ok(total)
    }

    /// 续传下载：远端从 `offset` 起读，本地 `.part` 从 `offset` 定位写。
    ///
    /// `local` 由调用方传入 `.part` 路径（core 不拼接后缀）。`offset == 0`
    /// 时重建本地文件（截断）；`offset > 0` 时要求本地文件已存在且长度恰为
    /// `offset`。每写入一块回调 `on_progress(块字节数)`，返回本次从 `offset`
    /// 起复制的字节数。
    ///
    /// `offset > 远端文件大小` 返回 `Io(InvalidInput)`；既有本地 `.part`
    /// 长度与 `offset` 不符返回 `Io(InvalidData)`。
    pub async fn download_offset(
        &self,
        remote: &str,
        local: &Path,
        offset: u64,
        on_progress: impl Fn(u64) + Send + Sync,
    ) -> Result<u64, SshError> {
        let mut remote_file = self.inner.open(remote).await?;
        let source_size = remote_file.metadata().await?.size.unwrap_or(0);
        validate_offset_within_source(source_size, offset)?;

        let mut file = if offset == 0 {
            // 从零开始：截断既有本地 .part。
            tokio::fs::File::create(local).await?
        } else {
            let file = tokio::fs::OpenOptions::new()
                .write(true)
                .open(local)
                .await?;
            let part_size = file.metadata().await?.len();
            validate_part_length(part_size, offset)?;
            file
        };

        remote_file.seek(SeekFrom::Start(offset)).await?;
        file.seek(SeekFrom::Start(offset)).await?;

        let mut buf = vec![0u8; CHUNK_SIZE];
        let mut total = 0u64;
        loop {
            let n = remote_file.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n]).await?;
            total += n as u64;
            on_progress(n as u64);
        }
        file.flush().await?;
        Ok(total)
    }

    /// 列出远端目录内容。
    ///
    /// 返回的条目已按契约排序：目录优先，其后按名称大小写不敏感字典序
    /// 升序（稳定）。`.` / `..` 由协议层过滤，不进入结果。
    pub async fn list_dir(&self, path: &str) -> Result<Vec<RemoteEntry>, SshError> {
        let mut entries = Vec::new();
        for entry in self.inner.read_dir(path).await? {
            let metadata = entry.metadata();
            entries.push(RemoteEntry {
                name: entry.file_name(),
                path: entry.path(),
                is_dir: metadata.is_dir(),
                size: metadata.size.unwrap_or(0),
                mtime: metadata.mtime.map(u64::from),
            });
        }
        sort_entries(&mut entries);
        Ok(entries)
    }

    /// 创建远端目录（单层，不隐含创建父目录）。
    pub async fn mkdir(&self, path: &str) -> Result<(), SshError> {
        self.inner.create_dir(path).await?;
        Ok(())
    }

    /// 重命名远端文件或目录。
    pub async fn rename(&self, from: &str, to: &str) -> Result<(), SshError> {
        self.inner.rename(from, to).await?;
        Ok(())
    }

    /// 递归删除远端目录及其全部内容。
    ///
    /// 先深度遍历删除文件，再自底向上删除目录；符号链接按文件删除
    /// （删除链接本身，不跟随到链接目标）。
    pub async fn remove_dir_recursive(&self, path: &str) -> Result<(), SshError> {
        let mut pending = vec![path.to_owned()];
        let mut dirs_to_remove = Vec::new();
        while let Some(dir) = pending.pop() {
            for entry in self.inner.read_dir(&dir).await? {
                if entry.metadata().is_dir() {
                    pending.push(entry.path());
                } else {
                    self.inner.remove_file(entry.path()).await?;
                }
            }
            // 先序收集：子目录必然在父目录之后入列，逆序删除即先内容后目录。
            dirs_to_remove.push(dir);
        }
        for dir in dirs_to_remove.iter().rev() {
            self.inner.remove_dir(dir).await?;
        }
        Ok(())
    }

    /// 查询远端路径元数据；路径不存在时返回 `None`，其余错误照常返回。
    pub async fn stat(&self, path: &str) -> Result<Option<RemoteEntry>, SshError> {
        match self.inner.metadata(path).await {
            Ok(metadata) => Ok(Some(RemoteEntry {
                name: entry_name(path),
                path: path.to_owned(),
                is_dir: metadata.is_dir(),
                size: metadata.size.unwrap_or(0),
                mtime: metadata.mtime.map(u64::from),
            })),
            // 仅“不存在”归一为 None；权限拒绝等仍按既有错误分类上抛。
            Err(russh_sftp::client::error::Error::Status(status))
                if status.status_code == StatusCode::NoSuchFile =>
            {
                Ok(None)
            }
            Err(other) => Err(other.into()),
        }
    }

    /// 删除远端文件。
    pub async fn remove_file(&self, remote: &Path) -> Result<(), SshError> {
        let remote = remote_path(remote)?;
        self.inner.remove_file(&remote).await?;
        Ok(())
    }

    /// 显式关闭 SFTP 会话（等待在途请求完成）；连接断开仍由
    /// [`SshSession::disconnect`] 负责。
    pub async fn close(&self) -> Result<(), SshError> {
        self.inner.close().await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::RemoteEntry;
    use super::SshError;
    use super::entry_name;
    use super::remote_path;
    use super::sort_entries;
    use super::validate_offset_within_source;
    use super::validate_part_length;
    use std::io::ErrorKind;
    use std::path::{Path, PathBuf};

    /// 构造一条排序用条目（路径与大小不参与排序）。
    fn entry(name: &str, is_dir: bool) -> RemoteEntry {
        RemoteEntry {
            name: name.to_owned(),
            path: format!("/dir/{name}"),
            is_dir,
            size: 0,
            mtime: None,
        }
    }

    #[cfg(windows)]
    use std::os::windows::ffi::OsStringExt as _;

    #[cfg(unix)]
    use std::os::unix::ffi::OsStrExt as _;

    /// 构造一个无法无损转成 UTF-8 的路径（Windows：未配对代理项；
    /// Unix：非 UTF-8 字节）。
    fn non_utf8_path() -> PathBuf {
        #[cfg(windows)]
        {
            PathBuf::from(std::ffi::OsString::from_wide(&[0xD800]))
        }
        #[cfg(unix)]
        {
            PathBuf::from(std::ffi::OsStr::from_bytes(&[0xFF]))
        }
    }

    #[test]
    fn remote_path_accepts_utf8() {
        let got = remote_path(Path::new("/home/user/file.bin")).expect("utf-8 path accepted");
        assert_eq!(got, "/home/user/file.bin");
    }

    #[test]
    fn remote_path_rejects_non_utf8() {
        let result = remote_path(&non_utf8_path());
        match result {
            Err(SshError::Io(io)) => assert_eq!(io.kind(), ErrorKind::InvalidData),
            other => panic!("non-utf8 remote path must yield Io(InvalidData), got {other:?}"),
        }
    }

    /// 目录列表排序契约：目录优先，其后按名称大小写不敏感字典序升序。
    #[test]
    fn sort_entries_puts_directories_first_then_case_insensitive_names() {
        let mut entries = vec![
            entry("b-file.txt", false),
            entry("Z-dir", true),
            entry("a-file.txt", false),
            entry("a-dir", true),
            entry("A-dir", true),
        ];
        sort_entries(&mut entries);
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            ["a-dir", "A-dir", "Z-dir", "a-file.txt", "b-file.txt"]
        );
    }

    /// 大小写不敏感比较相等的条目保持服务器返回顺序（稳定排序）。
    #[test]
    fn sort_entries_is_stable_for_case_insensitively_equal_names() {
        let mut entries = vec![
            entry("A.txt", false),
            entry("a.txt", false),
            entry("B.txt", false),
        ];
        sort_entries(&mut entries);
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["A.txt", "a.txt", "B.txt"]);
    }

    /// 复用既有 encoder：中文与空格路径按 UTF-8 原样传递，不转义不截断。
    #[test]
    fn remote_path_preserves_chinese_and_spaces() {
        let path = Path::new("/tmp/测试 目录/文件 1.txt");
        assert_eq!(
            remote_path(path).expect("utf-8 path accepted"),
            "/tmp/测试 目录/文件 1.txt"
        );
    }

    /// stat 的条目名取 POSIX 路径最后一段；根路径保留 `/`。
    #[test]
    fn entry_name_is_last_posix_component() {
        assert_eq!(entry_name("/home/user/file.txt"), "file.txt");
        assert_eq!(entry_name("/home/user/"), "user");
        assert_eq!(entry_name("/"), "/");
        assert_eq!(entry_name("file.txt"), "file.txt");
    }

    /// 续传偏移边界：0 与文件尾（= 源大小）合法。
    #[test]
    fn offset_boundary_accepts_zero_and_file_end() {
        assert!(validate_offset_within_source(1024, 0).is_ok());
        assert!(validate_offset_within_source(1024, 1024).is_ok());
        assert!(validate_offset_within_source(0, 0).is_ok());
    }

    /// 续传偏移越过源大小即报错（InvalidInput）。
    #[test]
    fn offset_past_source_size_is_invalid_input() {
        let err = validate_offset_within_source(1024, 1024 + 1).unwrap_err();
        match err {
            SshError::Io(io) => assert_eq!(io.kind(), ErrorKind::InvalidInput),
            other => panic!("offset past source size must be Io(InvalidInput), got {other:?}"),
        }
    }

    /// 续传点必须等于既有 .part 长度；短于或长于都视为数据不一致。
    #[test]
    fn part_length_mismatch_is_invalid_data() {
        for (part_size, offset) in [(512, 700), (700, 512)] {
            let err = validate_part_length(part_size, offset).unwrap_err();
            match err {
                SshError::Io(io) => assert_eq!(io.kind(), ErrorKind::InvalidData),
                other => panic!(
                    "part size {part_size} / offset {offset} mismatch must be Io(InvalidData), \
                     got {other:?}"
                ),
            }
        }
    }

    /// 续传点与既有 .part 长度一致时通过校验。
    #[test]
    fn part_length_match_is_accepted() {
        assert!(validate_part_length(0, 0).is_ok());
        assert!(validate_part_length(600 * 1024, 600 * 1024).is_ok());
    }
}
