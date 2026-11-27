<img src="docs/brand/logo.svg" width="72" alt="TKtermial">

# TKtermial

跨平台 SSH 终端客户端（Windows；Android 在规划中；Linux 不作为交付目标）。基于 Tauri 2 + Rust 核心 + xterm.js。

## 下载与安装

Windows 安装包发布在 [Releases](https://github.com/tktogether/tktermial/releases/latest)。下载名称形如 `*-setup.exe` 的安装包并运行；安装范围为当前用户。每个 Release 提供 `SHA256SUMS`，可在安装前核对下载文件。

## 自动更新

已安装的版本会在应用内检查签名更新包并提示安装。更新安装会退出应用，当前终端会话会中断。更新签名与发布流程见 [发布运维手册](docs/ops/release-runbook.md)，版本发布说明位于 [docs/releases](docs/releases)。

## 构建

需要 Node.js 24、pnpm 10.22、Rust stable 以及 WebView2 运行时。

```powershell
pnpm install --frozen-lockfile
pnpm tauri build
```

安装包输出到 `target/release/bundle/`。CI 与发布工作流位于 [`.github/workflows`](.github/workflows)。

## 状态

v0.2.0 已发布，提供 Windows 安装包与自动更新，支持免主口令（Windows 账户加密）凭证库、托盘常驻与终端链接识别。后续版本继续补齐文件管理收口、2FA、监控面板、同步与 Android 端能力。

## 许可

采用 TKtermial Source-Available License 1.0：源码可见、可审计；使用、复制与分发范围以仓库 LICENSE 为准；按现状提供，不附带担保。详见 [LICENSE](LICENSE)。
