# Phase 3 实施计划：局域网自动发现与 6 位配对码直连同步（`ReplicaKind::Lan`）

- 日期：2026-12-26
- 版本：**Rev.2**（闭环独立双门禁审查 **3 High / 7 Medium / 4 Low** 共 14 项 finding）
- 对应设计规范：[2026-12-26-phase3-lan-sync-design.md](../specs/2026-12-26-phase3-lan-sync-design.md)（Rev.2）
- 前置基线：Phase 2（`G-P2`：WebDAV `03c4408` + S3 `2c5842d` + Gist `65e1860`）已终审合入；`Cargo.lock` 精确 **`722`** `[[package]]`；`app_lock` 门禁精确 **`10 / 149 / 159`**；931 Rust / 2273 UI 测试全绿
- 目标门禁：**`Cargo.lock` 维持精确 `722`**、`app_lock` 门禁精确 **`10 / 159 / 169`**、全部新增/回归测试全绿、`LAN-W1..LAN-W8` 双隔离真实 WebView2 窗口回环验收通过、抓包零敏感字段验证通过
- 外部环境声明：**两台独立物理 Windows 机器跨真实 Wi-Fi/路由器/防火墙/公共 Wi-Fi 客户端隔离与休眠恢复**标记为 **`LAN-EXT` `BLOCKED`（待物理双机复核）**；Android 权限/后台/UI 归属 **Phase 4/5**。

### Rev.1 → Rev.2 变更摘要

- 同步对齐设计规范 Rev.2 全部 14 项 finding：`H-1`（每连接新鲜 X25519 + 隧道内身份 + 仅解密 `P4` 错 PIN 计次 + 同时核对 6 位数字与 4 词）、`H-2`（`P1..P6` 精确线格式/域分离签名/HKDF #10 `purpose = 0x04` 消除死密钥）、`H-3`（`CloseReason`、`vault_locked`、入站 `Busy`、glare 破僵）；
- `M-1`（`key_epoch`/自配对/既有公钥校验、`lan_pairing_join` 须已初始化空间、`P1` 无 `space_tag_proof` 权衡）、`M-2`（复用 `resolve_setting_local_revision` + `lan:<peer_device_id>`）、`M-3`（`auto_sync` 边沿/防抖/冷却及 `paused` 联动）、`M-4`（删定向广播不实承诺，诚实说明多网卡/VPN 陷阱）、**`M-5`（Task 2 显式增补 `src-tauri/src/commands.rs:19498-19507` `all_cmds` 加入 `lan_sync_commands.rs`）**、`M-6`（`0x13` 二进制前缀长度编码与 `16 MiB + 1 KiB` 上限）、`M-7`（`lan_config_epoch` 落盘与 `ensure_sync_not_running` + 保留吊销 + 错误码/i18n）；
- `L-1`（`socket2 = "0.6"` 无 `all` feature 与 `set_multicast_hops_v6(1)`）、`L-2`（15 min 重放窗/非零 reserved 拒收/256 令牌桶上限/当前纪元信标）、`L-3`（握手 `protocol_version` 签名/`device_id_c != device_id_s`/manifest 公钥一致性/`seq=0`+`checked_add(1)`/`lan_sync_status` 禁回显 `pairingCode`）、`L-4`（吊销双写 `manifest.revoked_devices` / 64 条满额归档 / 非阻塞 `on_app_lock()`）。

---

## 高影响安全决策清单（启动编码前请确认）

| ID | 决策项 | 默认推荐方案 | 需用户确认要点 |
|---|---|---|---|
| **D-1** | 局域网发现协议选型 | **受控 UDP 组播信标（`239.255.77.84:47890` / `[ff02::746b:7379]:47890`）+ 手动 `IP:port` 兜底**（零 `mdns-sd`、零定向广播、零新包、`Cargo.lock = 722`） | 是否确认不引入 `mdns-sd` 且接受 VPN/WSL2 多网卡场景下使用手动 `IP:port` 兜底？ |
| **D-2** | 传输层加密与认证 | **`tokio::net::TcpStream` + `ring::agreement::X25519` + `ring::signature::ED25519` + `XChaCha20-Poly1305`**（零 `rcgen`、零 X.509、零新包） | 是否确认自研 3 消息 Noise-like 握手（交独立安全审查重点审计）？ |
| **D-3** | 配对码防爆破与抗 MITM | **每连接新鲜 X25519 + 6 位 CSPRNG PIN（`5 min` TTL、解密 `P4` 后全局 3 次错码销毁）+ Commit-Reveal + 双屏同时核对 6 位数字与 4 词指纹** | 是否接受“3 次错 PIN 即销毁（安全优先）”？ |
| **D-4** | 发现信标时间窗口 | **`300s`（5 min）轮换，接受 `window-1..=window+1`（最长 15 min 重放容错）**，仅用当前 `key_epoch` | 默认 5 min 是否合适？ |
| **D-5** | 默认开关与防火墙策略 | **默认关闭**；仅用户主动启用后绑定端口并提示 Windows 防火墙勾选「专用网络」，**零静默提权** | 是否确认不做静默防火墙规则写入？ |
| **D-6** | `allow_loopback_test` 暴露边界 | 默认 `false`；UI 隐藏在高级/测试折页并显著警示仅限本机测试 | 是否在正式 UI 隐匿该测试选项或置于高级折页？ |
| **D-7** | 局域网配置独立存储 | 新建 **`lan_peers.json`**（永不同步、永不进 `.tksnap`），不改动 `sync_replicas.json` v1 | 是否确认独立存储？ |
| **D-8** | 吊销与 `key_epoch` 联动提示 | 吊销强断 TCP + 双写 `monotone_revoked_devices` 与 `manifest.revoked_devices` + 提示仍需轮换根密钥 | 是否确认不自动强制弹出根密钥轮换？ |

---

## 任务拆分与 TDD 路线

### Task 1：`core/src/sync/lan*.rs` 协议原语、发现、配对状态机、加密 TCP 与回环集成测试

**目标文件（预期新建/微调）**：
- `core/src/sync/crypto.rs`：新增冻结 **HKDF #8**（`derive_lan_discovery_key`）、**HKDF #9**（`derive_lan_session_keys`）、**HKDF #10**（`derive_lan_pairing_keys`，真实使用 `purpose = 0x01..=0x04` 无死密钥），**严禁改动 #1–#7**。
- `core/src/sync/model.rs`：`EXCLUDED_EXACT_OR_PREFIXES` 增补 `"lan_peers"`、`"lan_peers.json"`。
- `core/src/sync/lan/{mod,peers,discovery,pairing,transport,exchange}.rs`：
  1. `peers`：`lan_peers.json` schema v1（含 `lan_config_epoch: u64`、`deny_unknown_fields`、`≤ 1 MiB`、`fs_guard`、`Corrupt`/`UnsupportedVersion` 分离、64 条上限含已吊销条目与安全归档辅助、原子写）；
  2. `discovery`：64B 信标编解码（拒非零 `reserved` / 未知 `flags`）、仅当前 `key_epoch`、`window-1..=window+1`、`socket2::Socket::set_multicast_hops_v6(1)`、私网/链路本地白名单、`allow_loopback_test`、令牌桶 Map 上限 `256` + 发现缓存 `64`（按 `(source_ip, tcp_port)` 去重）、零放大、离组关闭；
  3. `pairing`：**每入站连接重新生成 `(sk_A, e_A, n_A)`**、`P1..P6` 精确二进制/JSON 线格式、隧道内 `ik_*/dev_*/display_name`、HKDF #10 `confirm_mac_key`（`pin_ok_mac`/`ack_mac`）、冻结域分离签名、仅 AEAD 解密后 `P4` 错 PIN 计入全局 3 次销毁、同 IP 退避、强校验 `space_id`/`key_epoch`/`dev != self`/既有公钥一致、双方收到合法 `P6` 后才产出 `LanPeerEntry`、`Zeroizing` 擦除；
  4. `transport`：`4B` 长度前缀 + `XChaCha20-Poly1305` 分帧（握手/配对 `16 KiB`、数据 `16 MiB + 1 KiB`）、`24B` 方向分离 nonce（应用态 `seq = 0` 起、`checked_add(1)`）、`21B` AAD、`CloseReason` 枚举（收发 `Close` 后拒后续帧）、3 消息双向认证握手（签名含 `protocol_version`、双校验 `lan_peers` + `manifest.device_registry`、`device_id_c != device_id_s`、`dh_ss || root_key` 绑定）、并发上限（全局 8 / 单 IP 2）、超时、背压；
  5. `exchange`：复用 `engine.rs`，`0x11` 显式携带 `vault_locked` 标志（对方锁库跳过 `credential:*` 差集不误删）、`0x13` **二进制前缀长度编码**（非 JSON Base64）、`RecordMissing` 进 `PartialSuccess`。
- `core/src/sync/mod.rs`：导出 `pub mod lan;`。

**TDD 测试清单（Task 1 必绿）**：
- HKDF #1–#7 向量不变；#8/#9/#10 域分离测试（含 `purpose = 0x04` `confirm_mac_key`）。
- 信标隐私与防洪泛：无敏感字段字节断言；窗口切换变化与 `15 min` 容错边界；非零 `reserved` / 未知 `flags` 拒收；公网拒发拒收；令牌桶 `256` 条与缓存 `64` 条淘汰测试；`(source_ip, tcp_port)` 去重。
- 配对攻击测试：**同一配对会话两条入站连接 `e_A`/`n_A` 必不同**；`P1..P3` 明文不含 `ik_*/dev_*/display_name`；未解密垃圾 `P4` 不消耗 3 次配额，解密错 PIN 达 3 次立刻全局销毁（换 IP 不可绕过）；`C_B` 篡改拒收；主动 MITM 篡改导致 SAS 不一致；`key_epoch` 不等 / 自配对 / 既有 `device_id` 公钥不符拒收；仅收到双方合法 `P6` 才提交；`P6` 丢失一侧零落盘。
- 传输与交换测试：篡改密文/AAD/方向/序号/溢出/`Close` 后发帧/无 `Close` 截断均拒收；`manifest.device_registry` 公钥不一致拒收；`0x13` 二进制 `16 MiB` 完整对象通过 + 超 `16 MiB + 1 KiB` 拒收；对方 `vault_locked: true` 跳过凭证零误删；`RecordMissing` 进 `PartialSuccess`。
- **锁文件校验**：`Cargo.lock` `[[package]]` 精确为 **`722`**。

---

### Task 2：`src-tauri/` 生命周期、锁屏断开、受控 IPC 与门禁断言更新

**目标文件**：
- `src-tauri/src/lan_sync_commands.rs`（新建）：`LanSyncRuntime`（含非阻塞 `on_app_lock()`、入站 `sync_run_in_flight`/`sync_kdf_in_flight` 抢占返 `Close(Busy)`、glare 按 `device_id` 字节序破僵、`auto_sync` 边沿/10s 防抖/30s 冷却与 `paused` 联动）+ 10 个 `#[tauri::command]`（含 `lan_peers_prune_revoked` 安全归档清理）+ 完整脱敏错误码。
- `src-tauri/src/commands.rs`：
  - `AppState` 挂载 `lan_sync: Arc<LanSyncRuntime>`、`lan_config_epoch: AtomicU64`；
  - `perform_app_lock`（`:16837`）内调用**严格非阻塞** `state.lan_sync.on_app_lock()`（严禁 `.await` `lan_lifecycle_lock` 或 `JoinHandle`）；
  - **更新 `:19498-19507` `all_cmds` 文件列表，显式加入 `lan_sync_commands_rs.as_str()`（`M-5`）！**
  - 更新 `:19509` 门禁断言 `149 → 159`；
  - 更新 `:13625` `backup_kind_for` 回归数组增补 `"lan_peers.json.bak-corrupt-1790000000000"`。
- `src-tauri/src/app_lock.rs`：
  - `APP_LOCK_GATED_COMMANDS` 增补 10 个局域网命令（`149 → 159`）；
  - 更新 `:1121`/`:1132`/`:1138` 断言为 **`10 / 159 / 169`**。
- `src-tauri/src/lib.rs`：注册 `pub mod lan_sync_commands;` 并在 `generate_handler!` 注册全部 10 个命令。
- Phase C 复用：`replica_states` 键格式 `lan:<peer_device_id>`、`self_manifest_seq` 单调持久化、设置合并强制复用 **`resolve_setting_local_revision`**（`sync_commands.rs:3993` `I-1`）。

**TDD / 集成测试清单（Task 2 必绿）**：
- `app_lock` 静态分类 **`10 / 159 / 169`** 全绿；10 个命令锁定态全返 `app_locked`；`commands.rs:19498-19509` 源码扫描覆盖 `lan_sync_commands.rs`。
- `lan_sync_status` 绝不回显 `pairingCode`、私钥或会话密钥。
- `on_app_lock()` 非阻塞完成、立刻中止在途同步、擦除配对码/瞬态密钥、关闭 UDP/TCP。
- 入站并发冲突返 `Close(Busy)`；双端同时互连 glare 正确保留高 `device_id` 侧。
- `lan_peer_revoke` 双写 `monotone_revoked_devices` + `manifest.revoked_devices` 并强断会话；`lan_peers_reset_corrupt` 必校验 `ensure_sync_not_running` 且不解除 `monotone_revoked_devices` 吊销；`UnsupportedVersion` 硬拒重置。
- `lan_config_epoch` 变更触发 Phase C TOCTOU 复核返 `Conflict`。

---

### Task 3：`ui/` 局域网同步面板、配对弹窗与 i18n

**目标文件**：
- `ui/src/features/sync/lanApi.ts`（新建或扩展 `ui/src/features/sync/api.ts`）：9 个 IPC 强类型封装、`isAppLockedError` 透传、完整 14 个新错误码映射（§7.3）、零 `localStorage` 敏感写入。
- `ui/src/features/settings/LanSyncPanel.tsx`（新建，嵌入 `SyncAndBackupSection.tsx`）：
  - 复用 `WebDavReplicasPanel.tsx` 状态徽章与告警横幅样式；
  - 局域网总开关（默认关）+ 自动同步开关（明确联动全局暂停提示）+ 端口 + Windows 防火墙「专用网络」提示 + VPN/WSL2 多网卡手动 `IP:port` 提示；
  - 已发现对端列表（按 `(ip, port)` 去重）+ 手动 `IP:port` 配对入口；
  - 配对弹窗（`alertdialog` 焦点陷阱，零原生弹窗）：
    - 发起模式：显示一次性 6 位配对码、5 min 倒计时、监听地址、错码销毁提示；
    - 加入模式：`IP:port` + 6 位配对码；
    - **SAS 显式确认阶段**：醒目展示 **6 位数字（`XXX XXX`）+ 4 词助记指纹** + 对端名称，强提示 **“请同时核对 6 位数字与 4 词核验指纹完全一致”**，仅双方确认后生效；
  - 已配对设备列表（64 条满额提示与已吊销归档清理入口）+ 吊销确认框（明确提示同纪元云端解密需轮换根密钥）；
  - `lan_peers.json` `corrupt` 备份重置（`SyncTypedConfirmDialog`），`unsupported_version` 只读保护；
  - 订阅 `APP_LOCK_UI_CLOSE_EVENT` 立即关闭弹窗并清空敏感草稿。
- `ui/src/i18n/zh.ts` / `ui/src/i18n/en.ts`：完整双语文案（含全部 14 个新错误码）。
- Vitest + Testing Library 测试全覆盖。

---

### Task 4：`LAN-W1..LAN-W8` 双隔离真实 WebView2 窗口回环验收、抓包验证与终审

| 用例 | 验收场景（双隔离 data dir + `allow_loopback_test = true` 真实 WebView2） | 通过标准 |
|---|---|---|
| **`LAN-W1`** | 默认关闭态 | 零 UDP 发包、零监听端口、无防火墙弹窗 |
| **`LAN-W2`** | 启用发现 + 抓包零敏感字段验证 | 捕获 UDP `64B` 信标，无主机名/用户名/`space_id`/`device_id`/显示名/凭证，跨窗轮换变化，非零 `reserved` 被丢弃 |
| **`LAN-W3`** | 6 位配对码 + 双屏同时核对 6 位数字与 4 词 SAS 确认 | 取消/未收对方 `P6` 时零落盘零同步；双方确认后写入 `lan_peers.json`；同一会话重连 `e_A` 不同 |
| **`LAN-W4`** | 错配对码 3 次自动销毁 | 解密后第 3 次错 PIN 销毁会话，跨 IP 亦拒，重新生成新码恢复 |
| **`LAN-W5`** | 手动 `IP:port` 直连 + 首次/增量同步 + 冲突 + `vault_locked` | 书签/设置（走 `I-1`）/历史往返一致；`host-owned` 强置 `legacy_unconfirmed`；对方锁库跳过凭证零误删 |
| **`LAN-W6`** | 锁屏非阻塞断连与秘密擦除 | 锁屏即停 UDP、断 TCP、关配对弹窗擦除配对码/SAS、解锁前 IPC 均返 `app_locked` |
| **`LAN-W7`** | 吊销已配对设备 | 强断会话、双写 `monotone_revoked_devices` + `manifest.revoked_devices`，重连被拒，UI 显示轮换提示 |
| **`LAN-W8`** | 不可达隔离超时 + `lan_peers.json` 损坏备份重置 | `5s` 内明确失败不挂死；`Corrupt` 经 `RESET` 备份 `.bak-corrupt-*` 且吊销未解除，`UnsupportedVersion` 硬拒 |

**外部环境验收矩阵（诚实标注）**：

| 编号 | 场景 | 当前状态 |
|---|---|---|
| **`LAN-EXT`** | 两台独立物理 Windows 机器跨真实 Wi-Fi/路由器自动发现、配对、Windows 防火墙「专用网络」放行弹窗、公共 Wi-Fi 客户端隔离实测、系统休眠/唤醒恢复 | **`BLOCKED`（待物理双机复核）** |
| **Android 行为** | Android 本地网络/组播权限、Doze/后台限制、二维码扫码配对、移动端 UI | **归属 Phase 4 / Phase 5** |

**最终门禁与收口**：
1. `Cargo.lock` `[[package]]` 精确 **`722`**；
2. `cargo test --workspace` 全绿（含 `app_lock` **`10 / 159 / 169`** 与 `backup_kind_for` 回归）；
3. `npm --prefix ui test` 与 `npm --prefix ui run build` 全绿；
4. 独立安全复审（重点审计 `lan/pairing.rs`、`lan/transport.rs`、`lan/discovery.rs` 与非阻塞锁屏钩子）；
5. 完成后仅做本地 git 提交（不 push），输出 Phase 3 验收报告。
