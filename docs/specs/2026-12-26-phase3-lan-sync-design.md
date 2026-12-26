# Phase 3：局域网自动发现与 6 位配对码直连同步架构设计

- 日期：2026-12-26
- 版本：**Rev.2**（闭环独立双门禁审查 **3 High / 7 Medium / 4 Low** 共 14 项 finding）
- 状态：修订完成（待独立复审通过及用户确认 `D-1..D-8` 后启动 TDD）
- 适用平台：Windows（优先交付）；核心协议、加密状态机与传输层保持 `core/` 平台无关，为 Phase 4/5 Android 复用预留
- 前置基线：Phase 2（`G-P2`：WebDAV `03c4408` + S3 `2c5842d` + Gist `65e1860`）已终审合入；`Cargo.lock` 精确 **`722`** `[[package]]`、`app_lock` 门禁精确 **`10 / 149 / 159`**、MSRV **`1.90`**、Rust edition **`2024`**、931 Rust / 2273 UI 测试全绿
- 上位规范：[2026-11-24-sync-and-android-design.md](./2026-11-24-sync-and-android-design.md)（重点 §5.3–5.5、§6.5、§8.2、§11、§12）
- 参考深度：[2026-12-26-phase2-cloud-backends-design.md](./2026-12-26-phase2-cloud-backends-design.md)（Rev.2）
- 旧阶段纲要：[2026-11-24-phase-3-lan-sync.md](../plans/2026-11-24-phase-3-lan-sync.md)
- 本轮实施计划：[2026-12-26-phase3-lan-sync.md](../plans/2026-12-26-phase3-lan-sync.md)

### Rev.1 → Rev.2 变更摘要

| Finding | 严重度 | 修订要点 | 闭环位置 |
|---|---|---|---|
| **`H-1`** | High | 配对 `(sk_A, e_A, n_A)` 强制**每条入站连接重新生成**（封堵跨连接复用离线刷 SAS）；长期 `ik_*/dev_*` 移入 ephemeral AEAD 隧道；仅 AEAD 解密后的 `P4` 错 PIN 计入全局 3 次销毁；UI 强制提示同时核对 6 位数字与 4 词指纹 | §4.1、§4.2 |
| **`H-2`** | High | 补全 `P1..P6` 精确二进制线格式与长度上限；冻结 `sig_A_init`/`sig_B_init`/`sig_A_sas`/`ConfirmAckA`/`ConfirmAckB` 域分离覆盖字节；固定方向密钥与 nonce `seq`；真正启用 HKDF #10 `purpose = 0x04` 消除死密钥；对齐 Mermaid 图与正文；明确双方收到合法 `P6` 后才落盘 | §2.2、§4.2 |
| **`H-3`** | High | 新增 `CloseReason` 枚举；明确 Server `vault_locked: true` 标志与凭证过滤不误删；明确 Server 非阻塞抢占 `sync_run_in_flight` / 检查 `sync_kdf_in_flight` 冲突返 `Close(Busy)`；新增双端互连 glare 破僵规则 | §5.3、§5.4 |
| **`M-1`** | Medium | 配对强校验 `key_epoch_A == key_epoch_B`、`peer_device_id != self_device_id`、已有 `device_id` 须匹配 `ed25519_pubkey`；明确 `lan_pairing_join` 仅已初始化空间可用；明示 `P1` 不校验 `space_tag_proof` 及权衡 | §4.2 |
| **`M-2`** | Medium | LAN Phase C 强制复用 `resolve_setting_local_revision`（`sync_commands.rs:3993` `I-1`）；冻结 `replica_states` 键格式 `lan:<peer_device_id>` 与 `self_manifest_seq` 跨重启单调持久化 | §5.3 |
| **`M-3`** | Medium | 定义 `auto_sync: true` 精确触发（发现上线边沿、10s 本地变更防抖、30s 单 peer 最小冷却与退避）及与 `sync_set_paused` 的联动语义 | §5.5 |
| **`M-4`** | Medium | 删去无子网掩码的“定向广播兜底”不实承诺；诚实说明 Windows VPN/WSL2/Hyper-V 虚拟网卡下默认组播陷阱，保留受控组播 + 手动 `IP:port` 兜底 | §3.3 |
| **`M-5`** | Medium | 实施计划 Task 2 显式加入更新 `src-tauri/src/commands.rs:19498-19507` `all_cmds`（新增 `lan_sync_commands.rs`） | 计划 Task 2 |
| **`M-6`** | Medium | 修正 `0x13 RecordObjectResp` 为**二进制前缀长度编码**（非 JSON Base64）；数据帧密文+tag 上限修正为 **`16 MiB + 1 KiB`** | §5.1、§5.3 |
| **`M-7`** | Medium | 明确 `lan_config_epoch` 落盘位置（`lan_peers.json` 顶层 + `AppState` `AtomicU64`）与递增时机；`lan_peers_reset_corrupt` 必校验 `ensure_sync_not_running` + 停用 LAN（且 `monotone_revoked_devices` 保留吊销）；补全 LAN 脱敏错误码与 i18n 映射表 | §4.3、§7.3、§8.2 |
| **`L-1`** | Low | 修正 `core/Cargo.toml:40` `socket2 = "0.6"` 无 `features = ["all"]` 声明；注明 IPv6 hops 经 `socket2::Socket::set_multicast_hops_v6(1)`（`socket.rs:1933`） | §2.1、§3.3 |
| **`L-2`** | Low | 点明 `±5 min` 容错导致合法信标可重放 `15 min` 与窗口切换短暂双条目（按 `source_ip:tcp_port` 去重）；拒收非零 `reserved`/未知 `flags`；令牌桶 Map 限 `256` 条与缓存 `64` 条淘汰策略；轮换期信标仅用当前 `key_epoch` | §3.1–3.4 |
| **`L-3`** | Low | 统一 `space_tag_proof` 与旧纪元 `KeyEpochUpgradeRequired`/`EpochRollback` 语义；`ServerAuth`/`ClientAuth` 签名纳入 `protocol_version`、校验 `device_id_c != device_id_s` 及 `manifest.device_registry` 公钥一致；应用态 `seq` 从 `0` 重置、`checked_add(1)` 防溢出、`Close` 后拒收数据帧；`lan_sync_status` 禁回显 `pairingCode`；`allow_loopback_test` 默认关 | §5.1、§5.2、§7.2 |
| **`L-4`** | Low | `lan_peer_revoke` 同步写入 `manifest.revoked_devices`（以便云端传播），说明 `64` 条上限含已吊销条目及归档/清理策略；约束 `on_app_lock()` 仅非阻塞 `watch::send(true)` + 叶子锁擦除（严禁 `.await` `lan_lifecycle_lock` 或 `JoinHandle`） | §4.3、§6.1、§6.3 |

---

## 1. 目标与非目标

### 1.1 目标

1. 在**零新增 `[[package]]`**（`Cargo.lock` 精确维持 **`722`**）的前提下，交付 `ReplicaKind::Lan` 局域网机会副本（受控 UDP 组播自动发现 + 首次 6 位配对码显式双屏确认 + 后续加密直连同步）。
2. 受控 UDP 组播信标仅广播时间窗口轮换的短期 `space_tag` 与盲化 `peer_hint`，**零广播主机名、用户名、真实设备名、凭证、长期固定 `space_id` 或长期固定 `device_id`**。
3. 首次配对采用 **每连接新鲜 ephemeral X25519 + Commit-Reveal + 隧道内长期身份与 6 位 CSPRNG 配对码校验 + 双屏同时核对 6 位数字与 4 词 SAS 指纹**，彻底阻断被动离线爆破与主动 MITM（含跨连接离线刷 SAS 攻击）。
4. 稳态传输采用 **TCP + ephemeral X25519 前向保密 + 双方长期 Ed25519 双向签名认证 + `dh_ss || root_key` 纪元绑定 + XChaCha20-Poly1305 分帧加密**。
5. 完整复用 Phase 2 的 `engine.rs`、`resolve_setting_local_revision`（`I-1`）、`sync_run_in_flight` 单飞互斥与 SEC-1 / TOTP 硬不变量。
6. 锁屏（`app_lock`）时以非阻塞方式立即停止 UDP 发现、拒收新 TCP 入站、协作中止在途局域网同步并擦除配对码与瞬态会话密钥。
7. 提供 **手动 `IP:port` + 配对码** 直连兜底，适应 VPN/WSL2/Hyper-V 虚拟网卡、受限组播与防火墙环境；公共 Wi-Fi 客户端隔离时明确快速超时报错，绝不静默卡死。

### 1.2 非目标（Phase 3 明确不做）

- 不做跨网段中继、NAT 穿透、STUN/TURN 或云端信令服务。
- 不做未配对设备的任何自动数据交换。
- 不以局域网替代云端后端；远程同步仍由 Phase 2 WebDAV / S3 / Gist 承担。
- 不在 Windows 上执行静默提权或自动写入防火墙规则。
- 不实现 Android 本地网络/组播权限、Doze/后台策略与移动端 UI（归属 Phase 4 / Phase 5）。
- 不在未通过两台独立物理 Windows 机器实测（`LAN-EXT`）前宣称真实 Wi-Fi/路由器/休眠恢复场景已正式验收。

---

## 2. 依赖、锁文件与 HKDF 域分离核验

### 2.1 `Cargo.lock` 零新增 `[[package]]` 实证表

以下版本与 API 均直接核验自本机真实文件 `E:\Projects\TKtermial\Cargo.lock`、`core/Cargo.toml` 与本地 cargo registry 源码：

- `Cargo.lock` 基线 `[[package]]` 精确数：**`722`**。
- Workspace MSRV / Edition：`rust-version = "1.90"`、`edition = "2024"`（`src-tauri/Cargo.toml:8-9`）。

| crate | `Cargo.lock` 实测版本 | `core/Cargo.toml` 声明状态 | 实测可用 API / 说明 | Phase 3 用途 | 新增 `[[package]]` |
|---|---|---|---|---|---|
| `ring` | `0.17.14` | `ring = "0.17"` | `agreement::{X25519, EphemeralPrivateKey, agree_ephemeral}`、`signature::{ED25519, Ed25519KeyPair, UnparsedPublicKey}`、`rand::SystemRandom` | 每连接 Ephemeral X25519 PFS 密钥协商、Ed25519 双向认证签名、CSPRNG 配对码与 nonce（**零 `rcgen`、零自签 X.509**） | **0** |
| `chacha20poly1305` | `0.10.1` | `default-features = false, features = ["alloc"]` | `XChaCha20Poly1305`、`XNonce`、`aead::{Aead, KeyInit, Payload}` | TCP 分帧双向 AEAD 加密认证 | **0** |
| `hkdf` | `0.13.0`（另有传递 `0.12.4`） | `hkdf = "0.13"` | `Hkdf::<Sha256>::new` / `expand_multi_info` | 冻结 HKDF #8/#9/#10 域分离派生 | **0** |
| `hmac` | `0.13.0`（另有传递 `0.12.1`） | `default-features = false, features = ["zeroize"]` | `Hmac<Sha256>` | 发现标签 `space_tag`、`peer_hint`、信标 MAC、`hello` proof、配对确认标签 | **0** |
| `sha2` | `0.11.1`（另有传递 `0.10.9`） | `sha2 = "0.11"` | `Sha256`、`Digest` | 握手 transcript hash、Commit-Reveal `C_B` | **0** |
| `tokio` | `1.54.1` | `tokio = { version = "1", features = ["full"] }` | `TcpListener`、`TcpStream`、`UdpSocket::{join_multicast_v4, leave_multicast_v4, join_multicast_v6, leave_multicast_v6, set_multicast_loop_v4, set_multicast_ttl_v4}`、`time::timeout`、`sync::watch` | 局域网监听、连接、受控 UDP 组播信标（**零 `mdns-sd`**） | **0** |
| `socket2` | `0.6.5` | `socket2 = "0.6"`（默认无额外 features；MSRV `1.70`, ed `2021`） | `Socket::set_reuse_address`（`socket.rs:1125`）、**`Socket::set_multicast_hops_v6(1)`**（`socket.rs:1933`） | 跨平台 UDP 组播 socket 构造与 IPv6 hops=1 控制 | **0** |
| `zeroize` | `1.9.2` | `zeroize = "1"` | `Zeroizing<T>`、`Zeroize` | 配对码、DH 共享秘密、会话密钥内存清零 | **0** |
| `data-encoding` | `2.11.1` | `data-encoding = "2.11"` | 既有编码辅助 | 复用既有编码工具 | **0** |
| `serde` / `serde_json` / `uuid` | `1.0.229` / `1.0.154` / `1.29.3` | 已直连 | `#[serde(deny_unknown_fields)]`、UUID v4 | `lan_peers.json` 与控制帧编解码 | **0** |

> **硬红线**：严禁修改 `Cargo.lock` 新增任何 `[[package]]`。每次提交前校验 `Cargo.lock` `[[package]]` 精确为 **`722`**。

### 2.2 冻结 HKDF-SHA256 域分离清单（#1–#7 严禁改动）

现有 `core/src/sync/crypto.rs:86-92` 的 7 个冻结标签保持字节级不变（#1 `record-key`、#2 `space-manifest`、#3 `passphrase-wrap`、#4 `recovery-wrap`、#5 `snapshot-v1`、#6 `device-manifest`、#7 `gist-bundle`）。

Phase 3 新增 **3 个**独立冻结 HKDF-SHA256 标签（严格域分离，零死密钥）：

| 编号 | 新增常量 / 冻结 `info` 前缀 | `salt` / `ikm` | 输出与用途（全部实际使用） |
|---|---|---|---|
| **#8** | `HKDF_INFO_LAN_DISCOVERY_TAG = b"tktermial/v1/lan-discovery-tag\0"` | `salt = space_id(16B)`，`ikm = root_key(32B)`，`info = prefix \|\| space_id(16B) \|\| key_epoch(u64 BE)` | 输出 32B `discovery_key`：派生 `space_tag`、`peer_hint`、信标 `mac`、`ClientHello` `space_tag_proof` |
| **#9** | `HKDF_INFO_LAN_SESSION_KEY = b"tktermial/v1/lan-session-key\0"` | 握手态：`salt = h1(32B)`，`ikm = dh_ss(32B)`；应用态：`salt = h3(32B)`，`ikm = dh_ss(32B) \|\| root_key(32B)`；`info = prefix \|\| stage_u8(1B) \|\| space_id(16B) \|\| key_epoch(u64 BE) \|\| dir_u8(1B)` | 输出独立双向 32B 密钥（`stage_u8`: `0x01 = hs`, `0x02 = app`；`dir_u8`: `0x01 = c2s`, `0x02 = s2c`） |
| **#10** | `HKDF_INFO_LAN_PAIRING_SAS = b"tktermial/v1/lan-pairing-sas\0"` | `salt = pairing_hs_hash(32B)`，`ikm = dh_ss(32B)`，`info = prefix \|\| purpose_u8(1B)` | `0x01`：`pair_c2s`（32B，配对 `P4`/`P6b`）；`0x02`：`pair_s2c`（32B，配对 `P5`/`P6a`）；`0x03`：`sas_bytes`（16B，6 位数字 + 4 词指纹）；`0x04`：`confirm_mac_key`（32B，用于 **`P5` `pin_ok_mac` 与 `P6a`/`P6b` `ack_mac`**，无死密钥！） |

> 所有临时派生密钥与 `dh_ss` 均以 `Zeroizing<[u8; 32]>` 承载，出错、取消、完成或锁屏立即擦除。

---

## 3. 发现协议（受控 UDP 组播信标）

### 3.1 设计原则、隐私红线与窗口容错残余声明

- **零敏感字段**：UDP 报文中**严禁出现**主机名、OS 用户名、凭证、真实设备显示名、`space_id` 明文、`device_id` 明文或 `ed25519_pubkey`。
- **时间窗口轮换**：窗口长度 **`WINDOW_SECS = 300`（5 min）**，`window_id = unix_secs / 300`；接收端接受 `window_id - 1 ..= window_id + 1`（±5 min 时钟容错）。
  - **轮换期规则**：信标收发**仅使用当前 `key_epoch`** 的 `discovery_key`（避免旧纪元继续产生可追踪标签）。
  - **残余现象声明**：`±5 min` 容错意味着合法捕获的信标最长可在 **`15 min`**（3 个窗口）内被重放；且跨窗口切换边界时同一设备可能短暂产生不同 `peer_hint`，接收端按 **`(source_ip, tcp_port)`** 合并去重展示。
- **防跨窗口长期追踪**：
  - `space_tag = HMAC-SHA256(discovery_key, b"tag\0" || window_id_be)[0..16]`
  - `peer_hint = HMAC-SHA256(discovery_key, b"peer\0" || window_id_be || device_id_16B)[0..16]`
  - `mac = HMAC-SHA256(discovery_key, b"mac\0" || window_id_be || bytes[0..48])[0..16]`

### 3.2 固定 64 字节信标线格式（接收缓冲区上限 `512 B`）

| 偏移 | 长度 | 字段 | 校验规则 |
|---|---|---|---|
| `0` | `8 B` | `magic` | 精确等于 `b"TKLAN1\0\0"` |
| `8` | `2 B` | `version` | `u16 BE = 1` |
| `10` | `2 B` | `flags` | `bit 0 = pairing_open`、`bit 1 = sync_ready`；**`flags & !0x0003 != 0` 立即丢弃** |
| `12` | `2 B` | `tcp_port` | `u16 BE`，非零；非测试态须 `>= 1024` |
| `14` | `2 B` | `reserved` | **必须为 `0x0000`，非零立即丢弃** |
| `16` | `16 B` | `space_tag` | 常量时间匹配 `window-1..=window+1` |
| `32` | `16 B` | `peer_hint` | 匹配自身 `self_peer_hint`（3 窗口）则抑制回声 |
| `48` | `16 B` | `mac` | 常量时间校验覆盖 `0..48` |

总长精确 **`64 B`**；收包缓冲 `512 B`，任何 `len != 64` 立即丢弃。

### 3.3 绑定范围、组播地址、虚拟网卡陷阱与手动兜底

- **IPv4 链路本地管理范围组播**：`239.255.77.84:47890`（`TTL = 1`；`multicast_loop_v4 = false`，仅 `allow_loopback_test == true` 时置 `true`）。
- **IPv6 链路本地组播**：`[ff02::746b:7379]:47890`（须通过 **`socket2::Socket::set_multicast_hops_v6(1)`** 设置跳数上限为 1，`tokio::net::UdpSocket` 未直接暴露该 API）。
- **受控 IP 地址白名单（发送与接收双层校验）**：
  - 允许：RFC 1918 私网（`10/8`、`172.16/12`、`192.168/16`）、IPv4 链路本地（`169.254/16`）、IPv6 ULA（`fc00::/7`）、IPv6 链路本地（`fe80::/10`）。
  - Loopback（`127/8`、`::1`）：**默认拒绝**；仅显式 `allow_loopback_test == true` 时放行。
  - **严格拒绝公网 IP 与未指定地址**发包。
- **Windows VPN / WSL2 / Hyper-V 多网卡限制说明（诚实边界）**：
  - 在不引入额外网卡枚举依赖的前提下，默认组播绑定可能被 Windows 上 VPN、WSL2 或 Hyper-V `vEthernet` 虚拟网卡抢占默认路由，导致真实局域网内无法互见。
  - **本设计不承诺无子网掩码的“定向广播兜底”**（严禁发往公网/未知 `255.255.255.255`）；遇到多网卡/虚拟网卡或受限路由器组播隔离时，UI 显式提示使用 **「手动输入 `IP:port` 直连」** 兜底。

### 3.4 限速、反放大与防洪泛

- **零放大系数（`0×`）**：仅由本地定时器主动发信标，**绝不**对任意入站 UDP 包作答。
- **发送节奏**：启用/解锁突发最多 `3` 包（间隔 `1s`）；稳态 **`15s ± 2s`** 抖动；配对开启额外突发最多 `3` 包（间隔 `2s`，`flags.pairing_open = 1`）。
- **接收限流与内存硬上限**：
  - 单源 IP 令牌桶：**`≤ 10 包 / 10s`**；令牌桶 `HashMap` 硬上限 **`256` 条**（满额时先清理过期项，再淘汰最久未活跃 IP）；
  - 全局收包上限：**`≤ 100 包 / s`**；
  - 已发现对端缓存硬上限：**`64` 条**，TTL **`90s`**（满额时先清理过期项，再淘汰 `last_seen_unix_ms` 最老条目；同 `(source_ip, tcp_port)` 原位刷新）。
- **关闭清理**：关闭开关或锁屏时退出组播组（`leave_multicast_v4`/`leave_multicast_v6`）并关闭 `UdpSocket`。

---

## 4. 配对协议（6 位一次性配对码 + 每连接新鲜 X25519 + Commit-Reveal + 双屏 SAS）

### 4.1 纵深威胁防护（彻底封堵 Rev.1 `H-1`）

6 位十进制配对码仅约 $19.93\text{ bit}$ 熵，必须同时抵御被动离线爆破、主动在线爆破与主动 MITM（含跨连接离线刷 SAS 碰撞）：

1. **每条入站配对连接重新生成 `(sk_A, e_A, n_A)`**：5 分钟配对会话内**仅持久保存** `{ session_id, pin_6digit, expires_at_unix_ms, failed_pin_attempts (0..3), active_conn }`；**严禁跨连接复用发起端 ephemeral X25519 密钥对 `(sk_A, e_A)` 或 `n_A`**，彻底堵死主动 MITM 预见 `e_A` 后离线遍历约 $10^6$ 次 `e_B` 碰撞 SAS 的漏洞。
2. **长期身份全部移入 ephemeral AEAD 隧道**：明文 `P1`–`P3` 仅交换 `e_*`、`n_*` 与承诺 `C_B`；`ik_A/ik_B`、`device_id_A/B`、`display_name`、`space_id`、`key_epoch` 全部在 `pair_c2s`/`pair_s2c` AEAD 隧道（`P4`/`P5`）内传递。
3. **精准计次防爆破与防 DoS**：
   - **仅当 `P4` 成功通过 AEAD 解密且 `pin` 不匹配**时，计入全局 `failed_pin_attempts`（满 **`3`** 次立刻销毁整个配对会话与 `pin`！跨 IP 共享计数不可绕过）；
   - 未到达/未解密 `P4` 的探测/垃圾连接**不消耗** `failed_pin_attempts`，仅由单活跃配对槽位、短超时（`P1: 2s`, `P3/P4: 5s`）与同 IP 指数退避（`1s → 4s → 16s`）拦截。
4. **双屏同时核对 6 位数字 + 4 词指纹**：Commit-Reveal（`C_B`）锁定响应端输入，双方从完整 `transcript_hash` 与 `dh_ss` 派生 **6 位数字（`XXX XXX`）+ 4 词助记指纹**（共 `32`–`52 bit` 组合核验强度；UI 强制要求**两项同时核对一致**并分别点击「确认配对」）。

> 残余权衡声明：3 次解密后错 PIN 即全局销毁配对会话属安全优先权衡；若恶意设备在进入 `P4` 后故意提交 3 次错码，发起端重新生成新配对码即可。

### 4.2 配对消息流与精确线格式（TCP `mode = 0x02`）

```mermaid
sequenceDiagram
  participant A as 发起端 A (lan_pairing_start)
  participant B as 响应端 B (lan_pairing_join)
  Note over A: 会话级: 生成 6 位 CSPRNG PIN (5 min TTL, 错 PIN 全局上限 3 次)<br/>每条新入站 TCP: 重新生成 ephemeral X25519 (sk_A, e_A) + n_A
  B->>A: P1 (明文, <=16KiB): ClientHello(mode=0x02) + C_B = SHA256("TKLAN-CB\0" || e_B || n_B)
  A->>B: P2 (明文, <=16KiB): ServerReveal(e_A, n_A)
  B->>A: P3 (明文, <=16KiB): ClientReveal(e_B, n_B)
  Note over A,B: A 校验 C_B == SHA256("TKLAN-CB\0" || e_B || n_B)<br/>计算 pairing_hs_hash = SHA256("TKLAN-PHS1\0" || P1 || e_A || n_A || e_B || n_B)<br/>dh_ss = X25519(sk, e_peer)<br/>HKDF #10 -> pair_c2s, pair_s2c, sas_bytes, confirm_mac_key
  B->>A: P4 (AEAD pair_c2s, seq=0): pin, space_id_B, key_epoch_B, dev_B, ik_B, disp_B, sig_B_init
  Note over A: 校验 AEAD 解密成功后再验 PIN!<br/>PIN 错 -> failed_pin_attempts += 1 (达 3 销毁会话)<br/>校验 space_id_B==space_id_A, key_epoch_B==key_epoch_A, dev_B!=dev_A, 未吊销, 既有 pin 公钥一致, sig_B_init
  A->>B: P5 (AEAD pair_s2c, seq=0): status=ok, space_id_A, key_epoch_A, dev_A, ik_A, disp_A, pin_ok_mac, sig_A_sas
  Note over B: 校验 space_id/key_epoch/dev_A!=dev_B/未吊销/既有 pin 公钥一致/pin_ok_mac/sig_A_sas
  Note over A,B: 双方 UI 展示 6 位 SAS + 4 词指纹 + 对端 display_name<br/>此时零同步数据交换，零写入 lan_peers.json！（120s 确认超时）
  Note over A: 用户点击「确认配对」
  Note over B: 用户点击「确认配对」
  A->>B: P6a (AEAD pair_s2c, seq=1): ConfirmAckA(ack_mac_A, sig_A_ack)
  B->>A: P6b (AEAD pair_c2s, seq=1): ConfirmAckB(ack_mac_B, sig_B_ack)
  Note over A,B: 双方各自收到并验签通过对方合法 P6 后<br/>原子写入 lan_peers.json (TOFU pin) 并擦除 PIN/sk/dh_ss/会话密钥
```

#### 精确线格式与长度上限

- **握手前缀**（明文，`4B u32 BE frame_len` + payload，硬上限 `16 KiB`）：
  - **`P1` (`B → A`, 固定 `44 B`)**：`magic: b"TKLH1\0\0\0"(8B)` | `version: u16 BE = 1 (2B)` | `mode: u8 = 0x02 (1B)` | `reserved: u8 = 0 (1B)` | `c_b: [u8; 32] (32B)`。
    - `c_b = SHA-256(b"TKLAN-CB\0" || e_b(32B) || n_b(32B))`。
    - **明示设计决策（`M-1`）**：`P1`（`mode=0x02`）**不携带 `space_tag_proof`**，以便支持用户手动输入 `IP:port` 发起配对并在输入 PIN 后获得明确的跨空间报错而非静默丢包；前置未认证探测由单活跃配对槽位、`2s` 首包超时与同 IP 退避严格约束。
  - **`P2` (`A → B`, 固定 `64 B`)**：`e_a(32B)` | `n_a(32B)`（每条入站连接现场 CSPRNG 重新生成！）。
  - **`P3` (`B → A`, 固定 `64 B`)**：`e_b(32B)` | `n_b(32B)`；`A` 立刻以常量时间校验 `SHA-256(b"TKLAN-CB\0" || e_b || n_b) == c_b`，不匹配即断开。
- **配对握手哈希与 HKDF #10**：
  - `pairing_hs_hash = SHA-256(b"TKLAN-PHS1\0" || P1(44B) || e_a(32B) || n_a(32B) || e_b(32B) || n_b(32B))`。
  - 以 `salt = pairing_hs_hash`、`ikm = dh_ss` 调用 HKDF #10 派生：`pair_c2s (32B)`、`pair_s2c (32B)`、`sas_bytes (16B)`、`confirm_mac_key (32B)`。
- **隧道内消息**（均使用 §5.1 统一 `4B len || XChaCha20-Poly1305(1B msg_type || payload) || 16B tag`，上限 `16 KiB`，方向分离 `24B` nonce + `21B` AAD）：
  - **`P4` (`B → A`, `pair_c2s`, `seq = 0`, `msg_type = 0x20`)**：JSON（`deny_unknown_fields`, `≤ 4 KiB`）承载 `{ pin_6digit, protocol_version: 1, space_id_b, key_epoch_b, device_id_b, ed25519_pubkey_b_b64, display_name_b, sig_b_init_b64 }`。
  - **`P5` (`A → B`, `pair_s2c`, `seq = 0`, `msg_type = 0x21`)**：JSON（`deny_unknown_fields`, `≤ 4 KiB`）承载 `{ status: "ok", protocol_version: 1, space_id_a, key_epoch_a, device_id_a, ed25519_pubkey_a_b64, display_name_a, pin_ok_mac_b64, sig_a_sas_b64 }`；失败时仅返 `{ status: "error", code }`（零泄露 `display_name_a`/`space_id_a`！）。
  - **完整配对 `transcript_hash`**（在 `P4`/`P5` 双方身份全部确认后计算）：
    `SHA-256(b"TKLAN-PT1\0" || pairing_hs_hash(32B) || c_b(32B) || space_id_a(16B) || key_epoch_a(8B) || dev_a(16B) || ik_a(32B) || space_id_b(16B) || key_epoch_b(8B) || dev_b(16B) || ik_b(32B) || protocol_version(2B))`
  - **SAS 格式化**（`sas_bytes` 取 HKDF #10 `purpose = 0x03`）：
    - 6 位数字：`u32::from_be_bytes(sas_bytes[0..4]) % 1_000_000` 格式化为 `%06u`（展示 `XXX XXX`）；
    - 4 词助记指纹：`sas_bytes[4..8]` 逐字节查内置 256 词表（零外部文件依赖）。
  - **冻结域分离签名与 MAC（零死密钥，`confirm_mac_key` 真实参与）**：
    - `sig_b_init`：`Ed25519_B` 签 `b"TKLAN-PAIR-B-INIT\0" || pairing_hs_hash || c_b || protocol_version(u16 BE) || space_id_b || key_epoch_b(u64 BE) || dev_b || ik_b || b"role:responder"`
    - `pin_ok_mac`：`HMAC-SHA256(confirm_mac_key, b"TKLAN-PIN-OK\0" || transcript_hash || sas_bytes)`
    - `sig_a_sas`：`Ed25519_A` 签 `b"TKLAN-PAIR-A-SAS\0" || transcript_hash || sas_bytes || pin_ok_mac || b"role:initiator"`
    - **`P6a` (`A → B`, `pair_s2c`, `seq = 1`, `msg_type = 0x22`)**：`{ ack_mac_a_b64, sig_a_ack_b64 }`
      - `ack_mac_a = HMAC-SHA256(confirm_mac_key, b"TKLAN-ACK-A\0" || transcript_hash || sas_bytes)`
      - `sig_a_ack = Ed25519_A` 签 `b"TKLAN-PAIR-ACK-A\0" || transcript_hash || sas_bytes || ack_mac_a || b"role:initiator"`
    - **`P6b` (`B → A`, `pair_c2s`, `seq = 1`, `msg_type = 0x23`)**：`{ ack_mac_b_b64, sig_b_ack_b64 }`
      - `ack_mac_b = HMAC-SHA256(confirm_mac_key, b"TKLAN-ACK-B\0" || transcript_hash || sas_bytes)`
      - `sig_b_ack = Ed25519_B` 签 `b"TKLAN-PAIR-ACK-B\0" || transcript_hash || sas_bytes || ack_mac_b || b"role:responder"`
- **严格准入与前提校验（`M-1`）**：
  - `lan_pairing_start` 与 `lan_pairing_join` **均要求本地已初始化同步空间**（且未锁屏）。
  - 双方均强校验：`space_id_A == space_id_B`、`key_epoch_A == key_epoch_B`（否则返 `KeyEpochMismatch`）、`peer_device_id != self_device_id`（拒绝自配对）、对端不在 `monotone_revoked_devices` 与 `manifest.revoked_devices` 中。
  - 若 `lan_peers.json` 中已存在相同 `device_id`（未吊销），**强制校验 `ed25519_pubkey` 完全一致**，不一致则 fail-closed 返 `Conflict`（禁止静默覆盖公钥！）。
  - **落盘时机**：每一侧仅在“本机用户点击确认”**且**“收到并验签通过对方合法 `P6`”后，才原子写入 `lan_peers.json` 并擦除临时秘密。（注：若在 `P6a` 与 `P6b` 之间网络恰好中断，未收到对方 `P6` 的一侧不落盘，双方重新配对即可，无安全风险。）

### 4.3 本地配对持久化：`lan_peers.json`（永不同步、永不进 `.tksnap`）

- 路径：`<app_data_dir>/lan_peers.json`；加入 `core/src/sync/model.rs` `EXCLUDED_EXACT_OR_PREFIXES`（`"lan_peers"`、`"lan_peers.json"`）。
- `schema_version: 1`、`#[serde(deny_unknown_fields)]`、硬上限 **`1 MiB`**、`fs_guard` 拒符号链接/重解析点、`write_bytes_atomic`。
- `lan_config_epoch: u64` 落盘于顶层（并镜像至 `AppState::lan_config_epoch: AtomicU64`），在配置变更、配对成功、吊销、损坏重置时递增，供 Phase C TOCTOU 复核。
- `peers` 硬上限 **`64` 条（含已吊销条目）**；满额时 UI 显式提示并允许用户手动归档清理已确认写入 `local_sync_index.json.monotone_revoked_devices` 的历史已吊销条目（清理 `lan_peers.json` 条目**绝不**从 `monotone_revoked_devices` 移除！）。
- `Corrupt` → fail-closed，经确认词 `RESET`/`重置` 备份 `lan_peers.json.bak-corrupt-*`（`commands.rs:13625` 回归数组增补）；`UnsupportedVersion` → 只读保护**硬禁重置**。

```json
{
  "schema_version": 1,
  "lan_config_epoch": 0,
  "config": {
    "enabled": false,
    "auto_sync": true,
    "listen_port": 47890,
    "allow_loopback_test": false
  },
  "peers": [
    {
      "device_id": "uuid-v4",
      "space_id": "uuid-v4",
      "ed25519_pubkey_b64": "...",
      "display_name": "Work-Laptop",
      "paired_at_unix_ms": 1798297000000,
      "last_sync_at_unix_ms": null,
      "last_known_addr": "192.168.1.20:47890",
      "last_error_code": null,
      "revoked": false,
      "revoked_at_unix_ms": null
    }
  ]
}
```

---

## 5. 加密分帧传输协议（TCP + X25519 + Ed25519 + XChaCha20-Poly1305）

### 5.1 帧格式、上限、Nonce 与 `CloseReason` 枚举

```text
+----------------+----------------------------------+-----------------+
| frame_len (4B) | XChaCha20-Poly1305 ciphertext    | Poly1305 tag    |
|   u32 BE       | (1B msg_type || payload_bytes)   |     (16B)       |
+----------------+----------------------------------+-----------------+
```

- `frame_len` 表示 `ciphertext + tag` 字节长度：
  - 握手帧 / 配对隧道帧上限：**`16 KiB`**；
  - 稳态数据帧上限（`M-6`）：**`16 MiB + 1 KiB`**（精确容纳 `1B msg_type + 2B path_len + <=256B rel_path + 4B env_len + 16 MiB TKREC1 + 16B tag`）。
- **确定性严格递增 `24 B` Nonce**：`[direction_byte (0x01 C->S, 0x02 S->C), 0x00 * 15, seq_u64_be (8B)]`。
  - 进入应用态会话时，双方 `app_c2s` 与 `app_s2c` **`seq` 显式从 `0` 重置**；每次发送使用 `checked_add(1)`，溢出前强制发 `Close(ProtocolError)` 并终止；
  - 接收端严格校验 `seq == expected_seq`（拒乱序/重放）；
  - **收到或发送 `Close` 帧后立即进入终态，拒收一切后续数据帧**。
- **AEAD AAD（精确 `21 B`）**：`b"TKLANF1\0"(8B) || direction_byte(1B) || seq_u64_be(8B) || frame_len_u32_be(4B)`。
- **`CloseReason` 枚举（`msg_type = 0xFF`，负载 1B `u8`）**：
  - `0x00 = Normal`、`0x01 = Busy`（对方正在同步/KDF 或 glare 退让）、`0x02 = VaultLocked`、`0x03 = AppLocked`、`0x04 = KeyEpochMismatch`、`0x05 = Revoked`、`0x06 = ProtocolError`、`0x07 = Timeout`、`0x08 = SpaceMismatch`、`0x09 = Internal`。

### 5.2 三消息双向认证握手（`mode = 0x01`，稳态同步）

1. **`C -> S` `ClientHello`**：`magic b"TKLH1\0\0\0"(8B)` | `version=1(2B)` | `mode=0x01(1B)` | `reserved=0(1B)` | `eph_pub_c(32B)` | `nonce_c(32B)` | `space_tag_proof(16B)`。
   - `space_tag_proof = HMAC-SHA256(discovery_key_cur_epoch, b"hello\0" || window_id_be || eph_pub_c || nonce_c)[0..16]`。
   - **纪元不一致说明（`L-3`）**：`space_tag_proof` 绑定当前 `key_epoch`；若旧纪元设备发起连接，在 `ClientHello` 阶段即因 `space_tag_proof` 不匹配被直接关闭（零资源分配）。若轮换发生于握手并发窗口内，则在 `ServerAuth`/`ClientAuth` 阶段精准返回 `Close(KeyEpochMismatch)` → 本机按 `key_epoch_remote > local` 提示 `KeyEpochUpgradeRequired`、`key_epoch_remote < local` 拒收 `EpochRollback`。
2. **`S -> C` `ServerHelloAuth`**：明文 `eph_pub_s(32B)` | `nonce_s(32B)` → HKDF #9（`stage = 0x01`）派生 `(hs_c2s, hs_s2c)` → 密文 `ServerAuth { protocol_version: 1, device_id_s, space_id_s, key_epoch_s, ed25519_sig_s }`，签名覆盖 `b"TKLAN-S-AUTH\0" || h1 || protocol_version(u16 BE) || device_id_s || space_id_s || key_epoch_s(u64 BE)`。
3. **`C -> S` `ClientAuth`**：`h2 = SHA-256(h1 || server_auth_ct)` → 密文 `ClientAuth { protocol_version: 1, device_id_c, space_id_c, key_epoch_c, ed25519_sig_c }`，签名覆盖 `b"TKLAN-C-AUTH\0" || h2 || protocol_version(u16 BE) || device_id_c || space_id_c || key_epoch_c(u64 BE)`。
4. **对称身份与公钥双校验（`L-3`）**：
   - `device_id_c != device_id_s`；
   - 对端须存在于 `lan_peers.json` 且 `!revoked` 且 `space_id` 匹配；
   - 对端须不在 `monotone_revoked_devices` / `manifest.revoked_devices` 中；
   - 若 `manifest.device_registry` 中亦存在该 `device_id`，须验证 `ed25519_pubkey` 与 `lan_peers.json` pin 完全一致（任一不符立即 `Close(Revoked)` / `Close(ProtocolError)`！）；
   - `ed25519_sig` 验签通过且 `key_epoch` 校验通过。
5. **应用态密钥（HKDF #9，`stage = 0x02`）**：`ikm = dh_ss(32B) || root_key(32B)`、`salt = h3 = SHA-256(h2 || client_auth_ct)`，派生 `(app_c2s, app_s2c)` 并擦除 `dh_ss` 与 `hs_*_key`。应用态双方 `seq` 从 `0` 起算。

### 5.3 同步消息流、二进制编码、`vault_locked` 语义与引擎复用

| `msg_type` | 方向 | 精确编码与上限 | 说明 |
|---|---|---|---|
| `0x10` | 双向 | 二进制：`len(u32 BE) \|\| TKMAN1\0 bytes`（`<= 65,553 B`） | 校验版本/`space_id`/`key_epoch` 单调，复用 `engine::merge_space_manifests` |
| `0x11` | 双向 | 二进制：`vault_locked(u8: 0/1) \|\| len(u32 BE) \|\| TKDEV1\0 bytes`（`<= 8 MiB`） | **显式声明 `vault_locked`（`H-3`）**：若对方为 `1`，本方差集过滤 `credential:*`（绝不误判为删除或损坏！） |
| `0x12` | 请求方 | JSON：`RecordBatchReq { paths: Vec<String> }`（`<= 32` 条/批） | 校验每条 `rel_path` 精确匹配 `DeviceRecordRef` |
| `0x13` | 响应方 | **二进制前缀长度编码（`M-6`，非 JSON Base64）**：`path_len(u16 BE) \|\| rel_path_utf8(<=256B) \|\| env_len(u32 BE) \|\| TKREC1\0\0(<=16 MiB)` | 帧总负载严格 `<= 16 MiB + 1 KiB`；逐条背压发送 |
| `0x14` | 响应方 | 二进制：`path_len(u16 BE) \|\| rel_path_utf8(<=256B)`（`RecordMissing`） | 计入 `missing_or_corrupt_count` 进 `PartialSuccess`（绝不当作删除） |
| `0x15` | 双向 | JSON：`SyncDone { pushed_count, pulled_count, failed_count, vault_locked_skipped_credentials }` | 若 Server 锁库跳过接收到的 `credential:*`，置 `vault_locked_skipped_credentials: true` 且不推进对应修订/状态 |
| `0xFF` | 双向 | 二进制：`reason_code(u8)`（`CloseReason`） | 显式收尾；收发后拒收后续帧 |

- **Phase A → B → C 复用与 `I-1` 强制要求（`M-2`）**：
  - `local_sync_index.json` 的 `replica_states` 键格式冻结为 **`"lan:<peer_device_id>"`**（小写连字符 UUID v4）；`self_manifest_seq` 跨重启严格单调递增持久化。
  - **Phase C 合并设置记录时，强制复用 `resolve_setting_local_revision`**（`src-tauri/src/sync_commands.rs:3993`：`settings_field_updated_at` + `5 min` 时钟偏移钳位 + 未索引默认暂缓）。
  - Phase C 复核完整代数元组：`(space_id, device_id, key_epoch, credential_sync_enabled, replica_config_epoch, lan_config_epoch, vault_session_gen)`；前 6 元任一变化放弃拉取返 `Conflict`，`vault_session_gen` 变化则跳过本次凭证写入与书签删除（与 Phase 2a `sync_commands.rs:6370-6373` 语义一致）。
  - **SEC-1 与 TOTP 硬不变量不变**：`host-owned` 凭证强置 `legacy_unconfirmed` + `bound_target = null`；凭证不自动合并；`host-owned` / `setting` 硬禁 `keep_both`。

### 5.4 入站 Server 互斥、`vault_locked` 与双端互连 Glare 破僵（`H-3`）

- **入站互斥抢占**：TCP 服务端完成 `ClientAuth` 后，**非阻塞**尝试获取全局 `sync_run_in_flight`（`compare_exchange(false, true)`）并检查 `!sync_kdf_in_flight`；任一繁忙立即发送 **`Close(CloseReason::Busy)`** 并断开（绝不阻塞或并发进 Phase C！）。
- **Glare 破僵规则**：若双方几乎同时相互发起 `mode=0x01` 连接，按 `device_id` 原始 16B 字节序裁决：**`device_id` 字节序较大的一侧保留其主动出站（Client）会话，较小的一侧主动放弃重复连接（发 `Close(Busy)`）并进入 `1–3s` 随机抖动退避后按需重试**。
- **超时与并发上限**：连接 `5s`、握手 `10s`、单帧 `30s`、空闲 `60s`；全局入站上限 `8`（`4` 活跃同步 + `1` 配对 + `3` 预认证握手，`2s` 首包超时）；单源 IP 并发上限 `2`；单会话缓冲上限 `32 MiB`。

### 5.5 `auto_sync` 触发与 `sync_set_paused` 联动语义（`M-3`）

- `auto_sync: true` 且 `enabled: true` 且全局 **`sync_replicas.json.paused == false`** 且 `!app_lock.is_locked()` 时，仅由以下三类事件触发：
  1. **发现上线边沿**：已配对且未吊销的对端从未见转为在线（非每包重触）；
  2. **本地变更防抖**：本地可同步库变更后合并防抖 **`10s`**（若当前有在线已配对对端）；
  3. **最小冷却与指数退避**：同一对端两次自动同步间隔 **`>= 30s`**；失败复用 `RetryBackoff`（`5s → 300s`）。
- 与 `sync_set_paused` 联动：全局 `paused == true` 时暂停一切局域网自动触发（并在在途 Phase B 下一帧前协作中止）；显式手动 `lan_sync_now` 允许按用户意图执行或提示当前处于暂停态（与云端行为保持一致）。

---

## 6. 生命周期、锁屏、Windows 防火墙与吊销语义

### 6.1 `app_lock` 锁屏即时断连与擦除钩子（严格非阻塞，`L-4`）

`perform_app_lock`（`src-tauri/src/commands.rs:16837`，已持有 `app_lock_transition` 串行锁）内调用 `state.lan_sync.on_app_lock()`：
- **严格非阻塞契约**：**只允许**调用 `cancel_watch.send(true)` 与独立叶子同步短锁擦除内存敏感状态（6 位配对码、`sk_A/sk_B`、`dh_ss`、临时会话密钥）；**严禁**在 `perform_app_lock` 中 `.await` `lan_lifecycle_lock` 或后台任务 `JoinHandle`（零死锁/零卡顿锁屏！）。
- 后台 UDP/TCP 任务经 `tokio::select!` 监听 `cancel_watch` 后立刻退出组播、关闭 socket、发 `Close(AppLocked)` 并终止。
- 前端订阅 `APP_LOCK_UI_CLOSE_EVENT` 立即关闭弹窗并清空配对码、SAS、`IP:port` 草稿。

### 6.2 Windows 防火墙与公共 Wi-Fi 客户端隔离

- **默认关闭**：未开启前不绑端口、不发 UDP、零防火墙弹窗。
- **启用提示**：UI 内联说明“首次启用时 Windows 防火墙可能弹窗，建议仅勾选「专用网络」，切勿在公共 Wi-Fi 放行入站；应用不会静默修改防火墙规则”。
- **公共 Wi-Fi 隔离**：UDP 无发现且手动 `IP:port` `5s` 超时时返回 `network` 脱敏错误并提示可能受客户端隔离/防火墙/VPN 影响。
- **休眠/唤醒恢复**：检测 socket 失效或时钟大跳变后自动重建组播成员。

### 6.3 设备吊销语义（`L-4`）

`lan_peer_revoke(device_id)` 原子执行：
1. 在 `lan_peers.json` 置 `revoked: true, revoked_at_unix_ms: now`；
2. 同步写入 `local_sync_index.json` 的 **`monotone_revoked_devices`** **和 `manifest.revoked_devices`**（以便下次云端同步向外传播吊销！）；
3. 递增 `lan_config_epoch` 并立即强断该设备活跃 TCP 会话（发 `Close(Revoked)`）；
4. UI 明确提示：“已断开并拒绝该设备的后续局域网连接；彻底阻止其用旧纪元密钥解密云端密文仍需执行「轮换同步根密钥（`key_epoch`）」。”

---

## 7. `app_lock` 门禁算术、IPC 清单与错误码映射

### 7.1 精确门禁算术

- Phase 2 基线：**`10 / 149 / 159`**；Phase 3 新增 **`N = 10`** 项（全门禁，白名单 `+0`；含闭环 Task 2 审查“预期但缺失”的 `lan_peers_prune_revoked`）。
- **更新后精确总数：`10 / 159 / 169`**。
- 同步更新断言：`app_lock.rs:60,1121,1132,1138`、`commands.rs:19509`、`commands.rs:19498-19507`（`all_cmds` 加入 `lan_sync_commands.rs`）、`commands.rs:13625`（`backup_kind_for` 豁免 `lan_peers.json.bak-corrupt-1790000000000`）。

### 7.2 新增 10 个 IPC 命令清单

| # | 命令名 | 锁屏门禁 | 作用与安全边界 |
|---|---|---|---|
| 1 | `lan_sync_status` | `ensure_unlocked()` | 返回配置、监听态、已发现对端、已配对列表、配对阶段摘要（**严禁回显 `pairingCode`**） |
| 2 | `lan_sync_set_config` | `ensure_unlocked()` | 更新 `enabled`/`autoSync`/`listenPort`/`allowLoopbackTest`，递增 `lan_config_epoch` |
| 3 | `lan_pairing_start` | `ensure_unlocked()` | 须已初始化空间；创建 5 min 会话，**一次性返回** `pairingCode` 与 `listenAddrs` |
| 4 | `lan_pairing_join` | `ensure_unlocked()` | 须已初始化空间；校验目标私网 IP（loopback 需 `allowLoopbackTest`），跑 `P1..P5`，返回 `{ sessionId, sasCode, sasWords, peerDisplayName, peerDeviceId }`（**零落盘**） |
| 5 | `lan_pairing_confirm` | `ensure_unlocked()` | 显式确认后发 `P6`，**收到对方合法 `P6` 后**原子落盘 `lan_peers.json` 并擦除临时秘密 |
| 6 | `lan_pairing_cancel` | `ensure_unlocked()` | 取消活跃配对，立即关 socket 并擦除临时秘密 |
| 7 | `lan_peer_revoke` | `ensure_unlocked()` | 吊销并写 `monotone_revoked_devices` + `manifest.revoked_devices`，强断 TCP |
| 8 | `lan_sync_now` | `ensure_unlocked()` | 单飞复用 `sync_run_in_flight` 执行直连同步（可选指定 `peerDeviceId`） |
| 9 | `lan_peers_reset_corrupt` | `ensure_unlocked()` + `RESET`/`重置` | **必先校验 `ensure_sync_not_running` 并停用 LAN**；仅 `Corrupt` 备份 `.bak-corrupt-*`，`UnsupportedVersion` 硬拒；`monotone_revoked_devices` 保留吊销 |
| 10 | `lan_peers_prune_revoked` | `ensure_unlocked()` | 安全归档清理已吊销且已确认写入 `monotone_revoked_devices` 的历史条目（不删除 `monotone_revoked_devices`），递增 `lan_config_epoch` |

### 7.3 新增脱敏错误码与前端 i18n 映射表（`M-7`）

| `code`（`snake_case`） | Rust 固定短语 | 前端 i18n 键（`lanSync.err.*`） |
|---|---|---|
| `pairing_invalid_code` | `"invalid pairing code"` | `lanSync.err.pairingInvalidCode` |
| `pairing_exhausted` | `"pairing session destroyed after too many attempts"` | `lanSync.err.pairingExhausted` |
| `pairing_expired` | `"pairing session expired"` | `lanSync.err.pairingExpired` |
| `pairing_busy` | `"another pairing attempt is in progress"` | `lanSync.err.pairingBusy` |
| `pairing_sas_mismatch` | `"pairing verification failed"` | `lanSync.err.pairingSasMismatch` |
| `space_mismatch` | `"peer belongs to a different sync space"` | `lanSync.err.spaceMismatch` |
| `self_pairing_forbidden` | `"cannot pair device with itself"` | `lanSync.err.selfPairingForbidden` |
| `pubkey_mismatch` | `"paired device public key mismatch"` | `lanSync.err.pubkeyMismatch` |
| `peers_limit_reached` | `"paired peers limit (64) reached"` | `lanSync.err.peersLimitReached` |
| `lan_unreachable` | `"peer unreachable or isolated on network"` | `lanSync.err.lanUnreachable` |
| `lan_port_in_use` | `"lan listen port is already in use"` | `lanSync.err.lanPortInUse` |
| `lan_disabled` | `"lan sync is disabled"` | `lanSync.err.lanDisabled` |
| `peer_revoked` | `"peer device has been revoked"` | `lanSync.err.peerRevoked` |
| `peer_busy` | `"peer is currently syncing"` | `lanSync.err.peerBusy` |

> 复用既有 `app_locked`、`busy`、`not_initialized`、`vault_locked`、`key_epoch_upgrade_required`、`epoch_rollback`、`corrupt`、`unsupported_version`、`confirmation_mismatch`、`network`、`aborted`、`io`。

---

## 8. 数据操作完整性矩阵

### 8.1 资产表

| 资产 | 存储位置 | 是否同步 | 是否入 `.tksnap` | 秘密保护 |
|---|---|---|---|---|
| `lan_peers.json` | `<app_data_dir>/lan_peers.json` | **永不同步** | **永不导出** | 零秘密（公钥 pin），`deny_unknown_fields`、`≤ 1 MiB`、`fs_guard`、上限 64 条（含已吊销） |
| 6 位配对码 / `(sk, e)` / `dh_ss` / 会话密钥 | 仅内存 | 永不落盘 | 永不导出 | `Zeroizing`，完成/取消/3次错码/TTL/锁屏立即擦除 |
| 业务数据（书签/分组/凭证/设置/历史） | 既有业务库 | 是（局域网 E2E 密文） | 不变 | 复用 `TKREC1`/`TKDEV1`/`TKMAN1` |

### 8.2 锁序、失败回滚、兼容与暂不实现矩阵

- **锁序**：`app_lock_transition`（其内 `on_app_lock()` 非阻塞 `watch::send` + 叶子擦除）与 `lan_lifecycle_lock`（独立短锁，不跨网络 await）；同步提交复用 Phase 1b/2 全序锁 `sync_lock -> settings_lock -> transfer_history_lock -> command_history_lock -> credential_reference_gate -> vault -> SHARED_DOCS`。
- **失败语义**：3 次解密错 PIN 毁会话；SAS 不一致/取消/跨空间/公钥不符/未收 `P6` 均零落盘；对方 `vault_locked` 跳过凭证绝不误删；无 `Close` 提前 EOF 进 `PartialSuccess`；`lan_peers.json` `Corrupt` 可备份重置且不解除 `monotone_revoked_devices` 吊销。
- **兼容**：`Cargo.lock` 精确 `722`；HKDF #1–#7 与既有信封 100% 不变；`sync_replicas.json` v1 不变；无 `lan_peers.json` 启动默认关闭。
- **预期但暂不实现**：两台物理 Windows 机器真实 Wi-Fi/路由器/防火墙/休眠恢复（`LAN-EXT` `BLOCKED`）；二维码扫码与 Android 权限/后台/UI（Phase 4/5）；多跳八卦中继；跨网段 NAT 穿透（明确不做）。
