# M3 B5（M3b-2）：SSH exec 监控面板隔离真机验收报告

- 日期：2026-12-22
- 批次：M3 B5（M3b-2：SSH exec 监控面板，Task 4 隔离真机验收）
- 依据计划：[2026-12-22-m3-b5-monitor.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b5-monitor.md)
- 设计依据：[2026-12-22-m3-b5-monitor-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-12-22-m3-b5-monitor-design.md)
- 总体结论：**`MON-W1..MON-W8` 全部 `PASS`（8/8 通过，隔离 loopback SSH + WebView2 CDP 真机窗口）**；**`MON-EXT` 诚实标 `BLOCKED`**（无外部真实 Linux OpenSSH / BusyBox Alpine 主机，已登记至 [2026-12-22-deferred-physical-acceptance.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-deferred-physical-acceptance.md)）。
- 约束遵守：零修改生产代码、零修改仓库内 `src-tauri/tauri.conf.json`、零新增第三方依赖、零 `git commit`。

---

## 1. 隔离环境与安全铁律证明

### 1.1 构建与运行环境
- OS / Runtime：Windows + WebView2（CDP 端口 `9235`）+ Python 3.14.7（`paramiko 5.0.0`、`websockets 17.4`）
- 隔离配置：`D:\dev-env\tmp\tk-accept-monitor-20261222\tauri-isolated.json`（覆盖 `identifier = "com.tktermial.app.acceptmonitor"`、`productName = "TKTERMINAL-ACCEPT-MONITOR"`）
- 隔离构建：`CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'`，产物 `D:\dev-env\tmp\tk-accept-monitor-20261222\tktermial-accept-monitor.exe`（`39,426,048` bytes，见 `build-isolated.log`）
- 测试脚本：`mock_ssh_monitor_server.py`、`accept_monitor.py`、`verify_w6.py`
- 原始证据 JSON：`D:\dev-env\tmp\tk-accept-monitor-20261222\results.json`（`MON-W1..W5/W7/W8`）与 `results_w6.json`（`MON-W6`）
- 收尾清理：已删除 `%APPDATA%\com.tktermial.app.acceptmonitor` 与 `%LOCALAPPDATA%\com.tktermial.app.acceptmonitor`（确认 `exists=False`）；保留 `D:\dev-env\tmp\tk-accept-monitor-20261222\` 供终审代理独立核查。
- 预存进程保护：用户已运行的 `tktermial`（PID `32676`，路径 `C:\Users\橙先生\AppData\Local\tktermial\tktermial.exe`）全程未触碰，收尾后确认仍在运行。

### 1.2 真实 `%APPDATA%\com.tktermial.app` 前后 SHA-256 零变化证明

| 文件 | 运行前大小 | 运行前 SHA-256 | 运行后大小 | 运行后 SHA-256 | 结论 |
|---|---:|---|---:|---|---|
| `bookmarks.json` | 9955 | `7CF4127F5850445D6C2BBC285D615EBDA319A3FA4D35B6F3DAF12B4D1EBA4E22` | 9955 | `7CF4127F5850445D6C2BBC285D615EBDA319A3FA4D35B6F3DAF12B4D1EBA4E22` | 字节零变化 |
| `known_hosts` | 1625 | `51299FEDC0EA7CB90926972F0DE4168AF43F4C8B4FFAA964611ED5D00D44B32A` | 1625 | `51299FEDC0EA7CB90926972F0DE4168AF43F4C8B4FFAA964611ED5D00D44B32A` | 字节零变化 |
| `vault.json` | 4375 | `B43FEB4427F6C3364B5AE0A3DEA3237D56DB6E39091DA94823A222B60778EC17` | 4375 | `B43FEB4427F6C3364B5AE0A3DEA3237D56DB6E39091DA94823A222B60778EC17` | 字节零变化 |

### 1.3 静态与安全扫描核验
- **依赖零新增**：`git diff -- core/Cargo.toml src-tauri/Cargo.toml Cargo.lock ui/package.json` 输出 `0` 行。
- **秘密扫描**：对 `D:\dev-env\tmp\tk-accept-monitor-20261222\` 下全部 `*.json`、`*.log`、`*.py` 扫描私钥头、`sk-`/`ghp_`/`AKIA`/`xoxb-` 模式，`SECRET_HITS=0`（测试凭据均为合成 loopback 夹具）。
- **样式零硬编码色值 / 零 `backdrop-filter`**：`components.css` `.monitor-*` 区块命中 `0`；`SparklineChart.tsx` 命中 `0`。

---

## 2. 逐项验收结果矩阵（`MON-W1..MON-W8` + `MON-EXT`）

> **注记（执行顺序与脚本口径）**：`results.json` 由 `accept_monitor.py` 完整跑通 `MON-W1..W5`、`MON-W7`、`MON-W8`（7 项 `PASS`）；其尾段 `MON-W6` 重启重连因脚本未在 `unlock` 后等待台账行加载即退出，随后由独立脚本 `verify_w6.py` 复用同一隔离 `ISO_APPDATA` 补跑完成并产出 `results_w6.json`（`MON-W6 PASS`）。此外在 `MON-W5` 初次探测中还顺带实证了 TKtermial 既有 Task 14（`AUTO_RECONNECT_DELAY_MS = 1_500`）意外断线自动重连行为：断开 `tid=2748977213328` 后 `1.5s` 自动建起新会话 `tid=2748977215008` 并无缝恢复采样。随后在 `accept_monitor.py` 中于断线断言窗临时关闭 mock `accept_enabled` 得以完整校验断开态 UI 与 `execDelta=0`。

| 编号 | 状态 | 关键实测证据 | 对应截图 |
|---|---|---|---|
| **MON-W1** | **PASS** | ① 打开面板前 `exec_before_open=0`；② 纯 `Ctrl+M` 向 PTY 发送 `0x0d`（`\r`）；③ `Ctrl+Shift+M` 切换展开/收起且 PTY 零泄漏（`b''`）；④ 首帧 `cpuPending="等待基准差值"`（零假 `0%`），内存 `61.0%`、负载 `1.09`、Swap `22.0%` 即时展示；⑤ 第 3 帧起 `cpu=50.9%`（`用户 39.3% · 系统 11.6% · IO 6.2%`）、`mem=67.0%`、内联 SVG `8` 条 path 且零 `NaN`；⑥ `.sftp-panel-tabs` 三 tab WAI-ARIA 键盘导航 `['监控','文件','隧道1','监控','文件','监控']`（`tabCount=3`）；⑦ 折叠窄条 `Activity` 按钮可重新展开。 | `w1_baseline_pending.png`、`w1_live_curves.png`、`w1_collapsed_rail.png` |
| **MON-W2** | **PASS** | ① 暂停后 `exec` 计数 `6 → 6`（`delta=0`）；② 暂停态手动刷新精确触发 1 次（`6 → 7 → 7`）且维持暂停；③ `10s`/`5s`/`2s` `aria-pressed="true"` 切换生效；④ `5s` 间隔在 `2.8s` 内 `delta=0`；⑤ 切至「文件」tab 后 `3.2s` 内 `delta=0`；⑥ 收起面板后 `3.2s` 内 `delta=0`（`is_col=True, data_open_after=0`），无后台轮询泄漏。 | — |
| **MON-W3** | **PASS** | ① `__TKMON_V1_DF_ERR__`：仅磁盘区显示「磁盘信息暂不可用（可能存在无响应挂载）」，CPU `55.8%` / 内存 `64.0%` / 负载 `0.85` 正常；② 单网卡回绕（`net_wrap`，间隔 `>200ms` 避开 `too_short` 保护窗）：仅网络图显示「等待网络基准差值」，CPU 保持 `50.1%`（`cpuPending=None`）；③ 含 `\x1b[31m`、OSC `\x1b]0;evil\x07`、Bidi `\u202e`、中文 `'服'`（UTF-8 `0x9C` 续字节）与 >180 字符挂载点及网卡名清洗后：挂载点为 `['/', '/mnt/服务目录', '/mnt/长路径服测试…(128 chars)', '/devdata']`，网卡为 `['服eth0', 'wlan0']`（`lo`/`tmpfs`/`overlay` 已过滤、`/devdata` 保留），零 ANSI/OSC/Bidi/控制字符泄漏，零横向溢出（`309<=309`）。 | `w3_df_err.png`、`w3_sanitize.png`、`w3_sanitize_disks.png` |
| **MON-W4** | **PASS** | ① `Darwin` → 提示「当前主机系统（Darwin）暂不支持实时监控（首版仅支持 Linux）。」并自动暂停（`execDelta=0`）；② 拒绝 `exec` → 提示「远端拒绝执行只读监控命令…」并自动暂停（`execDelta=0`）；③ stdout > 256 KiB → 提示「远端监控输出超出安全上限（256 KiB），已停止采集。」并自动暂停（`execDelta=0`、`chanClosed=True`）；④ 挂起 >5s → `elapsed=5.08s` 提示「监控采样超时（超过 5 秒）…」且 **`chanClosed=True`**；⑤ `output_limit` 与 `timeout` 之后通过 `session_write` 发送 `__PING__\r`，mock SSH 确认回送 `PONG-PTY-ALIVE` 且终端画面可见，PTY 通道完全健康。 | `w4_darwin.png`、`w4_output_limit.png`、`w4_timeout_pty_alive.png` |
| **MON-W5** | **PASS** | ① SSH 断开（断言窗关闭 mock `accept_enabled`）→ 展示 `monitor-panel-disconnected` 与「关闭分屏」按钮，`execDelta=0`；② 重启允许连接并点击「重试↵」重连建立新会话（`old_session_id=1` → `new_session_id=2`）→ 自动重置状态并恢复实时 CPU/内存/网络曲线。另在早期探测中实证 Task 14 自动重连亦会切换到新传输（`tid=2748977213328 → 2748977215008`）并自动恢复采集。 | `w5_disconnected.png`、`w5_reconnected.png` |
| **MON-W6** | **PASS** | ① `localStorage` 仅含既有 7 键，零监控/趋势键；`sessionStorage` 为空；② `<app_data_dir>` 前后仅 `['bookmarks.json', 'known_hosts', 'vault.json']`，零监控落盘文件；③ 重启应用并重连后，面板默认收起（`restart_panel_collapsed=true`），打开后从 `baselinePending`（「等待基准差值」）全新开始；④ `console_errors=[]`、`exceptions=[]`。 | — |
| **MON-W7** | **PASS** | ① 开启应用锁后在延迟 `2.2s`（含独有哨兵 `MemTotal = 99998888 kB ≈ 95.4 GiB`）的 `exec` 在途期间触发锁定；② `AppLockOverlay` 完全遮蔽面板；③ 锁定态直调 `monitor_sample` 返回 `{"ok": false, "err": "app_locked"}`；④ 锁定期间 `exec` 计数 `24 → 24`（`delta=0`），延迟响应返回后零哨兵指标泄漏（`has_sentinel=false`）、零错误 toast（`toast_count=0`）；⑤ 解锁后立即快照确认为空（`mem=None, cpu=None`），恢复后从 `baselinePending` 重建基准并重新出曲线。 | `w7_locked_overlay.png` |
| **MON-W8** | **PASS** | ① 隧道数字 badge 共存实测为真实 `listening` 隧道（`{"text": "1", "cls": "sftp-panel-tab-badge listening"}`）；② `1024×680` 深色/浅色均无横向溢出（`309<=309`）；③ 拖拽至最小宽 `280px` 含隧道 badge 共存下内容区与标题栏均无溢出（`269<=269`、`279<=279`）；④ `--green-text` 实测对比度：浅色 `#1f6b44` on `#f2f4f1` = **`5.85:1`**，深色 `#63b57f` on `#161c19` = **`6.96:1`**（均远超 WCAG AA `4.5:1`）；⑤ 磁盘 3 级警示色实测命中 `level-ok`（40%/42%）/`level-warn`（78%）/`level-danger`（93%）；⑥ 面板术语严格使用「主机」（零「服务器」）。 | `w8_1024x680_dark.png`、`w8_1024x680_dark_disks.png`、`w8_1024x680_light.png`、`w8_1024x680_light_disks.png`、`w8_280px_badge_dark.png`、`w8_280px_badge_light.png` |
| **MON-EXT** | **BLOCKED** | 需真实外部 Linux OpenSSH 主机（Debian/Ubuntu/RHEL）与 BusyBox Alpine 容器/主机实测真实 `/proc`、`timeout 2 df -kP`、stale NFS 降级与 `MaxSessions` 交互，loopback 无法替代。已登记至 [2026-12-22-deferred-physical-acceptance.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-deferred-physical-acceptance.md)。 | — |

---

## 3. 截图清单与亲自目视核查结论

全部 18 张截图位于 `D:\dev-env\tmp\tk-accept-monitor-20261222\shots\`，均通过 `read_file` 亲自目视核查：

| 文件名 | 大小（bytes） | 目视结论 |
|---|---:|---|
| `w1_baseline_pending.png` | 72,498 | CPU 卡片与图表均诚实展示「等待基准差值」（零假 `0%`），内存/负载/Swap 即时正常渲染。 |
| `w1_live_curves.png` | 72,219 | 标题栏「文件 \| 隧道 1 \| 监控」单行排布整齐；绿色「采集中」与双 KPI/CPU/内存 SVG 曲线清晰。 |
| `w1_collapsed_rail.png` | 47,193 | 折叠窄条依次展示文件、带绿色 `1` badge 的隧道图标、监控 `Activity` 图标，间距清晰。 |
| `w3_df_err.png` | 72,753 | 仅磁盘区不可用提示，CPU/内存/负载与 SVG 曲线继续正常工作。 |
| `w3_sanitize.png` | 73,041 | 顶部 KPI 与双曲线正常，可见 `baselinePending` 断线间隙，零乱码。 |
| `w3_sanitize_disks.png` | 81,158 | 网络双线清晰，`服eth0` 与 `wlan0` 正常；磁盘挂载 `/mnt/服务目录`（78% 黄条）、超长 `93%` 红条省略号截断、`/devdata`（40% 绿条）均正确无溢出。 |
| `w4_darwin.png` | 71,559 | 红色告警横幅诚实显示 `Darwin` 不支持与「重试」按钮，状态「已自动暂停」。 |
| `w4_output_limit.png` | 70,310 | 红色告警横幅提示超出 `256 KiB` 上限并「已自动暂停」。 |
| `w4_timeout_pty_alive.png` | 72,456 | 琥珀色超时横幅可见，左侧终端同时清晰显示 `PONG-PTY-ALIVE`，证实 PTY 完好无损。 |
| `w5_disconnected.png` | 63,110 | 监控面板停采并显示断开提示与「关闭分屏」按钮，终端显示断线与「重连」横幅。 |
| `w5_reconnected.png` | 70,863 | 重连新会话（`sid2=2`）后监控自动恢复采集并绘出新趋势线。 |
| `w7_locked_overlay.png` | 28,615 | `AppLockOverlay` 全屏不透明遮蔽，零监控指标泄漏。 |
| `w8_1024x680_dark.png` | 68,084 | `1024×680` 深色主题布局均衡，终端与监控面板均无裁切或横向滚动条。 |
| `w8_1024x680_dark_disks.png` | 78,150 | 深色主题网络双线 + 42% 绿 / 78% 黄 / 93% 红 / 40% 绿磁盘条层级分明。 |
| `w8_1024x680_light.png` | 68,526 | `1024×680` 浅色主题清晰干净，`--green-text` 对比度舒适易读。 |
| `w8_1024x680_light_disks.png` | 77,987 | 浅色主题网络与磁盘三色警示条对比度良好、无溢出。 |
| `w8_280px_badge_dark.png` | 66,784 | `280px` 最小宽 + 隧道 `1` badge 共存：标题栏与工具条均单行排布、无重叠/无横向滚动条。 |
| `w8_280px_badge_light.png` | 67,170 | `280px` 浅色 + 隧道 `1` badge 共存：对比度清晰、无溢出。 |

---

## 4. 非阻塞观察项（Minor，不阻碍合入）

1. **窄宽下 KPI 副文案省略截断**：在 `320px` 默认宽及 `280px` 最小宽下，CPU 副文案（如 `用户 39.8% · 系...`）与内存/Swap 总字节（`9.76 GiB / 16....`）按 `text-overflow: ellipsis` 单行截断（悬停 `title` 可见完整口径说明），功能无损；后续可视需要微调为换行或紧凑缩写。
2. **`1024×680` 既有底栏换行/省略**：底部连接详情栏在 `1024px` 宽下「名称」与「认证」列窄化（属既有外壳布局，已在 [2026-12-22-deferred-physical-acceptance.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-deferred-physical-acceptance.md) 三.4 已知观察项中记录，非监控面板问题）。
3. **无外部真实主机项**：`MON-EXT` 已按诚实原则标 `BLOCKED` 并登记补测清单。
