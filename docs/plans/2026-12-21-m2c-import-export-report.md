# M2c B2-B2 主机与分组导入导出（不含秘密）验收报告

- 日期：2026-12-21
- 依据计划：[2026-12-21-m2c-import-export.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-21-m2c-import-export.md)（Task 5：`IE-W1..W8` + 固定门禁）
- 报告模板：[acceptance-template.md](file:///E:/Projects/TKtermial/docs/ops/acceptance-template.md)
- 执行方式：自动化门禁 + 隔离真机可执行文件（`com.tktermial.app.acceptb2b2`，标题 `TKTERMINAL-ACCEPT-B2B2`）+ WebView2 CDP（端口 `9229`）+ Win32 API（`PrintWindow` / `EnumWindows` / `BM_CLICK` / `PostMessageW`）
- 临时产物目录：`D:\dev-env\tmp\tk-accept-b2b2-20261221\`（不含任何真实秘密/主机名/用户名；未写入仓库）

## 结论

**BLOCKED**（不得宣称整体 B2-B2 PASS）

- 全部固定门禁在终跑均通过（`src-tauri --lib` 首次并发运行出现 1 次既有临时目录竞争瞬态失败，单独复跑与全量复跑均为 `0 failed`，详见下文“门禁结果”与“缺陷/观察”）。
- 隔离真机验收 `IE-W1`、`IE-W2`、`IE-W3`、`IE-W4`、`IE-W6`、`IE-W7`、`IE-W8` 共 7 项 **PASS**。
- `IE-W5` 自动化可验证子项（原子备份生成、锁定态 `VaultOverlay` 三按钮可见、锁定态 `vault_list_backups` 与 `local_reveal_path` 返回 `Ok`、锁定态 `ImportPreviewDialog` `zIndex={52}` 叠加渲染、手工拷贝备份回滚重启恢复）均已通过，但**物理桌面资源管理器窗口是否切实抢占前台并高亮选中该备份文件**无法在当前非交互桌面环境下以机器断言替代肉眼确认，故按 `BLOCKED` 规则如实标注 **`BLOCKED`**。

## 范围与环境

- Git `HEAD`：`319b94a`（工作区含 M2c B2-B2 Task 1–4 与 SEC-1 未提交改动，本轮 Task 5 未修改任何生产源码、未执行 `git commit`/`push`/`stash`/`checkout`）
- 平台：Windows（PowerShell 5.1；`CARGO_TARGET_DIR=D:/dev-env/tmp/tk-dev-target`）
- 隔离构建：`npx tauri build --debug --no-bundle --config D:\dev-env\tmp\tk-accept-b2b2-20261221\tauri-isolated.json`（`EXIT_TAURI_BUILD=0`），产出 `D:\dev-env\tmp\tk-accept-b2b2-20261221\tktermial-accept-b2b2.exe`（`37,184,512` 字节）
- 隔离标识：`identifier = "com.tktermial.app.acceptb2b2"`，`productName = "TKTERMINAL-ACCEPT-B2B2"`，标题 `"TKTERMINAL-ACCEPT-B2B2"`
- 测试数据：全部为合成虚构主机（`*.example.test`）、合成口令与合成凭证名称，无任何真实主机/用户/秘密
- 真实用户实例保护：全程未触碰 `%APPDATA%\com.tktermial.app`、`%LOCALAPPDATA%\com.tktermial.app` 与用户运行进程 PID `32676`（`tktermial` / `com.tktermial.app-siw`）

## 固定验证门禁结果

| 门禁 | 命令 | 退出码 | 结果摘要 | 日志 |
|---|---|---|---|---|
| 1 | `cargo test -p core` | `0` | **248 passed; 0 failed; 12 ignored**（`lib`: 111，`credentials`: 57，`import_export`: 17，`quick_commands`: 28，`sftp`: 8/4ign，`sftp_dir`: 0/1ign，`ssh`: 16/7ign，`store`: 11，`doc-tests`: 0） | `gate-core-test.log` |
| 2a | `cargo test --manifest-path src-tauri/Cargo.toml --lib`（首跑） | `101` | 269 passed; **1 failed**; 1 ignored（`commands::connection_test_owner_tests::r3_unreferenced_owner_bookmark_rejected_before_secret_conversion`：`Io(Os { code: 3, kind: NotFound })`） | `gate-tauri-lib.log` |
| 2b | 单跑上述失败用例 | `0` | 1 passed; 0 failed; 270 filtered out（`0.00s`） | 终端输出 |
| 2c | `cargo test --manifest-path src-tauri/Cargo.toml --lib`（全量复跑） | `0` | **270 passed; 0 failed; 1 ignored**（`50.69s`） | `gate-tauri-lib-rerun.log` |
| 3 | `cargo clippy --workspace --all-targets -- -D warnings` | `0` | 无警告/无错误（仅 `proc-macro-error2 v2.0.1` future-incompat 提示） | `gate-clippy.log` |
| 4 | `npm --prefix ui run build` | `0` | `tsc -b && vite build` 成功（`2372 modules`，`1.01s`） | `gate-ui-build.log` |
| 5 | `npm --prefix ui run lint` | `0` | **0 errors**, 12 warnings（既有提示） | `gate-ui-lint.log` |
| 6 | `npm --prefix ui run test` | `0` | **110 test files / 2022 tests passed**（`73.22s`） | `gate-ui-test.log` |
| 7 | `git diff --check` | `0` | 无空白错误（仅 `docs/ops/foundation.md` CRLF 提示） | 终端输出 |
| 8 | `git diff -- Cargo.lock` | `0` | **零新增第三方依赖**（仅 `tktermial` 版本 `0.1.0` → `0.2.3`） | 终端输出 |

> 备注：`commands::connection_test_owner_tests::r3_unreferenced_owner_bookmark_rejected_before_secret_conversion`（`src-tauri/src/commands.rs:4605`）首跑出现 `NotFound` 属并发临时目录竞争（与 B2-B2 无关；本轮未改动生产/测试源码）。建议后续为测试夹具 `unlocked_state_with_bindings` 增加原子序号以消除并发冲突（见“缺陷/观察”）。

## 真机验收结果（`IE-W1..IE-W8`）

| 项目 | 状态 | 证据与摘要 |
|---|---|---|
| `IE-W1` 导出 + 零秘密扫描 + `<app_data_dir>` 拒写 | **PASS** | 种子化双层分组（2）、共享凭证主机（含 2 条隧道与 `last_connected_at`）、`Confirmed` `host-owned` 凭证主机。调用 `export_bookmarks_to_path` 产出 `export-w1.json`：`schema_version == 1`、`omittedCredentialNames == false`、共享凭证名称保留、`host-owned` 凭证 `credential_name == null`、隧道完整。全文扫描命中数 `0`（无秘密、无 `credential_id`、无 `host-owned` 凭证名、无 `last_connected_at`）。导出到 `<app_data_dir>\bookmarks.json` 与 `<app_data_dir>\nested\out.json` 均被拒绝并返回 `{"code":"unsafe_path"}`，且未创建 `nested\out.json`。证据：`results.json`、`export-w1.json`。 |
| `IE-W2` 空隔离实例真实 UI 导入 | **PASS** | 清空隔离目录后新建凭证库，仅种子共享凭证 `shared-ops-cred` 与同名 `host-owned` 凭证 `colliding-cred-name`。点击真实 UI `import-hosts-btn` → 经真实 Win32 `GetOpenFileNameW` 选择 `export-w2.json` → 真实 `ImportPreviewDialog` 预览 → 点击 `import-confirm-btn` 提交。结果：分组 2、主机与隧道恢复；共享凭证按名称命中；同名 `host-owned` 标为随主机阻断且 `credential_id == null`；未匹配共享凭证置 `null` 且不阻断。截图：`shots/w2-preview-dialog.png`、`shots/w2-commit-result.png`。 |
| `IE-W3` 冲突策略 `skip` / `overwrite` / `keep_both` | **PASS** | 在 `bookmarks.json` 预置 `last_connected_at = 1766133000` 并经真实 `import_bookmarks_preview` + `import_bookmarks_commit` 验证：`skip` 保持原记录不变；`overwrite` 更新名称，**保留**既有 `last_connected_at`（`1766133000`）且导入项未命中共享凭证时**保留**原共享凭证；`keep_both` 生成新 UUID（`f99ebc22-34f7-4608-b646-641fb2b71fb5`）。结果：`backupFile = "bookmarks.json.bak-import-1797870144238"`，证据：`results.json`。 |
| `IE-W4` SEC-1 真机耦合（目标不一致） | **PASS** | 修改隔离库 `bookmarks.json` 中 `host-owned` 绑定主机地址以制造 `target_mismatch`。记录 `vault.json` SHA-256（前：`5387260D4E51A78DD85BD735403D94E831E23A6543016E61C9CF73EE560B174A`）。打开真实 `ImportPreviewDialog`：默认策略为 **`skip`**（D-IE-3），普通 `overwrite` 选项 **`disabled == true`**；截图 `shots/w4-sec1-blocked.png`。显式选择 `overwrite_strip_credential` 提交后：主机 `credential_id == null`，`vault.json` SHA-256 **恒等**（后：`5387260D4E51A78DD85BD735403D94E831E23A6543016E61C9CF73EE560B174A`），`vault_diagnose_bindings` 仍可发现该孤儿 `host-owned` 凭证。 |
| `IE-W5` 原子备份 + 锁定态定位与恢复 | **BLOCKED** | **自动化已通过部分**：磁盘生成 3 份 `bookmarks.json.bak-import-<unix_ms>`（`1797870139437`、`1797870144238`、`1797870150163`）；锁定态重启后 `VaultOverlay` 正确展示次级动作行「导出主机 / 导入主机 / 定位备份」（截图 `shots/w5-vault-locked-toolbar.png`）；锁定态 `vault_list_backups` 正确返回上述备份；锁定态点击 `vault-import-hosts-btn` 可在 `VaultOverlay` 上层（`zIndex={52}`）打开 `ImportPreviewDialog`（截图 `shots/w5-locked-import-preview.png`）；锁定态 `local_reveal_path` 返回 `Ok`；将最早备份复制回 `bookmarks.json` 并重启解锁后可正常读取恢复状态（1 条主机）。**未自动化部分（BLOCKED 原因）**：当前非交互验证环境无法用机器断言确认 OS 资源管理器窗口在物理屏幕上切实获得焦点并高亮选中备份文件，需人工目视复查。 |
| `IE-W6` 真实 Win32 文件选择器 | **PASS** | 前台激活后经 `pick_export_file` / `pick_import_file` 实测原生 `#32770` 对话框（非 `MessageBoxW`）：<br>1. `pick_export_file({ suggestedName: "备份主机" })`：`owner == main_hwnd`，标题「导出主机配置」，文件名输入框实值为 **`备份主机.json`**（中文正常、默认 `.json`），取消返回 `Ok(None)`（`shots/w6-save-cjk.png`）。<br>2. 保存框输入无扩展名路径 `D:\dev-env\tmp\tk-accept-b2b2-20261221\picker-noext` 确认后返回 `...\picker-noext.json`（自动补 `.json`）。<br>3. `pick_import_file()`：`owner == main_hwnd`，标题「导入主机配置」，筛选 `JSON 文件 (*.json)`，取消返回 `Ok(None)`（`shots/w6-open-dialog.png`）。<br>4. 指向已存在 `export-w1.json` 触发系统原生「确认另存为」覆盖提示（`#32770`，`owner == save_dlg_hwnd`），截图 `shots/w6-overwrite-prompt.png`；点击 `否(&N)` 并取消保存框后返回 `Ok(None)`，无残留对话框。 |
| `IE-W7` WebView2 2000 条预览 / 主题 / 窄栏 / Esc 回焦 | **PASS** | 真实 UI 导入 2000 条主机（100 条隧道）：汇总显示 `匹配 2000 / 2000`；主体可滚（`scrollHeight = 20553`, `clientHeight = 423`, `scrolled = true`），顶栏/底栏位置固定（`headerFixed = true`, `footerFixed = true`）；搜索 `host-1999`（超出首批 `PAGE_SIZE = 200`）命中 `匹配 1 / 2000`（`rowCount = 1`）。深浅双主题渲染正常（`shots/w7-2000-dark.png`、`shots/w7-2000-light.png`）。窗口缩至 `1024×680`（`innerWidth = 1008`）零横向溢出（`docOverflow = false`, `dlgOverflow = false`, `bodyOverflowX = false`，`shots/w7-narrow-1024.png`）。按 `Escape` 关闭对话框后 `dialogOpen = false`，焦点归还触发按钮（`activeTestId = "import-hosts-btn"`）。WebView2 控制台 `console_errors = []`、`exceptions = []`、`log_errors = []`。 |
| `IE-W8` 清理与真实用户实例未触碰证明 | **PASS** | 无残留 `tktermial-accept-b2b2` 进程；已删除 `%APPDATA%\com.tktermial.app.acceptb2b2` 与 `%LOCALAPPDATA%\com.tktermial.app.acceptb2b2`。真实 `%APPDATA%\com.tktermial.app` 三文件字节大小、UTC 修改时间与 SHA-256 与基线完全一致；PID `32676` 全程存活未受影响。 |

## Foundation gate 与数据操作 gate（核验说明）

- **Foundation gate**：按计划 §26 约束，本报告仅记录 Task 5 自动化与隔离真机实测证据；最终独立复审仍须由评审人原样附入 `project-lifecycle/references/foundation-gate-block.txt` 与 `project-lifecycle/references/data-operation-gate-block.txt` 并给出 A–E 结论。
- **资产与写路径摘要**：
  - 导出：`export_bookmarks_to_path` → `write_bytes_atomic` 写用户所选外部 `.json`；硬拒 `<app_data_dir>` 子路径、非 `.json`、ADS/保留名、链接/非普通文件。
  - 导入：`import_bookmarks_preview`（只读、流式 10 MiB 上限）→ `import_bookmarks_commit`（单锁 `transact_import`：`preview_token` 复核 → `.tmp + sync_all + rename` 写前备份 `bookmarks.json.bak-import-<unix_ms>[-<n>]` → 单次原子写盘 → 失败双集合回滚）。
  - 凭证库：`vault.json` **只读不写**（`IE-W4` 前后 SHA-256 恒等）。
  - 失败矩阵与恢复：锁定态可见「导出主机 / 导入主机 / 定位备份」；写盘失败双集合回滚且无 `.tmp` 残留（由 Task 1/2 覆盖）。

## 缺陷 / 观察

1. **OB-1（Test Flake，Minor，非 B2-B2 引入）**：`src-tauri/src/commands.rs:4605` `commands::connection_test_owner_tests::r3_unreferenced_owner_bookmark_rejected_before_secret_conversion` 在首次全量并行测试中报 `Io(Os { code: 3, kind: NotFound })`；单测复跑与全量复跑均通过（`EXIT=0`）。原因是测试夹具 `unlocked_state_with_bindings` 仅以 `{pid}-{nanos}` 命名临时目录，未使用原子序号防同纳秒碰撞。本轮按约束未改动源码。
2. **OB-2（测试工具注意，非产品缺陷）**：`IE-W6` 首次尝试用 `PIL.ImageGrab` 截取对话框时抓到了用户前台其它应用，已改用 Win32 `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)` 精确抓取目标对话框并立即删除误抓截图 `diag-save-cjk.png`。

## 待人工目视复查项（解除 `BLOCKED` 条件）

1. **`IE-W5` 资源管理器物理聚焦与高亮复查**：
   - 复查命令/步骤：启动已锁定凭证库的隔离实例（存在 `bookmarks.json.bak-import-*`），在 `VaultOverlay` 底部点击「定位备份」，人工目视确认 Windows 资源管理器窗口弹出并选中最新的 `bookmarks.json.bak-import-<unix_ms>` 文件。

## 未覆盖 / 已知限制（预期边界，非放行借口）

- 无应用内“一键恢复”按钮（仅通过「定位备份」打开目录并支持手工复制回 `bookmarks.json` 重启恢复）。
- 不含快捷命令导入导出。
- 不含凭证秘密/恢复码/同步密钥备份导出（零秘密契约）。
- SEC-2 / SEC-3 / D8 行为未变更。
- 物理点击 Win32 覆盖提示对话框 `是(Y)` 完成真实覆盖写入未在自动化中执行（`IE-W6` 已实测弹出「确认另存为」并点击 `否(&N)` 取消返回 `None`）。

## 清理与真实用户目录未触碰证明

基线（执行前）与终检（`IE-W8` 执行后）完全一致：

| 文件 / 进程 | 基线（执行前） | 终检（`IE-W8` 后） |
|---|---|---|
| `%APPDATA%\com.tktermial.app\bookmarks.json` | `9955` B, `2026/12/21 15:44:19`, SHA-256 `39014137D1E8188B8566A2C51C6C51B32D2A6068F58119AF3A9B7FDE8CCF6121` | 完全一致 |
| `%APPDATA%\com.tktermial.app\known_hosts` | `1625` B, `2026/12/21 3:12:30`, SHA-256 `6556EE3300DFA069E090AD3E56068F747F14764463093D3E94139E24850BB10C` | 完全一致 |
| `%APPDATA%\com.tktermial.app\vault.json` | `4375` B, `2026/12/21 15:44:15`, SHA-256 `99D0499D716D2FE07F9FBB789D8445CF81E17F9F368505323B52316AFA37C993` | 完全一致 |
| 用户进程 PID `32676` | `tktermial`, `com.tktermial.app-siw`, 启动于 `2026/12/21 1:15:26` | 完全一致 |
| 隔离目录 `%APPDATA%\com.tktermial.app.acceptb2b2` | 不存在 | 已删除 |
| 隔离目录 `%LOCALAPPDATA%\com.tktermial.app.acceptb2b2` | 不存在 | 已删除 |
| 隔离测试进程 `tktermial-accept-b2b2` | 不存在 | 无残留 |
