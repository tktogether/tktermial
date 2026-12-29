# Phase 4（Track A）：Android 编译解阻与可安装 Debug APK 打包实施计划（Rev.2）

- **日期**：2026-12-29（Rev.2 — 已合入独立双门禁评审修订并锁定裁定 `R-A1` / `R-A2`）
- **所属阶段**：Phase 4（仅编译解阻与可安装 Debug APK 打包准备，**不进入 Phase 5 全量 Android UI**）
- **基线提交**：`8e3e0a9`（`Cargo.lock` 精确 `722` `[[package]]`；`app_lock` 门禁精确 `10 / 159 / 169`）
- **前置报告**：[2026-12-27-phase4-android-feasibility-report.md](./2026-12-27-phase4-android-feasibility-report.md)
- **并行边界**：本计划严格仅触达 `core/`、`src-tauri/` 与 Android 构建配置，**绝不修改 `ui/` 任何源码文件**；与 Track B 按 §2.2 并发隔离协议完全并行。

---

## 1. 目标与硬约束（Non-Negotiables）

1. **范围严控（Phase 4 Only）**：
   - 仅完成 `core/` Android 编译告警清零、`src-tauri/` 桌面 API `#[cfg(desktop)]` 解阻、Tauri Android 工程初始化，以及可由用户直接 `adb install` 到真机的 **`aarch64` Debug APK** 构建与产物实证检查。
   - **绝不做** Phase 5 全量 Android UI（虚拟键栏、安全区、SAF、Android Keystore、前台服务等）。
2. **Windows 桌面行为 100% 零回归**：
   - `app_lock` 静态门禁严格保持 **`10 / 159 / 169`**（`src-tauri/src/lib.rs` 的 `tauri::generate_handler![...]` **零增删**）；
   - `tray_set_enabled` 与 `sftp_popout_open` 在非桌面端保留命令桩并返回 `Err("unsupported-platform".into())`；其中 `sftp_popout_open` 在 `#[cfg(not(desktop))]` 分支**必须保留原参数名**（`session_id`、`host_id`、`label`）并先执行 `state.ensure_unlocked()`，保持 `APP_LOCK_GATED_COMMANDS` fail-closed 契约与 Tauri IPC JSON 参数映射一致；
   - `commands.rs` 两项源码静态审计测试（`static_source_audit_for_gates_upgrades_and_emit_suppression`，L19529 与 L19594）必须 **100% 零改动通过**（详见 Task A1 注意事项）；
   - `Cargo.lock` 维持精确 **`722` `[[package]]`** 且 **`git diff Cargo.lock` 为空**（将 `tauri` 的 `tray-icon` feature 移至桌面目标依赖后零新增包）。
3. **严禁编造运行时结论**：
   - 本机当前无真实 Android 手机连接（`adb devices -l` 为空）；所有真机运行期项（启动、WebView/xterm.js 中文 IME、SSH 连通、HTTPS/`rustls-platform-verifier`、Keystore、SAF、组播、Doze/耗电）必须诚实标注为 **`BLOCKED（待真机验收）`**。

---

## 2. 本机环境、磁盘约束与并发隔离协议

### 2.1 本机环境参数（已实测）

| 项目 | 实测值 / 约定值 | 说明 |
|---|---|---|
| `JAVA_HOME` | `C:\Users\橙先生\AppData\Local\Programs\Android Studio\jbr` | OpenJDK `21.0.6`（含 `javac`）；**必须置顶 `PATH`** 压过 `C:\Windows\system32\java.exe`（JDK `1.7.0_80`） |
| `ANDROID_HOME` / `ANDROID_SDK_ROOT` | `E:\Android\SDK` | 已含 `android-33/35/36`、`build-tools 34.0.0–37.0.0`、`cmdline-tools/latest`、`platform-tools` |
| `NDK_HOME` | `E:\Android\SDK\ndk\28.2.13676358` | 已实测编过 `core`（含 `ring`、`russh`）与 `src-tauri` 全部依赖 |
| `adb` / APK 检查与验签工具 | `E:\Android\SDK\platform-tools\adb.exe`<br>`E:\Android\SDK\build-tools\35.0.1\aapt2.exe`<br>`E:\Android\SDK\build-tools\35.0.1\apksigner.bat`<br>`E:\Android\SDK\cmdline-tools\latest\bin\apkanalyzer.bat` | 全部经本机 `Test-Path` 核实为纯 ASCII 路径，规避中文用户目录隐患 |
| Rust Target | `aarch64-linux-android`（已安装）、`x86_64-pc-windows-msvc` | 执行 `tauri android init` 时必须带 `--skip-targets-install`，避免多余拉取 3 个未用 ABI |
| 构建与 Gradle 缓存 | `CARGO_TARGET_DIR=F:/tk-android-target`（Android）<br>`GRADLE_USER_HOME=F:\tk-gradle-home`<br>桌面专用 `D:/dev-env/tmp/tk-dev-target` | 实测可用空间：`C: 14.93 GB`、`D: 22.20 GB`、`E: 3.62 GB`、`F: 17.57 GB`；实测 `C:\Users\橙先生\.gradle` 目录已存在（无 `caches/`），强制外置至 `F:` 纯 ASCII 路径以防写入中文路径并保护 `E:` |

### 2.2 Track A / Track B 并发隔离协议（零共享写目标）

| 并发阶段 | Track A（本计划） | Track B（桌面 UI / 发版） | 写入隔离保证 |
|---|---|---|---|
| **阶段 1（完全并行）** | **Task A1**：仅改 `core/` + `src-tauri/` Rust 源码；Android 检查用 `F:/tk-android-target`，桌面测试用 `D:/dev-env/tmp/tk-dev-target`（Task A1 自身串行，Track B 本阶段不跑 Cargo） | **Task B1 + B2**：仅改 `ui/` 并绿灯产出 `ui/dist` | 文件集完全不相交（`core/`+`src-tauri/` vs `ui/`）；Track B 不触碰任何 Rust 缓存 |
| **阶段 2（完全并行，门控：Task A1 绿灯 且 Track B Task B1+B2 `ui/dist` 绿灯冻结）** | **Task A2**：独占 `CARGO_TARGET_DIR=F:/tk-android-target` + `GRADLE_USER_HOME=F:\tk-gradle-home` + Gradle 禁 daemon；通过**仓外 `--config F:\tk-android-nobuild.json` 置空 `build.beforeBuildCommand`（`""`）**，仅只读复用已绿灯的 `ui/dist` | **Task B3**：独占 `CARGO_TARGET_DIR=D:/dev-env/tmp/tk-dev-target` 执行 Windows Release / NSIS 打包 | **绝不共用 `CARGO_TARGET_DIR`**；**绝不并发写 `ui/dist`**；Gradle 缓存完全隔离在 `F:\tk-gradle-home` |

### 2.3 统一会话环境脚本（Windows PowerShell 5.1，绝不改系统全局环境）

**Task A1 专用（手工 `cargo check --target aarch64-linux-android`）**：
```powershell
$env:JAVA_HOME = 'C:\Users\橙先生\AppData\Local\Programs\Android Studio\jbr'
$env:ANDROID_HOME = 'E:\Android\SDK'
$env:ANDROID_SDK_ROOT = 'E:\Android\SDK'
$env:NDK_HOME = 'E:\Android\SDK\ndk\28.2.13676358'
$env:Path = "$env:JAVA_HOME\bin;E:\Android\SDK\platform-tools;$env:Path"

$ndkBin = "$env:NDK_HOME\toolchains\llvm\prebuilt\windows-x86_64\bin"
$env:CC_aarch64_linux_android = "$ndkBin\aarch64-linux-android24-clang.cmd"
$env:AR_aarch64_linux_android = "$ndkBin\llvm-ar.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = "$ndkBin\aarch64-linux-android24-clang.cmd"
```

**Task A2 专用（干净子壳，显式清空手工 NDK 变量并禁用 Gradle Daemon）**：
```powershell
# 1) 显式清空 Task A1 手工变量，交给 tauri android build 自行按 NDK_HOME 解析
Remove-Item Env:CC_aarch64_linux_android, Env:AR_aarch64_linux_android, Env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER, Env:RUSTFLAGS -ErrorAction SilentlyContinue

# 2) 会话级 Android + Gradle 隔离环境
$env:JAVA_HOME = 'C:\Users\橙先生\AppData\Local\Programs\Android Studio\jbr'
$env:ANDROID_HOME = 'E:\Android\SDK'
$env:ANDROID_SDK_ROOT = 'E:\Android\SDK'
$env:NDK_HOME = 'E:\Android\SDK\ndk\28.2.13676358'
$env:CARGO_TARGET_DIR = 'F:/tk-android-target'
$env:GRADLE_USER_HOME = 'F:\tk-gradle-home'
$env:GRADLE_OPTS = '-Dorg.gradle.daemon=false'
$env:Path = "$env:JAVA_HOME\bin;E:\Android\SDK\platform-tools;$env:Path"

# 3) 写入仓外 Gradle 禁 daemon 配置与仓外 --config（置空 beforeBuildCommand，只读复用已绿灯 ui/dist）
New-Item -ItemType Directory -Force -Path 'F:\tk-gradle-home' | Out-Null
Set-Content -Path 'F:\tk-gradle-home\gradle.properties' -Value "org.gradle.daemon=false" -Encoding Ascii
Set-Content -Path 'F:\tk-android-nobuild.json' -Value '{"build":{"beforeBuildCommand":""}}' -Encoding Ascii
```

---

## 3. 已锁定架构裁定（`R-A1` / `R-A2`）

### 3.1 `R-A1`：`src-tauri/gen/android/` 仓库策略与配置锚点（已裁定）

1. **生成工程目录忽略策略**：
   - 在 `src-tauri/.gitignore` 中明确追加 **`/gen/android/`**（与既有 `/target/`、`/gen/schemas` 并列），确保整个工具链生成目录（含 `.gradle/`、`app/build/`、`jniLibs/*.so`、`local.properties`、Debug APK）绝不污染主干 Git 历史。
   - 待 Phase 4 真机验证正式拍板 **Go（进入 Phase 5）** 后，再按 Tauri 2 长期实践改为细粒度追踪受控 Android 源码文件。
2. **仓库受控 Android 覆盖锚点**：
   - 注：`src-tauri/tauri.conf.json:45` 已内置 `"bundle.android.debugApplicationIdSuffix": ".debug"`；
   - 新增受控文件 **`src-tauri/tauri.android.conf.json`** 作为显式 Android 覆盖锚点（Tauri CLI 仅在 Android 构建时自动合并，Windows 桌面构建完全不受影响）：
     ```json
     {
       "bundle": {
         "android": {
           "minSdkVersion": 24,
           "debugApplicationIdSuffix": ".debug"
         }
       }
     }
     ```
3. **`AndroidManifest.xml` 3 项最小权限精确 XML 片段与重跑 `init` 复现步骤**：
   - 由于 `src-tauri/gen/android/` 被 `.gitignore` 忽略，每次在干净工作树重跑 `.\node_modules\.bin\tauri.cmd android init --ci --skip-targets-install` 后，必须对 `src-tauri/gen/android/app/src/main/AndroidManifest.xml` 在 `<manifest ...>` 根节点下（`<application` 之前）核验/补齐以下**精确 3 条权限**（严禁追加未实现的 `MANAGE_EXTERNAL_STORAGE` 等高危权限）：
     ```xml
     <uses-permission android:name="android.permission.INTERNET" />
     <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
     <uses-permission android:name="android.permission.CHANGE_WIFI_MULTICAST_STATE" />
     ```
   - 复现核验命令：
     ```powershell
     Select-String -Path 'E:\Projects\TKtermial\src-tauri\gen\android\app\src\main\AndroidManifest.xml' -Pattern 'uses-permission'
     ```

### 3.2 `R-A2`：`rustls-platform-verifier` Android Kotlin/JNI 初始化策略（已裁定）

- **已定决策**：**本轮不编写未经真机验证的 Kotlin/JNI `rustls-platform-verifier` 胶水代码**，保持 `Cargo.lock` 精确 `722` `[[package]]` 零漂移，并在产物报告中将 Android HTTPS 云同步（WebDAV / S3 / GitHub Gist）诚实标注为 **`BLOCKED（待真机阶段接入 `rustls-platform-verifier-android` Maven 组件与 `MainActivity` JNI `init_with_env` 后实测）`**。
- **依据**：本机无真机无法验证 JNI `ClassLoader` 与系统信任锚证书链校验，盲写仅编译态胶水既可能破坏 `Cargo.lock == 722`，又会制造虚假“HTTPS 已就绪”信号；本轮 Debug APK 聚焦真机首轮冒烟（冷启动、WebView、xterm.js 中文 IME/软键盘、SSH/SFTP 直连）。

---

## 4. 任务拆分（2 个 Task，严格不碰 `ui/`）

### Task A1：`core/` 告警清零 + `src-tauri/` 6 处 `#[cfg(desktop)]` 解阻 + 桌面全量零回归

**文件归属**：
- 核心目标 6 文件：
  1. `core/src/sync/crypto.rs`
  2. `core/src/sync/replicas.rs`
  3. `src-tauri/Cargo.toml`
  4. `src-tauri/src/tray.rs`
  5. `src-tauri/src/lib.rs`
  6. `src-tauri/src/commands.rs`
- 允许边界：仅当 `RUSTFLAGS="-D warnings"` 检查 `aarch64-linux-android` 暴露 `src-tauri/src/` 其他文件的纯 `unused_imports` / `dead_code` 告警时，允许对其做**零业务逻辑变更**的 `#[cfg(...)]` 收口；**严禁触达 `ui/` 任何文件，严禁修改 `Cargo.lock`**。

**精确改造清单**：

1. **`core/src/sync/crypto.rs`（L24）与 `core/src/sync/replicas.rs`（L21）**：
   - 拆分跨平台导入与 `#[cfg(windows)]` DPAPI 导入（两处调用点及单测均已 `#[cfg(windows)]`）：
     ```rust
     // core/src/sync/crypto.rs
     use crate::credentials::constant_time_eq;
     #[cfg(windows)]
     use crate::credentials::{dpapi_protect_with_entropy, dpapi_unprotect_with_entropy};

     // core/src/sync/replicas.rs
     use crate::credentials::write_atomic;
     #[cfg(windows)]
     use crate::credentials::{dpapi_protect_with_entropy, dpapi_unprotect_with_entropy};
     ```

2. **`src-tauri/Cargo.toml`**：
   - 将 `[dependencies]` 中 `tauri = { version = "2.12.7", features = ["tray-icon"] }` 改为 `tauri = { version = "2.12.7", features = [] }`；
   - 在已有的 `[target.'cfg(not(any(target_os = "android", target_os = "ios")))'.dependencies]` 中追加：
     ```toml
     tauri = { version = "2.12.7", features = ["tray-icon"] }
     ```
   - 核验 `Cargo.lock` 保持精确 `722` `[[package]]` 且 `git diff Cargo.lock` 为空。

3. **`src-tauri/src/tray.rs`（解阻 4 处编译错误 + 零告警）**：
   - 全平台保留 `use tauri::{AppHandle, Runtime};`；将 `Manager`、`menu::{Menu, MenuItem}`、`tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent}` 移入 `#[cfg(desktop)]`。
   - 全平台保留纯决策核心与单测：`TRAY_ID`、`MENU_*`、`TrayAction`、`tray_action`、`lock_menu_enabled`。
   - `#[cfg(desktop)]` 仅桌面编译：`TRAY_TOOLTIP`、`TrayLockItem`、`exit_from_tray`、`remove_tray`、`build_tray`。
   - `sync_tray`：桌面端保留原实现；`#[cfg(not(desktop))]` 返回 `Err(String::from("unsupported-platform"))`。
   - `sync_tray_lock_item` 与 `show_main_window`：桌面端保留原实现（含 `main.unminimize()`）；`#[cfg(not(desktop))]` 为无副作用 no-op（`let _ = ...;`）。

4. **`src-tauri/src/lib.rs`**：
   - 仅修改 L66：为 `app.manage(tray::TrayLockItem::default());` 增加 `#[cfg(desktop)]`。
   - **`tauri::generate_handler![...]`（L94–L299）严禁做任何增删改**，确保 IPC 注册总数恒为 `169`。

5. **`src-tauri/src/commands.rs`（解阻 2 处编译错误 + 严守源码静态审计与 IPC 参数契约）**：
   - **源码静态审计硬防线**：
     - `commands.rs:19529` 匹配精确子串 `#[tauri::command]\npub async fn sftp_popout_open(`，并断言其后 600 字符内含 `AppState>` 与 `ensure_unlocked()`；
     - `commands.rs:19594` 匹配首个 `pub async fn sftp_popout_open(`，并断言其后 3500 字符内含精确 8 空格缩进的 `"if state.is_app_locked() {\n        let _ = window.set_title(APP_LOCK_STATIC_POPOUT_TITLE);"`。
   - **精确实现**：
     - `#[cfg(desktop)]` 置于 `#[tauri::command]` **上方**（严禁插在 `#[tauri::command]` 与 `pub async fn` 之间），桌面实现排在**前面**且缩进零改动；
     - 紧随其后追加 `#[cfg(not(desktop))]` 命令桩，**严格保留原参数名**（避免破坏 Tauri IPC JSON camelCase 映射）并先执行 `ensure_unlocked()`：
       ```rust
       #[cfg(not(desktop))]
       #[tauri::command]
       pub async fn sftp_popout_open(
           app: AppHandle,
           slot: State<'_, SftpPopoutSlot>,
           state: State<'_, AppState>,
           session_id: u64,
           host_id: Option<String>,
           label: String,
       ) -> Result<(), String> {
           state
               .ensure_unlocked()
               .map_err(|_| String::from("app_locked"))?;
           let _ = (app, slot, session_id, host_id, label);
           Err(String::from("unsupported-platform"))
       }
       ```
     - `tray_set_enabled`（L16794）签名与调用链不变，非桌面端经 `crate::tray::sync_tray` 返回 `Err("unsupported-platform".into())`。
     - 清理 Android 侧连带告警：L51 拆分 `#[cfg(desktop)] use tauri::{WebviewUrl, WebviewWindowBuilder};`；`perform_app_lock_from_tray`（L16872）与仅桌面使用的 `SFTP_POPOUT_HOST_ID_MAX_CHARS`、`SFTP_POPOUT_WIDTH..MIN_HEIGHT`、`wait_for_popout_release` 加 `#[cfg(desktop)]`；被 `popout_tests` 覆盖的 `SFTP_POPOUT_LABEL_MAX_CHARS`、`SFTP_POPOUT_RELEASE_*`、`sftp_popout_label`、`sftp_popout_initialization_script`、`wait_until_popout_released` 加 `#[cfg(any(desktop, test))]`；`SFTP_POPOUT_WINDOW_LABEL` 与 `sftp_popout_title` 保留全平台。

**Task A1 机验门禁命令（全部实跑录证）**：
```powershell
# 1) Android 交叉编译机验零警告（core + src-tauri --lib），须均 EXIT=0
$env:CARGO_TARGET_DIR = 'F:/tk-android-target'
$env:RUSTFLAGS = '-D warnings'
cargo check -p core --target aarch64-linux-android --offline
cargo check -p tktermial --lib --target aarch64-linux-android --offline
Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue

# 2) Cargo.lock 零漂移校验（精确 722 包且 git diff 为空）
(Select-String -Path 'E:\Projects\TKtermial\Cargo.lock' -Pattern '^\[\[package\]\]$').Count
git diff -- Cargo.lock

# 3) Windows 桌面全量测试与 clippy（使用桌面独立缓存目录，零回归）
$env:CARGO_TARGET_DIR = 'D:/dev-env/tmp/tk-dev-target'
cargo test --workspace --offline
cargo clippy --workspace --all-targets --offline -- -D warnings
```
- **通过标准**：
  - 两条 `RUSTFLAGS="-D warnings"` Android `cargo check` 均 `EXIT=0`；
  - `Cargo.lock` 恒为 `722` 且 `git diff -- Cargo.lock` 为空；
  - Windows `cargo test --workspace --offline`（含 `static_handler_classification_covers_all_169_commands` `10 / 159 / 169` 与 `static_source_audit_for_gates_upgrades_and_emit_suppression`）与 `clippy -D warnings` 全部 `EXIT=0`。

---

### Task A2：`tauri android init` + 最小权限 + `aarch64` Debug APK 构建与产物实证

**前置门控（必须同时满足）**：
- Task A1 全部门禁绿灯；
- Track B Task B1+B2 完成并产出绿灯 `ui/dist`（此后阶段 2 可与 Track B Task B3 Windows Release/NSIS 完全并行）。

**文件归属（严格仅限 Android 配置与忽略规则，绝不修改 `ui/` 源码）**：
1. `src-tauri/.gitignore`（追加 `/gen/android/`）
2. `src-tauri/tauri.android.conf.json`（新增 §3.1 锁定的显式 Android 覆盖锚点）
3. `src-tauri/gen/android/app/src/main/AndroidManifest.xml`（本地生成后按 §3.1 补齐精确 3 条权限，不入 Git）

**执行步骤**：

1. **启动干净会话并记录隔离基线**：
   - 运行 §2.3「Task A2 专用」脚本（清空 `CC_aarch64_linux_android` / `AR_aarch64_linux_android` / `CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER` / `RUSTFLAGS`，配置 `JAVA_HOME` 置顶、`ANDROID_HOME`、`NDK_HOME`、`CARGO_TARGET_DIR=F:/tk-android-target`、`GRADLE_USER_HOME=F:\tk-gradle-home`、`GRADLE_OPTS=-Dorg.gradle.daemon=false`，并生成仓外 `F:\tk-gradle-home\gradle.properties` 与 `F:\tk-android-nobuild.json`）。
   - 记录构建前隔离快照：
     ```powershell
     $buildStart = Get-Date
     $eFreeBeforeGB = [math]::Round((Get-PSDrive E).Free / 1GB, 3)
     $userGradleBefore = (Get-ChildItem 'C:\Users\橙先生\.gradle' -Recurse -ErrorAction SilentlyContinue | Measure-Object).Count
     ```

2. **落地 `R-A1` 忽略规则与覆盖锚点，并初始化 Android 工程**：
   - 在 `src-tauri/.gitignore` 追加 `/gen/android/`，创建 `src-tauri/tauri.android.conf.json`；
   - 执行初始化（跳过多余 Rust target 安装）：
     ```powershell
     .\node_modules\.bin\tauri.cmd android init --ci --skip-targets-install
     ```
   - 核验 `git check-ignore -v src-tauri/gen/android` 命中 `src-tauri/.gitignore` 的 `/gen/android/` 规则。

3. **按 §3.1 补齐最小 `AndroidManifest.xml` 权限**：
   - 在 `src-tauri/gen/android/app/src/main/AndroidManifest.xml` 确认/补齐精确 3 条 `<uses-permission>`（`INTERNET`、`ACCESS_NETWORK_STATE`、`CHANGE_WIFI_MULTICAST_STATE`）。

4. **构建可安装 `aarch64` Debug APK（只读复用已绿灯 `ui/dist`）**：
   ```powershell
   .\node_modules\.bin\tauri.cmd android build --debug --apk --target aarch64 -c F:\tk-android-nobuild.json -- --no-daemon
   ```
   - 注：若 `tauri android build` 不透传 `-- --no-daemon` 给 Gradle，因 `F:\tk-gradle-home\gradle.properties` 与 `GRADLE_OPTS` 已双保险禁用 daemon，可改用不带 `-- --no-daemon` 的同一命令并记录日志中无 Gradle daemon 驻留。

5. **APK 定位、结构与签名实证 + 并发隔离核验（全命令实测录证）**：
   ```powershell
   # 1) 列出全部 *debug*.apk，按 LastWriteTime 降序取最新，强制断言晚于本次构建启动时间
   $apks = Get-ChildItem 'E:\Projects\TKtermial\src-tauri\gen\android\app\build\outputs\apk' -Recurse -Filter '*debug*.apk' |
     Sort-Object LastWriteTime -Descending
   $apks | Select-Object FullName, Length, LastWriteTime
   $apk = ($apks | Where-Object { $_.LastWriteTime -gt $buildStart } | Select-Object -First 1).FullName
   if (-not $apk) { throw "未找到晚于 $buildStart 的新建 Debug APK 产物" }

   # 2) 体积、SHA-256、manifest/权限/ABI/核心文件与 apksigner 验签
   Get-Item $apk | Select-Object FullName, Length, LastWriteTime
   Get-FileHash $apk -Algorithm SHA256
   & 'E:\Android\SDK\build-tools\35.0.1\aapt2.exe' dump badging $apk | Select-String -Pattern '^(package:|sdkVersion:|targetSdkVersion:|native-code:|application-label:)'
   & 'E:\Android\SDK\build-tools\35.0.1\aapt2.exe' dump permissions $apk
   & 'E:\Android\SDK\cmdline-tools\latest\bin\apkanalyzer.bat' apk summary $apk
   & 'E:\Android\SDK\cmdline-tools\latest\bin\apkanalyzer.bat' files list $apk | Select-String -Pattern '(classes.*\.dex|libtktermial_lib\.so|AndroidManifest\.xml|assets/index\.html)'
   & 'E:\Android\SDK\build-tools\35.0.1\apksigner.bat' verify --print-certs $apk

   # 3) 缓存隔离与 Git 洁净度核验
   $so = Get-Item 'F:\tk-android-target\aarch64-linux-android\debug\libtktermial_lib.so'
   if ($so.LastWriteTime -le $buildStart) { throw "libtktermial_lib.so 非本次构建产出" }
   $so | Select-Object FullName, Length, LastWriteTime
   $userGradleAfter = (Get-ChildItem 'C:\Users\橙先生\.gradle' -Recurse -ErrorAction SilentlyContinue | Measure-Object).Count
   $eFreeAfterGB = [math]::Round((Get-PSDrive E).Free / 1GB, 3)
   Write-Output "userGradleCount: before=$userGradleBefore after=$userGradleAfter"
   Write-Output "E_FreeGB: before=$eFreeBeforeGB after=$eFreeAfterGB"
   git check-ignore -v src-tauri/gen/android
   git status --short
   ```
   - **实证通过标准（全部录真值）**：
     - [ ] 新建 APK 路径、`LastWriteTime > $buildStart`、体积（bytes / MB）、SHA-256；
     - [ ] `package` 名 `com.tktermial.app.debug`、`sdkVersion: 24`、`native-code` 含 `arm64-v8a`；
     - [ ] APK 内含 `classes.dex`、`lib/arm64-v8a/libtktermial_lib.so`（记录大小）、`assets/index.html`、`AndroidManifest.xml`；
     - [ ] `aapt2 dump permissions` 精确含 `INTERNET`、`ACCESS_NETWORK_STATE`、`CHANGE_WIFI_MULTICAST_STATE`；
     - [ ] `apksigner.bat verify --print-certs $apk` 返回 `EXIT=0` 并输出 Debug 证书指纹；
     - [ ] `F:\tk-android-target\aarch64-linux-android\debug\libtktermial_lib.so` 为本次产出、`C:\Users\橙先生\.gradle` 零新增（`after == before`）、`E:` 剩余空间未发生异常下降；
     - [ ] `git check-ignore -v src-tauri/gen/android` 命中忽略规则，`git status --short` 零 `gen/android` 文件且零 `ui/` 文件变更。

6. **用户真机一键验收指引（待用户连接真实 Android 设备执行）**：
   ```powershell
   & 'E:\Android\SDK\platform-tools\adb.exe' devices -l
   & 'E:\Android\SDK\platform-tools\adb.exe' install -r "<实际 APK 路径>"
   & 'E:\Android\SDK\platform-tools\adb.exe' logcat -s RustStdoutStderr:I Tauri:I chromium:W
   ```
   - 真机冒烟核验项（连上手机后逐条实测）：
     1. 冷启动与首屏渲染无崩溃；
     2. 在 `adb logcat`（`chromium:W` / `Tauri:I`）确认 Android WebView 对 `http://ipc.localhost` 与本地资源加载**零 CSP 拦截报错**（无 `Refused to connect` / `Content Security Policy`）；
     3. 主口令模式创建/解锁 Vault、直连 SSH、xterm.js 渲染与中文 IME / 软键盘 / 退格 / 滚动实测；
     4. 触发桌面专属命令（如托盘/弹出窗入口）不崩溃并收到预期错误。

---

## 5. Foundation / Data-Operation 自检

### 5.1 Windows 既有基线零回归自检（`PASS`）

| 检查项 | 本轮影响 | 自检结论 |
|---|---|---|
| 持久化文件与 Schema（`bookmarks.json`、`groups.json`、`quick_commands.json`、`vault.json`、`known_hosts.json`、`app_lock.json`、`settings.json`、`transfer_history.json`、`command_history.json`、`local_sync_index.json`、`sync_replicas.json`、`lan_peers.json`、`highlight_rules.json`、`session_restore`） | **无任何修改** | `PASS`（零 schema 变更、零字段/路径变更） |
| 加密材料、KDF、DPAPI 域熵与脱敏契约 | **无任何修改**（`crypto.rs` 与 `replicas.rs` 仅拆分 `#[cfg(windows)]` 导入，Windows 编译产物等价） | `PASS`（零密钥/域熵/密文格式改动） |
| 同步协议（`.tkman` / `.tksnap` / WebDAV / S3 / Gist / LAN 配对与 TCP 同步） | **无任何修改** | `PASS`（线格式与状态机 100% 不变） |
| `app_lock` 门禁与破坏性恢复路径 | **无任何修改**（`10 / 159 / 169` 恒定；`sftp_popout_open` 非桌面桩保留参数名且先 `ensure_unlocked()`） | `PASS`（fail-closed 零绕过） |
| Rust / JS 依赖锁（`Cargo.lock` / `package.json`） | `Cargo.lock` 保持精确 `722` `[[package]]` 且 `git diff` 为空；`package.json` 零改动 | `PASS`（依赖图零漂移） |

### 5.2 Android 目标平台运行期与数据操作缺口（⚠️ `BLOCKED` — 诚实登记全部 7 项未实现操作）

以下 7 项为 Android 目标平台预期但本轮**明确未实现 / 未经真机验证**的数据与运行时能力，绝不在本轮报告中宣称为 `PASS`：

| # | Android 预期操作 / 数据边界 | 当前真实状态 | 缺失原因与后续接续点 |
|---|---|---|---|
| 1 | **Android Keystore 机器密钥保护**（机器模式 Vault、`LocalKeyProtector`、`ReplicaCredentialProtector`） | ⚠️ **`BLOCKED`** | 仅有 Windows DPAPI 与非 Windows `Unavailable*Protector`（fail-closed）；真机冒烟需使用主口令模式 Vault，Phase 5 再实现 Keystore 后端 |
| 2 | **HTTPS `rustls-platform-verifier` Android Kotlin/JNI 初始化**（WebDAV / S3 / GitHub Gist 云同步） | ⚠️ **`BLOCKED`** | 依裁定 `R-A2` 本轮未接 Kotlin Maven 组件与 JNI `init_with_env`，Android 运行期 HTTPS 握手会因无信任根校验器失败；留真机验证阶段接入并实测 |
| 3 | **SAF `content://` 持久化 URI 与文件通道**（本地浏览、SFTP 上传下载、导入导出、会话日志选路径） | ⚠️ **`BLOCKED`** | 现有 `file_picker.rs` / `local_fs.rs` 为 Win32 路径模型，非 Windows 退化为 `UnavailableFilePicker`；待 Phase 5 实现 SAF 桥接 |
| 4 | **Android SEC-1 原生目标确认弹窗** | ⚠️ **`BLOCKED`** | 现有 `native_confirm.rs` 仅实现 Windows `MessageBoxW`，非 Windows 严格 fail-closed 拒绝需确认的高危目标变更 |
| 5 | **局域网 `WifiManager.MulticastLock` + 前台服务 / WorkManager / Doze 保活** | ⚠️ **`BLOCKED`** | 本轮仅在 `AndroidManifest.xml` 预留 `CHANGE_WIFI_MULTICAST_STATE` 权限，尚未编写 Kotlin `MulticastLock` 获取逻辑与前台服务/后台调度，息屏/切后台连接与组播发现均未验证 |
| 6 | **Android `allowBackup` / 卸载与重装数据保留策略** | ⚠️ **`BLOCKED`** | 尚未针对 `app_data_dir` 内加密库/锁屏配置/副本索引审计 `android:allowBackup="false"` 与 `dataExtractionRules` 隐私边界，Phase 5 发布前必须显式收口 |
| 7 | **`R-A1` 生成工程忽略下的 `AndroidManifest.xml` 权限复现保障** | ⚠️ **`BLOCKED`（手工文档复现）** | 依裁定 `R-A1`，`src-tauri/gen/android/` 不入 Git，重跑 `tauri android init` 后需按 §3.1 手工补齐 3 条权限；待真机拍板 Go 进入 Phase 5 后再纳入受控源码自动追踪 |

---

## 6. 关键风险

1. **Gradle 首次依赖拉取与中文用户目录隔离风险**：实测 `C:\Users\橙先生\.gradle` 目录已存在（含 `wrapper/`、`daemon/` 等，但无 `caches/`），因此必须强制设定 `GRADLE_USER_HOME=F:\tk-gradle-home` + `org.gradle.daemon=false` 以避免向中文路径写入缓存与守护进程锁；由于外置 `F:\tk-gradle-home` 初始为空，Task A2 首次执行 `tauri android build` **需要联网**拉取 Gradle distribution、AGP、Kotlin 与 AndroidX 依赖——若直连 `services.gradle.org` / `dl.google.com` 受限，需在会话中配置代理或镜像，否则 Task A2 须诚实报告 `BLOCKED`，绝不跳过实证。
2. **Gradle 透传参数兼容性风险**：`tauri android build ... -- --no-daemon` 依赖 `@tauri-apps/cli` 参数透传，本计划已额外通过 `F:\tk-gradle-home\gradle.properties` 与 `$env:GRADLE_OPTS='-Dorg.gradle.daemon=false'` 双保险禁 daemon，并实测核验 `C:\Users\橙先生\.gradle` 零新增。
3. **Android 真机运行期已知限制（非本轮修复项）**：Debug APK 装机后，受 §5.2 7 项缺口制约，HTTPS 云同步、机器模式 Vault、SAF 文件选择、SEC-1 原生确认与局域网组播均处于预期不可用/fail-closed 态；真机首轮冒烟聚焦应用启动、CSP/`http://ipc.localhost` 连通、xterm.js 中文 IME/软键盘与主口令 Vault 下的 SSH/SFTP 基础链路。
