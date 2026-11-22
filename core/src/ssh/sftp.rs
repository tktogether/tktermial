//! SFTP 文件传输（协议层）。
//!
//! - [`SshSession::sftp`]：在已认证会话上申请会话通道、请求 `sftp` 子系统并
//!   完成 SFTP 版本握手，返回 [`SftpSession`]；
//! - [`SftpSession::upload`] / [`SftpSession::download`]：顺序分块读写——
//!   本地按固定块读入、逐块 `write_all` 到远端（或反向），返回传输字节数；
//!   块内报文拆分与流水线确认由 russh-sftp 按 SFTP 包上限处理；
//! - 错误统一归入 [`SshError`]：远端 `NoSuchFile` / `PermissionDenied` 映射为
//!   [`SshError::Io`]（保留 `NotFound` / `PermissionDenied` 错误类别，调用方可
//!   区分），其余远端状态与传输/协议异常归入 [`SshError::Connect`]；
//! - [`SftpSession::remove_file`] / [`SftpSession::close`]：远端文件清理与
//!   SFTP 会话显式关闭（关闭前等待全部在途写入确认）；连接断开仍由上层
//!   [`SshSession::disconnect`] 负责。

use std::fmt;
use std::io::ErrorKind;
use std::path::Path;

use russh_sftp::client::{Config as SftpConfig, SftpSession as RusshSftpSession};
use russh_sftp::protocol::{StatusCode, Status};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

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
    use super::remote_path;
    use super::SshError;
    use std::io::ErrorKind;
    use std::path::{Path, PathBuf};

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
}
