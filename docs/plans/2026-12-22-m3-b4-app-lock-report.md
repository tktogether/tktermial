# M3 B4（M3b-1）：本地应用锁 / 锁屏隔离真机验收报告

- 日期：2026-12-22
- 关联计划：[2026-12-22-m3-b4-app-lock.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b4-app-lock.md)
- 细化设计：[2026-12-22-m3-b4-app-lock-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-12-22-m3-b4-app-lock-design.md)
- 延期物理补测登记：[2026-12-22-deferred-physical-acceptance.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-deferred-physical-acceptance.md)

## 一、固定门禁与隔离环境摘要

- **隔离二进制**：通过 `--config D:\dev-env\tmp\tk-accept-lock-20261222\tauri-isolated.json`（覆盖 `identifier = "com.tktermial.app.acceptlock"`、`productName = "TKTERMINAL-ACCEPT-LOCK"`）构建，**未修改仓库内 `src-tauri/tauri.conf.json`**。
  - 构建输出：`D:\dev-env\tmp\tk-accept-lock-20261222\tktermial-accept-lock.exe`（`39,147,520` 字节，`CARGO_TARGET_DIR=D:/dev-env/tmp/tk-dev-target`），`tsc -b && vite build`（`576ms`）与 Cargo debug 构建零错误完成。
- **自动化驱动**：WebView2 CDP（端口 `9231`）+ Win32 `GetWindowTextW` / `EnumWindows` / `PostMessageW(WM_CLOSE)` / `SetWindowPos` + 本地 `paramiko` loopback SSH（含 PTY 与 SFTP 子系统存根，合成测试夹具占位口令，零真实凭证）。
- **执行轮次**：
  - Round 1（`accept_lock.py` → `results.json`）：完整覆盖 `LOCK-W1/W2/W3/W4/W5a/W5b/W7/W8` 与主题/窄窗/损坏态截图。
  - Round 2（`accept_lock_r2.py` → `results_r2.json`）：经真实 UI「新建主机」建立 loopback SSH 会话（`session_id=1`），补齐真实 PTY `Ctrl+Shift+L`、`SftpPopout` 全根 + Win32 OS 标题双遮蔽（`LOCK-W6`）及 `LOCK-W5c` 空/`age` 损坏 `vault.json` 降级检查。
- **生产代码与仓库改动**：零修改 `core/`、`src-tauri/`、`ui/`、`Cargo.toml`、`Cargo.lock`、`package.json`；零 `git commit`。
- **真实用户进程**：验收全程未触碰既有 `tktermial.exe`（PID `32676`），仅按 PID 启停本轮隔离进程。

## 二、`LOCK-W1..LOCK-W8` 逐项验收结论

| 用例 | 结论 | 核心证据 |
|---|---|---|
| **LOCK-W1** | **PASS** | 设置页启用生成 `app_lock.json`：`schema_version: 1`、`enabled: true`、`iterations: 600000`、`kdf: "pbkdf2-hmac-sha256"`，无明文口令，无 `.tmp` 残留，`localStorage` 无 `app_lock` 键；文件头「锁定」按钮与 `Ctrl+Shift+L` 均可触发锁屏；Round 2 真实 loopback SSH 终端（`session_id=1`）聚焦按 `Ctrl+Shift+L`：`locked: true`、`pty_saw_0x0c: false`、`pty_bytes_delta: 0`；解锁后会话与 `tunnel_list` 正常。 |
| **LOCK-W2** | **PASS** | 锁定态直调 10 个门禁命令全部返回 `app_locked`（`bookmarks_list`、`transfer_list`、`shell_probe`、`credentials_list`、`session_write`、`remote_list`、`export_bookmarks_to_path`、`pick_import_file`、`local_list_dir`、`sftp_popout_open`）；未生成导出文件；`app_lock_status` 与 `vault_status` 正常返回且零秘密/零主机名泄露。 |
| **LOCK-W3** | **BLOCKED**（自动化子项全通） | 自动化验证通过：`app_lock_activity` 正常；`lock_vault_on_lock: false -> true` 收紧免密生效、`true -> false` 放宽无口令被拒且带口令通过；前后台 `focus`/`visibilitychange` 对账不闪屏；解锁后 `transfer_list` 与真实 `tunnel_list` 对账均成功。**BLOCKED 原因**：真实 5 分钟空闲倒计时由单元/集成测试覆盖；物理 Windows 硬件休眠 / Modern Standby 唤醒须人工硬件复核。 |
| **LOCK-W4** | **PASS** | 连续 5 次错密触发 `throttled`（`failedAttempts: 5`、`retryAfterSecs: 15`），锁屏覆盖层呈现 `aria-live="polite"` 倒计时「尝试次数过多，请等待 15 秒后重试。」且解锁按钮禁用；杀掉隔离 PID 并重启后 `app_lock_status` 仍保持 `locked: true`、`failedAttempts: 5`、`retryAfterSecs: 13`；冷却到期解锁后归零；设置侧 `app_lock_change_passphrase` 错密递增共享计数至 `1` 并可经解锁清零。 |
| **LOCK-W5** | **PASS** | 模式 A（加密 `vault.json`）主口令无损重置：`app_lock.json` 移除且 `vault.json`/`bookmarks.json` SHA-256 零变化；模式 B（`VaultSlot::Missing`）经 UI 勾选 + 输入「重置」破坏性重置成功，生成 `app_lock.json.bak-reset-1797910636219` 且 `bookmarks.json` 零变化；`LOCK-W5c` 空 `vault.json` 准确返回 `vaultCorrupt: true` 与 `recoveryMode: "destructive"`，损坏 `age` `vault.json`（`hasVaultMaster: true`）提交主口令重置后报错「凭证库文件无法校验，可改用破坏性重置恢复访问。」并显式高亮降级模式 B 按钮（`is-danger`）。（注：Round 1 初次夹具以 `{` 开头命中机器库嗅探分支故标 `destructive`，Round 2 已补齐空文件与 `age` 损坏两类真路径并全部通过。） |
| **LOCK-W6** | **PASS** | 真实 loopback SSH 会话打开 `SftpPopout`：锁定前 Win32 `GetWindowTextW` 为 `文件 · secret-lock-host.internal · TKTERMINAL`；主窗锁定后副窗 Win32 OS 标题切为静态 `"TKTERMINAL"`（零主机名），DOM `.popout-root` 与 `.popout-header` 均为 `visibility: hidden`、`aria-hidden="true"`、`inert: true`，锁屏卡片 `role="dialog"` 且零主机名；点击「前往主窗口解锁」无异常；解锁后 OS 标题完整恢复为 `文件 · secret-lock-host.internal · TKTERMINAL` 且 `.popout-root` 恢复 `visible`。 |
| **LOCK-W7** | **BLOCKED**（自动化子项全通） | 自动化验证通过：`AppLockOverlay` 为 `role="dialog"`、`aria-modal="true"`、`z-index: 70`；锁定态 `Ctrl+Shift+P` 不唤起命令面板；打开 `SettingsDialog` 后锁定自动关闭草稿；锁定态 `WM_CLOSE` 可正常弹出 `CloseAskDialog`（`role="alertdialog"`、背板 `z-index: 75`）并可取消关闭。**BLOCKED 原因**：物理鼠标点击系统托盘图标与物理 Win32 `MessageBoxW` 键鼠交互须人工桌面复核（挂起 2FA 自动取消无 toast 已由单测覆盖，未在本轮另起 2FA 弹窗自动化）。 |
| **LOCK-W8** | **PASS** | `1024×680` 窄窗实测：`headerOverflowX: false`，文件头「锁定」按钮 `44×44`（`x: 761..805`、`headerRight: 1008`）完整位于文件头内无挤压溢出；篡改隔离 `app_lock.json` 为截断 JSON 后重启 fail closed（`enabled: true`、`locked: true`、`corrupt: true`、`reason: "corrupt"`），错密/错误主口令后原文件 SHA-256 保持 `46C64264C3D6CBD4D9961AAA4EBF5F44D6580C645AD45578B80DCC8169476FD7` 未被覆写；主口令恢复后生成 `app_lock.json.bak-corrupt-1797910631355` 且 `bookmarks.json` 完好。 |

## 三、真实截图清单与目视核查结论

全部截图由 CDP `Page.captureScreenshot` 直接采集（未截取用户桌面），存放于 `D:\dev-env\tmp\tk-accept-lock-20261222\shots\`，并已逐张目视核查：

| 截图 | 大小 | 目视结论 |
|---|---|---|
| `w8_lock_dark.png` | 28,615 B | 深色工程网格对比度清晰，品牌标与居中卡片锐利，聚焦边框/主按钮/显隐切换/`忘记锁屏口令?` 布局协调，零主机名与页签数泄露。 |
| `w8_lock_light.png` | 26,286 B | 浅色工程网格与深色文字高对比度清晰（主按钮采用 `tokens.css` 浅色主题 `--accent-strong: #DA8662`），无溢出或错位，零主机名泄露。 |
| `w8_settings_applock.png` | 92,553 B | 设置页「应用锁」未启用态文案准确（注明本地专属/6–128 字符/不 trim），输入行与 `44×44` 显隐按钮整齐，无截断。 |
| `w8_settings_applock_enabled.png` | 87,231 B | 已启用态清晰展示「立即锁定」、策略下拉、复选框、保存/改密/关闭应用锁及绿色状态提示「本地应用锁已启用。」。 |
| `w8_narrow_1024x680_header.png` | 35,774 B | `1024×680` 窄窗下文件头全部图标（含新增锁图标）间距均匀、无换行无裁切无水平滚动条。 |
| `w8_popout_locked.png` | 23,821 B | `SftpPopout` 锁定遮蔽态彻底隐藏 `.popout-root` 与 `<PopoutHeader>`，仅保留最小化/关闭与「前往主窗口解锁」，零主机名残留。 |
| `w8_corrupt_recovery.png` | 60,740 B | 损坏态直接进入主口令重置恢复视图，红色告警框明确说明 fail closed、原文件未被覆写及 `.bak-corrupt-*` 隔离备份，含「无法验证主口令？改用破坏性重置」降级入口。 |
| `w7_close_ask_over_lock.png` | 33,040 B | `CloseAskDialog` 准确叠放于 `AppLockOverlay` 之上（`z=75 > 70`），按钮焦点清晰可读可操作。 |

## 四、真实 `%APPDATA%\com.tktermial.app` 前后字节零变化证明

| 文件 | 运行前大小 / SHA-256 | 运行后大小 / SHA-256 | 结论 |
|---|---|---|---|
| `bookmarks.json` | `9955` / `7CF4127F5850445D6C2BBC285D615EBDA319A3FA4D35B6F3DAF12B4D1EBA4E22` | `9955` / `7CF4127F5850445D6C2BBC285D615EBDA319A3FA4D35B6F3DAF12B4D1EBA4E22` | 零变化 |
| `known_hosts` | `1625` / `51299FEDC0EA7CB90926972F0DE4168AF43F4C8B4FFAA964611ED5D00D44B32A` | `1625` / `51299FEDC0EA7CB90926972F0DE4168AF43F4C8B4FFAA964611ED5D00D44B32A` | 零变化 |
| `vault.json` | `4375` / `B43FEB4427F6C3364B5AE0A3DEA3237D56DB6E39091DA94823A222B60778EC17` | `4375` / `B43FEB4427F6C3364B5AE0A3DEA3237D56DB6E39091DA94823A222B60778EC17` | 零变化 |
| `app_lock.json` | `MISSING` | `MISSING` | 零变化 |

- 验收后已清理 `%APPDATA%\com.tktermial.app.acceptlock` 与 `%LOCALAPPDATA%\com.tktermial.app.acceptlock`，并确认仅用户原 PID `32676` 在运行，无残留隔离进程。
- `D:\dev-env\tmp\tk-accept-lock-20261222\` 内的 `results.json`、`results_r2.json`、`accept_lock.log` 与 `shots\*.png` 已保留供终审独立核查。

## 五、秘密泄露扫描结果

- 对 `results.json`、`results_r2.json`、`accept_lock.log` 扫描本轮合成测试口令/主口令/SSH 测试口令：**`0` 命中**。
- 本报告仅记录占位说明，未写入任何测试口令明文。
- 独立终审代理复扫（`results*.json`、`accept_lock.log`、本报告及全量 `git diff`）：**零明文口令、零真实主机/用户名、零 salt/hash 泄露**（命中项仅字段/枚举名与合成 loopback 夹具标签 `secret-lock-host.internal`）。

## 六、已知边界与独立终审结论

### 1. 管理边界与极窄窗口说明（终审 I-1 / M-1..M-4）
- **`app_lock.json.bak-*` 隔离备份管理边界（I-1）**：`src-tauri/src/commands.rs` 的 `backup_kind_for` / `backup_name_is_valid` 仅管理 `vault.json.bak-*` 与 `bookmarks.json.bak-*`，**不包含 `app_lock.json.bak-{corrupt,reset}-*`**。因此应用内暂无 `app_lock.json.bak-*` 的枚举/删除/恢复入口（仅含 PBKDF2 摘要/盐或损坏原字节，零明文口令，设计上仅作取证与人工隔离备份；用户可经既有 `local_reveal_path` 打开数据目录人工管理）。
- **损坏态主口令重置 + 指定新口令的极窄写盘窗口（M-1）**：代码已先完成 `new_passphrase` 校验与 600k PBKDF2 派生（弱口令零磁盘副作用），再执行 `backup_and_remove_app_lock` 与 `save_app_lock_ensuring_parent`。若备份移除成功后写新文件遇磁盘满/IO 失败，当前进程保持 `locked: true, corrupt: true` fail closed，但磁盘仅剩 `.bak-corrupt-*`（下次重启按未启用态启动）。
- **其余非阻塞 Minor**：M-2（4 个门禁写命令先获单飞锁再查锁定态，并发时可能返回 `busy` 而非 `locked`，仍 fail closed）；M-3（`app_lock_reset_destructive` 完成后冲刷而非丢弃 `EmitGate` 缓冲）；M-4（`App.tsx` 外层同步 `try/catch` 包裹已带 `.catch(() => {})` 的 `entry.respond(...)`，属无害冗余）。

### 2. 独立双门禁终审结论
- **终审代理**：M3 B4 独立双门禁终审代理（只读，2026-12-22）
- **固定门禁复跑（全部退出码 `0`）**：
  - `cargo test --workspace`：**694 passed / 0 failed / 13 ignored**
  - `cargo clippy --workspace --all-targets -- -D warnings`：**0 warnings / 0 errors**
  - `ui/` `npm run lint`：**0 errors / 12 既有 warnings**
  - `ui/` `npx tsc --noEmit`：**0 errors**
  - `ui/` `npm test`：**124 Test Files passed / 2110 Tests passed**
  - `ui/` `npm run build`：**EXIT 0（600ms）**
  - `git diff --check`：**EXIT 0**；`Cargo.toml` / `Cargo.lock` / `ui/package.json` / `src-tauri/tauri.conf.json`：**零改动（零新增第三方依赖）**
- **8/8 截图独立目视核查**：全部通过。
- **真实 `%APPDATA%\com.tktermial.app` 只读复核**：与本报告 §四 SHA-256 完全一致。
- **总终审结论**：**`Code & Automated Real-Window Approved / Overall M3 B4 pending deferred physical checks (LOCK-W3, LOCK-W7)`**（`LOCK-W3` 物理睡眠/Modern Standby 与 `LOCK-W7` 物理托盘点击/`MessageBoxW` 键鼠维持 `⚠️ / BLOCKED` 并登记于 [2026-12-22-deferred-physical-acceptance.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-deferred-physical-acceptance.md)）。
