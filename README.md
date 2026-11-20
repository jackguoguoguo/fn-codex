# Codex Workbench for fnOS

这是一个自托管的飞牛 OS 应用，通过官方 Codex CLI 的 App Server 协议提供项目会话、实时输出、模型选择、操作审批和任务中断。

## 安装与登录

1. 在支持[统一网关](https://developer.fnnas.com/docs/core-concepts/gateway-registration/)的 x86_64 飞牛 OS 中，打开应用中心，手动安装 `dist/fn-codex-ui-0.1.0-x86_64.fpk`。此为本地测试用未签名包。
2. 启动应用并从飞牛桌面打开 Codex Workbench。首次启动会从 `registry.npmjs.org` 下载官方 CLI，验证 SHA-512 后解压并检查 App Server。NAS 本身需要能访问官方 npm 仓库和 Codex 服务。下载失败时，可在「设置 → Codex CLI」重试。
3. 在应用中选择「登录 ChatGPT」，打开授权页面并输入设备码。若账号或组织要求启用设备码授权，请按官方页面提示设置。授权完成后页面会自动更新。
4. 在飞牛应用设置中授权项目目录。若修改授权后应用仍显示原目录列表，从应用中心重启应用。随后在页面顶部选择目录，输入 NAS 上的绝对路径，或者使用内置工作目录。

应用仅对飞牛管理员开放，共用一个应用实例和 ChatGPT 账号。Codex 以飞牛的应用用户运行，文件访问仍须满足 NAS 文件权限。工作目录默认使用 Codex 的 `workspace-write` 沙箱，超出沙箱的命令或改动由 CLI 发起审批。

## CLI 更新

运行时存放在飞牛应用的数据目录。应用启动后及每隔一天检查官方稳定版，也可在设置中手动刷新。点「安装更新」后，新版会先在临时 Codex 数据目录中通过协议检查，当前任务或登录授权完成后再切换。应用保留一个上一版本，可从设置回退。会话和账号数据存放在单独的目录中，更新和回退时继续使用。

## 构建与本地开发

需要 Go 1.26 和[官方 fnpack](https://developer.fnnas.com/docs/cli/fnpack/)。

```bash
bash build.sh
```

Windows PowerShell

```powershell
./build.ps1 -Go go -Fnpack fnpack
```

用已有的官方 CLI 在本机联调。示例使用独立的测试数据，仅监听环回地址。

```powershell
$cli = (Get-Command codex.exe).Source
go run . -dev 8765 -data .build/local-data -cli "$cli"
```

在浏览器打开 `http://127.0.0.1:8765/app/fn-codex-ui/`。

参考 [Codex App Server 协议](https://learn.chatgpt.com/docs/app-server)和[飞牛应用入口文档](https://developer.fnnas.com/docs/core-concepts/app-entry/)。
