# 后续补测清单（物理桌面复核 & 外部 OpenSSH 主机 B）

- 日期：2026-12-22
- 目的：集中登记 Phase 0 收口（SEC-1、M2c B2-B1、M2c B2-B2、M2b、F5 Task 2–6 / B2-A）中已完成代码与自动化/隔离回环验收、仅剩**人工物理桌面操作**或**外部真实 OpenSSH 主机 B**的补测项。
- 原则：下列项目未独立复核闭环前，在 [foundation.md](file:///e:/Projects/TKtermial/docs/ops/foundation.md) 与各自验收报告中均**保持 `⚠️` / `BLOCKED`**，不得提前标 `PASS`。

---

## 一、人工物理桌面复核项（约 10–15 分钟，可一次性集中执行）

### 1. M2c B2-B2 — `IE-W5` 资源管理器物理聚焦与高亮
- 关联报告：[2026-12-21-m2c-import-export-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-21-m2c-import-export-report.md)
- 已通过部分：原子备份 `bookmarks.json.bak-import-<unix_ms>` 生成、锁定态 `VaultOverlay` 三按钮可见、`vault_list_backups` 与 `local_reveal_path` 返回 `Ok`、锁定态 `ImportPreviewDialog` `zIndex={52}`、手工拷回恢复可用。
- **待补测步骤**：在已锁定凭证库且存在 `bookmarks.json.bak-import-*` 的隔离实例中，点击 `VaultOverlay` 底部「定位备份」，人工目视确认 Windows 资源管理器窗口弹出至前台并高亮选中最新备份文件。

### 2. SEC-1 — 物理关闭与销毁竞态
- 关联报告：[2026-12-21-sec1-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-21-sec1-report.md)
- 已通过部分：自动化真机 Round 1–3 已闭环 `W1`（`Esc` + `WM_CLOSE`）、`W2`（D5 取消不覆写旧秘密）、`W3`（完整 PTY `ok: true`）、`W4`（真实 `age` v1 夹具升级 + `bak-sec1-*` SHA-256 一致）、`W5`、`W6`（后台拒弹 + 并发 `Busy`）、`W7`（Ed25519 `ok: true`）、`W8`（210 字符前缀无截断 + 同形警示 + bidi 拒弹）、`bak-orphan-*`。
- **待补测步骤**：
  - [ ] `W1`：真人鼠标点击原生确认框右上角 `×`，确认返回取消且零写入；
  - [ ] `W6`：原生 `MessageBoxW` 打开期间触发主窗口关闭/销毁，确认无崩溃、无悬挂弹窗、无数据损坏。

### 3. M2c B2-B1 — 快捷命令与命令面板物理交互
- 关联报告：[2026-12-04-m2c-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-04-m2c-report.md)
- **待补测步骤**：
  - [ ] 物理按键 `Ctrl+Shift+P` 唤起命令面板（且不向 PTY 透传）；
  - [ ] 中文 IME 组合态输入与 `Esc` 行为；
  - [ ] WebView2 剪贴板插件失败/权限路径；
  - [ ] 多行快捷命令发送到真实 PTY；
  - [ ] 屏幕阅读器朗读核查；
  - [ ] 命令面板与管理弹窗真实窗口逐屏视觉复核。

### 4. M2b — 物理按键补充确认（非阻塞，回环 `PF-W1..W8` 已全通）
- 关联报告：[2026-12-22-m2b-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m2b-report.md)
- **待补测步骤**：
  - [ ] 物理按键 `Ctrl+Shift+U` 在 WebView2/xterm.js 中直达右侧「隧道」面板且不向 PTY 写入原始字节（合成事件已通过）。

### 5. F5 Task 5 / 5a / 6 / 全局浅色 / WebView2 原生边界
- 关联计划：[2026-11-24-file-management-f5.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-24-file-management-f5.md)
- **待补测步骤**：
  - [ ] OS 缩放 `100% / 125% / 150% / 200%`（注明 `200%` 在 `1920×1080` 可能超出工作区限制）；
  - [ ] 主窗口最大化 / 还原 / 全屏往返、侧栏 `280px` 视觉、`popout` `720×480` 往返与 `80×24` `SIGWINCH`；
  - [ ] 物理 `Ctrl+R / P / U / N / T / W / F` 终端快捷键传播与原生 autofill 外观；
  - [ ] 真实 Windows 资源管理器拖入上传（含空格 / 逗号路径）与拖动滚动；
  - [ ] `1k / 10k / 50k` 大目录虚拟滚动体感与离线 UNC 超时表现；
  - [ ] 设置页真实像素、长路径、`alertdialog` 叠放与关闭回焦；
  - [ ] 浅 / 深双主题最终逐屏视觉对比度终检。

### 6. M3 B4（M3b-1）— `LOCK-W3` / `LOCK-W7` 物理硬件与桌面项
- 关联报告：[2026-12-22-m3-b4-app-lock-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b4-app-lock-report.md)
- 已通过部分：自动化隔离验收已闭环 `LOCK-W1`（含真实 loopback SSH PTY `Ctrl+Shift+L` 零 `0x0C`）、`LOCK-W2`（10 命令 `app_locked` 门禁）、`LOCK-W4`（5 次错密 `15s` 退避与重启抗性）、`LOCK-W5`（模式 A / 模式 B `Missing` / 损坏 `vault.json` 降级）、`LOCK-W6`（`SftpPopout` 全根与 Win32 `GetWindowTextW` 静态 `"TKTERMINAL"` 双遮蔽）、`LOCK-W8`（损坏 `app_lock.json` fail closed 不覆写 + 深/浅主题 + `1024×680` 窄窗）、`LOCK-W3` 策略收紧/放宽与前后台对账、`LOCK-W7` `CloseAskDialog` `z=75` 叠放与模态守卫。
- **待补测步骤**：
  - [ ] `LOCK-W3`：启用空闲自动锁定（`5` 分钟）后令系统进入物理 Windows 睡眠 / Modern Standby 并唤醒，确认唤醒瞬间对账立即锁定不闪屏、解锁后传输/隧道对账正常；
  - [ ] `LOCK-W7`：锁定态下物理鼠标右键点击系统托盘图标，确认「锁定应用」置灰可见且「退出 TKtermial」可直接退出；
  - [ ] `LOCK-W7`：触发原生 Win32 `MessageBoxW` 在途期间空闲超时不抢占自动锁屏、物理键鼠确认/取消后行为正常，且挂起 `TwoFactorPromptDialog` 时锁屏自动取消无错误 toast（物理 UI 复核）。

### 7. M3 B6（M3b-3）— `SH-W2` / `SH-W4` / `SH-W7` 物理桌面与真实 Shell 交互项
- 关联报告：[2026-12-25-m3-b6-shell-log-highlight-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-25-m3-b6-shell-log-highlight-report.md)
- 已通过部分：自动化隔离验收（Round 1 + Round 2 复验）已闭环全部 `SH-W1..SH-W8`（含 Bug #1/#2/#3 复验闭环）。
- **待补测步骤**：
  - [ ] `SH-W2`：物理键盘按 `Ctrl+Shift+ArrowUp/Down`（弹出层打开与关闭态）与中文 IME 组合态下跳块及零 PTY 泄漏；
  - [ ] `SH-W4` / `SH-W7`：点击「在资源管理器中显示日志目录」「在资源管理器中显示配置目录」及备份「在资源管理器中显示」，人工目视确认 Windows 资源管理器窗口弹出前台并高亮选中目标；
  - [ ] `SH-W1..W2`：在真实外部 Linux（bash / zsh / fish）与 Windows PowerShell 中手动粘贴只读集成片段，端到端验证多行命令、复杂 prompt 与 `OSC 133` 交互。
  - [ ] `SH-W3` / `SH-W5`：Bug #1–#3 修复复验时补充 **50 MiB 满额物理大文件写入**、真实 10k 行高速输出体感与 emoji/全角字体对齐复核。

### 8. M3 B7（M3b-4）— 会话恢复物理桌面与打包边界项
- 关联报告：[2026-12-25-m3-b7-session-restore-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-25-m3-b7-session-restore-report.md)
- 已通过部分：自动化隔离验收已闭环 `SR-W1..SR-W8`（8/8 PASS，零生产 Bug）。
- **待补测步骤**：
  - [ ] 物理 Windows Explorer 窗口前台视觉聚焦与 `session-restore/` 定位（`local_reveal_path` 已返回 `ok: true`）；
  - [ ] 真实 `exit_from_tray`、任务管理器强杀、系统关机与崩溃路径验证（UI 与设计已诚实声明不自动保存）；
  - [ ] 真实 NSIS 安装包卸载后 `<app_data_dir>/session-restore/` 保留确认（以及卸载前点击「清除全部恢复快照」彻底擦除确认）。

### 9. Phase 1a — 数据与存储物理桌面项
- 关联报告：[2026-12-25-phase1a-data-consolidation-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-25-phase1a-data-consolidation-report.md)
- 已通过部分：自动化隔离验收（Round 1 + Round 2 复验）已闭环全部 `DC-W1..DC-W8`（8/8 PASS）。
- **待补测步骤**：
  - [ ] 点击设置页「数据与存储」中「在资源管理器中显示」/「定位文件」（`data_store_reveal_target` 已返回 `ok: true`），人工目视确认 Windows Explorer 窗口弹出前台并高亮选中对应文件或回退目录。

### 10. Phase 1b — 同步与加密快照物理桌面项
- 关联报告：[2026-12-25-phase1b-sync-engine-snapshot-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-25-phase1b-sync-engine-snapshot-report.md)
- 已通过部分：自动化隔离验收已闭环全部 `SN-W1..SN-W8`（8/8 PASS，含真实 Win32 `#32770` 保存/打开对话框驱动，零生产 Bug）。
- **待补测步骤**：
  - [ ] 人工物理鼠标操作 Win32 `GetSaveFileNameW` / `GetOpenFileNameW` 对话框导出/导入 `.tkman` 与 `.tksnap` 文件；
  - [ ] 点击「同步与备份」中「打开数据目录」按钮，人工目视确认 Windows Explorer 窗口弹出前台。

### 11. Phase 2a — WebDAV 云端同步物理桌面项
- 关联报告：[2026-12-26-phase2a-webdav-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-26-phase2a-webdav-report.md)
- 已通过部分：隔离真实 WebView2 + Python WebDAV loopback 验收已闭环全部 **`WD-W1..WD-W8`（8/8 PASS，Round 2 复测闭合 Bug #1 与 Bug #2）**。
- **待补测步骤**：
  - [ ] `sync_replicas.json` 损坏重置完成后点击「打开数据目录」，人工目视确认 Windows Explorer 前台聚焦并可见 `.bak-corrupt-*` 备份；
  - [ ] 凭证库锁定态下的主 UI 交互视觉复核（当前自动化主 UI 受锁库遮罩覆盖，锁库跳过逻辑已由 Rust 单测覆盖）。

### 12. Phase 2b — S3 兼容云端同步物理桌面项
- 关联报告：[2026-12-26-phase2b-s3-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-26-phase2b-s3-report.md)
- 已通过部分：隔离真实 WebView2 + 独立 AWS SigV4 验签 Python S3 loopback 验收已闭环全部 **`S3-W1..S3-W8`（8/8 PASS，零产品 Bug，SigV4 累计 `59 ok / 0 fail`，并闭合 Phase 2a `I-1`）**。
- **待补测步骤**：
  - [ ] 与 WebDAV 共用的物理桌面项：`sync_replicas.json` 损坏重置后「打开数据目录」人工目视 Explorer 前台聚焦。

### 13. Phase 2c — GitHub 私密 Gist 云端同步与三后端组合物理桌面项
- 关联报告：[2026-12-26-phase2c-gist-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-26-phase2c-gist-report.md)
- 已通过部分：隔离真实 WebView2 + **Gist/WebDAV/S3 三后端同场** loopback 验收已闭环全部 **`GI-W1..GI-W8`（8/8 PASS，零产品 Bug，21 张 PNG 独立目视通过）**。
- **待补测步骤**：
  - [ ] 与 WebDAV/S3 共用的物理桌面项：`sync_replicas.json` 损坏重置后「打开数据目录」人工目视 Explorer 前台聚焦。

### 14. Phase 3 — 局域网自动发现与 6 位配对码直连同步物理桌面项
- 关联报告：[2026-12-26-phase3-lan-sync-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-26-phase3-lan-sync-report.md)
- 已通过部分：双隔离真实 WebView2 窗口回环验收 Round 2 已闭环全部 **`LAN-W1..LAN-W8`（8/8 PASS，已修复并复测闭环 `BUG-1`、`UI-1` 与 `key_epoch` 断词，25 张 PNG 独立目视通过）**。
- **待补测步骤**：
  - [ ] `lan_peers.json` 损坏重置后点击「打开数据目录」，人工目视确认 Windows Explorer 前台聚焦并可见 `.bak-corrupt-*`；
  - [ ] 真人鼠标体验配对弹窗内点击 `IP:port`/`PIN` 输入框聚焦、选中复制 6 位配对码及双屏核验交互。

---

## 二、外部真实 OpenSSH 主机 B 补测项

### 1. M2b — `PF-EXT-B`
- 关联报告：[2026-12-22-m2b-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m2b-report.md)
- 前置条件：一台可达的真实外部 OpenSSH 主机 B，且 `sshd_config` 启用 `AllowTcpForwarding yes`。
- **待补测步骤**：
  - [ ] 实测 `-L`（本地转发访问远端服务）；
  - [ ] 实测 `-D`（`curl --socks5-hostname` 确认零客户端 DNS 泄漏）；
  - [ ] 实测 `-R`（固定端口与 `0` 端口，`bind_host` 覆盖 `127.0.0.1` / `localhost` / `0.0.0.0` / `::`），核对 OpenSSH 返回的 `forwarded-tcpip` `connected_address` 与客户端注册表 key 匹配情况；
  - [ ] 记录 `GatewayPorts` 行为与拒绝提示。

### 2. F5 Task 4 / B2-A — `T2b`（真实 sshd）
- 关联计划：[2026-12-04-phase0-closeout.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-04-phase0-closeout.md)
- **待补测步骤**：
  - [ ] 真实 sshd POSIX 权限展示（`mode`/`uid`/`gid`）；
  - [ ] `chmod` 成功、非法与服务器拒绝路径；
  - [ ] 远端 symlink 目录/文件不递归跟随与徽标展示；
  - [ ] 远端目录删除失败对账与重试；
  - [ ] `SHA256` 校验成功 / mismatch / `.part` 与带宽限速真实链路吞吐；
  - [ ] 交互式 sshd 配合 `SEC-1` 目标绑定真机复测。

### 3. M3 B3 — `TOTP-EXT`（真实 OpenSSH `pam_google_authenticator`）
- 关联报告：[2026-12-22-m3-b3-totp-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b3-totp-report.md)
- 前置条件：一台启用 `KbdInteractiveAuthentication yes` + `pam_google_authenticator` 的真实外部 OpenSSH 主机。
- **待补测步骤**：
  - [ ] `"Verification code: "` 自动填充直连成功；
  - [ ] 时间偏移/错误码回退 `TwoFactorPromptDialog` 手动验证；
  - [ ] `connection_test` 快速返回 `twoFactorRequired: true` 不挂起；
  - [ ] 挂起期关页签 `sshd` 立即断开日志核对；
  - [ ] `publickey + partial_success` 真实 OpenSSH 串联路径核验。

### 4. M3 B5（M3b-2）— `MON-EXT`（真实外部 Linux OpenSSH & BusyBox Alpine）
- 关联报告：[2026-12-22-m3-b5-monitor-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b5-monitor-report.md)
- 前置条件：至少一台真实外部 Linux OpenSSH 主机（Debian/Ubuntu/RHEL）与一台 BusyBox Alpine 主机/容器（建议另测一台存在无响应 NFS/CIFS 挂载或低 `MaxSessions` 限制的主机）。
- **待补测步骤**：
  - [ ] 验证真单行 `MONITOR_PROBE_COMMAND` 在 GNU coreutils Linux 与 BusyBox Alpine `/bin/sh` 均稳定返回完整分段标记；
  - [ ] 核对真实 `/proc/stat`、`/proc/meminfo`（含无 `MemAvailable` 老内核回退）、`/proc/loadavg`、`/proc/net/dev` 与 `df -kP` 输出准确性（及 ext4 5% 预留块与 `df` `Use%` 口径差异说明）；
  - [ ] 实测存在 stale NFS/CIFS/FUSE 挂载时 `timeout 2 df -kP` → `df -kPl` → `__TKMON_V1_DF_ERR__` 降级是否仅隔离磁盘区而不拖垮整帧；
  - [ ] 实测受限 shell（禁用 exec）与低 `MaxSessions`（如 `MaxSessions 2` 同时开 PTY + SFTP + 监控）下的降级表现与通道释放；
  - [ ] 实测高延迟/丢包链路下的 `5s` 超时通道关闭与 PTY 零阻塞体验。

### 5. M3 B7（M3b-4）— 外部真实 Linux TUI 与满额滚动压测项
- 关联报告：[2026-12-25-m3-b7-session-restore-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-25-m3-b7-session-restore-report.md)
- **待补测步骤**：
  - [ ] 真实外部 Linux `vim`/`less`/`tmux` 会话切换 alt buffer 断线重连交互，及 512 KiB / 2000 行满额滚动体感压测。
  - （本地 Windows Explorer / `exit_from_tray` / 强杀 / 关机 / 崩溃 / NSIS 卸载保留 3 项已归入 §一.8。）

### 6. Phase 2a — `WD-EXT`（外部真实 HTTPS WebDAV 服务端 & 双独立物理机）
- 关联报告：[2026-12-26-phase2a-webdav-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-26-phase2a-webdav-report.md)
- 前置条件：至少一个真实外部 HTTPS WebDAV 测试账号/目录（如 Nextcloud / 坚果云 / Synology WebDAV Server / 自建 Caddy+Apache）及两台独立物理机（或独立网络环境）。
- **当前状态**：`BLOCKED`（无外部 WebDAV 账号/凭据及第二物理机，绝不伪造 PASS）。
- **待补测步骤**：
  - [ ] 真实 TLS 证书（含系统根证书、Let's Encrypt / 企业私有 CA 与自签失败 fail-closed）握手验证；
  - [ ] 真实服务商对 `OPTIONS`/`PROPFIND`/`MKCOL`/`If-Match`/`If-None-Match: *`、`Depth` 限制、Basic / RFC 7616 Digest（含真实 `stale=true` nonce 轮换）、`429`/`503`/限流与跨源跳转的行为复测；
  - [ ] 两台独立物理机通过同一真实 HTTPS WebDAV 空间完成双向推拉收敛、SEC-1 `host-owned` 导入确认、墓碑冲突裁决与零明文抽检。

### 7. Phase 2b — `S3-EXT`（外部真实 HTTPS AWS S3 / R2 / MinIO / 阿里云 OSS & 双独立物理机）
- 关联报告：[2026-12-26-phase2b-s3-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-26-phase2b-s3-report.md)
- 前置条件：至少一个真实外部 HTTPS S3 兼容测试桶与 AK/SK（建议同时覆盖 AWS S3 / Cloudflare R2 / MinIO / 阿里云 OSS 之一，含 STS 临时凭据与 `virtual-hosted-style` TLS 证书）及两台独立物理机。
- **当前状态**：`BLOCKED`（无外部 S3 账号/桶/凭据与第二物理机，绝不伪造 PASS）。
- **待补测步骤**：
  - [ ] 真实 HTTPS `virtual-hosted-style` / `path-style` SigV4 签名握手、`ListObjectsV2` 分页、`If-None-Match: *` / `If-Match` 非对称支持度验证（含含 `.` bucket 的 TLS 通配证书提示核验）；
  - [ ] 真实 STS 临时 `session_token` 使用/轮换/过期提示与跨区域 `301`/`307` 重定向拒绝提示；
  - [ ] 两台独立物理机通过同一真实 S3 桶双向推拉收敛、零明文抽检与 WebDAV + S3 双副本共存验收。

### 8. Phase 2c — `GI-EXT`（外部真实 HTTPS GitHub Gist API + PAT & 双独立物理机）
- 关联报告：[2026-12-26-phase2c-gist-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-26-phase2c-gist-report.md)
- 前置条件：至少一个测试用 GitHub Secret Gist 与最小 `gist` scope Fine-grained/Classic PAT（以及可选 GHES 实例）与两台独立物理机。
- **当前状态**：`BLOCKED`（无外部真实 GitHub Gist API 账号/PAT 与第二物理机，绝不伪造 PASS）。
- **待补测步骤**：
  - [ ] 真实 GitHub REST API `GET`/`PATCH /gists/<id>`、`public: true` 拒绝、`truncated: true` 保护、`If-None-Match`/`304`、`403` rate-limit 与 `422` 映射验证；
  - [ ] 真实 >1 MiB 多分片包写入与缩包尾片 `null` 清理（确认不影响非 `tk_*` 用户文件）；
  - [ ] 两台独立物理机通过同一 Secret Gist 完成连续多轮增量推拉收敛、零明文抽检与 WebDAV/S3/Gist 三后端组合矩阵复核。

### 9. Phase 3 — `LAN-EXT`（双独立物理 Windows 机器真实局域网联调）
- 关联报告：[2026-12-26-phase3-lan-sync-report.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-26-phase3-lan-sync-report.md)
- 前置条件：两台处于同一物理局域网（Wi-Fi/有线路由器）的独立 Windows 10/11 机器，并可选准备带客户端隔离的访客 Wi-Fi 与 VPN/WSL2 多网卡环境。
- **当前状态**：`BLOCKED`（无第二台物理 Windows 机器与真实无线路由器环境，绝不伪造 PASS）；Android 本地网络/组播权限、Doze/后台、二维码扫码配对与移动端 UI 归属 **Phase 4 / Phase 5**。
- **待补测步骤**：
  - [ ] 两台物理 Windows 机器跨真实 Wi-Fi/路由器自动发现（IPv4 `239.255.77.84:47890` 与 IPv6 `[ff02::746b:7379]:47890`）与手动 `IP:port` 兜底；
  - [ ] 首次启用时 Windows 防火墙「专用网络」放行弹窗（确认无静默提权改规则、公共网络不放行）；
  - [ ] 公共 Wi-Fi 客户端隔离下 `5s` 明确失败提示不挂死；
  - [ ] 物理系统休眠 / Modern Standby 唤醒后组播与监听恢复；
  - [ ] 真实双机配对、双向主动同步（含 `A -> B` 与 `B -> A`）、吊销强断与 `key_epoch` 提示复核。

---

## 三、跨阶段已知观察项（非 Phase 0 阻塞）

1. **`StoreDoc`（`bookmarks.json`）schema_version 与未知字段保真（已由 Phase 1a 闭环）**：现为 `schema_version: 2` + 顶层 `extra` 保真 + 升级前 `.bak-schema-*` 备份与大小写不敏感豁免误删 + 未来/非整数版本只读保护（注：降级回旧版写回会丢新字段，可由 `.bak-schema-*` 恢复）。
2. **`release` 构建默认未注册 `tauri_plugin_log`**：SEC-1 `target_binding` 审计日志在 release 构建下无磁盘落地（可在后续发布加固中评估）。
3. **M2d 延后项**：按 `2026-12-04-phase0-closeout.md` R-12 延后（延迟徽标、最近/常用、拖拽排序、多选批量开标签、screen/tmux 矩阵、字体子集化、code-split 等）。
4. **M2b 非阻塞 Minor**：`results.json` 中 `PF-W7.evidence.local_tab_check` 建议合并 `local_tab_check.json`；`1024px` 既有底栏 `主机:端口`/`认证` 省略号截断（非隧道面板问题）。
5. **Phase 0 非阻塞 Minor**：`sftpPopout.test.tsx:384,446` 缩进 2 空格差异；`.sftp-partial-notice` 暗色对比度 `4.52:1`（刚好过 AA `4.5:1`）。
6. **SEC-1 边界（保持显式声明）**：不宣称抵御被攻陷 WebView；`SEC-2`（共享凭证无目标绑定）、`SEC-3`（本机 shell / 删备份无原生确认）、`D8`（DPAPI CurrentUser 同账户可读）维持既定边界。
