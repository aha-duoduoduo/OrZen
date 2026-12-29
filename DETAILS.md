# 目录说明

这份只回答“去哪里找”：每个目录和主要文件管什么。行为、理由和实测写在 [docs/](#docs) 的专题文档里。新增、改名、删除文件或改变文件的职责时更新它。

```text
OrZen/
├─ Host/            每台主机上运行的 Host：接入各家 Agent、保存对话、扩展
├─ OrZenKit/        App 用的 Swift 包：Host 协议与连接、Markdown 分块、对话行规则、语音识别核心
├─ OrZenShared/     编进 Mac App 的共用源文件：模型、排版、设计规范、输入框顶部的请求
├─ OrZenMac/        Mac App
├─ OrZenVoice/      语音输入：接到输入框和设置页的部分
├─ Tunnel/          设备之间的隧道（Go）
├─ Plugins/         可以放进 Host 的本地扩展
├─ Brand/           标志的源文件与生成脚本
├─ Config/          identity.xcconfig：App 与 Host 的身份（团队、包标识、名字、链接前缀、端口、更新地址）；Xcode、Host、脚本都从这里读
├─ scripts/         测试、构建与检查的脚本
├─ docs/            专题文档；docs/images/readme/ 是首页的配图，中英文各一套
├─ project.yml      XcodeGen 工程源文件，生成 OrZen.xcodeproj；共用的设置在 project-base.yml
├─ README.md        首页（英文），中文是 README.zh-CN.md
├─ CONTRIBUTING.md  贡献说明，中文是 CONTRIBUTING.zh-CN.md
├─ TRADEMARKS.md    名字与标志的使用，中文是 TRADEMARKS.zh-CN.md
└─ LICENSE          MIT
```

## Host

整体、内核与协议见 [host.md](docs/host.md)。

### 入口与约定

- `Host/src/main.ts`、`app.ts`、`config.ts`、`log.ts`：进程入口、内核组装、环境变量、日志。`built-in-agents.ts`：组合各家 Agent（自己的、出借的、向别的主机借的）。
- `Host/src/identity.ts`：读身份设置，给端口、数据文件夹与 Host 标识默认值。
- `Host/src/traces.ts`：打开 `ORZEN_TRACE` 时记录各 Agent 的原始收发。
- `Host/src/contracts/`：适配器与扩展唯一可以依赖的一层。
  - 类型：`records.ts` 记录与条目，`agents.ts` 适配器接口，`extensions.ts` 扩展接口，`machines.ts` 主机之间的连接，`sections.ts` 对话的段。
  - 语言：`language.ts` 按连接的语言换文字，`english.ts` 英文表（[host-language.md](docs/host-language.md)）。
  - 通信：`line-process.ts` 按行收发 JSON 的子进程，`remote-channel.ts` 带编号、断线补发的消息通道，`tunnel.ts` 隧道程序的位置。
  - 查找：`mac-apps.ts` 按包标识找 Mac App，`ucu.ts` 找 `ucu` 命令。
  - 其他：`borrowed-config.ts` 借用时用的 MCP 与 Skill，`request-choices.ts` 扩展的按钮里哪一对算允许和拒绝，`sanitize.ts` 诊断文字脱敏，`errors.ts`、`media-types.ts`、`keyed-mutex.ts`。

### 数据与内核

- `Host/src/store/`：唯一编写 SQL 的地方。`database.ts` 建表与迁移，`store.ts` 查询与事务，`writer.ts` 一次事务里的写入，`sections.ts` 与 `section-shape.ts` 对话的段与概况，`unused-attachments.ts` 找没人用的附件，`ids.ts` 编号。
- `Host/src/workspace/`：附件存储。
- `Host/src/core/transitions/`：唯一修改状态的地方，按记录种类分文件。
- `Host/src/core/`：
  - 对话：`service.ts` 发送、停止、排队、改设置，`requests.ts` 回答请求，`branching.ts` 回退、分支与导入，`sessions.ts` 删除与移动，`runner.ts` 单个对话的 Agent 会话（`closing-sessions.ts` 关闭它们，`ending-work.ts` 停止与回退时结束留下的工作，`delay.ts` 延时，`streamed-text.ts` 流式文字），`command-tasks.ts`、`command-results.ts` 后台命令的记录与把结果送给对话，`tasks.ts` 任务执行器。
  - 一轮的细节：`sent-files.ts` 消息带的文件怎样交给 Agent，`cut-turns.ts` 被重启打断的轮次，`compaction.ts` 在哪里压缩，`titles.ts` 从第一条消息取标题，`text.ts` 文字的缩短。
  - 扩展：`loader.ts` 从目录找出，`extension-modules.ts` 重新导入，`extensions.ts` 加载与注册，`host-api.ts` 扩展拿到的接口。
  - Agent 的状态与选项：`agent-options.ts`、`agent-detect.ts`、`settings.ts`（与扩展的设置共用），`model-choice.ts` 列哪些模型，`renamed-models.ts` 模型改名后改写旧记录。
  - 本机：`repository.ts` 工作目录属于哪个仓库，`folder-access.ts` 读不读得了文件夹，`desktop-apps.ts` 各家桌面 App 与命令行工具的安装、登录命令，`mac-app.ts` App 被换掉后重新启动（[host-in-app.md](docs/host-in-app.md#app-换掉以后)）。

### 服务与主机之间

- `Host/src/server/`：`http.ts` HTTP，`front.ts` 同一个端口分开加密和明文的连接，`tls.ts` 主机自己的证书，`connection.ts` WebSocket 连接，`methods.ts` 协议方法，`wire.ts` 对外格式，`sections.ts` 段的读取，`mcp.ts` MCP 入口，`updates.ts` 与启动器的协议，`version.ts` 版本与构建它的提交。
- 设备（[connection.md](docs/connection.md)）：`devices.ts` 你的设备，`device-sessions.ts` 拿证书换令牌，`invites.ts` 邀请。
- `Host/src/server/machines/`：主机两两直连（[cross-machine-conversations.md](docs/cross-machine-conversations.md)）。`identity.ts` 密钥、证书与撤销，`network.ts` 认证、连接与分发，`routes.ts` 拨号与握手，`install.ts` 一行命令添加服务器。
- 借用别的主机上的 Agent（[connection.md](docs/connection.md#借用另一台主机上的-agent)）：
  - 借的一侧在 `Host/src/agents/remote/`：`driver.ts` 代理驱动，`choice.ts` 用自己的还是借用，`tools.ts` 在本机运行的文件与命令工具，`commands.ts` 每个对话的命令与它们的输出，`state.ts` 记住借的是哪台，`mcp-bridge.ts` 转发本机的 MCP，`memory.ts` 取回项目记忆。
  - 出借的一侧是 `Host/src/server/remote-runner.ts`、`borrow-folders.ts`、`remote-memory.ts`。

### Agent 适配器

`Host/src/agents/`，各家的行为见 [agents.md](docs/agents.md)。每家文件夹里同名的文件职责相同：`driver.ts` 驱动，`session.ts` 会话，`mapping.ts` 把输出转成条目，`history.ts` 导入，`replay.ts` 把交接的历史写成它自己的格式，`config.ts` 它自己的 MCP 与 Skill，`program.ts` 程序的查找与更新，`limits.ts` 账户额度。下面只列各家特有的：

- `claude/`（Claude Code，经 Agent SDK）：`joined.ts` 运行中加入的消息，`turn-end.ts` 一轮怎样结束与失败归类，`running-usage.ts` 进行中的用量，`partial-input.ts` 边生成边读工具参数，`permissions.ts` 权限请求，`login.ts` 登录，`transcript.ts` 与 `session-files.ts` 读它的会话记录与管理这些文件，`mcp.ts` MCP 的写法，`shells.ts` 停止和关闭时结束命令和它脱离出去的进程，`remote.ts` 替别的主机运行时的工具规则。
- `codex/`（Codex，经 app server）：`client.ts` 进程与请求，`commands.ts` 内置命令，`elicitation.ts` MCP 工具的询问，`remote.ts` 替别的主机运行，`work.ts` 停止时结束命令与子代理，`unsubscribe.ts` 绕开它的一个缺陷（文件开头写了版本，修好后删掉）。
- `pi/`（Pi，RPC 模式）：`rpc.ts` 收发，`sessions.ts` 会话文件。`extension/` 在 Pi 进程里运行：`bridge.ts` 桥接，`background-bash.ts`、`notes.ts` 后台命令（规则在 `agents/background-commands.ts`，与借用时的命令共用，类型在 `contracts/commands.ts`），`question.ts` 提问，`usage.ts` 用量，`protocol.ts` 与 Host 共用的常量。
- `acp/`：ACP 通用适配器，`flavor.ts` 个别 Agent 自己的做法，`exit.ts` 程序退出时给用户看的原因，`branches.ts` 会话分支，`summary.ts` 单次生成，`deepseek-delete.ts` 删 DeepSeek 的会话文件。同一编号有几份会话文件时选哪一份在 `agents/session-copies.ts`，与 Pi 共用。
  - Antigravity：`antigravity.ts`、`antigravity-quota.ts` 额度、`antigravity-config.ts`。
  - OpenCode：`opencode.ts`、`opencode-usage.ts` 用量、`opencode-config.ts`、`opencode-replay.ts`。
  - DeepSeek：`deepseek.ts`、`deepseek-home.ts` 家目录与服务地址、`deepseek-balance.ts` 余额、`deepseek-config.ts`、`deepseek-history.ts`、`deepseek-replay.ts`。
- 各家共用：
  - 程序与进程：`program.ts` 查找与更新，`late.ts` 之后才装上的也能找到，`process.ts` 超时与结束，`processes.ts` 记下进程供下一个主机清理，`login-environment.ts` 登录环境，`status.ts` 状态探测的缓存。
  - 内容：`tools.ts` 工具归类，`questions.ts` 提问，`permissions.ts` 默认的允许选项，`attachments.ts` 附件，`commands.ts` 斜杠命令的解析，`jsonl.ts` 按行读文件，`replay.ts` 写入历史的共同流程。
  - 模型与用量：`light.ts` 起标题用哪个便宜模型，`compaction.ts` 压缩点，`windows.ts` 与 `resets.ts` 额度窗口和重置，`balances.ts` 接口余额。
  - 配置：`native-config.ts`、`rules-file.ts`。

### 内置扩展

`Host/src/extensions/`，每个扩展的方法和理由见 [host-extensions.md](docs/host-extensions.md)，写法见 [extensions.md](docs/extensions.md)。

| 目录 | 做什么 |
|---|---|
| `aside/` | 旁问 |
| `automation/` | 额度恢复后和重启后继续、定时与循环消息 |
| `chats/`、`moves/` | 没有项目的聊天；对话移到别的项目或主机 |
| `relay/` | 对话之间协作：找对话、发消息、回答、文件、角色、任务板、工作树（[relayed-messages.md](docs/relayed-messages.md)） |
| `delegate/` | 跨 Agent 与模型的子代理（[subagents.md](docs/subagents.md)） |
| `handoff/` | 换 Agent 时交接上下文 |
| `memory/` | 其他 Agent 和借用来的 Claude Code 也读写这台主机上 Claude Code 的项目记忆 |
| `checkpoints/` | 每轮的文件快照、改动与还原（[branching.md](docs/branching.md)） |
| `prompts/` | 各 Agent 的提示词分层与同步（[prompts.md](docs/prompts.md)） |
| `harness-config/` | 各 Harness 的 MCP 与 Skill，装上 Host 自带的 Skill |
| `pi-config/` | Pi 的模型提供方、默认模型与扩展 |
| `agent-updates/`、`login/` | 各 Agent 程序的版本与更新；登录快到期时的提醒 |
| `limits/`、`usage/` | 账户额度与额度规则（[limits.md](docs/limits.md)）；用量统计 |
| `idle-compaction/` | 空闲时先压缩（[compaction.md](docs/compaction.md#空闲时压缩)） |
| `titles/` | 用模型起标题 |
| `files/`、`media/` | 浏览、读写与搜索文件，项目图标；回答里的媒体（[rich-media.md](docs/rich-media.md)） |
| `library/`、`import/` | 搜索消息；导入各 Agent 已有的会话 |
| `commands/`、`preferences/` | 最近用过的斜杠命令；App 共用的设置，`organize/` 是对话整理（[conversation-organization.md](docs/conversation-organization.md)） |
| `machine/`、`keep-awake/`、`tunnel/` | 主机的信息；运行时不睡眠；在 Host 旁边运行隧道 |
| `ucu/` | 把 UCU 里等用户处理的事放进对话 |
| `webhooks/` | 签名后发出对话事件 |
| `shared/` | 不是扩展，放扩展之间共用的代码 |

文件多的几个：

- `relay/`：`directory.ts` 按名字找对话，`messaging.ts` 发消息与回答，`answers.ts` 谁在等回答，`held.ts` 攒到一轮结束再发的内容，`outbox.ts` 发往别的主机、连不上时存着，`files.ts` 附带的文件，`team.ts` 角色与发版，`board.ts` 任务板，`archive.ts` 归档本机或别的主机上的对话，`overview.ts`、`proposals.ts` 整理团队与建议新对话，`worktrees.ts` 对话自己的工作树，`parties.ts` 两端看到的文字，`settings.ts` 成员换 Agent、模型与强度。
- `delegate/`：`tools.ts` 给 Agent 的工具，`tasks.ts` 任务的建立与记录，`given.ts` 停止与回退时结束交出去的任务，`inspect.ts` 查看状态。
- `usage/`：`ledger.ts` 用量账，`team-usage.ts` 各对话的情况，`weekly.ts`、`worth.ts` 折算，`checks.ts` 认出编译和测试的命令。
- `harness-config/`：`servers.ts` MCP，`skills.ts` Skill，`bundled.ts` 装自带的 Skill。`prompts/`：`layers.ts` 分层，`rules.ts` 规则文件按条目对照。
- `shared/`：`worktree.ts` 工作树与分支，`conversations.ts` 子对话的权限与回答，`pieces.ts` 主机之间分段传文件，`pi-templates.ts` 与 `pi-model-prompts.ts` Pi 的按模型模板，`files.ts`、`json.ts`、`time.ts`、`limits.ts` 小工具。

### 启动、安装与打包

- `Host/launcher/launcher.ts`：启动器，管新版本的试运行、确认和回滚；只用 Node 自带的库，不引用 Host 的代码（[host-updates.md](docs/host-updates.md)）。
- `Host/macos/`：`OrZen Host.app` 的源码 `main.c` 与打包脚本 `build-app.sh`。Mac 的系统权限只属于它（[host-in-app.md](docs/host-in-app.md)）。
- `Host/bin/`：启动脚本 `orzen-host`，给 shell 脚本读身份设置的 `identity.sh`。
- `Host/skills/`：Host 自带的 Skill，只放我们自己写的；现在有 `project-icon`。
- `Host/scripts/` 里的安装脚本：`install-launch-agent.sh`（Mac，会停止正在运行的 Host）、`install-systemd.sh`、`install-synology.sh`、`install-detached.sh`（没有 systemd 的 Linux），`install-join.ts` 是一行安装命令的最后一步。
- `stage-runtime.ts` 把源码暂存成一个新版本，`host-package.ts` 打包给 Linux 服务器的 Host。

### Host 的测试

- `Host/test/`：测试。`architecture.test.ts` 检查依赖方向、写 SQL 与改状态的位置、文件行数；`recorded.test.ts` 回放 `fixtures/` 里录下的真实样例；`protocol-fixtures.test.ts` 生成并比对 `Host/protocol/fixtures/`，那是 Host 与 App 的测试共用的协议样例。
- 替身：
  - Agent：`fake-pi.ts`、`fake-agy.ts`（Antigravity）、`fake-claude.ts`（装了没登录）、`fake-claude-query.ts`（替代 Agent SDK），`demo/` 是照剧本回答的六家。
  - 其他：`fake-ucu.mjs`、`fake-login.ts`（登录到期）、`fake-sender.ts`（以别的对话的身份发消息）、`fake-translate.ts`（翻译接口）、`fake-update.mjs`（主机更新）。
- `Host/scripts/*-e2e.ts`：用真实 Agent 的端到端检查，花费 Token，手动运行；共用 `e2e-client.ts`、`e2e-launcher.ts` 和 `separate-homes.ts`（临时家目录与模拟模型）。每个文件开头写着测什么、怎么选 Agent：
  - 一家 Agent 的全部能力：`claude-e2e.ts`、`codex-e2e.ts`、`pi-e2e.ts`、`acp-e2e.ts`；其余功能 `features-e2e.ts`。
  - 历史与会话：`replay-e2e.ts`、`acp-replay-e2e.ts`、`branching-e2e.ts`、`sessions-e2e.ts`、`delete-e2e.ts`、`stop-e2e.ts`、`titles-e2e.ts`、`compaction-e2e.ts`。
  - 运行中插话与后台工作：`steer-e2e.ts`、`late-join-e2e.ts`、`continues-e2e.ts`、`background-e2e.ts`、`waiting-e2e.ts`。
  - 协作：`orchestration-e2e.ts`、`teamwork-e2e.ts`、`aside-e2e.ts`。
  - 借用、更新、额度与配置：`borrow-e2e.ts`、`remote-claude-e2e.ts`、`remote-commands-e2e.ts`、`borrowed-restart-e2e.ts`、`restart-e2e.ts`、`update-e2e.ts`、`limits-e2e.ts`、`harness-config-e2e.ts`。
- `Host/scripts/record-fixtures.ts`：录制测试样例。

## OrZenKit

源码在 `OrZenKit/Sources/OrZenKit/`，测试在 `OrZenKit/Tests/`。

- 记录与协议：`Records.swift`、`JSONValue.swift`、`AgentRecords.swift`、`MethodResults.swift`、`SettingsRecords.swift`、`Limits.swift`、`Team.swift`；`HostMethods.swift` 是 App 用到的方法名，据此判断 Host 是否需要升级。
- 连接：`HostConnection.swift` 一台主机的 WebSocket，`HostTrust.swift` 按证书核对主机，`HostAttachments.swift` 附件的上传与下载，`HostMedia.swift` 视频声音边播边取，`Pairing.swift` 邀请链接的格式与加密。
- 按段持有长对话（[app-architecture.md](docs/app-architecture.md#长对话按段存取)）：`HeldRecords.swift`、`Sections.swift`、`TranscriptSpaces.swift`。
- 对话行：`Transcript.swift` 总的规则和行距，`TranscriptRows.swift` 行的种类，`TranscriptTurn.swift` 一轮的各部分，`TranscriptSteps.swift` 与 `TranscriptParts.swift` 步骤怎样合并和书写，`TranscriptExchanges.swift` 与 `Relayed.swift` 别的对话发来的消息，`StepDetails.swift` 点开的一步，`SubagentTranscript.swift` 子代理当作对话来读。
- Markdown：`MarkdownBlocks.swift` 把回答分成块，`MarkdownDocument.swift` 读整个文件，`MathBlocks.swift` 公式，`CodeSpans.swift` 找出代码，`StreamedMarks.swift` 先不显示没写完的记号，`DiagramBlocks.swift` 与 `DiagramSizing.swift` Mermaid 图，`TableChoice.swift` 表格的选择与复制。
- 文字：`TimeText.swift` 时间，`TextSpacing.swift` 中英文之间的空格，`Mentions.swift` @ 提到的文件，`Media.swift` 回答里的媒体，`TranslationChunks.swift` 翻译时怎样分段。
- 其他：`Attention.swift` 与 `AttentionText.swift` 通知的规则与文字，`ConversationList.swift` 对话列表的二进制缓存（改了字段就换版本号），`PromptRecall.swift` ↑↓ 找回发过的消息，`ComposerHarnesses.swift` 输入框显示哪些 Harness，`UsageCalendar.swift` 用量日历，`Localizable.xcstrings` 这个包的文字。

## OrZenShared

XcodeGen 编进 `OrZenMac` 的 App 源文件。做法见 [app-architecture.md](docs/app-architecture.md)。

- `Platform.swift`：系统界面框架之间的差异（字体、颜色、图片、绘图）和设备信息。
- `Localizable.xcstrings`：界面文字，中文是源语言，带英文。Mac 系统权限询问的英文在 `OrZenMac/InfoPlist.xcstrings`。
- `AppIcon.icon`：App 图标的 Icon Composer 文件（[brand.md](docs/brand.md)）。

### Model

- App 与主机：`AppModel.swift` 选中的对话与主机列表，`AppModel+Keys.swift` 按键换对话与允许请求，`HostModel.swift` 一台主机，`HostRequests.swift` 发出的请求，`HostWatching.swift` 打开并跟随对话，`HostPreferences.swift` 经 Host 共用的设置，`HostNames.swift` 项目与对话的名字，`HostLimits.swift` 用量圈的顺序，`HostUpdates.swift` 主机的更新，`ConnectionWatch.swift` 唤醒、换网络后检查连接，`Tunnel.swift` 隧道接到连接层。
- 设备与密钥（[connection.md](docs/connection.md)）：`Machines.swift` 主机的记录与路线，`Owner.swift` 共用密钥与证书，`Invite.swift` 邀请，`DeviceSession.swift` 换令牌，`GroupConnections.swift` 离开与移除，`Keychain.swift` 钥匙串，`Identity.swift` App 的身份，`PushService.swift` 推送的地址与密钥。
- 对话：`ConversationModel.swift` 条目与轮次，`SnapshotStore.swift` 本机快照，`SectionStore.swift` 取来的段的副本，`StartOver.swift` 回到某一轮重来，`DraftStore.swift` 没发出的草稿，`SubagentStep.swift` 一步里的子代理。
- 输入框与请求：`ComposerSettings.swift` Agent、模型、强度与权限，`MessageRoute.swift` 写的话发到哪里，`QuoteDraft.swift` 引用，`ComposerAsk.swift` 正在问哪个请求，`RequestDecision.swift` 请求的样子，`QuestionAnswering.swift` 回答提问，`PlanApproval.swift` 批准计划后的权限。
- 侧边栏与卡片：`SidebarModel.swift`、`SidebarRows.swift`、`ProjectIcons.swift`，`Subagents.swift`、`SubagentList.swift`、`DeckOrder.swift`、`AsideQuestion.swift`，`NewPagePicks.swift` 新对话页的选择，`Team.swift` 团队与任务板。
- 其他：`FileEditing.swift` 改文本文件，`LimitsActions.swift` 查询额度与使用重置，`NotificationButtons.swift` 与 `RequestNotices.swift` 通知的按钮与收回，`Perf.swift` 耗时日志，`Observing.swift`、`Notices.swift`、`Threads.swift` 小工具。

### Transcript

正文的排版与动作，列表视图由 App 自己提供。

- 行：`TranscriptRows.swift` 控制器的基类，`TranscriptLayout.swift` 后台排行与测量，`TranscriptMetrics.swift` 尺寸，`RowChanges.swift` 比对变化，`RowText.swift` 一行文字，`TranscriptRowMedia.swift` 媒体行，`LineOpening.swift` 一行能不能点开。
- 长对话：`TranscriptSections.swift`、`SectionHeights.swift`、`MeasureAhead.swift`。
- 文字：`TextStyles.swift`、`TextLayout.swift`、`TextAlignment.swift`、`CodeHighlighter.swift`、`MathRenderer.swift`、`Passage.swift` 选出的文字、`FileLink.swift` 与 `DiffLink.swift` 链接。
- 表格与文档：`TableLayout.swift`、`TableWords.swift` 表格的选择，`DocumentText.swift`、`DocumentAttachments.swift` 整个 Markdown 文件。
- 正在到来的回答：`StreamPacer.swift` 速度，`AnswerPath.swift` 露出的位置，`WordFade.swift` 淡入，`StreamFade.swift` 逐帧带动，`ArrivingText.swift` 单独画末尾几行。
- 查找与翻译：`TranscriptFind.swift`、`FoundWords.swift`、`AnswerTranslation.swift`。
- 图片与图：`ImageStore.swift`；`Diagrams.swift`、`DiagramPicture.swift`、`DiagramTiles.swift` 与 `Mermaid/`（画图库和它的许可，[diagrams.md](docs/diagrams.md)）。
- 测量：`StreamGauge.swift` 出字的日志，`StreamProbe.swift`、`ScaleProbe.swift` 供 `scripts/scale-check.sh`。

### Design、Media 与 Views

- 规范：`Theme.swift` 颜色、字号、间距与动效，`Appearance.swift` 深浅色，`FontScale.swift` 字号比例。
- 图标：`StepSymbols.swift`（正文步骤）与 `RequestMark.swift`（请求卡）是各处唯一的图标定义，一种意思只用一个图标；`StepSymbolDrawing.swift`、`RequestMarkView.swift` 画它们。`Glyphs.swift` 状态图标，`StateDot.swift` 对话状态的圆点，`HarnessIcon.swift` 各 Harness 的标志，`LogoMark.swift`、`SVGMark.swift`、`VectorPath.swift` 把项目标志做成单色，`FileGlyph.swift` 文件与文件夹，`PixelFace.swift` 子代理的头像。
- 标志与开场：`OrZenMark.swift`、`GapLight.swift`。
- 动效与零件：`Glide.swift` 逐帧弹簧，`SendFlight.swift` 发出的消息飞到正文，`TitleReveal.swift` 换标题，`Rewrite.swift` 换语言，`Shimmer.swift`、`Breath.swift`、`EdgeFade.swift`，`EffortDots.swift` 与 `DotMatrix.swift` 思考强度，`UsageRings.swift` 用量圈。
- `OrZenShared/Media/`：媒体的来源、尺寸、播放与封面（[rich-media.md](docs/rich-media.md)）。
- `OrZenShared/Views/`：`RequestPanel.swift` 输入框顶部的请求，`TeamPanel.swift` 团队，`InviteCode.swift` 邀请的二维码，`InputBox.swift`、`CardButton.swift` 统一的文字框和按钮。

## OrZenMac

做法见 [app-architecture.md](docs/app-architecture.md)。

- `App/`：`AppDelegate.swift` 入口，`MainMenu.swift` 菜单栏，`SettingsWindow.swift` 设置窗口，`Notifier.swift` 系统通知，`Updates.swift` App 的更新。
- `Window/`：
  - 窗口：`MainWindow.swift`、`MainWindowController.swift`、`MainWindowFullScreen.swift` 进出全屏，`WindowState.swift` 窗口的状态，`WindowGround.swift` 窗口的底，`DesktopPicture.swift` 全屏时用的桌面图片。
  - 内容：`TopBar.swift` 顶部一行，`DetailController.swift` 详情区，`DetailTranslation.swift` 选中文字的翻译与引用，`FindBar.swift` 对话内查找，`ZoomHUD.swift` 字号提示，`OpenWith.swift` 用哪个 App 打开，`AfterFrame.swift` 推迟到这一帧之后。
- `Sidebar/`：`SidebarController.swift` 面板与列表，`SidebarListRows.swift` 各行的视图，`SidebarTop.swift`、`SidebarMark.swift`、`SidebarPull.swift` 顶部与下拉换排序，`SidebarFooter.swift` 用量圈，`SidebarCells.swift`、`GroupCell.swift`、`ConversationCell.swift`、`SidebarParts.swift` 行与零件，`SidebarMotion.swift` 增删与重排，`ConversationMenu.swift` 右键菜单，`TeamSheets.swift` 设角色与看团队。
- `Transcript/`：正文。
  - 控制器：`TranscriptController.swift`，按职责分出 `TranscriptBuild.swift` 应用构建，`TranscriptScroll.swift` 滚动与位置，`TranscriptMarks.swift` 查找标记，`TranscriptRail.swift` 位置记号的来源，`TranscriptTranslation.swift` 翻译，`TranscriptSelection.swift` 跨行选择，`TranscriptMedia.swift` 媒体，`TranscriptActions.swift` 正文交给窗口做的事。
  - 行：`TranscriptCells.swift` 把行配成视图，`RowCells.swift` 一般的行，`BubbleCell.swift` 你的消息，`ActionCells.swift` 回答下的操作，`NoticeCell.swift` 失败与提示，`TableCell.swift`、`MathCell.swift`、`DiagramCell.swift`，`TranscriptTextView.swift` 文字视图。
  - 其他：`PromptRail.swift`、`PromptRailMotion.swift` 左边的位置记号（位置、方向、大小和灰度是用户调定的），`ScrollThumb.swift` 滚动条，`PassageBar.swift` 选中后的小横条，`SendFlightView.swift`、`StreamedWords.swift` 动画，`MessageMenu.swift`、`RewindReview.swift` 重来与还原文件。
- `Composer/`：输入框。
  - 框：`ComposerView.swift`、`ComposerField.swift` 文字框，`ComposerMorph.swift` 变形，`ComposerViewBars.swift` 两种条的开合，`ComposerChips.swift` 小控件。
  - 选择：`ModelStrip.swift` Harness、模型与权限，`EffortBar.swift` 思考强度，`ModelMenu.swift`、`ComposerChoices.swift` 菜单，`ConversationControls.swift` 右上角的位置与扩展状态。
  - 内容：`ComposerSend.swift` 发送，`ComposerSuggestions.swift`、`SuggestionList.swift` 命令与文件的候选，`ComposerFiles.swift`、`AttachmentTray.swift` 附件，`QuoteTray.swift` 引用，`QueueTray.swift` 排队，`EditBanner.swift` 编辑后重来，`ComposerRequest.swift` 等你的请求。
- `Cards/`：浮在对话右侧的卡片。
  - 整叠：`CardStack.swift`、`CardDecks.swift` 每个对话的一叠，`CardStackInput.swift` 指针与触控板，`CardTiles.swift` 平铺，`CardMotion.swift` 动画，`CardCutouts.swift` 移动时的挖空。
  - 一张：`Card.swift` 种类与内容的约定，`CardView.swift` 外框，`CardComposer.swift` 输入框，`AgentsCard.swift` 清单，`SubagentCard.swift` 子代理，`AsideCard.swift` 旁问，`PreviewCard.swift` 预览（`DocumentView.swift` Markdown，`SourceEditor.swift` 改源码，`LineNumbers.swift` 行号）。
- `Palette/`：盖在窗口上的浮层。`Overlay.swift` 外框，`PaletteView.swift`、`PaletteRows.swift` ⌘K 搜索，`FolderPicker.swift` 选别的主机上的文件夹。
- `Media/`：内置查看器与正文里的媒体行（[rich-media.md](docs/rich-media.md)）。
- `Views/`：SwiftUI 页面。
  - `NewConversationView.swift` 新对话页，`FirstLaunchView.swift`、`HarnessSetupRow.swift` 首次启动。
  - 设置：`SettingsView.swift` 窗口与“通用”，`SettingsKit.swift` 共用部件，`SettingsModel.swift` 读写；各页是 `SettingsUsage.swift`、`SettingsLimits.swift`、`SettingsLimitsDisplay.swift`、`SettingsAgents.swift`、`SettingsPrompts.swift`、`SettingsHarness.swift`、`SettingsMachines.swift`、`SettingsSections.swift`（扩展）、`MaterialSettings.swift`，同名开头的文件是这一页的表单。
  - `UsageCalendarView.swift`、`UsageDetailSheet.swift` 用量，`HarnessMatrix.swift` MCP 与 Skill 的矩阵，`ImportSheet.swift` 导入，`InviteViews.swift` 邀请，`ModelSheetParts.swift` 选模型的弹窗。
- `Model/`：
  - 本机：`LocalHost.swift` 本机 Host 的地址与令牌，`HostInstall.swift` 安装自带的 Host（[host-in-app.md](docs/host-in-app.md)），`MachineInstall.swift` 添加服务器的命令，`FirstLaunch.swift` 首次启动的步骤，`UCUInstall.swift` 下载并校验 UCU，`AppLanguage.swift` 语言，`PreviewResource.swift` 预览的来源，`AppModel+Sidebar.swift` 侧边栏的操作。
  - 测量：`LaunchProbe.swift`、`MotionProbe.swift`、`UseProbe.swift`，`Cards/` 里的 `CardsCheck.swift`、`CardsHoverProbe.swift`。它们和其他测试用的启动参数只在测试副本里起作用（`ORZEN_TEST_HOOKS`，见 `project-base.yml`）。
- `Design/`：AppKit 零件。`Controls.swift` 小控件，`MaterialView.swift`、`MaterialTuning.swift` 玻璃与磨砂，`WindowPanel.swift` 与窗口同心的底板，`TitleLine.swift` 标题，`BarButton.swift`、`CapsuleChoice.swift`、`CheckToggleStyle.swift`、`SheetSurface.swift`，`GlyphView.swift`、`StateDotView.swift`、`PixelFaceView.swift`，`MediaInk.swift` 媒体上的颜色。

## 语音输入

客户端直接识别，不经过主机，见 [voice-plugins.md](docs/voice-plugins.md)。

- `OrZenKit/Sources/OrZenVoiceCore/`：识别核心。
  - 识别：`AppleSpeechRecognizer.swift` 系统端侧，`OpenAISpeechRecognizer.swift` OpenAI 格式的服务，`VoiceCustom*.swift` 自定义服务的脚本沙盒，`VoiceCoreTypes.swift` 模式与类型。
  - 声音：`VoiceAudioPipeline.swift` 转换与编解码，`VoiceAudioFeatures.swift` 声学特征。
  - 服务与密钥：`VoiceServiceRegistry.swift`、`VoiceSecrets.swift`、`VoiceFieldDrafts.swift`、`VoiceScriptFetcher.swift`。
  - 模型文件：`VoiceModelDownloader.swift`、`VoiceModelTransfer.swift` 下载，`VoiceArchiveExtractor.swift` 解压，`VoiceModelFiles.swift` 模型目录。
- `OrZenKit/Sources/COrZenONNX/`：通用 ONNX 运行器与解压接口（C++）；静态库由 `scripts/fetch-onnxruntime.sh` 下载并校验。
- `OrZenVoice/Shared/`：`VoiceDictation.swift` 一次按住，`VoiceRecorder.swift` 录音，`VoiceClock.swift` 松手后各步的用时，`VoiceRecognition.swift` 识别路由，`VoiceWaveLayer.swift` 波纹，`VoiceUpdateCheck.swift` 从链接导入的服务有没有新版，`VoicePreferences.swift`、`VoiceModelManager.swift`、`VoiceSettingsModel.swift` 设置。
- `OrZenVoice/Mac/`：接到 Mac 的输入框与设置页。

## Tunnel

见 [连接与部署](docs/connection.md#隧道)。`serve.go` Host 一侧，`forward.go` App 一侧的转发，`paths.go` 丢包探测与改走中继，`cmd/orzen-tunnel` 命令行，`cmd/throughput-bench` 测速程序，`capi` 给 App 的 C 接口，`tailcat` 固定版本的 Tailcat 源码（加了一个字段，见同一处），`install-relay.sh` 在 Linux 服务器上装自己的中继。

## Plugins

放进 Host 数据目录 `extensions/` 的本地扩展，不随 Host 内置。`translate/` 是翻译插件：用设置里填的 OpenAI 兼容接口把文字翻译成中文。

## Brand

见 [标志与 App 图标](docs/brand.md)。`logo.py` 生成各种颜色的 `orzen-mark*.svg` 和 App 图标的图层；`orzen-mark-small.svg` 用于 32 像素及以下；`app-icon-preview.png` 是图标四种外观的预览。

## scripts

用法见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)，参数写在各脚本开头的注释里。

- 测试：`test-host.sh`（测试与类型检查）、`test-kit.sh`、`test-tunnel.sh`。
- 构建：`build-mac.sh` 构建 Mac App，`dev-app.sh` 构建并打开测试副本，`build-host-bundle.sh`、`embed-host.sh` 把 Host 放进 App，`build-tunnel.sh`、`fetch-onnxruntime.sh`。
- 公开检查：`check-public.py` 找个人信息、密钥和断开的链接；`hooks/pre-push` 推送前运行它（`git config core.hooksPath scripts/hooks` 打开）。
- 界面检查：`mac-cards-check.sh` 卡片叠，`diagram-shots.sh` Mermaid 图的截图，`mark-column.py` 列表图标是否对齐，`media-samples.sh` 生成试用的媒体，`update-hosts.sh` 试“全部更新”（[说明](docs/host-updates.md#在-app-里验证全部更新)）。
- 性能：`tunnel-throughput.sh` 隧道下载的速度（要 Docker），`mac-launch-time.sh` 启动，`mac-motion.sh` 调整窗口与切换对话，`mac-cards-motion.sh` 打开卡片，`scale-check.sh` 长对话与出字，`seed-turns.mjs` 造长对话。
- 后台操作 App：`mac-scroll.swift` 滚动，`mac-stage.swift` 按按钮与输入，`mac-window.swift` 按窗口截图或录屏，`mac-record.swift` 每秒 60 帧录屏。这几个不动指针、不抢焦点；`mac-drag-edge.swift` 会占用真实指针，只在用户不用电脑时运行。
- `host-call.mjs`：依次调用本机 Host 的方法。
- `lib/`：共用部分。`checks.sh` 日志、排队与编译缓存，`node-check.sh` 跑 Node 测试与类型检查，`summarize.py`、`node-test-summary.mjs` 摘出结论，`cards-*`、`scale-*`、`arrive-table.py` 供上面同名的检查使用。

## docs

Host：

- [host.md](docs/host.md)：设计原则、数据模型、内核、协议与重启。
- [agents.md](docs/agents.md)：每家 Agent 怎样接入，实测到的行为。
- [host-extensions.md](docs/host-extensions.md)：每个内置扩展的方法与理由。
- [extensions.md](docs/extensions.md)：扩展的写法。
- [host-in-app.md](docs/host-in-app.md)：Mac App 自带的 Host 怎样安装和运行。
- [host-updates.md](docs/host-updates.md)：使用中更新 Host、试运行与回滚。
- [host-language.md](docs/host-language.md)：Host 的文字怎样按连接的语言给出。

连接与协作：

- [connection.md](docs/connection.md)：主机的路线、设备与密钥、部署、隧道、借用 Agent。
- [cross-machine-conversations.md](docs/cross-machine-conversations.md)：对话在项目与主机之间移动和通信。
- [relayed-messages.md](docs/relayed-messages.md)：不是用户亲手打的消息怎样显示。
- [subagents.md](docs/subagents.md)：委派、团队与子代理的界面。
- [conversation-organization.md](docs/conversation-organization.md)：请模型整理项目和对话。

对话与模型：

- [branching.md](docs/branching.md)：回退、分支与还原文件。
- [compaction.md](docs/compaction.md)：在哪里压缩、空闲时压缩。
- [prompts.md](docs/prompts.md)：提示词的分层与同步。
- [limits.md](docs/limits.md)：额度窗口与用完后的规则。

App：

- [app-architecture.md](docs/app-architecture.md)：Mac App 与共用代码的分层、性能目标、布局、动效与透明。
- [rich-media.md](docs/rich-media.md)：回答里的图片、视频、声音与文件。
- [diagrams.md](docs/diagrams.md)：正文里的 Mermaid 图。
- [voice-plugins.md](docs/voice-plugins.md)：语音识别与自定义识别服务。
- [brand.md](docs/brand.md)：标志与 App 图标。
