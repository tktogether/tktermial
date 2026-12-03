# Phase 0 收口（B2-A）实施计划

- 日期：2026-12-04
- 依据：`.superpowers/sdd/b2-phase0-closure/inventory-2026-11-28.md`、`docs/ops/foundation.md`、F5 计划/ledger
- 基线：main（T1/T2 页签与链接工作之后）
- 计划评审：按 2026-12-03 规则，派 fresh 独立评审后开工；未决项由控制器裁定
- 范围：只做收口（校验/修复/实机证据/文档），不新增功能；M2c/M2b 另立 B2-B

## Goal

关闭 Phase 0 剩余缺口：浅色主题与焦点口径、历史复审结论补记、F5 Task 6 真实窗口验收、foundation/F5 报告刷新；为 M3a 提供干净基线。

## Foundation/Interaction

- 主流程/平台基础缺口优先；浅色主题与主窗布局为 foundation 阻塞项。
- 状态矩阵：F5 Task 6 的权限/symlink/删除对账/设置页/主窗 resizing 按既有 F5 清单；不重复设计。
- 数据操作：本批不改持久数据格式；M2c 另立计划含矩阵。

## 控制器裁定（记录）

- R-B2-1：M2b 端口转发不纳入 B2-A；作为增强在 B2-B 或 M3 后安排，不阻塞 Phase 0 主流程（端口转发非主流程必需）。
- R-B2-2：M2c 文件选择器采用系统文件选择器（tauri-plugin-dialog），在 B2-B 计划中评估权限/依赖；若评审否决则回退路径输入。
- R-B2-3：100 活跃会话压力/终端回收不在 B2-A；单独性能任务。

## Task 0：历史复审结论补记与门禁

- 核对 H1 R4（a711a35）、全局 R3（6632abc）、H2b R2（542df5f）对应 scoped 复审（71f47e59/9e04c9fa/793f1b75）是否已有结论；缺结论则派 fresh scoped 复审（只读）覆盖这些提交的关键点（键盘/焦点/全局 token/凭证 owner）。
- 全量 `pnpm --filter ui test`、`cargo test --workspace`、lint/clippy/build；记录退出码。
- 输出：ledger 记录结论或新 Findings；缺证据不得进入 T2。

## Task 1：焦点环 ≥4.5 与 .knownhost-header 字体

**Files**：`ui/src/styles/tokens.css`、`ui/src/theme/__tests__/tokens.test.ts`、必要时 `components.css`
- 浅色 `--focus-ring` 对 sel 实测 4.49；调整到 ≥4.5 并同步测试阈值（不得只改注释/放宽断言低于判据）。
- `.knownhost-header` 12px 运行性文字改用 `--font-ui`（与审计口径一致），保留短标签 `--font-note` 例外。
- 测试：对比度断言、字体断言；ui test/lint/build。
- 提交 `fix(ui): close light focus contrast and font note gap`。

## Task 2：F5 Task 6 真实窗口验收

- 环境：本机 OpenSSH Server（`Start-Service sshd`，首次启动生成 host key；配置本地账户认证/administrators_authorized_keys），127.0.0.1 作为测试主机；隔离 APPDATA/LOCALAPPDATA；CDP+Win32；真实数据备份/还原。
- 覆盖（按 F5 计划 Task 6/5a/5b/5-1/5-3 清单）：
  1. 远端权限 mode/is_symlink/uid/gid 展示、chmod 成功/非法/服务器拒绝、symlink 不递归、删除失败对账重试；本地只读切换。
  2. 设置页真实像素/IME Esc/长路径/alertdialog 叠放/关闭回焦；并发 1/3/5、带宽限制吞吐、SHA256 成功/mismatch/.part。
  3. 主窗 1024/1280/1366/1440/1600 × 侧栏 280/320/520/640、最大化/还原/全屏、≤260 降级、125%/200% 缩放、80×24 SIGWINCH。
  4. 侧栏单栏下载入口（行内/右键/双击）落默认目录、目录不可用引导设置；popout 双栏内部拖拽/reveal/跨栏上传下载；Explorer 系统拖入。
  5. 浅/深逐屏复测（脚本/焦点环/图签/徽标/禁用/checkbox）、32/125/150/200% 像素；CSP 0 error。
  6. 大目录 1k/10k 虚拟滚动、UNC 慢路径、read_dir 部分失败提示（记录）。
- 输出：`docs/plans/2026-11-24-f5-report.md`（PASS/FAIL/BLOCKED + 证据）；发现项直接修复并复审，不转 backlog（Foundation/Important）。

## Task 3：文档与 verdict 收口

- 更新 `docs/ops/foundation.md`：16/17/18/19/20/23/37 行与新增更新/托盘/页签/链接行；⚠️→✅ 需独立证据。
- 更新 `.superpowers/sdd/b2-phase0-closure/progress.md`、F5 ledger、`docs/plans/2026-11-24-file-management-f5.md` 实施记录。
- 提交 `docs(ops): close phase 0 foundation and f5 evidence`。

## 顺序/门禁

T0 → T1 → T2 → T3；T2 发现 Important/Foundation 先修再 T3；计划评审未闭环不得开工。
