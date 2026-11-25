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
//!   大小写不敏感升序稳定排序；stat 对不存在的路径返回 `None`）；条目携带
//!   POSIX 权限位、属主 id 与链接类型（链接不跟随）；
//! - [`SftpSession::chmod`]：仅权限位（0..=0o7777）的 `SETSTAT`，不写
//!   size/mtime/uid/gid，越界值在请求前拒绝；
//! - [`SftpSession::sha256_remote`]：远端文件分块 SHA256（完成校验用），
//!   每块读取后消费共享带宽预算；
//! - 错误统一归入 [`SshError`]：远端 `NoSuchFile` / `PermissionDenied` 映射为
//!   [`SshError::Io`]（保留 `NotFound` / `PermissionDenied` 错误类别，调用方可
//!   区分），其余远端状态与传输/协议异常归入 [`SshError::Connect`]；
//! - [`SftpSession::remove_file`] / [`SftpSession::close`]：远端文件清理与
//!   SFTP 会话显式关闭（关闭前等待全部在途写入确认）；连接断开仍由上层
//!   [`SshSession::disconnect`] 负责。

use std::fmt;
use std::future::Future;
use std::io::{ErrorKind, SeekFrom};
use std::path::Path;
use std::pin::Pin;

use russh_sftp::client::fs::Metadata as SftpMetadata;
use russh_sftp::client::{Config as SftpConfig, SftpSession as RusshSftpSession};
use russh_sftp::protocol::{FileAttributes, OpenFlags, Status, StatusCode};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use super::bandwidth::BandwidthLimiter;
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
    ///
    /// 符号链接按其自身类型判定（不跟随）：链接目录 `is_dir=false`、
    /// `is_symlink=true`，避免目录树/递归传输穿透链接。
    pub is_dir: bool,
    /// 文件大小（字节）；服务器未提供时为 0。
    pub size: u64,
    /// 修改时间（自 Unix 纪元起的秒数）；服务器未提供时为 `None`。
    pub mtime: Option<u64>,
    /// POSIX 权限位（含文件类型位，如 `0o100644`）；服务器未提供时为 `None`。
    ///
    /// 只用于展示与权限修改前的初始值；不做本地解释，`chmod` 只提交
    /// 0..=0o7777 的权限位。
    pub mode: Option<u32>,
    /// 是否为符号链接（按服务器返回的链接类型判定，不跟随到目标）。
    pub is_symlink: bool,
    /// 属主用户 id；服务器未提供时为 `None`（只展示，不提供 chown）。
    pub uid: Option<u32>,
    /// 属主组 id；服务器未提供时为 `None`（只展示，不提供 chgrp）。
    pub gid: Option<u32>,
}

/// SFTP 元数据 → 列表/stat 条目（`mode`/`is_symlink`/`uid`/`gid` 映射集中在此）。
///
/// `is_dir` 与 `is_symlink` 都按服务器返回的类型位判定：链接条目不跟随，
/// 因此链接目录既不是 `is_dir`（不进入目录树/递归）又会带 `is_symlink`
/// 标记（前端展示链接徽标并跳过）。
fn remote_entry_from_attributes(
    name: String,
    path: String,
    attributes: &FileAttributes,
) -> RemoteEntry {
    RemoteEntry {
        name,
        path,
        is_dir: attributes.is_dir(),
        size: attributes.size.unwrap_or(0),
        mtime: attributes.mtime.map(u64::from),
        mode: attributes.permissions,
        is_symlink: attributes.file_type().is_symlink(),
        uid: attributes.uid,
        gid: attributes.gid,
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

    /// 续传上传：从本地 `offset` 起读，远端 `.part` 从 `offset` 定位写。
    ///
    /// `remote` 由调用方传入 `.part` 路径（core 不拼接后缀）。`offset == 0`
    /// 时重建远端文件（截断）；`offset > 0` 时要求远端文件已存在且长度恰为
    /// `offset`——写入按定位进行，不依赖 append 语义。每写入一块回调
    /// `on_progress(块字节数)`，返回本次从 `offset` 起复制的字节数。
    ///
    /// `offset > 本地文件大小` 返回 `Io(InvalidInput)`；既有 `.part` 长度与
    /// `offset` 不符返回 `Io(InvalidData)`。
    ///
    /// `throttle` 为共享带宽限速器：每块写入并回调进度后消费该块预算
    /// （`None` 不限速）。等待为异步 sleep，取消由外层 select 令牌负责。
    pub async fn upload_offset(
        &self,
        local: &Path,
        remote: &str,
        offset: u64,
        throttle: Option<&BandwidthLimiter>,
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
            if let Some(limiter) = throttle {
                limiter.consume(n as u64).await;
            }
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
    ///
    /// `throttle` 为共享带宽限速器：每块写盘并回调进度后消费该块预算
    /// （`None` 不限速）。等待为异步 sleep，取消由外层 select 令牌负责。
    pub async fn download_offset(
        &self,
        remote: &str,
        local: &Path,
        offset: u64,
        throttle: Option<&BandwidthLimiter>,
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
            if let Some(limiter) = throttle {
                limiter.consume(n as u64).await;
            }
        }
        file.flush().await?;
        Ok(total)
    }

    /// 计算远端文件 SHA256（小写 hex），按 [`CHUNK_SIZE`] 分块读取。
    ///
    /// `throttle` 为共享带宽限速器：每块读取后消费该块预算（`None` 不限速），
    /// 使校验读取与数据传输共享同一额度、不绕过带宽限制。错误沿用 SFTP
    /// 错误映射（远端不存在 → `Io(NotFound)` 等）。
    pub async fn sha256_remote(
        &self,
        path: &str,
        throttle: Option<&BandwidthLimiter>,
    ) -> Result<String, SshError> {
        let mut file = self.inner.open(path).await?;
        Ok(super::hash::sha256_stream(&mut file, throttle).await?)
    }

    /// 列出远端目录内容。
    ///
    /// 返回的条目已按契约排序：目录优先，其后按名称大小写不敏感字典序
    /// 升序（稳定）。`.` / `..` 由协议层过滤，不进入结果。
    ///
    /// 条目属性来自 `read_dir` 返回的链接自身元数据（不跟随符号链接）：
    /// 链接目录按 `is_symlink=true` / `is_dir=false` 返回，目录树与递归
    /// 传输据此跳过链接。
    pub async fn list_dir(&self, path: &str) -> Result<Vec<RemoteEntry>, SshError> {
        let mut entries = Vec::new();
        for entry in self.inner.read_dir(path).await? {
            entries.push(remote_entry_from_attributes(
                entry.file_name(),
                entry.path(),
                &entry.metadata(),
            ));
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

    /// 安全覆盖重命名远端文件。
    ///
    /// 目标不存在时等价于 [`SftpSession::rename`]；目标存在且为目录时拒绝
    /// （不递归删除目录）；目标为文件时以临时名/备份名三阶段替换，并在
    /// 源移动后、目标移动后复核类型（并发变为目录则逆序回滚拒绝）。任一步
    /// 失败按逆序回滚；回滚失败时返回错误汇总原始错误与残留路径/类型，
    /// 成功后删除备份（清理失败仅记录 warn，不改变成功结果）。
    pub async fn rename_overwrite(&self, from: &str, to: &str) -> Result<(), SshError> {
        rename_overwrite_with(self, from, to).await
    }

    /// 递归删除远端目录及其全部内容。
    ///
    /// 先深度遍历删除文件，再自底向上删除目录；符号链接按文件删除
    /// （删除链接本身，不跟随到链接目标）。根路径自身为符号链接时拒绝
    /// （链接目录的递归删除会穿透到链接目标，必须由调用方显式选择目标）。
    /// 子目录在压入遍历队列前以 `lstat` 复核类型，`readdir` 报告为目录的
    /// 链接不会进入遍历；路径末尾 `/` 归一（`/` 保持根）。
    pub async fn remove_dir_recursive(&self, path: &str) -> Result<(), SshError> {
        remove_dir_recursive_with(self, path).await
    }

    /// 查询远端路径元数据；路径不存在时返回 `None`，其余错误照常返回。
    ///
    /// 使用 `lstat` 语义（不跟随符号链接）：链接按链接自身类型返回，
    /// 与 [`SftpSession::list_dir`] 的 `is_symlink` 一致。
    pub async fn stat(&self, path: &str) -> Result<Option<RemoteEntry>, SshError> {
        match self.inner.symlink_metadata(path).await {
            Ok(metadata) => Ok(Some(remote_entry_from_attributes(
                entry_name(path),
                path.to_owned(),
                &metadata,
            ))),
            // 仅“不存在”归一为 None；权限拒绝等仍按既有错误分类上抛。
            Err(russh_sftp::client::error::Error::Status(status))
                if status.status_code == StatusCode::NoSuchFile =>
            {
                Ok(None)
            }
            Err(other) => Err(other.into()),
        }
    }

    /// 修改远端路径权限（POSIX 权限位）。
    ///
    /// 仅提交 `0..=0o7777`（含 setuid/setgid/sticky）的权限位；越界值在
    /// 发起任何请求前以 `Io(InvalidInput)` 拒绝，不静默截断。`SETSTAT`
    /// 只携带 `permissions`，不写 size/mtime/uid/gid，避免清空其它属性。
    /// 服务器拒绝（EPERM 等）原样映射为错误，不静默成功。
    pub async fn chmod(&self, path: &str, mode: u32) -> Result<(), SshError> {
        chmod_with(self, path, mode).await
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

/// 远端节点类型（lstat 语义：链接优先于目录/文件判定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteNodeKind {
    Directory,
    File,
    Symlink,
    /// FIFO/字符/块设备等特殊类型（按文件删除条目本身）。
    Other,
}

/// 元数据 → 节点类型：链接优先，避免链接目录被当作目录遍历。
fn remote_node_kind(attributes: &FileAttributes) -> RemoteNodeKind {
    if attributes.file_type().is_symlink() {
        RemoteNodeKind::Symlink
    } else if attributes.is_dir() {
        RemoteNodeKind::Directory
    } else if attributes.is_regular() {
        RemoteNodeKind::File
    } else {
        RemoteNodeKind::Other
    }
}

/// 递归删除根路径归一：拒绝空路径；去掉末尾 `/`（`/` 保持根）。
fn normalize_remote_dir_path(path: &str) -> Result<String, SshError> {
    if path.is_empty() {
        return Err(SshError::Io(std::io::Error::new(
            ErrorKind::InvalidInput,
            "remote directory path is empty",
        )));
    }
    if path == "/" {
        return Ok(String::from("/"));
    }
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(String::from("/"));
    }
    Ok(trimmed.to_owned())
}

/// 注入式递归删除（生产实现为 [`SftpSession`]，单元测试注入假远端）。
type DeleteOpFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

trait RecursiveDeleteOps {
    /// lstat 语义的节点类型（不跟随链接）。
    fn node_kind<'a>(
        &'a self,
        path: &'a str,
    ) -> DeleteOpFuture<'a, Result<RemoteNodeKind, SshError>>;
    /// 目录直接子项（路径 + readdir 报告的节点类型）。
    fn list<'a>(
        &'a self,
        dir: &'a str,
    ) -> DeleteOpFuture<'a, Result<Vec<(String, RemoteNodeKind)>, SshError>>;
    fn remove_file<'a>(
        &'a self,
        path: &'a str,
    ) -> DeleteOpFuture<'a, Result<(), SshError>>;
    fn remove_dir<'a>(&'a self, path: &'a str) -> DeleteOpFuture<'a, Result<(), SshError>>;
}

impl RecursiveDeleteOps for SftpSession {
    fn node_kind<'a>(
        &'a self,
        path: &'a str,
    ) -> DeleteOpFuture<'a, Result<RemoteNodeKind, SshError>> {
        Box::pin(async move { Ok(remote_node_kind(&self.inner.symlink_metadata(path).await?)) })
    }

    fn list<'a>(
        &'a self,
        dir: &'a str,
    ) -> DeleteOpFuture<'a, Result<Vec<(String, RemoteNodeKind)>, SshError>> {
        Box::pin(async move {
            let mut items = Vec::new();
            for entry in self.inner.read_dir(dir).await? {
                let kind = remote_node_kind(&entry.metadata());
                items.push((entry.path(), kind));
            }
            Ok(items)
        })
    }

    fn remove_file<'a>(
        &'a self,
        path: &'a str,
    ) -> DeleteOpFuture<'a, Result<(), SshError>> {
        Box::pin(async move {
            self.inner.remove_file(path).await?;
            Ok(())
        })
    }

    fn remove_dir<'a>(&'a self, path: &'a str) -> DeleteOpFuture<'a, Result<(), SshError>> {
        Box::pin(async move {
            self.inner.remove_dir(path).await?;
            Ok(())
        })
    }
}

/// 递归删除：根链接/非目录拒绝；子链接不进入遍历，只删除链接条目本身。
async fn remove_dir_recursive_with<O: RecursiveDeleteOps + ?Sized>(
    ops: &O,
    path: &str,
) -> Result<(), SshError> {
    let root = normalize_remote_dir_path(path)?;
    match ops.node_kind(&root).await? {
        RemoteNodeKind::Symlink => {
            return Err(SshError::Io(std::io::Error::new(
                ErrorKind::InvalidInput,
                format!("refusing to remove symbolic link recursively: {root}"),
            )));
        }
        RemoteNodeKind::Directory => {}
        _ => {
            return Err(SshError::Io(std::io::Error::new(
                ErrorKind::NotADirectory,
                format!("remote path is not a directory: {root}"),
            )));
        }
    }
    let mut pending = vec![root];
    let mut dirs_to_remove = Vec::new();
    while let Some(dir) = pending.pop() {
        for (child, kind) in ops.list(&dir).await? {
            if kind == RemoteNodeKind::Directory {
                // 递归前 lstat 复核：readdir 属性可能把链接报告为目录，
                // 链接只删除条目本身，不压入遍历队列。
                match ops.node_kind(&child).await? {
                    RemoteNodeKind::Directory => pending.push(child),
                    _ => ops.remove_file(&child).await?,
                }
            } else {
                ops.remove_file(&child).await?;
            }
        }
        // 先序收集：子目录必然在父目录之后入列，逆序删除即先内容后目录。
        dirs_to_remove.push(dir);
    }
    for dir in dirs_to_remove.iter().rev() {
        ops.remove_dir(dir).await?;
    }
    Ok(())
}

/// 权限位上限（含 setuid/setgid/sticky 位）。
const MAX_PERMISSION_MODE: u32 = 0o7777;

/// `SETSTAT` 属性：只携带 `permissions`，其余字段保持 `None`。
///
/// 序列化时 russh-sftp 只声明已设置字段的标志位，因此不会写入
/// size/mtime/uid/gid，避免把远端文件大小截断或清空时间戳。
fn permission_attributes(mode: u32) -> SftpMetadata {
    FileAttributes {
        permissions: Some(mode),
        ..FileAttributes::default()
    }
}

/// 校验 chmod 权限位：只允许 0..=0o7777；越界拒绝（不静默截断）。
fn validate_permission_mode(mode: u32) -> Result<(), SshError> {
    if mode > MAX_PERMISSION_MODE {
        return Err(SshError::Io(std::io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "invalid permission mode 0o{mode:o}: only permission bits \
                 0..=0o{MAX_PERMISSION_MODE:o} are accepted"
            ),
        )));
    }
    Ok(())
}

/// 注入式权限修改（生产实现为 [`SftpSession`]，单元测试注入假远端）。
type PermissionOpFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

trait PermissionOps {
    /// 读取路径自身元数据（lstat，不跟随链接）。
    fn symlink_metadata<'a>(
        &'a self,
        path: &'a str,
    ) -> PermissionOpFuture<'a, Result<FileAttributes, SshError>>;
    /// 以只含 permissions 的属性写入远端路径（服务器拒绝原样上抛）。
    fn set_permissions<'a>(
        &'a self,
        path: &'a str,
        mode: u32,
    ) -> PermissionOpFuture<'a, Result<(), SshError>>;
}

impl PermissionOps for SftpSession {
    fn symlink_metadata<'a>(
        &'a self,
        path: &'a str,
    ) -> PermissionOpFuture<'a, Result<FileAttributes, SshError>> {
        Box::pin(async move { Ok(self.inner.symlink_metadata(path).await?) })
    }

    fn set_permissions<'a>(
        &'a self,
        path: &'a str,
        mode: u32,
    ) -> PermissionOpFuture<'a, Result<(), SshError>> {
        Box::pin(async move {
            self.inner
                .set_metadata(path, permission_attributes(mode))
                .await?;
            Ok(())
        })
    }
}

/// 校验后执行 chmod（非法值不发起任何请求；链接不跟随）。
async fn chmod_with<O: PermissionOps + ?Sized>(
    ops: &O,
    path: &str,
    mode: u32,
) -> Result<(), SshError> {
    validate_permission_mode(mode)?;
    // SETSTAT 在多数服务器上会跟随符号链接：必须先 lstat 拒绝链接，
    // 保证权限只作用于条目本身，不写穿到链接目标。
    let metadata = ops.symlink_metadata(path).await?;
    if metadata.file_type().is_symlink() {
        return Err(SshError::Io(std::io::Error::new(
            ErrorKind::PermissionDenied,
            format!("refusing to change permissions of a symbolic link (not followed): {path}"),
        )));
    }
    ops.set_permissions(path, mode).await
}

/// 重命名目标类型（lstat 语义：链接按链接条目处理，不跟随目标）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RenameTargetKind {
    /// 真实目录：覆盖时拒绝（不递归删除）。
    Directory,
    /// 普通文件：安全替换。
    File,
    /// 符号链接（含链接目录）：只替换链接条目本身，不写穿目标。
    Symlink,
}

/// 注入式重命名操作（生产实现为 [`SftpSession`]，单元测试注入假远端）。
type RenameOpFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

trait RenameOps {
    /// 查询目标类型；不存在返回 `None`。
    fn target_kind<'a>(
        &'a self,
        path: &'a str,
    ) -> RenameOpFuture<'a, Result<Option<RenameTargetKind>, SshError>>;
    /// 严格 rename（目标存在时由服务器拒绝）。
    fn rename_path<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
    ) -> RenameOpFuture<'a, Result<(), SshError>>;
    /// 删除文件（备份清理）。
    fn remove_path<'a>(&'a self, path: &'a str) -> RenameOpFuture<'a, Result<(), SshError>>;
}

impl RenameOps for SftpSession {
    fn target_kind<'a>(
        &'a self,
        path: &'a str,
    ) -> RenameOpFuture<'a, Result<Option<RenameTargetKind>, SshError>> {
        Box::pin(async move {
            Ok(self.stat(path).await?.map(|entry| {
                if entry.is_symlink {
                    RenameTargetKind::Symlink
                } else if entry.is_dir {
                    RenameTargetKind::Directory
                } else {
                    RenameTargetKind::File
                }
            }))
        })
    }

    fn rename_path<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
    ) -> RenameOpFuture<'a, Result<(), SshError>> {
        Box::pin(async move { SftpSession::rename(self, from, to).await })
    }

    fn remove_path<'a>(&'a self, path: &'a str) -> RenameOpFuture<'a, Result<(), SshError>> {
        Box::pin(async move { self.remove_file(Path::new(path)).await })
    }
}

/// 三阶段安全覆盖重命名（见 [`SftpSession::rename_overwrite`]）。
///
/// 目标不存在：直接严格 rename。目标为目录：拒绝（不递归删除）。目标为
/// 文件：源→临时（uuid 命名，与目标同目录）、重新确认目标、目标→备份、
/// 校验备份类型、临时→目标；任一步失败逆序回滚已完成的移动。回滚失败时
/// 把原始错误与残留路径/类型汇总到返回错误；成功后的备份清理失败只记
/// `warn`，不改变成功结果。
async fn rename_overwrite_with<O: RenameOps + ?Sized>(
    ops: &O,
    from: &str,
    to: &str,
) -> Result<(), SshError> {
    let token = uuid::Uuid::new_v4().to_string();
    rename_overwrite_with_token(ops, from, to, &token).await
}

/// 临时名后缀（回滚残留审计按该后缀区分残留类型）。
const RENAME_TEMP_SUFFIX: &str = ".rename-tmp";
/// 备份名后缀。
const RENAME_BACKUP_SUFFIX: &str = ".rename-bak";

/// 目标为目录的明确拒绝错误（初始检查与并发变化复核共用）。
fn directory_target_error(to: &str) -> SshError {
    SshError::Io(std::io::Error::new(
        ErrorKind::AlreadyExists,
        format!(
            "refusing to overwrite directory target \"{to}\": \
             remove it first or choose another name"
        ),
    ))
}

/// 回滚失败残留：路径、类型后缀、被清空的路径（源/目标）与回滚错误。
struct RollbackResidual {
    path: String,
    suffix: &'static str,
    vacated: String,
    held: &'static str,
    error: String,
}

/// 把回滚残留汇总进返回错误：原始错误在前，逐条列出残留路径与类型。
/// 无残留时原样返回原始错误（不把已成功回滚的错误误报为残留）。
fn residual_error(original: SshError, residuals: Vec<RollbackResidual>) -> SshError {
    if residuals.is_empty() {
        return original;
    }
    let mut detail = format!("{original}; rollback incomplete");
    for residual in residuals {
        detail.push_str(&format!(
            "; {} \"{}\" may be empty, content remains at \"{}\" ({}, rollback error: {})",
            residual.held,
            residual.vacated,
            residual.path,
            residual.suffix,
            residual.error
        ));
    }
    SshError::Io(std::io::Error::other(detail))
}

/// 回滚单步移动；失败返回残留信息供调用方汇总（同时记 warn）。
async fn rollback<O: RenameOps + ?Sized>(
    ops: &O,
    from: &str,
    to: &str,
    residual_path: &str,
    residual_suffix: &'static str,
    vacated: &str,
    held: &'static str,
) -> Option<RollbackResidual> {
    match ops.rename_path(from, to).await {
        Ok(()) => None,
        Err(error) => {
            log::warn!("rename overwrite rollback {from} -> {to} failed: {error}");
            Some(RollbackResidual {
                path: residual_path.to_owned(),
                suffix: residual_suffix,
                vacated: vacated.to_owned(),
                held,
                error: error.to_string(),
            })
        }
    }
}

/// 回滚源：临时名 → 源路径；失败时源路径为空、内容残留在临时名。
async fn rollback_source<O: RenameOps + ?Sized>(
    ops: &O,
    temp: &str,
    from: &str,
) -> Option<RollbackResidual> {
    rollback(ops, temp, from, temp, RENAME_TEMP_SUFFIX, from, "source").await
}

/// 回滚目标：备份名 → 目标路径；失败时目标路径为空、内容残留在备份名。
async fn rollback_target<O: RenameOps + ?Sized>(
    ops: &O,
    backup: &str,
    to: &str,
) -> Option<RollbackResidual> {
    rollback(
        ops,
        backup,
        to,
        backup,
        RENAME_BACKUP_SUFFIX,
        to,
        "target",
    )
    .await
}

/// 固定 token 版本（单元测试注入临时/备份名冲突；生产只经 [`rename_overwrite_with`]）。
async fn rename_overwrite_with_token<O: RenameOps + ?Sized>(
    ops: &O,
    from: &str,
    to: &str,
    token: &str,
) -> Result<(), SshError> {
    let Some(target_kind) = ops.target_kind(to).await? else {
        return ops.rename_path(from, to).await;
    };
    // 只有真实目录拒绝；链接（含链接目录）按链接条目替换，不写穿目标。
    if target_kind == RenameTargetKind::Directory {
        return Err(directory_target_error(to));
    }

    let temp = format!("{to}.tktermial-{token}{RENAME_TEMP_SUFFIX}");
    let backup = format!("{to}.tktermial-{token}{RENAME_BACKUP_SUFFIX}");

    // 1. 源 → 临时：此后源路径为空，但内容仍完整可用。
    ops.rename_path(from, &temp).await?;

    // 1b. 重新确认目标：期间可能被删除或替换为目录。
    match ops.target_kind(to).await {
        Ok(None) => {
            // 目标已消失：直接提交临时→目标（无备份阶段）。
            if let Err(error) = ops.rename_path(&temp, to).await {
                let residuals = rollback_source(ops, &temp, from).await.into_iter().collect();
                return Err(residual_error(error, residuals));
            }
            return Ok(());
        }
        Ok(Some(RenameTargetKind::Directory)) => {
            let residuals = rollback_source(ops, &temp, from).await.into_iter().collect();
            return Err(residual_error(directory_target_error(to), residuals));
        }
        Ok(Some(RenameTargetKind::File | RenameTargetKind::Symlink)) => {}
        Err(error) => {
            let residuals = rollback_source(ops, &temp, from).await.into_iter().collect();
            return Err(residual_error(error, residuals));
        }
    }

    // 2. 目标 → 备份：失败时把源移回原位。
    if let Err(error) = ops.rename_path(to, &backup).await {
        let residuals = rollback_source(ops, &temp, from).await.into_iter().collect();
        return Err(residual_error(error, residuals));
    }

    // 2b. 校验备份类型：目标可能在复核后、移动前被替换为目录。若备份为
    // 目录，必须恢复备份→目标、临时→源，不得把目录静默移走或删除；链接
    // 备份按链接条目处理（后续只删除链接本身）。
    match ops.target_kind(&backup).await {
        Ok(Some(RenameTargetKind::File | RenameTargetKind::Symlink)) => {}
        Ok(Some(RenameTargetKind::Directory)) => {
            let mut residuals = Vec::new();
            if let Some(residual) = rollback_target(ops, &backup, to).await {
                residuals.push(residual);
            }
            if let Some(residual) = rollback_source(ops, &temp, from).await {
                residuals.push(residual);
            }
            return Err(residual_error(directory_target_error(to), residuals));
        }
        Ok(None) => {
            // 备份消失：不再提交（目标内容去向不明），尽力恢复源并报错。
            let residuals = rollback_source(ops, &temp, from).await.into_iter().collect();
            return Err(residual_error(
                SshError::Io(std::io::Error::new(
                    ErrorKind::NotFound,
                    format!("rename backup \"{backup}\" disappeared during overwrite"),
                )),
                residuals,
            ));
        }
        Err(error) => {
            let mut residuals = Vec::new();
            if let Some(residual) = rollback_target(ops, &backup, to).await {
                residuals.push(residual);
            }
            if let Some(residual) = rollback_source(ops, &temp, from).await {
                residuals.push(residual);
            }
            return Err(residual_error(error, residuals));
        }
    }

    // 3. 临时 → 目标：失败时逆序恢复目标与源。
    if let Err(error) = ops.rename_path(&temp, to).await {
        let mut residuals = Vec::new();
        if let Some(residual) = rollback_target(ops, &backup, to).await {
            residuals.push(residual);
        }
        if let Some(residual) = rollback_source(ops, &temp, from).await {
            residuals.push(residual);
        }
        return Err(residual_error(error, residuals));
    }
    // 成功：删除备份。清理失败只影响遗留文件，不谎报重命名失败。
    if let Err(error) = ops.remove_path(&backup).await {
        log::warn!("rename overwrite backup cleanup failed for {backup}: {error}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::DeleteOpFuture;
    use super::RemoteEntry;
    use super::RemoteNodeKind;
    use super::RenameTargetKind;
    use super::RecursiveDeleteOps;
    use super::SshError;
    use super::chmod_with;
    use super::entry_name;
    use super::normalize_remote_dir_path;
    use super::permission_attributes;
    use super::remote_entry_from_attributes;
    use super::remote_path;
    use super::remove_dir_recursive_with;
    use super::rename_overwrite_with;
    use super::rename_overwrite_with_token;
    use super::sort_entries;
    use super::validate_offset_within_source;
    use super::validate_part_length;
    use super::validate_permission_mode;
    use super::PermissionOpFuture;
    use super::PermissionOps;
    use super::RenameOpFuture;
    use super::RenameOps;
    use russh_sftp::protocol::{FileAttributes, FileMode};
    use std::collections::{HashMap, HashSet};
    use std::io::ErrorKind;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    /// 构造一条排序用条目（路径与大小不参与排序）。
    fn entry(name: &str, is_dir: bool) -> RemoteEntry {
        RemoteEntry {
            name: name.to_owned(),
            path: format!("/dir/{name}"),
            is_dir,
            size: 0,
            mtime: None,
            mode: None,
            is_symlink: false,
            uid: None,
            gid: None,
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

    // —— F5 Task 4：权限 / 属主 / symlink 映射与 chmod ——

    /// 类型位在 mode 中保留（含 `0o100000`），同时映射权限位与属主。
    #[test]
    fn remote_entry_maps_mode_owner_and_file_type() {
        let attributes = FileAttributes {
            size: Some(12),
            mtime: Some(1_700_000_000),
            permissions: Some(0o100644),
            uid: Some(1000),
            gid: Some(100),
            ..FileAttributes::default()
        };
        let entry = remote_entry_from_attributes(
            String::from("a.txt"),
            String::from("/a.txt"),
            &attributes,
        );
        assert_eq!(entry.mode, Some(0o100644), "mode keeps type bits");
        assert_eq!(entry.uid, Some(1000));
        assert_eq!(entry.gid, Some(100));
        assert!(!entry.is_symlink);
        assert!(!entry.is_dir);
        assert_eq!(entry.size, 12);
        assert_eq!(entry.mtime, Some(1_700_000_000));
    }

    /// 链接类型位的条目标记 is_symlink 且不是目录（不跟随链接目标）。
    #[test]
    fn remote_entry_marks_symlink_without_following() {
        let attributes = FileAttributes {
            permissions: Some(FileMode::LNK.bits() | 0o777),
            ..FileAttributes::default()
        };
        let entry = remote_entry_from_attributes(
            String::from("link"),
            String::from("/link"),
            &attributes,
        );
        assert!(entry.is_symlink, "symlink type bit is mapped");
        assert!(!entry.is_dir, "symlink directory is not browsable");
    }

    /// 目录类型位的条目是目录且不是链接（目录树/递归正常进入）。
    #[test]
    fn remote_entry_marks_directory() {
        let attributes = FileAttributes {
            permissions: Some(FileMode::DIR.bits() | 0o755),
            ..FileAttributes::default()
        };
        let entry = remote_entry_from_attributes(
            String::from("docs"),
            String::from("/docs"),
            &attributes,
        );
        assert!(entry.is_dir);
        assert!(!entry.is_symlink);
        assert_eq!(entry.mode, Some(0o40755));
    }

    /// 旧服务器/夹具未提供属性：mode/uid/gid 为 None，链接标记 false。
    #[test]
    fn remote_entry_tolerates_missing_attributes() {
        let entry = remote_entry_from_attributes(
            String::from("x"),
            String::from("/x"),
            &FileAttributes::default(),
        );
        assert_eq!(entry.mode, None);
        assert_eq!(entry.uid, None);
        assert_eq!(entry.gid, None);
        assert!(!entry.is_symlink);
        assert!(!entry.is_dir);
        assert_eq!(entry.size, 0);
        assert_eq!(entry.mtime, None);
    }

    /// chmod 边界：0 与 0o7777 合法；更大值在发起请求前拒绝。
    #[test]
    fn permission_mode_accepts_zero_through_07777() {
        for mode in [0u32, 0o600, 0o644, 0o755, 0o4755, 0o2775, 0o1777, 0o7777] {
            assert!(
                validate_permission_mode(mode).is_ok(),
                "mode 0o{mode:o} must be accepted"
            );
        }
        for mode in [0o10000u32, 0o100000, u32::MAX] {
            let error = validate_permission_mode(mode)
                .expect_err("mode above permission bits must be rejected");
            match error {
                SshError::Io(io) => {
                    assert_eq!(io.kind(), ErrorKind::InvalidInput);
                    assert!(
                        io.to_string().contains("permission bits"),
                        "error must state the accepted range: {io}"
                    );
                }
                other => panic!("invalid mode must yield Io(InvalidInput), got {other:?}"),
            }
        }
    }

    /// SETSTAT 只带 permissions：size/mtime/uid/gid 全为 None（不清空远端属性）。
    #[test]
    fn permission_attributes_carry_only_permissions() {
        let attributes = permission_attributes(0o640);
        assert_eq!(attributes.permissions, Some(0o640));
        assert!(attributes.size.is_none(), "size must not be cleared");
        assert!(attributes.mtime.is_none(), "mtime must not be cleared");
        assert!(attributes.atime.is_none(), "atime must not be cleared");
        assert!(attributes.uid.is_none(), "uid must not be changed");
        assert!(attributes.gid.is_none(), "gid must not be changed");
        assert!(attributes.user.is_none());
        assert!(attributes.group.is_none());
    }

    #[derive(Default)]
    struct FakePermissionState {
        calls: Vec<(String, u32)>,
        fail_permission_denied: bool,
        /// 目标为符号链接（实现须先 lstat 并拒绝，不得调用 set_permissions）。
        symlink: bool,
    }

    /// 假远端：记录 set_permissions 调用，可注入服务器拒绝/符号链接。
    #[derive(Default)]
    struct FakePermissionRemote(Mutex<FakePermissionState>);

    impl FakePermissionRemote {
        fn failing() -> Self {
            Self(Mutex::new(FakePermissionState {
                fail_permission_denied: true,
                ..FakePermissionState::default()
            }))
        }

        fn symlink() -> Self {
            Self(Mutex::new(FakePermissionState {
                symlink: true,
                ..FakePermissionState::default()
            }))
        }

        fn calls(&self) -> Vec<(String, u32)> {
            self.0.lock().expect("fake state poisoned").calls.clone()
        }
    }

    impl PermissionOps for FakePermissionRemote {
        fn symlink_metadata<'a>(
            &'a self,
            _path: &'a str,
        ) -> PermissionOpFuture<'a, Result<FileAttributes, SshError>> {
            Box::pin(async move {
                let state = self.0.lock().expect("fake state poisoned");
                let permissions = if state.symlink {
                    FileMode::LNK.bits() | 0o777
                } else {
                    FileMode::REG.bits() | 0o644
                };
                Ok(FileAttributes {
                    permissions: Some(permissions),
                    ..FileAttributes::default()
                })
            })
        }

        fn set_permissions<'a>(
            &'a self,
            path: &'a str,
            mode: u32,
        ) -> PermissionOpFuture<'a, Result<(), SshError>> {
            let path = path.to_owned();
            Box::pin(async move {
                let mut state = self.0.lock().expect("fake state poisoned");
                state.calls.push((path, mode));
                if state.fail_permission_denied {
                    return Err(SshError::Io(std::io::Error::new(
                        ErrorKind::PermissionDenied,
                        "server rejected chmod",
                    )));
                }
                Ok(())
            })
        }
    }

    /// 非法 mode 不产生任何远端请求（拒绝而非静默截断）。
    #[tokio::test]
    async fn chmod_rejects_invalid_mode_before_server_call() {
        let fake = FakePermissionRemote::default();
        let error = chmod_with(&fake, "/a.txt", 0o10000)
            .await
            .expect_err("invalid mode must not reach the server");
        match error {
            SshError::Io(io) => assert_eq!(io.kind(), ErrorKind::InvalidInput),
            other => panic!("invalid mode must yield Io(InvalidInput), got {other:?}"),
        }
        assert!(fake.calls().is_empty(), "no server call for invalid mode");
    }

    /// 符号链接目标：先 lstat 拒绝，不得对链接目标发起 SETSTAT。
    #[tokio::test]
    async fn chmod_rejects_symlink_without_set_permissions() {
        let fake = FakePermissionRemote::symlink();
        let error = chmod_with(&fake, "/link", 0o755)
            .await
            .expect_err("symlink chmod must be rejected");
        match error {
            SshError::Io(io) => {
                assert_eq!(io.kind(), ErrorKind::PermissionDenied);
                assert!(
                    io.to_string().contains("symbolic link"),
                    "error must state the link rejection: {io}"
                );
            }
            other => panic!("symlink chmod must yield Io(PermissionDenied), got {other:?}"),
        }
        assert!(
            fake.calls().is_empty(),
            "no set_metadata/set_permissions call for a symlink"
        );
    }

    /// 合法 mode 原样转发（含 0 与 special bits）。
    #[tokio::test]
    async fn chmod_forwards_path_and_mode() {
        let fake = FakePermissionRemote::default();
        chmod_with(&fake, "/a.txt", 0)
            .await
            .expect("mode 0 is valid");
        chmod_with(&fake, "/dir", 0o7777)
            .await
            .expect("mode 0o7777 is valid");
        assert_eq!(
            fake.calls(),
            vec![
                (String::from("/a.txt"), 0),
                (String::from("/dir"), 0o7777)
            ]
        );
    }

    /// 服务器拒绝原样上抛（PermissionDenied），不静默成功。
    #[tokio::test]
    async fn chmod_propagates_server_rejection() {
        let fake = FakePermissionRemote::failing();
        let error = chmod_with(&fake, "/a.txt", 0o755)
            .await
            .expect_err("server rejection must be propagated");
        match error {
            SshError::Io(io) => {
                assert_eq!(io.kind(), ErrorKind::PermissionDenied);
                assert!(io.to_string().contains("server rejected chmod"));
            }
            other => panic!("server rejection must yield Io(PermissionDenied), got {other:?}"),
        }
        assert_eq!(fake.calls(), vec![(String::from("/a.txt"), 0o755)]);
    }

    // —— 递归删除：根链接/子链接（注入式假远端） ——

    #[derive(Default)]
    struct FakeDeleteState {
        /// 路径 → (lstat 类型, 直接子项)。
        nodes: HashMap<String, (RemoteNodeKind, Vec<String>)>,
        /// readdir 报告类型覆盖（模拟服务器把链接报告为目录）。
        list_overrides: HashMap<String, RemoteNodeKind>,
        listed: Vec<String>,
        removed_files: Vec<String>,
        removed_dirs: Vec<String>,
    }

    struct FakeDeleteRemote(Mutex<FakeDeleteState>);

    impl FakeDeleteRemote {
        fn new() -> Self {
            Self(Mutex::new(FakeDeleteState::default()))
        }

        fn with_node(self, path: &str, kind: RemoteNodeKind, children: &[&str]) -> Self {
            self.0.lock().expect("fake state poisoned").nodes.insert(
                path.to_owned(),
                (kind, children.iter().map(|c| (*c).to_owned()).collect()),
            );
            self
        }

        fn list_as(self, path: &str, kind: RemoteNodeKind) -> Self {
            self.0
                .lock()
                .expect("fake state poisoned")
                .list_overrides
                .insert(path.to_owned(), kind);
            self
        }

        fn listed(&self) -> Vec<String> {
            self.0.lock().expect("fake state poisoned").listed.clone()
        }

        fn removed_files(&self) -> Vec<String> {
            self.0
                .lock()
                .expect("fake state poisoned")
                .removed_files
                .clone()
        }

        fn removed_dirs(&self) -> Vec<String> {
            self.0.lock().expect("fake state poisoned").removed_dirs.clone()
        }
    }

    impl RecursiveDeleteOps for FakeDeleteRemote {
        fn node_kind<'a>(
            &'a self,
            path: &'a str,
        ) -> DeleteOpFuture<'a, Result<RemoteNodeKind, SshError>> {
            let path = path.to_owned();
            Box::pin(async move {
                let state = self.0.lock().expect("fake state poisoned");
                state
                    .nodes
                    .get(&path)
                    .map(|(kind, _)| *kind)
                    .ok_or_else(|| {
                        SshError::Io(std::io::Error::new(
                            ErrorKind::NotFound,
                            format!("fake remote has no path: {path}"),
                        ))
                    })
            })
        }

        fn list<'a>(
            &'a self,
            dir: &'a str,
        ) -> DeleteOpFuture<'a, Result<Vec<(String, RemoteNodeKind)>, SshError>> {
            let dir = dir.to_owned();
            Box::pin(async move {
                let mut state = self.0.lock().expect("fake state poisoned");
                state.listed.push(dir.clone());
                let Some((_, children)) = state.nodes.get(&dir).cloned() else {
                    return Err(SshError::Io(std::io::Error::new(
                        ErrorKind::NotFound,
                        format!("fake remote has no directory: {dir}"),
                    )));
                };
                Ok(children
                    .into_iter()
                    .map(|child| {
                        let kind = state
                            .list_overrides
                            .get(&child)
                            .copied()
                            .or_else(|| state.nodes.get(&child).map(|(kind, _)| *kind))
                            .unwrap_or(RemoteNodeKind::Other);
                        (child, kind)
                    })
                    .collect())
            })
        }

        fn remove_file<'a>(
            &'a self,
            path: &'a str,
        ) -> DeleteOpFuture<'a, Result<(), SshError>> {
            let path = path.to_owned();
            Box::pin(async move {
                let mut state = self.0.lock().expect("fake state poisoned");
                state.removed_files.push(path.clone());
                state.nodes.remove(&path);
                Ok(())
            })
        }

        fn remove_dir<'a>(&'a self, path: &'a str) -> DeleteOpFuture<'a, Result<(), SshError>> {
            let path = path.to_owned();
            Box::pin(async move {
                let mut state = self.0.lock().expect("fake state poisoned");
                state.removed_dirs.push(path.clone());
                state.nodes.remove(&path);
                Ok(())
            })
        }
    }

    /// 递归删除根为链接：拒绝且不读取/删除任何条目（不跟随链接目标）。
    #[tokio::test]
    async fn remove_dir_recursive_rejects_symlink_root() {
        let fake = FakeDeleteRemote::new()
            .with_node("/link", RemoteNodeKind::Symlink, &[]);
        let error = remove_dir_recursive_with(&fake, "/link")
            .await
            .expect_err("symlink root must be rejected");
        match error {
            SshError::Io(io) => {
                assert_eq!(io.kind(), ErrorKind::InvalidInput);
                assert!(io.to_string().contains("symbolic link"), "explicit: {io}");
            }
            other => panic!("symlink root must yield Io(InvalidInput), got {other:?}"),
        }
        assert!(fake.listed().is_empty(), "link root is never listed");
        assert!(fake.removed_files().is_empty());
        assert!(fake.removed_dirs().is_empty());
    }

    /// 根不是目录：拒绝（不把 read_dir 失败当作空目录成功）。
    #[tokio::test]
    async fn remove_dir_recursive_rejects_non_directory_root() {
        let fake = FakeDeleteRemote::new()
            .with_node("/a.txt", RemoteNodeKind::File, &[]);
        let error = remove_dir_recursive_with(&fake, "/a.txt")
            .await
            .expect_err("file root must be rejected");
        match error {
            SshError::Io(io) => assert_eq!(io.kind(), ErrorKind::NotADirectory),
            other => panic!("file root must yield Io(NotADirectory), got {other:?}"),
        }
        assert!(fake.listed().is_empty());
        assert!(fake.removed_files().is_empty());
    }

    /// 子链接只删除链接本身、不进入遍历；子目录先内容后目录；尾斜杠归一。
    #[tokio::test]
    async fn remove_dir_recursive_deletes_links_as_entries_without_traversal() {
        let fake = FakeDeleteRemote::new()
            .with_node(
                "/dir",
                RemoteNodeKind::Directory,
                &["/dir/file", "/dir/link", "/dir/sub"],
            )
            .with_node("/dir/file", RemoteNodeKind::File, &[])
            .with_node("/dir/link", RemoteNodeKind::Symlink, &[])
            .with_node("/dir/sub", RemoteNodeKind::Directory, &["/dir/sub/inner"])
            .with_node("/dir/sub/inner", RemoteNodeKind::File, &[]);

        remove_dir_recursive_with(&fake, "/dir/")
            .await
            .expect("directory with links is removed");

        assert_eq!(
            fake.listed(),
            vec![String::from("/dir"), String::from("/dir/sub")],
            "link path must never be listed as a directory"
        );
        assert_eq!(
            fake.removed_files(),
            vec![
                String::from("/dir/file"),
                String::from("/dir/link"),
                String::from("/dir/sub/inner")
            ]
        );
        assert_eq!(
            fake.removed_dirs(),
            vec![String::from("/dir/sub"), String::from("/dir")],
            "child directories removed before their parent"
        );
    }

    /// readdir 把链接报告为目录：递归前 lstat 复核，链接按文件删除、不遍历。
    #[tokio::test]
    async fn remove_dir_recursive_rechecks_child_kind_before_traversal() {
        let fake = FakeDeleteRemote::new()
            .with_node("/dir", RemoteNodeKind::Directory, &["/dir/race"])
            .with_node("/dir/race", RemoteNodeKind::Symlink, &[])
            .list_as("/dir/race", RemoteNodeKind::Directory);

        remove_dir_recursive_with(&fake, "/dir")
            .await
            .expect("readdir link is removed as an entry");

        assert_eq!(
            fake.listed(),
            vec![String::from("/dir")],
            "link must not be listed/traversed as a directory"
        );
        assert_eq!(fake.removed_files(), vec![String::from("/dir/race")]);
    }

    #[test]
    fn normalize_remote_dir_path_handles_trailing_slashes() {
        assert_eq!(normalize_remote_dir_path("/").expect("root"), "/");
        assert_eq!(normalize_remote_dir_path("///").expect("root"), "/");
        assert_eq!(normalize_remote_dir_path("/dir/").expect("dir"), "/dir");
        assert_eq!(normalize_remote_dir_path("/dir///").expect("dir"), "/dir");
        assert_eq!(normalize_remote_dir_path("dir").expect("relative"), "dir");
        let error = normalize_remote_dir_path("").expect_err("empty rejected");
        match error {
            SshError::Io(io) => assert_eq!(io.kind(), ErrorKind::InvalidInput),
            other => panic!("empty path must yield Io(InvalidInput), got {other:?}"),
        }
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

    // —— 安全覆盖重命名（注入式假远端） ——

    #[derive(Default)]
    struct FakeRemoteState {
        /// 路径 → 是否目录。
        entries: HashMap<String, bool>,
        /// 标记为符号链接的路径（链接目录 entries 仍为 true，但类型按链接）。
        symlinks: HashSet<String>,
        renames: Vec<(String, String)>,
        removes: Vec<String>,
        /// 第 n 次 rename 调用注入失败（1 起，可多次）。
        fail_rename_calls: Vec<usize>,
        fail_remove: bool,
        /// 第 n 次 rename 成功后把指定路径替换成文件/目录（模拟并发变化）。
        replace_path_after_call: Option<(usize, String, bool)>,
        /// 第 n 次 rename 成功后删除指定路径（模拟目标消失）。
        remove_path_after_call: Option<(usize, String)>,
        /// 第 n 次 rename 成功后把该调用目标替换成文件/目录。
        replace_destination_after_call: Option<(usize, bool)>,
    }

    /// 假远端：记录 rename/remove 调用，可按序号注入失败或并发变化。
    struct FakeRemote(Mutex<FakeRemoteState>);

    impl FakeRemote {
        fn with_entries(entries: &[(&str, bool)]) -> Self {
            Self(Mutex::new(FakeRemoteState {
                entries: entries
                    .iter()
                    .map(|(path, is_dir)| ((*path).to_owned(), *is_dir))
                    .collect(),
                ..FakeRemoteState::default()
            }))
        }

        fn fail_rename_at(self, call: usize) -> Self {
            self.0
                .lock()
                .expect("fake state poisoned")
                .fail_rename_calls
                .push(call);
            self
        }

        fn replace_path_after(self, call: usize, path: &str, is_dir: bool) -> Self {
            self.0.lock().expect("fake state poisoned").replace_path_after_call =
                Some((call, path.to_owned(), is_dir));
            self
        }

        fn remove_path_after(self, call: usize, path: &str) -> Self {
            self.0.lock().expect("fake state poisoned").remove_path_after_call =
                Some((call, path.to_owned()));
            self
        }

        fn replace_destination_after(self, call: usize, is_dir: bool) -> Self {
            self.0
                .lock()
                .expect("fake state poisoned")
                .replace_destination_after_call = Some((call, is_dir));
            self
        }

        fn fail_remove(self) -> Self {
            self.0.lock().expect("fake state poisoned").fail_remove = true;
            self
        }

        /// 标记路径为符号链接（entries 的目录位仍保留：模拟链接目录）。
        fn mark_symlink(self, path: &str) -> Self {
            self.0
                .lock()
                .expect("fake state poisoned")
                .symlinks
                .insert(path.to_owned());
            self
        }

        fn is_symlink(&self, path: &str) -> bool {
            self.0
                .lock()
                .expect("fake state poisoned")
                .symlinks
                .contains(path)
        }

        fn renames(&self) -> Vec<(String, String)> {
            self.0.lock().expect("fake state poisoned").renames.clone()
        }

        fn removes(&self) -> Vec<String> {
            self.0.lock().expect("fake state poisoned").removes.clone()
        }

        fn contains(&self, path: &str) -> Option<bool> {
            self.0
                .lock()
                .expect("fake state poisoned")
                .entries
                .get(path)
                .copied()
        }
    }

    impl RenameOps for FakeRemote {
        fn target_kind<'a>(
            &'a self,
            path: &'a str,
        ) -> RenameOpFuture<'a, Result<Option<RenameTargetKind>, SshError>> {
            let path = path.to_owned();
            Box::pin(async move {
                let state = self.0.lock().expect("fake state poisoned");
                Ok(state.entries.get(&path).map(|is_dir| {
                    if state.symlinks.contains(&path) {
                        RenameTargetKind::Symlink
                    } else if *is_dir {
                        RenameTargetKind::Directory
                    } else {
                        RenameTargetKind::File
                    }
                }))
            })
        }

        fn rename_path<'a>(
            &'a self,
            from: &'a str,
            to: &'a str,
        ) -> RenameOpFuture<'a, Result<(), SshError>> {
            let from = from.to_owned();
            let to = to.to_owned();
            Box::pin(async move {
                let mut state = self.0.lock().expect("fake state poisoned");
                state.renames.push((from.clone(), to.clone()));
                let call = state.renames.len();
                let injected_failure = state.fail_rename_calls.contains(&call);
                let replace_path = state.replace_path_after_call.clone();
                let remove_path = state.remove_path_after_call.clone();
                let replace_destination = state.replace_destination_after_call;
                if injected_failure {
                    return Err(SshError::Connect("injected rename failure".into()));
                }
                // 模拟严格 rename：目标已存在即失败，不静默覆盖。
                if state.entries.contains_key(&to) {
                    return Err(SshError::Connect(format!(
                        "injected destination already exists: {to}"
                    )));
                }
                let Some(is_dir) = state.entries.remove(&from) else {
                    return Err(SshError::Io(std::io::Error::new(
                        ErrorKind::NotFound,
                        format!("fake remote has no path: {from}"),
                    )));
                };
                // 链接标记随 rename 移动（链接条目本身被移动，不跟随目标）。
                let was_symlink = state.symlinks.remove(&from);
                state.entries.insert(to.clone(), is_dir);
                state.symlinks.remove(&to);
                if was_symlink {
                    state.symlinks.insert(to.clone());
                }
                if let Some((when, path, is_dir)) = replace_path
                    && when == call
                {
                    state.symlinks.remove(&path);
                    state.entries.insert(path, is_dir);
                }
                if let Some((when, path)) = remove_path
                    && when == call
                {
                    state.entries.remove(&path);
                    state.symlinks.remove(&path);
                }
                if let Some((when, is_dir)) = replace_destination
                    && when == call
                {
                    state.entries.insert(to.clone(), is_dir);
                    state.symlinks.remove(&to);
                }
                Ok(())
            })
        }

        fn remove_path<'a>(&'a self, path: &'a str) -> RenameOpFuture<'a, Result<(), SshError>> {
            let path = path.to_owned();
            Box::pin(async move {
                let mut state = self.0.lock().expect("fake state poisoned");
                state.removes.push(path.clone());
                if state.fail_remove {
                    return Err(SshError::Connect("injected remove failure".into()));
                }
                state.entries.remove(&path);
                state.symlinks.remove(&path);
                Ok(())
            })
        }
    }

    /// 目标文件存在：源→临时、目标→备份、临时→目标；源消失、目标为新
    /// 内容、备份成功清理。
    #[tokio::test]
    async fn rename_overwrite_replaces_existing_file_and_removes_backup() {
        let fake = FakeRemote::with_entries(&[("/src", false), ("/dst", false)]);
        rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect("file target is replaced");

        let renames = fake.renames();
        assert_eq!(renames.len(), 3, "three-phase replacement: {renames:?}");
        let temp = renames[0].1.clone();
        let backup = renames[1].1.clone();
        assert_eq!(renames[0].0, "/src", "source moves to temp first");
        assert!(temp.starts_with("/dst.tktermial-"), "temp next to target: {temp}");
        assert!(temp.ends_with(".rename-tmp"), "temp name marker: {temp}");
        assert_eq!(renames[1].0, "/dst", "target moves to backup");
        assert!(backup.starts_with("/dst.tktermial-"), "backup next to target: {backup}");
        assert!(backup.ends_with(".rename-bak"), "backup name marker: {backup}");
        assert_eq!(renames[2], (temp.clone(), "/dst".to_owned()));

        assert_eq!(fake.contains("/src"), None, "source path must disappear");
        assert_eq!(fake.contains("/dst"), Some(false), "target holds the replacement");
        assert_eq!(fake.contains(&temp), None, "temp path must not remain");
        assert_eq!(fake.contains(&backup), None, "backup removed after success");
        assert_eq!(fake.removes(), vec![backup], "backup cleanup attempted once");
    }

    /// 目标目录：拒绝并给出明确错误；源/目标都不移动，不做递归删除。
    #[tokio::test]
    async fn rename_overwrite_rejects_directory_target_without_changes() {
        let fake = FakeRemote::with_entries(&[("/src", false), ("/dst", true)]);
        let error = rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect_err("directory target must be rejected");
        match error {
            SshError::Io(io) => {
                assert_eq!(io.kind(), ErrorKind::AlreadyExists, "directory collision kind");
                assert!(
                    io.to_string().contains("directory"),
                    "error must name the directory target: {io}"
                );
            }
            other => panic!("directory target must yield Io(AlreadyExists), got {other:?}"),
        }
        assert!(fake.renames().is_empty(), "no rename issued for directory target");
        assert!(fake.removes().is_empty(), "no recursive remove attempted");
        assert_eq!(fake.contains("/src"), Some(false), "source unchanged");
        assert_eq!(fake.contains("/dst"), Some(true), "target directory unchanged");
    }

    /// 目标不存在：普通严格 rename（一次调用，无备份/清理）。
    #[tokio::test]
    async fn rename_overwrite_uses_strict_rename_when_target_absent() {
        let fake = FakeRemote::with_entries(&[("/src", false)]);
        rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect("absent target uses strict rename");
        assert_eq!(
            fake.renames(),
            vec![("/src".to_owned(), "/dst".to_owned())],
            "single strict rename"
        );
        assert!(fake.removes().is_empty(), "no backup cleanup needed");
        assert_eq!(fake.contains("/src"), None);
        assert_eq!(fake.contains("/dst"), Some(false));
    }

    /// 源→临时成功、目标→备份失败：回滚源，目标保持原样。
    #[tokio::test]
    async fn rename_overwrite_rolls_back_source_when_target_move_fails() {
        let fake =
            FakeRemote::with_entries(&[("/src", false), ("/dst", false)]).fail_rename_at(2);
        rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect_err("second rename failure is propagated");

        let renames = fake.renames();
        assert_eq!(renames.len(), 3, "source→temp, target→backup(fail), temp→source");
        assert_eq!(renames[1].0, "/dst");
        assert_eq!(renames[2].1, "/src", "rollback returns source to its original path");
        assert_eq!(fake.contains("/src"), Some(false), "source restored");
        assert_eq!(fake.contains("/dst"), Some(false), "target untouched");
        assert!(fake.contains(&renames[0].1).is_none(), "temp cleaned by rollback");
        assert!(fake.contains(&renames[1].1).is_none(), "backup never created");
        assert!(fake.removes().is_empty(), "failed overwrite must not delete backup");
    }

    /// 临时→目标失败：逆序回滚目标（备份→目标）与源（临时→源）。
    #[tokio::test]
    async fn rename_overwrite_rolls_back_both_when_commit_fails() {
        let fake =
            FakeRemote::with_entries(&[("/src", false), ("/dst", false)]).fail_rename_at(3);
        rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect_err("third rename failure is propagated");

        let renames = fake.renames();
        assert_eq!(renames.len(), 5, "three phases plus two rollbacks: {renames:?}");
        let temp = renames[0].1.clone();
        let backup = renames[1].1.clone();
        assert_eq!(renames[3], (backup.clone(), "/dst".to_owned()), "backup restored to target");
        assert_eq!(renames[4], (temp.clone(), "/src".to_owned()), "temp restored to source");
        assert_eq!(fake.contains("/src"), Some(false), "source restored after failed commit");
        assert_eq!(fake.contains("/dst"), Some(false), "original target restored");
        assert!(fake.contains(&temp).is_none(), "temp cleaned by rollback");
        assert!(fake.contains(&backup).is_none(), "backup cleaned by rollback");
        assert!(fake.removes().is_empty(), "failed overwrite must not delete backup");
    }

    /// 成功后备份清理失败：不谎报整体失败。
    #[tokio::test]
    async fn rename_overwrite_tolerates_backup_cleanup_failure() {
        let fake =
            FakeRemote::with_entries(&[("/src", false), ("/dst", false)]).fail_remove();
        rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect("backup cleanup failure is only a warning");
        assert_eq!(fake.contains("/src"), None, "source replaced");
        assert_eq!(fake.contains("/dst"), Some(false), "target holds new content");
        assert_eq!(fake.removes().len(), 1, "cleanup was attempted");
    }

    /// 临时/备份名由 uuid 生成，且与既有路径不重复。
    #[tokio::test]
    async fn rename_overwrite_uses_uuid_temp_and_backup_names() {
        let fake = FakeRemote::with_entries(&[("/src", false), ("/dst", false)]);
        rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect("overwrite succeeds");
        let renames = fake.renames();
        let temp = &renames[0].1;
        let backup = &renames[1].1;
        assert_ne!(temp, backup, "temp and backup must be distinct");
        assert_ne!(*temp, "/dst", "temp must not reuse the target path");
        assert_ne!(*backup, "/dst", "backup must not reuse the target path");
        for (path, suffix) in [(temp, ".rename-tmp"), (backup, ".rename-bak")] {
            let token = path
                .strip_prefix("/dst.tktermial-")
                .and_then(|rest| rest.strip_suffix(suffix))
                .expect("temp/backup names carry the fixed prefix and suffix");
            uuid::Uuid::parse_str(token).expect("generated token is a uuid");
        }
    }

    /// 源不可移动（不存在/服务器拒绝）：错误原样上抛，目标保持原样。
    #[tokio::test]
    async fn rename_overwrite_propagates_source_rename_failure() {
        let fake = FakeRemote::with_entries(&[("/dst", false)]);
        let error = rename_overwrite_with(&fake, "/missing", "/dst")
            .await
            .expect_err("missing source must fail");
        match error {
            SshError::Io(io) => assert_eq!(io.kind(), ErrorKind::NotFound),
            other => panic!("missing source must yield Io(NotFound), got {other:?}"),
        }
        let renames = fake.renames();
        assert_eq!(renames.len(), 1, "fails on the first rename only");
        assert_eq!(renames[0].0, "/missing");
        assert_eq!(fake.contains("/dst"), Some(false), "target untouched");
        assert_eq!(fake.contains("/missing"), None);
    }

    // —— 评审轮次 1：回滚残留审计（I1） ——

    /// 第二阶段失败且回滚源失败：返回错误必须同时包含原始错误与残留的
    /// `.rename-tmp` 路径（源路径已空）。
    #[tokio::test]
    async fn rename_overwrite_reports_temp_residual_when_target_move_rollback_fails() {
        let fake = FakeRemote::with_entries(&[("/src", false), ("/dst", false)])
            .fail_rename_at(2)
            .fail_rename_at(3);
        let error = rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect_err("target move and rollback both fail");
        let text = error.to_string();
        assert!(
            text.contains("injected rename failure"),
            "original error must survive: {text}"
        );
        assert!(
            text.contains("rollback incomplete"),
            "rollback failure must be audited: {text}"
        );
        let renames = fake.renames();
        let temp = &renames[0].1;
        assert!(text.contains(temp), "residual temp path missing: {text}");
        assert!(text.contains(".rename-tmp"), "residual type missing: {text}");
        assert_eq!(fake.contains("/src"), None, "source path remains empty");
        assert_eq!(
            fake.contains(temp),
            Some(false),
            "source content remains at the reported temp path"
        );
        assert_eq!(fake.contains("/dst"), Some(false), "target unchanged");
        assert!(fake.removes().is_empty(), "no backup cleanup on failure");
    }

    /// 第三阶段失败且备份回目标、临时回源两次回滚都失败：错误必须汇总
    /// `.rename-bak` 与 `.rename-tmp` 两个残留路径。
    #[tokio::test]
    async fn rename_overwrite_reports_both_residuals_when_commit_rollback_fails() {
        let fake = FakeRemote::with_entries(&[("/src", false), ("/dst", false)])
            .fail_rename_at(3)
            .fail_rename_at(4)
            .fail_rename_at(5);
        let error = rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect_err("commit and both rollbacks fail");
        let text = error.to_string();
        let renames = fake.renames();
        let temp = &renames[0].1;
        let backup = &renames[1].1;
        assert!(
            text.contains("injected rename failure"),
            "original error must survive: {text}"
        );
        assert!(text.contains("rollback incomplete"), "audited: {text}");
        assert!(text.contains(temp), "temp residual path missing: {text}");
        assert!(text.contains(backup), "backup residual path missing: {text}");
        assert!(text.contains(".rename-tmp"), "temp type missing: {text}");
        assert!(text.contains(".rename-bak"), "backup type missing: {text}");
        assert_eq!(fake.contains("/src"), None, "source path remains empty");
        assert_eq!(fake.contains("/dst"), None, "target path remains empty");
        assert_eq!(fake.contains(temp), Some(false), "source content at temp");
        assert_eq!(fake.contains(backup), Some(false), "target content at backup");
        assert!(fake.removes().is_empty(), "no backup cleanup on failure");
    }

    /// 回滚全部成功：返回原始错误，不附加残留审计（避免把可恢复错误
    /// 误报为残留）。
    #[tokio::test]
    async fn rename_overwrite_rollback_success_returns_original_error_without_residuals() {
        let fake =
            FakeRemote::with_entries(&[("/src", false), ("/dst", false)]).fail_rename_at(2);
        let error = rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect_err("target move failure is propagated");
        let text = error.to_string();
        let renames = fake.renames();
        let temp = &renames[0].1;
        assert!(text.contains("injected rename failure"), "original: {text}");
        assert!(
            !text.contains("rollback incomplete"),
            "successful rollback must not be reported as residual: {text}"
        );
        assert!(
            !text.contains(temp),
            "rolled-back temp path must not appear in the error: {text}"
        );
        assert_eq!(fake.contains("/src"), Some(false), "source restored");
        assert_eq!(fake.contains("/dst"), Some(false), "target unchanged");
    }

    // —— 评审轮次 1：目标并发变为目录（I2）与边界用例（M3） ——

    /// S1 后目标消失：直接提交临时→目标，整体成功。
    #[tokio::test]
    async fn rename_overwrite_target_disappears_after_source_move_commits_temp() {
        let fake = FakeRemote::with_entries(&[("/src", false), ("/dst", false)])
            .remove_path_after(1, "/dst");
        rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect("target disappeared after source move: commit temp directly");
        let renames = fake.renames();
        assert_eq!(renames.len(), 2, "no backup phase after target disappeared");
        assert_eq!(renames[0].0, "/src");
        assert!(renames[0].1.ends_with(".rename-tmp"));
        assert_eq!(renames[1].0, renames[0].1);
        assert_eq!(renames[1].1, "/dst");
        assert_eq!(fake.contains("/src"), None);
        assert_eq!(fake.contains("/dst"), Some(false));
        assert!(fake.removes().is_empty(), "no backup to clean");
    }

    /// S1 后目标被替换为目录：拒绝、回滚临时→源，目录与源都保留。
    #[tokio::test]
    async fn rename_overwrite_aborts_when_target_becomes_directory_after_source_move() {
        let fake = FakeRemote::with_entries(&[("/src", false), ("/dst", false)])
            .replace_path_after(1, "/dst", true);
        let error = rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect_err("directory appearing after source move must abort");
        match error {
            SshError::Io(io) => {
                assert_eq!(io.kind(), ErrorKind::AlreadyExists);
                assert!(
                    io.to_string().contains("directory"),
                    "explicit directory rejection: {io}"
                );
            }
            other => panic!("directory race must yield Io(AlreadyExists), got {other:?}"),
        }
        let renames = fake.renames();
        assert_eq!(renames.len(), 2, "source temp + rollback only: {renames:?}");
        assert_eq!(renames[1].0, renames[0].1, "rollback source from temp");
        assert_eq!(renames[1].1, "/src");
        assert_eq!(fake.contains("/src"), Some(false), "source restored");
        assert_eq!(fake.contains("/dst"), Some(true), "directory target preserved");
        assert_eq!(fake.contains(&renames[0].1), None, "temp cleaned by rollback");
        assert!(fake.removes().is_empty(), "no recursive directory removal");
    }

    /// S2 后备份被替换为目录：拒绝、备份回目标、临时回源，不得返回成功。
    #[tokio::test]
    async fn rename_overwrite_aborts_when_backup_becomes_directory_after_target_move() {
        let fake = FakeRemote::with_entries(&[("/src", false), ("/dst", false)])
            .replace_destination_after(2, true);
        let error = rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect_err("directory backup after target move must abort");
        match error {
            SshError::Io(io) => {
                assert_eq!(io.kind(), ErrorKind::AlreadyExists);
                assert!(
                    io.to_string().contains("directory"),
                    "explicit directory rejection: {io}"
                );
            }
            other => panic!("directory backup must yield Io(AlreadyExists), got {other:?}"),
        }
        let renames = fake.renames();
        assert_eq!(
            renames.len(),
            4,
            "source→temp, target→backup, then two rollbacks: {renames:?}"
        );
        let temp = &renames[0].1;
        let backup = &renames[1].1;
        assert_eq!(renames[2], (backup.clone(), "/dst".to_owned()), "backup restored");
        assert_eq!(renames[3], (temp.clone(), "/src".to_owned()), "source restored");
        assert_eq!(fake.contains("/src"), Some(false), "source restored");
        assert_eq!(fake.contains("/dst"), Some(true), "directory restored at target");
        assert_eq!(fake.contains(temp), None, "temp cleaned");
        assert_eq!(fake.contains(backup), None, "backup cleaned");
        assert!(fake.removes().is_empty(), "no recursive directory removal");
    }

    /// 源/目标同名：视为无变化成功，不产生备份、不删除任何路径。
    #[tokio::test]
    async fn rename_overwrite_same_source_and_target_is_noop() {
        let fake = FakeRemote::with_entries(&[("/same", false)]);
        rename_overwrite_with(&fake, "/same", "/same")
            .await
            .expect("same source/target is a no-op success");
        let renames = fake.renames();
        assert_eq!(renames.len(), 2, "source→temp then temp→same: {renames:?}");
        assert_eq!(renames[0].0, "/same");
        assert_eq!(renames[1].1, "/same");
        assert_eq!(fake.contains("/same"), Some(false), "entry remains in place");
        assert_eq!(fake.contains(&renames[0].1), None, "temp cleaned by commit");
        assert!(fake.removes().is_empty(), "backup was never created");
    }

    /// 临时名已存在：严格 rename 拒绝，源/目标均不移动。
    #[tokio::test]
    async fn rename_overwrite_rejects_existing_temp_name() {
        let token = "collision-token";
        let temp = format!("/dst.tktermial-{token}.rename-tmp");
        let fake = FakeRemote::with_entries(&[
            ("/src", false),
            ("/dst", false),
            (&temp, false),
        ]);
        let error = rename_overwrite_with_token(&fake, "/src", "/dst", token)
            .await
            .expect_err("occupied temp name must fail the source move");
        assert!(
            error.to_string().contains("destination already exists"),
            "collision must be explicit: {error}"
        );
        assert_eq!(fake.renames().len(), 1, "fails on source→temp");
        assert_eq!(fake.contains("/src"), Some(false), "source untouched");
        assert_eq!(fake.contains("/dst"), Some(false), "target untouched");
        assert_eq!(fake.contains(&temp), Some(false), "existing temp untouched");
        assert!(fake.removes().is_empty(), "no cleanup when source move fails");
    }

    /// 备份名已存在：第二阶段失败，回滚源成功；既有备份不被覆盖。
    #[tokio::test]
    async fn rename_overwrite_rejects_existing_backup_name_and_restores_source() {
        let token = "collision-token";
        let backup = format!("/dst.tktermial-{token}.rename-bak");
        let fake = FakeRemote::with_entries(&[
            ("/src", false),
            ("/dst", false),
            (&backup, false),
        ]);
        let error = rename_overwrite_with_token(&fake, "/src", "/dst", token)
            .await
            .expect_err("occupied backup name must fail the target move");
        let text = error.to_string();
        assert!(
            text.contains("destination already exists"),
            "collision must be explicit: {text}"
        );
        assert!(
            !text.contains("rollback incomplete"),
            "source rollback succeeded: {text}"
        );
        assert_eq!(fake.contains("/src"), Some(false), "source restored");
        assert_eq!(fake.contains("/dst"), Some(false), "target untouched");
        assert_eq!(fake.contains(&backup), Some(false), "existing backup untouched");
        let renames = fake.renames();
        assert_eq!(renames.len(), 3, "source temp, failed target move, source rollback");
        assert!(fake.removes().is_empty(), "no cleanup on failure");
    }

    /// 目标 symlink 指向目录：stat 报目录即按目录拒绝（不跟随删除目标内容）。
    #[tokio::test]
    async fn rename_overwrite_replaces_symlink_directory_target_without_following() {
        let fake = FakeRemote::with_entries(&[("/src", false), ("/dst", true)])
            .mark_symlink("/dst");
        rename_overwrite_with(&fake, "/src", "/dst")
            .await
            .expect("symlink target is replaced as a link entry");

        let renames = fake.renames();
        assert_eq!(
            renames.len(),
            3,
            "source→temp, target(link)→backup, temp→target: {renames:?}"
        );
        let temp = renames[0].1.clone();
        let backup = renames[1].1.clone();
        assert_eq!(renames[1].0, "/dst", "the link itself is moved to backup");
        assert_eq!(renames[2], (temp.clone(), "/dst".to_owned()));
        assert_eq!(fake.contains("/src"), None, "source replaced");
        assert_eq!(
            fake.contains("/dst"),
            Some(false),
            "target is now the replacement file"
        );
        assert!(!fake.is_symlink("/dst"), "link marker removed with replacement");
        assert!(fake.contains(&temp).is_none(), "temp cleaned by commit");
        assert!(fake.contains(&backup).is_none(), "backup link removed");
        assert_eq!(fake.removes(), vec![backup], "only the link backup removed");
    }
}
