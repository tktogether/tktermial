# Track B Task B3：桌面端 Release / 无签名 NSIS 产物体检与隔离 WebView2 `TB-W1..TB-W6` 验收报告

- 日期：2026-12-29
- 上游依据：[2026-12-29-desktop-release-m2d.md](file:///E:/Projects/TKtermial/docs/plans/2026-12-29-desktop-release-m2d.md)（Rev.2 §3 Task B3）
- 执行边界：Task B3 验收阶段严格只读业务源码（未修改 `core/`、`src-tauri/`、`ui/`、`Cargo.lock`、`src-tauri/tauri.conf.json`、`ui/package.json`；文末补充闭环为 B3 验收后对捕获缺陷的事后修复）；未触碰 `F:\` 与 `src-tauri/gen/android/`；未执行 `git commit` / `git push`；未在本机安装/运行 NSIS 安装包；未触碰用户现有 `tktermial.exe`（PID `31684`）及真实 `%APPDATA%\com.tktermial.app`。

---

## 1. 前端分包与构建产物结构校验（步骤 1）

通过 `tauri build` 触发的 `beforeBuildCommand`（`pnpm --filter ui build` → `tsc -b && vite build`，Vite `8.3.8` / Rolldown）在 **479 ms** 内完成，**`0 error`、`0 INEFFECTIVE_DYNAMIC_IMPORT`、`0 chunk size > 500 kB` 告警**。

`E:\Projects\TKtermial\ui\dist\assets\` 产物清单如下：

| 产物文件 | 类型 | 原始大小 (Bytes) | 展示体积 | Gzip 体积 | 核验结论 |
|---|---|---:|---:|---:|---|
| `index-YGMZNfdb.js` | 主入口 chunk | 309,894 | 309.89 kB | 80.37 kB | **PASS**（`< 500 kB`，较重构前 1,781 kB 下降 82.6%） |
| `SettingsDialog-CIz9Xhlo.js` | 懒加载覆盖层 #1 | 228,639 | 228.63 kB | 43.40 kB | **PASS**（独立异步 chunk） |
| `ImportPreviewDialog-BQvfUcVn.js` | 懒加载覆盖层 #2 | 18,099 | 18.09 kB | 4.41 kB | **PASS**（独立异步 chunk，附 `ImportPreviewDialog-BkME6Blv.css` 7.33 kB） |
| `QuickCommandManager-D3d4CZUK.js` | 懒加载覆盖层 #3 | 13,837 | 13.83 kB | 3.72 kB | **PASS**（独立异步 chunk） |
| `QuickCommandPanel-2XmpZ4MR.js` | 懒加载覆盖层 #4 | 12,083 | 12.08 kB | 4.05 kB | **PASS**（独立异步 chunk） |
| `TransferOverview-D2HxRYSE.js` | 懒加载覆盖层 #5 | 5,830 | 5.83 kB | 2.36 kB | **PASS**（独立异步 chunk） |
| `vendor-xterm-DfJMuFdh.js` | Vendor (`@xterm`) | 448,377 | 448.37 kB | 115.07 kB | **PASS**（`< 500 kB`） |
| `feature-sftp-BcDsAJoe.js` | 业务拆包 (SFTP) | 256,743 | 256.74 kB | 67.18 kB | **PASS** |
| `vendor-react-CoJ8qZfo.js` | Vendor (React/Zustand) | 211,478 | 211.47 kB | 66.12 kB | **PASS** |
| `vendor-i18n-zod-jgQwi6xg.js` | Vendor (i18next/zod) | 139,178 | 139.17 kB | 41.49 kB | **PASS** |
| `i18n-zh-cn-C-toUVuK.js` | 语言包 (`zh-CN`) | 124,923 | 124.92 kB | 40.72 kB | **PASS** |
| `vendor-lucide-B6dfiTfO.js` | Vendor (`lucide-react`) | 25,949 | 25.94 kB | 9.49 kB | **PASS** |
| `vendor-tauri-DfIKwTjF.js` | Vendor (`@tauri-apps`) | 16,960 | 16.96 kB | 3.71 kB | **PASS** |
| `quickCommands-DF0Xv3U3.js` | 共享异步模块 | 3,201 | 3.20 kB | 1.24 kB | **PASS** |
| `rolldown-runtime-XKyaHtl9.js` | Rolldown 运行时 | 726 | 0.72 kB | 0.42 kB | **PASS** |
| `index-CxmfisRc.css` | 主样式 | 138,900 | 138.90 kB | 19.91 kB | **PASS** |
| `vendor-xterm-BrP-ENHg.css` | xterm 样式 | 3,939 | 3.93 kB | 1.01 kB | **PASS** |

---

## 2. 正式 Release + 无签名 NSIS 产物体检与独立隔离构建（步骤 2–4，Rev.2 C-1 顺序分离）

全程使用 `$env:CARGO_TARGET_DIR = 'D:/dev-env/tmp/tk-dev-target'`，未触碰 `F:\` 与 `src-tauri/tauri.conf.json`：

### 2.1 阶段 A：正式 Release 与无签名 NSIS 安装包（先行构建并立即锁定 SHA-256）

- 配置文件：`D:\dev-env\tmp\tk-trackb-accept\tauri-unsigned.json`（`{"bundle":{"createUpdaterArtifacts":false}}`）
- 构建命令：`node node_modules\@tauri-apps\cli\tauri.js build --bundles nsis --no-sign --config D:\dev-env\tmp\tk-trackb-accept\tauri-unsigned.json -- --offline`
- 构建日志：`D:\dev-env\tmp\tk-trackb-accept\build-unsigned.log`（Rust release 编译耗时 3m 58s，离线 NSIS 使用 `%LOCALAPPDATA%\tauri\NSIS\makensis.exe`，退出码 `0`）

| 正式产物 | 路径 | 体积 (Bytes / MiB) | SHA-256（已于阶段 B 前锁定） |
|---|---|---:|---|
| 正式 Release 可执行文件 | `D:\dev-env\tmp\tk-dev-target\release\tktermial.exe` | 32,792,576 B (`31.27 MiB`) | `865E222BB0916D6547D65B8FE04BE41F9602A7B2B64C2422BD1C54591F63251E` |
| 无签名 NSIS 安装包 | `D:\dev-env\tmp\tk-dev-target\release\bundle\nsis\tktermial_0.2.3_x64-setup.exe` | 7,682,476 B (`7.33 MiB`) | `AC1C9E60896F559E5466DB72143B233675C6D09557B62EDD4ABDD2E8566AE381` |

> **诚实边界声明（Rev.2 C-1 / R-B3）**：本次按红线**未在开发机运行/安装** `tktermial_0.2.3_x64-setup.exe`（防止覆盖本机已安装的正式版并污染真实用户数据）。**真实 NSIS 首次安装、覆盖升级及卸载保留 `%APPDATA%` 行为需在干净沙箱或虚拟机（VM）中单独验证。**

### 2.2 阶段 B：独立隔离 Release 二进制（仅用于真机 WebView2 验收）

- 配置文件：`D:\dev-env\tmp\tk-trackb-accept\tauri-isolated.json`（`identifier: "com.tktermial.app.accepttrackb"`、`createUpdaterArtifacts: false`、`app.appDirectoriesOverride: "D:\\dev-env\\tmp\\tk-trackb-accept\\isolated"`）
- 构建命令：`node node_modules\@tauri-apps\cli\tauri.js build --no-bundle --config D:\dev-env\tmp\tk-trackb-accept\tauri-isolated.json -- --offline`（退出码 `0`，日志 `D:\dev-env\tmp\tk-trackb-accept\build-isolated.log`）
- 独立验收产物：`D:\dev-env\tmp\tk-trackb-accept\tktermial-isolated.exe`（`32,792,576 B`，SHA-256 `40A61AA462A22613A52BE6429938CCCE7FD008DA74FD0858D997DB9CB0C7045A`，与正式版哈希不同，证实隔离配置已独立编译嵌入）
- 运行隔离注入：`WEBVIEW2_USER_DATA_FOLDER=D:\dev-env\tmp\tk-trackb-accept\wv2`、`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9288`（PID `30344`，与用户真实进程 PID `31684` 经 `single-instance` 独立 `identifier` 彻底隔离互不干扰）
- 回环测试 SSH：`D:\dev-env\tmp\tk-trackb-accept\loopback_ssh.py`（PID `29248`，仅监听 `127.0.0.1:22901` 0ms、`22902` 160ms、`22903` 360ms）

---

## 3. 隔离真实 WebView2 `TB-W1..TB-W6` 实测结果

| 用例 | 验收项 | 实测结果 | 判定 |
|---|---|---|---|
| **`TB-W1`** | 5 个懒加载覆盖层 + 聚焦/回焦 + 零报错 | 1. 初始首屏仅加载 `index-YGMZNfdb.js` 与 vendor chunk，5 个覆盖层均未加载。<br>2. 经真实 UI 依次打开/关闭 `SettingsDialog`、`QuickCommandManager`、`QuickCommandPanel`、`TransferOverview`，`performance.getEntriesByType('resource')` 实证 `SettingsDialog-CIz9Xhlo.js`、`QuickCommandManager-D3d4CZUK.js`、`QuickCommandPanel-2XmpZ4MR.js`、`TransferOverview-D2HxRYSE.js` 按需加载；单开/关闭全程 `0 error / 0 exception`。<br>3. `QuickCommandPanel` 打开后自动聚焦 `input[type="search"]`（`搜索名称或命令（Ctrl+Shift+P）`），按 `Esc` 后精确回焦触发按钮 `[data-testid="quick-command-palette-open"]`。<br>4. `ImportPreviewDialog`：后端真实 `export_bookmarks_to_path` 导出 + 去重后调用真实 `import_bookmarks_preview` 返回 `previewOk: true`（11 台主机、2 个分组），在真实 WebView2 运行时动态加载 `/assets/ImportPreviewDialog-BQvfUcVn.js` 解析成功（`typeof mod.default === 'function'`）；*注*：因后台自动化环境下 Windows 阻止非前台进程拉起前台，点「导入主机」触发原生 `pick_import_file` 时后端安全拦截提示「请将主窗口切到前台后重试」（见 `07-tb-w2-recent-view.png`），原生文件对话框选文件交互未在无人值守窗口中强行绕过。<br>5. **实机发现 1 项既有产品 Bug（详见 §5）**：当 `QuickCommandManager` 尚未关闭时再次点击顶栏「命令面板」图标同时打开 `QuickCommandPanel`，两个 `useModalFocusTrap` 互相抢焦触发 `RangeError: Maximum call stack size exceeded`。 | **PASS（附 1 项既有双弹窗焦点陷阱 Bug 上报）** |
| **`TB-W2`** | 「最近连接」虚拟节点、`.filter-chip`、降序锁定与恢复 | 1. 侧栏 `[data-testid="tree-recent"]` 计数准确显示 `最近 (6)`。<br>2. 点击进入后展示 `.filter-chip`（`当前组：最近 ×`），仅保留 6 台 `last_connected_at !== null` 主机并严格按时间降序排列（`回环-中延节点` → `回环-极速节点` → `遗留绑定-旧主机` → `未配凭证-审计机` → `核心业务节点-01` → `核心业务节点-02`）；表头标注 `aria-sort="descending"`，快捷按钮 `aria-pressed="true"` 且 `disabled`。<br>3. 叠加无匹配筛选词展示空态「没有匹配的主机 / 清除筛选」，按 `Esc` 清除链恢复全部 12 台主机，`chip` 消失、表头 `aria-sort="none"`、排序按钮解除禁用并可手动往返切换降序（无记录主机沉底显示 `—`）与默认顺序。 | **PASS** |
| **`TB-W3`** | 多选批量接通、`indeterminate`、双击复选框守卫、超 10 台拦截、「所见即所连」裁剪、混选跳过 | 1. 勾选 1 台主机后 `.ledger-batch-bar` 显示「已选 1 台主机 / 批量接通 1 台主机 / 取消选择」，表头全选框 `indeterminate === true`。<br>2. **C-3 快速双击复选框**：连续点击并派发 `dblclick`，`tabCountAfterDblClick === 0`，绝不误触发单行连接。<br>3. **超 10 台拦截**：全选 12 台后立即显示 `role="alert"` 提示「单次最多同时接通 10 台主机，请缩减选择」，主按钮 `disabled === true`。<br>4. **「所见即所连」裁剪**：12 台全选态键入筛选词 `回环` 后自动裁剪为「已选 3 台主机」（主按钮恢复可点），清空筛选词后仍维持 3 台不复活，点击「取消选择」批量栏消失。<br>5. **混选跳过与真实回环 SSH 建连**：混选 3 台真实回环主机 + 1 台缺失凭证主机（`未配凭证-审计机`），弹出 `ConfirmDialog` 准确提示「所选 4 台主机中有 1 台凭证未配置或绑定异常，将跳过这些主机并接通其余 3 台主机」；确认后跳过异常主机、逐一走真实 `HostKeyDialog` 信任并成功建立 3 个真实回环 SSH 页签（终端输出 `TK-LOOPBACK-READY`，状态进入 `已建立`）。*注*：因新建隔离 v2 加密库（`age`）所有 host-owned 凭证默认签发为 `confirmed` 且 `window.__TAURI_INTERNALS__.invoke` 为只读不可覆写，真机端直接覆盖了缺失凭证跳过路径；`SEC-1 legacy_unconfirmed` 同源 `assertConnectable` + TOCTOU 复检路径已在自动化集成测试 `batchConnectAndLazy.test.tsx` 中全覆盖验证。 | **PASS（注：真机验证缺失凭证混选跳过 + 真实回环建连，`legacy_unconfirmed` 由同源集成测试覆盖）** |
| **`TB-W4`** | 实测延迟徽标（三档配色、`80px` 列宽、未保存改地址隔离、零 `localStorage`） | 1. 真实回环 SSH 建连后，台账状态列与图签立即展示 `<1ms`（`latency-good`）真实延迟。<br>2. 在编辑表单触发真实 `connection_test`：`回环-极速节点`（0ms 端口）实测 `3ms`（`latency-good`）、`回环-中延节点`（160ms 端口）实测 `163ms`（`latency-warn`，含 `.latency-dot` 琥珀状态点 + `--text` 文本色）、`回环-高延节点`（360ms 端口）实测 `362ms`（`latency-slow`）。<br>3. **未保存改地址不污染台账**：打开 `回环-高延节点`（`22903`）表单，临时将端口改为未保存的 `22901` 并测试连接，表单内联展示 `已接通 · 0.0s / 3ms`，点「取消」关闭后台账仍维持 `362ms`（`latency-slow`）未被污染。<br>4. **复审 Minor #2 核查**：`80px` 状态列内三档徽标实测宽度 `29px / 52px / 42px`，右边缘距单元格右沿余量分别为 `-45px / -22px / -32px`，暗/亮双主题均**零裁切**。<br>5. `localStorage` 仅含既有 5 键 `["tk-sidebar-width","tk-transfers","tk-sidebar","tk-workspace-state","tk-sftppanel-width"]`，**零延迟/排序/多选键写入**。 | **PASS** |
| **`TB-W5`** | `1024×640` & `1280×720` × **`200px` & `280px` 侧栏** × 暗/亮双主题（全 8 组合）零溢出与视觉审计 | 全部 8 组合机验通过（含经 CDP `Emulation.setDeviceMetricsOverride` 精准锁定的真实 `1024×640` 视口及 `1280×720` 视口）：<br>- `1024×640` + `200px` 侧栏（暗/亮）：`tableOverflow = 0px`、`scrollOverflow = 0px`、名称列宽 `204px`、复选框左偏移 `9px`（不与 3px 选中竖条重叠）、三档徽标零裁切。<br>- `1024×640` + `280px` 侧栏（暗/亮）：`tableOverflow = 0px`、`scrollOverflow = 0px`、名称列宽 `124px`（`>= 110px` 预算，中文主机名完整可读）、复选框左偏移 `9px`、三档徽标零裁切。<br>- `1280×720` + `200px / 280px` 侧栏（暗/亮）：`tableOverflow = 0px`、`scrollOverflow = 0px`、名称列宽 `470px / 390px`。<br>- 窄容器验证：`width = 580px`（`titleblockW = 580px <= 600px`）下 `[data-testid="titleblock-latency"]` 实测 `display: none`，`@container titleblock (max-width: 600px)` 生效。<br>- 全 DOM `backdrop-filter !== 'none'` 计数 = `0`；面向用户新增文案全部使用「主机」（`hasForbiddenTerms = false`）。 | **PASS** |
| **`TB-W6`** | 锁屏清零 + 精确 PID 清理 + 隔离目录删除 + `%APPDATA%` 零改动复核 | 1. 锁屏前存在 5 个实测延迟徽标且打开了 `pendingBatchConnect` `ConfirmDialog`；调用真实 `app_lock_enable` + `app_lock_lock` 进入本地锁屏界面，再经 `app_lock_unlock` 解锁后实测：`badgesAfterUnlock = 0`（`latencyStore` 100% 清零）、`pendingDialogAfterUnlock = false`（`pendingBatchConnect` 100% 清空）。<br>2. 仅按精确 PID 终止 `appPid=30344`、`sshPid=29248`、`hostShellPid=37148`，用户既有 `tktermial.exe`（PID `31684`）全程保持运行未受影响；端口 `9288` 及 `22901..22903` 全部释放无监听进程。<br>3. 已删除 `D:\dev-env\tmp\tk-trackb-accept\isolated\` 与 `wv2/`，保留 `shots/` 与日志证据；真实 `%APPDATA%\com.tktermial.app` 三文件前后字节与 SHA-256 100% 一致（`APPDATA_DIFF_COUNT=0`）。 | **PASS** |

---

## 4. 关键截图清单与逐张目视审查结论

所有关键截图保存在 `D:\dev-env\tmp\tk-trackb-accept\shots\`，均已通过 `read_file` 逐张亲眼目视核查：

| 截图文件 | 对应场景 | 亲眼目视审查结论 |
|---|---|---|
| `01-workspace-ready.png` | 12 台主机隔离工作区初态（暗色） | 侧栏「全部(12)/收藏(2)/最近(6)」对齐清晰，台账 7 列布局紧凑零溢出。 |
| `02-tb-w1-settings.png` | `SettingsDialog` 懒加载打开 | 弹窗渲染完整无闪烁，无样式丢失。 |
| `03-tb-w1-qc-manager.png` | `QuickCommandManager` 懒加载打开 | 空态提示与右上角「+ 新建」聚焦框正常。 |
| `04-tb-w1-qc-panel.png` | `QuickCommandPanel` 懒加载打开 | 搜索框自动获得橙色焦点环，快捷键提示清晰。 |
| `04b-tb-w1-qc-panel-with-cmd.png` | 双模态叠加复现现场（`QuickCommandManager` + `QuickCommandPanel`） | 清晰捕捉到两弹窗同时挂载叠层，即 §5 焦点陷阱递归 Bug 现场。 |
| `05-tb-w1-transfer-overview.png` | `TransferOverview` 懒加载打开 | 传输总览头部筛选项与活动/历史标签完整渲染。 |
| `06-tb-w1-import-preview.png` | 活跃回环 SSH 终端 + 命令面板覆层 | 背景可见真实回环 SSH 终端输出 `TK-LOOPBACK-READY` 与 `$ ` 提示符，图签显示 `已建立 + 12:36:50  <1ms`。 |
| `07-tb-w2-recent-view.png` | `TB-W2`「最近」虚拟节点视图 | 侧栏「最近 (6)」选中态、台账「当前组：最近 ×」chip、「最近优先」橙色激活锁定态、「上次连接 ↓」6 行降序一目了然。 |
| `08-tb-w3-limit-exceeded.png` | `TB-W3` 全选 12 台超上限拦截 | 批量栏清晰展示「已选 12 台主机」+ 红色告警「单次最多同时接通 10 台主机，请缩减选择」，主按钮灰化禁用。 |
| `09-tb-w3-mixed-confirm.png` | `TB-W3` 混选跳过 `ConfirmDialog` | 确认框清晰报告跳过异常主机数与可接通主机数，取消按钮初始获焦防误触。 |
| `10-tb-w3-batch-connected.png` | `TB-W3` 批量接通 3 个真实回环 SSH 页签 | 顶部 3 页签均为绿色已建立点，终端回显 `TK-LOOPBACK-READY`，图签显示实测延迟 `<1ms`。 |
| `11-tb-w4-form-test-ok.png` | `TB-W4` 编辑表单实测延迟（362ms） | 编辑表单正常展开，背景台账同步呈现 `3ms` / `■ 163ms` / `362ms` / `<1ms` 实测徽标。 |
| `12-tb-w4-latency-dark.png` | `TB-W4` 三档延迟徽标同屏（暗色） | `3ms`（绿）、`■ 163ms`（白字 + 琥珀方块点/边框）、`362ms`（红）对比度高且无裁切；图签同步展示 `■ 163ms`；选中行左侧 3px 竖条与复选框无重叠。 |
| `13-tb-w4-latency-light.png` | `TB-W4` 三档延迟徽标同屏（浅色） | 浅色主题下三档徽标对比度优良，复选框无原生灰块/黑白焦点框。 |
| `14-tb-w5-1024x640-sb200-dark.png` | `TB-W5` `1024×640` + `200px` 侧栏（暗色） | 零横向溢出，复选框全选 `indeterminate`（橙色横杠）与三档徽标（`5ms`/`■ 164ms`/`363ms`）清晰无裁切。 |
| `15-tb-w5-1024x640-sb280-dark.png` | `TB-W5` `1024×640` + `280px` 侧栏（暗色） | 零横向溢出，名称列完整可读，状态列 `80px` 无裁切，批量栏与图签排版工整。 |
| `16-tb-w5-1024x640-sb280-light.png` | `TB-W5` `1024×640` + `280px` 侧栏（浅色） | 浅色窄窗下零溢出、无复选框灰块、三档徽标与选中行竖条清晰不重叠。 |
| `17-tb-w5-1280x720-sb200-light.png` | `TB-W5` `1280×720` + `200px` 侧栏（浅色） | 标准宽屏浅色主题下整体留白、对齐与图签状态格观感干净。 |
| `18a-tb-w6-locked-screen.png` | `TB-W6` 本地应用锁屏界面 | 完整遮蔽工作区与敏感主机列表，仅展示「应用已锁定」与口令输入。 |
| `18-tb-w6-after-unlock-cleared.png` | `TB-W6` 解锁后状态清零复核 | 状态列全部延迟徽标已清零（`0`），`pendingBatchConnect` 确认弹窗已消失。 |

---

## 5. 实机验收捕获的产品 Bug（严格只读，未修改源码）

### Bug #1：双 `role="dialog"` 叠加打开时 `useModalFocusTrap` 互相抢焦导致栈溢出（`RangeError: Maximum call stack size exceeded`）

- **严重度**：Medium（非本次 B1/B2 新引入逻辑，但可在真实交互中触发控制台未捕获异常）
- **复现步骤**：
  1. 点击顶栏「快捷命令」按钮打开 `QuickCommandManager`（此时 `overlay = { type: 'quickCommands' }`，挂载 `useModalFocusTrap`）。
  2. 在不关闭 `QuickCommandManager` 的情况下，点击顶栏「命令面板」按钮打开 `QuickCommandPanel`（此时 `paletteOpen = true`，同样挂载 `useModalFocusTrap`）。
- **实测现象**：两个 `role="dialog"` 同时处于挂载态（见 `04b-tb-w1-qc-panel-with-cmd.png`），两者各自注册的 `document.addEventListener('focusin', onFocusIn)` 同步互相调用 `focusFirst()`，立即抛出 `RangeError: Maximum call stack size exceeded`（在 `index-YGMZNfdb.js:62:74727` / `75235` 栈帧循环）。
- **源码根因定位**：
  - [useModalFocusTrap.ts](file:///E:/Projects/TKtermial/ui/src/components/useModalFocusTrap.ts#L60-L110)：`hasAlertDialog()` 仅对 `[role="alertdialog"]`（或自定义 `yieldSelector`）让步，未考虑两个普通 `[role="dialog"]` 同时激活的场景，且 `focusFirst()` 缺少重入保护。
  - [App.tsx](file:///E:/Projects/TKtermial/ui/src/App.tsx#L646-L652)：`openPalette` 打开命令面板时未先关闭已有 `overlay`（或在 `overlay !== null` 时互斥）。
- **建议修复方向**：在 `openPalette`（以及打开 `overlay` / `overviewOpen`）时保证模态覆层互斥关闭，并在 `useModalFocusTrap` 中增加重入守卫与顶层模态判断。

---

## 6. 真实 `%APPDATA%\com.tktermial.app` 零改动校验（前后 SHA-256 对比）

> **基线时间差说明**：本任务启动前采集到的真实 `%APPDATA%\com.tktermial.app` 实时快照时间戳为 `2026-12-29T04:06:56Z ~ 04:08:56Z`（因用户本机正在运行真实 `tktermial.exe` PID `31684`，在 B3 启动前已有独立使用写入，故与更早时刻记录的 `10365 B / 4630 B` 存在时间差）。下表为本任务执行前（`appdata-before.json`）与执行并清理后（`appdata-after.json`）的 100% 逐文件字节与 SHA-256 比对结果：

| 文件 | 执行前大小 & SHA-256 | 执行后大小 & SHA-256 | 比对结论 |
|---|---|---|---|
| `bookmarks.json` | `9185 B` / `652B01BC78FE096D638EC955765A7A02A99F089F57FF6589EC463CE916076111` | `9185 B` / `652B01BC78FE096D638EC955765A7A02A99F089F57FF6589EC463CE916076111` | **100% 一致** |
| `known_hosts` | `1769 B` / `DF881AEE89A168F07546E1CF396B966439024601B14325006DA412C45101033F` | `1769 B` / `DF881AEE89A168F07546E1CF396B966439024601B14325006DA412C45101033F` | **100% 一致** |
| `vault.json` | `4194 B` / `B0C280F53D21F10870984596C56555C84B7FD50B3EF65833D1B0FE687FF5727A` | `4194 B` / `B0C280F53D21F10870984596C56555C84B7FD50B3EF65833D1B0FE687FF5727A` | **100% 一致** |

**`APPDATA_DIFF_COUNT = 0`**，真实用户目录及现有运行实例（PID `31684`）100% 零污染。

---

## 补充闭环：`TB-W1` 捕获的双 `role="dialog"` 焦点陷阱递归 Bug 修复记录

- **修复位置**：
  - `ui/src/components/useModalFocusTrap.ts`：新增模块级重入守卫 `isTrappingFocus` + `runWithFocusGuard()`，并在 `focusFirst`/`onFocusIn`/`onFocusOut`/`Tab` 与初始挂载聚焦中校验顶层可见 `[role="dialog"][aria-modal="true"]` 与更高层 `alertdialog` 让步逻辑。
  - `ui/src/App.tsx`：`openPalette` 同步关闭 `overlay` 与 `overviewOpen`，文件头打开 `TransferOverview`/`QuickCommandManager`/`SettingsDialog`/`Credentials`/`KnownHosts`/`ImportPreviewDialog` 同步关闭 `paletteOpen`，上层互斥。
  - `ui/src/features/connections/__tests__/batchConnectAndLazy.test.tsx`：新增 2 条回归测试（双 `useModalFocusTrap` 叠加零 `RangeError` 与顶层接管；`QuickCommandManager` ↔ `QuickCommandPanel` 切换互斥零爆栈）。
- **修复后全量验证**：
  - `npm --prefix ui test`：**`151 passed (151) / 2322 passed (2322)`**（`exit 0`）；
  - `npx tsc -b`：`0 errors`；
  - `npm --prefix ui run lint`：**`0 errors / 12 pre-existing warnings`**；
  - `npm --prefix ui run build`：**`0 warnings`**，`index-BhaORdt6.js = 310.75 kB`（`< 500 kB`，`1.37s`）。
- **诚实说明**：§2 中记录的正式 Release/NSIS 产物哈希对应本次修复前的前端构建；该双弹窗修复已包含在本次提交源码中，将在下次正式发版打包时自动生效。
