# Phase 4：Tauri Android 限时验证

- 日期：2026-11-24（2026-12-30 真机验证完成）
- 状态：已完成真机验证 — **Conditional Go**（继续 Tauri 2 + Rust `core/`，Phase 5 必须独立重做移动端自适应 UI 绝不搬运 PC，并补齐 6 项 Android 原生桥接；详见 [2026-12-30-phase4-android-device-report.md](./2026-12-30-phase4-android-device-report.md)）
- 前置：Phase 0 完成。
- 目标：在投入 Android 大 UI 前，验证 Tauri + React + Rust 路线是否满足 SSH 终端与平台能力要求。

## 验证项

1. **构建**
   - Tauri 2 Android 工程、Android SDK/NDK、Rust 交叉编译。
   - SSH/SFTP 依赖（russh、russh-sftp、age、ring）编译与运行。
2. **终端**
   - xterm.js 渲染、软键盘、输入法、复制粘贴、Ctrl/Alt/Esc、缩放、旋转。
   - 长输出、滚动、选择、字体与性能。
3. **连接**
   - 移动网络下 SSH 连接、DNS/IPv6、keepalive、重连、主机指纹确认。
4. **文件**
   - SAF 选择目录与文件、持久化 URI、SFTP 上传/下载、后台传输。
5. **平台能力**
   - Android Keystore 保存同步密钥与设备私钥。
   - 前台服务/WorkManager、Doze、网络切换、通知。
   - 局域网发现、组播/本地网络权限。
   - 端口转发后台行为。
6. **发布**
   - 包体积、内存、启动时间、耗电、签名与安装升级。

## 结论

- **继续 Tauri**：上述关键项可满足；进入 Phase 5，复用 React UI 与 Rust core。
- **切换 Kotlin/Compose**：终端/IME、SSH 运行、后台、SAF、Keystore 等关键项在限时内无法解决；Android UI 改用 Kotlin/Compose，Rust core 通过 UniFFI/JNI 复用。
- 不得以“部分可用”直接进入全量 Android UI；必须先有明确结论。

## 门禁

- 真实 Android 设备；不以模拟器替代终端/IME/后台/局域网结论。
- 每个验证项有可执行证据；失败项有原因与替代方案。
- 形成 go/no-go 报告，决策人确认。

## 不做

- 不做完整 Android UI。
- 不做全量同步 UI；只验证同步密钥与后台调度的可行性。
- 不以验证结果替代 Phase 5 验收。