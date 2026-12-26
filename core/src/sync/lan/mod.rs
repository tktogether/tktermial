//! Phase 3 局域网同步协议层（平台无关，供桌面 `src-tauri/` 与未来 Android 复用）。
//!
//! 模块划分：
//! - [`peers`]：`lan_peers.json` schema v1 本地配对设备存储与 `lan_config_epoch`；
//! - [`discovery`]：受控 UDP 组播 `64B` 时间窗轮换信标、`space_tag_proof` 与限速缓存；
//! - [`pairing`]：每连接新鲜 X25519 + Commit-Reveal + AEAD 隧道内 `P1..P6` + 双屏 SAS 状态机；
//! - [`transport`]：`XChaCha20-Poly1305` 分帧 TCP、3 消息双向认证握手、`CloseReason` 与 glare 破僵；
//! - [`exchange`]：同步交换帧编解码（`0x10..=0x15`）、`0x13` 二进制编码与 `vault_locked` 过滤。

pub mod discovery;
pub mod exchange;
pub mod pairing;
pub mod peers;
pub mod transport;

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::{SystemTime, UNIX_EPOCH};

use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};

/// 局域网同步与配对协议版本。
pub const LAN_PROTOCOL_VERSION: u16 = 1;
/// 默认局域网 TCP / UDP 监听端口。
pub const LAN_DEFAULT_LISTEN_PORT: u16 = 47890;

/// 当前 Unix 秒时间戳。
pub fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// 当前 Unix 毫秒时间戳。
pub fn unix_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}

/// 计算 SHA-256 摘要（拼接多段输入）。
pub(crate) fn sha256_parts(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

/// 计算 HMAC-SHA256（拼接多段输入；`hmac 0.13` 启用 `zeroize` feature）。
pub(crate) fn hmac_sha256_parts(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key)
        .expect("HMAC-SHA256 accepts any key length");
    for part in parts {
        mac.update(part);
    }
    let bytes = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    out
}

/// 严格判断 IPv4 是否属于允许的受控局域网地址范围（RFC 1918 私网 / 链路本地 / 可选 loopback）。
pub fn is_allowed_lan_ipv4(ip: Ipv4Addr, allow_loopback_test: bool) -> bool {
    if ip.is_unspecified() || ip.is_broadcast() || ip.is_multicast() {
        return false;
    }
    if ip.is_loopback() {
        return allow_loopback_test;
    }
    ip.is_private() || ip.is_link_local()
}

/// 严格判断 IPv6 是否属于允许的受控局域网地址范围（ULA `fc00::/7` / 链路本地 `fe80::/10` / 可选 loopback）。
pub fn is_allowed_lan_ipv6(ip: Ipv6Addr, allow_loopback_test: bool) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_allowed_lan_ipv4(v4, allow_loopback_test);
    }
    if ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    if ip.is_loopback() {
        return allow_loopback_test;
    }
    let octets = ip.octets();
    let is_ula = (octets[0] & 0xfe) == 0xfc;
    let is_link_local = octets[0] == 0xfe && (octets[1] & 0xc0) == 0x80;
    is_ula || is_link_local
}

/// 严格判断 IP 是否允许用于局域网 UDP 信标与 TCP 直连（拒绝公网与未指定地址）。
pub fn is_allowed_lan_ip(ip: IpAddr, allow_loopback_test: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => is_allowed_lan_ipv4(v4, allow_loopback_test),
        IpAddr::V6(v6) => is_allowed_lan_ipv6(v6, allow_loopback_test),
    }
}

/// 校验局域网监听/目标端口是否合法（非零；非测试态须 `>= 1024`）。
pub fn is_valid_lan_port(port: u16, allow_loopback_test: bool) -> bool {
    port != 0 && (allow_loopback_test || port >= 1024)
}
