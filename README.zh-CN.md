<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="Brand/orzen-mark-white.svg">
    <img src="Brand/orzen-mark-black.svg" width="84" alt="OrZen 标志">
  </picture>
</p>

<h1 align="center">OrZen</h1>

<p align="center">
  <b>跨主机、跨 Agent 的原生编程工作区，Mac 与手机体验一致。</b>
</p>

<p align="center">
  <a href="https://github.com/aha-duoduoduo/OrZen/releases/latest"><img src="https://img.shields.io/badge/download-OrZen.dmg-0A84FF" alt="下载 OrZen.dmg"></a>
  <img src="https://img.shields.io/badge/macOS-26%2B-111111?logo=apple" alt="macOS 26+">
  <img src="https://img.shields.io/badge/Apple%20silicon-required-555555" alt="Apple 芯片">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2EA44F" alt="MIT 许可证"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文
</p>

OrZen 把 Claude Code、Codex、Pi、Antigravity 和其他支持 ACP 的编程 Agent 统一到同一套界面里。每台主机（Mac、Linux 服务器、NAS）运行 OrZen Host 保存对话，Mac、iPhone、iPad 客户端随时直连全部主机，切换 Agent 或更换设备都不打断正在做的工作。

<p align="center">
  <img src="docs/images/readme/zh/hero-workspace.png" width="880" alt="OrZen Mac 与 iPhone 工作区">
</p>

## 统一界面与多主机，更好的远程控制体验

做 OrZen 的初衷，是在各处都获得一致的 Agent 使用体验，随时随地用手机就能顺畅推进工作。

我不希望 UI 堆砌过多信息——所有我认为没有意义的界面、功能，以及可能分散注意力的元素，都被删除或不添加。

在移动端，绝大多数交互都围绕**手势、滑动与点击**原生设计，而不是包装一个 TUI 界面在手机屏幕里搏斗。

- **各家 Agent 统一接入，随时切换**  
  对话中途随时切换 Agent 或模型，上下文自动接上，分支、回退、文件还原与项目记忆全部跟着走。

- **多台主机统一管理**  
  多台主机汇总在同一列表里，局域网直连、在外走加密隧道，MCP、Skill 与提示词跨主机同步。  
  针对其他主机登录和配置 Claude Code 的麻烦，还支持**直接借用 Mac 上已登录的 Claude Code**，无需重复安装与配置。

- **iPhone / iPad 可以作为主力客户端**  
  随时跨主机新建和续接对话、切换 Agent 与模型、收发照片视频与文件、管理子代理与旁问、审批计划和权限。  
  配合 [UCU](https://github.com/aha-duoduoduo/UCU)，你甚至可以**远程应答 Mac 的系统授权与密码框**——如果你经历过 Agent 卡在权限很久而后知后觉，你应该知道我在说什么。

- **灵动岛、锁屏与通知直接处理**  
  哪个项目在运行、跑了多久、有没有请求等你确认，在灵动岛和锁屏上一眼就能看清；权限请求可以直接在通知或锁屏上允许与拒绝，不用每次解锁打开应用。

iOS App 正在 TestFlight 小范围测试。

<p align="center">
  <img src="docs/images/readme/zh/mobile-experience.png" width="880" alt="OrZen 移动端体验：权限确认、跨 Agent 对话与灵动岛实时状态">
</p>

## 按项目，或者按对话

- **按项目分组**  
  列表按项目排序，同一项目下的所有对话收在一起，适合专注推进单个项目与团队分工。

- **按对话排列**  
  将全部对话按活跃时间统一排序，协调对话、置顶与近期动态一目了然，适合同时推进多件事时快速掌握全局，也适合搭配协调模式使用。

<p align="center">
  <img src="docs/images/readme/zh/list-modes.png" width="880" alt="按项目分组与按对话排列双视图对比">
</p>

## 对话间通信与协调模式（Project 模式）

同时开发多个关联项目时，让不同项目的对话直接沟通，就能省去人工来回转述。

而在单个大项目里，对话一多，**人的注意力**很快成为瓶颈；反过来只用一个对话处理全部问题，又会导致**模型注意力分散**、上下文迅速膨胀与频繁压缩。

OrZen 的协调模式（类似 Project 模式）把对话本身组织成协作单元——在项目里一句话就能把零散对话组织成团队：

- **对话之间直接通信**  
  任意两个对话可以跨 Agent、跨项目、跨主机互相发消息、等回话或委派子代理，共享项目记忆，并自动避免同一仓库里的文件修改冲突。

- **用一个协调对话管理整个项目**  
  项目越来越大时，指定一个协调对话统管全局：它维护任务板、把工作分配给各自负责的角色对话、按难度调整模型与思考强度、协调合并与发布，同时决定是否新增负责角色，或归档不再需要的对话。

- **跨项目自动流转**  
  发往另一个项目的消息，如果对方已启用协调模式，会自动交由对方的协调对话分派，多项目联动效率更高。

例如：

> “把当前项目的对话整理成团队。”  
> “把这份接口改动发给后端那个对话，等它改完一起联调。”  
> “去 Linux 主机上的服务部署项目问一下现在跑的是哪个版本，有问题一起改。”  
> “把测试角色换成 Pi 上的 DeepSeek，思考强度调到 Max。”

<p align="center">
  <img src="docs/images/readme/zh/coordinator-mode.png" width="880" alt="OrZen 协调模式：多角色协作与自动汇总">
</p>

## 用自然语言设置和控制

项目图标、定时巡检、对话迁移与角色交接这类控制能力全部开放给 Agent，直接用自然语言就能完成。

- **给项目设计并设置图标**  
  OrZen 会自动识别项目内的图标；如果没有，可以让 Agent 生成几套方案，选定后直接设置为当前项目图标。

- **设置定时巡检与跟进提醒**  
  按周期自动运行检查，或稍后跟进构建与部署进度；没有新情况时静默折叠，有异常时主动通知。

- **迁移、交接与检索对话**  
  可以先从临时聊天开始，聊成熟后再转为正式项目；也能将对话完整迁移到另一台主机、把过长的角色对话整理交接给新对话，或检索本机所有历史对话。

例如：

> “给这个项目设计几个侧边栏图标让我选，选好直接换上。”  
> “每天早上跑一次日志巡检，看看有没有异常数据。”  
> “把这个聊天挪到 Documents 目录下新建的项目文件夹里。”

## 快速上手

需要 Apple 芯片、macOS 26 及以上，以及至少一个已安装并登录的编程 Agent（[Claude Code](https://docs.anthropic.com/claude-code)、[Codex](https://github.com/openai/codex)、[Pi](https://github.com/badlogic/pi-mono)、Antigravity 或支持 [ACP](https://agentclientprotocol.com) 的 Agent）。

1. 从 [Releases](https://github.com/aha-duoduoduo/OrZen/releases/latest) 下载安装 **OrZen.dmg**，打开后自动部署自带的 Host 并识别本机已安装的 Agent 与已有对话。
2. 接入更多主机或客户端时，用安装命令或一次性邀请链接即可加入。

提示 OrZen 没有权限读取文件夹时，先在“系统设置 → 隐私与安全性 → 文件与文件夹”里允许 OrZen，再在终端重新启动 Host（正在运行的任务会中断）：

```bash
launchctl kickstart -k gui/$(id -u)/com.infinite-explorations.orzen-host
```

## 文档

- [目录说明](DETAILS.md) · [Host 与协议](docs/host.md) · [扩展机制](docs/extensions.md)
- [连接与隧道](docs/connection.md) · [跨主机协作](docs/cross-machine-conversations.md) · [子代理与团队](docs/subagents.md)
- [回退与分支](docs/branching.md) · [富媒体](docs/rich-media.md) · [上下文压缩](docs/compaction.md) · [提示词分层](docs/prompts.md) · [语音识别插件](docs/voice-plugins.md)
- [App 架构](docs/app-architecture.md) · [自带 Host](docs/host-in-app.md) · [热更新与回滚](docs/host-updates.md)

## 参与开发

需要 Xcode 26、[XcodeGen](https://github.com/yonaskolb/XcodeGen)、Node.js 22.18+ 与 Go。

```bash
cd Host && npm ci && cd ..
scripts/test-host.sh
scripts/dev-app.sh
```

更多说明见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)。

## 许可证

代码采用 [MIT 许可证](LICENSE)，名称与标志的使用见 [TRADEMARKS.zh-CN.md](TRADEMARKS.zh-CN.md)。
