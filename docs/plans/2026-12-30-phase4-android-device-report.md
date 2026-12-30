# Phase 4：Tauri 2 Android 真机验证与 Go / No-Go 拍板报告

- **日期**：2026-12-30
- **依据计划**：[2026-11-24-phase-4-android-validation.md](./2026-11-24-phase-4-android-validation.md)
- **前置报告**：
  - [2026-12-27-phase4-android-feasibility-report.md](./2026-12-27-phase4-android-feasibility-report.md)（静态/交叉编译可行性审计）
  - [2026-12-29-phase4-android-apk-prep.md](./2026-12-29-phase4-android-apk-prep.md)（Track A 编译解阻与 Debug APK 构建准备）
- **代码基线**：`95aecdf` + 本轮真机首启修复 `src-tauri/src/lib.rs`（`#[cfg(target_os = "android")]` 规范化 `app_data_dir`；`Cargo.lock` 精确 `722` `[[package]]` 零 diff；`app_lock` 门禁精确 `10 / 159 / 169` 零改动）
- **最终路线拍板结论**：**`Conditional Go`（继续 Tauri 2 + Rust `core/` 路线进入 Phase 5，不切换 Kotlin/Compose + UniFFI）**
  - **已由用户与实测双确认的核心前提**：
    1. **核心底座验证成立**：Rust `core/`（`russh`、`russh-sftp`、`age` scrypt、`ring`、LAN TCP/UDP）与 Android Chrome 159 WebView + `xterm.js`（WebGL2 + 真实搜狗中文 IME 逐字节无重字/无吞字）在真机上完全跑通；
    2. **界面架构强制红线（用户明确要求）**：**Android 端界面设计绝不搬运 PC 桌面布局，Phase 5 必须从零设计并实现移动端专属自适应界面（Mobile-First Shell）**，彻底解决软键盘遮挡输入区与手机端触屏复制/粘贴交互缺失等体验阻塞；
    3. **6 项 Android 原生平台桥接与安全配置**必须在 Phase 5 按清单逐项补齐并经真机复测，**不得**以当前验证结果替代 Phase 5 验收。

---

## 1. 真机与构建产物体检元数据

| 项目 | 实测值 |
|---|---|
| **测试真机** | **vivo V2301A**（`product: PD2301`、`arm64-v8a`） |
| **系统版本** | **Android 16**（SDK API `36`，Build `BP2A.250605.031.A3`） |
| **物理分辨率 / 逻辑视口** | `1260 × 2800` @ `560 dpi` → CSS `360 × 800`（`dpr = 3.5`） |
| **系统 WebView** | `com.google.android.webview` **`159.0.8154.107`**（Chromium `159`，V8 `15.9.128.73`） |
| **GPU / WebGL2** | `Qualcomm Adreno (TM) 730`（`webgl2.supported = true`） |
| **实测输入法** | 搜狗输入法（中文/英文切换，真实人工真机手测） |
| **测试 APK 产物** | `F:\tk-android-apk\tktermial-0.2.3-aarch64-debug.apk`（`360,014,835` B / `343.34 MiB`，SHA-256 `B60B527591C13F9490F540EAD870B300D6019F60E947549A5E37FABF8365BFB7`） |
| **包名 / 版本 / SDK** | `com.tktermial.app.debug`、`versionCode=2003`、`versionName=0.2.3`、`minSdk=24`、`targetSdk=37`（注：预览 SDK 须在 Phase 5 锁定为稳定版 API `35/36`） |
| **真机截图与脚本证据目录** | `D:\dev-env\tmp\tk-p4-device-accept\shots\01-cold-start.png` .. `08-fg-resumed-clean.png`（全部 8 张已逐张目视审查） |

---

## 2. 真机首次实测捕获并修复的运行时缺陷

### `P4-BUG-1`：Android 11+ Zygote 应用数据隔离命名空间导致首启崩溃（`store error: reparse_point`）

- **复现现象**：首次安装 `0cf354b` 预构建 APK 并冷启动（`TotalTime: 597–679ms`），首帧显示约 `500ms` 后主进程在 Rust `setup` 钩子内 panic 触发 `SIGABRT` 闪退：
  ```text
  Failed to setup app: error encountered during setup hook: store error: reparse_point
  ```
- **根因定位**：
  - Tauri `app.path().app_data_dir()` 在 Android 上通过 `PathPlugin.kt` 返回 `activity.dataDir.absolutePath`（`/data/user/0/com.tktermial.app.debug`）；
  - 在 `adb shell` 全局命名空间中 `/data/user/0` 是 bind mount，但在 Android 11+ Zygote 派生的 `untrusted_app` 私有隔离挂载命名空间内，`/data/user/0` 为指向 `/data/data` 的系统级符号链接；
  - `AppState::init` 调用 `load_shared_stores(&bookmarks_path)` 时，`fs_guard::ensure_no_reparse_ancestors` 逐级检查祖先目录，将系统级 `/data/user/0` 误判为重解析点拒绝启动。
- **最小修复**（[src-tauri/src/lib.rs](../../src-tauri/src/lib.rs)）：
  - 仅在 `#[cfg(target_os = "android")]` 下对 Tauri 返回的 `app_data_dir` 执行 `std::fs::canonicalize(&data_dir).unwrap_or(data_dir)`，将应用根目录规范化为无符号链接的真实路径（`/data/data/com.tktermial.app.debug`）；
  - **不削弱** `fs_guard` 对数据目录内任何子目录与文件的防符号链接守卫；Windows 桌面端代码路径零变更。
- **真机复测验证**：重编重装后冷启动稳定存活（`PID=7922`），书签/凭证/主机指纹读写全部正常。

---

## 3. Phase 4 六大验证项逐项实证结论

| # | 验证项（对照 Phase 4 计划） | 实测结论 | 实证证据与诚实缺口说明 |
|---|---|---|---|
| **1** | **构建**（Tauri 2 Android / SDK / NDK / `russh` / `russh-sftp` / `age` / `ring`） | **`PASS`** | NDK `28.2.13676358` + OpenJDK `21.0.6`：`core` & `tktermial --lib` 在 `aarch64-linux-android` + `RUSTFLAGS="-D warnings"` 双 `EXIT=0`；Debug APK 经 `adb install -r -t` 流式安装 `Success`（35s）；`age` scrypt、`ring`、`russh`、`russh-sftp` 全部在真机 ARM64 实跑通过 |
| **2** | **终端**（xterm.js / 软键盘 / 中文 IME / 滚动 / 复制粘贴 / 旋转 / 性能） | **底座 `PASS` / 移动端 UX `FAIL（须 Phase 5 重做移动 UI）`** | **底座实证 PASS**：<br>• `http://tauri.localhost/` 零控制台错误、零 CSP 拦截；<br>• Adreno 730 WebGL2 正常启用，1500 行彩色 ANSI + 中文突发输出流畅无卡顿，CJK 双宽字符与 Box-drawing 表格线像素级对齐（`05-ssh-terminal-portrait.png`）；<br>• 动态 PTY resize 经服务端抓包确认（`20×31 → 40×31 → 40×39 → 97×9 → 40×39`），旋转横屏与退后台再回前台 WebGL2 均无黑屏/丢上下文；<br>• **真人真机搜狗中文 IME 实测**：输入 `echo 你好世界` + 回车，服务端收到精确 UTF-8 字节流 `65 63 68 6f 20 e4bda0e5a5bd e4b896e7958c 0d`，**零重字、零吞字、零拼音残留**。<br>**实测 UX 缺口（用户真机直接反馈）**：<br>• **软键盘遮挡输入行**：调起输入法后输入框/终端未随键盘上移（`06-soft-keyboard-portrait.png`）；但实测 `window.visualViewport.height` 在 Android WebView 中准确从 `800px` 缩至 **`500.57px`**（`offsetTop: 0`），证明 Phase 5 通过 `visualViewport` + `WindowInsetsCompat.Type.ime()` 联动 `FitAddon.fit()` 可靠可解；<br>• **触屏端不知道如何复制**：缺移动端长按选词/浮层复制粘贴工具条与操作引导；<br>• **缺少虚拟快捷键栏**（`Ctrl`/`Alt`/`Esc`/`Tab`/`↑↓←→`）；<br>• **PC 桌面布局完全不适配手机**：顶栏与 Android 16 Edge-to-Edge 状态栏重叠、窗口三键溢出右侧、横屏展开态抽屉+底栏将终端压剩 2 行（`03`/`07` 截图） |
| **3** | **连接**（SSH 握手 / TOFU 指纹 / SFTP / 移动网络 & HTTPS TLS） | **SSH/SFTP `PASS` / 公网移动网与 HTTPS `BLOCKED`** | • **回环 SSH（经 `adb reverse tcp:22922`）**：`russh` 拨号 `4ms`、认证 `8ms`、PTY `3ms`、会话 `39ms`，**首次主机指纹 TOFU 弹窗（`SHA256:...`）与 `known_hosts` 落盘实测 PASS**（`04-tofu-dialog.png`）；`monitor_sample`（SSH exec 通道）真机正常执行并返回结构化结果。<br>• **Vault（凭证库）**：机器绑定模式诚实 fail-closed（`machine_key_unavailable`）；**主口令 `age` scrypt 模式创建、解锁、持久化、增删书签与凭证全通过**。<br>• **诚实 `BLOCKED` 项**：① 真实 4G/5G/Wi-Fi 公网弱网、DNS/IPv6、长时 keepalive 与断线重连留待 Phase 5 实网验证；② 云同步 HTTPS（WebDAV/S3/Gist）按裁定 `R-A2` 尚未接入 `rustls-platform-verifier-android` JNI `init_with_env`，且同步空间初始化因缺 Android Keystore 返回 `key_protector_unavailable` |
| **4** | **文件**（SFTP 读写传输 / SAF / 后台传输） | **SFTP 引擎 `PASS` / SAF & 后台传输 `BLOCKED`** | • **`russh-sftp` 真机实测 PASS**：`remote_list`（含中文文件名 `中文文件.txt`）、`remote_mkdir`、`remote_rename`、`remote_stat_exists`、`remote_remove` 全部成功；`transfer_add` 真实下载 `/中文文件.txt` 到应用沙箱（`49/49 B state=done`）并回传上传 `/p4-uploaded-from-android.txt`（`49/49 B state=done`），双端 UTF-8 内容逐字节一致。<br>• **诚实 `BLOCKED` 项**：`pick_import_file` 按预期返回 `{"code":"unavailable"}`，尚未接入 Android SAF（`content://` 持久化 URI 读写）与前台服务后台传输 |
| **5** | **平台能力**（Keystore / 后台与 Doze / 局域网发现 / 端口转发） | **LAN 监听与短后台 `PASS` / 原生桥接 `BLOCKED`** | • **局域网同步套接字**：开启 `lan_sync_set_config` 后 Android Wi-Fi 成功绑定 TCP + UDP 监听（`tcpListening: true`, `udpListening: true`, `listenAddrs: ["192.168.x.x:47890"]`, `lastErrorCode: null`）。<br>• **短时后台切换实测**：按 Home 退后台 8 秒后进程存活（`PID=7922`）、SSH 连接未断、回前台 WebGL2 与 PTY 完好；**关键实证发现**：后台期间 Android WebView 会冻结 JS 线程（CDP 评估挂起直至 `onResume` 恢复），印证了**长连接/SFTP 传输/端口转发/同步必须驻留 Rust + Android 前台服务**。<br>• **桌面桩命令 fail-closed 验证**：`tray_set_enabled`、`sftp_popout_open`、`open_external` 均干净返回 `"unsupported-platform"`。<br>• **诚实 `BLOCKED` 项**：Android Keystore（`sync_create_space` 返回 `key_protector_unavailable`）、前台服务/WorkManager/Doze 长时保活、网络切换（Wi-Fi↔5G）、`WifiManager.MulticastLock` 跨设备真实组播发现、端口转发后台长时行为 |
| **6** | **发布**（包体积 / 内存 / 冷启动 / 耗电 / 签名升级） | **基准已采集 / Release 瘦身与安全配置 `BLOCKED`** | • **冷启动**：`TotalTime = 902ms`（`WaitTime = 913ms`）。<br>• **内存（`dumpsys meminfo`）**：<br>  - 冷启动静止态：`TOTAL PSS = 251,020 KB`（`~245 MiB`，含 `EGL 56 MiB` + `GL 54 MiB` + 未 strip `.apk` `54 MiB`；Rust `Native Heap` 仅 `16.8 MiB`，`Java Heap 19.6 MiB`）；<br>  - 终端 1500 行 + 旋转 + 后台恢复后：`TOTAL PSS = 348,138 KB`（`~340 MiB`），其中 **`Native Heap` 仅 `10.7 MiB`**、**`GL mtrack` 飙升至 `151.3 MiB`**（主因 `3.5×` 高 DPR 下 xterm WebGL2 纹理图集）。<br>• **包体积**：当前为未 strip Debug APK `343.34 MiB`（`libtktermial_lib.so` 未剥离调试符号占 `336.6 MiB`）；Release strip + LTO 包体、耗电与正式签名升级留待 Phase 5 实测。<br>• **Manifest 安全缺口（Task A2 已标记）**：需在 Phase 5 补齐 `android:allowBackup="false"`、`android:dataExtractionRules` 并将 `compileSdk`/`targetSdk` 从预览版 API 37 锁定至稳定版 API `35/36` |

---

## 4. 路线对比与 Go / No-Go 决策依据

| 决策维度 | 方案 A：继续 Tauri 2 + Rust `core/` + **独立移动端自适应 React UI（推荐，选定）** | 方案 B：切换 Kotlin / Jetpack Compose + UniFFI 复用 Rust `core/` |
|---|---|---|
| **核心风险实测状态** | **已消除**：真机实测 `russh`/`russh-sftp`/`age`/`ring`、WebView CSP、WebGL2 1500 行渲染、**搜狗中文 IME 逐字节无错字**、SFTP 真实上传下载、LAN TCP/UDP 均已通过；软键盘遮挡有精确 `visualViewport.height` 可靠解 | 需重新实现完整终端渲染器（或集成第三方 Android 终端 View）+ 重写全部 169 条 IPC 对应的 UniFFI 绑定与全部 UI/状态管理 |
| **用户真机体感裁定** | **用户已确认「可以接受，就是搬运不能适应手机」**——问题不在 Tauri/WebView/xterm 底座，而在直接复用 PC 布局 | 工程量倍增且额外维护双套 UI/绑定层，短期内反而拖慢终端/同步全能力上线 |
| **可控风险与对策** | ① `GL mtrack 151 MiB`：Phase 5 限制移动终端 WebGL DPR 上限或提供 Canvas 渲染选项并压测 PSS；<br>② 后台 WebView JS 冻结：全部网络/SSH/传输/同步已在 Rust，配 Android 前台服务即可解；<br>③ 原生平台桥接：通过标准 Tauri Android Kotlin 插件/JNI 接入 Keystore / SAF / `rustls-platform-verifier` / Foreground Service / `MulticastLock` / `WindowInsetsCompat` | 仍需手写同一套 Android Keystore / SAF / `rustls` / Foreground Service / `MulticastLock` 逻辑 |

**最终结论**：**拍板 `Conditional Go`（继续 Tauri 2 路线进入 Phase 5）**，但严格受以下 **Phase 5 强制前置约束**管控。

---

## 5. Phase 5 强制前置约束与 P0 清单（不得跳过）

1. **【强制设计红线】严禁搬运 PC 布局，独立构建移动端自适应界面（Mobile-First Shell）**：
   - 在 `ui/` 中以清晰平台/视口边界建立移动端专属界面壳（单栏导航/底部导航栏或抽屉式主机目录、卡片化主机列表、移动端全屏终端工作区、隐藏桌面窗口三键 `— □ ×`）；
   - 完整适配 Android 15/16 Edge-to-Edge `safe-area-inset-top/bottom`（彻底消除顶栏与系统状态栏重叠）；
   - 横屏模式下自动收起连接阶段详情、隐藏冗余底栏，最大化终端可用行数。
2. **【P0 终端交互】软键盘视口联动 + 显式触屏复制粘贴 + 虚拟快捷键栏**：
   - Kotlin `WindowInsetsCompat.Type.ime()` + WebView `window.visualViewport` 实时联动容器高度，弹出键盘时终端自动重算尺寸（`FitAddon.fit()`）并滚动至光标行，**彻底解决「调起输入法后看不到输入内容」**；
   - 提供移动端**显式触屏复制/粘贴工具条与长按选区引导**（含一键复制选中文本、一键粘贴剪贴板、选择模式切换），彻底解决「手机端不知道怎么复制」；
   - 在软键盘上方常驻紧凑型移动终端辅助键栏（`Esc`、`Tab`、`Ctrl` 粘滞、`Alt` 粘滞、`↑ ↓ ← →`、`/`、`-`、`|`、复制/粘贴、收起键盘）；
   - 治理 `3.5×` DPR 下的 `GL mtrack` 显存占用（限制纹理 DPR / 提供 Canvas 渲染模式并做长时内存压测）。
3. **【P0 原生平台桥接】补齐 6 项 Android Kotlin/JNI 地基**：
   - **Android Keystore**：实现 `LocalKeyProtector` / `ReplicaCredentialProtector`（解阻同步空间 `key_protector_unavailable`）；
   - **`rustls-platform-verifier-android`**：在 `MainActivity` 启动期完成 JNI `init_with_env`（解阻 WebDAV / S3 / GitHub Gist HTTPS 校验）；
   - **SAF（Storage Access Framework）**：支持 `content://` 持久化 URI 目录与文件选择、导入导出及 SFTP 外部文件读写；
   - **Android Foreground Service + WorkManager**：保活活跃 SSH、SFTP 传输、端口转发与后台同步，附常驻通知与断网/切网（Wi-Fi↔5G）/Doze 恢复；
   - **`WifiManager.MulticastLock`**：保障局域网同步跨设备组播发现；
   - **SEC-1 原生确认 & 外链打开**：接入 Android 原生 `AlertDialog` 确认桥接与 `Intent.ACTION_VIEW`。
4. **【P0 安全与发布】Manifest 与 Release 收口**：
   - `AndroidManifest.xml` 显式设置 `android:allowBackup="false"` 与 `android:dataExtractionRules`；
   - 将 `compileSdk` / `targetSdk` 从预览版 API `37` 锁定至稳定版 API `35` 或 `36`；
   - 构建并实测 Release 剥离符号后的 APK/AAB 包体、冷启动、内存、耗电与真实公网 SSH/HTTPS/双机 LAN 验收。

---

## 6. 本轮代码改动与桌面端零回归门禁实证

- **本轮唯一源码改动**：[src-tauri/src/lib.rs](../../src-tauri/src/lib.rs#L53-L61)（仅 `#[cfg(target_os = "android")]` 规范化 `app_data_dir`；Windows 桌面端零逻辑变更）。
- **门禁实跑结果**：
  - `cargo clippy --workspace --all-targets --offline -- -D warnings`：**`EXIT=0`**（`0 warnings`）
  - `cargo test -p tktermial --offline -- app_lock static_source_audit`：**`25 passed / 0 failed`**（含 `static_handler_classification_covers_all_169_commands` 与 `static_source_audit_for_gates_upgrades_and_emit_suppression`）
  - `cargo test --workspace --offline`：**`962 passed / 0 failed / 13 ignored`**（`EXIT=0`）
  - `cargo check -p core --target aarch64-linux-android --offline`（`RUSTFLAGS="-D warnings"`）：**`EXIT=0`**
  - `cargo check -p tktermial --lib --target aarch64-linux-android --offline`（`RUSTFLAGS="-D warnings"`）：**`EXIT=0`**
  - `Cargo.lock`：**精确 `722` `[[package]]`**，`git diff Cargo.lock` 为空
- **环境清理确认**：临时 Python 回环 SSH/SFTP 进程已终止，`adb reverse --remove-all` 与 `adb forward --remove-all` 已执行，真机屏幕自动旋转已恢复，真实桌面 `%APPDATA%\com.tktermial.app` 未触碰。
