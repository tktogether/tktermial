# M2a 验收报告（Task 12）

- 日期：2026-11-23
- 被验收产品代码：`7621462`（T13/T14 修复后；当前分支另有 docs 提交 `fc9c523`，不含产品代码变更）
- 环境：真实 Windows + WebView2 实机（CDP `127.0.0.1:9577`）；隔离实例通过 Tauri `app.appDirectoriesOverride` 指向 `D:\dev-env\tmp\tk-m2a-t12\isolated`，WebView2 数据目录同为该目录下 `EBWebView`。
- 测试主机：**测试主机 A（21001 端口，弱链路）**与**测试主机 B（局域网，22 端口）**。本报告不包含任何真实主机地址、用户名、口令或凭证；截图仅以文件名引用（截图内可能出现现场地址）。
- 方法：CDP 驱动真实 WebView2；内部拖拽用真实鼠标事件；远端命令经应用内终端会话执行；截图存 `.oil-ui/m2a/`（git 忽略）。

## 1. 自动化门禁

| 项目 | 命令 | 结果 |
|---|---|---|
| UI 单测 | `pnpm test`（`ui/`） | 33 个测试文件、**496 passed / 0 failed**（8.14s） |
| UI 构建 | `pnpm build`（`ui/`） | 成功；仅既有 chunk >500KB 与动态导入提示，无 error |
| UI lint | `pnpm lint`（`ui/`） | **0 errors / 3 warnings**（既有 React effect 提示） |
| Rust workspace | `cargo test --workspace` | **165 passed / 0 failed / 12 ignored**（其中 7 为需真实 SSH 环境的集成测试，默认 ignored），exit 0 |
| Clippy | `cargo clippy --workspace --all-targets -- -D warnings` | exit 0，**0 warning**（仅第三方 `proc-macro-error2` future-incompat 提示） |

关键套件：`transfers` 16/16（含 10Hz 节流、断线暂停、恢复拒绝指纹变化）；`transfer_commands` 21/21；`session` 9/9（含 100MiB 字节守恒）；UI 496 含 T13 跨会话恢复与 T14 自动重连用例。

## 2. 实机场景逐项

### 2.1 WebView2 内部拖拽 Upload / Download（PASS）

- 上传（A）：拖拽 `上传 中文 空格.txt`（19 B）→ 后端 job 2 `done`，SHA256 `a6a963c0…bb90105`；一次拖拽产生的 job 3 因 A 通道断开在 finalize 失败，经 T13 重试（job 4→5）完成，SHA256 相同。
- 上传（B，干净链路）：100 MB `perf-100mb.bin` job 4 `done`（104,857,600 B，SHA256 `20492a4d…1109e0e`）；64 MB `restart-test.bin` job 18 `done`（67,108,864 B，SHA256 `3b6a07d0…1c421351`）。
- 下载（A）：拖拽远端 `下载 中文 空格.txt` → job 6 `done`（22 B），本地/远端 SHA256 均为 `fb8907fc…17bf8418`。
- 目录拖拽：本地目录行拖入远端，提示“目录拖拽暂不支持，请拖拽文件”，队列行数不变。
- 截图：`t12-s1-after-upload-drop.png`、`t12-s1-upload-complete.png`、`t12-s1-queue-upload-download.png`、`t12-s1-dir-blocked.png`。

### 2.2 冲突三策略与连续冲突双击（PASS）

- 覆盖：job 7 `done`，目标 `conflict.txt` 16 B，SHA256 `ad6b144f…575bbd0`（原远端内容 `6c43d40b…7c36e` 被覆盖）。
- 跳过：选择后无新后端 job；远端保持原内容 `6c43d40b…`，本地已改为 `conflict source v2`（`2ed1edf7…31ee01`）。
- 重命名：job 9 `done`，新目标 `conflict (1).txt` 19 B，SHA256 `2ed1edf7…31ee01`；原目标保持 `6c43d40b…`。
- 同坐标连续冲突双击：两条同目标冲突请求并发入队后，以真实指针在同一坐标双击“跳过”；第一条被跳过，第二条对话框仍存在，未被第一条选择自动解决。随后显式选择重命名为 `conflict (1).txt`，job 10 `done`（19 B，SHA256 `9e58b113…66d4b07`），原目标仍为 `6c43d40b…`，且仅产生这一个新 job。
- 截图：`t12-s2-overwrite-dialog.png`、`t12-s2-overwrite-done.png`、`t12-s2-skip-dialog.png`、`t12-s2-skip-result.png`、`t12-s2-rename-dialog.png`、`t12-s2-rename-done.png`、`t12-s2-doubleclick-after.png`、`t12-s2-doubleclick-second-dialog.png`、`t12-s2-doubleclick-done.png`。

### 2.3 100 MB 队列、暂停/恢复/取消/重试（PASS，含 1 项提示缺陷）

- A（弱链路）：100 MB job 17 运行至 7,733,190 B 时 UI 暂停成功；恢复后回到 queued；取消后 UI 行立即移除。后端行与当前 `.part` 在异步清理后消失（约 4 s 后复查已清除），失败任务的 `.part` 按设计保留供重试。
- B（干净链路）：100 MB job 20 在 45,613,056 B（34%）暂停；终端右键“断开连接”后：横幅“连接已断开 · 远端通道已关闭”、文件栏“会话已断开”说明、6 s 内无自动重连；“恢复”按钮禁用并提示。手动重连（session 79→80）后“恢复”放开；跨会话恢复生成 job 21，启动即从 55,377,891 B 继续并复用 `.20.part`，最终 104,857,600 B，SHA256 `20492a4d…1109e0e` 与本地一致。
- 聚合头/速度：运行期间摘要“传输中 1 / 排队 0”，进度 82% 时速度 100.6 MB/s；暂停后速度清零。
- T13 源指纹变化：截断源文件后 job 3 失败（`transfer size mismatch: expected 104857600 bytes, got 53215232`）；随后重试被后端拒绝（`source changed since first attempt (fingerprint mismatch: … resume refused`），未产生新 job。
- 重试在途取消：冲突对话框打开时该行“取消”按钮 `disabled`，标题“操作进行中，完成后可取消”；程序化点击取消无效，对话框仍在、无新 job；随后跳过亦无新 job。
- 重试期间再次断线：对话框已过 400 ms ARM 窗口后关闭会话，再点击“覆盖”；对话框正常关闭、无新 job、行保持 `failed`（未落 `queued`），提示“会话已断开：打开主机后可重试”。
- 源指纹缺失（重启后）：见 2.4，恢复流程提示“跨会话续传凭据缺失，已从头开始传输。”
- **缺陷观察**：当旧会话仍活跃时重试“源已变化”的失败行，前端先把行乐观置为 `queued`，后端随后拒绝并记录失败；界面无即时错误提示，需重新打开队列抽屉触发 reconcile 后才显示 `failed` 与拒绝原因。违反“拒绝并提示”的即时性要求。
- 截图：`t12-s3-100mb-progress.png`、`t12-s3-100mb-paused.png`、`t12-s3-100mb-resumed.png`、`t12-s3-100mb-cancelled.png`、`t12-b-100mb-paused.png`、`t12-b-100mb-paused-gated.png`、`t12-b-100mb-reconnected.png`、`t12-b-100mb-resume-done.png`、`t12-s3c-failed-row.png`、`t12-s3c-fingerprint-changed.png`、`t12-s3e-retry-inflight-cancel.png`、`t12-s3f-retry-during-disconnect.png`。

### 2.4 重启恢复（PASS）

- 重启前暂停：`restart-100.bin`（100 MB）job 22 暂停于 55,050,240 B，part、fingerprint 均在；`restart-64.bin`（64 MB）job 23 暂停于 49,807,360 B，part 在，持久化记录删除 fingerprint（模拟旧记录）。
- 以同一 `--config D:/dev-env/tmp/tk-m2a-t12/tauri-isolated.json` 和 CDP 9577 重启；隔离路径复核为 `D:\dev-env\tmp\tk-m2a-t12\isolated\EBWebView`，书签 4 条（备份），vault 重新解锁。
- 重启后未开主机时：两行均为 `restore-pending`，“恢复”禁用，标题“重新打开该主机会话后可恢复”。打开测试主机 B 后恢复放开。
- 正常恢复：job 1 `done`，104,857,600 B，SHA256 `20492a4d…`，与本地一致。
- 无指纹 + 重命名恢复：预置远端同名目标；恢复触发冲突，候选 `restart-64 (1).bin`；选择重命名后从零入队，job 2 `done` 64 MB，SHA256 `3b6a07d0…`；原目标保持 `80568b71…`（`existing-target`）；旧 `.part` `restart-64.bin.23.part`（60,358,627 B）保留；队列提示“跨会话续传凭据缺失，已从头开始传输。”
- 截图：`t12-s4-paused-before-restart.png`、`t12-s4-restore-pending-gated.png`、`t12-s4-restore-enabled.png`、`t12-s4-restore-100-done.png`、`t12-s4-rename-restore-conflict.png`、`t12-s4-rename-restore-done.png`。

### 2.5 T14 连接机制（PASS）

- 测试主机 B 受控断线（远端杀死会话进程，关闭码 `remote_channel_closed`）：第 1 次自动恢复 session 4→5（约 2.5 s），第 2 次 5→6（约 2.5 s）；第 3 次超过每 pane 上限 2，10 s 内不再自动恢复，pane 保持“断开”。手动重连 session 7 后计数重置，第 4 次断线再次自动恢复 7→8。
- 指纹确认不自动接受：从隔离 known_hosts 删除测试主机 B 记录后触发自动重连，界面出现“首次连接 · 主机指纹确认”，状态停留“协商中”，会话 id 为空；未自动信任。手动点击“信任并连接”后才建立 session 9，known_hosts 记录恢复。
- 主动断开不自动：B 终端右键“断开连接”后 6 s 无自动重连（横幅保持），与 2.3 的暂停行门控一致。
- 测试主机 A 真实弱链路：natural drop 于 25 s 出现，closed 码 `remote_channel_closed`；自动恢复 session 10→11（13.3 s，握手慢）。A 服务器 `clientaliveinterval 0`、load average 17.43/16.59/15.73，属高负载环境；keepalive 15 s×4 与 TCP keepalive（idle 15 s / interval 5 s）由 core 单测 `client_config_enables_keepalive_15s_x4`、`tcp_keepalive_settings_match_idle_15s_interval_5s`、`tcp_keepalive_applies_to_established_stream` 覆盖。
- 截图：`t12-s5-t14-auto-reconnect-1.png`、`t12-s5-t14-auto-reconnect-2.png`、`t12-s5-t14-auto-limit.png`、`t12-s5-t14-hostkey-prompt-auto.png`、`t12-s5-a-natural-drop.png`、`t12-s5-a-after-drop.png`。

### 2.6 T7 失败专项

| 项 | 结果 | 证据 |
|---|---|---|
| 重命名目标已存在 → 覆盖确认 | 确认对话框 PASS（显示源/目标完整路径）；**确认后的覆盖动作 FAIL** | 点击“覆盖”后 `remote-action-error`：`ssh error: ssh connect failed: sftp: Failure: Failure`；源、目标均未变化（目标仍为 `rename-dst-old`，源仍存在）。产品缺陷，见第 3 节。截图 `t12-s5-rename-overwrite-confirm.png`。 |
| 递归删除中途失败 → 刷新对账 → 修复权限 → 重试 | PASS | 删除含 `chmod 000` 子目录的树失败：`ssh error: ssh io error: Permission denied`；工具栏刷新后仍见 `delete-perm/blocked`；终端 `chmod 700` 后重试删除成功（GONE）。截图 `t12-s5-delete-mid-failure.png`、`t12-s5-delete-repair-done.png`。 |
| 目录被替换为 symlink → 删除确认时拒绝递归删除 | PASS | 确认框打开期间将目录替换为指向受保护目录的 symlink；确认后提示“目标类型已变化（可能被替换），已取消删除：/tmp/tk-m2a-t12/swapdir”；受保护目录内容与 symlink 均保留。截图 `t12-s5-symlink-delete-rejected.png`。 |
| 会话断开 → 文件栏断开态 → 重连自动重绑并重拉 | PASS | 见 2.3/2.4：断开时文件栏显示“会话已断开，远端文件列表不可用”；手动重连后文件栏按新 session 重挂载并重新拉取目录。截图 `t12-b-100mb-paused-gated.png`、`t12-b-100mb-reconnected.png`。 |

### 2.7 性能（PASS）

- B 100 MB `perf-100mb.bin`：完成 1.73 s，57.80 MB/s；进度事件 10 条，按秒桶 `2 + 8`，最大 **8 Hz ≤ 10 Hz**，事件最小间隔 99 ms、平均 103 ms；运行中 UI 摘要“传输中 1 / 排队 0”，82% 时速度 100.6 MB/s；采样期间 CDP 往返最大 **7.9 ms**（平均 5.9 ms），无冻结；完成 SHA256 `20492a4d…1109e0e`。
- A 100 MB 弱链路：7 条事件，最大 2 Hz，最小间隔 105 ms；CDP 最大 2.3 ms；UI 无冻结。
- 截图：`t12-s6-100mb-running.png`、`t12-s6-100mb-done.png`。

### 2.8 环境遗留（非本产品缺陷）

- `C:\Users` 下存在历史遗留的乱码目录（如 `姗欏厛鐢焅...`），磁盘上真实存在，mtime 2025–2026，内容为其他工具错误编码路径产生的日志/扩展/dmp。应用按原样显示，未由 TKtermial 写入或渲染损坏。
- 本轮未删除、未重命名；清理需用户确认并评估内容、备份后处理。
- 截图：`t12-env-legacy-users-mojibake.png`。

## 3. 发现的产品缺陷

1. **重命名覆盖动作失败（阻塞）**：远端重命名目标已存在时，确认覆盖后 `remote_rename` 返回 `sftp: Failure: Failure`（标准 OpenSSH SFTP 的 rename 在目标存在时失败），源与目标均未变化。需要后端在授权覆盖时改用 POSIX rename 扩展或在确认后先删除目标；否则 T7“覆盖确认”只有确认、没有实际覆盖。
2. **源指纹变化重试的即时反馈缺失（重要）**：旧会话仍活跃时对失败行点“重试”，前端先把行置 `queued`；后端以指纹不匹配拒绝后，界面不显示错误，直到重新打开队列抽屉触发 reconcile 才回到 `failed` 并显示原因。应把后端拒绝即时呈现为失败态与提示。
3. **取消清理异步（观察，非阻塞）**：取消后 UI 行立即消失，后端队列行与当前 `.part` 在数秒后才清理（本次约 4 s 后复查已清除）；失败任务遗留的 `.part` 按设计保留。与 Task 4“cancel 提前返回、以事件/对账收敛”一致，记录供产品知悉。

## 4. 遗留与未完成

- 因缺陷 1，T7“重命名覆盖”动作未通过；修复后需复测该路径。
- 因缺陷 2，恢复路径“拒绝并提示”的即时性需修复后复测。
- A 主机高负载（load average 15–17）导致 100 MB 上传无法在 A 上完成；100 MB 完成/哈希在 B 上验证，A 用于弱链路断线与自动重连观察。
- 既有 deferred：T11 M3/M4/M5（reconcile 回退、事件 id 竞态、TerminalView 主动断开通知）、T10 M2–M5、T9 residual/Windows 保留名等、字体子集化/code-split 等发布工程项。
- 交互设计 S0–S8 与文件管理 backlog（HEAD `fc9c523` docs）不在本轮 M2a 验收范围。

## 5. 结论

M2a 的核心文件闭环（浏览、真实拖拽互传、冲突三策略、100 MB 队列、暂停/恢复/取消、跨会话重试/恢复、重启恢复与哈希校验、自动重连）在实机上均已走通；但**重命名覆盖确认后的实际覆盖失败**是 T7 明确定义的失败路径，且**源指纹变化重试的即时提示**未满足“拒绝并提示”的要求。因此 **M2a 暂不可收口，状态 BLOCKED**。建议修复上述两项产品缺陷后，复跑 T7 重命名覆盖与 T13 指纹变化重试，再做一次小范围回归即可收口。

## 6. 清理

- 测试主机 B 的测试书签与口令凭证已从隔离 vault 删除（书签恢复为备份的 4 条，凭证 4 条）；隔离 known_hosts 中测试主机 B 的记录已删除。
- 远端：测试主机 A 与 B 的 `/tmp/tk-m2a-t12` 及 A 的 `/home/big-100mb.bin*` 已删除（脚本报告 `A-REMOTE-CLEAN` / `B-REMOTE-CLEAN`）。
- 本地：`%USERPROFILE%\tk-m2a-t12-test` 与 `D:\dev-env\tmp\tk-m2a-t12\local` 已删除。
- 隔离 dev 栈已按 PID 停止；5173/9577 端口无监听；测试栈未留下孤儿 conhost。
- 保留：`.oil-ui/m2a/` 截图（git 忽略）、`.smoke` 测试脚本（git 忽略）、隔离数据目录 `D:\dev-env\tmp\tk-m2a-t12\isolated`（供复测）。
- 用户真实 `%APPDATA%\com.tktermial.app` 在隔离修复后未被写入：bookmarks 最后修改 18:23、known_hosts 14:51，均早于隔离实例启动（20:16）。

## 7. 截图清单（`.oil-ui/m2a/`，git 忽略）

- 准备/环境：`t12-setup-browse.png`、`t12-b-browse.png`、`t12-setup-host-b-connected.png`、`t12-env-legacy-users-mojibake.png`
- 拖拽：`t12-s1-after-upload-drop.png`、`t12-s1-upload-complete.png`、`t12-s1-queue-upload-download.png`、`t12-s1-dir-blocked.png`、`t12-b-64mb-done.png`
- 冲突：`t12-s2-overwrite-dialog.png`、`t12-s2-overwrite-done.png`、`t12-s2-skip-dialog.png`、`t12-s2-skip-result.png`、`t12-s2-rename-dialog.png`、`t12-s2-rename-done.png`、`t12-s2-doubleclick-after.png`、`t12-s2-doubleclick-second-dialog.png`、`t12-s2-doubleclick-done.png`、`t12-s2-retry-before.png`
- 队列/恢复：`t12-s3-100mb-progress.png`、`t12-s3-100mb-paused.png`、`t12-s3-100mb-resumed.png`、`t12-s3-100mb-cancelled.png`、`t12-s3-100mb-running.png`、`t12-b-100mb-paused.png`、`t12-b-100mb-paused-gated.png`、`t12-b-100mb-reconnected.png`、`t12-b-100mb-resume-done.png`、`t12-s3c-failed-row.png`、`t12-s3c-fingerprint-changed.png`、`t12-s3e-retry-inflight-cancel.png`、`t12-s3f-retry-during-disconnect.png`
- 重启：`t12-s4-paused-before-restart.png`、`t12-s4-restore-pending-gated.png`、`t12-s4-restore-enabled.png`、`t12-s4-restore-100-done.png`、`t12-s4-rename-restore-conflict.png`、`t12-s4-rename-restore-done.png`
- 连接/T14：`t12-s5-t14-auto-reconnect-1.png`、`t12-s5-t14-auto-reconnect-2.png`、`t12-s5-t14-auto-limit.png`、`t12-s5-t14-hostkey-prompt-auto.png`、`t12-s5-a-natural-drop.png`、`t12-s5-a-after-drop.png`
- T7：`t12-s5-rename-overwrite-confirm.png`、`t12-s5-delete-mid-failure.png`、`t12-s5-delete-repair-done.png`、`t12-s5-symlink-delete-rejected.png`
- 性能：`t12-s6-100mb-running.png`、`t12-s6-100mb-done.png`
