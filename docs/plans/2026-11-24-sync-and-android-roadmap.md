# 同步与 Android 阶段索引

- 日期：2026-11-24
- 状态：已确认
- 设计依据：[2026-11-24-sync-and-android-design.md](../specs/2026-11-24-sync-and-android-design.md)
- 执行规则：每任务独立实现代理与独立评审代理；未过门禁不得进入下一阶段；真实环境验收前不得判定 PASS。

## 阶段

| 阶段 | 文件 | 目标 | 前置 | 门禁 |
|---|---|---|---|---|
| Phase 0 | [2026-11-24-phase-0-desktop-closure.md](2026-11-24-phase-0-desktop-closure.md) | 完成 F 与 M2，收口 Windows SSH | 当前基线 | F4/F5、M2b/c/d 实机验收通过 |
| Phase 0.5 | [2026-11-24-m3-m4-scope-review.md](2026-11-24-m3-m4-scope-review.md) | 说明 M3/M4 范围，决定是否先收口 | Phase 0 | 决策人确认 |
| Phase 1 | [2026-11-24-phase-1-sync-foundation.md](2026-11-24-phase-1-sync-foundation.md) | 数据收口、同步引擎、快照 | Phase 0；M3 前置范围确认；M4 不阻塞（可后置） | 迁移、加密、快照往返、安全评审通过 |
| Phase 2 | [2026-11-24-phase-2-cloud-backends.md](2026-11-24-phase-2-cloud-backends.md) | WebDAV、S3、Gist 适配与 Windows 同步 UI | Phase 1 | 三种后端真实环境与组合矩阵通过 |
| Phase 3 | [2026-11-24-phase-3-lan-sync.md](2026-11-24-phase-3-lan-sync.md) | 局域网发现、配对、直连同步 | Phase 1 | 两台 Windows 实机通过 |
| Phase 4 | [2026-11-24-phase-4-android-validation.md](2026-11-24-phase-4-android-validation.md) | Tauri Android 限时验证 | Phase 0 | 继续 Tauri 或切换 Kotlin/Compose 的明确结论 |
| Phase 5 | [2026-11-24-phase-5-android-parity.md](2026-11-24-phase-5-android-parity.md) | Android 全功能对齐与完整同步 | Phase 1-4 | Android 实机全量验收 |
| Phase 6 | [2026-11-24-phase-6-other-protocols.md](2026-11-24-phase-6-other-protocols.md) | Telnet、Mosh、VNC/RDP 等 | Phase 5 或另行决策 | 每协议独立设计与验收 |

## M3/M4 决策门

Phase 0 完成后、Phase 1 开始前执行：

1. 阐述 M3 与 M4 的当前定义、依赖、风险与验收方式；已落到 [2026-11-24-m3-m4-scope-review.md](2026-11-24-m3-m4-scope-review.md)。
2. 判断其是否与同步数据模型、凭证库、设置、历史或 Android 架构冲突。
3. 已记录（2026-11-24）：**M3 可以前置**；M4 不阻塞同步，排位待定。待确认 M3 是完整前置，还是仅 M3a（2FA/TOTP 与凭证模型）前置。
4. 未确认 M3 前置范围前不启动 Phase 1 实现。

## 跨阶段规则

1. Phase 0 只做 F 与 M2，不写同步代码；同步设计与阶段文件可维护，但不实施。
2. Phase 1 的数据收口必须先于云端适配器；不得让后台同步依赖 WebView localStorage。
3. Phase 2 的每个后端分别验收；多后端组合矩阵不因单后端通过而放行。
4. Phase 3 的局域网自动同步只在已配对设备间运行；首次配对必须显式确认。
5. Phase 4 与 Phase 1-3 可并行，但 Android 大 UI 投入必须等待 Phase 4 结论。
6. Phase 5 的五类同步形态全部属于 Android 首版范围；任一未通过则 Android 首版不发布。
7. 任何阶段不得把真实主机地址、用户名、口令、令牌、恢复码或本地会话 ID 写入仓库、报告或截图文件名。
8. 每阶段收尾清理测试进程、端口、临时目录与隔离实例；真实用户数据目录不得写入。
9. **地基缺口不得进 backlog**：主流程不可完成、平台基础能力/入口缺失、安全/恢复不成立，均为 Foundation gap；建立阻塞 Task，当前阶段 PASS 前修复。backlog 只收增强、未来平台、可选性能与打磨。
10. 评审/验收必须执行 `docs/ops/review-checklist.md` D“地基完整性审查”，并引用 `docs/ops/foundation.md` 的逐项 verdict/证据；brief 漏项由控制器修计划或开阻塞 Task，不得以“超出 brief”放行。

## 与既有计划的关系

- F4 计划：`2026-11-24-file-management-f4.md`。
- F5 计划：`2026-11-24-file-management-f5.md`。
- M2b 计划：`2026-11-24-m2b-port-forwarding.md`。
- M2c 计划：`2026-11-24-m2c-quick-commands.md`。
- M2d 计划：`2026-11-24-m2d-absorb-release.md`。
- 原 M2 设计中的远期排位（同步/多端 M6）由本索引与设计文档取代；M3/M4 排位按 Phase 0.5 决策。