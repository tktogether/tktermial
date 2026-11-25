//! 文件 SHA256 计算与完成校验（F5 Task 5-3b）。
//!
//! - [`sha256_local_file`]：本地文件按 256 KiB 分块读入 `sha2::Sha256`，
//!   返回小写十六进制字符串；本地读取不受网络带宽限制；
//! - [`ensure_sha256_match`]：比较源与目标哈希，不一致返回固定错误
//!   `sha256 mismatch: source and target differ`（不含路径/凭证）；
//! - [`hex_lower`]：字节 → 小写 hex（远端读取复用同一格式，避免两处实现
//!   产生大小写或位数差异）。
//!
//! 远端文件的等价计算见 [`super::SftpSession::sha256_remote`]：同样按
//! 256 KiB 分块，但每块读取后消费共享带宽预算（校验读取不绕过限速）。

use std::path::Path;

use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt};

use super::bandwidth::BandwidthLimiter;

/// 哈希分块大小：与 SFTP 传输块一致（256 KiB），避免每块一次系统调用。
pub(crate) const HASH_CHUNK_SIZE: usize = 256 * 1024;

/// 字节 → 小写十六进制字符串（不引入额外依赖）。
pub(crate) fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// 分块读取 `reader` 并计算 SHA256（小写 hex）。
///
/// `throttle` 存在时每块读取后消费该块字节预算——本地调用传 `None`（不受
/// 网络限速），远端校验传入共享限速器（校验读取不绕过带宽上限）。
pub(crate) async fn sha256_stream<R>(
    reader: &mut R,
    throttle: Option<&BandwidthLimiter>,
) -> std::io::Result<String>
where
    R: AsyncRead + Unpin,
{
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; HASH_CHUNK_SIZE];
    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        if let Some(limiter) = throttle {
            limiter.consume(n as u64).await;
        }
    }
    Ok(hex_lower(&hasher.finalize()))
}

/// 计算本地文件 SHA256（小写 hex），按 [`HASH_CHUNK_SIZE`] 分块读取。
///
/// 文件打开/读取失败原样返回 [`std::io::Error`]；调用方负责把错误转换为
/// 不含路径的用户可见文案。
pub async fn sha256_local_file(path: &Path) -> std::io::Result<String> {
    let mut file = tokio::fs::File::open(path).await?;
    sha256_stream(&mut file, None).await
}

/// 比较源与目标 SHA256：相等返回 `Ok(())`；不一致返回固定错误文本。
///
/// 错误文本不包含路径、主机或凭证信息，可直接展示给用户。
pub fn ensure_sha256_match(source: &str, target: &str) -> Result<(), String> {
    if source == target {
        Ok(())
    } else {
        Err("sha256 mismatch: source and target differ".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::{ensure_sha256_match, hex_lower, sha256_local_file, sha256_stream};
    use crate::ssh::BandwidthLimiter;
    use sha2::{Digest, Sha256};
    use std::path::PathBuf;
    use std::time::Duration;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// `abc` 的已知 SHA256 向量。
    const ABC_HASH: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    /// 空文件的已知 SHA256 向量。
    const EMPTY_HASH: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    /// 唯一临时目录（并行用例互不干扰）。
    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-hash-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    /// 已知向量：`abc` → ba7816bf…（小写 hex，64 位）。
    #[tokio::test]
    async fn sha256_local_file_matches_known_vector_abc() {
        let dir = temp_dir("abc");
        let path = dir.join("abc.txt");
        std::fs::write(&path, b"abc").expect("write abc");
        let hash = sha256_local_file(&path).await.expect("hash abc");
        assert_eq!(hash, ABC_HASH);
        assert_eq!(hash.len(), 64, "sha256 hex is 64 chars");
        assert!(
            hash.bytes().all(|byte| !byte.is_ascii_uppercase()),
            "hex must be lowercase"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 空文件向量：e3b0c442…。
    #[tokio::test]
    async fn sha256_local_file_matches_known_vector_empty() {
        let dir = temp_dir("empty");
        let path = dir.join("empty.bin");
        std::fs::write(&path, b"").expect("write empty");
        let hash = sha256_local_file(&path).await.expect("hash empty");
        assert_eq!(hash, EMPTY_HASH);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 跨块读取（>256 KiB）结果与一次性哈希一致（覆盖分块循环）。
    #[tokio::test]
    async fn sha256_local_file_hashes_across_chunk_boundaries() {
        let dir = temp_dir("chunked");
        let path = dir.join("chunked.bin");
        let mut content = vec![0u8; 300 * 1024];
        for (index, byte) in content.iter_mut().enumerate() {
            *byte = (index % 251) as u8;
        }
        std::fs::write(&path, &content).expect("write chunked");
        let expected = hex_lower(&Sha256::digest(&content));
        let hash = sha256_local_file(&path).await.expect("hash chunked");
        assert_eq!(hash, expected, "chunked reads cover the whole file");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 远端校验同款分块读取：每块消费共享带宽预算。300 KiB 在 1000 B/s
    /// 下第二块（44 KiB）要等第一块 256 KiB 的预算（262.144s），用暂停时钟
    /// 断言，不依赖真实等待。
    #[tokio::test(start_paused = true)]
    async fn sha256_stream_consumes_bandwidth_per_chunk() {
        let content = vec![0u8; super::HASH_CHUNK_SIZE + 44 * 1024];
        let expected = hex_lower(&Sha256::digest(&content));
        let mut reader: &[u8] = &content;
        let limiter = BandwidthLimiter::new(1000);
        let start = tokio::time::Instant::now();
        let hash = sha256_stream(&mut reader, Some(&limiter))
            .await
            .expect("in-memory reader");
        assert_eq!(hash, expected);
        assert_eq!(
            tokio::time::Instant::now() - start,
            Duration::from_millis(262_144),
            "second chunk waits for the first chunk's budget"
        );
    }

    /// 打开不存在的文件：返回 IO 错误（由调用方转换为不含路径的文案）。
    #[tokio::test]
    async fn sha256_local_file_reports_missing_file() {
        let dir = temp_dir("missing");
        let path = dir.join("does-not-exist.bin");
        let error = sha256_local_file(&path)
            .await
            .expect_err("missing file must fail");
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 相同哈希通过；不同哈希返回固定错误，且不含路径分隔符。
    #[test]
    fn ensure_sha256_match_accepts_equal_and_rejects_differing_hashes() {
        assert!(ensure_sha256_match(ABC_HASH, ABC_HASH).is_ok());
        assert!(ensure_sha256_match(EMPTY_HASH, EMPTY_HASH).is_ok());

        let error = ensure_sha256_match(ABC_HASH, EMPTY_HASH)
            .expect_err("differing hashes must be rejected");
        assert_eq!(error, "sha256 mismatch: source and target differ");
        assert!(
            !error.contains('/') && !error.contains('\\'),
            "mismatch error must not contain paths: {error}"
        );
        assert!(
            !error.contains("abc") && !error.contains("empty"),
            "mismatch error must not leak file names: {error}"
        );
    }
}
