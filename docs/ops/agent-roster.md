# Agent 清单（专用角色）

- 版本：1.3（2026-11-26；新增数据操作审查角色与门禁）
- 用途：专用代理角色的常设约定，供任务派发时组装 prompt。
- 登记边界：任务级 Agent ID、修复轮次与提交区间属于会话级本地记录，会随会话结束失效，**不入库**；实际登记在本机工作区的 SDD 台账（`.superpowers/sdd/<plan>/progress.md`）。本文件仅保留角色约定与派发规则。
- 维护：新增角色时更新本文件；本机运维细节由仓库外本地标准维护。

## 1. 专用代理角色（常设）

| 角色 | 职责 | 派发规则 | 必带约束 |
|---|---|---|---|
| 控制器（主会话） | 计划编排、ledger、裁决、派发与收尾 | 不实现代码、不评审 | 查 review-checklist |
| 任务实现代理 | 单任务实现+测试+提交+自评 | 每任务 fresh；不派子代理；不续用于下一任务 | 简报为唯一需求源；UI 任务加载 ui-polish/oil-ui |
| 任务评审代理 | spec 合规+代码质量+地基完整性（D；操作链路任务另附韧性 A-E 五部分） | 每任务 fresh；只读 | 疑点定性先立证据；不采信自报数字；地基缺口不得降为 Minor/backlog |
| 修复代理 | 修复评审发现 | 前 3 轮 resume 原实现者；4-5 轮换新代理+增加约束（本机 Agent 无 model 参数，无法提升档位） | 只修 open findings；Minor 不进循环；Foundation gap 必修 |
| 视觉评审代理 | 截图逐屏评审、像素级测量 | 每轮 fresh；只读看图 | 不采信自报；给证据与评分 |
| 交互设计评审代理 | 操作流审计（四图/异常矩阵/一致性） | 专项 fresh；只读 | 输出目标交互规格+切片+决策项 |
| 韧性挑战者（可选） | 只攻击异常矩阵与恢复入口 | 可与任务评审分离的独立代理 | 不复述功能需求 |
| 数据操作审计代理 | 从资产生命周期推导应有操作，审计所有显式/自动写路径、原子性、备份/恢复、秘密泄露、schema/version、多实例、升级/卸载；输出资产表/操作矩阵/写路径/失败/兼容矩阵与“预期但缺失操作” | 涉持久数据/秘密/配置/备份/同步/升级/卸载时 fresh；只读；真实环境可执行项由验收代理复跑 | 不得只审已存在命令或只审启动/解锁/创建；预期缺失即 Finding；Foundation/Critical 不得降级 |
| 平台完整性红队 | 以首次使用者身份攻击主流程与平台基础：盘符/路径/文件选择/键盘/权限/后台/入口；只输出 Foundation gap 与复现步骤 | 阶段验收前 fresh；只读；真实环境；不得用 brief 范围拒绝 | 不接受“backlog/超出范围”；发现即阻塞 |
| 全分支终审代理 | 终审：跨任务缝隙/安全/契约/账本 triage | 每里程碑一次；最capable | 分类 deferred：必修/延后；Foundation gap 不得延后 |
| 调研代理 | 产品/技术调研 | 可并行（只读） | 不采信单一来源；标注未核实 |

## 2. 派发模板来源

- 实现/评审模板：ZCode 全局 skills `subagent-driven-development` 下的 `implementer-prompt.md`、`task-reviewer-prompt.md`、`re-review-prompt.md`。
- 韧性审查：`docs/ops/operation-chain-resilience-review.md`（操作链路类任务评审必须附 A-E）。
- **地基审查**：`docs/ops/review-checklist.md` D（所有涉及主流程/平台能力/文件系统/输入/权限/后台/跨端的任务必须核对）。
- **数据操作审查**：`docs/ops/review-checklist.md` E + 技能 `project-lifecycle/references/data-operation-gate-block.txt`（涉持久数据/秘密/配置/备份/同步/升级/卸载的任务必须附；审计不得只枚举已有命令）。
- UI：派发中显式要求加载 `ui-polish`（实现模式）或 `oil-ui`（设计方向/只读评审）；视觉验收用独立看图评审。
- 环境：本机进程卫生标准（本地维护，不入库；收尾按 PID 清理）；自动化与用户实例隔离（PID 定向、禁 viewport/emulation 注入）。

## 3. 平台完整性红队规则

**触发**：每个平台里程碑、文件管理/传输/设置等主流程阶段验收前；Windows 与 Android 分别执行。

**方法**：

1. fresh 只读代理，不读实现者/评审结论，只拿用户目标与真实环境。
2. 以首次使用者身份从主界面完成核心任务：连接、终端、本地/远端文件浏览、上传/下载、路径切换、设置。
3. 主动尝试平台差异：所有固定卷（含 D/E）、可编辑路径、UNC/网络盘、权限拒绝、隐藏/系统文件、长路径、键盘/IME、文件选择器、后台/断网。
4. 只输出两类：可完成的操作路径；Foundation gap（复现步骤、期望/实际、证据）。
5. 不得以“brief 未写”“后续 backlog”“不是本次范围”解释缺口；发现即阻塞当前阶段。

**门禁**：阶段验收报告必须引用红队 walkthrough 结论；没有红队证据不得判平台阶段 PASS。F4 的 C 盘缺口即为缺少该角色的实例。

## 4. 地基缺口派发规则

1. 任务评审/验收 prompt 必须原样附 `docs/ops/review-checklist.md` D 五问，并要求输出 Foundation verdict；未附视为无效评审，控制器不得放行。
2. 任务评审发现主流程不可完成、平台基础入口缺失、安全/恢复不成立时，标 `Foundation gap`，不得归入 Minor/deferred/backlog。
3. 修复代理必须修 Foundation gap；若 brief 未覆盖，控制器先修 brief/计划或开阻塞 Task，再派发。
4. 验收代理发现 Foundation gap 时判 `BLOCKED/Foundation`，不得以“其他场景通过”判 PASS。
5. 只有增强、未来平台、可选性能、视觉打磨可进 backlog；地基缺口阻塞当前阶段与下一阶段。
6. 新会话/新代理从零启动时，先读 `E:\Projects\skill-library\project-lifecycle\references\bootstrap.md` A 节，不凭对话记忆开工。

## 5. 数据操作缺口派发规则

1. 涉持久数据/秘密/配置/缓存/备份/同步/升级/卸载的评审、审计、验收，prompt 必须原样附技能 `project-lifecycle/references/data-operation-gate-block.txt`；未附视为无效。
2. 先出资产表与生命周期操作矩阵，逐项标注应有/已实现/入口/门禁/确认/写路径/原子性/回滚/恢复/测试；并单列“预期但缺失操作”。
3. 显式命令与自动/间接写路径都要列（迁移、启动清理、升级/卸载钩子、后台维护、同步导入、缓存/临时文件）。
4. 预期操作缺失、破坏性操作无确认/备份/恢复、写路径无原子性、多实例覆盖、秘密泄露 = Foundation/Critical；不得进 backlog 或标 Minor。
5. 修复后必须做 scoped 复审，逐项核对原 Finding 与矩阵；真实环境项由独立验收代理复跑。
