//! 受控 UDP 组播发现信标（固定 `64B` 线格式、零敏感字段、`300s` 时间窗轮换与防洪泛）。
//!
//! 安全纪律：
//! - 严禁广播主机名、OS 用户名、显示名、凭证、固定 `space_id`、`device_id` 或公钥；
//! - 仅使用**当前 `key_epoch`** 派生的 `discovery_key`；
//! - 接收端容错 `window_id - 1 ..= window_id + 1`（合法信标最长可重放 `15 min`）；
//! - 拒收非零 `reserved`、未知 `flags`、错误长度（收包缓冲 `512B`）、公网/未指定 IP；
//! - 令牌桶 Map 硬上限 `256` 条、发现缓存硬上限 `64` 条（按 `(source_ip, tcp_port)` 去重淘汰）。

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4, SocketAddrV6};
use std::time::Instant;

use socket2::{Domain, Protocol, Socket, Type};
use tokio::net::UdpSocket;

use crate::credentials::constant_time_eq;
use crate::sync::lan::{hmac_sha256_parts, is_allowed_lan_ip, is_valid_lan_port};
use crate::sync::model::DeviceId;

/// 发现信标固定魔数（8B）。
pub const BEACON_MAGIC: &[u8; 8] = b"TKLAN1\0\0";
/// 发现信标协议版本。
pub const BEACON_VERSION: u16 = 1;
/// 发现信标固定线长度（64B）。
pub const BEACON_LEN: usize = 64;
/// 发现信标收包缓冲硬上限（512B）。
pub const BEACON_RECV_BUF_LEN: usize = 512;

/// 标志位：`bit 0 = pairing_open`。
pub const BEACON_FLAG_PAIRING_OPEN: u16 = 0x0001;
/// 标志位：`bit 1 = sync_ready`。
pub const BEACON_FLAG_SYNC_READY: u16 = 0x0002;
/// 已定义标志位掩码（其余位必须为 0）。
pub const BEACON_KNOWN_FLAGS_MASK: u16 = BEACON_FLAG_PAIRING_OPEN | BEACON_FLAG_SYNC_READY;

/// 时间窗口长度（300s = 5 min）。
pub const BEACON_WINDOW_SECS: u64 = 300;
/// IPv4 链路本地管理范围组播地址（TTL = 1）。
pub const MULTICAST_V4_ADDR: Ipv4Addr = Ipv4Addr::new(239, 255, 77, 84);
/// IPv6 链路本地组播地址（hops = 1）。
pub const MULTICAST_V6_ADDR: Ipv6Addr = Ipv6Addr::new(0xff02, 0, 0, 0, 0, 0, 0x746b, 0x7379);
/// 默认发现 UDP 端口。
pub const DEFAULT_DISCOVERY_PORT: u16 = 47890;

/// 单源 IP 令牌桶窗口（秒）。
pub const IP_BUCKET_WINDOW_SECS: f64 = 10.0;
/// 单源 IP 令牌桶容量（10 包 / 10s）。
pub const IP_BUCKET_CAPACITY: f64 = 10.0;
/// 单源 IP 令牌桶跟踪表硬上限（防内存 DoS）。
pub const MAX_RATE_LIMIT_IPS: usize = 256;
/// 全局收包速率上限（100 包 / s）。
pub const GLOBAL_RECV_LIMIT_PER_SEC: f64 = 100.0;
/// 已发现对端缓存硬上限。
pub const MAX_DISCOVERED_PEERS: usize = 64;
/// 已发现对端缓存 TTL（90s）。
pub const DISCOVERED_PEER_TTL_MS: i64 = 90_000;

/// 稳态信标发送间隔（15s）与抖动幅度（±2s）。
pub const BEACON_STEADY_INTERVAL_SECS: u64 = 15;
pub const BEACON_STEADY_JITTER_SECS: u64 = 2;

/// 发现协议错误（固定短语）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DiscoveryError {
    #[error("lan discovery: invalid beacon")]
    InvalidBeacon,
    #[error("lan discovery: disallowed address")]
    DisallowedAddress,
    #[error("lan discovery: invalid port")]
    InvalidPort,
    #[error("lan discovery: socket error")]
    Socket,
}

/// 由 Unix 秒时间戳计算 300s 时间窗口编号。
pub fn beacon_window_id(unix_secs: u64) -> u64 {
    unix_secs / BEACON_WINDOW_SECS
}

/// 计算时间窗轮换 `space_tag`（16B）。
pub fn compute_space_tag(discovery_key: &[u8; 32], window_id: u64) -> [u8; 16] {
    let win_be = window_id.to_be_bytes();
    let full = hmac_sha256_parts(discovery_key, &[b"tag\0", &win_be]);
    let mut out = [0u8; 16];
    out.copy_from_slice(&full[..16]);
    out
}

/// 计算时间窗盲化 `peer_hint`（16B）。
pub fn compute_peer_hint(
    discovery_key: &[u8; 32],
    window_id: u64,
    device_id: DeviceId,
) -> [u8; 16] {
    let win_be = window_id.to_be_bytes();
    let full = hmac_sha256_parts(
        discovery_key,
        &[b"peer\0", &win_be, device_id.as_bytes().as_slice()],
    );
    let mut out = [0u8; 16];
    out.copy_from_slice(&full[..16]);
    out
}

/// 计算信标前 48 字节的截断 HMAC-SHA256（16B）。
pub fn compute_beacon_mac(
    discovery_key: &[u8; 32],
    window_id: u64,
    prefix_48: &[u8; 48],
) -> [u8; 16] {
    let win_be = window_id.to_be_bytes();
    let full = hmac_sha256_parts(discovery_key, &[b"mac\0", &win_be, prefix_48]);
    let mut out = [0u8; 16];
    out.copy_from_slice(&full[..16]);
    out
}

/// 计算稳态 TCP `ClientHello`（`mode = 0x01`）的 `space_tag_proof`（16B）。
pub fn compute_space_tag_proof(
    discovery_key: &[u8; 32],
    window_id: u64,
    eph_pub_c: &[u8; 32],
    nonce_c: &[u8; 32],
) -> [u8; 16] {
    let win_be = window_id.to_be_bytes();
    let full = hmac_sha256_parts(discovery_key, &[b"hello\0", &win_be, eph_pub_c, nonce_c]);
    let mut out = [0u8; 16];
    out.copy_from_slice(&full[..16]);
    out
}

/// 在 `window_id - 1 ..= window_id + 1` 容错窗口内常量时间验证 `space_tag_proof`。
pub fn verify_space_tag_proof(
    discovery_key: &[u8; 32],
    now_unix_secs: u64,
    eph_pub_c: &[u8; 32],
    nonce_c: &[u8; 32],
    proof: &[u8; 16],
) -> bool {
    let center = beacon_window_id(now_unix_secs);
    let mut matched = false;
    for w in candidate_windows(center) {
        let expected = compute_space_tag_proof(discovery_key, w, eph_pub_c, nonce_c);
        if constant_time_eq(&expected, proof) {
            matched = true;
        }
    }
    matched
}

fn candidate_windows(center: u64) -> [u64; 3] {
    [
        center.saturating_sub(1),
        center,
        center.saturating_add(1),
    ]
}

/// 已通过完整性与时间窗校验的信标。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DecodedBeacon {
    pub flags: u16,
    pub tcp_port: u16,
    pub space_tag: [u8; 16],
    pub peer_hint: [u8; 16],
    pub matched_window_id: u64,
}

/// 编码固定 `64B` 受控 UDP 组播信标（零敏感字段）。
pub fn encode_beacon(
    discovery_key: &[u8; 32],
    device_id: DeviceId,
    flags: u16,
    tcp_port: u16,
    window_id: u64,
    allow_loopback_test: bool,
) -> Result<[u8; BEACON_LEN], DiscoveryError> {
    if flags & !BEACON_KNOWN_FLAGS_MASK != 0 {
        return Err(DiscoveryError::InvalidBeacon);
    }
    if !is_valid_lan_port(tcp_port, allow_loopback_test) {
        return Err(DiscoveryError::InvalidPort);
    }
    let space_tag = compute_space_tag(discovery_key, window_id);
    let peer_hint = compute_peer_hint(discovery_key, window_id, device_id);

    let mut buf = [0u8; BEACON_LEN];
    buf[0..8].copy_from_slice(BEACON_MAGIC);
    buf[8..10].copy_from_slice(&BEACON_VERSION.to_be_bytes());
    buf[10..12].copy_from_slice(&flags.to_be_bytes());
    buf[12..14].copy_from_slice(&tcp_port.to_be_bytes());
    buf[14..16].copy_from_slice(&0u16.to_be_bytes()); // reserved = 0
    buf[16..32].copy_from_slice(&space_tag);
    buf[32..48].copy_from_slice(&peer_hint);

    let prefix: &[u8; 48] = buf[0..48].try_into().expect("fixed slice 48");
    let mac = compute_beacon_mac(discovery_key, window_id, prefix);
    buf[48..64].copy_from_slice(&mac);
    Ok(buf)
}

/// 解码并校验收到的信标。
///
/// 返回 `Ok(None)` 表示是本机自身回声（被抑制）；返回 `Err` 表示畸形/未知标志/非零保留字段/MAC 或标签不匹配。
pub fn decode_and_verify_beacon(
    bytes: &[u8],
    discovery_key: &[u8; 32],
    self_device_id: DeviceId,
    now_unix_secs: u64,
    allow_loopback_test: bool,
) -> Result<Option<DecodedBeacon>, DiscoveryError> {
    if bytes.len() != BEACON_LEN {
        return Err(DiscoveryError::InvalidBeacon);
    }
    if &bytes[0..8] != BEACON_MAGIC {
        return Err(DiscoveryError::InvalidBeacon);
    }
    let version = u16::from_be_bytes([bytes[8], bytes[9]]);
    if version != BEACON_VERSION {
        return Err(DiscoveryError::InvalidBeacon);
    }
    let flags = u16::from_be_bytes([bytes[10], bytes[11]]);
    if flags & !BEACON_KNOWN_FLAGS_MASK != 0 {
        return Err(DiscoveryError::InvalidBeacon);
    }
    let tcp_port = u16::from_be_bytes([bytes[12], bytes[13]]);
    if !is_valid_lan_port(tcp_port, allow_loopback_test) {
        return Err(DiscoveryError::InvalidPort);
    }
    let reserved = u16::from_be_bytes([bytes[14], bytes[15]]);
    if reserved != 0 {
        return Err(DiscoveryError::InvalidBeacon);
    }

    let space_tag: [u8; 16] = bytes[16..32].try_into().expect("fixed slice 16");
    let peer_hint: [u8; 16] = bytes[32..48].try_into().expect("fixed slice 16");
    let prefix_48: [u8; 48] = bytes[0..48].try_into().expect("fixed slice 48");
    let mac: [u8; 16] = bytes[48..64].try_into().expect("fixed slice 16");

    let center = beacon_window_id(now_unix_secs);
    let mut matched_window: Option<u64> = None;
    for w in candidate_windows(center) {
        let expected_tag = compute_space_tag(discovery_key, w);
        let expected_mac = compute_beacon_mac(discovery_key, w, &prefix_48);
        let tag_ok = constant_time_eq(&space_tag, &expected_tag);
        let mac_ok = constant_time_eq(&mac, &expected_mac);
        if tag_ok && mac_ok && matched_window.is_none() {
            matched_window = Some(w);
        }
    }
    let Some(matched_window_id) = matched_window else {
        return Err(DiscoveryError::InvalidBeacon);
    };

    // 抑制本机自身回声（覆盖 3 个容错窗口）。
    for w in candidate_windows(center) {
        let self_hint = compute_peer_hint(discovery_key, w, self_device_id);
        if constant_time_eq(&peer_hint, &self_hint) {
            return Ok(None);
        }
    }

    Ok(Some(DecodedBeacon {
        flags,
        tcp_port,
        space_tag,
        peer_hint,
        matched_window_id,
    }))
}

#[derive(Clone, Copy, Debug)]
struct TokenBucket {
    tokens: f64,
    last_refill: Instant,
    last_seen: Instant,
}

impl TokenBucket {
    fn new(capacity: f64, now: Instant) -> Self {
        Self {
            tokens: capacity,
            last_refill: now,
            last_seen: now,
        }
    }

    fn take(&mut self, capacity: f64, refill_per_sec: f64, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.last_refill).as_secs_f64();
        if elapsed > 0.0 {
            self.tokens = (self.tokens + elapsed * refill_per_sec).min(capacity);
            self.last_refill = now;
        }
        self.last_seen = now;
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

/// 发现信标接收限速器（单源 IP 令牌桶 `≤10/10s`、Map 上限 `256` + 全局 `≤100/s`）。
pub struct BeaconRateLimiter {
    global: TokenBucket,
    per_ip: HashMap<IpAddr, TokenBucket>,
}

impl BeaconRateLimiter {
    pub fn new(now: Instant) -> Self {
        Self {
            global: TokenBucket::new(GLOBAL_RECV_LIMIT_PER_SEC, now),
            per_ip: HashMap::new(),
        }
    }

    /// 判断是否允许处理来自 `src_ip` 的一包信标。
    pub fn allow(&mut self, src_ip: IpAddr, now: Instant) -> bool {
        if !self.global.take(GLOBAL_RECV_LIMIT_PER_SEC, GLOBAL_RECV_LIMIT_PER_SEC, now) {
            return false;
        }
        let refill_per_sec = IP_BUCKET_CAPACITY / IP_BUCKET_WINDOW_SECS;
        if !self.per_ip.contains_key(&src_ip) && self.per_ip.len() >= MAX_RATE_LIMIT_IPS {
            // 先清理已闲置满一个窗口的条目，仍满额则淘汰最久未活跃 IP。
            let stale_secs = IP_BUCKET_WINDOW_SECS;
            self.per_ip
                .retain(|_, b| now.saturating_duration_since(b.last_seen).as_secs_f64() < stale_secs);
            if self.per_ip.len() >= MAX_RATE_LIMIT_IPS
                && let Some(oldest_ip) = self
                    .per_ip
                    .iter()
                    .min_by_key(|(_, b)| b.last_seen)
                    .map(|(ip, _)| *ip)
            {
                self.per_ip.remove(&oldest_ip);
            }
        }
        let bucket = self
            .per_ip
            .entry(src_ip)
            .or_insert_with(|| TokenBucket::new(IP_BUCKET_CAPACITY, now));
        bucket.take(IP_BUCKET_CAPACITY, refill_per_sec, now)
    }

    /// 当前跟踪的单源 IP 数量（供测试断言硬上限 `<= 256`）。
    pub fn tracked_ip_count(&self) -> usize {
        self.per_ip.len()
    }
}

/// 已发现的局域网候选对端条目（零敏感信息）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DiscoveredPeer {
    pub source_ip: IpAddr,
    pub tcp_port: u16,
    pub peer_hint: [u8; 16],
    pub flags: u16,
    pub first_seen_unix_ms: i64,
    pub last_seen_unix_ms: i64,
}

/// 已发现对端缓存（按 `(source_ip, tcp_port)` 去重、TTL `90s`、上限 `64` 条）。
#[derive(Default)]
pub struct DiscoveryCache {
    peers: HashMap<(IpAddr, u16), DiscoveredPeer>,
}

impl DiscoveryCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// 插入或刷新一条发现记录。返回 `true` 表示由离线/未见转为在线（上线边沿，供 `auto_sync` 使用）。
    pub fn upsert(
        &mut self,
        source_ip: IpAddr,
        tcp_port: u16,
        peer_hint: [u8; 16],
        flags: u16,
        now_unix_ms: i64,
    ) -> bool {
        self.prune_expired(now_unix_ms);
        let key = (source_ip, tcp_port);
        if let Some(existing) = self.peers.get_mut(&key) {
            existing.peer_hint = peer_hint;
            existing.flags = flags;
            existing.last_seen_unix_ms = now_unix_ms;
            return false;
        }
        if self.peers.len() >= MAX_DISCOVERED_PEERS
            && let Some(oldest_key) = self
                .peers
                .iter()
                .min_by_key(|(_, p)| p.last_seen_unix_ms)
                .map(|(k, _)| *k)
        {
            self.peers.remove(&oldest_key);
        }
        self.peers.insert(
            key,
            DiscoveredPeer {
                source_ip,
                tcp_port,
                peer_hint,
                flags,
                first_seen_unix_ms: now_unix_ms,
                last_seen_unix_ms: now_unix_ms,
            },
        );
        true
    }

    /// 清理超过 `DISCOVERED_PEER_TTL_MS`（90s）未刷新的条目。
    pub fn prune_expired(&mut self, now_unix_ms: i64) {
        self.peers
            .retain(|_, p| now_unix_ms.saturating_sub(p.last_seen_unix_ms) < DISCOVERED_PEER_TTL_MS);
    }

    /// 清理过期条目并返回当前活跃列表（按 `last_seen_unix_ms` 倒序）。
    pub fn list(&mut self, now_unix_ms: i64) -> Vec<DiscoveredPeer> {
        self.prune_expired(now_unix_ms);
        let mut out: Vec<DiscoveredPeer> = self.peers.values().copied().collect();
        out.sort_by_key(|a| std::cmp::Reverse(a.last_seen_unix_ms));
        out
    }

    pub fn len(&self) -> usize {
        self.peers.len()
    }

    pub fn is_empty(&self) -> bool {
        self.peers.is_empty()
    }
}

/// 创建受控 IPv4 组播 UDP socket（`TTL = 1`、`multicast_loop_v4 = allow_loopback_test`）。
pub fn bind_multicast_v4(
    bind_ip: Ipv4Addr,
    port: u16,
    allow_loopback_test: bool,
) -> Result<UdpSocket, DiscoveryError> {
    if !is_allowed_lan_ip(IpAddr::V4(bind_ip), allow_loopback_test) {
        return Err(DiscoveryError::DisallowedAddress);
    }
    if !is_valid_lan_port(port, allow_loopback_test) {
        return Err(DiscoveryError::InvalidPort);
    }
    let sock = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))
        .map_err(|_| DiscoveryError::Socket)?;
    sock.set_reuse_address(true)
        .map_err(|_| DiscoveryError::Socket)?;
    sock.set_multicast_ttl_v4(1)
        .map_err(|_| DiscoveryError::Socket)?;
    sock.set_multicast_loop_v4(allow_loopback_test)
        .map_err(|_| DiscoveryError::Socket)?;
    sock.set_nonblocking(true)
        .map_err(|_| DiscoveryError::Socket)?;
    sock.bind(&SocketAddrV4::new(bind_ip, port).into())
        .map_err(|_| DiscoveryError::Socket)?;
    let std_sock: std::net::UdpSocket = sock.into();
    let udp = UdpSocket::from_std(std_sock).map_err(|_| DiscoveryError::Socket)?;
    udp.join_multicast_v4(MULTICAST_V4_ADDR, bind_ip)
        .map_err(|_| DiscoveryError::Socket)?;
    Ok(udp)
}

/// 创建受控 IPv6 组播 UDP socket（经 `socket2::Socket::set_multicast_hops_v6(1)` 设置跳数上限）。
pub fn bind_multicast_v6(
    bind_ip: Ipv6Addr,
    interface_index: u32,
    port: u16,
    allow_loopback_test: bool,
) -> Result<UdpSocket, DiscoveryError> {
    if !is_allowed_lan_ip(IpAddr::V6(bind_ip), allow_loopback_test) {
        return Err(DiscoveryError::DisallowedAddress);
    }
    if !is_valid_lan_port(port, allow_loopback_test) {
        return Err(DiscoveryError::InvalidPort);
    }
    let sock = Socket::new(Domain::IPV6, Type::DGRAM, Some(Protocol::UDP))
        .map_err(|_| DiscoveryError::Socket)?;
    sock.set_only_v6(true).map_err(|_| DiscoveryError::Socket)?;
    sock.set_reuse_address(true)
        .map_err(|_| DiscoveryError::Socket)?;
    sock.set_multicast_hops_v6(1)
        .map_err(|_| DiscoveryError::Socket)?;
    sock.set_multicast_loop_v6(allow_loopback_test)
        .map_err(|_| DiscoveryError::Socket)?;
    sock.set_nonblocking(true)
        .map_err(|_| DiscoveryError::Socket)?;
    sock.bind(&SocketAddrV6::new(bind_ip, port, 0, interface_index).into())
        .map_err(|_| DiscoveryError::Socket)?;
    let std_sock: std::net::UdpSocket = sock.into();
    let udp = UdpSocket::from_std(std_sock).map_err(|_| DiscoveryError::Socket)?;
    udp.join_multicast_v6(&MULTICAST_V6_ADDR, interface_index)
        .map_err(|_| DiscoveryError::Socket)?;
    Ok(udp)
}

/// 关闭前尽力退出 IPv4 组播组。
pub fn leave_multicast_v4(socket: &UdpSocket, iface: Ipv4Addr) {
    let _ = socket.leave_multicast_v4(MULTICAST_V4_ADDR, iface);
}

/// 关闭前尽力退出 IPv6 组播组。
pub fn leave_multicast_v6(socket: &UdpSocket, iface_index: u32) {
    let _ = socket.leave_multicast_v6(&MULTICAST_V6_ADDR, iface_index);
}

/// 校验发送目标为受控 IPv4/IPv6 组播地址（或测试态 loopback）。
pub fn validate_beacon_send_target(
    target: SocketAddr,
    allow_loopback_test: bool,
) -> Result<(), DiscoveryError> {
    match target.ip() {
        IpAddr::V4(v4) if v4 == MULTICAST_V4_ADDR => Ok(()),
        IpAddr::V6(v6) if v6 == MULTICAST_V6_ADDR => Ok(()),
        ip if allow_loopback_test && ip.is_loopback() => Ok(()),
        _ => Err(DiscoveryError::DisallowedAddress),
    }
}
