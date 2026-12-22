# M3 B4（M3b-1）：本地应用锁 / 锁屏细化设计文档

- 日期：2026-12-22（**Rev.2**：已闭环独立双门禁评审全部 Critical C1–C3、Important I1–I8、Minor M1–M5 及 5 项已批准裁定）
- 状态：已闭环评审意见，待复审 / 可进实施
- 批次定位：M3 **B4（M3b-1：本地应用锁 / 锁屏）** — 见 [2026-11-28-m3-roadmap.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-28-m3-roadmap.md)、[2026-11-24-m3-m4-scope-review.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-24-m3-m4-scope-review.md)
- 实施计划：[2026-12-22-m3-b4-app-lock.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b4-app-lock.md)
- 约束声明：本文档仅做设计与计划冻结，不修改任何 `core/`、`src-tauri/`、`ui/` 源码，不执行 git 提交/暂存；**零新增第三方依赖**，**锁屏状态为本地专属且永不同步**。

---

## 0. 关键架构决策与 5 项已批准裁定

### 0.1 架构决策（`D-LOCK-1..D-LOCK-4`）

| 编号 | 决策主题 | 最终方案 | 核心理由 |
|---|---|---|---|
| **D-LOCK-1** | 认证方式、密钥推导与持久化 | **独立可选「本地应用锁」**（默认关闭，零破坏现有用户）；复用 `core` 已直接依赖的 **`ring = "0.17"`**（`PBKDF2-HMAC-SHA256`，16B `SystemRandom` 盐，恒 `600,000` 次迭代，32B 派生摘要），存 `<app_data_dir>/app_lock.json`（`schema_version: 1`、`deny_unknown_fields`、原子写、零明文、**严禁落入 `localStorage`**）。应用锁与凭证库锁**正交解耦**，同时兼容「口令库（模式 A）」与「DPAPI 免主口令机器库（模式 B）」。 | ① 免主口令 DPAPI 机器库用户无主口令可复用，独立锁屏口令是唯一能统一覆盖两种库的方案；② 防止高频离席解锁反复暴露高熵主口令；③ 支持 6–128 字符口令/PIN（兼顾防肩窥便捷与强度）；④ **0 新依赖、0 `Cargo.toml`/`Cargo.lock` 变更**；⑤ 全验证入口共享单飞与阶梯退避（5 次起 15s→300s，不永久锁死）与模式 A/B 分流忘记口令恢复路径（C3/I1）。 |
| **D-LOCK-2** | 后端强制门禁与活跃会话策略 | **Fail-Closed 后端 IPC 强制门禁**（绝非仅前端 CSS 黑屏遮罩！）：`AppState` 维护权威 `app_locked` 状态，覆盖全部已注册 **86 个**现有 Tauri IPC 命令（2 个既有 + 8 个新增归入最小白名单；**84 个既有 + 4 个新配置写命令**全部拦截并返回结构化 `app_locked`，附静态测试防漏护栏）。锁屏时默认**保持后台 SSH/Local/传输/隧道运行**，通过单串行 **`EmitGate`** 停发 `session://output/{id}` 与 `Closed`（有界环形缓冲 + 截断提示）并停发 `transfer://progress|done` 与 `tunnel://status`（I2/I4）；在 reporter 内做二次 `is_locked()` 校验（I3）；可选开关「锁定时同时锁定凭证库」（默认 `false`）。 | 纯前端遮罩可被 DevTools/CDP/IPC 注入绕过；后端门禁确保锁定态无法注入键盘输入、读写 SFTP、读取凭证、发起连接、导出主机或重启隧道。保持连接避免短暂离席丢失长耗时命令现场，同时诚实声明安全边界：**防肩窥/离席误操作，不抗本机管理员/调试器/内存转储**。 |
| **D-LOCK-3** | 空闲自动锁屏、手动入口与多窗口联动 | **双时钟后端空闲巡检**（关闭 / 5 / 15 / 30 / 60 分钟；启用时默认 15 分钟）：前端节流上报真实交互事件（`pointerdown`/`keydown`/`wheel`/`touchstart`，不含纯 `mousemove`），后端以 `max(mono_elapsed, wall_elapsed)` 判定并每 5s 巡检。手动入口：文件头锁图标（启用态可见，`44×44`）、托盘右键「锁定应用」（初始态按快照设置，未启用/锁定置灰可见，I6）、快捷键 **`Ctrl+Shift+L`**（`App.tsx` + `TerminalView.tsx` 双拦截，保纯 `Ctrl+L`，I8）。`SftpPopout` 隐藏**整个 `.popout-root`**（含 `<PopoutHeader label={label} />`）且后端遮蔽 OS 窗口标题（C2）。 | 仅依赖前端 `setTimeout` 在 Windows 睡眠/休眠唤醒时会失效并产生闪屏；后端权威计时 + 前台恢复主动对账可闭环休眠场景。`SftpPopout` 标题栏与 OS 任务栏标题均含主机名，必须双层遮蔽。 |
| **D-LOCK-4** | 模态仲裁、同步隔离与 UI/无障碍 | 锁定态设为 **`z-index: 70`**（高于 `UpdateDialog` z=55 与右键菜单/普通 `CloseAsk` z=60；锁定态点击窗口关闭若为 `ask` 模式，允许不含敏感信息的 `CloseAsk` 临时抬升至 `z=75`）。`AppLockOverlay` 固定使用 **`role="dialog" aria-modal="true"`**（严禁 `role="alertdialog"`，否则会阻断 `CloseAskDialog`，I5）。锁定时关闭 `SettingsDialog`（清空草稿密码）、收起右键菜单、挂起 `UpdateDialog`（`installing` 暂缓自动空闲锁、允许手动锁，I7）、主动 cancel 挂起的 `TwoFactorPromptDialog` 与 `HostKeyDialog`。Win32 `MessageBoxW` 在途时暂缓自动空闲锁并在写盘前二次校验 `ensure_unlocked()`。托盘「退出 TKtermial」无条件允许。`app_lock.json` 与锁屏状态**100% 本地专属，严禁同步/导出**。 | 防止锁屏期间下层高危弹框（如 2FA、指纹变更）继续挂起或被误触发；防止 `MessageBoxW`/`CloseAsk` 与锁屏互相卡死；防止锁定态无法退出应用形成死锁。 |

### 0.2 已批准 5 项最优裁定（Ratified Rulings）

| 编号 | 裁定项 | 最终裁定 |
|---|---|---|
| **R-LOCK-1** | PBKDF2 迭代数与测试速度 | 生产环境**恒为** `APP_LOCK_PBKDF2_ITERATIONS = 600_000` 且全部推导/校验走 `tokio::task::spawn_blocking`；仅在 `#[cfg(test)]` 内部提供 `*_with_iterations` 辅助函数加速单测，同时保留 **1 条真实 600,000 次迭代烟测**。 |
| **R-LOCK-2** | 损坏 / 未知版本与缺失凭证库恢复 | 损坏/未来版本启动 **fail closed**；`VaultSlot::Missing`（未建凭证库）归入**模式 B 破坏性重置**；模式 A 下若 `vault.json` 同时损坏或无法解密，UI 必须提供**显式降级到模式 B 破坏性重置**入口；损坏态重置（含模式 A 主口令重置）统一走 `backup_and_remove_app_lock(path, "corrupt")`；损坏态**严禁覆写原字节记录退避**（退避仅用内存 `Instant`）。 |
| **R-LOCK-3** | IPC 签名对齐、闸门与事件停发 | 86 个现有命令分类；**7 个裸返回值命令**升为 `Result<T, AppError>`（含 `shell_probe`）；`ImportExportError`/`FilePickerError`/`QuickCommandsError` 扩码；**12 个缺 `State` 命令**显式注入 `State<'_, AppState>`；单串行 `EmitGate` 冲刷 + 截断提示；异步 reporter 二次 `is_locked()` 校验；`transfer://`/`tunnel://status` 停发并在解锁后统一 reconcile。 |
| **R-LOCK-4** | 后台会话与更新安装仲裁 | `lock_vault_on_lock: false` 默认保后台 SSH/传输/隧道运行；`true` 强关并锁库。`UpdateDialog` `phase === 'installing'` 时通过白名单命令 `app_lock_set_update_busy(bool)` **暂缓自动空闲锁屏，但允许手动锁定**（不中止后台下载/安装）。 |
| **R-LOCK-5** | 快捷键、副窗隐私、托盘、剪贴板与窄窗 | `Ctrl+Shift+L` 在 `App.tsx` 与 `TerminalView.tsx` 双拦截（保留终端 `Ctrl+L`）；`SftpPopout` 全 `.popout-root` + OS 标题双遮蔽；托盘 `MENU_LOCK_ID` 未启用/锁定时置灰可见且初始态按快照设置；剪贴板仅清理自有 60s 窗口内的 TOTP 复制；`AppLockOverlay` 用 `role="dialog"`；`1024×680` 窄窗仅在启用态渲染文件头锁图标。 |

---

## 1. 目标、非目标、安全边界与已核验基线

### 1.1 目标
1. 为 TKtermial 提供可靠的本地应用锁 / 锁屏能力，同时服务「主口令凭证库（模式 A）」与「DPAPI 免主口令机器库（模式 B）」。
2. 后端实施 fail-closed 强制门禁、单串行事件闸门与挂起认证提示取消，前端提供不透明全屏遮蔽与副窗口（`SftpPopout`）双层隐私联动。
3. 妥善处理空闲超时、系统休眠唤醒、全入口共享限速退避、忘记口令恢复（含 `Missing` 与 `vault.json` 损坏降级）、文件损坏隔离与多模态仲裁。
4. 保持零新增第三方依赖与锁屏状态 100% 本地专属（不同步、不导出）。

### 1.2 非目标（Expected-but-Missing 明确排除）
- **不做** Windows Hello / 指纹 / 人脸等生物识别解锁（留作后续独立迭代）。
- **不做** 多用户账号切换或应用内子权限角色。
- **不做** 抗本机管理员、调试器注入、内存转储（Memory Dump）或冷启动攻击的强隔离。
- **不做** 锁屏状态、锁屏口令哈希或空闲策略的跨端同步或导入导出（[2026-11-24-m3-m4-scope-review.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-24-m3-m4-scope-review.md) §5 第 5 条明确排除）。
- **不做** 远程会话自动断网销毁（除非用户显式开启「锁定时同时锁定凭证库」）。

### 1.3 诚实安全边界声明（Threat Model）
- **保护目标**：防肩窥、防同事/访客临时离席误操作或经应用 UI / 常见 IPC 窥探主机列表、终端输出、SFTP 文件与凭证元数据。
- **不保护目标**：已获取当前 OS 登录账户管理员权限、可挂载调试器读取进程内存或直接读取本机 DPAPI 机器库的用户。在「模式 B（DPAPI 机器库）」下，本机当前 OS 用户原本即可解密 `vault.json`，因此应用锁在模式 B 下的定位是**防肩窥 / 离席访问控制**。
- **系统时钟边界（M3）**：跨重启的壁钟退避记录（`cooldown_until_unix_ms`）在加载时夹紧 `<= now + 300_000` 以防前拨时钟永久锁死；**向后拨动系统时钟**可能使跨重启的壁钟退避提前过期（进程内仍受单调时钟 `Instant` 保护）。该取舍符合非管理员防肩窥威胁模型。

### 1.4 已核验的代码与依赖基线

| 文件 / 证据 | 已核验事实 | 对本设计的约束 |
|---|---|---|
| [core/Cargo.toml](file:///e:/Projects/TKtermial/core/Cargo.toml) & [Cargo.lock](file:///e:/Projects/TKtermial/Cargo.lock) | `core` 已直接依赖 `ring = "0.17"`（锁文件 `ring 0.17.14`）、`base64 = "0.23"`、`serde`、`serde_json`、`thiserror`、`zeroize = "1"`。 | **零新依赖、零 `Cargo.toml`/`Cargo.lock` 改动**；将纯逻辑与 `ring::pbkdf2` 放在 `core/src/app_lock.rs`。 |
| [core/src/credentials.rs](file:///e:/Projects/TKtermial/core/src/credentials.rs) | `unique_tmp_path`（L691-701）模板为 **`{file_name}.{pid}.{seq}.tmp`**（无前导点、无 `unix_ms`）；`write_atomic`（L707）为私有函数；`VAULT_SCHEMA_VERSION = 3`。 | 将 `write_atomic` 提升为 `pub(crate)` 共享（M1）；不改动 `vault.json` 结构与版本号。 |
| [src-tauri/src/commands.rs](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs) | `VaultStatus`（L3537-3549）真实字段为 **`{ status, key_source, upgrade_pending, schema_version }`**（M2）；`bookmarks_recovery_notice`（L3760）与 `transfer_list`（L7185）为裸返回值；`shell_probe`（L4415）为裸返回值且缺 `State`；9 个命令缺 `State<'_, AppState>`（L4509/7451/7465/7477/7497/7543/7570/7591/7717）；`SftpPopoutSlot`（L8490）仅含 `session_id`；`sftp_popout_title`（L8509）为 `"文件 · {label} · TKTERMINAL"`；`tunnel://status` 在 L787 发送；`spawn_emitter` 在 L4254-4285。 | 补齐 7 个裸返回值升阶与 12 个 `State` 注入（C1）；`SftpPopoutSlot` 增存 `label: Option<String>` 供解锁恢复 OS 标题（C2）；接入 `EmitGate` 与 `transfer://`/`tunnel://status` 停发（I2/I4）。 |
| [src-tauri/src/store_commands.rs](file:///e:/Projects/TKtermial/src-tauri/src/store_commands.rs) | `bookmarks_list`（L161）、`groups_list`（L194）、`quick_commands_list`（L362）、`quick_commands_status`（L370）为裸返回值；`QuickCommandErrorCode`（L215-229）供 `quick_commands_upsert`/`delete`/`reorder` 返回 `QuickCommandsError`。 | 4 个裸返回值升 `Result<T, AppError>`；`QuickCommandErrorCode` 新增 `AppLocked`（C1）。 |
| [src-tauri/src/import_export_commands.rs](file:///e:/Projects/TKtermial/src-tauri/src/import_export_commands.rs) | `ImportExportError`（L42）为 `{ code: &'static str, ... }`；3 个导出/导入命令在 L300-324。 | 3 个命令锁定时返回 `ImportExportError::new("app_locked")`（C1）。 |
| [src-tauri/src/file_picker.rs](file:///e:/Projects/TKtermial/src-tauri/src/file_picker.rs) | `FilePickerError`（L45-62）序列化 `{ "code": "..." }`；`pick_import_file`（L242）与 `pick_export_file`（L253）返回 **`Result<Option<String>, FilePickerError>`** 且缺 `State<'_, AppState>`。 | `FilePickerError` 新增 `AppLocked` → `"app_locked"`，并注入 `State<'_, AppState>`（C1）。 |
| [src-tauri/src/lib.rs](file:///e:/Projects/TKtermial/src-tauri/src/lib.rs) | 共注册 **86 个**现有 IPC 命令（L76-188）；`single_instance`（L23-30）唤起 `main` 窗口。 | 新增 12 个 `app_lock_*` 命令；静态测试校验全部 `generate_handler!` 命令归类。 |
| [src-tauri/tauri.conf.json](file:///e:/Projects/TKtermial/src-tauri/tauri.conf.json) & [ui/index.html](file:///e:/Projects/TKtermial/ui/index.html) & [src-tauri/src/tray.rs](file:///e:/Projects/TKtermial/src-tauri/src/tray.rs) | 已核验主窗标题 `tauri.conf.json:15`（`"TKTERMINAL"`）、入口 `ui/index.html:7`（`"ui"`）、托盘悬浮 `tray.rs:43`（`"TKtermial"`）均为**静态标题，无主机名泄露点**；托盘现有 2 项菜单（`open-main`/`exit-app`）。 | 仅 `sftp-popout` 需动态遮蔽 OS 标题（C2）；托盘新增 `lock-app` 并在 `build_tray` 时按快照初始化启用态（I6）。 |
| [src-tauri/src/native_confirm.rs](file:///e:/Projects/TKtermial/src-tauri/src/native_confirm.rs) | `ConfirmationService`（L94）持有私有 `in_flight: Arc<AtomicBool>`；Win32 `MessageBoxW` 走 `spawn_blocking`。 | 暴露 `pub fn is_in_flight(&self) -> bool` 暂缓自动锁屏，并在写盘前二次校验 `ensure_unlocked()`。 |
| [ui/src/App.tsx](file:///e:/Projects/TKtermial/ui/src/App.tsx) & [TerminalView.tsx](file:///e:/Projects/TKtermial/ui/src/features/terminal/TerminalView.tsx) | `App.tsx:386` 通过 `[role="alertdialog"]` 阻断 `CloseAskDialog`；`App.tsx:949-954` 取消挂起 2FA；`App.tsx:2861`（`Ctrl+Shift+P`）与 `App.tsx:2890`（全局快捷键）守卫未解锁态；`TerminalView.tsx:400` 已有 `attachCustomKeyEventHandler` 拦截 `Ctrl+Shift+P/U`。 | `AppLockOverlay` 禁用 `alertdialog` 改用 `role="dialog"`（I5）；两处快捷键守卫追加 `.app-lock-overlay`（I5）；`TerminalView.tsx:400` 镜像拦截 `Ctrl+Shift+L`（I8）；`App.tsx:949-954` 静默吞掉锁屏触发取消的 `app_locked`（I3）。 |
| [ui/src/features/sftp/SftpPopout.tsx](file:///e:/Projects/TKtermial/ui/src/features/sftp/SftpPopout.tsx) | `.popout-root`（L201）外层含 `<PopoutHeader label={label} />`（L71/L202），`label` 含主机/会话名。 | 锁定态隐藏**整个 `.popout-root`**（C2），而非仅 `.popout-body`。 |

---

## 2. 认证方式、密钥存储与忘记口令恢复（`D-LOCK-1`）

### 2.1 与凭证库锁定（`VaultSlot`）的关系

| 维度 | 凭证库锁定（`VaultSlot::Locked`） | 本地应用锁（`app_locked == true`） |
|---|---|---|
| 保护对象 | `vault.json` 加密磁盘材料与内存秘密 | 应用可见 UI、交互通道、活跃终端/SFTP 操作与全部敏感 IPC |
| 模式 A（口令库） | 需要 ≥12 字符高熵主口令解锁 | 使用独立 6–128 字符本地锁屏口令/PIN；忘记时校验主口令重置（若 `vault.json` 同时损坏则可降级模式 B） |
| 模式 B（DPAPI 机器库 / `VaultSlot::Missing`） | 免主口令自动解锁或尚未建库 | **同样支持独立本地锁屏口令/PIN**；忘记时经显式破坏性确认重置 |
| 锁定后活跃 SSH 会话 | 需销毁 `SessionService`（会话断开） | 默认**保持后台会话存活**（停发输出、拒输入）；可选开关联动锁库 |
| 启动默认行为 | 启动必经过解锁或机器自动解锁 | 若 `app_lock.json` 已启用且 `lock_on_startup: true`（默认），启动即锁定 |
| 与跨端同步关系 | 凭证随同步加密流转 | **100% 本地设备专属，永不同步** |

> 启用应用锁**不会**修改 `vault.json`、不会升版 `VAULT_SCHEMA_VERSION`（维持 `3`）、不会在 `localStorage` 中写入任何口令/哈希/锁定状态。

### 2.2 `core/src/app_lock.rs` 与 `app_lock.json` 格式契约

落盘路径：`<app_data_dir>/app_lock.json`（仅在用户启用应用锁时创建；**写入端严禁落盘 `enabled: false`**——关闭应用锁时原子删除 `app_lock.json`；读取时若遇到历史/外部构造的 `enabled: false` 则视同未启用，C3）。

```rust
pub const APP_LOCK_SCHEMA_VERSION: u32 = 1;
pub const APP_LOCK_PBKDF2_ITERATIONS: u32 = 600_000;
pub const APP_LOCK_SALT_LEN: usize = 16;
pub const APP_LOCK_HASH_LEN: usize = 32;
pub const APP_LOCK_MIN_CHARS: usize = 6;
pub const APP_LOCK_MAX_CHARS: usize = 128;

/// 可选空闲自动锁定档位（分钟）；0 表示关闭。
pub const ALLOWED_IDLE_TIMEOUTS_MINUTES: [u32; 5] = [0, 5, 15, 30, 60];

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppLockFile {
    pub schema_version: u32,
    pub enabled: bool, // 写入端恒为 true；读到 false 视同未启用
    pub kdf: AppLockKdf, // 固定 "pbkdf2-hmac-sha256"
    pub iterations: u32, // 校验 100_000 <= iterations <= 2_000_000
    pub salt_b64: String, // 16B base64
    pub hash_b64: String, // 32B base64
    pub idle_timeout_minutes: u32, // 仅接受 ALLOWED_IDLE_TIMEOUTS_MINUTES
    pub lock_on_startup: bool, // 默认 true
    pub lock_vault_on_lock: bool, // 默认 false
    pub updated_at_unix_ms: u64,
    #[serde(default)]
    pub failed_attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_until_unix_ms: Option<u64>,
}
```

关键安全约束：
1. **口令推导与校验（R-LOCK-1）**：
   - `ring::rand::SystemRandom::new().fill(&mut salt)` 生成 16B 随机盐；
   - 生产恒定使用 `APP_LOCK_PBKDF2_ITERATIONS = 600_000`；`ring::pbkdf2::derive` / `verify`（`PBKDF2_HMAC_SHA256` 常量时间比较）**必须在 `tokio::task::spawn_blocking` 中执行**；
   - 仅 `#[cfg(test)]` 内部暴露 `hash_passphrase_with_iterations` / `verify_passphrase_with_iterations` 供快速单测，并保留 **1 条真实 600,000 次迭代烟测**。
2. **输入校验（M4）**：
   - 长度 `6..=128`（`chars().count()`）；
   - 拒绝**任何控制字符（`ch.is_control()`）**及**全空白串（`pass.chars().all(char::is_whitespace)`）**；
   - **按原始 UTF-8 字节哈希，不做静默 `trim()` 或 Unicode 归一化**；
   - 所有口令输入以 `Zeroizing<String>` 传递，手写脱敏 `fmt::Debug`（输出 `"<redacted>"`）。
3. **原子写与备份（M1）**：
   - 复用提升为 `pub(crate)` 的 `core::credentials::write_atomic`（内部调用 `unique_tmp_path`，模板 **`{file_name}.{pid}.{seq}.tmp`**，无前导点、无 `unix_ms`）→ `write_all` → `sync_all` → `rename`，失败立即删除临时文件且原文件字节不变；
   - 损坏/重置隔离备份：`app_lock.json.bak-{corrupt|reset}-<unix_ms>[-<n>]`（`create_new(true)` + `sync_all()`，备份失败中止移除原文件）。
4. **参数防 DoS 上界**：读取 `app_lock.json` 时校验 `schema_version == 1`、`100_000 <= iterations <= 2_000_000`、`salt.len() == 16`、`hash.len() == 32`、`idle_timeout_minutes` 命中白名单、`kdf == "pbkdf2-hmac-sha256"`；任一失败均视为损坏/不支持（fail closed）。

### 2.3 全入口共享限速与阶梯退避（I1 / M3）

| 连续失败次数 | 退避时长 | 备注 |
|---|---|---|
| `1..=4` | `0s` | 立即允许重试，不泄露口令长度/匹配前缀 |
| `5` | `15s` | 倒计时期间拒绝调用 PBKDF2（省 CPU 防枚举） |
| `6` | `30s` | |
| `7` | `60s` | |
| `8` | `120s` | |
| `>= 9` | `300s`（封顶） | **绝不永久锁死** |

**共享退避与单飞规则（I1）**：
- 以下 **全部 5 个**口令/主口令校验入口必须**共享同一单飞守卫（`AtomicBool`）与同一 `failed_attempts` / `cooldown_until_unix_ms` 退避槽位**：
  1. `app_lock_unlock`
  2. `app_lock_reset_with_vault_master`
  3. `app_lock_change_passphrase`
  4. `app_lock_disable`
  5. `app_lock_update_settings`（放宽空闲超时 / 关闭空闲超时 / 关闭 `lock_on_startup`）
- 进程内以单调时钟 `Instant` 为权威；正常态（`corrupt == false`）达到 `>= 5` 次时将退避状态原子落盘防重启绕过；加载时夹紧 `cooldown_until_unix_ms <= now + 300_000`；向后拨动系统时钟导致壁钟退避提前过期的边界见 §1.3（M3）。
- **损坏态（`corrupt == true`）严禁覆写原 `app_lock.json` 记录退避**（C3），退避仅驻留进程内存 `Instant`。
- 任一校验成功或完成合法重置后立即清零退避计数并更新磁盘（损坏态则完成备份移除）。

### 2.4 忘记本地锁屏口令恢复路径（C3 闭环）

| 当前凭证库状态 | 恢复入口 | 后端校验与原子后果 | 是否丢凭证/主机？ |
|---|---|---|---|
| **模式 A（有主口令且 `vault.json` 可解密）** | 解锁屏「忘记锁屏口令？→ 使用凭证库主口令重置」 | `app_lock_reset_with_vault_master(master_password, new_pin_opt)`：共享单飞与退避；`spawn_blocking` 校验磁盘 `vault.json` 主口令（不改 `vault.json`）。正常态直接移除或重写 `app_lock.json`；**损坏态同样调用 `backup_and_remove_app_lock(path, "corrupt")` 保留 `.bak-corrupt-*`（备份失败中止移除）**；清零退避并解锁应用。 | **零丢失**（凭证、主机、活跃会话均保留） |
| **模式 A 降级分支（`vault.json` 损坏/无法解密/IO 失败）** | 模式 A 表单内提供**显式降级入口**「无法验证主口令？改用破坏性重置」 | 转入模式 B 破坏性重置流程，避免 `app_lock.json` + `vault.json` 双损坏导致永久死锁。 | **不丢磁盘文件** |
| **模式 B（DPAPI 机器库或 `VaultSlot::Missing`）** | 解锁屏「忘记锁屏口令？→ 重置本地应用锁（高风险）」 | 两步确认（勾选理解后果 + 输入 `RESET` 或 `重置`）：`app_lock_reset_destructive(confirm_text)` 校验后：① 关闭全部活跃会话并停止传输/隧道；② 取消全部 pending 2FA/HostKey；③ 若 `VaultSlot::Unlocked` 退回 `VaultSlot::Locked` 并清空 `service`；④ 按 `corrupt` 标志调用 `backup_and_remove_app_lock(path, "corrupt" \| "reset")` 备份并移除原文件；⑤ 置 `app_locked = false`（若为机器库，UI 明确告知重置后将经过机器解锁重新进入主界面；若为 `Missing` 将回到创建凭证库流程）。 | **不静默丢磁盘数据**（仅断开当前内存会话并移除应用锁） |
| **`app_lock.json` 损坏 / 未知版本** | 锁定错误态 | **启动绝不静默放行、严禁覆写原文件记录退避**；模式 A 优先主口令验证后 `backup_and_remove_app_lock(path, "corrupt")` 隔离并重置（并附降级模式 B 入口）；模式 B / `Missing` 走显式确认后隔离 `.bak-corrupt-*` 并重置。 | **零数据丢失** |

---

## 3. 后端强制门禁、`EmitGate` 与活跃会话策略（`D-LOCK-2`）

### 3.1 完整 IPC 分类矩阵（86 个现有 + 12 个新增）

#### A. 锁定态放行白名单（最小集合，不含秘密与主机名）

| IPC 命令 | 放行理由与收缩约束 |
|---|---|
| `app_lock_status`（新增） | 仅返回 `{ enabled, locked, idleTimeoutMinutes, lockOnStartup, lockVaultOnLock, failedAttempts, retryAfterSecs, hasVaultMaster, vaultState, corrupt, reason }`，零秘密、零主机名、零用户名、零路径。 |
| `app_lock_unlock`（新增） | 校验锁屏口令解锁；共享单飞 + 退避 + `spawn_blocking`。 |
| `app_lock_lock`（新增） | 幂等主动锁定（未启用返回 `invalid_state`）。 |
| `app_lock_activity`（新增） | 前端节流上报键鼠活动时间戳（锁定态无操作返回 `Ok(())`）。 |
| `app_lock_reset_with_vault_master`（新增） | 模式 A 凭主口令重置；共享单飞 + 退避；损坏态走 `.bak-corrupt-*`。 |
| `app_lock_reset_destructive`（新增） | 模式 B / `Missing` / 双损坏降级确认重置（断会话 + 锁库 + 备份移除）。 |
| `app_lock_focus_main`（新增） | 仅调用 `show_main_window(&app)`（供 `SftpPopout` 点击「前往主窗口解锁」）。 |
| `app_lock_set_update_busy`（新增，**I7**） | 仅接受 `busy: bool`，标记 `UpdateDialog` 是否处于 `installing` 阶段以暂缓自动空闲锁屏（不阻断手动锁定，无任何敏感信息）。 |
| `vault_status`（既有，**M2**） | 真实字段 **`{ status, key_source, upgrade_pending, schema_version }`**（`commands.rs:3537-3549`），不含主机/凭证/秘密；放行防启动状态机卡死。 |
| `tray_set_enabled`（既有，**I6**） | 仅维护系统托盘图标显隐；创建托盘时读取 `app_lock` 快照初始化 `MENU_LOCK_ID` 启用态（严禁持 `app_lock` 锁调 `muda`）。 |
| Tauri `core:window` 窗口控制 | 最小化 / 最大化 / 隐藏 / 关闭 / 销毁窗口（锁定态必须可最小化/隐藏/退出，防死锁）。 |

> **插件边界说明（M5）**：`tauri_plugin_clipboard_manager` 为官方插件，**不经过** `AppState::ensure_unlocked()`。在本设计中，锁定态下剪贴板 API 仅在锁定触发瞬间用于清理 `sensitiveClipboardOwned`（应用在 60s 窗口内写入的 TOTP 验证码复制内容），不作为敏感读入口。

#### B. 锁定态强制拒绝清单（Fail-Closed：84 个既有 + 4 个新增）

全部 **84 个**既有 IPC 命令 + **4 个**应用锁配置写命令，在 `app_locked == true` 时入口首行即调用 `state.ensure_unlocked()`（绝不进入业务逻辑、绝不弹 `MessageBoxW`、绝不访问凭证库/文件系统/网络）：

| 类别 | 数量 | 命令清单（逐条对齐 `src-tauri/src/lib.rs`） |
|---|---|---|
| 会话与 2FA/HostKey | 7 | `session_open`, `session_attach`, `session_write`, `session_resize`, `session_close`, `session_hostkey_respond`, `session_two_factor_respond` |
| TOTP 工具 | 2 | `totp_parse_uri`, `totp_preview_code` |
| 探测 / 外链 / 弹出窗 | 3 | `shell_probe`, `open_external`, `sftp_popout_open` |
| 凭证库读写与轮换 | 14 | `vault_unlock`, `vault_unlock_machine`, `vault_create`, `vault_migrate_legacy`, `vault_change_master`, `vault_set_master`, `vault_remove_master`, `vault_rebuild`, `vault_list_backups`, `vault_delete_backup`, `vault_diagnose_bindings`, `cleanup_orphan_host_bindings`, `vault_cleanup_inert_bindings`, `vault_delete_missing_owned` |
| 书签恢复 / 指纹 / 测连 | 5 | `bookmarks_recovery_notice`, `known_hosts_list`, `known_hosts_forget`, `known_hosts_reset`, `connection_test` |
| 传输队列与配置 | 9 | `transfer_add`, `transfer_list`, `transfer_pause`, `transfer_resume`, `transfer_cancel`, `transfer_retry`, `transfer_set_concurrency`, `transfer_set_bandwidth`, `transfer_set_sha256` |
| 端口转发隧道 | 3 | `tunnel_list`, `tunnel_restart`, `tunnel_stop` |
| 远端 SFTP | 8 | `remote_list`, `remote_stat_exists`, `remote_mkdir`, `remote_rename`, `remote_remove`, `remote_chmod`, `remote_scan_parts`, `remote_delete_parts` |
| 本地 FS | 9 | `local_list_dir`, `local_list_roots`, `local_probe_entry`, `local_reveal_path`, `local_create_dir`, `local_check_writable_dir`, `local_set_readonly`, `local_scan_parts`, `local_delete_parts` |
| `store_commands::*` | 19 | `bookmarks_list`, `bookmarks_upsert`, `bookmarks_upsert_confirmed_target`, `bookmarks_delete`, `groups_list`, `groups_upsert`, `groups_delete`, `quick_commands_list`, `quick_commands_status`, `quick_commands_upsert`, `quick_commands_delete`, `quick_commands_reorder`, `credentials_list`, `credentials_add`, `credentials_update`, `credentials_delete`, `credentials_delete_with_cleanup`, `credentials_convert_to_host`, `credentials_delete_owned_for_bookmark` |
| 导入导出 | 3 | `export_bookmarks_to_path`, `import_bookmarks_preview`, `import_bookmarks_commit` |
| Win32 文件选择器 | 2 | `pick_import_file`, `pick_export_file` |
| 应用锁配置变更（新增） | 4 | `app_lock_enable`, `app_lock_change_passphrase`, `app_lock_disable`, `app_lock_update_settings` |

> **防错口径**：Task 2 强制新增静态防漏单测，解析 `src-tauri/src/lib.rs` 中 `generate_handler![...]` 的全部命令，断言每条命令均已在 `APP_LOCK_ALLOWLIST` 或 `APP_LOCK_GATED_COMMANDS` 显式归类（新增未归类命令即 fail test）。

### 3.2 错误契约与真实 Rust 签名改造清单（C1 闭环）

1. **标准枚举扩展**：
   - `AppError::Locked`：序列化/消息固定 `"app_locked"`。
   - `VaultErrorCode::AppLocked`：snake_case `"app_locked"`。
   - `QuickCommandErrorCode::AppLocked`（`store_commands.rs:215-229`）：供 `quick_commands_upsert`/`delete`/`reorder` 返回 `QuickCommandsError`（`code: "app_locked"`）。
   - `ImportExportError::new("app_locked")`（`import_export_commands.rs:42, 300-324`）：供 `export_bookmarks_to_path`、`import_bookmarks_preview`、`import_bookmarks_commit` 返回。
   - `FilePickerError::AppLocked` → `"app_locked"`（`file_picker.rs:45-62, 242-262`）：返回签名实为 **`Result<Option<String>, FilePickerError>`**（修正 Rev.1 误写的 `String`）。
   - `Result<_, String>` 命令（`sftp_popout_open`, `local_check_writable_dir`, `local_probe_entry`, `local_reveal_path`, `open_external`）：返回 `Err("app_locked".into())`。
   - 新增 `app_lock_*` 命令：统一返回 `AppLockError { code, retry_after_secs, failed_attempts }`（camelCase，`code` snake_case：`locked` / `bad_passphrase` / `weak_passphrase` / `throttled` / `busy` / `corrupt` / `invalid_state` / `vault_locked` / `vault_corrupt` / `bad_vault_master` / `confirm_mismatch` / `io`）。
2. **7 个裸返回值命令统一升为 `Result<T, AppError>`**（Tauri 对 `Ok(v)` 的 JSON 线格式与裸 `v` 完全一致，未锁定零前端破坏，锁定时 Promise reject `"app_locked"`）：
   - `store_commands.rs:161` `bookmarks_list -> Result<Vec<Bookmark>, AppError>`
   - `store_commands.rs:194` `groups_list -> Result<Vec<Group>, AppError>`
   - `store_commands.rs:362` `quick_commands_list -> Result<Vec<QuickCommand>, AppError>`
   - `store_commands.rs:370` `quick_commands_status -> Result<QuickCommandsStatus, AppError>`
   - `commands.rs:3760` `bookmarks_recovery_notice -> Result<Option<BookmarksRecoveryNotice>, AppError>`
   - `commands.rs:7185` `transfer_list -> Result<Vec<TransferItemDto>, AppError>`
   - `commands.rs:4415` `shell_probe -> Result<String, AppError>`（同时属于下方缺 `State` 的 12 命令之一）
3. **12 个缺 `State<'_, AppState>` 的命令显式注入**：
   - `file_picker.rs:242, 253`：`pick_import_file`, `pick_export_file`
   - `commands.rs:4415, 4509, 7451, 7465, 7477, 7497, 7543, 7570, 7591, 7717`：`shell_probe`, `totp_parse_uri`, `local_list_dir`, `local_list_roots`, `local_create_dir`, `local_check_writable_dir`, `local_set_readonly`, `local_probe_entry`, `local_reveal_path`, `open_external`
   - 既有单测适配原则：命令层抽离薄 `*_impl` 纯函数供原单测（如 `commands.rs:15230, 15349, 15448, 17061`）直接复用，同时新增针对门禁入口的锁态拒绝测试。

### 3.3 `EmitGate` 串行闸门、事件停发与活跃会话策略（I2 / I3 / I4）

- **默认策略（`lock_vault_on_lock: false`）**：
  - 后台 SSH/Local 会话、进行中的文件传输与端口转发隧道**继续按原任务运行**（仅拒绝前端新控制命令与新读取）。
  - **单串行 `EmitGate`（I2）**：
    - `AppState` 持有 `emit_gate: Arc<tokio::sync::Mutex<EmitGate>>`，枚举为 `EmitGate::Live | EmitGate::Buffering(LockOutputBuffer)`。
    - `spawn_emitter`（`commands.rs:4254-4285`）每次转发前 `await` 获取 `emit_gate`：
      - `Live` → 直接 `app.emit`；
      - `Buffering(buf)` → 将 `Output(data)` 与 `Closed(failure)` 按顺序写入 `buf`（单会话 ≤256 KiB、全局 ≤4 MiB，超限丢弃最旧输出字节并置该会话 `truncated = true`）。`Closed` 的后台副作用（`transfers.on_session_closed(id)` 与 `tunnels.stop_session(id)`）**在锁外立即照常执行**，仅暂存面向 WebView 的 `session://closed/{id}` 事件。
    - **解锁冲刷顺序**：`app_lock_unlock` 获取 `emit_gate` 切回 `Live`，**先按 FIFO 顺序完整冲刷各会话全部 `Output` 分块（若 `truncated == true`，在该会话首条冲刷输出前或后注入一行本地化截断提示，如 `"\r\n[锁屏期间部分输出已省略]\r\n"`），再发出暂存的 `session://closed/{id}`**，最后广播 `app-lock://changed { locked: false }`。
  - **异步 `session_open` 二次 `is_locked()` 检查（I3）**：
    - `build_hostkey_reporter` 与 `build_two_factor_reporter` 回调在**获取 pending map 锁并插入条目之后、调用 `emit` 之前**，必须二次检查 `app_lock.is_locked()`；若已锁定，立即从 map 中移除该条目并分别返回 `false` / `TwoFactorDecision::Cancel`（防止 `lock()` 已清理完 map 后并发插入的悬挂弹窗泄漏至锁定态！）。
  - **`transfer://` 与 `tunnel://status` 停发与对账（I4）**：
    - 锁定态下，传输事件转发器停发 `transfer://progress/{id}` 与 `transfer://done/{id}`；隧道状态转发器（`commands.rs:787`）停发 `tunnel://status`。
    - 后台传输与隧道状态机照常更新内存权威状态；解锁后前端收到 `app-lock://changed { locked: false }` 时统一调用 `transfer_list` 与 `tunnel_list` 完成 reconcile。
  - **前端视觉与 DOM 隐私**：
    - `AppLockOverlay`（`z=70`）100% 不透明（`background: var(--bg)`，零 `backdrop-filter` 透出）。
    - 主工作区 `<div className="app-root" inert aria-hidden="true" style={{ visibility: 'hidden' }}>`；`SftpPopout` **整个 `.popout-root`** 同理置 `visibility: hidden` + `inert` + `aria-hidden="true"`（C2）。
    - 锁定瞬间关闭 `SettingsDialog` / `CredentialForm` / `ConnectionForm` / `QuickCommandPalette` / `TransferOverview` / 危险 `ConfirmDialog` / 右键菜单，清空 `twoFactorQueue`、`hostkeyQueue`、TOTP 预览码与临时密码草稿；`App.tsx:949-954` 等处收到锁屏触发取消导致的 `app_locked` 静默吞掉不弹 toast（I3）。
- **联动锁库策略（`lock_vault_on_lock: true`，默认 `false`）**：
  - 锁定时按顺序关闭全部活跃会话、暂停运行中传输、停止全部隧道、置 `VaultSlot::Locked` 并清空 `service`，广播 `app-lock://changed { locked: true, vaultLocked: true }`。
- **剪贴板敏感态（M5）**：
  - 仅在应用 60s 内写入过自有敏感内容（`sensitiveClipboardOwned`，如 TOTP 复制按钮）时，锁定时调用 `writeClipboardText('')` 覆写清空并复位标志；不无差别抹掉用户跨应用剪贴板。

### 3.4 锁序纪律
固定全局锁获取顺序，严禁反转：
1. `AppLockController` 内部短锁 `state: Mutex<AppLockRuntime>`（**严禁在持有该锁时调用 `spawn_blocking`、`app.emit`、`muda` 菜单 API、`emit_gate`、`vault` 或 `bookmarks`！**）
2. `emit_gate: tokio::sync::Mutex<EmitGate>`（仅异步发送/冲刷与锁定切换处短暂持有）
3. `credential_reference_gate`
4. `vault`
5. `bookmarks` / `groups` / `quick_commands`
6. `service` / `hostkey_pending` / `two_factor_pending`

---

## 4. 空闲自动锁屏、手动锁定与多窗口联动（`D-LOCK-3`）

### 4.1 空闲自动锁屏（双时钟 + 休眠唤醒防护）
- 档位：`0`（关闭）/ `5` / `15`（启用默认）/ `30` / `60` 分钟。
- 前端在主窗与 `SftpPopout` 捕获阶段监听 `pointerdown` / `keydown` / `wheel` / `touchstart`（不含纯 `mousemove`），`enabled && !locked` 时 15s 节流上报 `app_lock_activity()`。
- 后端 `elapsed = max(now_instant.saturating_duration_since(last_instant), Duration::from_millis(now_unix_ms.saturating_sub(last_unix_ms)))`，5s 巡检一次。
- **暂缓自动锁屏条件**：`confirmation.is_in_flight() == true`（Win32 `MessageBoxW` 在途）或 `update_busy == true`（`UpdateDialog` `phase === 'installing'`，经 `app_lock_set_update_busy(bool)` 维护，I7）。
- 主窗与 `SftpPopout` 在 `visibilitychange`、`focus`、`onFocusChanged(true)` 时立即调 `app_lock_status()` 对账，防唤醒闪屏。

### 4.2 手动锁定入口与快捷键双拦截（I6 / I8）
1. **文件头锁图标按钮**：`Lock`（`lucide-react`），`44×44` `icon-btn`，`data-testid="app-lock-btn"`，仅在 `appLock.enabled === true` 时渲染（守住 `1024×680` 窄窗预算）。
2. **托盘右键菜单「锁定应用」（I6）**：
   - `MENU_LOCK_ID = "lock-app"`，`MENU_LOCK_LABEL = "锁定应用"`，排序：「打开主窗口」→「锁定应用」→「退出 TKtermial」；
   - 未启用或已锁定时**置灰可见**（`set_enabled(false)`）；启用且未锁定时可点击；
   - **`tray_set_enabled(true)` 触发 `build_tray` 创建托盘时，必须读取当前 `app_lock` 快照初始化 `MENU_LOCK_ID` 的 `enabled` 态**，且严禁持 `app_lock` 锁调用 `muda` API；
   - 「退出 TKtermial」锁定态无条件可用。
3. **快捷键 `Ctrl+Shift+L` 双拦截（I8）**：
   - 已核验无冲突（避开 `Ctrl+N/T/W/\/Tab/Shift+P/Shift+U` 及终端 `Ctrl+L`）。
   - `App.tsx` 捕获阶段拦截（`enabled && !locked && !isComposing && !altKey`）调用 `app_lock_lock`；
   - **`ui/src/features/terminal/TerminalView.tsx:400` `attachCustomKeyEventHandler` 镜像拦截 `Ctrl+Shift+L` 返回 `false`**（与 `Ctrl+Shift+P/U` 同模式），双保险防止向 PTY 泄漏 `0x0C` 清屏字节，完整保留纯 `Ctrl+L`。

### 4.3 `SftpPopout` 双层隐私联动（C2 闭环）
- 后端 `SftpPopoutSlot`（`commands.rs:8490`）新增存储 `label: Option<String>`：
  - 锁定时若存在 `sftp-popout` 窗口，后端调用 `popout.set_title("TKTERMINAL")`（静态标题，零主机名泄露）；
  - 解锁时恢复 `sftp_popout_title(&label)`（`"文件 · {label} · TKTERMINAL"`）。
- 前端 `SftpPopout`：
  - 挂载时立即查询 `app_lock_status()`，结果到达前显示空白骨架占位（防创建竞态闪屏）；
  - 锁定时将**整个 `.popout-root`**（包含渲染主机名的 `<PopoutHeader label={label} />`）置 `visibility: hidden` + `inert` + `aria-hidden="true"`；
  - 同级渲染 `AppLockOverlay(variant="popout")`（`z=70`，自带**不含主机名**的最小化/关闭按钮与「前往主窗口解锁」按钮调 `app_lock_focus_main`）；
  - 锁定态后端拒绝 `sftp_popout_open` 与一切 `remote_*`/`local_*`/`transfer_*` IPC；
  - 解锁后收到 `app-lock://changed { locked: false }` 自动恢复。

---

## 5. 模态仲裁表（`D-LOCK-4`）

### 5.1 全局 Z-Index 层级栈（更新版）

| 层级 | 组件 / 模态 | 锁定态行为 |
|---|---|---|
| `0..30` | 主工作区 / 终端 / `CursorBeacon` | 置 `visibility: hidden` + `inert` + `aria-hidden="true"` |
| `40` | `SettingsDialog` / `TransferOverview` / `QuickCommandPanel` / 普通表单 | 锁定瞬间自动关闭并清空草稿（含未保存口令） |
| `45 + stack` | `ConfirmDialog` / `HostKeyDialog` / `TwoFactorPromptDialog` | `2FA` / `HostKey` 后端主动 cancel/reject 并清空队列（含二次 `is_locked()` 校验，I3）；普通确认框取消关闭 |
| `50` | `VaultOverlay` | 被 `z=70` 遮蔽；解锁后按 `vault_status` 正常恢复 |
| `55` | `UpdateDialog` | 被 `z=70` 遮蔽并让出焦点/Esc；`downloading` 不中断后台下载；`installing` 暂缓自动空闲锁、允许手动锁（I7） |
| `60` | 右键菜单 / 普通态 `CloseAskDialog` | 右键菜单监听 `app-lock-ui-close` 立即收起 |
| **`70`** | **`AppLockOverlay`（`role="dialog" aria-modal="true"`，I5）** | **绝对最高业务优先级**；不透明工程网格背景；`App.tsx:2861` 与 `2890` 增加 `.app-lock-overlay` 守卫 |
| **`75`** | **`CloseAskDialog`（仅锁定态点关闭 × 且 `closeMode === 'ask'`）** | 仅含「最小化到系统托盘 / 退出 / 取消」，零敏感信息；因 `AppLockOverlay` 不用 `role="alertdialog"`，不会被 `App.tsx:386` 误拦 |

### 5.2 Win32 `MessageBoxW`、托盘、单实例与同步隔离
- `ConfirmationService::is_in_flight()` 在途期间暂缓自动空闲锁屏；手动锁定置位后，若 `MessageBoxW` 随后返回 `Accepted`，写盘前二次校验 `ensure_unlocked()` 拒绝落盘并回滚。
- 锁定态下托盘左键 / 「打开主窗口」/ 第二实例启动仅唤起解锁屏；托盘「退出 TKtermial」无条件允许。
- `app_lock.json` 与 `app_locked` 状态永不进入 `bookmarks.json`、`vault.json`、M2c B2-B2 导出 JSON 或未来同步白名单。

---

## 6. UI / UX、无障碍与隐私

### 6.1 `AppLockOverlay.tsx`
- 根节点：`className="app-lock-overlay"`，**`role="dialog"` `aria-modal="true"`**（严禁 `role="alertdialog"`，I5），`z-index: 70`，背景 `var(--bg)` 100% 不透明。
- 绝不显示主机名、用户名、页签数或会话状态；默认聚焦密码框（`autoFocus`、`autoComplete="off"`、`spellCheck={false}`、IME `isComposing` 守卫）、显/隐切换（`44×44`）、退避倒计时 `aria-live="polite"`。
- 内联「忘记锁屏口令？」分流：模式 A 主口令重置（附 `vault.json` 损坏/失败时降级模式 B 入口，C3）、模式 B / `Missing` 破坏性重置（勾选 + 输入 `重置` / `RESET`）；损坏态显式告知已锁定保护并引导隔离重置。
- `variant="popout"` 精简态自带不含主机名的最小化/关闭控制与「前往主窗口解锁」。

### 6.2 `SettingsDialog.tsx` — 「应用锁」分区
- 紧邻「安全」分区新增 `SettingsSection`（`id="app-lock"`，`data-testid="settings-section-app-lock"`）：启用（6–128 字符，两次输入）、立即锁定、修改口令（验旧）、关闭（验旧，后端原子删除文件）、空闲自动锁定（0/5/15/30/60 分钟；缩短即时生效，放宽/关闭验旧）、启动时锁定（默认 `true`，关闭验旧）、锁定时同时锁定凭证库（默认 `false`，开启展示断会话风险提示）。
- 所有验证当前口令入口均共享单飞与阶梯退避（I1）；若遇退避倒计时，行内禁用并播报剩余秒数。
- 无原生弹窗；仅更新 `ui/src/i18n/zh-CN.json`；术语严格「主机」；仅用 `tokens.css` 变量适配深/浅主题与 `1024×680`。

---

## 7. Foundation 5 项、Data-Operation 全套审查与 A–E 韧性

### 7.1 Foundation 5 项核查
1. **主流程闭环**：启用 → 手动/空闲锁定 → 后端拒 84+4 IPC → `EmitGate` 停发输出与 `transfer://`/`tunnel://status` → `SftpPopout` 全根 + OS 标题遮蔽 → 解锁 FIFO 冲刷 + 截断提示 + 对账 → 改密/关闭。
2. **平台边界与零新依赖**：复用 `core` 既有 `ring = "0.17"`（`PBKDF2-HMAC-SHA256` 600k + `SystemRandom`）；零 `Cargo.toml`/`Cargo.lock` 变更；双时钟抗休眠；Win32 `MessageBoxW` 在途探测。
3. **安全与权限（fail-closed）**：86 个既有 + 12 个新增命令静态防漏测试；7 裸返回升阶、3 错误枚举扩码、12 命令 `State` 注入；`app_lock.json` 损坏/未来版本启动 fail closed；全验证入口共享单飞与持久化退避；异步 reporter 二次 `is_locked()` 与 TOCTOU 校验。
4. **错误恢复与无死锁**：模式 A 无损重置 + `vault.json` 损坏降级模式 B；`VaultSlot::Missing` 归模式 B；损坏态不覆写原文件且统一留 `.bak-corrupt-*`；托盘「退出」始终可用；`role="dialog"` + `CloseAsk` `z=75` 防关闭死锁。
5. **真实窗口可验收**：隔离真机 `LOCK-W1..LOCK-W8`（见实施计划 Task 4）。

### 7.2 Data-Operation 全套审查表

| 表项 | 核心摘要 |
|---|---|
| **(1) 资产清单** | `app_lock.json`（`schema_version: 1`，仅盐+PBKDF2 哈希，永不同步，不存 `enabled: false`）；`app_lock.json.bak-{corrupt,reset}-<unix_ms>[-<n>]`；内存 `AppLockRuntime`；`EmitGate(LockOutputBuffer)`（单会话 ≤256 KiB / 总 ≤4 MiB）；托盘 `MENU_LOCK_ID` 状态。 |
| **(2) 操作矩阵** | 启用（写 `app_lock.json`）、手动/空闲锁（置锁 + `EmitGate` 切换 + 取消 2FA/HostKey + 遮蔽 `SftpPopout` OS 标题）、解锁（共享退避 + 校验 + FIFO 冲刷 + 截断提示 + 恢复标题 + 对账）、改密/关闭/放宽策略（共享退避验旧，关闭原子删文件）、缩短策略（即时原子写）、模式 A 重置（验主口令，损坏态 `.bak-corrupt-*`）、模式 B/`Missing`/双损坏重置（断会话+锁库+备份移除）。 |
| **(3) 写路径与原子性** | 唯一写路径 `core::credentials::write_atomic`（`unique_tmp_path` 模板 **`{file_name}.{pid}.{seq}.tmp`**，`write_all` + `sync_all` + `rename`，失败清 tmp）；备份 `create_new(true)` + `sync_all()`（失败中止移除）。 |
| **(4) 失败/崩溃恢复** | 写失败原文件字节不变；截断/未来版本启动 fail closed；损坏态绝不覆写原文件记录退避；模式 B 重置断电不损 `vault.json`/`bookmarks.json`。 |
| **(5) 兼容与演进** | `schema_version: 1`、`deny_unknown_fields`、`0`/`>=2` 拒载；读到 `enabled: false` 视同未启用，写入端禁落盘 `enabled: false`；升级/卸载数据目录保留。 |
| **(6) 预期但缺失操作** | 生物识别 / Windows Hello、导出/同步锁屏配置、锁定态查看主机名/会话列表（均明确排除并说明理由）。 |

### 7.3 A–E 操作链韧性审查
- **A（并发/竞态）**：全 5 入口共享单飞 `AtomicBool` 与退避；`EmitGate` 单串行锁保障 FIFO 与截断提示；`hostkey`/`two_factor` reporter 二次 `is_locked()` 检查；`MessageBoxW` 返回前 TOCTOU 复核；锁序严格无反转。
- **B（断电/损坏/休眠）**：原子写 + 失败清 tmp；损坏/未来版本 fail closed 且不覆写原字节；双时钟抗睡眠漂移；壁钟退避加载夹紧 `<= now + 300s`（已注明回拨边界 M3）。
- **C（输入与参数边界）**：6–128 字符拒 `ch.is_control()` 与全空白、按原始 UTF-8 字节哈希不静默 trim/归一化（M4）；`iterations` 校验 `100k..=2M`；IME `isComposing` 守卫。
- **D（隐私/零泄露）**：手写脱敏 `fmt::Debug`；`Zeroizing` 包裹；停发 `session://output|closed`、`transfer://progress|done`、`tunnel://status`；主窗 `app-root` 与副窗全 `.popout-root` 双隐藏 + 副窗 OS 标题静态化；不落 `localStorage`/导出/同步。
- **E（无死路/防死锁）**：托盘「退出」无条件可用；`AppLockOverlay` `role="dialog"` + `CloseAsk` `z=75`；退避封顶 300s；模式 A/B/`Missing`/双损坏恢复闭环。
