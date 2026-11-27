# TKtermial 平台地基清单

- 日期：2026-11-24（2026-11-25 更新 F5 Task 0 收口；2026-11-26 新增数据操作/Gate G0；2026-11-27 Gate G0 关闭并发布 v0.1.0）
- 适用：Windows（当前交付）、Android（后续首版完整对齐）
- 规范来源：`docs/ops/review-checklist.md` D；技能 `project-lifecycle/references/bootstrap.md` C
- 用途：主流程、平台基础、入口、安全/恢复的逐项现状与阻塞项；地基缺口不得进 backlog。

## 清单

| 项目 | 目标平台事实 | 当前能力 | 缺口 | 验证方法 | 通过判据 | 证据 | 状态 | 对应 Task |
|---|---|---|---|---|---|---|---|---|
| 主流程入口 | Windows：连接主机→终端→文件→传输→运维 | SSH/终端/SFTP/传输闭环已实机通过 | 无（M2b/c/d 未完成，不属地基缺口） | 真实主机连接、终端输入、SFTP 上传下载 | 主流程可端到端完成 | `docs/plans/m2a-report.md`、F1-F3 报告 | ✅ | M2a/F1-F3 |
| 文件系统根/盘符 | Windows 所有固定卷；存在 D/E 时逐一可达 | C/D/E/F 全部枚举并打开；菜单与实际固定卷一致；根上级禁用、当前盘符 aria-current、选择回焦、D 子目录逐级返回通过 | 无（入口：主机会话的大窗口本地栏；侧栏计划改为远端单栏，不显示本地栏；本机 shell 不提供文件栏） | 实际枚举并打开所有固定卷；打开非系统盘 | 每个固定卷可达；权限拒绝有提示 | `.superpowers/sdd/2026-11-24-file-management-f5/task-0-acceptance.md`、`f5-t0-02/03` 截图 | ✅ | F5 Task 0；入口调整见 Task 5b |
| 路径输入 | 可编辑绝对路径、UNC、无效路径错误 | `D:\`/`D:/`、无效/空/相对/盘符相对、权限拒绝、设备命名空间、UNC 归一/子目录均通过；有效 UNC 根 24 项含 `init`；离线 UNC 10.7s 明确超时、IPC 探针 2–4ms 全程可用；280/520 输入 130/189px，无溢出；错误保留当前目录/选择，Esc 恢复 | 无（有效但很慢的共享可能误超时，记录 F5 Task 2 分页/超时策略） | 输入 `D:\dir`、UNC、无效路径；离线 UNC 测 IPC；280/520px | 成功导航；失败保留当前目录；IPC 不冻结；窄栏可输入 | `.superpowers/sdd/2026-11-24-file-management-f5/task-0-acceptance.md` R3 复测、`f5-t0-r3-01..06`、`F5T0-R3` | ✅ | F5 Task 0（63c9fa6） |
| 入口可达 | 文件栏入口在主界面可见 | 本地/远端文件栏、目录树入口可见 | 无 | 从主界面按用户路径进入 | 入口可见且可操作 | F4 验收 A6/D8 截图 | ✅ | F4 |
| 设置页/配置入口 | 文件头设置入口可打开应用内设置 | 入口已启用；应用内单列设置页含外观/终端/下载/历史/关于，下载目录可写探测、历史共享 store；代码评审 Approved（d01d069..1848e59） | **待 Task 6 实机像素/IME/长路径/焦点复核**；传输并发/带宽/SHA256 属 Task 5-2/5-3 | 点击设置；五个分区读写；关闭回焦；深度主题 | 设置入口可用、持久化、无假开关 | `.superpowers/.../task-5-settings-direction.md`；提交 d01d069/dd3a0c6/1848e59；测试 1170/66 | ⚠️（代码完成，待实机） | F5 Task 5-1 / Task 6 |
| 主窗口布局/最小尺寸 | 主窗可缩放；内容区不得被侧栏/文件栏挤到 0 | 代码已修：fit 控制器防 0 宽/退化尺寸 + 80ms debounce + PTY 20×5 二次守卫；文件栏 280–640 按父容器 clamp；主窗 1280×720/min 1024×640；≤260px 容器查询隐藏元数据。代码评审 Approved（18df61a..e09a7fc），尚未真实窗口复测 | **待 Task 6 实机验证**：最大化/还原/全屏、280px 视觉、125% 缩放、80×24 SIGWINCH、双徽标裁剪 | 主窗 1024/1366/1440/1600，侧栏 280/520/640，文件栏收起/展开，最大化/还原/全屏往返 | 内容区不重叠、终端保留最小空间、文件栏宽度按可用空间 clamp、PTY 不收到退化尺寸 | 用户截图；`.superpowers/sdd/2026-11-24-file-management-f5/resize-diagnosis.md`；代码提交 18df61a/02ef8cd/e09a7fc；测试 1059/60 | ❌（代码已修，待实机） | F5 Task 5a / Task 6 |
| 浅色主题可读性/原生控件 | 浅色下文字/边界/禁用/焦点可辨；不出现原生黑白焦点框/灰块 | 全局审计（a9f4454，2204 文本/52 截图）：文字均 ≥4.5，但 `--line` 1.38–1.70、`--disabled` 文字 1.85–2.29、`--font-note` 回退 FangSong、台账原生黑焦点框、图签名称格 38px、原生 checkbox accent <3、全局禁用灰块 | **审计 Important 7 项**；全局 token/组件修复中 | 浅/深逐屏截图 + computed contrast + 平台字体；修复后复测 | 边界 ≥3、禁用文字 ≥3.5、焦点 ≥4.5 对 sel、运行性 12px 用 UI 字体、图签不竖排 | `.superpowers/sdd/2026-11-24-file-management-f5/global-light-audit.md`、审计截图（仓库外） | ⚠️（全局修复中） | 全局浅色修复 / Task 6 |
| WebView 原生界面边界 | 桌面应用不出现浏览器权限/自动填充/原生浏览器快捷键 | Tauri 内剪贴板不回退 Web API；全局 input autocomplete/spellcheck/autocorrect 关闭；autofill 伪元素中和；浏览器加速键只 preventDefault 不阻断终端；noValidate 补齐 | **真实 WebView2 终端 Ctrl+R/P/U/N/T/W/F 传播、clipboard 插件失败、原生 autofill 外观待 Task6** | 真实窗口键盘/剪贴板/自动填充/长按 | 无原生权限/自动填充弹层；终端业务键仍到达 PTY | `ui/src/platform/nativeInput.ts`、`browserChrome.ts`、clipboard tests | ⚠️（代码完成，待实机） | UI 修复 / Task 6 |
| 文件选择/系统拖拽 | Windows 资源管理器拖入/拖出 | 面板内拖拽可用；系统级拖入/拖出未实现 | 非地基增强（不阻塞当前主流程） | F5 Task 3 | 按 F5 计划 | F5 计划 | ⚠️ 非阻塞 | F5 Task 3 |
| 键盘/输入法 | Windows 键盘/IME；终端快捷键 | 终端、树、面板键盘路径已验 | Android IME 未验 | F4/F3 键盘用例；Android Phase 4 | 键盘可完成主流程 | F4 D6/D7；F3 | ✅ Windows / ⚠️ Android | Phase 4 |
| 本地链接类 | Windows junction/symlink 不穿透 | F4 Task 2 已识别并跳过；`create_dir_all` 拒绝穿透 | 无（按当前范围） | F4 验收 B/E | 链接不作为目录递归 | F4 报告 | ✅ | F4 Task 2 |
| 远端 symlink | SFTP 元数据含链接类型 | `RemoteEntry` 无 `is_symlink`；链接目录可能按目录展示/递归上限兜底 | **远端链接类型不可判定** | 测试主机创建链接目录/文件 | 不递归跟随；可见标识 | F4 报告已知限制 | ⚠️ | F5 Task 4 |
| 权限/错误恢复 | 权限拒绝有提示与重试 | F4 上传/下载失败保留选择、可重试 | 无（按当前范围） | F4 验收 B2/B4 | 失败可恢复 | F4 报告 | ✅ | F4 |
| 安全/恢复 | 指纹/凭证/传输/删除可恢复 | S0-S7、M2a、F1-F4 已验 | Android Keystore/后台未验 | 见各报告；Android Phase 4/5 | 失败有可执行恢复入口 | `docs/ops/operation-chain-resilience-review.md`、各报告 | ✅ Windows / ⚠️ Android | M1/M2a/F |
| 数据操作/凭证生命周期 | 创建/解锁/修改主口令/备份/恢复/重建/迁移/升级/卸载/崩溃恢复 | G1 后端策略/错误/迁移/轮换/唯一 tmp/schema（ff739f5）；G2 备份重建/书签引用清理（43667d0）；G3 解锁与修改主口令 UI（af24be9）；G4 单实例（23ecad6）；G5 真实窗口与 Task 8 安装/升级/卸载保留均 PASS | 无发布阻断；未覆盖项：孤儿凭证手动清理真实窗口、loading/status-error 截图（见验收报告第 4 节） | 资产/操作/写路径/失败矩阵；真实窗口；安装/升级/卸载 | 每个应有操作有入口、原子写、确认、备份、恢复、测试 | `.superpowers/.../audit-unlock-key.md`、`audit-vault-modify-paths.md`、`docs/plans/2026-11-26-release-acceptance.md` | ✅ | G1-G5 / Task 8 |
| 更新/安装/恢复 | Windows 检查/下载/签名/安装/重启/失败回退 | updater 配置（requireSignedVersion）、更新客户端/UI、启动检查、跳过/恢复、签名拒绝、成功升级、无降级、自动检查开关、离线错误重试均实机 PASS | 无发布阻断；未覆盖：downloading 瞬态截图、任务栏截图（环境）、loading/status-error 截图、物理 Alt+F4、SFTP 文件栏 CSP、200% DPI/窄窗、孤儿凭证手动清理（见验收报告第 4 节） | 设置关于、启动提示、真实安装/升级、签名篡改 | 入口可见；签名失败拒绝；旧版本与数据保留；升级卸载数据保留 | `docs/plans/2026-11-26-release-acceptance.md`；Task 2/3/4/8 | ✅ | Task 2/3/4/8 |
| 网络/重连 | Windows 弱链路/断线 | keepalive、重连、传输暂停恢复已验 | 无 | M2a T14/T16、F3 | 断线可恢复 | `docs/plans/m2a-report.md` | ✅ | M2a |
| Android 平台基础 | Keystore/SAF/后台/局域网/IME | 未开始 | Phase 4 验证前未知 | Tauri Android 限时验证 | 关键项通过或切换 Kotlin/Compose | Phase 4 报告 | ⚠️ 未开始 | Phase 4/5 |

## 当前阻塞

1. **全局浅色主题修复（Important）**：审计确认文字对比达标，但 `--line`/`--disabled`/字体回退/原生焦点/图签布局/原生 checkbox 存在全局缺陷；tokens/组件修复完成并逐屏复测前不得宣称浅色收口。设置页局部修复不代表全局完成。
2. **F5 Task 6（设置页/全局 UI 实机）**：设置页代码已完成（外观/终端/下载/历史/关于；入口、焦点、可写探测、共享 store），但真实 WebView2 像素、IME Esc、长路径、200% 缩放、alertdialog 叠放与关闭回焦仍待 Task 6；未实机不得宣称 ✅。传输并发/带宽/SHA256 由 Task 5-2/5-3 补齐后再入设置页。
2. **F5 Task 5a（主窗口布局/resize）**：代码已修（fit 守卫/文件栏 clamp/主窗最小尺寸/窄栏），真实窗口最大化/还原/全屏、280px 视觉与 125% 缩放待 Task 6；未实机不得宣称 ✅。
3. **F5 Task 4（远端 symlink 元数据）**：链接类型不可判定；F5 完成前不得以“已识别 symlink”宣称。按 F5 门禁处理。
4. **F5 Task 2（本地异步枚举/分页）**：`local_scan_parts`、`local_delete_parts`、`local_create_dir` 仍同步；有效但很慢的共享可能被 10s 误超时；`read_dir` 部分失败无 partial 提示。属 F5 范围，不阻塞 M2 的盘符/路径地基。
5. **Android 平台基础**：Phase 4 前未知；不得以 Windows 结论替代。

已关闭：Gate G0 开屏秘钥数据操作缺口（2026-11-27）。G1-G5 后端/UI/单实例/真实窗口与 Task 8 安装、更新、签名拒绝、卸载重装数据保留均 PASS，证据见 `docs/plans/2026-11-26-release-acceptance.md`。v0.1.0 已发布。

## 平台红队

- 平台阶段验收前由 fresh 只读代理以首次使用者身份走主流程；主动尝试所有固定卷（含 D/E 时）、可编辑路径、UNC/网络盘、权限拒绝、隐藏文件、键盘/IME、文件选择器、后台/断网。
- 红队只输出可完成路径与 Foundation gap（复现步骤、期望/实际、证据）；不得以 brief 范围/backlog 拒绝。
- F4 的本地盘符缺口即为缺少平台红队的实例；后续 F5/Android 阶段必须执行。

## 更新规则

- 每次地基能力变化更新本表，并将 `Foundation gate: 本文件路径 + 逐项 verdict + 证据` 写入对应 SDD ledger。
- 状态只用 ✅ / ❌ / ⚠️；⚠️ 必须附复查命令、执行输出、证据、独立复查人与结论；未闭环不得 PASS。
- 只有增强、未来平台、可选性能、视觉打磨可进 backlog；本表 ❌/⚠️ 不得移入 backlog。
- 术语与范围遵循 `docs/design/design-spec.md` 与用户确认。