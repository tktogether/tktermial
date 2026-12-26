# Phase 4：Tauri 2 Android 可行性验证报告（仅可行性，未进入 Phase 5）

- 日期：2026-12-27
- 依据计划：[2026-11-24-phase-4-android-validation.md](./2026-11-24-phase-4-android-validation.md)
- 代码基线：`829f7fe`（Phase 0–3 全部提交完成；`Cargo.lock` 精确 `722` `[[package]]`；本报告验证过程**未修改任何业务源码**）
- **总体结论**：**`BLOCKED`（缺真机与最小 Kotlin 胶水，未能完成运行期验证） / 架构面 `Conditional Go`（建议先补齐 6 处 `#[cfg(desktop)]` 并连接真实 Android 手机做 1–2 天限时真机验证，再决定继续 Tauri 还是切换 Kotlin/Compose + UniFFI 复用 `core/`）**

---

## 1. 实测结论总览（严格诚实分级）

| # | 验证项（对照 Phase 4 计划） | 当前真实状态 | 核心实测证据 |
|---|---|---|---|
| 1 | **构建（交叉编译）** | **核心 `PASS` / 外壳 `FAIL（6 处确定性错误）` / APK `BLOCKED`** | **`core` 实测 `aarch64-linux-android` 编译 `EXIT=0`（`34.38s`）**；`src-tauri`（`tktermial --lib`）全部依赖编过，仅余 **6 处**桌面专属 API 未加 `#[cfg(desktop)]`（`tray.rs` 4 处 + `commands.rs` `sftp_popout_open` 2 处）；尚未执行 `tauri android init/build` |
| 2 | **终端（xterm.js / IME / 软键盘）** | **`BLOCKED` / `HIGH RISK`** | 无真实 Android 手机连接；源码层面零 `compositionstart/end` 处理、无虚拟键栏（`Ctrl`/`Alt`/`Esc`）、无 `env(safe-area-inset-*)`、强依赖 `WebglAddon`/hover/右键菜单 |
| 3 | **连接（SSH / HTTPS / DNS）** | **`PARTIAL`（编译 `PASS` / 运行期 `BLOCKED`）** | `russh 0.65.2` + `russh-sftp 3.0.1` + `ring 0.17.14` 均已通过 NDK 28.2 交叉编译；**重大运行期隐患**：`Cargo.lock` 无 `webpki-roots`，`reqwest 0.13.5` 自动依赖 **`rustls-platform-verifier v0.7.1`**（Android 运行期必须在首次 HTTPS 前接入 Kotlin 组件并调用 JNI `init_with_env`） |
| 4 | **文件（SAF / 持久化 URI / 后台传输）** | **`BLOCKED` / `RISK`** | 现有 `file_picker.rs` 与 `local_fs.rs` 为 Win32/路径模型（非 Windows 退化为 `UnavailableFilePicker` / `/`），**无 SAF `content://` 通道**、无后台前台服务 |
| 5 | **平台能力（Keystore / Doze / 组播）** | **`BLOCKED` / `RISK`** | `core/` 已预留 `LocalKeyProtector` / `ReplicaCredentialProtector` trait，但无 Android Keystore 实现（机器库不可用）；无前台服务/WorkManager；局域网组播缺 `CHANGE_WIFI_MULTICAST_STATE` + Kotlin `WifiManager.MulticastLock` |
| 6 | **发布（包体 / 内存 / 耗电 / 签名）** | **`BLOCKED`** | 未连接真机、未生成 Android 工程与 APK/AAB，暂无实测指标 |

---

## 2. 本机 Android 工具链与磁盘实测

### 2.1 已存在工具（发现隐藏完整 SDK，无需重新下载 16 GB！）
- **Android SDK（已定位）**：经 `C:\Users\橙先生\AppData\Roaming\Google\AndroidStudio2024.3.2\options\android.sdk.path.xml` 确认为 **`E:\Android\SDK`（`16.10 GB`）**：
  - **NDK（4 版，共 `8.42 GB`）**：`26.3.11579264`、`27.0.12077973`、`28.2.13676358`（本次实测使用）、`30.0.14904198`
  - **Platforms**：`android-33`、`android-35`、`android-36`
  - **Build-tools**：`34.0.0`、`35.0.0`、`35.0.1`、`36.0.0`、`37.0.0`
  - **其他**：`cmdline-tools/latest`、`cmake/3.22.1`、`platform-tools`、`emulator`、`system-images`（`android-30`/`android-36`）、AVD `Pixel.avd`（注：按 Phase 4 门禁，模拟器不替代真机结论）
- **Java**：`JAVA_HOME=C:\Users\橙先生\AppData\Local\Programs\Android Studio\jbr`（**OpenJDK `21.0.6`**，含 `javac`）
- **Rust / Tauri CLI**：`rustc 1.99.1`、`rustup 1.29.0`、本地 `node_modules\.bin\tauri.cmd`（`tauri-cli 2.12.6`，支持 `android {init,dev,build,run}`）
- **本次新增 Rust target（仅 ~0.2 GB，可随时 `rustup target remove`）**：`rustup target add aarch64-linux-android`（`EXIT=0`，`12s`）

### 2.2 本机环境缺口与隐患
1. **无真实 Android 设备连接**：`adb devices -l` 列表为空。
2. **缺失环境变量**：未设置 `ANDROID_HOME`、`ANDROID_SDK_ROOT`、`NDK_HOME`（建议会话级指向 `E:\Android\SDK` 与 `E:\Android\SDK\ndk\28.2.13676358`）。
3. **系统 `PATH` JDK 冲突**：`C:\Windows\system32\java.exe` 为 **JDK `1.7.0_80`** 且无 `javac`；构建时必须把 `%JAVA_HOME%\bin` 置于 `PATH` 首位。
4. **中文用户名路径**：`Downloads\platform-tools-latest-windows\platform-tools\adb.exe` 含中文 `橙先生`，建议改用纯 ASCII 路径 `E:\Android\SDK\platform-tools\adb.exe`。
5. **磁盘空间**：`C: 21.0 GB`、`D: 7.6 GB`、`E: 3.9 GB`、`F: 24.3 GB`（`D:\dev-env\tmp\tk-dev-target\debug\incremental` 占 `23.77 GB`，后续开发前可清理；本次交叉编译产物指向 `F:\tk-android-probe-target` 并在结束后已删除）。

---

## 3. 真实交叉编译实测证据（NDK `28.2.13676358`）

环境变量（未修改全局）：
```powershell
$bin = 'E:\Android\SDK\ndk\28.2.13676358\toolchains\llvm\prebuilt\windows-x86_64\bin'
$env:CARGO_TARGET_DIR = 'F:/tk-android-probe-target'
$env:CC_aarch64_linux_android = "$bin\aarch64-linux-android24-clang.cmd"
$env:AR_aarch64_linux_android = "$bin\llvm-ar.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = "$bin\aarch64-linux-android24-clang.cmd"
```

### 3.1 `cargo check -p core --target aarch64-linux-android --offline`
- **结果**：**`CORE_EXIT=0`（`34.38s`）** 🎉
- **已验证可编过关键依赖**：`ring v0.17.14`（C/ASM via NDK clang）、`russh v0.65.2`、`russh-sftp v3.0.1`、`age v0.11.5`、`argon2 v0.6.0`、`chacha20poly1305 v0.10.1`、`hkdf v0.13.0`、`hmac v0.13.0`、`flate2 v1.1.11` (`rust_backend`)、`reqwest v0.13.5`、`rustls v0.23.46`、`rustls-platform-verifier v0.7.1`、`rustls-platform-verifier-android v0.2.0`、`jni v0.22.4`、`socket2 v0.6.5`、`tokio v1.54.1`、`quick-xml v0.42.0`。
- **仅余 2 条非阻断警告**：
  - `core/src/sync/crypto.rs:24`：`unused imports: dpapi_protect_with_entropy, dpapi_unprotect_with_entropy`
  - `core/src/sync/replicas.rs:21`：`unused imports: dpapi_protect_with_entropy, dpapi_unprotect_with_entropy`

### 3.2 `cargo check -p tktermial --lib --target aarch64-linux-android --offline`
- **结果**：**`TAURI_EXIT=101`（`52s`）** — 全部上游依赖（含 **`tauri v2.12.7`、`wry v0.57.3`、`tao v0.37.3`、`portable-pty v0.9`、`tauri-plugin-log`、`tauri-plugin-clipboard-manager`**）均编译通过；`src-tauri` 本身**仅 6 处编译错误**（全为桌面专属 API 未加 `#[cfg(desktop)]`）：
  1. `src-tauri/src/tray.rs:27`：`unresolved import tauri::menu`（`tauri` 仅 `#[cfg(desktop)]`）
  2. `src-tauri/src/tray.rs:28`：`unresolved import tauri::tray`（`tauri` 仅 `#[cfg(all(desktop, feature = "tray-icon"))]`）
  3. `src-tauri/src/tray.rs:82`：`no method named tray_by_id`
  4. `src-tauri/src/tray.rs:119`：`no method named unminimize`
  5. `src-tauri/src/tray.rs:138`：`no method named remove_tray_by_id`
  6. `src-tauri/src/commands.rs:9598, 9629`：`sftp_popout_open` 调用 `window.unminimize()` 与 `WebviewWindowBuilder::decorations(false)`

> 提示：仅用最小 `#[cfg(desktop)]` 隔离即可让 `src-tauri` 也实现 `aarch64-linux-android` 零错误编译；但**编译通过 ≠ 运行期可用**（仍缺 `rustls-platform-verifier` Kotlin/JNI 初始化、Keystore、SAF、MulticastLock 与前台服务）。

---

## 4. `src-tauri/` 169 个 IPC 命令 Android 复用分类

| 分类 | 数量 | 说明 |
|---|---:|---|
| **可直接复用** | **118** | 纯状态/加密/SSH 终端读写与 resize/SFTP 远端/主机/分组/快捷命令/TOTP/应用锁核心/会话恢复/历史/冲突/高亮规则/传输队列查询控制（前提：已解锁凭证库） |
| **需 Android 平台适配** | **43** | `open_external`(1)、Keystore 机器密钥(3：`vault_unlock_machine`/`set_master`/`remove_master`)、SAF 选择器(6)、本地 FS/导入导出(10)、原生确认(2：SEC-1 `MessageBoxW`)、前台服务保活(6)、HTTPS/`rustls-platform-verifier`/Keystore/WorkManager 同步(5)、LAN 组播 `MulticastLock`/权限(10) |
| **仅桌面适用（应 `#[cfg(desktop)]` 或前端隐藏）** | **8** | `tray_set_enabled`、`sftp_popout_open`、`shell_probe`、`local_set_readonly`、`local_reveal_path`、`data_store_reveal_target`、`app_lock_focus_main`、`app_lock_set_update_busy` |
| **合计** | **169** | 与 `app_lock` 门禁 `10 / 159 / 169` 严格一致 |

---

## 5. `ui/` 与移动端风险评估

1. **`@xterm/xterm@6.0.0` 在 Android WebView 的核心风险**：当前 `TerminalView.tsx` 依赖 `WebglAddon` 与桌面 `attachCustomKeyEventHandler`，零 `compositionstart`/`compositionend` 适配、无虚拟键栏（`Ctrl`/`Alt`/`Esc`/`Tab`/方向键）、无触摸长按选区优化；Gboard 中文联想、退格与软键盘弹出抖动必须在真实 Android 手机验证。
2. **桌面壳假设**：`tauri.conf.json` 硬设 `minWidth: 1024 / minHeight: 640 / decorations: false`；`ui/index.html` 无 `viewport-fit=cover`；CSS 零 `env(safe-area-inset-*)`；多处行内操作依赖 `:hover` 与右键 `contextmenu`。
3. **平台抽象现状**：`ui/src/platform/` 现有 5 个文件均为桌面浏览器壳治理，尚无 `isMobile` / 虚拟键栏 / 安全区 / SAF / Keystore / Biometric 桥。

---

## 6. Go / No-Go 客观建议与下一步前置条件

- **客观结论**：**`core/` 跨平台可行性已实测证实（`EXIT=0`）**，这意味**无论后续选择继续 Tauri 还是切换 Kotlin/Compose + UniFFI，现有全部 SSH/SFTP/E2EE/WebDAV/S3/Gist/LAN 协议栈都能 100% 复用**。但现阶段**不得直接宣称 Tauri Android Go 或直接进入 Phase 5**，原因如下：
  1. 尚无真实 Android 手机验证 **`@xterm/xterm` 中文 IME / 软键盘 / 滚动 / WebGL2 上下文恢复**（最大技术不确定性）；
  2. 尚未完成 `rustls-platform-verifier` Kotlin/JNI 初始化、Keystore、SAF 与 `MulticastLock` 的最小真机原型。
- **解锁限时真机验证的最小步骤**（约 1–2 天即可得出最终 Go / No-Go）：
  1. 连接 1 台开启 USB 调试的真实 Android 手机（`E:\Android\SDK\platform-tools\adb.exe devices -l` 可见）；
  2. 清理 `D:\dev-env\tmp\tk-dev-target\debug\incremental`（释放 `23.77 GB`）或继续使用 `F:`；会话内设置 `JAVA_HOME`、`ANDROID_HOME`、`NDK_HOME` 并将 `%JAVA_HOME%\bin` 置顶 `PATH`；
  3. 在独立验证分支给 `tray.rs` / `sftp_popout_open` / `portable-pty` 加 `#[cfg(desktop)]` 隔离，清掉 `core/` 2 条 `unused_imports`，跑通最小 `tauri android init` + 真机 APK 安装，重点实测：① 移动网络 SSH + xterm.js 中文 IME/软键盘；② `rustls-platform-verifier` HTTPS 同步；③ Keystore 与 `MulticastLock` 可行性。
  4. 按实测结果拍板：**IME 与 Kotlin 胶水成本可控 → 继续 Tauri 进 Phase 5**；**IME 不可接受或胶水过重 → 切换 Kotlin/Compose 原生 UI + UniFFI 复用 `core/`**。
