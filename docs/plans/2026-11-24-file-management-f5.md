# 文件管理 F5：搜索、性能、系统拖拽与权限

## Goal

在 F4 的文件浏览、多选、递归与目录树基础上，补齐本地盘符/路径导航、名称过滤、隐藏文件开关、大目录性能、系统资源管理器拖入/拖出、远端权限与 symlink 展示、可选 SHA256 校验、带宽/并发设置；保持既有传输、选择与冲突语义不回归。

**优先修正（2026-11-24）**：本地浏览器当前从 `homeDir()` 起步，只有当前盘符根的面包屑与目录行，没有盘符枚举或路径输入，Windows 用户无法从文件栏进入 D/E 等盘。该项是文件管理地基缺口，不是普通 backlog：提升为 F5 Task 0，F4 验收后立即实施，未完成不进入 M2。

## Architecture

- **过滤**：本地/远端浏览器各自维护当前目录的名称过滤与隐藏文件开关；状态按 `contextKey` 隔离；过滤只影响呈现，不改变底层列表、选择集与传输任务。隐藏条目被过滤时若仍处于选择集，先清选择再隐藏，避免对不可见条目执行批量操作。
- **性能**：列表采用固定行高虚拟滚动（窗口化渲染 + overscan）；键盘导航、选择、滚动恢复按完整列表索引工作。`local_list_dir` 改为异步命令，文件系统枚举放入 `spawn_blocking`；远端列表沿用异步，必要时增加分页/上限提示。
- **系统拖拽**：接入 Tauri 窗口文件拖放事件，与现有内部 HTML5 拖拽分流。拖入只接受真实文件系统路径，按当前远端路径入队；目录递归复用 F4 的展开逻辑；冲突复用既有冲突队列。拖出先做能力验证，可行则实现，不可行提供“在资源管理器中显示”替代并登记后置。
- **权限**：远端 POSIX mode 展示与 chmod；本地 Windows 只读属性展示/切换；属主只展示，不实现 chown/ACL 修改。symlink 目标不作为默认跟随对象；目录删除失败提供对账入口。
- **校验与限速**：SHA256 完成校验默认关闭，可按任务/全局开启；带宽限制与并发数可在设置中调整，默认并发 3，限制范围有上下界。
- **安全**：系统拖入路径只作为本地源，不自动信任；路径安全、链接类跳过、目标目录归属、主机作用域沿用 F4 约束。

## Spec

- `docs/plans/2026-11-23-file-management-backlog.md` F5。
- 既有 `LocalBrowser`/`RemoteBrowser`/`DualPane`/`transferApi`/`transferStore`/`src-tauri/src/local_fs.rs`/`transfers.rs`。
- 术语“主机”，无原生消息弹窗；文件选择器仅用于选文件/目录。

## Global Constraints

1. 过滤/隐藏开关按 contextKey 隔离，不写全局设置；过滤不得改变选择集与传输目标。
2. 虚拟滚动不得改变排序、选择、键盘、滚动恢复、目录树导航与批量结果；大目录不得一次性渲染全部行。
3. 本地目录枚举不得阻塞主线程；错误必须可重试，不得把失败显示为空目录。
4. 系统拖入必须走既有入队、冲突、递归、路径安全与主机作用域；不得绕过确认或自动覆盖。
5. 权限修改必须确认并显示目标/权限；远端不支持时明确失败，不静默成功；symlink 不默认跟随。
6. SHA256 默认关闭；开启后失败必须使任务失败并保留可恢复信息；带宽/并发设置不得突破安全边界。
7. F5 未实机验收不得 PASS；大目录、系统拖拽、权限失败与 symlink 必须有真实证据。
8. 不改变 F1-F4 的窗口、历史、隔离、批量、递归、树语义；既有测试不回归。

## Review Focus

- 过滤：大小写、中文/空格、隐藏文件、目录/文件混合、排序组合、全选、批量目标、路径变化清空。
- 性能：1k/10k/50k 条目滚动、键盘、选择、滚动恢复、内存、首屏时间；本地枚举阻塞与错误。
- 系统拖拽：内部/外部拖拽分流、目标路径、目录递归、冲突、空路径、无效会话、拖出能力与替代入口。
- 权限：mode 解析/显示、chmod 参数校验、失败提示、只读属性、symlink 目标、目录删除失败对账。
- 校验/限速：默认关闭、开启后的成功/失败、取消/暂停、并发上下界、带宽边界。
- UI：窄栏 280–520px、50/50、深浅主题、键盘/aria、无原生消息框。

## Task 0: 本地盘符与路径导航

**Files:** `LocalBrowser.tsx`、`commands.rs`、`local_fs.rs`、i18n/CSS、测试。
- 新增 `local_list_roots`：Windows 用 `GetLogicalDrives` 枚举可用盘符（不可用盘不返回）；非 Windows 返回 `/`；不跟随链接、不访问网络路径。
- 本地工具栏增加盘符/“此电脑”选择与可编辑路径输入：选择盘符、输入 `D:\dir` 或 UNC 路径后 Enter 导航；非法/不可读路径显示错误并保留当前目录；Esc 取消输入。
- 面包屑保持现有行为；盘符根可回到盘符列表；按 contextKey 持久化路径；切换会话/路径不串用。
- 测试：盘符列表、路径输入合法/非法/空、UNC（能解析则解析，不能则明确错误）、根/父级、context 隔离、既有导航/选择/批量回归。
- Commit `feat(ui,app): local drive and path navigation`.

## Task 1: 名称过滤与隐藏文件

**Files:** `sftpViewContext.ts`、`LocalBrowser.tsx`、`RemoteBrowser.tsx`、`src-tauri/src/local_fs.rs`、`commands.rs`、i18n/CSS、测试。
- 过滤输入、清空、Esc；隐藏文件开关；按 contextKey 持久化；过滤在排序前应用；空态。
- 目录切换清空名称过滤、隐藏开关保留；刷新/重试不清空过滤（控制器裁定）。
- 隐藏定义：本地 Windows HIDDEN/SYSTEM 属性或点文件，非 Windows 点文件；`LocalEntryDto.is_hidden` 透传；远端点文件前端判定。
- 默认显示隐藏文件以保持既有行为；选择集与不可见条目处理；全选只作用于可见条目；批量目标按可见选择。
- 测试：过滤大小写/中文/空格、隐藏文件、排序组合、选择清理、context 隔离、Rust hidden 标记。
- Commit `feat(ui): file name filter and hidden toggle`.

## Task 2: 大目录虚拟滚动与本地异步枚举

**Files:** `LocalBrowser.tsx`、`RemoteBrowser.tsx`、`src-tauri/src/commands.rs`、`local_fs.rs`、测试。
- 固定行高窗口化；overscan；滚动恢复；键盘按完整索引；选择/批量/树导航不回归。
- `local_list_dir` 已在 Task 0 改为 async + `spawn_blocking` + 10s timeout；Task 2 复核超时/分页/误超时取舍，必要时调整。
- 同风险同步命令纳入：`local_scan_parts`、`local_delete_parts`、`local_create_dir` 改为 async/`spawn_blocking` 或明确超时隔离，避免离线 UNC/断开映射盘阻塞命令线程。
- `read_dir` 单项失败当前跳过并记录；评估 partial 标记/用户提示，避免“成功但不完整”被误当完整列表。
- 测试：1k/10k 条目渲染行数、滚动、键盘、选择；阻塞调用不冻结；错误；超时/部分失败。
- Commit `perf(ui,app): virtualized file lists and async local listing`.

## Task 3: 系统资源管理器拖入/拖出

**Files:** 两浏览器、`DualPane`、Tauri 窗口事件接线、`commands.rs`（reveal）、`transferApi`、i18n、测试。
- 先 spike：Tauri 2 `onDragDropEvent` 拖入能力；文件拖出能力若需未审计插件/原生依赖，不新增，改用本地文件“在资源管理器中显示”替代并记录远端拖出限制。
- 拖入主窗口：OS 真实路径、目录递归、冲突、目标当前远端路径、无效会话提示；与内部 HTML5 拖拽分流；popout 当前 `disable_drag_drop_handler()`，不支持需记录。
- 拖出：无文件拖出 API 时不伪造；本地文件 reveal；远端需先下载本地副本；不得拖出 `.part`/未完成任务。
- 测试：事件分流、坐标/落点、目标拼接、目录递归、冲突、空路径、无效会话、fallback 路径校验；实机验收 Task 6。
- Commit `feat(ui,app): system drag in/out with safe routing`.

**Task 3 实施记录（2026-11-25）**：
- Spike 结论：Tauri 2 核心无文件拖出 API（`window.startDragging()` 只是窗口拖动）；社区 `tauri-plugin-drag` 等需新增原生依赖，未采用。拖出以“在资源管理器中显示”（Windows `explorer.exe /select,`）替代，非 Windows 明确不支持；远端文件仅在有完成下载记录的本地副本时可 reveal。
- 平台冲突（已获控制器批准）：Windows 上 `dragDropEnabled: true`（`onDragDropEvent` 真实路径的前提）会替换 WebView2 的 IDropTarget，使页内 HTML5 DnD 在 dragstart 后不再派发 dragover/drop。因此主窗口改为 `dragDropEnabled: true`，内部跨栏拖拽由 HTML5 DnD 改为 Pointer Events 自实现（payload/目标目录/冲突语义不变），以同时保留系统拖入与内部拖拽。
- popout：保持 `disable_drag_drop_handler()`，**不支持系统资源管理器拖入**（内部 Pointer 拖拽可用）；不得声称两窗口均支持。
- 未在 Task 3 单测覆盖真实 Explorer 拖入/拖出；由 Task 6 实机验收。

**Task 3 修复 R1 记录（2026-11-25）**：
- 系统拖入目标固定为“当前远端路径”（计划原文），不再按目录行改目标；内部 Pointer 拖拽仍保留 Task 9 的目录行目标语义。
- popout 远端 reveal：选择**禁用并提示回主窗口操作**（popout 不加载主窗下载历史，读取历史会产生假阴性）；主窗 reveal 要求下载历史 `hostId` 与当前主机严格一致（null 同样限定）。
- 特殊文件：`local_probe_entry` 对非目录/非链接强制 `file_type().is_file()`，FIFO/字符/块设备返回 `unsupported-file-type` 并跳过；本地列表/递归遍历增加 `is_file` 并跳过特殊文件。
- Pointer 拖拽：记录 pointerId、对拖拽源 setPointerCapture、处理 lostpointercapture；窗口 pointerleave/pointerout/blur/第二指针/buttons=0 取消；释放只认主键与同一 pointerId。
- 不做的项（后续/验收记录）：系统上传与 F4 批量上传约 100 行递归逻辑重复，留后续抽取；Explorer 含空格路径整参数解析由 Task 6 实机确认（逗号限制保留）；无拖动自动滚动由 Task 6 记录；文件栏收起时 OS 拖入静默消费不扩全局提示。

**Task 3 修复 R2 记录（2026-11-25）**：
- 特殊文件消费补齐：本地直选批量上传过滤 `is_file=false` 并计入 `special`；内部 Pointer 拖拽源侧拒绝特殊文件/链接，载荷带 `isFile`/`isSymlink`，远端守卫二次拒绝（旧载荷 undefined 兼容）；F4 目录递归累计 `tree.special` 并在批次详情显示“跳过特殊文件 N”。
- Pointer：拖拽期间任何新 pointerdown（含同一 pointerId）取消。
- 系统上传：`setBatchBusy(true)` 与处理体同一 `try/finally`；catch 尽量补登记已入队请求，提示按起始目录守卫。
- Windows 去重键先统一 `/`→`\` 再小写；POSIX 保持大小写/分隔符敏感。
- popout 拖放兜底仅对 `dataTransfer.types` 含 `Files` 的拖放 preventDefault；文本拖放不拦截；非法参数弹窗同样有文件拖放兜底。
- 仍不做的项：递归上传复制抽取、Explorer 空格/逗号路径、无自动滚动、文件栏收起静默消费（均按计划记录，Task 6 或后续处理）。

## Task 4: 远端权限、symlink 与删除对账

**Files:** `core/src/ssh/sftp.rs`、`core/src/ssh/mod.rs`、`commands.rs`、`local_fs.rs`、`RemoteBrowser.tsx`、`LocalBrowser.tsx`、`transferApi.ts`、i18n/CSS、测试。
- `RemoteEntry` 增加 mode/is_symlink/uid/gid（兼容旧夹具）；list/stat 映射；权限字符串/属主展示；`remote_chmod` 0..=0o7777 校验。
- 本地 `is_readonly` 与 `local_set_readonly`；只读徽标/切换；属主只展示远端，不 chown。
- 远端链接可识别；目录树/递归下载不跟随；远端目录删除失败刷新对账、重试/关闭。本地浏览器无通用删除，不新增；仅 `.part` 清理保留。
- 测试：mode/symlink/uid/gid、chmod 合法/非法/服务器拒绝、只读成功/失败、链接不递归、删除失败对账。
- Commit `feat(core,ui): remote permissions and delete reconciliation`.

## Task 5: 设置页、可选 SHA256 与带宽/并发

**Files:** `App.tsx`、新增 `ui/src/features/settings/*`、`TerminalView.tsx`、`transfers.rs`、`commands.rs`、`transferApi.ts`、`transferStore.ts`、i18n/CSS、测试。
- **设置页壳**：启用文件头 Settings 按钮；应用内全屏/抽屉式设置页（无原生窗口/消息框），Esc/关闭/焦点陷阱，44px 触控目标，深浅主题。
- **实施拆分（2026-11-25）**：5-1a 终端/下载 store、Rust 可写探测、历史范围共享（d01d069）；5-1b 单列参数表设置页、入口、i18n/CSS、焦点协议（dd3a0c6..1848e59，Approved）；5-2 传输并发 1–5（5e112f5，Approved）；5-3a 全局带宽限制（adc2a11，Approved）；5-3b SHA256。设置页代码完成，真实像素/IME/长路径/alertdialog 叠放留 Task 6。5-3a 真实链路吞吐、首块突发与 set_limit 即时性留 Task 6。
- **顺序调整（2026-11-25）**：5-1/5-2 后先做 Task 5b（侧栏单栏、大窗口双栏、下载到默认目录、窄栏容器查询），再回 5-3；F5 总范围不变。
- **外观**：主题 dark/light，与文件头现有切换共用同一 store。
- **终端**：字号（有限范围）、光标闪烁；TerminalView 运行时更新，不重建终端/不丢回放与滚动。
- **传输**：并发 1–5（默认 3）、带宽限制、SHA256 默认关闭、历史保留 30 天/200 条；复用/统一现有 transfer history 设置，不产生第二真相。
- **下载目录**：默认系统下载目录，可改为任意本地绝对目录；路径输入 + 校验（必须是可写目录），不新增原生文件选择依赖；侧栏单栏下载使用该目录。
- **关于**：应用版本、许可摘要；不展示凭证/真实主机。
- 只提供已支持设置；未实现的终端/同步项不放假开关。
- 设置持久化：现有主题/历史键保持兼容；新增传输/终端设置走明确 store；为后续同步保留可枚举的键。
- SHA256 完成校验失败置 failed 并保留恢复信息；并发/带宽边界校验；非法值拒绝。
- 测试：设置页入口/键盘/焦点/关闭、主题/终端即时生效、并发/带宽/SHA256/历史保留/下载目录持久化、非法值、重启恢复、既有传输回归。
- Commit `feat(ui,app): settings page and transfer limits`.

## Task 5a: 文件栏宽度与 resize 渲染稳定性

**Files:** `SftpPanel.tsx`、`App.tsx`、`src-tauri/tauri.conf.json`、`virtualList.ts`、`LocalBrowser.tsx`、`RemoteBrowser.tsx`、`SftpPopout.tsx`、CSS、测试。
- 根据独立诊断报告修复“主窗小窗→最大化/全屏后整页布局重叠”；不得只用 CSS 掩盖，需区分 DOM flex/grid 溢出与 WebView2 compositor 旧帧。
- **诊断结论（2026-11-25）**：顶层层叠与文件列表重复未复现；实际缺陷是窗口动画期间终端宿主出现 0 宽中间帧，`FitAddon.fit()` 生成约 1 列并立即 `session_resize` 到 PTY，远端 shell 按 1 列重绘后缓冲固化。修复必须阻止 0 尺寸/退化列行 fit，并合并 resize 事件只发送稳定尺寸；`term.onResize` 发 PTY 前再加 `cols>=20/rows>=5` 守卫。
- **侧栏宽度**：最大宽度从 520px 提高到 640px，按可用内容区 clamp：`max(280, min(640, 可用宽度 - 480))`；父容器不可测时用 640。不能无条件 640 把终端挤到 0；280px 最小宽度保留。持久化用户期望宽度，小窗临时压缩、窗口变宽后恢复。
- **主窗最小尺寸**：主窗默认 1280×720（适配 1366×768 工作区），`minWidth: 1024`、`minHeight: 640`；双栏每侧 ≤260px 时用容器查询隐藏大小/时间/权限列，保证名称列可用。
- 文件栏增加/收起后触发列表重测；虚拟列表 `ResizeObserver`、scrollTop/padding、DOM 行数/重复路径需在 resize 往返中稳定。
- popout 最小 720×480 与最大化/还原路径同验；popout 双栏不受主窗 clamp 影响。
- 单栏 Task5b 依赖本任务：先保证主窗与单列表 resize 稳定，再切布局。
- 测试：主窗 800/900/1366/1440/1600、侧栏 280/520/新最大值、文件栏收起/展开、最大化/还原/全屏往返、虚拟 start/end/padding/DOM 行数/重复路径；真实窗口验收 Task 6。
- **实施记录（2026-11-25，18df61a..e09a7fc，Approved）**：fit 控制器 + 80ms debounce + PTY 20×5 二次守卫；文件栏 280–640 按父容器 clamp；主窗 1280×720/min 1024×640；≤260px 容器查询隐藏元数据。R1 修拖拽基准（当前渲染宽度起算）、窄栏 hover 名称、只读徽标裁剪、初始 PTY 尺寸兜底与 fitNow disposed；R2 补 RO/repaint 全部 fit 路径接线测试与基础省略号 mutation。真实窗口、125% 缩放、80×24 SIGWINCH、双徽标裁剪留 Task 6。
- Commit `fix(ui): file pane width and resize rendering`.

## Task 5b: 侧栏单栏、大窗口双栏

**实施记录（2026-11-25，943e0ee，Approved）**：主窗 `SftpPanel` ready 只挂 `RemoteOnlyPane`（`data-side=remote`、`file-pane` 容器；单栏 ≤300px 行降级，双栏 260px 不变）；远端下载目录经 `local_check_writable_dir` 探测，失败显示 notice + 打开设置；系统拖入上传保留；`RemoteBrowser.internalDragEnabled=false`；popout 缺省 dual 全部保留。真实拖入/下载/280–320 视觉留 Task 6。

**入口修复 R1（2026-11-25，8b40381）**：用户实测“小窗文件没有下载功能”。原实现只有选择模式批量路径，浏览态无可发现入口；现单栏文件/目录行内提供“下载”、右键“下载”、文件双击下载，复用 `runDownloadEntries` 的递归/冲突/路径安全/提示；双栏不启用；下载目录不可用/批量中禁用。测试按访问名断言浏览态入口，不只断言 job。首次使用者入口走查写入 UX/review checklist 与 acceptance template。

**Files:** `SftpContent.tsx`、`SftpPanel.tsx`、`DualPane.tsx`、`LocalBrowser.tsx`、`RemoteBrowser.tsx`、`SftpPopout.tsx`、`transferApi.ts`、设置/下载逻辑、i18n/CSS、测试。
- 侧栏（`SftpPanel`）只渲染远端单栏：远端路径/过滤/隐藏/权限/批量/队列；不渲染本地栏、不做内部跨栏 Pointer 拖拽。
- 侧栏上传：系统资源管理器拖入远端（已有）；本地选择上传不再在侧栏提供，改由大窗口双栏完成。
- 侧栏下载：远端文件/目录下载到 Task 5 的默认下载目录；冲突策略/队列/历史照旧；目录默认目录不存在/不可写时提示并引导设置，不静默改路径。
- 大窗口（`SftpPopout`）保留本地/远端双栏：本地盘符/路径导航、内部 Pointer 拖拽、本地只读/reveal、跨栏上传下载。
- 共用 RemoteBrowser/队列/冲突；不复制远端逻辑；侧栏宽度沿用 Task 5a 的 280–640 clamp（单栏占满，不再 50/50）。
- 单栏外层必须继续作为 `file-pane` 容器（`container-type: inline-size`），使 280px 单栏也命中 Task 5a 的 `@container file-pane (max-width:260px)` 行降级。
- 测试：侧栏无本地栏/无内部拖拽、远端全宽、默认目录下载、目录无效提示、popout 仍双栏且本地盘符/内部拖拽可用；既有过滤/隐藏/权限/队列/虚拟滚动/系统拖入回归。
- Commit `refactor(ui): single-pane sidebar, dual-pane popout`.

## Task 6: 实机验收

- 隔离实例与测试主机；1k/10k（必要时 50k）大目录、过滤/隐藏、系统拖入/拖出、权限成功/失败、symlink、SHA256、带宽/并发、设置页、下载目录、窄栏/主题、清理。
- 侧栏单栏/大窗口双栏：侧栏仅远端、无本地栏/内部拖拽；浏览态单文件/目录行内下载、右键下载、文件双击下载均可用并落到默认目录；下载目录无效提示；popout 本地盘符/路径、内部 Pointer 拖拽、本地只读/reveal、跨栏上传下载；侧栏 280/520/640 与 popout 双栏均验。
- 入口可见性：每个主能力在默认浏览态或右键菜单可直接找到；只存在于选择模式/隐藏菜单的入口按 Important 处理；测试必须按可访问名称断言入口并执行。
- 虚拟滚动专项：真实 `ResizeObserver`/非零 clientHeight 路径；滚动尾部/刷新恢复/过滤后 clamp；行复选框滚出窗口的焦点损失与窗口外行不可 Tab 达（记录，不冒充键盘全量可达）；拖动中自动滚动是否中止拖拽。
- 本地异步/容错：`local_list_dir` 10s 误超时取舍、`local_scan_parts` 超时、`local_delete_parts`/`local_create_dir` 慢操作；`read_dir` 单项失败导致列表可能不完整，报告必须提示、不得宣称完整；过滤到 0 行后清除过滤的滚动位置规则。
- 报告 `docs/plans/2026-11-24-f5-report.md`；未实机不得 PASS。

## 输出与门禁

- 每任务独立实现/评审；系统拖拽与权限涉及外部副作用，评审附韧性 A-E。
- 真实大目录与资源管理器拖拽为最终门禁；失败路径必须有恢复入口。
- F5 PASS 后才进入 M2b；F5 未完成不得开始同步 Phase 1。