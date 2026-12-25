# Phase 1b（同步引擎核心 + E2E 加密 + `.tksnap` 快照与最小 UI）隔离真机验收报告

- 日期：2026-12-25
- 批次：Phase 1b Task 4（`SN-W1..SN-W8` 隔离真实 WebView2 窗口验收）
- 计划依据：[2026-12-25-phase1b-sync-engine-snapshot.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-25-phase1b-sync-engine-snapshot.md)
- 设计依据：[2026-12-25-phase1-sync-foundation-design.md](file:///E:/Projects/TKtermial/docs/specs/2026-12-25-phase1-sync-foundation-design.md)
- 总体结论：**`SN-W1..SN-W8` 全部 `PASS`！真实生产代码零修改、零阻塞 Bug 检出、零控制台错误（`console_errors=[]`）、零未捕获异常（`exceptions=[]`）、`SECRET_HITS=0`。物理人工鼠标点击 Win32 文件对话框与物理 Explorer 窗口前台聚焦诚实标 `BLOCKED`（脚本已定向对本验收 PID 的 `#32770` 文件对话框完成真实自动化驱动）。**
- 约束遵守：全程未修改 `core/`、`src-tauri/`、`ui/`、`Cargo.toml`、`Cargo.lock`、`ui/package.json`、`src-tauri/tauri.conf.json`，未执行 `git commit` / `git push`。

---

## 1. 隔离环境与安全铁律证明

### 1.1 构建与运行环境
- OS / Runtime：Windows + WebView2（CDP 端口 `9239`）+ Python（`websocket-client`）
- 隔离配置：`D:\dev-env\tmp\tk-accept-p1b-20261225\tauri-isolated.json`（覆盖 `identifier = "com.tktermial.app.acceptp1b"`、`productName = "TKTERMINAL-ACCEPT-P1B"`）
- 隔离构建：`$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'`；`ui/` 下执行 `npx tsc -b; npm run build`（`vite v8.3.8`，`602ms`）；使用 `node_modules\@tauri-apps\cli\tauri.js build --debug --no-bundle --config D:\dev-env\tmp\tk-accept-p1b-20261225\tauri-isolated.json` 构建（`1m 13s`），产物复制为 `D:\dev-env\tmp\tk-accept-p1b-20261225\tktermial-accept-p1b.exe`（`44,482,048` bytes，日志见 `build-isolated.log`）。
- 验收脚本与原始证据：
  - `D:\dev-env\tmp\tk-accept-p1b-20261225\accept_p1b.py`
  - `D:\dev-env\tmp\tk-accept-p1b-20261225\results.json`
  - `D:\dev-env\tmp\tk-accept-p1b-20261225\accept_p1b.log`
  - `D:\dev-env\tmp\tk-accept-p1b-20261225\shots\`（共 18 张 PNG 截图，已全部通过 `read_file` 亲自目视核查）
- 进程安全：全程仅终止脚本自身启动并记录 PID 的验收进程（`[32904, 2956, 18268, 16024, 31884, 34012]`）；收尾复核 `RESIDUAL_PROCS=NONE`。
- 隔离目录与副产物清理：
  - `%APPDATA%\com.tktermial.app.acceptp1b`：`ROAMING=False`（已清理）
  - `%LOCALAPPDATA%\com.tktermial.app.acceptp1b`：`LOCAL=False`（已清理）
  - `SN-W4` Win32 保存对话框落到默认目录的 `C:\Users\橙先生\Documents\tktermial-backup.tksnap`：`REMOVED_DOC_FILE=True`（已清理）
  - 保留 `D:\dev-env\tmp\tk-accept-p1b-20261225\` 证据目录与全部 18 张截图供终审复核。

### 1.2 真实 `%APPDATA%\com.tktermial.app` 前后 SHA-256 零变化证明

| 文件 | 运行前大小 | 运行前 SHA-256 | 运行后大小 | 运行后 SHA-256 | 结论 |
|---|---:|---|---:|---|---|
| `bookmarks.json` | 10365 | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 10365 | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | 字节零变化 |
| `known_hosts` | 1769 | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 1769 | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | 字节零变化 |
| `vault.json` | 4630 | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 4630 | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | 字节零变化 |

### 1.3 静态与安全复核摘要
- 证据目录秘密扫描：扫描 `D:\dev-env\tmp\tk-accept-p1b-20261225\` 下全部 `*.json`、`*.log`、`*.py`（`accept_p1b.log`、`accept_p1b.py`、`build-isolated.log`、`results.json`、`tauri-isolated.json`），检测私钥头、`sk-`/`ghp_`/`AKIA`/`xoxb-` 模式 → **`SECRET_HITS=0`**。
- WebView Console / 未捕获异常：`console_errors=[]`、`exceptions=[]`。
- 前端存储秘密核查（`SN-W1` 与 `SN-W8`）：`localStorage` / `sessionStorage` 均 `storage_secret_hits=0`。

---

## 2. 逐项验收结果矩阵（`SN-W1..SN-W8`）

| 编号 | 状态 | 关键实测证据 | 对应截图 |
|---|---|---|---|
| **SN-W1** | **PASS** | ① 预置主机名为 `app_lock.json` 的书签（验证用户数据不被排除红线误伤）、含 TOTP 与确认目标的 `host-owned` 凭证与 `localPath` 含 `session-restore` 的传输历史记录；② 口令 `<12` 字符在 UI 被拦截（`short_pw_rejected=true`）；③ 合法口令创建空间成功，一次性恢复码匹配 11 组 × 5 位 `A-Z2-7` 格式（55 字符），**未勾选前 `sync-recovery-done` 为 `disabled=true`**，勾选后变为 `disabled=false`，点击后清除且 `localStorage`/`sessionStorage` 零秘密（`storage_secret_hits=0`）；④ `sync_export_manifest`（`overwrite=false`）产出 `884` 字节 `TKMAN1\0` 文件且不含明文口令/恢复码，再次导出被拒 **`already_exists`**；⑤ 切换 `credentialSyncEnabled` 开关：`.settings-switch-input` 正确 sr-only 隐藏（`position: absolute; width: 1px; height: 1px; clip-path: inset(50%)`），开态 `trackBg=rgb(168, 72, 31)` / `afterLeft=23px`，关态 `trackBg=rgb(30, 38, 34)` / `afterLeft=3px`；⑥ 重启后 DPAPI 自动解封，返回相同 `spaceId`、`deviceId`、`keyEpoch=1`，磁盘 `local_sync_index.json` 无明文口令/恢复码。 | `sn_w1_init_create.png`、`sn_w1_recovery_gate_locked.png`、`sn_w1_recovery_gate_ready.png`、`sn_w1_initialized_panel.png` |
| **SN-W2** | **PASS** | ① 点击「退出本地空间」弹出稳态不透明确认框（`opacity: 1, bg: rgb(36, 46, 40)`），动态显示待推送/冲突数，未输入确认词前提交禁用；② 输入 `退出` 退出后生成 `local_sync_index.json.bak-leave-*`（全轮累计 `2` 个），且 `bookmarks.json`、`vault.json` SHA-256 完整无损；③ 用 `.tkman` + 口令重新加入返回同一 `spaceId`；④ 再次调用 `sync_join_space` 硬拒 **`space_already_exists`**（原索引 SHA-256 零变化，绝不覆写）；⑤ 使用 `LEAVE` 再次退出后，经 UI「加入同步空间 → 粘贴密文包 + 恢复码」成功重新加入同一空间。 | `sn_w2_leave_confirm.png`、`sn_w2_rejoined_recovery.png` |
| **SN-W3** | **PASS** | ① `changePassphrase` 错旧口令被拒且 `local_sync_index.json` SHA-256 零变化；② 正确旧口令修改成功，磁盘 `recovery_wrapped_root_key` **未变**；③ 退出后验证旧口令被拒 **`bad_credentials`**、原恢复码仍可重新加入；④ `rotateRootKey` 生成 `local_sync_index.json.bak-rotate-*`（`1` 个），`keyEpoch` 递增 `1→2`，`previousEpochCount=1`（UI 显示 `2 (已保留 1 个旧纪元)`），并弹出不同于旧码的新恢复码且强制勾选门禁有效。 | `sn_w3_rotate_form.png`、`sn_w3_rotate_new_recovery.png` |
| **SN-W4** | **PASS** | ① 重启未解锁 `vault` 时调用 `sync_snapshot_export`（含 `credentials`）硬拒 **`vault_locked`**；② 解锁后导出三种范围 `.tksnap`：`config`（`2245` B，公开头 `257` B）、`credentials`（`1200` B，公开头 `262` B，**经真实 Win32 `#32770` 保存对话框 + UI 二次确认框触发**）、`history`（`952` B，公开头 `258` B）；③ 全部 3 个文件魔数为 `TKSNAP1\0`、版本 `1`，公开头与密文均不含 `plaintext_sha256_hex`、口令、主机名、凭证密码或 TOTP 明文；④ 默认 `overwrite=false` 再次导出硬拒 **`already_exists`** 且原文件 SHA-256 零变化。 | `sn_w4_cred_export_confirm.png` |
| **SN-W5** | **PASS** | ① 对合法 `.tksnap` 分别验证：错口令拒 **`decrypt_failed`**、篡改密文末字节拒 **`decrypt_failed`**、截断 10 字节拒 **`invalid_input`**、未来版本 v2 拒 **`unsupported_version`**；全部 4 次后业务库 `bookmarks.json`/`settings.json`/`vault.json`/`transfer_history.json` SHA-256 100% 零变化且零 `.bak-snapshot-*`；② 预置截断损坏 `local_sync_index.json` → `loadState="corrupt"`，UI 仅在 `corrupt` 态展示「备份并重置索引」，输入 `重置` 后生成 SHA-256 一致的 `local_sync_index.json.bak-corrupt-*`；③ 预置 `schema_version: 99` → `loadState="unsupported_version"`、`unsupportedVersion="99"`，UI 展示只读保护横幅且**无重置按钮**，直调 `sync_reset_corrupt_index`（`RESET`）硬拒 **`unsupported_version`**，原文件 SHA-256 零变化。 | `sn_w5_corrupt_index.png`、`sn_w5_unsupported_index.png` |
| **SN-W6** | **PASS** | ① 构造含 `host-owned` 凭证（带 TOTP 与确认 `bound_target = ops@prod.example.invalid:22`）及书签的冲突快照；② 通过真实 Win32 `#32770` 打开对话框加载 `.tksnap` 并解密预览 → 预览 DTO **零明文秘密**（不含本地/远端密码、TOTP 或快照口令）；③ UI **零「应用到全部」**，展示 `[随主机凭证]` / `[含 TOTP]` 徽章与 `远端目标提示：ops@prod.example.invalid:22（仅作提示，导入后须在本机重新确认）`，**`host-owned` 的「两者都保留」单选禁用（`disabled=true`）**；④ 选择 `保留远端` 并点击应用 → UI 显示 `sync-apply-backup-row`（`.bak-snapshot-17982206662621`）与「打开数据目录」按钮；⑤ **SEC-1 实证**：导入后 `credentials_list` 中该 `host-owned` 凭证变为 **`binding_state="legacy_unconfirmed"`** 且 **`bound_target=null`**；⑥ `vault_list_backups` 排除大小写 `.bak-snapshot-*`，`vault_delete_backup` 对真实 `.bak-snapshot-*` 及伪造大写 `vault.json.bak-SNAPSHOT-999` 均硬拒绝且文件完好保留。 | `sn_w6_preview_conflicts.png`、`sn_w6_apply_result.png` |
| **SN-W7** | **PASS** | 预置活跃 `preview_token` 与口令输入框草稿后启用应用锁并锁屏 → 显示全屏不透明 `AppLockOverlay`；锁定态直调全部 **16 个 `sync_*` IPC**，**16/16 全部返回 `{ code: "app_locked" }`**；解锁后口令草稿、恢复码面板与预览框均已清空，旧 `preview_token` 再调 `sync_snapshot_apply` 返回 **`preview_stale`**。 | `sn_w7_locked_overlay.png` |
| **SN-W8** | **PASS** | 亮/暗双主题 × `1440×900` / `1024×680` 四组截图逐张目视核查：开关滑块清晰、复选框 `accent-color` 实测 `rgb(199, 91, 46)`、无横向溢出、对比度合规、术语严格「主机」（`hasHost=true, hasServer=false`）、`localStorage`/`sessionStorage` `storage_secret_hits=0`、`console_errors=[]`、`exceptions=[]`。 | `sn_w8_dark_1440x900_sync.png`、`sn_w8_dark_1024x680_sync.png`、`sn_w8_light_1440x900_sync.png`、`sn_w8_light_1024x680_sync.png` |

---

## 3. 全部 18 张截图清单与 `read_file` 目视核查结论

全部 PNG 位于 `D:\dev-env\tmp\tk-accept-p1b-20261225\shots\`，均已通过 `read_file` 亲自目视核查：

| 文件名 | 大小（bytes） | 目视结论 |
|---|---:|---|
| `sn_w1_init_create.png` | 68,777 | 创建同步空间表单布局清晰，口令说明与主按钮层次明确，术语「主机」规范。 |
| `sn_w1_recovery_gate_locked.png` | 79,271 | 琥珀色恢复码高对比框醒目，未勾选前「完成并清除」灰显禁用；可见轻微末字符折行（见 §4 建议 #1）。 |
| `sn_w1_recovery_gate_ready.png` | 81,871 | 勾选后 orange accent 复选框高亮，「完成并清除」激活为实心主按钮。 |
| `sn_w1_initialized_panel.png` | 91,209 | 空间/设备 ID、纪元 `1`、待推送/冲突 `0 / 0`、开关滑块与 3 个操作按钮整齐清晰。 |
| `sn_w2_leave_confirm.png` | 89,391 | 稳态不透明确认框（`opacity: 1, rgb(36, 46, 40)`），动态显示待推送/冲突数与警告，输入前确认禁用；文件名略见词中断行（见 §4 建议 #2）。 |
| `sn_w2_rejoined_recovery.png` | 92,442 | 经 Base64 `.tkman` + 恢复码重加入后状态准确，快照导入/导出区清晰无溢出。 |
| `sn_w3_rotate_form.png` | 80,262 | 「修改同步口令 / 轮换根密钥」双模式单选与说明清晰区分，旧口令/恢复码切换直观。 |
| `sn_w3_rotate_new_recovery.png` | 89,579 | 轮换后纪元显示 `2 (已保留 1 个旧纪元)`，弹出新恢复码强勾选门禁。 |
| `sn_w4_cred_export_confirm.png` | 95,080 | 含凭证导出二次确认框居中清晰，文案准确提示包含凭证秘密与 TOTP 配置。 |
| `sn_w5_corrupt_index.png` | 93,343 | 损坏索引琥珀框展示「打开数据目录」与红色描边「备份并重置索引」按钮。 |
| `sn_w5_unsupported_index.png` | 90,198 | `schema_version: 99` 只读保护横幅明确，仅留「打开数据目录」，**无重置按钮**。 |
| `sn_w6_preview_conflicts.png` | 81,619 | 清晰展示 `credential:...` `[凭证]` `[随主机凭证]` `[含 TOTP]`、远端目标提示文案；「两者都保留」禁用灰显；无「应用到全部」。 |
| `sn_w6_apply_result.png` | 91,363 | 应用后展示 `新增 0 / 更新 8 / 跳过 0 / 异常 0`、`已创建同后缀备份：.bak-snapshot-17982206662621` 及「打开数据目录」按钮。 |
| `sn_w7_locked_overlay.png` | 28,615 | 全屏不透明 `AppLockOverlay` 完整遮蔽界面，零信息泄漏。 |
| `sn_w8_dark_1440x900_sync.png` | 100,974 | 暗色 `1440×900` 排版整洁、开关对比清晰、无横向溢出、术语「主机」一致。 |
| `sn_w8_dark_1024x680_sync.png` | 81,038 | 暗色 `1024×680` 窄窗无横向溢出、无元素重叠裁切。 |
| `sn_w8_light_1440x900_sync.png` | 104,710 | 浅色 `1440×900` 干净清爽、开关轨道/滑块清晰、边界锐利。 |
| `sn_w8_light_1024x680_sync.png` | 83,615 | 浅色 `1024×680` 窄窗无横向溢出、控件对齐整齐。 |

---

## 4. 非阻塞轻微视觉打磨建议与诚实 `BLOCKED` 说明

### 非阻塞视觉打磨建议（供后续迭代顺手优化，非 Bug）
1. **恢复码末字符孤行折行**：`sn_w1_recovery_gate_locked.png` / `sn_w1_recovery_gate_ready.png` / `sn_w3_rotate_new_recovery.png` 中 55 字符分组恢复码（11 组 + 10 个 `-`）因 `font: 600 13px` + `letter-spacing: 0.04em` 略宽于容器，末字符（如 `Y`/`I`/`Q`）单独换至第二行；建议后续微调字号/字距或按分组 `flex-wrap`。
2. **退出确认框文件名词中断行**：`sn_w2_leave_confirm.png` 中 `local_sync_index.json.bak-leave-*` 受 `.confirm-dialog .overlay-hint { word-break: break-all }` 影响在 `jso` / `n.bak-leave-*` 处断行，后续可按需优化。
3. **验收脚本备注**：`SN-W8` 脚本中 JS 查询 `.settings-content` 未命中真实滚动容器类名导致 `scrollWidth`/`clientWidth` 字段记录为 `0`；4 张 `1440×900` / `1024×680` 截图均已通过 `read_file` 人工目视确认无横向溢出。此外 `SN-W2` 首次在 `overlay-in` 160ms 动画中间抓帧出现短暂半透明，加入 `0.4s` 稳态等待后已核实弹窗 `opacity: 1` 且背景实心不透明（`rgb(36, 46, 40)`）。

### 诚实 `BLOCKED` 项
1. **物理人工鼠标点击 Win32 `GetSaveFileNameW` / `GetOpenFileNameW` 系统文件对话框**（`SN-W4`、`SN-W6`）：自动化脚本已定向对本验收 PID 拥有的真实 `#32770` 对话框完成 `WM_SETTEXT` / `BM_CLICK` 驱动并验证返回与落盘链路（注：Vista+ 对话框默认落在 `Documents\tktermial-backup.tksnap`，收尾已清理），真实物理鼠标浏览目录交互仍建议发版前人工点验一次。
2. **物理 Windows Explorer 窗口前台聚焦**（`SN-W5`、`SN-W6`「打开数据目录」）：按钮存在且可交互，真实 Explorer 前台弹出聚焦需人工目视确认。
