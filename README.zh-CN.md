<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="Brand/orzen-mark-white.svg">
    <img src="Brand/orzen-mark-black.svg" width="84" alt="OrZen 标志">
  </picture>
</p>

<h1 align="center">OrZen</h1>

<p align="center">
  <b>所有 Harness，所有主机，一个工作区。</b>
</p>

<p align="center">
  <a href="https://github.com/aha-duoduoduo/OrZen/releases/latest"><img src="https://img.shields.io/badge/下载-OrZen.dmg-0A84FF" alt="下载 OrZen.dmg"></a>
  <img src="https://img.shields.io/badge/macOS-26%2B-111111?logo=apple" alt="macOS 26+">
  <img src="https://img.shields.io/badge/Apple%20芯片-必需-555555" alt="需要 Apple 芯片">
  <a href="LICENSE"><img src="https://img.shields.io/badge/许可证-MIT-2EA44F" alt="MIT 许可证"></a>
</p>

<p align="center">
  <a href="https://orzen.app/zh">官网</a> · <a href="README.md">English</a> · 简体中文
</p>

<br>

<h3 align="center">OrZen 是我为自己做的 ADE，它本质上与其他更优秀的 ADE 并没有什么不同</h3>

<p align="center">
  我在 OrZen 中加入了我对日常使用 Agent 的一些理解
</p>

<br>

<p align="center">
  <img src="docs/images/readme/zh/hero-workspace.webp" width="880" alt="OrZen Mac 与 iPhone 工作区">
</p>

<p align="center">
  <sub>当前支持：Claude Code · Codex · Pi · Antigravity · OpenCode · DeepSeek Harness · <a href="https://agentclientprotocol.com">ACP</a></sub>
</p>

<br>

- **同时使用多个 Harness 与模型**：在同一个应用里使用多家 Harness 与模型，随时切换，也可以让它们互相配合。
- **或许更好的移动端体验**：原生 iOS 客户端，手势优先，出门自动切换远程连接，在灵动岛和锁屏上就能查看状态、批准权限。
- **快速把多台主机连到一起**：一行命令把 Linux 服务器、Windows 主机（基于 WSL）或 NAS 加入 OrZen。
- **Harness 可在主机间借用**：任意 Harness 只需在一台主机安装并配置好，就能在你的所有主机上直接使用，无需重复安装。
- **更简单的通信与协调模式**：任意对话可以跨 Agent、跨项目、跨主机互相找到并直接通信，交给一个协调对话来管理大型项目。
- **自然语言优先**：把更多查看和设置的权限交给 Agent，大部分配置与对话管理（移动、归档、调整模型等）直接说一句话就行。

## 为什么做 OrZen

- **简单的界面**：我对绝大多数 Harness 的 GUI 界面都不太满意。它们多半复杂、臃肿，充斥着噪音般的元素和选项，我只想要一个留着我关心的部分的界面。
- **流畅的操作**：Codex 曾经是我最喜欢的 ADE 界面，但后来它变得卡顿，不管是切换对话，还是在长对话里滚动。
- **移动端体验**：多数 ADE 的移动端体验简直是噩梦，这个噩梦甚至从我打算把手机连上电脑的那一刻就开始了。
- **多主机互联**：我有多台主机，不管是 Mac、Windows 主机还是 Linux 服务器，我希望它们彼此知道对方的存在。
- **任意对话通信**：我厌倦了在不同对话之间来回搬运信息，或者反复交代它们各自该做什么，我希望这一切都是自发的。

至于混合使用多个 Harness 和模型，以及协调模式、项目模式还是团队模式——随你怎么叫，它们都是顺势支持的。

## 目录

- [快速开始](#快速开始)
- [多个 Harness 与模型](#多个-harness-与模型)
- [移动端与远程控制](#移动端与远程控制)
- [多台主机与借用](#多台主机与借用)
- [对话通信与协调模式](#对话通信与协调模式)
- [用自然语言操作](#用自然语言操作)
- [语音输入](#语音输入)
- [一些细节](#一些细节)
- [文档](#文档) · [参与开发](#参与开发) · [许可证](#许可证)

## 快速开始

### 0. 你必须拥有一台 Mac

是的，OrZen 不是跨平台 ADE，客户端只支持 Apple 设备。你当然可以在其他操作系统上安装 Host，但一切都需要从一台 Mac 开始。

### 1. 确保你使用的 Harness 已经安装命令行程序

OrZen 通过各家 Harness 的**命令行程序**（CLI）工作，**而非桌面 App**。如果只安装了 Codex、Antigravity、Claude、OpenCode 或 DeepSeek 的桌面客户端，OrZen 无法调用它们——请先在终端安装并登录你要用的命令行程序。

### 2. 安装 Mac App

需要 **Apple 芯片**与 **macOS 26 及以上**。从 [Releases](https://github.com/aha-duoduoduo/OrZen/releases/latest) 下载 **OrZen.dmg**，拖进“应用程序”后打开。

### 3. 首次启动

1. **建立或加入设备网络**：首次打开会询问“这是你的第一台设备吗？”，第一次使用选择“这是第一台设备”。

   如果你有多台 Mac，在另一台 Mac 上安装时会自动认出已经配置好的设备（需要两台 Mac 使用同一 Apple ID 并开启 iCloud 钥匙串）。如果 Apple ID 不同，在第一台 Mac 的设置里生成邀请链接加入即可。

2. **识别已安装 Harness 与可选 UCU**：OrZen 会自动识别本机已经安装好的 Harness；如果只安装了桌面 App 而没有安装 CLI，它会直接列出安装和登录命令，你也可以自己手动安装和登录。

   同时可选安装 [UCU](https://github.com/aha-duoduoduo/UCU)——它是与 OrZen 深度整合的 Computer Use 工具，让任何 Harness 的 Agent 都能更快、更省 Token 地操作 Mac，并把系统权限和密码框转到 OrZen 远程处理。是的，你可以在手机上批准 Mac 的权限弹窗，或者直接输入密码。

3. **导入已有对话**：选择“导入”，可以把各家原来的历史会话在后台完整带进 OrZen 继续使用。

   也可以先“跳过”，以后随时在“设置 › 扩展 › 导入旧会话”里挑选导入。

### 4. 加入更多主机和客户端

- **iPhone 与 iPad**：安装后打开即可，无需任何配对或连接操作。

  移动端同样通过 iCloud 钥匙串自动配对并连接；如果你的 iPhone 或 iPad 与 Mac 使用的 Apple ID 不同，也可以在 Mac 的“设置 › 设备与连接”里点击“添加客户端”旁的“邀请”，扫码手动加入。

- **Linux 服务器与 Windows（WSL）**：在 Mac 的“设置 › 设备与连接 › 添加主机”里选择“新服务器”，拷贝生成的一行命令到目标主机上执行。

  命令会自动完成安装、建立隧道并连接回你的 Mac，全程不需要手动配置。

如果 Mac 上提示 OrZen 没有权限读取某个文件夹，先在“系统设置 › 隐私与安全性 › 文件与文件夹”里允许 OrZen，再在终端重新启动 Host（正在运行的任务会中断）：

```bash
launchctl kickstart -k gui/$(id -u)/com.infinite-explorations.orzen-host
```

## 多个 Harness 与模型

- **切换时保留上下文**：同一个对话里随时可以换成另一家 Harness 的另一个模型，无缝继承之前的上下文。
- **分支、回退与项目记忆**：这些功能由 OrZen Host 管理，不依赖某一家 Harness。同一个项目下的所有对话共用同一份项目记忆。
- **统一配置**：各家 Harness 的 MCP、Skill 与全局提示词可以在设置里集中管理，修改后同步到其他主机。

## 移动端与远程控制

iPhone 和 iPad 客户端与 Mac 共享对话能力：新建对话、切换 Harness 与模型、发送照片视频和文件、查看子代理与旁问、回答提问、批准计划，都可以在移动端完成。

- **面向触控的交互**：列表、输入框、模型选择和卡片操作围绕滑动与点击设计，而非把桌面界面或命令行直接缩小放进手机。
- **灵动岛、锁屏与通知**：在灵动岛和锁屏上可以看到当前运行中的项目、持续时间以及是否有请求等待处理；权限请求可以直接在锁屏或通知上允许或拒绝。
- **远程处理 Mac 系统弹窗**：配合 [UCU](https://github.com/aha-duoduoduo/UCU)，Mac 上出现的系统授权框和密码框会同步到 OrZen 的请求卡片里，不在电脑前也能批准，或通过 Face ID 确认后填入密码。
- **自动切换连接方式**：在局域网加密直连与外部加密隧道（Tailcat）之间自动切换，无需任何注册和配置。

<p align="center">
  <a href="https://orzen.app/zh#get"><img src="docs/images/readme/zh/testflight-badge.svg" height="44" alt="加入 TestFlight"></a>
</p>

## 多台主机与借用

- **一行命令添加主机**：在 Mac 设置里生成安装命令，到目标主机上执行后，会自动完成安装、建立隧道并加入你的设备网络。
- **在主机之间借用 Harness**：任意 Harness 只要在其中一台主机安装并登录，其他没有安装的主机可以借用它的登录和额度。文件读写、命令执行、项目记忆以及各自配置的 MCP 与 Skill，仍在对应主机本地运行。
- **跨主机迁移对话**：可以把一条对话连同历史记录、子对话和附件，完整移到另一台主机的项目文件夹里继续。

## 对话通信与协调模式

<p align="center">
  <img src="docs/images/readme/zh/coordinator-mode.webp" width="880" alt="OrZen 协调模式：多角色协作与自动汇总">
</p>

单个对话处理整个项目时，上下文很容易变长、反复触发压缩；开很多独立对话分别处理，又要在多个对话之间来回转述。

OrZen 通过任意对话间的通信功能实现协调（团队/项目）模式：

- **对话之间直接通信**：任意两个对话可以跨 Agent、跨项目、跨主机互相找到、发送消息、等待回复和传递文件，也可以把子任务委派给本机其他 Harness 和模型。
- **协调对话**：在一个项目里指定一个协调对话后，它可以维护共享任务板、向各个角色对话分配任务、按难度调整成员的模型和思考强度、安排合并与发布，并在某个角色上下文过长时安排交接给新对话。多数时候只需要和协调对话沟通。
- **避免仓库修改冲突**：多个对话同时修改同一个仓库时，各自在独立的工作树和分支里改动，合并前依次排队。发给其他项目的消息，如果对方有协调对话，会自动交给它来分派。

示例：

> “把这个项目的对话整理成团队。”  
> “把这份接口改动发给后端那个对话，等它改完一起联调。”  
> “去 Linux 主机上的部署项目问一下现在运行的是哪个版本，有问题一起修复。”  
> “把测试角色换成 Pi 上的模型，思考强度调到最高。”

## 用自然语言操作

OrZen 把定时任务、项目图标、对话迁移、额度规则、检索和整理作为内置工具提供给 Agent，直接用对话交代即可：

| 需求 | 示例 |
|---|---|
| 定时检查 | “每天早上 9 点查看一次昨晚的日志，有异常再告诉我。” |
| 稍后跟进 | “半小时后看一眼构建和部署完成了没有。” |
| 设计项目图标 | “给这个项目设计几个图标让我选。” |
| 临时聊天转为项目 | “把当前聊天移到文稿下新建的 trip-planner 文件夹里继续做。” |
| 设置额度规则 | “这个对话 Claude 额度用完了就自动换成 Codex，恢复后再换回来。” |
| 查询额度与用量 | “现在各家额度还剩多少？今天这个项目各个对话花了多少？” |
| 长对话交接 | “这个角色上下文太长了，整理一下交接给新对话。” |
| 查找历史对话 | “找一下上个月我亲手确认过登录流程的那段对话。” |
| 批量整理对话 | “帮我整理这台主机的项目和对话，重复的归档，先给我看报告。” |

## 语音输入

Mac、iPhone 和 iPad 都内置了语音输入，识别在客户端直接完成，不经过 Host。按住输入框说话，松开后写入文字，也可以在设置里开启“说完直接发送”；Mac 按 `Esc` 取消，手机上手指滑开、输入框变红后松手取消。

每台设备可独立选择识别方式：

- **内置识别（默认）**：使用苹果系统自带的本地语音识别，无需配置，离线可用。
- **OpenAI 格式接口**：填写地址与密钥，接入任意兼容 OpenAI 语音接口的服务。
- **自定义识别服务**：导入脚本即可接入云端流式识别，或通过内置的 ONNX 运行器在本地运行离线模型；支持从本地文件或链接导入，后续可在设置里直接更新。

自定义服务的接口说明见 [语音输入与自定义识别服务](docs/voice-plugins.md)，示例脚本可以参考 [Voice-Plugin-Demo](https://github.com/ohoduoduoduo/Voice-Plugin-Demo)。

## 一些细节

- **插话与排队**：对话运行时发送消息，默认会在合适间隙并入当前一轮，不中断正在执行的操作；Mac 按 `⌘↩`、手机长按发送键，则排到本轮结束后发送。
- **材质与本地翻译**：在“设置 › 通用 › 材质”里可以调整深浅外观下正文、侧栏与卡片的玻璃通透度；仓库 `Plugins/` 里附带了可选的本地翻译扩展，启用后可以在正文原地把英文回答与思考译为中文。

## 文档

- **总览与架构**：[目录说明](DETAILS.md) · [Host 与协议](docs/host.md) · [App 架构与性能](docs/app-architecture.md) · [标志与图标](docs/brand.md)
- **Agent 与扩展**：[Agent 适配层](docs/agents.md) · [内置扩展](docs/host-extensions.md) · [编写扩展](docs/extensions.md) · [Host 多语言](docs/host-language.md)
- **连接与协作**：[连接与隧道](docs/connection.md) · [跨主机协作与迁移](docs/cross-machine-conversations.md) · [子代理与委派](docs/subagents.md) · [非手打消息显示](docs/relayed-messages.md) · [批量整理对话与项目](docs/conversation-organization.md)
- **对话与多媒体**：[回退、分支与文件快照](docs/branching.md) · [上下文压缩](docs/compaction.md) · [提示词分层与同步](docs/prompts.md) · [额度与规则](docs/limits.md) · [富媒体](docs/rich-media.md) · [Mermaid 图表](docs/diagrams.md) · [语音输入与自定义识别服务](docs/voice-plugins.md)
- **部署与更新**：[Mac App 自带 Host](docs/host-in-app.md) · [Host 热更新与回滚](docs/host-updates.md)

## 参与开发

需要 Xcode 26、[XcodeGen](https://github.com/yonaskolb/XcodeGen)、Node.js 22.18+ 与 Go。

```bash
cd Host && npm ci && cd ..
scripts/test-host.sh
scripts/dev-app.sh
```

更多说明见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)。

## 许可证

代码采用 [MIT 许可证](LICENSE)；`Tunnel/tailcat/` 是 Tailscale 的 [Tailcat](https://github.com/tailscale/tailcat)，采用它自己的 [BSD 3 条款许可证](Tunnel/tailcat/LICENSE)。名称与标志的使用见 [TRADEMARKS.zh-CN.md](TRADEMARKS.zh-CN.md)。
