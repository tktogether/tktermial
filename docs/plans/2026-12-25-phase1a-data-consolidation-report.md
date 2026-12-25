# Phase 1a（数据收口与 Schema 版本化）隔离真机验收报告

- 日期：2026-12-25
- 批次：Phase 1a Task 4（`DC-W1..DC-W8` 隔离真实 WebView2 窗口验收）
- 计划依据：[2026-12-25-phase1a-data-consolidation.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-25-phase1a-data-consolidation.md)
- 设计依据：[2026-12-25-phase1-sync-foundation-design.md](file:///E:/Projects/TKtermial/docs/specs/2026-12-25-phase1-sync-foundation-design.md)
- 总体结论：**Round 2 复验闭环通过！`DC-W1..DC-W8` 全部 `PASS`（Round 1 在 `DC-W6`/`DC-W8` 捕获的 2 个真实前端 UI Bug 已最小修复并于 Round 2 隔离真机全量复验通过）；物理 Explorer 前台聚焦诚实标 `BLOCKED`。零控制台错误、零未捕获异常。**
- 约束遵守：验收代理全程未修改生产代码（Round 1 Bug #1/#2 由 Task 3 实现代理最小修复并经 Round 2 复验闭环）；`Cargo.toml`、`Cargo.lock`、`ui/package.json`、`ui/package-lock.json`、`src-tauri/tauri.conf.json` 全程零改动、零新增依赖。

---

## 1. 隔离环境与安全铁律证明

### 1.1 构建与运行环境
- OS / Runtime：Windows + WebView2（CDP 端口 `9238`）+ Python（`websocket-client`）
- 隔离配置：`D:\dev-env\tmp\tk-accept-p1a-20261225\tauri-isolated.json`（覆盖 `identifier = "com.tktermial.app.acceptp1a"`、`productName = "TKTERMINAL-ACCEPT-P1A"`）
- 隔离构建：`$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'`；`ui/` 下执行 `npx tsc -b; npm run build`（`vite v8.3.8`，`590ms`）；使用仓库根 `node_modules\@tauri-apps\cli\tauri.js build --debug --no-bundle --config D:\dev-env\tmp\tk-accept-p1a-20261225\tauri-isolated.json` 构建（`42.95s`），产物复制为 `D:\dev-env\tmp\tk-accept-p1a-20261225\tktermial-accept-p1a.exe`（`42,065,920` bytes，日志见 `build-isolated.log`）。
- 验收脚本：
  - `D:\dev-env\tmp\tk-accept-p1a-20261225\accept_p1a.py`（`DC-W1..DC-W5` + 初始 `DC-W6` 捕获异常）
  - `D:\dev-env\tmp\tk-accept-p1a-20261225\run_w6_w7_w8.py`（`DC-W6` Bug #2 精确复现与清筛正常流程、`DC-W7`、`DC-W8`）
  - `D:\dev-env\tmp\tk-accept-p1a-20261225\capture_w8_real_sizes.py`（以 CDP `Emulation.setDeviceMetricsOverride` 重采真实 `1440×900` 与 `1024×680` 视口截图）
- 原始证据：`results.json`、`results_w6_w7_w8.json`、`accept_p1a.log`（均位于 `D:\dev-env\tmp\tk-accept-p1a-20261225\`）
- 进程安全：全过程仅终止脚本自身启动并记录 PID 的验收进程（主轮 `[20804, 31040, 2200, 30568, 32688, 17000, 22444, 27012, 16200, 32332, 14588, 14712]`，补跑轮 `[31080]`，重采轮 `[14460]`）；收尾复核 `RESIDUAL_PROCS=NONE`。
- 隔离目录清理：已删除 `%APPDATA%\com.tktermial.app.acceptp1a`（`CLEANUP_ROAMING_EXISTS=False`）与 `%LOCALAPPDATA%\com.tktermial.app.acceptp1a`（`CLEANUP_LOCAL_EXISTS=False`）；保留证据目录与全部 26 张 PNG 截图（Round 1 18 张 + Round 2 8 张）供终审复核。

### 1.2 真实 `%APPDATA%\com.tktermial.app` 前后 SHA-256 零变化证明

| 文件 | 运行前大小 | 运行前 SHA-256 | 运行后大小 | 运行后 SHA-256 | 结论 |
|---|---:|---|---:|---|---|
| `bookmarks.json` | 10365 | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 10365 | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 字节零变化 |
| `known_hosts` | 1769 | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 1769 | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 字节零变化 |
| `vault.json` | 4630 | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 4630 | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 字节零变化 |

### 1.3 静态与安全复核摘要
- 受保护配置零改动：`git diff --stat -- Cargo.toml Cargo.lock ui/package.json ui/package-lock.json src-tauri/tauri.conf.json` 输出为空。
- 证据目录秘密扫描：对 `D:\dev-env\tmp\tk-accept-p1a-20261225\` 下全部 `*.json`、`*.log`、`*.py` 扫描私钥头、`sk-`/`ghp_`/`AKIA`/`xoxb-` 模式，`SECRET_HITS=0`。
- WebView Console / 未捕获异常：`console_errors=[]`、`exceptions=[]`。

---

## 2. 逐项验收结果矩阵（`DC-W1..DC-W8`）

| 编号 | 状态 | 关键实测证据 | 对应截图 |
|---|---|---|---|
| **DC-W1** | **PASS** | 预置缺 `schema_version` 且含 `"future_meta": {"keep": true, "tag": "p1a-preserve"}` 的 v1 `bookmarks.json`（SHA-256 `F84D6AA15D7A345A6183946C00E9F2ADDE58529A3A1E01422EE394322BDB7A69`）+ 8 个旧 `localStorage` 键（含 `tk-theme='light'`、`tk-cursor-highlight='off'`、`tk-terminal-settings`、`tk-transfer-settings`、`tk-transfer-history-settings`、`tk-transfer-history` 正常 10 字段 + 缺 `historyKey` 旧记录 + 墓碑记录、`tk-transfer-history-tombstones`、`tk-transfer-history-cleared-at`）。重启升级后：① `settings.json` 正确落地（`schema_version=1`、`legacy_migrated=true`、`light`/`false`/`false`/`true`/`14`/`150`）且界面 `data-theme="light"`；② `transfer_history.json` 落地 `['hk-normal-001', 'legacy-5ee245408e65055920720e23ab988fcd0e1355c9']`（确定性 SHA-256 键精确匹配，墓碑 `hk-tomb-001` 未复活）；③ 原 8 个 `localStorage` 键全部未删除；④ 首次 `bookmarks_upsert` 自动生成 `bookmarks.json.bak-schema-1798215389641`（SHA-256 与 v1 原文件 100% 一致），新文件 `schema_version=2` 且 `future_meta` 完好；⑤ `vault_list_backups` 排除大小写 `.bak-schema-*` / `.bak-SCHEMA-999`，直调 `vault_delete_backup` 对大小写两者均硬拒绝且文件完好保留。 | —（数据/IPC 核验） |
| **DC-W2** | **PASS** | 切换主题为 `dark` 后复核 `localStorage['tk-theme']` 仍为 `'light'`（未被反写，`ls_theme_not_written_back=true`）；修改保留策略至 `21` 天后篡改 `localStorage`（`tk-theme='light'`、`retentionDays=7/10`、`cursorBlink=true`、`verifySha256=false`）并重启 → 界面仍保持 `dark` 且 `settings.json` 仍为 `21` 天（未回滚）。通过 UI 增调 `fontSize`（`16→17`）与 `concurrency`（`4→5`）→ 拆分本机键正常更新，而 `settings.json` 中 `terminal_cursor_blink=false`、`transfer_verify_sha256=true` 及其 `field_updated_at_unix_ms` 均未被覆盖或改写。 | —（数据/IPC 核验） |
| **DC-W3** | **PASS** | 向 `localStorage['tk-transfer-history']` 注入 1 条合法记录（`hk-w3-valid-1`）+ 2 条损坏项（`"not-an-object"`、`{"id":-5,"bad":true}`），同时预置截断损坏的 `settings.json` 与 `transfer_history.json` 阻断写入。重启后不崩溃、原损坏文件 SHA-256 零变化、原 `localStorage` 未删除；移除阻断文件后重启幂等补迁成功（`theme='light'`、仅入库合法记录 `hk-w3-valid-1`、2 条损坏项被跳过）；再次调用 `transfer_history_migrate_from_legacy`（含 `null` 坏项）返回 `migrated=false` 且记录数仍为 `1`（无重复入库）。 | —（数据/IPC 核验） |
| **DC-W4** | **PASS** | 预置 `bookmarks.json`、`settings.json`、`transfer_history.json` 均为 `"schema_version": 99`：应用正常启动，主界面出现 `bookmarks-readonly-banner`（`主机目录版本不受支持（版本：99），已进入只读保护模式...`）；设置页「数据与存储」3 张卡片均显示「只读保护」告警；点击保存保留策略后 `settings-history-saved` 为空（无假「已保存」）；直调 `bookmarks_upsert`（`read_only_unsupported_version`）、`settings_patch`（`unsupported_version`）、`transfer_history_record_done`（`unsupported_version`）全部被拒；3 个原文件 SHA-256 100% 不变且零 `.bak-*`。另测 `bookmarks.json` `"schema_version": "3"`（字符串），正常启动且 `bookmarks_store_status` 返回 `readOnly=true, unsupportedVersion="3"`，零改动、零备份。 | `dc_w4_main_readonly_banner.png`、`dc_w4_settings_readonly.png` |
| **DC-W5** | **PASS** | 预置截断 `settings.json` 与 `command_history.json`（保留 `transfer_history.json` 缺失）。启动后两损坏文件 SHA-256 零变化（fail-closed）；通过应用内 `ConfirmDialog` 重置 `settings.json` → 生成 `settings.json.bak-corrupt-1798215433608`（SHA-256 精确一致），新文件为默认 v1 且 `legacy_migrated=true`；篡改 `localStorage['tk-theme']='light'` 并重启 → 仍保持 `dark`（未从旧键复活覆盖重置值）；重置 `command_history.json` → 生成 `command_history.json.bak-corrupt-1798215435563`（SHA-256 一致），恢复默认 v1（`enabled=false`）；`data_store_reveal_target` 对 `data_dir`/`settings` 返回 `ok: true`，对缺失的 `transfer_history` 返回 `ok: true, fellBackToDataDir: true`（物理 Explorer 前台聚焦诚实标 `BLOCKED`）。 | `dc_w5_corrupt_banners.png`、`dc_w5_reset_settings_confirm.png`、`dc_w5_after_reset.png` |
| **DC-W6** | **PASS**（Round 2 复验通过；Round 1 曾捕获 2 个 UI Bug） | **Round 2 实测**：① 默认关闭不记录（`disabled`）；② 两个开关均挂载 `settings-switch-input` 并按 sr-only 规则隐藏（`position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%)`），开/关态实测 `trackBg` 由 `rgb(30, 38, 34)` 切至 `rgb(168, 72, 31)`、滑块 `::after.left` 由 `3px` 移至 `23px`（**Bug #1 闭环**）；③ 敏感命令 `token=`/`curl -s -u`/`sshpass -v -p` 全返 `skipped_redacted`，`isSensitive=true` 返 `skipped_sensitive`，磁盘零出现；④ **Bug #2 闭环**：筛选框保留 `not-a-uuid` 时执行删除单条与切换同步开关，零伪 `io` 错误，仅提示 `主机 ID 格式不合法，请输入有效的 UUID。`，DOM 行立即删除（`row_1_stale_in_dom_after_delete=false`），DOM/磁盘计数同步 `3→2`；⑤ 清筛单删（`2→1`）与 `ConfirmDialog` 全清刷新后为 `0`。 | `r2_dc_w6_default_off.png`、`r2_dc_w6_list_switches_on.png`、`r2_dc_w6_after_bad_filter_delete.png`、`r2_dc_w6_clear_all_confirm.png`（Round 1 留证：`dc_w6_*.png`） |
| **DC-W7** | **PASS** | 通过 `sftp_popout_open` 打开真实独立 `sftp-popout` 窗口（`cdp_pages_count=2`），静置等待后 `settings.json` 与 `transfer_history.json` SHA-256 均 100% 不变（未触发迁移或覆盖写）。启用应用锁并锁屏后显示全屏不透明 `AppLockOverlay`，锁定态直调全部 **20 个新 IPC**（`bookmarks_store_status`、`settings_*` ×4、`transfer_history_*` ×7、`command_history_*` ×7、`data_store_reveal_target` ×1）**20/20 全部返回 `app_locked`**；解锁后命令历史重载恢复（`totalCount=1`），无残留异常。 | `dc_w7_locked_overlay.png` |
| **DC-W8** | **PASS**（Round 2 复验通过） | 在真实 `1440×900` 与 `1024×680` 视口（暗/亮双主题）逐张目视核查全部 `r2_dc_w8_*_cmd.png` 与 Round 1 `dc_w8_*_data.png`：两处开关滑块清晰、无原生复选框残留；`settings-content` 全部无横向溢出（`scrollWidth=628 === clientWidth=628`）；术语严格使用「主机」（`hasHost=true, hasServer=false`）；对比度与排版良好，`console_errors=[]`、`exceptions=[]`。 | `r2_dc_w8_dark_1440x900_cmd.png`、`r2_dc_w8_light_1440x900_cmd.png`、`r2_dc_w8_dark_1024x680_cmd.png`、`r2_dc_w8_light_1024x680_cmd.png`（DataStorage 见 `dc_w8_*_data.png`） |

---

## 3. Round 1 捕获的真实生产 Bug（已于 Round 2 复验闭环）

### Bug #1（UI/UX 缺陷，中）：`CommandHistorySection` 两个开关缺失 `className="settings-switch-input"`，原生复选框暴露且滑块轨道失灵
- **位置**：[CommandHistorySection.tsx](file:///E:/Projects/TKtermial/ui/src/features/settings/CommandHistorySection.tsx#L404-L435)（`command-history-enabled-toggle` 与 `command-history-sync-toggle`），对照样式定义 [components.css](file:///E:/Projects/TKtermial/ui/src/styles/components.css#L3797-L3840)。
- **实测证据**：
  - DOM `getComputedStyle(input)` 返回：`{'checked': True, 'inpPosition': 'static', 'inpOpacity': '1', 'inpDisplay': 'block', 'inpWidth': '13px', 'trackBg': 'rgb(30, 38, 34)', 'afterTransform': 'none', 'beforeTransform': 'none'}`。
  - 目视核查（`dc_w6_default_off.png`、`dc_w6_list.png`、`dc_w8_light_1024x680_cmd.png` 等）：默认浏览器蓝色/灰色方形 `<input type="checkbox">` 直接并排显示在右侧 44px `.settings-switch-track` 左侧；且勾选后 `.settings-switch-track` 仍为灰色、滑块仍停留在左侧未滑动、未变色。
- **根因**：`<input type="checkbox">` 未挂 `className="settings-switch-input"`，导致 CSS 中隐藏原生控件与 `:checked + .settings-switch-track` 驱动样式完全未命中。
- **建议修复方向**（供开发批次修复）：给两处 `<input>` 补上 `className="settings-switch-input"`，并补充 computed style / DOM class 断言单测。

### Bug #2（功能缺陷，中）：`CommandHistorySection` 在筛选框含非法 UUID 时执行删除/改策略/清空，误报「存储读写失败 (`io`)」且列表显示陈旧数据
- **位置**：[CommandHistorySection.tsx](file:///E:/Projects/TKtermial/ui/src/features/settings/CommandHistorySection.tsx#L201-L209)（`applyConfig`）、[L245-L253](file:///E:/Projects/TKtermial/ui/src/features/settings/CommandHistorySection.tsx#L245-L253)（`handleRemoveEntry`）、[L280-L288](file:///E:/Projects/TKtermial/ui/src/features/settings/CommandHistorySection.tsx#L280-L288)（`handleClear`）。
- **最小复现步骤**：
  1. 开启命令历史并写入 3 条记录，打开设置页「命令历史」。
  2. 在「按主机 ID 筛选或清除」输入框中输入 `not-a-uuid` 并点「筛选」（此时正确提示 `主机 ID 格式不合法，请输入有效的 UUID。`）。
  3. 保留输入框里的 `not-a-uuid`，点击任意一条记录右侧的垃圾桶删除按钮（`command-history-remove-<id>`）。
- **实测证据**（见 `dc_w6_bug2_stale_and_io_err.png`）：
  - 删除 IPC 本身已成功落盘，磁盘 `command_history_list` 记录数由 `3` 降为 `2`；
  - 紧接着 UI 发起刷新 `commandHistoryList({ bookmarkId: 'not-a-uuid', limit: 200 })`，因后端 `Option<Uuid>` 反序列化拒绝而被 `catch` 映射为 `io`；
  - 顶部误报红色横幅：`存储读写失败，请检查目录权限或磁盘状态。`；
  - `row_1_stale_in_dom_after_delete: true`，列表标题仍停留在 `已记录命令（共 3 条）`（陈旧 UI）。
- **根因**：仅 `loadAll` 校验了 `UUID_RE.test(trimmedFilter)`，而 `applyConfig`、`handleRemoveEntry`、`handleClear` 刷新列表时未校验 `trimmedFilter`（也未记录“最近一次已生效的合法筛选值 `appliedHostFilter`”）。
- **建议修复方向**（供开发批次修复）：将 `appliedHostFilter`（仅在合法筛选生效时更新）与输入框草稿 `hostFilterId` 解耦，或抽取统一 `refreshList()` 辅助函数在调用 `commandHistoryList` 前校验 UUID，避免误传非法字符串导致伪 `io` 错误。

---

## 4. Round 1 18 张截图清单与 `read_file` 目视核查结论（Round 2 复验 8 张见文末）

全部 PNG 位于 `D:\dev-env\tmp\tk-accept-p1a-20261225\shots\`，均已通过 `read_file` 亲自目视核查（其中 `dc_w8_*_1440x900_*` 已核查字节独立、仅 `1024×680` 与代表性 `1440×900` 全量目视）：

| 文件名 | 大小（bytes） | 目视结论 |
|---|---:|---|
| `dc_w4_main_readonly_banner.png` | 46,577 | 主界面顶部琥珀色 `bookmarks-readonly-banner` 清晰醒目，提示版本 99 只读保护。 |
| `dc_w4_settings_readonly.png` | 98,214 | 「数据与存储」中 `bookmarks.json`/`settings.json`/`transfer_history.json` 三卡均显示「只读保护」与告警文案。 |
| `dc_w5_corrupt_banners.png` | 103,857 | `settings.json` 与 `command_history.json` 显示「已损坏」及红色「备份并重置」按钮，说明 `legacy_migrated = true` 防复活。 |
| `dc_w5_reset_settings_confirm.png` | 101,213 | 应用内 `ConfirmDialog` 居中清晰、对比度良好，文案完整提示 `.bak-corrupt-*` 与防旧值复活。 |
| `dc_w5_after_reset.png` | 93,934 | 重置后 4 张卡片全部绿色「正常」，顶部显示备份文件名 `settings.json.bak-corrupt-1798215433608`。 |
| `dc_w6_default_off.png` | 100,072 | 默认关闭态与诚实声明清晰；**暴露 Bug #1**（两处原生灰框复选框与灰轨并排显示）。 |
| `dc_w6_list.png` | 90,401 | 记录列表清晰展示 `uname -a` 与 `echo safe-cmd-p1a-1`；**暴露 Bug #1**（蓝底对勾原生复选框+未变色/未滑动灰轨）。 |
| `dc_w6_bug2_stale_and_io_err.png` | 93,511 | **Bug #2 铁证**：顶部误报「存储读写失败，请检查目录权限或磁盘状态。」，下方提示非法 UUID，标题仍显示「共 3 条」但磁盘仅剩 2 条；同时含 Bug #1。 |
| `dc_w6_clear_all_confirm.png` | 87,248 | 清空确认框清晰提示「此操作不可撤销」，按钮层次明确；背景中可见 Bug #1。 |
| `dc_w7_locked_overlay.png` | 28,380 | 全屏不透明 `AppLockOverlay` 完整遮蔽界面，零信息泄漏。 |
| `dc_w8_dark_1440x900_cmd.png` | 100,201 | 暗色 `1440×900` 命令历史排版整齐无溢出；可见 Bug #1。 |
| `dc_w8_dark_1440x900_data.png` | 96,231 | 暗色 `1440×900` 数据与存储 4 卡片清晰无溢出、绿色徽章高对比度。 |
| `dc_w8_light_1440x900_cmd.png` | 103,676 | 浅色 `1440×900` 命令历史清晰无溢出；可见 Bug #1。 |
| `dc_w8_light_1440x900_data.png` | 100,236 | 浅色 `1440×900` 数据与存储干净清爽、边界锐利、术语「主机」一致。 |
| `dc_w8_dark_1024x680_cmd.png` | 84,951 | 暗色 `1024×680` 窄窗命令历史无横向溢出（`628===628`）；可见 Bug #1。 |
| `dc_w8_dark_1024x680_data.png` | 80,286 | 暗色 `1024×680` 窄窗数据与存储无横向溢出、无裁切重叠。 |
| `dc_w8_light_1024x680_cmd.png` | 87,727 | 浅色 `1024×680` 窄窗命令历史无横向溢出；可见 Bug #1。 |
| `dc_w8_light_1024x680_data.png` | 83,763 | 浅色 `1024×680` 窄窗数据与存储无横向溢出、按钮对齐整洁。 |

---

## 5. 诚实 `BLOCKED` 补测项

1. **物理 Windows Explorer 窗口前台视觉聚焦与文件高亮定位**（`DC-W5`）：自动化已实测 `data_store_reveal_target` 对 `data_dir` 与 `settings` 返回 `ok: true`、对缺失 `transfer_history` 返回 `ok: true, fellBackToDataDir: true`；真实物理 Explorer 窗口前台弹出聚焦需人工目视确认。

---

## 6. 结论与下一步建议

- **后端 / 核心数据层与前端 UI 均已达标**：Round 1 捕获的 **Bug #1** 与 **Bug #2** 均已最小修复，并在 **Round 2 隔离真机复验**（重建二进制 `42,065,920` bytes、`12.27s`；PID `[24084, 18160]`；脚本 `run_r2_w6_w8.py`；证据 `results_r2.json`）中闭环通过。

## 7. Round 2 隔离真机复验记录与截图清单

### 7.1 Round 2 环境与安全核验
- 构建日志：`D:\dev-env\tmp\tk-accept-p1a-20261225\build-isolated-r2.log`（`12.27s`，零修改生产代码 / `tauri.conf.json`）
- 复验脚本与证据：`D:\dev-env\tmp\tk-accept-p1a-20261225\run_r2_w6_w8.py`、`results_r2.json`
- 隔离清理：`CLEANUP_ROAMING_EXISTS=False`、`CLEANUP_LOCAL_EXISTS=False`、`RESIDUAL_PROCS=NONE`
- 秘密扫描 & 异常：`SECRET_HITS=0`、`console_errors=[]`、`exceptions=[]`
- 真实 `%APPDATA%\com.tktermial.app` 复核（与基线及 Round 1 完全一致）：
  - `bookmarks.json`：`10365` / `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5`
  - `known_hosts`：`1769` / `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B`
  - `vault.json`：`4630` / `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F`

### 7.2 Round 2 全部 8 张截图目视核查清单

| 文件名 | 大小（bytes） | 目视结论 |
|---|---:|---|
| `r2_dc_w6_default_off.png` | 99,845 | 两处开关均以 sr-only 隐藏原生复选框，仅呈简洁 44×24 灰轨关闭态，**Bug #1 已修复**。 |
| `r2_dc_w6_list_switches_on.png` | 88,676 | 「记录命令历史」呈铁锈橙高亮开启轨+右侧白块，「允许参与同步」保持关闭态，列表 3 条清晰。 |
| `r2_dc_w6_after_bad_filter_delete.png` | 89,825 | 筛选框保留 `not-a-uuid` 后删除单条：仅提示「主机 ID 格式不合法，请输入有效的 UUID。」（零伪 `io` 错误），标题实时更新「共 2 条」，已删行无残留，**Bug #2 已修复**。 |
| `r2_dc_w6_clear_all_confirm.png` | 86,897 | 清空确认框清晰提示「此操作不可撤销」，背景开关与列表状态准确。 |
| `r2_dc_w8_dark_1440x900_cmd.png` | 106,870 | 暗色 `1440×900` 开关对比度清晰、无溢出（`628===628`）、排版整齐。 |
| `r2_dc_w8_light_1440x900_cmd.png` | 110,759 | 浅色 `1440×900` 清晰清爽、无溢出、术语严格「主机」（开关滑块复用既有 `--on-accent` token）。 |
| `r2_dc_w8_dark_1024x680_cmd.png` | 88,264 | 暗色 `1024×680` 窄窗无横向溢出、元素对齐整洁。 |
| `r2_dc_w8_light_1024x680_cmd.png` | 91,237 | 浅色 `1024×680` 窄窗无横向溢出、开关与按钮边界锐利。 |

### 7.3 Bug 闭环状态
- **Bug #1**：**CLOSED（Round 2 复验通过）**
- **Bug #2**：**CLOSED（Round 2 复验通过）**
