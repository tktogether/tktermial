# 发布运维手册

本文档记录 TKtermial 的更新签名密钥管理、标签发布、草稿验收与回滚流程。文中不包含任何真实密钥、口令或令牌。

## 1. 一次性准备

### 1.1 生成更新签名密钥

更新包使用 minisign 签名，私钥由构建环境在打包时使用，公钥写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。

在仓库根目录直接调用本地 Tauri CLI：

```powershell
./node_modules/.bin/tauri signer generate -w <私钥文件路径>
```

按提示设置非空口令。命令会生成私钥文件与同名的 `.pub` 公钥文件。将 `.pub` 文件的完整内容写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，随应用一起发布。

不要通过 `pnpm tauri ...` 传递私钥、口令等敏感参数：pnpm 会把完整命令行回显到终端和日志。`signer generate` 通过交互提示读取口令，不要把口令放到命令行参数中。

注意：

- 私钥文件与口令不得提交到仓库、不得粘贴到工单或聊天、不得写入构建日志。
- 重新生成密钥会更换更新信任根。已安装的旧版本只信任其内置的旧公钥，无法验证用新私钥签名的更新包。

### 1.2 备份私钥

- 私钥原文至少保存两份，放在不同的离线或加密介质中。
- 口令单独存入密码管理器，不与私钥放在同一位置。
- 定期做恢复演练：在临时目录用备份私钥对测试文件签名，确认备份与口令可用。

恢复演练使用 `Read-Host -AsSecureString` 读取口令，直接调用本地 Tauri 可执行文件，避免口令出现在命令行、`-p` 参数或 shell 历史中：

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY_PATH = '<私钥文件路径>'
$secure = Read-Host -AsSecureString -Prompt '签名私钥口令'
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    ./node_modules/.bin/tauri signer sign --app-version 0.1.0 <测试文件路径>
} finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PATH, Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue
}
```

口令只写入当前 PowerShell 进程的环境变量，脚本结束前清理；不要使用 `pnpm tauri`，因为它会回显完整参数。若改用口令文件注入，应把文件 ACL 限制为仅当前用户可读，读取后立即删除文件并在用完后清理环境变量。`--app-version 0.1.0` 中的版本号为示例，按当前标签去掉 `v` 前缀替换。签名完成后保留测试文件及其 `.sig`，待 1.4 校验通过后再删除。

以上及 1.4、3 中的 PowerShell 代码块包含中文字符串。若另存为 `.ps1` 文件在 Windows PowerShell 5.1 下执行，应保存为 UTF-8 with BOM，或把提示与异常消息改为英文；否则中文可能按 ANSI 解析并导致语法错误。直接粘贴到 PowerShell 7 控制台执行不受此影响。

### 1.3 配置 GitHub Actions Secrets

在仓库 Settings → Secrets and variables → Actions 中新建以下 Repository secrets：

| 名称 | 内容 |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | 私钥文件完整内容 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥口令 |
| `TAURI_UPDATER_PUBLIC_KEY` | `src-tauri/tauri.conf.json` 中 `plugins.updater.pubkey` 的完整 Base64 值 |
| `TAURI_UPDATER_KEY_ID` | 公钥 key id，大写十六进制（当前为 `317704CB9C89AA8D`） |

工作流通过 `${{ secrets.* }}` 引用上述值，并在构建前检查非空、`TAURI_UPDATER_PUBLIC_KEY` 与配置逐字一致、`TAURI_UPDATER_KEY_ID` 与配置公钥解析结果一致；失败即中止发布。日志只输出 key id，不输出私钥、口令或完整公钥。`GITHUB_TOKEN` 由 Actions 自动提供，发布工作流声明的 `contents: write` 权限即可满足创建草稿、编辑说明与上传附件的需要。

注意：GitHub Actions Secrets 为只写，创建后无法在页面或 API 读回，不能替代离线备份。公钥与 key id 同时保留在版本库配置与发布运行手册中；私钥与口令必须另有仓库外离线备份。工作流不校验私钥与公钥是否匹配；该匹配校验必须在每次配置或轮换 Secrets 后按 1.4 手动执行。

### 1.4 校验私钥与 pubkey 匹配

按 1.2 的方法用待配置的私钥对临时文件完成一次签名，然后比较签名与 `src-tauri/tauri.conf.json` 中 `plugins.updater.pubkey` 的 minisign key id。`--app-version` 按当前标签去掉 `v` 前缀填写：

```powershell
function Get-KeyId([string]$value) {
    $bytes = [Convert]::FromBase64String($value.Trim())
    return (-join ($bytes[2..9] | ForEach-Object { $_.ToString('X2') }))
}

$config = Get-Content -Raw src-tauri/tauri.conf.json | ConvertFrom-Json
$pubText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($config.plugins.updater.pubkey))
$pubKeyId = Get-KeyId (($pubText -split "`r?`n")[1])

$sigRaw = Get-Content -Raw <测试文件路径>.sig
$sigText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($sigRaw.Trim()))
$sigKeyId = Get-KeyId (($sigText -split "`r?`n")[1])

if ($pubKeyId -ne $sigKeyId) {
    throw '私钥与 tauri.conf 的 updater pubkey 不匹配'
}
Write-Host "私钥与 pubkey 匹配: $pubKeyId"
```

校验通过后再删除临时测试文件与 `.sig`（不要提前删除）。该检查核对 key id；更新包最终仍由应用内 minisign 验证。

## 2. 标签发布

### 2.1 发布前检查

1. `main` 分支的 CI 通过（`.github/workflows/ci.yml`）。
2. 三处版本号一致：`src-tauri/tauri.conf.json`、根 `package.json`、`src-tauri/Cargo.toml`。本地执行：

   ```powershell
   node scripts/check-release-version.mjs v0.1.0
   ```

3. `docs/releases/v0.1.0.md` 已存在，内容包含版本、主要能力、安装步骤、已知限制与校验和获取方式；发布日期必须在打标签前定稿。`latest.json` 的 `notes` 在构建时从该文件固化，打标签后再改日期会导致 `latest.json` 与 Release 正文不一致。
4. 更新签名私钥与口令已配置到仓库 Secrets，`TAURI_UPDATER_PUBLIC_KEY`/`TAURI_UPDATER_KEY_ID` 与配置一致，并按 1.4 完成私钥与 pubkey 匹配校验。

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

   应包含：安装包（`*-setup.exe`）及其对应 `*.sig`、`latest.json` 与 `SHA256SUMS`。Tauri v2 的 NSIS 更新产物就是带签名的 `*-setup.exe`，不再单独生成 `*.nsis.zip`（仅 v1 兼容模式生成）。

2. 下载附件并核对 `SHA256SUMS`：

   ```powershell
   Get-FileHash .\<安装包文件名> -Algorithm SHA256
   ```

3. 人工复核 `.sig` 的 trusted comment。`.sig` 文件本身是 Base64 文本，必须先解码再匹配；不要对原始 Base64 直接使用 `Select-String`：

   ```powershell
   $sigRaw = Get-Content -Raw .\target\release\bundle\nsis\<更新包文件名>.sig
   $sigText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($sigRaw.Trim()))
   $trusted = $sigText -split "`r?`n" | Where-Object { $_ -like 'trusted comment:*' }
   if (-not ($trusted -match 'version:0\.1\.0')) {
       throw '签名版本不匹配'
   }
   $trusted
   ```

   示例中的 `version:0.1.0` 按当前发布标签去掉 `v` 前缀替换（例如标签 `v0.1.1` 对应 `version:0.1.1`）。该代码块含中文异常消息，另存为 `.ps1` 执行时的编码要求见 1.2。

4. 在干净的 Windows 环境安装：启动应用、建立 SSH 连接、打开 SFTP、创建凭证库并重新解锁。若使用自定义安装目录，卸载后需删除 `HKCU\Software\tktermial\tktermial` 的默认值（上次安装位置）；该值在未勾选“删除应用数据”的卸载后仍会保留，安装包下次会默认指向旧目录。
5. 检查 `latest.json` 的版本、说明与平台签名是否与本版本及 Release 正文一致；说明中的发布日期必须是定稿日期，不得保留占位文案。
6. 上述检查通过后发布草稿：

   ```powershell
   gh release edit v0.1.0 --draft=false
   ```

发布后如需修正说明，更新仓库中的 `docs/releases/v0.1.0.md` 并同步：

```powershell
gh release edit v0.1.0 --notes-file docs/releases/v0.1.0.md
```

Windows 工作流使用 PowerShell 写入 `SHA256SUMS` 与 Release 说明输出，行尾为 CRLF。GitHub 渲染发布说明以及 `Get-FileHash` 人工比对不受影响；若使用 GNU `sha256sum -c` 校验，先转换为 LF：

```powershell
(Get-Content -Raw SHA256SUMS) -replace "`r`n", "`n" | Set-Content -NoNewline -Encoding ascii SHA256SUMS
```

## 4. 回滚与重发

### 4.1 草稿阶段发现问题

尚未发布时，删除草稿和标签，修复后重新创建同版本标签即可：

```powershell
gh release delete v0.1.0 --yes --cleanup-tag
git tag -d v0.1.0
```

`--cleanup-tag` 会同时删除远端标签，无需再单独删除远端标签。修复后重新执行发布前检查并重打标签。

若发布工作流在 `Verify updater signature version` 步骤失败，草稿已经创建但说明未更新、`SHA256SUMS` 未上传。值班人员必须按本节命令删除草稿与标签后再重试；不要直接发布该草稿。

### 4.2 已发布版本发现问题

已发布的标签视为不可变，不要覆盖或强制移动标签。处置方式：

1. 删除 Release 与标签，停止 `releases/latest` 继续指向问题版本：

   ```powershell
   gh release delete v0.1.0 --yes --cleanup-tag
   git tag -d v0.1.0
   ```

2. 修复问题，递增补丁版本（例如 `v0.1.1`），更新三处版本号与 `docs/releases/v0.1.1.md`。
3. 按第 2 节重新发布。已安装用户通过新版本的自动更新升级；不应依赖同版本重发，因为版本号未变化时更新检查不会再次提示。

注意：

- 自动更新只支持升级到更高版本，不提供自动降级。删除 Release 或发布较低版本不会让已升级的客户端回退；如需回退，用户必须手动卸载并安装目标版本。
- 删除 Release 后，仍在旧版本上的用户访问更新端点会失败；已经下载问题版本的用户需要手动卸载或安装修复版本。

## 5. 私钥丢失或泄露

### 5.1 私钥丢失

处理顺序：

1. 先检查 1.2 的离线备份：查找私钥副本及其口令，恢复私钥文件。
2. 用恢复的私钥执行 1.2 的签名演练和 1.4 的 key id 校验。若签名成功且 key id 与 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey` 一致，说明备份可用；只需重新配置 Secrets 或恢复本地文件，不要生成新密钥。
3. 仅当所有备份均丢失、损坏或无法解密时，才更换信任根。必须按以下顺序完成，且全部在发布前执行：
   1. 生成新的密钥对并设置新口令；将新私钥与新口令分别做离线备份（至少两份，口令与私钥分开存放）。
   2. 将新 `.pub` 文件的完整内容写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。
   3. 将新私钥文件的完整内容写入 GitHub Actions Secret `TAURI_SIGNING_PRIVATE_KEY`，将新口令写入 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；同时把新 `plugins.updater.pubkey` 的 Base64 值写入 `TAURI_UPDATER_PUBLIC_KEY`，把其 key id 写入 `TAURI_UPDATER_KEY_ID`。四个 Secret 都必须替换为本次新密钥的值。
   4. 按 1.4 用新私钥重新校验 key id，确认签名 key id 与更新后的 `plugins.updater.pubkey` 一致。
   5. 以上步骤完成后再发布递增版本。旧版本内置的是旧公钥，无法验证新密钥签名的更新包，用户需要从 Release 页面手动下载安装一次；从该版本起恢复自动更新。不要复用旧标签发布更换信任根后的构建。

   顺序不可颠倒：若只更新 `plugins.updater.pubkey` 而未替换 Secrets，工作流仍会用旧私钥签名，产物签名将与新 pubkey 不匹配。

### 5.2 私钥或口令泄露

1. 立即在 GitHub 仓库 Secrets 中删除 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，停止使用旧密钥构建；删除尚未发布的草稿，视为旧密钥已失效。
2. 生成新的密钥对并设置新口令，完成新私钥与新口令的离线备份（至少两份，口令与私钥分开存放）。
3. 将新 `.pub` 文件的完整内容写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。
4. 将新私钥文件的完整内容写入 `TAURI_SIGNING_PRIVATE_KEY`，将新口令写入 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，并将新公钥与其 key id 分别写入 `TAURI_UPDATER_PUBLIC_KEY`、`TAURI_UPDATER_KEY_ID`，替换旧 Secret 的值。
5. 按 1.4 重新校验 key id，确认签名与更新后的 `plugins.updater.pubkey` 匹配。
6. 发布递增版本并通知用户手动安装；说明旧版本会继续信任泄露的公钥，直到用户完成手动升级，建议从官方 Release 页面下载。

不得在仓库、文档、Issue、构建日志或聊天中记录任何真实私钥、口令或令牌。

## 6. 已知偏差：格式检查

本轮 CI 与发布工作流不执行 `cargo fmt --all -- --check`。仓库既有 Rust 源码存在与当前 rustfmt 默认格式不一致的内容，全部格式化会产生大量与本轮发布工程无关的差异。该清理记入后续 backlog，作为独立变更处理；在完成清理前，不要在工作流中启用全量 rustfmt 检查。CI 仍保留 clippy `-D warnings` 与 `cargo test --workspace` 门禁。
