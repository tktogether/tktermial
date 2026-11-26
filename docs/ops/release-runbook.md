# 发布运维手册

本文档记录 TKtermial 的更新签名密钥管理、标签发布、草稿验收与回滚流程。文中不包含任何真实密钥、口令或令牌。

## 1. 一次性准备

### 1.1 生成更新签名密钥

更新包使用 minisign 签名，私钥由构建环境在打包时使用，公钥写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。

在受控的本地环境执行：

```powershell
pnpm tauri signer generate -w <私钥文件路径>
```

按提示设置非空口令。命令会生成私钥文件与同名的 `.pub` 公钥文件。将 `.pub` 文件的完整内容写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，随应用一起发布。

注意：

- 私钥文件与口令不得提交到仓库、不得粘贴到工单或聊天、不得写入构建日志。
- 重新生成密钥会更换更新信任根。已安装的旧版本只信任其内置的旧公钥，无法验证用新私钥签名的更新包。

### 1.2 备份私钥

- 私钥原文至少保存两份，放在不同的离线或加密介质中。
- 口令单独存入密码管理器，不与私钥放在同一位置。
- 定期做恢复演练：在临时目录用备份私钥对测试文件签名，确认备份与口令可用。可通过环境变量传入口令，避免出现在命令历史中：

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content -Raw <私钥文件路径>
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = '<从密码管理器读取>'
pnpm tauri signer sign --app-version 0.1.0 <测试文件路径>
Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY, Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD
```

### 1.3 配置 GitHub Actions Secrets

在仓库 Settings → Secrets and variables → Actions 中新建以下 Repository secrets：

| 名称 | 内容 |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | 私钥文件完整内容 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥口令 |

工作流仅通过 `${{ secrets.* }}` 引用这两个值，并在构建前检查其非空，不会输出内容。`GITHUB_TOKEN` 由 Actions 自动提供，发布工作流声明的 `contents: write` 权限即可满足创建草稿、编辑说明与上传附件的需要。

## 2. 标签发布

### 2.1 发布前检查

1. `main` 分支的 CI 通过（`.github/workflows/ci.yml`）。
2. 三处版本号一致：`src-tauri/tauri.conf.json`、根 `package.json`、`src-tauri/Cargo.toml`。本地执行：

   ```powershell
   node scripts/check-release-version.mjs v0.1.0
   ```

3. `docs/releases/v0.1.0.md` 已存在，内容包含版本、主要能力、安装步骤、已知限制与校验和获取方式。
4. 更新签名私钥与口令已配置到仓库 Secrets。

### 2.2 创建标签并触发发布

```powershell
git checkout main
git pull
git tag -a v0.1.0 -m "TKtermial v0.1.0"
git push origin v0.1.0
```

推送 `v*` 标签会触发 `.github/workflows/release.yml`。工作流依次执行版本门禁、发布说明门禁、Secrets 门禁与测试门禁，然后构建并使用 `tauri-apps/tauri-action` 创建草稿 Release。

### 2.3 试运行（dry run）

需要只验证构建与签名、不创建 Release 时，在 Actions 页面手动运行 Release 工作流：

- `tag`：已存在的标签，例如 `v0.1.0`
- `dry_run`：`true`

工作流会执行 `pnpm tauri build`，校验签名，并将 `target/release/bundle/**` 与 `SHA256SUMS` 上传为 workflow artifact。试运行同样使用 Secrets，因此构建产物带有正式签名。

## 3. 草稿验收

发布工作流只创建草稿，`releases/latest` 与 `latest.json` 下载地址在草稿发布前不会指向该版本。逐项检查：

1. 查看 Release 与附件：

   ```powershell
   gh release view v0.1.0
   ```

   应包含：安装包（`*-setup.exe`）、更新包（`*.nsis.zip`）、对应 `*.sig`、`latest.json` 与 `SHA256SUMS`。

2. 下载附件并核对 `SHA256SUMS`：

   ```powershell
   Get-FileHash .\<安装包文件名> -Algorithm SHA256
   ```

3. 确认 `.sig` 的 trusted comment 含正确版本（工作流已自动检查，可人工复核）：

   ```powershell
   Select-String -Path .\target\release\bundle\nsis\*.sig -Pattern 'trusted comment:.*version:0.1.0'
   ```

4. 在干净的 Windows 环境安装：启动应用、建立 SSH 连接、打开 SFTP、创建凭证库并重新解锁。
5. 检查 `latest.json` 的版本、说明与平台签名是否与本版本一致。
6. 上述检查通过后发布草稿：

   ```powershell
   gh release edit v0.1.0 --draft=false
   ```

发布后如需修正说明，更新仓库中的 `docs/releases/v0.1.0.md` 并同步：

```powershell
gh release edit v0.1.0 --notes-file docs/releases/v0.1.0.md
```

## 4. 回滚与重发

### 4.1 草稿阶段发现问题

尚未发布时，删除草稿和标签，修复后重新创建同版本标签即可：

```powershell
gh release delete v0.1.0 --yes --cleanup-tag
git tag -d v0.1.0
git push origin :refs/tags/v0.1.0
```

修复后重新执行发布前检查并重打标签。

### 4.2 已发布版本发现问题

已发布的标签视为不可变，不要覆盖或强制移动标签。处置方式：

1. 删除 Release 与标签，停止 `releases/latest` 继续指向问题版本：

   ```powershell
   gh release delete v0.1.0 --yes --cleanup-tag
   git tag -d v0.1.0
   git push origin :refs/tags/v0.1.0
   ```

2. 修复问题，递增补丁版本（例如 `v0.1.1`），更新三处版本号与 `docs/releases/v0.1.1.md`。
3. 按第 2 节重新发布。已安装用户通过新版本的自动更新升级；不应依赖同版本重发，因为版本号未变化时更新检查不会再次提示。

注意：删除 Release 后，仍在旧版本上的用户访问更新端点会失败；已经下载问题版本的用户需要手动卸载或安装修复版本。

## 5. 私钥丢失或泄露

### 5.1 私钥丢失

后果：无法再用现有公钥对应的私钥为更新包签名，现有用户无法自动更新到新构建。

处置：

1. 生成新的密钥对，设置新口令并做好备份。
2. 将新公钥写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。
3. 发布一个递增版本的新版本。旧版本内置的是旧公钥，无法验证新密钥签名的更新包，用户需要从 Release 页面手动下载安装一次；从该版本起恢复自动更新。

### 5.2 私钥或口令泄露

1. 立即在 GitHub 仓库 Secrets 中删除并重建 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。
2. 视为旧密钥已失效：删除尚未发布的草稿，停止使用旧密钥构建。
3. 生成新密钥对，更新 `plugins.updater.pubkey`，发布递增版本并通知用户手动安装。
4. 旧版本会继续信任泄露的公钥，直到用户完成手动升级；在通知中说明该风险，并建议从官方 Release 页面下载。

不得在仓库、文档、Issue、构建日志或聊天中记录任何真实私钥、口令或令牌。

## 6. 已知偏差：格式检查

本轮 CI 与发布工作流不执行 `cargo fmt --all -- --check`。仓库既有 Rust 源码存在与当前 rustfmt 默认格式不一致的内容，全部格式化会产生大量与本轮发布工程无关的差异。该清理记入后续 backlog，作为独立变更处理；在完成清理前，不要在工作流中启用全量 rustfmt 检查。CI 仍保留 clippy `-D warnings` 与 `cargo test --workspace` 门禁。
