# M3 B3（2FA / TOTP）验收报告

- 日期：2026-12-22
- 依据计划：[2026-12-22-m3-b3-totp.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-m3-b3-totp.md)（Task 5：`TOTP-W1..TOTP-W8` + 固定门禁）
- 报告模板：[acceptance-template.md](file:///e:/Projects/TKtermial/docs/ops/acceptance-template.md)
- 执行方式：9 项自动化固定门禁 + 隔离真机可执行文件（`com.tktermial.app.accepttotp`，标题 `TKTERMINAL-ACCEPT-TOTP`）+ WebView2 CDP（端口 `9231`）+ 本地合成 `paramiko` 回环 2FA SSH 服务器（内存 Ed25519 主机密钥、公开 RFC 6238 测试种子与合成口令）
- 临时产物目录：`D:\dev-env\tmp\tk-accept-totp-20261222\`（不含任何真实秘密/主机名/用户名；未写入仓库）

## 结论

**BLOCKED**（整体不得宣称包含外部实网的 M3 B3 终局 `PASS`）

- **全部 9 项固定验证门禁均一次通过（退出码均为 `0`，`Cargo.lock` 零新增第三方 `[[package]]`）。**
- **隔离真机回环 2FA SSH 验收 `TOTP-W1..TOTP-W8` 共 8/8 `PASS`，未发现任何产品缺陷。**
- 外部真实 OpenSSH `pam_google_authenticator` 主机实网项 **`TOTP-EXT`** 因当前环境无可达外部 OpenSSH 2FA 主机，按验收纪律如实标注 **`BLOCKED`** 并附完整复查步骤。

## 范围与环境

- Git `HEAD`：`f710491`（工作区含 M3 B3 未提交改动；本轮 Task 5 未修改任何生产源码 `core/`、`src-tauri/`、`ui/`，未执行 `git commit`/`push`/`stash`/`checkout`）
- 平台：Windows（PowerShell 5.1；`CARGO_TARGET_DIR=D:/dev-env/tmp/tk-dev-target`）
- 隔离构建：`npx --prefix ui tauri build --debug --no-bundle --config D:\dev-env\tmp\tk-accept-totp-20261222\tauri-isolated.json`（`EXIT_TAURI_BUILD=0`，耗时 `44s`），产出 `D:\dev-env\tmp\tk-accept-totp-20261222\tktermial-accept-totp.exe`（`38,432,768` 字节）
- 隔离标识：`identifier = "com.tktermial.app.accepttotp"`，`productName = "TKTERMINAL-ACCEPT-TOTP"`，标题 `"TKTERMINAL-ACCEPT-TOTP"`，CDP 端口 `9231`
- 合成服务端：`D:\dev-env\tmp\tk-accept-totp-20261222\mock_ssh_2fa_server.py`（Python `3.14.7`、`paramiko 5.0.0`、临时回环端口、内存 Ed25519 主机密钥、合成口令 + RFC 6238 SHA-1 测试种子，按用户名路由 `totp_auto` / `totp_retry` / `totp_manual` / `totp_weak`；零秘密/URI/OTP 明文落日志）
- 真实用户实例保护：全程未触碰 `%APPDATA%\com.tktermial.app`、`%LOCALAPPDATA%\com.tktermial.app` 与用户运行进程 PID `32676`（`tktermial`）

## 固定验证门禁结果

| 门禁 | 命令 | 退出码 | 结果摘要 | 日志 |
|---|---|---|---|---|
| 1 | `cargo test -p core` | `0` | **293 passed; 0 failed; 12 ignored**（`lib`: 114，`credentials`: 66，`import_export`: 17，`quick_commands`: 28，`sftp`: 8/4ign，`sftp_dir`: 0/1ign，`ssh`: 16/7ign，`ssh_tunnels`: 6，`ssh_two_factor`: 18，`store`: 11，`totp`: 9，`doc-tests`: 0） | `gate-core-test.log` |
| 2 | `cargo test --manifest-path src-tauri/Cargo.toml --lib` | `0` | **307 passed; 0 failed; 1 ignored**（`59.87s`） | `gate-tauri-lib.log` |
| 3 | `cargo test -p tktermial --test connection_test --test session` | `0` | **13 passed; 0 failed; 0 ignored**（`connection_test`: 3，`session`: 10，`42.38s`） | `gate-tauri-integ.log` |
| 4 | `cargo clippy --workspace --all-targets -- -D warnings` | `0` | **0 warnings, 0 errors**（仅既有 `proc-macro-error2 v2.0.1` future-incompat 提示） | `gate-clippy.log` |
| 5 | `npm --prefix ui run build` | `0` | `tsc -b && vite build` 成功（`2.46s`） | `gate-ui-build.log` |
| 6 | `npm --prefix ui run lint` | `0` | **0 errors**, 12 warnings（既有提示，`1.3s`，234 files） | `gate-ui-lint.log` |
| 7 | `npm --prefix ui run test` | `0` | **118 test files / 2084 tests passed**（`77.41s`） | `gate-ui-test.log` |
| 8 | `git diff --check` | `0` | 空输出，零空白/换行问题 | `gate-git-diff-check.log` |
| 9 | `git diff -- Cargo.lock` | `0` | **零新增 `[[package]]`**，仅 `core` 依赖增 `data-encoding` 与 `ring` | `gate-cargo-lock.diff` |

## 隔离真机回环验收结果（`TOTP-W1..TOTP-W8` + `TOTP-EXT`）

> 注：本报告编号严格对齐本次验收任务书 `TOTP-W1..W8`（与计划表内早期排列顺序存在映射对应：全部 8 个场景均已覆盖并附证据）。

| 项目 | 状态 | 证据与摘要 |
|---|---|---|
| `TOTP-W1` v2→v3 升级备份、无回显录入、导出隔离 | **PASS** | 预置真实 Windows DPAPI v2 机器库 `vault.json`（`schema_version = 2`）及 `legacy_unconfirmed` 绑定。启动纯读验证惰性升级成立（无 `.bak-totp-*` 生成、仍为 v2）。通过真实 UI 打开凭证库新建共享凭证 `Shared-TOTP` 并填入 80-bit 弱密钥 `otpauth://totp/...` URI，点击「解析 URI」正确展示 `SHA1`、`TOTP 6位/30s`、`80 位`、签发方/账户及弱密钥警告（截图：`shots/w1-totp-editor.png`）。保存后磁盘生成单份 `vault.json.bak-totp-1797905844263`（解密确认 `schema_version == 2`），新 `vault.json` 解密确认 `schema_version == 3`，密文原始字节无秘密/URI 明文。`credentials_list` 不含 `secret`/`secretB32` 且 `has_totp = true`、`totp_weak_secret = true`。M2c `export_bookmarks_to_path` 导出 JSON 递归键扫描零 `totp`/`secret`/`otpauth` 字段且零秘密值。 |
| `TOTP-W2` 显式预览验证码 + 复制 + `legacy_unconfirmed` 警示 | **PASS** | 编辑预置 `legacy_unconfirmed` 主机 `Legacy-Unconfirmed-Host` 并展开两步验证（TOTP）：确认绝不回显 secret，显示「已配置 TOTP（留空保持不变）」及 **「目标绑定尚未确认，远端自动填充已禁用」**。显式点击「预览验证码」，UI 展示等宽 6 位验证码（截图：`shots/w2-totp-preview.png`，`剩余 5s / 30s`），与本机 Python RFC 6238 计算值完全一致；点击「复制验证码」（复用 `writeClipboardText`）成功切换为「已复制」；收起编辑区后 `[data-testid="totp-preview-code"]` 立即销毁清空。 |
| `TOTP-W3` 真实 2FA 自动填充登录成功 | **PASS** | 通过真实 UI 新建主机 `Auto2FA-Host`（`totp_auto`，160-bit 合成 RFC 6238 种子）并发起连接，完成首次主机指纹确认（`信任并连接`）。全程未弹 `TwoFactorPromptDialog`（`dialog_shown = false`），`session_id = 1` 成功建立 PTY 会话；mock SSH 服务端日志确认 `password_auth:totp_auto:ok` → `kbd_start:totp_auto:round1` → `kbd_resp:totp_auto:round1:count=1` → `kbd_verify:totp_auto:round1:ok` → `pty_ok` → `shell_ok`。 |
| `TOTP-W4` 自动 TOTP 失败回退手动 `TwoFactorPromptDialog` | **PASS** | 连接 `Retry2FA-Host`（`totp_retry`），mock server 故意在第 1 轮自动填充后返回第 2 轮 `InteractiveQuery`（不含触发负面守卫词的提示）。UI 正确弹出 `role="alertdialog"` 的 `TwoFactorPromptDialog`，展示「已保存的验证码验证未通过，请手动输入」警告、`echo: false` 掩码输入框（`type="password"`）及「使用已保存 TOTP」快捷按钮。双主题截图：`shots/w4-2fa-dialog-dark.png`、`shots/w4-2fa-dialog-light.png`。输入 Python 现算的正确 6 位验证码提交后，`session_id = 2` 成功建立 PTY 会话，mock 确认 `kbd_retry_reject_round1` → `kbd_verify:totp_retry:round2:ok` → `pty_ok` → `shell_ok`。 |
| `TOTP-W5` `connection_test` + C5 耦合 + 只读共享徽章 + D5 回归 | **PASS** | 1. 无 TOTP 且非自动分类挑战主机 `Manual2FA-Host` 执行「测试连接」，耗时 **`0.16s`**（未挂起）返回 `twoFactorRequired: true` 并显示「服务器要求两步验证（2FA），连接测试不弹出交互输入；可为该主机配置 TOTP 或直接发起连接」。<br>2. 切换 `authMode === 'existing'` 选中 `Shared-TOTP`：仅显示只读 `TOTP 6位/30s` + `弱密钥` 徽章及「共享凭证的两步验证设置请在凭证库中编辑」，无编辑器挂载（截图：`shots/w5-readonly-shared.png`）。<br>3. 编辑既有 `host-owned` 主机 `Auto2FA-Host` 勾选「清除 TOTP」：「测试连接」按钮立即 `disabled = true` 并显示 `testUnavailableTotp` 说明。<br>4. **D5 回归**：对 `Auto2FA-Host` 同时修改目标 `username` 并勾选「清除 TOTP」，点击「保存并确认目标」，向原生 Win32 `#32770` 确认框发送取消（`IDCANCEL`）后报错阻断；核对磁盘 `bookmarks.json` 中 `username` 未变，解密 `vault.json` 确认 `totp` 完好保留。 |
| `TOTP-W6` 关页签主动取消 pending 2FA | **PASS** | 连接 `Manual2FA-Host` 触发手动 `TwoFactorPromptDialog` 挂起后直接关闭当前连接页签（`aria-label="关闭会话"`）：对话框立即消失，mock SSH 服务端连接在 **`0.61s`** 内关闭释放（未悬挂 120s），`console_errors = 0`。 |
| `TOTP-W7` 窄窗 `1024×680` / 深浅主题 / 零泄露扫描 | **PASS** | Win32 `SetWindowPos` 缩至 `1024×680`（`innerWidth = 1008`）：`TwoFactorPromptDialog`（`docScrollWidth = 1008`, `dlgLeft = 274`, `dlgRight = 734`, `dlgOverflowX = false`，截图：`shots/w7-narrow-1024.png`）与 `TotpEditorSection` 展开态（`docScrollWidth = 1008`, `editorRight = 753`, `editorOverflowX = false`，截图：`shots/w7-editor-narrow-1024.png`）均零横向溢出、零裁切。全程 WebView2 `console_errors = []`、`exceptions = []`、`log_errors = []`。对全部 `*.log`/`*.json`（排除 `tauri-isolated.json`）扫描合成 secret、口令、`otpauth://totp/` 命中 **`0` 条**。 |
| `TOTP-W8` 清理与真实用户实例未触碰证明 | **PASS** | 仅停止隔离测试 PID，删除 `%APPDATA%\com.tktermial.app.accepttotp` 与 `%LOCALAPPDATA%\com.tktermial.app.accepttotp`（均确认不存在），无残留 `tktermial-accept-totp` 进程；真实 `%APPDATA%\com.tktermial.app` 三文件字节/时间/SHA-256 与基线 100% 一致，PID `32676` 存活未触碰。 |
| `TOTP-EXT` 外部真实 OpenSSH `pam_google_authenticator` 主机实网验证 | **BLOCKED** | 当前环境无可达外部真实 OpenSSH `pam_google_authenticator` 主机（及真人手机/硬件验证器操作），按验收纪律如实标注 **`BLOCKED`**。 |

## 复查步骤（`TOTP-EXT` 解除 `BLOCKED` 条件）

在具备启用 `pam_google_authenticator` 的真实 OpenSSH 服务端（`KbdInteractiveAuthentication yes`、`AuthenticationMethods publickey,keyboard-interactive` 或 `password,keyboard-interactive`）时：
1. 使用独立 `identifier` 启动隔离实例，导入测试账号与 `otpauth://` URI（勿将真实密钥写入仓库或日志）。
2. 验证真实 `pam_google_authenticator` 默认提示语 `"Verification code: "` 自动填充直连成功，以及故意输入错误时间偏移触发回退 `TwoFactorPromptDialog` 后用手机端当前验证码完成登录。
3. 验证 `connection_test` 在无 TOTP 时快速返回 `twoFactorRequired: true`（不挂起），以及挂起期关页签后服务端 `sshd` 日志立即记录会话断开。
4. 验收后删除测试主机/凭证与隔离数据目录，更新本报告结论与日志脱敏抽检记录。

## Foundation gate & 数据操作 gate 摘要

- **Foundation gate**：本轮涉及凭证库 schema v3、交互式认证回退与 UI 入口，全部固定门禁（`core` 293、`src-tauri` 307+13、`clippy` 0、`ui build/lint/test` 2084）与回环真机 `TOTP-W1..W8` 均通过；仅外部实网 `TOTP-EXT` 标注 `BLOCKED`。
- **数据操作 gate**：
  - 资产：`vault.json`（`VaultDocument.schema_version = 3`，外层 `MachineEnvelope.schema_version = 2` 不变）与原子备份 `vault.json.bak-totp-<unix_ms>`。
  - 操作矩阵与写路径：惰性升级（纯读不改盘，首次写前 fail-closed 创建 `.bak-totp-*`）→ 已验证（`TOTP-W1`）；无回显录入 / 解析 / 预览 / 清除 → 已验证（`TOTP-W1`/`TOTP-W2`）；改目标+改 TOTP 原生确认取消原子回滚 → 已验证（`TOTP-W5` D5 回归）；M2c 导出隔离零 `totp` 字段 → 已验证（`TOTP-W1`）。
  - 失败与兼容：未知版本 `0`/`>=4` fail closed 与 `v1`→`v3` `.bak-sec1-*` 由 `core` 单测覆盖（`credentials`: 66 passed）；`vault.json` 升为 v3 后旧版客户端不可直接读取，降级需恢复 `.bak-totp-*` 备份。

## 观察（非产品缺陷）

1. **OB-1（安全分类器负面守卫严格生效）**：首轮 `mock_ssh_2fa_server.py` 第 2 轮 `instructions` 临时写入 `"Previous verification code was rejected. Please enter a new code."`，其中 `"new"` 命中 `core/src/ssh/two_factor.rs` `WORD_GUARDS`，安全分类器严格将该槽降级为 `Unknown` 并隐藏「使用已保存 TOTP」快捷按钮。将模拟服务端文案修正为贴近真实 `pam_google_authenticator` 的 `"Verification code rejected."` 后正常展示该按钮。
2. **OB-2（测试脚本断言与滚动定位修正）**：首版 `accept_totp.py` 对 `export-check.json` 使用裸子串 `"totp"` 命中了测试用户名 `"totp_auto"`（实际零 `totp` JSON 键/字段），已改为递归键名检查 + 秘密值扫描；同时补充 `scrollIntoView` 使 `w2`/`w5`/`w7-editor` 截图完整聚焦目标分区。

## 已知边界与未覆盖项

1. **`russh` `Vec<String>` 边界**：`russh 0.65.2` 的 `authenticate_keyboard_interactive_respond` 固定接收 `Vec<String>` 且未暴露 `Zeroize`；内部组装/校验全程使用 `Zeroizing<String>`，仅在最后移交边界提取缓冲区。
2. **`ring::hmac::Key` 边界**：`ring 0.17` 内部 `hmac::Key` 未暴露 `Zeroize`，依赖短期栈帧作用域与输入 `Zeroizing<Vec<u8>>` 降低驻留窗口。
3. **功能范围边界**：M3 B3（M3a）不包含独立 TOTP 二维码导出、HOTP（`otpauth://hotp`）、恢复码/备用码管理与跨设备同步实现（同步字段冻结已完成文档回写）。
4. **外部实网边界（`TOTP-EXT`）**：未连接真实外部 OpenSSH `pam_google_authenticator` 主机，亦未进行真人物理键盘/IME/鼠标手势实测。

## 清理与真实用户目录未触碰证明

| 文件 / 进程 | 基线（执行前） | 终检（执行后） |
|---|---|---|
| `%APPDATA%\com.tktermial.app\bookmarks.json` | `9955` B, `2026-12-21T15:44:19.5528549Z`, SHA-256 `39014137D1E8188B8566A2C51C6C51B32D2A6068F58119AF3A9B7FDE8CCF6121` | 完全一致 |
| `%APPDATA%\com.tktermial.app\known_hosts` | `1625` B, `2026-12-21T03:12:30.1575021Z`, SHA-256 `6556EE3300DFA069E090AD3E56068F747F14764463093D3E94139E24850BB10C` | 完全一致 |
| `%APPDATA%\com.tktermial.app\vault.json` | `4375` B, `2026-12-21T15:44:15.8196345Z`, SHA-256 `99D0499D716D2FE07F9FBB789D8445CF81E17F9F368505323B52316AFA37C993` | 完全一致 |
| 用户进程 PID `32676` | `tktermial`, 启动于 `2026/12/21 01:15:26` | 存活未触碰 |
| 隔离目录 `%APPDATA%\com.tktermial.app.accepttotp` | 不存在 | 已删除（`ISO_APPDATA_EXISTS=False`） |
| 隔离目录 `%LOCALAPPDATA%\com.tktermial.app.accepttotp` | 不存在 | 已删除（`ISO_LOCAL_EXISTS=False`） |
| 隔离测试进程 `tktermial-accept-totp` | 不存在 | 无残留（`LEFTOVER_COUNT=0`） |

## 证据与截图清单

- 门禁日志：`D:\dev-env\tmp\tk-accept-totp-20261222\gate-{core-test,tauri-lib,tauri-integ,clippy,ui-build,ui-lint,ui-test,git-diff-check}.log` 与 `gate-cargo-lock.diff`
- 验收脚本与结果：`D:\dev-env\tmp\tk-accept-totp-20261222\{mock_ssh_2fa_server.py,accept_totp.py,tauri-isolated.json,build-isolated.log,accept_totp.log,results.json,export-check.json}`
- 截图：
  - `D:\dev-env\tmp\tk-accept-totp-20261222\shots\w1-totp-editor.png`（`77,904` B）
  - `D:\dev-env\tmp\tk-accept-totp-20261222\shots\w2-totp-preview.png`（`85,428` B）
  - `D:\dev-env\tmp\tk-accept-totp-20261222\shots\w4-2fa-dialog-dark.png`（`58,870` B）
  - `D:\dev-env\tmp\tk-accept-totp-20261222\shots\w4-2fa-dialog-light.png`（`61,530` B）
  - `D:\dev-env\tmp\tk-accept-totp-20261222\shots\w5-readonly-shared.png`（`107,656` B）
  - `D:\dev-env\tmp\tk-accept-totp-20261222\shots\w7-narrow-1024.png`（`51,688` B）
  - `D:\dev-env\tmp\tk-accept-totp-20261222\shots\w7-editor-narrow-1024.png`（`71,865` B）
  - `D:\dev-env\tmp\tk-accept-totp-20261222\shots\error-state.png`（`58,711` B，OB-1 历史佐证图：提示含 `"new"` 触发负面守卫正确隐藏快捷填充按钮，非最终用例截图）

> 覆盖口径补注：`publickey + partial_success`、`SshAuth::Key` 失败不弹 2FA、`Failure { partial_success: true }` 终止路径由 `core/tests/ssh_two_factor.rs`（18 passed）进程内回环覆盖；`twoFactorRequired` 精确 JSON 键名断言位于 `src-tauri/src/commands.rs` lib 单测（`gate-tauri-lib.log` 307 passed）。
