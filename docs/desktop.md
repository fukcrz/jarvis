# Jarvis 桌面端

Windows 先行的 Tauri 壳。窗口加载本机 Fastify 服务，数据仍在 `~/.jarvis` 与 `~/.pi/agent`。

## 行为

- 启动时使用系统 Node 22.19+；没有则确认后下载官方 `node.exe` 到 `%LOCALAPPDATA%\jarvis\runtime\`，启动页显示进度
- 传给 Node 的路径会去掉 Windows `\\?\` 前缀，避免部分机器上服务进程以 `EISDIR` / `lstat 'C:'` 退出
- 服务绑定 `0.0.0.0`，默认端口 `9528`（可用 `JARVIS_PORT` 覆盖）
- 服务超过 30 秒仍在启动时显示等待状态，60 秒未就绪或进程异常退出时显示末尾诊断日志
- 关闭窗口会藏到托盘，进程和会话继续跑
- 运行结束通知默认开启；窗口在前台时不弹
- 本机已有 Jarvis 在跑时，窗口直接连上，不另起一份；退出桌面壳也不会关掉那份服务
- 端口被非 Jarvis 程序占用时自动往后顺延（最多 20 个），启动页会写明换成了哪个；`JARVIS_PORT` 显式指定时不顺延
- 就绪后比对 `/api/health` 的 `appVersion` 与客户端版本，不一致时提示一次：多半是更新后旧服务没退，托盘「重启服务」可解决
- 自动更新按设置里的「更新通道」读取清单：正式版读 `releases/latest/download/latest.json`，测试版读 `releases/download/updater-beta/beta.json`（默认正式版，记在 `~/.jarvis/desktop.json` 的 `updateChannel`）。测试版清单读不到时退回正式版清单。网页界面和服务没起来时的桌面端更新走同一个通道。启动后以及每 30 分钟检查一次；有新版本先确认下载，下载完成后再确认安装。下载显示进度，失败可重试。同一版本点过稍后，本次运行不再自动弹。有会话在跑时先提示数量，确认后停止本壳启动的后端，再退出并安装。Windows 更新器的 `cleanup_before_exit` 同样清理后端，避免更新后继续复用旧进程
- 主窗口由 Rust 创建（label 仍为 `main`），`on_download` / `on_navigation` / `on_new_window` 三个策略挂在 `WebviewWindowBuilder` 上；`tauri.conf.json` 里不能再写 `app.windows`，否则 label 冲突会让启动直接崩溃（已有测试守着）
- 下载一律由桌面壳接管：先落 `%TEMP%\jarvis\downloads\`，下载完成后弹原生「另存为」，保存成功发一条「已保存」通知（点击在资源管理器定位）；取消则清掉临时目录，启动时清扫上次残留
- 外链（含 `target=_blank`、`window.open`、`mailto:`、`tel:`）一律交系统处理，**绝不替换 Jarvis 窗口**；本机服务与 Tauri 内部页面留在窗口内
- 本地文件可以从预览弹窗用系统默认程序打开（`open_path`），可执行文件（`.exe/.msi/.bat/.ps1` 等）拒绝

## 开发

需要 Rust `stable-msvc` 与 VS Build Tools（C++ 工作负载）。

```bash
npm run build
npm run desktop:dev
```

不要对正在使用的 9528 生产服务做重启。本地可：

```bash
set JARVIS_PORT=39528
npm run desktop:dev
```

## 更新后图片报服务端错误

如果 `/api/files` 读取同一张图片不带 `v` 返回 200、带 `v` 返回 500 且报 `Unrecognized key: "v"`，表示网页已更新，但后端仍是更新前的进程。仅刷新网页或重新打开桌面窗口不会替换这个进程。

这次已在实际环境确认：旧后端在 2026-10-10 08:45 启动，0.1.17 文件于 08:52 覆盖安装，后续打开的新桌面壳复用了旧后端。完整新版在隔离服务的桌面和移动视口中通过 26 项本地图片缓存检查。

恢复现有环境需要在会话任务结束后，由用户触发实际服务重启。若新桌面壳只是连接既有服务，其托盘退出不会停止那个服务；应确认旧进程确实退出后再启动客户端。代码修复保证以后通过更新器退出时清理本壳启动的服务，不接管或强杀独立启动的服务。

桌面生命周期回归使用临时目录和随机端口，检查服务启动后持续运行、更新资源清理后端口释放、重复清理及退出后拒绝启动：

```bash
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

## 发布

```bash
npm run desktop:build
```

CI（`.github/workflows/release-desktop.yml`）在推送 `vX.Y.Z` 或 `vX.Y.Z-beta.N` 标签时构建 NSIS 安装包。更新签名私钥放在 GitHub Actions secrets：`TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。

### 更新内容

发版时 `scripts/release-notes.mjs` 自动生成更新内容：取上一个正式版标签到当前标签之间的提交标题（去掉 `type(scope):` 前缀，跳过 `chore(release)` 与 chore/docs/test/style/build/ci），一行一条。同一份内容写进更新清单的 `notes`（更新弹窗显示）和 GitHub Release 说明。没有可用提交时退回 `Jarvis <版本>`。

本地看某个版本的更新内容：

```bash
node scripts/release-notes.mjs --version 0.1.32
```

### 两个通道

| 标签 | GitHub Release | 写入的更新清单 |
| --- | --- | --- |
| `v0.1.28-beta.1` | 预发布（prerelease），不会成为 latest | 只写 `beta.json` |
| `v0.1.28` | 正式版，设为 latest | `latest.json`，并在不低于当前测试版时写 `beta.json` |

- `beta.json` 放在固定的预发布 Release `updater-beta` 的附件里，每次覆盖；不要删这个 Release。
- 测试版用户总能拿到测试版和正式版中较高的版本：`0.1.28-beta.2 < 0.1.28 < 0.1.29-beta.1`（SemVer 预发布排序）。
- 正式版用户只看 `releases/latest`，预发布不影响它。
- 版本号只用 `X.Y.Z` 或 `X.Y.Z-beta.N`，不要带 `+构建元数据`。项目只打 NSIS 包（MSI 才要求预发布标识是纯数字）。
- 从测试版切回正式版不会降级，等下一个更高的正式版再更新。

### 发测试版

```bash
node scripts/bump-version.mjs 0.1.28-beta.1   # 改 package.json、package-lock.json、Cargo.toml、Cargo.lock
git commit -am "chore(release): 更新版本至 0.1.28-beta.1"
git tag v0.1.28-beta.1
git push origin main v0.1.28-beta.1
```

继续修就递增 `beta.2`、`beta.3`……

### 转正

测试版验证没问题后，在同一代码上改成正式版本号再打标签：

```bash
node scripts/bump-version.mjs 0.1.28
git commit -am "chore(release): 更新版本至 0.1.28"
git tag v0.1.28
git push origin main v0.1.28
```

正式版会同时更新 `latest.json` 和 `beta.json`，测试版用户也会升到 `0.1.28`。清单脚本会校验标签和 `package.json` 版本一致，不一致直接失败。

本地试跑清单脚本（不联网、不上传）：

```bash
JARVIS_NSIS_DIR=<含 exe 和 .sig 的目录> JARVIS_CURRENT_BETA=0.1.27 GITHUB_REF_NAME=v<版本> node scripts/write-desktop-latest-json.mjs
```
