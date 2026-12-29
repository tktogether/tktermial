# Track B：桌面端打包发布验证 + M2d 体验与性能增强实施计划（Rev.2）

- 日期：2026-12-29（Rev.2：合入独立双门禁评审全部 4 Critical / 6 Important / 2 Minor 修订）
- 定位：**纯前端（`ui/`）+ 桌面端 Release / NSIS 打包与隔离真机验证**；与 Track A 文件归属完全物理隔离，可零冲突并行推进。
- 上游依据：
  - `docs/plans/2026-12-04-phase0-closeout.md`（R-12：M2d 体验增强延后项）
  - `docs/ops/foundation.md`（平台地基与发布门禁）
  - `ui/vite.config.ts`、`ui/package.json`、`src-tauri/tauri.conf.json`、`core/src/model.rs`

---

## 1. 源码与本机工具链核查事实（零假设基线）

以下事实均经直接读取源码与本机环境核实，后续实现严格以此为准，不得臆造字段或工具状态：

| 核查项 | 实测现状 | 对本计划的约束 |
|---|---|---|
| **Vite / Rolldown 版本与产物体积** | `ui/package.json`：`vite ^8.3.6`（实装 `8.3.8`，内嵌 `rolldown ~1.2.18`）；`ui/vite.config.ts` 仅 10 行无 `build` 配置。当前 `ui/dist/assets/index-*.js` 为 **`1,781,091 B`（1,781 kB）**。 | Vite 8 / Rolldown 中 `build.rollupOptions` 与 `output.manualChunks` 均已标注 `@deprecated`（且不支持 Rollup 对象形式）。采用原生零废弃警告配置 **`build.rolldownOptions.output.codeSplitting.groups`**，并在正则中使用 `[\\/]` 适配 Windows 路径分隔符。 |
| **`INEFFECTIVE_DYNAMIC_IMPORT` 根因** | `@tauri-apps/api/core` 已被数十个模块静态导入，仅剩 **3 处动态 `import('@tauri-apps/api/core')`**：`ui/src/platform/openExternal.ts:15`、`ui/src/platform/windowControls.ts:77`、`ui/src/App.tsx:1344`。 | 3 处改为顶层静态 `import { invoke } from '@tauri-apps/api/core'`，其中 `App.tsx:1344` 保留异步守卫以兼容 Vitest `vi.fn()` 返回 `undefined`（详见 `I-1`）；`@tauri-apps/api/window`（`App.tsx:429`、`windowControls.ts:17`、`terminalRestore.ts:67`）与 `@tauri-apps/api/webview`（`systemDrag.ts:183`）无静态导入冲突，保持动态导入。 |
| **重型弹窗挂载形态与键位守卫** | `SettingsDialog`（2,998 行）、`ImportPreviewDialog`（1,000 行）、`QuickCommandManager`（941 行）、`QuickCommandPanel`（642 行）在 `App.tsx` 均为条件挂载；`TransferOverview`（479 行）在 `App.tsx:4648` 当前为常驻渲染（打开时才挂载队列并 reconcile，关闭零后台副作用）。`App.tsx:3013` 全局键位与 `App.tsx:3071` `tabCycleGuardRef` 当前依赖 DOM `.quick-command-palette` 拦截命令面板快捷键。 | 上述 5 个重型覆盖层改为 `React.lazy` + `<Suspense fallback={null}>` + 轻量 `OverlayErrorBoundary`；`TransferOverview` 改为 `{overviewOpen && ...}` 条件挂载；**同时将 `paletteOpen` 加入 `App.tsx:3013` 与 `tabCycleGuardRef`（`App.tsx:3071`）**，封死懒加载异步窗口期的快捷键穿透。 |
| **`Bookmark.last_connected_at`** | `core/src/model.rs:26-30` 已定义 `pub last_connected_at: Option<u64>`（epoch 秒，进入 `established` 态后端自动戳记落盘）；前端 `ui/src/features/connections/store.ts:45` 已映射为 `last_connected_at: number \| null`。 | 「最近连接」筛选/排序 100% 复用现有字段，**零新增持久化文件、零新增 schema、零新增 `localStorage` 键**。 |
| **`Bookmark` / `Group` 排序字段 `sort_order`** | `core/src/model.rs:10-44` 核实：**`Bookmark` 与 `Group` 均无 `sort_order` 字段**（仅 `QuickCommand` 有 `sort_order: u32`）。 | **明确不做跨重启拖拽排序**：新增 `sort_order` 需改动 `core/src/model.rs`（schema 演进）与 `src-tauri/` 持久化 IPC，超出本批纯 `ui/` 边界；严禁将业务顺序回退写入 `localStorage`（违背 Phase 1a 数据收口原则）。 |
| **连接预检与会话延迟字段** | 1. `src-tauri/src/commands.rs:5790-5940`：`connection_test` 已真实返回 `ConnectionTestResult { ok, elapsed_ms: u64, error, hostKey, twoFactorRequired }`；`ConnectionForm.tsx:380` 已接收 `result.elapsed_ms`。<br>2. `ui/src/features/terminal/session.ts:358` + `ui/src/stores/workspace.ts:44`：SSH 连接过程已通过 `session://progress` 真实推送逐阶段 `PaneProgressMark { stage: 'dial' \| 'handshake' \| 'auth' \| 'pty' \| 'shell', ms: number }`。<br>3. 后端**无**持续运行时 keepalive RTT 轮询命令。 | **零伪造数据**：以纯内存 `latencyStore` 记录真实后端 `connection_test.elapsed_ms` 与 SSH `dial`/建连总耗时，仅在本次运行期产生实测样本后展示徽标；文案明确口径为「实测连接/建连耗时」，绝不冒充持续实时 Ping。 |
| **颜色对比度与容器查询核实** | 1. 暗色 `--warn (#B98A3C)` 对四底色实测对比度：`--bg (#161C19) = 5.57`、`--panel (#1E2622) = 4.99`、`--cell (#242E28) = 4.52`、**`--sel (#26312A) = 4.35 (< 4.5:1)`**。<br>2. `ui/src/styles/components.css:634` `.ledger-table` 已有 `min-width: 720px`；Line 2959 `.titleblock` 已有 `container-name: titleblock`。 | `.latency-warn` **不得**以 `--warn` 作暗色文字色（对 `--sel` 不达 4.5:1）；改为**文字用 `color: var(--text)`（四底色 >9:1）+ 左侧 `var(--warn)` 指示点与边框（图形 4.35:1 ≥3:1）**。`TitleBlock` 复用现有 `@container titleblock (max-width: 600px)` 隐藏延迟徽标。 |
| **桌面 Release 与 NSIS 工具链** | - `.cargo/config.toml` 默认 `target-dir = 'D:\dev-env\build\tktermial'`，可由 `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'` 覆写至仓库外。<br>- `node_modules/@tauri-apps/cli/tauri.js`（`^2.12.6`）与 `pnpm.ps1` 均就绪。<br>- 本机 `PATH` 无 `makensis`，但 Tauri 缓存目录 **`C:\Users\橙先生\AppData\Local\tauri\NSIS\makensis.exe` 已完整就绪**。<br>- `src-tauri/tauri.conf.json:37` 为 `"createUpdaterArtifacts": true`，本机未设签名私钥环境变量。 | 严禁修改 `src-tauri/tauri.conf.json`。**严格分两步顺序隔离构建**：先以 `tauri-unsigned.json` 产出正式未签名 NSIS 安装包与正式 `tktermial.exe` 并锁定 SHA-256；再以独立 `identifier` + `appDirectoriesOverride` 的 `tauri-isolated.json` 单独编译隔离 Release 二进制并复制到 `D:\dev-env\tmp\tk-trackb-accept\tktermial-isolated.exe` 执行实机验证。 |
| **`oxlint` 基线** | 本轮实测 `npm --prefix ui run lint`：**`0 errors / 12 warnings`**（全为既有警告）。 | 新增与修改代码必须严格保持 **`0 errors / 12 pre-existing warnings`**，绝不引入第 13 条 warning（严禁在 `useEffect` 内同步 `setState`）。 |

---

## 2. 强制边界与硬红线

### 2.1 文件归属隔离（与 Track A 零冲突）

- **允许修改的代码范围**：严格限定在 **`ui/`** 目录内部，且**禁止修改 `ui/package.json`**（零新增 npm 依赖）。
- **严禁触碰清单**：
  - `core/`（全部文件）
  - `src-tauri/`（含 `src-tauri/tauri.conf.json`、`Cargo.toml`）
  - `Cargo.lock`、`pnpm-lock.yaml`、`package.json`、`ui/package.json`
  - 真实用户目录 **`%APPDATA%\com.tktermial.app`**（实机验收前后须对目录全部文件做 SHA-256 比对，确保 `0 diff`）
  - 不执行 `git push`；不直接改动 `docs/ops/foundation.md`（交付报告写入 `docs/plans/2026-12-29-track-b-report.md`，由主控合入时统一刷新 `foundation.md`）。

### 2.2 质量、术语与视觉红线

1. **i18n 与术语**：仅维护 `ui/src/i18n/zh-CN.json`；**所有面向用户的新增文案统一使用「主机」**（如「最近连接的主机」「已选 N 台主机」「批量接通 N 台主机」「单次最多同时接通 10 台主机」，禁止“服务器/书签”面向用户混用）。
2. **零原生弹窗**：严禁使用 `window.alert` / `window.confirm` / `window.prompt`，所有确认/阻断交互复用 `ConfirmDialog`。
3. **样式令牌约束**：零硬编码 `#xxx` 色值，全部颜色使用 `ui/src/styles/tokens.css` 变量；零 `backdrop-filter`；复选框显式声明 `accent-color: var(--accent)` 防浅色原生灰块/黑白焦点框。
4. **对比度红线**：暗/浅主题下，所有文字对 `--bg`/`--panel`/`--cell`/`--sel` 均须 ≥4.5:1（`.latency-good` 文字用 `--green-text`；`.latency-warn` 文字用 `--text` + `var(--warn)` 状态点/边框；`.latency-slow` 文字用 `--danger-text`，严禁 `--danger` 作文字色）。
5. **静默零退化门禁**：`npm --prefix ui run lint`（`0 errors / 12 warnings`）、`npm --prefix ui run test`（全绿）、`npm --prefix ui run build`（`0 errors`、0 `INEFFECTIVE_DYNAMIC_IMPORT`、0 chunk size >500 kB 警告）。

---

## 3. 任务拆解与详细实施蓝图

### Task B1：Vite Code-Split、构建警告清零与懒加载防护

**目标**：消除 `INEFFECTIVE_DYNAMIC_IMPORT`（`@tauri-apps/api/core`）警告，将 `index-*.js` 从 `1,781 kB` 降至 `< 500 kB`（零 chunk size 警告），并封死懒加载窗口期的快捷键穿透与加载失败崩溃风险。

**涉及文件（仅 `ui/`）**：
- `ui/vite.config.ts`
- `ui/src/platform/openExternal.ts`
- `ui/src/platform/windowControls.ts`
- `ui/src/components/OverlayErrorBoundary.tsx`（新建）
- `ui/src/App.tsx`

**实施步骤**：
1. **消除 3 处 `@tauri-apps/api/core` 无效动态导入（含 `I-1` 异步兼容守卫）**：
   - `ui/src/platform/openExternal.ts`：顶层静态 `import { invoke } from '@tauri-apps/api/core'`，保留 `typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)` 守卫。
   - `ui/src/platform/windowControls.ts`：顶层静态 `import { invoke } from '@tauri-apps/api/core'`，`setTrayEnabled` 直接调用 `invoke('tray_set_enabled', { enabled })`（保留 `__TAURI_INTERNALS__` 守卫）；`currentTauriWindow` 的 `@tauri-apps/api/window` 保持动态导入。
   - `ui/src/App.tsx:1344`：顶层静态 `import { invoke } from '@tauri-apps/api/core'`，`shell_probe` effect 改为带卸载守卫与异步包装的调用，100% 兼容 Vitest `vi.fn()` 返回 `undefined` 或同步抛错且不触发 `react(set-state-in-effect)`：
     ```ts
     useEffect(() => {
       if (vaultStatus !== 'unlocked') return
       let active = true
       void Promise.resolve()
         .then(() => invoke<string>('shell_probe'))
         .then((label) => {
           if (active && typeof label === 'string') setLocalShellLabel(label)
         })
         .catch(() => {})
       return () => {
         active = false
       }
     }, [vaultStatus])
     ```
2. **重型覆盖层 `React.lazy` + `Suspense` + `OverlayErrorBoundary`（含 `I-2` 键位防穿透）**：
   - 新增轻量 `ui/src/components/OverlayErrorBoundary.tsx`（Class ErrorBoundary，接收 `resetKey`、`onClose`）：捕获懒加载 chunk 加载失败或子组件渲染异常，以应用内 `OverlayBackdrop` + 错误提示与「关闭」按钮降级呈现，绝不拖垮已存活的终端会话与工作区。
   - `ui/src/App.tsx` 将 5 个重型覆盖层改为 `React.lazy(() => import(...))`（保留纯类型 `import type`），每处挂载用 `<OverlayErrorBoundary resetKey={...} onClose={...}><Suspense fallback={null}>...</Suspense></OverlayErrorBoundary>` 包裹：
     - `SettingsDialog`（`./features/settings/SettingsDialog`）
     - `ImportPreviewDialog`（`./features/import-export/ImportPreviewDialog`，主窗与未解锁态两处均包裹）
     - `QuickCommandManager`（`./features/quick-commands/QuickCommandManager`）
     - `QuickCommandPanel`（`./features/quick-commands/QuickCommandPanel`）
     - `TransferOverview`（`./features/sftp/TransferOverview`），并将 `App.tsx:4648` 改为条件挂载 `{overviewOpen && (<OverlayErrorBoundary ...><Suspense fallback={null}><TransferOverview open ... /></Suspense></OverlayErrorBoundary>)}`。
   - **关键安全修补（`I-2`）**：
     - `App.tsx:3013` 全局 `keydown` 监听新增 `if (paletteOpen) return`（并把 `paletteOpen` 加入依赖数组）；
     - `App.tsx:3071` `tabCycleGuardRef` 同步纳入 `paletteOpen`（`{ overlay, overviewOpen, updatePromptOpen, paletteOpen }`，监听内新增 `if (guard.paletteOpen) return`）；
     - 彻底封死点击打开或 `Ctrl+Shift+P` 唤起 `QuickCommandPanel` 后、异步 chunk 尚未落地 DOM 期间的快捷键穿透窗口。
   - 按控制器裁定 **`R-B1`**：默认仅拆上述 5 个重型覆盖层 + vendor 分包；若主包已 `< 500 kB`，**不**懒加载 `SplitPane`（避免首开终端额外异步闪烁）；若主包仍 `>= 500 kB`，优先按需增拆 `SftpPopout` / `ConnectionForm`。
3. **配置 `ui/vite.config.ts` 的 Rolldown 原生分包**：
   ```ts
   build: {
     rolldownOptions: {
       output: {
         codeSplitting: {
           groups: [
             { name: 'vendor-xterm', test: /node_modules[\\/]@xterm[\\/]/, priority: 30 },
             { name: 'vendor-icons', test: /node_modules[\\/]lucide-react[\\/]/, priority: 25 },
             { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler|zustand)[\\/]/, priority: 20 },
             { name: 'vendor-i18n-zod', test: /node_modules[\\/](i18next|react-i18next|zod)[\\/]/, priority: 15 },
             { name: 'vendor-tauri', test: /node_modules[\\/]@tauri-apps[\\/]/, priority: 10 },
           ],
         },
       },
     },
   }
   ```
   - 不调高 `chunkSizeWarningLimit`，严格在默认 `500 kB` 阈值下零告警通过。

**Task B1 验收判据**：
- `npm --prefix ui run build`：0 error、0 `INEFFECTIVE_DYNAMIC_IMPORT`、0 chunk size >500 kB 警告；
- 显式核查 `ui/dist/assets/`：**`index-*.js < 500 kB`**，存在独立 `vendor-xterm-*` / `vendor-icons-*` / `vendor-react-*`，且 5 个懒加载覆盖层（`SettingsDialog` / `ImportPreviewDialog` / `QuickCommandManager` / `QuickCommandPanel` / `TransferOverview`）**均产出独立异步 chunk 文件**，未内联回主包；
- `npm --prefix ui run test` 全绿，`npm --prefix ui run lint` 保持 `0 errors / 12 warnings`。

---

### Task B2：桌面 M2d 高频体验增强（纯 `ui/`，零后端侵入、零新持久化）

#### B2.1 「最近连接」快捷筛选与排序视图（含 `I-3` 完整闭环）

- **数据源**：100% 复用已有 `Bookmark.last_connected_at: number | null`，零新增存储与 `localStorage` 键。
- **涉及文件**：`workspace-prefs.ts`、`BookmarkTree.tsx`、`LedgerTable.tsx`、`App.tsx`、`zh-CN.json`、`components.css`。
- **具体设计**：
  1. **目录树置顶「最近」虚拟节点**：
     - `workspace-prefs.ts` 新增哨兵常量 `export const RECENT_FILTER_ID = '__recent__'`（复用既有纯视图停留键 `tk-workspace-state.groupFilterId`）。
     - **降级兼容说明（`I-3`）**：若用户降级回不含 `RECENT_FILTER_ID` 的旧版前端，`App.tsx` 既有 `groups.some(g => g.id === prefs.groupFilterId)` 会将其判定为失效分组并自然平滑回退为「全部主机」，零异常、零白屏。
     - `BookmarkTree.tsx` 在「全部」「收藏」之后渲染「最近」虚拟节点（`Clock` 图标，`data-testid="tree-recent"`，计数 = `bookmarks.filter(b => b.last_connected_at !== null).length`，点击触发 `onRecentActivate`；右键/键盘菜单与其他虚拟节点同源，归属固定 `null`）。
     - `App.tsx`：`recentOnly = prefs.groupFilterId === RECENT_FILTER_ID`；`effectiveGroupFilterId` 显式排除 `FAVORITES_FILTER_ID`、`UNGROUPED_FILTER_ID` 与 `RECENT_FILTER_ID`；`groupFilterName` 补齐 `recentOnly ? t('tree.recent') : ...`。
  2. **台账过滤链与确定排序语义（`I-3`）**：
     - `LedgerTable.tsx` 新增 prop `recentOnly?: boolean`，并**同步纳入三处既有过滤链**：
       1. `.filter-chip` 渲染条件增加 `props.recentOnly === true`（显示「当前组：最近」及 `×` 解除按钮）；
       2. `hasActiveFilter` 判定增加 `props.recentOnly === true`（空态显示「暂无最近连接的主机」与「清除筛选」按钮）；
       3. 筛选框 `Esc` / 空态清除按钮调用 `props.onClearGroupFilter?.()` 解除「最近」过滤。
     - **确定排序语义**：
       - 台账持有纯会话内存态 `manualRecentSort: boolean`（默认 `false`，不落盘）；
       - 实际生效排序 `effectiveRecentSort = props.recentOnly === true || manualRecentSort`：
         - 在「最近」视图下：仅展示 `last_connected_at !== null` 的主机，且**固定按 `last_connected_at` 降序**（同秒按 `name.localeCompare(..., 'zh-CN')` 稳定 tie-break），表头「上次连接」标注 `aria-sort="descending"`，快捷排序按钮呈现 `aria-pressed="true"` + `disabled`（或 `aria-disabled="true"`）并附 `title` 说明「当前「最近」视图已按最近连接排序」；
         - 离开「最近」视图后（全部/收藏/未分组/具体分组）：用户可随时点击筛选栏快捷按钮或「上次连接」表头切换 `manualRecentSort`（默认目录顺序 ↔ 最近连接优先；无记录主机始终沉底），同步更新 `aria-pressed` 与表头 `aria-sort="descending" | "none"`。

#### B2.2 台账多选与批量打开页签（含 `C-2`、`C-3`、`I-4`、`R-B2` 完整闭环）

- **涉及文件**：`LedgerTable.tsx`、`App.tsx`、`zh-CN.json`、`components.css`。
- **精确列宽像素预算（`C-2`，0px 水平溢出红线）**：
  - `.ledger-table` 保持 `table-layout: fixed; min-width: 720px;`（`ui/src/styles/components.css:634`）。
  - 在最小主窗 `1024×640` 下，分别校验默认 `200px` 侧栏（`.content-area = 1024 - 200 - 4 = 820px`）与宽 `280px` 侧栏（`.content-area = 1024 - 280 - 4 = 740px`）：

| 列 | 宽度 | `200px` 侧栏（`820px`） | `280px` 侧栏（`740px`） | CSS / 布局细节 |
|---|---:|---:|---:|---|
| 复选框 | `32px` | `32px` | `32px` | `padding: 0 6px; overflow: visible; text-align: center;`（防裁切焦点环，且行首 `inset 3px`/`2px` 选中/失败竖条左偏移不压住复选框本体） |
| 名称（弹性） | auto | `216px`（净宽 `196px`） | **`136px`（净宽 `116px >= 110px`）** | `ellipsis + title`，左右 `10px` padding |
| 主机:端口 | `176px` | `176px` | `176px` | `ellipsis + title` + 复制按钮 |
| 认证 | `68px` | `68px` | `68px` | 单行短词 `ellipsis` |
| 上次连接 | `104px` | `104px` | `104px` | 等宽时间格式 |
| 状态 / 延迟 | `80px` | `80px` | `80px` | `padding: 0 6px`，紧凑并排状态点（`10px`）+ 延迟徽标（`999ms`） |
| 操作 | `144px` | `144px` | `144px` | `overflow: visible`，保持连接/编辑/收藏/更多 4 按钮完整可达 |
| **固定列合计** | **`604px`** | 总宽 `820px`（`0px` 溢出） | 总宽 `740px`（`0px` 溢出） | 全部固定列合计 `604px <= 604px`，且 `720px <= 740px` |

- **复选框双击/右键守卫（`C-3`）**：
  - 将 `LedgerTable.tsx:222` 的 `fromInlineButton` 升级为 `fromInlineControl`：
    ```ts
    const fromInlineControl = (e: React.MouseEvent<HTMLElement>): boolean =>
      e.target instanceof Element && e.target.closest('button, input, label') !== null
    ```
  - `tr` 的 `onDoubleClick` 与 `onContextMenu` 统一调用 `fromInlineControl(e)`：
    - 连续快速点击复选框勾选/取消勾选时，`dblclick` 被彻底阻断，**绝不触发 `props.onConnect(b)`**；
    - 在复选框/`input`/`label` 上右键时执行 `e.preventDefault(); e.stopPropagation(); return`，既不打开整行右键菜单，也不透出 WebView2 原生菜单。
- **勾选交互、键盘与分层 `Esc` 规范（`I-4`、`R-B2`）**：
  - 常量 `export const BATCH_CONNECT_MAX = 10`（控制器裁定 `R-B2`）。
  - 表头全选框控制当前可见 `rows`（支持 `checked` / `indeterminate`，经 `ref` 同步 DOM 属性，严禁在 `useEffect` 内同步 `setState`），`aria-label={t('ledger.selectAllVisible')}`；行复选框 `aria-label={t('ledger.selectRow', { name: b.name })}`，点击 `e.stopPropagation()`。
  - 快捷多选：聚焦行 `Space` 切换勾选；`Ctrl/Meta+Click` 切换单行勾选；`Shift+Click` 基于 `lastCheckedIdRef` 在当前可见 `rows` 中范围连续勾选。
  - **「所见即所连」裁剪（`R-B2`）**：渲染与提交均使用 `effectiveCheckedIds = rows.filter(b => checkedIds.has(b.id))`（仅作用于当前可见行交集，切换分组/最近/搜索词不会把隐藏主机带入批量连接）。
  - **键盘边界明确化（`I-4`）**：
    - `Enter` **永远只接通当前聚焦/选中的单台主机**（与既有 §7.1 一致）；批量接通仅由批量操作栏主按钮触发，防误按 `Enter` 引发多签雪崩。
    - `Esc` 分层清除顺序：
      1. 筛选框有文本时：清空文本并解除分组/最近过滤（保持既有 §7.1 行为）；
      2. 筛选框为空且存在勾选主机时（无论焦点在筛选框还是台账行/滚动区）：优先清空多选勾选（保留当前分组/最近过滤）；
      3. 无勾选且存在分组/最近过滤时：解除分组/最近过滤。
  - **批量操作栏（`.ledger-batch-bar`）**：
    - `effectiveCheckedIds.length > 0` 时显示于 `.ledger-filter` 下方（`role="region"`、`aria-label={t('ledger.batchBarLabel')}`）：
      - 左侧显示「已选 N 台主机」；若 `N > 10`，并排呈现 `role="alert"` 警告「单次最多同时接通 10 台主机，请缩减选择」；
      - 主按钮「批量接通 N 台主机」（`disabled={count === 0 || count > BATCH_CONNECT_MAX}`）；
      - 次按钮「取消选择」。
- **App 层批量接通流、生命周期与 TOCTOU 复检（`I-4`）**：
  - 新增状态 `pendingBatchConnect: { targetIds: string[]; connectableCount: number; blockedCount: number; firstBlockedId: string | null } | null`。
  - **锁屏与凭证库锁回清理**：
    - `App.tsx:3216`（`appLocked && !wasLocked`）同步 `setPendingBatchConnect(null)`；
    - `App.tsx:1005`（`refreshVaultStatus` `syncLocked && snapshot.status !== 'unlocked'`）同步 `setPendingBatchConnect(null)`。
  - **二次 TOCTOU 复检**：
    - 初次点击「批量接通」先逐台 `assertConnectable(bookmark, credentials)` 分类：全部可连直接逐台 `openConnection`；部分不可连弹应用内 `ConfirmDialog`（「所选 M 台主机中有 K 台凭证未配置或绑定异常，将跳过这些主机并接通其余 P 台主机」）；全部不可连则按单台走 `pendingConnectBlock`、多台弹 `ConfirmDialog` 并允许编辑首台异常主机。
    - 在 `ConfirmDialog` `onConfirm` 回调内，**按此刻最新 `bookmarks` 与 `credentials` 重新对 `targetIds` 执行 `assertConnectable` TOCTOU 复检**，仅对仍存在且仍可接通的主机逐台 `openConnection`，避免确认框等待期间主机被删或凭证变更导致绕过预检。
  - **并发失败独立隔离**：每台批量接通的主机均走统一 `openConnection` → `beginOpen(tabId, paneId, kind)`，各自独立持有 `openGenRef` 代际与 `pane.failure`，并串行共用既有 `hostkeyQueue` / `twoFactorQueue`；任一主机连接失败仅在对应页签/pane 展示失败态，绝不覆盖或中断其他页签。

#### B2.3 连接预检 / 会话建连实测延迟徽标（含 `C-4`、`I-5` 完整闭环）

- **诚实范围声明**：仅复用后端 `connection_test.elapsed_ms` 与 SSH `session://progress` 真实 `dial`/建连总耗时；零持续后台 Ping、零伪造、零落盘。
- **涉及文件**：`ui/src/features/connections/latencyStore.ts`（新建）、`ConnectionForm.tsx`、`LedgerTable.tsx`、`TitleBlock.tsx`、`App.tsx`、`zh-CN.json`、`components.css`、`tokens.test.ts`。
- **纯内存 Store 与全生命周期治理（`I-5`）**：
  - `latencyStore.ts`（Zustand 纯内存，零 `localStorage` 读写）：
    - `samples: Record<string, HostLatencySample>`（`{ ms: number; source: 'test' | 'connect'; recordedAt: number }`）；
    - Actions：`recordLatency(bookmarkId, ms, source)`、`clearBookmark(bookmarkId)`、`pruneMissing(validIds: Iterable<string>)`、`clearAll()`；
    - 纯函数：`classifyLatency(ms)`（`< 100` → `'good'`；`100..299` → `'warn'`；`>= 300` → `'slow'`）、`formatLatencyMs(ms)`（`<= 0` → `'<1ms'`，其余 `${Math.round(ms)}ms`）。
  - **4 处完整清理/一致性钩子（`I-5`）**：
    1. **应用锁屏**（`App.tsx:3216`）：`useLatencyStore.getState().clearAll()`；
    2. **凭证库自动锁回**（`App.tsx:1005` `refreshVaultStatus`）：`useLatencyStore.getState().clearAll()`；
    3. **书签刷新裁剪**（`App.tsx` `refresh()` 拿到最新 `bookmarks` 后）：`useLatencyStore.getState().pruneMissing(nextBookmarks.map(b => b.id))`（自动清掉已删除或导入覆盖清理的主机样本）；
    4. **编辑改地址失效**：
       - `ConnectionForm.tsx` 测试连接成功返回 `result.elapsed_ms` 时，**仅当 `bookmark !== null && host.trim() === bookmark.host && Number(port) === bookmark.port`** 才写入 `latencyStore`（编辑期对未保存新地址测试仅在表单内联展示，不污染原主机样本）；
       - `App.tsx` `saveBookmark` 成功落盘且检测到 `host` 或 `port` 相对旧书签有变更时，调用 `useLatencyStore.getState().clearBookmark(input.id)` 清掉旧地址样本。
- **达标三档样式与窄窗适配（`C-4`、`I-5`）**：
  - 全部使用 `tokens.css` 变量（零硬编码 `#xxx`、零 `backdrop-filter`）：
    - `.latency-badge`：直角 `1px solid`，`font: 11px/1.2 var(--font-mono)`，`padding: 1px 4px`，`display: inline-flex; align-items: center; gap: 4px; background: var(--cell); white-space: nowrap; flex-shrink: 0;`
    - `.latency-good`：`color: var(--green-text); border-color: var(--green);`（暗/浅文字对四底色均 ≥4.5:1）
    - **`.latency-warn`（`C-4` 修正）**：`color: var(--text); border-color: var(--warn);`，内部前置 `6px×6px` 状态点 `background: var(--warn)`（文字 `--text` 对四底色 >9:1，图形 `--warn` 对最严 `--sel` 达 `4.35:1 >= 3:1`，两主题均 100% 达标 WCAG AA！）
    - `.latency-slow`：`color: var(--danger-text); border-color: var(--danger-text);`（严禁 `--danger` 作文字色）
  - **`TitleBlock` 窄窗容器查询（`I-5`）**：复用 `components.css:2959` 已有的 `container-name: titleblock`，新增 `@container titleblock (max-width: 600px) { .titleblock .latency-badge { display: none; } }`，防止窄窗下挤压状态格。

#### B2.4 拖拽排序明确边界声明

- 经 `core/src/model.rs` 核查，`Bookmark` 与 `Group` 均无 `sort_order` 字段；遵循 Phase 1a 数据收口原则，**绝不为跨重启拖拽排序回退写 `localStorage`**。该项诚实登记为后续 **M2d-Backend / Schema v3** 候选（需后端字段与重排 IPC）。

---

### Task B3：桌面端 Release 构建、NSIS 安装包验证与隔离真实 WebView2 复测（`C-1` 完整闭环）

**严格前置基线与目录规划**：
- 记录 `%APPDATA%\com.tktermial.app` 全部文件（含 `bookmarks.json`、`vault.json`、`settings.json` 等）的路径、字节长度、mtime 与 SHA-256 至 `D:\dev-env\tmp\tk-trackb-accept\appdata-before.json`。
- 全程仓库外构建与取证：
  - Cargo 目标目录：`$env:CARGO_TARGET_DIR = 'D:/dev-env/tmp/tk-dev-target'`
  - 验收配置与证据目录：`D:\dev-env\tmp\tk-trackb-accept\`

**步骤 1：前端全量门禁与构建产物结构校验**：
```powershell
npm --prefix E:\Projects\TKtermial\ui run lint
npm --prefix E:\Projects\TKtermial\ui run test
npm --prefix E:\Projects\TKtermial\ui run build
```
- 校验 `oxlint` = **`0 errors / 12 warnings`**；Vitest 全绿；`vite build` 0 error / 0 `INEFFECTIVE_DYNAMIC_IMPORT` / 0 chunk size 警告；确认 `ui/dist/assets/` 中 `index-*.js < 500 kB` 且 5 个懒加载覆盖层均存在独立 chunk。

**步骤 2：Rust Release 离线编译验证**：
```powershell
$env:CARGO_TARGET_DIR = 'D:/dev-env/tmp/tk-dev-target'
cargo build --release --offline --manifest-path E:\Projects\TKtermial\src-tauri\Cargo.toml
```

**步骤 3：正式未签名 NSIS 安装包打包与产物锁定（顺序分离阶段 A，绝不改 `tauri.conf.json`）**：
- 写入 `D:\dev-env\tmp\tk-trackb-accept\tauri-unsigned.json`：
  ```json
  {
    "bundle": {
      "createUpdaterArtifacts": false
    }
  }
  ```
- 执行正式 NSIS 打包（复用本机缓存 `%LOCALAPPDATA%\tauri\NSIS\makensis.exe`）：
  ```powershell
  $env:CARGO_TARGET_DIR = 'D:/dev-env/tmp/tk-dev-target'
  node E:\Projects\TKtermial\node_modules\@tauri-apps\cli\tauri.js build `
    --bundles nsis `
    --no-sign `
    --config D:\dev-env\tmp\tk-trackb-accept\tauri-unsigned.json `
    -- --offline
  ```
- **立即落盘并锁定正式产物证据**（进入步骤 4 之前完成，防止被隔离编译覆写）：
  - 记录 `D:\dev-env\tmp\tk-dev-target\release\bundle\nsis\tktermial_0.2.3_x64-setup.exe` 的存在性、体积与 SHA-256；
  - 记录正式 `D:\dev-env\tmp\tk-dev-target\release\tktermial.exe` 的体积与 SHA-256；
  - **诚实范围标注（`C-1`）**：「真实 NSIS 安装 / 升级 / 卸载保留 `%APPDATA%` 流程未在开发机实装执行（防污染本机程序与用户数据），须在干净沙箱 / VM 中执行」。

**步骤 4：独立隔离 Release 编译与真实 WebView2 实机复测（顺序分离阶段 B）**：
- 写入独立隔离配置 `D:\dev-env\tmp\tk-trackb-accept\tauri-isolated.json`（含独立 `identifier`、`createUpdaterArtifacts: false` 与 `appDirectoriesOverride`）：
  ```json
  {
    "identifier": "com.tktermial.app.accepttrackb",
    "bundle": {
      "createUpdaterArtifacts": false
    },
    "app": {
      "appDirectoriesOverride": "D:\\dev-env\\tmp\\tk-trackb-accept\\isolated"
    }
  }
  ```
- 单独执行隔离 Release 编译并复制至独立验收二进制路径：
  ```powershell
  $env:CARGO_TARGET_DIR = 'D:/dev-env/tmp/tk-dev-target'
  node E:\Projects\TKtermial\node_modules\@tauri-apps\cli\tauri.js build `
    --no-bundle `
    --config D:\dev-env\tmp\tk-trackb-accept\tauri-isolated.json `
    -- --offline
  Copy-Item D:\dev-env\tmp\tk-dev-target\release\tktermial.exe D:\dev-env\tmp\tk-trackb-accept\tktermial-isolated.exe -Force
  ```
- 启动隔离实机时**显式注入隔离 WebView2 用户数据目录与 CDP 端口**：
  - `WEBVIEW2_USER_DATA_FOLDER=D:\dev-env\tmp\tk-trackb-accept\wv2`
  - `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<隔离端口>`
  - 记录进程精确 PID，同时仅在 `127.0.0.1` 临时端口启本地回环测试 SSH（记录 PID，验收完毕立即停止）。
- **实机验收矩阵（`TB-W1..TB-W6`，全量 PNG 落盘 `D:\dev-env\tmp\tk-trackb-accept\shots\` 并逐张目视核查）**：

| 用例 | 覆盖内容 | 通过判据 |
|---|---|---|
| `TB-W1` | 5 个懒加载覆盖层（`SettingsDialog`、`QuickCommandManager`、`QuickCommandPanel`、`TransferOverview`、`ImportPreviewDialog`） | 依次打开/关闭全部 5 个覆盖层，异步 chunk 成功加载，焦点陷阱与关闭回焦正常（含 `QuickCommandPanel` 聚焦搜索框与发送后终端回焦），控制台 `0 error / 0 pageerror / 0 unhandledrejection` |
| `TB-W2` | 「最近连接」目录虚拟节点 + 台账筛选 chip + 表头/快捷排序切换 | 预置含不同 `last_connected_at` 与无记录的主机，验证「最近」计数、chip 展示、降序排列、文本筛选叠加、无记录空态与 `Esc` 清除链 |
| `TB-W3` | 台账多选 + 批量接通 + 混选跳过（含 **SEC-1 `legacy_unconfirmed`**） | 复选框 + 全选 `indeterminate` + `Shift+Click` + `Space` + 快速双击复选框不误连；选中 `>10` 台明确拦截；混选「2 台正常回环 SSH + 1 台缺失凭证 + 1 台 **SEC-1 `legacy_unconfirmed`** 主机」验证 `ConfirmDialog` 准确报告跳过 2 台、确认后仅打开 2 个有效页签且终端均可正常回显 |
| `TB-W4` | 真实连接测试 `elapsed_ms` 与会话 `dial` 延迟徽标 | `ConnectionForm` 点击「测试连接」展示真实 `ms` 徽标（且修改未保存地址测试不污染台账）；回环 SSH 建连后在台账与图签展示真实 `ms` 徽标；暗/亮主题下绿/琥珀（`--text` + `--warn` 点/框）/红三档清晰可读 |
| `TB-W5` | `1024×640` & `1280×720` × **`200px` & `280px` 侧栏** × 暗/亮主题布局审计 | 全部组合下机验 `scrollWidth <= clientWidth`（**`0px` 溢出**）、`280px` 侧栏名称列可读、图签状态格不截断（`@container titleblock (max-width: 600px)` 延迟徽标自动隐藏）、复选框浅色无原生灰块/黑白焦点框、零 `backdrop-filter`，截图全量目视核查 |
| `TB-W6` | 锁屏清零 + 数据隔离 + 收尾清理复核 | 锁屏后 `latencyStore` 与 `pendingBatchConnect` 清空；`localStorage` 键集零新增；**按精确 PID 终止隔离进程与回环 SSH、清除 `D:\dev-env\tmp\tk-trackb-accept\isolated` 与 `wv2`**；复核 `%APPDATA%\com.tktermial.app` 与 `appdata-before.json` SHA-256 **`0 diff`** |

---

## 4. 新增单元测试与回归覆盖清单

在 `ui/` 内补齐以下自动化测试（全部纳入 `npm --prefix ui run test`）：
1. **`ui/src/features/connections/__tests__/latencyStore.test.ts`**（新建）：
   - `classifyLatency` 边界值（`0`、`99`、`100`、`299`、`300`）；`formatLatencyMs`（`0` → `<1ms`、`42` → `42ms`）；
   - `recordLatency` / `clearBookmark` / `pruneMissing` / `clearAll` 纯内存行为，断言零触碰 `window.localStorage`。
2. **`ui/src/features/connections/__tests__/ledger.test.tsx`**（扩展）：
   - 「最近连接」过滤 chip、`hasActiveFilter`、`Esc` 清除链、进入「最近」锁定降序与普通视图手动排序切换（含 `aria-sort`/`aria-pressed`）；
   - 多选复选框、全选 `indeterminate`、`Space`/`Ctrl+Click`/`Shift+Click`、**快速双击复选框不触发 `onConnect`**（`C-3`）、复选框右键 `preventDefault` 不弹行菜单；
   - 筛选/分组变化「所见即所连」裁剪、`Esc` 分层清除顺序、`>10` 台拦截提示与按钮禁用；
   - 延迟徽标渲染（有样本才显示、三档 class 正确、`.latency-warn` 带指示点结构、无样本不占位）。
3. **`ui/src/features/connections/__tests__/tree.test.tsx`**（扩展）：
   - 「最近」虚拟节点计数、激活态、roving tabindex 与右键菜单（归属 `null`）。
4. **`ui/src/features/connections/__tests__/workspace-prefs.test.ts`**（扩展）：
   - `RECENT_FILTER_ID` 哨兵读取/toggle 与旧版无效分组回退行为验证。
5. **`ui/src/theme/__tests__/tokens.test.ts`**（扩展）：
   - 锁定暗色 `--warn` 对四底色 `>= 3.0`（图形/边框阈值，与 `.latency-warn` 实装严格一致，不写不可能通过的 4.5 断言）及 `--text`/`--green-text`/`--danger-text` `>= 4.5`；
   - 锁定 `components.css` 新增段零硬编码 `#xxx` 与零 `backdrop-filter`。
6. **App 级集成测试（新建 `ui/src/features/connections/__tests__/batchConnectAndLazy.test.tsx`）**：
   - 批量接通 2 台主机打开 2 个独立页签；混选（含 `missingCredential` 与 SEC-1 `legacy_unconfirmed`）弹 `ConfirmDialog`，确认前模拟凭证变更验证 TOCTOU 复检生效；锁屏与凭证库自动锁回均清空 `pendingBatchConnect` 与 `latencyStore`；
   - `ConnectionForm` 修改未保存 host/port 后测试不写 `latencyStore`，保存修改 host/port 后清旧样本；
   - 懒加载打开 `SettingsDialog` / `TransferOverview` / `QuickCommandManager` / `QuickCommandPanel` / `ImportPreviewDialog` 正常渲染，验证 **`QuickCommandPanel` 懒加载窗口期快捷键不穿透、打开后搜索框自动聚焦、发送后回焦活动终端**，以及 `OverlayErrorBoundary` 异常降级可关闭不崩主界面；
   - `shell_probe` 在 `invoke` 返回 `undefined` 或抛错时不报错；`openExternal` / `setTrayEnabled` 无 `__TAURI_INTERNALS__` 时不调 `invoke`。

---

## 5. Foundation / Data-Operation 自检节

| 自检维度 | 核查结果与保证措施 |
|---|---|
| **零新增 `localStorage` 持久化业务数据** | - 「最近连接」仅复用既有纯视图停留键 `tk-workspace-state.groupFilterId`（与 `FAVORITES_FILTER_ID`/`UNGROUPED_FILTER_ID` 同构，且旧版可平滑回退为全部主机）；<br>- 台账排序切换、多选勾选集合、`pendingBatchConnect`、`latencyStore` 均为**纯内存状态**，不写 `localStorage`；<br>- 拖拽排序因无后端 `sort_order` 字段明确延后，绝不回退写 `localStorage`。 |
| **零 Schema / 后端持久化侵入** | `core/`、`src-tauri/`、`bookmarks.json`、`settings.json`、`vault.json` 均零修改。 |
| **零秘密泄露与双路径锁回清零** | `latencyStore` 仅存 `{ ms, source, recordedAt }`（按 `bookmarkId` 索引，无地址/凭据/指纹）；应用锁屏（`App.tsx:3216`）与凭证库自动锁回（`App.tsx:1005`）**双路径**均执行 `latencyStore.clearAll()` 与 `setPendingBatchConnect(null)`。 |
| **真实用户目录与构建产物隔离** | 正式 NSIS 构建（`tauri-unsigned.json`）与隔离真机构建（`tauri-isolated.json`，独立 `identifier: com.tktermial.app.accepttrackb` + `appDirectoriesOverride` + `WEBVIEW2_USER_DATA_FOLDER`）**顺序分离**；收尾按精确 PID 终止进程并清除隔离数据与 WebView2 目录；验收前后比对 `%APPDATA%\com.tktermial.app` SHA-256 确保 `0 diff`。 |
| **操作链韧性（无雪崩/TOCTOU/错误隔离）** | `BATCH_CONNECT_MAX = 10` 硬上限拦截；确认前 TOCTOU 二次 `assertConnectable` 复检；`Enter` 仅连单行防误触；多签并发失败各 pane 独立隔离；懒加载覆盖层由 `OverlayErrorBoundary` 兜底不崩存活终端。 |

---

## 6. 已批准控制器裁定与交付物

### 6.1 控制器裁定（已锁定，直接执行）

- **`R-B1`（B1 懒加载粒度）**：对 5 个重型覆盖层（`SettingsDialog`、`ImportPreviewDialog`、`QuickCommandManager`、`QuickCommandPanel`、`TransferOverview`）实施 `React.lazy` + `Suspense` + `OverlayErrorBoundary`，配合 Rolldown `codeSplitting.groups`；主包降至 `< 500 kB` 后**不再**懒加载 `SplitPane`，避免首开终端异步闪烁。
- **`R-B2`（B2.2 批量连接上限与可见交集）**：单次批量接通上限锁定 **`10` 台主机**；筛选/分组切换时自动按当前可见行裁剪（「所见即所连」）；`Enter` 仅接通聚焦单行。
- **`R-B3`（B3 NSIS 与隔离实机边界）**：先以 `--config tauri-unsigned.json --no-sign` 产出正式 `tktermial_0.2.3_x64-setup.exe` 并锁定体积/SHA-256；再以独立 `identifier` + `appDirectoriesOverride` 编出 `tktermial-isolated.exe` + 独立 `WEBVIEW2_USER_DATA_FOLDER` 跑 `TB-W1..TB-W6` 真机验收；**不在本机开发机运行安装包覆盖安装**（真实安装/升级/卸载保留 `%APPDATA%` 诚实标注为需干净沙箱/VM 执行）。

### 6.2 执行顺序与交付物

1. **执行顺序**：`Task B1（分包、告警清零、ErrorBoundary 与键位守卫）` → `Task B2.1（最近连接）` → `Task B2.2（多选批量接通与像素预算）` → `Task B2.3（实测延迟徽标与对比度达标）` → `前端门禁与单元测试` → `Task B3（顺序分离：正式 NSIS 锁定 → 隔离 Release 编译 → WebView2 TB-W1..TB-W6 实机验收与收尾清理）` → `撰写交付报告`。
2. **最终交付物**：
   - 仅限 `ui/` 内的代码与测试改动（零越界至 `core/` / `src-tauri/` / `package.json` / `tauri.conf.json`）
   - `docs/plans/2026-12-29-track-b-report.md`（完整门禁输出、构建前后 chunk 体积及独立懒加载 chunk 清单、正式 NSIS 与正式 exe SHA-256、WebView2 实机 `TB-W1..TB-W6` 逐项 verdict 与截图索引、`%APPDATA%` 零变更校验与隔离进程/目录清理记录）。
