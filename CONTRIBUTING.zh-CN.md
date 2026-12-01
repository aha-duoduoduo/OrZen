# 参与 OrZen

[English](CONTRIBUTING.md)

谢谢你来帮忙。OrZen 刻意做得小而安静，有些功能是故意不做的。动手做新功能之前，先开一个 issue 商量；修错、性能改进和新 Agent 的适配器随时欢迎。

## 准备

- Xcode 26、[XcodeGen](https://github.com/yonaskolb/XcodeGen)、Node.js 22.18 或更新、Go。
- `cd Host && npm ci`，然后用下面这些脚本。每个只打印几行结论，完整输出存进日志，最后一行是日志的位置。

| 检查 | 命令 |
|---|---|
| Host 的测试与类型检查 | `scripts/test-host.sh`（加文件名里的词只跑一部分：`scripts/test-host.sh limits`） |
| 共用的 Swift 包 | `scripts/test-kit.sh` |
| 隧道（Go） | `scripts/test-tunnel.sh` |
| Mac App 能否编过 | `scripts/build-mac.sh`；`scripts/dev-app.sh` 编完打开测试副本 |
| 一个目录里有没有个人信息 | `scripts/check-public.py <目录>` |

测试副本有自己的标识，可以和装好的 OrZen 同时运行。用你自己的 Apple 开发者团队构建时，先把 [Config/identity.xcconfig](Config/identity.xcconfig) 里的团队编号 `ORZEN_TEAM_ID` 和标识 `ORZEN_BUNDLE_ID` 改成你自己的；App 的名字、文件夹和端口也在这份设置里。想用这份源码里的 Host 代替 App 自带的，运行 `Host/scripts/install-launch-agent.sh`。

只跑和改动相关的检查。要用真实的 Agent 测，`Host/scripts/*-e2e.ts` 会在临时端口和临时数据目录上另起一个 Host，不影响你正在用的那个。

## 代码怎么组织

[DETAILS.md](DETAILS.md) 列出每个目录和文件做什么。整体是这样：

```text
OrZen 客户端（Mac App）
   │  WebSocket：方法、事件、附件；每台设备自己的令牌
   ▼
OrZen Host，每台主机一个（Node.js、SQLite）
  ├─ 对话、轮次、分支、任务：归 Host 所有
  ├─ Agent 适配层：Claude Code（Agent SDK）、Codex（app-server）、Pi（RPC）、ACP
  └─ 扩展：交接、子代理、团队、定时、媒体、文件、用量……
```

简单说：

- `Host/`：每台主机上的服务。`src/contracts/` 是适配器和扩展能看到的全部；`src/agents/` 每个 Agent 一个适配器；`src/extensions/` 放各项功能；内核保持很薄（[docs/host.md](docs/host.md)、[docs/extensions.md](docs/extensions.md)）。
- `OrZenMac/`：Mac App。`OrZenShared/`：App 的模型、排版与设计。`OrZenKit/`：协议与连接，一个 Swift 包。
- `Tunnel/`：设备之间的加密隧道，基于 Tailscale 的库。

代码守的几条规矩：

- 一个文件只做一件事，超过 700 行按职责拆开。
- Host 的适配器和扩展只依赖 `src/contracts/`，测试会检查。
- 一种意思只用一个图标，各处一样：选定的图标在 `OrZenShared/Design/StepSymbols.swift` 和 `RequestMark.swift`。
- 界面文字走字符串目录，中英文都要有。
- 改界面要亲眼看：合并请求里附上截图。

## 合并请求

- 一个合并请求只做一件事，说明写清楚做了什么、为什么。
- 提交用 GitHub 的匿名邮箱（Settings › Emails › Keep my email addresses private）。
- 合并的请求会带进下一次发布，作者仍是你，你不需要为此做什么。

## 许可证

提交贡献即表示你同意它按 [MIT 许可证](LICENSE) 发布。
