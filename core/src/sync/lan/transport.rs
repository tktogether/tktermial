//! 加密分帧 TCP 传输层（`XChaCha20-Poly1305`）、3 消息双向认证握手（`mode=0x01`）、
//! 严格 10 值 `CloseReason`、并发上限与双端互连 glare 破僵规则。

use std::collections::{BTreeSet, HashMap};
use std::fmt;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use ring::agreement::{EphemeralPrivateKey, UnparsedPublicKey as AgreementPublicKey, X25519, agree_ephemeral};
use ring::rand::SystemRandom;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::credentials::constant_time_eq;
use crate::sync::crypto::{
    DeviceKeypair, KEY_LEN, LanSessionKeys, LanSessionStage, TAG_LEN, derive_lan_session_keys,
    random_bytes, verify_signature,
};
use crate::sync::lan::discovery::verify_space_tag_proof;
use crate::sync::lan::peers::LanPeerEntry;
use crate::sync::lan::{
    LAN_PROTOCOL_VERSION, is_allowed_lan_ip, is_valid_lan_port, sha256_parts, unix_now_secs,
};
use crate::sync::model::{
    DeviceEntry, DeviceId, decode_base64_standard, encode_base64_standard,
};

/// 握手前缀魔数（8B）。
pub const HELLO_MAGIC: &[u8; 8] = b"TKLH1\0\0\0";
/// 握手协议版本。
pub const HELLO_VERSION: u16 = 1;
/// `ClientHello.mode`：稳态同步。
pub const HELLO_MODE_SYNC: u8 = 0x01;
/// `ClientHello.mode`：首次配对。
pub const HELLO_MODE_PAIR: u8 = 0x02;
/// 稳态 `ClientHello` 固定字节长度（`8 + 2 + 1 + 1 + 32 + 32 + 16 = 92`）。
pub const CLIENT_HELLO_SYNC_LEN: usize = 92;
/// 稳态 `ServerHello` 明文前缀长度（`32 + 32 = 64`）。
pub const SERVER_HELLO_SYNC_LEN: usize = 64;

/// 握手帧 / 配对隧道帧上限（16 KiB）。
pub const MAX_HANDSHAKE_FRAME_BYTES: usize = 16 * 1024;
/// 稳态数据帧密文+tag 上限（16 MiB + 1 KiB）。
pub const MAX_DATA_FRAME_BYTES: usize = 16 * 1024 * 1024 + 1024;

/// Nonce 方向字节：Client -> Server。
pub const FRAME_DIR_C2S: u8 = 0x01;
/// Nonce 方向字节：Server -> Client。
pub const FRAME_DIR_S2C: u8 = 0x02;
/// 21B AAD 域分离前缀。
pub const FRAME_AAD_PREFIX: &[u8; 8] = b"TKLANF1\0";

/// 握手阶段内部消息类型。
pub const MSG_SERVER_AUTH: u8 = 0x02;
pub const MSG_CLIENT_AUTH: u8 = 0x03;
pub const MSG_AUTH_OK: u8 = 0x04;

/// 同步交换消息类型。
pub const MSG_SPACE_MANIFEST: u8 = 0x10;
pub const MSG_DEVICE_MANIFEST: u8 = 0x11;
pub const MSG_RECORD_BATCH_REQ: u8 = 0x12;
pub const MSG_RECORD_OBJECT_RESP: u8 = 0x13;
pub const MSG_RECORD_MISSING: u8 = 0x14;
pub const MSG_SYNC_DONE: u8 = 0x15;

/// 配对隧道消息类型。
pub const MSG_PAIR_P4: u8 = 0x20;
pub const MSG_PAIR_P5: u8 = 0x21;
pub const MSG_PAIR_P6A: u8 = 0x22;
pub const MSG_PAIR_P6B: u8 = 0x23;

/// 显式关闭消息类型。
pub const MSG_CLOSE: u8 = 0xFF;

/// 超时常量。
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
pub const FIRST_PACKET_TIMEOUT: Duration = Duration::from_secs(2);
pub const FRAME_TIMEOUT: Duration = Duration::from_secs(30);
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// 并发硬上限。
pub const MAX_GLOBAL_INBOUND: usize = 8;
pub const MAX_ACTIVE_SYNC: usize = 4;
pub const MAX_ACTIVE_PAIR: usize = 1;
pub const MAX_PRE_AUTH: usize = 3;
pub const MAX_PER_IP_CONNS: usize = 2;
/// 单会话缓冲上限（32 MiB）。
pub const MAX_SESSION_BUFFER_BYTES: usize = 32 * 1024 * 1024;

const HS_HASH_PREFIX: &[u8] = b"TKLAN-HS1\0";
const SIG_SERVER_AUTH_PREFIX: &[u8] = b"TKLAN-S-AUTH\0";
const SIG_CLIENT_AUTH_PREFIX: &[u8] = b"TKLAN-C-AUTH\0";

/// 严格 10 值 `CloseReason` 枚举（`0x00..=0x09`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum CloseReason {
    Normal = 0x00,
    Busy = 0x01,
    VaultLocked = 0x02,
    AppLocked = 0x03,
    KeyEpochMismatch = 0x04,
    Revoked = 0x05,
    ProtocolError = 0x06,
    Timeout = 0x07,
    SpaceMismatch = 0x08,
    Internal = 0x09,
}

impl CloseReason {
    pub fn as_u8(self) -> u8 {
        self as u8
    }

    pub fn try_from_u8(value: u8) -> Option<Self> {
        match value {
            0x00 => Some(Self::Normal),
            0x01 => Some(Self::Busy),
            0x02 => Some(Self::VaultLocked),
            0x03 => Some(Self::AppLocked),
            0x04 => Some(Self::KeyEpochMismatch),
            0x05 => Some(Self::Revoked),
            0x06 => Some(Self::ProtocolError),
            0x07 => Some(Self::Timeout),
            0x08 => Some(Self::SpaceMismatch),
            0x09 => Some(Self::Internal),
            _ => None,
        }
    }
}

/// 传输层错误（全部编译期固定短语，零秘密回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum TransportError {
    #[error("lan transport: disallowed address")]
    DisallowedAddress,
    #[error("lan transport: invalid port")]
    InvalidPort,
    #[error("lan transport: timeout")]
    Timeout,
    #[error("lan transport: io error")]
    Io,
    #[error("lan transport: unexpected eof without close frame")]
    UnexpectedEof,
    #[error("lan transport: frame too large")]
    FrameTooLarge,
    #[error("lan transport: invalid frame")]
    InvalidFrame,
    #[error("lan transport: aead failed")]
    AeadFailed,
    #[error("lan transport: sequence overflow")]
    SeqOverflow,
    #[error("lan transport: connection closed")]
    Closed,
    #[error("lan transport: remote closed")]
    RemoteClosed(CloseReason),
    #[error("lan transport: invalid handshake")]
    InvalidHandshake,
    #[error("lan transport: space tag proof rejected")]
    SpaceTagProofRejected,
    #[error("lan transport: space mismatch")]
    SpaceMismatch,
    #[error("lan transport: self connection rejected")]
    SelfConnection,
    #[error("lan transport: peer not paired or revoked")]
    PeerRevoked,
    #[error("lan transport: pubkey mismatch")]
    PubkeyMismatch,
    #[error("lan transport: signature invalid")]
    SignatureInvalid,
    #[error("lan transport: key epoch upgrade required")]
    KeyEpochUpgradeRequired,
    #[error("lan transport: key epoch rollback rejected")]
    EpochRollback,
    #[error("lan transport: remote key epoch mismatch")]
    KeyEpochMismatch,
    #[error("lan transport: unsupported protocol version")]
    UnsupportedVersion,
    #[error("lan transport: crypto error")]
    Crypto,
}

/// 构造 `24B` 确定性方向分离 Nonce：`[dir, 0x00 * 15, seq_u64_be]`。
pub fn build_frame_nonce(direction: u8, seq: u64) -> [u8; 24] {
    let mut nonce = [0u8; 24];
    nonce[0] = direction;
    nonce[16..24].copy_from_slice(&seq.to_be_bytes());
    nonce
}

/// 构造精确 `21B` AAD：`b"TKLANF1\0"(8B) || dir(1B) || seq_u64_be(8B) || frame_len_u32_be(4B)`。
pub fn build_frame_aad(direction: u8, seq: u64, frame_len: u32) -> [u8; 21] {
    let mut aad = [0u8; 21];
    aad[0..8].copy_from_slice(FRAME_AAD_PREFIX);
    aad[8] = direction;
    aad[9..17].copy_from_slice(&seq.to_be_bytes());
    aad[17..21].copy_from_slice(&frame_len.to_be_bytes());
    aad
}

/// 读写明文长度前缀帧（仅用于 `P1..P3` 与 `ClientHello`/`ServerHello` 前缀）。
pub async fn write_raw_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    payload: &[u8],
    max_len: usize,
) -> Result<(), TransportError> {
    if payload.is_empty() || payload.len() > max_len {
        return Err(TransportError::FrameTooLarge);
    }
    let len_u32 = u32::try_from(payload.len()).map_err(|_| TransportError::FrameTooLarge)?;
    writer
        .write_all(&len_u32.to_be_bytes())
        .await
        .map_err(|_| TransportError::Io)?;
    writer
        .write_all(payload)
        .await
        .map_err(|_| TransportError::Io)?;
    writer.flush().await.map_err(|_| TransportError::Io)?;
    Ok(())
}

/// 读取明文长度前缀帧（强制上限 `max_len`）。
pub async fn read_raw_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_len: usize,
) -> Result<Vec<u8>, TransportError> {
    let mut len_buf = [0u8; 4];
    reader
        .read_exact(&mut len_buf)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::UnexpectedEof => TransportError::UnexpectedEof,
            _ => TransportError::Io,
        })?;
    let frame_len = u32::from_be_bytes(len_buf) as usize;
    if frame_len == 0 || frame_len > max_len {
        return Err(TransportError::FrameTooLarge);
    }
    let mut buf = vec![0u8; frame_len];
    reader
        .read_exact(&mut buf)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::UnexpectedEof => TransportError::UnexpectedEof,
            _ => TransportError::Io,
        })?;
    Ok(buf)
}

/// 读取首个入站明文握手帧并验证基础头部（调用方按返回的 `mode` 分派 `0x01` 同步 / `0x02` 配对）。
pub async fn read_initial_hello_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> Result<(u8, Vec<u8>), TransportError> {
    let frame = timeout(
        FIRST_PACKET_TIMEOUT,
        read_raw_frame(reader, MAX_HANDSHAKE_FRAME_BYTES),
    )
    .await
    .map_err(|_| TransportError::Timeout)??;
    if frame.len() < 12 || &frame[0..8] != HELLO_MAGIC {
        return Err(TransportError::InvalidHandshake);
    }
    let version = u16::from_be_bytes([frame[8], frame[9]]);
    if version != HELLO_VERSION {
        return Err(TransportError::UnsupportedVersion);
    }
    let mode = frame[10];
    let reserved = frame[11];
    if reserved != 0 {
        return Err(TransportError::InvalidHandshake);
    }
    if mode != HELLO_MODE_SYNC && mode != HELLO_MODE_PAIR {
        return Err(TransportError::InvalidHandshake);
    }
    Ok((mode, frame))
}

/// 方向分离、严格递增序号的 `XChaCha20-Poly1305` 分帧加密器（`Debug` 脱敏，`Zeroizing` 清零）。
pub struct FramedCipher {
    send_key: Zeroizing<[u8; KEY_LEN]>,
    recv_key: Zeroizing<[u8; KEY_LEN]>,
    send_dir: u8,
    recv_dir: u8,
    send_seq: u64,
    recv_seq: u64,
    closed: bool,
    max_frame_bytes: usize,
}

impl fmt::Debug for FramedCipher {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FramedCipher")
            .field("send_key", &"<redacted>")
            .field("recv_key", &"<redacted>")
            .field("send_dir", &self.send_dir)
            .field("recv_dir", &self.recv_dir)
            .field("send_seq", &self.send_seq)
            .field("recv_seq", &self.recv_seq)
            .field("closed", &self.closed)
            .field("max_frame_bytes", &self.max_frame_bytes)
            .finish()
    }
}

impl FramedCipher {
    /// 构造分帧加密器（`is_client = true` 使用 `c2s` 发、`s2c` 收；反之亦然）。
    pub fn new(
        c2s_key: [u8; KEY_LEN],
        s2c_key: [u8; KEY_LEN],
        is_client: bool,
        max_frame_bytes: usize,
    ) -> Self {
        let (send_key, recv_key, send_dir, recv_dir) = if is_client {
            (c2s_key, s2c_key, FRAME_DIR_C2S, FRAME_DIR_S2C)
        } else {
            (s2c_key, c2s_key, FRAME_DIR_S2C, FRAME_DIR_C2S)
        };
        Self {
            send_key: Zeroizing::new(send_key),
            recv_key: Zeroizing::new(recv_key),
            send_dir,
            recv_dir,
            send_seq: 0,
            recv_seq: 0,
            closed: false,
            max_frame_bytes,
        }
    }

    /// 切换至应用态密钥并**显式将收发 `seq` 重置为 `0`**，上限升至 `max_frame_bytes`。
    pub fn switch_to_app_keys(
        &mut self,
        app_keys: &LanSessionKeys,
        is_client: bool,
        max_frame_bytes: usize,
    ) {
        if is_client {
            self.send_key.copy_from_slice(&*app_keys.c2s);
            self.recv_key.copy_from_slice(&*app_keys.s2c);
            self.send_dir = FRAME_DIR_C2S;
            self.recv_dir = FRAME_DIR_S2C;
        } else {
            self.send_key.copy_from_slice(&*app_keys.s2c);
            self.recv_key.copy_from_slice(&*app_keys.c2s);
            self.send_dir = FRAME_DIR_S2C;
            self.recv_dir = FRAME_DIR_C2S;
        }
        self.send_seq = 0;
        self.recv_seq = 0;
        self.max_frame_bytes = max_frame_bytes;
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn send_seq(&self) -> u64 {
        self.send_seq
    }

    pub fn recv_seq(&self) -> u64 {
        self.recv_seq
    }

    /// 仅供测试验证序号溢出保护（非测试构建不存在）。
    #[cfg(any(test, debug_assertions))]
    pub fn set_send_seq_for_test(&mut self, seq: u64) {
        self.send_seq = seq;
    }

    /// 内部非递归发送帧原语（调用方已校验 `closed` 与 `seq` 边界）。
    async fn send_frame_raw_inner<W: AsyncWrite + Unpin>(
        &mut self,
        writer: &mut W,
        msg_type: u8,
        payload: &[u8],
    ) -> Result<Vec<u8>, TransportError> {
        let plain_len = 1usize
            .checked_add(payload.len())
            .ok_or(TransportError::FrameTooLarge)?;
        let frame_len = plain_len
            .checked_add(TAG_LEN)
            .ok_or(TransportError::FrameTooLarge)?;
        if frame_len > self.max_frame_bytes {
            return Err(TransportError::FrameTooLarge);
        }
        let frame_len_u32 = u32::try_from(frame_len).map_err(|_| TransportError::FrameTooLarge)?;
        let seq = self.send_seq;
        let next_seq = seq.checked_add(1).ok_or(TransportError::SeqOverflow)?;

        let mut plain = Zeroizing::new(Vec::with_capacity(plain_len));
        plain.push(msg_type);
        plain.extend_from_slice(payload);

        let nonce = build_frame_nonce(self.send_dir, seq);
        let aad = build_frame_aad(self.send_dir, seq, frame_len_u32);
        let cipher = XChaCha20Poly1305::new((*self.send_key).as_slice().into());
        let ct_and_tag = cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &plain,
                    aad: &aad,
                },
            )
            .map_err(|_| TransportError::AeadFailed)?;
        debug_assert_eq!(ct_and_tag.len(), frame_len);

        writer
            .write_all(&frame_len_u32.to_be_bytes())
            .await
            .map_err(|_| TransportError::Io)?;
        writer
            .write_all(&ct_and_tag)
            .await
            .map_err(|_| TransportError::Io)?;
        writer.flush().await.map_err(|_| TransportError::Io)?;

        self.send_seq = next_seq;
        if msg_type == MSG_CLOSE {
            self.closed = true;
        }
        Ok(ct_and_tag)
    }

    /// 加密并发送一帧，返回实际发送的 `ct_and_tag` 字节（不含 `4B len`）。
    pub async fn send_frame_with_ct<W: AsyncWrite + Unpin>(
        &mut self,
        writer: &mut W,
        msg_type: u8,
        payload: &[u8],
    ) -> Result<Vec<u8>, TransportError> {
        if self.closed {
            return Err(TransportError::Closed);
        }
        // 在接近 u64::MAX 时强制禁止继续发送非 Close 数据帧，防止 nonce 回绕。
        if msg_type != MSG_CLOSE && self.send_seq >= u64::MAX - 1 {
            let _ = self
                .send_frame_raw_inner(writer, MSG_CLOSE, &[CloseReason::ProtocolError.as_u8()])
                .await;
            self.closed = true;
            return Err(TransportError::SeqOverflow);
        }
        self.send_frame_raw_inner(writer, msg_type, payload).await
    }

    /// 加密并发送一帧。
    pub async fn send_frame<W: AsyncWrite + Unpin>(
        &mut self,
        writer: &mut W,
        msg_type: u8,
        payload: &[u8],
    ) -> Result<(), TransportError> {
        self.send_frame_with_ct(writer, msg_type, payload).await?;
        Ok(())
    }

    /// 发送 `Close(reason)` 并立即进入终态。
    pub async fn send_close<W: AsyncWrite + Unpin>(
        &mut self,
        writer: &mut W,
        reason: CloseReason,
    ) -> Result<(), TransportError> {
        if self.closed {
            return Ok(());
        }
        if self.send_seq == u64::MAX {
            self.closed = true;
            return Err(TransportError::SeqOverflow);
        }
        let res = self
            .send_frame_raw_inner(writer, MSG_CLOSE, &[reason.as_u8()])
            .await;
        self.closed = true;
        res.map(|_| ())
    }

    /// 在本方已发送 `Close` 后，有界等待并解密校验对端唯一对应的 `MSG_CLOSE` 帧
    /// （仍保持终态语义，**严拒**一切非 `MSG_CLOSE` 数据帧及无效理由码）。
    pub async fn recv_close_after_send<R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut R,
        dur: Duration,
    ) -> Result<CloseReason, TransportError> {
        timeout(dur, async {
            let mut len_buf = [0u8; 4];
            reader
                .read_exact(&mut len_buf)
                .await
                .map_err(|e| match e.kind() {
                    std::io::ErrorKind::UnexpectedEof => TransportError::UnexpectedEof,
                    _ => TransportError::Io,
                })?;
            let frame_len_u32 = u32::from_be_bytes(len_buf);
            let frame_len = frame_len_u32 as usize;
            if frame_len != 2 + TAG_LEN {
                return Err(TransportError::InvalidFrame);
            }
            let mut ct_and_tag = vec![0u8; frame_len];
            reader
                .read_exact(&mut ct_and_tag)
                .await
                .map_err(|e| match e.kind() {
                    std::io::ErrorKind::UnexpectedEof => TransportError::UnexpectedEof,
                    _ => TransportError::Io,
                })?;
            let seq = self.recv_seq;
            let next_seq = seq.checked_add(1).ok_or(TransportError::SeqOverflow)?;
            let nonce = build_frame_nonce(self.recv_dir, seq);
            let aad = build_frame_aad(self.recv_dir, seq, frame_len_u32);
            let cipher = XChaCha20Poly1305::new((*self.recv_key).as_slice().into());
            let plain = Zeroizing::new(
                cipher
                    .decrypt(
                        XNonce::from_slice(&nonce),
                        Payload {
                            msg: &ct_and_tag,
                            aad: &aad,
                        },
                    )
                    .map_err(|_| TransportError::AeadFailed)?,
            );
            if plain.len() != 2 || plain[0] != MSG_CLOSE {
                return Err(TransportError::InvalidFrame);
            }
            self.recv_seq = next_seq;
            CloseReason::try_from_u8(plain[1]).ok_or(TransportError::InvalidFrame)
        })
        .await
        .map_err(|_| TransportError::Timeout)?
    }

    /// 接收并解密一帧，返回 `(msg_type, payload, raw_ct_and_tag)`。
    pub async fn recv_frame_with_ct<R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut R,
    ) -> Result<(u8, Vec<u8>, Vec<u8>), TransportError> {
        if self.closed {
            return Err(TransportError::Closed);
        }
        let mut len_buf = [0u8; 4];
        reader
            .read_exact(&mut len_buf)
            .await
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::UnexpectedEof => TransportError::UnexpectedEof,
                _ => TransportError::Io,
            })?;
        let frame_len_u32 = u32::from_be_bytes(len_buf);
        let frame_len = frame_len_u32 as usize;
        if frame_len < 1 + TAG_LEN || frame_len > self.max_frame_bytes {
            return Err(TransportError::FrameTooLarge);
        }
        let mut ct_and_tag = vec![0u8; frame_len];
        reader
            .read_exact(&mut ct_and_tag)
            .await
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::UnexpectedEof => TransportError::UnexpectedEof,
                _ => TransportError::Io,
            })?;

        let seq = self.recv_seq;
        let next_seq = seq.checked_add(1).ok_or(TransportError::SeqOverflow)?;
        let nonce = build_frame_nonce(self.recv_dir, seq);
        let aad = build_frame_aad(self.recv_dir, seq, frame_len_u32);
        let cipher = XChaCha20Poly1305::new((*self.recv_key).as_slice().into());
        let plain = Zeroizing::new(
            cipher
                .decrypt(
                    XNonce::from_slice(&nonce),
                    Payload {
                        msg: &ct_and_tag,
                        aad: &aad,
                    },
                )
                .map_err(|_| TransportError::AeadFailed)?,
        );
        if plain.is_empty() {
            return Err(TransportError::InvalidFrame);
        }
        self.recv_seq = next_seq;
        let msg_type = plain[0];
        let payload = plain[1..].to_vec();
        if msg_type == MSG_CLOSE {
            self.closed = true;
        }
        Ok((msg_type, payload, ct_and_tag))
    }

    /// 接收并解密一帧。
    pub async fn recv_frame<R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut R,
    ) -> Result<(u8, Vec<u8>), TransportError> {
        let (msg_type, payload, _) = self.recv_frame_with_ct(reader).await?;
        Ok((msg_type, payload))
    }

    /// 带帧超时接收并解密一帧。
    pub async fn recv_frame_timeout<R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut R,
        dur: Duration,
    ) -> Result<(u8, Vec<u8>), TransportError> {
        timeout(dur, self.recv_frame(reader))
            .await
            .map_err(|_| TransportError::Timeout)?
    }

    /// 接收并解密敏感控制帧（如配对 `P4`），载荷以 [`Zeroizing<Vec<u8>>`] 返回并在析构时清零。
    pub async fn recv_frame_zeroizing<R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut R,
    ) -> Result<(u8, Zeroizing<Vec<u8>>), TransportError> {
        if self.closed {
            return Err(TransportError::Closed);
        }
        let mut len_buf = [0u8; 4];
        reader
            .read_exact(&mut len_buf)
            .await
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::UnexpectedEof => TransportError::UnexpectedEof,
                _ => TransportError::Io,
            })?;
        let frame_len_u32 = u32::from_be_bytes(len_buf);
        let frame_len = frame_len_u32 as usize;
        if frame_len < 1 + TAG_LEN || frame_len > self.max_frame_bytes {
            return Err(TransportError::FrameTooLarge);
        }
        let mut ct_and_tag = vec![0u8; frame_len];
        reader
            .read_exact(&mut ct_and_tag)
            .await
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::UnexpectedEof => TransportError::UnexpectedEof,
                _ => TransportError::Io,
            })?;

        let seq = self.recv_seq;
        let next_seq = seq.checked_add(1).ok_or(TransportError::SeqOverflow)?;
        let nonce = build_frame_nonce(self.recv_dir, seq);
        let aad = build_frame_aad(self.recv_dir, seq, frame_len_u32);
        let cipher = XChaCha20Poly1305::new((*self.recv_key).as_slice().into());
        let plain = Zeroizing::new(
            cipher
                .decrypt(
                    XNonce::from_slice(&nonce),
                    Payload {
                        msg: &ct_and_tag,
                        aad: &aad,
                    },
                )
                .map_err(|_| TransportError::AeadFailed)?,
        );
        if plain.is_empty() {
            return Err(TransportError::InvalidFrame);
        }
        self.recv_seq = next_seq;
        let msg_type = plain[0];
        let payload = Zeroizing::new(plain[1..].to_vec());
        if msg_type == MSG_CLOSE {
            self.closed = true;
        }
        Ok((msg_type, payload))
    }

    /// 带帧超时接收并解密敏感控制帧，载荷以 [`Zeroizing<Vec<u8>>`] 返回。
    pub async fn recv_frame_zeroizing_timeout<R: AsyncRead + Unpin>(
        &mut self,
        reader: &mut R,
        dur: Duration,
    ) -> Result<(u8, Zeroizing<Vec<u8>>), TransportError> {
        timeout(dur, self.recv_frame_zeroizing(reader))
            .await
            .map_err(|_| TransportError::Timeout)?
    }
}

/// 握手期间的本地身份与信任集合（`root_key` / `discovery_key` 以 `Zeroizing` 承载，`Debug` 脱敏）。
pub struct HandshakeContext {
    pub self_device_id: DeviceId,
    pub space_id: Uuid,
    pub key_epoch: u64,
    pub root_key: Zeroizing<[u8; KEY_LEN]>,
    pub discovery_key: Zeroizing<[u8; KEY_LEN]>,
    pub device_keypair: DeviceKeypair,
    pub paired_peers: Vec<LanPeerEntry>,
    pub manifest_device_registry: Vec<DeviceEntry>,
    pub monotone_revoked: BTreeSet<DeviceId>,
    pub manifest_revoked: BTreeSet<DeviceId>,
    /// 本机实际 TCP 监听端口（仅在 AEAD 握手隧道 `ClientAuth`/`ServerAuth` 内传递；`None` 表示未监听）。
    pub listen_port: Option<u16>,
}

impl fmt::Debug for HandshakeContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HandshakeContext")
            .field("self_device_id", &self.self_device_id)
            .field("space_id", &self.space_id)
            .field("key_epoch", &self.key_epoch)
            .field("root_key", &"<redacted>")
            .field("discovery_key", &"<redacted>")
            .field("paired_peer_count", &self.paired_peers.len())
            .field("registry_count", &self.manifest_device_registry.len())
            .field("monotone_revoked_count", &self.monotone_revoked.len())
            .field("manifest_revoked_count", &self.manifest_revoked.len())
            .finish()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AuthPayload {
    protocol_version: u16,
    device_id: DeviceId,
    space_id: Uuid,
    key_epoch: u64,
    ed25519_sig_b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    listen_port: Option<u16>,
}

/// 已完成双向认证的稳态局域网加密会话。
pub struct AuthenticatedSession {
    pub cipher: FramedCipher,
    pub peer_device_id: DeviceId,
    pub peer_pubkey: [u8; 32],
    pub space_id: Uuid,
    pub key_epoch: u64,
    pub peer_listen_port: Option<u16>,
}

impl fmt::Debug for AuthenticatedSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthenticatedSession")
            .field("peer_device_id", &self.peer_device_id)
            .field("space_id", &self.space_id)
            .field("key_epoch", &self.key_epoch)
            .field("cipher", &self.cipher)
            .finish()
    }
}

fn auth_sig_message(
    prefix: &[u8],
    hash: &[u8; 32],
    protocol_version: u16,
    device_id: DeviceId,
    space_id: Uuid,
    key_epoch: u64,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(prefix.len() + 32 + 2 + 16 + 16 + 8);
    out.extend_from_slice(prefix);
    out.extend_from_slice(hash);
    out.extend_from_slice(&protocol_version.to_be_bytes());
    out.extend_from_slice(device_id.as_bytes());
    out.extend_from_slice(space_id.as_bytes());
    out.extend_from_slice(&key_epoch.to_be_bytes());
    out
}

fn validate_peer_auth(
    ctx: &HandshakeContext,
    payload: &AuthPayload,
    sig_prefix: &[u8],
    hash: &[u8; 32],
) -> Result<([u8; 32], Option<CloseReason>), (TransportError, CloseReason)> {
    if payload.protocol_version != LAN_PROTOCOL_VERSION {
        return Err((TransportError::UnsupportedVersion, CloseReason::ProtocolError));
    }
    if payload.device_id == ctx.self_device_id {
        return Err((TransportError::SelfConnection, CloseReason::ProtocolError));
    }
    if ctx.monotone_revoked.contains(&payload.device_id)
        || ctx.manifest_revoked.contains(&payload.device_id)
    {
        return Err((TransportError::PeerRevoked, CloseReason::Revoked));
    }
    let Some(peer_entry) = ctx
        .paired_peers
        .iter()
        .find(|p| p.device_id == payload.device_id)
    else {
        return Err((TransportError::PeerRevoked, CloseReason::Revoked));
    };
    if peer_entry.revoked || peer_entry.space_id != ctx.space_id {
        return Err((TransportError::PeerRevoked, CloseReason::Revoked));
    }
    let pinned_pk = peer_entry
        .pubkey_bytes()
        .map_err(|_| (TransportError::PubkeyMismatch, CloseReason::Revoked))?;

    // 双校验 manifest.device_registry（若存在该 device_id，公钥必须与 lan_peers pin 字节级一致）。
    if let Some(reg_entry) = ctx
        .manifest_device_registry
        .iter()
        .find(|d| d.device_id == payload.device_id)
    {
        let reg_pk_vec = decode_base64_standard(&reg_entry.ed25519_pubkey_b64)
            .map_err(|_| (TransportError::PubkeyMismatch, CloseReason::Revoked))?;
        let reg_pk: [u8; 32] = reg_pk_vec
            .try_into()
            .map_err(|_| (TransportError::PubkeyMismatch, CloseReason::Revoked))?;
        if !constant_time_eq(&pinned_pk, &reg_pk) {
            return Err((TransportError::PubkeyMismatch, CloseReason::Revoked));
        }
    }

    // 先验证 Ed25519 签名，再细分 space_id / key_epoch 诊断，防止 MITM 在未验签前诱导错误反馈。
    let sig_vec = decode_base64_standard(&payload.ed25519_sig_b64)
        .map_err(|_| (TransportError::SignatureInvalid, CloseReason::ProtocolError))?;
    let sig_msg = auth_sig_message(
        sig_prefix,
        hash,
        payload.protocol_version,
        payload.device_id,
        payload.space_id,
        payload.key_epoch,
    );
    verify_signature(&pinned_pk, &sig_msg, &sig_vec)
        .map_err(|_| (TransportError::SignatureInvalid, CloseReason::ProtocolError))?;

    if payload.space_id != ctx.space_id {
        return Err((TransportError::SpaceMismatch, CloseReason::SpaceMismatch));
    }
    if payload.key_epoch > ctx.key_epoch {
        return Err((
            TransportError::KeyEpochUpgradeRequired,
            CloseReason::KeyEpochMismatch,
        ));
    }
    if payload.key_epoch < ctx.key_epoch {
        return Err((TransportError::EpochRollback, CloseReason::KeyEpochMismatch));
    }
    Ok((pinned_pk, None))
}

fn generate_ephemeral_x25519() -> Result<(EphemeralPrivateKey, [u8; 32]), TransportError> {
    let rng = SystemRandom::new();
    let sk = EphemeralPrivateKey::generate(&X25519, &rng).map_err(|_| TransportError::Crypto)?;
    let pk_bytes = sk.compute_public_key().map_err(|_| TransportError::Crypto)?;
    let pk: [u8; 32] = pk_bytes
        .as_ref()
        .try_into()
        .map_err(|_| TransportError::Crypto)?;
    Ok((sk, pk))
}

fn x25519_agree(
    sk: EphemeralPrivateKey,
    peer_pub: &[u8; 32],
) -> Result<Zeroizing<[u8; KEY_LEN]>, TransportError> {
    let peer = AgreementPublicKey::new(&X25519, peer_pub);
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    agree_ephemeral(sk, &peer, |shared| {
        if shared.len() != KEY_LEN {
            return Err(TransportError::Crypto);
        }
        out.copy_from_slice(shared);
        Ok(())
    })
    .map_err(|_| TransportError::Crypto)??;
    Ok(out)
}

/// 发起稳态同步 TCP 连接并执行 `mode=0x01` 三消息双向认证握手（Client 端）。
pub async fn connect_and_handshake_sync(
    target: SocketAddr,
    allow_loopback_test: bool,
    ctx: &HandshakeContext,
) -> Result<(TcpStream, AuthenticatedSession), TransportError> {
    if !is_allowed_lan_ip(target.ip(), allow_loopback_test) {
        return Err(TransportError::DisallowedAddress);
    }
    if !is_valid_lan_port(target.port(), allow_loopback_test) {
        return Err(TransportError::InvalidPort);
    }
    let mut stream = timeout(CONNECT_TIMEOUT, TcpStream::connect(target))
        .await
        .map_err(|_| TransportError::Timeout)?
        .map_err(|_| TransportError::Io)?;
    let _ = stream.set_nodelay(true);
    let session = client_handshake_sync(&mut stream, ctx, unix_now_secs()).await?;
    Ok((stream, session))
}

/// 在任意异步字节流上执行 `mode=0x01` Client 端双向认证握手。
pub async fn client_handshake_sync<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    ctx: &HandshakeContext,
    now_unix_secs: u64,
) -> Result<AuthenticatedSession, TransportError> {
    timeout(HANDSHAKE_TIMEOUT, async {
        let (sk_c, eph_pub_c) = generate_ephemeral_x25519()?;
        let nonce_c = random_bytes::<32>().map_err(|_| TransportError::Crypto)?;
        let win = crate::sync::lan::discovery::beacon_window_id(now_unix_secs);
        let proof = crate::sync::lan::discovery::compute_space_tag_proof(
            &ctx.discovery_key,
            win,
            &eph_pub_c,
            &nonce_c,
        );

        let mut client_hello = [0u8; CLIENT_HELLO_SYNC_LEN];
        client_hello[0..8].copy_from_slice(HELLO_MAGIC);
        client_hello[8..10].copy_from_slice(&HELLO_VERSION.to_be_bytes());
        client_hello[10] = HELLO_MODE_SYNC;
        client_hello[11] = 0;
        client_hello[12..44].copy_from_slice(&eph_pub_c);
        client_hello[44..76].copy_from_slice(&nonce_c);
        client_hello[76..92].copy_from_slice(&proof);

        write_raw_frame(stream, &client_hello, MAX_HANDSHAKE_FRAME_BYTES).await?;

        let server_hello = read_raw_frame(stream, MAX_HANDSHAKE_FRAME_BYTES).await?;
        if server_hello.len() != SERVER_HELLO_SYNC_LEN {
            return Err(TransportError::InvalidHandshake);
        }
        let eph_pub_s: [u8; 32] = server_hello[0..32]
            .try_into()
            .map_err(|_| TransportError::InvalidHandshake)?;
        let nonce_s: [u8; 32] = server_hello[32..64]
            .try_into()
            .map_err(|_| TransportError::InvalidHandshake)?;

        let dh_ss = x25519_agree(sk_c, &eph_pub_s)?;
        let h1 = sha256_parts(&[HS_HASH_PREFIX, &client_hello, &eph_pub_s, &nonce_s]);
        let hs_keys = derive_lan_session_keys(
            LanSessionStage::Handshake,
            &h1,
            &dh_ss,
            None,
            ctx.space_id,
            ctx.key_epoch,
        )
        .map_err(|_| TransportError::Crypto)?;

        let mut cipher = FramedCipher::new(*hs_keys.c2s, *hs_keys.s2c, true, MAX_HANDSHAKE_FRAME_BYTES);

        // 接收并验证 ServerAuth。
        let (msg_type, server_auth_bytes, server_auth_ct) = cipher.recv_frame_with_ct(stream).await?;
        if msg_type == MSG_CLOSE {
            let reason = server_auth_bytes
                .first()
                .and_then(|b| CloseReason::try_from_u8(*b))
                .unwrap_or(CloseReason::ProtocolError);
            return Err(TransportError::RemoteClosed(reason));
        }
        if msg_type != MSG_SERVER_AUTH {
            let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
            return Err(TransportError::InvalidHandshake);
        }
        let server_auth: AuthPayload = serde_json::from_slice(&server_auth_bytes)
            .map_err(|_| TransportError::InvalidHandshake)?;
        let (peer_pk, _) = match validate_peer_auth(ctx, &server_auth, SIG_SERVER_AUTH_PREFIX, &h1) {
            Ok(v) => v,
            Err((err, reason)) => {
                let _ = cipher.send_close(stream, reason).await;
                return Err(err);
            }
        };

        let h2 = sha256_parts(&[&h1, &server_auth_ct]);
        let sig_msg = auth_sig_message(
            SIG_CLIENT_AUTH_PREFIX,
            &h2,
            LAN_PROTOCOL_VERSION,
            ctx.self_device_id,
            ctx.space_id,
            ctx.key_epoch,
        );
        let sig = ctx
            .device_keypair
            .sign(&sig_msg)
            .map_err(|_| TransportError::Crypto)?;
        let client_auth = AuthPayload {
            protocol_version: LAN_PROTOCOL_VERSION,
            device_id: ctx.self_device_id,
            space_id: ctx.space_id,
            key_epoch: ctx.key_epoch,
            ed25519_sig_b64: encode_base64_standard(&sig),
            listen_port: ctx.listen_port.filter(|p| *p != 0),
        };
        let client_auth_bytes =
            serde_json::to_vec(&client_auth).map_err(|_| TransportError::InvalidHandshake)?;
        let client_auth_ct = cipher
            .send_frame_with_ct(stream, MSG_CLIENT_AUTH, &client_auth_bytes)
            .await?;

        // 等待 Server 确认（AUTH_OK 或 Close(Busy/Revoked/KeyEpochMismatch)）。
        let (ack_type, ack_payload) = cipher.recv_frame(stream).await?;
        if ack_type == MSG_CLOSE {
            let reason = ack_payload
                .first()
                .and_then(|b| CloseReason::try_from_u8(*b))
                .unwrap_or(CloseReason::ProtocolError);
            return Err(TransportError::RemoteClosed(reason));
        }
        if ack_type != MSG_AUTH_OK || !ack_payload.is_empty() {
            let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
            return Err(TransportError::InvalidHandshake);
        }

        let h3 = sha256_parts(&[&h2, &client_auth_ct]);
        let app_keys = derive_lan_session_keys(
            LanSessionStage::App,
            &h3,
            &dh_ss,
            Some(&*ctx.root_key),
            ctx.space_id,
            ctx.key_epoch,
        )
        .map_err(|_| TransportError::Crypto)?;
        // 切换至应用态密钥并将 seq 重置为 0。
        cipher.switch_to_app_keys(&app_keys, true, MAX_DATA_FRAME_BYTES);

        Ok(AuthenticatedSession {
            cipher,
            peer_device_id: server_auth.device_id,
            peer_pubkey: peer_pk,
            space_id: ctx.space_id,
            key_epoch: ctx.key_epoch,
            peer_listen_port: server_auth.listen_port.filter(|p| *p != 0),
        })
    })
    .await
    .map_err(|_| TransportError::Timeout)?
}

/// 在任意异步字节流上执行 `mode=0x01` Server 端双向认证握手。
///
/// `client_hello` 为已由 [`read_initial_hello_frame`] 读出的 `92B` `ClientHello`。
/// `can_accept_sync` 在验证完 `ClientAuth` 后调用（如返回 `Some(CloseReason::Busy)` 则立即发送 `Close(Busy)` 拒连）。
pub async fn server_handshake_sync<S, F>(
    stream: &mut S,
    client_hello: &[u8],
    ctx: &HandshakeContext,
    now_unix_secs: u64,
    can_accept_sync: F,
) -> Result<AuthenticatedSession, TransportError>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnOnce(DeviceId) -> Option<CloseReason>,
{
    timeout(HANDSHAKE_TIMEOUT, async {
        if client_hello.len() != CLIENT_HELLO_SYNC_LEN {
            return Err(TransportError::InvalidHandshake);
        }
        if &client_hello[0..8] != HELLO_MAGIC {
            return Err(TransportError::InvalidHandshake);
        }
        let version = u16::from_be_bytes([client_hello[8], client_hello[9]]);
        if version != HELLO_VERSION {
            return Err(TransportError::UnsupportedVersion);
        }
        if client_hello[10] != HELLO_MODE_SYNC || client_hello[11] != 0 {
            return Err(TransportError::InvalidHandshake);
        }
        let eph_pub_c: [u8; 32] = client_hello[12..44]
            .try_into()
            .map_err(|_| TransportError::InvalidHandshake)?;
        let nonce_c: [u8; 32] = client_hello[44..76]
            .try_into()
            .map_err(|_| TransportError::InvalidHandshake)?;
        let proof: [u8; 16] = client_hello[76..92]
            .try_into()
            .map_err(|_| TransportError::InvalidHandshake)?;

        // 前置 space_tag_proof 拦截（错空间或旧纪元在分配临时密钥前直接断开）。
        if !verify_space_tag_proof(&ctx.discovery_key, now_unix_secs, &eph_pub_c, &nonce_c, &proof)
        {
            return Err(TransportError::SpaceTagProofRejected);
        }

        let (sk_s, eph_pub_s) = generate_ephemeral_x25519()?;
        let nonce_s = random_bytes::<32>().map_err(|_| TransportError::Crypto)?;

        let mut server_hello = [0u8; SERVER_HELLO_SYNC_LEN];
        server_hello[0..32].copy_from_slice(&eph_pub_s);
        server_hello[32..64].copy_from_slice(&nonce_s);
        write_raw_frame(stream, &server_hello, MAX_HANDSHAKE_FRAME_BYTES).await?;

        let dh_ss = x25519_agree(sk_s, &eph_pub_c)?;
        let h1 = sha256_parts(&[HS_HASH_PREFIX, client_hello, &eph_pub_s, &nonce_s]);
        let hs_keys = derive_lan_session_keys(
            LanSessionStage::Handshake,
            &h1,
            &dh_ss,
            None,
            ctx.space_id,
            ctx.key_epoch,
        )
        .map_err(|_| TransportError::Crypto)?;

        let mut cipher = FramedCipher::new(*hs_keys.c2s, *hs_keys.s2c, false, MAX_HANDSHAKE_FRAME_BYTES);

        let sig_msg = auth_sig_message(
            SIG_SERVER_AUTH_PREFIX,
            &h1,
            LAN_PROTOCOL_VERSION,
            ctx.self_device_id,
            ctx.space_id,
            ctx.key_epoch,
        );
        let sig = ctx
            .device_keypair
            .sign(&sig_msg)
            .map_err(|_| TransportError::Crypto)?;
        let server_auth = AuthPayload {
            protocol_version: LAN_PROTOCOL_VERSION,
            device_id: ctx.self_device_id,
            space_id: ctx.space_id,
            key_epoch: ctx.key_epoch,
            ed25519_sig_b64: encode_base64_standard(&sig),
            listen_port: ctx.listen_port.filter(|p| *p != 0),
        };
        let server_auth_bytes =
            serde_json::to_vec(&server_auth).map_err(|_| TransportError::InvalidHandshake)?;
        let server_auth_ct = cipher
            .send_frame_with_ct(stream, MSG_SERVER_AUTH, &server_auth_bytes)
            .await?;

        let h2 = sha256_parts(&[&h1, &server_auth_ct]);
        let (msg_type, client_auth_bytes, client_auth_ct) = cipher.recv_frame_with_ct(stream).await?;
        if msg_type == MSG_CLOSE {
            let reason = client_auth_bytes
                .first()
                .and_then(|b| CloseReason::try_from_u8(*b))
                .unwrap_or(CloseReason::ProtocolError);
            return Err(TransportError::RemoteClosed(reason));
        }
        if msg_type != MSG_CLIENT_AUTH {
            let _ = cipher.send_close(stream, CloseReason::ProtocolError).await;
            return Err(TransportError::InvalidHandshake);
        }
        let client_auth: AuthPayload = serde_json::from_slice(&client_auth_bytes)
            .map_err(|_| TransportError::InvalidHandshake)?;
        let (peer_pk, _) = match validate_peer_auth(ctx, &client_auth, SIG_CLIENT_AUTH_PREFIX, &h2) {
            Ok(v) => v,
            Err((err, reason)) => {
                let _ = cipher.send_close(stream, reason).await;
                return Err(err);
            }
        };

        if let Some(reject_reason) = can_accept_sync(client_auth.device_id) {
            let _ = cipher.send_close(stream, reject_reason).await;
            return Err(TransportError::RemoteClosed(reject_reason));
        }

        cipher.send_frame(stream, MSG_AUTH_OK, &[]).await?;

        let h3 = sha256_parts(&[&h2, &client_auth_ct]);
        let app_keys = derive_lan_session_keys(
            LanSessionStage::App,
            &h3,
            &dh_ss,
            Some(&*ctx.root_key),
            ctx.space_id,
            ctx.key_epoch,
        )
        .map_err(|_| TransportError::Crypto)?;
        // 切换至应用态密钥并将 seq 重置为 0。
        cipher.switch_to_app_keys(&app_keys, false, MAX_DATA_FRAME_BYTES);

        Ok(AuthenticatedSession {
            cipher,
            peer_device_id: client_auth.device_id,
            peer_pubkey: peer_pk,
            space_id: ctx.space_id,
            key_epoch: ctx.key_epoch,
            peer_listen_port: client_auth.listen_port.filter(|p| *p != 0),
        })
    })
    .await
    .map_err(|_| TransportError::Timeout)?
}

/// 双端互连 Glare 破僵裁决（`device_id` 原始 16B 字节序较大的一侧保留主动出站 Client 会话）。
pub fn glare_should_keep_outbound(self_device_id: DeviceId, peer_device_id: DeviceId) -> bool {
    self_device_id.as_bytes() > peer_device_id.as_bytes()
}

/// 入站连接分类。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InboundSlotKind {
    PreAuth,
    Sync,
    Pair,
}

#[derive(Default)]
struct LimiterInner {
    global: usize,
    pre_auth: usize,
    active_sync: usize,
    active_pair: usize,
    per_ip: HashMap<IpAddr, usize>,
}

/// 入站并发硬上限控制器（全局 8 = 4 同步 + 1 配对 + 3 预认证，单 IP 上限 2）。
#[derive(Clone, Default)]
pub struct InboundLimiter {
    inner: Arc<Mutex<LimiterInner>>,
}

impl InboundLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    /// 尝试获取一个入站 `PreAuth` 槽位（校验全局 8、单 IP 2 与 `pre_auth < 3`）。
    pub fn try_acquire_pre_auth(&self, ip: IpAddr) -> Option<InboundGuard> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let ip_count = g.per_ip.get(&ip).copied().unwrap_or(0);
        if g.global >= MAX_GLOBAL_INBOUND || g.pre_auth >= MAX_PRE_AUTH || ip_count >= MAX_PER_IP_CONNS {
            return None;
        }
        g.global += 1;
        g.pre_auth += 1;
        *g.per_ip.entry(ip).or_insert(0) += 1;
        Some(InboundGuard {
            limiter: self.clone(),
            ip,
            kind: InboundSlotKind::PreAuth,
        })
    }

    /// 将 `PreAuth` 槽位提升为 `Sync`（最多 4）或 `Pair`（最多 1）。
    pub fn try_promote(&self, guard: &mut InboundGuard, target: InboundSlotKind) -> bool {
        if guard.kind != InboundSlotKind::PreAuth || target == InboundSlotKind::PreAuth {
            return false;
        }
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match target {
            InboundSlotKind::Sync => {
                if g.active_sync >= MAX_ACTIVE_SYNC {
                    return false;
                }
                g.pre_auth -= 1;
                g.active_sync += 1;
            }
            InboundSlotKind::Pair => {
                if g.active_pair >= MAX_ACTIVE_PAIR {
                    return false;
                }
                g.pre_auth -= 1;
                g.active_pair += 1;
            }
            InboundSlotKind::PreAuth => unreachable!(),
        }
        guard.kind = target;
        true
    }
}

/// RAII 入站槽位守卫。
pub struct InboundGuard {
    limiter: InboundLimiter,
    ip: IpAddr,
    kind: InboundSlotKind,
}

impl Drop for InboundGuard {
    fn drop(&mut self) {
        let mut g = self.limiter.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.global = g.global.saturating_sub(1);
        match self.kind {
            InboundSlotKind::PreAuth => g.pre_auth = g.pre_auth.saturating_sub(1),
            InboundSlotKind::Sync => g.active_sync = g.active_sync.saturating_sub(1),
            InboundSlotKind::Pair => g.active_pair = g.active_pair.saturating_sub(1),
        }
        if let Some(cnt) = g.per_ip.get_mut(&self.ip) {
            if *cnt <= 1 {
                g.per_ip.remove(&self.ip);
            } else {
                *cnt -= 1;
            }
        }
    }
}
