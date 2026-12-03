# Codex Workbench for fnOS

这是一个自托管的飞牛 OS 应用，通过官方 Codex CLI 的 App Server 协议提供项目会话、实时输出、模型和推理强度选择、斜杠命令、操作审批和任务中断。

## 安装与登录

1. 在支持[统一网关](https://developer.fnnas.com/docs/core-concepts/gateway-registration/)的 x86_64 飞牛 OS 中，打开应用中心，手动安装 `dist/fn-codex-ui-0.1.8-x86_64.fpk`。此为本地测试用未签名包。
2. 启动应用并从飞牛桌面打开 Codex Workbench。首次启动会从 `registry.npmjs.org` 下载官方 CLI，验证 SHA-512 后解压并检查 App Server。NAS 本身需要能访问官方 npm 仓库和 Codex 服务。下载失败时，可在「设置 → Codex CLI」重试。
3. 在应用中选择「登录 ChatGPT」，打开授权页面并输入设备码。若账号或组织要求启用设备码授权，请按官方页面提示设置。授权完成后页面会自动更新。
4. 在飞牛应用设置中授权项目目录。若修改授权后应用仍显示原目录列表，从应用中心重启应用。随后在页面顶部打开目录选择器，逐级浏览已授权的 NAS 目录，也可以输入绝对路径或使用内置工作目录。

应用仅对飞牛管理员开放，共用一个应用实例和 ChatGPT 账号。Codex 以飞牛的应用用户运行，文件访问仍须满足 NAS 文件权限。工作目录默认使用 Codex 的 `workspace-write` 沙箱，超出沙箱的命令或改动由 CLI 发起审批。

## 输入框

点击会话中的 NAS 绝对路径链接，可在工作台打开对应文件夹。文件链接会定位到目标文件，点击文件名可下载。文件夹和文件须位于已授权目录内。

在新会话首页按 `Alt+1` 直接发送「了解项目」，按 `Alt+2` 直接发送「审查改动」。点击引导提示会先填入输入框。

CLI 上报输出 token 后，输入框底部显示本轮平均输出速度（token/s）。计算使用本轮经过时间，包含工具执行等等待时间。

在输入框选择「计划模式」可以让 Codex 先拟定方案。方案生成后，点击「批准方案并执行」开始实施。任务运行期间，可继续在输入框输入补充要求，点击「发送引导」或按 Enter 发送给当前任务。

输入框里的「请求批准」默认由你处理权限升级请求。「帮我批准」把权限升级请求交给 Codex 的审批代理评估。更改后在下一轮普通任务或方案执行时生效。

用量栏显示当前会话已用的上下文 token 和容量。登录后，额度摘要显示各周期的已用百分比，点击可查看重置时间。

会话空闲时，点击「撤回上一轮」或输入 `/undo`，确认后即可移除最近一轮会话记录。工作区文件会保留。原提示会恢复到空白输入框，已有草稿时可从弹窗复制原提示。此功能需要支持 `thread/revert` 的 Codex CLI 和分页会话历史。

推理强度菜单显示所选模型支持的档位。「继承强度」沿用会话或 CLI 配置。使用「默认模型」时，明确选择强度会同时使用 CLI 模型列表推荐的默认模型。

在输入框输入 `/` 查看命令。用方向键选择、Enter 执行、Esc 关闭菜单，也可以点击命令。

- 会话管理包括 `/new`、`/resume [名称或 ID]`、`/rename [名称]`、`/fork`、`/archive`、`/delete` 和 `/compact`。
- 任务命令包括 `/model [模型 ID]`、`/effort`（也可用 `/reasoning`）、`/plan [任务]`、`/fast`、`/goal [目标]`、`/steer <引导内容>` 和 `/stop`。
- `/review` 启动未提交改动审查，也可用 `/review --base main` 指定基准分支。用 `/diff` 查看 Git 差异和未跟踪文件列表。
- `/status` 查看会话状态，`/usage` 查看账号配额，`/mcp`、`/skills`、`/apps`、`/plugins` 和 `/hooks` 查看连接或项目能力。
- `/help` 显示完整菜单以及终端、IDE 或特定运行环境命令的适用条件。部分 Web 命令需要较新的 Codex CLI。

## CLI 更新

运行时存放在飞牛应用的数据目录。应用启动后及每隔一天检查官方稳定版，也可在设置中手动刷新。点「安装更新」后，新版会先在临时 Codex 数据目录中通过协议检查，当前任务或登录授权完成后再切换。应用保留一个上一版本，可从设置回退。会话和账号数据存放在单独的目录中，更新和回退时继续使用。

## 项目许可

本项目自有代码采用 [PolyForm Noncommercial License 1.0.0](LICENSE)。允许个人学习、自用及其他协议允许的非商业用途；商业使用须另行取得权利人授权。协议也列出了对特定机构的许可。

转发源码、修改版或 FPK 时，须保留 [NOTICE](NOTICE) 中的项目来源声明，并附上许可证全文或其中列出的官方协议网址。第三方依赖继续适用各自的许可证，见 [Markdown-it](web/vendor/markdown-it.LICENSE) 和 [highlight.js](web/vendor/highlight.LICENSE)。

## 构建与本地开发

需要 Go 1.26 和[官方 fnpack](https://developer.fnnas.com/docs/cli/fnpack/)。

发布新版 FPK 前，先更新 `fn-codex-ui/manifest` 的版本号，同步更新 `codex.go` 中的客户端版本和上面的安装包文件名。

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
